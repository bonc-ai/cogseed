import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { AT, USER, hostOriginFixture } from './fixtures/host-origin';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

let root: string;
let controllers: Array<{ shutdown(): Promise<void> }>;
beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'task2b2a-'));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  (await import('../../../../src/main/features/users')).activateUser(USER);
  controllers = [];
});
afterEach(async () => {
  await Promise.all(controllers.map(c => c.shutdown()));
  if (controllers.length) await drainMainRuntimeForTest(USER);
  vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true });
});

async function originModule() { return import('../../../../src/main/features/kstar/host-execution-origin'); }
async function execution() { return import('../../../../src/main/features/kstar/execution-instance-service'); }
async function formation() { return import('../../../../src/main/features/kstar/formation-adapter'); }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

it('launches two real controller tasks from the durable linked bridge even though create returned a stale object', async () => {
  const f = await hostOriginFixture();
  await f.kstar.replaceConversationTaskState(USER, { ...f.kstar.createInitialConversationTaskState(USER, f.conversation.conversation_id),
    currentTaskId: f.kt.id, currentRequirementId: f.requirement.id });
  const service = await execution();
  const starts = vi.spyOn(service, 'startOrdinaryInstance');
  const runtime = { async *run(_uid: string, input: any) {
    yield { type: 'result', request_id: input.request_id, runtime_session_id: input.runtime_session_id,
      status: 'completed', text: 'Synthetic completed.', metadata: { runtime_run_id: 'run_actual-' + input.request_id } };
  }, async shutdown() {} };
  const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
  const controller = createCogSeedRuntimeController({ runtime, projectTaskEvent: vi.fn(async () => undefined) } as any);
  controllers.push(controller);
  const launched = [];
  for (const requestId of ['req-launched-one', 'req-launched-two']) {
    const task = await controller.startCogSeedTask(USER, { requestId, conversationId: f.task.conversationId,
      task: 'Synthetic launch.', executionRoute: 'joint-v1' });
    await controller.waitForTaskTurn(USER, task.taskId);
    const active = await (await import('../../../../src/main/features/kstar/execution-instance-store')).readActiveExecutionInstance(USER, service.executionRunIdForRequest(requestId));
    expect(active?.instance.kstarOrigin).toMatchObject({ requestId, runtimeSessionId: task.runtimeSessionId,
      kstarTaskId: f.kt.id, requirementId: f.requirement.id, projectionId: f.projection.id });
    expect(active?.instance.kstarOrigin).not.toHaveProperty('runtimeRunId');
    expect(await f.tasks.readCogSeedTask(USER, task.taskId)).toMatchObject({ status: 'completed', runtimeRunId: 'run_actual-' + requestId });
    const adapter = await formation();
    const ref = await adapter.loadFormationReference(USER, `fref:${active!.instance.instanceId}`);
    expect(ref.ok && ref.value.reference.kstarOrigin).toEqual(active?.instance.kstarOrigin);
    launched.push({ task, origin: active!.instance.kstarOrigin! });
  }
  expect(starts.mock.calls[0][1].runtimeSessionId).toBe(launched[0].task.runtimeSessionId);
  expect((await f.kstar.readKstarTask(USER, f.kt.id))?.cogseedTaskId).toBe(launched[1].task.taskId);
  expect(await (await originModule()).validateHostExecutionOrigin(USER, launched[0].task, launched[0].origin)).toBe(true);
});

it.each(['req-group:turn:request', 'req-' + 'x'.repeat(196), 'req-' + 'x'.repeat(188), 'req-normal-safe_1'])('starts/captures/receives/recovers opaque request %s', async requestId => {
  const { tasks } = await hostOriginFixture(requestId);
  const task = (await tasks.listCogSeedTasks(USER)).find(t => t.requestId === requestId)!;
  const service = await execution();
  for (const id of [service.executionRunIdForRequest(requestId), service.executionInstanceIdForRequest(requestId)]) {
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,200}$/);
    expect(id).not.toContain(USER);
  }
  if (requestId === 'req-normal-safe_1') {
    expect(service.executionRunIdForRequest(requestId)).toBe(`run-${requestId}`);
    expect(service.executionInstanceIdForRequest(requestId)).toBe(`inst-${requestId}`);
  }
  const instance = await service.startOrdinaryInstance(USER, { taskId: task.taskId, requestId,
    runtimeSessionId: task.runtimeSessionId, route: 'joint-v1' });
  const observer = service.createInstanceObserver(USER, instance, { now: () => AT });
  await observer.observeToolCall({ id: 'call-one', name: 'read_file' });
  await observer.observeToolResult({ id: 'call-one', name: 'read_file' });
  const terminal = await import('../../../../src/main/features/kstar/execution-terminal-gate');
  // The default (no explicit run override) must find the same authoritative
  // instance. A separate intent-journal limit must never become a false pass.
  expect((await terminal.evaluateRunTerminalGate({ userId: USER, taskId: task.taskId, requestId,
    expectedInstanceId: instance.instanceId, cancelAccepted: false }))?.acceptanceDefined).toBe(false);
  const settings = await import('../../../../src/main/features/recall/capture-settings');
  await settings.updateRecallCaptureSettings(USER, { kstarDraftsEnabled: true });
  await tasks.updateCogSeedTask(USER, task.taskId, row => ({ ...row, status: 'running' }));
  const lifecycle = await import('../../../../src/main/features/cogseed_backend/lifecycle');
  await lifecycle.transitionCogSeedTask(USER, task.taskId, 'completed');
  const recovery = await import('../../../../src/main/features/kstar/formation-recovery');
  await recovery.reconcileProductionFormationCapture(USER, task.taskId);
  await recovery.reconcileProductionFormationCapture(USER, task.taskId);
  const final = await tasks.readCogSeedTask(USER, task.taskId);
  expect(final?.formationCapture?.status).toBe('built');
  expect(final?.formationCapture?.referenceId).toBe(`fref:${instance.instanceId}`);
  const receiver = await import('../../../../src/main/features/kstar/formation-receiver');
  const drafts = await receiver.readProductionFormationDrafts(USER);
  expect(drafts).toHaveLength(1);
  expect(drafts[0].referenceId).toBe(`fref:${instance.instanceId}`);
});

