/**
 * Skill trust ledger — security receipts and re-scan triggers.
 *
 * The gap this closes: a skill is scanned once at install time and then never
 * checked again. Nothing detects post-install edits, and a ruleset upgrade does
 * not invalidate verdicts reached under the old rules. So the strongest
 * statement the product could previously make was "this passed, at some point,
 * under some version of the rules".
 *
 * A receipt binds a verdict to the exact thing that was scanned:
 *
 *     payload_hash + validator_version + rule_profile  →  decision
 *
 * Any of those three changing invalidates the receipt. That is what makes
 * "re-check when the content changed" and "re-check when the rules changed"
 * mechanical rather than a matter of remembering to.
 *
 * Deliberately NOT a cache. A receipt answers "is the previous verdict still
 * applicable", never "skip the scan". Callers ask `isReceiptStale` and rescan
 * when it says so; a missing receipt always means rescan.
 *
 * Storage is `<uid>/local/`: this is derived, machine-local state. It must not
 * sync, because a receipt vouches for bytes on *this* disk.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { userLocalRoot } from '../paths';
import { safeId, writeTextAtomicSync, nowIso, readJsonSync } from '../storage';
import { skillIdToFileStem, fileStemToSkillId } from './skill_id';
import { securityNotableOf, securityVerdictOf, type SecurityVerdict } from './skill_verdict';
import { createLogger } from '../logger';
import { VALIDATOR_VERSION } from '../quality';
import { marketplaceContentTreeHash } from '../util/marketplace-tree-hash';

const log = createLogger('skill-trust');

/** Verdict recorded in a receipt. Mirrors the validator's severity model. */
export type ReceiptDecision = 'pass' | 'risk' | 'blocked';

