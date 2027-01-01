import { forwardToMainBot, isMainBotConversationId, MAIN_BOT_HANDOFF_NOTE_DESCRIPTION, mainBotRoster, withGroupHistory, recordMainBotDelegationFinish, recordMainBotDelegationStart } from '../main_bot';
import type { RunExecutionConfig } from './run_store';
import type { MembersFile } from './state';
import { taskLearningMetadata, type TaskLearningMetadata } from '../cogseed_backend/types';
import {
  isShellOutputAccountCurrent,
  recordShellOutput,
  type ShellOutputProducer,
} from '../cogseed_backend/shell-output-replay';
/**
 * MessageBus — the actor / message-passing core of group chat.
 *
 * One bus instance per process. Per-cid state holds:
 *   - queues       : per-actor FIFO of inbound messages
 *   - workers      : holds one entry — the conversation's top-level turn
 *                    runtime (single FIFO inbox).
 *   - listeners    : IPC stream subscribers for that conversation
 *
 * The runtime is lazy: `enqueue` calls `ensureRuntime(cid)` which spins the
 * loop on first use. Every top-level turn (user→commander, user→agent) runs
 * through it serially; the target actor rides on each queued item. Dispatch
 * fan-out happens in-process inside a turn (`runNestedDispatch`), not via
 * concurrent peer workers.
 *
 * Routing: bus only ever routes based on the resolved `to[]` from
 * `router.resolveRecipients`. Messages with `user` in `to[]` are written
 * to the group jsonl + emitted to listeners but never enqueue-d (the user
 * is the human; UI is the only consumer).
 */

import type { AgentTool, ToolContext } from "#core-agent";
import { gatewayInputForm, resolveGatewayWorkingDir } from './gateway-workspace';
import {
  filterEnqueueRecipients,
  resolveDispatchTarget,
  resolveEnqueueRecipients,
  resolveRequestedResponderId,
} from "./enqueue-recipients";
import { escapeHtmlForBubble } from './commander-containers';
import { applyTurnReplyControls } from './turn-reply-controls';
import {
  _toolError, _toolJson, buildAutoTasksListTool, buildMarketplaceSearchTool, buildMarketplaceInstallTool,
  buildSkillSearchTool, buildSetConflictStatusTool, buildResolveConflictTool,
} from "./commander-tools";
import { prepareMessageRecall, recordInvokedSkillUsage, settleVisibleRecall, settleTurnRecall } from './turn-recall';
import { decideTurnDelivery, resolveDeliveryBoundary, stageTurnMessage, visibleDelivery } from './turn-delivery';
import { validateParentInvocationBinding, type P3394ParentInvocationBinding } from '../p3394_bridge/outbound-outbox';
import type { ChatResolvedRuntime } from '../../model/client';
import { nativeTurnObservers } from './turn-model-observers';
import { buildKstarForecastTool } from "./kstar-forecast-tool";
import { settleAfterDelivery, recordTurnStats, scheduleTurnAudits } from './turn-settlement';
import { projectActorRunTerminal, resolveTurnOutcome, durableRunOutcome, actorTurnOutcome } from "./turn-terminal";
import {
  buildTaskTerminalAuditEvent, buildTaskTerminalAuditSnapshot, projectProcessEventEnvelope,
  type TaskTerminalEvent, type TaskTerminalStatus,
} from "./execution-event-projection";

import { p3394ProtocolProcessItem, _p3394SenderEpochStore } from './p3394-admission';
export { _setP3394ControllerForTest } from './p3394-admission';
import { normalizeDispatchKStar, kstarDecisionRecord, OriginalKstarSource, invalidateOriginalKstarSource, prepareOriginalKstarSource, latchOriginalKstarControlAttempt, originalKstarFinalResolution, _recordTaskRunKstarProvenance, _captureCurrentTaskRunKstarProvenance, createKstarTaskSource, guardKstarPrivilegedDispatch, ensureKstarTaskForDispatch, _kstarForecastProvenance, type KstarTaskSource, retainKstarReuseTurnIds } from './kstar-entry';
export { createKstarTaskSource } from './kstar-entry';
import { createLogger } from "../../logger";
import { logErrorRef, maskId } from "../../util/log-redact";
import { dispatchSlots, fileEditLock, sessionLock } from "../../util/locks";
import {
  canonicalizePath,
  isFileSystemCaseSensitive,
  isPathAllowed,
} from "../../util/path-sandbox";
import {
  appendJsonlAtomic,
  appendJsonlByIdIdempotent,
  genId12,
  nowIso,
  readJsonl,
  readJsonlIdMatches,
  findJsonlRecord,
  rewriteJsonlRecords,
  safeId,
} from "../../storage";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from 'node:util';
import * as path from "node:path";
import {
  _firstNonBlankText,
  buildActiveSharedTaskContextBlock,
  buildSpaceBuilderSystemPrompt,
  buildCommanderSystemPrompt,
  buildAgentsIndexBlock,
  buildAgentInGroupSystemPrompt,
  appendLanguageDirective,
  renderPromptWithSharedRules,
} from './bus-prompts';
import { _guardSequentialPlanBeforeStart, gateNestedAgentWake, pendingWakeToolResult } from './bus-dispatch-guards';
import { messageForVisibility, projectedProducedFiles } from './bus-message-projection';
import type {
  GroupEvent, GroupListener, ActiveTurn, QueueItem, TurnAbortSource, WorkerState, CidState,
  TaskRunState, TaskTerminalListener, TurnExecutionConfig,
} from './bus-runtime-types';
import type { ActorTurnResult, NestedDispatchOutcome } from './bus-turn-types';
export type { ActorTurnResult, NestedDispatchOutcome } from './bus-turn-types';
import { escapeXmlText, nestedAbortMessage } from './bus-nested-outcomes';
import { workflowAttemptInputForActor, readLifecycleAttemptStep, reconcileNestedDispatchAttempt } from './bus-nested-attempt-ledger';
import { nestedDispatchLifecycleFailureOutcome, runNestedDispatchAttemptLifecycle } from './bus-nested-attempt-lifecycle';
import { assertEnqueueCurrent, releasePendingEnqueue, composeEnqueuedMessage, _normalizeUseSelections, rewriteRecipientMentions } from './bus-enqueue-admission';
import { _enqueueBody, type EnqueueBodyRuntime } from './bus-enqueue-body';
import { validateRecipients, classifyRecipientRuntimes, resolveExternalRecipientScope, resolveSliceOnlyExternalScope, projectMessageForRecipientBoundary, _authoritativeExternalScope, _actorTurnIsExternal } from './bus-enqueue-scope';
import { enqueueHostMessage, type EnqueueHostRuntime } from './bus-enqueue-host';
import { runActorTurn as runActorTurnWithRuntime, type ActorTurnRuntime, type CoordinatorTurnContext } from './bus-actor-turn-entry';
import { dispatchBackendFollowup as dispatchBackendFollowupImpl, startNativeFollowup, _setInteractiveFollowupStarterForTest, type FollowupRuntime } from './bus-enqueue-followup';
export { dispatchBackendFollowup } from './bus-enqueue-followup';
export { _setInteractiveFollowupStarterForTest } from './bus-enqueue-followup';
import { publishDispatch, type PublishDispatchRuntime } from './bus-enqueue-publish';
export { publishDispatch } from './bus-enqueue-publish';
export { classifyRecipientRuntimes, validateRecipients } from './bus-enqueue-scope';
import { resolveSourceExecConfig } from './bus-enqueue-delivery';
export { resolveSourceExecConfig } from './bus-enqueue-delivery';
import { appendMain } from './bus-message-store';
import { appendProjectedProcessEventWithRuntime, emitBackendToolOutputWithRuntime, type ProjectedGroupProcessInput, type ProjectedEventRuntime } from './bus-projected-events';
import { appendProjectedAgentMessageWithRuntime, appendProjectedUserTaskMessageWithRuntime, enqueueActorReportIfOwed as enqueueActorReportIfOwedWithRuntime, type ProjectedAgentMessageInput, type ProjectedUserTaskMessageInput, type ProjectedMessageRuntime } from './bus-projected-messages';

const projectedEventRuntime: ProjectedEventRuntime = {
  emit, syncStateStatus: _syncStateStatus, recordTaskRunOutcome: _recordTaskRunOutcome,
};

const projectedMessageRuntime: ProjectedMessageRuntime = {
  emit, syncStateStatus: _syncStateStatus, recordTaskRunOutcome: _recordTaskRunOutcome, enqueue,
  broadcast: (info) => { if (!messageBroadcaster) return; try { messageBroadcaster(info); } catch { /* UI listener cannot fail delivery. */ } },
};

export function appendProjectedAgentMessage(input: ProjectedAgentMessageInput): Promise<GroupMessage | null> {
  return appendProjectedAgentMessageWithRuntime(input, projectedMessageRuntime);
}

export function appendProjectedUserTaskMessage(input: ProjectedUserTaskMessageInput): Promise<GroupMessage | null> {
  return appendProjectedUserTaskMessageWithRuntime(input, projectedMessageRuntime);
}

function enqueueActorReportIfOwed(uid: string, cid: string, runId: string | undefined, actorId: string, actorName: string): Promise<void> {
  return enqueueActorReportIfOwedWithRuntime(uid, cid, runId, actorId, actorName, projectedMessageRuntime);
}


/** Projection-only live event. See bus-projected-events.ts. */
export async function appendProjectedProcessEvent(input: ProjectedGroupProcessInput): Promise<void> {
  return appendProjectedProcessEventWithRuntime(input, projectedEventRuntime);
}

/** Match the backend turn's shell output. See bus-projected-events.ts. */
export function emitBackendToolOutput(
  uid: string, event: Extract<GroupEvent, { type: 'tool.output' }>, producer?: ShellOutputProducer,
): void {
  emitBackendToolOutputWithRuntime(uid, event, producer, projectedEventRuntime);
}
import { runCoordinatedNestedDispatch } from './bus-nested-coordinator';
import {
  abortSourceFromSignal, buildWorkerErrorPayload, buildWorkerResultPayload,
  completeNestedDispatchOutcome, buildNestedAbortOutcome, rejectNestedResult,
  uncertainNestedDispatchOutcome,
} from './bus-nested-outcomes';
export { _setNestedDispatchOutcomeObserverForTest } from './bus-nested-outcomes';
export type {
  GroupEvent, GroupListener, ActiveTurn, QueueItem, TurnAbortSource, WorkerState, CidState,
  TaskRunState, TaskTerminalListener, TurnExecutionConfig,
} from './bus-runtime-types';
import { _cids, cidKey, getOrInitCid, activeTurnsForState, isQuiescent, readAssistantBusActivity, hasActiveWork, runtimeSnapshot } from './bus-runtime-state';
import { runWorkerLoop } from './bus-worker-loop';
import { runNestedDispatch, type NestedDispatchDeps } from './bus-nested-dispatch';

const nestedDispatchDeps: NestedDispatchDeps = {
  admitActorExecution, checkNestedAdmission, emitStateChanged, hasUncertainSubmission,
  prepareNestedWorker, resolveNestedAgent, runActorTurn,
};
export {
  isQuiescent, readAssistantBusActivity, hasActiveWork, runtimeSnapshot,
} from './bus-runtime-state';
export { projectedProducedFiles } from './bus-message-projection';
export {
  _buildActiveSharedTaskContextBlockForTest, _renderPromptWithSharedRulesForTest,
  _buildAgentsIndexBlockForTest, _resolveAgentInputsForRuntimeForTest,
  _buildOutputFormatHintForTest, _buildPlanInteractionHintForTest,
} from './bus-prompts';
import * as fs from "node:fs";

import {
  Actor,
  COMMANDER_ID,
  USER_ID,
  RESERVED_IDS,
  actorSessionId,
  ensureAgentMember,
  readMembers,
  seedReservedActors,
  setStatus,
  markInFlight,
  readState,
  transitionStatus,
  touchActivity,
  setOrchestrationLedger,
  markOrchestrationInterrupted,
  takeOrchestrationLedgerForForm,
  abortConversationRoutingState,
} from "./state";
import type { StateFile } from "./state";
import { settledReplyMetrics } from "./turn-execution-policy";
import {
  GroupMessage,
  appendVisible,
  appendVisibleStrict,
  isVisibleTo,
  ensureProjectedSlices,
  projectMessageForActorSlice,
  readSlice,
  modelHistoryText,
  type ChatUseSelection,
  type ChatMessageReference,
  type GroupMessageFailureKind,
  type GroupMessageMetrics,
  type MarketplaceInstallRequest,
  type RecallFallbackInfo,
  type RecallMessageCitation,
  type WakeRequestSummary,
} from "./visibility";
import type { ConversationSpaceMove } from "./conversation-space-change";
import { formatImportedBackground, parseSeedModelText } from "../session_import/task-context";
import type { RunRecord, RunKstarProvenanceResolutionV1 } from "./run_store";
import {
  buildSharedContextSummaryFromContext,
  blockingGateForGroupChatRun,
  readActiveCollaborationState,
  readActiveWorkflowRun,
  readCollaborationSnapshot,
  prepareNestedDispatchStep,
  prepareWorkflowStepForRetry,
  checkPreparedNestedDispatchStepDependencies,
  beginWorkflowStepAttempt,
  finishWorkflowStepAttempt,
  startPreparedNestedDispatchStep,
  finishNestedDispatchStep,
  settleNestedDispatchAbort,
  settleNestedDispatchInfrastructureFailure,
  type PreparedNestedDispatchStep,
  type WorkflowAttemptFailureCode,
  type WorkflowStep,
  type FinishWorkflowStepAttemptInput,
} from "./collaboration";
import {
  parseMentions,
  buildMention,
  startsWithProviderCalls,
  ChatFormPayload,
  decodeSubmission,
} from "./router";
import * as skillsFeat from "../skills";
import * as planExecutor from "./plan_executor";
import { createTurnReview, outputReviewReason } from './turn-review';
import { createSegmentOutputs, existingProducedFiles, createNativeOutputCallbacks } from './segment-outputs';
import { TurnReply } from './turn-reply';
import { GroupSteering } from './group-steering';
import { accessSteeringDraft, captureSteeringAccess, reconcileSteeringReceipts, steeringReceiptStore } from './steering-receipts';
import { matchesStableMessage, prepareSegment, startReplay } from './turn-replay';
import {
  userAgentsDir,
  userMarketplaceAgentsDir,
} from "../../paths";
import {
  chatAttachmentDirForConversation,
  conversationLayout,
} from "../../util/project-layout";
import { cachedConversationSpace } from "../chat_attachments";
import * as agentsFeat from "../agents";
import {
  continueGovernedAgentBuilderFlow,
} from "./agent-builder-governed-flow";
import {
  groupChatTaskBridge,
  type GroupChatTaskBridge,
  type GroupChatFormTaskOwner,
} from "../cogseed_backend/group-chat-task-bridge";
import { shouldUseRuntimeFollowup } from "../cogseed_backend/followup-routing";
import { isCogSeedFollowupNotRuntimeOwnedError } from "../cogseed_backend/followup-errors";

import { prepareAgentTools, preparePersonalRootPrompt, roleReadRoots } from './turn-role-tools';
import { createNativeStream } from './turn-stream';
import { prepareTurnWorkspace } from './turn-workspace';
import { prepareTurnInput, escapeXmlAttr } from './turn-input';
import { prepareNativeModel } from './turn-model';
import type { AgentRunStatus } from "../agent_runtime_stats";
import {
  probeProcessLiveness,
  startTurnLeaseMonitor,
  type TurnLeaseMonitor,
} from "./coordinator_runtime";
import {
  nextRecoveryAction,
  selectFallbackAgent,
} from "./coordinator_recovery";
import {
  CoordinatorAccessAdmission,
  type CoordinatorAccessRequest,
} from "./coordinator_admission";
import { buildRetryResumeModelText } from "./retry_resume";
import * as HubContentStatus from '../../../shared/hub-content-status';
import { isAgentEnabled, readDisabledSets } from "../component_enabled";
import { selectVisibleProducedFiles } from "../produced_files";
import {
  buildLanguageDirective,
  descriptionLang,
  normalizeLang,
  t,
} from "../../i18n";
import { getLanguage, getUiLanguage } from "../config";
import {
  createSkillTurnBuffer,
  onUserMessage,
} from "../expert_signals/turn_hooks";
import {
  compactPromptDescription,
  listSkillSpecsForUser,
} from "../../model/core-agent/skill-registry";
import { buildRuntimeDatetimeBlock } from "../../prompts/runtime_context";
import {
  MEMBER_SCOPE_TEMPLATE, sequentialViolationMessage, verifySequentialStepStart,
} from "./member_scope";
import {
  composeLlmTurnPayload, referenceAttachmentReadRoots as _referenceAttachmentReadRoots,
} from './turn-model-context';
export { primeScopeAgentNames } from './turn-model-context';
import { admitPreparedActorExecution } from './actor-execution-admission';
import { evaluateWake, listWakeRequests } from "../p3394/wake-service";
import { allowLegacyGroupChatFormalAgentExecutorForTest, allowLegacyRunWorkerTestRoutes } from "../p3394/execution-boundary";
import { type KStarDecisionRecord } from '../kstar/dispatch-decision';
import { evaluateRecallAssetRuntimeEligibility } from "../cognition/asset-read-filter";
import {
  appendCoordinatorProcessItem, appendProcessItem, mergeProcessTrail,
  recordGatewayProcess,
  runtimeProcessItem, type ProcessEvent, type ProcessItem,
} from './turn-process';
import { prepareTurnCognition } from './turn-cognition';
import { prepareActorContext as prepareActorContextImpl, type PrepareActorContextRuntime } from './bus-turn-preparation';
import { prepareActorRole as prepareActorRoleImpl, selectedSkillRefs, type PrepareActorRoleRuntime } from './bus-turn-role';
import { readAbilityAsset } from "../cognition/asset-service";
import {
  createProcessCollector,
  type ProcessCollector,
} from "../chat_events/process-persist";
import type { AssetRuntimeContext } from "../cognition/runtime-eligibility";
import { withAssistantLifecycleAdmission } from '../assistant_lifecycle/admission';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';
import type { AssistantDeleteImpact } from '../assistant_lifecycle/types';
import {
  BusRecoveryRuntime,
  recoverOwedRunContinuation as recoverOwedRunContinuationImpl,
  recoverPersistedUserDispatch as recoverPersistedUserDispatchImpl,
  recoverNativeFormResult as recoverNativeFormResultImpl,
  completeNativeFormTurn as completeNativeFormTurnImpl,
  enqueueOrchestrationResumeFromAgent as enqueueOrchestrationResumeFromAgentImpl,
} from './bus-recovery';
import {
  type RunSettlementRuntime,
  recordMemberRunTurnResult as recordMemberRunTurnResultImpl,
} from './bus-run-settlement';
import {
  type BusStopRuntime,
  abort as abortWithRuntime,
} from './bus-stop';
import {
  type RecoverPersistedUserDispatchInput,
  type PersistedUserDispatchRecoveryDisposition,
  type RecoverPersistedUserDispatchResult,
  stableRecoveredTaskRunId,
  recoverPersistedDispatchReuseTurnIds,
  recoverPersistedDispatchKstarProvenance,
  readRecoverySource,
} from './dispatch-recovery';
import {
  _unwrapLlmTurnPayload,
  _clipForOrchestration,
  HANDOFF_SETTLEMENT_INVARIANT,
  finalizeHandoff,
} from './handoff-finalization';
import {
  type AbortRunOptions,
  blockMemberRemovedDependents,
  persistScopedStop,
  stopConversationRuns,
  cancelConversationSessions,
  cancelRunTasks,
} from './run-stop';
export {
  type RecoverPersistedUserDispatchInput,
  type PersistedUserDispatchRecoveryDisposition,
  type RecoverPersistedUserDispatchResult,
} from './dispatch-recovery';
export {
  _setHandoffStateHooksForTest,
  _setBeforeHandoffStateCommitForTest,
  _setAfterHandoffStateCommitForTest,
  _setBeforeHandoffResumeEnqueueForTest,
} from './handoff-finalization';
export { type AbortRunOptions } from './run-stop';

export { originalExternalOutputRequiresLiveProcessing } from './turn-reply-controls';
export type { TaskTerminalEvent, TaskTerminalStatus } from "./execution-event-projection";
export {
  _modelSupportsThinkingByDefault, _isDeepSeekOfficialBaseUrl, _targetsDeepSeekOfficialApi, _declaredReasoningLevelsFor,
} from './turn-model';
export { mergeProcessTrail, processItemsAreRoutingOnly, _redactDispatchToolResult } from './turn-process';

const log = createLogger("group_chat.bus");

/** Notification a persisted group-chat message sends to the app shell
 *  (renderer push, tests). Fired after `appendVisible`, so receivers can
 *  re-read conversation state from disk. */
export interface GroupChatMessageBroadcast {
  uid: string;
  cid: string;
  /** New message id. Omitted for an in-place revision so renderer reload
   * cannot be suppressed by its recently-rendered message-id tracker. */
  msgId?: string;
  /** Existing deterministic row that was revised or durably repaired. */
  revisionOf?: string;
  /** The persisted message reports a host-owned conversation space change. */
  spaceChanged?: true;
  from: string;
  turnEnd: boolean;
}

type GroupChatMessageBroadcaster = (info: GroupChatMessageBroadcast) => void;

let messageBroadcaster: GroupChatMessageBroadcaster | null = null;

/** Register the desktop push hook (IPC layer calls this at boot). Passing
 *  null detaches (used by tests to isolate). */
export function setGroupChatMessageBroadcaster(fn: GroupChatMessageBroadcaster | null): void {
  messageBroadcaster = fn;
}











function decodeXmlAttr(value: string): string {
  return value
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseXmlAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    attrs[m[1]] = decodeXmlAttr(m[2] ?? m[3] ?? "");
  }
  return attrs;
}

