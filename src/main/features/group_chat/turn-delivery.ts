/** Decide what can be shown, then stage a single durable message. Enqueue,
 * form admission, and committing the staged terminal stay with the bus. */
import { t } from '../../i18n';
import { createLogger } from '../../logger';
import { logErrorRef, maskId } from '../../util/log-redact';
import type { AgentRunStatus } from '../agent_runtime_stats';
import type { ProcessCollector } from '../chat_events/process-persist';
import { collectKstarToolSignals } from '../kstar/task-route';
import type { EnqueueParams, QueueItem } from './bus';
import type { TaskTerminalStatus } from './execution-event-projection';
import * as planExecutor from './plan_executor';
import { decodeSubmission } from './router';
import type { RunRecord } from './run_store';
import { USER_ID, type Actor } from './state';
import { mergeProcessTrail, processItemsAreRoutingOnly, processItemsContainContextCompaction, type ProcessItem } from './turn-process';
import { segmentIdentity, visibleTurnOutcome, type startReplay } from './turn-replay';
import type { GroupMessage } from './visibility';

const log = createLogger('group_chat.turn-delivery');
type VisibleOutcome = Extract<planExecutor.TurnOutcome, { kind: 'persist' }>;
type Cursor = ReturnType<typeof startReplay>;

interface TurnIdentity {
  cid: string;
  actor: Actor;
  item: Readonly<QueueItem>;
}

interface TurnExtras {
  turnArtifacts: Array<{ id: string; title: string }>;
  turnCognitionSaveReceipts: NonNullable<GroupMessage['cognition_save_receipts']>;
  turnMarketplaceRequests: NonNullable<EnqueueParams['marketplace_requests']>;
}

function hasExtras(extras: TurnExtras) {
  return !!(extras.turnArtifacts.length || extras.turnCognitionSaveReceipts.length || extras.turnMarketplaceRequests.length);
}

/** Preserve the planner's audience and fallback when its decision fails. */
export async function decideTurnDelivery(uid: string, input: TurnIdentity & {
  event: Omit<planExecutor.TurnFinishedEvent, 'actor'>;
}): Promise<planExecutor.TurnOutcome> {
  const { cid, actor, item, event } = input;
  const { finalText: workingText, form, produced: visibleProduced, createdAgents = [], createdSkills = [],
    terminalDelivery: terminalHandoffCompleted, failureKind: turnFailureKind, failureCode: turnFailureCode } = event;
  try {
    const outcome = await planExecutor.onTurnFinished(uid, cid, {
      ...event, actor: { id: actor.id, kind: actor.kind === 'commander' ? 'commander' : 'agent' },
    });
    if (outcome.kind === 'persist' && turnFailureCode === 'p3394_gateway_error' && item.executionReceiptProducer?.failureMessageText) {
      return { ...outcome, text: item.executionReceiptProducer.failureMessageText };
    }
    return outcome;
  } catch (error) {
    log.warn('turn delivery decision failed', { cid: maskId(cid), actor: maskId(actor.id), error: logErrorRef(error) });
    // Fail-safe: persist the raw final so user sees something rather than
    // a stalled chat. Preserve terminal-delivery semantics even in this
    // fallback: the target agent already answered, so an empty/no-side-effect
    // commander tail must not reappear merely because the decider threw.
    const terminalEmptyTail =
      terminalHandoffCompleted &&
      !workingText.trim() &&
      !form &&
      visibleProduced.length === 0 &&
      createdAgents.length === 0 &&
      createdSkills.length === 0;
    return terminalEmptyTail
      ? { kind: "silent" }
      : {
          kind: "persist",
          text: workingText || (event.hasArtifacts ? "" : "(no reply)"),
          ...(form ? { form } : {}),
          ...(visibleProduced.length ? { produced: visibleProduced } : {}),
          ...(createdAgents.length ? { createdAgents } : {}),
          ...(createdSkills.length ? { createdSkills } : {}),
          ...(turnFailureKind ? { failureKind: turnFailureKind } : {}),
          ...(turnFailureCode ? { failureCode: turnFailureCode } : {}),
        };
  }
}

