import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../../../src/main/features/kb_embed', () => ({
  embedTexts: async (texts: string[]) => texts.map((text) => {
    const vector = new Array(512).fill(0);
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
    vector[0] = (hash % 1000) / 1000;
    vector[1] = ((hash >>> 8) & 0xff) / 100;
    return vector;
  }),
  embedQuery: async () => new Array(512).fill(0),
  closeEmbedder: () => {},
}));

const UID = 'fixture-kb-rebuild';
let root: string;
let previousRoot: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kb-rebuild-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});
afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  vi.resetModules();
  fs.rmSync(root, { recursive: true, force: true });
});

it('rebuilds personal and space KB derived indexes through the existing local owners', async () => {
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const spaces = await import('../../../../src/main/features/spaces');
  const created = await spaces.createSpace(UID, { name: 'KB Space' });
  expect(created).toMatchObject({ ok: true });
  const spaceId = (created as { space: { space_id: string } }).space.space_id;
  const paths = await import('../../../../src/main/paths');
  fs.mkdirSync(paths.userContextsDir(UID), { recursive: true });
  fs.writeFileSync(path.join(paths.userContextsDir(UID), 'personal.md'), '# Personal\nDeterministic index fixture.');
  fs.mkdirSync(paths.spaceContextsDir(UID, spaceId), { recursive: true });
  fs.writeFileSync(path.join(paths.spaceContextsDir(UID, spaceId), 'space.md'), '# Space\nDeterministic space index fixture.');

  const { rebuildMigratedKbIndexes } = await import('../../../../src/main/features/cogseed_backend/account-migration-kb-rebuild');
  const result = await rebuildMigratedKbIndexes(UID);
  expect(result.personal.paths).toContain('personal.md');
  expect(result.personal.ready).toBe(1);
  expect(result.spaces).toEqual([expect.objectContaining({ spaceId, ready: 1 })]);

  const kbVector = await import('../../../../src/main/features/kb_vector');
  expect(kbVector.listFiles(UID)).toMatchObject([
    expect.objectContaining({ rel_path: 'personal.md', status: 'ready' }),
  ]);
  const projectIndexer = await import('../../../../src/main/features/project_library_indexer');
  expect(projectIndexer.listFiles(UID, spaceId)).toMatchObject([
    expect.objectContaining({ rel_path: 'space.md', status: 'ready' }),
  ]);
});
