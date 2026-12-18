import { randomBytes } from 'node:crypto';
import { getActiveUserGeneration, getActiveUserId } from '../users';
import { createLogger } from '../../logger';
import { logErrorRef } from '../../util/log-redact';

const log = createLogger('local-agent-permission');
const lifetimeMs = 10 * 60 * 1000;
type Push = (channel: string, payload: unknown) => void;
type Request = { request_id: string; expires_at: string; cid: string };

function active(userId: string) {
  try { return getActiveUserId() === userId; } catch { return false; }
}

// Each permission kind owns a distinct registry. An answer cannot cross channels,
// conversation cancellation, account changes (including A → B → A), or expiry.
export function permissionQueue<T extends Request>(channel: 'bridge:permission' | 'local-agents:launch-confirm',
  remember: (userId: string, request: T, always: boolean) => void) {
  let override: Push | null = null;
  const pending = new Map<string, {
    userId: string; generation: number; expires: number; request: T; finish: (allowed: boolean) => void;
  }>();

  function ask(userId: string, details: Omit<T, 'request_id' | 'expires_at'>, granted: () => boolean, signal?: AbortSignal) {
    if (!active(userId) || signal?.aborted) return Promise.resolve(false);
    if (granted()) return Promise.resolve(true);
    const id = randomBytes(8).toString('hex');
    const expires = Date.now() + lifetimeMs;
    const request = { ...details, request_id: id, expires_at: new Date(expires).toISOString() } as T;
    return new Promise<boolean>(resolve => {
      const abort = () => finish(false);
      const timer = setTimeout(abort, lifetimeMs);
      timer.unref?.();
      function finish(allowed: boolean) {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        resolve(allowed);
      }
      pending.set(id, { userId, generation: getActiveUserGeneration(), expires, request, finish });
      signal?.addEventListener('abort', abort, { once: true });
      try {
        // Resolve IPC lazily to avoid a feature/IPC initialization cycle.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const push: Push = override ?? require('../../ipc').broadcastToRenderer;
        push(channel, request);
      } catch (error) {
        log.warn('permission delivery failed', { channel, error: logErrorRef(error) });
        abort();
      }
    });
  }

  function respond(userId: string, requestId: string, allow: boolean, always: boolean) {
    const entry = pending.get(requestId);
    if (!entry || userId !== entry.userId) return false;
    if (!active(userId) || entry.generation !== getActiveUserGeneration() || Date.now() >= entry.expires) {
      entry.finish(false);
      return false;
    }
    if (allow) {
      try { remember(userId, entry.request, always); }
      catch (error) { log.warn('permission persistence failed', { channel, error: logErrorRef(error) }); }
    }
    entry.finish(allow);
    return true;
  }

  function cancelForCid(userId: string, cid: string) {
    for (const entry of pending.values()) {
      if (entry.userId === userId && entry.request.cid === cid) entry.finish(false);
    }
  }

  return { ask, respond, cancelForCid, _setBroadcastForTest: (fn: Push | null) => { override = fn; } };
}
