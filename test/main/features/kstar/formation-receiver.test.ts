import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const syncFault = vi.hoisted(() => ({
  enabled: false, calls: 0, windowsReadonlyFor: '', fileSyncs: [] as Array<{ file: string; mode: unknown }>,
}));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    // Model only Windows' read-only-file fsync restriction. The persisted
    // bytes, file handle, successful fsync and all production owners stay real.
    if (syncFault.windowsReadonlyFor && String(args[0]).includes(syncFault.windowsReadonlyFor)
      && String(args[0]).endsWith('.json')) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        syncFault.fileSyncs.push({ file: String(args[0]), mode: args[1] });
        if (args[1] === 'r') throw Object.assign(new Error('Windows fsync requires a writable file handle'), { code: 'EPERM' });
        await sync();
      };
    }
    if (syncFault.enabled && String(args[0]).includes('formation-intake') && String(args[0]).endsWith('.json')) {
      handle.sync = async () => { syncFault.calls++; throw new Error('sync unavailable'); };
    }
    return handle;
  } };
});

let root: string;
let receiver: typeof import('../../../../src/main/features/kstar/formation-receiver');
let formation: typeof import('../../../../src/main/features/kstar/formation-adapter');
let settings: typeof import('../../../../src/main/features/recall/capture-settings');
const uid = 'receiver-user';
beforeEach(async () => {
  syncFault.enabled = false;
  syncFault.calls = 0;
  syncFault.windowsReadonlyFor = ''; syncFault.fileSyncs = [];
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'formation-receiver-'));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  receiver = await import('../../../../src/main/features/kstar/formation-receiver');
  formation = await import('../../../../src/main/features/kstar/formation-adapter');
  settings = await import('../../../../src/main/features/recall/capture-settings');
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

async function setup(name = 'one', limit = 20) {
  await settings.updateRecallCaptureSettings(uid, { kstarDraftsEnabled: true, kstarDraftDailyLimit: limit });
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const { task } = await tasks.createCogSeedTask(uid, { requestId: `req-${name}`, task: 'Complete this task.', executionRoute: 'joint-v1' });
  await tasks.updateCogSeedTask(uid, task.taskId, row => ({ ...row, status: 'completed' }));
  const instance = {
    schemaVersion: 1 as const, traceId: task.taskId, taskId: task.taskId, runId: `run-${task.requestId}`, instanceId: `inst-${name}`, taskRevision: 'revision-1',
    binding: { kind: 'ordinary' as const }, knowledgeRefs: [], situationRef: 'situation', taskSpecRef: 'task-spec', policyVersion: 'policy',
    budgetRef: 'foreground-budget', acceptance: [], plan: { version: '1', actionsRef: 'actions' },
    forecast: { id: 'forecast', assertions: [], horizon: { kind: 'task' as const, ref: task.taskId }, frozenAtSequence: 0 },
  };
  const instances = await import('../../../../src/main/features/kstar/execution-instance-store');
  await instances.activateExecutionInstance(uid, { instance });
  const ref = await formation.buildFormationReference(uid, { instance, observations: [], recordedAt: '2026-11-12T00:00:00Z' });
  const deps = receiver.createProductionFormationDeps(uid);
  const { readCurrentAuthorization } = await import('../../../../src/main/features/kstar/authorization-adapter');
  const authorization = await readCurrentAuthorization(uid, { ...deps.authorizationDeps, source: 'kstar_formation' });
  const input = { referenceId: ref.referenceId, authorization };
  return { task, ref, deps, input, tasks, instance, instances };
}

it('atomically persists one queued draft and its reservation while permanent writes remain denied', async () => {
  const { deps, input } = await setup();
  expect(input.authorization.automaticBackground.allowed).toBe(true);
  expect(input.authorization.permanentWrite.allowed).toBe(false);
  const result = await formation.submitFormationDraft(uid, input, deps);
  expect(result).toMatchObject({ status: 'draft', reasons: ['draft_enqueued'] });
  const drafts = await receiver.readProductionFormationDrafts(uid);
  expect(drafts).toHaveLength(1);
  expect(drafts[0]).toMatchObject({ writeLimit: 'draft_only', status: 'queued', referenceId: input.referenceId,
    receipt: { draftId: result.draftId, authorizationEpoch: input.authorization.capture!.grantEpoch } });
  expect((await deps.readDispatchState!(uid, input.referenceId))?.used).toBe(1);
  expect(await formation.submitFormationDraft(uid, input, deps)).toMatchObject({ status: 'draft', draftId: result.draftId, reasons: ['existing'] });
  expect((await receiver.readProductionFormationDrafts(uid))).toHaveLength(1);
});

it('does not admit an old nightly auto-approval grant without a separate source opt-in', async () => {
  const { deps, input } = await setup();
  await settings.updateRecallCaptureSettings(uid, { kstarDraftsEnabled: false });
  await expect(settings.updateRecallCaptureSettings(uid, { autoApproval: true })).rejects.toThrow(/retired/);
  expect((await settings.readRecallCaptureSettings(uid)).kstarDraftsEnabled).toBe(false);
  expect((await formation.submitFormationDraft(uid, input, deps)).status).toBe('held');
  expect(await receiver.readProductionFormationDrafts(uid)).toHaveLength(0);
});

