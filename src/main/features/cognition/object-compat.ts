/**
 * 本体对象 ↔ 旧资产记录的管理面适配。
 *
 * 统一库的 objects 是知识事实；旧资产记录形状继续作为召回、审批、版本、
 * 回执与呈现层的内部契约。这里只做形状转换，不读写第二份正文：
 *   - 核心字段直接映射；
 *   - 管理面罕见字段收进同一对象的 assetMeta；
 *   - SKILL 条目只生成只读合成记录，正文仍在技能包。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { userSkillsDir } from '../../paths';
import { parseSkillFrontmatter } from '../skills';
import type { CognitionObject, CognitionStoreDocument } from '../cognition_kernel/object-model';
import { loadCognitionStoreSync } from '../cognition_kernel/store';
import type { RecallAbilityAssetRecord } from '../recall/candidate-service';
import { readRegisteredSkillReferences } from './skill-home';
import { listOntologiesMd, readOntologyMd } from './ontology-md/store';
import { safeMdReadRefId } from './ontology-md/query';

export type OpaqueOntologyStatus = 'active' | 'paused' | 'archived' | 'corrected';

export interface OntologyRecordGuidance {
  recordId: string;
  status: OpaqueOntologyStatus;
  body: string;
  applicableWhen?: string[];
  forbiddenWhen?: string[];
}

export interface OntologyRecordFallback {
  applicableWhen?: unknown;
  forbiddenWhen?: unknown;
}

export interface OntologyRecordRef {
  recordId?: string;
  sharedBody?: boolean;
}

function cleanConditionList(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const rows = values.filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
    .map((value) => value.trim());
  return rows.length ? rows : undefined;
}

/** citation 只需要稳定的本体记录 ID，不依赖正文是否已归位。 */
export function ontologyRecordIdFromRefs(refs: ReadonlyArray<OntologyRecordRef> | undefined): string | undefined {
  const rows = Array.isArray(refs) ? refs : [];
  return (rows.find((ref) => ref.sharedBody === true && ref.recordId) ?? rows.find((ref) => ref.recordId))?.recordId;
}

type OpaqueRecordMap = Record<string, Record<string, unknown>>;

function normalizeOpaqueStatus(status: unknown): OpaqueOntologyStatus {
  if (status === 'paused' || status === 'archived' || status === 'corrected') return status;
  return 'active';
}

function opaqueAssertionStatus(records: OpaqueRecordMap, assertion: Record<string, unknown>): OpaqueOntologyStatus {
  const mod = typeof assertion.moduleId === 'string' ? records[assertion.moduleId] : undefined;
  if (!mod || mod.kind !== 'module') return 'archived';
  if (mod.status !== 'active') return normalizeOpaqueStatus(mod.status);
  const def = typeof assertion.definitionId === 'string' ? records[assertion.definitionId] : undefined;
  if (!def || def.kind !== 'definition') return 'archived';
  if (def.status !== 'active') return normalizeOpaqueStatus(def.status);
  return normalizeOpaqueStatus(assertion.status);
}

function renderOpaqueAssertion(records: OpaqueRecordMap, assertion: Record<string, unknown>): string {
  const def = typeof assertion.definitionId === 'string' ? records[assertion.definitionId] : undefined;
  if (!def || def.kind !== 'definition') return '';
  const obj = assertion.object && typeof assertion.object === 'object' ? assertion.object as Record<string, unknown> : undefined;
  if (!obj) return '';
  const value = obj.kind === 'literal'
    ? String(obj.value ?? '').trim()
    : (() => {
        const entity = typeof obj.id === 'string' ? records[obj.id] : undefined;
        return entity?.kind === 'entity' && typeof entity.name === 'string' ? entity.name.trim() : '';
      })();
  if (!value) return '';
  const label = typeof def.name === 'string' ? def.name.trim() : '';
  return label ? `${label}：${value}` : value;
}

