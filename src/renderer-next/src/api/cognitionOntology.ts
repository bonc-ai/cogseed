import { z } from 'zod';
import { invokeContract } from './bridge';

const scope = z.enum(['personal', 'project', 'workspace']);
const access = z.enum(['task', 'owner_only']);
const status = z.enum(['active', 'archived']);

const counts = z.object({
  concepts: z.number().int().nonnegative().default(0),
  entities: z.number().int().nonnegative().default(0),
  relations: z.number().int().nonnegative().default(0),
  facts: z.number().int().nonnegative().default(0),
  rules: z.number().int().nonnegative().default(0),
  openIssues: z.number().int().nonnegative().default(0),
  sources: z.number().int().nonnegative().default(0),
}).passthrough();

const summary = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().default(''),
  scope,
  scopeId: z.string().optional(),
  access,
  status,
  version: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
  mayHaveReferences: z.boolean().optional(),
  counts,
}).passthrough();

const versionEntry = z.object({
  version: z.number().int().positive(),
  at: z.string(),
  actor: z.enum(['user', 'system', 'migration']),
  summary: z.string().default(''),
  sourceRef: z.string().optional(),
}).passthrough();

const metaLink = z.object({
  target: z.string(),
  relation: z.string().default(''),
}).passthrough();

const meta = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().default(''),
  scope,
  scopeId: z.string().optional(),
  access,
  status,
  version: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
  links: z.array(metaLink).default([]),
}).passthrough();

const mdConcept = z.object({
  name: z.string(),
  description: z.string().default(''),
  boundary: z.string().optional(),
  anchorId: z.string().optional(),
}).passthrough();

const mdEntity = z.object({
  name: z.string(),
  entityType: z.string().optional(),
  summary: z.string().optional(),
  relations: z.array(z.object({
    predicate: z.string(),
    target: z.string(),
    targetKind: z.enum(['entity', 'ontology', 'skill']).optional(),
    status: z.string().optional(),
    note: z.string().optional(),
    sources: z.array(z.string()).default([]),
  }).passthrough()).default([]),
  facts: z.array(z.object({
    key: z.string(),
    value: z.string(),
    status: z.string().optional(),
    sources: z.array(z.string()).default([]),
  }).passthrough()).default([]),
  sources: z.array(z.string()).default([]),
  anchorId: z.string().optional(),
}).passthrough();

const mdRule = z.object({
  title: z.string(),
  condition: z.string().optional(),
  body: z.string().default(''),
  exception: z.string().optional(),
  unconditional: z.boolean().optional(),
  links: z.array(z.string()).default([]),
  sources: z.array(z.string()).default([]),
  anchorId: z.string().optional(),
}).passthrough();

const mdIssue = z.object({
  text: z.string(),
  resolved: z.boolean().default(false),
  sources: z.array(z.string()).default([]),
}).passthrough();

const mdSource = z.object({
  tag: z.string(),
  label: z.string().default(''),
}).passthrough();

const mdEdge = z.object({
  source: z.string(),
  sourceKind: z.string(),
  predicate: z.string(),
  target: z.string(),
  targetKind: z.string(),
  status: z.string().optional(),
}).passthrough();

const document = z.object({
  id: z.string(),
  raw: z.string(),
  parsed: z.object({
    meta,
    body: z.string().default(''),
    concepts: z.array(mdConcept).default([]),
    entities: z.array(mdEntity).default([]),
    rules: z.array(mdRule).default([]),
    openIssues: z.array(mdIssue).default([]),
    sources: z.array(mdSource).default([]),
    edges: z.array(mdEdge).default([]),
  }).passthrough(),
  versions: z.array(versionEntry).default([]),
}).passthrough();

const listResult = z.object({ items: z.array(summary) }).passthrough();
const documentResult = z.object({ doc: document }).passthrough();
const deleteResult = z.object({ deleted: z.boolean(), id: z.string() }).passthrough();
const versionResult = z.object({
  id: z.string(), version: z.number().int().positive(), markdown: z.string(),
}).passthrough();
const searchHit = z.object({
  ontologyId: z.string(),
  ontologyTitle: z.string().optional(),
  section: z.string().optional(),
  title: z.string().optional(),
  snippet: z.string().optional(),
  matchField: z.string().optional(),
  anchorId: z.string().optional(),
}).passthrough();
const searchResult = z.object({ hits: z.array(searchHit) }).passthrough();
type DocumentBaseline = { id: string; raw: string; parsed: { meta: { version: number } } };

function baseline(doc: DocumentBaseline) {
  return { id: doc.id, expectedVersion: doc.parsed.meta.version, expectedRaw: doc.raw };
}

export type OntologyMdScope = z.output<typeof scope>;
export type OntologyMdAccess = z.output<typeof access>;
export type OntologyMdStatus = z.output<typeof status>;
export type OntologyMdSummary = z.output<typeof summary>;
export type OntologyMdVersionEntry = z.output<typeof versionEntry>;
export type OntologyMdDocument = z.output<typeof document>;
export type OntologyMdSearchHit = z.output<typeof searchHit>;
export type OntologyMdMutation = {
  kind: 'updateMeta';
  title?: string;
  description?: string;
  scope?: OntologyMdScope;
  scopeId?: string;
  access?: OntologyMdAccess;
};

