import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  AccountMigrationError, importAccountMigrationFiles, previewAccountMigrationFiles,
  readAccountMigrationJournal, retryAccountMigrationFiles, rollbackAccountMigrationFiles,
} from '../../../../src/main/features/cogseed_backend/account-migration-files';
import type { AccountMigrationScope } from '../../../../src/main/features/cogseed_backend/account-migration-types';

const UID = 'fixture-migration-a';
let root: string;
let sourceRoot: string;
let targetRoot: string;
let scope: AccountMigrationScope;
let previousRoot: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-migration-files-'));
  sourceRoot = path.join(root, 'source');
  targetRoot = path.join(root, 'target');
  scope = { userId: UID, migrationId: 'mig-1', sourceGeneration: 'gen-1', targetSchemaVersion: 1, sourceRoot, targetRoot };
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
});
afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

function options(overrides: Partial<Parameters<typeof previewAccountMigrationFiles>[0]> = {}) {
  return { scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: root, ...overrides };
}

function write(rel: string, body: string): string {
  const file = path.join(sourceRoot, UID, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
}

function seedConversation(cid: string, spaceId: string | null = null): string {
  const file = write(`cloud/chats/${cid}.jsonl`, `${JSON.stringify({ id: `${cid}-m1`, text: 'one' })}\n`);
  const indexFile = path.join(sourceRoot, UID, 'cloud/chats/_index.json');
  const rows = fs.existsSync(indexFile) ? JSON.parse(fs.readFileSync(indexFile, 'utf8')) : [];
  rows.push({ conversation_id: cid, space_id: spaceId, project_id: null, title: cid });
  fs.mkdirSync(path.dirname(indexFile), { recursive: true });
  fs.writeFileSync(indexFile, JSON.stringify(rows));
  return file;
}

it('refuses a Clean-Core database rather than importing its shadow JSON as authoritative', async () => {
  seedConversation('cid-shadow');
  write('cloud/state.db', 'SQLite format 3\0');
  await expect(previewAccountMigrationFiles(options())).rejects.toMatchObject({ code: 'E_MIGRATION_STATE_DB_UNSUPPORTED' });
  expect(fs.existsSync(targetRoot)).toBe(false);
});

it('replays existing library covers and descriptions, including an empty library, without copying its index', async () => {
  const file = 'cloud/contexts/.kb/lib-meta.json';
  const bytes = JSON.stringify({
    '旧库': { description: '旧版的封面和描述', cover: 'data:image/png;base64,AA==' },
    '空库': { description: '暂无内容' },
  });
  write(file, bytes);
  write('cloud/contexts/旧库/正文.md', '# 正文');
  write('cloud/contexts/.kb/vector.db', 'derived, not copied');
  fs.mkdirSync(path.join(sourceRoot, UID, 'cloud/contexts/空库'));
  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.sourceRelPath === file)?.objectKind).toBe('library_metadata');
  const imported = await importAccountMigrationFiles(options());
  expect(imported.entries.find(entry => entry.sourceRelPath === file)?.status).toBe('written');
  expect(fs.readFileSync(path.join(targetRoot, UID, file), 'utf8')).toBe(bytes);
  expect(fs.statSync(path.join(targetRoot, UID, 'cloud/contexts/空库')).isDirectory()).toBe(true);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/contexts/.kb/vector.db'))).toBe(false);
  expect(await importAccountMigrationFiles(options())).toEqual(imported);
});

it('restores KSTAR task history only with its original conversation and parent task', async () => {
  const cid = 'cid-kstar-history';
  seedConversation(cid);
  const now = '2026-12-13T01:00:00.000Z';
  const base = { ownerId: UID, schemaVersion: 1, createdAt: now, updatedAt: now };
  const taskId = 'kst-migrated-history';
  const task = `cloud/kstar/tasks/${taskId}.json`;
  const requirement = 'cloud/kstar/requirements/ksreq-migrated-history.json';
  const orphan = 'cloud/kstar/requirements/ksreq-missing-task.json';
  write(task, JSON.stringify({ ...base, conversationId: cid, id: taskId, status: 'closed', title: 'Old task',
    requirementIds: ['ksreq-migrated-history'] }));
  const req = { ...base, conversationId: cid, status: 'closed', goalText: 'Retain source proof', title: 'Old goal',
    userMessageIds: [`${cid}-m1`], episodeIds: [], projectionIds: [] };
  write(requirement, JSON.stringify({ ...req, id: 'ksreq-migrated-history', taskId }));
  write(orphan, JSON.stringify({ ...req, id: 'ksreq-missing-task', taskId: 'kst-missing' }));

  await previewAccountMigrationFiles(options());
  const imported = await importAccountMigrationFiles(options());
  expect(imported.entries.find(entry => entry.sourceRelPath === requirement)?.status).toBe('written');
  expect(imported.entries.find(entry => entry.sourceRelPath === orphan)?.reason).toBe('target-parent-unverified');
  expect(fs.existsSync(path.join(targetRoot, UID, orphan))).toBe(false);
});

it('rolls back to an isolated copy of the original account and retains the target edits', async () => {
  const conversation = 'cloud/chats/cid-before-cutover.jsonl';
  const sourceChat = seedConversation('cid-before-cutover');
  const pendingFile = 'cloud/marketplace/unknown-legacy-state.json';
  write(pendingFile, '{"legacy":true}');
  await previewAccountMigrationFiles(options());
  await importAccountMigrationFiles(options());
  const target = path.join(targetRoot, UID, conversation);
  fs.appendFileSync(target, '{"id":"new-message","text":"Added after migration"}\n');
  const rollbackRoot = path.join(root, 'rollback');
  fs.mkdirSync(rollbackRoot);

  const result = await rollbackAccountMigrationFiles({ ...options(), rollbackRoot });
  expect(result.changedTargetEntries).toContainEqual({ path: conversation, change: 'changed' });
  expect(fs.readFileSync(path.join(result.restoredAccountRoot, conversation), 'utf8')).toBe(fs.readFileSync(sourceChat, 'utf8'));
  expect(fs.readFileSync(path.join(result.restoredAccountRoot, pendingFile), 'utf8')).toBe('{"legacy":true}');
  expect(fs.readFileSync(target, 'utf8')).toContain('Added after migration');
  await expect(rollbackAccountMigrationFiles({ ...options(), rollbackRoot }))
    .rejects.toMatchObject({ code: 'E_MIGRATION_ROLLBACK_NOT_EMPTY' });
});

it('keeps a migrated conversation transcript, SDK context and saved account permissions under their original identities', async () => {
  const cid = 'legacy-commander-chat';
  seedConversation(cid);
  const session = `cloud/sessions/gconv-${cid}.jsonl`;
  const sidecar = `${session}.context.json`;
  const spill = `cloud/sessions/gconv-${cid}.tool-results/answer.txt`;
  const unrelated = 'cloud/sessions/gconv-unknown-chat.jsonl';
  const permissions = 'cloud/config/permissions.json';
  write(session, '{"role":"user","turnId":1,"content":"A stored prior turn"}\n');
  write(sidecar, '{"version":1,"nextTurnId":2}');
  write(spill, 'Stored tool result');
  write(unrelated, '{"role":"user","turnId":1,"content":"Unbound transcript"}\n');
  write(permissions, '{"version":1,"localExec":{"mode":"workspace_approval"}}');

  await previewAccountMigrationFiles(options());
  const imported = await importAccountMigrationFiles(options());
  for (const file of [session, sidecar, spill, permissions]) {
    expect(imported.entries.find(entry => entry.sourceRelPath === file)?.status).toBe('written');
    expect(fs.readFileSync(path.join(targetRoot, UID, file), 'utf8'))
      .toBe(fs.readFileSync(path.join(sourceRoot, UID, file), 'utf8'));
  }
  expect(imported.entries.find(entry => entry.sourceRelPath === unrelated)?.reason).toBe('parent-not-migrated');
  expect(fs.existsSync(path.join(targetRoot, UID, unrelated))).toBe(false);
});

it('preserves historical review and usage order while rejecting an unrelated owner ledger', async () => {
  const file = 'cloud/recall/jsonl/asset-usage-receipts/events.jsonl';
  const foreign = 'cloud/recall/jsonl/injection-receipts/events.jsonl';
  const decision = 'cloud/cogseed/review-decisions/fixture-target.jsonl';
  const meta = 'cloud/agents/_default/meta/COMPETENCE.md';
  const rows = ['applied', 'contradicted'].map(status => JSON.stringify({
    ownerId: UID, schemaVersion: 1, id: 'usage-receipt-1', status,
  })).join('\n') + '\n';
  write(file, rows);
  write(foreign, '{"ownerId":"another-account","schemaVersion":1,"id":"foreign-injection"}\n');
  write(decision, '{"target_ref":"fixture-target","decision_id":"rd_fixture123","timestamp":"2026-12-13T01:00:00.000Z","decision_type":"reject"}\n');
  write(meta, '# 原有助手经验');

  await previewAccountMigrationFiles(options());
  const imported = await importAccountMigrationFiles(options());
  for (const kind of [file, decision, meta]) {
    expect(imported.entries.find(entry => entry.sourceRelPath === kind)?.status).toBe('written');
    expect(fs.readFileSync(path.join(targetRoot, UID, kind), 'utf8'))
      .toBe(fs.readFileSync(path.join(sourceRoot, UID, kind), 'utf8'));
  }
  expect(imported.entries.find(entry => entry.sourceRelPath === foreign)?.reason).toBe('legacy-record-invalid');
  expect(fs.existsSync(path.join(targetRoot, UID, foreign))).toBe(false);
});

it('preserves classic ability records and versions and makes them readable in the current knowledge service', async () => {
  const at = '2026-11-21T10:00:00.000Z';
  const id = 'asset-classic-migration';
  const base = { schemaVersion: 1, ownerId: UID, id, candidateId: 'candidate-one', title: 'Classic asset',
    scope: 'personal', evidenceRefs: [], origin: 'manual', updatedAt: at };
  const current = { ...base, version: '2', statement: 'Revoked rule', status: 'revoked' };
  const version = { schemaVersion: 1, ownerId: UID, id: 'revision-one', assetId: id, version: '1', at,
    snapshot: { ...base, version: '1', statement: 'Original rule', status: 'active' } };
  const file = `cloud/recall/records/ability-assets/${id}.json`;
  const history = `cloud/recall/jsonl/ability-asset-versions/${id}.jsonl`;
  write(file, JSON.stringify(current));
  write(history, `${JSON.stringify(version)}\n`);
  write('cloud/recall/records/ability-assets/foreign-id.json', JSON.stringify({ ...base, id: 'foreign-id', ownerId: 'another-account' }));
  const agentId = 'migration-rule-agent';
  write(`cloud/agents/${agentId}/agent.json`, JSON.stringify({ agent_id: agentId, name: 'Migration assistant',
    owner_id: UID, execution_kind: 'cogseed-native', prompt: 'Use the verified rule.' }));
  const rule = { ruleId: 'pbrule-test-one', assetId: id, assetVersion: '1', purpose: 'Check reports', confirmedAt: at, revokedAt: at };
  const rulesFile = `cloud/personal_bot/rules/${agentId}.json`;
  const historical = Array.from({ length: 21 }, (_, index) => ({ ...rule, ruleId: `pbrule-test-${index}` }));
  const active = { ruleId: 'pbrule-active', assetId: id, assetVersion: '1', purpose: 'Check reports', confirmedAt: at };
  write(rulesFile, JSON.stringify({ version: 1, agentId, rules: [...historical, active] }));

  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.sourceRelPath === file)?.status).toBe('pending');
  expect(preview.entries.find(entry => entry.sourceRelPath === history)?.status).toBe('pending');
  expect(preview.entries.find(entry => entry.sourceIdHint === 'foreign-id')?.status).toBe('failed');
  const conflictingAsset = path.join(targetRoot, UID, file);
  fs.mkdirSync(path.dirname(conflictingAsset), { recursive: true });
  fs.writeFileSync(conflictingAsset, JSON.stringify({ ...current, statement: 'Different target asset' }));
  const blocked = await importAccountMigrationFiles(options());
  expect(blocked.entries.find(entry => entry.sourceRelPath === rulesFile)).toMatchObject({
    status: 'failed', reason: 'personal-bot-rule-asset-unverified', retryable: true,
  });
  expect(fs.existsSync(path.join(targetRoot, UID, rulesFile))).toBe(false);
  fs.unlinkSync(conflictingAsset);
  await retryAccountMigrationFiles(options());
  const imported = await importAccountMigrationFiles(options());
  expect(imported.entries.find(entry => entry.sourceRelPath === file)?.status).toBe('written');
  expect(imported.entries.find(entry => entry.sourceRelPath === history)?.status).toBe('written');
  expect(imported.entries.find(entry => entry.sourceRelPath === rulesFile)?.status).toBe('written');
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/recall/records/ability-assets/foreign-id.json'))).toBe(false);

  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
  const { readKnowledgeRecord, listKnowledgeVersions } = await import('../../../../src/main/features/cognition/knowledge-service');
  expect(await readKnowledgeRecord(UID, id)).toMatchObject(current);
  expect(await listKnowledgeVersions(UID, id)).toMatchObject([{ version: '1', snapshot: { statement: 'Original rule' } }]);
  const { listPersonalBotRules } = await import('../../../../src/main/features/personal_bot_rules');
  const readRules = await listPersonalBotRules(UID, agentId);
  expect(readRules).toHaveLength(22);
  // The current asset is v2. Only the active v1 reference gets a read-time warning.
  expect(readRules).toEqual(expect.arrayContaining([...historical, { ...active, versionChanged: true }]));
  expect(JSON.parse(fs.readFileSync(path.join(targetRoot, UID, rulesFile), 'utf8'))).toEqual({
    version: 1, agentId, rules: [...historical, active],
  });
});

