import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { validateSkillPackageFiles } from '../../../../src/main/features/skills/package-builder';

const dir = path.join(__dirname, '../../../../src/main/features/skill_evolution/templates/ppt-visual-design');

function files() {
  const out: Array<{ path: string; content: string }> = [];
  const walk = (root: string) => {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      const full = path.join(root, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push({ path: path.relative(dir, full).split(path.sep).join('/'), content: fs.readFileSync(full, 'utf8') });
    }
  };
  walk(dir);
  return out;
}

describe('ppt-visual-design package', () => {
  it('is a complete package with executable eval cases', () => {
    const verdict = validateSkillPackageFiles(files());
    expect(verdict.ok).toBe(true);
    const skill = files().find((file) => file.path === 'SKILL.md')?.content || '';
    expect(skill).toContain('run-skill.cjs');
    expect(skill).not.toMatch(/python\s+scripts\//);
  });
});
