/**
 * Contract test: the CLI's tree hash must equal the TS one.
 *
 * `bin/guardrail-pin.cjs` exists because `bin/cogseed-pkg.cjs` is a standalone
 * CJS process and cannot import `src/main/util/marketplace-tree-hash.ts`. Two
 * implementations of a digest is exactly the drift the security reviews keep
 * finding — a rule that lives twice drifts silently, and the weaker copy keeps
 * admitting things. This test is the constraint: same skip list, same codepoint
 * order, same length/byte framing, same `sha256-tree-v1` prefix.
 *
 * Tested on the real guardrail tree (the bytes that decide every admission) and
 * on a fixture built from the trap cases: nested directories, mixed case names
 * whose codepoint order differs from locale order, and every skip-list name.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';

import { marketplaceContentTreeHash } from '../../../../src/main/util/marketplace-tree-hash';

const requireCjs = createRequire(__filename);
const guardrailPin = requireCjs(
  path.resolve(__dirname, '../../../../bin/guardrail-pin.cjs'),
) as {
  treeHash: (root: string) => string;
  verifyGuardrailPins: (root: string) => { outcome: 'verified' } | { outcome: 'unknown'; reason: string };
};

const tmpDirs: string[] = [];

function makeFixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guardrail-pin-'));
  tmpDirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

afterAll(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe('guardrail-pin.cjs matches the TS tree hash', () => {
  it('agrees on the real scanner tree', () => {
    const engineDir = path.resolve(__dirname, '../../../../resources/guardrail/skill-sentry');
    expect(fs.existsSync(engineDir)).toBe(true);

    expect(guardrailPin.treeHash(engineDir)).toBe(marketplaceContentTreeHash(engineDir));
  });

  it('agrees when codepoint order differs from locale order', () => {
    // `B.md` / `a.md` / `z` exercises the case that localeCompare would sort
    // case-insensitively: a-before-B differs between the two collations, so a
    // localeCompare implementation would hash a different byte stream.
    const root = makeFixture({
      'a.md': 'lower',
      'B.md': 'upper',
      'dir/z.md': 'nested',
      'dir/Deep/a.md': 'nested upper',
    });

    const expected = marketplaceContentTreeHash(root);
    expect(guardrailPin.treeHash(root)).toBe(expected);
    expect(expected).not.toBe('');
  });

  it('agrees on an empty tree and on a tree of skipped names only', () => {
    const empty = makeFixture({});
    expect(guardrailPin.treeHash(empty)).toBe(marketplaceContentTreeHash(empty));
    expect(guardrailPin.treeHash(empty)).toBe('');

    // Every skip-list name, so the walk must contribute nothing. A port that
    // missed one would include its bytes and produce a different digest.
    const skipped = makeFixture({
      '_install.json': '{}',
      '_cache.json': '{}',
      '_marketplace.json': '{}',
      '__MACOSX/x': 'x',
      '.DS_Store': 'x',
      '.hidden/keep.md': 'x',
      '__pycache__/m.pyc': 'x',
      'node_modules/m/index.js': 'x',
      '.git/HEAD': 'x',
    });
    expect(marketplaceContentTreeHash(skipped)).toBe('');
    expect(guardrailPin.treeHash(skipped)).toBe('');
  });
});
