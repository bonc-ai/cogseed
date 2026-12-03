/** 旧资产壳退役：把 doc.objects 里的兼容资产记录降为只含身份/元数据的别名，
 *  正文与条件从本体记录实时合成。别名继续服务历史 citation、投影、版本与授权，
 *  但不再是知识存储。 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { userCloudRoot, userLocalRoot } from '../../paths';
import { nowIso, safeId, writeTextAtomicSync } from '../../storage';
import { loadCognitionStoreSync, editCognitionDocument } from '../cognition_kernel/store';
import { withCognitionTransition } from '../cognition_bridge';
import { commitOntologyCommand, readOntologyDocument } from './ontology/service';
import {
  legacyAssetAliasFor,
  legacyAssetAliasFromRecord,
  legacyAssetAliasToAssetRecord,
  objectToAssetRecord,
  resolveKnowledgeTarget,
  type LegacyAssetAlias,
} from './object-compat';
import { ontologyRecordIdFromRefs, resolveOntologyRecordGuidance } from './ontology/record-guidance';
import type { CognitionStoreDocument } from '../cognition_kernel/object-model';
import type { RecallAbilityAssetRecord } from '../recall/candidate-service';

export const LEGACY_ASSET_SHELL_RETIREMENT_VERSION = 1;

export interface LegacyAssetShellRetirementReport {
  at: string;
  uid: string;
  dryRun: boolean;
  alreadyRetired: boolean;
  backupDir?: string;
  retiredObjectIds: string[];
  aliasIds: string[];
  conditionRecordIds: string[];
  skipped: string[];
  errors: string[];
}

export interface LegacyAssetShellRetirementVerifyResult {
  ok: boolean;
  backupDir?: string;
  checked: number;
  differences: string[];
  errors: string[];
}

export interface LegacyAssetShellRollbackResult {
  ok: boolean;
  restoredFrom?: string;
  errors: string[];
}

export function legacyAssetShellMarkerPath(uid: string): string {
  return path.join(userLocalRoot(uid), 'migrations', `legacy-asset-shell-retirement-v${LEGACY_ASSET_SHELL_RETIREMENT_VERSION}.json`);
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function assertUid(uid: string): void {
  if (!safeId(uid)) throw new Error('invalid uid');
}

function candidateObjectIds(doc: CognitionStoreDocument): string[] {
  const c = doc.compatibility;
  const ids = new Set<string>([
    ...(c?.assetRetirement?.retiredIds ?? []),
    ...(c?.twoHomes?.migratedAssetIds ?? []),
  ]);
  for (const [id, object] of Object.entries(doc.objects ?? {})) {
    if (object.assetType && Array.isArray(object.ontologyRefs) && object.ontologyRefs.length) ids.add(id);
  }
  return [...ids].filter((id) => Boolean(doc.objects[id]));
}

function buildAliases(
  uid: string,
  doc: CognitionStoreDocument,
): { aliases: Record<string, LegacyAssetAlias>; objectIds: string[]; skipped: string[]; errors: string[] } {
  const aliases: Record<string, LegacyAssetAlias> = {};
  const objectIds: string[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];
  for (const id of candidateObjectIds(doc)) {
    const object = doc.objects[id];
    if (!object) continue;
    const record = objectToAssetRecord(uid, object) as RecallAbilityAssetRecord;
    const recordId = ontologyRecordIdFromRefs(record.ontologyRefs);
    if (!recordId) {
      skipped.push(id);
      continue;
    }
    const alias = legacyAssetAliasFromRecord(record, recordId);
    if (!alias) {
      errors.push(`${id}: missing ontology refs`);
      continue;
    }
    const view = legacyAssetAliasToAssetRecord(uid, alias, doc);
    if (!view || !view.statement.trim()) {
      errors.push(`${id}: ontology record has no injectable body`);
      continue;
    }
    if (record.standingPreferenceAuthority) {
      const guidance = resolveOntologyRecordGuidance(doc.ontology?.records, record.ontologyRefs);
      if (!guidance) {
        errors.push(`${id}: standing preference record missing`);
        continue;
      }
    }
    aliases[id] = alias;
    objectIds.push(id);
  }
  return { aliases, objectIds, skipped, errors };
}

function buildConditionBackfill(uid: string, doc: CognitionStoreDocument): Array<{
  recordId: string;
  expectedVersion: number;
  patch: Record<string, unknown>;
}> {
  const actions: Array<{ recordId: string; expectedVersion: number; patch: Record<string, unknown> }> = [];
  for (const id of candidateObjectIds(doc)) {
    const object = doc.objects[id];
    if (!object) continue;
    const record = objectToAssetRecord(uid, object) as RecallAbilityAssetRecord;
    const recordId = ontologyRecordIdFromRefs(record.ontologyRefs);
    const ontologyRecord = recordId ? doc.ontology?.records[recordId] : undefined;
    if (!recordId || ontologyRecord?.kind !== 'rule') continue;
    const patch: Record<string, unknown> = {};
    if (!ontologyRecord.applicableWhen?.length && record.applicableWhen?.length) {
      patch.applicableWhen = [...record.applicableWhen];
    }
    if (!ontologyRecord.forbiddenWhen?.length && record.forbiddenWhen?.length) {
      patch.forbiddenWhen = [...record.forbiddenWhen];
    }
    if (Object.keys(patch).length) {
      actions.push({ recordId, expectedVersion: ontologyRecord.version, patch });
    }
  }
  return actions;
}

export async function retireLegacyAssetShells(
  uid: string,
  options: { dryRun: boolean },
): Promise<LegacyAssetShellRetirementReport> {
  assertUid(uid);
  const report: LegacyAssetShellRetirementReport = {
    at: nowIso(), uid, dryRun: options.dryRun, alreadyRetired: false,
    retiredObjectIds: [], aliasIds: [], conditionRecordIds: [], skipped: [], errors: [],
  };
  const initial = loadCognitionStoreSync(uid);
  report.alreadyRetired = Boolean(initial.compatibility?.assetShellRetirement);
  const conditions = buildConditionBackfill(uid, initial);
  report.conditionRecordIds = conditions.map((row) => row.recordId);
  const { aliases, objectIds, skipped, errors } = buildAliases(uid, initial);
  report.retiredObjectIds = objectIds;
  report.aliasIds = objectIds;
  report.skipped = skipped;
  report.errors = errors;
  if (report.alreadyRetired || options.dryRun) return report;
  if (report.errors.length) return report;
  if (!objectIds.length) return report;

  const backupDir = path.join(userCloudRoot(uid), `cognition-asset-shell-retirement-backup-${stamp()}`);
  for (const rel of ['cognition/cognition-store.json', 'cognition/asset-versions', 'cognition/asset-audit']) {
    const src = path.join(userCloudRoot(uid), rel);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(backupDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(src, dest, { recursive: true, force: true });
  }
  report.backupDir = backupDir;

  try {
    if (conditions.length) {
      const current = readOntologyDocument(uid);
      await commitOntologyCommand(uid, {
        commandId: `legacy-asset-shell-conditions-${stamp()}`,
        expectedRevision: current.revision,
        actions: conditions.map((row) => ({
          intent: 'update',
          recordId: row.recordId,
          expectedVersion: row.expectedVersion,
          patch: row.patch,
          sourceLabel: '旧资产壳退役：条件归位',
        })),
      }, { kind: 'legacy', recordId: 'legacy-asset-shell-retirement', label: '旧资产壳退役' });
    }
    const doc = loadCognitionStoreSync(uid);
    const rebuilt = buildAliases(uid, doc);
    if (rebuilt.errors.length) {
      report.errors.push(...rebuilt.errors);
      return report;
    }
    await withCognitionTransition(uid, async () => {
      await editCognitionDocument(uid, (draft) => {
        const c = draft.compatibility;
        if (!c) throw new Error('missing cognition compatibility state');
        c.assetAliases = { ...(c.assetAliases ?? {}), ...rebuilt.aliases };
        c.assetShellRetirement = {
          version: LEGACY_ASSET_SHELL_RETIREMENT_VERSION,
          at: nowIso(),
          backupDir,
          retiredObjectIds: rebuilt.objectIds,
          aliasIds: rebuilt.objectIds,
        };
        for (const id of rebuilt.objectIds) delete draft.objects[id];
        draft.updatedAt = nowIso();
      }, { skipVersionJournal: true });
    });
    writeTextAtomicSync(legacyAssetShellMarkerPath(uid), JSON.stringify({
      version: LEGACY_ASSET_SHELL_RETIREMENT_VERSION,
      at: nowIso(),
      backupDir,
      retiredObjectIds: rebuilt.objectIds,
      aliasIds: rebuilt.objectIds,
      conditionRecordIds: report.conditionRecordIds,
    }, null, 2) + '\n');
  } catch (error) {
    report.errors.push((error as Error).message);
  }
  return report;
}

function readVersionLines(file: string): number {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).length;
  } catch {
    return 0;
  }
}

export async function verifyLegacyAssetShellRetirement(uid: string): Promise<LegacyAssetShellRetirementVerifyResult> {
  assertUid(uid);
  const result: LegacyAssetShellRetirementVerifyResult = { ok: false, checked: 0, differences: [], errors: [] };
  const doc = loadCognitionStoreSync(uid);
  const marker = doc.compatibility?.assetShellRetirement;
  if (!marker) {
    result.errors.push('shell retirement marker missing');
    return result;
  }
  result.backupDir = marker.backupDir;
  if (!marker.backupDir || !fs.existsSync(path.join(marker.backupDir, 'cognition/cognition-store.json'))) {
    result.errors.push('shell retirement backup missing');
  }
  for (const id of marker.aliasIds) {
    result.checked += 1;
    if (doc.objects[id]) {
      result.differences.push(`${id}: compatibility object still present`);
      continue;
    }
    const alias = legacyAssetAliasFor(doc, id);
    if (!alias) {
      result.differences.push(`${id}: alias missing`);
      continue;
    }
    const record = doc.ontology?.records?.[alias.recordId];
    if (!record || record.kind === 'module') {
      result.differences.push(`${id}: ontology record ${alias.recordId} missing`);
      continue;
    }
    const view = legacyAssetAliasToAssetRecord(uid, alias, doc);
    if (!view || !view.statement.trim()) {
      result.differences.push(`${id}: synthesized body empty`);
      continue;
    }
    const guidance = resolveOntologyRecordGuidance(doc.ontology?.records, alias.ontologyRefs);
    if (!guidance || guidance.recordId !== alias.recordId) {
      result.differences.push(`${id}: guidance does not resolve to ${alias.recordId}`);
    }
    const target = resolveKnowledgeTarget(uid, id);
    if (!target || target.home !== 'ontology' || target.recordId !== alias.recordId) {
      result.differences.push(`${id}: citation target does not resolve to ontology record`);
    }
    const versionFile = path.join(userCloudRoot(uid), 'cognition', 'asset-versions', `${id}.jsonl`);
    if (fs.existsSync(versionFile) && readVersionLines(versionFile) === 0) {
      result.differences.push(`${id}: version ledger is empty`);
    }
  }
  result.ok = result.differences.length === 0 && result.errors.length === 0;
  return result;
}

export async function rollbackLegacyAssetShellRetirement(
  uid: string,
  backupDir: string,
): Promise<LegacyAssetShellRollbackResult> {
  assertUid(uid);
  const result: LegacyAssetShellRollbackResult = { ok: false, errors: [] };
  const source = path.resolve(backupDir || '');
  if (!backupDir || !fs.existsSync(path.join(source, 'cognition/cognition-store.json'))) {
    result.errors.push('backup dir not found');
    return result;
  }
  try {
    const dest = path.join(userCloudRoot(uid), 'cognition');
    fs.mkdirSync(dest, { recursive: true });
    fs.copyFileSync(path.join(source, 'cognition/cognition-store.json'), path.join(dest, 'cognition-store.json'));
    for (const rel of ['asset-versions', 'asset-audit']) {
      const src = path.join(source, 'cognition', rel);
      if (!fs.existsSync(src)) continue;
      const target = path.join(dest, rel);
      fs.rmSync(target, { recursive: true, force: true });
      fs.cpSync(src, target, { recursive: true, force: true });
    }
    fs.rmSync(legacyAssetShellMarkerPath(uid), { force: true });
    result.ok = true;
    result.restoredFrom = source;
  } catch (error) {
    result.errors.push((error as Error).message);
  }
  return result;
}
