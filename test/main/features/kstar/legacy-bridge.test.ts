import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpDir: string;
let previousWorkspaceRoot: string | undefined;

beforeEach(() => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-legacy-'));
  previousWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
});

afterEach(() => {
  if (previousWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWorkspaceRoot;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const USER = 'kstar-user-a';
const MAPPED_AT = '2026-11-11T09:00:00.000Z';
const fixedClock = { now: () => MAPPED_AT };

function legacyMapPath(userId = USER): string {
  return path.join(tmpDir, userId, 'cloud', 'kstar', 'legacy-map', 'map.json');
}

async function modules() {
  const [bridge, store] = await Promise.all([
    import('../../../../src/main/features/kstar/legacy-bridge'),
    import('../../../../src/main/features/kstar/episode-store'),
  ]);
  return { bridge, store };
}

describe('run route resolution', () => {
  it('keeps the persisted route even when the caller asks for the other one', async () => {
    const { bridge } = await modules();
    const result = bridge.resolveRunRoute({
      runId: 'run-1',
      persistedRoute: 'legacy',
      entry: 'commander_text',
      requestedRoute: 'joint-v1',
      sessionKind: 'gconv',
    });

    // A persisted route always wins, and the caller that asked the other way is
    // told explicitly instead of being silently re-routed.
    expect(result).toMatchObject({
      ok: false,
      kind: 'conflict',
      code: 'legacy_route_conflict',
      persistedRoute: 'legacy',
      requestedRoute: 'joint-v1',
    });
  });

  it('treats a matching request as a replay of the existing pin', async () => {
    const { bridge } = await modules();
    const result = bridge.resolveRunRoute({
      runId: 'run-1',
      persistedRoute: 'joint-v1',
      entry: 'commander_text',
      requestedRoute: 'joint-v1',
      sessionKind: 'gconv',
    });

    expect(result).toEqual({ ok: true, runId: 'run-1', route: 'joint-v1', source: 'persisted' });
  });

  it('holds an unknown or unparseable persisted route instead of defaulting', async () => {
    const { bridge } = await modules();
    for (const persistedRoute of ['joint-v2', 'joint_v1', '', null, 1, true]) {
      const result = bridge.resolveRunRoute({
        runId: 'run-1',
        persistedRoute,
        entry: 'commander_text',
        sessionKind: 'gconv',
      });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected a hold');
      expect(result.kind).toBe('hold');
      expect(result.code).toBe('legacy_route_unreadable');
    }
  });

  it('reports a typed conflict when a caller asks to change an existing run route', async () => {
    const { bridge } = await modules();
    const result = bridge.resolveRunRoute({
      runId: 'run-1',
      persistedRoute: 'joint-v1',
      entry: 'commander_text',
      requestedRoute: 'legacy',
      sessionKind: 'gconv',
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected a conflict');
    expect(result.kind).toBe('conflict');
    expect(result.code).toBe('legacy_route_conflict');
    expect(result.persistedRoute).toBe('joint-v1');
    expect(result.requestedRoute).toBe('legacy');
  });

  it('defaults a new run to legacy even for an entry that could open joint-v1', async () => {
    const { bridge } = await modules();
    expect(bridge.resolveRunRoute({ runId: 'run-new', entry: 'commander_text', sessionKind: 'gconv' }))
      .toEqual({ ok: true, runId: 'run-new', route: 'legacy', source: 'default' });
    expect(bridge.resolveRunRoute({ runId: 'run-new', entry: 'cli' }))
      .toEqual({ ok: true, runId: 'run-new', route: 'legacy', source: 'default' });
  });

  it('opens joint-v1 only when an admitted entry explicitly asks for it', async () => {
    const { bridge } = await modules();
    expect(bridge.resolveRunRoute({
      runId: 'run-new', entry: 'worker', sessionKind: 'gmember', requestedRoute: 'joint-v1',
    })).toEqual({ ok: true, runId: 'run-new', route: 'joint-v1', source: 'requested' });

    // Requesting the old route is always allowed.
    expect(bridge.resolveRunRoute({ runId: 'run-new', entry: 'cli', requestedRoute: 'legacy' }))
      .toEqual({ ok: true, runId: 'run-new', route: 'legacy', source: 'requested' });

    const denied = [
      { entry: 'cli' as const, sessionKind: 'gconv' },
      { entry: 'unknown' as const, sessionKind: 'gconv' },
      { entry: 'commander_text' as const, sessionKind: 'skill-edit' },
      { entry: 'commander_text' as const },
    ];
    for (const input of denied) {
      const held = bridge.resolveRunRoute({ runId: 'run-new', requestedRoute: 'joint-v1', ...input });
      expect(held.ok).toBe(false);
      if (held.ok) throw new Error('expected a hold');
      expect(held.kind).toBe('hold');
      expect(held.code).toBe('legacy_route_not_allowed');
    }

    const invalid = bridge.resolveRunRoute({
      runId: 'run-new', entry: 'commander_text', sessionKind: 'gconv', requestedRoute: 'joint-v2',
    });
    expect(invalid.ok).toBe(false);
    if (invalid.ok) throw new Error('expected a hold');
    expect(invalid.code).toBe('legacy_route_not_allowed');
  });
});

describe('legacy reference mapping', () => {
  const mappedInput = {
    legacyId: 'kst-legacy-1',
    kind: 'kstar-task' as const,
    status: 'mapped' as const,
    ownerId: 'kst-new-owner',
    targetId: 'kst-new-target',
  };

  it('persists the mapping at the legacy-map record and replays it idempotently', async () => {
    const { bridge, store } = await modules();

    const first = await bridge.mapLegacyReference(USER, mappedInput, fixedClock);
    expect(first).toEqual({
      ok: true,
      created: true,
      entry: {
        legacyId: 'kst-legacy-1',
        kind: 'kstar-task',
        ownerId: 'kst-new-owner',
        targetId: 'kst-new-target',
        mappedAt: MAPPED_AT,
        status: 'mapped',
      },
    });

    const bytes = fs.readFileSync(legacyMapPath(), 'utf8');
    const persisted = JSON.parse(bytes) as Record<string, unknown>;
    expect(persisted).toMatchObject({
      schemaVersion: 1,
      ownerId: USER,
      id: 'map',
      updatedAt: MAPPED_AT,
    });
    expect(persisted.entries).toHaveLength(1);
    await expect(store.readKstarJsonRecord(USER, 'legacy-map', 'map')).resolves.not.toBeNull();

    const replay = await bridge.mapLegacyReference(USER, mappedInput, { now: () => '2027-01-01T00:00:00.000Z' });
    expect(replay).toMatchObject({ ok: true, created: false });
    // A replay never rewrites the append-only record (not even its timestamp).
    expect(fs.readFileSync(legacyMapPath(), 'utf8')).toBe(bytes);
  });

  it('conflicts on a different target and preserves the first mapping', async () => {
    const { bridge } = await modules();
    await bridge.mapLegacyReference(USER, mappedInput, fixedClock);

    const conflict = await bridge.mapLegacyReference(
      USER,
      { ...mappedInput, targetId: 'kst-other-target' },
      fixedClock,
    );
    expect(conflict.ok).toBe(false);
    if (conflict.ok) throw new Error('expected a conflict');
    expect(conflict.code).toBe('legacy_map_conflict');
    expect(conflict.existing.targetId).toBe('kst-new-target');
    expect(conflict.requested).toEqual({
      status: 'mapped',
      ownerId: 'kst-new-owner',
      targetId: 'kst-other-target',
    });

    const sameTargetOtherOwner = await bridge.mapLegacyReference(
      USER,
      { ...mappedInput, ownerId: 'kst-other-owner' },
      fixedClock,
    );
    expect(sameTargetOtherOwner.ok).toBe(false);

    const map = await bridge.readLegacyMap(USER);
    expect(map).not.toBeNull();
    if (!map) throw new Error('expected a persisted map');
    expect(map.entries).toHaveLength(1);
    expect(map.entries[0].targetId).toBe('kst-new-target');
    expect(map.entries[0].ownerId).toBe('kst-new-owner');
  });

  it('records missing/ambiguous without inventing a target and appends a later resolution', async () => {
    const { bridge } = await modules();

    const missing = await bridge.mapLegacyReference(
      USER,
      { legacyId: 'kst-gone-1', kind: 'kstar-task', status: 'missing', ownerId: 'kst-new-owner' },
      fixedClock,
    );
    expect(missing).toMatchObject({ ok: true, created: true, entry: { status: 'missing' } });
    if (!missing.ok) throw new Error('expected a stored mapping');
    expect(Object.prototype.hasOwnProperty.call(missing.entry, 'targetId')).toBe(false);

    const ambiguous = await bridge.mapLegacyReference(
      USER,
      { legacyId: 'kst-gone-2', kind: 'kstar-task', status: 'ambiguous', ownerId: 'kst-new-owner' },
      fixedClock,
    );
    expect(ambiguous).toMatchObject({ ok: true, created: true, entry: { status: 'ambiguous' } });
    if (!ambiguous.ok) throw new Error('expected a stored mapping');
    expect(ambiguous.entry.targetId).toBeUndefined();

    const replay = await bridge.mapLegacyReference(
      USER,
      { legacyId: 'kst-gone-1', kind: 'kstar-task', status: 'missing', ownerId: 'kst-new-owner' },
      { now: () => '2027-01-01T00:00:00.000Z' },
    );
    expect(replay).toMatchObject({ ok: true, created: false });

    // Recovery: a later pass resolves the id. It is appended, never a rewrite.
    const resolved = await bridge.mapLegacyReference(
      USER,
      { legacyId: 'kst-gone-1', kind: 'kstar-task', status: 'mapped', ownerId: 'kst-new-owner', targetId: 'kst-found-1' },
      fixedClock,
    );
    expect(resolved).toMatchObject({ ok: true, created: true, entry: { status: 'mapped', targetId: 'kst-found-1' } });

    const map = await bridge.readLegacyMap(USER);
    if (!map) throw new Error('expected a persisted map');
    const history = map.entries.filter(entry => entry.legacyId === 'kst-gone-1');
    expect(history.map(entry => entry.status)).toEqual(['missing', 'mapped']);
    expect(history[0].targetId).toBeUndefined();

    // Absence is semantic: an unresolved mapping must not carry a target.
    await expect(bridge.mapLegacyReference(USER, {
      legacyId: 'kst-gone-3',
      kind: 'kstar-task',
      status: 'missing',
      ownerId: 'kst-new-owner',
      targetId: 'kst-made-up',
    } as any, fixedClock)).rejects.toThrow(/target/i);
  });

  it('leaves the legacy record untouched on disk', async () => {
    const { bridge } = await modules();
    const legacyPath = path.join(tmpDir, USER, 'cloud', 'kstar', 'tasks', 'kst-legacy-1.json');
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    const legacyBytes = JSON.stringify({
      schemaVersion: 0,
      ownerId: USER,
      id: 'kst-legacy-1',
      title: 'old task',
      status: 'open',
    }, null, 2);
    fs.writeFileSync(legacyPath, legacyBytes, 'utf8');

    await bridge.mapLegacyReference(USER, mappedInput, fixedClock);

    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(legacyBytes);
    expect(fs.existsSync(legacyMapPath())).toBe(true);
    expect(legacyMapPath()).not.toBe(legacyPath);
  });
});

describe('waiting_user restart', () => {
  it('resumes the original run with its token, snapshot and route', async () => {
    const { bridge } = await modules();
    for (const route of ['legacy', 'joint-v1'] as const) {
      const result = bridge.restoreWaitingUser(USER, {
        runId: 'run-waiting-1',
        route,
        token: 'token-waiting-1',
        snapshot: 'snapshot-waiting-1',
      });
      expect(result).toEqual({
        action: 'resume_original',
        runId: 'run-waiting-1',
        tokenRef: 'token-waiting-1',
        snapshotRef: 'snapshot-waiting-1',
        route,
        taskStatus: 'waiting_user',
        recoverable: false,
        opensNewTask: false,
      });
      expect(result.recoverable).toBe(false);
      expect(result.opensNewTask).toBe(false);
    }
  });

  it('holds an incomplete waiting state without turning it recoverable', async () => {
    const { bridge } = await modules();

    const noSnapshot = bridge.restoreWaitingUser(USER, { runId: 'run-waiting-1', route: 'legacy', token: 'token-1' });
    expect(noSnapshot).toMatchObject({
      action: 'held',
      code: 'waiting_state_missing',
      missing: ['snapshot'],
      unreadable: [],
      taskStatus: 'waiting_user',
      recoverable: false,
      opensNewTask: false,
    });

    const nothing = bridge.restoreWaitingUser(USER, { runId: 'run-waiting-1' });
    expect(nothing).toMatchObject({
      action: 'held',
      code: 'waiting_state_missing',
      missing: ['token', 'snapshot', 'route'],
      recoverable: false,
      opensNewTask: false,
    });

    const wrongShape = bridge.restoreWaitingUser(USER, {
      runId: 'run-waiting-1',
      route: 'legacy',
      token: 42,
      snapshot: 'snapshot-1',
    });
    expect(wrongShape).toMatchObject({
      action: 'held',
      code: 'waiting_state_missing',
      missing: [],
      unreadable: ['token'],
      recoverable: false,
      opensNewTask: false,
    });
  });

  it('holds an unreadable route instead of guessing one', async () => {
    const { bridge } = await modules();
    const held = bridge.restoreWaitingUser(USER, {
      runId: 'run-waiting-1',
      route: 'joint-v2',
      token: 'token-1',
      snapshot: 'snapshot-1',
    });
    expect(held).toMatchObject({
      action: 'held',
      code: 'legacy_route_unreadable',
      unreadable: ['route'],
      recoverable: false,
      opensNewTask: false,
    });

    expect(() => bridge.restoreWaitingUser(USER, { route: 'legacy', token: 't', snapshot: 's' }))
      .toThrow(/run id/i);
  });
});

describe('legacy batch migration planning', () => {
  const entries = [
    { legacyId: 'kst-old-1', kind: 'kstar-task' },
    { legacyId: 'kst-old-2', kind: 'kstar-task' },
    { legacyId: 'ksreq-old-3', kind: 'kstar-requirement' },
    { kind: 'kstar-task' },
    null,
    { legacyId: 'kst-old-4', kind: 'not-a-kind' },
  ];

  it('skips already-mapped entries and keeps unreadable ones for retry', async () => {
    const { bridge } = await modules();
    const plan = bridge.planLegacyBatchMigration({
      entries,
      alreadyMapped: [{ legacyId: 'kst-old-2', kind: 'kstar-task' }],
      batchSize: 2,
    });

    expect(plan.mutatesHistory).toBe(false);
    expect(plan.batches).toHaveLength(1);
    expect(plan.batches[0].entries).toEqual([
      { legacyId: 'kst-old-1', kind: 'kstar-task' },
      { legacyId: 'ksreq-old-3', kind: 'kstar-requirement' },
    ]);
    expect(plan.batches[0].batchId).toMatch(/^legacy-batch-[a-f0-9]{16}$/);
    expect(plan.batches[0].skipped).toEqual([
      { inputIndex: 1, legacyId: 'kst-old-2', reason: 'already_mapped' },
    ]);

    expect(plan.skipped.map(skip => [skip.inputIndex, skip.reason])).toEqual([
      [1, 'already_mapped'],
      [3, 'unreadable'],
      [4, 'unreadable'],
      [5, 'unreadable'],
    ]);
    // A failed item is never dropped: every unreadable entry stays retryable.
    expect(plan.retry).toEqual([
      { inputIndex: 3, reason: 'unreadable' },
      { inputIndex: 4, reason: 'unreadable' },
      { inputIndex: 5, legacyId: 'kst-old-4', reason: 'unreadable' },
    ]);
    expect(plan.totalEntries).toBe(6);
    expect(plan.plannedEntries).toBe(2);
    expect(plan.checkpoint).toBe('ksreq-old-3');
    expect(plan.resumeAfter).toBeNull();
  });

  it('is deterministic and a completed plan re-runs as a no-op', async () => {
    const { bridge } = await modules();
    const input = { entries, batchSize: 2 };

    const first = bridge.planLegacyBatchMigration(input);
    const second = bridge.planLegacyBatchMigration(input);
    expect(second).toEqual(first);

    const completed = bridge.planLegacyBatchMigration({
      entries,
      batchSize: 2,
      alreadyMapped: [
        { legacyId: 'kst-old-1', kind: 'kstar-task' },
        { legacyId: 'kst-old-2', kind: 'kstar-task' },
        { legacyId: 'ksreq-old-3', kind: 'kstar-requirement' },
      ],
    });
    expect(completed.batches).toEqual([]);
    expect(completed.plannedEntries).toBe(0);
    expect(completed.checkpoint).toBeNull();
    expect(completed.skipped.filter(skip => skip.reason === 'already_mapped')).toHaveLength(3);
    expect(bridge.planLegacyBatchMigration({
      entries,
      batchSize: 2,
      alreadyMapped: [
        { legacyId: 'kst-old-1', kind: 'kstar-task' },
        { legacyId: 'kst-old-2', kind: 'kstar-task' },
        { legacyId: 'ksreq-old-3', kind: 'kstar-requirement' },
      ],
    })).toEqual(completed);
  });

  it('orders batches and resumes after the last completed legacy id', async () => {
    const { bridge } = await modules();
    const ordered = [
      { legacyId: 'run-a-1', kind: 'run' },
      { legacyId: 'run-a-2', kind: 'run' },
      { legacyId: 'run-a-3', kind: 'run' },
    ];

    const plan = bridge.planLegacyBatchMigration({ entries: ordered, batchSize: 1 });
    expect(plan.batches.map(batch => batch.entries.map(entry => entry.legacyId)))
      .toEqual([['run-a-1'], ['run-a-2'], ['run-a-3']]);
    expect(new Set(plan.batches.map(batch => batch.batchId)).size).toBe(3);
    expect(plan.checkpoint).toBe('run-a-3');

    const resumed = bridge.planLegacyBatchMigration({ entries: ordered, resumeAfter: 'run-a-1', batchSize: 5 });
    expect(resumed.resumeAfter).toBe('run-a-1');
    expect(resumed.batches.flatMap(batch => batch.entries.map(entry => entry.legacyId)))
      .toEqual(['run-a-2', 'run-a-3']);

    // An unknown checkpoint plans from the beginning: never skips unplanned work.
    const unknownPoint = bridge.planLegacyBatchMigration({ entries: ordered, resumeAfter: 'run-missing', batchSize: 5 });
    expect(unknownPoint.resumeAfter).toBeNull();
    expect(unknownPoint.batches.flatMap(batch => batch.entries.map(entry => entry.legacyId)))
      .toEqual(['run-a-1', 'run-a-2', 'run-a-3']);

    const duplicated = bridge.planLegacyBatchMigration({
      entries: [ordered[0], { ...ordered[0] }],
      batchSize: 5,
    });
    expect(duplicated.batches[0].entries).toHaveLength(1);
    expect(duplicated.skipped).toEqual([{ inputIndex: 1, legacyId: 'run-a-1', reason: 'duplicate' }]);
  });
});
