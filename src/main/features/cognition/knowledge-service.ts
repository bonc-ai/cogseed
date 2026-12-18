/** 统一知识读服务：只读 ONTOLOGY.md 与 SKILL 包，不再拥有第三套资产存储。
 *  对外沿用当前消费方仍需的只读记录形状，字段由两家实时合成。 */
import { loadCognitionStoreSync } from '../cognition_kernel/store';
import { legacyAssetAliasFor, legacyAssetAliasToAssetRecord, objectToAssetRecord, skillAliasToAssetRecord } from './object-compat';
import { listRecallJsonlRecords, readRecallJsonRecord } from '../recall/store';
import { readSkillReferences } from './skill-home';
import { listCognitionSkillsForUser, readSkillFileForUser, type SkillListing } from '../skills';
import { listSkillVersions } from '../skills/version-store';
import type { RecallAbilityAssetRecord } from '../recall/candidate-service';
import type { RecallAgentReadContext } from '../recall/prompt-injection';
import {
  parseOntologyMd,
  type OntologyMdConcept,
  type OntologyMdDocument,
  type OntologyMdEntity,
  type OntologyMdRule,
} from './ontology-md/model';
import { ontologyMdVisibleToTask } from './ontology-md/standing';
import { listOntologiesMd, readOntologyMd, readOntologyMdVersion } from './ontology-md/store';
import { safeMdReadRefId } from './ontology-md/query';

export interface KnowledgeListOptions {
  includeSkills?: boolean;
  includeOwnerOnly?: boolean;
  workspaceId?: string;
  statuses?: RecallAbilityAssetRecord['status'][];
  /** Host-derived scope for runtime reads. Applies both ontology and asset admission. */
  taskScope?: RecallAgentReadContext & { allowedSkillIds: readonly string[]; resolvedWorkspaceId?: string | null };
}

export interface KnowledgeVersionRecord {
  version: string;
  at: string;
  snapshot: RecallAbilityAssetRecord;
  revisionId?: string;
}

const SKILL_PREFIX = 'skill-';
const LEGACY_SKILL_PREFIX = 'skill:';

type ParsedMdKnowledgeId =
  | { kind: 'document'; ontologyId: string }
  | { kind: 'rule' | 'entity' | 'concept'; ontologyId: string; target: string };

function parseMdKnowledgeId(rawId: string): ParsedMdKnowledgeId | null {
  const id = String(rawId || '').trim();
  const typed = /^md-(rule|entity|concept):([A-Za-z0-9_-]{1,120}):([^\u0000-\u001f\u007f/\\]{1,160})$/.exec(id);
  if (typed) {
    return {
      kind: typed[1] as 'rule' | 'entity' | 'concept',
      ontologyId: typed[2],
      target: typed[3].trim(),
    };
  }
  const docOnly = /^md:([A-Za-z0-9_-]{1,120})$/.exec(id);
  if (docOnly) return { kind: 'document', ontologyId: docOnly[1] };
  return null;
}

type MdKnowledgeTarget =
  | { kind: 'document' }
  | { kind: 'rule'; rule: OntologyMdRule }
  | { kind: 'entity'; entity: OntologyMdEntity }
  | { kind: 'concept'; concept: OntologyMdConcept };

function formatMdEntityBody(entity: OntologyMdEntity): string {
  const parts: string[] = [];
  if (entity.summary) parts.push(entity.summary);
  for (const rel of entity.relations) parts.push(`${rel.predicate} → ${rel.target}`);
  for (const fact of entity.facts) parts.push(`${fact.key}：${fact.value}`);
  return parts.join('；') || entity.name;
}