function _normaliseSkillMentionText(s: string): string {
  return String(s || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}



function _hasSkillUseIntent(text: string): boolean {
  return /(?:使用|调用|運行|运行|执行|use|run|call|execute)/i.test(text);
}

async function _findDisabledSkillUseRequest(
  uid: string,
  text: string,
  selections?: readonly ChatUseSelection[],
): Promise<{ id: string; name: string; hubDisabled: boolean } | null> {
  const selected = new Set(selectedSkillRefs(selections));
  if (!_hasSkillUseIntent(text) && !selected.size) return null;
  let skills: skillsFeat.SkillListing[];
  try {
    // develop 新版：listSkills() 的每一项自带 enabled 与 marketplace 来源，
    // 因此不再需要单独取 disabled 集合过滤（creator 侧的旧写法已由它取代）。
    skills = await skillsFeat.listSkills();
  } catch (err) {
    log.warn(
      `disabled skill request scan failed uid=${uid}: ${(err as Error).message}`,
    );
    return null;
  }
  const haystack = _normaliseSkillMentionText(text);
  for (const skill of skills) {
    const hubDisabled = skill.source === 'marketplace' && HubContentStatus.isHubContentDisabled(skill);
    if (skill.enabled !== false && !hubDisabled) continue;
    if (selected.has(skill.id)) return { id: skill.id, name: skill.name, hubDisabled };
    const needles = [skill.id, skill.name]
      .map((s) => _normaliseSkillMentionText(s))
      .filter((s, idx, arr) => s.length >= 2 && arr.indexOf(s) === idx);
    if (needles.some((needle) => haystack.includes(needle))) {
      return { id: skill.id, name: skill.name || skill.id, hubDisabled };
    }
  }
  return null;
}

// Per-turn tool-round budgets (commander 120 / named agent 100 / else schema
// default) live in ./actor-budgets so they are unit-testable and can't drift.

// ── Listener events (mirror the IPC streamEvents shape) ─────────────────

/**
 * Per-cid state is shared through a global Symbol so CJS and ESM loaders use
 * the same queues, workers and listeners. Separate module-local Maps would
 * make enqueue and dropConv operate on different conversation state.
 *
 * The first instance's Map stays authoritative. New cross-conversation state
 * that must agree across loaders must use the same shared-registry pattern.
 */
const _TASK_TERMINAL_LISTENERS_KEY = Symbol.for(
  "cogseed.group_chat.bus.task_terminal_listeners",
);
const _taskTerminalListeners: Set<TaskTerminalListener> = ((globalThis as any)[
  _TASK_TERMINAL_LISTENERS_KEY
] ??= new Set<TaskTerminalListener>());

let _enqueueAdmissionGateForTest: (() => Promise<void>) | null = null;
let _actorTurnPreBodyHookForTest:
  ((state: CidState, actor: Actor, item: QueueItem) => Promise<void>) | null =
  null;
let _finishNestedDispatchStepForTest: typeof finishNestedDispatchStep | null =
  null;


type BackendConversationCanceller = (userId: string, conversationId: string) => Promise<unknown>;
let _backendConversationCancellerForTest: BackendConversationCanceller | null = null;
let _groupChatTaskBridgeForTest: GroupChatTaskBridge | null = null;
let _beforeQueueDispatchForTest: (() => void | Promise<void>) | null = null;

export function _setEnqueueAdmissionGateForTest(
  gate: (() => Promise<void>) | null,
): void {
  _enqueueAdmissionGateForTest = gate;
}

export function _setActorTurnPreBodyHookForTest(
  hook:
    ((state: CidState, actor: Actor, item: QueueItem) => Promise<void>) | null,
): void {
  _actorTurnPreBodyHookForTest = hook;
}

export function _setFinishNestedDispatchStepForTest(
  finish: typeof finishNestedDispatchStep | null,
): void {
  _finishNestedDispatchStepForTest = finish;
}



export function _setBackendConversationCancellerForTest(
  canceller: BackendConversationCanceller | null,
): void {
  _backendConversationCancellerForTest = canceller;
}

export function _setGroupChatTaskBridgeForTest(bridge: GroupChatTaskBridge | null): void {
  _groupChatTaskBridgeForTest = bridge;
}

export function _setBeforeQueueDispatchForTest(
  hook: (() => void | Promise<void>) | null,
): void {
  _beforeQueueDispatchForTest = hook;
}

export function observedTaskBridge(): GroupChatTaskBridge {
  return _groupChatTaskBridgeForTest || groupChatTaskBridge;
}

function trackBackgroundWrite(
  state: CidState,
  work: Promise<void>,
  label: string,
): void {
  let tracked!: Promise<void>;
  tracked = work
    .catch((err) => {
      log.warn(`${label} failed cid=${state.cid}: ${(err as Error).message}`);
    })
    .finally(() => state.backgroundWrites.delete(tracked));
  state.backgroundWrites.add(tracked);
}

/** Publish an already-committed routing change through the existing bus only.
 * This does not enqueue work or change running/idle status. */
export async function notifyConversationRoutingChanged(uid: string, cid: string): Promise<void> {
  await emitStateChanged(getOrInitCid(uid, cid));
}

export function subscribe(
  uid: string,
  cid: string,
  listener: GroupListener,
): () => void {
  const s = getOrInitCid(uid, cid);
  const activatesConversation = s.listeners.size === 0;
  s.listeners.add(listener);
  if (activatesConversation) {
    trackBackgroundWrite(
      s,
      Promise.resolve().then(() => _finalizeMemberRunsIfQuiescent(s)),
      'conversation activation run reconciliation',
    );
  }
  return () => {
    s.listeners.delete(listener);
  };
}

/** Subscribe to privacy-safe conversation-run terminal events. The registry is
 * global-symbol backed for the same dual-loader reason as `_cids` above. */
export function subscribeTaskTerminals(
  listener: TaskTerminalListener,
): () => void {
  _taskTerminalListeners.add(listener);
  return () => {
    _taskTerminalListeners.delete(listener);
  };
}

function _recordTaskRunOutcome(
  state: CidState,
  status: TaskTerminalStatus,
): void {
  const run = state.taskRun;
  if (!run) return;
  // Preserve the most actionable outcome when multiple top-level recipients
  // finish in the same user-triggered run. An explicit stop always wins.
  const rank: Record<TaskTerminalStatus, number> = {
    completed: 1,
    failed: 2,
    waiting_input: 3,
    cancelled: 4,
  };
  if (!run.status || rank[status] >= rank[run.status]) run.status = status;
}

function _recordTaskRunReuseTurn(state: CidState, turnId: string): void {
  const run = state.taskRun;
  if (!run) return;
  const retained = retainKstarReuseTurnIds([...(run.reuseTurnIds || []), turnId]);
  run.reuseTurnIds = retained.reuseTurnIds;
  if (run.reuseTurnIdsTruncated || retained.truncated) run.reuseTurnIdsTruncated = true;
}



/** Strict ORIGINAL source preparation. No latest-lifecycle fallback and no
 * recover/reconcile/write. A missing referent is not a genuine empty source. */




/** Called only by the existing formal message owner, after its exact result
 * row and actor settlement. Freeze scalar facts, never aggregate lastMessageId. */




async function rewriteRunSummaryRecord(
  file: string,
  replacement: GroupMessage,
  runId: string,
): Promise<void> {
  const rewritten = await rewriteJsonlRecords<GroupMessage>(file, (records) => {
    let replaced = 0;
    const next = records.map((record) => {
      if (record.id !== replacement.id) return record;
      replaced += 1;
      if (record.run_summary?.run_id !== runId) {
        throw new Error(`run summary message id conflict: ${replacement.id}`);
      }
      return replacement;
    });
    return replaced === 1 ? next : null;
  });
  if (rewritten.ok === false) {
    throw new Error(`run summary rewrite failed: ${rewritten.error}`);
  }
}

async function projectRunSummaryMessage(
  state: CidState,
  runId: string,
  messageId: string,
  runSummary: NonNullable<GroupMessage['run_summary']>,
  sourceActorId = COMMANDER_ID,
): Promise<void> {
  const layout = conversationLayout(state.uid, state.cid);
  let projected!: GroupMessage;
  let created = false;
  await fileEditLock(layout.messageFile).runExclusive(async () => {
    const matching = await readJsonlIdMatches<GroupMessage>(layout.messageFile, messageId);
    if (matching.length > 1) {
      throw new Error(`duplicate run summary message id: ${messageId}`);
    }
    const existing = matching[0];
    if (existing && existing.run_summary?.run_id !== runId) {
      throw new Error(`run summary message id conflict: ${messageId}`);
    }
    projected = existing
      ? {
          ...existing,
          from: sourceActorId,
          to: [USER_ID],
          text: '',
          run_id: runId,
          run_summary: runSummary,
        }
      : {
          id: messageId,
          ts: nowIso(),
          from: sourceActorId,
          to: [USER_ID],
          text: '',
          run_id: runId,
          run_summary: runSummary,
        };
    if (!existing) {
      await appendMain(state.uid, state.cid, projected, {
        senderKind: sourceActorId === COMMANDER_ID ? 'commander' : 'agent',
        senderId: sourceActorId,
        agentIds: sourceActorId === COMMANDER_ID ? [] : [sourceActorId],
      });
      created = true;
    } else if (JSON.stringify(existing) !== JSON.stringify(projected)) {
      await rewriteRunSummaryRecord(layout.messageFile, projected, runId);
    }
  });

  await seedReservedActors(state.uid, state.cid, layout.projectId);
  const members = await readMembers(state.uid, state.cid, layout.projectId);
  const candidateActorIds = Array.from(new Set([
    COMMANDER_ID,
    ...members.actors.map((actor) => actor.id),
  ]));
  for (const actorId of candidateActorIds) {
    if (actorId === USER_ID || !isVisibleTo(actorId, projected)) continue;
    const sliceFile = layout.visibilityFile(actorId);
    await fileEditLock(sliceFile).runExclusive(async () => {
      const matching = await readJsonlIdMatches<GroupMessage>(sliceFile, messageId);
      if (matching.length > 1) {
        throw new Error(`duplicate run summary slice message id: ${messageId}`);
      }
      const existing = matching[0];
      if (existing && existing.run_summary?.run_id !== runId) {
        throw new Error(`run summary slice message id conflict: ${messageId}`);
      }
      if (existing) {
        if (JSON.stringify(existing) !== JSON.stringify(projected)) {
          await rewriteRunSummaryRecord(sliceFile, projected, runId);
        }
        return;
      }
      await appendVisibleStrict(
        state.uid,
        state.cid,
        projected,
        [actorId],
        layout.projectId,
      );
    });
  }

  if (messageBroadcaster) {
    try {
      messageBroadcaster(created
        ? {
            uid: state.uid,
            cid: state.cid,
            msgId: messageId,
            from: sourceActorId,
            turnEnd: false,
          }
        : {
            uid: state.uid,
            cid: state.cid,
            revisionOf: messageId,
            from: sourceActorId,
            turnEnd: false,
          });
    } catch {
      // Desktop refresh is best-effort after every durable projection has
      // succeeded; a broken window listener must not strand the outbox.
    }
  }
  emit(state, { type: created ? 'message' : 'run_summary_updated', cid: state.cid, msg: projected });
}

async function _reconcileRootWorkflowWithoutBlockingRun(state: CidState, runId?: string): Promise<void> {
  const { captureSessionAccountGuard } = await import('../../model/core-agent/session-store');
  const account = captureSessionAccountGuard(state.uid);
  try {
    await (await import('./collaboration')).reconcileCompletedRootWorkflow(state.uid, state.cid, runId);
  } catch (error) {
    // Workflow repair is independently retryable. It must not strand an
    // otherwise valid Run summary/terminal, but an account switch still fences
    // all subsequent settlement for the old account.
    account();
    log.warn('root workflow reconciliation deferred', {
      cid: maskId(state.cid),
      ...(runId ? { runId: maskId(runId) } : {}),
      error: logErrorRef(error),
    });
  }
  account();
}

async function _finalizeOneMemberRunIfQuiescent(state: CidState, runId: string): Promise<void> {
  if (!isQuiescent(state.uid, state.cid) || state.finalizingMemberRuns.has(runId)) return;
  state.finalizingMemberRuns.add(runId);
  const originalAggregate = state.taskRun;
  const originalSourceVersion = originalAggregate?.kstarSourceVersion || 0;
  try {
    const {
      readRun,
      recordRunActorTerminal,
      finalizeRun,
      publishPendingRunSummary,
    } = await import('./run_store');
    let before = await readRun(state.uid, state.cid, runId);
    if (!before) return;
    if(before.status==='running') {
      const protectedOriginal=await(await import('../p3394_bridge/background-recovery')).readOriginalBackgroundProtection(state.uid,state.cid,runId);
      protectedOriginal.isCurrent();
      if(protectedOriginal.taskIds.length||protectedOriginal.actorIds.length||protectedOriginal.claimIds.length)return;
    }
    if (before.status === 'running' && !before.summary
      && await (await import('./form-continuation')).hasPendingFormContinuation(state.uid, state.cid, runId)) {
      // Confirmed input can be durable before its queue admission. Quiescence
      // is not a terminal here; only an explicit replay may complete the claim.
      if (state.taskRun?.runId === runId) state.taskRun.status = 'waiting_input';
      return;
    }
    if (before.status === 'running' && !before.summary) {
      const wakes = await listWakeRequests(state.uid, state.cid).catch(() => []);
      const runWakes = wakes.filter((request) => request.dispatch_payload.run_id === runId);
      if (runWakes.some((request) => request.status === 'pending' || request.status === 'approved')) return;

      for (const request of runWakes) {
        if (request.status !== 'rejected' && request.status !== 'expired') continue;
        await recordRunActorTerminal(state.uid, state.cid, runId, request.agent_id, {
          terminal: 'blocked',
          reason: request.status === 'rejected' ? 'approval_rejected' : 'approval_expired',
          messages: 0,
          artifacts: [],
        });
      }
      before = await readRun(state.uid, state.cid, runId);
      if (!before) return;
    }

    if (state.pendingSessionStops > 0) return;
    const final = before.summary_publication
      ? before
      : await finalizeRun(state.uid, state.cid, runId);
    if ((final?.input_snapshot.personal_bot_owner_id || final?.input_snapshot.direct_delivery) && state.taskRun?.runId === runId && !state.taskRun.terminalRevoked && final.status !== 'running') {
      state.taskRun.status = durableRunOutcome(final);
    }
    const aggregate = state.taskRun, resolution = final?.kstar_provenance_resolution;
    if (aggregate?.runId === runId) {
      delete aggregate.kstarProvenanceResolution;
      if (resolution && aggregate === originalAggregate && !aggregate.terminalRevoked
        && (aggregate.kstarSourceVersion || 0) === originalSourceVersion
        && aggregate.freshPersonalRootSource && !aggregate.kstarSourceAmbiguous
        && aggregate.kstarSource?.turnId === resolution.turn_id
        && aggregate.anchorMessageId === resolution.source_message_id) {
        aggregate.kstarProvenanceResolution = Object.freeze({ ...resolution });
      }
    }
    if (!final?.summary || final.status === 'running' || !final.summary_publication) return;
    await _reconcileRootWorkflowWithoutBlockingRun(state, runId);
    if (final.summary_publication.status === 'published') {
      state.memberRunIds.delete(runId);
      if (state.memberRunId === runId) state.memberRunId = undefined;
      return;
    }

    const publicationId = final.summary_publication.publication_id;
    const published = await publishPendingRunSummary(
      state.uid,
      state.cid,
      runId,
      publicationId,
      async (current) => {
        if (current.status === 'running') {
          throw new Error(`run summary publication is not terminal: ${runId}`);
        }
        // A default message can create a bookkeeping run without dispatching
        // any actor. A coordinator run is not empty: terminal accounting adds
        // commander to actors, so only genuinely empty runs are suppressed.
        if (current.actors.length === 0) return;
        // Refresh a prior failed/blocked summary after retry. A first-pass
        // direct success needs no synthetic speaker or second reply.
        if (current.input_snapshot.direct_delivery && current.status === 'completed') {
          if (current.actors.every(actor => actor.attempts === 1)) return;
          const file = conversationLayout(state.uid, state.cid).messageFile;
          if (!(await readJsonlIdMatches<GroupMessage>(file, current.summary_publication!.message_id)).length) return;
        }

        const publication = current.summary_publication!;
        const messageId = publication.message_id;
        const actorTerminal = new Map(
          current.actors.map((actor) => [actor.agent_id, actor.terminal]),
        );
        const runSummary: NonNullable<GroupMessage['run_summary']> = {
          run_id: current.run_id,
          status: current.status,
          contributed: current.summary!.contributed,
          missing: current.summary!.missing.map((entry) => ({
            ...entry,
            ...(actorTerminal.get(entry.agent_id)
              ? { terminal: actorTerminal.get(entry.agent_id) }
              : {}),
          })),
        };
        await projectRunSummaryMessage(state, runId, messageId, runSummary, current.input_snapshot.personal_bot_root ? current.input_snapshot.personal_bot_owner_id! : COMMANDER_ID);
      },
    );
    if (published?.summary_publication?.status !== 'published') return;
    state.memberRunIds.delete(runId);
    if (state.memberRunId === runId) state.memberRunId = undefined;
  } catch (err) {
    log.warn(`member run finalization failed cid=${state.cid}: ${(err as Error).message}`);
  } finally {
    state.finalizingMemberRuns.delete(runId);
  }
}

async function _finalizeMemberRunsIfQuiescent(state: CidState): Promise<void> {
  const { captureSessionAccountGuard } = await import('../../model/core-agent/session-store');
  const account = captureSessionAccountGuard(state.uid);
  // Published Runs no longer enter the summary outbox below. Reopen still
  // repairs their exact owned workflow after a prior final-delivery crash.
  if (isQuiescent(state.uid, state.cid)) {
    await _reconcileRootWorkflowWithoutBlockingRun(state);
  }
  const { listRunIds, readRun } = await import('./run_store');
  const discovered = await listRunIds(state.uid, state.cid);
  for (const runId of discovered) {
    if (state.memberRunIds.has(runId)) continue;
    const run = await readRun(state.uid, state.cid, runId);
    if (!run) continue;
    // Host invite replies are their own visible receipt. They have no
    // worker, automatic summary publication, or implicit retry.
    if (run.input_snapshot.collaboration_invite && (!run.input_snapshot.direct_delivery
      || run.actors[0]?.reason === 'invite_not_delivered')) continue;
    const recoverableTerminalOrphan = run.status === 'running'
      && run.actors.length > 0
      && run.actors.every((actor) => actor.terminal !== 'pending');
    if (run.status === 'running' && !recoverableTerminalOrphan) continue;
    if (!run.summary || !run.summary_publication || run.summary_publication.status === 'pending') {
      state.memberRunIds.add(runId);
    }
  }
  const runIds = Array.from(state.memberRunIds);
  for (const runId of runIds) {
    account();
    await _finalizeOneMemberRunIfQuiescent(state, runId);
    // Per-run recovery errors are logged inside that finalizer. Keep the
    // account fence outside its catch so no old-account terminal is emitted.
    account();
  }
  account();
}



function _emitTaskRunTerminalIfQuiescent(
  state: CidState,
  stateFile?: StateFile,
): void {
  const run = state.taskRun;
  if (!run || run.terminalPublishing || run.terminalPublished || !isQuiescent(state.uid, state.cid)) return;
  const account = captureSessionAccountGuard(state.uid);
  const sourceVersion = run.kstarSourceVersion || 0;
  const adopted = run.kstarProvenanceResolution;
  const listeners = [..._taskTerminalListeners];
  const statusFor = (durable?: RunRecord): TaskTerminalStatus => {
    if (run.status === 'cancelled' || stateFile?.status === 'aborted' || durable?.status === 'stopped') return 'cancelled';
    if (durable) return durableRunOutcome(durable);
    const waitingForUser = stateFile?.orchestration_ledger?.status === 'waiting_for_form'
      || stateFile?.orchestration_ledger?.status === 'waiting_for_agent';
    return run.personalBotRun ? run.status || 'failed' : waitingForUser ? 'waiting_input' : run.status || 'failed';
  };
  // The original aggregate remains revocable while projection awaits. It is
  // released only at synchronous publication, never before a backend await.
  run.terminalPublishing = true;
  const publish = (durable?: RunRecord): boolean => {
    account();
    if (state.taskRun !== run || run.terminalPublished || !isQuiescent(state.uid, state.cid)) return false;
    // Reopen is not a terminal. Its original dispatcher must settle the new
    // attempt; never publish the previous snapshot over a running Run.
    if (durable?.status === 'running') return false;
    const candidate = durable?.kstar_provenance_resolution;
    const provenance = !run.terminalRevoked && !run.kstarSourceAmbiguous
      && sourceVersion === (run.kstarSourceVersion || 0)
      && adopted && candidate && isDeepStrictEqual(candidate, adopted)
      && durable?.status === 'completed' && candidate.run_id === run.runId
      && candidate.conversation_id === state.cid && candidate.source_message_id === run.anchorMessageId
      && candidate.turn_id === run.kstarSource?.turnId
      && candidate.owner_final_delivery_step_id === durable.owner_final_delivery_step_id
      ? candidate : undefined;
    const terminalSnapshot = buildTaskTerminalAuditSnapshot({
      runId: run.runId, startedAtMs: run.startedAtMs, finishedAtMs: Date.now(), status: statusFor(durable),
      ...(run.cogseedTaskId ? { cogseedTaskId: run.cogseedTaskId } : {}),
      ...(run.anchorMessageId ? { anchorMessageId: run.anchorMessageId } : {}),
      ...(run.lastMessageId ? { lastMessageId: run.lastMessageId } : {}),
      ...(run.logicalRunId ? { logicalRunId: run.logicalRunId } : {}),
      ...(run.taskId ? { taskId: run.taskId } : {}),
      ...(run.requirementId ? { requirementId: run.requirementId } : {}),
      ...(run.executionId ? { executionId: run.executionId } : {}),
      ...(run.projectionId ? { projectionId: run.projectionId } : {}),
      ...(run.forecastId ? { forecastId: run.forecastId } : {}),
      ...(run.wakeRequestId ? { wakeRequestId: run.wakeRequestId } : {}),
      ...(run.reuseTurnIds !== undefined ? { reuseTurnIds: run.reuseTurnIds } : {}),
      ...(run.reuseTurnIdsTruncated ? { reuseTurnIdsTruncated: true } : {}),
      ...(run.learningDenied ? { learningDenied: true } : {}),
      ...(provenance ? { kstarProvenanceResolution: provenance } : {}),
    });
    const event = buildTaskTerminalAuditEvent(terminalSnapshot, {
      userId: state.uid, conversationId: state.cid,
    }) as unknown as TaskTerminalEvent;
    if (event.reuse_turn_ids !== undefined) Object.freeze(event.reuse_turn_ids);
    run.terminalPublished = true;
    state.taskRun = undefined;
    // No await after the final owner read/check: freeze, release and notify
    // synchronously under that original Run lock. Subscriber work is not awaited.
    for (const listener of listeners) {
      try { listener(event); }
      catch (err) { log.warn(`task terminal listener threw: ${(err as Error).message}`); }
    }
    return true;
  };
  trackBackgroundWrite(state, (async () => {
    try {
      if (run.cogseedTaskId) {
        // A confirmed reply can reopen the root before its actor is queued.
        // Reconciling an unrelated historical Run in that gap cannot turn
        // the still-running root into a failed task and disable Stop.
        let durable: RunRecord | undefined;
        if (run.personalBotRun && !run.status) {
          durable = await (await import('./run_store')).readRun(state.uid, state.cid, run.runId) ?? undefined;
          account();
          if (!durable || durable.status === 'running' || state.taskRun !== run || !isQuiescent(state.uid, state.cid)) return;
        }
        await observedTaskBridge().finishTask({
          userId: state.uid, taskId: run.cogseedTaskId, status: statusFor(durable),
          ...(run.lastMessageId ? { messageId: run.lastMessageId } : {}),
          ...(statusFor(durable) === 'failed' ? { errorCode: 'group_chat_run_failed' } : {}),
        });
      }
      account();
      if (run.personalBotRun) {
        const { updateRun } = await import('./run_store');
        // Existing no-op owner read: no write/updated_at bump. verifyPersisted
        // runs after its fresh disk read under the same lock as Stop/retry.
        await updateRun(state.uid, state.cid, run.runId, () => null, undefined, (_expected, durable) => {
          if (durable) publish(durable);
        });
      } else publish();
    } catch (error) {
      log.warn('task terminal final publication withheld', { cid: maskId(state.cid), error: logErrorRef(error) });
    } finally {
      delete run.terminalPublishing;
    }
  })(), 'task terminal projection');
}

// Host QueueItem provenance is scoped to the exact executing actor turn. Never
// adopt a conversation's latest message or infer a source from an association.
export const actorTurnResultSources = new WeakMap<CidState, Map<string, { actorId: string; messageId: string; runId?: string }>>();

const actorTurnRuntime: ActorTurnRuntime = {
  actorTurnResultSources, admitActorExecution, emit, _syncStateStatus, abort,
  observedTaskBridge, completeNativeFormTurn, recordMemberRunTurnResult,
  checkActorAdmission, createCoordinatorSettlement,
  prepareActorContext, prepareActorExecution, executeActorModel, finishActorDelivery,
  getActorTurnPreBodyHookForTest: () => _actorTurnPreBodyHookForTest,
};

export function runActorTurn(state: CidState, w: WorkerState, item: QueueItem, turnStartedAt: number): Promise<ActorTurnResult> {
  return runActorTurnWithRuntime(state, w, item, turnStartedAt, actorTurnRuntime);
}


export function emit(state: CidState, ev: GroupEvent): void {
  if (ev.type === 'process' && ev.cid === state.cid && ev.turn_id) {
    const source = actorTurnResultSources.get(state)?.get(ev.turn_id);
    if (source?.actorId === ev.actor && source.runId) ev = { ...ev, run_id: source.runId };
  }
  if ((ev.type === 'message' || ev.type === 'turn_silent') && ev.cid === state.cid) {
    const turnId = ev.turn_id ?? (ev.type === 'message' ? ev.msg.turn_id : undefined);
    const source = turnId ? actorTurnResultSources.get(state)?.get(turnId) : undefined;
    const actorId = ev.type === 'message' ? ev.msg.from : ev.actor;
    if (source?.actorId === actorId
      && (ev.type !== 'message' || ev.msg.turn_id === undefined || ev.msg.turn_id === turnId)) {
      ev = ev.type === 'turn_silent' && source.runId
        ? { ...ev, source_msg_id: source.messageId, run_id: source.runId }
        : { ...ev, source_msg_id: source.messageId };
    }
  }
  for (const l of state.listeners) {
    try {
      l(ev);
    } catch (err) {
      log.warn(`listener threw: ${(err as Error).message}`);
    }
  }
}

export async function emitStateChanged(state: CidState): Promise<void> {
  emit(state, {
    type: "state_changed",
    cid: state.cid,
    state: await readState(state.uid, state.cid),
    active_turns: activeTurnsForState(state),
  });
}

/** True when nobody's running, every actor's queue is empty, AND no
 *  `enqueue()` is mid-flight. The IPC layer's "send-and-wait-for-reply"
 *  wrapper polls this on every state_changed event so it doesn't break
 *  out of the stream during the gaps:
 *   - Microtask gap between worker.runTurn ending and the next recipient
 *     worker's queue.shift+running=true (closed by `running=true` claim
 *     in `runWorkerLoop` before runTurn).
 *   - Async-body gap inside `enqueue()` between sender's runTurn finally
 *     (running=false) and recipient.queue.push (which only happens late
 *     in enqueue, after several awaits for member lookup / file IO).
 *     Closed by the `pendingEnqueues` counter below.
 */
/** Re-run the durable collaboration-run settlement after an external gate decision. */
export async function reconcileMemberRun(uid: string, cid: string, runId: string): Promise<void> {
  if (!safeId(cid) || !safeId(runId)) throw new Error('invalid collaboration run');
  const state = getOrInitCid(uid, cid);
  state.memberRunId = runId;
  state.memberRunIds.add(runId);
  await _syncStateStatus(state);
}

/** Recompute the on-disk `status` field based on actual worker / queue
 *  state. Honors the sticky `aborted` flag — once aborted, ONLY an
 *  explicit USER `enqueue` clears it (so a follow-up worker reply
 *  triggered by the abort itself, like the "(stopped)" message,
 *  doesn't surreptitiously revert status to 'idle'). The whole
 *  read-decide-write is mutex-guarded via `transitionStatus`, so a
 *  concurrent `setStatus('aborted')` (from `bus.abort`) cannot land
 *  between our read and write and get clobbered. */
export async function _syncStateStatus(
  state: CidState,
  forceRunning = false,
): Promise<void> {
  const want =
    forceRunning || !isQuiescent(state.uid, state.cid) ? "running" : "idle";
  const result = await transitionStatus(state.uid, state.cid, (cur) => {
    if (cur === "aborted") return null; // sticky — only USER enqueue can clear
    return want;
  });
  if (result.changed) {
    emit(state, {
      type: "state_changed",
      cid: state.cid,
      state: result.state,
      active_turns: activeTurnsForState(state),
    });
  }
  if (want === "idle") {
    await _finalizeMemberRunsIfQuiescent(state);
    _emitTaskRunTerminalIfQuiescent(state, result.state);
  }
}

// ── Main jsonl helpers ───────────────────────────────────────────────────





/**
 * Ask the commander for exactly one reporting round once every actor of this run
 * has reached a terminal state. Normal results, worker failures and projected
 * backend results share this check, so failed workers are reported as well.
 */


/** 投影/后端派发路径的 actor 显示名：唤醒请求里带 agent_name，缺则退回 id。 */




/** Persist a Run Center task as the user side of a normal CogSeed
 * conversation without enqueueing a second executor. The request id makes the
 * projection idempotent when the task-start IPC call is replayed. */


/** Tools whose `path`-like arguments name a file the turn created or changed. */
/** Persist and publish one Backend-produced Agent reply without routing it
 * back through the Group Chat executor. */


// ── enqueue ──────────────────────────────────────────────────────────────

/** Per-task execution configuration chosen in the unified execution entry
 *  (composer). Every field is optional; absent fields fall through to the
 *  agent's own defaults, then to the global defaults. Originates from the
 *  renderer send stream, validated at the IPC boundary. */
export interface EnqueueParams extends TaskLearningMetadata {
  groupFormTaskOwner?: GroupChatFormTaskOwner;
  /** Opaque host-created per-call admission; JSON copies have no authority. */
  serviceExecutionAdmission?: import('../a2a/service-execution-context').ServiceExecutionAdmission;
  skipKstarRouting?: boolean;
  /** Explicit host routine admission; never inferred from a generic fence. */
  requireFreshRoot?: boolean;
  browserTask?: boolean;
  /** Host callback only; native queued admission, never a model/IPC field. */
  onNativeAccepted?: () => void;
  /** Captured normal-login ceiling for host-owned inbound persistence. */
  isCurrent?: () => boolean;
  uid: string;
  cid: string;
  fromActorId: string;
  text: string;
  /** Modern user submissions carry recipient identity only in validated
   * structured fields. When true, prose `@display-name` text stays inert;
   * direct bus callers without this marker retain historical parsing. */
  structuredUserSubmission?: boolean;
  suppressResponderInstruction?: boolean;
  responderUpdate?: import('./temporary-responder').ResponderUpdate;
  collaborationInviteUpdate?: import('./state').CollaborationInviteUpdate;
  onRetiringInvite?: (previous: import('./state').PendingCollaborationInvite) => Promise<void>;
  /** Main-only user/host exchange. Both rows have a human-only audience. */
  inviteNotice?: true;
  conversationSpaceMove?: ConversationSpaceMove;
  conversationSpaceChanged?: true;
  /** Host-internal control message (Commander-only, e.g. review request /
   *  continuation judge): must NOT open a new taskRun (fromActorId is USER_ID
   *  for routing but this is not a user action) — otherwise each control
   *  message creates a run, terminal event, and closure loop. */
  internalControl?: boolean;
  /** Scheduled auto-task id when injected by auto_tasks. Carried onto the
   *  QueueItem so cognition/RunTrace hooks never mistake automated runs for
   *  live user instructions. */
  origin_auto_task_id?: string;
  /** Internal persistence already holds the conversation write queue and will
   * stamp activity itself. Avoid a nested acquisition of the same queue. */
  skipConversationActivityBump?: boolean;
  /** Host-classified source for the root-run analytics entry. */
  entryKind?: 'conversation' | 'agent' | 'skill';
  /** Structured source for a user-visible failure. This controls analytics
   * taxonomy only; the rendered text still controls failure actions/UI. */
  failure_kind?: GroupMessageFailureKind;
  failure_code?: string;
  /** Host-owned terminal status, including explicit user cancellation. */
  terminal_status?: GroupMessage['terminal_status'];
  /** Durable host action id used to make retry/continuation enqueue idempotent. */
  actionRequestId?: string;
  /** Host-owned deterministic id for crash-recoverable submissions. */
  messageId?: string;
  /** Stable QueueItem identity for a host-owned recoverable dispatch. This is
   * internal to the main process and is never persisted on the source user
   * message or exposed through IPC. */
  dispatchTurnId?: string;
  /** Stable QueueItem identities for a recoverable fan-out message. */
  dispatchTurnIds?: Record<string, string>;
  model_text?: string;
  /** Host-verified failed-turn continuation. Kept off the persisted message
   * schema; it only controls how the recipient worker opens its session. */
  resumeActiveTurn?: boolean;
  /** Skip KSTAR requirement routing + Recall projection gating for this
   *  enqueue. Used by the resume path so confirming a projection does not
   *  create a second projection and re-gate the same user message. */
  /** Exact committed Recall projection used by the pre-execution Forecast. */
  committedProjectionId?: string;
  /** Forecast frozen before this Commander turn was admitted. */
  forecastId?: string;
  attachments?: string[];
  use_selections?: ChatUseSelection[];
  references?: ChatMessageReference[];
  /** 空间任务引用（@ 资产）可见反馈：随 user 消息落 space_asset_refs，UI 气泡显示 chips。 */
  space_asset_refs?: Array<{ name: string; asset_type?: string }>;
  recall_projection_card?: { projectionId: string; authorization?: string; presentation?: 'sidecar' };
  /** Explicit projection receipt ownership on the final user-visible turn message. */
  projection_receipt?: { projectionId: string; authorization: string };
  authorizeComposerReferences?: () => Promise<() => void>;
  recall_citations?: RecallMessageCitation[];
  recall_fallback?: RecallFallbackInfo;
  kstar_review_card?: { kind: 'kstar_review_card'; episodeId: string; reviewId: string; expectedResult?: string; actualResult?: string };
  kstar_envelope_confirm?: GroupMessage["kstar_envelope_confirm"];
  asset_change_approval_card?: { kind: 'asset_change_approval'; proposalId: string; assetId: string; assetTitle: string; baselineVersion: string; diff: { before: string; after: string; fields: string[] }; reason: string; actions: Array<'confirm' | 'defer' | 'reject'> };
  produced?: string[];
  form?: ChatFormPayload;
  creation_draft?: GroupMessage['creation_draft'];
  group_ack?: true;
  created_agents?: Array<{
    agent_id: string;
    name: string;
    kind?: "created" | "updated";
  }>;
  created_skills?: Array<{
    skill_id: string;
    name: string;
    kind?: "created" | "updated";
  }>;
  /** Interactive web-app artifacts produced this turn (via `create_artifact`).
   * `agent_id` is the producing actor — the renderer routes a user→artifact
   * interaction result back to it. */
  artifacts?: Array<{ id: string; title: string; agent_id: string }>;
  cognition_save_receipts?: GroupMessage["cognition_save_receipts"];
  marketplace_requests?: MarketplaceInstallRequest[];
  plan_announcement?: boolean;
  /** Override resolved recipients (commander emitting plan announcement
   *  uses this to force `to=[user]`). Otherwise router decides. */
  forceTo?: string[];
  /** Trusted user route. The IPC/group facade validates composer selections;
   *  retry and edit flows derive their target from persisted history. It stays
   *  off the persisted message schema and bypasses raw-mention Wake approval. */
  userRoute?: {
    agentId: string;
    origin: 'user_selection' | 'cli_fallback' | 'active_floor' | 'failed_turn_retry' | 'message_edit' | 'form_continuation';
  };
  /** 多 Agent 提交快照：会话成员、本条点名与按来源的模型配置，
   *  由 group facade 校验后落在用户消息上，供历史回读与运行审计。 */
  member_snapshot?: GroupMessage['member_snapshot'];
  /** 本条所属的协作运行 id：由 group facade 在提交被接受时创建，
   *  随每个收件人的队列项与消息落盘，把多次回合归到一次提交。 */
  runId?: string;
  /** Durable host-owned accounting block; rendered as a summary, never model-authored. */
  run_summary?: GroupMessage['run_summary'];
  delegation_result?: GroupMessage['delegation_result'];
  delegation_card?: GroupMessage['delegation_card'];
  forwarded_from?: GroupMessage['forwarded_from'];
  handback_note?: GroupMessage['handback_note'];
  main_bot_handoff_cid?: string;
  /** 多 Agent 按来源执行配置：key = 'internal'（CogSeed + Task Agent 共享）或
   *  外接实例 agent_id。派发时按 recipient 的来源取用，替代单一 executionConfig
   *  广播，防止内部模型配置被用于外接实例。 */
  memberConfigs?: Record<string, TurnExecutionConfig>;
  /** 本次派发里哪些 recipient 是「外接实例」。外接只认自己那份配置；名单里没配就
   *  跟随该 Agent 自身默认——绝不能回落成内部共享配置（否则内部 API 连接会串到
   *  外接实例）。由 facade 在提交时按 agent runtime 分类后传入。 */
  memberConfigScope?: { external_ids: string[] };
  /** Per-task execution config from the unified execution entry (renderer
   *  composer). Validated at the IPC boundary; applied on top of agent /
   *  global defaults at turn time. Only rides live queue items — the visible
   *  outcome lands on the end-of-turn message as `exec_meta`. */
  executionConfig?: TurnExecutionConfig;
  /** Actual execution config to persist on this message (unified execution
   *  entry). Set by runTurn on the actor's end-of-turn message so a history
   *  reload can rerender the same meta on the bubble. */
  exec_meta?: GroupMessage["exec_meta"];
  /** Trusted external-channel inbound (P3394 bridge): keeps the
   * user-message abort-reset and task-run lifecycle semantics for a message
   * that persists under the peer agent's own actor identity. Only the
   * bridge wiring sets this; user IPC paths never do. */
  externalInbound?: boolean;
  /** True when this enqueue IS the actor's own end-of-turn message (called
   * from runTurn after the LLM stream completed). False / absent for any
   * tool-side-effect or plan-executor mid-turn enqueues. Renderer routes
   * the corresponding `message` event differently: `turn_end=true` consumes
   * the actor's streaming placeholder + finalizes; `turn_end=false` only
   * appends a new bubble, leaving the placeholder alive for the rest of
   * the turn. Critical for commander turns that emit multiple messages
   * mid-turn (plan_set's announcement + N dispatches) — without this, the
   * first mid-turn message wrongly consumes the placeholder and post-tool
   * process events recreate a new one that ends up stuck. */
  turn_end?: boolean;
  /** QueueItem.turnId for the actor execution that produced this official
   * end-of-turn message. Renderer uses it to finalize the exact placeholder
   * that collected this turn's process / delta events. */
  turn_id?: string;
  /** Usage/timing metrics for the settled assistant reply this enqueue
   *  persists. Passed through to the persisted GroupMessage; absent on
   *  user messages and host status rows. */
  metrics?: GroupMessageMetrics;
  /** QueueItem.msgId for the actor execution that produced this message —
   * the id of the (user/commander) message that triggered the turn. Carried
   * on live bus events only (never persisted) so consumers such as the
   * messaging manager can pair a completing turn with the inbound that
   * started it. */
  source_msg_id?: string;
  /** Mark this message as an internal plan-step dispatch (commander →
   * agent, fired by plan_executor). Persists for the agent's slice but the
   * renderer hides it from the user view — the plan announcement already
   * surfaced who's working on what. */
  dispatch?: boolean;
  /** Collaboration workflow step bound to this queued actor turn. */
  workflow_step_id?: string;
  /** Commander reasoning-segment index within one turn (see GroupMessage.seg).
   * Set on each mid-turn segment flush + the end-of-turn message when the turn
   * was split at visible-dispatch boundaries; absent for ordinary turns. */
  seg?: number;
  /** Captured process trail (progress lines + non-assistant tool/lifecycle
   * events) accumulated during the actor's stream. `runTurn` collects these
   * and passes them through on the end-of-turn `persist` enqueue so a
   * history reload can rerender the rail. Stripped from visibility slices
   * before write — agent LLM replays don't need it. */
  process?: GroupMessage["process"];
  /** Internal first-stage KSTAR gate metadata; persisted as P3394 runtime state, not raw message schema. */
  kstarDecision?: KStarDecisionRecord;
  /** Internal KSTAR terminal provenance used to enrich bus terminal events. */
  kstarTerminalProvenance?: {
    taskId?: string;
    requirementId?: string;
    logicalRunId?: string;
    executionId?: string;
    projectionId?: string;
    forecastId?: string;
    wakeRequestId?: string;
  };
  /** Marker for the Commander-visible task/plan/expected-result declaration. */
  kstar_dispatch_narration?: { target_agent_id: string; workflow_step_id?: string };
  /** Terminal outcome recorded with an Agent contribution for Commander validation. */
  kstarOutcomeStatus?: AgentRunStatus;
}

/**
 * Persist a group message + dispatch to recipient queues. Returns the
 * persisted GroupMessage so callers can stitch it into UI events.
 *
 * Side effects:
 *   - Resolves recipients via router (or forceTo).
 *   - Auto-adds agent members for unknown @ tokens that resolve to a
 *     known agent_id.
 *   - Writes to `<cid>.jsonl` + each recipient actor's visibility slice.
 *   - Emits `message` event to listeners.
 *   - Wakes recipient workers (lazy-creates them).
 *   - If sender was an agent, also marks them as in_flight=false (their
 *     turn just ended) — though that's also done by the worker loop.
 */
/** 按来源执行配置的内部共享键：CogSeed 与全部 Task Agent 共用一套。
 *  外接实例用自己的 agent_id 作为键，因此「未被显式列为外接」的收件人一律用
 *  internal —— 这样 commander、内进程 Agent、以及不在成员名单里的收件人
 *  都拿到内部共享配置，外接实例拿到各自那份，绝不互相串用。 */


/** Classify recipient runtimes from the server-owned Agent specs. Every
 * non-reserved recipient must resolve; callers must not guess that an
 * unavailable runtime is internal because that would bypass projection. */


/** Privacy classification is monotonic for the life of a run: immutable
 * snapshot IDs preserve its admitted boundary, while live server-owned
 * runtime classification can only add newly admitted external recipients. */


/** Fail-closed classification for slice-only actors (sender, persisted
 *  mentions, recovery-only recipients). Unlike dispatch recipients these
 *  cannot reject the message, so an actor whose runtime spec cannot be read
 *  is projected as external instead of failing open — the visibility slice is
 *  still a privacy boundary even when the actor never runs this turn. */


/** Apply the external-runtime projection at the single recipient boundary. */




/** Resolve the external-runtime boundary from server-owned scope before a
 * message reaches either a visibility slice or an actor queue. A nested/tool
 * enqueue may omit member_snapshot, so an admitted collaboration run and the
 * agent's persisted runtime classification are authoritative fallbacks. */


/** Server-owned external-runtime boundary for one actor turn. Reads the frozen
 *  run snapshot (authoritative for the life of a run) and falls back to live
 *  classification of the actor's own runtime, so every dispatch path (direct,
 *  commander, nested, fallback, retry, recovery) gets the same answer without
 *  a caller-supplied flag. Fails closed: an unclassifiable actor counts as
 *  external so host-only prompt augmentation never crosses the boundary. */




// An ordinary EnqueueParams object cannot request durable-claim repair. Only
// the host recovery helper below creates this in-process capability.
export const nativeFormResumeAdmissions = new WeakMap<EnqueueParams,()=>Promise<()=>void>>();
// Only the live owning native continuation can grant final-result publication.
export const nativeFormResultAdmissions = new WeakMap<EnqueueParams,()=>Promise<()=>void>>();
export const continuationAdmissions = new WeakMap<EnqueueParams, {
  claim: import('./execution-receipts').RunContinuationClaim;
  retainedToolResults: readonly import('#core-agent').RetainedToolResult[];
  validateAdmission?:()=>Promise<()=>void>;
}>();

const publishDispatchRuntime: PublishDispatchRuntime = {
  emit, broadcast: projectedMessageRuntime.broadcast, observedTaskBridge,
};

const followupRuntime: FollowupRuntime = {
  appendProjectedAgentMessage,
};

const dispatchBackendFollowup = (uid: string, input: Parameters<typeof dispatchBackendFollowupImpl>[1]): Promise<boolean> =>
  dispatchBackendFollowupImpl(uid, input, followupRuntime);

const enqueueBodyRuntime: EnqueueBodyRuntime = {
  continuationAdmissions, nativeFormResumeAdmissions, nativeFormResultAdmissions,
  ensureRuntime, emit,
  followupRuntime,
  publishDispatchRuntime,
  beforeQueueDispatchForTest: () => _beforeQueueDispatchForTest,
};

const enqueueHostRuntime: EnqueueHostRuntime = {
  enqueueBodyRuntime,
  syncStateStatus: _syncStateStatus,
  trackBackgroundWrite,
  getEnqueueAdmissionGateForTest: () => _enqueueAdmissionGateForTest,
};


export async function enqueue(params: EnqueueParams): Promise<GroupMessage> {
  return enqueueHostMessage(params, enqueueHostRuntime);
}

const busRecoveryRuntime: BusRecoveryRuntime = {
  enqueue,
  ensureRuntime,
  getOrInitCid,
  observedTaskBridge,
  syncStateStatus: _syncStateStatus,
  trackBackgroundWrite,
  continuationAdmissions,
  nativeFormResumeAdmissions,
};

/** Recovery APIs keep their historical bus exports while the implementation
 * lives in the recovery seam with explicit runtime dependencies. */
export function recoverOwedRunContinuation(uid: string, cid: string, runId: string, claimId: string) {
  return recoverOwedRunContinuationImpl(uid, cid, runId, claimId, busRecoveryRuntime);
}

export function recoverPersistedUserDispatch(input: RecoverPersistedUserDispatchInput) {
  return recoverPersistedUserDispatchImpl(input, busRecoveryRuntime);
}

export function recoverNativeFormResult(uid: string, cid: string, runId: string, requestId: string) {
  return recoverNativeFormResultImpl(uid, cid, runId, requestId, busRecoveryRuntime);
}

export function completeNativeFormTurn(
  state: CidState,
  binding: NonNullable<QueueItem['nativeFormTurn']>,
  message: GroupMessage,
) {
  return completeNativeFormTurnImpl(state, binding, message, busRecoveryRuntime);
}

function _enqueueOrchestrationResumeFromAgent(params: Parameters<typeof enqueueOrchestrationResumeFromAgentImpl>[0]) {
  return enqueueOrchestrationResumeFromAgentImpl(params, busRecoveryRuntime);
}

/** Private producer seam: source scope is not an EnqueueParams/IPC/model field.
 * Only the original turn owner can pass its prepared host snapshot. */




























function _defaultResumeInstructionForBlockedForm(agentName: string): string {
  return `After ${agentName || "the agent"} receives the required form input and completes, continue the original user goal. Use the agent's completed result, then run any remaining agent/tool work or synthesize the final answer.`;
}

async function _setFormWaitLedgerFromWorkerResult(params: {
  uid: string;
  cid: string;
  result: string;
  ownerAgentId: string;
  ownerAgentName?: string;
  userGoal: string;
  agentTask: string;
  resume?: string;
  sourceTool: "dispatch_to" | "run_worker" | "hand_off_to";
  setLedger?: typeof setOrchestrationLedger;
}): Promise<boolean> {
  const blockedForm = extractBlockedFormFromWorkerResult(params.result);
  if (!blockedForm || blockedForm.agent_id !== params.ownerAgentId)
    return false;
  await (params.setLedger || setOrchestrationLedger)(params.uid, params.cid, {
    status: "waiting_for_form",
    blocked_on: "agent_form",
    source_tool: params.sourceTool,
    owner_agent_id: params.ownerAgentId,
    ...(params.ownerAgentName
      ? { owner_agent_name: params.ownerAgentName }
      : {}),
    form_id: blockedForm.form_id,
    user_goal: _clipForOrchestration(params.userGoal),
    handoff_message: _clipForOrchestration(params.agentTask),
    resume_instruction:
      params.resume && params.resume.trim()
        ? params.resume.trim()
        : _defaultResumeInstructionForBlockedForm(
            params.ownerAgentName || params.ownerAgentId,
          ),
  });
  return true;
}



/** True when `text` looks like a CLI slash command (`/foo`, `/my-cmd …`).
 *  Matches a leading `/` followed by an alphanumeric command name on the
 *  first line; trailing args / newlines are fine. Used to bypass the
 *  chat_cli_agent template wrap so the CLI's own slash dispatcher sees
 *  the `/` at position 0 of its user message content. */
function _isSlashCommand(text: string): boolean {
  return /^\/[A-Za-z][A-Za-z0-9_-]*(?=\s|$)/.test(text);
}

/** Strip a leading `@<recipient>` mention (display name or id form) and
 *  the whitespace separator that follows it. Used by the slash-command
 *  fast-path so `@Claude Code /new` collapses to `/new` before slash
 *  detection — the `@<agent>` token is routing metadata, not part of the
 *  command. Only the very first leading mention is stripped; other
 *  `@<name>` tokens elsewhere in the body stay untouched. */
function _stripLeadingRecipientMention(
  text: string,
  agentName: string,
  agentId: string,
): string {
  if (!text) return text;
  for (const tok of [agentName, agentId]) {
    if (!tok) continue;
    const esc = tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^@${esc}(?:\\s+|$)`);
    if (re.test(text)) return text.replace(re, "");
  }
  return text;
}

// ── Worker loop ──────────────────────────────────────────────────────────

/** Map key for the conversation's single top-level-turn runtime. Every top-level
 * turn (user→commander, user→agent) runs through one FIFO inbox, serially —
 * dispatch fan-out now happens in-process inside a turn (`runNestedDispatch`),
 * not via concurrent peer workers. The map stays a Map (so quiescence / abort /
 * snapshot / dropConv iterate it unchanged) but holds at most this one entry. */
const RUNTIME_KEY = "__runtime__";

/** A supplement is bound to one running native group turn. Report success
 * only after the SDK appends the input. Never enqueue a substitute run. */
export async function steerGroupTurn(userId: string, input: unknown) {
  const { groupSteerContract, groupSteerDraftContract } = await import('../../../shared/group-work');
  const guard = captureSessionAccountGuard(userId);
  const draft = groupSteerDraftContract.request.safeParse(input);
  if (draft.success) {
    return accessSteeringDraft(userId, draft.data.cid, draft.data.dismissId, guard, (runId, turnId, requestId) => {
      const worker = _cids.get(cidKey(userId, draft.data.cid))?.workers.get(RUNTIME_KEY);
      return Boolean(worker?.running && worker.currentTurnId === turnId && worker.currentRunId === runId
        && worker.steering?.isPending(requestId));
    }, draft.data.personal);
  }
  const request = groupSteerContract.request.parse(input);
  const { cid, runId, turnId } = request;
  if (![cid, runId, turnId].every(id => safeId(id))) throw new Error('invalid turn');
  const worker = _cids.get(cidKey(userId, cid))?.workers.get(RUNTIME_KEY);
  const run = await (await import('./run_store')).readRun(userId, cid, runId);
  // Main BOT groups run the top-level coordinator worker; its nested member
  // dispatches are recorded in run.actors but the commandable top-level turn
  // still belongs to the runtime worker. A supplement binds to that exact
  // worker run + turn and is folded into the coordinator's next model step.
  const mainBotGroup = isMainBotConversationId(cid)
    && Boolean(await (await import('../main_bot')).groupProfile(userId, cid));
  const directActorId = run?.actors.find(row => row.dispatched.includes(turnId))?.agent_id;
  const actorId = mainBotGroup
    ? (worker?.running && worker.currentRunId === runId && worker.currentTurnId === turnId ? worker.actor.id : undefined)
    : directActorId;
  if (!actorId || (!mainBotGroup && !run?.input_snapshot.direct_delivery)) return { consumed: false };
  const access = await captureSteeringAccess(userId, cid, actorId, request.personal, run);
  guard();
  if (!access) return { consumed: false };
  access();
  const store = steeringReceiptStore(userId, cid, actorId);
  const supplement = { runId, turnId, requestId: request.requestId, content: request.content };
  // A persisted pending request whose original turn has definitively ended
  // can never be drained again. Close only that pending receipt; a taken
  // receipt stays uncertain because its consumption cannot be proven.
  await reconcileSteeringReceipts(userId, cid, (liveRunId, liveTurnId, liveRequestId) => (
    Boolean(worker?.running && worker.currentRunId === liveRunId && worker.currentTurnId === liveTurnId
      && worker.steering?.isPending(liveRequestId))
  ));
  const actorPending = mainBotGroup
    ? Boolean(worker?.running && worker.currentRunId === runId && worker.currentTurnId === turnId)
    : Boolean(run?.actors.some(row => row.agent_id === actorId && row.terminal === 'pending' && row.dispatched.at(-1) === turnId));
  if (!worker?.running || worker.actor.id !== actorId || run?.status !== 'running'
    || !actorPending
    || worker.currentTurnId !== turnId || worker.currentRunId !== runId
    || worker.terminated || worker.abortController?.signal.aborted) {
    const state = store.read(supplement)?.state;
    return { consumed: state === 'consumed', uncertain: state === 'pending' || state === 'taken' };
  }
  worker.steering ??= new GroupSteering({ runId, turnId }, store);
  return worker.steering.submit(supplement, () => {
    guard();
    access();
    return worker.running && !worker.terminated && !worker.abortController?.signal.aborted
      && worker.currentTurnId === turnId && worker.currentRunId === runId && worker.actor.id === actorId;
  });
}

export function ensureRuntime(state: CidState): WorkerState {
  const existing = state.workers.get(RUNTIME_KEY);
  if (existing) return existing;
  const w: WorkerState = {
    uid: state.uid,
    cid: state.cid,
    // Placeholder; the loop sets `actor` from each queued item before runTurn.
    // Never read while `running` is false (quiescence/snapshot/activeTurns all
    // guard on `running`), so the placeholder is never observed.
    actor: {
      kind: "commander",
      id: COMMANDER_ID,
      name: "Commander",
      joined_at: nowIso(),
    },
    queue: [],
    running: false,
    wake: null,
    abortController: null,
    abortSource: null,
    currentTurnId: null,
    currentRunId: null,
    currentMsgId: null,
    currentTurnOrder: null,
    currentTurnStartedAtMs: null,
    turnsThisActivation: 0,
    terminated: false,
    loopDone: null,
  };
  state.workers.set(RUNTIME_KEY, w);
  // Spawn loop. No await — runs in background; failures log + retry on next msg.
  w.loopDone = runWorkerLoop(state, w, {
    runTurn, recordTaskRunOutcome: _recordTaskRunOutcome, syncStateStatus: _syncStateStatus,
    emit, enqueue, admitActorExecution, enqueueActorReportIfOwed, trackBackgroundWrite,
  }).catch((err) => {
    log.error(`worker loop failed cid=${w.cid}: ${(err as Error).message}`);
  });
  return w;
}

/** Host-only KSTAR source ledger for one actor execution. Every folded member
 * keeps its real message/queued-turn identity. At an operation boundary the
 * latest FIFO member owns the operation (never a payload-derived aggregate).
 * Other dispatcher closures deliberately retain their original source binding.
 */


/** interrupt-steer: pull pending USER messages aimed at the running actor
 *  off the FIFO so the runner can fold them into the current run (as user turns)
 *  instead of running them as a separate follow-up turn. Only plain text-only
 *  user messages are folded — items WITH attachments stay queued so their
 *  attachment manifest is built normally on their own turn; dispatches, nested
 *  sub-runs, and messages for other actors are left untouched. Mutates `w.queue`
 *  and returns the folded LLM payloads in FIFO order. Synchronous: the runner
 *  calls it at a tool-loop boundary between awaits (Node single-thread → no
 *  race with enqueue/the worker loop). Exported for focused unit tests. */
export function drainSteerInto(
  w: WorkerState,
  actor: Actor,
  runId?: string,
  retainSource?: (item: QueueItem) => boolean,
): string[] {
  const folded: string[] = [];
  for (let i = 0; i < w.queue.length;) {
    const q = w.queue[i];
    if (
      !q.nested &&
      q.fromActorId === USER_ID &&
      q.actor.id === actor.id &&
      q.runId === runId &&
      !(q.attachments && q.attachments.length)
      // A failed host retention leaves the original enqueue item for its own
      // actor turn. No cancellation, synthetic source or second scheduler.
      && (!retainSource || retainSource(q))
    ) {
      folded.push(q.llmPayload);
      w.queue.splice(i, 1);
    } else {
      i += 1;
    }
  }
  if (folded.length) {
    log.info(
      `interrupt-steer: folding ${folded.length} queued user message(s) into cid=${w.cid} actor=${actor.id}`,
    );
  }
  return folded;
}

/** Only the synchronous commit/kickoff is admitted. No promise for model,
 * tools, slot acquisition or a full turn is awaited under the lifecycle lock. */
export function admitActorExecution<T>(state: CidState, w: WorkerState, item: QueueItem, commit: () => T): Promise<T> {
  return withAssistantLifecycleAdmission(state.uid, item.actor.kind === 'agent' ? item.actor.id : undefined, async () => {
    item.executionFence?.();
    item.serviceExecutionFence?.();
    if (w.terminated || w.running && w.abortController?.signal.aborted) throw new Error('actor start aborted');
    return commit();
  });
}

async function* admittedActorEvents<T>(
  state: CidState, w: WorkerState, item: QueueItem, create: () => AsyncIterable<T>, beforeCreate?: () => void,
): AsyncGenerator<T> {
  const { iterator, first } = await admitActorExecution(state, w, item, () => {
    beforeCreate?.();
    const iterator = create()[Symbol.asyncIterator]();
    return { iterator, first: iterator.next() };
  });
  try {
    let event = await first;
    while (!event.done) { yield event.value; event = await iterator.next(); }
  } finally { await iterator.return?.(); }
}

async function startActorPromise<T>(state: CidState, w: WorkerState, item: QueueItem, start: () => Promise<T>): Promise<T> {
  const { pending } = await admitActorExecution(state, w, item, () => ({ pending: start() }));
  return pending;
}

async function runTurn(
  state: CidState,
  w: WorkerState,
  item: QueueItem,
): Promise<void> {
  const { uid, cid, actor } = w;
  const turnStartedAt = Date.now();
  await admitActorExecution(state, w, item, () => undefined);

  // Loop bookkeeping (running flag, in-flight marker, turn-start log) is the
  // scheduler's; the reusable turn body lives in `runActorTurn`. The top-level
  // loop reads only its privacy-safe terminal classification; the nested
  // dispatch path additionally reads back text/produced for its caller.
  w.running = true;
  w.abortSource = null;
  w.abortController = new AbortController();
  await _syncStateStatus(state, /*forceRunning*/ true);
  await markInFlight(uid, cid, actor.id, true);
  await emitStateChanged(state);
  log.info(
    `turn-start user=${uid} cid=${cid} actor=${actor.id} kind=${actor.kind} turn=${item.turnId} fromMsg=${item.msgId} from=${item.fromActorId}`,
  );

  const result = await runActorTurn(state, w, item, turnStartedAt);
  if (result.kind !== 'completed' || !result.formWaitRecorded) {
    await recordMemberRunTurnResult(state, item, actor, result);
  }
  _recordTaskRunOutcome(
    state,
    result.kind === "completed" ? result.terminalStatus : "failed",
  );
}

const runSettlementRuntime: RunSettlementRuntime = {
  enqueueActorReportIfOwed,
};

export function recordMemberRunTurnResult(
  state: CidState,
  item: QueueItem,
  actor: Actor,
  result: ActorTurnResult,
): Promise<void> {
  return recordMemberRunTurnResultImpl(state, item, actor, result, runSettlementRuntime);
}

/** Result of one actor turn. `early` = a pre-stream guard already handled the
 *  turn (emitted its own bubble + cleared in-flight) and the caller must do
 *  nothing more. `completed` carries the turn's synthesized output: the
 *  dispatch tool runs an actor turn as a nested sub-run and reads `text` /
 *  `produced` to hand back to its caller; the top-level loop uses only its
 *  terminal status. */



// One actor turn: per-role prompt/tools, model (or CLI agent) stream,
// structured-output parsing, visible-bubble persistence, handback, dispatch
// flush and ephemeral cleanup.


/** Service-origin work uses the existing native Runtime controller, never a
 * private SDK session or the ordinary Commander observation/learning path. */




export async function checkActorAdmission(item: QueueItem, w: WorkerState, state: CidState): Promise<ActorTurnResult | undefined> {
  if (!item.nested && item.runId && w.actor.kind === 'agent') {
    try {
      await (await import('../personal_bot_collaboration')).assertPersonalBotCollaborationDispatch(
        state.uid, state.cid, item.runId, w.actor.id,
      );
    } catch (error) {
      log.warn('personal bot turn admission rejected', {
        cid: maskId(state.cid), actor_id: maskId(w.actor.id), error: logErrorRef(error),
      });
      return { kind: 'early', failureCode: 'personal_bot_scope_changed' };
    }
  }
}

export function createCoordinatorSettlement({ processItems, w, state, item, stepId, turnStartedAt }: {
  processItems: ProcessItem[];
  w: WorkerState;
  state: CidState;
  item: QueueItem;
  stepId: string;
  turnStartedAt: number;
}) {
  let cliProcessPid: number | undefined;
  let inProcessSessionIsActive = () => false;
  const appendCoordinatorEvent = (event: ProcessEvent): void => {
    // Preserve the bounded turn trail before applying the anonymous-worker
    // live-emission gate below.
    appendCoordinatorProcessItem(processItems, event);
    if (w.actor.kind !== "worker") {
      emit(state, {
        type: "process",
        cid: state.cid,
        actor: w.actor.id,
        turn_id: item.turnId,
        data: { type: "event", event },
      });
    }
  };
  const coordinatorLease =
    item.nested && stepId
      ? _coordinatorLeaseFactory({
          startedAt: turnStartedAt,
          onProbe(idleMs) {
            const alive =
              cliProcessPid !== undefined
                ? probeProcessLiveness(cliProcessPid)
                : inProcessSessionIsActive();
            appendCoordinatorEvent({
              stream: "coordinator",
              data: {
                phase: "probe",
                reason: "agent_idle",
                idle_ms: idleMs,
                alive,
              },
            });
          },
          onAbort(reason, idleMs) {
            if (!abortWorkerTurn(w, { kind: "coordinator", reason })) return;
            appendCoordinatorEvent({
              stream: "coordinator",
              data: { phase: "terminating", reason, idle_ms: idleMs },
            });
          },
        })
      : null;
  const coordinatorContext: CoordinatorTurnContext = {
    processItems,
    lease: coordinatorLease,
    setCliProcessPid(pid) {
      cliProcessPid = pid;
    },
    setInProcessSessionIsActive(check) {
      inProcessSessionIsActive = check;
    },
  };
  let settled = false;
  let settlementAttempts = 0;
  const settle = async (input: {
    result?: string;
    error?: string;
    aborted?: boolean;
  }) => {
    if (!stepId || settled) return;
    let lastError: unknown;
    while (settlementAttempts < 3 && !settled) {
      settlementAttempts += 1;
      try {
        const finish =
          _finishNestedDispatchStepForTest || finishNestedDispatchStep;
        await finish(state.uid, state.cid, stepId, input);
        settled = true;
        return;
      } catch (err) {
        lastError = err;
      }
    }
    throw (
      lastError || new Error(`workflow step ${stepId} could not be settled`)
    );
  };
  const isSettled = () => settled;
  const markSettled = () => { settled = true; };
  return { coordinatorContext, coordinatorLease, settle, isSettled, markSettled };
}

/** 该运行自称的"等用户"是否已被唤醒记录回答过了。查不到记录/读盘失败时返回
 *  false —— 宁可保留一次真实等待，也不凭空把等待抹掉。 */
async function wakeDeclaredWaitAlreadyAnswered(
  state: CidState,
  runId: string | undefined,
): Promise<boolean> {
  if (!runId) return false;
  try {
    const { runWakeWaitAlreadyAnswered } = await import(
      "../p3394/wake-service"
    );
    return await runWakeWaitAlreadyAnswered(state.uid, state.cid, runId);
  } catch (err) {
    log.warn(
      `wake wait verdict unavailable cid=${maskId(state.cid)} run=${maskId(runId)}: ${(err as Error).message}`,
    );
    return false;
  }
}

async function applyConversationSpaceMove(
  state: CidState, w: WorkerState, item: QueueItem, move: ConversationSpaceMove,
): Promise<ActorTurnResult | null> {
  const { uid, cid, actor } = w;
  const { names } = move;
  const busy = state.backendTurns.size > 0
    || [...state.workers.values()].some(worker => worker !== w && worker.running);
  const { moveCurrentConversationToExistingSpace } = await import('./conversation-space-change');
  const result = busy
    ? { status: 'busy' as const }
    : await moveCurrentConversationToExistingSpace(uid, cid, names, w.abortController?.signal);
  const succeeded = 'name' in result;
  const cancelled = result.status === 'cancelled';
  const continueTurn = succeeded && !!move.followUp;
  const text = succeeded
    ? t(result.status === 'moved' ? 'chat.conv_space_bound' : 'chat.conv_space_move_already_there', { name: escapeHtmlForBubble(result.name) })
    : t(`chat.conv_space_move_${result.status}`, { name: escapeHtmlForBubble(names[0]) });
  const outcome: planExecutor.TurnOutcome = {
    kind: 'persist', text,
    ...(!succeeded && !cancelled ? {
      failureKind: 'validation' as const, failureCode: `conversation_space_move_${result.status}`,
    } : {}),
  };
  const terminalStatus = succeeded ? 'completed' : cancelled ? 'cancelled' : 'failed';
  if (!continueTurn) {
    await markInFlight(uid, cid, actor.id, false);
    await emitStateChanged(state);
  }
  const persistedMsg = await enqueue({
    uid, cid, fromActorId: actor.id, forceTo: [USER_ID], text,
    ...(outcome.failureKind ? { failure_kind: outcome.failureKind, failure_code: outcome.failureCode } : {}),
    ...(result.status === 'moved' ? { conversationSpaceChanged: true } : {}),
    ...(item.runId ? { runId: item.runId } : {}),
    turn_id: item.turnId, source_msg_id: item.msgId,
    ...(!continueTurn ? { turn_end: true, terminal_status: terminalStatus } : {}),
  });
  if (continueTurn) return null;
  return {
    kind: 'completed', text, produced: [], outcome, persistedMsg,
    ...(cancelled ? { aborted: true } : {}),
    terminalStatus,
  };
}

/** Keep streaming and persisted events in sync without copying delta text
 * or the live execution-config event into the process history. */
function forwardGatewayProcess(
  state: CidState, w: WorkerState, item: QueueItem, processItems: ProcessItem[],
  chatCollector: ProcessCollector, reply: TurnReply, onActivity: () => void,
) {
  const { uid, cid, actor } = w;
  return (data: Record<string, unknown>): void => {
    // Mirror the LLM path: count every event for activity, but
    // persist only `progress` and `event` shapes into processItems
    // — `delta` text streams into the live bubble and is recovered
    // from the final body, not the rail.
    onActivity();
    // Keep `processing_since` fresh so the renderer's stuck-turn
    // watchdog doesn't false-positive on a long CLI run. Self-throttled
    // + self-catching; fire-and-forget on the hot path.
    void touchActivity(uid, cid);
    recordGatewayProcess(data, processItems, chatCollector, reply);
    emit(state, {
      type: "process",
      cid,
      actor: actor.id,
      turn_id: item.turnId,
      data,
    });
  };
}

async function assertGatewayParent(uid: string, cid: string, actor: Actor, item: QueueItem) {
  if (item.parentInvocation?.sessionId) {
    if (item.runId) {
      const run = await (await import('./run_store')).readRun(uid, cid, item.runId);
      const actorRun = run?.actors.find(entry => entry.agent_id === actor.id);
      if (!run || run.status !== 'running' || actorRun?.terminal !== 'pending'
        || !actorRun.dispatched.includes(item.turnId)) throw new Error('p3394_parent_run_conflict');
    }
    if (item.workflow_step_id) {
      const step = await readLifecycleAttemptStep(uid, cid, item.workflow_step_id);
      const latest = step?.attempts?.[step.attempts.length - 1];
      if (!step || step.status !== 'running' || step.run_id !== item.workflowRunId
        || latest?.status !== 'running' || latest.attempt !== item.workflowAttempt
        || latest.actor_id !== actor.id) throw new Error('p3394_workflow_attempt_conflict');
    }
  }
}

/** Called only after launch approval, required inputs, and reception checks.
 * Keep the actual send under the same execution admission as native turns. */
async function dispatchGatewayTurn(
  state: CidState, w: WorkerState, item: QueueItem, cliAgent: agentsFeat.Agent, coordinator: CoordinatorTurnContext,
  observedBinding: { rootTaskId?: string; observedTaskId?: string }, cliWorkingDir: string,
  receptionTurn: boolean, forwardProcess: (data: Record<string, unknown>) => void,
) {
  const { uid, cid } = w;
  const signal = w.abortController.signal;
  let closed = false;
  const live = () => !closed && !signal.aborted && !w.terminated && !state.terminating;
  const gatewayTurn = await import('../p3394_bridge/p3394-gateway-turn');
  // Managed gateway chat bypasses the native and CLI system prompts.
  // Preserve raw commands, structured submissions and delegated payloads.
  const gatewayBody = _firstNonBlankText(item.sourceMessageText, item.llmPayload);
  const directReply = item.fromActorId === USER_ID && !item.nested && !receptionTurn
    && gatewayBody && !decodeSubmission(item.llmPayload)
    && !_isSlashCommand(_stripLeadingRecipientMention(gatewayBody.trimStart(), cliAgent.name || "", cliAgent.agent_id));
  const gatewayStyle = directReply
    ? (await import("../../prompts/loader")).prompts.load("chat_reply_policy").trim()
    : "";
  // The worker object is reused. Callbacks must belong to this dispatch,
  // including while an old transport drains during the next turn.
  try {
    return await startActorPromise(state, w, item, () => gatewayTurn.runP3394GatewayTurn({
      uid,
      cid,
      executionId: `turn-${item.turnId}`,
      turnId: item.turnId,
      ...((item.runId || state.taskRun?.runId) ? { runId: item.runId || state.taskRun!.runId } : {}),
      ...observedBinding,
      ...(item.workflow_step_id ? { workflowStepId: item.workflow_step_id } : {}),
      ...(item.workflowRunId ? { workflowRunId: item.workflowRunId } : {}),
      ...(item.workflowAttempt !== undefined ? { workflowAttempt: item.workflowAttempt } : {}),
      ...(item.parentInvocation ? { parentInvocation: item.parentInvocation } : {}),
      sourceMessageId: item.msgId,
      fromActorId: item.fromActorId,
      nested: !!item.nested,
      outputDelivery: item.outputDelivery || 'final',
      agent: {
        agent_id: cliAgent.agent_id,
        name: cliAgent.name || cliAgent.agent_id,
      },
      cli: cliAgent.runtime?.kind === 'p3394-gateway' ? cliAgent.runtime.cli : '',
      // Unified execution entry · 外接智能体执行控制：单轮模型与强度都随
      // 信封 execution_prefs 下发——**不设静态白名单**：网关按「参数模板」
      // 决定消费与否（模型：预设声明或 P3394_AGENT_MODEL_ARGS；强度：预设
      // effortArgs 或 P3394_AGENT_EFFORT_ARGS），无模板的 CLI 安全忽略信封
      // 字段（跟随自身默认），永远不会拼出它不认识的参数。能力协商
      // （model_controllable / effort_controllable）由 /p3394/models 披露、
      // 渲染层消费决定 UI 显隐。off 仅参数模板通道可表达（映射声明见
      // PRESETS.effortLevels），claude/codex 的 UI 已置灰不会出现。
      ...((item.execConfig?.effort === "off" || item.execConfig?.effort === "low" || item.execConfig?.effort === "high")
        ? { reasoningEffort: item.execConfig.effort }
        : {}),
      ...(item.execConfig?.model ? { model: item.execConfig.model } : {}),
      // 引用快照写入信封 metadata，正文仍保留 <referenced-messages> 可读版本。
      ...(item.references && item.references.length
        ? {
            references: item.references.slice(0, 20).map((r) => ({
              source_cid: r.source_cid,
              source_msg_id: r.source_msg_id,
              from_actor: r.from_actor,
              ...(r.from_name ? { from_name: r.from_name } : {}),
              source_ts: r.source_ts,
              text: String(r.text || '').slice(0, 500),
            })),
          }
        : {}),
      prompt: [
        gatewayStyle,
        gatewayStyle ? "## Current request\n" + gatewayBody : gatewayBody,
      ].filter(Boolean).join("\n\n"),
      workingDir: cliWorkingDir,
      signal,
      onBackgroundProgress: progress => { if (live()) item.parentToolProgress?.(progress); },
      onCoordinatorActivity: event => { if (live()) coordinator.lease?.observe(event as never); },
      onProcessInfo: pid => {
        if (live() && Number.isInteger(pid) && pid > 0) coordinator.setCliProcessPid(pid);
      },
      onProcess: data => { if (live()) forwardProcess(data); },
    }));
  } finally {
    closed = true;
  }
}

/** null means a visible denial was delivered. A stopped permission prompt
 * instead follows ordinary cancellation, with no workspace access or send. */
async function runGatewayWithConsent(
  state: CidState, w: WorkerState, item: QueueItem, cliAgent: agentsFeat.Agent,
  workspace: Awaited<ReturnType<typeof prepareTurnWorkspace>>,
  coordinator: CoordinatorTurnContext, observedBinding: { rootTaskId?: string; observedTaskId?: string },
  receptionTurn: boolean, forwardProcess: (data: Record<string, unknown>) => void,
): Promise<import('../p3394_bridge/p3394-gateway-turn').P3394GatewayTurnResult | null> {
  const { uid, cid, actor } = w;
  const signal = w.abortController.signal;
  const cancelled = () => signal.aborted || w.terminated || state.terminating;
  const stopped = { text: "", aborted: true, deliveryPhase: "pre_send" as const };
  if (cancelled()) return stopped;
  if (cliAgent.runtime?.kind !== 'p3394-gateway') throw new Error('gateway_runtime_changed');
  const cliRuntime = cliAgent.runtime.cli;
  if (cliRuntime) {
    const launchConfirmed = await (
      await import("../local_agents/launch_confirm")
    ).requestLaunchConfirm({
      uid,
      cid,
      agentId: cliAgent.agent_id,
      agentName: cliAgent.name || cliAgent.agent_id,
      cli: cliRuntime,
      signal,
    });
    if (cancelled()) return stopped;
    if (!launchConfirmed) {
      const reply = `<span style="color:var(--danger)">${escapeHtmlForBubble(t("cli_launch_confirm.denied", { name: cliAgent.name || cliAgent.agent_id }))}</span>`;
      log.warn("external agent launch not approved", {
        cid: maskId(cid),
        agent_id: maskId(cliAgent.agent_id),
        cli: cliRuntime,
      });
      await enqueue({
        uid,
        cid,
        fromActorId: actor.id,
        text: reply,
        failure_kind: "validation",
        failure_code: "launch_denied",
        forceTo: [USER_ID],
        turn_end: true,
        ...(item.runId ? { runId: item.runId } : {}),
        turn_id: item.turnId,
        isCurrent: () => !cancelled(),
      });
      return null;
    }
  }
  const cliWorkingDir = await resolveGatewayWorkingDir(uid, cid, cliAgent, workspace);
  if (cancelled()) return stopped;
  const sharedFormBlock = await gatewayInputForm(uid, cid, cliAgent);
  await assertGatewayParent(uid, cid, actor, item);
  if (cancelled()) return stopped;
  if (sharedFormBlock) return { text: sharedFormBlock };
  return dispatchGatewayTurn(
    state, w, item, cliAgent, coordinator, observedBinding, cliWorkingDir, receptionTurn, forwardProcess,
  );
}

function gatewayExecutionMeta(
  cid: string, actorId: string, item: QueueItem, cli: string, cliRuntimeModel?: string, reportedModel?: string,
): GroupMessage["exec_meta"] {
  const requested = item.execConfig?.model || cliRuntimeModel;
  const actual = reportedModel?.trim();
  if (actual && requested && actual !== requested) {
    log.warn("external agent model mismatch: CLI used a different model than requested", {
      cid: maskId(cid), actor_id: maskId(actorId), requested, actual,
    });
  }
  const model = actual || requested;
  const effort = item.execConfig?.effort;
  return {
    ...(model ? { model } : {}),
    ...(cli ? { cli } : {}),
    ...(effort === "off" || effort === "low" || effort === "high" ? { effort } : {}),
  };
}

interface RoleOptions {
  item: QueueItem;
  workspace: Awaited<ReturnType<typeof prepareTurnWorkspace>>;
  observedBinding: { rootTaskId?: string; observedTaskId?: string };
  fileKinds: string[];
  rootCognitionFence?: () => void;
  rootTaskTracking: boolean;
  isPersonalRoot: boolean;
  resolvedRuntime: () => ChatResolvedRuntime | null;
  resolveKstarTaskSource: () => KstarTaskSource | undefined;
  onVisibleDispatch: () => Promise<void>;
  onTerminalHandoff: () => void;
  onForecastRecorded?: Parameters<typeof buildKstarForecastTool>[0]['onForecastRecorded'];
}

type CoordinationOptions = RoleOptions;

interface PreparedRole {
  kind: 'ready';
  systemPrompt: string;
  extraTools: AgentTool[];
  skillList?: string[];
  forceOpenSkillRefs: string[];
  cliAgent: agentsFeat.Agent | null;
  turnAgentSpec: agentsFeat.Agent | null;
  actorInteractive: boolean;
  rootSkillInstructionsCurrent?: () => void;
}

async function prepareActorRole(
  state: CidState, w: WorkerState, processItems: ProcessItem[], options: RoleOptions,
): Promise<PreparedRole | ActorTurnResult> {
  return prepareActorRoleImpl(state, w, processItems, options, {
    buildCommanderExtraTools,
    enqueue,
    emitStateChanged,
    syncStateStatus: _syncStateStatus,
  });
}

export async function prepareActorContext(
  state: CidState,
  w: WorkerState,
  item: QueueItem,
  turnStartedAt: number,
  coordinator: CoordinatorTurnContext,
) {
  return prepareActorContextImpl(state, w, item, turnStartedAt, coordinator, {
    applyConversationSpaceMove,
    findDisabledSkillUseRequest: _findDisabledSkillUseRequest,
    enqueue,
    markInFlight,
    emit,
    emitStateChanged,
    syncStateStatus: _syncStateStatus,
  });
}

export async function prepareActorExecution(
  state: CidState,
  w: WorkerState,
  item: QueueItem,
  chatCollector: ProcessCollector,
  observedBinding: { rootTaskId?: string; observedTaskId?: string },
  context: Extract<Awaited<ReturnType<typeof prepareActorContext>>, { ready: true }>,
) {
  const {
    uid, cid, terminalSourceScope, receptionTurn, workingDir, turnToolExtraRoots, actor, processItems,
    workspace, turnAttachmentMetadata, rootCognitionFence, rootTaskTracking, isPersonalRoot,
    kstarTaskSource, sessionId, turnProjectId, turnSpaceId, turnConversationKind,
    rulePointerAccountFence, isCommander, serviceGuestCid, turnLearningDenied,
  } = context;
  const turnProduced = new Set<string>();
  const segmentOutputs = createSegmentOutputs(uid, cid,
    item.runId && terminalSourceScope && !receptionTurn ? [workingDir, ...turnToolExtraRoots] : undefined);
  const review = createTurnReview(uid, cid, item.runId, observedBinding.rootTaskId);
  let rejectedOutput: string | undefined;
  let unverifiedSegment = false;
  let commanderResolvedRuntime: ChatResolvedRuntime | null = null;
  // Gateway replies settle through their own ledger. Only the host that
  // opened a native message lifecycle can request a local result binding.
  // Actual execution config for this turn (unified execution entry). Filled
  // by the resolved-runtime callback (in-process) or at CLI launch, emitted
  // as a live `execution` process event, and persisted on the end-of-turn
  // message as `exec_meta`.
  // Commander loop bubbles: split a commander turn into reasoning segments at
  // each VISIBLE dispatch boundary. `flush` is wired up after the reply buffer
  // exists (below); the dispatch tools call it via `onVisibleDispatch`.
  let cursor = startReplay({ cid, runId: item.runId, actorId: actor.id, turnId: item.turnId });
  let flushSegment = async (): Promise<void> => {};
  // Source-of-truth terminal-delivery signal. Do not infer this later from the
  // process trail: prep/control-plane tools may precede hand_off_to, and that
  // brittle classification is what repeatedly recreated empty tail bubbles.
  let terminalHandoffCompleted = false;
  let botKstarHarness: import('../kstar/bot-kstar-harness').BotKstarHarness | undefined;
  const role = await prepareActorRole(state, w, processItems, {
    item, workspace, observedBinding, fileKinds: turnAttachmentMetadata.attachmentTypes,
    rootCognitionFence, rootTaskTracking, isPersonalRoot, resolvedRuntime: () => commanderResolvedRuntime,
    resolveKstarTaskSource: () => { rootCognitionFence?.(); return kstarTaskSource.resolveSource(); },
    onVisibleDispatch: () => flushSegment(),
    onTerminalHandoff: () => {
      terminalHandoffCompleted = true;
      _terminalHandoffObserverForTest?.();
    },
    onForecastRecorded: async (forecastInfo) => {
      await botKstarHarness?.onForecast(forecastInfo);
    },
  });
  if (role.kind !== 'ready') return { ready: false as const, result: role };
  const { systemPrompt, extraTools, skillList, forceOpenSkillRefs, cliAgent, turnAgentSpec,
    actorInteractive, rootSkillInstructionsCurrent } = role;
  const cognition = await prepareTurnCognition(uid, cid, {
    actor, item, sessionId, systemPrompt, skillList, turnProjectId, turnSpaceId, turnConversationKind,
    turnAttachmentMetadata, terminalSourceScope, external: !!cliAgent, receptionTurn,
    isPersonalRoot, rootTaskTracking, turnLearningDenied,
    rulePointerAccountFence, rootCognitionFence,
    onReuse: () => _recordTaskRunReuseTurn(state, item.turnId),
    onEscalated: source => {
      _recordTaskRunKstarProvenance(state, source);
      if (state.taskRun?.kstarSource && state.taskRun.kstarSource.resolution !== 'bound') {
        state.taskRun.kstarSource.resolution = 'bound';
        state.taskRun.kstarSource.rawStateRead = 'succeeded';
        state.taskRun.kstarSource.taskId = source.taskId;
        if (source.requirementId) state.taskRun.kstarSource.requirementId = source.requirementId;
        if (source.projectionId) state.taskRun.kstarSource.projectionId = source.projectionId;
        delete state.taskRun.kstarSource.reason;
      }
      void botKstarHarness?.markExplicitOpen({
        legacyTaskId: source.taskId,
        legacyRequirementId: source.requirementId,
      });
    },
  });
  const {
    recallCitations, recallProfileMemory, recallAnswerEvidence, recallTaskGoal,
    dispatchedUsage, turnReuseReceiptPrepared, refreshRulePointerPrompt,
  } = cognition;

  if (!item.internalControl) {
    try {
      const { createBotKstarHarness } = await import('../kstar/bot-kstar-harness');
      const isRootActor = isCommander || isPersonalRoot;
      const envelopeId = observedBinding.observedTaskId || (isRootActor ? item.runId : undefined) || item.turnId;
      if (envelopeId) {
        const triggerKind = item.originAutoTaskId
          ? 'routine'
          : (item.nested || (!isRootActor && !context.directUserTurn))
            ? 'delegated'
            : 'interactive';
        const parentEnvelopeId = observedBinding.rootTaskId && observedBinding.rootTaskId !== envelopeId
          ? observedBinding.rootTaskId
          : (!isRootActor ? item.runId : undefined);
        const rawGoal = String(item.sourceMessageText || item.llmPayload || '').trim();
        const cleanGoal = rawGoal.replace(/^<msg\b[^>]*>\s*([\s\S]*?)\s*<\/msg>$/i, '$1').trim() || rawGoal;
        if ((receptionTurn || turnLearningDenied) && state.taskRun) {
          state.taskRun.learningDenied = true;
        }
        botKstarHarness = createBotKstarHarness({
          userId: uid,
          envelopeId,
          ...(actor.kind === 'agent' ? { botId: actor.id } : {}),
          ...(turnSpaceId ? { spaceId: turnSpaceId } : {}),
          conversationId: cid,
          ...(observedBinding.observedTaskId ? { cogseedTaskId: observedBinding.observedTaskId } : {}),
          ...(item.runId ? { rootRunId: item.runId } : {}),
          ...(item.turnId ? { turnId: item.turnId } : {}),
          ...(parentEnvelopeId && parentEnvelopeId !== envelopeId ? { parentEnvelopeId } : {}),
          engineTrack: cliAgent ? 'local-cli' : 'group-chat',
          triggerKind,
          learningPolicy: (receptionTurn || turnLearningDenied) ? 'denied' : 'allowed',
          ...(receptionTurn || turnLearningDenied
            ? { learningDeniedReason: receptionTurn ? 'reception_turn' : serviceGuestCid ? 'service_guest' : 'task_learning_denied' }
            : {}),
          goalText: cleanGoal,
          ...(item.msgId ? { sourceMessageId: item.msgId } : {}),
          ...(skillList?.length ? { skillCatalogIds: skillList } : {}),
          ...(cognition.activeKstarTaskId ? { legacyTaskId: cognition.activeKstarTaskId } : {}),
        });
        await botKstarHarness.beforeTurn();
      }
    } catch (error) {
      log.warn('bot kstar harness init degraded', {
        cid: maskId(cid),
        error: logErrorRef(error),
      });
    }
  }

  // Streaming.
  const modelClient = await import("../../model/client");
  const { streamChatWithModel } = modelClient;
  // Per-turn skill-attribution buffer. Records skill_advertised at runner
  // build time (System A via skill-registry, System B via SkillStore) and
  // skill_invoked at each successful `read_file` of a SKILL.md. Drained
  // at turn-end below using the persisted agent msg id as `turn_id`, so
  // downstream signals JOIN cleanly with text/tool_failure/retry on the
  // same turn. Silent turns (no persisted message) drop the buffer.
  const skillBuffer = createSkillTurnBuffer();
  const invokedSkillIds = new Set<string>();
  const registerFinalOutputResources = async (paths: readonly string[]) => {
    if (!paths.length) return;
    // Trusted external reception runs on a throwaway in-memory model session;
    // its produced-file paths must not be written into the local session
    // (jsonl / context sidecar) as history resources.
    if (receptionTurn) return;
    try {
      const { getSession } =
        await import("../../model/core-agent/session-store");
      const session = await getSession(sessionId);
      for (const absPath of paths) {
        session.addHistoryResource({
          kind: "final_output",
          path: absPath,
          name: path.basename(absPath),
          note: "Produced file shown in this conversation.",
        });
      }
    } catch (err) {
      log.warn(
        `history final-output registration failed cid=${cid} actor=${actor.id}: ${(err as Error).message}`,
      );
    }
  };
  // Interactive web-app artifacts created via `create_artifact` this turn.
  // Attached to the actor's end-of-turn message so the renderer embeds each
  // one as a sandboxed `<iframe>` (`chat-app://`); `agent_id` = this actor,
  // the routing target for a user→artifact interaction result.
  const turnArtifacts: Array<{ id: string; title: string }> = [];
  // The runner emits candidate+taught-pending-review through
  // onCognitionSaveReceipt, so this turn keeps no separate teaching collector.
  const turnCognitionSaveReceipts: NonNullable<GroupMessage["cognition_save_receipts"]> = [];
  const turnAssetUsageClaims: import('../cognition/asset-usage-claim').AssetUsageClaim[] = [];
  const reply = new TurnReply(chatCollector);
  let turnFailureKind: GroupMessageFailureKind | undefined;
  let turnFailureCode = "";
  let originalAcceptancePending:true|undefined;
  const markTurnFailure = (kind: GroupMessageFailureKind, code: string) => {
    // Preserve the first causal failure. Later host-side validation warnings
    // must not overwrite an already-recorded provider/config/CLI failure.
    if (turnFailureKind) return;
    turnFailureKind = kind;
    turnFailureCode = code;
  };
  // Wall-clock moment the terminal agent_run_result event arrived — the
  // internal-link anchor for rebuilding startedAt (completedAt - duration_ms)
  // and firstTokenAt (startedAt + first_token_ms) on the persisted reply.
  // Optional metrics from the managed gateway. Native turns use agentRunTimingData.
  // Wire the commander segment flush now that the reply buffer exists. Called
  // from a visible-dispatch tool BEFORE the dispatched agent runs, so the
  // commander's reasoning since the last flush is persisted as its own `seg`
  // bubble (ts < the agent's), and the post-handback synthesis becomes the next
  // segment. Advance the text and process cursors only after enqueue.
  // `forceTo:[user]` prevents re-dispatching agents named in prose.
  flushSegment = async () => {
    const segment = prepareSegment(cursor, reply.streamedText, processItems.length);
    if (!segment) return;
    const segProcessItems = processItems.slice(cursor.processEnd, segment.next.processEnd);
    // A dispatch boundary is not necessarily a delivery boundary: files made
    // before dispatch are often inputs for the next worker (shots -> video,
    // HTML -> PDF, etc.). Only an explicit publish_outputs declaration may
    // close/finalize files here. Otherwise keep all candidates registered so
    // the end-of-turn selector can see the complete production chain.
    const { ready: segProduced, error } = await segmentOutputs.inspect();
    await enqueueHostMessage({
      uid, cid, fromActorId: actor.id, text: segment.text, forceTo: [USER_ID],
      turn_id: item.turnId, seg: segment.seg, messageId: segment.messageId,
      ...(segProcessItems.length ? { process: segProcessItems } : {}),
      ...(segProduced.length ? { produced: segProduced, runId: item.runId } : {}),
    }, enqueueHostRuntime, segProduced.length ? terminalSourceScope : undefined);
    cursor = segment.next;
    if (segmentOutputs.declared) {
      unverifiedSegment ||= error === 'E_OUTPUT_UNVERIFIED';
      if (error) await review.requireReview(outputReviewReason(error));
      segmentOutputs.close();
      turnProduced.clear();
    }
    // This assistant text now belongs to a separate, actually persisted bubble.
    // A later adoption report must not revive it in the terminal answer.
    reply.afterDispatch();
    await registerFinalOutputResources(segProduced);
  };

  // activityEvents = count of non-error, non-final, non-done events the
  // LLM stream emitted. Used by plan_executor.onTurnFinished to distinguish
  // tool-only turns (final empty is normal) from config / auth bugs (the
  // stream produced literally nothing).
  const progress: {
    agentRunResultAt: number | undefined;
    agentRunTimingData: Record<string, unknown> | undefined;
    backgroundAccepted: true | undefined;
    cliTurnMetrics: GroupMessageMetrics | undefined;
    errText: string | null;
    gatewayDeliveryPhase: 'pre_send' | 'uncertain' | undefined;
    nativeExecutionId: string | undefined;
    turnExecMeta: GroupMessage["exec_meta"] | null;
  } = {
    agentRunResultAt: undefined,
    agentRunTimingData: undefined,
    backgroundAccepted: undefined,
    cliTurnMetrics: undefined,
    errText: null,
    gatewayDeliveryPhase: undefined,
    nativeExecutionId: undefined,
    turnExecMeta: null,
  };
  return {
    ...progress,
    aborted: false,
    activityEvents: 0,
    turnInfrastructureFailure: false,
    ready: true as const, cliAgent, reply, segmentOutputs, turnProduced, markTurnFailure, modelClient,
    turnAgentSpec, refreshRulePointerPrompt, streamChatWithModel, rootSkillInstructionsCurrent,
    cognition, recallAnswerEvidence, turnCognitionSaveReceipts, turnAssetUsageClaims, turnArtifacts,
    skillBuffer, invokedSkillIds, recallCitations, dispatchedUsage, extraTools,
    skillList, forceOpenSkillRefs, actorInteractive, review, recallProfileMemory,
    registerFinalOutputResources, recallTaskGoal, turnReuseReceiptPrepared, botKstarHarness,
    get originalAcceptancePending() { return originalAcceptancePending; },
    set originalAcceptancePending(value: typeof originalAcceptancePending) { originalAcceptancePending = value; },
    get turnFailureKind() { return turnFailureKind; },
    set turnFailureKind(value: typeof turnFailureKind) { turnFailureKind = value; },
    get turnFailureCode() { return turnFailureCode; },
    set turnFailureCode(value: typeof turnFailureCode) { turnFailureCode = value; },
    get cursor() { return cursor; },
    get terminalHandoffCompleted() { return terminalHandoffCompleted; },
    get rejectedOutput() { return rejectedOutput; },
    set rejectedOutput(value: typeof rejectedOutput) { rejectedOutput = value; },
    get commanderResolvedRuntime() { return commanderResolvedRuntime; },
    set commanderResolvedRuntime(value: typeof commanderResolvedRuntime) { commanderResolvedRuntime = value; },
    get unverifiedSegment() { return unverifiedSegment; },
  };
}

export async function executeActorModel(
  state: CidState,
  w: WorkerState,
  item: QueueItem,
  coordinator: CoordinatorTurnContext,
  chatCollector: ProcessCollector,
  observedBinding: { rootTaskId?: string; observedTaskId?: string },
  context: Extract<Awaited<ReturnType<typeof prepareActorContext>>, { ready: true }>,
  turn: Extract<Awaited<ReturnType<typeof prepareActorExecution>>, { ready: true }>,
): Promise<ActorTurnResult | undefined> {
  const {
    turnReceptionScope, cid, actor, uid, workspace, receptionTurn, processItems, replayReferences,
    sessionId, coordinatorLease, turnProjectId, terminalSourceScope, rulePointerAccountFence,
    rootCognitionFence, workingDir, isPersonalRoot, messageText, turnImages, turnPermissionMode,
    turnWriteApproval, turnShellApproval, isCommander, turnSpaceId, rootTaskTracking, kstarTaskSource,
    turnToolExtraRoots, turnHistoryResources, turnAttachmentMetadata, turnConversationKind
  } = context;
  const {
    cliAgent, reply, segmentOutputs, turnProduced, markTurnFailure, modelClient, turnAgentSpec,
    refreshRulePointerPrompt, streamChatWithModel, rootSkillInstructionsCurrent, cognition,
    recallAnswerEvidence, turnCognitionSaveReceipts, turnAssetUsageClaims, turnArtifacts, skillBuffer,
    invokedSkillIds, recallCitations, dispatchedUsage, extraTools, skillList,
    forceOpenSkillRefs, botKstarHarness,
  } = turn;
  if (cliAgent) {
    // Defence-in-depth for the nested-dispatch gate: the gateway runs with
    // the user workspace as cwd and consumes none
    // of the reception ceiling (root, approvals). A trusted reception turn (or
    // any descendant carrying its source actor) must never reach it, so refuse
    // before resolving a cwd or reading any workspace state.
    if (turnReceptionScope) {
      log.warn("reception external delegate refused at execution", {
        cid: maskId(cid),
        actor_id: maskId(actor.id),
      });
      await enqueue({
        uid,
        cid,
        fromActorId: actor.id,
        text: `<span style="color:var(--danger)">${E_RECEPTION_EXTERNAL_DELEGATE_REFUSED}</span>`,
        failure_kind: "validation",
        failure_code: E_RECEPTION_EXTERNAL_DELEGATE_REFUSED,
        forceTo: [USER_ID],
        turn_end: true,
        ...(item.runId ? { runId: item.runId } : {}),
        turn_id: item.turnId,
      });
      await markInFlight(uid, cid, actor.id, false);
      await emitStateChanged(state);
      await _syncStateStatus(state);
      return { kind: "early", failureCode: E_RECEPTION_EXTERNAL_DELEGATE_REFUSED };
    }
    try {
      if (cliAgent.runtime?.kind !== 'p3394-gateway') throw new Error('gateway_runtime_changed');
      const cliRuntime = cliAgent.runtime.cli;
      const cliOut = await runGatewayWithConsent(
        state, w, item, cliAgent, workspace, coordinator, observedBinding, receptionTurn,
        forwardGatewayProcess(state, w, item, processItems, chatCollector, reply, () => { turn.activityEvents++; }),
      );
      if (!cliOut) {
        await _syncStateStatus(state);
        return { kind: "early" };
      }
      if (item.executionReceiptOwner && cliOut.background) {
        turn.backgroundAccepted = true;
        if(await (await import('./execution-receipts')).retainOriginalExternalAcceptance(uid,item.executionReceiptOwner,cliOut.text,cliOut.background.job_id))turn.originalAcceptancePending=true;
      }
      // The peer returned frozen snapshots. Never stamp, edit or register
      // them as mutable workspace paths. Preserve the complete declaration.
      // A remote acceptance still matters for retry safety, even when
      // local Stop wins the race with a successful transport response.
      turn.aborted = !!cliOut.aborted || !!w.abortController?.signal.aborted;
      if (!turn.aborted && cliOut.produced?.length) {
        segmentOutputs.acceptPeerSnapshots(cliOut.produced);
        for (const file of cliOut.produced) turnProduced.add(file);
      }
      if (!turn.aborted) reply.setCliResult(cliOut.text);
      turn.cliTurnMetrics = cliOut.metrics;
      turn.turnExecMeta = gatewayExecutionMeta(cid, actor.id, item, cliRuntime, cliAgent.runtime.model, turn.cliTurnMetrics?.model);
      if (cliOut.error) {
        turn.errText = cliOut.failureCode==='p3394_gateway_error' && item.executionReceiptProducer?.failureText
          ? item.executionReceiptProducer.failureText : t("cli_agent.run_failed_detail", {
          name: cliAgent.name || cliRuntime,
          cli: cliRuntime,
        });
        log.warn("external agent turn failed", {
          cid: maskId(cid),
          actor_id: maskId(actor.id),
          error: logErrorRef(cliOut.error),
        });
        turn.turnInfrastructureFailure ||= !!cliOut.infrastructureFailure;
        markTurnFailure(
          (cliOut.failureKind || "runtime") as import("./visibility").GroupMessageFailureKind,
          cliOut.failureCode || "cli_failed",
        );
      }
      turn.gatewayDeliveryPhase = cliOut.deliveryPhase;
      if (turn.aborted && cliOut.deliveryPhase === 'uncertain') {
        // A local idle Stop/transport cancel receipt does not prove that the
        // original remote execution terminated. Preserve the actual wire
        // phase as non-retryable uncertainty through coordinator recovery.
        turn.errText ||= t('cli_agent.run_failed_detail', { name: cliAgent.name || cliRuntime, cli: cliRuntime });
        turn.turnFailureKind = 'runtime';
        turn.turnFailureCode = 'p3394_execution_uncertain';
        turn.turnInfrastructureFailure = true;
      }
    } catch {
      turn.aborted = !!w.abortController?.signal.aborted;
      turn.errText = turn.aborted ? null : "CLI agent failed unexpectedly.";
      turn.turnInfrastructureFailure = !turn.aborted;
      if (!turn.aborted) markTurnFailure("runtime", "cli_exception");
      log.warn("cli stream failed unexpectedly", {
        cid: maskId(cid),
        actor_id: maskId(actor.id),
      });
    } finally {
      await markInFlight(uid, cid, actor.id, false);
      await emitStateChanged(state);
    }
  } else {
    const readOnlyExtraRoots = [
      ...roleReadRoots(uid, actor),
      ...(item.frozenPersonalInput ? turnHistoryResources.filter(r => r.kind === 'attachment').map(r => r.path) : []),
      ..._referenceAttachmentReadRoots(uid, [...(item.references || []), ...replayReferences], item.frozenPersonalInput),
    ];
    coordinator.setInProcessSessionIsActive(() =>
      modelClient.hasActiveSession(sessionId),
    );
    const signal = w.abortController.signal;
    const stream = createNativeStream(uid, {
      cid, actor, turnId: item.turnId, runId: item.runId, observedTaskId: observedBinding.observedTaskId,
      signal, lease: coordinatorLease, processItems, chatCollector, reply, markTurnFailure,
      cursor: () => turn.cursor, handoffCompleted: () => turn.terminalHandoffCompleted,
      isLive: () => !w.terminated && !state.terminating, emit: event => emit(state, event),
    });
    const { acceptsCallback } = stream;
    const outputs = createNativeOutputCallbacks(uid, cid, {
      turnProduced, producedPaths: state.producedPaths, segmentOutputs, acceptsCallback,
      projectId: turnProjectId, spaceId: terminalSourceScope?.workspace_id,
      validatePublication: () => { rulePointerAccountFence(); rootCognitionFence?.(); },
      onValidation: error => { turn.rejectedOutput = error; },
    });
    try {
      const launch = await prepareNativeModel(uid, {
        cid, actor, item, sessionId, workingDir, isPersonalRoot, observedBinding,
        turnAgentSpec, messageText: actor.kind === 'agent' && !turnReceptionScope && !item.frozenPersonalInput && isMainBotConversationId(cid)
          && !(await _actorTurnIsExternal(uid, cid, actor.id, item.runId))
          ? await withGroupHistory(uid, cid, actor.id, item.msgId, messageText) : messageText, turnImages, processItems,
      });
      turn.nativeExecutionId = launch.nativeExecutionId;
      const { turnThinkingLevel } = launch;
      // Refresh the live prompt after preparation and right before admission.
      rootCognitionFence?.();
      if (refreshRulePointerPrompt) await refreshRulePointerPrompt();
      rulePointerAccountFence(); rootCognitionFence?.();
      const events = admittedActorEvents(state, w, item, () => streamChatWithModel({
        ...(rootSkillInstructionsCurrent ? { beforeModelDispatch: () => {
          rulePointerAccountFence(); rootCognitionFence?.(); rootSkillInstructionsCurrent!();
        } } : {}),
        ...(rootCognitionFence ? { rootCognition: { runId: item.runId!, turnId: item.turnId } } : {}),
        ...launch.options,
        systemPrompt: cognition.systemPrompt,
        ...(recallAnswerEvidence ? { recallAnswerEvidence } : {}),
        ...(turnPermissionMode ? { permissionMode: turnPermissionMode } : {}),
        ...(turnWriteApproval ? { beforeWriteApproval: turnWriteApproval } : {}),
        ...(turnShellApproval ? { beforeShellApproval: turnShellApproval } : {}),
        ...(turnReceptionScope ? { receptionScope: turnReceptionScope } : {}),
        ...nativeTurnObservers({
          actor, cid, turnId: item.turnId, turnThinkingLevel, acceptsCallback,
          turnCognitionSaveReceipts, turnAssetUsageClaims, turnArtifacts, skillBuffer, invokedSkillIds,
          emit: event => emit(state, event),
          recordRuntime(runtime, meta) {
            if (isCommander || isPersonalRoot) turn.commanderResolvedRuntime = runtime;
            turn.turnExecMeta = meta;
          },
        }),
        suppliedAbilityAssets: [...new Map([...recallCitations.map(citation => ({ assetId: citation.assetId, assetVersion: citation.version })),
          ...dispatchedUsage].map(asset => [`${asset.assetId}:${asset.assetVersion}`, asset])).values()],
        ...(turnProjectId ? { projectId: turnProjectId } : {}),
        ...(turnSpaceId ? { spaceId: turnSpaceId } : {}),
        ...outputs,
        ...(botKstarHarness
          ? {
            onBeforeToolExecute: async ({ name }: { name: string }) => {
              await botKstarHarness?.beforeTool(name);
            },
          }
          : {}),
        cacheRetention: "short",
        abortSignal: signal,
        // interrupt-steer: on the top-level turn, fold user messages the
        // user sends mid-run into THIS run. Nested sub-runs (dispatched
        // workers) get no steer — the user can't address a worker, and their
        // synthetic queue is empty anyway.
        ...(item.nested ? {} : {
          drainSteer: () => {
            if (!acceptsCallback()) return [];
            const instructions = drainSteerInto(w, actor, item.runId,
              isCommander || rootTaskTracking ? kstarTaskSource.retainSteer : undefined);
            if (w.steering?.turnId === item.turnId && !signal?.aborted) {
              item.executionFence?.();
              instructions.push(...w.steering.drain());
            }
            return instructions;
          },
          onSteerApplied: () => {
            if (w.steering?.turnId === item.turnId) w.steering.confirmApplied();
          },
        }),
        ...(turnToolExtraRoots.length
          ? { extraRoots: turnToolExtraRoots }
          : {}),
        readOnlyExtraRoots,
        ...(turnHistoryResources.length
          ? { historyResources: turnHistoryResources }
          : {}),
        attachmentMetadata: turnAttachmentMetadata,
        ...(turnConversationKind ? { conversationKind: turnConversationKind } : {}),
        ...(extraTools.length ? { extraTools } : {}),
        ...(skillList !== undefined ? { skillList } : {}),
        ...(forceOpenSkillRefs.length ? { forceOpenSkillRefs } : {}),
        // Skills are NOT project-scoped this round; agent skillList still
        // gates in-process agents' rendered skills and SkillStore.
      }), cognition.assertRulePointerDelivery);
      await stream.consume(events, launch.readDeadline);
    } catch {
      turn.turnInfrastructureFailure = true;
      log.warn('model stream failed unexpectedly', { cid: maskId(cid), actor_id: maskId(actor.id) });
    } finally {
      ({ aborted: turn.aborted, errText: turn.errText, activityEvents: turn.activityEvents, agentRunTimingData: turn.agentRunTimingData, agentRunResultAt: turn.agentRunResultAt } = stream.close());
      if (turn.turnInfrastructureFailure) {
        turn.turnInfrastructureFailure = !turn.aborted;
        turn.errText = t('model.stream_interrupted');
        if (!turn.aborted) markTurnFailure('model', 'model_stream_exception');
      }
      // NOTE: `w.running` is owned by `runWorkerLoop` — it stays `true`
      // through the post-turn enqueue below so `isQuiescent` doesn't
      // briefly report quiescent in the sync window between this finally
      // and the `await enqueue(...)` that fires the next message.
      await markInFlight(uid, cid, actor.id, false);
      // Emit a state_changed so UI roster updates immediately, but don't
      // touch status (status is owned by _syncStateStatus, which runs after
      // the post-turn enqueue below — until then we're still 'running' from
      // the worker's perspective).
      await emitStateChanged(state);
    }
  } // end LLM branch (paired with `if (cliAgent) { ... } else {` above)
}

export async function extractBotKstarProcessTelemetry(
  processItems: readonly ProcessItem[],
  invokedSkillIds?: Set<string>,
): Promise<{
  harnessToolCalls: import('../kstar/envelope-types').BotKstarToolReceipt[];
  harnessScriptExecutions: import('../kstar/envelope-types').BotKstarScriptExecutionReceipt[];
  failedSkillIds: Set<string>;
}> {
  const { isTaskIndicatingTool, collectKstarToolSignals } = await import('../kstar/task-route');
  const {
    extractExitCodeFromToolResult,
    extractSkillScriptInvocation,
    redactScriptTelemetryText,
  } = await import('../kstar/script-telemetry');
  const harnessToolCalls: import('../kstar/envelope-types').BotKstarToolReceipt[] = [];
  const harnessScriptExecutions: import('../kstar/envelope-types').BotKstarScriptExecutionReceipt[] = [];
  const failedSkillIds = new Set<string>();
  const pendingScriptStarts = new Map<string, { skillId: string; script: string; argsSummary?: string }>();
  let nextAtMs = Date.now();
  const nextAtIso = () => new Date(nextAtMs++).toISOString();

  for (const entry of processItems) {
    const ev = entry.event;
    if (!ev || ev.stream !== 'tool' || !ev.data || typeof ev.data !== 'object') continue;
    const data = ev.data as Record<string, unknown>;
    const toolName = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : '';
    const explicitCallId = typeof data.toolCallId === 'string' && data.toolCallId.trim()
      ? data.toolCallId.trim()
      : typeof data.id === 'string' && data.id.trim()
        ? data.id.trim()
        : '';
    const pendingKey = explicitCallId || toolName;
    const rawArgs = (
      data.args && typeof data.args === 'object'
        ? data.args
        : data.arguments && typeof data.arguments === 'object'
          ? data.arguments
          : data.input && typeof data.input === 'object'
            ? data.input
            : undefined
    ) as Record<string, unknown> | undefined;

    if (data.phase === 'start' || data.phase === 'call') {
      const parsed = toolName ? extractSkillScriptInvocation(toolName, rawArgs) : undefined;
      if (parsed && pendingKey) pendingScriptStarts.set(pendingKey, parsed);
      continue;
    }
    if (data.phase !== 'end' && data.phase !== 'result') continue;
    if (!toolName) continue;

    const hasErr = data.isError === true || Boolean(data.error);
    const errStr = typeof data.error === 'string' ? data.error : '';
    const textStr = typeof data.result === 'string' && data.result.trim()
      ? data.result
      : typeof data.output === 'string' && data.output.trim()
        ? data.output
        : typeof data.text === 'string' && data.text.trim()
          ? data.text
          : typeof data.result_preview === 'string'
            ? data.result_preview
            : '';
    const summaryRaw = errStr.trim()
      ? errStr
      : (hasErr
        ? (typeof data.result_preview === 'string' && data.result_preview.trim()
          ? data.result_preview
          : typeof data.output === 'string' && data.output.trim()
            ? data.output
            : typeof data.text === 'string' && data.text.trim()
              ? data.text
              : typeof data.result === 'string'
                ? data.result
                : '')
        : '');
    const receiptAt = nextAtIso();
    harnessToolCalls.push({
      ...(explicitCallId ? { id: explicitCallId } : {}),
      name: toolName,
      status: hasErr ? 'error' : 'ok',
      substantive: isTaskIndicatingTool(toolName),
      ...(summaryRaw.trim() ? { summary: summaryRaw.trim().slice(0, 240) } : {}),
      at: receiptAt,
    });

    const parsedEnd = (pendingKey ? pendingScriptStarts.get(pendingKey) : undefined)
      || extractSkillScriptInvocation(toolName, rawArgs);
    if (pendingKey) pendingScriptStarts.delete(pendingKey);
    if (parsedEnd) {
      invokedSkillIds?.add(parsedEnd.skillId);
      if (hasErr) failedSkillIds.add(parsedEnd.skillId);
      const timedOut = /timed?\s*out/i.test(errStr) || /timed?\s*out/i.test(textStr);
      const exitCode = extractExitCodeFromToolResult({
        exitCode: data.exitCode,
        code: data.code,
        error: errStr,
        text: textStr,
      });
      const stderrExcerpt = hasErr ? redactScriptTelemetryText(errStr || textStr, 600) : undefined;
      const stdoutExcerpt = !hasErr ? redactScriptTelemetryText(textStr, 300) : undefined;
      harnessScriptExecutions.push({
        skillId: parsedEnd.skillId,
        script: parsedEnd.script,
        ...(parsedEnd.argsSummary ? { argsSummary: parsedEnd.argsSummary } : {}),
        status: hasErr ? (timedOut ? 'timed_out' : 'error') : 'ok',
        ...(exitCode !== undefined ? { exitCode } : (hasErr ? { exitCode: 1 } : { exitCode: 0 })),
        ...(stderrExcerpt ? { stderrExcerpt } : {}),
        ...(stdoutExcerpt ? { stdoutExcerpt } : {}),
        at: receiptAt,
      });
    }
  }

  if (!harnessToolCalls.length) {
    for (const toolName of collectKstarToolSignals(processItems).toolNames) {
      harnessToolCalls.push({
        name: toolName,
        status: 'ok',
        substantive: isTaskIndicatingTool(toolName),
        at: nextAtIso(),
      });
    }
  }

  return { harnessToolCalls, harnessScriptExecutions, failedSkillIds };
}

export async function finishActorDelivery(
  state: CidState,
  w: WorkerState,
  item: QueueItem,
  turnStartedAt: number,
  chatCollector: ProcessCollector,
  context: Extract<Awaited<ReturnType<typeof prepareActorContext>>, { ready: true }>,
  turn: Extract<Awaited<ReturnType<typeof prepareActorExecution>>, { ready: true }>,
): Promise<ActorTurnResult> {
  const {
    uid, cid, actor, isPersonalRoot, turnProjectId, turnSpaceId, processItems, rulePointerAccountFence,
    rootCognitionFence, receptionTurn, serviceGuestCid, terminalSourceScope, turnConversationKind,
    turnAttachmentMetadata, sessionId, rootTaskTracking, turnLearningDenied,
  } = context;
  const {
    reply, markTurnFailure, actorInteractive, turnProduced, segmentOutputs, review, turnArtifacts,
    turnCognitionSaveReceipts, cognition, invokedSkillIds, cliAgent, recallProfileMemory,
    registerFinalOutputResources, dispatchedUsage, turnAssetUsageClaims, recallTaskGoal,
    turnReuseReceiptPrepared, skillBuffer, botKstarHarness,
  } = turn;
  turn.aborted ||= !!w.abortController?.signal.aborted;
  // Salvage interrupted text before a coordinator cancellation is classified as a runtime error.
  let workingText = reply.result(turn.cursor, turn.aborted);
  // Interrupted replies are salvaged from the entire stream. Do not replay
  // an earlier raw text fragment alongside the sanitized partial answer.
  if (turn.aborted) chatCollector.discardIntermediateText();
  const coordinatorAbort =
    w.abortSource?.kind === "coordinator" ? w.abortSource : null;
  if (coordinatorAbort) {
    turn.aborted = false;
    if (turn.turnFailureCode !== 'p3394_execution_uncertain') {
      turn.errText = t(`coordinator.${coordinatorAbort.reason}`);
      turn.turnFailureKind = "runtime";
      turn.turnFailureCode = `coordinator_${coordinatorAbort.reason}`;
    }
  }

  // Reconcile before parsing forms and host metadata so raw replay text
  // can never replace the sanitized answer or trigger a second parse.
  if (startsWithProviderCalls(workingText)) {
    workingText = "";
    if (!turn.aborted && !turn.errText) {
      turn.errText = t("model.invalid_reply");
      markTurnFailure("model", "invalid_model_reply");
    }
  }
  const parsedReply = await applyTurnReplyControls(uid, cid, {
    workingText, actor, item, actorInteractive, isPersonalRoot, errText: turn.errText, aborted: turn.aborted || !!coordinatorAbort,
    turnProjectId, turnSpaceId, markTurnFailure,
  });
  workingText = parsedReply.workingText;
  const { form, planInteraction, resumeAfterHandback, resumeAfterForm, createdAgents, createdSkills, actorRunStatus } = parsedReply;
  let { actorTerminalOverride } = parsedReply;

  const turnFinalCandidates = existingProducedFiles(turnProduced, stale => state.producedPaths.delete(stale));
  const { ready: produced, error: outputError } = await segmentOutputs.inspect(turnFinalCandidates);
  // An open plan interaction or input form is usually a review/approval gate,
  // not delivery. Hide heuristic outputs there because they may be downstream
  // inputs to a later stage. Explicitly published outputs are different:
  // review artifacts must remain visible before the user approves the next stage.
  const isNonFinalStage =
    item.outputDelivery === "process" || planInteraction === "open" || !!form;
  const visibleProduced =
    isNonFinalStage && !segmentOutputs.declared ? [] : produced;
  const emptyDirectReply = context.directUserTurn && turnConversationKind !== 'group'
    && ['', 'NO_REPLY', '(no reply)'].includes(workingText.trim())
    && !actorTerminalOverride && !turn.cursor.segments.length && !createdAgents.length && !createdSkills.length;
  const silenceRequested = emptyDirectReply || (turnConversationKind === 'group' && workingText.trim() === 'NO_REPLY');
  const acknowledgeOnly = silenceRequested && context.relay?.allowSilence === true && !isNonFinalStage
    && !turn.aborted && !turn.errText && !outputError && !turn.rejectedOutput && !produced.length && !turnArtifacts.length
    && !createdAgents.length && !createdSkills.length && !turnCognitionSaveReceipts.length && !item.creationDraft
    && !turn.cursor.segments.length && !actorTerminalOverride;
  if (silenceRequested) {
    workingText = acknowledgeOnly ? t('chat.group_no_addition') : '';
    if (!acknowledgeOnly && !isNonFinalStage && !turn.aborted && !turn.errText && !produced.length && !turnArtifacts.length && !item.creationDraft) {
      turn.errText = t('model.invalid_reply');
      markTurnFailure('model', 'invalid_model_reply');
    }
  }
  if (item.creationDraft && !workingText.trim() && !turn.aborted && !turn.errText && !isNonFinalStage) {
    workingText = t('chat.creation_review');
  }

  if (!isNonFinalStage) await review.finish(turn.rejectedOutput || outputError);

  const identity = { cid, actor, item };
  const decision = await decideTurnDelivery(uid, {
    ...identity,
    event: {
      finalText: workingText,
      errText: turn.errText,
      aborted: turn.aborted,
      ...(turn.turnFailureKind ? { failureKind: turn.turnFailureKind } : {}),
      ...(turn.turnFailureCode ? { failureCode: turn.turnFailureCode } : {}),
      ...(form ? { form } : {}),
      ...(planInteraction ? { planInteraction } : {}),
      produced: visibleProduced,
      hasArtifacts: turnArtifacts.length > 0,
      ...(createdAgents.length ? { createdAgents } : {}),
      ...(createdSkills.length ? { createdSkills } : {}),
      activityEvents: turn.activityEvents,
      ...(turn.terminalHandoffCompleted ? { terminalDelivery: true } : {}),
    },
  });
  // A staged marketplace confirmation can be the entire visible reply.
  const turnMarketplaceRequests =
    actor.kind === "commander" && w.pendingMarketplaceRequests?.length
      ? w.pendingMarketplaceRequests.slice()
      : [];
  if (actor.kind === "commander") w.pendingMarketplaceRequests = undefined;
  const extras = { turnArtifacts, turnCognitionSaveReceipts, turnMarketplaceRequests };
  const outcome = visibleDelivery(decision, {
    actor, cursor: turn.cursor, processItems, extras, aborted: turn.aborted, terminalHandoffCompleted: turn.terminalHandoffCompleted,
    unverified: turn.unverifiedSegment || turn.rejectedOutput === 'E_OUTPUT_UNVERIFIED'
      || (!isNonFinalStage && outputError === 'E_OUTPUT_UNVERIFIED'),
  });

  if (outcome.kind === "persist") {
    const runtimeItem = runtimeProcessItem(
      Date.now() - turnStartedAt,
      actorRunStatus,
      turn.aborted,
      !!turn.errText,
      turn.agentRunTimingData,
    );
    appendProcessItem(processItems, runtimeItem, { forceLast: true });
    emit(state, {
      type: "process",
      cid,
      actor: actor.id,
      turn_id: item.turnId,
      data: { type: "event", event: runtimeItem.event },
    });
  }

  // Decide the durable message and observed task from the same facts. A
  // genuine form is always a wait. Only a model-declared wait can go stale.
  let terminalStatus: TaskTerminalStatus | undefined;
  const resolveStatus = async () => {
    const waiting = !!form || planInteraction === 'open' || (actorTerminalOverride === 'waiting_input'
      && (isPersonalRoot || turn.aborted || !await wakeDeclaredWaitAlreadyAnswered(state, item.runId)));
    return actorTurnOutcome({
      aborted: turn.aborted, waiting, errText: turn.errText, actorRunStatus, failureKind: outcome.kind === 'persist' ? outcome.failureKind : undefined,
    });
  };
  let persistedMsg: GroupMessage | null = null;
  let turnL2ReadRecordIds: string[] = [];
  if (outcome.kind === "persist") {
    const replyMetrics = settledReplyMetrics(turn.cliTurnMetrics, turn.agentRunTimingData, turn.agentRunResultAt, turnStartedAt);
    const tailProcessItems = processItems.slice(turn.cursor.processEnd);
    const recall = await prepareMessageRecall(uid, {
      cid, actor, turnId: item.turnId, cognition, isPersonalRoot, turnProjectId, turnSpaceId,
      invokedSkillIds, rulePointerAccountFence, rootCognitionFence,
      native: !cliAgent && !receptionTurn, successful: !outcome.failureKind && !turn.errText && !turn.aborted,
    });
    turnL2ReadRecordIds = recall.turnL2ReadRecordIds;
    if (turnL2ReadRecordIds.length) _recordTaskRunReuseTurn(state, item.turnId);
    const boundary = await resolveDeliveryBoundary(uid, {
      ...identity, outcome, extras, processItems, isPersonalRoot, actorTerminalOverride, memberRunId: state.memberRunId,
      plainReplyCandidate: !cliAgent && !receptionTurn && !isNonFinalStage && !planInteraction && !cognition.activeKstarTaskId
        && !outcome.failureKind && !!workingText.trim() && !turnFinalCandidates.length && !createdAgents.length
        && !createdSkills.length && !turn.agentRunTimingData?.tool_calls,
    });
    outcome.text = boundary.text;
    actorTerminalOverride = boundary.actorTerminalOverride;
    terminalStatus = await resolveStatus();
    const { turnEnd } = boundary;
    let botKstarInlineConfirm: GroupMessage['kstar_envelope_confirm'] | undefined;
    // Delegated child turns carry `outputDelivery === 'process'` (making `isNonFinalStage`
    // true for parent-stage output suppression) yet still complete their own KSTAR turn.
    // Only skip closure when a form/plan interaction is waiting for user input.
    if (botKstarHarness && !(planInteraction === 'open' || Boolean(form))) {
      try {
        const harnessFinalStatus: import('../kstar/envelope-types').BotKstarTerminalStatus = turn.aborted
          ? 'cancelled'
          : (turn.errText || outcome.failureKind || actorRunStatus === 'error' || actorRunStatus === 'failure')
            ? 'failed'
            : (terminalStatus === 'waiting_input' || Boolean(outcome.form) || !turnEnd)
              ? 'waiting_user'
              : 'completed';
        const {
          harnessToolCalls,
          harnessScriptExecutions,
          failedSkillIds,
        } = await extractBotKstarProcessTelemetry(processItems, invokedSkillIds);
        const allInvokedSkillIds = new Set([...invokedSkillIds, ...failedSkillIds]);
        const closed = await botKstarHarness.afterTurn({
          finalStatus: harnessFinalStatus,
          finalText: outcome.text,
          ...(outcome.failureCode ? { failureCode: outcome.failureCode } : {}),
          durationMs: Date.now() - turnStartedAt,
          producedFiles: outcome.produced || [],
          l1RuleIds: cognition.markdownStandingItems.map((entry) => entry.recordId).filter(Boolean),
          l2ReadRefs: turnL2ReadRecordIds,
          invokedSkills: [...allInvokedSkillIds].map((skillId) => ({
            skillId,
            status: failedSkillIds.has(skillId) ? 'error' as const : 'ok' as const,
            at: new Date().toISOString(),
          })),
          ...(harnessScriptExecutions.length ? { scriptExecutions: harnessScriptExecutions } : {}),
          directWrites: turnCognitionSaveReceipts.map((receipt) => ({
            target: 'ontology' as const,
            refId: receipt.id,
            ...(receipt.version !== undefined ? { version: receipt.version } : {}),
            summary: receipt.summary,
            at: new Date().toISOString(),
          })),
          toolCalls: harnessToolCalls,
          ...(cognition.activeKstarTaskId || state.taskRun?.taskId ? { legacyTaskId: cognition.activeKstarTaskId || state.taskRun?.taskId } : {}),
          ...(state.taskRun?.requirementId ? { legacyRequirementId: state.taskRun.requirementId } : {}),
        });
        if (closed?.inlineConfirm) botKstarInlineConfirm = closed.inlineConfirm;
      } catch (error) {
        log.warn('bot kstar harness afterTurn degraded', {
          cid: maskId(cid),
          error: logErrorRef(error),
        });
      }
    }
    const { resultParams, staged } = stageTurnMessage(uid, {
      ...identity, outcome, extras, terminalStatus, turnEnd, actorRunStatus, chatCollector, cursor: turn.cursor, tailProcessItems,
      promotedItemIds: reply.promotedItemIds, turnExecMeta: turn.turnExecMeta, replyMetrics, projectionReceipt: w.projectionReceipt,
      citations: recall.citations, fallback: recall.fallback,
      ...(botKstarInlineConfirm ? { kstarEnvelopeConfirm: botKstarInlineConfirm } : {}),
    });
    const caller = item.parentInvocation;
    if (item.nested && actor.kind === 'agent' && item.outputDelivery === 'process'
      && caller?.toolName === 'dispatch_to' && caller.actorId && caller.sourceMessageId
      && terminalStatus === 'completed' && !outcome.form && (outcome.text.trim() || outcome.produced?.length)) {
      resultParams.delegation_result = { caller_id: caller.actorId, source_message_id: caller.sourceMessageId };
    }
    const nativeResult=!turn.aborted ? item.nativeFormTurn : undefined;
    if (acknowledgeOnly && terminalStatus === 'completed' && turnEnd) resultParams.group_ack = true;
    if(nativeResult){
      const forms=await import('./form-continuation');
      let fence=await forms.captureNativeFormProof(uid,nativeResult.owner,nativeResult.form);
      resultParams.isCurrent=()=>{fence();return !state.terminating;};
      nativeFormResultAdmissions.set(resultParams,async()=>{
        fence=await forms.captureNativeFormProof(uid,nativeResult.owner,nativeResult.form);fence();return fence;
      });
    }
    try {
      const scope = resultParams.turn_end || resultParams.produced?.length ? terminalSourceScope : undefined;
      persistedMsg = await enqueueHostMessage(resultParams, enqueueHostRuntime, scope, terminalStatus === 'completed' ? turn.nativeExecutionId : undefined);
      staged?.commit();
    } finally { nativeFormResultAdmissions.delete(resultParams); }

    if (botKstarHarness?.isOpen() && persistedMsg?.id) {
      const replyId = persistedMsg.id;
      const envId = botKstarHarness.envelopeId;
      void import('../kstar/envelope-store')
        .then(({ updateBotKstarEnvelope }) => updateBotKstarEnvelope(uid, envId, (cur) => (
          cur.replyMessageId ? cur : { ...cur, replyMessageId: replyId }
        )))
        .catch(() => undefined);
    }
    const skillOutcome: 'succeeded' | 'failed' | 'cancelled' | 'skip' =
      terminalStatus === 'completed' && turnEnd ? 'succeeded'
        : terminalStatus === 'waiting_input' || !turnEnd ? 'skip'
          : terminalStatus === 'cancelled' || turn.aborted ? 'cancelled'
            : 'failed';
    await settleVisibleRecall(uid, {
      taskRunId: item.turnId, messageId: persistedMsg.id, projectId: turnProjectId,
      citations: recall.citations, profile: recallProfileMemory,
      finalText: terminalStatus === 'completed' && turnEnd ? outcome.text : undefined,
      skillOutcome,
    });
    if (skillOutcome !== 'skip' && invokedSkillIds.size > 0 && !receptionTurn && !serviceGuestCid && !turnLearningDenied) {
      const recordedSkillAssets = new Set(
        recall.citations
          .filter(citation => (citation.projection_id || '').startsWith('skill-invoked-')
            && String(citation.asset_id || '').startsWith('skill-'))
          .map(citation => String(citation.asset_id)),
      );
      await recordInvokedSkillUsage(
        uid,
        {
          taskRunId: item.turnId,
          messageId: persistedMsg.id,
          projectId: turnProjectId,
          ...(actor.kind === 'agent' ? { agentId: actor.id } : {}),
        },
        invokedSkillIds,
        skillOutcome,
        recordedSkillAssets,
      );
    }
    await registerFinalOutputResources(outcome.produced || []);
  } else if (outcome.kind === "silent" && actor.kind !== "worker") {
    // outcome=silent → bus is NOT going to enqueue a message for this turn.
    // Any placeholder the renderer parked for this actor (e.g. a fresh one
    // created by post-tool process events after the original was consumed
    // by a mid-turn message) needs an explicit signal to clean up; otherwise
    // a "thinking + process info" bubble lingers, vanishing only on
    // page refresh. Anonymous workers never emit UI events (see the stream
    // branch), so they have no placeholder to clean — skip.
    emit(state, {
      type: "turn_silent",
      cid,
      actor: actor.id,
      turn_id: item.turnId,
      ...(turn.terminalHandoffCompleted
        ? { reason: "terminal_handoff" as const }
        : {}),
    });
  }

  if (outcome.kind !== "persist" && botKstarHarness) {
    try {
      const silentStatus: import('../kstar/envelope-types').BotKstarTerminalStatus = turn.aborted
        ? 'cancelled'
        : (turn.errText || actorRunStatus === 'error' || actorRunStatus === 'failure')
          ? 'failed'
          : 'completed';
      const {
        harnessToolCalls,
        harnessScriptExecutions,
        failedSkillIds,
      } = await extractBotKstarProcessTelemetry(processItems, invokedSkillIds);
      const allInvokedSkillIds = new Set([...invokedSkillIds, ...failedSkillIds]);
      await botKstarHarness.afterTurn({
        finalStatus: silentStatus,
        ...(workingText.trim() ? { finalText: workingText.trim() } : {}),
        durationMs: Date.now() - turnStartedAt,
        producedFiles: produced,
        l1RuleIds: cognition.markdownStandingItems.map((entry) => entry.recordId).filter(Boolean),
        l2ReadRefs: turnL2ReadRecordIds,
        invokedSkills: [...allInvokedSkillIds].map((skillId) => ({
          skillId,
          status: failedSkillIds.has(skillId) ? 'error' as const : 'ok' as const,
          at: new Date().toISOString(),
        })),
        ...(harnessScriptExecutions.length ? { scriptExecutions: harnessScriptExecutions } : {}),
        directWrites: turnCognitionSaveReceipts.map((receipt) => ({
          target: 'ontology' as const,
          refId: receipt.id,
          ...(receipt.version !== undefined ? { version: receipt.version } : {}),
          summary: receipt.summary,
          at: new Date().toISOString(),
        })),
        toolCalls: harnessToolCalls,
        ...(cognition.activeKstarTaskId || state.taskRun?.taskId ? { legacyTaskId: cognition.activeKstarTaskId || state.taskRun?.taskId } : {}),
        ...(state.taskRun?.requirementId ? { legacyRequirementId: state.taskRun.requirementId } : {}),
      });
    } catch (error) {
      log.warn('bot kstar silent-turn afterTurn degraded', {
        cid: maskId(cid),
        error: logErrorRef(error),
      });
    }
  }

  if (outcome.kind !== "persist" && invokedSkillIds.size > 0 && !receptionTurn && !serviceGuestCid && !turnLearningDenied) {
    terminalStatus ??= await resolveStatus();
    const silentSkillOutcome: 'succeeded' | 'failed' | 'cancelled' | 'skip' =
      turn.aborted || terminalStatus === 'cancelled'
        ? 'cancelled'
        : (turn.errText || actorRunStatus === 'error' || actorRunStatus === 'failure' || terminalStatus === 'failed')
          ? 'failed'
          : terminalStatus === 'waiting_input'
            ? 'skip'
            : 'succeeded';
    if (silentSkillOutcome !== 'skip') {
      await recordInvokedSkillUsage(
        uid,
        {
          taskRunId: item.turnId,
          projectId: turnProjectId,
          ...(actor.kind === 'agent' ? { agentId: actor.id } : {}),
        },
        invokedSkillIds,
        silentSkillOutcome,
      );
    }
  }

  await settleTurnRecall(uid, {
    cid, actor, taskRunId: item.turnId, runId: item.runId, messageId: persistedMsg?.id,
    successful: actor.kind === 'worker'
      ? !turn.errText && !turn.aborted && !!workingText.trim()
      : terminalStatus === 'completed' && !!persistedMsg?.turn_end,
    workingText, produced, grants: dispatchedUsage, claims: turnAssetUsageClaims, recallTaskGoal,
    currentTaskText: item.sourceMessageText || item.llmPayload || '',
    projectId: turnProjectId, workspaceId: turnSpaceId, conversationKind: turnConversationKind,
    fileKinds: turnAttachmentMetadata.attachmentTypes,
  });

  const finished = { ...identity, aborted: turn.aborted, errText: turn.errText };
  const resumes = await settleAfterDelivery(uid, finished, {
    sessionId, turnReuseReceiptPrepared, rootCognitionFence, persistedMsg, skillBuffer,
    coordinatorStopped: !!coordinatorAbort, resumeAfterHandback, resumeAfterForm, workingText,
    releaseWorker: () => { w.terminated = true; state.workers.delete(actor.id); },
  });
  for (const resume of resumes) {
    await _enqueueOrchestrationResumeFromAgent({ state, fromActorId: actor.id, fromActorName: actor.name, ...resume });
  }
  if (parsedReply.forwardPersonalResult && persistedMsg && terminalStatus === 'completed'
    && workingText.trim() && !item.nested && !item.nativeFormTurn && !receptionTurn && !turn.errText && !turn.aborted && !coordinatorAbort) {
    const account = w.executionFence || captureSessionAccountGuard(uid);
    try {
      const files = [...new Set([...(persistedMsg.produced || []), ...(item.attachments || [])])];
      const { targetCid, reason } = await forwardToMainBot({
        uid, cid, actorId: actor.id, actorName: actor.name || actor.id, messageId: persistedMsg.id,
        goal: item.sourceMessageText || _unwrapLlmTurnPayload(item.llmPayload) || item.llmPayload,
        result: workingText, reason: parsedReply.handbackReason, files, account,
      });
      await enqueueHostMessage({
        uid, cid, fromActorId: actor.id, forceTo: [USER_ID],
        text: t('main_bot.forwarded_reason', { reason }),
        handback_note: { target_cid: targetCid, reason },
        main_bot_handoff_cid: targetCid, internalControl: true, isCurrent: () => { account(); return true; },
      }, enqueueHostRuntime);
    } catch (error) {
      log.warn('main bot handback failed', { cid: maskId(cid), error: logErrorRef(error as Error) });
      await enqueueHostMessage({
        uid, cid, fromActorId: actor.id, forceTo: [USER_ID], text: t('main_bot.forward_failed'),
        internalControl: true, isCurrent: () => { account(); return true; },
      }, enqueueHostRuntime).catch(() => undefined);
    }
  }
  await _syncStateStatus(state);
  await recordTurnStats(uid, finished, {
    turnStartedAt, actorRunStatus, outcome, activityEvents: turn.activityEvents, hasForm: !!form,
    createdAgents: createdAgents.length, createdSkills: createdSkills.length, produced: produced.length,
  });
  scheduleTurnAudits(uid, finished, {
    external: !!cliAgent, receptionTurn, turnLearningDenied, isPersonalRoot, rulePointerAccountFence, rootCognitionFence,
    invokedSkillIds, processItems, turnFailureKind: turn.turnFailureKind, outcome, markdownStandingItems: cognition.markdownStandingItems,
    turnL2ReadRecordIds, rootTaskTracking, agentRunTimingData: turn.agentRunTimingData, turnFinalCandidates, workingText,
  });

  terminalStatus ??= await resolveStatus();
  chatCollector.finish(terminalStatus, outcome.kind === 'persist' ? outcome.failureCode : undefined);
  return {
    kind: "completed",
    text: workingText,
    produced,
    outcome,
    persistedMsg,
    errText: turn.errText || undefined,
    aborted: turn.aborted,
    ...(turn.backgroundAccepted ? { backgroundAccepted: turn.backgroundAccepted } : {}),
    ...(turn.originalAcceptancePending?{originalAcceptancePending: turn.originalAcceptancePending}:{}),
    ...(turn.gatewayDeliveryPhase ? { gatewayDeliveryPhase: turn.gatewayDeliveryPhase } : {}),
    ...(turn.turnInfrastructureFailure ? { infrastructureFailure: true } : {}),
    terminalStatus,
  };
}

// ── Commander tools (plan_set / marketplace / dispatch) ─────────────────

/** Nested dispatch targets that leave this process (CLI child / P3394 gateway)
 *  cannot inherit the trusted reception ceiling: the `cliAgent` branch below
 *  spawns with the user workspace as cwd and never consumes
 *  `turnReceptionScope` or the per-action receiver approvals. A trusted
 *  reception turn may only delegate to an in-process agent, so these targets
 *  are refused before any nested-dispatch preparation or spawn (fail closed,
 *  no fallback to another engine). */
const E_RECEPTION_EXTERNAL_DELEGATE_REFUSED = "E_RECEPTION_EXTERNAL_DELEGATE_REFUSED";
function receptionExternalDelegateRefusal(
  receptionSourceActorId: string | undefined,
  agent: import("../agents").Agent | null | undefined,
): { content: string; isError: true } | null {
  if (!receptionSourceActorId || !agent) return null;
  if (!agentsFeat.isCliAgent(agent) && !agentsFeat.isP3394GatewayAgent(agent)) return null;
  return {
    content: JSON.stringify({
      ok: false,
      error_code: E_RECEPTION_EXTERNAL_DELEGATE_REFUSED,
      error:
        "A trusted reception turn may only delegate to an in-process agent. CLI / P3394-gateway targets run as child processes with the user workspace as cwd and cannot inherit the confirmed reception root nor the receiver's per-action approvals, so this dispatch is refused.",
    }),
    isError: true,
  };
}

interface CoordinatorDispatchContract {
  dependsOn: string[];
  requiredCapabilities: string[];
  accessMode: "read" | "write";
  writeScopes: string[];
  accessRequest: CoordinatorAccessRequest;
}

const MAX_COORDINATOR_CONTRACT_ITEMS = 256;
const MAX_COORDINATOR_CONTRACT_STRING_LENGTH = 16_384;

function normalizeDeclaredToolStringArray(
  value: unknown,
  field: "depends_on" | "required_capabilities",
): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  if (value.length > MAX_COORDINATOR_CONTRACT_ITEMS)
    throw new Error(`${field} has too many entries`);
  const normalized = value.map((item) => {
    if (typeof item !== "string")
      throw new Error(`${field} must contain strings`);
    const text = item.trim();
    if (text.length > MAX_COORDINATOR_CONTRACT_STRING_LENGTH)
      throw new Error(`${field} entry is too long`);
    return text;
  });
  return Array.from(new Set(normalized.filter(Boolean)));
}

function normalizeDeclaredWriteScopes(value: unknown): string[] {
  const invalid = () =>
    new Error("write_scopes must be an array of non-empty strings");
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_COORDINATOR_CONTRACT_ITEMS)
    throw invalid();
  const normalized = value.map((item) => {
    if (typeof item !== "string") throw invalid();
    const scope = item.trim();
    if (
      !scope ||
      scope.length > MAX_COORDINATOR_CONTRACT_STRING_LENGTH
    ) {
      throw invalid();
    }
    return scope;
  });
  return Array.from(new Set(normalized));
}

