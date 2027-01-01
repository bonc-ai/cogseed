import { useEffect, useRef, useState,
  type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent,
  type ReactElement, type ReactNode } from 'react';
import type { useI18n } from '../i18n';
import { SharedButton } from './SharedFormControls';
import { Icon } from './Icon';
import { WORKBENCH_COLUMN_LIMITS, keyboardColumnWidth, type WorkbenchColumnLimits } from './useWorkbenchColumns';

type T = ReturnType<typeof useI18n>['t'];
export type WorkbenchBreakpoint = 'wide' | 'medium' | 'narrow';
type ResizeKind = 'library' | 'assistant';

export const WORKBENCH_BREAKPOINTS = { assistant: 1280, library: 1024 } as const;

export function resolveWorkbenchBreakpoint(width: number): WorkbenchBreakpoint {
  if (width >= WORKBENCH_BREAKPOINTS.assistant) return 'wide';
  if (width >= WORKBENCH_BREAKPOINTS.library) return 'medium';
  return 'narrow';
}

export function nextLibraryVisibility(visible: boolean, action: 'expand' | 'collapse'): boolean {
  return action === 'expand' ? true : action === 'collapse' ? false : visible;
}

export function readViewportWidth(): number {
  const width = typeof window === 'undefined' ? Number.NaN : window.innerWidth;
  return Number.isFinite(width) && width > 0 ? width : WORKBENCH_BREAKPOINTS.assistant;
}

export function useViewportWidth(): number {
  const [width, setWidth] = useState(readViewportWidth);
  useEffect(() => {
    const update = () => setWidth(readViewportWidth());
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  return width;
}

function ResizeHandle({ kind, width, limits, label, className, onWidthChange, onPointerState, onResetColumns }: {
  kind: ResizeKind;
  width: number;
  limits: WorkbenchColumnLimits;
  label: string;
  className: string;
  onWidthChange: (width: number) => void;
  onPointerState: (kind: ResizeKind | null) => void;
  onResetColumns: () => void;
}) {
  const start = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    onPointerState(kind);
    event.currentTarget.dataset.startX = String(event.clientX);
    event.currentTarget.dataset.startWidth = String(width);
  };
  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    const startX = Number(event.currentTarget.dataset.startX);
    const startWidth = Number(event.currentTarget.dataset.startWidth);
    if (!Number.isFinite(startX) || !Number.isFinite(startWidth)) return;
    const delta = kind === 'library' ? event.clientX - startX : startX - event.clientX;
    onWidthChange(startWidth + delta);
  };
  const end = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    delete event.currentTarget.dataset.startX;
    delete event.currentTarget.dataset.startWidth;
    onPointerState(null);
  };
  const key = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    onWidthChange(keyboardColumnWidth(width, event.key, limits));
  };

  return <div
    className={className}
    role="separator"
    aria-orientation="vertical"
    aria-label={label}
    aria-valuemin={limits.min}
    aria-valuemax={limits.max}
    aria-valuenow={width}
    tabIndex={0}
    data-kb-library-resize={kind === 'library' ? true : undefined}
    data-kb-assistant-resize={kind === 'assistant' ? true : undefined}
    onPointerDown={start}
    onPointerMove={move}
    onPointerUp={end}
    onPointerCancel={end}
    onLostPointerCapture={end}
    onKeyDown={key}
    onDoubleClick={onResetColumns}
  />;
}

