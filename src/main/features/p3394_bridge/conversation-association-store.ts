/**
 * Exact inbound conversation/request associations, scoped to the local user.
 * Atomic storage writes + the shared file lock serialize all adapter instances.
 * Only ENOENT means new: invalid/foreign/unsupported files are never replaced.
 * Optional host ids represent old associations with insufficient evidence; they
 * are retained and parked, never synthesized during recovery. No resend queue.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { userLocalRoot } from '../../paths';
import { readJson, writeJson } from '../../storage';
import type { P3394RuntimeEvent } from './runtime-adapter';
import { fileEditLock } from '../../util/locks';

export type ConversationRequestState = 'prepared' | 'dispatched' | 'waiting' | 'unknown' | 'completed' | 'stopped' | 'failed';
export interface ConversationSessionAssociation {
  protocolSessionId: string;
  cid: string;
  direction: 'inbound' | 'outbound';
  peerId?: string;
  closed?: boolean;
}
export interface ConversationRequestAssociation {
  userId: string;
  cid: string;
  peerId: string;
  protocolSessionId: string;
  protocolTaskId: string;
  protocolMessageId: string;
  requestDigest: string;
  /** Host-generated ids, distinct from untrusted wire ids. */
  messageId?: string;
  dispatchTurnId?: string;
  expectedActorId: string;
  state: ConversationRequestState;
  reply?: { text: string; messageId?: string };
  error?: string;
  /** Append-only protocol event cursor; late completion follows any wait receipt. */
  events?: P3394RuntimeEvent[];
}
function stateEvents(row: ConversationRequestAssociation): Array<Pick<P3394RuntimeEvent, 'kind' | 'data'>> {
  if (row.state === 'prepared' || row.state === 'dispatched') return [];
  if (row.state === 'completed') return [{ kind: 'delta', data: { text: row.reply!.text } }, { kind: 'completed' }];
  return [{ kind: row.state === 'stopped' ? 'cancelled' : row.state === 'failed' ? 'failed' : 'input_required',
    data: { state: row.state, ...(row.error ? { error: row.error } : {}) } }];
}
export function conversationRequestEvents(row: ConversationRequestAssociation): P3394RuntimeEvent[] {
  return row.events ?? [{ kind: 'started' as const }, ...stateEvents(row)].map((event, index) => ({
    ...event, task_id: row.protocolTaskId, sequence: index + 1,
  }));
}

