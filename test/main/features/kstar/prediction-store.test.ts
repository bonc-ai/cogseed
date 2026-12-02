import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpDir: string;
let previousWorkspaceRoot: string | undefined;

beforeEach(() => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-prediction-'));
  previousWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
});

afterEach(() => {
  if (previousWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWorkspaceRoot;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const USER = 'prediction-user-a';

const ENVELOPE = {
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

async function store() {
  return import('../../../../src/main/features/kstar/prediction-store');
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    taskId: 'task-1',
    requestId: 'req-abc123',
    round: 0,
    frozenAtSequence: 0,
    envelope: ENVELOPE,
    frozenAt: '2026-11-10T08:00:00.000Z',
    ...overrides,
  };
}

describe('frozen prediction ledger', () => {
  it('derives a host-owned forecast id that carries no user id', async () => {
    const { predictionForecastId } = await store();
    expect(predictionForecastId('req-abc123')).toBe('fcast-req-abc123');
    expect(() => predictionForecastId('req/abc')).toThrow();
    expect(() => predictionForecastId(undefined)).toThrow();
  });

  it('freezes an accepted envelope and reads it back', async () => {
    const predictions = await store();
    const frozen = await predictions.freezePrediction(USER, input());
    expect(frozen.status).toBe('added');
    expect(frozen.record).toMatchObject({
      id: 'fcast-req-abc123',
      taskId: 'task-1',
      requestId: 'req-abc123',
      executionRoute: 'joint-v1',
      status: 'accepted',
      round: 0,
    });
    await expect(predictions.readFrozenPrediction(USER, 'fcast-req-abc123')).resolves.toEqual(frozen.record);
  });

  it('replays the same body idempotently and refuses a different one', async () => {
    const predictions = await store();
    await predictions.freezePrediction(USER, input());
    await expect(predictions.freezePrediction(USER, input())).resolves.toMatchObject({ status: 'existing' });
    await expect(predictions.freezePrediction(USER, input({
      envelope: { ...ENVELOPE, horizon: { kind: 'task', ref: 'task' } },
    }))).rejects.toThrow(/conflict/i);
  });

  it('refuses anything that was not a validated envelope', async () => {
    const predictions = await store();
    await expect(predictions.freezePrediction(USER, input({
      envelope: { schemaVersion: 1, taskId: 'task-model-claimed' },
    }))).rejects.toThrow(/not accepted/i);
    await expect(predictions.freezePrediction(USER, input({ requestId: 'bad id' }))).rejects.toThrow();
    await expect(predictions.freezePrediction(USER, input({ round: -1 }))).rejects.toThrow();
  });

  it('only persists a forecast that the runtime reported as accepted', async () => {
    const predictions = await store();
    const accepted = await predictions.freezeForecastFromRuntimeEvent(USER, 'task-1', {
      requestId: 'req-abc123',
      runtimeSessionId: 'mruntime-1',
      metadata: { kernel_event: 'forecast', status: 'accepted', forecast: ENVELOPE, round: 0, executionRef: 'req-abc123' },
    });
    expect(accepted).toMatchObject({ id: 'fcast-req-abc123', runtimeSessionId: 'mruntime-1' });

    for (const metadata of [
      { kernel_event: 'forecast', status: 'invalid', code: 'malformed_json' },
      { kernel_event: 'tool_call' },
      { kernel_event: 'forecast', status: 'accepted' },
    ]) {
      await expect(predictions.freezeForecastFromRuntimeEvent(USER, 'task-1', {
        requestId: 'req-other', metadata,
      })).resolves.toBeNull();
    }
  });

  it('never lets a persistence failure break the run path', async () => {
    const predictions = await store();
    await expect(predictions.freezeForecastFromRuntimeEvent(USER, 'bad task id', {
      requestId: 'req-abc123',
      metadata: { kernel_event: 'forecast', status: 'accepted', forecast: ENVELOPE, round: 0 },
    })).resolves.toBeNull();
  });
});
