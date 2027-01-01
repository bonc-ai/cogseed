/**
 * Native BOT `@`-mentioned pinned context store (`<uid>/cloud/cognition/pinned-context/`).
 *
 * Replaces `recall/context-projection.ts` for user-pinned composer references:
 * - Crash-safe lazy staging: `prepareComposerPins` writes `status: 'staged'` under
 *   the `appendMain` admission hook, and `reconcileStagedPin` promotes `staged -> confirmed`
 *   only when `messages.jsonl` contains the exact committed user message.
 * - Supports BOTH homes natively (`ONTOLOGY.md` records AND `SKILL.md` skills).
 * - One-shot idempotent migration from legacy `<uid>/cloud/recall/records/projections/`
 *   preserving exact `proj-*` IDs so historical message receipts remain resolvable.
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import { MAX_COMPOSER_REFERENCES } from '../../../shared/personal-bot-thread-contract';
import { createLogger } from '../../logger';
import { userCloudRoot, userCognitionDir } from '../../paths';
import { nowIso, readJsonl, safeId, writeJson } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { conversationMessageReadFile } from '../../util/project-layout';
import type { GroupMessage } from '../group_chat/visibility';
import { cognitionAssetActiveVersion } from './cognition-asset-read';
import { readKnowledgeRecord } from './knowledge-service';
import { parseMdRecordRef } from './ontology-md/ref-id';
import { resolveVisibleMdRule } from './ontology-md/record-ref';
import { evaluateAssetRuntimeEligibility, type AssetRuntimeContext } from './runtime-eligibility';
import { citationHomeForAsset } from './citation-homes';
import {
  formatKnowledgePointerLines,
  renderPromptBlock,
  safePromptText,
  MAX_PROMPT_BLOCK_LENGTH,
} from './harness/context-block';

const log = createLogger('cognition.pinned-context');

const MAX_PINNED_LIST = 20;
const MAX_PINNED_SCAN_RECORDS = 8;
const MAX_OMISSIONS = 40;
const migratedUsers = new Set<string>();

export type PinnedContextStatus = 'staged' | 'confirmed' | 'revoked';

export interface PinnedContextItem {
  assetId: string;
  home: 'ontology' | 'skill';
  title: string;
  version: string;
}

export interface PinnedContextOmission {
  assetId: string;
  reason: string;
  taskRunId: string;
  createdAt: string;
}

export interface PinnedContextRecord {
  schemaVersion: 1;
  ownerId: string;
  id: string;
  conversationId: string;
  taskRunId: string;
  messageId?: string;
  requestId?: string;
  agentId?: string;
  workspaceId?: string;
  projectId?: string;
  conversationKind?: string;
  source: 'user_pinned';
  items: PinnedContextItem[];
  omissions?: PinnedContextOmission[];
  status: PinnedContextStatus;
  createdAt: string;
  confirmedAt?: string;
  revokedAt?: string;
}

export interface PinnedAssetListItem {
  projectionId: string;
  assetId: string;
  title: string;
  version: string;
}

export interface PinnedContextCitation {
  assetId: string;
  recordId?: string;
  title: string;
  type: 'cognition' | 'personal' | 'rule' | 'template' | 'skill_method' | 'fact';
  version: string;
  scope: string;
  projectionId: string;
  matchMethod: 'manual';
  home: 'ontology' | 'skill';
  homeLabel?: string;
  homeKind?: 'assertion' | 'rule' | 'bundle';
  homeId?: string;
  homeTitle?: string;
}

export interface ResolvedPinnedContext {
  promptBlock: string;
  pointerLines: string;
  citations: PinnedContextCitation[];
}

export function pinnedContextDir(userId: string): string {
  if (!safeId(userId)) throw new Error('invalid user id');
  return path.join(userCognitionDir(userId), 'pinned-context');
}

export function pinnedContextFile(userId: string, pinId: string): string {
  if (!safeId(pinId)) throw new Error('invalid pin id');
  return path.join(pinnedContextDir(userId), `${pinId}.json`);
}

function migrationMarkerFile(userId: string): string {
  return path.join(pinnedContextDir(userId), '.migrated-v1.json');
}

export function resetPinnedContextMigrationCache(userId?: string): void {
  if (userId) migratedUsers.delete(userId);
  else migratedUsers.clear();
}

async function readPinFile(filePath: string): Promise<PinnedContextRecord | null> {
  try {
    const raw = JSON.parse(await fsp.readFile(filePath, 'utf8')) as Partial<PinnedContextRecord>;
    if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1 || !safeId(raw.id) || !Array.isArray(raw.items)) {
      return null;
    }
    return raw as PinnedContextRecord;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return null;
  }
}

/**
 * One-shot idempotent migration from legacy `<uid>/cloud/recall/records/projections/`
 * (`authorization === 'user_confirmed' && purpose === 'user_pinned'`) into
 * `<uid>/cloud/cognition/pinned-context/`, preserving exact `proj-*` IDs.
 */
