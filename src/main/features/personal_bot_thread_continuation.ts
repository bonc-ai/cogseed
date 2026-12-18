/** The personal thread resolves the original executor. Confirmations and
 * admissions are committed by their existing Task, Run and message owners. */
import { readFileSync } from 'node:fs';
import { safeId } from '../storage';
import { conversationLayout } from '../util/project-layout';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { assertAssistantLifecycleAvailable } from './assistant_lifecycle/admission';
import { assistantLifecycleGateFile } from './assistant_lifecycle/store';
import { capturePersonalBotConversationScopeProof, getMessagesPage, readConversationSourceSync } from './chats';
import { resolvePersonalBotAgent, validatePersonalBotSpace } from './personal_bot';
import { findCogSeedTaskEvent } from './cogseed_backend/event-store';
import { assertCogSeedTaskId, cogseedTaskFile } from './cogseed_backend/paths';
import { canonicalCogSeedRequestJson, cogSeedRequestFingerprint } from './cogseed_backend/request-fingerprint';
import { readCogSeedSession } from './cogseed_backend/session-store';
import { readCogSeedTask } from './cogseed_backend/task-store';
import type { CogSeedTaskRecord } from './cogseed_backend/types';
import { isOriginalFormWaiting, sameFormValues } from './group_chat/form-continuation';
import { readRun, runFileOf, type RunRecord } from './group_chat/run_store';
import type { GroupMessage } from './group_chat/visibility';

export interface PersonalBotThreadContinuationInput {
  requestId: string;
  taskId: string;
  runId?: string;
  /** Optional assertions supplied by the card, never current page selection. */
  cid?: string;
  assistantId?: string;
  spaceId?: string | null;
  projectId?: string | null;
  content?: string;
  confirmation?: { messageId: string; formId: string; values: Record<string, unknown> };
}

type ContinuationAction = 'native-resume' | 'direct-native-form' | 'group-form';
type ContinuationReason = 'invalid_request' | 'source_unavailable' | 'scope_conflict'
  | 'task_not_resumable' | 'confirmation_required' | 'confirmation_unavailable'
  | 'request_conflict' | 'receipt_unavailable';

interface OriginalScope {
  cid: string;
  assistantId: string;
  spaceId: string | null;
  projectId: string | null;
  runId?: string;
}

export type PersonalBotThreadContinuationResult = (
  | ({ action: ContinuationAction; accepted: true; replayed: boolean } & OriginalScope)
  | { action: 'unavailable'; reason: ContinuationReason }
) & { requestId: string; taskId: string };

interface OriginalOwner {
  scope: OriginalScope;
  task: CogSeedTaskRecord;
  run: RunRecord | null;
  assertCurrent(): CogSeedTaskRecord;
}

class ScopeConflict extends Error {}

function taskIdentity(task: CogSeedTaskRecord) {
  return canonicalCogSeedRequestJson([
    task.ownerId, task.taskId, task.requestId, task.sessionId, task.runtimeSessionId, task.executionId,
    task.conversationId, task.agentId, task.spaceId, task.workingDir, task.executionKind, task.groupChatRunId,
    task.executionKind === 'cogseed-native' ? task.groupChatSourceMessageId : undefined, task.parentTaskId,
  ]);
}

function runIdentity(run: RunRecord) {
  return canonicalCogSeedRequestJson([
    run.cid, run.run_id, run.input_snapshot.personal_bot_owner_id, run.input_snapshot.personal_bot_root,
    run.input_snapshot.routine_submission, run.input_snapshot.member_agent_ids,
  ]);
}

