import {
  readCogSeedTaskEvents,
  subscribeCogSeedDashboardChanges,
  type CogSeedDashboardChange,
} from './event-store';
import { cogseedBrowserManager, type BrowserView } from './browser-manager';
import { performBrowserAction, type BrowserAction } from './browser-actions';
import { archiveSummary, type ArchiveStatus } from '../kb_task_archive_receipts';
import { captureSessionAccountGuard } from '../session-account';
import { acknowledgeTaskReview, reviewSummary, type ReviewOutcome } from './task-review';
import { canArchiveTask, canPurgeTask } from './task-status';
import { archiveCogSeedTask, archiveCogSeedTasksBatch, markCogSeedTaskRecoverable, retryCogSeedTask, transitionCogSeedTask } from './lifecycle';
import type { CogSeedRuntimeController, ResumeCogSeedTaskInput, StartCogSeedTaskInput } from './runtime-controller';
import { assertCogSeedAgentId, assertCogSeedConnectorId, assertCogSeedConversationId, assertCogSeedKbSourceId, assertCogSeedRequestId, assertCogSeedSessionId, assertCogSeedTaskId, assertCogSeedUserId } from './paths';
import { listCogSeedConnectors } from './connector-store';
import { cogseedConnectorManager } from './connector-manager';
import { cogseedKbManager } from './cogseed-kb-store';
import { rewriteQuery } from '../transcript_query_rewrite';
import { isQueryRewriteEnabled } from '../transcript_glossary';
import { createLogger } from '../../logger';
import { getWorkspacePath } from '../user_workspace';
import { cogSeedTaskRequestIds, createCogSeedTask, listCogSeedSessions, listCogSeedTasks, purgeCogSeedArchivedTasks, readCogSeedSession, readCogSeedTask, readCogSeedTaskByRequestId } from './task-store';
import { deriveDeliveryState, deriveExecutionState, deriveRecoveryAdvice, deriveSnapshotPresentation, deriveWaitingFor, isRetrySafe, selectCurrentBusinessTask } from '../task-presentation';
import { readCogSeedCoordination } from './coordinator';
import { cogseedCollaborationStore } from './collaboration-store-adapter';
import { resolveCogSeedSessionIdentity } from './actor-session-facade';
import { computeCogSeedBoardGroupProgress, groupTaskUncertain, readTaskProjectionContext, runTitleKey, type RendererTaskStatus, type TaskProjectionContext } from './board-group-status';
import type { CollaborationEvent, SharedTaskContext, WorkflowRun } from '../collaboration_control/types';
import type { CollaborationScope } from '../collaboration_control/ports';
import type { CogSeedSessionRecord, CogSeedTaskEvent, CogSeedTaskRecord, CogSeedTaskStatus } from './types';
import type { NativeRuntimeSessionRecord, NativeRuntimeTurnRecord } from '../cogseed_runtime/kernel/session-store';
import { isToolExecutionUnconfirmed } from '../tool-execution-contract';
import { t } from '../../i18n';
import {
  buildCogSeedAgentRuntimeContext,
  resolveCogSeedAgentExecutionContext,
  type CogSeedAgentExecutionContext,
} from './agent-execution-context';
import {
  cogseedWorktreeManager,
  type CogSeedWorktreeCreateInput,
  type CogSeedWorktreeRemoveInput,
} from './worktree-manager';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import {
  buildCogSeedAgentRegistryProjection,
  type CogSeedRendererAgentRegistryProjection,
} from './agent-registry-projection';
import { cogSeedRequestFingerprint } from './request-fingerprint';
import { safeId } from '../../storage';
import { getOrCreateDeviceId } from '../../util/device_identity';
import { displayTitle } from '../../util/display-title';
import { cogseedRuntimeSessionToolResultsDir, spaceWorkspaceDir } from '../../paths';
import { resolveToolResultRef } from '../../util/tool-result-ref';
import { relatedSnapshotTasks } from './snapshot-tasks';
import { publishedOutputSnapshotPath } from './published-output-snapshots';

// 检索/任务等后端 IPC 的统一日志（与既有模块同一套 createLogger）
const log = createLogger('cogseed-backend');

const MAX_TASK_CHARS = 64_000;
const MAX_PROFILE_ID_CHARS = 300;
const MAX_CONTEXT_ITEMS = 100;
const MAX_ATTACHMENT_ITEMS = 100;

interface CogSeedIpcController extends Pick<CogSeedRuntimeController, 'startCogSeedTask' | 'startPlannedCogSeedTask' | 'cancelCogSeedTask' | 'steerCogSeedTask' | 'steerStatus' | 'retryCogSeedTask' | 'resumeCogSeedTask' | 'retryCogSeedResultDelivery' | 'runtimeStatus' | 'restartRuntime' | 'recoverOrphanedTasks'> {}

async function resolveCogSeedRuntimeController(deps: CogSeedIpcServiceDeps): Promise<CogSeedIpcController> {
  return deps.controller ?? (await import('./runtime-controller')).cogseedRuntimeController;
}

async function reconcileCogSeedHostAgentDirectory(): Promise<void> {
  const host = await import('../cogseed-agent-registry-host');
  await host.syncCogSeedHostAgentDirectory();
}

export interface CogSeedIpcServiceDeps {
  controller?: CogSeedIpcController;
  readTask?: typeof readCogSeedTask;
  readTaskByRequestId?: typeof readCogSeedTaskByRequestId;
  admitTask?: typeof createCogSeedTask;
  retryTask?: typeof retryCogSeedTask;
  archiveTask?: typeof archiveCogSeedTask;
  purgeArchivedTasks?: typeof purgeCogSeedArchivedTasks;
  transitionTask?: typeof transitionCogSeedTask;
  readEvents?: typeof readCogSeedTaskEvents;
  subscribeDashboardChanges?: typeof subscribeCogSeedDashboardChanges;
  resolveAgentExecutionContext?: typeof resolveCogSeedAgentExecutionContext;
  listSessions?: typeof listCogSeedSessions;
  readSession?: typeof readCogSeedSession;
  listTasks?: typeof listCogSeedTasks;
  readCoordination?: typeof readCogSeedCoordination;
  readWorkflowRun?: (scope: CollaborationScope, runId: string) => Promise<WorkflowRun | null>;
  readWorkflowContext?: (scope: CollaborationScope, contextId: string) => Promise<SharedTaskContext | null>;
  readWorkflowEvents?: (scope: CollaborationScope, afterSequence?: number, limit?: number) => Promise<CollaborationEvent[]>;
  readGroupChatWorkflowRun?: (userId: string, conversationId: string, runId: string) => Promise<WorkflowRun | null>;
  readGroupChatWorkflowContext?: (userId: string, conversationId: string, contextId: string) => Promise<SharedTaskContext | null>;
  readGroupChatWorkflowEvents?: (userId: string, conversationId: string, limit?: number) => Promise<CollaborationEvent[]>;
  isConversationAvailable?: (userId: string, conversationId: string) => Promise<boolean>;
  countConversationAgents?: (userId: string, conversationId: string) => Promise<number | null>;
  ensureRunCenterConversation?: (input: {
    userId: string;
    conversationId: string;
    requestId: string;
    task: string;
    agentId?: string;
    spaceId?: string;
  }) => Promise<void>;
  spaceExists?: (userId: string, spaceId: string) => Promise<boolean>;
  readConversationSpaceBinding?: (userId: string, conversationId: string) => Promise<{
    exists: boolean;
    spaceId: string;
  }>;
  resolveConversationWorkspace?: (userId: string, conversationId: string) => Promise<string>;
  abortGroupChat?: (userId: string, conversationId: string, runId: string) => Promise<unknown>;
  retryGroupChat?: (input: { userId: string; cid: string; failedMessageId: string; visibleText: string; requestId: string }) => Promise<{ ok: boolean; error?: string }>;
  worktreeManager?: Pick<typeof cogseedWorktreeManager, 'resolve' | 'list' | 'create' | 'remove'>;
  listAgentRegistry?: (userId: string) => Promise<CogSeedRendererAgentRegistryProjection>;
  reconcileAgentDirectory?: () => Promise<void>;
}

export interface CogSeedTaskEventsInput {
  taskId: string;
  afterSequence?: number;
  limit?: number;
}

export interface CogSeedTaskRetryInput {
  taskId: string;
  requestId: string;
}


export type CogSeedRendererTaskAction = BrowserAction | 'start' | 'retry' | 'skip' | 'resume' | 'recover-result' | 'abort' | 'archive' | 'archive-batch' | 'acknowledge-review' | 'retry-archive';
export type CogSeedRendererCollaborationAction = 'retry-step' | 'skip-step' | 'approve-gate' | 'reject-gate' | 'dismiss-conflict';

export type CogSeedRendererTitleKey =
  | 'run_center.task_kind_cogseed'
  | 'run_center.task_kind_local_cli'
  | 'run_center.task_kind_agent_conversation'
  | 'run_center.task_kind_group_chat'
  | 'run_center.task_kind_commander_turn'
  | 'run_center.task_kind_agent_turn'
  | 'run_center.task_kind_worker_turn'
  | 'run_center.workflow_step'
  /** C-09：空/不安全 stepId 的占位步骤标题（不可操作）。 */
  | 'run_center.workflow_step_unavailable';

export interface CogSeedRendererActionSet {
  start: boolean;
  retry: boolean;
  skip: boolean;
  resume: boolean;
  recoverResult: boolean;
  abort: boolean;
  archive: boolean;
  archiveBatch: boolean;
  purge: boolean;
}

export interface CogSeedRendererSessionSummary {
  sessionId: string;
  title: string;
  titleKey: CogSeedRendererTitleKey;
  latestTaskId?: string;
  conversationId?: string;
  createdAt: string;
  updatedAt: string;
  taskCount: number;
  activeTaskCount: number;
  /** Tasks waiting for the human: not executing, so never counted as active. */
  waitingTaskCount: number;
  latestStatus: RendererTaskStatus | 'idle';
  hasRecovery: boolean;
  executionId?: string;
  runtimeKind?: string;
  conversationMode: CogSeedRendererConversationMode;
  participantCount: number;
  resumable: boolean;
  resultDeliveryState: CogSeedRendererResultDeliveryState;
}

export type CogSeedRendererConversationMode = 'standard' | 'agent' | 'group' | 'legacy';
export type CogSeedRendererResultDeliveryState = 'not-applicable' | 'pending' | 'delivered' | 'pending-recovery' | 'unknown';

export type CogSeedRendererBoardColumn = 'pending' | 'running' | 'attention' | 'completed' | 'archived';

export interface CogSeedRendererBoardTask extends CogSeedRendererTaskSummary {
  column: CogSeedRendererBoardColumn;
  sessionTitle: string;
  sessionTitleKey: CogSeedRendererTitleKey;
  lastProgress?: CogSeedRendererProgressSnapshot;
  groupId?: string;
  childCount?: number;
  conversationId?: string;
}

export interface CogSeedRendererBoardGroup {
  groupId: string;
  coordinationId?: string;
  parentTaskId: string;
  title: string;
  titleKey: CogSeedRendererTitleKey;
  status: RendererTaskStatus;
  updatedAt: string;
  progress: {
    total: number;
    completed: number;
    failed: number;
    active: number;
    attention: number;
  };
}

export interface CogSeedRendererBoardProjection {
  schemaVersion: 1;
  updatedAt?: string;
  tasks: CogSeedRendererBoardTask[];
  groups: CogSeedRendererBoardGroup[];
  counts: Record<CogSeedRendererBoardColumn, number>;
}

export interface CogSeedRendererDiagnostics {
  schemaVersion: 1;
  generatedAt: string;
  taskCount: number;
  sessionCount: number;
  activeTaskCount: number;
  attentionTaskCount: number;
  sourceCounts: Record<CogSeedRendererTaskSummary['sourceKind'], number>;
  statusCounts: Partial<Record<RendererTaskStatus, number>>;
  errorCodes: Array<{ code: string; count: number }>;
  runtime: { activeTaskCount: number; stateMatchesProjection: boolean };
  coverage: { liveInvalidation: true; payloadRedaction: true; manualRefresh: true };
}

export interface CogSeedRendererTaskSummary {
  browser?: BrowserView;
  libraryArchive?: ArchiveStatus;
  reviewStatus?: CogSeedTaskRecord['reviewStatus'];
  reviewReason?: import('../../../shared/task-review').TaskReviewReason;
  reviewReasons?: CogSeedTaskRecord['reviewReasons'];
  reviewVersion?: number;
  canAcknowledgeReview?: boolean;
  taskId: string;
  sessionId: string;
  requestId: string;
  parentTaskId?: string;
  coordinationId?: string;
  status: RendererTaskStatus;
  title: string;
  titleKey: CogSeedRendererTitleKey;
  displayTitle?: string;
  durationMs?: number;
  executionStartedAt?: string;
  isSubTurn?: boolean;
  deliverableCount?: number;
  createdAt: string;
  updatedAt: string;
  errorCode?: string;
  executionKind?: CogSeedTaskRecord['executionKind'];
  agentId?: string;
  conversationId?: string;
  spaceId?: string;
  executionId?: string;
  runtimeKind?: string;
  conversationMode: CogSeedRendererConversationMode;
  participantCount: number;
  resumable: boolean;
  resultDeliveryState: CogSeedRendererResultDeliveryState;
  executionState: import('../task-presentation').TaskExecutionState | 'awaiting_reconciliation';
  waitingFor?: import('../task-presentation').TaskWaitingFor;
  recovery?: import('../task-presentation').TaskRecoveryAdvice;
  worktreeName?: string;
  sourceKind: 'cogseed' | 'agent' | 'local-cli' | 'p3394-gateway' | 'agent-conversation' | 'group-chat';
  skillVersionPinStatus?: 'pinned' | 'unpinned';
  actions: CogSeedRendererActionSet;
}

/** 任务执行证据（P0-A4）。
 *
 * 浏览器动作与 `publish_outputs` 的逐文件回执都不在任务记录上：它们只存在于
 * 该任务 runtime session 的工具调用记录里。任务记录上只有 host 校验过的
 * milestone 回执，所以证据必须按任务懒读，不能从任务行推断。 */
export interface CogSeedTaskEvidence {
  taskId: string;
  /** 真正打开过的公开页面（仅接受 publicUrl 语义下的 http/https）。 */
  pages: Array<{ url: string; at: string }>;
  /** 观察/截图证据；只有落了文件的才有 path。 */
  snapshots: Array<{ at: string; kind: 'screenshot' | 'snapshot'; path?: string; exists?: boolean }>;
  /** publish_outputs 的逐文件结果（added/skipped/failed/not_written/...）。 */
  publishes: Array<{ path: string; status: string; reason?: string; snapshotVersion?: string }>;
  /** 这条任务上的 P3394 委派（如果有）：对端、状态与协议任务号。 */
  delegation?: {
    peerId: string;
    state: string;
    protocolTaskId: string;
    transportStatus?: import('../p3394_bridge/outbound-outbox').P3394OutboxStatus;
  };
  /** 这次任务真的带入过的认知资产（来自注入回执，含实际版本）。
   *  工作台据此提供「用于此 Bot 的同类任务」——用户确认的版本就是这次跑的版本。 */
  assets: Array<{ assetId: string; assetVersion: string; channel?: string }>;
  /** runtime session 不可读时的原因；此时上面三项为空而不是"没有证据"。 */
  unavailable?: string;
}

/** 会话级任务投影（个人 Bot 工作台，P0-A3）。
 *
 * 与 Run Center 读同一份任务记录，只按 `conversationId` 收窄，并补上执行设备
 * 与已交付产物：设备取任务受理时写入的机器标识，缺失就报未知——绝不把"今天
 * 这台机器"当成历史任务的执行设备。产物只认 host 校验过的文件回执。 */
export interface CogSeedConversationTaskOutput {
  name: string;
  /** Milestone version, when the host recorded one. */
  version?: string;
  receiptRef: string;
  realPath?: string;
  snapshotPath?: string;
  workspaceVersion?: true;
  /** Read-only collection receipt; independent of snapshot readability. */
  collection?: { status: string; reason?: string };
}

export interface CogSeedConversationTaskView {
  taskId: string;
  /** Derived only from visible same-owner, same-conversation parent links. */
  rootTaskId: string;
  /** Optional validated join to an existing execution receipt; never synthesized. */
  executionId?: string;
  parentTaskId?: string;
  /** Missing, archived and unauthorized parents all have the same semantics. */
  parentUnavailable?: true;
  status: RendererTaskStatus;
  title: string;
  titleKey: CogSeedRendererTitleKey;
  createdAt: string;
  updatedAt: string;
  agentId?: string;
  conversationId: string;
  sessionId: string;
  executionKind?: CogSeedTaskRecord['executionKind'];
  sourceKind: CogSeedRendererTaskSummary['sourceKind'];
  resumable: boolean;
  resultDeliveryState: CogSeedRendererResultDeliveryState;
  executionState: import('../task-presentation').TaskExecutionState | 'awaiting_reconciliation';
  waitingFor?: import('../task-presentation').TaskWaitingFor;
  recovery?: import('../task-presentation').TaskRecoveryAdvice;
  errorCode?: string;
  /** 受理任务的机器标识；缺失表示旧记录未记录执行设备。 */
  deviceId?: string;
  /** true 仅当 `deviceId` 等于当前机器的标识；缺失时为 undefined。 */
  deviceIsCurrent?: boolean;
  outputs: CogSeedConversationTaskOutput[];
  publication?: {
    status: 'published' | 'partial' | 'failed' | 'unavailable';
    requested?: number;
    delivered: number;
  };
  actions: CogSeedRendererActionSet;
}

