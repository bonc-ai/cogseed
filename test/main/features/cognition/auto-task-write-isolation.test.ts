import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const uid = 'auto-task-isolation-user';
let root: string;
let previousRoot: string | undefined;

beforeEach(() => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-auto-task-iso-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('auto task cognition write isolation', () => {
  it('rejects auto-task seed messages as human instruction sources while allowing real user replies in the same conversation', async () => {
    const { appendJsonl } = await import('../../../../src/main/storage');
    const { conversationMessageReadFile } = await import('../../../../src/main/util/project-layout');
    const { readHumanInstructionSource } = await import('../../../../src/main/features/cognition/human-instruction-provenance');

    const cid = 'conv-auto-1';
    const msgFile = conversationMessageReadFile(uid, cid);
    await appendJsonl(msgFile, {
      id: 'msg-auto-seed',
      ts: '2026-12-07T02:00:00.000Z',
      from: 'user',
      to: ['commander'],
      origin_auto_task_id: 'task-nightly-1',
      text: '把这条夜间巡检规则写进本体',
    });
    await appendJsonl(msgFile, {
      id: 'msg-human-followup',
      ts: '2026-12-07T09:00:00.000Z',
      from: 'user',
      to: ['commander'],
      text: '我本人确认，把这条规则记到本体里',
    });

    await expect(readHumanInstructionSource(uid, cid, 'msg-auto-seed')).rejects.toThrow();
    const human = await readHumanInstructionSource(uid, cid, 'msg-human-followup');
    expect(human.id).toBe('msg-human-followup');
  });

  it('blocks createCognition when sourceMessageFromUser is false (scheduled auto task turn)', async () => {
    const { createCognition } = await import('../../../../src/main/features/cognition/create-service');
    await expect(createCognition(uid, {
      cid: 'conv-auto-2',
      turnId: 'turn-1',
      sourceMessageId: 'msg-auto-seed',
      sourceMessageFromUser: false,
      taskText: '创建一个技能规则',
    }, {
      target: 'skill',
      cognition: { title: '技能', statement: '说明', value: '价值', scope: 'general' },
      reason: 'auto task attempt',
    })).rejects.toMatchObject({ code: 'not_authorized' });
  });

  it('rejects direct createCognition when user turn has no positive save/create intent', async () => {
    const { createCognition } = await import('../../../../src/main/features/cognition/create-service');
    await expect(createCognition(uid, {
      cid: 'conv-auto-3',
      turnId: 'turn-1',
      sourceMessageId: 'msg-question-1',
      sourceMessageFromUser: true,
      taskText: '帮我查一下 HTTP 429 是什么意思',
    }, {
      target: 'skill',
      cognition: { title: '技能', statement: '说明', value: '价值', scope: 'general' },
      reason: 'hallucinated write',
    })).rejects.toMatchObject({ code: 'not_authorized' });
  });

  it('blocks propose_skill_tree_update when sourceMessageFromUser is false and preserves false across client -> runner', async () => {
    const { createCognitionSkillProposalTools } = await import('../../../../src/main/model/core-agent/cognition-skill-proposal-tools');
    const sourceDir = path.join(root, 'demo-skill-src');
    fs.mkdirSync(sourceDir, { recursive: true });
    const [tool] = createCognitionSkillProposalTools({ userId: uid, sourceMessageFromUser: false, workspaceDir: root });
    const res = await tool.execute({ skillId: 'demo-skill', sourceDir, rationale: 'auto task' }, {} as never);
    expect(res.isError).toBe(true);
    expect(String(res.content)).toContain('direct user turn');

    const clientSrc = fs.readFileSync(path.resolve(__dirname, '../../../../src/main/model/core-agent/client.ts'), 'utf8');
    expect(clientSrc).toContain('...(sourceMessageFromUser ? { sourceMessageFromUser: true } : {}),');
    const runnerSrc = fs.readFileSync(path.resolve(__dirname, '../../../../src/main/model/core-agent/runner.ts'), 'utf8');
    expect(runnerSrc).toContain('sourceMessageFromUser:params.sourceMessageFromUser');
  });

  it('excludes auto-task and deleted messages from cognition scan conversation snapshot', async () => {
    const { appendJsonl } = await import('../../../../src/main/storage');
    const { createConversation } = await import('../../../../src/main/features/chats');
    const { conversationMessageFile } = await import('../../../../src/main/util/project-layout');
    const { readCognitionConversationSnapshot } = await import('../../../../src/main/features/cognition/scan/snapshot');

    await createConversation(uid, { conversationId: 'conv-scan-auto', title: '自动任务', kind: 'normal' });
    const file = conversationMessageFile(uid, 'conv-scan-auto');
    await appendJsonl(file, { id: 'm1', ts: '2026-12-08T01:00:00.000Z', from: 'user', to: ['commander'], origin_auto_task_id: 'at_1', text: '定时巡检指令' });
    await appendJsonl(file, { id: 'm2', ts: '2026-12-08T01:05:00.000Z', from: 'user', to: ['commander'], deleted_at: '2026-12-08T01:06:00.000Z', text: '已删除消息' });
    const snap = await readCognitionConversationSnapshot(uid, null);
    expect(snap.conversations.find((c) => c.id === 'conv-scan-auto')).toBeUndefined();
  });

  it('blocks owner_only and cross-project records in task-scoped ontology inventory and recordId reads', async () => {
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { createOntologyTools } = await import('../../../../src/main/model/core-agent/ontology-tools');
    const { classifyInheritedAsset } = await import('../../../../src/main/features/cognition/cognition-selection');

    await createOntologyMd(uid, { id: 'mod-a', title: '项目A', scope: 'project', scopeId: 'proj-a', access: 'task' });
    await createOntologyMd(uid, { id: 'mod-a-priv', title: '项目A私有', scope: 'project', scopeId: 'proj-a', access: 'owner_only' });
    await mutateOntologyMd(uid, 'mod-a-priv', {
      kind: 'upsertRule',
      title: '私密规则',
      body: 'secret-text',
    });
    await createOntologyMd(uid, { id: 'mod-b', title: '项目B', scope: 'project', scopeId: 'proj-b', access: 'task' });
    await mutateOntologyMd(uid, 'mod-b', {
      kind: 'upsertRule',
      title: '他项规则',
      body: 'other-project-text',
    });

    const [tool] = createOntologyTools({ userId: uid, allowOwnerInventory: false, context: { projectId: 'proj-a' } });
    const inv = JSON.parse((await tool.execute({})).content);
    expect(JSON.stringify(inv)).not.toContain('secret-text');
    expect(JSON.stringify(inv)).not.toContain('other-project-text');
    expect(inv.ontologies.map((o: { id: string; ontologyId?: string }) => o.ontologyId || o.id)).toEqual(['mod-a']);
    const privRead = await tool.execute({ recordId: 'md-rule:mod-a-priv:私密规则' });
    expect(privRead.isError).toBe(true);
    const otherRead = await tool.execute({ recordId: 'md-rule:mod-b:他项规则' });
    expect(otherRead.isError).toBe(true);

    const reasons = classifyInheritedAsset(
      { asset_id: 'a-priv', version: '1' },
      {
        schemaVersion: 2, ownerId: uid, id: 'a-priv', candidateId: 'c1', reviewDecisionId: 'd1',
        type: 'cognition', title: '私密', statement: 'secret', evidenceRefs: [], origin: 'manual',
        status: 'active', maturity: 'bud', scope: 'general', access: 'owner_only', version: '1',
        createdAt: '2026-12-08T00:00:00Z', updatedAt: '2026-12-08T00:00:00Z',
      } as any,
      { scope: 'general' },
    );
    expect(reasons).toContain('use_policy_never');
  });
});
