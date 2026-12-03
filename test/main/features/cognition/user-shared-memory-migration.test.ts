import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let root: string;
let previous: string | undefined;
const uid = 'user-shared-memory-migration';

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-user-shared-memory-'));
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

async function writeSharedMemory(texts: string[]): Promise<void> {
  const { userMemoryFile } = await import('../../../../src/main/paths');
  const { ENTRY_SEPARATOR } = await import('../../../../src/main/features/memory-records');
  fs.mkdirSync(path.dirname(userMemoryFile(uid)), { recursive: true });
  fs.writeFileSync(userMemoryFile(uid), texts.join(ENTRY_SEPARATOR), 'utf8');
}

describe('MEMORY.md 独立共享事实迁入本体', () => {
  it('dry-run 不写盘，apply 后改从共享事实模块读取并停读旧文件', async () => {
    await writeSharedMemory(['共享事实一：周五发布。', '共享事实二：评审需两人。']);

    const memory = await import('../../../../src/main/features/memory');
    const before = memory.formatForSystemPrompt(uid, 'commander', undefined, undefined, new Set(), ['资产画像。'], true);
    expect(before).toContain('共享事实一：周五发布。');
    expect(before).toContain('共享事实二：评审需两人。');

    const migration = await import('../../../../src/main/features/cognition/user-shared-memory-migration');
    const service = await import('../../../../src/main/features/cognition/ontology/service');
    const { userSharedMemoryMigrationMarkerFile } = await import('../../../../src/main/paths');
    const dryRun = await migration.migrateUserSharedMemoryToOntology(uid, { dryRun: true });
    expect(dryRun).toMatchObject({ entries: 2, created: [], errors: [] });
    expect(dryRun.plannedRecords).toHaveLength(6);
    expect(fs.existsSync(userSharedMemoryMigrationMarkerFile(uid))).toBe(false);
    expect(service.readOntologyDocument(uid).revision).toBe(0);

    const applied = await migration.migrateUserSharedMemoryToOntology(uid, { dryRun: false });
    expect(applied.errors).toEqual([]);
    expect(applied.created).toHaveLength(6);
    expect(fs.existsSync(userSharedMemoryMigrationMarkerFile(uid))).toBe(true);
    expect(migration.verifyUserSharedMemoryMigration(uid)).toMatchObject({ ok: true, checked: 2, errors: [] });

    // 旧文件删除后仍能从本体读到共享事实，证明读取源已切换。
    const { userMemoryFile } = await import('../../../../src/main/paths');
    fs.rmSync(userMemoryFile(uid), { force: true });
    const after = memory.formatForSystemPrompt(uid, 'commander', undefined, undefined, new Set(), ['资产画像。'], true);
    expect(after).toContain('共享事实一：周五发布。');
    expect(after).toContain('共享事实二：评审需两人。');

    const profile = await import('../../../../src/main/features/recall/profile-block');
    expect(await profile.loadAssetProfileEntries(uid)).toEqual([]);
  });

  it('共享事实归档后不再注入', async () => {
    await writeSharedMemory(['归档后不该出现的共享事实。']);
    const migration = await import('../../../../src/main/features/cognition/user-shared-memory-migration');
    await migration.migrateUserSharedMemoryToOntology(uid, { dryRun: false });
    const service = await import('../../../../src/main/features/cognition/ontology/service');
    const doc = service.readOntologyDocument(uid);
    const fact = Object.values(doc.records).find((record) => record.kind === 'assertion' && record.moduleId === 'mod-shared-memory');
    if (!fact || fact.kind !== 'assertion') throw new Error('shared fact assertion missing');
    await service.commitOntologyCommand(uid, {
      commandId: 'archive-shared-memory-fact',
      expectedRevision: doc.revision,
      actions: [{
        intent: 'archive', recordId: fact.id, expectedVersion: fact.version, sourceLabel: 'test',
      }],
    });
    const memory = await import('../../../../src/main/features/memory');
    const after = memory.formatForSystemPrompt(uid, 'commander', undefined, undefined, new Set(), [], true);
    expect(after).not.toContain('归档后不该出现的共享事实。');
  });
});
