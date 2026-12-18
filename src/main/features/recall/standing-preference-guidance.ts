/** 长期偏好的知识正文与条件：优先从 ONTOLOGY.md 解析；旧兼容资产不再兜底正文。
 *  兼容资产继续承担 citation 身份、版本与本人授权；正文不再由它定义。 */
import type { CognitionStoreDocument } from '../cognition_kernel/object-model';
import { parseMdRecordRef, safeMdReadRefId } from '../cognition/ontology-md/ref-id';
import { readOntologyMd } from '../cognition/ontology-md/store';
import type { RecallAbilityAssetRecord } from './candidate-service';

export type OntologyStatus = 'active' | 'paused' | 'archived' | 'corrected';

export interface StandingPreferenceGuidance {
  recordId?: string;
  status: OntologyStatus | 'missing';
  source: 'ontology' | 'missing';
  body: string;
  applicableWhen?: string[];
  forbiddenWhen?: string[];
}

type GuidanceAsset = Pick<RecallAbilityAssetRecord, 'ontologyRefs'>;

interface RefShape {
  recordId?: string;
  sharedBody?: boolean;
}

function ontologyRecordIdFromRefs(refs: ReadonlyArray<RefShape> | undefined): string | undefined {
  const rows = Array.isArray(refs) ? refs : [];
  return (rows.find((ref) => ref?.sharedBody === true && ref.recordId) ?? rows.find((ref) => ref?.recordId))?.recordId;
}

function cleanConditionList(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const rows = values
    .filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
    .map((value) => value.trim());
  return rows.length ? rows : undefined;
}

/** citation 只需要稳定的本体记录 ID，不依赖正文是否已归位。 */
export function ontologyRecordIdForAsset(asset: GuidanceAsset): string | undefined {
  return ontologyRecordIdFromRefs(asset.ontologyRefs);
}

function missingGuidance(asset: GuidanceAsset): StandingPreferenceGuidance {
  const recordId = ontologyRecordIdForAsset(asset);
  return {
    ...(recordId ? { recordId } : {}),
    status: 'missing',
    source: 'missing',
    body: '',
  };
}

interface LegacyGuidanceRecord {
  id?: string;
  kind?: string;
  moduleId?: string;
  definitionId?: string;
  status?: OntologyStatus;
  name?: string;
  requirement?: string;
  conversationGuidance?: string;
  applicableWhen?: unknown;
  forbiddenWhen?: unknown;
  description?: string;
  object?: { kind?: string; value?: unknown; id?: string };
}

function resolveLegacyAssertionStatus(
  records: Record<string, LegacyGuidanceRecord>,
  assertion: LegacyGuidanceRecord,
): OntologyStatus {
  const module = assertion.moduleId ? records[assertion.moduleId] : undefined;
  if (!module || module.kind !== 'module') return 'archived';
  if (module.status && module.status !== 'active') return module.status;
  const definition = assertion.definitionId ? records[assertion.definitionId] : undefined;
  if (!definition || definition.kind !== 'definition') return 'archived';
  if (definition.status && definition.status !== 'active') return definition.status;
  return assertion.status || 'archived';
}

function renderLegacyAssertion(
  records: Record<string, LegacyGuidanceRecord>,
  assertion: LegacyGuidanceRecord,
): string {
  const definition = assertion.definitionId ? records[assertion.definitionId] : undefined;
  if (!definition || definition.kind !== 'definition') return '';
  const obj = assertion.object;
  if (!obj) return '';
  const value = obj.kind === 'literal'
    ? String(obj.value ?? '').trim()
    : (() => {
        const entity = obj.id ? records[obj.id] : undefined;
        return entity?.kind === 'entity' ? String(entity.name || '').trim() : '';
      })();
  if (!value) return '';
  const label = String(definition.name || '').trim();
  return label ? `${label}：${value}` : value;
}

function legacyRuleGuidance(rule: LegacyGuidanceRecord): StandingPreferenceGuidance {
  const applicable = cleanConditionList(rule.applicableWhen);
  const forbidden = cleanConditionList(rule.forbiddenWhen);
  const body = String(rule.conversationGuidance || '').trim() || String(rule.requirement || '');
  return {
    recordId: String(rule.id || ''),
    status: rule.status || 'archived',
    source: 'ontology',
    body,
    ...(applicable ? { applicableWhen: applicable } : {}),
    ...(forbidden ? { forbiddenWhen: forbidden } : {}),
  };
}

