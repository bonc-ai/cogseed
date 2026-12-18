/**
 * Which interpreter is allowed to adjudicate a scan.
 *
 * `pythonCandidates()` returns `[bundled?, 'python3']` and
 * `resolvePythonCandidates()` keeps every candidate whose PyYAML probe passes.
 * Both are then handed to `runGate`, which takes the first that succeeds (and,
 * on Windows only, retries the next one after a crash). The consequence is that
 * when the build's own interpreter cannot run the rules — a corrupt payload, a
 * missing vendor tree, a stripped runtime — the verdict silently moves to
 * whatever `python3` resolves to on `PATH`. That interpreter is not part of the
 * build: it is chosen by the environment, and the environment is exactly what an
 * attacker on the machine controls.
 *
 * These pin the boundary behaviourally with stand-in interpreters, because the
 * property under test is "which binary ran", not "what the fingerprint says":
 * one fake records that it was invoked, and the fixture asserts it never was.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let tmpDir: string;
let priorEnv: Record<string, string | undefined>;

/** A stand-in interpreter that records each non-probe invocation. */
function writeFakePython(file: string, outcome: 'pass' | 'blocked', marker?: string): string {
  const payload = JSON.stringify({ outcome, recommendation: 'ALLOW', score: 100, blocking_rules: [] });
  const body = marker
    ? `#!/bin/sh\nif [ "$1" = "-c" ]; then exit 0; fi\ntouch "${marker}"\n`
      + `printf '${payload}\\n'\n`
    : `#!/bin/sh\nif [ "$1" = "-c" ]; then exit 1; fi\nprintf '${payload}\\n'\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

function cleanSkill(): string {
  const dir = path.join(tmpDir, 'skill');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'),
    '---\nname: tidy\ndescription: Reformat pasted notes.\n---\n\nNormalizes punctuation.\n');
  return dir;
}

const ENV_KEYS = ['COGSEED_BUNDLED_PYTHON', 'COGSEED_PYTHON', 'PATH', 'COGSEED_GUARDRAIL_DIR'];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-interpreter-'));
  priorEnv = {};
  for (const key of ENV_KEYS) priorEnv[key] = process.env[key];
  vi.resetModules();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (priorEnv[key] === undefined) delete process.env[key];
    else process.env[key] = priorEnv[key];
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('scanner interpreter › the build decides who adjudicates', () => {
  // The fake interpreters are POSIX shell scripts; Windows cannot execute them.
  it.skipIf(process.platform === 'win32')('does not move the verdict to an environment interpreter when the bundled one cannot run the rules', async () => {
    // The bundled interpreter is present, but its probe fails (think: corrupt
    // payload). If the scanner then silently uses `python3` from PATH, an
    // environment binary decided the outcome.
    const marker = path.join(tmpDir, 'path-python-ran');
    const fakePathDir = path.join(tmpDir, 'fakebin');
    writeFakePython(path.join(fakePathDir, 'python3'), 'pass', marker);
    const bundled = writeFakePython(path.join(tmpDir, 'bundled-python'), 'blocked');

    process.env.COGSEED_BUNDLED_PYTHON = bundled;
    process.env.PATH = `${fakePathDir}${path.delimiter}${process.env.PATH || ''}`;

    const { scanSkillDir } = await import('../../../../src/main/features/security/sentry-adapter');
    const scan = await scanSkillDir(cleanSkill(), 'thirdparty');

    expect(scan.outcome).toBe('blocked');
    expect(fs.existsSync(marker)).toBe(false);
  }, 120_000);

  // Negative control for the residual: with no build-owned interpreter the
  // environment is the only source, and the scan must still work. Documented,
  // not hidden — the warning names the interpreter.
  it.skipIf(process.platform === 'win32')('falls back to the environment interpreter only when the build ships none', async () => {
    vi.doMock('../../../../src/main/util/bundled-runtime', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../../src/main/util/bundled-runtime')>()),
      bundledPythonExecutable: () => undefined,
    }));
    const marker = path.join(tmpDir, 'path-python-ran');
    const fakePathDir = path.join(tmpDir, 'fakebin');
    writeFakePython(path.join(fakePathDir, 'python3'), 'pass', marker);
    process.env.PATH = `${fakePathDir}${path.delimiter}${process.env.PATH || ''}`;
    delete process.env.COGSEED_BUNDLED_PYTHON;
    delete process.env.COGSEED_PYTHON;

    const { scanSkillDir } = await import('../../../../src/main/features/security/sentry-adapter');
    const scan = await scanSkillDir(cleanSkill(), 'thirdparty');

    expect(scan.outcome).toBe('pass');
    expect(fs.existsSync(marker)).toBe(true);

    vi.doUnmock('../../../../src/main/util/bundled-runtime');
  }, 120_000);
});