export interface SecurityReceipt {
  skillId: string;
  /**
   * Digest of the scanned tree. Uses the same cross-language tree hash as
   * marketplace installs so a receipt and an install manifest describe the
   * same bytes, and its skip-list matches the validator's own walk — the hash
   * therefore covers exactly what was scanned.
   */
  payloadHash: string;
  /** Validator build that produced the verdict. */
  validatorVersion: string;
  /**
   * Ruleset identity, separate from `validatorVersion` so a rules-only change
   * can invalidate receipts without a code release.
   */
  ruleProfile: string;
  decision: ReceiptDecision;
  violationCount: number;
  /** Highest-severity rule, for explaining a stale/blocked verdict. */
  topRule?: string;
  /**
   * Severity of `topRule`. Persisted alongside it because `decision: 'risk'`
   * collapses every level into one bucket — a missing `_meta.json` category
   * (MEDIUM) and a shell-injection pattern both land there. Consumers that
   * present the verdict to a user need the level to avoid labelling the whole
   * library "has findings"; recomputing it would mean a second full scan.
   *
   * Optional: receipts written before this field existed simply lack it, and a
   * missing level is treated as "not notable" rather than assumed severe.
   */
  topLevel?: 'EXTREME' | 'MEDIUM' | 'LOW';
  /**
   * Which rule set produced this verdict.
   *
   * `deep` means the full skill-sentry ruleset ran; `local` means only the
   * built-in regex subset did, because the scanner was unavailable. The two are
   * not equivalent — a payload in `tests/` is blocked by the former and passes
   * the latter — so a `local` receipt is weaker evidence and must be
   * distinguishable rather than presented as an equally trustworthy pass.
   *
   * Optional: receipts written before this field existed lack it, and are
   * treated as `local` (the conservative reading, since deep scanning at
   * re-verification time did not exist when they were written).
   */
  scanner?: 'deep' | 'local';
  /**
   * Which check produced a `blocked` verdict.
   *
   * `deep` means skill-sentry blocked it; `local` means the declaration/red-flag
   * validator did while the deep scan itself passed. The two are not the same
   * claim, and a row that shows "已拦截" next to the deep scanner's 100 has to
   * say which one it is — otherwise the pair reads as a scoring bug.
   *
   * Optional: receipts written before this field existed simply lack it, and the
   * UI falls back to the unqualified "已拦截".
   */
  verdictSource?: 'local' | 'deep';
  scannedAt: string;
  /**
   * 0-100 score from the deep scanner, when one ran.
   *
   * Optional because receipts predate the scanner and because a scan can be
   * unavailable; absent means "no score to show", not zero.
   */
  securityScore?: number;
  /** Scanner build that produced the verdict, e.g. skill-sentry's version. */
  scannerVersion?: string;
  /** Ruleset the scanner loaded, e.g. `ruleset v1.0.0: text-rules.yaml`. */
  rulesetVersion?: string;
  /**
   * True when the scan ran inside the isolation sandbox.
   *
   * Recorded because the UI must not present a non-isolated scan as isolated
   * verification — the spec forbids overstating a degraded check.
   */
  isolated?: boolean;
  /**
   * True when the scanner fell back to its smaller built-in rules because the
   * versioned ruleset could not load (missing PyYAML).
   *
   * Persisted rather than inferred: a verdict produced by fallback rules has
   * materially weaker coverage — measured, an SSH-key exfiltration sample scores
   * ALLOW/100 on fallback rules and DO_NOT_INSTALL/20 on the real set — and the
   * spec forbids showing a degraded check as a clean pass.
   */
  rulesDegraded?: boolean;
  /**
   * Attack-surface counts from the deep scan.
   *
   * Counts and categories only — never the matched source text, which may itself
   * be the credential that was about to leak (the same rule the import-time
   * reason lines follow).
   *
   * Persisted so the panel can explain a *passing* verdict, not just a rejected
   * one. Before this, a blocked import listed its egress and dynamic-exec points
   * while an installed skill showed nothing: the product explained itself when
   * refusing the user and went silent when protecting them. A clean scan that
   * found one persistence point is still worth showing.
   */
  attackSurface?: {
    egressPoints: number;
    dynamicExecPoints: number;
    persistencePoints: number;
    hasBinaries: boolean;
  };
  /**
   * Instruction-type risk carried over from the scan.
   *
   * Persisted because the panel reads receipts, not live scans: without this a
   * finding would exist only for the moment of install and vanish from the
   * skill's record. Segments are kept so the panel can quote the passage — a
   * bare "suspicious" gives the user nothing to judge, and this verdict is
   * surfaced for judgement rather than enforced.
   */
  instructionRisk?: {
    status: 'clean' | 'suspicious' | 'unavailable';
    segments: Array<{ file: string; line: number; text: string; signal: string }>;
  };
  /**
   * Skill security-declaration check, from the declaration engine.
   *
   * ADVISORY ONLY — this never changes `decision`.
   *
   * What the engine actually checks is narrower than its name suggests, and the
   * difference matters: it validates the *declaration's internal consistency* —
   * whether the manifest's own fields contradict each other, and whether required
   * entries are present and non-placeholder. It does NOT read the skill's code.
   *
   * Measured, so it is not mistaken for a stronger guarantee later: a manifest
   * declaring `network.enabled: false` alongside a bundled script that calls
   * `requests.post` returns PASS. `SEC-NETWORK-003` — the rule that sounds like it
   * would catch this — tests `actions.allowed[].external_network`, another
   * declared field. Code behaviour is the deep scanner's job and stays that way;
   * a `pass` here means "the paperwork is coherent", never "the code was checked".
   *
   * So a mismatch is an authoring gap, and a skill can be perfectly safe with no
   * declaration at all — which is why this never touches the verdict.
   *
   * `absent` is the common case and is deliberately distinct from `pass`: no
   * shipped skill carries a security manifest today, and reporting "checked and
   * clean" for a file that does not exist would be a false claim. `unavailable`
   * means the engine itself could not run — infrastructure failure, never
   * evidence about the content.
   *
   * Findings are capped and carry rule ids plus messages so a panel can explain
   * the gap; the engine's own verdict string is kept for diagnosis.
   */
  declarationCheck?: {
    status: 'pass' | 'pass_with_warnings' | 'needs_input' | 'mismatch' | 'absent' | 'unavailable';
    /** The engine's own result string, when it produced a parseable report. */
    engineResult?: string;
    findings?: Array<{ ruleId: string; severity: string; message: string }>;
  };
  /**
   * The install happened because the user accepted a risk the gate had refused.
   *
   * Persisted so the skill panel can keep saying so. Without it an override
   * would be invisible a day later: the skill would sit in the list looking like
   * any other, and the one fact worth remembering about it — that nothing
   * verified it and someone chose to proceed — would be gone.
   *
   * `outcome` is the verdict that was waived, kept because "user accepted a
   * risk" is not actionable on its own; which risk is the part worth showing.
   */
  userOverride?: {
    outcome: string;
    at: number;
    /**
     * When the override stops applying, as epoch ms. Absent = no expiry.
     *
     * Install-time overrides are written without it (the user accepted that
     * payload at that moment). Overrides granted *after* the fact — a skill
     * already installed and then refused, typically after a ruleset upgrade —
     * carry one, because "this is a false positive" is a claim with a shelf
     * life: the rules will change, and a permanent waiver would outlive the
     * evidence it was based on.
     */
    expiresAt?: number;
    /** Why the user waived the refusal. Free text, capped, shown in the UI. */
    reason?: string;
  };
  /**
   * What the import path removed before scanning, when that changed coverage.
   *
   * Red-team F-10 (2026-11-04): a folder import copies the source through a
   * filter (`packages.json`, lockfiles, symlinks, `dist/` … are dropped), and the
   * deep scan runs on the *copy*. So `pass` can mean "the dangerous file was
   * stripped", which reads as "we inspected it and it was fine". The two are
   * different claims, and only one of them is true.
   *
   * `securityRelevant` lists the dropped entries that could have carried
   * behaviour (`package.json` install hooks, lockfiles, symlinks). Non-empty
   * means the verdict describes a SUBSET of what the user picked, so the receipt
   * is `risk` rather than `pass` even when the scan cleared the copy.
   */
  normalization?: {
    skipped: number;
    securityRelevant: string[];
  };
  /**
   * Hash over the skill's DECLARED dependencies: the "External dependencies"
   * section of SKILL.md plus any dependency-manifest files (requirements.txt,
   * package.json, pyproject.toml, ...). Spec §4.4 binds the verdict to this
   * dimension so a dependency-only republish is distinguishable in audit.
   *
   * Evidence field, not a gate: the payload tree hash already covers these
   * files, so `payload_changed` fires first when they change. Recording the
   * dimension separately costs nothing and keeps receipts exportable against
   * the spec's field list without inventing a second gate.
   */
  dependencyHash?: string;
  /**
   * Hash over the skill's declared permissions: `schemas.json.runtime_contracts`
   * canonicalized. `'none'` is the constant for skills without a schema — a
   * distinct value, never a false "matches".
   */
  permissionHash?: string;
}

