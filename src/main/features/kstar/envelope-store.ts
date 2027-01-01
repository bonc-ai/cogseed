/**
 * Storage and query facade for `BotTaskKstarEnvelopeRecord`.
 *
 * Persists one validated JSON ledger per BOT task under
 * `<uid>/cloud/kstar/envelopes/<id>.json` with per-file edit locks.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { createLogger } from '../../logger';
import { nowIso, safeId, writeJson } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { kstarEnvelopePath, kstarRecordPath } from './paths';
import { KSTAR_SCHEMA_VERSION } from './types';
import type {
  BotKstarEnvelopePhase,
  BotKstarKnowledgeLedger,
  BotKstarEvidenceLedger,
  BotTaskKstarEnvelopeRecord,
  ListBotKstarEnvelopesFilter,
  OpenBotKstarEnvelopeInput,
} from './envelope-types';

const log = createLogger('kstar.envelope-store');

const COLLECTION = 'envelopes';
const ENGINE_TRACKS = new Set(['group-chat', 'cogseed-native', 'local-cli']);
const TRIGGER_KINDS = new Set(['interactive', 'routine', 'delegated']);
const LEARNING_POLICIES = new Set(['allowed', 'denied']);
const PHASES = new Set<BotKstarEnvelopePhase>(['open', 'executing', 'closed', 'abandoned']);
const MAX_TITLE = 240;
const MAX_GOAL = 4_000;
const MAX_TOOL_CALLS = 200;
const MAX_ARRAY_REFS = 200;

function clipText(value: unknown, max: number, fallback = ''): string {
  const clean = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!clean) return fallback;
  return clean.length > max ? clean.slice(0, max) : clean;
}

function uniqueBoundedStrings(values: readonly unknown[] | undefined, max = MAX_ARRAY_REFS): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const item = raw.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

export function emptyBotKstarKnowledge(): BotKstarKnowledgeLedger {
  return {
    ontologyDocIds: [],
    l1RuleIds: [],
    l2ReadRefs: [],
    skillCatalogIds: [],
    invokedSkills: [],
    directWrites: [],
  };
}

export function emptyBotKstarEvidence(): BotKstarEvidenceLedger {
  return {
    toolCalls: [],
    producedFiles: [],
    writeReceipts: [],
    milestoneResults: [],
    userCorrections: [],
  };
}

function assertOptionalSafeId(value: unknown, field: string): void {
  if (value !== undefined && (typeof value !== 'string' || !safeId(value))) {
    throw new Error(`malformed kstar envelope ${field}`);
  }
}

export function validateBotKstarEnvelope(
  userId: string,
  envelopeId: string,
  value: unknown,
): BotTaskKstarEnvelopeRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('malformed kstar envelope');
  }
  const raw = value as Record<string, unknown>;
  if (raw.schemaVersion !== KSTAR_SCHEMA_VERSION) throw new Error('malformed kstar envelope schemaVersion');
  if (raw.ownerId !== userId) throw new Error('kstar envelope owner mismatch');
  if (raw.id !== envelopeId || !safeId(envelopeId)) throw new Error('kstar envelope id mismatch');
  assertOptionalSafeId(raw.botId, 'botId');
  assertOptionalSafeId(raw.spaceId, 'spaceId');
  assertOptionalSafeId(raw.conversationId, 'conversationId');
  assertOptionalSafeId(raw.cogseedTaskId, 'cogseedTaskId');
  assertOptionalSafeId(raw.rootRunId, 'rootRunId');
  if (raw.turnIds !== undefined) {
    if (!Array.isArray(raw.turnIds) || !raw.turnIds.every((id) => typeof id === 'string' && safeId(id))) {
      throw new Error('malformed kstar envelope turnIds');
    }
  }
  assertOptionalSafeId(raw.parentEnvelopeId, 'parentEnvelopeId');
  assertOptionalSafeId(raw.sourceMessageId, 'sourceMessageId');
  assertOptionalSafeId(raw.replyMessageId, 'replyMessageId');
  assertOptionalSafeId(raw.legacyTaskId, 'legacyTaskId');
  assertOptionalSafeId(raw.legacyRequirementId, 'legacyRequirementId');
  assertOptionalSafeId(raw.legacyEpisodeId, 'legacyEpisodeId');
  if (!ENGINE_TRACKS.has(String(raw.engineTrack))) throw new Error('malformed kstar envelope engineTrack');
  if (!TRIGGER_KINDS.has(String(raw.triggerKind))) throw new Error('malformed kstar envelope triggerKind');
  if (!LEARNING_POLICIES.has(String(raw.learningPolicy))) throw new Error('malformed kstar envelope learningPolicy');
  if (!PHASES.has(raw.phase as BotKstarEnvelopePhase)) throw new Error('malformed kstar envelope phase');
  if (typeof raw.title !== 'string' || !raw.title.trim() || raw.title.length > MAX_TITLE) {
    throw new Error('malformed kstar envelope title');
  }
  if (typeof raw.goalText !== 'string' || raw.goalText.length > MAX_GOAL) {
    throw new Error('malformed kstar envelope goalText');
  }
  if (!raw.knowledge || typeof raw.knowledge !== 'object' || Array.isArray(raw.knowledge)) {
    throw new Error('malformed kstar envelope knowledge');
  }
  if (!raw.evidence || typeof raw.evidence !== 'object' || Array.isArray(raw.evidence)) {
    throw new Error('malformed kstar envelope evidence');
  }
  if (typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string') {
    throw new Error('malformed kstar envelope timestamps');
  }
  return raw as unknown as BotTaskKstarEnvelopeRecord;
}

async function readRawEnvelope(filePath: string): Promise<unknown | null> {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    return JSON.parse(text) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw new Error('malformed kstar envelope JSON');
    throw error;
  }
}

export async function readBotKstarEnvelope(
  userId: string,
  envelopeId: string,
): Promise<BotTaskKstarEnvelopeRecord | null> {
  const filePath = kstarEnvelopePath(userId, envelopeId);
  const raw = await readRawEnvelope(filePath);
  return raw === null ? null : validateBotKstarEnvelope(userId, envelopeId, raw);
}

/**
 * Writes a migrated historical envelope ONLY if absent, preserving original
 * `createdAt` / `updatedAt` / `closedAt` timestamps so historical episodes do
 * not jump ahead of newer BOT-native tasks in UI lists.
 */