export function visibleDelivery(decision: planExecutor.TurnOutcome, input: {
  actor: Actor;
  cursor: Cursor;
  processItems: ProcessItem[];
  extras: TurnExtras;
  unverified: boolean;
  aborted: boolean;
  terminalHandoffCompleted: boolean;
}): planExecutor.TurnOutcome {
  const { actor, cursor, processItems, extras, aborted, terminalHandoffCompleted } = input;
  // Anonymous workers report to their parent and never own a visible bubble.
  if (actor.kind === 'worker') return { kind: 'silent' };
  const isCommander = actor.kind === 'commander';
  let outcome = visibleTurnOutcome(decision, !!cursor.segments.length, hasExtras(extras));
  if (input.unverified) {
    const notice = t('agent.output_unverified');
    outcome = outcome.kind === 'persist' ? { ...outcome, text: [outcome.text, notice].filter(Boolean).join('\n\n') }
      : { kind: 'persist', text: notice };
  }

  if (aborted) {
    // Keep the process trail on abort so a stopped tool run isn't lost — EXCEPT
    // a commander turn that only routed (a delegation call + the reads it did to
    // decide it). Its narration already persisted as a seg bubble, so promoting
    // this empty end-of-turn would leave a redundant content-less "(已中断)"
    // bubble under the delegate's reply. Leave it silent → `turn_silent` →
    // renderer drops it (same routing-only rule as the non-aborted path).
    const tailProcessItems = processItems.slice(cursor.processEnd);
    const routingOnlyAbort =
      isCommander && processItemsAreRoutingOnly(tailProcessItems);
    if (
      outcome.kind === "silent" &&
      tailProcessItems.length > 0 &&
      !routingOnlyAbort &&
      !terminalHandoffCompleted
    ) {
      outcome = { kind: "persist", text: "" };
    }
    if (outcome.kind === "persist") {
      const aborted = t("model.aborted");
      const body =
        outcome.text && outcome.text.trim()
          ? `${outcome.text}\n\n${aborted}`
          : aborted;
      outcome = { ...outcome, text: body };
    }
  }

  // Compaction is normally worth preserving even when a model turn has no
  // prose. It must not, however, resurrect a terminal hand-off tail: the
  // delegate already delivered the answer, and any pre-dispatch compaction is
  // owned by the segment persisted above rather than by this empty tail.
  if (
    outcome.kind === "silent" &&
    !terminalHandoffCompleted &&
    processItemsContainContextCompaction(
      processItems.slice(cursor.processEnd),
    )
  ) {
    outcome = { kind: "persist", text: "" };
  }
  return outcome;
}

/** Only the original direct message can be ordinary conversation. Never
 * reinterpret a confirmation, scheduled task, retry or collaborator wait. */
function isSoloConversationTurn(item: QueueItem, run: import('./run_store').RunRecord): boolean {
  const snapshot = run.input_snapshot;
  const [owner] = run.actors;
  return item.fromActorId === USER_ID && item.runId === run.run_id && run.status === 'running'
    && !item.internalControl && !item.originAutoTaskId && !snapshot.routine_submission
    && !item.workflowRunId && !item.groupFormTaskOwner && !item.nativeFormTurn
    && !snapshot.attachment_ids.length && !snapshot.references.length && !item.useSelections?.length
    && !item.continuationClaim && !item.resumeActiveTurn && !decodeSubmission(item.llmPayload)
    && snapshot.personal_bot_root === true && snapshot.personal_bot_owner_id === item.actor.id
    && run.actors.length === 1 && owner.agent_id === item.actor.id && owner.attempts === 1
    && !snapshot.mention_agent_ids.some(id => id !== owner.agent_id)
    && !run.execution_ledger?.executions.length;
}

/**
 * How many other actors still owe a terminal for this delivery boundary.
 *
 * Ordinary runs wait only for `pending` actors. A personal root additionally
 * treats another actor's `waiting_user` block as work still outstanding (the
 * answer resumes the same run), but never counts its own waiting state: the
 * owner must be able to end its own turn after asking the user.
 */
