/** A P3394 context belongs to the local account, originating BOT and space.
 * The peer is added by the session store. The key stays local and never
 * replaces the original conversation/task evidence used to deliver a reply. */
import { createReadInputProof } from '../../util/read-input-proof';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';
import { captureConversationSourceScopeGuard, readConversationSourceSync } from '../chats';
import { validatePersonalBotSpace } from '../personal_bot';

export async function captureP3394WorkspaceScope(userId: string, cid: string) {
  const conversation = readConversationSourceSync(userId, cid);
  const assistantId = conversation?.personal_bot_agent_id;
  if (!conversation || !assistantId || conversation.a2a || conversation.kind === 'service_guest') return;
  const spaceId = conversation.space_id || null;
  // An unscoped historical record cannot claim the BOT's default space.
  if (!spaceId && (conversation.project_id ||
    (conversation.personal_bot_default_scope !== true && conversation.kind !== 'checkpoint-branch'))) return;
  const account = captureSessionAccountGuard(userId);
  const scope = captureConversationSourceScopeGuard(userId, conversation);
  const proof = createReadInputProof();
  await validatePersonalBotSpace(userId, spaceId, assistantId, proof, 'execute');
  const assertCurrent = () => { account(); scope(); proof.assertCurrent(); };
  assertCurrent();
  return { key: JSON.stringify(['bot-workspace', userId, assistantId, spaceId]), assertCurrent };
}
