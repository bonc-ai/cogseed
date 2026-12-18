import { createHash } from 'node:crypto';

import { ONTOLOGY_MD_SOFT_MAX_CHARS, ONTOLOGY_MD_SOFT_MAX_RULES } from '../ontology-md/model';
import { parseMdRecordRef } from '../ontology-md/ref-id';
import { isP3FeatureEnabled, type P3FeatureFlags } from '../p3-feature-flags';
import {
  clusterScanAssetsSync,
  screenClusterContradictionsSync,
  type SyncNliScorer,
} from './clustering';
import type { CognitionAssetSnapshotEntry, OntologyMdDocVolumeStat } from './snapshot';
import type {
  CognitionAssetRef,
  CognitionProposal,
  CognitionScanEvidence,
  CognitionWorkOrder,
} from './types';

export interface CognitionConversationInput {
  id: string;
  title: string;
  messages: string[];
}

export interface BuildCognitionWorkOrdersInput {
  userId: string;
  runId: string;
  at: string;
  assets: CognitionAssetSnapshotEntry[];
  conversations: CognitionConversationInput[];
  previousProposals: CognitionProposal[];
  ontologyDocs?: OntologyMdDocVolumeStat[];
  p3Flags?: Partial<P3FeatureFlags> | null;
  vectors?: ReadonlyMap<string, number[]>;
  nliScorer?: SyncNliScorer;
}

export interface CognitionWorkOrderPlan {
  workOrders: CognitionWorkOrder[];
  /** Only proposals created by this run; already open proposals are reused. */
  proposals: CognitionProposal[];
}

function digest(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex');
}

function emptyEvidence(): CognitionScanEvidence {
  return { conversationIds: [], reviewIds: [], usageReceiptIds: [], structuralIssueKeys: [] };
}

function assetKey(asset: CognitionAssetRef): string {
  return `${asset.kind}:${asset.id}`;
}

function workOrderId(runId: string, asset: CognitionAssetRef | null, conversationId?: string): string {
  return `cwo-${digest([runId, asset ? assetKey(asset) : 'new', conversationId || '']).slice(0, 16)}`;
}

function proposalId(userId: string, action: string, asset: CognitionAssetRef, target: CognitionAssetRef): string {
  return `csp-${digest([userId, action, assetKey(asset), assetKey(target)]).slice(0, 20)}`;
}

/**
 * Build one work order per in-use asset. Conversation signals never create a
 * second work order for the same asset; unmatched conversation material becomes
 * a separate new-item work order that is explicitly marked as awaiting semantic
 * extraction. This slice deliberately produces no free-form adjustments.
 */
