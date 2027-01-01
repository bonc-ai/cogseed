import { z } from 'zod';
import { invokeContract, streamChannel } from './bridge';

export interface BotExecutionConfig {
  provider?: string;
  model: string;
  effort?: 'off' | 'low' | 'high';
}

export interface BotModelRecipient {
  agent_id: string;
  runtime?: { kind?: string; cli?: string; model_args?: string };
}

interface ModelChoice extends BotExecutionConfig {
  label: string;
  configuredDefault?: boolean;
  reasoning: boolean;
  reasoningLevels?: NonNullable<BotExecutionConfig['effort']>[];
  /** CLI-self-reported current model/effort on the scanned catalog. */
  current?: boolean;
  currentEffort?: string;
  contextWindow?: number;
}

const effortLevels = ['off', 'low', 'high'] as const;

const CLAUDE_ALIAS_WINDOW = { default: 200_000, long: 1_048_576 };

/** Port of the classic cli-exec-control window resolver. It only derives the
 * advertised window; it never influences execution or model authorization. */
export function contextWindowForCliModel(
  cli: string | undefined,
  modelId: string,
  options: readonly Pick<ModelChoice, 'model' | 'contextWindow'>[] = [],
): number | null {
  const id = String(modelId || '').trim();
  if (!id) return null;
  if (String(cli || '').trim() === 'claude') {
    if (id.includes('[1m]')) return CLAUDE_ALIAS_WINDOW.long;
    if (/^(sonnet|opus|haiku|best|default|opusplan|fable)$/i.test(id)) return CLAUDE_ALIAS_WINDOW.default;
    if (/^claude-(sonnet|opus|haiku)/i.test(id)) return /1m/i.test(id) ? CLAUDE_ALIAS_WINDOW.long : CLAUDE_ALIAS_WINDOW.default;
  }
  const hit = options.find(option => option.model === id);
  if (hit && typeof hit.contextWindow === 'number' && hit.contextWindow > 0) return hit.contextWindow;
  return null;
}

export function formatContextWindow(value: number): string {
  if (value >= 1_048_576) return `${Number((value / 1_048_576).toFixed(1))}M`;
  return `${Math.round(value / 1000)}K`;
}

export function modelOptionKey(model: BotExecutionConfig) {
  return JSON.stringify([model.provider ?? null, model.model]);
}

export function resolveBotModel(selected: BotExecutionConfig | null, options: ModelChoice[]): BotExecutionConfig | null {
  if (!selected) return null;
  const match = options.find(option => modelOptionKey(option) === modelOptionKey(selected));
  if (!match) return null;
  if (!selected.effort || match.reasoningLevels?.includes(selected.effort)) return selected;
  return { model: match.model, ...(match.provider ? { provider: match.provider } : {}) };
}

const nativeEntries = {
  channel: 'auth.listEntries',
  result: z.object({ entries: z.array(z.object({
    provider: z.string().min(1),
    providerLabel: z.string().optional(),
    model: z.string().min(1),
    modelName: z.string().optional(),
    modelAvailable: z.boolean().optional(),
  })) }),
};

const nativeModels = {
  channel: 'auth.listModels',
  result: z.object({ models: z.array(z.object({
    id: z.string().min(1),
    name: z.string().optional(),
    reasoning: z.boolean().optional(),
    reasoningLevels: z.array(z.string()).optional(),
  })) }),
};

export const BOT_MODEL_CACHE_TTL_MS = 5 * 60_000;
type ModelCacheEntry = { at: number; value: ModelChoice[] };
const modelCache = new Map<string, ModelCacheEntry>();
const modelInFlight = new Map<string, Promise<ModelChoice[]>>();

export function invalidateBotComposerModelCache(): void {
  modelCache.clear();
  modelInFlight.clear();
}

/** The composer used to rescan every rendered picker. Keep the legacy five
 * minute cache and coalesce identical in-flight requests; retries bypass it. */
