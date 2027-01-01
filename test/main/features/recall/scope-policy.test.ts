import { describe, expect, it } from 'vitest';
import { isAssetScopeAllowed } from '../../../../src/main/features/cognition/scope-policy';

describe('recall scope policy gate', () => {
  it('allows everything when no policy is present', () => {
    expect(isAssetScopeAllowed(undefined, {})).toBe(true);
  });

  it('matches purposeTags against the projection purpose', () => {
    const policy = { purposeTags: ['review'] };
    expect(isAssetScopeAllowed(policy, { purpose: 'Review OAuth callback' })).toBe(true);
    expect(isAssetScopeAllowed(policy, { purpose: 'Plan database migration' })).toBe(false);
  });

  it('requires a workspace when workspaceIds or projectIds restrict', () => {
    expect(isAssetScopeAllowed({ workspaceIds: ['workspace-a'] }, { workspaceId: 'workspace-a' })).toBe(true);
    expect(isAssetScopeAllowed({ workspaceIds: ['workspace-a'] }, { workspaceId: 'workspace-b' })).toBe(false);
    expect(isAssetScopeAllowed({ workspaceIds: ['workspace-a'] }, {})).toBe(false);
    expect(isAssetScopeAllowed({ projectIds: ['project-x'] }, { projectId: 'project-x' })).toBe(true);
    expect(isAssetScopeAllowed({ projectIds: ['project-x'] }, { projectId: 'project-y' })).toBe(false);
  });

  it('enforces conversationKinds fail-closed when the kind is unknown', () => {
    const policy = { conversationKinds: ['normal'] };
    expect(isAssetScopeAllowed(policy, { conversationKind: 'normal' })).toBe(true);
    expect(isAssetScopeAllowed(policy, { conversationKind: 'gconv' })).toBe(false);
    expect(isAssetScopeAllowed(policy, {})).toBe(false);
  });

  it('matches scope tokens as whole words only (shared with asset.scope)', () => {
    const policy = { purposeTags: ['review'] };
    expect(isAssetScopeAllowed(policy, { purpose: 'Use frozen OAuth review knowledge' })).toBe(true);
    expect(isAssetScopeAllowed(policy, { purpose: 'reviewing the callback flow' })).toBe(false);
    expect(isAssetScopeAllowed(policy, { purpose: 'Research plan' })).toBe(false);
    expect(isAssetScopeAllowed(policy, { purpose: '做 review 检查' })).toBe(true);
  });

  it('fails closed when a restricted conversation kind is unknown', () => {
    const policy = { conversationKinds: ['normal'] };
    expect(isAssetScopeAllowed(policy, { conversationKind: 'normal' })).toBe(true);
    expect(isAssetScopeAllowed(policy, { conversationKind: 'gconv' })).toBe(false);
    expect(isAssetScopeAllowed(policy, {})).toBe(false);
  });

  it('enforces agent, role, project and file dimensions with fail-closed semantics', () => {
    const policy = {
      agentIds: ['agent-a'],
      roleIds: ['reviewer'],
      projectIds: ['project-a'],
      fileKinds: ['pdf', 'docx'],
    };
    expect(isAssetScopeAllowed(policy, {
      agentId: 'agent-a', roleId: 'reviewer', projectId: 'project-a', fileKinds: ['pdf'],
    })).toBe(true);
    expect(isAssetScopeAllowed(policy, {
      agentId: 'agent-a', roleId: 'reviewer', projectId: 'project-a', fileKinds: ['pdf', 'image'],
    })).toBe(false);
    expect(isAssetScopeAllowed(policy, {
      agentId: 'agent-a', projectId: 'project-a', fileKinds: ['pdf'],
    })).toBe(false);
  });

  it('combines dimensions with AND semantics', () => {
    const policy = { purposeTags: ['review'], workspaceIds: ['workspace-a'], conversationKinds: ['normal'] };
    expect(isAssetScopeAllowed(policy, {
      purpose: 'Review', workspaceId: 'workspace-a', conversationKind: 'normal',
    })).toBe(true);
    expect(isAssetScopeAllowed(policy, {
      purpose: 'Review', workspaceId: 'workspace-b', conversationKind: 'normal',
    })).toBe(false);
    expect(isAssetScopeAllowed(policy, {
      purpose: 'Build', workspaceId: 'workspace-a', conversationKind: 'normal',
    })).toBe(false);
  });

  it('treats empty projection allowlists as deny-all at runtime', () => {
    const context = {
      purpose: 'Review',
      workspaceId: 'workspace-a',
      conversationKind: 'normal',
    };
    for (const field of ['purposeTags', 'workspaceIds', 'projectIds', 'conversationKinds'] as const) {
      expect(isAssetScopeAllowed({ [field]: [] }, context)).toBe(false);
    }
    expect(isAssetScopeAllowed(
      { conversationKinds: [] },
      {},
    )).toBe(false);
  });
});