function mdItemToKnowledgeRecord(
  userId: string,
  doc: OntologyMdDocument,
  target: MdKnowledgeTarget,
  overrideId?: string,
): RecallAbilityAssetRecord {
  const { meta } = doc.parsed;
  const ver = String(Math.max(1, meta.version || 1));
  const createdAt = meta.createdAt || new Date(0).toISOString();
  const updatedAt = meta.updatedAt || createdAt;
  const scopePolicy = meta.scopeId
    ? (meta.scope === 'workspace' ? { workspaceIds: [meta.scopeId] }
      : meta.scope === 'project' ? { projectIds: [meta.scopeId] } : undefined)
    : undefined;
  const status: RecallAbilityAssetRecord['status'] = meta.status === 'archived' ? 'archived' : 'active';

  let recordId = `md:${doc.id}`;
  let type: RecallAbilityAssetRecord['type'] = 'cognition';
  let contentCategory: RecallAbilityAssetRecord['contentCategory'];
  let title = meta.title;
  let statement = meta.description || doc.raw.slice(0, 1000);
  let value: string | undefined;
  let applicableWhen: string[] | undefined;

  if (target.kind === 'rule') {
    recordId = safeMdReadRefId('rule', doc.id, target.rule.title, target.rule.anchorId);
    type = 'rule';
    contentCategory = 'rule';
    title = target.rule.title;
    statement = target.rule.exception
      ? `${target.rule.body}（例外：${target.rule.exception}）`
      : target.rule.body;
    value = target.rule.body;
    if (target.rule.condition) applicableWhen = [target.rule.condition];
  } else if (target.kind === 'entity') {
    recordId = safeMdReadRefId('entity', doc.id, target.entity.name, target.entity.anchorId);
    type = meta.scope === 'personal' ? 'personal' : 'fact';
    title = target.entity.name;
    statement = formatMdEntityBody(target.entity);
  } else if (target.kind === 'concept') {
    recordId = safeMdReadRefId('concept', doc.id, target.concept.name, target.concept.anchorId);
    type = 'cognition';
    title = target.concept.name;
    statement = target.concept.boundary
      ? `${target.concept.description}（边界：${target.concept.boundary}）`
      : target.concept.description;
  }

  return {
    schemaVersion: 2,
    ownerId: userId,
    id: overrideId || recordId,
    candidateId: recordId,
    reviewDecisionId: recordId,
    type,
    ...(contentCategory ? { contentCategory } : {}),
    title,
    statement,
    ...(value !== undefined ? { value } : {}),
    ...(applicableWhen ? { applicableWhen } : {}),
    scope: 'general',
    ...(scopePolicy ? { scopePolicy } : {}),
    ...(meta.scope === 'workspace' && meta.scopeId ? { spaceId: meta.scopeId } : {}),
    access: meta.access,
    status,
    lifecycleStatus: 'user_confirmed_unverified',
    maturity: 'seed',
    version: ver,
    activeVersion: ver,
    home: 'ontology',
    homeKind: target.kind === 'rule' ? 'rule' : 'assertion',
    sourceRefs: [],
    evidenceRefs: [],
    ontologyRefs: [{ groupId: doc.id, moduleId: doc.id, recordId, versionPolicy: 'current' }],
    createdAt,
    updatedAt,
  };
}

function resolveMdTargetInDoc(doc: OntologyMdDocument, parsedId: ParsedMdKnowledgeId): MdKnowledgeTarget | null {
  if (parsedId.kind === 'document') return { kind: 'document' };
  if (parsedId.kind === 'rule') {
    const rule = doc.parsed.rules.find((r) => (r.anchorId && r.anchorId === parsedId.target) || r.title.trim() === parsedId.target);
    return rule ? { kind: 'rule', rule } : null;
  }
  if (parsedId.kind === 'entity') {
    const entity = doc.parsed.entities.find((e) => (e.anchorId && e.anchorId === parsedId.target) || e.name.trim() === parsedId.target);
    return entity ? { kind: 'entity', entity } : null;
  }
  const concept = doc.parsed.concepts.find((c) => (c.anchorId && c.anchorId === parsedId.target) || c.name.trim() === parsedId.target);
  return concept ? { kind: 'concept', concept } : null;
}

function legacyAssetFor(userId: string, id: string): RecallAbilityAssetRecord | undefined {
  const doc = loadCognitionStoreSync(userId);
  const object = doc.objects?.[id];
  if (object) return objectToAssetRecord(userId, object) as unknown as RecallAbilityAssetRecord;
  const alias = legacyAssetAliasFor(doc, id);
  if (alias) return legacyAssetAliasToAssetRecord(userId, alias, doc) as unknown as RecallAbilityAssetRecord;
  const raw = doc.compatibility?.records?.['ability-assets']?.[id];
  return raw ? raw as unknown as RecallAbilityAssetRecord : undefined;
}