function opaqueRuleGuidance(
  rule: Record<string, unknown>,
  fallback: OntologyRecordFallback | undefined,
): OntologyRecordGuidance {
  const applicable = cleanConditionList(rule.applicableWhen) ?? cleanConditionList(fallback?.applicableWhen);
  const forbidden = cleanConditionList(rule.forbiddenWhen) ?? cleanConditionList(fallback?.forbiddenWhen);
  const guidance = typeof rule.conversationGuidance === 'string' ? rule.conversationGuidance.trim() : '';
  const requirement = typeof rule.requirement === 'string' ? rule.requirement : '';
  return {
    recordId: String(rule.id || ''),
    status: normalizeOpaqueStatus(rule.status),
    body: guidance || requirement,
    ...(applicable ? { applicableWhen: applicable } : {}),
    ...(forbidden ? { forbiddenWhen: forbidden } : {}),
  };
}

export function resolveOntologyRecordGuidance(
  records: Record<string, unknown> | undefined,
  refs: ReadonlyArray<OntologyRecordRef> | undefined,
  fallback?: OntologyRecordFallback,
): OntologyRecordGuidance | undefined {
  if (!records || typeof records !== 'object') return undefined;
  const opaqueRecords = records as OpaqueRecordMap;
  const rows = Array.isArray(refs) ? refs : [];
  const rules: Array<{ rule: Record<string, unknown>; sharedBody: boolean }> = [];
  const assertions: Array<Record<string, unknown>> = [];
  for (const ref of rows) {
    const record = ref.recordId ? opaqueRecords[ref.recordId] : undefined;
    if (!record || typeof record !== 'object') continue;
    if (record.kind === 'rule') rules.push({ rule: record, sharedBody: ref.sharedBody === true });
    else if (record.kind === 'assertion') assertions.push(record);
  }
  const activeRule = rules.find(({ rule, sharedBody }) => sharedBody && rule.status === 'active')
    ?? rules.find(({ rule }) => rule.status === 'active');
  if (activeRule) return opaqueRuleGuidance(activeRule.rule, fallback);
  const activeAssertion = assertions.find((assertion) => opaqueAssertionStatus(opaqueRecords, assertion) === 'active');
  if (activeAssertion) {
    const body = renderOpaqueAssertion(opaqueRecords, activeAssertion);
    if (body) {
      return {
        recordId: String(activeAssertion.id || ''),
        status: 'active',
        body,
        applicableWhen: [],
        forbiddenWhen: [],
      };
    }
  }
  const anyRule = rules.find(({ sharedBody }) => sharedBody) ?? rules[0];
  if (anyRule) return opaqueRuleGuidance(anyRule.rule, fallback);
  const anyAssertion = assertions[0];
  if (anyAssertion) {
    const body = renderOpaqueAssertion(opaqueRecords, anyAssertion);
    if (body) {
      return {
        recordId: String(anyAssertion.id || ''),
        status: opaqueAssertionStatus(opaqueRecords, anyAssertion),
        body,
        applicableWhen: [],
        forbiddenWhen: [],
      };
    }
  }
  return undefined;
}

const EXPLICIT_META_KEYS = new Set([
  'schemaVersion', 'ownerId', 'id', 'type', 'title', 'statement', 'scope', 'status',
  'version', 'activeVersion', 'createdAt', 'updatedAt', 'candidateId', 'reviewDecisionId',
  'lifecycleStatus', 'maturity', 'evidenceRefs', 'applicableWhen', 'forbiddenWhen',
  'contentCategory', 'value', 'scopePolicy', 'spaceId', 'standingPreferenceAuthority',
  'recommendedAction', 'recommendationReason', 'tags', 'familyName', 'relations',
  'ontologyRefs', 'mergedIntoAssetId', 'deletedAt', 'purgedAt', 'assetType', 'managedSource',
  'sensitivity', 'origin',
]);

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const rows = value.filter((row): row is string => typeof row === 'string' && Boolean(row.trim())).map((row) => row.trim());
  return rows.length ? rows : undefined;
}

