import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const USER = 'lifecycle-core-rev02';
let tmp: string;
let previous: string | undefined;

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-lifecycle-core-rev02-'));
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

const deferred = () => Promise.withResolvers<void>();

// Both cases exercise real shared mutexes. No timing sleep or filesystem mock:
// gate callbacks enter synchronously once the actual mutex has been acquired.
describe('core rev02 non-reentrant lifecycle locking', () => {
  it('queues an inherited detached child behind the current real lock owner', async () => {
    const { withAssistantLifecycleGateLock: gate } = await import('../../../../src/main/features/assistant_lifecycle/admission');
    const childStart = deferred();
    let child!: Promise<void>;
    let childEntered = false;
    await gate(USER, 'agent-a', async () => {
      child = childStart.promise.then(() => gate(USER, 'agent-a', async () => { childEntered = true; }));
    });
    const ownerEntered = deferred();
    const releaseOwner = deferred();
    const owner = gate(USER, 'agent-a', async () => {
      ownerEntered.resolve();
      await releaseOwner.promise;
    });
    await ownerEntered.promise;
    childStart.resolve();
    // Drain childStart.then and the mutex attempt before inspecting overlap.
    await new Promise<void>(resolve => setImmediate(resolve));
    const overlapped = childEntered;
    releaseOwner.resolve();
    await Promise.all([owner, child]);
    expect(overlapped).toBe(false);
    expect(childEntered).toBe(true);
  });

  it('queues parallel child branches until their outer gate actually releases', async () => {
    const { withAssistantLifecycleGateLock: gate } = await import('../../../../src/main/features/assistant_lifecycle/admission');
    const entered: string[] = [];
    let children!: Promise<void>[];
    let inside: string[] = [];
    await gate(USER, 'agent-a', async () => {
      children = ['left', 'right'].map(id => gate(USER, 'agent-a', async () => { entered.push(id); }));
      inside = [...entered];
    });
    await Promise.all(children);
    expect(inside).toEqual([]);
    expect(entered).toEqual(['left', 'right']);
  });
});

describe('core rev02 phase-specific durable schema', () => {
  it.each([
    ['pending without operation', { state: 'deletion_pending' }],
    ['archived without batch', { state: 'archived', operationId: 'op-a' }],
    ['deleted without batch', { state: 'deleted', operationId: 'op-a' }],
    ['available with operation', { state: 'available', operationId: 'op-a' }],
    ['unknown phase', { state: 'available', phase: 'teleported' }],
  ])('rejects %s from real gate bytes without running work', async (_label, fields) => {
    const store = await import('../../../../src/main/features/assistant_lifecycle/store');
    const { withAssistantLifecycleAdmission: admit } = await import('../../../../src/main/features/assistant_lifecycle/admission');
    const file = store.assistantLifecycleGateFile(USER, 'agent-a');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, ownerId: USER, agentId: 'agent-a',
      revision: 'a'.repeat(64), updatedAt: '2026-12-03T00:00:00Z', ...fields }));
    const work = vi.fn(async () => 'must not execute');
    await expect(admit(USER, 'agent-a', work)).rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_CORRUPT' });
    expect(work).not.toHaveBeenCalled();
  });
});
