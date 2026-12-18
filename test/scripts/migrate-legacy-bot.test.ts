import { spawnSync } from 'node:child_process';
// @ts-ignore better-sqlite3 has no local type bundle; tests run under Electron ABI.
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';

const uid = 'legacy-fixture';
const agent = path.join(uid, 'cloud/agents/legacy-agent/agent.json');
const roots: string[] = [];

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-bot-cli-'));
  roots.push(root);
  const source = path.join(root, 'source');
  const target = path.join(root, 'target');
  fs.mkdirSync(path.join(source, path.dirname(agent)), { recursive: true });
  fs.mkdirSync(target);
  const agentBytes = JSON.stringify({ agent_id: 'legacy-agent', name: 'Legacy' });
  fs.writeFileSync(path.join(source, agent), agentBytes);
  const attachments = path.join(source, uid, 'cloud/chat_attachments/legacy-chat');
  fs.mkdirSync(attachments, { recursive: true });
  fs.writeFileSync(path.join(attachments, 'note.txt'), 'legacy attachment');
  const run = (...args: string[]) => spawnSync(process.execPath, [
    'node_modules/tsx/dist/cli.mjs', 'scripts/migrate-legacy-bot.ts',
    '--source', source, '--target', target, '--uid', uid, ...args,
  ], { encoding: 'utf8', timeout: 15_000 });
  return { source, target, agentBytes, run };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it('requires a preview, imports supported files once and keeps an orphan attachment pending', () => {
  const { source, target, agentBytes, run } = fixture();
  expect(run('--apply').stderr).toContain('Run the preview first');
  expect(fs.readdirSync(target)).toEqual([]);
  const preview = run();
  expect(preview.stderr).toBe('');
  expect(preview.status).toBe(0);
  const previewReport = JSON.parse(preview.stdout);
  expect(previewReport).toMatchObject({
    phase: 'preview', pendingDomains: [], counts: { pending: 2 }, batchComplete: false,
  });
  expect(previewReport.warnings).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'unconfirmed-attachment' }),
  ]));
  const journal = JSON.parse(fs.readFileSync(previewReport.journalPath, 'utf8'));
  expect(journal.entries.find((entry: { objectKind: string }) => entry.objectKind === 'attachment')).toMatchObject({
    sourceRelPath: 'cloud/chat_attachments/legacy-chat/note.txt',
    status: 'pending',
    reason: 'attachment-parent-conversation-unverified',
    retryable: false,
  });
  expect(fs.existsSync(path.join(target, uid))).toBe(false);
  const applied = run('--apply');
  expect(applied.stderr).toBe('');
  expect(applied.status).toBe(2);
  expect(JSON.parse(applied.stdout)).toMatchObject({
    phase: 'verify', batchComplete: false, pendingDomains: [], counts: { written: 1, pending: 1 },
  });
  expect(fs.readFileSync(path.join(target, agent), 'utf8')).toBe(agentBytes);
  expect(fs.readFileSync(path.join(source, agent), 'utf8')).toBe(agentBytes);
  expect(fs.existsSync(path.join(target, uid, 'cloud/chat_attachments/legacy-chat/note.txt'))).toBe(false);
  const repeated = run('--apply');
  expect(repeated.status).toBe(2);
  expect(repeated.stdout).toBe(applied.stdout);
});

it('rejects a configured destination and leaves its contents untouched', () => {
  const { target, run } = fixture();
  const usersFile = path.join(target, 'users.json');
  fs.writeFileSync(usersFile, '{}');
  const result = run();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('empty or contain only this migration');
  expect(fs.readdirSync(target)).toEqual(['users.json']);
});

