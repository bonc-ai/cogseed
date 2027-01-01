import { logErrorRef, maskId } from "../../util/log-redact";
import { findJsonlRecord } from "../../storage";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from 'node:util';
import { Actor, COMMANDER_ID, USER_ID, actorSessionId } from "./state";
import { GroupMessage } from "./visibility";
import type { ConversationSpaceMove } from "./conversation-space-change";
import type { RunActorRecord, RunRecord } from "./run_store";
import { conversationLayout } from "../../util/project-layout";
import { type GroupChatFormTaskOwner } from "../cogseed_backend/group-chat-task-bridge";
import type { WorkerState, TaskRunState } from './bus';
import { createLogger } from '../../logger';

const log = createLogger('group_chat.dispatch-recovery');

export interface RecoverPersistedUserDispatchInput {
  browserOwner?: { agentId: string; spaceId: string | null };
  conversationSpaceMove?: ConversationSpaceMove;
  groupFormTaskOwner?: GroupChatFormTaskOwner;
  isCurrent?: () => boolean;
  uid: string;
  cid: string;
  messageId: string;
  actionRequestId: string;
  recipientId: string;
  turnId: string;
  resumeActiveTurn?: boolean;
}

export type PersistedUserDispatchRecoveryDisposition =
  | 'redispatched'
  | 'already-active'
  | 'already-completed';

export interface RecoverPersistedUserDispatchResult {
  msg: GroupMessage;
  disposition: PersistedUserDispatchRecoveryDisposition;
}

/**
 * Whether a recovered dispatch may still start a turn for this recipient.
 *
 * The recovered Run is authoritative: a terminal or stopped Run never starts
 * another turn. A recipient without an actor row is only legitimate on
 * legacy commander runs; a direct-delivery Run freezes its actor list, so a
 * missing row cannot authorize a new attempt. The caller re-reads this under
 * the same account fence before queuing.
 */
export function persistedDispatchRunIsOpen(input: {
  runStatus: RunRecord["status"];
  directDelivery: boolean;
  recipientId: string;
  actor: Pick<RunActorRecord, "terminal"> | undefined;
}): boolean {
  if (input.runStatus !== "running") return false;
  if (input.recipientId === COMMANDER_ID) return true;
  if (!input.actor) return !input.directDelivery;
  return input.actor.terminal === "pending";
}

export function stableRecoveredTaskRunId(input: RecoverPersistedUserDispatchInput): string {
  return createHash('sha256')
    .update(['persisted-dispatch', input.cid, input.messageId, input.actionRequestId].join('\0'))
    .digest('hex')
    .slice(0, 12);
}

export async function recoverPersistedDispatchReuseTurnIds(
  userId: string,
  cid: string,
  actor: Actor,
  turnId: string,
): Promise<string[] | undefined> {
  try {
    const { readReceipt } = await import('../p3394/context-reuse-receipt');
    const receipt = await readReceipt(userId, `turn-${turnId}`);
    if (receipt.targetSessionId !== actorSessionId(cid, actor)) {
      // A receipt that belongs to another actor's session is unusable for
      // THIS run. Treat it as authoritative-empty ([]) with a distinct warn,
      // NOT undefined: undefined would fall back to the legacy taskRunId
      // path and silently lose the per-turn evidence marker.
      log.warn('persisted dispatch receipt target mismatch', {
        cid: maskId(cid),
        turnId: maskId(turnId),
      });
      return [];
    }
    return [turnId];
  } catch (error) {
    if ((error as Error).message === 'context reuse receipt not found') return [];
    log.warn('persisted dispatch receipt recovery degraded', {
      cid: maskId(cid),
      turnId: maskId(turnId),
      error: logErrorRef(error),
    });
    return undefined;
  }
}

export async function recoverPersistedDispatchKstarProvenance(
  _userId: string,
  _cid: string,
  _messageId: string,
): Promise<Pick<TaskRunState, 'taskId' | 'requirementId' | 'logicalRunId' | 'projectionId' | 'forecastId' | 'wakeRequestId'>> {
  return {};
}

