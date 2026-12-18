import { z } from 'zod';
import { invokeContract } from './bridge';

const steerStatus = z.enum(['accepted', 'consumed', 'unconsumed']);

const steerRecord = z.object({
  requestId: z.string(),
  messageId: z.string(),
  runId: z.string(),
  status: steerStatus,
  acceptedAt: z.string(),
  consumedAt: z.string().optional(),
}).passthrough();

const steerReceipt = steerRecord.extend({
  taskId: z.string(),
}).passthrough();

const steerStatusReport = z.object({
  taskId: z.string(),
  active: z.boolean(),
  steers: z.array(steerRecord),
}).passthrough();

export type RuntimeSteerStatus = z.output<typeof steerStatus>;
export type RuntimeSteerRecord = z.output<typeof steerRecord>;
export type RuntimeSteerReceipt = z.output<typeof steerReceipt>;
export type RuntimeSteerStatusReport = z.output<typeof steerStatusReport>;

export async function submitRuntimeSteer(taskId: string, content: string, requestId: string): Promise<RuntimeSteerReceipt> {
  return invokeContract({
    channel: 'cogseed.task.steer',
    result: steerReceipt,
  }, { taskId, content, requestId });
}

export async function readRuntimeSteerStatus(
  taskId: string,
  requestIds?: readonly string[],
): Promise<RuntimeSteerStatusReport> {
  return invokeContract({
    channel: 'cogseed.task.steer.status',
    result: steerStatusReport,
  }, { taskId, ...(requestIds?.length ? { requestIds: [...requestIds] } : {}) });
}