function resolveCoordinatorAccess(
  workingDir: string,
  modeRaw: unknown,
  scopesRaw: unknown,
): CoordinatorAccessRequest {
  const mode = modeRaw === "read" ? "read" : "write";
  const declared = normalizeDeclaredWriteScopes(scopesRaw);
  const workspace = path.resolve(workingDir);
  const resolved = declared.map((scope) => path.resolve(workspace, scope));
  if (resolved.some((scope) => !isPathAllowed(scope, [workspace]))) {
    throw new Error(
      "write_scopes must stay inside the conversation workspace",
    );
  }
  const canonicalWorkspace = canonicalizePath(workspace);
  const caseSensitive = isFileSystemCaseSensitive(canonicalWorkspace);
  const admissionKey = (scope: string) => {
    const canonical = canonicalizePath(scope);
    return caseSensitive ? canonical : canonical.toLowerCase();
  };
  return {
    mode,
    // These are logical coordination keys. File tools still perform the
    // authoritative sandbox check at execution; admission is not a TOCTOU guard.
    scopes: resolved.length
      ? [...new Set(resolved.map(admissionKey))].sort()
      : [admissionKey(canonicalWorkspace)],
  };
}

function coordinatorDispatchContract(
  workingDir: string,
  target: string,
  input: Record<string, unknown> | null | undefined,
): CoordinatorDispatchContract {
  const dependsOn = normalizeDeclaredToolStringArray(
    input?.depends_on,
    "depends_on",
  );
  const requiredCapabilities = normalizeDeclaredToolStringArray(
    input?.required_capabilities,
    "required_capabilities",
  );
  const writeScopes = normalizeDeclaredWriteScopes(input?.write_scopes);
  // Use the same normalized target as routing. Whitespace must never turn
  // an anonymous read-only helper into a writer in the access ledger.
  const anonymous = !target && !allowLegacyRunWorkerTestRoutes();
  const accessMode = anonymous || input?.access_mode === "read" ? "read" : "write";
  return {
    dependsOn,
    requiredCapabilities,
    accessMode,
    writeScopes,
    accessRequest: resolveCoordinatorAccess(
      workingDir,
      accessMode,
      writeScopes,
    ),
  };
}




