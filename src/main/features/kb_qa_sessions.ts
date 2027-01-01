/**
 * User-scoped advanced KB Q&A transcripts.
 * Cloud JSON keeps sessions readable and sync-friendly; every writer validates
 * and replaces its file through same-directory rename. Session ids never join
 * paths: they pass through this module's segment guard first.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileEditLock } from '../util/locks';
import { userCloudRoot } from '../paths';

export type KbQaSessionScope = {
  kind: 'personal' | 'workspace';
  spaceId: string | null;
  dir: string | null;
};

export type KbQaSessionMessage = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  at: string;
  attachments?: Array<{ name: string; size?: number }>;
  citations?: unknown[];
};

export type KbQaSession = {
  schemaVersion: 1;
  id: string;
  title: string;
  scope: KbQaSessionScope;
  createdAt: string;
  updatedAt: string;
  messages: KbQaSessionMessage[];
};

export type KbQaSessionSummary = Omit<KbQaSession, 'messages'> & { messageCount: number };

const sessionDir = (userId: string) => path.join(userCloudRoot(userId), 'kb_qa_sessions');

function safeSessionId(id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id) || id.includes('..')) throw new Error('invalid session id');
  return id;
}

function normalizeDir(value: unknown): string | null {
  const raw = typeof value === 'string' ? value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
  if (!raw) return null;
  if (raw.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('invalid directory');
  return raw;
}

function normalizeScope(value: unknown): KbQaSessionScope {
  if (!value || typeof value !== 'object') throw new Error('invalid session scope');
  const raw = value as Record<string, unknown>;
  const spaceId = typeof raw.spaceId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(raw.spaceId) ? raw.spaceId : null;
  const kind = raw.kind === 'workspace' ? 'workspace' : raw.kind === 'personal' ? 'personal' : spaceId ? 'workspace' : 'personal';
  if (kind === 'workspace' && !spaceId) throw new Error('workspace scope requires space id');
  return { kind, spaceId, dir: normalizeDir(raw.dir) };
}

function parseAttachments(value: unknown): { attachments?: Array<{ name: string; size?: number }> } {
  if (!Array.isArray(value)) return {};
  const rows = value.slice(0, 5).map(item => {
    if (!item || typeof item !== 'object') throw new Error('invalid attachment');
    const row = item as Record<string, unknown>;
    const name = String(row.name ?? '').trim();
    if (!name || name.includes('/') || name.includes('\\') || name.includes('\0')) throw new Error('invalid attachment');
    return { name, ...(typeof row.size === 'number' && Number.isFinite(row.size) && row.size >= 0 ? { size: row.size } : {}) };
  });
  return rows.length ? { attachments: rows } : {};
}

function parseSession(value: unknown, id?: string): KbQaSession | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const sessionId = typeof raw.id === 'string' ? safeSessionId(raw.id) : '';
  if (!sessionId || (id && sessionId !== id) || raw.schemaVersion !== 1) return null;
  const messagesRaw = Array.isArray(raw.messages) ? raw.messages : [];
  const messages: KbQaSessionMessage[] = [];
  for (const item of messagesRaw.slice(-200)) {
    if (!item || typeof item !== 'object') return null;
    const row = item as Record<string, unknown>;
    if ((row.role !== 'user' && row.role !== 'assistant') || typeof row.content !== 'string'
      || typeof row.id !== 'string' || !safeSessionId(row.id) || typeof row.at !== 'string') return null;
    messages.push({
      id: row.id, role: row.role, content: row.content, at: row.at,
      ...(Array.isArray(row.citations) ? { citations: row.citations } : {}),
      ...parseAttachments(row.attachments),
    });
  }
  const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : '';
  const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : '';
  if (!createdAt || !updatedAt) return null;
  try {
    return {
      schemaVersion: 1, id: sessionId, title: typeof raw.title === 'string' && raw.title.trim() ? raw.title : sessionId,
      scope: normalizeScope(raw.scope), createdAt, updatedAt, messages,
    };
  } catch { return null; }
}

function readFile(file: string, id: string): KbQaSession | null {
  try { return parseSession(JSON.parse(fs.readFileSync(file, 'utf8')), id); } catch { return null; }
}

function writeFile(userId: string, session: KbQaSession): KbQaSession {
  const file = path.join(sessionDir(userId), session.id + '.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), `.${session.id}.${randomUUID()}.tmp`);
  fs.writeFileSync(temp, JSON.stringify(session, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
  return session;
}

function summary(session: KbQaSession): KbQaSessionSummary {
  const { messages, ...rest } = session;
  return { ...rest, messageCount: messages.length };
}

function isSameScope(left: KbQaSessionScope, right: KbQaSessionScope): boolean {
  return left.kind === right.kind && (left.spaceId ?? '') === (right.spaceId ?? '') && (left.dir ?? '') === (right.dir ?? '');
}

export function listKbQaSessions(userId: string, scope: unknown): KbQaSessionSummary[] {
  const wanted = normalizeScope(scope);
  try {
    return fs.readdirSync(sessionDir(userId), { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => readFile(path.join(sessionDir(userId), entry.name), entry.name.slice(0, -5)))
      .filter((item): item is KbQaSession => !!item && isSameScope(item.scope, wanted))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.createdAt.localeCompare(left.createdAt))
      .map(summary);
  } catch { return []; }
}

export async function createKbQaSession(userId: string, input: { scope: unknown; title?: unknown }): Promise<KbQaSession> {
  const now = new Date().toISOString();
  const title = String(input.title ?? '').trim().slice(0, 80) || now.slice(0, 16).replace('T', ' ');
  return writeFile(userId, {
    schemaVersion: 1, id: randomUUID(), title, scope: normalizeScope(input.scope), createdAt: now, updatedAt: now, messages: [],
  });
}

function requireScope(session: KbQaSession, scope: unknown): KbQaSession | null {
  return isSameScope(session.scope, normalizeScope(scope)) ? session : null;
}

export function getKbQaSession(userId: string, id: string, scope: unknown): KbQaSession | null {
  const session = readFile(path.join(sessionDir(userId), safeSessionId(id) + '.json'), id);
  return session ? requireScope(session, scope) : null;
}

async function mutate(
  userId: string,
  id: string,
  scope: unknown,
  action: (session: KbQaSession) => KbQaSession | null,
): Promise<KbQaSession | null> {
  const file = path.join(sessionDir(userId), safeSessionId(id) + '.json');
  return fileEditLock(file).runExclusive(async () => {
    const stored = readFile(file, id);
    const current = stored ? requireScope(stored, scope) : null;
    if (!current) return null;
    const next = action(current);
    if (next) writeFile(userId, { ...next, updatedAt: new Date().toISOString() });
    return next;
  });
}

export async function renameKbQaSession(userId: string, id: string, title: string, scope: unknown): Promise<KbQaSession | null> {
  const value = String(title ?? '').trim().slice(0, 80);
  if (!value) throw new Error('title required');
  return mutate(userId, id, scope, session => ({ ...session, title: value }));
}

export async function deleteKbQaSession(userId: string, id: string, scope: unknown): Promise<boolean> {
  const file = path.join(sessionDir(userId), safeSessionId(id) + '.json');
  return fileEditLock(file).runExclusive(async () => {
    const stored = readFile(file, id);
    if (!stored || !requireScope(stored, scope)) return false;
    fs.rmSync(file, { force: true });
    return true;
  });
}

export async function clearKbQaSessionMessages(userId: string, id: string, scope: unknown): Promise<KbQaSession | null> {
  return mutate(userId, id, scope, session => ({ ...session, messages: [] }));
}

export async function appendKbQaExchange(userId: string, id: string, input: {
  question: unknown; answer: unknown; questionAttachments?: unknown; citations?: unknown;
}, scope: unknown): Promise<KbQaSession | null> {
  const question = String(input.question ?? '').trim();
  const answer = String(input.answer ?? '');
  if (!question || !answer.trim()) throw new Error('question and answer required');
  const now = new Date().toISOString();
  const attachments = Array.isArray(input.questionAttachments) ? input.questionAttachments.slice(0, 5).map(value => {
    if (!value || typeof value !== 'object') throw new Error('invalid attachment');
    const row = value as Record<string, unknown>;
    const name = String(row.name ?? '').trim();
    if (!name || name.includes('/') || name.includes('\\') || name.includes('\0')) throw new Error('invalid attachment');
    return { name, ...(typeof row.size === 'number' && Number.isFinite(row.size) && row.size >= 0 ? { size: row.size } : {}) };
  }) : [];
  return mutate(userId, id, scope, session => ({ ...session, messages: [...session.messages,
    { id: randomUUID(), role: 'user' as const, content: question, at: now, attachments },
    { id: randomUUID(), role: 'assistant' as const, content: answer, at: now, ...(Array.isArray(input.citations) ? { citations: input.citations.slice(0, 100) } : {}) },
  ].slice(-200) }));
}