export async function ensurePinnedContextMigrated(userId: string): Promise<{ migrated: number }> {
  if (!safeId(userId) || migratedUsers.has(userId)) return { migrated: 0 };
  const marker = migrationMarkerFile(userId);
  if (fs.existsSync(marker)) {
    migratedUsers.add(userId);
    return { migrated: 0 };
  }
  return fileEditLock(`${marker}.lock`).runExclusive(async () => {
    if (migratedUsers.has(userId) || fs.existsSync(marker)) {
      migratedUsers.add(userId);
      return { migrated: 0 };
    }
    let migrated = 0;
    const legacyDir = path.join(userCloudRoot(userId), 'recall', 'records', 'projections');
    try {
      const names = await fsp.readdir(legacyDir);
      for (const name of names.sort()) {
        if (!name.endsWith('.json')) continue;
        const id = name.slice(0, -5);
        if (!safeId(id)) continue;
        try {
          const raw = JSON.parse(await fsp.readFile(path.join(legacyDir, name), 'utf8')) as Record<string, unknown>;
          if (
            raw.ownerId !== userId
            || raw.authorization !== 'user_confirmed'
            || raw.purpose !== 'user_pinned'
            || !['confirmed', 'revoked', 'staged'].includes(String(raw.status))
            || typeof raw.conversationId !== 'string' || !safeId(raw.conversationId)
            || !Array.isArray(raw.assetIds)
          ) continue;
          const dest = pinnedContextFile(userId, id);
          if (fs.existsSync(dest)) continue;
          const versions = (raw.assetVersions && typeof raw.assetVersions === 'object' ? raw.assetVersions : {}) as Record<string, string>;
          const items: PinnedContextItem[] = (raw.assetIds as unknown[])
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((assetId) => ({
              assetId,
              home: assetId.startsWith('skill-') || assetId.startsWith('skill:') ? 'skill' : 'ontology',
              title: '',
              version: String(versions[assetId] || '1'),
            }));
          if (!items.length) continue;
          const record: PinnedContextRecord = {
            schemaVersion: 1,
            ownerId: userId,
            id,
            conversationId: raw.conversationId,
            taskRunId: typeof raw.taskRunId === 'string' ? raw.taskRunId : id,
            ...(typeof raw.messageId === 'string' ? { messageId: raw.messageId } : {}),
            ...(typeof raw.requestId === 'string' ? { requestId: raw.requestId } : {}),
            ...(typeof raw.agentId === 'string' ? { agentId: raw.agentId } : {}),
            ...(typeof raw.workspaceId === 'string' ? { workspaceId: raw.workspaceId } : {}),
            ...(typeof raw.projectId === 'string' ? { projectId: raw.projectId } : {}),
            ...(typeof raw.conversationKind === 'string' ? { conversationKind: raw.conversationKind } : {}),
            source: 'user_pinned',
            items,
            status: raw.status as PinnedContextStatus,
            createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : nowIso(),
            ...(raw.status === 'confirmed' ? { confirmedAt: typeof raw.decidedAt === 'string' ? raw.decidedAt : (typeof raw.createdAt === 'string' ? raw.createdAt : nowIso()) } : {}),
            ...(raw.status === 'revoked' ? { revokedAt: typeof raw.decidedAt === 'string' ? raw.decidedAt : nowIso() } : {}),
          };
          await writeJson(dest, record);
          migrated += 1;
        } catch {
          // Skip malformed legacy projection file without blocking migration.
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn('pinned-context legacy scan degraded', { error: error instanceof Error ? error.message : String(error) });
      }
    }
    await writeJson(marker, { version: 1, migrated, migratedAt: nowIso() });
    migratedUsers.add(userId);
    return { migrated };
  });
}

async function resolveConversationScope(userId: string, cid: string): Promise<{
  workspaceId?: string;
  projectId?: string;
  conversationKind?: string;
}> {
  try {
    const { getConversation } = await import('../chats');
    const conv = await getConversation(userId, cid);
    if (!conv) return {};
    return {
      ...(conv.space_id ? { workspaceId: conv.space_id } : {}),
      ...(conv.project_id ? { projectId: conv.project_id } : {}),
      ...(conv.kind ? { conversationKind: conv.kind } : {}),
    };
  } catch {
    return {};
  }
}

async function resolveAndValidatePinItems(
  userId: string,
  assetIds: readonly string[],
  scope: { agentId?: string; workspaceId?: string; projectId?: string; conversationKind?: string },
): Promise<PinnedContextItem[]> {
  const seen = new Set<string>();
  const items: PinnedContextItem[] = [];
  for (const rawId of assetIds) {
    const trimmed = String(rawId || '').trim();
    if (!trimmed) throw new Error('invalid pinned asset id');
    let canonicalId = trimmed;
    const mdRef = parseMdRecordRef(trimmed);
    if (mdRef && mdRef.kind === 'rule') {
      const visible = await resolveVisibleMdRule(userId, trimmed, {
        ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}),
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
      });
      if (!visible) throw new Error('pinned ontology rule unavailable');
      canonicalId = visible;
    }
    if (seen.has(canonicalId)) throw new Error('ambiguous selection');
    seen.add(canonicalId);

    const record = await readKnowledgeRecord(userId, canonicalId);
    if (!record || record.status !== 'active') throw new Error('pinned asset unavailable');
    const gate = evaluateAssetRuntimeEligibility(record, {
      ...(scope.agentId ? { agentId: scope.agentId } : {}),
      ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}),
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      ...(scope.conversationKind ? { conversationKind: scope.conversationKind } : {}),
      purpose: 'user_pinned',
      operation: 'explicit_use',
    });
    if (!gate.eligible) throw new Error(`pinned asset ineligible: ${gate.reasons.join(',') || 'blocked'}`);

    const home: 'ontology' | 'skill' = record.home === 'skill' || Boolean(record.skillId) || canonicalId.startsWith('skill-')
      ? 'skill'
      : 'ontology';
    items.push({
      assetId: canonicalId,
      home,
      title: String(record.title || ''),
      version: cognitionAssetActiveVersion(record),
    });
  }
  return items;
}