export async function listOntologyMd(includeArchived = true): Promise<OntologyMdSummary[]> {
  const result = await invokeContract({
    channel: 'cognition.ontologyMd.list',
    result: listResult,
  }, { includeArchived });
  return result.items;
}

export async function readOntologyMd(id: string): Promise<OntologyMdDocument> {
  const result = await invokeContract({
    channel: 'cognition.ontologyMd.read',
    result: documentResult,
  }, { id });
  if (result.doc.id !== id) throw new Error('ontology document id mismatch');
  return result.doc;
}

export async function createOntologyMd(input: {
  title: string;
  description?: string;
  scope?: OntologyMdScope;
  scopeId?: string;
  access?: OntologyMdAccess;
}): Promise<OntologyMdDocument> {
  const result = await invokeContract({
    channel: 'cognition.ontologyMd.create',
    result: documentResult,
  }, input);
  return result.doc;
}

export async function saveOntologyMd(
  doc: DocumentBaseline, markdown: string,
): Promise<OntologyMdDocument> {
  const result = await invokeContract({
    channel: 'cognition.ontologyMd.save',
    result: documentResult,
  }, { ...baseline(doc), markdown });
  if (result.doc.id !== doc.id) throw new Error('ontology document id mismatch');
  return result.doc;
}

export async function mutateOntologyMd(
  doc: DocumentBaseline,
  mutation: OntologyMdMutation,
): Promise<OntologyMdDocument> {
  const result = await invokeContract({
    channel: 'cognition.ontologyMd.mutate',
    result: documentResult,
  }, { ...baseline(doc), mutation });
  if (result.doc.id !== doc.id) throw new Error('ontology document id mismatch');
  return result.doc;
}

export async function readOntologyMdVersion(id: string, version: number): Promise<string> {
  const result = await invokeContract({
    channel: 'cognition.ontologyMd.version',
    result: versionResult,
  }, { id, version });
  if (result.id !== id || result.version !== version) throw new Error('ontology version mismatch');
  return result.markdown;
}

export async function rollbackOntologyMd(doc: DocumentBaseline, targetVersion: number): Promise<OntologyMdDocument> {
  const result = await invokeContract({
    channel: 'cognition.ontologyMd.rollback',
    result: documentResult,
  }, { ...baseline(doc), targetVersion });
  if (result.doc.id !== doc.id) throw new Error('ontology document id mismatch');
  return result.doc;
}

export async function setOntologyMdLifecycle(
  doc: DocumentBaseline,
  intent: 'archive' | 'restore',
): Promise<OntologyMdDocument> {
  const result = await invokeContract({
    channel: 'cognition.ontologyMd.lifecycle',
    result: documentResult,
  }, { ...baseline(doc), intent });
  if (result.doc.id !== doc.id) throw new Error('ontology document id mismatch');
  return result.doc;
}

export async function deleteOntologyMd(
  doc: DocumentBaseline,
): Promise<{ deleted: boolean; id: string }> {
  const result = await invokeContract({
    channel: 'cognition.ontologyMd.lifecycle',
    result: deleteResult,
  }, { ...baseline(doc), intent: 'delete' });
  if (result.id !== doc.id) throw new Error('ontology document id mismatch');
  return { deleted: result.deleted, id: result.id };
}

export async function searchOntologyMdHits(query: string, includeArchived: boolean): Promise<OntologyMdSearchHit[]> {
  const result = await invokeContract({
    channel: 'cognition.ontologyMd.search',
    result: searchResult,
  }, { query, includeArchived });
  return result.hits;
}

const graphResult = z.object({ graph: z.object({
  nodes: z.array(z.object({ id: z.string(), label: z.string() })),
  edges: z.array(z.object({ source: z.string(), target: z.string(), label: z.string(), status: z.string().optional() })),
}) });

export async function readOntologyMdRelationships(ontologyId: string) {
  const { graph } = await invokeContract({
    channel: 'cognition.ontologyMd.graph',
    result: graphResult,
  }, { ontologyId });
  const labels = new Map(graph.nodes.map(node => [node.id, node.label]));
  return graph.edges.map(edge => ({
    key: JSON.stringify([edge.source, edge.target, edge.label]),
    source: labels.get(edge.source) ?? edge.source,
    target: labels.get(edge.target) ?? edge.target,
    label: edge.label,
    status: edge.status,
  }));
}

const destination = z.discriminatedUnion('home', [
  z.object({ home: z.literal('ontology'), id: z.string(), recordId: z.string().optional() }),
  z.object({ home: z.literal('skill'), id: z.string(), skillId: z.string().optional() }),
]);

export type CognitionDestination = { home: 'ontology' | 'skill'; id: string; version?: number };

export async function readCognitionDestination(id: string, version?: number): Promise<CognitionDestination> {
  const { target } = await invokeContract({
    channel: 'cognition.knowledge.resolve',
    result: z.object({ target: destination.nullable() }),
  }, { id });
  if (!target) throw new Error('cognition link unavailable');
  if (target.home === 'skill') return { home: 'skill', id: target.skillId ?? target.id };
  return { home: 'ontology', id: target.recordId ?? target.id, version };
}