/** Why a receipt no longer applies. `null` when it still does. */
export type StaleReason =
  | 'no_receipt'
  | 'payload_changed'
  | 'validator_upgraded'
  | 'ruleset_changed'
  | 'payload_unreadable'
  // The deep scanner's ruleset is a *different* identity from the declaration
  // profile above, and a receipt records it as `rulesetVersion`. Kept separate so
  // an audit can tell which of the two moved.
  | 'scanner_ruleset_changed'
  // A blocked receipt whose scanner build has moved on: the rules that refused
  // it are not the rules that would refuse it today, and a false positive fixed
  // in the engine would otherwise keep the skill blocked forever ("重新检查"
  // short-circuits on a hash-valid receipt).
  | 'scanner_upgraded'
  // A blocked receipt written before `verdictSource` existed: one rescan fills it
  // in so the UI can name the check that refused the skill.
  | 'blocked_source_missing'
  // The security scanner is verified by pinned tree hash rather than by content
  // scanning (see features/scanner_trust). These record which of those checks
  // applied, so a scanner admitted without a pin is distinguishable in an audit
  // from one whose hash actually matched.
  | 'scanner_unpinned'
  | 'scanner_tampered'
  | 'scanner_unreadable';

export interface StaleVerdict {
  stale: boolean;
  reason: StaleReason | null;
}

/**
 * Current ruleset identity.
 *
 * Tied to `VALIDATOR_VERSION` today because rules ship with the validator. It
 * exists as its own field so that an independently-versioned rule pack can
 * change this without a validator bump — the receipt contract does not need to
 * change when that happens.
 */
export function currentRuleProfile(): string {
  return `builtin@${VALIDATOR_VERSION}`;
}

/**
 * Ruleset version of the deep scanner, or `''` when it cannot be read.
 *
 * Loaded lazily: `isReceiptStale` is synchronous and sits on the load path for
 * every skill, while `security/sentry-adapter` pulls in the model client and the
 * prompt loader. `skill_reverify` avoids the same import at module scope for the
 * same reason (`_isScannerAbsentByBuild`). A failure here yields `''`, which
 * callers must read as "unknown" and skip — never as "changed".
 */
function currentScannerVersion(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const adapter = require('./security/sentry-adapter') as { currentScannerVersion?: () => string };
    return adapter.currentScannerVersion?.() || '';
  } catch {
    return '';
  }
}

function currentScannerRulesetVersion(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const adapter = require('./security/sentry-adapter') as { resolveRulesetVersion?: () => string };
    return adapter.resolveRulesetVersion?.() || '';
  } catch {
    return '';
  }
}

function _receiptsDir(uid: string): string {
  return path.join(userLocalRoot(uid), 'skill_trust');
}

function _receiptFile(uid: string, skillId: string, agentId?: string): string {
  // `safeId` rejects `:`, so an external id (`claude:name`) is encoded to a
  // filesystem-safe stem. `.` cannot occur in an internal id, so the mapping is
  // injective and cannot collide with a hex or name receipt.
  const stem = skillIdToFileStem(skillId);
  if (!stem) throw new Error('invalid skill id');
  // Agent-private skills share a skillId namespace with standalone installs
  // (`userMarketplaceAgentSkillsDir`), so their receipts are namespaced by
  // agent: `${agentId}__${skillId}.json`. Without the prefix a private skill
  // that shadows a standalone id would verify the WRONG bytes — the exact
  // trap documented in skill-registry's private branch.
  const name = agentId ? `${agentId}__${stem}.json` : `${stem}.json`;
  return path.join(_receiptsDir(uid), name);
}

const DEP_MANIFEST_NAMES: ReadonlySet<string> = new Set([
  'requirements.txt', 'package.json', 'package-lock.json', 'yarn.lock',
  'pyproject.toml', 'Pipfile', 'Pipfile.lock', 'Gemfile', 'Gemfile.lock',
  'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock', 'composer.json', 'composer.lock',
]);

/** Value recorded when a skill declares no machine-readable permissions. */
export const PERMISSION_HASH_NONE = 'none';

function _hashText(parts: string[]): string {
  return `sha256:${crypto.createHash('sha256').update(parts.join('\n'), 'utf8').digest('hex')}`;
}

/** Stable serialization for hashing: keys sorted at every depth, so the same
 *  semantic object hashes identically regardless of key order in the file. */
