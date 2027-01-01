import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  KnowledgeFileContextMenu, fileContextActions, moveFileMenuFocus, type KbFileMenuAction,
} from '../../src/renderer-next/src/components/KnowledgeFileContextMenu.tsx';

type T = (key: string, fallback?: string) => string;
const t: T = (_key, fallback) => fallback ?? _key;

function actions(target: { path: string; type: 'file' | 'dir' } | null, readOnly = false): KbFileMenuAction[] {
  return fileContextActions({ target, readOnly });
}

describe('knowledge file context menu', () => {
  it('keeps the legacy file action order', () => {
    expect(actions({ path: 'docs/report.md', type: 'file' }).map(item => item.kind))
      .toEqual(['mindmap', 'rename', 'delete', 'reveal']);
  });

  it('gives folders only recycle-safe write actions', () => {
    expect(actions({ path: 'docs', type: 'dir' }).map(item => item.kind)).toEqual(['rename', 'delete']);
  });

  it('reduces external files to read-only reveal', () => {
    expect(actions({ path: 'external/report.md', type: 'file' }, true).map(item => item.kind)).toEqual(['reveal']);
    expect(actions({ path: 'external/folder', type: 'dir' }, true)).toEqual([]);
  });

  it('moves menu focus through the full keyboard contract', () => {
    expect(moveFileMenuFocus('ArrowDown', 0, 4)).toBe(1);
    expect(moveFileMenuFocus('ArrowDown', 3, 4)).toBe(0);
    expect(moveFileMenuFocus('ArrowUp', 0, 4)).toBe(3);
    expect(moveFileMenuFocus('ArrowUp', 2, 4)).toBe(1);
    expect(moveFileMenuFocus('Home', 2, 4)).toBe(0);
    expect(moveFileMenuFocus('End', 1, 4)).toBe(3);
    expect(moveFileMenuFocus('Enter', 1, 4)).toBe(1);
  });

  it('guards IME activation and returns focus to the originating row', () => {
    const source = readFileSync('src/renderer-next/src/components/KnowledgeFileContextMenu.tsx', 'utf8');
    expect(source).toContain('event.nativeEvent.isComposing || event.keyCode === 229');
    expect(source).toContain('keyboard.isComposing || keyboard.keyCode === 229');
    expect(source).toContain('keyboard.key === \'Escape\'');
    expect(source).toContain('trigger?.focus({ preventScroll: true })');
    expect(source).toMatch(/data-kb-file-context-target=\{target\.path\}/);
  });
});

describe('revealKbEntry renderer API', () => {
  it('calls kb.reveal with a relative entry and optional workspace id only', async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    if (!globalThis.window) (globalThis as any).window = globalThis;
    Object.defineProperty(window, 'cogseed', { configurable: true, value: { invoke } });
    const { revealKbEntry } = await import('../../src/renderer-next/src/api/kb.ts');
    await expect(revealKbEntry({ path: 'external/a.md' })).resolves.toEqual({ ok: true });
    expect(invoke).toHaveBeenCalledWith('kb.reveal', { path: 'external/a.md' });
    await revealKbEntry({ path: 'a.md', spaceId: 'sp_doc123' });
    expect(invoke).toHaveBeenLastCalledWith('kb.reveal', { path: 'a.md', spaceId: 'sp_doc123' });
  });
});