it('previews/imports index-confirmed conversation files and repeats as a no-op', async () => {
  seedConversation('cid-a');
  seedConversation('cid-b');
  write('cloud/kstar/extraction-runs/run-a.json', '{}');
  const preview = await previewAccountMigrationFiles(options());
  expect(preview.phase).toBe('preview');
  expect(preview.entries).toHaveLength(2);
  expect(preview.index?.rows).toHaveLength(2);
  expect(preview.pendingDomains).toContain('kstar');
  const imported = await importAccountMigrationFiles(options());
  expect(imported.phase).toBe('verify');
  expect(imported.complete).toBe(true);
  expect(imported.entries.every(entry => entry.status === 'written')).toBe(true);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/chats/cid-a.jsonl'))).toBe(true);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/chats/_index.json'))).toBe(true);
  const repeated = await importAccountMigrationFiles(options());
  expect(repeated.complete).toBe(true);
  expect(repeated.entries.every(entry => entry.status === 'written')).toBe(true);
});

it('resumes from the journal after a partial write, and parallel callers serialize', async () => {
  seedConversation('cid-a');
  seedConversation('cid-b');
  await previewAccountMigrationFiles(options());
  const partial = await importAccountMigrationFiles({ ...options(), stopAfter: 1 });
  expect(partial.phase).toBe('write');
  expect(partial.entries.filter(entry => entry.status === 'written')).toHaveLength(1);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/chats/cid-b.jsonl'))).toBe(false);
  const [first, second] = await Promise.all([
    importAccountMigrationFiles(options()),
    importAccountMigrationFiles(options()),
  ]);
  expect(first.complete).toBe(true);
  expect(second.complete).toBe(true);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/chats/cid-b.jsonl'))).toBe(true);
});

it('rejects a symlink account root, incomplete inventory and a target alias', async () => {
  seedConversation('cid-a');
  const aliasRoot = path.join(root, 'alias');
  fs.mkdirSync(aliasRoot, { recursive: true });
  fs.symlinkSync(path.join(sourceRoot, UID), path.join(aliasRoot, UID), 'dir');
  await expect(previewAccountMigrationFiles(options({ scope: { ...scope, sourceRoot: aliasRoot }, authorizedSourceRoot: aliasRoot })))
    .rejects.toMatchObject({ code: 'E_INVENTORY_ACCOUNT_ALIAS' });

  fs.symlinkSync(path.join(sourceRoot, UID, 'cloud/chats/cid-a.jsonl'), path.join(sourceRoot, UID, 'cloud/chats/cid-link.jsonl'), 'file');
  await expect(previewAccountMigrationFiles(options())).rejects.toMatchObject({ code: 'E_MIGRATION_INCOMPLETE_SOURCE' });
  fs.unlinkSync(path.join(sourceRoot, UID, 'cloud/chats/cid-link.jsonl'));

  const targetAlias = path.join(root, 'target-alias');
  fs.symlinkSync(targetRoot, targetAlias, 'dir');
  await expect(previewAccountMigrationFiles(options({ scope: { ...scope, targetRoot: targetAlias } })))
    .rejects.toMatchObject({ code: 'E_MIGRATION_TARGET_ALIAS' });
});

it('validates the full journal scope and rejects a changed checkpoint generation', async () => {
  seedConversation('cid-a');
  await previewAccountMigrationFiles(options());
  await expect(readAccountMigrationJournal({ ...scope, sourceGeneration: 'gen-2' }, sourceRoot, root))
    .rejects.toMatchObject({ code: 'E_MIGRATION_SCOPE_CONFLICT' });
  await expect(previewAccountMigrationFiles(options({ scope: { ...scope, sourceGeneration: 'gen-2' } })))
    .rejects.toMatchObject({ code: 'E_MIGRATION_SCOPE_CONFLICT' });
  await expect(previewAccountMigrationFiles(options({ scope: { ...scope, migrationId: '../escape' } })))
    .rejects.toMatchObject({ code: 'E_MIGRATION_SCOPE_INVALID' });
  const journalFile = path.join(targetRoot, '.cogseed-migration', `${scope.migrationId}.json`);
  const tampered = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
  tampered.entries[0].targetRelPath = '../escape.jsonl';
  fs.writeFileSync(journalFile, JSON.stringify(tampered));
  await expect(importAccountMigrationFiles(options())).rejects.toMatchObject({ code: 'E_MIGRATION_JOURNAL_CORRUPT' });
});

it('does not merge same-id scopes or copy damaged jsonl, and never marks a conflict complete', async () => {
  write('cloud/chats/cid-dup.jsonl', '{"id":"m1"}\n');
  write('cloud/chats/cid-bad.jsonl', '{not-json\n');
  write('cloud/chats/_index.json', JSON.stringify([
    { conversation_id: 'cid-dup', space_id: 'sp-a', project_id: null },
    { conversation_id: 'cid-dup', space_id: 'sp-b', project_id: null },
    { conversation_id: 'cid-bad', space_id: null, project_id: null },
  ]));
  const preview = await previewAccountMigrationFiles(options());
  const dup = preview.entries.find(entry => entry.sourceIdHint === 'cid-dup')!;
  const bad = preview.entries.find(entry => entry.sourceIdHint === 'cid-bad')!;
  expect(dup).toMatchObject({ status: 'conflict', reason: 'same-id-across-spaces', retryable: true });
  expect(bad).toMatchObject({ status: 'failed', reason: 'damaged-jsonl', retryable: true });
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/chats/cid-dup.jsonl'))).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/chats/cid-bad.jsonl'))).toBe(false);
});

it('verifies the copied index and conversation bytes through the original chat reader', async () => {
  seedConversation('cid-read');
  await previewAccountMigrationFiles(options());
  await importAccountMigrationFiles(options());
  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const chats = await import('../../../../src/main/features/chats');
  const rows = await chats.listConversations(UID);
  expect(rows.map(row => row.conversation_id)).toContain('cid-read');
  const conversation = await chats.getConversation(UID, 'cid-read');
  expect(conversation).toMatchObject({ conversation_id: 'cid-read', title: 'cid-read' });
  expect(await chats.getMessages(UID, 'cid-read')).toMatchObject([{ id: 'cid-read-m1', text: 'one' }]);
});

it('rejects overlapping roots and a missing journal', async () => {
  seedConversation('cid-a');
  await expect(previewAccountMigrationFiles(options({ scope: { ...scope, targetRoot: path.join(sourceRoot, UID, 'nested') } })))
    .rejects.toMatchObject({ code: 'E_MIGRATION_TARGET_NOT_ISOLATED' });
  await expect(importAccountMigrationFiles(options()))
    .rejects.toMatchObject({ code: 'E_MIGRATION_JOURNAL_MISSING' });
  await expect(importAccountMigrationFiles(options({ scope: { ...scope, targetRoot: path.join(root, 'unrelated') } })))
    .rejects.toBeInstanceOf(AccountMigrationError);
});


it('accepts the original index {items} shape and publishes only verified rows', async () => {
  write('cloud/chats/cid-a.jsonl', '{"id":"a"}\n');
  write('cloud/chats/cid-b.jsonl', '{"id":"b"}\n');
  write('cloud/chats/_index.json', JSON.stringify({ items: [
    { conversation_id: 'cid-a', title: 'a' }, { conversation_id: 'cid-b', title: 'b' },
  ] }));
  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries).toHaveLength(2);
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  const targetIndex = JSON.parse(fs.readFileSync(path.join(targetRoot, UID, 'cloud/chats/_index.json'), 'utf8'));
  expect(targetIndex.map((row: any) => row.conversation_id)).toEqual(['cid-a', 'cid-b']);
});

it('never uses a verified account preference as proof that a same-id conversation copied', async () => {
  seedConversation('account_preferences');
  seedConversation('valid-conversation');
  write('cloud/config/preferences.json', '{}');
  await previewAccountMigrationFiles(options());
  const chatRoot = path.join(targetRoot, UID, 'cloud/chats');
  fs.mkdirSync(chatRoot, { recursive: true });
  fs.writeFileSync(path.join(chatRoot, 'account_preferences.jsonl'), '{"id":"different"}\n');
  const result = await importAccountMigrationFiles(options());
  expect(result.complete).toBe(false);
  expect(result.index?.status).toBe('written');
  const rows = JSON.parse(fs.readFileSync(path.join(chatRoot, '_index.json'), 'utf8'));
  expect(rows.map((row: { conversation_id: string }) => row.conversation_id)).toEqual(['valid-conversation']);
});

it('retries a target conflict only through the explicit checkpoint', async () => {
  seedConversation('cid-retry');
  await previewAccountMigrationFiles(options());
  const target = path.join(targetRoot, UID, 'cloud/chats/cid-retry.jsonl');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'different bytes');
  const conflicted = await importAccountMigrationFiles(options());
  expect(conflicted.complete).toBe(false);
  expect(conflicted.entries[0]).toMatchObject({ status: 'conflict', retryable: true });
  fs.rmSync(target);
  const retry = await retryAccountMigrationFiles(options());
  expect(retry.phase).toBe('write');
  expect(retry.entries[0].status).toBe('pending');
  const completed = await importAccountMigrationFiles(options());
  expect(completed.complete).toBe(true);
});

it('rejects a symlinked journal/account path inside the target', async () => {
  seedConversation('cid-a');
  fs.mkdirSync(targetRoot, { recursive: true });
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.symlinkSync(elsewhere, path.join(targetRoot, '.cogseed-migration'), 'dir');
  await expect(previewAccountMigrationFiles(options())).rejects.toMatchObject({ code: 'E_MIGRATION_TARGET_ALIAS' });
});

it('verifies copied conversation bytes before publishing the index after a resumed interruption', async () => {
  const sourceFile = seedConversation('cid-race');
  await previewAccountMigrationFiles(options());
  const partial = await importAccountMigrationFiles({ ...options(), stopAfter: 1 });
  expect(partial.phase).toBe('write');
  const target = path.join(targetRoot, UID, 'cloud/chats/cid-race.jsonl');
  fs.writeFileSync(target, 'rewritten-after-copy');
  const resumed = await importAccountMigrationFiles(options());
  expect(resumed.complete).toBe(false);
  expect(resumed.entries[0]).toMatchObject({ status: 'failed', reason: 'target-hash-mismatch', retryable: true });
  expect(resumed.index).toMatchObject({ status: 'failed', reason: 'no-verified-targets' });
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/chats/_index.json'))).toBe(false);
  expect(fs.readFileSync(sourceFile, 'utf8')).toBe('{"id":"cid-race-m1","text":"one"}\n');
});

it('rejects a target conversation symlink even when its bytes match the source', async () => {
  const sourceFile = seedConversation('cid-link');
  await previewAccountMigrationFiles(options());
  const target = path.join(targetRoot, UID, 'cloud/chats/cid-link.jsonl');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.symlinkSync(sourceFile, target, 'file');
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  expect(imported.entries[0]).toMatchObject({ status: 'conflict', reason: 'target-alias' });
  expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
});

it('rejects a journal path that is itself a symlink', async () => {
  seedConversation('cid-journal');
  const journalDir = path.join(targetRoot, '.cogseed-migration');
  fs.mkdirSync(journalDir, { recursive: true });
  const elsewhere = path.join(root, 'journal-elsewhere.json');
  fs.writeFileSync(elsewhere, '{}');
  fs.symlinkSync(elsewhere, path.join(journalDir, `${scope.migrationId}.json`), 'file');
  await expect(previewAccountMigrationFiles(options()))
    .rejects.toMatchObject({ code: 'E_MIGRATION_TARGET_ALIAS' });
});

it('migrates the account preferences file and reads it back with the original config reader', async () => {
  const file = write('cloud/config/preferences.json', JSON.stringify({ language: 'zh', ui_language: 'zh' }));
  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.objectKind === 'account_config')).toMatchObject({
    sourceRelPath: 'cloud/config/preferences.json', status: 'pending',
  });
  expect(preview.pendingDomains).not.toContain('config');
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify({ language: 'zh', ui_language: 'zh' }));
  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  const config = await import('../../../../src/main/features/config');
  expect(config.readPreferencesForUser(UID)).toMatchObject({ language: 'zh', ui_language: 'zh' });
});