it('routes a v5 state.db through the read-only SQLite adapter and preserves unsupported tables', () => {
  const sqliteRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-bot-sqlite-cli-'));
  const source = path.join(sqliteRoot, 'source');
  const target = path.join(sqliteRoot, 'target');
  fs.mkdirSync(path.join(source, uid, 'cloud'), { recursive: true });
  fs.mkdirSync(target);
  const db = new Database(path.join(source, uid, 'cloud/state.db'));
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
  `);
  const now = '2026-12-01T00:00:00.000Z';
  for (let version = 1; version <= 5; version += 1) db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(version, now);
  db.prepare('INSERT INTO bots VALUES (?,?,?,?,?,?,?)').run('bot-sqlite', 'SQLite Bot', '', '', '', 1, '{}');
  db.prepare('INSERT INTO conversations VALUES (?,?,?,?,?,?,?,?,?,?)').run('cid-sqlite', null, 'bot-sqlite', null, 'SQLite chat', now, now, null, '{}', 'msg-sqlite');
  db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?)').run('msg-sqlite', 'cid-sqlite', 0, 'user', 'user', 'sqlite hello', now, JSON.stringify({ to: ['commander'] }), null);
  db.prepare('INSERT INTO runs VALUES (?,?)').run('run-preserved', 'completed');
  db.close();
  const run = (...args: string[]) => spawnSync(process.execPath, [
    'node_modules/tsx/dist/cli.mjs', 'scripts/migrate-legacy-bot.ts',
    '--source', source, '--target', target, '--uid', uid, ...args,
  ], { encoding: 'utf8', timeout: 20_000 });
  const preview = run();
  expect(preview.stderr).toBe('');
  expect(preview.status).toBe(0);
  const report = JSON.parse(preview.stdout);
  expect(report.sqlite).toMatchObject({
    schemaVersion: 1,
    source: { generation: 'legacy-sqlite-v5', schemaVersion: 5 },
  });
  expect(report.sqlite.unsupportedTables).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'runs', rows: 1 }),
  ]));
  expect(fs.existsSync(report.evidencePath)).toBe(true);
  const applied = run('--apply');
  expect(applied.stderr).toBe('');
  expect(applied.status).toBe(2);
  expect(fs.readFileSync(path.join(target, uid, 'cloud/agents/bot-sqlite/agent.json'), 'utf8')).toContain('SQLite Bot');
  expect(fs.readFileSync(path.join(target, uid, 'cloud/chats/cid-sqlite.jsonl'), 'utf8')).toContain('sqlite hello');
  const appliedReport = JSON.parse(applied.stdout);

  const changed = new Database(path.join(source, uid, 'cloud/state.db'));
  changed.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?)').run(
    'msg-sqlite-late', 'cid-sqlite', 1, 'assistant', 'bot-sqlite', 'incremental sqlite reply',
    '2026-12-02T00:00:00.000Z', JSON.stringify({ to: ['user'] }), 'msg-sqlite',
  );
  changed.close();
  const increment = run('--increment');
  expect(increment.stderr).toBe('');
  expect(increment.status).toBe(2);
  const incrementReport = JSON.parse(increment.stdout);
  expect(incrementReport).toMatchObject({ phase: 'increment', mode: 'increment' });
  expect(incrementReport.changes).toEqual(expect.arrayContaining([
    expect.objectContaining({ targetRelPath: 'cloud/chats/cid-sqlite.jsonl', status: 'updated' }),
  ]));
  expect(fs.readFileSync(path.join(target, uid, 'cloud/chats/cid-sqlite.jsonl'), 'utf8'))
    .toContain('incremental sqlite reply');

  const rollbackDir = path.join(sqliteRoot, 'rollback');
  fs.mkdirSync(rollbackDir);
  const rollback = run('--rollback', rollbackDir);
  expect(rollback.stderr).toBe('');
  expect(rollback.status).toBe(0);
  const rollbackReport = JSON.parse(rollback.stdout);
  expect(rollbackReport.rollback.oldDbReadback).toMatchObject({ bots: 1, conversations: 1, messages: 2 });
  expect(fs.existsSync(path.join(rollbackDir, 'state.db'))).toBe(true);
  expect(fs.existsSync(path.join(rollbackDir, 'handoff.json'))).toBe(true);

  fs.rmSync(appliedReport.sqlite.stageRoot, { recursive: true, force: true });
  fs.rmSync(incrementReport.sqlite.stageRoot, { recursive: true, force: true });
  fs.rmSync(sqliteRoot, { recursive: true, force: true });
});
