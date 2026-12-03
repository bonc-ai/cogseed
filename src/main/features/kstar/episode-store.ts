import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { createLogger } from '../../logger';
import { safeId, writeJson } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { kstarEpisodePath, kstarRecordPath } from './paths';
import { isCanonicalKstarReuseTurnIds } from './reuse-turn-ids';
import {
  KSTAR_SCHEMA_VERSION,
  type KstarEpisodeRecord,
  type KstarJsonRecord,
} from './types';

const log = createLogger('kstar.episode-store');

function assertPlainObject(value: unknown, context: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`malformed ${context}: expected object`);
  }
}

function validateBaseRecord(
  userId: string,
  recordId: string,
  value: unknown,
  context: string,
): KstarJsonRecord {
  assertPlainObject(value, context);
  if (!Number.isInteger(value.schemaVersion)) {
    throw new Error(`malformed ${context}: schemaVersion is required`);
  }
  if ((value.schemaVersion as number) > KSTAR_SCHEMA_VERSION) {
    throw new Error(`future schema ${context}: ${value.schemaVersion}`);
  }
  if (value.schemaVersion !== KSTAR_SCHEMA_VERSION) {
    throw new Error(`malformed ${context}: unsupported schemaVersion ${value.schemaVersion}`);
  }
  if (value.ownerId !== userId) throw new Error(`kstar owner mismatch: expected ${userId}`);
  if (value.id !== recordId) throw new Error(`kstar id mismatch: expected ${recordId}`);
  if (!safeId(value.id)) throw new Error('invalid kstar record id');
  return value as KstarJsonRecord;
}

function validateEpisode(userId: string, episodeId: string, value: unknown): KstarEpisodeRecord {
  const record = validateBaseRecord(userId, episodeId, value, 'kstar episode');
  assertPlainObject(record.k, 'kstar episode K');
  assertPlainObject(record.s, 'kstar episode S');
  assertPlainObject(record.t, 'kstar episode T');
  assertPlainObject(record.a, 'kstar episode A');
  assertPlainObject(record.r, 'kstar episode R');
  if (
    typeof record.sessionId !== 'string' || !record.sessionId ||
    (record.reuseTurnIds !== undefined && !isCanonicalKstarReuseTurnIds(record.reuseTurnIds)) ||
    (record.reuseTurnIdsTruncated !== undefined && record.reuseTurnIdsTruncated !== true) ||
    (record.taskId !== undefined && (typeof record.taskId !== 'string' || !safeId(record.taskId))) ||
    (record.requirementId !== undefined && (typeof record.requirementId !== 'string' || !safeId(record.requirementId))) ||
    // 新引用字段同样要过完整性闸：坏 id 让复盘/归因按悬空引用查空。
    (record.forecastId !== undefined && (typeof record.forecastId !== 'string' || !safeId(record.forecastId))) ||
    (record.runtimeSessionId !== undefined && (typeof record.runtimeSessionId !== 'string' || !safeId(record.runtimeSessionId))) ||
    typeof record.t.userGoal !== 'string' || !record.t.userGoal ||
    !Array.isArray(record.k.memoryRefs) ||
    !Array.isArray(record.k.contextRefs) ||
    !Array.isArray(record.k.abilityAssetRefs) ||
    // 版本组契约（2026-09-16）：可选的资产版本映射，值为非空字符串。
    (record.k.abilityAssetVersions !== undefined
      && (typeof record.k.abilityAssetVersions !== 'object'
        || Array.isArray(record.k.abilityAssetVersions)
        || Object.entries(record.k.abilityAssetVersions).some(([key, value]) => !safeId(key) || typeof value !== 'string' || !value))) ||
    !Array.isArray(record.t.constraints) ||
    !Array.isArray(record.a.toolCalls) ||
    !Array.isArray(record.a.agentActions) ||
    !Array.isArray(record.r.producedFiles) ||
    !Array.isArray(record.evidenceRefs) ||
    typeof record.createdAt !== 'string' ||
    typeof record.updatedAt !== 'string' ||
    !['completed', 'failed', 'cancelled', 'timed_out', 'waiting_input'].includes(String(record.r.status))
  ) {
    throw new Error('malformed kstar episode');
  }
  return record as KstarEpisodeRecord;
}

async function readJsonFile(filePath: string, context: string): Promise<unknown | null> {
  let text: string;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`malformed ${context}: invalid JSON`);
  }
}