it('migrates a synthetic agent + space and reads both back with the original owners', async () => {
  process.env.COGSEED_WORKSPACE_ROOT = sourceRoot;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const agents = await import('../../../../src/main/features/agents');
  const agent = await agents.createCustomAgentForUser(UID, {
    name: 'SyntheticAgent', description: 'migration fixture', workflow: 'reply', category: 'office',
  } as never) as { agent_id: string };
  expect(agent?.agent_id).toBeTruthy();
  const spaces = await import('../../../../src/main/features/spaces');
  const created = await spaces.createSpace(UID, {
    name: 'Synthetic Space', space_id: 'sp_synthetic', extra_agents: [agent.agent_id],
  } as never);
  expect(created).toMatchObject({ ok: true, space: { space_id: 'sp_synthetic', name: 'Synthetic Space' } });
  const paths = await import('../../../../src/main/paths');
  const agentFile = path.join(paths.userAgentsDir(UID), agent.agent_id, 'agent.json');
  const metaFile = paths.spaceMetaFile(UID, 'sp_synthetic');
  const markerFile = path.join(paths.spaceContentDir(UID, 'sp_synthetic'), '.space-id');
  const agentBytes = fs.readFileSync(agentFile);
  const metaBytes = fs.readFileSync(metaFile);
  const markerBytes = fs.readFileSync(markerFile);

  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.map(entry => entry.objectKind).sort()).toEqual(['agent', 'space_marker', 'space_meta']);
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  expect(fs.readFileSync(agentFile)).toEqual(agentBytes);
  expect(fs.readFileSync(metaFile)).toEqual(metaBytes);
  expect(fs.readFileSync(markerFile)).toEqual(markerBytes);

  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  const agentsAfter = await import('../../../../src/main/features/agents');
  const readAgent = await agentsAfter.getAgentForUser(UID, agent.agent_id);
  expect(readAgent).toMatchObject({ agent_id: agent.agent_id, name: 'SyntheticAgent' });
  const spacesAfter = await import('../../../../src/main/features/spaces');
  const readSpace = await spacesAfter.getSpace(UID, 'sp_synthetic');
  expect(readSpace).toMatchObject({ space_id: 'sp_synthetic', name: 'Synthetic Space', extra_agents: [agent.agent_id] });
  const targetMarker = path.join((await import('../../../../src/main/paths')).spaceContentDir(UID, 'sp_synthetic'), '.space-id');
  expect(fs.readFileSync(targetMarker, 'utf8').trim()).toBe('sp_synthetic');
});

it('rejects an agent target namespace alias and keeps source untouched', async () => {
  const agentFile = write('cloud/agents/agent-x/agent.json', JSON.stringify({ agent_id: 'agent-x', name: 'AgentX' }));
  await previewAccountMigrationFiles(options());
  const targetAgents = path.join(targetRoot, UID, 'cloud/agents');
  fs.mkdirSync(targetAgents, { recursive: true });
  fs.symlinkSync(path.dirname(agentFile), path.join(targetAgents, 'agent-x'), 'dir');
  await expect(importAccountMigrationFiles(options()))
    .rejects.toMatchObject({ code: 'E_MIGRATION_TARGET_ALIAS' });
  expect(fs.readFileSync(agentFile, 'utf8')).toContain('agent-x');
});

it('resumes an interrupted agent/space import and explicitly retries the failed item', async () => {
  const agentFile = write('cloud/agents/agent-y/agent.json', JSON.stringify({ agent_id: 'agent-y', name: 'AgentY' }));
  write('cloud/spaces/sp-y.json', JSON.stringify({ space_id: 'sp-y', name: 'SpaceY', extra_agents: ['agent-y'] }));
  write('cloud/spaces/SpaceY/.space-id', 'sp-y');
  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries).toHaveLength(3);
  const partial = await importAccountMigrationFiles({ ...options(), stopAfter: 1 });
  expect(partial.phase).toBe('write');
  const targetAgent = path.join(targetRoot, UID, 'cloud/agents/agent-y/agent.json');
  fs.writeFileSync(targetAgent, 'rewritten');
  const interrupted = await importAccountMigrationFiles(options());
  expect(interrupted.complete).toBe(false);
  expect(interrupted.entries.find(entry => entry.objectKind === 'agent')).toMatchObject({
    status: 'failed', reason: 'target-hash-mismatch', retryable: true,
  });
  expect(fs.readFileSync(agentFile, 'utf8')).toBe(JSON.stringify({ agent_id: 'agent-y', name: 'AgentY' }));
  fs.rmSync(targetAgent);
  await retryAccountMigrationFiles(options());
  const completed = await importAccountMigrationFiles(options());
  expect(completed.complete).toBe(true);
  expect(fs.readFileSync(targetAgent, 'utf8')).toBe(JSON.stringify({ agent_id: 'agent-y', name: 'AgentY' }));
});

it('migrates a synthetic Runtime task, session and event stream and preserves replay idempotency', async () => {
  process.env.COGSEED_WORKSPACE_ROOT = sourceRoot;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const taskStore = await import('../../../../src/main/features/cogseed_backend/task-store');
  const { createPersonalAssistantForUser } = await import('../../../../src/main/features/agents');
  const { agent_id: agentId } = await createPersonalAssistantForUser(UID, {
    name: 'Migration continuation assistant', instructions: 'Synthetic migration acceptance.',
  });
  const { createConversation } = await import('../../../../src/main/features/chats');
  const { conversation_id: conversationId } = await createConversation(UID, {
    title: 'Migration continuation fixture', agentId, personalBotAgentId: agentId,
  });
  const created = await taskStore.createCogSeedTask(UID, {
    requestId: 'req-runtime-migration', task: 'Synthetic runtime task', executionKind: 'cogseed-native',
    conversationId, agentId,
  });
  expect(created.created).toBe(true);
  const task = created.task;
  const { transitionCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/lifecycle');
  await transitionCogSeedTask(UID, task.taskId, 'queued');
  await transitionCogSeedTask(UID, task.taskId, 'running');
  const eventStore = await import('../../../../src/main/features/cogseed_backend/event-store');
  const eventsBefore = await eventStore.readCogSeedTaskEvents(UID, task.taskId);
  expect(eventsBefore.length).toBeGreaterThan(0);
  const paths = await import('../../../../src/main/features/cogseed_backend/paths');
  const taskFile = paths.cogseedTaskFile(UID, task.taskId);
  const sessionFile = paths.cogseedSessionFile(UID, task.sessionId);
  const eventsFile = paths.cogseedTaskEventsFile(UID, task.taskId);
  const taskBytes = fs.readFileSync(taskFile);
  const sessionBytes = fs.readFileSync(sessionFile);
  const eventsBytes = fs.readFileSync(eventsFile);

  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.map(entry => entry.objectKind)).toEqual(
    expect.arrayContaining(['runtime_task', 'runtime_session', 'runtime_task_events', 'runtime_request_claim']),
  );
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  expect(fs.readFileSync(taskFile)).toEqual(taskBytes);
  expect(fs.readFileSync(sessionFile)).toEqual(sessionBytes);
  expect(fs.readFileSync(eventsFile)).toEqual(eventsBytes);
  await importAccountMigrationFiles(options());
  expect(fs.readFileSync(eventsFile)).toEqual(eventsBytes);

  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
  const taskStoreAfter = await import('../../../../src/main/features/cogseed_backend/task-store');
  const readTask = await taskStoreAfter.readCogSeedTask(UID, task.taskId);
  expect(readTask).toMatchObject({ taskId: task.taskId, sessionId: task.sessionId, requestId: task.requestId });
  const claim = await taskStoreAfter.readCogSeedTaskByRequestIdStrict(UID, task.requestId);
  expect(claim).toMatchObject({ taskId: task.taskId, requestId: task.requestId });
  const sessionStoreAfter = await import('../../../../src/main/features/cogseed_backend/session-store');
  const readSession = await sessionStoreAfter.readCogSeedSession(UID, task.sessionId);
  expect(readSession).toMatchObject({ sessionId: task.sessionId, ownerId: UID });
  const eventStoreAfter = await import('../../../../src/main/features/cogseed_backend/event-store');
  const eventsAfter = await eventStoreAfter.readCogSeedTaskEvents(UID, task.taskId);
  expect(eventsAfter.map(event => event.sequence)).toEqual(eventsBefore.map(event => event.sequence));
  expect(eventsAfter.map(event => event.type)).toEqual(eventsBefore.map(event => event.type));

  const { recoverCogSeedTasksAtBoot } = await import('../../../../src/main/features/cogseed_backend/boot-recovery');
  await recoverCogSeedTasksAtBoot(UID);
  expect(await taskStoreAfter.readCogSeedTask(UID, task.taskId)).toMatchObject({ status: 'recoverable', conversationId });
  const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
  const calls: string[] = [];
  const completed = 'Synthetic continuation completed inside the migrated conversation.';
  const controller = createCogSeedRuntimeController({
    runtimeHealthWatchdog: false,
    runtime: {
      async *run(_uid, input) {
        calls.push(input.request_id);
        yield { type: 'result', status: 'completed', request_id: input.request_id,
          runtime_session_id: input.runtime_session_id, text: completed };
      },
      async shutdown() {},
    },
  });
  const resume = { requestId: 'req-migration-resume-once', continuation: 'Resume the synthetic task.' };
  await Promise.all([
    controller.resumeCogSeedTask(UID, task.taskId, resume),
    controller.resumeCogSeedTask(UID, task.taskId, resume),
  ]);
  await controller.waitForTaskTurn(UID, task.taskId);
  expect(calls).toEqual([resume.requestId]);
  expect(await taskStoreAfter.readCogSeedTask(UID, task.taskId)).toMatchObject({
    status: 'completed', taskId: task.taskId, sessionId: task.sessionId, conversationId, resultDeliveryState: 'delivered',
  });
  const { getMessages } = await import('../../../../src/main/features/chats');
  expect((await getMessages(UID, conversationId, 100)).filter(message => message.text === completed)).toHaveLength(1);
});

it('keeps bad agent/space/task/event references as failed entries and never fabricates targets', async () => {
  write('cloud/agents/agent-a/agent.json', JSON.stringify({ agent_id: 'agent-b', name: 'Wrong' }));
  write('cloud/spaces/SpaceX/.space-id', 'sp-missing');
  write('cloud/cogseed/tasks/task-a.json', JSON.stringify({
    taskId: 'task-b', sessionId: 'session-a', ownerId: UID, requestId: 'req-a',
  }));
  write('cloud/cogseed/task-events/task-a.jsonl', `${JSON.stringify({
    schemaVersion: 1, eventId: 'event-1', taskId: 'task-a', sessionId: 'session-a', sequence: 1,
  })}\n`);
  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.objectKind === 'agent')).toMatchObject({ status: 'failed', reason: 'agent-id-mismatch' });
  expect(preview.entries.find(entry => entry.objectKind === 'space_marker')).toMatchObject({ status: 'failed', reason: 'space-marker-missing-meta' });
  expect(preview.entries.find(entry => entry.objectKind === 'runtime_task')).toMatchObject({ status: 'failed', reason: 'task-id-mismatch' });
  expect(preview.entries.find(entry => entry.objectKind === 'runtime_task_events')).toMatchObject({ status: 'failed', reason: 'event-identity-mismatch' });
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/agents/agent-a/agent.json'))).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/spaces/SpaceX/.space-id'))).toBe(false);
});

it('rejects legal-but-wrong cross-file references between two writer-created task lines', async () => {
  process.env.COGSEED_WORKSPACE_ROOT = sourceRoot;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const taskStore = await import('../../../../src/main/features/cogseed_backend/task-store');
  const a = await taskStore.createCogSeedTask(UID, { requestId: 'req-line-a', task: 'Line A', executionKind: 'cogseed-native' });
  const b = await taskStore.createCogSeedTask(UID, { requestId: 'req-line-b', task: 'Line B', executionKind: 'cogseed-native' });
  const paths = await import('../../../../src/main/features/cogseed_backend/paths');
  const eventsA = paths.cogseedTaskEventsFile(UID, a.task.taskId);
  const claimA = paths.cogseedRequestClaimFile(UID, 'req-line-a');
  const eventRows = fs.readFileSync(eventsA, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  eventRows[0].sessionId = b.task.sessionId;
  fs.writeFileSync(eventsA, `${eventRows.map(row => JSON.stringify(row)).join('\n')}\n`);
  const claimRow = JSON.parse(fs.readFileSync(claimA, 'utf8'));
  claimRow.taskId = b.task.taskId;
  fs.writeFileSync(claimA, JSON.stringify(claimRow));
  const editedEvents = fs.readFileSync(eventsA);
  const editedClaim = fs.readFileSync(claimA);

  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.objectKind === 'runtime_task_events'
    && entry.sourceRelPath.endsWith(`${a.task.taskId}.jsonl`))).toMatchObject({
    status: 'failed', reason: 'event-identity-mismatch',
  });
  expect(preview.entries.find(entry => entry.objectKind === 'runtime_request_claim'
    && entry.sourceRelPath.endsWith('req-line-a.json'))).toMatchObject({
    status: 'failed', reason: 'claim-request-mismatch',
  });
  expect(preview.entries.find(entry => entry.objectKind === 'runtime_task'
    && entry.sourceRelPath.endsWith(`${a.task.taskId}.json`))).toMatchObject({ status: 'pending' });
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  expect(fs.readFileSync(eventsA)).toEqual(editedEvents);
  expect(fs.readFileSync(claimA)).toEqual(editedClaim);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/cogseed/task-events', `${a.task.taskId}.jsonl`))).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/cogseed/requests/req-line-a.json'))).toBe(false);
});

it('marks dependent task/event/claim entries retryable when the target session parent conflicts', async () => {
  process.env.COGSEED_WORKSPACE_ROOT = sourceRoot;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const taskStore = await import('../../../../src/main/features/cogseed_backend/task-store');
  const created = await taskStore.createCogSeedTask(UID, {
    requestId: 'req-parent-conflict', task: 'Parent conflict', executionKind: 'cogseed-native',
  });
  const task = created.task;
  await previewAccountMigrationFiles(options());
  const targetSession = path.join(targetRoot, UID, 'cloud/cogseed/sessions', `${task.sessionId}.json`);
  fs.mkdirSync(path.dirname(targetSession), { recursive: true });
  fs.writeFileSync(targetSession, 'different session bytes');
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  expect(imported.phase).toBe('write');
  expect(imported.entries.find(entry => entry.objectKind === 'runtime_session')).toMatchObject({
    status: 'conflict', reason: 'target-conflict', retryable: true,
  });
  for (const kind of ['runtime_task', 'runtime_task_events', 'runtime_request_claim']) {
    expect(imported.entries.find(entry => entry.objectKind === kind)).toMatchObject({
      status: 'failed', reason: 'parent-not-migrated', retryable: true,
    });
  }
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/cogseed/tasks', `${task.taskId}.json`))).toBe(false);
  fs.rmSync(targetSession);
  await retryAccountMigrationFiles(options());
  const completed = await importAccountMigrationFiles(options());
  expect(completed.complete).toBe(true);
});

