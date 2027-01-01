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

import { createHash } from 'node:crypto';

async function seedMigratedUserProfile(texts: string[]): Promise<void> {
  const { editCognitionDocument } = await import('../../../../src/main/features/cognition_kernel/store');
  const { userProfileFile, userProfileMemoryMigrationMarkerFile } = await import('../../../../src/main/paths');
  const sha = (v: string) => createHash('sha256').update(v).digest('hex');
  const raw = fs.readFileSync(userProfileFile(uid), 'utf8');
  const digest = sha(raw);
  const now = '2026-11-01T00:00:00.000Z';
  const mappings: Array<{ sourceId: string; targetId: string; sourceSha256: string }> = [];
  const records: Record<string, Record<string, unknown>> = {
    'mod-personal': { id: 'mod-personal', kind: 'module', version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: '个人画像', scope: { kind: 'personal' } },
    'type-person': { id: 'type-person', kind: 'definition', moduleId: 'mod-personal', version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: '人物', definitionKind: 'type' },
    'ent-user': { id: 'ent-user', kind: 'entity', moduleId: 'mod-personal', typeId: 'type-person', version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: '用户本人' },
    'def-personal-memory-note': { id: 'def-personal-memory-note', kind: 'definition', moduleId: 'mod-personal', version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: '个人记忆', definitionKind: 'attribute' },
  };
  texts.forEach((text, index) => {
    const sourceId = `legacy:${digest}:${index}`;
    const targetId = `assert-migrated-user-${sha(sourceId).slice(0, 32)}`;
    const originId = `memory-origin-${sha(sourceId).slice(0, 32)}`;
    mappings.push({ sourceId, targetId, sourceSha256: sha(text.trim()) });
    records[targetId] = {
      id: targetId, kind: 'assertion', moduleId: 'mod-personal', subjectId: 'ent-user',
      definitionId: 'def-personal-memory-note', version: 1, status: 'active', access: 'task', certainty: 'confirmed',
      createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed', refs: [{ kind: 'legacy', id: originId }] },
      object: { kind: 'literal', valueType: 'text', value: text.trim() },
    };
  });
  await editCognitionDocument(uid, (doc) => {
    doc.ontology = { schemaVersion: 1, ownerId: uid, revision: 1, records, history: [], receipts: {} };
  });
  const marker = userProfileMemoryMigrationMarkerFile(uid);
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, JSON.stringify({
    version: 2, uid, scope: 'user', at: now, sourceSha256: digest,
    entries: mappings.length, mappings, complete: true, failedItems: [], created: Object.keys(records),
  }, null, 2));
}

describe('USER.md 独立画像迁入个人断言', () => {
  it('dry-run 不写盘，apply 明确退役；已有迁移断言可读、标记后停读旧文件且重跑幂等', async () => {
    const texts = ['文件时代的画像一。', '文件时代的画像二。'];
    await writeUserProfile(texts);
    const { userMemoryFile, userProfileMemoryMigrationMarkerFile } = await import('../../../../src/main/paths');
    await writeFile(userMemoryFile(uid), '共享事实仍走 MEMORY 入口。');

    const memory = await import('../../../../src/main/features/memory');
    const before = memory.formatForSystemPrompt(uid, 'commander', undefined, undefined, new Set(), ['资产画像。'], true);
    expect(before).toContain('文件时代的画像一。');
    expect(before).toContain('共享事实仍走 MEMORY 入口。');

    const migration = await import('../../../../src/main/features/cognition/user-profile-memory-migration');
    const store = await import('../../../../src/main/features/cognition_kernel/store');
    const dryRun = await migration.migrateUserProfileMemoryToOntology(uid, { dryRun: true });
    expect(dryRun.entries).toBe(2);
    expect(dryRun.plannedRecords).toHaveLength(6);
    expect(dryRun.created).toEqual([]);
    expect(fs.existsSync(userProfileMemoryMigrationMarkerFile(uid))).toBe(false);
    expect(store.loadCognitionStoreSync(uid).ontology).toBeUndefined();

    const retired = await migration.migrateUserProfileMemoryToOntology(uid, { dryRun: false });
    expect(retired.errors).toEqual([expect.stringMatching(/retired/i)]);
    expect(retired.created).toEqual([]);

    await seedMigratedUserProfile(texts);
    expect(migration.verifyUserProfileMemoryMigration(uid)).toMatchObject({ ok: true, checked: 2, errors: [] });

    const profile = await import('../../../../src/main/features/cognition/profile-block');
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

  it('只规划独立条目，不把带来源的关联镜像复制成个人断言', async () => {
    const { userProfileFile } = await import('../../../../src/main/paths');
    const { memoryContentHash, serializeMemoryRecords } = await import('../../../../src/main/features/memory-records');
    const text = '关联镜像不该迁移。';
    await writeFile(userProfileFile(uid), serializeMemoryRecords([{
      recordId: 'mem_sourced_profile', text, contentSha256: memoryContentHash(text),
      independent: false, sources: [{ kind: 'cognition_asset', sourceId: 'aa-profile-source' }],
    }]));

    const migration = await import('../../../../src/main/features/cognition/user-profile-memory-migration');
    const report = await migration.migrateUserProfileMemoryToOntology(uid, { dryRun: true });
    expect(report.entries).toBe(0);
    expect(report.plannedRecords).toEqual([]);
    const profile = await import('../../../../src/main/features/cognition/profile-block');
    expect(await profile.loadAssetProfileEntries(uid)).toEqual([]);
  });
});
