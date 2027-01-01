/**
 * 晋升前及门禁前置的技能用例检查：
 *   - `kind: "script"` 用例通过 `run-skill.cjs` 在隔离临时目录中直接执行候选目录
 *     (`COGSEED_RUN_SKILL_DIR = input.dir`) 内的脚本，校验退出码、JSON 字段与产物文件；
 *   - `kind: "prompt"` 用例通过单次模型调用评估（`scriptOnly: true` 时跳过模型用例）。
 * 没有可执行用例或没有可用模型时如实返回；脚本变更与自动晋升据此硬阻断。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { createLogger } from '../../logger';
import { buildRunner } from '../../model/core-agent/runner';
import { hasConfiguredModelForUser } from '../auth';
import { runSkillScriptEval } from './eval-script-runner';

const log = createLogger('skill.eval-runner');
const MAX_CASES = 12;
const MAX_CASE_CHARS = 2_000;
const MAX_BODY_CHARS = 16_000;
const CALL_TIMEOUT_MS = 30_000;

export type SkillEvalStatus = 'passed' | 'failed' | 'not_executable' | 'unavailable';

export interface SkillScriptEvalCaseResult {
  id: string;
  script: string;
  ok: boolean;
  exitCode: number;
  detail?: string;
}

export interface SkillEvalResult {
  status: SkillEvalStatus;
  cases: number;
  reason?: string;
  scriptCases?: number;
  scriptPassed?: number;
  scriptResults?: SkillScriptEvalCaseResult[];
}

export type SkillEvalRunModel = (input: { systemPrompt: string; message: string }) => Promise<string>;

export interface SkillEvalCase {
  id: string;
  kind: 'prompt' | 'script';
  input?: string;
  expected?: string;
  script?: string;
  args?: string[];
  expectFile?: { path: string; minBytes?: number };
  expectExit?: number;
  expectJson?: Record<string, unknown>;
  expectStdoutContains?: string;
}

function parseAllSkillEvalCases(dir: string): SkillEvalCase[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'evals', 'evals.json'), 'utf8')) as { cases?: unknown };
    const cases = Array.isArray(parsed?.cases) ? parsed.cases : [];
    return cases.map((raw, index): SkillEvalCase | null => {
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
          ...(typeof row.expectStdoutContains === 'string' && row.expectStdoutContains
            ? { expectStdoutContains: row.expectStdoutContains.slice(0, 500) } : {}),
        };
      }
      const input = typeof row.input === 'string' ? row.input.trim().slice(0, MAX_CASE_CHARS) : '';
      const expected = typeof (row.expected ?? row.expect) === 'string'
        ? String(row.expected ?? row.expect).trim().slice(0, MAX_CASE_CHARS)
        : '';
      return input && expected ? { id, kind, input, expected } : null;
    }).filter((row): row is SkillEvalCase => Boolean(row));
  } catch {
    return [];
  }
}

/** Return the un-truncated count of valid executable cases in `evals/evals.json`. */
export function readRawSkillEvalCaseCount(dir: string): number {
  return parseAllSkillEvalCases(dir).length;
}

