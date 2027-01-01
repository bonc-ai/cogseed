import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  calls: [] as Array<{ op: string; args: unknown[] }>,
  failDelete: '' as string,
}));

vi.mock('../../../src/main/features/users', () => ({
  getActiveUserId: () => 'u1',
  getActiveUserGeneration: () => 1,
}));

vi.mock('../../../src/main/features/recycle_bin', () => ({
  createAppRecycleBatchForCloudEntry: async (uid: string, path: string, kind: string, options?: unknown) => {
    state.calls.push({ op: 'recycle-global', args: [uid, path, kind, options] });
    return { id: path };
  },
}));

vi.mock('../../../src/main/features/contexts', () => ({
  resolveContextEntryAbsPathForUser: (uid: string, rel: string) => `/global/${uid}/${rel}`,
  copyContextEntryFromPathForUser: async (uid: string, source: string, target: string) => {
    state.calls.push({ op: 'copy-global', args: [source, target] });
    if (target.includes('conflict')) return { ok: false, error: 'target_exists' };
    return { ok: true, path: target, fileCount: 1, bytes: 10 };
  },
  deleteContextTargetForUser: (uid: string, rel: string) => {
    state.calls.push({ op: 'delete-global', args: [uid, rel] });
    return state.failDelete === `global:${rel}`
      ? { ok: false, error: 'delete_failed' }
      : { ok: true, deletedPaths: [rel] };
  },
  renameContextEntryForUser: (uid: string, source: string, target: string) => {
    state.calls.push({ op: 'move-global', args: [uid, source, target] });
    return { ok: true, src: source, dst: target };
  },
}));

vi.mock('../../../src/main/features/cognition/source-removal', () => ({
  recordRemovedContextFiles: async (userId: string, paths: string[]) => {
    state.calls.push({ op: 'record-removed-contexts', args: [userId, paths] });
    return { removedSourceIds: paths, failedSourceIds: [] };
  },
}));

vi.mock('../../../src/main/features/project_files', () => ({
  resolveSpaceEntryAbsPath: async (_uid: string, pid: string, rel: string) => ({
    ok: true,
    absPath: `/spaces/${pid}/${rel}`,
    type: rel.includes('.') ? 'file' : 'dir',
  }),
  copySpaceEntryFromPath: async (_uid: string, pid: string, source: string, target: string) => {
    state.calls.push({ op: 'copy-space', args: [pid, source, target] });
    if (target.includes('unsupported')) return { ok: false, error: 'unsupported_destination' };
    return { ok: true, name: target, fileCount: 1, bytes: 10 };
  },
  deleteSpaceEntry: async (_uid: string, pid: string, rel: string) => {
    state.calls.push({ op: 'delete-space', args: [pid, rel] });
    return state.failDelete === `space:${pid}:${rel}` ? { ok: false, error: 'delete_failed' } : { ok: true };
  },
  renameSpaceFile: async (_uid: string, pid: string, source: string, target: string) => {
    state.calls.push({ op: 'move-space', args: [pid, source, target] });
    return { ok: true, oldName: source, name: target, type: 'file' };
  },
}));

beforeEach(() => {
  state.calls.length = 0;
  state.failDelete = '';
  vi.resetModules();
});

async function transfer(request: any) {
  const mod = await import('../../../src/main/features/library_transfer');
  return mod.transferLibraryEntries('u1', request);
}

