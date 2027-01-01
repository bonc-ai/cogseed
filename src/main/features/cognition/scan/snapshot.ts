import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import * as path from 'node:path';

import { userSkillsDir } from '../../../paths';
import { readJsonl, safeId } from '../../../storage';
import { conversationLayout } from '../../../util/project-layout';
import * as chats from '../../chats';
import { parseSkillFrontmatter, readSkillCognitionMetaForUser } from '../../skills';
import { readCognitionSkillForkInfo } from '../skill-fork-status';
import { listBotKstarEnvelopes } from '../../kstar/envelope-store';
import type { BotTaskKstarEnvelopeRecord } from '../../kstar/envelope-types';
import { ensureKstarLegacyCutoverMigrated } from '../../kstar/kstar-legacy-cutover-migrate';
import { listAssetUsageReceipts } from '../asset-usage-receipt';
import { readTwoHomesInspectionReport } from '../two-homes-inspection';
import { listOntologyUsageReceipts } from '../ontology-shared/usage-receipt';
import { assessOntologyMdVolume } from '../ontology-md/model';
import { safeMdReadRefId } from '../ontology-md/ref-id';
import { listOntologiesMd, readOntologyMd } from '../ontology-md/store';
import { isP3FeatureEnabled, type P3FeatureFlags } from '../p3-feature-flags';
import { learningExcludedMessageIds } from '../task-learning-boundary';
import { isCognitionSourceEnabled } from '../source-control';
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
  upstreamUpdate?: {
    contentId: string;
    fromVersion: string;
    toVersion: string;
    upstreamBodyText: string;
    upstreamScriptsChanged?: boolean;
    upstreamChangedScriptFiles?: string[];
  };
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
  conversations: Array<{
    id: string;
    title: string;
    spaceId?: string;
    updatedAt: string;
    messages: string[];
    sourceMessages: CognitionScanMessageWitness[];
  }>;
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

function hashSkillScriptsDir(skillDir: string): Map<string, string> {
  const files = new Map<string, string>();
  const scriptsRoot = path.join(skillDir, 'scripts');
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(scriptsRoot);
  } catch {
    return files;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return files;

  const walk = (dir: string, relPrefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '__pycache__' || entry.name === '.DS_Store') continue;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : `scripts/${entry.name}`;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        try {
          const buf = fs.readFileSync(full);
          files.set(rel, createHash('sha256').update(buf).digest('hex'));
        } catch {
          files.set(rel, 'unreadable');
        }
      }
    }
  };
  walk(scriptsRoot, '');
  return files;
}

function diffSkillScriptsDirs(localSkillDir: string, upstreamSkillDir: string): string[] {
  const localFiles = hashSkillScriptsDir(localSkillDir);
  const upstreamFiles = hashSkillScriptsDir(upstreamSkillDir);
  const allPaths = new Set([...localFiles.keys(), ...upstreamFiles.keys()]);
  const changed: string[] = [];
  for (const rel of [...allPaths].sort()) {
    if (localFiles.get(rel) !== upstreamFiles.get(rel)) {
      changed.push(rel);
    }
  }
  return changed;
}

/** Compare files under `scripts/` between a forked custom skill and its pending upstream version. */
export function detectUpstreamSkillScriptChanges(userId: string, skillId: string): string[] {
  const info = readCognitionSkillForkInfo(userId, skillId);
  if (!info?.upstreamPending) return [];
  return diffSkillScriptsDirs(path.join(userSkillsDir(userId), skillId), info.treeDir);
}