it('freezes the durable forward bridge after stale create, keeps two runs despite latest reverse pointer, round-trips supersede/reference', async () => {
  const f = await hostOriginFixture();
  const host = await originModule();
  const first = await host.resolveHostExecutionOrigin(USER, f.stale);
  expect(first).toMatchObject({ requestId: f.task.requestId, runtimeSessionId: f.task.runtimeSessionId,
    kstarTaskId: f.kt.id, requirementId: f.requirement.id, projectionId: f.projection.id, sourceRevision: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(first).not.toHaveProperty('runtimeRunId');
  const second = (await f.tasks.createCogSeedTask(USER, { requestId: 'req-host-two', conversationId: f.task.conversationId,
    task: 'Another host run.', executionRoute: 'joint-v1', kstarTaskId: f.kt.id,
    kstarRequirementId: f.requirement.id, kstarProjectionId: f.projection.id })).task;
  await f.kstar.replaceKstarTask(USER, { ...f.kt, cogseedTaskId: second.taskId, updatedAt: '2026-11-13T00:00:00Z' });
  const other = await host.resolveHostExecutionOrigin(USER, second);
  expect(other?.requestId).toBe(second.requestId);
  expect(await host.resolveHostExecutionOrigin(USER, f.stale)).toEqual(first);
  expect(await host.validateHostExecutionOrigin(USER, f.task, first!)).toBe(true);
  for (const foreign of [{ ...first, requestId: 'req-foreign' }, { ...first, runtimeSessionId: 'mruntime-foreign' },
    { ...first, requirementId: 'ksreq-foreign' }, { ...first, projectionId: 'proj-foreign' }]) {
    expect(await host.validateHostExecutionOrigin(USER, f.task, foreign)).toBe(false);
  }
  const service = await execution();
  const initial = await service.startOrdinaryInstance(USER, { taskId: f.task.taskId, requestId: f.task.requestId,
    runtimeSessionId: f.task.runtimeSessionId, route: 'joint-v1', kstarOrigin: first } as any);
  expect(initial).toHaveProperty('kstarOrigin', first);
  const next = await service.supersedeWithForecast(USER, { current: initial, forecast: { schemaVersion: 1, expectedActions: [],
    assertions: [], horizon: { kind: 'task', ref: 'task' } } });
  expect(next).toHaveProperty('kstarOrigin', first);
  const adapter = await formation();
  const reference = await adapter.buildFormationReference(USER, { instance: next, observations: [], recordedAt: AT });
  expect(reference).toHaveProperty('kstarOrigin', first);
  const loaded = await adapter.loadFormationReference(USER, reference.referenceId);
  expect(loaded.ok && loaded.value.reference).toEqual(reference);
  expect(await adapter.buildFormationReference(USER, { instance: next, observations: [], recordedAt: AT })).toEqual(reference);
  await expect(adapter.buildFormationReference(USER, { instance: { ...next, kstarOrigin: { ...first, sourceRevision: 'f'.repeat(64) } }, observations: [], recordedAt: AT } as any)).rejects.toThrow(/conflict/);
});

it.each(['missing', 'foreign-request', 'foreign-session', 'foreign-conversation', 'foreign-task', 'foreign-requirement', 'foreign-projection', 'source-membership'])('cannot borrow a latest requirement for %s bridge', async kind => {
  const f = await hostOriginFixture();
  const host = await originModule();
  if (kind === 'missing') await f.tasks.updateCogSeedTask(USER, f.task.taskId, row => ({ ...row, kstarTaskId: undefined, kstarRequirementId: undefined, kstarProjectionId: undefined }));
  if (kind === 'foreign-task') await f.tasks.updateCogSeedTask(USER, f.task.taskId, row => ({ ...row, kstarTaskId: 'kst-foreign' }));
  if (kind === 'foreign-requirement') await f.kstar.replaceKstarTask(USER, { ...f.kt, requirementIds: [] });
  if (kind === 'foreign-projection') await f.recall.writeRecallJsonRecord(USER, 'projections', f.projection.id, { ...f.projection, taskRunId: 'kst-foreign' });
  if (kind === 'source-membership') await f.tasks.updateCogSeedTask(USER, f.task.taskId, row => ({ ...row, groupChatSourceMessageId: 'msg-foreign' }));
  const caller = { ...f.stale, ...(kind === 'foreign-request' ? { requestId: 'foreign' } : {}),
    ...(kind === 'foreign-session' ? { runtimeSessionId: 'foreign' } : {}),
    ...(kind === 'foreign-conversation' ? { conversationId: 'gconv-foreign' } : {}) };
  expect(await host.resolveHostExecutionOrigin(USER, caller)).toBeUndefined();
  expect(await host.resolveHostExecutionOrigin('other-user', f.stale)).toBeUndefined();
  const service = await execution();
  const initial = await service.startOrdinaryInstance(USER, { taskId: f.task.taskId, requestId: f.task.requestId,
    runtimeSessionId: f.task.runtimeSessionId, route: 'joint-v1' });
  expect(initial).not.toHaveProperty('kstarOrigin');
  expect(initial.acceptance).toEqual([]);
});

it.each(['message-text', 'message-role', 'membership', 'workspace', 'project', 'projection-content', 'projection-scope', 'goal'])('detects persisted %s changes without silently rebinding the frozen origin', async kind => {
  const f = await hostOriginFixture();
  const host = await originModule();
  const origin = await host.resolveHostExecutionOrigin(USER, f.stale);
  expect(origin).toBeDefined();
  if (kind.startsWith('message-')) fs.writeFileSync(f.layout.messageFile, JSON.stringify({ ...f.message,
    ...(kind === 'message-text' ? { text: 'Changed source.' } : { from: 'assistant' }) }) + '\n');
  if (kind === 'membership') await f.kstar.replaceKstarRequirement(USER, { ...f.requirement, userMessageIds: [] });
  if (kind === 'goal') await f.kstar.replaceKstarRequirement(USER, { ...f.requirement, goalText: 'Changed goal.' });
  if (kind === 'workspace' || kind === 'project') await f.storage.writeJson(f.layout.metaFile,
    { ...f.conversation, ...(kind === 'project' ? { project_id: 'proj-changed' } : { space_id: 'space-changed' }) });
  if (kind === 'projection-content' || kind === 'projection-scope') await f.recall.writeRecallJsonRecord(USER, 'projections', f.projection.id,
    { ...f.projection, ...(kind === 'projection-content' ? { assetIds: ['asset-changed'] } : { projectId: 'proj-changed' }) });
  expect(await host.validateHostExecutionOrigin(USER, f.task, origin!)).toBe(false);
});

it('excludes lifecycle clocks/status/reverse pointers and later actual runtime binding from early source revision', async () => {
  const f = await hostOriginFixture();
  const host = await originModule();
  const origin = await host.resolveHostExecutionOrigin(USER, f.stale);
  expect(origin).toBeDefined();
  const later = f.kstar.createKstarRequirementRecord(USER, { taskId: f.kt.id, conversationId: f.conversation.conversation_id,
    userMessageIds: [f.message.id], title: 'Later requirement', goalText: 'A separate subsequent goal.' });
  await f.kstar.replaceKstarRequirement(USER, later);
  const advanced = { ...f.kt, status: 'closed' as const, cogseedTaskId: 'later-run',
    requirementIds: [f.requirement.id, later.id], currentRequirementId: later.id, updatedAt: '2026-11-15T00:00:00Z' };
  await f.kstar.replaceKstarTask(USER, advanced);
  await f.kstar.replaceConversationTaskState(USER, { ...f.kstar.createInitialConversationTaskState(USER, f.conversation.conversation_id),
    currentTaskId: f.kt.id, currentRequirementId: later.id });
  await f.kstar.replaceKstarRequirement(USER, { ...f.requirement, status: 'closed', episodeIds: ['episode-later'], updatedAt: '2026-11-15T00:00:00Z' });
  await f.tasks.updateCogSeedTask(USER, f.task.taskId, row => ({ ...row, status: 'running', runtimeRunId: 'run_actual-runtime', updatedAt: '2026-11-15T00:00:00Z' }));
  expect(await host.resolveHostExecutionOrigin(USER, f.stale)).toEqual(origin);
  await f.kstar.replaceKstarTask(USER, { ...advanced, requirementIds: [later.id] });
  expect(await host.validateHostExecutionOrigin(USER, f.stale, origin)).toBe(false);
});

it('round-trips strict supported origin fields and rejects malformed/unknown identity fields on both instance and reference', async () => {
  const f = await hostOriginFixture();
  const service = await execution();
  const contract = await import('../../../../src/main/features/kstar/execution-contract');
  const initial = await service.startOrdinaryInstance(USER, { taskId: f.task.taskId, requestId: f.task.requestId, route: 'joint-v1' });
  const origin = { requestId: f.task.requestId, runtimeSessionId: f.task.runtimeSessionId, kstarTaskId: f.kt.id,
    requirementId: f.requirement.id, projectionId: f.projection.id, forecastId: 'forecast-host', sourceRevision: 'a'.repeat(64) };
  const parsed = contract.validateExecutionInstance({ ...initial, kstarOrigin: origin });
  expect(parsed.ok && parsed.value).toEqual({ ...initial, kstarOrigin: origin });
  const adapter = await formation();
  const valid = await adapter.buildFormationReference(USER, { instance: { ...initial, kstarOrigin: origin }, observations: [], recordedAt: AT } as any);
  const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
  const file = kstarRecordPath(USER, adapter.FORMATION_REF_COLLECTION, valid.id);
  for (const bad of [null, {}, { ...origin, requestId: '../escape' }, { ...origin, runtimeSessionId: '' },
    { ...origin, sourceRevision: 'short' }, { ...origin, projectionId: 'foreign:projection' }, { ...origin, requestId: 'req-foreign' },
    { ...origin, grant: true }, { ...origin, runtimeRunId: 'run-guessed' }]) {
    expect(contract.validateExecutionInstance({ ...initial, kstarOrigin: bad }).ok).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ ...valid, kstarOrigin: bad }));
    expect(await adapter.loadFormationReference(USER, valid.referenceId)).toMatchObject({ ok: false, reason: 'reference_unreadable' });
  }
});

