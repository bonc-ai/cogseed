/**
 * Embed 子进程桥接 —— 把向量化请求转发给隔离的 ONNX 推理进程。
 *
 * 与 cogseed_runtime/worker-process 同款 spawn 模式：
 *   spawn(process.execPath, [bin/cogseed-embed-worker.cjs], ELECTRON_RUN_AS_NODE)
 * 协议见 bin/cogseed-embed-worker.cjs / kb_embed_worker_entry.ts。
 *
 * 桥接只负责进程生命周期与请求多路复用；失败策略：
 *   - 请求超时/外部取消 → 先发协议级 cancel（协作式中止），宽限内无任何响应
 *     才视为 worker 卡死 kill —— kill 后调用方下次请求自动 respawn（不再粘性失效）。
 *   - spawn/握手失败同样不粘性：下次调用重建子进程。
 * 功能兜底由调用方（kb_embed.ts）分级处理：批量不回退主进程，单条查询才兜底。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

import { embeddingModelDir } from '../paths';
import { createLogger } from '../logger';
import { childWorkerScriptPath, typescriptChildEnv } from '../util/packaged-child-env';

const log = createLogger('kb_embed_bridge');

export interface EmbedBridgeChild {
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: string, listener: (...args: any[]) => void): this;
  once(event: string, listener: (...args: any[]) => void): this;
}

export interface EmbedBridgeRequestOptions {
  /** 请求超时（业务超时 + 余量）。缺省 10 分钟兜底。 */
  timeoutMs?: number;
  /** 外部取消信号：abort 即发协议 cancel 并 reject 调用方。 */
  signal?: AbortSignal;
}

export interface EmbedBridge {
  /** 子进程就绪（模型加载完成）。reject 表示不可用，调用方据此回退。 */
  ready: Promise<void>;
  embedTexts(texts: string[], opts?: EmbedBridgeRequestOptions): Promise<number[][]>;
  /** worker 是否已进入不可恢复失败（进程死亡/卡死被 kill）。true → 调用方应丢弃本桥接。 */
  isFailed(): boolean;
  close(): void;
}

/** 握手超时：模型加载 1-2s，留足余量。 */
const READY_TIMEOUT_MS = 20_000;
/** 无业务超时入参时的请求兜底。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 10 * 60_000;
/** 发出协议 cancel 后等待 worker 响应的宽限；超宽限视为卡死，kill。 */
const CANCEL_GRACE_MS = 10_000;

function defaultSpawnWorker(): EmbedBridgeChild {
  const script = childWorkerScriptPath('cogseed-embed-worker.cjs');
  return spawn(process.execPath, [script], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...typescriptChildEnv(),
      COGSEED_EMBED_MODEL_DIR: embeddingModelDir(),
    },
  }) as ChildProcessWithoutNullStreams;
}

