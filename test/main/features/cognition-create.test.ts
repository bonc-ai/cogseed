import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const interaction = vi.hoisted(() => vi.fn());
vi.mock('../../../src/main/features/chat_events/interaction-hub', async original => ({ ...await original<typeof import('../../../src/main/features/chat_events/interaction-hub')>(), requestInteraction: interaction }));
vi.mock('../../../src/main/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock('../../../src/main/features/recall/store-events', () => ({ notifyCognitionWrite: vi.fn() }));
vi.mock('../../../src/main/features/kb_indexer', () => ({ enqueue: () => {}, kbEvents: { on: () => {}, off: () => {}, emit: () => {} } }));
vi.mock('../../../src/main/features/search', () => ({ upsertContext: () => {}, dropContext: () => {}, invalidateChatDisplayCatalog: () => {} }));
const uid = 'human-create-user', cid = 'human-create-chat', mid = 'human-create-message';
const userText = '请新建“技术说明偏好”，供后续技术说明使用；先完整预览，确认后保存。';
let root: string, previous: string | undefined;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cognition-create-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT; process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules(); interaction.mockReset().mockResolvedValue({ interactionId: 'human-create-interaction', reason: 'answered', decision: 'allow' });
  vi.stubEnv('COGSEED_RECALL_BASELINE_TOP', '0'); vi.stubEnv('COGSEED_SEMANTICA_ENABLED', '0');
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous; fs.rmSync(root, { recursive: true, force: true }); });
async function setup(text = userText, options: { seedCompatibility?: boolean; spaceId?: string } = {}) {
  const bridge = await import('../../../src/main/features/cognition_bridge');
  if (options.seedCompatibility !== false) {
    await bridge.replaceCognitionSources(uid, { mode: 'unified', revision: 1, records: { 'ability-assets': {}, candidates: {} }, po: { groups: [], trash: [] }, pendingProjection: false, migratedAt: new Date().toISOString() });
  }
  const chats = await import('../../../src/main/features/chats');
  await chats.createConversation(uid, { conversationId: cid, title: '本人创建认知', kind: 'normal',
    ...(options.spaceId ? { spaceId: options.spaceId } : {}) });
  const { conversationMessageFile } = await import('../../../src/main/util/project-layout');
  const { appendJsonlAtomic } = await import('../../../src/main/storage');
  const file = conversationMessageFile(uid, cid);
  await appendJsonlAtomic(file, { id: mid, from: 'user', to: ['commander'], text, ts: new Date().toISOString() });
  const editor = await import('../../../src/main/features/cognition/create-service');
  const assets = await import('../../../src/main/features/recall/asset-service');
  const candidates = await import('../../../src/main/features/recall/candidate-service');
  const ontology = await import('../../../src/main/features/cognition/ontology/service');
  const store = await import('../../../src/main/features/recall/store');
  return { editor, assets, candidates, ontology, store, file, host: { cid, turnId: 'human-create-turn', sourceMessageId: mid, sourceMessageFromUser: true, taskText: text } };
}
describe('formation blocked issues transparency', () => {
  const ontologyText = '根据你对我的了解，创建一个关于我的个人本体。内容可以很简略，但必须保证真实。';
  const create = (recordId: string, record: Record<string, unknown>) => ({ intent: 'create' as const, recordId, record, sourceLabel: '本人指令' });
  const personalOntology = (valueType: string) => ({ target: 'ontology' as const, reason: '本人明确创建个人本体',
    explanation: { title: '个人本体', description: '收录本人已确认事实', value: '沉淀真实个人信息，不含推断', scope: 'personal' },
    ontologyChanges: { reason: '新建个人模块与已确认事实', actions: [
      create('mod-personal', { kind: 'module', name: '用户个人', description: '', scope: { kind: 'personal' } }),
      create('def-person', { kind: 'definition', moduleId: 'mod-personal', name: '人物', description: '', definitionKind: 'type', subjectTypes: [], objectTypes: [], valueType: 'entity', cardinality: 'many', cardinalityAnchor: 'subject' }),
      create('def-gitname', { kind: 'definition', moduleId: 'mod-personal', name: '拥有提交名', description: '', definitionKind: 'relation', subjectTypes: ['def-person'], objectTypes: [], valueType, cardinality: 'one', cardinalityAnchor: 'subject' }),
      create('ent-user', { kind: 'entity', moduleId: 'mod-personal', typeId: 'def-person', name: '用户本人', description: '', aliases: [], identityStatus: 'confirmed' }),
    ], refs: [] } });

  it('surfaces the concrete command error for a relation with a non-entity valueType', async () => {
    const env = await setup(ontologyText);
    const error = await env.editor.createCognition(uid, env.host, personalOntology('text')).catch(error => error);
    expect(error).toMatchObject({ code: 'formation_blocked' });
    const issues = (error.details ?? {}).issues as Array<{ path: string; message: string }>;
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.some(issue => issue.message.includes('relation must reference an entity'))).toBe(true);
    expect(interaction).not.toHaveBeenCalled();
    expect(env.ontology.readOntologyDocument(uid).revision).toBe(0);
  });

  it('surfaces zod path issues instead of a bare invalid_ontology_proposal when refs are malformed', async () => {
    const env = await setup(ontologyText);
    const malformed = personalOntology('entity');
    (malformed.ontologyChanges as { refs: unknown[] }).refs = [{ moduleId: 'mod-personal', recordId: 'no-such-record', versionPolicy: 'current' }];
    const error = await env.editor.createCognition(uid, env.host, malformed).catch(error => error);
    expect(error).toMatchObject({ code: 'formation_blocked' });
    const issues = (error.details ?? {}).issues as Array<{ path: string; message: string }>;
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.every(issue => issue.message && issue.message !== 'invalid_ontology_proposal' || issue.path.includes(':'))).toBe(true);
  });

  it('still reaches pending_confirmation for a structurally valid personal ontology', async () => {
    const env = await setup(ontologyText);
    const result = await env.editor.createCognition(uid, { ...env.host }, { ...personalOntology('entity'), mode: 'propose' });
    expect(result.status).toBe('pending_confirmation');
    expect(env.ontology.readOntologyDocument(uid).revision).toBe(0);
  });

  it('surfaces zod issue paths when the top-level schema rejects the input', async () => {
    const env = await setup(ontologyText);
    const missingReason = personalOntology('entity');
    delete (missingReason as { reason?: string }).reason;
    const error = await env.editor.createCognition(uid, env.host, missingReason).catch(error => error);
    expect(error).toMatchObject({ code: 'invalid_input' });
    const issues = (error.details ?? {}).issues as Array<{ path: string; message: string }>;
    expect(issues.some(issue => issue.path === 'reason' && /Required/i.test(issue.message))).toBe(true);
  });

  it('surfaces cross-field target issues with paths instead of a bare invalid_input', async () => {
    const env = await setup(ontologyText);
    const error = await env.editor.createCognition(uid, env.host,
      { target: 'ontology', reason: '本人明确创建个人本体' }).catch(error => error);
    expect(error).toMatchObject({ code: 'invalid_input' });
    const issues = (error.details ?? {}).issues as Array<{ path: string; message: string }>;
    expect(issues.map(issue => issue.path)).toEqual(expect.arrayContaining(['explanation', 'ontologyChanges']));
  });
});

