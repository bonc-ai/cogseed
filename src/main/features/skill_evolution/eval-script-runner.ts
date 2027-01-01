/**
 * Host-side script eval runner. The only execution path is the repository's
 * skill runner (`bin/run-skill.cjs`); no eval case may spawn an arbitrary CLI.
 *
 * When `skillDir` is supplied (the staged/confirmed candidate directory),
 * `COGSEED_RUN_SKILL_DIR` pins resolution strictly to that directory so evals
 * test the candidate code rather than the previously installed live copy.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { VENV_ROOT } from '../../paths';
import { bundledRuntimeEnv, bundledRuntimePathEntries } from '../../util/bundled-runtime';

const MAX_OUTPUT = 1_024 * 1_024;

const SENSITIVE_ENV_RE = /(?:^|_)(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|AUTH_KEY|CREDENTIAL)$/i;

export function resolveEvalPcRoot(
  defaultRoot = path.resolve(__dirname, '../../../..'),
  existsSync: (filePath: string) => boolean = fs.existsSync,
): string {
  if (process.env.COGSEED_PC_DIR) return process.env.COGSEED_PC_DIR;
  const unpacked = defaultRoot.replace(/(^|[\\/])app\.asar(?=$|[\\/])/, '$1app.asar.unpacked');
  if (unpacked !== defaultRoot) {
    const pathMod = unpacked.includes('\\') || /^[A-Za-z]:/.test(unpacked) ? path.win32 : path;
    if (existsSync(pathMod.join(unpacked, 'bin', 'run-skill.cjs'))) {
      return unpacked;
    }
  }
  return defaultRoot;
}

export function buildEvalEnv(input: {
  userId: string;
  root: string;
  skillDir?: string;
  stripSecrets?: boolean;
  /** Optional overrides for deterministic cross-platform unit tests. */
  platform?: NodeJS.Platform;
  baseEnv?: NodeJS.ProcessEnv;
  runtimePathEntries?: string[];
}): NodeJS.ProcessEnv {
  const stripSecrets = input.stripSecrets !== false;
  const platform = input.platform ?? process.platform;
  const isWin = platform === 'win32';
  const sourceEnv = input.baseEnv ?? process.env;
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (stripSecrets && SENSITIVE_ENV_RE.test(key)) continue;
    if (stripSecrets && /^EDUSEED_/i.test(key)) continue;
    env[key] = value;
  }
  for (const [key, value] of Object.entries(bundledRuntimeEnv())) {
    if (value === undefined) continue;
    if (stripSecrets && (SENSITIVE_ENV_RE.test(key) || /^EDUSEED_/i.test(key))) continue;
    env[key] = value;
  }
  const runtimePathEntries = input.runtimePathEntries ?? bundledRuntimePathEntries();
  if (runtimePathEntries.length) {
    const delimiter = isWin ? ';' : ':';
    const existingPathKeys = isWin
      ? Object.keys(env).filter((key) => /^path$/i.test(key))
      : ('PATH' in env ? ['PATH'] : []);
    const pathKey = existingPathKeys[0] || (isWin ? 'Path' : 'PATH');
    const existingPath = existingPathKeys
      .map((key) => env[key] || '')
      .filter(Boolean)
      .join(delimiter);
    const existingParts = existingPath.split(delimiter).filter(Boolean);
    const seen = new Set(existingParts.map((dir) => (isWin ? dir.toLowerCase() : dir)));
    const prepend: string[] = [];
    for (const dir of runtimePathEntries) {
      if (!dir) continue;
      const norm = isWin ? dir.toLowerCase() : dir;
      if (seen.has(norm)) continue;
      seen.add(norm);
      prepend.push(dir);
    }
    const merged = [...prepend, ...existingParts];
    for (const key of existingPathKeys) {
      if (key !== pathKey) delete env[key];
    }
    env[pathKey] = merged.join(delimiter);
  }
  env.ELECTRON_RUN_AS_NODE = '1';
  env.PYTHONIOENCODING = 'utf-8';
  env.PYTHONUTF8 = '1';
  env.COGSEED_UID = input.userId;
  env.COGSEED_PC_DIR = input.root;
  env.COGSEED_SKILL_EVAL_SANDBOX = '1';
  if (process.env.COGSEED_WORKSPACE_ROOT) {
    env.COGSEED_WORKSPACE_ROOT = process.env.COGSEED_WORKSPACE_ROOT;
  }
  env.COGSEED_VENV_ROOT = process.env.COGSEED_VENV_ROOT
    || (process.env.COGSEED_WORKSPACE_ROOT
      ? path.join(path.resolve(process.env.COGSEED_WORKSPACE_ROOT), 'venv')
      : VENV_ROOT);
  if (input.skillDir) {
    env.COGSEED_RUN_SKILL_DIR = path.resolve(input.skillDir);
  }
  return env;
}

export async function runSkillScriptEval(input: {
  userId: string;
  skillId: string;
  script: string;
  /** Concrete staged/candidate skill directory to execute against. */
  skillDir?: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  /** Strip credential-like env vars during sandbox eval (default: true). */
  stripSecrets?: boolean;
}): Promise<{ code: number; stdout: string; stderr: string }> {
  const root = resolveEvalPcRoot();
  const runner = path.join(root, 'bin', 'run-skill.cjs');
  const ownedCwd = !input.cwd;
  const cwd = input.cwd || fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-skill-eval-'));
  const timeoutMs = Math.max(1_000, Math.min(input.timeoutMs || 120_000, 120_000));
  const args = [runner, input.skillId, input.script, '--', ...(input.args || [])];
  try {
    return await new Promise((resolve) => {
      const child = spawn(process.execPath, args, {
        cwd,
        env: buildEvalEnv({
          userId: input.userId,
          root,
          skillDir: input.skillDir,
          stripSecrets: input.stripSecrets,
        }),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        stderr += '\neval timed out';
      }, timeoutMs);
      timer.unref?.();
      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < MAX_OUTPUT) stdout += chunk.toString('utf8').slice(0, MAX_OUTPUT - stdout.length);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_OUTPUT) stderr += chunk.toString('utf8').slice(0, MAX_OUTPUT - stderr.length);
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        resolve({ code: 1, stdout, stderr: `${stderr}\n${error.message}`.trim() });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr });
      });
    });
  } finally {
    if (ownedCwd) {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }
}
