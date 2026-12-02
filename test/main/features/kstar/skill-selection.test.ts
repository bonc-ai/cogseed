import { describe, expect, it } from 'vitest';
import {
  decideBindingReuse,
  describeAuthorizationVersion,
  selectSkill,
  type SkillSelectionContext,
} from '../../../../src/main/features/kstar/skill-selection';

const PIN = {
  skillId: 'stock-inout',
  revisionId: 'rev-7',
  manifestHash: 'a'.repeat(64),
  contractRef: 'ontology.inventory',
  contractVersion: '2026-11-01.3',
  predictorVersion: 'predictor-v2',
};

function authorization(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    source: 'existing_nightly',
    capture: {
      enabled: true,
      autoApproval: true,
      executionPolicy: 'nightly',
      grantEpoch: '11111111-1111-4111-8111-111111111111',
      grantedAt: '2026-11-01T00:00:00.000Z',
      policyVersion: 2,
    },
    readOnlyProjection: true,
    automaticBackground: { allowed: true, reasons: [] },
    permanentWrite: { allowed: false, reasons: ['source_not_admitted'] },
    ...overrides,
  };
}

function context(overrides: Partial<SkillSelectionContext> = {}): SkillSelectionContext {
  return {
    taskText: '把今天的库存出入库差异核对一遍',
    situationSummary: '库存台账与出入库单据',
    admittedSources: ['skill', 'ontology'],
    authorization: authorization(),
    grantedCapabilities: ['file.read'],
    policyVersion: 'policy-1',
    taskRevision: 'rev-1',
    ...overrides,
  };
}

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    skillId: 'stock-inout',
    sourceHome: 'skill',
    score: 10,
    applicableWhen: ['库存出入库'],
    forbiddenWhen: ['薪资核算'],
    requiredCapabilities: ['file.read'],
    executionEntry: 'run_skill',
    knowledgeState: 'verified',
    pin: { ...PIN },
    permission: 'granted',
    sourceAdmitted: true,
    ...overrides,
  };
}

function select(
  candidates: unknown[],
  contextOverrides: Partial<SkillSelectionContext> = {},
  snapshotOverrides: Record<string, unknown> = {},
) {
  return selectSkill({
    context: context(contextOverrides),
    snapshot: { outcome: 'ok', candidates, ...snapshotOverrides },
  });
}

describe('skill selection statuses', () => {
  it('returns matched with a usable pinned match', () => {
    const result = select([candidate()]);
    expect(result.status).toBe('matched');
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({
      skillId: 'stock-inout',
      revisionId: 'rev-7',
      reusable: true,
      sourceHome: 'skill',
    });
    expect(result.matches[0].pin).toEqual(PIN);
  });

  it('returns empty only for a genuinely empty candidate set', () => {
    const result = select([]);
    expect(result.status).toBe('empty');
    expect(result.reasonCode).toBe('no_candidates');
  });

  it('never folds a denied or failed query into empty', () => {
    expect(select([], {}, { outcome: 'denied', deniedSources: ['ontology'], reasonCode: 'no_scope' }).status)
      .toBe('denied');
    expect(select([], {}, { outcome: 'unavailable' }).status).toBe('unavailable');
    expect(select([], {}, { outcome: 'failed' }).status).toBe('unavailable');
  });

  it('reports uninterpretable when the query does not label its outcome', () => {
    const result = selectSkill({
      context: context(),
      snapshot: { candidates: [] } as never,
    });
    expect(result.status).toBe('uninterpretable');
    expect(result.reasonCode).toBe('query_outcome_missing');
  });

  it('treats an unreadable authorization as denied, not empty', () => {
    for (const authorizationView of [
      null,
      { ...authorization(), capture: null },
      { ...authorization(), readOnlyProjection: false },
      { ...authorization(), schemaVersion: 2 },
    ]) {
      const result = select([candidate()], { authorization: authorizationView as never });
      expect(result.status).toBe('denied');
    }
  });

  it('denies when the host did not report which sources are admitted', () => {
    const result = select([candidate()], { admittedSources: undefined as never });
    expect(result.status).toBe('denied');
    expect(result.reasonCode).toBe('source_admission_unknown');
  });
});

