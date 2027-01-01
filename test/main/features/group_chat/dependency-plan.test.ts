/**
 * P0-01 ordering tests for the pure shared dependency planner.
 *
 * These fixtures contain only stable ids, authorised roster entries and
 * synthetic request text. They exercise selection prompting, explicit order
 * (including reversed selection order), negation, independence, same-name
 * ambiguity, cycles and cross-task references. No storage/model/bus fixture:
 * bus wiring stays with the integrator.
 */

import { describe, expect, it } from 'vitest';
import {
  dependencyReadyStepIds,
  dependencyStepsFromWorkflow,
  dependencyTopologicalAgentIds,
  dependencyUpstreamAgentIds,
  planCollaborationDependencies,
  validateDependencySteps,
  type DependencyRosterEntry,
  type PlannedDependencyStep,
} from '../../../../src/main/features/group_chat/dependency-plan';
import { detectSequentialIntent } from '../../../../src/main/features/group_chat/member_scope';

const ROSTER: DependencyRosterEntry[] = [
  { agent_id: 'dev', name: '开发' },
  { agent_id: 'test', name: '测试' },
  { agent_id: 'doc', name: '文档' },
];

function plan(overrides: Partial<Parameters<typeof planCollaborationDependencies>[0]> = {}) {
  return planCollaborationDependencies({
    taskId: 'run_dep_1',
    text: '修复导出，再让测试验证',
    selectedAgentIds: ['dev', 'test'],
    roster: ROSTER,
    ...overrides,
  });
}

function stepOf(steps: readonly PlannedDependencyStep[], agentId: string): PlannedDependencyStep {
  const step = steps.find((candidate) => candidate.agent_id === agentId);
  expect(step, `step for ${agentId}`).toBeTruthy();
  return step!;
}

describe('P0-01 › 顺序短语识别补齐', () => {
  it.each([
    '修复导出，再让测试验证',
    '修复导出后，然后让测试验证',
    '开发完成后由测试验证',
  ])('识别没有“先”的先后语义：%s', (text) => {
    expect(detectSequentialIntent(text)).toBe(true);
  });

  it.each(['先不用测试，直接改导出', '不用再让测试验证', '各自检查，不互相等待'])('否定与独立短语不误判：%s', (text) => {
    expect(detectSequentialIntent(text)).toBe(false);
  });
});

describe('P0-01 › 仅点开发而提到测试 → 只请求补选', () => {
  it('稳定名单唯一候选时保留输入并请用户补选，不生成可执行步骤', () => {
    const result = plan({ selectedAgentIds: ['dev'], text: '修复导出，再让测试验证' });
    expect(result.ok).toBe(false);
    if (result.ok || result.reason !== 'needs_selection') throw new Error('expected needs_selection');
    expect(result.missing).toEqual([
      { clue: '测试', candidate_agent_ids: ['test'], ambiguous: false },
    ]);
    expect(JSON.stringify(result)).not.toContain('"steps"');
  });

  it('角色简称只作为候选线索；不会把名字写进 stable id', () => {
    const result = plan({
      selectedAgentIds: ['dev'],
      text: '修复导出，再让测试验证',
      roster: [{ agent_id: 'dev', name: '开发' }, { agent_id: 'test2', name: '测试助手' }],
    });
    expect(result.ok).toBe(false);
    if (result.ok || result.reason !== 'needs_selection') throw new Error('expected needs_selection');
    expect(result.missing[0].candidate_agent_ids).toEqual(['test2']);
    expect(result.missing[0].ambiguous).toBe(false);
  });

  it('两个授权成员同名时提示重新选择，不能任选其一', () => {
    const result = plan({
      selectedAgentIds: ['dev'],
      text: '修复导出，再让测试验证',
      roster: [...ROSTER, { agent_id: 'test2', name: '测试' }],
    });
    expect(result.ok).toBe(false);
    if (result.ok || result.reason !== 'needs_selection') throw new Error('expected needs_selection');
    expect(result.missing[0]).toMatchObject({
      candidate_agent_ids: expect.arrayContaining(['test', 'test2']), ambiguous: true,
    });
  });

  it('没有授权的名字不会产生执行者', () => {
    const result = plan({
      selectedAgentIds: ['dev'],
      text: '修复导出，再让验收人验证',
    });
    expect(result.ok).toBe(false);
    if (result.ok || result.reason !== 'needs_selection') throw new Error('expected needs_selection');
    expect(result.missing).toEqual([
      { clue: '验收人验证', candidate_agent_ids: [], ambiguous: false },
    ]);
  });

  it('code/email 中的 @ 不进入线索', () => {
    const quoted = plan({ selectedAgentIds: ['dev'], text: '参考 `@test` 和 ops@test.example 后修复导出' });
    expect(quoted.ok).toBe(true);
    if (!quoted.ok) throw new Error('quoted text should not create a clue');
    expect(quoted.steps.map((step) => step.agent_id)).toEqual(['dev']);
  });
});

