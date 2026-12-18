import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const USER = 'formation-recovery-user';
let root: string;
let tasks: typeof import('../../../../src/main/features/cogseed_backend/task-store');
let lifecycle: typeof import('../../../../src/main/features/cogseed_backend/lifecycle');
let controllers: Array<{ shutdown(): Promise<void> }>;
let needsDrain: boolean;

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'formation-recovery-'));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  controllers = [];
  needsDrain = false;
  tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  lifecycle = await import('../../../../src/main/features/cogseed_backend/lifecycle');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all(controllers.map(controller => controller.shutdown()));
  if (needsDrain) await drainMainRuntimeForTest(USER);
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

async function running(name = 'one', route: 'joint-v1' | 'legacy' = 'joint-v1') {
  const { task } = await tasks.createCogSeedTask(USER, { requestId: `req-${name}`, task: 'Capture references only.', executionRoute: route });
  return tasks.updateCogSeedTask(USER, task.taskId, row => ({ ...row, status: 'running' }));
}

async function completed(name = 'one') {
  const task = await running(name);
  const { startOrdinaryInstance } = await import('../../../../src/main/features/kstar/execution-instance-service');
  await startOrdinaryInstance(USER, { taskId: task.taskId, requestId: task.requestId, route: 'joint-v1' });
  // No observations: terminal time must make this reference stable on recovery.
  return lifecycle.transitionCogSeedTask(USER, task.taskId, 'completed');
}

async function enable(enabled = true) {
  const settings = await import('../../../../src/main/features/recall/capture-settings');
  await settings.updateRecallCaptureSettings(USER, { enabled: false, kstarDraftsEnabled: enabled });
}

async function service() {
  return (await import('../../../../src/main/features/kstar/formation-recovery')).reconcileProductionFormationCapture;
}

async function drafts() {
  return (await import('../../../../src/main/features/kstar/formation-receiver')).readProductionFormationDrafts(USER);
}

it('publishes the pending marker in the very same task write as live completion', async () => {
  const task = await running();
  const storage = await import('../../../../src/main/storage');
  const write = storage.writeJson;
  const completedWrites: unknown[] = [];
  vi.spyOn(storage, 'writeJson').mockImplementation(async (file, value, current) => {
    if (file.endsWith(`${task.taskId}.json`) && (value as any).status === 'completed') completedWrites.push(value);
    return write(file, value, current);
  });
  const result = await lifecycle.transitionCogSeedTask(USER, task.taskId, 'completed');
  expect(completedWrites).toHaveLength(1);
  expect(completedWrites[0]).toMatchObject({ formationCapture: { requestId: task.requestId, status: 'pending', reasons: [] } });
  expect((result as any).formationCapture).toEqual({ requestId: task.requestId, status: 'pending', reasons: [] });
});

it('also marks a newly completed retained result, without backfilling already-completed history', async () => {
  const task = await running();
  const result = await lifecycle.finalizeCogSeedTaskFromRetainedResult(USER, task.taskId, 'completed');
  expect((result as any).formationCapture).toEqual({ requestId: task.requestId, status: 'pending', reasons: [] });
  const old = await running('old');
  await tasks.updateCogSeedTask(USER, old.taskId, row => ({ ...row, status: 'completed' }));
  expect((await lifecycle.finalizeCogSeedTaskFromRetainedResult(USER, old.taskId, 'completed') as any).formationCapture).toBeUndefined();
  expect((await lifecycle.transitionCogSeedTask(USER, old.taskId, 'completed') as any).formationCapture).toBeUndefined();
});

it.each(['legacy', 'failed', 'cancelled'] as const)('does not mint a capture marker for %s', async kind => {
  const task = await running(kind, kind === 'legacy' ? 'legacy' : 'joint-v1');
  const result = await lifecycle.transitionCogSeedTask(USER, task.taskId, kind === 'legacy' ? 'completed' : kind);
  expect((result as any).formationCapture).toBeUndefined();
});

it.each([
  null,
  { requestId: 'req-foreign', status: 'pending', reasons: [] },
  { requestId: 'req-one', status: 'unknown', reasons: [] },
  { requestId: 'req-one', status: 'pending', reasons: 'not-an-array' },
  { requestId: 'req-one', status: 'pending', reasons: ['private user prose'] },
  { requestId: 'req-one', status: 'pending', reasons: Array(65).fill('submission_unknown') },
  { requestId: 'req-one', status: 'pending', reasons: [], referenceId: 'foreign-reference' },
  { requestId: 'req-one', status: 'built', reasons: [] },
])('fails closed on malformed or foreign marker %j', async formationCapture => {
  const task = await running();
  await expect(tasks.updateCogSeedTask(USER, task.taskId, row => ({ ...row, formationCapture } as any))).rejects.toThrow(/formation capture/i);
});

