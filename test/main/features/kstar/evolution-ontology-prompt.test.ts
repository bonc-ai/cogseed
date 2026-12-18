import { describe, expect, it } from 'vitest';
import { buildOntologyEvolutionSystemPrompt } from '../../../../src/main/features/kstar/evolution-ontology';
import { buildOntologyMdEvolutionPrompt } from '../../../../src/main/features/kstar/evolution-ontology-md';

describe('ontology evolution proposal contract', () => {
  it('delegates to the Markdown-first ONTOLOGY.md evolution prompt', () => {
    const prompt = buildOntologyEvolutionSystemPrompt();
    expect(prompt).toBe(buildOntologyMdEvolutionPrompt());
    expect(prompt).toContain('ONTOLOGY.md');
    expect(prompt).toContain('{"skip":true}');
    for (const key of ['"ontologyId"', '"summary"', '"evidence"', '"mutation"']) {
      expect(prompt).toContain(key);
    }
    for (const kind of ['"upsertRule"', '"deleteRule"', '"upsertEntity"', '"upsertConcept"']) {
      expect(prompt).toContain(kind);
    }
  });

  it('does not ask for retired 6-table command fields or envelope shapes', () => {
    const prompt = buildOntologyEvolutionSystemPrompt();
    for (const retired of [
      '"actions"',
      '"refs"',
      '"identityEvidence"',
      'proposalVersion',
      '"explanation"',
      'ontologyChanges',
      '"proposals"',
    ]) {
      expect(prompt).not.toContain(retired);
    }
  });
});