export function KnowledgeWorkbenchShell({
  t, library, content, assistant, libraryVisible, onLibraryVisibleChange, assistantOpen,
  onAssistantOpenChange, onResetColumns, libraryWidth, assistantWidth, onLibraryWidthChange, onAssistantWidthChange,
}: {
  t: T;
  library: ReactNode;
  content: ReactNode;
  assistant?: ReactNode;
  libraryVisible: boolean;
  onLibraryVisibleChange: (visible: boolean) => void;
  assistantOpen: boolean;
  onAssistantOpenChange: (open: boolean) => void;
  onResetColumns: () => void;
  libraryWidth: number;
  assistantWidth: number;
  onLibraryWidthChange: (width: number) => void;
  onAssistantWidthChange: (width: number) => void;
}): ReactElement {
  const viewportWidth = useViewportWidth();
  const breakpoint = resolveWorkbenchBreakpoint(viewportWidth);
  const [resizing, setResizing] = useState<ResizeKind | null>(null);
  const defaultsRef = useRef({ breakpoint, libraryVisible, assistantOpen, onLibraryVisibleChange, onAssistantOpenChange });
  defaultsRef.current = { breakpoint, libraryVisible, assistantOpen, onLibraryVisibleChange, onAssistantOpenChange };

  // Apply defaults only when the window crosses a band. A manual toggle is not
  // erased by a one-pixel resize inside the current desktop window size.
  useEffect(() => {
    const state = defaultsRef.current;
    if (breakpoint === 'wide' && !state.assistantOpen) state.onAssistantOpenChange(true);
    if (breakpoint !== 'wide' && state.assistantOpen) state.onAssistantOpenChange(false);
    if (breakpoint === 'narrow' && state.libraryVisible) state.onLibraryVisibleChange(false);
    if (breakpoint !== 'narrow' && !state.libraryVisible) state.onLibraryVisibleChange(true);
  }, [breakpoint]);

  const setActivePointer = (kind: ResizeKind | null) => {
    setResizing(kind);
  };
  const style = {
    '--kb-library-width': `${libraryWidth}px`,
    '--kb-assistant-width': `${assistantWidth}px`,
  } as CSSProperties;
  const expandLibrary = () => onLibraryVisibleChange(nextLibraryVisibility(libraryVisible, 'expand'));

  return <div
    className={`kb-layout kb-workbench${resizing ? ' is-resizing' : ''}`}
    style={style}
    data-kb-workbench-shell
    data-kb-breakpoint={breakpoint}
    data-kb-library-visible={libraryVisible ? 'true' : 'false'}
    data-kb-assistant-open={assistantOpen ? 'true' : 'false'}
    data-kb-assistant-collapsed={assistantOpen ? undefined : 'true'}
  >
    {libraryVisible && <div className="kb-workbench__library" data-kb-workbench-library>{library}</div>}
    {libraryVisible && <ResizeHandle kind="library" width={libraryWidth} limits={WORKBENCH_COLUMN_LIMITS.library}
      className="kb-workbench__resize kb-workbench__resize--library"
      label={t('rendererNext.kb.resizeLibrary', '调整知识库列表宽度')}
      onWidthChange={onLibraryWidthChange} onPointerState={setActivePointer} onResetColumns={onResetColumns} />}
    {!libraryVisible && <SharedButton iconOnly icon="panel-list" className="kb-library-expand"
      attrs={{ 'data-kb-library-expand': true, 'aria-expanded': 'false', title: false }}
      label={t('kb.workbench.side_expand', '展开知识库列表')} onClick={expandLibrary} />}
    <div className="kb-workbench__content" data-kb-workbench-content>{content}</div>
    {(assistantOpen || assistant) && <>
      {assistantOpen && <ResizeHandle kind="assistant" width={assistantWidth} limits={WORKBENCH_COLUMN_LIMITS.assistant}
        className="kb-workbench__resize kb-workbench__resize--assistant"
        label={t('rendererNext.kb.resizeAssistant', '调整 AI 工作区宽度')}
        onWidthChange={onAssistantWidthChange} onPointerState={setActivePointer} onResetColumns={onResetColumns} />}
      <aside className="kb-workbench__assistant" hidden={!assistantOpen}
        {...(assistantOpen ? { 'data-kb-workbench-assistant': true } : {})}
        aria-label={t('rendererNext.kb.assistantWorkspace', 'AI 工作区')}>
        {assistant ?? <div className="kb-assistant-placeholder" data-kb-assistant-placeholder>
          <Icon name="sparkles" />
          <strong>{t('rendererNext.kb.assistantWorkspace', 'AI 工作区')}</strong>
          <p>{t('rendererNext.kb.assistantPlaceholder', '解析与问答即将接入。')}</p>
        </div>}
      </aside>
    </>}
    {assistant && !assistantOpen && <div className="kb-workbench__rail" data-kb-assistant-collapsed>
      <SharedButton iconOnly icon="sparkles" className="kb-assistant-open"
        attrs={{ 'data-kb-assistant-open': true, title: false }}
        label={t('rendererNext.kb.openAssistant', '打开 AI 解析与问答')}
        onClick={() => onAssistantOpenChange(true)} />
    </div>}
</div>;
}
