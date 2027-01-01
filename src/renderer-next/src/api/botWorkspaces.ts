import { z } from 'zod';
import {
  personalBotCollaborationAvailabilityContract, type PersonalBotCollaborationAvailabilityResult,
} from '../../../shared/personal-bot-directory-contract';
import { invokeContract } from './bridge';
import type { SpaceItem } from './spaces';

const space = z.object({
  space_id: z.string(),
  name: z.string(),
  extra_agents: z.array(z.string()).optional(),
}).passthrough();
const spaceReceipt = z.object({ space }).passthrough();
const memberReceipt = spaceReceipt.extend({ agentId: z.string() });
const partialMemberReceipt = z.object({ agentId: z.string(), incomplete: z.literal(true) });

export type WorkspaceMemberCandidate = PersonalBotCollaborationAvailabilityResult['candidates'][number];

export async function listBotWorkspaces(assistantId: string): Promise<SpaceItem[]> {
  const response = await invokeContract({
    channel: 'personal_bot.workspaces_list', result: z.object({ spaces: z.array(space) }),
  }, { assistantId });
  return response.spaces;
}

export const workspaceHistory = z.object({
  conversation_id: z.string(), title: z.string(), updated_at: z.string(), space_id: z.string().nullable(),
  checkpoint_branch: z.literal(true).optional(),
  resumable: z.literal(true).optional(),
});

export function listBotSessions(agentId: string, spaceId: string | null | undefined, limit: number, conversationIds?: readonly string[]) {
  return invokeContract({
    channel: 'personal_bot.list_sessions', result: z.object({ sessions: z.array(workspaceHistory) }),
  }, { agentId, limit, ...(conversationIds ? { conversationIds } : {}), ...(spaceId === undefined ? {} : { spaceId }) });
}

export function restoreBotWorkspace(assistantId: string) {
  return invokeContract({
    channel: 'personal_bot.workspaces_list',
    result: z.object({
      spaces: z.array(space), unavailable: z.literal(true).optional(),
      position: z.object({
        spaceId: z.string().nullable(), history: workspaceHistory.optional(), anchorId: z.string().optional(),
        allHistory: z.boolean().optional(), preview: z.boolean().optional(), taskUnavailable: z.literal(true).optional(),
      }).optional(),
    }),
  }, { assistantId, restore: true });
}

export async function readBotCollaborators(assistantId: string, spaceId: string | null): Promise<WorkspaceMemberCandidate[]> {
  const response = await invokeContract(personalBotCollaborationAvailabilityContract, {
    ownerAgentId: assistantId, ...(spaceId ? { spaceId } : {}),
  });
  if (response.ownerAgentId !== assistantId || (response.spaceId ?? null) !== spaceId) {
    throw new Error('collaboration scope mismatch');
  }
  return response.candidates;
}

export async function linkBotWorkspace(assistantId: string, spaceId: string) {
  return invokeContract({ channel: 'personal_bot.workspace_link', result: spaceReceipt }, { assistantId, spaceId });
}

export async function addBotWorkspaceMember(assistantId: string, spaceId: string, agentId: string) {
  return invokeContract({
    channel: 'personal_bot.workspace_add_member', result: memberReceipt,
  }, { assistantId, spaceId, agentId });
}

export async function createBotWorkspaceMember(assistantId: string, spaceId: string, name: string, requestId: string) {
  return invokeContract({
    channel: 'personal_bot.workspace_create_member',
    result: z.union([partialMemberReceipt, memberReceipt]),
  }, { assistantId, spaceId, name, requestId });
}

export async function readBotWorkspaceSkills(assistantId: string, spaceId: string) {
  return (await invokeContract({
    channel: 'personal_bot.workspace_skills',
    result: z.object({ skills: z.array(z.object({ id: z.string(), name: z.string() })) }),
  }, { assistantId, spaceId })).skills;
}
