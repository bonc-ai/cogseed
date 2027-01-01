/** Wake routing evidence only. The original approval/Runtime own execution;
 * this reader never creates a task, repairs a claim or grants membership. */
import fs from 'node:fs';
import { isDeepStrictEqual as equal } from 'node:util';
import { conversationLayout } from '../../util/project-layout';
import { createReadInputProof } from '../../util/read-input-proof';
import { wakeStateFile } from '../p3394/wake-store';
import type { AgentWakeRequest, WakeState } from '../p3394/types';
import type { CogSeedTaskRecord } from '../cogseed_backend/types';
import type { GroupMessage } from './visibility';
import type { RunRecord } from './run_store';

const json = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8')) as T;
const rows = <T>(file: string): T[] => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as T);

/** Positive admission evidence whose owner has since revoked execution.
 * Identity/read failures remain ordinary errors, never terminal facts. */
export class InactiveWakeAdmissionError extends Error {
  constructor(readonly reason: 'cancelled' | 'archived') {
    super(`wake admitted task ${reason}`);
  }
}

export function isSourceBoundUserWake(request: AgentWakeRequest): boolean {
  return request.source === 'user_mention' && request.source_actor_id === 'user'
    && !!request.source_message_id && !request.workflow_step_id;
}

/** Semantic source/run reads tolerate this admission's own actor updates.
 * Exact message/wake identity and account/scope still fence every side effect. */
export async function captureWakeRecipientAuthority(uid: string, request: AgentWakeRequest): Promise<() => boolean> {
  const { captureSessionAccountGuard } = await import('../../model/core-agent/session-store');
  const { getConversation } = await import('../chats');
  const { getAgentForChatDispatch } = await import('../agents');
  const { getSpace, resolveSpaceScope } = await import('../spaces');
  const account = captureSessionAccountGuard(uid);
  const proof = createReadInputProof();
  const layout = conversationLayout(uid, request.conversation_id);
  proof.file(layout.metaFile); proof.file(layout.indexFile);
  const conversation = await getConversation(uid, request.conversation_id);
  if (!conversation || conversation.deleted_at) throw new Error('wake source conversation unavailable');
  const spaceId = conversation.space_id;
  if (spaceId) {
    if (!await getSpace(uid, spaceId)) throw new Error('wake source space unavailable');
    const scope = await resolveSpaceScope(uid, spaceId, proof);
    if (scope && !scope.agents.includes(request.agent_id)) throw new Error('wake target outside space');
  }
  const agent = await getAgentForChatDispatch(uid, request.agent_id, proof);
  if (!agent || agent.enabled === false || agent.interaction_mode === 'management_only') throw new Error('wake target unavailable');
  if (conversation.personal_bot_agent_id) {
    const binding = await (await import('../personal_bot')).getPersonalBotBinding(uid, request.conversation_id, proof);
    if (!binding?.availability.canSend || binding.agentId !== conversation.personal_bot_agent_id) throw new Error('wake source binding unavailable');
  }
  const expectedSource = rows<GroupMessage>(layout.messageFile).filter(m => m.id === request.source_message_id);
  const source = expectedSource[0];
  if (expectedSource.length !== 1 || !source || source.deleted_at || source.from !== 'user'
    || source.run_id !== request.dispatch_payload.run_id
    || !source.wake_requests?.some(w => w.id === request.id && w.agent_id === request.agent_id)) {
    throw new Error('wake original source mismatch');
  }
  const identity = (r: AgentWakeRequest) => ({ id: r.id, cid: r.conversation_id, agent: r.agent_id,
    source: r.source, actor: r.source_actor_id, message: r.source_message_id,
    scope: r.execution_scope_id, domain: r.execution_domain, payload: r.dispatch_payload });
  const expected = identity(request);
  const current = () => {
    account(); proof.assertCurrent();
    const sources = rows<GroupMessage>(layout.messageFile).filter(m => m.id === request.source_message_id);
    if (sources.length !== 1 || !equal(sources[0], source)) throw new Error('wake original source changed');
    const state = json<WakeState>(wakeStateFile(uid));
    const matches = state.requests.filter(r => r.id === request.id), stored = matches[0];
    if (matches.length !== 1 || !stored || !['approved', 'executed'].includes(stored.status)
      || !equal(identity(stored), expected)
      || !state.approvals.some(a => a.request_id === request.id && a.agent_id === request.agent_id
        && a.conversation_id === request.conversation_id && a.status === 'active'
        && (!a.expires_at || Date.parse(a.expires_at) > Date.now()))) throw new Error('wake approval source changed');
    if (source.run_id) {
      const run = json<RunRecord>(layout.groupDir + '/runs/' + source.run_id + '.json');
      const actor = run.actors.find(a => a.agent_id === request.agent_id);
      if (run.cid !== request.conversation_id || run.run_id !== source.run_id
        || run.status === 'stopped' || actor?.terminal === 'removed' || actor?.terminal === 'stopped') {
        throw new Error('wake original run stopped or changed');
      }
    }
    return true;
  };
  current(); return current;
}