/**
 * Stages a composer `@`-mention pin batch atomically with the user message submission.
 * Remains invisible until `messages.jsonl` commits the matching user message.
 */
export async function prepareComposerPins(userId: string, input: {
  cid: string;
  agentId: string;
  runId: string;
  messageId: string;
  requestId: string;
  assetIds: string[];
}): Promise<{
  receipt: { projectionId: string; authorization: 'user_confirmed' };
  stage(isCurrent: () => boolean): Promise<void>;
}> {
  const { cid, agentId, runId, messageId, requestId, assetIds } = input;
  if (!safeId(userId) || !safeId(cid) || !safeId(runId) || !safeId(messageId) || !safeId(requestId)) {
    throw new Error('invalid composer pin reference');
  }
  if (!assetIds.length || assetIds.length > MAX_COMPOSER_REFERENCES) {
    throw new Error('invalid selection count');
  }
  await ensurePinnedContextMigrated(userId);
  const convScope = await resolveConversationScope(userId, cid);
  const scope = { agentId, ...convScope };
  const items = await resolveAndValidatePinItems(userId, assetIds, scope);
  if (items.length !== assetIds.length) throw new Error('ambiguous selection');

  // Keep deterministic `proj-` ID compatible with existing message receipts & replay claims.
  const id = 'proj-' + createHash('sha256').update(JSON.stringify([userId, cid, requestId, messageId])).digest('hex');
  const staged: PinnedContextRecord = {
    schemaVersion: 1,
    ownerId: userId,
    id,
    conversationId: cid,
    taskRunId: runId,
    messageId,
    requestId,
    agentId,
    ...convScope,
    source: 'user_pinned',
    items,
    status: 'staged',
    createdAt: nowIso(),
  };

  return {
    receipt: { projectionId: id, authorization: 'user_confirmed' },
    async stage(isCurrent: () => boolean) {
      const file = pinnedContextFile(userId, id);
      await fileEditLock(file).runExclusive(async () => {
        const current = await readPinFile(file);
        if (current) {
          const sameItems = JSON.stringify(current.items.map((i) => [i.assetId, i.version]))
            === JSON.stringify(staged.items.map((i) => [i.assetId, i.version]));
          if (
            current.status !== 'staged'
            || current.messageId !== messageId
            || current.requestId !== requestId
            || current.conversationId !== cid
            || current.taskRunId !== runId
            || !sameItems
          ) {
            throw new Error('composer projection conflict');
          }
        }
        // Re-validate versions inside lock right before committing staged file.
        const fresh = await resolveAndValidatePinItems(userId, assetIds, scope);
        if (JSON.stringify(fresh.map((i) => [i.assetId, i.version])) !== JSON.stringify(items.map((i) => [i.assetId, i.version]))) {
          throw new Error('pinned asset version changed');
        }
        await writeJson(file, staged, isCurrent);
      });
    },
  };
}

