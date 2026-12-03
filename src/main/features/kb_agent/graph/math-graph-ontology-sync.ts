/** Approved math graph → ontology sync. This is the only graph bridge into the
 * formal ontology: rows stay candidates in the graph store until a human
 * approves them, and the generated ontology records keep graph provenance. */

import { createHash } from 'node:crypto';
import { safeId } from '../../../storage';
import { commitOntologyCommand, readOntologyDocument } from '../../cognition/ontology/service';
import type { OntologyDocument } from '../../cognition/ontology/model';
import type { SqliteMathGraphStore } from './math-graph-store';
import type { MathCandidateNode } from './math-graph-types';

export type MathGraphOntologyDomainKind = NonNullable<MathCandidateNode['domainKind']>;

export interface SyncMathGraphOntologyInput {
  userId: string;
  domain: string;
  moduleId: string;
  entityTypeId?: string;
  reviewer?: string;
}

export interface MathGraphOntologySyncDeps {
  store: Pick<SqliteMathGraphStore, 'listNodes' | 'listEdges'>;
  readDocument?: (userId: string) => OntologyDocument;
  commit?: typeof commitOntologyCommand;
  now?: () => Date;
}

export interface MathGraphOntologySyncResult {
  graphDomain: string;
  ontologyModuleId: string;
  approvedNodes: number;
  approvedEdges: number;
  syncedRecords: string[];
  skippedApprovedNodes: string[];
  skippedApprovedEdges: string[];
  commandIds: string[];
  duplicates: string[];
}

export interface MathGraphOntologyActionDraft {
  recordId: string;
  sourceNodeId: string;
  record: Record<string, unknown>;
}

const RULE_KINDS = new Set<MathGraphOntologyDomainKind>(['theorem', 'formula', 'method', 'mistake-rule']);

function stableRecordId(prefix: string, value: string): string {
  if (safeId(value) && !value.startsWith('__')) return value;
  return `${prefix}-${createHash('sha256').update(value).digest('hex').slice(0, 24)}`;
}

function graphRecordId(domain: string, nodeId: string): string {
  return stableRecordId('mgn', `${domain}:${nodeId}`);
}

function bounded(value: unknown, max: number): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function sourceLabel(node: MathCandidateNode, domain: string): string {
  return bounded(`Math graph approved ${domain}/${node.nodeType}/${node.domainKind ?? 'fact'} ${node.nodeId}`, 200);
}

function ruleAction(node: MathCandidateNode, domain: string): MathGraphOntologyActionDraft {
  const statement = bounded(node.statement || node.name, 10_000);
  const domainKind = node.domainKind as 'theorem' | 'formula' | 'method' | 'mistake-rule';
  return {
    recordId: graphRecordId(domain, node.nodeId),
    sourceNodeId: node.nodeId,
    record: {
      id: graphRecordId(domain, node.nodeId),
      kind: 'rule',
      moduleId: '',
      name: bounded(node.name, 200),
      requirement: statement,
      strength: domainKind === 'method' ? 'default'
        : domainKind === 'mistake-rule' ? 'suggestion' : 'required',
      condition: null,
      effect: { kind: 'note' },
      exception: '',
      domainKind,
      ...(node.nodeType === 'mistake' ? { forbiddenWhen: [bounded(node.name, 1_000)] } : {}),
      ...(node.nodeType === 'method' ? { applicableWhen: [bounded(node.name, 1_000)] } : {}),
      conversationGuidance: statement,
      access: 'task',
      certainty: 'confirmed',
      source: {
        kind: 'candidate',
        label: sourceLabel(node, domain),
        recordId: stableRecordId('mgn-src', `${domain}:${node.nodeId}`),
        refs: [{ kind: 'candidate', id: stableRecordId('mgn-src', `${domain}:${node.nodeId}`) }],
      },
    },
  };
}

