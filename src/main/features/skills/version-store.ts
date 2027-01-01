import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { normalizeRecallCaptureReceiptBinding, type RecallCaptureReceiptBinding } from '../cognition/asset-types';
import { normalizeAbilityAssetScopePolicy, type RecallAbilityAssetScopePolicy } from '../cognition/scope-policy';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { userLocalRoot } from '../../paths';
import { safeId, writeJson } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { snapshotSkillFiles, type SkillSnapshotFile } from './snapshot-service';

export type SkillVersionOperation = 'install' | 'upgrade' | 'manual_edit' | 'rollback' | 'migration' | 'evolution';
export type SkillRollbackScope = 'full_tree' | 'skill_md_only';

export interface SkillVersionSecurity {
  outcome: 'pass' | 'restricted' | 'unknown';
  payloadHash?: string;
  scannerVersion?: string;
  rulesetVersion?: string;
  findingCount: number;
  scannedAt?: string;
}

/** Stored in the original preparation/confirmation/version source only. Shape
 * validation is not approval: publication re-reads the independent originals. */
export interface SkillCandidateSourceSnapshot {
  candidateId: string;
  candidateSnapshotHash: string;
  captureReceiptBindings: Record<string, RecallCaptureReceiptBinding>;
  scopePolicy: RecallAbilityAssetScopePolicy;
  spaceId?: string;
}

export function normalizeSkillCandidateSourceSnapshot(value: unknown): SkillCandidateSourceSnapshot | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid skill source snapshot');
  const row = value as Record<string, unknown>;
  const fields = ['candidateId', 'candidateSnapshotHash', 'captureReceiptBindings', 'scopePolicy', 'spaceId'];
  if (!fields.some(key => row[key] !== undefined)) return undefined;
  if (typeof row.candidateId !== 'string' || !safeId(row.candidateId)
    || typeof row.candidateSnapshotHash !== 'string' || !/^[a-f0-9]{64}$/.test(row.candidateSnapshotHash)
    || !row.captureReceiptBindings || typeof row.captureReceiptBindings !== 'object' || Array.isArray(row.captureReceiptBindings))
    throw new Error('skill candidate source snapshot unavailable');
  const entries = Object.entries(row.captureReceiptBindings);
  // Full secondary original provenance is not stored by the current owners.
  // Preserve the same hold as candidate adoption; never select a primary key.
  if (entries.length !== 1) throw new Error('skill secondary source proof unavailable');
  const [key, raw] = entries[0];
  if (!safeId(key) || key.length > 160 || !raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('invalid skill original source binding');
  const storedBinding = raw as Record<string, unknown>;
  if (Object.keys(storedBinding).some(name => !['sourceRevision', 'payloadDigest', 'sourceContract',
    'kstarProvenance', 'captureProvenance'].includes(name)))
    throw new Error('invalid skill original source binding');
  // Reuse the original binding owner: full proofs are mutually exclusive and
  // must agree with the binding revision/contract. Preserve its canonical proof
  // instead of rebuilding a digest-only binding at each snapshot boundary.
  const binding = normalizeRecallCaptureReceiptBinding(storedBinding);
  for (const field of ['kstarProvenance', 'captureProvenance'] as const) {
    if (storedBinding[field] !== undefined && !isDeepStrictEqual(storedBinding[field], binding[field]))
      throw new Error('noncanonical skill original source proof');
  }
  const sourceContract = binding.sourceContract;
  const policy = normalizeAbilityAssetScopePolicy(row.scopePolicy);
  const origin = sourceContract?.sourceOrigin;
  if (!origin || !policy || !isDeepStrictEqual(policy.agentIds, [origin.assistantId])
    || !isDeepStrictEqual(policy.workspaceIds, origin.workspaceId === null ? undefined : [origin.workspaceId])
    || !isDeepStrictEqual(policy.projectIds, origin.projectId === undefined ? undefined : [origin.projectId])
    || row.spaceId !== (origin.workspaceId === null ? undefined : origin.workspaceId))
    throw new Error('skill original source scope contract conflict');
  return { candidateId: row.candidateId, candidateSnapshotHash: row.candidateSnapshotHash,
    captureReceiptBindings: { [key]: binding },
    scopePolicy: policy, ...(typeof row.spaceId === 'string' ? { spaceId: row.spaceId } : {}) };
}

