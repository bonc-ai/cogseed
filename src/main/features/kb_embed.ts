/**
 * Singleton wrapper around `fastembed`'s FlagEmbedding. Initialized lazily on
 * the first `embed()` call — model load is ~1-2s (tokenizer + ONNX session).
 * Subsequent calls reuse the session.
 *
 * Embedder is global (not per-uid): the model is identical for every user,
 * just a shared inference engine. There's no per-uid state.
 *
 * A previous iteration spawned 2 `worker_threads` each holding its own
 * FlagEmbedding to get real parallelism. That crashed hard (SIGSEGV) during
 * vectorization — two `worker_threads` both racing onnxruntime-node's native
 * init (OpenMP threadpool + native allocators) is a known-unsafe pattern.
 * Reverted to single-session; parallelism lives on the cross-file pipeline
 * in `kb_indexer.ts` instead.
 *
 * Testability: the whole module is mock-friendly via `vi.mock('../features/kb_embed')`.
 * Tests should mock to avoid the 95MB model load on every test run.
 */

import { Mutex } from 'async-mutex';
import path from 'node:path';

import { embeddingModelDir } from '../paths';
import { createLogger } from '../logger';
import { createEmbedBridge, type EmbedBridge } from './kb_embed_bridge';

const log = createLogger('kb_embed');

/**
 * Chunks per forward pass. Kept at 32 — previously tried 64 and hit a hard
 * onnxruntime-node crash (`SIGTRAP` inside `BFCArena::AllocateRawInternal`
 * during the transformer attention compute) because attention memory scales
 * `batch × seq²`: doubling the batch doubles the peak allocation, which
 * pushed it past what Electron's process could service. 32 is the known-
 * stable ceiling for bge-small-zh on desktop hardware.
 */
const EMBED_BATCH_SIZE = 32;

// ── 隔离子进程优先，单条查询进程内兜底 ───────────────────────────────
// ONNX 推理是同步原生计算，放主进程会成批占用事件循环。子进程不可用
// （spawn 失败 / 握手超时 / 中途崩溃 / 请求超时）时：
//   · 批量 embed（索引链路）直接失败上抛 → 文件标 failed、队列继续，
//     绝不把大批量推理塞回负责界面的主进程；
//   · 仅单条查询（kb_search 的 1 条文本，毫秒级）允许进程内兜底。
// worker 失败不粘性：失败即丢弃桥接，下一次调用自动重建子进程（自愈）。
let _bridge: EmbedBridge | null = null;
/** closeEmbedder 之后的硬停位：应用退出流程中不再重建子进程。 */
let _closed = false;
const _bridgeStartLock = new Mutex();

export interface EmbedOptions {
  /** 外部取消信号：abort 触发协议级 cancel，推理在批次边界协作中止。 */
  signal?: AbortSignal;
  /** 桥接层请求超时（业务超时 + 余量）。缺省 10 分钟兜底。 */
  requestTimeoutMs?: number;
}

function cancelledError(): Error {
  const err = new Error('embed request cancelled');
  (err as Error & { code?: string }).code = 'E_EMBED_CANCELLED';
  return err;
}

function isCancellation(err: unknown, signal?: AbortSignal): boolean {
  return (err as { code?: unknown } | null)?.code === 'E_EMBED_CANCELLED' || !!signal?.aborted;
}

async function ensureBridge(): Promise<EmbedBridge> {
  if (_closed) throw new Error('embedder closed');
  if (_bridge) return _bridge;
  return _bridgeStartLock.runExclusive(async () => {
    if (_closed) throw new Error('embedder closed');
    if (_bridge) return _bridge;
    const bridge = createEmbedBridge();
    _bridge = bridge;
    try {
      await bridge.ready;
    } catch (err) {
      // spawn/握手失败：丢弃占位，下一次调用自动重试（不粘性）。
      if (_bridge === bridge) _bridge = null;
      throw err;
    }
    log.info('embed worker ready');
    return bridge;
  });
}

