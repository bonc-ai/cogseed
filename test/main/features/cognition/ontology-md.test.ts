import * as fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ONTOLOGY_MD_SOFT_MAX_CHARS,
  ONTOLOGY_MD_SOFT_MAX_RULES,
  assessOntologyMdVolume,
  buildOntologyMdGraph,
  createOntologyMd,
  ensureOntologyMdMigrated,
  listOntologiesMd,
  mutateOntologyMd,
  parseOntologyMd,
  readOntologyMd,
  readOntologyMdVersion,
  resetOntologyMdMigrationCache,
  rollbackOntologyMd,
  saveOntologyMd,
  searchOntologiesMd,
  selectStandingOntologyMd,
  summarizeOntologyMd,
  setOntologyMdStatus,
  upsertRuleInMarkdown,
} from '../../../../src/main/features/cognition/ontology-md';
import { editCognitionDocument } from '../../../../src/main/features/cognition_kernel/store';
import { selectStandingOntologyRecords } from '../../../../src/main/features/cognition/ontology-md/standing';
import { upsertSkillReference } from '../../../../src/main/features/cognition/skill-home';
import { userCognitionDir, userOntologyDir, userOntologyMdMigrationMarkerFile } from '../../../../src/main/paths';

const SAMPLE_MD = `---
id: personal
title: 个人本体
description: 以本人为中心的个人世界模型。
scope: personal
access: task
status: active
version: 1
created_at: 2026-12-10T01:00:00Z
updated_at: 2026-12-10T01:00:00Z
links:
  - target: skill:weekly-report
    relation: 使用技能
---

## 概念与边界

| 概念 | 说明 | 边界提醒 |
|---|---|---|
| 人 | 具体的个人身份 | 角色与职责会变化，但身份不变 |
| 项目 | 具体工程或研究方向 | 负责子模块不等于负责全公司 |

## 实体与关系

### [[示例成员]] \`人\`
负责核心模块开发。
- **负责领域** → [[核心引擎]] · 状态：当前 [S1]
- **关联技能** → [[skill:code-review]] [S2]
- **工作语言** · 中文优先 · 状态：当前 [S1]

## 规则

### 解释问题从底层讲起
向用户解释复杂概念时，从第一性原理逐层推导。 [S1]
> 例外：用户明确只要简短结论

### 评审前先检查依赖
> 适用：修改核心引擎或接口契约时
修改 [[核心引擎]] 时先列出受影响的下游调用方。 [S2]

## 待核对与冲突
- [ ] 确认下季度目标优先级 [S1]

## 来源登记
- **[S1]** 对话确认 · 协作偏好（2026-12-01）
- **[S2]** 审批入账 · 工程规范（2026-12-08）
`;