export async function readKstarJsonRecord(
  userId: string,
  collection: string,
  recordId: string,
): Promise<KstarJsonRecord | null> {
  const raw = await readJsonFile(kstarRecordPath(userId, collection, recordId), `kstar ${collection} record`);
  return raw === null ? null : validateBaseRecord(userId, recordId, raw, `kstar ${collection} record`);
}

export async function writeKstarJsonRecord<T extends KstarJsonRecord>(
  userId: string,
  collection: string,
  record: T,
): Promise<T> {
  const validated = validateBaseRecord(userId, record.id, record, `kstar ${collection} record`) as T;
  const recordPath = kstarRecordPath(userId, collection, record.id);
  return fileEditLock(recordPath).runExclusive(async () => {
    const existing = await readJsonFile(recordPath, `kstar ${collection} record`);
    if (existing !== null) {
      const owned = validateBaseRecord(userId, record.id, existing, `kstar ${collection} record`) as T;
      if (JSON.stringify(owned) !== JSON.stringify(validated)) {
        throw new Error(`kstar ${collection} record conflict`);
      }
      return owned;
    }
    await writeJson(recordPath, validated);
    return validated;
  });
}

export async function replaceKstarJsonRecord<T extends KstarJsonRecord>(
  userId: string,
  collection: string,
  record: T,
): Promise<T> {
  const validated = validateBaseRecord(userId, record.id, record, `kstar ${collection} record`) as T;
  const recordPath = kstarRecordPath(userId, collection, record.id);
  return fileEditLock(recordPath).runExclusive(async () => {
    await writeJson(recordPath, validated);
    return validated;
  });
}

export async function listKstarJsonRecords(
  userId: string,
  collection: string,
): Promise<KstarJsonRecord[]> {
  const dir = path.dirname(kstarRecordPath(userId, collection, 'placeholder'));
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const records: KstarJsonRecord[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    if (!safeId(id)) continue;
    try {
      const record = await readKstarJsonRecord(userId, collection, id);
      if (record) records.push(record);
    } catch (error) {
      log.warn('skipping degraded kstar record', {
        collection,
        recordId: id,
        error: (error as Error).message,
      });
    }
  }
  return records;
}

export async function readKstarEpisode(userId: string, episodeId: string): Promise<KstarEpisodeRecord | null> {
  const raw = await readJsonFile(kstarEpisodePath(userId, episodeId), 'kstar episode');
  return raw === null ? null : validateEpisode(userId, episodeId, raw);
}

export async function writeKstarEpisode(
  userId: string,
  episode: KstarEpisodeRecord,
): Promise<KstarEpisodeRecord> {
  validateEpisode(userId, episode.id, episode);
  await writeKstarJsonRecord(userId, 'episodes', episode);
  return episode;
}

/** Native recovery prepares host association outside episode owners (host
 * source validation takes its own sorted source locks). Commit only that
 * association patch after an exact fresh compare under this actual episode
 * mutation lock. A changed body, including a newer fact or partial foreign
 * association, is held for a fresh retry; never replace a stale full snapshot.
 * No source locks or nested replaceKstarJsonRecord lock are taken here.
 */
export async function compareAndPatchKstarEpisodeAssociation(
  userId: string,
  expected: KstarEpisodeRecord,
  association: Pick<KstarEpisodeRecord, 'taskId' | 'requirementId' | 'projectionId' | 'forecastId' | 'evidenceRefs' | 's'>,
): Promise<KstarEpisodeRecord | null> {
  validateEpisode(userId, expected.id, expected);
  const file = kstarEpisodePath(userId, expected.id);
  return fileEditLock(file).runExclusive(async () => {
    const current = await readKstarEpisode(userId, expected.id);
    if (!current || JSON.stringify(current) !== JSON.stringify(expected)
      || current.taskId !== undefined || current.requirementId !== undefined || current.projectionId !== undefined) return null;
    const next = validateEpisode(userId, current.id, { ...current, ...association });
    if (!next.taskId || !next.requirementId || !next.projectionId) throw new Error('native episode association incomplete');
    await writeJson(file, next);
    return next;
  });
}

export async function listKstarEpisodes(userId: string): Promise<KstarEpisodeRecord[]> {
  const records = await listKstarJsonRecords(userId, 'episodes');
  const episodes: KstarEpisodeRecord[] = [];
  for (const record of records) {
    try {
      episodes.push(validateEpisode(userId, record.id, record));
    } catch (error) {
      log.warn('skipping degraded kstar episode', {
        episodeId: record.id,
        error: (error as Error).message,
      });
    }
  }
  return episodes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