async function readOriginalOwner(
  userId: string, input: PersonalBotThreadContinuationInput, account: () => void, readOnly: boolean,
): Promise<OriginalOwner> {
  const task = await readCogSeedTask(userId, input.taskId);
  if (!task?.conversationId || !task.agentId || task.ownerId !== userId || task.archivedAt
    || !['cogseed-native', 'group-chat'].includes(task.executionKind || '')) {
    throw new Error('original task unavailable');
  }

  const cid = task.conversationId;
  const conversation = readConversationSourceSync(userId, cid);
  if (!conversation?.personal_bot_agent_id) throw new Error('original personal conversation unavailable');
  const assistantId = conversation.personal_bot_agent_id;
  const spaceId = conversation.space_id || null;
  const projectId = conversation.project_id || null;
  const runId = task.groupChatRunId;
  if (input.cid !== undefined && input.cid !== cid
    || input.assistantId !== undefined && input.assistantId !== assistantId
    || input.spaceId !== undefined && input.spaceId !== spaceId
    || input.projectId !== undefined && input.projectId !== projectId
    || input.runId !== undefined && input.runId !== runId) {
    throw new ScopeConflict();
  }
  if (task.spaceId !== undefined && task.spaceId !== spaceId
    || task.executionKind === 'cogseed-native' && task.agentId !== assistantId) {
    throw new Error('original task scope changed');
  }

  const proof = capturePersonalBotConversationScopeProof(userId, cid, assistantId, conversation);
  const layout = conversationLayout(userId, cid, projectId);
  if (layout.projectId !== projectId) throw new Error('original project unavailable');
  const gate = assistantLifecycleGateFile(userId, assistantId);
  proof.file(gate);
  await assertAssistantLifecycleAvailable(userId, assistantId);
  await resolvePersonalBotAgent(userId, assistantId, { submit: !readOnly, proof });
  await validatePersonalBotSpace(userId, spaceId, assistantId, proof, readOnly ? 'read' : 'execute');

  const run = runId ? await readRun(userId, cid, runId, projectId) : null;
  const frozen = run?.input_snapshot;
  if (runId && !run || frozen?.personal_bot_owner_id && frozen.personal_bot_owner_id !== assistantId
    || frozen?.routine_submission && (frozen.routine_submission.agentId !== assistantId
      || (frozen.routine_submission.spaceId ?? null) !== spaceId || (frozen.routine_submission.projectId ?? null) !== projectId)
    || task.executionKind === 'group-chat' && (!frozen || !frozen.member_agent_ids.includes(task.agentId))) {
    throw new Error('original run scope unavailable');
  }
  const root = task.executionKind === 'group-chat' && task.parentTaskId ? await readCogSeedTask(userId, task.parentTaskId) : null;
  if (task.executionKind === 'group-chat' && (!root || root.parentTaskId || root.ownerId !== userId
    || root.conversationId !== cid || root.groupChatRunId !== runId || root.archivedAt || root.executionKind !== 'group-chat')) {
    throw new Error('original group form root unavailable');
  }
  const session = await readCogSeedSession(userId, task.sessionId);
  if (!session || session.ownerId !== userId || session.conversationId !== cid
    || session.runtimeSessionId !== task.runtimeSessionId
    || (task.executionKind === 'group-chat' ? session.sessionKind !== 'commander' : session.agentId !== task.agentId)) {
    throw new Error('original task session unavailable');
  }

  const taskFile = cogseedTaskFile(userId, task.taskId);
  const originalTaskIdentity = taskIdentity(task);
  const rootFile = root ? cogseedTaskFile(userId, root.taskId) : undefined;
  const originalRootIdentity = root ? taskIdentity(root) : undefined;
  const runFile = runId ? runFileOf(userId, cid, runId, projectId) : undefined;
  const originalRunIdentity = run ? runIdentity(run) : undefined;
  const assertCurrent = () => {
    account();
    proof.assertCurrent();
    const current = JSON.parse(readFileSync(taskFile, 'utf8')) as CogSeedTaskRecord;
    if (current.archivedAt || current.status === 'cancelled' || taskIdentity(current) !== originalTaskIdentity) {
      throw new Error('original task authority changed');
    }
    if (rootFile) {
      const currentRoot = JSON.parse(readFileSync(rootFile, 'utf8')) as CogSeedTaskRecord;
      if (currentRoot.archivedAt || currentRoot.status === 'cancelled' || taskIdentity(currentRoot) !== originalRootIdentity) {
        throw new Error('original group form root changed');
      }
    }
    if (runFile) {
      const currentRun = JSON.parse(readFileSync(runFile, 'utf8')) as RunRecord;
      if (currentRun.status === 'stopped' || runIdentity(currentRun) !== originalRunIdentity) {
        throw new Error('original run authority changed');
      }
    }
    return current;
  };
  assertCurrent();
  return { scope: { cid, assistantId, spaceId, projectId, ...(runId ? { runId } : {}) }, task, run, assertCurrent };
}

