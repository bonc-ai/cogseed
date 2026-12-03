/**
 * Authorization for `auth_mode: 'local_cli'` connectors.
 *
 * These connectors have no OAuth authorization server to talk to: the provider's supported
 * programmatic surface is a locally installed CLI that owns its own login. So there is no grant to
 * exchange and no `cogseed://` deep-link callback to wait for. Instead this module drives the
 * bundled adapter's auth-session tools over an *ephemeral* stdio connection:
 *
 *   check_login  → already signed in? Nothing to do.
 *   start_login  → the adapter returns the authorization URL.
 *   check_login  → poll until signed in, the user cancels, or the deadline passes.
 *   stop_login   → on every exit path, so no `tmeet auth login` process outlives the attempt.
 *
 * Two deliberate choices worth keeping:
 *
 *  1. **No new spawn site.** `tmeet` is spawned by the adapter child, exactly as it already is for
 *     the read-only tools, and main only speaks MCP to that child. `AGENTS.md` names two child
 *     process choke points (`local_agents/runner.ts`, `connectors/mcp-client.ts`); driving the CLI
 *     from here through the adapter keeps the count at two.
 *
 *  2. **The URL is both opened and shown.** `shell.openExternal` is best-effort: if no browser
 *     handles it, the renderer already holds the URL and can offer a copyable link. That is the
 *     difference between a recoverable failure and a click that appears to do nothing.
 *
 * The ephemeral connection is closed on every path. Leaving it open would pin a second adapter
 * process for the life of the app, and the adapter here is only a vehicle for authorization — the
 * real connector instance is provisioned separately by `manager.connectViaOAuth`.
 */
import { shell } from 'electron';

import { createLogger } from '../../logger';
import { scopeManagedCliTransport } from './cli-runtime';
import { applyTemplate, scopeTencentMeetingTransport } from './apply-template';
import { McpConnection } from './mcp-client';
import { broadcastAuthorizationUrl } from './oauth-events';
import type { CatalogEntry } from './types';

const log = createLogger('connectors:local-cli-auth');

/** How long the user has to finish in the browser before the attempt is abandoned. The same window
 *  as `oauth.ts`'s deep-link flow: both are the same browser-login experience, and a local CLI user
 *  who needs to install the CLI or pick an account must not get less time than an OAuth user. */
const FLOW_TIMEOUT_MS = Number(process.env.COGSEED_LOCAL_CLI_AUTH_TIMEOUT_MS || 10 * 60 * 1000);
const POLL_INTERVAL_MS = Number(process.env.COGSEED_LOCAL_CLI_POLL_MS || 2000);

/** Connection id for the ephemeral auth session. Deliberately not a catalog id or an instance id:
 *  nothing should ever find this in the live-connection map or the registry. */
const AUTH_CONNECTION_ID = 'local-cli-auth';

export interface LocalCliAuthStatus {
  logged_in: boolean;
  user_name?: string;
  /** Set when the CLI itself reported why it cannot authorize (e.g. DingTalk answers
   *  "您暂无 CLI 数据访问权限，请联系管理员开启"). The adapter reads it from the CLI's own login log,
   *  so a connect attempt can fail immediately instead of polling out its ten-minute deadline. */
  blocked_reason?: string;
}

/** In-flight attempt. Cancelling aborts the current wait — the poll sleep or an adapter tool call —
 *  but never the connection: teardown stays in the one `finally` of `ensureLocalCliAuthorized`, so
 *  there is still a single place that stops `stop_login` and closes the ephemeral adapter. */
interface PendingAuth {
  catalogId: string;
  cancelled: Error | null;
  /** Aborted the moment `cancelled` is set, so a wait in progress returns at once instead of
   *  running to its own deadline (a poll interval, or `callTool`'s 60s adapter timeout). */
  abort: AbortController;
}

let _pending: PendingAuth | null = null;

function _abortError(message: string, code: string): Error {
  const err = new Error(message) as Error & { code?: string };
  err.code = code;
  return err;
}

/** End the attempt for `reason` and wake whatever is waiting on it. First reason wins: a timeout
 *  that fires after the user already cancelled must not relabel the outcome. */
function _cancel(state: PendingAuth, reason: Error): void {
  if (state.cancelled) return;
  state.cancelled = reason;
  state.abort.abort(reason);
}

function _throwIfCancelled(state: PendingAuth): void {
  if (state.cancelled) throw state.cancelled;
}

/** Wired to the renderer's 「取消」 affordance, alongside `cancelInFlightOAuth`. */
export function cancelLocalCliAuth(): boolean {
  const pending = _pending;
  if (!pending) return false;
  _cancel(pending, _abortError('local CLI authorization cancelled by user', 'user_cancelled'));
  return true;
}