function seedSpaceConversation(sid: string, dir: string, cid: string, title: string, body: string, shape: 'array' | 'items' = 'array'): void {
  write(`cloud/spaces/${sid}.json`, JSON.stringify({ space_id: sid, name: title, extra_agents: [] }));
  write(`cloud/spaces/${dir}/.space-id`, sid);
  const row = { conversation_id: cid, title, space_id: sid };
  write(`cloud/spaces/${dir}/chats/_index.json`, JSON.stringify(shape === 'array' ? [row] : { items: [row] }));
  write(`cloud/spaces/${dir}/chats/${cid}.jsonl`, `${JSON.stringify({ id: `${cid}-m1`, text: body })}\n`);
}

it('migrates two same-CID space conversations independently and reads each per-space index', async () => {
  seedSpaceConversation('sp-a', 'SpaceA', 'cid-shared', 'Space A', 'body-a');
  seedSpaceConversation('sp-b', 'SpaceB', 'cid-shared', 'Space B', 'body-b', 'items');
  const preview = await previewAccountMigrationFiles(options());
  expect(preview.spaceIndexes).toHaveLength(2);
  expect(preview.entries.filter(entry => entry.objectKind === 'space_conversation_file')).toHaveLength(2);
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  expect(imported.spaceIndexes?.every(index => index.status === 'written')).toBe(true);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/chats/cid-shared.jsonl'))).toBe(false);

  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  const chats = await import('../../../../src/main/features/chats');
  const a = await chats.listSpaceConversationsLight(UID, 'sp-a');
  const b = await chats.listSpaceConversationsLight(UID, 'sp-b');
  expect(a).toMatchObject([{ conversation_id: 'cid-shared', title: 'Space A', space_id: 'sp-a' }]);
  expect(b).toMatchObject([{ conversation_id: 'cid-shared', title: 'Space B', space_id: 'sp-b' }]);
  const paths = await import('../../../../src/main/paths');
  expect(fs.readFileSync(paths.spaceChatJsonlFile(UID, 'sp-a', 'cid-shared'), 'utf8')).toContain('body-a');
  expect(fs.readFileSync(paths.spaceChatJsonlFile(UID, 'sp-b', 'cid-shared'), 'utf8')).toContain('body-b');
  // Original getMessages() resolves cloud/chats, not the per-space chats dir.
  expect(await chats.getMessages(UID, 'cid-shared')).toEqual([]);
  const targetA = paths.spaceChatJsonlFile(UID, 'sp-a', 'cid-shared');
  const targetB = paths.spaceChatJsonlFile(UID, 'sp-b', 'cid-shared');
  const indexA = paths.spaceChatIndexFile(UID, 'sp-a');
  const before = [fs.readFileSync(targetA), fs.readFileSync(targetB), fs.readFileSync(indexA)];
  const pageA = await chats.getSpaceMessagesPage(UID, 'sp-a', 'cid-shared');
  const pageB = await chats.getSpaceMessagesPage(UID, 'sp-b', 'cid-shared');
  expect(pageA.history).toMatchObject([{ id: 'cid-shared-m1', text: 'body-a' }]);
  expect(pageB.history).toMatchObject([{ id: 'cid-shared-m1', text: 'body-b' }]);
  expect(await chats.getSpaceMessagesPage(UID, 'sp-a', 'cid-shared')).toEqual(pageA);
  expect(await chats.getSpaceMessagesPage(UID, 'sp-b', 'cid-shared')).toEqual(pageB);
  expect(await chats.getSpaceMessagesPage(UID, 'sp-b', 'cid-missing')).toEqual({ history: [], nextCursor: null });
  expect(await chats.getSpaceMessagesPage('other-account', 'sp-a', 'cid-shared')).toEqual({ history: [], nextCursor: null });
  expect([fs.readFileSync(targetA), fs.readFileSync(targetB), fs.readFileSync(indexA)]).toEqual(before);
});

it('keeps a space index unpublished after target conflict and retries from the explicit checkpoint', async () => {
  seedSpaceConversation('sp-a', 'SpaceA', 'cid-conflict', 'Space A', 'body-a');
  await previewAccountMigrationFiles(options());
  const targetFile = path.join(targetRoot, UID, 'cloud/spaces/SpaceA/chats/cid-conflict.jsonl');
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, 'different bytes');
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  expect(imported.spaceIndexes?.[0]).toMatchObject({ status: 'failed', reason: 'no-verified-targets' });
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/spaces/SpaceA/chats/_index.json'))).toBe(false);
  fs.rmSync(targetFile);
  await retryAccountMigrationFiles(options());
  const completed = await importAccountMigrationFiles(options());
  expect(completed.complete).toBe(true);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/spaces/SpaceA/chats/_index.json'))).toBe(true);
});

it('rejects a space message alias and preserves the other space read', async () => {
  seedSpaceConversation('sp-a', 'SpaceA', 'cid-alias', 'Space A', 'body-a');
  seedSpaceConversation('sp-b', 'SpaceB', 'cid-alias', 'Space B', 'body-b');
  await previewAccountMigrationFiles(options());
  await importAccountMigrationFiles(options());
  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  const paths = await import('../../../../src/main/paths');
  const chats = await import('../../../../src/main/features/chats');
  const fileA = paths.spaceChatJsonlFile(UID, 'sp-a', 'cid-alias');
  const fileB = paths.spaceChatJsonlFile(UID, 'sp-b', 'cid-alias');
  fs.rmSync(fileA);
  fs.symlinkSync(fileB, fileA, 'file');
  expect(await chats.getSpaceMessagesPage(UID, 'sp-a', 'cid-alias')).toEqual({ history: [], nextCursor: null });
  expect((await chats.getSpaceMessagesPage(UID, 'sp-b', 'cid-alias')).history).toMatchObject([{ text: 'body-b' }]);
});

it('rejects duplicate or tombstoned space index rows without side effects', async () => {
  seedSpaceConversation('sp-a', 'SpaceA', 'cid-dupe', 'Space A', 'body-a');
  await previewAccountMigrationFiles(options());
  await importAccountMigrationFiles(options());
  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  const paths = await import('../../../../src/main/paths');
  const chats = await import('../../../../src/main/features/chats');
  const indexFile = paths.spaceChatIndexFile(UID, 'sp-a');
  const file = paths.spaceChatJsonlFile(UID, 'sp-a', 'cid-dupe');
  const original = fs.readFileSync(indexFile);
  const rows = JSON.parse(original.toString());
  fs.writeFileSync(indexFile, JSON.stringify([...rows, { ...rows[0] }]));
  const before = fs.readFileSync(file);
  expect(await chats.getSpaceMessagesPage(UID, 'sp-a', 'cid-dupe')).toEqual({ history: [], nextCursor: null });
  expect(fs.readFileSync(file)).toEqual(before);
  fs.writeFileSync(indexFile, JSON.stringify([{ ...rows[0], deleted_at: '2026-09-20T00:00:00.000Z' }]));
  expect(await chats.getSpaceMessagesPage(UID, 'sp-a', 'cid-dupe')).toEqual({ history: [], nextCursor: null });
  expect(fs.readFileSync(file)).toEqual(before);
  fs.writeFileSync(indexFile, original);
});

it('migrates project metadata with a verified space association and reads it through the original layout', async () => {
  seedSpaceConversation('sp-a', 'SpaceA', 'cid-project', 'Space A', 'body-a');
  const projectFile = write('cloud/projects/proj-a/project.json', JSON.stringify({
    project_id: 'proj-a', name: 'Project A', space_id: 'sp-a',
  }));
  const sourceBytes = fs.readFileSync(projectFile);
  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.objectKind === 'project_meta')).toMatchObject({ status: 'pending' });
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  expect(fs.readFileSync(projectFile)).toEqual(sourceBytes);

  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  const layout = await import('../../../../src/main/util/project-layout');
  expect(layout.listProjectIds(UID)).toContain('proj-a');
  const paths = await import('../../../../src/main/paths');
  const read = JSON.parse(fs.readFileSync(paths.projectMetaFile(UID, 'proj-a'), 'utf8'));
  expect(read).toMatchObject({ project_id: 'proj-a', space_id: 'sp-a' });
  const spaces = await import('../../../../src/main/features/spaces');
  expect(await spaces.getSpace(UID, 'sp-a')).toMatchObject({ space_id: 'sp-a', name: 'Space A' });
});

it('keeps a project with an unverified space association pending and never writes it', async () => {
  const projectFile = write('cloud/projects/proj-b/project.json', JSON.stringify({
    project_id: 'proj-b', name: 'Project B', space_id: 'sp-missing',
  }));
  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.objectKind === 'project_meta')).toMatchObject({
    status: 'failed', reason: 'project-space-association-unverified',
  });
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/projects/proj-b/project.json'))).toBe(false);
  expect(fs.readFileSync(projectFile, 'utf8')).toContain('sp-missing');
});

it('migrates the real personal-bot shelf and visibility pair, preserving order and hidden state', async () => {
  process.env.COGSEED_WORKSPACE_ROOT = sourceRoot;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const shelf = await import('../../../../src/main/features/personal_bot_shelf');
  await shelf.addPersonalBotShelfId(UID, 'shelf-a');
  await shelf.addPersonalBotShelfId(UID, 'shelf-b');
  await shelf.setPersonalBotShelfVisibility(UID, 'shelf-b', true);
  const shelfFile = path.join(sourceRoot, UID, 'cloud/personal_bot/assistant-shelf.json');
  const visibilityFile = path.join(sourceRoot, UID, 'cloud/personal_bot/assistant-shelf-visibility.json');
  const beforeShelf = fs.readFileSync(shelfFile);
  const beforeVisibility = fs.readFileSync(visibilityFile);

  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.filter(entry => entry.objectKind.startsWith('personal_bot_shelf'))).toHaveLength(2);
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  expect(fs.readFileSync(shelfFile)).toEqual(beforeShelf);
  expect(fs.readFileSync(visibilityFile)).toEqual(beforeVisibility);
  const firstTargetShelf = fs.readFileSync(path.join(targetRoot, UID, 'cloud/personal_bot/assistant-shelf.json'));
  expect(fs.readFileSync(path.join(targetRoot, UID, 'cloud/personal_bot/assistant-shelf-visibility.json')))
    .toEqual(beforeVisibility);
  // Repeating the same source must not rewrite or reorder the target.
  await importAccountMigrationFiles(options());
  expect(fs.readFileSync(path.join(targetRoot, UID, 'cloud/personal_bot/assistant-shelf.json'))).toEqual(firstTargetShelf);

  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  const targetShelf = await import('../../../../src/main/features/personal_bot_shelf');
  await expect(targetShelf.readPersonalBotShelfIds(UID)).resolves.toEqual(['shelf-a', 'shelf-b']);
  await expect(targetShelf.readHiddenPersonalBotShelfIds(UID)).resolves.toEqual(['shelf-b']);
});

it('refuses to publish a shelf when its visibility file is corrupt or references are invalid', async () => {
  process.env.COGSEED_WORKSPACE_ROOT = sourceRoot;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const shelf = await import('../../../../src/main/features/personal_bot_shelf');
  await shelf.addPersonalBotShelfId(UID, 'shelf-a');
  const visibilityFile = path.join(sourceRoot, UID, 'cloud/personal_bot/assistant-shelf-visibility.json');
  fs.writeFileSync(visibilityFile, JSON.stringify({ version: 1, hiddenAgentIds: ['bad/id'] }));
  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.objectKind === 'personal_bot_shelf')).toMatchObject({
    status: 'failed', reason: 'visibility-invalid',
  });
  expect(preview.entries.find(entry => entry.objectKind === 'personal_bot_shelf_visibility')).toMatchObject({
    status: 'failed', reason: 'visibility-invalid',
  });
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/personal_bot/assistant-shelf.json'))).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/personal_bot/assistant-shelf-visibility.json'))).toBe(false);
});

it('keeps a shelf parent retryable when the target visibility file conflicts', async () => {
  process.env.COGSEED_WORKSPACE_ROOT = sourceRoot;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const shelf = await import('../../../../src/main/features/personal_bot_shelf');
  await shelf.addPersonalBotShelfId(UID, 'shelf-a');
  await shelf.setPersonalBotShelfVisibility(UID, 'shelf-a', true);
  await previewAccountMigrationFiles(options());
  const targetVisibility = path.join(targetRoot, UID, 'cloud/personal_bot/assistant-shelf-visibility.json');
  fs.mkdirSync(path.dirname(targetVisibility), { recursive: true });
  fs.writeFileSync(targetVisibility, '{"version":1,"hiddenAgentIds":[]}\n');
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  expect(imported.entries.find(entry => entry.objectKind === 'personal_bot_shelf_visibility')).toMatchObject({
    status: 'conflict', reason: 'target-conflict', retryable: true,
  });
  expect(imported.entries.find(entry => entry.objectKind === 'personal_bot_shelf')).toMatchObject({
    status: 'failed', reason: 'parent-not-migrated', retryable: true,
  });
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/personal_bot/assistant-shelf.json'))).toBe(false);
  fs.rmSync(targetVisibility);
  await retryAccountMigrationFiles(options());
  const completed = await importAccountMigrationFiles(options());
  expect(completed.complete).toBe(true);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/personal_bot/assistant-shelf.json'))).toBe(true);
});

