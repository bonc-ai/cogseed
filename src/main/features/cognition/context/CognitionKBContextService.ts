/** Unified read projection for knowledge-agent and core-agent turns.
 * Each source keeps its native admission gate; this service only merges bounded,
 * citation-bearing views. It deliberately does not index ontology JSON or raw
 * KSTAR episodes into the vector store. */

import { createHash, randomUUID } from 'node:crypto';
import { createLogger } from '../../../logger';
import { askMaterials } from '../../../model/core-agent/ask-materials';
import { runOntologyTaskQuery } from '../ontology-md/task-query';
import { analyzeMathQuery } from '../../kb_agent/math/query-understanding';
import { readMathOntology } from '../../kb_agent/math/ontology-provider';
import {
  readKstarAssets,
  readKstarExperience,
  type KstarExperienceResult,
} from '../../kb_agent/kstar/experience-provider';
import { listAbilityAssets } from '../../recall/asset-service';
import { retrieveLocalMathGraph } from '../../kb_agent/graph/math-graph-local-provider';
import type { MathCandidateGraph } from '../../kb_agent/graph/math-graph-types';
import { recordCognitionContextTrace, type RecordCognitionContextTraceInput } from './receipts';
import type {
  CognitionContextMode,
  CognitionContextRequest,
  KBContextPacket,
  KstarContextPacket,
  OntologyContextPacket,
  UnifiedCognitionContextPacket,
} from './types';

const log = createLogger('cognition-context');

const CONTEXT_STATEMENT_MAX_CHARS = 1_200;

export const KB_AGENT_TOOL_ALLOWLIST = Object.freeze([
  'kb_list',
  'kb_search',
  'kb_read',
  'material_search',
  'material_list',
  'kb_context',
  'create_artifact',
]);

export const KB_AGENT_TOOL_DENYLIST = Object.freeze([
  'bash',
  'write_file',
  'edit_file',
  'delete_file',
  'create_cognition',
  'edit_cognition',
  'messaging_send',
  'messaging_send_file',
  'p3394_send',
  'list_connector_tools',
  'call_connector_tool',
  'add_custom_connector',
]);

export interface RetrieveMathGraphDeps {
  userId: string;
  domain: string;
  query: string;
  seedLabels?: string[];
  maxNodes?: number;
  maxHops?: number;
  maxEdges?: number;
  includeCandidate?: boolean;
}

export interface BuildCognitionContextDeps {
  askMaterials?: typeof askMaterials;
  runOntologyTaskQuery?: typeof runOntologyTaskQuery;
  readMathOntology?: typeof readMathOntology;
  listAbilityAssets?: typeof listAbilityAssets;
  readKstarExperience?: typeof readKstarExperience;
  retrieveMathGraph?: (input: RetrieveMathGraphDeps) => Promise<MathCandidateGraph>;
  recordTrace?: (input: RecordCognitionContextTraceInput) => Promise<void>;
  now?: () => Date;
}

function boundedText(value: unknown, max = CONTEXT_STATEMENT_MAX_CHARS): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function kbPacketFromHits(
  input: CognitionContextRequest,
  result: Awaited<ReturnType<typeof askMaterials>>,
): KBContextPacket {
  return {
    query: input.query,
    scope: {
      userId: input.userId,
      ...(input.spaceId !== undefined ? { spaceId: input.spaceId } : {}),
      ...(input.dir !== undefined ? { dir: input.dir } : {}),
    },
    chunks: result.hits.slice(0, input.maxKbChunks ?? 8).map(hit => ({
      chunkId: `${hit.path}#chunk:${hit.chunkIdx}`,
      path: hit.path,
      chunkIndex: hit.chunkIdx,
      ...(hit.title ? { title: hit.title } : {}),
      text: boundedText(hit.snippet, 2_000),
      score: Number(hit.score.toFixed(6)),
      citation: `${hit.path}#chunk ${hit.chunkIdx}`,
      source: hit.source,
      scope: hit.scope,
    })),
    ...(result.hasEvidence ? {} : { noMaterial: true }),
    ...(result.reason ? { reason: result.reason } : {}),
  };
}

