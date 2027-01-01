import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  calls: [] as Array<{ op: string; args: unknown[] }>,
  activeUserId: 'u1',
  activeGeneration: 1,
  switchAfterCopy: false,
  recycleFail: false,
}));

vi.mock('../../../src/main/features/users', () => ({
  getActiveUserId: () => state.activeUserId,
  getActiveUserGeneration: () => state.activeGeneration,
}));

vi.mock('../../../src/main/features/contexts', () => ({
  resolveContextEntryAbsPathForUser: (uid: string, rel: string) => `/u/${uid}/${rel}`,
  listContextChildAbsPathsForUser: (uid: string, rel: string) => [`/u/${uid}/${rel}/note.md`],
  copyContextEntryFromPathForUser: (uid: string, source: string, target: string) => {
    state.calls.push({ op: 'copy-global', args: [uid, source, target] });
    if (state.switchAfterCopy) {
      state.activeUserId = 'u2';
      state.activeGeneration = 2;
    }
    return { ok: true, path: target, fileCount: 1, bytes: 8 };
  },
  renameContextEntryForUser: (uid: string, source: string, target: string) => {
    state.calls.push({ op: 'move-global', args: [uid, source, target] });
    return { ok: true, src: source, dst: target };
  },
  deleteContextTargetForUser: (uid: string, rel: string) => {
    state.calls.push({ op: 'delete-global', args: [uid, rel] });
    return { ok: true, deletedPaths: [rel] };
  },
}));

vi.mock('../../../src/main/features/project_files', () => ({
  resolveSpaceEntryAbsPath: async (uid: string, sid: string, rel: string) => ({
    ok: true, absPath: `/u/${uid}/spaces/${sid}/${rel}`, type: 'file',
  }),
  copySpaceEntryFromPath: async (uid: string, sid: string, source: string, target: string) => {
    state.calls.push({ op: 'copy-space', args: [uid, sid, source, target] });
    if (state.switchAfterCopy) {
      state.activeUserId = 'u2';
      state.activeGeneration = 2;
    }
    return { ok: true, name: target, fileCount: 1, bytes: 8 };
  },
  deleteSpaceEntry: async (uid: string, sid: string, rel: string, options?: unknown) => {
    state.calls.push({ op: 'delete-space', args: [uid, sid, rel, options] });
    return { ok: true, recycled: true };
  },
  renameSpaceFile: async (uid: string, sid: string, source: string, target: string) => {
    state.calls.push({ op: 'move-space', args: [uid, sid, source, target] });
    return { ok: true };
  },
}));

vi.mock('../../../src/main/features/recycle_bin', () => ({
  createAppRecycleBatchForCloudEntry: async (
    uid: string,
    path: string,
    kind: string,
    options?: { strict?: boolean },
  ) => {
    state.calls.push({ op: 'recycle-global', args: [uid, path, kind, options] });
    if (state.recycleFail) return null;
    return { id: 'batch', ...options };
  },
}));

vi.mock('../../../src/main/features/cognition/source-removal', () => ({
  recordRemovedContextFiles: async (uid: string, paths: string[]) => {
    state.calls.push({ op: 'record-removed', args: [uid, paths] });
    return { removedSourceIds: paths, failedSourceIds: [] };
  },
}));

beforeEach(() => {
  state.calls.length = 0;
  state.activeUserId = 'u1';
  state.activeGeneration = 1;
  state.switchAfterCopy = false;
  state.recycleFail = false;
  vi.resetModules();
});

async function transfer(request: any) {
  const mod = await import('../../../src/main/features/library_transfer');
  return mod.transferLibraryEntries('u1', request);
}

describe('library transfer security', () => {
  it('archives global and workspace sources before recoverable cross-library move deletion', async () => {
    const globalResult = await transfer({
      mode: 'move',
      source: { scope: 'global' },
      paths: ['note.md'],
      destination: { scope: 'space', spaceId: 'sp_doc123', dir: 'archive' },
    });
    expect(globalResult).toMatchObject({ ok: true, succeeded: 1 });
    expect(state.calls.filter(row => row.op === 'recycle-global')).toEqual([
      { op: 'recycle-global', args: ['u1', 'cloud/contexts/note.md', 'context', { strict: true, targetPath: 'cloud/contexts/note.md' }] },
    ]);
    expect(state.calls.filter(row => row.op === 'delete-global')).toEqual([
      { op: 'delete-global', args: ['u1', 'note.md'] },
    ]);

    state.calls.length = 0;
    const spaceResult = await transfer({
      mode: 'move',
      source: { scope: 'space', spaceId: 'sp_from123' },
      paths: ['note.md'],
      destination: { scope: 'global' },
    });
    expect(spaceResult).toMatchObject({ ok: true, succeeded: 1 });
    const recycledSpace = state.calls.find(row => row.op === 'delete-space');
    expect(recycledSpace?.args[3]).toMatchObject({ recycle: true, assertCurrent: expect.any(Function) });
    expect(state.calls.filter(row => row.op === 'recycle-global')).toHaveLength(0);
  });

  it('aborts when archive creation fails and does not delete the source', async () => {
    state.recycleFail = true;
    const result = await transfer({
      mode: 'move',
      source: { scope: 'global' },
      paths: ['note.md'],
      destination: { scope: 'space', spaceId: 'sp_doc123' },
    });
    expect(result).toMatchObject({ ok: true, succeeded: 0, failed: 1, results: [{ error: 'source_delete_failed' }] });
    expect(state.calls.filter(row => row.op === 'delete-global')).toHaveLength(0);
  });

  it('rejects an item when the active user changes during destination copy', async () => {
    state.switchAfterCopy = true;
    const result = await transfer({
      mode: 'move',
      source: { scope: 'space', spaceId: 'sp_from123' },
      paths: ['note.md'],
      destination: { scope: 'global' },
    });
    expect(result).toMatchObject({ ok: true, succeeded: 0, failed: 1, results: [{ error: 'account_changed' }] });
    expect(state.calls.filter(row => row.op === 'delete-space')).toHaveLength(0);
    expect(state.calls.filter(row => row.op === 'recycle-global')).toHaveLength(0);
  });

  it('returns a migration receipt with a visible reconcile failure', async () => {
    const mod = await import('../../../src/main/features/library_transfer');
    const result = await mod.migratePersonalLibrary('u1', 'old', 'new', async () => {
      throw new Error('index unavailable');
    });
    expect(result).toMatchObject({ ok: true, reconcileError: 'index unavailable' });
    expect(state.calls.filter(row => row.op === 'copy-global')).toEqual([
      { op: 'copy-global', args: ['u1', '/u/u1/old/note.md', 'new/note.md'] },
    ]);
  });
});
