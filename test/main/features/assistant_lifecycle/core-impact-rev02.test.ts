import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const USER = 'lifecycle-core-impact';
const ID = 'native-core-impact';
let tmp: string;
let previous: string | undefined;

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-core-impact-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmp;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(USER);
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function writeTarget(extra: Record<string, unknown> = {}, id = ID, marketplace = false): Promise<string> {
  const paths = await import('../../../../src/main/paths');
  const file = marketplace ? path.join(paths.userMarketplaceAgentDir(USER, id), 'agent.json') : paths.agentDefinitionFile(USER, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ agent_id: id, name: 'Synthetic native', workflow: 'Only synthetic work.',
    created_at: '2026-12-03T00:00:00Z', updated_at: '2026-12-03T00:00:00Z', ...extra }));
  return file;
}

function emptyActivity() {
  return { activeTaskIds: [] as string[], waitingTaskIds: [] as string[], recoverableTaskIds: [] as string[], unknownTaskIds: [] as string[] };
}

// Inject only narrow result readers to test composition; actual disk strictness
// and original execution owner facts are covered separately in their packages.
function readers() {
  return {
    listConversations: vi.fn(async () => [] as any[]),
    listSpaceReferences: vi.fn(async () => [] as any[]),
    listRoutines: vi.fn(async () => [] as any[]),
    readActivity: vi.fn(async () => emptyActivity()),
  };
}

function snapshot(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) { result[path.relative(dir, file) + '/'] = ''; visit(file); }
      else result[path.relative(dir, file)] = fs.readFileSync(file).toString('base64');
    }
  };
  visit(dir);
  return result;
}