export async function listBotComposerModelsCached(
  recipient: BotModelRecipient,
  options: { refresh?: boolean; scope?: string } = {},
): Promise<ModelChoice[]> {
  const key = options.scope ?? JSON.stringify([recipient.agent_id, recipient.runtime?.kind, recipient.runtime?.cli, recipient.runtime?.model_args]);
  const now = Date.now();
  const cached = modelCache.get(key);
  if (!options.refresh) {
    const pending = modelInFlight.get(key);
    if (pending) return pending;
    if (cached && now >= cached.at && now - cached.at < BOT_MODEL_CACHE_TTL_MS) return cached.value;
  }
  modelCache.delete(key);
  const attempt = listBotComposerModels(recipient).then(value => {
    // An earlier scan may finish after a retry, a settings change or sign-out.
    // Its original caller owns the result, but the new scope owns the cache.
    if (modelInFlight.get(key) === attempt) {
      for (const [scope, entry] of modelCache) {
        if (Date.now() - entry.at >= BOT_MODEL_CACHE_TTL_MS) modelCache.delete(scope);
      }
      modelCache.set(key, { at: Date.now(), value });
    }
    return value;
  }).finally(() => {
    if (modelInFlight.get(key) === attempt) modelInFlight.delete(key);
  });
  modelInFlight.set(key, attempt);
  return attempt;
}

const externalModel = z.object({ id: z.string().min(1), label: z.string(), contextWindow: z.number().int().positive().optional() });
const externalModels = {
  channel: 'p3394.external.listModels',
  result: z.object({
    scanned: z.object({
      status: z.enum(['ready', 'unavailable']),
      modelControllable: z.boolean().optional(),
      effortControllable: z.boolean().optional(),
      current: z.string().optional(),
      currentEffort: z.string().optional(),
      models: z.array(externalModel),
    }),
    staticModels: z.array(externalModel),
  }),
};

export const CLI_CUSTOM_MODELS_KEY = 'cli-custom-models';

function clipCustomAdapter(): Storage | null {
  try { return typeof window !== 'undefined' ? window.localStorage : null; } catch { return null; }
}

/** Read the legacy per-CLI custom model list (newest first, at most 20). */
export function readCliCustomModels(cli: string): string[] {
  const key = String(cli || '').trim();
  if (!key) return [];
  try {
    const raw: unknown = JSON.parse(clipCustomAdapter()?.getItem(CLI_CUSTOM_MODELS_KEY) || '{}');
    const list = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)[key] : null;
    return Array.isArray(list)
      ? list.filter((id): id is string => typeof id === 'string' && !!id.trim()).map(id => id.trim()).slice(0, 20)
      : [];
  } catch { return []; }
}

/** Remember a custom CLI model in the same localStorage slot as the classic chip. */
export function rememberCliCustomModel(cli: string, modelId: string): void {
  const key = String(cli || '').trim();
  const id = String(modelId || '').trim();
  if (!key || !id) return;
  try {
    const raw: unknown = JSON.parse(clipCustomAdapter()?.getItem(CLI_CUSTOM_MODELS_KEY) || '{}');
    const all = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? { ...(raw as Record<string, unknown>) } : {};
    const current = Array.isArray(all[key]) ? all[key] as unknown[] : [];
    const list = current.filter((value): value is string => typeof value === 'string' && !!value.trim() && value.trim() !== id);
    all[key] = [id, ...list].slice(0, 20);
    clipCustomAdapter()?.setItem(CLI_CUSTOM_MODELS_KEY, JSON.stringify(all));
  } catch { /* localStorage may be unavailable (privacy mode/tests). */ }
}

export function isExternalModelRecipient(recipient: BotModelRecipient): boolean {
  return recipient.runtime?.kind === 'cli' || recipient.runtime?.kind === 'p3394-gateway';
}

