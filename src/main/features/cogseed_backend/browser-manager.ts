import * as fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';

import type { CogSeedTaskRecord } from './types';
import { cogseedRuntimeSessionToolResultsDir } from '../../paths';
import { isPathAllowed } from '../../util/path-sandbox';
import type { CogSeedHostToolResult, CogSeedHostToolScope } from './office-adapter';
import { cogseedCapabilityArtifactRegistry, type CogSeedCapabilityArtifactRegistry } from './capability-artifact-lifecycle';

interface BrowserImageLike { toPNG(): Buffer }
interface BrowserWebContentsLike {
  getURL(): string;
  executeJavaScript(script: string, userGesture?: boolean): Promise<any>;
  executeJavaScriptInIsolatedWorld?(world: number, scripts: {code: string}[]): Promise<unknown>;
  capturePage(): Promise<BrowserImageLike>;
  setWindowOpenHandler?(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void;
  on?(event: string, handler: (...args: any[]) => void): void;
  stop?(): void;
  session?: { webRequest?: { onBeforeRequest(filter: { urls: string[] }, listener: (details: { url: string }, callback: (response: { cancel: boolean }) => void) => void): void } };
}
export interface CogSeedBrowserWindowLike {
  loadURL(url: string): Promise<unknown>;
  getTitle?(): string;
  webContents: BrowserWebContentsLike;
  isDestroyed(): boolean;
  destroy(): void;
  show?(): void;
  showInactive?(): void;
  hide?(): void;
  setEnabled?(enabled: boolean): void;
  on?(event: 'closed', listener: () => void): void;
}
export interface CogSeedBrowserWindowOptions {
  show: false;
  webPreferences: { nodeIntegration: false; contextIsolation: true; sandbox: true; partition: string };
}

export interface CogSeedBrowserManagerDeps {
  createWindow?: (options: CogSeedBrowserWindowOptions) => CogSeedBrowserWindowLike | Promise<CogSeedBrowserWindowLike>;
  artifactRegistry?: CogSeedCapabilityArtifactRegistry;
}

export type BrowserView = { phase: 'running' | 'waiting' | 'manual' | 'expired'; site: string; version: string };
type BrowserOwner = Pick<CogSeedTaskRecord, 'ownerId' | 'runtimeSessionId' | 'requestId' | 'lastResumeRequestId' | 'status' | 'errorCode' | 'taskId'>;
export const BROWSER_WAIT = 'browser_verification_required';
const needsHuman = () => fail('E_BROWSER_WAF_USER_ACTION_REQUIRED', 'Pause for manual verification. Do not request credentials or retry the action.');
interface BrowserSession {
  window: CogSeedBrowserWindowLike;
  refs: Map<number, { tag: string; role?: string }>;
  requestId: string;
  phase: 'running' | 'waiting' | 'manual' | 'checking';
  version: string;
  returned?: boolean;
  detach?: () => void;
  onWindowClosed?: () => void;
  ownedArtifacts: Set<string>;
}

export interface CogSeedBrowserManager {
  open(scope: CogSeedHostToolScope, url: string, opts?: { signal?: AbortSignal | null }): Promise<CogSeedHostToolResult>;
  snapshot(scope: CogSeedHostToolScope, maxChars?: number): Promise<CogSeedHostToolResult>;
  click(scope: CogSeedHostToolScope, ref: number, beforeAction?: () => Promise<void>): Promise<CogSeedHostToolResult>;
  type(scope: CogSeedHostToolScope, ref: number, text: string, submit?: boolean, beforeAction?: () => Promise<void>): Promise<CogSeedHostToolResult>;
  screenshot(scope: CogSeedHostToolScope, outputPath?: string, beforeAction?: () => Promise<void>): Promise<CogSeedHostToolResult>;
  view(task: BrowserOwner): BrowserView | undefined;
  hasOwned(task: BrowserOwner): boolean;
  present(task: BrowserOwner, version: string, manual: boolean, onWindowClosed?: () => void): void;
  closeOwned(task: BrowserOwner): Promise<void>;
  handBack(task: BrowserOwner, version: string, nextRequestId: string): Promise<{ current(): boolean; accept(): void; rollback(): void }>;
  settle(userId: string, runtimeSessionId: string, requestId: string, waiting: boolean): Promise<void>;
  dispose(userId: string, runtimeSessionId: string): Promise<void>;
  disposeAll(): Promise<void>;
}

const WAF_RE = /cf-browser-verification|__cf_chl|attention required|just a moment|verify (?:you are|you're)(?: a)? human|安全验证|人机验证|访问验证/i;
// Run outside the site's JS context. Only a boolean crosses this boundary.
const CHALLENGE = `(() => {
  const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  return [...document.querySelectorAll('input[type=password],input[autocomplete=one-time-code],input[autocomplete^="cc-"],iframe[src*="captcha"],input[name*="captcha" i]')].some(visible)
    || /${WAF_RE.source}/i.test(document.title + ' ' + (document.body?.innerText || '').slice(0, 2000));
})()`;

const MAX_SNAPSHOT_CHARS = 50_000;
const MAX_TYPE_CHARS = 20_000;

function key(userId: string, runtimeSessionId: string) { return `${userId}\0${runtimeSessionId}`; }
function fail(code: string, message: string): CogSeedHostToolResult { return { content: `[${code}] ${message}`, isError: true }; }

export function publicUrl(raw: string): URL | null {
  let parsed: URL;
  try { parsed = new URL(raw); } catch { return null; }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$|\.$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '::1' || host === '0.0.0.0') return null;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)?.slice(1).map(Number);
  if (v4 && (v4.some((n) => n > 255) || v4[0] === 10 || v4[0] === 127 || v4[0] === 0 || (v4[0] === 169 && v4[1] === 254) || (v4[0] === 172 && v4[1] >= 16 && v4[1] <= 31) || (v4[0] === 192 && v4[1] === 168))) return null;
  if (host.includes(':') && (/^(?:fc|fd|fe8|fe9|fea|feb|::ffff:)/i.test(host) || host === '::')) return null;
  return parsed;
}

