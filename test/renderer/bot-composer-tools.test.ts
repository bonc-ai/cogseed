import { afterEach, expect, it, vi } from 'vitest';
import { listBotComposerModels, openComposerVoice, resolveBotModel } from '../../src/renderer-next/src/api/composerTools';

afterEach(() => vi.unstubAllGlobals());

function voiceFixture(invoke: (channel: string, args: Record<string, unknown>) => Promise<unknown>) {
  const track = Object.assign(new EventTarget(), { stop: vi.fn() });
  const processor = { connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null as null | ((value: unknown) => void) };
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const audioContext = {
    sampleRate: 16_000, state: 'running', destination: {},
    close: vi.fn(async () => {}), createScriptProcessor: () => processor, createMediaStreamSource: () => source,
  };
  let deliver!: (event: Record<string, unknown>) => void;
  const cancelStream = vi.fn();
  const stream = vi.fn((_channel, _payload, onEvent) => {
    deliver = onEvent;
    return { promise: new Promise(() => {}), cancel: cancelStream };
  });
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } });
  vi.stubGlobal('window', { cogseed: { invoke, stream }, AudioContext: function () { return audioContext; } });
  const onFinal = vi.fn();
  const onPartial = vi.fn();
  const onError = vi.fn();
  const voice = openComposerVoice({ onFinal, onPartial, onError });
  return { voice, track, processor, stream, cancelStream, onFinal, onPartial, onError, deliver: (event: Record<string, unknown>) => deliver(event) };
}

it('uses authorized native model catalogs and keeps external selections on the original Agent route', async () => {
  const invoke = vi.fn(async (channel, payload) => {
    if (channel === 'auth.listEntries') return { entries: [
      { provider: 'openai', providerLabel: 'OpenAI', model: 'model-a', modelName: 'Model A' },
      { provider: 'missing', model: 'unavailable-model', modelAvailable: false },
    ] };
    if (channel === 'auth.listModels' && payload.provider === 'openai') return { models: [
      { id: 'model-a', name: 'Model A', reasoning: true },
      { id: 'model-b', name: 'Model B', reasoning: false },
    ] };
    if (channel === 'p3394.external.listModels') return {
      scanned: { status: 'ready', modelControllable: true, models: [{ id: 'external-a', label: 'External A' }] },
      staticModels: [{ id: 'external-b', label: 'Stale fallback' }],
    };
    throw new Error('unexpected IPC');
  });
  vi.stubGlobal('window', { cogseed: { invoke } });

  expect(await listBotComposerModels({ agent_id: 'native' })).toMatchObject([
    { provider: 'openai', model: 'model-a', label: 'Model A', reasoning: true },
    { provider: 'openai', model: 'model-b', label: 'Model B', reasoning: false },
  ]);
  expect(invoke).not.toHaveBeenCalledWith('auth.listModels', { provider: 'missing' });
  expect(await listBotComposerModels({ agent_id: 'peer', runtime: { kind: 'p3394-gateway', cli: 'codex' } }))
    .toEqual([{ model: 'external-a', label: 'External A', reasoning: false }]);
  expect(invoke).toHaveBeenCalledWith('p3394.external.listModels', { agentId: 'peer' });
});

it('only offers declared effort levels and drops stale settings before pinning a draft', async () => {
  const entries = [{ provider: 'test', model: 'known' }];
  const models = [
    { id: 'known', reasoning: true, reasoningLevels: ['high', 'xhigh', 'off'] },
    { id: 'unknown', reasoning: true },
    { id: 'unsupported', reasoning: false, reasoningLevels: ['low'] },
  ];
  vi.stubGlobal('window', { cogseed: { invoke: async (channel: string) => channel === 'auth.listEntries' ? { entries } : { models } } });
  const options = await listBotComposerModels({ agent_id: 'native' });
  expect(options.map(option => option.reasoningLevels)).toEqual([['off', 'high'], [], []]);
  const selected = { ...entries[0], effort: 'high' as const };
  expect(resolveBotModel(selected, options)).toEqual(selected);
  models[0].reasoningLevels = ['off'];
  const refreshed = await listBotComposerModels({ agent_id: 'native' });
  expect(resolveBotModel(selected, refreshed)).toEqual(entries[0]);
  expect(resolveBotModel({ ...selected, provider: 'another' }, refreshed)).toBeNull();
  expect(resolveBotModel(selected, [])).toBeNull();
});

