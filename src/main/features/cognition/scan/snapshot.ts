import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import * as path from 'node:path';

import { userSkillsDir } from '../../../paths';
import { readJsonl, safeId } from '../../../storage';
import { conversationLayout } from '../../../util/project-layout';
import * as chats from '../../chats';
import { parseSkillFrontmatter, readSkillCognitionMetaForUser } from '../../skills';
import { readCognitionSkillForkInfo } from '../skill-fork-status';
import { listKstarJsonRecords } from '../../kstar/episode-store';
import { listAssetUsageReceipts } from '../../recall/asset-usage-receipt';
import { readTwoHomesInspectionReport } from '../two-homes-inspection';
import { listOntologyUsageReceipts } from '../ontology-shared/usage-receipt';
import { assessOntologyMdVolume } from '../ontology-md/model';
import { safeMdReadRefId } from '../ontology-md/ref-id';
import { listOntologiesMd, readOntologyMd } from '../ontology-md/store';
import { isP3FeatureEnabled, type P3FeatureFlags } from '../p3-feature-flags';
import { learningExcludedMessageIds } from '../../recall/task-learning-boundary';
import { isCognitionSourceEnabled } from '../../recall/source-control';
import {
  clusterScanAssets,
  computeDecayedActivityScore,
  screenClusterContradictions,
  type AssetCluster,
  type ContradictionCandidate,
  type NliScorer,
} from './clustering';
import type { CognitionAssetRef, CognitionScanMessageWitness } from './types';

export interface OntologyMdDocVolumeStat {
  id: string;
  title: string;
  ruleCount: number;
  charCount: number;
  overRules?: boolean;
  overChars?: boolean;
  warningReasons?: string[];
}

export interface CognitionAssetSnapshotEntry {
  ref: CognitionAssetRef;
  /** Optional hidden anchor id (`r_...` / `e_...` / `c_...`) for ONTOLOGY.md entries. */
  anchorId?: string;
  /** Read-only matching text from the asset body; never persisted in the receipt. */
  matchText: string;
  /** Active rules/entities with the same key are adjustment candidates. */
  duplicateKey?: string;
  duplicateMode?: 'archive_delete' | 'merge';
  ontologyKind?: string;
  /** Skill body for bounded patch drafting; never persisted in the receipt. */
  bodyText?: string;
  /** The official original has a newer installed version than this copy's fork baseline;
   *  carries the upstream body for integration drafting. Never persisted in the receipt. */
  upstreamUpdate?: { contentId: string; fromVersion: string; toVersion: string; upstreamBodyText: string };
  usageReceiptIds: string[];
  reviewIds: string[];
  structuralIssueKeys: string[];
  /** P3-2 exponential time-decay activity score (populated only when scanVectorClustering is enabled). */
  activityScore?: number;
  stale?: boolean;
  clusterId?: string;
}

export interface CognitionReviewEvidence {
  id: string;
  outcome: string;
  attribution: string;
  confidence: number;
  lesson: string;
  reason: string;
}

export interface CognitionAssetSnapshot {
  entries: CognitionAssetSnapshotEntry[];
  ontologyRecords: number;
  skills: number;
  reviews: Record<string, CognitionReviewEvidence>;
  /** Per-document rule/char stats from ONTOLOGY.md for volume discipline checks (P2a prep). */
  ontologyDocs?: OntologyMdDocVolumeStat[];
  /** P3-2 clustering and NLI contradiction pre-screen summary (only when scanVectorClustering is enabled). */
  p3Clustering?: {
    clusters: AssetCluster[];
    contradictions: ContradictionCandidate[];
    usedFallback: boolean;
  };
}

export interface CognitionConversationSnapshot {
  conversations: Array<{ id: string; title: string; updatedAt: string; messages: string[]; sourceMessages: CognitionScanMessageWitness[] }>;
  skipped: number;
  errors: string[];
}

const MAX_SKILLS = 100;