/** Pure admission shared with history receipts; does not create a browser. */
export function browserScreenshotPathAllowed(rawOutput: string | undefined, scope: CogSeedHostToolScope): boolean {
  if (!rawOutput) return true; // Session-owned default output, never a caller path.
  const output = path.resolve(scope.workingDir ?? '.', rawOutput);
  return scope.writableRoots.length > 0 && isPathAllowed(output, scope.writableRoots);
}

const SNAPSHOT_SCRIPT = String.raw`(() => {
  const __MATE_BROWSER_SNAPSHOT__ = true;
  const visible = (el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.visibility !== 'hidden' && s.display !== 'none' && r.width > 0 && r.height > 0; };
  const candidates = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],[contenteditable="true"]')).filter(visible).slice(0, 300);
  const elements = candidates.map((el, index) => { const ref = index + 1; el.setAttribute('data-cogseed-ref', String(ref)); return { ref, tag: el.tagName.toLowerCase(), role: el.getAttribute('role') || undefined, label: (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || '').trim().slice(0, 500), type: (el.getAttribute('type') || '').toLowerCase(), value: '' }; });
  return { url: location.href, title: document.title, text: (document.body?.innerText || '').slice(0, 50000), elements };
})()`;

function park(state: BrowserSession) {
  if (state.phase === 'running') {
    state.refs.clear();
    state.phase = 'waiting';
    state.version = randomUUID();
    state.window.hide?.();
  }
  return needsHuman();
}

async function challenge(state: BrowserSession) {
  if (state.phase !== 'running') return true;
  const contents = state.window.webContents;
  if (!contents.executeJavaScriptInIsolatedWorld) return false;
  const blocked = await contents.executeJavaScriptInIsolatedWorld(999, [{ code: CHALLENGE }]);
  return blocked !== false || state.phase !== 'running';
}

async function registerScreenshot(artifactRegistry: CogSeedCapabilityArtifactRegistry, scope: CogSeedHostToolScope, output: string, owned: boolean): Promise<string> {
  const artifactId = `browser-screenshot-${randomUUID()}`;
  await artifactRegistry.register(
    { userId: scope.userId, runtimeSessionId: scope.runtimeSessionId },
    { kind: 'browser-screenshot', path: output, owned },
  ).catch(() => undefined);
  return artifactId;
}

async function createBrowserWindow(options: CogSeedBrowserWindowOptions) {
  const electron = await import('electron');
  const win = new electron.BrowserWindow(options);
  win.webContents.session.setPermissionRequestHandler((_sender, _permission, answer) => answer(false));
  win.webContents.session.setPermissionCheckHandler(() => false);
  win.webContents.session.on('will-download', event => event.preventDefault());
  return win as unknown as CogSeedBrowserWindowLike;
}

