import { useLayoutEffect, useRef, useState } from 'react';

const panes = {
  directory: { id: 'bot-assistant-sidebar', key: 'cogseed:bot-sidebar-width', min: 190, max: 380, direction: 1 },
  details: { id: 'assistant-thread-panel', key: 'cogseed:info-panel-width', min: 280, max: 560, direction: -1 },
} as const;
type Pane = keyof typeof panes;

function widthLimit(pane: Pane, panel: HTMLElement) {
  if (pane === 'directory') return Math.min(380, Math.floor(window.innerWidth * .42));
  // Keep at least 360 px for the conversation, even with the directory open.
  const available = panel.closest('.thread-view')?.clientWidth ?? 0;
  return Math.max(280, Math.min(560, available - 360));
}

function saveWidth(pane: Pane, width?: number) {
  const widthKey = panes[pane].key;
  try {
    if (width === undefined) localStorage.removeItem(widthKey);
    else localStorage.setItem(widthKey, String(width));
  } catch { /* the live layout still works */ }
}

export function usePaneWidth(pane: Pane) {
  return useState(() => {
    try {
      const { min, max, key } = panes[pane];
      const saved = Number(localStorage.getItem(key));
      if (Number.isInteger(saved) && saved >= min && saved <= max) return saved;
    } catch { /* the layout falls back to its CSS default */ }
  });
}

export function PaneResize({ pane, label, onResize }: {
  pane: Pane;
  label: string;
  onResize: (width: number | undefined) => void;
}) {
  const { id, direction, min: minWidth } = panes[pane];
  const divider = useRef<HTMLDivElement>(null);
  const drag = useRef<AbortController | undefined>(undefined);

  useLayoutEffect(() => {
    const handle = divider.current;
    const target = document.getElementById(id);
    if (!handle || !target) return;
    const syncAria = () => {
      if (target.offsetWidth === 0) return;
      handle.setAttribute('aria-valuemax', String(widthLimit(pane, target)));
      handle.setAttribute('aria-valuenow', String(target.offsetWidth));
    };
    syncAria();
    const observer = new ResizeObserver(syncAria);
    observer.observe(target);
    const layout = target.closest('.thread-view');
    if (layout) observer.observe(layout);
    window.addEventListener('resize', syncAria);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', syncAria);
      drag.current?.abort();
    };
  }, [id, pane]);

  function resize(panel: HTMLElement, value?: number, persist = true) {
    const width = value === undefined ? undefined : Math.max(minWidth, Math.min(widthLimit(pane, panel), Math.round(value)));
    onResize(width);
    if (persist) saveWidth(pane, width);
    return width;
  }

  return <div ref={divider} className={pane === 'directory' ? 'bot-sidebar-resize' : 'bot-details-resize'} role="separator" tabIndex={0} aria-label={label}
    aria-controls={id} aria-orientation="vertical" aria-valuemin={minWidth}
    onPointerDown={event => {
      if (event.button !== 0 || !event.isPrimary) return;
      const { clientX, pointerId, currentTarget } = event;
      const panel = document.getElementById(id);
      if (!panel) return;
      const startingWidth = panel.offsetWidth;
      event.preventDefault();
      currentTarget.focus({ preventScroll: true });
      currentTarget.setPointerCapture(pointerId);
      drag.current?.abort();
      const controller = new AbortController();
      drag.current = controller;
      const options = { signal: controller.signal };
      let lastWidth: number | undefined;
      const stop = () => {
        if (lastWidth !== undefined) saveWidth(pane, lastWidth);
        controller.abort();
        drag.current = undefined;
      };
      window.addEventListener('pointermove', move => {
        if (move.pointerId === pointerId) lastWidth = resize(panel, startingWidth + direction * (move.clientX - clientX), false);
      }, options);
      for (const name of ['pointerup', 'pointercancel'] as const) {
        window.addEventListener(name, end => { if (end.pointerId === pointerId) stop(); }, options);
      }
      window.addEventListener('blur', stop, options);
    }}
    onDoubleClick={() => {
      const panel = document.getElementById(id);
      if (panel) resize(panel);
    }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      const panel = document.getElementById(id);
      if (!panel) return;
      const width = panel.offsetWidth;
      const step = direction * (event.shiftKey ? 32 : 8);
      const next = { ArrowLeft: width - step, ArrowRight: width + step, Home: minWidth, End: widthLimit(pane, panel), Enter: undefined };
      if (!Object.hasOwn(next, event.key)) return;
      event.preventDefault();
      resize(panel, next[event.key as keyof typeof next]);
    }} />;
}
