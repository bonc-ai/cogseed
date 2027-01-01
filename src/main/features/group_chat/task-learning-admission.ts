/** The real submit owner enters this short callback after persisting preparing.
 * No second submit lock, serialized token, public mint or executor lives here. */
import { cognitionMessageSourceId } from '../cognition/source-identity';
import type { CognitionSourceRef } from '../cognition/source-service';
import type { TaskScopeDeny } from '../cognition/task-learning-boundary';
export interface PreparingTaskLearningBinding {
  conversationId: string; submitRequestId: string; payloadHash: string; ownerRunId: string; rootMessageId: string;
}
declare const taskDenyCapability: unique symbol;
export interface TaskDenyRegistrationCapability { readonly [taskDenyCapability]: true }
const tokens = new WeakMap<object, { userId: string; binding: PreparingTaskLearningBinding }>();
async function assertClaim(userId: string, b: PreparingTaskLearningBinding): Promise<void> {
  const { _readSubmitClaimStrict } = await import('./submit-claims');
  const claim = await _readSubmitClaimStrict(userId, b.conversationId, b.submitRequestId);
  if (!claim || claim.state !== 'preparing' || claim.task_learning_deny !== true
    || claim.payload_hash !== b.payloadHash || claim.run_id !== b.ownerRunId || claim.message_id !== b.rootMessageId)
    throw new Error('task_scope_source_unverifiable');
}
export async function withPreparingTaskLearningAdmission<T>(userId: string, binding: PreparingTaskLearningBinding,
  work: (capability: TaskDenyRegistrationCapability) => Promise<T>): Promise<T> {
  const frozen = Object.freeze({ ...binding });
  await assertClaim(userId, frozen);
  const token = Object.freeze({}) as TaskDenyRegistrationCapability;
  tokens.set(token, { userId, binding: frozen });
  try { return await work(token); } finally { tokens.delete(token); }
}
export async function assertTaskDenyRegistrationCapability(userId: string, source: CognitionSourceRef,
  capability: TaskDenyRegistrationCapability): Promise<TaskScopeDeny> {
  const entry = capability && typeof capability === 'object' ? tokens.get(capability) : undefined;
  if (!entry || entry.userId !== userId) throw new Error('task_scope_source_unverifiable');
  const b = entry.binding;
  if (source.taxonomyVersion !== 2 || source.kind !== 'conversation' || source.subtype !== 'message'
    || source.id !== cognitionMessageSourceId(b.conversationId, b.rootMessageId)
    || source.locator?.conversationId !== b.conversationId || source.locator?.messageId !== b.rootMessageId
    || source.locator.attachmentName || source.locator.range) throw new Error('task_scope_source_unverifiable');
  await assertClaim(userId, b);
  if (!tokens.has(capability)) throw new Error('task_scope_source_unverifiable');
  return { version: 1, conversationId: b.conversationId, ownerRunId: b.ownerRunId,
    submitRequestId: b.submitRequestId, rootMessageId: b.rootMessageId };
}
