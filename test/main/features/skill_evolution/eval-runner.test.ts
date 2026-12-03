import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { runSkillEvals } from '../../../../src/main/features/skill_evolution/eval-runner';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-skill-eval-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function seedSkill(cases: unknown[]): string {
  const dir = path.join(root, 'alpha-skill');
  fs.mkdirSync(path.join(dir, 'evals'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: "alpha-skill"\n---\n\n# Alpha\n\n正文。\n');
  fs.writeFileSync(path.join(dir, 'evals', 'evals.json'), JSON.stringify({ cases }));
  return dir;
}

const okCase = { id: 'c1', input: '输入', expected: '输出' };

describe('skill evolution eval runner', () => {
  it('passes only when the model says every case passed', async () => {
    const dir = seedSkill([okCase]);
    const passed = await runSkillEvals({
      userId: 'u-eval', skillId: 'alpha-skill', dir,
      runModel: async () => JSON.stringify({ passed: true, reason: 'all good' }),
    });
    expect(passed).toMatchObject({ status: 'passed', cases: 1 });

    const failed = await runSkillEvals({
      userId: 'u-eval', skillId: 'alpha-skill', dir,
      runModel: async () => JSON.stringify({ passed: false, reason: 'case c1 failed' }),
    });
    expect(failed).toMatchObject({ status: 'failed', cases: 1 });
  });

  it('does not treat a malformed verdict as passing', async () => {
    const dir = seedSkill([okCase]);
    const result = await runSkillEvals({
      userId: 'u-eval', skillId: 'alpha-skill', dir,
      runModel: async () => 'not json',
    });
    expect(result.status).toBe('failed');
  });

  it('reports not_executable without executable cases', async () => {
    const dir = seedSkill([{ id: 'boundary', kind: 'negative', expected: 'refuse' }]);
    const result = await runSkillEvals({
      userId: 'u-eval', skillId: 'alpha-skill', dir,
      runModel: async () => JSON.stringify({ passed: true }),
    });
    expect(result).toMatchObject({ status: 'not_executable', cases: 0 });
  });

  it('reports unavailable when the eval model cannot answer', async () => {
    const dir = seedSkill([okCase]);
    const result = await runSkillEvals({
      userId: 'u-eval', skillId: 'alpha-skill', dir,
      runModel: async () => { throw new Error('model offline'); },
    });
    expect(result).toMatchObject({ status: 'unavailable', cases: 1 });
  });

  it('runs script cases against the candidate directory, not the live skill', async () => {
    const dir = seedSkill([{ id: 's1', kind: 'script', script: 'only_in_candidate', expectExit: 0 }]);
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'scripts', 'only_in_candidate.py'), 'print("ok")\n');
    const result = await runSkillEvals({ userId: 'u-eval', skillId: 'alpha-skill', dir });
    expect(result).toMatchObject({ status: 'passed', cases: 1 });
  });

  it('caps the number of cases sent to the model', async () => {
    const dir = seedSkill(Array.from({ length: 7 }, (_, index) => ({
      id: `c${index}`, input: `输入${index}`, expected: `输出${index}`,
    })));
    let sent = 0;
    const result = await runSkillEvals({
      userId: 'u-eval', skillId: 'alpha-skill', dir,
      runModel: async (input) => {
        sent = (JSON.parse(input.message) as { cases: unknown[] }).cases.length;
        return JSON.stringify({ passed: true });
      },
    });
    expect(result).toMatchObject({ status: 'passed', cases: 7 });
    expect(sent).toBe(7);
  });
});