export function resolveStandingPreferenceGuidance(
  doc: Pick<CognitionStoreDocument, 'ontology'> | undefined,
  asset: GuidanceAsset,
): StandingPreferenceGuidance {
  const records = (doc?.ontology as { records?: Record<string, LegacyGuidanceRecord> } | undefined)?.records;
  if (!records) return missingGuidance(asset);
  const rows = Array.isArray(asset.ontologyRefs) ? asset.ontologyRefs : [];
  const rules: Array<{ rule: LegacyGuidanceRecord; sharedBody: boolean }> = [];
  const assertions: LegacyGuidanceRecord[] = [];
  for (const ref of rows) {
    const record = ref?.recordId ? records[ref.recordId] : undefined;
    if (record?.kind === 'rule') rules.push({ rule: record, sharedBody: ref.sharedBody === true });
    else if (record?.kind === 'assertion') assertions.push(record);
  }
  const activeRule = rules.find(({ rule, sharedBody }) => sharedBody && rule.status === 'active')
    ?? rules.find(({ rule }) => rule.status === 'active');
  if (activeRule) return legacyRuleGuidance(activeRule.rule);
  const activeAssertion = assertions.find((assertion) => resolveLegacyAssertionStatus(records, assertion) === 'active');
  if (activeAssertion) {
    const body = renderLegacyAssertion(records, activeAssertion);
    if (body) {
      return {
        recordId: String(activeAssertion.id || ''),
        status: 'active',
        source: 'ontology',
        body,
        applicableWhen: [],
        forbiddenWhen: [],
      };
    }
  }
  const anyRule = rules.find(({ sharedBody }) => sharedBody) ?? rules[0];
  if (anyRule) return legacyRuleGuidance(anyRule.rule);
  const anyAssertion = assertions[0];
  if (anyAssertion) {
    const body = renderLegacyAssertion(records, anyAssertion);
    if (body) {
      return {
        recordId: String(anyAssertion.id || ''),
        status: resolveLegacyAssertionStatus(records, anyAssertion),
        source: 'ontology',
        body,
        applicableWhen: [],
        forbiddenWhen: [],
      };
    }
  }
  return missingGuidance(asset);
}

function readMdGuidanceById(userId: string, recordId: string): StandingPreferenceGuidance | undefined {
  const parsedRef = parseMdRecordRef(recordId);
  if (parsedRef) {
    const doc = readOntologyMd(userId, parsedRef.docId);
    if (!doc) return undefined;
    const status: OntologyStatus = doc.parsed.meta.status === 'active' ? 'active' : 'archived';
    if (parsedRef.kind === 'rule') {
      const rule = doc.parsed.rules.find(
        (r) => (r.anchorId && r.anchorId === parsedRef.label) || r.title.trim() === parsedRef.label,
      );
      if (!rule) return undefined;
      const body = rule.body.trim() || rule.title.trim();
      if (!body) return undefined;
      const applicableWhen = !rule.unconditional && rule.condition.trim() ? [rule.condition.trim()] : undefined;
      const forbiddenWhen = rule.exception.trim() ? [rule.exception.trim()] : undefined;
      return {
        recordId: safeMdReadRefId('rule', doc.id, rule.title, rule.anchorId),
        status,
        source: 'ontology',
        body,
        ...(applicableWhen ? { applicableWhen } : {}),
        ...(forbiddenWhen ? { forbiddenWhen } : {}),
      };
    }
    if (parsedRef.kind === 'entity') {
      const entity = doc.parsed.entities.find(
        (e) => (e.anchorId && e.anchorId === parsedRef.label) || e.name.trim() === parsedRef.label,
      );
      if (!entity) return undefined;
      const parts = [
        entity.summary.trim(),
        ...entity.facts.map((f) => (f.key.trim() ? `${f.key.trim()}：${f.value.trim()}` : f.value.trim())),
        ...entity.relations.map((r) => `${r.predicate} → ${r.target}`),
      ].filter(Boolean);
      const body = parts.join('；') || entity.name.trim();
      if (!body) return undefined;
      return {
        recordId: safeMdReadRefId('entity', doc.id, entity.name, entity.anchorId),
        status,
        source: 'ontology',
        body,
      };
    }
    if (parsedRef.kind === 'concept') {
      const concept = doc.parsed.concepts.find(
        (c) => (c.anchorId && c.anchorId === parsedRef.label) || c.name.trim() === parsedRef.label,
      );
      if (!concept) return undefined;
      const body = [concept.description.trim(), concept.boundary.trim()].filter(Boolean).join(' · ') || concept.name.trim();
      if (!body) return undefined;
      return {
        recordId: safeMdReadRefId('concept', doc.id, concept.name, concept.anchorId),
        status,
        source: 'ontology',
        body,
      };
    }
  }
  const docRef = /^md:([A-Za-z0-9_-]{1,120})$/.exec(recordId.trim());
  if (docRef) {
    const doc = readOntologyMd(userId, docRef[1]);
    if (!doc) return undefined;
    const status: OntologyStatus = doc.parsed.meta.status === 'active' ? 'active' : 'archived';
    const body = doc.parsed.meta.description.trim() || doc.parsed.meta.title.trim();
    if (!body) return undefined;
    return {
      recordId: `md:${doc.id}`,
      status,
      source: 'ontology',
      body,
    };
  }
  return undefined;
}

export function readStandingPreferenceGuidance(userId: string, asset: GuidanceAsset): StandingPreferenceGuidance {
  try {
    const refs = Array.isArray(asset.ontologyRefs) ? asset.ontologyRefs : [];
    const ordered = [
      ...refs.filter((ref) => ref?.sharedBody === true && ref.recordId),
      ...refs.filter((ref) => ref?.sharedBody !== true && ref?.recordId),
    ];
    for (const ref of ordered) {
      const id = String(ref.recordId || '').trim();
      if (!id.startsWith('md-') && !id.startsWith('md:')) continue;
      const mdGuidance = readMdGuidanceById(userId, id);
      if (mdGuidance) return mdGuidance;
    }
    return missingGuidance(asset);
  } catch {
    return missingGuidance(asset);
  }
}

/** 任意资产共用同一套本体 guidance 解析；长期偏好只是其中一个调用面。 */
export type OntologyAssetGuidance = StandingPreferenceGuidance;
export const readOntologyAssetGuidance = readStandingPreferenceGuidance;
export const resolveOntologyAssetGuidance = resolveStandingPreferenceGuidance;