/**
 * Promotes a `staged` pin to `confirmed` ONLY when `messages.jsonl` contains the
 * exact committed user message carrying this pin receipt. Uncommitted staged files
 * stay invisible.
 */
async function reconcileStagedPin(userId: string, record: PinnedContextRecord): Promise<PinnedContextRecord | null> {
  if (record.status !== 'staged') return record;
  const { conversationId: cid, messageId, requestId } = record;
  if (!safeId(cid) || !messageId || !safeId(messageId) || !requestId || !safeId(requestId)) return null;
  let messages: GroupMessage[];
  try {
    messages = await readJsonl<GroupMessage>(conversationMessageReadFile(userId, cid), 0);
  } catch {
    return null;
  }
  const committed = messages.some((row) =>
    row.id === messageId
    && !row.deleted_at
    && row.from === 'user'
    && row.action_request_id === requestId
    && row.run_id === record.taskRunId
    && row.projection_receipt?.projectionId === record.id
    && row.projection_receipt.authorization === 'user_confirmed',
  );
  if (!committed) return null;

  const file = pinnedContextFile(userId, record.id);
  return fileEditLock(file).runExclusive(async () => {
    const current = await readPinFile(file);
    if (!current) return null;
    if (current.status !== 'staged') return current;
    const next: PinnedContextRecord = {
      ...current,
      status: 'confirmed',
      confirmedAt: nowIso(),
    };
    await writeJson(file, next);
    return next;
  });
}

function parseTimestampMs(iso: string | undefined): number {
  const ms = Date.parse(iso || '');
  return Number.isFinite(ms) ? ms : 0;
}

async function readAllPins(userId: string): Promise<PinnedContextRecord[]> {
  await ensurePinnedContextMigrated(userId);
  const dir = pinnedContextDir(userId);
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const records: PinnedContextRecord[] = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const rec = await readPinFile(path.join(dir, name));
    if (!rec || rec.ownerId !== userId) continue;
    const reconciled = await reconcileStagedPin(userId, rec);
    if (reconciled) records.push(reconciled);
  }
  records.sort((a, b) => parseTimestampMs(b.createdAt) - parseTimestampMs(a.createdAt));
  return records;
}

