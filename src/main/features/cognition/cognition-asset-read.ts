/** 旧读口名保留给仍按资产形状消费的运行时代码；数据只来自本体与 SKILL。 */
import { isDeepStrictEqual } from 'node:util';
import { safeId } from '../../storage';
import {
  knowledgeActiveVersion,
  listKnowledgeRecords,
  listKnowledgeVersions,
  readKnowledgeRecord,
  readKnowledgeVersion,
} from './knowledge-service';
import type { RecallAbilityAssetRecord } from '../recall/candidate-service';

export type CognitionAssetVersionSnapshotRecord = Pick<
  RecallAbilityAssetRecord,
  | 'title' | 'statement' | 'value' | 'type' | 'contentCategory' | 'scope' | 'scopePolicy' | 'access' | 'evidenceRefs'
  | 'status' | 'maturity' | 'version' | 'learningSignal' | 'learningProvenance'
  | 'ontologyRefs' | 'relations' | 'derivedFrom'
  | 'applicableWhen' | 'forbiddenWhen' | 'sourceSessionIds'
  | 'standingPreferenceAuthority' | 'userEditDecision'
>;

export interface CognitionAssetVersionSnapshot {
  version: string;
  at: string;
  snapshot: CognitionAssetVersionSnapshotRecord;
}

export function listCognitionAssetRecords(userId: string): Promise<RecallAbilityAssetRecord[]> {
  return listKnowledgeRecords(userId);
}

export function readCognitionAssetRecord(userId: string, assetId: string): Promise<RecallAbilityAssetRecord> {
  return readKnowledgeRecord(userId, assetId);
}

export function cognitionAssetActiveVersion(
  asset: Pick<RecallAbilityAssetRecord, 'activeVersion' | 'version'>,
): string {
  return knowledgeActiveVersion(asset);
}

export async function readCognitionAssetVersionSnapshot(
  userId: string,
  assetId: string,
  version: string,
): Promise<CognitionAssetVersionSnapshot['snapshot'] | null> {
  if (!safeId(userId) || !assetId || typeof version !== 'string' || !version.trim()) {
    throw new Error('invalid cognition asset version reference');
  }
  return (await readKnowledgeVersion(userId, assetId, version))?.snapshot ?? null;
}

export async function listCognitionAssetVersionSnapshots(
  userId: string,
  assetId: string,
): Promise<CognitionAssetVersionSnapshot[]> {
  return (await listKnowledgeVersions(userId, assetId)).map(({ version, at, snapshot }) => ({ version, at, snapshot }));
}

export function assertUnambiguousCognitionAssetVersions(
  rows: CognitionAssetVersionSnapshot[],
): CognitionAssetVersionSnapshot[] {
  for (const version of new Set(rows.map(row => row.version))) {
    const matches = rows.filter(row => row.version === version);
    if (matches.some(row => !isDeepStrictEqual(row.snapshot, matches[0].snapshot))) {
      throw new Error('ambiguous asset version snapshot conflict');
    }
  }
  return rows;
}
