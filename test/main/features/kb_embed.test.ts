import { spawn } from 'node:child_process';
import Module, { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * kb_embed 失败策略（worker 隔离 v2）：
 *   - 批量失败不回退主进程（分级回退）
 *   - 单条查询才允许进程内兜底
 *   - worker 失败不粘性：下次调用自动 respawn
 *   - 取消（abort）任何规模都不兜底
 */

const factory = vi.hoisted(() => vi.fn());
const fastembedInit = vi.hoisted(() => vi.fn());

vi.mock('../../../src/main/features/kb_embed_bridge', () => ({
  createEmbedBridge: factory,
}));

// Production deliberately loads the CJS entry. Inject at that boundary so
// these tests observe FlagEmbedding.init without loading native ONNX.
const cjs = createRequire(import.meta.url);
const moduleFile = cjs.resolve('fastembed');
const constants = { EmbeddingModel: { CUSTOM: 'custom', BGESmallZH: 'fast-bge-small-zh-v1.5' }, Pooling: { CLS: 'cls' } };
let previousModule: NodeJS.Module | undefined;
function expectedInit(root: string) {
  return {
    model: 'custom', pooling: 'cls', showDownloadProgress: false,
    modelAbsoluteDirPath: join(root, 'fast-bge-small-zh-v1.5'), modelName: 'model_optimized.onnx',
  };
}

function makeFakeBridge(opts: { ready?: boolean; failEmbeds?: boolean; failOnCall?: number } = {}) {
  const { ready = true, failEmbeds = false, failOnCall = 0 } = opts;
  let calls = 0;
  const readyP = ready
    ? Promise.resolve()
    : Promise.reject(new Error('handshake timeout'));
  if (!ready) readyP.catch(() => {}); // ensureBridge 会 await 同一 promise；标记已处理避免 unhandled
  const bridge = {
    ready: readyP,
    embedTexts: vi.fn(async () => {
      calls += 1;
      if (failEmbeds || (failOnCall > 0 && calls <= failOnCall)) {
        const err = new Error('embed worker request timeout');
        throw err;
      }
      return [[9]];
    }),
    isFailed: vi.fn(() => failEmbeds || (failOnCall > 0 && calls > 0 && calls <= failOnCall)),
    close: vi.fn(),
  };
  return bridge;
}

beforeEach(() => {
  vi.resetModules();
  factory.mockReset();
  fastembedInit.mockReset().mockResolvedValue({
    embed: async function* (texts: string[]) { yield texts.map(text => [text.length]); },
  });
  previousModule = cjs.cache[moduleFile];
  const stub = new Module(moduleFile);
  stub.filename = moduleFile;
  stub.loaded = true;
  stub.exports = { ...constants, FlagEmbedding: { init: fastembedInit } };
  cjs.cache[moduleFile] = stub;
});

afterEach(() => {
  if (previousModule) cjs.cache[moduleFile] = previousModule;
  else delete cjs.cache[moduleFile];
});

describe('kb_embed › 失败策略（worker 隔离 v2）', () => {
  it('批量 embed 失败 → 直接上抛，绝不进程内兜底', async () => {
    const bridge = makeFakeBridge({ failEmbeds: true, ready: false });
    factory.mockReturnValue(bridge);
    const kbEmbed = await import('../../../src/main/features/kb_embed');
    await expect(kbEmbed.embedTexts(['a', 'b'])).rejects.toThrow('handshake timeout');
    expect(bridge.embedTexts).not.toHaveBeenCalled();
    expect(fastembedInit).not.toHaveBeenCalled();
  });

  it('批量请求级失败 → 上抛（不吞错、不兜底）', async () => {
    const bridge = makeFakeBridge({ failEmbeds: true });
    factory.mockReturnValue(bridge);
    const kbEmbed = await import('../../../src/main/features/kb_embed');
    await expect(kbEmbed.embedTexts(['a', 'b'])).rejects.toThrow('request timeout');
    expect(bridge.embedTexts).toHaveBeenCalledTimes(1);
    expect(bridge.close).toHaveBeenCalled(); // isFailed → 丢弃桥接
    expect(fastembedInit).not.toHaveBeenCalled();
  });

  it('worker 失败不粘性：下一次调用自动 respawn（新 bridge 实例）', async () => {
    const bridge1 = makeFakeBridge({ failEmbeds: true });
    const bridge2 = makeFakeBridge();
    let n = 0;
    factory.mockImplementation(() => (++n === 1 ? bridge1 : bridge2));
    const kbEmbed = await import('../../../src/main/features/kb_embed');
    await expect(kbEmbed.embedTexts(['a', 'b'])).rejects.toThrow('request timeout');
    await expect(kbEmbed.embedTexts(['a', 'b'])).resolves.toEqual([[9]]);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(bridge1.close).toHaveBeenCalled();
  });

  it('单条查询失败 → 进程内兜底一次', async () => {
    const bridge = makeFakeBridge({ failEmbeds: true });
    factory.mockReturnValue(bridge);
    const kbEmbed = await import('../../../src/main/features/kb_embed');
    const { embeddingModelDir } = await import('../../../src/main/paths');
    await expect(kbEmbed.embedTexts(['only'])).resolves.toEqual([[4]]);
    await expect(kbEmbed.embedQuery('next')).resolves.toEqual([4]);
    expect(fastembedInit).toHaveBeenCalledExactlyOnceWith(expectedInit(embeddingModelDir()));
  });

  it('initializes the isolated worker with the packaged model and CLS pooling before ready', async () => {
    const { createEmbedBridge } = await vi.importActual<typeof import('../../../src/main/features/kb_embed_bridge')>(
      '../../../src/main/features/kb_embed_bridge',
    );
    const modelDir = resolve('fixture resources', 'embedding-model');
    const child = spawn(process.execPath, ['--require', 'tsx/cjs', '--eval', `
      const Module = require('node:module');
      const file = require.resolve('fastembed');
      const stub = new Module(file);
      stub.filename = file;
      stub.loaded = true;
      stub.exports = {
        ...${JSON.stringify(constants)},
        FlagEmbedding: {
          init: async options => {
            require('node:assert/strict').deepEqual(options, ${JSON.stringify(expectedInit(modelDir))});
            return { async *embed(texts) { yield texts.map(text => [text.length]); } };
          },
        },
      };
      require.cache[file] = stub;
      require('./src/main/features/kb_embed_worker_entry.ts');
    `], {
      cwd: resolve(__dirname, '../../..'), timeout: 5000,
      env: { ...process.env, COGSEED_EMBED_MODEL_DIR: modelDir },
    });
    // EOF is the worker's shutdown signal. Keep stdin open through the
    // real bridge handshake and first request, then close through the owner.
    const bridge = createEmbedBridge({ spawnWorker: () => child });
    try {
      await bridge.ready;
      await expect(bridge.embedTexts(['local'])).resolves.toEqual([[5]]);
    } finally { bridge.close(); }
  });

  it('abort 信号 → 任何规模都不兜底，拒绝 E_EMBED_CANCELLED', async () => {
    const bridge = makeFakeBridge({ failEmbeds: true });
    factory.mockReturnValue(bridge);
    const kbEmbed = await import('../../../src/main/features/kb_embed');
    const controller = new AbortController();
    controller.abort();
    await expect(kbEmbed.embedTexts(['a', 'b'], { signal: controller.signal })).rejects.toMatchObject({
      code: 'E_EMBED_CANCELLED',
    });
    expect(bridge.embedTexts).not.toHaveBeenCalled();
    expect(fastembedInit).not.toHaveBeenCalled();
  });
});
