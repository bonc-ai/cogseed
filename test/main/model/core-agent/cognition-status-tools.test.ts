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


  it('reads single-rail BOT envelopes and nightly observation/run records', async () => {
    const { saveOntologyObservation } = await import('../../../../src/main/features/kstar/evolution-ontology-observation');
    const { replaceKstarJsonRecord } = await import('../../../../src/main/features/kstar/record-store');
    await saveOntologyObservation(uid, {
      schemaVersion: 1,
      ownerId: uid,
      id: 'obs-status-1',
      ontologyId: 'personal',
      sourceRef: 'ksr-status',
      baselineRevision: 3,
      appliedRevision: 4,
      recordIds: ['status-rule'],
      recordVersions: { 'status-rule': 4 },
      status: 'watching',
      since: at,
      until: '2026-11-19T08:00:00.000Z',
      createdAt: at,
      updatedAt: at,
    });
    await replaceKstarJsonRecord(uid, 'evolution-nightly', {
      schemaVersion: 1, ownerId: uid, id: 'run-status-1', runId: 'run-status-1', trigger: 'nightly',
      windowKey: '2026-11-12:night', startedAt: at, finishedAt: at,
      items: [],
      counts: { scanned: 1, evaluated: 1, awaiting: 0, skipped: 0, blocked: 0, failed: 0, declined: 0 },
    });
    await replaceKstarJsonRecord(uid, 'evolution-nightly', {
      schemaVersion: 1, ownerId: uid, id: 'last-run', lastRunAt: at, windowKey: '2026-11-12:night',
      trigger: 'nightly', scanned: 2, evaluated: 1, skipped: 1, failed: 0,
      runId: 'run-status-1', startedAt: at,
    });

    const tool = await buildTool();
    const result = JSON.parse((await tool.execute({ sections: ['kstar', 'nightly'], limit: 10 })).content);
    expect(result.sections.nightly.lastRun).toMatchObject({ scanned: 2, evaluated: 1, skipped: 1, failed: 0, runId: 'run-status-1' });
    expect(result.sections.nightly.observations).toEqual([
      expect.objectContaining({ id: 'obs-status-1', ontologyId: 'personal', status: 'watching', appliedRevision: 4 }),
    ]);
  });

  it('exposes BOT KSTAR envelopes and supports single-envelope lookup via taskId', async () => {
    const { openOrGetBotKstarEnvelope, updateBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    await openOrGetBotKstarEnvelope(uid, {
      id: 'task-env-status-1',
      cogseedTaskId: 'task-env-status-1',
      rootRunId: 'run-env-status-1',
      botId: 'bot-ops',
      spaceId: 'space-main',
      conversationId: 'chat-env-1',
      engineTrack: 'cogseed-native',
      triggerKind: 'routine',
      learningPolicy: 'allowed',
      openSource: 'before_turn_auto',
      title: '每日构建巡检',
      goalText: '检查夜间构建结果并输出摘要',
      knowledge: {
        ontologyDocIds: ['personal'],
        l1RuleIds: ['md-rule:personal:abc123'],
        skillCatalogIds: ['build-check'],
      },
    });
    await updateBotKstarEnvelope(uid, 'task-env-status-1', (cur) => ({
      ...cur,
      phase: 'closed',
      closedAt: at,
      forecast: {
        summary: '完成夜间构建检查并输出失败清单',
        acceptanceSignals: ['生成检查摘要'],
        frozenAt: at,
        source: 'model_forecast',
      },
      evidence: {
        ...cur.evidence,
        finalStatus: 'completed',
        durationMs: 1200,
        toolCalls: [{ name: 'bash', status: 'ok', substantive: true, at }],
      },
      terminalVerdict: { verdict: 'met', reasons: ['tool_ok'], checkedAt: at, replanCount: 0 },
      userConfirmation: { status: 'pending' },
      review: { status: 'completed', outcome: 'met_expected', attribution: 'unclear', reason: '产出达标', updatedAt: at },
    }));

    const tool = await buildTool();
    const res = JSON.parse((await tool.execute({ sections: ['kstar'], taskId: 'task-env-status-1' })).content);
    expect(res.sections.kstar.envelopes.counts).toMatchObject({ total: 1, pendingConfirm: 1, closed: 1 });
    expect(res.sections.kstar.envelopes.items[0]).toMatchObject({
      id: 'task-env-status-1',
      botId: 'bot-ops',
      triggerKind: 'routine',
      terminalVerdict: 'met',
      userConfirmation: 'pending',
    });
    expect(res.sections.kstar.envelopeDetail).toMatchObject({
      id: 'task-env-status-1',
      learningPolicy: 'allowed',
      evidence: expect.objectContaining({ finalStatus: 'completed', toolCallCount: 1, failedToolCount: 0, durationMs: 1200 }),
    });

    // Conversation scope must prevent taskId lookup from leaking an envelope from another conversation.
    const crossConv = JSON.parse((await tool.execute({
      sections: ['kstar'],
      conversationId: 'chat-other',
      taskId: 'task-env-status-1',
    })).content);
    expect(crossConv.sections.kstar.envelopeDetail).toBeNull();
    expect(crossConv.sections.kstar.envelopes.counts.total).toBe(0);

    // Total envelope counts must not be artificially capped at 50 when more than 50 envelopes exist.
    for (let i = 0; i < 51; i += 1) {
      await openOrGetBotKstarEnvelope(uid, {
        id: `task-env-bulk-${i}`,
        cogseedTaskId: `task-env-bulk-${i}`,
        botId: 'bot-ops',
        conversationId: 'chat-env-1',
        engineTrack: 'cogseed-native',
        triggerKind: 'routine',
        learningPolicy: 'allowed',
        title: `批量任务 ${i}`,
        goalText: `批量任务 ${i}`,
      });
    }
    const bulkRes = JSON.parse((await tool.execute({
      sections: ['kstar'],
      conversationId: 'chat-env-1',
      limit: 5,
    })).content);
    expect(bulkRes.sections.kstar.envelopes.counts.total).toBe(52);
    expect(bulkRes.sections.kstar.envelopes.items).toHaveLength(5);
    expect(bulkRes.sections.kstar.envelopes.truncated).toBe(true);
  });

  it('rejects unknown sections and out-of-range limits', async () => {
    const tool = await buildTool();
    expect((await tool.execute({ sections: ['unknown'] })).isError).toBe(true);
    expect((await tool.execute({ limit: 0 })).isError).toBe(true);
    expect((await tool.execute({ limit: 51 })).isError).toBe(true);
  });
});
