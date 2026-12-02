import { describe, expect, it } from 'vitest';
import {
  activationAllowsReuse,
  buildKnowledgeProjection,
  describeActivation,
  knowledgeProjectionKey,
  projectionMatchesPin,
  resolveSkillBinding,
  type SkillBindingAvailability,
} from '../../../../src/main/features/kstar/skill-contract';
import type { SkillPin } from '../../../../src/main/features/kstar/execution-contract';

const PIN: SkillPin = {
  skillId: 'stock-inout',
  revisionId: 'rev-7',
  manifestHash: 'a'.repeat(64),
  contractRef: 'ontology.inventory',
  contractVersion: '2026-11-01.3',
  predictorVersion: 'predictor-v2',
};

function available(overrides: Partial<SkillBindingAvailability> = {}): SkillBindingAvailability {
  return {
    skillId: 'stock-inout',
    revisions: [{ revisionId: 'rev-7', manifestHash: 'a'.repeat(64), admitted: true }],
    contracts: [{ contractRef: 'ontology.inventory', contractVersion: '2026-11-01.3', active: true }],
    predictorVersions: ['predictor-v2'],
    ...overrides,
  };
}

describe('skill binding resolution', () => {
  it('resolves an exact pair and freezes it', () => {
    const result = resolveSkillBinding({ requested: PIN, available: available() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual(PIN);
    expect(Object.isFrozen(result.value)).toBe(true);
  });

  it('never falls back to the current revision when the pin is missing', () => {
    const result = resolveSkillBinding({
      requested: PIN,
      available: available({ revisions: [{ revisionId: 'rev-8', manifestHash: 'b'.repeat(64), admitted: true }] }),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('skill_revision_missing');
  });

  it('distinguishes a manifest mismatch from a missing contract', () => {
    const mismatch = resolveSkillBinding({
      requested: PIN,
      available: available({ revisions: [{ revisionId: 'rev-7', manifestHash: 'c'.repeat(64), admitted: true }] }),
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.code).toBe('manifest_mismatch');

    const noContract = resolveSkillBinding({
      requested: PIN,
      available: available({ contracts: [] }),
    });
    expect(noContract.ok).toBe(false);
    if (!noContract.ok) expect(noContract.code).toBe('contract_ref_missing');

    const oldContract = resolveSkillBinding({
      requested: PIN,
      available: available({ contracts: [{ contractRef: 'ontology.inventory', contractVersion: '2026-10-01.1', active: true }] }),
    });
    expect(oldContract.ok).toBe(false);
    if (!oldContract.ok) expect(oldContract.code).toBe('contract_version_missing');
  });

  it('refuses a partially committed upgrade and a mutated predictor', () => {
    const notAdmitted = resolveSkillBinding({
      requested: PIN,
      available: available({ revisions: [{ revisionId: 'rev-7', manifestHash: 'a'.repeat(64), admitted: false }] }),
    });
    expect(notAdmitted.ok).toBe(false);
    if (!notAdmitted.ok) expect(notAdmitted.code).toBe('activation_incomplete');

    const inactiveContract = resolveSkillBinding({
      requested: PIN,
      available: available({ contracts: [{ contractRef: 'ontology.inventory', contractVersion: '2026-11-01.3', active: false }] }),
    });
    expect(inactiveContract.ok).toBe(false);
    if (!inactiveContract.ok) expect(inactiveContract.code).toBe('contract_not_active');

    const predictor = resolveSkillBinding({ requested: PIN, available: available({ predictorVersions: ['predictor-v1'] }) });
    expect(predictor.ok).toBe(false);
    if (!predictor.ok) expect(predictor.code).toBe('predictor_version_mismatch');
  });

  it('rejects a requested pin for another skill or a self-reported "current"', () => {
    const otherSkill = resolveSkillBinding({ requested: { ...PIN, skillId: 'other-skill' }, available: available() });
    expect(otherSkill.ok).toBe(false);
    if (!otherSkill.ok) expect(otherSkill.code).toBe('skill_revision_missing');

    const mutable = resolveSkillBinding({ requested: { ...PIN, revisionId: 'latest' }, available: available() });
    expect(mutable.ok).toBe(false);
    if (!mutable.ok) expect(mutable.code).toBe('pin_invalid');
  });
});

describe('activation state', () => {
  it('requires both phases before reuse', () => {
    expect(describeActivation({}).state).toBe('program_pending');
    expect(describeActivation({
      program: { revisionId: 'rev-7', manifestHash: 'a'.repeat(64), writtenAt: '2026-11-10T00:00:00.000Z' },
    }).state).toBe('contract_pending');
    const partial = describeActivation({
      program: { revisionId: 'rev-7', manifestHash: 'a'.repeat(64), writtenAt: '2026-11-10T00:00:00.000Z' },
      contract: { contractRef: 'ontology.inventory', contractVersion: '2026-11-01.3', writtenAt: '2026-11-10T00:00:01.000Z' },
    });
    expect(partial.state).toBe('incomplete');
    expect(activationAllowsReuse(partial.state)).toBe(false);
  });

  it('allows reuse only after activation and after a rollback state is cleared', () => {
    const active = describeActivation({
      program: { revisionId: 'rev-7', manifestHash: 'a'.repeat(64), writtenAt: '2026-11-10T00:00:00.000Z' },
      contract: { contractRef: 'ontology.inventory', contractVersion: '2026-11-01.3', writtenAt: '2026-11-10T00:00:01.000Z' },
      activatedAt: '2026-11-10T00:00:02.000Z',
    });
    expect(active.state).toBe('active');
    expect(activationAllowsReuse(active.state)).toBe(true);

    const rolledBack = describeActivation({
      program: { revisionId: 'rev-7', manifestHash: 'a'.repeat(64), writtenAt: '2026-11-10T00:00:00.000Z' },
      contract: { contractRef: 'ontology.inventory', contractVersion: '2026-11-01.3', writtenAt: '2026-11-10T00:00:01.000Z' },
      activatedAt: '2026-11-10T00:00:02.000Z',
      rolledBackAt: '2026-11-10T01:00:00.000Z',
    });
    expect(rolledBack.state).toBe('rolled_back');
    expect(activationAllowsReuse(rolledBack.state)).toBe(false);
  });
});

describe('derived knowledge projection', () => {
  const source = {
    applicableWhen: ['inventory stock in/out tasks', '   '],
    forbiddenWhen: ['payroll'],
    knowledgeStates: ['verified'],
  };

  it('builds a deterministic, version-keyed projection that is not a body', () => {
    const first = buildKnowledgeProjection({ pin: PIN, source, derivedAt: '2026-11-10T08:00:00.000Z' });
    const second = buildKnowledgeProjection({ pin: PIN, source, derivedAt: '2026-11-10T08:00:00.000Z' });
    expect(first.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value).toEqual(first.value);
    expect(first.value.key).toBe(knowledgeProjectionKey(PIN));
    expect(first.value.summary.applicableWhen).toEqual(['inventory stock in/out tasks']);
    expect(first.value).not.toHaveProperty('body');
  });

  it('refuses to reuse a projection for a different pair', () => {
    const built = buildKnowledgeProjection({ pin: PIN, source, derivedAt: '2026-11-10T08:00:00.000Z' });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(projectionMatchesPin(built.value, PIN)).toBe(true);
    expect(projectionMatchesPin(built.value, { ...PIN, manifestHash: 'b'.repeat(64) })).toBe(false);
    expect(projectionMatchesPin(built.value, { ...PIN, contractVersion: '2026-11-02.0' })).toBe(false);
    expect(projectionMatchesPin(built.value, { ...PIN, predictorVersion: 'predictor-v3' })).toBe(false);
  });

  it('rejects an incomplete pin or an invalid derivation time', () => {
    expect(buildKnowledgeProjection({
      pin: { ...PIN, manifestHash: '' }, source, derivedAt: '2026-11-10T08:00:00.000Z',
    }).ok).toBe(false);
    expect(buildKnowledgeProjection({ pin: PIN, source, derivedAt: 'not-a-time' }).ok).toBe(false);
  });
});
