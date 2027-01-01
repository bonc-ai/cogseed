import { useCallback, useState } from 'react';

export type WorkbenchColumns = {
  libraryWidth: number;
  assistantWidth: number;
  assistantOpen: boolean;
};

export type WorkbenchColumnKind = 'library' | 'assistant';

export type WorkbenchColumnLimits = {
  min: number;
  max: number;
  default: number;
};

export const WORKBENCH_COLUMN_LIMITS = {
  library: { min: 220, max: 420, default: 264 },
  assistant: { min: 320, max: 520, default: 380 },
  keyboardStep: 24,
} as const;

export function clampColumnWidth(width: number, limits: WorkbenchColumnLimits): number {
  return Math.min(limits.max, Math.max(limits.min, Math.round(width)));
}

export function adjustColumnWidth(
  width: number,
  direction: 'increase' | 'decrease',
  limits: WorkbenchColumnLimits,
  step = WORKBENCH_COLUMN_LIMITS.keyboardStep as number,
): number {
  return clampColumnWidth(direction === 'increase' ? width + step : width - step, limits);
}

export function keyboardColumnWidth(
  width: number,
  key: string,
  limits: WorkbenchColumnLimits,
  step?: number,
): number {
  if (key === 'ArrowLeft') return adjustColumnWidth(width, 'increase', limits, step);
  if (key === 'ArrowRight') return adjustColumnWidth(width, 'decrease', limits, step);
  return clampColumnWidth(width, limits);
}

/** Column sizes stay page-local. The key is retained for a future preference
 * contract; deliberately not writing user-adjacent UI geometry to storage. */
export function useWorkbenchColumns(options: {
  storageKey: string;
  defaultLibraryWidth?: number;
  minLibraryWidth?: number;
  maxLibraryWidth?: number;
  defaultAssistantWidth?: number;
  minAssistantWidth?: number;
  maxAssistantWidth?: number;
  initialAssistantOpen?: boolean;
}) {
  const libraryLimits: WorkbenchColumnLimits = {
    min: options.minLibraryWidth ?? WORKBENCH_COLUMN_LIMITS.library.min,
    max: options.maxLibraryWidth ?? WORKBENCH_COLUMN_LIMITS.library.max,
    default: options.defaultLibraryWidth ?? WORKBENCH_COLUMN_LIMITS.library.default,
  };
  const assistantLimits: WorkbenchColumnLimits = {
    min: options.minAssistantWidth ?? WORKBENCH_COLUMN_LIMITS.assistant.min,
    max: options.maxAssistantWidth ?? WORKBENCH_COLUMN_LIMITS.assistant.max,
    default: options.defaultAssistantWidth ?? WORKBENCH_COLUMN_LIMITS.assistant.default,
  };
  const [columns, setColumns] = useState<WorkbenchColumns>(() => ({
    libraryWidth: clampColumnWidth(libraryLimits.default, libraryLimits),
    assistantWidth: clampColumnWidth(assistantLimits.default, assistantLimits),
    assistantOpen: options.initialAssistantOpen ?? true,
  }));

  const setLibraryWidth = useCallback((width: number) => {
    setColumns(current => ({ ...current, libraryWidth: clampColumnWidth(width, libraryLimits) }));
  }, [libraryLimits]);

  const setAssistantWidth = useCallback((width: number) => {
    setColumns(current => ({ ...current, assistantWidth: clampColumnWidth(width, assistantLimits) }));
  }, [assistantLimits]);

  const setAssistantOpen = useCallback((open: boolean) => {
    setColumns(current => current.assistantOpen === open ? current : { ...current, assistantOpen: open });
  }, []);

  const reset = useCallback(() => {
    setColumns(current => ({
      libraryWidth: clampColumnWidth(libraryLimits.default, libraryLimits),
      assistantWidth: clampColumnWidth(assistantLimits.default, assistantLimits),
      assistantOpen: current.assistantOpen,
    }));
  }, [assistantLimits, libraryLimits]);

  return { columns, setLibraryWidth, setAssistantWidth, setAssistantOpen, reset };
}