import {
  normalizeAbilityAssetScopePolicy,
} from '../../../../src/main/features/cognition/scope-policy';

describe('作用域白名单的三态', () => {
  it('缺失 = 没有限制', () => {
    expect(normalizeAbilityAssetScopePolicy(undefined)).toBeUndefined();
    // 整个 policy 对象存在但没写 agentIds，也算这一项没设限。
    expect(normalizeAbilityAssetScopePolicy({ purposeTags: ['review'] }))
      .toEqual({ purposeTags: ['review'] });
  });

  it('空数组 = 明确一个都不允许，不许塌成「没有限制」', () => {
    // 这是权限语义：塌了之后过滤方只能二选一，放行会外发本该拦死的资产，
    // 拦死会让所有没设限的资产一起失效。
    expect(normalizeAbilityAssetScopePolicy({ agentIds: [] })).toEqual({ agentIds: [] });
    const policy = normalizeAbilityAssetScopePolicy({ agentIds: [], purposeTags: ['review'] });
    expect(policy!.agentIds).toEqual([]);
    expect(policy!.agentIds).not.toBeUndefined();
  });

  it('非空 = 只允许列出的这些', () => {
    expect(normalizeAbilityAssetScopePolicy({ agentIds: ['ag-a', 'ag-b'] }))
      .toEqual({ agentIds: ['ag-a', 'ag-b'] });
  });

  it('三态在同一个 policy 里可以并存，互不干扰', () => {
    const policy = normalizeAbilityAssetScopePolicy({
      agentIds: [],
      roleIds: ['role-a'],
    })!;
    expect(policy.agentIds).toEqual([]);       // 一个 Agent 都不给
    expect(policy.roleIds).toEqual(['role-a']); // 只给这个角色
    expect(policy.projectIds).toBeUndefined();  // 不限项目
  });

  it('每个白名单字段都适用同一套三态，不只 agentIds', () => {
    for (const field of ['purposeTags', 'roleIds', 'projectIds', 'workspaceIds', 'conversationKinds', 'fileKinds']) {
      const policy = normalizeAbilityAssetScopePolicy({ [field]: [] })!;
      expect(policy[field as keyof typeof policy]).toEqual([]);
    }
  });

  it('空 policy 对象仍然是 undefined——一个字段都没写就是没设过策略', () => {
    expect(normalizeAbilityAssetScopePolicy({})).toBeUndefined();
  });

  it('去重、去空白，越界与非法 id 一律拒绝', () => {
    expect(normalizeAbilityAssetScopePolicy({ agentIds: ['ag-a', '  ag-a  ', 'ag-b'] }))
      .toEqual({ agentIds: ['ag-a', 'ag-b'] });
    expect(() => normalizeAbilityAssetScopePolicy({ agentIds: ['../escape'] }))
      .toThrow('invalid ability asset scope policy agentIds');
    expect(() => normalizeAbilityAssetScopePolicy({ agentIds: Array.from({ length: 51 }, (_, i) => `ag-${i}`) }))
      .toThrow('invalid ability asset scope policy agentIds');
    expect(() => normalizeAbilityAssetScopePolicy({ unknownField: ['x'] }))
      .toThrow('invalid ability asset scope policy');
  });
});