export async function listBotComposerModels(recipient: BotModelRecipient): Promise<ModelChoice[]> {
  if (isExternalModelRecipient(recipient)) {
    // External execution consumes a bare model id. It cannot use a native
    // provider or its credential. A ready gateway's catalog is authoritative.
    const cli = recipient.runtime?.cli;
    if (!cli) return [];
    const { scanned, staticModels } = await invokeContract(externalModels, { agentId: recipient.agent_id });
    const modelArgs = recipient.runtime?.kind === 'p3394-gateway' && recipient.runtime.model_args;
    const models = scanned.status === 'ready'
      ? (scanned.modelControllable || modelArgs ? scanned.models : [])
      : staticModels;
    const levels = scanned.effortControllable
      ? effortLevels.filter(level => level !== 'off' || ['hermes', 'openclaw'].includes(cli))
      : [];
    const optionFor = (id: string, label: string, contextWindow?: number) => ({
      model: id, label, reasoning: levels.length > 0,
      ...(levels.length ? { reasoningLevels: levels } : {}),
      ...(id === scanned.current ? { current: true } : {}),
      ...(id === scanned.current && scanned.currentEffort ? { currentEffort: scanned.currentEffort } : {}),
      ...(typeof contextWindow === 'number' && contextWindow > 0 ? { contextWindow } : {}),
    });
    const options = [...new Map(models.map(({ id, label, contextWindow }) => [id, optionFor(id, label, contextWindow)])).values()];
    for (const id of readCliCustomModels(cli)) {
      if (!options.some(option => option.model === id)) options.push(optionFor(id, id));
    }
    return options;
  }

  const response = await invokeContract(nativeEntries, {});
  const entries = response.entries.filter(entry => entry.modelAvailable !== false);
  const byProvider = new Map<string, typeof entries>();
  for (const entry of entries) {
    const rows = byProvider.get(entry.provider) ?? [];
    rows.push(entry);
    byProvider.set(entry.provider, rows);
  }
  const catalogs = await Promise.all([...byProvider].map(async ([provider, rows]) => {
    const { models } = await invokeContract(nativeModels, { provider }).catch(() => ({ models: [] }));
    const providerLabel = rows[0].providerLabel || provider;
    const catalog = new Map<string, typeof models[number]>(models.map(model => [model.id, model]));
    const configured = rows.map(entry => ({
      ...catalog.get(entry.model), id: entry.model, name: entry.modelName || catalog.get(entry.model)?.name,
    }));
    const unique = new Map<string, typeof models[number]>(configured.map(model => [model.id, model]));
    for (const model of models) if (!unique.has(model.id)) unique.set(model.id, model);
    return [...unique.values()].map(model => ({
      provider,
      model: model.id,
      label: byProvider.size === 1 ? model.name || model.id : `${providerLabel} · ${model.name || model.id}`,
      reasoning: model.reasoning === true,
      reasoningLevels: model.reasoning === true ? effortLevels.filter(level => model.reasoningLevels?.includes(level)) : [],
    }));
  }));
  const key = (provider: string, model: string) => JSON.stringify([provider, model]);
  const ordered = new Map(catalogs.flat().map(option => [key(option.provider, option.model), option]));
  const configured: ModelChoice[] = [];
  for (const entry of entries) {
    const id = key(entry.provider, entry.model);
    const choice = ordered.get(id);
    if (!choice) continue;
    configured.push({ ...choice, configuredDefault: entry === entries[0] });
    ordered.delete(id);
  }
  return [...configured, ...ordered.values()];
}

const voiceSession = { channel: 'stt.start', result: z.object({ sessionId: z.string().min(1) }) };
const voicePush = { channel: 'stt.pushAudio', result: z.object({ ok: z.literal(true) }) };
const voiceStop = { channel: 'stt.stop', result: z.object({ text: z.string() }) };
const voiceCancel = { channel: 'stt.cancel', result: z.unknown() };
const SAMPLE_RATE = 16_000;

function pcmBase64(samples: Float32Array): string {
  let bytes = '';
  for (const value of samples) {
    const sample = Math.max(-1, Math.min(1, value));
    const pcm = Math.trunc(sample * (sample < 0 ? 0x8000 : 0x7fff));
    bytes += String.fromCharCode(pcm & 0xff, (pcm >> 8) & 0xff);
  }
  return btoa(bytes);
}