export interface SkillVersionSource extends Partial<SkillCandidateSourceSnapshot> {
  kind: 'recall_asset' | 'manual_edit' | 'rollback' | 'migration' | 'skill_evolution';
  assetId?: string;
  assetVersion?: string;
  draftHash?: string;
  restoredFromVersion?: string;
  runId?: string;
  proposalId?: string;
  cardId?: string;
  reviewIds?: string[];
  envelopeId?: string;
  baseRevisionId?: string;
  /** Existing evolution proposal, distinct from candidate formation. */
  evolutionMode?: 'human' | 'kstar' | 'bot_envelope';
  evolutionPhase?: 'promotion' | 'rollback';
  /** Explicit publication action, retained in the actual immutable receipt. */
  acknowledgedAt?: string;
}

export interface SkillVersionRecord {
  schemaVersion?: 2;
  revisionId: string;
  version: string;
  parentRevisionId?: string;
  at: string;
  note?: string;
  runId?: string;
  operation: SkillVersionOperation;
  files?: SkillSnapshotFile[];
  manifestHash?: string;
  /** Final complete tree identity, including ignored metadata and file modes. */
  treeOwnershipHash?: string;
  content?: string;
  source: SkillVersionSource;
  security: SkillVersionSecurity;
  rollbackScope: SkillRollbackScope;
  canRollback: boolean;
}

export interface SkillVersionEnvelope {
  schemaVersion: 2;
  skillId: string;
  currentRevisionId?: string;
  records: SkillVersionRecord[];
  legacy?: boolean;
  /** Create rollback keeps the ledger but records why the live package retired. */
  retirement?: { at: string; reason: string; proposalId?: string; revisionId?: string; treeOwnershipHash?: string };
}

export interface AppendFullSkillVersionInput {
  version?: string;
  note?: string;
  operation: SkillVersionOperation;
  files: ReadonlyArray<SkillSnapshotFile>;
  source: SkillVersionSource;
  security: SkillVersionSecurity;
  expectedCurrentRevisionId?: string | null;
  treeOwnershipHash?: string;
  /** Original caller proof rechecked by writeJson immediately before rename. */
  isCurrent?: () => boolean;
}

function versionsDir(uid: string): string {
  const root = process.env.COGSEED_WORKSPACE_ROOT
    || path.dirname(path.dirname(userLocalRoot(uid)));
  return path.join(root, uid, 'local', 'skills', 'versions');
}

function legacyVersionsDir(uid: string): string {
  const root = process.env.COGSEED_WORKSPACE_ROOT
    || path.dirname(path.dirname(userLocalRoot(uid)));
  return path.join(root, uid, 'local', 'kstar', 'versions');
}

export function skillVersionsPath(uid: string, skillId: string): string {
  if (!safeId(uid) || !safeId(skillId)) throw new Error('invalid skill version path');
  return path.join(versionsDir(uid), `${skillId}.json`);
}

function legacyVersionsPath(uid: string, skillId: string): string {
  return path.join(legacyVersionsDir(uid), `${skillId}.json`);
}

function asLegacyRecord(row: unknown, index: number): SkillVersionRecord | null {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const item = row as Record<string, unknown>;
  if (typeof item.version !== 'string' || typeof item.at !== 'string') return null;
  const content = typeof item.content === 'string' ? item.content : undefined;
  return {
    revisionId: typeof item.revisionId === 'string' ? item.revisionId : `legacy-${index}-${item.version}`,
    version: item.version,
    at: item.at,
    ...(typeof item.note === 'string' ? { note: item.note } : {}),
    ...(typeof item.runId === 'string' ? { runId: item.runId } : {}),
    ...(content !== undefined ? { content } : {}),
    operation: 'migration',
    source: { kind: 'migration', ...(typeof item.runId === 'string' ? { runId: item.runId } : {}) },
    security: { outcome: 'unknown', findingCount: 0 },
    rollbackScope: 'skill_md_only',
    canRollback: content !== undefined,
  };
}

function asV2Record(row: unknown): SkillVersionRecord | null {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const item = row as Record<string, unknown>;
  if (item.schemaVersion !== 2 || typeof item.revisionId !== 'string'
    || typeof item.version !== 'string' || typeof item.at !== 'string') return null;
  let snapshot: ReturnType<typeof snapshotSkillFiles> | undefined;
  try {
    snapshot = Array.isArray(item.files) ? snapshotSkillFiles(item.files as SkillSnapshotFile[]) : undefined;
  } catch {
    return null;
  }
  const files = snapshot?.files;
  const content = typeof item.content === 'string' ? item.content : undefined;
  const source = item.source && typeof item.source === 'object' && !Array.isArray(item.source)
    ? item.source as SkillVersionSource
    : { kind: 'migration' as const };
  // Malformed new snapshots must not disappear through record filtering and
  // silently select another/legacy version. Historical absence remains readable.
  const candidateSource = normalizeSkillCandidateSourceSnapshot(source);
  const security = item.security && typeof item.security === 'object' && !Array.isArray(item.security)
    ? item.security as SkillVersionSecurity
    : { outcome: 'unknown' as const, findingCount: 0 };
  return {
    schemaVersion: 2,
    revisionId: item.revisionId,
    version: item.version,
    ...(typeof item.parentRevisionId === 'string' ? { parentRevisionId: item.parentRevisionId } : {}),
    at: item.at,
    ...(typeof item.note === 'string' ? { note: item.note } : {}),
    ...(typeof item.runId === 'string' ? { runId: item.runId } : {}),
    operation: typeof item.operation === 'string' ? item.operation as SkillVersionOperation : 'migration',
    ...(snapshot ? { files: snapshot.files, manifestHash: snapshot.manifestHash } : {}),
    ...(typeof item.treeOwnershipHash === 'string' ? { treeOwnershipHash: item.treeOwnershipHash } : {}),
    ...(content !== undefined ? { content } : {}),
    source: { ...source, ...(candidateSource || {}) },
    security,
    rollbackScope: files ? 'full_tree' : 'skill_md_only',
    canRollback: files !== undefined || content !== undefined,
  };
}

