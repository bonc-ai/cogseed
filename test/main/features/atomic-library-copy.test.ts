import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../../src/main/features/kb_indexer', () => ({
  enqueue: vi.fn(),
  kbEvents: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));
vi.mock('../../../src/main/features/search', () => ({
  upsertContext: vi.fn(),
  dropContext: vi.fn(),
}));
vi.mock('../../../src/main/features/spaces', () => ({ spaceExists: async () => true }));
vi.mock('../../../src/main/features/project_library_indexer', () => ({ enqueue: vi.fn() }));

let tmpDir = '';
let prevWs: string | undefined;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-atomic-copy-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  (await import('../../../src/main/features/users')).activateUser('u1');
});

afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('atomic owned Library copies', () => {
  it('serializes personal copies and atomically rejects the racing target', async () => {
    const contexts = await import('../../../src/main/features/contexts');
    const source = path.join(tmpDir, 'picked.md');
    fs.writeFileSync(source, 'picked');
    const root = path.join(tmpDir, 'u1', 'cloud', 'contexts');
    fs.mkdirSync(path.join(root, 'imports'), { recursive: true });

    const [first, second] = await Promise.all([
      contexts.copyContextEntryFromPathForUser('u1', source, 'imports/same.md'),
      contexts.copyContextEntryFromPathForUser('u1', source, 'imports/same.md'),
    ]);

    expect(first.ok || second.ok).toBe(true);
    expect(first.ok && second.ok).toBe(false);
    expect((second.ok ? first : second)).toMatchObject({ ok: false, error: 'target_exists' });
    expect(fs.readFileSync(path.join(root, 'imports/same.md'), 'utf8')).toBe('picked');
    expect(fs.readdirSync(path.join(root, 'imports')).filter(name => name.includes('.tmp'))).toEqual([]);
  });

  it('serializes workspace copies and leaves an existing concurrent target untouched', async () => {
    const projectFiles = await import('../../../src/main/features/project_files');
    const source = path.join(tmpDir, 'picked.md');
    fs.writeFileSync(source, 'picked');
    const root = path.join(tmpDir, 'u1', 'cloud', 'spaces', 'p1', 'contexts');
    fs.mkdirSync(path.join(root, 'imports'), { recursive: true });
    const concurrent = path.join(root, 'imports', 'same.md');
    fs.writeFileSync(concurrent, 'concurrent');

    const [first, second] = await Promise.all([
      projectFiles.copySpaceEntryFromPath('u1', 'p1', source, 'imports/same.md'),
      projectFiles.copySpaceEntryFromPath('u1', 'p1', source, 'imports/same.md'),
    ]);

    expect(first.ok).toBe(false);
    expect(second.ok).toBe(false);
    expect(fs.readFileSync(concurrent, 'utf8')).toBe('concurrent');
    expect(fs.readdirSync(path.join(root, 'imports')).filter(name => name.includes('.tmp'))).toEqual([]);
  });
});