/**
 * A wait that ends early when `signal` aborts, so cancellation is acted on immediately instead of
 * after the remaining interval.
 *
 * It resolves rather than rejects on abort: the caller re-checks `state.cancelled` and throws the
 * attempt's own error, which keeps `user_cancelled` / `superseded` / `flow_timeout` as the only
 * vocabulary the manager has to map.
 */
function _sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    let timer: NodeJS.Timeout;
    const done = () => {
      signal.removeEventListener('abort', done);
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(done, ms);
    // Unref so a pending poll cannot hold the process open during shutdown or tests.
    timer.unref?.();
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Unwrap an MCP `callTool` result into the tool's own payload.
 *
 * `McpConnection.callTool` returns the **raw envelope** — `{ content: [{ type: 'text', text: '<json>' }],
 * isError? }`. The flattening the model's tool path uses is `tools-adapter.ts::stringifyMcpResult`,
 * which yields a string rather than the structured payload this module needs.
 *
 * Reading `.logged_in` straight off the envelope silently yields `undefined`. That is how an
 * already-authorized CLI got asked to log in again on a real machine: every `check_login` looked
 * like "not signed in", so a needless login was started and the already-signed-in CLI rejected it.
 * The unit tests could not catch it because they stubbed `callTool` with an already-unwrapped
 * object; they now stub the real envelope shape instead.
 */
function _unwrapToolResult<T>(raw: unknown): T {
  const envelope = raw as { content?: Array<{ type?: string; text?: string }>; isError?: boolean } | null;
  const text = Array.isArray(envelope?.content)
    ? envelope!.content
      .filter((p) => p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text as string)
      .join('\n')
    : '';
  // An adapter-level failure arrives as a text part plus `isError`, so it must be raised rather
  // than parsed: the text is a human-readable message, not JSON.
  if (envelope?.isError) throw new Error(text || 'the connector tool reported an error');
  if (!text) return (raw ?? {}) as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return (raw ?? {}) as T;
  }
}

/**
 * An adapter call that gives up as soon as the attempt is cancelled.
 *
 * The call carries the attempt's abort signal: without it a cancel that lands while the adapter is
 * answering would sit in `callTool` until its own 60s timeout (or the adapter's 30s), which is
 * exactly the delay the renderer's 「取消」 must not have. An abort is reported as the attempt's own
 * error — `user_cancelled` / `superseded` / `flow_timeout` — rather than as a bare `AbortError`, so
 * `manager` still maps it.
 */
async function _callTool<T>(state: PendingAuth, conn: McpConnection, name: string): Promise<T> {
  try {
    return _unwrapToolResult<T>(await conn.callTool(name, {}, { signal: state.abort.signal }));
  } catch (err) {
    _throwIfCancelled(state);
    throw err;
  }
}

/** `check_login` through the envelope, so callers get the parsed status. */
async function _checkLogin(state: PendingAuth, conn: McpConnection): Promise<LocalCliAuthStatus> {
  return _callTool<LocalCliAuthStatus>(state, conn, 'check_login');
}

/**
 * Resolve once the CLI holds a valid session, starting a login if it does not.
 *
 * Rejects with `err.code` in the same vocabulary `manager` maps to renderer-facing outcomes:
 * `user_cancelled`, `superseded`, `flow_timeout`, or an adapter/CLI error.
 */
