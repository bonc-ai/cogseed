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

import { createHash } from 'node:crypto';

async function seedMigratedSharedMemory(texts: string[], archivedIndexes: number[] = []): Promise<void> {
  const { editCognitionDocument } = await import('../../../../src/main/features/cognition_kernel/store');
  const { userMemoryFile, userSharedMemoryMigrationMarkerFile } = await import('../../../../src/main/paths');
  const { SHARED_MEMORY_MODULE_ID, SHARED_MEMORY_TYPE_ID, SHARED_MEMORY_ENTITY_ID, SHARED_MEMORY_DEFINITION_ID } = await import('../../../../src/main/features/cognition/shared-memory-ontology');
  const sha = (v: string) => createHash('sha256').update(v).digest('hex');
  const raw = fs.readFileSync(userMemoryFile(uid), 'utf8');
  const digest = sha(raw);
  const now = '2026-11-01T00:00:00.000Z';
  const mappings: Array<{ sourceId: string; targetId: string; sourceSha256: string }> = [];
  const records: Record<string, Record<string, unknown>> = {
    [SHARED_MEMORY_MODULE_ID]: { id: SHARED_MEMORY_MODULE_ID, kind: 'module', version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: '共享事实', scope: { kind: 'personal' } },
    [SHARED_MEMORY_TYPE_ID]: { id: SHARED_MEMORY_TYPE_ID, kind: 'definition', moduleId: SHARED_MEMORY_MODULE_ID, version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: '共享事实库', definitionKind: 'type' },
    [SHARED_MEMORY_ENTITY_ID]: { id: SHARED_MEMORY_ENTITY_ID, kind: 'entity', moduleId: SHARED_MEMORY_MODULE_ID, typeId: SHARED_MEMORY_TYPE_ID, version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: '共享事实库' },
    [SHARED_MEMORY_DEFINITION_ID]: { id: SHARED_MEMORY_DEFINITION_ID, kind: 'definition', moduleId: SHARED_MEMORY_MODULE_ID, version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: '共享事实', definitionKind: 'attribute' },
  };
  texts.forEach((text, index) => {
    const sourceId = `legacy:${digest}:${index}`;
    const targetId = `assert-migrated-memory-${sha(sourceId).slice(0, 32)}`;
    const originId = `memory-origin-${sha(sourceId).slice(0, 32)}`;
    mappings.push({ sourceId, targetId, sourceSha256: sha(text.trim()) });
    records[targetId] = {
      id: targetId, kind: 'assertion', moduleId: SHARED_MEMORY_MODULE_ID, subjectId: SHARED_MEMORY_ENTITY_ID,
      definitionId: SHARED_MEMORY_DEFINITION_ID, version: archivedIndexes.includes(index) ? 2 : 1,
      status: archivedIndexes.includes(index) ? 'archived' : 'active', access: 'task', certainty: 'confirmed',
      createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed', refs: [{ kind: 'legacy', id: originId }] },
      object: { kind: 'literal', valueType: 'text', value: text.trim() },
    };
  });
  await editCognitionDocument(uid, (doc) => {
    doc.ontology = { schemaVersion: 1, ownerId: uid, revision: 1, records, history: [], receipts: {} };
  });
  const marker = userSharedMemoryMigrationMarkerFile(uid);
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, JSON.stringify({
    version: 2, uid, scope: 'memory', at: now, sourceSha256: digest,
    entries: mappings.length, mappings, complete: true, failedItems: [], created: Object.keys(records),
  }, null, 2));
}

describe('MEMORY.md 独立共享事实迁入本体', () => {
  it('dry-run 不写盘，apply 明确报告退役；已迁移只读不透明本体仍有效且停读旧文件', async () => {
    const texts = ['共享事实一：周五发布。', '共享事实二：评审需两人。'];
    await writeSharedMemory(texts);

    const memory = await import('../../../../src/main/features/memory');
    const before = memory.formatForSystemPrompt(uid, 'commander', undefined, undefined, new Set(), ['资产画像。'], true);
    expect(before).toContain('共享事实一：周五发布。');
    expect(before).toContain('共享事实二：评审需两人。');

    const migration = await import('../../../../src/main/features/cognition/user-shared-memory-migration');
    const store = await import('../../../../src/main/features/cognition_kernel/store');
    const { userSharedMemoryMigrationMarkerFile } = await import('../../../../src/main/paths');
    const dryRun = await migration.migrateUserSharedMemoryToOntology(uid, { dryRun: true });
    expect(dryRun).toMatchObject({ entries: 2, created: [], errors: [] });
    expect(dryRun.plannedRecords).toHaveLength(6);
    expect(fs.existsSync(userSharedMemoryMigrationMarkerFile(uid))).toBe(false);
    expect(store.loadCognitionStoreSync(uid).ontology).toBeUndefined();

    const retired = await migration.migrateUserSharedMemoryToOntology(uid, { dryRun: false });
    expect(retired.errors).toEqual([expect.stringMatching(/retired/i)]);
    expect(retired.created).toEqual([]);

    // 既有已迁移数据仍可验证并由本体读出（即使旧文件已删）。
    await seedMigratedSharedMemory(texts);
    expect(migration.verifyUserSharedMemoryMigration(uid)).toMatchObject({ ok: true, checked: 2, errors: [] });

    const { userMemoryFile } = await import('../../../../src/main/paths');
    fs.rmSync(userMemoryFile(uid), { force: true });
    const after = memory.formatForSystemPrompt(uid, 'commander', undefined, undefined, new Set(), ['资产画像。'], true);
    expect(after).toContain('共享事实一：周五发布。');
    expect(after).toContain('共享事实二：评审需两人。');

    const profile = await import('../../../../src/main/features/cognition/profile-block');
    expect(await profile.loadAssetProfileEntries(uid)).toEqual([]);
  });

  it('共享事实归档后不再注入', async () => {
    const texts = ['归档后不该出现的共享事实。'];
    await writeSharedMemory(texts);
    await seedMigratedSharedMemory(texts, [0]);
    const memory = await import('../../../../src/main/features/memory');
    const after = memory.formatForSystemPrompt(uid, 'commander', undefined, undefined, new Set(), [], true);
    expect(after).not.toContain('归档后不该出现的共享事实。');
  });
});
