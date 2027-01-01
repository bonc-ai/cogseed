import { z } from 'zod';
import { taskBrowserSchema } from '../../../shared/personal-bot-thread-contract';
import { taskReviewReasons } from '../../../shared/task-review';
import { reportRunCenterIssue } from './runCenterLog';
import { invokeContract, streamChannel } from './bridge';

const progressSnapshot = z.object({
  eventId: z.string(),
  taskId: z.string(),
  createdAt: z.string(),
  labelKey: z.string(),
  toolName: z.string().optional(),
}).passthrough();

const taskSummary = z.object({
  browser: taskBrowserSchema.optional(),
  libraryArchive: z.object({ state: z.enum(['archived', 'unconfirmed', 'failed']), revision: z.number().int().nonnegative() }).optional(),
  reviewStatus: z.enum(['waiting_confirmation', 'acknowledged']).optional(),
  reviewVersion: z.number().int().positive().optional(),
  reviewReason: z.enum(taskReviewReasons).optional(),
  reviewReasons: z.array(z.enum(taskReviewReasons)).optional(),
  canAcknowledgeReview: z.boolean().optional(),
  taskId: z.string(),
  status: z.string(),
  title: z.string(),
  displayTitle: z.string().optional(),
  titleKey: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  executionStartedAt: z.string().optional(),
  isSubTurn: z.boolean().optional(),
  deliverableCount: z.number().int().nonnegative().optional(),
  updatedAt: z.string(),
  createdAt: z.string().optional(),
  sourceKind: z.string(),
  runtimeKind: z.string().optional(),
  actions: z.object({
    abort: z.boolean().optional(),
    start: z.boolean().optional(),
    retry: z.boolean().optional(),
    resume: z.boolean().optional(),
    recoverResult: z.boolean().optional(),
    archive: z.boolean().optional(),
    archiveBatch: z.boolean().optional(),
    purge: z.boolean().optional(),
  }).optional(),
  sessionTitle: z.string().optional(),
  executionState: z.string().optional(),
  executionId: z.string().optional(),
  coordinationId: z.string().optional(),
  errorCode: z.string().optional(),
  agentId: z.string().optional(),
  conversationId: z.string().optional(),
  spaceId: z.string().optional(),
  worktreeName: z.string().optional(),
  parentTaskId: z.string().optional(),
  groupId: z.string().optional(),
  sessionId: z.string().optional(),
  executionKind: z.string().optional(),
  conversationMode: z.string().optional(),
  participantCount: z.number().optional(),
  resultDeliveryState: z.string().optional(),
}).passthrough();

const boardTask = taskSummary.extend({
  column: z.enum(['pending', 'running', 'attention', 'completed', 'archived']),
  childCount: z.number().int().nonnegative().optional(),
  lastProgress: progressSnapshot.optional(),
});

const boardGroup = z.object({
  groupId: z.string(),
  parentTaskId: z.string(),
  coordinationId: z.string().optional(),
}).passthrough();

const boardContract = {
  channel: 'cogseed.task.list',
  result: z.object({
    tasks: z.array(boardTask),
    groups: z.array(boardGroup).optional(),
    counts: z.record(z.number()).optional(),
    updatedAt: z.string().optional(),
  }).passthrough(),
} as const;

const readContract = {
  channel: 'cogseed.task.read',
  result: taskSummary,
} as const;

const runtimeContract = {
  channel: 'cogseed.runtime.status',
  result: z.object({
    backend: z.string(),
    activeTaskCount: z.number(),
    activeTaskIds: z.array(z.string()),
  }).passthrough(),
} as const;

const taskActionContract = {
  channel: 'cogseed.task.action',
  result: z.object({ task: taskSummary }),
} as const;

const batchArchiveContract = {
  channel: 'cogseed.task.action',
  result: z.object({
    archivedCount: z.number().int().nonnegative(),
    skippedCount: z.number().int().nonnegative(),
    archivedIds: z.array(z.string()),
    failedIds: z.array(z.string()).default([]),
  }),
} as const;

