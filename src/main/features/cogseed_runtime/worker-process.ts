import type { PersistedOutput } from '../../util/persisted-output';
import type { ToolExecutionResult } from '../tool-execution-contract';
import type { TranscriptToolResult } from '../transcript-tool-contract';
import { spawn } from 'node:child_process';
import { app, MessageChannelMain, utilityProcess, type UtilityProcess } from 'electron';

import { WS_ROOT } from '../../paths';
import { createLogger } from '../../logger';
import { logErrorRef } from '../../util/log-redact';
import { childWorkerScriptPath, typescriptChildEnv } from '../../util/packaged-child-env';
import { createJsonlHostTransport, createMessagePortHostTransport, type RuntimeHostTransport } from './host-transport';
import { buildChildProxyEnvironment } from '../../util/proxy-dispatcher';
import {
  COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION,
  isRuntimeTerminalEvent,
  type RuntimeEventEnvelope,
  type RuntimeHostToolCall,
  type RuntimeHostToolCancel,
  type RuntimeHostToolResult,
  type RuntimeHelloResponse,
  type RuntimeRunRequest,
  type RuntimeSteerRequest,
} from './protocol';

const log = createLogger('cogseed-runtime:worker-process');
const MAX_CONSECUTIVE_INVALID_JSONL = 3;
const MAX_INVALID_JSONL_PREVIEW = 200;

export interface RuntimeWorkerChild {
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  killed?: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: string, listener: (...args: any[]) => void): this;
  once(event: string, listener: (...args: any[]) => void): this;
  off?(event: string, listener: (...args: any[]) => void): this;
}

interface RuntimeWorkerConnection {
  child: RuntimeWorkerChild | UtilityProcess;
  transport: RuntimeHostTransport;
  stdin?: NodeJS.WritableStream;
}

export interface RuntimeWorkerService {
  run(request: RuntimeRunRequest, opts?: { signal?: AbortSignal | null; beforeDispatch?: () => void }): AsyncGenerator<RuntimeEventEnvelope, void, unknown>;
  /** Host→worker steering frame. False means no matching live run, or the
   * transport closed; the controller must then leave the task unchanged. */
  steer(userId: string, requestId: string, messageId: string, content: string): boolean;
  shutdown(): Promise<void>;
}

export interface RuntimeHostToolHandlerContext {
  request: RuntimeRunRequest;
  signal: AbortSignal;
}

export type RuntimeHostToolHandler = (
  call: RuntimeHostToolCall,
  context: RuntimeHostToolHandlerContext,
) => Promise<ToolExecutionResult & Pick<TranscriptToolResult, 'correction'> & { persistedOutput?: PersistedOutput }>;

export interface RuntimeWorkerServiceOptions {
  spawnWorker?: () => RuntimeWorkerChild | Promise<RuntimeWorkerChild>;
  handshakeTimeoutMs?: number;
  hostToolHandler?: RuntimeHostToolHandler;
  onRunSettled?: (request: RuntimeRunRequest, browserWait?: boolean) => void | Promise<void>;
  onShutdown?: () => void | Promise<void>;
}


interface PendingRun {
  request: RuntimeRunRequest;
  /** Per host-call controllers so a single-call cancel does not end the run. */
  callControllers: Map<string, AbortController>;
  /** Completed ids remain reserved until the run ends: replay never re-executes. */
  seenCalls: Set<string>;
  queue: RuntimeEventEnvelope[];
  waiters: Array<() => void>;
  done: boolean;
  error: Error | null;
  hostAbort: AbortController;
}

function connectJsonl(child: RuntimeWorkerChild): RuntimeWorkerConnection {
  return { child, transport: createJsonlHostTransport(child), stdin: child.stdin };
}