it('keeps a missing visibility file absent and preserves the empty-hidden reader semantic', async () => {
  process.env.COGSEED_WORKSPACE_ROOT = sourceRoot;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const shelf = await import('../../../../src/main/features/personal_bot_shelf');
  await shelf.addPersonalBotShelfId(UID, 'shelf-a');
  expect(fs.existsSync(path.join(sourceRoot, UID, 'cloud/personal_bot/assistant-shelf-visibility.json'))).toBe(false);
  await previewAccountMigrationFiles(options());
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  const targetShelf = path.join(targetRoot, UID, 'cloud/personal_bot/assistant-shelf.json');
  expect(fs.existsSync(targetShelf)).toBe(true);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/personal_bot/assistant-shelf-visibility.json'))).toBe(false);
  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  const reader = await import('../../../../src/main/features/personal_bot_shelf');
  await expect(reader.readPersonalBotShelfIds(UID)).resolves.toEqual(['shelf-a']);
  await expect(reader.readHiddenPersonalBotShelfIds(UID)).resolves.toEqual([]);
});

it('reconciles migrated user agents, hidden tombstones and a legal legacy shelf id without rebuilding it', async () => {
  process.env.COGSEED_WORKSPACE_ROOT = sourceRoot;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const agents = await import('../../../../src/main/features/agents');
  const visible = await agents.createPersonalAssistantForUser(UID, { name: 'ShelfVisible', instructions: 'visible shelf fixture' });
  const hidden = await agents.createPersonalAssistantForUser(UID, { name: 'ShelfHidden', instructions: 'hidden shelf fixture' });
  expect(visible?.agent_id).toBeTruthy();
  expect(hidden?.agent_id).toBeTruthy();
  const shelf = await import('../../../../src/main/features/personal_bot_shelf');
  await shelf.addPersonalBotShelfId(UID, visible!.agent_id);
  await shelf.addPersonalBotShelfId(UID, hidden!.agent_id);
  // A syntactically legal historical id that has no Agent definition in this
  // account. It must remain a hidden tombstone, not become an Agent identity.
  await shelf.addPersonalBotShelfId(UID, 'legacy-shelf-id');
  await shelf.setPersonalBotShelfVisibility(UID, hidden!.agent_id, true);
  await shelf.setPersonalBotShelfVisibility(UID, 'legacy-shelf-id', true);

  const preview = await previewAccountMigrationFiles(options());
  expect(preview.shelfReferences).toEqual(expect.arrayContaining([
    expect.objectContaining({ agentId: visible!.agent_id, status: 'verified-user', hidden: false }),
    expect.objectContaining({ agentId: hidden!.agent_id, status: 'verified-user', hidden: true }),
    expect.objectContaining({ agentId: 'legacy-shelf-id', status: 'unverified-missing', hidden: true }),
  ]));
  expect(preview.warnings).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'unverified-shelf-reference', detail: 'legacy-shelf-id:unverified-missing:hidden' }),
  ]));
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/agents/legacy-shelf-id/agent.json'))).toBe(false);

  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  const targetUsers = await import('../../../../src/main/features/users');
  targetUsers.activateUser(UID);
  const personalBot = await import('../../../../src/main/features/personal_bot');
  const targetShelf = await import('../../../../src/main/features/personal_bot_shelf');
  const bots = await personalBot.listPersonalBotBots(UID);
  expect(bots.map((bot) => bot.agent_id)).toContain(visible!.agent_id);
  expect(bots.map((bot) => bot.agent_id)).not.toContain(hidden!.agent_id);
  expect(bots.map((bot) => bot.agent_id)).not.toContain('legacy-shelf-id');
  await expect(targetShelf.readHiddenPersonalBotShelfIds(UID)).resolves.toEqual(
    expect.arrayContaining([hidden!.agent_id, 'legacy-shelf-id']),
  );
});

async function seedRuntimeOutboxFixture() {
  process.env.COGSEED_WORKSPACE_ROOT = sourceRoot;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const chats = await import('../../../../src/main/features/chats');
  const conversation = await chats.createConversation(UID, { conversationId: 'cid-outbox-a', title: 'Outbox A' });
  const generation = await chats.ensureCogSeedConversationDeliveryGeneration(UID, conversation.conversation_id);
  expect(generation).toBeTruthy();
  const taskStore = await import('../../../../src/main/features/cogseed_backend/task-store');
  const created = await taskStore.createCogSeedTask(UID, {
    requestId: 'req-outbox-a', task: 'Outbox task', executionKind: 'cogseed-native',
    conversationId: conversation.conversation_id, agentId: 'fixture-agent',
  });
  const lifecycle = await import('../../../../src/main/features/cogseed_backend/lifecycle');
  await lifecycle.transitionCogSeedTask(UID, created.task.taskId, 'queued');
  await lifecycle.transitionCogSeedTask(UID, created.task.taskId, 'running');
  const store = await import('../../../../src/main/features/cogseed_backend/result-delivery-store');
  const executionId = created.task.executionId;
  expect(executionId).toBeTruthy();
  const saved = await store.cogseedResultDeliveryStore.save(UID, {
    taskId: created.task.taskId,
    executionId: executionId!,
    conversationId: conversation.conversation_id,
    agentId: 'fixture-agent',
    sessionId: created.task.sessionId,
    destinationGeneration: generation!,
    event: { eventId: 'cogseed-event-outbox-a', type: 'task.completed', payload: { outcome: 'saved fact' } },
  });
  await lifecycle.markCogSeedTaskRecoverable(UID, created.task.taskId, 'worker_restart');
  const paths = await import('../../../../src/main/features/cogseed_backend/paths');
  return { cid: conversation.conversation_id, task: created.task, saved, generation, executionId: executionId!, outboxFile: paths.cogseedPendingResultDeliveryFile(UID, executionId!) };
}

async function seedTargetConversation(cid: string, generation: string) {
  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const chats = await import('../../../../src/main/features/chats');
  await chats.createConversation(UID, { conversationId: cid, title: 'Target outbox conversation' });
  const indexFile = path.join(targetRoot, UID, 'cloud/chats/_index.json');
  const rows = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  const row = rows.find((entry: { conversation_id: string }) => entry.conversation_id === cid);
  row._cogseed_result_generation = generation;
  fs.writeFileSync(indexFile, JSON.stringify(rows));
}

it('migrates a real V2 result-delivery outbox with its task/session parents and preserves generation bytes', async () => {
  const fixture = await seedRuntimeOutboxFixture();
  await seedTargetConversation(fixture.cid, fixture.generation);
  const sourceBytes = fs.readFileSync(fixture.outboxFile);
  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.objectKind === 'pending_result_delivery')).toMatchObject({
    status: 'pending', sourceIdHint: fixture.executionId,
  });
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  expect(fs.readFileSync(fixture.outboxFile)).toEqual(sourceBytes);
  const targetOutbox = path.join(targetRoot, UID, `local/cogseed/pending-result-deliveries/${fixture.executionId}.json`);
  expect(fs.readFileSync(targetOutbox)).toEqual(sourceBytes);
  await importAccountMigrationFiles(options());
  expect(fs.readFileSync(targetOutbox)).toEqual(sourceBytes);

  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  const store = await import('../../../../src/main/features/cogseed_backend/result-delivery-store');
  const read = await store.cogseedResultDeliveryStore.read(UID, fixture.executionId);
  expect(read).toMatchObject({
    schemaVersion: 2, taskId: fixture.task.taskId, conversationId: fixture.cid,
    agentId: 'fixture-agent', destinationGeneration: fixture.generation,
  });
  expect(read?.event).toEqual(fixture.saved.event);
  const targetChats = await import('../../../../src/main/features/chats');
  expect(await targetChats.readCogSeedConversationDeliveryBinding(UID, fixture.cid))
    .toEqual({ state: 'active', generation: fixture.generation });
  const targetTasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  expect(await targetTasks.readCogSeedTask(UID, fixture.task.taskId)).toMatchObject({
    ownerId: UID, status: 'recoverable', executionId: fixture.executionId, sessionId: fixture.task.sessionId,
  });
  expect(await targetTasks.readCogSeedSession(UID, fixture.task.sessionId)).toMatchObject({
    ownerId: UID, lifecycleState: 'active', conversationId: fixture.cid, agentId: 'fixture-agent',
  });
});

it('reports wrong outbox ownership and parent conflicts without publishing the outbox', async () => {
  const fixture = await seedRuntimeOutboxFixture();
  await seedTargetConversation(fixture.cid, fixture.generation);
  const raw = JSON.parse(fs.readFileSync(fixture.outboxFile, 'utf8'));
  raw.agentId = 'other-agent';
  const edited = `${JSON.stringify(raw)}\n`;
  fs.writeFileSync(fixture.outboxFile, edited);
  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.objectKind === 'pending_result_delivery')).toMatchObject({
    status: 'failed', reason: 'agent-mismatch',
  });
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  expect(fs.readFileSync(fixture.outboxFile, 'utf8')).toBe(edited);
  expect(fs.existsSync(path.join(targetRoot, UID, `local/cogseed/pending-result-deliveries/${fixture.executionId}.json`))).toBe(false);
});

it('keeps a V1 outbox as V1 without synthesizing a destination generation', async () => {
  const fixture = await seedRuntimeOutboxFixture();
  await seedTargetConversation(fixture.cid, fixture.generation);
  const raw = JSON.parse(fs.readFileSync(fixture.outboxFile, 'utf8'));
  raw.schemaVersion = 1;
  delete raw.destinationGeneration;
  const v1 = `${JSON.stringify(raw)}\n`;
  fs.writeFileSync(fixture.outboxFile, v1);
  await previewAccountMigrationFiles(options());
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  const targetOutbox = path.join(targetRoot, UID, `local/cogseed/pending-result-deliveries/${fixture.executionId}.json`);
  expect(fs.readFileSync(targetOutbox, 'utf8')).toBe(v1);
  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  const store = await import('../../../../src/main/features/cogseed_backend/result-delivery-store');
  const read = await store.cogseedResultDeliveryStore.read(UID, fixture.executionId);
  expect(read?.schemaVersion).toBe(1);
  expect(read && 'destinationGeneration' in read).toBe(false);
});

it('keeps an outbox pending parent when the target task conflicts', async () => {
  const fixture = await seedRuntimeOutboxFixture();
  await seedTargetConversation(fixture.cid, fixture.generation);
  await previewAccountMigrationFiles(options());
  const targetTask = path.join(targetRoot, UID, 'cloud/cogseed/tasks', `${fixture.task.taskId}.json`);
  fs.mkdirSync(path.dirname(targetTask), { recursive: true });
  fs.writeFileSync(targetTask, 'different task bytes');
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  expect(imported.entries.find(entry => entry.objectKind === 'runtime_task')).toMatchObject({
    status: 'conflict', reason: 'target-conflict', retryable: true,
  });
  expect(imported.entries.find(entry => entry.objectKind === 'pending_result_delivery')).toMatchObject({
    status: 'failed', reason: 'parent-not-migrated', retryable: true,
  });
  expect(fs.existsSync(path.join(targetRoot, UID, `local/cogseed/pending-result-deliveries/${fixture.executionId}.json`))).toBe(false);
});

it('rejects group-chat and missing exact execution bindings like the reconciler', async () => {
  const fixture = await seedRuntimeOutboxFixture();
  await seedTargetConversation(fixture.cid, fixture.generation);
  const taskFile = path.join(sourceRoot, UID, 'cloud/cogseed/tasks', `${fixture.task.taskId}.json`);
  const task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
  task.executionKind = 'group-chat';
  fs.writeFileSync(taskFile, JSON.stringify(task));
  let preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.objectKind === 'pending_result_delivery')).toMatchObject({
    status: 'failed', reason: 'group-chat-unsupported',
  });

  task.executionKind = 'cogseed-native';
  delete task.executionId;
  fs.writeFileSync(taskFile, JSON.stringify(task));
  preview = await previewAccountMigrationFiles(options({ reset: true }));
  expect(preview.entries.find(entry => entry.objectKind === 'pending_result_delivery')).toMatchObject({
    status: 'failed', reason: 'execution-mismatch',
  });
});

it('requires an active V2 session with exact cid and agent binding', async () => {
  const fixture = await seedRuntimeOutboxFixture();
  await seedTargetConversation(fixture.cid, fixture.generation);
  const sessionFile = path.join(sourceRoot, UID, 'cloud/cogseed/sessions', `${fixture.task.sessionId}.json`);
  const session = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
  session.lifecycleState = 'left';
  fs.writeFileSync(sessionFile, JSON.stringify(session));
  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.objectKind === 'pending_result_delivery')).toMatchObject({
    status: 'failed', reason: 'session-inactive',
  });
});

it('rechecks the latest target conversation and generation before outbox write, then retries safely', async () => {
  const fixture = await seedRuntimeOutboxFixture();
  await seedTargetConversation(fixture.cid, fixture.generation);
  const sourceBytes = fs.readFileSync(fixture.outboxFile);
  await previewAccountMigrationFiles(options());
  const targetIndex = path.join(targetRoot, UID, 'cloud/chats/_index.json');
  const rows = JSON.parse(fs.readFileSync(targetIndex, 'utf8'));
  const targetRow = rows.find((entry: { conversation_id: string }) => entry.conversation_id === fixture.cid);
  targetRow._cogseed_result_generation = 'cogseed-generation-changed';
  fs.writeFileSync(targetIndex, JSON.stringify(rows));

  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  expect(imported.entries.find(entry => entry.objectKind === 'pending_result_delivery')).toMatchObject({
    status: 'failed', reason: 'target-generation-changed', retryable: true,
  });
  const targetOutbox = path.join(targetRoot, UID, `local/cogseed/pending-result-deliveries/${fixture.executionId}.json`);
  expect(fs.existsSync(targetOutbox)).toBe(false);
  expect(fs.readFileSync(fixture.outboxFile)).toEqual(sourceBytes);

  targetRow._cogseed_result_generation = fixture.generation;
  fs.writeFileSync(targetIndex, JSON.stringify(rows));
  await retryAccountMigrationFiles(options());
  const retried = await importAccountMigrationFiles(options());
  expect(retried.complete).toBe(true);
  expect(fs.readFileSync(targetOutbox)).toEqual(sourceBytes);
});

