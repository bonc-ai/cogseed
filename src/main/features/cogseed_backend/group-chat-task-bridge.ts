// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

import { isAttemptTerminal } from './task-status';
import { taskStatusFromTurn } from '../group_chat/turn-terminal';
import { createLogger } from '../../logger';
import { createHash } from 'node:crypto';
import { nowIso, safeId } from '../../storage';
import { maskId } from '../../util/log-redact';
import { appendCogSeedTaskEvent } from './event-store';
import { transitionCogSeedTask } from './lifecycle';
import {
  createCogSeedTask,
  listCogSeedTasks,
  readCogSeedTask,
  setCogSeedSessionDisplayName,
  updateCogSeedTask,
  updateCogSeedTaskWithEvent,
  ensureCogSeedTaskLifecycleArtifact,
  type CreateCogSeedTaskInput,
} from './task-store';
import type { CogSeedTaskEventType, CogSeedTaskRecord } from './types';
import type { WorkflowRun } from '../collaboration_control/types';

const log = createLogger('cogseed-backend:group-chat-bridge');

/** Exact observed wait selected by a host-authorized form continuation. */
export interface GroupChatFormTaskOwner {
  taskId: string;
  rootTaskId: string;
  formMessageId: string;
  formTurnId: string;
}

export interface GroupChatRunStartInput {
  userId: string;
  conversationId: string;
  runId: string;
  sourceMessageId: string;
  /** Host-validated personal collaboration retry/form continuation. */
  resumeWaiting?: boolean;
  continuationId?: string;
  exactTaskId?: string;
  isCurrent?: () => boolean;
  /** Legacy caller field. Deliberately ignored so conversation text is never
   * copied into the CogSeed task store. */
  displayTitle?: string;
}

export interface GroupChatTurnStartInput {
  userId: string;
  conversationId: string;
  runId: string;
  turnId: string;
  sourceMessageId: string;
  parentTaskId: string;
  actorId: string;
  actorName?: string;
  actorKind: 'commander' | 'agent' | 'worker';
  workflowStepId?: string;
  resumeWaiting?: boolean;
  formTaskOwner?: GroupChatFormTaskOwner;
  isCurrent?: () => boolean;
}

export interface GroupChatTaskFinishInput {
  userId: string;
  taskId: string;
  status: 'completed' | 'failed' | 'cancelled' | 'waiting_input';
  messageId?: string;
  errorCode?: string;
  process?: unknown;
}

export interface GroupChatTaskBridge {
  startRun(input: GroupChatRunStartInput): Promise<CogSeedTaskRecord | null>;
  startTurn(input: GroupChatTurnStartInput): Promise<CogSeedTaskRecord | null>;
  finishTask(input: GroupChatTaskFinishInput): Promise<CogSeedTaskRecord | null>;
}

export interface GroupChatTaskBridgeDeps {
  createTask?: typeof createCogSeedTask;
  readTask?: typeof readCogSeedTask;
  updateTask?: typeof updateCogSeedTask;
  transitionTask?: typeof transitionCogSeedTask;
  appendEvent?: typeof appendCogSeedTaskEvent;
  setSessionDisplayName?: typeof setCogSeedSessionDisplayName;
  readActiveGroupChatWorkflow?: (userId: string, conversationId: string) => Promise<WorkflowRun | null>;
}

function safeCorrelationId(value: unknown): string | undefined {
  const id = String(typeof value === 'string' ? value : '').trim();
  return id && safeId(id) ? id : undefined;
}

function safeToolName(value: unknown): string | undefined {
  const name = String(typeof value === 'string' ? value : '').trim().slice(0, 120);
  return name && /^[A-Za-z0-9_.:-]+$/.test(name) ? name : undefined;
}

function safeErrorCode(value: unknown): string | undefined {
  const code = String(typeof value === 'string' ? value : '').trim().slice(0, 120);
  return code && /^[A-Za-z0-9_.:-]+$/.test(code) ? code : undefined;
}

/** N-09：任务生命周期事件一直带 cid/run 引用，但投影出来的 tool.* 事件此前不带，
 *  于是「哪个会话/哪次运行的这一步工具」只能靠时间戳猜。引用只取任务记录里已有
 *  的标识，缺席不发明（absence stays semantic）。 */
function taskEventRefs(task: CogSeedTaskRecord): { conversationId?: string; agentId?: string; runId?: string } {
  return {
    ...(task.conversationId ? { conversationId: task.conversationId } : {}),
    ...(task.agentId ? { agentId: task.agentId } : {}),
    ...(task.groupChatRunId ? { runId: task.groupChatRunId } : {}),
  };
}

