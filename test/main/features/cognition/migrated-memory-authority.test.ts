import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

let root: string;
let previous: string | undefined;
const uid = 'memory-authority-owner';
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-memory-authority-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  (await import('../../../../src/main/features/users')).activateUser(uid);
});
afterEach(() => {
  vi.restoreAllMocks();
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function setup(scope: 'memory' | 'user', texts = ['release every Friday', 'review requires two people']) {
  const paths = await import('../../../../src/main/paths');
  const memory = await import('../../../../src/main/features/memory');
  const store = await import('../../../../src/main/features/cognition_kernel/store');
  const authority = await import('../../../../src/main/features/cognition/migrated-memory-authority');
  const module = scope === 'memory'
    ? await import('../../../../src/main/features/cognition/user-shared-memory-migration')
    : await import('../../../../src/main/features/cognition/user-profile-memory-migration');
  const migrate = 'migrateUserSharedMemoryToOntology' in module
    ? module.migrateUserSharedMemoryToOntology : module.migrateUserProfileMemoryToOntology;
  const verify = 'verifyUserSharedMemoryMigration' in module
    ? module.verifyUserSharedMemoryMigration : module.verifyUserProfileMemoryMigration;
  const file = scope === 'memory' ? paths.userMemoryFile(uid) : paths.userProfileFile(uid);
  const marker = scope === 'memory' ? paths.userSharedMemoryMigrationMarkerFile(uid) : paths.userProfileMemoryMigrationMarkerFile(uid);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  const original = texts.join('\n§\n');
  fs.writeFileSync(file, original);
  const prompt = async () => memory.formatForSystemPrompt(uid, undefined, undefined, undefined, new Set(),
    scope === 'user' ? await (await import('../../../../src/main/features/cognition/profile-block')).loadAssetProfileEntries(uid) : [], true);
  return { memory, store, authority, migrate, verify, file, marker, original, prompt };
}

async function seedOpaqueMigratedAuthority(
  scope: 'memory' | 'user',
  s: Awaited<ReturnType<typeof setup>>,
  entries: Array<{ text: string; status?: 'active' | 'archived'; sourceId?: string }>,
) {
  const raw = fs.readFileSync(s.file, 'utf8');
  const digest = sha(raw);
  const now = '2026-11-01T00:00:00.000Z';
  const ids = s.authority.memoryScopeIds(scope);
  const records: Record<string, Record<string, unknown>> = {
    [ids.module]: { id: ids.module, kind: 'module', version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: scope, scope: { kind: 'personal' } },
    [ids.type]: { id: ids.type, kind: 'definition', moduleId: ids.module, version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: scope, definitionKind: 'type' },
    [ids.entity]: { id: ids.entity, kind: 'entity', moduleId: ids.module, typeId: ids.type, version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: scope },
    [ids.definition]: { id: ids.definition, kind: 'definition', moduleId: ids.module, version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: scope === 'memory' ? '共享事实' : '个人记忆', definitionKind: 'attribute' },
  };
  const mappings: Array<{ sourceId: string; targetId: string; sourceSha256: string }> = [];
  entries.forEach((entry, index) => {
    const sourceId = entry.sourceId ?? `legacy:${digest}:${index}`;
    const targetId = `assert-migrated-${scope}-${sha(sourceId).slice(0, 32)}`;
    const originId = `memory-origin-${sha(sourceId).slice(0, 32)}`;
    mappings.push({ sourceId, targetId, sourceSha256: sha(entry.text.trim()) });
    records[targetId] = {
      id: targetId, kind: 'assertion', moduleId: ids.module, subjectId: ids.entity, definitionId: ids.definition,
      version: entry.status === 'archived' ? 2 : 1, status: entry.status ?? 'active', access: 'task', certainty: 'confirmed',
      createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed', refs: [{ kind: 'legacy', id: originId }] },
      object: { kind: 'literal', valueType: 'text', value: entry.text.trim() },
    };
  });
  await s.store.editCognitionDocument(uid, (doc) => {
    doc.ontology = { schemaVersion: 1, ownerId: uid, revision: 1, records, history: [], receipts: {} };
  });
  fs.writeFileSync(s.marker, JSON.stringify({
    version: 2, uid, scope, at: now, sourceSha256: digest, entries: mappings.length,
    mappings, complete: true, failedItems: [], created: Object.keys(records),
  }, null, 2));
  return { mappings, records };
}

describe.each(['memory', 'user'] as const)('migrated %s production authority', (scope) => {
  it('retires 6-table migration/writes while serving pre-migrated opaque authority and failing closed', async () => {
    const s = await setup(scope);
    const retired = await s.migrate(uid, { dryRun: false });
    expect(retired.errors).toEqual([expect.stringMatching(/retired/i)]);
    expect(fs.existsSync(s.marker)).toBe(false);

    await seedOpaqueMigratedAuthority(scope, s, [
      { text: 'release every Friday', status: 'archived' },
      { text: 'review requires two people', status: 'active' },
    ]);
    expect(await s.prompt()).not.toContain('release every Friday');
    expect(await s.prompt()).toContain('review requires two people');
    expect(s.memory.listEntries(uid, scope).entries).toEqual(['review requires two people']);
    expect(s.verify(uid).ok).toBe(true);

    expect((await s.memory.addEntryTransactional(uid, scope, 'new fact')).error).toMatch(/retired/i);
    expect((await s.memory.replaceEntryTransactional(uid, scope, 'review requires two people', 'updated')).error).toMatch(/retired/i);
    expect((await s.memory.removeEntryTransactional(uid, scope, 'review requires two people')).error).toMatch(/retired/i);
    expect((await s.memory.clearMemoryAndInvalidateCognition(uid, scope)).error).toMatch(/retired/i);
    expect(fs.readFileSync(s.file, 'utf8')).toBe(s.original);
  });

  it('upgrades old version-1 markers explicitly without reviving archived facts', async () => {
    const s = await setup(scope, ['legacy archived fact']);
    const now = '2026-01-01T00:00:00Z';
    const ids = s.authority.memoryScopeIds(scope);
    const oldId = `assert-${scope === 'memory' ? 'shared' : 'user'}-memory-${sha('legacy archived fact').slice(0, 16)}`;
    await s.store.editCognitionDocument(uid, (doc) => {
      doc.ontology = {
        schemaVersion: 1, ownerId: uid, revision: 2,
        records: {
          [ids.module]: { id: ids.module, kind: 'module', version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'v1' }, name: scope, scope: { kind: 'personal' } },
          [ids.type]: { id: ids.type, kind: 'definition', moduleId: ids.module, version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'v1' }, name: scope, definitionKind: 'type' },
          [ids.entity]: { id: ids.entity, kind: 'entity', moduleId: ids.module, typeId: ids.type, version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'v1' }, name: scope },
          [ids.definition]: { id: ids.definition, kind: 'definition', moduleId: ids.module, version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'v1' }, name: scope, definitionKind: 'attribute' },
          [oldId]: {
            id: oldId, kind: 'assertion', moduleId: ids.module, subjectId: ids.entity, definitionId: ids.definition,
            version: 2, status: 'archived', access: 'task', certainty: 'confirmed', createdAt: now, updatedAt: now,
            source: { kind: 'legacy', label: 'v1' }, object: { kind: 'literal', valueType: 'text', value: 'legacy archived fact' },
          },
        },
        history: [], receipts: {},
      };
    });
    fs.writeFileSync(s.marker, JSON.stringify({ version: 1, at: now, uid, entries: 1, created: [oldId] }));
    expect((await s.migrate(uid, { dryRun: false })).errors).toEqual([]);
    expect(JSON.parse(fs.readFileSync(s.marker, 'utf8'))).toMatchObject({ version: 2, complete: true, failedItems: [] });
    expect(await s.prompt()).not.toContain('legacy archived fact');
  });

  it('refuses unknown marker versions, missing/foreign targets, and malformed markers without falling back', async () => {
    const s = await setup(scope);
    fs.writeFileSync(s.marker, JSON.stringify({ version: 999, uid }));
    expect((await s.migrate(uid, { dryRun: false })).errors.length).toBeGreaterThan(0);
    expect(s.verify(uid).ok).toBe(false);
    expect((await s.memory.removeEntryTransactional(uid, scope, 'release')).ok).toBe(false);

    await seedOpaqueMigratedAuthority(scope, s, [
      { text: 'release every Friday', status: 'archived' },
      { text: 'review requires two people', status: 'active' },
    ]);
    const marker = JSON.parse(fs.readFileSync(s.marker, 'utf8'));
    marker.uid = 'another-owner';
    fs.writeFileSync(s.marker, JSON.stringify(marker));
    expect(s.verify(uid).ok).toBe(false);
    expect((await s.migrate(uid, { dryRun: false })).errors.length).toBeGreaterThan(0);

    marker.uid = uid;
    marker.mappings[0].targetId = 'unknown-target';
    fs.writeFileSync(s.marker, JSON.stringify(marker));
    expect(s.verify(uid).ok).toBe(false);

    fs.rmSync(s.marker);
    expect(await s.prompt()).not.toContain('release every Friday');
    expect((await s.memory.addEntryTransactional(uid, scope, 'no legacy write')).ok).toBe(false);
    expect((await s.migrate(uid, { dryRun: false })).errors.length).toBeGreaterThan(0);

    fs.writeFileSync(s.marker, '{malformed');
    expect(await s.prompt()).not.toContain('release every Friday');
    expect(fs.readFileSync(s.file, 'utf8')).toBe(s.original);
  });

  it('pins stable IDs across dry-runs and rejects duplicate source record identities', async () => {
    const s = await setup(scope, Array.from({ length: 12 }, (_, i) => `note-${i}`));
    const first = await s.migrate(uid, { dryRun: true });
    const second = await s.migrate(uid, { dryRun: true });
    expect(first.plannedRecords).toEqual(second.plannedRecords);

    const text = 'source body';
    const header = '<!-- cogseed-agent-memory:v1 ' + JSON.stringify({
      recordId: 'mem_0123456789abcdef',
      contentSha256: sha(text), independent: true,
      sources: [{ kind: 'cognition_asset', sourceId: 'owner' }],
    }) + ' -->';
    fs.writeFileSync(s.file, [header + '\n' + text, header + '\n' + text].join('\n§\n'));
    expect((await s.migrate(uid, { dryRun: false })).errors.length).toBeGreaterThan(0);
    expect(s.store.loadCognitionStoreSync(uid).ontology).toBeUndefined();
  });
});

