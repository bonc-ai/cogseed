import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hasDroppedFiles, leftDropBoundary, readDroppedFiles } from '../../src/renderer-next/src/utils/fileDrop';

const invoke = vi.fn();
const importDroppedAttachments = vi.fn();
const importLocalFiles = vi.fn();

beforeEach(() => {
  invoke.mockReset();
  importDroppedAttachments.mockReset();
  importLocalFiles.mockReset();
  if (!globalThis.window) (globalThis as any).window = globalThis;
  Object.defineProperty(window, 'cogseed', {
    configurable: true,
    value: { invoke, importDroppedAttachments, importLocalFiles },
  });
});

describe('external file drag-and-drop helpers and bridge contracts', () => {
  it('detects external Files drags across array and DOMStringList-like types', () => {
    expect(hasDroppedFiles(null)).toBe(false);
    expect(hasDroppedFiles({ types: ['text/plain'] } as unknown as DataTransfer)).toBe(false);
    expect(hasDroppedFiles({ types: ['text/plain', 'Files'] } as unknown as DataTransfer)).toBe(true);
    const domStringListLike = { 0: 'Files', length: 1 } as unknown as readonly string[];
    expect(hasDroppedFiles({ types: domStringListLike } as unknown as DataTransfer)).toBe(true);

    const fakeFile = { name: 'a.md' } as File;
    expect(readDroppedFiles({ files: [fakeFile] as unknown as FileList })).toEqual([fakeFile]);
    const child = {};
    const parent = { contains: (target: unknown) => target === child } as unknown as EventTarget;
    expect(leftDropBoundary(null, null)).toBe(true);
    expect(leftDropBoundary(parent, child as EventTarget)).toBe(false);
    expect(leftDropBoundary(parent, {} as EventTarget)).toBe(true);
  });

  it('imports dropped composer attachments through personalBotDraftImportContract', async () => {
    const rev = 'a'.repeat(64);
    const expectedItem = { name: 'slides.pdf', bytes: 1024, kind: 'document', mtime: 1700000000, attachmentId: 'att-1', revision: rev };
    importDroppedAttachments.mockResolvedValue({
      ok: true,
      items: [expectedItem],
      errors: [],
    });
    const { importComposerDropped } = await import('../../src/renderer-next/src/api/composer');
    const handle = { draftCid: 'draft-1', bindingToken: 'tok-1', assistantId: 'bot-1', spaceId: 'sp-1' };
    const files = [{ name: 'slides.pdf' } as File];

    const res = await importComposerDropped(handle, files);
    expect(importDroppedAttachments).toHaveBeenCalledWith('draft-1', files, handle);
    expect(res.items).toEqual([expectedItem]);
    expect(res.errors).toEqual([]);

    importDroppedAttachments.mockResolvedValueOnce({ ok: false, error: 'no local paths' });
    await expect(importComposerDropped(handle, files)).rejects.toThrow('no local paths');
  });

  it('imports dropped KB files into personal contexts and workspace libraries with normalized target paths', async () => {
    const { importDroppedKbFiles } = await import('../../src/renderer-next/src/api/kb');
    const files = [{ name: 'doc.md' } as File];

    importLocalFiles.mockResolvedValueOnce({
      ok: true,
      scannedDirs: 1,
      files: [{ ok: true, name: 'doc.md', path: 'notes/doc.md' }],
    });
    const personal = await importDroppedKbFiles(files, 'notes');
    expect(importLocalFiles).toHaveBeenLastCalledWith('contexts', files, { targetDir: 'notes' });
    expect(personal).toEqual({
      ok: true,
      scannedDirs: 1,
      files: [{ ok: true, name: 'doc.md', path: 'notes/doc.md' }],
    });

    importLocalFiles.mockResolvedValueOnce({
      ok: true,
      files: [{ ok: true, name: 'doc.md', info: { relPath: 'guides/doc.md' } }],
    });
    const workspace = await importDroppedKbFiles(files, 'guides', 'sp_123');
    expect(importLocalFiles).toHaveBeenLastCalledWith('space', files, { targetDir: 'guides', spaceId: 'sp_123' });
    expect(workspace.files).toEqual([{ ok: true, name: 'doc.md', target: 'guides/doc.md' }]);
  });

  it('wires drag-and-drop surfaces on chat thread, composer, knowledge base, and unhandled document fallback', () => {
    const appSource = readFileSync('src/renderer-next/src/App.tsx', 'utf8');
    const composerSource = readFileSync('src/renderer-next/src/components/Composer.tsx', 'utf8');
    const kbPageSource = readFileSync('src/renderer-next/src/components/KnowledgeBasePage.tsx', 'utf8');
    const kbListSource = readFileSync('src/renderer-next/src/components/KnowledgeFileList.tsx', 'utf8');
    const kbDirSource = readFileSync('src/renderer-next/src/components/KnowledgeBaseDirectory.tsx', 'utf8');
    const docInteractions = readFileSync('src/renderer-next/src/components/useDocumentInteractions.ts', 'utf8');

    expect(appSource).toContain('libraryTarget.current.dropFiles');
    expect(composerSource).toContain('importComposerDropped');
    expect(composerSource).toContain('data-composer-drop-active');
    expect(kbPageSource).toContain('importDroppedKbFiles');
    expect(kbPageSource).toContain('data-kb-drop-active');
    expect(kbListSource).toContain('data-kb-drop-dir');
    expect(kbDirSource).toContain('data-kb-tree-drop-active');
    expect(docInteractions).toContain('preventUnhandledFileDrop');
  });
});