async function buildOntologyPacket(
  input: CognitionContextRequest,
  deps: BuildCognitionContextDeps,
  now: Date,
): Promise<OntologyContextPacket> {
  if (input.mode === 'strict_kb') {
    return { query: input.query, modules: [], records: [], degradationReason: 'disabled_by_mode' };
  }
  const readOntology = deps.readMathOntology || readMathOntology;
  return readOntology({
    userId: input.userId,
    query: input.query,
    at: now.toISOString().slice(0, 10),
    ...(input.spaceId ? { spaceId: input.spaceId } : {}),
    ...(input.agentId ? { agentId: input.agentId } : {}),
    maxRecords: input.maxOntologyRecords ?? 8,
  }, {
    runQuery: deps.runOntologyTaskQuery || runOntologyTaskQuery,
  });
}

async function buildKstarPacket(
  input: CognitionContextRequest,
  deps: BuildCognitionContextDeps,
): Promise<KstarContextPacket> {
  if (input.mode === 'strict_kb') {
    return {
      query: input.query,
      applicableRules: [],
      applicableAssets: [],
      relatedPastTasks: [],
      forecasts: [],
      evidenceRefs: [],
      degradationReason: 'disabled_by_mode',
    };
  }
  try {
    const understanding = analyzeMathQuery(input.query);
    const readExperience = deps.readKstarExperience || readKstarExperience;
    const experienceInput = {
      userId: input.userId,
      query: input.query,
      ...(input.cid ? { cid: input.cid } : {}),
      ...(input.spaceId ? { workspaceId: input.spaceId } : {}),
      problemType: understanding.problemType,
      concepts: understanding.concepts,
      semantic: input.semanticKstar !== false,
      maxPastTasks: 3,
      maxForecasts: 3,
    };
    const [assetResult, experience] = await Promise.all([
      readKstarAssets({
        ...experienceInput,
        ...(input.agentId ? { agentId: input.agentId } : {}),
        maxAssets: input.maxKstarAssets ?? 6,
      }, {
        listAssets: deps.listAbilityAssets || listAbilityAssets,
      }),
      readExperience(experienceInput) as Promise<KstarExperienceResult>,
    ]);
    const { applicableAssets } = assetResult;
    return {
      query: input.query,
      applicableRules: [],
      applicableAssets,
      relatedPastTasks: experience.relatedPastTasks,
      forecasts: experience.forecasts,
      evidenceRefs: [...new Set([
        ...applicableAssets.flatMap(asset => asset.evidenceRefs),
        ...experience.relatedPastTasks.flatMap(task => task.evidenceRefs),
        ...experience.forecasts.flatMap(forecast => forecast.evidenceRefs),
      ])],
      ...(applicableAssets.length || experience.relatedPastTasks.length || experience.forecasts.length
        ? {}
        : {
          degradationReason: assetResult.degradationReason === 'query_error'
            ? 'query_error'
            : experience.degradationReason ?? assetResult.degradationReason ?? 'kstar_empty',
        }),
    };
  } catch {
    return {
      query: input.query,
      applicableRules: [],
      applicableAssets: [],
      relatedPastTasks: [],
      forecasts: [],
      evidenceRefs: [],
      degradationReason: 'query_error',
    };
  }
}

function estimatedTokens(text: string): number {
  // Coarse host-side budget guard. Exact provider tokenization must not run here.
  const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length;
  const ascii = text.length - cjk;
  return Math.max(1, Math.round(cjk * 0.75 + ascii / 4));
}

function contextAsText(packet: UnifiedCognitionContextPacket): string {
  return JSON.stringify(packet);
}

