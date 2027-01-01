import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const interaction = vi.hoisted(() => vi.fn());
vi.mock('../../../src/main/features/chat_events/interaction-hub', async original => ({ ...await original<typeof import('../../../src/main/features/chat_events/interaction-hub')>(), requestInteraction: interaction }));
vi.mock('../../../src/main/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock('../../../src/main/features/cognition/store-events', () => ({ notifyCognitionWrite: vi.fn() }));
vi.mock('../../../src/main/features/kb_indexer', () => ({ enqueue: () => {}, kbEvents: { on: () => {}, off: () => {}, emit: () => {} } }));
vi.mock('../../../src/main/features/search', () => ({ upsertContext: () => {}, dropContext: () => {}, invalidateChatDisplayCatalog: () => {} }));

const uid = 'human-create-user', cid = 'human-create-chat', mid = 'human-create-message';
let root: string, previous: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cognition-create-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT; process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules(); interaction.mockReset().mockResolvedValue({ interactionId: 'human-create-interaction', reason: 'answered', decision: 'allow' });
  vi.stubEnv('COGSEED_RECALL_BASELINE_TOP', '0'); vi.stubEnv('COGSEED_SEMANTICA_ENABLED', '0');
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous; fs.rmSync(root, { recursive: true, force: true }); });

async function setup(text = '请新建个人本体') {
  const chats = await import('../../../src/main/features/chats');
  await chats.createConversation(uid, { conversationId: cid, title: '本人创建认知', kind: 'normal' });
  const { conversationMessageFile } = await import('../../../src/main/util/project-layout');
  const { appendJsonlAtomic } = await import('../../../src/main/storage');
  await appendJsonlAtomic(conversationMessageFile(uid, cid), { id: mid, from: 'user', to: ['commander'], text, ts: new Date().toISOString() });
  const editor = await import('../../../src/main/features/cognition/create-service');
  const kernel = await import('../../../src/main/features/cognition_kernel/store');
  return { editor, kernel, host: { cid, turnId: 'human-create-turn', sourceMessageId: mid, sourceMessageFromUser: true, taskText: text } };
}

describe('createCognition retired 6-table targets & schema validation', () => {
  const ontologyText = '根据你对我的了解，创建一个关于我的个人本体。内容可以很简略，但必须保证真实。';
  const create = (recordId: string, record: Record<string, unknown>) => ({ intent: 'create' as const, recordId, record, sourceLabel: '本人指令' });
  const personalOntology = () => ({
    target: 'ontology' as const,
    reason: '本人明确创建个人本体',
    explanation: { title: '个人本体', description: '收录本人已确认事实', value: '沉淀真实个人信息，不含推断', scope: 'personal' },
    ontologyChanges: {
      reason: '新建个人模块与已确认事实',
      actions: [create('mod-personal', { kind: 'module', name: '用户个人', description: '', scope: { kind: 'personal' } })],
      refs: [],
    },
  });

  it('rejects retired target=ontology without writing store or prompting interaction', async () => {
    const env = await setup(ontologyText);
    const error = await env.editor.createCognition(uid, env.host, personalOntology()).catch(err => err);
    expect(error).toMatchObject({ code: 'retired' });
    expect(interaction).not.toHaveBeenCalled();
    expect(env.kernel.loadCognitionStoreSync(uid).ontology).toBeUndefined();
  });

  it('rejects retired target=cognition and target=joint with invalid_input', async () => {
    const env = await setup(ontologyText);
    for (const target of ['cognition', 'joint'] as const) {
      const error = await env.editor.createCognition(uid, env.host, {
        target,
        reason: '测试退役目标',
      }).catch(err => err);
      expect(error).toMatchObject({ code: 'invalid_input' });
    }
  });

  it('surfaces zod issue paths when the top-level schema rejects the input', async () => {
    const env = await setup(ontologyText);
    const missingReason = personalOntology();
    delete (missingReason as { reason?: string }).reason;
    const error = await env.editor.createCognition(uid, env.host, missingReason as never).catch(err => err);
    expect(error).toMatchObject({ code: 'invalid_input' });
    const issues = (error.details ?? {}).issues as Array<{ path: string; message: string }>;
    expect(issues.some(issue => issue.path === 'reason' && /Required/i.test(issue.message))).toBe(true);
  });

  it('formats buildDirectSkillBody with standard Markdown section headings matching ontology prose', async () => {
    const { buildDirectSkillBody } = await import('../../../src/main/features/cognition/create-service');
    const plain = buildDirectSkillBody({
      title: '对外汇报排版检查',
      statement: '按叙事、版式、像素、实机四层逐项核对。',
      value: '避免投屏现场出现文字压块与缺字。',
      contentCategory: 'method',
      suggestedScope: 'general',
      applicableWhen: ['对外汇报 PPT 交付前'],
      forbiddenWhen: ['仅需纯文字大纲时'],
    });
    expect(plain).toContain('# 对外汇报排版检查');
    expect(plain).toContain('## 何时使用\n\n- 对外汇报 PPT 交付前');
    expect(plain).toContain('## 不适用\n\n- 仅需纯文字大纲时');
    expect(plain).toContain('## 执行要点\n\n按叙事、版式、像素、实机四层逐项核对。');
    expect(plain).toContain('## 价值与目标\n\n避免投屏现场出现文字压块与缺字。');

    const alreadyStructured = buildDirectSkillBody({
      title: '结构化技能',
      statement: '## 一、准备\n- 检查源数据\n\n## 二、校验\n- 核对口径',
      value: '',
      contentCategory: 'method',
      suggestedScope: 'general',
    });
    expect(alreadyStructured).not.toContain('## 执行要点');
    expect(alreadyStructured).toContain('## 一、准备');
  });
});