function normalized(value: unknown): string {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function readOntologyMdEntries(userId: string): {
  entries: CognitionAssetSnapshotEntry[];
  ontologyDocs: OntologyMdDocVolumeStat[];
} {
  const entries: CognitionAssetSnapshotEntry[] = [];
  const ontologyDocs: OntologyMdDocVolumeStat[] = [];
  for (const summary of listOntologiesMd(userId, { includeArchived: false })) {
    const doc = readOntologyMd(userId, summary.id);
    if (!doc) continue;
    const { meta, rules, entities, concepts } = doc.parsed;
    const volume = assessOntologyMdVolume(doc.parsed, doc.raw.length);
    const volumeIssueKeys = (volume.overRules || volume.overChars) ? [`volume_exceeded:${doc.id}`] : [];
    ontologyDocs.push({
      id: doc.id,
      title: meta.title || doc.id,
      ruleCount: volume.ruleCount,
      charCount: volume.charCount,
      overRules: volume.overRules,
      overChars: volume.overChars,
      ...(volume.warningReasons.length ? { warningReasons: volume.warningReasons } : {}),
    });
    for (const rule of rules) {
      const normBody = normalized(rule.body).toLowerCase();
      entries.push({
        ref: {
          kind: 'ontology',
          id: safeMdReadRefId('rule', doc.id, rule.title, rule.anchorId),
          title: rule.title,
          moduleId: doc.id,
          version: meta.version,
        },
        ...(rule.anchorId ? { anchorId: rule.anchorId } : {}),
        matchText: `${rule.title} ${rule.condition || ''} ${rule.body} ${rule.exception || ''}`.trim(),
        usageReceiptIds: [],
        reviewIds: [],
        structuralIssueKeys: [...volumeIssueKeys],
        ontologyKind: 'rule',
        ...(normBody ? { duplicateKey: `${doc.id}\u0000rule\u0000${normBody}`, duplicateMode: 'archive_delete' as const } : {}),
      });
    }
    for (const entity of entities) {
      const rels = entity.relations.map((r) => `${r.predicate} ${r.target}`).join(' ');
      const facts = entity.facts.map((f) => `${f.key} ${f.value}`).join(' ');
      entries.push({
        ref: {
          kind: 'ontology',
          id: safeMdReadRefId('entity', doc.id, entity.name, entity.anchorId),
          title: entity.name,
          moduleId: doc.id,
          version: meta.version,
        },
        ...(entity.anchorId ? { anchorId: entity.anchorId } : {}),
        matchText: `${entity.name} ${entity.entityType || ''} ${entity.summary || ''} ${rels} ${facts}`.trim(),
        usageReceiptIds: [],
        reviewIds: [],
        structuralIssueKeys: [...volumeIssueKeys],
        ontologyKind: 'entity',
      });
    }
    for (const concept of concepts) {
      entries.push({
        ref: {
          kind: 'ontology',
          id: safeMdReadRefId('concept', doc.id, concept.name, concept.anchorId),
          title: concept.name,
          moduleId: doc.id,
          version: meta.version,
        },
        ...(concept.anchorId ? { anchorId: concept.anchorId } : {}),
        matchText: `${concept.name} ${concept.description} ${concept.boundary}`.trim(),
        usageReceiptIds: [],
        reviewIds: [],
        structuralIssueKeys: [...volumeIssueKeys],
        ontologyKind: 'definition',
      });
    }
  }
  return { entries, ontologyDocs };
}

function readUpstreamUpdate(userId: string, skillId: string): CognitionAssetSnapshotEntry['upstreamUpdate'] {
  const info = readCognitionSkillForkInfo(userId, skillId);
  if (!info?.upstreamPending) return undefined;
  let upstreamBodyText = '';
  try {
    upstreamBodyText = fs.readFileSync(path.join(info.treeDir, 'SKILL.md'), 'utf8').slice(0, 8_000);
  } catch { return undefined; }
  if (!upstreamBodyText) return undefined;
  return {
    contentId: info.forkedFrom.contentId,
    fromVersion: info.upstreamPending.fromVersion,
    toVersion: info.upstreamPending.toVersion,
    upstreamBodyText,
  };
}

function readSkillEntries(userId: string): CognitionAssetSnapshotEntry[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(userSkillsDir(userId), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && safeId(entry.name))
      .map((entry) => entry.name)
      .slice(0, MAX_SKILLS);
  } catch {
    return [];
  }
  const entries: CognitionAssetSnapshotEntry[] = [];
  for (const skillId of names) {
    if (!readSkillCognitionMetaForUser(userId, skillId).cognitionOwned) continue;
    let frontmatter: ReturnType<typeof parseSkillFrontmatter> = {};
    let bodyText = '';
    try {
      const text = fs.readFileSync(path.join(userSkillsDir(userId), skillId, 'SKILL.md'), 'utf8');
      frontmatter = parseSkillFrontmatter(text);
      bodyText = text.slice(0, 8_000);
    } catch {
      // A broken skill body is still an asset with a directory identity.
    }
    const title = normalized(frontmatter.name) || skillId;
    const description = normalized(frontmatter.description_zh || frontmatter.description);
    const upstreamUpdate = readUpstreamUpdate(userId, skillId);
    entries.push({
      ref: { kind: 'skill', id: skillId, title },
      matchText: `${title} ${description}`,
      ...(bodyText ? { bodyText } : {}),
      ...(upstreamUpdate ? { upstreamUpdate } : {}),
      ...(title && description
        ? { duplicateKey: `skill\u0000${title.toLowerCase()}\u0000${description.toLowerCase()}`, duplicateMode: 'archive_delete' as const }
        : {}),
      usageReceiptIds: [],
      reviewIds: [],
      structuralIssueKeys: upstreamUpdate ? [`upstream_update:${upstreamUpdate.contentId}`] : [],
    });
  }
  return entries;
}

