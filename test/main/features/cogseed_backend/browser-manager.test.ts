import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createCogSeedBrowserManager } from '../../../../src/main/features/cogseed_backend/browser-manager';
import { requestsBrowserTask } from '../../../../src/main/features/cogseed_backend/browser-intent';

describe('browser task routing', () => {
  it.each(['请用浏览器打开：https://example.org 并核对说明。', 'Open in browser https://example.org',
    'ブラウザで開く https://example.org', 'Abrir no navegador https://example.org'])('accepts an explicit public request %s', text => {
    expect(requestsBrowserTask(text)).toBe(true);
  });
  it.each(['比较 https://example.org 和另一个站点', '“用浏览器打开 https://example.org”', '请解释用浏览器打开 https://example.org',
    '用浏览器打开 file:///example', '用浏览器打开 https://user@example.org', '用浏览器打开 http://localhost.:8080',
    '用浏览器打开 http://[::ffff:127.0.0.1]', '用浏览器打开 http://192.168.1.1', '用浏览器打开'])('keeps unrelated or unsupported input out of browser routing %s', text => {
    expect(requestsBrowserTask(text)).toBe(false);
  });
});

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const scope = (root?: string) => ({ userId: 'browser-user', requestId: 'req-browser', runtimeSessionId: 'mruntime-browser', readOnlyRoots: root ? [root] : [], writableRoots: root ? [root] : [], workingDir: root });

function harness() {
  const scripts: string[] = [];
  const win: any = {
    url: 'about:blank', destroyed: false,
    async loadURL(url: string) { win.url = url; },
    getTitle: () => 'Example',
    webContents: {
      getURL: () => win.url,
      executeJavaScript: vi.fn(async (script: string) => {
        scripts.push(script);
        if (script.includes('__MATE_BROWSER_SNAPSHOT__')) return { url: win.url, title: 'Example', text: 'Hello', elements: [{ ref: 1, tag: 'button', role: 'button', label: 'Go' }, { ref: 2, tag: 'input', role: 'textbox', label: 'Name', value: 'TEST-OTP' }, { ref: 3, tag: 'input', role: 'textbox', type: 'password', label: 'Password', value: 'secret' }] };
        return { ok: true, url: win.url, title: 'Example' };
      }),
      capturePage: vi.fn(async () => ({ toPNG: () => Buffer.from('png') })),
      session: { webRequest: { onBeforeRequest: vi.fn() } },
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      stop: vi.fn(),
    },
    isDestroyed: () => win.destroyed,
    destroy: vi.fn(() => { win.destroyed = true; }),
  };
  const createWindow = vi.fn(() => win);
  return { manager: createCogSeedBrowserManager({ createWindow }), createWindow, win, scripts };
}