async function readJsonFile(file: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined;
    return undefined;
  }
}

async function readEnvelopeUnlocked(uid: string, skillId: string): Promise<SkillVersionEnvelope> {
  const current = await readJsonFile(skillVersionsPath(uid, skillId));
  if (current && typeof current === 'object' && !Array.isArray(current)) {
    const raw = current as Record<string, unknown>;
    if (raw.schemaVersion === 2 && raw.skillId === skillId && Array.isArray(raw.records)) {
      const records = raw.records.map(asV2Record).filter((row): row is SkillVersionRecord => !!row);
      return {
        schemaVersion: 2,
        skillId,
        ...(typeof raw.currentRevisionId === 'string' ? { currentRevisionId: raw.currentRevisionId } : {}),
        records,
        ...(raw.retirement && typeof raw.retirement === 'object' && !Array.isArray(raw.retirement)
          ? { retirement: raw.retirement as NonNullable<SkillVersionEnvelope['retirement']> }
          : {}),
      };
    }
  }
  const loadedFromCurrent = Array.isArray(current);
  const legacyCurrent = loadedFromCurrent ? current : await readJsonFile(legacyVersionsPath(uid, skillId));
  const records = Array.isArray(legacyCurrent)
    ? legacyCurrent.map(asLegacyRecord).filter((row): row is SkillVersionRecord => !!row)
    : [];
  return { schemaVersion: 2, skillId, records, legacy: true };
}

export async function readSkillVersionEnvelope(uid: string, skillId: string): Promise<SkillVersionEnvelope> {
  return readEnvelopeUnlocked(uid, skillId);
}

export async function writeSkillVersionEnvelope(
  uid: string,
  skillId: string,
  envelope: SkillVersionEnvelope,
): Promise<void> {
  const file = skillVersionsPath(uid, skillId);
  await fileEditLock(file).runExclusive(() => writeJson(file, envelope));
}

/** Stamp an actual archived creation without replacing later version history. */
export async function markSkillVersionRetired(uid: string, skillId: string,
  retirement: NonNullable<SkillVersionEnvelope['retirement']> & { revisionId: string }): Promise<boolean> {
  const file = skillVersionsPath(uid, skillId);
  return fileEditLock(file).runExclusive(async () => {
    const envelope = await readEnvelopeUnlocked(uid, skillId);
    if (envelope.currentRevisionId !== retirement.revisionId) return false;
    await writeJson(file, { ...envelope, retirement });
    return true;
  });
}

export async function listSkillVersions(uid: string, skillId: string): Promise<SkillVersionRecord[]> {
  const envelope = await readEnvelopeUnlocked(uid, skillId);
  return envelope.records;
}

export async function readSkillVersion(
  uid: string,
  skillId: string,
  revisionOrVersion: string,
): Promise<SkillVersionRecord | undefined> {
  const records = await listSkillVersions(uid, skillId);
  return records.find((record) => record.revisionId === revisionOrVersion)
    || records.find((record) => record.version === revisionOrVersion);
}

/** Asynchronous sibling of readCurrentSkillVersionSync for normal callers. */
export async function readCurrentSkillVersionForUser(uid: string, skillId: string): Promise<{
  version: string;
  revisionId?: string;
  manifestHash?: string;
}> {
  try {
    const envelope = await readSkillVersionEnvelope(uid, skillId);
    const current = envelope.records.find((record) => record.revisionId === envelope.currentRevisionId)
      || envelope.records[0];
    if (!current) return { version: '' };
    return {
      version: current.version || '',
      ...(current.revisionId ? { revisionId: current.revisionId } : {}),
      ...(current.manifestHash ? { manifestHash: current.manifestHash } : {}),
    };
  } catch {
    return { version: '' };
  }
}

