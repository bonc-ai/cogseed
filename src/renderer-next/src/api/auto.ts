import { z } from 'zod';
import { invokeContract, streamChannel } from './bridge';
import type { TaskTemplateRef } from './taskTemplates';

const schedule = z.discriminatedUnion('type', [
  z.object({ type: z.literal('one_time'), at: z.string() }).passthrough(),
  z.object({ type: z.literal('daily'), hour: z.number(), minute: z.number() }).passthrough(),
  z.object({ type: z.literal('weekly'), weekday: z.number(), hour: z.number(), minute: z.number() }).passthrough(),
  z.object({ type: z.literal('monthly'), day: z.number(), hour: z.number(), minute: z.number() }).passthrough(),
]);
export type AutoTaskSchedule = z.output<typeof schedule>;

const routineStatus = z.object({
  schemaVersion: z.number().optional(), routineId: z.string().optional(), runKey: z.string().optional(),
  trigger: z.object({ kind: z.string(), plannedAtUtc: z.string().optional(), requestId: z.string().optional() }).passthrough().optional(),
  phase: z.string(), recordedAt: z.string().optional(), generation: z.number().optional(),
  plannedAtUtc: z.string().optional(), source: z.string().optional(),
  executionStatus: z.string().optional(), executionStartedAt: z.string().optional(), rootTaskId: z.string().optional(), conversationId: z.string().optional(),
  lastKnownPhase: z.string().optional(), reason: z.string().optional(),
}).passthrough();

const autoTask = z.object({
  id: z.string(), enabled: z.boolean(), title: z.string().optional(), content: z.string().optional(),
  schedule, recipient: z.object({ kind: z.string(), id: z.string().optional() }).passthrough().optional(), project_id: z.string().optional(), device_id: z.string().optional(), device_name: z.string().optional(),
  created_at: z.string().optional(), updated_at: z.string().optional(),
  last_run_at: z.string().optional(), last_manual_run_at: z.string().optional(),
  last_skip: z.object({ at: z.string(), reason: z.string(), items: z.array(z.unknown()).optional() }).passthrough().optional(),
  personal_bot: z.object({
    agentId: z.string().optional(), timezone: z.string().optional(), missed_run_policy: z.string().optional(),
    background_confirmed: z.boolean().optional(), space_id: z.string().optional(),
    control: z.object({ generation: z.number(), configFingerprint: z.string().optional(), enabledBoundaryUtc: z.string().optional(), handledThroughUtc: z.string().optional() }).passthrough().optional(),
  }).passthrough().optional(),
  routineStatus: routineStatus.optional(),
}).passthrough();

const listContract = {
  channel: 'autoTasks.list',
  result: z.object({ tasks: z.array(autoTask) }).passthrough(),
} as const;

const deviceContract = {
  channel: 'autoTasks.currentDevice',
  result: z.object({ device: z.object({ id: z.string(), name: z.string() }).passthrough() }).passthrough(),
} as const;

const runsContract = {
  channel: 'personal_bot.routine_runs',
  result: z.object({
    routineId: z.string(), runs: z.array(routineStatus), issues: z.array(z.unknown()).optional(),
  }).passthrough(),
} as const;

const eventSchema = z.object({
  user_id: z.string().optional(), type: z.string(), task_id: z.string().optional(), cid: z.string().optional(),
  reason: z.string().optional(), error_code: z.string().optional(),
}).passthrough();

export type AutoTask = z.output<typeof autoTask>;
export type AutoRoutineStatus = z.output<typeof routineStatus>;
export type AutoDevice = z.output<typeof deviceContract.result>['device'];
export type AutoLiveEvent = z.output<typeof eventSchema>;

export async function listAutoTasks() {
  return (await invokeContract(listContract, {})).tasks;
}

export const missedRunPolicy = z.enum(['skip', 'run_once', 'ask']);
export type RoutinePolicy = { background: boolean; missed: z.output<typeof missedRunPolicy> };

export async function createAutoRoutine(draft: {
  policy: RoutinePolicy;
  title: string; content: string; hour: number; minute: number;
  assistant: { agent_id: string; name: string };
}) {
  const { assistant, title, content, hour, minute } = draft;
  const result = await invokeContract({
    channel: 'autoTasks.create', result: z.object({ task: autoTask }).passthrough(),
  }, {
    title, content, enabled: false, schedule: { type: 'daily', hour, minute },
    recipient: { kind: 'agent', id: assistant.agent_id, name: assistant.name },
    personal_bot: {
      agentId: assistant.agent_id, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      missed_run_policy: draft.policy.missed, background_confirmed: draft.policy.background,
    },
  });
  return result.task;
}

