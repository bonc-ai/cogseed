import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as os from 'node:os';
import { trustedIpcSender } from '../../helpers/trusted-ipc-sender';

type InvokeResult = { ok: boolean; error?: string } & Record<string, unknown>;
type InvokeFn = (event: unknown, req: { channel: string; payload?: unknown }) => Promise<InvokeResult>;

let invokeHandler: InvokeFn | null = null;
const TEST_UID = 'uCognitionIpc';
const dialogMock = vi.hoisted(() => vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: InvokeFn) => {
      if (channel === 'cogseed.invoke') invokeHandler = fn;
    },
    on: vi.fn(),
  },
  shell: { openExternal: vi.fn(async () => undefined), showItemInFolder: vi.fn() },
  BrowserWindow: { getFocusedWindow: vi.fn(() => null), getAllWindows: vi.fn(() => []) },
  dialog: { showOpenDialog: dialogMock },
  app: { getPath: vi.fn(() => os.tmpdir()), isPackaged: false },
}));

vi.mock('../../../src/main/features/cognition/skill-home', () => ({
  SYSTEM_ONTOLOGY_MODULE_IDS: ['mod-skills'],
  markSkillCognitionForUser: vi.fn(async () => true),
  unmarkSkillCognitionForUser: vi.fn(async () => true),
}));

vi.mock('../../../src/main/features/cognition/knowledge-service', () => ({
  listKnowledgeRecords: vi.fn(async () => ([{ id: 'asset_1', title: '能力资产', type: 'rule', updatedAt: '2026-01-01T00:00:00Z' }])),
  readKnowledgeRecord: vi.fn(async (_uid: string, id: string) => ({ id, title: '能力资产', type: 'rule' })),
  listKnowledgeVersions: vi.fn(async () => []),
}));

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  logFromRenderer: vi.fn(),
}));

vi.mock('../../../src/main/features/cognition', () => ({
  DEFAULT_COGNITION_PAGE_SIZE: 50,
  MAX_COGNITION_PAGE_SIZE: 100,
  listCognitionAssets: vi.fn(async () => ([{ id: 'asset_1', title: '能力资产', type: 'knowledge' }])),
  listCognitionAssetPage: vi.fn(async (_uid: string, page: number, pageSize: number) => ({
    items: [{ id: 'cog_1', title: '认知', stage: 'seed', evidenceCount: 0, reuseCount: 0 }],
    page,
    pageSize,
    total: 1,
    totalPages: 1,
  })),
  getSkillCognitionSummary: vi.fn(async (_uid: string, skillId: string) => ({
    skillId,
    version: '2',
    baselineStatus: 'available',
    recentReceipts: [],
    versions: [{ version: '2', canRollback: true, rollbackScope: 'full_tree' }],
  })),
  diffSkillCognitionVersions: vi.fn(async () => ({
    added: 1, modified: 1, deleted: 0, unchanged: 2,
    files: [{ path: 'SKILL.md', status: 'modified', lines: [{ type: 'context', text: 'ok' }] }],
  })),
  previewSkillCognitionRollback: vi.fn(async (_uid: string, skillId: string, version: string) => ({
    skillId,
    currentVersion: '2',
    currentRevisionId: 'revision-2',
    currentManifestHash: 'a'.repeat(64),
    targetVersion: version,
    targetRevisionId: 'revision-1',
    targetManifestHash: 'b'.repeat(64),
    rollbackScope: 'full_tree',
  })),
  rollbackSkillCognitionVersion: vi.fn(async (_uid: string, skillId: string, version: string) => ({
    ok: true, skillId, version: '3', restoredFromVersion: version, rollbackScope: 'full_tree',
  })),
}));

beforeEach(async () => {
  // Keep the isolated workspace assigned by test/setup-env.ts.
  invokeHandler = null;
  dialogMock.mockReset().mockResolvedValue({ canceled: true, filePaths: [] });
  vi.resetModules();
  vi.clearAllMocks();
  vi.doMock('../../../src/main/ipc/local_agents', () => ({ invokeHandlers: {} }));
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
  const ipc = await import('../../../src/main/ipc/index');
  ipc.register();
});

afterEach(() => {
  vi.resetModules();
});

