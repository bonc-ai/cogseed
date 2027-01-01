export const COGSEED_AGENT_BACKEND_SCHEMA_VERSION = 1 as const;

export type CogSeedActorRole = 'commander' | 'member' | 'child' | 'reviewer';
export type CogSeedSessionKind = 'generic' | 'commander' | 'member';
export type CogSeedSessionLifecycleState = 'active' | 'left' | 'aborted' | 'terminal';

export interface CogSeedActorRecord {
  actorId: string;
  actorRole: CogSeedActorRole;
  displayName: string;
  sessionId: string;
  lifecycleState: CogSeedSessionLifecycleState;
  joinedAt: string;
  leftAt?: string;
}

export interface CogSeedSessionLineage {
  parentTaskId?: string;
  retryOfTaskId?: string;
  coordinationId?: string;
  coordinationDepth?: number;
}

export type CogSeedTaskStatus =
  | 'planned'
  | 'created'
  | 'queued'
  | 'running'
  | 'waiting_user'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'recoverable'
  // Decision 1B: the run outlived its turn and keeps going in the background.
  // Deliberately NOT terminal — a later completed/failed still supersedes it.
  | 'background';

export type CogSeedTaskExecutionKind = 'cogseed-native' | 'local-cli' | 'group-chat';
export type CogSeedResultDeliveryState = 'not-applicable' | 'pending' | 'delivered' | 'pending-recovery';

export interface CogSeedLocalCliConfig {
  cli: string;
  agentName?: string;
  model?: string;
  customArgs?: string[];
  cliProviderId?: string;
  /** P3394 外接智能体标记：执行统一走托管 gateway（UMF），不再直跑
   *  local_agents runner —— wake 与对话分派共用同一条协议轨。 */
  viaP3394Gateway?: boolean;
}

export interface CogSeedTaskSkillVersionPin {
  skillId: string;
  version: string;
  manifestHash: string;
  revisionId?: string;
}

/** At most one current receipt per declared evidence entry (8 per milestone). */
export interface CogSeedMilestoneReceipt {
  evidenceId: string;
  taskId: string;
  runtimeSessionId: string;
  workingDir: string;
  kind: 'file' | 'join';
  version: string;
  realPath?: string;
}

export interface CogSeedMilestone {
  id: string;
  goal: string;
  /** File paths relative to the task working directory, verified by the host. */
  requiredEvidence: string[];
  receipts?: CogSeedMilestoneReceipt[];
  status?: 'pending' | 'running' | 'verified' | 'incomplete';
  verifiedAt?: string;
}

/** Completion-owned draft capture progress. Missing means historical/unmanaged;
 * only pending can be reconciled, never a settled held/failed outcome. */
export interface CogSeedFormationCapture {
  /** Actual completed host launch request; resume differs from source request. */
  requestId: string;
  status: 'pending' | 'built' | 'held' | 'failed' | 'no_instance';
  referenceId?: string;
  reasons: string[];
}

