/**
 * Actual skill usage for a KSTAR task. The only source is `skill_invoked`
 * (read_file of a SKILL.md); forecast pins are not usage and are never turned
 * into use here. Old episodes without task_run_id fall back to a bounded
 * conversation/time window.
 */
import { querySignals, type Signal } from '../expert_signals';
import { SKILL_SYSTEMS, type SkillSystem } from '../expert_signals/types';
import type { KstarEpisodeRecord, KstarSkillUsage, KstarSkillUsageEntry } from './types';

export function aggregateTaskSkillUsage(
  signals: readonly Signal[],
  pins: Record<string, string> = {},
): KstarSkillUsage | undefined {
  const rows = new Map<string, { entry: KstarSkillUsageEntry; versions: Set<string>; turns: Set<string> }>();
  for (const signal of signals) {
    if (signal.type !== 'skill_invoked') continue;
    const delta = signal.delta as Record<string, unknown> | undefined;
    const skillId = String(delta?.skill_id || '');
    if (!skillId) continue;
    const system = SKILL_SYSTEMS.includes(String(delta?.system) as SkillSystem)
      ? String(delta?.system) as KstarSkillUsageEntry['system'] : 'A.custom';
    const version = String(delta?.skill_version || pins[skillId] || 'unversioned');
    const existing = rows.get(skillId);
    if (existing) {
      existing.versions.add(version);
      existing.turns.add(signal.turn_id);
      if (signal.ts > existing.entry.lastInvokedAt) existing.entry.lastInvokedAt = signal.ts;
      continue;
    }
    rows.set(skillId, {
      entry: {
        skillId,
        version,
        system,
        invokedTurns: 1,
        lastInvokedAt: signal.ts,
        source: delta?.skill_version ? 'signal' : 'pin_fallback',
      },
      versions: new Set([version]),
      turns: new Set([signal.turn_id]),
    });
  }
  if (!rows.size) return undefined;
  const out: KstarSkillUsage = {};
  for (const [skillId, row] of rows) {
    const versions = [...row.versions].sort();
    out[skillId] = {
      ...row.entry,
      version: versions.join(','),
      invokedTurns: row.turns.size,
    };
  }
  return out;
}

export async function collectTaskSkillUsage(
  userId: string,
  episode: KstarEpisodeRecord,
  pins: Record<string, string> = {},
): Promise<KstarSkillUsage | undefined> {
  const runIds = [...new Set([
    episode.taskRunId,
    ...(episode.reuseTurnIds || []),
    episode.taskId,
    episode.logicalRunId,
  ].filter((id): id is string => Boolean(id)))];
  const signals: Signal[] = [];
  if (runIds.length) {
    for (const taskRunId of runIds) {
      try {
        signals.push(...await querySignals({ uid: userId, task_run_id: taskRunId, types: ['skill_invoked'], limit: 500 }));
      } catch {
        // A missing signal file is not evidence of no use; the review remains usable.
      }
    }
  } else {
    const conversationId = episode.sessionId.startsWith('gconv-') ? episode.sessionId.slice('gconv-'.length) : undefined;
    const since = new Date(Date.parse(episode.createdAt) - 24 * 60 * 60_000).toISOString();
    const until = new Date(Date.parse(episode.updatedAt) + 1_000).toISOString();
    try {
      signals.push(...await querySignals({
        uid: userId,
        ...(conversationId ? { cid: conversationId } : {}),
        types: ['skill_invoked'],
        since,
        until,
        limit: 2_000,
      }));
    } catch {
      return undefined;
    }
  }
  return aggregateTaskSkillUsage(signals, pins);
}
