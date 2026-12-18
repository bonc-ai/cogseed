import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
// @ts-ignore better-sqlite3 has no local type bundle; tests run under Electron ABI.
import Database from 'better-sqlite3';

import { previewLegacySqliteMigration, importLegacySqliteMigration, incrementLegacySqliteMigration, rollbackLegacySqliteMigration } from '../../../../src/main/features/cogseed_backend/account-migration-sqlite';
import type { AccountMigrationScope } from '../../../../src/main/features/cogseed_backend/account-migration-types';

const UID = 'fixture-sqlite-migration';
let root: string;
let sourceRoot: string;
let targetRoot: string;
let scope: AccountMigrationScope;
let previousRoot: string | undefined;
let db: any;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-sqlite-migration-'));
  sourceRoot = path.join(root, 'source');
  targetRoot = path.join(root, 'target');
  fs.mkdirSync(path.join(sourceRoot, UID, 'cloud'), { recursive: true });
  fs.mkdirSync(targetRoot, { recursive: true });
  scope = { userId: UID, migrationId: 'mig-sqlite', sourceGeneration: 'gen-sqlite', targetSchemaVersion: 1, sourceRoot, targetRoot };
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
});

afterEach(() => {
  db?.close?.();
  db = undefined;
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

function createStateDb(): string {
  const file = path.join(sourceRoot, UID, 'cloud/state.db');
  db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE spaces(id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT, project_dir TEXT, metadata TEXT);
    CREATE TABLE bots(id TEXT PRIMARY KEY, name TEXT NOT NULL, description_zh TEXT, description_en TEXT, system_prompt TEXT, enabled INTEGER, metadata TEXT);
    CREATE TABLE bot_shelf(bot_id TEXT PRIMARY KEY, position INTEGER, hidden INTEGER);
    CREATE TABLE conversations(id TEXT PRIMARY KEY, space_id TEXT, assistant_id TEXT, project_id TEXT, title TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT, metadata TEXT, active_leaf_id TEXT);
    CREATE TABLE messages(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, sender TEXT, text TEXT NOT NULL, created_at TEXT, metadata TEXT, parent_id TEXT);
    CREATE TABLE routines(id TEXT PRIMARY KEY, bot_id TEXT, title TEXT NOT NULL, content TEXT NOT NULL, schedule TEXT NOT NULL, enabled INTEGER NOT NULL, space_id TEXT, missed_policy TEXT, next_at TEXT, device TEXT, zone TEXT, paused TEXT);
    CREATE TABLE routine_runs(id TEXT PRIMARY KEY, routine_id TEXT NOT NULL, planned_at_utc TEXT NOT NULL, run_id TEXT, status TEXT NOT NULL);
    CREATE TABLE rules(bot_id TEXT NOT NULL, id TEXT NOT NULL, asset_id TEXT NOT NULL, asset_version TEXT NOT NULL, purpose TEXT NOT NULL, source_task_id TEXT, confirmed_at TEXT NOT NULL, revoked_at TEXT);
    CREATE TABLE knowledge_items(id TEXT PRIMARY KEY, space_id TEXT, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, provenance TEXT, revision INTEGER NOT NULL);
    CREATE TABLE knowledge_versions(id TEXT NOT NULL, revision INTEGER NOT NULL, document TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE runs(id TEXT PRIMARY KEY, status TEXT);
    CREATE TABLE checkpoints(id TEXT PRIMARY KEY, conversation_id TEXT);
  `);
  const now = '2026-12-01T00:00:00.000Z';
  const insertMigration = db.prepare('INSERT INTO schema_migrations VALUES (?, ?)');
  for (let version = 1; version <= 5; version += 1) insertMigration.run(version, now);
  db.prepare('INSERT INTO bots VALUES (?,?,?,?,?,?,?)').run(
    'bot-alpha', 'Bot Alpha', '中文描述', 'English description', 'legacy prompt', 1, JSON.stringify({ created_at: now, category: 'office' }),
  );
  db.prepare('INSERT INTO spaces VALUES (?,?,?,?,?)').run('sp-alpha', 'Space Alpha', 'space description', null, JSON.stringify({ created_at: now }));
  db.prepare('INSERT INTO bot_shelf VALUES (?,?,?)').run('bot-alpha', 0, 0);
  db.prepare('INSERT INTO conversations VALUES (?,?,?,?,?,?,?,?,?,?)').run(
    'cid-global', null, 'bot-alpha', null, 'Global conversation', now, now, null,
    JSON.stringify({ personal_bot_agent_id: 'bot-alpha' }), 'msg-global-2',
  );
  db.prepare('INSERT INTO conversations VALUES (?,?,?,?,?,?,?,?,?,?)').run(
    'cid-space', 'sp-alpha', 'bot-alpha', null, 'Space conversation', now, now, null, '{}', 'msg-space-2',
  );
  db.prepare('INSERT INTO conversations VALUES (?,?,?,?,?,?,?,?,?,?)').run(
    'cid-project', null, 'bot-alpha', 'proj-legacy', 'Project conversation', now, now, null, '{}', null,
  );
  const addMessage = db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?)');
  addMessage.run('msg-global-1', 'cid-global', 0, 'user', 'user', 'hello global', now, JSON.stringify({ to: ['commander'] }), null);
  addMessage.run('msg-global-2', 'cid-global', 1, 'assistant', 'bot-alpha', 'global reply', now, JSON.stringify({ to: ['user'] }), 'msg-global-1');
  addMessage.run('msg-space-1', 'cid-space', 0, 'user', 'user', 'hello space', now, JSON.stringify({ to: ['commander'] }), null);
  addMessage.run('msg-space-2', 'cid-space', 1, 'assistant', 'bot-alpha', 'space reply', now, JSON.stringify({ to: ['user'] }), 'msg-space-1');
  db.prepare('INSERT INTO routines VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'at_1234abcd', 'bot-alpha', 'Daily routine', 'routine content', JSON.stringify({ type: 'daily', hour: 9, minute: 0 }), 1,
    'sp-alpha', 'catch_up', '2026-12-02T01:00:00.000Z', 'device-alpha', 'Asia/Shanghai', null,
  );
  db.prepare('INSERT INTO routine_runs VALUES (?,?,?,?,?)').run(
    'run-row-1', 'at_1234abcd', '2026-12-01T01:00:00.000Z', 'run-legacy-1', 'completed',
  );
  db.prepare('INSERT INTO rules VALUES (?,?,?,?,?,?,?,?)').run(
    'bot-alpha', 'rule-one', 'knowledge-rule', '1', 'Use the rule', 'task-legacy-1', now, null,
  );
  db.prepare('INSERT INTO knowledge_items VALUES (?,?,?,?,?,?,?)').run(
    'knowledge-rule', 'sp-alpha', 'rule', 'Knowledge rule', 'Rule body', 'sqlite', 1,
  );
  db.prepare('INSERT INTO knowledge_items VALUES (?,?,?,?,?,?,?)').run(
    'knowledge-fact', null, 'fact', 'Knowledge fact', 'Fact body', 'sqlite', 2,
  );
  const addVersion = db.prepare('INSERT INTO knowledge_versions VALUES (?,?,?,?)');
  addVersion.run('knowledge-rule', 1, JSON.stringify({ id: 'knowledge-rule', kind: 'rule', title: 'Knowledge rule', body: 'Rule body', spaceId: 'sp-alpha' }), now);
  addVersion.run('knowledge-fact', 1, JSON.stringify({ id: 'knowledge-fact', kind: 'fact', title: 'Knowledge fact', body: 'Fact body' }), now);
  addVersion.run('knowledge-fact', 2, JSON.stringify({ id: 'knowledge-fact', kind: 'fact', title: 'Knowledge fact', body: 'Fact body v2' }), now);
  db.prepare('INSERT INTO runs VALUES (?,?)').run('run-legacy-1', 'completed');
  db.prepare('INSERT INTO checkpoints VALUES (?,?)').run('checkpoint-legacy-1', 'cid-global');
  db.close();
  db = undefined;
  return file;
}

function sha256(file: string): string {
  return require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

it('maps a v5 state.db main chain into isolated current data and reads it through the owners', async () => {
  const stateDb = createStateDb();
  const dbBefore = sha256(stateDb);
  const preview = await previewLegacySqliteMigration({ scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot });
  expect(preview.journal.entries.some(entry => entry.objectKind === 'agent')).toBe(true);
  expect(preview.journal.entries.some(entry => entry.objectKind === 'space_meta')).toBe(true);
  expect(preview.journal.entries.some(entry => entry.objectKind === 'conversation_file')).toBe(true);
  expect(preview.journal.entries.some(entry => entry.objectKind === 'space_conversation_file')).toBe(true);
  expect(preview.receipt.domains.find(row => row.domain === 'agents')?.mapped).toBeGreaterThan(0);
  expect(preview.receipt.domains.find(row => row.domain === 'conversations')?.mapped).toBeGreaterThan(0);
  expect(preview.receipt.pendingRows).toEqual(expect.arrayContaining([
    expect.objectContaining({ table: 'conversations', id: 'cid-project', reason: 'project-conversation-not-equivalent' }),
  ]));
  expect(preview.receipt.unsupportedTables).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'runs', rows: 1 }),
    expect.objectContaining({ name: 'checkpoints', rows: 1 }),
  ]));
  expect(fs.existsSync(preview.evidencePath)).toBe(true);
  expect(sha256(preview.evidencePath)).toBe(preview.receipt.source.snapshotSha256);
  expect(preview.journal.complete).toBe(false);

  const imported = await importLegacySqliteMigration({ scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot });
  expect(imported.journal.complete).toBe(true);
  expect(imported.receipt.journalComplete).toBe(true);
  expect(sha256(stateDb)).toBe(dbBefore);
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/state.db'))).toBe(false);

  process.env.COGSEED_WORKSPACE_ROOT = targetRoot;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const agents = await import('../../../../src/main/features/agents');
  expect(await agents.getAgentForUser(UID, 'bot-alpha')).toMatchObject({ agent_id: 'bot-alpha', name: 'Bot Alpha' });
  const spaces = await import('../../../../src/main/features/spaces');
  expect(await spaces.getSpace(UID, 'sp-alpha')).toMatchObject({ space_id: 'sp-alpha', name: 'Space Alpha' });
  const chats = await import('../../../../src/main/features/chats');
  expect((await chats.listConversations(UID)).map(row => row.conversation_id)).toContain('cid-global');
  expect(await chats.getMessages(UID, 'cid-global')).toMatchObject([
    { id: 'msg-global-1', text: 'hello global', from: 'user' },
    { id: 'msg-global-2', text: 'global reply', from: 'bot-alpha' },
  ]);
  expect((await chats.listSpaceConversationsLight(UID, 'sp-alpha')).map(row => row.conversation_id)).toContain('cid-space');
  expect((await chats.getSpaceMessagesPage(UID, 'sp-alpha', 'cid-space')).history).toMatchObject([
    { id: 'msg-space-1', text: 'hello space' },
    { id: 'msg-space-2', text: 'space reply' },
  ]);
  const rules = await import('../../../../src/main/features/personal_bot_rules');
  expect(await rules.listPersonalBotRules(UID, 'bot-alpha')).toMatchObject([
    { ruleId: 'rule-one', assetId: 'knowledge-rule', purpose: 'Use the rule' },
  ]);
  const autoTasks = await import('../../../../src/main/features/auto_tasks');
  expect(await autoTasks.getTask(UID, 'at_1234abcd')).toMatchObject({
    id: 'at_1234abcd', content: 'routine content', enabled: true,
    personal_bot: { agentId: 'bot-alpha', space_id: 'sp-alpha', timezone: 'Asia/Shanghai' },
  });
  const runs = await import('../../../../src/main/features/personal_bot_routine_runs');
  expect((await runs.readRoutineLedger(UID)).issues).toEqual([]);
  expect((await runs.readRoutineLedger(UID)).runs).toMatchObject([
    { schemaVersion: 1, routineId: 'at_1234abcd', status: 'completed' },
  ]);
  const knowledge = await import('../../../../src/main/features/cognition/knowledge-service');
  // v5 assets preserve their original IDs for compatibility reads. They
  // are distinct from the synthesized owner-only Markdown projections.
  expect(imported.receipt.domains.find(row => row.domain === 'knowledge')).toMatchObject({
    mapped: 2, pending: 0, notes: expect.arrayContaining(['legacy-ability-asset-compatibility-projection']),
  });
  const ids = imported.journal.entries.filter(row => row.objectKind === 'legacy_ability_asset')
    .map(row => row.sourceIdHint).sort();
  expect(ids).toEqual(['knowledge-fact', 'knowledge-rule']);
  const records = await knowledge.listKnowledgeRecords(UID, { includeOwnerOnly: true });
  expect(records.filter(row => ids.includes(row.id))).toEqual([]);
  expect(records).toEqual(expect.arrayContaining([
    expect.objectContaining({
      title: 'Knowledge rule', statement: 'Rule body', type: 'rule', spaceId: 'sp-alpha', home: 'ontology', access: 'owner_only',
    }),
    expect.objectContaining({
      title: 'Knowledge fact', statement: 'Fact body', home: 'ontology', access: 'owner_only',
    }),
  ]));
  for (const resolvedWorkspaceId of [null, 'sp-alpha']) {
    const visible = await knowledge.listKnowledgeRecords(UID, {
      includeSkills: false, taskScope: { allowedSkillIds: [], resolvedWorkspaceId },
    });
    expect(visible.filter(row => ['Knowledge rule', 'Knowledge fact'].includes(row.title))).toEqual([]);
  }
  expect(await knowledge.readKnowledgeRecord(UID, 'knowledge-rule')).toMatchObject({
    id: 'knowledge-rule', title: 'Knowledge rule', statement: 'Rule body', ownerId: UID,
    scope: 'space', spaceId: 'sp-alpha', version: '1', lifecycleStatus: 'automatically_extracted_unverified',
  });
  expect(await knowledge.readKnowledgeRecord(UID, 'knowledge-fact')).toMatchObject({
    id: 'knowledge-fact', title: 'Knowledge fact', statement: 'Fact body', ownerId: UID,
    scope: 'personal', version: '2', lifecycleStatus: 'automatically_extracted_unverified',
  });

  fs.rmSync(preview.receipt.stageRoot, { recursive: true, force: true });
});

it('rejects importing after the source state.db changed and preserves target data', async () => {
  const stateDb = createStateDb();
  await previewLegacySqliteMigration({ scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot });
  const changed = new Database(stateDb);
  changed.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?)').run(
    'msg-late', 'cid-global', 9, 'user', 'user', 'late write', '2026-12-01T00:00:00.000Z', '{}', null,
  );
  changed.close();
  await expect(importLegacySqliteMigration({ scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot }))
    .rejects.toMatchObject({ code: 'E_SQLITE_SOURCE_CHANGED' });
  expect(fs.existsSync(path.join(targetRoot, UID))).toBe(false);
});

it('keeps the first snapshot target bytes when a later snapshot conflicts', async () => {
  const stateDb = createStateDb();
  const first = await previewLegacySqliteMigration({ scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot });
  const imported = await importLegacySqliteMigration({ scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot });
  expect(imported.journal.complete).toBe(true);
  const targetMessages = path.join(targetRoot, UID, 'cloud/chats/cid-global.jsonl');
  const firstBytes = fs.readFileSync(targetMessages);

  const changed = new Database(stateDb);
  changed.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?)').run(
    'msg-late', 'cid-global', 9, 'user', 'user', 'late write', '2026-12-02T00:00:00.000Z', JSON.stringify({ to: ['commander'] }), null,
  );
  changed.close();

  const second = await previewLegacySqliteMigration({ scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot });
  expect(second.receipt.source.digest).not.toBe(first.receipt.source.digest);
  const conflicted = await importLegacySqliteMigration({ scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot });
  expect(conflicted.journal.complete).toBe(false);
  expect(conflicted.journal.entries.find(entry => entry.sourceRelPath === 'cloud/chats/cid-global.jsonl')).toMatchObject({
    status: 'conflict', reason: 'target-conflict',
  });
  expect(fs.readFileSync(targetMessages)).toEqual(firstBytes);
  expect(fs.readFileSync(targetMessages, 'utf8')).not.toContain('late write');
  for (const result of [first, second, conflicted]) fs.rmSync(result.receipt.stageRoot, { recursive: true, force: true });
});

it('merges a second SQLite snapshot into target rows, preserves target-only writes and reports source deletions', async () => {
  const stateDb = createStateDb();
  const first = await previewLegacySqliteMigration({ scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot });
  await importLegacySqliteMigration({ scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot });
  const targetGlobal = path.join(targetRoot, UID, 'cloud/chats/cid-global.jsonl');
  fs.appendFileSync(targetGlobal, `${JSON.stringify({
    id: 'msg-target-only', ts: '2026-12-01T00:00:00.000Z', from: 'user', to: ['commander'], text: 'target only',
  })}\n`);
  const targetSpace = path.join(targetRoot, UID, 'cloud/spaces/sp-alpha/chats/cid-space.jsonl');

  const changed = new Database(stateDb);
  changed.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?)').run(
    'msg-global-3', 'cid-global', 2, 'assistant', 'bot-alpha', 'incremental reply', '2026-12-02T00:00:00.000Z', JSON.stringify({ to: ['user'] }), 'msg-global-2',
  );
  changed.prepare('UPDATE messages SET text=? WHERE id=?').run('global reply updated', 'msg-global-2');
  changed.prepare('DELETE FROM messages WHERE id=?').run('msg-space-1');
  changed.prepare('INSERT INTO bots VALUES (?,?,?,?,?,?,?)').run('bot-beta', 'Bot Beta', '', '', '', 1, '{}');
  changed.close();

  const result = await incrementLegacySqliteMigration({ scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot });
  expect(result.receipt.mode).toBe('increment');
  expect(result.receipt.base?.migrationId).toBe(first.receipt.migrationId);
  expect(result.receipt.incrementComplete).toBe(false);
  expect(result.changes).toEqual(expect.arrayContaining([
    expect.objectContaining({ targetRelPath: 'cloud/chats/cid-global.jsonl', status: 'updated' }),
    expect.objectContaining({ targetRelPath: 'cloud/spaces/sp-alpha/chats/cid-space.jsonl', status: 'deleted-in-source' }),
    expect.objectContaining({ targetRelPath: 'cloud/agents/bot-beta/agent.json', status: 'added' }),
  ]));
  const merged = fs.readFileSync(targetGlobal, 'utf8');
  expect(merged).toContain('target only');
  expect(merged).toContain('incremental reply');
  expect(merged).toContain('global reply updated');
  expect(merged).not.toContain('"global reply"');
  expect(fs.readFileSync(targetSpace, 'utf8')).toContain('hello space');
  expect(fs.existsSync(path.join(targetRoot, UID, 'cloud/agents/bot-beta/agent.json'))).toBe(true);
  fs.rmSync(first.receipt.stageRoot, { recursive: true, force: true });
  fs.rmSync(result.receipt.stageRoot, { recursive: true, force: true });
});

it('rolls back to the latest verified v5 snapshot and reports target-only writes from before and after the increment', async () => {
  const stateDb = createStateDb();
  const preview = await previewLegacySqliteMigration({ scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot });
  await importLegacySqliteMigration({ scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot });
  const targetGlobal = path.join(targetRoot, UID, 'cloud/chats/cid-global.jsonl');
  fs.appendFileSync(targetGlobal, `${JSON.stringify({
    id: 'msg-target-rollback', ts: '2026-12-01T00:00:00.000Z', from: 'user', to: ['commander'], text: 'target rollback change',
  })}\n`);
  const legacy = new Database(stateDb);
  legacy.prepare('UPDATE messages SET text=? WHERE id=?').run('latest legacy text', 'msg-global-1');
  legacy.close();
  const increment = await incrementLegacySqliteMigration({ scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot });
  expect(increment.receipt.incrementComplete).toBe(true);
  fs.appendFileSync(targetGlobal, `${JSON.stringify({
    id: 'msg-target-after', ts: '2026-12-02T00:00:00.000Z', from: 'user', to: ['commander'], text: 'target after increment',
  })}\n`);
  const rollbackRoot = path.join(root, 'rollback');
  fs.mkdirSync(rollbackRoot);
  const result = await rollbackLegacySqliteMigration({ scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot, rollbackRoot });
  expect(result.rollbackSha256).toBe(increment.receipt.source.snapshotSha256);
  expect(result.oldDbReadback).toMatchObject({
    bots: 1, spaces: 1, conversations: 3, messages: 4, rules: 1, routines: 1, knowledgeItems: 2,
  });
  expect(result.changedTargetFiles).toEqual(expect.arrayContaining([
    expect.objectContaining({
      targetRelPath: 'cloud/chats/cid-global.jsonl', change: 'changed',
      messageIds: expect.objectContaining({ added: ['msg-target-rollback', 'msg-target-after'] }),
    }),
  ]));
  expect(result.unsupportedTables).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'runs', rows: 1 })]));
  expect(fs.existsSync(result.handoffPath)).toBe(true);
  const handoff = JSON.parse(fs.readFileSync(result.handoffPath, 'utf8'));
  expect(handoff.note).toContain('not written into the old DB automatically');
  const rollbackDb = new Database(result.rollbackPath, { readonly: true, fileMustExist: true });
  expect(rollbackDb.prepare('SELECT count(*) AS n FROM messages').get()).toMatchObject({ n: 4 });
  expect(rollbackDb.prepare("SELECT text FROM messages WHERE id='msg-global-1'").get()).toMatchObject({ text: 'latest legacy text' });
  rollbackDb.close();
  fs.rmSync(preview.receipt.stageRoot, { recursive: true, force: true });
});

it('reports a same-row conflict in an increment and never overwrites the target edit', async () => {
  const stateDb = createStateDb();
  const first = await previewLegacySqliteMigration({ scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot });
  await importLegacySqliteMigration({ scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot });
  const targetGlobal = path.join(targetRoot, UID, 'cloud/chats/cid-global.jsonl');
  const lines = fs.readFileSync(targetGlobal, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  lines[1] = { ...lines[1], text: 'target edit wins' };
  fs.writeFileSync(targetGlobal, `${lines.map(line => JSON.stringify(line)).join('\n')}\n`);

  const changed = new Database(stateDb);
  changed.prepare('UPDATE messages SET text=? WHERE id=?').run('source edit loses', 'msg-global-2');
  changed.close();

  const result = await incrementLegacySqliteMigration({ scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot });
  expect(result.conflicts).toBeGreaterThan(0);
  expect(result.changes).toEqual(expect.arrayContaining([
    expect.objectContaining({ targetRelPath: 'cloud/chats/cid-global.jsonl', status: 'target-conflict' }),
  ]));
  expect(fs.readFileSync(targetGlobal, 'utf8')).toContain('target edit wins');
  expect(fs.readFileSync(targetGlobal, 'utf8')).not.toContain('source edit loses');
  expect(result.receipt.incrementComplete).toBe(false);
  fs.rmSync(first.receipt.stageRoot, { recursive: true, force: true });
  fs.rmSync(result.receipt.stageRoot, { recursive: true, force: true });
});
