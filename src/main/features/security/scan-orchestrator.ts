/**
 * Resolve the deep scanner when it is not bundled with the build.
 *
 * WHY THIS EXISTS
 * skill-sentry ships in this repository under Apache-2.0, but a distribution
 * may still omit it: a slim open-source build drops the engine to keep the
 * payload small, or an operator keeps a separately-maintained scanner variant
 * for their deployment. Step 1 made absence expressible (`scanner_absent`);
 * this step lets such a build still find a scanner when the operator has
 * installed one separately as a skill package.
 *
 * WHAT IT IS NOT
 * Not a model call. An earlier plan had an agent drive the scan, but the install
 * and import IPC entry points have no model session — they are plain main-process
 * calls — and giving them one would mean a skill import fails offline or without
 * credentials, cost tokens per install, and put an attacker-controlled payload in
 * front of a model that decides whether to admit it. Invoking the scanner as a
 * skill keeps the resolution uniform for every deployment shape: whether the
 * engine ships in the build or is installed separately, the app sees a skill id
 * and a JSON contract.
 *
 * THE VERDICT IS STILL SYMBOLIC
 * This module only locates and runs the scanner and hands back its raw JSON.
 * `pass`/`blocked` is decided by `outcomeFrom` in sentry-adapter, exactly as for
 * a bundled scanner. Nothing here interprets a verdict, and an unparseable
 * response becomes `unknown` — never `pass`.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { createLogger } from '../../logger';
import { verifyScannerIntegrity } from '../scanner_trust';
import { enginePath, gateScript, guardrailRoot } from './guardrail-paths';

const log = createLogger('scan-orchestrator');

/**
 * Skill id the scanner is expected to be installed under.
 *
 * Hardcoded, not configurable. A configurable id would let anything that can
 * write settings redirect security scanning at a package it controls, which
 * inverts the gate: the component being trusted would be chosen by whoever is
 * being checked.
 */
export const SENTRY_SKILL_ID = 'skill-sentry';

/**
 * Whether the bundled scanner may run at all.
 *
 * `gate_tampered` and `engine_tampered` are separate because the remedy differs:
 * the gate owns the threshold, the engine owns the rules. Both are refusals, not
 * warnings: a verdict produced by bytes nobody verified is not a weaker verdict,
 * it is an unknown one.
 */
export type ActiveScannerVerification =
  | { ok: true; root: string; gate: string }
  | { ok: false; reason: 'gate_tampered' | 'gate_unpinned'
      | 'engine_tampered' | 'engine_unpinned' | 'engine_unreadable' };

interface VerificationCache {
  root: string;
  gateMtimeMs: number;
  gateSize: number;
  result: ActiveScannerVerification;
}

/**
 * Process-level cache.
 *
 * A packaged app's `resources/` is immutable at runtime, so the tree walk is a
 * once-per-process cost rather than a per-scan one. The gate's mtime and size are
 * part of the key so a test (or a deployment that swaps the bundle before the
 * first scan) cannot inherit a verdict about different bytes.
 *
 * Residual, stated: a modification to the engine tree after the first scan is
 * not re-detected in the same process. Closing that would mean hashing 2 MB on
 * every install; a process restart is the boundary this design chooses.
 */
let _verificationCache: VerificationCache | null = null;

/** Test seam: force the next call to re-read the tree. */
export function _resetActiveScannerVerificationForTest(): void {
  _verificationCache = null;
}

/**
 * Verify the bytes that can change an admission verdict.
 *
 * The gate pin is a raw SHA-256 of `scan_gate.py`, stored beside it. The engine
 * pin is the existing whole-tree hash. An unreadable gate is reported as
 * `gate_tampered` rather than a separate state: from the caller's point of view
 * the bytes that were supposed to be there could not be shown to be there.
 */
export function verifyActiveScanner(): ActiveScannerVerification {
  const root = guardrailRoot();
  const gate = gateScript();

  let gateStat: fs.Stats;
  try {
    gateStat = fs.statSync(gate);
  } catch {
    return { ok: false, reason: 'gate_tampered' };
  }

  if (_verificationCache
    && _verificationCache.root === root
    && _verificationCache.gateMtimeMs === gateStat.mtimeMs
    && _verificationCache.gateSize === gateStat.size) {
    return _verificationCache.result;
  }

  const result = _verifyActiveScanner(root, gate);
  _verificationCache = {
    root,
    gateMtimeMs: gateStat.mtimeMs,
    gateSize: gateStat.size,
    result,
  };
  return result;
}

