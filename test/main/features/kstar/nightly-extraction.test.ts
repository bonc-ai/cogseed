import { describe, expect, it } from 'vitest';
import {
  conversationItem,
  inspectionItems,
  mapExtractionResult,
} from '../../../../src/main/features/kstar/nightly-extraction';

const at = '2026-11-13T02:05:00.000Z';
const receiptItem = (overrides: Record<string, unknown> = {}) => ({
  captureId: 'capture-a', conversationId: 'conv-a', title: '会议讨论', status: 'completed',
  candidateIds: [], ...overrides,
}) as never;

describe('KSTAR nightly extraction receipts', () => {
  it('maps conversation outcomes without claiming a pending capture finished', () => {
    expect(conversationItem(receiptItem({ candidateIds: ['c1'] }), at)).toMatchObject({
      stage: 'conversation', title: '会议讨论', outcome: 'awaiting_confirmation', candidateIds: ['c1'],
    });
    expect(conversationItem(receiptItem(), at).outcome).toBe('no_change');
    expect(conversationItem(receiptItem({ status: 'skipped' }), at).outcome).toBe('skipped');
    expect(conversationItem(receiptItem({ status: 'pending' }), at).outcome).toBe('deferred');
    expect(conversationItem(receiptItem({
      status: 'partial', candidateIds: ['c1'], errorCode: 'candidate_support_unavailable',
      failures: [{ candidateIndex: 0, stage: 'grounding', reason: 'assessment_invalid' }],
    }), at)).toMatchObject({
      outcome: 'failed', reasons: ['candidate_support_unavailable', 'assessment_invalid'], candidateIds: ['c1'],
    });
  });

  it('only surfaces inspection findings still present in the inbox', () => {
    const items = inspectionItems(['duplicate:a+b', 'conflict:c+d'], [
      { id: 'inspection:duplicate:a+b', kind: 'inspection_finding', title: '重复规则', findingCategory: 'duplicate', assetIds: ['a', 'b'] },
      { id: 'inspection:conflict:x+y', kind: 'inspection_finding', title: '其他冲突', findingCategory: 'conflict', assetIds: ['x', 'y'] },
    ], at);
    expect(items).toEqual([expect.objectContaining({
      stage: 'inspection', title: '重复规则', findingKey: 'duplicate:a+b', findingCategory: 'duplicate', assetIds: ['a', 'b'],
    })]);
  });


  it('aggregates counts and keeps receipt ids for the run review', () => {
    const result = mapExtractionResult({
      pipelineVersion: 3, reviewDay: '2026-11-12', ranForWindow: at, finishedAt: at,
      scanned: 1, queued: 1, deferred: 0, retried: 0, skipped: 0, failed: 0,
      pendingBefore: 4,
      discovery: { ranges: 2, queued: 1, skipped: 1, deferred: 0, failed: 0 },
      inspection: { scanned: 6, findings: 1 },
      reconcile: { superseded: 1, related: 0, pendingAfter: 3 },
      receipt: {
        runId: 'run-a', captureIds: ['capture-a'], candidateIds: ['c1'], findingKeys: ['duplicate:a+b'],
        items: [receiptItem({ candidateIds: ['c1'] })],
      },
    } as never, [
      { id: 'inspection:duplicate:a+b', kind: 'inspection_finding', title: '重复规则', findingCategory: 'duplicate', assetIds: ['a', 'b'] },
    ]);
    expect(result.counts).toEqual({
      conversations: 1, candidates: 1, inspected: 6, findings: 1, pendingBefore: 4, pendingAfter: 3, superseded: 1,
    });
    expect(result.candidateIds).toEqual(['c1']);
    expect(result.findingKeys).toEqual(['duplicate:a+b']);
    expect(result.items.map(item => item.stage)).toEqual(['conversation', 'inspection']);
  });
});
