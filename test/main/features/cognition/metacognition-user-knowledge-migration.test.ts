import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let root: string;
let previous: string | undefined;
const uid = 'user-metacognition-migration';

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-metacognition-migration-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const { activateUser } = await import('../../../../src/main/features/users');
  activateUser(uid);
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function writeStrategies(text: string): Promise<string> {
  const { userCloudRoot } = await import('../../../../src/main/paths');
  const file = path.join(userCloudRoot(uid), 'agents', '_default', 'meta', 'LEARNING_STRATEGIES.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

async function seedOntologyRules(): Promise<void> {
  const { editCognitionDocument } = await import('../../../../src/main/features/cognition_kernel/store');
  const now = '2026-11-01T00:00:00.000Z';
  await editCognitionDocument(uid, (doc) => {
    doc.ontology ??= { schemaVersion: 1, ownerId: uid, revision: 0, records: {}, history: [], receipts: {} };
    const records = doc.ontology.records;
    if (!records['mod-personal']) {
      records['mod-personal'] = {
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
      };
    }
    for (const [id, name] of [
      ['rule-cognition-ppt-visual-design', '公开演示PPT须有高设计感'],
      ['rule-cognition-bottom-up-explanation', '解释问题须从最底层概念讲起'],
      ['rule-user-ontology-cognition-dev', '本体与认知资产讨论中视用户为该模块开发者'],
    ] as const) {
      if (records[id]) continue;
      records[id] = {
        id,
        kind: 'rule',
        moduleId: 'mod-personal',
        version: 1,
        status: 'active',
        access: 'task',
        createdAt: now,
        updatedAt: now,
        source: { kind: 'user', label: 'test' },
        name,
        requirement: name,
        strength: 'default',
        condition: null,
        effect: { kind: 'note' },
        exception: '',
      };
    }
    doc.ontology.revision = Number(doc.ontology.revision ?? 0) + 1;
  });
}

describe('元认知重复用户知识清理', () => {
  it('只删三条有本体对应物的重复项，保留自我模型/学习策略', async () => {
    const file = await writeStrategies([
      '# 学习与工作策略',
      '',
      '## 用户偏好',
      '- **核心讲解偏好**：WHEN 给用户解释任何问题/概念，ALWAYS 先给一句话结论。',
      '- WHEN 生成 PPT，ALWAYS 默认完整视觉系统，NEVER 交付白底纯文字版。',
      '- 保留的学习策略：先查日志再下结论。',
      '',
      '## 开发者反馈场景',
      '- 用户是 CogSeed 开发者（Zian-Anson），负责本体认知资产 + KSTAR 模块。WHEN 谈体系架构，THEN 区分存储层与接口层。',
      '',
    ].join('\n'));
    await seedOntologyRules();
    const migration = await import('../../../../src/main/features/cognition/metacognition-user-knowledge-migration');
    const { userMetacognitionMigrationMarkerFile } = await import('../../../../src/main/paths');

    const before = fs.readFileSync(file, 'utf8');
    const dryRun = await migration.migrateMetacognitionUserKnowledge(uid, { dryRun: true });
    expect(dryRun.errors).toEqual([]);
    expect(dryRun.removed.map((row) => row.ruleId).sort()).toEqual([
      'bottom-up-preference', 'developer-role-two-homes', 'ppt-preference',
    ]);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.existsSync(userMetacognitionMigrationMarkerFile(uid))).toBe(false);

    const applied = await migration.migrateMetacognitionUserKnowledge(uid, { dryRun: false });
    expect(applied.errors).toEqual([]);
    expect(applied.removed).toHaveLength(3);
    expect(applied.backupDir).toBeTruthy();
    expect(fs.existsSync(path.join(applied.backupDir!, '_default', 'LEARNING_STRATEGIES.md'))).toBe(true);
    expect(fs.existsSync(userMetacognitionMigrationMarkerFile(uid))).toBe(true);
    const after = fs.readFileSync(file, 'utf8');
    expect(after).not.toContain('核心讲解偏好');
    expect(after).not.toContain('WHEN 生成 PPT');
    expect(after).not.toContain('用户是 CogSeed 开发者');
    expect(after).toContain('保留的学习策略：先查日志再下结论。');
    expect(migration.verifyMetacognitionUserKnowledgeMigration(uid)).toMatchObject({ ok: true, checked: 1, errors: [] });

    const repeated = await migration.migrateMetacognitionUserKnowledge(uid, { dryRun: false });
    expect(repeated).toMatchObject({ alreadyMigrated: true, removed: [] });
  });

  it('本体缺少对应规则时拒绝删除', async () => {
    const file = await writeStrategies('- **核心讲解偏好**：WHEN 给用户解释任何问题/概念。\n');
    const before = fs.readFileSync(file, 'utf8');
    const migration = await import('../../../../src/main/features/cognition/metacognition-user-knowledge-migration');
    const report = await migration.migrateMetacognitionUserKnowledge(uid, { dryRun: false });
    expect(report.errors.length).toBeGreaterThan(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });
});
