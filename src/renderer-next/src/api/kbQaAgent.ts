import { z } from 'zod';
import { invokeContract, streamChannel } from './bridge';
import type { KbLibraryScope } from './kbCommon';

const citation = z.object({
  source: z.enum(['kb', 'ontology', 'kstar', 'mathGraph']), citation: z.string(),
  title: z.string(), statement: z.string(), kind: z.string(),
  path: z.string().optional(), chunkIdx: z.number().int().nonnegative().optional(),
  scope: z.enum(['global', 'space']).optional(), spaceId: z.string().optional(),
  version: z.object({ bytes: z.number(), mtime: z.number() }).optional(),
});
export type KbQaCitation = z.infer<typeof citation>;
export type KbQaAgentEvent =
  | { type: 'context'; kb: number; ontology: number; kstar: number }
  | { type: 'delta'; text: string }
  | { type: 'final'; text: string; citations: KbQaCitation[]; verified: boolean }
  | { type: 'error'; text: string };
export type KbQaModel = { provider: string; model: string };
export type KbQaAttachment = { name: string; path: string; size: number };

const rawEvent = z.object({
  type: z.string(),
  text: z.string().optional(),
  event: z.object({
    stream: z.string().optional(),
    data: z.unknown().optional(),
  }).optional(),
});

function scopeArgs(scope: KbLibraryScope) {
  return { space_id: scope.kind === 'workspace' ? scope.spaceId : null, dir: scope.dir || null };
}

function citationScopeMatches(ref: KbQaCitation, scope: KbLibraryScope): boolean {
  if (ref.source !== 'kb' || !ref.path) return false;
  if (/[\\:\0]/.test(ref.path) || ref.path.split('/').some(part => !part || part === '.' || part === '..')) return false;
  if (scope.dir && !ref.path.startsWith(scope.dir + '/')) return false;
  if (scope.kind === 'workspace') return ref.scope === 'space' && ref.spaceId === scope.spaceId;
  return ref.scope === 'global' && !ref.spaceId;
}

export function askAgentLibrary(scope: KbLibraryScope, input: {
  question: string; history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  attachments?: KbQaAttachment[]; model?: KbQaModel | null;
}, onEvent: (event: KbQaAgentEvent) => void) {
  const safeCitations: KbQaCitation[] = [];
  return streamChannel('kbqa.agentStream', {
    ...scopeArgs(scope), question: input.question,
    history: input.history ?? [],
    attach_paths: (input.attachments ?? []).map(item => item.path),
    ...(input.model ? { model: input.model } : {}),
  }, raw => {
    const parsed = rawEvent.safeParse(raw);
    if (!parsed.success) return onEvent({ type: 'error', text: '' });
    const { type, event } = parsed.data;
    if (event?.stream === 'cognition_context') {
      const data = z.object({
        kb_chunks: z.number(), ontology_records: z.number(), kstar_assets: z.number(),
      }).safeParse(event.data);
      if (data.success) onEvent({ type: 'context', kb: data.data.kb_chunks, ontology: data.data.ontology_records, kstar: data.data.kstar_assets });
      return;
    }
    if (event?.stream === 'answer_citations') {
      const data = z.object({ sources: z.array(citation), counts: z.record(z.number()) }).safeParse(event.data);
      if (data.success) safeCitations.push(...data.data.sources);
      return;
    }
    if (type === 'delta') return onEvent({ type: 'delta', text: parsed.data.text ?? '' });
    if (type === 'final') {
      const citations = safeCitations.filter(item => citationScopeMatches(item, scope));
      const counts = safeCitations.length ? z.object({ kb: z.number().optional() }).safeParse(event?.data) : { success: false as const };
      const verified = !!safeCitations.length && (!counts.success || (counts.data.kb ?? 0) === citations.length);
      // The final answer is rendered only when Main projected verified citations.
      // A source-scoped agent response with no citation is intentionally blank
      // rather than trusting unlocated model prose.
      onEvent({ type: 'final', text: citations.length ? parsed.data.text ?? '' : '', citations, verified });
      return;
    }
    if (type === 'error') onEvent({ type: 'error', text: parsed.data.text ?? '' });
  });
}

const picked = z.object({ files: z.array(z.object({ name: z.string().min(1), path: z.string().min(1), size: z.number().nonnegative() })) });
export async function pickKbQaAttachments(currentCount: number): Promise<KbQaAttachment[]> {
  const selected = await invokeContract({ channel: 'kbqa.attachPick', result: picked }, {}).then(result => result.files);
  return selected.slice(0, Math.max(0, 5 - currentCount));
}
const modelEntries = { channel: 'auth.listEntries', result: z.object({ entries: z.array(z.object({
  provider: z.string().min(1), providerLabel: z.string().optional(), model: z.string().min(1), modelName: z.string().optional(), modelAvailable: z.boolean().optional(),
})) }) };
export async function listKbQaModels(): Promise<Array<KbQaModel & { label: string; available: boolean }>> {
  const { entries } = await invokeContract(modelEntries, {});
  const rows = new Map<string, { provider: string; model: string; label: string; available: boolean }>();
  for (const entry of entries) {
    const key = entry.provider + '\0' + entry.model;
    const current = rows.get(key);
    const available = entry.modelAvailable !== false;
    if (!current || available) rows.set(key, {
      provider: entry.provider, model: entry.model,
      label: entry.modelName || entry.model, available,
    });
  }
  return [...rows.values()];
}