describe('core impact rev02 authoritative target and fingerprint', () => {
  it.each([
    ['default_model', { provider: 'synthetic', model: 'alternate' }],
    ['tools', { allow: ['read_file'], deny: ['shell'] }],
    ['inputs', [{ id: 'period', type: 'string', required: true, label: 'Period' }]],
  ])('invalidates preview when persisted %s configuration changes', async (field, value) => {
    const file = await writeTarget();
    const { readAssistantDeleteImpact: impact } = await import('../../../../src/main/features/assistant_lifecycle/impact');
    const deps = readers();
    const before = await impact(USER, ID, deps);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...raw, [field]: value }));
    const after = await impact(USER, ID, deps);
    expect(after.revision).not.toBe(before.revision);
    const { beginAssistantDeletion: begin } = await import('../../../../src/main/features/assistant_lifecycle/service');
    await expect(begin(USER, { agentId: ID, operationId: 'stale-config', revision: before.revision }, deps))
      .rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_REVISION_STALE' });
    const store = await import('../../../../src/main/features/assistant_lifecycle/store');
    expect(await store.readAssistantLifecycleGate(USER, ID)).toBeNull();
  });

  it('ignores runtime counters and object key order while preserving complete configuration', async () => {
    const file = await writeTarget({ tools: { allow: ['read_file'], options: { b: 2, a: 1 } } });
    const { readAssistantDeleteImpact: impact } = await import('../../../../src/main/features/assistant_lifecycle/impact');
    const deps = readers();
    const first = await impact(USER, ID, deps);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...raw, updated_at: '2026-12-04T00:00:00Z',
      runtime_stats: { runs: 1000 }, tools: { options: { a: 1, b: 2 }, allow: ['read_file'] } }));
    expect((await impact(USER, ID, deps)).revision).toBe(first.revision);
  });

  it('canonicalizes duplicate/reordered reference sets and retains each routine enabled identity', async () => {
    await writeTarget();
    const { readAssistantDeleteImpact: impact } = await import('../../../../src/main/features/assistant_lifecycle/impact');
    const deps = readers();
    deps.listConversations.mockResolvedValue(['cid-b', 'cid-a', 'cid-a']);
    deps.listSpaceReferences.mockResolvedValue([
      { spaceId: 'space-b', name: 'B', kind: 'base' }, { spaceId: 'space-a', name: 'A', kind: 'direct' },
    ]);
    deps.listRoutines.mockResolvedValue([{ id: 'routine-b', enabled: false }, { id: 'routine-a', enabled: true }]);
    const first = await impact(USER, ID, deps);
    expect(first.references.conversations).toEqual({ total: 2, ids: ['cid-a', 'cid-b'] });
    expect(first.references.routines).toEqual({ total: 2, enabled: 1, ids: ['routine-a', 'routine-b'] });
    deps.listConversations.mockResolvedValue(['cid-a', 'cid-b']);
    deps.listSpaceReferences.mockResolvedValue([
      { spaceId: 'space-a', name: 'A', kind: 'direct' }, { spaceId: 'space-b', name: 'B', kind: 'base' },
    ]);
    deps.listRoutines.mockResolvedValue([{ id: 'routine-a', enabled: true }, { id: 'routine-b', enabled: false }]);
    expect((await impact(USER, ID, deps)).revision).toBe(first.revision);
    deps.listRoutines.mockResolvedValue([{ id: 'routine-a', enabled: false }, { id: 'routine-b', enabled: true }]);
    expect((await impact(USER, ID, deps)).revision).not.toBe(first.revision);
  });

  it('calls the activity contract and canonicalizes every blocking activity set', async () => {
    await writeTarget();
    const { readAssistantDeleteImpact: impact } = await import('../../../../src/main/features/assistant_lifecycle/impact');
    const deps = readers();
    deps.readActivity.mockResolvedValue({ activeTaskIds: ['task-b', 'task-a', 'task-a'], waitingTaskIds: ['task-a'],
      recoverableTaskIds: ['recoverable'], unknownTaskIds: ['unsettled'] });
    const first = await impact(USER, ID, deps);
    expect(first.activity).toEqual({ activeTaskIds: ['task-a', 'task-b'], waitingTaskIds: ['task-a'],
      recoverableTaskIds: ['recoverable'], unknownTaskIds: ['unsettled'] });
    expect(deps.readActivity).toHaveBeenCalledWith(USER, ID);
    expect(deps.listConversations).toHaveBeenCalledWith(USER, ID);
    expect(deps.listRoutines).toHaveBeenCalledWith(USER, ID);
  });

  it('never enriches display metadata, creates caches, or changes any source bytes during preview', async () => {
    await writeTarget();
    const { readAssistantDeleteImpact: impact } = await import('../../../../src/main/features/assistant_lifecycle/impact');
    const before = snapshot(tmp);
    await impact(USER, ID, readers());
    expect(snapshot(tmp)).toEqual(before);
  });

  it('rejects a corrupt selected marketplace definition rather than falling back to a valid custom collision', async () => {
    await writeTarget();
    const marketplace = await writeTarget({}, ID, true);
    fs.writeFileSync(marketplace, '{corrupt');
    const { readAssistantDeleteImpact: impact } = await import('../../../../src/main/features/assistant_lifecycle/impact');
    await expect(impact(USER, ID, readers())).rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_INVALID' });
  });

  it.each([
    ['default', 'commander', {}, false],
    ['platform', ID, {}, true],
    ['management', ID, { interaction_mode: 'management_only' }, false],
    ['CLI', ID, { runtime: { kind: 'cli', cli: 'codex' } }, false],
    ['gateway', ID, { runtime: { kind: 'p3394-gateway', cli: 'synthetic' } }, false],
  ])('rejects %s at both host preview and begin without writing a gate', async (_label, id, extra, marketplace) => {
    await writeTarget(extra, id, marketplace);
    const service = await import('../../../../src/main/features/assistant_lifecycle/service');
    const store = await import('../../../../src/main/features/assistant_lifecycle/store');
    const deps = readers();
    await expect(service.previewAssistantDeletion(USER, id, deps)).rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_INVALID' });
    await expect(service.beginAssistantDeletion(USER, { agentId: id, operationId: 'unsupported', revision: '0'.repeat(64) }, deps))
      .rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_INVALID' });
    expect(await store.readAssistantLifecycleGate(USER, id)).toBeNull();
  });
});

