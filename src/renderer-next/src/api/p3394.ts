import { z } from 'zod';
import { invokeContract } from './bridge';

const executionRecord = z.object({
  executionId: z.string(),
  kind: z.string(),
  sessionId: z.string(),
  conversationId: z.string().optional(),
  agentId: z.string().optional(),
  status: z.string(),
  boundary: z.string(),
  startedAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().optional(),
});

const listContract = {
  channel: 'p3394.execution.list',
  result: z.object({ ok: z.literal(true), executions: z.array(executionRecord) }),
} as const;

const readContract = {
  channel: 'p3394.execution.read',
  result: z.object({ ok: z.literal(true), execution: executionRecord }),
} as const;

export type ExecutionRecord = z.output<typeof executionRecord>;

export async function listP3394Executions() {
  return invokeContract(listContract, {});
}

export async function readP3394Execution(executionId: string) {
  return invokeContract(readContract, { executionId });
}

const protocolEvent = z.object({
  conversation_id: z.string(),
  message_id: z.string(),
  agent_id: z.string(),
  turn_id: z.string().optional(),
  index: z.number().int().nonnegative(),
  data: z.object({
    phase: z.literal('normalized').optional(),
    ok: z.boolean().optional(),
    error: z.enum(['unknown_capability', 'speech_act_denied', 'semantic_block_violation', 'replay_detected', 'context_scope_violation']).optional(),
  }),
});
const protocolContract = {
  channel: 'p3394.listProtocolEvents',
  result: z.object({ protocol_events: z.array(protocolEvent) }),
} as const;
const taskDelegationContract = {
  channel: 'cogseed.task.evidence',
  result: z.object({
    taskId: z.string(),
    delegation: z.object({
      peerId: z.string(),
      protocolTaskId: z.string(),
      state: z.enum(['pending', 'delivered', 'failed', 'cancelled', 'awaiting_reconciliation']),
      transportStatus: z.enum(['submitted', 'sent', 'completed', 'failed', 'isolated', 'uncertain', 'cancelled']).optional(),
    }).optional(),
  }),
} as const;

export type ProtocolEvent = z.output<typeof protocolEvent>;
export type TaskDelegation = z.output<typeof taskDelegationContract.result>['delegation'];

export async function listP3394ProtocolEvents(cid: string, spaceId?: string) {
  const { protocol_events } = await invokeContract(protocolContract, { cid, spaceId, view: 'summary' });
  if (protocol_events.some(event => event.conversation_id !== cid)) throw new Error('Protocol conversation ID mismatch');
  return protocol_events;
}

export async function readTaskDelegation(taskId: string) {
  const result = await invokeContract(taskDelegationContract, { taskId });
  if (result.taskId !== taskId) throw new Error('Delegation task ID mismatch');
  return result.delegation;
}
