/** Shared context contracts for the knowledge-agent and core-agent runners.
 * These packets are projection views, never storage documents: the host owns
 * scope filtering, version admission and receipt accounting. */
import type { MathCandidateGraph } from '../../kb_agent/graph/math-graph-types';
import type { MathQueryUnderstanding } from '../../kb_agent/math/query-understanding';

export interface CognitionContextRequest {
  query: string;
  userId: string;
  mode: CognitionContextMode;
  traceId?: string;
  sessionId?: string;
  taskId?: string;
  taskRunId?: string;
  spaceId?: string | null;
  dir?: string | null;
  cid?: string | null;
  agentId?: string | null;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  attachmentPaths?: string[];
  maxKbChunks?: number;
  maxOntologyRecords?: number;
  maxKstarAssets?: number;
  /** Optional override; agent/core modes default to bounded embedding recall. */
  semanticKstar?: boolean;
  tokenBudget?: number;
  allowTools?: boolean;
}

export type CognitionContextMode = 'strict_kb' | 'kb_agent' | 'core_agent';

export interface KBContextPacket {
  query: string;
  scope: {
    userId: string;
    spaceId?: string | null;
    dir?: string | null;
  };
  chunks: Array<{
    chunkId: string;
    path: string;
    chunkIndex: number;
    title?: string | null;
    text: string;
    score: number;
    citation: string;
    source: 'library' | 'attachment';
    scope: 'global' | 'space' | 'conversation';
  }>;
  noMaterial?: boolean;
  reason?: 'no_material' | 'low_confidence';
}

export type OntologyContextRecordType =
  | 'concept'
  | 'definition'
  | 'theorem'
  | 'formula'
  | 'method'
  | 'mistake-rule'
  | 'fact'
  | 'rule'
  | 'entity'
  | 'example'
  | 'exercise';

export interface OntologyContextPacket {
  query: string;
  modules: Array<{
    moduleId: string;
    title: string;
    version: number;
    visibility: 'personal' | 'project' | 'workspace';
  }>;
  records: Array<{
    recordId: string;
    moduleId: string;
    recordType: OntologyContextRecordType;
    statement: string;
    version: number;
    citation: string;
    confidence: number;
    domainKind?: 'theorem' | 'formula' | 'method' | 'mistake-rule' | 'concept' | 'example' | 'exercise' | 'fact';
    applicableWhen?: string[];
    forbiddenWhen?: string[];
    prerequisites?: string[];
    relatedConcepts?: string[];
  }>;
  relations?: Array<{
    fromRecordId: string;
    relation: 'depends-on' | 'prerequisite' | 'applies-to' | 'conflicts-with';
    toRecordId: string;
  }>;
  conflicts?: Array<{
    key: string;
    state: 'potential' | 'confirmed';
    values: string[];
    sources: Array<{
      value: string;
      match: string;
      recordId: string;
      moduleId: string;
      version: number;
      sourceKind: string;
    }>;
    omittedSourceCount: number;
    recommendation: 'review_sources' | 'confirm_sources';
  }>;
  conflictsComplete?: boolean;
  degradationReason?:
    | 'ontology_empty'
    | 'permission_filtered'
    | 'query_error'
    | 'disabled_by_mode';
}

export type KstarContextAssetType =
  | 'method'
  | 'skill'
  | 'mistake-rule'
  | 'checklist'
  | 'forecast'
  | 'fact'
  | 'rule'
  | 'cognition';

export interface KstarContextPacket {
  query: string;
  applicableRules: Array<{
    ruleId: string;
    statement: string;
    source: 'ontology' | 'kstar' | 'runtime';
  }>;
  applicableAssets: Array<{
    assetId: string;
    assetType: KstarContextAssetType;
    title: string;
    statement: string;
    version: string;
    citation: string;
    confidence: number;
    status: 'active' | 'candidate' | 'deprecated';
    evidenceRefs: string[];
  }>;
  relatedPastTasks: Array<{
    taskId: string;
    requirementId?: string;
    title?: string;
    summary: string;
    outcome: 'success' | 'failure' | 'partial' | 'unknown';
    similarity: number;
    problemType?: string;
    citation: string;
    evidenceRefs: string[];
  }>;
  forecasts: Array<{
    forecastId: string;
    requirementId?: string;
    risk: string;
    recommendedAction: string;
    status: 'active' | 'candidate' | 'expired';
    severity?: 'high' | 'medium' | 'low';
    confidence?: number;
    evidenceRefs: string[];
    citation: string;
  }>;
  evidenceRefs: string[];
  degradationReason?:
    | 'kstar_empty'
    | 'permission_filtered'
    | 'hooks_not_ready'
    | 'seed_not_materialized'
    | 'no_related_task'
    | 'query_error'
    | 'disabled_by_mode';
}

export interface UnifiedCognitionContextPacket {
  schemaVersion: 2;
  userId: string;
  traceId: string;
  mode: CognitionContextMode;
  query: string;
  kb: KBContextPacket;
  ontology: OntologyContextPacket;
  kstar: KstarContextPacket;
  intent?: MathQueryUnderstanding;
  /** Optional GraphRAG-derived candidate / approved subgraph. It is bounded and
   *  must never be confused with confirmed ontology. */
  mathGraph?: MathCandidateGraph;
  citations: {
    kb: string[];
    ontology: string[];
    kstar: string[];
    mathGraph?: string[];
  };
  receipts: {
    readReceiptIds: string[];
    injectionReceiptIds: string[];
    graphReadReceiptIds?: string[];
  };
  degradation: {
    kb?: string;
    ontology?: string;
    kstar?: string;
    mathGraph?: string;
  };
  tokenBudget: {
    kb: number;
    ontology: number;
    kstar: number;
    mathGraph?: number;
    total: number;
  };
}
