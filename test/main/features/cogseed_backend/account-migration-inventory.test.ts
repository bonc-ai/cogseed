import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { inventoryAccountData } from '../../../../src/main/features/cogseed_backend/account-migration-inventory';

const A = 'fixture-inventory-a';
const B = 'fixture-inventory-b';
let root: string;

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-inventory-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function write(uid: string, rel: string, body: string): string {
  const file = path.join(root, uid, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
}

it('inventories an explicit account with path-derived identity and no writes', async () => {
  write(A, 'cloud/agents/agent-alpha/agent.json', '{"agent_id":"agent-alpha"}');
  write(A, 'cloud/spaces/space-alpha.json', '{"space_id":"space-alpha"}');
  write(A, 'cloud/projects/project-alpha/project.json', '{"project_id":"project-alpha"}');
  write(A, 'cloud/chats/cid-alpha.jsonl', '{"id":"m1"}\n');
  write(A, 'cloud/kstar/episodes/kse-run-alpha.json', '{"episodeId":"kse-run-alpha"}');
  write(A, 'local/p3394/background-jobs.json', '{"jobs":[]}');
  write(A, 'local/personal_bot/routine-runs.jsonl', '{"routineId":"routine-alpha"}\n');
  const sentinel = write(A, 'cloud/config/preferences.json', '{"theme":"light"}');
  const before = fs.readFileSync(sentinel, 'utf8');
  const beforeStat = fs.statSync(sentinel);

  const inventory = await inventoryAccountData({ root, userId: A });
  expect(inventory.userId).toBe(A);
  expect(inventory.root).toBe(fs.realpathSync.native(path.join(root, A)));
  expect(inventory.truncated).toBe(false);
  expect(inventory.totals.files).toBe(8);
  expect(inventory.domains.map(row => row.domain)).toEqual(expect.arrayContaining([
    'agents', 'spaces', 'projects', 'chats', 'kstar', 'p3394', 'routine_ledger', 'config',
  ]));
  expect(inventory.entries.find(row => row.objectKind === 'agent')).toMatchObject({
    sourceIdHint: 'agent-alpha', domain: 'agents', storage: 'cloud', sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(inventory.entries.find(row => row.objectKind === 'conversation')).toMatchObject({ sourceIdHint: 'cid-alpha' });
  expect(inventory.entries.find(row => row.objectKind === 'episode')).toMatchObject({ sourceIdHint: 'kse-run-alpha' });
  expect(fs.readFileSync(sentinel, 'utf8')).toBe(before);
  expect(fs.statSync(sentinel).mtimeMs).toBe(beforeStat.mtimeMs);
});

it('skips symlinks and keeps the second account isolated', async () => {
  write(A, 'cloud/agents/agent-alpha/agent.json', '{"agent_id":"agent-alpha"}');
  write(B, 'cloud/agents/agent-beta/agent.json', '{"agent_id":"agent-beta"}');
  fs.symlinkSync(path.join(root, A, 'cloud/agents/agent-alpha'), path.join(root, A, 'cloud/agents/link-alpha'), 'dir');
  const a = await inventoryAccountData({ root, userId: A });
  const b = await inventoryAccountData({ root, userId: B });
  expect(a.skipped).toEqual([{ relPath: 'cloud/agents/link-alpha', reason: 'symlink' }]);
  expect(a.entries.map(row => row.sourceIdHint)).not.toContain('agent-beta');
  expect(b.entries.map(row => row.sourceIdHint)).toEqual(['agent-beta']);
  expect(b.totals.files).toBe(1);
});

it('uses an explicit hash cap and rejects a path-shaped uid', async () => {
  write(A, 'cloud/agents/agent-alpha/agent.json', 'x'.repeat(1024));
  write(A, 'cloud/chat_attachments/cid-alpha/note.txt', 'y'.repeat(1024));
  const capped = await inventoryAccountData({ root, userId: A, maxHashBytes: 0 });
  expect(capped.entries[0]).toMatchObject({ sha256: null, hashSkipped: 'too-large' });
  expect(capped.complete).toBe(true);
  // Attachments carry their own cap: a large upload is hashed while ordinary
  // JSON domains keep the generic limit.
  const perDomain = await inventoryAccountData({
    root, userId: A, maxHashBytes: 0, maxHashBytesByDomain: { attachments: 2048 },
  });
  expect(perDomain.entries.find(row => row.domain === 'agents')).toMatchObject({ sha256: null, hashSkipped: 'too-large' });
  expect(perDomain.entries.find(row => row.domain === 'attachments')).toMatchObject({
    sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  await expect(inventoryAccountData({ root, userId: '../escape' })).rejects.toThrow('invalid inventory user id');
  await expect(inventoryAccountData({ root, userId: 'a/b' })).rejects.toThrow('invalid inventory user id');
});

it('rejects an account root that is a symlink alias or outside the authorized root', async () => {
  const real = path.join(root, 'real');
  const account = path.join(real, A);
  fs.mkdirSync(path.join(account, 'cloud', 'agents', 'agent-a'), { recursive: true });
  fs.writeFileSync(path.join(account, 'cloud', 'agents', 'agent-a', 'agent.json'), '{}');
  const aliasRoot = path.join(root, 'alias');
  fs.mkdirSync(aliasRoot, { recursive: true });
  fs.symlinkSync(account, path.join(aliasRoot, A), 'dir');
  await expect(inventoryAccountData({ root: aliasRoot, userId: A }))
    .rejects.toMatchObject({ code: 'E_INVENTORY_ACCOUNT_ALIAS', message: 'account inventory rejected' });

  const otherRoot = path.join(root, 'other');
  fs.mkdirSync(path.join(otherRoot, A, 'cloud'), { recursive: true });
  fs.writeFileSync(path.join(otherRoot, A, 'cloud', 'config.json'), '{}');
  const authorized = path.join(root, 'authorized');
  fs.mkdirSync(path.join(authorized, A, 'cloud'), { recursive: true });
  await expect(inventoryAccountData({ root: otherRoot, userId: A, authorizedRoot: authorized }))
    .rejects.toMatchObject({ code: 'E_INVENTORY_ACCOUNT_OUTSIDE_ROOT', message: 'account inventory rejected' });
});

it('does not merge duplicate basenames and reports maxEntries as a partial prefix', async () => {
  write(A, 'cloud/kstar/episodes/same.json', '{"episodeId":"same"}');
  write(A, 'cloud/kstar/reviews/same.json', '{"reviewId":"same"}');
  write(A, 'cloud/agents/agent-a/agent.json', '{}');
  const inventory = await inventoryAccountData({ root, userId: A, maxEntries: 2 });
  expect(inventory.entries).toHaveLength(2);
  expect(inventory.returnedEntries).toBe(2);
  expect(inventory.truncated).toBe(true);
  expect(inventory.complete).toBe(false);
  expect(inventory.partialReason).toBe('max-entries');
  expect(inventory.totals.files).toBe(3);
  const full = await inventoryAccountData({ root, userId: A });
  expect(full.entries).toHaveLength(3);
  const same = full.entries.filter(row => row.sourceIdHint === 'same');
  expect(same).toHaveLength(2);
  expect(new Set(same.map(row => row.relPath)).size).toBe(2);
  expect(new Set(same.map(row => row.objectKind))).toEqual(new Set(['episode', 'review']));
});