const purgeArchivedContract = {
  channel: 'cogseed.task.archived.purge',
  result: z.object({
    purgedTaskIds: z.array(z.string()),
    retainedTaskIds: z.array(z.string()),
    failedTaskIds: z.array(z.string()),
  }).passthrough(),
} as const;

const timelineEvent = z.object({
  eventId: z.string(),
  taskId: z.string(),
  sequence: z.number(),
  type: z.string(),
  createdAt: z.string(),
  summary: z.string(),
  summaryKey: z.string(),
  toolName: z.string().optional(),
  isError: z.boolean().optional(),
  errorCode: z.string().optional(),
  failureReason: z.string().optional(),
}).passthrough();

const collaboration = z.object({
  sessionId: z.string(),
  task: taskSummary.nullable(),
  session: z.object({ participantCount: z.number() }),
  actors: z.array(z.object({ actorId: z.string(), displayName: z.string().optional(), role: z.string(), status: z.string() })),
  workflow: z.object({
    steps: z.array(z.object({
      stepId: z.string(), title: z.string(), titleKey: z.string().optional(), status: z.string(),
      attemptCount: z.number(), dependsOn: z.array(z.string()), actionable: z.boolean(),
    })),
  }),
  reviews: z.array(z.object({
    gateId: z.string(), name: z.string(), status: z.string(), reviewDecision: z.string().optional(),
  })),
  conflicts: z.array(z.object({
    conflictId: z.string(), type: z.string(), status: z.string(), affectedStepIds: z.array(z.string()),
  })),
  activity: z.array(z.object({ eventId: z.string(), type: z.string(), actorId: z.string().optional(), createdAt: z.string() })),
  timeline: z.array(timelineEvent).optional(),
  lastProgress: progressSnapshot.optional(),
  recoveryAdvice: z.object({
    kind: z.string(),
    reasonKey: z.string(),
    taskId: z.string().optional(),
  }).optional(),
}).passthrough();

const evidenceContract = {
  channel: 'cogseed.task.evidence',
  result: z.object({
    taskId: z.string(),
    pages: z.array(z.object({ url: z.string(), at: z.string() })).default([]),
    snapshots: z.array(z.object({
      at: z.string(),
      kind: z.enum(['screenshot', 'snapshot']),
      path: z.string().optional(),
      exists: z.boolean().optional(),
    })).default([]),
    publishes: z.array(z.object({
      path: z.string(),
      status: z.string(),
      reason: z.string().optional(),
      snapshotVersion: z.string().optional(),
    })).default([]),
    delegation: z.object({
      peerId: z.string(),
      state: z.string(),
      protocolTaskId: z.string(),
      transportStatus: z.string().optional(),
    }).optional(),
    assets: z.array(z.object({
      assetId: z.string(),
      assetVersion: z.string(),
      channel: z.string().optional(),
    })).default([]),
    unavailable: z.string().optional(),
  }).passthrough(),
} as const;

const worktreeItem = z.object({
  path: z.string(),
  name: z.string(),
  branch: z.string(),
  head: z.string(),
  dirty: z.boolean().nullable(),
  verifiable: z.boolean(),
});

const worktreeListContract = {
  channel: 'cogseed.worktree.list',
  result: z.object({
    repository: z.object({ path: z.string(), branch: z.string() }),
    worktrees: z.array(worktreeItem),
  }).passthrough(),
} as const;

const diagnosticsContract = {
  channel: 'cogseed.dashboard.diagnostics',
  result: z.object({
    generatedAt: z.string(),
    taskCount: z.number(),
    sessionCount: z.number(),
    activeTaskCount: z.number(),
    attentionTaskCount: z.number(),
    sourceCounts: z.record(z.number()),
    statusCounts: z.record(z.number().optional()),
    errorCodes: z.array(z.object({ code: z.string(), count: z.number() })),
    runtime: z.object({ activeTaskCount: z.number(), stateMatchesProjection: z.boolean() }),
  }).passthrough(),
} as const;