async function embedViaWorker(texts: string[], opts: EmbedOptions): Promise<number[][]> {
  const bridge = await ensureBridge();
  try {
    return await bridge.embedTexts(texts, {
      ...(opts.requestTimeoutMs ? { timeoutMs: opts.requestTimeoutMs } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (err) {
    // worker 已死/卡死被 kill → 丢弃桥接，下一次调用自动 respawn。
    // 请求级错误（含协作取消 ack）保留健康 worker，避免无谓的模型重载。
    if (bridge.isFailed()) dropBridge();
    throw err;
  }
}

function dropBridge(): void {
  if (!_bridge) return;
  try { _bridge.close(); } catch { /* already gone */ }
  _bridge = null;
}

// Loaded lazily so test code that mocks this module never touches fastembed.
// Use require() deliberately: fastembed's ESM entry imports `tar` as a default
// export, which breaks with tar@7. The CJS entry stays compatible.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _embedder: any = null;
const _initLock = new Mutex();

async function initEmbedder(): Promise<void> {
  if (_embedder) return;
  await _initLock.runExclusive(async () => {
    if (_embedder) return;
    const started = Date.now();
    const { FlagEmbedding, EmbeddingModel, Pooling } = require('fastembed') as typeof import('fastembed');
    _embedder = await FlagEmbedding.init({
      // The installer ships the pinned model under the contract directory.
      // `EmbeddingModel.BGESmallZH` uses fastembed's cache naming convention
      // (`Qdrant_bge-small-zh-v1.5`) and would try Hugging Face when that cache
      // directory is absent. Custom mode makes the offline resource explicit.
      model: EmbeddingModel.CUSTOM,
      modelAbsoluteDirPath: path.join(embeddingModelDir(), EmbeddingModel.BGESmallZH),
      modelName: 'model_optimized.onnx',
      pooling: Pooling.CLS,
      // Model files come bundled with the installer (see resources/embedding-model);
      // any attempt to download is a bug — never silently spinner-download.
      showDownloadProgress: false,
    });
    log.info(`initialized in ${Date.now() - started}ms (model=bge-small-zh-v1.5, dim=512)`);
  });
}

async function embedInProcess(texts: string[]): Promise<number[][]> {
  await initEmbedder();
  const out: number[][] = [];
  const gen = _embedder.embed(texts, EMBED_BATCH_SIZE);
  for await (const batch of gen) {
    // Each yield: batch of TypedArray / number[] embeddings. Normalise to plain
    // number[] so downstream encoding to Float32Array is unambiguous.
    for (const v of batch) {
      out.push(Array.isArray(v) ? v : Array.from(v as ArrayLike<number>));
    }
    // 兜底路径的批次间让出主循环（子进程路径不需要）：推理是同步原生
    // 计算，长文本回填时连续占用事件循环会让 IPC/UI 排队。每批之间让
    // 一次 macrotask 轮转；结果完全一致。
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  if (out.length !== texts.length) {
    throw new Error(`embed count mismatch: ${out.length} vectors vs ${texts.length} texts`);
  }
  return out;
}

/**
 * Produce a 512-dim unit-normalised embedding for each input text. Preserves
 * input order 1:1. Throws on empty input or model load failure.
 *
 * 失败策略（分级回退）：
 *   · 批量（texts.length > 1）：worker 失败直接上抛，不做进程内兜底——
 *     索引链路标 failed 继续队列，主进程绝不承接批量推理；
 *   · 单条（texts.length === 1，kb_search 查询）：worker 失败时进程内
 *     兜底一次，毫秒级计算不构成 UI 威胁；
 *   · 取消（signal abort / E_EMBED_CANCELLED）：任何规模都不兜底。
 */
export async function embedTexts(texts: string[], opts: EmbedOptions = {}): Promise<number[][]> {
  if (!texts.length) return [];
  if (opts.signal?.aborted) throw cancelledError();
  try {
    return await embedViaWorker(texts, opts);
  } catch (err) {
    if (isCancellation(err, opts.signal)) throw err;
    if (texts.length !== 1) {
      log.warn('embed worker failed; batch rejected without in-process fallback', {
        batch: texts.length,
        error: (err as Error)?.message || String(err),
      });
      throw err;
    }
    log.warn('embed worker unavailable; single-query in-process fallback', {
      error: (err as Error)?.message || String(err),
    });
  }
  return embedInProcess(texts);
}

/** Test seam: install a fake embedder so unit tests never load the 95MB model. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function _setEmbedderForTests(embedder: any): void {
  _embedder = embedder;
}

/** Embed a single query. Shortcut for `embedTexts([q])[0]`. */
export async function embedQuery(query: string): Promise<number[]> {
  const vs = await embedTexts([query]);
  return vs[0];
}

/** Close + release the ONNX session. Should be called on app shutdown. */
export function closeEmbedder(): void {
  _closed = true;
  dropBridge();
  if (!_embedder) return;
  try {
    // fastembed doesn't expose a release API; we just drop the reference and
    // let GC clean up the ONNX InferenceSession. onnxruntime-node has a known
    // mutex race on process-exit teardown — harmless but noisy.
    _embedder = null;
  } catch (err) {
    log.warn(`close: ${(err as Error).message}`);
  }
}
