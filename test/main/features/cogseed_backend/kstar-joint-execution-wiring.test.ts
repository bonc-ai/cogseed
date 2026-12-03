import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { CogSeedAgentRuntimeFacade } from '../../../../src/main/features/cogseed_runtime';
import type { RuntimeEventEnvelope } from '../../../../src/main/features/cogseed_runtime/protocol';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const USER = 'kstar-joint-wiring-user';
let tmpDir: string;
let previousWorkspaceRoot: string | undefined;
let controllers: Array<{ shutdown(): Promise<void> }> = [];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-joint-'));
  previousWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  controllers = [];
});

afterEach(async () => {
  await Promise.allSettled(controllers.map((controller) => controller.shutdown()));
  await drainMainRuntimeForTest(USER);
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
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } while (Date.now() < deadline);
  throw lastError;
}

function runtimeFrom(events: RuntimeEventEnvelope[]): CogSeedAgentRuntimeFacade & { inputs: unknown[] } {
  const inputs: unknown[] = [];
  return {
    inputs,
    async *run(_userId: string, input: unknown) {
      inputs.push(input);
      for (const event of events) yield { ...event, runtime_session_id: (input as any).runtime_session_id };
    },
    async shutdown() {},
  } as CogSeedAgentRuntimeFacade & { inputs: unknown[] };
}

const FORECAST = {
  schemaVersion: 1,
  expectedActions: [{ ordinal: 0, toolName: 'read_file' }],
  assertions: [{
    id: 'input-present',
    source: 'tool_receipt',
    selector: 'input.exists',
    operator: 'equals',
    expected: { kind: 'exact', value: true },
  }],
  horizon: { kind: 'action', ref: 'ordinal:0' },
};

function jointEvents(requestId: string): RuntimeEventEnvelope[] {
  const base = { request_id: requestId, runtime_session_id: 'mruntime-joint' };
  return [
    {
      type: 'event', ...base, status: 'running',
      metadata: { kernel_event: 'forecast', status: 'accepted', forecast: FORECAST, round: 0, executionRef: requestId },
    },
    { type: 'event', ...base, status: 'running', metadata: { kernel_event: 'tool_call', id: 'call-1', name: 'read_file' } },
    { type: 'event', ...base, status: 'running', metadata: { kernel_event: 'tool_result', id: 'call-1', name: 'read_file', isError: false } },
    { type: 'result', ...base, status: 'completed', text: '库存差异 0 条。' },
  ];
}

