/**
 * One-shot idempotent cutover migration:
 *   1. Legacy `cloud/kstar/episodes/*.json` + `reviews/ksr-*.json` -> `BotTaskKstarEnvelopeRecord`
 *   2. Legacy pending/deferred `recall/candidates` (both unified `cognition-store.json` and
 *      `cloud/recall/records/candidates/*.json`) -> `CognitionProposal` (`cognition/scan/store.ts`)
 *   3. Published `evolutionMode === 'kstar'` skill versions -> tamper-evident grandfather receipt
 *      at `<uid>/local/skills/kstar-legacy-grandfathered.json` (never mutates `version-store` or `promotion.json`).
 *
 * Non-destructive: source files remain intact for rollback and legacy archive import.
 * Idempotent: tracked in memory and via `<uid>/local/migrations/kstar-envelope-cutover-v1.json`.
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { createLogger } from '../../logger';
import {
  userCloudRoot,
  userKstarEnvelopeCutoverMarkerFile,
  userKstarSkillGrandfatherFile,
  userLocalRoot,
} from '../../paths';
import { nowIso, safeId, writeJson } from '../../storage';
import { corruptRecordFor } from '../../util/corrupt-guard';
import { fileEditLock } from '../../util/locks';
import { logErrorRef, maskId } from '../../util/log-redact';
import { cognitionStorePath, loadCognitionStoreSync } from '../cognition_kernel/store';
import { evaluateCandidate } from '../cognition/gate';
import { ensureOntologyMdMigrated } from '../cognition/ontology-md/migrate';
import { createOntologyMd, listOntologiesMd, readOntologyMd } from '../cognition/ontology-md/store';
import { readCognitionScanProposal, writeCognitionScanProposal } from '../cognition/scan/store';
import type { CognitionEvidenceDetail, CognitionProposal } from '../cognition/scan/types';
import { normalizeAbilityAssetScopePolicy, type RecallAbilityAssetScopePolicy } from '../cognition/scope-policy';
import { readSkillVersionEnvelope, skillVersionsPath, type SkillVersionRecord } from '../skills/version-store';
import { kstarRoot } from './paths';
import { listBotKstarEnvelopes, writeMigratedBotKstarEnvelopeIfAbsent } from './envelope-store';
import type {
  BotKstarEnvelopeReview,
  BotKstarInvokedSkillReceipt,
  BotKstarTerminalStatus,
  BotKstarToolReceipt,
  BotKstarUserConfirmation,
  BotTaskKstarEnvelopeRecord,
} from './envelope-types';
import { KSTAR_SCHEMA_VERSION, type KstarEpisodeRecord, type KstarReviewRecord } from './types';

const log = createLogger('kstar.legacy-cutover-migrate');

const migratedUsersInProcess = new Set<string>();

export interface KstarLegacyGrandfatherOrigin {
  assistantId?: string;
  workspaceId?: string | null;
  projectId?: string;
  conversationId?: string;
  taskId?: string;
  requirementId?: string;
}

export interface KstarLegacyGrandfatherEntry {
  skillId: string;
  revisionId: string;
  version: string;
  manifestHash: string;
  treeOwnershipHash?: string;
  proposalId?: string;
  bindingHash: string;
  scopePolicy?: RecallAbilityAssetScopePolicy;
  sourceOrigin?: KstarLegacyGrandfatherOrigin;
  spaceId?: string;
  migratedEnvelopeIds?: string[];
  grandfatheredAt: string;
}

export interface KstarLegacyGrandfatherReceipt {
  schemaVersion: 1;
  ownerId: string;
  updatedAt: string;
  entries: Record<string, KstarLegacyGrandfatherEntry>;
}

export interface KstarLegacyCutoverMarker {
  version: 1;
  migratedAt: string;
  episodes: { scanned: number; migrated: number; skippedExisting: number; failed: string[] };
  candidates: { scanned: number; migrated: number; skippedExisting: number; skippedIneligible: number; failed: string[] };
  skills: { scanned: number; grandfathered: number; failed: string[] };
}

export function resetKstarLegacyCutoverMigrationCache(userId?: string): void {
  if (userId) migratedUsersInProcess.delete(userId);
  else migratedUsersInProcess.clear();
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function clipText(value: unknown, max: number, fallback = ''): string {
  const clean = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!clean) return fallback;
  return clean.length > max ? clean.slice(0, max) : clean;
}

function uniqueStrings(values: readonly (string | undefined | null)[], max = 200): string[] {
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

export function migratedEnvelopeIdForEpisode(episodeId: string): string {
  const candidate = `legacy-${episodeId}`;
  if (safeId(candidate) && candidate.length <= 120) return candidate;
  return `legacy-${sha256(episodeId).slice(0, 24)}`;
}

export function computeKstarGrandfatherBindingHash(
  userId: string,
  skillId: string,
  record: Pick<SkillVersionRecord, 'revisionId' | 'version' | 'manifestHash' | 'treeOwnershipHash' | 'source'>,
): string {
  return sha256(canonicalJson({
    ownerId: userId,
    skillId,
    revisionId: record.revisionId,
    version: record.version,
    manifestHash: record.manifestHash,
    treeOwnershipHash: record.treeOwnershipHash ?? null,
    proposalId: record.source.proposalId ?? null,
    source: record.source,
  }));
}

export function readKstarGrandfatherReceiptSync(userId: string): KstarLegacyGrandfatherReceipt | null {
  try {
    const file = userKstarSkillGrandfatherFile(userId);
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<KstarLegacyGrandfatherReceipt>;
    if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1 || raw.ownerId !== userId || !raw.entries || typeof raw.entries !== 'object') {
      return null;
    }
    return raw as KstarLegacyGrandfatherReceipt;
  } catch {
    return null;
  }
}

async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    const text = await fsp.readFile(filePath, 'utf8');
    return JSON.parse(text) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function mapTerminalStatus(raw: unknown): BotKstarTerminalStatus {
  const s = String(raw || '');
  if (s === 'waiting_input' || s === 'waiting_user') return 'waiting_user';
  if (s === 'completed' || s === 'failed' || s === 'cancelled' || s === 'timed_out') return s;
  return 'completed';
}

function mapUserConfirmation(review: KstarReviewRecord | null): BotKstarUserConfirmation | undefined {
  if (!review) return undefined;
  const status = String(review.reviewStatus || '');
  const state = String(review.reviewState || '');
  if (review.needsConfirmation === true && !['confirmed', 'skipped', 'rejected'].includes(status) && state !== 'confirmed' && state !== 'unknown') {
    return { status: 'pending' };
  }
  if (status === 'confirmed' || state === 'confirmed') {
    return {
      status: review.outcome === 'worse_than_expected' ? 'missed' : 'met',
      decidedAt: review.confirmedAt || review.updatedAt || review.createdAt,
      ...(review.inferenceMethod === 'user' && review.reason ? { note: clipText(review.reason, 1500) } : {}),
    };
  }
  if (status === 'skipped' || status === 'rejected' || state === 'unknown') {
    return {
      status: 'skipped',
      decidedAt: review.updatedAt || review.createdAt,
    };
  }
  return undefined;
}

function mapReview(ep: KstarEpisodeRecord, review: KstarReviewRecord | null): BotKstarEnvelopeReview | undefined {
  if (!review) return undefined;
  const reviewStatus: BotKstarEnvelopeReview['status'] =
    review.reviewStatus === 'skipped' || review.reviewStatus === 'rejected'
      ? 'skipped'
      : review.outcome === 'unclear' && review.needsConfirmation
        ? 'pending'
        : 'completed';
  const targetSkillId = review.skillTarget?.skillId && safeId(review.skillTarget.skillId)
    ? review.skillTarget.skillId
    : undefined;
  const evidenceGrade: 'hard' | 'soft' =
    review.inferenceMethod === 'user' || review.outcome === 'worse_than_expected' || ep.r.status === 'failed'
      ? 'hard'
      : 'soft';
  return {
    reviewId: review.id,
    status: reviewStatus,
    ...(review.outcome ? { outcome: review.outcome } : {}),
    ...(review.attribution ? { attribution: review.attribution } : {}),
    attributionScope: review.skillTarget?.mode === 'existing' ? 'skill' : 'global',
    ...(targetSkillId ? { targetSkillId } : {}),
    ...(review.expectedResult ? { expectedResult: clipText(review.expectedResult, 800) } : {}),
    ...(review.actualResult ? { actualResult: clipText(review.actualResult, 800) } : {}),
    ...(review.reason ? { reason: clipText(review.reason, 1500) } : {}),
    ...(review.lesson ? { lesson: clipText(review.lesson, 1500) } : {}),
    ...(typeof review.confidence === 'number' && Number.isFinite(review.confidence) ? { confidence: review.confidence } : {}),
    evidenceGrade,
    updatedAt: review.updatedAt || ep.updatedAt || ep.createdAt,
  };
}

function convertEpisodeToEnvelope(
  userId: string,
  ep: KstarEpisodeRecord,
  review: KstarReviewRecord | null,
): BotTaskKstarEnvelopeRecord {
  const envelopeId = migratedEnvelopeIdForEpisode(ep.id);
  const rawConv = typeof ep.sessionId === 'string' && ep.sessionId.startsWith('gconv-')
    ? ep.sessionId.slice('gconv-'.length)
    : ep.sessionId;
  const conversationId = typeof rawConv === 'string' && safeId(rawConv) ? rawConv : undefined;
  const spaceId = typeof ep.s?.workspaceId === 'string' && safeId(ep.s.workspaceId) ? ep.s.workspaceId : undefined;
  const rootRunId = typeof ep.taskRunId === 'string' && safeId(ep.taskRunId) ? ep.taskRunId : undefined;
  const turnIds = uniqueStrings((ep.reuseTurnIds || []).filter((id) => typeof id === 'string' && safeId(id)), 32);
  const legacyTaskId = typeof ep.taskId === 'string' && safeId(ep.taskId) ? ep.taskId : undefined;
  const legacyRequirementId = typeof ep.requirementId === 'string' && safeId(ep.requirementId) ? ep.requirementId : undefined;

  const engineTrack: BotTaskKstarEnvelopeRecord['engineTrack'] =
    ep.sessionKind === 'group_chat'
      ? 'group-chat'
      : (ep.sessionKind as string) === 'local_cli'
        ? 'local-cli'
        : 'cogseed-native';

  const title = clipText(ep.t?.normalizedTask || ep.t?.userGoal, 240, '未命名任务');
  const goalText = clipText(ep.t?.userGoal, 4000, title);

  const rawRefs = [
    ...(Array.isArray(ep.k?.abilityAssetRefs) ? ep.k.abilityAssetRefs : []),
    ...Object.keys(ep.k?.abilityAssetVersions || {}),
  ];
  const ontologyDocIds: string[] = [];
  const l2ReadRefs: string[] = [];
  const skillIds: string[] = [];
  for (const ref of rawRefs) {
    if (typeof ref !== 'string') continue;
    if (ref.startsWith('md:')) {
      const docId = ref.slice(3).trim();
      if (docId) ontologyDocIds.push(docId);
    } else if (/^md-(?:rule|entity|concept):/.test(ref)) {
      const parts = ref.split(':');
      if (parts[1]) ontologyDocIds.push(parts[1]);
      l2ReadRefs.push(ref);
    } else if (ref.startsWith('skill:')) {
      const sid = ref.slice(6).trim();
      if (sid) skillIds.push(sid);
    } else if (ref.startsWith('skill-')) {
      skillIds.push(ref.slice(6));
    } else if (ref.trim()) {
      l2ReadRefs.push(ref.trim());
    }
  }
  for (const mem of ep.k?.memoryRefs || []) {
    if (typeof mem === 'string' && mem.trim()) l2ReadRefs.push(mem.trim());
  }
  const knowledgeAudit = (review as unknown as {
    knowledgeAudit?: { ontologyRead?: unknown; declared?: { refs?: Array<{ kind?: unknown; id?: unknown }> } };
  })?.knowledgeAudit;
  if (Array.isArray(knowledgeAudit?.ontologyRead)) {
    for (const ref of knowledgeAudit.ontologyRead) {
      if (typeof ref === 'string' && ref.trim()) l2ReadRefs.push(ref.trim());
    }
  }
  for (const ref of knowledgeAudit?.declared?.refs || []) {
    if (ref?.kind !== 'ontology' || typeof ref.id !== 'string' || !ref.id.trim()) continue;
    l2ReadRefs.push(ref.id.split('/').pop() || ref.id.trim());
  }

  const invokedSkills: BotKstarInvokedSkillReceipt[] = [];
  const seenSkills = new Set<string>();
  const skillUsage = (review as unknown as { skillUsage?: Record<string, { version?: string; revisionId?: string; lastInvokedAt?: string }> })?.skillUsage;
  if (skillUsage && typeof skillUsage === 'object') {
    for (const [sid, entry] of Object.entries(skillUsage)) {
      if (!sid) continue;
      skillIds.push(sid);
      if (seenSkills.has(sid)) continue;
      seenSkills.add(sid);
      invokedSkills.push({
        skillId: sid,
        ...(entry?.version ? { version: String(entry.version) } : {}),
        ...(entry?.revisionId ? { revisionId: String(entry.revisionId) } : {}),
        status: 'ok',
        at: entry?.lastInvokedAt || ep.updatedAt || ep.createdAt,
      });
    }
  }
  const skillVersionPins = (review as unknown as { skillVersionPins?: Record<string, string> })?.skillVersionPins;
  if (skillVersionPins && typeof skillVersionPins === 'object') {
    for (const [sid, ver] of Object.entries(skillVersionPins)) {
      if (!sid) continue;
      skillIds.push(sid);
      if (seenSkills.has(sid)) continue;
      seenSkills.add(sid);
      invokedSkills.push({
        skillId: sid,
        ...(ver ? { version: String(ver) } : {}),
        status: 'ok',
        at: ep.updatedAt || ep.createdAt,
      });
    }
  }

  const predicted = (ep.a as unknown as { predicted?: { forecastId?: string; summary?: string } })?.predicted;
  const forecastSummary = clipText(review?.expectedResult || predicted?.summary, 2000);
  const forecast = (predicted || review?.expectedResult)
    ? {
      ...(predicted?.forecastId || ep.forecastId ? { forecastId: String(predicted?.forecastId || ep.forecastId) } : {}),
      summary: forecastSummary || goalText.slice(0, 2000),
      acceptanceSignals: uniqueStrings(ep.t?.constraints || [], 32),
      frozenAt: ep.createdAt,
      source: predicted ? ('model_forecast' as const) : ('host_auto' as const),
    }
    : undefined;

  const toolCalls: BotKstarToolReceipt[] = (ep.a?.toolCalls || []).slice(-200).map((tc) => ({
    ...(tc.id ? { id: tc.id } : {}),
    name: String(tc.name || 'tool'),
    status: tc.status === 'error' || tc.status === 'cancelled' ? tc.status : 'ok',
    ...(tc.argumentsSummary ? { summary: clipText(tc.argumentsSummary, 400) } : {}),
    at: ep.updatedAt || ep.createdAt,
  }));

  const finalStatus = mapTerminalStatus(ep.r?.status);
  const finalText = clipText(ep.r?.finalText || review?.actualResult, 4000) || undefined;
  const hasEnvFailure = Boolean(review?.attributionDetails?.some((d) => d.category === 'environment_failure'));
  const failureCode = ep.r?.failureCode || ep.r?.failureKind || (hasEnvFailure ? 'environment' : undefined);
  const verdict: 'met' | 'partial' | 'not_met' | 'unknown' =
    review?.outcome === 'better_than_expected' || review?.outcome === 'met_expected'
      ? 'met'
      : review?.outcome === 'worse_than_expected'
        ? 'not_met'
        : finalStatus === 'completed'
          ? 'met'
          : (finalStatus === 'failed' || finalStatus === 'cancelled' || finalStatus === 'timed_out')
            ? 'not_met'
            : 'unknown';

  const reviewUpdatedMs = Date.parse(review?.updatedAt || '');
  const epUpdatedMs = Date.parse(ep.updatedAt || ep.createdAt || '');
  const updatedAt = review?.updatedAt
    && (Number.isFinite(reviewUpdatedMs) ? reviewUpdatedMs : 0) > (Number.isFinite(epUpdatedMs) ? epUpdatedMs : 0)
    ? review.updatedAt
    : (ep.updatedAt || ep.createdAt);
  const userConfirmation = mapUserConfirmation(review);
  const mappedReview = mapReview(ep, review);

  return {
    schemaVersion: KSTAR_SCHEMA_VERSION,
    ownerId: userId,
    id: envelopeId,
    ...(spaceId ? { spaceId } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(rootRunId ? { rootRunId } : {}),
    ...(turnIds.length ? { turnIds } : {}),
    engineTrack,
    triggerKind: 'interactive',
    learningPolicy: 'allowed',
    phase: 'closed',
    title,
    goalText,
    knowledge: {
      ontologyDocIds: uniqueStrings(ontologyDocIds),
      l1RuleIds: [],
      l2ReadRefs: uniqueStrings(l2ReadRefs),
      skillCatalogIds: uniqueStrings(skillIds),
      invokedSkills,
      directWrites: [],
    },
    ...(forecast ? { forecast } : {}),
    evidence: {
      toolCalls,
      producedFiles: uniqueStrings(ep.r?.producedFiles || []),
      writeReceipts: [],
      milestoneResults: [],
      userCorrections: [],
      finalStatus,
      ...(finalText ? { finalText } : {}),
      ...(failureCode ? { failureCode } : {}),
      ...(typeof ep.r?.durationMs === 'number' && Number.isFinite(ep.r.durationMs) ? { durationMs: ep.r.durationMs } : {}),
    },
    terminalVerdict: {
      verdict,
      reasons: [failureCode || finalStatus],
      checkedAt: ep.updatedAt || ep.createdAt,
      replanCount: 0,
    },
    ...(userConfirmation ? { userConfirmation } : {}),
    ...(mappedReview ? { review: mappedReview } : {}),
    ...(legacyTaskId ? { legacyTaskId } : {}),
    ...(legacyRequirementId ? { legacyRequirementId } : {}),
    legacyEpisodeId: ep.id,
    createdAt: ep.createdAt,
    updatedAt,
    closedAt: ep.updatedAt || ep.createdAt,
  };
}

async function migrateLegacyEpisodes(
  userId: string,
  episodeToEnvelope: Map<string, string>,
  isCurrent?: () => boolean,
): Promise<KstarLegacyCutoverMarker['episodes']> {
  const stats: KstarLegacyCutoverMarker['episodes'] = { scanned: 0, migrated: 0, skippedExisting: 0, failed: [] };
  const episodesDir = path.join(kstarRoot(userId), 'episodes');
  let names: string[];
  try {
    names = await fsp.readdir(episodesDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return stats;
    throw error;
  }

  const existing = await listBotKstarEnvelopes(userId);
  const coveredEpisodeIds = new Set<string>();
  const coveredTaskIds = new Set<string>();
  const coveredRunIds = new Set<string>();
  for (const env of existing) {
    if (env.legacyEpisodeId) {
      coveredEpisodeIds.add(env.legacyEpisodeId);
      episodeToEnvelope.set(env.legacyEpisodeId, env.id);
    }
    if (env.legacyTaskId) coveredTaskIds.add(env.legacyTaskId);
    if (env.cogseedTaskId) coveredTaskIds.add(env.cogseedTaskId);
    if (env.rootRunId) coveredRunIds.add(env.rootRunId);
  }

  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    const epId = name.slice(0, -5);
    if (!safeId(epId)) continue;
    stats.scanned += 1;
    try {
      const ep = await readJsonSafe<KstarEpisodeRecord>(path.join(episodesDir, name));
      if (!ep || ep.ownerId !== userId || ep.id !== epId) continue;
      if (
        coveredEpisodeIds.has(ep.id)
        || (ep.taskId && coveredTaskIds.has(ep.taskId))
        || (ep.taskRunId && coveredRunIds.has(ep.taskRunId))
      ) {
        stats.skippedExisting += 1;
        continue;
      }
      const review = await readJsonSafe<KstarReviewRecord>(path.join(kstarRoot(userId), 'reviews', `ksr-${epId}.json`))
        .catch(() => null);
      const validReview = review && review.ownerId === userId && review.episodeId === epId ? review : null;
      const envelope = convertEpisodeToEnvelope(userId, ep, validReview);
      const res = await writeMigratedBotKstarEnvelopeIfAbsent(userId, envelope, isCurrent);
      episodeToEnvelope.set(ep.id, envelope.id);
      if (res === 'created') stats.migrated += 1;
      else stats.skippedExisting += 1;
    } catch (error) {
      stats.failed.push(`${epId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return stats;
}

interface RawLegacyCandidate {
  id: string;
  ownerId?: string;
  status?: string;
  contentPurgedAt?: string;
  proposalTarget?: string;
  suggestedType?: string;
  suggestedAction?: string;
  suggestedScope?: string;
  summary?: string;
  judgment?: string;
  value?: string;
  uncertainty?: string;
  risk?: string;
  applicableWhen?: string[];
  forbiddenWhen?: string[];
  spaceId?: string;
  affiliationSpaceId?: string;
  targetAssetId?: string;
  ontologyFormation?: { moduleId?: string };
  learningSignal?: { outcome?: string; expected?: string; actual?: string };
  learningProvenance?: { episodeId?: string };
  sourceRefs?: Array<{ kind?: string; id?: string; title?: string; excerpt?: string }>;
  createdAt?: string;
}

async function collectLegacyCandidates(userId: string): Promise<RawLegacyCandidate[]> {
  const byId = new Map<string, RawLegacyCandidate>();

  // 1) Unified cognition-store.json (`compatibility.records.candidates`)
  const store = loadCognitionStoreSync(userId) as unknown as {
    compatibility?: { records?: { candidates?: Record<string, RawLegacyCandidate> } };
  } | null;
  const unified = store?.compatibility?.records?.candidates;
  if (unified && typeof unified === 'object') {
    for (const [id, rec] of Object.entries(unified)) {
      if (rec && typeof rec === 'object') byId.set(rec.id || id, { ...rec, id: rec.id || id });
    }
  }

  // 2) File records under `<uid>/cloud/recall/records/candidates/*.json`
  const fileDir = path.join(userCloudRoot(userId), 'recall', 'records', 'candidates');
  try {
    const names = await fsp.readdir(fileDir);
    for (const name of names.sort()) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!safeId(id) || byId.has(id)) continue;
      const rec = await readJsonSafe<RawLegacyCandidate>(path.join(fileDir, name)).catch(() => null);
      if (rec && typeof rec === 'object') byId.set(rec.id || id, { ...rec, id: rec.id || id });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  return [...byId.values()];
}

function slugifySkillId(title: string, fallbackId: string): string {
  const ascii = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  if (ascii.length >= 3 && /^[a-z0-9][a-z0-9-]{1,63}$/.test(ascii)) return ascii;
  return `migrated-skill-${sha256(fallbackId).slice(0, 12)}`;
}

async function resolveTargetOntologyIdForCandidate(userId: string, candidate: RawLegacyCandidate): Promise<string> {
  const docs = listOntologiesMd(userId).filter((doc) => doc.status === 'active');
  const spaceId = candidate.affiliationSpaceId || candidate.spaceId;
  if (spaceId) {
    const wsDoc = docs.find((doc) => doc.scope === 'workspace' && doc.scopeId === spaceId);
    if (wsDoc) return wsDoc.id;
  }
  const personal = docs.find((doc) => doc.id === 'personal' || doc.scope === 'personal');
  if (personal) return personal.id;
  const created = await createOntologyMd(userId, {
    id: 'personal',
    title: '个人本体',
    scope: 'personal',
    access: 'task',
    actor: 'system',
    summary: '历史候选迁移初始化个人本体',
  }).catch(() => readOntologyMd(userId, 'personal'));
  return created?.id || 'personal';
}

async function migrateLegacyCandidates(
  userId: string,
  episodeToEnvelope: Map<string, string>,
): Promise<KstarLegacyCutoverMarker['candidates']> {
  const stats: KstarLegacyCutoverMarker['candidates'] = {
    scanned: 0, migrated: 0, skippedExisting: 0, skippedIneligible: 0, failed: [],
  };
  const candidates = await collectLegacyCandidates(userId);
  for (const cand of candidates) {
    if (cand.ownerId && cand.ownerId !== userId) continue;
    stats.scanned += 1;
    if ((cand.status !== 'pending_review' && cand.status !== 'deferred') || cand.contentPurgedAt) {
      stats.skippedIneligible += 1;
      continue;
    }
    if (cand.suggestedAction === 'keep_current' || cand.suggestedAction === 'reject') {
      stats.skippedIneligible += 1;
      continue;
    }
    const judgment = clipText(cand.judgment, 3000);
    const summary = clipText(cand.summary, 160);
    const title = clipText(summary || judgment, 120);
    if (!title || !judgment) {
      stats.skippedIneligible += 1;
      continue;
    }
    const gateDecision = evaluateCandidate({
      title,
      summary: summary || cand.value || undefined,
      body: [judgment, cand.uncertainty || ''].filter(Boolean).join('\n'),
    });
    if (gateDecision.verdict === 'blocked') {
      stats.skippedIneligible += 1;
      continue;
    }

    const proposalId = `cprop-legcand-${sha256(cand.id).slice(0, 16)}`;
    const workOrderId = `wo-legcand-${safeId(cand.id) ? cand.id.slice(0, 64) : sha256(cand.id).slice(0, 12)}`;
    try {
      const existing = await readCognitionScanProposal(userId, proposalId);
      if (existing) {
        stats.skippedExisting += 1;
        continue;
      }

      const linkedEnvelopeId = cand.learningProvenance?.episodeId
        ? episodeToEnvelope.get(cand.learningProvenance.episodeId)
        : undefined;
      const reviewRefId = linkedEnvelopeId || `legacy-candidate:${cand.id}`;
      const evidenceDetails: CognitionEvidenceDetail[] = [
        {
          kind: 'review',
          id: reviewRefId,
          title: `历史候选迁移 (${cand.id})`,
          text: clipText(
            [cand.learningSignal?.expected, cand.learningSignal?.actual].filter(Boolean).join(' → ') || cand.value || summary || judgment,
            240,
          ),
        },
        ...(cand.sourceRefs || []).slice(0, 5).map((ref): CognitionEvidenceDetail => ({
          kind: 'review',
          id: String(ref.id || cand.id),
          title: clipText(ref.title || `${ref.kind || 'source'}:${ref.id || ''}`, 120) || '历史来源',
          text: clipText(ref.excerpt || ref.title || `${ref.kind || 'source'}:${ref.id || ''}`, 200) || '历史来源',
        })),
      ];
      const sourceSpaceId = cand.affiliationSpaceId || cand.spaceId;
      const evidenceGrade: 'hard' | 'soft' =
        cand.risk === 'high' || cand.learningSignal?.outcome === 'worse_than_expected' ? 'hard' : 'soft';

      const wantsSkillCreate =
        (cand.proposalTarget === 'skill' || cand.suggestedType === 'skill_method')
        && (!cand.suggestedAction || cand.suggestedAction === 'create')
        && judgment.length >= 40;

      let proposal: CognitionProposal;
      if (wantsSkillCreate) {
        const skillId = slugifySkillId(title, cand.id);
        proposal = {
          id: proposalId,
          workOrderId,
          action: 'create',
          target: null,
          summary: title,
          evidence: {
            conversationIds: [],
            reviewIds: [reviewRefId],
            usageReceiptIds: [],
            structuralIssueKeys: [],
          },
          evidenceLabels: [`review:${reviewRefId}`, `legacy-candidate:${cand.id}`],
          evidenceDetails,
          evidenceGrade,
          ...(sourceSpaceId && safeId(sourceSpaceId) ? { sourceSpaceId } : {}),
          ...(linkedEnvelopeId ? { sourceEnvelopeId: linkedEnvelopeId } : {}),
          createRecord: {
            kind: 'skill',
            skillId,
            name: title,
            description: clipText(cand.value || summary || title, 300),
            body: judgment,
          },
          status: 'pending_review',
          createdAt: cand.createdAt || nowIso(),
        };
      } else {
        const ontologyId = await resolveTargetOntologyIdForCandidate(userId, cand);
        const doc = readOntologyMd(userId, ontologyId);
        const existingRule = doc?.parsed.rules.find((r) => r.title.trim() === title.trim());
        const conditionParts = [
          ...(cand.applicableWhen || []).map((s) => s.trim()).filter(Boolean),
          ...(cand.suggestedScope && cand.suggestedScope !== 'general' ? [`scope=${cand.suggestedScope}`] : []),
        ];
        const condition = conditionParts.join('；') || undefined;
        const exception = (cand.forbiddenWhen || []).map((s) => s.trim()).filter(Boolean).join('；') || undefined;
        const body = [
          judgment,
          cand.value?.trim() ? `用途：${cand.value.trim()}` : '',
          cand.uncertainty?.trim() ? `不确定性：${cand.uncertainty.trim()}` : '',
        ].filter(Boolean).join('\n\n');

        proposal = {
          id: proposalId,
          workOrderId,
          action: existingRule ? 'modify' : 'create',
          target: existingRule
            ? { kind: 'ontology', id: `md-rule:${ontologyId}:${existingRule.anchorId || existingRule.title}`, title: existingRule.title }
            : null,
          summary: title,
          evidence: {
            conversationIds: [],
            reviewIds: [reviewRefId],
            usageReceiptIds: [],
            structuralIssueKeys: [],
          },
          evidenceLabels: [`review:${reviewRefId}`, `legacy-candidate:${cand.id}`],
          evidenceDetails,
          evidenceGrade,
          ...(sourceSpaceId && safeId(sourceSpaceId) ? { sourceSpaceId } : {}),
          ...(linkedEnvelopeId ? { sourceEnvelopeId: linkedEnvelopeId } : {}),
          ontologyMdPatch: {
            ontologyId,
            expectedVersion: doc?.parsed.meta.version ?? 1,
            mutation: {
              kind: 'upsertRule',
              title,
              ...(existingRule ? { previousTitle: existingRule.title } : {}),
              ...(condition ? { condition } : {}),
              ...(exception ? { exception } : {}),
              body,
            },
          },
          status: 'pending_review',
          createdAt: cand.createdAt || nowIso(),
        };
      }

      await writeCognitionScanProposal(userId, proposal);
      stats.migrated += 1;
    } catch (error) {
      stats.failed.push(`${cand.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return stats;
}

function extractScopeFromSkillSource(
  source: SkillVersionRecord['source'],
  episodeToEnvelope: Map<string, string>,
): {
  scopePolicy?: RecallAbilityAssetScopePolicy;
  sourceOrigin?: KstarLegacyGrandfatherOrigin;
  spaceId?: string;
  migratedEnvelopeIds?: string[];
} {
  const raw = source as unknown as Record<string, unknown>;
  const scopePolicy = raw.scopePolicy ? normalizeAbilityAssetScopePolicy(raw.scopePolicy) : undefined;
  const spaceId = typeof raw.spaceId === 'string' && safeId(raw.spaceId) ? raw.spaceId : undefined;
  const bindings = raw.captureReceiptBindings && typeof raw.captureReceiptBindings === 'object'
    ? Object.values(raw.captureReceiptBindings as Record<string, Record<string, unknown>>)
    : [];
  let sourceOrigin: KstarLegacyGrandfatherOrigin | undefined;
  const migratedEnvelopeIds: string[] = [];
  for (const binding of bindings) {
    const sc = binding?.sourceContract as { sourceOrigin?: Record<string, unknown> } | undefined;
    const kp = binding?.kstarProvenance as { sourceOrigin?: Record<string, unknown>; episodeIds?: unknown[] } | undefined;
    const origin = sc?.sourceOrigin || kp?.sourceOrigin;
    if (origin && !sourceOrigin) {
      sourceOrigin = {
        ...(typeof origin.assistantId === 'string' ? { assistantId: origin.assistantId } : {}),
        ...(origin.workspaceId === null || typeof origin.workspaceId === 'string' ? { workspaceId: origin.workspaceId as string | null } : {}),
        ...(typeof origin.projectId === 'string' ? { projectId: origin.projectId } : {}),
        ...(typeof origin.conversationId === 'string' ? { conversationId: origin.conversationId } : {}),
        ...(typeof origin.taskId === 'string' ? { taskId: origin.taskId } : {}),
        ...(typeof origin.requirementId === 'string' ? { requirementId: origin.requirementId } : {}),
      };
    }
    if (Array.isArray(kp?.episodeIds)) {
      for (const epId of kp.episodeIds) {
        if (typeof epId === 'string') {
          const envId = episodeToEnvelope.get(epId) || migratedEnvelopeIdForEpisode(epId);
          migratedEnvelopeIds.push(envId);
        }
      }
    }
  }
  return {
    ...(scopePolicy ? { scopePolicy } : {}),
    ...(sourceOrigin ? { sourceOrigin } : {}),
    ...(spaceId ? { spaceId } : {}),
    ...(migratedEnvelopeIds.length ? { migratedEnvelopeIds: uniqueStrings(migratedEnvelopeIds, 32) } : {}),
  };
}

async function grandfatherLegacyKstarSkillVersions(
  userId: string,
  episodeToEnvelope: Map<string, string>,
  isCurrent?: () => boolean,
): Promise<KstarLegacyCutoverMarker['skills']> {
  const stats: KstarLegacyCutoverMarker['skills'] = { scanned: 0, grandfathered: 0, failed: [] };
  const versionsDir = path.dirname(skillVersionsPath(userId, 'placeholder'));
  let names: string[];
  try {
    names = await fsp.readdir(versionsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return stats;
    throw error;
  }

  const receiptPath = userKstarSkillGrandfatherFile(userId);
  const existingReceipt = readKstarGrandfatherReceiptSync(userId);
  const entries: Record<string, KstarLegacyGrandfatherEntry> = { ...(existingReceipt?.entries || {}) };
  let mutated = false;

  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    const skillId = name.slice(0, -5);
    if (!safeId(skillId)) continue;
    try {
      const envelope = await readSkillVersionEnvelope(userId, skillId);
      for (const record of envelope.records) {
        const rawSource = record.source as unknown as Record<string, unknown>;
        const isLegacyKstar = record.source.evolutionMode === 'kstar'
          || Boolean(rawSource.captureReceiptBindings);
        if (!isLegacyKstar) continue;
        stats.scanned += 1;
        const key = `${skillId}:${record.revisionId}`;
        if (entries[key]) continue;
        if (typeof record.manifestHash !== 'string' || !/^[a-f0-9]{64}$/.test(record.manifestHash)) {
          stats.failed.push(`${key}: invalid manifestHash`);
          continue;
        }
        // If a promotion receipt exists, verify lineage equality before grandfathering
        // so tampered records can never be grandfathered.
        if (record.source.proposalId && safeId(record.source.proposalId)) {
          const promoFile = path.join(
            userLocalRoot(userId), 'skill-evolution', skillId, record.source.proposalId, 'promotion.json',
          );
          const promo = await readJsonSafe<Record<string, unknown>>(promoFile).catch(() => null);
          if (promo) {
            if (
              promo.ownerId !== userId
              || promo.skillId !== skillId
              || promo.revisionId !== record.revisionId
              || promo.manifestHash !== record.manifestHash
              || !isDeepStrictEqual(promo.source, record.source)
            ) {
              stats.failed.push(`${key}: promotion lineage conflict`);
              continue;
            }
          }
        }
        const extracted = extractScopeFromSkillSource(record.source, episodeToEnvelope);
        entries[key] = {
          skillId,
          revisionId: record.revisionId,
          version: record.version,
          manifestHash: record.manifestHash,
          ...(record.treeOwnershipHash ? { treeOwnershipHash: record.treeOwnershipHash } : {}),
          ...(record.source.proposalId ? { proposalId: record.source.proposalId } : {}),
          bindingHash: computeKstarGrandfatherBindingHash(userId, skillId, record),
          ...extracted,
          grandfatheredAt: nowIso(),
        };
        stats.grandfathered += 1;
        mutated = true;
      }
    } catch (error) {
      stats.failed.push(`${skillId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (mutated) {
    const nextReceipt: KstarLegacyGrandfatherReceipt = {
      schemaVersion: 1,
      ownerId: userId,
      updatedAt: nowIso(),
      entries,
    };
    await writeJson(receiptPath, nextReceipt, isCurrent);
  }
  return stats;
}

/**
 * Ensures one-shot legacy KSTAR/candidate/skill cutover migration has completed
 * for `userId`. Safe to call on boot and lazily on first read.
 */