export interface CogSeedTaskRecord extends TaskLearningMetadata {
  nativeFormWait?: import('./native-form-record').DirectNativeFormWait;
  schemaVersion: typeof COGSEED_AGENT_BACKEND_SCHEMA_VERSION;
  taskId: string;
  sessionId: string;
  runtimeSessionId: string;
  executionId?: string;
  runtimeRunId?: string;
  runtimeWorkerId?: string;
  requestId: string;
  /** Internal SHA-256 of the canonical create request. It allows a request
   * claim interrupted after the task write to be repaired without storing a
   * second copy of the request payload. */
  requestFingerprint?: string;
  ownerId: string;
  status: CogSeedTaskStatus;
  task: string;
  /** A saved Run Center task has no executor until the user starts it. */
  plannedAt?: string;
  /** Trusted deferred execution choices. Neither field is projected verbatim. */
  spaceId?: string;
  worktreeName?: string;
  conversationId?: string;
  /** Machine identity that accepted the task (`util/device_identity.ts`). Written
   * at acceptance so the workbench can say which device executed a task instead
   * of guessing. Absent on records written before this field existed, and the
   * projection reports those as unknown rather than substituting today's device. */
  deviceId?: string;
  /** Decision 1B/2: the p3394 background job this task was promoted into. */
  backgroundJobId?: string;
  agentId?: string;
  executionKind?: CogSeedTaskExecutionKind;
  /** Host-pinned KSTAR execution loop for this task's runs (D10). Absent means
   * `legacy`, which keeps the pre-existing stream and context behaviour. A
   * resume/retry reuses the persisted value so one run never changes route. */
  executionRoute?: 'legacy' | 'joint-v1';
  formationCapture?: CogSeedFormationCapture;
  /** Host-defined acceptance assertions for joint-v1 runs. The model never
   * supplies these; the terminal gate grades them against host evidence. */
  acceptance?: unknown[];
  /** Optional milestone evidence declarations (D08/WP8). Verified against real
   *  files before the task may report completed. */
  milestones?: CogSeedMilestone[];
  /** Delivery of the terminal result into the bound CogSeed conversation.
   * Raw output remains in the execution path and is never copied into dashboard DTOs. */
  resultDeliveryState?: CogSeedResultDeliveryState;
  /** Privacy-safe Group Chat correlation ids. Message bodies are never copied here. */
  groupChatRunId?: string;
  groupChatTurnId?: string;
  groupChatSourceMessageId?: string;
  groupChatMessageId?: string;
  groupChatActorKind?: 'commander' | 'agent' | 'worker';
  /** Group Chat's authoritative collaboration identifiers. The Workflow data
   * remains in the conversation collaboration store; CogSeed only keeps the
   * safe correlation needed by renderer projections. */
  groupChatWorkflowRunId?: string;
  groupChatWorkflowStepId?: string;
  allowedSkillIds?: string[];
  skillVersionPins?: CogSeedTaskSkillVersionPin[];
  skillVersionPinStatus?: 'pinned' | 'unpinned';
  localCli?: CogSeedLocalCliConfig;
  profileId?: string;
  /** Explicit Commander-granted Recall ability assets for this task. */
  abilityAssetIds?: string[];
  /** Root task id of the delegation tree (observability correlation only). */
  traceId?: string;
  /** Validated CLI working directory for this task. */
  workingDir?: string;
  retryOfTaskId?: string;
  lastResumeRequestId?: string;
  /** Reserved continuation identities. Durable queued events prove admission. */
  resumeRequestIds?: string[];
  /** SHA-256 of the last resume payload; raw continuation data is not stored here. */
  lastResumeRequestFingerprint?: string;
  coordinationId?: string;
  parentTaskId?: string;
  coordinationDepth?: number;
  createdAt: string;
  updatedAt: string;
  /** Start of the current execution attempt, excluding time waiting for input. */
  executionStartedAt?: string;
  terminalAt?: string;
  /** User-hidden timestamp. Archiving removes a terminal run from default
   * dashboard lists without rewriting its lifecycle status or history. */
  archivedAt?: string;
  errorCode?: string;
  /** Optional durable bridge to the governed KSTAR records. */
  kstarTaskId?: string;
  kstarRequirementId?: string;
  /** Result verification is independent from execution and form waiting. */
  reviewStatus?: 'waiting_confirmation' | 'acknowledged';
  reviewVersion?: number;
  reviewReasons?: import('../../../shared/task-review').TaskReviewReason[];
  reviewReceipt?: { requestId: string; acknowledgedAt: string; previousCount: number; count: number };
  kstarProjectionId?: string;
  kstarForecastId?: string;
}

export interface CogSeedSessionRecord {
  schemaVersion: typeof COGSEED_AGENT_BACKEND_SCHEMA_VERSION;
  sessionId: string;
  runtimeSessionId: string;
  ownerId: string;
  createdAt: string;
  updatedAt: string;
  /** Canonical CogSeed session classification. Legacy records are hydrated as generic/commander. */
  sessionKind: CogSeedSessionKind;
  actorRole: CogSeedActorRole;
  actorId?: string;
  conversationId?: string;
  /** Formal product Agent identity. Member sessions hydrate this from actorId. */
  agentId?: string;
  /** Public CogSeed-compatible id, retained only as an alias; storage remains CogSeed-owned. */
  compatibilitySessionId?: string;
  commanderSessionId?: string;
  displayName?: string;
  lifecycleState: CogSeedSessionLifecycleState;
  joinedAt?: string;
  leftAt?: string;
  roster?: CogSeedActorRecord[];
  lineage?: CogSeedSessionLineage;
  activeTaskId?: string;
}

export interface CogSeedCommanderSession extends CogSeedSessionRecord {
  sessionKind: 'commander';
  actorRole: 'commander';
  actorId: 'commander';
  conversationId: string;
  roster: CogSeedActorRecord[];
}

export interface CogSeedMemberSession extends CogSeedSessionRecord {
  sessionKind: 'member';
  actorRole: 'member' | 'child' | 'reviewer';
  actorId: string;
  conversationId: string;
  commanderSessionId: string;
  displayName: string;
}