export async function readPinnedContext(userId: string, pinId: string): Promise<PinnedContextRecord | null> {
  if (!safeId(userId) || !safeId(pinId)) return null;
  await ensurePinnedContextMigrated(userId);
  const raw = await readPinFile(pinnedContextFile(userId, pinId));
  if (!raw || raw.ownerId !== userId) return null;
  return reconcileStagedPin(userId, raw);
}

/**
 * Lists confirmed user-pinned assets for a conversation (`BotConversationDetails`).
 * Returns live title (or empty string `''` if deleted — never exposes internal ID).
 */
export async function listConversationPinnedAssets(
  userId: string,
  conversationId: string,
): Promise<PinnedAssetListItem[]> {
  if (!safeId(userId) || !safeId(conversationId)) throw new Error('invalid user pinned asset query');
  const pins = (await readAllPins(userId))
    .filter((row) => row.conversationId === conversationId && row.status === 'confirmed' && row.source === 'user_pinned')
    .slice(0, MAX_PINNED_LIST);
  const out: PinnedAssetListItem[] = [];
  for (const pin of pins) {
    for (const item of pin.items) {
      let title = '';
      try {
        const live = await readKnowledgeRecord(userId, item.assetId);
        title = String(live?.title || '');
      } catch {
        title = '';
      }
      out.push({
        projectionId: pin.id,
        assetId: item.assetId,
        title,
        version: item.version,
      });
    }
  }
  return out;
}

/**
 * Revokes an entire confirmed user-pinned batch idempotently.
 */
export async function revokePinnedContext(userId: string, pinId: string): Promise<PinnedContextRecord> {
  if (!safeId(userId) || !safeId(pinId)) throw new Error('invalid pin revoke input');
  await ensurePinnedContextMigrated(userId);
  const file = pinnedContextFile(userId, pinId);
  const pre = await readPinFile(file);
  if (pre && pre.ownerId === userId && pre.status === 'staged') {
    await reconcileStagedPin(userId, pre);
  }
  return fileEditLock(file).runExclusive(async () => {
    const current = await readPinFile(file);
    if (!current || current.ownerId !== userId) throw new Error('pinned context not found');
    if (current.source !== 'user_pinned') throw new Error('pinned context is not user-pinned');
    if (current.status === 'revoked') return current;
    if (current.status !== 'confirmed') throw new Error('pinned context is not revocable');
    const next: PinnedContextRecord = {
      ...current,
      status: 'revoked',
      revokedAt: nowIso(),
    };
    await writeJson(file, next);
    return next;
  });
}

async function notePinOmission(
  userId: string,
  pinId: string,
  omission: PinnedContextOmission,
): Promise<void> {
  const file = pinnedContextFile(userId, pinId);
  await fileEditLock(file).runExclusive(async () => {
    const current = await readPinFile(file);
    if (!current || current.ownerId !== userId) return;
    const prev = current.omissions || [];
    const nextOmissions = [omission, ...prev].slice(0, MAX_OMISSIONS);
    await writeJson(file, { ...current, omissions: nextOmissions });
  }).catch(() => undefined);
}

export async function listConversationPinOmissions(
  userId: string,
  conversationId: string,
  limit = 20,
): Promise<Array<{ assetId: string; title: string; reason: string; taskRunId: string; createdAt: string }>> {
  if (!safeId(userId) || !safeId(conversationId)) throw new Error('invalid omission query');
  const pins = (await readAllPins(userId))
    .filter((row) => row.conversationId === conversationId && row.source === 'user_pinned');
  const rows: PinnedContextOmission[] = [];
  for (const pin of pins) {
    for (const om of pin.omissions || []) rows.push(om);
  }
  rows.sort((a, b) => parseTimestampMs(b.createdAt) - parseTimestampMs(a.createdAt));
  const out: Array<{ assetId: string; title: string; reason: string; taskRunId: string; createdAt: string }> = [];
  for (const row of rows.slice(0, limit)) {
    let title = '';
    try {
      title = String((await readKnowledgeRecord(userId, row.assetId))?.title || '');
    } catch {
      title = '';
    }
    out.push({ ...row, title });
  }
  return out;
}

