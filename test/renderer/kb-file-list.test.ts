import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from '../../src/renderer-next/node_modules/react-dom/server';
import { createElement } from '../../src/renderer-next/node_modules/react';
import { KnowledgeFileList, listEntries, type SortBy } from '../../src/renderer-next/src/components/KnowledgeFileList.tsx';
import type { KbNode } from '../../src/renderer-next/src/api/kb';

type T = (key: string, fallback?: string, values?: Record<string, unknown>) => string;
const t: T = (key, fallback, values) => {
  if (!values) return fallback ?? key;
  return Object.entries(values).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), fallback ?? key);
};

const tree: KbNode[] = [
  { name: 'Research', path: 'Research', type: 'dir', children: [
    { name: 'Interviews', path: 'Research/Interviews', type: 'dir', children: [
      { name: 'notes.md', path: 'Research/Interviews/notes.md', type: 'file', mtime: 100, bytes: 30 },
    ] },
  ] },
  { name: 'report.pdf', path: 'report.pdf', type: 'file', mtime: 200, bytes: 90 },
];

function list(nodes: KbNode[], search = '', sort: SortBy = 'name', expanded?: ReadonlySet<string>) {
  return listEntries(nodes, search, sort, false, expanded).map(node => node.path);
}

function render(paths: string[], expanded = new Set<string>(), onOpen = vi.fn(), onToggle = vi.fn()) {
  (globalThis as { document?: unknown }).document = { documentElement: { lang: 'zh-CN' } };
  const entries = paths.map(path => {
    const visit = (nodes: KbNode[]): KbNode => {
      const node = nodes.find(item => item.path === path)!;
      return node;
    };
    return visit(tree);
  });
  return renderToStaticMarkup(createElement(KnowledgeFileList, {
    t, entries, status: new Map(), statusLabel: () => ({ label: '未索引', tone: 'none' }),
    checked: [], onCheck: () => {}, batchChecked: [], onBatchCheck: () => {},
    currentPath: '', viewerPath: undefined, busy: false, retrying: '', onRetry: () => {},
    readOnly: () => false, onOpen, onToggleDirectory: onToggle, expandedDirectories: expanded,
    onGenerateMindmap: () => {},
  }));
}

describe('knowledge file list parity', () => {
  it('keeps root rows collapsed until a folder is expanded in place', () => {
    expect(list(tree, '', 'name')).toEqual(['Research', 'report.pdf']);
    expect(list(tree, '', 'name', new Set(['Research']))).toEqual([
      'Research', 'Research/Interviews', 'report.pdf',
    ]);
    expect(list(tree, '', 'name', new Set(['Research', 'Research/Interviews']))).toEqual([
      'Research', 'Research/Interviews', 'Research/Interviews/notes.md', 'report.pdf',
    ]);
    expect(list(tree, 'notes', 'name')).toEqual([
      'Research/Interviews/notes.md',
    ]);
  });

  it('renders legacy metadata, an explicit mind-map entry, and in-place folder semantics', () => {
    const markup = render(['Research', 'report.pdf'], new Set(['Research']));
    expect(markup).toContain('data-kb-dir-toggle="Research"');
    expect(markup).toContain('aria-expanded="true"');
    expect(markup).toContain('1 项');
    expect(markup).toContain('class="kb-extension');
    expect(markup).toContain('data-kb-choice="report.pdf"');
    expect(markup).toContain('data-kb-mindmap-entry="report.pdf"');
    expect(markup).toMatch(/class="kb-size">90/);
    expect(markup).toContain('data-kb-more="report.pdf"');
    expect(markup).not.toContain('data-kb-delete="report.pdf"');
    expect(markup).not.toContain('收起 · Research');
    expect(markup).not.toContain('data-kb-crumb');
  });
});
