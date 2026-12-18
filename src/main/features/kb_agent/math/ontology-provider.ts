/** High-math ontology projection for unified knowledge-agent context.
 *  The shared ontology query remains the admission boundary; this provider only
 *  expands a math query and maps admitted rows into typed context records. */

import { runOntologyTaskQuery } from '../../cognition/ontology-md/task-query';
import type {
  OntologyQueryFactRow,
  OntologyQueryRuleRow,
  OntologyTaskQueryRequest,
  OntologyTaskQueryResult,
} from '../../cognition/ontology-md/task-query';
import type {
  OntologyContextPacket,
  OntologyContextRecordType,
} from '../../cognition/context/types';
import { analyzeMathQuery, type MathQueryUnderstanding } from './query-understanding';

export interface ReadMathOntologyInput {
  userId: string;
  query: string;
  at: string;
  spaceId?: string | null;
  agentId?: string | null;
  maxRecords?: number;
}

export interface MathOntologyProviderDeps {
  runQuery?: typeof runOntologyTaskQuery;
}

type MathDomainKind = NonNullable<OntologyContextPacket['records'][number]['domainKind']>;

const MATH_CONCEPTS = [
  ['函数', /函数|function/i],
  ['导数', /导数|求导|derivative/i],
  ['驻点', /驻点|临界点|critical point|stationary point/i],
  ['极值', /极值|extremum|extrema/i],
  ['闭区间最值', /闭区间.*最值|closed interval.*extrem/i],
  ['端点', /端点|endpoint/i],
  ['连续性', /连续|continuous|continuity/i],
  ['单调性', /单调|monotonic/i],
] as const;

const MATH_RELATIONS = [
  ['导数', '驻点', 'prerequisite'],
  ['驻点', '极值', 'prerequisite'],
  ['极值', '闭区间最值', 'prerequisite'],
  ['端点', '闭区间最值', 'prerequisite'],
  ['连续性', '闭区间最值', 'prerequisite'],
] as const;

function bounded(value: unknown, max = 1_200): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function citation(moduleId: string, recordId: string, version: number): string {
  return `[[ontology:${moduleId}/${recordId}@${version}]]`;
}

function conceptsIn(text: string): string[] {
  return MATH_CONCEPTS.filter(([, pattern]) => pattern.test(text)).map(([label]) => label);
}

function domainKind(text: string): MathDomainKind {
  if (/错因|易错|错误|mistake|error/i.test(text)) return 'mistake-rule';
  if (/方法|步骤|流程|method|procedure|algorithm/i.test(text)) return 'method';
  if (/定理|theorem|中值定理|罗尔|拉格朗日/i.test(text)) return 'theorem';
  if (/公式|formula|求导法则|=\s*[^=]+$/i.test(text)) return 'formula';
  return 'fact';
}

function recordType(kind: MathDomainKind, fallback: OntologyContextRecordType): OntologyContextRecordType {
  if (kind === 'fact') return fallback;
  return kind;
}

function confidenceForMatch(match: 'matched' | 'unknown' | 'not_matched'): number {
  if (match === 'matched') return 0.9;
  if (match === 'unknown') return 0.4;
  return 0.5;
}

function ownRecord(
  row: Extract<OntologyTaskQueryResult['records'][number], { kind: 'definition' | 'entity' }>,
  moduleId: string,
): OntologyContextPacket['records'][number] {
  const text = `${row.name}：${row.description}`;
  const concepts = conceptsIn([row.name, row.description, ...(row.kind === 'entity' ? row.aliases : [])].join(' '));
  return {
    recordId: row.id,
    moduleId,
    recordType: row.kind,
    statement: bounded(text),
    version: row.version,
    citation: citation(moduleId, row.id, row.version),
    confidence: row.certainty === 'inferred' ? 0.55 : row.certainty === 'unknown' ? 0.4 : 0.9,
    ...(concepts.length ? { relatedConcepts: concepts } : {}),
  };
}

