/** Shared task-scoped ONTOLOGY.md query contract and entrypoint. */
import type { OntologyTaskScopeContext } from '../ontology-primitives';
import type { AssetRuntimeContext } from '../runtime-eligibility';
import type { OntologyQueryReadRef } from '../ontology-shared/query-receipt';
import { runOntologyMdTaskQuery } from './query';

export type OntologyTaskQueryContext = OntologyTaskScopeContext & AssetRuntimeContext;

export interface OntologyTaskQueryLimits {
  maxModules: number;
  maxRecords: number;
  maxFacts: number;
  maxUncertainFacts: number;
  maxRules: number;
  maxConflicts: number;
}

export interface OntologyTaskQueryRequest {
  userId: string;
  context?: OntologyTaskQueryContext;
  query: string;
  queries?: string[];
  moduleId?: string;
  at: string;
  purpose?: string;
  taskKind?: string;
  entityId?: string;
  limits?: Partial<OntologyTaskQueryLimits>;
}

export type OntologyDomainKind =
  | 'theorem'
  | 'formula'
  | 'method'
  | 'mistake-rule'
  | 'concept'
  | 'example'
  | 'exercise'
  | 'fact';

export interface OntologyValidity {
  from: string | null;
  until: string | null;
  precision: 'day' | 'month';
  timezone: string;
}

export interface OntologyQueryFactRow {
  match: 'matched' | 'unknown';
  statement: string;
  validity: OntologyValidity;
  module: { id: string; name?: string };
  citation: string;
  domainKind?: OntologyDomainKind;
  source: { recordId: string; version: number; label: string; kind: 'user' | 'candidate' | 'legacy' };
}

export interface OntologyQueryRuleRow {
  name: string;
  requirement: string;
  strength: 'required' | 'default' | 'suggestion' | 'logic';
  match: 'matched' | 'not_matched' | 'unknown';
  exception: string;
  applicableWhen?: string[];
  forbiddenWhen?: string[];
  conversationGuidance?: string;
  domainKind?: OntologyDomainKind;
  effect: { kind: string; entityName?: string; [key: string]: unknown };
  module: { id: string; name: string };
  citation: string;
  source: { recordId: string; version: number; label: string; kind: 'user' | 'candidate' | 'legacy' };
  retrieval?: 'lexical' | 'semantic';
  semanticScore?: number;
}

export interface OntologyQueryConflict {
  key: string;
  values: string[];
  state: 'potential' | 'confirmed';
  sources: Array<{ value: string; match: string; recordId: string; moduleId: string; version: number; sourceKind: string }>;
  omittedSourceCount: number;
}

/** Counts of active content the task scope excludes. Counts only: no record ids, names or bodies cross the boundary. */
export interface OntologyTaskScopeExcluded {
  ownerOnly: { modules: number; records: number };
  otherScope: { modules: number; records: number };
}

export type OntologyTaskRecordRow =
  | {
      kind: 'definition';
      id: string;
      moduleId: string;
      name: string;
      description: string;
      version: number;
      certainty?: 'confirmed' | 'inferred' | 'unknown';
      [key: string]: unknown;
    }
  | {
      kind: 'entity';
      id: string;
      moduleId: string;
      name: string;
      description: string;
      aliases: string[];
      version: number;
      certainty?: 'confirmed' | 'inferred' | 'unknown';
      [key: string]: unknown;
    }
  | {
      kind: 'module' | 'assertion' | 'rule' | 'reference';
      id: string;
      moduleId?: string;
      version: number;
      [key: string]: unknown;
    };

export interface OntologyTaskQueryResult {
  query: string;
  at: string;
  modules: Array<{ id: string; name: string; scope: { kind: 'personal' | 'project' | 'workspace'; id?: string } }>;
  availableModules?: Array<{ id: string; name: string; scope: { kind: 'personal' | 'project' | 'workspace'; id?: string } }>;
  revision: number;
  records: OntologyTaskRecordRow[];
  facts: OntologyQueryFactRow[];
  uncertainFacts: OntologyQueryFactRow[];
  rules: OntologyQueryRuleRow[];
  conflicts: OntologyQueryConflict[];
  conflictsComplete: boolean;
  searchTruncated: boolean;
  truncated: { facts: number; uncertainFacts: number; rules: number; modules: number; records: number };
  scopeExcluded: OntologyTaskScopeExcluded;
  queryScope: 'task_topic_search_not_owner_inventory';
  sourceCoverage: { complete: boolean };
  useBoundary: string;
  readRefs: OntologyQueryReadRef[];
}

export const ONTOLOGY_TASK_USAGE_RECEIPT_POLICY = 'If a fact or rule materially informs the final answer, copy its citation marker exactly into that answer. The host records use only when the same-turn query returned that exact version and the marker appears in the persisted reply. This does not prove external action execution or effectiveness.';
export const ONTOLOGY_TASK_USE_BOUNDARY = 'The read receipt means this tool produced a result containing the cited record versions; it does not prove adoption or execution. A rule match does not mean rule execution. If any truncated count is nonzero, searchTruncated is true, or sourceCoverage.complete is false, this result is incomplete and cannot certify that all requirements were checked.';

export async function runOntologyTaskQuery(
  request: OntologyTaskQueryRequest,
): Promise<OntologyTaskQueryResult> {
  return runOntologyMdTaskQuery(request, { useBoundary: ONTOLOGY_TASK_USE_BOUNDARY });
}
