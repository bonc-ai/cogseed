import { z } from 'zod';
import { invokeContract } from './bridge';
import type { KbLibraryScope } from './kbCommon';
import type { GlossaryEntry } from './kbTranscript';

const glossaryPack = z.record(z.string(), z.unknown());
const packReview = z.object({
  created: z.number().catch(0), updated: z.number().catch(0), skipped: z.number().catch(0),
  invalid: z.number().catch(0), noEffect: z.number().catch(0),
  highRisk: z.number().catch(0), people: z.number().catch(0),
}).passthrough();
const packImport = z.object({
  created: z.number().catch(0), updated: z.number().catch(0), skipped: z.number().catch(0),
  invalid: z.number().catch(0), noEffect: z.number().catch(0), localKept: z.number().catch(0),
}).passthrough();
const importVerdict = z.union([
  z.object({ ok: z.literal(true), path: z.string().optional(), existingPath: z.string().optional() }).passthrough(),
  z.object({ ok: z.literal(false), error: z.string().optional(), code: z.string().optional(),
    existingDir: z.string().optional(), existingPath: z.string().optional() }).passthrough(),
]);
const metricsSummary = z.object({
  glossaryRuns: z.number().catch(0),
  adoption: z.object({ numerator: z.number(), denominator: z.number(), rate: z.number().nullable(), samples: z.number() }).passthrough(),
  misReference: z.object({ numerator: z.number(), denominator: z.number(), rate: z.number().nullable(), samples: z.number() }).passthrough(),
  token: z.object({ inputTokens: z.number(), outputTokens: z.number(), totalTokens: z.number(), samples: z.number() }).passthrough(),
  entity: z.object({
    termFixedRate: z.object({ numerator: z.number(), denominator: z.number(), rate: z.number().nullable(), samples: z.number() }).passthrough(),
    overCorrectionRate: z.object({ numerator: z.number(), denominator: z.number(), rate: z.number().nullable(), samples: z.number() }).passthrough(),
    samples: z.number(),
  }).passthrough(),
  notMeasurable: z.array(z.string()).catch([]),
}).passthrough();

export type GlossaryPackReview = z.output<typeof packReview>;
export type GlossaryPackImport = z.output<typeof packImport>;
export type MeetingMetricsSummary = z.output<typeof metricsSummary>;

export async function reviewGlossaryPack(pack: unknown) {
  return (await invokeContract({
    channel: 'transcript.glossary.reviewPack', result: z.object({ review: packReview }).passthrough(),
  }, { pack })).review;
}
export async function importGlossaryPack(pack: unknown) {
  return invokeContract({ channel: 'transcript.glossary.importPack', result: packImport }, { pack });
}
export function exportGlossaryPack(input: { includePeople?: boolean; kinds?: string[] } = {}) {
  return invokeContract({
    channel: 'transcript.glossary.exportPack',
    result: z.object({ pack: glossaryPack }).passthrough(),
  }, { includePeople: input.includePeople === true, ...(input.kinds ? { kinds: input.kinds } : {}) });
}
function scopePayload(scope?: KbLibraryScope) {
  if (!scope) return {};
  if (scope.kind === 'workspace') {
    if (!scope.spaceId) throw new Error('workspace scope required');
    return { scope: { kind: 'workspace', spaceId: scope.spaceId } };
  }
  if (scope.kind === 'external') throw new Error('external scope is read-only');
  return { scope: { kind: 'personal', spaceId: null } };
}

export async function importGlossary(entries: unknown, scope?: KbLibraryScope) {
  return invokeContract({
    channel: 'transcript.glossary.import',
    result: z.object({ created: z.number().catch(0), updated: z.number().catch(0), skipped: z.number().catch(0), invalid: z.number().catch(0), noEffect: z.number().catch(0) }).passthrough(),
  }, { entries, ...scopePayload(scope) });
}
export async function exportGlossary(input: { includePeople?: boolean; scope?: KbLibraryScope } = {}) {
  return (await invokeContract({
    channel: 'transcript.glossary.export',
    result: z.object({ json: z.unknown() }).passthrough(),
  }, { includePeople: input.includePeople === true, ...scopePayload(input.scope) })).json;
}
export async function writeText(targetPath: string, content: string) {
  return invokeContract({ channel: 'library.writeText', result: importVerdict, acceptFailure: true }, { targetPath, content });
}
export async function glossaryMetrics() {
  return (await invokeContract({
    channel: 'meeting.metrics.summary', result: z.object({ summary: metricsSummary.nullable() }).passthrough(),
  }, {})).summary;
}
export type GlossaryPack = z.output<typeof glossaryPack>;
export type { GlossaryEntry };
