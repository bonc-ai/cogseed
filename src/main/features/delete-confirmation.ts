import { resolveConfirmation } from '../model/core-agent/delete-file-confirm';
import { getActiveUserGeneration, getActiveUserId } from './users';
import { t } from '../i18n';
import { createLogger } from '../logger';

const log = createLogger('delete-confirmation');

// The composer may already hold a different draft or belong to another
// workspace. Queue exactly once against the original actor and conversation.
export async function submitDeletion(userId: string, tokens: string[], granted: boolean) {
  const owner = resolveConfirmation(userId, tokens, granted);
  if (!owner) return { ok: false };
  if (!granted) return { ok: true, resumed: false };
  try {
    const { enqueue } = await import('./group_chat/bus');
    if (getActiveUserId() !== userId || getActiveUserGeneration() !== owner.generation) return { ok: false };
    const message = await enqueue({ uid: userId, cid: owner.cid, fromActorId: 'user', text: t('delete.confirm_continue'),
      ...(owner.agentId ? { forceTo: [owner.agentId] } : {}) });
    const wake = message.wake_requests?.find(item => item.agent_id === owner.agentId);
    return { ok: true, resumed: message.to.includes(owner.agentId || 'commander'),
      ...(wake ? { waitingFor: wake.agent_name || wake.agent_id } : {}) };
  } catch {
    log.warn('Could not queue continuation after file approval', { count: tokens.length });
    return { ok: true, resumed: false };
  }
}
