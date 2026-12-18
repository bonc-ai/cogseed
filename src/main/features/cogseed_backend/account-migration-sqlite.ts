/**
 * W08 Clean-Core v2 (state.db v5) read adapter.
 *
 * The legacy SQLite file is authoritative for its generation. This module
 * never opens it writable and never falls back to shadow JSON. It takes a
 * consistent backup, validates schema/version/foreign keys/WAL and source
 * stability, then renders a deterministic current-shaped staging tree. The
 * existing account-migration file importer owns journal, parent ordering,
 * atomic writes, conflicts, retry and target verification.
 *
 * Unsupported tables are preserved byte-for-byte in the target's snapshot
 * evidence and reported in the receipt; they are never reported as migrated.
 */
// better-sqlite3 is an existing runtime dependency but has no local type bundle.
// @ts-ignore
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeJson } from '../../storage';
import { canonicalizePath } from '../../util/path-sandbox';
import { serializeOntologyMd, stripAnchorComment, type OntologyMdEntity, type OntologyMdMeta } from '../cognition/ontology-md/model';
import {
  AccountMigrationError, accountMigrationJournalPath, importAccountMigrationFiles,
  previewAccountMigrationFiles, readAccountMigrationJournal, retryAccountMigrationFiles,
} from './account-migration-files';
import type { AccountMigrationJournal, AccountMigrationScope } from './account-migration-types';

export interface LegacySqlitePreviewOptions {
  scope: AccountMigrationScope;
  authorizedSourceRoot: string;
  authorizedTargetRoot: string;
  reset?: boolean;
  now?: string;
}

