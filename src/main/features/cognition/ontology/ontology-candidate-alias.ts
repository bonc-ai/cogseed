/** 本体候选确认后的管理别名：只存身份、类型、范围、证据与链接，
 *  正文/条件由本体记录实时合成。这样新本体知识仍可进入 recall 选择、
 *  citation 与投影，但不会重新引入第二份知识正文。 */
import { createHash } from 'node:crypto';

import type { CognitionStoreDocument } from '../../cognition_kernel/object-model';
import type { OntologyDocument, OntologyRecord } from './model';
import type { RecallCandidateRecord } from '../../recall/candidate-service';

function aliasIdFor(candidate: RecallCandidateRecord): string {
  return `aa-${createHash('sha256').update(`${candidate.id}\n${candidate.reviewDecisionId || candidate.id}`).digest('hex').slice(0, 24)}`;
}

type KnowledgeRecord = Extract<OntologyRecord, { kind: 'rule' }> | Extract<OntologyRecord, { kind: 'assertion' }>;

function isKnowledgeRecord(record: OntologyRecord): record is KnowledgeRecord {
  return record.kind === 'rule' || record.kind === 'assertion';
}

export function attachOntologyCandidateAlias(
  store: Pick<CognitionStoreDocument, 'compatibility'>,
  candidate: RecallCandidateRecord,
  changedIds: readonly string[],
  document: OntologyDocument,
  actor: 'user' | 'system',
): string | undefined {
  const compatibility = store.compatibility;
  if (!compatibility) return undefined;
  const records = changedIds
    .map((id) => document.records[id])
    .filter((record): record is KnowledgeRecord => Boolean(record) && isKnowledgeRecord(record));
  if (!records.length) return undefined;
  const primary = records.find((record) => record.kind === 'rule') ?? records[0];
  const id = aliasIdFor(candidate);
  const now = new Date().toISOString();
  compatibility.assetAliases = compatibility.assetAliases ?? {};
  compatibility.assetAliases[id] = {
    schemaVersion: 2,
    ownerId: candidate.ownerId,
    id,
    candidateId: candidate.id,
    reviewDecisionId: candidate.reviewDecisionId ?? '',
    type: candidate.suggestedType,
    title: candidate.summary || primary.id,
    scope: candidate.suggestedScope,
    ...(candidate.scopePolicy ? { scopePolicy: candidate.scopePolicy } : {}),
    ...(candidate.spaceId ? { spaceId: candidate.spaceId } : {}),
    ...(candidate.contentCategory ? { contentCategory: candidate.contentCategory } : {}),
    status: 'active',
    version: '1',
    activeVersion: '1',
    lifecycleStatus: actor === 'system' ? 'automatically_extracted_unverified' : 'user_confirmed_unverified',
    maturity: 'bud',
    evidenceRefs: candidate.evidenceRefs,
    origin: 'import',
    createdAt: candidate.createdAt || now,
    updatedAt: now,
    recordId: primary.id,
    ontologyRefs: records.map((record) => ({
      groupId: record.moduleId,
      moduleId: record.moduleId,
      recordId: record.id,
      versionPolicy: 'current',
    })),
    legacyAlias: true,
  };
  return id;
}
