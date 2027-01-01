import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import type { useI18n } from '../i18n';
import { SharedButton } from './SharedFormControls';
import { SharedSegments } from './SharedPageParts';

type T = ReturnType<typeof useI18n>['t'];
export type ViewerLayout = 'split' | 'reader';
export type ViewerRect = { x: number; y: number; width: number; height: number };
export type KnowledgeViewerOverlayState = { zoom: number; layout: ViewerLayout; rect: ViewerRect | null };
export type ViewerZoom = number;

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2;
const MIN_WIDTH = 320;
const MIN_HEIGHT = 220;
const STORAGE_KEY = 'cogseed.kb.viewer.overlay.v1';

export function clampZoom(zoom: ViewerZoom): ViewerZoom {
  const safe = Number.isFinite(zoom) ? zoom : 1;
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(safe * 10) / 10));
}

export function clampRect(rect: ViewerRect, viewport: { width: number; height: number }): ViewerRect {
  const width = Math.max(MIN_WIDTH, Math.min(rect.width, viewport.width));
  const height = Math.max(MIN_HEIGHT, Math.min(rect.height, viewport.height));
  return {
    width, height,
    x: Math.max(0, Math.min(rect.x, Math.max(0, viewport.width - width))),
    y: Math.max(0, Math.min(rect.y, Math.max(0, viewport.height - height))),
  };
}

export function parseViewerOverlayState(raw: unknown): KnowledgeViewerOverlayState | null {
  const item = raw as { zoom?: unknown; layout?: unknown; rect?: unknown } | null;
  if (!item || (item.zoom !== undefined && typeof item.zoom !== 'number')) return null;
  if (item.layout !== undefined && item.layout !== 'split' && item.layout !== 'reader') return null;
  const rect = item.rect as Partial<ViewerRect> | null | undefined;
  if (rect !== undefined && rect !== null && (typeof rect?.x !== 'number' || typeof rect?.y !== 'number'
    || typeof rect?.width !== 'number' || typeof rect?.height !== 'number')) return null;
  return {
    zoom: clampZoom(item.zoom ?? 1),
    layout: item.layout ?? 'split',
    rect: rect ? clampRect({ x: rect.x!, y: rect.y!, width: rect.width!, height: rect.height! },
      { width: window.innerWidth, height: window.innerHeight }) : null,
  };
}

export function readViewerOverlayState(): KnowledgeViewerOverlayState {
  try { return parseViewerOverlayState(JSON.parse(window.localStorage.getItem(STORAGE_KEY) || 'null')) || { zoom: 1, layout: 'split', rect: null }; }
  catch { return { zoom: 1, layout: 'split', rect: null }; }
}