export type AutoTaskMessagePart =
  | { type: 'text'; text: string }
  | { type: 'use'; kind: 'skill'; id: string; name: string };

export async function createAutoTaskFromTemplate(draft: {
  title: string;
  content: string;
  schedule: AutoTaskSchedule;
  recipient: { kind: 'commander' } | { kind: 'agent'; id: string; name: string };
  templateOrigin: { template_id: string; version: string; request_id: string };
  requirements: { agent?: TaskTemplateRef; skills: TaskTemplateRef[] };
  /** Ordered message content derived from the template's inline skill tags. */
  messageParts?: AutoTaskMessagePart[];
}) {
  const result = await invokeContract({
    channel: 'autoTasks.create',
    result: z.object({ task: autoTask }).passthrough(),
  }, {
    title: draft.title,
    content: draft.content,
    enabled: false,
    schedule: draft.schedule,
    recipient: draft.recipient,
    template_origin: draft.templateOrigin,
    requirements: draft.requirements,
    ...(draft.messageParts ? { message_parts: draft.messageParts } : {}),
  });
  return result.task;
}

export async function readAutoDevice() {
  return (await invokeContract(deviceContract, {})).device;
}

export async function readAutoRoutineRuns(routineId: string, limit = 50) {
  return invokeContract(runsContract, { routineId, limit });
}

export function subscribeAutoEvents(onEvent: (event: AutoLiveEvent) => void, onError?: () => void) {
  if (!window.cogseed?.stream) return null;
  return streamChannel('autoTasks.events', {}, event => {
    const row = event as { type?: string; event?: unknown };
    if (row.type !== 'event' || !row.event || typeof row.event !== 'object') return;
    const parsed = eventSchema.safeParse(row.event);
    if (parsed.success) onEvent(parsed.data);
    else onError?.();
  });
}

const enableContract = {
  channel: 'autoTasks.setEnabled',
  acceptFailure: true,
  result: z.union([
    z.object({ task: autoTask }).passthrough(),
    z.object({ ok: z.literal(false), error: z.string(), items: z.array(z.unknown()).optional() }).passthrough(),
  ]),
} as const;

export async function setAutoTaskEnabled(task: AutoTask, enabled: boolean, policy?: RoutinePolicy) {
  if (policy && (!enabled || !policy.background || !task.personal_bot)) throw new Error('invalid routine confirmation');
  return invokeContract(enableContract, {
    taskId: task.id, enabled,
    ...(policy && task.personal_bot ? { consent: {
      ...policy, agentId: task.personal_bot.agentId, generation: task.personal_bot.control?.generation,
    } } : {}),
    expected: { enabled: task.enabled, updatedAt: task.updated_at, deviceId: task.device_id },
  });
}

const replayIdentity = z.object({
  plannedAtUtc: z.string().datetime(),
  generation: z.number().int().positive(),
  runKey: z.string().min(1),
});
const replayCandidateContract = {
  channel: 'personal_bot.replay_candidate',
  result: z.union([replayIdentity, z.object({ plannedAtUtc: z.null() })]),
} as const;
const runResult = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), cid: z.string().optional() }),
  z.object({ ok: z.literal(false), error: z.string(), items: z.array(z.unknown()).optional() }),
]);
const manualRunContract = { channel: 'autoTasks.runNow', result: runResult, acceptFailure: true } as const;
const replayRunContract = { channel: 'personal_bot.replay_routine', result: runResult, acceptFailure: true } as const;
const reconcileContract = {
  channel: 'personal_bot.reconcile_routine',
  result: z.object({ checked: z.number(), awaiting: z.number(), resolved: z.number() }),
} as const;

export type RoutineReplayIdentity = z.output<typeof replayIdentity>;

export function runAutoRoutine(routineId: string, requestId: string) {
  return invokeContract(manualRunContract, { taskId: routineId, requestId });
}

export function readRoutineReplayCandidate(routineId: string) {
  return invokeContract(replayCandidateContract, { routineId });
}

export function replayAutoRoutine(routineId: string, identity: RoutineReplayIdentity) {
  return invokeContract(replayRunContract, { routineId, ...identity });
}

export function reconcileRoutine(routineId: string) {
  return invokeContract(reconcileContract, { routineId });
}
