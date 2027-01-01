/** Post-delivery side effects. The bus alone schedules a returned continuation
 * and updates conversation status, between settlement and telemetry. */
import { createLogger } from '../../logger';
import { logErrorRef, maskId } from '../../util/log-redact';
import type { AgentRunStatus } from '../agent_runtime_stats';
import * as agentsFeat from '../agents';
import * as commanderRuntimeStats from '../commander_runtime_stats';
import { onAgentTurnEnd, type SkillTurnBuffer } from '../expert_signals/turn_hooks';
import type { QueueItem } from './bus';
import type { TurnOutcome } from './plan_executor';
import { clearOrchestrationLedger, readState, takeOrchestrationLedgerForAgent, USER_ID, type Actor, type StateFile } from './state';
import type { ProcessItem } from './turn-process';
import type { GroupMessage, GroupMessageFailureKind } from './visibility';

const log = createLogger('group_chat.turn-settlement');

interface FinishedTurn {
  cid: string;
  actor: Actor;
  item: Readonly<QueueItem>;
  aborted: boolean;
  errText: string | null;
}

interface AgentResult {
  ledger: NonNullable<StateFile['orchestration_ledger']>;
  agentResult: string;
}

interface Resume extends AgentResult {
  runId?: string;
}

interface ContinuationInput {
  coordinatorStopped: boolean;
  resumeAfterHandback?: AgentResult | null;
  resumeAfterForm?: AgentResult | null;
  workingText: string;
}

async function removeWorkerSession(sessionId: string) {
  try {
    const store = await import('../../model/core-agent/session-store');
    store.evictSession(sessionId);
    store.deleteSessionFile(sessionId);
  } catch (error) {
    log.warn('ephemeral worker cleanup failed', { error: logErrorRef(error) });
  }
}

async function finishReuseReceipt(uid: string, turn: FinishedTurn, sessionId: string, rootCognitionFence?: () => void) {
  const { item, aborted, errText } = turn;
  try {
    const { completeReceipt } = await import('../p3394/context-reuse-receipt');
    // Loading already happened. Revocation can prevent attestation, but
    // cannot change an actual read into a rejection.
    let rootRevoked = false;
    try { rootCognitionFence?.(); } catch { rootRevoked = true; }
    await completeReceipt(uid, `turn-${item.turnId}`, {
      targetSessionId: sessionId,
      status: aborted || errText || rootRevoked ? 'degraded' : 'completed',
    });
  } catch (error) {
    if (!(error instanceof Error && error.message.includes('already finalized'))) {
      log.warn('reuse receipt not finalized', { turn: maskId(item.turnId), error: logErrorRef(error) });
    }
  }
}

function emitTurnSignals(uid: string, turn: FinishedTurn, persistedMsg: GroupMessage, skillBuffer: SkillTurnBuffer) {
  const { cid, actor, item, errText, aborted } = turn;
  skillBuffer.drainAndEmit({
    uid,
    cid,
    aid: actor.kind === "commander" ? null : actor.id,
    turn_id: persistedMsg.id,
    task_run_id: item.turnId,
    msg_ids: [persistedMsg.id],
    errText: errText || undefined,
    aborted,
  });
  // Cache the agent message for the next user-reply text-signal JOIN,
  // emit tool_failure when errText is set, and schedule a silence check
  // cancelled by onUserMessage when the user replies. Sync and self-guarded.
  onAgentTurnEnd({
    uid,
    cid,
    actorId: actor.id,
    isCommander: actor.kind === "commander",
    agentMsg: { id: persistedMsg.id, text: persistedMsg.text || "" },
    errText: errText || undefined,
  });
}

async function collectResumes(uid: string, turn: FinishedTurn, input: ContinuationInput): Promise<Resume[]> {
  const { cid, item, actor } = turn;
  if (actor.kind !== 'agent' || turn.aborted || input.coordinatorStopped) return [];
  const resumes: Resume[] = [];
  // Explicit handback targets the commander. Form and automatic resumes
  // keep the original run so a personal bot remains the recipient.
  if (input.resumeAfterHandback) resumes.push(input.resumeAfterHandback);
  if (input.resumeAfterForm) resumes.push({ ...input.resumeAfterForm, runId: item.runId });
  if (resumes.length || item.nativeFormTurn) return resumes;
  try {
    const source = (await readState(uid, cid)).orchestration_ledger?.source_tool;
    if (source === 'dispatch_to' || source === 'run_worker') {
      const ledger = await takeOrchestrationLedgerForAgent(uid, cid, actor.id);
      if (ledger) resumes.push({ ledger, agentResult: input.workingText, runId: item.runId });
    }
  } catch (error) {
    log.warn('agent continuation ledger take failed', { cid: maskId(cid), error: logErrorRef(error) });
  }
  return resumes;
}

