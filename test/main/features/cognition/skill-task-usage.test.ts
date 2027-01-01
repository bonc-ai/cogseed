import { describe, expect, it } from 'vitest';
import { summarizeSkillTaskUsage } from '../../../../src/main/features/cognition/skill-task-usage';
import type { RecallUsageRecord } from '../../../../src/main/features/cognition/usage-service';

function row(input: Partial<RecallUsageRecord> & { assetId: string; taskRunId: string; createdAt: string }): RecallUsageRecord {
  return {
    schemaVersion: 1,
    ownerId: 'usage-owner',
    id: `usage-${input.taskRunId}-${input.createdAt}`,
    outcome: 'injected',
    ...input,
  } as RecallUsageRecord;
}

describe('summarizeSkillTaskUsage', () => {
  it('按技能汇总任务数、成功数与最近一次使用', () => {
    const summary = summarizeSkillTaskUsage([
      row({ assetId: 'skill-alpha', taskRunId: 'task-1', createdAt: '2026-11-10T00:00:00Z', assetVersion: '3' }),
      row({ assetId: 'skill-alpha', taskRunId: 'task-1', createdAt: '2026-11-10T00:01:00Z', outcome: 'succeeded', assetVersion: '3' }),
      row({ assetId: 'skill-alpha', taskRunId: 'task-2', createdAt: '2026-11-12T00:00:00Z', outcome: 'succeeded', assetVersion: '4' }),
      row({ assetId: 'skill-beta', taskRunId: 'task-3', createdAt: '2026-11-11T00:00:00Z' }),
      row({ assetId: 'aa-asset', taskRunId: 'task-4', createdAt: '2026-11-13T00:00:00Z' }),
    ]);
    expect(summary.alpha).toEqual({
      tasks: 2,
      succeededTasks: 2,
      lastUsedAt: '2026-11-12T00:00:00Z',
      lastVersion: '4',
    });
    expect(summary.beta).toEqual({ tasks: 1, succeededTasks: 0, lastUsedAt: '2026-11-11T00:00:00Z' });
    expect(summary['aa-asset']).toBeUndefined();
  });

  it('同一任务的多条记录只算一次任务', () => {
    const summary = summarizeSkillTaskUsage([
      row({ assetId: 'skill-alpha', taskRunId: 'task-1', createdAt: '2026-11-10T00:00:00Z', outcome: 'dispatched' }),
      row({ assetId: 'skill-alpha', taskRunId: 'task-1', createdAt: '2026-11-10T00:01:00Z', outcome: 'succeeded' }),
    ]);
    expect(summary.alpha).toMatchObject({ tasks: 1, succeededTasks: 1 });
  });
});