type SafeToolEvent = {
  type: Extract<CogSeedTaskEventType, 'tool.started' | 'tool.finished'>;
  payload: { toolName: string; isError?: boolean; errorCode?: string };
};

export function safeToolEventsFromGroupChatProcess(process: unknown): SafeToolEvent[] {
  if (!Array.isArray(process)) return [];
  const result: SafeToolEvent[] = [];
  const seen = new Set<string>();
  for (const raw of process.slice(0, 300)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const event = (raw as { event?: unknown }).event;
    if (!event || typeof event !== 'object' || Array.isArray(event)) continue;
    const stream = String((event as { stream?: unknown }).stream || '');
    const dataValue = (event as { data?: unknown }).data;
    const data = dataValue && typeof dataValue === 'object' && !Array.isArray(dataValue)
      ? dataValue as Record<string, unknown>
      : {};
    const isCliTool = stream === 'cli' && String(data.type || '').toLowerCase() === 'tool-event';
    if (stream !== 'tool' && !isCliTool) continue;
    const toolName = safeToolName(isCliTool ? data.tool : data.name || data.toolName);
    if (!toolName) continue;
    const phase = String(data.phase || data.status || '').toLowerCase();
    const isError = data.ok === false || data.isError === true || /(?:error|fail)/.test(phase);
    const isStart = /^(?:start|starting|running|request|call|begin|use)$/.test(phase);
    const isFinish = isError || /^(?:end|ended|result|finish|finished|complete|completed|success|done)$/.test(phase);
    if (!isStart && !isFinish) continue;
    const type: SafeToolEvent['type'] = isStart && !isFinish ? 'tool.started' : 'tool.finished';
    const errorCode = isError ? safeErrorCode(data.errorCode || data.error_code || data.code) : undefined;
    const key = `${type}\0${toolName}\0${isError ? '1' : '0'}\0${errorCode || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      type,
      payload: {
        toolName,
        ...(type === 'tool.finished' ? { isError } : {}),
        ...(errorCode ? { errorCode } : {}),
      },
    });
    if (result.length >= 100) break;
  }
  return result;
}

export function createGroupChatTaskBridge(deps: GroupChatTaskBridgeDeps = {}): GroupChatTaskBridge {
  const createTask = deps.createTask ?? createCogSeedTask;
  const readTask = deps.readTask ?? readCogSeedTask;
  const updateTask = deps.updateTask ?? updateCogSeedTask;
  const transitionTask = deps.transitionTask ?? transitionCogSeedTask;
  const appendEvent = deps.appendEvent ?? appendCogSeedTaskEvent;
  const setSessionDisplayName = deps.setSessionDisplayName ?? setCogSeedSessionDisplayName;
  const readActiveGroupChatWorkflow = deps.readActiveGroupChatWorkflow
    ?? (async (userId, conversationId) => (await import('../group_chat/collaboration')).readActiveWorkflowRun(userId, conversationId));

  const advanceToRunning = async (
    userId: string, initial: CogSeedTaskRecord, resumeWaiting = false, isCurrent?: () => boolean,
  ): Promise<CogSeedTaskRecord> => {
    let task = initial;
    if (resumeWaiting && ['waiting_user', 'failed', 'recoverable'].includes(task.status)) {
      task = await transitionTask(userId, task.taskId, 'queued', { source: 'group-chat-continuation' }, isCurrent);
    }
    if (task.status === 'created') task = await transitionTask(userId, task.taskId, 'queued', { source: 'group-chat' }, isCurrent);
    if (task.status === 'queued') task = await transitionTask(userId, task.taskId, 'running', { source: 'group-chat' }, isCurrent);
    return task;
  };

  const createObservedTask = async (
    userId: string,
    input: CreateCogSeedTaskInput,
    actorId?: string,
    resumeWaiting = false,
  ): Promise<CogSeedTaskRecord> => {
    const created = await createTask(userId, input);
    let task = created.task;
    if (actorId && task.agentId !== actorId) {
      task = await updateTask(userId, task.taskId, (current) => ({ ...current, agentId: actorId, updatedAt: nowIso() }));
    }
    return advanceToRunning(userId, task, resumeWaiting);
  };

  return {
    async startRun(input) {
      try {
        const runId = safeCorrelationId(input.runId);
        const sourceMessageId = safeCorrelationId(input.sourceMessageId);
        if (!runId || !sourceMessageId) return null;
        let retryOfTaskId: string | undefined;
        if (input.exactTaskId) {
          const task = await readTask(input.userId, input.exactTaskId);
          if (!input.resumeWaiting || !task || task.ownerId !== input.userId || task.archivedAt || task.parentTaskId
            || task.executionKind !== 'group-chat' || task.conversationId !== input.conversationId || task.groupChatRunId !== runId
            || !['waiting_user', 'queued', 'running'].includes(task.status)
            || input.isCurrent && !input.isCurrent()) return null;
          return advanceToRunning(input.userId, task, true, input.isCurrent);
        }
        if (input.resumeWaiting) {
          const existing = (await listCogSeedTasks(input.userId)).filter(task => task.ownerId === input.userId
            && task.executionKind === 'group-chat' && task.conversationId === input.conversationId
            && task.groupChatRunId === runId && !task.parentTaskId && !task.archivedAt)
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.taskId.localeCompare(a.taskId));
          // Creation timestamps have second precision. A cancelled ancestor
          // must never outrank its own retry just because its random id sorts
          // later. Resume the leaf of the durable retry chain.
          const superseded = new Set(existing.map(task => task.retryOfTaskId).filter(Boolean));
          const latest = existing.find(task => !superseded.has(task.taskId));
          if (existing.length && !latest) return null;
          if (latest) {
            if (latest.status !== 'cancelled' || !safeCorrelationId(input.continuationId)) return advanceToRunning(input.userId, latest, true);
            // Cancellation remains immutable. An explicit retry is a linked,
            // durably keyed attempt, not an implicit revival of that task.
            retryOfTaskId = latest.taskId;
          }
        }
        const title = 'Conversation task';
        const attemptKey = retryOfTaskId ? createHash('sha256').update(JSON.stringify([input.conversationId, runId, input.continuationId])).digest('hex').slice(0, 24) : null;
        const task = await createObservedTask(input.userId, {
          requestId: attemptKey ? `req-groupchat-retry-${attemptKey}` : `req-groupchat-run-${runId}`,
          task: title,
          sessionId: `gconv-${input.conversationId}`,
          conversationId: input.conversationId,
          executionKind: 'group-chat',
          groupChatRunId: runId,
          groupChatSourceMessageId: sourceMessageId,
          ...(retryOfTaskId ? { retryOfTaskId } : {}),
        }, undefined, input.resumeWaiting);
        await setSessionDisplayName(input.userId, task.sessionId, title);
        return task;
      } catch {
        log.warn('Group Chat run projection failed', { run_id: maskId(input.runId) });
        return null;
      }
    },

    async startTurn(input) {
      try {
        const runId = safeCorrelationId(input.runId);
        const turnId = safeCorrelationId(input.turnId);
        const sourceMessageId = safeCorrelationId(input.sourceMessageId);
        const actorId = safeCorrelationId(input.actorId);
        if (!runId || !turnId || !sourceMessageId || !actorId) return null;
        if (input.formTaskOwner && (!input.resumeWaiting || input.actorKind !== 'agent')) return null;
        if (input.resumeWaiting && input.actorKind === 'agent') {
          const exact = input.formTaskOwner;
          const candidates = exact ? [await readTask(input.userId, exact.taskId)] : await listCogSeedTasks(input.userId);
          const waiting = candidates.filter((task): task is CogSeedTaskRecord => !!task && task.ownerId === input.userId
            && task.executionKind === 'group-chat' && task.conversationId === input.conversationId
            && task.groupChatRunId === runId && task.parentTaskId === input.parentTaskId
            && task.agentId === actorId && task.groupChatActorKind === 'agent' && (task.status === 'waiting_user'
              || task.status === 'recoverable' && task.errorCode === 'worker_restart') && !task.archivedAt);
          if (waiting.length !== 1) return null;
          const original = waiting[0];
          if (exact && (original.parentTaskId !== exact.rootTaskId || original.groupChatMessageId !== exact.formMessageId
            || original.groupChatTurnId !== exact.formTurnId || original.status !== 'waiting_user')) return null;
          const run = await (await import('../group_chat/run_store')).readRun(input.userId, input.conversationId, runId);
          const parent = await readTask(input.userId, input.parentTaskId);
          if (!run || run.cid !== input.conversationId || run.run_id !== runId || run.status !== 'running'
            || !parent || parent.ownerId !== input.userId || parent.archivedAt || parent.parentTaskId
            || parent.executionKind !== 'group-chat' || parent.conversationId !== input.conversationId
            || parent.groupChatRunId !== runId || parent.status !== 'running') return null;
          // The coordinating root consumes this newly confirmed user source.
          // Delegated native-form work instead retains its original immutable
          // execution owner and proves its new source via the form admission.
          const advanceSource = run?.input_snapshot.personal_bot_root === true
            && run.input_snapshot.personal_bot_owner_id === actorId;
          if (input.isCurrent && !input.isCurrent()) return null;
          const resumed = await advanceToRunning(input.userId, original, true, input.isCurrent);
          return updateTask(input.userId, resumed.taskId, current => {
            if (current.ownerId !== input.userId || current.archivedAt || current.status !== 'running'
              || current.executionKind !== 'group-chat' || current.groupChatActorKind !== 'agent'
              || current.conversationId !== input.conversationId || current.groupChatRunId !== runId
              || current.parentTaskId !== input.parentTaskId || current.agentId !== actorId
              || current.groupChatTurnId !== original.groupChatTurnId
              || current.groupChatSourceMessageId !== original.groupChatSourceMessageId
              || current.requestId !== original.requestId || current.requestFingerprint !== original.requestFingerprint)
              throw new Error('Group Chat continuation owner changed');
            // Advance the current execution tuple together. The immutable
            // request/claim still describes the original task creation.
            return { ...current, groupChatTurnId: turnId,
              ...(advanceSource ? { groupChatSourceMessageId: sourceMessageId } : {}), updatedAt: nowIso() };
          }, input.isCurrent);
        }
        const actorLabel = input.actorKind === 'commander'
          ? 'Commander'
          : input.actorKind === 'worker'
            ? 'Worker'
            : 'Agent';
        const workflowStepId = safeCorrelationId(input.workflowStepId);
        const workflowRun = workflowStepId
          ? await readActiveGroupChatWorkflow(input.userId, input.conversationId)
          : null;
        const linkedWorkflow = workflowRun?.steps.some((step) => step.id === workflowStepId)
          ? workflowRun
          : null;
        return createObservedTask(input.userId, {
          requestId: `req-groupchat-turn-${turnId}`,
          task: `${actorLabel} turn`,
          sessionId: `gconv-${input.conversationId}`,
          conversationId: input.conversationId,
          executionKind: 'group-chat',
          groupChatRunId: runId,
          groupChatTurnId: turnId,
          groupChatSourceMessageId: sourceMessageId,
          groupChatActorKind: input.actorKind,
          parentTaskId: input.parentTaskId,
          coordinationDepth: 1,
          ...(linkedWorkflow ? { groupChatWorkflowRunId: linkedWorkflow.id, groupChatWorkflowStepId: workflowStepId } : {}),
        }, input.actorKind === 'commander' ? undefined : actorId);
      } catch {
        log.warn('Group Chat turn projection failed', { turn_id: maskId(input.turnId) });
        return null;
      }
    },

    async finishTask(input) {
      try {
        let task = await readTask(input.userId, input.taskId);
        if (!task || isAttemptTerminal(task.status)) return task;
        let messageId = safeCorrelationId(input.messageId);
        // Root task terminal publication can race the host's direct message
        // binding. The actor child is the exact owner of that reply, so use it
        // only when there is one unambiguous child for this run. This keeps the
        // parent and child projection tied to the same durable message.
        if (!messageId && !task.parentTaskId && task.groupChatRunId) {
          // Legacy direct delivery has its own root-file fence. Do not copy a
          // child reply id into that root while the direct callback is still
          // proving the original snapshot. The callback accepts the root's
          // status transition, while the child task already owns the reply
          // id. Other group-chat runs retain the race-proof fallback.
          const run = task.conversationId
            ? await (await import('../group_chat/run_store')).readRun(input.userId, task.conversationId, task.groupChatRunId)
            : null;
          if (!run?.input_snapshot?.direct_delivery) {
            const children = (await listCogSeedTasks(input.userId)).filter(candidate => (
              candidate.parentTaskId === task!.taskId
              && candidate.groupChatRunId === task!.groupChatRunId
              && !candidate.archivedAt && !!candidate.groupChatMessageId
            ));
            if (children.length === 1) messageId = children[0].groupChatMessageId;
          }
        }
        const errorCode = safeErrorCode(input.errorCode);
        if (messageId || errorCode) {
          task = await updateTask(input.userId, input.taskId, (current) => isAttemptTerminal(current.status) ? current : ({
            ...current,
            ...(messageId ? { groupChatMessageId: messageId } : {}),
            ...(errorCode ? { errorCode } : {}),
            updatedAt: nowIso(),
          }));
        }
        if (isAttemptTerminal(task.status)) return task;
        for (const event of safeToolEventsFromGroupChatProcess(input.process)) {
          await appendEvent(input.userId, task.taskId, task.sessionId, event.type, event.payload, taskEventRefs(task));
        }
        const nextStatus = taskStatusFromTurn(input.status);
        if (task.status === nextStatus) return task;
        return transitionTask(input.userId, task.taskId, nextStatus, {
          source: 'group-chat',
          ...(errorCode ? { errorCode } : {}),
        });
      } catch {
        log.warn('Group Chat terminal projection failed', { task_id: maskId(input.taskId) });
        return null;
      }
    },
  };
}

export { recordGroupChatReview } from './task-review';

export const groupChatTaskBridge = createGroupChatTaskBridge();

/** Exact original terminal projection under the canonical task-file lock.
 * Unlike the ordinary compatibility finishTask, no swallowed/null/old terminal
 * can be returned as authority. The caller owns the original workflow lock. */
export async function finishOriginalGroupChatTask(uid:string,owner:import('../group_chat/execution-receipts').ExecutionOwner,
  messageId:string,status:'completed'|'failed',authorize:()=>Promise<void>):Promise<CogSeedTaskRecord> {
  const task=await updateCogSeedTaskWithEvent(uid,owner.observedTaskId,async current=>{
    await authorize();
    if(current.ownerId!==uid || current.archivedAt || current.executionKind!=='group-chat'
      || current.conversationId!==owner.cid || current.parentTaskId!==owner.rootTaskId || current.agentId!==owner.actorId
      || current.groupChatRunId!==owner.runId || current.groupChatTurnId!==owner.turnId
      || current.groupChatSourceMessageId!==owner.sourceMessageId || current.groupChatWorkflowRunId!==owner.workflowRunId
      || current.groupChatWorkflowStepId!==owner.workflowStepId
      || !['running',status].includes(current.status) || current.groupChatMessageId && current.groupChatMessageId!==messageId) throw new Error('original task binding/status conflict');
    if(current.status===status && current.groupChatMessageId===messageId)return current;
    return {...current,status,groupChatMessageId:messageId,updatedAt:nowIso(),terminalAt:nowIso(),...(status==='failed'?{errorCode:'p3394_gateway_error'}:{})};
  },{type:status==='completed'?'task.completed':'task.failed',payload:{source:'group-chat'}},authorize);
  await authorize();await ensureCogSeedTaskLifecycleArtifact(uid,task.taskId,{source:'group-chat'},authorize);return task;
}

/** A NEW confirmed-form turn may complete the SAME observed task. This seam
 * requires its separately proved admission; generic original-turn proof stays
 * unchanged. The caller holds the original workflow lock. */
export async function finishNativeFormGroupChatTask(uid:string,owner:import('../group_chat/execution-receipts').ExecutionOwner,
  admission:NonNullable<import('../group_chat/execution-receipts').NativeFormContinuation['admission']>,
  messageId:string,status:'completed'|'failed',authorize:()=>Promise<()=>void>):Promise<CogSeedTaskRecord>{
  let fence=await authorize();
  const current=()=>{fence();return true;};
  const check=async()=>{fence=await authorize();fence();};
  const task=await updateCogSeedTaskWithEvent(uid,owner.observedTaskId,async task=>{
    await check();
    if(task.ownerId!==uid || task.archivedAt || task.executionKind!=='group-chat' || task.conversationId!==owner.cid
      || task.parentTaskId!==owner.rootTaskId || task.agentId!==owner.actorId || task.groupChatRunId!==owner.runId
      || task.groupChatTurnId!==admission.turnId || task.groupChatSourceMessageId!==owner.sourceMessageId
      || task.groupChatWorkflowRunId!==owner.workflowRunId || task.groupChatWorkflowStepId!==owner.workflowStepId
      || !(['running',status].includes(task.status) || task.status==='recoverable'&&task.errorCode==='worker_restart') || task.status===status&&task.groupChatMessageId!==messageId)throw new Error('native form task admission conflict');
    if(task.status===status)return task;
    const next={...task,status,groupChatMessageId:messageId,updatedAt:nowIso(),terminalAt:nowIso()};
    if(next.errorCode==='worker_restart')delete next.errorCode;return next;
  },{type:status==='completed'?'task.completed':'task.failed',payload:{source:'group-chat',formRequestId:admission.requestId}},check,current);
  await check();
  // A retained terminal JSON may precede an uncertain event append. Even a
  // no-op replay must repair/read back the exact owning lifecycle artifact
  // before it can authorize the receipt/accounting or parent continuation.
  await ensureCogSeedTaskLifecycleArtifact(uid,task.taskId,{source:'group-chat',formRequestId:admission.requestId},check);
  await check();return task;
}
