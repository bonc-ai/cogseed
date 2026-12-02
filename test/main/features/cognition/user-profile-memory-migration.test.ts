import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let root: string;
let previous: string | undefined;
const uid = 'user-profile-memory-migration';

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-user-profile-memory-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const { activateUser } = await import('../../../../src/main/features/users');
  activateUser(uid);
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function writeFile(file: string, content: string): Promise<void> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

async function writeUserProfile(texts: string[]): Promise<void> {
  const { userProfileFile } = await import('../../../../src/main/paths');
  const { ENTRY_SEPARATOR } = await import('../../../../src/main/features/memory-records');
  await writeFile(userProfileFile(uid), texts.join(ENTRY_SEPARATOR));
}

describe('USER.md 独立画像迁入个人断言', () => {
  it('dry-run 不写盘，apply 生成断言、画像可读、标记后停读旧文件', async () => {
    await writeUserProfile(['文件时代的画像一。', '文件时代的画像二。']);
    const { userMemoryFile, userProfileMemoryMigrationMarkerFile } = await import('../../../../src/main/paths');
    await writeFile(userMemoryFile(uid), '共享事实仍走 MEMORY 入口。');

    const memory = await import('../../../../src/main/features/memory');
    const before = memory.formatForSystemPrompt(uid, 'commander', undefined, undefined, new Set(), ['资产画像。'], true);
    expect(before).toContain('文件时代的画像一。');
    expect(before).toContain('共享事实仍走 MEMORY 入口。');

    const migration = await import('../../../../src/main/features/cognition/user-profile-memory-migration');
    const service = await import('../../../../src/main/features/cognition/ontology/service');
    const dryRun = await migration.migrateUserProfileMemoryToOntology(uid, { dryRun: true });
    expect(dryRun.entries).toBe(2);
    expect(dryRun.plannedRecords).toHaveLength(6);
    expect(dryRun.created).toEqual([]);
    expect(fs.existsSync(userProfileMemoryMigrationMarkerFile(uid))).toBe(false);
    expect(service.readOntologyDocument(uid).revision).toBe(0);

    const applied = await migration.migrateUserProfileMemoryToOntology(uid, { dryRun: false });
    expect(applied.errors).toEqual([]);
    expect(applied.created).toHaveLength(6);
    expect(fs.existsSync(userProfileMemoryMigrationMarkerFile(uid))).toBe(true);
    expect(migration.verifyUserProfileMemoryMigration(uid)).toMatchObject({ ok: true, checked: 2, errors: [] });

    const profile = await import('../../../../src/main/features/recall/profile-block');
    expect(await profile.loadAssetProfileEntries(uid)).toEqual(expect.arrayContaining([
      '个人记忆：文件时代的画像一。',
      '个人记忆：文件时代的画像二。',
    ]));

    const after = memory.formatForSystemPrompt(uid, 'commander', undefined, undefined, new Set(), ['资产画像。'], true);
    expect(after).not.toContain('文件时代的画像一。');
    expect(after).not.toContain('文件时代的画像二。');
    expect(after).toContain('资产画像。');
    // MEMORY.md 的共享事实不在本次迁移范围，仍从独立入口读取。
    expect(after).toContain('共享事实仍走 MEMORY 入口。');

    const repeated = await migration.migrateUserProfileMemoryToOntology(uid, { dryRun: false });
    expect(repeated).toMatchObject({ alreadyMigrated: true, created: [] });
  });

  it('只迁移独立条目，不把带来源的关联镜像复制成个人断言', async () => {
    const { userProfileFile } = await import('../../../../src/main/paths');
    const { memoryContentHash, serializeMemoryRecords } = await import('../../../../src/main/features/memory-records');
    const text = '关联镜像不该迁移。';
    await writeFile(userProfileFile(uid), serializeMemoryRecords([{
      recordId: 'mem_sourced_profile', text, contentSha256: memoryContentHash(text),
      independent: false, sources: [{ kind: 'cognition_asset', sourceId: 'aa-profile-source' }],
    }]));

    const migration = await import('../../../../src/main/features/cognition/user-profile-memory-migration');
    const report = await migration.migrateUserProfileMemoryToOntology(uid, { dryRun: false });
    expect(report.entries).toBe(0);
    expect(report.created).toEqual([]);
    const profile = await import('../../../../src/main/features/recall/profile-block');
    expect(await profile.loadAssetProfileEntries(uid)).toEqual([]);
  });
});
