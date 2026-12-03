/** Independent acceptance: evidence loss and malformed host criteria must not weaken completion. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const USER = 'full-independent-acceptance';
let root: string;
let previousRoot: string | undefined;

beforeEach(() => {
  vi.resetModules();
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kstar-full-independent-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

function criterion(extra: Record<string, unknown> = {}) {
  return { id: 'no-errors', source: 'tool_receipt', selector: 'run.tool.errors',
    operator: 'equals', expected: { kind: 'exact', value: 0 }, ...extra };
}

async function setup(acceptance: unknown[] = [criterion()]) {
  const service = await import('../../../../src/main/features/kstar/execution-instance-service');
  const gate = await import('../../../../src/main/features/kstar/execution-terminal-gate');
  const paths = await import('../../../../src/main/features/kstar/paths');
  const store = await import('../../../../src/main/features/kstar/execution-instance-store');
  const requestId = 'req-full-independent';
  const instance = await service.startOrdinaryInstance(USER, {
    taskId: 'task-full-independent', requestId, route: 'joint-v1', acceptance,
  });
  return { service, gate, paths, store, instance, requestId };
}

describe('independent completion evidence boundaries', () => {
  it('keeps valid host acceptance active on an intact empty ledger', async () => {
    const { gate, requestId } = await setup();
    const result = await gate.evaluateRunTerminalGate({ userId: USER, requestId, cancelAccepted: false });
    expect(result).toMatchObject({ acceptanceDefined: true, acceptanceMet: true });
    expect(result?.override).toBeUndefined();
  });

  it.each(['missing', 'corrupt'] as const)('refuses completion after the active pointer becomes %s', async kind => {
    const { gate, paths, store, instance, requestId } = await setup();
    const file = paths.kstarRecordPath(USER, store.ACTIVE_INSTANCE_COLLECTION,
      store.activeInstanceRecordId(instance.runId));
    if (kind === 'missing') fs.rmSync(file);
    else fs.writeFileSync(file, '{broken-json');
    const result = await gate.evaluateRunTerminalGate({ userId: USER, requestId, cancelAccepted: false });
    expect(Boolean(result?.override)).toBe(true);
  });

  it('refuses completion after the active instance body is lost', async () => {
    const { gate, paths, store, instance, requestId } = await setup();
    fs.rmSync(paths.kstarRecordPath(USER, store.INSTANCE_COLLECTION, instance.instanceId));
    const result = await gate.evaluateRunTerminalGate({ userId: USER, requestId, cancelAccepted: false });
    expect(Boolean(result?.override)).toBe(true);
  });

  it('rejects a malformed host criterion instead of converting it to absent acceptance', async () => {
    await expect(setup([criterion({ operator: 'invalid-operator' })])).rejects.toThrow();
  });

  it('rejects duplicate host assertion ids instead of discarding the stricter requirement', async () => {
    await expect(setup([criterion(), criterion({ selector: 'run.write_receipts',
      expected: { kind: 'exact', value: 1 } })])).rejects.toThrow();
  });

  it('refuses completion when the worker intent journal is corrupt', async () => {
    const { gate, requestId } = await setup();
    const journal = await import('../../../../src/main/features/cogseed_runtime/kernel/intent-journal');
    const file = journal.runtimeIntentJournalFile(USER, requestId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"kind":"tool_intent","action_ref":"write-1"');
    const result = await gate.evaluateRunTerminalGate({ userId: USER, requestId, cancelAccepted: false });
    expect(Boolean(result?.override)).toBe(true);
  });

  it('retains a valid unmet write requirement as a blocking condition', async () => {
    const { gate, requestId } = await setup([criterion({ selector: 'run.write_receipts',
      expected: { kind: 'exact', value: 1 } })]);
    const result = await gate.evaluateRunTerminalGate({ userId: USER, requestId, cancelAccepted: false });
    expect(result).toMatchObject({ acceptanceDefined: true, acceptanceMet: false,
      override: { code: 'kstar_acceptance_not_met' } });
  });

  it('keeps cancellation authoritative even when the active pointer has disappeared', async () => {
    const { gate, paths, store, instance, requestId } = await setup();
    fs.rmSync(paths.kstarRecordPath(USER, store.ACTIVE_INSTANCE_COLLECTION, store.activeInstanceRecordId(instance.runId)));
    const result = await gate.evaluateRunTerminalGate({ userId: USER, requestId, cancelAccepted: true });
    expect(result?.decision.decision).toBe('cancel');
    expect(result?.override).toBeUndefined();
  });

  it('refuses an active pointer whose revision does not match its instance', async () => {
    const { gate, paths, store, instance, requestId } = await setup();
    const file = paths.kstarRecordPath(USER, store.ACTIVE_INSTANCE_COLLECTION, store.activeInstanceRecordId(instance.runId));
    const pointer = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...pointer, taskRevision: 'a-different-revision' }));
    const result = await gate.evaluateRunTerminalGate({ userId: USER, requestId, cancelAccepted: false });
    expect(result?.override).toBeDefined();
  });

  it.each([null, 'not-an-array', Array.from({ length: 17 }, (_, i) => criterion({ id: `criterion-${i}` }))])(
    'rejects malformed or excessive host acceptance without silently reducing it: %#', async value => {
      await expect(setup(value as unknown[])).rejects.toThrow();
    });

  it('validates host acceptance before task persistence instead of slicing off conditions', async () => {
    const { createCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/task-store');
    await expect(createCogSeedTask(USER, {
      requestId: 'req-excessive-acceptance', task: 'Write verified output', executionRoute: 'joint-v1',
      acceptance: Array.from({ length: 17 }, (_, i) => criterion({ id: `criterion-${i}` })),
    })).rejects.toThrow();
  });

  it('refuses a syntactically valid intent row bound to another request', async () => {
    const { gate, requestId } = await setup();
    const journal = await import('../../../../src/main/features/cogseed_runtime/kernel/intent-journal');
    const file = journal.runtimeIntentJournalFile(USER, requestId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ kind: 'tool_intent', request_id: 'another-request',
      runtime_session_id: 'mruntime-other', action_ref: 'write-1', tool_name: 'write_file',
      sequence: 1, at: '2026-11-11T07:00:00.000Z' }) + '\n');
    await expect(journal.readRuntimeIntents(USER, requestId)).rejects.toThrow();
    const result = await gate.evaluateRunTerminalGate({ userId: USER, requestId, cancelAccepted: false });
    expect(result?.override).toBeDefined();
  });

  it.each(['acceptance', 'route'] as const)('rejects same-request replay with a different %s contract', async changed => {
    const { createCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/task-store');
    const input = { requestId: 'req-replay-contract', task: 'Write verified output',
      executionRoute: 'joint-v1' as const, acceptance: [criterion()] };
    await createCogSeedTask(USER, input);
    await expect(createCogSeedTask(USER, { ...input,
      ...(changed === 'route' ? { executionRoute: 'legacy' as const }
        : { acceptance: [criterion({ selector: 'run.write_receipts', expected: { kind: 'exact', value: 1 } })] }),
    })).rejects.toThrow();
  });
});