/** Host-side approval guard for privileged agent dispatch. When the active
 *  KStar requirement carries a Projection (the host auto-confirms it at task
 *  open), execution is paused until the Projection is confirmed AND a
 *  Forecast is committed. Returns verified provenance IDs — never model
 *  claims — and stamps them onto the current taskRun so the terminal event
 *  carries them. Ordinary chat and tools without an active Projection are
 *  unaffected. */


async function prepareNestedDispatchForTool(
  state: CidState,
  actor: Actor,
  source: "dispatch_to" | "hand_off_to" | "run_worker",
  objective: string,
  task: string,
  contract: CoordinatorDispatchContract,
  runId?: string,
  contextDependencies?: string[],
  resumeStepId?: string,
  resumeToken?: string,
): Promise<PreparedNestedDispatchStep> {
  return prepareNestedDispatchStep(state.uid, state.cid, {
    objective,
    actor_id: actor.kind === "worker" ? null : actor.id,
    actor_name: actor.name,
    actor_kind: actor.kind === "worker" ? "anonymous_worker" : "agent",
    source_tool: source,
    task,
    ...(runId ? { group_chat_run_id: runId } : {}),
    depends_on: contract.dependsOn,
    required_capabilities: contract.requiredCapabilities,
    access_mode: contract.accessMode,
    write_scopes: contract.writeScopes,
    ...(contextDependencies?.length
      ? { context_dependencies: contextDependencies }
      : {}),
    ...(resumeStepId ? { resume_step_id: resumeStepId } : {}),
    ...(resumeToken ? { resume_token: resumeToken } : {}),
  });
}