const taskArtifact = z.object({
  id: z.string(),
  cid: z.string(),
  name: z.string(),
  kind: z.enum(['file', 'web']),
  previewable: z.boolean(),
  executor: z.string().optional(),
});

const taskArtifactsContract = {
  channel: 'personal_bot.artifacts_list',
  result: z.object({ artifacts: z.array(taskArtifact) }),
} as const;

const statistics = z.object({ active: z.number(), completed: z.number(), failed: z.number() });

const executor = z.object({
  displayName: z.string(),
  sourceKind: z.string(),
  runtimeKind: z.string(),
  installed: z.boolean(),
  dispatchable: z.boolean(),
  health: z.string(),
  lastActiveAt: z.string().optional(),
});

const agentRegistryContract = {
  channel: 'cogseed.agent.list',
  result: z.object({
    agents: z.array(executor.extend({
      agentId: z.string(), definitionSource: z.string().optional(), currentTaskId: z.string().optional(), stats: statistics,
    })),
    runtimes: z.array(executor.extend({
      runtimeId: z.string(), gatewayRunning: z.boolean().optional(), gatewayControllable: z.boolean().optional(),
    })),
    channels: z.array(z.object({
      channelId: z.string(), displayName: z.string(), platform: z.string(), health: z.string(), lastActiveAt: z.string().optional(),
    })),
  }),
} as const;

const wakeRow = z.object({
  id: z.string().min(1), conversation_id: z.string().min(1), task_id: z.string().optional(),
  agent_id: z.string().min(1), agent_name: z.string().optional(), source: z.string().min(1),
  objective: z.string(), created_at: z.string().min(1), updated_at: z.string().min(1),
  status: z.enum(['pending', 'approved', 'executed', 'rejected', 'expired']),
});

export type TaskBrowser = z.output<typeof taskBrowserSchema>;
export type BrowserAction = 'browser-take' | 'browser-return' | 'browser-view' | 'browser-reopen';
export type TaskProgressSnapshot = z.output<typeof progressSnapshot>;
export type TimelineEvent = z.output<typeof timelineEvent>;
export type BoardTask = z.output<typeof boardTask>;
export type BoardGroup = z.output<typeof boardGroup>;
export type RunCenterTask = z.output<typeof taskSummary>;
export type RuntimeStatus = z.output<typeof runtimeContract.result>;
export type BatchArchiveResult = z.output<typeof batchArchiveContract.result>;
export type TaskEvidence = z.output<typeof evidenceContract.result>;
export type TaskArtifactItem = z.output<typeof taskArtifact>;
export type ManagedWorktree = z.output<typeof worktreeItem>;
export type WorktreeProjection = z.output<typeof worktreeListContract.result>;
export type RunCenterDiagnostics = z.output<typeof diagnosticsContract.result>;
export type RunCenterAgentRegistry = z.output<typeof agentRegistryContract.result>;
export type RunCenterCollaboration = z.output<typeof collaboration>;
export type WakeRow = z.output<typeof wakeRow>;
export type RunCenterTaskAction = 'abort' | 'start' | 'retry' | 'resume' | 'recover-result' | 'archive' | 'retry-archive';
export type RunCenterCollaborationAction = 'retry-step' | 'skip-step' | 'approve-gate' | 'reject-gate' | 'dismiss-conflict';

const GENERIC_PLACEHOLDER_TITLES = new Set([
  'Conversation task',
  'Agent conversation',
  'Group Chat run',
  'CogSeed task',
  'Local CLI task',
  'Commander turn',
  'Agent turn',
  'Worker turn',
]);

export function runCenterTaskTitle(task: RunCenterTask, translate: (key: string, fallback: string) => string) {
  const display = task.displayTitle?.trim();
  if (display && !GENERIC_PLACEHOLDER_TITLES.has(display)) return display;
  return task.titleKey ? translate(task.titleKey, task.title) : task.title;
}

