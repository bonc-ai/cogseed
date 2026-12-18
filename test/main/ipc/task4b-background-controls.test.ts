import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { trustedIpcSender } from '../../helpers/trusted-ipc-sender';
import { seedKstarFormation, UID } from '../../helpers/kstar-formation-fixture';
type InvokeFn = (event: unknown, request: { channel: string; payload?: unknown }) => Promise<Record<string, any>>;
let invokeHandler: InvokeFn;
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, fn: InvokeFn) => { if (channel === 'cogseed.invoke') invokeHandler = fn; }, on: vi.fn() },
 shell: { openExternal: vi.fn(), showItemInFolder: vi.fn() }, BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
 dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) }, app: { getPath: () => os.tmpdir(), isPackaged: false } }));
vi.mock('../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }), logFromRenderer: vi.fn() }));
vi.mock('../../../src/main/ipc/local_agents', () => ({ invokeHandlers: {} }));
let root: string, previous: string | undefined;
beforeEach(() => { vi.resetModules(); previous = process.env.COGSEED_WORKSPACE_ROOT; root = fs.mkdtempSync(path.join(os.tmpdir(), 'task4b-ipc-')); process.env.COGSEED_WORKSPACE_ROOT = root; });
afterEach(async () => { await (await import('../../../src/main/features/kstar/nightly-evolution')).stopKstarEvolution(UID); (await import('../../../src/main/util/boot_init'))._resetForTests(); vi.restoreAllMocks();
 if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous;
 fs.rmSync(root, { recursive: true, force: true }); });
const provider = vi.hoisted(() => ({ build: vi.fn(() => { throw new Error('REAL MODEL DISPATCH FORBIDDEN'); }) }));
vi.mock('../../../src/main/model/core-agent/runner', () => ({ buildRunner: provider.build }));
const call = (channel: string, payload: unknown = {}) => invokeHandler({ sender: trustedIpcSender() }, { channel, payload });

it('canonical nightly status/read/stop share the real evaluator owner and isolate the requesting user', async () => {
 const f = await seedKstarFormation({ formalGroupSource: true });
 await (await import('../../../src/main/features/cognition/ontology-md/store')).createOntologyMd(UID,
  { id: 'reports', title: 'Reports', access: 'owner_only' }); const users = await import('../../../src/main/features/users'); users.activateUser(UID);
 await (await import('../../../src/main/features/cognition/ontology-md/store')).createOntologyMd(UID,
  { id: 'personal-verification', title: 'Verification', scope: 'personal', access: 'task' });
 (await import('../../../src/main/ipc/index')).register();
 let entered!: () => void; const started = new Promise<void>(resolve => entered = resolve);
 const evolution = await import('../../../src/main/features/kstar/evolution-evaluate');
 const owner = await import('../../../src/main/features/kstar/nightly-evolution');
 const run = evolution.runKstarEvolutionForRequirement(UID, f.requirement.id, {
  runModel: async () => { entered(); return new Promise<string>(() => {}); },
 });
 await Promise.race([started, run.then(() => { throw new Error('executor never reached injected provider'); })]);
 try {
  const status = await call('kstar.nightly.status');
  expect(status).toMatchObject({ ok: true, runtime: { running: true, phase: 'evolution', currentRequirementId: f.requirement.id },
   window: { state: 'running' }, capabilities: { autoApproval: false } });
  const runId = status.runtime.runId;
  expect(runId).toBe(owner.activeNightlyRunId(UID));
  expect(await call('kstar.nightly.run.read', { runId })).toMatchObject({ ok: true, run: { runId, ownerId: UID, status: 'running' } });

  const otherUser = 'user-nightly-other'; users.activateUser(otherUser);
  expect(await call('kstar.nightly.stop')).toMatchObject({ ok: true, stopping: false, runId: null });
  expect(await call('kstar.nightly.status')).toMatchObject({ runtime: { running: false } });
  expect((await call('kstar.nightly.status')).runtime.runId).toBeUndefined();
  expect(owner.activeNightlyRunId(otherUser)).toBeNull();
  users.activateUser(UID);
  expect(await call('kstar.nightly.status')).toMatchObject({ runtime: { running: true, runId } });
  expect(await call('kstar.nightly.stop')).toMatchObject({ ok: true, stopping: true, runId });
  await run;
  expect(await call('kstar.nightly.status')).toMatchObject({ runtime: { running: false }, window: { state: 'aborted' },
   lastRun: { runId, status: 'cancelled', aborted: true } });
  expect(await call('kstar.nightly.run.read', { runId })).toMatchObject({ run: { runId, status: 'cancelled', aborted: true } });
  expect((await (await import('../../../src/main/features/kstar/evolution-card')).readEvolutionCard(UID, f.card.id))?.evaluatedFingerprint).toBeUndefined();
  expect(provider.build).not.toHaveBeenCalled();
 } finally { users.activateUser(UID); await owner.stopKstarEvolution(UID); await run; }
});

it('canonical run stays held when disabled or without fee authorization and catchup remains opt-in', async () => {
 provider.build.mockClear();
 const f = await seedKstarFormation(); (await import('../../../src/main/features/users')).activateUser(UID);
 const settings = await import('../../../src/main/features/recall/capture-settings');
 await settings.updateRecallCaptureSettings(UID, { enabled: false });
 const owner = await import('../../../src/main/features/kstar/nightly-evolution');
 const boot = await import('../../../src/main/util/boot_init'); const scheduled = vi.spyOn(boot, 'scheduleBootBackground');
 const loop = owner.startKstarNightlyEvolutionLoop(UID);
 await scheduled.mock.results[0].value.promise; loop.stop(); await owner.stopKstarEvolution(UID);
 expect((await owner.readKstarEvolutionRun(UID))?.evaluated || 0).toBe(0);
 (await import('../../../src/main/ipc/index')).register();
 const finishRun = async () => {
  const started = await call('kstar.nightly.run');
  expect(started).toMatchObject({ ok: true, accepted: true });
  const entry = scheduled.mock.results.findLast(result => result.type === 'return')!;
  await entry.value.promise;
  return { started, receipt: await call('kstar.nightly.run.read', { runId: started.runId }) };
 };
 const disabled = await finishRun();
 expect(disabled.receipt).toMatchObject({ run: { status: 'held', reason: 'background_learning_disabled', processed: 0 } });
 expect(await call('kstar.nightly.status')).toMatchObject({ runtime: { running: false }, lastRun: { runId: disabled.started.runId,
  status: 'held', reason: 'background_learning_disabled', processed: 0, counts: { evaluated: 0 } } });
 await settings.updateRecallCaptureSettings(UID, { enabled: true });
 expect(await owner.runNightlyEvolution(UID, 'catchup')).toMatchObject({ status: 'held', reason: 'catchup_disabled', processed: 0 });
 expect(await call('kstar.nightly.status')).toMatchObject({ lastRun: { status: 'held', reason: 'catchup_disabled', counts: { evaluated: 0 } } });
 const held = await finishRun();
 expect(held.receipt).toMatchObject({ run: { status: 'held', reason: 'background_model_allowance_missing', counts: { evaluated: 0 } } });
 expect(await call('kstar.nightly.status')).toMatchObject({ runtime: { running: false }, lastRun: { status: 'held',
  reason: 'background_model_allowance_missing', counts: { evaluated: 0 } } });
 expect((await (await import('../../../src/main/features/kstar/evolution-card')).readEvolutionCard(UID, f.card.id))?.evaluatedFingerprint).toBeUndefined();
 expect(held.receipt.run.windowKey).toBeUndefined(); expect(held.receipt.run.lastRunAt).toBeUndefined();
 expect(provider.build).not.toHaveBeenCalled();
});