describe('CogSeed browser manager', () => {
  it('creates a sandboxed hidden session and rejects unsafe URLs', async () => {
    const h = harness();
    const opened = await h.manager.open(scope(), 'https://example.com'); expect(JSON.parse(opened.content)).toMatchObject({ title: 'Example' });
    expect(h.win.webContents.session.webRequest.onBeforeRequest).toHaveBeenCalled();
    expect(h.createWindow).toHaveBeenCalledWith(expect.objectContaining({ show: false, webPreferences: expect.objectContaining({ nodeIntegration: false, contextIsolation: true, sandbox: true }) }));
    await expect(h.manager.open(scope(), 'file:///etc/passwd')).resolves.toMatchObject({ isError: true, content: expect.stringContaining('E_BROWSER_URL') });
    await expect(h.manager.open(scope(), 'http://127.0.0.1/private')).resolves.toMatchObject({ isError: true });
  });

  it('uses snapshot numeric refs and invalidates them after navigation', async () => {
    const h = harness(); await h.manager.open(scope(), 'https://example.com');
    const snap = await h.manager.snapshot(scope());
    const snapshot = JSON.parse(snap.content); expect(snapshot.elements).toHaveLength(3); expect(snapshot.elements[2].value).toBe('');
    const typed = await h.manager.type(scope(), 2, 'Ada', false); expect(typed.isError).toBeFalsy();
    const clicked = await h.manager.click(scope(), 1); expect(clicked.isError).toBeFalsy();
    await h.manager.open(scope(), 'https://example.org');
    await expect(h.manager.click(scope(), 1)).resolves.toMatchObject({ isError: true, content: expect.stringContaining('E_BROWSER_REF') });
  });

  it('rejects unsafe post-submit navigation when typing with submit=true', async () => {
    const h = harness();
    h.win.webContents.executeJavaScript.mockImplementation(async (script: string) => {
      if (script.includes('__MATE_BROWSER_SNAPSHOT__')) {
        return { url: h.win.url, title: 'Example', text: 'Hello', elements: [{ ref: 2, tag: 'input', role: 'textbox', label: 'Search', value: '' }] };
      }
      if (script.includes('requestSubmit')) return { ok: true, url: 'http://127.0.0.1/private', title: 'Private' };
      return { ok: true, url: h.win.url, title: 'Example' };
    });
    await h.manager.open(scope(), 'https://example.com');
    await h.manager.snapshot(scope());
    await expect(h.manager.type(scope(), 2, 'query', true)).resolves.toMatchObject({ isError: true, content: expect.stringContaining('E_BROWSER_URL') });
    expect(h.win.destroy).toHaveBeenCalled();
  });

  it('writes screenshots only under writable roots and disposes the session', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-browser-')); dirs.push(dir);
    const h = harness(); await h.manager.open(scope(dir), 'https://example.com');
    const output = path.join(dir, 'shot.png');
    const shot = await h.manager.screenshot(scope(dir), output); expect(shot.isError).toBeFalsy();
    expect(fs.readFileSync(output, 'utf8')).toBe('png');
    await expect(h.manager.screenshot(scope(dir), path.join(os.tmpdir(), 'escape.png'))).resolves.toMatchObject({ isError: true });
    await h.manager.dispose(scope(dir).userId, scope(dir).runtimeSessionId);
    expect(h.win.destroy).toHaveBeenCalled();
  });
});