export async function writeMigratedBotKstarEnvelopeIfAbsent(
  userId: string,
  record: BotTaskKstarEnvelopeRecord,
  isCurrent?: () => boolean,
): Promise<'created' | 'exists'> {
  const filePath = kstarEnvelopePath(userId, record.id);
  return fileEditLock(filePath).runExclusive(async () => {
    const existingRaw = await readRawEnvelope(filePath);
    if (existingRaw !== null) return 'exists';
    const validated = validateBotKstarEnvelope(userId, record.id, record);
    await writeJson(filePath, validated, isCurrent);
    return 'created';
  });
}

/**
 * Idempotently opens (or enriches) a BOT task KSTAR envelope anchored on `input.id`.
 * Frozen forecast (`R_hat`) is write-once: once frozen, later calls never overwrite it.
 */
export async function openOrGetBotKstarEnvelope(
  userId: string,
  input: OpenBotKstarEnvelopeInput,
): Promise<{ envelope: BotTaskKstarEnvelopeRecord; created: boolean }> {
  const filePath = kstarEnvelopePath(userId, input.id);
  return fileEditLock(filePath).runExclusive(async () => {
    const existingRaw = await readRawEnvelope(filePath);
    const now = nowIso();
    if (existingRaw !== null) {
      const existing = validateBotKstarEnvelope(userId, input.id, existingRaw);
      const mergedKnowledge: BotKstarKnowledgeLedger = {
        ontologyDocIds: uniqueBoundedStrings([...existing.knowledge.ontologyDocIds, ...(input.knowledge?.ontologyDocIds || [])]),
        l1RuleIds: uniqueBoundedStrings([...existing.knowledge.l1RuleIds, ...(input.knowledge?.l1RuleIds || [])]),
        l2ReadRefs: uniqueBoundedStrings([...existing.knowledge.l2ReadRefs, ...(input.knowledge?.l2ReadRefs || [])]),
        skillCatalogIds: uniqueBoundedStrings([...existing.knowledge.skillCatalogIds, ...(input.knowledge?.skillCatalogIds || [])]),
        invokedSkills: existing.knowledge.invokedSkills,
        directWrites: existing.knowledge.directWrites,
      };
      const mergedTurnIds = uniqueBoundedStrings(
        [...(existing.turnIds || []), ...(input.turnIds || []), ...(input.turnId ? [input.turnId] : [])].filter(safeId),
        32,
      );
      const next: BotTaskKstarEnvelopeRecord = {
        ...existing,
        ...(existing.botId ? {} : input.botId ? { botId: input.botId } : {}),
        ...(existing.spaceId ? {} : input.spaceId ? { spaceId: input.spaceId } : {}),
        ...(existing.conversationId ? {} : input.conversationId ? { conversationId: input.conversationId } : {}),
        ...(existing.cogseedTaskId ? {} : input.cogseedTaskId ? { cogseedTaskId: input.cogseedTaskId } : {}),
        ...(existing.rootRunId ? {} : input.rootRunId ? { rootRunId: input.rootRunId } : {}),
        ...(mergedTurnIds.length ? { turnIds: mergedTurnIds } : {}),
        ...(existing.parentEnvelopeId ? {} : input.parentEnvelopeId ? { parentEnvelopeId: input.parentEnvelopeId } : {}),
        ...(existing.sourceMessageId ? {} : input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
        ...(existing.legacyTaskId ? {} : input.legacyTaskId ? { legacyTaskId: input.legacyTaskId } : {}),
        ...(existing.legacyRequirementId ? {} : input.legacyRequirementId ? { legacyRequirementId: input.legacyRequirementId } : {}),
        // Preserve already-frozen forecast; only attach when previously absent.
        ...(existing.forecast ? {} : input.forecast ? { forecast: input.forecast } : {}),
        knowledge: mergedKnowledge,
        updatedAt: now,
      };
      const validated = validateBotKstarEnvelope(userId, input.id, next);
      await writeJson(filePath, validated);
      return { envelope: validated, created: false };
    }

    const title = clipText(input.title, MAX_TITLE, '未命名任务');
    const goalText = clipText(input.goalText, MAX_GOAL, title);
    const initialTurnIds = uniqueBoundedStrings(
      [...(input.turnIds || []), ...(input.turnId ? [input.turnId] : [])].filter(safeId),
      32,
    );
    const created: BotTaskKstarEnvelopeRecord = {
      schemaVersion: KSTAR_SCHEMA_VERSION,
      ownerId: userId,
      id: input.id,
      ...(input.botId && safeId(input.botId) ? { botId: input.botId } : {}),
      ...(input.spaceId && safeId(input.spaceId) ? { spaceId: input.spaceId } : {}),
      ...(input.conversationId && safeId(input.conversationId) ? { conversationId: input.conversationId } : {}),
      ...(input.cogseedTaskId && safeId(input.cogseedTaskId) ? { cogseedTaskId: input.cogseedTaskId } : {}),
      ...(input.rootRunId && safeId(input.rootRunId) ? { rootRunId: input.rootRunId } : {}),
      ...(initialTurnIds.length ? { turnIds: initialTurnIds } : {}),
      ...(input.parentEnvelopeId && safeId(input.parentEnvelopeId) ? { parentEnvelopeId: input.parentEnvelopeId } : {}),
      engineTrack: input.engineTrack,
      triggerKind: input.triggerKind,
      learningPolicy: input.learningPolicy ?? 'allowed',
      ...(input.learningDeniedReason ? { learningDeniedReason: clipText(input.learningDeniedReason, 160) } : {}),
      phase: 'open',
      ...(input.openSource ? { openSource: input.openSource } : {}),
      title,
      goalText,
      ...(input.sourceMessageId && safeId(input.sourceMessageId) ? { sourceMessageId: input.sourceMessageId } : {}),
      knowledge: {
        ...emptyBotKstarKnowledge(),
        ontologyDocIds: uniqueBoundedStrings(input.knowledge?.ontologyDocIds),
        l1RuleIds: uniqueBoundedStrings(input.knowledge?.l1RuleIds),
        l2ReadRefs: uniqueBoundedStrings(input.knowledge?.l2ReadRefs),
        skillCatalogIds: uniqueBoundedStrings(input.knowledge?.skillCatalogIds),
        invokedSkills: [...(input.knowledge?.invokedSkills || [])],
        directWrites: [...(input.knowledge?.directWrites || [])],
      },
      ...(input.forecast ? { forecast: input.forecast } : {}),
      evidence: emptyBotKstarEvidence(),
      ...(input.legacyTaskId && safeId(input.legacyTaskId) ? { legacyTaskId: input.legacyTaskId } : {}),
      ...(input.legacyRequirementId && safeId(input.legacyRequirementId) ? { legacyRequirementId: input.legacyRequirementId } : {}),
      createdAt: now,
      updatedAt: now,
    };
    const validated = validateBotKstarEnvelope(userId, input.id, created);
    await writeJson(filePath, validated);
    return { envelope: validated, created: true };
  });
}

export async function updateBotKstarEnvelope(
  userId: string,
  envelopeId: string,
  mutate: (current: BotTaskKstarEnvelopeRecord) => BotTaskKstarEnvelopeRecord | Promise<BotTaskKstarEnvelopeRecord>,
): Promise<BotTaskKstarEnvelopeRecord | null> {
  const filePath = kstarEnvelopePath(userId, envelopeId);
  return fileEditLock(filePath).runExclusive(async () => {
    const existingRaw = await readRawEnvelope(filePath);
    if (existingRaw === null) return null;
    const current = validateBotKstarEnvelope(userId, envelopeId, existingRaw);
    const mutated = await mutate(current);
    // Keep toolCalls & array receipts bounded for disk hygiene.
    const nextTurnIds = uniqueBoundedStrings(
      [...(current.turnIds || []), ...(mutated.turnIds || [])].filter(safeId),
      32,
    );
    const next: BotTaskKstarEnvelopeRecord = {
      ...mutated,
      id: current.id,
      ownerId: current.ownerId,
      schemaVersion: KSTAR_SCHEMA_VERSION,
      ...(nextTurnIds.length ? { turnIds: nextTurnIds } : {}),
      // Enforce write-once forecast invariant for model_forecast while allowing
      // a real model_forecast to upgrade an earlier host_auto placeholder.
      forecast: current.forecast
        ? (current.forecast.source === 'host_auto' && mutated.forecast?.source === 'model_forecast'
          ? mutated.forecast
          : current.forecast)
        : mutated.forecast,
      knowledge: {
        ...mutated.knowledge,
        ontologyDocIds: uniqueBoundedStrings(mutated.knowledge.ontologyDocIds),
        l1RuleIds: uniqueBoundedStrings(mutated.knowledge.l1RuleIds),
        l2ReadRefs: uniqueBoundedStrings(mutated.knowledge.l2ReadRefs),
        skillCatalogIds: uniqueBoundedStrings(mutated.knowledge.skillCatalogIds),
      },
      evidence: {
        ...mutated.evidence,
        toolCalls: mutated.evidence.toolCalls.slice(-MAX_TOOL_CALLS),
        producedFiles: uniqueBoundedStrings(mutated.evidence.producedFiles),
        writeReceipts: uniqueBoundedStrings(mutated.evidence.writeReceipts),
        userCorrections: uniqueBoundedStrings(mutated.evidence.userCorrections, 32),
      },
      updatedAt: nowIso(),
    };
    const validated = validateBotKstarEnvelope(userId, envelopeId, next);
    await writeJson(filePath, validated);
    return validated;
  });
}

export async function listBotKstarEnvelopes(
  userId: string,
  filter: ListBotKstarEnvelopesFilter = {},
): Promise<BotTaskKstarEnvelopeRecord[]> {
  const dir = path.dirname(kstarRecordPath(userId, COLLECTION, 'placeholder'));
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const records: BotTaskKstarEnvelopeRecord[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    if (!safeId(id)) continue;
    try {
      const record = await readBotKstarEnvelope(userId, id);
      if (!record) continue;
      if (filter.botId && record.botId !== filter.botId) continue;
      if (filter.spaceId && record.spaceId !== filter.spaceId) continue;
      if (filter.conversationId && record.conversationId !== filter.conversationId) continue;
      if (filter.triggerKind && record.triggerKind !== filter.triggerKind) continue;
      if (filter.phase && record.phase !== filter.phase) continue;
      records.push(record);
    } catch (error) {
      log.warn('skipping degraded kstar envelope', {
        userId,
        envelopeId: id,
        error: (error as Error).message,
      });
    }
  }
  const tsOf = (iso: string | undefined): number => {
    const ms = Date.parse(iso || '');
    return Number.isFinite(ms) ? ms : 0;
  };
  records.sort((a, b) => tsOf(b.updatedAt) - tsOf(a.updatedAt) || b.id.localeCompare(a.id));
  return filter.limit && filter.limit > 0 ? records.slice(0, filter.limit) : records;
}

export async function findBotKstarEnvelopeByTaskOrRun(
  userId: string,
  lookup: { envelopeId?: string; cogseedTaskId?: string; rootRunId?: string; replyMessageId?: string },
): Promise<BotTaskKstarEnvelopeRecord | null> {
  for (const directId of [lookup.envelopeId, lookup.cogseedTaskId, lookup.rootRunId]) {
    if (directId && safeId(directId)) {
      const hit = await readBotKstarEnvelope(userId, directId);
      if (hit) return hit;
    }
  }
  if (!lookup.cogseedTaskId && !lookup.rootRunId && !lookup.replyMessageId) return null;
  const all = await listBotKstarEnvelopes(userId);
  if (lookup.cogseedTaskId) {
    const exactTask = all.find((item) => item.cogseedTaskId === lookup.cogseedTaskId);
    if (exactTask) return exactTask;
  }
  if (lookup.rootRunId) {
    const rootByRun = all.find((item) => item.rootRunId === lookup.rootRunId && item.triggerKind !== 'delegated')
      ?? all.find((item) => item.rootRunId === lookup.rootRunId);
    if (rootByRun) return rootByRun;
  }
  if (lookup.replyMessageId) {
    const byReply = all.find((item) => item.replyMessageId === lookup.replyMessageId);
    if (byReply) return byReply;
  }
  if (lookup.cogseedTaskId) {
    return all.find((item) => item.parentEnvelopeId === lookup.cogseedTaskId && item.triggerKind !== 'delegated')
      ?? all.find((item) => item.parentEnvelopeId === lookup.cogseedTaskId)
      ?? null;
  }
  return null;
}