function objectStatus(record: RecallAbilityAssetRecord): CognitionObject['status'] {
  if (record.status === 'purged') return 'deleted';
  if (record.status === 'revoked') return 'paused';
  return record.status === 'paused' || record.status === 'archived' || record.status === 'deleted' ? record.status : 'active';
}

function objectKind(type: RecallAbilityAssetRecord['type']): CognitionObject['kind'] {
  if (type === 'template' || type === 'skill_method') return 'bundle';
  if (type === 'rule') return 'rule';
  return 'assertion';
}

/** 旧记录 → 对象字段。返回的补丁直接合并进 CognitionObject。 */
export function assetRecordToObjectFields(record: RecallAbilityAssetRecord): Partial<CognitionObject> {
  const meta: Record<string, unknown> = { recordStatus: record.status };
  if (record.sensitivity !== undefined) meta.sensitivityRaw = record.sensitivity;
  if (record.evidenceRefs !== undefined) meta.evidenceRefsRaw = record.evidenceRefs;
  for (const [key, value] of Object.entries(record)) {
    if (EXPLICIT_META_KEYS.has(key)) continue;
    if (value !== undefined) meta[key] = value;
  }
  return {
    id: record.id,
    kind: objectKind(record.type),
    home: 'ontology',
    ...(objectKind(record.type) === 'bundle' ? { bundleKind: record.type === 'template' ? 'template' as const : 'method' as const } : {}),
    title: record.title,
    statement: record.statement,
    origin: record.origin ?? 'import',
    status: objectStatus(record),
    version: Number(record.version) > 0 ? Math.floor(Number(record.version)) : 1,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    assetType: record.type,
    ...(record.contentCategory ? { contentCategory: record.contentCategory } : {}),
    ...(record.value !== undefined ? { value: record.value } : {}),
    ...(record.evidenceRefs
      ? { evidenceRefs: record.evidenceRefs.filter((ref) => ['session', 'message', 'asset', 'task_run', 'meeting', 'file', 'user_input', 'candidate'].includes(ref.kind)) as CognitionObject['evidenceRefs'] }
      : {}),
    ...(record.applicableWhen?.length ? { applicableWhen: [...record.applicableWhen] } : {}),
    ...(record.forbiddenWhen?.length ? { forbiddenWhen: [...record.forbiddenWhen] } : {}),
    ...(record.scope ? { scope: record.scope } : {}),
    ...(record.scopePolicy ? { scopePolicy: { ...record.scopePolicy } } : {}),
    ...(record.spaceId ? { spaceId: record.spaceId } : {}),
    ...(record.sensitivity ? { sensitivity: record.sensitivity === 'L0' ? 'normal' as const : 'sensitive' as const } : {}),
    ...(record.lifecycleStatus ? { lifecycleStatus: record.lifecycleStatus } : {}),
    ...(record.maturity ? { maturity: record.maturity } : {}),
    ...(record.candidateId ? { candidateId: record.candidateId } : {}),
    ...(record.reviewDecisionId ? { reviewDecisionId: record.reviewDecisionId } : {}),
    ...(record.standingPreferenceAuthority ? { standingPreferenceAuthority: record.standingPreferenceAuthority as unknown as Record<string, unknown> } : {}),
    ...(record.recommendedAction ? { recommendedAction: record.recommendedAction } : {}),
    ...(record.recommendationReason ? { recommendationReason: record.recommendationReason } : {}),
    ...(record.activeVersion ? { activeVersion: record.activeVersion } : {}),
    ...(record.tags?.length ? { tags: [...record.tags] } : {}),
    ...(record.familyName ? { familyName: record.familyName } : {}),
    ...(record.relations?.length ? { relations: record.relations as unknown as Array<Record<string, unknown>> } : {}),
    ...(record.ontologyRefs?.length ? { ontologyRefs: record.ontologyRefs as unknown as Array<Record<string, unknown>> } : {}),
    ...(record.deletedAt ? { deletedAt: record.deletedAt } : {}),
    ...(record.purgedAt ? { purgedAt: record.purgedAt } : {}),
    ...(record.mergedIntoAssetId ? { mergedIntoId: record.mergedIntoAssetId } : {}),
    ...(Object.keys(meta).length ? { assetMeta: meta } : {}),
  };
}

