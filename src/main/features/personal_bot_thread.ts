/**
 * Read-only personal-assistant timeline. Original cid/project/space/message
 * records remain authoritative; this module never opens an execution segment,
 * writes an index, supplies model context, or changes a source's scope.
 *
 * A signed, account/assistant/filter-bound cursor carries only source references,
 * fixed original JSONL frontiers and the last display tuple. No body cache or
 * second message store exists. Later appends are picked up by a fresh first
 * page; a changed/truncated prefix requires refresh rather than silent rebuild.
 * Page reads scan original-store batches and keep at most limit+1 body
 * candidates plus source-local native ids. Original byte proofs rehash files;
 * full-prefix IO and proof allocation costs remain unverified (T11).
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  captureConversationSourceScopeGuard, getConversationMessageSourceSnapshot,
  listPersonalBotConversationSources, readConversationSourceSync, type MessageRecord,
} from './chats';
import { resolvePersonalBotAgent, validatePersonalBotSpace } from './personal_bot';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { safeId, type JsonlReadFrontier } from '../storage';
import { createReadInputProof, ReadInputChangedError } from '../util/read-input-proof';
import type { ThreadOutput } from '../../shared/personal-bot-thread-contract';

export type PersonalBotThreadFilter =
  | { kind: 'current-space'; spaceId: string | null }
  | { kind: 'all-readable-spaces' };
export interface PersonalBotThreadPageRequest {
  assistantId: string;
  filter: PersonalBotThreadFilter;
  conversationId?: string;
  cursor?: string;
  limit?: number;
}
export interface PersonalBotThreadOrigin {
  conversationId: string;
  assistantId: string;
  spaceId: string | null;
  /** Null on a legacy record is unknown/unscoped, never a new-work grant. */
  spaceScope: 'explicit' | 'legacy-unscoped';
  projectId?: string;
  sourceId: string;
  messageId?: string;
  /** Original line start, including deleted/legacy slots before this record. */
  byteOffset?: number;
}
export interface PersonalBotThreadItem {
  key: string;
  kind: 'message' | 'unavailable';
  timestamp: string | null;
  origin: PersonalBotThreadOrigin;
  message?: Partial<MessageRecord>;
  outputs?: ThreadOutput[];
}
export interface PersonalBotThreadPage {
  items: PersonalBotThreadItem[];
  nextCursor: string | null;
}
interface Source {
  cid: string;
  projectId: string | null;
  spaceId: string | null;
  frontier: JsonlReadFrontier | null;
}
type DisplayPosition = [timestamp: string | null, conversationId: string, projectId: string, byteOffset: number];
interface Cursor {
  version: 1;
  userId: string;
  assistantId: string;
  filter: PersonalBotThreadFilter;
  conversationId?: string;
  sources: Source[];
  after: DisplayPosition;
}
// Process-local integrity only, not authorization. Every read re-admits current
// originals. Restarted-process cursors explicitly expire; fresh pages rebuild.
const cursorSecret = randomBytes(32);
const failCursor = () => new Error('invalid or expired personal thread cursor');
function filterOf(value: PersonalBotThreadFilter): PersonalBotThreadFilter {
  if (value?.kind === 'all-readable-spaces') return { kind: value.kind };
  if (value?.kind === 'current-space' && (value.spaceId === null || typeof value.spaceId === 'string' && safeId(value.spaceId))) {
    return { kind: value.kind, spaceId: value.spaceId };
  }
  throw new Error('invalid personal thread filter');
}
function seal(cursor: Cursor): string {
  const body = Buffer.from(JSON.stringify(cursor)).toString('base64url');
  return `${body}.${createHmac('sha256', cursorSecret).update(body).digest('base64url')}`;
}
function unseal(token: string, userId: string, assistantId: string, filter: PersonalBotThreadFilter, conversationId?: string): Cursor {
  if (typeof token !== 'string' || token.length > 2 * 1024 * 1024) throw failCursor();
  const parts = token.split('.');
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]+$/.test(parts[1])) throw failCursor();
  const signature = Buffer.from(parts[1], 'base64url');
  const expected = createHmac('sha256', cursorSecret).update(parts[0]).digest();
  if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) throw failCursor();
  let cursor: Cursor;
  try { cursor = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); }
  catch { throw failCursor(); }
  if (cursor?.version !== 1 || cursor.userId !== userId || cursor.assistantId !== assistantId
    || JSON.stringify(cursor.filter) !== JSON.stringify(filter) || cursor.conversationId !== conversationId || !Array.isArray(cursor.sources)
    || !Array.isArray(cursor.after) || cursor.after.length !== 4) throw failCursor();
  return cursor;
}
function position(item: PersonalBotThreadItem): DisplayPosition {
  // Epoch seconds can tie even for live requests and replies. Within an
  // original JSONL source, the append order is independent of random IDs.
  return [item.timestamp, item.origin.conversationId, item.origin.projectId || '', item.origin.byteOffset ?? -1];
}
function compare(a: DisplayPosition, b: DisplayPosition): number {
  const at = a[0] === null ? -Infinity : Date.parse(a[0]);
  const bt = b[0] === null ? -Infinity : Date.parse(b[0]);
  if (at !== bt) return at > bt ? -1 : 1;
  for (let i = 1; i < a.length; i += 1) if (a[i] !== b[i]) return a[i] > b[i] ? -1 : 1;
  return 0;
}
function unavailable(error: unknown): boolean {
  return ['space_unavailable', 'agent_outside_space'].includes((error as { code?: string })?.code || '');
}
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === 'ENOENT'; }

