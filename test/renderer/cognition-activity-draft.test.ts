import { describe, expect, it } from 'vitest';
import { loadCognitionAssets } from './helpers/cognition-renderer';

const draftCandidate = (extra: Record<string, unknown> = {}) => ({
  id: 'cand-draft',
  summary: '新增规则：夜间巡检报告写明运行轮次',
  judgment: '夜间巡检报告必须写明运行轮次和数据来源。',
  value: '可用于后续夜间巡检报告。',
  suggestedType: 'rule',
  suggestedScope: 'report',
  suggestedAction: 'create',
  status: 'pending_review',
  origin: 'kstar',
  learningSignal: { source: 'review', outcome: 'worse_than_expected' },
  learningProvenance: { episodeId: 'kse-a', projectionId: 'proj-a', attribution: 'rule_gap' },
  sourceRefs: [{ kind: 'execution_evaluation', subtype: 'execution', id: 'kse-a' }],
  ontologyFormation: { previewChanges: [{ after: { requirement: '夜间巡检报告必须写明运行轮次和数据来源。' } }] },
  createdAt: '2026-11-17T01:00:00.000Z',
  updatedAt: '2026-11-17T01:00:00.000Z',
  capabilities: {
    countsAsPending: true, canEdit: true, canPromote: true, canReject: true,
    kstarDraftApproval: true, eligibility: 'eligible', displayState: 'needs_review',
    needsUserAction: true, isTerminal: false,
  },
  ...extra,
});

describe('审批页草案候选', () => {
  it('shows a draft candidate as a concrete change with the review hint', () => {
    const loaded = loadCognitionAssets(
      { candidates: [draftCandidate()] },
      { name: 'activity', candidateId: 'cand-draft' },
    );
    const html = loaded.render();
    expect(html).toContain('新增规则：夜间巡检报告写明运行轮次');
    expect(html).toContain('批准此改动会同时确认对应的任务复盘。');
    expect(html).toContain('任务复盘');
  });

  it('keeps historical KSTAR candidates hidden without the draft capability', () => {
    const historical = draftCandidate({
      id: 'cand-old',
      summary: '历史复盘候选',
      capabilities: { ...draftCandidate().capabilities, kstarDraftApproval: undefined },
    });
    const loaded = loadCognitionAssets({ candidates: [historical] }, { name: 'activity' });
    const html = loaded.render();
    expect(html).not.toContain('历史复盘候选');
    expect(html).toContain('当前没有需要关注的建议');
  });
});