function blockedNestedDispatchToolResult(prepared: PreparedNestedDispatchStep) {
  return {
    content: JSON.stringify({
      ok: false,
      status: "dispatch_blocked_by_conflict",
      workflow_step_id: prepared.step.id,
      resume_token: prepared.step.resume_token,
      blocked_by_conflict_ids: prepared.step.blocked_by_conflict_ids || [],
      instruction:
        "Resolve the active context conflict, then retry with resume_step_id equal to workflow_step_id.",
    }),
  };
}

function blockedNestedDispatchDependencyResult(
  prepared: PreparedNestedDispatchStep,
  error: unknown,
): { content: string } | null {
  const message = error instanceof Error ? error.message : "";
  const prefix = "workflow step dependencies incomplete: ";
  if (!message.startsWith(prefix)) return null;
  const missingDependencies = message
    .slice(prefix.length)
    .split(",")
    .map((dependency) => dependency.trim())
    .filter((dependency) => safeId(dependency));
  if (!missingDependencies.length) return null;
  return {
    content: JSON.stringify({
      ok: false,
      status: "dispatch_blocked_by_dependencies",
      workflow_step_id: prepared.step.id,
      resume_token: prepared.step.resume_token,
      missing_dependencies: missingDependencies,
    }),
  };
}

async function dependencyResultFromLockedOperation(
  prepared: PreparedNestedDispatchStep,
  operation: () => Promise<unknown>,
): Promise<{ content: string } | null> {
  try {
    await operation();
    return null;
  } catch (error) {
    const blocked = blockedNestedDispatchDependencyResult(prepared, error);
    if (blocked) return blocked;
    throw error;
  }
}

