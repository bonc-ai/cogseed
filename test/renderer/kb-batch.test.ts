import { beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.fn();

beforeEach(() => {
  invoke.mockReset();
  if (!globalThis.window) (globalThis as any).window = globalThis;
  Object.defineProperty(window, 'cogseed', { configurable: true, value: { invoke } });
});

describe('knowledge base batch API', () => {
  it('passes explicit scope and typed items to batch delete', async () => {
    invoke.mockResolvedValue({ results: [{ path: 'a.md', ok: true, recycled: true }], succeeded: 1, failed: 0, skippedNested: 0, recycled: 1 });
    const { deleteKbEntries } = await import('../../src/renderer-next/src/api/kbBatch');
    const receipt = await deleteKbEntries({
      scope: { kind: 'personal', spaceId: null, dir: '' },
      items: [{ path: 'a.md', type: 'file' }],
    });
    expect(receipt.results[0]).toMatchObject({ path: 'a.md', ok: true, recycled: true });
    expect(invoke).toHaveBeenCalledWith('kb.batchDelete', { scope: 'personal', items: [{ path: 'a.md', type: 'file' }] });
  });

  it('preserves recycle completeness and reconcile errors from the existing wire receipt', async () => {
    invoke.mockResolvedValue({
      results: [{ path: 'a.md', ok: true, recycled: false }],
      succeeded: 1, failed: 0, skippedNested: 0, recycled: 0,
      reconcileError: 'index locked',
    });
    const { deleteKbEntries } = await import('../../src/renderer-next/src/api/kbBatch');
    const receipt = await deleteKbEntries({
      scope: { kind: 'personal', spaceId: null, dir: '' },
      items: [{ path: 'a.md', type: 'file' }],
    });
    expect(receipt.recycled).toBe(0);
    expect(receipt.reconcileError).toBe('index locked');
    const source = await import('node:fs').then(fs => fs.readFileSync(
      'src/renderer-next/src/components/KnowledgeBasePage.tsx', 'utf8'));
    expect(source).toContain('receipt.recycled !== receipt.succeeded');
    expect(source).toContain('receipt.reconcileError');
    expect(source).toMatch(/isSameKbLibraryScope\(scope, makeKbLibraryScope/);
    expect(source).toMatch(/const busy = actionBusy \|\| importBusy \|\| transferBusy \|\| batchBusy;/);
    expect(source).toMatch(/setBatchSelected\(\[\]\);\s*\n\s*setBatchConfirm\(null\);/);
  });

  it('sends the workspace id and rejects external scopes locally', async () => {
    invoke.mockResolvedValue({ results: [], succeeded: 0, failed: 0, skippedNested: 0, recycled: 0 });
    const { deleteKbEntries, renameKbEntryScoped } = await import('../../src/renderer-next/src/api/kbBatch');
    await deleteKbEntries({ scope: { kind: 'workspace', spaceId: 'sp_doc123', dir: 'notes' }, items: [{ path: 'notes/a.md', type: 'file' }] });
    expect(invoke).toHaveBeenLastCalledWith('kb.batchDelete', {
      scope: 'workspace', spaceId: 'sp_doc123', items: [{ path: 'notes/a.md', type: 'file' }],
    });
    await expect(deleteKbEntries({ scope: { kind: 'external', spaceId: null, dir: 'external' }, items: [] })).rejects.toThrow('read-only');
    invoke.mockResolvedValue({ ok: true });
    await renameKbEntryScoped({ scope: { kind: 'personal', spaceId: null, dir: '' }, path: 'notes/a.md', nextName: 'b.md' });
    expect(invoke).toHaveBeenLastCalledWith('contexts.rename', { src: 'notes/a.md', dst: 'notes/b.md' });
  });
});
