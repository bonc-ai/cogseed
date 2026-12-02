/** Two-home retirement. Verify bodies, pointers and every historical row before
 * compatibility cutover; physical cleanup needs a fresh inventory-bound receipt.
 * Sources and original backup stay intact on failure. Existing lease/transition
 * and migration journal own serialization and retry; no marker grants deletion.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { userCloudRoot, userLocalRoot, userSkillsDir } from '../../paths';
import { nowIso, safeId, writeTextAtomicSync } from '../../storage';
import { loadCognitionStoreSync, editCognitionDocument, cognitionStorePath } from '../cognition_kernel/store';
import { withCognitionTransition } from '../cognition_bridge';
import { assetRecordToObjectFields } from './object-compat';
import { parseAbilityAssetVersion } from '../recall/asset-service';
import { pendingAssetVersions } from '../recall/asset-version-journal';
import type { RecallAbilityAssetRecord } from '../recall/candidate-service';
import type { RecallJsonRecord } from '../recall/types';
import type { CognitionStoreDocument } from '../cognition_kernel/object-model';
import { twoHomesSkillMd, templateSkillSlug } from './two-homes-migration';
import { assertSkillTarget, readAssetHistory, mergeAssetHistory, readMigrationJson, acquireAssetMigrationLease } from './asset-migration-integrity';
import { appendMigrationJournalEntry, createMigrationPhaseEntry, readMigrationJournal } from '../cogseed_backend/migration-journal';

export const ASSET_RETIREMENT_VERSION = 1;
type Inventory = Record<string, { bytes: number; sha256: string } | null>;
interface AssetBaseline {
  version: 2; uid: string;
  records: Record<string, RecallAbilityAssetRecord>;
  histories: Record<string, RecallJsonRecord[]>;
  sourceInventory: Inventory;
}
export interface AssetRetirementReport {
  at: string; uid: string; dryRun: boolean; alreadyRetired: boolean; backupDir?: string;
  retired: string[]; skills: string[]; objects: string[]; missing: string[];
  versionLines: Record<string, number>; auditLines: Record<string, number>;
  differences: string[]; errors: string[];
}
function assertUid(uid: string): void { if (!safeId(uid)) throw new Error('invalid uid'); }
function stamp(): string { return new Date().toISOString().replace(/[:.]/g, '-'); }
export function assetRetirementMarkerPath(uid: string): string {
  return path.join(userLocalRoot(uid), 'migrations', `cognition-asset-retirement-v${ASSET_RETIREMENT_VERSION}.json`);
}
export function findLatestRetirementBackup(uid: string): string | undefined {
  try {
    const names = fs.readdirSync(userCloudRoot(uid)).filter(n => n.startsWith('cognition-asset-retirement-backup-')).sort().reverse();
    return names.length ? path.join(userCloudRoot(uid), names[0]) : undefined;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true }); writeTextAtomicSync(file, JSON.stringify(value, null, 2) + '\n');
}
function copyTree(src: string, dest: string): void {
  try { fs.lstatSync(src); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.cpSync(src, dest, { recursive: true, force: false, errorOnExist: true });
}
function sourceTargets(uid: string): string[] {
  return [path.join(userCloudRoot(uid), 'recall', 'records', 'ability-assets'),
    ...['versions', 'audit'].map(kind => path.join(userCloudRoot(uid), 'recall', 'jsonl', `ability-asset-${kind}`)),
    path.join(userCloudRoot(uid), 'cognition', 'assets.json')];
}
function historyPath(uid: string, key: string, old = false): string {
  const [kind, id] = key.split('/');
  if (!['versions', 'audit'].includes(kind) || !safeId(id) || key.split('/').length !== 2) throw new Error('invalid asset history key');
  return old ? path.join(userCloudRoot(uid), 'recall', 'jsonl', `ability-asset-${kind}`, `${id}.jsonl`)
    : path.join(userCloudRoot(uid), 'cognition', `asset-${kind}`, `${id}.jsonl`);
}
/** Full recursive byte inventory, including absent roots. Symlinks and unknown
 * filesystem states are unresolved, never silently treated as an empty source. */
