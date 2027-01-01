import { replyStatusForEvent } from '../group_chat/turn-terminal';
import * as fs from 'node:fs/promises';
import {taskLearningMetadata,type TaskLearningMetadata} from './types';

import { createLogger } from '../../logger';
import { nowIso, safeId, writeJson } from '../../storage';
import { t } from '../../i18n';
import { fileEditLock } from '../../util/locks';
import { logErrorRef } from '../../util/log-redact';
import {
  appendProjectedAgentMessage,
  appendProjectedProcessEvent,
} from '../group_chat/bus';
import { assertCogSeedAgentId, assertCogSeedConversationId, assertCogSeedSessionId, assertCogSeedTaskId, assertCogSeedUserId, cogseedTaskProjectionFile } from './paths';
import { COGSEED_AGENT_BACKEND_SCHEMA_VERSION, type CogSeedTaskEventType } from './types';
import {
  isCogSeedConversationUnavailableError,
  withCogSeedConversationProjectionEffect,
} from './conversation-operation-guard';
import { extractHandbackFromFinal } from '../group_chat/router';
import {
  COMMANDER_ID,
  readState as readGroupChatState,
  setActiveRecipient,
  takeOrchestrationLedgerForAgent,
} from '../group_chat/state';

const log = createLogger('cogseed-backend:group-chat-projection');

export interface CogSeedProjectionEvent {
  eventId: string;
  type: CogSeedTaskEventType;
  payload: Record<string, unknown>;
}

export interface CogSeedGroupChatProjectionInput extends TaskLearningMetadata {
  userId: string;
  conversationId: string;
  agentId: string;
  taskId: string;
  /** Stable per-attempt id used for idempotent conversation writeback. */
  executionId?: string;
  /** Collaboration ledger correlation persisted on the owning backend task. */
  groupChatRunId?: string;
  sessionId: string;
  event: CogSeedProjectionEvent;
}

export interface CogSeedGroupChatProjectionDeps {
  conversationExists(input: { userId: string; conversationId: string }): Promise<boolean>;
  appendProcessEvent(input: {
    userId: string;
    conversationId: string;
    agentId: string;
    turnId: string;
    runId?: string;
    kind: CogSeedTaskEventType;
    data: Record<string, unknown>;
  }): Promise<void>;
  appendTerminalMessage(input: TaskLearningMetadata & {
    userId: string;
    conversationId: string;
    agentId: string;
    turnId: string;
    runId?: string;
    text: string;
    process: ProjectionProcessItem[];
    /** adapter 透传的用量/模型自报（CLI 自报数字字段），随消息落 metrics。 */
    metrics?: unknown;
    failureKind?: 'runtime';
    failureCode?: string;
    terminalStatus?: 'completed' | 'failed' | 'waiting_input';
    nativeFormWait?: import('./native-form-record').DirectNativeFormWait;
    authorize?:()=>Promise<()=>boolean>;
  }): Promise<void | boolean>;
}

type ProjectionProcessItem =
  | { type: 'progress'; text: string }
  | { type: 'event'; event: { stream: string; data?: unknown } };

interface ProjectionState {
  schemaVersion: typeof COGSEED_AGENT_BACKEND_SCHEMA_VERSION;
  ownerId: string;
  taskId: string;
  processedEventIds: string[];
  process: ProjectionProcessItem[];
  /** Reply buffer is separate from operations; exceptional terminals retain
   * undelivered partial content as one segment, never individual tokens. */
  replyText?: string;
  terminalProjected: boolean;
  executionId?: string;
  continuationRequestId?: string;
  stopped: boolean;
  updatedAt: string;
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT');
}

function freshState(userId: string, taskId: string): ProjectionState {
  return {
    schemaVersion: COGSEED_AGENT_BACKEND_SCHEMA_VERSION,
    ownerId: userId,
    taskId,
    processedEventIds: [],
    process: [],
    terminalProjected: false,
    stopped: false,
    updatedAt: nowIso(),
  };
}