describe('hard filters run before ranking', () => {
  it('filters forbidden scope even when that candidate scores highest', () => {
    const result = select([
      candidate({ skillId: 'high-score-forbidden', score: 100, forbiddenWhen: ['库存出入库'] }),
      candidate({ skillId: 'stock-inout', score: 10 }),
    ]);
    expect(result.status).toBe('matched');
    expect(result.matches.map(match => match.skillId)).toEqual(['stock-inout']);
    expect(result.excluded.some(entry => entry.reasonCode === 'scope_forbidden')).toBe(true);
  });

  it('requires a recorded applicable condition instead of treating absence as unlimited', () => {
    // A candidate with no recorded applicableWhen cannot be evaluated for
    // scope. That is an uninterpretable source shape, not a genuine empty
    // result: the caller still takes the ordinary path, but the reason names
    // the data gap instead of pretending applicability was evaluated.
    const result = select([candidate({ applicableWhen: [] })]);
    expect(result.matches).toEqual([]);
    expect(result.status).toBe('uninterpretable');
    expect(result.reasonCode).toBe('candidates_uninterpretable');
    expect(result.excluded.some(entry => entry.reasonCode === 'scope_not_recorded')).toBe(true);
  });

  it('excludes a scope mismatch but keeps a real empty result distinct from unavailable', () => {
    const result = select([candidate({ applicableWhen: ['合同审批'] })]);
    expect(result.status).toBe('empty');
    expect(result.matches).toEqual([]);
  });

  it('reports unavailable when the capability or execution entry is missing', () => {
    expect(select([candidate({ requiredCapabilities: ['shell.exec'] })]).status).toBe('unavailable');
    expect(select([candidate({ executionEntry: '' })]).status).toBe('unavailable');
  });

  it('denies an ungranted skill or an unknown permission', () => {
    expect(select([candidate()], { grantedSkillIds: [] }).status).toBe('denied');
    expect(select([candidate()], { grantedSkillIds: ['other'] }).status).toBe('denied');
    expect(select([candidate({ permission: 'unknown' })]).status).toBe('denied');
    expect(select([candidate({ sourceAdmitted: false })]).status).toBe('denied');
  });
});

describe('pins and knowledge state', () => {
  it('offers unverified candidates as ordinary-path hints with no pin', () => {
    const result = select([candidate({ knowledgeState: 'candidate' })]);
    expect(result.status).toBe('empty');
    expect(result.matches).toEqual([]);
    expect(result.ordinaryPathHints).toHaveLength(1);
    expect(result.ordinaryPathHints[0]).toMatchObject({
      skillId: 'stock-inout',
      reusable: false,
      reasonCode: 'knowledge_state_unverified',
    });
    expect(result.ordinaryPathHints[0]).not.toHaveProperty('pin');
  });

  it('rejects an incomplete or mutable pin instead of repairing it from current', () => {
    // A scope-decided sibling keeps the overall result a real empty answer, so
    // the pin rejection is visible as an exclusion rather than as a shape error.
    const scopeRejected = candidate({ skillId: 'other-skill', applicableWhen: ['合同审批'] });

    const incomplete = select([candidate({ pin: { ...PIN, contractVersion: '' } }), scopeRejected]);
    expect(incomplete.matches).toEqual([]);
    expect(incomplete.status).toBe('empty');
    expect(incomplete.excluded.some(entry => entry.reasonCode === 'skill_pin_incomplete')).toBe(true);

    const mutable = select([candidate({ pin: { ...PIN, revisionId: 'current' } }), scopeRejected]);
    expect(mutable.matches).toEqual([]);
    expect(mutable.excluded.some(entry => entry.reasonCode === 'skill_pin_not_immutable')).toBe(true);

    const missing = select([candidate({ pin: undefined }), scopeRejected]);
    expect(missing.matches).toEqual([]);
    expect(missing.excluded.some(entry => entry.reasonCode === 'skill_pin_missing')).toBe(true);
  });

  it('ranks deterministically when scores tie', () => {
    const result = select([
      candidate({ skillId: 'beta-skill' }),
      candidate({ skillId: 'alpha-skill' }),
    ]);
    expect(result.matches.map(match => match.skillId)).toEqual(['alpha-skill', 'beta-skill']);
    const again = select([
      candidate({ skillId: 'alpha-skill' }),
      candidate({ skillId: 'beta-skill' }),
    ]);
    expect(again.matches.map(match => match.skillId)).toEqual(['alpha-skill', 'beta-skill']);
  });
});