export interface CogSeedRendererConversationTasksProjection {
  conversationId: string;
  /** Compatibility flat rows for the selected root page, newest first. */
  tasks: CogSeedConversationTaskView[];
  roots: Array<CogSeedConversationTaskView & {
    /** Bounded descendants in parent-before-child order, not a second store. */
    children: CogSeedConversationTaskView[];
    childrenTruncated: boolean;
  }>;
  nextRootOffset?: number;
}

export interface CogSeedRendererActorSummary {
  actorId: string;
  role: 'commander' | 'member_agent' | 'child_agent' | 'reviewer';
  displayName?: string;
  sessionId: string;
  taskId?: string;
  status: RendererTaskStatus | 'idle';
}

export interface CogSeedRendererTimelineEvent {
  eventId: string;
  taskId: string;
  sequence: number;
  type: CogSeedTaskEvent['type'];
  createdAt: string;
  summary: string;
  summaryKey: `run_center.event_${string}`;
  toolName?: string;
  isError?: boolean;
  errorCode?: string;
  failureReason?: string;
}

export interface CogSeedRendererProgressSnapshot {
  eventId: string;
  taskId: string;
  createdAt: string;
  labelKey: `run_center.progress_${string}`;
  toolName?: string;
}

export interface CogSeedRendererRecoveryAdvice {
  kind: 'none' | 'resume' | 'retry' | 'open-task' | 'configure-model' | 'inspect';
  reasonKey: `run_center.recovery_${string}`;
  taskId?: string;
}

export interface CogSeedRendererWorkflowSummary {
  coordinationId?: string;
  workflowRunId?: string;
  status?: WorkflowRun['status'];
  phase?: string;
  childTaskIds: string[];
  steps: Array<{
    stepId: string;
    title: string;
    titleKey: CogSeedRendererTitleKey;
    actorId: string | null;
    type: string;
    status: string;
    dependsOn: string[];
    attemptCount: number;
    /** C-09：只有安全非空 stepId 的步骤才可操作；占位步骤必须 actionable:false。 */
    actionable: boolean;
    latestAttemptStatus?: string;
    failureCode?: string;
  }>;
}

export interface CogSeedRendererReviewSummary {
  gateId: string;
  stepId: string;
  name: string;
  status: string;
  reviewDecision?: string;
  reviewedBy?: string;
  createdAt: string;
  reviewedAt?: string;
}

export interface CogSeedRendererConflictSummary {
  conflictId: string;
  type: string;
  status: string;
  affectedStepIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CogSeedRendererCollaborationActivity {
  eventId: string;
  type: CollaborationEvent['type'];
  actorId?: string;
  stepId?: string;
  gateId?: string;
  createdAt: string;
}

export interface CogSeedRendererCollaborationSnapshot {
  reviewOutcome?: ReviewOutcome;
  schemaVersion: 1;
  sessionId: string;
  updatedAt: string;
  session: CogSeedRendererSessionSummary;
  task: CogSeedRendererTaskSummary | null;
  actors: CogSeedRendererActorSummary[];
  tasks: CogSeedRendererTaskSummary[];
  workflow: CogSeedRendererWorkflowSummary;
  reviews: CogSeedRendererReviewSummary[];
  conflicts: CogSeedRendererConflictSummary[];
  activity: CogSeedRendererCollaborationActivity[];
  recovery: {
    recoverable: boolean;
    taskIds: string[];
    lastEventAt?: string;
  };
  timeline: CogSeedRendererTimelineEvent[];
  /** R-08：与失败原因相互独立的"最后进展"（只用事件元数据，不含原始文本/路径）。 */
  lastProgress?: CogSeedRendererProgressSnapshot;
  /** R-04 / R-10：与失败原因相互独立的"恢复类别"（安全 key，不含原始错误文本）。 */
  recoveryAdvice?: CogSeedRendererRecoveryAdvice;
  /** DS-03: execution/delivery/wait/recovery presentation of the selected task. */
  presentation: {
    executionState: import('../task-presentation').TaskExecutionState | 'awaiting_reconciliation';
    presentedState: import('../task-presentation').TaskPresentedExecutionState | 'awaiting_reconciliation';
    deliveryState: import('../task-presentation').TaskDeliveryState;
    blockedBy?: 'gate' | 'step' | 'conflict';
    waitingFor?: import('../task-presentation').TaskWaitingFor;
    recovery: import('../task-presentation').TaskRecoveryAdvice;
    rootDeliveryConfirmed: boolean;
    substepsCompletedWithoutRootDelivery: boolean;
  };
  actions: CogSeedRendererActionSet;
}

function rejectHiddenBackendFields(payload: Record<string, unknown>): void {
  const forbidden = ['allowFallback', 'backendPreference', 'kernelMode', 'mode', 'runtimeKernel'];
  for (const key of forbidden) {
    if (Object.prototype.hasOwnProperty.call(payload, key)) {
      throw new Error(`CogSeed does not accept Core/fallback field: ${key}`);
    }
  }
}

function asObject(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('invalid CogSeed request');
  return payload as Record<string, unknown>;
}

function boundedString(value: unknown, field: string, max: number, required = true): string | undefined {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) {
    if (required) throw new Error(`${field} required`);
    return undefined;
  }
  if (text.length > max) throw new Error(`${field} too long`);
  return text;
}

function boundedArray(value: unknown, field: string, max: number): unknown[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error(`${field} must be array`);
  if (value.length > max) throw new Error(`${field} too long`);
  return value;
}

function optionalSessionId(value: unknown): string | undefined {
  const text = boundedString(value, 'sessionId', 120, false);
  return text ? assertCogSeedSessionId(text) : undefined;
}

function optionalProfileId(value: unknown): string | undefined {
  return boundedString(value, 'profileId', MAX_PROFILE_ID_CHARS, false);
}

type NormalizedStartInput = StartCogSeedTaskInput & { spaceId?: string };

const PLANNED_TASK_UNSUPPORTED_FIELDS = [
  'sessionId',
  'profileId',
  'context',
  'attachments',
  'conversationId',
] as const;

function normalizeStartInput(payload: unknown): NormalizedStartInput {
  const raw = asObject(payload);
  rejectHiddenBackendFields(raw);
  if (Object.prototype.hasOwnProperty.call(raw, 'workingDir')) {
    throw new Error('workingDir cannot be selected directly; use worktreeName');
  }
  const requestId = assertCogSeedRequestId(boundedString(raw.requestId, 'requestId', 120) ?? '');
  const task = boundedString(raw.task, 'task', MAX_TASK_CHARS) ?? '';
  const sessionId = optionalSessionId(raw.sessionId);
  const profileId = optionalProfileId(raw.profileId);
  const context = boundedArray(raw.context, 'context', MAX_CONTEXT_ITEMS);
  const attachments = boundedArray(raw.attachments, 'attachments', MAX_ATTACHMENT_ITEMS);
  const conversationId = boundedString(raw.conversationId, 'conversationId', 160, false);
  const agentId = boundedString(raw.agentId, 'agentId', 160, false);
  const spaceId = boundedString(raw.spaceId, 'spaceId', 160, false);
  if (spaceId && !safeId(spaceId)) throw new Error('invalid spaceId');
  return {
    requestId,
    task,
    ...(sessionId ? { sessionId } : {}),
    ...(profileId ? { profileId } : {}),
    ...(context ? { context } : {}),
    ...(attachments ? { attachments } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(agentId ? { agentId: assertCogSeedAgentId(agentId) } : {}),
    ...(spaceId ? { spaceId } : {}),
  };
}

function normalizePlannedCreateInput(payload: unknown): NormalizedStartInput {
  const raw = asObject(payload);
  const unsupportedField = PLANNED_TASK_UNSUPPORTED_FIELDS.find((field) => (
    Object.prototype.hasOwnProperty.call(raw, field)
  ));
  if (unsupportedField) {
    throw new Error(`E_RUN_CENTER_PLANNED_FIELD_UNSUPPORTED:${unsupportedField}`);
  }
  return normalizeStartInput(raw);
}

function optionalWorktreeName(payload: unknown): string | undefined {
  const raw = asObject(payload);
  const name = boundedString(raw.worktreeName, 'worktreeName', 180, false);
  if (!name) return undefined;
  if (path.basename(name) !== name || !/^cogseed-worktree-[A-Za-z0-9._-]+$/.test(name)) {
    throw new Error('invalid managed worktree name');
  }
  return name;
}

function localCliFromExecutionContext(context: CogSeedAgentExecutionContext): StartCogSeedTaskInput['localCli'] {
  if (context.runtime.kind === 'in_process') return undefined;
  return {
    cli: context.runtime.cli,
    agentName: context.agentName,
    ...(context.runtime.model ? { model: context.runtime.model } : {}),
    ...(context.runtime.custom_args?.length ? { customArgs: context.runtime.custom_args } : {}),
    ...(context.runtime.cli_provider_id ? { cliProviderId: context.runtime.cli_provider_id } : {}),
    ...(context.runtime.kind === 'p3394-gateway' ? { viaP3394Gateway: true } : {}),
  };
}

export function cogSeedRunCenterConversationId(requestId: string): string {
  const digest = createHash('sha256').update(`run-center-conversation\0${requestId}`, 'utf8').digest('hex');
  return `run-center-${digest.slice(0, 16)}`;
}

async function defaultEnsureRunCenterConversation(input: {
  userId: string;
  conversationId: string;
  requestId: string;
  task: string;
  agentId?: string;
  spaceId?: string;
}): Promise<void> {
  const chats = await import('../chats');
  const conversation = await chats.createConversation(input.userId, {
    kind: 'normal',
    conversationId: input.conversationId,
    title: chats.autoTitle(input.task),
    ...(input.agentId ? { agentId: input.agentId } : {}),
    ...(input.spaceId ? { spaceId: input.spaceId } : {}),
  });
  if (String(conversation.space_id || '') !== String(input.spaceId || '')) {
    throw new Error('CogSeed request ID payload conflict');
  }
  const { appendProjectedUserTaskMessage } = await import('../group_chat/bus');
  await appendProjectedUserTaskMessage({
    uid: input.userId,
    cid: input.conversationId,
    agentId: input.agentId || 'commander',
    requestId: input.requestId,
    text: input.task,
  });
}

async function defaultReadConversationSpaceBinding(userId: string, conversationId: string): Promise<{
  exists: boolean;
  spaceId: string;
}> {
  const conversation = await (await import('../chats')).getConversation(userId, conversationId);
  return conversation
    ? { exists: true, spaceId: String(conversation.space_id || '') }
    : { exists: false, spaceId: '' };
}

async function defaultResolveConversationWorkspace(userId: string, conversationId: string): Promise<string> {
  return (await import('../group_chat/conv_workspace')).getConversationWorkspacePath(userId, conversationId);
}

function pathIsWithin(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

/**
 * 空间任务允许的工作根：受管空间工作区（`spaces/<空间>/workspace`），以及该空间
 * 绑定的本地项目目录（Codex 式原地工作区）。
 *
 * 执行隔离的语义不变——任务的 workingDir 必须是**这个空间自己声明过的根**之一，
 * 不能是任意目录；只是"声明过的根"现在有两种形态：CogSeed 家里的受管工作树，
 * 或用户在创建空间时亲手绑定的项目目录。
 */
async function spaceWorkRoots(userId: string, spaceId: string): Promise<string[]> {
  const roots = [spaceWorkspaceDir(userId, spaceId)];
  try {
    const { getSpace } = await import('../spaces');
    const space = await getSpace(userId, spaceId);
    if (space?.project_dir) roots.push(space.project_dir);
  } catch { /* 空间元数据读不到 → 只认受管工作区（保守回退） */ }
  return roots;
}

function pathIsWithinAnyRoot(roots: readonly string[], candidate: string): boolean {
  return roots.some((root) => pathIsWithin(root, candidate));
}

async function assertSpaceWorkspacePath(userId: string, spaceId: string, workingDir: string): Promise<string> {
  if (!pathIsWithinAnyRoot(await spaceWorkRoots(userId, spaceId), workingDir)) {
    throw new Error('E_RUN_CENTER_SPACE_WORKSPACE_MISMATCH');
  }
  return workingDir;
}

async function defaultCountConversationAgents(userId: string, conversationId: string): Promise<number | null> {
  const conversation = await (await import('../chats')).getConversation(userId, conversationId);
  if (!conversation) return null;
  const agentIds = Array.isArray(conversation.agent_ids) ? conversation.agent_ids : [];
  return new Set([...agentIds, ...(conversation.agent_id ? [conversation.agent_id] : [])].filter(Boolean)).size;
}

function normalizeTaskId(payload: unknown): string {
  if (typeof payload === 'string') return assertCogSeedTaskId(payload.trim());
  const raw = asObject(payload);
  return assertCogSeedTaskId(boundedString(raw.taskId, 'taskId', 120) ?? '');
}

function normalizeRetryInput(payload: unknown): CogSeedTaskRetryInput {
  const raw = asObject(payload);
  rejectHiddenBackendFields(raw);
  return {
    taskId: assertCogSeedTaskId(boundedString(raw.taskId, 'taskId', 120) ?? ''),
    requestId: assertCogSeedRequestId(boundedString(raw.requestId, 'requestId', 120) ?? ''),
  };
}

function normalizeEventsInput(payload: unknown): CogSeedTaskEventsInput {
  const raw = typeof payload === 'string' ? { taskId: payload } : asObject(payload);
  return {
    taskId: assertCogSeedTaskId(boundedString(raw.taskId, 'taskId', 120) ?? ''),
    afterSequence: Math.max(0, Math.floor(Number(raw.afterSequence) || 0)),
    limit: Math.max(1, Math.min(Math.floor(Number(raw.limit) || 200), 500)),
  };
}

function normalizeWorktreeCreateInput(payload: unknown): CogSeedWorktreeCreateInput {
  const raw = asObject(payload);
  return {
    branch: boundedString(raw.branch, 'branch', 200, false) ?? '',
    ...(raw.baseRef === undefined ? {} : { baseRef: boundedString(raw.baseRef, 'baseRef', 300, false) ?? '' }),
  };
}

function normalizeWorktreeRemoveInput(payload: unknown): CogSeedWorktreeRemoveInput {
  const raw = asObject(payload);
  return {
    path: boundedString(raw.path, 'path', 4_096, false) ?? '',
    expectedBranch: boundedString(raw.expectedBranch, 'expectedBranch', 200, false) ?? '',
  };
}



import {
  COGSEED_ACTIVE_TASK_STATUSES,
  COGSEED_ATTENTION_TASK_STATUSES,
  COGSEED_TERMINAL_TASK_STATUSES,
} from './task-status-buckets';

const TERMINAL_TASK_STATUSES = new Set<CogSeedTaskStatus>(COGSEED_TERMINAL_TASK_STATUSES);
const ACTIVE_TASK_STATUSES = new Set<CogSeedTaskStatus>(COGSEED_ACTIVE_TASK_STATUSES);
const ATTENTION_TASK_STATUSES = new Set<RendererTaskStatus>([...COGSEED_ATTENTION_TASK_STATUSES, 'awaiting_reconciliation']);

function rendererSafeIdentifier(value: unknown, max = 120): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length > max) return '';
  return text && /^[A-Za-z0-9_.:-]+$/.test(text) ? text : '';
}

function rendererTaskTitle(
  task: Partial<Pick<CogSeedTaskRecord, 'executionKind' | 'conversationId' | 'groupChatTurnId' | 'groupChatActorKind'>>,
  context?: TaskProjectionContext,
): {
  title: string;
  titleKey: CogSeedRendererTitleKey;
} {
  if (task.executionKind === 'local-cli') {
    return { title: 'Local CLI task', titleKey: 'run_center.task_kind_local_cli' };
  }
  if (task.executionKind === 'group-chat') {
    if (!task.groupChatTurnId) {
      if (task.conversationId && (context?.counts.get(task.conversationId) ?? 0) <= 1) {
        return { title: 'Agent conversation', titleKey: 'run_center.task_kind_agent_conversation' };
      }
      return { title: 'Group Chat run', titleKey: 'run_center.task_kind_group_chat' };
    }
    if (task.groupChatActorKind === 'worker') {
      return { title: 'Worker turn', titleKey: 'run_center.task_kind_worker_turn' };
    }
    if (task.groupChatActorKind === 'agent') {
      return { title: 'Agent turn', titleKey: 'run_center.task_kind_agent_turn' };
    }
    return { title: 'Commander turn', titleKey: 'run_center.task_kind_commander_turn' };
  }
  return { title: 'CogSeed task', titleKey: 'run_center.task_kind_cogseed' };
}

