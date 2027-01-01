import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  calls: [] as Array<{ op: string; args: unknown[] }>,
  missing: new Set<string>(),
}));

vi.mock('../../../src/main/features/users', () => ({
  getActiveUserId: () => 'u1',
  getActiveUserGeneration: () => 1,
}));

vi.mock('../../../src/main/features/contexts', () => ({
  resolveContextEntryAbsPathForUser: (_uid: string, rel: string) => `/global/${rel}`,
  resolveContextEntryAbsPathForUser: (_uid: string, rel: string) => {
    if (state.missing.has(rel)) throw new Error(`not found: ${rel}`);
    return `/contexts/${rel}`;
  },
  listContextChildAbsPathsForUser: (_uid: string, rel: string) => {
    if (state.missing.has(rel)) throw new Error('not found');
    if (rel === 'empty') return [];
    return ['/contexts/source/alpha.md', '/contexts/source/docs', '/contexts/source/conflict.md'];
  },
  copyContextEntryFromPathForUser: async (_uid: string, source: string, target: string) => {
    state.calls.push({ op: 'copy', args: [source, target] });
    if (target.endsWith('conflict.md')) return { ok: false, error: 'target_exists' };
    if (target.endsWith('boom.md')) return { ok: false, error: 'disk_failed' };
    return { ok: true, path: target, fileCount: 1, bytes: 8 };
  },
  copyContextEntryFromPathSource: undefined,
}));

vi.mock('../../../src/main/features/project_files', () => ({
  resolveSpaceEntryAbsPath: async () => ({ ok: true, absPath: '/space/entry' }),
  copySpaceEntryFromPath: async (_uid: string, _sid: string, source: string, target: string) => {
    state.calls.push({ op: 'copy-space', args: [source, target] });
    if (target === 'conflict.md') return { ok: false, error: 'target_exists' };
    return { ok: true, name: target, fileCount: 1, bytes: 8 };
  },
  deleteSpaceEntry: async () => ({ ok: true }),
  renameSpaceFile: async (_uid: string, _sid: string, source: string, target: string) => {
    state.calls.push({ op: 'move-space', args: [source, target] });
    if (target.endsWith('conflict.md')) return { ok: false, error: 'destination already exists' };
    return { ok: true };
  },
}));

beforeEach(() => {
  state.calls.length = 0;
  state.missing = new Set();
  vi.resetModules();
});

async function transfer(request: unknown) {
  const mod = await import('../../../src/main/features/library_transfer');
  return mod.transferLibraryEntries('u1', request as Parameters<typeof mod.transferLibraryEntries>[1]);
}

async function migrate(from: string, to: string, reconcile?: () => Promise<unknown>) {
  const mod = await import('../../../src/main/features/library_transfer');
  return mod.migratePersonalLibrary('u1', from, to, reconcile);
}

describe('library transfer edge semantics', () => {
  it('migrates personal library children with copy semantics and reconciles once', async () => {
    let reconciles = 0;
    const result = await migrate('source', 'target', async () => { reconciles += 1; });
    expect(result).toMatchObject({ ok: true, succeeded: 2, failed: 0, skipped: 1 });
    expect(reconciles).toBe(1);
    expect(state.calls).toHaveLength(3);
    expect(state.calls.every(row => row.op === 'copy')).toBe(true);
  });

  it('rejects missing or unsafe library names without copying', async () => {
    state.missing = new Set(['gone']);
    await expect(migrate('gone', 'target')).resolves.toEqual({ ok: false, error: 'not_found' });
    await expect(migrate('source', 'gone')).resolves.toEqual({ ok: false, error: 'not_found' });
    await expect(migrate('a/b', 'target')).resolves.toEqual({ ok: false, error: 'invalid_library' });
    await expect(migrate('.hidden', 'target')).resolves.toEqual({ ok: false, error: 'invalid_library' });
    expect(state.calls).toEqual([]);
  });

  it('keeps migration conflicts as skips and counts non-conflict failures separately', async () => {
    const mod = await import('../../../src/main/features/library_transfer');
    const original = mod;
    void original;
    state.calls.length = 0;
    const result = await migrate('source', 'target');
    expect(result.ok && result.results.find(row => row.source === 'conflict.md')).toMatchObject({
      ok: false, error: 'target_exists',
    });
    expect(result).toMatchObject({ succeeded: 2, skipped: 1, failed: 0 });
  });

  it('uses a safe duplicate target only after an explicit conflict confirmation', async () => {
    const result = await transfer({
      mode: 'copy',
      source: { scope: 'global' },
      paths: ['conflict.md'],
      destination: { scope: 'space', spaceId: 'p1' },
    });
    expect(result).toMatchObject({ ok: true, succeeded: 0, failed: 1 });

    const retry = await transfer({
      mode: 'copy',
      source: { scope: 'global' },
      paths: ['conflict.md'],
      destination: { scope: 'space', spaceId: 'p1' },
      collision: 'duplicate',
    });
    expect(retry).toMatchObject({ ok: true, succeeded: 1, failed: 0 });
    expect(retry.ok && retry.results[0].destination).not.toBe('conflict.md');
    expect(retry.ok && retry.results[0].destination).toContain('-copy-');
  });

  it('also duplicates an explicit same-library move conflict without overwriting', async () => {
    const result = await transfer({
      mode: 'move',
      source: { scope: 'space', spaceId: 'p1' },
      paths: ['conflict.md'],
      destination: { scope: 'space', spaceId: 'p1', dir: 'archive' },
      collision: 'duplicate',
    });
    expect(result).toMatchObject({ ok: true, succeeded: 1, failed: 0 });
    expect(state.calls[0].args[1]).toBe('archive/conflict.md');
    expect(state.calls[1].args[1]).toContain('-copy-');
  });
});
