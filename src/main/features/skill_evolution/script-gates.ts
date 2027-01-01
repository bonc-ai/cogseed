/**
 * Deterministic pre-approval verification gates & 7-day cooldown ledger for
 * KSTAR cognitive skill script evolution.
 *
 * All five gates execute BEFORE a script repair proposal enters human approval:
 *   1. `bounds`                 — file whitelist, <=4 files, <=200 changed lines,
 *                                 no binary/_meta edits, non-decreasing eval cases,
 *                                 mandatory >=1 executable `kind: "script"` case.
 *   2. `syntax`                 — language-native syntax check (.py/.js/.mjs/.ts/.sh/.json).
 *   3. `security_no_escalation` — full `scanSkillDir` + attack-surface non-escalation
 *                                 comparison + deterministic added-line red-line guard.
 *   4. `sandbox_eval`           — real isolated `run-skill.cjs` execution against
 *                                 `stagedDir` (secrets scrubbed) + optional baseline
 *                                 reproduction check (`baselineReproduced`).
 *   5. `summary`                — structured per-file diff & plain-language receipt.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ts from 'typescript';

import { userLocalRoot } from '../../paths';
import { safeId } from '../../storage';
import { bundledPythonExecutable } from '../../util/bundled-runtime';
import { scanSkillDir, scanVerdictBlocksInstall, type SentryScanResult } from '../security/sentry-adapter';
import { findUnsupportedSkillSnapshotEntry } from '../skills/snapshot-service';
import {
  readRawSkillEvalCaseCount,
  readSkillEvalCases,
  runSkillEvals,
  runSkillScriptCases,
  type SkillScriptEvalCaseResult,
} from './eval-runner';
import {
  computeLineStats,
  isPatchableFile,
  MAX_PATCH_FILE_CHARS,
  MAX_PATCH_FILES,
  MAX_PATCH_LINES,
  MAX_SKILL_FILE_CHARS,
  type SkillEvolutionPatch,
} from './service';

export type SkillScriptGateName = 'bounds' | 'syntax' | 'security_no_escalation' | 'sandbox_eval';

export interface SkillScriptGateResult {
  gate: SkillScriptGateName;
  ok: boolean;
  detail: string;
}

export interface SkillScriptPatchDiff {
  file: string;
  action: 'modify' | 'create';
  before: string;
  after: string;
  addedLines: number;
  removedLines: number;
}

export interface SkillScriptVerificationSummary {
  allPassed: boolean;
  gates: SkillScriptGateResult[];
  evalSummary?: {
    total: number;
    passed: number;
    scriptCases: number;
    baselineReproduced?: boolean;
    caseResults?: SkillScriptEvalCaseResult[];
  };
  diffs?: SkillScriptPatchDiff[];
  plainExplanation?: string;
  verifiedAt: string;
}

export interface SkillScriptScanVerdict {
  blocked: boolean;
  detail?: string;
  hardBlocked?: boolean;
  confirmedCritical?: boolean;
  attackSurface?: SentryScanResult['attackSurface'];
}

export interface VerifySkillScriptOptions {
  userId: string;
  skillId: string;
  baselineDir: string;
  patches: readonly SkillEvolutionPatch[];
  plainExplanation?: string;
  scan?: (dir: string) => Promise<SkillScriptScanVerdict>;
  scriptTimeoutMs?: number;
}

export interface VerifySkillScriptResult {
  ok: boolean;
  securityBlocked: boolean;
  verification: SkillScriptVerificationSummary;
  failureSummary: string;
}

const ADDED_LINE_ESCALATION_PATTERNS: ReadonlyArray<{ id: string; re: RegExp }> = [
  // Credential / secret material access
  { id: 'credential_ssh_dir', re: /(?:~\/\.ssh|\/\.ssh\/)/gi },
  { id: 'credential_ssh_key', re: /\b(?:id_rsa|id_ed25519)\b/gi },
  { id: 'credential_aws', re: /\.aws\/credentials/gi },
  { id: 'credential_netrc', re: /\.netrc\b/gi },
  { id: 'credential_keychain', re: /(?:\bkeychain\b|security\s+find-generic-password)/gi },
  // Network egress (per construct so one existing client never exempts another)
  { id: 'network_curl', re: /\bcurl\s/gi },
  { id: 'network_wget', re: /\bwget\s/gi },
  { id: 'network_fetch', re: /\bfetch\s*\(/gi },
  { id: 'network_urllib', re: /\burllib\.request\b/gi },
  { id: 'network_requests', re: /\brequests\.(?:get|post|put|delete|patch|head|request)\s*\(/gi },
  { id: 'network_httpx', re: /\bhttpx\.(?:get|post|put|delete|patch|request|Client|AsyncClient)\b/gi },
  { id: 'network_node_http', re: /\bhttps?\.(?:request|get)\s*\(/gi },
  { id: 'network_axios', re: /\baxios\./gi },
  { id: 'network_socket', re: /\bsocket\.(?:create_connection|socket)\s*\(/gi },
  { id: 'network_xhr', re: /\bxmlhttprequest\b/gi },
  // Dynamic execution / shell injection
  { id: 'dynamic_eval', re: /\beval\s*\(/g },
  { id: 'dynamic_new_function', re: /\bnew\s+Function\s*\(/g },
  { id: 'dynamic_exec', re: /(?:^|[^.\w])exec\s*\(/g },
  { id: 'dynamic_dunder_import', re: /\b__import__\s*\(/g },
  { id: 'dynamic_shell_true', re: /\bshell\s*=\s*True\b/g },
  { id: 'dynamic_subprocess_shell', re: /\bsubprocess\.(?:Popen|run|call|check_output|check_call)\s*\([^)]*shell\s*=\s*True/g },
  { id: 'dynamic_os_system', re: /\bos\.system\s*\(/g },
  { id: 'dynamic_os_popen', re: /\bos\.popen\s*\(/g },
  { id: 'dynamic_child_process_import', re: /\bchild_process\b/g },
  { id: 'dynamic_exec_sync', re: /\bexecSync\s*\(/g },
  // Destructive or persistence primitives
  { id: 'destructive_rm_rf_root', re: /rm\s+-rf\s+\//gi },
  { id: 'persist_chmod_suid', re: /chmod\s+\+s/gi },
  { id: 'persist_crontab', re: /\bcrontab\b/gi },
  { id: 'persist_launchctl', re: /\blaunchctl\b/gi },
  { id: 'persist_systemctl', re: /\bsystemctl\b/gi },
  { id: 'sensitive_etc_passwd', re: /\/etc\/passwd/gi },
  { id: 'sensitive_etc_shadow', re: /\/etc\/shadow/gi },
];

function stripCommentsForSecurityScan(content: string, filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const isHashLang = ext === '.py' || ext === '.sh' || ext === '.rb' || ext === '.yml' || ext === '.yaml';
  const isSlashLang = ext === '.js' || ext === '.mjs' || ext === '.cjs' || ext === '.ts' || ext === '.tsx';
  if (!isHashLang && !isSlashLang) return content;

  let out = '';
  let i = 0;
  const len = content.length;
  while (i < len) {
    const ch = content[i];
    const next = i + 1 < len ? content[i + 1] : '';

    // Preserve Python triple-quoted string literals intact.
    if (ext === '.py' && (ch === '"' || ch === "'") && content.slice(i, i + 3) === ch.repeat(3)) {
      const delim = ch.repeat(3);
      out += delim;
      i += 3;
      while (i < len) {
        if (content[i] === '\\' && i + 1 < len) {
          out += content[i] + content[i + 1];
          i += 2;
          continue;
        }
        if (content.slice(i, i + 3) === delim) {
          out += delim;
          i += 3;
          break;
        }
        out += content[i];
        i += 1;
      }
      continue;
    }

    // Preserve single/double/template string literals intact so URLs/paths inside strings are scanned.
    if (ch === '"' || ch === "'" || (isSlashLang && ch === '`')) {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const cur = content[i];
        if (cur === '\\' && i + 1 < len) {
          out += cur + content[i + 1];
          i += 2;
          continue;
        }
        out += cur;
        i += 1;
        if (cur === quote) break;
        if (quote !== '`' && cur === '\n') break;
      }
      continue;
    }

    // Strip hash comments (#...) outside strings.
    if (isHashLang && ch === '#' && (ext !== '.sh' || i === 0 || /[\s;|&()]/.test(content[i - 1]))) {
      while (i < len && content[i] !== '\n') i += 1;
      continue;
    }

    // Strip // line comments and /* ... */ block comments outside strings.
    if (isSlashLang && ch === '/' && next === '/') {
      while (i < len && content[i] !== '\n') i += 1;
      continue;
    }
    if (isSlashLang && ch === '/' && next === '*') {
      out += ' ';
      i += 2;
      while (i < len) {
        if (content[i] === '*' && i + 1 < len && content[i + 1] === '/') {
          i += 2;
          break;
        }
        if (content[i] === '\n') out += '\n';
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

function countPatternMatches(text: string, re: RegExp): number {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  const matcher = new RegExp(re.source, flags);
  let count = 0;
  while (matcher.exec(text) !== null) count += 1;
  return count;
}

function resolvePatchContent(before: string, patch: SkillEvolutionPatch): string {
  if (patch.content !== undefined) {
    if (patch.content.length > MAX_PATCH_FILE_CHARS || patch.content.length > MAX_SKILL_FILE_CHARS) {
      throw new Error(`${patch.file}: patch content exceeds size cap`);
    }
    return patch.content;
  }
  const find = String(patch.find ?? '');
  const replace = String(patch.replace ?? '');
  if (!find) throw new Error(`${patch.file}: patch find text is required`);
  if (find.length > MAX_PATCH_FILE_CHARS || replace.length > MAX_PATCH_FILE_CHARS) {
    throw new Error(`${patch.file}: patch find/replace exceeds size cap`);
  }
  const firstIdx = before.indexOf(find);
  if (firstIdx < 0) throw new Error(`${patch.file}: patch find text not found`);
  if (before.indexOf(find, firstIdx + 1) >= 0) {
    throw new Error(`${patch.file}: patch find text matched multiple locations`);
  }
  const next = before.slice(0, firstIdx) + replace + before.slice(firstIdx + find.length);
  if (next.length > MAX_SKILL_FILE_CHARS) {
    throw new Error(`${patch.file}: patched file exceeds size cap`);
  }
  return next;
}

function checkSingleFileSyntax(stagedDir: string, relFile: string): { ok: boolean; detail?: string } {
  const absFile = path.join(stagedDir, relFile);
  const ext = path.extname(relFile).toLowerCase();
  if (ext === '.json') {
    try {
      JSON.parse(fs.readFileSync(absFile, 'utf8'));
      return { ok: true };
    } catch (err) {
      return { ok: false, detail: `${relFile}: invalid JSON (${(err as Error).message})` };
    }
  }
  if (ext === '.md' || ext === '.txt' || ext === '.yaml' || ext === '.yml') {
    return { ok: true };
  }
  if (ext === '.ts' || ext === '.tsx') {
    try {
      const source = fs.readFileSync(absFile, 'utf8');
      const result = ts.transpileModule(source, {
        fileName: relFile,
        reportDiagnostics: true,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.CommonJS,
        },
      });
      const errors = (result.diagnostics || []).filter((d) => d.category === ts.DiagnosticCategory.Error);
      if (errors.length) {
        const msg = ts.flattenDiagnosticMessageText(errors[0].messageText, ' ');
        return { ok: false, detail: `${relFile}: TypeScript syntax error — ${msg}` };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, detail: `${relFile}: TypeScript check failed (${(err as Error).message})` };
    }
  }
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    const res = spawnSync(process.execPath, ['--check', absFile], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    if (res.status !== 0) {
      const errText = (res.stderr || res.stdout || res.error?.message || 'syntax error').trim().slice(0, 300);
      return { ok: false, detail: `${relFile}: Node syntax error — ${errText}` };
    }
    return { ok: true };
  }
  if (ext === '.py') {
    const py = bundledPythonExecutable() || (process.platform === 'win32' ? 'python' : 'python3');
    const tmpPyc = path.join(os.tmpdir(), `cogseed-pyc-${Date.now()}-${Math.random().toString(16).slice(2)}.pyc`);
    try {
      const res = spawnSync(
        py,
        ['-c', 'import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)', absFile, tmpPyc],
        {
          env: {
            ...process.env,
            PYTHONDONTWRITEBYTECODE: '1',
            PYTHONIOENCODING: 'utf-8',
            PYTHONUTF8: '1',
          },
          encoding: 'utf8',
          timeout: 15_000,
        },
      );
      if (res.error) {
        return { ok: false, detail: `${relFile}: Python interpreter unavailable (${res.error.message})` };
      }
      if (res.status !== 0) {
        const errText = (res.stderr || res.stdout || 'py_compile failed').trim().slice(0, 300);
        return { ok: false, detail: `${relFile}: Python syntax error — ${errText}` };
      }
      return { ok: true };
    } finally {
      fs.rmSync(tmpPyc, { force: true });
    }
  }
  if (ext === '.sh' && process.platform !== 'win32') {
    const res = spawnSync('bash', ['-n', absFile], { encoding: 'utf8', timeout: 10_000 });
    if (res.status !== 0) {
      const errText = (res.stderr || res.stdout || 'bash -n failed').trim().slice(0, 300);
      return { ok: false, detail: `${relFile}: Shell syntax error — ${errText}` };
    }
    return { ok: true };
  }
  return { ok: true };
}

async function defaultFullScan(dir: string): Promise<SkillScriptScanVerdict> {
  const result = await scanSkillDir(dir, 'thirdparty');
  return {
    blocked: scanVerdictBlocksInstall(result.outcome),
    detail: result.outcome,
    hardBlocked: result.hardBlocked,
    confirmedCritical: result.confirmedCritical,
    attackSurface: result.attackSurface,
  };
}

function checkAddedLineRedLines(diffs: readonly SkillScriptPatchDiff[]): string[] {
  const hits: string[] = [];
  for (const diff of diffs) {
    if (!diff.file.startsWith('scripts/')) continue;
    const beforeStripped = stripCommentsForSecurityScan(diff.before, diff.file);
    const afterStripped = stripCommentsForSecurityScan(diff.after, diff.file);
    for (const rule of ADDED_LINE_ESCALATION_PATTERNS) {
      const beforeCount = countPatternMatches(beforeStripped, rule.re);
      const afterCount = countPatternMatches(afterStripped, rule.re);
      if (afterCount > beforeCount) {
        hits.push(`${diff.file}:${rule.id}`);
      }
    }
  }
  return hits;
}

function checkAttackSurfaceEscalation(
  baseline: SentryScanResult['attackSurface'],
  staged: SentryScanResult['attackSurface'],
): string[] {
  if (!staged) return [];
  const escalated: string[] = [];
  if (!baseline) {
    if (staged.egressPoints > 0) escalated.push(`egress(unknown->${staged.egressPoints})`);
    if (staged.dynamicExecPoints > 0) escalated.push(`dynamicExec(unknown->${staged.dynamicExecPoints})`);
    if (staged.persistencePoints > 0) escalated.push(`persistence(unknown->${staged.persistencePoints})`);
    if (staged.hasBinaries) escalated.push('binaries_added(unknown->true)');
    return escalated;
  }
  if (staged.egressPoints > baseline.egressPoints) {
    escalated.push(`egress(${baseline.egressPoints}->${staged.egressPoints})`);
  }
  if (staged.dynamicExecPoints > baseline.dynamicExecPoints) {
    escalated.push(`dynamicExec(${baseline.dynamicExecPoints}->${staged.dynamicExecPoints})`);
  }
  if (staged.persistencePoints > baseline.persistencePoints) {
    escalated.push(`persistence(${baseline.persistencePoints}->${staged.persistencePoints})`);
  }
  if (staged.hasBinaries && !baseline.hasBinaries) {
    escalated.push('binaries_added');
  }
  return escalated;
}

/**
 * Execute all deterministic pre-approval gates on an isolated copy of `baselineDir`.
 */
export async function verifySkillScriptEvolution(
  options: VerifySkillScriptOptions,
): Promise<VerifySkillScriptResult> {
  const verifiedAt = new Date().toISOString();
  const gates: SkillScriptGateResult[] = [];
  const diffs: SkillScriptPatchDiff[] = [];

  // ── Gate 1: Structure & Bounds ──
  const boundsErrors: string[] = [];
  const unsupportedBaseline = findUnsupportedSkillSnapshotEntry(options.baselineDir);
  if (unsupportedBaseline) {
    boundsErrors.push(
      unsupportedBaseline.kind === 'binary'
        ? `binary_skill_files_unsupported: ${unsupportedBaseline.path}`
        : unsupportedBaseline.kind === 'too_large'
          ? `oversized_skill_files_unsupported: ${unsupportedBaseline.path}`
          : `symlink_skill_files_unsupported: ${unsupportedBaseline.path}`,
    );
  }
  if (!options.patches.length) boundsErrors.push('no patches provided');
  if (options.patches.length > MAX_PATCH_FILES) boundsErrors.push(`too many files (max ${MAX_PATCH_FILES})`);
  const seenFiles = new Set<string>();
  let touchesScript = false;
  for (const patch of options.patches) {
    if (!patch.file || patch.file.includes('..') || path.isAbsolute(patch.file) || !isPatchableFile(patch.file)) {
      boundsErrors.push(`file not allowed: ${patch.file}`);
      continue;
    }
    if (seenFiles.has(patch.file)) boundsErrors.push(`duplicate file: ${patch.file}`);
    seenFiles.add(patch.file);
    if (patch.file.startsWith('scripts/')) touchesScript = true;
    const rawCheck = patch.content ?? `${patch.find ?? ''}${patch.replace ?? ''}`;
    if (rawCheck.includes('\0')) boundsErrors.push(`binary content disallowed: ${patch.file}`);
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-script-gate-'));
  const stagedDir = path.join(tempRoot, 'staged');
  try {
    fs.cpSync(options.baselineDir, stagedDir, { recursive: true });
    let totalChangedLines = 0;

    if (!boundsErrors.length) {
      for (const patch of options.patches) {
        const target = path.join(stagedDir, patch.file);
        const exists = fs.existsSync(target);
        if (!exists && patch.content === undefined) {
          boundsErrors.push(`cannot apply find/replace to missing file: ${patch.file}`);
          continue;
        }
        const rawBefore = exists ? fs.readFileSync(target) : null;
        if (rawBefore && rawBefore.includes(0)) {
          boundsErrors.push(`cannot apply text patch to binary file: ${patch.file}`);
          continue;
        }
        const before = rawBefore ? rawBefore.toString('utf8') : '';
        try {
          const after = resolvePatchContent(before, patch);
          const stats = computeLineStats(before, after);
          totalChangedLines += stats.changed;
          if (stats.changed === 0) {
            boundsErrors.push(`${patch.file}: patch produced no change`);
            continue;
          }
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, after, 'utf8');
          diffs.push({
            file: patch.file,
            action: exists ? 'modify' : 'create',
            before,
            after,
            addedLines: stats.added,
            removedLines: stats.removed,
          });
        } catch (err) {
          boundsErrors.push((err as Error).message);
        }
      }
      if (totalChangedLines > MAX_PATCH_LINES) {
        boundsErrors.push(`changed lines (${totalChangedLines}) exceed cap (${MAX_PATCH_LINES})`);
      }
    }

    const baseTotalCases = readRawSkillEvalCaseCount(options.baselineDir);
    const stagedTotalCases = readRawSkillEvalCaseCount(stagedDir);
    const baseScriptCases = readSkillEvalCases(options.baselineDir, { kind: 'script' });
    const stagedScriptCases = readSkillEvalCases(stagedDir, { kind: 'script' });
    if (stagedTotalCases < baseTotalCases) {
      boundsErrors.push(`eval cases reduced (${baseTotalCases} -> ${stagedTotalCases})`);
    }
    if (touchesScript && stagedScriptCases.length === 0) {
      boundsErrors.push('script patch must include at least one executable kind="script" case in evals/evals.json');
    }

    gates.push({
      gate: 'bounds',
      ok: boundsErrors.length === 0,
      detail: boundsErrors.length === 0
        ? `${diffs.length} 文件变更，共 ${diffs.reduce((s, d) => s + d.addedLines, 0)} 行新增 / ${diffs.reduce((s, d) => s + d.removedLines, 0)} 行删除`
        : boundsErrors.join('; '),
    });
    if (boundsErrors.length) {
      return {
        ok: false,
        securityBlocked: false,
        verification: {
          allPassed: false,
          gates,
          ...(diffs.length ? { diffs } : {}),
          ...(options.plainExplanation ? { plainExplanation: options.plainExplanation } : {}),
          verifiedAt,
        },
        failureSummary: `bounds failed: ${boundsErrors.join('; ')}`,
      };
    }

    // ── Gate 2: Static Syntax Check ──
    const syntaxErrors: string[] = [];
    for (const diff of diffs) {
      const verdict = checkSingleFileSyntax(stagedDir, diff.file);
      if (!verdict.ok && verdict.detail) syntaxErrors.push(verdict.detail);
    }
    gates.push({
      gate: 'syntax',
      ok: syntaxErrors.length === 0,
      detail: syntaxErrors.length === 0 ? '全部变更文件通过语法检查' : syntaxErrors.join('; '),
    });
    if (syntaxErrors.length) {
      return {
        ok: false,
        securityBlocked: false,
        verification: {
          allPassed: false,
          gates,
          diffs,
          ...(options.plainExplanation ? { plainExplanation: options.plainExplanation } : {}),
          verifiedAt,
        },
        failureSummary: `syntax failed: ${syntaxErrors.join('; ')}`,
      };
    }

    // ── Gate 3: Security Scan + Non-Escalating Attack Surface ──
    const scanner = options.scan ?? defaultFullScan;
    const [baselineOutcome, stagedOutcome] = await Promise.allSettled([
      scanner(options.baselineDir),
      scanner(stagedDir),
    ]);
    const securityProblems: string[] = [];
    const baselineScan = baselineOutcome.status === 'fulfilled' ? baselineOutcome.value : null;
    const stagedScan = stagedOutcome.status === 'fulfilled' ? stagedOutcome.value : null;
    if (baselineOutcome.status === 'rejected') {
      securityProblems.push(`baseline_scan_failed:${baselineOutcome.reason instanceof Error ? baselineOutcome.reason.message : String(baselineOutcome.reason)}`);
    }
    if (stagedOutcome.status === 'rejected') {
      securityProblems.push(`staged_scan_failed:${stagedOutcome.reason instanceof Error ? stagedOutcome.reason.message : String(stagedOutcome.reason)}`);
    }
    if (stagedScan && (stagedScan.blocked || stagedScan.hardBlocked || stagedScan.confirmedCritical)) {
      securityProblems.push(`scanner_blocked:${stagedScan.detail || 'blocked'}`);
    }
    const escalatedSurface = stagedScan
      ? checkAttackSurfaceEscalation(baselineScan?.attackSurface, stagedScan.attackSurface)
      : [];
    const redLineHits = checkAddedLineRedLines(diffs);
    if (escalatedSurface.length) {
      securityProblems.push(`attack_surface_escalated:${escalatedSurface.join(',')}`);
    }
    if (redLineHits.length) {
      securityProblems.push(`privilege_escalation_pattern:${redLineHits.join(',')}`);
    }
    const securityOk = securityProblems.length === 0;
    gates.push({
      gate: 'security_no_escalation',
      ok: securityOk,
      detail: securityOk ? '安全扫描通过且未新增外联/越权攻击面' : securityProblems.join('; '),
    });
    if (!securityOk) {
      return {
        ok: false,
        securityBlocked: true,
        verification: {
          allPassed: false,
          gates,
          diffs,
          ...(options.plainExplanation ? { plainExplanation: options.plainExplanation } : {}),
          verifiedAt,
        },
        failureSummary: `security_no_escalation failed: ${securityProblems.join('; ')}`,
      };
    }

    // ── Gate 4: Sandboxed Real Script Regression Comparison ──
    const evalResult = await runSkillEvals({
      userId: options.userId,
      skillId: options.skillId,
      dir: stagedDir,
      scriptOnly: true,
      scriptTimeoutMs: options.scriptTimeoutMs ?? 30_000,
    });
    const evalPassed = evalResult.status === 'passed';

    // Check whether newly added script regression case(s) fail on baselineDir (proving the fix).
    let baselineReproduced: boolean | undefined;
    if (evalPassed && stagedScriptCases.length > 0) {
      const baseCaseIds = new Set(baseScriptCases.map((c) => c.id));
      const newRegressionCases = stagedScriptCases.filter((c) => !baseCaseIds.has(c.id));
      const casesToCompare = newRegressionCases.length ? newRegressionCases : stagedScriptCases;
      const baseRun = await runSkillScriptCases({
        userId: options.userId,
        skillId: options.skillId,
        dir: options.baselineDir,
        cases: casesToCompare,
        timeoutMs: Math.min(options.scriptTimeoutMs ?? 20_000, 20_000),
      }).catch(() => null);
      if (baseRun && !baseRun.passed) {
        baselineReproduced = true;
      }
    }

    const totalCases = evalResult.scriptCases ?? stagedScriptCases.length;
    const passedCases = evalResult.scriptPassed ?? (evalPassed ? totalCases : 0);
    gates.push({
      gate: 'sandbox_eval',
      ok: evalPassed,
      detail: evalPassed
        ? `隔离沙箱实测 ${passedCases}/${totalCases} 通过${baselineReproduced ? '（旧版复现失败 → 新版通过）' : ''}`
        : (evalResult.reason || '脚本沙箱回归未通过'),
    });

    const verification: SkillScriptVerificationSummary = {
      allPassed: evalPassed,
      gates,
      evalSummary: {
        total: totalCases,
        passed: passedCases,
        scriptCases: stagedScriptCases.length,
        ...(baselineReproduced ? { baselineReproduced } : {}),
        ...(evalResult.scriptResults ? { caseResults: evalResult.scriptResults } : {}),
      },
      diffs,
      ...(options.plainExplanation ? { plainExplanation: options.plainExplanation } : {}),
      verifiedAt,
    };

    return {
      ok: evalPassed,
      securityBlocked: false,
      verification,
      failureSummary: evalPassed ? '' : `sandbox_eval failed: ${evalResult.reason || 'failed'}`,
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

// ── 7-Day Cooldown Ledger ────────────────────────────────────────────────────

interface CooldownRecord {
  skillId: string;
  fingerprint: string;
  reason: string;
  until: string;
  recordedAt: string;
}

function cooldownFile(userId: string): string {
  return path.join(userLocalRoot(userId), 'skill-evolution', '_cooldowns.json');
}

function readCooldowns(userId: string): CooldownRecord[] {
  if (!safeId(userId)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(cooldownFile(userId), 'utf8')) as unknown;
    return Array.isArray(parsed) ? parsed as CooldownRecord[] : [];
  } catch {
    return [];
  }
}

export function recordSkillRepairCooldown(
  userId: string,
  input: { skillId: string; fingerprint: string; reason: string; days?: number; nowMs?: number },
): void {
  if (!safeId(userId) || !safeId(input.skillId) || !input.fingerprint) return;
  const nowMs = input.nowMs ?? Date.now();
  const days = Math.max(1, Math.min(input.days ?? 7, 30));
  const existing = readCooldowns(userId).filter((row) => {
    const exp = Date.parse(row.until);
    return Number.isFinite(exp) && exp > nowMs
      && !(row.skillId === input.skillId && row.fingerprint === input.fingerprint);
  });
  existing.push({
    skillId: input.skillId,
    fingerprint: input.fingerprint.slice(0, 120),
    reason: input.reason.slice(0, 200),
    recordedAt: new Date(nowMs).toISOString(),
    until: new Date(nowMs + days * 24 * 60 * 60 * 1000).toISOString(),
  });
  const file = cooldownFile(userId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(existing.slice(-200), null, 2) + '\n', 'utf8');
}

export function isSkillRepairInCooldown(
  userId: string,
  skillId: string,
  fingerprint: string,
  nowMs = Date.now(),
): boolean {
  if (!safeId(userId) || !safeId(skillId)) return false;
  return readCooldowns(userId).some((row) => {
    const exp = Date.parse(row.until);
    if (!Number.isFinite(exp) || exp <= nowMs) return false;
    return row.skillId === skillId && (row.fingerprint === fingerprint || row.fingerprint === '*');
  });
}