async function checkPreparedNestedDispatchDependenciesForTool(
  state: CidState,
  prepared: PreparedNestedDispatchStep,
): Promise<{ content: string } | null> {
  return dependencyResultFromLockedOperation(prepared, () =>
    checkPreparedNestedDispatchStepDependencies(
      state.uid,
      state.cid,
      prepared.step.id,
    ),
  );
}

async function startPreparedNestedDispatchForTool(
  state: CidState,
  prepared: PreparedNestedDispatchStep,
  runId?: string,
): Promise<{ content: string } | null> {
  // 顺序强约束：本条提交要求按点名顺序协作时，启动依赖步骤之前
  // 校验依赖图；不满足就**不启动**，把原因交回协调者纠正，而不是静默并行执行。
  const sequentialBlock = await _guardSequentialPlanBeforeStart(
    state,
    prepared,
    runId,
  );
  if (sequentialBlock) return sequentialBlock;
  await _beforeNestedDispatchStartForTest?.();
  return dependencyResultFromLockedOperation(prepared, () =>
    startPreparedNestedDispatchStep(
      state.uid,
      state.cid,
      prepared.step.id,
    ),
  );
}

/** 顺序校验闸门：只在「本条提交带顺序意图」时生效，其余路径零影响。 */

interface PreparedDispatchAccessResult<T> {
  kind: "completed" | "blocked";
  value?: T;
  blocked?: { content: string };
}

function abortError(): Error {
  return Object.assign(new Error("Aborted"), { name: "AbortError" });
}

async function cancelQueuedPreparedDispatch(
  state: CidState,
  prepared: PreparedNestedDispatchStep,
): Promise<void> {
  try {
    await (
      _nestedDispatchAttemptHooksForTest?.settleAbort ||
      settleNestedDispatchAbort
    )(
      state.uid,
      state.cid,
      prepared.step.id,
      "Nested dispatch cancelled before access admission.",
    );
  } catch {
    log.warn("queued nested dispatch cancellation settlement invariant", {
      cid: maskId(state.cid),
      step_id: maskId(prepared.step.id),
    });
    throw new Error(
      "queued nested dispatch cancellation settlement failed",
    );
  }
}

async function withPreparedNestedDispatchAccess<T>(input: {
  state: CidState;
  prepared: PreparedNestedDispatchStep;
  runId?: string;
  request: CoordinatorAccessRequest;
  signal?: AbortSignal;
  execute: () => Promise<T>;
}): Promise<PreparedDispatchAccessResult<T>> {
  let release: (() => void) | null = null;
  try {
    if (input.signal?.aborted) {
      release = input.state.accessAdmission.tryAcquire(input.request);
      if (!release) throw abortError();
    } else {
      release = await input.state.accessAdmission.acquire(
        input.request,
        input.signal,
      );
    }
  } catch (error) {
    if ((error as Error)?.name === "AbortError")
      await cancelQueuedPreparedDispatch(input.state, input.prepared);
    throw error;
  }

  try {
    const blocked = await startPreparedNestedDispatchForTool(
      input.state,
      input.prepared,
      input.runId,
    );
    if (blocked) return { kind: "blocked", blocked };
    return { kind: "completed", value: await input.execute() };
  } catch (error) {
    if ((error as Error)?.message === HANDOFF_SETTLEMENT_INVARIANT) {
      throw error;
    }
    try {
      await (
        _nestedDispatchAttemptHooksForTest?.settleInfrastructure ||
        settleNestedDispatchInfrastructureFailure
      )(input.state.uid, input.state.cid, input.prepared.step.id);
    } catch {
      log.warn("nested dispatch infrastructure settlement invariant", {
        cid: maskId(input.state.cid),
        step_id: maskId(input.prepared.step.id),
      });
      throw new Error("nested dispatch infrastructure settlement failed");
    }
    throw new Error("nested dispatch infrastructure failed");
  } finally {
    release();
  }
}


/** Tool result for a nested dispatch parked behind the Wake gate.
 *  `endTurn` is set only by `hand_off_to`: a hand-off is the turn's last act,
 *  and the Agent's reply is projected back into the conversation by the
 *  backend Wake executor, so the Commander must stop here instead of being
 *  nudged by the premature-completion guard into doing the work itself.
 *  `dispatch_to` / `run_worker` keep the caller in the loop (no endTurn). */

/** Wrap a sub-actor's reply + produced files as the `<worker-result>` block the
 * commander reads back. Single source for both the async handback wake and the
 * in-process nested dispatch, so the format the commander parses never
 * drifts between the two. */
type CoordinatorLeaseFactory = typeof startTurnLeaseMonitor;

let _coordinatorLeaseFactory: CoordinatorLeaseFactory = startTurnLeaseMonitor;


type NestedDispatchAttemptHooksForTest = {
  begin?: typeof beginWorkflowStepAttempt;
  execute?: () => Promise<NestedDispatchOutcome>;
  finish?: typeof finishWorkflowStepAttempt;
  beforeRetry?: () => void | Promise<void>;
  afterRetryPreparation?: () => void | Promise<void>;
  settleAbort?: typeof settleNestedDispatchAbort;
  settleInfrastructure?: typeof settleNestedDispatchInfrastructureFailure;
  ensureMember?: typeof ensureAgentMember;
  readMembers?: typeof readMembers;
};

let _nestedDispatchAttemptHooksForTest: NestedDispatchAttemptHooksForTest | null =
  null;

let _beforeNestedDispatchStartForTest: (() => void | Promise<void>) | null =
  null;

let _beforeVisibleDispatchForTest: (() => void | Promise<void>) | null = null;

let _terminalHandoffObserverForTest: (() => void) | null = null;

export function _setCoordinatorLeaseFactoryForTest(
  factory?: CoordinatorLeaseFactory,
): void {
  _coordinatorLeaseFactory = factory || startTurnLeaseMonitor;
}



/** Main-process test seam for nested lifecycle and member-preparation faults. */
export function _setNestedDispatchAttemptHooksForTest(
  hooks: NestedDispatchAttemptHooksForTest | null,
): void {
  _nestedDispatchAttemptHooksForTest = hooks;
}

export function _setBeforeNestedDispatchStartForTest(
  hook: (() => void | Promise<void>) | null,
): void {
  _beforeNestedDispatchStartForTest = hook;
}

export function _setBeforeVisibleDispatchForTest(
  hook: (() => void | Promise<void>) | null,
): void {
  _beforeVisibleDispatchForTest = hook;
}

export function _setTerminalHandoffObserverForTest(
  observer: (() => void) | null,
): void {
  _terminalHandoffObserverForTest = observer;
}









function abortWorkerTurn(
  w: WorkerState,
  source: TurnAbortSource,
): boolean {
  const controller = w.abortController;
  if (controller?.signal.aborted) {
    w.abortSource ||= abortSourceFromSignal(controller.signal);
    return false;
  }
  if (w.abortSource) return false;
  w.abortSource = source;
  controller?.abort(source);
  return true;
}





function extractBlockedFormFromWorkerResult(
  payload: string,
): { form_id: string; agent_id: string } | null {
  const m = /<blocked-on-form\b([^>]*)\/>/i.exec(payload || "");
  if (!m) return null;
  const attrs = parseXmlAttrs(m[1] || "");
  const formId = attrs.form_id || "";
  const agentId = attrs.agent_id || "";
  if (!/^[a-f0-9]{8,64}$/.test(formId) || !safeId(agentId)) return null;
  return { form_id: formId, agent_id: agentId };
}

/** Run a dispatched sub-actor's turn IN-PROCESS, synchronously,
 * inside the caller's (commander's) turn, and return its result as a
 * `<worker-result>` block — the dispatch tool returns this as its tool result,
 * so the commander's stream resumes with the sub-run's full reply in context.
 * This is the single-layer replacement for the old stage → turn-end flush →
 * async worker → `wakeWithWorkerResult` re-wake: the handback IS the tool
 * result. The sub-run is `nested` (skips the global concurrency slot the caller
 * already holds) and chains its abort to the caller's tool signal
 * so a group abort cascades into it. NOT registered in `state.workers`: it is a
 * transient sub-turn, not a scheduled roster worker. */
/** Local machine boundary; never infer execution state from model prose. */
function uncertainDispatchToolResult(content: string = JSON.stringify({
  ok: false, failure_code: 'p3394_execution_uncertain', retryable: false,
  instruction: 'Reconcile the original external execution before an explicit user retry.',
})) {
  return { content, isError: true as const, endTurn: true as const,
    execution: { outcome: 'unknown' as const, reasonCode: 'connector_dispatch_unconfirmed' as const } };
}

function nestedDispatchToolResult(outcome: {ok:true;payload:string}|{ok:false;payload:string;failureCode:string}) {
  return outcome.ok === false && outcome.failureCode === 'p3394_execution_uncertain'
    ? uncertainDispatchToolResult(outcome.payload) : { content: outcome.payload };
}

export async function hasUncertainSubmission(uid: string, cid: string, runId?: string): Promise<boolean> {
  if (!runId) return false;
  const { readRun, hasRunExecutionUncertainty } = await import('./run_store');
  return hasRunExecutionUncertainty(await readRun(uid, cid, runId));
}





export function prepareNestedWorker({
  executionFence, state, actor, ac, runId, parentSignal, parentInvocation, task, dispatchTurnId,
  parentToolProgress, receptionSourceActorId, outputDelivery, kstarDecision, workflowStepId,
  attachments, dispatchedAssetIds
}: {
  executionFence: () => void;
  state: CidState;
  actor: Actor;
  ac: AbortController;
  runId: string;
  parentSignal: AbortSignal;
  parentInvocation: P3394ParentInvocationBinding;
  task: string;
  dispatchTurnId: string;
  parentToolProgress: QueueItem['parentToolProgress'];
  receptionSourceActorId: string;
  outputDelivery: "final" | "process";
  kstarDecision: KStarDecisionRecord;
  workflowStepId: string;
  attachments: string[];
  dispatchedAssetIds: string[];
}) {
  const w: WorkerState = {
    executionFence,
    uid: state.uid,
    cid: state.cid,
    actor,
    queue: [],
    running: true,
    wake: null,
    abortController: ac,
    abortSource: null,
    currentTurnId: null,
    currentRunId: runId || null,
    currentMsgId: null,
    currentTurnOrder: null,
    currentTurnStartedAtMs: null,
    turnsThisActivation: 0,
    terminated: false,
    loopDone: null,
  };
  const abortFromParent = () => {
    abortWorkerTurn(
      w,
      parentSignal
        ? abortSourceFromSignal(parentSignal) || { kind: "parent_abort" }
        : { kind: "parent_abort" },
    );
  };
  if (parentSignal) {
    if (parentSignal.aborted) abortFromParent();
    else parentSignal.addEventListener("abort", abortFromParent, { once: true });
  }
  const sourceActorId = parentInvocation?.actorId || COMMANDER_ID;
  const payload = composeLlmTurnPayload(state.uid, sourceActorId, {
    id: genId12(),
    ts: nowIso(),
    from: sourceActorId,
    to: [actor.id],
    text: task,
  });
  const item: QueueItem = {
    executionFence,
    actor,
    turnId: dispatchTurnId,
    msgId: genId12(),
    fromActorId: sourceActorId,
    ...(parentInvocation ? { parentInvocation } : {}),
    ...(parentToolProgress?{parentToolProgress}:{}),
    ...(receptionSourceActorId ? { receptionSourceActorId } : {}),
    llmPayload: payload,
    nested: true,
    outputDelivery,
    ...(kstarDecision?.required ? { kstarDecision } : {}),
    ...(workflowStepId ? { workflow_step_id: workflowStepId } : {}),
    ...(attachments && attachments.length ? { attachments } : {}),
    ...(dispatchedAssetIds && dispatchedAssetIds.length ? { dispatchedAssetIds } : {}),
    ...(runId ? { runId } : {}),
    ...(runId ? { deferRunTerminal: true } : {}),
  };
  return { w, item, abortFromParent };
}

export async function resolveNestedAgent(actor: Actor, state: CidState, workflowStepId: string): Promise<NestedDispatchOutcome | undefined> {
  if (actor.kind === "agent") {
    try {
      const ensureMember =
        _nestedDispatchAttemptHooksForTest?.ensureMember || ensureAgentMember;
      const readCurrentMembers =
        _nestedDispatchAttemptHooksForTest?.readMembers || readMembers;
      const added = await ensureMember(
        state.uid,
        state.cid,
        actor.id,
        actor.name,
      );
      if (added) {
        const refreshed = await readCurrentMembers(state.uid, state.cid);
        const m = refreshed.actors.find((a) => a.id === actor.id);
        if (m) emit(state, { type: "member_joined", cid: state.cid, actor: m });
      }
    } catch {
      const failureCode = "nested_member_storage_failed";
      const message = "Named Agent membership could not be prepared safely.";
      log.warn("nested dispatch member preparation failed", {
        cid: maskId(state.cid),
        actor_id: maskId(actor.id),
        phase: "member_prepare",
        failure_code: failureCode,
      });
      return completeNestedDispatchOutcome({
        ok: false,
        actor,
        ...(workflowStepId ? { workflowStepId } : {}),
        text: "",
        produced: [],
        failureCode,
        retryable: false,
        infrastructureFailure: true,
        payload: buildWorkerErrorPayload(actor.name || actor.id, message, {
          ...(workflowStepId ? { workflowStepId } : {}),
          aborted: false,
          failureCode,
          retryable: false,
        }),
      });
    }
  }
}

export async function checkNestedAdmission({ runId, actor, state, dispatchTurnId, outputDelivery, workflowStepId }: {
  runId: string;
  actor: Actor;
  state: CidState;
  dispatchTurnId: string;
  outputDelivery: "final" | "process";
  workflowStepId: string;
}): Promise<{ executionRetryOperationId?: string } | NestedDispatchOutcome> {
  let executionRetryOperationId: string | undefined;
  if (runId && actor.kind === 'agent') {
    const { recordRunDispatch, hasRunExecutionUncertainty } = await import('./run_store');
    const ledger = await recordRunDispatch(
      state.uid,
      state.cid,
      runId,
      actor.id,
      dispatchTurnId,
      undefined,
      { ownerFinalDelivery: outputDelivery === 'final' },
    );
    if (hasRunExecutionUncertainty(ledger)) return uncertainNestedDispatchOutcome(actor, workflowStepId);
    const actorLedger = ledger?.actors.find((entry) => entry.agent_id === actor.id);
    executionRetryOperationId = actorLedger?.retry_operation_id;
    if (!ledger
      || ledger.status !== 'running'
      || actorLedger?.terminal !== 'pending'
      || !actorLedger.dispatched.includes(dispatchTurnId)) {
      const failureCode = !ledger
        ? 'run_unavailable'
        : actorLedger?.terminal === 'removed'
          ? 'member_removed'
          : 'run_stopped';
      return completeNestedDispatchOutcome({
        ok: false,
        actor,
        ...(workflowStepId ? { workflowStepId } : {}),
        text: '',
        produced: [],
        failureCode,
        retryable: false,
        payload: buildWorkerErrorPayload(actor.name || actor.id, 'This collaboration target was stopped.', {
          ...(workflowStepId ? { workflowStepId } : {}),
          aborted: true,
          failureCode,
          retryable: false,
        }),
      });
    }
  }
  return { executionRetryOperationId };
}















































/**
 * Layer 2 routing uplift: dispatch IS a task. When the Commander dispatches a
 * NAMED agent (dispatch_to / hand_off_to / named run_worker) and no KStar
 * task is open, the host auto-creates the task + auto-confirmed projection
 * (workspace_policy line, no user confirmation) so the dispatch is governed
 * like the formal task it is. The Commander is then expected to commit a
 * forecast; the guard still enforces it before execution continues.
 *
 * Advisory shaping, never a rejection: if auto-creation fails the dispatch
 * still proceeds ungoverned (same as today) and the failure is logged.
 */


