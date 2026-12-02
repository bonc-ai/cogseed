import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let root: string;
let previousRoot: string | undefined;

beforeEach(() => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-asset-effect-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

const CREATED_AT = '2026-09-10T02:11:00.000Z';

function usageReceiptId(input: {
  taskRunId: string;
  projectionId: string;
  assetId: string;
  assetVersion: string;
}): string {
  const key = JSON.stringify([input.taskRunId, input.projectionId, input.assetId, input.assetVersion]);
  return `aur-${createHash('sha256').update(key).digest('hex').slice(0, 24)}`;
}

async function seedEpisode(
  userId: string,
  input: { suffix: string; taskRunId: string; reuseTurnIds: string[] },
) {
  const episodeStore = await import('../../../../src/main/features/kstar/episode-store');
  const episode = {
    schemaVersion: 1 as const,
    ownerId: userId,
    id: `episode-${input.suffix}`,
    sessionId: `session-${input.suffix}`,
    taskRunId: input.taskRunId,
    reuseTurnIds: input.reuseTurnIds,
    projectionId: `projection-${input.suffix}`,
    k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] },
    s: { conversationSummary: `conversation-${input.suffix}` },
    t: { userGoal: `Complete ${input.suffix}`, constraints: [] },
    a: { toolCalls: [], agentActions: [] },
    r: { status: 'completed' as const, producedFiles: [] },
    evidenceRefs: [],
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  };
  await episodeStore.writeKstarEpisode(userId, episode);
  return episode;
}

async function seedReview(
  userId: string,
  episode: { id: string; ownerId: string; evidenceRefs: unknown[]; updatedAt: string },
  overrides: Record<string, unknown>,
) {
  const reviewService = await import('../../../../src/main/features/kstar/review-service');
  const record = {
    ...reviewService.createInitialKstarReview(episode as never),
    outcome: 'met_expected',
    deltaR: 0,
    deltaA: 1,
    confidence: 0.9,
    ...overrides,
  };
  await reviewService.saveKstarReviewRecord(userId, record as never);
  return record;
}

async function seedReceipt(
  userId: string,
  input: {
    taskRunId: string;
    projectionId: string;
    assetId: string;
    assetVersion: string;
    status?: string;
    boundary?: string;
    createdAt?: string;
  },
) {
  const recallStore = await import('../../../../src/main/features/recall/store');
  const record = {
    schemaVersion: 1,
    ownerId: userId,
    id: usageReceiptId(input),
    taskRunId: input.taskRunId,
    projectionId: input.projectionId,
    assetId: input.assetId,
    assetVersion: input.assetVersion,
    injectionReceiptId: `inj-${input.projectionId}`,
    status: input.status ?? 'applied',
    evidenceRefs: [{ kind: 'memory', id: `memory-${input.projectionId}` }],
    evidenceKind: 'final_output',
    boundary: input.boundary ?? 'real',
    createdAt: input.createdAt ?? CREATED_AT,
  };
  await recallStore.appendRecallJsonlRecord(userId, 'asset-usage-receipts', 'events', record as never);
}

