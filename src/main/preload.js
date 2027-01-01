/**
 * Preload — exposes a minimal, explicitly-whitelisted API to the renderer
 * via contextBridge. No other Node capabilities leak into window.
 *
 * Contract (renderer-visible surface):
 *   window.cogseed.ping()                          → { ok, pong, ts }
 *   window.cogseed.diagnostics()                   → boot-time summary
 *   window.cogseed.invoke(channel, payload)        → { ok, ...result } | { ok:false, error }
 *   window.cogseed.stream(channel, payload, onEvent) → { promise, cancel }
 *       - promise resolves when the stream ends (normally or cancelled)
 *       - cancel() aborts the stream
 *       - onEvent(ev) called with each SSE-shape event
 *
 * Why {promise, cancel} instead of AbortSignal: with sandbox+contextIsolation
 * in place, objects crossing contextBridge have their prototype chain
 * stripped, so an AbortSignal from the renderer loses addEventListener.
 * A plain function is cloneable across contexts.
 *
 * Channel names are free-form strings routed by main/ipc/index.js.
 */
'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Synchronous i18n boot — handed to the renderer via contextBridge before any
// renderer-side script runs. The renderer's i18n module reads window.__cogseedI18nBoot
// at script-tag execution time (line 1118 of index.html, after all data-i18n
// elements have been parsed), so applyDomI18n() can translate the DOM before
// the first paint. Falls back to a null bundle on failure — i18n.js then runs
// its old async initI18n() path. sendSync blocks for one short IPC round-trip
// (~1-2 ms); the trade is paying that for zero language-flash on startup.
let _i18nBoot = null;
try {
  const res = ipcRenderer.sendSync('cogseed:bootI18n');
  if (res && res.ok && res.lang && res.tables && Object.prototype.hasOwnProperty.call(res.tables, res.lang)) {
    _i18nBoot = { lang: res.lang, tables: res.tables };
  }
} catch (_) { /* main not ready / handler missing → renderer falls back to async */ }

let _streamCounter = 0;
function nextRequestId() {
  _streamCounter += 1;
  return `r${Date.now().toString(36)}-${_streamCounter.toString(36)}`;
}

function invoke(channel, payload) {
  return ipcRenderer.invoke('cogseed.invoke', { channel, payload: payload || {} });
}

/**
 * Resolve genuine DOM File objects to OS paths inside preload and immediately
 * hand them to main. Raw paths are never exposed to renderer JavaScript, and
 * file bytes never cross contextBridge/base64 IPC.
 */
function importLocalFiles(scope, files, opts) {
  const list = Array.isArray(files) ? files : Array.from(files || []);
  const entries = [];
  for (const file of list.slice(0, 200)) {
    try {
      const localPath = webUtils && typeof webUtils.getPathForFile === 'function'
        ? webUtils.getPathForFile(file)
        : '';
      if (!localPath) continue;
      entries.push({
        path: localPath,
        name: String((file && file.name) || ''),
        size: Math.max(0, Number((file && file.size) || 0)),
      });
    } catch (_) { /* synthetic/non-local File; caller can use the small-file fallback */ }
  }
  return ipcRenderer.invoke('cogseed.importLocalFiles', {
    scope: scope === 'space' ? 'space' : scope === 'project' ? 'project' : 'contexts',
    spaceId: opts && opts.spaceId ? String(opts.spaceId) : '',
    projectId: opts && opts.projectId ? String(opts.projectId) : '',
    targetDir: opts && opts.targetDir ? String(opts.targetDir) : '',
    entries,
  });
}

/**
 * Same path-resolution trick as `importLocalFiles`, but scoped to a chat's
 * attachments and tolerant of directories. A directory dropped onto the
 * composer resolves to its own path here (the File entry has no bytes), and
 * main snapshots it into the conversation's attachment pool so the model can
 * read files from it on demand.
 */
function importDroppedAttachments(cid, files, binding) {
  const list = Array.isArray(files) ? files : Array.from(files || []);
  const entries = [];
  for (const file of list.slice(0, 50)) {
    try {
      const localPath = webUtils && typeof webUtils.getPathForFile === 'function'
        ? webUtils.getPathForFile(file)
        : '';
      if (!localPath) continue;
      entries.push({ path: localPath, name: String((file && file.name) || '') });
    } catch (_) { /* synthetic/non-local File — nothing to import */ }
  }
  if (!entries.length) return Promise.resolve({ ok: false, error: 'no local paths' });
  if (binding) return invoke('personal_bot.thread_draft_import', {
    ...binding,
    entries: entries.map(({ path, name }) => ({ sourcePath: path, name })),
  });
  return invoke('conversations.attachments.importDropped', { cid, entries });
}

