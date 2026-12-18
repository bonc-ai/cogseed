import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';
const ROUTINE = 'auto-release-report';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-pb-routines-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(async () => {
  if (process.env.COGSEED_A1_EVIDENCE) {
    const target = path.join(process.env.COGSEED_A1_EVIDENCE, String(expect.getState().currentTestName).replace(/[^a-z0-9]+/gi, '-').slice(-160));
    fs.mkdirSync(target, { recursive: true });
    const file = path.join(tmpDir, TEST_UID, 'local', 'personal_bot', 'routine-runs.jsonl');
    if (fs.existsSync(file)) fs.copyFileSync(file, path.join(target, 'routine-runs.jsonl'));
  }
  await drainMainRuntimeForTest();
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function load() {
  return import('../../../src/main/features/personal_bot_routine_runs');
}

const weekly = ['2026-11-02T01:00:00.000Z', '2026-11-09T01:00:00.000Z', '2026-11-16T01:00:00.000Z'];

describe('routine ledger — one trigger point dispatches once', () => {
  it('reserves a trigger point exactly once', async () => {
    const ledger = await load();
    const first = await ledger.reserveRoutineRun(TEST_UID, {
      routineId: ROUTINE,
      plannedAtUtc: weekly[1],
      source: 'normal_schedule',
      conversationId: 'conv-1',
      requestId: 'req-1',
    });
    expect(first.ok).toBe(true);

    const second = await ledger.reserveRoutineRun(TEST_UID, {
      routineId: ROUTINE,
      plannedAtUtc: weekly[1],
      source: 'normal_schedule',
      conversationId: 'conv-1',
      requestId: 'req-2',
    });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.reason).toBe('already_reserved');
      expect(second.run?.requestId).toBe('req-1');
    }
    expect(await ledger.listRoutineRuns(TEST_UID, ROUTINE)).toHaveLength(1);
  });

  it('keeps one winner when two scheduler ticks reserve concurrently', async () => {
    const ledger = await load();
    const attempts = await Promise.all(Array.from({ length: 6 }, (_, index) => ledger.reserveRoutineRun(TEST_UID, {
      routineId: ROUTINE,
      plannedAtUtc: weekly[2],
      source: 'normal_schedule',
      requestId: `req-${index}`,
    })));
    expect(attempts.filter((item) => item.ok)).toHaveLength(1);
    expect(await ledger.listRoutineRuns(TEST_UID, ROUTINE)).toHaveLength(1);
  });

  it('rejects a malformed routine or planned time', async () => {
    const ledger = await load();
    expect(await ledger.reserveRoutineRun(TEST_UID, { routineId: '../x', plannedAtUtc: weekly[0], source: 'normal_schedule' }))
      .toMatchObject({ ok: false, reason: 'invalid' });
    expect(await ledger.reserveRoutineRun(TEST_UID, { routineId: ROUTINE, plannedAtUtc: 'not-a-time', source: 'normal_schedule' }))
      .toMatchObject({ ok: false, reason: 'invalid' });
  });

  it('names a manual trial apart from a scheduled trigger', async () => {
    const ledger = await load();
    await ledger.reserveRoutineRun(TEST_UID, {
      routineId: ROUTINE, plannedAtUtc: weekly[0], source: 'manual_trial', requestId: 'req-trial',
    });
    const [run] = await ledger.listRoutineRuns(TEST_UID, ROUTINE);
    expect(run.source).toBe('manual_trial');
    // A trial must not consume the next scheduled trigger point.
    expect(await ledger.reserveRoutineRun(TEST_UID, {
      routineId: ROUTINE, plannedAtUtc: weekly[1], source: 'normal_schedule',
    })).toMatchObject({ ok: true });
  });
});

