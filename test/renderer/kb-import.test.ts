import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.fn();

beforeEach(() => {
  invoke.mockReset();
  if (!globalThis.window) (globalThis as any).window = globalThis;
  Object.defineProperty(window, 'cogseed', { configurable: true, value: { invoke } });
});

describe('knowledge base import APIs', () => {
  it('routes a web import to the active library and target directory', async () => {
    invoke.mockResolvedValue({ ok: true, fileName: 'Page.md' });
    const { importWebUrl } = await import('../../src/renderer-next/src/api/kbImport');
    await expect(importWebUrl({ scope: { kind: 'personal', spaceId: null, dir: 'notes' }, url: 'https://example.com' }))
      .resolves.toEqual({ ok: true, fileName: 'Page.md' });
    expect(invoke).toHaveBeenCalledWith('kb.importWebUrl', { dir: 'notes', url: 'https://example.com' });
    await importWebUrl({ scope: { kind: 'workspace', spaceId: 'sp_doc123', dir: 'docs' }, url: 'http://example.com' });
    expect(invoke).toHaveBeenLastCalledWith('kb.importWebUrl', { dir: 'docs', spaceId: 'sp_doc123', url: 'http://example.com' });
  });

  it('sends skip by default and duplicate only after an explicit conflict confirmation', async () => {
    invoke.mockResolvedValue({ ok: true, mode: 'copy', results: [{ source: 'a.md', destination: 'a.md', ok: true }], succeeded: 1, failed: 0, skippedNested: 0 });
    const { transferLibraryEntries } = await import('../../src/renderer-next/src/api/kbImport');
    const source = { scope: 'global' as const };
    await transferLibraryEntries({ mode: 'copy', source, paths: ['a.md'], destination: { scope: 'space', spaceId: 'sp_doc123', dir: '' } });
    expect(invoke).toHaveBeenLastCalledWith('library.transfer', expect.objectContaining({ collision: 'skip' }));
    await transferLibraryEntries({ mode: 'copy', source, paths: ['a.md'], destination: { scope: 'space', spaceId: 'sp_doc123', dir: '' }, confirmDuplicates: true });
    expect(invoke).toHaveBeenLastCalledWith('library.transfer', expect.objectContaining({ collision: 'duplicate' }));
  });

  it('rejects read-only external libraries before invoking', async () => {
    const { importWebUrl } = await import('../../src/renderer-next/src/api/kbImport');
    await expect(importWebUrl({ scope: { kind: 'external', spaceId: null, dir: 'external' }, url: 'https://example.com' }))
      .rejects.toThrow('read-only');
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('knowledge base note import APIs', () => {
  it('wires import-menu note actions to create and scoped import flows', async () => {
    const source = readFileSync('src/renderer-next/src/components/KnowledgeBasePage.tsx', 'utf8');
    expect(source).toContain("kind === 'note-import') void importEntries('file', 'notes')");
    expect(source).toContain("setNotesCreateRequest(value => value + 1)");
    expect(source).toContain('confirmDirectory: currentPath');
  });

  it('routes note imports through the scoped notes directory', async () => {
    invoke.mockResolvedValue({ canceled: true });
    const { pickAndImportKbFiles } = await import('../../src/renderer-next/src/api/kb');
    await pickAndImportKbFiles('notes', 'sp_notes123');
    expect(invoke).toHaveBeenLastCalledWith('spaces.files.pickAndUpload', { spaceId: 'sp_notes123', targetDir: 'notes' });
  });

  it('scopes note reads and writes to workspace spaceId', async () => {
    invoke.mockImplementation(async (_channel, payload) => {
      if (_channel === 'contexts.tree') return { tree: [] };
      if (_channel === 'spaces.files.tree') return { tree: [] };
      if (_channel === 'spaces.files.delete') return { ok: true, recycled: true };
      return { ok: true, path: payload?.path ?? payload?.name, content: '# Note' };
    });
    const notes = await import('../../src/renderer-next/src/api/kbNotes');
    await expect(notes.createNote('notes/A.md', '# A', '')).rejects.toThrow('workspace notes require spaceId');
    expect(() => notes.saveNote('notes/A.md', '# A', '')).toThrow('workspace notes require spaceId');
    await expect(notes.readNote('notes/A.md', '')).rejects.toThrow('workspace notes require spaceId');
    await expect(notes.deleteNote('notes/A.md', '')).rejects.toThrow('workspace notes require spaceId');

    await notes.readNotes('sp_notes123');
    expect(invoke).toHaveBeenLastCalledWith('spaces.files.tree', { spaceId: 'sp_notes123' });
    await notes.readNote('notes/A.md', 'sp_notes123');
    expect(invoke).toHaveBeenLastCalledWith('spaces.files.readText', { spaceId: 'sp_notes123', name: 'notes/A.md' });
    await notes.createNote('notes/A.md', '# A', 'sp_notes123');
    expect(invoke).toHaveBeenCalledWith('spaces.files.createText', { spaceId: 'sp_notes123', name: 'notes/A.md' });
    expect(invoke).toHaveBeenLastCalledWith('spaces.files.updateText', { spaceId: 'sp_notes123', name: 'notes/A.md', content: '# A' });
    await notes.saveNote('notes/A.md', '# A', 'sp_notes123');
    expect(invoke).toHaveBeenLastCalledWith('spaces.files.updateText', { spaceId: 'sp_notes123', name: 'notes/A.md', content: '# A' });
    await notes.deleteNote('notes/A.md', 'sp_notes123');
    expect(invoke).toHaveBeenLastCalledWith('spaces.files.delete', { spaceId: 'sp_notes123', name: 'notes/A.md' });
  });

  it('archives a workspace note from its owning space', async () => {
    invoke.mockResolvedValue({ ok: true, mode: 'move', results: [{ source: 'notes/A.md', destination: 'A.md', ok: true }], succeeded: 1, failed: 0, skippedNested: 0 });
    const { archiveNote } = await import('../../src/renderer-next/src/api/kbNotes');
    await archiveNote('notes/A.md', { scope: 'global', dir: '' }, 'sp_notes123');
    expect(invoke).toHaveBeenLastCalledWith('library.transfer', expect.objectContaining({
      mode: 'move', source: { scope: 'space', spaceId: 'sp_notes123' }, paths: ['notes/A.md'],
    }));
    await expect(archiveNote('notes/A.md', { scope: 'global', dir: '' }, '')).rejects.toThrow('workspace notes require spaceId');
  });
});
