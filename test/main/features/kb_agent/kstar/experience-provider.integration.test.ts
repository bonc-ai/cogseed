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
      risk: expect.stringContaining('端点'),
      recommendedAction: '闭区间最值必须比较驻点和端点。',
      status: 'active',
    });

    const promptSafe = JSON.stringify({ assets, experience });
    expect(promptSafe).not.toContain('RAW_EPISODE_MARKER');
    expect(promptSafe).not.toContain(seed.episode.r.finalText);
  });

  it('persists BOT envelope, injection and usage receipts', async () => {
    const { seedMathKstar } = await import('../../../../helpers/math-kstar-seed');
    const seed = await seedMathKstar(userId);
    const [envelopes, injections, usage] = await Promise.all([
      import('../../../../../src/main/features/kstar/envelope-store'),
      import('../../../../../src/main/features/cognition/injection-receipt'),
      import('../../../../../src/main/features/cognition/asset-usage-receipt'),
    ]);

    await expect(envelopes.readBotKstarEnvelope(userId, seed.envelope.id))
      .resolves.toMatchObject({
        id: seed.envelope.id,
        phase: 'closed',
        review: expect.objectContaining({ status: 'completed', lesson: '闭区间最值必须比较驻点和端点。' }),
      });
    await expect(injections.listInjectionReceipts(userId)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: seed.injectionReceiptId, assetId: seed.asset.id, status: 'injected' }),
    ]));
    await expect(usage.listAssetUsageReceipts(userId)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: seed.usageReceiptId, assetId: seed.asset.id, status: 'applied' }),
    ]));
  });
});
