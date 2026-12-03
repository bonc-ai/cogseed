import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadCognitionAssets } from './helpers/cognition-renderer';

const asset = { id: 'synthetic-detail', title: '来源核对规则', type: 'cognition', contentCategory: 'rule', statement: '评审前核对来源，演练除外。', value: '用于正式评审的来源核对。', scope: 'review', applicableWhen: ['正式评审'], forbiddenWhen: ['演练'], status: 'active', version: '2', activeVersion: '2', evidenceRefs: [] };
const proposal = { id: 'synthetic-proposal', assetId: asset.id, baselineVersion: '2', state: 'pending', fields: ['value'], payload: { value: '用于正式评审和交付检查。' }, beforeValues: { value: asset.value }, reason: 'Synthetic evidence', createdAt: '2026-01-01T00:00:00Z' };

describe('shared complete cognition content', () => {
  it('shows the source-backed scope and treats old KSTAR general fallbacks as unrecorded', () => {
    const loaded = loadCognitionAssets({ assets: [asset] });
    const workflow = {
      ...asset, type: 'skill_method', scope: 'general', applicableWhen: undefined,
      evidenceRefs: [{ kind: 'execution', id: 'kse-legacy-workflow' }],
    };
    const legacy = loaded.ui.cognitionContentFields(workflow, { part: 'boundary' });
    expect(legacy).toContain('范围未记录');
    expect(legacy).not.toContain('跨任务通用');
    const migrated = loaded.ui.cognitionContentFields({
      ...workflow, scope: '安排周末出游', applicableWhen: ['安排周末出游'],
    }, { part: 'boundary' });
    expect(migrated).toContain('安排周末出游');
    expect(migrated).toContain('演练');
    expect(loaded.ui.cognitionContentFields({ ...workflow, origin: 'manual' })).toContain('跨任务通用');
  });

  it('shows absent purpose and boundaries without borrowing another version or inventing permission', () => {
    const loaded = loadCognitionAssets({ assets: [asset] });
    const html = loaded.ui.cognitionContentFields({ statement: '旧内容' });
    expect(html).toContain('用途');
    expect(html).not.toContain('未来用途');
    expect(html).toContain('使用边界');
    expect(html).toContain('未记录');
    expect(html).not.toContain(asset.value);
    expect(html).not.toContain('无限制');
    expect(loaded.ui.cognitionContentFields({ statement: '本体定义' }, { ontologyOnly: true })).toContain('不适用');
  });
  it('shows a saved candidate from its decision snapshot, with the same source and boundary sections', () => {
    const candidate = { id: 'synthetic-candidate', status: 'confirmed', summary: '旧候选标题', judgment: '未保存草案', value: '草案用途',
      suggestedType: 'cognition', suggestedScope: 'review', suggestedAction: 'create', reviewDecisionId: 'synthetic-decision', promotedAssetId: asset.id,
      capabilities: { isTerminal: true }, evidenceRefs: [] };
    const loaded = loadCognitionAssets({ assets: [{ ...asset, value: '后续用途', version: '3', activeVersion: '3' }], candidates: [candidate],
      assetVersions: { assetId: asset.id, versions: [{ version: '2', reason: 'review_decision:synthetic-decision', snapshot: asset }] } }, { name: 'activity', candidateId: candidate.id });
    const saved = loaded.render();
    expect(saved).toContain(loaded.ui.cognitionContentFields(asset, { part: 'body' }));
    expect(saved).toContain(loaded.ui.cognitionContentFields(asset, { part: 'boundary', omitUseHint: true }));
    expect(loaded.render()).toContain('已保存 v2');
    expect(loaded.render()).not.toContain('后续用途');
    const source = { kind: 'conversation', id: 'synthetic-source', degraded: true, excerpt: '不可展示原文' };
    expect(loaded.ui.cognitionSources([source])).not.toContain('不可展示原文');
  });

});

it('keeps both drawer controllers and scrims on the width-or-height breakpoint', () => {
  const root = path.resolve(__dirname, '../../src/renderer/modules');
  for (const file of ['cognition-assets/review-views.js']) {
    expect(fs.readFileSync(path.join(root, file), 'utf8')).toContain("(max-width: 1100px), (max-height: 500px)");
  }
  for (const file of ['cognition-assets/library.css', 'cognition-activity.css']) {
    const css = fs.readFileSync(path.join(root, file), 'utf8').replace(/\s+/g, '');
    const constrained = css.split('@media(max-width:1100px),(max-height:500px){')[1]?.split('@media')[0] || '';
    expect(constrained).toContain('scrim{display:block;');
    expect(constrained).toContain('width:min(480px,94vw)');
  }
});