it('keeps the existing destination receipt on an outbox file conflict', async () => {
  const fixture = await seedRuntimeOutboxFixture();
  await seedTargetConversation(fixture.cid, fixture.generation);
  const targetDir = path.join(targetRoot, UID, 'local/cogseed/pending-result-deliveries');
  fs.mkdirSync(targetDir, { recursive: true });
  const targetFile = path.join(targetDir, path.basename(fixture.outboxFile));
  const existing = Buffer.from('earlier destination receipt');
  fs.writeFileSync(targetFile, existing);
  await previewAccountMigrationFiles(options());
  const imported = await importAccountMigrationFiles(options());
  expect(imported.entries.find(entry => entry.objectKind === 'pending_result_delivery')).toMatchObject({
    status: 'conflict', reason: 'target-conflict',
  });
  expect(fs.readFileSync(targetFile)).toEqual(existing);
  expect(fs.readdirSync(targetDir)).toEqual([path.basename(targetFile)]);
});

it('does not accept a symlinked target account directory as conversation proof', async () => {
  const fixture = await seedRuntimeOutboxFixture();
  await seedTargetConversation(fixture.cid, fixture.generation);
  const targetAccount = path.join(targetRoot, UID);
  const realAccount = path.join(targetRoot, 'real-account');
  fs.renameSync(targetAccount, realAccount);
  fs.symlinkSync(realAccount, targetAccount, 'dir');
  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.objectKind === 'pending_result_delivery')).toMatchObject({
    status: 'failed', reason: 'target-conversation-unverified',
  });
});

async function originalAttachmentServiceAtTarget() {
  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
  return import('../../../../src/main/features/chat_attachments');
}

it('migrates a global conversation attachment and reads it back with the original attachment service', async () => {
  const cid = 'cid-attachment-read';
  seedConversation(cid);
  const sourceFile = write(`cloud/chat_attachments/${cid}/migration-note.txt`, 'Fixture attachment');
  const sourceBytes = fs.readFileSync(sourceFile);

  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.objectKind === 'attachment')).toMatchObject({
    sourceRelPath: `cloud/chat_attachments/${cid}/migration-note.txt`,
    targetRelPath: `cloud/chat_attachments/${cid}/migration-note.txt`,
    sourceIdHint: `${cid}/migration-note.txt`,
    scopeKey: cid,
    status: 'pending',
  });
  expect(preview.pendingDomains).not.toContain('attachments');

  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  expect(fs.readFileSync(sourceFile)).toEqual(sourceBytes);
  const targetFile = path.join(targetRoot, UID, `cloud/chat_attachments/${cid}/migration-note.txt`);
  expect(fs.readFileSync(targetFile)).toEqual(sourceBytes);
  // Atomic publication leaves no temp sibling behind.
  expect(fs.readdirSync(path.dirname(targetFile))).toEqual(['migration-note.txt']);

  const attachments = await originalAttachmentServiceAtTarget();
  expect(attachments.listAttachments(UID, cid)).toMatchObject([
    { name: 'migration-note.txt', kind: 'text', bytes: sourceBytes.length },
  ]);
  const resolved = attachments.resolveAttachmentAbsPath(UID, cid, 'migration-note.txt');
  expect(resolved).toMatchObject({ ok: true, kind: 'text' });
  if (resolved.ok) expect(fs.readFileSync(resolved.absPath)).toEqual(sourceBytes);

  const repeated = await importAccountMigrationFiles(options());
  expect(repeated.complete).toBe(true);
  expect(fs.readFileSync(targetFile)).toEqual(sourceBytes);
});

it('hashes and streams an attachment above the generic inventory hash cap', async () => {
  const cid = 'cid-attachment-large';
  seedConversation(cid);
  const body = Buffer.alloc(8 * 1024 * 1024 + 1, 0x61);
  const sourceFile = path.join(sourceRoot, UID, `cloud/chat_attachments/${cid}/large.txt`);
  fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
  fs.writeFileSync(sourceFile, body);

  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.objectKind === 'attachment')).toMatchObject({
    status: 'pending', sourceIdHint: `${cid}/large.txt`,
  });
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  const targetFile = path.join(targetRoot, UID, `cloud/chat_attachments/${cid}/large.txt`);
  expect(fs.statSync(targetFile).size).toBe(body.length);
  expect(fs.readFileSync(targetFile).equals(body)).toBe(true);
});

it('reports orphan, space/project-bound and illegal attachment layouts as pending per file', async () => {
  const cid = 'cid-attachment-owned';
  write(`cloud/chats/${cid}.jsonl`, '{"id":"m"}\n');
  write('cloud/chats/cid-space-attachment.jsonl', '{"id":"m"}\n');
  write('cloud/chats/cid-project-attachment.jsonl', '{"id":"m"}\n');
  write('cloud/chats/cid-space-shadow.jsonl', '{"id":"m"}\n');
  write('cloud/chats/cid-project-shadow.jsonl', '{"id":"m"}\n');
  // A stale global row that says "no space" is not uniqueness proof: the cid
  // is also listed by an unverified space index.
  write('cloud/spaces/UnverifiedSpace/chats/_index.json', JSON.stringify([
    { conversation_id: 'cid-space-shadow', space_id: 'sp-shadow' },
  ]));
  write('cloud/projects/proj-shadow/project.json', JSON.stringify({ project_id: 'proj-shadow', name: 'Shadow' }));
  write('cloud/projects/proj-shadow/chats/_index.json', JSON.stringify([
    { conversation_id: 'cid-project-shadow' },
  ]));
  write('cloud/chats/_index.json', JSON.stringify([
    { conversation_id: cid, space_id: null, project_id: null },
    { conversation_id: 'cid-space-attachment', space_id: 'sp-a', project_id: null },
    { conversation_id: 'cid-project-attachment', space_id: null, project_id: 'proj-a' },
    { conversation_id: 'cid-space-shadow', space_id: null, project_id: null },
    { conversation_id: 'cid-project-shadow', space_id: null, project_id: null },
    // The file for this row is deliberately missing.
    { conversation_id: 'cid-missing-attachment', space_id: null, project_id: null },
  ]));
  write(`cloud/chat_attachments/${cid}/good.txt`, 'good attachment');
  write('cloud/chat_attachments/cid-space-attachment/space.txt', 'space attachment');
  write('cloud/chat_attachments/cid-project-attachment/project.txt', 'project attachment');
  write('cloud/chat_attachments/cid-missing-attachment/missing.txt', 'missing parent');
  write('cloud/chat_attachments/cid-orphan-attachment/orphan.txt', 'orphan attachment');
  write('cloud/chat_attachments/cid-space-shadow/shadow.txt', 'space shadow');
  write('cloud/chat_attachments/cid-project-shadow/shadow.txt', 'project shadow');
  write(`cloud/chat_attachments/${cid}/.hidden.txt`, 'hidden');
  write(`cloud/chat_attachments/${cid}/not-allowed.exe`, 'exe');
  write(`cloud/chat_attachments/${cid}/folders/index.json`, '[]');

  const preview = await previewAccountMigrationFiles(options());
  const entry = (relPath: string) => preview.entries.find(row => row.sourceRelPath === relPath);
  expect(entry(`cloud/chat_attachments/${cid}/good.txt`)).toMatchObject({ status: 'pending' });
  expect(entry(`cloud/chat_attachments/${cid}/good.txt`)?.reason).toBeUndefined();
  expect(entry('cloud/chat_attachments/cid-space-attachment/space.txt')).toMatchObject({
    status: 'pending', reason: 'attachment-space-unverified', retryable: false,
  });
  expect(entry('cloud/chat_attachments/cid-project-attachment/project.txt')).toMatchObject({
    status: 'pending', reason: 'attachment-project-unverified', retryable: false,
  });
  expect(entry('cloud/chat_attachments/cid-missing-attachment/missing.txt')).toMatchObject({
    status: 'pending', reason: 'attachment-parent-conversation-unverified',
  });
  expect(entry('cloud/chat_attachments/cid-orphan-attachment/orphan.txt')).toMatchObject({
    status: 'pending', reason: 'attachment-parent-conversation-unverified',
  });
  expect(entry('cloud/chat_attachments/cid-space-shadow/shadow.txt')).toMatchObject({
    status: 'pending', reason: 'attachment-space-unverified',
  });
  expect(entry('cloud/chat_attachments/cid-project-shadow/shadow.txt')).toMatchObject({
    status: 'pending', reason: 'attachment-project-unverified',
  });
  expect(entry(`cloud/chat_attachments/${cid}/.hidden.txt`)).toMatchObject({
    status: 'pending', reason: 'attachment-name-unverified',
  });
  expect(entry(`cloud/chat_attachments/${cid}/not-allowed.exe`)).toMatchObject({
    status: 'pending', reason: 'attachment-name-unverified',
  });
  expect(entry(`cloud/chat_attachments/${cid}/folders/index.json`)).toMatchObject({
    status: 'pending', reason: 'attachment-path-unverified',
  });
  expect(preview.warnings.filter(warning => warning.code === 'unconfirmed-attachment')).not.toHaveLength(0);
  expect(preview.warnings.filter(warning => warning.code === 'unsupported-attachment')).not.toHaveLength(0);
  expect(preview.pendingDomains).not.toContain('attachments');

  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  const targetAttachmentRoot = path.join(targetRoot, UID, 'cloud/chat_attachments');
  expect(fs.readFileSync(path.join(targetAttachmentRoot, cid, 'good.txt'), 'utf8')).toBe('good attachment');
  for (const deferred of [
    'cid-space-attachment/space.txt', 'cid-project-attachment/project.txt',
    'cid-missing-attachment/missing.txt', 'cid-orphan-attachment/orphan.txt',
    'cid-space-shadow/shadow.txt', 'cid-project-shadow/shadow.txt',
    `${cid}/.hidden.txt`, `${cid}/not-allowed.exe`, `${cid}/folders/index.json`,
  ]) {
    expect(fs.existsSync(path.join(targetAttachmentRoot, deferred))).toBe(false);
  }
  expect(fs.readFileSync(path.join(sourceRoot, UID, `cloud/chat_attachments/${cid}/.hidden.txt`), 'utf8')).toBe('hidden');

  const attachments = await originalAttachmentServiceAtTarget();
  expect(attachments.listAttachments(UID, cid).map(info => info.name)).toEqual(['good.txt']);
});

it('preserves conflicting target bytes and retries after the target obstacle is removed', async () => {
  const conflictCid = 'cid-attachment-conflict';
  const aliasCid = 'cid-attachment-alias';
  seedConversation(conflictCid);
  seedConversation(aliasCid);
  const conflictSource = write(`cloud/chat_attachments/${conflictCid}/conflict.txt`, 'source conflict bytes');
  const aliasSource = write(`cloud/chat_attachments/${aliasCid}/alias.txt`, 'source alias bytes');
  await previewAccountMigrationFiles(options());

  const conflictTarget = path.join(targetRoot, UID, `cloud/chat_attachments/${conflictCid}/conflict.txt`);
  const aliasTarget = path.join(targetRoot, UID, `cloud/chat_attachments/${aliasCid}/alias.txt`);
  fs.mkdirSync(path.dirname(conflictTarget), { recursive: true });
  fs.writeFileSync(conflictTarget, 'different target bytes');
  fs.mkdirSync(path.dirname(aliasTarget), { recursive: true });
  fs.symlinkSync(aliasSource, aliasTarget, 'file');

  const conflicted = await importAccountMigrationFiles(options());
  expect(conflicted.complete).toBe(false);
  expect(conflicted.entries.find(entry => entry.sourceRelPath.endsWith('conflict.txt'))).toMatchObject({
    status: 'conflict', reason: 'target-conflict', retryable: true,
  });
  expect(conflicted.entries.find(entry => entry.sourceRelPath.endsWith('alias.txt'))).toMatchObject({
    status: 'conflict', reason: 'target-alias', retryable: true,
  });
  expect(fs.readFileSync(conflictTarget, 'utf8')).toBe('different target bytes');
  expect(fs.lstatSync(aliasTarget).isSymbolicLink()).toBe(true);

  fs.rmSync(conflictTarget);
  fs.rmSync(aliasTarget);
  await retryAccountMigrationFiles(options());
  const completed = await importAccountMigrationFiles(options());
  expect(completed.complete).toBe(true);
  expect(fs.readFileSync(conflictTarget, 'utf8')).toBe('source conflict bytes');
  expect(fs.readFileSync(aliasTarget, 'utf8')).toBe('source alias bytes');
  expect(fs.readFileSync(conflictSource, 'utf8')).toBe('source conflict bytes');
  expect(fs.readFileSync(aliasSource, 'utf8')).toBe('source alias bytes');
});

