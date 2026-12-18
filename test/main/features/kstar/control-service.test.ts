import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

let tmpDir: string;
let previousWorkspaceRoot: string | undefined;

beforeEach(() => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-control-'));
  previousWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
});

afterEach(() => {
  if (previousWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWorkspaceRoot;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function hostContext(overrides: Record<string, unknown> = {}) {
  return {
    userId: 'user-a',
    conversationId: 'cid-a',
    sourceMessageId: 'msg-a',
    workspaceId: 'workspace-a',
    allowedToolNames: new Set(['read_file', 'kstar_control']),
    ...overrides,
  };
}

function createStateInput(idempotencyKey = 'turn-a:create') {
  return {
    operation: 'upsert_state',
    idempotencyKey,
    task: {
      operation: 'create',
      title: 'Fix OAuth callback',
    },
    requirement: {
      operation: 'create',
      goalText: 'Validate OAuth state before token exchange',
      expectedResult: {
        summary: 'OAuth callback state is validated',
        acceptanceSignals: ['OAuth callback test passes'],
        source: 'user_message',
        confidence: 0.9,
      },
    },
  };
}

async function seedOpenControlState(options: { legacyMissingRequirementScope?: boolean } = {}) {
  const store = await import('../../../../src/main/features/kstar/requirement-store');
  const task = store.createKstarTaskRecord('user-a', {
    conversationId: 'cid-a',
    workspaceId: 'workspace-a',
    title: 'Existing task',
  });
  const requirement = store.createKstarRequirementRecord('user-a', {
    taskId: task.id,
    conversationId: 'cid-a',
    userMessageIds: ['msg-a'],
    title: 'Existing requirement',
    goalText: 'Complete the existing requirement',
    // Positive recovery fixtures carry the original same-task space proof.
    // Historical missing proof is explicit and remains a rejection fixture.
    ...(!options.legacyMissingRequirementScope ? { workspaceId: task.workspaceId } : {}),
  });
  task.requirementIds = [requirement.id];
  task.currentRequirementId = requirement.id;
  await store.replaceKstarTask('user-a', task);
  await store.replaceKstarRequirement('user-a', requirement);
  await store.writeConversationTaskState('user-a', {
    ...store.createInitialConversationTaskState('user-a', 'cid-a'),
    currentTaskId: task.id,
    currentRequirementId: requirement.id,
  });
  return { store, task, requirement };
}

async function recordCounts() {
  const records = await import('../../../../src/main/features/kstar/episode-store');
  const [tasks, requirements] = await Promise.all([
    records.listKstarJsonRecords('user-a', 'tasks'),
    records.listKstarJsonRecords('user-a', 'requirements'),
  ]);
  return { tasks: tasks.length, requirements: requirements.length };
}

describe('KStar Commander control service', () => {
  it('creates Task and Requirement only for an explicit create and replays the same key', async () => {
    const service = await import('../../../../src/main/features/kstar/control-service');

    const first = await service.executeKstarControl(hostContext(), createStateInput());
    const second = await service.executeKstarControl(hostContext(), createStateInput());

    expect(first).toMatchObject({ ok: true, status: 'state_committed' });
    expect(second).toMatchObject({ ok: true, status: 'state_committed', replayed: true });
    expect(await recordCounts()).toEqual({ tasks: 1, requirements: 1 });
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const state = await store.readConversationTaskState('user-a', 'cid-a');
    expect(state?.controlReceipts).toHaveLength(1);
    expect(state?.controlReceipts?.[0]).toMatchObject({
      operation: 'upsert_state',
      actor: 'commander',
      status: 'ok',
      conversationId: 'cid-a',
    });
  });

  it('topic switch settles the previous task and requirement immediately instead of deferring to a later drain', async () => {
    const service = await import('../../../../src/main/features/kstar/control-service');
    const { store, task, requirement } = await seedOpenControlState();

    const result = await service.executeKstarControl(hostContext(), {
      operation: 'upsert_state',
      idempotencyKey: 'turn-switch:create',
      task: { operation: 'create', title: 'New focus' },
      requirement: { operation: 'create', goalText: 'New focus goal' },
    });

    expect(result).toMatchObject({ ok: true, status: 'state_committed' });
    // 旧任务/旧需求当场终局：话题切换后本会话未必还有回合一一收尾，把账
    // 挂给"回合结束时的 drain"就是历史 14 个任务卡 closing 的根因。
    await expect(store.readKstarTask('user-a', task.id)).resolves.toMatchObject({ status: 'closed', closeReason: 'topic_switch' });
    await expect(store.readKstarRequirement('user-a', requirement.id)).resolves.toMatchObject({ status: 'closed' });
    const state = await store.readConversationTaskState('user-a', 'cid-a');
    expect(state?.currentTaskId).not.toBe(task.id);
    expect(state?.currentRequirementId).not.toBe(requirement.id);
    expect(state?.requirementJustClosed).toBeUndefined();
    expect(state?.taskComplete).toBe(false);
  });

  it('self-heals an empty upsert_state from the triggering user message (host routing fallback)', async () => {
    const service = await import('../../../../src/main/features/kstar/control-service');
    const result = await service.executeKstarControl({
      ...hostContext(),
      sourceMessageText: '审查一下 bus.ts 的守卫实现',
    }, {
      operation: 'upsert_state',
      idempotencyKey: 'turn-heal:create',
      // No task/requirement payloads — the Commander emitted an empty call.
    });

    expect(result).toMatchObject({ ok: true, status: 'state_committed' });
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const task = await store.readKstarTask('user-a', (result as { taskId: string }).taskId);
    expect(task?.title).toBe('审查一下 bus.ts 的守卫实现');
    const requirement = await store.readKstarRequirement('user-a', (result as { requirementId: string }).requirementId);
    expect(requirement?.goalText).toBe('审查一下 bus.ts 的守卫实现');
  });

  it('rejects arbitrary ids and reuse of one key for different normalized input', async () => {
    const service = await import('../../../../src/main/features/kstar/control-service');

    await expect(service.executeKstarControl(hostContext(), {
      operation: 'upsert_state',
      idempotencyKey: 'turn-a:update',
      task: { operation: 'update', taskId: 'kst-other', title: 'Spoofed' },
      requirement: { operation: 'keep', requirementId: 'ksreq-other' },
    })).resolves.toMatchObject({ ok: false, code: 'kstar_control_invalid_input' });

    await service.executeKstarControl(hostContext(), createStateInput('same-key'));
    await expect(service.executeKstarControl(hostContext(), {
      operation: 'abandon',
      idempotencyKey: 'same-key',
      result: { closeReason: 'Changed intent' },
    })).resolves.toMatchObject({ ok: false, code: 'kstar_control_invalid_input' });
    expect(await recordCounts()).toEqual({ tasks: 1, requirements: 1 });
  });

  it('updates only the current persisted Task and Requirement', async () => {
    const seeded = await seedOpenControlState();
    const service = await import('../../../../src/main/features/kstar/control-service');

    const result = await service.executeKstarControl(hostContext(), {
      operation: 'upsert_state',
      idempotencyKey: 'turn-a:update-current',
      task: { operation: 'update', taskId: seeded.task.id, title: 'Updated task' },
      requirement: {
        operation: 'update',
        requirementId: seeded.requirement.id,
        goalText: 'Updated requirement goal',
      },
    });

    expect(result).toMatchObject({
      ok: true,
      status: 'state_committed',
      taskId: seeded.task.id,
      requirementId: seeded.requirement.id,
    });
    await expect(seeded.store.readKstarTask('user-a', seeded.task.id))
      .resolves.toMatchObject({ title: 'Updated task' });
    await expect(seeded.store.readKstarRequirement('user-a', seeded.requirement.id))
      .resolves.toMatchObject({ goalText: 'Updated requirement goal' });
  });

  it('moves finish into the existing closure pipeline, persists evidence, and replays idempotently', async () => {
    const seeded = await seedOpenControlState();
    const service = await import('../../../../src/main/features/kstar/control-service');
    const input = {
      operation: 'finish',
      idempotencyKey: 'turn-a:finish',
      result: {
        finalStatus: 'completed',
        finalText: 'The task is complete.',
        producedFiles: ['report.md'],
        acceptanceEvidence: ['OAuth callback test passes'],
      },
    };

    const first = await service.executeKstarControl(hostContext(), input);
    const second = await service.executeKstarControl(hostContext(), input);

    expect(first).toMatchObject({ ok: true, status: 'finished', taskId: seeded.task.id });
    expect(second).toMatchObject({ ok: true, status: 'finished', replayed: true });
    await expect(seeded.store.readKstarTask('user-a', seeded.task.id))
      .resolves.toMatchObject({ status: 'closing', closeReason: 'user_complete' });
    await expect(seeded.store.readKstarRequirement('user-a', seeded.requirement.id))
      .resolves.toMatchObject({
        status: 'waiting_review',
        completionEvidence: {
          finalStatus: 'completed',
          finalText: 'The task is complete.',
          producedFiles: ['report.md'],
          acceptanceEvidence: ['OAuth callback test passes'],
        },
      });
    await expect(seeded.store.readConversationTaskState('user-a', 'cid-a'))
      .resolves.toMatchObject({
        requirementJustClosed: seeded.requirement.id,
        taskComplete: true,
      });
  });

  it('strips an unevidenced completed claim and propagates the real close reason', async () => {
    const seeded = await seedOpenControlState();
    const service = await import('../../../../src/main/features/kstar/control-service');

    const result = await service.executeKstarControl(hostContext(), {
      operation: 'finish',
      idempotencyKey: 'turn-a:finish-unevidenced',
      result: {
        finalStatus: 'completed',
        finalText: 'Auto-closed after a quiet period (no further user input).',
        producedFiles: [],
        acceptanceEvidence: [],
        closeReason: 'auto_close_quiet',
      },
    });

    expect(result).toMatchObject({ ok: true, status: 'finished' });
    const requirement = await seeded.store.readKstarRequirement('user-a', seeded.requirement.id);
    expect(requirement?.completionEvidence?.finalStatus).toBeUndefined();
    expect(requirement?.completionEvidence?.closeReason).toBe('auto_close_quiet');
    await expect(seeded.store.readKstarTask('user-a', seeded.task.id))
      .resolves.toMatchObject({ status: 'closing', closeReason: 'auto_close' });
  });

  it('keeps negative terminal states without acceptance evidence', async () => {
    const seeded = await seedOpenControlState();
    const service = await import('../../../../src/main/features/kstar/control-service');

    await service.executeKstarControl(hostContext(), {
      operation: 'finish',
      idempotencyKey: 'turn-a:finish-failed',
      result: {
        finalStatus: 'failed',
        finalText: 'Model call exhausted.',
        producedFiles: [],
        acceptanceEvidence: [],
      },
    });

    await expect(seeded.store.readKstarRequirement('user-a', seeded.requirement.id))
      .resolves.toMatchObject({ completionEvidence: { finalStatus: 'failed' } });
  });

  it('records the close reason when a task is abandoned', async () => {
    const seeded = await seedOpenControlState();
    const service = await import('../../../../src/main/features/kstar/control-service');

    const result = await service.executeKstarControl(hostContext(), {
      operation: 'abandon',
      idempotencyKey: 'turn-a:abandon-evidence',
      result: { closeReason: 'User cancelled the task' },
    });

    expect(result).toMatchObject({ ok: true, status: 'abandoned', taskId: seeded.task.id });
    await expect(seeded.store.readKstarRequirement('user-a', seeded.requirement.id))
      .resolves.toMatchObject({
        status: 'abandoned',
        completionEvidence: { closeReason: 'User cancelled the task' },
      });
  });

  it('abandons without creating a replacement Task', async () => {
    const seeded = await seedOpenControlState();
    const service = await import('../../../../src/main/features/kstar/control-service');

    const result = await service.executeKstarControl(hostContext(), {
      operation: 'abandon',
      idempotencyKey: 'turn-a:abandon',
      result: { closeReason: 'User cancelled the task' },
    });

    expect(result).toMatchObject({ ok: true, status: 'abandoned', taskId: seeded.task.id });
    await expect(seeded.store.readKstarTask('user-a', seeded.task.id))
      .resolves.toMatchObject({ status: 'abandoned', closeReason: 'aborted' });
    await expect(seeded.store.readKstarRequirement('user-a', seeded.requirement.id))
      .resolves.toMatchObject({ status: 'abandoned' });
    const state = await seeded.store.readConversationTaskState('user-a', 'cid-a');
    expect(state).toMatchObject({ taskComplete: false });
    expect(state).not.toHaveProperty('currentTaskId');
    expect(state).not.toHaveProperty('currentRequirementId');
    expect(await recordCounts()).toEqual({ tasks: 1, requirements: 1 });
  });

  it('creates and binds an auto-confirmed Projection without posting a card', async () => {
    const seeded = await seedOpenControlState();
    const service = await import('../../../../src/main/features/kstar/control-service');

    const result = await service.executeKstarControl(hostContext(), {
      operation: 'request_projection',
      idempotencyKey: 'turn-a:projection',
      projection: {
        requirementId: seeded.requirement.id,
        purpose: 'Use frozen OAuth review knowledge',
        taskText: 'Complete the existing requirement',
      },
    });

    expect(result).toMatchObject({
      ok: true,
      status: 'projection_confirmed',
      taskId: seeded.task.id,
      requirementId: seeded.requirement.id,
      projectionId: expect.stringMatching(/^proj-/),
      next_step: expect.stringContaining('kstar_forecast'),
    });
    await expect(seeded.store.readKstarRequirement('user-a', seeded.requirement.id))
      .resolves.toMatchObject({
        projectionId: (result as { projectionId: string }).projectionId,
        projectionIds: [(result as { projectionId: string }).projectionId],
      });
    // workspace_policy line: the projection is confirmed on creation.
    const projections = await import('../../../../src/main/features/recall/context-projection');
    await expect(projections.readContextProjection('user-a', (result as { projectionId: string }).projectionId))
      .resolves.toMatchObject({
        status: 'confirmed',
        authorization: 'workspace_policy',
        confirmedAt: expect.any(String),
      });
  });

  it('rebinds an already-confirmed projection left by an interrupted request', async () => {
    const seeded = await seedOpenControlState();
    const projections = await import('../../../../src/main/features/recall/context-projection');
    const orphan = await projections.previewContextProjection('user-a', {
      taskRunId: seeded.task.id,
      workspaceId: 'workspace-a',
      purpose: 'Recover interrupted projection',
      taskText: seeded.requirement.goalText,
      authorization: 'workspace_policy',
      confirm: true,
    });
    const service = await import('../../../../src/main/features/kstar/control-service');

    const result = await service.executeKstarControl(hostContext(), {
      operation: 'request_projection',
      idempotencyKey: 'turn-a:projection-rebind',
      projection: {
        requirementId: seeded.requirement.id,
        purpose: 'Recover interrupted projection',
        taskText: seeded.requirement.goalText,
      },
    });

    expect(result).toMatchObject({
      ok: true,
      status: 'projection_confirmed',
      projectionId: orphan.id,
    });
    await expect(seeded.store.readKstarRequirement('user-a', seeded.requirement.id))
      .resolves.toMatchObject({ projectionId: orphan.id });
    await expect(projections.listContextProjections('user-a', { taskRunId: seeded.task.id }))
      .resolves.toHaveLength(1);
  });

  it('persists closing calibration and keeps a not-met forecast out of completed', async () => {
    const seeded = await seedOpenControlState();
    const service = await import('../../../../src/main/features/kstar/control-service');
    const result = await service.executeKstarControl(hostContext(), {
      operation: 'finish',
      idempotencyKey: 'turn-a:finish-calibration',
      result: {
        finalStatus: 'completed',
        finalText: 'Report written; the user has not confirmed yet.',
        producedFiles: ['report.md'],
        acceptanceEvidence: ['report.md 已生成'],
        evidenceItems: [
          { kind: 'artifact', text: 'report.md' },
          { kind: 'reply_excerpt', text: '交付说明：报告已生成' },
        ],
        forecastCheck: {
          verdict: 'not_met',
          items: [
            { signal: '报告文件存在', verdict: 'met', evidence: 'report.md' },
            { signal: '用户确认收到', verdict: 'not_met', evidence: '用户尚未回复' },
          ],
        },
      },
    });
    expect(result).toMatchObject({ ok: true, status: 'finished' });
    const requirement = await seeded.store.readKstarRequirement('user-a', seeded.requirement.id);
    expect(requirement?.completionEvidence).toMatchObject({
      finalStatus: 'waiting_confirmation',
      evidenceItems: [
        { kind: 'artifact', text: 'report.md' },
        { kind: 'reply_excerpt', text: '交付说明：报告已生成' },
      ],
      forecastCheck: { verdict: 'not_met' },
    });
  });
});


async function pr314ScopedOpen(key = 'pr314:scope:create') {
  const service = await import('../../../../src/main/features/kstar/control-service');
  const store = await import('../../../../src/main/features/kstar/requirement-store');
  const result = await service.executeKstarControl(hostContext(), createStateInput(key));
  expect(result.ok).toBe(true);
  if (!result.ok || !('taskId' in result) || !('requirementId' in result)) throw new Error('fixture scope create failed');
  return { service, store, taskId: result.taskId!, requirementId: result.requirementId! };
}

describe('PR314 control scope', () => {
  it('persists the original host workspace consistently in new task, requirement and exact projection', async () => {
    const f = await pr314ScopedOpen();
    expect((await f.store.readKstarTask('user-a', f.taskId))?.workspaceId).toBe('workspace-a');
    expect((await f.store.readKstarRequirement('user-a', f.requirementId))?.workspaceId).toBe('workspace-a');
    const result = await f.service.executeKstarControl(hostContext(), { operation: 'request_projection', idempotencyKey: 'pr314:scope:projection',
      projection: { requirementId: f.requirementId, purpose: 'review' } });
    expect(result).toMatchObject({ ok: true, status: 'projection_confirmed' });
    if (!result.ok || !('projectionId' in result)) throw new Error('fixture projection failed');
    const projections = await import('../../../../src/main/features/recall/context-projection');
    expect((await projections.readContextProjection('user-a', result.projectionId!)).workspaceId).toBe('workspace-a');
  });

  it('keeps a newly switched task and requirement on the same original host workspace', async () => {
    const f = await pr314ScopedOpen();
    const result = await f.service.executeKstarControl(hostContext(), createStateInput('pr314:scope:switch'));
    expect(result.ok).toBe(true);
    if (!result.ok || !('taskId' in result) || !('requirementId' in result)) throw new Error('fixture task switch failed');
    expect(result.taskId).not.toBe(f.taskId);
    expect((await f.store.readKstarTask('user-a', result.taskId!))?.workspaceId).toBe('workspace-a');
    expect((await f.store.readKstarRequirement('user-a', result.requirementId!))?.workspaceId).toBe('workspace-a');
  });

  it('creates the next requirement under the existing original host task workspace', async () => {
    const f = await pr314ScopedOpen();
    const task = (await f.store.readKstarTask('user-a', f.taskId))!;
    await f.store.replaceKstarTask('user-a', { ...task, currentRequirementId: undefined });
    const state = (await f.store.readConversationTaskState('user-a', 'cid-a'))!;
    await f.store.replaceConversationTaskState('user-a', { ...state, currentRequirementId: undefined });
    const result = await f.service.executeKstarControl(hostContext(), { operation: 'upsert_state', idempotencyKey: 'pr314:scope:next-req',
      task: { operation: 'keep' }, requirement: { operation: 'create', goalText: 'Next original-space requirement' } });
    expect(result.ok).toBe(true);
    if (!result.ok || !('requirementId' in result)) throw new Error('fixture new requirement failed');
    expect((await f.store.readKstarRequirement('user-a', result.requirementId!))?.workspaceId).toBe('workspace-a');
  });

  it.each([undefined, 'workspace-b'])('holds continuation of an existing requirement with scope %s instead of rebinding it', async scope => {
    const f = await pr314ScopedOpen();
    const requirement = (await f.store.readKstarRequirement('user-a', f.requirementId))!;
    const { workspaceId: _oldScope, ...withoutScope } = requirement;
    await f.store.replaceKstarRequirement('user-a', { ...withoutScope, ...(scope ? { workspaceId: scope } : {}) });
    const { kstarRequirementPath } = await import('../../../../src/main/features/kstar/paths');
    const file = kstarRequirementPath('user-a', f.requirementId), bytes = fs.readFileSync(file);
    const result = await f.service.executeKstarControl(hostContext(), { operation: 'upsert_state', idempotencyKey: 'pr314:scope:hold-update',
      task: { operation: 'keep' }, requirement: { operation: 'update', goalText: 'Must not enter the current space' } });
    expect(result.ok).toBe(false);
    expect(fs.readFileSync(file)).toEqual(bytes);
  });

  it('holds projection when a historical requirement has absent space despite the current host space', async () => {
    const { store, task, requirement } = await seedOpenControlState({ legacyMissingRequirementScope: true });
    const { kstarRequirementPath } = await import('../../../../src/main/features/kstar/paths');
    const file = kstarRequirementPath('user-a', requirement.id), bytes = fs.readFileSync(file);
    const service = await import('../../../../src/main/features/kstar/control-service');
    const result = await service.executeKstarControl(hostContext(), { operation: 'request_projection', idempotencyKey: 'pr314:scope:hold-projection',
      projection: { requirementId: requirement.id, purpose: 'review' } });
    expect(result.ok).toBe(false);
    expect(fs.readFileSync(file)).toEqual(bytes);
    const projections = await import('../../../../src/main/features/recall/context-projection');
    expect(await projections.listContextProjections('user-a', { taskRunId: task.id })).toEqual([]);
    expect((await store.readKstarRequirement('user-a', requirement.id))?.workspaceId).toBeUndefined();
  });

  it('does not treat project or model-proposal workspace as original host workspace', async () => {
    const service = await import('../../../../src/main/features/kstar/control-service');
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const input = createStateInput('pr314:scope:forged');
    const result = await service.executeKstarControl(hostContext({ workspaceId: undefined, projectId: 'project-is-not-space' }), {
      ...input, workspaceId: 'model-top-space',
      task: { ...input.task, workspaceId: 'model-task-space' },
      requirement: { ...input.requirement, workspaceId: 'model-req-space' } });
    expect(result.ok).toBe(true);
    if (!result.ok || !('taskId' in result) || !('requirementId' in result)) throw new Error('fixture unscoped create failed');
    expect((await store.readKstarTask('user-a', result.taskId!))?.workspaceId).toBeUndefined();
    expect((await store.readKstarRequirement('user-a', result.requirementId!))?.workspaceId).toBeUndefined();
  });
});