/** 对象 → 旧记录（读路径）。assetMeta 先展开，核心字段后覆盖，保证核心字段优先。 */
export function objectToAssetRecord(userId: string, object: CognitionObject): RecallAbilityAssetRecord {
  const meta = object.assetMeta ?? {};
  const { recordStatus: _recordStatus, evidenceRefsRaw: _evidenceRefsRaw, sensitivityRaw: _sensitivityRaw, ...metaRest } = meta;
  const type = object.assetType ?? (object.kind === 'rule' ? 'rule' : 'cognition');
  const recordStatus = String(meta.recordStatus ?? '');
  const status: RecallAbilityAssetRecord['status'] = object.status === 'deleted' && (object.purgedAt || recordStatus === 'purged')
    ? 'purged'
    : object.status === 'paused' && recordStatus === 'revoked' ? 'revoked' : object.status;
  const version = String(object.version || 1);
  return {
    ...metaRest,
    schemaVersion: 2,
    ownerId: userId,
    id: object.id,
    type,
    home: 'ontology',
    homeKind: object.kind,
    title: object.title,
    statement: object.statement,
    scope: object.scope ?? String(meta.scope ?? 'general'),
    status,
    version,
    ...((object.activeVersion ?? meta.activeVersion) ? { activeVersion: String(object.activeVersion ?? meta.activeVersion) } : {}),
    createdAt: object.createdAt,
    updatedAt: object.updatedAt,
    candidateId: object.candidateId ?? String(meta.candidateId ?? ''),
    reviewDecisionId: object.reviewDecisionId ?? String(meta.reviewDecisionId ?? ''),
    lifecycleStatus: object.lifecycleStatus ?? (meta.lifecycleStatus as RecallAbilityAssetRecord['lifecycleStatus'] | undefined) ?? 'user_confirmed_unverified',
    maturity: object.maturity ?? (meta.maturity as RecallAbilityAssetRecord['maturity'] | undefined) ?? 'bud',
    evidenceRefs: (meta.evidenceRefsRaw ?? object.evidenceRefs ?? []) as RecallAbilityAssetRecord['evidenceRefs'],
    ...(object.contentCategory ? { contentCategory: object.contentCategory as RecallAbilityAssetRecord['contentCategory'] } : {}),
    ...(object.value !== undefined ? { value: object.value } : {}),
    ...(object.applicableWhen?.length ? { applicableWhen: object.applicableWhen } : {}),
    ...(object.forbiddenWhen?.length ? { forbiddenWhen: object.forbiddenWhen } : {}),
    ...(object.scopePolicy ? { scopePolicy: object.scopePolicy as RecallAbilityAssetRecord['scopePolicy'] } : {}),
    ...(object.spaceId ? { spaceId: object.spaceId } : {}),
    ...(meta.sensitivityRaw !== undefined || object.sensitivity
      ? {
          sensitivity: (meta.sensitivityRaw
            ?? (object.sensitivity === 'sensitive' ? 'L2' : 'L0')) as RecallAbilityAssetRecord['sensitivity'],
        }
      : {}),
    ...(object.standingPreferenceAuthority
      ? { standingPreferenceAuthority: object.standingPreferenceAuthority as unknown as RecallAbilityAssetRecord['standingPreferenceAuthority'] }
      : {}),
    ...(object.recommendedAction ? { recommendedAction: object.recommendedAction } : {}),
    ...(object.recommendationReason ? { recommendationReason: object.recommendationReason } : {}),
    ...(object.tags?.length ? { tags: object.tags } : {}),
    ...(object.familyName ? { familyName: object.familyName } : {}),
    ...(object.relations?.length ? { relations: object.relations as unknown as RecallAbilityAssetRecord['relations'] } : {}),
    ...(object.ontologyRefs?.length ? { ontologyRefs: object.ontologyRefs as unknown as RecallAbilityAssetRecord['ontologyRefs'] } : {}),
    ...(object.deletedAt ? { deletedAt: object.deletedAt } : {}),
    ...(object.purgedAt ? { purgedAt: object.purgedAt } : {}),
    ...(object.mergedIntoId ? { mergedIntoAssetId: object.mergedIntoId } : {}),
  } as unknown as RecallAbilityAssetRecord;
}