function skillIdOf(recordId: string): string | undefined {
  if (recordId.startsWith(SKILL_PREFIX)) return recordId.slice(SKILL_PREFIX.length);
  if (recordId.startsWith(LEGACY_SKILL_PREFIX)) return recordId.slice(LEGACY_SKILL_PREFIX.length);
  return undefined;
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
    ...(reference?.record.affiliationSpaceId ? { affiliationSpaceId: reference.record.affiliationSpaceId } : {}),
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
  const taskScope = options.taskScope;
  const ontology: RecallAbilityAssetRecord[] = [];
  for (const summary of listOntologiesMd(userId, { includeArchived: true })) {
    const mdDoc = readOntologyMd(userId, summary.id);
    if (!mdDoc) continue;
    if (taskScope && !ontologyMdVisibleToTask(mdDoc.parsed.meta, taskScope)) continue;
    for (const rule of mdDoc.parsed.rules) {
      ontology.push(mdItemToKnowledgeRecord(userId, mdDoc, { kind: 'rule', rule }));
    }
    for (const entity of mdDoc.parsed.entities) {
      ontology.push(mdItemToKnowledgeRecord(userId, mdDoc, { kind: 'entity', entity }));
    }
  }
  const references = new Map(readSkillReferences(userId).map(row => [row.skillId, row]));
  const skills = options.includeSkills === false ? [] : (await listCognitionSkillsForUser(userId))
    .filter(skill => !taskScope || taskScope.allowedSkillIds.includes(skill.id));
  const skillRecords = await Promise.all(skills.map(async listing =>
    skillRecord(userId, listing, await readSkillBody(userId, listing), references.get(listing.id))));
  const rows = [...ontology, ...skillRecords]
    .filter(row => options.includeOwnerOnly === true || row.access !== 'owner_only')
    .filter(row => {
      const spaceId = options.workspaceId;
      return !spaceId || row.spaceId === spaceId || Boolean(row.scopePolicy?.workspaceIds?.includes(spaceId));
    });
  const selected = filterStatuses(rows, options.statuses);
  if (!taskScope) return selected;

  const { filterRecallAssetsForAgentRead } = await import('../recall/prompt-injection');
  const taskRows = selected.filter(row => (
    row.ownerId === userId
    && row.status === 'active'
    && (!row.skillId || taskScope.allowedSkillIds.includes(row.skillId))
  ));
  return filterRecallAssetsForAgentRead(userId, taskRows, taskScope);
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
  const mdId = parseMdKnowledgeId(id);
  if (mdId) {
    const mdDoc = readOntologyMd(userId, mdId.ontologyId);
    if (!mdDoc) throw new Error('knowledge record not found');
    const target = resolveMdTargetInDoc(mdDoc, mdId);
    if (!target) throw new Error('knowledge record not found');
    return mdItemToKnowledgeRecord(userId, mdDoc, target, id);
  }
  const store = loadCognitionStoreSync(userId);
  const alias = legacyAssetAliasFor(store, id);
  if (alias) {
    const record = legacyAssetAliasToAssetRecord(userId, alias, store);
    if (record) return { ...record, id };
  }
  const legacy = await readRecallJsonRecord(userId, 'ability-assets', id).catch(() => undefined)
    ?? legacyAssetFor(userId, id)
    ?? skillAliasToAssetRecord(userId, id);
  if (legacy) return { ...(legacy as unknown as RecallAbilityAssetRecord), id };
  throw new Error('knowledge record not found');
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
  const mdId = parseMdKnowledgeId(id);
  if (mdId) {
    const mdDoc = readOntologyMd(userId, mdId.ontologyId);
    if (!mdDoc) return [];
    const rows: KnowledgeVersionRecord[] = [];
    const seen = new Set<string>();
    for (const entry of mdDoc.versions) {
      const ver = String(entry.version);
      if (seen.has(ver)) continue;
      const raw = readOntologyMdVersion(userId, mdDoc.id, entry.version);
      if (raw === null) continue;
      const parsed = parseOntologyMd(raw, mdDoc.id);
      const versionDoc: OntologyMdDocument = { id: mdDoc.id, raw, parsed, versions: mdDoc.versions };
      const resolved = resolveMdTargetInDoc(versionDoc, mdId) || { kind: 'document' as const };
      seen.add(ver);
      rows.push({
        version: ver,
        at: entry.at,
        snapshot: mdItemToKnowledgeRecord(userId, versionDoc, resolved, id),
      });
    }
    const activeVer = String(Math.max(1, mdDoc.parsed.meta.version || 1));
    if (!seen.has(activeVer)) {
      const resolved = resolveMdTargetInDoc(mdDoc, mdId) || { kind: 'document' as const };
      rows.push({
        version: activeVer,
        at: mdDoc.parsed.meta.updatedAt || mdDoc.parsed.meta.createdAt || new Date(0).toISOString(),
        snapshot: mdItemToKnowledgeRecord(userId, mdDoc, resolved, id),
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
  return mergeVersionRows(extraVersionRows(), await legacyVersionRows());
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
