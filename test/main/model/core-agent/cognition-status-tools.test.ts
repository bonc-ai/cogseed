import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const uid = 'status-owner';
const at = '2026-11-12T08:00:00.000Z';
let root: string;
let previous: string | undefined;

const capabilityIndexMock = vi.hoisted(() => vi.fn(async () => [] as unknown[]));
vi.mock('../../../../src/main/features/skills', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/main/features/skills')>()),
  listSkillCapabilityIndexForUser: capabilityIndexMock,
}));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-cognition-status-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  capabilityIndexMock.mockReset().mockResolvedValue([]);
});
afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function buildTool() {
  const { createCognitionStatusTools } = await import('../../../../src/main/model/core-agent/cognition-status-tools');
  return createCognitionStatusTools({ userId: uid })[0];
}

async function seedOntology() {
  const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
  await createOntologyMd(uid, {
    id: 'status-module',
    title: '交付规范',
    description: '交付相关规则',
    scope: 'personal',
    access: 'task',
    markdown: '# 交付规范\n\n## 规则\n',
  });
  await mutateOntologyMd(uid, 'status-module', {
    kind: 'upsertRule',
    title: '周报时间',
    body: '周报需在周一上午发送',
  });
  await mutateOntologyMd(uid, 'status-module', {
    kind: 'upsertRule',
    title: '发布检查',
    body: '发布前先做边界验证',
  });
  await createOntologyMd(uid, {
    id: 'status-owner-module',
    title: '私人备注',
    description: '仅自己可见',
    scope: 'personal',
    access: 'owner_only',
  });
}

