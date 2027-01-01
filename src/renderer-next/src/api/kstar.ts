import { z } from 'zod';
import { invokeContract } from './bridge';

const botKstarEnvelopeSchema = z.object({
  id: z.string(),
  botId: z.string().optional(),
  spaceId: z.string().optional(),
  conversationId: z.string().optional(),
  cogseedTaskId: z.string().optional(),
  rootRunId: z.string().optional(),
  turnIds: z.array(z.string()).optional(),
  parentEnvelopeId: z.string().optional(),
  legacyEpisodeId: z.string().optional(),
  engineTrack: z.enum(['group-chat', 'cogseed-native', 'local-cli']),
  triggerKind: z.enum(['interactive', 'routine', 'delegated']),
  learningPolicy: z.enum(['allowed', 'denied']),
  learningDeniedReason: z.string().optional(),
  phase: z.enum(['open', 'executing', 'closed', 'abandoned']),
  openSource: z.string().optional(),
  title: z.string(),
  goalText: z.string(),
  knowledge: z.object({
    ontologyDocIds: z.array(z.string()).default([]),
    l1RuleIds: z.array(z.string()).default([]),
    l2ReadRefs: z.array(z.string()).default([]),
    skillCatalogIds: z.array(z.string()).default([]),
    invokedSkills: z.array(z.object({
      skillId: z.string(),
      version: z.string().optional(),
      status: z.string().optional(),
      at: z.string().optional(),
    }).passthrough()).default([]),
    directWrites: z.array(z.object({
      target: z.string(),
      refId: z.string(),
      version: z.number().optional(),
      summary: z.string().optional(),
      at: z.string().optional(),
    }).passthrough()).default([]),
  }).passthrough(),
  forecast: z.object({
    forecastId: z.string().optional(),
    summary: z.string(),
    acceptanceSignals: z.array(z.string()).default([]),
    plannedAssets: z.array(z.string()).optional(),
    frozenAt: z.string(),
    source: z.enum(['model_forecast', 'host_auto']),
  }).passthrough().optional(),
  evidence: z.object({
    toolCalls: z.array(z.object({
      name: z.string(),
      status: z.string(),
      substantive: z.boolean().optional(),
      summary: z.string().optional(),
      at: z.string().optional(),
    }).passthrough()).default([]),
    producedFiles: z.array(z.string()).default([]),
    writeReceipts: z.array(z.string()).default([]),
    milestoneResults: z.array(z.object({
      id: z.string(),
      goal: z.string().optional(),
      met: z.boolean(),
      evidence: z.string().optional(),
    }).passthrough()).default([]),
    userCorrections: z.array(z.string()).default([]),
    finalStatus: z.string().optional(),
    finalText: z.string().optional(),
    failureCode: z.string().optional(),
    durationMs: z.number().optional(),
  }).passthrough(),
  terminalVerdict: z.object({
    verdict: z.enum(['met', 'partial', 'not_met', 'unknown']),
    reasons: z.array(z.string()).default([]),
    checkedAt: z.string(),
    replanCount: z.number().default(0),
  }).passthrough().optional(),
  userConfirmation: z.object({
    status: z.enum(['pending', 'met', 'missed', 'skipped']),
    note: z.string().optional(),
    actorBotId: z.string().optional(),
    decidedAt: z.string().optional(),
  }).passthrough().optional(),
  review: z.object({
    reviewId: z.string().optional(),
    status: z.enum(['pending', 'completed', 'held', 'skipped']),
    outcome: z.string().optional(),
    attribution: z.string().optional(),
    attributionScope: z.enum(['global', 'space', 'bot', 'skill']).optional(),
    targetBotId: z.string().optional(),
    targetSpaceId: z.string().optional(),
    targetSkillId: z.string().optional(),
    expectedResult: z.string().optional(),
    actualResult: z.string().optional(),
    reason: z.string().optional(),
    lesson: z.string().optional(),
    confidence: z.number().optional(),
    evidenceGrade: z.enum(['hard', 'soft']).optional(),
    heldReason: z.string().optional(),
    updatedAt: z.string(),
  }).passthrough().optional(),
  proposalIds: z.array(z.string()).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  closedAt: z.string().optional(),
}).passthrough();

export type BotKstarEnvelope = z.output<typeof botKstarEnvelopeSchema>;

export async function readBotKstarEnvelope(lookup: {
  envelopeId?: string;
  cogseedTaskId?: string;
  rootRunId?: string;
  replyMessageId?: string;
}): Promise<BotKstarEnvelope | null> {
  const { envelope } = await invokeContract({
    channel: 'kstar.envelope.read',
    result: z.object({ ok: z.literal(true), envelope: botKstarEnvelopeSchema.nullable() }),
  }, lookup);
  return envelope;
}

export async function listBotKstarEnvelopes(filter: {
  botId?: string;
  spaceId?: string;
  conversationId?: string;
  triggerKind?: 'interactive' | 'routine' | 'delegated';
  phase?: 'open' | 'executing' | 'closed' | 'abandoned';
  limit?: number;
} = {}): Promise<BotKstarEnvelope[]> {
  const { envelopes } = await invokeContract({
    channel: 'kstar.envelope.list',
    result: z.object({ ok: z.literal(true), envelopes: z.array(botKstarEnvelopeSchema) }),
  }, filter);
  return envelopes;
}

export async function confirmBotKstarEnvelope(input: {
  envelopeId: string;
  verdict: 'met' | 'missed' | 'skipped';
  note?: string;
  conversationId?: string;
  messageId?: string;
}): Promise<BotKstarEnvelope> {
  const { envelope } = await invokeContract({
    channel: 'kstar.envelope.confirm',
    result: z.object({ ok: z.literal(true), envelope: botKstarEnvelopeSchema }),
  }, input);
  return envelope;
}

export async function triggerBotKstarEnvelopeReview(envelopeId: string) {
  return invokeContract({
    channel: 'kstar.envelope.review',
    result: z.object({ ok: z.literal(true), review: botKstarEnvelopeSchema.shape.review.nullable() }),
  }, { envelopeId, manual: true });
}

export function listPendingBotKstarEnvelopes(envelopes: readonly BotKstarEnvelope[]): BotKstarEnvelope[] {
  return envelopes.filter(env => env.userConfirmation?.status === 'pending');
}
