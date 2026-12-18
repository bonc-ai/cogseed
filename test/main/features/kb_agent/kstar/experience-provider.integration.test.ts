import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let root: string;
let previousRoot: string | undefined;
const userId = 'math-kstar-provider-user';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-math-kstar-provider-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('KstarExperienceProvider integration', () => {
  it('recalls the seeded mistake-rule, related task and forecast without raw episode text', async () => {
    const { seedMathKstar } = await import('../../../../helpers/math-kstar-seed');
    const seed = await seedMathKstar(userId);
    const provider = await import('../../../../../src/main/features/kb_agent/kstar/experience-provider');
    const query = '求闭区间最大值和最小值，为什么容易漏掉端点？';
    const understanding = {
      problemType: 'closed-interval-extrema',
      concepts: ['闭区间', '最值', '端点', '驻点'],
    };

    const assets = await provider.readKstarAssets({
      userId,
      query,
      ...understanding,
    }, { listAssets: async () => [seed.asset] });
    expect(assets.applicableAssets).toEqual(expect.arrayContaining([
      expect.objectContaining({
        assetId: seed.asset.id,
        assetType: 'mistake-rule',
        status: 'active',
        statement: '闭区间最值必须比较驻点和端点。',
        citation: `kstar:${seed.asset.id}@1`,
      }),
    ]));

    const experience = await provider.readKstarExperience({
      userId,
      query,
      cid: 'cid-new-question',
      ...understanding,
    });
    expect(experience.relatedPastTasks[0]).toMatchObject({
      taskId: seed.task.id,
      requirementId: seed.requirement.id,
      outcome: 'failure',
      problemType: 'closed-interval-extrema',
    });
    expect(experience.relatedPastTasks[0].evidenceRefs).toEqual(expect.arrayContaining([
      `task:${seed.task.id}`,
      `review:${seed.task.aggregateReviewId}`,
    ]));
    expect(experience.forecasts[0]).toMatchObject({
      forecastId: seed.forecastId,
      risk: expect.stringContaining('忘记端点'),
      recommendedAction: '闭区间最值必须比较驻点和端点。',
      status: 'active',
    });

    const promptSafe = JSON.stringify({ assets, experience });
    expect(promptSafe).not.toContain('RAW_EPISODE_MARKER');
    expect(promptSafe).not.toContain(seed.episode.r.finalText);
  });

  it('persists projection, review, improvement, injection and usage receipts', async () => {
    const { seedMathKstar } = await import('../../../../helpers/math-kstar-seed');
    const seed = await seedMathKstar(userId);
    const [reviews, improvements, injections, usage, recallStore] = await Promise.all([
      import('../../../../../src/main/features/kstar/review-service'),
      import('../../../../../src/main/features/kstar/improvement-outcome'),
      import('../../../../../src/main/features/recall/injection-receipt'),
      import('../../../../../src/main/features/recall/asset-usage-receipt'),
      import('../../../../../src/main/features/recall/store'),
    ]);

    await expect(recallStore.readRecallJsonRecord(userId, 'projections', seed.projectionId))
      .resolves.toMatchObject({ id: seed.projectionId, status: 'confirmed' });
    await expect(reviews.readKstarReview(userId, seed.episode.id))
      .resolves.toMatchObject({ reviewStatus: 'confirmed', lesson: '闭区间最值必须比较驻点和端点。' });
    await expect(improvements.readKstarImprovementOutcome(userId, seed.episode.id))
      .resolves.toMatchObject({ conclusion: 'no_update', reviewId: `ksr-${seed.episode.id}` });
    await expect(injections.listInjectionReceipts(userId)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: seed.injectionReceiptId, assetId: seed.asset.id, status: 'injected' }),
    ]));
    await expect(usage.listAssetUsageReceipts(userId)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: seed.usageReceiptId, assetId: seed.asset.id, status: 'applied' }),
    ]));
  });
});