export function buildCognitionWorkOrders(input: BuildCognitionWorkOrdersInput): CognitionWorkOrderPlan {
  const orders = new Map<string, CognitionWorkOrder>();
  const previous = new Map(input.previousProposals.map((proposal) => [proposal.id, proposal]));
  const proposals: CognitionProposal[] = [];
  for (const entry of input.assets) {
    orders.set(assetKey(entry.ref), {
      id: workOrderId(input.runId, entry.ref),
      asset: entry.ref,
      conclusion: 'no_change',
      reason: 'no_adjustment_signal',
      evidence: {
        conversationIds: [],
        reviewIds: [...entry.reviewIds],
        usageReceiptIds: [...entry.usageReceiptIds],
        structuralIssueKeys: [...entry.structuralIssueKeys],
      },
      at: input.at,
    });
  }

  // P2a volume discipline advisory: attach `volume_exceeded:<ontologyId>` as read-only advice
  // (never auto-deletes rules or emits archive_delete proposals).
  const exceededOntologyIds = new Set<string>();
  for (const docStat of input.ontologyDocs || []) {
    const overRules = docStat.overRules ?? docStat.ruleCount > ONTOLOGY_MD_SOFT_MAX_RULES;
    const overChars = docStat.overChars ?? docStat.charCount > ONTOLOGY_MD_SOFT_MAX_CHARS;
    if (overRules || overChars) exceededOntologyIds.add(docStat.id);
  }
  if (exceededOntologyIds.size > 0) {
    for (const order of orders.values()) {
      if (!order.asset || order.asset.kind !== 'ontology') continue;
      const parsedMd = parseMdRecordRef(order.asset.id);
      const ontId = parsedMd?.docId || order.asset.moduleId
        || (order.asset.id.startsWith('md:') ? order.asset.id.slice(3) : '');
      if (!ontId || !exceededOntologyIds.has(ontId)) continue;
      const key = `volume_exceeded:${ontId}`;
      if (!order.evidence.structuralIssueKeys.includes(key)) {
        order.evidence.structuralIssueKeys.push(key);
      }
    }
  }
  for (const order of orders.values()) {
    if (order.conclusion === 'no_change'
      && order.reason === 'no_adjustment_signal'
      && order.evidence.structuralIssueKeys.some((k) => k.startsWith('volume_exceeded:'))) {
      order.reason = 'volume_exceeded_advisory';
    }
  }

  const firstByDuplicate = new Map<string, CognitionAssetSnapshotEntry>();
  for (const entry of input.assets) {
    if (!entry.duplicateKey) continue;
    const first = firstByDuplicate.get(entry.duplicateKey);
    if (!first) { firstByDuplicate.set(entry.duplicateKey, entry); continue; }
    const order = orders.get(assetKey(entry.ref));
    if (!order) continue;
    if (entry.ref.kind === 'skill') {
      // 重复技能不做「只移出」：等语义研判把副本独有正文并入保留方后
      // 再移出副本（提案在语义阶段生成，无模型则本轮无动作）。
      order.reason = 'duplicate_skill_pending_merge';
      order.evidence.structuralIssueKeys.push(`duplicate_skill:${first.ref.id}`);
      continue;
    }
    const action = entry.duplicateMode || 'archive_delete';
    const id = proposalId(input.userId, action, entry.ref, first.ref);
    const existing = previous.get(id);
    if (existing) {
      order.reason = `proposal_${existing.status}`;
      if (existing.status === 'pending_review') {
        order.conclusion = action === 'merge' ? 'merge' : 'archive_delete';
        order.proposalId = id;
        order.evidence.structuralIssueKeys.push(`${action === 'merge' ? 'duplicate_entity' : 'duplicate_rule'}:${first.ref.id}`);
      }
      continue;
    }
    order.conclusion = action === 'merge' ? 'merge' : 'archive_delete';
    order.reason = action === 'merge' ? 'duplicate_entity' : 'duplicate_rule';
    order.proposalId = id;
    order.evidence.structuralIssueKeys.push(`${action === 'merge' ? 'duplicate_entity' : 'duplicate_rule'}:${first.ref.id}`);
    const parsedMd = entry.ref.kind === 'ontology' ? parseMdRecordRef(entry.ref.id) : null;
    const ontologyId = parsedMd?.docId || entry.ref.moduleId
      || (entry.ref.id.startsWith('md:') ? entry.ref.id.slice(3) : '');
    const ruleTarget = entry.anchorId || parsedMd?.label || entry.ref.title;
    const ontologyMdPatch = entry.ref.kind === 'ontology' && action === 'archive_delete' && ontologyId && ruleTarget
      ? {
        ontologyId,
        ...(entry.ref.version !== undefined ? { expectedVersion: entry.ref.version } : {}),
        mutation: { kind: 'deleteRule' as const, ruleTitle: ruleTarget },
      }
      : undefined;
    proposals.push({
      id,
      workOrderId: order.id,
      action,
      target: entry.ref,
      ...(entry.ref.version !== undefined ? { targetVersion: entry.ref.version } : {}),
      ...(ontologyMdPatch ? { ontologyMdPatch } : {}),
      ...(action === 'merge' ? {
        mergeInto: first.ref,
        ...(first.ref.version !== undefined ? { mergeIntoVersion: first.ref.version } : {}),
      } : {}),
      summary: action === 'merge'
        ? `「${entry.ref.title}」与「${first.ref.title}」是同一实体，建议合并到后者。`
        : `「${entry.ref.title}」与「${first.ref.title}」内容重复，建议归档这一条。`,
      evidence: order.evidence,
      status: 'pending_review',
      createdAt: input.at,
    });
  }

  // 上游原件已更新：等语义研判把上游变更整合进副本正文（保留副本独有改进），
  // 提案在语义阶段生成，无模型则本轮无动作。结构信号已在快照里登记。
  for (const entry of input.assets) {
    if (entry.ref.kind !== 'skill' || !entry.upstreamUpdate) continue;
    const order = orders.get(assetKey(entry.ref));
    if (order && order.conclusion === 'no_change') order.reason = 'upstream_update_pending_integration';
  }

  if (isP3FeatureEnabled('scanVectorClustering', input.p3Flags, { userId: input.userId })) {
    const clusterable = input.assets.map((entry) => ({
      id: assetKey(entry.ref),
      kind: entry.ref.kind,
      title: entry.ref.title,
      matchText: entry.matchText,
      ...(entry.duplicateKey ? { duplicateKey: entry.duplicateKey } : {}),
      ...(entry.ontologyKind ? { ontologyKind: entry.ontologyKind } : {}),
    }));
    const clustering = clusterScanAssetsSync(clusterable, { vectors: input.vectors });
    const contradictions = screenClusterContradictionsSync(clusterable, clustering.clusters, {
      nliScorer: input.nliScorer,
    });

    const addIssueKey = (key: string, issueKey: string) => {
      const order = orders.get(key);
      if (!order) return;
      if (!order.evidence.structuralIssueKeys.includes(issueKey)) {
        order.evidence.structuralIssueKeys.push(issueKey);
      }
    };

    for (const conflict of contradictions) {
      addIssueKey(conflict.leftId, `cluster_contradiction:${conflict.rightId}`);
      addIssueKey(conflict.rightId, `cluster_contradiction:${conflict.leftId}`);
      for (const sideKey of [conflict.leftId, conflict.rightId]) {
        const order = orders.get(sideKey);
        if (order && order.conclusion === 'no_change'
          && (order.reason === 'no_adjustment_signal' || order.reason === 'volume_exceeded_advisory')) {
          order.reason = 'cluster_contradiction_detected';
        }
      }
    }

    for (const pair of clustering.duplicatePairs) {
      const leftOrder = orders.get(pair.leftId);
      const rightOrder = orders.get(pair.rightId);
      if (!leftOrder || !rightOrder) continue;
      // Skip pairs already handled deterministically by exact duplicateKey
      if (leftOrder.conclusion !== 'no_change' || rightOrder.conclusion !== 'no_change') continue;
      addIssueKey(pair.rightId, `semantic_duplicate:${pair.leftId}`);
      if (rightOrder.reason === 'no_adjustment_signal') {
        rightOrder.reason = 'semantic_duplicate_detected';
      }
    }

    for (const pair of clustering.relatedPairs) {
      addIssueKey(pair.leftId, `cluster_related:${pair.rightId}`);
      addIssueKey(pair.rightId, `cluster_related:${pair.leftId}`);
    }
  }

  const matchedConversations = new Set<string>();
  for (const conversation of input.conversations) {
    const body = [conversation.title, ...conversation.messages].join('\n').toLowerCase();
    for (const entry of input.assets) {
      const title = entry.ref.title.trim().toLowerCase();
      if (title.length < 2 || !body.includes(title)) continue;
      matchedConversations.add(conversation.id);
      const order = orders.get(assetKey(entry.ref));
      if (!order) continue;
      if (!order.evidence.conversationIds.includes(conversation.id)) order.evidence.conversationIds.push(conversation.id);
      if (order.conclusion === 'no_change' && order.reason === 'no_adjustment_signal') {
        order.reason = 'conversation_evidence_only';
      }
    }
  }

  for (const conversation of input.conversations) {
    if (matchedConversations.has(conversation.id)) continue;
    const id = workOrderId(input.runId, null, conversation.id);
    orders.set(`new:${conversation.id}`, {
      id,
      asset: null,
      conclusion: 'no_change',
      reason: 'conversation_pending_semantic_extraction',
      evidence: { ...emptyEvidence(), conversationIds: [conversation.id] },
      at: input.at,
    });
  }

  return { workOrders: [...orders.values()], proposals };
}