export interface ReadCognitionAssetSnapshotOptions {
  p3Flags?: Partial<P3FeatureFlags> | null;
  now?: Date;
  vectors?: ReadonlyMap<string, number[]>;
  embedTexts?: (texts: readonly string[]) => Promise<Array<number[] | null>>;
  nliScorer?: NliScorer;
}

/** Read every in-use knowledge body: active ontology knowledge records and
 * cognition-owned skills. The snapshot is the only asset input of one scan. */
export async function readCognitionAssetSnapshot(
  userId: string,
  options: ReadCognitionAssetSnapshotOptions = {},
): Promise<CognitionAssetSnapshot> {
  if (!safeId(userId)) throw new Error('invalid cognition scan user');
  const { entries: ontologyEntries, ontologyDocs } = readOntologyMdEntries(userId);
  const skillEntries = readSkillEntries(userId);
  const entries = [...ontologyEntries, ...skillEntries];
  const [ontologyReceipts, assetReceipts, reviews] = await Promise.all([
    listOntologyUsageReceipts(userId).catch(() => []),
    listAssetUsageReceipts(userId).catch(() => []),
    listKstarJsonRecords(userId, 'reviews').catch(() => []),
  ]);
  const report = readTwoHomesInspectionReport(userId);
  const reviewEvidence: Record<string, CognitionReviewEvidence> = {};
  for (const review of reviews) {
    if (typeof review.id !== 'string' || !safeId(review.id)) continue;
    const row = review as Record<string, unknown>;
    const lesson = typeof row.lesson === 'string' ? row.lesson.slice(0, 2_000) : '';
    const reason = typeof row.reason === 'string' ? row.reason.slice(0, 2_000) : '';
    if (!lesson && !reason) continue;
    reviewEvidence[review.id] = {
      id: review.id,
      outcome: String(row.outcome || ''),
      attribution: String(row.attribution || ''),
      confidence: typeof row.confidence === 'number' ? row.confidence : 0,
      lesson,
      reason,
    };
  }
  for (const entry of entries) {
    if (entry.ref.kind === 'ontology') {
      entry.usageReceiptIds.push(...ontologyReceipts
        .filter((receipt) => receipt.recordId === entry.ref.id)
        .map((receipt) => receipt.id));
      for (const review of reviews) {
        if (typeof review.id !== 'string' || !reviewEvidence[review.id]) continue;
        const row = review as Record<string, unknown>;
        const audit = row.knowledgeAudit as {
          ontologyRead?: unknown;
          declared?: { refs?: Array<{ kind?: unknown; id?: unknown }> };
        } | undefined;
        const referenced = new Set<string>();
        if (Array.isArray(audit?.ontologyRead)) {
          for (const id of audit.ontologyRead) if (typeof id === 'string') referenced.add(id);
        }
        for (const ref of audit?.declared?.refs || []) {
          if (ref.kind !== 'ontology' || typeof ref.id !== 'string') continue;
          referenced.add(ref.id.split('/').pop() || ref.id);
        }
        if (referenced.has(entry.ref.id)) entry.reviewIds.push(review.id);
      }
    } else {
      entry.usageReceiptIds.push(...assetReceipts
        .filter((receipt) => receipt.assetId === entry.ref.id)
        .map((receipt) => receipt.id));
      entry.reviewIds.push(...reviews
        .filter((review) => {
          const usage = (review as Record<string, unknown>).skillUsage;
          return usage && typeof usage === 'object' && Object.hasOwn(usage as Record<string, unknown>, entry.ref.id)
            && typeof review.id === 'string';
        })
        .map((review) => review.id));
    }
    entry.structuralIssueKeys.push(...(report?.issues || [])
      .filter((issue) => issue.status === 'open' && issue.key.includes(entry.ref.id))
      .map((issue) => issue.key));
  }
  if (isP3FeatureEnabled('scanVectorClustering', options.p3Flags, { userId })) {
    const nowMs = (options.now || new Date()).getTime();
    const msPerDay = 86_400_000;

    for (const entry of entries) {
      let latestCitationMs = 0;
      let overrideCount = 0;

      if (entry.ref.kind === 'ontology') {
        for (const receipt of ontologyReceipts) {
          if (receipt.recordId !== entry.ref.id) continue;
          const ms = Date.parse(receipt.createdAt);
          if (Number.isFinite(ms) && ms > latestCitationMs) latestCitationMs = ms;
        }
      } else {
        for (const receipt of assetReceipts) {
          if (receipt.assetId !== entry.ref.id) continue;
          if (receipt.status === 'contradicted') overrideCount += 1;
          const ms = Date.parse(receipt.createdAt);
          if (Number.isFinite(ms) && ms > latestCitationMs) latestCitationMs = ms;
        }
      }

      let positiveReviewCount = 0;
      let negativeReviewCount = 0;
      for (const reviewId of entry.reviewIds) {
        const rev = reviewEvidence[reviewId];
        if (!rev) continue;
        if (rev.outcome === 'worse_than_expected' || rev.outcome === 'failed') negativeReviewCount += 1;
        else if (rev.outcome === 'better_than_expected' || rev.outcome === 'as_expected' || rev.outcome === 'met') positiveReviewCount += 1;
      }

      const daysSinceLastCitation = latestCitationMs > 0
        ? Math.max(0, (nowMs - latestCitationMs) / msPerDay)
        : 60;
      const activity = computeDecayedActivityScore({
        citationCount: entry.usageReceiptIds.length,
        daysSinceLastCitation,
        positiveReviewCount,
        negativeReviewCount,
        overrideCount,
      });
      entry.activityScore = activity.score;
      entry.stale = activity.stale;
    }

    const clusterable = entries.map((entry) => ({
      id: `${entry.ref.kind}:${entry.ref.id}`,
      kind: entry.ref.kind,
      title: entry.ref.title,
      matchText: entry.matchText,
      ...(entry.duplicateKey ? { duplicateKey: entry.duplicateKey } : {}),
      ...(entry.ontologyKind ? { ontologyKind: entry.ontologyKind } : {}),
    }));
    const clustering = await clusterScanAssets(clusterable, {
      vectors: options.vectors,
      embedTexts: options.embedTexts,
    });
    const contradictions = await screenClusterContradictions(clusterable, clustering.clusters, {
      nliScorer: options.nliScorer,
    });
    const entryByKey = new Map(entries.map((e) => [`${e.ref.kind}:${e.ref.id}`, e]));
    for (const cluster of clustering.clusters) {
      for (const memberId of cluster.memberIds) {
        const entry = entryByKey.get(memberId);
        if (entry) entry.clusterId = cluster.clusterId;
      }
    }

    return {
      entries,
      ontologyRecords: ontologyEntries.length,
      skills: skillEntries.length,
      reviews: reviewEvidence,
      ontologyDocs,
      p3Clustering: {
        clusters: clustering.clusters,
        contradictions,
        usedFallback: clustering.usedFallback,
      },
    };
  }

  return {
    entries,
    ontologyRecords: ontologyEntries.length,
    skills: skillEntries.length,
    reviews: reviewEvidence,
    ontologyDocs,
  };
}

