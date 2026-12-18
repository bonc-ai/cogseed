import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const USER = 'lifecycle-impact-user';
let tmp: string;
let previous: string | undefined;

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-lifecycle-impact-'));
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

async function createAssistant(name = '财务 初审'): Promise<string> {
  const agents = await import('../../../../src/main/features/agents');
  const agent = await agents.createPersonalAssistantForUser(USER, { name, description: 'synthetic' });
  expect(agent).not.toBeNull();
  return agent!.agent_id;
}

describe('assistant delete impact', () => {
  it('reports real conversation references, activity and a revision without converting reads to zero', async () => {
    const agentId = await createAssistant();
    const chats = await import('../../../../src/main/features/chats');
    await chats.createConversation(USER, { personalBotAgentId: agentId, title: 'bound' });
    const impact = await import('../../../../src/main/features/assistant_lifecycle/impact');
    const first = await impact.readAssistantDeleteImpact(USER, agentId, {
      listSpaceReferences: vi.fn(async () => []),
      listRoutines: vi.fn(async () => []),
      readActivity: vi.fn(async () => ({
        activeTaskIds: ['task-running', 'task-waiting'], waitingTaskIds: ['task-waiting'],
        recoverableTaskIds: [], unknownTaskIds: [],
      })),
    });
    expect(first.references.conversations.total).toBe(1);
    expect(first.activity.activeTaskIds).toEqual(['task-running', 'task-waiting']);
    expect(first.activity.waitingTaskIds).toEqual(['task-waiting']);
    expect(first.archivePlan.complete).toBe(false);
    expect(first.revision).toMatch(/^[a-f0-9]{64}$/);
    const repeat = await impact.readAssistantDeleteImpact(USER, agentId, {
      listSpaceReferences: vi.fn(async () => []), listRoutines: vi.fn(async () => []),
      readActivity: vi.fn(async () => ({ activeTaskIds: [], waitingTaskIds: [], recoverableTaskIds: [], unknownTaskIds: [] })),
    });
    expect(repeat.revision).not.toBe(first.revision);
  });

  it('counts space references and routine dependencies from the injected owner readers', async () => {
    const agentId = await createAssistant();
    const impact = await import('../../../../src/main/features/assistant_lifecycle/impact');
    const result = await impact.readAssistantDeleteImpact(USER, agentId, {
      listSpaceReferences: vi.fn(async () => [{ spaceId: 'sp-1', name: 'Direct space', kind: 'direct' }]),
      listRoutines: vi.fn(async () => [
        { id: 'routine-1', enabled: true },
        { id: 'routine-2', enabled: false },
      ] as any),
      readActivity: vi.fn(async () => ({ activeTaskIds: [], waitingTaskIds: [], recoverableTaskIds: [], unknownTaskIds: [] })),
    });
    expect(result.references.spaces).toMatchObject({ total: 1, items: [{ spaceId: 'sp-1', kind: 'direct' }] });
    expect(result.references.routines).toMatchObject({ total: 2, enabled: 1 });
  });

  it('reports a real direct space reference through the spaces owner reader', async () => {
    const agentId = await createAssistant();
    const spaces = await import('../../../../src/main/features/spaces');
    const created = await spaces.createSpace(USER, { name: '财务空间', extra_agents: [agentId] });
    expect(created.ok).toBe(true);
    const references = await spaces.listAssistantSpaceReferencesStrict(USER, agentId);
    expect(references).toContainEqual(expect.objectContaining({ spaceId: (created as any).space.space_id, kind: 'direct' }));
    const impact = await import('../../../../src/main/features/assistant_lifecycle/impact');
    const result = await impact.readAssistantDeleteImpact(USER, agentId, {
      listSpaceReferences: spaces.listAssistantSpaceReferencesStrict,
      listRoutines: vi.fn(async () => []), readActivity: vi.fn(async () => ({ activeTaskIds: [], waitingTaskIds: [], recoverableTaskIds: [], unknownTaskIds: [] })),
    });
    expect(result.references.spaces.total).toBe(1);
  });

  it('propagates an owner read failure instead of reporting an empty reference set', async () => {
    const agentId = await createAssistant();
    const impact = await import('../../../../src/main/features/assistant_lifecycle/impact');
    await expect(impact.readAssistantDeleteImpact(USER, agentId, {
      listSpaceReferences: vi.fn(async () => { throw new Error('space index unavailable'); }),
      listRoutines: vi.fn(async () => []),
      readActivity: vi.fn(async () => ({ activeTaskIds: [], waitingTaskIds: [], recoverableTaskIds: [], unknownTaskIds: [] })),
    })).rejects.toThrow('space index unavailable');
  });

  it('changes the revision when the target definition changes', async () => {
    const agentId = await createAssistant();
    const agents = await import('../../../../src/main/features/agents');
    const impact = await import('../../../../src/main/features/assistant_lifecycle/impact');
    const deps = {
      listSpaceReferences: vi.fn(async () => []), listRoutines: vi.fn(async () => []), readActivity: vi.fn(async () => ({ activeTaskIds: [], waitingTaskIds: [], recoverableTaskIds: [], unknownTaskIds: [] })),
    };
    const before = (await impact.readAssistantDeleteImpact(USER, agentId, deps)).revision;
    await agents.updateCustomAgentForUser(USER, agentId, { name: '财务 初审 二' } as any);
    const after = (await impact.readAssistantDeleteImpact(USER, agentId, deps)).revision;
    expect(after).not.toBe(before);
  });
});
