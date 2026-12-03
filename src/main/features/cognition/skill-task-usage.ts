import { listRecallUsage, type RecallUsageRecord } from '../recall/usage-service';

export interface SkillTaskUsageSummary {
  tasks: number;
  succeededTasks: number;
  lastUsedAt?: string;
  lastVersion?: string;
}

const SKILL_ASSET_PREFIX = 'skill-';

export function summarizeSkillTaskUsage(rows: RecallUsageRecord[]): Record<string, SkillTaskUsageSummary> {
  const groups = new Map<string, {
    tasks: Set<string>;
    succeeded: Set<string>;
    lastAt: string;
    lastVersion?: string;
  }>();
  for (const row of rows) {
    const assetId = String(row.assetId || '');
    if (!assetId.startsWith(SKILL_ASSET_PREFIX)) continue;
    const skillId = assetId.slice(SKILL_ASSET_PREFIX.length);
    if (!skillId) continue;
    const taskId = String(row.taskRunId || row.messageId || row.id || '');
    if (!taskId) continue;
    let group = groups.get(skillId);
    if (!group) {
      group = { tasks: new Set(), succeeded: new Set(), lastAt: '' };
      groups.set(skillId, group);
    }
    group.tasks.add(taskId);
    if (row.outcome === 'succeeded') group.succeeded.add(taskId);
    const at = String(row.createdAt || '');
    if (at && at >= group.lastAt) {
      group.lastAt = at;
      group.lastVersion = row.assetVersion ? String(row.assetVersion) : undefined;
    }
  }
  const out: Record<string, SkillTaskUsageSummary> = {};
  for (const [skillId, group] of groups) {
    out[skillId] = {
      tasks: group.tasks.size,
      succeededTasks: group.succeeded.size,
      ...(group.lastAt ? { lastUsedAt: group.lastAt } : {}),
      ...(group.lastVersion ? { lastVersion: group.lastVersion } : {}),
    };
  }
  return out;
}

export async function readSkillTaskUsage(userId: string): Promise<Record<string, SkillTaskUsageSummary>> {
  const rows = await listRecallUsage(userId).catch(() => []);
  return summarizeSkillTaskUsage(rows);
}
