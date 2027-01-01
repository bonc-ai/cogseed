/**
 * Embed 子进程入口（隔离的 ONNX 推理进程）。
 *
 * 背景：fastembed/onnxruntime 的推理是同步原生计算，跑在主进程里会成批
 * 占用事件循环（大库回填/建索引期间界面卡顿）。worker_threads 方案曾
 * SIGSEGV（两个线程同时初始化 onnxruntime 的原生资源），按规范改用
 * 独立子进程隔离（AGENTS.md：child-process isolation）。
 *
 * 协议（stdin/stdout JSONL）：
 *   → {"type":"ping","id":n}
 *   ← {"type":"pong","id":n}
 *   → {"type":"embed","id":n,"texts":["..."]}
 *   → {"type":"cancel","id":n}          # out-of-band：绝不排在 in-flight embed 之后
 *   ← {"type":"vectors","id":n,"vectors":[[...]]}
 *   ← {"type":"error","id":n,"error":"..."}   # embed cancelled = 协作式中止 ack
 * 启动完成后输出 {"type":"ready"}；模型初始化失败输出 {"type":"fatal",...} 并退出。
 * 请求严格串行处理（单一 ONNX session 不允许并发推理）。
 *
 * 模型目录由父进程经 COGSEED_EMBED_MODEL_DIR 传入；本入口不 import 任何
 * 应用模块（paths/logger 等），保持子进程依赖面最小。
 */

import { createInterface } from 'node:readline';
import path from 'node:path';

import { installEmbedWorkerGuards, runEmbedWorkerMain } from './kb_embed_worker_guards';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let embedder: any = null;

const EMBED_BATCH_SIZE = 32;
/** 已收到 cancel 的请求 id。cancel 由 readline 监听器同步处理（不经 chain），
 *  保证 in-flight 推理也能在下一个批次边界前看到取消标志。 */
const cancelledIds = new Set<number>();

function cancelledError(): Error {
  const err = new Error('embed cancelled');
  (err as Error & { code?: string }).code = 'E_EMBED_CANCELLED';
  return err;
}

function respond(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function initEmbedder(): Promise<void> {
  if (embedder) return;
  const modelDir = process.env.COGSEED_EMBED_MODEL_DIR || '';
  // 与主进程 kb_embed.ts 同口径：用 CJS 入口 require（fastembed 的 ESM
  // 入口在 tar@7 下会坏）。
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { FlagEmbedding, EmbeddingModel, Pooling } = require('fastembed') as typeof import('fastembed');
  embedder = await FlagEmbedding.init({
    // Keep worker inference strictly offline. The packaged-resource contract
    // uses the fastembed model id as its directory name, while fastembed's
    // built-in cache lookup would derive a different Qdrant_* directory and
    // attempt a network download on a fresh install.
    model: EmbeddingModel.CUSTOM,
    modelAbsoluteDirPath: path.join(modelDir, EmbeddingModel.BGESmallZH),
    modelName: 'model_optimized.onnx',
    pooling: Pooling.CLS,
    showDownloadProgress: false,
  });
}

async function embedTexts(texts: string[], isCancelled: () => boolean): Promise<number[][]> {
  await initEmbedder();
  if (isCancelled()) throw cancelledError();
  const out: number[][] = [];
  const gen = embedder.embed(texts, EMBED_BATCH_SIZE);
  for await (const batch of gen) {
    // 批间协作取消：单批同步推理中途无法打断，但批次边界可以。
    if (isCancelled()) throw cancelledError();
    for (const v of batch) {
      out.push(Array.isArray(v) ? v : Array.from(v as ArrayLike<number>));
    }
  }
  if (out.length !== texts.length) {
    throw new Error(`embed count mismatch: ${out.length} vectors vs ${texts.length} texts`);
  }
  return out;
}

// 请求严格串行：readline 的 async handler 不会被等待，必须自己接链，
// 否则并发推理会打到同一个 ONNX session 上（正是当年线程方案崩溃的形态）。
let chain: Promise<void> = Promise.resolve();

async function handleEmbed(req: any): Promise<void> {
  const id = Number(req.id);
  const isCancelled = Number.isFinite(id) ? () => cancelledIds.has(id) : () => false;
  const texts = Array.isArray(req.texts) ? req.texts.filter((t: unknown) => typeof t === 'string') : [];
  try {
    const vectors = await embedTexts(texts, isCancelled);
    cancelledIds.delete(id);
    respond({ type: 'vectors', id: req.id ?? null, vectors });
  } catch (err) {
    cancelledIds.delete(id);
    respond({ type: 'error', id: req.id ?? null, error: (err as Error)?.message || String(err) });
  }
}

async function main(): Promise<void> {
  try {
    await initEmbedder();
    respond({ type: 'ready' });
  } catch (err) {
    respond({ type: 'fatal', error: (err as Error)?.message || String(err) });
    process.exitCode = 1;
    return;
  }
  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line: string) => {
    let req: any;
    try {
      req = JSON.parse(line);
    } catch {
      respond({ type: 'error', id: null, error: 'invalid json' });
      return;
    }
    if (!req || typeof req !== 'object') return;
    if (req.type === 'cancel') {
      // out-of-band：同步登记取消标志，绝不排队——in-flight 推理在批次边界看到它。
      const id = Number(req.id);
      if (Number.isFinite(id)) cancelledIds.add(id);
      return;
    }
    if (req.type === 'ping') {
      respond({ type: 'pong', id: req.id ?? null });
      return;
    }
    if (req.type !== 'embed') {
      respond({ type: 'error', id: req.id ?? null, error: `unknown request type: ${String(req.type)}` });
      return;
    }
    chain = chain
      .then(() => handleEmbed(req))
      .catch((err) => {
        respond({ type: 'error', id: null, error: (err as Error)?.message || String(err) });
      });
  });
}

// 护栏必须装在 main() 之前：模型初始化（数秒）期间父进程可能已经 kill 掉本进程
// 或关闭读端，此时写 ready/fatal 会拿到 EPIPE —— 没有护栏时它会变成未捕获异常，
// 进程在已加载 onnxruntime 的情况下 abort（macOS 每次留一份崩溃报告）。
installEmbedWorkerGuards();
void runEmbedWorkerMain(main);
