/**
 * Offline vertical slice: business acceptance and forecast accuracy are graded
 * separately, and only host-supplied acceptance can block a `completed` result.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { CogSeedAgentRuntimeFacade } from '../../../../src/main/features/cogseed_runtime';
import type { RuntimeEventEnvelope } from '../../../../src/main/features/cogseed_runtime/protocol';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const USER = 'kstar-acceptance-gate-user';
let tmpDir: string;
let previousWorkspaceRoot: string | undefined;
let controllers: Array<{ shutdown(): Promise<void> }> = [];

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-gate-'));
  previousWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(USER);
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
    try { await assertion(); return; } catch (error) {
      lastError = error;
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } while (Date.now() < deadline);
  throw lastError;
}

function runtimeFrom(events: RuntimeEventEnvelope[]): CogSeedAgentRuntimeFacade {
  return {
    async *run(_uid: string, input: any) {
      for (const event of events) yield { ...event, request_id: input.request_id, runtime_session_id: input.runtime_session_id };
    },
    async shutdown() {},
  } as CogSeedAgentRuntimeFacade;
}

function events(requestId: string, options: { toolError?: boolean } = {}): RuntimeEventEnvelope[] {
  const base = { request_id: requestId, runtime_session_id: 'mruntime-gate' };
  return [
    {
      type: 'event', ...base, status: 'running',
      metadata: {
        kernel_event: 'forecast', status: 'accepted', round: 0, executionRef: requestId,
        forecast: {
          schemaVersion: 1,
          expectedActions: [{ ordinal: 0, toolName: 'read_file' }],
          assertions: [{
            // Distinct from the host acceptance id on purpose: a forecast must
            // not reuse an acceptance id, but it may share the selector.
            id: 'predicted-no-tool-errors',
            source: 'tool_receipt',
            selector: 'run.tool.errors',
            operator: 'equals',
            expected: { kind: 'exact', value: 0 },
          }],
          horizon: { kind: 'task', ref: 'task' },
        },
      },
    },
    { type: 'event', ...base, status: 'running', metadata: { kernel_event: 'tool_call', id: 'call-1', name: 'read_file' } },
    { type: 'event', ...base, status: 'running', metadata: { kernel_event: 'tool_result', id: 'call-1', name: 'read_file', isError: options.toolError === true } },
    { type: 'result', ...base, status: 'completed', text: '库存差异 0 条，已完成。' },
  ];
}

function acceptance(overrides: Record<string, unknown> = {}) {
  return [{
    id: 'no-tool-errors',
    source: 'tool_receipt',
    selector: 'run.tool.errors',
    operator: 'equals',
    expected: { kind: 'exact', value: 0 },
    ...overrides,
  }];
}

async function start(
  requestId: string,
  runtimeEvents: RuntimeEventEnvelope[],
  input: Record<string, unknown>,
) {
  const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
  const controller = createCogSeedRuntimeController({
    runtime: runtimeFrom(runtimeEvents),
    projectTaskEvent: vi.fn(async () => undefined),
  } as any);
  controllers.push(controller);
  return await controller.startCogSeedTask(USER, {
    requestId,
    task: '核对库存差异并记录结果',
    executionRoute: 'joint-v1',
    ...input,
  });
}

async function readTask(taskId: string) {
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  return tasks.readCogSeedTask(USER, taskId);
}

describe('acceptance-defined terminal gate', () => {
  it('completes when the host acceptance criteria are met and records the decision', async () => {
    const requestId = 'req-gate-met';
    const task = await start(requestId, events(requestId), { acceptance: acceptance() });
    await eventually(async () => {
      const settled = await readTask(task.taskId);
      expect(settled?.status).toBe('completed');
    });
    const { readKstarJsonRecord } = await import('../../../../src/main/features/kstar/episode-store');
    const decision = await readKstarJsonRecord(USER, 'execution-decisions', `decision-${requestId}`);
    expect(decision).toMatchObject({ decision: 'complete', acceptanceDefined: true, acceptanceMet: true });
    const evaluation = await readKstarJsonRecord(USER, 'forecast-evaluations', `feval-${requestId}`);
    // Retired model-authored forecast frames cannot create host predictions.
    // Host acceptance and its recorded decision above remain authoritative.
    expect(evaluation).toBeNull();
  });

  it('refuses to report completed when host acceptance is not met', async () => {
    const requestId = 'req-gate-unmet';
    const task = await start(requestId, events(requestId, { toolError: true }), { acceptance: acceptance() });
    await eventually(async () => {
      const settled = await readTask(task.taskId);
      expect(settled?.status).toBe('failed');
      expect(settled?.errorCode).toBe('kstar_acceptance_not_met');
    });
    const { readKstarJsonRecord } = await import('../../../../src/main/features/kstar/episode-store');
    const decision = await readKstarJsonRecord(USER, 'execution-decisions', `decision-${requestId}`);
    expect(decision).toMatchObject({ acceptanceDefined: true, acceptanceMet: false });
    // Untrusted old forecast metadata cannot replace failed host acceptance.
    const evaluation = await readKstarJsonRecord(USER, 'forecast-evaluations', `feval-${requestId}`);
    expect(evaluation).toBeNull();
  });

  it('keeps the existing terminal path when the host supplied no acceptance criteria', async () => {
    const requestId = 'req-gate-none';
    const task = await start(requestId, events(requestId, { toolError: true }), {});
    await eventually(async () => {
      const settled = await readTask(task.taskId);
      expect(settled?.status).toBe('completed');
    });
    const { readKstarJsonRecord } = await import('../../../../src/main/features/kstar/episode-store');
    const decision = await readKstarJsonRecord(USER, 'execution-decisions', `decision-${requestId}`);
    expect(decision).toMatchObject({ acceptanceDefined: false, acceptanceMet: false });
  });

  it('refuses completion when a side effect has no durable receipt', async () => {
    const requestId = 'req-gate-unresolved';
    const base = { request_id: requestId, runtime_session_id: 'mruntime-gate' };
    const task = await start(requestId, [
      { type: 'event', ...base, status: 'running', metadata: { kernel_event: 'tool_call', id: 'call-9', name: 'write_file' } },
      { type: 'result', ...base, status: 'completed', text: '已完成。' },
    ], { acceptance: acceptance() });
    await eventually(async () => {
      const settled = await readTask(task.taskId);
      expect(settled?.status).toBe('failed');
      expect(settled?.errorCode).toBe('kstar_side_effects_unresolved');
    });
  });

  it('returns structured failedAssertions + replanHint without persisting decision when persistDecision is false', async () => {
    const requestId = 'req-gate-advisory-hint';
    const base = { request_id: requestId, runtime_session_id: 'mruntime-gate' };
    const task = await start(requestId, [
      { type: 'event', ...base, status: 'running', metadata: { kernel_event: 'tool_call', id: 'call-1', name: 'read_file' } },
      { type: 'event', ...base, status: 'running', metadata: { kernel_event: 'tool_result', id: 'call-1', name: 'read_file', isError: false } },
      { type: 'result', ...base, status: 'completed', text: '先回复一下' },
    ], { acceptance: acceptance({ id: 'a-write', selector: 'run.write_receipts', expected: { kind: 'exact', value: 1 } }) });

    await eventually(async () => {
      const settled = await readTask(task.taskId);
      expect(settled?.status).toBe('failed');
    });

    const { evaluateRunTerminalGate } = await import('../../../../src/main/features/kstar/execution-terminal-gate');
    const advisory = await evaluateRunTerminalGate({
      userId: USER,
      requestId: `${requestId}-advisory`,
      runId: `run-${requestId}`,
      cancelAccepted: false,
      persistDecision: false,
    });
    expect(advisory?.override?.code).toBe('kstar_acceptance_not_met');
    expect(advisory?.failedAssertions?.length).toBeGreaterThan(0);
    expect(advisory?.replanHint).toContain('run.write_receipts');

    const { readKstarJsonRecord } = await import('../../../../src/main/features/kstar/episode-store');
    const suppressed = await readKstarJsonRecord(USER, 'execution-decisions', `decision-${requestId}-advisory`);
    expect(suppressed).toBeNull();
  });
});
