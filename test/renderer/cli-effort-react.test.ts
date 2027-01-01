import { afterEach, expect, it, vi } from 'vitest';
import { BOT_MODEL_CACHE_TTL_MS, contextWindowForCliModel, formatContextWindow, invalidateBotComposerModelCache, listBotComposerModels, listBotComposerModelsCached, readCliCustomModels, rememberCliCustomModel, resolveBotModel } from '../../src/renderer-next/src/api/composerTools';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); invalidateBotComposerModelCache(); });

function externalFixture(overrides: Record<string, unknown> = {}) {
  vi.stubGlobal('window', { cogseed: { invoke: async () => ({
    scanned: {
      status: 'ready', modelControllable: true, effortControllable: true,
      current: 'claude-sonnet-5', currentEffort: 'high',
      models: [{ id: 'claude-sonnet-5', label: 'Claude Sonnet 5' }, { id: 'claude-opus-4-8', label: 'Claude Opus 4.8' }],
      ...overrides,
    },
    staticModels: [],
  }) } });
}

it('restores CLI effort capability and current-model metadata from listModels', async () => {
  externalFixture();
  const options = await listBotComposerModels({ agent_id: 'cli-1', runtime: { kind: 'cli', cli: 'claude', model_args: '--model' } });
  expect(options).toHaveLength(2);
  expect(options[0]).toMatchObject({ model: 'claude-sonnet-5', reasoning: true, reasoningLevels: ['low', 'high'], current: true, currentEffort: 'high' });
  expect(options[1]).toMatchObject({ model: 'claude-opus-4-8', reasoning: true, reasoningLevels: ['low', 'high'] });
  expect(options[1].current).toBeUndefined();
  expect(resolveBotModel({ model: 'claude-sonnet-5', effort: 'high' }, options)).toEqual({ model: 'claude-sonnet-5', effort: 'high' });
  expect(resolveBotModel({ model: 'claude-sonnet-5', effort: 'off' }, options)).toEqual({ model: 'claude-sonnet-5' });
});

it('keeps the explicit-off level only for CLIs whose legacy capability table allowed it', async () => {
  externalFixture();
  const hermes = await listBotComposerModels({ agent_id: 'cli-2', runtime: { kind: 'p3394-gateway', cli: 'hermes' } });
  expect(hermes[0].reasoningLevels).toEqual(['off', 'low', 'high']);
  const codex = await listBotComposerModels({ agent_id: 'cli-3', runtime: { kind: 'p3394-gateway', cli: 'codex' } });
  expect(codex[0].reasoningLevels).toEqual(['low', 'high']);
});

it('does not invent CLI effort controls when the scanner did not negotiate the capability', async () => {
  vi.stubGlobal('window', { cogseed: { invoke: async () => ({
    scanned: { status: 'ready', modelControllable: true, models: [{ id: 'm', label: 'M' }] }, staticModels: [],
  }) } });
  const options = await listBotComposerModels({ agent_id: 'cli-4', runtime: { kind: 'cli', cli: 'unreported' } });
  expect(options).toEqual([{ model: 'm', label: 'M', reasoning: false }]);
});


it('keeps the legacy per-CLI custom model list newest-first and bounded at 20', async () => {
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  };
  vi.stubGlobal('window', {
    localStorage,
    cogseed: { invoke: async () => ({ scanned: { status: 'ready', modelControllable: true, models: [{ id: 'm', label: 'M' }] }, staticModels: [] }) },
  });
  expect(readCliCustomModels('codex')).toEqual([]);
  for (let i = 0; i < 25; i += 1) rememberCliCustomModel('codex', `custom-${i}`);
  rememberCliCustomModel('codex', 'custom-24');
  expect(readCliCustomModels('codex')).toHaveLength(20);
  expect(readCliCustomModels('codex')[0]).toBe('custom-24');
  expect(readCliCustomModels('codex')).toEqual(Array.from({ length: 20 }, (_, i) => `custom-${24 - i}`));
  expect(readCliCustomModels('claude')).toEqual([]);
  storage.set('cli-custom-models', '{broken');
  expect(readCliCustomModels('codex')).toEqual([]);
});

it('adds remembered custom models to the external model options', async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('window', {
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); } },
    cogseed: { invoke: async () => ({ scanned: { status: 'ready', modelControllable: true, models: [{ id: 'm', label: 'M' }] }, staticModels: [] }) },
  });
  rememberCliCustomModel('codex', 'custom-codex-model');
  const options = await listBotComposerModels({ agent_id: 'cli-5', runtime: { kind: 'cli', cli: 'codex' } });
  expect(options.map(option => option.model)).toEqual(['m', 'custom-codex-model']);
  expect(options[1]).toMatchObject({ label: 'custom-codex-model', reasoning: false });
});