describe('routine ledger — restart reconciliation', () => {
  it('only queries a reserved dispatch and never re-dispatches it', async () => {
    const ledger = await load();
    await ledger.reserveRoutineRun(TEST_UID, {
      routineId: ROUTINE, plannedAtUtc: weekly[1], source: 'normal_schedule',
      conversationId: 'conv-1', requestId: 'req-1',
    });
    const resolveRequest = vi.fn(async () => ({ state: 'unknown' as const }));

    const result = await ledger.reconcileRoutineRuns(TEST_UID, { resolveRequest });
    expect(resolveRequest).toHaveBeenCalledWith({ requestId: 'req-1', conversationId: 'conv-1', plannedAtUtc: weekly[1] });
    expect(result).toEqual({ checked: 1, awaiting: 1, completed: 0 });

    const run = await ledger.readRoutineRun(TEST_UID, ROUTINE, weekly[1]);
    expect(run).toMatchObject({ status: 'awaiting_reconciliation', reason: 'result_unknown' });

    // A second reconcile must not resurrect the trigger point as dispatchable.
    const again = await ledger.reserveRoutineRun(TEST_UID, {
      routineId: ROUTINE, plannedAtUtc: weekly[1], source: 'normal_schedule',
    });
    expect(again).toMatchObject({ ok: false, reason: 'already_reserved' });
  });

  it('attaches the original task when the send can be found', async () => {
    const ledger = await load();
    await ledger.reserveRoutineRun(TEST_UID, {
      routineId: ROUTINE, plannedAtUtc: weekly[2], source: 'normal_schedule', requestId: 'req-9',
    });
    const result = await ledger.reconcileRoutineRuns(TEST_UID, {
      resolveRequest: async () => ({ state: 'found', taskId: 'cogseed-task-9' }),
    });
    expect(result.completed).toBe(1);
    expect(await ledger.readRoutineRun(TEST_UID, ROUTINE, weekly[2]))
      .toMatchObject({ status: 'dispatched', taskId: 'cogseed-task-9' });
  });

  it('closes a trigger point once the send is proven unsent', async () => {
    const ledger = await load();
    await ledger.reserveRoutineRun(TEST_UID, {
      routineId: ROUTINE, plannedAtUtc: weekly[0], source: 'normal_schedule', requestId: 'req-3',
    });
    await ledger.reconcileRoutineRuns(TEST_UID, { resolveRequest: async () => ({ state: 'not_sent' }) });
    expect(await ledger.readRoutineRun(TEST_UID, ROUTINE, weekly[0]))
      .toMatchObject({ status: 'skipped', reason: 'not_sent' });
  });

  it('treats a throwing lookup as unknown instead of retrying the dispatch', async () => {
    const ledger = await load();
    await ledger.reserveRoutineRun(TEST_UID, {
      routineId: ROUTINE, plannedAtUtc: weekly[0], source: 'normal_schedule', requestId: 'req-4',
    });
    const result = await ledger.reconcileRoutineRuns(TEST_UID, {
      resolveRequest: async () => { throw new Error('disk busy'); },
    });
    expect(result.awaiting).toBe(1);
    expect(await ledger.readRoutineRun(TEST_UID, ROUTINE, weekly[0]))
      .toMatchObject({ status: 'awaiting_reconciliation' });
  });

  it('leaves finished runs alone', async () => {
    const ledger = await load();
    await ledger.reserveRoutineRun(TEST_UID, { routineId: ROUTINE, plannedAtUtc: weekly[0], source: 'normal_schedule' });
    await ledger.updateRoutineRun(TEST_UID, ROUTINE, weekly[0], { status: 'completed' });
    const resolveRequest = vi.fn(async () => ({ state: 'unknown' as const }));
    expect(await ledger.reconcileRoutineRuns(TEST_UID, { resolveRequest })).toEqual({ checked: 0, awaiting: 0, completed: 0 });
    expect(resolveRequest).not.toHaveBeenCalled();
  });
});

