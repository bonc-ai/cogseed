import { z } from 'zod';
import { invokeContract } from './bridge';

const agent = z.object({
  agent_id: z.string(), name: z.string(),
  description_zh: z.string().optional(), description_en: z.string().optional(),
  icon: z.string().optional(), color: z.string().optional(),
  owned_skill_ids: z.array(z.string()).optional(), workflow: z.string().optional(), skill_list: z.array(z.string()).nullish(),
  enabled_connectors: z.array(z.string()).nullish(),
  source: z.string().optional(), enabled: z.boolean().optional(), category: z.string().optional(),
  runtime: z.object({ kind: z.string(), cli: z.string().optional(), model_args: z.string().optional() }).passthrough().optional(),
}).passthrough();
const listContract = {
  channel: 'agents.list',
  result: z.object({ agents: z.array(agent) }).passthrough(),
} as const;

export type AgentSummary = z.output<typeof agent>;

export async function listAgents() {
  return (await invokeContract(listContract, { summary: true })).agents;
}

const createPersonalAssistantContract = {
  channel: 'agents.create_personal_assistant',
  result: z.object({ agent }),
} as const;

export async function createPersonalAssistant(profile: { name: string; description: string; instructions: string; icon?: string; color?: string; directory?: string; requestId: string }) {
  return (await invokeContract(createPersonalAssistantContract, profile)).agent;
}

const createCustomAgentContract = {
  channel: 'agents.create',
  result: z.object({ agent }).passthrough(),
} as const;

export async function createCustomAgent(profile: { name: string; description: string; category?: string }) {
  return (await invokeContract(createCustomAgentContract, profile)).agent;
}

const agentDetailContract = {
  channel: 'agents.get',
  result: z.object({ agent }).passthrough(),
} as const;

export async function getAgentDetail(agentId: string, includeOwnedSkills = false) {
  return (await invokeContract(agentDetailContract, { agent_id: agentId, ...(includeOwnedSkills && { includeOwnedSkills }) })).agent;
}

export async function updateCustomAgent(agentId: string, updates: { name?: string; description?: string; category?: string }) {
  return (await invokeContract({
    channel: 'agents.update',
    result: z.object({ agent }).passthrough(),
  }, { agent_id: agentId, updates })).agent;
}

const skillOwnerSchema = z.object({
  agent_id: z.string(), name: z.string(), skill_list: z.array(z.string()).nullish(),
}).passthrough();
export type AgentSkillOwner = z.output<typeof skillOwnerSchema>;

/** Full agent rows (not the summary projection) so the Skills page can tell which agents
 *  reference a skill before the user turns that skill off. */
export async function listAgentSkillOwners(): Promise<AgentSkillOwner[]> {
  return (await invokeContract({
    channel: 'agents.list',
    result: z.object({ agents: z.array(skillOwnerSchema) }).passthrough(),
  }, {})).agents;
}

export async function recycleAssistant(agentId: string): Promise<boolean> {
  const result = await invokeContract({
    channel: 'agents.delete', result: z.object({ deleted: z.boolean() }),
  }, { agent_id: agentId, recycle_native: true });
  return result.deleted;
}

export async function draftPersonalAssistant(profile: { name: string; description: string; instructions: string }) {
  return invokeContract({
    channel: 'agents.draft_personal_assistant',
    result: z.object({ description: z.string().min(1).max(200), instructions: z.string().min(1).max(1000) }),
  }, profile);
}

export async function updateBotAbilities(agentId: string, expected: AgentSummary, updates: {
  skill_list?: string[]; enabled_connectors?: string[] | null; workflow?: string;
}) {
  return (await invokeContract({
    channel: 'agents.update', result: z.object({ agent }),
  }, { agent_id: agentId, updates, expected: {
    skill_list: expected.skill_list ?? null, enabled_connectors: expected.enabled_connectors ?? null,
  } })).agent;
}

export async function mainBotMembers(cid: string) {
  return (await invokeContract({
    channel: 'main_bot.roster', result: z.object({ ids: z.array(z.string()) }),
  }, { cid })).ids;
}