/**
 * Fire-and-forget log record forwarded to main, where it lands in the
 * daily file under a `renderer/<module>` scope. Use via the renderer-side
 * `createLogger(module)` wrapper — never call this directly from UI code.
 */
function logRecord(record) {
  try {
    // invoke is awaited-able but callers don't need to; swallow errors so
    // a logging failure never breaks user interaction.
    ipcRenderer.invoke('cogseed.invoke', {
      channel: 'log.record',
      payload: record || {},
    }).catch(() => {});
  } catch (_) { /* preload must not throw */ }
}

// Push-event subscription — for main-initiated broadcasts where the renderer doesn't drive
// the lifecycle (unlike `stream` which the renderer starts). Channel names are restricted to
// a known prefix list so the renderer can't tap into arbitrary internal IPC traffic.
const PUSH_EVENT_CHANNELS = new Set(['window:hidden']);
// 新增推送通道必须同时登记在这里，否则渲染层订阅时**静默失败**（只打一条 warn）：
// 实测 `transcript_glossary.confirmation_required` 漏登记，卡片订阅直接抛
// "push channel not allowed"，用户永远看不到那张待确认卡片，而主进程侧工具
// 还在等回执——表现为"模型说请看卡片，但什么都没有"。
const PUSH_EVENT_PREFIXES = ['marketplace:', 'conversations:', 'connectors:', 'client-config:', 'delete_file.', 'contacts:', 'a2a:', 'transcript_glossary.', 'p3394.bridge.', 'execution:', 'bridge:', 'bash:', 'action-approval:', 'chat-interaction:', 'interactive-cli:', 'messaging:', 'hub-account:', 'local-agents:', 'updates:', 'workspace-import:', 'cognition:', 'packages:'];
function isAllowedPushChannel(channel) {
  if (typeof channel !== 'string') return false;
  return PUSH_EVENT_CHANNELS.has(channel) || PUSH_EVENT_PREFIXES.some((p) => channel.startsWith(p));
}

/** Subscribe to a main-initiated push event. Returns an `unsubscribe()` function.
 *  Throws if the channel isn't in the allow-list (see PUSH_EVENT_PREFIXES). */
function onPushEvent(channel, handler) {
  if (!isAllowedPushChannel(channel)) {
    throw new Error(`push channel not allowed: ${channel}`);
  }
  if (typeof handler !== 'function') throw new Error('handler must be a function');
  const listener = (_evt, payload) => {
    try { handler(payload); } catch (_) { /* swallow — listener must not throw */ }
  };
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

function stream(channel, payload, onEvent) {
  const requestId = nextRequestId();
  const channelKey = `stream:${requestId}`;
  let settled = false;
  let cancelled = false;

  const promise = new Promise((resolve, reject) => {
    const deliver = (ev) => {
      if (!ev || settled) return;
      try { onEvent && onEvent(ev); }
      catch (err) {
        settled = true;
        ipcRenderer.removeListener(channelKey, listener);
        ipcRenderer.send('cogseed.streamCancel', requestId);
        reject(err);
      }
    };
    const listener = (_evt, ev) => {
      if (!ev || settled) return;
      if (ev.type === 'done') {
        settled = true;
        ipcRenderer.removeListener(channelKey, listener);
        if (cancelled) reject(Object.assign(new Error('stream cancelled'), { name: 'AbortError' }));
        else resolve();
        return;
      }
      // 主进程批量打包的 process 事件（数组）——拆包后逐个回调，
      // 事件语义与顺序不变。
      if (Array.isArray(ev)) {
        for (const item of ev) {
          deliver(item);
          if (settled) return;
        }
        return;
      }
      deliver(ev);
    };

    ipcRenderer.on(channelKey, listener);
    ipcRenderer.send('cogseed.streamStart', { requestId, channel, payload: payload || {} });
  });

  const cancel = () => {
    if (settled || cancelled) return;
    cancelled = true;
    ipcRenderer.send('cogseed.streamCancel', requestId);
  };

  return { promise, cancel };
}

// Quality validator — renderer reads persisted ValidationReports to display the
// violation list when a write / install was rejected.
const quality = {
  readSkillReport: (id) => invoke('quality.readSkillReport', { id }),
  readAgentReport: (id) => invoke('quality.readAgentReport', { id }),
};

// Global recycle bin. Unlike `sync`, this stays available in offline builds:
// it contains both cloud-sync tombstones (when sync exists) and local in-app
// delete snapshots.
const recycleBin = {
  list: () => invoke('recycle.list'),
  restore: (id) => invoke('recycle.restore', { id: String(id || '') }),
  delete: (id) => invoke('recycle.delete', { id: String(id || '') }),
};

// Expose the sync-fetched i18n bundle on its own bridge key so the renderer
// can pick it up at module load. Read-only — the renderer never mutates it.
contextBridge.exposeInMainWorld('__cogseedI18nBoot', _i18nBoot);

const cogseedApi = {
  ping: () => ipcRenderer.invoke('cogseed.ping'),
  diagnostics: () => ipcRenderer.invoke('cogseed.diagnostics'),
  importLocalFiles,
  importDroppedAttachments,
  env: () => ipcRenderer.invoke('cogseed.env'),
  relaunch: () => ipcRenderer.invoke('cogseed.relaunch'),
  reportUserActivity: () => ipcRenderer.send('cogseed.userActivity'),
  getNativeSearchEnabled: () => invoke('devtools.getNativeSearchEnabled'),
  setNativeSearchEnabled: (enabled) => invoke('devtools.setNativeSearchEnabled', { enabled }),
  // `language` is reserved for Commander/Agent response language. UI code
  // must use the explicit UI variants below so the two settings cannot drift.
  getLanguage: () => invoke('config.getLanguage'),
  setLanguage: (language) => invoke('config.setLanguage', { language }),
  getUiLanguage: () => invoke('config.getUiLanguage'),
  setUiLanguage: (uiLanguage) => invoke('config.setUiLanguage', { uiLanguage }),
  getLocales: () => invoke('config.getLocales'),
  recycleBin,
  quality,
  invoke,
  stream,
  onPushEvent,
  log: logRecord,
};
contextBridge.exposeInMainWorld('cogseed', cogseedApi);

function runAfterDomReady(callback) {
  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', callback, { once: true });
    return;
  }
  callback();
}