export async function ensureLocalCliAuthorized(userId: string, entry: CatalogEntry): Promise<{ user_name: string }> {
  if (entry.auth_mode !== 'local_cli') {
    throw new Error(`'${entry.id}' is not a local_cli connector`);
  }
  if (!entry.transport_template) {
    throw new Error(`'${entry.id}' is not installable yet (${entry.unavailable_reason || 'unavailable'})`);
  }

  // Pre-empt any prior attempt: clicking the card again while a browser tab is still open is a
  // legitimate path, and two concurrent `tmeet auth login` processes would fight over the session.
  if (_pending) {
    _cancel(_pending, _abortError('superseded by a new local CLI authorization', 'superseded'));
  }

  const baseTransport = applyTemplate(entry, null);
  const transport = entry.id === 'tencent-meeting' ? scopeTencentMeetingTransport(userId, baseTransport) : scopeManagedCliTransport(userId, entry.id, baseTransport);
  const conn = new McpConnection(AUTH_CONNECTION_ID, transport);
  const state: PendingAuth = { catalogId: entry.id, cancelled: null, abort: new AbortController() };
  let timer: NodeJS.Timeout | null = null;

  // Registered before the first await, not just before `start_login`. `cancelLocalCliAuth` reads
  // this variable: if the attempt were only registered once the browser was about to open, a cancel
  // clicked during `connect` or the initial `check_login` would answer `cancelled: false` and the
  // flow would go on to start a login and open a browser the user had already given up on. The
  // `finally` below clears it again on every path.
  _pending = state;

  try {
    await conn.connect();
    // `connect` cannot be aborted from here (it belongs to `mcp-client.ts`), so a cancel that
    // arrives during it is honoured at this first checkpoint instead.
    _throwIfCancelled(state);

    const before = await _checkLogin(state, conn);
    if (before?.logged_in) {
      log.info('local CLI already authorized', { catalog_id: entry.id });
      return { user_name: before.user_name || '' };
    }
    // The CLI already recorded a refusal (organisation policy, revoked app, …). Starting a browser
    // flow cannot fix that, so report it now: the user gets the vendor's own sentence instead of
    // watching a ten-minute poll expire with no explanation.
    if (before?.blocked_reason) {
      log.warn('local CLI authorization is blocked', { catalog_id: entry.id });
      throw Object.assign(new Error(before.blocked_reason), { code: 'authorization_blocked' });
    }

    log.info('local CLI not authorized; starting login', { catalog_id: entry.id });
    timer = setTimeout(() => {
      _cancel(state, _abortError('local CLI authorization flow timed out', 'flow_timeout'));
    }, FLOW_TIMEOUT_MS);
    timer.unref?.();

    _throwIfCancelled(state);
    // An abort inside this call means the user cancelled (or the deadline passed) while the adapter
    // was starting the login: `_callTool` reports that outcome and the browser is never opened.
    const started = await _callTool<{ authorization_url?: string; qrcode_path?: string }>(state, conn, 'start_login');
    // A cancel can also land in the gap between the adapter answering and the browser being opened;
    // the call above only covers the call itself.
    _throwIfCancelled(state);
    const url = String(started?.authorization_url || '');
    const qrcodePath = String(started?.qrcode_path || '');
    if (url) {
      // Push before opening: if `openExternal` fails or the user has no default browser, the
      // renderer still has everything it needs to show a copyable link.
      broadcastAuthorizationUrl({ catalog_id: entry.id, url });
      shell.openExternal(url).catch((err) => {
        log.warn('failed to open the authorization URL in a browser', {
          catalog_id: entry.id,
          error: (err as Error).message,
        });
      });
    } else if (qrcodePath) {
      // QR-only onboarding (WeCom authorizes by scanning; the CLI prints no URL at all). The CLI
      // writes the QR to a PNG, so hand that to the OS image viewer rather than failing the connect
      // — the status poll below is unchanged and completes as soon as the user scans.
      log.info('local CLI authorization is QR-based; opening the image', { catalog_id: entry.id });
      broadcastAuthorizationUrl({ catalog_id: entry.id, url: '', qrcode_path: qrcodePath });
      shell.openPath(qrcodePath).catch((err) => {
        log.warn('failed to open the authorization QR image', {
          catalog_id: entry.id,
          error: (err as Error).message,
        });
      });
    } else {
      throw new Error('the authorization step returned no URL');
    }

    for (;;) {
      // The wait itself is abortable: a cancel or the deadline wakes it at once instead of leaving
      // the user to wait out the remaining interval (up to the full `POLL_INTERVAL_MS`).
      await _sleep(POLL_INTERVAL_MS, state.abort.signal);
      _throwIfCancelled(state);
      const status = await _checkLogin(state, conn);
      if (status?.logged_in) {
        log.info('local CLI authorization completed', { catalog_id: entry.id });
        return { user_name: status.user_name || '' };
      }
      // A mid-flow refusal (e.g. the provider rejects the device code on policy grounds) ends the
      // attempt immediately rather than burning the remaining deadline.
      if (status?.blocked_reason) {
        log.warn('local CLI authorization was refused by the CLI', { catalog_id: entry.id });
        throw Object.assign(new Error(status.blocked_reason), { code: 'authorization_blocked' });
      }
      // Re-check after the awaited poll so a cancel that arrives between the adapter answering and
      // the next iteration is honoured now rather than one iteration later.
      _throwIfCancelled(state);
    }
  } finally {
    if (timer) clearTimeout(timer);
    if (_pending === state) _pending = null;
    // Best-effort teardown: a failure here must not mask the real outcome of the attempt, but a
    // surviving `tmeet auth login` would be a real defect, so both steps are attempted and logged.
    try { await conn.callTool('stop_login', {}); } catch (err) {
      log.warn('failed to stop the pending CLI login', { error: (err as Error).message });
    }
    try { await conn.close(); } catch { /* already gone */ }
  }
}