/**
 * Resolves confirmed user-pinned context referenced by recent conversation messages
 * for BOTH native BOT turns (`pointerLines` + `citations`) and isolated runtime
 * workers (`promptBlock` <= 14k chars). Resolves both `ONTOLOGY.md` and `SKILL.md`.
 */
export async function resolveConversationPinnedContext(
  userId: string,
  conversationId: string,
  runtimeContext: AssetRuntimeContext & { taskRunId?: string } = {},
  excludeAssetIds: ReadonlySet<string> = new Set(),
): Promise<ResolvedPinnedContext> {
  if (!safeId(userId) || !safeId(conversationId)) {
    return { promptBlock: '', pointerLines: '', citations: [] };
  }
  await ensurePinnedContextMigrated(userId);
  let messages: GroupMessage[] = [];
  try {
    messages = await readJsonl<GroupMessage>(conversationMessageReadFile(userId, conversationId), 500);
  } catch {
    return { promptBlock: '', pointerLines: '', citations: [] };
  }
  const pinIds: string[] = [];
  const seenIds = new Set<string>();
  for (let i = messages.length - 1; i >= 0 && pinIds.length < MAX_PINNED_SCAN_RECORDS; i--) {
    const m = messages[i];
    if (m.deleted_at) continue;
    const pid = m.projection_receipt?.projectionId || m.recall_projection_card?.projectionId;
    if (pid && safeId(pid) && !seenIds.has(pid)) {
      seenIds.add(pid);
      pinIds.push(pid);
    }
  }
  if (!pinIds.length) return { promptBlock: '', pointerLines: '', citations: [] };

  const taskRunId = runtimeContext.taskRunId || `conv-${conversationId}`;
  const citations: PinnedContextCitation[] = [];
  const records: Array<Record<string, unknown>> = [];
  const seenAssets = new Set<string>(excludeAssetIds);

  for (const pinId of pinIds) {
    const pin = await readPinnedContext(userId, pinId);
    if (!pin || pin.status !== 'confirmed' || pin.conversationId !== conversationId) continue;
    for (const item of pin.items) {
      if (seenAssets.has(item.assetId)) continue;
      let live: Awaited<ReturnType<typeof readKnowledgeRecord>> | null = null;
      try {
        live = await readKnowledgeRecord(userId, item.assetId);
      } catch {
        live = null;
      }
      if (!live || live.status !== 'active') {
        await notePinOmission(userId, pin.id, {
          assetId: item.assetId,
          reason: 'asset_paused',
          taskRunId,
          createdAt: nowIso(),
        });
        continue;
      }
      const liveVersion = cognitionAssetActiveVersion(live);
      if (item.version && liveVersion && item.version !== liveVersion && parseMdRecordRef(item.assetId)) {
        await notePinOmission(userId, pin.id, {
          assetId: item.assetId,
          reason: 'version_changed',
          taskRunId,
          createdAt: nowIso(),
        });
        continue;
      }
      const gate = evaluateAssetRuntimeEligibility(live, {
        ...runtimeContext,
        purpose: runtimeContext.purpose || 'user_pinned',
        operation: 'explicit_use',
      });
      if (!gate.eligible) {
        await notePinOmission(userId, pin.id, {
          assetId: item.assetId,
          reason: gate.reasons[0] || 'ineligible',
          taskRunId,
          createdAt: nowIso(),
        });
        continue;
      }
      seenAssets.add(item.assetId);
      const homeMeta = citationHomeForAsset(live);
      const home: 'ontology' | 'skill' = homeMeta?.home === 'skill' || item.home === 'skill' ? 'skill' : 'ontology';
      const liveRecordId = typeof (live as unknown as { ontologyRecordId?: unknown }).ontologyRecordId === 'string'
        ? (live as unknown as { ontologyRecordId: string }).ontologyRecordId
        : undefined;
      const recordId = home === 'ontology' ? (liveRecordId || item.assetId) : undefined;
      citations.push({
        assetId: item.assetId,
        ...(recordId ? { recordId } : {}),
        title: safePromptText(live.title || item.title, 160),
        type: live.type || (home === 'skill' ? 'skill_method' : 'rule'),
        version: liveVersion || item.version || '1',
        scope: safePromptText(live.scope || 'general', 200),
        projectionId: pin.id,
        matchMethod: 'manual',
        home,
        ...(homeMeta?.homeLabel ? { homeLabel: homeMeta.homeLabel } : {}),
        ...(homeMeta?.homeKind ? { homeKind: homeMeta.homeKind } : {}),
        ...(homeMeta?.homeId ? { homeId: homeMeta.homeId } : (home === 'skill' ? { homeId: live.skillId || item.assetId.replace(/^skill[-:]/, '') } : {})),
      });
      records.push({
        asset_id: item.assetId,
        ...(recordId ? { record_id: recordId } : {}),
        home,
        title: safePromptText(live.title || item.title, 160),
        type: live.type || (home === 'skill' ? 'skill_method' : 'rule'),
        version: liveVersion || item.version || '1',
        scope: safePromptText(live.scope || 'general', 500),
        statement: safePromptText(live.statement, Number.MAX_SAFE_INTEGER),
        ...(live.applicableWhen?.length ? { applicable_when: [...live.applicableWhen] } : {}),
        ...(live.forbiddenWhen?.length ? { forbidden_when: [...live.forbiddenWhen] } : {}),
      });
    }
  }

  const rendered = renderPromptBlock(records, undefined, MAX_PROMPT_BLOCK_LENGTH);
  const pointerLines = formatKnowledgePointerLines(citations, 12);
  return {
    promptBlock: rendered.block,
    pointerLines,
    citations,
  };
}

