/**
 * Read-only formal ability-asset accessors, archive parsers, and startup
 * version-journal / purged-stream recovery helpers.
 *
 * All legacy mutation/merge/purge/tag/rollback writes on the retired Recall
 * asset store have been removed; live knowledge reads delegate to
 * `cognition/knowledge-service.ts` (ONTOLOGY.md + SKILL.md).
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { createLogger } from '../../logger';
import { safeId, writeJson } from '../../storage';
import { fileEditLock } from '../../util/locks';
import type {
  AbilityAssetOntologyRef,
  AbilityAssetRelation,
  AbilityAssetRelationKind,
  CausalRule,
  RecallAbilityAssetLifecycleStatus,
  RecallAbilityAssetRecord,
} from './asset-types';
import { readContentCategory } from './content-category';
import {
  listKnowledgeRecords,
  listKnowledgeVersions,
  readKnowledgeRecord,
  readKnowledgeVersion,
} from './knowledge-service';
import { normalizeAbilityAssetScopePolicy, UNSPECIFIED_ASSET_SCOPE } from './scope-policy';
import { normalizeCognitionSourceRefs } from './source-service';
import { persistCognitionSource, withCognitionTransition } from '../cognition_bridge';
import { pendingAssetVersions } from './asset-version-journal';
import { recallJsonRecordPath } from './paths';
import {
  appendRecallJsonlRecord,
  assetHistoryPaths,
  listRecallJsonlRecords,
  readRecallJsonRecord,
  removeRecallJsonlStream,
} from './store';
import type { RecallJsonRecord } from './recall-types';

const log = createLogger('recall.assets');

const MAX_VALUE_CHARS = 4_000;

const ABILITY_ASSET_STATUSES = new Set<RecallAbilityAssetRecord['status']>([
  'active', 'paused', 'archived', 'deleted', 'purged', 'revoked',
]);

const ABILITY_ASSET_MATURITIES = new Set<RecallAbilityAssetRecord['maturity']>([
  'seed', 'bud', 'transfer_validated', 'effectiveness_validated',
]);

const RELATION_KINDS = new Set<AbilityAssetRelationKind>([
  'refines', 'depends_on', 'replaces', 'conflicts_with', 'related_to', 'same_family',
]);

export type AbilityAssetActor = 'user' | 'system' | 'ai';

export interface AbilityAssetVersionRecord extends RecallJsonRecord {
  assetId: string;
  version: string;
  at: string;
  reason?: string;
  actor?: AbilityAssetActor;
  snapshot: Pick<
    RecallAbilityAssetRecord,
    | 'title' | 'statement' | 'value' | 'type' | 'contentCategory' | 'scope' | 'scopePolicy' | 'evidenceRefs'
    | 'status' | 'maturity' | 'version' | 'learningSignal' | 'learningProvenance'
    | 'ontologyRefs' | 'relations' | 'derivedFrom'
    | 'applicableWhen' | 'forbiddenWhen' | 'sourceSessionIds'
    | 'standingPreferenceAuthority' | 'userEditDecision'
  >;
}

export interface PurgedAssetVersionStreamSweepReport {
  sweptStreams: string[];
  purgedTombs: number;
  sweptProjectionAssets: string[];
  clearedProjections: number;
}

export function abilityAssetActiveVersion(
  asset: Pick<RecallAbilityAssetRecord, 'activeVersion' | 'version'>,
): string {
  return String(asset.activeVersion || asset.version || '1');
}

export function matchesAbilityAssetActiveVersion(
  asset: Pick<RecallAbilityAssetRecord, 'activeVersion' | 'version'>,
  expected: string | undefined,
): boolean {
  return typeof expected === 'string' && expected.length > 0 && abilityAssetActiveVersion(asset) === expected;
}

function normalizeOntologyRefs(value: unknown): AbilityAssetOntologyRef[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('malformed recall ability asset ontology refs');
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('malformed recall ability asset ontology ref');
    }
    const row = item as Record<string, unknown>;
    if (typeof row.recordId !== 'string' || !row.recordId.trim()) {
      throw new Error('malformed recall ability asset ontology ref');
    }
    return { ...row, recordId: row.recordId.trim() } as AbilityAssetOntologyRef;
  });
}

function readRelationContract(
  value: Record<string, unknown>,
  selfId: string,
): { relations?: AbilityAssetRelation[]; derivedFrom?: string[] } {
  const out: { relations?: AbilityAssetRelation[]; derivedFrom?: string[] } = {};
  if (value.relations !== undefined) {
    if (!Array.isArray(value.relations)) throw new Error('malformed recall ability asset relations');
    out.relations = value.relations.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error('malformed recall ability asset relation');
      }
      const row = item as Record<string, unknown>;
      if (
        !RELATION_KINDS.has(row.kind as AbilityAssetRelationKind)
        || typeof row.assetId !== 'string'
        || !safeId(row.assetId)
        || row.assetId === selfId
      ) {
        throw new Error('malformed recall ability asset relation');
      }
      return {
        kind: row.kind as AbilityAssetRelationKind,
        assetId: row.assetId,
        ...(typeof row.note === 'string' && row.note.trim() ? { note: row.note.trim() } : {}),
      };
    });
  }
  if (value.derivedFrom !== undefined) {
    if (!Array.isArray(value.derivedFrom)) throw new Error('malformed recall ability asset derivedFrom');
    out.derivedFrom = value.derivedFrom.map((id) => {
      if (typeof id !== 'string' || !safeId(id) || id === selfId) {
        throw new Error('malformed recall ability asset derivedFrom');
      }
      return id;
    });
  }
  return out;
}

function normalizeCausalRuleCompat(value: unknown): CausalRule | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('malformed recall ability asset causalRule');
  }
  return { ...(value as Record<string, unknown>) } as CausalRule;
}

export function parseAbilityAssetRecord(value: RecallJsonRecord): RecallAbilityAssetRecord {
  if (
    typeof value.candidateId !== 'string'
    || typeof value.title !== 'string'
    || typeof value.statement !== 'string'
    || !Array.isArray(value.evidenceRefs)
    || (value.scope != null && typeof value.scope !== 'string')
    || typeof value.version !== 'string'
    || typeof value.updatedAt !== 'string'
    || !ABILITY_ASSET_STATUSES.has(value.status as RecallAbilityAssetRecord['status'])
    || (value.maturity !== undefined && !ABILITY_ASSET_MATURITIES.has(value.maturity as RecallAbilityAssetRecord['maturity']))
    || (value.deletedAt !== undefined && (typeof value.deletedAt !== 'string' || Number.isNaN(Date.parse(value.deletedAt))))
  ) {
    throw new Error('malformed recall ability asset');
  }
  if (value.status === 'purged') {
    const tombstone = { ...value, evidenceRefs: [], scope: '' } as RecallAbilityAssetRecord & Record<string, unknown>;
    for (const key of ['causalRule', 'tags', 'learningProvenance', 'sensitivity', 'standingPreferenceAuthority', 'userEditDecision']) {
      delete tombstone[key];
    }
    return tombstone as unknown as RecallAbilityAssetRecord;
  }
  if (value.value !== undefined && (typeof value.value !== 'string' || value.value.length > MAX_VALUE_CHARS)) {
    throw new Error('invalid ability asset value');
  }
  if (value.contentCategory !== undefined) readContentCategory(value.contentCategory);
  const evidenceRefs = normalizeCognitionSourceRefs(value.evidenceRefs);
  const ontologyRefs = normalizeOntologyRefs(value.ontologyRefs);
  const relationContract = readRelationContract(value, value.id);
  const scopePolicy = normalizeAbilityAssetScopePolicy(value.scopePolicy);
  const causalRule = normalizeCausalRuleCompat(value.causalRule);
  const validationCount = value.validationCount === undefined ? undefined : Number(value.validationCount);
  const consecutiveFailures = value.consecutiveFailures === undefined ? undefined : Number(value.consecutiveFailures);
  const lastValidatedAt = value.lastValidatedAt === undefined ? undefined : String(value.lastValidatedAt);
  if (
    (validationCount !== undefined && (!Number.isInteger(validationCount) || validationCount < 0))
    || (consecutiveFailures !== undefined && (!Number.isInteger(consecutiveFailures) || consecutiveFailures < 0))
    || (value.lastValidatedAt !== undefined && (typeof value.lastValidatedAt !== 'string' || Number.isNaN(Date.parse(lastValidatedAt!))))
  ) {
    throw new Error('malformed recall ability asset validation evidence');
  }
  const recommendedAction = value.recommendedAction;
  if (recommendedAction !== undefined && recommendedAction !== 'pause' && recommendedAction !== 'rework') {
    throw new Error('malformed recall ability asset recommendation');
  }
  if (recommendedAction !== undefined && (typeof value.recommendationReason !== 'string' || !value.recommendationReason.trim() || typeof value.recommendationAt !== 'string')) {
    throw new Error('malformed recall ability asset recommendation');
  }
  const sourceCandidateIds = Array.isArray(value.sourceCandidateIds)
    ? [...new Set(value.sourceCandidateIds.filter((id): id is string => typeof id === 'string' && safeId(id)))]
    : [value.candidateId as string];
  const appliedReviewDecisionIds = Array.isArray(value.appliedReviewDecisionIds)
    ? [...new Set(value.appliedReviewDecisionIds.filter((id): id is string => typeof id === 'string' && /^rd_[A-Za-z0-9_-]{8,64}$/.test(id)))]
    : [];
  const appliedValidationIds = Array.isArray(value.appliedValidationIds)
    ? [...new Set(value.appliedValidationIds.filter((id): id is string => typeof id === 'string' && safeId(id)))]
    : [];
  const lifecycleStatus: RecallAbilityAssetLifecycleStatus =
    value.lifecycleStatus === 'automatically_extracted_unverified'
      || value.lifecycleStatus === 'system_precipitated_unverified'
      ? value.lifecycleStatus
      : 'user_confirmed_unverified';
  const activeVersion = value.activeVersion === undefined ? undefined : String(value.activeVersion);
  if (activeVersion !== undefined && (!/^\d+$/.test(activeVersion) || Number(activeVersion) < 1)) {
    throw new Error('malformed recall ability asset active version');
  }
  const mergedIntoAssetId = value.mergedIntoAssetId === undefined ? undefined : String(value.mergedIntoAssetId);
  if (mergedIntoAssetId !== undefined && !safeId(mergedIntoAssetId)) {
    throw new Error('malformed recall ability asset merge target');
  }
  return {
    ...value,
    scope: value.scope ?? UNSPECIFIED_ASSET_SCOPE,
    reviewDecisionId: typeof value.reviewDecisionId === 'string' ? value.reviewDecisionId : 'legacy-untracked',
    lifecycleStatus,
    ...(activeVersion !== undefined ? { activeVersion } : {}),
    ...(mergedIntoAssetId !== undefined ? { mergedIntoAssetId } : {}),
    sourceCandidateIds,
    appliedReviewDecisionIds,
    appliedValidationIds,
    evidenceRefs,
    ...(ontologyRefs ? { ontologyRefs } : {}),
    ...relationContract,
    ...(scopePolicy ? { scopePolicy } : {}),
    ...(causalRule ? { causalRule } : {}),
    ...(validationCount !== undefined ? { validationCount } : {}),
    ...(lastValidatedAt !== undefined ? { lastValidatedAt } : {}),
    ...(consecutiveFailures !== undefined ? { consecutiveFailures } : {}),
  } as RecallAbilityAssetRecord;
}

function mergedSnapshotForTarget(value: Record<string, unknown>, targetId: string): Record<string, unknown> {
  return {
    ...value,
    ...(Array.isArray(value.relations) ? { relations: value.relations.filter((ref) => !ref || typeof ref !== 'object' || (ref as { assetId?: unknown }).assetId !== targetId) } : {}),
    ...(Array.isArray(value.derivedFrom) ? { derivedFrom: value.derivedFrom.filter((id) => id !== targetId) } : {}),
  };
}

export function parseAbilityAssetVersion(value: RecallJsonRecord): AbilityAssetVersionRecord {
  const rawSnapshot = value.snapshot;
  if (
    typeof value.assetId !== 'string'
    || typeof value.version !== 'string'
    || typeof value.at !== 'string'
    || !rawSnapshot
    || typeof rawSnapshot !== 'object'
    || Array.isArray(rawSnapshot)
  ) {
    throw new Error('malformed recall ability asset version');
  }
  const versionSnapshot = /^merged (?:from|active version from) [A-Za-z0-9_-]+$/.test(String(value.reason || ''))
    ? mergedSnapshotForTarget(rawSnapshot as Record<string, unknown>, value.assetId)
    : rawSnapshot as Record<string, unknown>;
  if (versionSnapshot.contentCategory !== undefined) readContentCategory(versionSnapshot.contentCategory);
  if (!Array.isArray(versionSnapshot.evidenceRefs)) throw new Error('malformed recall ability asset version evidence');
  const scopePolicy = normalizeAbilityAssetScopePolicy(versionSnapshot.scopePolicy);
  const relationContract = readRelationContract(versionSnapshot, value.assetId);
  return {
    ...value,
    snapshot: {
      ...versionSnapshot,
      ...(scopePolicy ? { scopePolicy } : {}),
      ...relationContract,
      evidenceRefs: normalizeCognitionSourceRefs(versionSnapshot.evidenceRefs),
    },
  } as AbilityAssetVersionRecord;
}

function uniqueAssetVersion(rows: AbilityAssetVersionRecord[], version: string): AbilityAssetVersionRecord | undefined {
  const matches = rows.filter((row) => row.version === version);
  if (matches.some((row) => !isDeepStrictEqual(row.snapshot, matches[0].snapshot))) {
    throw new Error('ambiguous asset version snapshot conflict');
  }
  return matches[0];
}

export function assertUnambiguousAssetVersions(rows: AbilityAssetVersionRecord[]): AbilityAssetVersionRecord[] {
  for (const version of new Set(rows.map((row) => row.version))) uniqueAssetVersion(rows, version);
  return rows;
}

export async function readAbilityAsset(userId: string, assetId: string): Promise<RecallAbilityAssetRecord> {
  return readKnowledgeRecord(userId, assetId);
}

export async function listAbilityAssets(userId: string): Promise<RecallAbilityAssetRecord[]> {
  const rows = await listKnowledgeRecords(userId);
  return rows.sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')));
}

export async function readAbilityAssets(userId: string, assetIds: string[]): Promise<RecallAbilityAssetRecord[]> {
  const ids = [...new Set(assetIds.filter((id): id is string => typeof id === 'string' && safeId(id)))];
  const rows = await Promise.all(ids.map((id) => readKnowledgeRecord(userId, id).catch(() => undefined)));
  return rows.filter((row): row is RecallAbilityAssetRecord => Boolean(row));
}

export async function listAbilityAssetVersions(
  userId: string,
  assetId: string,
  _recordSnapshot?: RecallAbilityAssetRecord,
): Promise<AbilityAssetVersionRecord[]> {
  const rows = await listKnowledgeVersions(userId, assetId);
  return rows.map((row) => ({
    schemaVersion: 1,
    ownerId: userId,
    id: `${assetId}-v${row.version}`,
    assetId,
    version: row.version,
    at: row.at,
    snapshot: row.snapshot,
  } as AbilityAssetVersionRecord));
}

export async function readAbilityAssetVersionSnapshot(
  userId: string,
  assetId: string,
  version: string,
): Promise<AbilityAssetVersionRecord['snapshot'] | null> {
  if (!safeId(userId) || !safeId(assetId) || typeof version !== 'string' || !version.trim()) {
    throw new Error('invalid ability asset version reference');
  }
  return (await readKnowledgeVersion(userId, assetId, version))?.snapshot ?? null;
}

async function findPersistedVersionLine(
  userId: string,
  assetId: string,
  version: string,
): Promise<AbilityAssetVersionRecord | undefined> {
  const rows = await listRecallJsonlRecords(userId, 'ability-asset-versions', assetId, 0, { skipMalformedLines: true });
  const matches = rows.filter((row) => String(row.version) === String(version)).map(parseAbilityAssetVersion);
  return uniqueAssetVersion(matches, version);
}

async function appendAbilityAssetVersionLine(
  userId: string,
  assetId: string,
  record: AbilityAssetVersionRecord,
): Promise<void> {
  const recordPath = recallJsonRecordPath(userId, 'ability-assets', assetId);
  await withCognitionTransition(userId, () => fileEditLock(recordPath).runExclusive(async () => {
    const raw = await readRecallJsonRecord(userId, 'ability-assets', assetId);
    if (!raw) throw new Error('recall ability asset not found');
    if (parseAbilityAssetRecord(raw).status === 'purged') throw new Error('recall ability asset is purged');
    const existing = await findPersistedVersionLine(userId, assetId, record.version);
    if (existing && !isDeepStrictEqual(existing.snapshot, record.snapshot)) {
      throw new Error('immutable version snapshot conflict');
    }
    try {
      if (!existing) await appendRecallJsonlRecord(userId, 'ability-asset-versions', assetId, record);
    } catch (error) {
      if (!pendingAssetVersions(raw).some((row) => row.version === record.version && isDeepStrictEqual(row.snapshot, record.snapshot))) {
        throw error;
      }
      log.warn('asset version ledger pending recovery', { assetId, version: record.version });
      return;
    }
    const queued = pendingAssetVersions(raw);
    if (queued.some((row) => row.version === record.version)) {
      const clean = { ...raw, pendingVersionSnapshots: queued.filter((row) => row.version !== record.version) };
      if (!clean.pendingVersionSnapshots.length) delete (clean as RecallJsonRecord).pendingVersionSnapshots;
      await persistCognitionSource(userId, 'ability-assets', assetId, clean, () => writeJson(recordPath, clean));
    }
  }));
}

export async function recoverAbilityAssetVersionJournals(userId: string): Promise<void> {
  for (const asset of await listAbilityAssets(userId)) {
    if (asset.status === 'purged') continue;
    for (const row of pendingAssetVersions(asset)) {
      try {
        await appendAbilityAssetVersionLine(userId, asset.id, parseAbilityAssetVersion(row));
      } catch {
        log.warn('asset version journal recovery failed', { assetId: asset.id });
      }
    }
  }
}

export async function sweepPurgedAbilityAssetVersionStreams(
  userId: string,
): Promise<PurgedAssetVersionStreamSweepReport> {
  const directories = assetHistoryPaths(userId, 'ability-asset-versions', 'placeholder').map((file) => path.dirname(file));
  const found = await Promise.all(directories.map(async (dir) => {
    try { return await fs.readdir(dir); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  }));
  const names = [...new Set(found.flat())].sort();
  const report: PurgedAssetVersionStreamSweepReport = {
    sweptStreams: [],
    purgedTombs: 0,
    sweptProjectionAssets: [],
    clearedProjections: 0,
  };
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const assetId = name.slice(0, -'.jsonl'.length);
    if (!safeId(assetId)) continue;
    try {
      const record = await readRecallJsonRecord(userId, 'ability-assets', assetId);
      if (record && record.status !== 'purged') continue;
      await removeRecallJsonlStream(userId, 'ability-asset-versions', assetId);
      report.sweptStreams.push(assetId);
      if (record) report.purgedTombs += 1;
    } catch (error) {
      log.warn(`startup sweep failed on an ability asset version stream assetId=${assetId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return report;
}