it('keeps an attachment unpublished while its parent conversation conflicts, then retries', async () => {
  const cid = 'cid-attachment-parent-conflict';
  seedConversation(cid);
  write(`cloud/chat_attachments/${cid}/parent.txt`, 'parent-gated attachment');
  await previewAccountMigrationFiles(options());
  const targetConversation = path.join(targetRoot, UID, 'cloud/chats', `${cid}.jsonl`);
  fs.mkdirSync(path.dirname(targetConversation), { recursive: true });
  fs.writeFileSync(targetConversation, 'different conversation bytes');

  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  expect(imported.entries.find(entry => entry.objectKind === 'conversation_file')).toMatchObject({
    status: 'conflict', reason: 'target-conflict', retryable: true,
  });
  expect(imported.entries.find(entry => entry.objectKind === 'attachment')).toMatchObject({
    status: 'failed', reason: 'parent-not-migrated', retryable: true,
  });
  expect(fs.existsSync(path.join(targetRoot, UID, `cloud/chat_attachments/${cid}/parent.txt`))).toBe(false);

  fs.rmSync(targetConversation);
  await retryAccountMigrationFiles(options());
  const completed = await importAccountMigrationFiles(options());
  expect(completed.complete).toBe(true);
  expect(fs.readFileSync(path.join(targetRoot, UID, `cloud/chat_attachments/${cid}/parent.txt`), 'utf8'))
    .toBe('parent-gated attachment');
});

it('rejects a changed attachment source and an arbitrary journal target path', async () => {
  const cid = 'cid-attachment-digest';
  seedConversation(cid);
  const sourceFile = write(`cloud/chat_attachments/${cid}/digest.txt`, 'original attachment bytes');
  await previewAccountMigrationFiles(options());
  fs.writeFileSync(sourceFile, 'changed after preview');
  await expect(importAccountMigrationFiles(options())).rejects.toMatchObject({ code: 'E_MIGRATION_SOURCE_CHANGED' });
  const targetDir = path.join(targetRoot, UID, `cloud/chat_attachments/${cid}`);
  expect(fs.existsSync(path.join(targetDir, 'digest.txt'))).toBe(false);
  expect(fs.readdirSync(targetDir).filter(name => name.endsWith('.tmp'))).toEqual([]);

  const journalFile = path.join(targetRoot, '.cogseed-migration', `${scope.migrationId}.json`);
  const tampered = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
  const attachment = tampered.entries.find((entry: { objectKind: string }) => entry.objectKind === 'attachment');
  attachment.targetRelPath = '../escape.txt';
  fs.writeFileSync(journalFile, JSON.stringify(tampered));
  await expect(importAccountMigrationFiles(options())).rejects.toMatchObject({ code: 'E_MIGRATION_JOURNAL_CORRUPT' });
});

function seedProjectConversation(pid: string, cid: string, title: string, body: string, shape: 'array' | 'items' = 'array'): void {
  write(`cloud/projects/${pid}/project.json`, JSON.stringify({ project_id: pid, name: title }));
  const row = { conversation_id: cid, title, project_id: pid };
  write(`cloud/projects/${pid}/chats/_index.json`, JSON.stringify(shape === 'array' ? [row] : { items: [row] }));
  write(`cloud/projects/${pid}/chats/${cid}.jsonl`, `${JSON.stringify({ id: `${cid}-m1`, text: body })}\n`);
}

it('migrates a project conversation and maps project/global attachments to the project owner', async () => {
  const pid = 'proj-attachment';
  const cid = 'cid-project-attachment';
  seedProjectConversation(pid, cid, 'Project attachment', 'project body', 'items');
  const projectNote = write(`cloud/projects/${pid}/chat_attachments/${cid}/project-note.txt`, 'project note');
  const legacyNote = write(`cloud/chat_attachments/${cid}/legacy-note.txt`, 'legacy global note');

  const preview = await previewAccountMigrationFiles(options());
  expect(preview.projectIndexes).toHaveLength(1);
  expect(preview.projectIndexes?.[0]).toMatchObject({ projectId: pid, shape: 'items', status: 'pending' });
  expect(preview.entries.find(entry => entry.objectKind === 'project_conversation_file')).toMatchObject({
    sourceIdHint: cid, scopeKey: pid, status: 'pending',
  });
  const attachments = preview.entries.filter(entry => entry.objectKind === 'attachment');
  expect(attachments).toHaveLength(2);
  expect(attachments.every(entry => entry.attachmentOwner === 'project' && entry.attachmentOwnerId === pid)).toBe(true);
  expect(attachments.find(entry => entry.sourceRelPath.endsWith('project-note.txt'))).toMatchObject({
    targetRelPath: `cloud/projects/${pid}/chat_attachments/${cid}/project-note.txt`,
  });
  expect(attachments.find(entry => entry.sourceRelPath.endsWith('legacy-note.txt'))).toMatchObject({
    targetRelPath: `cloud/projects/${pid}/chat_attachments/${cid}/legacy-note.txt`,
  });

  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  expect(imported.projectIndexes?.[0].status).toBe('written');
  expect(fs.readFileSync(projectNote, 'utf8')).toBe('project note');
  expect(fs.readFileSync(legacyNote, 'utf8')).toBe('legacy global note');
  const targetProjectAttachmentDir = path.join(targetRoot, UID, `cloud/projects/${pid}/chat_attachments/${cid}`);
  expect(fs.readFileSync(path.join(targetProjectAttachmentDir, 'project-note.txt'), 'utf8')).toBe('project note');
  expect(fs.readFileSync(path.join(targetProjectAttachmentDir, 'legacy-note.txt'), 'utf8')).toBe('legacy global note');
  const targetProjectIndex = JSON.parse(fs.readFileSync(path.join(targetRoot, UID, `cloud/projects/${pid}/chats/_index.json`), 'utf8'));
  expect(targetProjectIndex.items).toMatchObject([{ conversation_id: cid }]);

  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
  const chats = await import('../../../../src/main/features/chats');
  expect(await chats.getConversation(UID, cid, pid)).toMatchObject({ conversation_id: cid, project_id: pid });
  const page = await chats.getMessagesPage(UID, cid, 10, null, pid);
  expect(page.history).toMatchObject([{ id: `${cid}-m1`, text: 'project body' }]);
  const layout = await import('../../../../src/main/util/project-layout');
  expect(layout.chatAttachmentDirForConversation(UID, cid, pid)).toBe(targetProjectAttachmentDir);
});

it('maps current global and historical space attachment pools to the global owner and reads them back', async () => {
  const sid = 'sp-attachment';
  const cid = 'cid-space-attachment';
  seedSpaceConversation(sid, 'SpaceAttachment', cid, 'Space attachment', 'space body');
  const current = write(`cloud/chat_attachments/${cid}/current.txt`, 'current global');
  const historic = write(`cloud/spaces/SpaceAttachment/chat_attachments/${cid}/historic.txt`, 'historic space');

  const preview = await previewAccountMigrationFiles(options());
  const attachments = preview.entries.filter(entry => entry.objectKind === 'attachment');
  expect(attachments).toHaveLength(2);
  expect(attachments.every(entry => entry.attachmentOwner === 'space' && entry.attachmentOwnerId === sid)).toBe(true);
  expect(attachments.every(entry => entry.targetRelPath === `cloud/chat_attachments/${cid}/${path.basename(entry.sourceRelPath)}`)).toBe(true);

  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  expect(fs.readFileSync(current, 'utf8')).toBe('current global');
  expect(fs.readFileSync(historic, 'utf8')).toBe('historic space');
  expect(fs.readFileSync(path.join(targetRoot, UID, `cloud/chat_attachments/${cid}/current.txt`), 'utf8')).toBe('current global');
  expect(fs.readFileSync(path.join(targetRoot, UID, `cloud/chat_attachments/${cid}/historic.txt`), 'utf8')).toBe('historic space');
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/spaces/SpaceAttachment/chat_attachments', cid))).toBe(false);

  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
  const chats = await import('../../../../src/main/features/chats');
  expect((await chats.getSpaceMessagesPage(UID, sid, cid)).history).toMatchObject([{ text: 'space body' }]);
  const artifacts = await import('../../../../src/main/features/spaces_artifacts');
  expect((await artifacts.listSpaceArtifacts(UID, sid)).map(entry => entry.name))
    .toEqual(expect.arrayContaining(['current.txt', 'historic.txt']));
});

it('keeps same-cid space attachments pending instead of merging their global pool', async () => {
  const cid = 'cid-shared-attachment';
  seedSpaceConversation('sp-shared-a', 'SpaceSharedA', cid, 'Shared A', 'body a');
  seedSpaceConversation('sp-shared-b', 'SpaceSharedB', cid, 'Shared B', 'body b');
  const a = write(`cloud/spaces/SpaceSharedA/chat_attachments/${cid}/a.txt`, 'space a');
  const b = write(`cloud/spaces/SpaceSharedB/chat_attachments/${cid}/b.txt`, 'space b');
  const shared = write(`cloud/chat_attachments/${cid}/shared.txt`, 'shared global');

  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.sourceRelPath.endsWith('/a.txt'))).toMatchObject({
    status: 'pending', reason: 'same-id-across-spaces', retryable: false,
  });
  expect(preview.entries.find(entry => entry.sourceRelPath.endsWith('/b.txt'))).toMatchObject({
    status: 'pending', reason: 'same-id-across-spaces', retryable: false,
  });
  expect(preview.entries.find(entry => entry.sourceRelPath.endsWith('/shared.txt'))).toMatchObject({
    status: 'pending', reason: 'attachment-owner-ambiguous', retryable: false,
  });
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, `cloud/chat_attachments/${cid}`))).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/spaces/SpaceSharedA/chat_attachments', cid))).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/spaces/SpaceSharedB/chat_attachments', cid))).toBe(false);
  expect(fs.readFileSync(a, 'utf8')).toBe('space a');
  expect(fs.readFileSync(b, 'utf8')).toBe('space b');
  expect(fs.readFileSync(shared, 'utf8')).toBe('shared global');
});

it('keeps a project attachment unpublished when its project conversation conflicts, then retries', async () => {
  const pid = 'proj-attachment-conflict';
  const cid = 'cid-project-attachment-conflict';
  seedProjectConversation(pid, cid, 'Project conflict', 'project conflict body');
  write(`cloud/projects/${pid}/chat_attachments/${cid}/conflict.txt`, 'project attachment bytes');
  await previewAccountMigrationFiles(options());
  const targetConversation = path.join(targetRoot, UID, `cloud/projects/${pid}/chats/${cid}.jsonl`);
  fs.mkdirSync(path.dirname(targetConversation), { recursive: true });
  fs.writeFileSync(targetConversation, 'different project conversation bytes');

  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  expect(imported.entries.find(entry => entry.objectKind === 'project_conversation_file')).toMatchObject({
    status: 'conflict', reason: 'target-conflict',
  });
  expect(imported.entries.find(entry => entry.objectKind === 'attachment')).toMatchObject({
    status: 'failed', reason: 'parent-not-migrated',
  });
  expect(imported.projectIndexes?.[0].status).toBe('failed');
  expect(fs.existsSync(path.join(targetRoot, UID, `cloud/projects/${pid}/chat_attachments/${cid}/conflict.txt`))).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, `cloud/projects/${pid}/chats/_index.json`))).toBe(false);

  fs.rmSync(targetConversation);
  await retryAccountMigrationFiles(options());
  const completed = await importAccountMigrationFiles(options());
  expect(completed.complete).toBe(true);
  expect(fs.readFileSync(path.join(targetRoot, UID, `cloud/projects/${pid}/chat_attachments/${cid}/conflict.txt`), 'utf8'))
    .toBe('project attachment bytes');
});

it('migrates an inert routine config and machine-local run ledger and reads them through the owners', async () => {
  const taskId = 'at_1234abcd';
  const config = {
    id: taskId, enabled: true, content: 'Routine fixture', schedule: { type: 'daily', hour: 9, minute: 0 },
    created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z',
    personal_bot: {
      agentId: 'agent-routine', timezone: 'Asia/Shanghai', missed_run_policy: 'skip',
      control: { generation: 1, configFingerprint: 'a'.repeat(64), enabledBoundaryUtc: '2026-12-01T00:00:00.000Z' },
    },
  };
  const configFile = write(`cloud/auto_tasks/${taskId}/config.json`, JSON.stringify(config));
  const ledgerRow = {
    schemaVersion: 1, routineId: taskId, plannedAtUtc: '2026-12-01T00:00:00.000Z',
    source: 'normal_schedule', status: 'completed', recordedAt: '2026-12-01T00:00:01.000Z',
  };
  const ledgerFile = write('local/personal_bot/routine-runs.jsonl', `${JSON.stringify(ledgerRow)}\n`);

  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.objectKind === 'routine_config')).toMatchObject({
    sourceIdHint: taskId, status: 'pending',
  });
  expect(preview.entries.find(entry => entry.objectKind === 'routine_ledger')).toMatchObject({
    sourceIdHint: 'routine-runs', status: 'pending',
  });
  expect(preview.pendingDomains).not.toContain('routines');
  expect(preview.pendingDomains).not.toContain('routine_ledger');

  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  expect(fs.readFileSync(configFile)).toEqual(fs.readFileSync(path.join(targetRoot, UID, `cloud/auto_tasks/${taskId}/config.json`)));
  expect(fs.readFileSync(ledgerFile)).toEqual(fs.readFileSync(path.join(targetRoot, UID, 'local/personal_bot/routine-runs.jsonl')));

  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
  const autoTasks = await import('../../../../src/main/features/auto_tasks');
  // Migration copies inert bytes; it never starts the scheduler.
  expect(autoTasks.capturePersonalBotRoutineSchedulerFence()()).toBe(false);
  expect(await autoTasks.getTask(UID, taskId)).toMatchObject({ id: taskId, enabled: true, content: 'Routine fixture' });
  expect(autoTasks.readPersonalBotRoutineTaskCurrent(UID, taskId)).toMatchObject({
    task: { id: taskId, personal_bot: { agentId: 'agent-routine' } },
  });
  const runs = await import('../../../../src/main/features/personal_bot_routine_runs');
  const ledger = await runs.readRoutineLedger(UID);
  expect(ledger.issues).toEqual([]);
  expect(ledger.runs).toMatchObject([{ schemaVersion: 1, routineId: taskId, status: 'completed' }]);
});

