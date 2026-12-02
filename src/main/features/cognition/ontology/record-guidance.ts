/** 本体记录 → 可注入正文与条件。规则优先于断言；没有匹配记录时返回
 *  undefined，由调用方决定是否允许旧兼容正文兜底。 */
import type { CognitionStoreDocument } from '../../cognition_kernel/object-model';
import type { OntologyAssertion, OntologyRecord, OntologyRule, OntologyStatus } from './model';

type Records = NonNullable<CognitionStoreDocument['ontology']>['records'];

export interface OntologyRecordGuidance {
  recordId: string;
  status: OntologyStatus;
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

export function cleanConditionList(values: unknown): string[] | undefined {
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

function assertionStatus(records: Records, assertion: OntologyAssertion): OntologyStatus {
  const module = records[assertion.moduleId];
  if (!module || module.kind !== 'module') return 'archived';
  if (module.status !== 'active') return module.status;
  const definition = records[assertion.definitionId];
  if (!definition || definition.kind !== 'definition') return 'archived';
  if (definition.status !== 'active') return definition.status;
  return assertion.status;
}

function renderAssertion(records: Records, assertion: OntologyAssertion): string {
  const definition = records[assertion.definitionId];
  if (!definition || definition.kind !== 'definition') return '';
  const value = assertion.object.kind === 'literal'
    ? String(assertion.object.value).trim()
    : (() => {
        const entity = records[assertion.object.id];
        return entity?.kind === 'entity' ? entity.name.trim() : '';
      })();
  if (!value) return '';
  const label = definition.name.trim();
  return label ? `${label}：${value}` : value;
}

function ruleGuidance(
  rule: OntologyRule,
  fallback: OntologyRecordFallback | undefined,
): OntologyRecordGuidance {
  const applicable = cleanConditionList(rule.applicableWhen) ?? cleanConditionList(fallback?.applicableWhen);
  const forbidden = cleanConditionList(rule.forbiddenWhen) ?? cleanConditionList(fallback?.forbiddenWhen);
  return {
    recordId: rule.id,
    status: rule.status,
    body: rule.conversationGuidance?.trim() || rule.requirement,
    ...(applicable ? { applicableWhen: applicable } : {}),
    ...(forbidden ? { forbiddenWhen: forbidden } : {}),
  };
}

/** 单条本体记录的任务正文；canonical 知识投影与旧别名必须共用这一处。 */
export function ontologyKnowledgeBody(
  records: Records | undefined,
  record: OntologyRecord,
): string {
  if (record.kind === 'rule') return ruleGuidance(record, undefined).body;
  if (record.kind === 'assertion') {
    const rendered = records ? renderAssertion(records, record) : '';
    if (rendered) return rendered;
    return record.object.kind === 'literal' ? String(record.object.value) : record.object.id;
  }
  if (record.kind === 'module' || record.kind === 'definition' || record.kind === 'entity') return record.description;
  return record.description || record.targetRecordId || '';
}

export function resolveOntologyRecordGuidance(
  records: Records | undefined,
  refs: ReadonlyArray<OntologyRecordRef> | undefined,
  fallback?: OntologyRecordFallback,
): OntologyRecordGuidance | undefined {
  if (!records) return undefined;
  const rows = Array.isArray(refs) ? refs : [];
  const rules: Array<{ rule: OntologyRule; sharedBody: boolean }> = [];
  const assertions: OntologyAssertion[] = [];
  for (const ref of rows) {
    const record = ref.recordId ? records[ref.recordId] : undefined;
    if (record?.kind === 'rule') rules.push({ rule: record, sharedBody: ref.sharedBody === true });
    else if (record?.kind === 'assertion') assertions.push(record);
  }
  // 规则正文优先；没有规则时读本体断言（definition.name + 值）。
  const activeRule = rules.find(({ rule, sharedBody }) => sharedBody && rule.status === 'active')
    ?? rules.find(({ rule }) => rule.status === 'active');
  if (activeRule) return ruleGuidance(activeRule.rule, fallback);
  const activeAssertion = assertions.find((assertion) => assertionStatus(records, assertion) === 'active');
  if (activeAssertion) {
    const body = renderAssertion(records, activeAssertion);
    if (body) {
      return {
        recordId: activeAssertion.id,
        status: 'active',
        body,
        applicableWhen: [],
        forbiddenWhen: [],
      };
    }
  }
  const anyRule = rules.find(({ sharedBody }) => sharedBody) ?? rules[0];
  if (anyRule) return ruleGuidance(anyRule.rule, fallback);
  const anyAssertion = assertions[0];
  if (anyAssertion) {
    const body = renderAssertion(records, anyAssertion);
    if (body) {
      return {
        recordId: anyAssertion.id,
        status: assertionStatus(records, anyAssertion),
        body,
        applicableWhen: [],
        forbiddenWhen: [],
      };
    }
  }
  return undefined;
}