export function formatCognitionContextPrompt(packet: UnifiedCognitionContextPacket): string {
  const intentLines = packet.intent ? [
    `- intent: ${packet.intent.intent}`,
    ...(packet.intent.problemType ? [`- problemType: ${packet.intent.problemType}`] : []),
    ...(packet.intent.concepts.length ? [`- concepts: ${packet.intent.concepts.join(', ')}`] : []),
  ] : [];
  const kbLines = packet.kb.chunks.map(chunk =>
    `- [KB] ${chunk.citation} score=${chunk.score.toFixed(4)}\n  ${chunk.text}`,
  );
  const ontologyLines = packet.ontology.records.map(record =>
    `- [Ontology/${record.domainKind || record.recordType}] ${record.citation} ${record.statement}`,
  );
  const ontologyRelationLines = (packet.ontology.relations ?? []).map(relation =>
    `- [Ontology relation] ${relation.fromRecordId} ${relation.relation} ${relation.toRecordId}`,
  );
  const kstarLines = packet.kstar.applicableAssets.map(asset =>
    `- [KSTAR${asset.status === 'candidate' ? '/candidate' : ''}] ${asset.citation} ${asset.statement}`,
  );
  const kstarTaskLines = packet.kstar.relatedPastTasks.map(task =>
    `- [KSTAR past/${task.outcome}] ${task.citation} ${task.title ? `${task.title} — ` : ''}${task.summary}`,
  );
  const kstarForecastLines = packet.kstar.forecasts.map(forecast =>
    `- [KSTAR forecast/${forecast.status}] ${forecast.citation} risk=${forecast.risk}; action=${forecast.recommendedAction}`,
  );
  const graphNodes = packet.mathGraph?.nodes ?? [];
  const graphNodeById = new Map(graphNodes.map(node => [node.nodeId, node]));
  const graphNodeLines = graphNodes.map(node => {
    const status = node.status === 'approved' ? '' : '/candidate';
    return `- [Graph${status}] ${node.nodeType}: ${node.name} — ${node.statement ?? ''} [mathgraph:node:${node.nodeId}]`;
  });
  const graphEdgeLines = packet.mathGraph?.edges.map(edge => {
    const from = graphNodeById.get(edge.fromNodeId)?.name ?? edge.fromNodeId;
    const to = graphNodeById.get(edge.toNodeId)?.name ?? edge.toNodeId;
    const allEndpointNodes = [edge.fromNodeId, edge.toNodeId]
      .map(id => graphNodeById.get(id))
      .filter(Boolean) as typeof graphNodes;
    const status = allEndpointNodes.some(node => node.status !== 'approved') ? '/candidate' : '';
    return `- [Graph relation${status}] ${from} ${edge.relation} ${to}`;
  }) ?? [];
  const graphLines = [...graphNodeLines, ...graphEdgeLines];
  const degradationLines = Object.entries(packet.degradation)
    .filter(([, reason]) => Boolean(reason))
    .map(([source, reason]) => `- ${source}: ${reason}`);
  return [
    '## Unified cognition context',
    'Use only the evidence below for factual claims. Cite each claim with the exact marker.',
    intentLines.length ? ['Query understanding:', ...intentLines].join('\n') : '',
    packet.kb.noMaterial ? 'KB: no material.' : ['KB evidence:', ...kbLines].join('\n'),
    packet.ontology.records.length
      ? ['Ontology evidence:', ...ontologyLines, ...ontologyRelationLines].join('\n')
      : `Ontology: unavailable${packet.ontology.degradationReason ? ` (${packet.ontology.degradationReason})` : ''}.`,
    packet.kstar.applicableAssets.length
    || packet.kstar.relatedPastTasks.length
    || packet.kstar.forecasts.length
    ? ['KSTAR experience:',
      ...[...kstarLines, ...kstarTaskLines, ...kstarForecastLines]].join('\n') : `KSTAR: unavailable${packet.kstar.degradationReason ? ` (${packet.kstar.degradationReason})` : ''}.`,
    packet.mathGraph?.nodes.length || packet.mathGraph?.edges.length ? ['Math knowledge graph (candidate unless marked approved):', ...graphLines].join('\n') : `Math graph: unavailable${packet.mathGraph?.degradationReason ? ` (${packet.mathGraph.degradationReason})` : ''}.`,
    degradationLines.length ? ['Degradation:', ...degradationLines].join('\n') : 'Degradation: none.',
    `Trace: ${packet.traceId}`,
  ].join('\n\n');
}

function emptyLocalGraph(userId: string): MathCandidateGraph {
  return {
    graphId: `math-graph:${userId}:math-calculus`,
    userId,
    domain: 'math-calculus',
    status: 'empty',
    nodes: [],
    edges: [],
    evidence: [],
    traversal: [],
    citations: [],
    degradationReason: 'graph_unavailable',
    tokenEstimate: 0,
  };
}

