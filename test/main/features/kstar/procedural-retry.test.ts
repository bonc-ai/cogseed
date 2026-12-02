import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const uid = 'procedural-retry-owner';
let root: string;
let previousRoot: string | undefined;

beforeEach(() => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-procedural-retry-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

function attempt(n: number, at: string) {
  return {
    attempt: n, trigger: 'nightly_catchup' as const, at, fingerprint: 'fingerprint-a',
    reviewIds: [], episodeIds: [], outcome: 'blocked' as const,
    reasons: ['invalid_ontology_proposal'], targets: [],
  };
}

function card() {
  const at = '2026-11-10T00:00:00.000Z';
  return {
    schemaVersion: 1 as const, ownerId: uid, id: 'kev-req-proc-1', requirementId: 'req-proc-1',
    status: 'no_change' as const, riskClass: 'content' as const, approvalMode: 'auto' as const,
    reviewIds: [], evidence: { episodeIds: [] }, targets: [],
    attempts: [attempt(1, at), attempt(2, at), attempt(3, at)],
    fingerprint: 'fingerprint-a', evaluatedFingerprint: 'fingerprint-a',
    createdAt: at, updatedAt: at,
  };
}

describe('procedural retry reset', () => {
  it('excludes pre-fix attempts from the retry cap after the baseline', async () => {
    const cards = await import('../../../../src/main/features/kstar/evolution-card');
    const evaluate = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const before = card();
    expect(cards.isEvolutionRetryExhausted({ ...before, status: 'blocked' })).toBe(true);
    expect(evaluate.isEvolutionPending(before)).toBe(false);
    const after = { ...before, status: 'collecting' as const, evaluatedFingerprint: undefined, retryBaselineAt: '2026-11-19T00:00:00.000Z' };
    expect(cards.isEvolutionRetryExhausted({ ...after, status: 'blocked' })).toBe(false);
    expect(evaluate.isEvolutionPending(after)).toBe(true);
  });

  it('resets only exhausted procedural cards and keeps their attempts', async () => {
    const user = 'local-account-procedural-retry';
    const cards = await import('../../../../src/main/features/kstar/evolution-card');
    await cards.replaceEvolutionCard(user, { ...card(), ownerId: user } as never);
    const { migrateKstarProceduralRetry } = await import('../../../../src/main/util/migrate-kstar-procedural-retry');
    const stats = await migrateKstarProceduralRetry(user, Date.parse('2026-11-19T00:00:00.000Z'));
    expect(stats).toMatchObject({ skipped: false, scanned: 1, reset: 1, failed: 0 });
    const saved = (await cards.readEvolutionCard(user, 'kev-req-proc-1'))!;
    expect(saved.status).toBe('collecting');
    expect(saved.retryBaselineAt).toEqual(expect.any(String));
    expect(saved.attempts).toHaveLength(3);
    expect(saved.evaluatedFingerprint).toBeUndefined();
    const again = await migrateKstarProceduralRetry(user, Date.parse('2026-11-19T01:00:00.000Z'));
    expect(again).toMatchObject({ skipped: true, reset: 0 });
  });
});