function _stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(_stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value as object).sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${_stableStringify((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Hash over the skill's DECLARED dependencies: the "External dependencies"
 * section of SKILL.md plus any dependency-manifest files. Bounded: a hostile
 * tree cannot grow the scan unboundedly (each manifest is capped at 64KiB and
 * at most 32 manifests are read).
 */
export function currentDependencyHash(skillDir: string): string {
  const parts: string[] = [];
  const manifests: Array<{ rel: string; content: string }> = [];
  const walk = (dir: string, rel: string): void => {
    if (manifests.length >= 32) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (manifests.length >= 32) return;
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '__pycache__') continue;
      const full = path.join(dir, e.name);
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { walk(full, childRel); continue; }
      if (!DEP_MANIFEST_NAMES.has(e.name.toLowerCase())) continue;
      try {
        const stat = fs.statSync(full);
        if (stat.size > 64 * 1024) continue;
        manifests.push({ rel: childRel, content: fs.readFileSync(full, 'utf8') });
      } catch { /* unreadable manifest is simply not part of the hash */ }
    }
  };
  walk(skillDir, '');
  manifests.sort((a, b) => a.rel.localeCompare(b.rel));
  for (const m of manifests) parts.push(`@@${m.rel}
${m.content}`);
  // The declared-dependencies section of SKILL.md, when present.
  try {
    const md = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
    const section = /(?:##|#)\s*External dependencies?[^\n]*\n([\s\S]*?)(?=\n##|\n#|$)/i.exec(md);
    if (section) parts.push(`@@SKILL.md#deps
${section[1].trim()}`);
  } catch { /* no SKILL.md — nothing to add */ }
  return _hashText(parts);
}

/**
 * Hash over the skill's declared permissions: `schemas.json.runtime_contracts`
 * canonicalized (sorted keys, stable serialization). `PERMISSION_HASH_NONE`
 * when the skill declares none — a distinct value, never a false match.
 */
export function currentPermissionHash(skillDir: string): string {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(skillDir, 'schemas.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return PERMISSION_HASH_NONE;
    throw error;
  }
  const invalid = () => _hashText(['invalid-schema', raw]);
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return invalid(); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return invalid();
  const rc = (parsed as Record<string, unknown>).runtime_contracts;
  if (rc === undefined) return PERMISSION_HASH_NONE;
  if (!rc || typeof rc !== 'object' || Array.isArray(rc)) return invalid();
  return _hashText([_stableStringify(rc)]);
}

/** Hash a skill directory. Returns '' when unreadable or empty. */
export function skillPayloadHash(skillDir: string): string {
  try {
    return marketplaceContentTreeHash(skillDir);
  } catch {
    return '';
  }
}

/**
 * Validate a persisted attack surface, or return nothing.
 *
 * All-or-nothing on purpose: a surface with one unreadable count would otherwise
 * render that count as 0, and "0 egress points" claims a clean result where the
 * truth is "we could not read it".
 */
function _readAttackSurface(raw: unknown): { attackSurface?: SecurityReceipt['attackSurface'] } {
  if (!raw || typeof raw !== 'object') return {};
  const s = raw as Record<string, unknown>;
  const count = (v: unknown): number | null =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1e6 ? v : null;
  const egressPoints = count(s.egressPoints);
  const dynamicExecPoints = count(s.dynamicExecPoints);
  const persistencePoints = count(s.persistencePoints);
  if (egressPoints === null || dynamicExecPoints === null || persistencePoints === null) return {};
  if (typeof s.hasBinaries !== 'boolean') return {};
  return {
    attackSurface: { egressPoints, dynamicExecPoints, persistencePoints, hasBinaries: s.hasBinaries },
  };
}

/**
 * Validate a persisted instruction-risk block.
 *
 * Unknown status strings are dropped rather than passed through: the panel keys
 * its wording off this value, and an unrecognised status would render as neither
 * a warning nor a clean result. Segments are rebuilt field by field — they
 * originate in skill text, i.e. untrusted input, and they are echoed to the UI.
 */
function _readInstructionRisk(raw: unknown): { instructionRisk?: SecurityReceipt['instructionRisk'] } {
  if (!raw || typeof raw !== 'object') return {};
  const r = raw as Record<string, unknown>;
  if (r.status !== 'clean' && r.status !== 'suspicious' && r.status !== 'unavailable') return {};
  const segments = Array.isArray(r.segments)
    ? r.segments.flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return [];
      const e = entry as Record<string, unknown>;
      if (typeof e.file !== 'string' || typeof e.text !== 'string') return [];
      const line = typeof e.line === 'number' && Number.isInteger(e.line) && e.line > 0
        ? e.line
        : 1;
      return [{
        file: e.file.slice(0, 256),
        line,
        text: e.text.slice(0, 400),
        signal: typeof e.signal === 'string' ? e.signal.slice(0, 64) : 'unknown',
      }];
    })
    : [];
  return { instructionRisk: { status: r.status, segments } };
}

/**
 * Validate a persisted declaration check record.
 *
 * Status is whitelisted for the same reason as `instructionRisk`: the panel keys
 * its wording off this value, and an unrecognised status would render as neither
 * a warning nor a clean result. Findings are rebuilt field by field and capped —
 * their messages quote the skill's own manifest, i.e. untrusted input that is
 * echoed to the UI, and an engine run on a pathological tree could otherwise
 * produce an unbounded list.
 */
const _DECLARATION_STATUSES = new Set([
  'pass', 'pass_with_warnings', 'needs_input', 'mismatch', 'absent', 'unavailable',
]);
const _DECLARATION_FINDING_CAP = 20;

function _readDeclarationCheck(raw: unknown): { declarationCheck?: SecurityReceipt['declarationCheck'] } {
  if (!raw || typeof raw !== 'object') return {};
  const r = raw as Record<string, unknown>;
  if (typeof r.status !== 'string' || !_DECLARATION_STATUSES.has(r.status)) return {};
  const status = r.status as NonNullable<SecurityReceipt['declarationCheck']>['status'];
  const findings = Array.isArray(r.findings)
    ? r.findings.slice(0, _DECLARATION_FINDING_CAP).flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return [];
      const e = entry as Record<string, unknown>;
      if (typeof e.ruleId !== 'string' || !e.ruleId) return [];
      return [{
        ruleId: e.ruleId.slice(0, 64),
        severity: typeof e.severity === 'string' ? e.severity.slice(0, 32) : 'unknown',
        message: typeof e.message === 'string' ? e.message.slice(0, 400) : '',
      }];
    })
    : [];
  return {
    declarationCheck: {
      status,
      ...(typeof r.engineResult === 'string' && r.engineResult
        ? { engineResult: r.engineResult.slice(0, 64) }
        : {}),
      ...(findings.length ? { findings } : {}),
    },
  };
}

/**
 * Validate a persisted override record.
 *
 * Dropped entirely when malformed rather than partially reconstructed: a record
 * claiming an override with no readable verdict would render as a warning with
 * nothing behind it, which is worse than no warning at all.
 */
