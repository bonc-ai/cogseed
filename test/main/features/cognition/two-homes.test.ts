import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../../../src/main/features/cognition/candidate-submission', () => ({
  submitCognitionCandidate: vi.fn(async (_userId: string, input: Record<string, unknown>) => ({
    id: 'cand-two-homes', status: 'pending_review', ...input,
  })),
}));

let root: string;
let previous: string | undefined;
const uid = 'two-homes-read-user';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-two-homes-read-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});
afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function seed(): Promise<void> {
  const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
  await createOntologyMd(uid, {
    id: 'personal',
    title: '个人本体',
    scope: 'personal',
    access: 'task',
    markdown: `---\nid: personal\ntitle: 个人本体\nscope: personal\naccess: task\nstatus: active\nversion: 1\n---\n\n## 概念与边界\n\n## 实体与关系\n\n## 规则\n\n## 待核对与冲突\n\n## 来源登记\n`,
  });
  await mutateOntologyMd(uid, 'personal', { kind: 'upsertRule', title: '解释偏好', body: '从最底层概念讲起。' });
  await mutateOntologyMd(uid, 'personal', { kind: 'upsertRule', title: '报价规则', body: '对外报价不承诺交期。' });
  await mutateOntologyMd(uid, 'personal', { kind: 'upsertEntity', name: '示例项目', entityType: '项目', summary: '周报项目' });
  const now = '2026-11-10T00:00:00Z';
  const store = {
    schemaVersion: 1,
    objects: {},
    homes: [
      { home: 'ontology', label: '本体', definition: '陈述性知识', examples: [], pool: 'ontology', store: { kind: 'assertion' }, stores: [{ kind: 'assertion' }, { kind: 'rule' }], builtin: true },
      { home: 'skill', label: 'SKILL', definition: '程序性知识', examples: [], pool: 'recall', builtin: true },
    ],
    appliedDeltas: {},
    appliedOrder: [],
    updatedAt: now,
    ontology: {
      schemaVersion: 1, ownerId: uid, revision: 3,
      records: {
        'mod-skills': { id: 'mod-skills', kind: 'module', version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: '技能', description: '技能模块', scope: { kind: 'personal' } },
        'ref-skill-rmb': { id: 'ref-skill-rmb', kind: 'reference', moduleId: 'mod-skills', targetModuleId: 'mod-skills', targetRecordId: 'rmb-uppercase', version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, versionPolicy: 'current' },
        'ref-skill-missing': { id: 'ref-skill-missing', kind: 'reference', moduleId: 'mod-skills', targetModuleId: 'mod-skills', targetRecordId: 'missing-skill', version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, versionPolicy: 'current' },
      },
      history: [], receipts: {},
    },
  };
  const dir = path.join(root, uid, 'cloud', 'cognition');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cognition-store.json'), JSON.stringify(store, null, 2));
  const skillDir = path.join(root, uid, 'cloud', 'skills', 'rmb-uppercase');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: "人民币大写"\ndescription: "把金额转成中文大写。"\n---\n\n正文。\n');
  fs.writeFileSync(path.join(skillDir, '_meta.json'), JSON.stringify({ cognition_owned: true, cognition_source: 'manual' }));
  const utilityDir = path.join(root, uid, 'cloud', 'skills', 'utility-skill');
  fs.mkdirSync(utilityDir, { recursive: true });
  fs.writeFileSync(path.join(utilityDir, 'SKILL.md'), '---\nname: "utility-skill"\ndescription: "工具技能，不在认知资产。"\n---\n\n正文。\n');
}

