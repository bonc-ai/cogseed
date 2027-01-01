import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';


const source = fs.readFileSync(path.join(process.cwd(), 'src/main/preload.js'), 'utf8');

type Listener = (event: unknown, payload?: unknown) => void;
type WindowListener = (event: Record<string, unknown>) => void;

function loadPreload(bootResponse: unknown = null, options: {
  argv?: string[];
  AudioContext?: unknown;
  env?: Record<string, string>;
  navigator?: unknown;
  platform?: string;
  resourcesPath?: string;
} = {}) {
  const exposed: Record<string, unknown> = {};
  const listeners = new Map<string, Set<Listener>>();
  const windowListeners = new Map<string, Set<WindowListener>>();
  const ipcRenderer = {
    sendSync: vi.fn(() => bootResponse),
    invoke: vi.fn(async (_channel: string, payload?: unknown) => ({ ok: true, payload })),
    send: vi.fn(),
    on: vi.fn((channel: string, listener: Listener) => {
      const set = listeners.get(channel) || new Set<Listener>();
      set.add(listener);
      listeners.set(channel, set);
    }),
    removeListener: vi.fn((channel: string, listener: Listener) => {
      listeners.get(channel)?.delete(listener);
    }),
  };
  const contextBridge = {
    exposeInMainWorld: vi.fn((key: string, value: unknown) => {
      exposed[key] = value;
    }),
  };
  const window = {
    AudioContext: options.AudioContext,
    addEventListener: vi.fn((type: string, listener: WindowListener) => {
      const set = windowListeners.get(type) || new Set<WindowListener>();
      set.add(listener);
      windowListeners.set(type, set);
    }),
  };
  const document = {
    readyState: 'complete',
    getElementById: () => null,
    querySelector: (selector: string) => selector === '[data-assistant-directory-state]'
      ? { getAttribute: () => 'ready' }
      : null,
    body: {},
  };
  const sandbox = {
    require: (id: string) => {
      if (id !== 'electron') throw new Error(`unexpected require: ${id}`);
      return { contextBridge, ipcRenderer, webUtils: undefined };
    },
    process: {
      argv: options.argv || [],
      env: options.env || {},
      platform: options.platform || 'linux',
      resourcesPath: options.resourcesPath || '',
    },
    window,
    document,
    navigator: options.navigator,
    MutationObserver: class { observe() {} disconnect() {} },
    console,
    btoa,
    Date,
    Error,
    Promise,
    Object,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(source, sandbox, { filename: 'preload.js' });
  const api = exposed.cogseed as {
    invoke: (channel: string, payload?: unknown) => Promise<unknown>;
    stream: (channel: string, payload: unknown, onEvent?: (event: unknown) => void) => {
      promise: Promise<void>;
      cancel: () => void;
    };
    onPushEvent: (channel: string, handler: (payload: unknown) => void) => () => void;
    log: (record: unknown) => void;
  };
  const emit = (channel: string, payload?: unknown) => {
    for (const listener of [...(listeners.get(channel) || [])]) listener({}, payload);
  };
  const dispatchWindow = (type: string, event: Record<string, unknown>) => {
    for (const listener of [...(windowListeners.get(type) || [])]) listener(event);
  };
  return {
    api,
    emit,
    exposed,
    ipcRenderer,
    contextBridge,
    listeners,
    dispatchWindow,
  };
}

describe('preload bridge', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('exposes a validated synchronous i18n bundle and rejects incomplete boot data', () => {
    const valid = loadPreload({ ok: true, lang: 'zh-CN', tables: { 'zh-CN': { hello: '你好' } } });
    expect(valid.exposed.__cogseedI18nBoot).toEqual({
      lang: 'zh-CN', tables: { 'zh-CN': { hello: '你好' } },
    });

    const invalid = loadPreload({ ok: true, lang: 'en', tables: { 'zh-CN': {} } });
    expect(invalid.exposed.__cogseedI18nBoot).toBeNull();
  });

  it('exposes only the canonical CogSeed bridge', () => {
    const { exposed } = loadPreload();
    expect(exposed.cogseed).toBeDefined();
    expect(exposed.cogseed).not.toHaveProperty('expenseWorkbench');
    expect(Object.keys(exposed)).toEqual(expect.arrayContaining(['cogseed', '__cogseedI18nBoot']));
  });

  it('routes invokes through one envelope', async () => {
    const { api, ipcRenderer } = loadPreload();

    await api.invoke('feature.read');
    await api.invoke('feature.write', { enabled: true, purge: true });

    expect(ipcRenderer.invoke).toHaveBeenNthCalledWith(1, 'cogseed.invoke', {
      channel: 'feature.read', payload: {},
    });
    expect(ipcRenderer.invoke).toHaveBeenNthCalledWith(2, 'cogseed.invoke', {
      channel: 'feature.write', payload: { enabled: true, purge: true },
    });
  });

  it('enforces the push-event allow-list and removes the exact listener', () => {
    const { api, emit, ipcRenderer } = loadPreload();
    const handler = vi.fn();

    expect(() => api.onPushEvent('account:session-secret', handler)).toThrow(/not allowed/);
    const unsubscribe = api.onPushEvent('marketplace:changed', handler);
    emit('marketplace:changed', { id: 'a' });
    unsubscribe();
    emit('marketplace:changed', { id: 'b' });

    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith({ id: 'a' });
    const registered = ipcRenderer.on.mock.calls.find(([channel]) => channel === 'marketplace:changed')?.[1];
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith('marketplace:changed', registered);
  });

  it('only exposes the specific background signal, not arbitrary window events', () => {
    const { api, emit } = loadPreload();
    const handler = vi.fn();
    expect(() => api.onPushEvent('window:other', handler)).toThrow(/not allowed/);
    const off = api.onPushEvent('window:hidden', handler);
    emit('window:hidden', {});
    off();
    emit('window:hidden', {});
    expect(handler).toHaveBeenCalledExactlyOnceWith({});
  });

  it('delivers stream events, resolves on done, and cleans the listener', async () => {
    const { api, emit, ipcRenderer, listeners } = loadPreload();
    const onEvent = vi.fn();
    const stream = api.stream('chat.send', { cid: 'c' }, onEvent);
    const start = ipcRenderer.send.mock.calls[0];
    const request = start[1] as { requestId: string };
    const eventChannel = `stream:${request.requestId}`;

    expect(start[0]).toBe('cogseed.streamStart');
    emit(eventChannel, { type: 'delta', text: 'hello' });
    emit(eventChannel, null);
    emit(eventChannel, { type: 'done' });
    await expect(stream.promise).resolves.toBeUndefined();

    expect(onEvent).toHaveBeenCalledWith({ type: 'delta', text: 'hello' });
    expect(listeners.get(eventChannel)?.size || 0).toBe(0);
  });

  it('cancels main work and rejects when an event callback throws', async () => {
    const { api, emit, ipcRenderer, listeners } = loadPreload();
    const stream = api.stream('chat.send', {}, () => { throw new Error('renderer failed'); });
    const request = ipcRenderer.send.mock.calls[0][1] as { requestId: string };
    const eventChannel = `stream:${request.requestId}`;
    const rejected = expect(stream.promise).rejects.toThrow('renderer failed');

    emit(eventChannel, { type: 'delta' });

    await rejected;
    expect(ipcRenderer.send).toHaveBeenCalledWith('cogseed.streamCancel', request.requestId);
    expect(listeners.get(eventChannel)?.size || 0).toBe(0);
  });

  it('marks explicit cancellation as AbortError after main confirms done', async () => {
    const { api, emit, ipcRenderer } = loadPreload();
    const stream = api.stream('chat.send', {}, vi.fn());
    const request = ipcRenderer.send.mock.calls[0][1] as { requestId: string };
    const rejected = expect(stream.promise).rejects.toMatchObject({
      name: 'AbortError', message: 'stream cancelled',
    });

    stream.cancel();
    stream.cancel();
    emit(`stream:${request.requestId}`, { type: 'done' });

    await rejected;
    expect(ipcRenderer.send.mock.calls.filter(([channel]) => channel === 'cogseed.streamCancel')).toHaveLength(1);
  });

  it('keeps renderer logging failures from escaping to UI code', async () => {
    const { api, ipcRenderer } = loadPreload();
    ipcRenderer.invoke.mockRejectedValueOnce(new Error('main unavailable'));
    expect(() => api.log({ level: 'info' })).not.toThrow();
    await Promise.resolve();

    ipcRenderer.invoke.mockImplementationOnce(() => { throw new Error('bridge unavailable'); });
    expect(() => api.log({ level: 'info' })).not.toThrow();
  });

  it('does not activate the packaged STT smoke without the private renderer argument', async () => {
    const getUserMedia = vi.fn();
    const preload = loadPreload(null, {
      navigator: { mediaDevices: { getUserMedia } },
    });

    preload.dispatchWindow('DOMContentLoaded', {});
    await Promise.resolve();

    expect(getUserMedia).not.toHaveBeenCalled();
    expect(preload.ipcRenderer.invoke).not.toHaveBeenCalledWith(
      'cogseed.packagedSttSmokeReady',
      expect.anything(),
    );
  });

  it('starts the packaged STT smoke when the renderer is already ready without requiring main-only environment variables', async () => {
    const preload = loadPreload(null, {
      argv: ['--cogseed-packaged-stt-smoke'],
      navigator: { mediaDevices: { getUserMedia: vi.fn(async () => { throw new Error('no microphone'); }) } },
      platform: 'win32',
    });

    await vi.waitFor(() => {
      expect(preload.ipcRenderer.invoke).toHaveBeenCalledWith(
        'cogseed.packagedSttSmokeReady',
        expect.objectContaining({ failureCount: 1 }),
      );
    });
  });

  it('starts the packaged launch smoke when the renderer is already ready', async () => {
    const preload = loadPreload(null, {
      argv: ['--cogseed-packaged-launch-smoke'],
    });

    await vi.waitFor(() => {
      expect(preload.ipcRenderer.invoke).toHaveBeenCalledWith(
        'cogseed.packagedLaunchSmokeReady',
        expect.objectContaining({
          preloadLoaded: true,
          rendererReadyState: 'complete',
        }),
      );
    });
  });

  it('drives the packaged STT smoke through media capture and the canonical bridge', async () => {
    let processor: { onaudioprocess: null | ((event: unknown) => void) } | null = null;
    const track = { readyState: 'live', stop: vi.fn() };
    const mediaStream = { getAudioTracks: () => [track], getTracks: () => [track] };
    class FakeAudioContext {
      state = 'running';
      destination = {};
      createMediaStreamSource() { return { connect: vi.fn(), disconnect: vi.fn() }; }
      createScriptProcessor() {
        processor = { onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() } as never;
        return processor;
      }
      close = vi.fn(async () => undefined);
      resume = vi.fn(async () => undefined);
    }
    const preload = loadPreload(null, {
      argv: ['--cogseed-packaged-stt-smoke'],
      AudioContext: FakeAudioContext,
      env: {
        COGSEED_PACKAGED_STT_SMOKE_FILE: 'C:\\smoke\\result.json',
        COGSEED_PACKAGED_STT_SMOKE_WAV: 'C:\\smoke\\fake.wav',
      },
      navigator: { mediaDevices: { getUserMedia: vi.fn(async () => mediaStream) } },
      platform: 'win32',
      resourcesPath: 'C:\\repo\\dist\\win-unpacked\\resources',
    });
    preload.ipcRenderer.invoke.mockImplementation(async (channel: string, request?: any) => {
      if (channel === 'cogseed.invoke' && request?.channel === 'stt.start') {
        return { ok: true, sessionId: 'stt-smoke-session' };
      }
      if (channel === 'cogseed.invoke' && request?.channel === 'stt.pushAudio') return { ok: true };
      if (channel === 'cogseed.invoke' && request?.channel === 'stt.stop') {
        const start = preload.ipcRenderer.send.mock.calls.find(([name]) => name === 'cogseed.streamStart');
        const requestId = start?.[1]?.requestId;
        setTimeout(() => {
          preload.emit(`stream:${requestId}`, { type: 'event', event: { final: '这是普通话' } });
          preload.emit(`stream:${requestId}`, { type: 'done' });
        }, 0);
        return { ok: true, text: '' };
      }
      return { ok: true };
    });

    preload.dispatchWindow('DOMContentLoaded', {});
    await vi.waitFor(() => expect(processor).not.toBeNull());
    const samples = Float32Array.from({ length: 4096 }, (_, index) => Math.sin(index / 8) * 0.25);
    for (let chunk = 0; chunk < 22; chunk += 1) {
      processor!.onaudioprocess?.({ inputBuffer: { getChannelData: () => samples } });
    }

    await vi.waitFor(() => {
      expect(preload.ipcRenderer.invoke).toHaveBeenCalledWith(
        'cogseed.packagedSttSmokeReady',
        expect.objectContaining({
          audioTrackLive: true,
          sampleCount: 89784,
          nonZeroSampleCount: expect.any(Number),
          rms: expect.any(Number),
          pushAcknowledgements: 22,
          sessionCreated: true,
          stopAcknowledged: true,
          finalEventObserved: true,
          finalTextLength: 5,
          failureCount: 0,
        }),
      );
    });
    const logicalChannels = preload.ipcRenderer.invoke.mock.calls
      .filter(([channel]) => channel === 'cogseed.invoke')
      .map(([, request]) => request.channel);
    expect(logicalChannels).toEqual([
      'stt.start',
      ...Array.from({ length: 22 }, () => 'stt.pushAudio'),
      'stt.stop',
    ]);
    expect(preload.ipcRenderer.send).toHaveBeenCalledWith(
      'cogseed.streamStart',
      expect.objectContaining({ channel: 'stt.results', payload: { sessionId: 'stt-smoke-session' } }),
    );
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it('cancels the STT result stream and native session when the smoke fails before stop', async () => {
    let processor: { onaudioprocess: null | ((event: unknown) => void) } | null = null;
    const track = { readyState: 'live', stop: vi.fn() };
    const mediaStream = { getAudioTracks: () => [track], getTracks: () => [track] };
    class FakeAudioContext {
      state = 'running';
      destination = {};
      createMediaStreamSource() { return { connect: vi.fn(), disconnect: vi.fn() }; }
      createScriptProcessor() {
        processor = { onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() } as never;
        return processor;
      }
      close = vi.fn(async () => undefined);
      resume = vi.fn(async () => undefined);
    }
    const preload = loadPreload(null, {
      argv: ['--cogseed-packaged-stt-smoke'],
      AudioContext: FakeAudioContext,
      env: {
        COGSEED_PACKAGED_STT_SMOKE_FILE: 'C:\\smoke\\result.json',
        COGSEED_PACKAGED_STT_SMOKE_WAV: 'C:\\smoke\\fake.wav',
      },
      navigator: { mediaDevices: { getUserMedia: vi.fn(async () => mediaStream) } },
      platform: 'win32',
      resourcesPath: 'C:\\repo\\dist\\win-unpacked\\resources',
    });
    preload.ipcRenderer.invoke.mockImplementation(async (channel: string, request?: any) => {
      if (channel === 'cogseed.invoke' && request?.channel === 'stt.start') {
        return { ok: true, sessionId: 'stt-smoke-session' };
      }
      if (channel === 'cogseed.invoke' && request?.channel === 'stt.pushAudio') {
        return { ok: false, error: 'forced push failure' };
      }
      if (channel === 'cogseed.invoke' && request?.channel === 'stt.cancel') return { ok: true };
      return { ok: true };
    });

    preload.dispatchWindow('DOMContentLoaded', {});
    await vi.waitFor(() => expect(processor).not.toBeNull());
    const samples = Float32Array.from({ length: 4096 }, (_, index) => Math.sin(index / 8) * 0.25);
    for (let chunk = 0; chunk < 22; chunk += 1) {
      processor!.onaudioprocess?.({ inputBuffer: { getChannelData: () => samples } });
    }

    await vi.waitFor(() => {
      expect(preload.ipcRenderer.invoke).toHaveBeenCalledWith(
        'cogseed.packagedSttSmokeReady',
        expect.objectContaining({ failureCount: 1, stopAcknowledged: false }),
      );
    });
    const streamStart = preload.ipcRenderer.send.mock.calls.find(([name]) => name === 'cogseed.streamStart');
    expect(preload.ipcRenderer.send).toHaveBeenCalledWith('cogseed.streamCancel', streamStart?.[1]?.requestId);
    expect(preload.ipcRenderer.invoke).toHaveBeenCalledWith('cogseed.invoke', {
      channel: 'stt.cancel', payload: { sessionId: 'stt-smoke-session' },
    });
    expect(track.stop).toHaveBeenCalledOnce();
  });
});