/** Synchronous read for signal/metric call sites that cannot await. */
export function readCurrentSkillVersionSync(uid: string, skillId: string): {
  version: string;
  revisionId?: string;
  manifestHash?: string;
} {
  try {
    if (!safeId(uid) || !safeId(skillId)) return { version: '' };
    const raw = fsSync.readFileSync(skillVersionsPath(uid, skillId), 'utf8');
    const envelope = JSON.parse(raw) as SkillVersionEnvelope;
    const current = envelope.records.find((record) => record.revisionId === envelope.currentRevisionId)
      || envelope.records[0];
    if (!current) return { version: '' };
    return {
      version: current.version || '',
      ...(current.revisionId ? { revisionId: current.revisionId } : {}),
      ...(current.manifestHash ? { manifestHash: current.manifestHash } : {}),
    };
  } catch {
    return { version: '' };
  }
}

export function nextVersion(records: SkillVersionRecord[]): string {  const highest = records.reduce((max, record) => {
    const value = /^[0-9]+$/.test(record.version) ? Number(record.version) : 0;
    return Number.isSafeInteger(value) ? Math.max(max, value) : max;
  }, 0);
  return String(highest + 1);
}

export async function appendFullSkillVersion(
  uid: string,
  skillId: string,
  entry: AppendFullSkillVersionInput,
): Promise<SkillVersionRecord> {
  const file = skillVersionsPath(uid, skillId);
  return fileEditLock(file).runExclusive(async () => {
    const envelope = await readEnvelopeUnlocked(uid, skillId);
    if (entry.expectedCurrentRevisionId !== undefined
      && (envelope.currentRevisionId ?? null) !== entry.expectedCurrentRevisionId) {
      throw new Error('skill version changed');
    }
    const candidateSource = normalizeSkillCandidateSourceSnapshot(entry.source);
    if (entry.operation === 'install' && entry.source.evolutionMode === 'kstar' && entry.source.evolutionPhase === 'promotion' && !candidateSource)
      throw new Error('new KSTAR skill version requires original candidate source contract');
    const snapshot = snapshotSkillFiles(entry.files);
    const version = entry.version || nextVersion(envelope.records);
    if (envelope.records.some((record) => record.version === version)) {
      throw new Error('skill version already exists');
    }
    const record: SkillVersionRecord = {
      schemaVersion: 2,
      revisionId: randomUUID(),
      version,
      ...(envelope.currentRevisionId ? { parentRevisionId: envelope.currentRevisionId } : {}),
      at: new Date().toISOString(),
      ...(entry.note ? { note: entry.note } : {}),
      operation: entry.operation,
      files: snapshot.files,
      manifestHash: snapshot.manifestHash,
      ...(entry.treeOwnershipHash ? { treeOwnershipHash: entry.treeOwnershipHash } : {}),
      source: structuredClone({ ...entry.source, ...(candidateSource || {}) }),
      security: entry.security,
      rollbackScope: 'full_tree',
      canRollback: true,
    };
    const next: SkillVersionEnvelope = {
      schemaVersion: 2,
      skillId,
      currentRevisionId: record.revisionId,
      records: [record, ...envelope.records],
    };
    await writeJson(file, next, entry.isCurrent);
    return record;
  });
}

/** Compatibility writer for older callers. New production mutations must use
 * appendFullSkillVersion so rollback never pretends a SKILL.md-only record is
 * a complete tree snapshot. */
export async function appendSkillVersion(
  uid: string,
  skillId: string,
  entry: { version: string; note?: string; runId?: string; content?: string },
): Promise<SkillVersionRecord[]> {
  const file = skillVersionsPath(uid, skillId);
  return fileEditLock(file).runExclusive(async () => {
    const envelope = await readEnvelopeUnlocked(uid, skillId);
    const content = typeof entry.content === 'string' ? entry.content : undefined;
    const record: SkillVersionRecord = {
      revisionId: randomUUID(),
      version: entry.version,
      at: new Date().toISOString(),
      ...(entry.note ? { note: entry.note } : {}),
      ...(entry.runId ? { runId: entry.runId } : {}),
      ...(content !== undefined ? { content } : {}),
      operation: 'migration',
      source: { kind: 'migration', ...(entry.runId ? { runId: entry.runId } : {}) },
      security: { outcome: 'unknown', findingCount: 0 },
      rollbackScope: 'skill_md_only',
      canRollback: content !== undefined,
    };
    const records = [record, ...envelope.records];
    // Keep this compatibility writer flat so older readers that only know the
    // pre-V2 array can still inspect the history. New production writes use
    // appendFullSkillVersion and always use the V2 envelope.
    await writeJson(file, records);
    return records;
  });
}