it('does not offer a scanned external catalog when the runtime cannot change models', async () => {
  const models = [{ id: 'read-only', label: 'Read only' }];
  vi.stubGlobal('window', { cogseed: { invoke: async () => ({
    scanned: { status: 'ready', modelControllable: false, models }, staticModels: models,
  }) } });
  expect(await listBotComposerModels({ agent_id: 'peer', runtime: { kind: 'cli', cli: 'fixture', model_args: '--model' } })).toEqual([]);
  expect(await listBotComposerModels({ agent_id: 'peer', runtime: { kind: 'p3394-gateway', cli: 'fixture' } })).toEqual([]);
});

it('keeps identically named models distinguishable when more than one provider is configured', async () => {
  const entries = ['Direct', 'Company'].map(provider => ({ provider, model: 'flash', modelName: 'DeepSeek Flash' }));
  const invoke = vi.fn(async channel => channel === 'auth.listEntries' ? { entries } : { models: [] });
  vi.stubGlobal('window', { cogseed: { invoke } });
  expect(await listBotComposerModels({ agent_id: 'native' })).toMatchObject([
    { provider: 'Direct', label: 'Direct · DeepSeek Flash', configuredDefault: true },
    { provider: 'Company', label: 'Company · DeepSeek Flash', configuredDefault: false },
  ]);
});

it('releases microphone capture and cancels the original session if its scope changes during startup', async () => {
  let resolveStart!: (result: { sessionId: string }) => void;
  const pendingStart = new Promise<{ sessionId: string }>(resolve => { resolveStart = resolve; });
  const invoke = vi.fn(async (channel) => channel === 'stt.start' ? pendingStart : { ok: true });
  const fixture = voiceFixture(invoke);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('stt.start', {}));
  fixture.voice.cancel();
  expect(fixture.track.stop).toHaveBeenCalledOnce();
  resolveStart({ sessionId: 'old-scope' });
  await fixture.voice.ready;
  expect(invoke).toHaveBeenCalledWith('stt.cancel', { sessionId: 'old-scope' });
  expect(fixture.stream).not.toHaveBeenCalled();
  expect(fixture.onFinal).not.toHaveBeenCalled();
});

it('flushes captured audio before stopping and delivers one final transcript', async () => {
  const invoke = vi.fn(async (channel) => {
    if (channel === 'stt.start') return { sessionId: 'recording' };
    if (channel === 'stt.stop') return { text: '识别结果' };
    return { ok: true };
  });
  const fixture = voiceFixture(invoke);
  await fixture.voice.ready;
  fixture.processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => Float32Array.from([1, -1]) } });
  fixture.deliver({ type: 'event', event: { partial: '识别' } });
  await fixture.voice.stop();
  fixture.deliver({ type: 'event', event: { final: '识别结果' } });

  expect(invoke.mock.calls).toEqual([
    ['stt.start', {}],
    ['stt.pushAudio', { sessionId: 'recording', chunk: '/38AgA==' }],
    ['stt.stop', { sessionId: 'recording' }],
  ]);
  expect(fixture.track.stop).toHaveBeenCalledOnce();
  expect(fixture.cancelStream).toHaveBeenCalledOnce();
  expect(fixture.onPartial).toHaveBeenCalledWith('识别');
  expect(fixture.onFinal).toHaveBeenCalledExactlyOnceWith('识别结果');
  expect(fixture.onError).not.toHaveBeenCalled();
});

it('releases a disconnected microphone once and rejects late transcripts', async () => {
  const invoke = vi.fn(async (channel) => channel === 'stt.start' ? { sessionId: 'detached' } : { ok: true });
  const fixture = voiceFixture(invoke);
  await fixture.voice.ready;
  fixture.track.dispatchEvent(new Event('ended'));
  fixture.deliver({ type: 'event', event: { final: 'late' } });
  await fixture.voice.stop();
  expect(fixture.onError).toHaveBeenCalledExactlyOnceWith(expect.any(Error), 'active');
  expect(fixture.track.stop).toHaveBeenCalledOnce();
  expect(fixture.cancelStream).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenLastCalledWith('stt.cancel', { sessionId: 'detached' });
  expect(fixture.onFinal).not.toHaveBeenCalled();
});