describe('routine ledger — missed runs', () => {
  it('defaults to skipping and only replays the latest point under run_once', async () => {
    const ledger = await load();
    expect(ledger.decideMissedRunAction('skip', 3)).toBe('skip');
    expect(ledger.decideMissedRunAction('run_once', 3)).toBe('run_once');
    expect(ledger.decideMissedRunAction('ask', 1)).toBe('ask');
    expect(ledger.decideMissedRunAction('run_once', 0)).toBe('skip');

    expect(ledger.planMissedTriggerPoints(weekly, 'run_once')).toEqual([
      { plannedAtUtc: weekly[0], status: 'skipped' },
      { plannedAtUtc: weekly[1], status: 'skipped' },
      { plannedAtUtc: weekly[2], status: 'run' },
    ]);
    expect(ledger.planMissedTriggerPoints(weekly, 'ask')).toEqual([
      { plannedAtUtc: weekly[0], status: 'skipped' },
      { plannedAtUtc: weekly[1], status: 'skipped' },
      { plannedAtUtc: weekly[2], status: 'pending' },
    ]);
    expect(ledger.planMissedTriggerPoints(weekly, 'skip').every((item) => item.status === 'skipped')).toBe(true);
  });

  it('never offers a point that was already dispatched as replayable', async () => {
    const ledger = await load();
    await ledger.reserveRoutineRun(TEST_UID, { routineId: ROUTINE, plannedAtUtc: weekly[2], source: 'normal_schedule' });
    expect(await ledger.latestReplayableMissedRun(TEST_UID, ROUTINE, weekly)).toBe(weekly[1]);
    expect(await ledger.latestReplayableMissedRun(TEST_UID, ROUTINE, [weekly[2]])).toBeNull();
  });

  it('A1 typed routine ledger blocks legacy mutation after damaged tail without losing visible rows', async () => {
    const ledger = await load();
    await ledger.reserveRoutineRun(TEST_UID, { routineId: ROUTINE, plannedAtUtc: weekly[0], source: 'normal_schedule' });
    const file = path.join(tmpDir, TEST_UID, 'local', 'personal_bot', 'routine-runs.jsonl');
    fs.appendFileSync(file, '{not json\n');
    const before = fs.readFileSync(file);
    expect(await ledger.reserveRoutineRun(TEST_UID, { routineId: ROUTINE, plannedAtUtc: weekly[1], source: 'normal_schedule' })).toMatchObject({ ok: false, reason: 'routine_ledger_unreadable' });
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect((await ledger.listRoutineRuns(TEST_UID, ROUTINE)).map((row) => row.plannedAtUtc)).toEqual([weekly[0]]);
  });
});

describe('missed boundary calculation', () => {
  const NOW = new Date('2026-11-24T05:00:00.000Z'); // local 13:00 in Asia/Shanghai

  it('finds the most recent daily or weekly boundary in the past', async () => {
    const ledger = await load();
    const daily = ledger.latestMissedBoundary({ type: 'daily', hour: 9, minute: 0 }, NOW);
    expect(daily).toBeTruthy();
    expect(new Date(daily!).getHours()).toBe(9);
    expect(new Date(daily!).getTime()).toBeLessThan(NOW.getTime());

    const weekly = ledger.latestMissedBoundary({ type: 'weekly', weekday: 1, hour: 10, minute: 30 }, NOW);
    expect(weekly).toBeTruthy();
    expect(new Date(weekly!).getDay()).toBe(1);
    expect(new Date(weekly!).getMinutes()).toBe(30);
  });

  it('never offers a boundary that already ran or is still ahead', async () => {
    const ledger = await load();
    const daily = ledger.latestMissedBoundary({ type: 'daily', hour: 23, minute: 59 }, NOW);
    // 23:59 today is still ahead -> yesterday's slot.
    expect(new Date(daily!).getTime()).toBeLessThan(NOW.getTime());
    expect(new Date(daily!).getDate()).toBe(new Date(NOW).getDate() - 1);

    const ran = ledger.latestMissedBoundary({ type: 'daily', hour: 9, minute: 0 }, NOW, {
      lastRunAt: new Date('2026-11-24T01:00:00.000Z').toISOString(),
    });
    expect(ran).toBeNull();
  });

  it('stays inside the lookback window', async () => {
    const ledger = await load();
    const old = ledger.latestMissedBoundary({ type: 'one_time', at: '2026-01-01T00:00:00.000Z' }, NOW);
    expect(old).toBeNull();
  });

  it('handles a monthly day that does not exist in the previous month', async () => {
    const ledger = await load();
    const monthly = ledger.latestMissedBoundary({ type: 'monthly', day: 31, hour: 9, minute: 0 }, new Date('2026-03-15T05:00:00.000Z'));
    expect(monthly).toBeTruthy();
    // February has no 31st -> clamped to its last day.
    expect(new Date(monthly!).getDate()).toBe(28);
  });
});

