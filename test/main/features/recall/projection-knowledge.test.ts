import { seedStoredAbilityAsset } from '../../../helpers/stored-ability-asset';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmp: string;
let previous: string | undefined;

beforeEach(() => {
  vi.resetModules();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-projection-knowledge-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmp;
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(tmp, { recursive: true, force: true });
});

let assetSeq = 0;
async function createAsset(input: { judgment: string; summary: string }) {
  const service = await import('../../../../src/main/features/cognition/ontology/service');
  const { readKnowledgeRecord } = await import('../../../../src/main/features/cognition/knowledge-service');
  const doc = service.readOntologyDocument('user-a');
  const moduleId = 'mod-projection';
  const recordId = `rule-projection-${++assetSeq}`;
  const actions: Array<Record<string, unknown>> = [];
  if (!doc.records[moduleId]) actions.push({ intent: 'create', recordId: moduleId, sourceLabel: 'test',
    record: { kind: 'module', name: '投影测试', description: '', scope: { kind: 'personal' } } });
  actions.push({ intent: 'create', recordId, sourceLabel: 'test',
    record: { kind: 'rule', moduleId, name: input.summary, requirement: input.judgment,
      strength: 'required', condition: null, effect: { kind: 'note' }, exception: '' } });
  await service.commitOntologyCommand('user-a', { commandId: `projection-fixture-${assetSeq}`, expectedRevision: doc.revision, actions });
  return { asset: await readKnowledgeRecord('user-a', recordId) };
}

describe('committed projection knowledge', () => {
  it('keeps full method bodies and all conditions, and omits whole over-budget assets from every knowledge reference', async () => {
    const now = new Date().toISOString();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const asset = await seedStoredAbilityAsset('user-a', { schemaVersion: 1, ownerId: 'user-a', id: `aa-complete-${i}`,
        candidateId: `cand-complete-${i}`, title: `完整方法 ${i}`, type: 'cognition', statement: '方法步骤。'.repeat(680) + `尾部限制${i}`,
        applicableWhen: Array.from({ length: 12 }, (_, n) => `适用条件${n + 1}`), forbiddenWhen: ['不可宣称外部事实已核实'],
        evidenceRefs: [{ kind: 'execution', id: `exec-complete-${i}` }], scope: 'general', status: 'active', maturity: 'bud',
        version: '1', lifecycleStatus: 'user_confirmed_unverified', reviewDecisionId: 'legacy-untracked', createdAt: now, updatedAt: now });
      ids.push(asset.id);
    }
    const projections = await import('../../../../src/main/features/recall/context-projection');
    const knowledge = await import('../../../../src/main/features/recall/projection-knowledge');
    const preview = await projections.previewContextProjection('user-a', { taskRunId: 'task-complete', purpose: 'review', explicitAssetIds: ids });
    await projections.confirmContextProjection('user-a', preview.id);
    const loaded = await knowledge.loadCommittedProjectionKnowledge('user-a', preview.id);
    expect(loaded.omittedAssetIds!.length).toBeGreaterThan(0);
    expect(loaded.abilityAssetRefs).toEqual(loaded.abilityAssets.map(asset => asset.id));
    expect(Object.keys(loaded.assetVersions)).toEqual(loaded.abilityAssetRefs);
    for (const asset of loaded.abilityAssets) {
      expect(asset.statement).toContain(`尾部限制${ids.indexOf(asset.id)}`);
      expect(asset.applicableWhen).toHaveLength(12);
      expect(asset.applicableWhen![11]).toBe('适用条件12');
    }
  });
  it('loads only the exact assets frozen by the confirmed projection', async () => {
    const selected = await createAsset({ judgment: 'Validate OAuth callback state before exchange.', summary: 'OAuth rule' });
    const unprojected = await createAsset({ judgment: 'When deploying the billing service, run the migration check first, then deploy, then verify the health endpoint.', summary: 'Billing deploy' });
    const refs = await import('../../../../src/main/features/recall/workspace-refs');
    const projection = await import('../../../../src/main/features/recall/context-projection');
    const knowledge = await import('../../../../src/main/features/recall/projection-knowledge');
    await refs.addWorkspaceAssetReference('user-a', { assetId: selected.asset.id, workspaceId: 'workspace-a', scope: 'review' });
    await refs.addWorkspaceAssetReference('user-a', { assetId: unprojected.asset.id, workspaceId: 'workspace-a', scope: 'other' });
    const preview = await projection.previewContextProjection('user-a', {
      taskRunId: 'task-a', workspaceId: 'workspace-a', purpose: 'review',
    });
    const confirmed = await projection.confirmContextProjection('user-a', preview.id);

    const loaded = await knowledge.loadCommittedProjectionKnowledge('user-a', confirmed.id);

    expect(loaded.abilityAssetRefs).toEqual([selected.asset.id]);
    expect(loaded.assetVersions).toEqual(confirmed.assetVersions);
    expect(loaded.abilityAssets.map((asset) => asset.id)).not.toContain(unprojected.asset.id);
  });

  it('rejects preview projections as an execution knowledge boundary', async () => {
    const selected = await createAsset({ judgment: 'When reviewing a callback, check the state parameter first, then verify the redirect target, then confirm the token exchange result.', summary: 'Callback review' });
    const projection = await import('../../../../src/main/features/recall/context-projection');
    const knowledge = await import('../../../../src/main/features/recall/projection-knowledge');
    const preview = await projection.previewContextProjection('user-a', {
      taskRunId: 'task-preview', purpose: 'review',
    });
    expect(preview.assetIds).toContain(selected.asset.id);

    await expect(knowledge.loadCommittedProjectionKnowledge('user-a', preview.id))
      .rejects.toMatchObject({ code: 'projection_not_committed' });
  });

  it('cuts ontology titles at sentence boundaries instead of mid-word', async () => {
    const paths = await import('../../../../src/main/paths');
    const profileFile = paths.userProfileFile('user-a');
    fs.mkdirSync(path.dirname(profileFile), { recursive: true });
    // 条目1（111 字，第 51 字有句读边界）：走边界截断分支。
    const bounded = 'A'.repeat(50) + '，' + 'B'.repeat(60);
    // 条目2（82 字，前 40 字内只有第 3 字一个句读）：保长度硬切分支。
    const hardCut = '第一句。' + '长'.repeat(78) + '。';
    fs.writeFileSync(profileFile, `${bounded}\n§\n${hardCut}`, 'utf8');

    const { loadOntologyAssets } = await import('../../../../src/main/features/recall/projection-knowledge');
    const assets = await loadOntologyAssets('user-a');

    expect(assets).toHaveLength(2);
    const [boundedAsset, hardCutAsset] = assets;
    // 边界分支：在「，」处收口，带省略号，且不超过 80+1。
    expect(boundedAsset.title.endsWith('，…')).toBe(true);
    expect(boundedAsset.title.length).toBeLessThanOrEqual(81);
    // 硬切分支：无近处句读，保长度硬切，同样以省略号收尾。
    expect(hardCutAsset.title.startsWith('第一句。')).toBe(true);
    expect(hardCutAsset.title.endsWith('…')).toBe(true);
    expect(hardCutAsset.title.length).toBeLessThanOrEqual(81);
    // statement 保留全文；id 仍按全文内容寻址。
    expect(boundedAsset.statement).toBe(bounded);
    expect(assets.every((asset) => /^onto-[a-f0-9]{24}$/.test(asset.id))).toBe(true);
  });
});