describe('ontology-md: Markdown-first 本体内核', () => {
  let uid = '';
  let seq = 0;

  beforeEach(() => {
    uid = `test-ont-md-${process.pid}-${++seq}`;
    resetOntologyMdMigrationCache(uid);
  });

  afterEach(() => {
    resetOntologyMdMigrationCache(uid);
    fs.rmSync(userOntologyDir(uid), { recursive: true, force: true });
    fs.rmSync(userCognitionDir(uid), { recursive: true, force: true });
    fs.rmSync(userOntologyMdMigrationMarkerFile(uid), { force: true });
  });

  it.each([
    ['metadata', '---\nlinks:\n  - target: ontology:other\n    relation: 引用\n---\n# 本体', true],
    ['entity', '## 实体与关系\n### [[成员]]\n- **负责** → [[ontology:other]]', true],
    ['rule', '## 规则\n### 核对范围\n先查 [[ontology:other]]。', true],
    ['plain document', '## 规则\n### 核对范围\n先查范围。', false],
  ] as const)('does not filter valid backlink sources out of the list (%s)', (_, raw, expected) => {
    expect(summarizeOntologyMd(parseOntologyMd(raw, 'personal')).mayHaveReferences).toBe(expected);
  });

  it('确定性解析 6 大本体章节（T/A/R + 冲突 + 来源 + 图谱边）', () => {
    const parsed = parseOntologyMd(SAMPLE_MD, 'personal');
    expect(parsed.meta.title).toBe('个人本体');
    expect(parsed.meta.links).toEqual([{ target: 'skill:weekly-report', relation: '使用技能' }]);
    expect(parsed.concepts).toHaveLength(2);
    expect(parsed.concepts[0]).toEqual({
      name: '人',
      description: '具体的个人身份',
      boundary: '角色与职责会变化，但身份不变',
    });
    expect(parsed.entities).toHaveLength(1);
    expect(parsed.entities[0].name).toBe('示例成员');
    expect(parsed.entities[0].entityType).toBe('人');
    expect(parsed.entities[0].relations).toEqual([
      { predicate: '负责领域', target: '核心引擎', targetKind: 'entity', status: '当前', sources: ['S1'] },
      { predicate: '关联技能', target: 'code-review', targetKind: 'skill', sources: ['S2'] },
    ]);
    expect(parsed.entities[0].facts).toEqual([
      { key: '工作语言', value: '中文优先', status: '当前', sources: ['S1'] },
    ]);
    expect(parsed.rules).toHaveLength(2);
    expect(parsed.rules[0].unconditional).toBe(true);
    expect(parsed.rules[0].exception).toBe('用户明确只要简短结论');
    expect(parsed.rules[1].unconditional).toBe(false);
    expect(parsed.rules[1].condition).toBe('修改核心引擎或接口契约时');
    expect(parsed.rules[1].links).toEqual(['核心引擎']);
    expect(parsed.openIssues).toEqual([{ text: '确认下季度目标优先级', resolved: false, sources: ['S1'] }]);
    expect(parsed.sources).toHaveLength(2);
    expect(parsed.edges.some((e) => e.source === '示例成员' && e.target === '核心引擎' && e.predicate === '负责领域')).toBe(true);
    expect(parsed.edges.some((e) => e.source === '评审前先检查依赖' && e.target === '核心引擎')).toBe(true);
    expect(parsed.edges.some((e) => e.targetKind === 'skill' && e.target === 'weekly-report')).toBe(true);
  });

  it('修改规则适用条件后自动推导通用与场景调度，并兼容解析旧常驻/按需章节', () => {
    const updated = upsertRuleInMarkdown(SAMPLE_MD, {
      title: '解释问题从底层讲起',
      condition: '解释技术架构问题时',
      body: '向用户解释复杂概念时，从第一性原理逐层推导。',
      exception: '用户明确只要简短结论',
      sources: ['S1'],
    }, 'personal');
    const parsed = parseOntologyMd(updated, 'personal');
    expect(parsed.rules.every((r) => r.unconditional === false)).toBe(true);
    expect(parsed.concepts).toHaveLength(2);
    expect(parsed.entities).toHaveLength(1);
    expect(parsed.sources).toHaveLength(2);

    // Legacy files with ## 常驻规则 and ## 按需规则 remain fully readable
    const legacyParsed = parseOntologyMd(`---\nid: personal\ntitle: 旧档\n---\n\n## 常驻规则\n### 通用规则A\n内容A\n\n## 按需规则\n### 场景规则B\n内容B\n`, 'personal');
    expect(legacyParsed.rules).toHaveLength(2);
    expect(legacyParsed.rules[0].unconditional).toBe(true);
    expect(legacyParsed.rules[1].unconditional).toBe(false);
  });

  it('文件存储支持创建、版本快照、版本冲突保护、结构化变更、检索、图谱与无损回退', async () => {
    const created = await createOntologyMd(uid, {
      id: 'personal',
      title: '个人本体',
      description: '个人世界模型',
      markdown: SAMPLE_MD,
    });
    expect(created.parsed.meta.version).toBe(1);
    expect(created.versions).toHaveLength(1);

    // Optimistic lock rejects stale version
    await expect(saveOntologyMd(uid, 'personal', created.raw, { expectedVersion: 99 })).rejects.toMatchObject({ code: 'version_conflict' });

    // Mutate: clear condition to make rule unconditional + add concept
    const v2 = await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '评审前先检查依赖',
      body: '修改 [[核心引擎]] 时先列出受影响的下游调用方。',
      sources: ['S2'],
    });
    expect(v2.parsed.meta.version).toBe(2);
    expect(v2.parsed.rules.filter((r) => r.unconditional)).toHaveLength(2);
    expect(readOntologyMdVersion(uid, 'personal', 1)).toContain('> 适用：修改核心引擎或接口契约时');

    const v3 = await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertConcept',
      name: '技能',
      description: '可复用的多步执行方法',
      boundary: '正文放在 SKILL.md，本体只存引用',
    });
    expect(v3.parsed.concepts.some((c) => c.name === '技能')).toBe(true);

    // Non-destructive rollback creates v4 with v1 content
    const v4 = await rollbackOntologyMd(uid, 'personal', 1);
    expect(v4.parsed.meta.version).toBe(4);
    expect(v4.parsed.rules.filter((r) => r.unconditional)).toHaveLength(1);

    // Search and derived graph
    const hits = searchOntologiesMd(uid, '核心引擎');
    expect(hits.some((h) => h.section === 'entity' && h.title === '示例成员')).toBe(true);
    const graph = buildOntologyMdGraph(uid, 'personal');
    expect(graph.nodes.some((n) => n.kind === 'entity' && n.label === '示例成员')).toBe(true);
    expect(graph.nodes.some((n) => n.kind === 'skill' && n.label === 'code-review')).toBe(true);
    expect(graph.edges.length).toBeGreaterThanOrEqual(3);

    // Harness L1 loads unconditional rules directly and emits a compact catalog for conditional rules
    const l1 = selectStandingOntologyMd(uid);
    expect(l1.items).toHaveLength(1);
    expect(l1.items[0].title).toBe('解释问题从底层讲起');
    expect(l1.catalog?.map((c) => c.title)).toEqual(['评审前先检查依赖']);
    expect(l1.promptBlock).toContain('解释问题从底层讲起');
    expect(l1.promptBlock).toContain('评审前先检查依赖（适用：修改核心引擎或接口契约时）');

    // Archive hides from default listing and standing injection
    await setOntologyMdStatus(uid, 'personal', 'archived');
    expect(listOntologiesMd(uid)).toHaveLength(0);
    expect(listOntologiesMd(uid, { includeArchived: true })).toHaveLength(1);
    expect(selectStandingOntologyMd(uid).items).toHaveLength(0);
  });

  it('从旧版 JSON 本体无损迁移到 ONTOLOGY.md，跳过系统模块且幂等不覆盖用户编辑', async () => {
    const now = '2026-12-01T00:00:00.000Z';
    await editCognitionDocument(uid, (doc) => {
      doc.ontology = {
        schemaVersion: 1,
        ownerId: uid,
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
            source: { kind: 'user', label: '测试初始创建' },
            name: '个人本体',
            description: '测试用个人本体',
            scope: { kind: 'personal' },
          },
          'def-person': {
            id: 'def-person',
            kind: 'definition',
            moduleId: 'mod-personal',
            version: 1,
            status: 'active',
            access: 'task',
            createdAt: now,
            updatedAt: now,
            source: { kind: 'user', label: '测试初始创建' },
            name: '人物',
            description: '真实人物身份',
            definitionKind: 'type',
            subjectTypes: [],
            objectTypes: [],
            valueType: 'entity',
            cardinality: 'one',
            cardinalityAnchor: 'subject',
          },
          'def-focus': {
            id: 'def-focus',
            kind: 'definition',
            moduleId: 'mod-personal',
            version: 1,
            status: 'active',
            access: 'task',
            createdAt: now,
            updatedAt: now,
            source: { kind: 'user', label: '测试初始创建' },
            name: '主攻方向',
            description: '当前研究方向',
            definitionKind: 'attribute',
            subjectTypes: ['def-person'],
            objectTypes: [],
            valueType: 'text',
            cardinality: 'one',
            cardinalityAnchor: 'subject',
          },
          'ent-owner': {
            id: 'ent-owner',
            kind: 'entity',
            moduleId: 'mod-personal',
            typeId: 'def-person',
            version: 1,
            status: 'active',
            access: 'task',
            createdAt: now,
            updatedAt: now,
            source: { kind: 'user', label: '测试初始创建' },
            name: '开发者本人',
            description: '模块负责人',
            aliases: [],
            identityStatus: 'confirmed',
          },
          'assert-focus': {
            id: 'assert-focus',
            kind: 'assertion',
            moduleId: 'mod-personal',
            subjectId: 'ent-owner',
            definitionId: 'def-focus',
            version: 1,
            status: 'active',
            access: 'task',
            createdAt: now,
            updatedAt: now,
            source: { kind: 'user', label: '测试初始创建' },
            object: { kind: 'literal', valueType: 'text', value: '记忆体系' },
            validity: { from: '2026-11-01', until: null, precision: 'day', timezone: 'UTC' },
          },
          'rule-standing': {
            id: 'rule-standing',
            kind: 'rule',
            moduleId: 'mod-personal',
            version: 1,
            status: 'active',
            access: 'task',
            standing: true,
            createdAt: now,
            updatedAt: now,
            source: { kind: 'user', label: '审批确认' },
            name: '输出保持白话简洁',
            requirement: '说明结论时优先使用直白中文。',
            strength: 'required',
            condition: null,
            effect: { kind: 'note' },
            exception: '要求逐字输出日志时除外',
          },
          'rule-ondemand': {
            id: 'rule-ondemand',
            kind: 'rule',
            moduleId: 'mod-personal',
            version: 1,
            status: 'active',
            access: 'task',
            standing: false,
            createdAt: now,
            updatedAt: now,
            source: { kind: 'user', label: '审批确认' },
            name: '仅对可复用任务记账',
            requirement: '随口问答不进入任务复盘链路。',
            strength: 'default',
            condition: null,
            effect: { kind: 'note' },
            exception: '',
          },
        },
        history: [],
        receipts: {},
      };
    });
    // System skill module should never be migrated into user ontology directory
    await upsertSkillReference(uid, { skillId: 'demo-skill', description: '示例技能' });

    const first = await ensureOntologyMdMigrated(uid);
    expect(first.skipped).toBe(false);
    expect(first.migratedIds).toEqual(['personal']);

    const migrated = readOntologyMd(uid, 'personal');
    expect(migrated).not.toBeNull();
    expect(migrated!.parsed.concepts.map((c) => c.name)).toEqual(['人物', '主攻方向']);
    expect(migrated!.parsed.entities[0].name).toBe('开发者本人');
    expect(migrated!.parsed.entities[0].facts[0].value).toContain('记忆体系');
    expect(migrated!.parsed.rules.filter((r) => r.unconditional).map((r) => r.title)).toEqual(['输出保持白话简洁']);
    expect(migrated!.parsed.rules.find((r) => r.title === '输出保持白话简洁')?.exception).toBe('要求逐字输出日志时除外');
    expect(migrated!.parsed.rules.filter((r) => !r.unconditional).map((r) => r.title)).toEqual(['仅对可复用任务记账']);
    expect(migrated!.parsed.sources.length).toBeGreaterThanOrEqual(2);

    // Migrated task module preserves its original task visibility instead of clamping to owner_only (Decision 1).
    expect(migrated!.parsed.meta.access).toBe('task');
    const standing = selectStandingOntologyRecords(uid);
    expect(standing.items.map(item => item.title)).toEqual(['输出保持白话简洁']);

    // Idempotent second call does not overwrite user edits
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '用户手工新加的通用规则',
      body: '永远保留用户真实编辑。',
    });
    resetOntologyMdMigrationCache(uid);
    const second = await ensureOntologyMdMigrated(uid);
    expect(second.skipped).toBe(true);
    expect(readOntologyMd(uid, 'personal')!.parsed.rules.map((r) => r.title)).toContain('用户手工新加的通用规则');

    const standingAfter = selectStandingOntologyRecords(uid);
    expect(standingAfter.items.map(item => item.title).sort()).toEqual(['用户手工新加的通用规则', '输出保持白话简洁'].sort());
  });

  it('assesses ONTOLOGY.md soft volume limits (>50 rules / >24,000 chars) without truncating rules', async () => {
    const okRules = Array.from({ length: ONTOLOGY_MD_SOFT_MAX_RULES }, (_, idx) => ({
      title: `正常规则-${idx + 1}`,
      body: '保持简洁可验证。',
      condition: '任何任务',
      exception: '',
      unconditional: true,
      sources: [] as string[],
      rawBlock: '',
    }));
    const ok = assessOntologyMdVolume({ rules: okRules }, ONTOLOGY_MD_SOFT_MAX_CHARS);
    expect(ok.overRules).toBe(false);
    expect(ok.overChars).toBe(false);
    expect(ok.ruleCount).toBe(ONTOLOGY_MD_SOFT_MAX_RULES);
    expect(ok.charCount).toBe(ONTOLOGY_MD_SOFT_MAX_CHARS);
    expect(ok.warningReasons).toEqual([]);

    const overRuleDoc = await createOntologyMd(uid, {
      id: 'volume-rules',
      title: '规则超限验证',
      scope: 'personal',
      access: 'task',
      markdown: [
        '---',
        'id: volume-rules',
        'title: 规则超限验证',
        'scope: personal',
        'access: task',
        'status: active',
        'version: 1',
        '---',
        '',
        '## 规则',
        '',
        ...Array.from({ length: ONTOLOGY_MD_SOFT_MAX_RULES + 1 }, (_, idx) => `### 条目${idx + 1}\n正文内容 ${idx + 1}\n`),
      ].join('\n'),
    });
    const overRulesResult = assessOntologyMdVolume(overRuleDoc.parsed, overRuleDoc.raw.length);
    expect(overRulesResult.overRules).toBe(true);
    expect(overRulesResult.ruleCount).toBe(ONTOLOGY_MD_SOFT_MAX_RULES + 1);
    expect(overRulesResult.warningReasons.some((r) => r.includes('规则数'))).toBe(true);

    const overCharsResult = assessOntologyMdVolume({ rules: okRules.slice(0, 2) }, ONTOLOGY_MD_SOFT_MAX_CHARS + 1);
    expect(overCharsResult.overRules).toBe(false);
    expect(overCharsResult.overChars).toBe(true);
    expect(overCharsResult.warningReasons.some((r) => r.includes('文档体积'))).toBe(true);
  });

  it('writes migration marker cleanly on empty fresh store and skips on restart without creating bogus docs', async () => {
    resetOntologyMdMigrationCache(uid);
    expect(fs.existsSync(userOntologyMdMigrationMarkerFile(uid))).toBe(false);

    const first = await ensureOntologyMdMigrated(uid);
    expect(first).toEqual({ skipped: true, migratedIds: [], existingIds: [] });
    expect(fs.existsSync(userOntologyMdMigrationMarkerFile(uid))).toBe(true);
    expect(listOntologiesMd(uid)).toEqual([]);

    // Simulate app restart (clear in-memory set, keep on-disk marker).
    resetOntologyMdMigrationCache(uid);
    const second = await ensureOntologyMdMigrated(uid);
    expect(second).toEqual({ skipped: true, migratedIds: [], existingIds: [] });
    expect(listOntologiesMd(uid)).toEqual([]);
  });

  it('defers migration without writing marker when legacy cognition-store.json is corrupt, then migrates after repair', async () => {
    const { cognitionStorePath } = await import('../../../../src/main/features/cognition_kernel/store');
    const storeFile = cognitionStorePath(uid);
    fs.mkdirSync(userCognitionDir(uid), { recursive: true });
    fs.writeFileSync(storeFile, '{corrupt json', 'utf8');
    resetOntologyMdMigrationCache(uid);

    const corruptRun = await ensureOntologyMdMigrated(uid);
    expect(corruptRun).toEqual({ skipped: true, migratedIds: [], existingIds: [] });
    expect(fs.existsSync(userOntologyMdMigrationMarkerFile(uid))).toBe(false);

    // Repair the legacy file with valid ontology content; next run must migrate it cleanly.
    const now = '2026-12-01T00:00:00.000Z';
    fs.writeFileSync(storeFile, JSON.stringify({
      schemaVersion: 1,
      ontology: {
        schemaVersion: 1,
        ownerId: uid,
        revision: 1,
        records: {
          'mod-personal': {
            id: 'mod-personal',
            kind: 'module',
            version: 1,
            status: 'active',
            createdAt: now,
            updatedAt: now,
            source: { kind: 'user', label: '恢复样本' },
            name: '个人本体',
            description: '坏档恢复后的旧库',
            scope: { kind: 'personal' },
            access: 'task',
          },
        },
        history: [],
        receipts: {},
      },
    }), 'utf8');

    const repairedRun = await ensureOntologyMdMigrated(uid);
    expect(repairedRun.skipped).toBe(false);
    expect(repairedRun.migratedIds).toEqual(['personal']);
    expect(fs.existsSync(userOntologyMdMigrationMarkerFile(uid))).toBe(true);
    expect(readOntologyMd(uid, 'personal')).not.toBeNull();
  });

  it('parses human-centered free-form headings and Markdown tables for entities, plans, and R-box rules', () => {
    const richMarkdown = `---
id: personal
title: 个人本体
scope: personal
access: task
status: active
version: 3
created_at: 2026-12-25T00:00:00.000Z
updated_at: 2026-12-25T00:00:00.000Z
---

# 个人本体

## 身份、角色与工作领域

| 维度 | 当前内容 | 边界与说明 |
| --- | --- | --- |
| 核心角色 | 产品负责人 | 聚焦方向与审美 |
| 关联空间 | [[ontology:ws-lamp|晨星台灯测试空间]] | 日报验证环境 |

## 协作偏好与规则目录（R-box）

| 类别与适用场景 | 规则内容与例外 | 状态 |
| --- | --- | --- |
| **对外展示 · 制作公开演示 PPT** | 必须具备高设计感与留白，遵循 [[skill:ppt-visual-design|PPT visual design]]。 | 生效中 |
| **诚实边界** | 缺少工具或路径时首轮直接说明限制。 | 生效中 |

## 完整 R-box 目录

| ID | 种类 / 范围 | 规则效果 | 状态 |
| --- | --- | --- | --- |
| **R03** | 完整性约束 / 身份与权限 | 不从角色关系推断授权或凭据。 | 提议 |
`;
    const parsed = parseOntologyMd(richMarkdown, 'personal');
    expect(parsed.entities.map((e) => e.name)).toContain('核心角色');
    expect(parsed.entities.some((e) => e.relations.some((r) => r.targetKind === 'ontology' && r.target.includes('ws-lamp')))).toBe(true);
    expect(parsed.rules).toHaveLength(3);
    expect(parsed.rules[0]).toMatchObject({
      title: '对外展示',
      condition: '制作公开演示 PPT',
      unconditional: false,
    });
    expect(parsed.rules[0].links.some((l) => l.includes('skill:ppt-visual-design'))).toBe(true);
    expect(parsed.rules[1]).toMatchObject({
      title: '诚实边界',
      unconditional: true,
    });
    expect(parsed.rules[2]).toMatchObject({
      title: 'R03 · 完整性约束 / 身份与权限',
      body: '不从角色关系推断授权或凭据。',
    });
  });

  it('writes rules as clean bullet metadata without blockquote syntax and parses both legacy and new formats', () => {
    const base = [
      '---',
      'id: personal',
      'title: 个人本体',
      'scope: personal',
      'access: task',
      'status: active',
      'version: 1',
      '---',
      '',
      '## 规则',
      '',
      '### 历史引用规则',
      '> 适用：旧文件兼容场景',
      '保留对历史 > 适用 / > 例外 行的解析。',
      '> 例外：显式关闭时',
    ].join('\n');

    const updated = upsertRuleInMarkdown(base, {
      anchorId: 'r_clean1',
      title: '公开演示PPT须有高设计感',
      condition: '制作公开场合或对外展示的 PPT 时',
      body: '必须包含视觉设计与合理留白。',
      exception: '内部草稿可先出文字大纲',
      sources: ['S1'],
    });

    expect(updated).toContain('- **适用**：制作公开场合或对外展示的 PPT 时');
    expect(updated).toContain('- **例外**：内部草稿可先出文字大纲');
    expect(updated).not.toContain('> 适用：制作公开场合或对外展示的 PPT 时');
    expect(updated).not.toContain('> 例外：内部草稿可先出文字大纲');

    const parsed = parseOntologyMd(updated, 'personal');
    expect(parsed.rules).toHaveLength(2);
    expect(parsed.rules[0]).toMatchObject({
      title: '历史引用规则',
      condition: '旧文件兼容场景',
      exception: '显式关闭时',
      unconditional: false,
    });
    expect(parsed.rules[1]).toMatchObject({
      anchorId: 'r_clean1',
      title: '公开演示PPT须有高设计感',
      condition: '制作公开场合或对外展示的 PPT 时',
      body: '必须包含视觉设计与合理留白。',
      exception: '内部草稿可先出文字大纲',
      unconditional: false,
    });
  });

  it('ignores ### headings inside ``` and ~~~ fenced code blocks during parsing, updates, and deletion', async () => {
    const mdWithFences = [
      '---',
      'id: personal',
      'title: 代码块边界测试',
      'scope: personal',
      'access: task',
      'status: active',
      'version: 1',
      '---',
      '',
      '## 实体与关系',
      '',
      '### [[服务A]] `系统`',
      '配置片段：',
      '~~~yaml',
      '### 不是实体标题',
      'key: value',
      '~~~',
      '- **负责人** · 研发组',
      '',
      '## 规则',
      '',
      '### 示例规范',
      '输出模板如下：',
      '```markdown',
      '### 代码块里的假标题',
      '不要把我拆成第二条规则',
      '```',
      '继续保持正文完整。',
      '',
      '### 后续真实规则',
      '这是第二条真实规则。',
      '',
    ].join('\n');

    const parsed = parseOntologyMd(mdWithFences, 'personal');
    expect(parsed.entities.map((e) => e.name)).toEqual(['服务A']);
    expect(parsed.entities[0].facts).toEqual([{ key: '负责人', value: '研发组', sources: [] }]);
    expect(parsed.rules.map((r) => r.title)).toEqual(['示例规范', '后续真实规则']);
    expect(parsed.rules[0].body).toContain('### 代码块里的假标题');
    expect(parsed.rules[0].body).toContain('继续保持正文完整。');

    // Updating the first rule replaces its full block including lines after the fenced block.
    const updated = upsertRuleInMarkdown(mdWithFences, {
      title: '示例规范',
      body: '更新后的简洁正文。',
    }, 'personal');
    const reparsed = parseOntologyMd(updated, 'personal');
    expect(reparsed.rules.map((r) => r.title)).toEqual(['示例规范', '后续真实规则']);
    expect(reparsed.rules[0].body).toBe('更新后的简洁正文。');
    expect(updated).not.toContain('继续保持正文完整。');
  });

  it('deletes Markdown table-format rules cleanly and rejects missing deleteRule with not_found without bumping version', async () => {
    const tableMd = [
      '---',
      'id: personal',
      'title: 表格规则测试',
      'scope: personal',
      'access: task',
      'status: active',
      'version: 1',
      '---',
      '',
      '## 规则',
      '',
      '| 类别与适用场景 | 规则内容与例外 | 状态 |',
      '| --- | --- | --- |',
      '| **对外展示 · 制作公开演示 PPT** | 必须具备高设计感。 | 生效中 |',
      '| **诚实边界** | 缺少工具时首轮直接说明限制。 | 生效中 |',
      '',
    ].join('\n');

    const created = await createOntologyMd(uid, {
      id: 'personal',
      title: '表格规则测试',
      markdown: tableMd,
    });
    expect(created.parsed.rules.map((r) => r.title)).toEqual(['对外展示', '诚实边界']);

    const afterDelete = await mutateOntologyMd(uid, 'personal', {
      kind: 'deleteRule',
      ruleTitle: '对外展示',
    });
    expect(afterDelete.parsed.meta.version).toBe(2);
    expect(afterDelete.parsed.rules.map((r) => r.title)).toEqual(['诚实边界']);

    // Deleting a non-existent rule throws OntologyMdError('not_found') and does NOT bump version.
    await expect(mutateOntologyMd(uid, 'personal', {
      kind: 'deleteRule',
      ruleTitle: '根本不存在的规则',
    })).rejects.toMatchObject({ code: 'not_found' });
    expect(readOntologyMd(uid, 'personal')!.parsed.meta.version).toBe(2);
  });

  it('unquotes double-quoted YAML frontmatter in a single pass without corrupting \\\\n or \\\\"', () => {
    const raw = [
      '---',
      'id: personal',
      'title: "Path: C:\\\\new\\\\dir"',
      'description: "Keep literal \\\\n and quote \\"ok\\""',
      'scope: personal',
      'access: task',
      'status: active',
      'version: 1',
      '---',
      '',
      '## 规则',
      '',
    ].join('\n');
    const parsed = parseOntologyMd(raw, 'personal');
    expect(parsed.meta.title).toBe('Path: C:\\new\\dir');
    expect(parsed.meta.description).toBe('Keep literal \\n and quote "ok"');
  });
});