export interface CogSeedRequestClaim {
  schemaVersion: typeof COGSEED_AGENT_BACKEND_SCHEMA_VERSION;
  requestId: string;
  taskId: string;
  ownerId: string;
  createdAt: string;
  /** SHA-256 of canonical material request fields for replay conflict detection. */
  requestFingerprint?: string;
}

export type CogSeedTaskEventType =
  | 'task.planned'
  | 'task.created'
  | 'task.queued'
  | 'task.started'
  | 'task.background'
  | 'task.waiting_user'
  | 'model.delta'
  | 'progress'
  | 'tool.started'
  | 'tool.finished'
  | 'task.completed'
  | 'task.failed'
  | 'task.cancelled'
  | 'task.recoverable'
  | 'task.archived'
  | 'artifact'
  // 过程叙述事件（载荷 {text}）。写入端（网关唤起提示等）早于本类型声明产出
  // 该类型（2026-09-07 共享数据中已存在此类行）；读取端校验集收编它以对齐
  // 读写——否则含此类行的任务会让冷启动恢复抛 malformed 并阻断应用启动。
  | 'progress';

export interface CogSeedTaskEvent {
  schemaVersion: typeof COGSEED_AGENT_BACKEND_SCHEMA_VERSION;
  eventId: string;
  taskId: string;
  sessionId: string;
  sequence: number;
  type: CogSeedTaskEventType;
  createdAt: string;
  /** Traceability refs, filled by the writer from the task record when known.
   *  Absent on events written before 2026-10-13: until then a run could only be
   *  attributed by parsing the `sessionId` string, which is why the 17:07
   *  incident could not be traced from the event stream (N-09). */
  conversationId?: string;
  agentId?: string;
  runId?: string;
  payload: Record<string, unknown>;
}


export interface CogSeedCoordinationRecord {
  schemaVersion: typeof COGSEED_AGENT_BACKEND_SCHEMA_VERSION;
  coordinationId: string;
  ownerId: string;
  parentTaskId: string;
  parentRuntimeSessionId: string;
  workflowRunId?: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  childTaskIds: string[];
  maxChildren: number;
  maxDepth: number;
  createdAt: string;
  updatedAt: string;
}

/** Host-only learning lineage. Pure decoding here avoids backend/store -> Recall
 * initialization cycles. Malformed present metadata remains marked and held. */
export interface TaskLearningMetadata {
  task_learning_deny_refs?: import('../cognition/task-learning-boundary').TaskLearningDenyRef[];
  task_learning_unresolved?: true;
}
export function normalizeTaskLearningDenyRefs(value: unknown): import('../cognition/task-learning-boundary').TaskLearningDenyRef[] {
  if (!Array.isArray(value) || !value.length || value.length > 256) throw new Error('task_scope_source_unverifiable');
  const fields = ['version', 'sourceControlId', 'conversationId', 'ownerRunId', 'submitRequestId', 'rootMessageId'];
  const refs = value.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1
      || Object.keys(raw).some(k => !fields.includes(k))
      || !/^srcctl-[a-f0-9]{24}$/.test(raw.sourceControlId)
      || fields.slice(2).some(k => typeof raw[k] !== 'string' || !/^[A-Za-z0-9_-]+$/.test(raw[k])))
      throw new Error('task_scope_source_unverifiable');
    return { version: 1 as const, sourceControlId: raw.sourceControlId as string,
      conversationId: raw.conversationId as string, ownerRunId: raw.ownerRunId as string,
      submitRequestId: raw.submitRequestId as string, rootMessageId: raw.rootMessageId as string };
  });
  return [...new Map(refs.map(ref => [JSON.stringify(ref), ref])).values()].sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}
export function taskLearningMetadata(value: unknown): TaskLearningMetadata {
  if (!value || typeof value !== 'object') return {};
  const raw = value as Record<string, unknown>;
  let refs: TaskLearningMetadata['task_learning_deny_refs'];
  let unresolved = raw.task_learning_unresolved !== undefined;
  if (raw.task_learning_deny_refs !== undefined) {
    try { refs = normalizeTaskLearningDenyRefs(raw.task_learning_deny_refs); }
    catch { unresolved = true; refs = raw.task_learning_deny_refs as TaskLearningMetadata['task_learning_deny_refs']; }
  }
  return { ...(refs !== undefined ? { task_learning_deny_refs: refs } : {}),
    ...(unresolved ? { task_learning_unresolved: true as const } : {}) };
}