export function validateCogSeedProjectionState(userId: string, taskId: string, value: unknown): ProjectionState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('malformed CogSeed projection state');
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== COGSEED_AGENT_BACKEND_SCHEMA_VERSION || row.ownerId !== userId || row.taskId !== taskId
    || !Array.isArray(row.processedEventIds) || !Array.isArray(row.process)
    || (row.replyText !== undefined && typeof row.replyText !== 'string')
    || typeof row.terminalProjected !== 'boolean' || typeof row.stopped !== 'boolean'
    || typeof row.updatedAt !== 'string') {
    throw new Error('malformed CogSeed projection state');
  }
  return row as unknown as ProjectionState;
}

async function readState(userId: string, taskId: string): Promise<ProjectionState> {
  try {
    return validateCogSeedProjectionState(userId, taskId, JSON.parse(await fs.readFile(cogseedTaskProjectionFile(userId, taskId), 'utf8')));
  } catch (error) {
    if (isEnoent(error)) return freshState(userId, taskId);
    if (error instanceof SyntaxError) throw new Error('malformed CogSeed projection state');
    throw error;
  }
}

function processItem(event: CogSeedProjectionEvent): ProjectionProcessItem | null {
  // Reply fragments are delivered live, never stored as operations.
  if (event.type === 'model.delta') return null;
  if (event.type === 'tool.started' || event.type === 'tool.finished'
    || event.type === 'task.started' || event.type === 'task.waiting_user' || event.type === 'task.failed'
    || event.type === 'task.cancelled' || event.type === 'task.background' || event.type === 'task.recoverable' || event.type === 'artifact') {
    return groupChatProcessDataForProjection(event.type, event.payload) as ProjectionProcessItem;
  }
  return null;
}

export function groupChatProcessDataForProjection(
  kind: CogSeedTaskEventType,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (kind === 'model.delta') {
    return { type: 'delta', text: typeof payload.text === 'string' ? payload.text : '' };
  }
  if (kind === 'tool.started' || kind === 'tool.finished') {
    return {
      type: 'event',
      event: {
        stream: 'tool',
        data: {
          phase: kind === 'tool.started' ? 'start' : 'end',
          ...(typeof payload.id === 'string' ? { id: payload.id } : {}),
          ...(payload.arguments && typeof payload.arguments === 'object' ? { arguments: payload.arguments } : {}),
          ...(typeof payload.name === 'string' ? { name: payload.name } : {}),
          ...(kind === 'tool.finished' && typeof payload.isError === 'boolean' ? { isError: payload.isError } : {}),
          ...(kind === 'tool.finished' && payload.isError === true && typeof payload.error === 'string' && payload.error ? { error: payload.error.slice(0, 500) } : {}),
        },
      },
    };
  }
  return {
    type: 'event',
    event: {
      stream: 'runtime',
      data: { ...payload, kind },
    },
  };
}

type ProjectionConversationEffect<T> =
  | { available: true; value: T }
  | { available: false };

/** Keep deletion mutually exclusive only with one bounded local projection
 * side effect. A timed-out/detached projection may wait elsewhere (for
 * example on its per-task state lock) without holding Conversation deletion;
 * every later write must reacquire this boundary and is rejected once the
 * deletion tombstone wins. */
async function withProjectionConversationEffect<T>(
  input: Pick<CogSeedGroupChatProjectionInput, 'userId' | 'conversationId'>,
  deps: Pick<CogSeedGroupChatProjectionDeps, 'conversationExists'>,
  effect: () => Promise<T>,
): Promise<ProjectionConversationEffect<T>> {
  // Existence reads may be slow or detached after the Runtime's projection
  // timeout. Keep them outside the write lease; deletion can finish while the
  // read is pending, and the synchronous lease admission below will then
  // reject the stale writer.
  if (!await deps.conversationExists({
    userId: input.userId,
    conversationId: input.conversationId,
  })) return { available: false };
  try {
    return await withCogSeedConversationProjectionEffect(
      input.userId,
      input.conversationId,
      async () => ({ available: true, value: await effect() } as const),
    );
  } catch (error) {
    if (isCogSeedConversationUnavailableError(error)) return { available: false };
    throw error;
  }
}

