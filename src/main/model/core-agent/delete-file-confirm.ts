/**
 * A visible card grants one token per matching path. Only the original
 * account generation, conversation and actor may consume it on a later call.
 * Tokens are in memory only. Reloading the renderer can restore pending
 * cards, while restarting Main invalidates them.
 */
import { getActiveUserGeneration, getActiveUserId, hasActiveUser } from '../../features/users';
import * as crypto from 'node:crypto';
import { broadcastToRenderer } from '../../ipc/broadcast';
import { createLogger } from '../../logger';
import { logErrorRef, logPathRef, maskId } from '../../util/log-redact';

const log = createLogger('delete_file_confirm');

/** Pending tokens older than this are GC'd. 30 minutes balances "user
 *  walked away from the laptop" against "stale token clutter". */
const CONFIRM_TTL_MS = 30 * 60_000;
const _GC_INTERVAL_MS = 5 * 60_000;

type ConfirmState = 'pending' | 'granted' | 'denied';
interface Owner {
  userId: string;
  cid: string;
  agentId: string;
}
interface Entry extends Owner {
  generation: number;
  turn: string;
  path: string;
  state: ConfirmState;
  visible: boolean;
  created_at_ms: number;
}

const _entries = new Map<string, Entry>();
const _visibleWaiters = new Map<string, Array<{ resolve: (ok: boolean) => void; timer: NodeJS.Timeout }>>();
const CONFIRM_VISIBLE_ACK_TIMEOUT_MS = 1200;

function resolveVisibleWaiters(token: string, ok: boolean): void {
  const waiters = _visibleWaiters.get(token);
  if (!waiters) return;
  _visibleWaiters.delete(token);
  for (const waiter of waiters) {
    clearTimeout(waiter.timer);
    waiter.resolve(ok);
  }
}

function deleteEntry(token: string): boolean {
  const existed = _entries.delete(token);
  resolveVisibleWaiters(token, false);
  return existed;
}

// One periodic GC pass — drops any entry past TTL regardless of state, so
// `granted` tokens that the LLM never came back to consume don't sit
// indefinitely either.
setInterval(() => {
  const now = Date.now();
  for (const [token, e] of _entries) {
    if (now - e.created_at_ms > CONFIRM_TTL_MS) deleteEntry(token);
  }
}, _GC_INTERVAL_MS).unref?.();

function lookup(userId: string, token: string): Entry | undefined {
  const entry = _entries.get(token);
  if (!entry || !hasActiveUser() || entry.userId !== userId || getActiveUserId() !== userId) return;
  if (entry.generation !== getActiveUserGeneration() || Date.now() - entry.created_at_ms >= CONFIRM_TTL_MS) {
    deleteEntry(token);
    return;
  }
  return entry;
}

export function pendingDeletions(userId: string, cids: string[]) {
  const allowed = new Set(cids);
  const cards = [];
  for (const token of _entries.keys()) {
    const row = lookup(userId, token);
    if (!row || row.state !== 'pending' || !allowed.has(row.cid)) continue;
    cards.push({ confirm_id: token, cid: row.cid, path: row.path,
      batch: JSON.stringify([row.cid, row.agentId, row.turn || token]) });
  }
  return cards;
}

export function requestConfirmation(absPath: string, ctx: Owner & { turn_id?: string }): string {
  if (!ctx.cid || !ctx.userId || !hasActiveUser() || getActiveUserId() !== ctx.userId) return '';
  const token = crypto.randomBytes(12).toString('hex');
  _entries.set(token, { userId: ctx.userId, cid: ctx.cid, agentId: ctx.agentId,
    generation: getActiveUserGeneration(), turn: ctx.turn_id ?? '',
    path: absPath, state: 'pending', visible: false, created_at_ms: Date.now() });
  try {
    broadcastToRenderer('delete_file.confirmation_required', { confirm_id: token, cid: ctx.cid });
  } catch (err) {
    log.warn('emit confirmation_required failed', {
      confirmation_id: maskId(token),
      path: logPathRef(absPath),
      cid: maskId(ctx.cid),
      turn_id: maskId(ctx.turn_id),
      error: logErrorRef(err),
    });
  }
  return token;
}