export async function settleAfterDelivery(uid: string, turn: FinishedTurn, input: ContinuationInput & {
  sessionId: string;
  releaseWorker: () => void;
  turnReuseReceiptPrepared: boolean;
  rootCognitionFence?: () => void;
  persistedMsg: GroupMessage | null;
  skillBuffer: SkillTurnBuffer;
}) {
  const { cid, actor, item } = turn;
  if (actor.kind === 'worker') {
    input.releaseWorker();
    await removeWorkerSession(input.sessionId);
  }
  if (input.turnReuseReceiptPrepared) await finishReuseReceipt(uid, turn, input.sessionId, input.rootCognitionFence);
  if (input.persistedMsg) emitTurnSignals(uid, turn, input.persistedMsg, input.skillBuffer);
  if (actor.kind === 'commander' && item.fromActorId === USER_ID) {
    try {
      if ((await readState(uid, cid)).orchestration_ledger?.status === 'interrupted') {
        await clearOrchestrationLedger(uid, cid);
      }
    } catch (error) {
      log.warn('interrupted ledger cleanup failed', { cid: maskId(cid), error: logErrorRef(error) });
    }
  }
  return collectResumes(uid, turn, input);
}

export async function recordTurnStats(uid: string, turn: FinishedTurn, input: {
  turnStartedAt: number;
  actorRunStatus: AgentRunStatus;
  outcome: TurnOutcome;
  activityEvents: number;
  hasForm: boolean;
  createdAgents: number;
  createdSkills: number;
  produced: number;
}) {
  const { actor, item, cid, aborted, errText } = turn;
  const stats = {
    duration_ms: Math.max(0, Date.now() - input.turnStartedAt),
    status: input.actorRunStatus, aborted, errored: !!errText,
  };
  try {
    if (actor.kind === 'agent') await agentsFeat.recordAgentRuntimeStats(uid, actor.id, stats);
    if (actor.kind === 'commander' && !item.nested) await commanderRuntimeStats.recordCommanderRuntimeStats(stats, uid);
  } catch (error) {
    log.warn('turn runtime stats record failed', { cid: maskId(cid), actor: maskId(actor.id), error: logErrorRef(error) });
  }
  log.info('turn-end', {
    cid: maskId(cid), actor: maskId(actor.id), ...stats, outcome: input.outcome.kind,
    events: input.activityEvents, form: input.hasForm, created_agents: input.createdAgents,
    created_skills: input.createdSkills, produced: input.produced,
  });
}

export function scheduleTurnAudits(uid: string, turn: FinishedTurn, input: {
  external: boolean;
  receptionTurn: boolean;
  turnLearningDenied?: boolean;
  isPersonalRoot: boolean;
  rulePointerAccountFence: () => void;
  rootCognitionFence?: () => void;
  invokedSkillIds: ReadonlySet<string>;
  processItems: ProcessItem[];
  turnFailureKind?: GroupMessageFailureKind;
  outcome: TurnOutcome;
  markdownStandingItems: readonly { recordId: string }[];
  turnL2ReadRecordIds: string[];
  rootTaskTracking: boolean;
  agentRunTimingData?: Record<string, unknown>;
  turnFinalCandidates: string[];
  workingText: string;
}) {
  const { actor, item, cid, aborted, errText } = turn;
  const { external, receptionTurn, turnLearningDenied, isPersonalRoot, rulePointerAccountFence, rootCognitionFence, invokedSkillIds,
    processItems, turnFailureKind, outcome, markdownStandingItems, turnL2ReadRecordIds, rootTaskTracking,
    agentRunTimingData, turnFinalCandidates, workingText } = input;
  const isCommander = actor.kind === 'commander';
  if (item.fromActorId !== USER_ID || item.internalControl || item.tap || item.nested) return;
  // 轻量 RunTrace（非阻塞）：沉淀主对话（Commander 与 PersonalRoot）的工具失败/重试、本轮常驻/读取本体、调用技能。
  if (
    !external
    && !receptionTurn
    && !turnLearningDenied
    && (isCommander || isPersonalRoot)
    && !item.originAutoTaskId
  ) {
    rulePointerAccountFence();
    rootCognitionFence?.();
    const traceSkillIds = [...invokedSkillIds];
    void import("../kstar/run-trace-store")
      .then(({ appendRunTrace, summarizeProcessToolSignals }) => {
        const signals = summarizeProcessToolSignals(processItems);
        return appendRunTrace(uid, {
          schemaVersion: 1,
          ownerId: uid,
          id: `rt-${item.turnId}`,
          kind: 'turn',
          cid,
          turnId: item.turnId,
          ts: new Date().toISOString(),
          actorId: actor.id,
          status: aborted ? 'cancelled' : (errText || turnFailureKind || (outcome.kind === 'persist' ? outcome.failureKind : undefined) ? 'failed' : 'completed'),
          toolTotal: signals.toolTotal,
          ...(signals.toolFailures.length ? { toolFailures: signals.toolFailures } : {}),
          ...(signals.toolRetries.length ? { toolRetries: signals.toolRetries } : {}),
          ...(markdownStandingItems.length ? { ontologyStandingIds: markdownStandingItems.map((entry) => entry.recordId) } : {}),
          ...(turnL2ReadRecordIds.length ? { ontologyReadIds: turnL2ReadRecordIds } : {}),
          ...(traceSkillIds.length ? { skillInvokedIds: traceSkillIds } : {}),
        });
      })
      .catch(() => undefined);
  }
}
