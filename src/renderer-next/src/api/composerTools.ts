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
  reasoning: boolean;
  reasoningLevels?: string[];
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

const externalModel = z.object({ id: z.string().min(1), label: z.string() });
const externalModels = {
  channel: 'p3394.external.listModels',
  result: z.object({
    scanned: z.object({
      status: z.enum(['ready', 'unavailable']),
      modelControllable: z.boolean().optional(),
      models: z.array(externalModel),
    }),
    staticModels: z.array(externalModel),
  }),
};

export function isExternalModelRecipient(recipient: BotModelRecipient): boolean {
  return recipient.runtime?.kind === 'cli' || recipient.runtime?.kind === 'p3394-gateway';
}

export async function listBotComposerModels(recipient: BotModelRecipient): Promise<ModelChoice[]> {
  if (isExternalModelRecipient(recipient)) {
    // External execution consumes a bare model id. It cannot use a native
    // provider or its credential. A ready gateway's catalog is authoritative.
    if (!recipient.runtime?.cli) return [];
    const { scanned, staticModels } = await invokeContract(externalModels, { agentId: recipient.agent_id });
    const models = scanned.status === 'ready'
      ? (scanned.modelControllable || recipient.runtime?.model_args ? scanned.models : [])
      : staticModels;
    return [...new Map(models.map(({ id, label }) => [id, { model: id, label, reasoning: false }])).values()];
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
      label: `${providerLabel} · ${model.name || model.id}`,
      reasoning: model.reasoning === true,
      reasoningLevels: model.reasoningLevels,
    }));
  }));
  const key = (provider: string, model: string) => JSON.stringify([provider, model]);
  const ordered = new Map(catalogs.flat().map(option => [key(option.provider, option.model), option]));
  const configured: ModelChoice[] = [];
  for (const entry of entries) {
    const id = key(entry.provider, entry.model);
    const choice = ordered.get(id);
    if (!choice) continue;
    configured.push(choice);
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
  onError: (error: unknown) => void;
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
    cancel();
    onError(error);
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