function entityAction(node: MathCandidateNode, domain: string, typeId: string): MathGraphOntologyActionDraft {
  const recordId = graphRecordId(domain, node.nodeId);
  const sourceId = stableRecordId('mgn-src', `${domain}:${node.nodeId}`);
  return {
    recordId,
    sourceNodeId: node.nodeId,
    record: {
      id: recordId,
      kind: 'entity',
      moduleId: '',
      typeId,
      name: bounded(node.name, 200),
      description: bounded(node.statement || node.name, 4_000),
      aliases: node.aliases.slice(0, 30).map(alias => bounded(alias, 200)).filter(Boolean),
      identityStatus: 'confirmed',
      domainKind: node.domainKind ?? 'concept',
      access: 'task',
      certainty: 'confirmed',
      source: { kind: 'candidate', label: sourceLabel(node, domain), recordId: sourceId, refs: [{ kind: 'candidate', id: sourceId }] },
    },
  };
}

/** Pure projection builder used by tests and by the service before committing. */
export function buildApprovedGraphOntologyActions(
  document: OntologyDocument,
  nodes: readonly MathCandidateNode[],
  input: { domain: string; moduleId: string; entityTypeId: string },
): { actions: Array<Record<string, unknown>>; records: string[]; skipped: string[] } {
  const actions: Array<Record<string, unknown>> = [];
  const records: string[] = [];
  const skipped: string[] = [];
  const alreadySynced = (sourceNodeId: string): boolean => Object.values(document.records).some(record => (
    record.source.recordId === stableRecordId('mgn-src', `${input.domain}:${sourceNodeId}`)
    || record.source.refs?.some(ref => ref.id === stableRecordId('mgn-src', `${input.domain}:${sourceNodeId}`))
  ));
  for (const node of nodes) {
    if (node.status !== 'approved' || !node.domainKind) {
      skipped.push(node.nodeId);
      continue;
    }
    if (alreadySynced(node.nodeId)) continue;
    const action = RULE_KINDS.has(node.domainKind)
      ? ruleAction(node, input.domain)
      : entityAction(node, input.domain, input.entityTypeId);
    action.record.moduleId = input.moduleId;
    actions.push({
      intent: 'create',
      recordId: action.recordId,
      record: action.record,
      sourceLabel: sourceLabel(node, input.domain),
      sourceRefs: [{ kind: 'candidate', id: stableRecordId('mgn-src', `${input.domain}:${node.nodeId}`) }],
    });
    records.push(action.recordId);
  }
  return { actions, records, skipped };
}

export async function syncApprovedMathGraphToOntology(
  input: SyncMathGraphOntologyInput,
  deps: MathGraphOntologySyncDeps,
): Promise<MathGraphOntologySyncResult> {
  if (!safeId(input.userId) || !safeId(input.domain) || !safeId(input.moduleId)) {
    throw new Error('invalid math graph ontology sync scope');
  }
  const entityTypeId = safeId(input.entityTypeId ?? '') ? input.entityTypeId! : 'math-concept';
  const document = (deps.readDocument || readOntologyDocument)(input.userId);
  const approvedNodes = deps.store.listNodes({ userId: input.userId, domain: input.domain, status: 'approved', limit: 5_000 });
  const approvedEdges = deps.store.listEdges({ userId: input.userId, domain: input.domain, status: 'approved', limit: 10_000 });
  const projected = buildApprovedGraphOntologyActions(document, approvedNodes, {
    domain: input.domain,
    moduleId: input.moduleId,
    entityTypeId,
  });
  const commandIds: string[] = [];
  const duplicates: string[] = [];
  const commit = deps.commit || commitOntologyCommand;
  for (let offset = 0; offset < projected.actions.length; offset += 50) {
    const actions = projected.actions.slice(offset, offset + 50);
    const digest = createHash('sha256').update(JSON.stringify([
      input.userId, input.domain, input.moduleId, entityTypeId, actions,
    ])).digest('hex').slice(0, 32);
    const outcome = await commit(input.userId, {
      commandId: `math-graph-sync-${digest}`,
      expectedRevision: document.revision,
      actions,
    });
    commandIds.push(outcome.receipt.commandId);
    if (outcome.duplicate) duplicates.push(outcome.receipt.commandId);
  }
  return {
    graphDomain: input.domain,
    ontologyModuleId: input.moduleId,
    approvedNodes: approvedNodes.length,
    approvedEdges: approvedEdges.length,
    syncedRecords: projected.records,
    skippedApprovedNodes: projected.skipped,
    skippedApprovedEdges: approvedEdges.map(edge => edge.edgeId),
    commandIds,
    duplicates,
  };
}
