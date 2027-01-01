import { screen, type BrowserWindow, type BrowserWindowConstructorOptions, type Rectangle } from 'electron';

import { WINDOW_STATE_FILE } from '../paths';
import { readJsonSync, writeJsonSync } from '../storage';

// Fit the 228px assistant list and the 640px conversation with room for the shell gutters.
const DEFAULT_BOUNDS: Pick<Rectangle, 'width' | 'height'> = { width: 912, height: 800 };
const MIN_WIDTH = 640;
const MIN_HEIGHT = 480;
const MIN_VISIBLE_PX = 80;

export interface SavedWindowState {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  isMaximized?: boolean;
}

export interface RestoredWindowState {
  bounds: BrowserWindowConstructorOptions;
  isMaximized: boolean;
}

type WindowStateSource = Pick<
  BrowserWindow,
  'getBounds' | 'getNormalBounds' | 'isDestroyed' | 'isMaximized' | 'isMinimized'
>;

// A layout change is temporary. Keep the user's normal frame for closing the
// inspector, switching modules and relaunching, even when pinned to a screen edge.
type ThreadLayout = { compact: boolean; details: boolean };
const layouts = new WeakMap<WindowStateSource, { normal: Rectangle; applied: Rectangle }>();
const deferredLayouts = new WeakMap<WindowStateSource, ThreadLayout>();

function normalFrame(win: WindowStateSource, current: Rectangle): Rectangle {
  const saved = layouts.get(win);
  // A manual resize takes precedence. Moving the window alone keeps its new origin.
  if (!saved || current.width !== saved.applied.width) return current;
  return { ...current, width: saved.normal.width,
    x: current.x === saved.applied.x ? saved.normal.x : current.x };
}

export function fitThreadWindow(win: BrowserWindow, layout: ThreadLayout): void {
  if (win.isDestroyed()) return;
  if (!layout.compact && !layout.details && !layouts.has(win)) {
    deferredLayouts.delete(win);
    return;
  }
  if (win.isMaximized() || win.isFullScreen() || win.isMinimized()) {
    deferredLayouts.set(win, layout);
    return;
  }
  deferredLayouts.delete(win);
  const current = win.getBounds();
  const normal = normalFrame(win, current);
  const frame = current.width - win.getContentBounds().width;
  const base = normal.width - frame;
  // 228px directory → 64px rail. A 360px inspector borrows 72px from
  // the reading column and grows outward by the remaining 288px.
  const railSaving = layout.compact ? 164 : 0;
  const standard = DEFAULT_BOUNDS.width - railSaving;
  const reading = Math.min(base, Math.max(standard, base - railSaving));
  const desired = layout.details ? Math.max(reading, standard + 288) : reading;
  const area = screen.getDisplayMatching(current).workArea;
  const width = Math.min(desired + frame, area.width);
  const x = Math.max(area.x, Math.min(normal.x, area.x + area.width - width));
  layouts.delete(win);
  if (width !== current.width || x !== current.x) {
    win.setBounds({ ...current, x, width });
  }
  if (layout.compact || layout.details) {
    layouts.set(win, { normal, applied: win.getBounds() });
  }
}

function finiteInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(value);
}

function workAreas(): Rectangle[] {
  const displays = screen.getAllDisplays();
  if (displays.length) return displays.map((d) => d.workArea);
  return [screen.getPrimaryDisplay().workArea];
}

function maxWorkAreaSize(): Pick<Rectangle, 'width' | 'height'> {
  return workAreas().reduce(
    (acc, area) => ({
      width: Math.max(acc.width, area.width),
      height: Math.max(acc.height, area.height),
    }),
    { width: DEFAULT_BOUNDS.width, height: DEFAULT_BOUNDS.height },
  );
}

function clampDimension(value: unknown, min: number, max: number, fallback: number): number {
  const n = finiteInt(value);
  if (n === null || n <= 0) return fallback;
  const effectiveMax = Math.max(min, max);
  return Math.min(Math.max(n, min), effectiveMax);
}

function intersects(a: Rectangle, b: Rectangle): boolean {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  return x2 - x1 >= MIN_VISIBLE_PX && y2 - y1 >= MIN_VISIBLE_PX;
}

function hasVisiblePosition(bounds: Rectangle): boolean {
  return workAreas().some((area) => intersects(bounds, area));
}

function sanitizeBounds(raw: SavedWindowState): BrowserWindowConstructorOptions {
  const max = maxWorkAreaSize();
  const width = clampDimension(raw.width, MIN_WIDTH, max.width, DEFAULT_BOUNDS.width);
  const height = clampDimension(raw.height, MIN_HEIGHT, max.height, DEFAULT_BOUNDS.height);
  const x = finiteInt(raw.x);
  const y = finiteInt(raw.y);
  if (x === null || y === null) return { width, height };

  const positioned = { x, y, width, height };
  if (!hasVisiblePosition(positioned)) return { width, height };
  return positioned;
}

export function restoreWindowState(): RestoredWindowState {
  const raw = readJsonSync<SavedWindowState>(WINDOW_STATE_FILE);
  const bounds = sanitizeBounds(raw);
  return {
    bounds,
    isMaximized: raw.isMaximized === true,
  };
}

export function saveWindowStateNow(win: WindowStateSource): void {
  if (win.isDestroyed() || win.isMinimized()) return;
  const bounds = normalFrame(win, win.isMaximized() ? win.getNormalBounds() : win.getBounds());
  writeJsonSync(WINDOW_STATE_FILE, {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    isMaximized: win.isMaximized(),
  } satisfies SavedWindowState);
}

export function watchWindowState(win: BrowserWindow): void {
  const notifyHidden = () => {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('window:hidden', {});
  };
  win.on('minimize', notifyHidden);
  win.on('hide', notifyHidden);
  let timer: NodeJS.Timeout | null = null;
  const scheduleSave = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      saveWindowStateNow(win);
    }, 300);
    timer.unref?.();
  };
  const saveNow = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    saveWindowStateNow(win);
  };

  win.on('resize', scheduleSave);
  win.on('move', scheduleSave);
  win.on('maximize', scheduleSave);
  win.on('unmaximize', scheduleSave);
  const applyDeferredLayout = () => {
    const layout = deferredLayouts.get(win);
    if (layout) fitThreadWindow(win, layout);
  };
  win.on('unmaximize', applyDeferredLayout);
  win.on('leave-full-screen', applyDeferredLayout);
  win.on('restore', applyDeferredLayout);
  win.on('close', saveNow);
}