function inventory(paths: string[]): Inventory {
  const out: Inventory = {};
  const visit = (file: string): void => {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { out[file] = null; return; } throw error; }
    if (stat.isSymbolicLink()) throw new Error(`unsupported migration symlink: ${file}`);
    if (stat.isDirectory()) {
      out[file + path.sep] = null;
      for (const name of fs.readdirSync(file).sort()) visit(path.join(file, name));
    } else if (stat.isFile()) {
      const bytes = fs.readFileSync(file); out[file] = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    } else throw new Error(`unsupported migration file: ${file}`);
  };
  for (const file of paths) visit(file);
  return out;
}
function historyKeys(uid: string): string[] {
  const keys = new Set<string>();
  for (const kind of ['versions', 'audit']) for (const old of [true, false]) {
    const dir = path.dirname(historyPath(uid, `${kind}/inventory`, old));
    let names: string[];
    try { names = fs.readdirSync(dir); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    for (const name of names) {
      if (!name.endsWith('.jsonl') || !safeId(name.slice(0, -6))) throw new Error(`unsupported asset history file: ${name}`);
      keys.add(`${kind}/${name.slice(0, -6)}`);
    }
  }
  return [...keys].sort();
}
/** Validate with the production domain reader but retain the original rows.
 * Its read-time normalization must never synthesize fields in migrated history.
 * Audit has its own optional shape and only needs the common envelope checks. */
function validateHistory(key: string, rows: RecallJsonRecord[]): RecallJsonRecord[] {
  if (key.startsWith('versions/')) for (const row of rows) {
    parseAbilityAssetVersion(row);
    if (row.assetId !== key.slice('versions/'.length)) throw new Error(`asset version stream identity mismatch: ${key}`);
  }
  return rows;
}
function readRetirementHistory(uid: string, key: string, old = false): RecallJsonRecord[] {
  return validateHistory(key, readAssetHistory(uid, historyPath(uid, key, old)));
}
/** The atomic source journal is required history even before JSONL append.
 * Retiring a SKILL removes its recovery owner: preserve every actual row first.
 * Validate the journal and domain without normalizing or replacing stored fields. */
function pendingHistories(uid: string, records: AssetBaseline['records']): AssetBaseline['histories'] {
  const histories: AssetBaseline['histories'] = {};
  for (const [id, record] of Object.entries(records)) {
    const rows = pendingAssetVersions(record as unknown as RecallJsonRecord);
    if (!rows.length) continue;
    const key = `versions/${id}`;
    historyPath(uid, key);
    for (const row of rows) if (!safeId(row.id) || row.ownerId !== uid
      || !Number.isInteger(row.schemaVersion) || row.schemaVersion < 1 || row.schemaVersion > 2)
      throw new Error(`unresolved pending asset history identity/schema/owner: ${id}`);
    histories[key] = mergeAssetHistory(validateHistory(key, rows));
  }
  return histories;
}
function readBaseline(uid: string, file: string): AssetBaseline {
  const baseline = readMigrationJson(file) as AssetBaseline | undefined;
  if (!baseline || baseline.version !== 2 || baseline.uid !== uid || !baseline.records || !baseline.histories || !baseline.sourceInventory)
    throw new Error('unresolved retirement baseline; original inventory required');
  for (const [key, rows] of Object.entries(baseline.histories)) { historyPath(uid, key); validateHistory(key, rows); }
  return baseline;
}
function validateSources(uid: string, records: AssetBaseline['records']): void {
  const targets = sourceTargets(uid);
  const files = inventory(targets);
  for (const [file, stat] of Object.entries(files)) {
    if (!stat) continue;
    if (file.startsWith(targets[0] + path.sep)) {
      if (path.dirname(file) !== targets[0] || !file.endsWith('.json')) throw new Error(`unsupported source record: ${file}`);
      const row = readMigrationJson(file) as Record<string, unknown>;
      const id = path.basename(file, '.json');
      if (!row || row.ownerId !== uid || row.id !== id || !safeId(id) || ![1, 2].includes(row.schemaVersion as number)
        || !records[id] || !isDeepStrictEqual(row, records[id])) throw new Error(`unmapped source record correspondence: ${file}`);
    }
    if (file === targets[3]) {
      // This older cognition store is a separate source domain. Only a proven
      // empty, supported shape has no unmapped body. Do not invade its owner.
      const legacy = readMigrationJson(file) as { version?: number; assets?: unknown[] };
      if (!legacy || ![1, 2, 3].includes(legacy.version!) || !Array.isArray(legacy.assets) || legacy.assets.length)
        throw new Error('unresolved legacy cognition source; retirement refused');
    }
  }
  if (Object.hasOwn(files, targets[3] + path.sep)) throw new Error('unsupported legacy cognition source directory');
}
function checkTargets(uid: string, doc: CognitionStoreDocument, records: AssetBaseline['records'], allowMetadataFill: boolean): void {
  if (!doc.compatibility?.twoHomes) throw new Error('verified two-home migration required before retirement');
  for (const [id, record] of Object.entries(records)) {
    if (record.id !== id || record.ownerId !== uid || !safeId(id) || ![1, 2].includes(record.schemaVersion)) throw new Error(`unresolved asset identity: ${id}`);
    if (record.type === 'template' || record.type === 'skill_method') {
      if (!doc.compatibility.twoHomes.migratedAssetIds.includes(id)) throw new Error(`unmigrated skill: ${id}`);
      assertSkillTarget(uid, doc, record as unknown as Record<string, unknown>, templateSkillSlug(record as unknown as Record<string, unknown>), twoHomesSkillMd(record as unknown as Record<string, unknown>));
      continue;
    }
    const object = doc.objects[id];
    if (!object) throw new Error(`target object missing: ${id}`);
    const fields = assetRecordToObjectFields(record);
    // The compatibility bridge projects the active content version. The retired
    // management adapter stores the latest counter plus a separate active pointer.
    // Prove the original projection before converting that representation.
    if (allowMetadataFill) fields.version = Number(record.activeVersion ?? record.version);
    for (const [key, expected] of Object.entries(fields)) {
      const actual = (object as unknown as Record<string, unknown>)[key];
      // Old projections omitted management metadata. It may be filled from the
      // authoritative source only when absent; an existing value is never replaced.
      if (allowMetadataFill && actual === undefined && !['id', 'title', 'statement', 'version', 'status'].includes(key)) continue;
      if (!isDeepStrictEqual(actual, expected)) throw new Error(`target object correspondence mismatch: ${id}/${key}`);
    }
  }
}
function targetInventory(uid: string, baseline: AssetBaseline, baselinePath: string): Inventory {
  const skills = Object.values(baseline.records).filter(r => r.type === 'template' || r.type === 'skill_method')
    .map(r => path.join(userSkillsDir(uid), templateSkillSlug(r as unknown as Record<string, unknown>), 'SKILL.md'));
  return inventory([cognitionStorePath(uid), baselinePath, ...skills,
    ...['versions', 'audit'].map(kind => path.join(userCloudRoot(uid), 'cognition', `asset-${kind}`))]);
}
async function withRetirementOwner<T>(uid: string, work: (lease: Awaited<ReturnType<typeof acquireAssetMigrationLease>>) => Promise<T>): Promise<T> {
  return withCognitionTransition(uid, async () => {
    const lease = await acquireAssetMigrationLease(uid);
    try { await lease.assertOwned(); return await work(lease); } finally { await lease.release(); }
  });
}
async function phase(uid: string, status: 'running' | 'completed' | 'failed', details: Record<string, unknown>, kind?: 'finalize'): Promise<void> {
  await appendMigrationJournalEntry(assetRetirementMarkerPath(uid) + '.journal.json', createMigrationPhaseEntry(
    { userId: uid, sourceSessionId: 'recall-assets', targetSessionId: 'retired-assets' },
    kind ?? (status === 'running' ? 'write' : 'verify'), status, nowIso(), details));
}
export async function retireRecallAbilityAssets(uid: string, options: { dryRun: boolean }): Promise<AssetRetirementReport> {
  assertUid(uid);
  const report: AssetRetirementReport = { at: nowIso(), uid, dryRun: options.dryRun, alreadyRetired: false,
    retired: [], skills: [], objects: [], missing: [], versionLines: {}, auditLines: {}, differences: [], errors: [] };
  const work = async () => {
    let baseline: AssetBaseline | undefined;
    try {
      const doc = loadCognitionStoreSync(uid); const c = doc.compatibility;
      if (!c || c.mode !== 'unified') throw new Error('unified cognition compatibility required');
      if (c.assetRetirement) {
        report.alreadyRetired = true;
        const verified = await verifyRetirement(uid, !options.dryRun);
        report.errors.push(...verified.errors, ...verified.differences); return report;
      }
      const records = structuredClone(c.records['ability-assets']) as AssetBaseline['records'];
      if (!records) throw new Error('missing compatibility asset source');
      validateSources(uid, records);
      report.retired = Object.keys(records);
      checkTargets(uid, doc, records, true);
      const histories = pendingHistories(uid, records);
      for (const key of new Set([...Object.keys(histories), ...historyKeys(uid)]))
        histories[key] = mergeAssetHistory(readRetirementHistory(uid, key, true), readRetirementHistory(uid, key), histories[key] ?? []);
      const sourceInventory = inventory(sourceTargets(uid));
      const pendingFile = assetRetirementMarkerPath(uid) + '.pending.json';
      const pending = readMigrationJson(pendingFile) as { version: number; uid: string; backupDir: string } | undefined;
      let backupDir = pending?.backupDir;
      if (pending) {
        if (pending.version !== 2 || pending.uid !== uid || !backupDir) throw new Error('unresolved retirement pending state');
        baseline = readBaseline(uid, path.join(backupDir, 'baseline.json'));
        if (!isDeepStrictEqual(records, baseline.records) || !isDeepStrictEqual(sourceInventory, baseline.sourceInventory))
          throw new Error('retirement source inventory changed; original backup preserved');
      } else baseline = { version: 2, uid, records, histories, sourceInventory };
      for (const id of report.retired) {
        report.versionLines[id] = histories[`versions/${id}`]?.length ?? 0;
        report.auditLines[id] = histories[`audit/${id}`]?.length ?? 0;
        if (records[id].type === 'template' || records[id].type === 'skill_method') report.skills.push(templateSkillSlug(records[id] as unknown as Record<string, unknown>));
        else report.objects.push(id);
      }
      if (options.dryRun) return report;
      if (!backupDir) {
        backupDir = path.join(userCloudRoot(uid), `cognition-asset-retirement-backup-${stamp()}`);
        for (const dir of ['cognition', 'recall', 'skills']) copyTree(path.join(userCloudRoot(uid), dir), path.join(backupDir, dir));
        writeJsonAtomic(path.join(backupDir, 'baseline.json'), baseline);
        writeJsonAtomic(pendingFile, { version: 2, uid, backupDir });
      }
      report.backupDir = backupDir;
      await phase(uid, 'running', { backupDir, items: Object.fromEntries(Object.keys(histories).map(key => [key, 'pending'])) });
      // Validate all identities/collisions before the first write. A retry merges
      // against current targets and never overwrites a fresh row of the same ID.
      const planned = new Map<string, RecallJsonRecord[]>();
      for (const key of new Set([...Object.keys(baseline.histories), ...Object.keys(histories)]))
        planned.set(key, mergeAssetHistory(baseline.histories[key] ?? [], histories[key] ?? [], readRetirementHistory(uid, key)));
      for (const [key, rows] of planned) {
        const target = historyPath(uid, key); const current = readRetirementHistory(uid, key);
        if (!isDeepStrictEqual(current, rows)) {
          fs.mkdirSync(path.dirname(target), { recursive: true }); writeTextAtomicSync(target, rows.map(row => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''));
        }
        mergeAssetHistory(rows, readRetirementHistory(uid, key));
      }
      if (!isDeepStrictEqual(sourceInventory, inventory(sourceTargets(uid)))) throw new Error('source changed before retirement cutover');
      await editCognitionDocument(uid, draft => {
        if (!isDeepStrictEqual(draft.compatibility?.records['ability-assets'], records)) throw new Error('asset source changed before cutover');
        checkTargets(uid, draft, records, true);
        for (const [key, required] of planned) {
          const current = readRetirementHistory(uid, key);
          if (!isDeepStrictEqual(mergeAssetHistory(required, current), mergeAssetHistory(current)))
            throw new Error(`target history incomplete before cutover: ${key}`);
        }
        for (const record of Object.values(records)) {
          if (record.type === 'template' || record.type === 'skill_method') { delete draft.objects[record.id]; continue; }
          const object = draft.objects[record.id];
          const fields = assetRecordToObjectFields(record);
          for (const [key, value] of Object.entries(fields)) if ((object as unknown as Record<string, unknown>)[key] === undefined)
            (object as unknown as Record<string, unknown>)[key] = value;
          // Body correspondence was proved against the active projection above.
          // Retain that pointer while carrying the source's latest history counter.
          object.version = fields.version!;
          delete object.managedSource;
        }
        const compatibility = draft.compatibility!;
        compatibility.assetRetirement = { version: 1, at: nowIso(), backupDir, retiredIds: Object.keys(records) };
        delete compatibility.records['ability-assets'];
      }, { skipVersionJournal: true });
      const verified = await verifyRetirement(uid, true);
      if (!verified.ok) throw new Error([...verified.errors, ...verified.differences].join('; '));
      await phase(uid, 'completed', { backupDir, items: Object.fromEntries([...planned.keys()].map(key => [key, 'success'])) });
    } catch (error) {
      report.errors.push((error as Error).message);
      if (!options.dryRun) await phase(uid, 'failed', { errors: report.errors, retryable: true });
    }
    return report;
  };
  return options.dryRun ? withCognitionTransition(uid, work) : withRetirementOwner(uid, work);
}
export interface AssetRetirementVerifyResult { ok: boolean; backupDir?: string; checked: number; differences: string[]; errors: string[] }
/** Once a verified finalize intent was journaled, a crash/IO failure may
 * leave a subset of the original source inventory. Only exact remaining bytes
 * are retryable; extra/changed files and unexplained absence still refuse. */
async function assertRetirementSources(uid: string, baseline: AssetBaseline): Promise<void> {
  const current = inventory(sourceTargets(uid));
  if (isDeepStrictEqual(current, baseline.sourceInventory)) return;
  const journal = await readMigrationJournal(assetRetirementMarkerPath(uid) + '.journal.json');
  const authorized = journal?.scope.userId === uid && journal.scope.sourceSessionId === 'recall-assets'
    && journal.scope.targetSessionId === 'retired-assets' && journal.entries.some(entry => entry.kind === 'phase'
      && entry.phase === 'finalize' && entry.status === 'running'
      && isDeepStrictEqual(entry.details?.originalSourceInventory, baseline.sourceInventory));
  if (!authorized) throw new Error('unpublished retirement source inventory changed');
  for (const [file, stat] of Object.entries(current)) {
    // Missing roots can only be explained by the earlier verified finalize intent.
    if (stat === null && sourceTargets(uid).includes(file)) continue;
    if (!Object.hasOwn(baseline.sourceInventory, file) || !isDeepStrictEqual(stat, baseline.sourceInventory[file]))
      throw new Error('retirement retry source inventory changed');
  }
}
async function verifyRetirement(uid: string, issueReceipt: boolean): Promise<AssetRetirementVerifyResult> {
  const result: AssetRetirementVerifyResult = { ok: false, checked: 0, differences: [], errors: [] };
  try {
    const doc = loadCognitionStoreSync(uid); const marker = doc.compatibility?.assetRetirement;
    if (!marker?.backupDir) throw new Error('retirement baseline missing');
    result.backupDir = marker.backupDir;
    const baselinePath = path.join(marker.backupDir, 'baseline.json'); const baseline = readBaseline(uid, baselinePath);
    if (!isDeepStrictEqual([...marker.retiredIds].sort(), Object.keys(baseline.records).sort())) throw new Error('retirement inventory identity mismatch');
    validateSources(uid, baseline.records);
    await assertRetirementSources(uid, baseline);
    checkTargets(uid, doc, baseline.records, false);
    const pending = pendingHistories(uid, baseline.records);
    for (const key of new Set([...Object.keys(baseline.histories), ...Object.keys(pending), ...historyKeys(uid)])) {
      const old = readRetirementHistory(uid, key, true); const target = readRetirementHistory(uid, key);
      const merged = mergeAssetHistory(baseline.histories[key] ?? [], old, target, pending[key] ?? []);
      if (!isDeepStrictEqual(merged, mergeAssetHistory(target))) throw new Error(`historical rows missing or reordered: ${key}`);
    }
    if (Object.keys(doc.compatibility?.records['ability-assets'] ?? {}).length) throw new Error('compatibility asset sources still present');
    result.checked = Object.keys(baseline.records).length;
    const boundInventory = { source: inventory(sourceTargets(uid)), target: targetInventory(uid, baseline, baselinePath) };
    result.ok = true;
    if (issueReceipt) {
      const receipt = { version: 2, uid, verifiedAt: nowIso(), historyVerified: true, backupDir: marker.backupDir, inventory: boundInventory };
      writeJsonAtomic(assetRetirementMarkerPath(uid), receipt);
      writeJsonAtomic(assetRetirementMarkerPath(uid) + '.verification.json', receipt);
    }
  } catch (error) { result.errors.push((error as Error).message); }
  return result;
}
export async function verifyRecallAbilityAssetRetirement(uid: string): Promise<AssetRetirementVerifyResult> {
  assertUid(uid); return withRetirementOwner(uid, () => verifyRetirement(uid, true));
}
export interface AssetRetirementDeleteResult { ok: boolean; removed: string[]; errors: string[] }
export async function deleteRetiredAbilityAssetFiles(uid: string): Promise<AssetRetirementDeleteResult> {
  assertUid(uid);
  const result: AssetRetirementDeleteResult = { ok: false, removed: [], errors: [] };
  return withRetirementOwner(uid, async lease => {
    try {
      const file = assetRetirementMarkerPath(uid) + '.verification.json';
      const receipt = readMigrationJson(file) as { version: number; uid: string; verifiedAt: string; backupDir: string; inventory: { source: Inventory; target: Inventory } } | undefined;
      if (!receipt || receipt.version !== 2 || receipt.uid !== uid || !Number.isFinite(Date.parse(receipt.verifiedAt))
        || Date.now() - Date.parse(receipt.verifiedAt) < 0 || Date.now() - Date.parse(receipt.verifiedAt) > 300_000) throw new Error('fresh retirement verification receipt required');
      const doc = loadCognitionStoreSync(uid);
      if (receipt.backupDir !== doc.compatibility?.assetRetirement?.backupDir) throw new Error('retirement receipt baseline mismatch');
      const baselinePath = path.join(receipt.backupDir, 'baseline.json'); const baseline = readBaseline(uid, baselinePath);
      const current = () => ({ source: inventory(sourceTargets(uid)), target: targetInventory(uid, baseline, baselinePath) });
      if (!isDeepStrictEqual(receipt.inventory, current())) throw new Error('stale retirement verification receipt; inventory changed');
      const checked = await verifyRetirement(uid, false);
      if (!checked.ok) throw new Error(checked.errors.join('; '));
      // Recheck after all awaited IO. No event-loop gap between this byte check
      // and destruction. A receipt is single use even if physical cleanup fails.
      if (!isDeepStrictEqual(receipt.inventory, current())) throw new Error('retirement inventory changed during verification');
      await phase(uid, 'running', { originalSourceInventory: baseline.sourceInventory, inventory: receipt.inventory }, 'finalize');
      await lease.assertOwned();
      if (!isDeepStrictEqual(receipt.inventory, current())) throw new Error('retirement inventory changed before deletion');
      fs.unlinkSync(file);
      for (const target of sourceTargets(uid)) {
        try { fs.lstatSync(target); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
        fs.rmSync(target, { recursive: true }); result.removed.push(target);
      }
      result.ok = true;
      await phase(uid, 'completed', { removed: result.removed }, 'finalize');
    } catch (error) {
      result.errors.push((error as Error).message);
      await phase(uid, 'failed', { removed: result.removed, errors: result.errors }, 'finalize');
    }
    return result;
  });
}

export interface AssetRetirementRollbackResult {
  ok: boolean;
  restoredFrom?: string;
  errors: string[];
}

export async function rollbackRecallAbilityAssetRetirement(uid: string, backupDir: string): Promise<AssetRetirementRollbackResult> {
  assertUid(uid);
  const result: AssetRetirementRollbackResult = { ok: false, errors: [] };
  if (!backupDir || !fs.existsSync(backupDir)) { result.errors.push('backup dir not found'); return result; }
  try {
    for (const dir of ['cognition', 'recall', 'skills']) {
      const src = path.join(backupDir, dir);
      if (!fs.existsSync(src)) continue;
      const dest = path.join(userCloudRoot(uid), dir);
      fs.rmSync(dest, { recursive: true, force: true });
      fs.cpSync(src, dest, { recursive: true });
    }
    fs.rmSync(assetRetirementMarkerPath(uid), { force: true });
    result.ok = true;
    result.restoredFrom = backupDir;
  } catch (error) {
    result.errors.push((error as Error).message);
  }
  return result;
}