describe('binding reuse', () => {
  const binding = { kind: 'skill_reuse', pin: PIN };

  it('reuses a still-valid binding instead of re-selecting every round', () => {
    const decision = decideBindingReuse({
      binding,
      bindingValid: true,
      bound: { taskRevision: 'rev-1', authorizationVersion: 'v1', policyVersion: 'policy-1' },
      current: { taskRevision: 'rev-1', authorizationVersion: 'v1', policyVersion: 'policy-1' },
    });
    expect(decision).toEqual({ reuse: true, reselect: false, reasonCode: 'binding_reused' });
  });

  it('re-selects when the task revision, authorization or policy changed', () => {
    const base = {
      binding,
      bindingValid: true,
      bound: { taskRevision: 'rev-1', authorizationVersion: 'v1', policyVersion: 'policy-1' },
    };
    expect(decideBindingReuse({
      ...base, current: { taskRevision: 'rev-2', authorizationVersion: 'v1', policyVersion: 'policy-1' },
    }).reasonCode).toBe('task_revision_changed');
    expect(decideBindingReuse({
      ...base, current: { taskRevision: 'rev-1', authorizationVersion: 'v2', policyVersion: 'policy-1' },
    }).reasonCode).toBe('authorization_changed');
    expect(decideBindingReuse({
      ...base, current: { taskRevision: 'rev-1', authorizationVersion: 'v1', policyVersion: 'policy-2' },
    }).reasonCode).toBe('policy_changed');
  });

  it('never treats a missing version as unchanged', () => {
    const decision = decideBindingReuse({
      binding,
      bindingValid: true,
      bound: { taskRevision: 'rev-1', authorizationVersion: 'v1', policyVersion: 'policy-1' },
      current: { taskRevision: 'rev-1', policyVersion: 'policy-1' },
    });
    expect(decision.reuse).toBe(false);
    expect(decision.reasonCode).toBe('version_missing');
    expect(decision.missingVersions).toEqual(['authorizationVersion']);
  });

  it('invalidates a binding whose pinned copies no longer resolve, and an unvalidated pin', () => {
    expect(decideBindingReuse({
      binding,
      bindingValid: false,
      bound: { taskRevision: 'rev-1', authorizationVersion: 'v1', policyVersion: 'p' },
      current: { taskRevision: 'rev-1', authorizationVersion: 'v1', policyVersion: 'p' },
    }).reasonCode).toBe('binding_invalid');

    const unvalidated = decideBindingReuse({ binding: { kind: 'skill_reuse', pin: { ...PIN, manifestHash: '' } } });
    expect(unvalidated.reasonCode).toBe('binding_invalid');
  });

  it('reuses an ordinary binding without claiming a skill identity', () => {
    const decision = decideBindingReuse({
      binding: { kind: 'ordinary' },
      bound: { taskRevision: 'rev-1', authorizationVersion: 'v1', policyVersion: 'p' },
      current: { taskRevision: 'rev-1', authorizationVersion: 'v1', policyVersion: 'p' },
    });
    expect(decision).toMatchObject({ reuse: true, reasonCode: 'ordinary_binding_reused' });
  });

  it('reports no binding separately from an invalid one', () => {
    expect(decideBindingReuse({}).reasonCode).toBe('no_binding');
  });

  it('derives an authorization version that changes with the grant', () => {
    const version = describeAuthorizationVersion(authorization());
    expect(version).toContain('enabled');
    expect(describeAuthorizationVersion(authorization({
      capture: { ...authorization().capture, grantEpoch: '22222222-2222-4222-8222-222222222222' },
    }))).not.toBe(version);
    expect(describeAuthorizationVersion(null)).toBeNull();
  });
});
