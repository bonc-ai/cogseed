import { describe, expect, it } from 'vitest';

import { evaluateAssetRuntimeEligibility } from '../../../../src/main/features/cognition/runtime-eligibility';

const active = { status: 'active' as const, scope: 'review' };

describe('asset runtime gate', () => {
  // PRD 3.6：Candidate 禁止注入；User Confirmed / Unverified 仅在用户主动
  // 选择时使用；Transfer Verified 起才可默认注入。
  it('maps maturity to the PRD default-use contract', () => {
    const seed = evaluateAssetRuntimeEligibility({ ...active, maturity: 'seed' });
    expect(seed).toMatchObject({ eligible: true, mode: 'manual_only', usePolicy: 'prompt', defaultUsePolicy: 'never' });

    expect(evaluateAssetRuntimeEligibility({ ...active, maturity: 'bud' }))
      .toMatchObject({ eligible: true, mode: 'manual_only' });
    expect(evaluateAssetRuntimeEligibility({ ...active, maturity: 'transfer_validated' }))
      .toMatchObject({ eligible: true, mode: 'default_allowed' });
    expect(evaluateAssetRuntimeEligibility({ ...active, maturity: 'effectiveness_validated' }))
      .toMatchObject({ eligible: true, mode: 'preferred' });
  });

  // 默认带入必须同时满足共同默认策略和适用性，查阅与明确选用另判。
  it('requires the default-use contract as well as task fitness', () => {
    const bud = evaluateAssetRuntimeEligibility(
      { ...active, maturity: 'bud' },
      { silentDefaultInjection: true },
    );
    expect(bud.eligible).toBe(false);
    expect(bud.mode).toBe('blocked');
    expect(bud.reasons).toContain('maturity_below_default_use');

    expect(evaluateAssetRuntimeEligibility(
      { ...active, maturity: 'transfer_validated' },
      { silentDefaultInjection: true },
    ).eligible).toBe(true);

    // 未命中自由文本不等于证明不适用；成熟度门禁仍独立执行。
    const notApplicable = evaluateAssetRuntimeEligibility(
      { ...active, maturity: 'seed', applicableWhen: ['写代码'] },
      { silentDefaultInjection: true, taskText: '写一份城市资料' },
    );
    expect(notApplicable.eligible).toBe(false);
    expect(notApplicable.relevance).toBe('unknown');
    expect(notApplicable.reasons).toContain('maturity_below_default_use');
  });

  it('lets governance status veto any maturity', () => {
    for (const status of ['paused', 'archived', 'revoked', 'deleted', 'purged'] as const) {
      const result = evaluateAssetRuntimeEligibility({ ...active, status, maturity: 'effectiveness_validated' });
      expect(result.eligible).toBe(false);
      expect(result.reasons).toContain('status_not_active');
    }
  });

  it('stops using an asset whose source authorization was withdrawn', () => {
    const result = evaluateAssetRuntimeEligibility(
      { ...active, maturity: 'transfer_validated' },
      { sourceAvailable: false },
    );
    expect(result.reasons).toContain('source_unavailable');
  });

  // 禁止范围比适用范围强：命中即出局。
  it('lets a forbidden condition beat everything else', () => {
    const result = evaluateAssetRuntimeEligibility(
      { ...active, maturity: 'effectiveness_validated', forbiddenWhen: ['对外公开分享'] },
      { taskText: '准备对外公开分享的材料' },
    );
    expect(result.eligible).toBe(false);
    expect(result.reasons).toContain('forbidden_context');
  });

  it('six-node closure: leaves unmatched natural-language conditions unknown for semantic selection without inventing a match', () => {
    const asset = { ...active, maturity: 'transfer_validated' as const, applicableWhen: ['架构评审'] };
    expect(evaluateAssetRuntimeEligibility(asset, { silentDefaultInjection: true, taskText: '做一次架构评审' }).eligible).toBe(true);
    const offTopic = evaluateAssetRuntimeEligibility(asset, { silentDefaultInjection: true, taskText: '写周报' });
    expect(offTopic.eligible).toBe(true);
    expect(offTopic.relevance).toBe('unknown');
    expect(offTopic.reasons).not.toContain('not_applicable_context');
    // 人工挑选不受适用范围自动匹配的限制。
    expect(evaluateAssetRuntimeEligibility(asset, { taskText: '写周报' }).eligible).toBe(true);
  });

  // PRD 3.5 target_agents：声明了就只许这些 Agent 注入；没声明 = 没限制过。
  it('honours the target agent allow-list only when declared', () => {
    const asset = { ...active, maturity: 'transfer_validated' as const, targetAgents: ['agent-a'] };
    expect(evaluateAssetRuntimeEligibility(asset, { agentId: 'agent-a' }).eligible).toBe(true);
    expect(evaluateAssetRuntimeEligibility(asset).reasons).toContain('target_agent_not_allowed');
    const wrong = evaluateAssetRuntimeEligibility(asset, { agentId: 'agent-b' });
    expect(wrong.eligible).toBe(false);
    expect(wrong.reasons).toContain('target_agent_not_allowed');
    expect(evaluateAssetRuntimeEligibility({ ...active, maturity: 'transfer_validated' }, { agentId: 'agent-b' }).eligible).toBe(true);
  });

  it('applies structured scope policy through the same runtime gate', () => {
    const asset = {
      ...active,
      maturity: 'transfer_validated' as const,
      scopePolicy: { agentIds: ['agent-a'], projectIds: ['project-a'], fileKinds: ['pdf'] },
    };
    expect(evaluateAssetRuntimeEligibility(asset, {
      agentId: 'agent-a', projectId: 'project-a', fileKinds: ['pdf'],
    }).eligible).toBe(true);
    expect(evaluateAssetRuntimeEligibility(asset, {
      agentId: 'agent-a', projectId: 'project-a', fileKinds: ['pdf', 'image'],
    }).reasons).toContain('scope_mismatch');
    expect(evaluateAssetRuntimeEligibility(asset, {
      agentId: 'agent-a', fileKinds: ['pdf'],
    }).reasons).toContain('scope_mismatch');
  });

  it('reports every blocking reason at once instead of short-circuiting', () => {
    const result = evaluateAssetRuntimeEligibility(
      { ...active, status: 'paused', maturity: 'seed', forbiddenWhen: ['对外分享'] },
      { taskText: '对外分享用', sourceAvailable: false },
    );
    expect(result.reasons).toEqual(expect.arrayContaining([
      'status_not_active', 'source_unavailable', 'forbidden_context',
    ]));
  });

  it('keeps cross-scope no looser than same-scope', () => {
    const asset = { ...active, maturity: 'transfer_validated' as const };
    expect(evaluateAssetRuntimeEligibility(asset, { scope: 'review' }).mode).toBe('default_allowed');
    // 跨作用域仍需用户确认（crossScopeConfirmedAt）→ 不静默注入（适合度含作用域维度）。
    expect(evaluateAssetRuntimeEligibility(asset, { scope: 'other', silentDefaultInjection: true }).eligible).toBe(false);
    // 跨作用域确认允许明确使用，不能把 prompt 偷升成自动带入。
    expect(evaluateAssetRuntimeEligibility(
      { ...asset, crossScopeConfirmedAt: '2026-08-16T00:00:00.000Z' },
      { scope: 'other', silentDefaultInjection: true },
    ).eligible).toBe(false);
    expect(evaluateAssetRuntimeEligibility(
      { ...asset, crossScopeConfirmedAt: '2026-08-16T00:00:00.000Z' },
      { scope: 'other', operation: 'explicit_use' },
    ).eligible).toBe(true);
  });
});