function terminalText(event: CogSeedProjectionEvent): { text: string; failureKind?: 'runtime'; failureCode?: string } | null {
  if (event.type === 'task.completed' || (event.type === 'task.waiting_user' && typeof event.payload.text === 'string' && event.payload.text.trim())) {
    const text = typeof event.payload.text === 'string' ? event.payload.text.trim() : '';
    return text ? { text } : null;
  }
  if (event.type === 'task.failed' || event.type === 'task.waiting_user') {
    const code = event.payload.code;
    if (code === 'browser_verification_required' && event.type === 'task.waiting_user')
      return { text: t('cogseed.browser_verification_required') };
    if (code === 'transcript_correction_incomplete' || code === 'transcript_confirmation_required'
      || code === 'transcript_scope_mismatch') {
      const reply = code === 'transcript_confirmation_required' && typeof event.payload.reply === 'string'
        ? event.payload.reply.trim().slice(0, 4000) : '';
      const candidates = reply ? `\n\n${reply}` : code === 'transcript_confirmation_required'
        && typeof event.payload.error === 'string' && event.payload.error.startsWith('- 「')
        ? `\n\n${event.payload.error.slice(0, 6000)}` : '';
      return { text: t(`cogseed.${code}`) + candidates, ...(event.type === 'task.failed' ? { failureKind: 'runtime' as const, failureCode: code } : {}) };
    }
    if (event.type === 'task.waiting_user') return { text: t('cogseed.waiting_user') };
    // Append the executor's failure detail (when the adapter recorded one)
    // so the conversation bubble shows the actual cause instead of only the
    // generic retry notice.
    const budgetFailure = event.type === 'task.failed' && code === 'tool_call_limit';
    // A useful budget summary is still a failed terminal reply. Preserve its
    // code for recovery, and apply the controller's reply bound at this seam too.
    const reply = budgetFailure && typeof event.payload.reply === 'string'
      ? event.payload.reply.trim().slice(0, 4000) : '';
    const detail = reply || (typeof event.payload.error === 'string' ? event.payload.error.trim().slice(0, 500) : '');
    return {
      text: detail ? `${t('cogseed.runtime_failed')}\n\n${detail}` : t('cogseed.runtime_failed'),
      failureKind: 'runtime',
      failureCode: budgetFailure ? 'tool_call_limit' : 'runtime_failed',
    };
  }
  return null;
}

export async function applyCogSeedProjectedHandback(
  userId: string,
  conversationId: string,
  agentId: string,
  text: string,
): Promise<{ text: string; handedBack: boolean }> {
  const parsed = extractHandbackFromFinal(text);
  if (!parsed.handback) return { text, handedBack: false };
  const state = await readGroupChatState(userId, conversationId);
  if (state.active_recipient !== agentId) return { text: parsed.cleanText, handedBack: false };
  await setActiveRecipient(userId, conversationId, COMMANDER_ID);
  await takeOrchestrationLedgerForAgent(userId, conversationId, agentId);
  return { text: parsed.cleanText, handedBack: true };
}

async function defaultConversationExists(input: { userId: string; conversationId: string }): Promise<boolean> {
  const chats = await import('../chats');
  return Boolean(await chats.getConversation(input.userId, input.conversationId));
}

const defaultDeps: CogSeedGroupChatProjectionDeps = {
  conversationExists: defaultConversationExists,
  async appendProcessEvent(input) {
    // Archiving is dashboard-only metadata and must not become a Group Chat
    // process event or alter the already-terminal conversation turn.
    if (input.kind === 'task.planned' || input.kind === 'task.archived') return;
    await appendProjectedProcessEvent({
      uid: input.userId,
      cid: input.conversationId,
      agentId: input.agentId,
      turnId: input.turnId,
      ...(input.runId ? { runId: input.runId } : {}),
      kind: input.kind,
      data: groupChatProcessDataForProjection(input.kind, input.data),
    });
  },
  async appendTerminalMessage(input) {
    const handback = await applyCogSeedProjectedHandback(
      input.userId,
      input.conversationId,
      input.agentId,
      input.text,
    );
    const appended = await appendProjectedAgentMessage({
      ...taskLearningMetadata(input),
      uid: input.userId,
      cid: input.conversationId,
      agentId: input.agentId,
      turnId: input.turnId,
      ...(input.runId ? { runId: input.runId } : {}),
      text: handback.text,
      ...(input.nativeFormWait ? { nativeFormWait: input.nativeFormWait } : {}),
      ...(input.authorize ? {authorize:input.authorize} : {}),
      process: input.process,
      ...(input.metrics ? { metrics: input.metrics } : {}),
      ...(input.failureKind ? { failureKind: input.failureKind } : {}),
      ...(input.failureCode ? { failureCode: input.failureCode } : {}),
      ...(input.terminalStatus ? { terminalStatus: input.terminalStatus } : {}),
    });
    if (!appended && input.text.trim()) return false;
    return true;
  },
};

