import { describe, expect, it } from 'vitest';
import type { KstarEpisodeRecord } from '../../../../src/main/features/kstar/types';
import { buildDeterministicReviewEvidence, inferKstarReview } from '../../../../src/main/features/kstar/review-inference';
import { aggregateTaskSkillUsage } from '../../../../src/main/features/kstar/skill-usage';

function episode(overrides: Partial<KstarEpisodeRecord> = {}): KstarEpisodeRecord {
  return {
    schemaVersion: 1,
    ownerId: 'user-a',
    id: 'kse-ppt-a',
    sessionId: 'gconv-cid-a',
    taskRunId: 'run-a',
    k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] },
    s: {},
    t: { userGoal: '我这边看到的实际效果是纯文字，没有任何背景。', constraints: [] },
    a: { toolCalls: [{ name: 'office_render', status: 'ok' }], agentActions: [] },
    r: {
      status: 'completed',
      finalText: '已交付 PDF 与 PNG。',
      producedFiles: ['deck.pdf'],
      verification: { source: 'host_close', status: 'unknown', evidence: ['check: zip OK'] },
    },
    evidenceRefs: [{ kind: 'execution', id: 'run-a' }],
    createdAt: '2026-11-12T11:26:00.000Z',
    updatedAt: '2026-11-12T11:28:00.000Z',
    ...overrides,
  };
}

describe('KSTAR review requirement evidence', () => {
  it('uses the requirement goal instead of the raw complaint as expected result', () => {
    const evidence = buildDeterministicReviewEvidence(episode(), {
      goalText: '修复 PPT 在用户端显示为纯文字、无背景的问题',
      completionEvidence: {
        finalStatus: 'completed',
        acceptanceEvidence: ['check: zip 完整性 OK', 'artifact: deck.pdf'],
      },
    });
    expect(evidence.expectedResult).toContain('修复 PPT');
    expect(evidence.actualResult).toContain('Completion evidence');
    expect(evidence.actualResult).toContain('zip 完整性 OK');
  });

  it('marks completed with artifact/check evidence as met without a model', async () => {
    const result = await inferKstarReview('user-a', episode(), {
      requirement: {
        goalText: '修复 PPT 在用户端显示为纯文字、无背景的问题',
        completionEvidence: {
          finalStatus: 'completed',
          acceptanceEvidence: ['check: zip 完整性 OK', 'artifact: deck.pdf'],
        },
      },
    });
    expect(result.review.outcome).toBe('met_expected');
    expect(result.inferenceMethod).toBe('deterministic');
  });
});

describe('task skill usage aggregation', () => {
  it('uses only skill_invoked signals and keeps versions', () => {
    const usage = aggregateTaskSkillUsage([
      {
        type: 'skill_invoked', turn_id: 't1', ts: '2026-11-12T11:00:00.000Z',
        delta: { system: 'A.custom', skill_id: 'ppt-visual-design', skill_version: '3' },
      },
      {
        type: 'skill_invoked', turn_id: 't2', ts: '2026-11-12T11:01:00.000Z',
        delta: { system: 'A.custom', skill_id: 'ppt-visual-design', skill_version: '3' },
      },
      {
        type: 'skill_advertised', turn_id: 't1', ts: '2026-11-12T11:00:00.000Z',
        delta: { system: 'A.custom', skill_ids: ['unused-skill'] },
      },
    ] as never, { 'unused-skill': '1' });
    expect(Object.keys(usage || {})).toEqual(['ppt-visual-design']);
    expect(usage?.['ppt-visual-design']).toMatchObject({ version: '3', invokedTurns: 2, source: 'signal' });
  });
});