/** 旧资产壳：只保留身份、管理元数据、版本与授权；正文和条件不再落盘。 */
export type LegacyAssetAlias = RecallAbilityAssetRecord & {
  recordId: string;
  legacyAlias: true;
  statement?: never;
  applicableWhen?: never;
  forbiddenWhen?: never;
  value?: never;
};

export function legacyAssetAliasFromRecord(
  record: RecallAbilityAssetRecord,
  recordId: string,
): LegacyAssetAlias | undefined {
  if (!record.ontologyRefs?.length || !recordId) return undefined;
  const {
    statement: _statement,
    applicableWhen: _applicableWhen,
    forbiddenWhen: _forbiddenWhen,
    value: _value,
    ...rest
  } = record;
  return {
    ...rest,
    recordId,
    ontologyRefs: record.ontologyRefs,
    legacyAlias: true,
  } as LegacyAssetAlias;
}

function aliasStatus(
  aliasStatus: RecallAbilityAssetRecord['status'],
  ontologyStatus: OpaqueOntologyStatus,
): RecallAbilityAssetRecord['status'] {
  if (aliasStatus !== 'active') return aliasStatus;
  if (ontologyStatus === 'active') return 'active';
  if (ontologyStatus === 'paused') return 'paused';
  return 'archived';
}

function aliasAccess(
  doc: Pick<CognitionStoreDocument, 'ontology'>,
  alias: LegacyAssetAlias,
): 'task' | 'owner_only' {
  const recordId = alias.ontologyRefs?.find(ref => ref.recordId)?.recordId || alias.recordId;
  const record = recordId ? doc.ontology?.records[recordId] : undefined;
  if (!record) return 'task';
  const module = record.kind === 'module' ? record : doc.ontology?.records[record.moduleId];
  return record.access === 'owner_only' || module?.access === 'owner_only' ? 'owner_only' : 'task';
}

/** 别名 + 本体记录 → 运行时资产视图；本体记录缺失时返回 undefined，绝不回退旧正文。 */
export function legacyAssetAliasToAssetRecord(
  userId: string,
  alias: LegacyAssetAlias,
  doc: Pick<CognitionStoreDocument, 'ontology'>,
): RecallAbilityAssetRecord | undefined {
  const guidance = resolveOntologyRecordGuidance(doc.ontology?.records, alias.ontologyRefs);
  if (!guidance) return undefined;
  return {
    ...alias,
    schemaVersion: 2,
    ownerId: userId,
    id: alias.id,
    statement: guidance.body,
    applicableWhen: guidance.applicableWhen ?? [],
    forbiddenWhen: guidance.forbiddenWhen ?? [],
    access: aliasAccess(doc, alias),
    status: aliasStatus(alias.status, guidance.status),
    recordId: guidance.recordId,
  } as RecallAbilityAssetRecord;
}

export function legacyAssetAliasFor(
  doc: Pick<CognitionStoreDocument, 'compatibility'>,
  assetId: string,
): LegacyAssetAlias | undefined {
  const raw = doc.compatibility?.assetAliases?.[assetId];
  return raw ? raw as unknown as LegacyAssetAlias : undefined;
}

export function legacyAssetAliasIds(doc: Pick<CognitionStoreDocument, 'compatibility'>): string[] {
  return Object.keys(doc.compatibility?.assetAliases ?? {});
}