// Windows final-package microphone smoke. This runs only when the packaged
// verifier supplies the private renderer argument. It intentionally exercises
// the same contextBridge invoke/stream functions as the UI and records only
// booleans/counts — never captured audio, session ids, or transcript text.
// `additionalArguments` is injected only by the main process after it has
// validated the marker/WAV environment. Do not additionally rely on renderer
// `process.resourcesPath` or environment inheritance: neither is guaranteed
// in hardened Electron renderer processes, and either would silently disable
// this release gate.
const _isPackagedSttSmoke = process.argv.includes('--cogseed-packaged-stt-smoke');
if (_isPackagedSttSmoke) {
  runAfterDomReady(() => {
    const metrics = {
      audioTrackLive: false,
      sampleCount: 0,
      nonZeroSampleCount: 0,
      rms: 0,
      pushAcknowledgements: 0,
      sessionCreated: false,
      stopAcknowledged: false,
      finalEventObserved: false,
      finalTextLength: 0,
      failureCount: 0,
      failureStage: 'get_user_media',
    };
    let mediaStream = null;
    let audioContext = null;
    let source = null;
    let processor = null;
    let sessionId = null;
    let resultStream = null;

    const timeout = (promise, timeoutMs, label) => Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs)),
    ]);
    const pcmBase64 = (samples) => {
      const pcm = new Int16Array(samples.length);
      for (let index = 0; index < samples.length; index += 1) {
        const value = Math.max(-1, Math.min(1, samples[index]));
        pcm[index] = value < 0 ? value * 0x8000 : value * 0x7fff;
      }
      const bytes = new Uint8Array(pcm.buffer);
      let binary = '';
      for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
      return btoa(binary);
    };

    const run = async () => {
      try {
        mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, sampleRate: 16000, echoCancellation: false, noiseSuppression: false },
          video: false,
        });
        metrics.audioTrackLive = mediaStream.getAudioTracks().some((track) => track.readyState === 'live');
        metrics.failureStage = 'audio_capture';
        const AudioContextConstructor = window.AudioContext;
        audioContext = new AudioContextConstructor({ sampleRate: 16000 });
        if (audioContext.state === 'suspended') await audioContext.resume();
        source = audioContext.createMediaStreamSource(mediaStream);
        processor = audioContext.createScriptProcessor(4096, 1, 1);
        const chunks = [];
        await timeout(new Promise((resolve) => {
          processor.onaudioprocess = (event) => {
            // The pinned Mandarin fixture contains 89,784 mono PCM samples.
            const remaining = 89784 - metrics.sampleCount;
            if (remaining <= 0) return;
            const input = event.inputBuffer.getChannelData(0);
            const chunk = new Float32Array(input.subarray(0, remaining));
            chunks.push(chunk);
            for (const sample of chunk) {
              if (sample !== 0) metrics.nonZeroSampleCount += 1;
              metrics.rms += sample * sample;
            }
            metrics.sampleCount += chunk.length;
            if (metrics.sampleCount >= 89784) resolve();
          };
          source.connect(processor);
          processor.connect(audioContext.destination);
        }), 15_000, 'audio capture');
        metrics.rms = Math.sqrt(metrics.rms / metrics.sampleCount);

        metrics.failureStage = 'stt_start';
        const started = await cogseedApi.invoke('stt.start', {});
        if (!started || started.ok === false || !started.sessionId) throw new Error('stt.start failed');
        sessionId = started.sessionId;
        metrics.sessionCreated = true;
        metrics.failureStage = 'stt_push_audio';
        resultStream = cogseedApi.stream('stt.results', { sessionId }, (event) => {
          if (event?.type === 'event' && typeof event.event?.final === 'string') {
            metrics.finalEventObserved = true;
            metrics.finalTextLength = event.event.final.length;
          }
        });
        for (const chunk of chunks) {
          const pushed = await cogseedApi.invoke('stt.pushAudio', {
            sessionId,
            chunk: pcmBase64(chunk),
          });
          if (!pushed || pushed.ok === false) throw new Error('stt.pushAudio failed');
          metrics.pushAcknowledgements += 1;
        }
        metrics.failureStage = 'stt_stop';
        const stopped = await cogseedApi.invoke('stt.stop', { sessionId });
        if (!stopped || stopped.ok === false) throw new Error('stt.stop failed');
        metrics.stopAcknowledged = true;
        metrics.failureStage = 'stt_result';
        await timeout(resultStream.promise, 15_000, 'stt.results');
        metrics.failureStage = 'complete';
      } catch (_) {
        metrics.failureCount += 1;
      } finally {
        if (resultStream) resultStream.cancel();
        if (sessionId && !metrics.stopAcknowledged) {
          try {
            await timeout(cogseedApi.invoke('stt.cancel', { sessionId }), 3_000, 'stt.cancel');
          } catch (_) {
            if (metrics.failureCount === 0) metrics.failureCount += 1;
          }
        }
        if (processor) {
          processor.onaudioprocess = null;
          try { processor.disconnect(); } catch (_) {}
        }
        if (source) {
          try { source.disconnect(); } catch (_) {}
        }
        if (audioContext) {
          try { await audioContext.close(); } catch (_) {}
        }
        if (mediaStream) mediaStream.getTracks().forEach((track) => track.stop());
      }
      await ipcRenderer.invoke('cogseed.packagedSttSmokeReady', metrics);
    };
    void run().catch((error) => {
      console.error('[packaged-stt-smoke] failed to record result', error);
    });
  });
}