async function defaultSpawnWorker(): Promise<RuntimeWorkerConnection> {
  const script = childWorkerScriptPath('cogseed-runtime-worker.cjs');
  // A persistent worker may change provider endpoints between requests.
  const proxyEnv = await buildChildProxyEnvironment({ systemProxy: 'per-request' });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...typescriptChildEnv(),
    ...proxyEnv,
    COGSEED_WORKSPACE_ROOT: WS_ROOT,
    COGSEED_LOG_CONSOLE_TARGET: 'stderr',
  };
  // Exercise the original host in source Electron. Packaged startup still
  // uses JSONL until the production transport cutover is reviewed.
  if (process.env.COGSEED_RUNTIME_ACCEPTANCE_TRANSPORT === 'message-port' && app?.isPackaged === false) {
    await app.whenReady();
    delete env.ELECTRON_RUN_AS_NODE;
    const { port1, port2 } = new MessageChannelMain();
    let utility: UtilityProcess | undefined;
    try {
      utility = utilityProcess.fork(script, [], { env, stdio: ['ignore', 'ignore', 'pipe'], serviceName: 'CogSeed Runtime' });
      utility.postMessage({ type: 'connect-runtime' }, [port2]);
      return { child: utility, transport: createMessagePortHostTransport(port1) };
    } catch (error) {
      port1.close();
      port2.close();
      utility?.kill();
      throw error;
    }
  }
  return connectJsonl(spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'pipe'], env }));
}