it('keeps nonmigrated USER/shared and agent/space behavior compatible', async () => {
  const s = await setup('memory');
  expect((await s.memory.replaceEntryTransactional(uid, 'memory', 'Friday', 'legacy changed')).ok).toBe(true);
  expect(await s.prompt()).toContain('legacy changed');
  expect((await s.memory.addEntryTransactional(uid, 'user', 'profile legacy')).ok).toBe(true);
  for (const scope of [{ agent: 'worker' }, { space: 'workspace' }]) {
    expect((await s.memory.addEntryTransactional(uid, scope, 'scoped value')).ok).toBe(true);
    expect((await s.memory.removeEntryTransactional(uid, scope, 'scoped value')).ok).toBe(true);
  }
  expect(fs.existsSync(s.marker)).toBe(false);
});

async function setupDualSourceRole(scope: 'memory' | 'user') {
  const s = await setup(scope, []);
  const records = await import('../../../../src/main/features/memory-records');
  const paths = await import('../../../../src/main/paths');
  const text = 'F1 original dual-source fact';
  const pureRole = 'F1 genuine unmigrated role profile';
  const otherRole = 'F1 other scope role profile';
  const ownRole = 'F1 independent template file profile';
  if (scope === 'memory') {
    expect(records.ensureRoleTemplateMemoryRecord(s.file, 'f1-dual-template', text, 2500).ok).toBe(true);
    expect((await s.memory.addEntryTransactional(uid, scope, text)).ok).toBe(true);
  } else {
    expect((await s.memory.addEntryTransactional(uid, scope, text)).ok).toBe(true);
    expect(records.ensureRoleTemplateMemoryRecord(s.file, 'f1-dual-template', text, 1500).ok).toBe(true);
  }
  const original = records.loadMemoryRecords(s.file).find(record => record.text === text)!;
  expect(original).toMatchObject({ independent: true,
    sources: [{ kind: 'role_template', sourceId: 'f1-dual-template' }] });
  expect(records.ensureRoleTemplateMemoryRecord(s.file, 'f1-pure-template', pureRole, 2500).ok).toBe(true);
  const otherFile = scope === 'memory' ? paths.userProfileFile(uid) : paths.userMemoryFile(uid);
  expect(records.ensureRoleTemplateMemoryRecord(otherFile, 'f1-other-template', otherRole, 2500).ok).toBe(true);
  expect(s.memory.addRoleTemplateMemoryEntry(uid, scope, 'f1-own-template', ownRole).ok).toBe(true);
  const ownFile = s.memory.roleTemplateMemoryFile(uid, 'f1-own-template');
  const sourceBytes = fs.readFileSync(s.file);
  const ownBytes = fs.readFileSync(ownFile);
  return { ...s, records, text, pureRole, otherRole, ownRole, original, sourceBytes, ownFile, ownBytes };
}