it.each(['missing', 'foreign-task', 'foreign-requirement', 'foreign-projection', 'valid'])('checks optional durable forecast membership: %s', async kind => {
  const f = await hostOriginFixture();
  const id = 'forecast-host';
  await f.kstar.replaceKstarRequirement(USER, { ...f.requirement, forecastId: id });
  await f.tasks.updateCogSeedTask(USER, f.task.taskId, row => ({ ...row, kstarForecastId: id }));
  if (kind !== 'missing') await f.recall.writeRecallJsonRecord(USER, 'world-model-forecasts', id, {
    schemaVersion: 1, id, ownerId: USER, taskRunId: kind === 'foreign-task' ? 'kst-other' : f.kt.id,
    requirementId: kind === 'foreign-requirement' ? 'ksreq-other' : f.requirement.id,
    projectionId: kind === 'foreign-projection' ? 'proj-other' : f.projection.id,
    input: { taskRunId: f.kt.id, task: f.requirement.goalText }, forecast: { selectedCandidateId: 'synthetic-choice', candidates: [] }, createdAt: AT,
  });
  const origin = await (await originModule()).resolveHostExecutionOrigin(USER, f.stale);
  if (kind === 'valid') expect(origin?.forecastId).toBe(id);
  else expect(origin).toBeUndefined();
});

it.each([false, true])('freezes initial origin presence=%s across a later source revision and start replay', async present => {
  const f = await hostOriginFixture();
  const host = await originModule();
  const firstOrigin = await host.resolveHostExecutionOrigin(USER, f.task);
  expect(firstOrigin).toBeDefined();
  const service = await execution();
  const input = { taskId: f.task.taskId, requestId: f.task.requestId, runtimeSessionId: f.task.runtimeSessionId, route: 'joint-v1' as const };
  const first = await service.startOrdinaryInstance(USER, { ...input, ...(present ? { kstarOrigin: firstOrigin } : {}) });
  await f.kstar.replaceKstarRequirement(USER, { ...f.requirement, goalText: 'A changed real source.' });
  const changed = await host.resolveHostExecutionOrigin(USER, f.task);
  expect(changed?.sourceRevision).not.toBe(firstOrigin?.sourceRevision);
  expect(await service.startOrdinaryInstance(USER, { ...input, kstarOrigin: changed })).toEqual(first);
  expect(await host.validateHostExecutionOrigin(USER, f.task, firstOrigin)).toBe(false);
});

it('keeps a valid explicit historical run override at start and capture', async () => {
  const service = await execution();
  const instance = await service.startOrdinaryInstance(USER, { taskId: 'cogseed-task-historical', requestId: 'req-historical',
    runId: 'historical-safe-run', route: 'joint-v1' });
  const capture = await (await formation()).captureFormationForRun(USER, { taskId: instance.taskId, requestId: 'req-historical',
    runId: instance.runId }, { now: () => AT });
  expect(capture.referenceId).toBe(`fref:${instance.instanceId}`);
  expect(capture.status).toBe('held');
});