export function writeViewerOverlayState(state: KnowledgeViewerOverlayState) {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

export function KnowledgeViewerOverlay({ t, path, title, actions, children, onClose, triggerRef }: {
  t: T; path: string; title: string; actions?: ReactNode; children: ReactNode; onClose: () => void; triggerRef?: { current: HTMLElement | null };
}) {
  const [state, setState] = useState(readViewerOverlayState);
  const [clamped, setClamped] = useState(false);
  const overlayRef = useRef<HTMLElement>(null);
  const interaction = useRef<{ kind: 'move' | 'resize'; startX: number; startY: number; rect: ViewerRect } | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  const update = (next: KnowledgeViewerOverlayState, persist = true) => {
    setClamped(false); setState(next);
    if (persist) writeViewerOverlayState(next);
  };

  useLayoutEffect(() => {
    const clampToViewport = () => {
      const current = stateRef.current;
      if (!current.rect) return;
      const rect = clampRect(current.rect, { width: window.innerWidth, height: window.innerHeight });
      const changed = rect.x !== current.rect.x || rect.y !== current.rect.y || rect.width !== current.rect.width || rect.height !== current.rect.height;
      if (changed) { setClamped(true); update({ ...current, rect }); } else setClamped(false);
    };
    clampToViewport();
    window.addEventListener('resize', clampToViewport);
    return () => window.removeEventListener('resize', clampToViewport);
  }, [state.rect]);

  useEffect(() => {
    const active = document.activeElement;
    const restore = triggerRef?.current || (active instanceof HTMLElement ? active : null);
    return () => { restore?.focus(); };
  }, [triggerRef]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape' && !(event.nativeEvent.isComposing || event.keyCode === 229)) {
      event.stopPropagation();
      onClose();
    }
  };

  const beginInteraction = (kind: 'move' | 'resize', event: React.PointerEvent) => {
    if (event.button !== 0 || (kind === 'move' && (event.target as HTMLElement).closest('button, input, select, textarea'))) return;
    event.preventDefault();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const rect = clampRect(stateRef.current.rect ?? {
      x: Math.max(12, Math.round((viewport.width - 760) / 2)), y: 64, width: Math.min(760, viewport.width - 24),
      height: Math.min(620, viewport.height - 112),
    }, viewport);
    const nextState = { ...stateRef.current, rect };
    update(nextState);
    interaction.current = { kind, startX: event.clientX, startY: event.clientY, rect };
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  };
  const moveInteraction = (event: React.PointerEvent) => {
    const active = interaction.current;
    if (!active) return;
    const deltaX = event.clientX - active.startX;
    const deltaY = event.clientY - active.startY;
    if (active.kind === 'move') update({ ...stateRef.current, rect: clampRect({
      ...active.rect, x: active.rect.x + deltaX, y: active.rect.y + deltaY,
    }, { width: window.innerWidth, height: window.innerHeight }) });
    else update({ ...stateRef.current, rect: clampRect({
      x: active.rect.x, y: active.rect.y,
      width: active.rect.width + deltaX, height: active.rect.height + deltaY,
    }, { width: window.innerWidth, height: window.innerHeight }) });
  };
  const endInteraction = (event: React.PointerEvent) => {
    if (!interaction.current) return;
    interaction.current = null;
    (event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId);
  };

  const rect = state.rect ?? { x: 0, y: 0, width: 0, height: 0 };
  const hasRect = Boolean(state.rect);
  return <section ref={overlayRef} tabIndex={-1} className={`kb-viewer kb-viewer-overlay layout-${state.layout}`}
    data-kb-viewer data-kb-viewer-path={path} data-kb-viewer-layout={state.layout}
    data-kb-viewer-zoom={state.zoom} aria-label={title}
    style={hasRect ? { left: rect.x, top: rect.y, width: rect.width, height: rect.height } : undefined}
    onKeyDown={onKeyDown}>
    <div className="kb-viewer-head" data-kb-viewer-drag onPointerDown={event => beginInteraction('move', event)}
      onPointerMove={moveInteraction} onPointerUp={endInteraction} onPointerCancel={endInteraction}>
      <h3 title={path}>{title}</h3>
      <div className="kb-viewer-tools" onPointerDown={event => event.stopPropagation()}>
        <div className="kb-viewer-tool-groups">
          <div className="kb-viewer-zoom" role="group" aria-label={t('rendererNext.kb.viewerZoom', '缩放')}>
            <SharedButton iconOnly icon="minus" label={t('rendererNext.kb.zoomOut', '缩小')} attrs={{ 'data-kb-viewer-zoom-out': true }}
              onClick={() => update({ ...state, zoom: clampZoom(state.zoom - .1) })} />
            <SharedButton role="ghost" label={`${Math.round(state.zoom * 100)}%`} attrs={{ 'data-kb-viewer-zoom-reset': true }}
              onClick={() => update({ ...state, zoom: 1 })} />
            <SharedButton iconOnly icon="plus" label={t('rendererNext.kb.zoomIn', '放大')} attrs={{ 'data-kb-viewer-zoom-in': true }}
              onClick={() => update({ ...state, zoom: clampZoom(state.zoom + .1) })} />
          </div>
          <div className="kb-viewer-layout-group">
            <SharedSegments label={t('rendererNext.kb.viewerLayout', '阅读布局')} value={state.layout}
              onChange={value => update({ ...state, layout: value })}
              items={[{ value: 'split', label: t('rendererNext.kb.splitMode', '普通'), attrs: { 'data-kb-viewer-layout-toggle': 'split' } },
                { value: 'reader', label: t('rendererNext.kb.readerMode', '阅读宽度'), attrs: { 'data-kb-viewer-layout-toggle': 'reader' } }]} />
          </div>
        </div>
        <div className="kb-viewer-actions" aria-label={t('rendererNext.kb.viewerActions', '查看动作')}>
          {actions}
        </div>
        <div className="kb-viewer-dismiss">
          <SharedButton iconOnly icon="x" label={t('common.close', '关闭')} attrs={{ 'data-kb-viewer-close': true }} onClick={onClose} />
        </div>
      </div>
    </div>
    {clamped && <p role="note" data-kb-viewer-clamped>{t('rendererNext.kb.viewerClamped', '窗口已按可见区域调整。')}</p>}
    <div className="kb-viewer-content" aria-live="polite" style={{ transform: state.layout === 'reader' ? undefined : `scale(${state.zoom})`, transformOrigin: 'top left' }}>
      {children}
    </div>
    {(['nw', 'ne', 'sw', 'se'] as const).map(corner => <span key={corner} aria-hidden className={`kb-viewer-resize resize-${corner}`}
      data-kb-viewer-resize={corner} onPointerDown={event => beginInteraction('resize', event)}
      onPointerMove={moveInteraction} onPointerUp={endInteraction} onPointerCancel={endInteraction} />)}
  </section>;
}
