import * as fs from 'node:fs';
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
import { listOntologyUsageReceipts } from '../ontology/usage-receipt';
import { readOntologyDocument } from '../ontology/service';
import type { CognitionAssetRef } from './types';

export interface CognitionAssetSnapshotEntry {
  ref: CognitionAssetRef;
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
}

export interface CognitionConversationSnapshot {
  conversations: Array<{ id: string; title: string; updatedAt: string; messages: string[] }>;
  skipped: number;
  errors: string[];
}

const MAX_SKILLS = 100;

function normalized(value: unknown): string {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function ontologyTitle(record: Record<string, unknown>): string {
  if (typeof record.name === 'string' && record.name.trim()) return record.name.trim();
  if (typeof record.definitionId === 'string') return `${String(record.subjectId || '')} · ${record.definitionId}`;
  return String(record.id || '');
}

function ontologyMatchText(record: Record<string, unknown>): string {
  return [record.name, record.requirement, record.description, record.statement, record.scopeNote]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join(' ');
}

function readOntologyEntries(userId: string): CognitionAssetSnapshotEntry[] {
  const entries: CognitionAssetSnapshotEntry[] = [];
  for (const record of Object.values(readOntologyDocument(userId).records)) {
    // Modules and skill pointers are structure, not knowledge bodies. The skill
    // home is enumerated separately below.
    if (String(record.kind) === 'module' || String(record.kind) === 'reference') continue;
    const row = record as unknown as Record<string, unknown>;
    if (row.status !== 'active') continue;
    const id = String(row.id || '');
    if (!safeId(id)) continue;
    const ref: CognitionAssetRef = {
      kind: 'ontology',
      id,
      title: ontologyTitle(row),
      ...(typeof row.moduleId === 'string' ? { moduleId: row.moduleId } : {}),
      ...(typeof row.typeId === 'string' ? { typeId: row.typeId } : {}),
      ...(typeof row.version === 'number' ? { version: row.version } : {}),
    };
    const requirement = normalized(row.requirement).toLowerCase();
    const entityName = normalized(row.name).toLowerCase();
    const duplicate = row.kind === 'rule' && typeof row.moduleId === 'string' && requirement
      ? { duplicateKey: `${row.moduleId}\u0000rule\u0000${requirement}`, duplicateMode: 'archive_delete' as const }
      : row.kind === 'entity' && row.identityStatus === 'confirmed'
        && typeof row.moduleId === 'string' && typeof row.typeId === 'string' && entityName
        ? { duplicateKey: `${row.moduleId}\u0000entity\u0000${row.typeId}\u0000${entityName}\u0000${String(row.access || '')}`, duplicateMode: 'merge' as const }
        : {};
    entries.push({
      ref,
      matchText: `${ref.title} ${ontologyMatchText(row)}`,
      usageReceiptIds: [],
      reviewIds: [],
      structuralIssueKeys: [],
      ontologyKind: String(row.kind),
      ...duplicate,
    });
  }
  return entries;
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

/** Read every in-use knowledge body: active ontology knowledge records and
 * cognition-owned skills. The snapshot is the only asset input of one scan. */
export async function readCognitionAssetSnapshot(userId: string): Promise<CognitionAssetSnapshot> {
  if (!safeId(userId)) throw new Error('invalid cognition scan user');
  const ontologyEntries = readOntologyEntries(userId);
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
  return {
    entries,
    ontologyRecords: ontologyEntries.length,
    skills: skillEntries.length,
    reviews: reviewEvidence,
  };
}

function messageText(row: Record<string, unknown>): string {
  const text = typeof row.text === 'string' ? row.text : '';
  if (text.trim()) return text;
  return typeof row.model_text === 'string' ? row.model_text : '';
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
  const ordered = [...rows].sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  for (const conversation of ordered) {
    const updatedAt = String(conversation.updated_at || '');
    if (sinceMs && (!Number.isFinite(Date.parse(updatedAt)) || Date.parse(updatedAt) <= sinceMs)) continue;
    if (conversations.length >= limit) { skipped += 1; continue; }
    const cid = String(conversation.conversation_id || '');
    if (!safeId(cid)) continue;
    let messages: string[] = [];
    try {
      const layout = conversationLayout(userId, cid, conversation.project_id || null);
      const raw = await readJsonl<Record<string, unknown>>(layout.messageFile, 500);
      messages = raw
        .filter((row) => {
          const ts = typeof row.ts === 'string' ? row.ts : '';
          return !sinceMs || (Number.isFinite(Date.parse(ts)) && Date.parse(ts) > sinceMs);
        })
        .map(messageText)
        .filter((text) => text.trim().length > 0);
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
    });
  }
  return { conversations, skipped, errors };
}