describe('read_cognition_status', () => {
  it('returns the ontology asset landscape and cognition skills', async () => {
    await seedOntology();
    const tool = await buildTool();
    const result = JSON.parse((await tool.execute({ sections: ['assets'] })).content);
    const assets = result.sections.assets;
    expect(assets.ontology.source).toBe('ontology-md');
    expect(assets.ontology.counts).toMatchObject({ total: 3, modules: 1, rules: 2 });
    expect(assets.ontology.recordsByKind).toMatchObject({ module: 1, rule: 2, entity: 0, concept: 0 });
    expect(assets.ontology.scopeExcluded).toBe(1);
    expect(assets.ontology.modules).toEqual([
      expect.objectContaining({ id: 'md:status-module', name: '交付规范', records: 2 }),
    ]);
    expect(assets.skills).toMatchObject({ total: 0, items: [] });
    expect(result.sections.inbox).toBeUndefined();
    expect(result.sections.kstar).toBeUndefined();
    expect(result.sections.nightly).toBeUndefined();
  });

  it('assets.skills 是全来源能力索引：只给名称与描述，认知技能标 cognition', async () => {
    capabilityIndexMock.mockResolvedValueOnce([
      { id: 'a1b2c3d4e5f6', name: '平台技能', description_zh: '平台能力', description_en: '', source: 'platform', enabled: true },
      { id: 'claude:foo', name: '[Claude] foo', description_zh: '外部技能', description_en: '', source: 'external', enabled: true },
      { id: 'cog-writer', name: '认知写作', description_zh: '写作方法', description_en: '', source: 'custom', enabled: true, cognitionOwned: true },
      { id: 'expense-workbench', name: '报销工作台', description_zh: '系统协议', description_en: '', source: 'system', enabled: true },
    ]);
    const tool = await buildTool();
    const result = JSON.parse((await tool.execute({ sections: ['assets'] })).content);
    expect(result.sections.assets.skills).toEqual({
      total: 4,
      items: [
        { id: 'a1b2c3d4e5f6', name: '平台技能', source: 'platform', enabled: true, description: '平台能力' },
        { id: 'claude:foo', name: '[Claude] foo', source: 'external', enabled: true, description: '外部技能' },
        { id: 'cog-writer', name: '认知写作', source: 'custom', enabled: true, description: '写作方法', cognition: true },
        { id: 'expense-workbench', name: '报销工作台', source: 'system', enabled: true, description: '系统协议' },
      ],
    });
  });


  it('reads KSTAR requirements with closing calibration and the nightly evolution subline', async () => {
    const requirements = await import('../../../../src/main/features/kstar/requirement-store');
    const base = requirements.createKstarRequirementRecord(uid, {
      taskId: 'kst-status-task', conversationId: 'status-chat', userMessageIds: ['msg-status-1'],
      title: '整理交付规范', goalText: '把交付规范整理进本体', rHat: {
        summary: '规范可查', acceptanceSignals: ['规则可查'], source: 'user_message', confidence: 0.8,
      },
    });
    await requirements.replaceKstarRequirement(uid, {
      ...base, status: 'closed', closedAt: at, updatedAt: at,
      completionEvidence: {
        finalStatus: 'completed', producedFiles: [], acceptanceEvidence: ['用户确认'],
        evidenceItems: [{ kind: 'reply_excerpt', text: '已整理好交付规范' }],
        forecastCheck: { verdict: 'met', items: [{ signal: '规则可查', verdict: 'met', evidence: 'reply_excerpt:已整理好交付规范' }] },
      },
      prmReview: {
        expectedResult: '规范可查', actualResult: '已入库', scores: { accuracy: 0.9, completeness: 0.8, usefulness: 0.8, clarity: 0.9 },
        weightedScore: 0.86, deltaR: 0.1, deltaA: 0.1, outcome: 'met_expected', attribution: 'model',
        reason: '规则已写入并可在盘点中读到', confidence: 0.8, evidenceRefs: [],
      },
    });
    const { evolutionCardId, replaceEvolutionCard } = await import('../../../../src/main/features/kstar/evolution-card');
    const target = {
      kind: 'ontology', candidateId: 'candidate-1', commandId: 'cmd-1', baselineRevision: 3,
      appliedRevision: 4, recordIds: ['status-rule'], box: 'content', autoApply: true, status: 'applied',
    };
    await replaceEvolutionCard(uid, {
      schemaVersion: 1, ownerId: uid, id: evolutionCardId(base.id), requirementId: base.id,
      taskId: 'kst-status-task', conversationId: 'status-chat', status: 'applied', riskClass: 'content',
      reviewIds: ['ksr-status'], evidence: { episodeIds: ['kse-status'], forecastId: 'forecast-status' },
      targets: [target],
      attempts: [{
        attempt: 1, trigger: 'nightly_catchup', at, fingerprint: 'fingerprint-1',
        reviewIds: ['ksr-status'], episodeIds: ['kse-status'], outcome: 'applied',
        reasons: ['复盘发现可沉淀的交付规则'], targets: [target],
      }],
      createdAt: at, updatedAt: at,
    });
    const { replaceKstarJsonRecord } = await import('../../../../src/main/features/kstar/episode-store');
    await replaceKstarJsonRecord(uid, 'evolution-nightly', {
      schemaVersion: 1, ownerId: uid, id: 'run-status-1', runId: 'run-status-1', trigger: 'nightly',
      windowKey: '2026-11-12:night', startedAt: at, finishedAt: at,
      items: [{
        requirementId: base.id, title: '整理交付规范', outcome: 'applied', reasons: ['applied'],
        targets: [{ kind: 'ontology', status: 'applied', candidateId: 'candidate-1' }], at,
      }],
      counts: { scanned: 1, evaluated: 1, awaiting: 0, skipped: 0, blocked: 0, failed: 0, declined: 0 },
    });
    await replaceKstarJsonRecord(uid, 'evolution-nightly', {
      schemaVersion: 1, ownerId: uid, id: 'last-run', lastRunAt: at, windowKey: '2026-11-12:night',
      trigger: 'nightly', scanned: 2, evaluated: 1, skipped: 1, failed: 0,
      runId: 'run-status-1', startedAt: at,
    });

    const tool = await buildTool();
    const result = JSON.parse((await tool.execute({ sections: ['kstar', 'nightly'], limit: 10 })).content);
    expect(result.sections.kstar.items).toEqual([
      expect.objectContaining({
        id: base.id, status: 'closed', title: '整理交付规范',
        review: expect.objectContaining({ outcome: 'met_expected' }),
        completion: expect.objectContaining({ forecastCheck: expect.objectContaining({ verdict: 'met' }) }),
      }),
    ]);
    expect(result.sections.nightly.lastRun).toMatchObject({ scanned: 2, evaluated: 1, skipped: 1, failed: 0 });
    expect(result.sections.nightly.lastRun).toMatchObject({
      runId: 'run-status-1',
      items: [expect.objectContaining({
        requirementId: base.id, outcome: 'applied',
        targets: [expect.objectContaining({ kind: 'ontology', candidateId: 'candidate-1' })],
      })],
    });
    expect(result.sections.nightly.cards).toEqual([
      expect.objectContaining({
        requirementId: base.id, status: 'applied', riskClass: 'content',
        lastAttempt: expect.objectContaining({ trigger: 'nightly_catchup', outcome: 'applied' }),
        targets: [expect.objectContaining({ kind: 'ontology', status: 'applied', recordIds: ['status-rule'] })],
      }),
    ]);
  });

  it('returns one requirement end to end, including its evolution card', async () => {
    const requirements = await import('../../../../src/main/features/kstar/requirement-store');
    const base = requirements.createKstarRequirementRecord(uid, {
      taskId: 'kst-detail-task', conversationId: 'detail-chat', userMessageIds: ['msg-detail-1'],
      title: '补交付说明', goalText: '给交付说明补上回执证据', rHat: {
        summary: '说明补齐', acceptanceSignals: ['说明包含回执'], source: 'user_message', confidence: 0.7,
      },
    });
    await requirements.replaceKstarRequirement(uid, {
      ...base, status: 'waiting_review', updatedAt: at,
      completionEvidence: {
        finalStatus: 'waiting_confirmation', producedFiles: [], acceptanceEvidence: [],
        evidenceItems: [{ kind: 'artifact', text: 'cloud/artifacts/delivery.md 已生成' }],
        forecastCheck: { verdict: 'unknown', items: [{ signal: '说明包含回执', verdict: 'unknown' }] },
        closeReason: '回执尚未确认',
      },
    });
    const { evolutionCardId, replaceEvolutionCard } = await import('../../../../src/main/features/kstar/evolution-card');
    await replaceEvolutionCard(uid, {
      schemaVersion: 1, ownerId: uid, id: evolutionCardId(base.id), requirementId: base.id,
      status: 'awaiting_confirmation', riskClass: 'structural', reviewIds: [], evidence: { episodeIds: [] },
      targets: [{
        kind: 'skill', skillId: 'delivery-writer', proposalId: 'proposal-1',
        status: 'awaiting_confirmation',
      }],
      attempts: [{
        attempt: 1, trigger: 'nightly_catchup', at, fingerprint: 'fingerprint-2',
        reviewIds: [], episodeIds: [], outcome: 'awaiting_confirmation', reasons: ['需要确认技能改动'],
        targets: [{
          kind: 'skill', skillId: 'delivery-writer', proposalId: 'proposal-1',
          status: 'awaiting_confirmation',
        }],
      }],
      createdAt: at, updatedAt: at,
    });
    const tool = await buildTool();
    const result = JSON.parse((await tool.execute({ sections: ['kstar'], requirementId: base.id })).content);
    const detail = result.sections.kstar.detail;
    expect(detail).toMatchObject({
      id: base.id, goalText: '给交付说明补上回执证据',
      completion: expect.objectContaining({ finalStatus: 'waiting_confirmation', forecastCheck: expect.objectContaining({ verdict: 'unknown' }) }),
      evolution: expect.objectContaining({ status: 'awaiting_confirmation', riskClass: 'structural' }),
    });
    expect(detail.completion.evidenceItems).toEqual([{ kind: 'artifact', text: 'cloud/artifacts/delivery.md 已生成' }]);
    expect(detail.evolution.targets).toEqual([expect.objectContaining({ kind: 'skill', skillId: 'delivery-writer', status: 'awaiting_confirmation' })]);
  });

  it('rejects unknown sections and out-of-range limits', async () => {
    const tool = await buildTool();
    expect((await tool.execute({ sections: ['unknown'] })).isError).toBe(true);
    expect((await tool.execute({ limit: 0 })).isError).toBe(true);
    expect((await tool.execute({ limit: 51 })).isError).toBe(true);
  });
});
