import { describe, expect, it } from 'vitest';

import { summarizeAdoption } from '../../../../src/main/features/product_analytics/adoption-summary';

const base = {
  ontologyQueryRefs: [] as Array<{ moduleId: string; recordId: string; recordVersion: number }>,
  ontologyUsage: [] as Array<{ moduleId: string; recordId: string; recordVersion: number }>,
  appliedReceipts: [] as Array<{ assetId: string; assetVersion: string }>,
  otherReceipts: [] as Array<{ assetId: string; assetVersion: string; status: string }>,
  resultReadable: true,
};

function injection(assetId: string, version = 'v1', boundary: 'real' | 'degraded' = 'real') {
  return { assetId, assetVersion: version, status: 'injected' as const, boundary };
}

function applied(assetId: string, version = 'v1') {
  return { assetId, assetVersion: version };
}

function other(assetId: string, status: 'contradicted' | 'available_no_opportunity' | 'considered_not_applicable' | 'usage_unknown', version = 'v1') {
  return { assetId, assetVersion: version, status };
}

describe('采用三态闭环', () => {
  it('能力资产没有回执时落无法判定，而不是没算上', () => {
    const closure = summarizeAdoption({ ...base, injections: [injection('aa-1')] });
    expect(closure).toEqual({ state: 'complete', counts: { ontology_count: 0, ability_asset_count: 0, unverified_count: 1 } });
  });

  it('已采用回执（来自 canonical 入口）计入用上', () => {
    const closure = summarizeAdoption({ ...base, injections: [injection('aa-1')], appliedReceipts: [applied('aa-1')] });
    expect(closure.state).toBe('complete');
    if (closure.state !== 'complete') return;
    expect(closure.counts.ability_asset_count).toBe(1);
    expect(closure.counts.unverified_count).toBe(0);
  });

  it('明确没有机会不算用上，也不算无法判定', () => {
    const closure = summarizeAdoption({
      ...base,
      injections: [injection('aa-1')],
      otherReceipts: [other('aa-1', 'available_no_opportunity')],
    });
    expect(closure.state).toBe('complete');
    if (closure.state !== 'complete') return;
    expect(closure.counts).toEqual({ ontology_count: 0, ability_asset_count: 0, unverified_count: 0 });
  });

  it('版本漂移落无法判定', () => {
    const closure = summarizeAdoption({
      ...base,
      injections: [injection('aa-1', 'v2')],
      appliedReceipts: [applied('aa-1', 'v3')],
    });
    expect(closure.state).toBe('complete');
    if (closure.state !== 'complete') return;
    expect(closure.counts.ability_asset_count).toBe(0);
    expect(closure.counts.unverified_count).toBe(1);
  });

  it('采用与被否定并存时判冲突，不出计数', () => {
    const closure = summarizeAdoption({
      ...base,
      injections: [injection('aa-1')],
      appliedReceipts: [applied('aa-1')],
      otherReceipts: [other('aa-1', 'contradicted')],
    });
    expect(closure).toEqual({ state: 'conflict' });
  });

  it('产出读不到时整条落 missing，不用 0 冒充', () => {
    const closure = summarizeAdoption({ ...base, resultReadable: false, injections: [injection('aa-1')] });
    expect(closure).toEqual({ state: 'missing' });
  });

  it('经验条目与遗留画像镜像不进能力资产判定域', () => {
    const closure = summarizeAdoption({ ...base, injections: [injection('exp-1'), injection('onto-9')] });
    expect(closure).toEqual({ state: 'complete', counts: { ontology_count: 0, ability_asset_count: 0, unverified_count: 1 } });
  });

  it('本体查询带入并引用才算用上，只查询未引用算没算上', () => {
    const closure = summarizeAdoption({
      ...base,
      injections: [],
      ontologyQueryRefs: [
        { moduleId: 'm1', recordId: 'r1', recordVersion: 1 },
        { moduleId: 'm1', recordId: 'r2', recordVersion: 2 },
      ],
      ontologyUsage: [{ moduleId: 'm1', recordId: 'r1', recordVersion: 1 }],
    });
    expect(closure.state).toBe('complete');
    if (closure.state !== 'complete') return;
    expect(closure.counts.ontology_count).toBe(1);
    expect(closure.counts.unverified_count).toBe(0);
  });

  it('本体只经投影带入时无法判定，即使产出引用了它', () => {
    const closure = summarizeAdoption({
      ...base,
      injections: [injection('onto-9')],
      ontologyQueryRefs: [],
      ontologyUsage: [{ moduleId: 'm1', recordId: 'r9', recordVersion: 1 }],
    });
    expect(closure.state).toBe('complete');
    if (closure.state !== 'complete') return;
    expect(closure.counts.ontology_count).toBe(0);
    expect(closure.counts.unverified_count).toBe(1);
  });
});