import { scopeIncludes } from '../../../../src/main/features/cognition/scope-policy';

describe('scopeIncludes general 通配（2026-08-17 KSTAR 收敛 spec P0）', () => {
  it('general scope 匹配任意 purpose——KSTAR purpose=review 不再排空 general 资产', () => {
    // 实机 72% 资产 scope=general；KSTAR 投影 purpose 硬编码 'review'，
    // 旧行为 scopeIncludes('general','review')=false → 36% 投影为空。
    expect(scopeIncludes('general', 'review')).toBe(true);
    expect(scopeIncludes('general', 'code')).toBe(true);
    expect(scopeIncludes('general', '写一份城市资料')).toBe(true);
  });

  it('specific scope 仍按原语义匹配', () => {
    expect(scopeIncludes('review', 'review')).toBe(true);
    expect(scopeIncludes('review', 'code')).toBe(false);
    expect(scopeIncludes('report,general', 'review')).toBe(true); // general 在列表中即通配
    expect(scopeIncludes('*', 'anything')).toBe(true);
  });
});

describe('scope 受控词表与软归一（A 轨道 2026-09-13）', () => {
  it('词表五词精确识别（大小写不敏感）', async () => {
    const { isRecallScopeTerm } = await import('../../../../src/main/features/cognition/scope-policy');
    for (const term of ['general', 'report', 'code', 'review', 'product', 'Review', 'GENERAL']) {
      expect(isRecallScopeTerm(term)).toBe(true);
    }
    expect(isRecallScopeTerm('用户全局画像')).toBe(false);
    expect(isRecallScopeTerm('review,project')).toBe(false);
    expect(isRecallScopeTerm('')).toBe(false);
  });

  it('明确的全局语义归一为 general；词表词幂等返回；归不了的返回 null 保留原文', async () => {
    const { normalizeAssetScopeValue } = await import('../../../../src/main/features/cognition/scope-policy');
    // 实机存量两条病灶原文（proj-a3ae7e6a3646 omittedRefs=scope_mismatch）
    expect(normalizeAssetScopeValue('用户全局画像')).toBe('general');
    expect(normalizeAssetScopeValue('该用户的身份与沟通定位（跨会话稳定）')).toBe('general');
    expect(normalizeAssetScopeValue('Global')).toBe('general');
    expect(normalizeAssetScopeValue('personal')).toBe('personal');
    // 词表词幂等
    expect(normalizeAssetScopeValue('general')).toBe('general');
    expect(normalizeAssetScopeValue('Review')).toBe('review');
    // 无法安全归一 → null（调用方保留原文，token 软匹配兜底）
    // 拍板⑤：个人身份/偏好语义归自己的档；"用户全局画像"仍是全局（跨会话画像）。
    expect(normalizeAssetScopeValue('个人偏好')).toBe('personal');
    expect(normalizeAssetScopeValue('用户偏好：不用比喻')).toBe('personal');
    expect(normalizeAssetScopeValue('仅产品工作空间')).toBeNull();
    expect(normalizeAssetScopeValue('review,project')).toBeNull();
    expect(normalizeAssetScopeValue('')).toBeNull();
  });
});

describe('原型任务范围的自由文本写入', () => {
  it('保留描述范围，只对明确的常用别名归一，禁止隐式扩展为全局', async () => {
    const { resolveScopeForAsset, scopeIncludes } = await import('../../../../src/main/features/cognition/scope-policy');
    const scope = '项目周报、风险核对与后续行动安排';
    expect(resolveScopeForAsset(scope)).toBe(scope);
    expect(resolveScopeForAsset('')).toBe('unspecified');
    expect(resolveScopeForAsset('跨任务通用')).toBe('general');
    expect(resolveScopeForAsset('报告与文档')).toBe('report');
    expect(resolveScopeForAsset('不跨任务通用的项目复盘')).not.toBe('general');
    expect(scopeIncludes('项目周报', '请编写项目周报')).toBe(true);
    expect(scopeIncludes('项目周报', '查询天气')).toBe(false);
  });
});
