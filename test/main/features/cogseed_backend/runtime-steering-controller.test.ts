import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { CogSeedAgentRuntimeFacade } from '../../../../src/main/features/cogseed_runtime';
import type { RuntimeEventEnvelope } from '../../../../src/main/features/cogseed_runtime/protocol';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const USER = 'cogseed-steering-user';
const OTHER = 'cogseed-steering-other';
let tmpDir: string;
let previousWorkspaceRoot: string | undefined;
let controllers: Array<{ shutdown(): Promise<void> }> = [];

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-steering-controller-'));
  previousWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(USER);
  controllers = [];
});

afterEach(async () => {
  await Promise.allSettled(controllers.map(controller => controller.shutdown()));
  await drainMainRuntimeForTest(USER);
  await drainMainRuntimeForTest(OTHER);
  if (previousWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWorkspaceRoot;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function eventually(assertion: () => Promise<void> | void, timeoutMs = 5_000): Promise<void> {
  let lastError: unknown;
  const deadline = Date.now() + timeoutMs;
  do {
    try {
      await assertion();
      return;
    } catch (error) {
      lastError = error;
      if (Date.now() >= deadline) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  } while (Date.now() < deadline);
  throw lastError;
}

function steeringRuntime(consumeOnSteer = false, holdCleanup = false) {
  const cleanup = Promise.withResolvers<void>();
  const steers: Array<{ requestId: string; messageId: string; content: string }> = [];
  const consumed: string[] = [];
  let released = false;
  let wake: (() => void) | undefined;
  const notify = () => { wake?.(); wake = undefined; };
  const facade: CogSeedAgentRuntimeFacade & { steers: typeof steers; release(): void } = {
    steers,
    release: () => { released = true; notify(); },
    async *run(_userId: string, input: any, opts?: { signal?: AbortSignal | null }) {
      const base = { request_id: input.request_id, runtime_session_id: input.runtime_session_id };
      yield { type: 'event', ...base, status: 'started' } satisfies RuntimeEventEnvelope;
      while (!released && !opts?.signal?.aborted) {
        if (consumeOnSteer && consumed.length) {
          const id = consumed.shift()!;
          yield {
            type: 'event', ...base, status: 'running',
            metadata: { kernel_event: 'steer_consumed', steer_id: id },
          } satisfies RuntimeEventEnvelope;
          continue;
        }
        await new Promise<void>(resolve => { wake = resolve; });
      }
      if (opts?.signal?.aborted) return;
      try {
        yield { type: 'result', ...base, status: 'completed', text: 'completed' } satisfies RuntimeEventEnvelope;
      } finally {
        // A worker can still be cleaning up after its terminal result is visible.
        if (holdCleanup) await cleanup.promise;
      }
    },
    steer(_userId: string, requestId: string, messageId: string, content: string) {
      steers.push({ requestId, messageId, content });
      if (consumeOnSteer) consumed.push(messageId);
      notify();
      return true;
    },
    async shutdown() { released = true; notify(); cleanup.resolve(); },
  };
  return facade;
}

describe('CogSeed Runtime controller steering', () => {
  it('accepts idempotently under the original lease and rejects after space/account/task changes', async () => {
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const chats = await import('../../../../src/main/features/chats');
    const runtime = steeringRuntime(false, true);
    const controller = createCogSeedRuntimeController({ runtime });
    controllers.push(controller);
    await chats.createConversation(USER, { conversationId: 'conv-steer', title: 'Steering fixture' });
    const task = await controller.startCogSeedTask(USER, {
      requestId: 'req-steer-start', task: 'Original task', conversationId: 'conv-steer',
    });
    await eventually(async () => {
      const status = await controller.runtimeStatus();
      if (!status.activeTaskIds.includes(task.taskId)) throw new Error('task not active yet');
    });

    const accepted = await controller.steerCogSeedTask(USER, task.taskId, {
      content: 'Check the source before finishing.', requestId: 'req-steer-1',
    });
    expect(accepted).toMatchObject({ taskId: task.taskId, requestId: 'req-steer-1', status: 'accepted' });
    expect(runtime.steers).toHaveLength(1);
    expect(runtime.steers[0]).toMatchObject({ requestId: accepted.runId, content: 'Check the source before finishing.' });

    const duplicate = await controller.steerCogSeedTask(USER, task.taskId, {
      content: 'Check the source before finishing.', requestId: 'req-steer-1',
    });
    expect(duplicate.messageId).toBe(accepted.messageId);
    expect(runtime.steers).toHaveLength(1);
    await expect(controller.steerCogSeedTask(USER, task.taskId, {
      content: 'Different content under the same request id.', requestId: 'req-steer-1',
    })).rejects.toMatchObject({ code: 'steer_request_conflict' });

    await chats.updateConversation(USER, 'conv-steer', { space_id: 'sp-moved' });
    await expect(controller.steerCogSeedTask(USER, task.taskId, {
      content: 'After a space move.', requestId: 'req-steer-2',
    })).rejects.toMatchObject({ code: 'steer_space_changed' });

    runtime.release();
    await eventually(async () => {
      const { readCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/task-store');
      const latest = await readCogSeedTask(USER, task.taskId);
      if (latest?.status !== 'completed') throw new Error('original task did not complete');
    });
    await expect(controller.steerCogSeedTask(USER, task.taskId, {
      content: 'After the task ended.', requestId: 'req-steer-4',
    })).rejects.toMatchObject({ code: 'steer_task_not_running' });
    const status = await controller.steerStatus(USER, task.taskId);
    expect(status.steers).toEqual(expect.arrayContaining([
      expect.objectContaining({ requestId: 'req-steer-1', status: 'unconsumed' }),
    ]));
    expect(status.active).toBe(false);
    const prior = await controller.steerCogSeedTask(USER, task.taskId, {
      content: 'Check the source before finishing.', requestId: 'req-steer-1',
    });
    expect(prior).toMatchObject({ messageId: accepted.messageId, status: 'unconsumed' });
    expect(runtime.steers).toHaveLength(1);
  });

  it('rejects steering after an account switch without touching the original task', async () => {
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const chats = await import('../../../../src/main/features/chats');
    const runtime = steeringRuntime();
    const controller = createCogSeedRuntimeController({ runtime });
    controllers.push(controller);
    await chats.createConversation(USER, { conversationId: 'conv-steer-account', title: 'Steering account fixture' });
    const task = await controller.startCogSeedTask(USER, {
      requestId: 'req-steer-account-start', task: 'Original task', conversationId: 'conv-steer-account',
    });
    await eventually(async () => {
      const status = await controller.runtimeStatus();
      if (!status.activeTaskIds.includes(task.taskId)) throw new Error('task not active yet');
    });
    (await import('../../../../src/main/features/users')).activateUser(OTHER);
    await expect(controller.steerCogSeedTask(USER, task.taskId, {
      content: 'After an account switch.', requestId: 'req-steer-account-1',
    })).rejects.toMatchObject({ code: 'steer_account_changed' });
    expect(runtime.steers).toHaveLength(0);
    const { readCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/task-store');
    await eventually(async () => {
      const latest = await readCogSeedTask(USER, task.taskId);
      if (latest?.status === 'cancelled') throw new Error('steering rejection must not cancel the original task');
    });
    (await import('../../../../src/main/features/users')).activateUser(USER);
  });

  it('marks accepted steering consumed only after the kernel acknowledgement', async () => {
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const chats = await import('../../../../src/main/features/chats');
    const runtime = steeringRuntime(true);
    const controller = createCogSeedRuntimeController({ runtime });
    controllers.push(controller);
    await chats.createConversation(USER, { conversationId: 'conv-steer-consumed', title: 'Steering consumption fixture' });
    const task = await controller.startCogSeedTask(USER, {
      requestId: 'req-steer-consume-start', task: 'Original task', conversationId: 'conv-steer-consumed',
    });
    await eventually(async () => {
      const status = await controller.runtimeStatus();
      if (!status.activeTaskIds.includes(task.taskId)) throw new Error('task not active yet');
    });
    const accepted = await controller.steerCogSeedTask(USER, task.taskId, {
      content: 'Fold this into the next round.', requestId: 'req-steer-consume-1',
    });
    expect(accepted.status).toBe('accepted');
    await eventually(async () => {
      const status = await controller.steerStatus(USER, task.taskId, ['req-steer-consume-1']);
      if (status.steers[0]?.status !== 'consumed') throw new Error(`steer is ${status.steers[0]?.status}`);
    });
    expect(runtime.steers).toHaveLength(1);
    runtime.release();
  });
});