export async function buildCognitionKBContext(
  input: CognitionContextRequest,
  deps: BuildCognitionContextDeps = {},
): Promise<UnifiedCognitionContextPacket> {
  const now = deps.now ? deps.now() : new Date();
  const contextStartedAt = Date.now();
  const understanding = analyzeMathQuery(input.query);
  const [kbResult, ontologyPacket, kstarPacket, mathGraphResult] = await Promise.all([
    (deps.askMaterials || askMaterials)({
      userId: input.userId,
      ...(input.spaceId ? { spaceId: input.spaceId } : {}),
      ...(input.dir ? { dir: input.dir } : {}),
      ...(input.cid && input.mode !== 'strict_kb' ? { cid: input.cid, attachments: true } : {}),
      query: input.query,
      k: input.maxKbChunks ?? 8,
    }),
    buildOntologyPacket(input, deps, now),
    buildKstarPacket(input, deps),
    input.mode === 'strict_kb'
      ? Promise.resolve(undefined as MathCandidateGraph | undefined)
      : (deps.retrieveMathGraph || retrieveLocalMathGraph)({
          userId: input.userId,
          domain: 'math-calculus',
          query: input.query,
          seedLabels: [understanding.problemType, ...understanding.concepts].filter(Boolean),
          maxNodes: 12,
          maxHops: 1,
          maxEdges: 20,
          includeCandidate: true,
        }).catch(() => emptyLocalGraph(input.userId)),
  ]);
  const kb = kbPacketFromHits(input, kbResult);
  const mathGraph = input.mode === 'strict_kb'
    ? undefined
    : mathGraphResult ?? emptyLocalGraph(input.userId);
  const packet: UnifiedCognitionContextPacket = {
    schemaVersion: 2,
    userId: input.userId,
    traceId: input.traceId ?? randomUUID(),
    mode: input.mode,
    query: input.query,
    intent: understanding,
    kb,
    ontology: ontologyPacket,
    kstar: kstarPacket,
    mathGraph,
    citations: {
      kb: kb.chunks.map(chunk => chunk.citation),
      ontology: ontologyPacket.records.map(record => record.citation),
      kstar: [
        ...kstarPacket.applicableAssets.map(asset => asset.citation),
        ...kstarPacket.relatedPastTasks.map(task => task.citation),
        ...kstarPacket.forecasts.map(forecast => forecast.citation),
      ],
      mathGraph: mathGraph?.citations ?? [],
    },
    receipts: {
      readReceiptIds: [
        ...kb.chunks.map(chunk => `kb-read:${chunk.chunkId}`),
        ...ontologyPacket.records.map(record => `ontology-read:${record.citation}`),
        ...(mathGraph?.nodes.map(node => `math-graph-node-read:${node.nodeId}`) ?? []),
        ...(mathGraph?.edges.map(edge => `math-graph-edge-read:${edge.edgeId}`) ?? []),
      ],
      injectionReceiptIds: [
        ...kstarPacket.applicableAssets.map(asset => `kstar-inject:${asset.citation}`),
        ...kstarPacket.relatedPastTasks.map(task => `kstar-inject:${task.citation}`),
        ...kstarPacket.forecasts.map(forecast => `kstar-inject:${forecast.citation}`),
      ],
      graphReadReceiptIds: mathGraph?.nodes.map(node => `math-graph-read:${node.nodeId}`) ?? [],
    },
    degradation: {
      ...(kb.noMaterial && kb.reason ? { kb: kb.reason } : {}),
      ...(ontologyPacket.degradationReason ? { ontology: ontologyPacket.degradationReason } : {}),
      ...(kstarPacket.degradationReason ? { kstar: kstarPacket.degradationReason } : {}),
      ...(mathGraph?.degradationReason ? { mathGraph: mathGraph.degradationReason } : {}),
    },
    tokenBudget: {
      kb: estimatedTokens(JSON.stringify(kb)),
      ontology: estimatedTokens(JSON.stringify(ontologyPacket)),
      kstar: estimatedTokens(JSON.stringify(kstarPacket)),
      mathGraph: estimatedTokens(JSON.stringify(mathGraph ?? {})),
      total: estimatedTokens(contextAsText({ kb, ontology: ontologyPacket, kstar: kstarPacket, mathGraph } as UnifiedCognitionContextPacket)),
    },
  };
  if (input.taskRunId && deps.recordTrace) {
    try {
      await deps.recordTrace({
        userId: input.userId,
        traceId: packet.traceId,
        taskRunId: input.taskRunId,
        entry: input.mode === 'core_agent' ? 'core_agent' : input.mode === 'kb_agent' ? 'kbqa_agent' : 'kbqa_strict',
        mode: input.mode,
        eventType: 'context_built',
        query: input.query,
        packet,
        latencyMs: Date.now() - contextStartedAt,
        tokenCost: packet.tokenBudget.total,
      });
    } catch (error) {
      log.warn('cognition context trace write failed', { traceId: packet.traceId, error: (error as Error).message });
    }
  }
  return packet;
}