it('ignores historical, non-completed and legacy tasks even when called directly', async () => {
  const historical = await running('historical');
  await tasks.updateCogSeedTask(USER, historical.taskId, row => ({ ...row, status: 'completed' }));
  const active = await running('active');
  const legacy = await running('legacy', 'legacy');
  await lifecycle.transitionCogSeedTask(USER, legacy.taskId, 'completed');
  const adapter = await import('../../../../src/main/features/kstar/formation-adapter');
  const capture = vi.spyOn(adapter, 'captureFormationForRun');
  const reconcile = await service();
  for (const task of [historical, active, legacy]) await reconcile(USER, task.taskId);
  expect(capture).not.toHaveBeenCalled();
  expect((await tasks.readCogSeedTask(USER, historical.taskId) as any).formationCapture).toBeUndefined();
});

it('recovers the completion-before-hook crash window once, including concurrent callers', async () => {
  await enable();
  const task = await completed();
  const adapter = await import('../../../../src/main/features/kstar/formation-adapter');
  const capture = vi.spyOn(adapter, 'captureFormationForRun');
  const reconcile = await service();
  await Promise.all([reconcile(USER, task.taskId), reconcile(USER, task.taskId)]);
  await reconcile(USER, task.taskId);
  expect(capture).toHaveBeenCalledTimes(1);
  expect((await tasks.readCogSeedTask(USER, task.taskId) as any).formationCapture).toMatchObject({ status: 'built', referenceId: `fref:inst-${task.requestId}` });
  expect(await drafts()).toHaveLength(1);
});

it('recovers a lost accepted response across midnight from the authoritative receipt', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-12T23:59:59Z'));
  await enable();
  const task = await completed();
  const receiver = await import('../../../../src/main/features/kstar/formation-receiver');
  const factory = receiver.createProductionFormationDeps;
  const enqueue = vi.fn();
  const factorySpy = vi.spyOn(receiver, 'createProductionFormationDeps').mockImplementation(uid => {
    const deps = factory(uid);
    const receive = deps.enqueueDraftAtomically!;
    return { ...deps, enqueueDraftAtomically: async input => { enqueue(); await receive(input); throw new Error('lost response'); } };
  });
  const reconcile = await service();
  await reconcile(USER, task.taskId);
  expect((await tasks.readCogSeedTask(USER, task.taskId) as any).formationCapture).toMatchObject({ status: 'pending', reasons: expect.arrayContaining(['submission_unknown']) });
  expect(await drafts()).toHaveLength(1);
  factorySpy.mockRestore();
  vi.setSystemTime(new Date('2026-11-13T00:00:01Z'));
  const dispatch = vi.fn();
  vi.spyOn(receiver, 'createProductionFormationDeps').mockImplementation(uid => {
    const deps = factory(uid);
    return { ...deps, enqueueDraftAtomically: async input => { dispatch(); return deps.enqueueDraftAtomically!(input); } };
  });
  await reconcile(USER, task.taskId);
  expect((await tasks.readCogSeedTask(USER, task.taskId) as any).formationCapture).toMatchObject({ status: 'built', reasons: ['existing'] });
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(dispatch).not.toHaveBeenCalled();
  expect(await drafts()).toHaveLength(1);
  expect(await receiver.readProductionFormationDrafts(USER, '2026-11-13')).toHaveLength(0);
});

it('keeps unknown without a receipt pending and never redispatches it', async () => {
  await enable();
  const task = await completed();
  const receiver = await import('../../../../src/main/features/kstar/formation-receiver');
  const factory = receiver.createProductionFormationDeps;
  const dispatch = vi.fn(async () => { throw new Error('unknown publication'); });
  vi.spyOn(receiver, 'createProductionFormationDeps').mockImplementation(uid => ({ ...factory(uid), enqueueDraftAtomically: dispatch }));
  const reconcile = await service();
  await reconcile(USER, task.taskId);
  await reconcile(USER, task.taskId);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect((await tasks.readCogSeedTask(USER, task.taskId) as any).formationCapture).toMatchObject({ status: 'pending', reasons: ['submission_unknown'] });
  expect(await drafts()).toHaveLength(0);
});

it('recovers a receipt after the final task-marker write fails, with a stable empty-observation reference', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-12T12:00:00Z'));
  await enable();
  const task = await completed();
  const reconcile = await service();
  const write = vi.spyOn(tasks, 'updateCogSeedTask').mockRejectedValueOnce(new Error('task-marker write unavailable'));
  await reconcile(USER, task.taskId);
  expect((await tasks.readCogSeedTask(USER, task.taskId) as any).formationCapture).toMatchObject({ status: 'pending' });
  expect(await drafts()).toHaveLength(1);
  write.mockRestore();
  vi.setSystemTime(new Date('2026-11-13T12:00:00Z'));
  await reconcile(USER, task.taskId);
  expect((await tasks.readCogSeedTask(USER, task.taskId) as any).formationCapture).toMatchObject({ status: 'built', reasons: ['existing'] });
  expect(await drafts()).toHaveLength(1);
});

