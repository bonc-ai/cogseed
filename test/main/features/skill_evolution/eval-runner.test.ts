import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  readRawSkillEvalCaseCount,
  readSkillEvalCases,
  runSkillEvals,
} from '../../../../src/main/features/skill_evolution/eval-runner';
import {
  buildEvalEnv,
  resolveEvalPcRoot,
} from '../../../../src/main/features/skill_evolution/eval-script-runner';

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

  it('does not starve script cases appended after 12 prompt cases', () => {
    const cases = [
      ...Array.from({ length: 12 }, (_, i) => ({
        id: `p-${i + 1}`, kind: 'prompt', input: `输入${i}`, expected: `输出${i}`,
      })),
      { id: 'reg-script-1', kind: 'script', script: 'calc', args: ['0'], expectExit: 0 },
    ];
    const dir = seedSkill(cases);
    expect(readRawSkillEvalCaseCount(dir)).toBe(13);
    expect(readSkillEvalCases(dir, { kind: 'script' }).map((c) => c.id)).toEqual(['reg-script-1']);
    expect(readSkillEvalCases(dir).some((c) => c.id === 'reg-script-1')).toBe(true);
  });

  it('resolves app.asar.unpacked in packaged Electron and merges bundled runtime env while scrubbing secrets', () => {
    const prevPcDir = process.env.COGSEED_PC_DIR;
    const prevBundledPy = process.env.COGSEED_BUNDLED_PYTHON;
    const prevSecret = process.env.EVAL_RUNNER_TEST_API_KEY;
    const prevEduseed = process.env.EDUSEED_TEST_TOKEN;
    try {
      delete process.env.COGSEED_PC_DIR;
      const fakeAsar = path.join(root, 'Resources', 'app.asar');
      const fakeUnpacked = path.join(root, 'Resources', 'app.asar.unpacked');
      fs.mkdirSync(path.join(fakeUnpacked, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(fakeUnpacked, 'bin', 'run-skill.cjs'), '// stub\n', 'utf8');
      expect(resolveEvalPcRoot(fakeAsar)).toBe(fakeUnpacked);

      // Dev path without app.asar stays unchanged
      const devRoot = path.join(root, 'dev-pc');
      expect(resolveEvalPcRoot(devRoot)).toBe(devRoot);

      // Bundled python & venv root are merged while secrets remain scrubbed
      const fakePy = path.join(root, 'fake-python3');
      fs.writeFileSync(fakePy, '#!/bin/sh\n', 'utf8');
      process.env.COGSEED_BUNDLED_PYTHON = fakePy;
      process.env.EVAL_RUNNER_TEST_API_KEY = 'sk-should-be-stripped';
      process.env.EDUSEED_TEST_TOKEN = 'eduseed-should-be-stripped';
      const env = buildEvalEnv({ userId: 'u-eval', root: fakeUnpacked, skillDir: root });
      expect(env.COGSEED_PYTHON).toBe(fakePy);
      expect(env.COGSEED_VENV_ROOT).toBeTruthy();
      expect(env.PYTHONIOENCODING).toBe('utf-8');
      expect(env.PYTHONUTF8).toBe('1');
      expect(env.EVAL_RUNNER_TEST_API_KEY).toBeUndefined();
      expect(env.EDUSEED_TEST_TOKEN).toBeUndefined();
    } finally {
      if (prevPcDir === undefined) delete process.env.COGSEED_PC_DIR;
      else process.env.COGSEED_PC_DIR = prevPcDir;
      if (prevBundledPy === undefined) delete process.env.COGSEED_BUNDLED_PYTHON;
      else process.env.COGSEED_BUNDLED_PYTHON = prevBundledPy;
      if (prevSecret === undefined) delete process.env.EVAL_RUNNER_TEST_API_KEY;
      else process.env.EVAL_RUNNER_TEST_API_KEY = prevSecret;
      if (prevEduseed === undefined) delete process.env.EDUSEED_TEST_TOKEN;
      else process.env.EDUSEED_TEST_TOKEN = prevEduseed;
    }
  });

  it('hardens Windows app.asar.unpacked resolution and Path casing without duplicate shadowed keys', () => {
    const prevPcDir = process.env.COGSEED_PC_DIR;
    try {
      delete process.env.COGSEED_PC_DIR;
      const winAsar = 'C:\\Program Files\\CogSeed\\resources\\app.asar';
      const winUnpacked = 'C:\\Program Files\\CogSeed\\resources\\app.asar.unpacked';
      const checked: string[] = [];
      const resolved = resolveEvalPcRoot(winAsar, (p) => {
        checked.push(p);
        return p === `${winUnpacked}\\bin\\run-skill.cjs`;
      });
      expect(resolved).toBe(winUnpacked);
      expect(checked).toEqual([`${winUnpacked}\\bin\\run-skill.cjs`]);

      // Nested dist subpath under Windows app.asar also remaps cleanly
      const winNested = 'C:\\Program Files\\CogSeed\\resources\\app.asar\\dist\\main';
      const winNestedUnpacked = 'C:\\Program Files\\CogSeed\\resources\\app.asar.unpacked\\dist\\main';
      expect(
        resolveEvalPcRoot(winNested, (p) => p === `${winNestedUnpacked}\\bin\\run-skill.cjs`),
      ).toBe(winNestedUnpacked);

      // Already-unpacked Windows path must never be double-replaced to app.asar.unpacked.unpacked
      expect(resolveEvalPcRoot(winUnpacked, () => true)).toBe(winUnpacked);

      // Windows Path casing is updated in place without creating a duplicate shadowed PATH key
      const winEnv = buildEvalEnv({
        userId: 'u-win',
        root: winUnpacked,
        platform: 'win32',
        baseEnv: {
          Path: 'C:\\Windows\\System32;C:\\Python312',
          SYSTEMROOT: 'C:\\Windows',
          TEST_API_KEY: 'sk-scrub',
        },
        runtimePathEntries: ['C:\\CogSeed\\runtime\\python', 'c:\\python312'],
      });
      expect(winEnv.Path).toBe('C:\\CogSeed\\runtime\\python;C:\\Windows\\System32;C:\\Python312');
      expect(winEnv.PATH).toBeUndefined();
      expect(winEnv.PYTHONIOENCODING).toBe('utf-8');
      expect(winEnv.PYTHONUTF8).toBe('1');
      expect(winEnv.TEST_API_KEY).toBeUndefined();

      // Pre-existing duplicate Path + PATH keys on Windows are consolidated cleanly
      const consolidatedEnv = buildEvalEnv({
        userId: 'u-win',
        root: winUnpacked,
        platform: 'win32',
        baseEnv: {
          Path: 'C:\\Windows\\System32',
          PATH: 'C:\\Tools',
        },
        runtimePathEntries: ['C:\\CogSeed\\runtime\\python'],
      });
      expect(consolidatedEnv.Path).toBe('C:\\CogSeed\\runtime\\python;C:\\Windows\\System32;C:\\Tools');
      expect(consolidatedEnv.PATH).toBeUndefined();
    } finally {
      if (prevPcDir === undefined) delete process.env.COGSEED_PC_DIR;
      else process.env.COGSEED_PC_DIR = prevPcDir;
    }
  });
});