export function countAwaitingRunActors(
  run: Pick<RunRecord, 'actors'> | null | undefined,
  actorId: string,
  isPersonalRoot: boolean,
): number {
  return (run?.actors || []).filter((candidate) => (
    (!isPersonalRoot || candidate.agent_id !== actorId)
    && (candidate.terminal === 'pending'
      || (isPersonalRoot && candidate.terminal === 'blocked' && candidate.reason === 'waiting_user'))
  )).length;
}

// This decision precedes both task projection and message persistence.
export async function resolveDeliveryBoundary(uid: string, input: TurnIdentity & {
  outcome: VisibleOutcome;
  isPersonalRoot: boolean;
  memberRunId?: string;
  actorTerminalOverride?: TaskTerminalStatus;
  plainReplyCandidate: boolean;
  extras: TurnExtras;
  processItems: ProcessItem[];
}) {
  const { cid, actor, item, outcome, isPersonalRoot } = input;
  const isCommander = actor.kind === 'commander';
  let { actorTerminalOverride } = input;
  let text = outcome.text;
  // While dispatched actors are pending, this is an interim answer.
  // recordMemberRunTurnResult wakes the commander for one reporting round
  // after all actors finish; that round can close the turn.
  let awaitingActorCount = 0;
  // A dispatch may own the run even when the commander's item has no runId.
  // Fall back to the run this conversation is currently tracking.
  const gateRunId = item.runId || input.memberRunId;
  if (outcome.failureCode === 'p3394_execution_uncertain') text = t('cli_agent.awaiting_reconciliation');
  if (gateRunId && (isCommander || isPersonalRoot)) {
    try {
      const { readRun, hasRunExecutionUncertainty } = await import('./run_store');
      const run = await readRun(uid, cid, gateRunId);
      if (isPersonalRoot && outcome.failureCode === 'model_stream_error' && hasRunExecutionUncertainty(run)) {
        text = t('cli_agent.awaiting_parent_reconciliation');
      }
      // A plain reply starts a new run, so a bare wait marker on a solo
      // text answer has no continuation target. Settle the conversational
      // turn before writing either the message or its task projections.
      if (isPersonalRoot && actorTerminalOverride === 'waiting_input' && run
        && isSoloConversationTurn(item, run) && input.plainReplyCandidate && !hasExtras(input.extras)
        && !collectKstarToolSignals(input.processItems).toolCalls) {
        actorTerminalOverride = undefined;
      }
      awaitingActorCount = countAwaitingRunActors(run, actor.id, isPersonalRoot);
    } catch (err) {
      // The gate is advisory: a read failure must not block the turn.
      log.warn('awaiting-actor gate read failed', { cid: maskId(cid), error: logErrorRef(err) });
    }
    if (isPersonalRoot && awaitingActorCount) actorTerminalOverride = 'waiting_input';
    if (awaitingActorCount) {
      log.warn('commander turn ending while dispatched actors still run', {
        cid: maskId(cid),
        runId: maskId(gateRunId),
        awaitingActors: awaitingActorCount,
      });
    }
  }
  return { text, actorTerminalOverride, turnEnd: awaitingActorCount === 0 };
}