function _readUserOverride(raw: unknown): { userOverride?: SecurityReceipt['userOverride'] } {
  if (!raw || typeof raw !== 'object') return {};
  const o = raw as Record<string, unknown>;
  if (typeof o.outcome !== 'string' || !o.outcome) return {};
  const at = typeof o.at === 'number' && Number.isFinite(o.at) && o.at > 0 ? o.at : 0;
  if (!at) return {};
  const expiresAt = typeof o.expiresAt === 'number' && Number.isFinite(o.expiresAt) && o.expiresAt > at
    ? o.expiresAt : undefined;
  const reason = typeof o.reason === 'string' && o.reason.trim()
    ? o.reason.trim().slice(0, 200) : undefined;
  return {
    userOverride: {
      outcome: o.outcome.slice(0, 64),
      at,
      ...(expiresAt ? { expiresAt } : {}),
      ...(reason ? { reason } : {}),
    },
  };
}

function _readNormalization(raw: unknown): { normalization?: SecurityReceipt['normalization'] } {
  if (!raw || typeof raw !== 'object') return {};
  const o = raw as Record<string, unknown>;
  const skipped = typeof o.skipped === 'number' && Number.isFinite(o.skipped) && o.skipped >= 0
    ? Math.trunc(o.skipped) : 0;
  const list = Array.isArray(o.securityRelevant)
    ? o.securityRelevant.filter((v): v is string => typeof v === 'string').slice(0, 20)
    : [];
  if (!skipped && list.length === 0) return {};
  return { normalization: { skipped, securityRelevant: list } };
}

/**
 * 一个 Agent 的私有 Skill 回执（`<agentId>__<skillId>.json`）的快照与还原。
 *
 * 更新已装 Agent 时，新版本的深扫会按同一个键覆盖旧回执；更新中途失败要把旧版目录换回来，回执也必须
 * 跟着换回去，否则旧私有 Skill 的树摘要与回执对不上，会被当成被篡改而拒绝加载（旧版"保留"了却用不了）。
 */
export function snapshotAgentReceipts(uid: string, agentId: string): Array<[string, Buffer]> {
  const out: Array<[string, Buffer]> = [];
  const dir = _receiptsDir(uid);
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const name of names) {
    if (!name.startsWith(`${agentId}__`) || !name.endsWith('.json')) continue;
    try { out.push([name, fs.readFileSync(path.join(dir, name))]); } catch { /* 读不到就不还原这一份 */ }
  }
  return out;
}

export function restoreAgentReceipts(uid: string, agentId: string, snapshot: ReadonlyArray<[string, Buffer]>): void {
  const dir = _receiptsDir(uid);
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(`${agentId}__`) && name.endsWith('.json')) fs.rmSync(path.join(dir, name), { force: true });
    }
  } catch { /* 目录不存在：没有可清的 */ }
  if (!snapshot.length) return;
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, bytes] of snapshot) fs.writeFileSync(path.join(dir, name), bytes);
}

export function readReceipt(uid: string, skillId: string, agentId?: string): SecurityReceipt | null {
  if (!safeId(uid) || !skillIdToFileStem(skillId)) return null;
  if (agentId !== undefined && !safeId(agentId)) return null;
  const raw = readJsonSync<Partial<SecurityReceipt>>(_receiptFile(uid, skillId, agentId));
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.payloadHash !== 'string' || !raw.payloadHash) return null;
  if (raw.decision !== 'pass' && raw.decision !== 'risk' && raw.decision !== 'blocked') return null;
  return {
    skillId,
    payloadHash: raw.payloadHash,
    validatorVersion: String(raw.validatorVersion || ''),
    ruleProfile: String(raw.ruleProfile || ''),
    decision: raw.decision,
    violationCount: Number(raw.violationCount || 0),
    ...(typeof raw.topRule === 'string' ? { topRule: raw.topRule } : {}),
    ...(raw.topLevel === 'EXTREME' || raw.topLevel === 'MEDIUM' || raw.topLevel === 'LOW'
      ? { topLevel: raw.topLevel }
      : {}),
    // Must be read back, not just written: the deep re-verification path decides
    // whether to reuse a receipt by checking this field, so dropping it here
    // would make every receipt look local-only and force a full rescan on every
    // single check. Anything other than the literal 'deep' is treated as local —
    // receipts predating this field then read as the weaker, conservative value.
    ...(raw.scanner === 'deep' || raw.scanner === 'local' ? { scanner: raw.scanner } : {}),
    // Without this the source never reaches the table: `readReceipt` rebuilds
    // from an allowlist, so a field missing here vanishes for every caller.
    ...(raw.verdictSource === 'local' || raw.verdictSource === 'deep'
      ? { verdictSource: raw.verdictSource } : {}),
    // Deep-scan disclosures. Same reason: this function rebuilds the object from
    // an allowlist, so a field absent here is invisible to every caller no matter
    // what was written. The skills panel reads all five to state how strong the
    // check was — a score, which ruleset ran, and whether the run was isolated —
    // and omitting them silently downgraded every badge to a bare verdict.
    ...(typeof raw.securityScore === 'number' && Number.isFinite(raw.securityScore)
      ? { securityScore: raw.securityScore } : {}),
    ...(typeof raw.scannerVersion === 'string' && raw.scannerVersion
      ? { scannerVersion: raw.scannerVersion } : {}),
    ...(typeof raw.rulesetVersion === 'string' && raw.rulesetVersion
      ? { rulesetVersion: raw.rulesetVersion } : {}),
    ...(typeof raw.isolated === 'boolean' ? { isolated: raw.isolated } : {}),
    // Only `true` is carried: absent and false both mean "rules were fine", and
    // a malformed value must not read as a degradation that did not happen.
    ...(raw.rulesDegraded === true ? { rulesDegraded: true } : {}),
    // Every count is validated individually and the whole object dropped if any
    // is unusable: a partially-read surface would render as "0 egress points",
    // which reads as a stronger result than "unknown".
    ...(_readAttackSurface(raw.attackSurface)),
    ...(_readInstructionRisk(raw.instructionRisk)),
    ...(_readDeclarationCheck(raw.declarationCheck)),
    ...(_readUserOverride(raw.userOverride)),
    ...(_readNormalization(raw.normalization)),
    ...(typeof raw.dependencyHash === 'string' && raw.dependencyHash
      ? { dependencyHash: raw.dependencyHash } : {}),
    ...(typeof raw.permissionHash === 'string' && raw.permissionHash
      ? { permissionHash: raw.permissionHash } : {}),
    scannedAt: String(raw.scannedAt || ''),
  };
}