export type CognitionAnswerVerificationStatus =
  | 'pass'
  | 'rewrite'
  | 'no-answer'
  | 'low-confidence'
  | 'strip-citations';

export interface MathAnswerOracle {
  /** Exact citation markers the answer must include in evaluation mode. */
  expectedCitations?: string[];
  /** Terms a correct evaluation answer must contain. */
  requiredTerms?: string[];
  /** Terms that make an evaluation answer invalid. */
  forbiddenTerms?: string[];
}

export interface VerifyCognitionAnswerOptions {
  mathOracle?: MathAnswerOracle;
}

export interface CognitionAnswerVerification {
  status: CognitionAnswerVerificationStatus;
  hallucinatedCitations: string[];
  unsupportedSourceTypes: Array<'kb' | 'ontology' | 'kstar' | 'mathGraph'>;
  candidateCitations: string[];
  issues: string[];
  citedCitations: ReturnType<typeof extractUnifiedCitations>;
}

export type CognitionCitationSource = 'kb' | 'ontology' | 'kstar' | 'mathGraph';

export interface CognitionCitationView {
  source: CognitionCitationSource;
  citation: string;
  title: string;
  statement?: string;
  status?: string;
  kind?: string;
  targetId?: string;
  taskId?: string;
  moduleId?: string;
  version?: number;
  path?: string;
  chunkIdx?: number;
  scope?: string;
  spaceId?: string;
}

export interface CognitionCitationsPayload {
  traceId: string;
  sources: CognitionCitationView[];
  counts: Record<CognitionCitationSource, number>;
  conflicts: NonNullable<UnifiedCognitionContextPacket['ontology']['conflicts']>;
  verification: Pick<CognitionAnswerVerification, 'status' | 'candidateCitations' | 'issues'>;
  degradation: UnifiedCognitionContextPacket['degradation'];
}

function extractUnifiedCitations(answer: string): { kb: string[]; ontology: string[]; kstar: string[]; mathGraph: string[] } {
  const kb = [...new Set([...answer.matchAll(/([A-Za-z0-9._\-/\u3400-\u9fff]+)#chunk\s*(\d+)/g)]
    .map(match => `${match[1]}#chunk ${match[2]}`))];
  const ontology = [...new Set([...answer.matchAll(/\[\[?(ontology:[^\]\n]+)\]?\]?/gi)]
    .map(match => match[1]))];
  const kstar = [...new Set([...answer.matchAll(/\[?(kstar:[^\]\s,，。;；)]+)/gi)]
    .map(match => match[1]))];
  const mathGraph = [...new Set([...answer.matchAll(/\[?(mathgraph:(?:node|edge):[^\]\s,，。;；)]+)/gi)]
    .map(match => match[1]))];
  return { kb, ontology, kstar, mathGraph };
}

/** Deterministic citation reconciliation across the three unified sources.
 * Semantic claim judging remains caller-specific; this catches fake citations
 * before the answer reaches the knowledge workbench. */