/** Strict readback of the original request, plus its durable queued/started
 * event. created/planned JSON or a returned Runtime DTO is not admission. */
export async function readAdmittedWakeTask(uid: string, request: AgentWakeRequest): Promise<CogSeedTaskRecord | null> {
  const task = await (await import('../cogseed_backend/task-store')).readCogSeedTaskByRequestIdStrict(uid, `req-wake-${request.id}`);
  if (!task) return null;
  if (task.task !== (request.dispatch_payload.model_text?.trim() || request.dispatch_payload.text).trim()
    || task.ownerId !== uid || task.agentId !== request.agent_id || task.conversationId !== request.conversation_id
    || task.groupChatRunId !== request.dispatch_payload.run_id || task.groupChatSourceMessageId !== request.source_message_id || !task.executionId) {
    throw new Error('wake admitted task identity mismatch');
  }
  const { findCogSeedTaskEvent } = await import('../cogseed_backend/event-store');
  const admitted = await findCogSeedTaskEvent(uid, task.taskId, e => e.taskId === task.taskId && e.sessionId === task.sessionId
    && e.conversationId === request.conversation_id && e.agentId === request.agent_id
    && e.runId === request.dispatch_payload.run_id && ['task.queued', 'task.started'].includes(e.type));
  if (!admitted) return null;
  if (task.status === 'cancelled' || task.archivedAt) {
    throw new InactiveWakeAdmissionError(task.status === 'cancelled' ? 'cancelled' : 'archived');
  }
  return task;
}

/** After admission, refresh the local read proof and CAS only routing. This is
 * also the restart path: no task launch or actor terminal rewrite occurs. */
export async function synchronizeAdmittedWakeRecipient(uid: string, request: AgentWakeRequest): Promise<void> {
  const task = await readAdmittedWakeTask(uid, request);
  if (!task) throw new Error('wake durable admission unavailable');
  const authority = await captureWakeRecipientAuthority(uid, request);
  const paths = await import('../cogseed_backend/paths');
  const isCurrent = () => {
    authority();
    const stored = json<CogSeedTaskRecord>(paths.cogseedTaskFile(uid, task.taskId));
    if (stored.taskId !== task.taskId || stored.ownerId !== uid || stored.requestId !== task.requestId
      || stored.requestFingerprint !== task.requestFingerprint || stored.executionId !== task.executionId
      || stored.sessionId !== task.sessionId || stored.agentId !== request.agent_id
      || stored.conversationId !== request.conversation_id || stored.groupChatSourceMessageId !== request.source_message_id
      || stored.groupChatRunId !== request.dispatch_payload.run_id
      || stored.archivedAt || stored.status === 'cancelled') throw new Error('wake admitted task changed');
    return true;
  };
  const { commitWakeRecipientIntent } = await import('./state');
  if (await commitWakeRecipientIntent(uid, request.conversation_id,
    { messageId: request.source_message_id!, targetId: request.agent_id }, isCurrent)) {
    await (await import('./bus')).notifyConversationRoutingChanged(uid, request.conversation_id);
  }
}
