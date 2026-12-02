import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const uid = 'edit-natural-owner';
let root: string;
let previousRoot: string | undefined;

beforeEach(() => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-edit-natural-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

async function setupMeetingRules() {
  const bridge = await import('../../../../src/main/features/cognition_bridge');
  await bridge.replaceCognitionSources(uid, {
    mode: 'unified',
    revision: 1,
    records: { 'ability-assets': {}, candidates: {} },
    po: { groups: [], trash: [] },
    pendingProjection: false,
    migratedAt: '2026-11-30T00:00:00Z',
  });
  const ontology = await import('../../../../src/main/features/cognition/ontology/service');
  await ontology.commitOntologyCommand(uid, {
    commandId: 'seed-meeting-rules',
    expectedRevision: 0,
    actions: [
      {
        intent: 'create',
        recordId: 'mod-mgmt-meeting-materials',
        sourceLabel: 'fixture',
        record: {
          kind: 'module',
          name: '管理层会议材料规范',
          description: '给领导看的会议纪要与汇报材料写法',
          scope: { kind: 'personal' },
          scopeNote: '适用于面向管理层的会议材料整理',
          access: 'task',
        },
      },
      {
        intent: 'create',
        recordId: 'r-mgmt-meeting-lead-conclusion-first',
        sourceLabel: 'fixture',
        record: {
          kind: 'rule',
          moduleId: 'mod-mgmt-meeting-materials',
          name: '会议材料开头先写一句话结论',
          requirement: '整理给领导看的会议材料时，最开头先用不超过 3 行写「一句话结论」，不要一上来就铺流水账。',
          strength: 'required',
          condition: null,
          effect: { kind: 'note' },
          exception: '',
          access: 'task',
        },
      },
      {
        intent: 'create',
        recordId: 'r-mgmt-meeting-no-jargon',
        sourceLabel: 'fixture',
        record: {
          kind: 'rule',
          moduleId: 'mod-mgmt-meeting-materials',
          name: '面向管理层不出现英文缩写和代码术语',
          requirement: '面向管理层的会议材料全文禁止出现英文缩写和代码术语。',
          strength: 'required',
          condition: null,
          effect: { kind: 'note' },
          exception: '',
          access: 'task',
        },
      },
    ],
  });
  return { ontology };
}

function host(text: string, msgId = 'msg-edit-1') {
  return {
    cid: 'cid-edit-natural',
    turnId: 'turn-edit-natural',
    sourceMessageId: msgId,
    sourceMessageFromUser: true,
    taskText: text,
  };
}

describe('editCognition natural-language target matching (2026-11-30 repro)', () => {
  it('authorizes a uniquely matched rule when the user describes the edit naturally', async () => {
    const { ontology } = await setupMeetingRules();
    const { editCognition } = await import('../../../../src/main/features/cognition/edit-service');
    const rev = ontology.readOntologyDocument(uid).revision;

    const res = await editCognition(
      uid,
      host('以后会议规范微调一下：第 1 条的「一句话结论」后面，再强制加一行【高危预警】，专门标出临期风险或数据矛盾；其他三条不变，更新到规则里。'),
      {
        target: { ontologyRecordId: 'r-mgmt-meeting-lead-conclusion-first' },
        expectedVersion: '1',
        expectedOntologyRevision: rev,
        reason: '用户要求在一句话结论后增加高危预警行',
        fields: {
          requirement: '整理给领导看的会议材料时，最开头先用不超过 3 行写「一句话结论」，后面紧跟一行【高危预警】标出临期风险或数据矛盾。',
        },
      },
    );

    expect(res.status).toBe('applied');
    const updated = ontology.readOntologyDocument(uid).records['r-mgmt-meeting-lead-conclusion-first'];
    expect(updated.version).toBe(2);
    expect((updated as any).requirement).toContain('【高危预警】');
  });

  it('rejects edits when there is no edit intent or the target is unrelated', async () => {
    const { ontology } = await setupMeetingRules();
    const { editCognition } = await import('../../../../src/main/features/cognition/edit-service');
    const rev = ontology.readOntologyDocument(uid).revision;

    await expect(
      editCognition(uid, host('帮我看一下会议材料里的一句话结论'), {
        target: { ontologyRecordId: 'r-mgmt-meeting-lead-conclusion-first' },
        expectedOntologyRevision: rev,
        reason: '无修改意图',
        fields: { exception: 'x' },
      }),
    ).rejects.toThrow(/点名|not_authorized/);

    await expect(
      editCognition(uid, host('以后会议规范微调一下：第 1 条的「一句话结论」后面加高危预警，更新到规则里'), {
        target: { ontologyRecordId: 'r-mgmt-meeting-no-jargon' },
        expectedOntologyRevision: rev,
        reason: '尝试改错目标',
        fields: { exception: 'x' },
      }),
    ).rejects.toThrow(/点名|not_authorized/);
  });

  it('rejects ambiguous natural-language edits when two active rules tie', async () => {
    const { ontology } = await setupMeetingRules();
    const { editCognition } = await import('../../../../src/main/features/cognition/edit-service');
    const rev = ontology.readOntologyDocument(uid).revision;
    await ontology.commitOntologyCommand(uid, {
      commandId: 'seed-tie',
      expectedRevision: rev,
      actions: [
        {
          intent: 'create',
          recordId: 'r-tie-a',
          sourceLabel: 'fixture',
          record: {
            kind: 'rule',
            moduleId: 'mod-mgmt-meeting-materials',
            name: '报销单排版格式甲',
            requirement: '报销单按甲格式输出。',
            strength: 'required',
            condition: null,
            effect: { kind: 'note' },
            exception: '',
            access: 'task',
          },
        },
        {
          intent: 'create',
          recordId: 'r-tie-b',
          sourceLabel: 'fixture',
          record: {
            kind: 'rule',
            moduleId: 'mod-mgmt-meeting-materials',
            name: '报销单排版格式乙',
            requirement: '报销单按乙格式输出。',
            strength: 'required',
            condition: null,
            effect: { kind: 'note' },
            exception: '',
            access: 'task',
          },
        },
      ],
    });

    const rev2 = ontology.readOntologyDocument(uid).revision;
    await expect(
      editCognition(uid, host('把报销单排版格式改一下，更新到规则里'), {
        target: { ontologyRecordId: 'r-tie-a' },
        expectedOntologyRevision: rev2,
        reason: '模糊目标',
        fields: { exception: 'x' },
      }),
    ).rejects.toThrow(/相近|指定|ambiguous/);
  });
});
