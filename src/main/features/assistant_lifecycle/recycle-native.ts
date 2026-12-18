import { deleteCustomAgentForUser, getAgentRuntimeSpecForUser } from '../agents';
import { deleteManagedEduSeedBot } from '../eduseed_bot_lifecycle';
import { createAppRecycleBatchForAgent } from '../recycle_bin';
import { readAssistantLifecycleActivityStrict } from './activity';
import { assertNoAssistantActivity, withAssistantLifecycleAdmission } from './admission';
import { AssistantLifecycleError } from './types';

export function recycleNativeAssistant(userId: string, agentId: string, assertCurrent: () => void) {
  return withAssistantLifecycleAdmission(userId, agentId, async () => {
    assertCurrent();
    const agent = await getAgentRuntimeSpecForUser(userId, agentId);
    if (!agent) return false;
    if (agent.source !== 'custom' || agent.agent_id === 'commander' || agent.interaction_mode === 'management_only'
      || (agent.runtime && agent.runtime.kind !== 'in_process')) {
      throw new AssistantLifecycleError('E_ASSISTANT_LIFECYCLE_INVALID', 'Only custom native assistants can be recycled here.');
    }
    // In the general flow this is a guard. Managed education BOTs require the
    // dedicated confirmation that also exits their plugin binding.
    await deleteManagedEduSeedBot(userId, agentId);
    const activity = await readAssistantLifecycleActivityStrict(userId, agentId);
    assertNoAssistantActivity(activity);
    assertCurrent();
    const archive = await createAppRecycleBatchForAgent(userId, agentId, { strict: true });
    if (!archive) throw new Error('Could not prepare the assistant recycle-bin copy.');
    assertCurrent();
    return deleteCustomAgentForUser(userId, agentId);
  });
}
