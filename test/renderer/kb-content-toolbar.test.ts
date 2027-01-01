import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from '../../src/renderer-next/node_modules/react-dom/server';
import { createElement } from '../../src/renderer-next/node_modules/react';
import {
  KnowledgeContentToolbar, CONTENT_SORT_OPTIONS, type KbSortBy,
} from '../../src/renderer-next/src/components/KnowledgeContentToolbar.tsx';

type T = (key: string, fallback?: string) => string;
const t: T = (_key, fallback) => fallback ?? _key;

function toolbar(props: Partial<Parameters<typeof KnowledgeContentToolbar>[0]> = {}) {
  return renderToStaticMarkup(createElement(KnowledgeContentToolbar, {
    t, count: 3, search: '', sortBy: 'updated', busy: false, libraryEmpty: false,
    canCreateFolder: true, canImport: true, showGlossary: true,
    onSearchChange: () => {}, onSortChange: () => {}, onRefresh: () => {},
    onOpenGlossary: () => {}, onImport: () => {}, ...props,
  }));
}

describe('knowledge content toolbar', () => {
  it('shows the entry count, persistent search and legacy refresh semantics', () => {
    const markup = toolbar();
    expect(markup).toContain('data-kb-content-toolbar');
    expect(markup).toContain('内容');
    expect(markup).toContain('(3)');
    expect(markup).toContain('data-kb-search');
    expect(markup).toContain('重置排序并刷新');
    expect(markup).toContain('data-kb-refresh="reset-sort"');
    expect(markup).toContain('转写词表');
    expect(markup).toContain('data-kb-glossary-entry');
    const triggers = ['data-kb-glossary-entry', 'data-kb-content-import'].map(name =>
      new RegExp(`<button[^>]*${name}[^>]*>[\\s\\S]*?<\\/button>`).exec(markup)?.[0] ?? '');
    for (const trigger of triggers.slice(0, 1)) {
      expect(trigger).toContain('class="ui-icon-button');
      expect(trigger).toContain('aria-label=');
      expect(trigger).not.toContain('ui-button__label');
    }
    expect(triggers[0]).toContain('aria-label="转写词表"');
    expect(triggers[1]).toContain('添加资料');
    expect(markup).toContain('data-kb-new-folder');
  });

  it('orders legacy sort options behind an labeled trigger', () => {
    expect(CONTENT_SORT_OPTIONS.map(item => item.value)).toEqual<KbSortBy[]>(['updated', 'size', 'type', 'name']);
    const selected = CONTENT_SORT_OPTIONS.find(item => item.value === 'updated');
    expect(selected?.checked('updated')).toBe(true);
    expect(CONTENT_SORT_OPTIONS[1].checked('updated')).toBe(false);
    const markup = toolbar();
    const trigger = /<button[^>]*data-kb-sort=""[^>]*>([\s\S]*?)<\/button>/u.exec(markup)?.[0] ?? '';
    expect(trigger).toContain('排序');
    expect(markup).toContain('aria-checked="true"');
    expect(markup).not.toContain('aria-checked="false" aria-checked="true"');
  });

it('marks the glossary entry busy while disabled and carries the focus trigger', () => {
    const markup = toolbar({ busy: true });
    expect(markup).toContain('data-kb-glossary-entry');
    expect(markup).toContain('aria-busy="true"');
    expect(markup).toContain('is-disabled');
    const source = readFileSync('src/renderer-next/src/components/KnowledgeContentToolbar.tsx', 'utf8');
    expect(source).toContain('glossaryTriggerRef');
    expect(source).toContain('buttonRef={glossaryTriggerRef}');
  });

  it('hides glossary and import writes for external content', () => {
    const markup = toolbar({ showGlossary: false, canImport: false, canCreateFolder: false });
    expect(markup).not.toContain('data-kb-glossary-entry');
    expect(markup).not.toContain('data-kb-content-import');
    expect(markup).not.toContain('添加资料');
  });

  it('uses one add-content action for the empty library and import menu', () => {
    const source = readFileSync('src/renderer-next/src/components/KnowledgeContentToolbar.tsx', 'utf8');
    expect(source).toContain('onImport(item.kind)');
    expect(source).toContain('importTrigger.current?.click()');
    const empty = toolbar({ count: 0, libraryEmpty: true });
    expect(empty).toContain('这里还没有资料');
    expect(empty).toContain('支持文件、文件夹、网页等多种方式导入');
    expect(empty).not.toContain('笔记');
    expect(empty).toContain('data-kb-empty-block');
    expect(empty).toContain('is-panel');
    expect(empty).toContain('data-kb-empty-add-content');
    expect(empty).toContain('添加资料');
  });
});