describe('cognition/two-homes — 两家读 + 候选写', () => {
  it('读两家：ONTOLOGY.md 记录与 SKILL 包；引用悬空如实报告', async () => {
    await seed();
    const { readTwoHomes } = await import('../../../../src/main/features/cognition/two-homes');
    const result = await readTwoHomes(uid);
    expect(result.counts.ontology).toBe(3); // 2 rules + 1 entity from ONTOLOGY.md
    expect(result.counts.skill).toBe(1); // 只有已纳入认知的自建技能
    expect(result.items.find((item) => item.id === 'rmb-uppercase')).toMatchObject({
      home: 'skill',
      title: '人民币大写',
      version: '',
      status: 'active',
      source: 'manual',
      reference: { id: 'ref-skill-rmb', versionPolicy: 'current' },
    });
    expect(result.items.some((item) => item.id === 'utility-skill')).toBe(false);
    expect(result.items.find((item) => item.title === '报价规则')).toMatchObject({ home: 'ontology', kind: 'rule' });
    expect(result.issues).toEqual(['skill reference points to missing package: missing-skill']);
  });

  it('skill 条目带纳入日期、版本摘要与任务使用汇总', async () => {
    await seed();
    const { captureSkillTree } = await import('../../../../src/main/features/skills/snapshot-service');
    const { appendFullSkillVersion } = await import('../../../../src/main/features/skills/version-store');
    const { recordRecallUsage } = await import('../../../../src/main/features/recall/usage-service');
    const skillDir = path.join(root, uid, 'cloud', 'skills', 'rmb-uppercase');
    const tree = await captureSkillTree(skillDir);
    await appendFullSkillVersion(uid, 'rmb-uppercase', {
      operation: 'migration', files: tree.files, source: { kind: 'migration' },
      security: { outcome: 'unknown', findingCount: 0 },
    });
    await recordRecallUsage(uid, {
      assetId: 'skill-rmb-uppercase', assetVersion: '1', taskRunId: 'task-1',
      boundary: 'real', outcome: 'succeeded',
    });
    const { readTwoHomes } = await import('../../../../src/main/features/cognition/two-homes');
    const item = (await readTwoHomes(uid, { home: 'skill' })).items.find((row) => row.id === 'rmb-uppercase');
    expect(item).toMatchObject({
      includedAt: '2026-11-10T00:00:00Z',
      usage: { tasks: 1, succeededTasks: 1, lastVersion: '1' },
      versionSummary: {
        count: 1, current: '1',
        versions: [{ version: '1', operation: 'migration', canRollback: true }],
      },
    });
  });

  it('停用的技能仍按已登记呈现：暂停指针进两家读、不进知识注入；归档指针不算已登记', async () => {
    await seed();
    const now = '2026-11-10T00:00:00Z';
    const storeFile = path.join(root, uid, 'cloud', 'cognition', 'cognition-store.json');
    const store = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    store.ontology.records['ref-skill-paused'] = { id: 'ref-skill-paused', kind: 'reference', moduleId: 'mod-skills', targetModuleId: 'mod-skills', targetRecordId: 'paused-skill', version: 2, status: 'paused', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, versionPolicy: 'pinned', targetVersion: 3 };
    store.ontology.records['ref-skill-archived'] = { id: 'ref-skill-archived', kind: 'reference', moduleId: 'mod-skills', targetModuleId: 'mod-skills', targetRecordId: 'archived-skill', version: 2, status: 'archived', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, versionPolicy: 'current' };
    fs.writeFileSync(storeFile, JSON.stringify(store, null, 2));
    for (const skillId of ['paused-skill', 'archived-skill']) {
      const dir = path.join(root, uid, 'cloud', 'skills', skillId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: "${skillId}"\ndescription: "自建技能。"\n---\n\n正文。\n`);
      fs.writeFileSync(path.join(dir, '_meta.json'), JSON.stringify({ cognition_owned: true, cognition_source: 'formed' }));
    }
    const { setSkillEnabled } = await import('../../../../src/main/features/component_enabled');
    setSkillEnabled(uid, 'paused-skill', false);
    const { readTwoHomes } = await import('../../../../src/main/features/cognition/two-homes');
    const { readSkillReferences, readRegisteredSkillReferences } = await import('../../../../src/main/features/cognition/skill-home');

    const result = await readTwoHomes(uid);
    expect(result.items.find((item) => item.id === 'paused-skill')).toMatchObject({
      home: 'skill',
      status: 'paused',
      reference: { id: 'ref-skill-paused', versionPolicy: 'pinned', targetVersion: 3 },
    });
    // 归档指针不参与呈现：包仍在却无有效指针，如实报缺失。
    expect(result.items.find((item) => item.id === 'archived-skill')?.reference).toBeUndefined();
    expect(result.issues).toEqual([
      'skill reference missing for cognition skill: archived-skill',
      'skill reference points to missing package: missing-skill',
    ]);
    expect(readSkillReferences(uid).map((row) => row.skillId).sort()).toEqual(['missing-skill', 'rmb-uppercase']);
    expect(readRegisteredSkillReferences(uid).map((row) => row.skillId).sort()).toEqual(['missing-skill', 'paused-skill', 'rmb-uppercase']);
  });

  it('按家/kind/查询过滤', async () => {
    await seed();
    const { readTwoHomes } = await import('../../../../src/main/features/cognition/two-homes');
    const ontology = await readTwoHomes(uid, { home: 'ontology' });
    expect(ontology.items.every((item) => item.home === 'ontology')).toBe(true);
    expect(ontology.counts.skill).toBe(0);
    const rules = await readTwoHomes(uid, { kinds: ['rule'] });
    expect(rules.items.map((item) => item.title).sort()).toEqual(['报价规则', '解释偏好']);
    const queried = await readTwoHomes(uid, { query: '大写' });
    expect(queried.items.map((item) => item.id)).toEqual(['rmb-uppercase']);
  });

  it('候选写按家校验类型并委托统一候选入口', async () => {
    await seed();
    const { submitTwoHomesCandidate } = await import('../../../../src/main/features/cognition/two-homes');
    const submission = await import('../../../../src/main/features/cognition/candidate-submission');
    const result = await submitTwoHomesCandidate(uid, {
      home: 'skill',
      candidate: { suggestedType: 'template', summary: '周报模板', judgment: '按三段写', suggestedScope: 'general', suggestedAction: 'create', risk: 'low' } as never,
    });
    expect(result).toMatchObject({ home: 'skill', pool: 'recall', status: 'pending_review' });
    expect(submission.submitCognitionCandidate).toHaveBeenCalledOnce();

    await expect(submitTwoHomesCandidate(uid, {
      home: 'skill',
      candidate: { suggestedType: 'rule' } as never,
    })).rejects.toThrow('template/skill_method');
    await expect(submitTwoHomesCandidate(uid, {
      home: 'ontology',
      candidate: { suggestedType: 'template' } as never,
    })).rejects.toThrow('template/skill_method');
  });

  it('readTwoHomes reads ONTOLOGY.md rules, entities, and concepts when ONTOLOGY.md is active', async () => {
    await seed();
    const { mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: 'Markdown原生规则',
      body: '统一通过 ONTOLOGY.md 维护规则。',
    });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertEntity',
      name: '核心架构师',
      entityType: '人物',
      summary: '负责本体重构',
    });

    const { readTwoHomes } = await import('../../../../src/main/features/cognition/two-homes');
    const result = await readTwoHomes(uid);
    expect(result.items.some((item) => item.id.startsWith('md-rule:personal:') && item.title === 'Markdown原生规则' && item.home === 'ontology')).toBe(true);
    expect(result.items.some((item) => item.id.startsWith('md-entity:personal:') && item.title === '核心架构师' && item.home === 'ontology')).toBe(true);
    expect(result.counts.skill).toBe(1);
  });
});
