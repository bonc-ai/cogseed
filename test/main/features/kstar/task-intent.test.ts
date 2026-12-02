import { describe, expect, it } from 'vitest';
import { detectTaskIntent } from '../../../../src/main/features/kstar/task-intent';

describe('KStar task-shape detection (skip audit only)', () => {
  it('detects ordinary task-shaped requests without formal phrasing', () => {
    expect(detectTaskIntent('审查一下 OAuth 登录回调的代码，看看状态校验有没有问题').isTask).toBe(true);
    expect(detectTaskIntent('帮我修复一下登录页面的 bug').isTask).toBe(true);
    expect(detectTaskIntent('写一个单元测试覆盖这个函数').isTask).toBe(true);
    expect(detectTaskIntent('分析一下这个项目的整体架构和模块划分').isTask).toBe(true);
  });

  it('never flags greetings, thanks, status queries or trivial messages', () => {
    expect(detectTaskIntent('你好').isTask).toBe(false);
    expect(detectTaskIntent('谢谢，辛苦了').isTask).toBe(false);
    expect(detectTaskIntent('好的收到').isTask).toBe(false);
    expect(detectTaskIntent('到哪一步了？').isTask).toBe(false);
    expect(detectTaskIntent('完成了吗').isTask).toBe(false);
    expect(detectTaskIntent('嗯').isTask).toBe(false);
    expect(detectTaskIntent('👍').isTask).toBe(false);
    expect(detectTaskIntent(undefined).isTask).toBe(false);
    expect(detectTaskIntent('').isTask).toBe(false);
  });

  it('isObviouslyTrivial filters greetings/status/emoji deterministically', () => {
    const { isObviouslyTrivial } = require('../../../../src/main/features/kstar/task-intent');
    expect(isObviouslyTrivial('你好')).toBe(true);
    expect(isObviouslyTrivial('谢谢，辛苦了')).toBe(true);
    expect(isObviouslyTrivial('到哪一步了？')).toBe(true);
    expect(isObviouslyTrivial('👍')).toBe(true);
    expect(isObviouslyTrivial('')).toBe(true);
    expect(isObviouslyTrivial(undefined)).toBe(true);
    // Boundary task-shaped messages are NOT filtered by the fast path.
    expect(isObviouslyTrivial('帮我看看这个文件哪里不对')).toBe(false);
    expect(isObviouslyTrivial('审查一下 bus.ts 的守卫实现')).toBe(false);
  });

  it('does not let the unanchored status pattern swallow a task-shaped request', () => {
    const { isObviouslyTrivial } = require('../../../../src/main/features/kstar/task-intent');
    // "进度" / "还差" / "多久" match ANYWHERE in the message, so a request that
    // merely mentions one of them used to be filtered as obvious trivia: no
    // model call, no governed task, no requirement, no learning-loop entry.
    expect(isObviouslyTrivial('整理一下这个季度的进度报告')).toBe(false);
    expect(isObviouslyTrivial('分析一下竞品的进度报告怎么写')).toBe(false);
    expect(isObviouslyTrivial('写一份周报，说明当前进度')).toBe(false);
    // Bare status queries stay on the fast path.
    expect(isObviouslyTrivial('现在到哪了')).toBe(true);
    expect(isObviouslyTrivial('还差什么')).toBe(true);
    // Task-shape detection shares the predicate, so trivia filtering and
    // task detection agree on the same input.
    expect(detectTaskIntent('整理一下这个季度的进度报告').isTask).toBe(true);
  });
});

describe('stats-shaped requests', () => {
  it('detects count/aggregate tasks that produce a deliverable', () => {
    // Real incident 2026-11-19: this exact shape was not task-shaped, so the
    // skip audit missed a delivered file written via bash.
    expect(
      detectTaskIntent(
        '帮我统计这个目录下每个 md 文件的字符数，按文件名列成一张表并给出总数，保存到 /tmp/统计.md',
      ).isTask,
    ).toBe(true);
    expect(detectTaskIntent('汇总一下本月的支出，给我一张表').isTask).toBe(true);
    expect(detectTaskIntent('盘点一下仓库里哪些依赖没人用了').isTask).toBe(true);
    expect(detectTaskIntent('把这两份报价核算一下，算个总价').isTask).toBe(true);
    expect(detectTaskIntent('帮我数一下日志里有多少个错误').isTask).toBe(true);
  });

  it('does not match stats-word prefixes inside unrelated english words', () => {
    expect(detectTaskIntent('我看了下英国的 country 数据').isTask).toBe(false); // count\b must not match country
  });
});

describe('interrogative research requests over documents', () => {
  it('detects the real mid-conversation research request', () => {
    const message = '这个应该改造然后下线了，你看过opensource目录下的实施权威文件吗，里面有核心思想，你看下';
    expect(detectTaskIntent(message).isTask).toBe(true);
  });

  it('detects document lookups phrased as questions', () => {
    expect(detectTaskIntent('你看过 opensource 目录下的实施权威文件吗').isTask).toBe(true);
    expect(detectTaskIntent('你看下这份文档，总结一下要点').isTask).toBe(true);
    expect(detectTaskIntent('帮我读一下这份报告，给个结论').isTask).toBe(true);
  });

  it('keeps non-document lookups out of task routing', () => {
    expect(detectTaskIntent('看一下今天天气怎么样').isTask).toBe(false);
    expect(detectTaskIntent('我看过这部电影了').isTask).toBe(false);
  });
});
