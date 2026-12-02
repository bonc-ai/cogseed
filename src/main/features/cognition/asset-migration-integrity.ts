/** Shared integrity contract for the two-home asset migration only.
 * No repair, invented history, or unknown-state fallback. Only ENOENT is absence.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { userCloudRoot, userLocalRoot, userSkillsDir } from '../../paths';
import { acquireCogSeedResultDeliveryLease } from '../cogseed_backend/result-delivery-lease';
import { cogseedResultDeliveryLeaseFile } from '../cogseed_backend/paths';
import { safeId } from '../../storage';
import type { CognitionStoreDocument } from '../cognition_kernel/object-model';
import type { RecallJsonRecord } from '../recall/types';

/** Reuse the existing cross-process lease with a reserved migration identity.
 * Any pre-existing lease (including malformed/dead/old) remains unresolved;
 * this workflow never evicts it. The existing API still arbitrates creation. */
export async function acquireAssetMigrationLease(uid: string) {
  const id = 'cogseed-exec-asset-migration';
  if (readMigrationJson(cogseedResultDeliveryLeaseFile(uid, id)) !== undefined)
    throw new Error('asset migration lease busy; existing owner preserved');
  const lease = await acquireCogSeedResultDeliveryLease(uid, id, { staleAfterMs: 30_000 });
  if (!lease) throw new Error('asset migration lease busy; existing owner preserved');
  return lease;
}

export function readMigrationJson(file: string): unknown | undefined {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
export function readAssetHistory(uid: string, file: string, skipMalformedLines = false): RecallJsonRecord[] {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  if (!text) return [];
  const rows: RecallJsonRecord[] = [];
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    if (index === lines.length - 1 && line === '' && text.endsWith('\n')) continue;
    let row: RecallJsonRecord;
    try { row = JSON.parse(line); }
    catch { if (skipMalformedLines) continue; throw new Error(`${file} line ${index + 1}: invalid JSON`); }
    if (!row || typeof row !== 'object' || Array.isArray(row) || !safeId(row.id)
      || row.ownerId !== uid || !Number.isInteger(row.schemaVersion) || row.schemaVersion < 1 || row.schemaVersion > 2)
      throw new Error(`${file} line ${index + 1}: malformed asset history identity/schema/owner`);
    rows.push(row);
  }
  return rows;
}
/** Stable actual ID, never version number or row position. Inspect all rows
 * before limiting a read or writing any target. Equal duplicates are idempotent. */
export function mergeAssetHistory(...histories: RecallJsonRecord[][]): RecallJsonRecord[] {
  const rows = new Map<string, RecallJsonRecord>();
  for (const history of histories) for (const row of history) {
    const prior = rows.get(row.id);
    if (prior && !isDeepStrictEqual(prior, row)) throw new Error(`asset history identity collision: ${row.id}`);
    if (!prior) rows.set(row.id, row);
  }
  return [...rows.values()];
}
/** Routing is per-user and follows a completed verification, not a global path
 * change or legacy marker. Destructive operations additionally reverify bytes. */
export function assetHistoryMigrated(uid: string): boolean {
  const file = path.join(userLocalRoot(uid), 'migrations', 'cognition-asset-retirement-v1.json');
  const raw = readMigrationJson(file) as Record<string, unknown> | undefined;
  if (raw === undefined) return false;
  if (raw?.version === 1) return false; // historical marker supplies no proof
  const bound = raw?.inventory as { source?: unknown; target?: Record<string, { bytes: number; sha256: string }> } | undefined;
  const validObject = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value);
  const backup = typeof raw?.backupDir === 'string' ? raw.backupDir : undefined;
  const baseline = backup ? bound?.target?.[path.join(backup, 'baseline.json')] : undefined;
  const main = bound?.target?.[path.join(userCloudRoot(uid), 'cognition', 'cognition-store.json')];
  const validFile = (value: unknown) => {
    const row = value as { bytes?: unknown; sha256?: unknown } | undefined;
    return validObject(row) && typeof row?.bytes === 'number' && Number.isSafeInteger(row.bytes) && row.bytes >= 0
      && typeof row.sha256 === 'string' && /^[a-f0-9]{64}$/.test(row.sha256);
  };
  if (!raw || raw.version !== 2 || raw.uid !== uid || raw.historyVerified !== true
    || typeof raw.verifiedAt !== 'string' || !Number.isFinite(Date.parse(raw.verifiedAt))
    || !backup || path.dirname(backup) !== userCloudRoot(uid) || !path.basename(backup).startsWith('cognition-asset-retirement-backup-')
    || !validObject(bound?.source) || !validObject(bound?.target) || !validFile(baseline) || !validFile(main))
    throw new Error('unresolved asset history migration receipt');
  return true;
}

export function assertSkillReference(doc: CognitionStoreDocument, asset: Record<string, unknown>, skillId: string): void {
  const records = doc.ontology?.records ?? {};
  const ref = records[`ref-skill-${skillId}`];
  const module = records['mod-skills'];
  const version = Number(asset.activeVersion ?? asset.version);
  const aliases = Object.values(records).filter(row => row.kind === 'reference'
    && row.source.refs?.some(r => r.kind === 'asset' && r.id === asset.id));
  if (!module || module.kind !== 'module' || module.status !== 'active'
    || !ref || ref.kind !== 'reference' || ref.status !== 'active' || ref.access !== 'task'
    || ref.moduleId !== 'mod-skills' || ref.targetModuleId !== 'mod-skills' || ref.targetRecordId !== skillId
    || !Number.isSafeInteger(version) || version <= 0 || ref.versionPolicy !== 'pinned' || ref.targetVersion !== version
    || aliases.length !== 1 || aliases[0].id !== ref.id)
    throw new Error(`skill reference correspondence mismatch: ${String(asset.id)}`);
}
export function assertSkillTarget(uid: string, doc: CognitionStoreDocument, asset: Record<string, unknown>, skillId: string, expected: string): void {
  assertSkillReference(doc, asset, skillId);
  const actual = fs.readFileSync(path.join(userSkillsDir(uid), skillId, 'SKILL.md'), 'utf8');
  if (actual !== expected) throw new Error(`skill body correspondence mismatch: ${String(asset.id)}`);
}
