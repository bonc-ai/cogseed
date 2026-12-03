import { describe, expect, it } from 'vitest';

import { normalizeStoredKstarKnowledge, parseKstarForecastEnvelope } from '../../../../../src/main/features/cogseed_runtime/kernel/kstar-forecast';

describe('kernel/kstar-forecast — 可验证预测封套', () => {
  const action = { action: '写周报', expectedTools: ['write_file'], expectedResult: '周报文件落盘', acceptanceSignals: ['文件存在'] };

  it('接受合法封套并补齐默认序列/工具/信号', () => {
    const parsed = parseKstarForecastEnvelope({
      actions: [action],
      knowledge: { basis: 'read', refs: [{ kind: 'ontology', id: 'rule-weekly-report', version: '3' }] },
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.envelope.actions[0]).toMatchObject({
        sequence: 0, action: '写周报', expectedTools: ['write_file'],
        expectedActors: [], expectedResult: '周报文件落盘', acceptanceSignals: ['文件存在'],
      });
      expect(parsed.envelope.knowledge).toEqual({
        basis: 'read', refs: [{ kind: 'ontology', id: 'rule-weekly-report', version: '3' }],
      });
    }
  });

  it('允许声明“不需要持久知识”和“查过为空”', () => {
    const none = parseKstarForecastEnvelope({ actions: [action], knowledge: { basis: 'not_applicable' } });
    expect(none.ok).toBe(true);
    if (none.ok) expect(none.envelope.knowledge).toEqual({ basis: 'not_applicable', refs: [] });

    const empty = parseKstarForecastEnvelope({
      actions: [action], knowledge: { basis: 'checked_empty', query: 'KSTAR', returned: 0 },
    });
    expect(empty.ok).toBe(true);
    if (empty.ok) expect(empty.envelope.knowledge).toEqual({ basis: 'checked_empty', refs: [], query: 'KSTAR', returned: 0 });
  });

  it('拒绝空 actions、越界字段和未知键', () => {
    expect(parseKstarForecastEnvelope({ actions: [], knowledge: { basis: 'not_applicable', refs: [] } }).ok).toBe(false);
    expect(parseKstarForecastEnvelope({ actions: [{ ...action, extra: 1 }], knowledge: { basis: 'not_applicable', refs: [] } }).ok).toBe(false);
    expect(parseKstarForecastEnvelope({ actions: [{ ...action, action: '' }], knowledge: { basis: 'not_applicable', refs: [] } }).ok).toBe(false);
    expect(parseKstarForecastEnvelope({ actions: Array.from({ length: 9 }, () => action), knowledge: { basis: 'not_applicable', refs: [] } }).ok).toBe(false);
  });

  it('knowledge 三态必须自洽', () => {
    expect(parseKstarForecastEnvelope({ actions: [action] }).ok).toBe(false);
    expect(parseKstarForecastEnvelope({ actions: [action], knowledge: { basis: 'read', refs: [] } }).ok).toBe(false);
    expect(parseKstarForecastEnvelope({ actions: [action], knowledge: { basis: 'read', refs: [{ kind: 'ontology', id: 'r1' }], query: 'x' } }).ok).toBe(false);
    expect(parseKstarForecastEnvelope({ actions: [action], knowledge: { basis: 'checked_empty', refs: [] } }).ok).toBe(false);
    expect(parseKstarForecastEnvelope({ actions: [action], knowledge: { basis: 'checked_empty', refs: [], query: 'x', returned: 2 } }).ok).toBe(false);
    expect(parseKstarForecastEnvelope({ actions: [action], knowledge: { basis: 'not_applicable', refs: [{ kind: 'ontology', id: 'r1' }] } }).ok).toBe(false);
    expect(parseKstarForecastEnvelope({ actions: [action], knowledge: { basis: 'not_applicable', refs: [], query: 'x' } }).ok).toBe(false);
    expect(parseKstarForecastEnvelope({ actions: [action], knowledge: { basis: 'asset', refs: [] } }).ok).toBe(false);
  });

  it('旧快照的 none 两态规范化为三态', () => {
    expect(normalizeStoredKstarKnowledge({ refs: [], none: true, note: 'checked' }))
      .toEqual({ basis: 'not_applicable', refs: [], note: 'checked' });
    expect(normalizeStoredKstarKnowledge({ refs: [{ kind: 'ontology', id: 'r1' }], none: false }))
      .toEqual({ basis: 'read', refs: [{ kind: 'ontology', id: 'r1' }] });
  });
});
