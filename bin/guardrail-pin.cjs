/**
 * Guardrail pin verification for the standalone package-install CLI.
 *
 * WHY THIS FILE EXISTS
 * `bin/cogseed-pkg.cjs` runs out-of-process (the model issues it in bash), so it
 * cannot import `src/main/features/security/scan-orchestrator.ts` and therefore
 * cannot reuse `verifyActiveScanner()`. PR #344 put that check in front of the
 * main-process bundled scan; this is the same check for the other door. Without
 * it, a modified `scan_gate.py` still decided `pass` / `blocked` for every
 * package install while the app's own scans were refusing to produce a verdict
 * at all — the least-supervised install path was the way around the pin.
 *
 * WHY A SECOND TREE-HASH IMPLEMENTATION IS ACCEPTABLE
 * `sha256-tree-v1` is already a cross-language contract (`marketplace-tree-hash`'s
 * header records the Python side). Two implementations of a digest drift
 * silently, so the equivalence is pinned by a test rather than by intent:
 * `test/main/features/security/guardrail-pin.test.ts` compares this file's
 * `treeHash()` with `marketplaceContentTreeHash()` on the real scanner tree and
 * on the trap cases (mixed case names whose codepoint order differs from locale
 * order, nested directories, every skip-list name).
 *
 * WHAT IT DOES NOT DO
 * It does not decide admissions. It answers one question — "are these the bytes
 * that shipped" — and returns a reason when the answer is no. The caller keeps
 * `scanVerdictBlocksInstall()` as the single place that turns a status into a
 * refusal, so a new outcome cannot inherit "allowed" here by omission.
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/** Must match `MARKETPLACE_TREE_HASH_ALGORITHM`. */
const TREE_HASH_ALGORITHM = 'sha256-tree-v1';

/** Must match `MARKETPLACE_TREE_HASH_SKIP_NAMES`. */
const SKIP_NAMES = new Set([
  '.DS_Store',
  '__MACOSX',
  '__pycache__',
  '.git',
  'node_modules',
  '_install.json',
  '_cache.json',
  '_marketplace.json',
  '_resource_manifest.json',
]);

const GATE_PIN_FILE = 'scan_gate.INTEGRITY';
const ENGINE_DIR_NAME = 'skill-sentry';
const ENGINE_PIN_FILE = 'skill-sentry.INTEGRITY';

/**
 * Codepoint order, NOT `localeCompare`.
 *
 * The digest is a cross-language contract and the TS side spells this rule out:
 * ICU collation is case-insensitive-first and build dependent, so a mixed-case
 * tree hashed a different byte stream under `localeCompare`. A port that sorted
 * by locale would still look correct on a lowercase-only tree.
 */
function codepointCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Drop absolute paths, traversal, dot entries and skip-list names. */
function normalizeRelFile(rel) {
  const text = String(rel || '').replace(/\\/g, '/').trim();
  if (!text || path.isAbsolute(text)) return null;
  const parts = text.split('/').filter(Boolean);
  if (!parts.length || parts.some((part) => part === '..' || part === '.')) return null;
  if (parts.some((part) => SKIP_NAMES.has(part) || part.startsWith('.'))) return null;
  return parts.join('/');
}

/** Every file that contributes to the digest, relative and codepoint-sorted. */
function listHashFiles(root) {
  const out = [];
  const walk = (rel) => {
    const dir = path.join(root, rel);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
        .filter((entry) => !SKIP_NAMES.has(entry.name) && !entry.name.startsWith('.'))
        .sort((a, b) => codepointCompare(a.name, b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      // Relative paths are hashed verbatim, so they must be platform-neutral
      // even when this walk runs on Windows.
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(childRel);
      // Symlinks are neither: the TS walk skips them, and following one here
      // would hash bytes the other side never sees.
      else if (entry.isFile()) out.push(childRel);
    }
  };
  walk('');
  return out.sort(codepointCompare);
}

/**
 * `sha256-tree-v1` over an explicit file list.
 *
 * Framing is load-bearing: algorithm prefix, then per file the normalized path,
 * the byte length as decimal text, and the bytes, each NUL-terminated. A missing
 * or unreadable file yields `''` rather than a partial digest — a half-hash that
 * happened to differ would be reported as tampering, which is the wrong story.
 */
function treeHashForFiles(root, files) {
  const normalized = Array.from(new Set(Array.from(files)
    .map((rel) => normalizeRelFile(rel))
    .filter((rel) => !!rel)))
    .sort(codepointCompare);
  if (!normalized.length) return '';

  const hash = crypto.createHash('sha256');
  hash.update(`${TREE_HASH_ALGORITHM}\0`);
  for (const rel of normalized) {
    let bytes;
    try {
      bytes = fs.readFileSync(path.join(root, rel));
    } catch {
      return '';
    }
    hash.update(rel.replace(/\\/g, '/'));
    hash.update('\0');
    hash.update(String(bytes.length));
    hash.update('\0');
    hash.update(bytes);
    hash.update('\0');
  }
  return hash.digest('hex');
}

/** Whole-tree digest of `root`; `''` when the tree is empty or unreadable. */
function treeHash(root) {
  return treeHashForFiles(root, listHashFiles(root));
}

function readPin(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

function sha256File(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

/**
 * Compare the gate and the engine tree against their release pins.
 *
 * Reasons are the same vocabulary the main process uses (`gate_tampered`,
 * `gate_unpinned`, `engine_tampered`, `engine_unpinned`, `engine_unreadable`)
 * so a refusal reads the same in a log, a support thread and the settings page.
 *
 * A missing pin is a refusal, not a warning: for the bundled guardrail it is a
 * packaging fault, and "we cannot show these bytes are the released ones" is not
 * the same claim as "these bytes are hostile". Both are `unknown` at the caller,
 * never `pass` and never `blocked`.
 */
function verifyGuardrailPins(root) {
  const gatePin = readPin(path.join(root, GATE_PIN_FILE));
  if (!gatePin) return { outcome: 'unknown', reason: 'gate_unpinned' };

  const gateActual = sha256File(path.join(root, 'scan_gate.py'));
  // Unreadable and mismatched are the same statement from here: the bytes that
  // were supposed to be there could not be shown to be there.
  if (!gateActual || gateActual !== gatePin) {
    return { outcome: 'unknown', reason: 'gate_tampered' };
  }

  const engineDir = path.join(root, ENGINE_DIR_NAME);
  const enginePin = readPin(path.join(root, ENGINE_PIN_FILE));
  if (!enginePin) return { outcome: 'unknown', reason: 'engine_unpinned' };

  const engineActual = treeHash(engineDir);
  if (!engineActual) return { outcome: 'unknown', reason: 'engine_unreadable' };
  if (engineActual !== enginePin) {
    return { outcome: 'unknown', reason: 'engine_tampered' };
  }

  return { outcome: 'verified' };
}

module.exports = {
  treeHash,
  treeHashForFiles,
  verifyGuardrailPins,
};
