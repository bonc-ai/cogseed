/**
 * IPC handlers for local CLI agent discovery.
 *
 * Logical channels exposed to the renderer:
 *   - `localAgents.list`             → all known CLI types with availability + version
 *   - `localAgents.detect`           → single-CLI re-probe (bypasses cache)
 *   - `localAgents.listModels`       → static model catalog for a CLI type
 *   - `localAgents.readToolResult`   → read a spilled CLI tool_result file
 *                                       (renderer click-to-expand)
 *   - `bridge.permission_response`   → renderer answer to a `bridge:permission`
 *                                       push event (cogseed-bridge connector-call gate)
 *
 * No `run` channel here — the renderer doesn't spawn CLIs directly;
 * dispatch goes through the existing `groupChat` channel and `bus.ts`
 * routes CLI agents into `features/local_agents/runner.ts` (Step 6).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { detectAll, detectOne, invalidateCache, isDispatchableCliType, LOCAL_CLI_TYPES, type LocalCliType, type LocalCliEntry } from '../features/local_agents/registry.js';
import * as bridgePermissions from '../features/local_agents/bridge_permissions.js';
import * as launchConfirm from '../features/local_agents/launch_confirm.js';
import { applyPromptMode } from '../features/permissions.js';
import * as bashPermissions from '../model/core-agent/bash-permissions.js';
import {
  closeInteractiveCliSession,
  listInteractiveCliSessions,
  readInteractiveCliSession,
  sendInteractiveCliInput,
} from '../model/core-agent/interactive-cli-sessions.js';
import {
  startTerminalSession,
  writeTerminalInput,
  resizeTerminal,
  closeTerminalSession,
  listTerminalSessions,
} from '../features/terminal/pty-sessions.js';
import { listModels } from '../features/local_agents/models.js';
import { getActiveUserId } from '../features/users.js';
import { userToolResultsDir } from '../paths.js';
import { createLogger } from '../logger.js';
const log = createLogger('ipc:local_agents');

/** Inline-expand cap. The renderer's <pre> can render a few hundred KB
 *  without freezing, but past that the user wants an editor anyway. We
 *  cap reads here AND tell the renderer via `truncated: true` so it
 *  can suggest opening the file directly. */
const READ_TOOL_RESULT_MAX_BYTES = 256 * 1024;

function isLocalCliType(v: unknown): v is LocalCliType {
  return typeof v === 'string' && (LOCAL_CLI_TYPES as readonly string[]).includes(v);
}

// Detection is independent (registry probes PATH + --version regardless), but
// the create-modal / detail-page selectors must not let users pick a CLI we
// can't actually dispatch through. Membership lives in the registry so this
// mask and CogSeed Agent execution admission cannot drift apart; it is read
// per call rather than captured at import time so partially mocked suites that
// only stub `detectOne` still load this module.
function maskUnsupported(entries: LocalCliEntry[]): LocalCliEntry[] {
  return entries.map(e => {
    if (isDispatchableCliType(e.type)) return e;
    return {
      ...e,
      available: false,
      error: e.error ?? 'version_unknown',
      errorDetail: 'backend not yet implemented in CogSeed',
    };
  });
}

