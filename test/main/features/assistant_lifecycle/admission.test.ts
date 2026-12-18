import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const USER = 'lifecycle-admission-user';
let tmp: string;
let previous: string | undefined;

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-lifecycle-admission-'));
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

async function pendingGateFor(agentId: string): Promise<void> {
  const store = await import('../../../../src/main/features/assistant_lifecycle/store');
  await store.writeAssistantLifecycleGate(USER, {
    schemaVersion: 1, ownerId: USER, agentId, state: 'deletion_pending',
    revision: 'e'.repeat(64), operationId: 'op-pending', updatedAt: new Date().toISOString(),
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  const box = Promise.withResolvers<void>();
  return { promise: box.promise, resolve: box.resolve };
}

async function createAgent(name = '门禁 助手'): Promise<string> {
  const agents = await import('../../../../src/main/features/agents');
  const agent = await agents.createPersonalAssistantForUser(USER, { name });
  expect(agent).not.toBeNull();
  return agent!.agent_id;
}

describe('assistant lifecycle admission', () => {
  it('refuses ordinary work under a pending gate and reports the state/operation', async () => {
    const store = await import('../../../../src/main/features/assistant_lifecycle/store');
    const admission = await import('../../../../src/main/features/assistant_lifecycle/admission');
    await store.writeAssistantLifecycleGate(USER, {
      schemaVersion: 1, ownerId: USER, agentId: 'agent-pending', state: 'deletion_pending',
      revision: 'b'.repeat(64), operationId: 'op-pending', updatedAt: new Date().toISOString(),
    });
    const run = vi.fn(async () => 'should-not-run');
    await expect(admission.withAssistantLifecycleAdmission(USER, 'agent-pending', run))
      .rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_BLOCKED', state: 'deletion_pending', operationId: 'op-pending' });
    expect(run).not.toHaveBeenCalled();
  });

  it('serializes the same agent and runs different agents in parallel without recursive locking', async () => {
    const admission = await import('../../../../src/main/features/assistant_lifecycle/admission');
    const started = deferred();
    const first = deferred();
    const order: string[] = [];
    const one = admission.withAssistantLifecycleAdmission(USER, 'agent-one', async () => {
      order.push('one-start');
      started.resolve();
      await first.promise;
      order.push('one-end');
    });
    // Establish the holder before racing a waiter against a different key.
    await started.promise;
    const two = admission.withAssistantLifecycleAdmission(USER, 'agent-one', async () => {
      order.push('two-start');
    });
    const other = admission.withAssistantLifecycleAdmission(USER, 'agent-two', async () => {
      order.push('other');
    });
    await other;
    expect(order).toEqual(['one-start', 'other']);
    first.resolve();
    await Promise.all([one, two]);
    expect(order).toEqual(['one-start', 'other', 'one-end', 'two-start']);
  });

  it('persists one operation, is idempotent for the same operation, refuses another and stale revisions', async () => {
    const agentId = await createAgent();
    const service = await import('../../../../src/main/features/assistant_lifecycle/service');
    const store = await import('../../../../src/main/features/assistant_lifecycle/store');
    const deps = {
      listSpaceReferences: vi.fn(async () => []), listRoutines: vi.fn(async () => []), readActivity: vi.fn(async () => ({ activeTaskIds: [], waitingTaskIds: [], recoverableTaskIds: [], unknownTaskIds: [] })),
    };
    const preview = await service.previewAssistantDeletion(USER, agentId, deps);
    await expect(service.beginAssistantDeletion(USER, { agentId, revision: '0'.repeat(64), operationId: 'op-a' }, deps))
      .rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_REVISION_STALE' });
    const receipt = await service.beginAssistantDeletion(USER, {
      agentId, revision: preview.revision, operationId: 'op-a',
    }, deps);
    expect(receipt).toMatchObject({ state: 'deletion_pending', operationId: 'op-a', revision: preview.revision });
    await expect(service.beginAssistantDeletion(USER, {
      agentId, revision: preview.revision, operationId: 'op-a',
    }, deps)).resolves.toEqual(receipt);
    await expect(service.beginAssistantDeletion(USER, {
      agentId, revision: preview.revision, operationId: 'op-b',
    }, deps)).rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_ALREADY_PROCESSING', operationId: 'op-a' });
    const gate = await store.readAssistantLifecycleGate(USER, agentId);
    expect(gate).toMatchObject({ state: 'deletion_pending', operationId: 'op-a', revision: preview.revision });
    await expect(store.readAssistantLifecycleGate('other-user', agentId)).resolves.toBeNull();
    // Restart: the gate is durable, not process memory.
    vi.resetModules();
    const restartedStore = await import('../../../../src/main/features/assistant_lifecycle/store');
    await expect(restartedStore.readAssistantLifecycleGate(USER, agentId))
      .resolves.toMatchObject({ state: 'deletion_pending', operationId: 'op-a' });
  });

  it('keys the gate by agent id and serializes final admission against deletion begin', async () => {
    const agentId = await createAgent();
    const service = await import('../../../../src/main/features/assistant_lifecycle/service');
    const store = await import('../../../../src/main/features/assistant_lifecycle/store');
    const admission = await import('../../../../src/main/features/assistant_lifecycle/admission');
    const deps = {
      listSpaceReferences: vi.fn(async () => []), listRoutines: vi.fn(async () => []), readActivity: vi.fn(async () => ({ activeTaskIds: [], waitingTaskIds: [], recoverableTaskIds: [], unknownTaskIds: [] })),
    };
    await pendingGateFor(agentId);
    const otherRan = vi.fn(async () => 'other');
    await expect(admission.withAssistantLifecycleAdmission(USER, 'agent-other', otherRan)).resolves.toBe('other');
    expect(otherRan).toHaveBeenCalledTimes(1);
    await store.clearAssistantLifecycleGate(USER, agentId);
    const preview = await service.previewAssistantDeletion(USER, agentId, deps);
    const release = deferred();
    let admitted = false;
    const hold = admission.withAssistantLifecycleAdmission(USER, agentId, async () => {
      admitted = true;
      await release.promise;
    });
    await vi.waitFor(() => expect(admitted).toBe(true));
    const begin = service.beginAssistantDeletion(USER, { agentId, revision: preview.revision, operationId: 'op-race' }, deps);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(await store.readAssistantLifecycleGate(USER, agentId)).toBeNull();
    release.resolve();
    await hold;
    await begin;
    expect(await store.readAssistantLifecycleGate(USER, agentId)).toMatchObject({ state: 'deletion_pending', operationId: 'op-race' });
  });

  it('fails closed on a corrupt gate and does not downgrade to available', async () => {
    const store = await import('../../../../src/main/features/assistant_lifecycle/store');
    const admission = await import('../../../../src/main/features/assistant_lifecycle/admission');
    const file = store.assistantLifecycleGateFile(USER, 'agent-corrupt');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, agentId: 'agent-corrupt', state: 'available' }), 'utf8');
    await expect(admission.withAssistantLifecycleAdmission(USER, 'agent-corrupt', vi.fn()))
      .rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_CORRUPT' });
  });
});