it('reuses a fresh model scan for five minutes, then re-scans; refresh bypasses the cache', async () => {
  let calls = 0;
  let now = 10_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.stubGlobal('window', { cogseed: { invoke: async () => {
    calls += 1;
    return { scanned: { status: 'ready', modelControllable: true, models: [{ id: `m-${calls}`, label: 'M' }] }, staticModels: [] };
  } } });
  const recipient = { agent_id: 'cache-cli', runtime: { kind: 'cli', cli: 'codex' } };
  expect((await listBotComposerModelsCached(recipient)).map(option => option.model)).toEqual(['m-1']);
  expect((await listBotComposerModelsCached(recipient)).map(option => option.model)).toEqual(['m-1']);
  expect(calls).toBe(1);
  expect((await listBotComposerModelsCached(recipient, { refresh: true })).map(option => option.model)).toEqual(['m-2']);
  expect(calls).toBe(2);
  now += BOT_MODEL_CACHE_TTL_MS + 1;
  expect((await listBotComposerModelsCached(recipient)).map(option => option.model)).toEqual(['m-3']);
  expect(calls).toBe(3);
});

it('coalesces simultaneous identical model scans into one IPC call and invalidates on custom model change', async () => {
  let calls = 0;
  let release!: (value: unknown) => void;
  const pending = new Promise(resolve => { release = resolve; });
  vi.stubGlobal('window', { cogseed: { invoke: () => { calls += 1; return pending; } } });
  const recipient = { agent_id: 'parallel-cli', runtime: { kind: 'p3394-gateway', cli: 'codex' } };
  const first = listBotComposerModelsCached(recipient);
  const second = listBotComposerModelsCached(recipient);
  expect(calls).toBe(1);
  release({ scanned: { status: 'ready', modelControllable: true, models: [{ id: 'm', label: 'M' }] }, staticModels: [] });
  expect(await first).toEqual(await second);
  expect(calls).toBe(1);
  invalidateBotComposerModelCache();
  const fourth = listBotComposerModelsCached(recipient);
  expect(calls).toBe(2);
  release({ scanned: { status: 'unavailable', modelControllable: true, models: [] }, staticModels: [] });
  await fourth;
});


it('never lets an invalidated scan or late response overwrite a newer model catalog', async () => {
  const pending: Array<(result: unknown) => void> = [];
  vi.stubGlobal('window', { cogseed: { invoke: () => new Promise(resolve => pending.push(resolve)) } });
  const recipient = { agent_id: 'parallel-cli', runtime: { kind: 'p3394-gateway', cli: 'codex' } };
  const resolve = (i: number, id: string) => pending[i]({
    scanned: { status: 'ready', modelControllable: true, models: [{ id, label: id }] }, staticModels: [],
  });
  const stale = listBotComposerModelsCached(recipient);
  invalidateBotComposerModelCache();
  const normal = listBotComposerModelsCached(recipient);
  const refreshed = listBotComposerModelsCached(recipient, { refresh: true });
  const concurrent = listBotComposerModelsCached(recipient);
  expect(pending).toHaveLength(3);
  resolve(2, 'current');
  expect(await concurrent).toEqual(await refreshed);
  resolve(1, 'old');
  resolve(0, 'previous-account');
  await Promise.all([normal, stale]);
  expect(await listBotComposerModelsCached(recipient)).toMatchObject([{ model: 'current' }]);
  expect(pending).toHaveLength(3);
});

it('restores CLI context-window resolution for Claude aliases and catalogued models', async () => {
  for (const id of ['sonnet', 'opus', 'haiku', 'default', 'opusplan']) expect(contextWindowForCliModel('claude', id)).toBe(200_000);
  expect(contextWindowForCliModel('claude', 'sonnet[1m]')).toBe(1_048_576);
  expect(contextWindowForCliModel('claude', 'claude-sonnet-5')).toBe(200_000);
  expect(contextWindowForCliModel('claude', 'claude-sonnet-5[1m]')).toBe(1_048_576);
  expect(contextWindowForCliModel('claude', '')).toBeNull();
  expect(contextWindowForCliModel('claude', 'unknown')).toBeNull();
  expect(contextWindowForCliModel('codex', 'gpt-5.6-sol', [{ model: 'gpt-5.6-sol', contextWindow: 272_000 }])).toBe(272_000);
  expect(contextWindowForCliModel('codex', 'unknown', [{ model: 'gpt-5.6-sol', contextWindow: 272_000 }])).toBeNull();
  expect(formatContextWindow(200_000)).toBe('200K');
  expect(formatContextWindow(1_048_576)).toBe('1M');
});

it('keeps contextWindow on external model options for the picker', async () => {
  vi.stubGlobal('window', { cogseed: { invoke: async () => ({
    scanned: { status: 'ready', modelControllable: true, models: [{ id: 'ctx-model', label: 'Ctx', contextWindow: 150_000 }] },
    staticModels: [],
  }) } });
  const options = await listBotComposerModels({ agent_id: 'ctx-cli', runtime: { kind: 'cli', cli: 'codex' } });
  expect(options[0]).toMatchObject({ model: 'ctx-model', contextWindow: 150_000 });
  expect(contextWindowForCliModel('codex', 'ctx-model', options)).toBe(150_000);
});