export const invokeHandlers = {
  /**
   * List all known CLI types. Default uses the 60s cache; pass
   * `{ force: true }` to invalidate first (settings page refresh button,
   * for instance, would want a fresh probe).
   */
  'localAgents.list': async ({ force = false }: { force?: boolean } = {}) => {
    const entries = await detectAll({ force: !!force });
    return { entries: maskUnsupported(entries) };
  },

  /**
   * Probe each CLI's OWN model endpoint (from its config files) so the
   * onboarding UI can honestly tell the user "this CLI routes through a
   * local proxy (e.g. CC Switch) — keep it running, or switch to a direct
   * endpoint". The app never depends on the proxy; this is informational.
   * Also reports `reachable` (TCP probe against local proxy host:port) so
   * the UI and the CLI-fallback picker can skip CLIs whose local proxy is
   * not currently running. Probes run in parallel with a short per-CLI
   * timeout so this never stalls onboarding rendering.
   */
  'localAgents.cliEndpointInfo': async () => {
    const { readCliModelEndpoint, probeModelEndpointReachable } = await import('../features/local_agents/active_config.js');
    const clis = ['claude', 'codex', 'opencode', 'workbuddy'] as const;
    const [reachableMap] = await Promise.all([
      (async () => {
        const out: Record<string, boolean | null> = {};
        await Promise.all(clis.map(async (cli) => {
          out[cli] = await probeModelEndpointReachable(cli);
        }));
        return out;
      })(),
    ]);
    const endpoints: Record<string, { baseUrl: string; isLocalProxy: boolean; reachable: boolean | null; configAvailable: boolean; authMode: 'api' | 'oauth' | null } | null> = {};
    for (const cli of clis) {
      const ep = readCliModelEndpoint(cli);
      endpoints[cli] = ep
        ? {
            baseUrl: ep.baseUrl,
            isLocalProxy: ep.isLocalProxy,
            reachable: reachableMap[cli],
            configAvailable: ep.configAvailable,
            authMode: ep.authMode,
          }
        : null;
    }
    return { ok: true, endpoints };
  },

  /**
   * Detect installed DESKTOP apps (not CLIs) that the commander fallback
   * cannot drive: Claude Desktop, Codex desktop, Cursor. Purely a file
   * existence check under /Applications — honest "installed but no local
   * execution interface" signal for the fallback guidance UI.
   */
  'localAgents.detectDesktopApps': async () => {
    const apps = new Set<string>();
    for (const name of ['Claude.app', 'Codex.app', 'Cursor.app']) {
      try {
        const p = path.join('/Applications', name);
        if (fs.existsSync(p) && fs.statSync(p).isDirectory()) apps.add(name.replace('.app', ''));
      } catch { /* skip */ }
    }
    return { apps: Array.from(apps) };
  },

  /**
   * Re-probe a single CLI without the cache. Used at execute-time by
   * the runner to make sure a recently-uninstalled binary doesn't slip
   * through, and by the create-modal to refresh after the user changes
   * the relevant `COGSEED_<TYPE>_PATH` env var.
   */
  'localAgents.detect': async ({ type }: { type?: unknown }) => {
    if (!isLocalCliType(type)) throw new Error('invalid CLI type');
    invalidateCache();
    const entry = await detectOne(type);
    return { entry: maskUnsupported([entry])[0] };
  },

  /**
   * Static model catalog for a CLI. Empty array signals the UI to
   * render a free-text input (openclaw / opencode / hermes for now).
   */
  'localAgents.listModels': async ({ type }: { type?: unknown }) => {
    if (!isLocalCliType(type)) throw new Error('invalid CLI type');
    return { models: listModels(type) };
  },

  /**
   * Insert a welcome message into an imported conversation. Called by the
   * renderer when the user opens an imported conversation for the first time.
   * Returns `{ ok, error? }`.
   */
  'chats.insertWelcomeMessage': async (
    { conversationId }: { conversationId?: unknown } = {},
  ) => {
    if (typeof conversationId !== 'string' || !conversationId) {
      throw new Error('conversationId required');
    }
    const userId = getActiveUserId();
    if (!userId) throw new Error('no active user');
    const { insertWelcomeMessage } = await import('../features/chats');
    return insertWelcomeMessage(userId, conversationId);
  },

  /**
   * Read the resume welcome panel for an imported conversation (v1.6 three-part
   * template). Does not append a message and does not consume `needs_welcome`;
   * the renderer resolves the latest request separately when the user continues.
   */
  'chats.getWelcomePanel': async (
    { conversationId }: { conversationId?: unknown } = {},
  ) => {
    if (typeof conversationId !== 'string' || !conversationId) {
      throw new Error('conversationId required');
    }
    const userId = getActiveUserId();
    if (!userId) throw new Error('no active user');
    const { getWelcomePanel } = await import('../features/chats');
    return getWelcomePanel(userId, conversationId);
  },

  'chats.getImportedContinuationRequest': async (
    { conversationId }: { conversationId?: unknown } = {},
  ) => {
    if (typeof conversationId !== 'string' || !conversationId) throw new Error('conversationId required');
    const userId = getActiveUserId();
    if (!userId) throw new Error('no active user');
    const { getImportedContinuationRequest } = await import('../features/chats');
    return getImportedContinuationRequest(userId, conversationId);
  },

  /**
   * Mark an imported conversation's welcome as seen (clears `needs_welcome`)
   * without appending any message. Called after「带着这些继续」is confirmed.
   */
  'chats.markWelcomeSeen': async (
    { conversationId }: { conversationId?: unknown } = {},
  ) => {
    if (typeof conversationId !== 'string' || !conversationId) {
      throw new Error('conversationId required');
    }
    const userId = getActiveUserId();
    if (!userId) throw new Error('no active user');
    const { markWelcomeSeen } = await import('../features/chats');
    return markWelcomeSeen(userId, conversationId);
  },

  /**
   * Template-based handoff reply for an IMPORTED conversation only. When the
   * user sends a pure handoff/continue prompt ("继续这项工作", "现在做到哪里…"),
   * we answer from real CogSeed data. A user request carried by the same turn
   * becomes the execution target. Appends the three-part template as a
   * commander reply and returns the text. Normal conversations are rejected
   * (`not_imported`) so a handoff phrase there still reaches the model.
   */
  'chats.handoffWelcomeReply': async (
    { conversationId, text }: { conversationId?: unknown; text?: unknown } = {},
  ) => {
    if (typeof conversationId !== 'string' || !conversationId) {
      throw new Error('conversationId required');
    }
    const userId = getActiveUserId();
    if (!userId) throw new Error('no active user');
    const { handoffWelcomeReply } = await import('../features/chats');
    return handoffWelcomeReply(userId, conversationId, typeof text === 'string' ? text : undefined);
  },

  /**
   * Validate the pending welcome for an imported conversation. Writes no
   * message (no fabricated user turn); the renderer then calls
   * `chats.handoffWelcomeReply`, which appends the commander welcome and
   * clears `needs_welcome`.
   */
  'chats.beginWelcome': async ({ conversationId }: { conversationId?: unknown } = {}) => {
    if (typeof conversationId !== 'string' || !conversationId) {
      throw new Error('conversationId required');
    }
    const userId = getActiveUserId();
    if (!userId) throw new Error('no active user');
    const { beginWelcome } = await import('../features/chats');
    return beginWelcome(userId, conversationId);
  },

  /**
   * Read a spilled CLI tool_result file. The renderer's click-to-expand
   * UI calls this with the `outputPath` it received on a `tool-event
   * phase:'result'` event.
   *
   * Hard constraints:
   *   - Path MUST resolve under the active uid's
   *     `<uid>/local/tool-results/` directory. Symlink-traversal is
   *     blocked by realpath-comparing against the canonical root, so a
   *     compromised CLI can't trick the renderer into reading
   *     arbitrary files.
   *   - Read is byte-capped (256 KB inline); larger files truncate
   *     and set `truncated: true`. The shell.openPath path for "open
   *     in editor" is a separate IPC, not added in this round.
   *
   * Returns `{ok:true, content, truncated}` or `{ok:false, error}`;
   * never throws across the IPC boundary so a UI bug can't crash the
   * renderer.
   */
  /** Renderer answer to a `bridge:permission` push event. Unknown /
   *  already-timed-out request ids return handled:false (the dialog was
   *  stale); validation is shape-only — the verdict semantics live in
   *  features/local_agents/bridge_permissions.ts. */
  'bridge.permission_response': async (
    payload: { request_id?: unknown; allow?: unknown; always?: unknown },
  ) => {
    if (typeof payload?.request_id !== 'string' || !payload.request_id) throw new Error('invalid request_id');
    if (typeof payload?.allow !== 'boolean') throw new Error('invalid allow flag');
    const handled = bridgePermissions.respond(getActiveUserId(), payload.request_id, payload.allow, payload?.always === true);
    return { handled };
  },

  /** Renderer answer to a `local-agents:launch-confirm` push event (external
   *  CLI agent first-launch gate). Unknown / already-timed-out request ids
   *  return handled:false (stale dialog). Verdict semantics live in
   *  features/local_agents/launch_confirm.ts. */
  'local-agents.launch_confirm_response': async (
    payload: { request_id?: unknown; allow?: unknown; always?: unknown },
  ) => {
    if (typeof payload?.request_id !== 'string' || !payload.request_id) throw new Error('invalid request_id');
    if (typeof payload?.allow !== 'boolean') throw new Error('invalid allow flag');
    const handled = launchConfirm.respond(getActiveUserId(), payload.request_id, payload.allow, payload?.always === true);
    return { handled };
  },

  /** Renderer answer to a `bash:permission` push event (sensitive approval modes).
   *  `decision` ∈ allow_once | allow_run | deny. Unknown / timed-out ids
   *  return handled:false (stale dialog). Verdict semantics live in
   *  model/core-agent/bash-permissions.ts. */
  'bash.permission_response': async (
    payload: { request_id?: unknown; decision?: unknown; previousMode?: unknown; mode?: unknown },
  ) => {
    if (typeof payload?.request_id !== 'string' || !payload.request_id) throw new Error('invalid request_id');
    const d = payload.decision;
    if (d !== 'allow_once' && d !== 'allow_run' && d !== 'deny') throw new Error('invalid decision');
    const handled = bashPermissions.respond(payload.request_id, d,
      payload.previousMode === undefined && payload.mode === undefined
        ? undefined : () => applyPromptMode(payload.previousMode, payload.mode));
    return { handled };
  },

  'interactiveCli.list': async (_payload: unknown, ctx: { userId: string }) => {
    return { sessions: listInteractiveCliSessions(ctx.userId) };
  },

  'interactiveCli.read': async (
    payload: { session_id?: unknown },
    ctx: { userId: string },
  ) => {
    if (typeof payload?.session_id !== 'string' || !payload.session_id) throw new Error('invalid session_id');
    return { session: readInteractiveCliSession(ctx.userId, payload.session_id) };
  },

  'interactiveCli.send': async (
    payload: { session_id?: unknown; input?: unknown; add_newline?: unknown; sensitive?: unknown },
    ctx: { userId: string },
  ) => {
    if (typeof payload?.session_id !== 'string' || !payload.session_id) throw new Error('invalid session_id');
    const text = typeof payload.input === 'string' ? payload.input : '';
    const session = sendInteractiveCliInput(ctx.userId, payload.session_id, text, {
      addNewline: payload.add_newline !== false,
      sensitive: payload.sensitive === true,
    });
    return { session };
  },

  'interactiveCli.close': async (
    payload: { session_id?: unknown },
    ctx: { userId: string },
  ) => {
    if (typeof payload?.session_id !== 'string' || !payload.session_id) throw new Error('invalid session_id');
    return { session: closeInteractiveCliSession(ctx.userId, payload.session_id) };
  },

  // ── Integrated terminal (real PTY via node-pty) ──────────────────────────
  // The renderer opens/writes/resizes/closes a real shell session. Output is
  // streamed back over the `terminal.stream` stream channel (see ipc/index.ts).
  'terminal.create': async (
    payload: { cwd?: unknown; cid?: unknown; cols?: unknown; rows?: unknown },
    ctx: { userId: string },
  ) => {
    const cid = typeof payload?.cid === 'string' && payload.cid ? payload.cid : undefined;
    let requestedCwd = typeof payload?.cwd === 'string' && payload.cwd ? payload.cwd : undefined;
    let allowedRoots: string[] = [];
    if (cid) {
      const { getConversationWorkspacePath } = await import('../features/group_chat/conv_workspace');
      const workspace = await getConversationWorkspacePath(ctx.userId, cid);
      allowedRoots = [workspace];
      if (!requestedCwd) requestedCwd = workspace;
    }
    const session = startTerminalSession({
      uid: ctx.userId,
      cwd: requestedCwd,
      allowedRoots,
      cols: typeof payload?.cols === 'number' ? payload.cols : undefined,
      rows: typeof payload?.rows === 'number' ? payload.rows : undefined,
    });
    return { session };
  },

  'terminal.write': async (
    payload: { session_id?: unknown; data?: unknown },
    ctx: { userId: string },
  ) => {
    if (typeof payload?.session_id !== 'string' || !payload.session_id) throw new Error('invalid session_id');
    writeTerminalInput(ctx.userId, payload.session_id, typeof payload.data === 'string' ? payload.data : '');
    return { ok: true as const };
  },

  'terminal.resize': async (
    payload: { session_id?: unknown; cols?: unknown; rows?: unknown },
    ctx: { userId: string },
  ) => {
    if (typeof payload?.session_id !== 'string' || !payload.session_id) throw new Error('invalid session_id');
    const cols = typeof payload.cols === 'number' ? payload.cols : 80;
    const rows = typeof payload.rows === 'number' ? payload.rows : 24;
    return { session: resizeTerminal(ctx.userId, payload.session_id, cols, rows) };
  },

  'terminal.close': async (
    payload: { session_id?: unknown },
    ctx: { userId: string },
  ) => {
    if (typeof payload?.session_id !== 'string' || !payload.session_id) throw new Error('invalid session_id');
    return { session: closeTerminalSession(ctx.userId, payload.session_id) };
  },

  'terminal.list': async (_payload: unknown, ctx: { userId: string }) => {
    return { sessions: listTerminalSessions(ctx.userId) };
  },

  'localAgents.readToolResult': async ({ path: filePath }: { path?: unknown }) => {
    if (typeof filePath !== 'string' || !filePath) {
      return { ok: false as const, error: 'invalid path' };
    }
    const uid = (() => {
      try { return getActiveUserId(); }
      catch { return ''; }
    })();
    if (!uid) return { ok: false as const, error: 'no active user' };
    const rootDir = userToolResultsDir(uid);
    // Resolve both sides via realpath when they exist, then compare.
    // The renderer-supplied path may legitimately not exist anymore
    // (sweep ran, tool-result evicted) — handle ENOENT cleanly.
    let resolved: string;
    try {
      resolved = fs.realpathSync(filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return { ok: false as const, error: 'file no longer exists' };
      return { ok: false as const, error: `cannot resolve path: ${(err as Error).message}` };
    }
    let rootResolved: string;
    try { rootResolved = fs.realpathSync(rootDir); }
    catch { return { ok: false as const, error: 'tool-results dir not found' }; }
    const rel = path.relative(rootResolved, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      log.warn('readToolResult rejected out-of-scope path', { filePath, uid });
      return { ok: false as const, error: 'path is outside tool-results scope' };
    }
    try {
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) return { ok: false as const, error: 'not a regular file' };
      const total = stat.size;
      if (total <= READ_TOOL_RESULT_MAX_BYTES) {
        const content = fs.readFileSync(resolved, 'utf8');
        return { ok: true as const, content, truncated: false };
      }
      // Oversized — read head only. Buffer-level slice avoids loading
      // the whole file into memory.
      const fd = fs.openSync(resolved, 'r');
      try {
        const buf = Buffer.alloc(READ_TOOL_RESULT_MAX_BYTES);
        fs.readSync(fd, buf, 0, READ_TOOL_RESULT_MAX_BYTES, 0);
        return { ok: true as const, content: buf.toString('utf8'), truncated: true };
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      return { ok: false as const, error: (err as Error).message };
    }
  },
};