it('migrates the canonical cognition store, personal ontology and routing rules and reads them back', async () => {
  const now = '2026-12-01T00:00:00.000Z';
  const store = {
    schemaVersion: 1,
    objects: {
      'co-routine-rule': {
        id: 'co-routine-rule', kind: 'rule', home: 'ontology', title: 'Routine rule',
        statement: 'Prefer the canonical owner.', origin: 'user', status: 'active', version: 1,
        createdAt: now, updatedAt: now,
      },
    },
    homes: [], appliedDeltas: {}, appliedOrder: [], updatedAt: now,
  };
  const po = {
    schemaVersion: 2,
    groups: [{
      id: 'pg-migration', title: 'Migration group', kind: 'user', fields: [], values: [], entries: [],
      createdAt: now, updatedAt: now,
    }],
    trash: [],
  };
  const routing = {
    schemaVersion: 1,
    rules: [{ id: 'rr-migration', home: 'ontology', note: 'Put facts in the ontology home', origin: 'user', createdAt: now }],
    corrections: [],
  };
  const storeFile = write('cloud/cognition/cognition-store.json', JSON.stringify(store));
  const poFile = write('cloud/cognition/personal-ontology.json', JSON.stringify(po));
  const routingFile = write('cloud/cognition/routing-rules.json', JSON.stringify(routing));
  const versionFile = write('cloud/cognition/cognition-versions/co-routine-rule.jsonl', `${JSON.stringify({
    at: now, deltaId: 'delta-routine-rule-1', op: 'add', version: 1, origin: 'user',
  })}\n`);

  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.filter(entry => entry.scopeKey === 'cognition').map(entry => entry.objectKind).sort())
    .toEqual(['cognition_store', 'cognition_version_stream', 'personal_ontology', 'routing_rules']);
  expect(preview.pendingDomains).not.toContain('cognition');
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  expect(fs.readFileSync(storeFile)).toEqual(fs.readFileSync(path.join(targetRoot, UID, 'cloud/cognition/cognition-store.json')));
  expect(fs.readFileSync(poFile)).toEqual(fs.readFileSync(path.join(targetRoot, UID, 'cloud/cognition/personal-ontology.json')));
  expect(fs.readFileSync(routingFile)).toEqual(fs.readFileSync(path.join(targetRoot, UID, 'cloud/cognition/routing-rules.json')));
  expect(fs.readFileSync(versionFile)).toEqual(fs.readFileSync(path.join(
    targetRoot, UID, 'cloud/cognition/cognition-versions/co-routine-rule.jsonl')));

  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
  const cognitionStore = await import('../../../../src/main/features/cognition_kernel/store');
  const readStore = cognitionStore.loadCognitionStoreSync(UID);
  expect(readStore.objects['co-routine-rule']).toMatchObject({
    id: 'co-routine-rule', kind: 'rule', statement: 'Prefer the canonical owner.',
  });
  expect(cognitionStore.listCognitionVersions(UID, 'co-routine-rule')).toMatchObject([
    { deltaId: 'delta-routine-rule-1', op: 'add', version: 1 },
  ]);
  const poStore = await import('../../../../src/main/features/po/store');
  expect(poStore.loadPoDocSync(UID).groups).toMatchObject([{ id: 'pg-migration', title: 'Migration group' }]);
  const routingRules = await import('../../../../src/main/features/cognition_kernel/routing_rules');
  expect(routingRules.readRoutingRules(UID).rules).toMatchObject([
    { id: 'rr-migration', home: 'ontology', note: 'Put facts in the ontology home' },
  ]);
});

it('migrates personal library originals and discover references and reads them through the owners', async () => {
  write('cloud/contexts/notes/a.md', '# A\nhello library');
  write('cloud/contexts/notes/deep/b.txt', 'deep text');
  write('cloud/contexts/_INDEX.md', '# generated');
  write('cloud/contexts/.kb/vector.db', 'derived');
  write('cloud/contexts/.personal_ontology_groups/group.md', 'derived');
  const image = path.join(sourceRoot, UID, 'cloud/contexts/media/pixel.png');
  fs.mkdirSync(path.dirname(image), { recursive: true });
  fs.writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const large = path.join(sourceRoot, UID, 'cloud/contexts/large/big.md');
  fs.mkdirSync(path.dirname(large), { recursive: true });
  fs.writeFileSync(large, Buffer.alloc(9 * 1024 * 1024, 0x61));
  const subscriptions = write('cloud/discover/subscriptions.json', JSON.stringify({
    version: 1, items: { 'official/package-a': { importedVersion: '1.2.0', importedAt: '2026-12-01T00:00:00.000Z' } },
  }));
  const feishu = write('cloud/discover/feishu-wiki-imports.json', JSON.stringify({
    version: 1,
    items: [
      { id: 'doc-1', title: 'Doc', path: 'notes/a.md', importedAt: '2026-12-01T00:00:00.000Z' },
      { id: 'doc-2', title: 'Missing', path: 'notes/missing.md', importedAt: '2026-12-01T00:00:00.000Z' },
    ],
  }));

  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.filter(entry => entry.objectKind === 'library_file')).toHaveLength(4);
  expect(preview.entries.filter(entry => entry.objectKind === 'library_reference')).toHaveLength(2);
  expect(preview.pendingDomains).not.toContain('contexts');
  expect(preview.pendingDomains).not.toContain('discover');
  expect(preview.warnings).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'unverified-library-reference', detail: 'notes/missing.md' }),
    expect.objectContaining({ code: 'unsupported-domain', detail: 'derived-library:_INDEX.md' }),
  ]));

  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  expect(fs.readFileSync(subscriptions)).toEqual(fs.readFileSync(path.join(targetRoot, UID, 'cloud/discover/subscriptions.json')));
  expect(fs.readFileSync(feishu)).toEqual(fs.readFileSync(path.join(targetRoot, UID, 'cloud/discover/feishu-wiki-imports.json')));
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/contexts/_INDEX.md'))).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/contexts/.kb'))).toBe(false);

  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
  const contexts = await import('../../../../src/main/features/contexts');
  const tree = await contexts.listContextsTreeForUser(UID);
  const flat: string[] = [];
  const walk = (nodes: Array<{ path: string; type: string; children?: unknown[] }>) => {
    for (const node of nodes) {
      if (node.type === 'file') flat.push(node.path);
      else walk((node.children ?? []) as Array<{ path: string; type: string; children?: unknown[] }>);
    }
  };
  walk(tree as never);
  expect(flat).toEqual(expect.arrayContaining(['notes/a.md', 'notes/deep/b.txt', 'media/pixel.png', 'large/big.md']));
  expect(await contexts.readContextFile('notes/a.md')).toMatchObject({ ok: true, content: '# A\nhello library' });
  const targetLarge = path.join(targetRoot, UID, 'cloud/contexts/large/big.md');
  expect(fs.statSync(targetLarge).size).toBe(9 * 1024 * 1024);
  expect(fs.readFileSync(image)).toEqual(fs.readFileSync(path.join(targetRoot, UID, 'cloud/contexts/media/pixel.png')));
});

it('keeps derived and unsupported personal library files out of the copy', async () => {
  const bad = write('cloud/contexts/archive/bad.zip', 'zip');
  write('cloud/contexts/_INDEX.md', '# generated');
  write('cloud/contexts/.kb/vector.db', 'derived');
  write('cloud/contexts/.personal_ontology_groups/group.md', 'derived');
  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.filter(entry => entry.objectKind === 'library_file')).toMatchObject([
    { sourceRelPath: 'cloud/contexts/archive/bad.zip', status: 'pending', reason: 'unsupported-library-format' },
  ]);
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/contexts/archive/bad.zip'))).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/contexts/_INDEX.md'))).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/contexts/.kb'))).toBe(false);
  expect(fs.readFileSync(bad, 'utf8')).toBe('zip');
});

it('migrates space library originals in place and keeps same-rel paths isolated per space', async () => {
  seedSpaceConversation('sp-kb-a', 'SpaceKbA', 'cid-kb-a', 'Space KB A', 'body a');
  seedSpaceConversation('sp-kb-b', 'SpaceKbB', 'cid-kb-b', 'Space KB B', 'body b');
  write('cloud/spaces/SpaceKbA/contexts/docs/a.md', 'space A file');
  write('cloud/spaces/SpaceKbB/contexts/docs/a.md', 'space B file');
  const video = path.join(sourceRoot, UID, 'cloud/spaces/SpaceKbA/contexts/media/clip.mp4');
  fs.mkdirSync(path.dirname(video), { recursive: true });
  fs.writeFileSync(video, Buffer.from('video bytes'));
  write('cloud/spaces/SpaceKbA/contexts/_INDEX.md', '# derived');
  write('cloud/spaces/SpaceKbA/contexts/.kb/vector.db', 'derived');

  const preview = await previewAccountMigrationFiles(options());
  const entries = preview.entries.filter(entry => entry.objectKind === 'space_library_file');
  expect(entries).toHaveLength(3);
  expect(entries.every(entry => entry.status === 'pending')).toBe(true);
  expect(preview.pendingDomains).not.toContain('spaces');
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(true);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/spaces/SpaceKbA/contexts/_INDEX.md'))).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/spaces/SpaceKbA/contexts/.kb'))).toBe(false);
  expect(fs.readFileSync(path.join(targetRoot, UID, 'cloud/spaces/SpaceKbA/contexts/media/clip.mp4')))
    .toEqual(fs.readFileSync(video));

  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
  const spaces = await import('../../../../src/main/features/spaces');
  expect(await spaces.spaceExists(UID, 'sp-kb-a')).toBe(true);
  const files = await import('../../../../src/main/features/project_files');
  const a = await files.listSpaceFiles(UID, 'sp-kb-a');
  const b = await files.listSpaceFiles(UID, 'sp-kb-b');
  expect(a.map(file => file.relPath)).toEqual(expect.arrayContaining(['docs/a.md', 'media/clip.mp4']));
  expect(b.map(file => file.relPath)).toEqual(['docs/a.md']);
  expect(await files.readSpaceTextFile(UID, 'sp-kb-a', 'docs/a.md')).toMatchObject({ ok: true, content: 'space A file' });
  expect(await files.readSpaceTextFile(UID, 'sp-kb-b', 'docs/a.md')).toMatchObject({ ok: true, content: 'space B file' });
});

it('defers a mirror cognition store and keeps its external personal ontology', async () => {
  const now = '2026-12-01T00:00:00.000Z';
  write('cloud/cognition/cognition-store.json', JSON.stringify({
    schemaVersion: 1,
    objects: {
      'co-mirror': {
        id: 'co-mirror', kind: 'rule', home: 'ontology', title: 'Mirror rule', statement: 'mirror body',
        origin: 'user', status: 'active', version: 1, createdAt: now, updatedAt: now,
      },
    },
    homes: [], appliedDeltas: {}, appliedOrder: [], updatedAt: now,
    compatibility: { mode: 'mirror', revision: 1, records: {}, po: { groups: [], trash: [] }, pendingProjection: false, migratedAt: now },
  }));
  write('cloud/cognition/cognition-versions/co-mirror.jsonl', `${JSON.stringify({
    at: now, deltaId: 'delta-mirror', op: 'add', version: 1, origin: 'user',
  })}\n`);
  write('cloud/cognition/personal-ontology.json', JSON.stringify({
    schemaVersion: 2,
    groups: [{ id: 'pg-mirror', title: 'Mirror group', kind: 'user', fields: [], values: [], entries: [], createdAt: now, updatedAt: now }],
    trash: [],
  }));
  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.objectKind === 'cognition_store')).toMatchObject({
    status: 'pending', reason: 'cognition-mirror-store-unpaired', retryable: false,
  });
  expect(preview.entries.find(entry => entry.objectKind === 'cognition_version_stream')).toMatchObject({
    status: 'pending', reason: 'cognition-store-unverified', retryable: false,
  });
  expect(preview.entries.find(entry => entry.objectKind === 'personal_ontology')).toMatchObject({ status: 'pending' });
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/cognition/cognition-store.json'))).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/cognition/cognition-versions/co-mirror.jsonl'))).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/cognition/personal-ontology.json'))).toBe(true);

  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
  const poStore = await import('../../../../src/main/features/po/store');
  expect(poStore.loadPoDocSync(UID).groups).toMatchObject([{ id: 'pg-mirror', title: 'Mirror group' }]);
});

it('rejects a cognition store whose nested ontology owner is another account', async () => {
  write('cloud/cognition/cognition-store.json', JSON.stringify({
    schemaVersion: 1, objects: {}, homes: [], appliedDeltas: {}, appliedOrder: [],
    ontology: { ownerId: 'other-account' },
  }));
  const preview = await previewAccountMigrationFiles(options());
  expect(preview.entries.find(entry => entry.objectKind === 'cognition_store')).toMatchObject({
    status: 'failed', reason: 'cognition-owner-mismatch',
  });
  const imported = await importAccountMigrationFiles(options());
  expect(imported.complete).toBe(false);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/cognition/cognition-store.json'))).toBe(false);
});