// Final-package launch smoke. The main process adds this private renderer
// argument only when the release validator starts an isolated hidden window.
// A successful ping proves the preload bridge and main IPC handler both ran;
// DOMContentLoaded proves the packaged renderer was read and initialized.
if (process.argv.includes('--cogseed-packaged-launch-smoke')) {
  const waitForReactScreen = () => new Promise((resolve) => {
    const finish = (screen) => {
      observer.disconnect();
      clearTimeout(timer);
      resolve(screen);
    };
    const check = () => {
      const state = document.querySelector('[data-assistant-directory-state]')?.getAttribute('data-assistant-directory-state');
      if (state === 'ready') finish('assistant-directory');
      if (state === 'error') finish(null);
      if (document.querySelector('[data-bot-login="welcome"] #bot-legal-consent')
        && document.querySelector('[data-bot-login-action="continue"]:disabled')) finish('local-onboarding');
    };
    const observer = new MutationObserver(check);
    const timer = setTimeout(() => finish(null), 20_000);
    observer.observe(document.body, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['data-assistant-directory-state', 'data-bot-login'],
    });
    check();
  });
  runAfterDomReady(async () => {
    try {
      const ping = await ipcRenderer.invoke('cogseed.ping');
      const screen = await waitForReactScreen();
      const localRead = screen === 'local-onboarding' ? await cogseedApi.invoke('spaces.list') : null;
      await ipcRenderer.invoke('cogseed.packagedLaunchSmokeReady', {
        preloadLoaded: true,
        ping: ping && ping.pong,
        rendererReadyState: document.readyState,
        assistantDirectoryReady: screen === 'assistant-directory',
        localOnboardingVerified: localRead?.ok === true && Array.isArray(localRead.spaces),
      });
    } catch (error) {
      console.error('[packaged-launch-smoke] preload/renderer readiness failed', error);
    }
  });
}
