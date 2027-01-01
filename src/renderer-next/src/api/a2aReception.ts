import { z } from 'zod';
import { invokeContract } from './bridge';

const pendingReception = z.object({
  conversationId: z.string(),
  messageId: z.string(),
  fromAccount: z.string(),
  peerName: z.string().optional(),
  fromName: z.string().optional(),
  text: z.string(),
  receivedAt: z.string().optional(),
  workspacePreview: z.string().optional(),
  defaultWorkspace: z.string().optional(),
  defaultAgentId: z.string().optional(),
}).passthrough();

export type PendingReception = z.output<typeof pendingReception>;

const setup = z.object({
  spaces: z.array(z.object({ space_id: z.string(), name: z.string() }).passthrough()),
  agents: z.array(z.object({ agent_id: z.string(), name: z.string() }).passthrough()),
}).passthrough();

export type ReceptionSetup = z.output<typeof setup>;

const preview = z.union([
  z.object({ preview: z.object({ root: z.string(), snapshot: z.string() }) }),
  z.object({ error: z.string() }),
]);
export type ReceptionPreview = z.output<typeof preview>;

const confirm = z.union([
  z.object({ confirmed: z.literal(true), started: z.boolean().optional() }),
  z.object({ confirmed: z.literal(false), error: z.string() }),
]);

const decline = z.union([
  z.object({ declined: z.literal(true) }),
  z.object({ declined: z.literal(false), error: z.string() }),
]);

export async function listPendingReceptions(): Promise<PendingReception[]> {
  return (await invokeContract({
    channel: 'a2a.reception.pending', result: z.object({ pending: z.array(pendingReception) }).passthrough(),
  }, {})).pending;
}

export async function readReceptionSetup(): Promise<ReceptionSetup> {
  return invokeContract({ channel: 'a2a.reception.setup', result: setup }, {});
}

export type ReceptionSelection = { spaceId?: string; workspace?: string };

export function previewReception(conversationId: string, selection: ReceptionSelection = {}) {
  return invokeContract({
    channel: 'a2a.reception.preview', result: preview,
  }, {
    conversationId,
    ...(selection.spaceId ? { spaceId: selection.spaceId } : {}),
    ...(selection.workspace !== undefined ? { workspace: selection.workspace } : {}),
  });
}

export function confirmReception(input: {
  conversationId: string;
  expectedPreview: string;
  expectedMessageId: string;
  spaceId?: string;
  workspace?: string;
  assistantAgentId?: string;
}) {
  return invokeContract({
    channel: 'a2a.reception.confirm', result: confirm,
  }, {
    conversationId: input.conversationId,
    expectedPreview: input.expectedPreview,
    expectedMessageId: input.expectedMessageId,
    ...(input.spaceId ? { spaceId: input.spaceId } : {}),
    ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
    ...(input.assistantAgentId ? { assistantAgentId: input.assistantAgentId } : {}),
  });
}

export function declineReception(conversationId: string, expectedMessageId: string) {
  return invokeContract({
    channel: 'a2a.reception.decline', result: decline,
  }, { conversationId, expectedMessageId });
}