it.each(['req-host-r1', 'req-' + 'x'.repeat(188)])('retains exact origin through repeated supersede at raw-id boundary %s', async requestId => {
  const f = await hostOriginFixture(requestId);
  const origin = await (await originModule()).resolveHostExecutionOrigin(USER, f.task);
  expect(origin).toBeDefined();
  const service = await execution();
  let current = await service.startOrdinaryInstance(USER, { taskId: f.task.taskId, requestId,
    runtimeSessionId: f.task.runtimeSessionId, route: 'joint-v1', kstarOrigin: origin });
  for (let n = 1; n <= 11; n++) {
    current = await service.supersedeWithForecast(USER, { current, forecast: { schemaVersion: 1, expectedActions: [],
      assertions: [], horizon: { kind: 'task', ref: 'task' } } });
    expect(current.instanceId).toMatch(/^[A-Za-z0-9_-]{1,200}$/);
    expect(current.forecast.id).toMatch(/^[A-Za-z0-9_-]{1,200}$/);
    expect(current.kstarOrigin).toEqual(origin);
  }
  const adapter = await formation();
  const ref = await adapter.buildFormationReference(USER, { instance: current, observations: [], recordedAt: AT });
  const loaded = await adapter.loadFormationReference(USER, ref.referenceId);
  expect(loaded.ok && loaded.value.reference.kstarOrigin).toEqual(origin);
});

it('preserves origin-less instance/reference bytes and original hash', async () => {
  const service = await execution();
  const initial = await service.startOrdinaryInstance(USER, { taskId: 'legacy-task', requestId: 'legacy-request', route: 'joint-v1' });
  const contract = await import('../../../../src/main/features/kstar/execution-contract');
  expect(contract.validateExecutionInstance(initial)).toEqual({ ok: true, value: initial });
  expect(initial).not.toHaveProperty('kstarOrigin');
  const adapter = await formation();
  const reference = await adapter.buildFormationReference(USER, { instance: initial, observations: [], recordedAt: AT });
  const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
  const file = kstarRecordPath(USER, adapter.FORMATION_REF_COLLECTION, reference.id);
  const bytes = fs.readFileSync(file);
  const loaded = await adapter.loadFormationReference(USER, reference.referenceId);
  expect(loaded.ok && loaded.value.reference).toEqual(reference);
  expect(loaded.ok && digest(loaded.value.reference)).toBe(digest(reference));
  expect(loaded.ok && loaded.value.reference).not.toHaveProperty('kstarOrigin');
  expect(fs.readFileSync(file)).toEqual(bytes);
  // Captured before production edits (task2b2a-red1.log).
  expect(digest(initial)).toBe('86a517deaa020b998c64caa52f87cb748c44358bcbecb58241c3b03779974fa9');
  expect(digest(reference)).toBe('af1a55bc57fa88f71a0a4e4a3f4337ff896209d0c0eb067ed3dca3e98413609d');
  expect(createHash('sha256').update(bytes).digest('hex')).toBe('da74eadb65e105c99ad00392652b0e546d624cb8fd428e7ddbe2d159bdc663e1');
});

// SPEC r2 regressions: real reference storage and reachable lineage boundaries.
it('SPEC-r2 S1 round-trips unknown observation reasons without weakening the live envelope', async () => {
  const service = await execution();
  const instance = await service.startOrdinaryInstance(USER, { taskId: 'unknown-task', requestId: 'req-unknown', route: 'joint-v1' });
  const contract = await import('../../../../src/main/features/kstar/execution-contract');
  const observation = { schemaVersion: 1 as const, observationId: 'obs-unknown', traceId: instance.traceId,
    taskId: instance.taskId, runId: instance.runId, instanceId: instance.instanceId, actionRef: 'action-unknown',
    kind: 'settled' as const, sequence: 1, at: AT, outcome: 'unknown' as const, reasonCode: 'readback_unavailable' };
  expect(contract.validateObservationEnvelope(observation).ok).toBe(true);
  const adapter = await formation();
  const reference = await adapter.buildFormationReference(USER, { instance, observations: [observation], recordedAt: AT });
  expect(reference.observationRefs[0]).toHaveProperty('reasonCode', observation.reasonCode);
  expect(await adapter.loadFormationReference(USER, reference.referenceId)).toMatchObject({ ok: true, value: { reference } });
  expect(await adapter.buildFormationReference(USER, { instance, observations: [observation], recordedAt: AT })).toEqual(reference);
  await expect(adapter.buildFormationReference(USER, { instance, observations: [{ ...observation, reasonCode: 'different' }], recordedAt: AT }))
    .rejects.toThrow(/conflict/);
});

it('SPEC-r2 S1 reads historical unknown reference absence with exact bytes/hash and rejects malformed look-alikes', async () => {
  const service = await execution();
  const instance = await service.startOrdinaryInstance(USER, { taskId: 'legacy-unknown-task', requestId: 'req-legacy-unknown', route: 'joint-v1' });
  const adapter = await formation();
  const base = await adapter.buildFormationReference(USER, { instance, observations: [], recordedAt: AT });
  // Exact historical reduced schema: old builder omitted the original reason.
  const ref = { observationId: 'obs-old-unknown', actionRef: 'old-action', kind: 'settled', sequence: 1, at: AT, outcome: 'unknown' };
  const historical = { ...base, observationRefs: [ref] };
  const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
  const file = kstarRecordPath(USER, adapter.FORMATION_REF_COLLECTION, base.id);
  const bytes = JSON.stringify(historical, null, 2) + '\n';
  fs.writeFileSync(file, bytes);
  const { formationReferenceHash } = await import('../../../../src/main/features/kstar/formation-submission-store');
  const hash = formationReferenceHash(historical as any);
  const loaded = await adapter.loadFormationReference(USER, base.referenceId);
  expect(loaded.ok && loaded.value.reference).toEqual(historical);
  expect(loaded.ok && formationReferenceHash(loaded.value.reference)).toBe(hash);
  expect(loaded.ok && loaded.value.reference.observationRefs[0]).not.toHaveProperty('reasonCode');
  expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  const contract = await import('../../../../src/main/features/kstar/execution-contract');
  expect(contract.validateObservationEnvelope({ ...ref, schemaVersion: 1, traceId: instance.traceId,
    taskId: instance.taskId, runId: instance.runId, instanceId: instance.instanceId }).ok).toBe(false);
  for (const change of [{ reasonCode: '' }, { reasonCode: null }, { kind: 'intent' }, { kind: 'verified' },
    { sequence: -1 }, { evidenceRefs: [123] }, { outcome: 'ok' }, { grant: true }]) {
    fs.writeFileSync(file, JSON.stringify({ ...historical, observationRefs: [{ ...ref, ...change }] }));
    expect(await adapter.loadFormationReference(USER, base.referenceId)).toMatchObject({ ok: false, reason: 'reference_unreadable' });
  }
});

