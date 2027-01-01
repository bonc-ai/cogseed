/**
 * P0-01 personal-relay slice: the personal temporary-authorisation roster is
 * read from the current binding/space/member authority (stable ids + names),
 * and the very same pure dependency planner used by group topics consumes it.
 * No business model, no bus dispatch: integrator owns the bus wiring.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel() { yield { type: 'final', text: '' }; yield { type: 'done' }; },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
  abortActiveSessionsForConversation: () => 0,
  hasActiveSession: () => false,
}));

const UID = 'u-personal-dependency';
let dir: string;
let previous: string | undefined;
let cid = '';

beforeEach(async () => {
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-dependency-roster-'));
  process.env.COGSEED_WORKSPACE_ROOT = dir;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
  for (const [id, name] of [['owner', '产品助手'], ['dev', '开发'], ['test', '测试']] as const) {
    const root = path.join(dir, UID, 'cloud/agents', id);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'agent.json'), JSON.stringify({
      agent_id: id, name, description_en: 'Synthetic assistant',
      workflow: 'Complete the requested bounded work.',
    }));
  }
  const personal = await import('../../../../src/main/features/personal_bot');
  cid = (await personal.openPersonalBotConversation(UID, { agentId: 'owner' })).conversation_id;
});

afterEach(async () => {
  await drainMainRuntimeForTest(UID);
  if (cid) await (await import('../../../../src/main/features/group_chat')).dropConv(UID, cid).catch(() => undefined);
  process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('P0-01 › personal authorisation roster and shared dependency plan', () => {
  it('reads only stable authorised ids/names and feeds the shared planner', async () => {
    const policy = await import('../../../../src/main/features/personal_bot_collaboration');
    const planner = await import('../../../../src/main/features/group_chat/dependency-plan');

    const onlyDev = await policy.resolvePersonalBotCollaboration(UID, cid, 'owner', [], ['dev']);
    expect(onlyDev?.ownerId).toBe('owner');
    expect(onlyDev?.requiredIds).toEqual(['dev']);
    const onlyDevRoster = await policy.readPersonalBotCollaborationRoster(
      UID, cid, onlyDev!.ownerId, onlyDev!.memberIds,
    );
    expect(onlyDevRoster.memberIds).toEqual(['owner', 'dev']);
    expect(onlyDevRoster.members.find((member) => member.agent_id === 'dev')?.name).toBe('开发');
    onlyDevRoster.assertCurrent();

    // The authorised candidate slice may contain agents the user did not
    // select yet. They are only selection candidates; text can never enrol them.
    const candidateRoster = await policy.readPersonalBotCollaborationRoster(
      UID, cid, onlyDev!.ownerId, ['owner', 'dev', 'test'],
    );
    expect(candidateRoster.members.find((member) => member.agent_id === 'test')?.name).toBe('测试');
    const missing = planner.planCollaborationDependencies({
      taskId: 'run-personal-dep-1',
      text: '修复导出，再让测试验证',
      selectedAgentIds: onlyDev!.requiredIds,
      roster: candidateRoster.members,
    });
    expect(missing).toMatchObject({ ok: false, reason: 'needs_selection' });
    if (missing.ok || missing.reason !== 'needs_selection') throw new Error('expected needs_selection');
    expect(missing.missing).toEqual([{ clue: '测试', candidate_agent_ids: ['test'], ambiguous: false }]);

    const both = await policy.resolvePersonalBotCollaboration(UID, cid, 'owner', [], ['dev', 'test']);
    const bothRoster = await policy.readPersonalBotCollaborationRoster(UID, cid, both!.ownerId, both!.memberIds);
    const planned = planner.planCollaborationDependencies({
      taskId: 'run-personal-dep-2',
      text: '修复导出，再让测试验证',
      selectedAgentIds: both!.requiredIds,
      roster: bothRoster.members,
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok) throw new Error('expected ok');
    const devStep = planned.steps.find((step) => step.agent_id === 'dev')!;
    const testStep = planned.steps.find((step) => step.agent_id === 'test')!;
    expect(testStep.depends_on).toEqual([devStep.step_id]);
    expect(planner.dependencyUpstreamAgentIds(planned.steps, 'test')).toEqual(['dev']);
  });

  it('run roster reads the frozen member slice and revalidates a revoked executor', async () => {
    const policy = await import('../../../../src/main/features/personal_bot_collaboration');
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const run = await store.createRun({
      uid: UID, cid, submittedText: '修复导出，再让测试验证',
      memberAgentIds: ['owner', 'dev', 'test'], mentionAgentIds: ['dev', 'test'],
      personalBotOwnerId: 'owner', personalBotRoot: true, directDelivery: true,
    });
    expect(run).not.toBeNull();
    const roster = await policy.readPersonalBotCollaborationRunRoster(UID, cid, run!);
    expect(roster.memberIds).toEqual(['owner', 'dev', 'test']);
    expect(roster.members.map((member) => member.agent_id)).toEqual(['owner', 'dev', 'test']);

    const enabled = await import('../../../../src/main/features/component_enabled');
    enabled.setAgentEnabled(UID, 'test', false);
    await expect(policy.readPersonalBotCollaborationRunRoster(UID, cid, run!))
      .rejects.toThrow(/personal bot collaborator unavailable: test/);
  });

  it('rejects a run whose owner token is not the current personal binding', async () => {
    const policy = await import('../../../../src/main/features/personal_bot_collaboration');
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const foreign = await store.createRun({
      uid: UID, cid, submittedText: '修复导出',
      memberAgentIds: ['owner', 'dev'], mentionAgentIds: ['owner', 'dev'],
      personalBotOwnerId: 'owner', personalBotRoot: true,
    });
    expect(foreign).not.toBeNull();
    const chats = await import('../../../../src/main/features/chats');
    await chats.updateConversation(UID, cid, { personal_bot_agent_id: 'dev' });
    await expect(policy.readPersonalBotCollaborationRunRoster(UID, cid, foreign!)).rejects.toThrow();
  });
});