/**
 * Persist a verdict.
 *
 * NOTE for anyone adding a field: a receipt field has to be declared in FOUR
 * independent allowlists before a user can see it, and skipping any one of them
 * fails silently — no type error, the value simply vanishes.
 *
 *   1. `SecurityReceipt` (the shape)
 *   2. this function's `input` type and its spread below (write)
 *   3. `readReceipt`'s rebuild (read — it reconstructs from an allowlist and
 *      drops anything unlisted)
 *   4. the `security` view in `features/skills.ts` (forward to the renderer)
 *
 * Every field added during this work — `scanner`, then the four disclosure
 * fields, then `attackSurface` — was initially lost at one of these layers and
 * only found by asserting the value in the UI rather than at the write site. Add
 * a round-trip test with each new field; a write-side assertion alone will pass
 * while the panel still shows nothing.
 */
export function writeReceipt(
  uid: string,
  skillId: string,
  input: {
    payloadHash: string;
    decision: ReceiptDecision;
    violationCount: number;
    topRule?: string;
    topLevel?: 'EXTREME' | 'MEDIUM' | 'LOW';
    scanner?: 'deep' | 'local';
    verdictSource?: 'local' | 'deep';
    securityScore?: number;
    scannerVersion?: string;
    rulesetVersion?: string;
    isolated?: boolean;
    rulesDegraded?: boolean;
    attackSurface?: SecurityReceipt['attackSurface'];
    instructionRisk?: SecurityReceipt['instructionRisk'];
    declarationCheck?: SecurityReceipt['declarationCheck'];
    userOverride?: SecurityReceipt['userOverride'];
    normalization?: SecurityReceipt['normalization'];
    dependencyHash?: string;
    permissionHash?: string;
  },
  agentId?: string,
): SecurityReceipt {
  if (!safeId(uid)) throw new Error('invalid uid');
  if (agentId !== undefined && !safeId(agentId)) throw new Error('invalid agent id');
  const receipt: SecurityReceipt = {
    skillId,
    payloadHash: input.payloadHash,
    validatorVersion: VALIDATOR_VERSION,
    ruleProfile: currentRuleProfile(),
    decision: input.decision,
    violationCount: input.violationCount,
    ...(input.topRule ? { topRule: input.topRule } : {}),
    ...(input.topLevel ? { topLevel: input.topLevel } : {}),
    ...(input.scanner ? { scanner: input.scanner } : {}),
    ...(input.decision === 'blocked' && input.verdictSource
      ? { verdictSource: input.verdictSource } : {}),
    ...(typeof input.securityScore === 'number' ? { securityScore: input.securityScore } : {}),
    ...(input.scannerVersion ? { scannerVersion: input.scannerVersion } : {}),
    ...(input.rulesetVersion ? { rulesetVersion: input.rulesetVersion } : {}),
    ...(typeof input.isolated === 'boolean' ? { isolated: input.isolated } : {}),
    ...(input.rulesDegraded ? { rulesDegraded: true } : {}),
    ...(input.attackSurface ? { attackSurface: { ...input.attackSurface } } : {}),
    ...(input.instructionRisk ? { instructionRisk: input.instructionRisk } : {}),
    ...(input.declarationCheck ? { declarationCheck: input.declarationCheck } : {}),
    ...(input.userOverride ? { userOverride: input.userOverride } : {}),
    ...(input.normalization ? { normalization: input.normalization } : {}),
    ...(input.dependencyHash ? { dependencyHash: input.dependencyHash } : {}),
    ...(input.permissionHash ? { permissionHash: input.permissionHash } : {}),
    scannedAt: nowIso(),
  };
  const file = _receiptFile(uid, skillId, agentId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeTextAtomicSync(file, JSON.stringify(receipt, null, 2));
  return receipt;
}

/**
 * Map a scan outcome onto the decision a receipt records.
 *
 * The reason this is a function rather than an inline ternary: the receipt is the
 * durable audit record, and the audit record must not be *happier* than the scan
 * that produced it. It used to be `outcome === 'restricted' ? 'risk' : 'pass'`,
 * which had two consequences (red-team F-05/F-07, 2026-11-04):
 *
 *   - a user who consciously overrode a *blocked* verdict got a receipt saying
 *     `pass` — the record of what they accepted was erased by the act of
 *     accepting it, and the load gate then treated the skill as clean;
 *   - a `scanner_absent` build (local red lines only) also wrote `pass`. The
 *     receipt did say `scanner: 'local'`, but nothing that reads `decision` —
 *     badges, the security page, the load gate — could tell. Reduced coverage
 *     now surfaces as `risk`, which is what it is.
 *
 * `blocked` is a legal receipt decision (`ReceiptDecision`) and the load gate is
 * what acts on it. A blocked-with-override receipt therefore means "installed by
 * explicit user decision; the content was refused by the scanner" — see
 * `skill_reverify` for how the load gate distinguishes the two.
 */
function _receiptDecisionOf(outcome: string): ReceiptDecision {
  switch (outcome) {
    case 'blocked':
      return 'blocked';
    case 'restricted':
    case 'scanner_absent':
      return 'risk';
    case 'pass':
      return 'pass';
    default:
      // `unknown` is refused upstream and should not reach a receipt. If a new
      // outcome appears, record the cautious value rather than inheriting `pass`.
      return 'risk';
  }
}

/**
 * Persist an install-time scan verdict as a receipt.
 *
 * Shared by both install paths so they cannot drift. Marketplace installs wrote
 * this inline and custom-skill imports wrote nothing at all: the import DID deep
 * scan (and rolls the whole batch back on `blocked`), but discarded the result,
 * so an imported skill had no baseline hash. Without one, tamper detection has
 * nothing to compare against and post-import edits go unnoticed — the scan was
 * a one-time toast rather than a durable fact.
 *
 * Returns `null` on failure instead of throwing: a receipt is an audit and
 * staleness aid, not part of the gate. The scan already ran and passed by the
 * time this is called, so a bookkeeping error must not fail a real install.
 */
export function writeInstallReceipt(
  uid: string,
  skillId: string,
  payloadHash: string,
  scan: {
    outcome: string;
    score?: number;
    scannerVersion?: string;
    rulesetVersion?: string;
    isolated?: boolean;
    rulesDegraded?: boolean;
    attackSurface?: SecurityReceipt['attackSurface'];
    instructionRisk?: SecurityReceipt['instructionRisk'];
    userOverride?: SecurityReceipt['userOverride'];
    normalization?: SecurityReceipt['normalization'];
  },
  violations: { violationCount: number; topRule?: string; topLevel?: 'EXTREME' | 'MEDIUM' | 'LOW' },
  agentId?: string,
  skillDir?: string,
): SecurityReceipt | null {
  try {
    return writeReceipt(uid, skillId, {
      payloadHash,
      // The SCAN's verdict, not the structural report's, mapped by
      // `_receiptDecisionOf`. `restricted` is the spec's Medium state (installed,
      // shown as a risk card); `blocked` is kept verbatim even when the user
      // overrode it — `userOverride` is what records the decision, not a
      // rewritten `decision`. `scanner_absent` is `risk`, because "local red
      // lines only" is a weaker check, not a clean pass.
      // A pass over a STRIPPED tree is not a pass over what the user selected.
      // F-10: the import filter removes symlinks / package.json before scanning,
      // so "we checked and it was clean" would be a claim about a subset. Record
      // `risk` in that case — installable, but with a card that says the verdict
      // does not cover everything the user picked.
      decision: (scan.outcome === 'pass'
        && (scan.normalization?.securityRelevant.length ?? 0) > 0)
        ? 'risk'
        : _receiptDecisionOf(scan.outcome),
      violationCount: violations.violationCount,
      ...(violations.topRule ? { topRule: violations.topRule } : {}),
      ...(violations.topLevel ? { topLevel: violations.topLevel } : {}),
      // `deep` only when the engine actually produced the verdict, and the
      // evidence is the version it reported: `scanner_absent` never has one,
      // neither does any `unknown` (timeout, spawn failure, missing engine), and
      // a `blocked` that came from local red lines alone has no engine behind it
      // either. Recording `deep` for those put a "full scan" badge on a skill that
      // never had one, and — because the deep re-verify path short-circuits on a
      // `deep` receipt — made the absence permanent instead of scheduling the
      // rescan that would upgrade it.
      scanner: (scan.outcome === 'pass' || scan.outcome === 'restricted' || scan.outcome === 'blocked')
        && scan.scannerVersion
        ? 'deep'
        : 'local',
      ...(typeof scan.score === 'number' ? { securityScore: scan.score } : {}),
      ...(scan.scannerVersion ? { scannerVersion: scan.scannerVersion } : {}),
      ...(scan.rulesetVersion ? { rulesetVersion: scan.rulesetVersion } : {}),
      ...(typeof scan.isolated === 'boolean' ? { isolated: scan.isolated } : {}),
      ...(scan.rulesDegraded ? { rulesDegraded: true } : {}),
      ...(scan.attackSurface ? { attackSurface: { ...scan.attackSurface } } : {}),
      ...(scan.instructionRisk ? { instructionRisk: scan.instructionRisk } : {}),
      ...(scan.userOverride ? { userOverride: scan.userOverride } : {}),
      ...(scan.normalization ? { normalization: scan.normalization } : {}),
      ...(skillDir ? { dependencyHash: currentDependencyHash(skillDir) } : {}),
      ...(skillDir ? { permissionHash: currentPermissionHash(skillDir) } : {}),
    }, agentId);
  } catch (err) {
    log.warn('failed to write install security receipt', {
      skillId, error: (err as Error).message,
    });
    return null;
  }
}

/**
 * Decide whether a stored verdict still applies to what is on disk now.
 *
 * Fails toward rescanning: an unreadable payload or a missing receipt is
 * always stale. A cheap wrong answer here costs one extra scan (measured in
 * milliseconds); the opposite error silently trusts content nobody checked.
 */
export function isReceiptStale(
  uid: string,
  skillId: string,
  skillDir: string,
  agentId?: string,
  options?: { requireVerdictSource?: boolean },
): StaleVerdict {
  const receipt = readReceipt(uid, skillId, agentId);
  if (!receipt) return { stale: true, reason: 'no_receipt' };

  const diskHash = skillPayloadHash(skillDir);
  if (!diskHash) return { stale: true, reason: 'payload_unreadable' };
  if (diskHash !== receipt.payloadHash) return { stale: true, reason: 'payload_changed' };
  if (receipt.validatorVersion !== VALIDATOR_VERSION) {
    return { stale: true, reason: 'validator_upgraded' };
  }
  if (receipt.ruleProfile !== currentRuleProfile()) {
    return { stale: true, reason: 'ruleset_changed' };
  }
  // The deep scanner's ruleset, which the check above does NOT cover: it compares
  // the declaration profile. Without this, a ruleset upgrade leaves every receipt
  // looking fresh, so 重新检查 silently returns the old verdict without rescanning —
  // measured: receipts written under ruleset v1.0.0 kept short-circuiting after the
  // engine moved to v1.1.0, which also made the panel's "re-checking recalculates
  // them" note untrue.
  //
  // Skipped when either side is unknown: a build without the deep scanner writes no
  // `rulesetVersion`, and treating "absent" as stale would rescan the whole library
  // on every call without ever converging (the failure `_isScannerAbsentByBuild`
  // exists to prevent).

  // A blocked receipt written before `verdictSource` existed cannot say which
  // check refused the skill, so the table shows "blocked" beside a possibly
  // high deep score with no explanation. Only the DEEP path asks for this
  // rescan: the sync path would re-evaluate with the thinner local rules and
  // could overwrite a deep `blocked` with a local `pass` — a security
  // regression, not a cosmetic refresh.
  if (options?.requireVerdictSource && receipt.decision === 'blocked'
      && !receipt.verdictSource) {
    return { stale: true, reason: 'blocked_source_missing' };
  }
  const scannerRuleset = currentScannerRulesetVersion();
  if (scannerRuleset && receipt.rulesetVersion && receipt.rulesetVersion !== scannerRuleset) {
    return { stale: true, reason: 'scanner_ruleset_changed' };
  }
  // 被拒的回执在**引擎升级**后必须重判，只对 blocked 生效。
  //
  // 为什么只对 blocked：一条误报被修掉之后，旧回执会让技能永久停在「已拦截」，
  // 而「重新检查」会因为回执哈希仍然有效而短路成「结论已是最新」——修好的引擎
  // 永远追不上它自己写下的判定。反过来，通过的回执不需要为一次规则收紧重扫，
  // 否则每次引擎升级都要把整个技能库重扫一遍（实测 98 个技能 × ~0.6s，且发生在
  // 打开页面 / 构建技能目录的路径上）。
  if (receipt.decision === 'blocked' && receipt.scanner === 'deep'
      && receipt.scannerVersion) {
    const engine = currentScannerVersion();
    // 未知（读不到版本文件）按「没变」处理：把它当变更会让整库反复重扫。
    if (engine && engine !== receipt.scannerVersion) {
      return { stale: true, reason: 'scanner_upgraded' };
    }
  }
  return { stale: false, reason: null };
}

export function deleteReceipt(uid: string, skillId: string, agentId?: string): void {
  try {
    fs.rmSync(_receiptFile(uid, skillId, agentId), { force: true });
  } catch (err) {
    log.warn('failed to delete receipt', { skillId, error: (err as Error).message });
  }
}

/** All receipts on record, for a trust/audit surface. */
export function listReceipts(uid: string): SecurityReceipt[] {
  if (!safeId(uid)) return [];
  let names: string[];
  try {
    names = fs.readdirSync(_receiptsDir(uid)).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out: SecurityReceipt[] = [];
  for (const name of names) {
    // Private receipts (`agentId__skillId.json`) are not part of the public
    // trust list — they describe agent-bundled skills and would read as
    // unrelated skill ids here.
    if (name.includes('__')) continue;
    // Decode the stem back to a skill id: an external receipt is stored as
    // `claude.foo.json` but must surface as `claude:foo`.
    const stem = fileStemToSkillId(name.slice(0, -'.json'.length));
    if (!stem) continue;
    const receipt = readReceipt(uid, stem);
    if (receipt) out.push(receipt);
  }
  return out.sort((a, b) => b.scannedAt.localeCompare(a.scannedAt));
}

/**
 * Receipts for a surface that presents the verdict to a user.
 *
 * `securityNotable` is computed here rather than in the renderer so that the two
 * surfaces reading these receipts — the skills list and the 安全与信任 page —
 * cannot reach different conclusions from the same file again. Both used to count
 * every `decision: 'risk'`; on a real profile that was 59 of 60 skills, every one
 * of them driven by declaration hygiene, which is how a security page ends up
 * telling the user their whole library needs attention.
 */
export interface ReceiptForDisplay extends SecurityReceipt {
  /**
   * True when the verdict is worth showing as a **security** risk.
   *
   * A consumer that receives no flag must keep showing the raw verdict: hiding a
   * security finding is worse than showing a bookkeeping one.
   */
  securityNotable: boolean;
  /**
   * The receipt resolved into the one verdict every surface renders.
   *
   * Computed here rather than in the renderer because the page, the skills
   * library and the detail drawer each used to derive it separately, and they
   * disagreed: a refused skill read "已拦截" in the table, "可以使用" in the
   * drawer, and "未通过安检" on its card at the same time.
   */
  verdict: SecurityVerdict;
}

export function listReceiptsForDisplay(uid: string): ReceiptForDisplay[] {
  const now = Date.now();
  return listReceipts(uid).map((receipt) => ({
    ...receipt,
    securityNotable: securityNotableOf(receipt),
    verdict: securityVerdictOf(receipt, now),
  }));
}