function _verifyActiveScanner(guardrailDir: string, gate: string): ActiveScannerVerification {
  let expected = '';
  try {
    expected = fs.readFileSync(path.join(guardrailDir, 'scan_gate.INTEGRITY'), 'utf8').trim();
  } catch {
    return { ok: false, reason: 'gate_unpinned' };
  }
  if (!expected) return { ok: false, reason: 'gate_unpinned' };

  let actual = '';
  try {
    actual = crypto.createHash('sha256').update(fs.readFileSync(gate)).digest('hex');
  } catch {
    return { ok: false, reason: 'gate_tampered' };
  }
  if (actual !== expected) return { ok: false, reason: 'gate_tampered' };

  // `runGate` passes this value as the engine directory to `scan_gate.py`, so it
  // must be the `skill-sentry` root, not the guardrail bundle's parent. The two
  // differ by exactly one path segment and the gate reports `unknown` when given
  // the wrong one.
  const engineRoot = enginePath();
  const { status } = verifyScannerIntegrity(engineRoot);
  switch (status) {
    case 'verified':
      return { ok: true, root: engineRoot, gate };
    case 'tampered':
      return { ok: false, reason: 'engine_tampered' };
    case 'unpinned':
      return { ok: false, reason: 'engine_unpinned' };
    case 'unreadable':
      return { ok: false, reason: 'engine_unreadable' };
  }
}

/**
 * Warn at most once per key.
 *
 * Resolution runs on every install, and both warnings below describe a property
 * of the deployment rather than of this scan — repeating them would bury the
 * one line that matters.
 */
const _warnedOnce = new Set<string>();

function _warnOnce(key: string, message: string, meta: Record<string, unknown>): void {
  if (_warnedOnce.has(key)) return;
  _warnedOnce.add(key);
  log.warn(message, meta);
}

/**
 * Where an externally-installed scanner can live, in resolution order.
 *
 * The per-user roots are skipped when no user is active. Scanning runs during
 * install and import, and also from tooling and tests that have no session — and
 * `getActiveUserId()` throws rather than returning empty. Letting that propagate
 * would turn "no user yet" into a scan failure, i.e. into `unknown`, i.e. into a
 * refused install, for a reason that has nothing to do with the skill.
 */
function candidateRoots(uid: string | null): string[] {
  const override = (process.env.COGSEED_SENTRY_SKILL_DIR || '').trim();
  return [
    // Explicit operator override wins: a deployment points this at wherever
    // it keeps its separately-installed scanner engine.
    ...(override ? [override] : []),
    ...(uid ? userSkillRoots(uid) : []),
  ];
}

/**
 * Per-user skill roots, resolved lazily.
 *
 * `paths` throws at import time when `COGSEED_WORKSPACE_ROOT` is unset, so a
 * top-level import here would fail whenever this module is loaded before the
 * install container is resolved — and the failure surfaces as "no external
 * scanner found", i.e. a security check silently downgrading itself for an
 * unrelated reason. Requiring inside the call keeps that failure local and
 * recoverable.
 */
function userSkillRoots(uid: string): string[] {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const paths = require('../../paths') as typeof import('../../paths');
    return [
      paths.userMarketplaceSkillDir(uid, SENTRY_SKILL_ID),
      path.join(paths.userSkillsDir(uid), SENTRY_SKILL_ID),
    ];
  } catch {
    // No workspace root yet: the override above is the only usable source.
    return [];
  }
}

/**
 * Active user id, or `null` when there is no session rather than throwing.
 *
 * Exported so the instruction audit resolves the user the same way this module
 * does. A second copy would be a second answer to "who is installing this".
 */
export function activeUidOrNull(): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const users = require('../users') as typeof import('../users');
    return users.getActiveUserId();
  } catch {
    return null;
  }
}