async function recoverNativeBrowserReceipt(
  input: RecoverPersistedUserDispatchInput, msg: GroupMessage,
): Promise<'already-completed' | 'already-active' | undefined> {
  // Older claims lack the browser owner. Text may trigger a receipt lookup,
  // but cannot by itself authorize execution or change the executor.
  if (!input.browserOwner && (!msg.run_id || msg.to.length !== 1 || msg.member_snapshot?.personal_bot_root
    || !(await import('../cogseed_backend/browser-intent')).requestsBrowserTask(msg.text))) return;
  const task = await (await import('../cogseed_backend/task-store'))
    .readCogSeedTaskByRequestIdStrict(input.uid, 'req-followup-' + msg.id);
  if (!task) return;
  if (task.executionKind !== 'cogseed-native' || task.agentId !== input.recipientId
    || task.conversationId !== input.cid || task.groupChatRunId !== msg.run_id
    || task.groupChatSourceMessageId !== msg.id
    || (input.browserOwner && (task.spaceId ?? null) !== input.browserOwner.spaceId)) {
    throw new Error('native browser receipt mismatch');
  }
  return ['completed', 'failed', 'cancelled'].includes(task.status) ? 'already-completed' : 'already-active';
}

function createDispatchFragmentCheck(input: RecoverPersistedUserDispatchInput) {
  // Pages are parsed before the matching row is selected. Even on the same
  // page, only bare fragments strictly older than the verified source may
  // be tolerated. A damaged field, receipt or newer fragment blocks replay.
  let newestFragment = -1;
  const inspectFragment = (line: string, offset: number) => {
    if (!/^\s*\{?[a-zA-Z]{1,16}\s*$/.test(line)
      || /turn|end|deleted|request|run/i.test(line)
      || [input.messageId, input.actionRequestId, input.turnId].some(id => line.includes(id))) {
      throw new Error('invalid JSONL record');
    }
    newestFragment = Math.max(newestFragment, offset);
  };
  const isSource = (row: GroupMessage, offset: number) => {
    if (row.id !== input.messageId) return false;
    if (newestFragment >= offset) throw new Error('invalid JSONL record');
    return true;
  };
  return { inspectFragment, isSource, resetFragments() { newestFragment = -1; } };
}

/** A JSONL terminal may precede its actor write. Use only the last owned
 * turn, including the retry generation, and never reopen a stopped actor. */
export async function reconcileDirectTerminal(
  uid: string, run: RunRecord, terminal: GroupMessage, accountFence?: () => void,
): Promise<boolean> {
  const actor = run.actors.find(row => row.agent_id === terminal.from);
  const turnId = terminal.turn_id;
  if (!run.input_snapshot.direct_delivery || run.status !== 'running' || !turnId
    || !actor || actor.dispatched.at(-1) !== turnId) return false;
  if (terminal.run_id !== run.run_id || !terminal.turn_end || terminal.deleted_at || terminal.deleted_by_user
    || terminal.dispatch || !terminal.to?.includes(USER_ID)) throw new Error('invalid direct terminal evidence');
  if (actor.terminal !== 'pending') return true;
  if (actor.retry_operation_id) {
    // Reservation precedes dispatch, so the last entry can still belong to
    // the previous attempt. Check the active owner's exact stable turn too.
    const owner = actor.retry_operation_id;
    const expectedTurn = turnId.startsWith('turn-submit-')
      ? (await import('./submit-claims'))._stableSubmitId('turn-submit-', {
        uid, cid: run.cid, request_id: owner, recipient_id: actor.agent_id,
      })
      : (await import('./run-retry')).runRetryDispatchTurnId(owner, actor.agent_id);
    if (turnId !== expectedTurn) return false;
  }
  const { recordRunActorTerminal } = await import('./run_store');
  const { projectActorRunTerminal } = await import('./turn-terminal');
  accountFence?.();
  const saved = await recordRunActorTerminal(uid, run.cid, run.run_id, actor.agent_id, {
    ...projectActorRunTerminal({ terminalStatus: terminal.terminal_status, failureKind: terminal.failure_kind,
      failureCode: terminal.failure_code }),
    messages: 1, artifacts: [...(terminal.produced ?? []), ...(terminal.artifacts ?? []).map(a => a.id)],
    executionTurnId: turnId, executionRetryOperationId: actor.retry_operation_id,
  });
  const settled = saved?.actors.find(row => row.agent_id === actor.agent_id);
  if (!settled || settled.terminal === 'pending' || settled.dispatched.at(-1) !== turnId) {
    throw new Error('direct terminal recovery failed');
  }
  return true;
}

export async function readRecoverySource(
  input: RecoverPersistedUserDispatchInput,
  accountFence: () => void,
  activeRuntime: () => Pick<WorkerState, 'currentTurnId' | 'queue'> | undefined,
): Promise<RecoverPersistedUserDispatchResult | { msg: GroupMessage; recoveredRun: RunRecord | null }> {
  const messageFile = conversationLayout(input.uid, input.cid).messageFile;
  const { inspectFragment, isSource, resetFragments } = createDispatchFragmentCheck(input);
  const msg = await findJsonlRecord<GroupMessage>(messageFile, isSource, inspectFragment);
  if (!msg || msg.deleted_at
    || msg.from !== USER_ID
    || msg.action_request_id !== input.actionRequestId
    || !msg.to.includes(input.recipientId)
    || input.recipientId === USER_ID) {
    throw new Error('persisted retry message does not match its dispatch claim');
  }

  const native = await recoverNativeBrowserReceipt(input, msg);
  accountFence();
  if (native) return { msg, disposition: native };

  const existingRuntime = activeRuntime();
  if (existingRuntime?.currentTurnId === input.turnId
    || existingRuntime?.queue.some((item) => item.turnId === input.turnId)) {
    return { msg, disposition: 'already-active' };
  }

  // Re-read after checking the runtime. A worker may have completed while
  // the first JSONL read was in flight; runWorkerLoop clears currentTurnId
  // only after the terminal message has finished persisting.
  let source: GroupMessage | undefined;
  resetFragments();
  const terminal = await findJsonlRecord<GroupMessage>(messageFile, (row, offset) => {
    // Restored histories can have reordered rows. A later re-import of the
    // source must not hide an existing terminal for this exact turn.
    if (!source && isSource(row, offset)) source = row;
    return row.from === input.recipientId && row.turn_id === input.turnId && row.turn_end === true;
  }, inspectFragment);
  if (terminal) {
    if (msg.run_id && input.recipientId !== COMMANDER_ID) {
      const run = await (await import('./run_store')).readRun(input.uid, input.cid, msg.run_id);
      if (run && await reconcileDirectTerminal(input.uid, run, terminal, accountFence)) {
        accountFence();
        await (await import('./bus')).reconcileMemberRun(input.uid, input.cid, msg.run_id);
      }
    }
    return { msg, disposition: 'already-completed' };
  }
  if (!source || !isDeepStrictEqual(source, msg) || source.deleted_at) {
    throw new Error('persisted retry source changed');
  }

  const ledgerRunId = msg.run_id;
  let recoveredRun: RunRecord | null = null;
  if (ledgerRunId) {
    const { readRun } = await import('./run_store');
    recoveredRun = await readRun(input.uid, input.cid, ledgerRunId);
    if (!recoveredRun) throw new Error(`collaboration run unavailable: ${ledgerRunId}`);
    const actorLedger = input.recipientId === COMMANDER_ID
      ? undefined
      : recoveredRun.actors.find((entry) => entry.agent_id === input.recipientId);
    if (!persistedDispatchRunIsOpen({
      runStatus: recoveredRun.status,
      directDelivery: recoveredRun.input_snapshot.direct_delivery === true,
      recipientId: input.recipientId,
      actor: actorLedger,
    })) {
      return { msg, disposition: 'already-completed' };
    }
  }
  return { msg, recoveredRun };
}