export function readSkillEvalCases(
  dir: string,
  options?: { kind?: 'prompt' | 'script'; maxCases?: number },
): SkillEvalCase[] {
  const all = parseAllSkillEvalCases(dir);
  const limit = Math.max(1, options?.maxCases ?? MAX_CASES);
  if (options?.kind) {
    return all.filter((row) => row.kind === options.kind).slice(0, limit);
  }
  // Cap each kind independently so large prompt suites never starve script regression cases.
  let promptCount = 0;
  let scriptCount = 0;
  const selected: SkillEvalCase[] = [];
  for (const row of all) {
    if (row.kind === 'script') {
      if (scriptCount < limit) {
        scriptCount += 1;
        selected.push(row);
      }
    } else if (promptCount < limit) {
      promptCount += 1;
      selected.push(row);
    }
  }
  return selected;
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
  try { configured = hasConfiguredModelForUser(userId).configured; } catch { configured = false; }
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

export async function runSkillScriptCases(input: {
  userId: string;
  skillId: string;
  dir: string;
  cases: readonly SkillEvalCase[];
  timeoutMs?: number;
}): Promise<{ passed: boolean; results: SkillScriptEvalCaseResult[]; firstFailure?: string }> {
  const scriptCases = input.cases.filter((row) => row.kind === 'script' && row.script);
  const results: SkillScriptEvalCaseResult[] = [];
  if (!scriptCases.length) return { passed: true, results };

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-skill-eval-'));
  let firstFailure: string | undefined;
  try {
    for (const row of scriptCases) {
      const caseDir = fs.mkdtempSync(path.join(workDir, 'case-'));
      const result = await runSkillScriptEval({
        userId: input.userId,
        skillId: input.skillId,
        skillDir: input.dir,
        script: row.script!,
        ...(row.args ? { args: row.args } : {}),
        cwd: caseDir,
        ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
      });
      let failDetail: string | undefined;
      const expectedExit = row.expectExit ?? 0;
      if (result.code !== expectedExit) {
        failDetail = `${row.id}: exit ${result.code} (expected ${expectedExit})${result.stderr ? ` — ${result.stderr.slice(0, 300)}` : ''}`;
      }
      if (!failDetail && row.expectStdoutContains && !result.stdout.includes(row.expectStdoutContains)) {
        failDetail = `${row.id}: stdout missing expected substring`;
      }
      if (!failDetail && row.expectJson) {
        let parsed: unknown;
        try { parsed = JSON.parse(result.stdout); } catch { parsed = undefined; }
        for (const [jsonPath, expected] of Object.entries(row.expectJson)) {
          const actual = String(jsonPath).split('.').reduce<unknown>((value, key) => (
            value && typeof value === 'object' && !Array.isArray(value)
              ? (value as Record<string, unknown>)[key] : undefined
          ), parsed);
          if (actual !== expected) {
            failDetail = `${row.id}: ${jsonPath} expected ${JSON.stringify(expected)} got ${JSON.stringify(actual)}`;
            break;
          }
        }
      }
      if (!failDetail && row.expectFile?.path) {
        const target = path.resolve(caseDir, row.expectFile.path);
        const rel = path.relative(caseDir, target);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          failDetail = `${row.id}: expected file escapes sandbox directory`;
        } else if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
          failDetail = `${row.id}: expected file missing`;
        } else if (row.expectFile.minBytes && fs.statSync(target).size < row.expectFile.minBytes) {
          failDetail = `${row.id}: expected file too small`;
        }
      }
      results.push({
        id: row.id,
        script: row.script!,
        ok: !failDetail,
        exitCode: result.code,
        ...(failDetail ? { detail: failDetail } : {}),
      });
      if (failDetail && !firstFailure) firstFailure = failDetail;
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
  return { passed: !firstFailure, results, ...(firstFailure ? { firstFailure } : {}) };
}

export async function runSkillEvals(input: {
  userId: string;
  skillId: string;
  dir: string;
  runModel?: SkillEvalRunModel;
  modelCandidates?: readonly { provider: string; model: string }[];
  /** When true, evaluate only deterministic `kind: "script"` cases without invoking an LLM. */
  scriptOnly?: boolean;
  scriptTimeoutMs?: number;
}): Promise<SkillEvalResult> {
  const cases = input.scriptOnly
    ? readSkillEvalCases(input.dir, { kind: 'script' })
    : readSkillEvalCases(input.dir);
  if (!cases.length) {
    return input.scriptOnly
      ? { status: 'not_executable', cases: 0, reason: 'no script eval cases', scriptCases: 0, scriptPassed: 0 }
      : { status: 'not_executable', cases: 0, reason: 'no executable cases' };
  }
  let body = '';
  try { body = fs.readFileSync(path.join(input.dir, 'SKILL.md'), 'utf8').slice(0, MAX_BODY_CHARS); } catch { body = ''; }
  if (!body) return { status: 'not_executable', cases: cases.length, reason: 'SKILL.md missing' };

  const scriptCases = cases.filter((row) => row.kind === 'script');
  let scriptResults: SkillScriptEvalCaseResult[] | undefined;
  let scriptPassed = 0;

  if (scriptCases.length) {
    const run = await runSkillScriptCases({
      userId: input.userId,
      skillId: input.skillId,
      dir: input.dir,
      cases: scriptCases,
      ...(input.scriptTimeoutMs ? { timeoutMs: input.scriptTimeoutMs } : {}),
    });
    scriptResults = run.results;
    scriptPassed = run.results.filter((row) => row.ok).length;
    if (!run.passed) {
      return {
        status: 'failed',
        cases: input.scriptOnly ? scriptCases.length : cases.length,
        reason: run.firstFailure || 'script eval failed',
        scriptCases: scriptCases.length,
        scriptPassed,
        scriptResults,
      };
    }
  } else if (input.scriptOnly) {
    return { status: 'not_executable', cases: 0, reason: 'no script eval cases', scriptCases: 0, scriptPassed: 0 };
  }

  if (input.scriptOnly) {
    return {
      status: 'passed',
      cases: scriptCases.length,
      reason: `${scriptPassed}/${scriptCases.length} script case(s) passed`,
      scriptCases: scriptCases.length,
      scriptPassed,
      ...(scriptResults ? { scriptResults } : {}),
    };
  }

  const promptCases = cases.filter((row) => row.kind === 'prompt');
  if (!promptCases.length) {
    return {
      status: 'passed',
      cases: cases.length,
      reason: `${scriptCases.length} script case(s) passed`,
      scriptCases: scriptCases.length,
      scriptPassed,
      ...(scriptResults ? { scriptResults } : {}),
    };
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
      ...(scriptCases.length ? { scriptCases: scriptCases.length, scriptPassed, scriptResults } : {}),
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
