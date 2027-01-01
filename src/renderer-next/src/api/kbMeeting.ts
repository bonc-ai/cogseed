import { z } from 'zod';
import { invokeContract } from './bridge';

const anchorSchema = z.object({
  utteranceId: z.string(), blockIndex: z.number().catch(0),
  from: z.number().catch(0), to: z.number().catch(0),
}).passthrough();
const assetRefSchema = z.object({
  assetId: z.string(), version: z.string().catch(''), title: z.string().catch(''), type: z.string().catch(''),
  via: z.enum(['attach', 'conclusion', 'action_draft']).catch('attach'), at: z.string().optional(),
  currentVersion: z.string().catch(''), currentTitle: z.string().catch(''),
  stale: z.boolean().catch(false), available: z.boolean().catch(true),
}).passthrough();
const conclusionSchema = z.object({
  id: z.string(), docId: z.string(), summary: z.string(),
  transcriptRefs: z.array(anchorSchema).catch([]),
  assetRefs: z.array(assetRefSchema).catch([]),
  status: z.string().catch('draft'), unlinkable: z.string().optional(),
}).passthrough();
const draftSchema = z.object({
  id: z.string(), docId: z.string(), summary: z.string(),
  transcriptRefs: z.array(anchorSchema).catch([]), assetRefs: z.array(assetRefSchema).catch([]),
  status: z.enum(['draft', 'confirmed', 'discarded']).catch('draft'),
  owner: z.object({ speaker: z.string().optional(), anchor: anchorSchema }).passthrough().optional(),
}).passthrough();
const relatedSchema = z.object({
  docId: z.string(), title: z.string(), conclusionId: z.string(), summary: z.string(),
  assetIds: z.array(z.string()).catch([]), matchedBy: z.enum(['asset', 'term']).catch('term'),
}).passthrough();
const receiptSchema = z.object({
  itemId: z.string(), itemKind: z.enum(['correction', 'conclusion', 'action']).catch('correction'),
  decisionType: z.string().catch(''), decision: z.string().catch(''), at: z.string().optional(),
  refs: z.array(z.object({ assetId: z.string().optional(), version: z.string().optional() }).passthrough()).catch([]),
}).passthrough();
const rate = z.object({ numerator: z.number(), denominator: z.number(), rate: z.number().nullable(), samples: z.number() }).passthrough();
const metricsSchema = z.object({
  scope: z.object({ docId: z.string().optional() }).passthrough(), glossaryRuns: z.number().catch(0),
  adoption: rate, misReference: rate, token: z.object({ inputTokens: z.number(), outputTokens: z.number(), totalTokens: z.number(), samples: z.number() }).passthrough(),
  entity: z.object({ termFixedRate: rate, overCorrectionRate: rate, samples: z.number() }).passthrough(),
  notMeasurable: z.array(z.string()).catch([]),
}).passthrough();

export type MeetingAssetRefView = z.output<typeof assetRefSchema>;
export type MeetingConclusion = z.output<typeof conclusionSchema>;
export type MeetingActionDraft = z.output<typeof draftSchema>;
export type RelatedMeeting = z.output<typeof relatedSchema>;
export type MeetingReceipt = z.output<typeof receiptSchema>;
export type MeetingMetricsSummary = z.output<typeof metricsSchema>;
export type MeetingRefsView = {
  assets: MeetingAssetRefView[];
  conclusions: MeetingConclusion[];
  drafts: MeetingActionDraft[];
  related: RelatedMeeting[];
  receipts: MeetingReceipt[];
};

export async function listMeetingAssets(docId: string) {
  return (await invokeContract({
    channel: 'meeting.assets.list', result: z.object({ refs: z.array(assetRefSchema) }),
  }, { docId })).refs;
}
export async function listMeetingConclusions(docId: string) {
  return (await invokeContract({
    channel: 'meeting.conclusions.list', result: z.object({ conclusions: z.array(conclusionSchema) }),
  }, { docId })).conclusions;
}
export async function listMeetingDrafts(docId: string) {
  return (await invokeContract({
    channel: 'meeting.actions.list', result: z.object({ drafts: z.array(draftSchema) }),
  }, { docId })).drafts;
}
export async function listRelatedMeetings(input: { docId: string; assetIds?: string[]; terms?: string[] }) {
  return (await invokeContract({
    channel: 'meeting.refs.related', result: z.object({ related: z.array(relatedSchema) }),
  }, input)).related;
}
export async function listMeetingReceipts(docId?: string) {
  return (await invokeContract({
    channel: 'meeting.receipts.list', result: z.object({ receipts: z.array(receiptSchema) }),
  }, docId ? { docId } : {})).receipts;
}
export async function listMeetingMetrics(docId?: string) {
  return (await invokeContract({
    channel: 'meeting.metrics.summary', result: z.object({ summary: metricsSchema.nullable() }),
  }, docId ? { docId } : {})).summary;
}
export async function listMeetingRefs(docId: string): Promise<MeetingRefsView> {
  const [assets, conclusions, drafts, related, receipts] = await Promise.all([
    listMeetingAssets(docId), listMeetingConclusions(docId), listMeetingDrafts(docId),
    listRelatedMeetings({ docId }), listMeetingReceipts(docId),
  ]);
  return { assets, conclusions, drafts, related, receipts };
}
export async function attachMeetingAsset(docId: string, assetId: string) {
  return invokeContract({
    channel: 'meeting.assets.attach',
    result: z.object({ ref: assetRefSchema }).passthrough(),
  }, { docId, assetId, via: 'attach' });
}
export function detachMeetingAsset(docId: string, assetId: string) {
  return invokeContract({
    channel: 'meeting.assets.detach', result: z.object({ pack: z.unknown() }).passthrough(),
  }, { docId, assetId });
}
export function saveMeetingConclusion(docId: string, conclusion: {
  summary: string; transcriptRefs?: unknown[]; assetRefs?: Array<string | { assetId: string }>;
}) {
  return invokeContract({
    channel: 'meeting.conclusions.save', result: z.object({ conclusion: conclusionSchema }).passthrough(),
  }, { docId, conclusion });
}
export function confirmMeetingConclusion(docId: string, conclusionId: string) {
  return invokeContract({
    channel: 'meeting.conclusions.confirm', result: z.object({ conclusion: conclusionSchema }).passthrough(),
  }, { docId, conclusionId });
}
export function confirmMeetingDraft(docId: string, draftId: string) {
  return invokeContract({
    channel: 'meeting.actions.confirm', result: z.object({ draft: draftSchema }).passthrough(),
  }, { docId, draftId });
}
export function discardMeetingDraft(docId: string, draftId: string) {
  return invokeContract({
    channel: 'meeting.actions.discard', result: z.object({ draft: draftSchema }).passthrough(),
  }, { docId, draftId });
}