it('SPEC-r2 S2 requires the exact initial raw request and a consecutive owning predecessor in both parsers', async () => {
  const f = await hostOriginFixture('req-host-r1');
  const origin = (await (await originModule()).resolveHostExecutionOrigin(USER, f.task))!;
  const service = await execution();
  const initial = await service.startOrdinaryInstance(USER, { taskId: f.task.taskId, requestId: f.task.requestId,
    runtimeSessionId: f.task.runtimeSessionId, route: 'joint-v1', kstarOrigin: origin });
  const contract = await import('../../../../src/main/features/kstar/execution-contract');
  const adapter = await formation();
  const initialRef = await adapter.buildFormationReference(USER, { instance: initial, observations: [], recordedAt: AT });
  const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
  const file = kstarRecordPath(USER, adapter.FORMATION_REF_COLLECTION, initialRef.id);
  const foreign = { ...origin, requestId: 'req-host' };
  expect(contract.validateExecutionInstance({ ...initial, kstarOrigin: foreign }).ok).toBe(false);
  fs.writeFileSync(file, JSON.stringify({ ...initialRef, kstarOrigin: foreign }));
  expect(await adapter.loadFormationReference(USER, initialRef.referenceId)).toMatchObject({ ok: false, reason: 'reference_unreadable' });
  const first = await service.supersedeWithForecast(USER, { current: initial, forecast: { schemaVersion: 1,
    expectedActions: [], assertions: [], horizon: { kind: 'task', ref: 'task' } } });
  const second = await service.supersedeWithForecast(USER, { current: first, forecast: { schemaVersion: 1,
    expectedActions: [], assertions: [], horizon: { kind: 'task', ref: 'task' } } });
  const validRef = await adapter.buildFormationReference(USER, { instance: second, observations: [], recordedAt: AT });
  expect(contract.validateExecutionInstance(second).ok).toBe(true);
  expect((await adapter.loadFormationReference(USER, validRef.referenceId)).ok).toBe(true);
  const secondFile = kstarRecordPath(USER, adapter.FORMATION_REF_COLLECTION, validRef.id);
  for (const predecessor of [undefined, initial.instanceId, second.instanceId, 'inst-req-foreign-r1', second.instanceId + '-r3']) {
    expect(contract.validateExecutionInstance({ ...second, supersedesInstanceId: predecessor }).ok).toBe(false);
    fs.writeFileSync(secondFile, JSON.stringify({ ...validRef, supersedesInstanceId: predecessor }));
    expect(await adapter.loadFormationReference(USER, validRef.referenceId)).toMatchObject({ ok: false, reason: 'reference_unreadable' });
  }
});

it('SPEC-r2 S3 projects base195 revision1000 and continues exact bounded lineage without a thousand writes', async () => {
  const requestId = 'req-' + 'x'.repeat(186);
  const f = await hostOriginFixture(requestId);
  const origin = (await (await originModule()).resolveHostExecutionOrigin(USER, f.task))!;
  const service = await execution();
  const initial = await service.startOrdinaryInstance(USER, { taskId: f.task.taskId, requestId,
    runtimeSessionId: f.task.runtimeSessionId, route: 'joint-v1', kstarOrigin: origin });
  expect(initial.instanceId).toHaveLength(195);
  const { executionInstanceRevisionIdentity } = await import('../../../../src/main/util/execution-identity');
  for (const n of [1n, 999n, 1000n, 10000n, 10n ** 200n]) {
    const projected = executionInstanceRevisionIdentity(initial.instanceId, n);
    expect(projected).toMatch(/^[A-Za-z0-9_-]{1,200}$/);
    expect(executionInstanceRevisionIdentity(initial.instanceId, n)).toBe(projected);
    if (n <= 999n) expect(projected).toBe(initial.instanceId + '-r' + n);
    else expect(projected).toBe('inst-h' + createHash('sha256').update(initial.instanceId + '-r' + n).digest('hex'));
  }
  const contract = await import('../../../../src/main/features/kstar/execution-contract');
  const store = await import('../../../../src/main/features/kstar/execution-instance-store');
  // Reachable deterministic revisions: skip intermediate production writes only.
  const r998 = { ...initial, instanceId: initial.instanceId + '-r998', taskRevision: initial.instanceId + '-rev-998',
    supersedesInstanceId: initial.instanceId + '-r997' };
  const r999 = { ...initial, instanceId: initial.instanceId + '-r999', taskRevision: initial.instanceId + '-rev-999',
    supersedesInstanceId: r998.instanceId };
  expect(contract.validateExecutionInstance(r998).ok).toBe(true);
  expect(contract.validateExecutionInstance(r999).ok).toBe(true);
  await store.activateExecutionInstance(USER, { instance: r998, expectedActiveInstanceId: initial.instanceId });
  await store.activateExecutionInstance(USER, { instance: r999, expectedActiveInstanceId: r998.instanceId });
  let current = r999;
  for (let n = 1000; n <= 1001; n++) {
    current = await service.supersedeWithForecast(USER, { current, forecast: { schemaVersion: 1,
      expectedActions: [], assertions: [], horizon: { kind: 'task', ref: 'task' } } });
    expect(current.instanceId).toMatch(/^[A-Za-z0-9_-]{1,200}$/);
    expect(current.forecast.id).toMatch(/^[A-Za-z0-9_-]{1,200}$/);
    expect(current.kstarOrigin).toEqual(origin);
    expect(contract.validateExecutionInstance(current).ok).toBe(true);
  }
  const adapter = await formation();
  const reference = await adapter.buildFormationReference(USER, { instance: current, observations: [], recordedAt: AT });
  expect(await adapter.loadFormationReference(USER, reference.referenceId)).toMatchObject({ ok: true, value: { reference } });
});