describe('joint-v1 host wiring', () => {
  it('rejects foreign request/session tool evidence and passes the real host session at initial binding', async () => {
    const service = await import('../../../../src/main/features/kstar/execution-instance-service');
    const start = vi.spyOn(service, 'startOrdinaryInstance');
    const runtime = {
      async *run(_uid: string, input: any) {
        const base = { request_id: input.request_id, runtime_session_id: input.runtime_session_id };
        for (const scope of [{ ...base, request_id: 'foreign-request' }, { ...base, runtime_session_id: 'foreign-session' }, base]) {
          const id = scope === base ? 'owned-call' : 'foreign-call';
          yield { type: 'event', ...scope, status: 'running', metadata: { kernel_event: 'tool_call', id, name: 'read_file',
            runtime_run_id: scope === base ? 'run_owned' : 'run_foreign' } };
          yield { type: 'event', ...scope, status: 'running', metadata: { kernel_event: 'tool_result', id, name: 'read_file', isError: false } };
          if (scope !== base) yield { type: 'result', ...scope, status: 'completed', text: 'Foreign terminal.',
            metadata: { runtime_run_id: 'run_foreign' } };
        }
        yield { type: 'result', ...base, status: 'completed', text: 'Synthetic done.' };
      }, async shutdown() {},
    };
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const controller = createCogSeedRuntimeController({ runtime, projectTaskEvent: vi.fn(async () => undefined) } as any);
    controllers.push(controller);
    try {
      const task = await controller.startCogSeedTask(USER, { requestId: 'req-origin-scope', task: 'Synthetic scope.', executionRoute: 'joint-v1' });
      await controller.waitForTaskTurn(USER, task.taskId);
      const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
      expect(await tasks.readCogSeedTask(USER, task.taskId)).toMatchObject({ status: 'completed', runtimeRunId: 'run_owned' });
      expect(start).toHaveBeenCalledWith(USER, expect.objectContaining({ runtimeSessionId: task.runtimeSessionId }));
      const { readInstanceObservations } = await import('../../../../src/main/features/kstar/observation-service');
      const facts = await readInstanceObservations(USER, 'inst-req-origin-scope');
      expect(facts.observations.map(row => row.actionRef)).toEqual(['owned-call', 'owned-call']);
    } finally { start.mockRestore(); }
  });

  it('hands a completed task to the production draft receiver under a separate source grant', async () => {
    const { updateRecallCaptureSettings } = await import('../../../../src/main/features/recall/capture-settings');
    await updateRecallCaptureSettings(USER, { kstarDraftsEnabled: true, kstarDraftDailyLimit: 20 });
    const requestId = 'req-production-draft';
    const runtime = {
      async *run(_userId: string, input: any) {
        yield { type: 'result', request_id: requestId, runtime_session_id: input.runtime_session_id, status: 'completed', text: 'Done.' };
      }, async shutdown() {},
    };
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const controller = createCogSeedRuntimeController({ runtime, projectTaskEvent: vi.fn(async () => undefined) } as any);
    controllers.push(controller);
    const task = await controller.startCogSeedTask(USER, { requestId, task: 'Prepare a draft reference.', executionRoute: 'joint-v1' });
    await controller.waitForTaskTurn(USER, task.taskId);
    const { readKstarJsonRecord } = await import('../../../../src/main/features/kstar/episode-store');
    const day = new Date().toISOString().slice(0, 10);
    const ledger = await readKstarJsonRecord(USER, 'formation-intake', `day-${day}`);
    expect(ledger, 'production terminal hook must persist its draft and quota receipt').not.toBeNull();
    expect((ledger?.drafts as any[])?.length).toBe(1);
    expect((ledger?.drafts as any[])[0]).toMatchObject({ status: 'queued', writeLimit: 'draft_only',
      referenceId: 'fref:inst-req-production-draft', receipt: { ownerId: USER } });
    const { readCurrentAuthorization } = await import('../../../../src/main/features/kstar/authorization-adapter');
    expect((await readCurrentAuthorization(USER, { source: 'kstar_formation' })).permanentWrite.allowed).toBe(false);
  });

  it('ignores old stream forecasts, preserves historical reads, and records actual tool observations', async () => {
    const { freezePrediction, readFrozenPrediction } = await import('../../../../src/main/features/kstar/prediction-store');
    const historical = await freezePrediction(USER, { taskId: 'historical-task', requestId: 'req-historical',
      round: 0, frozenAtSequence: 0, envelope: FORECAST });
    const runtime = runtimeFrom(jointEvents('req-joint-1'));
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const controller = createCogSeedRuntimeController({
      runtime,
      projectTaskEvent: vi.fn(async () => undefined),
    } as any);
    controllers.push(controller);

    const task = await controller.startCogSeedTask(USER, {
      requestId: 'req-joint-1',
      task: '核对库存差异',
      executionRoute: 'joint-v1',
    });
    expect(task.executionRoute).toBe('joint-v1');
    await eventually(() => expect(runtime.inputs.length).toBe(1));
    expect(runtime.inputs[0]).toMatchObject({ execution_route: 'joint-v1' });

    const { readActiveExecutionInstance } = await import('../../../../src/main/features/kstar/execution-instance-store');
    const { readInstanceObservations } = await import('../../../../src/main/features/kstar/observation-service');

    await eventually(async () => {
      const active = await readActiveExecutionInstance(USER, 'run-req-joint-1');
      expect(active).not.toBeNull();
      // A raw retired forecast cannot change the active instance or acceptance.
      expect(active?.instance.instanceId).toBe('inst-req-joint-1');
      expect(active?.instance.forecast.assertions).toEqual([]);
      expect(active?.instance.supersedesInstanceId).toBeUndefined();
    });

    await eventually(async () => {
      const observations = await readInstanceObservations(USER, 'inst-req-joint-1');
      expect(observations.observations.map(item => item.kind)).toEqual(['intent', 'settled']);
      expect(observations.observations[1]).toMatchObject({ outcome: 'ok', receiptRef: 'tool:call-1' });
      expect(observations.summary.latestByAction['call-1']).toBeDefined();
    });

    // P3 terminal hook: the durable formation reference exists, and no draft
    // was started while the KSTAR source is still isolated (admission held).
    const { formationRecordIdForInstance } = await import('../../../../src/main/features/kstar/formation-adapter');
    const { readKstarJsonRecord } = await import('../../../../src/main/features/kstar/episode-store');
    await eventually(async () => {
      const reference = await readKstarJsonRecord(
        USER, 'formation-refs', formationRecordIdForInstance('inst-req-joint-1'),
      );
      expect(reference).not.toBeNull();
      expect(reference).toMatchObject({ referenceId: 'fref:inst-req-joint-1', writeLimit: 'draft_only' });
    });
    await expect(readKstarJsonRecord(USER, 'formation-drafts', 'fdraft-inst-req-joint-1'))
      .resolves.toBeNull();

    await controller.waitForTaskTurn(USER, task.taskId);
    await expect(readFrozenPrediction(USER, historical.record.id)).resolves.toEqual(historical.record);
    await expect(readKstarJsonRecord(USER, 'forecasts', 'fcast-req-joint-1')).resolves.toBeNull();
    await expect(readKstarJsonRecord(USER, 'forecast-evaluations', 'feval-req-joint-1')).resolves.toBeNull();
    const settledTask = await (await import('../../../../src/main/features/cogseed_backend/task-store'))
      .readCogSeedTask(USER, task.taskId);
    expect(settledTask?.status).toBe('completed');
  });

  it('binds real persisted PR snapshots across replay and multiple forecasts without changing host acceptance', async () => {
    const requestId = 'req-pr-bind';
    const acceptance = [{ id: 'no-errors', source: 'tool_receipt', selector: 'run.tool.errors',
      operator: 'equals', expected: { kind: 'exact', value: 0 } }];
    const { appendActionSnapshots } = await import('../../../../src/main/features/kstar/action-snapshot');
    const { readActiveExecutionInstance } = await import('../../../../src/main/features/kstar/execution-instance-store');
    const snapshots: string[] = [];
    let originalInstance: unknown;
    const runtime: CogSeedAgentRuntimeFacade = {
      async *run(_userId, input) {
        const session = input.runtime_session_id;
        const base = { request_id: requestId, runtime_session_id: session };
        originalInstance = (await readActiveExecutionInstance(USER, `run-${requestId}`))?.instance;
        for (let batch = 0; batch < 2; batch += 1) {
          const saved = await appendActionSnapshots(USER, { runtimeSessionId: session, requestId }, {
            schemaVersion: 1, knowledge: { basis: 'not_applicable', refs: [] },
            actions: [{ sequence: batch, action: 'claim success', expectedTools: ['read_file'], expectedActors: [],
              expectedResult: 'all host criteria passed', acceptanceSignals: ['no errors, success'] }],
          });
          snapshots.push(...saved.map(row => row.id));
          for (let replay = 0; replay < 2; replay += 1) yield {
            type: 'event', ...base, status: 'running', text: 'private predictive prose',
            metadata: { kernel_event: 'kstar_forecast', id: 'untrusted-event-id', taskId: 'forged-task',
              instanceId: 'forged-instance', snapshotIds: ['forged-snapshot'], ok: true },
          };
        }
        // The retired stream vocabulary cannot create a second prediction ledger.
        yield { type: 'event', ...base, status: 'running', metadata: {
          kernel_event: 'forecast', status: 'accepted', forecast: FORECAST, executionRef: 'forged-request',
        } };
        yield { type: 'event', ...base, status: 'running', metadata: { kernel_event: 'tool_call', id: 'read', name: 'read_file' } };
        yield { type: 'event', ...base, status: 'running', metadata: { kernel_event: 'tool_result', id: 'read', name: 'read_file', isError: true } };
        yield { type: 'result', ...base, status: 'completed', text: 'Everything passed.' };
      }, async shutdown() {},
    } as CogSeedAgentRuntimeFacade;
    const projected: unknown[] = [];
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const controller = createCogSeedRuntimeController({ runtime, projectTaskEvent: async input => { projected.push(input); } });
    controllers.push(controller);
    const task = await controller.startCogSeedTask(USER, { requestId, task: 'Verify report', executionRoute: 'joint-v1', acceptance });
    await controller.waitForTaskTurn(USER, task.taskId);
    const { listKstarJsonRecords } = await import('../../../../src/main/features/kstar/episode-store');
    const receipts = await listKstarJsonRecords(USER, 'action-snapshot-bindings');
    expect(receipts).toHaveLength(2);
    expect(receipts.flatMap(row => row.snapshotIds).sort()).toEqual(snapshots.sort());
    for (const row of receipts) expect(row).toMatchObject({ ownerId: USER, taskId: task.taskId, requestId,
      runtimeSessionId: task.runtimeSessionId, runId: `run-${requestId}`, instanceId: `inst-${requestId}` });
    expect((await readActiveExecutionInstance(USER, `run-${requestId}`))?.instance).toEqual(originalInstance);
    expect((originalInstance as { acceptance: unknown }).acceptance).toEqual(acceptance);
    expect(await listKstarJsonRecords(USER, 'forecasts')).toEqual([]);
    expect(await listKstarJsonRecords(USER, 'forecast-evaluations')).toEqual([]);
    expect(JSON.stringify(projected)).not.toContain('private predictive prose');
    const { readCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/task-store');
    expect(await readCogSeedTask(USER, task.taskId)).toMatchObject({ status: 'failed', errorCode: 'kstar_acceptance_not_met' });
    const { readInstanceObservations } = await import('../../../../src/main/features/kstar/observation-service');
    expect((await readInstanceObservations(USER, `inst-${requestId}`)).observations.map(row => row.kind)).toEqual(['intent', 'settled']);
  });

  it.each(['absent', 'foreign-request', 'foreign-session', 'write-failure', 'foreign-instance'])(
    'leaves learning unknown for %s without completing failed host acceptance', async failure => {
      const requestId = 'req-pr-invalid';
      const { appendActionSnapshots } = await import('../../../../src/main/features/kstar/action-snapshot');
      const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
      const runtime: CogSeedAgentRuntimeFacade = {
        async *run(_userId, input) {
          const base = { request_id: requestId, runtime_session_id: input.runtime_session_id };
          if (failure !== 'absent') await appendActionSnapshots(USER, {
            requestId: failure === 'foreign-request' ? 'foreign' : requestId,
            runtimeSessionId: failure === 'foreign-session' ? 'foreign' : input.runtime_session_id,
          }, { schemaVersion: 1, knowledge: { basis: 'not_applicable', refs: [] }, actions: [{ sequence: 0,
            action: 'predict success', expectedResult: 'complete', expectedTools: [], expectedActors: [], acceptanceSignals: ['passed'] }] });
          if (failure === 'write-failure') {
            const directory = path.dirname(kstarRecordPath(USER, 'action-snapshot-bindings', 'placeholder'));
            fs.mkdirSync(path.dirname(directory), { recursive: true });
            fs.writeFileSync(directory, 'unwritable as directory');
          }
          if (failure === 'foreign-instance') {
            const { readActiveExecutionInstance, activateExecutionInstance } = await import('../../../../src/main/features/kstar/execution-instance-store');
            const active = await readActiveExecutionInstance(USER, `run-${requestId}`);
            await activateExecutionInstance(USER, { instance: { ...active!.instance,
              instanceId: 'foreign-instance', taskRevision: 'next', taskId: 'foreign-task' },
              expectedActiveInstanceId: active!.instance.instanceId });
          }
          yield { type: 'event', ...base, status: 'running', metadata: { kernel_event: 'kstar_forecast', ok: true, snapshotIds: ['forged'] } };
          yield { type: 'result', ...base, status: 'completed', text: 'Prediction says passed.' };
        }, async shutdown() {},
      } as CogSeedAgentRuntimeFacade;
      const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
      const controller = createCogSeedRuntimeController({ runtime, projectTaskEvent: async () => undefined });
      controllers.push(controller);
      const task = await controller.startCogSeedTask(USER, { requestId, task: 'Need evidence', executionRoute: 'joint-v1',
        acceptance: [{ id: 'needs-real-receipt', source: 'tool_receipt', selector: 'run.tool.receipts',
          operator: 'equals', expected: { kind: 'exact', value: 1 } }] });
      await controller.waitForTaskTurn(USER, task.taskId);
      const { readCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/task-store');
      expect(await readCogSeedTask(USER, task.taskId)).toMatchObject({ status: 'failed',
        errorCode: failure === 'foreign-instance' ? 'kstar_execution_instance_unavailable' : 'kstar_acceptance_not_met' });
      if (failure !== 'write-failure') {
        const { listKstarJsonRecords } = await import('../../../../src/main/features/kstar/episode-store');
        expect(await listKstarJsonRecords(USER, 'action-snapshot-bindings')).toEqual([]);
      } else {
        expect(fs.statSync(path.dirname(kstarRecordPath(USER, 'action-snapshot-bindings', 'placeholder'))).isFile()).toBe(true);
      }
    });

  it('holds an inadmissible execution route on the legacy loop', async () => {
    const requestId = 'req-route-hold';
    const runtime = runtimeFrom([
      { type: 'result', request_id: requestId, runtime_session_id: 'mruntime-hold', status: 'completed', text: 'ok' },
    ]);
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const controller = createCogSeedRuntimeController({ runtime, projectTaskEvent: vi.fn(async () => undefined) } as any);
    controllers.push(controller);

    const task = await controller.startCogSeedTask(USER, {
      requestId,
      task: '普通任务',
      executionRoute: 'joint-v2' as never,
    });
    expect(task.executionRoute).toBe('legacy');
    await eventually(() => expect(runtime.inputs.length).toBe(1));
    expect(runtime.inputs[0]).toMatchObject({ execution_route: 'legacy' });
  });

  it('writes no execution-instance or observation records for a legacy run', async () => {
    const requestId = 'req-legacy-1';
    const runtime = runtimeFrom([
      { type: 'event', request_id: requestId, runtime_session_id: 'mruntime-legacy', status: 'running', metadata: { kernel_event: 'tool_call', id: 'call-9', name: 'read_file' } },
      { type: 'event', request_id: requestId, runtime_session_id: 'mruntime-legacy', status: 'running', metadata: { kernel_event: 'tool_result', id: 'call-9', name: 'read_file', isError: false } },
      { type: 'result', request_id: requestId, runtime_session_id: 'mruntime-legacy', status: 'completed', text: 'done' },
    ]);
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const controller = createCogSeedRuntimeController({ runtime, projectTaskEvent: vi.fn(async () => undefined) } as any);
    controllers.push(controller);

    const task = await controller.startCogSeedTask(USER, { requestId, task: '普通任务' });
    // The legacy pin is explicit on the record and in the runtime request; the
    // run itself is byte-identical to the pre-existing loop.
    expect(task.executionRoute).toBe('legacy');
    await eventually(() => expect(runtime.inputs.length).toBe(1));
    expect(runtime.inputs[0]).toMatchObject({ execution_route: 'legacy' });

    const { readActiveInstanceRecord } = await import('../../../../src/main/features/kstar/execution-instance-store');
    await expect(readActiveInstanceRecord(USER, `run-${requestId}`)).resolves.toBeNull();
  });
});