describe('A1 typed routine ledger', () => {
  const at = '2026-11-30T09:00:00.000Z';
  const time = { kind: 'time' as const, plannedAtUtc: at };
  const trial = { kind: 'trial' as const, requestId: 'req-trial-001' };
  const file = () => path.join(tmpDir, TEST_UID, 'local', 'personal_bot', 'routine-runs.jsonl');
  async function reservationFor(trigger: import('../../../src/main/features/personal_bot_routine_runs').RoutineTrigger, phase = 'reserved', generation = 1) {
    const ledger = await load();
    const { cogSeedRequestFingerprint } = await import('../../../src/main/features/cogseed_backend/request-fingerprint');
    const runKey = ledger.routineTriggerKey(trigger);
    return { schemaVersion: 2 as const, routineId: ROUTINE, trigger, runKey, generation,
      configFingerprint: 'a'.repeat(64), source: trigger.kind === 'trial' ? 'manual_trial' as const : 'normal_schedule' as const,
      phase: phase as import('../../../src/main/features/personal_bot_routine_runs').RoutinePhase,
      recordedAt: at, submitRequestId: 'req-routine-' + cogSeedRequestFingerprint('submit', { routineOrigin: true, routineId: ROUTINE, runKey, generation }).slice(0, 24),
      intendedConversationId: 'a1-intended-cid' };
  }
  function bytes(body: string) { fs.mkdirSync(path.dirname(file()), { recursive: true }); fs.writeFileSync(file(), body); }
  const legacy = (source = 'normal_schedule') => ({ schemaVersion: 1, routineId: ROUTINE, plannedAtUtc: at, source, status: 'reserved', recordedAt: at, future: { retained: true } });

  it('separates typed trigger identity, normalizes time and has one concurrent reservation winner', async () => {
    const ledger = await load(); const input = await reservationFor(time);
    expect(ledger.routineTriggerKey(time)).toBe(ledger.routineTriggerKey({ kind: 'time', plannedAtUtc: '2026-11-30T09:00:00+00:00' }));
    expect(input.runKey).not.toBe(ledger.routineTriggerKey(trial));
    const winners = await Promise.all(Array.from({ length: 6 }, () => ledger.reserveRoutineRunV2(TEST_UID, input)));
    expect(winners.filter(r => r.ok)).toHaveLength(1);
    const saved = await ledger.readRoutineRunV2(TEST_UID, ROUTINE, input.runKey);
    expect(saved).toMatchObject({ ...input, revision: 1 });
    expect((await ledger.reserveRoutineRunV2(TEST_UID, await reservationFor(trial))).ok).toBe(true);
    expect(await ledger.listRoutineRuns(TEST_UID, ROUTINE)).toHaveLength(1); // trial is never a schedule projection
    const { submitRequestId: _request, intendedConversationId: _cid, ...automatic } = await reservationFor({ kind: 'trial', requestId: 'req-trial-auto' });
    const generated = await ledger.reserveRoutineRunV2(TEST_UID, automatic);
    expect(generated.ok).toBe(true);
    if (generated.ok) { expect(generated.run.intendedConversationId).toMatch(/^[a-f0-9]{12}$/); expect(generated.run.submitRequestId).toMatch(/^req-routine-[a-f0-9]{24}$/); }
  });
  it('keeps all v1 sources as equivalent time occupancy while new trial stays independent', async () => {
    const ledger = await load();
    for (const source of ['normal_schedule', 'manual_trial']) {
      const body = JSON.stringify(legacy(source)); bytes(body);
      for (const incoming of ['normal_schedule', 'resume_catchup', 'manual_replay'] as const) {
        const input = await reservationFor({ kind: 'time', plannedAtUtc: '2026-11-30T09:00:00+00:00' }, 'reserved', 9);
        expect(await ledger.reserveRoutineRunV2(TEST_UID, { ...input, source: incoming })).toMatchObject({ ok: false, reason: 'already_reserved' });
        expect(fs.readFileSync(file(), 'utf8')).toBe(body);
      }
      expect(await ledger.reserveRoutineRun(TEST_UID, { routineId: ROUTINE, plannedAtUtc: '2026-11-30T09:00:00+00:00', source: 'resume_catchup' })).toMatchObject({ ok: false, reason: 'already_reserved' });
      expect((await ledger.reserveRoutineRunV2(TEST_UID, await reservationFor(trial))).ok).toBe(true);
    }
  });
  it('preserves every untouched slice, row extension and EOL across both wrapper and typed updates', async () => {
    const ledger = await load(); const input = await reservationFor(time); const target = { ...input, revision: 1, future: { keep: ['x'] } };
    const prefix = ' \r\n' + JSON.stringify({ ...legacy(), plannedAtUtc: weekly[0] }) + '\r\n\r\n';
    const suffix = '\r\n' + JSON.stringify({ ...await reservationFor(trial), revision: 1, untouched: 42 });
    bytes(prefix + JSON.stringify(target) + suffix);
    const changed = await ledger.transitionRoutineRunV2(TEST_UID, ROUTINE, input.runKey, 1, { phase: 'creating_conversation' });
    expect(changed.revision).toBe(2); let raw = fs.readFileSync(file(), 'utf8'); expect(raw.startsWith(prefix)).toBe(true); expect(raw.endsWith(suffix)).toBe(true);
    const row = JSON.parse(raw.slice(prefix.length, raw.length - suffix.length)); expect(row.future).toEqual(target.future);
    await ledger.updateRoutineRun(TEST_UID, ROUTINE, weekly[0], { status: 'completed' });
    raw = fs.readFileSync(file(), 'utf8'); expect(raw.endsWith(JSON.stringify(row) + suffix)).toBe(true);
    const before = fs.readFileSync(file()); expect(await ledger.updateRoutineRun(TEST_UID, ROUTINE, at, { status: 'completed' })).toBeNull(); expect(fs.readFileSync(file()).equals(before)).toBe(true);
    expect((await ledger.reserveRoutineRun(TEST_UID, { routineId: ROUTINE, plannedAtUtc: weekly[2], source: 'normal_schedule' })).ok).toBe(true);
    expect(fs.readFileSync(file()).subarray(0, before.length).equals(before)).toBe(true); // absent final newline only gains delimiter
  });
  it.each(['{"schemaVersion":99}', '{not-json'])('rejects every mutation on opaque row %s and reports known rows without dropping bytes', async bad => {
    const ledger = await load(); const input = await reservationFor(time); bytes(JSON.stringify({ ...input, revision: 1 }) + '\r\n' + JSON.stringify(legacy('manual_trial')).replace(at, weekly[0]) + '\n' + bad);
    const before = fs.readFileSync(file()); const report = await ledger.readRoutineLedger(TEST_UID);
    expect(report.issues).toHaveLength(1); expect(report.runs).toHaveLength(2);
    expect(await ledger.reserveRoutineRunV2(TEST_UID, await reservationFor(trial))).toMatchObject({ ok: false, reason: 'routine_ledger_unreadable' });
    expect(await ledger.reserveRoutineRun(TEST_UID, { routineId: ROUTINE, plannedAtUtc: weekly[2], source: 'normal_schedule' })).toMatchObject({ ok: false, reason: 'routine_ledger_unreadable' });
    await expect(ledger.transitionRoutineRunV2(TEST_UID, ROUTINE, input.runKey, 1, { phase: 'creating_conversation' })).rejects.toThrow('routine_ledger_unreadable');
    await expect(ledger.updateRoutineRun(TEST_UID, ROUTINE, weekly[0], { status: 'completed' })).rejects.toThrow('routine_ledger_unreadable');
    const resolver = vi.fn(); await expect(ledger.reconcileRoutineRuns(TEST_UID, { resolveRequest: resolver })).rejects.toThrow('routine_ledger_unreadable'); expect(resolver).not.toHaveBeenCalled();
    expect(fs.readFileSync(file()).equals(before)).toBe(true);
  });
  it('uses CAS for decision admission and rejects identity writes, stale results and terminal regression', async () => {
    const ledger = await load(); const input = await reservationFor(time, 'waiting_decision'); expect((await ledger.reserveRoutineRunV2(TEST_UID, input)).ok).toBe(true);
    await expect(ledger.transitionRoutineRunV2(TEST_UID, ROUTINE, input.runKey, 1, { phase: 'reserved' })).rejects.toThrow('routine_confirmation_required');
    const confirms = await Promise.allSettled([1, 2].map(() => ledger.confirmRoutineDecisionV2(TEST_UID, ROUTINE, input.runKey, 1)));
    expect(confirms.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(confirms.filter(r => r.status === 'rejected')).toHaveLength(1);
    let row = (await ledger.readRoutineRunV2(TEST_UID, ROUTINE, input.runKey))!; const original = fs.readFileSync(file());
    await expect(ledger.transitionRoutineRunV2(TEST_UID, ROUTINE, input.runKey, 1, { phase: 'awaiting_reconciliation' })).rejects.toThrow('routine_revision_conflict');
    for (const patch of [{ revision: 9 }, { generation: 9 }, { intendedConversationId: 'other' }, { submitRequestId: 'other' }, { trigger: trial }, { runKey: 'other' }, { configFingerprint: 'b'.repeat(64) }]) {
      await expect(ledger.transitionRoutineRunV2(TEST_UID, ROUTINE, input.runKey, row.revision, patch)).rejects.toThrow('routine_identity_immutable');
    }
    expect(fs.readFileSync(file()).equals(original)).toBe(true);
    for (const phase of ['creating_conversation', 'conversation_bound', 'submitting', 'dispatched', 'completed'] as const) row = await ledger.transitionRoutineRunV2(TEST_UID, ROUTINE, input.runKey, row.revision, { phase, ...(phase === 'conversation_bound' ? { conversationId: input.intendedConversationId } : {}) });
    const terminal = fs.readFileSync(file());
    await expect(ledger.transitionRoutineRunV2(TEST_UID, ROUTINE, input.runKey, row.revision, { phase: 'dispatched' })).rejects.toThrow('routine_terminal_regression');
    await expect(ledger.transitionRoutineRunV2(TEST_UID, ROUTINE, input.runKey, row.revision, { phase: 'awaiting_reconciliation' })).rejects.toThrow('routine_terminal_regression');
    await expect(ledger.transitionRoutineRunV2(TEST_UID, ROUTINE, input.runKey, row.revision, { conversationId: 'another' })).rejects.toThrow('routine_receipt_conflict');
    expect(fs.readFileSync(file()).equals(terminal)).toBe(true);
  });
  it('reads reserved event format but refuses event execution mutations and schedule projection', async () => {
    const ledger = await load(); const event = { kind: 'task_completed' as const, rootTaskId: 'cogseed-task-event', eventId: 'cogseed-event-one', generation: 1 };
    const input = await reservationFor(event); expect(ledger.routineTriggerKey(event)).toBe(JSON.stringify(['task_completed', event.rootTaskId, event.eventId, 1]));
    bytes(JSON.stringify({ ...input, revision: 1 })); const before = fs.readFileSync(file());
    expect(await ledger.readRoutineRunV2(TEST_UID, ROUTINE, input.runKey)).toMatchObject({ trigger: event }); expect(await ledger.listRoutineRuns(TEST_UID, ROUTINE)).toEqual([]);
    expect(await ledger.reserveRoutineRunV2(TEST_UID, input)).toMatchObject({ ok: false, reason: 'unsupported_trigger' });
    await expect(ledger.transitionRoutineRunV2(TEST_UID, ROUTINE, input.runKey, 1, { phase: 'submitting' })).rejects.toThrow('unsupported_trigger'); expect(fs.readFileSync(file()).equals(before)).toBe(true);
  });
  it('returns no executable winner on actual atomic rename failure and retains a post-rename uncertain identity', async () => {
    const ledger = await load(); bytes(JSON.stringify({ ...legacy(), plannedAtUtc: weekly[0] })); const before = fs.readFileSync(file()); const input = await reservationFor(time);
    const nodeFs = (await import('node:fs')).default; const { syncBuiltinESMExports } = await import('node:module'); const rename = nodeFs.renameSync; let attempts = 0;
    const fault = vi.spyOn(nodeFs, 'renameSync').mockImplementation((from, to) => { if (String(to) === file()) { attempts++; throw Object.assign(new Error('actual rename failed'), { code: 'EIO' }); } return rename(from, to); });
    syncBuiltinESMExports();
    try { expect(await ledger.reserveRoutineRunV2(TEST_UID, input)).toMatchObject({ ok: false, reason: 'routine_ledger_write_uncertain' }); expect(attempts).toBeGreaterThan(0); expect(fs.readFileSync(file()).equals(before)).toBe(true); } finally { fault.mockRestore(); syncBuiltinESMExports(); }
    const late = vi.spyOn(nodeFs, 'renameSync').mockImplementation((from, to) => { rename(from, to); if (String(to) === file()) throw Object.assign(new Error('acknowledgment lost after actual rename'), { code: 'EIO' }); });
    syncBuiltinESMExports();
    try { expect(await ledger.reserveRoutineRunV2(TEST_UID, input)).toMatchObject({ ok: false, reason: 'routine_ledger_write_uncertain' }); } finally { late.mockRestore(); syncBuiltinESMExports(); }
    expect(await ledger.readRoutineRunV2(TEST_UID, ROUTINE, input.runKey)).toMatchObject({ submitRequestId: input.submitRequestId, intendedConversationId: input.intendedConversationId });
    expect(await ledger.reserveRoutineRunV2(TEST_UID, input)).toMatchObject({ ok: false, reason: 'already_reserved' });
  });
});

it('A2 native amendment ledger accepts only exact immutable native message/root shape',async()=>{
 const l=await load(),trigger={kind:'trial' as const,requestId:'req-native-ledger'},runKey=l.routineTriggerKey(trigger);
 const r=await l.reserveRoutineRunV2(TEST_UID,{schemaVersion:2,routineId:ROUTINE,trigger,runKey,generation:1,configFingerprint:'a'.repeat(64),source:'manual_trial',phase:'reserved',recordedAt:new Date().toISOString()});if(!r.ok)throw new Error(r.reason);
 let row=r.run;for(const phase of ['creating_conversation','conversation_bound','submitting'] as const)row=await l.transitionRoutineRunV2(TEST_UID,ROUTINE,runKey,row.revision,{phase});
 row=await l.transitionRoutineRunV2(TEST_UID,ROUTINE,runKey,row.revision,{phase:'dispatched',acceptedRunId:'run-native',acceptedMessageId:'msg-native',rootRequestId:'req-followup-msg-native',rootTaskId:'cogseed-task-native'});
 expect(row.acceptedMessageId).toBe('msg-native');
 await expect(l.transitionRoutineRunV2(TEST_UID,ROUTINE,runKey,row.revision,{acceptedMessageId:'msg-other'})).rejects.toThrow();
 await expect(l.transitionRoutineRunV2(TEST_UID,ROUTINE,runKey,row.revision,{acceptedMessageId:undefined})).rejects.toThrow();
});

describe('A3 routine control and missed policy',()=>{
 it('confirms only the same waiting time row by dedicated CAS, immutable and never injectable',async()=>{
  const l=await load(),at='2026-11-23T09:00:00.000Z',trigger={kind:'time' as const,plannedAtUtc:at},key=l.routineTriggerKey(trigger);
  const input={schemaVersion:2 as const,routineId:ROUTINE,trigger,runKey:key,generation:2,configFingerprint:'a'.repeat(64),source:'resume_catchup' as const,phase:'waiting_decision' as const,recordedAt:new Date().toISOString()};
  expect(await l.reserveRoutineRunV2(TEST_UID,{...input,decisionConfirmation:{kind:'ask_once',confirmedAtUtc:new Date().toISOString(),waitingRevision:1}})).toMatchObject({ok:false});
  const reserved=await l.reserveRoutineRunV2(TEST_UID,input);if(!reserved.ok)throw new Error(reserved.reason);
  await expect(l.transitionRoutineRunV2(TEST_UID,ROUTINE,key,1,{phase:'reserved'})).rejects.toThrow('routine_confirmation_required');
  const outcomes=await Promise.allSettled([l.confirmRoutineDecisionV2(TEST_UID,ROUTINE,key,1),l.confirmRoutineDecisionV2(TEST_UID,ROUTINE,key,1)]);expect(outcomes.filter(o=>o.status==='fulfilled')).toHaveLength(1);
  const row=(await l.readRoutineRunV2(TEST_UID,ROUTINE,key))!;expect(row).toMatchObject({source:'resume_catchup',phase:'reserved',decisionConfirmation:{kind:'ask_once',waitingRevision:1}});
  await expect(l.transitionRoutineRunV2(TEST_UID,ROUTINE,key,row.revision,{decisionConfirmation:undefined})).rejects.toThrow();
  const next=await l.transitionRoutineRunV2(TEST_UID,ROUTINE,key,row.revision,{phase:'creating_conversation'});expect(next.decisionConfirmation).toEqual(row.decisionConfirmation);
 });
 it('finds unbounded local calendar boundaries but enforces replay windows and month-end clamp',async()=>{
  const l=await load(),now=new Date(2026,2,1,10),month=l.latestRoutineBoundary({type:'monthly',day:31,hour:9,minute:0},now);expect(month).toBe(new Date(2026,1,28,9).toISOString());
  const old=new Date(now.getTime()-29*86400000).toISOString();expect(l.latestMissedBoundary({type:'one_time',at:old},now)).toBe(old);
  const ancient='2020-01-01T00:00:00.000Z';expect(l.latestRoutineBoundary({type:'one_time',at:ancient},now)).toBe(ancient);expect(l.latestMissedBoundary({type:'one_time',at:ancient},now)).toBeNull();
  expect(l.latestRoutineBoundary({type:'weekly',weekday:1,hour:9,minute:0},new Date(2026,10,26,10))).toBe(new Date(2026,10,23,9).toISOString());
 });
 it('uses local DST constructor semantics without manufacturing multiple UTC trigger keys',async()=>{
  const previous=process.env.TZ;process.env.TZ='America/New_York';try{
   const l=await load();const spring=new Date(2026,2,8,4);expect(l.latestRoutineBoundary({type:'daily',hour:2,minute:30},spring)).toBe(new Date(2026,2,8,2,30).toISOString());
   const fall=new Date(2026,10,1,3);expect(l.latestRoutineBoundary({type:'daily',hour:1,minute:30},fall)).toBe(new Date(2026,10,1,1,30).toISOString());
  }finally{if(previous===undefined)delete process.env.TZ;else process.env.TZ=previous;}
 });
});