it('keeps the explicit draft intake independent of the nightly discovery switch', async () => {
  const { deps, input } = await setup();
  await settings.updateRecallCaptureSettings(uid, { enabled: false });
  const { readCurrentAuthorization } = await import('../../../../src/main/features/kstar/authorization-adapter');
  const authorization = await readCurrentAuthorization(uid, { ...deps.authorizationDeps, source: 'kstar_formation' });
  expect(authorization.automaticBackground.allowed).toBe(true);
  expect((await formation.submitFormationDraft(uid, { ...input, authorization }, deps)).status).toBe('draft');
  expect((await settings.readRecallCaptureSettings(uid)).enabled).toBe(false);
});

it.each(['revoke', 'cancel', 'exhaust', 'quota', 'instance', 'binding'] as const)(
  'rejects %s changed after the last local admission without a reservation', async mode => {
    const { deps, input, task, tasks, instances, instance } = await setup();
    const enqueue = deps.enqueueDraftAtomically!;
    deps.enqueueDraftAtomically = async proposal => {
      if (mode === 'revoke') await settings.updateRecallCaptureSettings(uid, { kstarDraftsEnabled: false });
      if (mode === 'quota') await settings.updateRecallCaptureSettings(uid, { kstarDraftDailyLimit: 0 });
      if (mode === 'cancel' || mode === 'exhaust') await tasks.updateCogSeedTask(uid, task.taskId, row => ({ ...row,
        status: mode === 'cancel' ? 'cancelled' : 'failed', ...(mode === 'exhaust' ? { errorCode: 'tool_call_limit' } : {}) }));
      if (mode === 'instance') await instances.activateExecutionInstance(uid, { instance: { ...instance, instanceId: 'new-instance' }, expectedActiveInstanceId: instance.instanceId });
      if (mode === 'binding') proposal = { ...proposal, instanceId: 'foreign-instance' };
      return enqueue(proposal);
    };
    const result = await formation.submitFormationDraft(uid, input, deps);
    expect(result.status).not.toBe('draft');
    expect(await receiver.readProductionFormationDrafts(uid)).toHaveLength(0);
  },
);

it('serializes two different references competing for the last daily slot', async () => {
  const first = await setup('first', 1);
  const second = await setup('second', 1);
  // Refresh the first view after the second setup's settings publication.
  const { readCurrentAuthorization } = await import('../../../../src/main/features/kstar/authorization-adapter');
  first.input.authorization = await readCurrentAuthorization(uid, { ...first.deps.authorizationDeps, source: 'kstar_formation' });
  const results = await Promise.all([formation.submitFormationDraft(uid, first.input, first.deps), formation.submitFormationDraft(uid, second.input, second.deps)]);
  expect(results.filter(r => r.status === 'draft')).toHaveLength(1);
  expect(await receiver.readProductionFormationDrafts(uid)).toHaveLength(1);
});

it('admits all concurrent references when daily capacity is sufficient', async () => {
  const runs = [];
  for (let n = 0; n < 8; n++) runs.push(await setup(`concurrent-${n}`, 20));
  const { readCurrentAuthorization } = await import('../../../../src/main/features/kstar/authorization-adapter');
  for (const run of runs) run.input.authorization = await readCurrentAuthorization(uid, { ...run.deps.authorizationDeps, source: 'kstar_formation' });
  const results = await Promise.all(runs.map(run => formation.submitFormationDraft(uid, run.input, run.deps)));
  expect(results.filter(r => r.status === 'draft')).toHaveLength(8);
  expect(await receiver.readProductionFormationDrafts(uid)).toHaveLength(8);
});

it('keeps a publication unknown until its authoritative ledger is synced', async () => {
  const { deps, input } = await setup();
  syncFault.enabled = true;
  const result = await formation.submitFormationDraft(uid, input, deps);
  expect(syncFault.calls).toBeGreaterThan(0);
  expect(result.status).toBe('pending');
  const store = await import('../../../../src/main/features/kstar/formation-submission-store');
  expect(await store.readFormationSubmission(uid, input.referenceId)).toMatchObject({ phase: 'unknown' });
});

it('recovers a published receipt after the sender loses its response, without spending twice across midnight', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-12T23:59:59Z'));
  const { deps, input } = await setup();
  const enqueue = deps.enqueueDraftAtomically!;
  deps.enqueueDraftAtomically = async proposal => { await enqueue(proposal); throw new Error('response lost'); };
  expect(await formation.submitFormationDraft(uid, input, deps)).toMatchObject({ status: 'pending', reasons: expect.arrayContaining(['submission_unknown']) });
  expect(await receiver.readProductionFormationDrafts(uid)).toHaveLength(1);
  vi.setSystemTime(new Date('2026-11-13T00:00:01Z'));
  const retry = receiver.createProductionFormationDeps(uid);
  expect(await formation.submitFormationDraft(uid, input, retry)).toMatchObject({ status: 'draft', reasons: ['existing'] });
  expect(await receiver.readProductionFormationDrafts(uid)).toHaveLength(1);
  expect(await receiver.readProductionFormationDrafts(uid, '2026-11-13')).toHaveLength(0);
  expect((await retry.readDispatchState!(uid, input.referenceId))?.used).toBe(0);
});