describe('manual browser ownership', () => {
  const task = { ownerId: scope().userId, taskId: 'task-1', runtimeSessionId: scope().runtimeSessionId,
    requestId: scope().requestId, status: 'waiting_user' as const, errorCode: 'browser_verification_required' };
  it('discards a pending challenge when the task closes during inspection', async () => {
    const { manager, win } = harness();
    win.webContents.executeJavaScriptInIsolatedWorld = async () => {
      await manager.closeOwned(task);
      return true;
    };
    const result = await manager.open(scope(), 'https://example.com');
    expect(result.content).toContain('E_BROWSER_ABORTED');
    expect(manager.view(task)?.phase).toBe('expired');
    expect(win.destroy).toHaveBeenCalledOnce();
  });
  it('discards a window that arrives after cancellation and keeps the replacement request', async () => {
    const old = harness().win;
    const next = harness().win;
    let finishCreation!: (window: typeof old) => void;
    const deferred = new Promise<typeof old>(resolve => { finishCreation = resolve; });
    const createWindow = vi.fn().mockReturnValueOnce(deferred).mockReturnValueOnce(next);
    const manager = createCogSeedBrowserManager({ createWindow });
    const first = manager.open(scope(), 'https://example.com/old');
    expect(manager.hasOwned(task)).toBe(true);
    expect(manager.hasOwned({ ...task, ownerId: 'other-user' })).toBe(false);
    expect(manager.hasOwned({ ...task, runtimeSessionId: 'other-runtime' })).toBe(false);
    expect(manager.hasOwned({ ...task, lastResumeRequestId: 'other-request' })).toBe(false);
    expect((await manager.open(scope(), 'https://example.com/duplicate')).isError).toBe(true);
    expect(createWindow).toHaveBeenCalledOnce();
    await manager.closeOwned(task);
    const replacement = { ...scope(), requestId: 'new-request' };
    await manager.open(replacement, 'https://example.com/new');
    expect(manager.hasOwned(task)).toBe(false);
    const completed = { ...task, status: 'completed' as const, lastResumeRequestId: replacement.requestId };
    expect(manager.view(completed)).toBeUndefined();
    expect(manager.hasOwned(completed)).toBe(true);
    finishCreation(old);
    expect((await first).isError).toBe(true);
    expect(old.destroy).toHaveBeenCalledOnce();
    expect(old.url).toBe('about:blank');
    await manager.settle(task.ownerId, task.runtimeSessionId, task.requestId, false);
    expect(manager.view({ ...task, status: 'running', lastResumeRequestId: replacement.requestId }))
      .toMatchObject({ phase: 'running' });
    expect(next.url).toBe('https://example.com/new');
    await manager.disposeAll();
    expect(manager.hasOwned(completed)).toBe(false);
  });
  it('holds the same page through verification and refuses stale controls, concurrent returns and all automation', async () => {
    const { manager, win } = harness();
    const probe = win.webContents.executeJavaScriptInIsolatedWorld = vi.fn(async () => true);
    win.show = vi.fn(); win.hide = vi.fn(); win.setEnabled = vi.fn();
    const blocked = await manager.open(scope(), 'https://example.com/auth?token=PRIVATE#secret');
    expect(blocked.content).toContain('E_BROWSER_WAF_USER_ACTION_REQUIRED');
    await manager.settle(task.ownerId, task.runtimeSessionId, task.requestId, true);
    const view = manager.view(task)!;
    expect(view).toMatchObject({ phase: 'waiting', site: 'https://example.com' });
    expect(JSON.stringify(view)).not.toContain('PRIVATE');
    expect(() => manager.present({ ...task, ownerId: 'another' }, view.version, true)).toThrow();
    expect(() => manager.present(task, 'old', true)).toThrow();
    manager.present(task, view.version, true);
    expect(win.show).toHaveBeenCalledOnce();
    for (const result of await Promise.all([manager.open(scope(), 'https://other.com'), manager.snapshot(scope()),
      manager.click(scope(), 1), manager.type(scope(), 2, 'test'), manager.screenshot(scope())])) {
      expect(result.content).toContain('E_BROWSER_WAF_USER_ACTION_REQUIRED');
    }
    expect(win.webContents.executeJavaScript).not.toHaveBeenCalled();
    expect(win.webContents.capturePage).not.toHaveBeenCalled();
    await expect(manager.handBack(task, view.version, 'req-next')).rejects.toThrow(/incomplete/);
    probe.mockResolvedValue(false);
    const returning = manager.handBack(task, view.version, 'req-next');
    await expect(manager.handBack(task, view.version, 'req-duplicate')).rejects.toThrow();
    const lease = await returning;
    lease.accept();
    await manager.settle(task.ownerId, task.runtimeSessionId, task.requestId, false);
    expect(win.destroy).not.toHaveBeenCalled();
    expect((await manager.snapshot(scope())).isError).toBe(true);
    const fresh = { ...scope(), requestId: 'req-next' };
    expect((await manager.click(fresh, 1)).isError).toBe(true);
    const result = await manager.snapshot(fresh);
    expect(result.isError).toBeFalsy();
    expect(result.content).not.toContain('PRIVATE');
    expect(result.content).not.toContain('TEST-OTP');
    await manager.closeOwned(task);
    expect(win.destroy).not.toHaveBeenCalled();
    expect(() => manager.present(task, view.version, true)).toThrow();
    await manager.settle(task.ownerId, task.runtimeSessionId, fresh.requestId, false);
    expect(win.destroy).toHaveBeenCalledOnce();
  });
  it('stops at a challenge discovered after a click, discards old refs and closes on cancellation', async () => {
    const { manager, win } = harness();
    await manager.open(scope(), 'https://example.com');
    await manager.snapshot(scope());
    win.webContents.executeJavaScriptInIsolatedWorld = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    expect((await manager.click(scope(), 1)).content).toContain('E_BROWSER_WAF_USER_ACTION_REQUIRED');
    await manager.settle(task.ownerId, task.runtimeSessionId, task.requestId, false);
    expect(win.destroy).toHaveBeenCalledOnce();
    expect(manager.view(task)?.phase).toBe('expired');
  });
});
