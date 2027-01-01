import { z } from 'zod';

const personalBotSummary = z.object({
  agent_id: z.string(),
  name: z.string(),
  description: z.string(),
  icon: z.string().optional(),
  color: z.string().optional(),
  enabled: z.boolean(),
  source: z.enum(['custom', 'marketplace']).optional(),
  model_policy: z.enum(['locked', 'agent_default']).optional(),
}).passthrough();

const availabilityCapability = z.object({
  connection: z.enum(['not_required', 'ready', 'unready', 'unknown']),
  permission: z.enum(['not_required', 'granted', 'denied', 'unknown']),
}).passthrough();

const availabilityReason = z.enum([
  'disabled', 'connection_unready', 'permission_denied', 'outside_space', 'deleted', 'unknown',
]);
const availabilityAction = z.enum([
  'manage_agent', 'manage_connection', 'review_permission', 'manage_space', 'open_recycle', 'retry',
]);

const availabilityCandidate = z.object({
  agentId: z.string(),
  name: z.string(),
  kind: z.enum(['native', 'external']),
  selectable: z.boolean(),
  workspaceAssociable: z.boolean().optional(),
  reasons: z.array(availabilityReason),
  primaryReason: availabilityReason.optional(),
  action: availabilityAction.optional(),
  capability: availabilityCapability,
}).passthrough();

/**
 * The directory/availability read models are deliberately permissive on
 * optional fields: `ownerAgentId`/`primaryReason`/`action` are absent when the
 * original owner has no value, and `spaceId` distinguishes "not resolved"
 * (absent) from "no restriction" (explicit null). Unknown fields stay on the
 * wire for the existing renderer consumers.
 */
export const personalBotListBotsContract = {
  channel: 'personal_bot.list_bots',
  request: z.object({}).passthrough(),
  result: z.object({
    bots: z.array(personalBotSummary),
    hidden_agent_ids: z.array(z.string()),
    last_assistant_id: z.string().optional(),
  }).passthrough(),
} as const;

export const personalBotCollaborationAvailabilityContract = {
  channel: 'personal_bot.collaboration_availability',
  // Request stays a three-field whitelist in both accepted and rejected
  // envelopes; unknown payload fields must not reach the feature owner.
  request: z.object({
    conversationId: z.string().optional(),
    spaceId: z.string().optional(),
    ownerAgentId: z.string().optional(),
  }).strip(),
  result: z.object({
    ownerAgentId: z.string().optional(),
    spaceId: z.string().nullable().optional(),
    candidates: z.array(availabilityCandidate),
  }).passthrough(),
} as const;

export type PersonalBotListBotsResult = z.output<typeof personalBotListBotsContract.result>;
export type PersonalBotCollaborationAvailabilityResult = z.output<typeof personalBotCollaborationAvailabilityContract.result>;

// A preview is read-only and may be in another readable space. Its identity
// never overrides the explicit send target. Null is the default workspace.
const id = z.string().regex(/^[A-Za-z0-9_-]+$/);
export const personalBotPositionSchema = z.object({
  spaceId: id.nullable(),
  conversationId: id.optional(),
  previewSpaceId: id.nullable().optional(),
  allHistory: z.literal(true).optional(),
}).strict().refine(row => row.previewSpaceId === undefined
  ? !row.allHistory : Boolean(row.conversationId && (row.allHistory || row.previewSpaceId === row.spaceId)));
export type PersonalBotPosition = z.output<typeof personalBotPositionSchema>;
