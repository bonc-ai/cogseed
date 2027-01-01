import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

// Exercise real indexing cleanup without loading an unrelated embedding model.
vi.mock('../../../../src/main/features/kb_embed', () => ({
  embedTexts: async (texts: string[]) => texts.map(() => Array(512).fill(0.1)),
  closeEmbedder: vi.fn(),
}));

let tmpDir: string;
let previousWorkspaceRoot: string | undefined;

beforeEach(() => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-ontology-rules-'));
  previousWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
});

afterEach(async () => {
  try {
    await drainMainRuntimeForTest('rule-user');
  } finally {
    if (previousWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
    else process.env.COGSEED_WORKSPACE_ROOT = previousWorkspaceRoot;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

describe('Ontology R-Box (relation rules)', () => {
  it('extracts A → B relation-shaped field values as durable business rules', async () => {
    const groups = await import('../../../../src/main/features/personal_ontology_groups');
    const rules = await import('../../../../src/main/features/cognition/ontology-rules');

    const group = await groups.createGroup('rule-user', '技术栈');
    await groups.appendFieldValue('rule-user', group.group!.group_id, '工具', 'React → 前端框架', '手动');
    await groups.appendFieldValue('rule-user', group.group!.group_id, '工具', 'Python → 后端语言', '手动');
    // Non-relation-shaped value in the same field stays an A-Box fact.
    await groups.appendFieldValue('rule-user', group.group!.group_id, '工具', '每天写代码', '手动');

    const loaded = await rules.loadOntologyRules('rule-user');
    expect(loaded.rules).toHaveLength(2);
    expect(loaded.rules[0]).toMatchObject({
      groupId: group.group!.group_id,
      groupTitle: '技术栈',
      field: '工具',
      subject: 'React',
      object: '前端框架',
    });
    expect(loaded.rules[0].id).toMatch(/^ontr-[a-z0-9]+$/);
    expect(loaded.rules.map((rule) => rule.subject).sort()).toEqual(['Python', 'React']);
  });

  it('parses only relation-shaped values; non-relation values are ignored', () => {
    const rules = require('../../../../src/main/features/cognition/ontology-rules');
    expect(rules.parseRelationValue('React → 前端框架')).toEqual({
      subject: 'React', relation: 'relates_to', object: '前端框架',
    });
    expect(rules.parseRelationValue('React -> Vue')).toEqual({
      subject: 'React', relation: 'relates_to', object: 'Vue',
    });
    expect(rules.parseRelationValue('plain value without arrow')).toBeNull();
    expect(rules.parseRelationValue('')).toBeNull();
  });

  it('returns no rules for a fresh user or values without relation shape', async () => {
    const groups = await import('../../../../src/main/features/personal_ontology_groups');
    const rules = await import('../../../../src/main/features/cognition/ontology-rules');

    expect((await rules.loadOntologyRules('rule-user')).rules).toEqual([]);

    const group = await groups.createGroup('rule-user', '普通组');
    await groups.appendFieldValue('rule-user', group.group!.group_id, '工作节奏', '上午专注', '手动');
    expect((await rules.loadOntologyRules('rule-user')).rules).toEqual([]);
  });

  it('filters project-scoped relation rules by project id, independent from workspace', async () => {
    const groups = await import('../../../../src/main/features/personal_ontology_groups');
    const rules = await import('../../../../src/main/features/cognition/ontology-rules');
    const group = await groups.createGroup('rule-user', '项目规则');
    await groups.appendFieldValue('rule-user', group.group!.group_id, '映射', '当前项目 → 当前流程', '手动', 'project-alpha');
    await groups.appendFieldValue('rule-user', group.group!.group_id, '映射', '其他项目 → 其他流程', '手动', 'project-beta');
    await groups.appendFieldValue('rule-user', group.group!.group_id, '映射', '全局规则 → 通用流程', '手动');

    const loaded = await rules.loadOntologyRules('rule-user', { projectId: 'project-alpha', workspaceId: 'workspace-a' });
    expect(loaded.rules.map((rule) => rule.subject)).toEqual(['当前项目', '全局规则']);

    const workspaceOnly = await rules.loadOntologyRules('rule-user', { workspaceId: 'workspace-a' });
    expect(workspaceOnly.rules.map((rule) => rule.subject)).toEqual(['全局规则']);
  });
});
