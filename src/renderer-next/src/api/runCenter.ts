import { z } from 'zod';
import { taskReviewReasons } from '../../../shared/task-review';
import { invokeContract, streamChannel } from './bridge';

const taskSummary = z.object({
  libraryArchive: z.object({ state: z.enum(['archived', 'unconfirmed', 'failed']), revision: z.number().int().nonnegative() }).optional(),
  reviewStatus: z.enum(['waiting_confirmation', 'acknowledged']).optional(),
  reviewVersion: z.number().int().positive().optional(),
  reviewReason: z.enum(taskReviewReasons).optional(),
  reviewReasons: z.array(z.enum(taskReviewReasons)).optional(),
  canAcknowledgeReview: z.boolean().optional(),
  taskId: z.string(),
  status: z.string(),
  title: z.string(),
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
  }).optional(),
  sessionTitle: z.string().optional(),
  executionState: z.string().optional(),
  executionId: z.string().optional(),
  coordinationId: z.string().optional(),
  errorCode: z.string().optional(),
  agentId: z.string().optional(),
  conversationId: z.string().optional(),
  spaceId: z.string().optional(),
  parentTaskId: z.string().optional(),
  groupId: z.string().optional(),
  sessionId: z.string().optional(),
  executionKind: z.string().optional(),
  conversationMode: z.string().optional(),
  participantCount: z.number().optional(),
  resultDeliveryState: z.string().optional(),
  titleKey: z.string().optional(),
}).passthrough();

const boardTask = taskSummary.extend({
  column: z.enum(['pending', 'running', 'attention', 'completed', 'archived']),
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

export type BoardTask = z.output<typeof boardTask>;
export type BoardGroup = z.output<typeof boardGroup>;
export type RunCenterTask = z.output<typeof taskSummary>;
export type RuntimeStatus = z.output<typeof runtimeContract.result>;

export function runCenterTaskTitle(task: RunCenterTask, translate: (key: string, fallback: string) => string) {
  return task.titleKey ? translate(task.titleKey, task.title) : task.title;
}


export async function readRunCenterBoard() {
  return invokeContract(boardContract, {});
}

export function watchRunCenterBoard(onChange: () => void) {
  if (!window.cogseed?.stream) return null;
  return streamChannel<{ type?: string }>('cogseed.dashboard.watch', {}, event => {
    if (event?.type === 'change') onChange();
  });
}

export async function readRunCenterTask(taskId: string) {
  const task = await invokeContract(readContract, { taskId });
  if (task.taskId !== taskId) throw new Error('Run Center task ID mismatch');
  return task;
}

export async function readRunCenterRuntime() {
  return invokeContract(runtimeContract, {});
}

export type RunCenterTaskAction = 'abort' | 'start' | 'retry' | 'resume' | 'recover-result' | 'archive' | 'retry-archive';

export async function actOnRunCenterTask(taskId: string, action: RunCenterTaskAction, archiveRevision?: number) {
  const requestId = action === 'start' || action === 'retry' || action === 'resume'
    ? `req-run-center-${crypto.randomUUID()}`
    : undefined;
  const { task } = await invokeContract(taskActionContract, { taskId, action, ...(requestId ? { requestId } : {}),
    ...(action === 'retry-archive' ? { archiveRevision } : {}) });
  if (task.taskId !== taskId) throw new Error('Run Center task ID mismatch');
  return task;
}

export async function acknowledgeRunCenterReview(taskId: string, reviewVersion: number) {
  const result = await invokeContract({
    channel: taskActionContract.channel,
    result: z.object({ task: taskSummary, reviewOutcome: z.enum(['applied', 'duplicate', 'conflict']) }),
  }, { taskId, reviewVersion, action: 'acknowledge-review', requestId: `req-run-center-${crypto.randomUUID()}` });
  if (result.task.taskId !== taskId) throw new Error('Run Center task ID mismatch');
  if (result.reviewOutcome === 'conflict' || result.task.reviewVersion !== reviewVersion + 1
    || result.task.reviewStatus !== 'acknowledged') return null;
  return result.task;
}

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
});

const collaborationReadContract = {
  channel: 'cogseed.session.read',
  result: z.object({ collaboration: collaboration.nullable() }),
} as const;

const collaborationActionContract = {
  channel: 'cogseed.collaboration.action',
  result: collaboration,
} as const;

export type RunCenterAgentRegistry = z.output<typeof agentRegistryContract.result>;
export type RunCenterCollaboration = z.output<typeof collaboration>;
export type RunCenterCollaborationAction = 'retry-step' | 'skip-step' | 'approve-gate' | 'reject-gate' | 'dismiss-conflict';

export function readRunCenterAgents() {
  return invokeContract(agentRegistryContract, {});
}

export async function readRunCenterCollaboration(taskId: string) {
  const { collaboration: snapshot } = await invokeContract(collaborationReadContract, { taskId });
  if (snapshot?.task && snapshot.task.taskId !== taskId) throw new Error('Run Center collaboration task ID mismatch');
  return snapshot;
}

export async function actOnRunCenterCollaboration(taskId: string, action: RunCenterCollaborationAction, targetId: string) {
  const snapshot = await invokeContract(collaborationActionContract, { taskId, action, targetId });
  if (snapshot.task?.taskId !== taskId) throw new Error('Run Center collaboration task ID mismatch');
  return snapshot;
}

export function createRunCenterTask(mode: 'save' | 'start', requestId: string, task: string, agentId?: string) {
  return invokeContract({ channel: mode === 'save' ? 'cogseed.task.create' : 'cogseed.task.start', result: taskSummary }, {
    requestId, task, ...(agentId ? { agentId } : {}),
  });
}

// Keep the dispatch envelope, execution tokens and model context out of view state.
const wakeRow = z.object({
  id: z.string().min(1), conversation_id: z.string().min(1), task_id: z.string().optional(),
  agent_id: z.string().min(1), agent_name: z.string().optional(), source: z.string().min(1),
  objective: z.string(), created_at: z.string().min(1), updated_at: z.string().min(1),
  status: z.enum(['pending', 'approved', 'executed', 'rejected', 'expired']),
});
export type WakeRow = z.output<typeof wakeRow>;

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
  const receipt = result.request;
  if (receipt.id !== row.id || receipt.conversation_id !== row.conversation_id || receipt.agent_id !== row.agent_id
    || receipt.task_id !== row.task_id || result.dispatched !== (decision === 'approve')
    || receipt.status !== (decision === 'approve' ? 'executed' : 'rejected')) {
    throw new Error('Unexpected wake decision receipt');
  }
}