describe('legacy import menu composition', () => {
  it('hides legacy note import actions while retaining the dispatch contract', () => {
    const source = readFileSync('src/renderer-next/src/components/KnowledgeContentToolbar.tsx', 'utf8');
    expect(source).toContain('KB_NOTES_UI_ENABLED');
    expect(source).toContain("onImport('note-new')");
    expect(source).toContain("onImport('note-import')");
  });

  it('keeps five available top-level actions and omits note create/import', () => {
    const markup = toolbar();
    const topLevel = [...markup.matchAll(/data-kb-import-menu-top="([^"]+)"/g)].map(match => match[1]);
    expect(topLevel).toEqual(['files', 'folder', 'transfer', 'web', 'folder-new']);
    expect(markup).not.toContain('data-kb-import-menu-note');
    expect(markup).not.toContain('data-kb-import-note-submenu');
    expect(markup).not.toContain('data-kb-import-menu-item="note-new"');
    expect(markup).not.toContain('data-kb-import-menu-item="note-import"');
    expect(markup).not.toContain('笔记');
    expect(markup).toContain('本地文件');
    expect(markup).toContain('本地文件夹');
    expect(markup).toContain('个人知识库');
    expect(markup).toContain('网页链接');
    expect(markup).not.toContain('录音纪要');
    expect(markup).toContain('新建文件夹');
  });

  it('guards menu keys from IME and supports visible-item roving focus', async () => {
    const { moveMenuFocus } = await import('../../src/renderer-next/src/components/KnowledgeContentToolbar.tsx');
    const first = { focus: vi.fn() } as unknown as HTMLButtonElement;
    const second = { focus: vi.fn() } as unknown as HTMLButtonElement;
    const host = {
      querySelectorAll: vi.fn(() => [first, second]),
    } as unknown as HTMLDivElement;
    const priorDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = { activeElement: first };
    const event = {
      nativeEvent: { isComposing: false }, keyCode: 0, key: 'ArrowDown',
      preventDefault: vi.fn(), stopPropagation: vi.fn(), currentTarget: host,
    } as unknown as ReactKeyboardEvent<HTMLDivElement>;
    moveMenuFocus(event, '[data-kb-import-menu-item]:not(:disabled):not([hidden])');
    expect(second.focus).toHaveBeenCalled();
    expect(event.preventDefault).toHaveBeenCalled();

    const composing = {
      nativeEvent: { isComposing: true }, keyCode: 229, key: 'ArrowDown',
      preventDefault: vi.fn(), stopPropagation: vi.fn(), currentTarget: host,
    } as unknown as ReactKeyboardEvent<HTMLDivElement>;
    moveMenuFocus(composing, '[data-kb-import-menu-item]:not(:disabled):not([hidden])');
    expect(composing.preventDefault).not.toHaveBeenCalled();
    if (priorDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = priorDocument;
  });

  it('restores trigger focus after Escape and focuses the first item after opening', () => {
    const source = readFileSync('src/renderer-next/src/components/KnowledgeContentToolbar.tsx', 'utf8');
    expect(source).toContain('importTrigger.current?.focus()');
    expect(source).toContain("querySelector<HTMLButtonElement>('[data-kb-import-menu-item]:not(:disabled):not([hidden])')");
    expect(source).toContain('hidden={!noteMenuOpen}');
  });
});
