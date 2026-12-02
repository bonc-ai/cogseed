import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
vi.mock('node:fs/promises', async importOriginal => { const real = await importOriginal<typeof import('node:fs/promises')>(); return { ...real, rename: vi.fn(real.rename), readFile: vi.fn(real.readFile) }; });
const scan = vi.hoisted(() => ({ hook: undefined as undefined | (() => void) }));
vi.mock('../../../../src/main/features/security/sentry-adapter', () => ({ scanSkillDir: vi.fn(async () => { const hook = scan.hook; scan.hook = undefined; hook?.(); return { outcome: 'pass' }; }), scanVerdictBlocksInstall: () => false }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
let root: string, previous: string | undefined;
const uid = 'version-owner';
beforeEach(() => { vi.resetModules(); previous = process.env.COGSEED_WORKSPACE_ROOT; root = fs.mkdtempSync(path.join(os.tmpdir(), 'task3-version-')); process.env.COGSEED_WORKSPACE_ROOT = root; });
afterEach(() => { vi.restoreAllMocks(); scan.hook = undefined; if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous; fs.rmSync(root, { recursive: true, force: true }); });
async function fixture() {
  (await import('../../../../src/main/features/users')).activateUser(uid);
  const skills = await import('../../../../src/main/features/skills'); const snapshot = await import('../../../../src/main/features/skills/snapshot-service');
  const mutation = await import('../../../../src/main/features/skills/version-mutation-service');
  const dir = path.join(root, uid, 'cloud', 'skills', 'existing'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md'); const original = skills.skillMdContent('existing', 'Check report claims', '# Report checks\nCheck each claim before delivery.'); fs.writeFileSync(file, original);
  const before = await snapshot.captureSkillTree(dir);
  return { file, dir, original, mutation, apply: () => mutation.applySkillTreeVersion({ userId: uid, skillId: 'existing', files: [{ path: 'SKILL.md', content: skills.skillMdContent('existing', 'Check report claims', '# Updated checks\nReview every claim.') }],
    expectedManifestHash: before.manifestHash, operation: 'manual_edit', source: { kind: 'manual_edit' } }) };
}
it('restores original bytes if stage rename fails after the live tree was backed up', async () => {
  const f = await fixture(); const real = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).rename;
  vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => { if (String(from).includes('.cogseed-stage-') && String(to) === f.dir) throw new Error('injected swap'); return real(from, to); });
  await expect(f.apply()).rejects.toThrow('injected swap'); expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original);
});
it('preserves backup and journal when restoration also fails', async () => {
  const f = await fixture(); const real = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).rename;
  vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => { if (String(to) === f.dir) throw new Error('injected swap/restore'); return real(from, to); });
  await expect(f.apply()).rejects.toThrow(); const journal = JSON.parse(fs.readFileSync(f.mutation.skillMutationJournalFile(uid, 'existing'), 'utf8'));
  expect(fs.readFileSync(path.join(journal.backupDir, 'SKILL.md'), 'utf8')).toBe(f.original);
  vi.mocked(fsp.rename).mockImplementation(real); await f.mutation.recoverSkillVersionMutations(uid); expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original);
});
it('checks actual live bytes again after awaited scan and preserves drift', async () => {
  const f = await fixture(); scan.hook = () => fs.writeFileSync(f.file, 'External user edit\n');
  await expect(f.apply()).rejects.toThrow(/changed/); expect(fs.readFileSync(f.file, 'utf8')).toBe('External user edit\n');
});