describe('kstar asset effect', () => {
  it('joins receipts through episode reuseTurnIds, never the bare taskRunId', async () => {
    const userId = 'local-account-effect-join';
    await seedEpisode(userId, {
      suffix: 'join', taskRunId: 'a1b2c3', reuseTurnIds: ['turn-alpha-1', 'turn-alpha-2'],
    });
    await seedReceipt(userId, {
      taskRunId: 'turn-alpha-1', projectionId: 'proj-join-1', assetId: 'asset-alpha', assetVersion: '1',
    });
    await seedReceipt(userId, {
      taskRunId: 'turn-alpha-2', projectionId: 'proj-join-2', assetId: 'asset-alpha', assetVersion: '1',
    });
    await seedReceipt(userId, {
      taskRunId: 'a1b2c3', projectionId: 'proj-join-bare', assetId: 'asset-beta', assetVersion: '1',
    });

    const { readKstarAssetEffect } = await import('../../../../src/main/features/kstar/asset-effect');
    const snapshot = await readKstarAssetEffect(userId);
    expect(snapshot.gaps).toEqual([]);
    expect(snapshot.assets.map((row) => row.assetId)).toEqual(['asset-alpha']);
    expect(snapshot.assets[0]).toMatchObject({ usedTaskCount: 2, confirmedReviewCount: 0 });
    expect(snapshot.assets[0].outcomes.unknown).toBe(2);
  });

  it('counts only applied+real receipts as used', async () => {
    const userId = 'local-account-effect-applied';
    await seedEpisode(userId, {
      suffix: 'applied', taskRunId: 'run-applied', reuseTurnIds: ['turn-applied'],
    });
    for (const [index, entry] of [
      { status: 'usage_unknown', boundary: 'real' },
      { status: 'contradicted', boundary: 'real' },
      { status: 'applied', boundary: 'degraded' },
      { status: 'applied', boundary: 'real' },
    ].entries()) {
      await seedReceipt(userId, {
        taskRunId: 'turn-applied', projectionId: `proj-applied-${index}`,
        assetId: 'asset-applied', assetVersion: '1', ...entry,
      });
    }

    const { readKstarAssetEffect } = await import('../../../../src/main/features/kstar/asset-effect');
    const snapshot = await readKstarAssetEffect(userId);
    expect(snapshot.assets).toHaveLength(1);
    expect(snapshot.assets[0].usedTaskCount).toBe(1);
  });

  it('classifies run outcomes from reviews and counts only evolution-ready reviews', async () => {
    const userId = 'local-account-effect-outcomes';
    const confirmed = await seedEpisode(userId, {
      suffix: 'outcome-1', taskRunId: 'run-outcome-1', reuseTurnIds: ['turn-outcome-1'],
    });
    const pending = await seedEpisode(userId, {
      suffix: 'outcome-2', taskRunId: 'run-outcome-2', reuseTurnIds: ['turn-outcome-2'],
    });
    await seedEpisode(userId, {
      suffix: 'outcome-3', taskRunId: 'run-outcome-3', reuseTurnIds: ['turn-outcome-3'],
    });
    await seedReview(userId, confirmed, {
      outcome: 'met_expected', reviewState: 'confirmed', reviewStatus: 'confirmed', needsConfirmation: false,
    });
    await seedReview(userId, pending, {
      outcome: 'met_expected', reviewState: 'inferred', reviewStatus: 'pending', needsConfirmation: false,
    });
    for (const [index, runId] of ['turn-outcome-1', 'turn-outcome-2', 'turn-outcome-3'].entries()) {
      await seedReceipt(userId, {
        taskRunId: runId, projectionId: `proj-outcome-${index}`,
        assetId: 'asset-outcome', assetVersion: '2',
      });
    }

    const { readKstarAssetEffect } = await import('../../../../src/main/features/kstar/asset-effect');
    const snapshot = await readKstarAssetEffect(userId);
    expect(snapshot.assets[0]).toMatchObject({
      usedTaskCount: 3,
      confirmedReviewCount: 1,
      outcomes: { better: 0, met: 2, worse: 0, unclear: 0, unknown: 1 },
    });
  });

  it('degrades without throwing and records review gaps', async () => {
    const userId = 'local-account-effect-degrade';
    const { readKstarAssetEffect } = await import('../../../../src/main/features/kstar/asset-effect');
    const empty = await readKstarAssetEffect(userId);
    expect(empty).toMatchObject({ assets: [], truncated: false, gaps: [] });

    const episode = await seedEpisode(userId, {
      suffix: 'degrade', taskRunId: 'run-degrade', reuseTurnIds: ['turn-degrade'],
    });
    await seedReceipt(userId, {
      taskRunId: 'turn-degrade', projectionId: 'proj-degrade', assetId: 'asset-degrade', assetVersion: '1',
    });
    const episodeStore = await import('../../../../src/main/features/kstar/episode-store');
    await episodeStore.replaceKstarJsonRecord(userId, 'reviews', {
      schemaVersion: 1,
      ownerId: userId,
      id: `ksr-${episode.id}`,
      episodeId: episode.id,
      deltaR: 'unknown',
      deltaA: 'unknown',
      outcome: 'met_expected',
      attribution: 'unclear',
      reason: 'malformed confidence',
      confidence: 'high',
      evidenceRefs: [],
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    } as never);

    const snapshot = await readKstarAssetEffect(userId);
    expect(snapshot.gaps).toContain('reviews_unavailable');
    expect(snapshot.assets[0].outcomes.unknown).toBe(1);
  });

  it('caps formatted evidence by entries and characters', async () => {
    const { formatKstarAssetEffectEvidence } = await import('../../../../src/main/features/kstar/asset-effect');
    const snapshot = {
      assets: Array.from({ length: 20 }, (_, index) => ({
        assetId: `asset-${index}`,
        assetVersion: '1',
        usedTaskCount: 20 - index,
        outcomes: { better: 0, met: 1, worse: 0, unclear: 0, unknown: 0 },
        confirmedReviewCount: 1,
      })),
      truncated: true,
      gaps: [] as never[],
      generatedAt: CREATED_AT,
    };
    const text = formatKstarAssetEffectEvidence(snapshot, 150);
    expect(text.length).toBeLessThanOrEqual(150);
    expect((text.match(/used=/g) || []).length).toBeLessThanOrEqual(6);
    expect(text.endsWith('…')).toBe(true);
    expect(formatKstarAssetEffectEvidence({ assets: [], truncated: false, gaps: [], generatedAt: CREATED_AT })).toBe('');
  });
});
