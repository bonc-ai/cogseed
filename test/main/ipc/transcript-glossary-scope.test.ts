import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../../src/main/features/spaces', () => ({
  spaceExists: vi.fn(async (_userId: string, spaceId: string) => spaceId === 'owned-space'),
}));
vi.mock('../../../src/main/model/core-agent/session-store', () => ({
  captureSessionAccountGuard: vi.fn(() => () => true),
}));
const glossaryCalls: Array<unknown> = [];
vi.mock('../../../src/main/features/transcript_glossary', () => ({
  listEntries: vi.fn((_userId: string, _filter: unknown, scope: unknown) => {
    glossaryCalls.push(scope);
    return [];
  }),
  readMeta: vi.fn(() => ({ lastReconcileAt: 0, ownerNote: '', queryRewrite: false })),
}));

import { invokeHandlers } from '../../../src/main/ipc/transcript';

const ctx = { userId: 'user-1' };

beforeEach(() => { glossaryCalls.length = 0; });

describe('transcript glossary IPC scope authorization', () => {
  it('accepts personal and user-owned workspace scopes', async () => {
    await invokeHandlers['transcript.glossary.list']({ scope: { kind: 'personal', spaceId: null } }, ctx as never);
    await invokeHandlers['transcript.glossary.list']({ scope: { kind: 'workspace', spaceId: 'owned-space' } }, ctx as never);
    expect(glossaryCalls).toEqual([
      { kind: 'personal' },
      { kind: 'workspace', workspaceId: 'owned-space' },
    ]);
  });

  it('rejects malformed or foreign workspace ownership before touching the feature', async () => {
    await expect(invokeHandlers['transcript.glossary.list'](
      { scope: { kind: 'workspace', spaceId: 'foreign-space' } }, ctx as never,
    )).rejects.toThrow('workspace glossary scope is not owned by this user');
    await expect(invokeHandlers['transcript.glossary.list'](
      { scope: { kind: 'workspace', spaceId: '../escape' } }, ctx as never,
    )).rejects.toThrow('workspace glossary scope requires a valid space id');
    await expect(invokeHandlers['transcript.glossary.list'](
      { scope: { kind: 'personal', spaceId: 'owned-space' } }, ctx as never,
    )).rejects.toThrow('personal glossary scope cannot own a space');
    expect(glossaryCalls).toEqual([]);
  });
});
