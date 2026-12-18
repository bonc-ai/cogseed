import { describe, expect, it } from 'vitest';

import { serializeEvent } from '../../../../src/main/features/product_analytics/types';

const base = {
  schema_version: 1,
  event_id: 'evt-1',
  root_run_id: 'run-1',
  occurred_at: '2026-11-10T08:00:00.000Z',
  trigger_kind: 'user',
  entry_kind: 'conversation',
  collection_policy_version: 'policy-v1',
};

const started = { ...base, event_kind: 'root_run_started', asset_availability_state: 'available', asset_available_count: 3 };

const terminal = {
  ...base,
  event_kind: 'root_run_terminal',
  outcome: 'success',
  completion_kind: 'user_visible_result',
  adoption_summary: { state: 'complete', ontology_count: 1, ability_asset_count: 0, unverified_count: 0, evidence_profile_version: 's6-adoption-v1' },
};

describe('事件序列化（fail-closed）', () => {
  it('接受两个合法事件', () => {
    expect(serializeEvent(started).ok).toBe(true);
    expect(serializeEvent(terminal).ok).toBe(true);
  });

  it('拒收账号与会话标识', () => {
    expect(serializeEvent({ ...started, account_id: 'u1' })).toEqual({ ok: false, code: 'S6_SCHEMA_FIELD_FORBIDDEN', field: '/account_id' });
  });

  it('拒收嵌套的资产标识', () => {
    const result = serializeEvent({ ...terminal, adoption_summary: { ...terminal.adoption_summary, asset_id: 'aa-1' } });
    expect(result).toMatchObject({ ok: false, code: 'S6_SCHEMA_FIELD_FORBIDDEN' });
  });

  it('阶段二字段出现即拒收，不静默忽略', () => {
    const result = serializeEvent({ ...terminal, turn_count: 3 });
    expect(result).toEqual({ ok: false, code: 'S6_SCHEMA_FIELD_NOT_IN_PHASE', field: '/turn_count' });
  });

  it('missing 状态带计数时拒收', () => {
    const result = serializeEvent({
      ...terminal,
      adoption_summary: { state: 'missing', ontology_count: 0, evidence_profile_version: 's6-adoption-v1' },
    });
    expect(result).toMatchObject({ ok: false, code: 'S6_SCHEMA_COUNT_ABSENT_WHEN_MISSING' });
  });

  it('complete 状态缺计数时拒收', () => {
    const result = serializeEvent({ ...terminal, adoption_summary: { state: 'complete', evidence_profile_version: 's6-adoption-v1' } });
    expect(result).toMatchObject({ ok: false, code: 'S6_SCHEMA_STATE_COUNT_INCONSISTENT' });
  });

  it('成功但缺 completion_kind 时拒收', () => {
    const { completion_kind: _drop, ...withoutKind } = terminal;
    // 契约 v1.1 §6.5：success 缺 completion_kind 是必填缺失，不是组合矛盾。
    expect(serializeEvent(withoutKind)).toMatchObject({ ok: false, code: 'S6_REQUIRED_FIELD_MISSING' });
  });

  it('失败码只认六值闭集，且只在 failure 时允许', () => {
    const failed = { ...terminal, outcome: 'failure', failure_code: 'model_failed' };
    delete (failed as Record<string, unknown>).completion_kind;
    expect(serializeEvent(failed).ok).toBe(true);
    expect(serializeEvent({ ...failed, failure_code: 'oops' })).toMatchObject({ ok: false, code: 'S6_ENUM_INVALID' });
    // 契约 v1.1 §6.5：非 failure 带 failure_code 属枚举与组合矛盾。
    expect(serializeEvent({ ...terminal, failure_code: 'task_failed' })).toMatchObject({ ok: false, code: 'S6_ENUM_INVALID' });
  });

  it('可用性未知时不得带条数', () => {
    const result = serializeEvent({ ...started, asset_availability_state: 'unknown' });
    expect(result).toMatchObject({ ok: false });
  });
});
