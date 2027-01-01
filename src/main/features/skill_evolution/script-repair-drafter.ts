/**
 * Bounded KSTAR Script Repair Drafter.
 *
 * Triggered ONLY when a closed task carries hard evidence pointing at a skill
 * script defect (`scriptExecutions` failure / user miss on a scripted skill).
 * Reads the target skill's file tree + failing script + `SKILL.md` + `evals`,
 * drafts a multi-file patch (code + mandatory `kind: "script"` regression case
 * + optional `SKILL.md` sync), verifies all deterministic pre-approval gates
 * (max 1 non-security retry; 0 retries on security/escalation), and emits a
 * single Approval-ready payload — supporting both self-built skills and
 * official marketplace/system skills (via fork-on-approval).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { createLogger } from '../../logger';
import { userMarketplaceSkillDir, userSkillsDir, userSystemSkillDir } from '../../paths';
import { safeId } from '../../storage';
import { assertNotForbiddenToPersist } from '../../util/cognition-sensitivity';
import type { BotTaskKstarEnvelopeRecord } from '../kstar/envelope-types';
import { computeScriptErrorFingerprint, redactScriptTelemetryText } from '../kstar/script-telemetry';
import { installedVersionOf } from '../marketplace/installed-version';
import { resolveVersionCopy, verifyVersionCopy } from '../marketplace/version-store';
import { isSelfBuiltSkillForUser } from '../skills';
import { findUnsupportedSkillSnapshotEntry } from '../skills/snapshot-service';
import { readSystemSkillUpdateAt } from '../system_skills';
import {
  isSkillRepairInCooldown,
  verifySkillScriptEvolution,
  type SkillScriptScanVerdict,
  type SkillScriptVerificationSummary,
} from './script-gates';
import { isPatchableFile, MAX_PATCH_FILES, type SkillEvolutionPatch } from './service';

const log = createLogger('skill.script-repair-drafter');

const MAX_SCRIPT_CONTEXT_CHARS = 10_000;
const MAX_SKILL_MD_CONTEXT_CHARS = 6_000;
const MAX_EVALS_CONTEXT_CHARS = 4_000;

export interface SkillForkSourceSpec {
  sourceKind: 'marketplace' | 'system';
  sourceSkillId: string;
  sourceTitle: string;
  sourceVersion: string;
}

export interface DraftScriptRepairInput {
  userId: string;
  skillId: string;
  envelope: BotTaskKstarEnvelopeRecord;
  /** Optional cross-task failing envelopes for the same skill/script (>= 2 enables cross-task prompt context). */
  relatedEnvelopes?: BotTaskKstarEnvelopeRecord[];
  targetScript?: string;
  errorSummary?: string;
  attributionReason: string;
  runModel: (input: { systemPrompt: string; message: string; signal?: AbortSignal }) => Promise<string>;
  signal?: AbortSignal;
  scan?: (dir: string) => Promise<SkillScriptScanVerdict>;
  scriptTimeoutMs?: number;
  /** Optional pre-model deduplication hook invoked once target script & fingerprint are known. */
  shouldSkipDraft?: (meta: { targetScriptFile: string; errorFingerprint: string }) => string | null | undefined;
}

export type DraftScriptRepairOutcome =
  | {
      drafted: true;
      skillId: string;
      targetScript: string;
      targetTitle: string;
      summary: string;
      plainExplanation: string;
      patches: SkillEvolutionPatch[];
      verification: SkillScriptVerificationSummary;
      errorFingerprint: string;
      forkSource?: SkillForkSourceSpec;
    }
  | {
      drafted: false;
      reason: string;
      securityBlocked?: boolean;
      gateSummary?: string;
    };

interface ResolvedSkillTarget {
  dir: string;
  title: string;
  forkSource?: SkillForkSourceSpec;
}

type ResolveRepairableTargetResult =
  | { ok: true; target: ResolvedSkillTarget }
  | { ok: false; reason: string };