async function navigateBrowser(
  state: BrowserSession,
  url: URL,
  signal: AbortSignal | null | undefined,
  isCurrent: () => boolean,
): Promise<CogSeedHostToolResult> {
  state.refs.clear();
  const contents = state.window.webContents;
  const onAbort = () => contents.stop?.();
  signal?.addEventListener('abort', onAbort, { once: true });
  try { await state.window.loadURL(url.toString()); }
  finally { signal?.removeEventListener('abort', onAbort); }
  if (signal?.aborted || !isCurrent()) return fail('E_BROWSER_ABORTED', 'browser navigation aborted');
  const finalUrl = state.window.webContents.getURL();
  if (!publicUrl(finalUrl)) {
    state.window.destroy();
    return fail('E_BROWSER_URL', 'navigation left the public HTTP/HTTPS scope');
  }
  const blocked = await challenge(state);
  if (signal?.aborted || !isCurrent()) return fail('E_BROWSER_ABORTED', 'browser session closed');
  if (blocked) return park(state);
  return { content: JSON.stringify({ url: state.returned ? publicUrl(finalUrl)?.origin : finalUrl, title: state.window.getTitle?.() ?? '' }) };
}

export function createCogSeedBrowserManager(deps: CogSeedBrowserManagerDeps = {}): CogSeedBrowserManager {
  const sessions = new Map<string, BrowserSession>();
  // Window creation is asynchronous. Cancellation can arrive before there
  // is a session to destroy, including during a restart of the same task.
  const opening = new Map<string, { requestId: string }>();
  const createWindow = deps.createWindow ?? createBrowserWindow;
  const artifactRegistry = deps.artifactRegistry ?? cogseedCapabilityArtifactRegistry;

  async function ensure(scope: CogSeedHostToolScope) {
    const id = key(scope.userId, scope.runtimeSessionId);
    const existing = sessions.get(id);
    if (existing && !existing.window.isDestroyed()) {
      if (existing.requestId !== scope.requestId) throw new Error('browser belongs to a different request');
      return existing;
    }
    if (opening.has(id)) throw new Error('browser session is opening');
    const attempt = { requestId: scope.requestId };
    opening.set(id, attempt);
    const isCurrent = () => opening.get(id) === attempt;
    try {
      return await ensureBrowserSession({ sessions, deps, createWindow, manager, scope, isCurrent });
    } finally {
      if (isCurrent()) opening.delete(id);
    }
  }

  function current(scope: CogSeedHostToolScope): BrowserSession | undefined {
    const state = sessions.get(key(scope.userId, scope.runtimeSessionId));
    return state && state.requestId === scope.requestId && !state.window.isDestroyed() ? state : undefined;
  }

  function owner(task: BrowserOwner) {
    return current({ userId: task.ownerId, runtimeSessionId: task.runtimeSessionId,
      requestId: task.lastResumeRequestId ?? task.requestId, writableRoots: [], readOnlyRoots: [] });
  }
  function view(task: BrowserOwner): BrowserView | undefined {
    if (task.status !== 'running' && task.status !== 'waiting_user') return;
    const state = owner(task);
    const waiting = task.status === 'waiting_user' && task.errorCode === BROWSER_WAIT;
    if (!state && waiting) return { phase: 'expired', site: '', version: task.lastResumeRequestId ?? task.requestId };
    if (!state || (waiting ? state.phase === 'running' : task.status !== 'running' || state.phase !== 'running')) return;
    const site = publicUrl(state.window.webContents.getURL())?.origin;
    if (!site) return;
    return { phase: state.phase === 'checking' ? 'manual' : state.phase, site, version: state.version };
  }

  // The visible view is status- and URL-dependent. Ownership also spans
  // window creation and the interval between task completion and disposal.
  function hasOwned(task: BrowserOwner): boolean {
    const pending = opening.get(key(task.ownerId, task.runtimeSessionId));
    return (pending !== undefined && pending.requestId === (task.lastResumeRequestId ?? task.requestId)) || Boolean(owner(task));
  }

  const manager: CogSeedBrowserManager = {
    view,
    hasOwned,
    async closeOwned(task) {
      if (hasOwned(task)) {
        await manager.dispose(task.ownerId, task.runtimeSessionId);
      }
    },
    present(task, version, manual, onWindowClosed) {
      const state = owner(task);
      if (!state || view(task)?.version !== version || state.phase === 'checking'
        || manual !== (state.phase !== 'running')) throw new Error('browser state changed');
      if (manual) {
        state.onWindowClosed = onWindowClosed;
        state.phase = 'manual';
        state.window.setEnabled?.(true);
        state.window.show?.();
      } else {
        state.window.setEnabled?.(false);
        state.window.showInactive?.();
      }
    },
    async handBack(task, version, nextRequestId) {
      const state = owner(task);
      if (!state || state.phase !== 'manual' || view(task)?.version !== version) throw new Error('browser state changed');
      state.phase = 'checking';
      state.window.setEnabled?.(false);
      let accepted = false;
      const current = () => owner(task) === state && state.phase === 'checking' && state.version === version;
      const rollback = () => {
        if (current()) {
          state.phase = 'manual';
          state.window.setEnabled?.(true);
          state.window.show?.();
        }
      };
      try {
        const contents = state.window.webContents;
        const url = contents.getURL();
        if (await contents.executeJavaScriptInIsolatedWorld?.(999, [{ code: CHALLENGE }]) !== false
          || !current() || url !== contents.getURL()) throw new Error('browser verification incomplete');
        state.window.hide?.();
        return { current: () => accepted || current(), rollback, accept() {
          if (!current()) throw new Error('browser state changed');
          state.requestId = nextRequestId;
          state.onWindowClosed = undefined;
          state.phase = 'running';
          state.returned = true;
          state.version = randomUUID();
          state.refs.clear();
          accepted = true;
        } };
      } catch (error) { rollback(); throw error; }
    },
    async settle(userId, runtimeSessionId, requestId, waiting) {
      const id = key(userId, runtimeSessionId);
      const state = sessions.get(id);
      const pending = opening.get(id);
      if (pending && pending.requestId !== requestId) return;
      if (state && (state.requestId !== requestId || (waiting && state.phase !== 'running'))) return;
      await manager.dispose(userId, runtimeSessionId);
    },
    async open(scope, rawUrl, opts = {}) {
      const url = typeof rawUrl === 'string' ? publicUrl(rawUrl) : null;
      if (!url) return fail('E_BROWSER_URL', 'only public HTTP/HTTPS URLs without credentials are allowed');
      if (opts.signal?.aborted) return fail('E_BROWSER_ABORTED', 'browser navigation aborted');
      let state: BrowserSession | undefined;
      try {
        state = await ensure(scope);
        if (current(scope) !== state) return fail('E_BROWSER_ABORTED', 'browser session closed');
        if (state.phase !== 'running') return needsHuman();
        if (opts.signal?.aborted) {
          await manager.dispose(scope.userId, scope.runtimeSessionId);
          return fail('E_BROWSER_ABORTED', 'browser navigation aborted');
        }
        return await navigateBrowser(state, url, opts.signal, () => current(scope) === state);
      } catch (cause) {
        if (opts.signal?.aborted || (state && current(scope) !== state)) return fail('E_BROWSER_ABORTED', 'browser session closed');
        return fail('E_BROWSER_NAVIGATION', cause instanceof Error ? cause.message : String(cause));
      }
    },
    async snapshot(scope, maxChars = MAX_SNAPSHOT_CHARS) {
      const state = current(scope);
      if (!state) return fail('E_BROWSER_SESSION', 'open a page before taking a snapshot');
      try {
        if (await challenge(state)) return park(state);
        const value = await state.window.webContents.executeJavaScript(SNAPSHOT_SCRIPT, true);
        const limit = Math.max(1, Math.min(Math.floor(maxChars || MAX_SNAPSHOT_CHARS), MAX_SNAPSHOT_CHARS));
        const text = String(value?.text || '').slice(0, limit);
        const title = String(value?.title || '').slice(0, 1_000);
        if (WAF_RE.test(`${title}\n${text}`)) {
          return park(state);
        }
        const elements = Array.isArray(value?.elements) ? value.elements.slice(0, 300).map((item: any) => ({
          ref: Number(item.ref), tag: String(item.tag || '').slice(0, 40), role: item.role ? String(item.role).slice(0, 80) : undefined,
          label: String(item.label || '').slice(0, 500), type: item.type ? String(item.type).slice(0, 40).toLowerCase() : undefined, value: '',
        })).filter((item: any) => Number.isInteger(item.ref) && item.ref > 0) : [];
        state.refs = new Map(elements.map((item: any) => [item.ref, { tag: item.tag, role: item.role }]));
        return { content: JSON.stringify({ url: state.returned ? publicUrl(state.window.webContents.getURL())?.origin : String(value?.url || state.window.webContents.getURL()), title, text, elements }) };
      } catch (cause) { return fail('E_BROWSER_SNAPSHOT', cause instanceof Error ? cause.message : String(cause)); }
    },
    async click(scope, ref, beforeAction) {
      const state = current(scope); if (!state) return fail('E_BROWSER_SESSION', 'open a page before clicking');
      if (state.phase !== 'running') return needsHuman();
      if (!Number.isInteger(ref) || !state.refs.has(ref)) return fail('E_BROWSER_REF', 'ref is not present in the latest snapshot');
      try {
        await beforeAction?.();
        if (await challenge(state)) return park(state);
        const result = await state.window.webContents.executeJavaScript(`(() => { const el = document.querySelector('[data-cogseed-ref="${ref}"]'); if (!el) return {ok:false}; el.click(); return {ok:true,url:location.href,title:document.title}; })()`, true);
        state.refs.clear();
        const finalUrl = String(result?.url || state.window.webContents.getURL());
        if (!publicUrl(finalUrl)) {
          state.window.destroy();
          return fail('E_BROWSER_URL', 'navigation left the public HTTP/HTTPS scope');
        }
        if (await challenge(state)) return park(state);
        return result?.ok ? { content: JSON.stringify({ ...result, url: state.returned ? publicUrl(finalUrl)?.origin : finalUrl }) } : fail('E_BROWSER_REF', 'element is no longer available');
      } catch (cause) { return fail('E_BROWSER_CLICK', cause instanceof Error ? cause.message : String(cause)); }
    },
    async type(scope, ref, text, submit = false, beforeAction) {
      const state = current(scope); if (!state) return fail('E_BROWSER_SESSION', 'open a page before typing');
      if (state.phase !== 'running') return needsHuman();
      const meta = state.refs.get(ref);
      if (!Number.isInteger(ref) || !meta || !['input', 'textarea'].includes(meta.tag) && meta.role !== 'textbox') return fail('E_BROWSER_REF', 'ref is not a text input from the latest snapshot');
      if (typeof text !== 'string' || text.length > MAX_TYPE_CHARS) return fail('E_BROWSER_INPUT', `text must be at most ${MAX_TYPE_CHARS} characters`);
      try {
        const encoded = JSON.stringify(text); const submitFlag = submit ? 'true' : 'false';
        await beforeAction?.();
        if (await challenge(state)) return park(state);
        const result = await state.window.webContents.executeJavaScript(`(() => { const el = document.querySelector('[data-cogseed-ref="${ref}"]'); if (!el) return {ok:false}; const value=${encoded}; el.focus(); if ('value' in el) el.value=value; else el.textContent=value; el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); if (${submitFlag}) { el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true})); if (el.form?.requestSubmit) el.form.requestSubmit(); } return {ok:true,url:location.href,title:document.title}; })()`, true);
        if (!result?.ok) return fail('E_BROWSER_REF', 'element is no longer available');
        const finalUrl = String(result?.url || state.window.webContents.getURL());
        if (!publicUrl(finalUrl)) {
          state.refs.clear();
          state.window.destroy();
          return fail('E_BROWSER_URL', 'navigation left the public HTTP/HTTPS scope');
        }
        if (await challenge(state)) return park(state);
        return { content: JSON.stringify({ ...result, url: state.returned ? publicUrl(finalUrl)?.origin : finalUrl }) };
      } catch (cause) { return fail('E_BROWSER_TYPE', cause instanceof Error ? cause.message : String(cause)); }
    },
    async screenshot(scope, rawOutput, beforeAction) {
      const state = current(scope); if (!state) return fail('E_BROWSER_SESSION', 'open a page before taking a screenshot');
      if (state.phase !== 'running') return needsHuman();
      const output = rawOutput ? path.resolve(scope.workingDir ?? '.', rawOutput) : path.join(cogseedRuntimeSessionToolResultsDir(scope.userId, scope.runtimeSessionId), `browser-${Date.now().toString(36)}.png`);
      if (!browserScreenshotPathAllowed(rawOutput, scope)) return fail('E_PATH_OUT_OF_SCOPE', 'browser screenshot path is outside writable Runtime roots');
      if (path.extname(output).toLowerCase() !== '.png') return fail('E_BROWSER_INPUT', 'browser screenshot output must be .png');
      try {
        await beforeAction?.();
        if (await challenge(state)) return park(state);
        const image = await state.window.webContents.capturePage();
        await beforeAction?.();
        if (await challenge(state)) return park(state);
        fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, image.toPNG());
        const artifactId = await registerScreenshot(artifactRegistry, scope, output, !rawOutput);
        if (!rawOutput) state.ownedArtifacts.add(output);
        return { content: JSON.stringify({ path: output, bytes: fs.statSync(output).size, artifactId }) };
      } catch (cause) { return fail('E_BROWSER_SCREENSHOT', cause instanceof Error ? cause.message : String(cause)); }
    },
    async dispose(userId, runtimeSessionId) {
      const scope = { userId, runtimeSessionId };
      const id = key(userId, runtimeSessionId); const state = sessions.get(id); sessions.delete(id);
      opening.delete(id);
      state?.detach?.();
      if (state && !state.window.isDestroyed()) state.window.destroy();
      if (state) for (const file of state.ownedArtifacts) { try { fs.rmSync(file, { force: true }); } catch {} }
      await artifactRegistry.cleanup(scope).catch(() => undefined);
    },
    async disposeAll() {
      opening.clear();
      for (const [id, state] of sessions) { sessions.delete(id); state.detach?.(); if (!state.window.isDestroyed()) state.window.destroy(); for (const file of state.ownedArtifacts) { try { fs.rmSync(file, { force: true }); } catch {} } }
    },
  };
  return manager;
}