export interface SkillAliasInfo {
  skillId: string;
  assetId: string;
  title: string;
  description: string;
  targetVersion?: number;
  access?: 'task' | 'owner_only';
  /** 指针记录的时间戳：合成资产必须沿用，不能读一次造一次 now。 */
  createdAt: string | null;
  updatedAt: string | null;
}

function readSkillTitleAndDescription(userId: string, skillId: string, fallbackDescription: string): { title: string; description: string } {
  let title = skillId;
  let description = fallbackDescription;
  try {
    const text = fs.readFileSync(path.join(userSkillsDir(userId), skillId, 'SKILL.md'), 'utf8');
    const parsed = parseSkillFrontmatter(text);
    const body = text.startsWith('---') ? text.slice(text.indexOf('---', 3) + 3) : text;
    title = /^#\s+(.+)$/m.exec(body)?.[1]?.trim() || parsed.name || skillId;
    description = String(parsed.description_zh || parsed.description || description).trim() || description;
  } catch { /* 技能包缺失时保留指针信息 */ }
  return { title, description };
}

/** 按旧资产 id 或技能 id 找本体指针；返回 SKILL 身份，不产生第二份正文。 */
export function findSkillAlias(userId: string, id: string): SkillAliasInfo | undefined {
  const normalizedSkillId = id.startsWith('skill-')
    ? id.slice(6)
    : id.startsWith('skill:')
      ? id.slice(6)
      : id;
  for (const { skillId, record } of readRegisteredSkillReferences(userId)) {
    const refs = record.source.refs ?? [];
    const byAsset = refs.some((ref) => ref.kind === 'asset' && ref.id === id);
    const bySkill = skillId === id || skillId === normalizedSkillId || record.id === id;
    if (!byAsset && !bySkill) continue;
    const { title, description } = readSkillTitleAndDescription(userId, skillId, record.description ?? '');
    return {
      skillId,
      assetId: refs.find((ref) => ref.kind === 'asset')?.id ?? id,
      title,
      description,
      access: record.access === 'owner_only' ? 'owner_only' : 'task',
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      ...(record.targetVersion ? { targetVersion: record.targetVersion } : {}),
    };
  }
  const doc = loadCognitionStoreSync(userId);
  for (const rawRecord of Object.values((doc.ontology?.records ?? {}) as Record<string, unknown>)) {
    if (!rawRecord || typeof rawRecord !== 'object') continue;
    const record = rawRecord as Record<string, unknown>;
    if (record.kind !== 'reference' || typeof record.targetRecordId !== 'string' || !record.targetRecordId) continue;
    const source = (record.source && typeof record.source === 'object' ? record.source : {}) as { refs?: Array<{ kind?: string; id?: string }> };
    const refs = Array.isArray(source.refs) ? source.refs : [];
    const byAsset = refs.some((ref) => ref.kind === 'asset' && ref.id === id);
    const bySkill = record.targetRecordId === id || record.targetRecordId === normalizedSkillId;
    if (!byAsset && !bySkill) continue;
    const skillId = record.targetRecordId;
    const { title, description } = readSkillTitleAndDescription(
      userId,
      skillId,
      typeof record.description === 'string' ? record.description : '',
    );
    return {
      skillId,
      assetId: refs.find((ref) => ref.kind === 'asset')?.id ?? id,
      title,
      description,
      access: record.access === 'owner_only' ? 'owner_only' : 'task',
      createdAt: typeof record.createdAt === 'string' ? record.createdAt : null,
      updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : null,
      ...(typeof record.targetVersion === 'number' ? { targetVersion: record.targetVersion } : {}),
    };
  }
  return undefined;
}

