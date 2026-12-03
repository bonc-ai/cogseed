import { describe, expect, it } from 'vitest';
import { buildSkillPackageFiles, validateSkillPackageFiles } from '../../../../src/main/features/skills/package-builder';

describe('skill package builder', () => {
  it('builds the required Level-A file set with eval cases', () => {
    const files = buildSkillPackageFiles({
      skillId: 'ppt-visual-design',
      title: 'PPT visual design',
      description: 'Build a light, high-design presentation deck.',
      body: '## Workflow\n\n1. Plan the narrative.\n2. Build the deck.\n3. Verify and deliver PDF/PNG.',
      evalCases: [{ id: 'smoke', kind: 'prompt', input: 'Make a PPT', expected: 'A deck with shapes' }],
    });
    const verdict = validateSkillPackageFiles(files);
    expect(verdict.ok).toBe(true);
    expect(files.some((file) => file.path === 'SKILL.md')).toBe(true);
    expect(files.some((file) => file.path === 'evals/evals.json')).toBe(true);
  });

  it('rejects a package with no executable eval case', () => {
    const files = buildSkillPackageFiles({
      skillId: 'empty-skill',
      title: 'Empty',
      description: 'No cases.',
      body: 'Do nothing.',
    });
    expect(validateSkillPackageFiles(files).ok).toBe(false);
  });
});