describe('P0-01 › 明确两人时的顺序、颠倒、独立、否定与同名', () => {
  it('“修复导出，再让测试验证”生成 开发 → 测试，步骤 ID 稳定且输入类型声明', () => {
    const result = plan();
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    const dev = stepOf(result.steps, 'dev');
    const test = stepOf(result.steps, 'test');
    expect(dev.step_id).toBe('dplan-run_dep_1-dev');
    expect(test.step_id).toBe('dplan-run_dep_1-test');
    expect(dev.depends_on).toEqual([]);
    expect(test.depends_on).toEqual([dev.step_id]);
    expect(test.required_inputs).toEqual(['result']);
    expect(result.excluded_agent_ids).toEqual([]);
    expect(result.independent).toBe(false);
    expect(dependencyUpstreamAgentIds(result.steps, 'test')).toEqual(['dev']);
  });

  it('点名顺序与业务顺序相反时以确认的依赖为准', () => {
    const result = plan({
      selectedAgentIds: ['test', 'dev'],
      text: '先让开发修复导出，再让测试验证',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(stepOf(result.steps, 'test').depends_on).toEqual([stepOf(result.steps, 'dev').step_id]);
    expect(stepOf(result.steps, 'dev').depends_on).toEqual([]);
    expect(dependencyTopologicalAgentIds(result.steps, ['test', 'dev'])).toEqual(['dev', 'test']);
    expect(dependencyReadyStepIds(result.steps, new Set([stepOf(result.steps, 'dev').step_id])))
      .toContain(stepOf(result.steps, 'test').step_id);
  });

  it('明确“各自检查”时两人互不阻塞', () => {
    const independent = plan({
      text: '先让开发修复导出，再让测试验证，各自检查',
    });
    expect(independent.ok).toBe(true);
    if (!independent.ok) throw new Error('expected ok');
    expect(stepOf(independent.steps, 'dev').depends_on).toEqual([]);
    expect(stepOf(independent.steps, 'test').depends_on).toEqual([]);
    expect(independent.independent).toBe(true);
  });

  it('“先不用测试”是明确否定：该执行者不进步骤，其他顺序仍保留', () => {
    const result = plan({
      selectedAgentIds: ['dev', 'test', 'doc'],
      text: '先不用测试，让开发修复导出，再让文档更新',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.excluded_agent_ids).toEqual(['test']);
    expect(result.steps.map((step) => step.agent_id).sort()).toEqual(['dev', 'doc']);
    expect(stepOf(result.steps, 'doc').depends_on).toEqual([stepOf(result.steps, 'dev').step_id]);
  });

  it('同名候选是歧义而不是猜一个授权', () => {
    const result = plan({
      roster: [
        { agent_id: 'dev', name: '开发' },
        { agent_id: 'same-1', name: '同名助手' },
        { agent_id: 'same-2', name: '同名助手' },
      ],
      selectedAgentIds: ['dev', 'same-1', 'same-2'],
      text: '先让开发修复导出，再让同名助手验证',
    });
    expect(result.ok).toBe(false);
    if (result.ok || result.reason !== 'needs_selection') throw new Error('expected needs_selection');
    expect(result.missing).toEqual([{
      clue: '同名助手', candidate_agent_ids: ['same-1', 'same-2'], ambiguous: true,
    }]);
  });

  it('文本本身形成依赖环时在派发前阻断', () => {
    const result = plan({
      selectedAgentIds: ['dev', 'test'],
      text: '先让开发修复导出，再让测试验证，再让开发复核',
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected cycle');
    expect(result.reason).toBe('cycle');
  });

  it('未失权的选中 id 才可进入计划', () => {
    const result = plan({ selectedAgentIds: ['dev', 'ghost'] });
    expect(result).toEqual({ ok: false, reason: 'unauthorized_executor', agent_id: 'ghost' });
    const disabled = plan({
      roster: [...ROSTER.map((entry) => entry.agent_id === 'test' ? { ...entry, enabled: false } : entry)],
    });
    expect(disabled).toEqual({ ok: false, reason: 'unauthorized_executor', agent_id: 'test' });
  });
});

describe('P0-01 › 原工作流依赖与跨任务引用', () => {
  const existing = [
    { step_id: 'wstep-a', agent_id: 'dev', depends_on: [] },
    { step_id: 'wstep-b', agent_id: 'test', depends_on: ['wstep-a'] },
  ];

  it('已确认的原工作流依赖优先于文本推断，不反转方向', () => {
    // Workflow says test → dev; text says dev → test. Confirmed direction wins.
    const conflicting = [
      { step_id: 'wstep-a', agent_id: 'dev', depends_on: ['wstep-b'] },
      { step_id: 'wstep-b', agent_id: 'test', depends_on: [] },
    ];
    const result = plan({ existingSteps: conflicting, text: '先让开发修复导出，再让测试验证' });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(stepOf(result.steps, 'dev').step_id).toBe('wstep-a');
    expect(stepOf(result.steps, 'dev').depends_on).toEqual(['wstep-b']);
    expect(stepOf(result.steps, 'test').depends_on).toEqual([]);
  });

  it('保留下游对已有步骤的依赖闭包', () => {
    const result = plan({ existingSteps: existing, text: '继续原任务，测试验证' });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.steps.map((step) => step.step_id).sort()).toEqual(['wstep-a', 'wstep-b']);
    expect(stepOf(result.steps, 'test').depends_on).toEqual(['wstep-a']);
    expect(stepOf(result.steps, 'test').required_inputs).toEqual(['result']);
  });

  it('引用他任务步骤在派发前阻断', () => {
    const result = plan({
      existingSteps: [{ step_id: 'wstep-a', agent_id: 'dev', depends_on: ['other-task-step'] }],
      foreignStepIds: ['other-task-step'],
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected cross-task block');
    expect(result.reason).toBe('cross_task_reference');
  });

  it('显式 task_id 不同的原步骤也阻断', () => {
    const result = plan({
      existingSteps: [{ step_id: 'wstep-a', agent_id: 'dev', depends_on: [], task_id: 'run_other' }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected cross-task block');
    expect(result.reason).toBe('cross_task_reference');
  });

  it('原工作流本身有环时阻断', () => {
    const result = plan({
      existingSteps: [
        { step_id: 'wstep-a', agent_id: 'dev', depends_on: ['wstep-b'] },
        { step_id: 'wstep-b', agent_id: 'test', depends_on: ['wstep-a'] },
      ],
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected cycle');
    expect(result.reason).toBe('cycle');
    expect(validateDependencySteps([
      { step_id: 'a', agent_id: 'dev', depends_on: ['b'], required_inputs: [] },
      { step_id: 'b', agent_id: 'test', depends_on: ['a'], required_inputs: [] },
    ])).toMatchObject({ ok: false, reason: 'cycle' });
  });

  it('同一 run 的工作流步骤可转成共享计划，其他 run 的依赖不被静默丢弃', () => {
    const plan = dependencyStepsFromWorkflow([
      { id: 'wstep-a', actor_id: 'dev', depends_on: [], group_chat_run_id: 'run_dep_1',
        attempts: [{ attempt: 1, actor_id: 'dev', status: 'completed' }] },
      { id: 'wstep-b', actor_id: 'test', depends_on: ['wstep-a'], group_chat_run_id: 'run_dep_1' },
      { id: 'wstep-other', actor_id: 'doc', depends_on: [], group_chat_run_id: 'run_other' },
    ], { runId: 'run_dep_1' });
    expect(plan.map((step) => step.step_id)).toEqual(['wstep-a', 'wstep-b']);
    expect(plan[0].latest_attempt?.status).toBe('completed');
    expect(plan[1].depends_on).toEqual(['wstep-a']);

    const foreign = dependencyStepsFromWorkflow([
      { id: 'wstep-a', actor_id: 'dev', depends_on: ['wstep-other'], group_chat_run_id: 'run_dep_1' },
    ], { runId: 'run_dep_1' });
    expect(validateDependencySteps(foreign, { foreignStepIds: ['wstep-other'] }))
      .toEqual({ ok: false, reason: 'cross_task_reference', detail: 'wstep-a<-wstep-other' });
  });
});
