/**
 * Q3-Backend B2 seam tests: one dependency admission result is shared by
 * group and personal routes, replays keep the prior plan, and the order
 * detector no longer treats ordinary 先…后 prose as a dependency directive.
 */
import { describe, expect, it } from 'vitest';
import {
  admitSubmissionDependencies, requestsDependencyPlan,
} from '../../../../src/main/features/group_chat/dependency-admission';
import {
  refineSubmissionRouteDecision, submissionRouteDecisionMatches,
} from '../../../../src/main/features/group_chat/submission-decision';
import type { PlannedDependencyStep } from '../../../../src/main/features/group_chat/dependency-plan';

const roster = [
  { agent_id: 'dev', name: '开发' },
  { agent_id: 'test', name: '测试' },
  { agent_id: 'doc', name: '文档' },
];

describe('Q3-B2 › dependency admission', () => {
  it('uses the shared planner for a reversed mention order (business order wins)', () => {
    const admitted = admitSubmissionDependencies({
      taskId: 'run-q3-reverse',
      text: '先让测试验证，再让开发修复',
      selectedAgentIds: ['dev', 'test'],
      roster,
    });
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) throw new Error('expected admitted plan');
    expect(admitted.selectedAgentIds).toEqual(['test', 'dev']);
    expect(admitted.requiresSequential).toBe(true);
    expect(admitted.steps.find(step => step.agent_id === 'dev')!.depends_on)
      .toEqual([admitted.steps.find(step => step.agent_id === 'test')!.step_id]);
  });

  it('keeps independent branches independent', () => {
    const admitted = admitSubmissionDependencies({
      taskId: 'run-q3-branches',
      text: '先让开发修复导出，再让测试验证，各自检查',
      selectedAgentIds: ['dev', 'test'],
      roster,
    });
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) throw new Error('expected admitted plan');
    expect(admitted.steps.every(step => step.depends_on.length === 0)).toBe(true);
    expect(admitted.requiresSequential).toBe(false);
  });

  it('replay reuses the prior stable steps without asking the text again', () => {
    const prior: PlannedDependencyStep[] = [
      { step_id: 'dplan-run-q3-replay-dev', agent_id: 'dev', depends_on: [], required_inputs: [] },
      {
        step_id: 'dplan-run-q3-replay-test', agent_id: 'test',
        depends_on: ['dplan-run-q3-replay-dev'], required_inputs: ['result'],
      },
    ];
    const admitted = admitSubmissionDependencies({
      taskId: 'run-q3-replay',
      text: '不再包含任何顺序词',
      selectedAgentIds: ['dev', 'test'],
      roster,
      priorSteps: prior,
    });
    expect(admitted).toEqual({
      ok: true,
      steps: prior,
      selectedAgentIds: ['dev', 'test'],
      requiresSequential: true,
    });
  });

  it('rejects a prior step for a revoked/unknown executor or an invalid graph', () => {
    const prior: PlannedDependencyStep[] = [{
      step_id: 'dplan-run-q3-bad-dev', agent_id: 'ghost', depends_on: [], required_inputs: [],
    }];
    expect(admitSubmissionDependencies({
      taskId: 'run-q3-bad', text: '', selectedAgentIds: ['dev'], roster, priorSteps: prior,
    })).toEqual({ ok: false, reason: 'invalid_plan' });
    expect(admitSubmissionDependencies({
      taskId: 'run-q3-bad-cycle', text: '', selectedAgentIds: ['dev', 'test'], roster,
      priorSteps: [
        { step_id: 'a', agent_id: 'dev', depends_on: ['b'], required_inputs: ['result'] },
        { step_id: 'b', agent_id: 'test', depends_on: ['a'], required_inputs: ['result'] },
      ],
    })).toEqual({ ok: false, reason: 'invalid_plan' });
  });

  it('detector tightening keeps ordinary 先…后 prose out of dependency planning', () => {
    expect(requestsDependencyPlan('先看一下后端返回结果')).toBe(false);
    expect(requestsDependencyPlan('先放后台处理')).toBe(false);
    expect(requestsDependencyPlan('先让开发修复导出，再让测试验证')).toBe(true);
    expect(requestsDependencyPlan('修复导出，再让测试验证')).toBe(true);
  });
});

describe('Q3-B1 › frozen route decision replay', () => {
  const base = {
    state: 'decided' as const,
    generation: 'route_q3gen',
    started_at: '2026-12-23T00:00:00.000Z',
    decided_at: '2026-12-23T00:00:01.000Z',
    recipients: ['dev', 'test'],
    input_version: 'fp',
    requires_sequential: true,
    scope_version: 'scope',
  };

  it('matches only the same payload, recipient order, owner and scope version', () => {
    const expected = { payloadHash: 'fp', recipients: ['dev', 'test'], requiresSequential: true, scopeVersion: 'scope' };
    expect(submissionRouteDecisionMatches(base, expected)).toBe(true);
    expect(submissionRouteDecisionMatches({ ...base, recipients: ['test', 'dev'] }, expected)).toBe(false);
    expect(submissionRouteDecisionMatches({ ...base, input_version: 'other' }, expected)).toBe(false);
    expect(submissionRouteDecisionMatches({ ...base, scope_version: 'next' }, expected)).toBe(false);
    expect(submissionRouteDecisionMatches({ ...base, state: 'started' }, expected)).toBe(false);
  });

  it('refines only the recipient plan while preserving the original generation', () => {
    const refined = refineSubmissionRouteDecision(base, {
      payloadHash: 'fp', recipients: ['test', 'dev'], requiresSequential: true, scopeVersion: 'scope',
    }, [
      { step_id: 's-test', agent_id: 'test', depends_on: [], required_inputs: [] },
      { step_id: 's-dev', agent_id: 'dev', depends_on: ['s-test'], required_inputs: ['result'] },
    ]);
    expect(refined).toMatchObject({
      state: 'decided', generation: 'route_q3gen', started_at: base.started_at,
      recipients: ['test', 'dev'], input_version: 'fp', requires_sequential: true, scope_version: 'scope',
    });
    expect(refined.steps?.map(step => step.agent_id)).toEqual(['test', 'dev']);
    expect(refined.steps?.[1].depends_on).toEqual(['s-test']);
  });
});