it('leaves an ambiguous prepared submission after a failed atomic publication; missing receipt never means safe retry', async () => {
  const { deps, input } = await setup();
  const storage = await import('../../../../src/main/storage');
  const write = storage.writeJson;
  vi.spyOn(storage, 'writeJson').mockImplementation(async (file, data, current) => {
    if (file.includes('formation-intake') && file.endsWith('.json')) throw new Error('disk full');
    return write(file, data, current);
  });
  expect((await formation.submitFormationDraft(uid, input, deps)).status).toBe('pending');
  expect(await receiver.readProductionFormationDrafts(uid)).toHaveLength(0);
  vi.restoreAllMocks();
  const enqueue = vi.fn(deps.enqueueDraftAtomically);
  expect((await formation.submitFormationDraft(uid, input, { ...deps, enqueueDraftAtomically: enqueue })).status).toBe('pending');
  expect(enqueue).not.toHaveBeenCalled();
});

it('fails closed on a corrupt quota ledger instead of skipping its prior reservations', async () => {
  const { deps, input } = await setup();
  const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
  const target = kstarRecordPath(uid, 'formation-intake', `day-${new Date().toISOString().slice(0, 10)}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, '{broken');
  expect((await formation.submitFormationDraft(uid, input, deps)).status).toBe('pending');
  await expect(receiver.readProductionFormationDrafts(uid)).rejects.toThrow();
});

it('serializes setting revocation with an in-flight publication and rejects all later submissions', async () => {
  const { deps, input } = await setup();
  const storage = await import('../../../../src/main/storage');
  const write = storage.writeJson;
  let reached!: () => void;
  const entered = new Promise<void>(resolve => { reached = resolve; });
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(storage, 'writeJson').mockImplementation(async (file, data, current) => {
    if (file.includes('formation-intake') && file.endsWith('.json')) { reached(); await blocked; }
    return write(file, data, current);
  });
  const receiving = formation.submitFormationDraft(uid, input, deps);
  await entered;
  let revoked = false;
  const revocation = settings.updateRecallCaptureSettings(uid, { kstarDraftsEnabled: false }).then(() => { revoked = true; });
  await Promise.resolve();
  expect(revoked).toBe(false);
  release();
  expect((await receiving).status).toBe('draft');
  await revocation;
  expect(revoked).toBe(true);
  const second = await setup('next');
  await settings.updateRecallCaptureSettings(uid, { kstarDraftsEnabled: false });
  expect((await formation.submitFormationDraft(uid, second.input, second.deps)).status).toBe('held');
  expect(await receiver.readProductionFormationDrafts(uid)).toHaveLength(1);
});


it('Windows durability: persists formation intent before acknowledgement despite read-only fsync rejection', async () => {
  syncFault.windowsReadonlyFor = 'formation-submissions';
  const store = await import('../../../../src/main/features/kstar/formation-submission-store');
  const binding = { referenceId: 'fref:windows-intent', idempotencyKey: 'fref:windows-intent', referenceHash: 'a'.repeat(64) };
  await expect(store.writeFormationSubmission(uid, { ...binding, phase: 'prepared' })).resolves.toBeUndefined();
  expect(syncFault.fileSyncs).toHaveLength(1);
  expect(await store.readFormationSubmission(uid, binding.referenceId)).toMatchObject({ ...binding, phase: 'prepared' });
});

it('Windows durability: acknowledges and recovers the same intake receipt without duplicate quota after file sync', async () => {
  const { deps, input } = await setup('windows-intake');
  syncFault.windowsReadonlyFor = 'formation-intake';
  const accepted = await formation.submitFormationDraft(uid, input, deps);
  expect(accepted).toMatchObject({ status: 'draft', reasons: ['draft_enqueued'] });
  const drafts = await receiver.readProductionFormationDrafts(uid);
  expect(drafts).toHaveLength(1);
  expect(drafts[0].receipt.draftId).toBe(accepted.draftId);
  const syncedBeforeRecovery = syncFault.fileSyncs.length;
  // Recovery must repeat the durable sync barrier before returning its stored
  // receipt, rather than replaying a publication or treating a sync as optional.
  expect(await deps.findDraftByIdempotencyKey!(input.referenceId)).toEqual(drafts[0].receipt);
  expect(syncFault.fileSyncs.length).toBeGreaterThan(syncedBeforeRecovery);
  expect(await receiver.readProductionFormationDrafts(uid)).toHaveLength(1);
  expect((await deps.readDispatchState!(uid, input.referenceId))?.used).toBe(1);
});