function hasQueuedReceipt(
  userId: string, owner: OriginalOwner, requestId: string, messageId?: string,
) {
  const { task, scope } = owner;
  return findCogSeedTaskEvent(userId, task.taskId, event => event.type === 'task.queued'
    && event.sessionId === task.sessionId && event.conversationId === scope.cid
    && event.agentId === task.agentId && event.runId === scope.runId
    && event.payload.continuationRequestId === requestId && event.payload.nativeFormMessageId === messageId, { readOnly: true });
}

async function continueNative(
  userId: string, input: PersonalBotThreadContinuationInput, owner: OriginalOwner, readOnly: boolean,
): Promise<{ replayed: boolean } | ContinuationReason> {
  const { task, scope, assertCurrent } = owner;
  if (task.executionKind !== 'cogseed-native') return 'confirmation_required';
  const continuation = input.content?.trim();
  if (!continuation || continuation.length > 20_000) return 'confirmation_required';
  const requestId = 'req-personal-continue-' + cogSeedRequestFingerprint('resume', { requestId: input.requestId }).slice(0, 32);
  const fingerprint = cogSeedRequestFingerprint('resume', { taskId: task.taskId, groupChatRunId: scope.runId, continuation });
  const current = assertCurrent();
  if (current.lastResumeRequestId === requestId) {
    if (current.lastResumeRequestFingerprint !== fingerprint) return 'request_conflict';
    const receipt = await hasQueuedReceipt(userId, owner, requestId);
    assertCurrent();
    return receipt ? { replayed: true } : 'receipt_unavailable';
  }
  if (readOnly || current.resumeRequestIds?.includes(requestId)) return 'receipt_unavailable';
  if (current.nativeFormWait && !current.nativeFormWait.closedByRequestId) return 'confirmation_required';
  if (current.status !== 'waiting_user' && current.status !== 'recoverable') return 'task_not_resumable';

  const isCurrent = () => {
    const pending = assertCurrent();
    const reserved = pending.lastResumeRequestId === requestId && pending.lastResumeRequestFingerprint === fingerprint;
    const accepted = reserved && (pending.status === 'queued' || pending.status === 'running');
    if (pending.status !== current.status && !accepted
      || pending.nativeFormWait && !pending.nativeFormWait.closedByRequestId
      || pending.lastResumeRequestId !== current.lastResumeRequestId && !reserved) {
      throw new Error('original task wait changed');
    }
    return true;
  };
  const { cogseedRuntimeController } = await import('./cogseed_backend/runtime-controller');
  let accepted = false;
  try {
    await cogseedRuntimeController.resumeCogSeedTask(userId, task.taskId, {
      requestId, continuation, groupChatRunId: scope.runId, isCurrent, deferRetainedResultDelivery: true,
      onAccepted: () => { accepted = true; },
    });
  } catch {
    // A lost acknowledgement can only be answered by the original event.
  }
  const latest = assertCurrent();
  if (latest.lastResumeRequestId === requestId && latest.lastResumeRequestFingerprint !== fingerprint) return 'request_conflict';
  const receipt = await hasQueuedReceipt(userId, owner, requestId);
  assertCurrent();
  return receipt ? { replayed: !accepted } : 'receipt_unavailable';
}

