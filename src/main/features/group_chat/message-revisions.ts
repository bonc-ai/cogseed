import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { conversationLayout, conversationMessageFile, conversationMessageReadFile } from '../../util/project-layout';
import { readJsonl, rewriteJsonlRecords, safeId } from '../../storage';
import { logErrorRef } from '../../util/log-redact';
import { USER_ID, readMembers, actorSessionId } from './state';
import type { GroupMessage } from './visibility';
import { createLogger } from '../../logger';

const log = createLogger('group_chat.message-revisions');

/** 主 jsonl 文件路径（confirm-cards.ts 等子模块共用）。 */
export function mainJsonlFile(uid: string, cid: string): string {
  return conversationMessageFile(uid, cid);
}

interface TombstoneRevision {
  file: string;
  deletedAt: string;
  originals: Map<string, GroupMessage>;
}

type TombstoneResult =
  | { ok: true; changed: number; revisions: TombstoneRevision[] }
  | { ok: false; error: string };

function _deletedMessageRevision(message: GroupMessage, deletedAt: string): GroupMessage {
  return {
    id: message.id,
    ts: message.ts,
    from: message.from,
    to: Array.isArray(message.to) ? message.to : [],
    text: '',
    ...(safeId(message.action_request_id) ? { action_request_id: message.action_request_id } : {}),
    ...(safeId(message.turn_id) ? { turn_id: message.turn_id } : {}),
    ...(message.turn_end === true ? { turn_end: true as const } : {}),
    deleted_at: deletedAt,
    deleted_by_user: true,
    _v: Math.max(0, Number(message._v) || 0) + 1,
  };
}

/** Tombstone all selected records in one file rewrite. A conversation message
 * id is stable across the main log and actor slices, so the same id set can be
 * applied to every representation without reinterpreting message content. */
async function _tombstoneMessagesInFile(
  file: string,
  ids: ReadonlySet<string>,
  deletedAt: string,
): Promise<TombstoneResult> {
  if (!fs.existsSync(file)) return { ok: true, changed: 0, revisions: [] };
  let changed = 0;
  const originals = new Map<string, GroupMessage>();
  const rewritten = await rewriteJsonlRecords<GroupMessage>(file, (records) => records.map((record) => {
    if (!record || !ids.has(record.id) || record.deleted_at) return record;
    originals.set(record.id, record);
    changed += 1;
    return _deletedMessageRevision(record, deletedAt);
  }));
  if (rewritten.ok === false) return { ok: false, error: rewritten.error };
  return {
    ok: true,
    changed,
    revisions: changed > 0 ? [{ file, deletedAt, originals }] : [],
  };
}

async function _restoreTombstoneRevision(revision: TombstoneRevision): Promise<void> {
  if (!revision.originals.size || !fs.existsSync(revision.file)) return;
  const restored = await rewriteJsonlRecords<GroupMessage>(revision.file, (records) => records.map((record) => {
    const original = revision.originals.get(record.id);
    if (!original || record.deleted_at !== revision.deletedAt || record.deleted_by_user !== true) return record;
    return original;
  }));
  if (restored.ok === false) throw new Error(restored.error);
}

export async function _rollbackTombstones(revisions: readonly TombstoneRevision[]): Promise<void> {
  for (const revision of [...revisions].reverse()) await _restoreTombstoneRevision(revision);
}

/** Promote a legacy top-level message log into the canonical project/cloud
 * location before a mutating operation. Readers intentionally support both
 * paths, but writers must never create a new canonical file that contains only
 * the replacement and silently hides the legacy transcript. */
export async function _ensureWritableConversationMessageFile(userId: string, cid: string): Promise<string> {
  const source = conversationMessageReadFile(userId, cid);
  const target = mainJsonlFile(userId, cid);
  if (source === target || !fs.existsSync(source)) return target;
  await fsp.mkdir(path.dirname(target), { recursive: true });
  try {
    await fsp.copyFile(source, target, fs.constants.COPYFILE_EXCL);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  return target;
}

/** Apply a message tombstone set to the authoritative log and every actor
 * slice. The caller validates the target against the main log before calling
 * this function, so a missing slice is simply a legacy/unused projection. */
export async function _tombstoneMessagesEverywhere(
  userId: string,
  cid: string,
  ids: ReadonlySet<string>,
  deletedAt: string,
  mainFile = mainJsonlFile(userId, cid),
): Promise<TombstoneResult> {
  const main = await _tombstoneMessagesInFile(mainFile, ids, deletedAt);
  if (main.ok === false) return main;
  let changed = main.changed;
  const revisions = [...main.revisions];
  const layout = conversationLayout(userId, cid);
  try {
    const entries = await fsp.readdir(layout.visibilityDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const slice = await _tombstoneMessagesInFile(path.join(layout.visibilityDir, entry.name), ids, deletedAt);
      if (slice.ok === false) {
        try { await _rollbackTombstones(revisions); }
        catch (rollbackError) {
          return { ok: false, error: `visibility rewrite failed and rollback failed: ${(rollbackError as Error).message}` };
        }
        return slice;
      }
      changed += slice.changed;
      revisions.push(...slice.revisions);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      try { await _rollbackTombstones(revisions); }
      catch (rollbackError) {
        return { ok: false, error: `visibility rewrite failed and rollback failed: ${(rollbackError as Error).message}` };
      }
      return { ok: false, error: `visibility rewrite failed: ${(err as Error).message}` };
    }
  }
  return { ok: true, changed, revisions };
}

/** Clear every model session that could contain invalidated conversation
 * history. Session-file deletion is intentionally delegated to the existing
 * facade, which also evicts the in-memory cache and its tool-result spill. */
export async function _resetConversationModelSessions(userId: string, cid: string): Promise<void> {
  const members = await readMembers(userId, cid);
  const sessions = await import('../../model/core-agent/session-store');
  for (const actor of members.actors) {
    if (actor.kind !== 'commander' && actor.kind !== 'agent') continue;
    const sid = actorSessionId(cid, actor);
    sessions.evictSession(sid);
    sessions.deleteSessionFileForUser(userId, sid);
  }
  const cliSessions = await import('../local_agents/sessions');
  await cliSessions.clearForConversation(userId, cid);
}

export async function _retitleAfterFirstUserMessageEdit(
  userId: string,
  cid: string,
  rows: readonly GroupMessage[],
  targetIndex: number,
  text: string,
): Promise<void> {
  const hasEarlierUserMessage = rows.slice(0, targetIndex).some((row) => (
    !row.deleted_at && !row.dispatch && row.from === USER_ID && String(row.text || '').trim()
  ));
  if (hasEarlierUserMessage) return;
  try {
    const chats = await import('../chats');
    const conv = await chats.getConversation(userId, cid);
    if (conv && !conv.title_manually_set) {
      await chats.updateConversation(userId, cid, { title: chats.autoTitle(text) }, conv.project_id || null);
    }
  } catch (err) {
    log.warn('message edit auto-title failed', { cid, error: logErrorRef(err) });
  }
}

// ── Read messages (UI initial load) ──────────────────────────────────────

export async function readMessages(userId: string, cid: string, limit = 500): Promise<GroupMessage[]> {
  if (!safeId(cid)) return [];
  return (await readJsonl<GroupMessage>(conversationMessageReadFile(userId, cid), limit))
    .filter((msg) => !msg.deleted_at);
}