/**
 * Host-side validation of Commander-granted ability assets. The Commander
 * picks assets by id; the host verifies each is in the current confirmed
 * Projection, frozen at the current asset version, and allowed for the target
 * runtime so a hallucinated or stale id can never leak into a delegated turn.
 * Returns the granted ids (deduped, order-preserving) or a tool-error result.
 */
type DispatchedAbilityAssetResolution =
  | { ok: true; assetIds: string[] }
  | { ok: false; error: string };

const DISPATCHED_ASSET_ERRORS = Object.freeze({
  malformed: "`ability_assets` must be an array of asset ids",
  tooMany: "`ability_assets` supports at most 24 assets per dispatch",
  projectionRequired: "Ability assets require a current confirmed Projection.",
  outsideProjection: "Ability assets must be a subset of the current confirmed Projection.",
  projectionStale: "Ability assets are not available at the confirmed Projection version.",
  unauthorized: "Unknown ability asset or unauthorized ability asset.",
  runtimeDenied: "Ability asset is not allowed for this dispatch.",
});

/**
 * Validate a model-selected asset grant by shape, 24-item limit, current
 * readability/authorization and runtime admission. The model may choose from
 * the available catalog; a grant need not be a confirmed-projection subset.
 * Bind the in-use version at read time. Stable errors never echo asset ids,
 * preventing denied grants from becoming an enumeration oracle.
 */
async function resolveDispatchedAbilityAssets(
  uid: string,
  cid: string,
  value: unknown,
  context: AssetRuntimeContext,
): Promise<DispatchedAbilityAssetResolution> {
  void cid;
  if (value === undefined) return { ok: true, assetIds: [] };
  if (!Array.isArray(value)) {
    return { ok: false, error: DISPATCHED_ASSET_ERRORS.malformed };
  }
  const rawIds = value.map((entry) => String(entry || "").trim()).filter(Boolean);
  if (rawIds.length > 24) {
    return { ok: false, error: DISPATCHED_ASSET_ERRORS.tooMany };
  }
  if (!rawIds.length) return { ok: true, assetIds: [] };

  const granted: string[] = [];
  const seen = new Set<string>();
  for (const rawId of rawIds) {
    if (seen.has(rawId)) continue;
    seen.add(rawId);
    let asset: Awaited<ReturnType<typeof readAbilityAsset>> | null = null;
    try {
      asset = await readAbilityAsset(uid, rawId);
    } catch {
      return { ok: false, error: DISPATCHED_ASSET_ERRORS.unauthorized };
    }
    if (!asset) return { ok: false, error: DISPATCHED_ASSET_ERRORS.unauthorized };
    const gate = await evaluateRecallAssetRuntimeEligibility(uid, asset, { ...context, operation: 'explicit_use' });
    // 同 attach：模型明确点名的授予不做软提示否决（"适用场景"由模型在目录里
    // 自行判断），硬闸保留。
    const hardBlocks = gate.reasons;
    if (hardBlocks.length) {
      return { ok: false, error: DISPATCHED_ASSET_ERRORS.runtimeDenied };
    }
    granted.push(asset.id);
  }
  return { ok: true, assetIds: granted };
}

async function blockedByCollaborationGateToolResult(
  uid: string,
  cid: string,
  runId?: string,
): Promise<ReturnType<typeof _toolError> | null> {
  if (await hasUncertainSubmission(uid, cid, runId)) return uncertainDispatchToolResult();
  try {
    const snapshot = await readCollaborationSnapshot(uid, cid);
    if (!snapshot || snapshot.status !== "blocked" || !snapshot.blocking_gate)
      return null;
    const gate = blockingGateForGroupChatRun(snapshot, runId);
    if (!gate) return null;
    return _toolError(
      `Workflow is blocked by collaboration gate "${gate.name}" (${gate.status}). Do not dispatch more agents until the user reviews the gate. Reason: ${gate.reason || "none"}`,
    );
  } catch (err) {
    log.warn(
      `collaboration gate dispatch guard failed cid=${cid}: ${(err as Error).message}`,
    );
    return null;
  }
}

/** 预测快照的知识 pin：只 pin 本轮纳入认知且启用的技能版本 + 当前 KSTAR
 *  任务引用。技能库里的工具技能是能力，不是知识底座，不参与知识归因。
 *  读取失败只降级为空 pin，不影响回合。 */


async function buildCommanderExtraTools(
  state: CidState, w: WorkerState, input: CoordinationOptions,
): Promise<AgentTool[]> {
  const { uid, cid } = w;
  const { item, workspace, resolvedRuntime, onVisibleDispatch, onForecastRecorded } = input;
  const { llmPayload: currentTurnPayload, fromActorId: currentSourceActorId, attachments: currentTurnAttachments,
    msgId: currentSourceMessageId, runId: currentRunId, sourceMessageText: currentSourceMessageText, receptionSourceActorId } = item;
  const { workingDir: coordinatorWorkingDir, turnProjectId, turnSpaceId, turnConversationKind } = workspace;
  const currentProjectId = turnSpaceId ?? turnProjectId;
  const commander = w.actor.kind === 'commander';
  const onTerminalHandoff = commander ? input.onTerminalHandoff : undefined;
  const currentRecallScope: CommanderDispatchContext['currentRecallScope'] = {
    ...(turnProjectId ? { projectId: turnProjectId } : {}),
    ...(turnSpaceId ? { workspaceId: turnSpaceId } : {}),
    ...(commander && turnConversationKind ? { conversationKind: turnConversationKind } : {}),
    ...(commander && input.fileKinds.length ? { fileKinds: input.fileKinds } : {}),
  };
  // Freeze this turn's proof: WorkerState is reused by subsequent FIFO turns.
  const executionFence = w.executionFence || captureSessionAccountGuard(uid);
  const parentUi = Object.freeze({
    uiTurnId: item.turnId, sourceMessageId: item.msgId, actorId: w.actor.id, ...input.observedBinding,
  });
  const expectedParentSessionId = actorSessionId(cid, w.actor);
  const captureParentInvocation = (ctx: ToolContext | undefined, toolName: 'dispatch_to' | 'hand_off_to') => {
    if (ctx?.invocation === undefined) return undefined; // legacy/direct caller, no invented identity
    const parent = Object.freeze({ ...ctx.invocation, ...parentUi,
      ...((currentRunId || state.taskRun?.runId) ? { runId: currentRunId || state.taskRun!.runId } : {}),
    });
    if (!validateParentInvocationBinding(parent) || parent.toolName !== toolName
      || (parent.sessionId !== undefined && parent.sessionId !== expectedParentSessionId)) {
      throw new Error('p3394_parent_invocation_invalid');
    }
    return parent;
  };
  const tools: AgentTool[] = [];
  const dispatch: CommanderDispatchContext = {
    state, w, currentTurnPayload, currentTurnAttachments, currentProjectId,
    currentSourceMessageId, currentRunId, resolvedRuntime, currentRecallScope,
    ...(currentSourceActorId === USER_ID && !item.internalControl && !item.originAutoTaskId && !item.nativeFormTurn
      ? { userMessageId: currentSourceMessageId, requestedResponderId: item.requestedResponderId } : {}),
    onVisibleDispatch, onTerminalHandoff, receptionSourceActorId, executionFence,
    coordinatorWorkingDir, captureParentInvocation,
  };
  // A personal root may dispatch named collaborators and optionally track
  // its own task. Never construct the commander's unrelated management tools.
  if (!commander) {
    if (!input.isPersonalRoot || w.actor.kind !== 'agent') throw new Error('invalid coordination role');
    return [...tools, buildDispatchToTool(dispatch)];
  }

  tools.push(buildAutoTasksListTool(uid, currentProjectId));

  tools.push(buildMarketplaceSearchTool(uid, w));

  tools.push(buildSkillSearchTool(uid));

  // 行动前预测：思考启动后由模型主动冻结，宿主只做校验与落盘。与委派代理
  // 共用同一个构造，避免两条路径各写一份。
  if (currentRunId) {
    const provenance = await _kstarForecastProvenance(uid, cid);
    tools.push(buildKstarForecastTool({
      uid,
      cid,
      runId: currentRunId,
      turnId: w.currentTurnId || undefined,
      ...provenance,
      ...(onForecastRecorded ? { onForecastRecorded } : {}),
    }));
  }

    // 模型明确选择的资产追加到当前任务的 model_selected confirmed 投影，并向用户
    // 提供可撤销卡片；保留宿主自动投影，不替换它。
  tools.push({
    name: "attach_assets_to_task",
    description: [
      "Attach ontology knowledge records to THIS task so they keep applying to its later turns and to delegated work.",
      "Use it after cognition_ontology_query when the task genuinely needs specific ontology records or task-confirmed knowledge pointers.",
      "The host's own preloaded selection stays unchanged; this only ADDS records for the current task.",
      "The user sees a card in the conversation and can revoke the whole attachment with one click — so keep the set small and justified.",
      "At most 6 records per call.",
    ].join(" "),
    executionMode: "parallel",
    inputSchema: {
      type: "object",
      properties: {
        assetIds: {
          type: "array",
          items: { type: "string" },
          description: "Ontology object ids (from cognition_ontology_query or task-confirmed knowledge pointers).",
        },
        reason: {
          type: "string",
          description: "Short reason why this task needs these assets. Shown to the user on the card.",
        },
      },
      required: ["assetIds"],
      additionalProperties: false,
    },
    async execute(input: Record<string, unknown>) {
      try {
        const rawIds = Array.isArray(input?.assetIds)
          ? input.assetIds.map((value) => String(value || "").trim()).filter(Boolean)
          : [];
        const uniqueIds = [...new Set(rawIds)];
        if (!uniqueIds.length) return _toolError("assetIds is required");
        if (uniqueIds.length > 6) return _toolError("attach at most 6 assets per call");
        const reason = String(input?.reason || "").trim().slice(0, 500);
        const turnId = String(w.currentTurnId || "");
        if (!turnId) return _toolError("attach_assets_to_task requires an active turn");
        const { readAbilityAsset } = await import("../cognition/asset-service");
        const { evaluateRecallAssetRuntimeEligibility } = await import("../cognition/asset-read-filter");
        const { cognitionAssetActiveVersion } = await import("../cognition/cognition-asset-read");
        const granted: string[] = [];
        const pinItems: Array<{ assetId: string; home: 'ontology' | 'skill'; title: string; version: string }> = [];
        for (const assetId of uniqueIds) {
          if (!safeId(assetId)) return _toolError("invalid ability asset id");
          const asset = await readAbilityAsset(uid, assetId).catch(() => null);
          if (!asset) return _toolError(DISPATCHED_ASSET_ERRORS.unauthorized);
          const gate = await evaluateRecallAssetRuntimeEligibility(uid, asset, {
            ...currentRecallScope,
            purpose: reason || "model_selected",
            ...(typeof currentSourceMessageText === "string" && currentSourceMessageText
              ? { taskText: currentSourceMessageText }
              : {}),
            operation: 'explicit_use',
          });
          const hardBlocks = gate.reasons;
          if (hardBlocks.length) return _toolError(DISPATCHED_ASSET_ERRORS.runtimeDenied);
          granted.push(asset.id);
          pinItems.push({
            assetId: asset.id,
            home: asset.home === 'skill' || asset.type === 'skill_method' ? 'skill' : 'ontology',
            title: String(asset.title || asset.id).slice(0, 120),
            version: cognitionAssetActiveVersion(asset),
          });
        }

        const { pinAssetsForConversation } = await import("../cognition/pinned-context");
        const pin = await pinAssetsForConversation(uid, {
          conversationId: cid,
          taskRunId: turnId,
          items: pinItems,
          ...(currentRecallScope.workspaceId ? { workspaceId: currentRecallScope.workspaceId } : {}),
          ...(currentRecallScope.projectId ? { projectId: currentRecallScope.projectId } : {}),
          ...(currentRecallScope.conversationKind ? { conversationKind: currentRecallScope.conversationKind } : {}),
        });
        w.projectionReceipt = {
          projectionId: pin.id,
          authorization: 'model_selected',
        };
        return _toolJson({
          ok: true,
          projection_id: pin.id,
          asset_ids: granted,
          attached: granted.length,
          note: "Assets pinned to this conversation; the user can revoke them from the conversation panel.",
        });

      } catch (err) {
        return _toolError((err as Error).message || "attach assets failed");
      }
    },
  });

  tools.push(buildMarketplaceInstallTool(uid, cid, w));

  tools.push(buildDispatchToTool(dispatch), buildHandOffTool(dispatch), buildRunWorkerTool(dispatch));

  tools.push(buildSetConflictStatusTool(uid, cid));

  tools.push(buildResolveConflictTool(uid, cid, currentSourceActorId));

  return tools;
}

export interface CommanderDispatchContext {
  state: CidState;
  w: WorkerState;
  currentTurnPayload: string;
  currentTurnAttachments?: string[];
  currentProjectId?: string;
  currentSourceMessageId?: string;
  userMessageId?: string;
  requestedResponderId?: string;
  currentRunId?: string;
  resolvedRuntime: () => ChatResolvedRuntime | null;
  currentRecallScope: Pick<AssetRuntimeContext, 'projectId' | 'workspaceId' | 'conversationKind' | 'fileKinds'>;
  onVisibleDispatch?: () => Promise<void>;
  onTerminalHandoff?: () => void;
  receptionSourceActorId?: string;
  executionFence: () => void;
  coordinatorWorkingDir: string;
  captureParentInvocation: (ctx: ToolContext | undefined, name: 'dispatch_to' | 'hand_off_to') => P3394ParentInvocationBinding | undefined;
}

/** Both named tools share admission and execution. Handoff commits while the
 * access lease is held. A normal dispatch only records its form after release. */
async function executeNamedDispatch(
  context: CommanderDispatchContext, source: "dispatch_to" | "hand_off_to" | "run_worker",
  input: Record<string, unknown>, ctx: ToolContext,
): ReturnType<AgentTool["execute"]> {
  const {
    state, w, currentTurnPayload, currentTurnAttachments, currentProjectId,
    currentSourceMessageId, currentRunId, resolvedRuntime, currentRecallScope,
    onVisibleDispatch, receptionSourceActorId, executionFence,
    coordinatorWorkingDir, captureParentInvocation,
  } = context;
  const { uid, cid } = w;
  const handoff = source === "hand_off_to";
  // Older integration fixtures replay named workers. Never admit one in production.
  if (source === "run_worker" && !allowLegacyRunWorkerTestRoutes()) {
    return _toolError("Named run_worker is forbidden. Use dispatch_to for formal Agent work.");
  }
  const parentInvocation = source === "run_worker" ? undefined : captureParentInvocation(ctx, source);
  const toRaw = String(input?.to || "").trim();
  const message = String((source === "run_worker" ? input?.task : input?.message) || "").trim();
  const resume = String(input?.resume || "").trim();
  const contextDependencies = Array.isArray(input?.context_dependencies)
    ? input.context_dependencies
        .map((value: unknown) => String(value || "").trim())
        .filter(Boolean)
    : undefined;
  const resumeStepId = String(input?.resume_step_id || "").trim();
  const resumeToken = String(input?.resume_token || "").trim();
  const kstar = normalizeDispatchKStar(input, message, cid);
  let dispatchContract: CoordinatorDispatchContract;
  try {
    dispatchContract = coordinatorDispatchContract(coordinatorWorkingDir, toRaw, input);
  } catch (error) {
    return _toolError((error as Error).message);
  }
  if (!toRaw) return _toolError("`to` is required");
  if (!message) return _toolError(source === "run_worker" ? "`task` is required" : "`message` is required");
  const blocked = await blockedByCollaborationGateToolResult(
    uid,
    cid,
    currentRunId,
  );
  if (blocked) return blocked;
  let resolvedId: string | null;
  try {
    const collaboration = await import('../personal_bot_collaboration');
    if (isMainBotConversationId(cid)) {
      const run = currentRunId ? await (await import("./run_store")).readRun(uid, cid, currentRunId) : undefined;
      const rosterIds = run?.input_snapshot.member_agent_ids ?? [];
      if (!rosterIds.includes(toRaw)) {
        const entries = await Promise.all(rosterIds.map(async id => {
          const ag = await agentsFeat.getAgentForChatDispatch(uid, id).catch(() => null);
          return ag ? `${id} (${ag.name})` : id;
        }));
        return _toolError(`Use an exact assistant ID from the authorized task roster: ${entries.join(', ')}`);
      }
      if (!(await mainBotRoster(uid, cid)).includes(toRaw)) return _toolError('Assistant is no longer available in this workspace.');
      resolvedId = toRaw;
    } else {
      resolvedId = w.actor.kind === 'agent'
        ? await collaboration.resolvePersonalBotToolTarget(uid, cid, currentRunId, w.actor.id, toRaw)
        : await resolveDispatchTarget(uid, cid, toRaw);
    }
    if (!resolvedId) return _toolError(t("errors.unknown_actor", { name: toRaw }));
    if (resolvedId === COMMANDER_ID || resolvedId === USER_ID) {
      return _toolError(`${source} target must be an agent (not commander / user)`);
    }
    await collaboration.assertPersonalBotCollaborationDispatch(
      uid, cid, currentRunId, resolvedId, handoff,
    );
  } catch (error) { return _toolError((error as Error).message); }
  const dispatchAgent = await agentsFeat.getAgentForChatDispatch(uid, resolvedId);
  const externalDelegateRefused = receptionExternalDelegateRefusal(receptionSourceActorId, dispatchAgent);
  if (externalDelegateRefused) return externalDelegateRefused;
  const dispatchActor: Actor = {
    kind: "agent",
    id: resolvedId,
    name: dispatchAgent?.name || resolvedId,
    joined_at: nowIso(),
  };
  const grantedAssets = await resolveDispatchedAbilityAssets(uid, cid, input?.ability_assets, {
    ...currentRecallScope,
    agentId: dispatchActor.id,
    purpose: message,
    taskText: message,
  });
  if (grantedAssets.ok !== true) return _toolError(grantedAssets.error);
  // Layer 2 routing uplift: named dispatch is a formal task. The
  // auto-track flag is captured so the forecast gate is waived ONLY for
  // the dispatch that actually created the task (ONCE semantics).
  const autoTask = await ensureKstarTaskForDispatch(
    uid,
    cid,
    message,
    currentSourceMessageId,
    currentProjectId,
    new Set(resolvedRuntime()?.toolNames || []),
  );
  const prepared = await prepareNestedDispatchForTool(
    state,
    dispatchActor,
    source,
    _unwrapLlmTurnPayload(currentTurnPayload) || currentTurnPayload,
    message,
    dispatchContract,
    currentRunId,
    contextDependencies,
    resumeStepId,
    resumeToken,
  );
  if (prepared.blocked) return blockedNestedDispatchToolResult(prepared);
  const dependencyBlocked =
    await checkPreparedNestedDispatchDependenciesForTool(state, prepared);
  if (dependencyBlocked) return dependencyBlocked;
  const kstarGuard = await guardKstarPrivilegedDispatch(state, { allowHostAutoTracked: autoTask.created });
  if ('content' in kstarGuard) return kstarGuard;
  const pendingWake = await gateNestedAgentWake(
    state,
    dispatchActor,
    source,
    message,
    resume,
    prepared.step.id,
    prepared.step.resume_token,
    kstarDecisionRecord(kstar),
    grantedAssets.assetIds,
    currentRunId,
    handoff && context.requestedResponderId === resolvedId ? context.userMessageId : undefined,
    emit,
  );
  // A deferred handoff ends this turn, but no Agent bubble exists yet.
  if (pendingWake) return pendingWakeToolResult(pendingWake, { endTurn: handoff });
  const execution = await withPreparedNestedDispatchAccess({
    state,
    prepared,
    runId: currentRunId,
    request: dispatchContract.accessRequest,
    signal: ctx?.signal,
    execute: async () => {
      await _beforeVisibleDispatchForTest?.();
      await onVisibleDispatch?.();
      let delegationReceipt: Awaited<ReturnType<typeof recordMainBotDelegationStart>> | undefined;
      if (isMainBotConversationId(cid) && dispatchActor.kind === 'agent') {
        try {
          delegationReceipt = await recordMainBotDelegationStart({
            uid,
            mainCid: cid,
            actorId: dispatchActor.id,
            actorName: dispatchActor.name || dispatchActor.id,
            note: message,
            attachments: currentTurnAttachments,
            account: executionFence,
          });
        } catch (err) {
          log.warn('main bot delegation start card degraded', { cid: maskId(cid), error: logErrorRef(err as Error) });
        }
      }
      let outcome: Awaited<ReturnType<typeof runCoordinatedNestedDispatch>>;
      try {
        outcome = await runCoordinatedNestedDispatch({
          executionFence,
          state,
          ...(parentInvocation ? { parentInvocation } : {}),
          parentSignal: ctx?.signal,
          parentToolProgress: ctx?.emitProgress,
          initialActor: dispatchActor,
          receptionSourceActorId,
          task: message,
          attachments: currentTurnAttachments,
          outputDelivery: handoff ? "final" : "process",
          kstarDecision: kstarDecisionRecord(kstar),
          prepared,
          requiredCapabilities: dispatchContract.requiredCapabilities,
          dispatchedAssetIds: grantedAssets.assetIds,
          runId: currentRunId,
        }, { nestedDispatchDeps, attemptHooks: _nestedDispatchAttemptHooksForTest, emit });
      } catch (err) {
        // A nested dispatch can fail after the running card was persisted
        // (for example a transient infrastructure error between the card
        // write and the worker run). The commander reports the failure to
        // the user, so the card must not stay "running" forever.
        if (delegationReceipt) {
          try {
            await recordMainBotDelegationFinish({
              uid, mainCid: cid, delegationId: delegationReceipt.delegationId,
              actorId: dispatchActor.id, actorName: dispatchActor.name || dispatchActor.id,
              note: message, assistantCid: delegationReceipt.assistantCid,
              forwardedMessageId: delegationReceipt.forwardedMessageId,
              ok: false, waitingForm: false, replyText: '', produced: [],
              account: executionFence,
            });
          } catch (finishError) {
            log.warn('main bot delegation failed card update degraded', {
              cid: maskId(cid), error: logErrorRef(finishError as Error),
            });
          }
        }
        throw err;
      }
      if (delegationReceipt) {
        try {
          await recordMainBotDelegationFinish({
            uid, mainCid: cid, delegationId: delegationReceipt.delegationId,
            actorId: outcome.actor.kind === 'agent' ? outcome.actor.id : dispatchActor.id,
            actorName: outcome.actor.name || dispatchActor.name || dispatchActor.id,
            note: message, assistantCid: delegationReceipt.assistantCid,
            forwardedMessageId: delegationReceipt.forwardedMessageId, ok: outcome.ok,
            waitingForm: Boolean(outcome.ok && outcome.form), replyText: outcome.text,
            produced: outcome.produced, account: executionFence,
          });
        } catch (err) {
          log.warn('main bot delegation finish card degraded', { cid: maskId(cid), error: logErrorRef(err as Error) });
        }
      }
      if (!handoff) return { dispatch: outcome };
      const result = outcome.ok
        ? await finalizeHandoff(context, prepared, outcome, resolvedId, message, resume, _enqueueOrchestrationResumeFromAgent, ctx?.signal)
        : nestedDispatchToolResult(outcome);
      return { result };
    },
  });
  if (execution.kind === "blocked") return execution.blocked!;
  const value = execution.value!;
  if (value.result) return value.result;
  const dispatchResult = value.dispatch!;
  try {
    await _setFormWaitLedgerFromWorkerResult({
      uid,
      cid,
      result: dispatchResult.payload,
      ownerAgentId:
        dispatchResult.actor.kind === "agent"
          ? dispatchResult.actor.id
          : resolvedId,
      ownerAgentName:
        dispatchResult.actor.kind === "agent"
          ? dispatchResult.actor.name || dispatchResult.actor.id
          : dispatchAgent?.name || resolvedId,
      userGoal:
        _unwrapLlmTurnPayload(currentTurnPayload) || currentTurnPayload,
      agentTask: message,
      resume,
      sourceTool: source === "run_worker" ? "run_worker" : "dispatch_to",
    });
  } catch (err) {
    log.warn("dispatch form ledger set failed", { cid: maskId(cid), error: logErrorRef(err as Error) });
  }
  return nestedDispatchToolResult(dispatchResult);
}

function buildDispatchToTool(context: CommanderDispatchContext): AgentTool {
  const personal = context.w.actor.kind === "agent";
  const isMainBot = isMainBotConversationId(context.w.cid);
  return {
    name: "dispatch_to",
    // Parallel-safe: independent dispatches in one turn run concurrently,
    // bounded by dispatchSlots. Nested runs skip the global slot + use distinct
    // sessions; member-seed + jsonl-append are lock-serialized.
    executionMode: "parallel",
    description: [
      ...(personal ? [
        "As the primary assistant, ask an authorized collaborator to do part of your task. Use the exact agent_id in the roster, especially for a required or temporary responder.",
        "Review the returned evidence and keep responsibility for final delivery. Do not repeat a visible contribution. Preserve any pending form on its original task and use resume for the remaining work.",
      ] : [
        "Run a single named agent and get its FULL result back so you can do MORE work on it — you stay in the loop and then synthesize. The agent runs and returns within this same call (no separate later turn); it also posts its own visible reply.",
        "Use this ONLY when you can name a concrete NEXT action you will take this same turn after the agent replies — another dispatch, a tool call, or a synthesis that combines its result with at least one other distinct result. If the only thing left is to deliver the agent's reply, you have no next action — do NOT use this; `hand_off_to` it instead and let its bubble stand.",
        "When you do synthesize, ADD the new material; never restate, re-format, or re-bless the agent's reply — that redundant re-summary is exactly what `hand_off_to` avoids.",
        "In a dependent Agent chain, intermediate Agents use `dispatch_to`. The last requested Agent uses `hand_off_to` when it reviews, edits, validates, or saves the user-facing final deliverable. Do not create a trailing Commander summary after that final Agent.",
        "Use `run_worker` for isolated read-only helper tasks.",
        "If the agent asks the user for missing information with a form while this is part of a broader commander-owned task, include `resume` so the system can resume you after the form is submitted and the agent completes.",
        "`to` is the agent name (recommended, matching the `name` in the \"Agents list\") or the agent_id — it must be an agent (not `commander` / `user`).",
      ]),
      "`message` is the task text, sent verbatim to the agent.",
      // 真实事故（2026-10-15）：指挥官派活时只写"读转写 → 出纪要"、没提纠错，
      // 目标 agent 于是整段跳过它自己工作流里的转写纠错，直接在原始转写上出纪要。
      // 根因不是 agent 偷懒 —— 它老实做了"被要求的事"，而派活那句话比工作流窄。
      // 所以这里明确分工：派活人只说交付物与范围，流程归目标 agent 自己的工作流。
      "State the DELIVERABLE and the scope (which meeting, which materials) — do NOT dictate the",
      "process. A specialist agent runs its own workflow, which may include steps you did not mention",
      "(e.g. correcting the transcript and getting user confirmation before writing minutes). Writing a",
      "narrower instruction than its workflow makes it skip those steps.",
      "**Note**: `@<X>` written in prose is decoration, not a dispatch signal — call this tool to dispatch.",
      "For every delegated task, set `kstar` to `required` or `skip`. Use `required` for durable deliverables, reports, long writing, code changes, reviews, or decision-impacting work, and include `kstar_reason` plus `kstar_expectation`.",
      "Declare `access_mode: read` only when the task will not modify workspace state; use `write` for file, code, or configuration mutations. `write_scopes` are workspace-relative paths. Omitted `access_mode` defaults to `write` and locks the whole conversation workspace. `depends_on` values are workflow step ids returned on prior `<worker-result>` or `<worker-error>` tool results.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description: personal
            ? "A collaborator's exact agent_id from this task's roster, or a unique display name."
            : "Exact target agent_id from the roster.",
        },
        message: {
          type: "string",
          description: isMainBot
            ? MAIN_BOT_HANDOFF_NOTE_DESCRIPTION
            : "Dispatch text, sent verbatim to the target.",
        },
        resume: {
          type: "string",
          description:
            "Optional. What the coordinating assistant should do after this agent blocks on a form, receives the user input, and completes.",
        },
        context_dependencies: { type: "array", items: { type: "string" } },
        depends_on: { type: "array", items: { type: "string" } },
        required_capabilities: { type: "array", items: { type: "string" } },
        access_mode: { type: "string", enum: ["read", "write"] },
        write_scopes: { type: "array", items: { type: "string" } },
        resume_step_id: { type: "string" },
        resume_token: { type: "string" },
        ability_assets: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional. Ability asset ids (from the confirmed projection / your injected asset list) you explicitly grant to the target for THIS task. The target sees ONLY these assets — never a host-side selection. Omit to send no asset context.",
        },
        kstar: {
          type: "string",
          enum: ["required", "skip"],
          description:
            "Tracking decision for this delegated task: required for durable/decision-impacting deliverables, skip for lightweight transient work.",
        },
        kstar_reason: {
          type: "string",
          description:
            "Short reason for the KSTAR decision. Required when kstar is required.",
        },
        kstar_expectation: {
          type: "object",
          description:
            "Predicted first-stage KSTAR episode fields. Required when kstar is required.",
          properties: {
            k_snapshot_ref: { type: "string" },
            situation: { type: "string" },
            task: { type: "string" },
            action_hat: { type: "string" },
            result_hat: { type: "string" },
          },
          required: ["situation", "task", "action_hat", "result_hat"],
          additionalProperties: false,
        },
      },
      required: ["to", "message"],
      additionalProperties: false,
    },
    execute: (input, ctx) => executeNamedDispatch(context, "dispatch_to", input, ctx),
  };
}