async function ensureBrowserSession({ sessions, deps, createWindow, manager, scope, isCurrent }: {
  sessions: Map<string, BrowserSession>;
  deps: CogSeedBrowserManagerDeps;
  createWindow: (options: CogSeedBrowserWindowOptions) => CogSeedBrowserWindowLike | Promise<CogSeedBrowserWindowLike>;
  manager: CogSeedBrowserManager;
  scope: CogSeedHostToolScope;
  isCurrent: () => boolean;
}): Promise<BrowserSession> {
  const id = key(scope.userId, scope.runtimeSessionId);
  const users = deps.createWindow ? undefined : await import('../users');
  if (!isCurrent()) throw new Error('browser session closed');
  const activation = users?.activeUserSignal();
  if (users && users.getActiveUserId() !== scope.userId) throw new Error('browser account changed');
  const partition = `cogseed-runtime-${createHash('sha256').update(id + '\0' + randomUUID()).digest('hex').slice(0, 32)}`;
  const window = await createWindow({ show: false, webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, partition } });
  if (!isCurrent()) {
    if (!window.isDestroyed()) window.destroy();
    throw new Error('browser session closed');
  }
  const state: BrowserSession = { window, requestId: scope.requestId, phase: 'running', version: randomUUID(), refs: new Map(), ownedArtifacts: new Set() };
  // Closing a window invalidates its page. The persisted wait remains
  // resumable through the explicit reopen action, including after restart.
  if (activation) {
    if (activation.aborted) { window.destroy(); throw new Error('browser account changed'); }
    const end = () => { if (sessions.get(id) === state) void manager.dispose(scope.userId, scope.runtimeSessionId); };
    activation.addEventListener('abort', end, { once: true });
    state.detach = () => activation.removeEventListener('abort', end);
  }
  window.on?.('closed', () => {
    state.detach?.();
    if (sessions.get(id) === state && state.phase !== 'running') {
      void manager.dispose(scope.userId, scope.runtimeSessionId);
      state.onWindowClosed?.();
    }
  });
  window.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
  window.webContents.session?.webRequest?.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => callback({ cancel: !publicUrl(details.url) }));
  const blockUnsafeNavigation = (event: { preventDefault?: () => void }, url: string) => { if (!publicUrl(url)) event.preventDefault?.(); };
  window.webContents.on?.('will-navigate', blockUnsafeNavigation);
  window.webContents.on?.('will-redirect', blockUnsafeNavigation);
  sessions.set(id, state);
  return state;
}

export const cogseedBrowserManager = createCogSeedBrowserManager();
