/** Map untyped LightRAG entities / relationships / graph payloads into
 *  CogSeed MathCandidateGraph objects. Mapping is intentionally conservative:
 *  unknown relation types become `unknown + needs_review`, and edges without
 *  source evidence stay out of the approved set. */

import { createHash } from 'node:crypto';
import type {
  MathCandidateEdge,
  MathCandidateNode,
  MathGraphEvidence,
  MathGraphNodeType,
  MathGraphRelation,
  MathGraphStatus,
} from './math-graph-types';
import type { LightRagGraphResult } from './lightrag-client';

export interface MapGraphInput {
  userId: string;
  domain: string;
  source?: 'lightrag' | 'custom-extractor';
  defaultStatus?: Extract<MathGraphStatus, 'candidate' | 'needs_review'>;
  now?: Date;
}

const NODE_TYPES = new Set<MathGraphNodeType>([
  'concept', 'definition', 'theorem', 'formula',
  'method', 'example', 'exercise', 'mistake',
]);

const RELATIONS = new Set<MathGraphRelation>([
  'prerequisite', 'depends-on', 'applies-to', 'example-of',
  'common-mistake-of', 'supports', 'contradicts', 'same-as',
  'mentions', 'unknown',
]);

const DOMAIN_KINDS = new Set<NonNullable<MathCandidateNode['domainKind']>>([
  'theorem', 'formula', 'method', 'mistake-rule',
  'concept', 'example', 'exercise', 'fact',
]);

function bounded(value: unknown, max = 4_000): string | undefined {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : undefined;
}

export function normalized(value: unknown): string {
  return String(value ?? '')
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stableId(prefix: string, parts: unknown[]): string {
  const digest = createHash('sha256')
    .update(parts.map(part => String(part ?? '')).join('\u0000'))
    .digest('hex')
    .slice(0, 24);
  return `${prefix}-${digest}`;
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    return value.split(/[,;|]/).map(part => part.trim()).filter(Boolean);
  }
  return [];
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function firstString(row: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = bounded(row[key] ?? row.properties?.[key] ?? row.attributes?.[key], 500);
    if (value) return value;
  }
  return undefined;
}

function firstNumber(row: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const raw = row[key] ?? row.properties?.[key] ?? row.attributes?.[key];
    const value = Number(raw);
    if (Number.isFinite(value)) return value;
  }
  return undefined;
}

function sourceIds(row: Record<string, unknown>): string[] {
  const values = [
    ...asArray(row.source_id),
    ...asArray(row.sourceId),
    ...asArray(row.source_ids),
    ...asArray(row.sourceIds),
    ...asArray(row.chunk_id),
    ...asArray(row.chunkId),
    ...asArray(row.chunks),
  ];
  return [...new Set(values.map(value => String(value).trim()).filter(Boolean))];
}

function classifyNodeType(row: Record<string, unknown>, name: string, statement?: string): MathGraphNodeType {
  const raw = normalized(firstString(row, ['entity_type', 'entityType', 'type', 'node_type', 'nodeType']));
  const compact = raw.replace(/[\s-]/g, '');
  const direct = compact as MathGraphNodeType;
  if (NODE_TYPES.has(direct)) return direct;
  const haystack = `${name} ${statement ?? ''}`.toLocaleLowerCase();
  if (/theorem|定理|law|法则/.test(haystack)) return 'theorem';
  if (/formula|公式|equation|方程/.test(haystack)) return 'formula';
  if (/method|step|procedure|方法|步骤/.test(haystack)) return 'method';
  if (/mistake|error|易错|错误/.test(haystack)) return 'mistake';
  if (/example|例题|示例/.test(haystack)) return 'example';
  if (/exercise|练习/.test(haystack)) return 'exercise';
  if (/definition|定义/.test(haystack)) return 'definition';
  return 'concept';
}