function buildHandOffTool(context: CommanderDispatchContext): AgentTool {
  const isMainBot = isMainBotConversationId(context.w.cid);
  return {
    name: "hand_off_to",
    // NOT parallel: hand-off is the deliberate LAST act of the turn (it ends the
    // turn via endTurn), so it never co-runs with sibling dispatches.
    description: [
      "DELIVER a single agent's result to the user: the agent answers directly and its own bubble stands as the answer — you do NOT repeat, re-format, or re-bless it, and your turn ends here (no wasted \"summary\" turn).",
      "This is the DEFAULT whenever the agent's reply is itself what the user asked for — a post, report, analysis, review, diagnosis, or any finished specialist output. If you would only be presenting or blessing the agent's reply, hand off instead of `dispatch_to`.",
      "In a dependent Agent chain, the last requested Agent uses `hand_off_to` when its assigned task reviews, edits, validates, or saves the final deliverable; intermediate Agents use `dispatch_to`. Do not create a trailing Commander summary.",
      "Deliver this answer once. A coach or tutor also needs explicit user selection for future messages. The host verifies the original request. A waiting form stays with its original task.",
      "Do any prep first (search, download, set things up), then hand off as your final action.",
      "If this hand-off is only one outcome inside a broader commander-owned task, include `resume` with exactly what the commander must do after the agent finishes or asks the user for a form; that creates a lightweight suspended-orchestration ledger and will wake the commander when the blocking outcome completes.",
      "Contrast with `dispatch_to`, which you use ONLY when you can name a concrete next action you will run on the result this same turn (you stay in the loop).",
      "`to` is the agent name or agent_id (not `commander` / `user`); `message` is the task text, sent verbatim.",
      "For every delegated task, set `kstar` to `required` or `skip`; include `kstar_reason` and `kstar_expectation` when required.",
      "Declare `access_mode: read` only when the task will not modify workspace state; use `write` for file, code, or configuration mutations. `write_scopes` are workspace-relative paths. Omitted `access_mode` defaults to `write` and locks the whole conversation workspace. `depends_on` values are workflow step ids returned on prior `<worker-result>` or `<worker-error>` tool results.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description:
            "Exact target agent_id from the roster.",
        },
        message: {
          type: "string",
          description: isMainBot
            ? MAIN_BOT_HANDOFF_NOTE_DESCRIPTION
            : "Task text, sent verbatim to the agent.",
        },
        resume: {
          type: "string",
          description:
            "Optional. Use only when this hand-off blocks a broader commander-owned task; say what the commander should do after this agent completes or finishes collecting user input.",
        },
        context_dependencies: { type: "array", items: { type: "string" } },
        depends_on: { type: "array", items: { type: "string" } },
        required_capabilities: { type: "array", items: { type: "string" } },
        access_mode: { type: "string", enum: ["read", "write"] },
        write_scopes: { type: "array", items: { type: "string" } },
        resume_step_id: { type: "string" },
        resume_token: { type: "string" },
        ability_assets: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional. Ability asset ids (from the confirmed projection / your injected asset list) you explicitly grant to the target for THIS task. The target sees ONLY these assets — never a host-side selection. Omit to send no asset context.",
        },
        kstar: {
          type: "string",
          enum: ["required", "skip"],
          description:
            "Commander decision for this delegated task: required for durable/decision-impacting deliverables, skip for lightweight transient work.",
        },
        kstar_reason: {
          type: "string",
          description:
            "Short reason for the KSTAR decision. Required when kstar is required.",
        },
        kstar_expectation: {
          type: "object",
          description:
            "Predicted first-stage KSTAR episode fields. Required when kstar is required.",
          properties: {
            k_snapshot_ref: { type: "string" },
            situation: { type: "string" },
            task: { type: "string" },
            action_hat: { type: "string" },
            result_hat: { type: "string" },
          },
          required: ["situation", "task", "action_hat", "result_hat"],
          additionalProperties: false,
        },
      },
      required: ["to", "message"],
      additionalProperties: false,
    },
    execute: (input, ctx) => executeNamedDispatch(context, "hand_off_to", input, ctx),
  };
}

function buildRunWorkerTool(context: CommanderDispatchContext): AgentTool {
  return {
    name: "run_worker",
    // Parallel-safe: independent sub-tasks in one turn run concurrently,
    // bounded by dispatchSlots. See dispatch_to above.
    executionMode: "parallel",
    description: [
      "Run ONE isolated auxiliary sub-task using an anonymous read-only helper. It returns its result to you within this call.",
      "Use `dispatch_to` for formal Agent work. Keep coupled work and requests for your own execution with you.",
      "Set `kstar` to `required` or `skip`. Include `kstar_reason` and `kstar_expectation` when required.",
      "Use `access_mode: read` or omit it. `depends_on` contains workflow step ids returned by prior calls.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description:
            "One isolated sub-task with an explicit boundary and expected result, sent verbatim to the worker. Do not assign a coupled milestone chain or work that needs shared evolving context.",
        },
        context_dependencies: { type: "array", items: { type: "string" } },
        depends_on: { type: "array", items: { type: "string" } },
        required_capabilities: { type: "array", items: { type: "string" } },
        access_mode: { type: "string", enum: ["read"] },
        resume_step_id: { type: "string" },
        resume_token: { type: "string" },
        ability_assets: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional. Ability asset ids (from the confirmed projection / your injected asset list) you explicitly grant to the worker for THIS sub-task. The worker sees ONLY these assets — never a host-side selection. Omit to send no asset context.",
        },
        kstar: {
          type: "string",
          enum: ["required", "skip"],
          description:
            "Commander decision for this delegated task: required for durable/decision-impacting deliverables, skip for lightweight transient work.",
        },
        kstar_reason: {
          type: "string",
          description:
            "Short reason for the KSTAR decision. Required when kstar is required.",
        },
        kstar_expectation: {
          type: "object",
          description:
            "Predicted first-stage KSTAR episode fields. Required when kstar is required.",
          properties: {
            k_snapshot_ref: { type: "string" },
            situation: { type: "string" },
            task: { type: "string" },
            action_hat: { type: "string" },
            result_hat: { type: "string" },
          },
          required: ["situation", "task", "action_hat", "result_hat"],
          additionalProperties: false,
        },
      },
      required: ["task"],
      additionalProperties: false,
    },
    execute: (input, ctx) => executeAuxiliaryWorker(context, input, ctx),
  };
}

async function executeAuxiliaryWorker(
  context: CommanderDispatchContext, input: Record<string, unknown>, ctx: ToolContext,
): ReturnType<AgentTool["execute"]> {
  const toRaw = String(input?.to || "").trim();
  if (toRaw) return executeNamedDispatch(context, "run_worker", input, ctx);
  const { state, w, currentTurnPayload, currentTurnAttachments, currentRunId, currentRecallScope,
    receptionSourceActorId, executionFence, coordinatorWorkingDir } = context;
  const { uid, cid } = w;
  if (!allowLegacyRunWorkerTestRoutes() && (input?.access_mode === 'write'
    || (Array.isArray(input?.write_scopes) && input.write_scopes.length))) {
    return _toolError("Anonymous run_worker is read-only. Formal Agent work must use dispatch_to.");
  }
  const task = String(input?.task || "").trim();
  const contextDependencies = Array.isArray(input?.context_dependencies)
    ? input.context_dependencies
        .map((value: unknown) => String(value || "").trim())
        .filter(Boolean)
    : undefined;
  const resumeStepId = String(input?.resume_step_id || "").trim();
  const resumeToken = String(input?.resume_token || "").trim();
  const kstar = normalizeDispatchKStar(input, task, cid);
  let dispatchContract: CoordinatorDispatchContract;
  try {
    dispatchContract = coordinatorDispatchContract(coordinatorWorkingDir, toRaw, input);
  } catch (error) {
    return _toolError((error as Error).message);
  }
  if (!task) return _toolError("`task` is required");
  const blocked = await blockedByCollaborationGateToolResult(
    uid,
    cid,
    currentRunId,
  );
  if (blocked) return blocked;
  const workerActor: Actor = {
    kind: "worker",
    id: genId12(),
    name: "Worker",
    joined_at: nowIso(),
  };
  const grantedAssets = await resolveDispatchedAbilityAssets(uid, cid, input?.ability_assets, {
    ...currentRecallScope,
    purpose: task,
    taskText: task,
  });
  if (grantedAssets.ok !== true) return _toolError(grantedAssets.error);
  const prepared = await prepareNestedDispatchForTool(
    state,
    workerActor,
    "run_worker",
    _unwrapLlmTurnPayload(currentTurnPayload) || currentTurnPayload,
    task,
    dispatchContract,
    currentRunId,
    contextDependencies,
    resumeStepId,
    resumeToken,
  );
  if (prepared.blocked) return blockedNestedDispatchToolResult(prepared);
  const kstarGuard = await guardKstarPrivilegedDispatch(state);
  if ('content' in kstarGuard) return kstarGuard;
  const workerExecution = await withPreparedNestedDispatchAccess({
    state,
    prepared,
    runId: currentRunId,
    request: dispatchContract.accessRequest,
    signal: ctx?.signal,
    execute: () =>
      runNestedDispatchAttemptLifecycle({
        state,
        actor: workerActor,
        stepId: prepared.step.id,
        ...(ctx?.signal ? { parentSignal: ctx.signal } : {}),
        execute: () =>
          runNestedDispatch(
            state,
            nestedDispatchDeps,
            ctx?.signal,
            workerActor,
            task,
            currentTurnAttachments,
            "process",
            kstarDecisionRecord(kstar),
            prepared.step.id,
            grantedAssets.assetIds,
            currentRunId,
            receptionSourceActorId,
            undefined,
            ctx?.emitProgress,
            executionFence,
          ),
      }, _nestedDispatchAttemptHooksForTest),
  });
  if (workerExecution.kind === "blocked")
    return workerExecution.blocked!;
  return nestedDispatchToolResult(workerExecution.value!.outcome);
}


const busStopRuntime: BusStopRuntime = {
  abortWorkerTurn,
  backendConversationCanceller: _backendConversationCancellerForTest,
  emit,
  emitStateChanged,
  syncStateStatus: _syncStateStatus,
  recordTaskRunOutcome: _recordTaskRunOutcome,
  invalidateOriginalKstarSource,
};

export function abort(uid: string, cid: string, options?: AbortRunOptions): Promise<void> {
  return abortWithRuntime(uid, cid, options, {
    ...busStopRuntime,
    backendConversationCanceller: _backendConversationCancellerForTest,
  });
}

// ── Cleanup ──────────────────────────────────────────────────────────────

export async function dropConv(uid: string, cid: string): Promise<void> {
  const k = cidKey(uid, cid);
  const state = _cids.get(k);
  if (!state) return;
  state.terminating = true;
  state.accessAdmission.abortWaiters();
  if (state.pendingEnqueues > 0) {
    await new Promise<void>((resolve) =>
      state.pendingEnqueueWaiters.add(resolve),
    );
  }
  const loopPromises: Promise<void>[] = [];
  for (const [, w] of state.workers) {
    // Mark terminated so the runWorkerLoop exits its outer while at the
    // next wake, instead of looping forever on a stale `state` reference
    // after we drop it from `_cids`.
    w.terminated = true;
    try {
      abortWorkerTurn(w, { kind: "group_abort" });
    } catch {
      /* ignore */
    }
    w.queue.length = 0;
    const wake = w.wake;
    w.wake = null;
    wake?.();
    if (w.loopDone) loopPromises.push(w.loopDone);
  }
  await Promise.allSettled(loopPromises);
  while (state.backgroundWrites.size > 0) {
    await Promise.allSettled([...state.backgroundWrites]);
  }
  state.workers.clear();
  state.listeners.clear();
  // A late post-turn enqueue must not recreate a fresh runtime while the old
  // worker is unwinding. Keeping the terminating state registered until here
  // makes that enqueue land in the doomed queue, which is discarded now.
  if (_cids.get(k) === state) _cids.delete(k);
}

export function _cidStateForTest(uid: string, cid: string): CidState | null {
  return _cids.get(cidKey(uid, cid)) || null;
}

// Historical prompt contract retained for the space and reception isolation
// fixtures. Live gateway requests never include this host-side history frame.
const CLI_PROMPT_MAX_BYTES = 200 * 1024;

async function _buildCliPrompt(
  uid: string,
  cid: string,
  agent: import("../agents").Agent,
  item: QueueItem,
  slice: GroupMessage[],
  bridgeHistory: boolean,
  spaceId?: string,
  reception = false,
): Promise<string> {
  // Slash-command fast-path: when the user sends `/foo …` to a CLI agent,
  // forward the raw text so the CLI's own slash dispatcher (built-ins +
  // project `.claude/commands/*.md`) sees the leading `/`. Without this,
  // the chat_cli_agent.md frame buries the slash beneath the agent
  // identity + output-protocol + history block, and the CLI parser never
  // fires. Only applies to direct user → CLI dispatch — form submissions
  // and agent-to-agent forwards keep the full frame.
  if (item.fromActorId === USER_ID && !decodeSubmission(item.llmPayload)) {
    const rawUserText = _unwrapLlmTurnPayload(item.llmPayload);
    if (rawUserText) {
      const stripped = _stripLeadingRecipientMention(
        rawUserText,
        agent.name || "",
        agent.agent_id,
      );
      if (_isSlashCommand(stripped)) {
        return stripped;
      }
    }
  }

  // Layout = `chat_cli_agent.md` (static frame) + `chat_cli_coding_protocol.md`
  // (coding-only). The static-first / runtime-last split keeps the
  // CLI's prompt cache stable across turns: identity + protocol stay
  // byte-identical, attachments / task body change.
  const { prompts } = await import("../../prompts/loader");
  // ── Output protocol — coding agents only ────────────────────────
  // Non-coding CLIs (openclaw / opencode / hermes) get an empty block
  // and never see the project-dir-switching rules — the host doesn't
  // route their cwd through `coding_project_dir` and the form
  // wouldn't fire on their submissions anyway.
  const cli = agent.runtime?.kind === "cli" ? agent.runtime.cli : "";
  let outputProtocolBlock = "";
  if (agentsFeat.cliIsCodingAgent(cli)) {
    const inputs = Array.isArray(agent.inputs) ? agent.inputs : [];
    const projectDirInput = inputs.find(
      (f: any) => f.id === agentsFeat.PROJECT_DIR_INPUT_ID,
    );
    const projectDirLabel =
      projectDirInput &&
      typeof projectDirInput.label === "string" &&
      projectDirInput.label.trim()
        ? projectDirInput.label
        : "Project directory";
    outputProtocolBlock = prompts
      .load("chat_cli_coding_protocol", {
        agent_id: agent.agent_id,
        project_dir_label: projectDirLabel,
      })
      .trim();
  }

  // ── Space instructions — the conversation's space scope.
  // Mirrors `core-agent/runner.ts`, which injects the same block for
  // in-process agents: low-churn user configuration, so it sits ahead of
  // the runtime region and stays byte-identical across turns. Without it a
  // CLI agent is told its name, the protocol, and the task — but nothing
  // about the space it was summoned into, so standing rules like a repo
  // path never reach it and it guesses from cwd instead.
  // Instructions only: the in-process context policy arbitrates space
  // status / memory layers that this frame does not carry.
  let projectBlock = "";
  // Space instructions are private host configuration; reception descendants
  // must not receive them.
  if (spaceId && !reception) {
    const spacesFeat = await import("../spaces");
    projectBlock = spacesFeat.formatSpaceInstructionsForSystemPrompt(
      uid,
      spaceId,
    );
  }

  // ── Attachments — collected across the whole slice + this dispatch
  // De-duplicate by absolute path; preserve oldest-first order.
  // 空间会话附件在空间目录（spaces/<sid>/chat_attachments/<cid>/）
  const attDir = chatAttachmentDirForConversation(uid, cid, null, spaceId || null);
  const allAtts: string[] = [];
  const seenAtts = new Set<string>();
  const collect = (names: string[] | undefined) => {
    if (!Array.isArray(names)) return;
    for (const n of names) {
      const abs = path.join(attDir, n);
      if (!seenAtts.has(abs)) {
        seenAtts.add(abs);
        allAtts.push(abs);
      }
    }
  };
  // Trusted reception descendants only see this dispatch's own attachments; the
  // slice-wide scan would expose local conversation file paths.
  if (!reception) for (const m of slice) collect(m.attachments);
  collect(item.attachments);
  const attachmentsBlock = allAtts.length
    ? `## Attachments\n${allAtts.map((a) => `- ${a}`).join("\n")}`
    : "";
  const filesBlock = attachmentsBlock;

  // ── Task body — submission unwrap if the dispatch was a form-submit.
  // When the user confirmed the input form, the dispatched payload is
  // metadata (`<agent-input-submission>` + a values summary) — handing
  // that to a coding CLI gives it nothing actionable. Walk the slice
  // backward to recover the most recent user message that ISN'T
  // another submission and use it as the real task; append the
  // confirmed values as extra context. cwd is already routed via
  // `state.coding_project_dir`, so we strip `project_dir` from the
  // confirmed-parameters block.
  const submission = decodeSubmission(item.llmPayload);
  let taskBody: string;
  if (submission) {
    let originalTask = "";
    for (let i = slice.length - 1; i >= 0; i--) {
      const m = slice[i];
      const txt = (m.text || "").trim();
      if (m.from !== "user" || !txt) continue;
      if (decodeSubmission(txt)) continue;
      originalTask = txt;
      break;
    }
    const lines: string[] = [originalTask || item.llmPayload];
    const extraValues = Object.entries(submission.values)
      .filter(([k]) => k !== "project_dir")
      .map(
        ([k, v]) => `- ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`,
      );
    if (extraValues.length) {
      lines.push("", "## Confirmed parameters", ...extraValues);
    }
    taskBody = lines.join("\n");
  } else {
    taskBody = item.llmPayload;
  }

  const sharedContextBlock = reception
    ? ""
    : await buildActiveSharedTaskContextBlock(uid, cid);

  const render = (conversationBlock: string) =>
    renderPromptWithSharedRules(
      prompts,
      "chat_cli_agent",
      {
        agent_name: agent.name || agent.agent_id,
        agent_description: (
          agent.description_en ||
          agent.description_zh ||
          ""
        ).trim(),
        output_protocol_block: outputProtocolBlock,
        project_block: projectBlock,
        language_block: buildLanguageDirective(getUiLanguage()),
        attachments_block: filesBlock,
        conversation_block: conversationBlock,
        shared_task_context_block: sharedContextBlock,
        task_body: taskBody,
        runtime_datetime_block: buildRuntimeDatetimeBlock(),
      },
      false,
    );

  // Reception descendants never bridge the local transcript (or its imported
  // summary) into the child process; only the dispatch task is forwarded.
  if (!bridgeHistory || reception) return render("");

  const history = _priorVisibleCliHistory(item, slice);
  if (!history.length) return render("");

  const sliceLines: string[] = [];
  for (const m of history) {
    const to = (m.to || []).join(",") || "-";
    if (m.imported_seed) continue; // The seed is added once, separately below.
    const text = modelHistoryText(m, false).replace(/\r/g, "").trim();
    if (!text) continue;
    sliceLines.push(`[${m.from} → ${to}] ${text}`);
  }

  // Imported-conversation context: when a prior commander message carries a
  // distilled model_text summary (session import), surface it to the CLI so
  // it doesn't have to re-derive "what was done / what can't be dropped"
  // from a cold start. This is the compressed CogSeed-side context the user
  // expects to travel with the handoff — without it a cold CLI re-scans the
  // whole workspace (slow first turn). Reads the conversation file directly
  // (not the actor-scoped slice) because the seed's model_text is exactly
  // what the CLI must not have to re-discover.
  const importedSummary = await _extractImportedCliContext(uid, cid);
  if (importedSummary) {
    sliceLines.unshift(
      `[commander → user] ${formatImportedBackground(importedSummary)}`,
    );
    sliceLines.push(
      `[系统] 以上导入内容为背景。以本次派发的任务为准，只为当前任务做必要的检查。`,
    );
    log.info(`cli prompt: injected imported context cid=${cid} agent=${agent.agent_id} chars=${importedSummary.length}`);
  }

  if (!sliceLines.length) return render("");

  const baseBytes = Buffer.byteLength(render(""), "utf8");
  if (baseBytes >= CLI_PROMPT_MAX_BYTES) {
    log.warn(
      `cli prompt: base exceeds cap; sending minimal prompt cid=${cid} agent=${agent.agent_id}`,
    );
    return render("");
  }
  const sliceBudget = CLI_PROMPT_MAX_BYTES - baseBytes;
  const kept: string[] = [];
  let used = 0;
  for (let i = sliceLines.length - 1; i >= 0; i--) {
    const lineBytes = Buffer.byteLength(sliceLines[i] + "\n", "utf8");
    if (used + lineBytes > sliceBudget) break;
    kept.unshift(sliceLines[i]);
    used += lineBytes;
  }
  const truncated = kept.length < sliceLines.length;
  if (truncated) {
    log.warn(
      `cli prompt: trimmed ${sliceLines.length - kept.length}/${sliceLines.length} oldest slice rows cid=${cid} agent=${agent.agent_id}`,
    );
  }
  const conversationBlock = `## Conversation so far${truncated ? " (truncated)" : ""}\n${kept.join("\n")}`;
  return render(conversationBlock);
}

// Exported (with `_…ForTest` suffix mirroring `_buildAgentsIndexBlockForTest`)
// so the assembled CLI frame can be asserted without spawning a CLI.
export async function _buildCliPromptForTest(
  uid: string,
  cid: string,
  agent: import("../agents").Agent,
  item: QueueItem,
  slice: GroupMessage[],
  bridgeHistory: boolean,
  spaceId?: string,
  reception = false,
): Promise<string> {
  return _buildCliPrompt(
    uid,
    cid,
    agent,
    item,
    slice,
    bridgeHistory,
    spaceId,
    reception,
  );
}

function _priorVisibleCliHistory(
  item: QueueItem,
  slice: GroupMessage[],
): GroupMessage[] {
  const idx = slice.findIndex((m) => m.id === item.msgId);
  return idx >= 0 ? slice.slice(0, idx) : slice;
}

/** Distilled summary from an imported conversation's commander seed message
 *  (materialize writes `model_text` = "以下是用户从...提炼简报...<summary>").
  *  Returns the trimmed summary, or '' when there is none. */
async function _extractImportedCliContext(uid: string, cid: string): Promise<string> {
  const re = /以下是用户从[^\n]*提炼简报[^\n]*\n*\s*([\s\S]+)/;
  try {
    const chats = await import("../chats");
    // Resolve the conversation's project so the correct jsonl (root vs
    // project-scoped) is read for the seed's model_text.
    let projectId: string | null = null;
    try {
      const conv = await chats.getConversation(uid, cid);
      projectId = (conv as any)?.project_id ?? null;
    } catch { /* fall through — root path read below */ }
    const page = await chats.getMessagesPage(uid, cid, 2000, null, projectId || null);
    const messages = page.history;
    for (const m of messages) {
      const modelText = m.model_text;
      if (m.from !== "commander" || typeof modelText !== "string") continue;
      if (m.imported_seed || modelText.startsWith('以下是用户从')) {
        const parsed = parseSeedModelText(modelText);
        if (parsed.summary || parsed.currentRequest) return parsed.summary;
      }
      const match = re.exec(modelText);
      const summary = (match && match[1]) ? match[1].trim() : "";
      if (summary) return summary;
    }
  } catch {
    // Fall back to '' — no context block is better than failing the dispatch.
  }
  return "";
}

export interface EnqueueCommanderControlInput {
  userId: string;
  cid: string;
  displayText: string;
  control: {
    type: 'kstar_projection_decision';
    projectionId: string;
    decision: 'approved' | 'rejected';
    confirmedSnapshot?: { assetIds: string[]; ruleRefs: string[] };
    legacy?: { requirementId?: string; taskRunId?: string; forecastId?: string; originalText?: string };
  } | {
    /** Commander-in-context review (self-evolution): the closure loop asks the
     *  Commander — with its FULL conversation context — to produce the
     *  expected-vs-actual review for a finished episode, instead of a
     *  context-free host-side inference call. The reply must contain a
     *  <kstar-review>{...}</kstar-review> JSON block. */
    type: 'kstar_review_request';
    episodeId: string;
    evidence: Record<string, unknown>;
  };
}

/** Resume the SAME Commander session with a bounded internal control message
 *  after a Projection decision (approved/rejected) or a legacy pending-state
 *  recovery. The control JSON contains no paths, prompts, credentials, or raw
 *  errors; the Commander decides the next lifecycle step, and the host still
 *  gates privileged execution. */
export async function enqueueCommanderControlMessage(input: EnqueueCommanderControlInput): Promise<void> {
  await enqueue({
    uid: input.userId,
    cid: input.cid,
    fromActorId: USER_ID,
    // Internal control: never opens a taskRun (fixes the closure deadloop
    // where each review request created a new run → terminal → review …).
    internalControl: true,
    text: input.displayText,
    model_text: [
      '<kstar-control>',
      JSON.stringify(input.control),
      'Continue in this same Commander session. Do not reclassify the original message. Do not perform privileged execution unless decision is approved.',
      '</kstar-control>',
    ].join('\n'),
    forceTo: [COMMANDER_ID],
    dispatch: true,
  });
}

/** Same original business producer used by actual nested dispatch. No current
 * profile lookup, no model/SDK/tool execution, no artifact publication. */
export async function materializeOriginalExternalProducer(producer:import('./execution-receipts').RunExecutionProducer, text:string, produced:string[] = []) {
  const mapped=(await import('../p3394_bridge/p3394-gateway-turn')).mapP3394ForegroundResult(text);
  if(mapped.error && (!producer.failureText||!producer.failureMessageText))throw new (await import('../../model/core-agent/completion-policy')).CompletionPolicyError('unsupported','missing original failure producer/message');
  const error=mapped.error?producer.failureText:undefined;
  const payload=error ? buildWorkerErrorPayload(producer.workerName,error,{workflowStepId:producer.workflowStepId,aborted:false,failureCode:'p3394_gateway_error',retryable:false})
    : buildWorkerResultPayload(producer.workerName,mapped.text,produced,undefined,producer.workflowStepId);
  // The actual result adapter uses only these fields. Historical payload
  // materialization must not synthesize an Actor or a missing joined_at fact.
  const outcome=mapped.error
    ? {ok:false as const,failureCode:'p3394_gateway_error',payload}
    : {ok:true as const,payload};
  return {raw:nestedDispatchToolResult(outcome),text:mapped.text,messageText:error?producer.failureMessageText!:mapped.text||'(no reply)',...(error?{error}:{}),status:mapped.error?'failed' as const:'completed' as const};
}

/** Read-only live ownership ceiling; cache presence is checked by the feature
 * entry under the existing session lock. No caller can force retirement. */
export function assertOriginalExternalTurnInactive(uid:string,owner:import('./execution-receipts').ExecutionOwner):void {
  const state=_cids.get(cidKey(uid,owner.cid));
  if(state && (state.terminating || [...state.workers.values()].some(w=>w.running || w.queue.length)
    || state.nestedWorkers.size || state.nestedTurns.size || state.pendingEnqueues)) throw new Error('original execution still live');
}

/** Passive support calls the NORMAL main-message and visibility choke points.
 * It creates no inbound task/queue, does not synchronize/wake the coordinator,
 * and never adds a standalone background-job projection. */
export async function persistOriginalExternalTurn(uid:string,owner:import('./execution-receipts').ExecutionOwner,
  terminal:{text:string;messageText:string;produced?:string[];error?:string;status:'completed'|'failed'},authorize:()=>Promise<void>,acceptedText?:string):Promise<string> {
  assertOriginalExternalTurnInactive(uid,owner);await authorize();
  const file=conversationLayout(uid,owner.cid).messageFile;
  const rows=await readJsonl<GroupMessage>(file,0);
  const existing=rows.filter(m=>m.from===owner.actorId && m.run_id===owner.runId && m.turn_id===owner.turnId && m.turn_end);
  if(existing.length>1 || existing[0]?.deleted_at)throw new Error('original result message unavailable');
  const messageId=existing[0]?.id || 'settlement-'+createHash('sha256').update(JSON.stringify(owner)).digest('hex').slice(0,32);
  let msg:GroupMessage=existing[0] || {id:messageId,ts:nowIso(),from:owner.actorId,to:[USER_ID],text:terminal.messageText,
    run_id:owner.runId,turn_id:owner.turnId,turn_end:true,...(terminal.produced ? {produced:terminal.produced} : {}),...(terminal.error?{failure_kind:'runtime',failure_code:'p3394_gateway_error'}:{})};
  if(existing[0] && acceptedText!==undefined && msg.text===acceptedText && !msg.failure_kind&&!msg.failure_code&&!msg.form&&!msg.produced?.length&&!msg.artifacts?.length && isDeepStrictEqual(msg.to,[USER_ID])) {
    const replacement={...msg,text:terminal.messageText,...(terminal.error?{failure_kind:'runtime' as const,failure_code:'p3394_gateway_error'}:{})};
    const changed=await rewriteJsonlRecords<GroupMessage>(file,rows=>rows.map(row=>row.id===msg.id?(isDeepStrictEqual(row,msg)?replacement:(()=>{throw new Error('original acceptance changed');})()):row),authorize);
    if(!changed.ok)throw new Error('original acceptance revision failed');msg=replacement;
  }
  if(msg.text!==terminal.messageText || msg.form || !isDeepStrictEqual(msg.produced ?? [],terminal.produced ?? []) || msg.artifacts?.length
    || !isDeepStrictEqual(msg.to,[USER_ID]) || msg.failure_code!==(terminal.error?'p3394_gateway_error':undefined)) throw new Error('original message content/routing conflict');
  await appendMain(uid,owner.cid,msg,{senderKind:'agent',senderId:owner.actorId,agentIds:[]},false,true,undefined,authorize);
  const run=await (await import('./run_store')).readRun(uid,owner.cid,owner.runId);
  if(!run)throw new Error('original run unavailable');
  const externalIds=await resolveSliceOnlyExternalScope(uid,[COMMANDER_ID,owner.actorId],run.input_snapshot.external_agent_ids);
  for(const id of [COMMANDER_ID,owner.actorId]) {
    if(id===USER_ID)continue;
    const projected=projectMessageForActorSlice(id,messageForVisibility(msg),externalIds,run.input_snapshot.source_configs);
    const sliceFile=conversationLayout(uid,owner.cid).visibilityFile(id);
    if(acceptedText!==undefined && fs.existsSync(sliceFile)) {
      const old={...msg,text:acceptedText};delete old.failure_kind;delete old.failure_code;
      const oldProjected=projectMessageForActorSlice(id,messageForVisibility(old),externalIds,run.input_snapshot.source_configs);
      const revision=await rewriteJsonlRecords<GroupMessage>(sliceFile,rows=>rows.map(row=>row.id===msg.id && isDeepStrictEqual(row,oldProjected)?projected:row),authorize);
      if(!revision.ok)throw new Error('original visibility revision failed');
    }
    await appendJsonlByIdIdempotent(sliceFile,projected,
      (a,b)=>isDeepStrictEqual(a,b),undefined,authorize);
  }
  await authorize();return messageId;
}

/** Exact original live producer check; no cache/lock is force-retired. */
export function isOriginalExternalTurnLive(uid:string,owner:import('./execution-receipts').ExecutionOwner):boolean {
  const state=_cids.get(cidKey(uid,owner.cid));
  return !!state && [...state.workers.values()].some(w=>w.running && w.currentTurnId===owner.parentInvocation.uiTurnId);
}