async function continueForm(
  userId: string, confirmation: NonNullable<PersonalBotThreadContinuationInput['confirmation']>, owner: OriginalOwner, readOnly: boolean,
): Promise<{ action: ContinuationAction; replayed: boolean } | ContinuationReason> {
  const { task, scope, run, assertCurrent } = owner;
  if (!run || !scope.runId || !safeId(confirmation.messageId) || !safeId(confirmation.formId)
    || !confirmation.values || typeof confirmation.values !== 'object' || Array.isArray(confirmation.values)
    || Buffer.byteLength(JSON.stringify(confirmation.values)) > 65_536) return 'confirmation_unavailable';
  const readMessages = async () => (await getMessagesPage(userId, scope.cid, 100_000, undefined, scope.projectId, {
    strict: true, includeDeleted: true,
  })).history;
  const readSource = (messages: GroupMessage[]) => {
    const matching = messages.filter(message => message.id === confirmation.messageId);
    const message = matching[0];
    return matching.length === 1 && !message.deleted_at && !message.dispatch && message.from === message.form?.agent_id ? message : null;
  };
  const source = readSource(await readMessages());
  const form = source?.form;
  if (!source || !form || source.run_id !== scope.runId || form.form_id !== confirmation.formId
    || source.from !== task.agentId || !source.turn_end) return 'confirmation_unavailable';

  const direct = task.executionKind === 'cogseed-native';
  const ownsObservedWait = task.groupChatMessageId === source.id && task.groupChatTurnId === source.turn_id;
  if (direct ? source.native_form_owner?.taskId !== task.taskId || source.native_form_owner?.executionId !== task.executionId
    : !!source.native_form_owner || !source.turn_id || !task.parentTaskId || !ownsObservedWait && !form.submitted) {
    return 'confirmation_unavailable';
  }
  const action = direct ? 'direct-native-form' : 'group-form';
  const group = await import('./group_chat');
  const attachments = Array.from(new Set(form.fields.filter(field => field.type === 'file').flatMap(field => {
    const value = confirmation.values[field.id];
    return Array.isArray(value) ? value.filter(item => typeof item === 'string' && item)
      : typeof value === 'string' && value ? [value] : [];
  })));
  const receipt = async (confirmed: GroupMessage) => {
    const submission = confirmed.form!;
    if (!submission.submitted || !submission.submit_request_id || !submission.submission_text) return null;
    if (!sameFormValues(submission.values, confirmation.values)) return 'request_conflict';
    const claim = await group._readSubmitClaimStrict(userId, scope.cid, submission.submit_request_id);
    if (!claim) return null;
    if (claim.state !== 'accepted' || claim.run_id !== scope.runId
      || claim.payload_hash !== group.submitPayloadFingerprint({ cid: scope.cid, text: submission.submission_text, recipient_agent_id: confirmed.from, attachments })) {
      return 'receipt_unavailable';
    }
    const history = await readMessages();
    const currentSource = readSource(history);
    if (!sameFormValues(currentSource, confirmed)) return 'receipt_unavailable';
    const answers = history.filter(message => message.id === claim.message_id);
    const answer = answers[0];
    if (answers.length !== 1 || answer.deleted_at || answer.from !== 'user' || answer.run_id !== scope.runId
      || answer.text !== submission.submission_text || answer.action_request_id !== claim.request_id
      || answer.to.length !== 1 || answer.to[0] !== confirmed.from) return 'receipt_unavailable';
    if (direct && !await hasQueuedReceipt(userId, owner, 'req-followup-' + answer.id, confirmed.id)) return 'receipt_unavailable';
    const observed = assertCurrent();
    if (!direct && (!ownsObservedWait || readOnly)) {
      const turnId = claim.dispatch_turn_ids[confirmed.from];
      if (!turnId || observed.groupChatTurnId !== turnId
        || run.input_snapshot.personal_bot_root && observed.groupChatSourceMessageId !== answer.id) return 'receipt_unavailable';
      const receipt = await findCogSeedTaskEvent(userId, task.taskId, event => event.type === 'task.queued'
        && event.sessionId === task.sessionId && event.conversationId === scope.cid && event.runId === scope.runId
        && event.agentId === task.agentId && event.payload.source === 'group-chat-continuation', { readOnly: true });
      if (!receipt) return 'receipt_unavailable';
      assertCurrent();
    }
    return 'accepted';
  };

  const previous = await receipt(source);
  if (previous) {
    if (previous === 'accepted') return { action, replayed: true };
    return previous;
  }
  if (readOnly) return 'receipt_unavailable';
  if ((!direct && !ownsObservedWait) || assertCurrent().status !== 'waiting_user' || !await isOriginalFormWaiting(userId, scope.cid, source)) {
    return 'confirmation_unavailable';
  }
  const isCurrent = () => { assertCurrent(); return true; };
  const confirmCurrent = () => {
    const pending = assertCurrent();
    if (pending.status !== 'waiting_user' || !direct
      && (pending.groupChatMessageId !== source.id || pending.groupChatTurnId !== source.turn_id)) {
      throw new Error('original form wait changed');
    }
    return true;
  };
  const confirmed = await group.markFormSubmittedAndDispatch({
    userId, cid: scope.cid, msgId: source.id, formId: form.form_id, values: confirmation.values, isCurrent: confirmCurrent,
  });
  const submission = confirmed.submission;
  if (!confirmed.ok || !submission?.submit_request_id || submission.agent_id !== source.from) return 'confirmation_unavailable';

  const original = readSource(await readMessages());
  if (!original?.form?.submitted || original.form.submission_text !== submission.text
    || original.form.submit_request_id !== submission.submit_request_id || !sameFormValues(original.form.values, confirmation.values)) {
    return 'confirmation_unavailable';
  }
  const beforeSend = await receipt(original);
  if (beforeSend) {
    if (beforeSend === 'accepted') return { action, replayed: true };
    return beforeSend;
  }
  isCurrent();
  const result = await group.send({
    userId, cid: scope.cid, text: submission.text, recipient_agent_id: submission.agent_id,
    submit_request_id: submission.submit_request_id, attachments, isCurrent, personalThreadContinuation: true,
    ...(direct ? {} : { groupFormTaskOwner: {
      taskId: task.taskId, rootTaskId: task.parentTaskId!, formMessageId: source.id, formTurnId: source.turn_id!,
    } }),
  });
  const afterSend = await receipt(original);
  return afterSend === 'accepted' ? { action, replayed: !result.ok } : 'receipt_unavailable';
}

