import { describe, expect, it } from 'vitest';
import {
  composeAssetContextBlock,
  formatKnowledgePointerLines,
} from '../../../../src/main/features/recall/prompt-injection';

describe('formatKnowledgePointerLines', () => {
  it('uses ontology recordId instead of legacy aa-* assetId and omits retired aa-* without recordId', () => {
    const out = formatKnowledgePointerLines([
      {
        assetId: 'aa-legacy-1',
        recordId: 'r-mgmt-meeting-conclusion',
        title: '会议纪要先写结论',
        type: 'rule',
        version: '2',
        home: 'ontology',
      },
      {
        assetId: 'aa-retired-only',
        title: '旧版未归位报销资产',
        type: 'cognition',
        version: '1',
      },
      {
        assetId: 'aa-skill-1',
        title: '报销自动化技能',
        type: 'skill_method',
        version: '3',
        home: 'skill',
        homeId: 'reimbursement-automation',
      },
    ]);

    expect(out).toContain('recordId: r-mgmt-meeting-conclusion');
    expect(out).not.toContain('aa-legacy-1');
    expect(out).not.toContain('aa-retired-only');
    expect(out).toContain('skill: reimbursement-automation');
  });

  it('includes moduleId guidance in composeAssetContextBlock for +N more in module hints', () => {
    const block = composeAssetContextBlock({
      rulePointers: '- 规则1 (recordId: r-1; module: mod-1; +2 more in module)',
    });
    expect(block).toContain('+N more in module');
    expect(block).toContain('moduleId');
  });
});