async function pendingJournal() {
  const f = await fixture(); const versions = await import('../../../../src/main/features/skills/version-store');
  const snapshot = await import('../../../../src/main/features/skills/snapshot-service');
  const tree = await snapshot.captureSkillTree(f.dir);
  await versions.appendFullSkillVersion(uid, 'existing', { operation: 'install', files: tree.files, source: { kind: 'manual_edit' }, security: { outcome: 'pass', findingCount: 0 } });
  await expect(f.mutation.applySkillTreeVersion({ userId: uid, skillId: 'existing',
    files: [{ path: 'SKILL.md', content: f.original + '\nStaged update\n' }], operation: 'manual_edit', source: { kind: 'manual_edit' },
    onVersionCommitted: async () => { fs.writeFileSync(f.file, 'Pending external edit\n'); throw new Error('pending metadata'); },
  })).rejects.toThrow();
  const journalFile = f.mutation.skillMutationJournalFile(uid, 'existing');
  // Start each corruption fixture from a journal emitted by the real owner.
  const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
  const { stageDir, backupDir } = journal;
  fs.mkdirSync(stageDir); fs.writeFileSync(path.join(stageDir, 'SKILL.md'), 'retained stage evidence');
  const versionFile = versions.skillVersionsPath(uid, 'existing');
  return { ...f, journal, journalFile, versionFile, stageDir, backupDir,
    bytes: () => [journalFile, f.file, path.join(stageDir, 'SKILL.md'), path.join(backupDir, 'SKILL.md'), versionFile].map(p => fs.readFileSync(p)) };
}
it.each(['EIO', 'malformed'] as const)('SPEC S2 refuses %s journal on fresh mutation and recovery with every artifact unchanged', async failure => {
  const f = await pendingJournal(); fs.writeFileSync(f.journalFile, failure === 'malformed' ? '{torn json' : JSON.stringify(f.journal));
  const before = f.bytes();
  if (failure === 'EIO') {
    const real = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).readFile;
    vi.mocked(fsp.readFile).mockImplementation(async (...args: Parameters<typeof real>) => {
      if (String(args[0]) === f.journalFile) throw Object.assign(new Error('journal EIO'), { code: 'EIO' }); return real(...args);
    });
  }
  await expect(f.apply()).rejects.toThrow(); expect(f.bytes()).toEqual(before);
  await expect(f.mutation.recoverSkillVersionMutations(uid, 'existing')).rejects.toThrow(); expect(f.bytes()).toEqual(before);
});
it.each([
  ['unknown phase', { phase: 'unknown' }], ['missing phase', { phase: undefined }], ['missing hadOriginal', { hadOriginal: undefined }],
  ['invalid selector', { preserveCommittedVersion: 'false' }], ['missing formation source', { preserveCommittedVersion: true }],
  ['malformed manifest', { nextManifestHash: 'not-a-hash' }], ['missing swapped manifest', { nextManifestHash: undefined }],
  ['revision before commit phase', { phase: 'staged' }],
  ['committed manifest mismatch', { nextManifestHash: 'a'.repeat(64) }],
  ['contradictory original selector', { hadOriginal: false, originalTreeHash: undefined }],
  ['unbound formation source', { preserveCommittedVersion: true, publicationSource: { kind: 'skill_evolution', proposalId: 'candidate-existing', runId: 'rd_fakeconfirmed123', draftHash: 'a'.repeat(64) } }],
  ['wrong owner', { userId: 'another-user' }], ['unsafe skill id', { skillId: '../escape' }],
  ['nested backup path', { backupDir: 'nested' }], ['wrong envelope skill', { previousEnvelope: { schemaVersion: 2, skillId: 'foreign', records: [] } }],
] as Array<[string, Record<string, unknown>]>)('SPEC S2 preserves unsupported journal %s instead of destructively repairing', async (_name, patch) => {
  const f = await pendingJournal(); const changed = { ...f.journal, ...patch };
  if (patch.backupDir === 'nested') changed.backupDir = path.join(f.backupDir, '.cogseed-backup-existing-nested');
  fs.writeFileSync(f.journalFile, JSON.stringify(changed)); const before = f.bytes();
  await expect(f.mutation.recoverSkillVersionMutations(uid, 'existing')).rejects.toThrow(/journal/); expect(f.bytes()).toEqual(before);
  await expect(f.apply()).rejects.toThrow(); expect(f.bytes()).toEqual(before);
});
it('SPEC S1 generic callback rollback recognizes admission-owned skeleton while preserving later user edits', async () => {
  const f = await fixture(); const skills = await import('../../../../src/main/features/skills');
  const files = [{ path: 'SKILL.md', content: skills.skillMdContent('existing', 'Check report claims', '# Updated checks\nReview every claim.') }];
  await expect(f.mutation.applySkillTreeVersion({ userId: uid, skillId: 'existing', files, operation: 'manual_edit', source: { kind: 'manual_edit' },
    onVersionCommitted: async () => { throw new Error('metadata failure'); } })).rejects.toThrow('metadata failure');
  expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original);
  await expect(f.mutation.applySkillTreeVersion({ userId: uid, skillId: 'existing', files, operation: 'manual_edit', source: { kind: 'manual_edit' },
    onVersionCommitted: async () => { fs.writeFileSync(f.file, 'User edit after version append\n'); throw new Error('metadata failure'); } })).rejects.toThrow();
  expect(fs.readFileSync(f.file, 'utf8')).toBe('User edit after version append\n');
  expect(fs.existsSync(f.mutation.skillMutationJournalFile(uid, 'existing'))).toBe(true);
});
it('SPEC S1 unreadable live ownership preserves tree and original backup on authority failure', async () => {
  const f = await fixture(); const skills = await import('../../../../src/main/features/skills'); let checks = 0;
  const outside = path.join(root, 'external'); fs.writeFileSync(outside, 'outside bytes');
  await expect(f.mutation.applySkillTreeVersion({ userId: uid, skillId: 'existing', files: [{ path: 'SKILL.md', content: skills.skillMdContent('existing', 'Check report claims', '# Changed') }],
    operation: 'manual_edit', source: { kind: 'manual_edit' }, beforeMutation: async () => {
      if (++checks === 3) { fs.symlinkSync(outside, path.join(f.dir, 'unreadable-owner')); throw new Error('authority revoked'); }
    } })).rejects.toThrow();
  expect(fs.lstatSync(path.join(f.dir, 'unreadable-owner')).isSymbolicLink()).toBe(true);
  const journal = JSON.parse(fs.readFileSync(f.mutation.skillMutationJournalFile(uid, 'existing'), 'utf8'));
  expect(fs.readFileSync(path.join(journal.backupDir, 'SKILL.md'), 'utf8')).toBe(f.original);
});