// Old builder projection, persisted once via the actual immutable owner store.
async function storedLegacyReplay(name: string) {
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const task = (await tasks.createCogSeedTask(USER, { requestId: 'req-' + name, task: 'Synthetic legacy reference replay.', executionRoute: 'joint-v1' })).task;
  await tasks.updateCogSeedTask(USER, task.taskId, row => ({ ...row, status: 'running' }));
  const instance = await (await execution()).startOrdinaryInstance(USER, { taskId: task.taskId, requestId: task.requestId, route: 'joint-v1' });
  const observations = [];
  const { appendObservation } = await import('../../../../src/main/features/kstar/observation-service');
  for (const fact of [
    { kind: 'intent' as const, sequence: 1 },
    { kind: 'settled' as const, sequence: 2, outcome: 'unknown' as const, reasonCode: 'readback_pending' },
    { kind: 'settled' as const, sequence: 3, outcome: 'ok' as const, receiptRef: 'receipt-resolved', reasonCode: 'readback_resolved' },
  ]) {
    const result = await appendObservation(USER, { schemaVersion: 1, traceId: instance.traceId, taskId: instance.taskId,
      runId: instance.runId, instanceId: instance.instanceId, actionRef: 'action-readback', at: AT, ...fact });
    expect(result.status).toBe('added');
    observations.push(result.observation);
  }
  const adapter = await formation();
  const legacy = { schemaVersion: 1 as const, ownerId: USER, id: adapter.formationRecordIdForInstance(instance.instanceId),
    referenceId: adapter.formationReferenceId(instance.instanceId), source: 'kstar_formation' as const, writeLimit: 'draft_only' as const,
    instanceId: instance.instanceId, traceId: instance.traceId, taskId: instance.taskId, runId: instance.runId,
    taskRevision: instance.taskRevision, binding: instance.binding, knowledgeRefs: instance.knowledgeRefs,
    situationRef: instance.situationRef, taskSpecRef: instance.taskSpecRef, policyVersion: instance.policyVersion, budgetRef: instance.budgetRef,
    observationRefs: observations.map(({ schemaVersion, traceId, taskId, runId, instanceId, reasonCode, ...ref }) => ref),
    evidenceRefs: ['receipt-resolved'], recordedAt: AT };
  const { writeKstarJsonRecord } = await import('../../../../src/main/features/kstar/episode-store');
  await writeKstarJsonRecord(USER, adapter.FORMATION_REF_COLLECTION, legacy);
  const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
  const file = kstarRecordPath(USER, adapter.FORMATION_REF_COLLECTION, legacy.id);
  const bytes = fs.readFileSync(file);
  const { formationReferenceHash } = await import('../../../../src/main/features/kstar/formation-submission-store');
  return { tasks, task, instance, observations, adapter, legacy, file, bytes, hash: formationReferenceHash(legacy) };
}

it('SPEC-r3 replays the stored historical projection of the same facts and rejects other conflicts or malformed bodies', async () => {
  const f = await storedLegacyReplay('legacy-replay');
  const { formationReferenceHash } = await import('../../../../src/main/features/kstar/formation-submission-store');
  const input = { instance: f.instance, observations: f.observations, recordedAt: AT };
  expect(await f.adapter.loadFormationReference(USER, f.legacy.referenceId)).toMatchObject({ ok: true, value: { reference: f.legacy } });
  for (let n = 0; n < 2; n++) {
    const replay = await f.adapter.buildFormationReference(USER, input);
    expect(replay).toEqual(f.legacy);
    expect(formationReferenceHash(replay)).toBe(f.hash);
    expect(replay.observationRefs[1]).not.toHaveProperty('reasonCode');
    expect(replay.observationRefs[2]).not.toHaveProperty('reasonCode');
    expect(fs.readFileSync(f.file)).toEqual(f.bytes);
  }
  for (const changed of [
    { ...input, evidenceRefs: ['other-evidence'] },
    { ...input, instance: { ...f.instance, taskRevision: 'different-revision' } },
    { ...input, recordedAt: '2026-11-13T00:00:00.000Z' },
    { ...input, observations: f.observations.map((o, n) => n === 2 ? { ...o, receiptRef: 'different-receipt' } : o) },
    { ...input, observations: f.observations.map((o, n) => n === 1 ? { ...o, actionRef: 'foreign-action' } : o) },
    { ...input, observations: f.observations.slice(1) },
  ]) {
    await expect(f.adapter.buildFormationReference(USER, changed)).rejects.toThrow(/conflict/);
    expect(fs.readFileSync(f.file)).toEqual(f.bytes);
  }
  for (const broken of [{ ...f.legacy, unsupported: true }, { ...f.legacy, ownerId: 'foreign-owner' },
    { ...f.legacy, observationRefs: f.legacy.observationRefs.map((ref, n) => n === 1 ? { ...ref, reasonCode: '' } : ref) }]) {
    fs.writeFileSync(f.file, JSON.stringify(broken));
    const brokenBytes = fs.readFileSync(f.file);
    await expect(f.adapter.buildFormationReference(USER, input)).rejects.toThrow();
    expect(fs.readFileSync(f.file)).toEqual(brokenBytes);
  }
});

it('SPEC-r3 recovers pending capture from a historical reference and original quota receipt without redispatch', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-12T23:59:59Z'));
  try {
    const f = await storedLegacyReplay('legacy-recovery');
    const { updateRecallCaptureSettings } = await import('../../../../src/main/features/recall/capture-settings');
    await updateRecallCaptureSettings(USER, { enabled: false, kstarDraftsEnabled: true });
    const { transitionCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/lifecycle');
    await transitionCogSeedTask(USER, f.task.taskId, 'completed');
    expect((await f.tasks.readCogSeedTask(USER, f.task.taskId))?.formationCapture?.status).toBe('pending');
    const receiver = await import('../../../../src/main/features/kstar/formation-receiver');
    const factory = receiver.createProductionFormationDeps;
    const deps = factory(USER);
    const { readCurrentAuthorization } = await import('../../../../src/main/features/kstar/authorization-adapter');
    const authorization = await readCurrentAuthorization(USER, { ...deps.authorizationDeps, source: 'kstar_formation' });
    const result = await f.adapter.submitFormationDraft(USER, { referenceId: f.legacy.referenceId, authorization }, {
      ...deps, enqueueDraftAtomically: async proposal => { await deps.enqueueDraftAtomically!(proposal); throw new Error('synthetic lost response'); },
    });
    expect(result).toMatchObject({ status: 'pending', reasons: expect.arrayContaining(['submission_unknown']) });
    const before = await receiver.readProductionFormationDrafts(USER);
    expect(before).toHaveLength(1);
    expect(before[0].receipt).toMatchObject({ referenceId: f.legacy.referenceId, idempotencyKey: f.legacy.referenceId, referenceHash: f.hash });
    const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
    const ledgerFile = kstarRecordPath(USER, 'formation-intake', 'day-2026-11-12');
    const ledgerBytes = fs.readFileSync(ledgerFile);
    vi.setSystemTime(new Date('2026-11-13T00:00:01Z'));
    const dispatch = vi.fn();
    vi.spyOn(receiver, 'createProductionFormationDeps').mockImplementation(uid => {
      const real = factory(uid);
      return { ...real, enqueueDraftAtomically: async proposal => { dispatch(); return real.enqueueDraftAtomically!(proposal); } };
    });
    const { reconcileProductionFormationCapture } = await import('../../../../src/main/features/kstar/formation-recovery');
    await reconcileProductionFormationCapture(USER, f.task.taskId);
    await reconcileProductionFormationCapture(USER, f.task.taskId);
    expect((await f.tasks.readCogSeedTask(USER, f.task.taskId))?.formationCapture).toMatchObject({ status: 'built', referenceId: f.legacy.referenceId, reasons: ['existing'] });
    expect(dispatch).not.toHaveBeenCalled();
    expect(await receiver.readProductionFormationDrafts(USER)).toEqual(before);
    expect(await receiver.readProductionFormationDrafts(USER, '2026-11-13')).toHaveLength(0);
    expect(fs.readFileSync(ledgerFile)).toEqual(ledgerBytes);
    expect(fs.readFileSync(f.file)).toEqual(f.bytes);
    const { readFormationSubmission } = await import('../../../../src/main/features/kstar/formation-submission-store');
    expect(await readFormationSubmission(USER, f.legacy.referenceId)).toMatchObject({ phase: 'accepted', referenceHash: f.hash,
      idempotencyKey: f.legacy.referenceId, draftId: before[0].receipt.draftId });
  } finally { vi.useRealTimers(); }
});

