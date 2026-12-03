/**
 * 晋升前的技能用例检查：一次模型调用，对 staged 技能跑最多 5 条用例。
 *
 * 只判断「这批用例是否全部通过」；不执行脚本、不进 runtime 沙箱。没有可
 * 执行用例或没有可用模型时如实返回，自动晋升据此拒绝，人工晋升保留逃生口。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { createLogger } from '../../logger';
import { buildRunner } from '../../model/core-agent/runner';
import { hasConfiguredModel } from '../auth';
import { runSkillScriptEval } from './eval-script-runner';

const log = createLogger('skill.eval-runner');
const MAX_CASES = 12;
const MAX_CASE_CHARS = 2_000;
const MAX_BODY_CHARS = 16_000;
const CALL_TIMEOUT_MS = 30_000;

export type SkillEvalStatus = 'passed' | 'failed' | 'not_executable' | 'unavailable';

export interface SkillEvalResult {
  status: SkillEvalStatus;
  cases: number;
  reason?: string;
}

export type SkillEvalRunModel = (input: { systemPrompt: string; message: string }) => Promise<string>;

interface EvalCase {
  id: string;
  kind: 'prompt' | 'script';
  input?: string;
  expected?: string;
  script?: string;
  args?: string[];
  expectFile?: { path: string; minBytes?: number };
  expectExit?: number;
  expectJson?: Record<string, unknown>;
}

function readCases(dir: string): EvalCase[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'evals', 'evals.json'), 'utf8')) as { cases?: unknown };
    const cases = Array.isArray(parsed?.cases) ? parsed.cases : [];
    return cases.map((raw, index): EvalCase | null => {
      const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
      const id = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : `case-${index + 1}`;
      const kind = row.kind === 'script' ? 'script' : 'prompt';
      if (kind === 'script') {
        if (typeof row.script !== 'string' || !row.script.trim()) return null;
        return {
          id,
          kind,
          script: row.script.trim(),
          ...(Array.isArray(row.args) ? { args: row.args.map((arg) => String(arg)).slice(0, 20) } : {}),
          ...(row.expectFile && typeof row.expectFile === 'object' && !Array.isArray(row.expectFile)
            ? {
                expectFile: {
                  path: String((row.expectFile as Record<string, unknown>).path || ''),
                  ...(typeof (row.expectFile as Record<string, unknown>).minBytes === 'number'
                    ? { minBytes: Number((row.expectFile as Record<string, unknown>).minBytes) } : {}),
                },
              } : {}),
          ...(typeof row.expectExit === 'number' ? { expectExit: Number(row.expectExit) } : {}),
          ...(row.expectJson && typeof row.expectJson === 'object' && !Array.isArray(row.expectJson)
            ? { expectJson: row.expectJson as Record<string, unknown> } : {}),
        };
      }
      const input = typeof row.input === 'string' ? row.input.trim().slice(0, MAX_CASE_CHARS) : '';
      const expected = typeof (row.expected ?? row.expect) === 'string'
        ? String(row.expected ?? row.expect).trim().slice(0, MAX_CASE_CHARS)
        : '';
      return input && expected ? { id, kind, input, expected } : null;
    }).filter((row): row is EvalCase => Boolean(row)).slice(0, MAX_CASES);
  } catch {
    return [];
  }
}

function parseVerdict(raw: string): { passed: boolean; reason?: string } | null {
  try {
    const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    const parsed = JSON.parse(text) as { passed?: unknown; reason?: unknown };
    if (!parsed || typeof parsed !== 'object' || typeof parsed.passed !== 'boolean') return null;
    return {
      passed: parsed.passed,
      ...(typeof parsed.reason === 'string' && parsed.reason.trim()
        ? { reason: parsed.reason.trim().slice(0, 500) }
        : {}),
    };
  } catch {
    return null;
  }
}

async function defaultEvalModel(
  userId: string,
  skillId: string,
  systemPrompt: string,
  modelCandidates?: readonly { provider: string; model: string }[],
): Promise<SkillEvalRunModel> {
  let configured = false;
  try { configured = hasConfiguredModel().configured; } catch { configured = false; }
  if (!configured) throw new Error('eval model is not configured');
  const { runner } = await buildRunner({
    sessionId: `skill-eval-${skillId}-${Date.now()}`.slice(0, 120),
    userId,
    systemPrompt,
    disableTools: true,
    ephemeralSession: true,
    skillList: [],
    ...(modelCandidates?.length ? { modelCandidates } : {}),
  });
  return async (input) => {
    const result = await runner.run({ message: input.message, thinkingLevel: 'off', cacheRetention: 'none' });
    if (result.meta.aborted || result.meta.error) throw new Error('eval model unavailable');
    return result.text;
  };
}

export async function runSkillEvals(input: {
  userId: string;
  skillId: string;
  dir: string;
  runModel?: SkillEvalRunModel;
  modelCandidates?: readonly { provider: string; model: string }[];
}): Promise<SkillEvalResult> {
  const cases = readCases(input.dir);
  if (!cases.length) return { status: 'not_executable', cases: 0, reason: 'no executable cases' };
  let body = '';
  try { body = fs.readFileSync(path.join(input.dir, 'SKILL.md'), 'utf8').slice(0, MAX_BODY_CHARS); } catch { body = ''; }
  if (!body) return { status: 'not_executable', cases: cases.length, reason: 'SKILL.md missing' };

  const scriptCases = cases.filter((row) => row.kind === 'script');
  if (scriptCases.length) {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-skill-eval-'));
    try {
      for (const row of scriptCases) {
        const result = await runSkillScriptEval({
          userId: input.userId,
          skillId: input.skillId,
          skillDir: input.dir,
          script: row.script!,
          ...(row.args ? { args: row.args } : {}),
          cwd: workDir,
        });
        if (result.code !== (row.expectExit ?? 0)) {
          return { status: 'failed', cases: cases.length, reason: `${row.id}: exit ${result.code}${result.stderr ? ` — ${result.stderr.slice(0, 300)}` : ''}` };
        }
        if (row.expectJson) {
          let parsed: unknown;
          try { parsed = JSON.parse(result.stdout); } catch { parsed = undefined; }
          for (const [path, expected] of Object.entries(row.expectJson)) {
            const actual = String(path).split('.').reduce<unknown>((value, key) => (
              value && typeof value === 'object' && !Array.isArray(value)
                ? (value as Record<string, unknown>)[key] : undefined
            ), parsed);
            if (actual !== expected) {
              return { status: 'failed', cases: cases.length, reason: `${row.id}: ${path} expected ${JSON.stringify(expected)} got ${JSON.stringify(actual)}` };
            }
          }
        }
        if (row.expectFile?.path) {
          const target = path.resolve(workDir, row.expectFile.path);
          if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
            return { status: 'failed', cases: cases.length, reason: `${row.id}: expected file missing` };
          }
          if (row.expectFile.minBytes && fs.statSync(target).size < row.expectFile.minBytes) {
            return { status: 'failed', cases: cases.length, reason: `${row.id}: expected file too small` };
          }
        }
      }
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  const promptCases = cases.filter((row) => row.kind === 'prompt');
  if (!promptCases.length) {
    return { status: 'passed', cases: cases.length, reason: `${scriptCases.length} script case(s) passed` };
  }
  const systemPrompt = [
    body,
    '',
    'You are evaluating this skill against test cases.',
    'Apply the skill to each case and compare the result with the expected result.',
    'Return ONLY strict JSON: {"passed":boolean,"reason":"..."}.',
    '"passed" is true only if every case passes.',
  ].join('\n');
  const message = JSON.stringify({ cases: promptCases });
  try {
    const runModel = input.runModel ?? await defaultEvalModel(input.userId, input.skillId, systemPrompt, input.modelCandidates);
    const verdict = parseVerdict(await withTimeout(runModel({ systemPrompt, message })));
    if (!verdict) return { status: 'failed', cases: cases.length, reason: 'eval verdict unavailable or timed out' };
    return {
      status: verdict.passed ? 'passed' : 'failed',
      cases: cases.length,
      ...(verdict.reason ? { reason: verdict.reason } : {}),
    };
  } catch (error) {
    log.warn('skill eval unavailable', { skillId: input.skillId, error: (error as Error).message });
    return { status: 'unavailable', cases: cases.length, reason: (error as Error).message };
  }
}

async function withTimeout<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      const timer = setTimeout(() => reject(new Error('eval timed out')), CALL_TIMEOUT_MS);
      timer.unref?.();
    }),
  ]);
}