export async function readPersonalBotThreadPage(
  userId: string, request: PersonalBotThreadPageRequest,
): Promise<PersonalBotThreadPage> {
  const account = captureSessionAccountGuard(userId);
  try {
    return await readThreadPageSnapshot(userId, request, account);
  } catch (error) {
    if (!(error instanceof ReadInputChangedError)) throw error;
    // Discard the incomplete read and admit the same request again. A kept
    // cursor still has to pass its original prefix and ownership checks.
    account();
    return readThreadPageSnapshot(userId, request, account);
  }
}

async function readThreadPageSnapshot(
  userId: string, request: PersonalBotThreadPageRequest, account: () => void,
): Promise<PersonalBotThreadPage> {
  const proof = createReadInputProof();
  const agent = await resolvePersonalBotAgent(userId, request?.assistantId, { proof });
  const assistantId = agent.agent_id;
  const filter = filterOf(request.filter);
  const { conversationId } = request;
  if (conversationId !== undefined && (typeof conversationId !== 'string' || !safeId(conversationId))) {
    throw new Error('invalid personal thread conversation id');
  }
  const limit = request.limit === undefined ? 50 : request.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('personal thread limit must be 1..100');
  const cursor = request.cursor === undefined ? null : unseal(request.cursor, userId, assistantId, filter, conversationId);
  // Reject a directly requested unreadable space before enumeration or bodies.
  if (filter.kind === 'current-space') await validatePersonalBotSpace(userId, filter.spaceId, assistantId, proof, 'read');
  account(); proof.assertCurrent();
  const directory = cursor ? null : await listPersonalBotConversationSources(userId, assistantId);
  const readableKind = (row: { kind: string; conversation_id: string }) => row.kind === 'normal'
    || (row.kind === 'checkpoint-branch' && row.conversation_id === conversationId);
  const sources: Source[] = cursor ? cursor.sources : directory!.conversations
    .filter(row => readableKind(row) && (filter.kind === 'all-readable-spaces' || (row.space_id || null) === filter.spaceId))
    .filter(row => conversationId === undefined || row.conversation_id === conversationId)
    .map(row => ({ cid: row.conversation_id, projectId: row.project_id || null, spaceId: row.space_id || null, frontier: null }));
  const admitted: Source[] = [];
  const guards: Array<() => void> = [];
  const sourceGuards: Array<() => Promise<void>> = [];
  const candidates: PersonalBotThreadItem[] = [];
  const offer = (item: PersonalBotThreadItem) => {
    if (cursor && compare(position(item), cursor.after) <= 0) return;
    if (candidates.some(prior => prior.key === item.key)) return;
    candidates.push(item);
    candidates.sort((a, b) => compare(position(a), position(b)));
    if (candidates.length > limit + 1) candidates.pop();
  };
  for (const source of sources) {
    account();
    const row = readConversationSourceSync(userId, source.cid);
    // A cursor is a reference, never proof: removed/reassigned/moved sources
    // disappear without reading their message files or leaking a cached title.
    if (!row || !readableKind(row) || row.personal_bot_agent_id !== assistantId
      || (row.project_id || null) !== source.projectId || (row.space_id || null) !== source.spaceId
      || filter.kind === 'current-space' && source.spaceId !== filter.spaceId) continue;
    const spaceProof = createReadInputProof();
    const assertScope = captureConversationSourceScopeGuard(userId, row);
    try { await validatePersonalBotSpace(userId, source.spaceId, assistantId, spaceProof, 'read'); }
    catch (error) { if (unavailable(error)) continue; throw error; }
    assertScope(); spaceProof.assertCurrent(); account();
    const explicitDefaultSpace = source.spaceId === null
      && !source.projectId
      && row.personal_bot_default_scope === true;
    const origin: PersonalBotThreadOrigin = {
      conversationId: source.cid, assistantId, spaceId: source.spaceId,
      spaceScope: (source.spaceId !== null || explicitDefaultSpace) ? 'explicit' : 'legacy-unscoped',
      ...(source.projectId ? { projectId: source.projectId } : {}), sourceId: 'unavailable',
    };
    guards.push(assertScope, spaceProof.assertCurrent);
    let messages: Awaited<ReturnType<typeof getConversationMessageSourceSnapshot>>;
    try {
      messages = await getConversationMessageSourceSnapshot(userId, source.cid, source.projectId, source.frontier ?? undefined);
      if (cursor && source.frontier === null) throw new Error('personal thread source changed; refresh required');
    } catch (error) {
      if (!missing(error)) throw error;
      if (source.frontier) throw new Error('personal thread source deleted; refresh required');
      // Metadata remains readable but original body is missing: show only an
      // unavailable reference. Never synthesize a body/result from a summary.
      admitted.push(source);
      offer({ key: JSON.stringify([userId, assistantId, source.projectId, source.cid, origin.sourceId]),
        kind: 'unavailable', timestamp: null, origin });
      continue;
    }
    admitted.push({ ...source, frontier: messages.frontier });
    sourceGuards.push(messages.assertCurrent);
    guards.push(messages.assertUnchanged);
    // Stable native identity is source-local. Newest physical record wins,
    // even when a sync/update kept its old timestamp. Keep ids only, not bodies.
    const seenMessageIds = new Set<string>();
    let before: number | null | undefined;
    do {
      const page = await messages.page(100, before);
      for (let i = page.history.length - 1; i >= 0; i -= 1) {
        const message = page.history[i];
        const byteOffset = page.byteOffsets![i];
        const messageId = typeof message.id === 'string' && message.id ? message.id : undefined;
        if (messageId && seenMessageIds.has(messageId)) continue;
        if (messageId) seenMessageIds.add(messageId);
        if (message.deleted_at) continue;
        const sourceId = messageId ? `message:${messageId}` : `byte:${byteOffset}`;
        const timestamp = typeof message.ts === 'string' && Number.isFinite(Date.parse(message.ts)) ? message.ts : null;
        offer({ key: JSON.stringify([userId, assistantId, source.projectId, source.cid, sourceId]), kind: 'message', timestamp,
          origin: { ...origin, sourceId, ...(messageId ? { messageId } : {}), byteOffset }, message });
      }
      before = page.nextCursor;
    } while (before !== null);
  }
  const items = candidates.slice(0, limit);
  const withOutputs = items.filter(({ message }) => message?.produced?.length || message?.artifacts?.length);
  if (withOutputs.length) {
    const { threadOutputReferences } = await import('./personal_bot_artifacts');
    for (const item of withOutputs) {
      const outputs = threadOutputReferences(userId, item.origin.conversationId, item.message!);
      if (outputs.length) item.outputs = outputs;
    }
  }
  // Check original fixed prefixes after every await, then the synchronous
  // account/source/catalog/space proofs at the actual return boundary.
  for (const assertSource of sourceGuards) await assertSource();
  for (const assertCurrent of guards) assertCurrent();
  proof.assertCurrent(); account();
  return { items, nextCursor: candidates.length > limit ? seal({ version: 1, userId, assistantId, filter,
    conversationId, sources: admitted, after: position(items[items.length - 1]) }) : null };
}
