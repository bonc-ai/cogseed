import { describe, expect, it } from 'vitest';

/**
 * 按需 loader 失败不得通过 notify 自激成请求循环。
 * 失败路径不 notify，成功路径照常通知；后续用户操作或其他区块通知时，
 * failed 状态仍可重拉。测试以 mock IPC 计数核对该通知边界。
 */

const globalScope = globalThis as unknown as Record<string, unknown>;
type Invoke = (channel: string, payload: Record<string, unknown>) => Promise<unknown>;
let invokeImpl: Invoke = async () => ({ ok: true });
const ipcCounts = new Map<string, number>();
const invoke = (channel: string, payload: Record<string, unknown>) => {
  ipcCounts.set(channel, (ipcCounts.get(channel) || 0) + 1);
  return invokeImpl(channel, payload);
};
const count = (channel: string) => ipcCounts.get(channel) || 0;

const NS = (() => {
  const stub: Record<string, unknown> = {};
  globalScope.window = {
    CogAssets: stub,
    cogseed: { invoke },
  };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../src/renderer/modules/cognition-assets/core.js');
  return stub as unknown as {
    store: Record<string, unknown>;
    notify: () => void;
    onChange: (fn: () => void) => () => void;
    loadImprovementOutcomes: (force?: boolean) => Promise<void>;
    loadKstarFailures: (force?: boolean) => Promise<void>;
  };
})();

async function settle() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe('按需 loader 失败不 notify', () => {
  it('标签加载器已退役，重绘不请求标签库', async () => {
    expect((NS as unknown as Record<string, unknown>).loadTags).toBeUndefined();
    const before = count('recall.tags.list');
    NS.notify();
    await settle();
    expect(count('recall.tags.list')).toBe(before);
  });
});