describe('core service rev02 activity blocks without durable pending', () => {
  it('refuses a known real created task and preserves its original lifecycle bytes', async () => {
    await writeTarget();
    const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
    const created = await tasks.createCogSeedTask(USER, { requestId: 'req-core-known-created', task: 'Synthetic pending work',
      agentId: ID, conversationId: 'core-synthetic-conversation' });
    const service = await import('../../../../src/main/features/assistant_lifecycle/service');
    // Use the real activity reader here, not an injected activity result.
    const { readActivity: _unused, ...deps } = readers();
    const preview = await service.previewAssistantDeletion(USER, ID, deps);
    expect(preview.activity.activeTaskIds).toContain(created.task.taskId);
    const before = snapshot(tmp);
    await expect(service.beginAssistantDeletion(USER, { agentId: ID, operationId: 'known-created', revision: preview.revision }, deps))
      .rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_ACTIVE_WORK' });
    expect(snapshot(tmp)).toEqual(before);
  });

  it.each(['activeTaskIds', 'waitingTaskIds', 'recoverableTaskIds', 'unknownTaskIds'] as const)
    ('refuses the %s reader result before writing pending', async field => {
      await writeTarget();
      const deps = readers();
      deps.readActivity.mockResolvedValue({ ...emptyActivity(), [field]: ['synthetic-blocker'] });
      const service = await import('../../../../src/main/features/assistant_lifecycle/service');
      const store = await import('../../../../src/main/features/assistant_lifecycle/store');
      const preview = await service.previewAssistantDeletion(USER, ID, deps);
      await expect(service.beginAssistantDeletion(USER, { agentId: ID, operationId: 'known-blocker', revision: preview.revision }, deps))
        .rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_ACTIVE_WORK' });
      expect(await store.readAssistantLifecycleGate(USER, ID)).toBeNull();
    });
});


describe('core impact rev02 gate snapshot consistency', () => {
  it.each(['preview', 'impact'] as const)('holds the lifecycle mutex through %s reference reads', async entry => {
    await writeTarget();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const deps = readers();
    deps.readActivity.mockImplementation(async () => {
      entered.resolve();
      await release.promise;
      return emptyActivity();
    });
    const service = await import('../../../../src/main/features/assistant_lifecycle/service');
    const impact = await import('../../../../src/main/features/assistant_lifecycle/impact');
    const admission = await import('../../../../src/main/features/assistant_lifecycle/admission');
    const store = await import('../../../../src/main/features/assistant_lifecycle/store');
    const reading = entry === 'preview'
      ? service.previewAssistantDeletion(USER, ID, deps)
      : impact.readAssistantDeleteImpact(USER, ID, deps);
    await entered.promise;
    let writerEntered = false;
    const writing = admission.withAssistantLifecycleGateLock(USER, ID, async () => {
      writerEntered = true;
      await store.writeAssistantLifecycleGate(USER, {
        schemaVersion: 1, ownerId: USER, agentId: ID, state: 'deletion_pending',
        revision: 'f'.repeat(64), operationId: 'concurrent-gate', updatedAt: new Date().toISOString(),
      });
    });
    try {
      // The competitor marks entry before any IO. One event-loop checkpoint
      // drains its mutex-acquisition microtasks; no timed sleep is needed.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(writerEntered).toBe(false);
    } finally {
      release.resolve();
      await Promise.all([reading, writing]);
    }
    expect((await reading).lifecycleState).toBe('available');
    expect(await store.readAssistantLifecycleGate(USER, ID)).toMatchObject({ operationId: 'concurrent-gate' });
  });
});
