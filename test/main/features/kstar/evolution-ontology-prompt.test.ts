import { describe, expect, it } from 'vitest';
import { buildOntologyEvolutionSystemPrompt } from '../../../../src/main/features/kstar/evolution-ontology';
import { parseOntologyFormationProposal } from '../../../../src/main/features/recall/ontology-formation';
import { emptyOntologyDocument } from '../../../../src/main/features/cognition/ontology/model';

describe('ontology evolution proposal contract', () => {
  it('asks for the flat proposal the parser actually accepts', () => {
    const prompt = buildOntologyEvolutionSystemPrompt();
    for (const key of ['"reason"', '"evidence"', '"actions"', '"refs"', '"identityEvidence"']) {
      expect(prompt).toContain(key);
    }
    expect(prompt).not.toContain('proposalVersion');
    expect(prompt).not.toContain('"explanation"');
    expect(prompt).not.toContain('ontologyChanges');
    expect(prompt).not.toContain('"proposals"');
  });

  it('rejects the envelope shape and accepts the flat shape', () => {
    const doc = emptyOntologyDocument('user-ontology-prompt-test');
    const envelope = parseOntologyFormationProposal(doc, 'candidate-prompt-test', {
      proposalVersion: 2,
      explanation: { description: 'x' },
      ontologyChanges: { reason: 'r', evidence: ['e'], actions: [], refs: [], identityEvidence: [] },
    }, '', undefined, 'ontology');
    expect(envelope?.blockedReasons).toContain('invalid_ontology_proposal');

    const flat = parseOntologyFormationProposal(doc, 'candidate-prompt-test', {
      reason: 'r', evidence: ['e'], actions: [], refs: [], identityEvidence: [],
    }, '', undefined, 'ontology');
    expect(flat?.blockedReasons).toEqual([]);
  });
});