function call(channel: string, payload: unknown = {}): Promise<InvokeResult> {
  if (!invokeHandler) throw new Error('invoke handler not registered');
  return invokeHandler({ sender: trustedIpcSender() }, { channel, payload });
}

describe('ipc cognition channels', () => {
  it('手动认知草稿与保存通道退休，完整参数也无法重新触发形成', async () => {
    for (const channel of ['cognition.capture.draft', 'cognition.capture.save', 'recall.candidates.save', 'cognition.ontology.import.submit']) {
      const result = await call(channel, { conversationId: 'conv_1', messageId: 'msg_2', text: '旧手动草稿请求', judgment: '可复用方法', summary: '方法', suggestedType: 'personal', suggestedScope: 'general' });
      expect(result.ok).toBe(false);
    }
  });

  it('能力资产列表返回当前用户数据', async () => {
    expect((await call('cognition.assets.list')).assets).toEqual([
      expect.objectContaining({ id: 'asset_1' }),
    ]);
  });

  it('资产列表的类型过滤收四类正式资产，不收上一代分类（N-6）', async () => {
    // 曾经这里收的是 skill/knowledge/ontology/evaluation，与适配器实际过滤的
    // personal/rule/template/skill_method **完全不相交**：传合法类型抛错、
    // 传能过校验的类型恒返回空列表。渲染层当时不传该参数，所以一直潜伏。
    for (const type of ['personal', 'rule', 'template', 'skill_method']) {
      expect((await call('cognition.assets.list', { type })).ok).toBe(true);
    }
    for (const stale of ['skill', 'knowledge', 'ontology', 'evaluation']) {
      expect((await call('cognition.assets.list', { type: stale })).ok).toBe(false);
    }
  });

  it('保留资产列表 channel；旧版分页读入口已随死路由下线', async () => {
    expect((await call('cognition.assets.page', { page: '2', pageSize: '20' })).ok).toBe(false);
    expect((await call('cognition.assets.list')).ok).toBe(true);
  });

  it('matches md-entity usage only by exact read identity and keeps adoption empty', async () => {
    const { recordAssetAgentReads } = await import('../../../src/main/features/recall/agent-read-accounting');
    const assetId = 'md-entity:project:出勤:联系人';
    await recordAssetAgentReads({ userId: TEST_UID, turnId: 'turn-read' },
      [assetId, 'md-entity:project:出勤'].map(id => ({ assetId: id, assetVersion: '2' })));
    expect(await call('recall.usage.list', { assetId })).toMatchObject({
      ok: true, usage: [{ assetId, assetVersion: '2', outcome: 'agent_read', taskRunId: 'turn-read' }],
    });
    expect(await call('cognition.assets.usage.list', { assetId })).toMatchObject({ ok: true, items: [] });
    for (const id of ['md-entity:project', 'md-entity:project:../unsafe', 'md-concept:project:出勤']) {
      expect((await call('recall.usage.list', { assetId: id })).ok).toBe(false);
    }
  });

  it('版本与采用记录走只读 cognition 通道', async () => {
    const versions = await call('cognition.assets.versions.list', { assetId: 'asset_1' });
    expect(versions).toMatchObject({ ok: true, versions: [], usage: [], audit: [] });
    const mdVersions = await call('cognition.assets.versions.list', { assetId: 'md-rule:personal:规则' });
    expect(mdVersions).toMatchObject({ ok: true, versions: [], usage: [], audit: [] });
    const usage = await call('cognition.assets.usage.list', { assetId: 'asset_1' });
    expect(usage).toMatchObject({ ok: true, items: [] });
    expect((await call('cognition.assets.versions.list', { assetId: '../bad' })).ok).toBe(false);
    expect((await call('cognition.assets.usage.list', { assetId: '../bad' })).ok).toBe(false);
  });

  it('本体错误详情只转发固定计数与已知 remedy，不带路径或消息，且旧 6 表通道已下线', async () => {
    const { ontologyErrorDetails } = await import('../../../src/main/ipc/cognition');
    const details = {
      limit: 100000, current: 3, receipts: 2, history: 4, entries: 1, submitted: 0,
      remedy: 'archive_history', path: '/private/store.json', message: 'secret', recordIds: ['rec-1'],
    };
    expect(ontologyErrorDetails('recall.assets.list', { details })).toBeUndefined();
    expect(ontologyErrorDetails('cognition.ontologyMd.mutate', { details })).toEqual({
      limit: 100000, current: 3, receipts: 2, history: 4, entries: 1, submitted: 0, remedy: 'archive_history',
    });
    expect(ontologyErrorDetails('cognition.ontologyMd.save', { details: {
      current: -1, limit: 1.5, remedy: 'delete_everything', path: '/x',
    } })).toBeUndefined();
    expect((await call('cognition.ontology.snapshot')).ok).toBe(false);
    expect((await call('cognition.ontology.command.commit', { command: {} })).ok).toBe(false);
  });

  it('retires all legacy 6-table ontology compatibility channels', async () => {
    for (const suffix of ['snapshot', 'command.commit', 'module.lifecycle', 'document.edit', 'search', 'history.get', 'history.archive',
      'command.preview', 'access.preview', 'access.promote', 'export']) {
      expect(await call(`cognition.ontology.${suffix}`, {})).toMatchObject({ ok: false });
    }
  });

  it('提供 KSTAR 可观测性汇总通道 cognition.observability.summary', async () => {
    const res = await call('cognition.observability.summary');
    expect(res).toMatchObject({
      ok: true,
      summary: {
        regressionSafety: expect.objectContaining({ observedTotal: 0 }),
        latencyAndCost: expect.objectContaining({ episodeCount: 0 }),
      },
    });
  });

  it('旧版 CognitionAsset 写通道已全部下线', async () => {
    for (const channel of [
      'cognition.assets.capture',
      'cognition.assets.get',
      'cognition.assets.create',
      'cognition.assets.evidence.add',
      'cognition.assets.confirm',
      'cognition.assets.defer',
      'cognition.assets.reuse',
    ]) {
      expect((await call(channel, { assetId: 'cog_1', title: '认知', summary: '工作方式' })).ok).toBe(false);
    }
  });

  it('通过认知 Skill IPC 提供摘要、完整 diff 和带并发校验的回退', async () => {
    const summary = await call('skills.versions.summary', { skillId: 'skill-a' });
    expect(summary).toMatchObject({ ok: true, summary: { skillId: 'skill-a', version: '2' } });

    const diff = await call('skills.versions.diff', { skillId: 'skill-a', fromVersion: '1', toVersion: '2' });
    expect(diff).toMatchObject({ ok: true, diff: { added: 1, modified: 1 } });

    const preview = await call('skills.versions.rollback.preview', { skillId: 'skill-a', version: '1' });
    expect(preview).toMatchObject({ ok: true, preview: { targetVersion: '1', rollbackScope: 'full_tree' } });
    const rollback = await call('skills.versions.rollback', {
      skillId: 'skill-a', version: '1', expectedRevisionId: 'revision-2', expectedManifestHash: 'a'.repeat(64),
    });
    expect(rollback).toMatchObject({ ok: true, result: { restoredFromVersion: '1' } });
  });

  it('认知技能归属通道：纳入走 cognition.skills.mark，非法 id 被拒', async () => {
    expect((await call('cognition.skills.mark', { skillId: 'cognition-asset-template', source: 'manual' })).ok).toBe(true);
    expect((await call('cognition.skills.mark', { skillId: '../bad' })).ok).toBe(false);
  });

  it('拒绝不安全的 Skill diff 和回退参数', async () => {
    expect((await call('skills.versions.diff', { skillId: '../escape', fromVersion: '1', toVersion: '2' })).ok).toBe(false);
    expect((await call('skills.versions.rollback.preview', { skillId: 'skill-a', version: '../escape' })).ok).toBe(false);
    expect((await call('skills.versions.rollback', { skillId: 'skill-a', version: '1', expectedManifestHash: 'x' })).ok).toBe(false);
  });

  it('skills.forkToCustom 缺 id、未确认或无安装源时拒绝', async () => {
    expect((await call('skills.forkToCustom', {})).ok).toBe(false);
    expect((await call('skills.forkToCustom', { contentId: 'a1b2c3d4e5f6' })).ok).toBe(false);
    expect((await call('skills.forkToCustom', { contentId: 'a1b2c3d4e5f6', confirmed: true })).ok).toBe(false);
  });
});