async function resolvePersonalBotThreadContinuation(
  userId: string, input: PersonalBotThreadContinuationInput, readOnly: boolean,
): Promise<PersonalBotThreadContinuationResult> {
  const identity = { requestId: input?.requestId, taskId: input?.taskId };
  const unavailable = (reason: ContinuationReason) => ({ ...identity, action: 'unavailable' as const, reason });
  if (!safeId(identity.requestId) || identity.requestId.length > 64 || !safeId(identity.taskId)
    || identity.taskId.length > 120 || input.content !== undefined && typeof input.content !== 'string'
    || input.confirmation !== undefined && (!input.confirmation || input.content !== undefined)) return unavailable('invalid_request');
  try {
    assertCogSeedTaskId(identity.taskId);
    const account = captureSessionAccountGuard(userId);
    const owner = await readOriginalOwner(userId, input, account, readOnly);
    if (input.confirmation) {
      const result = await continueForm(userId, input.confirmation, owner, readOnly);
      return typeof result === 'string' ? unavailable(result) : { ...identity, ...owner.scope, ...result, accepted: true };
    }
    const result = await continueNative(userId, input, owner, readOnly);
    return typeof result === 'string' ? unavailable(result) : { ...identity, ...owner.scope, ...result, action: 'native-resume', accepted: true };
  } catch (error) {
    return unavailable(error instanceof ScopeConflict ? 'scope_conflict' : 'source_unavailable');
  }
}

export function continuePersonalBotThreadTask(userId: string, input: PersonalBotThreadContinuationInput) {
  return resolvePersonalBotThreadContinuation(userId, input, false);
}

export function readPersonalBotThreadContinuationReceipt(userId: string, input: PersonalBotThreadContinuationInput) {
  return resolvePersonalBotThreadContinuation(userId, input, true);
}
