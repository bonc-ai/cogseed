/**
 * Host-side script eval runner. The only execution path is the repository's
 * skill runner (`bin/run-skill.cjs`); no eval case may spawn an arbitrary CLI.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const MAX_OUTPUT = 1_024 * 1_024;

export async function runSkillScriptEval(input: {
  userId: string;
  skillId: string;
  script: string;
  args?: string[];
  cwd?: string;
  /** Candidate skill tree to execute from (proposal confirmed dir); never the live tree. */
  skillDir?: string;
  timeoutMs?: number;
}): Promise<{ code: number; stdout: string; stderr: string }> {
  const root = process.env.COGSEED_PC_DIR || path.resolve(__dirname, '../../../..');
  const runner = path.join(root, 'bin', 'run-skill.cjs');
  const cwd = input.cwd || fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-skill-eval-'));
  const timeoutMs = Math.max(1_000, Math.min(input.timeoutMs || 120_000, 120_000));
  const args = [runner, input.skillId, input.script, '--', ...(input.args || [])];
  return await new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        COGSEED_UID: input.userId,
        COGSEED_PC_DIR: root,
        ...(input.skillDir ? { COGSEED_RUN_SKILL_DIR: path.resolve(input.skillDir) } : {}),
        ...(process.env.COGSEED_WORKSPACE_ROOT ? { COGSEED_WORKSPACE_ROOT: process.env.COGSEED_WORKSPACE_ROOT } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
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
}
