/**
 * P3394 outbound session store — keeps one stable session_id per
 * (scope, peer) so multi-turn collaboration with the same peer keeps the
 * SAME P3394 session (guide §5.2: session spans multiple turns/tasks).
 *
 * BOT callers use the authoritative account/assistant/workspace scope. Older
 * keys remain on disk for historical requests, including keys carrying a goal.
 * Sessions persist by atomic replacement and survive restarts.
 */
import { existsSync } from 'node:fs';
import { p3394StateFile } from './runtime-paths';
import { genId12, readJsonSync, writeJsonSync } from '../../storage';

const SCHEMA_VERSION = 1 as const;

interface P3394SessionFile {
  schema_version: number;
  /** 绑定键 → session_id。键形态：`scope\u0000peer`（默认）或
   *  `scope\u0000peer\u0000goal`（旧记录）。 */
  sessions: Record<string, string>;
  /** session_id → 最近使用时间。 */
  updated: Record<string, string>;
}

function sessionFile(): string {
  return p3394StateFile('p3394-sessions.json');
}

function load(): P3394SessionFile {
  const file = sessionFile();
  // An unreadable index must never become a fresh session and overwrite
  // every other assistant's binding on the next persist.
  let raw: Partial<P3394SessionFile>;
  try { raw = readJsonSync<Partial<P3394SessionFile>>(file, { strict: true }); }
  catch { throw new Error('p3394_session_index_unavailable'); }
  if (raw && raw.schema_version === SCHEMA_VERSION && raw.sessions && typeof raw.sessions === 'object'
    && !Array.isArray(raw.sessions)) {
    return {
      schema_version: SCHEMA_VERSION,
      sessions: raw.sessions as Record<string, string>,
      updated: raw.updated && typeof raw.updated === 'object' ? raw.updated as Record<string, string> : {},
    };
  }
  if (existsSync(file)) throw new Error('p3394_session_index_unavailable');
  return { schema_version: SCHEMA_VERSION, sessions: {}, updated: {} };
}

function persist(file: P3394SessionFile): void {
  writeJsonSync(sessionFile(), { ...file, saved_at: new Date().toISOString() });
}

function keyFor(scopeKey: string, peer: string): string {
  return (scopeKey || 'global') + '\u0000' + peer;
}

/** Reconcile a retained wire without allocating a new session, touching
 * timestamps or adopting a legacy goal binding. Missing evidence fails closed. */
export function assertSessionBinding(scopeKey: string, peer: string, sessionId: string): void {
  const { sessions } = load();
  const key = keyFor(scopeKey, peer);
  if (!Object.hasOwn(sessions, key) || typeof sessionId !== 'string' || !sessionId.trim() || sessions[key] !== sessionId) {
    throw new Error('p3394_session_binding_invalid');
  }
}

/**
 * Returns the stable session id for (scope, peer), allocating + persisting
 * one on first use. Safe for concurrent callers (single-threaded event loop;
 * read-modify-write within one tick is atomic enough for this use).
 */
export function sessionFor(scopeKey: string, peer: string): string {
  const file = load();
  const key = keyFor(scopeKey, peer);
  const existing = file.sessions[key];
  if (Object.hasOwn(file.sessions, key)) {
    if (typeof existing !== 'string' || !existing.trim()) throw new Error('p3394_session_binding_invalid');
    file.updated[existing] = new Date().toISOString();
    persist(file);
    return existing;
  }
  const fresh = 'ses-' + genId12();
  file.sessions[key] = fresh;
  file.updated[fresh] = new Date().toISOString();
  persist(file);
  return fresh;
}

/** 供 p3394_sessions 工具展示：某 scope 下的全部 P3394 会话（session / peer / goal / 最近使用）。 */
export function listSessions(scopeKey: string): Array<{ session_id: string; peer: string; goal: string; updated_at: string }> {
  const file = load();
  const prefix = (scopeKey || 'global') + '\u0000';
  const out: Array<{ session_id: string; peer: string; goal: string; updated_at: string }> = [];
  for (const [key, sessionId] of Object.entries(file.sessions)) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    const separator = rest.indexOf('\u0000');
    out.push({
      session_id: sessionId,
      peer: separator >= 0 ? rest.slice(0, separator) : rest,
      goal: separator >= 0 ? rest.slice(separator + 1) : '',
      updated_at: file.updated[sessionId] || '',
    });
  }
  return out;
}

/** Test/diagnostic helper — clears one binding. */
export function clearSessionForTest(scopeKey: string, peer: string): void {
  const file = load();
  delete file.sessions[keyFor(scopeKey, peer)];
  persist(file);
}
