/**
 * Regenerate the guardrail integrity pins.
 *
 *   node_modules/.bin/tsx scripts/repin-skill-sentry.mts
 *   node_modules/.bin/tsx scripts/repin-skill-sentry.mts --check
 *
 * WHY THIS IS REQUIRED, NOT OPTIONAL
 * ----------------------------------
 * `resources/guardrail/skill-sentry.INTEGRITY` holds a hash of the WHOLE scanner
 * tree, and `resources/guardrail/scan_gate.INTEGRITY` holds a hash of the gate
 * that applies the blocking categories and the recommendation threshold. Any
 * edit inside either component invalidates its pin, and the consequence is not a
 * cosmetic warning: the scan path refuses to run and reports `unknown` instead
 * of a verdict.
 *
 * The pins live BESIDE what they describe, never inside it: writing a pin inside
 * a hashed tree changes the very hash it records, so the comparison could never
 * match. That mistake was made once already; see the comment on `PIN_FILE` in
 * `src/main/features/scanner_trust.ts`.
 *
 * `--check` verifies both pins without writing. Use it in the release gate so a
 * forgotten repin fails the build instead of surfacing as a refused scan on a
 * user's machine.
 *
 * This helper uses the shared `marketplaceContentTreeHash` walk for the engine
 * tree, so it cannot drift from the hash the app verifies. It deliberately does
 * not import `scanner_trust` or `skill_trust`: those pull the logger and storage
 * modules, which require Electron at load time, and this script must run in a
 * headless CI job where the Electron binary is not installed.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const scannerDir = path.join(REPO, 'resources/guardrail/skill-sentry');
const scannerPinPath = path.join(REPO, 'resources/guardrail/skill-sentry.INTEGRITY');
const gatePath = path.join(REPO, 'resources/guardrail/scan_gate.py');
const gatePinPath = path.join(REPO, 'resources/guardrail/scan_gate.INTEGRITY');

if (!fs.existsSync(scannerDir)) {
  console.error(`scanner tree not found: ${scannerDir}`);
  process.exit(1);
}
if (!fs.existsSync(gatePath)) {
  console.error(`gate script not found: ${gatePath}`);
  process.exit(1);
}

const { marketplaceContentTreeHash } = await import(
  path.join(REPO, 'src/main/util/marketplace-tree-hash.ts')
);

type PinStatus = 'verified' | 'tampered' | 'unpinned' | 'unreadable';

interface PinIntegrity {
  expected: string;
  actual: string;
  status: PinStatus;
}

function scannerIntegrity(): PinIntegrity {
  let expected = '';
  try {
    expected = fs.readFileSync(scannerPinPath, 'utf8').trim();
  } catch {
    // Missing pin is reported as `unpinned`, not as an error: the caller decides
    // whether that is a write (repin) or a failure (--check).
  }

  let actual = '';
  try {
    actual = marketplaceContentTreeHash(scannerDir);
  } catch {
    return { expected, actual, status: 'unreadable' };
  }
  if (!actual) return { expected, actual, status: 'unreadable' };

  if (!expected) return { expected, actual, status: 'unpinned' };
  if (expected !== actual) return { expected, actual, status: 'tampered' };
  return { expected, actual, status: 'verified' };
}

function gateIntegrity(): PinIntegrity {
  let expected = '';
  try {
    expected = fs.readFileSync(gatePinPath, 'utf8').trim();
  } catch {
    // Missing pin is reported as `unpinned`, not as an error: the caller decides
    // whether that is a write (repin) or a failure (--check).
  }

  let actual = '';
  try {
    actual = crypto.createHash('sha256').update(fs.readFileSync(gatePath)).digest('hex');
  } catch {
    return { expected, actual, status: 'unreadable' };
  }

  if (!expected) return { expected, actual, status: 'unpinned' };
  if (expected !== actual) return { expected, actual, status: 'tampered' };
  return { expected, actual, status: 'verified' };
}

const check = process.argv.includes('--check');
const force = process.argv.includes('--force');

const scannerBefore = scannerIntegrity();
const gateBefore = gateIntegrity();

console.log(`scanner tree : ${path.relative(REPO, scannerDir)}`);
console.log(`scanner pin  : ${path.relative(REPO, scannerPinPath)} -> ${scannerBefore.status}`);
console.log(`gate script  : ${path.relative(REPO, gatePath)}`);
console.log(`gate pin     : ${path.relative(REPO, gatePinPath)} -> ${gateBefore.status}`);

if (check) {
  if (scannerBefore.status !== 'verified') {
    console.error(`scanner pin is not verified: ${scannerBefore.status}`);
  }
  if (gateBefore.status !== 'verified') {
    console.error(`gate pin is not verified: ${gateBefore.status}`);
  }
  if (scannerBefore.status !== 'verified' || gateBefore.status !== 'verified') {
    process.exit(1);
  }
  console.log('ok');
  process.exit(0);
}

let wrote = false;

if (scannerBefore.status !== 'verified' || force) {
  const actual = scannerBefore.actual;
  if (!actual) {
    console.error('scanner hash came back empty; refusing to write a pin that matches nothing');
    process.exit(1);
  }
  fs.writeFileSync(scannerPinPath, `${actual}\n`, 'utf8');
  console.log(`wrote scanner: ${actual}`);
  wrote = true;
}

if (gateBefore.status !== 'verified' || force) {
  if (!gateBefore.actual) {
    console.error('gate hash came back empty; refusing to write a pin that matches nothing');
    process.exit(1);
  }
  fs.writeFileSync(gatePinPath, `${gateBefore.actual}\n`, 'utf8');
  console.log(`wrote gate   : ${gateBefore.actual}`);
  wrote = true;
}

if (!wrote) {
  console.log('already verified — nothing to do (pass --force to rewrite anyway)');
  process.exit(0);
}

const scannerAfter = scannerIntegrity();
const gateAfter = gateIntegrity();
console.log(`after        : scanner=${scannerAfter.status} gate=${gateAfter.status}`);
if (scannerAfter.status !== 'verified' || gateAfter.status !== 'verified') {
  console.error('pin did not take; the scan path would refuse to run');
  process.exit(1);
}
console.log('ok');