/**
 * Locate an externally-installed scanner engine.
 *
 * Keyed on `sandbox/agent_gate.py` — the file the adapter actually spawns —
 * rather than on the directory or on `SKILL.md`. A skill package that is present
 * but missing the engine cannot perform a scan, and treating it as available
 * would produce `unknown` on every install with no indication why.
 *
 * INTEGRITY IS CHECKED HERE, NOT ONLY WHEN THE SCANNER LOADS AS A SKILL
 * `scanner_trust` already refuses a tampered scanner *skill*; this was the other
 * door. The engine resolved here is spawned, and its gate decides `pass` or
 * `blocked` for every later install, so a tree whose bytes differ from its pin
 * must not become the system's judge. `tampered` therefore disqualifies a
 * candidate and resolution continues down the list.
 *
 * `unpinned` and `unreadable` do NOT disqualify, matching
 * `scannerTrustedForLoad`: refusing an unverifiable engine turns one missing pin
 * into a total loss of scanning, and an operator-installed engine legitimately
 * has no pin shipped with the app. The distinction is logged once per root so
 * "which scanner produced this verdict" stays answerable in an audit.
 */
export function findExternalScannerEngine(uid: string | null = activeUidOrNull()): string | null {
  for (const root of candidateRoots(uid)) {
    if (!fs.existsSync(path.join(root, 'sandbox', 'agent_gate.py'))) continue;
    const { status } = verifyScannerIntegrity(root);
    if (status === 'tampered') {
      log.warn('external scanner refused: tree hash does not match its pin', { engineRoot: root });
      continue;
    }
    if (status !== 'verified') {
      _warnOnce(`unverified:${root}`, 'external scanner used without a pinned tree hash', {
        engineRoot: root,
        status,
      });
    }
    return root;
  }
  return null;
}

/**
 * The gate script to drive an external engine with.
 *
 * ORDER IS THE WHOLE POINT: the app's own copy wins.
 *
 * `scan_gate.py` is the file that turns a report into `pass` / `restricted` /
 * `blocked`, and it ships with the app (rule-free — it only reads the engine's
 * report and applies the documented thresholds). A package-supplied gate is a
 * package-supplied threshold, i.e. the component being trusted chosen by
 * whatever is being checked — the exact inversion `scanner_trust` exists to
 * prevent, and this function used to prefer it.
 *
 * A package's own gate is still honoured when no other copy exists, because a
 * distribution may drop the bundled guardrail tree entirely. That case is
 * logged: the verdict is then produced by a script the audited package brought
 * with it, which is weaker evidence and must be identifiable afterwards.
 */
export function resolveExternalGateScript(engineRoot: string, bundledGate: string): string | null {
  if (fs.existsSync(bundledGate)) return bundledGate;
  for (const candidate of [
    // Sibling of the engine: how a package that vendors both lays them out.
    path.join(path.dirname(engineRoot), 'scan_gate.py'),
    path.join(engineRoot, 'scan_gate.py'),
  ]) {
    if (!fs.existsSync(candidate)) continue;
    _warnOnce(`package-gate:${candidate}`, 'using a gate script supplied by the scanned package', {
      engineRoot,
      gateScript: candidate,
    });
    return candidate;
  }
  return null;
}

/** Description of a resolved external scanner, for logging and diagnostics. */
export interface ExternalScannerLocation {
  engineRoot: string;
  gateScript: string;
}

/**
 * Resolve an external scanner, or `null` when none is installed.
 *
 * Logged at info once per resolution because "which scanner produced this
 * verdict" is an audit question: a receipt saying `deep` is only meaningful if
 * the engine behind it can be identified later.
 */
export function resolveExternalScanner(
  bundledGate: string,
  uid: string | null = activeUidOrNull(),
): ExternalScannerLocation | null {
  const engineRoot = findExternalScannerEngine(uid);
  if (!engineRoot) return null;

  const gateScript = resolveExternalGateScript(engineRoot, bundledGate);
  if (!gateScript) {
    // Engine without any usable driver: report it rather than silently falling
    // back to "no scanner", which would look identical to not having installed
    // one at all.
    log.warn('external scanner engine found but no gate script is available', { engineRoot });
    return null;
  }

  log.info('using externally installed scanner', { engineRoot, gateScript });
  return { engineRoot, gateScript };
}