interface PendingRequest {
  resolve: (vectors: number[][]) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export function createEmbedBridge(options: {
  spawnWorker?: () => EmbedBridgeChild;
  /** cancel 宽限（测试可缩短）。缺省 10s。 */
  cancelGraceMs?: number;
} = {}): EmbedBridge {
  const spawnWorker = options.spawnWorker || defaultSpawnWorker;
  const cancelGraceMs = options.cancelGraceMs ?? CANCEL_GRACE_MS;
  let child: EmbedBridgeChild | null = null;
  let seq = 0;
  let closed = false;
  let failed = false;
  const pending = new Map<number, PendingRequest>();
  /** 等待 cancel ack 的宽限计时器；worker 的任何响应都证明它活着 → 全部撤销。 */
  const graceTimers = new Set<NodeJS.Timeout>();

  let readyResolve!: () => void;
  let readyReject!: (err: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  const fail = (err: Error): void => {
    if (failed) return;
    failed = true;
    readyReject(err);
    for (const t of graceTimers) clearTimeout(t);
    graceTimers.clear();
    for (const p of Array.from(pending.values())) {
      clearTimeout(p.timer);
      detachSignal(p);
      p.reject(err);
    }
    pending.clear();
  };

  const detachSignal = (p: PendingRequest): void => {
    if (p.signal && p.onAbort) {
      p.signal.removeEventListener('abort', p.onAbort);
      p.onAbort = undefined;
    }
  };

  function cancelledError(): Error {
    const err = new Error('embed request cancelled');
    (err as Error & { code?: string }).code = 'E_EMBED_CANCELLED';
    return err;
  }

  const handleLine = (line: string): void => {
    // 任何响应都证明 worker 活着：撤销全部 cancel 宽限 kill。
    for (const t of graceTimers) clearTimeout(t);
    graceTimers.clear();
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      readyResolve();
      return;
    }
    if (msg.type === 'fatal') {
      fail(new Error(`embed worker fatal: ${String(msg.error || 'unknown')}`));
      return;
    }
    const id = Number(msg.id);
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    detachSignal(p);
    if (msg.type === 'vectors' && Array.isArray(msg.vectors)) {
      p.resolve(msg.vectors as number[][]);
    } else if (msg.type === 'pong') {
      p.resolve([]);
    } else {
      p.reject(new Error(String(msg.error || `unexpected embed worker response: ${String(msg.type)}`)));
    }
  };

  const readyTimer = setTimeout(() => {
    fail(new Error('embed worker handshake timeout'));
    if (child) {
      try { child.kill(); } catch { /* already gone */ }
    }
  }, READY_TIMEOUT_MS);
  void ready.then(
    () => clearTimeout(readyTimer),
    () => clearTimeout(readyTimer),
  );

  try {
    child = spawnWorker();
    child.on('exit', (code) => {
      if (!closed) fail(new Error(`embed worker exited (code ${String(code)})`));
    });
    child.on('error', (err) => fail(err as Error));
    createInterface({ input: child.stdout }).on('line', handleLine);
    if (child.stderr) {
      child.stderr.on('data', (chunk: Buffer | string) => {
        const text = String(chunk).trim();
        if (text) log.warn('embed worker stderr', { text: text.slice(0, 500) });
      });
    }
  } catch (err) {
    fail(err as Error);
    child = null;
  }

  /** 协作取消：写协议 cancel 并立即 reject 调用方；宽限内 worker 的任何响应
   *  都会清掉宽限计时器（handleLine 入口统一清），否则按卡死 kill。 */
  function cancelPending(reqId: number, err: Error): void {
    const cur = pending.get(reqId);
    if (!cur) return;
    pending.delete(reqId);
    clearTimeout(cur.timer);
    detachSignal(cur);
    try {
      child?.stdin.write(`${JSON.stringify({ type: 'cancel', id: reqId })}\n`);
    } catch {
      /* EPIPE 由 exit/error 监听接管 */
    }
    const grace = setTimeout(() => {
      graceTimers.delete(grace);
      try { child?.kill(); } catch { /* already gone */ }
      fail(err);
    }, cancelGraceMs);
    graceTimers.add(grace);
  }

  function embedTexts(texts: string[], opts: EmbedBridgeRequestOptions = {}): Promise<number[][]> {
    if (!texts.length) return Promise.resolve([]);
    if (!child || failed) return Promise.reject(new Error('embed worker unavailable'));
    const id = ++seq;
    const timeoutMs = Math.max(1_000, Math.trunc(opts.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS));
    return new Promise<number[][]>((resolve, reject) => {
      const p: PendingRequest = {
        resolve,
        reject,
        timer: null as unknown as NodeJS.Timeout,
        signal: opts.signal,
      };
      const cancelRequest = (err: Error): void => {
        if (!pending.has(id)) return;
        cancelPending(id, err);
        reject(err);
      };
      p.timer = setTimeout(() => {
        cancelRequest(new Error('embed worker request timeout'));
      }, timeoutMs);
      pending.set(id, p);
      if (opts.signal) {
        const onAbort = () => cancelRequest(cancelledError());
        p.onAbort = onAbort;
        opts.signal.addEventListener('abort', onAbort, { once: true });
        if (opts.signal.aborted) {
          onAbort();
          return;
        }
      }
      try {
        child!.stdin.write(`${JSON.stringify({ type: 'embed', id, texts })}\n`);
      } catch (err) {
        pending.delete(id);
        clearTimeout(p.timer);
        detachSignal(p);
        fail(err as Error);
        reject(err as Error);
      }
    });
  }

  function close(): void {
    if (closed) return;
    closed = true;
    clearTimeout(readyTimer);
    for (const t of graceTimers) clearTimeout(t);
    graceTimers.clear();
    fail(new Error('embed worker closed'));
    if (child) {
      try { child.kill(); } catch { /* already gone */ }
      child = null;
    }
  }

  return { ready, embedTexts, isFailed: () => failed, close };
}
