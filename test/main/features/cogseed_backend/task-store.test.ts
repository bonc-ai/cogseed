import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const USER_A = 'cogseed-store-user-a';
const USER_B = 'cogseed-store-user-b';
let tmpDir: string;
let previousWorkspaceRoot: string | undefined;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-task-store-'));
  previousWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
});

afterEach(() => {
  if (previousWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWorkspaceRoot;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function backend() {
  return import('../../../../src/main/features/cogseed_backend/task-store');
}

async function backendPaths() {
  return import('../../../../src/main/features/cogseed_backend/paths');
}

describe('CogSeed task and session store', () => {
  it('records conversation, agent and run refs on task events so a run is traceable (N-09)', async () => {
    // Regression: task events used to carry only { source } payloads, so a run
    // could be attributed only by parsing the session id string — which is why
    // the 2026-10-12 17:07 incident could not be traced from the event stream.
    const store = await backend();
    const events = await import('../../../../src/main/features/cogseed_backend/event-store');

    const traced = await store.createCogSeedTask(USER_A, {
      requestId: 'req-store-refs',
      task: 'Traceable run.',
      conversationId: 'cid-trace',
      agentId: 'agent-trace',
      groupChatRunId: 'run-trace',
    });
    const [first] = await events.readCogSeedTaskEvents(USER_A, traced.task.taskId, 0, 10);

    expect(first).toMatchObject({
      conversationId: 'cid-trace',
      agentId: 'agent-trace',
      runId: 'run-trace',
    });

    // A task with no refs must not invent them (absence stays semantic).
    const bare = await store.createCogSeedTask(USER_A, {
      requestId: 'req-store-refs-bare',
      task: 'Bare run.',
    });
    const [bareEvent] = await events.readCogSeedTaskEvents(USER_A, bare.task.taskId, 0, 10);
    expect(bareEvent).not.toHaveProperty('conversationId');
    expect(bareEvent).not.toHaveProperty('agentId');
    expect(bareEvent).not.toHaveProperty('runId');
  });

  it('persists a planned task without creating an execution or active session', async () => {
    const store = await backend();
    const events = await import('../../../../src/main/features/cogseed_backend/event-store');
    const result = await store.createCogSeedTask(USER_A, {
      requestId: 'req-store-planned',
      task: 'Save this work for later.',
      initialStatus: 'planned',
      agentId: 'agent-planned',
      conversationId: 'run-center-planned',
      spaceId: 'space-planned',
    });

    expect(result.task).toMatchObject({
      status: 'planned',
      plannedAt: expect.any(String),
      agentId: 'agent-planned',
      conversationId: 'run-center-planned',
      spaceId: 'space-planned',
      resultDeliveryState: 'not-applicable',
    });
    expect(result.task).not.toHaveProperty('executionId');
    expect(result.task).not.toHaveProperty('runtimeWorkerId');
    await expect(store.readCogSeedSession(USER_A, result.task.sessionId)).resolves.not.toHaveProperty('activeTaskId');
    await expect(events.readCogSeedTaskEvents(USER_A, result.task.taskId, 0, 10)).resolves.toEqual([
      expect.objectContaining({ type: 'task.planned', sequence: 1, payload: { requestId: 'req-store-planned' } }),
    ]);
    await expect(store.createCogSeedTask(USER_A, {
      requestId: 'req-store-planned',
      task: 'Save this work for later.',
    })).rejects.toThrow(/payload conflict/i);
  });

  it('creates a CogSeed-owned cloud task/session mapping and reads it from the owner root', async () => {
    const store = await backend();
    const paths = await backendPaths();

    const result = await store.createCogSeedTask(USER_A, {
      requestId: 'req-store-a',
      task: 'Summarize the selected file.',
      profileId: 'openai-compatible:cogseed',
    });

    expect(result.created).toBe(true);
    expect(result.task).toMatchObject({
      ownerId: USER_A,
      executionId: expect.stringMatching(/^cogseed-exec-/),
      requestId: 'req-store-a',
      requestFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      task: 'Summarize the selected file.',
      profileId: 'openai-compatible:cogseed',
      status: 'created',
    });
    expect(result.task.taskId).toMatch(/^cogseed-task-/);
    expect(result.task.sessionId).toMatch(/^cogseed-session-/);
    expect(result.task.runtimeSessionId).toMatch(/^mruntime-/);
    expect(paths.cogseedTaskFile(USER_A, result.task.taskId)).toBe(
      path.join(tmpDir, USER_A, 'cloud', 'cogseed', 'tasks', `${result.task.taskId}.json`),
    );
    await expect(store.readCogSeedTask(USER_A, result.task.taskId)).resolves.toEqual(result.task);
    await expect(store.readCogSeedTask(USER_B, result.task.taskId)).resolves.toBeNull();
    const events = await import("../../../../src/main/features/cogseed_backend/event-store");
    await expect(events.readCogSeedTaskEvents(USER_A, result.task.taskId, 0, 10)).resolves.toEqual([expect.objectContaining({ type: "task.created", sequence: 1, payload: { requestId: "req-store-a" } })]);
  });

  it('rejects a persisted task whose lifecycle status is outside the schema', async () => {
    const store = await backend();
    const paths = await backendPaths();
    const created = await store.createCogSeedTask(USER_A, {
      requestId: 'req-invalid-status',
      task: 'Reject an unknown persisted lifecycle state.',
    });
    const file = paths.cogseedTaskFile(USER_A, created.task.taskId);
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
    persisted.status = 'paused';
    fs.writeFileSync(file, JSON.stringify(persisted));

    await expect(store.readCogSeedTask(USER_A, created.task.taskId)).rejects.toThrow(/malformed CogSeed task/i);
    await expect(store.listCogSeedTasks(USER_A)).rejects.toThrow(/malformed CogSeed task/i);
  });

  it('claims each request exactly once and returns the existing task on repeat start', async () => {
    const store = await backend();

    const [first, second] = await Promise.all([
      store.createCogSeedTask(USER_A, { requestId: 'req-idempotent', task: 'First payload.' }),
      store.createCogSeedTask(USER_A, { requestId: 'req-idempotent', task: 'First payload.' }),
    ]);

    expect([first.created, second.created].filter(Boolean)).toHaveLength(1);
    expect(first.task.taskId).toBe(second.task.taskId);
    expect(first.task.task).toBe(second.task.task);
    await expect(store.createCogSeedTask(USER_A, {
      requestId: 'req-idempotent',
      task: 'Second payload must not run.',
    })).rejects.toThrow(/payload conflict/i);
  });

  it('repairs a stripped modern claim fingerprint while keeping fully legacy records readable', async () => {
    const store = await backend();
    const paths = await backendPaths();
    const created = await store.createCogSeedTask(USER_A, { requestId: 'req-legacy-claim', task: 'Original request.' });
    const claimFile = paths.cogseedRequestClaimFile(USER_A, 'req-legacy-claim');
    const taskFile = paths.cogseedTaskFile(USER_A, created.task.taskId);
    let claim = JSON.parse(fs.readFileSync(claimFile, 'utf8'));
    expect(claim.requestFingerprint).toMatch(/^[a-f0-9]{64}$/);
    delete claim.requestFingerprint;
    fs.writeFileSync(claimFile, JSON.stringify(claim));

    await expect(store.createCogSeedTask(USER_A, {
      requestId: 'req-legacy-claim',
      task: 'Original request.',
    })).resolves.toMatchObject({ created: false, task: { taskId: created.task.taskId } });
    claim = JSON.parse(fs.readFileSync(claimFile, 'utf8'));
    expect(claim.requestFingerprint).toBe(created.task.requestFingerprint);

    const legacyTask = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
    delete legacyTask.requestFingerprint;
    fs.writeFileSync(taskFile, JSON.stringify(legacyTask));
    delete claim.requestFingerprint;
    fs.writeFileSync(claimFile, JSON.stringify(claim));

    await expect(store.createCogSeedTask(USER_A, {
      requestId: 'req-legacy-claim',
      task: 'Legacy replay keeps its historical behavior.',
    })).resolves.toMatchObject({ created: false, task: { taskId: created.task.taskId } });
  });

  it('repairs a unique task written before its request claim without duplicating creation artifacts', async () => {
    const store = await backend();
    const paths = await backendPaths();
    const events = await import('../../../../src/main/features/cogseed_backend/event-store');
    const input = { requestId: 'req-orphan-repair', task: 'Repair this interrupted creation.' };
    const created = await store.createCogSeedTask(USER_A, input);
    const claimFile = paths.cogseedRequestClaimFile(USER_A, input.requestId);
    const eventFile = paths.cogseedTaskEventsFile(USER_A, created.task.taskId);
    const sessionFile = paths.cogseedSessionFile(USER_A, created.task.sessionId);

    fs.rmSync(claimFile);
    fs.rmSync(eventFile);
    const session = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    delete session.activeTaskId;
    fs.writeFileSync(sessionFile, JSON.stringify(session));

    await expect(store.readCogSeedTaskByRequestId(USER_A, input.requestId)).resolves.toMatchObject({
      taskId: created.task.taskId,
    });

    const repaired = await store.createCogSeedTask(USER_A, input);
    const replay = await store.createCogSeedTask(USER_A, input);

    expect(repaired).toMatchObject({ created: false, task: { taskId: created.task.taskId } });
    expect(replay).toMatchObject({ created: false, task: { taskId: created.task.taskId } });
    expect(await store.listCogSeedTasks(USER_A)).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(claimFile, 'utf8'))).toMatchObject({
      taskId: created.task.taskId,
      requestFingerprint: created.task.requestFingerprint,
    });
    await expect(store.readCogSeedSession(USER_A, created.task.sessionId)).resolves.toMatchObject({
      activeTaskId: created.task.taskId,
    });
    await expect(events.readCogSeedTaskEvents(USER_A, created.task.taskId, 0, 10)).resolves.toEqual([
      expect.objectContaining({ type: 'task.created', payload: { requestId: input.requestId } }),
    ]);
  });

  it('repairs a legacy orphan even when old recovery wrote the first lifecycle event', async () => {
    const store = await backend();
    const paths = await backendPaths();
    const lifecycle = await import('../../../../src/main/features/cogseed_backend/lifecycle');
    const events = await import('../../../../src/main/features/cogseed_backend/event-store');
    const input = { requestId: 'req-orphan-recovered-first', task: 'Repair after an interrupted admission.' };
    const created = await store.createCogSeedTask(USER_A, input);
    fs.rmSync(paths.cogseedRequestClaimFile(USER_A, input.requestId));
    fs.rmSync(paths.cogseedTaskEventsFile(USER_A, created.task.taskId));

    await lifecycle.markCogSeedTaskRecoverable(USER_A, created.task.taskId, 'worker_restart');
    await expect(store.createCogSeedTask(USER_A, input)).resolves.toMatchObject({
      created: false,
      task: { taskId: created.task.taskId, status: 'recoverable' },
    });

    expect(JSON.parse(fs.readFileSync(paths.cogseedRequestClaimFile(USER_A, input.requestId), 'utf8'))).toMatchObject({
      taskId: created.task.taskId,
      requestFingerprint: created.task.requestFingerprint,
    });
    await expect(events.readCogSeedTaskEvents(USER_A, created.task.taskId, 0, 10)).resolves.toEqual([
      expect.objectContaining({ type: 'task.recoverable', payload: { errorCode: 'worker_restart' } }),
    ]);
  });

  it('rejects a conflicting replay when repairing a missing request claim', async () => {
    const store = await backend();
    const paths = await backendPaths();
    const created = await store.createCogSeedTask(USER_A, {
      requestId: 'req-orphan-conflict',
      task: 'Original orphan payload.',
    });
    const claimFile = paths.cogseedRequestClaimFile(USER_A, 'req-orphan-conflict');
    fs.rmSync(claimFile);

    await expect(store.createCogSeedTask(USER_A, {
      requestId: 'req-orphan-conflict',
      task: 'Conflicting orphan payload.',
    })).rejects.toThrow(/payload conflict/i);
    expect(await store.listCogSeedTasks(USER_A)).toEqual([
      expect.objectContaining({ taskId: created.task.taskId, task: 'Original orphan payload.' }),
    ]);
    expect(fs.existsSync(claimFile)).toBe(false);
  });

  it('fails closed when one request has multiple orphan tasks', async () => {
    const store = await backend();
    const paths = await backendPaths();
    const first = await store.createCogSeedTask(USER_A, {
      requestId: 'req-multiple-orphans',
      task: 'First orphan.',
    });
    const second = await store.createCogSeedTask(USER_A, {
      requestId: 'req-other-orphan',
      task: 'Second orphan.',
    });
    const secondFile = paths.cogseedTaskFile(USER_A, second.task.taskId);
    const secondRecord = JSON.parse(fs.readFileSync(secondFile, 'utf8'));
    secondRecord.requestId = first.task.requestId;
    fs.writeFileSync(secondFile, JSON.stringify(secondRecord));
    fs.rmSync(paths.cogseedRequestClaimFile(USER_A, first.task.requestId));
    fs.rmSync(paths.cogseedRequestClaimFile(USER_A, second.task.requestId));

    await expect(store.createCogSeedTask(USER_A, {
      requestId: first.task.requestId,
      task: first.task.task,
    })).rejects.toThrow(/multiple CogSeed tasks/i);
    expect(await store.listCogSeedTasks(USER_A)).toHaveLength(2);
    expect(fs.existsSync(paths.cogseedRequestClaimFile(USER_A, first.task.requestId))).toBe(false);
  });

  it('fails closed for a legacy orphan whose request fingerprint cannot be reconstructed', async () => {
    const store = await backend();
    const paths = await backendPaths();
    const created = await store.createCogSeedTask(USER_A, {
      requestId: 'req-legacy-orphan',
      task: 'Legacy orphan payload.',
    });
    const taskFile = paths.cogseedTaskFile(USER_A, created.task.taskId);
    const record = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
    delete record.requestFingerprint;
    fs.writeFileSync(taskFile, JSON.stringify(record));
    fs.rmSync(paths.cogseedRequestClaimFile(USER_A, created.task.requestId));

    await expect(store.createCogSeedTask(USER_A, {
      requestId: created.task.requestId,
      task: created.task.task,
    })).rejects.toThrow(/fingerprint is unavailable/i);
    expect(await store.listCogSeedTasks(USER_A)).toHaveLength(1);
  });

  it('persists formal Agent identity and maps a commander conversation alias to the durable member session', async () => {
    const store = await backend();
    const created = await store.createCogSeedTask(USER_A, {
      requestId: 'req-formal-agent',
      task: 'Run the formal Agent.',
      sessionId: 'gconv-cid-formal',
      agentId: 'agent-formal',
    });

    expect(created.task).toMatchObject({
      sessionId: expect.stringMatching(/^cogseed-session-/),
      conversationId: 'cid-formal',
      agentId: 'agent-formal',
    });
    await expect(store.readCogSeedSession(USER_A, created.task.sessionId)).resolves.toMatchObject({
      sessionKind: 'member',
      actorId: 'agent-formal',
      agentId: 'agent-formal',
      conversationId: 'cid-formal',
    });
  });

  it('reuses only a valid owner session mapping and rejects unsafe IDs before constructing paths', async () => {
    const store = await backend();
    const paths = await backendPaths();

    const session = await store.getOrCreateCogSeedSession(USER_A);
    const reused = await store.getOrCreateCogSeedSession(USER_A, session.sessionId);
    expect(reused).toEqual(session);

    await expect(store.getOrCreateCogSeedSession(USER_B, session.sessionId)).rejects.toThrow(/session/i);
    expect(() => paths.cogseedTaskFile('../escape', 'cogseed-task-a')).toThrow(/user/i);
    expect(() => paths.cogseedTaskFile(USER_A, '../escape')).toThrow(/task/i);
  });
  it('lists only CogSeed sessions in the owner scope in stable order', async () => {
    const store = await backend();
    const first = await store.getOrCreateCogSeedSession(USER_A);
    const second = await store.getOrCreateCogSeedSession(USER_A);
    const sessions = await store.listCogSeedSessions(USER_A);
    expect(sessions.map((row) => row.sessionId)).toEqual(expect.arrayContaining([first.sessionId, second.sessionId]));
    expect(await store.listCogSeedSessions(USER_B)).toEqual([]);
  });

  it('freezes the current complete Skill versions when a task is created', async () => {
    const versions = await import('../../../../src/main/features/skills/version-store');
    const record = await versions.appendFullSkillVersion(USER_A, 'skill-versioned', {
      operation: 'install',
      files: [{ path: 'SKILL.md', content: '---\nname: skill-versioned\ndescription: test\n---\n' }],
      source: { kind: 'manual_edit' },
      security: { outcome: 'pass', findingCount: 0 },
    });
    const store = await backend();
    const pinned = await store.createCogSeedTask(USER_A, {
      requestId: 'req-pinned-skill',
      task: 'Use the versioned Skill.',
      allowedSkillIds: ['skill-versioned'],
    });
    expect(pinned.task).toMatchObject({
      skillVersionPinStatus: 'pinned',
      skillVersionPins: [{
        skillId: 'skill-versioned',
        version: record.version,
        revisionId: record.revisionId,
        manifestHash: record.manifestHash,
      }],
    });
    const runtimeSnapshots = await import('../../../../src/main/features/skills/runtime-snapshot-service');
    const snapshotDir = runtimeSnapshots.skillRuntimeSnapshotDir(USER_A, 'skill-versioned', record.revisionId);
    expect(fs.readFileSync(path.join(snapshotDir, 'SKILL.md'), 'utf8')).toContain('name: skill-versioned');

    const partial = await store.createCogSeedTask(USER_A, {
      requestId: 'req-partial-skill-pins',
      task: 'Use one versioned and one legacy Skill.',
      allowedSkillIds: ['skill-versioned', 'skill-unversioned'],
    });
    expect(partial.task.skillVersionPinStatus).toBe('unpinned');
    expect(partial.task.skillVersionPins).toHaveLength(1);
  });

  it('round-trips the viaP3394Gateway flag so P3394 external agents execute via the gateway, not the raw CLI runner', async () => {
    const store = await backend();

    const result = await store.createCogSeedTask(USER_A, {
      requestId: 'req-p3394-gateway-flag',
      task: 'Cooperate over P3394.',
      executionKind: 'local-cli',
      localCli: { cli: 'codex', agentName: 'Codex', viaP3394Gateway: true },
    });

    // 关键不变量：外接智能体（runtime.kind='p3394-gateway'）的 viaP3394Gateway
    // 标记必须落盘并原样读回，否则 consumeRuntime 退化为 local_agents runner
    // 直连（绕过托管 gateway），P3394 协作失效。
    expect(result.task.localCli).toMatchObject({ cli: 'codex', agentName: 'Codex', viaP3394Gateway: true });
    const reread = await store.readCogSeedTask(USER_A, result.task.taskId);
    expect(reread?.localCli?.viaP3394Gateway).toBe(true);
    // 未设置时既不落盘也不读回 true（默认为本地直连语义）。
    const plain = await store.createCogSeedTask(USER_A, {
      requestId: 'req-plain-cli-flag',
      task: 'Run locally.',
      executionKind: 'local-cli',
      localCli: { cli: 'claude' },
    });
    expect(plain.task.localCli?.viaP3394Gateway).not.toBe(true);
  });

  it('round-trips all durable KSTAR bridge identifiers', async () => {
    const store = await backend();
    const created = await store.createCogSeedTask(USER_A, {
      requestId: 'req-kstar-bridge-ids', task: 'Run a governed task.',
      kstarTaskId: 'kst-bridge-task', kstarRequirementId: 'ksr-bridge-requirement',
      kstarProjectionId: 'proj-bridge-projection', kstarForecastId: 'wf-bridge-forecast',
    });
    await expect(store.readCogSeedTask(USER_A, created.task.taskId)).resolves.toMatchObject({
      kstarTaskId: 'kst-bridge-task', kstarRequirementId: 'ksr-bridge-requirement',
      kstarProjectionId: 'proj-bridge-projection', kstarForecastId: 'wf-bridge-forecast',
    });
    await expect(store.createCogSeedTask(USER_A, {
      requestId: 'req-kstar-bridge-invalid', task: 'Reject unsafe bridge id.', kstarForecastId: '../escape',
    })).rejects.toThrow(/forecast/i);
  });

  it('rechecks live waits, outstanding reviews and deliveries even on previously archived records', async () => {
    const store = await backend();
    const lifecycle = await import('../../../../src/main/features/cogseed_backend/lifecycle');
    const service = (await import('../../../../src/main/features/cogseed_backend/ipc-service')).createCogSeedIpcService();
    const protectedTasks = [
      { status: 'completed', reviewStatus: 'waiting_confirmation' },
      { status: 'waiting_user', errorCode: 'browser_verification_required' },
      { status: 'waiting_user', conversationId: 'cid-confirmation' },
      { status: 'recoverable', groupChatRunId: 'run-recovery', conversationId: 'cid-recovery' },
      { status: 'failed', resultDeliveryState: 'pending-recovery' },
      { status: 'running' }, { status: 'background' }, { status: 'created' }, { status: 'queued' },
    ] as const;
    const ids: string[] = [];
    for (const [i, patch] of protectedTasks.entries()) {
      const { task } = await store.createCogSeedTask(USER_A, { requestId: 'req-protect-' + i, task: 'Keep evidence.' });
      await store.updateCogSeedTask(USER_A, task.taskId, current => ({ ...current, ...patch }));
      ids.push(task.taskId);
    }
    await expect(lifecycle.archiveCogSeedTask(USER_A, ids[0])).rejects.toThrow(/review/i);
    await expect(lifecycle.archiveCogSeedTasksBatch(USER_A, ids)).resolves.toMatchObject({
      archivedCount: 0, skippedCount: ids.length,
    });
    const board = await service.board(USER_A);
    expect(board.tasks).toHaveLength(ids.length);
    for (const row of board.tasks) expect(row.actions).toMatchObject({ archive: false, archiveBatch: false, purge: false });
    for (const id of ids) {
      await store.updateCogSeedTask(USER_A, id, current => ({ ...current, archivedAt: current.updatedAt }));
    }
    for (const row of (await service.board(USER_A)).tasks) {
      expect(row).toMatchObject({ column: 'archived', actions: { purge: false } });
    }
    const report = await store.purgeCogSeedArchivedTasks(USER_A);
    expect(report.retainedTaskIds.sort()).toEqual([...ids].sort());
    expect(report.purgedTaskIds).toEqual([]);
    expect(report.failedTaskIds).toEqual([]);
    for (const id of ids) expect(await store.readCogSeedTask(USER_A, id)).not.toBeNull();
  });

  it('withholds cleanup during browser ownership and rechecks grants after lock waits', async () => {
    const store = await backend();
    const paths = await backendPaths();
    const { fileEditLock } = await import('../../../../src/main/util/locks');
    const lifecycle = await import('../../../../src/main/features/cogseed_backend/lifecycle');
    const { cogseedBrowserManager } = await import('../../../../src/main/features/cogseed_backend/browser-manager');
    const service = (await import('../../../../src/main/features/cogseed_backend/ipc-service')).createCogSeedIpcService();
    const { task } = await store.createCogSeedTask(USER_A, { requestId: 'req-browser-ownership', task: 'Review.' });
    const id = task.taskId;
    await store.updateCogSeedTask(USER_A, id, current => ({ ...current, status: 'completed' }));
    const grant = async () => (await service.board(USER_A)).tasks.find(row => row.taskId === id)?.actions;
    const owned = vi.spyOn(cogseedBrowserManager, 'hasOwned').mockReturnValue(true);
    try {
      expect(await grant()).toMatchObject({ archive: false, archiveBatch: false, purge: false });
      await expect(lifecycle.archiveCogSeedTask(USER_A, id)).rejects.toThrow(/browser/);
      owned.mockReturnValue(false);
      expect(await grant()).toMatchObject({ archive: true, archiveBatch: true });
      const taskLock = fileEditLock(paths.cogseedTaskFile(USER_A, id));
      let batch!: ReturnType<typeof lifecycle.archiveCogSeedTasksBatch>;
      await taskLock.runExclusive(async () => {
        owned.mockClear();
        batch = lifecycle.archiveCogSeedTasksBatch(USER_A, [id]);
        await vi.waitFor(() => expect(owned).toHaveBeenCalled());
        owned.mockReturnValue(true);
      });
      await expect(batch).resolves.toMatchObject({ archivedIds: [], skippedCount: 1 });
      owned.mockReturnValue(false);
      await lifecycle.archiveCogSeedTask(USER_A, id);
      expect(await grant()).toMatchObject({ purge: true });
      const eventLock = fileEditLock(paths.cogseedTaskEventsFile(USER_A, id));
      let purge!: ReturnType<typeof service.purgeArchived>;
      await eventLock.runExclusive(async () => {
        purge = service.purgeArchived(USER_A, { taskIds: [id] });
        await vi.waitFor(() => expect(taskLock.isLocked()).toBe(true));
        owned.mockReturnValue(true);
      });
      await expect(purge).resolves.toMatchObject({ retainedTaskIds: [id], purgedTaskIds: [] });
      expect(await grant()).toMatchObject({ purge: false });
      owned.mockReturnValue(false);
      await expect(service.purgeArchived(USER_A, { taskIds: [id] })).resolves.toMatchObject({ purgedTaskIds: [id] });
    } finally { owned.mockRestore(); }
  });

  it('rechecks a stale purge grant under the task lock and accounts for every confirmed ID', async () => {
    const store = await backend();
    const paths = await backendPaths();
    const { fileEditLock } = await import('../../../../src/main/util/locks');
    const { archiveCogSeedTask, transitionCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/lifecycle');
    const service = (await import('../../../../src/main/features/cogseed_backend/ipc-service')).createCogSeedIpcService();
    const create = async (key: string) => (await store.createCogSeedTask(USER_A, {
      requestId: 'req-purge-' + key, task: key, initialStatus: 'planned',
    })).task;
    const stale = await create('stale');
    const cancelled = await create('cancelled');
    const plan = await create('plan');
    await archiveCogSeedTask(USER_A, stale.taskId);
    await transitionCogSeedTask(USER_A, cancelled.taskId, 'cancelled');
    const board = await service.board(USER_A);
    const granted = board.tasks.filter(row => row.actions.purge).map(row => row.taskId);
    expect(granted.sort()).toEqual([stale.taskId, cancelled.taskId].sort());
    const file = paths.cogseedTaskFile(USER_A, stale.taskId);
    const claim = fileEditLock(paths.cogseedRequestClaimFile(USER_A, stale.requestId));
    let pending!: ReturnType<typeof service.purgeArchived>;
    await fileEditLock(file).runExclusive(async () => {
      pending = service.purgeArchived(USER_A, { taskIds: [...granted, plan.taskId, 'cogseed-task-missing'] });
      await vi.waitFor(() => expect(claim.isLocked()).toBe(true));
      const row = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...row, resultDeliveryState: 'pending-recovery' }));
    });
    const receipt = await pending;
    expect(receipt.purgedTaskIds).toEqual([cancelled.taskId]);
    expect(receipt.retainedTaskIds.sort()).toEqual([stale.taskId, plan.taskId, 'cogseed-task-missing'].sort());
    expect(receipt.failedTaskIds).toEqual([]);
    expect(await store.readCogSeedTask(USER_A, stale.taskId)).toMatchObject({ resultDeliveryState: 'pending-recovery' });
    expect(fs.existsSync(paths.cogseedRequestClaimFile(USER_A, stale.requestId))).toBe(true);
  });

  it('reports only durable changes when an item fails halfway through an archive batch', async () => {
    const logger = await import('../../../../src/main/logger');
    const createLogger = logger.createLogger;
    const warn = vi.fn();
    const spy = vi.spyOn(logger, 'createLogger').mockImplementation(scope => scope === 'cogseed-backend:lifecycle'
      ? { ...createLogger(scope), warn } : createLogger(scope));
    const store = await backend();
    const paths = await backendPaths();
    const lifecycle = await import('../../../../src/main/features/cogseed_backend/lifecycle');
    spy.mockRestore();
    const ids: string[] = [];
    for (const key of ['first', 'broken', 'last']) {
      const { task } = await store.createCogSeedTask(USER_A, { requestId: 'req-' + key, task: key, initialStatus: 'planned' });
      ids.push(task.taskId);
    }
    fs.appendFileSync(paths.cogseedTaskEventsFile(USER_A, ids[1]), '{}\n');
    await expect(lifecycle.archiveCogSeedTasksBatch(USER_A, ids)).resolves.toEqual({
      archivedCount: 2, skippedCount: 0, archivedIds: [ids[0], ids[2]], failedIds: [ids[1]],
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith('Batch archive item failed', {
      taskId: ids[1], reason: 'malformed-event', error: expect.objectContaining({ name: 'Error', message_hash: expect.any(String) }),
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(tmpDir);
    expect((await store.readCogSeedTask(USER_A, ids[1]))?.archivedAt).toBeUndefined();
  });

  it('limits destructive cleanup to the confirmed records, validates the entire list first and deduplicates it', async () => {
    const store = await backend();
    const lifecycle = await import('../../../../src/main/features/cogseed_backend/lifecycle');
    const ids: string[] = [];
    for (const key of ['visible', 'filtered', 'arrived-later']) {
      const { task } = await store.createCogSeedTask(USER_A, { requestId: 'req-' + key, task: key });
      await lifecycle.transitionCogSeedTask(USER_A, task.taskId, 'cancelled');
      ids.push(task.taskId);
    }
    for (const invalid of [[], [ids[0], '../invalid'], Array(501).fill(ids[0])]) {
      await expect(store.purgeCogSeedArchivedTasks(USER_A, invalid)).rejects.toThrow();
    }
    await expect(store.purgeCogSeedArchivedTasks(USER_A, [ids[0], ids[0]])).resolves.toEqual({
      purgedTaskIds: [ids[0]], retainedTaskIds: [], failedTaskIds: [],
    });
    expect(await store.readCogSeedTask(USER_A, ids[0])).toBeNull();
    for (const id of ids.slice(1)) expect(await store.readCogSeedTask(USER_A, id)).not.toBeNull();
  });

  it('purges every task shown as archived in the owner scope without touching hidden safety assets', async () => {
    const store = await backend();
    const paths = await backendPaths();
    const lifecycle = await import('../../../../src/main/features/cogseed_backend/lifecycle');
    const completeAndArchive = async (userId: string, requestId: string, task: string) => {
      const created = await store.createCogSeedTask(userId, { requestId, task });
      await lifecycle.transitionCogSeedTask(userId, created.task.taskId, 'queued');
      await lifecycle.transitionCogSeedTask(userId, created.task.taskId, 'running');
      await lifecycle.transitionCogSeedTask(userId, created.task.taskId, 'completed');
      await lifecycle.archiveCogSeedTask(userId, created.task.taskId);
      return created.task;
    };

    const archived = await completeAndArchive(USER_A, 'req-purge-hidden', 'Hidden archived run.');
    const archivedWithNewerSessionTask = await completeAndArchive(USER_A, 'req-purge-old-pointer', 'Archived older run.');
    const cancelled = await store.createCogSeedTask(USER_A, {
      requestId: 'req-purge-cancelled',
      task: 'Cancelled terminal run shown in the Archived column.',
    });
    await lifecycle.transitionCogSeedTask(USER_A, cancelled.task.taskId, 'cancelled');
    const newer = await store.createCogSeedTask(USER_A, {
      requestId: 'req-purge-new-pointer',
      task: 'New active run must keep the session pointer.',
      sessionId: archivedWithNewerSessionTask.sessionId,
    });
    const unarchived = await store.createCogSeedTask(USER_A, {
      requestId: 'req-purge-unarchived',
      task: 'Visible non-archived run.',
      initialStatus: 'planned',
    });
    const retained = await store.createCogSeedTask(USER_A, {
      requestId: 'req-purge-retained',
      task: 'Legacy archived run whose result is still pending.',
      initialStatus: 'planned',
    });
    await lifecycle.archiveCogSeedTask(USER_A, retained.task.taskId);
    const retainedFile = paths.cogseedTaskFile(USER_A, retained.task.taskId);
    const retainedRecord = JSON.parse(fs.readFileSync(retainedFile, 'utf8'));
    retainedRecord.resultDeliveryState = 'pending-recovery';
    fs.writeFileSync(retainedFile, JSON.stringify(retainedRecord));
    const otherUserArchived = await completeAndArchive(USER_B, 'req-purge-other-user', 'Other owner archived run.');

    const projectionFile = paths.cogseedTaskProjectionFile(USER_A, archived.taskId);
    fs.mkdirSync(path.dirname(projectionFile), { recursive: true });
    fs.writeFileSync(projectionFile, '{}');
    const executionDir = paths.cogseedExecutionDir(USER_A, archived.executionId!);
    fs.mkdirSync(executionDir, { recursive: true });
    fs.writeFileSync(path.join(executionDir, 'record.json'), '{"recallProof":true}');

    await expect(store.readCogSeedSession(USER_A, archived.sessionId)).resolves.toMatchObject({ activeTaskId: archived.taskId });
    await expect(store.readCogSeedSession(USER_A, newer.task.sessionId)).resolves.toMatchObject({ activeTaskId: newer.task.taskId });

    const report = await store.purgeCogSeedArchivedTasks(USER_A);

    expect(report.purgedTaskIds).toEqual(expect.arrayContaining([
      archived.taskId,
      archivedWithNewerSessionTask.taskId,
      cancelled.task.taskId,
    ]));
    expect(report.purgedTaskIds).toHaveLength(3);
    expect(report.retainedTaskIds).toEqual([retained.task.taskId]);
    expect(report.failedTaskIds).toEqual([]);
    for (const file of [
      paths.cogseedRequestClaimFile(USER_A, archived.requestId),
      paths.cogseedTaskEventsFile(USER_A, archived.taskId),
      projectionFile,
      paths.cogseedTaskFile(USER_A, archived.taskId),
    ]) expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(path.join(executionDir, 'record.json'))).toBe(true);
    await expect(store.readCogSeedSession(USER_A, archived.sessionId)).resolves.not.toHaveProperty('activeTaskId');
    await expect(store.readCogSeedSession(USER_A, newer.task.sessionId)).resolves.toMatchObject({ activeTaskId: newer.task.taskId });
    await expect(store.readCogSeedTask(USER_A, unarchived.task.taskId)).resolves.not.toBeNull();
    await expect(store.readCogSeedTask(USER_A, cancelled.task.taskId)).resolves.toBeNull();
    await expect(store.readCogSeedTask(USER_A, retained.task.taskId)).resolves.not.toBeNull();
    await expect(store.readCogSeedTask(USER_B, otherUserArchived.taskId)).resolves.not.toBeNull();

    await expect(store.purgeCogSeedArchivedTasks(USER_A)).resolves.toEqual({
      purgedTaskIds: [], retainedTaskIds: [retained.task.taskId], failedTaskIds: [],
    });
  });

  it('serializes request-ID reads with archived-record purges', async () => {
    let taskFile = '';
    let pauseTaskRead = false;
    let allowTaskRead: () => void = () => {};
    let signalTaskRead: () => void = () => {};
    const taskReadGate = new Promise<void>((resolve) => { allowTaskRead = resolve; });
    const taskReadStarted = new Promise<void>((resolve) => { signalTaskRead = resolve; });

    vi.doMock('node:fs/promises', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs/promises')>();
      return {
        ...actual,
        readFile: async (...args: Parameters<typeof actual.readFile>) => {
          if (pauseTaskRead && path.resolve(String(args[0])) === taskFile) {
            pauseTaskRead = false;
            signalTaskRead();
            await taskReadGate;
          }
          return (actual.readFile as (...readArgs: Parameters<typeof actual.readFile>) => ReturnType<typeof actual.readFile>)(...args);
        },
      };
    });

    try {
      const store = await backend();
      const lifecycle = await import('../../../../src/main/features/cogseed_backend/lifecycle');
      const paths = await backendPaths();
      const locks = await import('../../../../src/main/util/locks');
      const archived = await store.createCogSeedTask(USER_A, {
        requestId: 'req-purge-read-lock',
        task: 'Archived task read during cleanup.',
        initialStatus: 'planned',
      });
      await lifecycle.archiveCogSeedTask(USER_A, archived.task.taskId);
      taskFile = paths.cogseedTaskFile(USER_A, archived.task.taskId);
      pauseTaskRead = true;

      const reading = store.readCogSeedTaskByRequestId(USER_A, archived.task.requestId);
      await taskReadStarted;
      expect(locks.fileEditLock(paths.cogseedRequestClaimFile(USER_A, archived.task.requestId)).isLocked()).toBe(true);

      const purging = store.purgeCogSeedArchivedTasks(USER_A);
      allowTaskRead();
      await expect(reading).resolves.toMatchObject({ taskId: archived.task.taskId });
      await expect(purging).resolves.toMatchObject({ purgedTaskIds: [archived.task.taskId] });
    } finally {
      vi.doUnmock('node:fs/promises');
    }
  });


});
