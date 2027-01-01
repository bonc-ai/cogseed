import { z } from 'zod';
import { invokeContract } from './bridge';
import type { KbLibraryScope } from './kbCommon';

const span = z.object({ start: z.number(), end: z.number() });
const candidate = z.object({
  entryRef: z.string(), wrong: z.string(), correct: z.string().default(''),
  action: z.enum(['replace', 'delete']).catch('replace'), confidence: z.number().catch(0),
  riskLevel: z.enum(['low', 'medium', 'high']).catch('low'), context: z.string().catch(''),
  span, ignoredCount: z.number().catch(0), contextAllow: z.array(z.string()).catch([]),
  fromModel: z.boolean().optional(), toKnownForm: z.boolean().optional(),
  channel: z.enum(['exact', 'recall', 'model']).optional(),
  disposition: z.enum(['suggest', 'review', 'quoted_example']).optional(),
}).passthrough();
const scanResult = z.object({
  candidates: z.array(candidate),
  stats: z.object({
    entriesScanned: z.number().catch(0), candidates: z.number().catch(0),
    denied: z.number().catch(0), truncated: z.boolean().catch(false),
    nameRosterSkipped: z.number().catch(0),
  }).passthrough(),
}).passthrough();
const glossaryEntry = z.object({
  id: z.string(), wrong: z.string(), correct: z.string().default(''),
  action: z.enum(['replace', 'delete']).catch('replace'), kind: z.string().catch('term'),
  riskLevel: z.enum(['low', 'medium', 'high']).catch('low'), status: z.enum(['active', 'paused']).catch('active'),
  ignoredCount: z.number().catch(0), contextAllow: z.array(z.string()).catch([]),
  updatedAt: z.number().optional(), freq: z.number().optional(),
}).passthrough();
const correctionRun = z.object({
  runId: z.string(), status: z.enum(['draft', 'applied', 'reverted']).catch('applied'),
  cleanedText: z.string().optional(), sourceSha1: z.string().optional(),
  retention: z.number().optional(), mergedBlocks: z.number().optional(),
}).passthrough();

export type CorrectionScanResult = z.output<typeof scanResult>;
export type CorrectionApplyResult = {
  cleanedText?: string;
  replaced?: number;
  deleted?: number;
  overRewrite?: boolean;
  run?: z.output<typeof correctionRun>;
};
export type GlossaryEntry = z.output<typeof glossaryEntry>;

/** Explicit storage scope; the main process revalidates workspace ownership. */
function scopePayload(scope?: KbLibraryScope) {
  if (!scope) return {};
  if (scope.kind === 'workspace') {
    if (!scope.spaceId) throw new Error('workspace scope required');
    return { scope: { kind: 'workspace', spaceId: scope.spaceId } };
  }
  if (scope.kind === 'external') throw new Error('external scope is read-only');
  return { scope: { kind: 'personal', spaceId: null } };
}

export async function scanCorrection(input: {
  docId: string; text: string; scope: KbLibraryScope;
}): Promise<CorrectionScanResult> {
  return invokeContract({
    channel: 'transcript.correct.scan', result: scanResult,
  }, { docId: input.docId, text: input.text, ...scopePayload(input.scope) });
}

export async function applyCorrection(input: {
  docId: string; text: string; selectedEntryRefs: string[]; scope: KbLibraryScope;
}): Promise<CorrectionApplyResult> {
  const raw = await invokeContract({
    channel: 'transcript.correct.apply',
    result: z.object({
      result: z.object({
        text: z.string(), applied: z.array(z.object({ action: z.string().catch('replace'), count: z.number().catch(0) }).passthrough()).catch([]),
        retention: z.number().catch(1), overRewriteSuspected: z.boolean().catch(false),
      }).passthrough(),
      run: correctionRun.optional(),
    }).passthrough(),
  }, {
    docId: input.docId, text: input.text, acceptedIds: input.selectedEntryRefs,
    ...scopePayload(input.scope),
  });
  const replaceCount = raw.result.applied.filter(item => item.action === 'replace')
    .reduce((total, item) => total + item.count, 0);
  const deleteCount = raw.result.applied.filter(item => item.action === 'delete')
    .reduce((total, item) => total + item.count, 0);
  return {
    cleanedText: raw.result.text, replaced: replaceCount, deleted: deleteCount,
    overRewrite: raw.result.overRewriteSuspected, run: raw.run,
  };
}

export async function revertCorrection(runId: string) {
  return invokeContract({
    channel: 'transcript.run.revert',
    result: z.object({ ok: z.boolean().catch(true), sha1Matched: z.boolean().catch(true), run: correctionRun.optional() }).passthrough(),
  }, { runId });
}

export async function getCorrectionRun(runId: string) {
  return (await invokeContract({
    channel: 'transcript.run.get', result: z.object({ run: correctionRun }).passthrough(),
  }, { runId })).run;
}

export async function listGlossary(input: {
  search?: string; kind?: string; riskLevel?: string; status?: string; scope?: KbLibraryScope;
} = {}) {
  return (await invokeContract({
    channel: 'transcript.glossary.list',
    result: z.object({
      entries: z.array(glossaryEntry),
      meta: z.object({ queryRewrite: z.boolean().optional(), updatedAt: z.string().optional() }).passthrough().optional(),
    }).passthrough(),
  }, {
    ...scopePayload(input.scope),
    ...(input.search ? { search: input.search } : {}),
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.riskLevel ? { riskLevel: input.riskLevel } : {}),
    ...(input.status ? { status: input.status } : {}),
  }));
}

type GlossaryMutation = { entries?: number; updated?: number; entry?: GlossaryEntry };
const glossaryMutation = z.object({
  entries: z.number().catch(0), updated: z.number().catch(0), entry: glossaryEntry.optional(),
}).passthrough();

async function mutate(channel: string, payload: Record<string, unknown>): Promise<GlossaryMutation> {
  return invokeContract({ channel, result: glossaryMutation }, payload);
}

export function upsertGlossary(input: Partial<GlossaryEntry> & { wrong: string; scope: KbLibraryScope }) {
  const { scope, ...entry } = input;
  return mutate('transcript.glossary.upsert', { ...entry, ...scopePayload(scope) });
}
export function updateGlossary(id: string, input: Partial<GlossaryEntry>, scope?: KbLibraryScope) {
  return mutate('transcript.glossary.update', { id, ...input, ...scopePayload(scope) });
}
export function setGlossaryStatus(ids: string[], status: 'active' | 'paused', scope?: KbLibraryScope) {
  return mutate('transcript.glossary.setStatus', { ids, status, ...scopePayload(scope) });
}
export function deleteGlossary(ids: string[], scope?: KbLibraryScope) {
  return mutate('transcript.glossary.delete', { ids, ...scopePayload(scope) });
}
export function setGlossaryIgnored(ids: string[], ignored: boolean, scope?: KbLibraryScope) {
  return mutate('transcript.glossary.setIgnored', { ids, ignored, ...scopePayload(scope) });
}
export function addGlossaryAllow(ids: string[], term: string, scope?: KbLibraryScope) {
  return mutate('transcript.glossary.addAllow', { ids, term, ...scopePayload(scope) });
}
export function removeGlossaryAllow(ids: string[], term: string, scope?: KbLibraryScope) {
  return mutate('transcript.glossary.removeAllow', { ids, term, ...scopePayload(scope) });
}
export function setQueryRewrite(enabled: boolean) {
  return invokeContract({
    channel: 'transcript.queryRewrite.set', result: z.object({ enabled: z.boolean() }),
  }, { enabled });
}