export function runCenterTaskKindLabel(task: RunCenterTask, translate: (key: string, fallback: string) => string) {
  return task.titleKey ? translate(task.titleKey, task.title) : task.title;
}

export async function controlTaskBrowser(taskId: string, browserVersion: string, action: BrowserAction) {
  await invokeContract(taskActionContract, { taskId, browserVersion, action });
}

export function readRunCenterBoard() {
  return invokeContract(boardContract, {});
}

type BoardChange = { taskId?: string; sessionId?: string; eventType?: string; browserChanged?: boolean };

/** Only skip auxiliary drawer reads for a known, unrelated invalidation.
 * The board itself always refreshes. A reconnect has no change identity. */
export function affectsRunCenterDetail(selected?: BoardTask, changed?: BoardTask, change?: BoardChange): boolean {
  if (!selected || !changed || !selected.sessionId || !change?.sessionId
    || change.taskId !== changed.taskId || change.sessionId !== changed.sessionId) return true;
  return selected.taskId === changed.taskId || selected.sessionId === changed.sessionId
    || selected.conversationId === changed.conversationId
    || selected.parentTaskId === changed.taskId || changed.parentTaskId === selected.taskId
    || Boolean(selected.groupId && selected.groupId === changed.groupId)
    || Boolean(selected.coordinationId && selected.coordinationId === changed.coordinationId);
}

/** The dashboard stream carries invalidations, not a replay cursor. On
 * reconnect ask for a fresh snapshot to cover events missed in the gap. */
export function watchRunCenterBoard(onChange: (change?: BoardChange) => void, isCurrent: () => boolean) {
  if (!window.cogseed?.stream) return null;
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 500;
  let active: ReturnType<typeof streamChannel> | undefined;
  const live = () => !stopped && isCurrent();
  function reconnect(cause?: unknown) {
    if (!live()) return;
    if (delay === 500) reportRunCenterIssue('watch', cause);
    active = undefined;
    retry = setTimeout(() => connect(true), delay);
    delay = Math.min(delay * 2, 15_000);
  }
  function connect(resuming: boolean) {
    if (!live()) return;
    try {
      const handle = streamChannel<{ type?: string; change?: BoardChange }>('cogseed.dashboard.watch', {}, event => {
        if (!live() || active !== handle || event?.type !== 'change') return;
        delay = 500;
        onChange(event.change);
      });
      active = handle;
      void handle.promise.then(reconnect, reconnect);
    } catch (cause) {
      reconnect(cause);
      return;
    }
    if (resuming) onChange();
  }
  connect(false);
  return {
    cancel() {
      if (stopped) return;
      stopped = true;
      clearTimeout(retry);
      active?.cancel();
    },
  };
}

export function readRunCenterTask(taskId: string) {
  return invokeContract(readContract, { taskId });
}

export function readRunCenterRuntime() {
  return invokeContract(runtimeContract, {});
}

export async function actOnRunCenterTask(taskId: string, action: RunCenterTaskAction, archiveRevision?: number) {
  const requestId = action === 'start' || action === 'retry' || action === 'resume'
    ? `req-run-center-${crypto.randomUUID()}`
    : undefined;
  const { task } = await invokeContract(taskActionContract, {
    taskId,
    action,
    ...(requestId ? { requestId } : {}),
    ...(action === 'retry-archive' ? { archiveRevision } : {}),
  });
  return task;
}

export function archiveRunCenterTasksBatch(taskIds: string[]) {
  return invokeContract(batchArchiveContract, { action: 'archive-batch', taskIds });
}

export function purgeArchivedRunCenterTasks(taskIds: string[]) {
  return invokeContract(purgeArchivedContract, { taskIds });
}

export async function acknowledgeRunCenterReview(taskId: string, reviewVersion: number) {
  const result = await invokeContract({
    channel: taskActionContract.channel,
    result: z.object({ task: taskSummary, reviewOutcome: z.enum(['applied', 'duplicate', 'conflict']) }),
  }, { taskId, reviewVersion, action: 'acknowledge-review', requestId: `req-run-center-${crypto.randomUUID()}` });
  if (result.reviewOutcome === 'conflict' || result.task.reviewStatus !== 'acknowledged') return null;
  return result.task;
}