function mapUnsupportedSnapshotReason(kind: string): string {
  if (kind === 'symlink') return 'symlink_skill_files_unsupported';
  if (kind === 'too_large') return 'skill_snapshot_too_large';
  return 'binary_skill_files_unsupported';
}

function checkSnapshotCompatibility(target: ResolvedSkillTarget): ResolveRepairableTargetResult {
  const unsupported = findUnsupportedSkillSnapshotEntry(target.dir);
  if (unsupported) {
    return {
      ok: false,
      reason: mapUnsupportedSnapshotReason(unsupported.kind),
    };
  }
  return { ok: true, target };
}

function readSkillDisplayTitle(dir: string, fallback: string): string {
  try {
    const raw = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
    if (match) {
      const nameLine = /^name:\s*(.+)$/m.exec(match[1]);
      if (nameLine?.[1]) {
        const clean = nameLine[1].trim().replace(/^["']|["']$/g, '').trim();
        if (clean) return clean;
      }
    }
  } catch { /* fallback */ }
  return fallback;
}

function resolveRepairableSkillTarget(userId: string, skillId: string): ResolveRepairableTargetResult {
  if (!safeId(userId) || !safeId(skillId)) return { ok: false, reason: 'unsupported_skill_source' };
  if (isSelfBuiltSkillForUser(userId, skillId)) {
    const dir = path.join(userSkillsDir(userId), skillId);
    if (fs.existsSync(path.join(dir, 'SKILL.md'))) {
      return checkSnapshotCompatibility({ dir, title: readSkillDisplayTitle(dir, skillId) });
    }
  }
  // Official Hub marketplace skill: inspect verifiable version copy (forked only on human approval).
  const mktVersion = installedVersionOf(userId, skillId);
  if (mktVersion && verifyVersionCopy(userId, skillId, mktVersion)) {
    const versionDir = resolveVersionCopy(userId, skillId, mktVersion);
    if (versionDir && fs.existsSync(path.join(versionDir, 'SKILL.md'))) {
      const title = readSkillDisplayTitle(versionDir, skillId);
      return checkSnapshotCompatibility({
        dir: versionDir,
        title,
        forkSource: {
          sourceKind: 'marketplace',
          sourceSkillId: skillId,
          sourceTitle: title,
          sourceVersion: mktVersion,
        },
      });
    }
  }
  const mktDir = userMarketplaceSkillDir(userId, skillId);
  if (mktVersion && fs.existsSync(path.join(mktDir, 'SKILL.md'))) {
    const title = readSkillDisplayTitle(mktDir, skillId);
    return checkSnapshotCompatibility({
      dir: mktDir,
      title,
      forkSource: {
        sourceKind: 'marketplace',
        sourceSkillId: skillId,
        sourceTitle: title,
        sourceVersion: mktVersion,
      },
    });
  }
  // System skill mirror: inspect read-only mirror (forked only on human approval).
  const sysDir = userSystemSkillDir(userId, skillId);
  if (fs.existsSync(path.join(sysDir, 'SKILL.md'))) {
    const updateAt = readSystemSkillUpdateAt(userId, skillId);
    if (updateAt) {
      const title = readSkillDisplayTitle(sysDir, skillId);
      return checkSnapshotCompatibility({
        dir: sysDir,
        title,
        forkSource: {
          sourceKind: 'system',
          sourceSkillId: skillId,
          sourceTitle: title,
          sourceVersion: updateAt,
        },
      });
    }
  }
  return { ok: false, reason: 'unsupported_skill_source' };
}

function listScriptFiles(dir: string): string[] {
  const scriptsRoot = path.join(dir, 'scripts');
  if (!fs.existsSync(scriptsRoot)) return [];
  try {
    return fs.readdirSync(scriptsRoot, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
      .map((entry) => `scripts/${entry.name}`)
      .filter((rel) => isPatchableFile(rel))
      .sort();
  } catch {
    return [];
  }
}

function readBoundedFile(dir: string, rel: string, maxChars: number): string {
  try {
    return fs.readFileSync(path.join(dir, rel), 'utf8').slice(0, maxChars);
  } catch {
    return '';
  }
}

interface ParsedRepairModelOutput {
  summary: string;
  plainExplanation: string;
  patches: SkillEvolutionPatch[];
}

function parseRepairOutput(raw: string): ParsedRepairModelOutput | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      parsed = JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const row = parsed as Record<string, unknown>;
  const summary = typeof row.summary === 'string' && row.summary.trim()
    ? row.summary.trim().slice(0, 300)
    : '';
  const plainExplanation = typeof row.plainExplanation === 'string' && row.plainExplanation.trim()
    ? row.plainExplanation.trim().slice(0, 800)
    : summary;
  const rawPatches = Array.isArray(row.patches) ? row.patches : [];
  const patches: SkillEvolutionPatch[] = [];
  for (const item of rawPatches.slice(0, MAX_PATCH_FILES)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const p = item as Record<string, unknown>;
    const file = typeof p.file === 'string' ? p.file.trim() : '';
    if (!file || !isPatchableFile(file)) continue;
    if (typeof p.content === 'string') {
      patches.push({ file, content: p.content });
    } else if (typeof p.find === 'string' && p.find && typeof p.replace === 'string') {
      patches.push({ file, find: p.find, replace: p.replace });
    }
  }
  if (!summary || !patches.length) return null;
  return { summary, plainExplanation, patches };
}

function buildScriptRepairSystemPrompt(): string {
  return [
    'You are the KSTAR Script Repair Drafter for a CogSeed skill package.',
    'Given a verified runtime script defect and the current skill files, draft a minimal, bounded multi-file repair.',
    'Return ONLY strict JSON (no markdown fences, no commentary):',
    '{',
    '  "summary": "1 concise Simplified Chinese sentence explaining the script fix",',
    '  "plainExplanation": "2-3 plain Simplified Chinese sentences for a non-coding user: (1) what failed, (2) what logic was fixed, (3) what regression test verifies it",',
    '  "patches": [',
    '    { "file": "scripts/<name>", "find": "exact unique snippet", "replace": "fixed snippet" },',
    '    { "file": "evals/evals.json", "content": "{\\"schema_version\\": 2, \\"cases\\": [...]}" }',
    '  ]',
    '}',
    'Hard rules:',
    '- Touch at most 4 files (only scripts/*, evals/evals.json, SKILL.md, references/*.md).',
    '- You MUST include a patch for `evals/evals.json` that keeps ALL existing cases AND adds at least one deterministic `kind: "script"` regression case reproducing the failure.',
    '- Each `kind: "script"` case format: {"id":"reg-...","kind":"script","script":"<basename without extension>","args":[...],"expectExit":0,"expectStdoutContains":"..." | "expectJson":{...} | "expectFile":{"path":"...","minBytes":1}}.',
    '- For existing files prefer exact unique `find`/`replace`; use `content` for `evals/evals.json` or when creating a missing file.',
    '- Note on CogSeed script runner (`bin/run-skill.cjs`): `.js/.mjs/.ts` default export receives `{ args, skillId, skillDir }` and returns a JSON-serializable object; `.py/.sh` receive CLI args (`sys.argv[1:]` / `"$@"`).',
    '- NEVER add network calls, credential/secret reads, dynamic eval/exec, or destructive filesystem commands.',
    '- Never include secrets, tokens, or personal data in test args or code.',
  ].join('\n');
}

function matchesScriptFile(execScript: string | undefined, scriptFile: string): boolean {
  if (!execScript) return false;
  const normalized = execScript.trim().replace(/^scripts[\\/]/, '');
  if (!normalized) return false;
  return scriptFile === `scripts/${normalized}`
    || path.basename(scriptFile, path.extname(scriptFile)) === normalized;
}

export async function draftScriptRepairProposal(
  input: DraftScriptRepairInput,
): Promise<DraftScriptRepairOutcome> {
  const resolved = resolveRepairableSkillTarget(input.userId, input.skillId);
  if (!('target' in resolved)) return { drafted: false, reason: resolved.reason };
  const target = resolved.target;

  const scriptFiles = listScriptFiles(target.dir);
  if (!scriptFiles.length) return { drafted: false, reason: 'no_scripts_in_skill' };

  const failingExecs = (input.envelope.evidence.scriptExecutions || [])
    .filter((exec) => exec.skillId === input.skillId && exec.status !== 'ok');
  const matchedScriptFile = (() => {
    const hint = input.targetScript || failingExecs[failingExecs.length - 1]?.script || '';
    if (hint) {
      const exact = scriptFiles.find((f) => matchesScriptFile(hint, f));
      if (exact) return exact;
    }
    return scriptFiles[0];
  })();
  const matchedFailingExecs = failingExecs.filter((exec) => matchesScriptFile(exec.script, matchedScriptFile));
  const primaryExec = matchedFailingExecs[matchedFailingExecs.length - 1] ?? failingExecs[failingExecs.length - 1];

  const errorFingerprint = computeScriptErrorFingerprint({
    skillId: input.skillId,
    script: matchedScriptFile,
    errorText: primaryExec?.stderrExcerpt || input.errorSummary || input.attributionReason,
    exitCode: primaryExec?.exitCode,
  });

  if (isSkillRepairInCooldown(input.userId, input.skillId, errorFingerprint)) {
    return { drafted: false, reason: 'cooldown_active' };
  }

  const preSkipReason = input.shouldSkipDraft?.({ targetScriptFile: matchedScriptFile, errorFingerprint });
  if (preSkipReason) {
    return { drafted: false, reason: preSkipReason };
  }

  const skillMd = readBoundedFile(target.dir, 'SKILL.md', MAX_SKILL_MD_CONTEXT_CHARS);
  const evalsJson = readBoundedFile(target.dir, 'evals/evals.json', MAX_EVALS_CONTEXT_CHARS);
  const scriptContents: Record<string, string> = {};
  const priorityScripts = [matchedScriptFile, ...scriptFiles.filter((f) => f !== matchedScriptFile)].slice(0, 3);
  let remainingChars = MAX_SCRIPT_CONTEXT_CHARS;
  for (const rel of priorityScripts) {
    if (remainingChars <= 500) break;
    const text = readBoundedFile(target.dir, rel, Math.min(remainingChars, 6_000));
    scriptContents[rel] = text;
    remainingChars -= text.length;
  }

  const distinctRelatedEnvelopes: BotTaskKstarEnvelopeRecord[] = [];
  if (input.relatedEnvelopes?.length) {
    const seenEnvIds = new Set<string>();
    for (const env of [input.envelope, ...input.relatedEnvelopes]) {
      if (!env?.id || seenEnvIds.has(env.id)) continue;
      seenEnvIds.add(env.id);
      distinctRelatedEnvelopes.push(env);
    }
  }
  const crossTaskFailureSamples = distinctRelatedEnvelopes.length >= 2
    ? distinctRelatedEnvelopes
      .map((env) => {
        const envFailing = (env.evidence.scriptExecutions || [])
          .filter((exec) => exec.skillId === input.skillId && exec.status !== 'ok');
        const exec = [...envFailing].reverse().find((e) => matchesScriptFile(e.script, matchedScriptFile))
          ?? envFailing[envFailing.length - 1];
        if (!exec) return null;
        return {
          envelopeId: env.id,
          title: (redactScriptTelemetryText(env.title, 120) || env.title).slice(0, 120),
          goalExcerpt: redactScriptTelemetryText(env.goalText, 240) || '',
          script: exec.script,
          ...(exec.argsSummary ? { argsSummary: redactScriptTelemetryText(exec.argsSummary, 200) } : {}),
          status: exec.status,
          ...(exec.exitCode !== undefined ? { exitCode: exec.exitCode } : {}),
          ...(exec.stderrExcerpt ? { stderrExcerpt: redactScriptTelemetryText(exec.stderrExcerpt, 300) } : {}),
          ...(env.userConfirmation?.note ? { userFeedback: redactScriptTelemetryText(env.userConfirmation.note, 200) } : {}),
          at: exec.at || env.closedAt || env.updatedAt,
        };
      })
      .filter((row): row is NonNullable<typeof row> => Boolean(row))
      .slice(0, 5)
    : [];

  const basePayload = {
    skillId: input.skillId,
    skillTitle: target.title,
    targetScript: matchedScriptFile,
    allScripts: scriptFiles,
    taskGoal: input.envelope.goalText.slice(0, 600),
    attributionReason: input.attributionReason.slice(0, 600),
    errorSummary: redactScriptTelemetryText(input.errorSummary || primaryExec?.stderrExcerpt || '', 800) || '',
    scriptExecutions: (matchedFailingExecs.length ? matchedFailingExecs : failingExecs).slice(-4),
    ...(crossTaskFailureSamples.length >= 2 ? {
      crossTaskFailures: {
        distinctFailingTasks: distinctRelatedEnvelopes.length,
        note: 'Recurring failure observed across multiple independent tasks. Fix the underlying bug across all failing inputs rather than overfitting to one task, and include regression case(s) covering these failure inputs.',
        samples: crossTaskFailureSamples,
      },
    } : {}),
    userFeedback: input.envelope.userConfirmation?.note?.slice(0, 400) || '',
    files: {
      'SKILL.md': skillMd,
      ...(evalsJson ? { 'evals/evals.json': evalsJson } : {}),
      ...scriptContents,
    },
  };

  let lastFailureFeedback = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const message = attempt === 0
      ? JSON.stringify(basePayload)
      : JSON.stringify({
        ...basePayload,
        previousAttemptGateFailure: lastFailureFeedback,
        retryInstruction: 'Fix ONLY the deterministic gate/test failure reported above. Keep changes minimal and compliant.',
      });

    let raw = '';
    try {
      raw = await input.runModel({
        systemPrompt: buildScriptRepairSystemPrompt(),
        message,
        signal: input.signal,
      });
    } catch (err) {
      return { drafted: false, reason: `drafter_model_error:${(err as Error).message}` };
    }

    const parsed = parseRepairOutput(raw);
    if (!parsed) {
      lastFailureFeedback = 'Output was not valid JSON matching the required schema with summary and patches.';
      continue;
    }

    // Sensitivity check before running any files or persisting.
    try {
      assertNotForbiddenToPersist([
        parsed.summary,
        parsed.plainExplanation,
        ...parsed.patches.flatMap((p) => [p.file, p.find ?? '', p.replace ?? '', p.content ?? '']),
      ]);
    } catch (err) {
      log.warn('script repair blocked by sensitivity gate', {
        userId: input.userId,
        skillId: input.skillId,
        error: (err as Error).message,
      });
      return { drafted: false, reason: 'sensitivity_blocked', securityBlocked: true };
    }

    const verified = await verifySkillScriptEvolution({
      userId: input.userId,
      skillId: input.skillId,
      baselineDir: target.dir,
      patches: parsed.patches,
      plainExplanation: parsed.plainExplanation,
      ...(input.scan ? { scan: input.scan } : {}),
      ...(input.scriptTimeoutMs ? { scriptTimeoutMs: input.scriptTimeoutMs } : {}),
    });

    if (verified.securityBlocked) {
      // Zero retries when security or attack-surface escalation triggers!
      log.warn('script repair aborted by security/escalation gate', {
        userId: input.userId,
        skillId: input.skillId,
        failureSummary: verified.failureSummary,
      });
      return {
        drafted: false,
        reason: 'security_blocked',
        securityBlocked: true,
        gateSummary: verified.failureSummary,
      };
    }

    if (verified.ok) {
      return {
        drafted: true,
        skillId: input.skillId,
        targetScript: matchedScriptFile,
        targetTitle: target.title,
        summary: parsed.summary,
        plainExplanation: parsed.plainExplanation,
        patches: parsed.patches,
        verification: verified.verification,
        errorFingerprint,
        ...(target.forkSource ? { forkSource: target.forkSource } : {}),
      };
    }

    lastFailureFeedback = verified.failureSummary;
  }

  return {
    drafted: false,
    reason: 'gates_failed_after_retry',
    gateSummary: lastFailureFeedback,
  };
}