function expectF1RoleControls(prompt: string, s: Awaited<ReturnType<typeof setupDualSourceRole>>) {
  expect(prompt).toContain(s.pureRole);
  expect(prompt).toContain(s.otherRole);
  expect(prompt).toContain(s.ownRole);
}

describe.each(['memory', 'user'] as const)('F1 mapped dual-source %s role consumer', scope => {
  it.each(['missing', 'malformed'] as const)('%s authority cannot revive a dual-source original but keeps unmigrated role controls', async state => {
    const s = await setupDualSourceRole(scope);
    await seedOpaqueMigratedAuthority(scope, s, [
      { text: s.text, status: 'archived', sourceId: `record:${s.original.recordId}` },
    ]);
    if (state === 'missing') fs.rmSync(s.marker);
    else fs.writeFileSync(s.marker, '{malformed');
    const prompt = await s.prompt();
    expect(prompt).not.toContain(s.text);
    expectF1RoleControls(prompt, s);
    expect((await s.migrate(uid, { dryRun: false })).errors.length).toBeGreaterThan(0);
    expect(await s.prompt()).not.toContain(s.text);
    expect(fs.readFileSync(s.file)).toEqual(s.sourceBytes);
  });

  it('keeps an unmapped independent role original by record identity even when its body matches a mapped original', async () => {
    const s = await setupDualSourceRole(scope);
    await seedOpaqueMigratedAuthority(scope, s, [
      { text: s.text, status: 'archived', sourceId: `record:${s.original.recordId}` },
    ]);
    const ledger = JSON.parse(fs.readFileSync(s.marker, 'utf8'));
    const extraFile = path.join(path.dirname(s.file), 'f1-incoming.md');
    expect(s.records.ensureRoleTemplateMemoryRecord(extraFile, 'f1-unmapped-role', s.text, 2500).ok).toBe(true);
    expect(s.records.markMatchingRecordIndependent(extraFile, s.text, 2500)?.ok).toBe(true);
    const extra = s.records.loadMemoryRecords(extraFile)[0];
    expect(extra.recordId).not.toBe(s.original.recordId);
    expect(ledger.mappings.some((entry: { sourceId: string }) => entry.sourceId === `record:${extra.recordId}`)).toBe(false);
    fs.appendFileSync(s.file, '\n§\n' + fs.readFileSync(extraFile, 'utf8'));
    expect(await s.prompt()).toContain(s.text);
    fs.writeFileSync(s.file, s.sourceBytes);
    expect(await s.prompt()).not.toContain(s.text);
    expectF1RoleControls(await s.prompt(), s);
  });
});