export function createRuntimeWorkerService(options: RuntimeWorkerServiceOptions = {}): RuntimeWorkerService {
  const spawnWorker = options.spawnWorker;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? 10_000;
  let worker: RuntimeWorkerConnection | null = null;
  let handshake: Promise<RuntimeWorkerConnection> | null = null;
  const pending = new Map<string, PendingRun>();
  let helloWaiters: Array<{ resolve: () => void; reject: (err: Error) => void; timer: NodeJS.Timeout }> = [];

  function wake(run: PendingRun): void {
    for (const waiter of run.waiters.splice(0)) waiter();
  }

  function rejectAll(error: Error): void {
    for (const waiter of helloWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    for (const run of pending.values()) {
      run.error = error;
      run.done = true;
      run.hostAbort.abort(error);
      wake(run);
    }
    pending.clear();
  }

  function workerStopped(next: RuntimeWorkerConnection, error: Error): void {
    if (worker !== next) return;
    worker = null;
    handshake = null;
    next.transport.close();
    rejectAll(error);
    try { next.child.kill(); } catch {}
  }

  function sendFrame(target: RuntimeWorkerConnection, value: unknown): void {
    try { target.transport.send(value); }
    catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      workerStopped(target, failure);
      throw failure;
    }
  }

  const handleMessage = createWorkerMessageHandler({ helloWaiters, pending, options, sendFrame, wake, currentWorker: () => worker });

  function attach(next: RuntimeWorkerConnection): void {
    worker = next;
    let consecutiveInvalidFrames = 0;
    next.transport.start((parsed) => {
      if (worker !== next) return;
      handleMessage(parsed);
      consecutiveInvalidFrames = 0;
    }, (line, err) => {
      if (worker !== next) return;
      consecutiveInvalidFrames += 1;
      log.warn('invalid runtime worker json', {
        error: logErrorRef(err),
        invalidCount: consecutiveInvalidFrames,
        raw: String(line || '').replace(/\s+/g, ' ').slice(0, MAX_INVALID_JSONL_PREVIEW),
        ...((next.child as { pid?: number }).pid ? { pid: (next.child as { pid?: number }).pid } : {}),
      });
      if (consecutiveInvalidFrames >= MAX_CONSECUTIVE_INVALID_JSONL) {
        workerStopped(next, new Error('CogSeed Runtime worker emitted invalid JSON protocol output'));
      }
    }, () => {
      workerStopped(next, new Error('CogSeed Runtime worker MessagePort disconnected'));
    });
    next.child.stderr?.on('data', (chunk: Buffer) => {
      const text = String(chunk || '').trim();
      if (text) log.warn('runtime worker stderr', { text: text.slice(0, 500) });
    });
    next.child.once('error', (error: unknown) => {
      workerStopped(next, error instanceof Error ? error : new Error('CogSeed Runtime Utility Process fatal error'));
    });
    next.stdin?.on('error', (error: Error) => workerStopped(next, error));
    next.child.once('exit', (code: number | null, signal?: string | null) => {
      workerStopped(next, new Error(`CogSeed Runtime worker exited code=${code ?? ''} signal=${signal ?? ''}`.trim()));
    });
  }

  function ensureWorker(): Promise<RuntimeWorkerConnection> {
    if (handshake) return handshake;
    const shutdownError = new Error('CogSeed Runtime worker stopped by shutdown');
    const startup = Promise.resolve().then(async () => {
      if (handshake !== startup) throw shutdownError;
      const next = spawnWorker ? connectJsonl(await spawnWorker()) : await defaultSpawnWorker();
      if (handshake !== startup) {
        next.child.once('error', () => {});
        next.transport.close();
        try { next.child.kill(); } catch {}
        throw shutdownError;
      }
      attach(next);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('CogSeed Runtime worker handshake timed out')), handshakeTimeoutMs);
        helloWaiters.push({ resolve, reject, timer });
        sendFrame(next, { type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, capabilities: ['host-call-cancel-v1'] });
      });
      return next;
    }).catch((error: Error) => {
      if (handshake === startup) {
        const failed = worker;
        if (failed) {
          workerStopped(failed, error);
        } else {
          handshake = null;
          rejectAll(error);
        }
      }
      throw error;
    });
    handshake = startup;
    return startup;
  }

  async function* run(request: RuntimeRunRequest, opts: { signal?: AbortSignal | null; beforeDispatch?: () => void } = {}): AsyncGenerator<RuntimeEventEnvelope, void, unknown> {
    const target = await ensureWorker();
    if (worker !== target) throw new Error('CogSeed Runtime worker unavailable');
    if (opts.signal?.aborted) {
      yield {
        type: 'error',
        request_id: request.request_id,
        runtime_session_id: request.runtime_session_id,
        status: 'cancelled',
        error: 'cancelled',
      };
      return;
    }
    // Host-only retained source fence after actual startup/hello. It never
    // enters the protocol object and failure sends no run/prompt bytes.
    opts.beforeDispatch?.();
    const pendingRun: PendingRun = {
      request, queue: [], waiters: [], done: false, error: null, seenCalls: new Set(),
      hostAbort: new AbortController(), callControllers: new Map(),
    };
    pending.set(request.request_id, pendingRun);
    const onAbort = () => {
      if (worker !== target || pendingRun.done) return;
      pendingRun.hostAbort.abort();
      try { sendFrame(target, { type: 'cancel', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, request_id: request.request_id }); }
      catch { /* The transport failure has already settled the run. */ }
    };
    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    let browserWait = false;
    try {
      sendFrame(target, request);
      while (!pendingRun.done || pendingRun.queue.length) {
        if (pendingRun.queue.length) {
          const event = pendingRun.queue.shift()!;
          browserWait = event.type === 'error' && event.status === 'failed' && event.metadata?.code === 'browser_verification_required';
          yield event;
          continue;
        }
        if (pendingRun.error) throw pendingRun.error;
        await new Promise<void>((resolve) => pendingRun.waiters.push(resolve));
      }
      if (pendingRun.error) throw pendingRun.error;
    } finally {
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort as any);
      pendingRun.hostAbort.abort();
      if (pending.get(request.request_id) === pendingRun) pending.delete(request.request_id);
      try {
        if (browserWait && !opts.signal?.aborted) await options.onRunSettled?.(request, true);
        else await options.onRunSettled?.(request);
      }
      catch (error) { log.warn('runtime run cleanup failed', { error: logErrorRef(error) }); }
    }
  }

  function steer(userId: string, requestId: string, messageId: string, content: string): boolean {
    const target = worker;
    const run = pending.get(requestId);
    if (!target || !run || run.done || run.request.user_id !== userId
      || run.request.runtime_session_id === undefined
      || typeof messageId !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(messageId)
      || typeof content !== 'string' || !content.trim() || content.length > 4_000) return false;
    try {
      sendFrame(target, {
        type: 'steer',
        protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION,
        request_id: requestId,
        runtime_session_id: run.request.runtime_session_id,
        message_id: messageId,
        content: content.trim(),
      } satisfies RuntimeSteerRequest);
      return true;
    } catch {
      return false;
    }
  }

  async function shutdown(): Promise<void> {
    const target = worker;
    worker = null;
    handshake = null;
    rejectAll(new Error('CogSeed Runtime worker stopped by shutdown'));
    if (!target) return;
    try { sendFrame(target, { type: 'shutdown' }); } catch {}
    try { target.child.kill(); } catch {}
    try { target.transport.close(); } catch {}
    try { await options.onShutdown?.(); }
    catch (error) { log.warn('runtime shutdown cleanup failed', { error: logErrorRef(error) }); }
  }

  return { run, steer, shutdown };
}