it('does not revive a held capture when draft authorization is subsequently enabled', async () => {
  await enable(false);
  const task = await completed();
  const reconcile = await service();
  await reconcile(USER, task.taskId);
  expect((await tasks.readCogSeedTask(USER, task.taskId) as any).formationCapture.status).toBe('held');
  await enable();
  await reconcile(USER, task.taskId);
  expect((await tasks.readCogSeedTask(USER, task.taskId) as any).formationCapture.status).toBe('held');
  expect(await drafts()).toHaveLength(0);
});

it.each(['built', 'held', 'failed', 'no_instance'] as const)('settles %s without looping on the next recovery', async status => {
  const task = await completed();
  const adapter = await import('../../../../src/main/features/kstar/formation-adapter');
  const capture = vi.spyOn(adapter, 'captureFormationForRun').mockResolvedValue({ status, reasons: [], ...(status === 'built' ? { referenceId: 'fref:completed-reference' } : {}) });
  const reconcile = await service();
  await reconcile(USER, task.taskId);
  await reconcile(USER, task.taskId);
  expect(capture).toHaveBeenCalledTimes(1);
  expect((await tasks.readCogSeedTask(USER, task.taskId) as any).formationCapture.status).toBe(status);
});

it.each(['boot', 'manual'] as const)('uses the existing %s recovery loop and isolates task failures without logging user content', async mode => {
  needsDrain = true;
  await enable();
  const bad = await completed('bad');
  const good = await completed('good');
  const logger = await import('../../../../src/main/logger');
  const createLogger = logger.createLogger;
  const warnings: unknown[] = [];
  vi.spyOn(logger, 'createLogger').mockImplementation(name => {
    const log = createLogger(name);
    return name === 'kstar.formation-recovery' ? { ...log, warn: (...args: unknown[]) => { warnings.push(args); } } : log;
  });
  const adapter = await import('../../../../src/main/features/kstar/formation-adapter');
  const capture = adapter.captureFormationForRun;
  vi.spyOn(adapter, 'captureFormationForRun').mockImplementation(async (uid, input, deps) => {
    if (input.taskId === bad.taskId) throw new Error('PRIVATE_USER_CONTENT');
    return capture(uid, input, deps);
  });
  if (mode === 'boot') {
    const boot = await import('../../../../src/main/features/cogseed_backend/boot-recovery');
    await boot.recoverCogSeedTasksAtBoot(USER);
  } else {
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const runtime = { async *run() { throw new Error('must not run a model'); }, async shutdown() {} };
    const controller = createCogSeedRuntimeController({ runtime } as any);
    controllers.push(controller);
    await controller.recoverOrphanedTasks(USER);
  }
  expect((await tasks.readCogSeedTask(USER, good.taskId) as any).formationCapture.status).toBe('built');
  expect((await tasks.readCogSeedTask(USER, bad.taskId) as any).formationCapture.status).toBe('pending');
  expect(warnings.length).toBeGreaterThan(0);
  expect(JSON.stringify(warnings)).not.toContain('PRIVATE_USER_CONTENT');
});

it('routes the normal production terminal hook through the persisted marker', async () => {
  needsDrain = true;
  (await import('../../../../src/main/features/users')).initActiveUser({ defaultLocalId: USER });
  await enable();
  const adapter = await import('../../../../src/main/features/kstar/formation-adapter');
  const capture = adapter.captureFormationForRun;
  const pendingAtCapture: unknown[] = [];
  vi.spyOn(adapter, 'captureFormationForRun').mockImplementation(async (uid, input, deps) => {
    pendingAtCapture.push((await tasks.readCogSeedTask(uid, input.taskId) as any).formationCapture);
    return capture(uid, input, deps);
  });
  const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
  const runtime = {
    async *run(_uid: string, input: any) {
      yield { type: 'result', request_id: input.request_id, runtime_session_id: input.runtime_session_id, status: 'completed', text: 'Done.' };
    },
    async shutdown() {},
  };
  const controller = createCogSeedRuntimeController({ runtime, projectTaskEvent: vi.fn(async () => undefined) } as any);
  controllers.push(controller);
  const task = await controller.startCogSeedTask(USER, { requestId: 'req-controller', task: 'Capture draft references.', executionRoute: 'joint-v1' });
  await controller.waitForTaskTurn(USER, task.taskId);
  expect(pendingAtCapture).toEqual([{ requestId: task.requestId, status: 'pending', reasons: [] }]);
  expect((await tasks.readCogSeedTask(USER, task.taskId) as any).formationCapture.status).toBe('built');
  expect(await drafts()).toHaveLength(1);
});
