import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ calls: [] as Array<{ op: string; args: unknown[] }> }));

vi.mock('../../../src/main/model/core-agent/session-store', () => ({
  captureSessionAccountGuard: () => () => {},
}));
vi.mock('../../../src/main/features/contexts', () => ({
  deleteContextTargetForUser: (uid: string, rel: string) => {
    state.calls.push({ op: 'delete-global', args: [uid, rel] });
    return { ok: true, deletedPaths: [rel] };
  },
}));
vi.mock('../../../src/main/features/cognition/source-removal', () => ({
  recordRemovedContextFiles: async () => ({ removedSourceIds: [], failedSourceIds: [] }),
}));
vi.mock('../../../src/main/features/recycle_bin', () => ({
  createAppRecycleBatchForCloudEntry: async (
    uid: string,
    path: string,
    kind: string,
    options?: { strict?: boolean },
  ) => {
    state.calls.push({ op: 'recycle', args: [uid, path, kind, options] });
    return path.endsWith('/missing.md') ? null : { id: path };
  },
}));
vi.mock('../../../src/main/features/project_files', () => ({
  deleteSpaceEntry: async (uid: string, sid: string, rel: string, options?: unknown) => {
    state.calls.push({ op: 'delete-space', args: [uid, sid, rel, options] });
    return { ok: true, recycled: true };
  },
}));

beforeEach(() => {
  state.calls.length = 0;
  vi.resetModules();
});

describe('knowledge base strict batch archive', () => {
  it('retains the original when no recycle snapshot was created', async () => {
    const { deleteKbEntries } = await import('../../../src/main/features/kb_batch');
    const receipt = await deleteKbEntries('u1', 'personal', undefined, [{ path: 'missing.md', type: 'file' }]);
    expect(receipt).toMatchObject({ failed: 1, succeeded: 0, recycled: 0 });
    expect(state.calls.map(call => call.op)).toEqual(['recycle']);
  });

  it('uses strict archive mode for personal recycle-before-delete', async () => {
    const mod = await import('../../../src/main/features/kb_batch');
    const receipt = await mod.deleteKbEntries('u1', 'personal', undefined, [
      { path: 'protected.md', type: 'file' },
    ]);
    expect(receipt).toMatchObject({ succeeded: 1, failed: 0, recycled: 1 });
    expect(state.calls).toContainEqual({
      op: 'recycle',
      args: ['u1', 'cloud/contexts/protected.md', 'context', { strict: true, targetPath: 'cloud/contexts/protected.md' }],
    });
    expect(state.calls).toContainEqual({ op: 'delete-global', args: ['u1', 'protected.md'] });
  });
});