describe('library_transfer', () => {
  it('copies project entries into the global Library', async () => {
    const result = await transfer({
      mode: 'copy',
      source: { scope: 'space', spaceId: 'p1' },
      paths: ['notes/report.md'],
      destination: { scope: 'global', dir: 'imports' },
    });

    expect(result).toMatchObject({ ok: true, succeeded: 1, failed: 0 });
    expect(state.calls).toContainEqual({
      op: 'copy-global',
      args: ['/spaces/p1/notes/report.md', 'imports/report.md'],
    });
  });

  it('moves across projects by copying before deleting the source', async () => {
    const result = await transfer({
      mode: 'move',
      source: { scope: 'space', spaceId: 'p1' },
      paths: ['folder'],
      destination: { scope: 'space', spaceId: 'p2', dir: 'archive' },
    });

    expect(result).toMatchObject({ ok: true, succeeded: 1, failed: 0 });
    expect(state.calls.map((row) => row.op)).toEqual(['copy-space', 'delete-space']);
  });

  it('uses an in-place rename for a move within one Library', async () => {
    const result = await transfer({
      mode: 'move',
      source: { scope: 'space', spaceId: 'p1' },
      paths: ['note.md'],
      destination: { scope: 'space', spaceId: 'p1', dir: 'archive' },
    });

    expect(result).toMatchObject({ ok: true, succeeded: 1, failed: 0 });
    expect(state.calls).toEqual([{ op: 'move-space', args: ['p1', 'note.md', 'archive/note.md'] }]);
  });

  it('copies within one Library without deleting the source', async () => {
    const result = await transfer({
      mode: 'copy',
      source: { scope: 'global' },
      paths: ['note.md'],
      destination: { scope: 'global', dir: 'archive' },
    });

    expect(result).toMatchObject({ ok: true, succeeded: 1, failed: 0 });
    expect(state.calls).toEqual([{ op: 'copy-global', args: ['/global/u1/note.md', 'archive/note.md'] }]);
  });

  it('reports unsupported destinations per item while allowing the rest of a batch', async () => {
    const result = await transfer({
      mode: 'copy',
      source: { scope: 'global' },
      paths: ['conflict.md', 'unsupported.mov'],
      destination: { scope: 'space', spaceId: 'p1', dir: '' },
    });

    expect(result).toMatchObject({ ok: true, succeeded: 1, failed: 1 });
    expect(result.ok && result.results).toContainEqual(expect.objectContaining({
      source: 'unsupported.mov', ok: false, error: 'unsupported_destination',
    }));
  });

  it('does not overwrite a conflicting destination', async () => {
    const result = await transfer({
      mode: 'copy',
      source: { scope: 'space', spaceId: 'p1' },
      paths: ['conflict.md'],
      destination: { scope: 'global', dir: '' },
    });

    expect(result).toMatchObject({
      ok: true,
      succeeded: 0,
      failed: 1,
      results: [{ source: 'conflict.md', ok: false, error: 'target_exists' }],
    });
    expect(state.calls).toEqual([{ op: 'copy-global', args: ['/spaces/p1/conflict.md', 'conflict.md'] }]);
  });

  it('deduplicates children when their selected parent is transferred', async () => {
    const result = await transfer({
      mode: 'copy',
      source: { scope: 'global' },
      paths: ['folder/file.md', 'folder', 'other.md'],
      destination: { scope: 'space', spaceId: 'p1', dir: '' },
    });

    expect(result).toMatchObject({ ok: true, succeeded: 2, failed: 0, skippedNested: 1 });
    expect(state.calls.filter((row) => row.op === 'copy-space')).toHaveLength(2);
  });

  it('keeps the source and rolls back the destination when source deletion fails', async () => {
    state.failDelete = 'global:note.md';
    const result = await transfer({
      mode: 'move',
      source: { scope: 'global' },
      paths: ['note.md'],
      destination: { scope: 'space', spaceId: 'p1', dir: '' },
    });

    expect(result).toMatchObject({
      ok: true,
      succeeded: 0,
      failed: 1,
      results: [{ error: 'source_delete_failed' }],
    });
    expect(state.calls.map((row) => row.op)).toEqual(['copy-space', 'recycle-global', 'delete-global', 'delete-space']);
  });

  it('records a global source removal only after a cross-Library move succeeds', async () => {
    const result = await transfer({
      mode: 'move',
      source: { scope: 'global' },
      paths: ['note.md'],
      destination: { scope: 'space', spaceId: 'p1', dir: '' },
    });

    expect(result).toMatchObject({ ok: true, succeeded: 1, failed: 0 });
    expect(state.calls).toEqual([
      { op: 'copy-space', args: ['p1', '/global/u1/note.md', 'note.md'] },
      { op: 'recycle-global', args: ['u1', 'cloud/contexts/note.md', 'context', { strict: true, targetPath: 'cloud/contexts/note.md' }] },
      { op: 'delete-global', args: ['u1', 'note.md'] },
      { op: 'record-removed-contexts', args: ['u1', ['note.md']] },
    ]);
  });

  it('rejects copying a folder into its own descendant', async () => {
    const result = await transfer({
      mode: 'copy',
      source: { scope: 'global' },
      paths: ['folder'],
      destination: { scope: 'global', dir: 'folder/child' },
    });

    expect(result).toMatchObject({ ok: true, succeeded: 0, failed: 1, results: [{ error: 'invalid_target' }] });
    expect(state.calls).toEqual([]);
  });
});
