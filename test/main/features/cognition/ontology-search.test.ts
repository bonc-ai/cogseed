import * as fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  matchesOntologySearch,
  normalizeOntologySearchText,
  ontologySearchScore,
} from '../../../../src/main/features/cognition/ontology-shared/search-text';
import { stripOntologyModulePrefix } from '../../../../src/main/features/cognition/ontology-md/record-ref';
import { createOntologyMd, searchOntologiesMd } from '../../../../src/main/features/cognition/ontology-md/store';
import { userCognitionDir, userOntologyDir, userOntologyMdMigrationMarkerFile } from '../../../../src/main/paths';

const pptRule = [
  'rule-cognition-ppt-visual-design',
  '公开演示PPT须有高设计感',
  '用户要求：面向展示的 PPT 不能只是白底加几行黑字，必须有插画、背景、配图等视觉设计。',
  '为用户制作 PPT 或其他公开展示用的演示材料时',
];

describe('ontology search text', () => {
  it('normalizes width, case and punctuation', () => {
    expect(normalizeOntologySearchText('  ＰＰＴ，设计感！ ')).toBe('ppt 设计感');
  });

  it('matches a multi-word Chinese/ASCII query against the PPT rule', () => {
    expect(matchesOntologySearch(pptRule, '公开演示PPT 设计感')).toBe(true);
  });

  it('matches a Chinese multi-word query against the explanation rule', () => {
    expect(matchesOntologySearch(
      ['解释问题须从最底层概念讲起', '从最底层的问题开始，再给结论'],
      '从最底层概念讲起 解释问题',
    )).toBe(true);
  });

  it('does not match an unrelated query', () => {
    expect(matchesOntologySearch(pptRule, '报销住宿城市封顶')).toBe(false);
  });

  it('keeps exact containment and ASCII queries working', () => {
    expect(ontologySearchScore(pptRule, '公开演示PPT')).toBe(1);
    expect(matchesOntologySearch(pptRule, 'ppt')).toBe(true);
    expect(matchesOntologySearch(pptRule, 'PPT')).toBe(true);
  });

  it('strips a module-scoped citation prefix', () => {
    expect(stripOntologyModulePrefix('mod-personal/rule-cognition-ppt-visual-design'))
      .toBe('rule-cognition-ppt-visual-design');
    expect(stripOntologyModulePrefix('rule-cognition-ppt-visual-design'))
      .toBe('rule-cognition-ppt-visual-design');
  });

  describe('Chinese multi-clause and conversational rule recall (2026-11-26 repro)', () => {
    const workloadRule = [
      'workload-metrics-rule',
      '工时统计必须如实标注、不补齐、不折算、提交数仅作旁证、未发布不算发布',
      '做工作量统计时：(1) 工时没有登记的，就写「未登记」，不得估算成具体小时数；(2) 不得按每天 8 小时（或任何默认标准工时）补齐未登记工时；',
    ];
    const unrelatedRules = [
      ['r-reimbursement-gh-account-required', '报销线提交核对需本人提供账号名', '张三、李四、王五、赵六四人没有 GitHub 账号'],
      ['r-scenario-sharing-friday-pm', '场景分享固定在每周五下午', '场景分享的时间固定在每周五下午，不再临时另择时间。'],
      ['r-daily-report-chinese-only', '日报正文以中文为主且不写英文缩写', '日报正文以中文为主，不写英文缩写。'],
      ['r-code-review-before-merge', '代码合并前至少一人评审通过', '代码合并前至少需要一人评审通过。'],
    ];

    it('matches space-joined multi-clause queries even when descriptive trailing clauses are paraphrased', () => {
      expect(matchesOntologySearch(workloadRule, '团队工时统计 未填时间 缺失处理')).toBe(true);
      expect(ontologySearchScore(workloadRule, '工时统计口径')).toBeGreaterThan(
        ontologySearchScore(workloadRule, '算团队工时的时候，有些人那天没填时间，这种怎么处理？'),
      );
    });

    it('matches long conversational Chinese questions containing a substantive headline term', () => {
      expect(matchesOntologySearch(workloadRule, '算团队工时的时候，有些人那天没填时间，这种怎么处理？')).toBe(true);
      expect(matchesOntologySearch(workloadRule, '算工时的时候，没填时间的那些怎么处理？')).toBe(true);
    });

    it('does not false-match unrelated rules or unrelated conversational questions', () => {
      for (const other of unrelatedRules) {
        expect(matchesOntologySearch(other, '团队工时统计 未填时间 缺失处理'), other[0]).toBe(false);
        expect(matchesOntologySearch(other, '算团队工时的时候，有些人那天没填时间，这种怎么处理？'), other[0]).toBe(false);
      }
      expect(matchesOntologySearch(workloadRule, '今天天气怎么样')).toBe(false);
      expect(matchesOntologySearch(workloadRule, '不存在的主题')).toBe(false);
      // Reference records carry an empty `name` slot at index 1; their long
      // description at index 2 must not shift into headline single-term recall.
      const skillRef = [
        'ref-skill-personal-daily-report',
        '',
        '读取当前成员的个人本体、MeshSeed 任务与工时，并结合本人补充生成规范的个人日报和进度会汇报。适用于 CogSeed 成员每日汇报与 MeshSeed 日报准备；不替代团队日报，也不在未确认时修改 MeshSeed。',
      ];
      expect(matchesOntologySearch(skillRef, '团队工时统计 未填时间 缺失处理')).toBe(false);
      expect(matchesOntologySearch(skillRef, '算团队工时的时候，有些人那天没填时间，这种怎么处理？')).toBe(false);
    });
  });

  describe('P2b searchOntologiesMd structured fields & condition prefixes', () => {
    const createdUids: string[] = [];
    afterEach(() => {
      while (createdUids.length) {
        const uid = createdUids.pop()!;
        fs.rmSync(userOntologyDir(uid), { recursive: true, force: true });
        fs.rmSync(userCognitionDir(uid), { recursive: true, force: true });
        fs.rmSync(userOntologyMdMigrationMarkerFile(uid), { force: true });
      }
    });

    it('matches ontology title, rule title, rule body, > 适用: condition (plain & prefixed), entity, and concept with matchField and anchorId', async () => {
      const uid = `u-ontmd-search-${randomBytes(4).toString('hex')}`;
      createdUids.push(uid);

      const doc = await createOntologyMd(uid, {
        id: 'search-p2b',
        title: '航天发射质量本体',
        description: '验证 P2b 全字段检索与锚点定位。',
        scope: 'personal',
        access: 'task',
        markdown: [
          '---',
          'id: search-p2b',
          'title: 航天发射质量本体',
          'description: 验证 P2b 全字段检索与锚点定位。',
          'scope: personal',
          'access: task',
          'status: active',
          'version: 1',
          '---',
          '',
          '## 概念与边界',
          '',
          '| 概念 | 说明 | 边界提醒 |',
          '|---|---|---|',
          '| 遥测帧率 <!-- id: concept-telemetry --> | 每秒采集传感包数量 | 不含地面调试串口日志 |',
          '',
          '## 实体与关系',
          '',
          '### 推进器B `设备` <!-- id: entity-thruster-b -->',
          '负责姿控的冷气推进器组件。',
          '',
          '## 规则',
          '',
          '### 燃料加注签字门禁 <!-- id: rule-fuel-signoff -->',
          '> 适用：低温推进剂加注前夜巡检',
          '必须双人复核阀门压力读数并拍照归档。',
        ].join('\n'),
      });
      const expectedRuleAnchor = doc.parsed.rules.find((r) => r.title === '燃料加注签字门禁')?.anchorId;
      expect(expectedRuleAnchor).toBeTruthy();

      // 1. Ontology title match
      const titleHits = searchOntologiesMd(uid, '航天发射质量本体');
      expect(titleHits.some((h) => h.section === 'ontology' && h.matchField === 'title' && h.ontologyId === 'search-p2b')).toBe(true);

      // 2. Rule title match + anchorId
      const ruleTitleHits = searchOntologiesMd(uid, '燃料加注签字门禁');
      const ruleTitleHit = ruleTitleHits.find((h) => h.section === 'rule');
      expect(ruleTitleHit?.matchField).toBe('title');
      expect(ruleTitleHit?.anchorId).toBe(expectedRuleAnchor);

      // 3. Rule body match + anchorId
      const ruleBodyHits = searchOntologiesMd(uid, '阀门压力读数');
      const ruleBodyHit = ruleBodyHits.find((h) => h.section === 'rule');
      expect(ruleBodyHit?.matchField).toBe('body');
      expect(ruleBodyHit?.anchorId).toBe(expectedRuleAnchor);

      // 4. Plain condition match -> matchField: 'condition'
      const condPlainHits = searchOntologiesMd(uid, '低温推进剂加注前夜巡检');
      const condPlainHit = condPlainHits.find((h) => h.section === 'rule');
      expect(condPlainHit?.matchField).toBe('condition');
      expect(condPlainHit?.anchorId).toBe(expectedRuleAnchor);

      // 5. Prefixed condition queries (`适用:` and `condition:`) match only condition and reject body-only keywords
      const condPrefixZh = searchOntologiesMd(uid, '适用:低温推进剂');
      expect(condPrefixZh).toHaveLength(1);
      expect(condPrefixZh[0].matchField).toBe('condition');
      expect(condPrefixZh[0].anchorId).toBe(expectedRuleAnchor);

      const condPrefixEn = searchOntologiesMd(uid, 'condition:夜巡检');
      expect(condPrefixEn).toHaveLength(1);
      expect(condPrefixEn[0].matchField).toBe('condition');

      expect(searchOntologiesMd(uid, '适用:阀门压力读数')).toHaveLength(0);

      // 6. Entity match
      const entityHits = searchOntologiesMd(uid, '冷气推进器');
      const entityHit = entityHits.find((h) => h.section === 'entity');
      expect(entityHit?.matchField).toBe('entity');
      expect(entityHit?.anchorId).toBeTruthy();

      // 7. Concept match
      const conceptHits = searchOntologiesMd(uid, '遥测帧率');
      const conceptHit = conceptHits.find((h) => h.section === 'concept');
      expect(conceptHit?.matchField).toBe('concept');
      expect(conceptHit?.anchorId).toBeTruthy();
    });
  });
});
