/** SQLite persistence for candidate and approved math knowledge graphs.
 *  Rows are always scoped by `(user_id, domain)`; no caller can read another
 *  user's graph by changing an id. GraphRAG output remains candidate data until
 *  an explicit approve action promotes it. */

import * as path from 'node:path';
import Database from 'better-sqlite3';
import { Mutex } from 'async-mutex';
import { nowIso, safeId } from '../../../storage';
import type {
  MathCandidateEdge,
  MathCandidateNode,
  MathGraphEvidence,
  MathGraphReview,
  MathGraphStatus,
} from './math-graph-types';

type SqliteDatabase = Database.Database;

export interface MathGraphStoreUpsertInput<T> {
  userId: string;
  domain: string;
  items: T[];
}

export interface MathGraphSubgraphInput {
  userId: string;
  domain: string;
  seedNodeIds: string[];
  maxHops?: number;
  maxNodes?: number;
  statusFilter?: MathGraphStatus[];
}

export interface MathGraphReviewInput {
  userId: string;
  domain: string;
  ownerType: 'node' | 'edge';
  ownerId: string;
  action: 'approved' | 'rejected';
  reviewer: string;
  reason?: string;
}

const GRAPH_STATUSES = new Set<MathGraphStatus>([
  'candidate', 'needs_review', 'approved', 'rejected', 'deprecated',
]);

function assertScope(userId: string, domain: string): void {
  if (!safeId(userId)) throw new Error('invalid math graph user id');
  if (!safeId(domain)) throw new Error('invalid math graph domain');
}

function json(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}