/**
 * Pin one or more explicitly chosen cognition assets to a conversation
 * (used by Commander's `attach_assets_to_task` tool).
 */
export async function pinAssetsForConversation(
  userId: string,
  input: {
    conversationId: string;
    taskRunId: string;
    items: PinnedContextItem[];
    agentId?: string;
    workspaceId?: string;
    projectId?: string;
    conversationKind?: string;
  },
): Promise<PinnedContextRecord> {
  if (!safeId(userId) || !safeId(input.conversationId) || !safeId(input.taskRunId)) {
    throw new Error('invalid pinned context input');
  }
  await ensurePinnedContextMigrated(userId);
  const dir = pinnedContextDir(userId);
  const existingPins: PinnedContextRecord[] = [];
  try {
    const names = await fsp.readdir(dir);
    for (const name of names) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const pin = await readPinFile(path.join(dir, name));
      if (pin && pin.conversationId === input.conversationId && pin.status === 'confirmed') {
        existingPins.push(pin);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const reusable = existingPins.find((p) => p.id.startsWith('pin-task-')) || null;
  const now = nowIso();
  const pinId = reusable?.id || `pin-task-${createHash('sha256').update(JSON.stringify([userId, input.conversationId, input.taskRunId])).digest('hex').slice(0, 16)}`;
  const file = pinnedContextFile(userId, pinId);
  return fileEditLock(file).runExclusive(async () => {
    const current = await readPinFile(file);
    const merged = new Map<string, PinnedContextItem>();
    for (const item of current?.items || []) merged.set(item.assetId, item);
    for (const item of input.items) merged.set(item.assetId, item);
    const record: PinnedContextRecord = {
      schemaVersion: 1,
      ownerId: userId,
      id: pinId,
      conversationId: input.conversationId,
      taskRunId: input.taskRunId,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.conversationKind ? { conversationKind: input.conversationKind } : {}),
      source: 'user_pinned',
      items: [...merged.values()],
      status: 'confirmed',
      createdAt: current?.createdAt || now,
      confirmedAt: now,
    };
    await writeJson(file, record);
    return record;
  });
}
