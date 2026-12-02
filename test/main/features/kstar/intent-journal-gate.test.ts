import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpDir: string;
let previousWorkspaceRoot: string | undefined;

beforeEach(() => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-intent-gate-'));
  previousWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
});

afterEach(() => {
  if (previousWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWorkspaceRoot;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const USER = 'intent-gate-user';
const REQUEST = 'req-intent-gate';
const TASK = 'cogseed-task-intent';

const ACCEPTANCE = [{
  id: 'no-tool-errors',
  source: 'tool_receipt',
  selector: 'run.tool.errors',
  operator: 'equals',
  expected: { kind: 'exact', value: 0 },
}];

async function modules() {
  const [instance, observations, journal, gate] = await Promise.all([
    import('../../../../src/main/features/kstar/execution-instance-service'),
    import('../../../../src/main/features/kstar/observation-service'),
    import('../../../../src/main/features/cogseed_runtime/kernel/intent-journal'),
    import('../../../../src/main/features/kstar/execution-terminal-gate'),
  ]);
  return { instance, observations, journal, gate };
}

async function startInstance() {
  const { instance } = await modules();
  return instance.startOrdinaryInstance(USER, {
    taskId: TASK,
    requestId: REQUEST,
    route: 'joint-v1',
    acceptance: ACCEPTANCE,
  });
}

async function settle(instanceId: string, actionRef: string, sequence: number, outcome: 'ok' | 'error' = 'ok') {
  const { observations } = await modules();
  await observations.appendObservation(USER, {
    schemaVersion: 1,
    observationId: `obs:${instanceId}:${actionRef}:${sequence}`,
    traceId: TASK,
    taskId: TASK,
    runId: `run-${REQUEST}`,
    instanceId,
    actionRef,
    kind: 'settled',
    sequence,
    at: '2026-11-10T08:00:00.000Z',
    outcome,
    receiptRef: `tool:${actionRef}`,
  }, {
    hostBinding: { traceId: TASK, taskId: TASK, runId: `run-${REQUEST}`, instanceId, actionRef },
  });
}

async function appendIntent(actionRef: string) {
  const { journal } = await modules();
  await journal.appendRuntimeIntent(USER, {
    requestId: REQUEST,
    runtimeSessionId: 'mruntime-intent',
    actionRef,
    toolName: 'write_file',
    sequence: 1,
    at: '2026-11-10T08:00:00.000Z',
  });
}

describe('terminal gate consumes the worker intent journal', () => {
  it('blocks completion when a durable intent has no closing receipt', async () => {
    const started = await startInstance();
    await appendIntent('call-write');
    await settle(started.instanceId, 'call-read', 1);
    const { gate } = await modules();
    const result = await gate.evaluateRunTerminalGate({ userId: USER, requestId: REQUEST, cancelAccepted: false });
    expect(result?.override).toMatchObject({ code: 'kstar_side_effects_unresolved' });
    expect(result?.acceptanceMet).toBe(false);
  });

  it('allows completion when every recorded intent has a receipt and acceptance is met', async () => {
    const started = await startInstance();
    await appendIntent('call-write');
    await settle(started.instanceId, 'call-write', 1);
    const { gate } = await modules();
    const result = await gate.evaluateRunTerminalGate({ userId: USER, requestId: REQUEST, cancelAccepted: false });
    expect(result?.override).toBeUndefined();
    expect(result?.acceptanceDefined).toBe(true);
    expect(result?.acceptanceMet).toBe(true);
  });

  it('blocks completion when the intent journal is unreadable', async () => {
    await startInstance();
    const { journal, gate } = await modules();
    vi.spyOn(journal, 'readRuntimeIntents').mockRejectedValueOnce(new Error('EIO fixture'));
    const result = await gate.evaluateRunTerminalGate({ userId: USER, requestId: REQUEST, cancelAccepted: false });
    expect(result?.override?.code).toBe('kstar_side_effects_unknown');
    expect(result?.acceptanceMet).toBe(false);
  });

  it('does not treat a missing journal (no mutating action) as unresolved', async () => {
    const started = await startInstance();
    await settle(started.instanceId, 'call-read', 1);
    const { journal, gate } = await modules();
    await expect(journal.readRuntimeIntents(USER, REQUEST)).resolves.toEqual([]);
    const result = await gate.evaluateRunTerminalGate({ userId: USER, requestId: REQUEST, cancelAccepted: false });
    expect(result?.override).toBeUndefined();
  });
});