export function verifyCognitionAnswer(
  answer: string,
  packet: Pick<UnifiedCognitionContextPacket, 'citations'> & Partial<Pick<UnifiedCognitionContextPacket, 'kstar' | 'mathGraph'>>,
  options: VerifyCognitionAnswerOptions = {},
): CognitionAnswerVerification {
  const cited = extractUnifiedCitations(answer);
  const normalize = (value: string) => value.replace(/^\[\[?/, '').replace(/\]\]?$/, '');
  const allowed = {
    kb: new Set(packet.citations.kb),
    ontology: new Set(packet.citations.ontology.map(normalize)),
    kstar: new Set(packet.citations.kstar.map(normalize)),
    mathGraph: new Set(packet.citations.mathGraph ?? []),
  };
  const hallucinatedCitations = [
    ...cited.kb.filter(citation => !allowed.kb.has(citation)),
    ...cited.ontology.map(normalize).filter(citation => !allowed.ontology.has(citation)),
    ...cited.kstar.map(normalize).filter(citation => !allowed.kstar.has(citation)),
    ...cited.mathGraph.filter(citation => !allowed.mathGraph.has(citation)),
  ];
  const unsupportedSourceTypes: CognitionAnswerVerification['unsupportedSourceTypes'] = [];
  if (cited.kb.length && !allowed.kb.size) unsupportedSourceTypes.push('kb');
  if (cited.ontology.length && !allowed.ontology.size) unsupportedSourceTypes.push('ontology');
  if (cited.kstar.length && !allowed.kstar.size) unsupportedSourceTypes.push('kstar');
  if (cited.mathGraph.length && !(packet.citations.mathGraph?.length)) unsupportedSourceTypes.push('mathGraph');
  const candidateCitations = new Set<string>();
  for (const asset of packet.kstar?.applicableAssets ?? []) {
    if (asset.status === 'candidate') candidateCitations.add(normalize(asset.citation));
  }
  for (const forecast of packet.kstar?.forecasts ?? []) {
    if (forecast.status === 'candidate') candidateCitations.add(normalize(forecast.citation));
  }
  for (const node of packet.mathGraph?.nodes ?? []) {
    if (node.status !== 'approved' && node.status !== 'rejected' && node.status !== 'deprecated') {
      candidateCitations.add(`mathgraph:node:${node.nodeId}`);
    }
  }
  for (const edge of packet.mathGraph?.edges ?? []) {
    if (edge.status !== 'approved' && edge.status !== 'rejected' && edge.status !== 'deprecated') {
      candidateCitations.add(`mathgraph:edge:${edge.edgeId}`);
    }
  }
  const citedCandidates = [...candidateCitations].filter(citation => answer.includes(citation));
  const disclosureText = answer.replace(/(?:kstar|mathgraph):[^\s,，。;；)\]]+/gi, '');
  const disclosesCandidates = /候选|待确认|未经确认|needs?\s+review|candidate/i.test(disclosureText);
  const issues: string[] = [];
  if (citedCandidates.length && !disclosesCandidates) {
    issues.push('candidate_citation_not_disclosed');
  }
  const oracle = options.mathOracle;
  if (oracle) {
    const citedForOracle = {
      kb: new Set(cited.kb),
      ontology: new Set(cited.ontology.map(normalize)),
      kstar: new Set(cited.kstar.map(normalize)),
      mathGraph: new Set(cited.mathGraph),
    };
    const missingCitations = (oracle.expectedCitations ?? [])
      .filter(citation => !citedForOracle.kb.has(citation)
        && !citedForOracle.ontology.has(normalize(citation))
        && !citedForOracle.kstar.has(normalize(citation))
        && !citedForOracle.mathGraph.has(citation));
    if (missingCitations.length) issues.push(`missing_expected_citations:${missingCitations.join(',')}`);
    const missingTerms = (oracle.requiredTerms ?? []).filter(term => !answer.toLocaleLowerCase().includes(term.toLocaleLowerCase()));
    if (missingTerms.length) issues.push(`missing_required_terms:${missingTerms.join(',')}`);
    const forbiddenTerms = (oracle.forbiddenTerms ?? []).filter(term => answer.toLocaleLowerCase().includes(term.toLocaleLowerCase()));
    if (forbiddenTerms.length) issues.push(`forbidden_terms:${forbiddenTerms.join(',')}`);
  }
  const noAnswer = !String(answer ?? '').trim()
    || (/未找到|没有找到|资料未说明|没有(?:足够|相关)?信息|无法回答|不能回答|not found|insufficient|cannot answer|no relevant/i.test(answer)
      && cited.kb.length + cited.ontology.length + cited.kstar.length + cited.mathGraph.length === 0);
  const status: CognitionAnswerVerificationStatus = hallucinatedCitations.length || unsupportedSourceTypes.length
    ? 'strip-citations'
    : issues.length
      ? 'rewrite'
      : noAnswer
        ? 'no-answer'
        : packet.citations.kb.length || packet.citations.ontology.length || packet.citations.kstar.length || packet.citations.mathGraph?.length
          ? 'pass'
          : 'low-confidence';
  return {
    status,
    hallucinatedCitations,
    unsupportedSourceTypes,
    candidateCitations: [...candidateCitations],
    issues,
    citedCitations: cited,
  };
}