export function createCogSeedGroupChatProjection(
  overrides: Partial<CogSeedGroupChatProjectionDeps> = {},
): { project(input: CogSeedGroupChatProjectionInput): Promise<'projected' | 'duplicate' | 'dropped'> } {
  const deps = { ...defaultDeps, ...overrides };
  return {
    async project(input) {
      assertCogSeedUserId(input.userId);
      assertCogSeedConversationId(input.conversationId);
      assertCogSeedAgentId(input.agentId);
      assertCogSeedTaskId(input.taskId);
      if (input.executionId !== undefined && (!safeId(input.executionId) || !input.executionId.startsWith('cogseed-exec-'))) {
        throw new Error('invalid CogSeed execution id');
      }
      assertCogSeedSessionId(input.sessionId);
      if (!safeId(input.event.eventId)) throw new Error('invalid CogSeed projection event id');
      const admitted = await withProjectionConversationEffect(input, deps, async () => undefined);
      if (!admitted.available) {
        return 'dropped';
      }
      const stateFile = cogseedTaskProjectionFile(input.userId, input.taskId);
      return fileEditLock(stateFile).runExclusive(async () => {
        let state = await readState(input.userId, input.taskId);
        const continuationRequestId = typeof input.event.payload.continuationRequestId === 'string'
          && safeId(input.event.payload.continuationRequestId) ? input.event.payload.continuationRequestId : undefined;
        if (input.event.type === 'task.started' && (state.executionId !== input.executionId
          || state.continuationRequestId !== continuationRequestId)) {
          if (input.groupChatRunId && continuationRequestId?.startsWith('req-browser-')) {
            // Only a durably admitted continuation of this exact native task
            // may invalidate the previous waiting summary. A stop always wins.
            const { readCogSeedTask } = await import('./task-store');
            const { updateRun } = await import('../group_chat/run_store');
            const resumed = await updateRun(input.userId, input.conversationId, input.groupChatRunId, async run => {
              const actor = run.actors.find(row => row.agent_id === input.agentId);
              if (run.status !== 'blocked' || actor?.terminal !== 'blocked' || actor.reason !== 'waiting_user') return null;
              const task = await readCogSeedTask(input.userId, input.taskId);
              if (task?.executionKind !== 'cogseed-native' || task.status !== 'running'
                || task.agentId !== input.agentId || task.conversationId !== input.conversationId
                || task.sessionId !== input.sessionId || task.executionId !== input.executionId
                || task.groupChatRunId !== run.run_id || task.lastResumeRequestId !== continuationRequestId) return null;
              actor.terminal = 'pending';
              delete actor.reason;
              run.status = 'running';
              delete run.summary;
              delete run.summary_publication;
              return run;
            });
            if (!resumed || resumed.status !== 'running') return 'dropped';
          }
          state = { ...freshState(input.userId, input.taskId), executionId: input.executionId, continuationRequestId };
        }
        let nativeFormWait: import('./native-form-record').DirectNativeFormWait | undefined;
        if (input.event.type === 'task.waiting_user' && input.event.payload.nativeFormMessageId) {
          const task = await (await import('./task-store')).readCogSeedTask(input.userId, input.taskId);
          nativeFormWait = task?.nativeFormWait;
          if (!nativeFormWait || task?.status !== 'waiting_user' || nativeFormWait.closedByRequestId
            || nativeFormWait.messageId !== input.event.payload.nativeFormMessageId || nativeFormWait.executionId !== input.executionId
            || nativeFormWait.conversationId !== input.conversationId || nativeFormWait.agentId !== input.agentId
            || nativeFormWait.runId !== input.groupChatRunId) throw new Error('native form projection owner mismatch');
          state = state.executionId!==input.executionId || state.continuationRequestId!==continuationRequestId
            ? {...freshState(input.userId,input.taskId),executionId:input.executionId,continuationRequestId}
            : state;
        }
        const turnId = (input.executionId || input.taskId) + (state.continuationRequestId ? '-' + state.continuationRequestId : '');
        if (state.processedEventIds.includes(input.event.eventId)) return 'duplicate';
        if ((state.terminalProjected || state.stopped) && input.event.type !== 'task.cancelled') return 'dropped';

        const nextState: ProjectionState = {
          ...state,
          processedEventIds: [...state.processedEventIds],
          process: [...state.process],
        };
        try {
          const item = processItem(input.event);
          if (item || input.event.type === 'model.delta') {
            const processProjection = await withProjectionConversationEffect(
              input,
              deps,
              async () => deps.appendProcessEvent({
                userId: input.userId,
                conversationId: input.conversationId,
                agentId: input.agentId,
                turnId,
                ...(input.groupChatRunId ? { runId: input.groupChatRunId } : {}),
                kind: input.event.type,
                data: input.event.payload,
              }),
            );
            if (!processProjection.available) return 'dropped';
            if (item) nextState.process.push(item);
            if (input.event.type === 'model.delta' && typeof input.event.payload.text === 'string') {
              nextState.replyText = (nextState.replyText || '') + input.event.payload.text;
            }
          }
          const replyStatus = replyStatusForEvent(input.event.type);
          if (input.event.type === 'task.cancelled') nextState.stopped = true;
          if (replyStatus) {
            const terminal: ReturnType<typeof terminalText> = nativeFormWait ? { text: nativeFormWait.cleanText } : terminalText(input.event);
            if ((input.event.type === 'task.failed' || input.event.type === 'task.waiting_user')
              && nextState.replyText && !terminal?.text.includes(nextState.replyText)) {
              nextState.process.splice(nextState.process.length - (item ? 1 : 0), 0,
                { type: 'progress', text: nextState.replyText });
            }
            if (terminal || input.event.type === 'task.completed') {
              // adapter → runtime-controller 透传来的用量/模型自报
              //（payload.metrics：{usage:{...}, model?}）随终态消息落库。
              const metricsMeta = input.event.payload && typeof (input.event.payload as { metrics?: unknown }).metrics === 'object'
                ? (input.event.payload as { metrics?: unknown }).metrics
                : undefined;
              const terminalProjection = await withProjectionConversationEffect(
                input,
                deps,
                async () => deps.appendTerminalMessage({
                  ...taskLearningMetadata(input),
                  userId: input.userId,
                  conversationId: input.conversationId,
                  agentId: input.agentId,
                  turnId,
                  ...(input.groupChatRunId ? { runId: input.groupChatRunId } : {}),
                  text: terminal?.text || '',
                  ...(nativeFormWait ? { nativeFormWait, authorize:()=>import('./direct-native-form').then(m=>m.captureDirectWaitProjection(input.userId,input.taskId,nativeFormWait!.messageId)) } : {}),
                  process: nextState.process,
                  ...(metricsMeta ? { metrics: metricsMeta } : {}),
                  ...(terminal?.failureKind ? { failureKind: terminal.failureKind } : {}),
                  ...(terminal?.failureCode ? { failureCode: terminal.failureCode } : {}),
                  terminalStatus: replyStatus,
                }),
              );
              if (!terminalProjection.available) return 'dropped';
              if (terminalProjection.value === false) throw new Error('CogSeed projection destination disappeared');
              nextState.terminalProjected = true;
              delete nextState.replyText;
            }
            if (replyStatus === 'failed') nextState.stopped = true;
          }
          // Side effects are keyed by the stable turn id and can be retried.
          // Commit the event marker only after every side effect succeeds.
          nextState.processedEventIds.push(input.event.eventId);
          nextState.updatedAt = nowIso();
          const stateProjection = await withProjectionConversationEffect(
            input,
            deps,
            async () => writeJson(stateFile, nextState),
          );
          if (!stateProjection.available) return 'dropped';
          return 'projected';
        } catch (error) {
          log.warn('CogSeed Group Chat projection failed', { error: logErrorRef(error) });
          throw error;
        }
      });
    },
  };
}

export const cogseedGroupChatProjection = createCogSeedGroupChatProjection();