function classifyDomainKind(nodeType: MathGraphNodeType, row: Record<string, unknown>): MathCandidateNode['domainKind'] {
  const raw = normalized(firstString(row, ['domain_kind', 'domainKind']));
  const direct = raw.replace(/[\s_]/g, '-') as MathCandidateNode['domainKind'];
  if (DOMAIN_KINDS.has(direct)) return direct;
  if (nodeType === 'theorem') return 'theorem';
  if (nodeType === 'formula') return 'formula';
  if (nodeType === 'method') return 'method';
  if (nodeType === 'mistake') return 'mistake-rule';
  if (nodeType === 'example') return 'example';
  if (nodeType === 'exercise') return 'exercise';
  return 'concept';
}

function classifyRelation(row: Record<string, unknown>, description?: string): MathGraphRelation {
  const raw = normalized(firstString(row, ['relation', 'relationship', 'relation_type', 'relationship_type']));
  const direct = raw.replace(/[\s_]/g, '-') as MathGraphRelation;
  if (RELATIONS.has(direct)) return direct;
  const haystack = `${raw} ${description ?? ''}`.toLocaleLowerCase();
  if (/prerequisite|前置/.test(haystack)) return 'prerequisite';
  if (/depend|requires|依赖|需要/.test(haystack)) return 'depends-on';
  if (/appl(y|ies)|适用|用于/.test(haystack)) return 'applies-to';
  if (/example|例题|示例/.test(haystack)) return 'example-of';
  if (/mistake|易错|错误/.test(haystack)) return 'common-mistake-of';
  if (/support|prove|证明|支持/.test(haystack)) return 'supports';
  if (/conflict|contradict|冲突|矛盾/.test(haystack)) return 'contradicts';
  if (/same|alias|别名|相同/.test(haystack)) return 'same-as';
  return 'unknown';
}

function confidenceOf(row: Record<string, unknown>): number {
  const raw = firstNumber(row, ['confidence', 'score', 'weight']);
  if (raw === undefined) return 0.5;
  if (raw > 1 && raw <= 100) return Math.min(1, Math.max(0, raw / 100));
  return Math.min(1, Math.max(0, raw));
}