it.each(['tool-error', 'unmatched-call', 'journal-only', 'success', 'success-no-origin', 'foreign-receipt', 'missing-source', 'replay-error'])(
  'QUALITY-Q1 binds owned continuation observations, intent, capture and replay: %s', async mode => {
    const f = await hostOriginFixture();
    await f.kstar.replaceConversationTaskState(USER, { ...f.kstar.createInitialConversationTaskState(USER, f.task.conversationId!),
      currentTaskId: f.kt.id, currentRequirementId: f.requirement.id });
    const originalRequest = 'req-quality-original';
    const resumeRequest = 'req-quality-resume';
    let calls = 0;
    const runtime = { async *run(_uid: string, input: any) {
      calls++;
      if (calls === 1) throw new Error('synthetic initial worker exit before tools');
      const base = { request_id: input.request_id, runtime_session_id: input.runtime_session_id };
      const { appendRuntimeIntent } = await import('../../../../src/main/features/cogseed_runtime/kernel/intent-journal');
      if (mode === 'journal-only') await appendRuntimeIntent(USER, { requestId: input.request_id,
        runtimeSessionId: input.runtime_session_id, actionRef: 'worker-only-intent', toolName: 'write_file', sequence: 1 });
      for (const foreign of [{ ...base, request_id: originalRequest }, { ...base, runtime_session_id: 'mruntime-foreign' }]) {
        yield { type: 'event', ...foreign, metadata: { kernel_event: 'tool_call', id: 'foreign-call', name: 'write_file' } };
        yield { type: 'event', ...foreign, metadata: { kernel_event: 'tool_result', id: 'foreign-call', name: 'write_file', isError: false } };
        yield { type: 'result', ...foreign, status: 'completed', text: 'Foreign success.', metadata: { runtime_run_id: 'run_foreign-resume' } };
      }
      if (['tool-error', 'success', 'success-no-origin', 'unmatched-call', 'replay-error'].includes(mode)) {
        await appendRuntimeIntent(USER, { requestId: input.request_id, runtimeSessionId: input.runtime_session_id,
          actionRef: 'resume-call', toolName: 'write_file', sequence: 1 });
        yield { type: 'event', ...base, metadata: { kernel_event: 'tool_call', id: 'resume-call', name: 'write_file' } };
        if (mode !== 'unmatched-call') yield { type: 'event', ...base,
          metadata: { kernel_event: 'tool_result', id: 'resume-call', name: 'write_file', isError: mode === 'tool-error' || (mode === 'replay-error' && calls === 3) } };
      }
      if (mode === 'replay-error' && calls === 2) throw new Error('synthetic resume crash after recorded successful receipt');
      yield { type: 'result', ...base, status: 'completed', text: 'Owned resumed result.', metadata: { runtime_run_id: 'run_owned-resume' } };
    }, async shutdown() {} };
    const receiver = await import('../../../../src/main/features/kstar/formation-receiver');
    const factory = receiver.createProductionFormationDeps;
    const receive = vi.fn();
    // The successful path loses the published intake response: boot/manual
    // reconciliation must keep the same continuation reference/hash/quota row.
    let loseResponse = true;
    if (mode === 'success') {
      await (await import('../../../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(USER, { kstarDraftsEnabled: true });
      vi.spyOn(receiver, 'createProductionFormationDeps').mockImplementation(uid => {
        const deps = factory(uid);
        return { ...deps, enqueueDraftAtomically: async input => {
          receive(); const result = await deps.enqueueDraftAtomically!(input);
          if (loseResponse) throw new Error('synthetic lost continuation intake response');
          return result;
        } };
      });
    }
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const controller = createCogSeedRuntimeController({ runtime, projectTaskEvent: vi.fn(async () => undefined) } as any);
    controllers.push(controller);
    const noErrors = { id: 'no-errors', source: 'tool_receipt', selector: 'run.tool.errors', operator: 'equals', expected: { kind: 'exact', value: 0 } };
    const receipt = { id: 'owned-receipt', source: 'tool_receipt', selector: 'run.tool.receipts', operator: 'equals', expected: { kind: 'exact', value: 1 } };
    const task = await controller.startCogSeedTask(USER, { requestId: originalRequest, task: 'Synthetic continuation source.',
      conversationId: mode === 'success-no-origin' ? undefined : f.task.conversationId, executionRoute: 'joint-v1', acceptance: [noErrors, ...(['success', 'success-no-origin', 'foreign-receipt'].includes(mode) ? [receipt] : [])] });
    await controller.waitForTaskTurn(USER, task.taskId);
    expect((await f.tasks.readCogSeedTask(USER, task.taskId))?.status).toBe('recoverable');
    const service = await execution();
    const store = await import('../../../../src/main/features/kstar/execution-instance-store');
    const original = (await store.readActiveExecutionInstance(USER, service.executionRunIdForRequest(originalRequest)))!.instance;
    if (mode === 'success-no-origin') expect(original.kstarOrigin).toBeUndefined();
    else expect(original.kstarOrigin?.requestId).toBe(originalRequest);
    const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
    const originalFile = kstarRecordPath(USER, store.INSTANCE_COLLECTION, original.instanceId);
    const originalBytes = fs.readFileSync(originalFile);
    if (mode === 'missing-source') fs.unlinkSync(originalFile);
    await controller.resumeCogSeedTask(USER, task.taskId, { requestId: resumeRequest, continuation: 'Continue with genuine host receipts.' });
    await controller.waitForTaskTurn(USER, task.taskId);
    if (mode === 'replay-error') {
      expect((await f.tasks.readCogSeedTask(USER, task.taskId))?.status).toBe('recoverable');
      await controller.resumeCogSeedTask(USER, task.taskId, { requestId: resumeRequest, continuation: 'Continue with genuine host receipts.' });
      await controller.waitForTaskTurn(USER, task.taskId);
    }
    const final = await f.tasks.readCogSeedTask(USER, task.taskId);
    if (mode === 'missing-source') {
      expect(final?.status).toBe('recoverable');
      expect(calls).toBe(1);
      return;
    }
    const expectedError = mode === 'tool-error' || mode === 'foreign-receipt' || mode === 'replay-error' ? 'kstar_acceptance_not_met' : 'kstar_side_effects_unresolved';
    expect(final?.status).toBe(mode.startsWith('success') ? 'completed' : 'failed');
    if (!mode.startsWith('success')) expect(final?.errorCode).toBe(expectedError);
    expect(final?.runtimeRunId).toBe('run_owned-resume');
    const active = await store.readActiveExecutionInstance(USER, service.executionRunIdForRequest(resumeRequest));
    expect(active?.instance).toMatchObject({ taskId: task.taskId, instanceId: service.executionInstanceIdForRequest(resumeRequest),
      ...(original.kstarOrigin ? { kstarOrigin: original.kstarOrigin } : {}), continuation: { requestId: resumeRequest, sourceRequestId: originalRequest, runtimeSessionId: task.runtimeSessionId } });
    expect(active?.instance.acceptance).toEqual(original.acceptance);
    expect(fs.readFileSync(originalFile)).toEqual(originalBytes);
    const { readInstanceObservations } = await import('../../../../src/main/features/kstar/observation-service');
    expect((await readInstanceObservations(USER, original.instanceId)).observations).toHaveLength(0);
    const facts = (await readInstanceObservations(USER, active!.instance.instanceId)).observations;
    expect(facts.map(o => o.actionRef)).toEqual(mode.startsWith('success') || mode === 'tool-error' ? ['resume-call', 'resume-call'] : mode === 'unmatched-call' ? ['resume-call'] : mode === 'replay-error' ? ['resume-call', 'resume-call', 'resume-call', 'resume-call'] : []);
    if (mode === 'tool-error') expect(facts[1].outcome).toBe('error');
    if (mode === 'replay-error') expect(facts.map(o => o.outcome)).toEqual([undefined, 'ok', undefined, 'error']);
    if (mode === 'success-no-origin') {
      expect(active!.instance.kstarOrigin).toBeUndefined();
      expect(final?.formationCapture).toMatchObject({ requestId: resumeRequest, status: 'held' });
    }
    const adapter = await formation();
    const contract = await import('../../../../src/main/features/kstar/execution-contract');
    expect(contract.validateExecutionInstance(active!.instance).ok).toBe(true);
    if (mode === 'success') {
      const refId = `fref:${active!.instance.instanceId}`;
      expect(final?.formationCapture).toMatchObject({ requestId: resumeRequest, status: 'pending', referenceId: refId });
      const loaded = await adapter.loadFormationReference(USER, refId);
      expect(loaded.ok && loaded.value.reference).toMatchObject({ continuation: active!.instance.continuation,
        kstarOrigin: original.kstarOrigin, observationRefs: facts.map(o => expect.objectContaining({ observationId: o.observationId })) });
      const before = await receiver.readProductionFormationDrafts(USER);
      expect(before).toHaveLength(1);
      expect(before[0].referenceId).toBe(refId);
      const { reconcileProductionFormationCapture } = await import('../../../../src/main/features/kstar/formation-recovery');
      loseResponse = false;
      await reconcileProductionFormationCapture(USER, task.taskId);
      await reconcileProductionFormationCapture(USER, task.taskId);
      expect((await f.tasks.readCogSeedTask(USER, task.taskId))?.formationCapture).toMatchObject({ requestId: resumeRequest, status: 'built', referenceId: refId, reasons: ['existing'] });
      expect(await receiver.readProductionFormationDrafts(USER)).toEqual(before);
      expect(receive).toHaveBeenCalledTimes(1);
      await controller.resumeCogSeedTask(USER, task.taskId, { requestId: resumeRequest, continuation: 'Continue with genuine host receipts.' });
      expect(calls).toBe(2);
      expect(await service.startContinuationInstance(USER, { taskId: task.taskId, requestId: resumeRequest, runtimeSessionId: task.runtimeSessionId })).toEqual(active!.instance);
      for (const bad of [{ requestId: originalRequest, runtimeSessionId: task.runtimeSessionId },
        { requestId: resumeRequest, runtimeSessionId: 'mruntime-foreign' }]) {
        await expect(service.startContinuationInstance(USER, { taskId: task.taskId, ...bad })).rejects.toThrow(/continuation/);
      }
      const terminal = await import('../../../../src/main/features/kstar/execution-terminal-gate');
      expect(await terminal.evaluateRunTerminalGate({ userId: USER, taskId: task.taskId, requestId: originalRequest,
        runId: active!.instance.runId, expectedInstanceId: active!.instance.instanceId, runtimeSessionId: task.runtimeSessionId,
        cancelAccepted: false })).toMatchObject({ override: { code: 'kstar_execution_instance_unavailable' } });
      expect(await adapter.captureFormationForRun(USER, { taskId: task.taskId, requestId: originalRequest,
        runId: active!.instance.runId })).toMatchObject({ status: 'failed', reasons: ['invalid_request'] });
      const ref = loaded.ok && loaded.value.reference;
      const refFile = kstarRecordPath(USER, adapter.FORMATION_REF_COLLECTION, (ref as any).id);
      for (const bad of [{ runId: 'run-foreign' }, { continuation: undefined },
        { kstarOrigin: { ...original.kstarOrigin, requestId: resumeRequest } }]) {
        expect(contract.validateExecutionInstance({ ...active!.instance, ...bad }).ok).toBe(false);
        fs.writeFileSync(refFile, JSON.stringify({ ...ref, ...bad }));
        expect((await adapter.loadFormationReference(USER, refId)).ok).toBe(false);
      }
      for (const bad of [null, {}, { ...active!.instance.continuation, sourceRequestId: resumeRequest },
        { ...active!.instance.continuation, runtimeSessionId: 'mruntime-foreign' },
        { ...active!.instance.continuation, requestId: originalRequest }, { ...active!.instance.continuation, grant: true }]) {
        expect(contract.validateExecutionInstance({ ...active!.instance, continuation: bad }).ok).toBe(false);
        fs.writeFileSync(refFile, JSON.stringify({ ...ref, continuation: bad }));
        expect((await adapter.loadFormationReference(USER, refId)).ok).toBe(false);
      }
    }
  },
);
