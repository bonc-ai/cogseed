/** Small durable direct-Runtime wait. Confirmation values live only on the
 * projected source message; this record survives task -> event -> UI gaps. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateRuntimeFormInputs, type AgentInput } from '../agents';
import { computeFormId } from '../group_chat/router';
import type { CogSeedTaskRecord } from './types';

export interface DirectNativeFormOwner { taskId: string; executionId: string; requestId: string }
export interface DirectNativeFormWait extends DirectNativeFormOwner {
  ownerId: string; conversationId: string; agentId: string;
  runId: string; sourceMessageId: string; turnId: string; messageId: string;
  formId: string; fields: AgentInput[]; cleanText: string;
  closedByRequestId?: string;
}
export function directNativeFormIdentity(task: Pick<CogSeedTaskRecord, 'taskId' | 'executionId' | 'requestId' | 'lastResumeRequestId'>) {
  const requestId = task.lastResumeRequestId || task.requestId;
  const hash = createHash('sha256').update(JSON.stringify([task.taskId, task.executionId, requestId])).digest('hex').slice(0, 32);
  return { requestId, messageId: `native-form-${hash}`, turnId: `${task.executionId}${task.lastResumeRequestId ? '-'+task.lastResumeRequestId : ''}` };
}
export function validateDirectNativeFormWait(task: CogSeedTaskRecord, value: unknown): DirectNativeFormWait {
  const w = value as DirectNativeFormWait;
  const id = directNativeFormIdentity({ ...task, lastResumeRequestId: w?.requestId === task.requestId ? undefined : w?.requestId });
  if (!w || typeof w !== 'object' || Array.isArray(w)
    || Object.keys(w).some(k => !['taskId','executionId','requestId','ownerId','conversationId','agentId','runId','sourceMessageId','turnId','messageId','formId','fields','cleanText','closedByRequestId'].includes(k))
    || task.executionKind !== 'cogseed-native' || !task.executionId || !task.agentId || !task.conversationId || !task.groupChatRunId || !task.groupChatSourceMessageId
    || w.taskId !== task.taskId || w.ownerId !== task.ownerId || w.executionId !== task.executionId
    || w.conversationId !== task.conversationId || w.agentId !== task.agentId || w.runId !== task.groupChatRunId || w.sourceMessageId !== task.groupChatSourceMessageId
    || typeof w.requestId!=='string' || !w.requestId.startsWith('req-') || ![task.requestId, task.lastResumeRequestId, ...(task.resumeRequestIds || [])].includes(w.requestId)
    || w.turnId !== id.turnId || w.messageId !== id.messageId
    || typeof w.cleanText !== 'string' || w.cleanText.length > 16_000
    || !Array.isArray(w.fields) || !w.fields.length || w.fields.length > 32 || !isDeepStrictEqual(validateRuntimeFormInputs(w.fields), w.fields)
    || w.formId !== computeFormId(w.conversationId, w.messageId, w.agentId, w.fields)
    || w.closedByRequestId !== undefined && (typeof w.closedByRequestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(w.closedByRequestId))
    || Buffer.byteLength(JSON.stringify(w)) > 65_536) throw new Error('malformed direct native form wait');
  return w;
}
export function makeDirectNativeFormWait(task: CogSeedTaskRecord, fields: AgentInput[], cleanText: string): DirectNativeFormWait {
  const id = directNativeFormIdentity(task);
  return validateDirectNativeFormWait(task, { ...id, taskId: task.taskId, executionId: task.executionId!, ownerId: task.ownerId,
    conversationId: task.conversationId!, agentId: task.agentId!, runId: task.groupChatRunId!, sourceMessageId: task.groupChatSourceMessageId!,
    formId: computeFormId(task.conversationId!, id.messageId, task.agentId!, fields), fields, cleanText });
}
