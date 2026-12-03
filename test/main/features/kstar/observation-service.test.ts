import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpDir: string;
let previousWorkspaceRoot: string | undefined;

beforeEach(() => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-observation-'));
  previousWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
});

afterEach(() => {
  if (previousWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWorkspaceRoot;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const USER = 'kstar-user-a';

async function modules() {
  const [store, service, contract, paths] = await Promise.all([
    import('../../../../src/main/features/kstar/observation-store'),
    import('../../../../src/main/features/kstar/observation-service'),
    import('../../../../src/main/features/kstar/execution-contract'),
    import('../../../../src/main/features/kstar/paths'),
  ]);
  return { store, service, contract, paths };
}

function candidate(overrides: Record<string, unknown> = {}): any {
  return {
    schemaVersion: 1 as const,
    traceId: 'trace-1',
    taskId: 'task-1',
    runId: 'run-1',
    instanceId: 'inst-1',
    actionRef: 'act-1',
    kind: 'intent' as const,
    sequence: 1,
    at: '2026-11-10T08:00:00.000Z',
    ...overrides,
  };
}

function hostBinding(overrides: Record<string, unknown> = {}): any {
  return {
    traceId: 'trace-1',
    taskId: 'task-1',
    runId: 'run-1',
    instanceId: 'inst-1',
    actionRef: 'act-1',
    ...overrides,
  };
}

function lineCount(filePath: string): number {
  if (!fs.existsSync(filePath)) return 0;
  return fs.readFileSync(filePath, 'utf8').split('\n').filter((line) => line.trim().length > 0).length;
}

describe('KSTAR observation service', () => {
  it('appends observations and reads them back in file order with a derived summary', async () => {
    const { service, paths } = await modules();

    await expect(service.appendObservation(USER, candidate()))
      .resolves.toMatchObject({ status: 'added' });
    await expect(service.appendObservation(USER, candidate({
      kind: 'settled', outcome: 'ok', receiptRef: 'tool-call-7', sequence: 2,
    }))).resolves.toMatchObject({ status: 'added' });
    await expect(service.appendObservation(USER, candidate({
      actionRef: 'act-2', kind: 'intent', sequence: 3,
    }))).resolves.toMatchObject({ status: 'added' });

    const file = paths.kstarObservationLogPath(USER, 'inst-1');
    expect(file).toBe(path.join(tmpDir, USER, 'cloud', 'kstar', 'observations', 'inst-1.jsonl'));
    expect(lineCount(file)).toBe(3);

    const { observations, summary } = await service.readInstanceObservations(USER, 'inst-1');
    expect(observations.map((record) => [record.actionRef, record.kind, record.sequence])).toEqual([
      ['act-1', 'intent', 1],
      ['act-1', 'settled', 2],
      ['act-2', 'intent', 3],
    ]);
    expect(summary).toMatchObject({ intentCount: 2, settledCount: 1, verifiedCount: 0 });
    expect(Object.keys(summary.latestByAction).sort()).toEqual(['act-1', 'act-2']);
    expect(summary.latestByAction['act-1']).toMatchObject({ kind: 'settled', sequence: 2 });
    expect(service.latestObservationForAction(observations, 'act-1')).toMatchObject({
      kind: 'settled', receiptRef: 'tool-call-7',
    });
    expect(service.latestObservationForAction(observations, 'act-missing')).toBeUndefined();
  });

  it('treats an identical replay as existing and keeps one line on disk', async () => {
    const { service, paths } = await modules();
    const file = paths.kstarObservationLogPath(USER, 'inst-1');

    const first = await service.appendObservation(USER, candidate({
      kind: 'settled', outcome: 'ok', receiptRef: 'tool-call-7',
    }));
    expect(first.status).toBe('added');
    // The service, not the caller, derives the stable id from identity+sequence.
    expect(first.observation.observationId).toBe('obs:inst-1:act-1:1');
    const bytes = fs.readFileSync(file, 'utf8');

    const replay = await service.appendObservation(USER, first.observation);
    expect(replay.status).toBe('existing');
    expect(replay.observation).toEqual(first.observation);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    expect(lineCount(file)).toBe(1);
  });

  it('reports a same-id different-body record as a conflict and never rewrites the log', async () => {
    const { service, store, paths } = await modules();
    const file = paths.kstarObservationLogPath(USER, 'inst-1');

    const added = await service.appendObservation(USER, candidate());
    const bytes = fs.readFileSync(file, 'utf8');

    // Same instance/action/sequence => same stable id, but a different body.
    const conflicting = candidate({ kind: 'settled', outcome: 'ok', receiptRef: 'tool-call-8' });
    const result = await service.appendObservation(USER, conflicting);
    expect(result.status).toBe('conflict');
    expect(result.observation).toEqual(added.observation);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    expect(lineCount(file)).toBe(1);

    const typed = await store.appendObservationRecord(USER, {
      ...conflicting,
      observationId: 'obs:inst-1:act-1:1',
    }).catch((error: unknown) => error);
    expect(typed).toBeInstanceOf(store.ObservationConflictError);
    expect((typed as any).code).toBe('OBSERVATION_ID_CONFLICT');
    expect((typed as any).existing).toEqual(added.observation);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  });

  it('rejects a model-supplied identity that disagrees with the host binding', async () => {
    const { service, paths } = await modules();
    const file = paths.kstarObservationLogPath(USER, 'inst-1');

    const mismatch = await service.appendObservation(USER, candidate({
      hostBinding: hostBinding({ instanceId: 'inst-2' }),
    })).catch((error: unknown) => error);
    expect(mismatch).toBeInstanceOf(service.ObservationRejectedError);
    expect((mismatch as any).code).toBe('observation_identity_mismatch');
    expect(fs.existsSync(file)).toBe(false);

    const foreignId = await service.appendObservation(USER, candidate({
      observationId: 'obs:inst-2:act-1:1',
      hostBinding: hostBinding(),
    })).catch((error: unknown) => error);
    expect((foreignId as any).code).toBe('observation_identity_mismatch');
    expect(fs.existsSync(file)).toBe(false);

    await expect(service.appendObservation(USER, candidate({ hostBinding: hostBinding() })))
      .resolves.toMatchObject({ status: 'added' });
    expect(lineCount(file)).toBe(1);
  });

  it('requires a real receipt and a host verifier for settled and verified facts', async () => {
    const { service, paths } = await modules();
    const file = paths.kstarObservationLogPath(USER, 'inst-1');

    const missing = await service.appendObservation(USER, candidate({
      kind: 'settled', outcome: 'ok',
    })).catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(service.ObservationRejectedError);
    expect((missing as any).code).toBe('observation_receipt_missing');

    const blank = await service.appendObservation(USER, candidate({
      kind: 'settled', outcome: 'ok', receiptRef: '   ',
    })).catch((error: unknown) => error);
    expect((blank as any).code).toBe('observation_receipt_missing');

    const selfVerified = await service.appendObservation(USER, candidate({
      kind: 'verified',
      outcome: 'ok',
      receiptRef: 'tool-call-7',
      verifierRef: service.MODEL_CLAIM_VERIFIER_REF,
    })).catch((error: unknown) => error);
    expect(selfVerified).toBeInstanceOf(service.ObservationRejectedError);
    expect((selfVerified as any).code).toBe('observation_verifier_invalid');

    expect(fs.existsSync(file)).toBe(false);
  });

  it('records unknown as a real unresolved outcome and resolves it only with follow-up evidence', async () => {
    const { service } = await modules();

    await service.appendObservation(USER, candidate());
    await service.appendObservation(USER, candidate({
      kind: 'settled',
      outcome: 'unknown',
      reasonCode: 'external_side_effect_unresolved',
      sequence: 2,
    }));

    const unresolved = await service.readInstanceObservations(USER, 'inst-1');
    expect(unresolved.observations[1]).toMatchObject({
      outcome: 'unknown',
      reasonCode: 'external_side_effect_unresolved',
    });
    expect(service.hasUnresolvedSideEffect(unresolved.observations)).toBe(true);
    // An intent with no settled/verified follow-up is unresolved on its own.
    expect(service.hasUnresolvedSideEffect([unresolved.observations[0]])).toBe(true);

    await service.appendObservation(USER, candidate({
      kind: 'verified',
      outcome: 'ok',
      receiptRef: 'readback:1',
      verifierRef: 'verifier:host-v1',
      sequence: 3,
    }));

    const resolved = await service.readInstanceObservations(USER, 'inst-1');
    expect(resolved.summary).toMatchObject({ intentCount: 1, settledCount: 1, verifiedCount: 1 });
    expect(service.hasUnresolvedSideEffect(resolved.observations)).toBe(false);
  });

  it('throws a typed stop-new-side-effects error when the log cannot be written', async () => {
    const { service, paths } = await modules();

    const error = await service.appendObservation(USER, candidate({
      kind: 'settled', outcome: 'ok', receiptRef: 'tool-call-7',
    }), {
      writer: async () => {
        throw new Error('ENOSPC: no space left on device');
      },
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(service.ObservationWriteFailedError);
    expect((error as any).code).toBe('OBSERVATION_WRITE_FAILED');
    expect((error as any).stopNewSideEffects).toBe(true);
    expect((error as any).observationId).toBe('obs:inst-1:act-1:1');
    expect((error as any).cause).toBeInstanceOf(Error);
    expect(fs.existsSync(paths.kstarObservationLogPath(USER, 'inst-1'))).toBe(false);
  });

  it('stores late evidence with its old instance without attributing it to the active one', async () => {
    const { service, contract, paths } = await modules();

    const late = await service.appendObservation(USER, candidate({
      instanceId: 'inst-old',
      actionRef: 'act-late',
      kind: 'settled',
      outcome: 'ok',
      receiptRef: 'tool-call-9',
      sequence: 4,
      hostBinding: hostBinding({ instanceId: 'inst-old', actionRef: 'act-late' }),
    }));
    expect(late.status).toBe('added');

    const active = await service.readInstanceObservations(USER, 'inst-1');
    expect(active.observations).toEqual([]);
    expect(active.summary).toMatchObject({ intentCount: 0, settledCount: 0, verifiedCount: 0 });
    expect(contract.isObservationForActiveInstance({
      observation: late.observation,
      activeInstanceId: 'inst-1',
    })).toBe(false);

    const old = await service.readInstanceObservations(USER, 'inst-old');
    expect(old.observations).toEqual([late.observation]);
    expect(contract.isObservationForActiveInstance({
      observation: old.observations[0],
      activeInstanceId: 'inst-old',
    })).toBe(true);
    expect(lineCount(paths.kstarObservationLogPath(USER, 'inst-old'))).toBe(1);
    expect(fs.existsSync(paths.kstarObservationLogPath(USER, 'inst-1'))).toBe(false);
  });

  it('skips malformed lines with a warning instead of crashing a read', async () => {
    const { store, paths } = await modules();
    const file = paths.kstarObservationLogPath(USER, 'inst-1');
    const valid = { ...candidate(), observationId: 'obs:inst-1:act-1:1' } as any;

    await store.appendObservationRecord(USER, valid);
    // Torn tail, wrong row shape, and a wrapper id that disagrees with the body.
    fs.appendFileSync(file, '{"id":"obs:inst-1:act-2:2","observa\n', 'utf8');
    fs.appendFileSync(file, `${JSON.stringify({
      id: 'obs:inst-1:act-2:2',
      observation: { schemaVersion: 1 },
    })}\n`, 'utf8');
    fs.appendFileSync(file, `${JSON.stringify({
      id: 'obs:inst-1:act-3:3',
      observation: { ...valid, observationId: 'obs:inst-1:act-9:9' },
    })}\n`, 'utf8');

    await expect(store.readObservationRecords(USER, 'inst-1')).resolves.toEqual([valid]);
    expect(lineCount(file)).toBe(4);
  });

  it('does not turn an unreadable ledger into an empty one', async () => {
    const { service } = await modules();

    const error = await service.readInstanceObservations(USER, 'inst-1', {
      reader: async () => {
        throw new Error('EACCES: permission denied');
      },
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/EACCES/);
  });
});
