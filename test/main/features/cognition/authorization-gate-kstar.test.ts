import { describe, expect, it } from 'vitest';
import { decideCrystallizationGate } from '../../../../src/main/features/cognition/authorization-gate';

describe('KSTAR crystallization gate', () => {
  it('requires confirmation for KSTAR-attested content with evidence', () => {
    expect(decideCrystallizationGate({
      domain: 'cognition', risk: 'low', hasEvidence: true, kstarAttested: true, structural: false,
    })).toMatchObject({ level: 'confirm' });
  });

  it('keeps one human confirmation for KSTAR structural changes', () => {
    expect(decideCrystallizationGate({
      domain: 'cognition', risk: 'low', hasEvidence: true, kstarAttested: true, structural: true,
    })).toMatchObject({ level: 'confirm' });
  });

  it('keeps high-risk KSTAR changes in confirmation even with evidence', () => {
    expect(decideCrystallizationGate({
      domain: 'cognition', risk: 'high', hasEvidence: true, kstarAttested: true,
    })).toMatchObject({ level: 'confirm' });
  });

  it('blocks high-risk KSTAR changes without evidence', () => {
    expect(decideCrystallizationGate({
      domain: 'cognition', risk: 'high', hasEvidence: false, kstarAttested: true,
    })).toMatchObject({ level: 'blocked' });
  });

  it('keeps non-KSTAR async backflow in confirmation', () => {
    expect(decideCrystallizationGate({
      domain: 'cognition', risk: 'low', hasEvidence: true, kstarAttested: false,
    })).toMatchObject({ level: 'confirm' });
  });
  it('preserves the existing explicit user instruction path', () => {
    expect(decideCrystallizationGate({ domain: 'cognition', userInstruction: true, risk: 'low', hasEvidence: true })).toMatchObject({ level: 'auto' });
  });

});
