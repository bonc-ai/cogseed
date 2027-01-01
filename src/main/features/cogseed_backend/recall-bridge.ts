import { isDeepStrictEqual } from 'node:util';
import * as cogseedExecutionRecords from './cogseed-execution-store';
import { countCogSeedTaskEvents } from './event-store';
import { assertCogSeedRequestId, assertCogSeedTaskId, assertCogSeedUserId, cogseedExecutionRecordFile, cogseedTaskFile } from './paths';
import { fileEditLock } from '../../util/locks';
import { readCogSeedTask } from './task-store';

export interface CogSeedRecallRunFact {
  executionId: string;
  taskId: string;
  sessionId: string;
  runtimeSessionId: string;
  status: 'completed' | 'failed' | 'cancelled';
}

function cogseedExecutionId(taskId: string): string {
  return `cogseed-exec-${taskId.slice('cogseed-task-'.length)}`;
}

function terminalStatus(status: unknown): CogSeedRecallRunFact['status'] | null {
  if (status === 'completed' || status === 'failed' || status === 'cancelled') return status;
  return null;
}

async function readExecution(userId: string, executionId: string) {
  try {
    return await cogseedExecutionRecords.read(userId, executionId);
  } catch (error) {
    if (error instanceof Error && error.message === 'CogSeed execution record not found') return null;
    throw error;
  }
}

export async function recordCogSeedTaskRunForRecall(userId: string, taskId: string): Promise<CogSeedRecallRunFact> {
  assertCogSeedUserId(userId);
  assertCogSeedTaskId(taskId);
  const task = await readCogSeedTask(userId, taskId);
  if (!task) throw new Error('CogSeed task not found');
  const taskStatus = terminalStatus(task.status);
  if (!taskStatus) throw new Error('CogSeed task is not terminal for Recall recording');
  const executionId = task.executionId || cogseedExecutionId(task.taskId);

  // Close-session can be called by several adapters during shutdown. The
  // execution record is the idempotency boundary, so serialize the read,
  // fact snapshot and four history writes as one local operation.
  return fileEditLock(cogseedExecutionRecordFile(userId, executionId) + '.recall-lock').runExclusive(async () => {
    const existing = await readExecution(userId, executionId);
    const { sessionId, runtimeSessionId } = task;
    const identity = { executionId, taskId, sessionId, runtimeSessionId };
    if (existing) {
      if (existing.taskId !== taskId || existing.sessionId !== sessionId || existing.runtimeSessionId !== runtimeSessionId) {
        throw new Error('Recall execution identity conflict');
      }
      const recorded = terminalStatus(existing.status);
      if (recorded) return { ...identity, status: recorded };
    }

    // Freeze the attempt and metrics together. A retry on this task can
    // change both before we finish writing the execution history.
    const record = existing ?? await fileEditLock(cogseedTaskFile(userId, taskId)).runExclusive(async () => {
      const current = await readCogSeedTask(userId, taskId);
      if (!current || current.sessionId !== sessionId || current.runtimeSessionId !== runtimeSessionId
        || current.executionId !== task.executionId) throw new Error('Recall execution identity conflict');
      const status = terminalStatus(current.status);
      if (!status) throw new Error('CogSeed task is not terminal for Recall recording');
      return cogseedExecutionRecords.create(userId, {
        ...identity,
        ownerId: userId,
        kind: 'cogseed-agent',
        status: 'queued',
        boundary: 'real',
        permissionMode: 'cogseed-runtime',
        recallSnapshot: { status, requestId: current.requestId },
        ...await countCogSeedTaskEvents(userId, taskId),
      });
    });
    const { eventCount, toolStartedCount, toolFinishedCount, modelDeltaCount } = record;
    const snapshot = { eventCount, toolStartedCount, toolFinishedCount, modelDeltaCount };
    const facts = Object.values(snapshot).every(value => value !== undefined)
      ? snapshot : await countCogSeedTaskEvents(userId, taskId);

    // A crash may leave any prefix, including all four events before the
    // final record update. Validate that prefix before writing its suffix.
    const history = await cogseedExecutionRecords.readEvents(userId, executionId);
    // A pre-snapshot record may already contain the original attempt in
    // cogseed.task. All other fields still have to match the exact prefix.
    const legacy = !record.recallSnapshot && history[2]?.type === 'cogseed.task' ? history[2].payload : null;
    const status = record.recallSnapshot?.status ?? (legacy ? terminalStatus(legacy.status) : taskStatus);
    const requestId = record.recallSnapshot?.requestId ?? (legacy ? legacy.requestId : task.requestId);
    if (!status || typeof requestId !== 'string') throw new Error('Recall execution history conflict');
    assertCogSeedRequestId(requestId);
    const expected = [
      { type: 'queued', payload: { sessionId } },
      { type: 'started', payload: { sessionId } },
      { type: 'cogseed.task', payload: { taskId, sessionId, runtimeSessionId, requestId, status, ...facts } },
      { type: 'terminal', payload: { status } },
    ];
    if (history.some((row, i) => row.type !== expected[i]?.type || !isDeepStrictEqual(row.payload, expected[i].payload))) {
      throw new Error('Recall execution history conflict');
    }
    for (const { type, payload } of expected.slice(history.length)) {
      await cogseedExecutionRecords.appendEvent(userId, executionId, type, payload);
    }
    await cogseedExecutionRecords.complete(userId, executionId, status, facts);
    return { ...identity, status };
  });
}
