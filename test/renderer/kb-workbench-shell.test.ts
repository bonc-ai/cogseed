import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from '../../src/renderer-next/node_modules/react-dom/server';
import { createElement } from '../../src/renderer-next/node_modules/react';
import {
  KnowledgeWorkbenchShell, nextLibraryVisibility, resolveWorkbenchBreakpoint,
} from '../../src/renderer-next/src/components/KnowledgeWorkbenchShell.tsx';
import {
  adjustColumnWidth, clampColumnWidth, WORKBENCH_COLUMN_LIMITS,
} from '../../src/renderer-next/src/components/useWorkbenchColumns.ts';
import { KnowledgeBaseDirectory } from '../../src/renderer-next/src/components/KnowledgeBaseDirectory.tsx';
import type { KbNode } from '../../src/renderer-next/src/components/../api/kb';
import type { SpaceItem } from '../../src/renderer-next/src/components/../api/spaces';

type T = (key: string, fallback?: string) => string;
const t: T = (_key, fallback) => fallback ?? _key;

function setViewport(width: number): void {
  (globalThis as { window?: { innerWidth?: number } }).window = { innerWidth: width };
}

beforeEach(() => { setViewport(1440); });

describe('workbench breakpoints and columns', () => {
  it('uses the agreed responsive defaults', () => {
    expect(resolveWorkbenchBreakpoint(1440)).toBe('wide');
    expect(resolveWorkbenchBreakpoint(1100)).toBe('medium');
    expect(resolveWorkbenchBreakpoint(900)).toBe('narrow');
  });

  it('clamps dragged columns and keyboard adjustments', () => {
    expect(clampColumnWidth(100, WORKBENCH_COLUMN_LIMITS.library)).toBe(220);
    expect(clampColumnWidth(999, WORKBENCH_COLUMN_LIMITS.library)).toBe(420);
    expect(adjustColumnWidth(230, 'increase', WORKBENCH_COLUMN_LIMITS.library)).toBe(254);
    expect(adjustColumnWidth(230, 'decrease', WORKBENCH_COLUMN_LIMITS.library)).toBe(220);
    expect(adjustColumnWidth(330, 'increase', WORKBENCH_COLUMN_LIMITS.assistant)).toBe(354);
    expect(adjustColumnWidth(330, 'decrease', WORKBENCH_COLUMN_LIMITS.assistant)).toBe(320);
  });

  it('expands the library in place instead of replacing it with the scope select', () => {
    expect(nextLibraryVisibility(false, 'expand')).toBe(true);
    expect(nextLibraryVisibility(true, 'collapse')).toBe(false);
    expect(nextLibraryVisibility(true, 'expand')).toBe(true);
  });
});

function shell(width: number, options: { libraryVisible?: boolean; assistantOpen?: boolean } = {}): string {
  setViewport(width);
  const library = createElement('div', { 'data-kb-tree': true }, 'library fixture');
  return renderToStaticMarkup(createElement(KnowledgeWorkbenchShell, {
    t,
    library,
    content: createElement('div', null, 'content fixture'),
    assistant: createElement('div', { 'data-kb-assistant-content': true }, 'assistant fixture'),
    libraryVisible: options.libraryVisible ?? resolveWorkbenchBreakpoint(width) !== 'narrow',
    onLibraryVisibleChange: () => {},
    assistantOpen: options.assistantOpen ?? resolveWorkbenchBreakpoint(width) === 'wide',
    onAssistantOpenChange: () => {},
    onResetColumns: () => {},
    libraryWidth: 264,
    assistantWidth: 380,
    onLibraryWidthChange: () => {},
    onAssistantWidthChange: () => {},
  }));
}

