import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 夜间子链状态读取失败必须显示分区错误，不能冒充「尚未配置模型」或「没有运行记录」。
 * nightlyError 保留失败信息；读取成功后自愈清空。IPC 由内存桩提供。
 */

const rootDir = resolve(__dirname, '../..');
const viewsSource = readFileSync(resolve(rootDir, 'src/renderer/modules/cognition-assets/views.js'), 'utf8');

const globalScope = globalThis as unknown as Record<string, unknown>;
type Invoke = (channel: string, payload: Record<string, unknown>) => Promise<unknown>;
let invokeImpl: Invoke = async () => ({ ok: true });

const NS = (() => {
  const stub: Record<string, unknown> = {};
  globalScope.window = {
    CogAssets: stub,
    cogseed: { invoke: (channel: string, payload: Record<string, unknown>) => invokeImpl(channel, payload) },
  };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../src/renderer/modules/cognition-assets/core.js');
  return stub as unknown as {
    store: Record<string, unknown>;
    reload: () => Promise<void>;
  };
})();

const nightlyStatus = (overrides: Record<string, unknown> = {}) => ({
  ok: true,
  settings: { enabled: true, nightlyStart: '02:00', nightlyEnd: '06:00', modelCandidates: [] },
  window: { state: 'scheduled', withinWindow: false, nextRunAt: '2026-11-14T02:00:00.000Z' },
  runtime: { running: false, total: 0, done: 0, stopRequested: false },
  lastRun: null,
  recentRuns: [],
  modelSelection: { configured: [] },
  model: { configured: true },
  ...overrides,
});

describe('夜间子链状态读失败的分区错误标记', () => {
  it('status 失败：nightlyError 落标记，nightly 保持空，不冒充未配置', async () => {
    invokeImpl = async (channel) => (channel === 'kstar.nightly.status'
      ? { ok: false, error: 'nightly unreadable', code: 'E_IO' }
      : { ok: true });
    await NS.reload();
    expect(String(NS.store.nightlyError || '')).not.toBe('');
    expect(NS.store.nightly).toBe(null);
  });

  it('status 成功：标记清空、nightly 照常落盘（失败→重试→自愈不卡死）', async () => {
    invokeImpl = async (channel) => (channel === 'kstar.nightly.status' ? nightlyStatus() : { ok: true });
    await NS.reload();
    expect(NS.store.nightlyError).toBe('');
    expect(NS.store.nightly).toMatchObject({ settings: { enabled: true } });
  });

  it('视图不再消费旧模型配置提醒，读取失败仍保持设置未知', () => {
    expect(viewsSource).not.toContain('NS.assetSettings.modelStatus');
    expect(viewsSource).not.toContain('ca-settings-model');
    expect(viewsSource).not.toContain('S.captureModelError');
    expect(viewsSource).toContain('nightlyState');
  });
});
