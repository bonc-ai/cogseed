import { describe, expect, it } from 'vitest';

import {
  LEGACY_HOME_ALIASES,
  RETIRED_HOME_IDS,
  canonicalHomeOrNull,
  isCanonicalHome,
  isRetiredHome,
  resolveHome,
} from '../../../../src/main/features/cognition_kernel/home-aliases';
import { normalizeCognitionStoreDocument, normalizeHomeRegistry, validateHomeRegistry } from '../../../../src/main/features/cognition_kernel/object-model';
import { buildDelta, validateDelta } from '../../../../src/main/features/cognition_kernel/delta';

describe('cognition_kernel/home-aliases — 7 家到两家的唯一换算点', () => {
  it('旧 7 家全部有归宿：可写家归一，退役家显式标记', () => {
    expect(LEGACY_HOME_ALIASES).toEqual({
      cognition: 'ontology',
      personal_fact: 'ontology',
      rule: 'ontology',
      template: 'skill',
      method: 'skill',
      experience: 'retired',
      task_local: 'retired',
    });
    expect(RETIRED_HOME_IDS.sort()).toEqual(['experience', 'task_local']);
    expect(resolveHome('personal_fact')).toBe('ontology');
    expect(resolveHome('template')).toBe('skill');
    expect(resolveHome('experience')).toBe('retired');
    expect(resolveHome('unknown_custom')).toBeUndefined();
    expect(isCanonicalHome('ontology')).toBe(true);
    expect(isCanonicalHome('cognition')).toBe(false);
    expect(canonicalHomeOrNull('rule')).toBe('ontology');
    expect(canonicalHomeOrNull('task_local')).toBeNull();
  });

  it('持久化 7 家读入归一为两家；退役家丢弃、自定义家保留', () => {
    const homes = normalizeHomeRegistry([
      { home: 'cognition', label: '认知', pool: 'recall', store: { kind: 'assertion' } },
      { home: 'personal_fact', label: '关于我', pool: 'ontology', store: { kind: 'assertion' } },
      { home: 'rule', label: '规则', pool: 'recall', store: { kind: 'rule' } },
      { home: 'template', label: '模板', pool: 'recall', store: { kind: 'bundle', bundleKind: 'template' } },
      { home: 'method', label: '方法', pool: 'recall', store: { kind: 'bundle', bundleKind: 'method' } },
      { home: 'task_local', label: '任务事实', pool: 'task_local' },
      { home: 'experience', label: '经验', pool: 'experience' },
      { home: 'contact', label: '联系人', pool: 'ontology', store: { kind: 'assertion' } },
    ]);
    expect(homes.map((entry) => entry.home)).toEqual(['ontology', 'skill', 'contact']);
    expect(homes.find((entry) => entry.home === 'ontology')?.stores?.map((shape) => shape.kind)).toEqual(['assertion', 'rule']);
    expect(homes.find((entry) => entry.home === 'skill')?.store).toBeUndefined();
    expect(validateHomeRegistry(homes)).toEqual({ ok: true });
  });

  it('读侧对象 home 归一；退役/未知保留原串不丢对象', () => {
    const doc = normalizeCognitionStoreDocument({
      schemaVersion: 1,
      objects: {
        a: { id: 'a', kind: 'assertion', home: 'personal_fact', title: 't', statement: 's' },
        b: { id: 'b', kind: 'rule', home: 'rule', title: 't', statement: 's' },
        c: { id: 'c', kind: 'assertion', home: 'task_local', title: 't', statement: 's' },
      },
    });
    expect(doc.objects.a.home).toBe('ontology');
    expect(doc.objects.b.home).toBe('ontology');
    expect(doc.objects.c.home).toBe('task_local');
  });

  it('delta：旧 home 归一后放行，退役 home 明确拒绝', () => {
    const legacy = buildDelta({
      op: 'add', target: { home: 'template' as never }, origin: 'user', after: '周报模板',
      status: 'applied', evidenceRefs: [{ kind: 'user_input', id: 'u1' }],
    });
    const checked = validateDelta(legacy, new Set(['ontology', 'skill']));
    expect(checked.ok).toBe(true);
    if (checked.ok) expect(checked.delta.target.home).toBe('skill');

    const retired = buildDelta({
      op: 'add', target: { home: 'task_local' as never }, origin: 'user', after: '临时事实',
      status: 'applied', evidenceRefs: [{ kind: 'user_input', id: 'u1' }],
    });
    const rejected = validateDelta(retired, new Set(['ontology', 'skill']));
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.reason).toContain('退役');
  });
});