function messageText(row: Record<string, unknown>): string {
  const text = typeof row.text === 'string' ? row.text : '';
  if (text.trim()) return text;
  return typeof row.model_text === 'string' ? row.model_text : '';
}

export function cognitionScanMessageHash(row: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify([row.from, row.run_id, messageText(row)])).digest('hex');
}

/** Freeze the conversations touched since the last successful scan. Reading a
 * conversation never changes it; unreadable sources are reported, not guessed. */
export async function readCognitionConversationSnapshot(
  userId: string,
  since: string | null,
  limit = 60,
): Promise<CognitionConversationSnapshot> {
  if (!safeId(userId)) throw new Error('invalid cognition scan user');
  const sinceMs = since && Number.isFinite(Date.parse(since)) ? Date.parse(since) : 0;
  const conversations: CognitionConversationSnapshot['conversations'] = [];
  const errors: string[] = [];
  let skipped = 0;
  let rows: Awaited<ReturnType<typeof chats.listConversations>> = [];
  try {
    rows = await chats.listConversations(userId);
  } catch (error) {
    return { conversations, skipped, errors: [`conversation_list_unavailable:${(error as Error).message}`] };
  }
  // 增量扫描（存在 lastConversationAt 水位线）按时间升序取批，配合水位线分批前推避免饿死旧对话；
  // 首次全量回填按最新倒序取最近 limit 条，作为有界冷启动窗口。
  const ordered = [...rows].sort((a, b) => (
    sinceMs > 0
      ? String(a.updated_at || '').localeCompare(String(b.updated_at || ''))
      : String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
  ));
  for (const conversation of ordered) {
    const updatedAt = String(conversation.updated_at || '');
    if (sinceMs && (!Number.isFinite(Date.parse(updatedAt)) || Date.parse(updatedAt) <= sinceMs)) continue;
    if (conversations.length >= limit) { skipped += 1; continue; }
    const cid = String(conversation.conversation_id || '');
    if (!safeId(cid)) continue;
    let messages: string[] = [];
    let sourceMessages: CognitionScanMessageWitness[] = [];
    try {
      const layout = conversationLayout(userId, cid, conversation.project_id || null);
      if (!(await isCognitionSourceEnabled(userId, { kind: 'conversation', id: cid }))) continue;
      const raw = await readJsonl<Record<string, unknown>>(layout.messageFile, 500);
      const candidates = raw.filter((row): row is Record<string, unknown> & { id: string } => {
        if (row.deleted_at || row.origin_auto_task_id) return false;
        const ts = typeof row.ts === 'string' ? row.ts : '';
        return safeId(row.id) && messageText(row).trim().length > 0
          && (!sinceMs || (Number.isFinite(Date.parse(ts)) && Date.parse(ts) > sinceMs));
      });
      const excluded = await learningExcludedMessageIds(userId, cid, candidates);
      const readable = candidates.filter((row) => !excluded.has(row.id));
      messages = readable.map(messageText);
      sourceMessages = readable.map((row) => ({ conversationId: cid, messageId: row.id, contentHash: cognitionScanMessageHash(row) }));
    } catch (error) {
      errors.push(`conversation_unavailable:${cid}:${(error as Error).message}`);
    }
    // A conversation touched without new message content (rename, open) is not
    // new dialogue. Scanning input requires at least one readable new message;
    // an empty work order would only burn the semantic extraction budget.
    if (!messages.length) continue;
    conversations.push({
      id: cid,
      title: normalized(conversation.title) || cid,
      updatedAt,
      messages,
      sourceMessages,
    });
  }
  return { conversations, skipped, errors };
}