function factRecord(row: OntologyQueryFactRow): OntologyContextPacket['records'][number] {
  const kind = row.domainKind ?? domainKind(`${row.source.label} ${row.statement}`);
  const concepts = conceptsIn(row.statement);
  const fallbackType: OntologyContextRecordType = row.source.recordId.startsWith('md-entity:')
    ? 'entity'
    : row.source.recordId.startsWith('md-concept:')
      ? 'definition'
      : 'fact';
  return {
    recordId: row.source.recordId,
    moduleId: row.module.id,
    recordType: recordType(kind, fallbackType),
    statement: bounded(row.statement),
    version: row.source.version,
    citation: row.citation,
    confidence: confidenceForMatch(row.match),
    domainKind: kind,
    ...(concepts.length ? { relatedConcepts: concepts } : {}),
  };
}

function ruleRecord(row: OntologyQueryRuleRow): OntologyContextPacket['records'][number] {
  const text = `${row.name} ${row.requirement} ${row.conversationGuidance ?? ''}`;
  const kind = domainKind(text);
  const concepts = conceptsIn(text);
  return {
    recordId: row.source.recordId,
    moduleId: row.module.id,
    recordType: recordType(kind, 'rule'),
    statement: bounded(row.conversationGuidance || row.requirement || row.name),
    version: row.source.version,
    citation: row.citation,
    confidence: confidenceForMatch(row.match),
    domainKind: kind,
    ...(row.applicableWhen?.length ? { applicableWhen: row.applicableWhen } : {}),
    ...(row.forbiddenWhen?.length ? { forbiddenWhen: row.forbiddenWhen } : {}),
    ...(concepts.length ? { relatedConcepts: concepts } : {}),
  };
}

function expandedQueries(input: string, understanding: MathQueryUnderstanding): string[] {
  const expansions = [
    input,
    understanding.concepts.join(' '),
    understanding.methods.join(' '),
    understanding.formulas.join(' '),
  ];
  if (understanding.problemType === 'closed-interval-extrema') {
    expansions.push('闭区间最值 连续性 导数 驻点 极值 端点');
    expansions.push('closed interval extrema critical points endpoints');
  }
  return [...new Set(expansions.map(value => value.trim()).filter(Boolean))];
}

function deriveRelations(records: OntologyContextPacket['records']): NonNullable<OntologyContextPacket['relations']> {
  const conceptsByRecord = records.map(record => ({
    record,
    concepts: new Set(record.relatedConcepts?.length
      ? record.relatedConcepts
      : conceptsIn(`${record.statement} ${record.citation}`)),
  }));
  const relations: NonNullable<OntologyContextPacket['relations']> = [];
  const seen = new Set<string>();
  const add = (fromRecordId: string, relation: 'depends-on' | 'prerequisite' | 'applies-to', toRecordId: string) => {
    if (fromRecordId === toRecordId) return;
    const key = `${fromRecordId}:${relation}:${toRecordId}`;
    if (seen.has(key)) return;
    seen.add(key);
    relations.push({ fromRecordId, relation, toRecordId });
  };
  for (const [fromConcept, toConcept, relation] of MATH_RELATIONS) {
    const exact = (concept: string) => conceptsByRecord.find(row => (
      row.record.recordType === 'entity'
      && (row.record.statement.startsWith(`${concept}：`) || row.record.statement.startsWith(`${concept} · `))
      && row.concepts.has(concept)
    ));
    const from = exact(fromConcept) ?? conceptsByRecord.find(row => row.concepts.has(fromConcept));
    const to = exact(toConcept) ?? conceptsByRecord.find(row => row.concepts.has(toConcept));
    if (from && to) add(from.record.recordId, relation, to.record.recordId);
  }
  const closedInterval = conceptsByRecord.find(row => (
    row.record.recordType === 'entity'
    && (row.record.statement.startsWith('闭区间最值：') || row.record.statement.startsWith('闭区间最值 · '))
  ))?.record.recordId;
  if (closedInterval) {
    for (const method of records.filter(record => record.domainKind === 'method').slice(0, 4)) {
      add(method.recordId, 'applies-to', closedInterval);
    }
  }
  return relations.slice(0, 12);
}

