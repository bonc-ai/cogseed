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

const create = (recordId: string, record: Record<string, unknown>) => ({
  intent: 'create', recordId, record, sourceLabel: 'synthetic status setup',
});

async function seedOntology() {
  const { commitOntologyCommand } = await import('../../../../src/main/features/cognition/ontology/service');
  await commitOntologyCommand(uid, {
    commandId: 'status-ontology', expectedRevision: 0, actions: [
      create('status-module', {
        kind: 'module', name: '交付规范', description: '交付相关规则', scope: { kind: 'personal' }, access: 'task',
      }),
      create('status-rule', {
        kind: 'rule', moduleId: 'status-module', name: '周报时间', requirement: '周报需在周一上午发送',
        strength: 'required', condition: null, effect: { kind: 'note' }, exception: '',
      }),
      create('status-owner-rule', {
        kind: 'rule', moduleId: 'status-module', name: '私人备注', requirement: '仅自己可见的备注',
        strength: 'suggestion', condition: null, effect: { kind: 'note' }, exception: '', access: 'owner_only',
      }),
    ],
  });
}

describe('read_cognition_status', () => {
  it('returns the ontology asset landscape and cognition skills', async () => {
    await seedOntology();
    const tool = await buildTool();
    const result = JSON.parse((await tool.execute({ sections: ['assets'] })).content);
    const assets = result.sections.assets;
    expect(assets.ontology.counts).toMatchObject({ total: 3, modules: 1 });
    expect(assets.ontology.recordsByKind).toMatchObject({ module: 1, rule: 2 });
    expect(assets.ontology.modules).toEqual([
      expect.objectContaining({ id: 'status-module', name: '交付规范', records: 2 }),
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

  it('exposes the latest window attempt and the no-input diagnostic without putting it in the inbox', async () => {
    const { replaceKstarJsonRecord } = await import('../../../../src/main/features/kstar/episode-store');
    const { evolutionCardId, replaceEvolutionCard } = await import('../../../../src/main/features/kstar/evolution-card');
    await replaceKstarJsonRecord(uid, 'evolution-nightly', {
      schemaVersion: 1, ownerId: uid, id: 'last-window-attempt', runId: 'run-window-1',
      attemptedWindowKey: '2026-12-01', status: 'held', reason: 'no_review', trigger: 'nightly',
      startedAt: at, finishedAt: at, completeWindow: false,
      scanned: 3, evaluated: 0, skipped: 2, blocked: 1, failed: 0,
    });
    const cardId = evolutionCardId('req-no-review');
    await replaceEvolutionCard(uid, {
      schemaVersion: 1, ownerId: uid, id: cardId, requirementId: 'req-no-review',
      status: 'blocked', riskClass: 'none', reviewIds: [], evidence: { episodeIds: [] }, targets: [],
      attempts: [{
        attempt: 1, trigger: 'nightly_catchup', at, fingerprint: 'fingerprint-no-review',
        reviewIds: [], episodeIds: [], outcome: 'blocked', reasons: ['no_review'], targets: [],
      }],
      createdAt: at, updatedAt: at,
    } as never);

    const tool = await buildTool();
    const result = JSON.parse((await tool.execute({ sections: ['inbox', 'nightly'], limit: 10 })).content);
    expect(result.sections.nightly.lastWindowAttempt).toMatchObject({
      attemptedWindowKey: '2026-12-01', status: 'held', reason: 'no_review', completeWindow: false,
    });
    expect(result.sections.nightly.diagnostics).toMatchObject({ noInputBlocked: 1 });
    expect(JSON.stringify(result.sections.inbox)).not.toContain(cardId);
  });

  it('nightly reason/outcome distributions cover all items even when the item list is truncated', async () => {
    const { replaceKstarJsonRecord } = await import('../../../../src/main/features/kstar/episode-store');
    const item = (id: string, outcome: string, reasons: string[]) => ({
      requirementId: id, title: id, outcome, reasons, targets: [], at,
    });
    await replaceKstarJsonRecord(uid, 'evolution-nightly', {
      schemaVersion: 1, ownerId: uid, id: 'run-dist', runId: 'run-dist', trigger: 'nightly',
      startedAt: at, finishedAt: at, status: 'held', reason: 'no_review', attemptedWindowKey: '2026-11-25',
      items: [
        item('r1', 'skipped', ['already_evaluated']),
        item('r2', 'skipped', ['already_evaluated']),
        item('r3', 'skipped', ['already_evaluated']),
        item('r4', 'skipped', ['low_reuse_value']),
        item('r5', 'blocked', ['no_review']),
      ],
      counts: { scanned: 5, evaluated: 0, awaiting: 0, skipped: 4, blocked: 1, failed: 0, declined: 0 },
    });
    await replaceKstarJsonRecord(uid, 'evolution-nightly', {
      schemaVersion: 1, ownerId: uid, id: 'last-run', lastRunAt: at, trigger: 'nightly',
      scanned: 5, evaluated: 0, skipped: 4, blocked: 1, failed: 0, runId: 'run-dist', startedAt: at,
    });
    const tool = await buildTool();
    const result = JSON.parse((await tool.execute({ sections: ['nightly'], limit: 1 })).content);
    const lastRun = result.sections.nightly.lastRun;
    expect(lastRun.items).toHaveLength(1);
    expect(lastRun.itemsTruncated).toBe(true);
    expect(lastRun.status).toBe('held');
    expect(lastRun.reason).toBe('no_review');
    expect(lastRun.attemptedWindowKey).toBe('2026-11-25');
    expect(lastRun.outcomeCounts).toEqual({ skipped: 4, blocked: 1 });
    expect(lastRun.reasonCounts).toEqual({ already_evaluated: 3, low_reuse_value: 1, no_review: 1 });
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