export interface KnowledgeTarget {
  home: 'ontology' | 'skill';
  id: string;
  title?: string;
  moduleId?: string;
  recordId?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type NonModuleOntologyRecord = Record<string, any> & { id: string; kind: string; moduleId?: string };

/** 对象可能同时关联断言与共享规则；优先给正文最完整的共享规则。 */
export function primaryOntologyRecord(
  doc: CognitionStoreDocument,
  object: CognitionObject,
): NonModuleOntologyRecord | undefined {
  const refs = Array.isArray(object.ontologyRefs) ? object.ontologyRefs : [];
  const candidates: Array<{ ref: Record<string, unknown>; record: NonModuleOntologyRecord }> = refs.flatMap((ref) => {
    const recordId = ref && typeof ref === 'object' ? ref.recordId : undefined;
    const raw = typeof recordId === 'string' ? doc.ontology?.records[recordId] : undefined;
    const record = raw && typeof raw === 'object' ? raw as NonModuleOntologyRecord : undefined;
    return record && record.kind !== 'module' ? [{ ref, record }] : [];
  });
  const preferred = candidates.find(({ ref, record }) => record.kind === 'rule' && ref.sharedBody === true)
    ?? candidates.find(({ record }) => record.kind === 'rule')
    ?? candidates[0];
  return preferred?.record;
}

function resolveOntologyMdTarget(userId: string, id: string): KnowledgeTarget | undefined {
  const trimmed = String(id || '').trim();
  if (!trimmed) return undefined;
  const mdDocMatch = /^md:([A-Za-z0-9_-]{1,120})$/.exec(trimmed);
  if (mdDocMatch) {
    const mdDoc = readOntologyMd(userId, mdDocMatch[1]);
    if (mdDoc) return { home: 'ontology', id: `md:${mdDoc.id}`, title: mdDoc.parsed.meta.title, moduleId: mdDoc.id, recordId: `md:${mdDoc.id}` };
  }
  const mdTypedMatch = /^md-(rule|entity|concept):([A-Za-z0-9_-]{1,120}):([^\u0000-\u001f\u007f/\\]{1,160})$/.exec(trimmed);
  if (mdTypedMatch) {
    const [, kind, ontId, target] = mdTypedMatch;
    const mdDoc = readOntologyMd(userId, ontId);
    if (mdDoc) {
      if (kind === 'rule') {
        const hit = mdDoc.parsed.rules.find((r) => (r.anchorId && r.anchorId === target) || r.title.trim() === target.trim());
        if (hit) {
          const rid = safeMdReadRefId('rule', mdDoc.id, hit.title, hit.anchorId);
          return { home: 'ontology', id: rid, title: hit.title, moduleId: mdDoc.id, recordId: rid };
        }
      } else if (kind === 'entity') {
        const hit = mdDoc.parsed.entities.find((e) => (e.anchorId && e.anchorId === target) || e.name.trim() === target.trim());
        if (hit) {
          const rid = safeMdReadRefId('entity', mdDoc.id, hit.name, hit.anchorId);
          return { home: 'ontology', id: rid, title: hit.name, moduleId: mdDoc.id, recordId: rid };
        }
      } else {
        const hit = mdDoc.parsed.concepts.find((c) => (c.anchorId && c.anchorId === target) || c.name.trim() === target.trim());
        if (hit) {
          const rid = safeMdReadRefId('concept', mdDoc.id, hit.name, hit.anchorId);
          return { home: 'ontology', id: rid, title: hit.name, moduleId: mdDoc.id, recordId: rid };
        }
      }
    }
  }
  for (const summary of listOntologiesMd(userId, { includeArchived: true })) {
    if (summary.id === trimmed) {
      return { home: 'ontology', id: `md:${summary.id}`, title: summary.title, moduleId: summary.id, recordId: `md:${summary.id}` };
    }
    const mdDoc = readOntologyMd(userId, summary.id);
    if (!mdDoc) continue;
    const rule = mdDoc.parsed.rules.find((r) => r.anchorId === trimmed || r.title.trim() === trimmed);
    if (rule) {
      const rid = safeMdReadRefId('rule', mdDoc.id, rule.title, rule.anchorId);
      return { home: 'ontology', id: rid, title: rule.title, moduleId: mdDoc.id, recordId: rid };
    }
    const entity = mdDoc.parsed.entities.find((e) => e.anchorId === trimmed || e.name.trim() === trimmed);
    if (entity) {
      const rid = safeMdReadRefId('entity', mdDoc.id, entity.name, entity.anchorId);
      return { home: 'ontology', id: rid, title: entity.name, moduleId: mdDoc.id, recordId: rid };
    }
    const concept = mdDoc.parsed.concepts.find((c) => c.anchorId === trimmed || c.name.trim() === trimmed);
    if (concept) {
      const rid = safeMdReadRefId('concept', mdDoc.id, concept.name, concept.anchorId);
      return { home: 'ontology', id: rid, title: concept.name, moduleId: mdDoc.id, recordId: rid };
    }
  }
  return undefined;
}

/** 旧引用 id / 技能 id → 两家落点，供引用卡点击与深链归一。 */
export function resolveKnowledgeTarget(userId: string, id: string): KnowledgeTarget | undefined {
  const mdTarget = resolveOntologyMdTarget(userId, id);
  if (mdTarget) return mdTarget;
  const skill = findSkillAlias(userId, id);
  if (skill) return { home: 'skill', id: skill.skillId, title: skill.title };
  const doc = loadCognitionStoreSync(userId);
  const object = doc.objects?.[id];
  if (object) {
    const record = primaryOntologyRecord(doc, object);
    const target = record ? { moduleId: String(record.moduleId), recordId: record.id } : undefined;
    return { home: 'ontology', id, ...(object.title ? { title: object.title } : {}), ...(target ?? {}) };
  }
  const alias = legacyAssetAliasFor(doc, id);
  if (alias) {
    const record = doc.ontology?.records?.[alias.recordId];
    return {
      home: 'ontology',
      id,
      ...(alias.title ? { title: alias.title } : {}),
      ...(record && record.kind !== 'module' ? { moduleId: String(record.moduleId), recordId: record.id } : { recordId: alias.recordId }),
    };
  }
  const directRecord = doc.ontology?.records?.[id];
  if (directRecord) {
    if (directRecord.kind === 'reference' && directRecord.targetRecordId) {
      const refSkill = findSkillAlias(userId, directRecord.targetRecordId);
      if (refSkill) return { home: 'skill', id: refSkill.skillId, title: refSkill.title };
    }
    const title = 'name' in directRecord && directRecord.name ? String(directRecord.name) : undefined;
    return {
      home: 'ontology',
      id: directRecord.id,
      ...(title ? { title } : {}),
      moduleId: directRecord.kind === 'module' ? directRecord.id : String(directRecord.moduleId),
      recordId: directRecord.id,
    };
  }
  return undefined;
}

/** SKILL 只读合成记录：旧引用/反馈按旧 id 查询时仍能解析到 SKILL。 */
export function skillAliasToAssetRecord(userId: string, id: string): RecallAbilityAssetRecord | undefined {
  const alias = findSkillAlias(userId, id);
  if (!alias) return undefined;
  const createdAt = alias.createdAt ?? '';
  const updatedAt = alias.updatedAt ?? createdAt;
  return {
    schemaVersion: 2,
    ownerId: userId,
    id: alias.assetId,
    candidateId: '',
    reviewDecisionId: '',
    type: 'template',
    title: alias.title,
    statement: alias.description,
    evidenceRefs: [],
    scope: 'general',
    access: alias.access === 'owner_only' ? 'owner_only' : 'task',
    status: 'active',
    lifecycleStatus: 'user_confirmed_unverified',
    maturity: 'bud',
    version: String(alias.targetVersion ?? 1),
    activeVersion: String(alias.targetVersion ?? 1),
    createdAt,
    updatedAt,
    home: 'skill',
    homeKind: 'bundle',
    skillId: alias.skillId,
  } as RecallAbilityAssetRecord;
}