export interface ConversationAssociationLedger {
  schema_version: 1;
  userId: string;
  sessions: ConversationSessionAssociation[];
  requests: ConversationRequestAssociation[];
}
function assertUser(uid: string): void {
  if (typeof uid !== 'string' || !uid || uid === '.' || uid === '..' || /[/\\\0]/.test(uid)) {
    throw new Error('p3394_invalid_user');
  }
}
export function conversationAssociationFile(uid: string): string {
  assertUser(uid);
  return path.join(userLocalRoot(uid), 'p3394', 'conversation-associations.json');
}
const states = new Set<ConversationRequestState>(['prepared', 'dispatched', 'waiting', 'unknown', 'completed', 'stopped', 'failed']);
const present = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
function validate(raw: ConversationAssociationLedger, uid: string): void {
  const bad = () => { throw new Error('p3394_association_store_invalid'); };
  if (!raw || raw.schema_version !== 1 || raw.userId !== uid || !Array.isArray(raw.sessions) || !Array.isArray(raw.requests)) bad();
  const sessions = new Map<string, ConversationSessionAssociation>();
  for (const row of raw.sessions) {
    if (!row || !present(row.protocolSessionId) || !present(row.cid) || !['inbound', 'outbound'].includes(row.direction)
      || (row.peerId !== undefined && !present(row.peerId)) || (row.closed !== undefined && typeof row.closed !== 'boolean')
      || sessions.has(row.protocolSessionId)) bad();
    sessions.set(row.protocolSessionId, row);
  }
  const tasks = new Set<string>();
  const messages = new Set<string>();
  const hostMessages = new Set<string>();
  const turns = new Set<string>();
  for (const row of raw.requests) {
    if (!row || row.userId !== uid || ![row.cid, row.peerId, row.protocolSessionId, row.protocolTaskId,
      row.protocolMessageId, row.requestDigest, row.expectedActorId].every(present) || !states.has(row.state)
      || (row.messageId !== undefined && !present(row.messageId)) || (row.dispatchTurnId !== undefined && !present(row.dispatchTurnId))
      || (row.error !== undefined && typeof row.error !== 'string')) bad();
    const session = sessions.get(row.protocolSessionId);
    if (!session || session.direction !== 'inbound' || session.cid !== row.cid || session.peerId !== row.peerId) bad();
    // The stream API addresses a task without session/peer arguments: ambiguity
    // within one user is rejected, rather than guessing which request it means.
    const messageKey = JSON.stringify([row.peerId, row.protocolSessionId, row.protocolMessageId]);
    if (tasks.has(row.protocolTaskId) || messages.has(messageKey)
      || (row.messageId && hostMessages.has(row.messageId)) || (row.dispatchTurnId && turns.has(row.dispatchTurnId))) bad();
    tasks.add(row.protocolTaskId); messages.add(messageKey);
    if (row.messageId) hostMessages.add(row.messageId);
    if (row.dispatchTurnId) turns.add(row.dispatchTurnId);
    if (row.reply && (typeof row.reply.text !== 'string' || !row.reply.text.trim()
      || (row.reply.messageId !== undefined && !present(row.reply.messageId)))) bad();
    if (row.events !== undefined) {
      if (!Array.isArray(row.events) || row.events.length === 0) bad();
      let ended = false;
      for (let index = 0; index < row.events.length; index++) {
        const ev = row.events[index];
        if (!ev || ev.sequence !== index + 1 || ev.task_id !== row.protocolTaskId
          || !['started', 'delta', 'completed', 'input_required', 'cancelled', 'failed'].includes(ev.kind)
          || (index === 0 && ev.kind !== 'started')
          || (ev.data !== undefined && (!ev.data || typeof ev.data !== 'object' || Array.isArray(ev.data)))) bad();
        if (ended || (index > 0 && ev.kind === 'started')) bad();
        if (ev.kind === 'delta' && (row.state !== 'completed' || ev.data?.text !== row.reply?.text
          || row.events[index + 1]?.kind !== 'completed')) bad();
        if (ev.kind === 'completed' && (row.state !== 'completed' || row.events[index - 1]?.kind !== 'delta')) bad();
        if (['completed', 'cancelled', 'failed'].includes(ev.kind)) ended = true;
        if (ev.kind === 'input_required' && !['unknown', 'waiting'].includes(String(ev.data?.state))) bad();
      }
      const last = row.events[row.events.length - 1];
      const expected = row.state === 'completed' ? 'completed' : row.state === 'stopped' ? 'cancelled'
        : row.state === 'failed' ? 'failed' : row.state === 'unknown' || row.state === 'waiting' ? 'input_required' : 'started';
      if (last.kind !== expected || (last.kind === 'input_required' && last.data?.state !== row.state)) bad();
      if (last.kind === 'input_required' && last.data?.error !== row.error) bad();
    }
    if (row.state === 'completed' && (!row.reply || !row.messageId || !row.dispatchTurnId)) bad();
  }
}
export class P3394ConversationAssociationStore {
  private readonly assertCurrent: (uid: string) => void;
  private readonly fileFor: (uid: string) => string;
  constructor(deps: { fileFor?: (uid: string) => string; assertCurrent?: (uid: string) => void } = {}) {
    this.fileFor = deps.fileFor ?? conversationAssociationFile;
    this.assertCurrent = deps.assertCurrent ?? (() => {});
  }
  private async load(uid: string, file: string): Promise<ConversationAssociationLedger> {
    try { await fs.stat(file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schema_version: 1, userId: uid, sessions: [], requests: [] };
      throw error;
    }
    const raw = await readJson<ConversationAssociationLedger>(file, { strict: true });
    validate(raw, uid);
    return raw;
  }
  async read(uid: string): Promise<ConversationAssociationLedger> {
    assertUser(uid);
    const file = this.fileFor(uid);
    this.assertCurrent(uid);
    return fileEditLock(file).runExclusive(async () => {
      this.assertCurrent(uid);
      const ledger = await this.load(uid, file);
      this.assertCurrent(uid);
      return ledger;
    });
  }
  async update<T>(uid: string, change: (ledger: ConversationAssociationLedger) => T): Promise<T> {
    assertUser(uid);
    const file = this.fileFor(uid);
    this.assertCurrent(uid);
    return fileEditLock(file).runExclusive(async () => {
      this.assertCurrent(uid);
      const ledger = await this.load(uid, file);
      this.assertCurrent(uid);
      const prior = new Map(ledger.requests.map(row => [row.protocolTaskId, {
        state: row.state, error: row.error, events: conversationRequestEvents(row),
      }]));
      const result = change(ledger);
      for (const row of ledger.requests) {
        const before = prior.get(row.protocolTaskId);
        row.events = before?.events ?? [{ sequence: 1, task_id: row.protocolTaskId, kind: 'started' }];
        if (!before || before.state !== row.state || before.error !== row.error) {
          // Admission changes have no protocol output. Every emitted change
          // gets a new durable sequence; existing wait cursors stay valid.
          for (const event of stateEvents(row)) row.events.push({ ...event, sequence: row.events.length + 1, task_id: row.protocolTaskId });
        }
      }
      validate(ledger, uid);
      // Same captured host generation is rechecked inside writeJson both
      // before temporary IO and immediately before its atomic rename.
      await writeJson(file, ledger, () => { this.assertCurrent(uid); return true; });
      return result;
    });
  }
}