function conflictRelations(
  result: OntologyTaskQueryResult,
): NonNullable<OntologyContextPacket['relations']> {
  return result.conflicts.slice(0, 8).map(conflict => ({
    fromRecordId: conflict.sources[0]?.recordId || conflict.key,
    relation: 'conflicts-with' as const,
    toRecordId: conflict.sources[1]?.recordId || conflict.key,
  }));
}

function conflicts(
  result: OntologyTaskQueryResult,
): NonNullable<OntologyContextPacket['conflicts']> {
  return result.conflicts.slice(0, 8).map(conflict => ({
    key: conflict.key,
    state: conflict.state,
    values: conflict.values.slice(0, 10),
    sources: conflict.sources.slice(0, 10).map(source => ({
      value: bounded(source.value, 1_000) ?? '',
      match: bounded(source.match, 200) ?? '',
      recordId: source.recordId,
      moduleId: source.moduleId,
      version: source.version,
      sourceKind: source.sourceKind,
    })),
    omittedSourceCount: conflict.omittedSourceCount,
    recommendation: conflict.state === 'confirmed' ? 'review_sources' as const : 'confirm_sources' as const,
  }));
}

export async function readMathOntology(
  input: ReadMathOntologyInput,
  deps: MathOntologyProviderDeps = {},
): Promise<OntologyContextPacket> {
  const runQuery = deps.runQuery || runOntologyTaskQuery;
  const understanding = analyzeMathQuery(input.query);
  const maxRecords = Math.min(Math.max(Number(input.maxRecords ?? 8), 1), 40);
  const request: OntologyTaskQueryRequest = {
    userId: input.userId,
    query: input.query,
    queries: expandedQueries(input.query, understanding),
    at: input.at,
    purpose: 'kb_qa',
    taskKind: understanding.problemType,
    context: {
      ...(input.spaceId ? { workspaceId: input.spaceId } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      taskText: input.query,
      operation: 'inspect',
    },
    limits: {
      maxRecords: Math.max(10, maxRecords) * 4,
      maxFacts: Math.max(10, maxRecords) * 3,
      maxRules: Math.max(4, maxRecords),
    },
  };
  try {
    const result = await runQuery(request);
    const rows = [
      ...result.facts.map(factRecord),
      ...result.rules.map(ruleRecord),
      ...(Array.isArray(result.records) ? result.records : [])
        .filter((record): record is Extract<typeof record, { kind: 'definition' | 'entity' }> => (
          record.kind === 'definition' || record.kind === 'entity'
        ))
        .filter(record => conceptsIn(`${record.name} ${record.description}`).length > 0)
        .map(record => ownRecord(record, record.moduleId)),
    ];
    const seen = new Set<string>();
    const records = rows.filter(record => {
      const key = `${record.moduleId}/${record.recordId}@${record.version}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, maxRecords);
    const permissionFiltered = result.scopeExcluded.ownerOnly.records
      + result.scopeExcluded.otherScope.records > 0;
    return {
      query: input.query,
      modules: result.modules.slice(0, 12).map(module => ({
        moduleId: module.id,
        title: bounded(module.name, 200),
        version: result.revision,
        visibility: module.scope.kind,
      })),
      records,
      relations: [
        ...deriveRelations(records),
        ...conflictRelations(result),
      ].slice(0, 16),
      conflicts: conflicts(result),
      conflictsComplete: result.conflictsComplete,
      ...(records.length ? {} : { degradationReason: permissionFiltered ? 'permission_filtered' : 'ontology_empty' }),
    };
  } catch {
    return {
      query: input.query,
      modules: [],
      records: [],
      degradationReason: 'query_error',
    };
  }
}