/** Renderer ack: called only after the inline confirmation card is actually
 *  mounted into a visible chat surface. The tool waits briefly for this ack
 *  before telling the LLM to ask the user to click the card. */
export function markConfirmationVisible(userId: string, token: string): boolean {
  const entry = lookup(userId, token);
  if (!entry || entry.state !== 'pending') {
    log.warn('markConfirmationVisible unknown token', { confirmation_id: maskId(token), pending_count: _entries.size });
    return false;
  }
  entry.visible = true;
  resolveVisibleWaiters(token, true);
  return true;
}

export function waitForConfirmationVisible(token: string, timeoutMs = CONFIRM_VISIBLE_ACK_TIMEOUT_MS): Promise<boolean> {
  const entry = _entries.get(token);
  if (!entry) return Promise.resolve(false);
  if (entry.visible) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const waiters = _visibleWaiters.get(token) || [];
      const next = waiters.filter((w) => w.resolve !== resolve);
      if (next.length) _visibleWaiters.set(token, next);
      else _visibleWaiters.delete(token);
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
    const waiters = _visibleWaiters.get(token) || [];
    waiters.push({ resolve, timer });
    _visibleWaiters.set(token, waiters);
  });
}

export function cancelConfirmation(token: string): boolean {
  return deleteEntry(token);
}

/** Validate the complete visible snapshot before changing any token.
 * New arrivals after the click are never included implicitly. */
export function resolveConfirmation(userId: string, tokens: string[], granted: boolean) {
  if (!tokens.length || new Set(tokens).size !== tokens.length || typeof granted !== 'boolean') return;
  const first = lookup(userId, tokens[0]);
  if (!first || (tokens.length > 1 && !first.turn)) return;
  const entries: Entry[] = [];
  for (const token of tokens) {
    const row = lookup(userId, token);
    if (!row?.visible || row.state !== 'pending' || row.cid !== first.cid ||
        row.agentId !== first.agentId || row.turn !== first.turn) return;
    entries.push(row);
  }
  for (const row of entries) row.state = granted ? 'granted' : 'denied';
  return { cid: first.cid, agentId: first.agentId, generation: first.generation };
}

export type ConsumeOutcome =
  | { outcome: 'granted'; path: string }
  | { outcome: 'pending' }
  | { outcome: 'denied' }
  | { outcome: 'invalid' };

/** Tool-side: look up a token + verify the path matches, then transition
 *  granted → consumed (one-shot). Outcomes:
 *  - `granted`: token exists, state=granted, path matches → caller may
 *    proceed with `fs.unlink`. The entry is removed from the map (no
 *    replay protection beyond that — the file is gone anyway).
 *  - `pending`: token exists, user hasn't clicked yet → caller should
 *    tell the LLM to wait for the user's reply.
 *  - `denied`: user explicitly clicked Cancel.
 *  - `invalid`: unknown token / expired / wrong path. */
export function consumeGrantedConfirmation(token: string, absPath: string, owner: Owner): ConsumeOutcome {
  const entry = lookup(owner.userId, token);
  if (!entry || entry.cid !== owner.cid || entry.agentId !== owner.agentId) {
    log.warn('consumeGrantedConfirmation unknown token', { confirmation_id: maskId(token), pending_count: _entries.size });
    return { outcome: 'invalid' };
  }
  if (entry.path !== absPath) {
    log.warn('consumeGrantedConfirmation path mismatch', {
      confirmation_id: maskId(token),
      expected: logPathRef(entry.path),
      actual: logPathRef(absPath),
    });
    return { outcome: 'invalid' };
  }
  log.info('consumeGrantedConfirmation state', { confirmation_id: maskId(token), path: logPathRef(absPath), state: entry.state });
  if (entry.state === 'pending') return { outcome: 'pending' };
  if (entry.state === 'denied') {
    deleteEntry(token);
    return { outcome: 'denied' };
  }
  deleteEntry(token);
  return { outcome: 'granted', path: entry.path };
}