function createWorkerMessageHandler({ helloWaiters, pending, options, sendFrame, wake, currentWorker }: {
  helloWaiters: { resolve: () => void; reject: (err: Error) => void; timer: NodeJS.Timeout; }[];
  pending: Map<string, PendingRun>;
  options: RuntimeWorkerServiceOptions;
  sendFrame: (target: RuntimeWorkerConnection, value: unknown) => void;
  wake: (run: PendingRun) => void;
  currentWorker: () => RuntimeWorkerConnection | undefined;
}) {
  function handleMessage(parsed: any): void {
    if (parsed.type === 'hello') {
      const waiters = helloWaiters.splice(0);
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        if (parsed.protocol_version !== COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION) {
          waiter.reject(new Error(`CogSeed Runtime protocol version mismatch: ${parsed.protocol_version}`));
        } else {
          waiter.resolve();
        }
      }
      return;
    }
    if (!parsed.request_id || !pending.has(parsed.request_id)) return;
    const run = pending.get(parsed.request_id)!;
    if (parsed.runtime_session_id !== run.request.runtime_session_id) return;
    if (parsed.type === 'host_tool_cancel') {
      const cancel = parsed as RuntimeHostToolCancel;
      run.callControllers.get(cancel.call_id)?.abort(new Error(`host tool call cancelled: ${cancel.reason}`));
      return;
    }
    if (parsed.type === 'host_tool_call') {
      const call = parsed as RuntimeHostToolCall;
      const target = currentWorker();
      if (!target || typeof call.call_id !== 'string' || !call.call_id || run.seenCalls.has(call.call_id)) return;
      run.seenCalls.add(call.call_id);
      const callController = new AbortController();
      run.callControllers.set(call.call_id, callController);
      const callSignal = AbortSignal.any([run.hostAbort.signal, callController.signal]);
      void (async () => {
        let result: ToolExecutionResult & Pick<TranscriptToolResult, 'correction'> & { persistedOutput?: PersistedOutput };
        try {
          result = options.hostToolHandler
            ? await options.hostToolHandler(call, { request: run.request, signal: callSignal })
            : { content: '[E_RUNTIME_HOST_TOOL_DISABLED] CogSeed host tools are unavailable', isError: true };
        } catch (error) {
          result = { content: error instanceof Error ? error.message : String(error), isError: true };
        } finally {
          run.callControllers.delete(call.call_id);
        }
        const response: RuntimeHostToolResult = {
          type: 'host_tool_result', request_id: call.request_id, runtime_session_id: call.runtime_session_id,
          call_id: call.call_id, content: result.content, ...(result.persistedOutput ? { persistedOutput: result.persistedOutput } : {}), ...(result.execution ? { execution: result.execution } : {}), ...(result.correction ? { correction: result.correction } : {}), ...(result.isError ? { is_error: true } : {}),
        };
        if (currentWorker() === target) {
          try { sendFrame(target, response); }
          catch { /* The transport failure has already settled the run. */ }
        }
      })();
      return;
    }
    run.queue.push(parsed as RuntimeEventEnvelope);
    if (isRuntimeTerminalEvent(parsed as RuntimeEventEnvelope)) {
      run.done = true;
      pending.delete(parsed.request_id);
    }
    wake(run);
  }
  return handleMessage;
}

export const defaultRuntimeWorkerService = createRuntimeWorkerService({
  hostToolHandler: async (call, context) => {
    const { cogseedHostToolRouter } = await import('../cogseed_backend/host-tool-router');
    return cogseedHostToolRouter.handle(call, context);
  },
  onRunSettled: async (request, browserWait) => {
    const { cogseedBrowserManager } = await import('../cogseed_backend/browser-manager');
    await cogseedBrowserManager.settle(request.user_id, request.runtime_session_id, request.request_id, !!browserWait);
  },
  onShutdown: async () => {
    const { cogseedBrowserManager } = await import('../cogseed_backend/browser-manager');
    await cogseedBrowserManager.disposeAll();
  },
});
