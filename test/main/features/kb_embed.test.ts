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

// 说明：initEmbedder 用 CJS require('fastembed')，vi.mock 拦不住——
// 兜底路径的断言统一走 _setEmbedderForTests 注入口。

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
  fastembedInit.mockClear();
});

afterEach(() => {
  // kb_embed 持有的 bridge 由工厂闭包记录；close 断言在用例内完成。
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
    kbEmbed._setEmbedderForTests({
      embed: async function* (texts: string[]) {
        yield texts.map((t) => [t.length]);
      },
    });
    await expect(kbEmbed.embedTexts(['only'])).resolves.toEqual([[4]]);
    expect(fastembedInit).not.toHaveBeenCalled();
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
  });
});