/** One capture lease. Cancel invalidates both pending acquisition and late
 * IPC callbacks before it releases the microphone. The owner never receives
 * text after cancellation, even when a scope switch wins the startup race. */
export function openComposerVoice({ onPartial, onFinal, onError }: {
  onPartial: (text: string) => void;
  onFinal: (text: string) => void;
  onError: (error: unknown, stage: 'starting' | 'active' | 'stopping') => void;
}) {
  let current = true;
  let stopping = false;
  let sessionId: string | undefined;
  let media: MediaStream | undefined;
  let context: AudioContext | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let processor: ScriptProcessorNode | undefined;
  let results: ReturnType<typeof streamChannel> | undefined;
  let sendChain = Promise.resolve();

  function releaseMic() {
    if (processor) {
      processor.onaudioprocess = null;
      processor.disconnect();
      processor = undefined;
    }
    source?.disconnect();
    source = undefined;
    media?.getTracks().forEach(track => track.stop());
    media = undefined;
    if (context && context.state !== 'closed') void context.close().catch(() => {});
    context = undefined;
  }

  function finish() {
    current = false;
    releaseMic();
    results?.cancel();
  }

  function cancel() {
    if (!current) return;
    finish();
    if (sessionId) void invokeContract(voiceCancel, { sessionId }).catch(() => {});
  }

  function fail(error: unknown) {
    if (!current) return;
    const stage = stopping ? 'stopping' : processor ? 'active' : 'starting';
    cancel();
    onError(error, stage);
  }

  function final(text: string) {
    if (!current) return;
    finish();
    onFinal(text);
  }

  const ready = (async () => {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, sampleRate: SAMPLE_RATE, echoCancellation: true, noiseSuppression: true },
      video: false,
    });
    if (!current) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    media = stream;
    for (const track of stream.getTracks()) {
      track.addEventListener('ended', () => fail(new Error('Microphone disconnected')), { once: true });
    }
    const audio = new window.AudioContext({ sampleRate: SAMPLE_RATE });
    context = audio;
    if (audio.state === 'suspended') await audio.resume();
    if (!current) return;
    if (audio.sampleRate !== SAMPLE_RATE) throw new Error('Microphone format does not match the speech recognizer');

    const started = await invokeContract(voiceSession, {});
    if (!current) {
      void invokeContract(voiceCancel, { sessionId: started.sessionId }).catch(() => {});
      return;
    }
    sessionId = started.sessionId;
    results = streamChannel<{ type: string; text?: string; event?: { partial?: string; final?: string } }>(
      'stt.results', { sessionId }, (message) => {
        if (!current) return;
        if (message.type === 'error') fail(new Error(message.text || 'stt.results failed'));
        else if (typeof message.event?.final === 'string') final(message.event.final);
        else if (typeof message.event?.partial === 'string') onPartial(message.event.partial);
      },
    );
    void results.promise.then(() => {
      if (current) fail(new Error('Speech result stream ended before finalization'));
    }, fail);

    // Match the existing CogSeed PCM transport. The processor output is left
    // silent and connected so Chromium schedules the input callback.
    source = audio.createMediaStreamSource(stream);
    processor = audio.createScriptProcessor(4096, 1, 1);
    processor.onaudioprocess = event => {
      if (!current || stopping) return;
      const chunk = pcmBase64(event.inputBuffer.getChannelData(0));
      sendChain = sendChain.then(async () => {
        if (current) await invokeContract(voicePush, { sessionId, chunk });
      }).catch(fail);
    };
    source.connect(processor);
    processor.connect(audio.destination);
  })().catch(fail);

  async function stop() {
    if (!current || stopping || !sessionId) return;
    stopping = true;
    releaseMic();
    try {
      await sendChain;
      if (!current) return;
      const result = await invokeContract(voiceStop, { sessionId });
      final(result.text);
    } catch (error) {
      fail(error);
    }
  }

  return { ready, cancel, stop };
}