export async function ensureKstarLegacyCutoverMigrated(
  userId: string,
  isCurrent?: () => boolean,
): Promise<KstarLegacyCutoverMarker | null> {
  if (!safeId(userId)) return null;
  if (migratedUsersInProcess.has(userId)) return null;

  const markerPath = userKstarEnvelopeCutoverMarkerFile(userId);
  if (fs.existsSync(markerPath)) {
    migratedUsersInProcess.add(userId);
    return null;
  }

  return fileEditLock(`${markerPath}.lock`).runExclusive(async () => {
    if (migratedUsersInProcess.has(userId) || fs.existsSync(markerPath)) {
      migratedUsersInProcess.add(userId);
      return null;
    }

    // Ensure ONTOLOGY.md exists before mapping candidate proposals to live versions.
    await ensureOntologyMdMigrated(userId).catch((error) => {
      log.warn('ontology-md pre-migration degraded during kstar cutover', {
        uid: maskId(userId),
        error: logErrorRef(error),
      });
    });

    const episodeToEnvelope = new Map<string, string>();
    const episodes = await migrateLegacyEpisodes(userId, episodeToEnvelope, isCurrent);

    // If cognition-store.json is corrupt, still migrate episodes & skills, but
    // defer writing the completion marker so candidates retry once repaired.
    const storeCorrupt = Boolean(corruptRecordFor(cognitionStorePath(userId)));
    const candidates = storeCorrupt
      ? { scanned: 0, migrated: 0, skippedExisting: 0, skippedIneligible: 0, failed: ['cognition_store_corrupt'] }
      : await migrateLegacyCandidates(userId, episodeToEnvelope);

    const skills = await grandfatherLegacyKstarSkillVersions(userId, episodeToEnvelope, isCurrent);

    const marker: KstarLegacyCutoverMarker = {
      version: 1,
      migratedAt: nowIso(),
      episodes,
      candidates,
      skills,
    };

    if (!storeCorrupt) {
      await writeJson(markerPath, marker, isCurrent);
      migratedUsersInProcess.add(userId);
    }

    if (episodes.migrated > 0 || candidates.migrated > 0 || skills.grandfathered > 0) {
      log.info('completed kstar legacy cutover migration', {
        uid: maskId(userId),
        episodesMigrated: episodes.migrated,
        candidatesMigrated: candidates.migrated,
        skillsGrandfathered: skills.grandfathered,
      });
    }
    return marker;
  });
}
