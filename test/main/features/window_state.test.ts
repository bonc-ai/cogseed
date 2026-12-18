import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const electronMock = vi.hoisted(() => ({
  screen: {
    getAllDisplays: vi.fn(),
    getDisplayMatching: vi.fn(),
    getPrimaryDisplay: vi.fn(),
  },
}));

vi.mock('electron', () => ({
  screen: electronMock.screen,
}));

let tmpDir: string;
let prevWs: string | undefined;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-window-state-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  electronMock.screen.getAllDisplays.mockReturnValue([
    { workArea: { x: 0, y: 0, width: 1440, height: 900 } },
  ]);
  electronMock.screen.getPrimaryDisplay.mockReturnValue({
    workArea: { x: 0, y: 0, width: 1440, height: 900 },
  });
  electronMock.screen.getDisplayMatching.mockReturnValue(electronMock.screen.getPrimaryDisplay());
  vi.resetModules();
});

afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.clearAllMocks();
});

async function load() {
  const paths = await import('../../../src/main/paths');
  const state = await import('../../../src/main/features/window_state');
  return { paths, state };
}

function threadWindow() {
  let bounds = { x: 500, y: 60, width: 912, height: 760 };
  return {
    getBounds: () => ({ ...bounds }),
    getContentBounds: () => ({ ...bounds }),
    getNormalBounds: () => ({ ...bounds }),
    setBounds: (next: typeof bounds) => { bounds = next; },
    isDestroyed: () => false, isMinimized: () => false,
    isMaximized: vi.fn(() => false), isFullScreen: vi.fn(() => false),
  };
}

describe('features/window_state', () => {
  it('borrows only the available screen space and persists the normal frame during temporary changes', async () => {
    const { state } = await load();
    const win = threadWindow();
    const original = win.getBounds();
    const set = (compact: boolean, details: boolean) => state.fitThreadWindow(win as never, { compact, details });
    set(false, true);
    expect(win.getBounds()).toEqual({ ...original, x: 240, width: 1200 });
    set(true, true);
    expect(win.getBounds()).toEqual({ ...original, x: 404, width: 1036 });
    state.saveWindowStateNow(win);
    expect(state.restoreWindowState().bounds).toEqual(original);
    set(true, false);
    expect(win.getBounds()).toEqual({ ...original, width: 748 });
    set(false, false);
    expect(win.getBounds()).toEqual(original);
  });

  it('respects a smaller secondary display, a manual resize and maximized or full-screen windows', async () => {
    const { state } = await load();
    const win = threadWindow();
    electronMock.screen.getDisplayMatching.mockReturnValue({ workArea: { x: -1024, y: 0, width: 1024, height: 900 } });
    const original = { ...win.getBounds(), x: -1000 };
    win.setBounds(original);
    const open = () => state.fitThreadWindow(win as never, { compact: false, details: true });
    win.isMaximized.mockReturnValueOnce(true);
    open();
    expect(win.getBounds()).toEqual(original);
    win.isFullScreen.mockReturnValueOnce(true);
    open();
    expect(win.getBounds()).toEqual(original);
    open();
    expect(win.getBounds()).toEqual({ ...original, x: -1024, width: 1024 });
    const resized = { ...original, width: 975 };
    win.setBounds(resized);
    state.fitThreadWindow(win as never, { compact: false, details: false });
    expect(win.getBounds()).toEqual(resized);
  });

  it('uses the default bounds when no saved state exists', async () => {
    const { state } = await load();

    expect(state.restoreWindowState()).toEqual({
      bounds: { width: 912, height: 800 },
      isMaximized: false,
    });
  });

  it('restores a visible saved position and size', async () => {
    const { paths, state } = await load();
    fs.writeFileSync(paths.WINDOW_STATE_FILE, JSON.stringify({
      x: 80,
      y: 60,
      width: 1100,
      height: 720,
      isMaximized: true,
    }));

    expect(state.restoreWindowState()).toEqual({
      bounds: { x: 80, y: 60, width: 1100, height: 720 },
      isMaximized: true,
    });
  });

  it('keeps the saved size but drops an off-screen position', async () => {
    const { paths, state } = await load();
    fs.writeFileSync(paths.WINDOW_STATE_FILE, JSON.stringify({
      x: 9000,
      y: 9000,
      width: 1000,
      height: 700,
    }));

    expect(state.restoreWindowState()).toEqual({
      bounds: { width: 1000, height: 700 },
      isMaximized: false,
    });
  });

  it('persists normal bounds for a maximized window', async () => {
    const { paths, state } = await load();
    const win = {
      getBounds: vi.fn(() => ({ x: 0, y: 0, width: 1440, height: 900 })),
      getNormalBounds: vi.fn(() => ({ x: 100, y: 80, width: 1180, height: 760 })),
      isDestroyed: vi.fn(() => false),
      isMaximized: vi.fn(() => true),
      isMinimized: vi.fn(() => false),
    };

    state.saveWindowStateNow(win as never);

    expect(JSON.parse(fs.readFileSync(paths.WINDOW_STATE_FILE, 'utf8'))).toEqual({
      x: 100,
      y: 80,
      width: 1180,
      height: 760,
      isMaximized: true,
    });
  });
});
