import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  calls: [] as Array<{ op: string; args: unknown[] }>,
  recycleFail: new Set<string>(),
  deleteFail: new Set<string>(),
  guardFailIndex: new Set<number>(),
}));

vi.mock('../../../src/main/model/core-agent/session-store', () => ({
  captureSessionAccountGuard: (_uid: string) => () => {
    const index = state.calls.filter(row => row.op === 'guard').length;
    state.calls.push({ op: 'guard', args: [index] });
    if (state.guardFailIndex.has(index)) throw new Error('session account generation changed');
  },
}));

vi.mock('../../../src/main/features/contexts', () => ({
  deleteContextTargetForUser: (uid: string, rel: string) => {
    state.calls.push({ op: 'delete-global', args: [uid, rel] });
    if (state.deleteFail.has(rel)) return { ok: false, error: 'delete failed' };
    return { ok: true, deletedPaths: [rel] };
  },
}));

vi.mock('../../../src/main/features/cognition/source-removal', () => ({
  recordRemovedContextFiles: async (uid: string, paths: string[]) => {
    state.calls.push({ op: 'record-removed', args: [uid, paths] });
    return { removedSourceIds: paths, failedSourceIds: [] };
  },
}));

vi.mock('../../../src/main/features/recycle_bin', () => ({
  createAppRecycleBatchForCloudEntry: async (uid: string, path: string, kind: string) => {
    state.calls.push({ op: 'recycle', args: [uid, path, kind] });
    if (state.recycleFail.has(path.replace('cloud/contexts/', ''))) throw new Error('recycle failed');
    return { id: path };
  },
}));

vi.mock('../../../src/main/features/project_files', () => ({
  deleteSpaceEntry: async (uid: string, sid: string, rel: string) => {
    state.calls.push({ op: 'delete-space', args: [uid, sid, rel] });
    if (state.deleteFail.has(`${sid}:${rel}`)) return { ok: false, error: 'delete failed' };
    return { ok: true, recycled: true };
  },
}));

beforeEach(() => {
  state.calls.length = 0;
  state.recycleFail = new Set();
  state.deleteFail = new Set();
  state.guardFailIndex = new Set();
  vi.resetModules();
});

async function batch(scope: any, spaceId: string | undefined, items: any) {
  const mod = await import('../../../src/main/features/kb_batch');
  return mod.deleteKbEntries('u1', scope, spaceId, items);
}

describe('knowledge base batch deletion', () => {
  it('archives and deletes a personal file and an empty folder with per-item receipts', async () => {
    const receipt = await batch('personal', undefined, [
      { path: 'alpha.md', type: 'file' },
      { path: 'empty', type: 'dir' },
    ]);
    expect(receipt).toMatchObject({
      succeeded: 2, failed: 0, skippedNested: 0, recycled: 2,
      results: [
        { path: 'alpha.md', ok: true, recycled: true },
        { path: 'empty', ok: true, recycled: true },
      ],
    });
    expect(state.calls.filter(row => row.op === 'recycle')).toHaveLength(2);
    expect(state.calls.filter(row => row.op === 'delete-global')).toHaveLength(2);
  });

  it('keeps a receipt for a nested child and deletes only the selected parent', async () => {
    const receipt = await batch('personal', undefined, [
      { path: 'parent/child.md', type: 'file' },
      { path: 'parent', type: 'dir' },
      { path: 'standalone.md', type: 'file' },
    ]);
    expect(receipt).toMatchObject({
      succeeded: 2, failed: 1, skippedNested: 1,
      results: expect.arrayContaining([
        expect.objectContaining({ path: 'parent/child.md', ok: false, error: 'nested_parent_selected' }),
        expect.objectContaining({ path: 'parent', ok: true }),
        expect.objectContaining({ path: 'standalone.md', ok: true }),
      ]),
    });
    expect(state.calls.filter(row => row.op === 'delete-global').map(row => row.args[1]))
      .toEqual(['parent', 'standalone.md']);
  });

  it('fails archive creation without deleting the personal source', async () => {
    state.recycleFail = new Set(['protected.md']);
    const receipt = await batch('personal', undefined, [
      { path: 'protected.md', type: 'file' },
      { path: 'safe.md', type: 'file' },
    ]);
    expect(receipt).toMatchObject({
      succeeded: 1, failed: 1,
      results: expect.arrayContaining([
        expect.objectContaining({ path: 'protected.md', ok: false, error: 'recycle_failed' }),
        expect.objectContaining({ path: 'safe.md', ok: true }),
      ]),
    });
    expect(state.calls.filter(row => row.op === 'delete-global' && row.args[1] === 'protected.md')).toHaveLength(0);
  });

  it('deletes workspace entries through the space owner and rejects external scopes', async () => {
    const spaceReceipt = await batch('workspace', 'sp_doc123', [
      { path: 'notes/alpha.md', type: 'file' },
    ]);
    expect(spaceReceipt).toMatchObject({ succeeded: 1, failed: 0 });
    expect(state.calls).toContainEqual({ op: 'delete-space', args: ['u1', 'sp_doc123', 'notes/alpha.md'] });
    const external = await batch('external', undefined, [{ path: 'x.md', type: 'file' }]);
    expect(external).toMatchObject({ succeeded: 0, failed: 1, results: [{ error: 'external_forbidden' }] });
    expect(state.calls.filter(row => row.op.startsWith('delete'))).toHaveLength(1);
  });

  it('reports partial delete failure while preserving other successful receipts', async () => {
    state.deleteFail = new Set(['broken.md']);
    const receipt = await batch('personal', undefined, [
      { path: 'broken.md', type: 'file' },
      { path: 'good.md', type: 'file' },
    ]);
    expect(receipt).toMatchObject({
      succeeded: 1, failed: 1,
      results: [
        expect.objectContaining({ path: 'broken.md', ok: false }),
        expect.objectContaining({ path: 'good.md', ok: true }),
      ],
    });
  });

  it('rechecks the account before each item and marks the stale item only', async () => {
    state.guardFailIndex = new Set([0]);
    const receipt = await batch('personal', undefined, [
      { path: 'stale.md', type: 'file' },
      { path: 'fresh.md', type: 'file' },
    ]);
    expect(receipt).toMatchObject({
      succeeded: 1, failed: 1,
      results: [
        expect.objectContaining({ path: 'stale.md', ok: false, error: 'account_changed' }),
        expect.objectContaining({ path: 'fresh.md', ok: true }),
      ],
    });
    expect(state.calls.filter(row => row.op === 'guard').length).toBeGreaterThanOrEqual(2);
  });
});
