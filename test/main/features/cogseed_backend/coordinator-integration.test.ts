import * as fs from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as paths from '../../../../src/main/paths';
import { createCogSeedRuntimeController } from '../../../../src/main/features/cogseed_backend/runtime-controller';

const UID = 'coordinator-cancel-user';
beforeEach(async () => { (await import('../../../../src/main/features/users')).activateUser(UID); });
afterEach(() => fs.rmSync(paths.userRoot(UID), { recursive: true, force: true }));

it('calls the parent cancellation hook after persisting cancellation', async () => {
  const cancelChildrenForParent = vi.fn(async () => {});
  const runtime: any = { run: async function* () {}, shutdown: vi.fn() };
  const controller = createCogSeedRuntimeController({ runtime, cancelChildrenForParent });
  const parent = await controller.startCogSeedTask(UID, { requestId: 'req-cancel-parent', task: 'parent' });
  const cancelled = await controller.cancelCogSeedTask(UID, parent.taskId);
  expect(cancelled.status).toBe('cancelled');
  expect(cancelChildrenForParent).toHaveBeenCalledWith(UID, parent.taskId);
});

it('does not undo persisted cancellation when child cleanup fails', async () => {
  const runtime: any = { run: async function* () {}, shutdown: vi.fn() };
  const controller = createCogSeedRuntimeController({ runtime, cancelChildrenForParent: async () => { throw new Error('cleanup failed'); } });
  const parent = await controller.startCogSeedTask(UID, { requestId: 'req-cancel-failure', task: 'parent' });
  await expect(controller.cancelCogSeedTask(UID, parent.taskId)).resolves.toMatchObject({ status: 'cancelled' });
});
