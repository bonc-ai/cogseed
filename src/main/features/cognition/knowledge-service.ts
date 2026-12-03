/** 统一知识读服务：只读本体记录与 SKILL 包，不再拥有第三套资产存储。
 *  对外沿用当前消费方仍需的只读记录形状，字段由两家实时合成。 */
import { readOntologyDocument } from './ontology/service';
import { ontologyKnowledgeBody } from './ontology/record-guidance';
import { loadCognitionStoreSync } from '../cognition_kernel/store';
import { legacyAssetAliasFor, legacyAssetAliasToAssetRecord, objectToAssetRecord, skillAliasToAssetRecord } from './object-compat';
import { listRecallJsonlRecords, readRecallJsonRecord } from '../recall/store';
import { recallJsonRecordPath } from '../recall/paths';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readSkillReferences } from './skill-home';
import { listCognitionSkillsForUser, readSkillFileForUser, type SkillListing } from '../skills';
import { listSkillVersions } from '../skills/version-store';
import type { RecallAbilityAssetRecord } from '../recall/candidate-service';
import type { OntologyDocument, OntologyRecord } from './ontology/model';
import { normalizeCognitionSourceRefs } from '../recall/source-service';

export interface KnowledgeListOptions {
  includeSkills?: boolean;
  includeOwnerOnly?: boolean;
  statuses?: RecallAbilityAssetRecord['status'][];
}

const PERSONAL_MODULE = 'mod-personal';

export interface KnowledgeVersionRecord {
  version: string;
  at: string;
  snapshot: RecallAbilityAssetRecord;
  revisionId?: string;
}

const SKILL_PREFIX = 'skill-';
const LEGACY_SKILL_PREFIX = 'skill:';

function legacyAssetFor(userId: string, id: string): RecallAbilityAssetRecord | undefined {
  const doc = loadCognitionStoreSync(userId);
  const object = doc.objects?.[id];
  if (object) return objectToAssetRecord(userId, object) as unknown as RecallAbilityAssetRecord;
  const alias = legacyAssetAliasFor(doc, id);
  if (alias) return legacyAssetAliasToAssetRecord(userId, alias, doc) as unknown as RecallAbilityAssetRecord;
  const raw = doc.compatibility?.records?.['ability-assets']?.[id];
  return raw ? raw as unknown as RecallAbilityAssetRecord : undefined;
}

function legacyAssetRecords(userId: string): RecallAbilityAssetRecord[] {
  const doc = loadCognitionStoreSync(userId);
  const ids = new Set<string>([
    ...Object.keys(doc.objects ?? {}),
    ...Object.keys(doc.compatibility?.assetAliases ?? {}),
    ...Object.keys(doc.compatibility?.records?.['ability-assets'] ?? {}),
  ]);
  return [...ids].flatMap(id => {
    try { const row = legacyAssetFor(userId, id); return row ? [{ ...row, id }] : []; }
    catch { return []; }
  });
}

async function legacyJsonlAssetRecords(userId: string): Promise<RecallAbilityAssetRecord[]> {
  const dir = path.dirname(recallJsonRecordPath(userId, 'ability-assets', 'placeholder'));
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const ids = names.filter(name => name.endsWith('.json'))
    .map(name => name.slice(0, -5))
    .filter(id => /^[A-Za-z0-9_-]+$/.test(id));
  const rows = await Promise.all(ids.map(id => readRecallJsonRecord(userId, 'ability-assets', id).catch(() => undefined)));
  return rows.filter((row): row is RecallAbilityAssetRecord => Boolean(row) && String((row as { ownerId?: unknown }).ownerId || '') === userId);
}

function ontologyIdForKnowledgeId(userId: string, id: string): string {
  const doc = loadCognitionStoreSync(userId);
  const alias = doc.compatibility?.assetAliases?.[id] as { recordId?: unknown } | undefined;
  if (alias && typeof alias.recordId === 'string' && alias.recordId) return alias.recordId;
  const object = doc.objects?.[id];
  const ref = object?.ontologyRefs?.[0] as { recordId?: unknown } | undefined;
  if (ref && typeof ref.recordId === 'string' && ref.recordId) return ref.recordId;
  return id;
}

