import { afterEach, beforeEach, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
let root: string;
const uid = 'archive-fixture';
const archiveId = 'task5b';
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'task5b-archive-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
function run(mode: string) {
  return spawnSync(process.env.COGSEED_TEST_NODE || 'node', ['--import', 'tsx', 'scripts/archive-old-recall-collections.ts', '--root', root, '--uid', uid, '--archive-id', archiveId, mode], {
    cwd: path.resolve('.'), encoding: 'utf8', env: { ...process.env }, timeout: 20_000,
  });
}
function fixture() {
  const cloud = path.join(root, uid, 'cloud', 'recall');
  const bytes = Buffer.from([0, 255, 13, 10, 65]);
  const source = path.join(cloud, 'records', 'candidates', 'nested', 'record.bin');
  fs.mkdirSync(path.dirname(source), { recursive: true }); fs.writeFileSync(source, bytes);
  return { cloud, source, bytes, manifest: path.join(cloud, `archived-${archiveId}`, 'archive-manifest.json') };
}
it('same archive id resumes or refuses with complete original manifest and full byte hashes intact', () => {
  const f = fixture();
  expect(run('--apply').status).toBe(0);
  const original = fs.readFileSync(f.manifest);
  const manifest = JSON.parse(original.toString());
  expect(manifest.entries).toHaveLength(1);
  expect(manifest.entries[0]).toMatchObject({ bytes: f.bytes.length, sha256: createHash('sha256').update(f.bytes).digest('hex') });
  run('--apply');
  expect(fs.readFileSync(f.manifest)).toEqual(original);
  expect(run('--verify').status).toBe(0);
});
it('repeated id cannot absorb fresh source inventory or erase recovery metadata', () => {
  const f = fixture();
  expect(run('--apply').status).toBe(0);
  const before = fs.readFileSync(f.manifest);
  fs.mkdirSync(path.dirname(f.source), { recursive: true }); fs.writeFileSync(f.source, 'new unpublished source');
  expect(run('--apply').status).not.toBe(0);
  expect(fs.readFileSync(f.manifest)).toEqual(before);
  expect(fs.readFileSync(f.source, 'utf8')).toBe('new unpublished source');
});
it('verification refuses tampered archived bytes and unsupported manifest', () => {
  const f = fixture(); expect(run('--apply').status).toBe(0);
  const manifest = JSON.parse(fs.readFileSync(f.manifest, 'utf8'));
  fs.appendFileSync(path.join(root, manifest.entries[0].target), 'changed');
  expect(run('--verify').status).not.toBe(0);
  fs.writeFileSync(f.manifest, JSON.stringify({ entries: [] }));
  expect(run('--verify').status).not.toBe(0);
});
it('verification rejects a superficially supported but incomplete manifest inventory', () => {
  const f = fixture(); expect(run('--apply').status).toBe(0);
  const manifest = JSON.parse(fs.readFileSync(f.manifest, 'utf8'));
  manifest.entries = []; fs.writeFileSync(f.manifest, JSON.stringify(manifest));
  expect(run('--verify').status).not.toBe(0);
});