function readUpstreamUpdate(userId: string, skillId: string): CognitionAssetSnapshotEntry['upstreamUpdate'] {
  const info = readCognitionSkillForkInfo(userId, skillId);
  if (!info?.upstreamPending) return undefined;
  let upstreamBodyText = '';
  try {
    upstreamBodyText = fs.readFileSync(path.join(info.treeDir, 'SKILL.md'), 'utf8').slice(0, 8_000);
  } catch { return undefined; }
  if (!upstreamBodyText) return undefined;
  const changedScriptFiles = diffSkillScriptsDirs(path.join(userSkillsDir(userId), skillId), info.treeDir);
  return {
    contentId: info.forkedFrom.contentId,
    fromVersion: info.upstreamPending.fromVersion,
    toVersion: info.upstreamPending.toVersion,
    upstreamBodyText,
    ...(changedScriptFiles.length > 0 ? {
      upstreamScriptsChanged: true,
      upstreamChangedScriptFiles: changedScriptFiles,
    } : {}),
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

function resolveBotEnvelopeReviewEvidence(env: BotTaskKstarEnvelopeRecord): CognitionReviewEvidence | null {
  if (!safeId(env.id) || env.phase !== 'closed' || env.learningPolicy === 'denied') return null;
  let outcome = '';
  if (env.userConfirmation?.status === 'met') outcome = 'as_expected';
  else if (env.userConfirmation?.status === 'missed') outcome = 'worse_than_expected';
  else if (env.review?.status === 'completed' && env.review.outcome) outcome = env.review.outcome;
  else if (env.terminalVerdict?.verdict === 'met') outcome = 'as_expected';
  else if (env.terminalVerdict?.verdict === 'not_met' || env.terminalVerdict?.verdict === 'partial') {
    outcome = 'worse_than_expected';
  }
  if (!outcome) return null;

  const lesson = typeof env.review?.lesson === 'string' ? env.review.lesson.slice(0, 2_000) : '';
  const verdictReasons = Array.isArray(env.terminalVerdict?.reasons) && env.terminalVerdict.reasons.length
    ? env.terminalVerdict.reasons.join('; ')
    : '';
  let reason = (
    (typeof env.review?.reason === 'string' && env.review.reason)
    || (typeof env.userConfirmation?.note === 'string' && env.userConfirmation.note)
    || verdictReasons
  ).slice(0, 2_000);
  if (!lesson && !reason) {
    if (env.userConfirmation?.status === 'met') reason = 'user_confirmed_met';
    else if (env.userConfirmation?.status === 'missed') reason = 'user_confirmed_missed';
    else return null;
  }

  return {
    id: env.id,
    outcome,
    attribution: typeof env.review?.attribution === 'string' ? env.review.attribution : '',
    confidence: typeof env.review?.confidence === 'number'
      ? env.review.confidence
      : (env.userConfirmation?.status === 'met' || env.userConfirmation?.status === 'missed' ? 1 : 0),
    lesson,
    reason,
  };
}

function envelopeOntologyRefSet(env: BotTaskKstarEnvelopeRecord): Set<string> {
  const refs = new Set<string>();
  for (const raw of [...(env.knowledge?.l1RuleIds || []), ...(env.knowledge?.l2ReadRefs || [])]) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    refs.add(trimmed);
    const tail = trimmed.split('/').pop();
    if (tail) refs.add(tail);
  }
  return refs;
}

function envelopeMatchesSkillId(env: BotTaskKstarEnvelopeRecord, skillId: string): boolean {
  return (env.knowledge?.invokedSkills || []).some((inv) => {
    const invoked = typeof inv?.skillId === 'string' ? inv.skillId.trim() : '';
    if (!invoked) return false;
    return invoked === skillId || invoked === `skill-${skillId}` || `skill-${invoked}` === skillId;
  });
}

/** Read every in-use knowledge body: active ontology knowledge records and
 * cognition-owned skills. The snapshot is the only asset input of one scan. */
export async function readCognitionAssetSnapshot(
  userId: string,
  options: ReadCognitionAssetSnapshotOptions = {},
): Promise<CognitionAssetSnapshot> {
  if (!safeId(userId)) throw new Error('invalid cognition scan user');
  await ensureKstarLegacyCutoverMigrated(userId).catch(() => undefined);
  const { entries: ontologyEntries, ontologyDocs } = readOntologyMdEntries(userId);
  const skillEntries = readSkillEntries(userId);
  const entries = [...ontologyEntries, ...skillEntries];
  const [ontologyReceipts, assetReceipts, botEnvelopes] = await Promise.all([
    listOntologyUsageReceipts(userId).catch(() => []),
    listAssetUsageReceipts(userId).catch(() => []),
    listBotKstarEnvelopes(userId, { phase: 'closed', limit: 500 }).catch(() => [] as BotTaskKstarEnvelopeRecord[]),
  ]);
  const report = readTwoHomesInspectionReport(userId);
  const reviewEvidence: Record<string, CognitionReviewEvidence> = {};

  const activeBotEnvelopes: Array<{ env: BotTaskKstarEnvelopeRecord; ontRefs: Set<string> }> = [];
  for (const env of botEnvelopes) {
    const ev = resolveBotEnvelopeReviewEvidence(env);
    if (!ev) continue;
    if (!reviewEvidence[ev.id]) reviewEvidence[ev.id] = ev;
    activeBotEnvelopes.push({ env, ontRefs: envelopeOntologyRefSet(env) });
  }

  const envelopeById = new Map<string, BotTaskKstarEnvelopeRecord>(
    activeBotEnvelopes.map(({ env }) => [env.id, env]),
  );

  for (const entry of entries) {
    if (entry.ref.kind === 'ontology') {
      entry.usageReceiptIds.push(...ontologyReceipts
        .filter((receipt) => receipt.recordId === entry.ref.id)
        .map((receipt) => receipt.id));
      for (const { env, ontRefs } of activeBotEnvelopes) {
        if (ontRefs.has(entry.ref.id) || (entry.anchorId && ontRefs.has(entry.anchorId))) {
          if (!entry.reviewIds.includes(env.id)) entry.reviewIds.push(env.id);
        }
      }
    } else {
      entry.usageReceiptIds.push(...assetReceipts
        .filter((receipt) => receipt.assetId === entry.ref.id)
        .map((receipt) => receipt.id));
      for (const { env } of activeBotEnvelopes) {
        if (envelopeMatchesSkillId(env, entry.ref.id) && !entry.reviewIds.includes(env.id)) {
          entry.reviewIds.push(env.id);
        }
      }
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
        const matchedEnv = envelopeById.get(reviewId);
        if (matchedEnv) {
          const envMs = Date.parse(matchedEnv.closedAt || matchedEnv.updatedAt || '');
          if (Number.isFinite(envMs) && envMs > latestCitationMs) latestCitationMs = envMs;
        }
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
  const parseTs = (value: unknown): number => {
    const ms = Date.parse(String(value || ''));
    return Number.isFinite(ms) ? ms : 0;
  };
  const sinceFloorSec = sinceMs > 0 ? Math.floor(sinceMs / 1000) * 1000 : 0;
  const isAfterSince = (rawTs: string): boolean => {
    if (!sinceMs) return true;
    const parsed = Date.parse(rawTs);
    if (!Number.isFinite(parsed)) return false;
    if (parsed > sinceMs) return true;
    // `nowIso()` formats timestamps at 1-second granularity (no fractional seconds).
    // When `sinceMs` falls mid-second, floor to 1-second granularity so same-second
    // `nowIso()`-formatted timestamps are never silently dropped.
    const hasFractionalSeconds = /\.\d+/.test(rawTs);
    return !hasFractionalSeconds && sinceMs > sinceFloorSec && parsed >= sinceFloorSec;
  };
  // 增量扫描（存在 lastConversationAt 水位线）按时间升序取批，配合水位线分批前推避免饿死旧对话；
  // 首次全量回填按最新倒序取最近 limit 条，作为有界冷启动窗口。
  const ordered = [...rows].sort((a, b) => {
    const diff = sinceMs > 0
      ? parseTs(a.updated_at) - parseTs(b.updated_at)
      : parseTs(b.updated_at) - parseTs(a.updated_at);
    return diff || String(a.conversation_id || '').localeCompare(String(b.conversation_id || ''));
  });
  for (const conversation of ordered) {
    const updatedAt = String(conversation.updated_at || '');
    if (!isAfterSince(updatedAt)) continue;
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
        return safeId(row.id) && messageText(row).trim().length > 0 && isAfterSince(ts);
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
    const spaceId = typeof conversation.space_id === 'string' && safeId(conversation.space_id)
      ? conversation.space_id
      : undefined;
    conversations.push({
      id: cid,
      title: normalized(conversation.title) || cid,
      ...(spaceId ? { spaceId } : {}),
      updatedAt,
      messages,
      sourceMessages,
    });
  }
  return { conversations, skipped, errors };
}
