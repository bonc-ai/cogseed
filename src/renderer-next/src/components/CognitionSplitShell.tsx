import { useCallback, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { clampColumnWidth, useWorkbenchColumns, WORKBENCH_COLUMN_LIMITS } from './useWorkbenchColumns';

/**
 * Shared edge-to-edge split-pane workbench shell for Cognition views
 * (Approval, Ontology, Cognitive Skills). Aligns with Knowledge Base's
 * hairline-divided workbench geometry (`KB-PV-008`) without outer card chrome.
 */
export function CognitionSplitShell({
  storageKey,
  defaultLeftWidth = 264,
  minLeftWidth = 220,
  maxLeftWidth = 420,
  className,
  hasSelection,
  selectionAttrName,
  left,
  right,
  aside,
  resizeLabel = '调整左侧栏宽度',
}: {
  storageKey: string;
  defaultLeftWidth?: number;
  minLeftWidth?: number;
  maxLeftWidth?: number;
  className?: string;
  hasSelection: boolean;
  selectionAttrName?: string;
  left: ReactNode;
  right: ReactNode;
  aside?: ReactNode;
  resizeLabel?: string;
}) {
  const limits = { min: minLeftWidth, max: maxLeftWidth, default: defaultLeftWidth };
  const { columns, setLibraryWidth, reset } = useWorkbenchColumns({
    storageKey,
    defaultLibraryWidth: defaultLeftWidth,
    minLibraryWidth: minLeftWidth,
    maxLibraryWidth: maxLeftWidth,
  });
  const [resizing, setResizing] = useState(false);
  const startRef = useRef<{ x: number; width: number } | null>(null);

  const onMouseDown = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    startRef.current = { x: event.clientX, width: columns.libraryWidth };
    setResizing(true);
    const onMove = (moveEvent: MouseEvent) => {
      const origin = startRef.current;
      if (!origin) return;
      setLibraryWidth(clampColumnWidth(origin.width + (moveEvent.clientX - origin.x), limits));
    };
    const onUp = () => {
      startRef.current = null;
      setResizing(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, [columns.libraryWidth, limits.max, limits.min, setLibraryWidth]);

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setLibraryWidth(columns.libraryWidth - WORKBENCH_COLUMN_LIMITS.keyboardStep);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setLibraryWidth(columns.libraryWidth + WORKBENCH_COLUMN_LIMITS.keyboardStep);
    } else if (event.key === 'Home') {
      event.preventDefault();
      reset();
    }
  }, [columns.libraryWidth, reset, setLibraryWidth]);

  const style = { '--cognition-left-width': `${columns.libraryWidth}px` } as CSSProperties;
  const selectionProps = selectionAttrName ? { [selectionAttrName]: hasSelection ? 'true' : 'false' } : {};

  return (
    <div
      className={['cognition-split-shell', resizing && 'is-resizing', className].filter(Boolean).join(' ')}
      style={style}
      data-cognition-has-selection={hasSelection ? 'true' : 'false'}
      {...selectionProps}
    >
      <div className="cognition-split-shell__left">{left}</div>
      <div
        className="cognition-split-shell__resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label={resizeLabel}
        aria-valuemin={minLeftWidth}
        aria-valuemax={maxLeftWidth}
        aria-valuenow={columns.libraryWidth}
        tabIndex={0}
        onMouseDown={onMouseDown}
        onDoubleClick={reset}
        onKeyDown={onKeyDown}
      />
      <div className="cognition-split-shell__main">{right}</div>
      {aside && <div className="cognition-split-shell__aside">{aside}</div>}
    </div>
  );
}