export interface LegacySqliteReceipt {
  schemaVersion: 1;
  source: {
    dbPath: string;
    generation: 'legacy-sqlite-v5';
    schemaVersion: number;
    journalMode: string;
    walPresent: boolean;
    walBytes: number;
    dbSha256: string;
    walSha256: string | null;
    snapshotSha256: string;
    digest: string;
    size: number;
  };
  migrationId: string;
  stageRoot: string;
  sourceGeneration: string;
  evidencePath: string;
  domains: Array<{
    domain: string;
    sourceTables: string[];
    mapped: number;
    pending: number;
    notes: string[];
  }>;
  tables: Array<{ name: string; rows: number; status: 'mapped' | 'unsupported'; reason?: string }>;
  pendingRows: Array<{ table: string; id: string; reason: string }>;
  pendingCount: number;
  lossyNotes: string[];
  unsupportedTables: Array<{ name: string; rows: number; reason: string }>;
  journalComplete: boolean;
  mode?: 'full' | 'increment';
  base?: { migrationId: string; sourceDigest: string; receiptPath: string };
  targetFiles?: Array<{ targetRelPath: string; sha256: string }>;
  changes?: Array<{ targetRelPath: string; status: 'added' | 'updated' | 'unchanged' | 'target-conflict' | 'target-deleted' | 'deleted-in-source' | 'target-changed' | 'source-unchanged-target-changed'; detail?: string }>;
  incrementComplete?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface LegacySqliteResult {
  journal: AccountMigrationJournal;
  receipt: LegacySqliteReceipt;
  journalPath: string;
  receiptPath: string;
  evidencePath: string;
}

type Row = Record<string, any>;

const REQUIRED_TABLES = [
  'schema_migrations', 'spaces', 'bots', 'bot_shelf', 'conversations', 'messages',
  'routines', 'routine_runs', 'rules', 'knowledge_items', 'knowledge_versions',
] as const;
const REQUIRED_COLUMNS: Record<string, string[]> = {
  spaces: ['id', 'name', 'description', 'project_dir', 'metadata'],
  bots: ['id', 'name', 'description_zh', 'description_en', 'system_prompt', 'enabled', 'metadata'],
  bot_shelf: ['bot_id', 'position', 'hidden'],
  conversations: ['id', 'space_id', 'assistant_id', 'project_id', 'title', 'created_at', 'updated_at', 'deleted_at', 'metadata'],
  messages: ['id', 'conversation_id', 'seq', 'role', 'sender', 'text', 'created_at', 'metadata'],
  routines: ['id', 'bot_id', 'title', 'content', 'schedule', 'enabled'],
  routine_runs: ['id', 'routine_id', 'planned_at_utc', 'run_id', 'status'],
  rules: ['bot_id', 'id', 'asset_id', 'asset_version', 'purpose', 'source_task_id', 'confirmed_at', 'revoked_at'],
  knowledge_items: ['id', 'space_id', 'kind', 'title', 'body', 'provenance', 'revision'],
  knowledge_versions: ['id', 'revision', 'document', 'created_at'],
};
const MAPPED_TABLES = new Set<string>([
  'schema_migrations', 'spaces', 'bots', 'bot_shelf', 'conversations', 'messages',
  'routines', 'routine_runs', 'rules', 'knowledge_items',
]);
const V1_LEDGER_STATUSES = new Set(['reserved', 'dispatched', 'completed', 'failed', 'awaiting_reconciliation', 'skipped', 'blocked', 'cancelled']);
const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const STAGED_ONTOLOGY_MD_REL = /^cloud\/ontology\/([A-Za-z0-9_-]{1,120})\/ONTOLOGY\.md$/;
const VALID_ONTOLOGY_ANCHOR_ID = /^[A-Za-z0-9_-]{4,40}$/;

function legacySpaceOntologyDocId(spaceId: string): string {
  const candidate = `workspace-${spaceId}`;
  return SAFE_ID.test(candidate) && candidate.length <= 120
    ? candidate
    : `workspace-${hashText(spaceId).slice(0, 24)}`;
}

function legacyOntologyAnchorId(id: string, kind: 'rule' | 'entity', used: Set<string>): string {
  let candidate = VALID_ONTOLOGY_ANCHOR_ID.test(id)
    ? id
    : `${kind === 'rule' ? 'r' : 'e'}_${hashText(id).slice(0, 12)}`;
  if (used.has(candidate)) {
    let suffix = 1;
    do {
      candidate = `${kind === 'rule' ? 'r' : 'e'}_${hashText(`${id}:${suffix}`).slice(0, 12)}`;
      suffix += 1;
    } while (used.has(candidate));
  }
  used.add(candidate);
  return candidate;
}

function sanitizeOntologyHeading(raw: unknown, fallback: string, forEntity: boolean): string {
  let text = stripAnchorComment(String(raw ?? '')).replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
  if (forEntity) {
    text = text.replace(/\[\[|\]\]/g, '').replace(/`/g, '').trim();
  }
  return text || fallback;
}

function sanitizeOntologyRuleBody(raw: unknown): string {
  const normalized = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';
  return normalized
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (/^#{2,3}\s+/.test(trimmed) || /^>\s*(?:适用条件|适用范围|适用场景|适用|condition|when|applies\s+when|例外|exception)\s*[：:]/i.test(trimmed)) {
        return `· ${trimmed}`;
      }
      return line;
    })
    .join('\n');
}

function sanitizeOntologyEntitySummary(raw: unknown): string {
  const normalized = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';
  return normalized
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return '';
      if (/^(?:[-*>]|#{2,3}\s+)/.test(trimmed)) return `· ${trimmed}`;
      return trimmed;
    })
    .filter(Boolean)
    .join('\n');
}

function hashText(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function hashFile(file: string): Promise<string | null> {
  try {
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(file)) digest.update(chunk as Buffer);
    return digest.digest('hex');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function statOrNull(file: string) {
  try { return await fsp.lstat(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

async function assertSafeTargetPath(root: string, file: string): Promise<void> {
  const relative = path.relative(root, file);
  if (!relative || !within(root, file) || !(await statOrNull(root))?.isDirectory()) {
    throw new AccountMigrationError('E_MIGRATION_TARGET_UNAUTHORIZED');
  }
  let current = root;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    const stat = await statOrNull(current);
    if (!stat) return;
    if (stat.isSymbolicLink() || (current === file ? !stat.isFile() : !stat.isDirectory())) {
      throw new AccountMigrationError('E_MIGRATION_TARGET_ALIAS');
    }
  }
}

function sqliteTargetRoot(options: LegacySqlitePreviewOptions): string {
  const targetRoot = path.resolve(options.authorizedTargetRoot);
  const sourceRoot = canonicalizePath(options.authorizedSourceRoot);
  const targetReal = canonicalizePath(targetRoot);
  if (!SAFE_ID.test(options.scope.userId) || path.resolve(options.scope.targetRoot) !== targetRoot
    || within(sourceRoot, targetReal) || within(targetReal, sourceRoot)) {
    throw new AccountMigrationError('E_MIGRATION_TARGET_NOT_ISOLATED');
  }
  return targetRoot;
}

function within(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function parseObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string') return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch { return null; }
}

function safeIso(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

async function sourceDigest(dbPath: string): Promise<{
  dbSha256: string; walSha256: string | null; walBytes: number; walPresent: boolean; digest: string;
}> {
  const dbStat = await statOrNull(dbPath);
  if (!dbStat || !dbStat.isFile() || dbStat.isSymbolicLink()) {
    throw new AccountMigrationError('E_SQLITE_SOURCE_UNAVAILABLE', 'state.db must be a regular file');
  }
  const walPath = `${dbPath}-wal`;
  const walStat = await statOrNull(walPath);
  if (walStat?.isSymbolicLink()) throw new AccountMigrationError('E_SQLITE_SOURCE_ALIAS', 'state.db WAL must not be a symlink');
  const dbSha256 = await hashFile(dbPath);
  if (!dbSha256) throw new AccountMigrationError('E_SQLITE_SOURCE_UNAVAILABLE');
  const walSha256 = walStat?.isFile() ? await hashFile(walPath) : null;
  const walBytes = walStat?.isFile() ? walStat.size : 0;
  return {
    dbSha256, walSha256, walBytes, walPresent: Boolean(walStat?.isFile()),
    digest: hashText(JSON.stringify([dbSha256, walSha256, walBytes])),
  };
}

function assertV5(db: any): { schemaVersion: number; journalMode: string } {
  let migrations: Array<{ version: number }>;
  try {
    migrations = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all();
  } catch {
    throw new AccountMigrationError('E_SQLITE_VERSION_UNSUPPORTED', 'state.db has no schema_migrations table');
  }
  if (migrations.length !== 5 || migrations.some((row, index) => row.version !== index + 1)) {
    throw new AccountMigrationError('E_SQLITE_VERSION_UNSUPPORTED', `state.db schema version must be 5 (found ${migrations.map(row => row.version).join(',') || 'none'})`);
  }
  for (const table of REQUIRED_TABLES) {
    const found = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
    if (!found) throw new AccountMigrationError('E_SQLITE_VERSION_UNSUPPORTED', `state.db is missing ${table}`);
    const columns = new Set(db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all().map((row: Row) => row.name));
    for (const column of REQUIRED_COLUMNS[table] ?? []) {
      if (!columns.has(column)) {
        throw new AccountMigrationError('E_SQLITE_VERSION_UNSUPPORTED', `state.db ${table}.${column} is missing`);
      }
    }
  }
  const integrity = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
  if (!Array.isArray(integrity) || integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
    throw new AccountMigrationError('E_SQLITE_INTEGRITY', 'state.db integrity check failed');
  }
  const foreign = db.pragma('foreign_key_check') as Row[];
  if (Array.isArray(foreign) && foreign.length) {
    throw new AccountMigrationError('E_SQLITE_FOREIGN_KEY', 'state.db has unresolved foreign keys');
  }
  let journalMode = 'delete';
  try { journalMode = String(db.pragma('journal_mode', { simple: true }) || 'delete'); } catch { /* read-only fallback */ }
  return { schemaVersion: 5, journalMode };
}

async function captureSnapshot(scope: AccountMigrationScope, authorizedSourceRoot: string): Promise<{
  snapshotPath: string;
  tempDir: string;
  source: Awaited<ReturnType<typeof sourceDigest>>;
  snapshotSha256: string;
  schemaVersion: number;
  journalMode: string;
}> {
  const accountRoot = path.resolve(scope.sourceRoot, scope.userId);
  const dbPath = path.join(accountRoot, 'cloud', 'state.db');
  const authorizedReal = await fsp.realpath(path.resolve(authorizedSourceRoot)).catch(() => null);
  const accountReal = await fsp.realpath(accountRoot).catch(() => null);
  if (!authorizedReal || !accountReal || !within(authorizedReal, accountReal)) {
    throw new AccountMigrationError('E_SQLITE_SOURCE_OUTSIDE_AUTHORIZED');
  }
  const dbReal = await fsp.realpath(dbPath).catch(() => null);
  if (!dbReal || !within(accountReal, dbReal) || !(await statOrNull(dbPath))?.isFile()) {
    throw new AccountMigrationError('E_SQLITE_SOURCE_OUTSIDE_ACCOUNT');
  }
  const before = await sourceDigest(dbReal);
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cogseed-sqlite-snapshot-'));
  try {
    // Opening a WAL-mode source in SQLite can create SHM/WAL sidecars even
    // with a read-only database handle. Open a verified private copy instead.
    const stagedSource = path.join(tempDir, 'source-state.db');
    await fsp.copyFile(dbReal, stagedSource, constants.COPYFILE_EXCL);
    if (before.walBytes > 0) await fsp.copyFile(`${dbReal}-wal`, `${stagedSource}-wal`, constants.COPYFILE_EXCL);
    const [after, staged] = await Promise.all([sourceDigest(dbReal), sourceDigest(stagedSource)]);
    const contents = (source: typeof before) => JSON.stringify([source.dbSha256, source.walBytes > 0 ? source.walSha256 : null]);
    if (contents(before) !== contents(after) || contents(before) !== contents(staged)) {
      throw new AccountMigrationError('E_SQLITE_SOURCE_CHANGED', 'state.db changed while the snapshot was taken');
    }
    const snapshotPath = path.join(tempDir, 'state.db');
    const db = new Database(stagedSource, { readonly: true, fileMustExist: true });
    let version: ReturnType<typeof assertV5>;
    try {
      db.pragma('query_only = ON');
      version = assertV5(db);
      await db.backup(snapshotPath);
    } finally { db.close(); }
    const snapshotSha256 = await hashFile(snapshotPath);
    if (!snapshotSha256) throw new AccountMigrationError('E_SQLITE_SOURCE_UNAVAILABLE');
    return { snapshotPath, tempDir, source: before, snapshotSha256, schemaVersion: version.schemaVersion, journalMode: version.journalMode };
  } catch (cause) {
    await fsp.rm(tempDir, { recursive: true, force: true });
    throw cause;
  }
}

function stageRootFor(migrationId: string): string {
  return path.join(os.tmpdir(), 'cogseed-sqlite-stage', migrationId);
}

async function writeStageFile(stageRoot: string, rel: string, body: string | Buffer): Promise<void> {
  const file = path.join(stageRoot, rel);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, body);
}

async function writeStageJson(stageRoot: string, rel: string, value: unknown): Promise<void> {
  await writeStageFile(stageRoot, rel, `${JSON.stringify(value, null, 2)}\n`);
}

function rowId(value: unknown, table: string): string {
  return typeof value === 'string' && value ? value : `<${table}-invalid>`;
}

interface StageMeta {
  pending: LegacySqliteReceipt['pendingRows'];
  lossy: string[];
  mapped: Record<string, number>;
}

async function buildStage(snapshotPath: string, stageRoot: string, uid: string): Promise<StageMeta> {
  const pending: LegacySqliteReceipt['pendingRows'] = [];
  const lossy: string[] = [];
  const mapped: Record<string, number> = {};
  const addMapped = (domain: string) => { mapped[domain] = (mapped[domain] ?? 0) + 1; };
  const addLossy = (note: string) => { if (lossy.length < 200) lossy.push(note); };
  const addPending = (table: string, id: string, reason: string) => {
    if (pending.length >= 500) return;
    pending.push({ table, id, reason });
  };
  await fsp.rm(stageRoot, { recursive: true, force: true });
  await fsp.mkdir(stageRoot, { recursive: true });
  const db = new Database(snapshotPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma('query_only = ON');
    const bots = db.prepare('SELECT * FROM bots ORDER BY id').all() as Row[];
    const botIds = new Set<string>();
    for (const bot of bots) {
      const id = rowId(bot.id, 'bots');
      if (!SAFE_ID.test(id)) { addPending('bots', id, 'invalid-bot-id'); continue; }
      const meta = parseObject(bot.metadata) ?? {};
      const agent = {
        ...meta,
        agent_id: id,
        name: typeof bot.name === 'string' ? bot.name : '',
        description_zh: typeof bot.description_zh === 'string' ? bot.description_zh : '',
        description_en: typeof bot.description_en === 'string' ? bot.description_en : '',
        workflow: typeof meta.workflow === 'string' ? meta.workflow : '',
        category: typeof meta.category === 'string' ? meta.category : '',
        created_at: typeof meta.created_at === 'string' ? meta.created_at : '',
        updated_at: typeof meta.updated_at === 'string' ? meta.updated_at : '',
        ...(typeof bot.system_prompt === 'string' && bot.system_prompt ? { legacy_system_prompt: bot.system_prompt } : {}),
      };
      await writeStageJson(stageRoot, `${uid}/cloud/agents/${id}/agent.json`, agent);
      botIds.add(id);
      addMapped('agents');
    }

    const shelfRows = db.prepare('SELECT * FROM bot_shelf').all() as Row[];
    if (shelfRows.length) {
      const rows = [...shelfRows].sort((a, b) => {
        const ap = Number.isInteger(a.position) ? a.position : Number.MAX_SAFE_INTEGER;
        const bp = Number.isInteger(b.position) ? b.position : Number.MAX_SAFE_INTEGER;
        return ap - bp || String(a.bot_id).localeCompare(String(b.bot_id));
      });
      const ids = rows.map(row => String(row.bot_id)).filter(id => SAFE_ID.test(id));
      if (ids.length) {
        await writeStageJson(stageRoot, `${uid}/cloud/personal_bot/assistant-shelf.json`, { version: 1, agentIds: ids });
        const hidden = ids.filter(id => rows.find(row => row.bot_id === id)?.hidden === 1);
        if (hidden.length) {
          await writeStageJson(stageRoot, `${uid}/cloud/personal_bot/assistant-shelf-visibility.json`, { version: 1, hiddenAgentIds: hidden });
        }
      }
    }

    const spaceRows = db.prepare('SELECT * FROM spaces ORDER BY id').all() as Row[];
    const spaceIds = new Set<string>();
    const spaceInfoById = new Map<string, { name: string; description: string }>();
    for (const space of spaceRows) {
      const id = rowId(space.id, 'spaces');
      if (!SAFE_ID.test(id)) { addPending('spaces', id, 'invalid-space-id'); continue; }
      const meta = parseObject(space.metadata) ?? {};
      const record = {
        ...meta,
        space_id: id,
        name: typeof space.name === 'string' ? space.name : '',
        ...(typeof space.description === 'string' && space.description ? { description: space.description } : {}),
        ...(typeof space.project_dir === 'string' && path.isAbsolute(space.project_dir) ? { project_dir: space.project_dir } : {}),
        created_at: typeof meta.created_at === 'string' ? meta.created_at : '',
        updated_at: typeof meta.updated_at === 'string' ? meta.updated_at : '',
      };
      await writeStageJson(stageRoot, `${uid}/cloud/spaces/${id}.json`, record);
      await writeStageFile(stageRoot, `${uid}/cloud/spaces/${id}/.space-id`, `${id}\n`);
      spaceIds.add(id);
      spaceInfoById.set(id, {
        name: typeof space.name === 'string' && space.name.trim() ? space.name.trim() : id,
        description: typeof space.description === 'string' ? space.description.trim() : '',
      });
      addMapped('spaces');
    }

    const globalRows: Row[] = [];
    const spaceChatRows = new Map<string, Row[]>();
    const conversations = db.prepare('SELECT * FROM conversations ORDER BY id').all() as Row[];
    for (const conversation of conversations) {
      const cid = rowId(conversation.id, 'conversations');
      if (!SAFE_ID.test(cid)) { addPending('conversations', cid, 'invalid-conversation-id'); continue; }
      const spaceId = typeof conversation.space_id === 'string' && conversation.space_id ? conversation.space_id : null;
      const projectId = typeof conversation.project_id === 'string' && conversation.project_id ? conversation.project_id : null;
      if (projectId && !spaceId) { addPending('conversations', cid, 'project-conversation-not-equivalent'); continue; }
      if (spaceId && !spaceIds.has(spaceId)) { addPending('conversations', cid, 'conversation-space-unresolved'); continue; }
      const meta = parseObject(conversation.metadata) ?? {};
      const agentId = typeof conversation.assistant_id === 'string' && conversation.assistant_id
        ? conversation.assistant_id : (typeof meta.agent_id === 'string' ? meta.agent_id : undefined);
      const row = {
        ...meta,
        conversation_id: cid,
        ...(typeof conversation.title === 'string' && conversation.title ? { title: conversation.title } : {}),
        ...(spaceId ? { space_id: spaceId } : {}),
        ...(agentId ? { agent_id: agentId } : {}),
        ...(typeof conversation.created_at === 'string' && conversation.created_at ? { created_at: conversation.created_at } : {}),
        ...(typeof conversation.updated_at === 'string' && conversation.updated_at ? { updated_at: conversation.updated_at } : {}),
        ...(typeof conversation.deleted_at === 'string' && conversation.deleted_at ? { deleted_at: conversation.deleted_at } : {}),
      };
      addMapped('conversations');
      if (spaceId) {
        const rows = spaceChatRows.get(spaceId) ?? [];
        rows.push(row);
        spaceChatRows.set(spaceId, rows);
      } else {
        globalRows.push(row);
      }
      const messages = db.prepare('SELECT * FROM messages WHERE conversation_id=? ORDER BY seq').all(cid) as Row[];
      const lines: string[] = [];
      for (const message of messages) {
        const metadata = parseObject(message.metadata) ?? {};
        const ts = safeIso(message.created_at);
        const from = typeof message.sender === 'string' && message.sender
          ? message.sender : (typeof message.role === 'string' && message.role ? message.role : 'user');
        const to = Array.isArray(metadata.to) ? metadata.to.filter((value): value is string => typeof value === 'string') : [];
        if (!to.length) addLossy('message-recipient-unknown');
        addMapped('conversations');
        const body = {
          ...metadata,
          id: rowId(message.id, 'messages'),
          ...(ts ? { ts } : {}),
          from,
          to,
          text: typeof message.text === 'string' ? message.text : '',
        };
        lines.push(JSON.stringify(body));
      }
      const dir = spaceId ? `${uid}/cloud/spaces/${spaceId}/chats` : `${uid}/cloud/chats`;
      await writeStageFile(stageRoot, `${dir}/${cid}.jsonl`, lines.length ? `${lines.join('\n')}\n` : '');
      if (messages.length && !safeIso(messages[0]?.created_at)) addLossy('message-timestamp-unknown');
    }
    if (globalRows.length) await writeStageJson(stageRoot, `${uid}/cloud/chats/_index.json`, globalRows);
    for (const [spaceId, rows] of spaceChatRows) {
      if (rows.length) await writeStageJson(stageRoot, `${uid}/cloud/spaces/${spaceId}/chats/_index.json`, rows);
    }

    const knowledgeRows = db.prepare('SELECT * FROM knowledge_items ORDER BY id').all() as Row[];
    const knowledgeIds = new Set<string>();
    const createdAtById = new Map<string, string>();
    const updatedAtById = new Map<string, string>();
    interface OntologyBucket {
      docId: string;
      title: string;
      description: string;
      scope: 'personal' | 'workspace';
      scopeId?: string;
      createdAt?: string;
      updatedAt?: string;
      rules: Array<{ anchorId: string; title: string; body: string }>;
      entities: OntologyMdEntity[];
      usedAnchors: Set<string>;
    }
    const ontologyBuckets = new Map<string, OntologyBucket>();
    const bucketFor = (spaceId: string | null): OntologyBucket => {
      const docId = spaceId ? legacySpaceOntologyDocId(spaceId) : 'personal';
      const existing = ontologyBuckets.get(docId);
      if (existing) return existing;
      const spaceInfo = spaceId ? spaceInfoById.get(spaceId) : undefined;
      const created: OntologyBucket = spaceId
        ? {
          docId,
          title: spaceInfo?.name || spaceId,
          description: spaceInfo?.description || '',
          scope: 'workspace',
          scopeId: spaceId,
          rules: [],
          entities: [],
          usedAnchors: new Set<string>(),
        }
        : {
          docId: 'personal',
          title: '个人本体',
          description: '',
          scope: 'personal',
          rules: [],
          entities: [],
          usedAnchors: new Set<string>(),
        };
      ontologyBuckets.set(docId, created);
      return created;
    };
    for (const version of db.prepare('SELECT id,created_at FROM knowledge_versions ORDER BY id,revision').all() as Row[]) {
      if (typeof version.id !== 'string' || typeof version.created_at !== 'string') continue;
      if (!createdAtById.has(version.id)) createdAtById.set(version.id, version.created_at);
      updatedAtById.set(version.id, version.created_at);
    }
    for (const item of knowledgeRows) {
      const id = rowId(item.id, 'knowledge_items');
      if (!SAFE_ID.test(id)) { addPending('knowledge_items', id, 'invalid-knowledge-id'); continue; }
      const kind = String(item.kind);
      const type = kind === 'rule' ? 'rule' : kind === 'profile' ? 'personal' : kind === 'fact' ? 'fact' : kind === 'entity' ? 'fact' : kind === 'note' ? 'fact' : null;
      if (!type) { addPending('knowledge_items', id, `knowledge-kind-unsupported:${kind}`); continue; }
      const spaceId = typeof item.space_id === 'string' && item.space_id ? item.space_id : null;
      if (spaceId && !spaceIds.has(spaceId)) { addPending('knowledge_items', id, 'knowledge-space-unresolved'); continue; }
      const createdAt = safeIso(createdAtById.get(id));
      const updatedAt = safeIso(updatedAtById.get(id));
      if (!createdAt || !updatedAt) addLossy('knowledge-timestamps-missing');
      const record = {
        schemaVersion: 1,
        ownerId: uid,
        id,
        candidateId: `legacy-knowledge-${hashText(id).slice(0, 12)}`,
        // Compatibility identity is deterministic; the source had no candidate/review row.

        type,
        title: typeof item.title === 'string' ? item.title : '',
        statement: typeof item.body === 'string' ? item.body : '',
        scope: spaceId ? 'space' : 'personal',
        ...(spaceId ? { spaceId } : {}),
        status: 'active',
        lifecycleStatus: 'automatically_extracted_unverified',
        maturity: 'seed',
        version: String(Number.isSafeInteger(item.revision) && item.revision > 0 ? item.revision : 1),
        evidenceRefs: [],
        home: 'ontology',
        homeKind: type === 'rule' ? 'rule' : 'assertion',
        createdAt: createdAt ?? updatedAt ?? new Date(0).toISOString(),
        updatedAt: updatedAt ?? createdAt ?? new Date(0).toISOString(),
      };
      addLossy('knowledge-candidate-and-review-identity-synthesized');
      await writeStageJson(stageRoot, `${uid}/cloud/recall/records/ability-assets/${id}.json`, record);
      const bucket = bucketFor(spaceId);
      const itemCreatedAt = createdAt ?? updatedAt;
      const itemUpdatedAt = updatedAt ?? createdAt;
      if (itemCreatedAt && (!bucket.createdAt || itemCreatedAt < bucket.createdAt)) bucket.createdAt = itemCreatedAt;
      if (itemUpdatedAt && (!bucket.updatedAt || itemUpdatedAt > bucket.updatedAt)) bucket.updatedAt = itemUpdatedAt;
      if (type === 'rule') {
        bucket.rules.push({
          anchorId: legacyOntologyAnchorId(id, 'rule', bucket.usedAnchors),
          title: sanitizeOntologyHeading(item.title, id, false),
          body: sanitizeOntologyRuleBody(item.body),
        });
      } else {
        bucket.entities.push({
          anchorId: legacyOntologyAnchorId(id, 'entity', bucket.usedAnchors),
          name: sanitizeOntologyHeading(item.title, id, true),
          entityType: '',
          summary: sanitizeOntologyEntitySummary(item.body),
          relations: [],
          facts: [],
          sources: [],
        });
      }
      knowledgeIds.add(id);
      addMapped('knowledge');
    }
    for (const docId of [...ontologyBuckets.keys()].sort((a, b) => a.localeCompare(b))) {
      const bucket = ontologyBuckets.get(docId)!;
      if (!bucket.rules.length && !bucket.entities.length) continue;
      const fallbackTime = new Date(0).toISOString();
      const docCreatedAt = bucket.createdAt ?? bucket.updatedAt ?? fallbackTime;
      const docUpdatedAt = bucket.updatedAt ?? bucket.createdAt ?? fallbackTime;
      const meta: OntologyMdMeta = {
        id: bucket.docId,
        title: bucket.title,
        description: bucket.description,
        scope: bucket.scope,
        ...(bucket.scopeId ? { scopeId: bucket.scopeId } : {}),
        // Legacy records have no task-use consent. Owners can opt in after import.
        access: 'owner_only',
        status: 'active',
        version: 1,
        createdAt: docCreatedAt,
        updatedAt: docUpdatedAt,
        links: [],
      };
      const markdown = serializeOntologyMd({
        meta,
        entities: bucket.entities,
        rules: bucket.rules,
      });
      await writeStageFile(stageRoot, `${uid}/cloud/ontology/${bucket.docId}/ONTOLOGY.md`, markdown);
    }

    const ruleRows = db.prepare('SELECT * FROM rules ORDER BY bot_id,id').all() as Row[];
    const rulesByBot = new Map<string, Row[]>();
    for (const rule of ruleRows) {
      const botId = typeof rule.bot_id === 'string' ? rule.bot_id : '';
      if (!SAFE_ID.test(botId) || !botIds.has(botId)) { addPending('rules', rowId(rule.id, 'rules'), 'rule-agent-unresolved'); continue; }
      const ruleId = typeof rule.id === 'string' ? rule.id : '';
      const assetId = typeof rule.asset_id === 'string' ? rule.asset_id : '';
      const revokedAt = rule.revoked_at === null || rule.revoked_at === undefined ? undefined : safeIso(rule.revoked_at);
      if (rule.revoked_at !== null && rule.revoked_at !== undefined && !revokedAt) { addPending('rules', ruleId, 'rule-revoked-time-invalid'); continue; }
      if (!SAFE_ID.test(ruleId) || !SAFE_ID.test(assetId) || (revokedAt === undefined && !knowledgeIds.has(assetId))) {
        addPending('rules', rowId(rule.id, 'rules'), 'rule-asset-unverified');
        continue;
      }
      const confirmedAt = safeIso(rule.confirmed_at);
      if (!confirmedAt) { addPending('rules', ruleId, 'rule-confirmed-time-invalid'); continue; }
      const rows = rulesByBot.get(botId) ?? [];
      rows.push({
        ruleId,
        assetId,
        assetVersion: String(rule.asset_version),
        purpose: String(rule.purpose),
        ...(typeof rule.source_task_id === 'string' && rule.source_task_id ? { sourceTaskId: rule.source_task_id } : {}),
        confirmedAt,
        ...(revokedAt ? { revokedAt } : {}),
      });
      rulesByBot.set(botId, rows);
      addMapped('rules');
    }
    for (const [botId, rules] of rulesByBot) {
      await writeStageJson(stageRoot, `${uid}/cloud/personal_bot/rules/${botId}.json`, { version: 1, agentId: botId, rules });
    }

    const routineRows = db.prepare('SELECT * FROM routines ORDER BY id').all() as Row[];
    for (const routine of routineRows) {
      const id = rowId(routine.id, 'routines');
      if (!/^at_[0-9a-f]{8}$/.test(id)) { addPending('routines', id, 'routine-id-invalid'); continue; }
      let schedule: unknown;
      try { schedule = JSON.parse(String(routine.schedule)); } catch { addPending('routines', id, 'routine-schedule-invalid'); continue; }
      const personal: Record<string, unknown> = {};
      if (typeof routine.bot_id === 'string' && routine.bot_id && botIds.has(routine.bot_id)) personal.agentId = routine.bot_id;
      if (typeof routine.space_id === 'string' && routine.space_id && spaceIds.has(routine.space_id)) personal.space_id = routine.space_id;
      if (typeof routine.zone === 'string' && routine.zone) personal.timezone = routine.zone;
      const missed = String(routine.missed_policy ?? 'pause');
      personal.missed_run_policy = missed === 'catch_up' ? 'run_once' : missed === 'skip' ? 'skip' : 'ask';
      if (routine.paused !== null && routine.paused !== undefined) addLossy('routine-paused-mapped-to-disabled');
      if (typeof routine.next_at === 'string' && routine.next_at) addLossy('routine-next-at-not-equivalent');
      const config = {
        id,
        enabled: routine.enabled === 1 && routine.paused == null,
        ...(typeof routine.title === 'string' && routine.title ? { title: routine.title } : {}),
        content: typeof routine.content === 'string' ? routine.content : '',
        schedule,
        ...(typeof routine.device === 'string' && routine.device ? { device_id: routine.device } : {}),
        ...(Object.keys(personal).length ? { personal_bot: personal } : {}),
      };
      await writeStageJson(stageRoot, `${uid}/cloud/auto_tasks/${id}/config.json`, config);
      addMapped('routines');
    }

    const runRows = db.prepare('SELECT * FROM routine_runs ORDER BY routine_id,planned_at_utc').all() as Row[];
    const ledger: string[] = [];
    for (const run of runRows) {
      const routineId = typeof run.routine_id === 'string' ? run.routine_id : '';
      const plannedAtUtc = safeIso(run.planned_at_utc);
      const status = String(run.status);
      if (!SAFE_ID.test(routineId) || !plannedAtUtc || !V1_LEDGER_STATUSES.has(status)) {
        addPending('routine_runs', rowId(run.id, 'routine_runs'), 'routine-run-not-equivalent');
        continue;
      }
      ledger.push(JSON.stringify({
        schemaVersion: 1,
        routineId,
        plannedAtUtc,
        source: 'normal_schedule',
        status,
        recordedAt: plannedAtUtc,
        ...(typeof run.run_id === 'string' && run.run_id ? { legacyRunId: run.run_id } : {}),
        ...(typeof run.id === 'string' && run.id ? { legacyRunKey: run.id } : {}),
      }));
      addLossy('routine-recorded-time-derived');
      addMapped('routines');
    }
    if (ledger.length) await writeStageFile(stageRoot, `${uid}/local/personal_bot/routine-runs.jsonl`, `${ledger.join('\n')}\n`);
  } finally {
    db.close();
  }
  return { pending, lossy, mapped };
}

function tableCounts(snapshotPath: string): Array<{ name: string; rows: number; status: 'mapped' | 'unsupported'; reason?: string }> {
  const db = new Database(snapshotPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma('query_only = ON');
    const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' ORDER BY name").all() as Array<{ name: string }>;
    return names.map(({ name }) => {
      let rows = 0;
      try { rows = Number((db.prepare(`SELECT count(*) AS n FROM ${JSON.stringify(name)}`).get() as { n: number }).n); } catch { rows = 0; }
      return MAPPED_TABLES.has(name)
        ? { name, rows, status: 'mapped' as const }
        : { name, rows, status: 'unsupported' as const, reason: 'no-equivalent-current-owner; preserved-in-source-snapshot' };
    });
  } finally { db.close(); }
}

async function ensureTargetEvidence(targetRoot: string, migrationId: string, snapshotPath: string, snapshotSha256: string): Promise<string> {
  const dir = path.join(targetRoot, '.cogseed-migration');
  let stat;
  try { stat = await fsp.lstat(dir); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { await fsp.mkdir(dir, { recursive: true }); stat = await fsp.lstat(dir); } else throw error; }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new AccountMigrationError('E_MIGRATION_TARGET_ALIAS');
  const evidence = path.join(dir, `${migrationId}.source.db`);
  await assertSafeTargetPath(targetRoot, evidence);
  const existing = await hashFile(evidence);
  if (existing === snapshotSha256) return evidence;
  const temporary = `${evidence}.${process.pid}.${Date.now()}.tmp`;
  if (existing) throw new AccountMigrationError('E_SQLITE_ROLLBACK_DIGEST', 'The existing preserved snapshot digest does not match');
  try {
    await fsp.copyFile(snapshotPath, temporary, constants.COPYFILE_EXCL);
    await fsp.chmod(temporary, 0o600);
    await fsp.link(temporary, evidence);
  } finally { await fsp.rm(temporary, { force: true }); }
  return evidence;
}

function receiptPathFor(targetRoot: string, migrationId: string): string {
  return path.join(targetRoot, '.cogseed-migration', `${migrationId}.sqlite.json`);
}

async function readReceipt(targetRoot: string, migrationId: string): Promise<LegacySqliteReceipt | null> {
  try {
    const raw = JSON.parse(await fsp.readFile(receiptPathFor(targetRoot, migrationId), 'utf8')) as LegacySqliteReceipt;
    return raw?.schemaVersion === 1 && raw.migrationId === migrationId ? raw : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new AccountMigrationError('E_SQLITE_RECEIPT_CORRUPT');
  }
}

async function readAnyReceiptForDb(targetRoot: string, dbPath: string): Promise<LegacySqliteReceipt | null> {
  const dir = path.join(targetRoot, '.cogseed-migration');
  let names: string[];
  try { names = await fsp.readdir(dir); } catch { return null; }
  for (const name of names.filter(entry => entry.endsWith('.sqlite.json'))) {
    try {
      const raw = JSON.parse(await fsp.readFile(path.join(dir, name), 'utf8')) as LegacySqliteReceipt;
      if (raw?.schemaVersion === 1 && raw.source?.dbPath === dbPath) return raw;
    } catch { /* skip corrupt receipt; preview can replace it */ }
  }
  return null;
}

async function sqliteScope(scope: AccountMigrationScope, sourceDigestValue: string): Promise<AccountMigrationScope> {
  const migrationId = `legacy-sqlite-${hashText(JSON.stringify([scope.userId, sourceDigestValue])).slice(0, 32)}`;
  return {
    ...scope,
    migrationId,
    sourceGeneration: `legacy-sqlite-v5:${sourceDigestValue.slice(0, 16)}`,
    sourceRoot: stageRootFor(migrationId),
  };
}

function domainReceipt(pending: LegacySqliteReceipt['pendingRows'], mapped: Record<string, number>): LegacySqliteReceipt['domains'] {
  const domains = [
    { domain: 'agents', sourceTables: ['bots', 'bot_shelf'], notes: ['agent-enabled-not-equivalent', 'legacy-system-prompt-preserved-as-unknown-field'] },
    { domain: 'spaces', sourceTables: ['spaces'], notes: [] },
    { domain: 'conversations', sourceTables: ['conversations', 'messages'], notes: ['project-conversations-pending', 'message-recipient-unknown-when-metadata-absent'] },
    { domain: 'rules', sourceTables: ['rules'], notes: ['rule-asset-must-exist-in-knowledge-projection'] },
    { domain: 'routines', sourceTables: ['routines', 'routine_runs'], notes: ['recorded-time-derived-from-planned-time', 'paused-mapped-to-disabled', 'next-at-not-equivalent'] },
    { domain: 'knowledge', sourceTables: ['knowledge_items', 'knowledge_versions'], notes: ['legacy-ability-asset-compatibility-projection', 'lifecycle-and-maturity-marked-unverified', 'candidate-and-review-identity-absent'] },
  ];
  return domains.map(domain => {
    const rows = pending.filter(row => domain.sourceTables.includes(row.table));
    return { ...domain, mapped: mapped[domain.domain] ?? 0, pending: rows.length, notes: domain.notes };
  });
}

async function buildReceipt(
  scope: AccountMigrationScope,
  snapshotPath: string,
  source: Awaited<ReturnType<typeof sourceDigest>> & { size: number },
  schemaVersion: number,
  journalMode: string,
  fileScope: AccountMigrationScope,
  journal: AccountMigrationJournal,
  stageMeta: StageMeta,
  evidencePath: string,
  now: string,
): Promise<LegacySqliteReceipt> {
  const tables = tableCounts(snapshotPath);
  const unsupportedTables = tables.filter(table => table.status === 'unsupported' && table.rows > 0)
    .map(table => ({ name: table.name, rows: table.rows, reason: table.reason! }));
  return {
    schemaVersion: 1,
    source: {
      dbPath: path.join(scope.sourceRoot, scope.userId, 'cloud', 'state.db'),
      generation: 'legacy-sqlite-v5', schemaVersion, journalMode,
      walPresent: source.walPresent, walBytes: source.walBytes,
      dbSha256: source.dbSha256, walSha256: source.walSha256,
      snapshotSha256: await hashFile(snapshotPath) ?? '',
      digest: source.digest, size: source.size,
    },
    migrationId: fileScope.migrationId,
    stageRoot: fileScope.sourceRoot,
    sourceGeneration: fileScope.sourceGeneration,
    evidencePath,
    domains: domainReceipt(stageMeta.pending, stageMeta.mapped),
    tables,
    pendingRows: stageMeta.pending,
    pendingCount: stageMeta.pending.length,
    lossyNotes: [...new Set(stageMeta.lossy)],
    unsupportedTables,
    journalComplete: journal.complete,
    mode: 'full',
    createdAt: now,
    updatedAt: now,
  };
}

async function preparePreview(options: LegacySqlitePreviewOptions): Promise<{
  fileScope: AccountMigrationScope; snapshotPath: string; tempDir: string; source: Awaited<ReturnType<typeof sourceDigest>> & { size: number };
  schemaVersion: number; journalMode: string; now: string;
}> {
  const captured = await captureSnapshot(options.scope, options.authorizedSourceRoot);
  const fileScope = await sqliteScope(options.scope, captured.snapshotSha256);
  const now = options.now ?? new Date().toISOString();
  const meta = await buildStage(captured.snapshotPath, fileScope.sourceRoot, options.scope.userId);
  await fsp.writeFile(path.join(captured.tempDir, 'stage-meta.json'), JSON.stringify(meta));
  const stat = await fsp.stat(captured.snapshotPath);
  return { fileScope, snapshotPath: captured.snapshotPath, tempDir: captured.tempDir, source: { ...captured.source, digest: captured.snapshotSha256, size: stat.size }, schemaVersion: captured.schemaVersion, journalMode: captured.journalMode, now };
}

async function finishPreview(
  options: LegacySqlitePreviewOptions,
  prepared: Awaited<ReturnType<typeof preparePreview>>,
): Promise<LegacySqliteResult> {
  const journal = await previewAccountMigrationFiles({
    scope: prepared.fileScope,
    authorizedSourceRoot: prepared.fileScope.sourceRoot,
    authorizedTargetRoot: options.authorizedTargetRoot,
    ...(options.reset ? { reset: true } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  const stageMeta = JSON.parse(await fsp.readFile(path.join(prepared.tempDir, 'stage-meta.json'), 'utf8')) as StageMeta;
  const evidencePath = await ensureTargetEvidence(options.authorizedTargetRoot, prepared.fileScope.migrationId, prepared.snapshotPath, prepared.source.digest);
  const receipt = await buildReceipt(options.scope, prepared.snapshotPath, prepared.source, prepared.schemaVersion,
    prepared.journalMode, prepared.fileScope, journal, stageMeta, evidencePath, prepared.now);
  await writeJson(receiptPathFor(options.authorizedTargetRoot, prepared.fileScope.migrationId), receipt);
  await fsp.rm(prepared.tempDir, { recursive: true, force: true });
  return {
    journal, receipt,
    journalPath: accountMigrationJournalPath(prepared.fileScope),
    receiptPath: receiptPathFor(options.authorizedTargetRoot, prepared.fileScope.migrationId),
    evidencePath,
  };
}

export async function previewLegacySqliteMigration(options: LegacySqlitePreviewOptions): Promise<LegacySqliteResult> {
  sqliteTargetRoot(options);
  const prepared = await preparePreview(options);
  try { return await finishPreview(options, prepared); }
  catch (error) { await fsp.rm(prepared.tempDir, { recursive: true, force: true }).catch(() => {}); throw error; }
}

async function receiveExisting(options: LegacySqlitePreviewOptions): Promise<{ fileScope: AccountMigrationScope; receipt: LegacySqliteReceipt }> {
  const captured = await captureSnapshot(options.scope, options.authorizedSourceRoot);
  try {
    const fileScope = await sqliteScope(options.scope, captured.snapshotSha256);
    const receipt = await readReceipt(options.authorizedTargetRoot, fileScope.migrationId);
    if (!receipt) {
      const prior = await readAnyReceiptForDb(options.authorizedTargetRoot, path.join(options.scope.sourceRoot, options.scope.userId, 'cloud', 'state.db'));
      if (prior) throw new AccountMigrationError('E_SQLITE_SOURCE_CHANGED', 'state.db changed after the preview');
      throw new AccountMigrationError('E_SQLITE_PREVIEW_MISSING', 'Run the SQLite preview first.');
    }
    if (receipt.source.digest !== captured.snapshotSha256) throw new AccountMigrationError('E_SQLITE_SOURCE_CHANGED');
    await buildStage(captured.snapshotPath, fileScope.sourceRoot, options.scope.userId);
    return { fileScope, receipt };
  } finally {
    await fsp.rm(captured.tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function publishStagedOntologyFiles(
  stageRoot: string,
  targetRoot: string,
  uid: string,
): Promise<{ complete: boolean; targetFiles: Array<{ targetRelPath: string; sha256: string }> }> {
  const stagedFiles = await walkStageFiles(stageRoot, uid);
  const accountRoot = path.join(targetRoot, uid);
  const targetFiles: Array<{ targetRelPath: string; sha256: string }> = [];
  let complete = true;
  const rels = [...stagedFiles.keys()]
    .filter((rel) => STAGED_ONTOLOGY_MD_REL.test(rel))
    .sort((a, b) => a.localeCompare(b));
  for (const rel of rels) {
    const bytes = stagedFiles.get(rel)!;
    const target = path.join(accountRoot, rel);
    await assertSafeTargetPath(targetRoot, target);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await assertSafeTargetPath(targetRoot, target);
    const stagedDigest = createHash('sha256').update(bytes).digest('hex');
    await writeNewTarget(target, bytes);
    await assertSafeTargetPath(targetRoot, target);
    const actualDigest = await hashFile(target);
    if (actualDigest === stagedDigest) {
      targetFiles.push({ targetRelPath: rel, sha256: actualDigest });
    } else {
      complete = false;
    }
  }
  return { complete, targetFiles };
}

export async function importLegacySqliteMigration(options: LegacySqlitePreviewOptions): Promise<LegacySqliteResult> {
  sqliteTargetRoot(options);
  const existing = await receiveExisting(options);
  const receipts = await readReceipt(options.authorizedTargetRoot, existing.fileScope.migrationId);
  if (!receipts) throw new AccountMigrationError('E_SQLITE_PREVIEW_MISSING', 'Run the SQLite preview first.');
  const journalBefore = await readAccountMigrationJournal(existing.fileScope, existing.fileScope.sourceRoot, options.authorizedTargetRoot);
  if (!journalBefore) throw new AccountMigrationError('E_SQLITE_PREVIEW_MISSING', 'Run the SQLite preview first.');
  if (journalBefore.phase === 'verify' && journalBefore.complete && receipts.journalComplete) {
    return { journal: journalBefore, receipt: receipts, journalPath: accountMigrationJournalPath(existing.fileScope), receiptPath: receiptPathFor(options.authorizedTargetRoot, existing.fileScope.migrationId), evidencePath: receipts.evidencePath };
  }
  if (journalBefore.phase === 'write') await retryAccountMigrationFiles({ scope: existing.fileScope, authorizedSourceRoot: existing.fileScope.sourceRoot, authorizedTargetRoot: options.authorizedTargetRoot });
  const journal = await importAccountMigrationFiles({ scope: existing.fileScope, authorizedSourceRoot: existing.fileScope.sourceRoot, authorizedTargetRoot: options.authorizedTargetRoot });
  const ontologyPublish = await publishStagedOntologyFiles(existing.fileScope.sourceRoot, options.authorizedTargetRoot, options.scope.userId);
  const targetFiles: Array<{ targetRelPath: string; sha256: string }> = [];
  for (const entry of journal.entries) {
    if (entry.status !== 'written' && entry.status !== 'skipped') continue;
    const digest = await hashFile(path.join(options.authorizedTargetRoot, options.scope.userId, entry.targetRelPath));
    if (digest) targetFiles.push({ targetRelPath: entry.targetRelPath, sha256: digest });
  }
  for (const file of ontologyPublish.targetFiles) {
    if (!targetFiles.some((row) => row.targetRelPath === file.targetRelPath)) targetFiles.push(file);
  }
  const receipt = {
    ...receipts,
    journalComplete: journal.complete && ontologyPublish.complete,
    targetFiles,
    updatedAt: new Date().toISOString(),
  };
  await writeJson(receiptPathFor(options.authorizedTargetRoot, existing.fileScope.migrationId), receipt);
  return {
    journal, receipt,
    journalPath: accountMigrationJournalPath(existing.fileScope),
    receiptPath: receiptPathFor(options.authorizedTargetRoot, existing.fileScope.migrationId),
    evidencePath: receipt.evidencePath,
  };
}

export async function retryLegacySqliteMigration(options: LegacySqlitePreviewOptions): Promise<LegacySqliteResult> {
  return importLegacySqliteMigration(options);
}

async function allReceiptsForDb(targetRoot: string, dbPath: string): Promise<LegacySqliteReceipt[]> {
  const dir = path.join(targetRoot, '.cogseed-migration');
  let names: string[];
  try { names = await fsp.readdir(dir); } catch { return []; }
  const out: LegacySqliteReceipt[] = [];
  for (const name of names.filter(entry => /^legacy-sqlite-[a-f0-9]{32}\.sqlite\.json$/.test(entry))) {
    try {
      const file = path.join(dir, name);
      await assertSafeTargetPath(targetRoot, file);
      const raw = JSON.parse(await fsp.readFile(file, 'utf8')) as LegacySqliteReceipt;
      const id = name.slice(0, -'.sqlite.json'.length);
      const evidencePath = path.join(dir, `${id}.source.db`);
      if (raw?.schemaVersion !== 1 || raw.migrationId !== id || raw.source?.dbPath !== dbPath
        || raw.evidencePath !== evidencePath || !Array.isArray(raw.targetFiles)
        || raw.targetFiles.some(row => !/^(cloud|local)(\/[A-Za-z0-9_.-]+)+$/.test(row.targetRelPath)
          || row.targetRelPath.split('/').some(part => part === '.' || part === '..')
          || !/^[a-f0-9]{64}$/.test(row.sha256))) continue;
      await assertSafeTargetPath(targetRoot, evidencePath);
      if (await hashFile(evidencePath) === raw.source.snapshotSha256) out.push(raw);
    } catch { /* ignore corrupt receipt */ }
  }
  return out.sort((a, b) => String(b.updatedAt ?? b.createdAt).localeCompare(String(a.updatedAt ?? a.createdAt)));
}

async function walkStageFiles(stageRoot: string, uid: string): Promise<Map<string, Buffer>> {
  const root = path.join(stageRoot, uid);
  const out = new Map<string, Buffer>();
  const walk = async (dir: string, rel = ''): Promise<void> => {
    let entries: import('node:fs').Dirent[];
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), next);
      else if (entry.isFile()) out.set(next, await fsp.readFile(path.join(dir, entry.name)));
    }
  };
  await walk(root);
  return out;
}

function jsonlKey(raw: string): string {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (typeof value?.routineId === 'string') {
      return `${value.routineId}\u0000${String(value.plannedAtUtc ?? value.runKey ?? '')}`;
    }
    if (typeof value?.id === 'string') return value.id;
  } catch { /* keep raw identity */ }
  return raw;
}

function mergeJsonl(targetText: string, aText: string, bText: string): {
  text: string; changed: boolean; conflicts: string[]; deleted: string[]; added: number; updated: number;
} {
  const targetLines = targetText.split('\n').filter(line => line.trim());
  const aLines = aText.split('\n').filter(line => line.trim());
  const bLines = bText.split('\n').filter(line => line.trim());
  const a = new Map(aLines.map(line => [jsonlKey(line), line]));
  const b = new Map(bLines.map(line => [jsonlKey(line), line]));
  const conflicts: string[] = [];
  const deleted: string[] = [];
  const seen = new Set<string>();
  let changed = false;
  let added = 0;
  let updated = 0;
  const out: string[] = [];
  for (const line of targetLines) {
    const key = jsonlKey(line);
    seen.add(key);
    const av = a.get(key);
    const bv = b.get(key);
    if (av === undefined && bv === undefined) { out.push(line); continue; }
    if (av !== undefined && bv === undefined) { out.push(line); deleted.push(key); continue; }
    if (av === undefined && bv !== undefined) {
      if (line === bv) { out.push(line); continue; }
      conflicts.push(key);
      out.push(line);
      continue;
    }
    if (av === bv) { out.push(line); continue; }
    if (line === av) { out.push(bv!); changed = true; updated += 1; continue; }
    if (line === bv) { out.push(line); continue; }
    conflicts.push(key);
    out.push(line);
  }
  for (const [key, bv] of b) {
    if (seen.has(key)) continue;
    if (!a.has(key)) { out.push(bv); seen.add(key); changed = true; added += 1; continue; }
    if (a.get(key) !== bv) { conflicts.push(key); deleted.push(key); }
  }
  return { text: out.length ? `${out.join('\n')}\n` : '', changed, conflicts, deleted, added, updated };
}

function mergeIndexRows(targetText: string, aText: string, bText: string): {
  text: string; changed: boolean; conflicts: string[]; deleted: string[]; added: number; updated: number;
} {
  const parse = (text: string): { shape: 'array'|'items'; rows: Array<Record<string, unknown>> } | null => {
    try {
      const raw = JSON.parse(text) as unknown;
      if (Array.isArray(raw)) return { shape: 'array', rows: raw.filter((row): row is Record<string, unknown> => Boolean(row && typeof row === 'object' && !Array.isArray(row))) };
      if (raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown }).items)) {
        return { shape: 'items', rows: (raw as { items: unknown[] }).items.filter((row): row is Record<string, unknown> => Boolean(row && typeof row === 'object' && !Array.isArray(row))) };
      }
      return null;
    } catch { return null; }
  };
  const target = parse(targetText);
  const a = parse(aText);
  const b = parse(bText);
  if (!target || !a || !b) return { text: targetText, changed: false, conflicts: ['index-shape'], deleted: [], added: 0, updated: 0 };
  const keyOf = (row: Record<string, unknown>) => typeof row.conversation_id === 'string' ? row.conversation_id : JSON.stringify(row);
  const aMap = new Map(a.rows.map(row => [keyOf(row), JSON.stringify(row)]));
  const bMap = new Map(b.rows.map(row => [keyOf(row), JSON.stringify(row)]));
  const conflicts: string[] = [];
  const deleted: string[] = [];
  const seen = new Set<string>();
  let changed = false;
  let added = 0;
  let updated = 0;
  const out: Array<Record<string, unknown>> = [];
  for (const row of target.rows) {
    const key = keyOf(row);
    seen.add(key);
    const raw = JSON.stringify(row);
    const av = aMap.get(key);
    const bv = bMap.get(key);
    if (av === undefined && bv === undefined) { out.push(row); continue; }
    if (av !== undefined && bv === undefined) { out.push(row); deleted.push(key); continue; }
    if (av === undefined && bv !== undefined) {
      if (raw === bv) { out.push(row); continue; }
      conflicts.push(key);
      out.push(row);
      continue;
    }
    if (av === bv) { out.push(row); continue; }
    if (raw === av) { out.push(JSON.parse(bv!) as Record<string, unknown>); changed = true; updated += 1; continue; }
    if (raw === bv) { out.push(row); continue; }
    conflicts.push(key);
    out.push(row);
  }
  for (const [key, raw] of bMap) {
    if (seen.has(key)) continue;
    if (!aMap.has(key)) { out.push(JSON.parse(raw) as Record<string, unknown>); added += 1; changed = true; continue; }
    if (aMap.get(key) !== raw) { conflicts.push(key); deleted.push(key); }
  }
  return {
    text: `${JSON.stringify(target.shape === 'items' ? { items: out } : out, null, 2)}\n`,
    changed, conflicts, deleted, added, updated,
  };
}

async function writeNewTarget(target: string, bytes: Buffer): Promise<'written' | 'exists'> {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fsp.writeFile(temp, bytes, { flag: 'wx' });
    try { await fsp.link(temp, target); return 'written'; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'exists';
      throw error;
    }
  } finally { await fsp.rm(temp, { force: true }).catch(() => {}); }
}

async function replaceTargetUnchanged(root: string, target: string, expected: string, bytes: Buffer): Promise<boolean> {
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fsp.writeFile(temporary, bytes, { flag: 'wx' });
    await assertSafeTargetPath(root, target);
    if (await hashFile(target) !== expected) return false;
    await fsp.rename(temporary, target);
    return true;
  } finally { await fsp.rm(temporary, { force: true }).catch(() => {}); }
}

export interface LegacySqliteIncrementResult {
  receipt: LegacySqliteReceipt;
  changes: NonNullable<LegacySqliteReceipt['changes']>;
  conflicts: number;
  sourceDeletions: number;
}

export async function incrementLegacySqliteMigration(options: LegacySqlitePreviewOptions): Promise<LegacySqliteIncrementResult> {
  const targetRoot = sqliteTargetRoot(options);
  const dbPath = path.join(options.scope.sourceRoot, options.scope.userId, 'cloud', 'state.db');
  const receipts = await allReceiptsForDb(targetRoot, dbPath);
  const base = receipts.find(receipt => receipt.targetFiles?.length
    && (receipt.journalComplete === true || (receipt.mode === 'increment' && receipt.incrementComplete === true)));
  if (!base) throw new AccountMigrationError('E_SQLITE_PREVIEW_MISSING', 'A complete first-generation SQLite migration is required before an increment.');
  const captured = await captureSnapshot(options.scope, options.authorizedSourceRoot);
  try {
    if (captured.snapshotSha256 === base.source.digest) {
      return { receipt: base, changes: [], conflicts: 0, sourceDeletions: 0 };
    }
    const newMigrationId = `legacy-sqlite-${hashText(JSON.stringify([options.scope.userId, captured.snapshotSha256])).slice(0, 32)}`;
    const stageA = path.join(captured.tempDir, 'base');
    const stageB = path.join(captured.tempDir, 'increment');
    await buildStage(base.evidencePath, stageA, options.scope.userId);
    const metaB = await buildStage(captured.snapshotPath, stageB, options.scope.userId);
    const aFiles = await walkStageFiles(stageA, options.scope.userId);
    const bFiles = await walkStageFiles(stageB, options.scope.userId);
    const expectedByPath = new Map((base.targetFiles ?? []).map(row => [row.targetRelPath, row.sha256]));
    const accountRoot = path.join(targetRoot, options.scope.userId);
    const changes: NonNullable<LegacySqliteReceipt['changes']> = [];
    let conflicts = 0;
    let sourceDeletions = 0;
    for (const [rel, bytes] of bFiles) {
      const target = path.join(accountRoot, rel);
      await assertSafeTargetPath(targetRoot, target);
      const bDigest = hashText(bytes.toString('utf8'));
      const aBytes = aFiles.get(rel);
      const aDigest = aBytes ? hashText(aBytes.toString('utf8')) : null;
      const currentDigest = await hashFile(target);
      const expected = expectedByPath.get(rel) ?? null;
      if (aDigest === bDigest) {
        if (currentDigest && expected && currentDigest !== expected) changes.push({ targetRelPath: rel, status: 'target-changed' });
        else changes.push({ targetRelPath: rel, status: 'unchanged' });
        continue;
      }
      if (aBytes === undefined) {
        if (!currentDigest) {
          const result = await writeNewTarget(target, bytes);
          changes.push({ targetRelPath: rel, status: result === 'written' ? 'added' : currentDigest ? 'unchanged' : 'target-conflict' });
          if (result !== 'written') conflicts += 1;
        } else if (currentDigest === bDigest) changes.push({ targetRelPath: rel, status: 'unchanged' });
        else { changes.push({ targetRelPath: rel, status: 'target-conflict', detail: 'target-exists' }); conflicts += 1; }
        continue;
      }
      if (!currentDigest) { changes.push({ targetRelPath: rel, status: 'target-deleted' }); conflicts += 1; continue; }
      if (currentDigest === bDigest) { changes.push({ targetRelPath: rel, status: 'unchanged' }); continue; }
      const mergeable = rel.endsWith('.jsonl') || path.posix.basename(rel) === '_index.json';
      if (expected && currentDigest === expected && !mergeable) {
        const ok = await replaceTargetUnchanged(targetRoot, target, expected, bytes);
        if (ok) changes.push({ targetRelPath: rel, status: 'updated' });
        else { changes.push({ targetRelPath: rel, status: 'target-conflict', detail: 'target-changed-during-write' }); conflicts += 1; }
        continue;
      }
      const targetText = await fsp.readFile(target, 'utf8');
      const aText = aBytes.toString('utf8');
      if (rel.endsWith('.jsonl')) {
        const merged = mergeJsonl(targetText, aText, bytes.toString('utf8'));
        if (merged.conflicts.length) { changes.push({ targetRelPath: rel, status: 'target-conflict', detail: `rows:${merged.conflicts.slice(0, 8).join(',')}` }); conflicts += 1; continue; }
        if (merged.deleted.length) {
          sourceDeletions += merged.deleted.length;
          changes.push({ targetRelPath: rel, status: 'deleted-in-source', detail: `rows:${merged.deleted.slice(0, 8).join(',')}` });
        }
        if (merged.changed) {
          if (await replaceTargetUnchanged(targetRoot, target, currentDigest, Buffer.from(merged.text))) {
            changes.push({ targetRelPath: rel, status: 'updated', detail: `added:${merged.added},updated:${merged.updated}` });
          } else { changes.push({ targetRelPath: rel, status: 'target-conflict', detail: 'target-changed-during-write' }); conflicts += 1; }
        } else if (!merged.deleted.length) changes.push({ targetRelPath: rel, status: 'target-changed' });
      } else if (path.posix.basename(rel) === '_index.json') {
        const merged = mergeIndexRows(targetText, aText, bytes.toString('utf8'));
        if (merged.conflicts.length) { changes.push({ targetRelPath: rel, status: 'target-conflict', detail: `rows:${merged.conflicts.slice(0, 8).join(',')}` }); conflicts += 1; continue; }
        if (merged.deleted.length) {
          sourceDeletions += merged.deleted.length;
          changes.push({ targetRelPath: rel, status: 'deleted-in-source', detail: `rows:${merged.deleted.slice(0, 8).join(',')}` });
        }
        if (merged.changed) {
          if (await replaceTargetUnchanged(targetRoot, target, currentDigest, Buffer.from(merged.text))) {
            changes.push({ targetRelPath: rel, status: 'updated', detail: `added:${merged.added},updated:${merged.updated}` });
          } else { changes.push({ targetRelPath: rel, status: 'target-conflict', detail: 'target-changed-during-write' }); conflicts += 1; }
        } else if (!merged.deleted.length) changes.push({ targetRelPath: rel, status: 'target-changed' });
      } else {
        changes.push({ targetRelPath: rel, status: 'target-conflict', detail: 'target-changed' });
        conflicts += 1;
      }
    }
    for (const rel of aFiles.keys()) {
      if (bFiles.has(rel)) continue;
      sourceDeletions += 1;
      changes.push({ targetRelPath: rel, status: 'deleted-in-source' });
    }
    for (const rel of bFiles.keys()) {
      if (expectedByPath.has(rel) || aFiles.has(rel)) continue;
      const digest = await hashFile(path.join(accountRoot, rel));
      if (digest) expectedByPath.set(rel, digest);
    }
    for (const [rel] of aFiles) {
      const digest = await hashFile(path.join(accountRoot, rel));
      if (digest && !expectedByPath.has(rel)) expectedByPath.set(rel, digest);
    }
    for (const [rel] of bFiles) {
      const digest = await hashFile(path.join(accountRoot, rel));
      if (digest) expectedByPath.set(rel, digest);
    }
    const evidencePath = await ensureTargetEvidence(options.authorizedTargetRoot, newMigrationId, captured.snapshotPath, captured.snapshotSha256);
    const stat = await fsp.stat(captured.snapshotPath);
    const receipt: LegacySqliteReceipt = {
      schemaVersion: 1,
      source: {
        dbPath, generation: 'legacy-sqlite-v5', schemaVersion: captured.schemaVersion,
        journalMode: captured.journalMode, walPresent: captured.source.walPresent, walBytes: captured.source.walBytes,
        dbSha256: captured.source.dbSha256, walSha256: captured.source.walSha256,
        snapshotSha256: captured.snapshotSha256, digest: captured.snapshotSha256, size: stat.size,
      },
      migrationId: newMigrationId, stageRoot: stageB,
      sourceGeneration: `legacy-sqlite-v5:${captured.snapshotSha256.slice(0, 16)}`,
      evidencePath,
      domains: domainReceipt(metaB.pending, metaB.mapped),
      tables: tableCounts(captured.snapshotPath),
      pendingRows: metaB.pending,
      pendingCount: metaB.pending.length,
      lossyNotes: [...new Set(metaB.lossy)],
      unsupportedTables: tableCounts(captured.snapshotPath).filter(table => table.status === 'unsupported' && table.rows > 0)
        .map(table => ({ name: table.name, rows: table.rows, reason: table.reason! })),
      journalComplete: false,
      mode: 'increment',
      base: { migrationId: base.migrationId, sourceDigest: base.source.digest, receiptPath: receiptPathFor(options.authorizedTargetRoot, base.migrationId) },
      targetFiles: [...expectedByPath].sort(([left], [right]) => left.localeCompare(right)).map(([targetRelPath, sha256]) => ({ targetRelPath, sha256 })),
      changes,
      incrementComplete: conflicts === 0 && sourceDeletions === 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await writeJson(receiptPathFor(options.authorizedTargetRoot, newMigrationId), receipt);
    return { receipt, changes, conflicts, sourceDeletions };
  } finally {
    await fsp.rm(captured.tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export interface LegacySqliteRollbackOptions {
  scope: AccountMigrationScope;
  authorizedSourceRoot: string;
  authorizedTargetRoot: string;
  rollbackRoot: string;
}

export interface LegacySqliteRollbackResult {
  rollbackPath: string;
  rollbackSha256: string;
  handoffPath: string;
  sourceMigrationId: string;
  sourceSnapshot: string;
  changedTargetFiles: Array<{ targetRelPath: string; change: 'changed' | 'added' | 'missing'; messageIds?: { added: string[]; missing: string[] } }>;
  unsupportedTables: Array<{ name: string; rows: number; reason: string }>;
  oldDbReadback: { bots: number; spaces: number; conversations: number; messages: number; rules: number; routines: number; knowledgeItems: number };
}

function legacyTableCounts(dbPath: string): LegacySqliteRollbackResult['oldDbReadback'] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma('query_only = ON');
    const count = (table: string) => {
      try { return Number((db.prepare(`SELECT count(*) AS n FROM ${JSON.stringify(table)}`).get() as { n: number }).n); }
      catch { return 0; }
    };
    return {
      bots: count('bots'), spaces: count('spaces'), conversations: count('conversations'),
      messages: count('messages'), rules: count('rules'), routines: count('routines'),
      knowledgeItems: count('knowledge_items'),
    };
  } finally { db.close(); }
}

export async function rollbackLegacySqliteMigration(options: LegacySqliteRollbackOptions): Promise<LegacySqliteRollbackResult> {
  const targetRoot = sqliteTargetRoot(options);
  const dbPath = path.join(options.scope.sourceRoot, options.scope.userId, 'cloud', 'state.db');
  const receipts = await allReceiptsForDb(targetRoot, dbPath);
  const base = receipts.find(receipt => receipt.targetFiles?.length
    && (receipt.journalComplete === true || receipt.incrementComplete === true));
  if (!base) throw new AccountMigrationError('E_SQLITE_PREVIEW_MISSING', 'No complete SQLite generation is available for rollback.');
  const rollbackRoot = canonicalizePath(options.rollbackRoot);
  const targetReal = canonicalizePath(targetRoot);
  const sourceRoot = canonicalizePath(options.authorizedSourceRoot);
  if (within(sourceRoot, rollbackRoot) || within(targetReal, rollbackRoot) || within(rollbackRoot, targetReal) || within(rollbackRoot, sourceRoot)) {
    throw new AccountMigrationError('E_SQLITE_ROLLBACK_NOT_ISOLATED');
  }
  const existing = await statOrNull(rollbackRoot);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) throw new AccountMigrationError('E_SQLITE_ROLLBACK_NOT_ISOLATED');
    if ((await fsp.readdir(rollbackRoot)).length) throw new AccountMigrationError('E_SQLITE_ROLLBACK_NOT_EMPTY');
  } else await fsp.mkdir(rollbackRoot, { recursive: true });
  const validationDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cogseed-sqlite-rollback-'));
  let expected: Map<string, Buffer>;
  try {
    const stage = path.join(validationDir, 'snapshot');
    await buildStage(base.evidencePath, stage, options.scope.userId);
    expected = await walkStageFiles(stage, options.scope.userId);
  } finally { await fsp.rm(validationDir, { recursive: true, force: true }); }
  const changedTargetFiles: LegacySqliteRollbackResult['changedTargetFiles'] = [];
  for (const [rel, sourceBytes] of expected) {
    const file = path.join(targetRoot, options.scope.userId, rel);
    await assertSafeTargetPath(targetRoot, file);
    const digest = await hashFile(file);
    if (!digest) changedTargetFiles.push({ targetRelPath: rel, change: 'missing' });
    else if (digest !== hashText(sourceBytes.toString('utf8'))) {
      const detail = rel.endsWith('.jsonl')
        ? await compareJsonlToSnapshot(base.evidencePath, rel, file) : undefined;
      changedTargetFiles.push({ targetRelPath: rel, change: 'changed', ...(detail ? { messageIds: detail } : {}) });
    }
  }
  for (const dir of ['cloud/agents', 'cloud/spaces', 'cloud/chats', 'cloud/auto_tasks', 'cloud/personal_bot', 'cloud/recall', 'cloud/ontology', 'cloud/contexts', 'cloud/discover', 'local/personal_bot']) {
    const directory = path.join(targetRoot, options.scope.userId, dir);
    await assertSafeTargetPath(targetRoot, path.join(directory, '.rollback-dir-probe'));
    for (const rel of await listTargetFiles(directory, dir)) {
      if (!expected.has(rel)) changedTargetFiles.push({ targetRelPath: rel, change: 'added' });
    }
  }
  const rollbackPath = path.join(rollbackRoot, 'state.db');
  const temporary = `${rollbackPath}.${process.pid}.tmp`;
  let rollbackSha256: string;
  let oldDbReadback: ReturnType<typeof legacyTableCounts>;
  try {
    await fsp.copyFile(base.evidencePath, temporary, constants.COPYFILE_EXCL);
    await fsp.chmod(temporary, 0o600);
    rollbackSha256 = await hashFile(temporary) ?? '';
    if (rollbackSha256 !== base.source.snapshotSha256) throw new AccountMigrationError('E_SQLITE_ROLLBACK_DIGEST');
    oldDbReadback = legacyTableCounts(temporary);
    await fsp.link(temporary, rollbackPath);
  } finally { await fsp.rm(temporary, { force: true }); }
  const handoffPath = path.join(rollbackRoot, 'handoff.json');
  const handoff = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    sourceMigrationId: base.migrationId,
    sourceSnapshot: base.evidencePath,
    rollbackPath,
    rollbackSha256,
    targetRoot,
    oldDbReadback,
    changedTargetFiles,
    unsupportedTables: base.unsupportedTables,
    note: 'The rollback copy is the original v5 SQLite snapshot. Changes after that generation remain only in the target and are listed here; they are not written into the old DB automatically.',
  };
  await writeJson(handoffPath, handoff);
  return { rollbackPath, rollbackSha256, handoffPath, sourceMigrationId: base.migrationId, sourceSnapshot: base.evidencePath, changedTargetFiles, unsupportedTables: base.unsupportedTables, oldDbReadback };
}

async function compareJsonlToSnapshot(dbPath: string, rel: string, targetFile: string): Promise<{ added: string[]; missing: string[] }> {
  const match = /^cloud\/(?:spaces\/[^/]+\/)?chats\/([^/]+)\.jsonl$/.exec(rel);
  if (!match) return { added: [], missing: [] };
  const cid = match[1];
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  let oldIds: string[] = [];
  try {
    db.pragma('query_only = ON');
    oldIds = (db.prepare('SELECT id FROM messages WHERE conversation_id=?').all(cid) as Array<{ id: string }>).map(row => row.id);
  } finally { db.close(); }
  const targetIds: string[] = [];
  try {
    for (const line of (await fsp.readFile(targetFile, 'utf8')).split('\n')) {
      if (!line.trim()) continue;
      try { const id = JSON.parse(line)?.id; if (typeof id === 'string') targetIds.push(id); } catch { /* ignore damaged target line */ }
    }
  } catch { return { added: [], missing: oldIds }; }
  const targetSet = new Set(targetIds);
  const oldSet = new Set(oldIds);
  return { added: targetIds.filter(id => !oldSet.has(id)), missing: oldIds.filter(id => !targetSet.has(id)) };
}

async function listTargetFiles(dir: string, relBase: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (current: string, rel: string): Promise<void> => {
    let entries: import('node:fs').Dirent[];
    try { entries = await fsp.readdir(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(current, entry.name), nextRel);
      else if (entry.isFile() && !entry.name.startsWith('.')) out.push(nextRel);
    }
  };
  await walk(dir, relBase);
  return out;
}

export function hasLegacySqliteSource(sourceRoot: string, userId: string): Promise<boolean> {
  return statOrNull(path.join(sourceRoot, userId, 'cloud', 'state.db')).then(stat => Boolean(stat?.isFile() && !stat.isSymbolicLink()));
}