describe('KnowledgeWorkbenchShell rendering', () => {
  it('renders all three panes on wide windows', () => {
    const markup = shell(1440);
    expect(markup).toContain('data-kb-workbench-shell');
    expect(markup).toContain('data-kb-workbench-library');
    expect(markup).toContain('data-kb-tree');
    expect(markup).toContain('data-kb-workbench-content');
    expect(markup).toContain('data-kb-workbench-assistant');
    expect(markup).toContain('data-kb-assistant-content');
    expect(markup).not.toContain('data-kb-assistant-placeholder');
    expect(markup).toContain('--kb-library-width:264px');
    expect(markup).toContain('--kb-assistant-width:380px');
    expect(markup).toContain('aria-valuenow="264"');
    expect(markup).toContain('aria-valuenow="380"');
  });

  it('renders the built-in placeholder when no assistant surface is supplied yet', () => {
    setViewport(1440);
    const markup = renderToStaticMarkup(createElement(KnowledgeWorkbenchShell, {
      t,
      library: createElement('div', { 'data-kb-tree': true }, 'library fixture'),
      content: createElement('div', null, 'content fixture'),
      libraryVisible: true,
      onLibraryVisibleChange: () => {},
      assistantOpen: true,
      onAssistantOpenChange: () => {},
      onResetColumns: () => {},
      libraryWidth: 264,
      assistantWidth: 380,
      onLibraryWidthChange: () => {},
      onAssistantWidthChange: () => {},
    }));
    expect(markup).toContain('data-kb-assistant-placeholder');
    expect(markup).toContain('AI 工作区');
  });

  it('keeps the tree on medium windows while the assistant starts collapsed', () => {
    const markup = shell(1100);
    expect(markup).toContain('data-kb-tree');
    expect(markup).not.toContain('data-kb-workbench-assistant');
    expect(markup).toContain('data-kb-assistant-collapsed');
    expect(markup).toContain('data-kb-assistant-open');
  });

  it('keeps a real expandable tree slot available on narrow windows', () => {
    const markup = shell(900, { libraryVisible: false });
    expect(markup).toContain('data-kb-workbench-shell');
    expect(markup).not.toContain('data-kb-tree');
    expect(markup).toContain('data-kb-library-expand');
    expect(markup).toContain('aria-expanded="false"');
    expect(nextLibraryVisibility(false, 'expand')).toBe(true);
  });
});

describe('KnowledgeBaseDirectory parity structure', () => {
  const personal: KbNode[] = [
    { name: 'Projects', path: 'Projects', type: 'dir', children: [{ name: 'Readme', path: 'Projects/Readme', type: 'file' }] },
  ];
  const spaces: SpaceItem[] = [{ space_id: 'space-1', name: 'Team space' } as SpaceItem];

  function directory(): string {
    return renderToStaticMarkup(createElement(KnowledgeBaseDirectory, {
      t,
      personal,
      spaces,
      tree: [],
      currentPath: '',
      onSelect: () => {},
      onCreatePersonal: () => {},
      onCreateShared: () => {},
      onDirectoryAction: () => {},
      footer: null,
      disabled: false,
      sidebarHidden: false,
      onToggleSidebar: () => {},
    }));
  }

  it('offers two library groups, creation and per-item management without external sources', () => {
    const markup = directory();
    expect(markup).toContain('个人知识库');
    expect(markup).toContain('工作空间知识库');
    expect(markup).not.toContain('外部来源');
    expect(markup).toContain('data-kb-create-library');
    expect(markup).toContain('data-kb-create-shared-library');
    expect(markup).not.toContain('data-kb-create-external');
    expect(markup).toContain('data-kb-aggregate="true"');
    expect(markup).toContain('data-kb-workspace="space-1"');
    expect(markup).not.toContain('data-kb-workspace-members="space-1"');
    expect(markup).toContain('data-kb-manage-space="space-1"');
    expect(markup).toContain('data-kb-manage-dir="Projects"');
  });
});

describe('new workbench locale keys', () => {
  const keys = [
    'rendererNext.kb.assistantWorkspace',
    'rendererNext.kb.assistantPlaceholder',
    'rendererNext.kb.openAssistant',
    'rendererNext.kb.resizeLibrary',
    'rendererNext.kb.resizeAssistant',
    'rendererNext.kb.membersPlaceholder',
    'rendererNext.kb.membersUnavailable',
    'rendererNext.kb.externalReadonly',
  ];

  it('defines every visible shell string in zh/en/ja/pt', () => {
    for (const lang of ['zh', 'en', 'ja', 'pt'] as const) {
      const table = JSON.parse(readFileSync(new URL(`../../src/renderer/locales/${lang}.json`, import.meta.url), 'utf8')) as Record<string, string>;
      for (const key of keys) expect(table[key], `${lang}:${key}`).toBeTruthy();
    }
  });
});
