import { createInterface } from 'node:readline';

import {
  COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION,
  type RuntimeEventEnvelope,
  type RuntimeHostToolCancel,
  type RuntimeHostToolResult,
  type RuntimeRunRequest,
  type RuntimeSteerMessage,
  type RuntimeSteerRequest,
} from './protocol';
import {
  createDefaultNativeRuntimeExecutor,
  type RuntimeExecutor,
} from './runtime-executor';
import { createRuntimeHostToolClient } from './kernel/tools/host-tools';

export type { RuntimeExecutor } from './runtime-executor';

export interface RuntimeWorkerTransport {
  messages: AsyncIterable<unknown>;
  postMessage(value: unknown): void;
  close(): void;
}

function jsonlTransport(): RuntimeWorkerTransport {
  const lines = createInterface({ input: process.stdin });
  return {
    messages: (async function* () {
      for await (const line of lines) {
        if (!line.trim()) continue;
        let message: unknown;
        try { message = JSON.parse(line); }
        catch { continue; }
        yield message;
      }
    })(),
    postMessage(value) { process.stdout.write(`${JSON.stringify(value)}\n`); },
    close() {
      lines.close();
      process.stdin.pause();
    },
  };
}

async function* echoExecutor(request: RuntimeRunRequest, opts: { signal?: AbortSignal | null } = {}): AsyncIterable<RuntimeEventEnvelope> {
  if (opts.signal?.aborted) {
    yield { type: 'error', request_id: request.request_id, runtime_session_id: request.runtime_session_id, status: 'cancelled', error: 'cancelled' };
    return;
  }
  yield { type: 'event', request_id: request.request_id, runtime_session_id: request.runtime_session_id, status: 'started', text: 'started' };
  yield { type: 'result', request_id: request.request_id, runtime_session_id: request.runtime_session_id, status: 'completed', text: request.task };
}


function createHostSmokeExecutor(hostToolClient: ReturnType<typeof createRuntimeHostToolClient>): RuntimeExecutor {
  return async function* hostSmoke(request, opts = {}) {
    yield { type: 'event', request_id: request.request_id, runtime_session_id: request.runtime_session_id, status: 'started', text: 'started' };
    const parsed = JSON.parse(request.task) as { hostTools?: Array<{ name: any; input?: Record<string, unknown> }> };
    const results: Array<{ name: string; content: string }> = [];
    for (const item of parsed.hostTools ?? []) {
      const result = await hostToolClient.call({ requestId: request.request_id, runtimeSessionId: request.runtime_session_id, name: item.name, input: item.input ?? {}, signal: opts.signal });
      if (result.isError) {
        yield { type: 'error', request_id: request.request_id, runtime_session_id: request.runtime_session_id, status: opts.signal?.aborted ? 'cancelled' : 'failed', error: result.content };
        return;
      }
      results.push({ name: item.name, content: result.content });
    }
    yield { type: 'result', request_id: request.request_id, runtime_session_id: request.runtime_session_id, status: 'completed', text: JSON.stringify(results) };
  };
}

/** Production always selects the CogSeed Native executor. The echo path is test-only. */
export function selectRuntimeExecutor(deps: {
  env?: Record<string, string | undefined>;
  nativeExecutor?: RuntimeExecutor;
  echo?: RuntimeExecutor;
} = {}): RuntimeExecutor {
  const env = deps.env ?? process.env;
  if (env.COGSEED_COGSEED_RUNTIME_TEST_ECHO === '1') return deps.echo ?? echoExecutor;
  return deps.nativeExecutor ?? createDefaultNativeRuntimeExecutor();
}

export async function runRuntimeWorker(
  executor?: RuntimeExecutor,
  transport: RuntimeWorkerTransport = jsonlTransport(),
): Promise<void> {
  const write = (value: unknown) => transport.postMessage(value);
  let hostCanCancel = false;
  const hostToolClient = createRuntimeHostToolClient(write, { canCancel: () => hostCanCancel });
  const selectedExecutor = executor ?? (process.env.COGSEED_COGSEED_RUNTIME_TEST_HOST_ECHO === '1'
    ? createHostSmokeExecutor(hostToolClient)
    : selectRuntimeExecutor({ nativeExecutor: createDefaultNativeRuntimeExecutor({ hostToolClient }) }));
  const controllers = new Map<string, AbortController>();
  const steerQueues = new Map<string, RuntimeSteerMessage[]>();
  const steerSessions = new Map<string, string>();
  try {
    for await (const frame of transport.messages) {
      if (!frame || typeof frame !== 'object' || !('type' in frame)) continue;
      const msg = frame as Record<string, unknown>;
      if (msg.type === 'host_tool_result') {
        hostToolClient.resolve(msg as unknown as RuntimeHostToolResult);
        continue;
      }
      if (msg.type === 'host_tool_cancel') {
        const cancel = msg as unknown as RuntimeHostToolCancel;
        hostToolClient.cancel(cancel.call_id, cancel.reason, cancel);
        continue;
      }
      if (msg.type === 'hello') {
        hostCanCancel = Array.isArray(msg.capabilities) && msg.capabilities.includes('host-call-cancel-v1');
        write({ type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, capabilities: ['run', 'cancel', 'steer-v1', 'health', 'shutdown', 'cogseed-host-tools-v1', 'host-call-cancel-v1'] });
        continue;
      }
      if (msg.type === 'steer') {
        const steer = msg as unknown as RuntimeSteerRequest;
        const queue = typeof steer.request_id === 'string' ? steerQueues.get(steer.request_id) : undefined;
        if (steer.protocol_version === COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION && queue
          && steer.runtime_session_id === steerSessions.get(steer.request_id)
          && typeof steer.message_id === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(steer.message_id)
          && typeof steer.content === 'string' && steer.content.trim() && steer.content.length <= 4_000) {
          queue.push({ id: steer.message_id, content: steer.content });
        }
        continue;
      }
      if (msg.type === 'health') {
        write({ type: 'event', request_id: msg.request_id || 'health', runtime_session_id: '', status: 'running', text: 'ok' });
        continue;
      }
      if (msg.type === 'shutdown') break;
      if (msg.type === 'cancel') {
        if (typeof msg.request_id === 'string') controllers.get(msg.request_id)?.abort();
        continue;
      }
      if (msg.type !== 'run') continue;
      const req = msg as unknown as RuntimeRunRequest;
      if (req.protocol_version !== COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION) {
        write({ type: 'error', request_id: req.request_id, runtime_session_id: req.runtime_session_id, status: 'failed', error: 'protocol version mismatch' });
        continue;
      }
      const controller = new AbortController();
      controllers.set(req.request_id, controller);
      const steering: RuntimeSteerMessage[] = [];
      steerQueues.set(req.request_id, steering);
      steerSessions.set(req.request_id, req.runtime_session_id);
      void (async () => {
        try {
          for await (const event of selectedExecutor(req, {
            signal: controller.signal,
            drainSteer: () => steering.splice(0),
          })) write(event);
        } catch (err) {
          write({ type: 'error', request_id: req.request_id, runtime_session_id: req.runtime_session_id, status: controller.signal.aborted ? 'cancelled' : 'failed', error: (err as Error).message || String(err) });
        } finally {
          controllers.delete(req.request_id);
          steerQueues.delete(req.request_id);
          steerSessions.delete(req.request_id);
        }
      })();
    }
  } finally {
    for (const controller of controllers.values()) controller.abort();
    selectedExecutor.dispose?.();
    hostToolClient.rejectAll(new Error('CogSeed Runtime worker stopped'));
    transport.close();
  }
}