function skillIdOf(recordId: string): string | undefined {
  if (recordId.startsWith(SKILL_PREFIX)) return recordId.slice(SKILL_PREFIX.length);
  if (recordId.startsWith(LEGACY_SKILL_PREFIX)) return recordId.slice(LEGACY_SKILL_PREFIX.length);
  return undefined;
}

function recordVersion(record: OntologyRecord): string {
  return String(record.version || 1);
}

function statusOf(record: { status: string }): RecallAbilityAssetRecord['status'] {
  if (record.status === 'paused') return 'paused';
  if (record.status === 'archived' || record.status === 'corrected') return 'archived';
  if (record.status === 'deleted') return 'deleted';
  return 'active';
}

function typeOf(doc: OntologyDocument, record: OntologyRecord): RecallAbilityAssetRecord['type'] {
  if (record.kind === 'rule') return 'rule';
  if (record.kind === 'assertion') {
    const module = doc.records[record.moduleId];
    return record.moduleId === PERSONAL_MODULE || (module?.kind === 'module' && module.scope.kind === 'personal') ? 'personal' : 'fact';
  }
  return 'cognition';
}

function effectiveOntologyAccess(doc: OntologyDocument, record: OntologyRecord): 'task' | 'owner_only' {
  const module = record.kind === 'module' ? record : doc.records[(record as { moduleId: string }).moduleId];
  return record.access === 'owner_only' || module?.access === 'owner_only' ? 'owner_only' : 'task';
}

function moduleScope(doc: OntologyDocument, moduleId: string): string {
  const module = doc.records[moduleId];
  if (module?.kind !== 'module') return 'general';
  return module.scope.kind === 'personal' ? 'general' : module.scope.id || 'general';
}

function recordTitle(doc: OntologyDocument, record: OntologyRecord): string {
  if (record.kind === 'rule') return record.name;
  if (record.kind === 'module') return record.name;
  if (record.kind === 'definition' || record.kind === 'entity') return record.name;
  if (record.kind === 'assertion') {
    const definition = doc.records[record.definitionId];
    const subject = doc.records[record.subjectId];
    return [subject?.kind === 'entity' ? subject.name : record.subjectId,
      definition?.kind === 'definition' ? definition.name : record.definitionId].filter(Boolean).join(' · ');
  }
  return record.id;
}

function recordStatement(doc: OntologyDocument, record: OntologyRecord): string {
  return ontologyKnowledgeBody(doc.records, record);
}