function rendererSessionTitle(
  tasks: CogSeedTaskRecord[],
  context?: TaskProjectionContext,
): ReturnType<typeof rendererTaskTitle> {
  const groupChatRun = tasks.find((task) => task.executionKind === 'group-chat' && !task.groupChatTurnId);
  const latest = [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  return rendererTaskTitle(groupChatRun ?? latest ?? {}, context);
}

function parseRuntimePublishReceipt(content: unknown): {
  requested: unknown;
  entries: CogSeedTaskEvidence['publishes'];
} | undefined {
  if (typeof content !== 'string') return undefined;
  try {
    const parsed = JSON.parse(content);
    if (!Array.isArray(parsed?.results)) return undefined;
    const entries: CogSeedTaskEvidence['publishes'] = [];
    for (const entry of parsed.results) {
      if (typeof entry?.path !== 'string' || !entry.path || typeof entry.status !== 'string' || !entry.status) continue;
      entries.push({
        path: entry.path,
        status: entry.status,
        ...(typeof entry.reason === 'string' && entry.reason ? { reason: entry.reason } : {}),
        ...(typeof entry.snapshotVersion === 'string' && /^[a-f0-9]{64}$/.test(entry.snapshotVersion)
          ? { snapshotVersion: entry.snapshotVersion } : {}),
      });
    }
    return { requested: parsed.requested, entries };
  } catch {
    return undefined;
  }
}

/** An inline receipt may have been spilled by the Runtime result cap. Use the
 * session-scoped ref from the host-owned tool record and verify its bytes. */
async function taskPublishReceipt(userId: string, runtimeSessionId: string, result: NonNullable<NativeRuntimeTurnRecord['tool']>['result']) {
  const inline = parseRuntimePublishReceipt(result.content);
  if (inline) return inline;
  const saved = result.persistedOutput;
  if (!saved?.ref?.startsWith('publish_outputs.') || !saved.sourceVersion) return undefined;
  const resolved = resolveToolResultRef(cogseedRuntimeSessionToolResultsDir(userId, runtimeSessionId), saved.ref);
  if (!resolved.ok) return undefined;
  const maxBytes = 1024 * 1024;
  try {
    const file = await fs.promises.open(resolved.path, 'r');
    try {
      const size = (await file.stat()).size;
      if (size > maxBytes) return undefined;
      const { buffer, bytesRead } = await file.read(Buffer.alloc(size + 1), 0, size + 1, 0);
      const bytes = buffer.subarray(0, bytesRead);
      if (bytesRead !== size || createHash('sha256').update(bytes).digest('hex') !== saved.sourceVersion) return undefined;
      return parseRuntimePublishReceipt(bytes.toString('utf8'));
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

interface TaskPublication {
  order: number;
  files: Map<string, CogSeedTaskEvidence['publishes'][number]>;
  summary: NonNullable<CogSeedConversationTaskView['publication']>;
}

/** Index once per session. Only requests with durable ownership by the
 * projected task can contribute, even when many tasks share that session. */
async function taskPublications(userId: string, runtimeSessionId: string, requestIds: ReadonlySet<string>) {
  const publications = new Map<string, TaskPublication>();
  const { readNativeRuntimeSession } = await import('../cogseed_runtime/kernel/session-store');
  const session = await readNativeRuntimeSession(userId, runtimeSessionId).catch(() => null);
  if (!session) return null;
  for (let order = session.records.length - 1; order >= 0; order--) {
    const record = session.records[order];
    if (record.type !== 'turn' || record.role !== 'tool' || record.tool?.name !== 'publish_outputs'
      || !requestIds.has(record.request_id) || publications.has(record.request_id)) continue;
    const receipt = await taskPublishReceipt(userId, runtimeSessionId, record.tool.result);
    const files: TaskPublication['files'] = new Map();
    if (!receipt || record.tool.result.isError || isToolExecutionUnconfirmed(record.tool.result.execution)) {
      publications.set(record.request_id, { order, files, summary: { status: 'unavailable', delivered: 0 } });
      continue;
    }
    for (const entry of receipt.entries) {
      if (!path.isAbsolute(entry.path)) continue;
      if (entry.snapshotVersion || entry.status === 'added'
        || (entry.status === 'skipped' && (!entry.reason || entry.reason === 'exists' || entry.reason === 'not_indexable'))) {
        files.set(path.normalize(entry.path), entry);
      }
    }
    const requested = Number.isSafeInteger(receipt.requested) && Number(receipt.requested) >= 0
      ? Number(receipt.requested) : receipt.entries.length;
    const status = files.size === requested ? 'published' : files.size ? 'partial' : 'failed';
    publications.set(record.request_id, { order, files, summary: { status, requested, delivered: files.size } });
  }
  return publications;
}

function taskActions(task: CogSeedTaskRecord, hasWorkflowStep = false): CogSeedRendererActionSet {
  const { status } = task;
  const browserOwned = cogseedBrowserManager.hasOwned(task);
  const archive = canArchiveTask(task, 'single', browserOwned);
  const archiveBatch = canArchiveTask(task, 'batch', browserOwned);
  const purge = canPurgeTask(task, browserOwned);
  if (status === 'planned') {
    return {
      start: !task.archivedAt,
      retry: false,
      skip: false,
      resume: false,
      recoverResult: false,
      abort: false,
      archive, archiveBatch, purge,
    };
  }
  if (task.executionKind === 'group-chat') {
    return {
      start: false,
      retry: status === 'failed' && !!task.conversationId && !!task.groupChatMessageId,
      skip: false,
      resume: false,
      recoverResult: false,
      // `recoverable` is included even though there is no live turn to stop.
      // A restart leaves Group Chat runs there, and Group Chat cannot resume
      // them, so abort is the user's only way to dismiss the card — see the
      // matching branch in `action()`, which settles the task itself.
      abort: status === 'created' || status === 'queued' || status === 'running' || status === 'waiting_user' || status === 'recoverable',
      archive, archiveBatch, purge,
    };
  }
  return {
    start: false,
    // Only a task whose record proves it never started is retry-safe; a started
    // unknown outcome must verify the original receipt instead of a blind retry.
    retry: isRetrySafe(task),
    skip: hasWorkflowStep && !TERMINAL_TASK_STATUSES.has(status),
    resume: status === 'recoverable',
    recoverResult: (task.resultDeliveryState === 'pending-recovery' || task.resultDeliveryState === 'pending')
      && (status === 'completed' || status === 'failed'),
    abort: !TERMINAL_TASK_STATUSES.has(status),
    archive, archiveBatch, purge,
  };
}

export function cogSeedRendererBoardColumn(status: CogSeedTaskStatus, archivedAt?: string): CogSeedRendererBoardColumn {
  if (archivedAt) return 'archived';
  if (status === 'planned' || status === 'created' || status === 'queued') return 'pending';
  // The board lacks the original job's live evidence. Preserve the background
  // status and put it in attention until the detail view checks the owner.
  if (status === 'background') return 'attention';
  if (status === 'running') return 'running';
  if (status === 'waiting_user' || status === 'recoverable' || status === 'failed') return 'attention';
  if (status === 'completed') return 'completed';
  return 'archived';
}

function browserSummary(task: CogSeedTaskRecord) {
  const browser = cogseedBrowserManager.view(task);
  return browser ? { browser } : {};
}

function taskSummary(
  task: CogSeedTaskRecord,
  hasWorkflowStep = false,
  context?: TaskProjectionContext,
): CogSeedRendererTaskSummary {
  const title = rendererTaskTitle(task, context);
  const runFallbackTitle = task.conversationId && task.groupChatRunId
    ? context?.runTitles?.get(runTitleKey(task.conversationId, task.groupChatRunId))
    : undefined;
  const taskDisplayTitle = displayTitle(task.task) ?? displayTitle(runFallbackTitle);
  const start = Date.parse(task.executionStartedAt ?? task.createdAt);
  const terminal = Date.parse(task.terminalAt ?? '');
  const participantCount = task.conversationId
    ? Math.max(0, context?.counts.get(task.conversationId) ?? (task.agentId ? 1 : 0))
    : task.agentId ? 1 : 0;
  const conversationMode: CogSeedRendererConversationMode = task.executionKind === 'group-chat'
    ? participantCount > 1 ? 'group' : 'agent'
    : task.conversationId && task.agentId
      ? 'agent'
      : task.conversationId
        ? 'standard'
        : 'legacy';
  const actions = taskActions(task, hasWorkflowStep);
  const uncertain = context?.awaiting.has(task.taskId);
  if (uncertain) actions.retry = false;
  // Missing delivery evidence stays unknown for anything that actually ran; only
  // a saved plan is contractually not-applicable (never an inferred pending).
  const resultDeliveryState: CogSeedRendererResultDeliveryState = deriveDeliveryState(task);
  const executionState = deriveExecutionState(task);
  const waitingFor = deriveWaitingFor(task);
  const recovery = deriveRecoveryAdvice(task);
  const sourceKind: CogSeedRendererTaskSummary['sourceKind'] = task.executionKind === 'group-chat'
    ? participantCount <= 1
      ? 'agent-conversation'
      : 'group-chat'
    : task.localCli?.viaP3394Gateway
      ? 'p3394-gateway'
      : task.executionKind === 'local-cli'
        ? 'local-cli'
        : task.agentId
          ? 'agent'
          : 'cogseed';
  const deliverablePaths = new Set<string>();
  for (const milestone of task.milestones ?? []) {
    for (const receipt of milestone.receipts ?? []) {
      if (receipt.kind === 'file' && receipt.realPath) deliverablePaths.add(receipt.realPath);
    }
  }
  const deliverableCount = deliverablePaths.size;
  return {
    taskId: task.taskId,
    sessionId: task.sessionId,
    requestId: task.requestId,
    ...(task.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
    ...(task.coordinationId ? { coordinationId: task.coordinationId } : {}),
    status: uncertain ? 'awaiting_reconciliation' : task.status,
    ...(!uncertain && (task.status === 'running' || task.status === 'waiting_user') ? browserSummary(task) : {}),
    ...reviewSummary(task),
    ...title,
    ...(taskDisplayTitle ? { displayTitle: taskDisplayTitle } : {}),
    ...(Number.isFinite(start) && Number.isFinite(terminal) && terminal >= start ? { durationMs: terminal - start } : {}),
    ...(task.executionStartedAt ? { executionStartedAt: task.executionStartedAt } : {}),
    ...(task.parentTaskId || task.groupChatTurnId ? { isSubTurn: true } : {}),
    ...(deliverableCount > 0 ? { deliverableCount } : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    sourceKind,
    conversationMode,
    participantCount,
    resumable: actions.resume,
    resultDeliveryState: uncertain ? 'unknown' : resultDeliveryState,
    executionState: uncertain ? 'awaiting_reconciliation' : executionState,
    ...(waitingFor ? { waitingFor } : {}),
    recovery: uncertain ? { ...recovery, reasonKey: 'run_center.recovery_awaiting_reconciliation' } : recovery,
    ...(!uncertain && rendererSafeIdentifier(task.errorCode) ? { errorCode: rendererSafeIdentifier(task.errorCode) } : {}),
    ...(task.executionKind ? { executionKind: task.executionKind } : {}),
    ...(rendererSafeIdentifier(task.executionId) ? { executionId: rendererSafeIdentifier(task.executionId) } : {}),
    runtimeKind: task.localCli?.viaP3394Gateway
      ? 'p3394-gateway'
      : task.executionKind === 'local-cli'
        ? rendererSafeIdentifier(task.localCli?.cli) || 'local-cli'
        : task.executionKind || 'cogseed-native',
    ...(rendererSafeIdentifier(task.agentId) ? { agentId: rendererSafeIdentifier(task.agentId) } : {}),
    ...(rendererSafeIdentifier(task.conversationId, 160) ? { conversationId: rendererSafeIdentifier(task.conversationId, 160) } : {}),
    ...(rendererSafeIdentifier(task.spaceId, 160) ? { spaceId: rendererSafeIdentifier(task.spaceId, 160) } : {}),
    ...(task.workingDir && /^cogseed-worktree-[A-Za-z0-9._-]+$/.test(path.basename(task.workingDir))
      ? { worktreeName: path.basename(task.workingDir) }
      : {}),
    ...(task.skillVersionPinStatus ? { skillVersionPinStatus: task.skillVersionPinStatus } : {}),
    actions,
  };
}

function sessionSummary(
  session: CogSeedSessionRecord,
  tasks: CogSeedTaskRecord[],
  context?: TaskProjectionContext,
): CogSeedRendererSessionSummary {
  // A historical `planned` wait must not displace the session's real business root.
  const latestIndex = selectCurrentBusinessTask(tasks, { currentTaskId: session.activeTaskId });
  const latest = latestIndex >= 0 ? tasks[latestIndex] : undefined;
  const title = rendererSessionTitle(tasks, context);
  const latestSummary = latest ? taskSummary(latest, false, context) : null;
  return {
    sessionId: session.sessionId,
    ...title,
    ...(latest?.taskId ? { latestTaskId: latest.taskId } : {}),
    ...(session.conversationId ? { conversationId: session.conversationId } : {}),
    createdAt: session.createdAt,
    updatedAt: [session.updatedAt, ...tasks.map((task) => task.updatedAt)].sort().at(-1) ?? session.updatedAt,
    taskCount: tasks.length,
    activeTaskCount: tasks.filter((task) => ACTIVE_TASK_STATUSES.has(task.status)).length,
      waitingTaskCount: tasks.filter((task) => task.status === 'waiting_user').length,
    latestStatus: latestSummary?.status ?? 'idle',
    hasRecovery: tasks.some((task) => task.status === 'recoverable'),
    ...(latestSummary?.executionId ? { executionId: latestSummary.executionId } : {}),
    ...(latestSummary?.runtimeKind ? { runtimeKind: latestSummary.runtimeKind } : {}),
    conversationMode: latestSummary?.conversationMode ?? 'legacy',
    participantCount: latestSummary?.participantCount ?? 0,
    resumable: tasks.some((task) => taskActions(task).resume),
    resultDeliveryState: latestSummary?.resultDeliveryState ?? 'not-applicable',
  };
}

function rendererSafeEventSummary(event: CogSeedTaskEvent): string {
  switch (event.type) {
    case 'task.planned': return 'Task saved for later.';
    case 'task.created': return 'Task created.';
    case 'task.queued': return 'Task queued.';
    case 'task.started': return 'Task started.';
    case 'task.waiting_user': return 'Task is waiting for user input.';
    case 'task.completed': return 'Task completed.';
    case 'task.failed': return 'Task failed.';
    case 'task.cancelled': return 'Task cancelled.';
    case 'task.background': return 'Task continues in the background.';
    case 'task.recoverable': return 'Task requires recovery.';
    case 'task.archived': return 'Task archived.';
    case 'tool.started': return 'Tool started.';
    case 'tool.finished': return event.payload.isError === true ? 'Tool failed.' : 'Tool finished.';
    default: return 'CogSeed task event.';
  }
}

function rendererSafeFailureReason(event: CogSeedTaskEvent): string {
  if (!['task.failed', 'task.recoverable', 'tool.finished'].includes(event.type)) return '';
  const raw = [event.payload.error, event.payload.reason, event.payload.message]
    .find((value) => typeof value === 'string' && value.trim());
  if (!raw) return '';
  return String(raw)
    .replace(/\s+/g, ' ')
    .replace(/(?:\/Users|\/private\/var|\/var|\/tmp)\/[^\s'"<>)]*/g, '[path]')
    .replace(/[A-Za-z]:\\[^\s'"<>)]*/g, '[path]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b(token|secret|api[_-]?key)\s*[:=]\s*[^\s'"<>)]*/gi, '$1=[redacted]')
    .trim()
    .slice(0, 240);
}

function timelineSummary(event: CogSeedTaskEvent): CogSeedRendererTimelineEvent {
  const toolName = (event.type === 'tool.started' || event.type === 'tool.finished')
    ? rendererSafeIdentifier(event.payload.toolName || event.payload.name)
    : '';
  const errorCode = (event.type === 'task.failed' || event.type === 'task.recoverable' || event.type === 'tool.finished')
    ? rendererSafeIdentifier(event.payload.errorCode || event.payload.code)
    : '';
  const failureReason = rendererSafeFailureReason(event);
  return {
    eventId: event.eventId,
    taskId: event.taskId,
    sequence: event.sequence,
    type: event.type,
    createdAt: event.createdAt,
    summary: rendererSafeEventSummary(event),
    summaryKey: `run_center.event_${event.type.replace(/\./g, '_')}`,
    ...(toolName ? { toolName } : {}),
    ...(event.type === 'tool.finished' && typeof event.payload.isError === 'boolean' ? { isError: event.payload.isError } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(failureReason ? { failureReason } : {}),
  };
}

/** R-10：这些失败码都是"超时/空闲/运行时中断"形状，可重试或续跑，而不是未知失败。 */
const TIMEOUT_ERROR_CODES = new Set([
  'coordinator_agent_idle',
  'idle_timeout',
  'provider_timeout',
  'provider_no_first_event',
  'runtime_stream_ended',
  'runtime_worker_error',
]);

/** R-08：最新一条**安全**进展（工具完成 > 工具开始 > 模型输出 > 进度 > 任务开始/排队）。 */
function progressSnapshot(events: CogSeedRendererTimelineEvent[]): CogSeedRendererProgressSnapshot | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    const base = { eventId: event.eventId, taskId: event.taskId, createdAt: event.createdAt };
    if (event.type === 'tool.finished' && event.isError !== true) {
      return { ...base, labelKey: 'run_center.progress_tool_finished', ...(event.toolName ? { toolName: event.toolName } : {}) };
    }
    if (event.type === 'tool.started') {
      return { ...base, labelKey: 'run_center.progress_tool_started', ...(event.toolName ? { toolName: event.toolName } : {}) };
    }
    if (event.type === 'model.delta') return { ...base, labelKey: 'run_center.progress_model_delta' };
    if (event.type === 'progress') return { ...base, labelKey: 'run_center.progress_update' };
    if (event.type === 'task.started') return { ...base, labelKey: 'run_center.progress_task_started' };
    if (event.type === 'task.queued') return { ...base, labelKey: 'run_center.progress_task_queued' };
  }
  return undefined;
}

/** R-04 / R-10：恢复类别只按**任务状态 + 安全错误码**判定，不回读原始错误文本。 */
function recoveryAdviceFor(
  selected: CogSeedTaskRecord,
  related: CogSeedTaskRecord[],
): CogSeedRendererRecoveryAdvice | undefined {
  const recoverable = related.find((task) => task.status === 'recoverable');
  // Group Chat explicitly rejects Dashboard resume; only the native route owns it.
  if (recoverable && recoverable.executionKind !== 'group-chat') {
    return { kind: 'resume', reasonKey: 'run_center.recovery_resume_available', taskId: recoverable.taskId };
  }
  const degradedChild = related.find((task) => task.taskId !== selected.taskId && ['failed', 'recoverable'].includes(task.status));
  if (degradedChild && selected.status !== 'failed') {
    return { kind: 'inspect', reasonKey: 'run_center.recovery_child_degraded', taskId: degradedChild.taskId };
  }
  const failed = [selected, ...related].find((task) => task.status === 'failed' && task.errorCode);
  // A timeout or error text is not proof that a blind retry is safe; only the
  // explicit pre-execution failure gets a different original entry.
  if (failed?.errorCode === 'model_preflight') {
    return { kind: 'configure-model', reasonKey: 'run_center.recovery_configure_model', taskId: failed.taskId };
  }
  if (selected.status === 'failed') return { kind: 'open-task', reasonKey: 'run_center.recovery_open_task', taskId: selected.taskId };
  return undefined;
}

function normalizeProjectionInput(payload: unknown): { sessionId?: string; taskId?: string } {
  const raw = typeof payload === 'string' ? { sessionId: payload } : asObject(payload);
  const sessionId = raw.sessionId === undefined
    ? undefined
    : resolveCogSeedSessionIdentity(boundedString(raw.sessionId, 'sessionId', 120) ?? '').canonicalSessionId;
  const taskId = raw.taskId === undefined ? undefined : assertCogSeedTaskId(boundedString(raw.taskId, 'taskId', 120) ?? '');
  if (!sessionId && !taskId) throw new Error('sessionId or taskId required');
  return { ...(sessionId ? { sessionId } : {}), ...(taskId ? { taskId } : {}) };
}

function normalizeTaskIds(value: unknown): string[] {
  const taskIds = boundedArray(value, 'taskIds', 500);
  if (!taskIds?.length || !taskIds.every(id => typeof id === 'string')) throw new Error('taskIds must contain 1 to 500 strings');
  return taskIds.map(id => assertCogSeedTaskId(id));
}

function normalizeActionInput(payload: unknown):
  | { action: 'archive-batch'; taskIds: string[] }
  | { action: Exclude<CogSeedRendererTaskAction, 'archive-batch'>; taskId?: string; requestId?: string;
      browserVersion?: string; archiveRevision?: number; reviewVersion?: number; reason?: string } {
  const raw = asObject(payload);
  const action = boundedString(raw.action, 'action', 20) as CogSeedRendererTaskAction;
  if (action === 'archive-batch') {
    return { action, taskIds: normalizeTaskIds(raw.taskIds) };
  }
  if (action === 'browser-view' || action === 'browser-take' || action === 'browser-return' || action === 'browser-reopen') {
    return { action, taskId: normalizeTaskId(raw), browserVersion: boundedString(raw.browserVersion, 'browserVersion', 120) };
  }
  if (!['start', 'retry', 'skip', 'resume', 'recover-result', 'abort', 'archive', 'acknowledge-review', 'retry-archive'].includes(action)) throw new Error('invalid CogSeed task action');
  const taskId = raw.taskId === undefined ? undefined : assertCogSeedTaskId(boundedString(raw.taskId, 'taskId', 120) ?? '');
  const requestId = raw.requestId === undefined ? undefined : assertCogSeedRequestId(boundedString(raw.requestId, 'requestId', 120) ?? '');
  if (action === 'retry-archive') {
    if (!Number.isSafeInteger(raw.archiveRevision) || Number(raw.archiveRevision) < 1) throw new Error('archive revision required');
    return { action, taskId, archiveRevision: Number(raw.archiveRevision) };
  }
  if (action === 'acknowledge-review') {
    if (!requestId || !Number.isSafeInteger(raw.reviewVersion) || Number(raw.reviewVersion) < 1)
      throw new Error('requestId and reviewVersion required');
    return { action, taskId, requestId, reviewVersion: Number(raw.reviewVersion) };
  }
  const reason = boundedString(raw.reason, 'reason', 500, false);
  return { action, ...(taskId ? { taskId } : {}), ...(requestId ? { requestId } : {}), ...(reason ? { reason } : {}) };
}

/** Read-only projections share the same owner and conversation filters.
 * Pass resolved readers only. This layer has no launch, retry or cancel API. */
function createTaskProjections({
  readTask, listTasks, listSessions, readEvents, visibleDashboardTasks, withLegacyChildConversations, projectionContext,
}: Required<Pick<CogSeedIpcServiceDeps, 'readTask' | 'listTasks' | 'listSessions' | 'readEvents'>> &
  ReturnType<typeof createTaskVisibility>) {
  return {
    async taskEvidenceProjection(userId: string, payload: unknown): Promise<CogSeedTaskEvidence> {
      assertCogSeedUserId(userId);
      const raw = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
      const taskId = assertCogSeedTaskId(typeof raw.taskId === 'string' ? raw.taskId.trim() : '');
      const task = await readTask(userId, taskId);
      if (!task) throw new Error('CogSeed task not found');
      const empty: CogSeedTaskEvidence = { taskId, pages: [], snapshots: [], publishes: [], assets: [] };
      const evidence: CogSeedTaskEvidence = { ...empty };
      try {
        const { readDelegationByParent } = await import('../personal_bot_delegation');
        const delegation = await readDelegationByParent(userId, taskId);
        if (delegation) {
          evidence.delegation = {
            peerId: delegation.peerId,
            state: delegation.state,
            protocolTaskId: delegation.protocolTaskId,
          };
          if (delegation.protocolMessageId) {
            const { outboxListRecords } = await import('../p3394_bridge/outbound-outbox');
            const outbox = outboxListRecords().find(record =>
              record.message_id === delegation.protocolMessageId && record.peer === delegation.peerId
              && record.session_id === delegation.protocolSessionId && record.envelope.task_id === delegation.protocolTaskId
              && record.envelope.sender.agent_id === delegation.protocolSenderId
              && record.delegationBinding?.uid === userId && record.delegationBinding.parentTaskId === taskId
              && record.delegationBinding.cid === delegation.conversationId
              && record.delegationBinding.actorId === delegation.ownerAgentId);
            if (outbox) evidence.delegation.transportStatus = outbox.status;
          }
        }
      } catch (error) {
        log.warn('task evidence could not read delegation', {
          task: taskId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      let records: NativeRuntimeSessionRecord[] = [];
      try {
        const { readNativeRuntimeSession } = await import('../cogseed_runtime/kernel/session-store');
        records = (await readNativeRuntimeSession(userId, task.runtimeSessionId)).records;
      } catch (error) {
        return { ...evidence, unavailable: error instanceof Error ? error.message : String(error) };
      }
      const { publicUrl } = await import('./browser-manager');
      try {
        const { listInjectionReceipts } = await import('../cognition/injection-receipt');
        const receipts = await listInjectionReceipts(userId, taskId);
        const seen = new Set<string>();
        for (const receipt of receipts) {
          if (receipt.status !== 'injected' || !receipt.assetId) continue;
          const key = `${receipt.assetId}@${receipt.assetVersion}`;
          if (seen.has(key)) continue;
          seen.add(key);
          evidence.assets.push({
            assetId: receipt.assetId,
            assetVersion: receipt.assetVersion,
            ...(receipt.channel ? { channel: receipt.channel } : {}),
          });
        }
      } catch (error) {
        log.warn('task evidence could not read injection receipts', {
          task: taskId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      const statPath = async (target: string): Promise<boolean> => {
        try {
          const { stat } = await import('node:fs/promises');
          return (await stat(target)).isFile();
        } catch {
          return false;
        }
      };
      const requestIds = cogSeedTaskRequestIds(task);
      for (const record of records) {
        if (!record || record.type !== 'turn' || !record.tool || !requestIds.has(record.request_id)) continue;
        const { name, input, result } = record.tool;
        if ((name === 'browser_open' || name === 'browser_snapshot' || name === 'browser_screenshot')
          && (result.isError || isToolExecutionUnconfirmed(result.execution))) continue;
        if (name === 'browser_open') {
          const url = typeof input.url === 'string' ? input.url : '';
          const parsed = url ? publicUrl(url) : null;
          // Only a URL that passes the same public-URL gate the tool uses is
          // evidence of a public page; anything else is not shown as one.
          if (parsed) evidence.pages.push({ url: parsed.toString(), at: record.created_at });
          continue;
        }
        if (name === 'browser_snapshot') {
          evidence.snapshots.push({ at: record.created_at, kind: 'snapshot' });
          continue;
        }
        if (name === 'browser_screenshot') {
          let output = '';
          if (typeof input.path === 'string' && input.path.trim()) {
            try {
              const saved = JSON.parse(result.content)?.path;
              if (typeof saved === 'string' && path.isAbsolute(saved)) output = saved;
            } catch { /* no verified file path */ }
          }
          evidence.snapshots.push({
            at: record.created_at,
            kind: 'screenshot',
            ...(output ? { path: output, exists: await statPath(output) } : {}),
          });
          continue;
        }
        if (name === 'publish_outputs') {
          const receipt = await taskPublishReceipt(userId, task.runtimeSessionId, record.tool.result);
          if (receipt) evidence.publishes.push(...receipt.entries);
        }
      }
      return evidence;
    },

    async conversationTaskProjection(
      userId: string,
      payload: unknown,
    ): Promise<CogSeedRendererConversationTasksProjection> {
      assertCogSeedUserId(userId);
      const raw = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
      const conversationId = typeof raw.conversationId === 'string' ? raw.conversationId.trim() : '';
      assertCogSeedConversationId(conversationId);
      const limit = Number.isFinite(Number(raw.limit)) ? Math.max(1, Math.min(100, Math.trunc(Number(raw.limit)))) : 20;
      const rootOffset = Number.isFinite(Number(raw.rootOffset)) ? Math.max(0, Math.trunc(Number(raw.rootOffset))) : 0;
      const authorized = (await visibleDashboardTasks(userId, (await withLegacyChildConversations(userId, await listTasks(userId)))
        .filter((task) => task.ownerId === userId && task.conversationId === conversationId && !task.archivedAt)))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.taskId.localeCompare(b.taskId));
      const byId = new Map(authorized.map(task => [task.taskId, task]));
      const rootById = new Map<string, string>();
      // Resolve only within this authorized set. In corrupt cycles choose one
      // deterministic anchor; neither a trace id nor a missing parent grants access.
      for (const task of authorized) {
        const chain: string[] = [];
        let current = task;
        while (!rootById.has(current.taskId) && !chain.includes(current.taskId)) {
          chain.push(current.taskId);
          const parent = current.parentTaskId && byId.get(current.parentTaskId);
          if (!parent) break;
          current = parent;
        }
        const cycleStart = chain.indexOf(current.taskId);
        const rootId = rootById.get(current.taskId)
          ?? (current.parentTaskId && byId.has(current.parentTaskId)
            ? chain.slice(cycleStart).sort()[0] : current.taskId);
        for (const id of chain) rootById.set(id, rootId);
      }
      const roots = authorized.filter(task => rootById.get(task.taskId) === task.taskId);
      const pageRoots = roots.slice(rootOffset, rootOffset + limit);
      const childrenById = new Map<string, CogSeedTaskRecord[]>();
      for (const task of authorized) {
        if (!task.parentTaskId || !byId.has(task.parentTaskId)) continue;
        const children = childrenById.get(task.parentTaskId) ?? [];
        children.push(task);
        childrenById.set(task.parentTaskId, children);
      }
      const descendantsByRoot = new Map<string, CogSeedTaskRecord[]>();
      const truncatedRoots = new Set<string>();
      let remaining = 200;
      for (const root of pageRoots) {
        const descendants: CogSeedTaskRecord[] = [];
        const seen = new Set([root.taskId]);
        const pending = [...(childrenById.get(root.taskId) ?? [])];
        for (let index = 0; index < pending.length; index += 1) {
          const child = pending[index];
          if (seen.has(child.taskId)) continue;
          seen.add(child.taskId);
          if (descendants.length >= 100 || remaining === 0) { truncatedRoots.add(root.taskId); break; }
          descendants.push(child);
          remaining -= 1;
          pending.push(...(childrenById.get(child.taskId) ?? []));
        }
        descendantsByRoot.set(root.taskId, descendants);
      }
      const selectedIds = new Set(pageRoots.flatMap(root => [root.taskId, ...(descendantsByRoot.get(root.taskId) ?? []).map(child => child.taskId)]));
      const tasks = authorized.filter(task => selectedIds.has(task.taskId));
      const context = await projectionContext(userId, tasks);
      const currentDeviceId = getOrCreateDeviceId(userId);
      const projectionRequestIds = new Map<string, Set<string>>();
      for (const task of tasks) {
        if (task.executionKind !== 'cogseed-native'
          || (task.deviceId && task.deviceId !== currentDeviceId)) continue;
        const requests = projectionRequestIds.get(task.runtimeSessionId) ?? new Set<string>();
        for (const id of cogSeedTaskRequestIds(task)) requests.add(id);
        projectionRequestIds.set(task.runtimeSessionId, requests);
      }
      const publicationsBySession = new Map<string, Map<string, TaskPublication> | null>();
      for (const [sessionId, requests] of projectionRequestIds) {
        publicationsBySession.set(sessionId, await taskPublications(userId, sessionId, requests));
      }
      const views: CogSeedConversationTaskView[] = tasks.map((task) => {
          const summary = taskSummary(task, false, context);
          const milestones: CogSeedConversationTaskOutput[] = [];
          for (const milestone of task.milestones ?? []) {
            for (const receipt of milestone.receipts ?? []) {
              if (receipt.kind !== 'file' || !receipt.realPath) continue;
              const name = path.basename(receipt.realPath);
              if (!name) continue;
              milestones.push({ name, version: receipt.version, receiptRef: receipt.evidenceId, realPath: receipt.realPath });
            }
          }
          // Runtime ids alone do not establish native/local provenance.
          const localNative = task.executionKind === 'cogseed-native'
            && (!task.deviceId || task.deviceId === currentDeviceId);
          const publications = localNative ? publicationsBySession.get(task.runtimeSessionId) : undefined;
          let final: TaskPublication | undefined = publications === null
            ? { order: -1, files: new Map(), summary: { status: 'unavailable', delivered: 0 } } : undefined;
          for (const id of cogSeedTaskRequestIds(task)) {
            const publication = publications?.get(id);
            if (publication && (!final || publication.order > final.order)) final = publication;
          }
          const outputs: CogSeedConversationTaskOutput[] = final ? [...final.files].map(([realPath, entry]) => {
            const snapshotVersion = entry.snapshotVersion;
            const name = path.basename(realPath);
            const snapshotPath = snapshotVersion && publishedOutputSnapshotPath(userId, conversationId, snapshotVersion, name);
            const matching = milestones.find(output => output.realPath && path.normalize(output.realPath) === realPath);
            const digest = createHash('sha256').update(realPath).digest('hex');
            return {
              ...(matching ?? { name, realPath, receiptRef: `publish-${digest}` }),
              ...(snapshotPath ? { snapshotPath, version: snapshotVersion } : { workspaceVersion: true }),
              collection: { status: entry.status, ...(entry.reason ? { reason: entry.reason } : {}) },
            };
          }) : milestones.map(file => ({ ...file, workspaceVersion: true }));
          const deviceId = typeof task.deviceId === 'string' && safeId(task.deviceId) ? task.deviceId : undefined;
          const brief = typeof task.task === 'string' ? task.task.trim().replace(/\s+/g, ' ') : '';
          const briefChars = [...brief];
          const title = briefChars.length > 72 ? briefChars.slice(0, 72).join('') + '…' : brief;
          return {
            taskId: summary.taskId,
            ...(summary.executionId ? { executionId: summary.executionId } : {}),
            rootTaskId: rootById.get(task.taskId)!,
            ...(task.parentTaskId && byId.has(task.parentTaskId) && rootById.get(task.taskId) !== task.taskId
              ? { parentTaskId: task.parentTaskId } : {}),
            ...(task.parentTaskId && !byId.has(task.parentTaskId) ? { parentUnavailable: true as const } : {}),
            status: summary.status,
            title: title || summary.title,
            titleKey: summary.titleKey,
            createdAt: summary.createdAt,
            updatedAt: summary.updatedAt,
            ...(summary.agentId ? { agentId: summary.agentId } : {}),
            conversationId,
            sessionId: summary.sessionId,
            ...(summary.executionKind ? { executionKind: summary.executionKind } : {}),
            sourceKind: summary.sourceKind,
            resumable: summary.resumable,
            resultDeliveryState: summary.resultDeliveryState,
            executionState: summary.executionState,
            ...(summary.waitingFor ? { waitingFor: summary.waitingFor } : {}),
            recovery: summary.recovery,
            ...(summary.errorCode ? { errorCode: summary.errorCode } : {}),
            ...(deviceId ? { deviceId, deviceIsCurrent: deviceId === currentDeviceId } : {}),
            outputs,
            ...(final ? { publication: final.summary } : {}),
            actions: summary.actions,
          };
        });
      const viewById = new Map(views.map(view => [view.taskId, view]));
      return {
        conversationId,
        tasks: views,
        roots: pageRoots.map(root => ({
          ...viewById.get(root.taskId)!,
          children: (descendantsByRoot.get(root.taskId) ?? []).map(child => viewById.get(child.taskId)!),
          childrenTruncated: truncatedRoots.has(root.taskId),
        })),
        ...(rootOffset + limit < roots.length ? { nextRootOffset: rootOffset + limit } : {}),
      };
    },

    async boardProjection(userId: string): Promise<CogSeedRendererBoardProjection> {
      assertCogSeedUserId(userId);
      const [sessions, allTasks] = await Promise.all([listSessions(userId), listTasks(userId, 'dashboard')]);
      const tasks = await visibleDashboardTasks(userId, allTasks);
      const groupChatModes = await projectionContext(userId, tasks);
      const sessionById = new Map(sessions.map((session) => [session.sessionId, session]));
      const taskById = new Map(tasks.map((task) => [task.taskId, task]));
      const tasksBySession = new Map<string, CogSeedTaskRecord[]>();
      for (const task of tasks) {
        const sessionTasks = tasksBySession.get(task.sessionId) ?? [];
        sessionTasks.push(task);
        tasksBySession.set(task.sessionId, sessionTasks);
      }
      const parents = new Set(tasks.map((task) => task.parentTaskId).filter((id): id is string => !!id));
      const rootTaskId = (task: CogSeedTaskRecord): string => {
        let current = task;
        const visited = new Set<string>();
        while (current.parentTaskId && !visited.has(current.parentTaskId)) {
          visited.add(current.parentTaskId);
          const parent = taskById.get(current.parentTaskId);
          if (!parent) break;
          current = parent;
        }
        return current.taskId;
      };
      const groupIdForTask = (task: CogSeedTaskRecord): string | undefined => task.coordinationId
        || (task.parentTaskId || parents.has(task.taskId) ? rootTaskId(task) : undefined);
      const membersByGroup = new Map<string, CogSeedTaskRecord[]>();
      const archives = await Promise.all(tasks.map(task => archiveSummary(userId, task)));
      const boardTasks: CogSeedRendererBoardTask[] = tasks.map((task, index) => {
        const session = sessionById.get(task.sessionId);
        const groupId = groupIdForTask(task);
        if (groupId) {
          const members = membersByGroup.get(groupId) ?? [];
          members.push(task);
          membersByGroup.set(groupId, members);
        }
        const sessionTitle = rendererSessionTitle(tasksBySession.get(task.sessionId) ?? [task], groupChatModes);
        return {
          ...taskSummary(task, false, groupChatModes),
          ...archives[index],
          column: task.reviewStatus === 'waiting_confirmation' && task.status === 'completed' && !task.archivedAt
            ? 'attention' : cogSeedRendererBoardColumn(task.status, task.archivedAt),
          sessionTitle: sessionTitle.title,
          sessionTitleKey: sessionTitle.titleKey,
          ...(groupId ? { groupId } : {}),
          ...(task.conversationId || session?.conversationId
            ? { conversationId: task.conversationId || session?.conversationId }
            : {}),
        };
      });
      const activeTasks = tasks
        .filter(task => !task.archivedAt && ['running', 'queued', 'background', 'waiting_user'].includes(task.status))
        .sort((left, right) =>
          Number(left.status === 'waiting_user') - Number(right.status === 'waiting_user')
          || right.updatedAt.localeCompare(left.updatedAt))
        .slice(0, 12);
      if (activeTasks.length) {
        const progress = await Promise.all(activeTasks.map(async task => {
          const latestEvents = await readEvents(userId, task.taskId, 0, 20, { latest: true }).catch(() => []);
          return [task.taskId, progressSnapshot(latestEvents.map(timelineSummary))] as const;
        }));
        const progressByTaskId = new Map(progress.filter((entry): entry is readonly [string, CogSeedRendererProgressSnapshot] => !!entry[1]));
        for (const boardTask of boardTasks) {
          const lastProgress = progressByTaskId.get(boardTask.taskId);
          if (lastProgress) boardTask.lastProgress = lastProgress;
        }
      }
      const counts: Record<CogSeedRendererBoardColumn, number> = {
        pending: 0,
        running: 0,
        attention: 0,
        completed: 0,
        archived: 0,
      };
      for (const task of boardTasks) {
        counts[task.column] += 1;
        const size = task.groupId ? membersByGroup.get(task.groupId)!.length : 0;
        if (!task.isSubTurn && size > 1) task.childCount = size - 1;
      }

      const groups: CogSeedRendererBoardGroup[] = Array.from(membersByGroup, ([groupId, members]) => {
        const parent = members.find((task) => !task.parentTaskId || !members.some((candidate) => candidate.taskId === task.parentTaskId)) ?? members[0]!;
        const title = rendererTaskTitle(parent, groupChatModes);
        return {
          groupId,
          ...(parent.coordinationId ? { coordinationId: parent.coordinationId } : {}),
          parentTaskId: parent.taskId,
          ...title,
          status: groupChatModes.awaiting.has(parent.taskId) ? 'awaiting_reconciliation' as const : parent.status,
          updatedAt: members.map((task) => task.updatedAt).sort().at(-1) ?? parent.updatedAt,
          progress: computeCogSeedBoardGroupProgress(boardTasks.filter(task => task.groupId === groupId)),
        };
      }).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));

      return {
        schemaVersion: 1,
        ...(boardTasks[0]?.updatedAt ? { updatedAt: boardTasks.map((task) => task.updatedAt).sort().at(-1) } : {}),
        tasks: boardTasks,
        groups,
        counts,
      };
    },
  };
}

function createTaskVisibility({
  countConversationAgents, isConversationAvailable, readCoordination,
}: Required<Pick<CogSeedIpcServiceDeps, 'countConversationAgents' | 'isConversationAvailable' | 'readCoordination'>>) {
  const projectionContext = (userId: string, tasks: CogSeedTaskRecord[]) =>
    readTaskProjectionContext(userId, tasks, countConversationAgents);

  const visibleDashboardTasks = async (userId: string, tasks: CogSeedTaskRecord[]): Promise<CogSeedTaskRecord[]> => {
    const conversationIds = Array.from(new Set(tasks
      .filter((task) => task.conversationId
        && (task.executionKind === 'group-chat' || task.conversationId.startsWith('run-center-')))
      .map((task) => task.conversationId!)));
    if (!conversationIds.length) return tasks;
    const availability = await Promise.all(conversationIds.map(async (conversationId) => [
      conversationId,
      await isConversationAvailable(userId, conversationId),
    ] as const));
    const available = new Set(availability.filter(([, exists]) => exists).map(([conversationId]) => conversationId));
    return tasks.filter((task) => (
      !task.conversationId
      || task.status === 'planned'
      || (task.executionKind !== 'group-chat' && !task.conversationId.startsWith('run-center-'))
      || task.resultDeliveryState === 'pending'
      || task.resultDeliveryState === 'pending-recovery'
      || available.has(task.conversationId)
    ));
  };

  /** Older native children omitted conversationId. Resolve only a verified
   * same-owner parent edge AND the host's persisted coordination membership;
   * an explicit foreign conversation is never overwritten. Projection only:
   * do not migrate records, widen visibility by trace, or trust a child alone. */
  const withLegacyChildConversations = async (userId: string, tasks: CogSeedTaskRecord[]): Promise<CogSeedTaskRecord[]> => {
    const owned = tasks.filter(task => task.ownerId === userId);
    const byId = new Map(owned.map(task => [task.taskId, task]));
    const resolved = new Map<string, string | undefined>();
    const coordinations = new Map<string, ReturnType<typeof readCoordination>>();
    const resolve = async (task: CogSeedTaskRecord, ancestors = new Set<string>()): Promise<string | undefined> => {
      if (task.conversationId) return task.conversationId;
      if (resolved.has(task.taskId)) return resolved.get(task.taskId);
      if (ancestors.has(task.taskId) || task.executionKind === 'group-chat' || !task.parentTaskId || !task.coordinationId) return undefined;
      const parent = byId.get(task.parentTaskId);
      if (!parent || parent.archivedAt) return undefined;
      let loading = coordinations.get(task.coordinationId);
      if (!loading) { loading = readCoordination(userId, task.coordinationId); coordinations.set(task.coordinationId, loading); }
      const record = await loading;
      if (!record || record.ownerId !== userId || record.coordinationId !== task.coordinationId
        || record.parentTaskId !== parent.taskId || record.parentRuntimeSessionId !== parent.runtimeSessionId
        || !Array.isArray(record.childTaskIds) || !record.childTaskIds.includes(task.taskId)) return undefined;
      const conversationId = await resolve(parent, new Set([...ancestors, task.taskId]));
      resolved.set(task.taskId, conversationId);
      return conversationId;
    };
    return Promise.all(owned.map(async task => {
      const conversationId = await resolve(task);
      return !task.conversationId && conversationId ? { ...task, conversationId } : task;
    }));
  };
  return { projectionContext, visibleDashboardTasks, withLegacyChildConversations };
}

function snapshotActors(userId: string, {
  related, sessionRecords, selected, session, groupChatModes, coordinated,
}: {
  related: CogSeedTaskRecord[];
  sessionRecords: CogSeedSessionRecord[];
  selected: CogSeedTaskRecord;
  session: CogSeedSessionRecord;
  groupChatModes: TaskProjectionContext;
  coordinated: boolean;
}): CogSeedRendererActorSummary[] {
  const actorRole = (role: string): CogSeedRendererActorSummary['role'] => {
    if (role === 'commander') return 'commander';
    if (role === 'reviewer') return 'reviewer';
    if (role === 'child') return 'child_agent';
    return 'member_agent';
  };
  const relatedSessionIds = new Set(related.map((task) => task.sessionId));
  const relevantSessions = sessionRecords.filter((record) => record.ownerId === userId
    && record.conversationId === selected.conversationId && (
    relatedSessionIds.has(record.sessionId)
    || record.sessionId === session.commanderSessionId
    || (session.commanderSessionId && record.commanderSessionId === session.commanderSessionId)
    || (session.conversationId && record.conversationId === session.conversationId)
  ));
  const sessionsById = new Map(relevantSessions.map(record => [record.sessionId, record]));
  const roster = relevantSessions.flatMap((record) => record.roster ?? []);
  const actorById = new Map<string, CogSeedRendererActorSummary>();
  for (const actor of roster) {
    const task = related.find((item) => item.sessionId === actor.sessionId || item.agentId === actor.actorId);
    actorById.set(actor.actorId, {
      actorId: rendererSafeIdentifier(actor.actorId) || actor.sessionId,
      role: actorRole(actor.actorRole),
      ...(actor.actorRole === 'commander' ? { displayName: 'Commander' } : {}),
      sessionId: actor.sessionId,
      ...(task?.taskId ? { taskId: task.taskId } : {}),
      status: task && groupChatModes.awaiting.has(task.taskId) ? 'awaiting_reconciliation' : task?.status ?? 'idle',
    });
  }
  const groupChatActorTasks = related
    .filter((task) => task.executionKind === 'group-chat' && !!task.groupChatTurnId)
    .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt) || left.taskId.localeCompare(right.taskId));
  for (const task of groupChatActorTasks) {
    const actorId = task.agentId || 'commander';
    const existing = actorById.get(actorId);
    actorById.set(actorId, {
      actorId: rendererSafeIdentifier(actorId) || task.taskId,
      role: existing?.role
        ?? (task.groupChatActorKind === 'worker'
          ? 'child_agent'
          : actorId === 'commander'
            ? 'commander'
            : 'member_agent'),
      ...(existing?.displayName
        ? { displayName: existing.displayName }
        : actorId === 'commander'
          ? { displayName: 'Commander' }
          : {}),
      sessionId: existing?.sessionId ?? task.sessionId,
      taskId: task.taskId,
      status: groupChatModes.awaiting.has(task.taskId) ? 'awaiting_reconciliation' : task.status,
    });
  }
  for (const task of related.filter((item) => item.executionKind !== 'group-chat')) {
    const actorId = task.agentId || (task.parentTaskId ? `member:${task.taskId}` : 'commander');
    const existing = actorById.get(actorId);
    const actorSession = sessionsById.get(task.sessionId);
    actorById.set(actorId, {
      actorId: rendererSafeIdentifier(actorId) || task.taskId,
      role: existing?.role
        ?? (task.agentId && task.agentId !== 'commander'
          ? actorSession?.actorRole === 'child'
            ? 'child_agent'
            : actorSession?.actorRole === 'reviewer'
              ? 'reviewer'
              : 'member_agent'
          : actorRole(actorSession?.actorRole || (task.parentTaskId ? 'member' : 'commander'))),
      ...(existing?.displayName ? { displayName: existing.displayName } : {}),
      sessionId: existing?.sessionId ?? task.sessionId,
      taskId: task.taskId,
      status: task.status,
    });
  }
  const executableAgentIds = new Set(related
    .map((task) => task.agentId)
    .filter((agentId): agentId is string => !!agentId && agentId !== 'commander'));
  const needsCommander = coordinated || groupChatActorTasks.length > 0 || executableAgentIds.size !== 1;
  if (!needsCommander) actorById.delete('commander');
  else if (!actorById.has('commander')) {
    actorById.set('commander', {
      actorId: 'commander',
      role: 'commander',
      displayName: 'Commander',
      sessionId: selected.sessionId,
      taskId: selected.taskId,
      status: selected.status,
    });
  }
  return Array.from(actorById.values());
}

/** Both the session view and the collaboration view derive a snapshot
 * from the same filtered rows. Only the private reader accepts cached rows. */
function createSessionProjections({
  listTasks, listSessions, readSession, readCoordination, readEvents, isConversationAvailable,
  readWorkflowRun, readWorkflowContext, readWorkflowEvents,
  readGroupChatWorkflowRun, readGroupChatWorkflowContext, readGroupChatWorkflowEvents,
  visibleDashboardTasks, withLegacyChildConversations, projectionContext,
}: Required<Pick<CogSeedIpcServiceDeps,
  'listTasks' | 'listSessions' | 'readSession' | 'readCoordination' | 'readEvents' | 'isConversationAvailable'
  | 'readWorkflowRun' | 'readWorkflowContext' | 'readWorkflowEvents'
  | 'readGroupChatWorkflowRun' | 'readGroupChatWorkflowContext' | 'readGroupChatWorkflowEvents'
>> & ReturnType<typeof createTaskVisibility>) {
  // Each store read parses a complete file under lock. Bound both the open
  // files and the retained event window, preserving task order on equal keys.
  async function readTimeline(userId: string, tasks: CogSeedTaskRecord[]) {
    const batchSize = 16;
    const limit = 500;
    let latest: CogSeedTaskEvent[] = [];
    for (let i = 0; i < tasks.length; i += batchSize) {
      const batch = await Promise.all(tasks.slice(i, i + batchSize)
        .map(task => readEvents(userId, task.taskId, 0, limit, { latest: true })));
      latest = latest.concat(...batch)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.sequence - b.sequence)
        .slice(-limit);
    }
    return latest.map(timelineSummary);
  }

  const readVisibleTasks = async (userId: string) =>
    visibleDashboardTasks(userId, await withLegacyChildConversations(userId, await listTasks(userId)));

  async function readSnapshot(
    userId: string,
    payload: unknown,
    visibleTasks?: CogSeedTaskRecord[],
  ): Promise<CogSeedRendererCollaborationSnapshot> {
    assertCogSeedUserId(userId);
    const input = normalizeProjectionInput(payload);
    const visible = visibleTasks ?? await readVisibleTasks(userId);
    const visibleTaskById = new Map(visible.map((task) => [task.taskId, task]));
    if (input.taskId && !visibleTaskById.has(input.taskId)) {
      throw new Error('CogSeed collaboration task not found');
    }
    let selected = input.taskId ? visibleTaskById.get(input.taskId) ?? null : null;
    if (input.sessionId && selected && selected.sessionId !== input.sessionId) {
      throw new Error('CogSeed session/task mismatch');
    }
    if (selected?.executionKind === 'group-chat' && selected.conversationId
      && !await isConversationAvailable(userId, selected.conversationId)) {
      throw new Error('Group Chat conversation is unavailable');
    }
    const sessionRecord = input.sessionId ? await readSession(userId, input.sessionId) : null;
    if (sessionRecord && sessionRecord.ownerId !== userId) throw new Error('CogSeed session not found');
    if (!selected && input.sessionId) {
      // Same production root selection as the session summary: host activeTaskId
      // wins, then real roots, then newest; a child never steals the root.
      const sessionTasks = visible.filter((task) => task.sessionId === input.sessionId);
      const index = selectCurrentBusinessTask(sessionTasks, { currentTaskId: sessionRecord?.activeTaskId });
      selected = index >= 0 ? sessionTasks[index] : null;
    }
    if (!selected) throw new Error('CogSeed collaboration task not found');
    if (input.sessionId && selected.sessionId !== input.sessionId) {
      throw new Error('CogSeed session/task mismatch');
    }
    const session = sessionRecord && selected.sessionId === sessionRecord.sessionId
      ? sessionRecord : await readSession(userId, selected.sessionId);
    if (!session || session.ownerId !== userId) throw new Error('CogSeed session not found');
    if (session.conversationId && session.conversationId !== selected.conversationId) throw new Error('CogSeed session/conversation mismatch');
    // Parent links are navigation inside an authorized conversation, never
    // permission to import a different conversation's tasks or roster.
    const allTasks = visible.filter(task => task.conversationId === selected!.conversationId
      && (!task.archivedAt || task.taskId === selected!.taskId));
    const groupChatModes = await projectionContext(userId, allTasks);
    const related = relatedSnapshotTasks(allTasks, selected, !!input.sessionId);
    const coordination = selected.coordinationId ? await readCoordination(userId, selected.coordinationId) : null;
    const scope: CollaborationScope | null = coordination
      ? { ownerId: userId, domain: 'cogseed', scopeId: coordination.coordinationId }
      : null;
    const cogseedWorkflowRun = coordination?.workflowRunId && scope
      ? await readWorkflowRun(scope, coordination.workflowRunId)
      : null;
    const groupChatWorkflowTask = [selected, ...related]
      .filter((task) => task.executionKind === 'group-chat'
        && task.conversationId
        && task.groupChatWorkflowRunId
        && (!selected!.groupChatRunId || task.groupChatRunId === selected!.groupChatRunId))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
    const groupChatWorkflowRun = groupChatWorkflowTask?.conversationId && groupChatWorkflowTask.groupChatWorkflowRunId
      ? await readGroupChatWorkflowRun(userId, groupChatWorkflowTask.conversationId, groupChatWorkflowTask.groupChatWorkflowRunId)
      : null;
    const workflowRun = cogseedWorkflowRun ?? groupChatWorkflowRun;
    const groupChatWorkflowContext = groupChatWorkflowRun && groupChatWorkflowTask?.conversationId
      ? await readGroupChatWorkflowContext(userId, groupChatWorkflowTask.conversationId, groupChatWorkflowRun.context_id)
      : null;
    const groupChatWorkflowEvents = groupChatWorkflowRun && groupChatWorkflowTask?.conversationId
      ? (await readGroupChatWorkflowEvents(userId, groupChatWorkflowTask.conversationId, 200))
        .filter((event) => event.run_id === groupChatWorkflowRun.id)
      : [];
    const [workflowContext, collaborationEvents, sessionRecords] = await Promise.all([
      groupChatWorkflowContext
        ? Promise.resolve(groupChatWorkflowContext)
        : workflowRun && scope ? readWorkflowContext(scope, workflowRun.context_id) : Promise.resolve(null),
      groupChatWorkflowEvents.length
        ? Promise.resolve(groupChatWorkflowEvents)
        : workflowRun && scope ? readWorkflowEvents(scope, 0, 200) : Promise.resolve([]),
      listSessions(userId),
    ]);
    const workflowStepIds = new Set(workflowRun?.steps.map((step) => step.result_ref).filter(Boolean) ?? []);
    const tasks = related.map((task) => taskSummary(task, workflowStepIds.has(task.taskId), groupChatModes));
    const directSessionTasks = allTasks.filter((task) => task.sessionId === session.sessionId);
    const sessionView = sessionSummary(session, directSessionTasks, groupChatModes);
    const timeline = await readTimeline(userId, related);
    const actors = snapshotActors(userId, {
      related, sessionRecords, selected, session, groupChatModes, coordinated: !!coordination || !!workflowRun,
    });
    const relatedIds = new Set(related.map(task => task.taskId));
    const recoveryEvents = timeline.filter((event) => event.type === 'task.recoverable');
    const workflow: CogSeedRendererWorkflowSummary = {
      ...(coordination?.coordinationId ? { coordinationId: coordination.coordinationId } : {}),
      ...(coordination?.workflowRunId ? { workflowRunId: coordination.workflowRunId } : {}),
      ...(workflowRun?.status ? { status: workflowRun.status } : {}),
      ...(rendererSafeIdentifier(workflowRun?.phase, 80) ? { phase: rendererSafeIdentifier(workflowRun?.phase, 80) } : {}),
      childTaskIds: coordination?.childTaskIds?.filter(id => relatedIds.has(id))
        ?? related.filter((task) => task.parentTaskId).map((task) => task.taskId),
      steps: (workflowRun?.steps ?? []).map((step) => {
        // C-09：空/不安全 id 不能原样投影——前端会把它当可点目标，点下去没有任何东西。
        // 归一成确定的占位步骤并标 actionable:false，渲染层据此不渲染动作、不派发 IPC。
        const safeStepId = rendererSafeIdentifier(step.id, 120);
        return {
          stepId: safeStepId || 'workflow-step-unavailable',
          title: 'Workflow step',
          titleKey: safeStepId ? 'run_center.workflow_step' : 'run_center.workflow_step_unavailable',
          actorId: rendererSafeIdentifier(step.actor_id) || null,
          type: step.type,
          status: step.status,
          dependsOn: (step.depends_on ?? [])
            .map((id) => rendererSafeIdentifier(id, 120))
            .filter((id): id is string => Boolean(id)),
          actionable: Boolean(safeStepId),
          attemptCount: step.attempts?.length ?? 0,
          ...(step.attempts?.at(-1)?.status ? { latestAttemptStatus: step.attempts.at(-1)!.status } : {}),
          ...(step.attempts?.at(-1)?.failure_code
            ? { failureCode: rendererSafeIdentifier(step.attempts.at(-1)!.failure_code) }
            : {}),
        };
      }),
    };
    const reviews: CogSeedRendererReviewSummary[] = (workflowContext?.gates ?? []).map((gate) => ({
      gateId: gate.id,
      stepId: gate.step_id,
      name: 'Review gate',
      status: gate.status,
      ...(gate.review_decision ? { reviewDecision: gate.review_decision } : {}),
      ...(rendererSafeIdentifier(gate.reviewed_by) ? { reviewedBy: rendererSafeIdentifier(gate.reviewed_by) } : {}),
      createdAt: gate.created_at,
      ...(gate.reviewed_at ? { reviewedAt: gate.reviewed_at } : {}),
    }));
    const conflicts: CogSeedRendererConflictSummary[] = (workflowContext?.conflicts ?? []).map((conflict) => ({
      conflictId: conflict.id,
      type: conflict.type,
      status: conflict.status,
      affectedStepIds: [...conflict.affected_step_ids],
      createdAt: conflict.created_at,
      updatedAt: conflict.updated_at,
    }));
    const activity: CogSeedRendererCollaborationActivity[] = collaborationEvents.map((event) => ({
      eventId: event.id,
      type: event.type,
      ...(rendererSafeIdentifier(event.actor_id) ? { actorId: rendererSafeIdentifier(event.actor_id) } : {}),
      ...(event.step_id ? { stepId: event.step_id } : {}),
      ...(event.gate_id ? { gateId: event.gate_id } : {}),
      createdAt: event.created_at,
    }));
    const hasSelectedWorkflowStep = workflow.steps.some((step) => step.stepId === selected.taskId);
    const primary = taskSummary(selected, hasSelectedWorkflowStep, groupChatModes);
    const lastProgress = progressSnapshot(timeline);
    const advice: CogSeedRendererRecoveryAdvice | undefined = primary.status === 'awaiting_reconciliation'
      ? { kind: 'inspect', reasonKey: 'run_center.recovery_awaiting_reconciliation', taskId: primary.taskId } : recoveryAdviceFor(selected, related);
    // The real workflow gate enum is needs_review (failed gates are attention
    // too); a literal 'pending' never matched and disabled the whole entry.
    const pendingGate = workflowContext?.gates.find((gate) => gate.blocks_workflow !== false
      && (gate.status === 'needs_review' || gate.status === 'failed'));
    const otherActorRunning = workflow.steps.some((step) => step.status === 'running' && step.actorId && step.actorId !== selected.agentId);
    const blockedBy = pendingGate ? 'gate' as const
      : conflicts.some((conflict) => conflict.status === 'open') ? 'conflict' as const
        : workflow.steps.some((step) => step.status === 'failed') ? 'step' as const : undefined;
    let backgroundInFlight = false;
    if (selected.status === 'background' && selected.backgroundJobId) {
      try {
        const { getBackgroundJob } = await import('../p3394_bridge/background-job-store');
        const job = getBackgroundJob(userId, selected.backgroundJobId);
        backgroundInFlight = !!job && job.state === 'pending' && Date.parse(job.deadline) > Date.now()
          && job.conversation_id === selected.conversationId
          && !!selected.executionId && job.hostBinding?.uid === userId
          && job.hostBinding.cid === selected.conversationId
          && job.hostBinding.observedTaskId === selected.taskId
          && job.hostBinding.executionId === selected.executionId
          && !!job.outboundWire && job.task_id === job.outboundWire.task_id
          && job.session_id === job.outboundWire.session_id
          && job.outboundWire.recipient_ids.length === 1 && job.outboundWire.recipient_ids[0] === job.peer;
      } catch { backgroundInFlight = false; }
    }
    const presentation = deriveSnapshotPresentation(selected, related, {
      backgroundInFlight,
      waitingCollaborator: otherActorRunning,
      ...(blockedBy ? { blockedBy } : {}),
      ...(pendingGate ? { pendingGate: { gateId: pendingGate.id } } : {}),
    });
    return {
      schemaVersion: 1,
      sessionId: session.sessionId,
      updatedAt: [selected.updatedAt, ...related.map((task) => task.updatedAt), session.updatedAt].sort().at(-1) ?? session.updatedAt,
      session: sessionView,
      task: primary,
      actors,
      tasks,
      workflow,
      reviews,
      conflicts,
      activity,
      recovery: {
        recoverable: related.some((task) => task.status === 'recoverable'),
        taskIds: related.filter((task) => task.status === 'recoverable').map((task) => task.taskId),
        ...(recoveryEvents.at(-1)?.createdAt ? { lastEventAt: recoveryEvents.at(-1)!.createdAt } : {}),
      },
      timeline,
      ...(lastProgress ? { lastProgress } : {}),
      ...(advice ? { recoveryAdvice: advice } : {}),
      presentation: primary.status === 'awaiting_reconciliation' ? { ...presentation,
        executionState: primary.status, presentedState: primary.status, deliveryState: 'unknown', recovery: primary.recovery!,
      } : presentation,
      actions: primary.actions,
    };
  }

  return {
    async sessionListProjection(userId: string): Promise<CogSeedRendererSessionSummary[]> {
      assertCogSeedUserId(userId);
      const [sessions, allTasks] = await Promise.all([listSessions(userId), listTasks(userId)]);
      const tasks = await visibleDashboardTasks(userId, allTasks.filter(task => task.ownerId === userId));
      const groupChatModes = await projectionContext(userId, tasks);
      const bySession = new Map<string, CogSeedTaskRecord[]>();
      for (const task of tasks) {
        const rows = bySession.get(task.sessionId) ?? [];
        rows.push(task);
        bySession.set(task.sessionId, rows);
      }
      return sessions
        .filter(session => session.ownerId === userId)
        .map(session => ({ session, tasks: bySession.get(session.sessionId) ?? [] }))
        .filter((entry) => entry.tasks.length > 0)
        .map((entry) => sessionSummary(entry.session, entry.tasks, groupChatModes))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },

    async sessionProjection(userId: string, payload: unknown): Promise<{ session: CogSeedRendererSessionSummary | null; collaboration: CogSeedRendererCollaborationSnapshot | null }> {
      assertCogSeedUserId(userId);
      const { sessionId, taskId } = normalizeProjectionInput(payload);
      const tasks = await readVisibleTasks(userId);
      const visibleTaskById = new Map(tasks.map((task) => [task.taskId, task]));
      const requestedTask = taskId ? visibleTaskById.get(taskId) ?? null : null;
      if (taskId && !requestedTask) return { session: null, collaboration: null };
      if (sessionId && requestedTask && requestedTask.sessionId !== sessionId) {
        return { session: null, collaboration: null };
      }
      const resolvedSessionId = sessionId || requestedTask?.sessionId;
      const session = resolvedSessionId ? await readSession(userId, assertCogSeedSessionId(resolvedSessionId)) : null;
      if (!session || session.ownerId !== userId) return { session: null, collaboration: null };
      if (requestedTask && session.conversationId && session.conversationId !== requestedTask.conversationId) {
        return { session: null, collaboration: null };
      }
      if (session.conversationId && !await isConversationAvailable(userId, session.conversationId)) {
        return { session: null, collaboration: null };
      }
      let conversationId = requestedTask?.conversationId ?? session.conversationId;
      if (!requestedTask && !session.conversationId) {
        // Generic native sessions predate conversation ownership. Infer only
        // one unambiguous scope from their already-authorized direct tasks.
        const scopes = new Set(tasks.filter(task => task.sessionId === session.sessionId).map(task => task.conversationId));
        if (scopes.size > 1) return { session: null, collaboration: null };
        conversationId = scopes.values().next().value;
      }
      const scopedTasks = tasks.filter(task => task.conversationId === conversationId);
      const groupChatModes = await projectionContext(userId, scopedTasks);
      const directTasks = scopedTasks.filter((task) => task.sessionId === session.sessionId);
      const collaboration = directTasks.length
        // Hand down the scan we already paid for. Both sides derive the same
        // `visibleDashboardTasks(listTasks(...))` set, and a session read is a
        // hot path — the watch stream replays it on every task change.
        ? await readSnapshot(userId, taskId ? { taskId } : { sessionId: session.sessionId }, scopedTasks)
        : null;
      return { session: sessionSummary(session, directTasks, groupChatModes), collaboration };
    },

    collaborationSnapshot(userId: string, payload: unknown) {
      return readSnapshot(userId, payload);
    },
  };
}

export function createCogSeedIpcService(deps: CogSeedIpcServiceDeps = {}) {
  const readTask = deps.readTask ?? readCogSeedTask;
  const readTaskByRequestId = deps.readTaskByRequestId ?? readCogSeedTaskByRequestId;
  const admitTask = deps.admitTask ?? createCogSeedTask;
  const retryTask = deps.retryTask ?? retryCogSeedTask;
  const archiveTask = deps.archiveTask ?? archiveCogSeedTask;
  const purgeArchivedTasks = deps.purgeArchivedTasks ?? purgeCogSeedArchivedTasks;
  const transitionTask = deps.transitionTask ?? transitionCogSeedTask;
  const readEvents = deps.readEvents ?? readCogSeedTaskEvents;
  const listSessions = deps.listSessions ?? listCogSeedSessions;
  const readSession = deps.readSession ?? readCogSeedSession;
  const listTasks = deps.listTasks ?? listCogSeedTasks;
  const readCoordination = deps.readCoordination ?? readCogSeedCoordination;
  const readWorkflowRun = deps.readWorkflowRun ?? ((scope, runId) => cogseedCollaborationStore.readRun(scope, runId));
  const readWorkflowContext = deps.readWorkflowContext ?? ((scope, contextId) => cogseedCollaborationStore.readContext(scope, contextId));
  const readWorkflowEvents = deps.readWorkflowEvents ?? ((scope, afterSequence, limit) => cogseedCollaborationStore.readEvents(scope, afterSequence, limit));
  const readGroupChatWorkflowRun = deps.readGroupChatWorkflowRun
    ?? (async (userId, conversationId, runId) => (await import('../group_chat/collaboration')).readWorkflowRun(userId, conversationId, runId));
  const readGroupChatWorkflowContext = deps.readGroupChatWorkflowContext
    ?? (async (userId, conversationId, contextId) => (await import('../group_chat/collaboration')).readSharedTaskContext(userId, conversationId, contextId));
  const readGroupChatWorkflowEvents = deps.readGroupChatWorkflowEvents
    ?? (async (userId, conversationId, limit) => (await import('../group_chat/collaboration')).readCollaborationEvents(userId, conversationId, limit));
  const isConversationAvailable = deps.isConversationAvailable
    ?? (async (userId, conversationId) => !!(await import('../chats')).getConversation(userId, conversationId));
  const countConversationAgents = deps.countConversationAgents ?? defaultCountConversationAgents;
  const ensureRunCenterConversation = deps.ensureRunCenterConversation ?? defaultEnsureRunCenterConversation;
  const spaceExists = deps.spaceExists
    ?? (async (userId, spaceId) => (await import('../spaces')).spaceExists(userId, spaceId));
  const readConversationSpaceBinding = deps.readConversationSpaceBinding ?? defaultReadConversationSpaceBinding;
  const resolveConversationWorkspace = deps.resolveConversationWorkspace ?? defaultResolveConversationWorkspace;
  const abortGroupChat = deps.abortGroupChat ?? (async (userId, conversationId, runId) => (
    (await import('../group_chat')).abort(userId, conversationId, { runId })
  ));
  const retryGroupChat = deps.retryGroupChat ?? (async (input) => (await import('../group_chat')).retryFailedTurn(input));
  const worktreeManager = deps.worktreeManager ?? cogseedWorktreeManager;
  const listAgentRegistry = deps.listAgentRegistry ?? buildCogSeedAgentRegistryProjection;
  const reconcileAgentDirectory = deps.reconcileAgentDirectory ?? reconcileCogSeedHostAgentDirectory;
  const requestOperations = new Map<string, { fingerprint: string; promise: Promise<CogSeedRendererTaskSummary> }>();
  const actionStartOperations = new Map<string, { fingerprint: string; promise: Promise<CogSeedRendererCollaborationSnapshot> }>();

  const singleFlightRequest = (
    userId: string,
    requestId: string,
    fingerprint: string,
    operation: () => Promise<CogSeedRendererTaskSummary>,
  ): Promise<CogSeedRendererTaskSummary> => {
    const key = `${userId}:${requestId}`;
    const inFlight = requestOperations.get(key);
    if (inFlight) {
      if (inFlight.fingerprint !== fingerprint) return Promise.reject(new Error('CogSeed request ID payload conflict'));
      return inFlight.promise;
    }
    const promise = Promise.resolve().then(operation);
    requestOperations.set(key, { fingerprint, promise });
    const clear = () => {
      if (requestOperations.get(key)?.promise === promise) requestOperations.delete(key);
    };
    void promise.then(clear, clear);
    return promise;
  };

  const visibility = createTaskVisibility({ countConversationAgents, isConversationAvailable, readCoordination });
  const { projectionContext, visibleDashboardTasks } = visibility;

  const prepareAgentStart = async (
    userId: string,
    input: StartCogSeedTaskInput,
  ): Promise<StartCogSeedTaskInput> => {
    if (!input.agentId) return input;
    const resolveAgent = deps.resolveAgentExecutionContext ?? resolveCogSeedAgentExecutionContext;
    const executionContext = await resolveAgent(
      userId,
      input.agentId,
      input.conversationId || `run-center-${input.requestId}`,
    );
    const localCli = localCliFromExecutionContext(executionContext);
    return {
      ...input,
      agentId: executionContext.agentId,
      isCurrent: () => {
        if (input.isCurrent && !input.isCurrent()) return false;
        executionContext.assertSkillInstructionsCurrent?.();
        return true;
      },
      executionKind: localCli ? 'local-cli' : 'cogseed-native',
      ...(localCli ? { localCli } : {}),
      ...(executionContext.skillList !== undefined ? { allowedSkillIds: executionContext.skillList } : {}),
      context: [
        ...buildCogSeedAgentRuntimeContext(executionContext),
        ...(input.context ?? []),
        // A2A 接待（D-21/FR-32）：接收方在来访会话里的私下指示进入本次运行上下文，
        // 只对「接收方 + active」生效，发起方与普通会话不受影响。
        ...(await (await import('../a2a/instructions'))
          .loadInstructionContext(userId, input.conversationId)
          .then((item) => (item ? [item] : []))),
      ],
    };
  };

  const launchPlannedTask = async (
    userId: string,
    task: CogSeedTaskRecord,
  ): Promise<CogSeedTaskRecord> => {
    if (task.status !== 'planned') return task;
    if (task.archivedAt) throw new Error('CogSeed planned task is archived');
    if (task.spaceId && !(await spaceExists(userId, task.spaceId).catch(() => false))) {
      throw new Error('E_RUN_CENTER_SPACE_UNAVAILABLE');
    }
    let workingDir = task.worktreeName
      ? await worktreeManager.resolve(userId, task.worktreeName)
      : undefined;
    const preparedInput = await prepareAgentStart(userId, {
      // The task-creation request is the durable worker identity; the
      // UI action request is tracked by the outer action idempotency map.
      requestId: task.requestId,
      task: task.task,
      ...(task.agentId ? { agentId: task.agentId } : {}),
      ...(task.conversationId ? { conversationId: task.conversationId } : {}),
    });
    if (task.conversationId && (task.agentId || task.spaceId)
      && !(await isConversationAvailable(userId, task.conversationId))) {
      await ensureRunCenterConversation({
        userId,
        conversationId: task.conversationId,
        requestId: task.requestId,
        task: task.task,
        ...(preparedInput.agentId ? { agentId: preparedInput.agentId } : {}),
        ...(task.spaceId ? { spaceId: task.spaceId } : {}),
      });
    }
    if (task.spaceId && task.conversationId) {
      const binding = await readConversationSpaceBinding(userId, task.conversationId);
      if (!binding.exists || binding.spaceId !== task.spaceId) {
        throw new Error('E_RUN_CENTER_SPACE_MISMATCH');
      }
      workingDir = await assertSpaceWorkspacePath(
        userId,
        task.spaceId,
        await resolveConversationWorkspace(userId, task.conversationId),
      );
    }
    const controller = await resolveCogSeedRuntimeController(deps);
    return controller.startPlannedCogSeedTask(userId, task.taskId, {
      ...preparedInput,
      ...(workingDir ? { workingDir } : {}),
    });
  };

  return {
    async create(userId: string, payload: unknown): Promise<CogSeedRendererTaskSummary> {
      assertCogSeedUserId(userId);
      const normalized = normalizePlannedCreateInput(payload);
      const { spaceId, ...normalizedInput } = normalized;
      const worktreeName = optionalWorktreeName(payload);
      if (spaceId && worktreeName) throw new Error('E_RUN_CENTER_SPACE_WORKTREE_CONFLICT');
      const operationFingerprint = cogSeedRequestFingerprint('create', {
        ipcOperation: 'create-planned', ...normalized, worktreeName,
      });
      return singleFlightRequest(userId, normalized.requestId, operationFingerprint, async () => {
        if (spaceId && !(await spaceExists(userId, spaceId).catch(() => false))) {
          throw new Error('E_RUN_CENTER_SPACE_UNAVAILABLE');
        }
        if (worktreeName) await worktreeManager.resolve(userId, worktreeName);
        const conversationId = normalizedInput.conversationId
          || cogSeedRunCenterConversationId(normalized.requestId);
        const prepared = await prepareAgentStart(userId, {
          ...normalizedInput,
          conversationId,
        });
        await ensureRunCenterConversation({
          userId,
          conversationId,
          requestId: normalized.requestId,
          task: normalized.task,
          ...(prepared.agentId ? { agentId: prepared.agentId } : {}),
          ...(spaceId ? { spaceId } : {}),
        });
        const created = await admitTask(userId, {
          requestId: normalized.requestId,
          task: normalized.task,
          initialStatus: 'planned',
          ...(prepared.agentId ? { agentId: prepared.agentId } : {}),
          conversationId,
          ...(spaceId ? { spaceId } : {}),
          ...(worktreeName ? { worktreeName } : {}),
        });
        return taskSummary(created.task);
      });
    },

    async start(userId: string, payload: unknown): Promise<CogSeedRendererTaskSummary> {
      assertCogSeedUserId(userId);
      const normalized = normalizeStartInput(payload);
      const { spaceId, ...normalizedInput } = normalized;
      const worktreeName = optionalWorktreeName(payload);
      if (spaceId && worktreeName) throw new Error('E_RUN_CENTER_SPACE_WORKTREE_CONFLICT');
      const operationFingerprint = cogSeedRequestFingerprint('create', { ipcOperation: 'start', ...normalized, worktreeName });
      return singleFlightRequest(userId, normalized.requestId, operationFingerprint, async () => {
        const controllerPromise = resolveCogSeedRuntimeController(deps);
        if (spaceId && !(await spaceExists(userId, spaceId).catch(() => false))) {
          throw new Error('E_RUN_CENTER_SPACE_UNAVAILABLE');
        }
        const existing = await readTaskByRequestId(userId, normalized.requestId);
        let workingDir = worktreeName ? await worktreeManager.resolve(userId, worktreeName) : undefined;
        const needsConversation = !normalizedInput.conversationId;
        const normalizedWithConversation = needsConversation
          ? { ...normalizedInput, conversationId: cogSeedRunCenterConversationId(normalized.requestId) }
          : normalizedInput;
        const preparedInput = await prepareAgentStart(userId, {
          ...normalizedWithConversation,
          ...(workingDir ? { workingDir } : {}),
        });
        if (!existing && needsConversation && preparedInput.conversationId) {
          await ensureRunCenterConversation({
            userId,
            conversationId: preparedInput.conversationId,
            requestId: preparedInput.requestId,
            task: preparedInput.task,
            ...(preparedInput.agentId ? { agentId: preparedInput.agentId } : {}),
            ...(spaceId ? { spaceId } : {}),
          });
        }
        if (spaceId && preparedInput.conversationId) {
          const binding = await readConversationSpaceBinding(userId, preparedInput.conversationId);
          if (binding.exists && binding.spaceId !== spaceId) {
            throw new Error(existing ? 'CogSeed request ID payload conflict' : 'E_RUN_CENTER_SPACE_MISMATCH');
          }
          if (!binding.exists) {
            const existingDirMatches = !!existing?.workingDir
              && pathIsWithinAnyRoot(await spaceWorkRoots(userId, spaceId), existing.workingDir);
            if (!existingDirMatches) {
              throw new Error(existing ? 'CogSeed request ID payload conflict' : 'E_RUN_CENTER_SPACE_UNAVAILABLE');
            }
            workingDir = existing.workingDir;
          } else {
            workingDir = await assertSpaceWorkspacePath(
              userId,
              spaceId,
              await resolveConversationWorkspace(userId, preparedInput.conversationId),
            );
          }
        }
        // Run Center 自动建的会话不绑定用户工作区：留给 A2 按 run 建独立目录。
        if (!workingDir && preparedInput.conversationId && (!needsConversation || deps.resolveConversationWorkspace)) {
          workingDir = await resolveConversationWorkspace(userId, preparedInput.conversationId);
        }
        const input: StartCogSeedTaskInput = {
          ...preparedInput,
          ...(workingDir ? { workingDir } : {}),
        };
        const controller = await controllerPromise;
        // A2: a native run needs a working directory, otherwise it has no writable
        // root and document-producing skills spin until `max_tool_rounds` with nothing
        // written (P2-1). Default to the user's own workspace — a plain writable
        // folder that can be used without a Git repository.
        if (!input.workingDir
          && (!input.executionKind || input.executionKind === 'cogseed-native')) {
            // A3: give every run its own output directory so document-producing skills
            // always have somewhere to write and the user can find the artifacts.
            try {
              const runDir = path.join(getWorkspacePath(userId), 'runs', input.requestId);
              fs.mkdirSync(runDir, { recursive: true });
              input.workingDir = runDir;
            } catch { /* fall through to the A4 guard below */ }
            // A4: never start a native run with no working directory — it would offer
            // only read tools and spin to `max_tool_rounds` (P2-1). Fail with a reason
            // the user can act on.
            if (!input.workingDir) {
              throw new Error('CogSeed run has no working directory: choose a workspace folder and retry.');
            }
        }

        if (existing?.status === 'created' && !existing.runtimeWorkerId && input.conversationId
          && !(await isConversationAvailable(userId, input.conversationId))) {
          const admitted = await admitTask(userId, input);
          return taskSummary(await markCogSeedTaskRecoverable(userId, admitted.task.taskId, 'conversation_unavailable'));
        }
        if (!existing && !needsConversation && input.agentId && input.conversationId
          && !(await isConversationAvailable(userId, input.conversationId))) {
          throw new Error('CogSeed conversation is unavailable');
        }
        return taskSummary(await controller.startCogSeedTask(userId, input));
      });
    },

    async worktrees(userId: string) {
      assertCogSeedUserId(userId);
      return worktreeManager.list(userId);
    },

    async createWorktree(userId: string, payload: unknown) {
      assertCogSeedUserId(userId);
      return worktreeManager.create(userId, normalizeWorktreeCreateInput(payload));
    },

    async removeWorktree(userId: string, payload: unknown) {
      assertCogSeedUserId(userId);
      return worktreeManager.remove(userId, normalizeWorktreeRemoveInput(payload));
    },

    async reassign(userId: string, payload: unknown): Promise<CogSeedRendererTaskSummary> {
      assertCogSeedUserId(userId);
      const raw = asObject(payload);
      rejectHiddenBackendFields(raw);
      const taskId = assertCogSeedTaskId(boundedString(raw.taskId, 'taskId', 120) ?? '');
      const requestId = assertCogSeedRequestId(boundedString(raw.requestId, 'requestId', 120) ?? '');
      const agentId = assertCogSeedAgentId(boundedString(raw.agentId, 'agentId', 160) ?? '');
      const operationFingerprint = cogSeedRequestFingerprint('retry', { ipcOperation: 'reassign', taskId, agentId });
      return singleFlightRequest(userId, requestId, operationFingerprint, async () => {
        const previous = await readTask(userId, taskId);
        if (!previous) throw new Error('CogSeed task not found');
        if (await groupTaskUncertain(userId, previous)) throw new Error(t('cli_agent.awaiting_parent_reconciliation'));
        const existing = await readTaskByRequestId(userId, requestId);
        const needsConversation = !previous.conversationId;
        const input = await prepareAgentStart(userId, {
          requestId,
          task: previous.task,
          agentId,
          conversationId: previous.conversationId || cogSeedRunCenterConversationId(requestId),
          ...(previous.workingDir ? { workingDir: previous.workingDir } : {}),
          retryOfTaskId: previous.taskId,
        });
        if (existing?.status === 'created' && !existing.runtimeWorkerId && input.conversationId
          && !(await isConversationAvailable(userId, input.conversationId))) {
          const admitted = await admitTask(userId, input);
          return taskSummary(await markCogSeedTaskRecoverable(userId, admitted.task.taskId, 'conversation_unavailable'));
        }
        if (!existing && needsConversation && input.agentId && input.conversationId) {
          await ensureRunCenterConversation({
            userId,
            conversationId: input.conversationId,
            requestId: input.requestId,
            task: input.task,
            agentId: input.agentId,
          });
        } else if (!existing && input.conversationId
          && !(await isConversationAvailable(userId, input.conversationId))) {
          throw new Error('CogSeed conversation is unavailable');
        }
        const controller = await resolveCogSeedRuntimeController(deps);
        return taskSummary(await controller.startCogSeedTask(userId, input));
      });
    },

    async read(userId: string, payload: unknown): Promise<CogSeedRendererTaskSummary> {
      assertCogSeedUserId(userId);
      const taskId = normalizeTaskId(payload);
      const task = await readTask(userId, taskId);
      if (!task) throw new Error('CogSeed task not found');
      return { ...taskSummary(task, false, await projectionContext(userId, [task])), ...await archiveSummary(userId, task) };
    },

    async steer(userId: string, payload: unknown): Promise<unknown> {
      assertCogSeedUserId(userId);
      const raw = asObject(payload);
      rejectHiddenBackendFields(raw);
      const taskId = assertCogSeedTaskId(boundedString(raw.taskId, 'taskId', 120) ?? '');
      const requestId = assertCogSeedRequestId(boundedString(raw.requestId, 'requestId', 120) ?? '');
      const content = boundedString(raw.content, 'content', 4_000) ?? '';
      const controller = await resolveCogSeedRuntimeController(deps);
      return controller.steerCogSeedTask(userId, taskId, { content, requestId });
    },

    async steerStatus(userId: string, payload: unknown): Promise<unknown> {
      assertCogSeedUserId(userId);
      const raw = asObject(payload);
      rejectHiddenBackendFields(raw);
      const taskId = assertCogSeedTaskId(boundedString(raw.taskId, 'taskId', 120) ?? '');
      const requestIds = raw.requestIds === undefined ? undefined : boundedArray(raw.requestIds, 'requestIds', 50);
      const normalized = requestIds?.map(value => assertCogSeedRequestId(boundedString(value, 'requestId', 120) ?? ''));
      const controller = await resolveCogSeedRuntimeController(deps);
      return controller.steerStatus(userId, taskId, normalized);
    },

    async cancel(userId: string, payload: unknown): Promise<CogSeedRendererTaskSummary> {
      assertCogSeedUserId(userId);
      const controller = await resolveCogSeedRuntimeController(deps);
      return taskSummary(await controller.cancelCogSeedTask(userId, normalizeTaskId(payload)));
    },

    async abort(userId: string, payload: unknown): Promise<CogSeedRendererTaskSummary> {
      return this.cancel(userId, payload);
    },

    async retry(userId: string, payload: unknown): Promise<CogSeedRendererTaskSummary> {
      assertCogSeedUserId(userId);
      const input = normalizeRetryInput(payload);
      const existing = await readTask(userId, input.taskId);
      // The alternate public retry entry must obey the exact same original-owner
      // qualification as action(): no hidden bypass for an unproven outcome.
      if (existing && existing.executionKind === 'group-chat') {
        throw new Error('Group Chat task cannot be retried from this entry');
      }
      if (!existing || !isRetrySafe(existing)) {
        throw new Error('CogSeed retry requires explicit proof the failed task never started; verify the original receipt');
      }
      const controller = await resolveCogSeedRuntimeController(deps);
      const task = deps.retryTask ? await retryTask(userId, input.taskId, input.requestId) : await controller.retryCogSeedTask(userId, input.taskId, input.requestId);
      return taskSummary(task);
    },

    async resume(userId: string, payload: unknown): Promise<CogSeedRendererTaskSummary> {
      assertCogSeedUserId(userId);
      const raw = asObject(payload);
      rejectHiddenBackendFields(raw);
      if (Object.prototype.hasOwnProperty.call(raw, 'workingDir')) {
        throw new Error('workingDir cannot be selected directly; use worktreeName');
      }
      const context = boundedArray(raw.context, 'context', MAX_CONTEXT_ITEMS);
      const attachments = boundedArray(raw.attachments, 'attachments', MAX_ATTACHMENT_ITEMS);
      const worktreeName = optionalWorktreeName(payload);
      const workingDir = worktreeName ? await worktreeManager.resolve(userId, worktreeName) : undefined;
      const profileId = optionalProfileId(raw.profileId);
      const input: ResumeCogSeedTaskInput = {
        requestId: assertCogSeedRequestId(boundedString(raw.requestId, 'requestId', 120) ?? ''),
        continuation: boundedString(raw.continuation, 'continuation', MAX_TASK_CHARS) ?? '',
        ...(profileId ? { profileId } : {}),
        ...(context ? { context } : {}),
        ...(attachments ? { attachments } : {}),
        ...(workingDir ? { workingDir } : {}),
      };
      const controller = await resolveCogSeedRuntimeController(deps);
      const task = await controller.resumeCogSeedTask(userId, assertCogSeedTaskId(boundedString(raw.taskId, 'taskId', 120) ?? ''), input);
      return taskSummary(task);
    },

    async kbIndex(userId: string, payload: unknown) {
      assertCogSeedUserId(userId);
      const raw = asObject(payload);
      const sourceId = assertCogSeedKbSourceId(boundedString(raw.sourceId, 'sourceId', 200) ?? '');
      const title = boundedString(raw.title, 'title', 500) ?? '';
      const content = boundedString(raw.content, 'content', 5_000_000) ?? '';
      return cogseedKbManager.indexText(userId, { sourceId, title, content });
    },

    async kbSearch(userId: string, payload: unknown) {
      assertCogSeedUserId(userId);
      const raw = asObject(payload);
      const query = boundedString(raw.query, 'query', 2_000) ?? '';
      // 转写纠错词表：检索前把错形改写成正确写法（方案 §五 P2-3）。
      // 默认关；开关与改写明细都回传，调用方可以如实告诉用户"我改了什么词"。
      const rewrite = isQueryRewriteEnabled(userId)
        ? rewriteQuery(userId, query, { enabled: true })
        : { original: query, rewritten: query, applied: [], changed: false };
      const effective = rewrite.changed ? rewrite.rewritten : query;
      if (rewrite.changed) {
        log.info('kb search query rewritten by transcript glossary', {
          original: rewrite.original.slice(0, 120),
          rewritten: rewrite.rewritten.slice(0, 120),
          applied: rewrite.applied,
        });
      }
      const result = await cogseedKbManager.search(userId, effective, {
        k: Math.max(1, Math.min(Math.floor(Number(raw.k) || 10), 50)),
      });
      return {
        ...result,
        ...(rewrite.changed
          ? { queryRewrite: { original: rewrite.original, rewritten: rewrite.rewritten, applied: rewrite.applied } }
          : {}),
      };
    },

    async kbRead(userId: string, payload: unknown) {
      assertCogSeedUserId(userId);
      const raw = asObject(payload);
      return cogseedKbManager.readSource(userId, assertCogSeedKbSourceId(boundedString(raw.sourceId, 'sourceId', 200) ?? ''));
    },

    async kbSources(userId: string) {
      assertCogSeedUserId(userId);
      return cogseedKbManager.listSources(userId);
    },

    async connectors(userId: string) {
      assertCogSeedUserId(userId);
      const records = await listCogSeedConnectors(userId);
      return records.map(({ transport: _transport, ...publicRecord }) => publicRecord);
    },

    async connectorTools(userId: string, payload: unknown) {
      assertCogSeedUserId(userId);
      const raw = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
      const connectorId = typeof raw.connectorId === 'string' ? assertCogSeedConnectorId(raw.connectorId) : undefined;
      return connectorId ? cogseedConnectorManager.listTools(userId, connectorId) : cogseedConnectorManager.listAllTools(userId);
    },

    async sessions(userId: string) {
      return this.sessionListProjection(userId);
    },

    async session(userId: string, payload: unknown) {
      return this.sessionProjection(userId, payload);
    },

    async board(userId: string): Promise<CogSeedRendererBoardProjection> {
      return this.boardProjection(userId);
    },

    /** 个人 Bot 工作台：一条会话下的任务与已交付产物（P0-A3）。 */
    async conversation(userId: string, payload: unknown): Promise<CogSeedRendererConversationTasksProjection> {
      return this.conversationTaskProjection(userId, payload);
    },

    /** 一个任务的执行证据：公开页面、观察/截图、逐文件发布回执（P0-A4）。 */
    async evidence(userId: string, payload: unknown): Promise<CogSeedTaskEvidence> {
      return this.taskEvidenceProjection(userId, payload);
    },

    async purgeArchived(userId: string, payload: unknown) {
      assertCogSeedUserId(userId);
      return purgeArchivedTasks(userId, normalizeTaskIds(asObject(payload).taskIds));
    },

    async agents(userId: string): Promise<CogSeedRendererAgentRegistryProjection> {
      assertCogSeedUserId(userId);
      // A P3394 peer first registers as a live runtime node. Reconcile it into
      // the persisted Agent directory before taking the Run Center snapshot so
      // local external Agents are selectable immediately, not only after the
      // separate AI team screen has been opened.
      await reconcileAgentDirectory().catch(() => undefined);
      return listAgentRegistry(userId);
    },

    ...createTaskProjections({ readTask, listTasks, listSessions, readEvents, ...visibility }),

    async diagnostics(userId: string): Promise<CogSeedRendererDiagnostics> {
      assertCogSeedUserId(userId);
      const [allTasks, runtime] = await Promise.all([
        listTasks(userId, 'dashboard'),
        (await resolveCogSeedRuntimeController(deps)).runtimeStatus(),
      ]);
      const tasks = await visibleDashboardTasks(userId, allTasks);
      const groupChatModes = await projectionContext(userId, tasks);
      const summaries = tasks.map((task) => taskSummary(task, false, groupChatModes));
      const sourceCounts: CogSeedRendererDiagnostics['sourceCounts'] = {
        cogseed: 0,
        agent: 0,
        'local-cli': 0,
        'p3394-gateway': 0,
        'agent-conversation': 0,
        'group-chat': 0,
      };
      const statusCounts: CogSeedRendererDiagnostics['statusCounts'] = {};
      const errors = new Map<string, number>();
      for (const summary of summaries) {
        sourceCounts[summary.sourceKind] += 1;
        statusCounts[summary.status] = (statusCounts[summary.status] ?? 0) + 1;
        if (summary.errorCode) errors.set(summary.errorCode, (errors.get(summary.errorCode) ?? 0) + 1);
      }
      const activeTaskCount = tasks.filter((task) => ACTIVE_TASK_STATUSES.has(task.status)).length;
      return {
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        taskCount: summaries.length,
        sessionCount: new Set(summaries.map((task) => task.sessionId)).size,
        activeTaskCount,
        attentionTaskCount: summaries.filter((task) => ATTENTION_TASK_STATUSES.has(task.status)).length,
        sourceCounts,
        statusCounts,
        errorCodes: Array.from(errors, ([code, count]) => ({ code, count })).sort((left, right) => right.count - left.count || left.code.localeCompare(right.code)),
        runtime: {
          activeTaskCount: runtime.activeTaskCount,
          stateMatchesProjection: runtime.activeTaskIds.every((taskId) => tasks.some((task) => task.taskId === taskId && ['queued', 'running'].includes(task.status))),
        },
        coverage: { liveInvalidation: true, payloadRedaction: true, manualRefresh: true },
      };
    },

    ...createSessionProjections({
      listTasks, listSessions, readSession, readCoordination, readEvents, isConversationAvailable,
      readWorkflowRun, readWorkflowContext, readWorkflowEvents,
      readGroupChatWorkflowRun, readGroupChatWorkflowContext, readGroupChatWorkflowEvents,
      ...visibility,
    }),

    async action(userId: string, payload: unknown): Promise<CogSeedRendererCollaborationSnapshot | Awaited<ReturnType<typeof archiveCogSeedTasksBatch>>> {
      assertCogSeedUserId(userId);
      const input = normalizeActionInput(payload);
      if (input.action === 'archive-batch') return archiveCogSeedTasksBatch(userId, input.taskIds);
      if (!input.taskId) throw new Error('taskId required');
      if (input.action === 'skip') throw new Error('CogSeed workflow skip requires a workflow step scope');
      if (input.action === 'retry-archive') {
        const account = captureSessionAccountGuard(userId);
        const { retryTaskArchive } = await import('../kb_task_auto_archive');
        account();
        await retryTaskArchive(userId, input.taskId, input.archiveRevision!);
        account();
        const snapshot = await this.collaborationSnapshot(userId, { taskId: input.taskId });
        return { ...snapshot, task: await this.read(userId, { taskId: input.taskId }) };
      }
      const task = await readTask(userId, input.taskId);
      if (!task) throw new Error('CogSeed task not found');
      if (input.action === 'browser-view' || input.action === 'browser-take' || input.action === 'browser-return' || input.action === 'browser-reopen') {
        if (!input.browserVersion) throw new Error('browser version required');
        await performBrowserAction(userId, task, input.action, input.browserVersion, await resolveCogSeedRuntimeController(deps));
        return this.collaborationSnapshot(userId, { taskId: input.taskId });
      }
      if (input.action === 'acknowledge-review') {
        if (task.ownerId !== userId || !task.conversationId || !await isConversationAvailable(userId, task.conversationId))
          throw new Error('Group Chat conversation is unavailable');
        const reviewOutcome = await acknowledgeTaskReview(userId, input.taskId, input.reviewVersion!, input.requestId!);
        return { ...await this.collaborationSnapshot(userId, { taskId: input.taskId }), reviewOutcome };
      }
      if (input.action === 'archive') {
        await archiveTask(userId, input.taskId);
        return this.collaborationSnapshot(userId, { taskId: input.taskId });
      }
      if (input.action === 'start') {
        if (!input.requestId) throw new Error('requestId required');
        const key = `${userId}:${input.requestId}`;
        const fingerprint = cogSeedRequestFingerprint('create', { ipcOperation: 'action-start', taskId: input.taskId, requestId: input.requestId });
        const inFlight = actionStartOperations.get(key);
        if (inFlight) {
          if (inFlight.fingerprint !== fingerprint) throw new Error('CogSeed request ID payload conflict');
          return inFlight.promise;
        }
        const promise = Promise.resolve().then(async () => {
          await launchPlannedTask(userId, task);
          return this.collaborationSnapshot(userId, { taskId: input.taskId });
        });
        actionStartOperations.set(key, { fingerprint, promise });
        const clear = () => {
          if (actionStartOperations.get(key)?.promise === promise) actionStartOperations.delete(key);
        };
        void promise.then(clear, clear);
        return promise;
      }
      if (task.executionKind === 'group-chat') {
        if (!task.conversationId) throw new Error('Group Chat task has no conversation');
        if (input.action === 'abort') {
          if (TERMINAL_TASK_STATUSES.has(task.status)) {
            return this.collaborationSnapshot(userId, { taskId: input.taskId });
          }
          if (!task.groupChatRunId) throw new Error('Group Chat task has no run binding');
          await abortGroupChat(userId, task.conversationId, task.groupChatRunId);
          // A run parked in `recoverable` by a restart has no live turn for
          // the delegated abort to stop, so nothing would ever move the card
          // out of the attention column. Settle it here — the state machine
          // already allows `recoverable -> cancelled`. Runs that are still
          // created/queued/running are left alone: Group Chat owns their
          // terminal transition and forcing one would race it.
          if (task.status === 'recoverable' && (await readTask(userId, input.taskId))?.status === 'recoverable') {
            await transitionTask(userId, input.taskId, 'cancelled');
          }
        } else if (input.action === 'retry') {
          if (!input.requestId) throw new Error('requestId required');
          if (await groupTaskUncertain(userId, task)) throw new Error(t('cli_agent.awaiting_parent_reconciliation'));
          if (!task.groupChatMessageId) throw new Error('Group Chat retry target is unavailable');
          const retried = await retryGroupChat({
            userId,
            cid: task.conversationId,
            failedMessageId: task.groupChatMessageId,
            visibleText: input.reason || t('dashboard.retry_user_message'),
            requestId: input.requestId,
          });
          if (!retried.ok) throw new Error(retried.error || 'Group Chat retry failed');
        } else {
          throw new Error('Group Chat task cannot be resumed from Dashboard');
        }
        return this.collaborationSnapshot(userId, { taskId: input.taskId });
      }
      const controller = await resolveCogSeedRuntimeController(deps);
      if (input.action === 'retry' && !isRetrySafe(task)) {
        // Unknown/started failures never reach the retry controller: the Main
        // boundary itself refuses, not just the hidden Renderer button.
        throw new Error('CogSeed retry requires explicit proof the failed task never started; verify the original receipt');
      }
      if (input.action === 'abort') await controller.cancelCogSeedTask(userId, input.taskId);
      else if (input.action === 'recover-result') await controller.retryCogSeedResultDelivery(userId, input.taskId);
      else if (!input.requestId) throw new Error('requestId required');
      else if (input.action === 'retry') await controller.retryCogSeedTask(userId, input.taskId, input.requestId);
      else if (input.action === 'resume') await controller.resumeCogSeedTask(userId, input.taskId, { requestId: input.requestId, continuation: input.reason || 'Resume task.' });
      return this.collaborationSnapshot(userId, { taskId: input.taskId });
    },

    async collaborationAction(userId: string, payload: unknown): Promise<CogSeedRendererCollaborationSnapshot> {
      assertCogSeedUserId(userId);
      const raw = asObject(payload);
      const taskId = assertCogSeedTaskId(boundedString(raw.taskId, 'taskId', 120) ?? '');
      const action = boundedString(raw.action, 'action', 80) as CogSeedRendererCollaborationAction;
      if (!['retry-step', 'skip-step', 'approve-gate', 'reject-gate', 'dismiss-conflict'].includes(action)) {
        throw new Error('invalid collaboration action');
      }
      const targetId = boundedString(raw.targetId, 'targetId', 160) ?? '';
      if (!/^[A-Za-z0-9_-]+$/.test(targetId)) throw new Error('invalid collaboration target');
      const task = await readTask(userId, taskId);
      if (!task) throw new Error('CogSeed task not found');
      if (task.executionKind === 'group-chat') {
        if (!task.conversationId) throw new Error('Group Chat task has no conversation');
        const groupChat = await import('../group_chat');
        if (action === 'approve-gate' || action === 'reject-gate') {
          await groupChat.reviewCollaborationGate(userId, task.conversationId, targetId, {
            decision: action === 'approve-gate' ? 'approve' : 'reject',
            reviewed_by: 'user',
          });
        } else if (action === 'dismiss-conflict') {
          await groupChat.resolveCollaborationConflict(userId, task.conversationId, targetId, {
            decision: 'reject',
            selected_proposal_ids: [],
            text: 'Dismissed from Run Center.',
          });
        } else {
          throw new Error('Group Chat workflow steps must be controlled from the conversation');
        }
        return this.collaborationSnapshot(userId, { taskId });
      }
      const derivedCoordinationId = `cogseed-coord-${task.taskId.slice('cogseed-task-'.length)}`;
      const coordination = task.coordinationId
        ? await readCoordination(userId, task.coordinationId)
        : await readCoordination(userId, derivedCoordinationId);
      if (!coordination?.workflowRunId) throw new Error('CogSeed workflow not found');
      const control = (await import('./cogseed-control-service')).cogseedControlService;
      if (action === 'retry-step') await control.retryCoordinationStep(userId, coordination.coordinationId, targetId);
      else if (action === 'skip-step') await control.skipCoordinationStep(userId, coordination.coordinationId, targetId, 'Skipped from Run Center.');
      else if (action === 'approve-gate' || action === 'reject-gate') {
        await control.reviewCoordinationGate(userId, coordination.coordinationId, targetId, action === 'approve-gate' ? 'approve' : 'reject');
      } else await control.dismissCoordinationConflict(userId, coordination.coordinationId, targetId, 'Dismissed from Run Center.');
      return this.collaborationSnapshot(userId, { taskId });
    },

    async runtimeStatus(userId: string) {
      assertCogSeedUserId(userId);
      const controller = await resolveCogSeedRuntimeController(deps);
      return controller.runtimeStatus();
    },

    async restartRuntime(userId: string) {
      assertCogSeedUserId(userId);
      const controller = await resolveCogSeedRuntimeController(deps);
      const restarted = await controller.restartRuntime();
      const recovery = await controller.recoverOrphanedTasks(userId);
      return { ...restarted, recovery };
    },

    async recover(userId: string) {
      assertCogSeedUserId(userId);
      const controller = await resolveCogSeedRuntimeController(deps);
      return controller.recoverOrphanedTasks(userId);
    },

    async events(userId: string, payload: unknown): Promise<{ events: CogSeedTaskEvent[]; afterSequence: number }> {
      assertCogSeedUserId(userId);
      const input = normalizeEventsInput(payload);
      const events = await readEvents(userId, input.taskId, input.afterSequence, input.limit);
      return { events, afterSequence: input.afterSequence ?? 0 };
    },

    async *streamEvents(userId: string, payload: unknown, signal?: AbortSignal): AsyncGenerator<{ type: 'event'; event: CogSeedTaskEvent }, void, unknown> {
      assertCogSeedUserId(userId);
      const input = normalizeEventsInput(payload);
      const events = await readEvents(userId, input.taskId, input.afterSequence, input.limit);
      for (const event of events) {
        if (signal?.aborted) return;
        yield { type: 'event', event };
      }
    },

    async *streamDashboardChanges(
      userId: string,
      signal?: AbortSignal,
    ): AsyncGenerator<{ type: 'change'; change: CogSeedDashboardChange }, void, unknown> {
      assertCogSeedUserId(userId);
      const subscribe = deps.subscribeDashboardChanges ?? subscribeCogSeedDashboardChanges;
      const pending: CogSeedDashboardChange[] = [];
      let wake: (() => void) | null = null;
      const unsubscribe = subscribe(userId, (change) => {
        pending.push(change);
        wake?.();
        wake = null;
      });
      const onAbort = () => {
        wake?.();
        wake = null;
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        while (!signal?.aborted) {
          if (!pending.length) {
            await new Promise<void>((resolve) => { wake = resolve; });
          }
          if (signal?.aborted) return;
          while (pending.length) {
            const change = pending.shift();
            if (change) yield { type: 'change', change };
          }
        }
      } finally {
        signal?.removeEventListener('abort', onAbort);
        unsubscribe();
      }
    },
  };
}

export const cogseedIpcService = createCogSeedIpcService();