function parseJsonArray(value: unknown): string[] {
  try {
    const parsed = value ? JSON.parse(String(value)) : [];
    return Array.isArray(parsed) ? parsed.map(row => String(row)).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  try {
    const parsed = value ? JSON.parse(String(value)) : undefined;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function assertStatus(status: MathGraphStatus): void {
  if (!GRAPH_STATUSES.has(status)) throw new Error(`invalid math graph status: ${status}`);
}

function mapNodeRow(row: Record<string, unknown>): MathCandidateNode {
  return {
    nodeId: String(row.node_id),
    userId: String(row.user_id),
    domain: String(row.domain),
    name: String(row.name),
    normalizedName: String(row.normalized_name),
    aliases: parseJsonArray(row.aliases),
    nodeType: String(row.node_type) as MathCandidateNode['nodeType'],
    domainKind: row.domain_kind === null || row.domain_kind === undefined
      ? undefined
      : String(row.domain_kind) as MathCandidateNode['domainKind'],
    statement: row.statement === null || row.statement === undefined ? undefined : String(row.statement),
    latex: parseJsonArray(row.latex),
    confidence: Number(row.confidence ?? 0),
    status: String(row.status) as MathGraphStatus,
    source: String(row.source) as MathCandidateNode['source'],
    sourceChunkIds: parseJsonArray(row.source_chunk_ids),
    evidenceRefs: parseJsonArray(row.evidence_refs),
    rawSource: parseJsonObject(row.raw_source),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapEdgeRow(row: Record<string, unknown>): MathCandidateEdge {
  return {
    edgeId: String(row.edge_id),
    userId: String(row.user_id),
    domain: String(row.domain),
    fromNodeId: String(row.from_node_id),
    toNodeId: String(row.to_node_id),
    relation: String(row.relation) as MathCandidateEdge['relation'],
    confidence: Number(row.confidence ?? 0),
    status: String(row.status) as MathGraphStatus,
    source: String(row.source) as MathCandidateEdge['source'],
    explanation: row.explanation === null || row.explanation === undefined ? undefined : String(row.explanation),
    sourceChunkIds: parseJsonArray(row.source_chunk_ids),
    evidenceRefs: parseJsonArray(row.evidence_refs),
    rawSource: parseJsonObject(row.raw_source),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapEvidenceRow(row: Record<string, unknown>): MathGraphEvidence {
  return {
    evidenceId: String(row.evidence_id),
    userId: String(row.user_id),
    domain: String(row.domain),
    ownerType: String(row.owner_type) as MathGraphEvidence['ownerType'],
    ownerId: String(row.owner_id),
    kbPath: row.kb_path === null || row.kb_path === undefined ? undefined : String(row.kb_path),
    chunkIndex: row.chunk_index === null || row.chunk_index === undefined ? undefined : Number(row.chunk_index),
    citation: row.citation === null || row.citation === undefined ? undefined : String(row.citation),
    quote: row.quote === null || row.quote === undefined ? undefined : String(row.quote),
    createdAt: String(row.created_at),
  };
}

export class SqliteMathGraphStore {
  private db: SqliteDatabase;
  private writeLock = new Mutex();

  constructor(readonly dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS math_graph_nodes (
        node_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        domain TEXT NOT NULL,
        name TEXT NOT NULL,
        normalized_name TEXT NOT NULL,
        aliases TEXT,
        node_type TEXT NOT NULL,
        domain_kind TEXT,
        statement TEXT,
        latex TEXT,
        confidence REAL NOT NULL,
        status TEXT NOT NULL,
        source TEXT NOT NULL,
        source_chunk_ids TEXT NOT NULL,
        evidence_refs TEXT NOT NULL,
        raw_source TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, domain, node_id)
      );

      CREATE TABLE IF NOT EXISTS math_graph_edges (
        edge_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        domain TEXT NOT NULL,
        from_node_id TEXT NOT NULL,
        to_node_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        confidence REAL NOT NULL,
        status TEXT NOT NULL,
        source TEXT NOT NULL,
        explanation TEXT,
        source_chunk_ids TEXT NOT NULL,
        evidence_refs TEXT NOT NULL,
        raw_source TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, domain, edge_id)
      );

      CREATE TABLE IF NOT EXISTS math_graph_evidence (
        evidence_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        domain TEXT NOT NULL,
        owner_type TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        kb_path TEXT,
        chunk_index INTEGER,
        citation TEXT,
        quote TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, domain, evidence_id)
      );

      CREATE TABLE IF NOT EXISTS math_graph_reviews (
        review_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        domain TEXT NOT NULL,
        owner_type TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        action TEXT NOT NULL,
        reviewer TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, domain, review_id)
      );

      CREATE INDEX IF NOT EXISTS idx_math_graph_nodes_scope_status
        ON math_graph_nodes(user_id, domain, status);

      CREATE INDEX IF NOT EXISTS idx_math_graph_edges_scope_status
        ON math_graph_edges(user_id, domain, status);

      CREATE INDEX IF NOT EXISTS idx_math_graph_edges_from
        ON math_graph_edges(user_id, domain, from_node_id);

      CREATE INDEX IF NOT EXISTS idx_math_graph_edges_to
        ON math_graph_edges(user_id, domain, to_node_id);

      CREATE INDEX IF NOT EXISTS idx_math_graph_evidence_owner
        ON math_graph_evidence(user_id, domain, owner_type, owner_id);
    `);
  }

  close(): void {
    this.db.close();
  }

  async upsertNodes(input: MathGraphStoreUpsertInput<MathCandidateNode>): Promise<{ imported: number }> {
    assertScope(input.userId, input.domain);
    if (!Array.isArray(input.items)) throw new Error('math graph nodes must be an array');
    return await this.writeLock.runExclusive(async () => {
      const statement = this.db.prepare(`
        INSERT INTO math_graph_nodes (
          node_id, user_id, domain, name, normalized_name, aliases, node_type,
          domain_kind, statement, latex, confidence, status, source,
          source_chunk_ids, evidence_refs, raw_source, created_at, updated_at
        ) VALUES (
          @nodeId, @userId, @domain, @name, @normalizedName, @aliases, @nodeType,
          @domainKind, @statement, @latex, @confidence, @status, @source,
          @sourceChunkIds, @evidenceRefs, @rawSource, @createdAt, @updatedAt
        )
        ON CONFLICT(user_id, domain, node_id) DO UPDATE SET
          name = excluded.name,
          normalized_name = excluded.normalized_name,
          aliases = excluded.aliases,
          node_type = excluded.node_type,
          domain_kind = excluded.domain_kind,
          statement = excluded.statement,
          latex = excluded.latex,
          confidence = excluded.confidence,
          status = excluded.status,
          source = excluded.source,
          source_chunk_ids = excluded.source_chunk_ids,
          evidence_refs = excluded.evidence_refs,
          raw_source = excluded.raw_source,
          updated_at = excluded.updated_at
      `);
      const imported = this.db.transaction((rows: MathCandidateNode[]) => {
        let count = 0;
        for (const row of rows) {
          assertScope(row.userId, row.domain);
          if (row.userId !== input.userId || row.domain !== input.domain) {
            throw new Error('math graph node scope mismatch');
          }
          assertStatus(row.status);
          statement.run({
            nodeId: row.nodeId,
            userId: row.userId,
            domain: row.domain,
            name: row.name,
            normalizedName: row.normalizedName,
            aliases: json(row.aliases),
            nodeType: row.nodeType,
            domainKind: row.domainKind ?? null,
            statement: row.statement ?? null,
            latex: json(row.latex),
            confidence: row.confidence,
            status: row.status,
            source: row.source,
            sourceChunkIds: json(row.sourceChunkIds),
            evidenceRefs: json(row.evidenceRefs),
            rawSource: json(row.rawSource),
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
          });
          count += 1;
        }
        return count;
      })(input.items);
      return { imported };
    });
  }

  async upsertEdges(input: MathGraphStoreUpsertInput<MathCandidateEdge>): Promise<{ imported: number }> {
    assertScope(input.userId, input.domain);
    if (!Array.isArray(input.items)) throw new Error('math graph edges must be an array');
    return await this.writeLock.runExclusive(async () => {
      const statement = this.db.prepare(`
        INSERT INTO math_graph_edges (
          edge_id, user_id, domain, from_node_id, to_node_id, relation,
          confidence, status, source, explanation, source_chunk_ids,
          evidence_refs, raw_source, created_at, updated_at
        ) VALUES (
          @edgeId, @userId, @domain, @fromNodeId, @toNodeId, @relation,
          @confidence, @status, @source, @explanation, @sourceChunkIds,
          @evidenceRefs, @rawSource, @createdAt, @updatedAt
        )
        ON CONFLICT(user_id, domain, edge_id) DO UPDATE SET
          from_node_id = excluded.from_node_id,
          to_node_id = excluded.to_node_id,
          relation = excluded.relation,
          confidence = excluded.confidence,
          status = excluded.status,
          source = excluded.source,
          explanation = excluded.explanation,
          source_chunk_ids = excluded.source_chunk_ids,
          evidence_refs = excluded.evidence_refs,
          raw_source = excluded.raw_source,
          updated_at = excluded.updated_at
      `);
      const imported = this.db.transaction((rows: MathCandidateEdge[]) => {
        let count = 0;
        for (const row of rows) {
          assertScope(row.userId, row.domain);
          if (row.userId !== input.userId || row.domain !== input.domain) {
            throw new Error('math graph edge scope mismatch');
          }
          assertStatus(row.status);
          statement.run({
            edgeId: row.edgeId,
            userId: row.userId,
            domain: row.domain,
            fromNodeId: row.fromNodeId,
            toNodeId: row.toNodeId,
            relation: row.relation,
            confidence: row.confidence,
            status: row.status,
            source: row.source,
            explanation: row.explanation ?? null,
            sourceChunkIds: json(row.sourceChunkIds),
            evidenceRefs: json(row.evidenceRefs),
            rawSource: json(row.rawSource),
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
          });
          count += 1;
        }
        return count;
      })(input.items);
      return { imported };
    });
  }

  async upsertEvidence(input: MathGraphStoreUpsertInput<MathGraphEvidence>): Promise<{ imported: number }> {
    assertScope(input.userId, input.domain);
    if (!Array.isArray(input.items)) throw new Error('math graph evidence must be an array');
    return await this.writeLock.runExclusive(async () => {
      const statement = this.db.prepare(`
        INSERT INTO math_graph_evidence (
          evidence_id, user_id, domain, owner_type, owner_id,
          kb_path, chunk_index, citation, quote, created_at
        ) VALUES (
          @evidenceId, @userId, @domain, @ownerType, @ownerId,
          @kbPath, @chunkIndex, @citation, @quote, @createdAt
        )
        ON CONFLICT(user_id, domain, evidence_id) DO UPDATE SET
          kb_path = excluded.kb_path,
          chunk_index = excluded.chunk_index,
          citation = excluded.citation,
          quote = excluded.quote
      `);
      const imported = this.db.transaction((rows: MathGraphEvidence[]) => {
        let count = 0;
        for (const row of rows) {
          assertScope(row.userId, row.domain);
          if (row.userId !== input.userId || row.domain !== input.domain) {
            throw new Error('math graph evidence scope mismatch');
          }
          statement.run({
            evidenceId: row.evidenceId,
            userId: row.userId,
            domain: row.domain,
            ownerType: row.ownerType,
            ownerId: row.ownerId,
            kbPath: row.kbPath ?? null,
            chunkIndex: row.chunkIndex ?? null,
            citation: row.citation ?? null,
            quote: row.quote ?? null,
            createdAt: row.createdAt,
          });
          count += 1;
        }
        return count;
      })(input.items);
      return { imported };
    });
  }

  listNodes(input: { userId: string; domain: string; status?: MathGraphStatus; limit?: number }): MathCandidateNode[] {
    assertScope(input.userId, input.domain);
    const limit = Math.min(Math.max(Number(input.limit ?? 500), 1), 5_000);
    const status = input.status && GRAPH_STATUSES.has(input.status) ? input.status : undefined;
    const rows = status
      ? this.db.prepare(`
          SELECT * FROM math_graph_nodes
          WHERE user_id = ? AND domain = ? AND status = ?
          ORDER BY updated_at DESC LIMIT ?
        `).all(input.userId, input.domain, status, limit)
      : this.db.prepare(`
          SELECT * FROM math_graph_nodes
          WHERE user_id = ? AND domain = ?
          ORDER BY updated_at DESC LIMIT ?
        `).all(input.userId, input.domain, limit);
    return (rows as Record<string, unknown>[]).map(mapNodeRow);
  }

  listEdges(input: { userId: string; domain: string; status?: MathGraphStatus; limit?: number }): MathCandidateEdge[] {
    assertScope(input.userId, input.domain);
    const limit = Math.min(Math.max(Number(input.limit ?? 1_000), 1), 10_000);
    const status = input.status && GRAPH_STATUSES.has(input.status) ? input.status : undefined;
    const rows = status
      ? this.db.prepare(`
          SELECT * FROM math_graph_edges
          WHERE user_id = ? AND domain = ? AND status = ?
          ORDER BY updated_at DESC LIMIT ?
        `).all(input.userId, input.domain, status, limit)
      : this.db.prepare(`
          SELECT * FROM math_graph_edges
          WHERE user_id = ? AND domain = ?
          ORDER BY updated_at DESC LIMIT ?
        `).all(input.userId, input.domain, limit);
    return (rows as Record<string, unknown>[]).map(mapEdgeRow);
  }

  listReviews(input: { userId: string; domain: string; ownerType?: MathGraphReview['ownerType']; ownerId?: string; limit?: number }): MathGraphReview[] {
    assertScope(input.userId, input.domain);
    const limit = Math.min(Math.max(Number(input.limit ?? 500), 1), 5_000);
    const clauses = ['user_id = @userId', 'domain = @domain'];
    const params: Record<string, string | number> = { userId: input.userId, domain: input.domain, limit };
    if (input.ownerType) {
      if (!['node', 'edge'].includes(input.ownerType)) throw new Error('invalid math graph review owner type');
      clauses.push('owner_type = @ownerType');
      params.ownerType = input.ownerType;
    }
    if (input.ownerId !== undefined) {
      if (!safeId(input.ownerId)) throw new Error('invalid math graph review owner');
      clauses.push('owner_id = @ownerId');
      params.ownerId = input.ownerId;
    }
    const rows = this.db.prepare(`
      SELECT * FROM math_graph_reviews
      WHERE ${clauses.join(' AND ')}
      ORDER BY created_at DESC LIMIT @limit
    `).all(params) as Record<string, unknown>[];
    return rows.map(row => ({
      schemaVersion: 1,
      id: String(row.review_id),
      reviewId: String(row.review_id),
      userId: String(row.user_id),
      domain: String(row.domain),
      ownerType: String(row.owner_type) as MathGraphReview['ownerType'],
      ownerId: String(row.owner_id),
      action: String(row.action) as MathGraphReview['action'],
      reviewer: String(row.reviewer),
      ...(row.reason === null || row.reason === undefined ? {} : { reason: String(row.reason) }),
      createdAt: String(row.created_at),
    }));
  }

  listEvidence(input: { userId: string; domain: string }): MathGraphEvidence[] {
    assertScope(input.userId, input.domain);
    const rows = this.db.prepare(`
      SELECT * FROM math_graph_evidence
      WHERE user_id = ? AND domain = ?
      ORDER BY created_at DESC
    `).all(input.userId, input.domain);
    return (rows as Record<string, unknown>[]).map(mapEvidenceRow);
  }

  setNodeStatus(input: {
    userId: string;
    domain: string;
    nodeId: string;
    status: MathGraphStatus;
  }): void {
    assertScope(input.userId, input.domain);
    assertStatus(input.status);
    const result = this.db.prepare(`
      UPDATE math_graph_nodes
      SET status = ?, updated_at = ?
      WHERE user_id = ? AND domain = ? AND node_id = ?
    `).run(input.status, nowIso(), input.userId, input.domain, input.nodeId);
    if (result.changes === 0) throw new Error('math graph node not found');
  }

  setEdgeStatus(input: {
    userId: string;
    domain: string;
    edgeId: string;
    status: MathGraphStatus;
  }): void {
    assertScope(input.userId, input.domain);
    assertStatus(input.status);
    const result = this.db.prepare(`
      UPDATE math_graph_edges
      SET status = ?, updated_at = ?
      WHERE user_id = ? AND domain = ? AND edge_id = ?
    `).run(input.status, nowIso(), input.userId, input.domain, input.edgeId);
    if (result.changes === 0) throw new Error('math graph edge not found');
  }

  addReview(input: MathGraphReviewInput): MathGraphReview {
    assertScope(input.userId, input.domain);
    if (!safeId(input.ownerId)) throw new Error('invalid math graph review owner');
    if (!['node', 'edge'].includes(input.ownerType)) throw new Error('invalid math graph review owner type');
    if (!['approved', 'rejected'].includes(input.action)) throw new Error('invalid math graph review action');
    const reviewer = input.reviewer.trim();
    if (!reviewer) throw new Error('math graph reviewer is required');
    const id = `mgr-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const review: MathGraphReview = {
      schemaVersion: 1,
      id,
      reviewId: id,
      userId: input.userId,
      domain: input.domain,
      ownerType: input.ownerType,
      ownerId: input.ownerId,
      action: input.action,
      reviewer,
      reason: input.reason,
      createdAt: nowIso(),
    };
    this.db.prepare(`
      INSERT INTO math_graph_reviews (
        review_id, user_id, domain, owner_type, owner_id, action, reviewer, reason, created_at
      ) VALUES (
        @reviewId, @userId, @domain, @ownerType, @ownerId, @action, @reviewer, @reason, @createdAt
      )
    `).run({
      reviewId: review.id,
      userId: review.userId,
      domain: review.domain,
      ownerType: review.ownerType,
      ownerId: review.ownerId,
      action: review.action,
      reviewer: review.reviewer,
      reason: review.reason ?? null,
      createdAt: review.createdAt,
    });
    return review;
  }

  async mergeNodes(input: {
    userId: string;
    domain: string;
    sourceNodeId: string;
    targetNodeId: string;
    reviewer: string;
    reason?: string;
  }): Promise<{ merged: MathCandidateNode }> {
    assertScope(input.userId, input.domain);
    if (!safeId(input.sourceNodeId) || !safeId(input.targetNodeId)) throw new Error('invalid math graph node id');
    if (input.sourceNodeId === input.targetNodeId) throw new Error('math graph node merge requires distinct nodes');
    return await this.writeLock.runExclusive(async () => {
      const transaction = this.db.transaction(() => {
        const source = this.listNodes({ userId: input.userId, domain: input.domain, limit: 5_000 })
          .find(row => row.nodeId === input.sourceNodeId);
        const target = this.listNodes({ userId: input.userId, domain: input.domain, limit: 5_000 })
          .find(row => row.nodeId === input.targetNodeId);
        if (!source || !target) throw new Error('math graph node not found');
        const merged: MathCandidateNode = {
          ...target,
          aliases: [...new Set([...target.aliases, ...source.aliases, source.name])],
          domainKind: target.domainKind ?? source.domainKind,
          statement: target.statement ?? source.statement,
          latex: [...new Set([...(target.latex ?? []), ...(source.latex ?? [])])],
          confidence: Math.max(target.confidence, source.confidence),
          sourceChunkIds: [...new Set([...target.sourceChunkIds, ...source.sourceChunkIds])],
          evidenceRefs: [...new Set([...target.evidenceRefs, ...source.evidenceRefs])],
          updatedAt: nowIso(),
        };
        this.db.prepare(`
          UPDATE math_graph_nodes SET
            aliases = ?, domain_kind = ?, statement = ?, latex = ?, confidence = ?,
            source_chunk_ids = ?, evidence_refs = ?, updated_at = ?
          WHERE user_id = ? AND domain = ? AND node_id = ?
        `).run(
          JSON.stringify(merged.aliases), merged.domainKind ?? null, merged.statement ?? null,
          JSON.stringify(merged.latex ?? []), merged.confidence,
          JSON.stringify(merged.sourceChunkIds), JSON.stringify(merged.evidenceRefs), merged.updatedAt,
          input.userId, input.domain, target.nodeId,
        );
        const sourceEdges = this.listEdges({ userId: input.userId, domain: input.domain, limit: 10_000 })
          .filter(row => row.fromNodeId === source.nodeId || row.toNodeId === source.nodeId);
        const existingEdges = this.listEdges({ userId: input.userId, domain: input.domain, limit: 10_000 })
          .filter(row => row.fromNodeId !== source.nodeId && row.toNodeId !== source.nodeId);
        const seen = new Set(existingEdges.map(row => `${row.fromNodeId}|${row.relation}|${row.toNodeId}`));
        const updateEdge = this.db.prepare(`
          UPDATE math_graph_edges SET from_node_id = ?, to_node_id = ?, source_chunk_ids = ?,
            evidence_refs = ?, raw_source = ?, updated_at = ?
          WHERE user_id = ? AND domain = ? AND edge_id = ?
        `);
        const deleteEdge = this.db.prepare(`
          DELETE FROM math_graph_edges
          WHERE user_id = ? AND domain = ? AND edge_id = ?
        `);
        for (const edge of sourceEdges) {
          const fromNodeId = edge.fromNodeId === source.nodeId ? target.nodeId : edge.fromNodeId;
          const toNodeId = edge.toNodeId === source.nodeId ? target.nodeId : edge.toNodeId;
          if (fromNodeId === toNodeId || seen.has(`${fromNodeId}|${edge.relation}|${toNodeId}`)) {
            deleteEdge.run(input.userId, input.domain, edge.edgeId);
            continue;
          }
          const rawSource = { ...(edge.rawSource ?? {}), mergedFromNodeId: source.nodeId };
          updateEdge.run(fromNodeId, toNodeId, JSON.stringify(merged.sourceChunkIds),
            JSON.stringify(merged.evidenceRefs), JSON.stringify(rawSource), merged.updatedAt,
            input.userId, input.domain, edge.edgeId);
          seen.add(`${fromNodeId}|${edge.relation}|${toNodeId}`);
        }
        this.db.prepare(`
          UPDATE math_graph_evidence SET owner_id = ?
          WHERE user_id = ? AND domain = ? AND owner_type = 'node' AND owner_id = ?
        `).run(target.nodeId, input.userId, input.domain, source.nodeId);
        this.db.prepare(`
          DELETE FROM math_graph_nodes
          WHERE user_id = ? AND domain = ? AND node_id = ?
        `).run(input.userId, input.domain, source.nodeId);
        this.addReview({
          userId: input.userId,
          domain: input.domain,
          ownerType: 'node',
          ownerId: target.nodeId,
          action: 'approved',
          reviewer: input.reviewer,
          ...(input.reason ? { reason: input.reason } : {}),
        });
        return merged;
      });
      return Promise.resolve({ merged: transaction() });
    });
  }

  getSubgraph(input: MathGraphSubgraphInput): {
    nodes: MathCandidateNode[];
    edges: MathCandidateEdge[];
  } {
    assertScope(input.userId, input.domain);
    const maxHops = Math.min(Math.max(Number(input.maxHops ?? 2), 0), 5);
    const maxNodes = Math.min(Math.max(Number(input.maxNodes ?? 100), 1), 1_000);
    const allowed = new Set<MathGraphStatus>(input.statusFilter ?? ['approved', 'candidate']);
    for (const status of allowed) assertStatus(status);

    const allNodes = this.listNodes({ userId: input.userId, domain: input.domain, limit: 5_000 });
    const allEdges = this.listEdges({ userId: input.userId, domain: input.domain, limit: 10_000 });
    const nodesById = new Map(allNodes.filter(node => allowed.has(node.status)).map(node => [node.nodeId, node]));
    const seeds = input.seedNodeIds
      .map(id => nodesById.get(id))
      .filter((node): node is MathCandidateNode => Boolean(node));
    if (!seeds.length) return { nodes: [], edges: [] };

    const outgoing = new Map<string, MathCandidateEdge[]>();
    const incoming = new Map<string, MathCandidateEdge[]>();
    for (const edge of allEdges) {
      if (!allowed.has(edge.status) || !nodesById.has(edge.fromNodeId) || !nodesById.has(edge.toNodeId)) continue;
      outgoing.set(edge.fromNodeId, [...(outgoing.get(edge.fromNodeId) ?? []), edge]);
      incoming.set(edge.toNodeId, [...(incoming.get(edge.toNodeId) ?? []), edge]);
    }

    const selected = new Map<string, MathCandidateNode>();
    const queue: Array<{ nodeId: string; hop: number }> = seeds.map(seed => ({ nodeId: seed.nodeId, hop: 0 }));
    const seen = new Set(seeds.map(seed => seed.nodeId));
    for (const seed of seeds) selected.set(seed.nodeId, seed);

    while (queue.length && selected.size < maxNodes) {
      const current = queue.shift()!;
      if (current.hop >= maxHops) continue;
      const nextEdges = [
        ...(outgoing.get(current.nodeId) ?? []),
        ...(incoming.get(current.nodeId) ?? []),
      ];
      for (const edge of nextEdges) {
        const nextId = edge.fromNodeId === current.nodeId ? edge.toNodeId : edge.fromNodeId;
        if (seen.has(nextId)) continue;
        const node = nodesById.get(nextId);
        if (!node) continue;
        seen.add(nextId);
        selected.set(nextId, node);
        queue.push({ nodeId: nextId, hop: current.hop + 1 });
        if (selected.size >= maxNodes) break;
      }
    }

    const edges = allEdges.filter(edge => selected.has(edge.fromNodeId) && selected.has(edge.toNodeId));
    return { nodes: [...selected.values()], edges };
  }
}

/** Convenience helper for the common local desktop layout. */
export function sqliteMathGraphStoreForPath(dbPath: string): SqliteMathGraphStore {
  if (!dbPath.trim()) throw new Error('math graph db path is required');
  if (!path.isAbsolute(dbPath)) throw new Error('math graph db path must be absolute');
  return new SqliteMathGraphStore(dbPath);
}