function mapNode(userId: string, domain: string, input: unknown, now: Date, status: MathGraphStatus): MathCandidateNode | null {
  const row = record(input);
  const name = firstString(row, ['entity_name', 'entityName', 'name', 'label', 'id']);
  if (!name) return null;
  const statement = firstString(row, ['description', 'summary', 'content', 'statement']);
  const sourceChunkIds = sourceIds(row);
  const nodeType = classifyNodeType(row, name, statement);
  const normalizedName = normalized(name);
  const nodeId = stableId('node', [userId, domain, normalizedName, nodeType]);
  const aliases = asArray(row.aliases ?? row.alias)
    .map(value => String(value).trim())
    .filter(Boolean)
    .filter(alias => alias.toLocaleLowerCase() !== name.toLocaleLowerCase());
  return {
    nodeId,
    userId,
    domain,
    name,
    normalizedName,
    aliases: [...new Set(aliases)],
    nodeType,
    domainKind: classifyDomainKind(nodeType, row),
    statement,
    latex: asArray(row.latex).map(value => String(value)).filter(Boolean),
    confidence: confidenceOf(row),
    status,
    source: 'lightrag',
    sourceChunkIds,
    evidenceRefs: sourceChunkIds.map(id => `lightrag:${id}`),
    rawSource: row,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
}

function mapEdge(
  userId: string,
  domain: string,
  input: unknown,
  nodeIdByName: Map<string, string>,
  now: Date,
  status: MathGraphStatus,
): MathCandidateEdge | null {
  const row = record(input);
  const sourceName = firstString(row, ['source', 'source_entity', 'sourceEntity', 'from', 'from_id', 'source_id']);
  const targetName = firstString(row, ['target', 'target_entity', 'targetEntity', 'to', 'to_id', 'target_id']);
  if (!sourceName || !targetName) return null;
  const fromNodeId = nodeIdByName.get(normalized(sourceName));
  const toNodeId = nodeIdByName.get(normalized(targetName));
  if (!fromNodeId || !toNodeId || fromNodeId === toNodeId) return null;
  const explanation = firstString(row, ['description', 'reason', 'summary', 'keywords']);
  const relation = classifyRelation(row, explanation);
  const sourceChunkIds = [
    ...sourceIds(row),
    ...sourceIds(record(row.input)),
  ];
  const statusForEdge = relation === 'unknown' || sourceChunkIds.length === 0 ? 'needs_review' : status;
  return {
    edgeId: stableId('edge', [userId, domain, fromNodeId, relation, toNodeId, explanation ?? '']),
    userId,
    domain,
    fromNodeId,
    toNodeId,
    relation,
    confidence: confidenceOf(row),
    status: statusForEdge,
    source: 'lightrag',
    explanation,
    sourceChunkIds,
    evidenceRefs: sourceChunkIds.map(id => `lightrag:${id}`),
    rawSource: row,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
}

function evidenceFor(userId: string, domain: string, ownerType: 'node' | 'edge', item: MathCandidateNode | MathCandidateEdge, now: Date): MathGraphEvidence[] {
  const ownerId = 'nodeId' in item ? item.nodeId : item.edgeId;
  return item.sourceChunkIds.map((sourceChunkId, index) => ({
    evidenceId: stableId('evidence', [userId, domain, ownerType, ownerId, sourceChunkId, index]),
    userId,
    domain,
    ownerType,
    ownerId,
    citation: sourceChunkId.includes('#chunk')
      ? sourceChunkId
      : undefined,
    createdAt: now.toISOString(),
  }));
}

export interface MappedLightRagGraph {
  nodes: MathCandidateNode[];
  edges: MathCandidateEdge[];
  evidence: MathGraphEvidence[];
}

export function mapLightRagGraph(input: {
  userId: string;
  domain: string;
  graph: LightRagGraphResult;
  status?: Extract<MathGraphStatus, 'candidate' | 'needs_review'>;
  now?: Date;
}): MappedLightRagGraph {
  const now = input.now ?? new Date();
  const status = input.status ?? 'candidate';
  const rawNodes = [
    ...(Array.isArray(input.graph.nodes) ? input.graph.nodes : []),
    ...(Array.isArray(input.graph.entities) ? input.graph.entities : []),
  ];
  const rawEdges = [
    ...(Array.isArray(input.graph.edges) ? input.graph.edges : []),
    ...(Array.isArray(input.graph.relationships) ? input.graph.relationships : []),
  ];

  const nodes = rawNodes
    .map(row => mapNode(input.userId, input.domain, row, now, status))
    .filter((node): node is MathCandidateNode => Boolean(node));
  const nodeIdByName = new Map<string, string>();
  for (const node of nodes) {
    nodeIdByName.set(node.normalizedName, node.nodeId);
  }
  // Also index raw ids and original names so LightRAG edges may reference either
  // a human-readable label or its internal entity id.
  for (const rawNode of rawNodes) {
    const row = record(rawNode);
    const mappedId = nodeIdByName.get(normalized(firstString(row, ['entity_name', 'entityName', 'name', 'label'])));
    if (!mappedId) continue;
    for (const key of ['id', 'entity_name', 'entityName', 'name', 'label']) {
      const value = normalized(firstString(row, [key]));
      if (value && !nodeIdByName.has(value)) nodeIdByName.set(value, mappedId);
    }
  }
  const edges = rawEdges
    .map(row => mapEdge(input.userId, input.domain, row, nodeIdByName, now, status))
    .filter((edge): edge is MathCandidateEdge => Boolean(edge));
  const evidence = [
    ...nodes.flatMap(node => evidenceFor(input.userId, input.domain, 'node', node, now)),
    ...edges.flatMap(edge => evidenceFor(input.userId, input.domain, 'edge', edge, now)),
  ];
  return { nodes, edges, evidence };
}