export function stageTurnMessage(uid: string, input: TurnIdentity & {
  outcome: VisibleOutcome;
  terminalStatus: TaskTerminalStatus;
  turnEnd: boolean;
  actorRunStatus: AgentRunStatus;
  extras: TurnExtras;
  chatCollector: ProcessCollector;
  promotedItemIds: ReadonlySet<string>;
  cursor: Cursor;
  tailProcessItems: ProcessItem[];
  turnExecMeta: GroupMessage['exec_meta'] | null;
  replyMetrics?: EnqueueParams['metrics'];
  projectionReceipt?: EnqueueParams['projection_receipt'];
  citations: NonNullable<EnqueueParams['recall_citations']>;
  fallback?: EnqueueParams['recall_fallback'];
  kstarEnvelopeConfirm?: EnqueueParams['kstar_envelope_confirm'];
}) {
  const { cid, actor, item, outcome, terminalStatus, turnEnd, actorRunStatus, chatCollector,
    cursor, tailProcessItems, turnExecMeta, replyMetrics, projectionReceipt, citations, fallback,
    kstarEnvelopeConfirm } = input;
  const { turnArtifacts, turnCognitionSaveReceipts, turnMarketplaceRequests } = input.extras;
  const staged = turnEnd ? chatCollector.stageFinish(terminalStatus, outcome.failureCode) : undefined;
  const trail = (staged?.entries ?? chatCollector.entries).filter(entry => !(entry.type === 'chatItem'
    && entry.item.type === 'chat.item' && input.promotedItemIds.has(entry.item.itemId)));
  const resultParams: EnqueueParams = {
    uid,
    cid,
    fromActorId: actor.id,
    text: outcome.text,
    ...(turnEnd && terminalStatus === 'completed' && item.creationDraft && !outcome.form && !outcome.failureKind
      ? { creation_draft: item.creationDraft } : {}),
    ...(terminalStatus !== 'completed' || item.nativeFormTurn
      ? { terminal_status: terminalStatus } : {}),
    ...(outcome.failureKind ? { failure_kind: outcome.failureKind } : {}),
    ...(outcome.failureCode ? { failure_code: outcome.failureCode } : {}),
    ...(outcome.form ? { form: outcome.form } : {}),
    ...(outcome.produced && outcome.produced.length
      ? { produced: outcome.produced }
      : {}),
    ...(outcome.createdAgents && outcome.createdAgents.length
      ? { created_agents: outcome.createdAgents }
      : {}),
    ...(outcome.createdSkills && outcome.createdSkills.length
      ? {
          created_skills: outcome.createdSkills.map((s) => ({
            skill_id: s.skill_id,
            name: s.name,
          })),
        }
      : {}),
    ...(turnArtifacts.length
      ? {
          artifacts: turnArtifacts.map((a) => ({
            id: a.id,
            title: a.title,
            agent_id: actor.id,
          })),
        }
      : {}),
    ...(turnCognitionSaveReceipts.length
      ? { cognition_save_receipts: turnCognitionSaveReceipts }
      : {}),
    ...(turnMarketplaceRequests.length
      ? { marketplace_requests: turnMarketplaceRequests }
      : {}),
    ...(citations.length
      ? { recall_citations: citations }
      : {}),
    ...(kstarEnvelopeConfirm
      ? { kstar_envelope_confirm: kstarEnvelopeConfirm }
      : {}),
    ...(fallback ? { recall_fallback: fallback } : {}),
    ...(projectionReceipt
      ? { projection_receipt: projectionReceipt }
      : {}),
    ...(tailProcessItems.length || trail.length ? { process: mergeProcessTrail(tailProcessItems, trail) } : {}),
    // Unified execution entry: persist what actually ran on this turn.
    ...(turnExecMeta ? { exec_meta: turnExecMeta } : {}),
    // Final segment index when this turn was split at visible-dispatch
    // boundaries; lets the renderer finalize the last per-segment placeholder.
    ...(cursor.segments.length ? segmentIdentity(cursor) : {}),
    // Mark this as the actor's official end-of-turn message — renderer
    // consumes the streaming placeholder + finalizes in place. Without
    // this flag, mid-turn tool-emitted messages (plan_executor's
    // dispatch) would also wrongly consume the placeholder.
    // With actors still pending this is an interim answer, not the
    // end of the turn; the reporting round after the last worker closes it.
    turn_end: turnEnd,
    ...(item.runId ? { runId: item.runId } : {}),
    turn_id: item.turnId,
    ...(replyMetrics ? { metrics: replyMetrics } : {}),
    ...(item.kstarDecision?.required
      ? { kstarDecision: item.kstarDecision }
      : {}),
    ...(actor.kind === "agent" && item.kstarDecision?.required
      ? { kstarOutcomeStatus: actorRunStatus }
      : {}),
  };
  return { resultParams, staged };
}