function evidenceRefsOf(
  record: OntologyRecord,
  compatibility?: RecallAbilityAssetRecord,
): RecallAbilityAssetRecord['evidenceRefs'] {
  const refs = [
    ...normalizeCognitionSourceRefs((record.source.refs || [])
      .filter(ref => ref.kind === 'asset' || ref.kind === 'candidate')),
    ...(compatibility?.evidenceRefs || []),
  ];
  const seen = new Set<string>();
  return refs.filter(ref => {
    const key = `${ref.kind}:${ref.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function legacyCompatibilityForRecord(userId: string, store: ReturnType<typeof loadCognitionStoreSync>, recordId: string): RecallAbilityAssetRecord | undefined {
  for (const alias of Object.values(store.compatibility?.assetAliases ?? {}) as Array<{ recordId?: string } & Record<string, unknown>>) {
    if (alias.recordId !== recordId) continue;
    const record = legacyAssetAliasFor(store, String(alias.id));
    if (!record) continue;
    const converted = legacyAssetAliasToAssetRecord(userId, record, store);
    if (converted) return converted;
  }
  return undefined;
}

function ontologyRecordToKnowledge(
  doc: OntologyDocument,
  record: OntologyRecord,
  compatibility?: RecallAbilityAssetRecord,
): RecallAbilityAssetRecord {
  const moduleId = record.kind === 'module' ? record.id : ((record as { moduleId?: string }).moduleId || '');
  return {
    schemaVersion: 2,
    ownerId: doc.ownerId,
    id: record.id,
    candidateId: record.source.recordId || record.id,
    reviewDecisionId: record.source.recordId || record.id,
    type: typeOf(doc, record),
    contentCategory: record.kind === 'rule' ? 'rule' : undefined,
    title: recordTitle(doc, record),
    statement: recordStatement(doc, record),
    ...(record.kind === 'rule'
      ? {
          value: record.conversationGuidance || record.requirement,
          applicableWhen: record.applicableWhen,
          forbiddenWhen: record.forbiddenWhen,
        }
      : {}),
    scope: moduleScope(doc, moduleId),
    access: effectiveOntologyAccess(doc, record) === 'owner_only' || compatibility?.access === 'owner_only'
      ? 'owner_only' : 'task',
    status: statusOf(record),
    lifecycleStatus: compatibility?.lifecycleStatus ?? (record.source.kind === 'user' ? 'user_confirmed_unverified'
      : record.source.kind === 'candidate' ? 'automatically_extracted_unverified'
        : 'system_precipitated_unverified'),
    maturity: compatibility?.maturity ?? 'seed',
    ...(compatibility?.scopePolicy ? { scopePolicy: compatibility.scopePolicy } : {}),
    ...(compatibility?.sensitivity ? { sensitivity: compatibility.sensitivity } : {}),
    ...(compatibility?.crossScopeConfirmedAt ? { crossScopeConfirmedAt: compatibility.crossScopeConfirmedAt } : {}),
    ...(compatibility?.learningSignal ? { learningSignal: compatibility.learningSignal } : {}),
    version: recordVersion(record),
    activeVersion: recordVersion(record),
    home: 'ontology',
    homeKind: record.kind === 'rule' ? 'rule' : 'assertion',
    sourceRefs: evidenceRefsOf(record, compatibility),
    evidenceRefs: evidenceRefsOf(record, compatibility),
    ontologyRefs: record.kind === 'reference'
      ? [{ groupId: record.moduleId, moduleId: record.moduleId, recordId: record.targetRecordId || '', versionPolicy: record.versionPolicy }]
      : moduleId ? [{ groupId: moduleId, moduleId, recordId: record.id, versionPolicy: 'current' }] : [],
    createdAt: record.createdAt || new Date(0).toISOString(),
    updatedAt: record.updatedAt || record.createdAt || new Date(0).toISOString(),
  };
}

function skillRecord(userId: string, listing: SkillListing, body: string, reference?: ReturnType<typeof readSkillReferences>[number]): RecallAbilityAssetRecord {
  const id = `${SKILL_PREFIX}${listing.id}`;
  const version = String(listing.version || reference?.record.version || '1');
  return {
    schemaVersion: 2,
    ownerId: userId,
    id,
    candidateId: listing.id,
    reviewDecisionId: listing.id,
    type: 'skill_method',
    title: listing.name,
    statement: body,
    value: listing.description_zh || listing.description_en,
    evidenceRefs: [],
    scope: 'general',
    access: reference?.record.access === 'owner_only' ? 'owner_only' : 'task',
    status: listing.enabled === false ? 'paused'
      : reference?.record.status === 'paused' ? 'paused'
        : reference?.record.status === 'archived' ? 'archived' : 'active',
    lifecycleStatus: listing.cognitionSource === 'formed' ? 'system_precipitated_unverified'
      : listing.cognitionSource === 'manual' ? 'user_confirmed_unverified' : 'automatically_extracted_unverified',
    maturity: 'seed',
    version,
    activeVersion: version,
    home: 'skill',
    homeKind: 'bundle',
    skillId: listing.id,
    ontologyRefs: reference
      ? [{ groupId: (reference.record as { moduleId: string }).moduleId, moduleId: (reference.record as { moduleId: string }).moduleId, recordId: reference.record.id, versionPolicy: reference.record.kind === 'reference' ? reference.record.versionPolicy : 'current' }]
      : [],
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
}

async function readSkillBody(userId: string, listing: SkillListing): Promise<string> {
  try {
    const file = await readSkillFileForUser(userId, listing.source || 'custom', listing.id, 'SKILL.md');
    return file.ok ? file.content : listing.description_zh || listing.description_en || '';
  } catch {
    return listing.description_zh || listing.description_en || '';
  }
}

export async function listKnowledgeRecords(
  userId: string,
  options: KnowledgeListOptions = {},
): Promise<RecallAbilityAssetRecord[]> {
  const doc = readOntologyDocument(userId);
  const store = loadCognitionStoreSync(userId);
  const ontology = Object.values(doc.records)
    .filter(record => record.kind === 'rule' || record.kind === 'assertion')
    .filter(record => record.status === 'active' || record.status === 'paused' || record.status === 'archived')
    .map(record => ontologyRecordToKnowledge(doc, record, legacyCompatibilityForRecord(userId, store, record.id)));
  const references = new Map(readSkillReferences(userId).map(row => [row.skillId, row]));
  const skills = options.includeSkills === false ? [] : await listCognitionSkillsForUser(userId);
  const skillRecords = await Promise.all(skills.map(async listing =>
    skillRecord(userId, listing, await readSkillBody(userId, listing), references.get(listing.id))));
  const known = new Set([...ontology, ...skillRecords].map(row => row.id));
  const knownRecordIds = new Set(Object.keys(doc.records));
  const legacy = [...await legacyJsonlAssetRecords(userId), ...legacyAssetRecords(userId)]
    .filter((row, index, all) => all.findIndex(candidate => candidate.id === row.id) === index)
    .filter(row => {
      if (known.has(row.id)) return false;
      const recordId = (row as { recordId?: unknown }).recordId;
      return !(typeof recordId === 'string' && (known.has(recordId) || knownRecordIds.has(recordId)));
    });
  const rows = [...ontology, ...legacy, ...skillRecords]
    .filter(row => options.includeOwnerOnly === true || row.access !== 'owner_only');
  return filterStatuses(rows, options.statuses);
}

function filterStatuses(
  rows: RecallAbilityAssetRecord[],
  statuses: RecallAbilityAssetRecord['status'][] | undefined,
): RecallAbilityAssetRecord[] {
  return statuses?.length ? rows.filter(row => statuses.includes(row.status)) : rows;
}

export async function readKnowledgeRecord(userId: string, id: string): Promise<RecallAbilityAssetRecord> {
  const skillId = skillIdOf(id);
  if (skillId) {
    const listing = (await listCognitionSkillsForUser(userId)).find(row => row.id === skillId);
    if (!listing) throw new Error('knowledge skill not found');
    const reference = readSkillReferences(userId).find(row => row.skillId === skillId);
    return skillRecord(userId, listing, await readSkillBody(userId, listing), reference);
  }
  const doc = readOntologyDocument(userId);
  const store = loadCognitionStoreSync(userId);
  const alias = legacyAssetAliasFor(store, id);
  if (alias) {
    const record = legacyAssetAliasToAssetRecord(userId, alias, store);
    if (record) return { ...record, id };
  }
  const record = doc.records[ontologyIdForKnowledgeId(userId, id)];
  if (!record || (record.kind !== 'rule' && record.kind !== 'assertion') || !['active', 'paused', 'archived', 'corrected'].includes(record.status)) {
    const legacy = await readRecallJsonRecord(userId, 'ability-assets', id).catch(() => undefined)
      ?? legacyAssetFor(userId, id)
      ?? skillAliasToAssetRecord(userId, id);
    if (legacy) return { ...(legacy as unknown as RecallAbilityAssetRecord), id };
    throw new Error('knowledge record not found');
  }
  const knowledge = ontologyRecordToKnowledge(doc, record, legacyCompatibilityForRecord(userId, store, record.id));
  return id === knowledge.id ? knowledge : { ...knowledge, id };
}

function sortVersionRows(rows: KnowledgeVersionRecord[]): KnowledgeVersionRecord[] {
  return rows.sort((left, right) => Number(left.version) - Number(right.version));
}

function mergeVersionRows(...groups: KnowledgeVersionRecord[][]): KnowledgeVersionRecord[] {
  const byVersion = new Map<string, KnowledgeVersionRecord>();
  for (const row of groups.flat()) if (!byVersion.has(row.version)) byVersion.set(row.version, row);
  return sortVersionRows([...byVersion.values()]);
}

export async function listKnowledgeVersions(userId: string, id: string): Promise<KnowledgeVersionRecord[]> {
  const skillId = skillIdOf(id);
  if (skillId) {
    const listing = (await listCognitionSkillsForUser(userId)).find(row => row.id === skillId);
    if (!listing) return [];
    const rows: KnowledgeVersionRecord[] = (await listSkillVersions(userId, skillId)).map(row => {
      const body = row.content || '';
      const snapshot = skillRecord(userId, { ...listing, version: row.version }, body);
      return { version: row.version, at: row.at, snapshot, revisionId: row.revisionId };
    });
    const activeVersion = listing.version ? String(listing.version) : undefined;
    if (activeVersion && !rows.some(row => row.version === activeVersion)) {
      rows.push({
        version: activeVersion,
        at: new Date(0).toISOString(),
        snapshot: skillRecord(userId, { ...listing, version: activeVersion }, await readSkillBody(userId, listing)),
      });
    }
    return sortVersionRows(rows);
  }
  const extraVersionRows = (): KnowledgeVersionRecord[] => {
    const rows: KnowledgeVersionRecord[] = [];
    const store = loadCognitionStoreSync(userId);
    const alias = legacyAssetAliasFor(store, id);
    const aliasRecord = alias ? legacyAssetAliasToAssetRecord(userId, alias, store) : undefined;
    if (aliasRecord) rows.push({
      version: knowledgeActiveVersion(aliasRecord),
      at: aliasRecord.updatedAt || aliasRecord.createdAt || new Date(0).toISOString(),
      snapshot: aliasRecord,
    });
    const skillAlias = skillAliasToAssetRecord(userId, id);
    if (skillAlias) rows.push({
      version: knowledgeActiveVersion(skillAlias),
      at: skillAlias.updatedAt || skillAlias.createdAt || new Date(0).toISOString(),
      snapshot: skillAlias,
    });
    return rows;
  };
  const legacyVersionRows = async (): Promise<KnowledgeVersionRecord[]> => {
    const legacy = await listRecallJsonlRecords(userId, 'ability-asset-versions', id, 0, { skipMalformedLines: true });
    return legacy.map(row => ({
      version: String(row.version || ''),
      at: String(row.at || ''),
      snapshot: (row.snapshot || {}) as RecallAbilityAssetRecord,
    })).filter(row => row.version);
  };
  const doc = readOntologyDocument(userId);
  const recordId = ontologyIdForKnowledgeId(userId, id);
  const current = doc.records[recordId];
  if (!current) return mergeVersionRows(extraVersionRows(), await legacyVersionRows());
  const revisions = doc.history.filter(row => row.after.id === recordId || row.before?.id === recordId);
  const byVersion = new Map<string, { at: string; record: OntologyRecord }>();
  for (const revision of revisions) {
    const after = revision.after.id === recordId ? revision.after : undefined;
    if (after && !byVersion.has(String(after.version))) {
      byVersion.set(String(after.version), { at: revision.recordedAt, record: after });
    }
  }
  if (!byVersion.has(String(current.version))) byVersion.set(String(current.version), { at: current.updatedAt || new Date(0).toISOString(), record: current });
  const ontologyRows = [...byVersion.entries()]
    .map(([version, row]) => ({ version, at: row.at, snapshot: ontologyRecordToKnowledge(doc, row.record) }));
  return mergeVersionRows(ontologyRows, extraVersionRows(), await legacyVersionRows());
}

export async function readKnowledgeVersion(
  userId: string,
  id: string,
  version: string,
): Promise<KnowledgeVersionRecord | undefined> {
  return (await listKnowledgeVersions(userId, id)).find(row => row.version === version);
}

export function knowledgeActiveVersion(record: Pick<RecallAbilityAssetRecord, 'activeVersion' | 'version'>): string {
  return String(record.activeVersion || record.version || '1');
}

export function matchesKnowledgeActiveVersion(
  record: Pick<RecallAbilityAssetRecord, 'activeVersion' | 'version'>,
  expected: string | undefined,
): boolean {
  return expected === undefined || knowledgeActiveVersion(record) === expected;
}

export async function readKnowledgeVersionSnapshot(
  userId: string,
  id: string,
  version: string,
): Promise<RecallAbilityAssetRecord | null> {
  return (await readKnowledgeVersion(userId, id, version))?.snapshot ?? null;
}
