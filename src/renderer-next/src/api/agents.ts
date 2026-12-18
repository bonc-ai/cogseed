import { z } from 'zod';
import { invokeContract } from './bridge';

const agent = z.object({
  agent_id: z.string(), name: z.string(),
  icon: z.string().optional(), color: z.string().optional(),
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

export async function createPersonalAssistant(profile: { name: string; description: string; instructions: string; icon?: string; color?: string }) {
  return (await invokeContract(createPersonalAssistantContract, profile)).agent;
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
