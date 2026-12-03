import { describe, expect, it } from 'vitest';
import { evaluateStandingPreferenceApplicability } from '../../../../src/main/features/recall/standing-preference-applicability';

const asset = (applicableWhen?: string[], forbiddenWhen?: string[]) => ({ applicableWhen, forbiddenWhen });

describe('standing preference applicability', () => {
  it('无条件是始终注入', () => {
    expect(evaluateStandingPreferenceApplicability(asset(), '任意任务')).toBe('always');
  });

  it('命中适用触发词才注入', () => {
    expect(evaluateStandingPreferenceApplicability(asset(['PPT', '演示文稿']), '帮我做一份对外演示的PPT')).toBe('applies');
    expect(evaluateStandingPreferenceApplicability(asset(['PPT', '演示文稿']), '检查空指针')).toBe('not_applicable');
  });

  it('禁用触发词优先', () => {
    expect(evaluateStandingPreferenceApplicability(asset(['PPT'], ['只要大纲']), '给我一份PPT只要大纲')).toBe('forbidden');
  });

  it('只有禁用条件时默认适用', () => {
    expect(evaluateStandingPreferenceApplicability(asset(undefined, ['只要大纲']), '做PPT')).toBe('always');
  });

  it('任务为空且有条件时未知', () => {
    expect(evaluateStandingPreferenceApplicability(asset(['PPT']), '  ')).toBe('unknown');
  });

  it('支持顿号分隔的场景句和显式触发词', () => {
    const a = asset(['用户提问、要求解释概念、教学或讲解类内容', '讲一下', '讲解']);
    expect(evaluateStandingPreferenceApplicability(a, '你跟我讲一下')).toBe('applies');
  });

  it('完整场景句用领域关键词命中正常请求', () => {
    const ppt = asset(['为用户制作 PPT 或其他公开展示用的演示材料时', 'PPT 用于对外或公共场所展示、介绍的场景']);
    expect(evaluateStandingPreferenceApplicability(ppt, '帮我做一份对外演示的PPT')).toBe('applies');
    expect(evaluateStandingPreferenceApplicability(ppt, '检查空指针')).toBe('not_applicable');

    const bottomUp = asset(['用户提问、要求解释概念、教学或讲解类内容'], ['用户明确要求只给结论或简短回答']);
    expect(evaluateStandingPreferenceApplicability(bottomUp, '解释一下这个报错')).toBe('applies');
    expect(evaluateStandingPreferenceApplicability(bottomUp, '检查空指针')).toBe('not_applicable');
    expect(evaluateStandingPreferenceApplicability(bottomUp, '解释一下，只要结论')).toBe('forbidden');
  });
});