export function readRunCenterAgents() {
  return invokeContract(agentRegistryContract, {});
}

export async function readRunCenterCollaboration(taskId: string) {
  const { collaboration: snapshot } = await invokeContract({
    channel: 'cogseed.session.read',
    result: z.object({ collaboration: collaboration.nullable() }),
  }, { taskId });
  return snapshot;
}

export function actOnRunCenterCollaboration(taskId: string, action: RunCenterCollaborationAction, targetId: string) {
  return invokeContract({
    channel: 'cogseed.collaboration.action',
    result: collaboration,
  }, { taskId, action, targetId });
}

export function readTaskEvidence(taskId: string) {
  return invokeContract(evidenceContract, { taskId });
}

export async function readTaskArtifacts(assistantId: string, taskId: string, spaceId?: string | null) {
  const result = await invokeContract(taskArtifactsContract, {
    assistantId,
    ...(spaceId === undefined ? {} : { spaceId }),
    taskId,
  });
  return result.artifacts;
}

export function createRunCenterTask(
  mode: 'save' | 'start',
  requestId: string,
  task: string,
  options?: string | { agentId?: string; spaceId?: string; worktreeName?: string },
) {
  const resolved = typeof options === 'string' ? { agentId: options } : (options ?? {});
  return invokeContract({ channel: mode === 'save' ? 'cogseed.task.create' : 'cogseed.task.start', result: taskSummary }, {
    requestId,
    task,
    ...(resolved.agentId ? { agentId: resolved.agentId } : {}),
    ...(resolved.spaceId ? { spaceId: resolved.spaceId } : {}),
    ...(resolved.worktreeName ? { worktreeName: resolved.worktreeName } : {}),
  });
}

export function reassignRunCenterTask(taskId: string, agentId: string) {
  return invokeContract({ channel: 'cogseed.task.reassign', result: taskSummary }, {
    taskId,
    agentId,
    requestId: `req-reassign-${crypto.randomUUID()}`,
  });
}

export function listRunCenterWorktrees() {
  return invokeContract(worktreeListContract, {});
}

export function createRunCenterWorktree(branch: string, baseRef?: string) {
  return invokeContract({
    channel: 'cogseed.worktree.create',
    result: worktreeItem,
  }, { branch, ...(baseRef ? { baseRef } : {}) });
}

export function removeRunCenterWorktree(worktreePath: string, expectedBranch: string) {
  return invokeContract({
    channel: 'cogseed.worktree.remove',
    result: z.object({ removed: z.boolean() }).passthrough(),
  }, { path: worktreePath, expectedBranch });
}

export function recoverRunCenterTasks() {
  return invokeContract({
    channel: 'cogseed.runtime.recover',
    result: z.object({ recoveredTaskIds: z.array(z.string()).optional() }).passthrough(),
  }, {});
}

export function restartRunCenterRuntime() {
  return invokeContract({
    channel: 'cogseed.runtime.restart',
    result: z.unknown(),
  }, {});
}

export function readRunCenterDiagnostics() {
  return invokeContract(diagnosticsContract, {});
}

export async function pendingWakes() {
  const { requests } = await invokeContract({
    channel: 'p3394.listWakeRequests', result: z.object({ ok: z.literal(true), requests: z.array(wakeRow) }),
  }, {});
  return requests.filter(item => item.status === 'pending');
}

export async function decideWake(row: WakeRow, decision: 'approve' | 'reject') {
  const result = await invokeContract({
    channel: 'p3394.decideWakeRequest',
    result: z.object({ ok: z.literal(true), request: wakeRow, dispatched: z.boolean() }),
  }, { cid: row.conversation_id, requestId: row.id, decision });
  const expected = decision === 'approve' ? 'executed' : 'rejected';
  if (result.request.status !== expected) throw new Error('Unexpected wake decision receipt');
}