/** Project only citations that actually appear in the answer into stable UI data. */
export function buildCognitionCitations(
  packet: UnifiedCognitionContextPacket,
  verification: CognitionAnswerVerification,
): CognitionCitationsPayload {
  const cited = verification.citedCitations;
  const kbCitations = new Set(cited.kb);
  const ontologyCitations = new Set(cited.ontology.map(value => value.replace(/^\[\[?/, '').replace(/\]\]?$/, '')));
  const kstarCitations = new Set(cited.kstar.map(value => value.replace(/^\[\[?/, '').replace(/\]\]?$/, '')));
  const graphCitations = new Set(cited.mathGraph);
  const sources: CognitionCitationView[] = [];

  for (const chunk of packet.kb.chunks) {
    if (!kbCitations.has(chunk.citation)) continue;
    sources.push({
      source: 'kb',
      citation: chunk.citation,
      title: chunk.title || chunk.path,
      statement: chunk.text,
      kind: 'kb-chunk',
      path: chunk.path,
      chunkIdx: chunk.chunkIndex,
      scope: chunk.scope,
      ...(packet.kb.scope.spaceId ? { spaceId: packet.kb.scope.spaceId } : {}),
    });
  }
  for (const record of packet.ontology.records) {
    const normalized = record.citation.replace(/^\[\[?/, '').replace(/\]\]?$/, '');
    if (!ontologyCitations.has(normalized)) continue;
    sources.push({
      source: 'ontology',
      citation: record.citation,
      title: record.domainKind || record.recordType,
      statement: record.statement,
      kind: record.domainKind || record.recordType,
      targetId: record.recordId,
      moduleId: record.moduleId,
      version: record.version,
    });
  }
  for (const asset of packet.kstar.applicableAssets) {
    const normalized = asset.citation.replace(/^\[\[?/, '').replace(/\]\]?$/, '');
    if (!kstarCitations.has(normalized)) continue;
    sources.push({
      source: 'kstar',
      citation: asset.citation,
      title: asset.title,
      statement: asset.statement,
      status: asset.status,
      kind: asset.assetType,
      targetId: asset.assetId,
    });
  }
  for (const task of packet.kstar.relatedPastTasks) {
    if (!kstarCitations.has(task.citation)) continue;
    sources.push({
      source: 'kstar',
      citation: task.citation,
      title: task.title || task.summary,
      statement: task.summary,
      status: task.outcome,
      kind: 'past-task',
      targetId: task.taskId,
      taskId: task.taskId,
    });
  }
  for (const forecast of packet.kstar.forecasts) {
    if (!kstarCitations.has(forecast.citation)) continue;
    sources.push({
      source: 'kstar',
      citation: forecast.citation,
      title: '风险预测',
      statement: `${forecast.risk} — ${forecast.recommendedAction}`,
      status: forecast.status,
      kind: 'forecast',
      targetId: forecast.forecastId,
    });
  }
  for (const node of packet.mathGraph?.nodes ?? []) {
    const citation = `mathgraph:node:${node.nodeId}`;
    if (!graphCitations.has(citation)) continue;
    sources.push({
      source: 'mathGraph',
      citation,
      title: node.name,
      statement: node.statement,
      status: node.status,
      kind: node.nodeType,
      targetId: node.nodeId,
    });
  }
  for (const edge of packet.mathGraph?.edges ?? []) {
    const citation = `mathgraph:edge:${edge.edgeId}`;
    if (!graphCitations.has(citation)) continue;
    sources.push({
      source: 'mathGraph',
      citation,
      title: edge.relation,
      statement: edge.explanation,
      status: edge.status,
      kind: 'relation',
      targetId: edge.edgeId,
    });
  }
  const counts = { kb: 0, ontology: 0, kstar: 0, mathGraph: 0 };
  for (const source of sources) counts[source.source] += 1;
  return {
    traceId: packet.traceId,
    sources,
    counts,
    conflicts: packet.ontology.conflicts ?? [],
    verification: {
      status: verification.status,
      candidateCitations: verification.candidateCitations,
      issues: verification.issues,
    },
    degradation: packet.degradation,
  };
}