describe('group bug report acceptance', () => {
  const text = '请记下团队成员和他们的 GitHub 账号，供后续工作量统计使用。';
  const create = (recordId: string, record: Record<string, unknown>) => ({ intent: 'create' as const, recordId, record, sourceLabel: '本人指令' });
  const memberPayload = () => ({
    target: 'ontology' as const,
    reason: '本人明确记录团队成员 GitHub 账号',
    explanation: { title: '团队成员账号', description: '记录团队成员与 GitHub 账号', value: '后续统计工作量时使用', scope: 'personal' },
    ontologyChanges: { reason: '新建个人模块、成员类型与账号事实', actions: [
      create('mod-team', { kind: 'module', name: '团队成员', description: '', scope: { kind: 'personal' } }),
      // Attribute 先于它引用的 type 出现，验证整批应用后再跑语义校验。
      create('def-github', { kind: 'definition', moduleId: 'mod-team', name: 'GitHub 账号', description: '',
        definitionKind: 'attribute', subjectTypes: ['def-member'], objectTypes: [], valueType: 'text', cardinality: 'one', cardinalityAnchor: 'subject' }),
      create('def-member', { kind: 'definition', moduleId: 'mod-team', name: '团队成员', description: '',
        definitionKind: 'type', subjectTypes: [], objectTypes: [], valueType: 'entity', cardinality: 'many', cardinalityAnchor: 'subject' }),
      create('ent-alice', { kind: 'entity', moduleId: 'mod-team', typeId: 'def-member', name: 'Alice', description: '', aliases: [], identityStatus: 'confirmed' }),
      create('fact-alice-github', { kind: 'assertion', moduleId: 'mod-team', subjectId: 'ent-alice', definitionId: 'def-github',
        object: { kind: 'literal', valueType: 'text', value: 'alice-gh' },
        validity: { from: null, until: null, precision: 'day', timezone: 'Asia/Shanghai' } }),
    ], refs: [] },
  });

  it('无 compatibility 的空库第一次 create_cognition 成功并自愈为 unified', async () => {
    const env = await setup(text, { seedCompatibility: false });
    const store = await import('../../../src/main/features/cognition_kernel/store');
    expect(store.loadCognitionStoreSync(uid).compatibility).toBeUndefined();
    const result = await env.editor.createCognition(uid, env.host, memberPayload());
    expect(result.status).toBe('applied');
    expect(result.moduleId).toBe('mod-team');
    expect(store.loadCognitionStoreSync(uid).compatibility?.mode).toBe('unified');
    expect(env.ontology.readOntologyDocument(uid).records['fact-alice-github']).toBeTruthy();
  });

  it('空间会话里 personal 模块与整批引用一次成功', async () => {
    const env = await setup(text, { spaceId: 'space-test-1' });
    const result = await env.editor.createCognition(uid, env.host, memberPayload());
    expect(result.status).toBe('applied');
    expect(result.moduleId).toBe('mod-team');
    expect(result.recordIds).toEqual(expect.arrayContaining(['mod-team', 'def-member', 'def-github', 'ent-alice', 'fact-alice-github']));
    const doc = env.ontology.readOntologyDocument(uid);
    expect(doc.records['def-github']).toBeTruthy();
    expect(doc.records['fact-alice-github']).toBeTruthy();
  });

  it('空间会话里显式 workspace 策略仍拦截受限内容进入 personal 模块', async () => {
    const env = await setup(text, { spaceId: 'space-test-1' });
    const payload = memberPayload();
    (payload.explanation as Record<string, unknown>).scopePolicy = { workspaceIds: ['space-test-1'] };
    const error = await env.editor.createCognition(uid, env.host, payload).catch(error => error);
    expect(error).toMatchObject({ code: 'formation_blocked' });
    const issues = (error.details ?? {}).issues as Array<{ path: string; message: string }>;
    expect(issues.some(issue => issue.path.includes('ontology_scope_exceeds_cognition'))).toBe(true);
    expect(env.ontology.readOntologyDocument(uid).revision).toBe(0);
  });

  it('subjectTypes 指向不存在的定义时返回字段级路径', async () => {
    const env = await setup(text);
    const payload = memberPayload();
    (payload.ontologyChanges.actions[1].record as Record<string, unknown>).subjectTypes = ['member'];
    const error = await env.editor.createCognition(uid, env.host, payload).catch(error => error);
    expect(error).toMatchObject({ code: 'formation_blocked' });
    const issues = (error.details ?? {}).issues as Array<{ path: string; message: string }>;
    expect(issues.some(issue => issue.path.includes('subjectTypes.0') && issue.message.includes('member'))).toBe(true);
  });

  it('validity 月份精度错误回显原值与期望格式', async () => {
    const env = await setup(text);
    const payload = memberPayload();
    (payload.ontologyChanges.actions[4].record as Record<string, unknown>).validity =
      { from: '2026-10-01', until: null, precision: 'month', timezone: 'Asia/Shanghai' };
    const error = await env.editor.createCognition(uid, env.host, payload).catch(error => error);
    expect(error).toMatchObject({ code: 'invalid_input' });
    const issues = (error.details ?? {}).issues as Array<{ path: string; message: string }>;
    expect(issues.some(issue => issue.path.includes('validity.from')
      && issue.message.includes('"2026-10-01"') && issue.message.includes('YYYY-MM'))).toBe(true);
  });
});
