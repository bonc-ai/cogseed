import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

let tmpDir: string;
let prevWs: string | undefined;
const UID = 'u1';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-role-profile-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser(UID);
});

afterEach(async () => {
  await drainMainRuntimeForTest(UID);
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadSpaces() {
  return import('../../../src/main/features/spaces');
}
async function loadTmpl() {
  return import('../../../src/main/features/personal_ontology_template_files');
}

async function seedOntologyValue(fieldName: string, value: string) {
  const { editCognitionDocument } = await import('../../../src/main/features/cognition_kernel/store');
  const now = '2026-11-01T00:00:00.000Z';
  await editCognitionDocument(UID, (doc) => {
    doc.ontology = {
      schemaVersion: 1,
      ownerId: UID,
      revision: 1,
      records: {
        'mod-personal': {
          id: 'mod-personal',
          kind: 'module',
          version: 1,
          status: 'active',
          access: 'task',
          createdAt: now,
          updatedAt: now,
          source: { kind: 'user', label: 'test' },
          name: '个人画像',
          description: '个人画像。',
          scope: { kind: 'personal' },
        },
        'type-person': {
          id: 'type-person',
          kind: 'definition',
          moduleId: 'mod-personal',
          version: 1,
          status: 'active',
          access: 'task',
          createdAt: now,
          updatedAt: now,
          source: { kind: 'user', label: 'test' },
          name: '人物',
          description: '人物类型。',
          definitionKind: 'type',
          subjectTypes: [],
          objectTypes: [],
          valueType: 'text',
          cardinality: 'one',
          cardinalityAnchor: 'subject',
        },
        'ent-user': {
          id: 'ent-user',
          kind: 'entity',
          moduleId: 'mod-personal',
          typeId: 'type-person',
          version: 1,
          status: 'active',
          access: 'task',
          createdAt: now,
          updatedAt: now,
          source: { kind: 'user', label: 'test' },
          name: '用户本人',
          description: '用户本人。',
          aliases: ['本人'],
          identityStatus: 'confirmed',
        },
        'def-role-profile-field': {
          id: 'def-role-profile-field',
          kind: 'definition',
          moduleId: 'mod-personal',
          version: 1,
          status: 'active',
          access: 'task',
          createdAt: now,
          updatedAt: now,
          source: { kind: 'user', label: 'test' },
          name: fieldName,
          description: '角色画像字段。',
          definitionKind: 'attribute',
          subjectTypes: ['type-person'],
          objectTypes: [],
          valueType: 'text',
          cardinality: 'many',
          cardinalityAnchor: 'subject',
        },
        'assert-role-profile-field': {
          id: 'assert-role-profile-field',
          kind: 'assertion',
          moduleId: 'mod-personal',
          subjectId: 'ent-user',
          definitionId: 'def-role-profile-field',
          version: 1,
          status: 'active',
          access: 'task',
          createdAt: now,
          updatedAt: now,
          source: { kind: 'user', label: 'test' },
          object: { kind: 'literal', valueType: 'text', value },
          validity: { from: null, until: null, precision: 'day', timezone: 'Asia/Shanghai' },
          certainty: 'confirmed',
        },
      },
      history: [],
      receipts: {},
    };
  });
}

describe('spaces › formatRoleProfileForSystemPrompt（空间内角色画像自动注入）', () => {
  /** 建学生空间 + 模板文件安装 + 填两个字段值。 */
  async function makeStudentSpace() {
    const spaces = await loadSpaces();
    const tmpl = await loadTmpl();
    const created = await spaces.createSpace(UID, { name: '学生', template_id: 'student' });
    if (!created.ok) throw new Error('create space failed');
    await tmpl.installTemplateFile(UID, 'student');
    const row = tmpl.readGroups(UID).find((g) => g.template_id === 'student')!;
    await tmpl.appendFieldValueToRef(UID, tmpl.buildContentRef(row.group_id, '学习背景'), '教育阶段', '硕士', '手动');
    await tmpl.appendFieldValueToRef(UID, tmpl.buildContentRef(row.group_id, '学期与课程'), '课程清单', '机器学习', '智能', 'p_abc');
    return { spaces, sid: created.space.space_id };
  }

  it('套模板空间 + 模板文件有值 → 角色画像块（分节 · 字段: 值），来源标记剥离', async () => {
    const { spaces, sid } = await makeStudentSpace();
    const block = await spaces.formatRoleProfileForSystemPrompt(UID, sid);
    expect(block).toContain('角色画像');
    expect(block).toContain('学生');
    expect(block).toContain('学习背景 · 教育阶段: 硕士');
    expect(block).toContain('学期与课程 · 课程清单: 机器学习');
    expect(block).not.toContain('@proj:p_abc'); // 来源项目标记不注入上下文
  });

  it('无模板空间 → 空串（不注入）', async () => {
    const spaces = await loadSpaces();
    const created = await spaces.createSpace(UID, { name: '无模板' });
    if (!created.ok) throw new Error('create failed');
    expect(await spaces.formatRoleProfileForSystemPrompt(UID, created.space.space_id)).toBe('');
  });

  it('无 spaceId → 空串', async () => {
    const spaces = await loadSpaces();
    expect(await spaces.formatRoleProfileForSystemPrompt(UID, null)).toBe('');
    expect(await spaces.formatRoleProfileForSystemPrompt(UID, '')).toBe('');
    expect(await spaces.formatRoleProfileForSystemPrompt(UID, undefined)).toBe('');
  });

  it('套模板空间但模板文件未安装 → 空串（降级不炸）', async () => {
    const spaces = await loadSpaces();
    const created = await spaces.createSpace(UID, { name: '学生', template_id: 'student' });
    if (!created.ok) throw new Error('create failed');
    expect(await spaces.formatRoleProfileForSystemPrompt(UID, created.space.space_id)).toBe('');
  });

  it('模板文件只有空坑（无值）→ 空串（不注入空画像）', async () => {
    const spaces = await loadSpaces();
    const tmpl = await loadTmpl();
    const created = await spaces.createSpace(UID, { name: '学生', template_id: 'student' });
    if (!created.ok) throw new Error('create failed');
    await tmpl.installTemplateFile(UID, 'student'); // 只有空坑
    expect(await spaces.formatRoleProfileForSystemPrompt(UID, created.space.space_id)).toBe('');
  });

  it('模板空字段从本体 personal assertion 补值', async () => {
    const spaces = await loadSpaces();
    const tmpl = await loadTmpl();
    const created = await spaces.createSpace(UID, { name: '学生', template_id: 'student' });
    if (!created.ok) throw new Error('create failed');
    await tmpl.installTemplateFile(UID, 'student');
    await seedOntologyValue('教育阶段', '博士');
    const block = await spaces.formatRoleProfileForSystemPrompt(UID, created.space.space_id);
    expect(block).toContain('学习背景 · 教育阶段: 博士');
  });

  it('模板已有值优先，本体只补空字段', async () => {
    const { spaces, sid } = await makeStudentSpace();
    await seedOntologyValue('教育阶段', '博士');
    const block = await spaces.formatRoleProfileForSystemPrompt(UID, sid);
    expect(block).toContain('学习背景 · 教育阶段: 硕士');
    expect(block).not.toContain('教育阶段: 博士');
  });

  it('空间不存在 → 空串（降级）', async () => {
    const spaces = await loadSpaces();
    expect(await spaces.formatRoleProfileForSystemPrompt(UID, 'space_nope')).toBe('');
  });
});
