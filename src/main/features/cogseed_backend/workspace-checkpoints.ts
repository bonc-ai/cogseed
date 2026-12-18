/** Local workspace checkpoints for an owned BOT conversation. A checkpoint
 * never changes the selected workspace or runtime transcript. Restore requires
 * a current diff hash, a quiescent execution host and a durable safety image. */
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { TextDecoder } from 'node:util';
import { WS_ROOT, cogseedAgentLocalRoot, spaceWorkspaceDir } from '../../paths';
import { safeId } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { canonicalizePath, isPathAllowed, isSystemTmpDir } from '../../util/path-sandbox';
import { decryptLocalSecret, encryptLocalSecret } from '../../util/local-secret-store';
import { captureSessionAccountGuard } from '../session-account';
import { captureConversationSourceScopeGuard, getConversationMessageSourceSnapshot, getConversationSourceSnapshot } from '../chats';
import { resolveReceptionWorkspaceReadOnly } from '../group_chat/conv_workspace';
import { validatePersonalBotSpace } from '../personal_bot';
import { withCogSeedConversationAdmission } from './conversation-operation-guard';

const maxEntries = 2_000;
const maxFileBytes = 8 * 1024 * 1024;
const maxTreeBytes = 32 * 1024 * 1024;
const maxRecordBytes = 64 * 1024 * 1024;
const maxPatchBytes = 256 * 1024;
const shaFormat = /^[a-f0-9]{64}$/;
const checkpointIdFormat = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const excluded = new Set(['.git', 'node_modules', 'dist', '.build', '.ssh', '.aws', '.gnupg', '.npmrc', '.netrc', '.ds_store']);
const restorePrefix = '.cogseed-checkpoint-';

export interface WorkspaceCheckpoint {
  checkpointId: string;
  cid: string;
  label: string;
  treeHash: string;
  changedFiles: number;
  createdAt: string;
  historyAnchor?: { messageId: string; frontier?: { bytes: number; sha256: string } };
}

interface Entry { name: string; mode: number; hash: string; content: Buffer }
interface StoredCheckpoint {
  schemaVersion: 1;
  checkpoint: WorkspaceCheckpoint;
  requestId?: string;
  sealedSha256: string;
}
interface Scope {
  userId: string;
  cid: string;
  root: string;
  key: string;
  projectId: string | null;
  ownerKey: string;
  assertRoot(): void;
  assertCurrent(): void;
  revalidate(): Promise<void>;
}

function error(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function publicFilesystemError(cause: unknown): never {
  const code = (cause as NodeJS.ErrnoException)?.code;
  if (code?.startsWith('E_CHECKPOINT_')) throw cause;
  if (code === 'ENOENT') throw error('E_CHECKPOINT_UNAVAILABLE', 'The conversation workspace or checkpoint is unavailable');
  if (code && /^E[A-Z]+$/.test(code)) throw error('E_CHECKPOINT_IO', 'Workspace checkpoint files could not be accessed');
  throw cause;
}

function hash(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function missing(cause: unknown): boolean {
  return (cause as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function statIfPresent(file: string): fs.Stats | undefined {
  try { return fs.lstatSync(file); }
  catch (cause) { if (!missing(cause)) throw cause; }
}

function fileFingerprint(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.nlink}`;
}

function omit(part: string): boolean {
  const name = part.toLowerCase();
  return excluded.has(name) || name === '.env' || name.startsWith('.env.')
    || name.startsWith(restorePrefix) || /\.(pem|key|p12|pfx|keychain|sqlite|sqlite3|db)$/.test(name);
}

function relativeParts(relative: string): string[] {
  const parts = relative.split('/');
  if (!relative || relative.length > 1024 || parts.some(part => !part || part === '.' || part === '..'
    || /[\\:\u0000-\u001f]/.test(part) || /[. ]$/.test(part) || omit(part))) {
    throw error('E_CHECKPOINT_PATH', 'Checkpoint path is outside the supported workspace tree');
  }
  return parts;
}

/** Walk only existing lexical components under a canonical root. Optional
 * creation is limited to new directories, which must never be aliases. */
function directoryBelow(root: string, parts: readonly string[], create = false, created?: string[], rejectNestedRepo = false): string | undefined {
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    let stat = statIfPresent(current);
    if (!stat && create) {
      fs.mkdirSync(current, { mode: 0o700 });
      created?.push(current);
      stat = fs.lstatSync(current);
    }
    if (!stat) return;
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(current) !== current) {
      throw error('E_CHECKPOINT_PATH', 'An aliased or non-directory path blocks the checkpoint');
    }
    if (rejectNestedRepo && statIfPresent(path.join(current, '.git'))) {
      throw error('E_CHECKPOINT_PATH', 'A nested repository blocks the checkpoint');
    }
  }
  return current;
}

function readRegular(file: string, maxBytes: number, expectedLinks = 1): { content: Buffer; mode: number } {
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.nlink !== expectedLinks || fs.realpathSync(file) !== file || (before.mode & 0o7000)) {
    throw error('E_CHECKPOINT_PATH', 'An aliased or special file blocks the checkpoint');
  }
  if (before.size > maxBytes) throw error('E_CHECKPOINT_LIMIT', 'Workspace checkpoint capacity exceeded');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (fileFingerprint(before) !== fileFingerprint(opened)) throw error('E_CHECKPOINT_CHANGED', 'Workspace file changed during capture');
    const content = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < content.length) {
      const read = fs.readSync(fd, content, offset, content.length - offset, offset);
      if (!read) throw error('E_CHECKPOINT_CHANGED', 'Workspace file changed during capture');
      offset += read;
    }
    if (fileFingerprint(opened) !== fileFingerprint(fs.fstatSync(fd))
      || fileFingerprint(opened) !== fileFingerprint(fs.lstatSync(file))) {
      throw error('E_CHECKPOINT_CHANGED', 'Workspace file changed during capture');
    }
    return { content, mode: opened.mode & 0o777 };
  } finally { fs.closeSync(fd); }
}

function treeHash(entries: Entry[]): string {
  return hash(JSON.stringify(entries.map(entry => [entry.name, entry.mode, entry.hash])));
}

function scanWorkspace(root: string): Entry[] {
  const entries: Entry[] = [];
  let visited = 0;
  let bytes = 0;
  function visit(directory: string, prefix: string): void {
    const dir = fs.opendirSync(directory);
    try {
      for (let item = dir.readSync(); item; item = dir.readSync()) {
        if (++visited > maxEntries) throw error('E_CHECKPOINT_LIMIT', 'Workspace checkpoint capacity exceeded');
        if (omit(item.name)) continue;
        const name = prefix ? `${prefix}/${item.name}` : item.name;
        relativeParts(name);
        const file = path.join(directory, item.name);
        const stat = fs.lstatSync(file);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          if (fs.realpathSync(file) !== file) throw error('E_CHECKPOINT_PATH', 'An aliased directory blocks the checkpoint');
          if (!statIfPresent(path.join(file, '.git'))) visit(file, name);
        } else {
          const image = readRegular(file, Math.min(maxFileBytes, maxTreeBytes - bytes));
          bytes += image.content.length;
          entries.push({ name, ...image, hash: hash(image.content) });
        }
      }
    } finally { dir.closeSync(); }
  }
  visit(root, '');
  return entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

async function readScope(userId: string, cid: string, account: () => void): Promise<Scope> {
  account();
  const unavailable = () => error('E_CHECKPOINT_UNAVAILABLE', 'The conversation workspace is unavailable');
  const source = await getConversationSourceSnapshot(userId, cid);
  if (!source?.conversation.personal_bot_agent_id) throw unavailable();
  const conversation = source.conversation;
  const assistantId = conversation.personal_bot_agent_id;
  const spaceId = conversation.space_id || null;
  const resolve = async () => {
    await validatePersonalBotSpace(userId, spaceId, assistantId, undefined, 'read');
    const resolved = await resolveReceptionWorkspaceReadOnly(userId, cid, conversation, { includeLogicalRoot: true });
    if (!resolved?.logicalRoot) throw unavailable();
    const root = resolved.root;
    if (isSystemTmpDir(root) || isPathAllowed(os.homedir(), [root]) || isPathAllowed(WS_ROOT, [root])
      || (isPathAllowed(root, [WS_ROOT]) && (!spaceId || resolved.source !== 'space'
        || !isPathAllowed(root, [spaceWorkspaceDir(userId, spaceId)]) || root === canonicalizePath(spaceWorkspaceDir(userId, spaceId))))) {
      throw unavailable();
    }
    return { root, logical: resolved.logicalRoot };
  };
  const { root, logical } = await resolve();
  const pinned = statIfPresent(logical);
  const conversationCurrent = captureConversationSourceScopeGuard(userId, conversation);
  const assertRoot = () => {
    const actual = statIfPresent(logical);
    if (canonicalizePath(logical) !== root || actual?.isSymbolicLink() || (actual && !actual.isDirectory())
      || (pinned && (!actual || pinned.dev !== actual.dev || pinned.ino !== actual.ino))) throw unavailable();
  };
  const assertCurrent = () => { account(); conversationCurrent(); assertRoot(); };
  const projectId = conversation.project_id ?? null;
  const ownerKey = hash(JSON.stringify([assistantId, spaceId, projectId]));
  const key = hash(JSON.stringify([ownerKey,
    conversation._cogseed_result_generation, root]));
  assertCurrent();
  return {
    userId, cid, root, key, projectId, ownerKey, assertRoot, assertCurrent,
    async revalidate() {
      const current = await resolve();
      if (current.root !== root || current.logical !== logical) throw unavailable();
      assertCurrent();
    },
  };
}

function storageRoot(scope: Scope, create = false): string | undefined {
  const data = fs.realpathSync(WS_ROOT);
  const relative = path.relative(WS_ROOT, path.join(cogseedAgentLocalRoot(scope.userId), 'workspace-checkpoints', scope.cid, scope.key));
  return directoryBelow(data, relative.split(path.sep), create);
}

function readRecords(scope: Scope): StoredCheckpoint[] {
  const dir = storageRoot(scope);
  if (!dir) return [];
  const records: StoredCheckpoint[] = [];
  for (const file of fs.readdirSync(dir)) {
    const id = file.replace(/\.json$/, '');
    if (!file.endsWith('.json') || !checkpointIdFormat.test(id)) continue;
    const raw = readRegular(path.join(dir, file), 4096).content;
    const record = JSON.parse(raw.toString('utf8')) as StoredCheckpoint;
    if (record.schemaVersion !== 1 || record.checkpoint?.checkpointId !== id || record.checkpoint?.cid !== scope.cid
      || !shaFormat.test(record.checkpoint?.treeHash) || !shaFormat.test(record.sealedSha256)
      || typeof record.checkpoint.createdAt !== 'string' || typeof record.checkpoint.label !== 'string'
      || !Number.isSafeInteger(record.checkpoint.changedFiles)) {
      throw error('E_CHECKPOINT_CORRUPT', 'Workspace checkpoint record is invalid');
    }
    records.push(record);
  }
  return records.sort((a, b) => b.checkpoint.createdAt.localeCompare(a.checkpoint.createdAt)
    || b.checkpoint.checkpointId.localeCompare(a.checkpoint.checkpointId));
}

function ciphertextScope(scope: Scope, id: string) {
  return { namespace: 'workspace-checkpoint', ownerId: scope.userId, recordId: `${scope.cid}:${scope.key}:${id}` };
}

function readEntries(scope: Scope, record: StoredCheckpoint): Entry[] {
  const id = record.checkpoint.checkpointId;
  const sealed = readRegular(path.join(storageRoot(scope)!, `${id}.data`), maxRecordBytes).content;
  if (hash(sealed) !== record.sealedSha256) throw error('E_CHECKPOINT_CORRUPT', 'Workspace checkpoint data changed');
  const raw = decryptLocalSecret(ciphertextScope(scope, id), sealed.toString('utf8'));
  const { checkpoint, entries: payload } = JSON.parse(raw) as { checkpoint: WorkspaceCheckpoint; entries: Array<[string, number, string]> };
  if (JSON.stringify(checkpoint) !== JSON.stringify(record.checkpoint)) throw error('E_CHECKPOINT_CORRUPT', 'Workspace checkpoint metadata changed');
  if (!Array.isArray(payload) || payload.length > maxEntries) throw error('E_CHECKPOINT_CORRUPT', 'Workspace checkpoint tree is invalid');
  const entries = payload.map(([name, mode, encoded]) => {
    relativeParts(name);
    const content = Buffer.from(encoded, 'base64');
    return { name, mode, content, hash: hash(content) };
  });
  if (treeHash(entries) !== record.checkpoint.treeHash) throw error('E_CHECKPOINT_CORRUPT', 'Workspace checkpoint digest changed');
  return entries;
}

function lookup(records: StoredCheckpoint[], id: string): StoredCheckpoint {
  const record = records.find(row => row.checkpoint.checkpointId === id);
  if (!record) throw error('E_CHECKPOINT_UNAVAILABLE', 'Workspace checkpoint is unavailable');
  return record;
}

function changes(from: Entry[], to: Entry[]) {
  const original = new Map(from.map(entry => [entry.name, entry]));
  const current = new Map(to.map(entry => [entry.name, entry]));
  return [...new Set([...original.keys(), ...current.keys()])].sort().flatMap(name => {
    const before = original.get(name);
    const after = current.get(name);
    if (before?.hash === after?.hash && before?.mode === after?.mode) return [];
    return [{ path: name, before, after, status: !before ? 'added' as const : !after ? 'deleted' as const : 'modified' as const }];
  });
}

async function readHistoryAnchor(scope: Scope): Promise<WorkspaceCheckpoint['historyAnchor']> {
  try {
    const source = await getConversationMessageSourceSnapshot(scope.userId, scope.cid, scope.projectId);
    const { history } = await source.page(1);
    source.assertUnchanged();
    const message = history.at(-1);
    if (message && safeId(message.id) && message.id.length <= 160) {
      return { messageId: message.id, frontier: source.frontier };
    }
  } catch (cause) {
    if (!missing(cause)) throw cause;
  }
}

function writePrivateExclusive(destination: string, content: string): void {
  const temp = `${destination}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.linkSync(temp, destination);
  } finally { fs.unlinkSync(temp); }
}

function publish(scope: Scope, entries: Entry[], label: string, changedFiles: number,
  historyAnchor?: WorkspaceCheckpoint['historyAnchor'], requestId?: string): WorkspaceCheckpoint {
  const checkpoint: WorkspaceCheckpoint = { checkpointId: randomUUID(), cid: scope.cid, label, treeHash: treeHash(entries),
    changedFiles, createdAt: new Date().toISOString(), ...(historyAnchor ? { historyAnchor } : {}) };
  const sealed = encryptLocalSecret(ciphertextScope(scope, checkpoint.checkpointId), JSON.stringify({
    checkpoint, entries: entries.map(entry => [entry.name, entry.mode, entry.content.toString('base64')]),
  }));
  const dir = storageRoot(scope, true)!;
  const base = path.join(dir, checkpoint.checkpointId);
  const record: StoredCheckpoint = { schemaVersion: 1, checkpoint, requestId, sealedSha256: hash(sealed) };
  scope.assertCurrent();
  writePrivateExclusive(`${base}.data`, sealed);
  writePrivateExclusive(`${base}.json`, JSON.stringify(record));
  return checkpoint;
}

function inspectWorkspace(scope: Scope): Entry[] {
  scope.assertCurrent();
  if (fs.realpathSync(scope.root) !== scope.root || !fs.lstatSync(scope.root).isDirectory()) {
    throw error('E_CHECKPOINT_PATH', 'Workspace directory changed');
  }
  return scanWorkspace(scope.root);
}

async function withWorkspace<T>(userId: string, cid: string, operation: (scope: Scope) => Promise<T> | T): Promise<T> {
  // Admission may queue behind another operation. Bind the caller before
  // waiting, never the account that happens to own the lock when it opens.
  const account = captureSessionAccountGuard(userId);
  return withCogSeedConversationAdmission(userId, cid, async () => {
    const scope = await readScope(userId, cid, account);
    return fileEditLock(`workspace-checkpoint:${scope.root}`).runExclusive(async () => {
      await scope.revalidate();
      return operation(scope);
    });
  }).catch(publicFilesystemError);
}

async function idleFence(scope: Scope): Promise<() => void> {
  const bus = await import('../group_chat/bus');
  const { cogseedRuntimeController } = await import('./runtime-controller');
  const { cleanupConflict } = await import('../cogseed_runtime/kernel/execution-isolation');
  if (await cleanupConflict(scope.userId, scope.root)) throw error('E_CHECKPOINT_BUSY', 'Workspace execution is still settling');
  return () => {
    scope.assertCurrent();
    if (bus.hasActiveWork() || cogseedRuntimeController.hasActiveWork()) {
      throw error('E_CHECKPOINT_BUSY', 'Wait for current execution before changing the workspace checkpoint');
    }
  };
}

export function captureWorkspaceCheckpoint(userId: string, cid: string, input: { label?: string; requestId?: string } = {}) {
  const label = input.label?.trim() || 'manual';
  if (label.length > 120 || (input.requestId !== undefined && (!safeId(input.requestId) || input.requestId.length > 160))) {
    throw error('E_CHECKPOINT_INPUT', 'Invalid workspace checkpoint identity');
  }
  return withWorkspace(userId, cid, async scope => {
    const records = readRecords(scope);
    const replay = input.requestId ? records.find(record => record.requestId === input.requestId) : undefined;
    if (replay) {
      if (replay.checkpoint.label !== label) throw error('E_CHECKPOINT_INPUT', 'Checkpoint request identity is in use');
      return replay.checkpoint;
    }
    const assertIdle = await idleFence(scope);
    const historyAnchor = await readHistoryAnchor(scope);
    await scope.revalidate();
    assertIdle();
    const entries = inspectWorkspace(scope);
    const previous = records[0] ? readEntries(scope, records[0]) : [];
    return publish(scope, entries, label, changes(previous, entries).length, historyAnchor, input.requestId);
  });
}

export function listWorkspaceCheckpoints(userId: string, cid: string): Promise<WorkspaceCheckpoint[]> {
  return withWorkspace(userId, cid, scope => readRecords(scope).map(record => record.checkpoint));
}

export function readWorkspaceCheckpoint(userId: string, cid: string, checkpointId: string): Promise<WorkspaceCheckpoint> {
  return withWorkspace(userId, cid, scope => {
    const record = lookup(readRecords(scope), checkpointId);
    readEntries(scope, record);
    return record.checkpoint;
  });
}

/** Copy a checkpoint's files only. The caller owns destination conversation
 * creation, source-history copying and cleanup on an unsuccessful fork. */
export function materializeWorkspaceCheckpointFork(
  userId: string, sourceCid: string, checkpointId: string, destinationCid: string,
  options: { resume?: boolean } = {},
): Promise<WorkspaceCheckpoint> {
  if (sourceCid === destinationCid) throw error('E_CHECKPOINT_INPUT', 'The fork needs its own conversation');
  const account = captureSessionAccountGuard(userId);
  const [firstCid, secondCid] = [sourceCid, destinationCid].sort();
  return withCogSeedConversationAdmission(userId, firstCid, () => withCogSeedConversationAdmission(userId, secondCid, async () => {
    const source = await readScope(userId, sourceCid, account);
    const destination = await readScope(userId, destinationCid, account);
    if (source.ownerKey !== destination.ownerKey || isPathAllowed(source.root, [destination.root]) || isPathAllowed(destination.root, [source.root])) {
      throw error('E_CHECKPOINT_UNAVAILABLE', 'The checkpoint and destination workspace scopes are incompatible');
    }
    const [firstRoot, secondRoot] = [source.root, destination.root].sort();
    return fileEditLock(`workspace-checkpoint:${firstRoot}`).runExclusive(() => fileEditLock(`workspace-checkpoint:${secondRoot}`).runExclusive(async () => {
      const assertIdle = await idleFence(destination);
      await source.revalidate();
      await destination.revalidate();
      assertIdle();
      const record = lookup(readRecords(source), checkpointId);
      const entries = readEntries(source, record);
      if (fs.readdirSync(destination.root).length) {
        // A retry after image publication may reuse an unchanged completed copy.
        if (options.resume && treeHash(inspectWorkspace(destination)) === record.checkpoint.treeHash) return record.checkpoint;
        throw error('E_CHECKPOINT_CHANGED', 'The fork workspace is no longer empty');
      }
      source.assertCurrent();
      restore(destination, changes([], entries), record.checkpoint.checkpointId);
      return record.checkpoint;
    }));
  })).catch(publicFilesystemError);
}

function lines(entry: Entry | undefined): string[] | null {
  if (!entry?.content.length) return [];
  if (entry.content.includes(0) || entry.content.length > maxPatchBytes) return null;
  try {
    const content = new TextDecoder('utf-8', { fatal: true }).decode(entry.content);
    return content.endsWith('\n') ? content.slice(0, -1).split('\n') : content.split('\n');
  } catch { return null; }
}

export function diffWorkspaceCheckpoints(userId: string, cid: string, fromId: string, toId?: string) {
  return withWorkspace(userId, cid, scope => {
    const records = readRecords(scope);
    const base = readEntries(scope, lookup(records, fromId));
    const to = toId ? readEntries(scope, lookup(records, toId)) : inspectWorkspace(scope);
    const files = [] as Array<{ path: string; status: 'added' | 'modified' | 'deleted'; additions: number | null; deletions: number | null }>;
    let patch = '';
    let truncated = false;
    for (const change of changes(base, to)) {
      const before = lines(change.before);
      const after = lines(change.after);
      const same = change.before?.hash === change.after?.hash;
      files.push({ path: change.path, status: change.status,
        additions: same ? 0 : after?.length ?? null, deletions: same ? 0 : before?.length ?? null });
      if (same || !before || !after || truncated) continue;
      const header = `--- ${change.before ? `a/${change.path}` : '/dev/null'}\n+++ ${change.after ? `b/${change.path}` : '/dev/null'}\n`;
      const hunk = `${header}@@ -${before.length ? 1 : 0},${before.length} +${after.length ? 1 : 0},${after.length} @@\n`
        + before.map(line => `-${line}\n`).join('') + after.map(line => `+${line}\n`).join('');
      if (Buffer.byteLength(patch) + Buffer.byteLength(hunk) > maxPatchBytes) truncated = true;
      else patch += hunk;
    }
    return { files, patch, truncated, currentTreeHash: treeHash(to) };
  });
}

export function restoreWorkspaceCheckpoint(userId: string, cid: string, checkpointId: string, expectedCurrentTreeHash: string) {
  if (typeof expectedCurrentTreeHash !== 'string' || !shaFormat.test(expectedCurrentTreeHash)) {
    throw error('E_CHECKPOINT_INPUT', 'A current workspace diff is required');
  }
  return withWorkspace(userId, cid, async scope => {
    const assertIdle = await idleFence(scope);
    const historyAnchor = await readHistoryAnchor(scope);
    await scope.revalidate();
    assertIdle();
    const record = lookup(readRecords(scope), checkpointId);
    const target = readEntries(scope, record);
    const current = inspectWorkspace(scope);
    if (treeHash(current) !== expectedCurrentTreeHash) throw error('E_CHECKPOINT_CHANGED', 'Workspace changed since the restore preview');
    const delta = changes(current, target);
    const safety = publish(scope, current, 'pre-revert', delta.length, historyAnchor);
    assertIdle();
    restore(scope, delta, safety.checkpointId);
    return { checkpoint: record.checkpoint, safety };
  });
}

function restore(scope: Scope, delta: ReturnType<typeof changes>, safetyId: string): void {
  if (!delta.length) return;
  const transaction = fs.mkdtempSync(path.join(scope.root, restorePrefix));
  const created: string[] = [];
  const applied: Array<{ destination: string; parents: string[]; previous?: string; staged?: { file: string; hash: string; mode: number } }> = [];
  let preserveTransaction = false;
  try {
    // Verify exclusive publication support before displacing any user file.
    const probe = path.join(transaction, 'probe');
    fs.writeFileSync(probe, '', { flag: 'wx', mode: 0o600 });
    fs.linkSync(probe, `${probe}-link`);
    fs.unlinkSync(`${probe}-link`);
    fs.unlinkSync(probe);
    const transactionDevice = fs.lstatSync(transaction).dev;
    const plan = delta.map(({ path: relative, before, after }, index) => {
      const parts = relativeParts(relative);
      const parents = parts.slice(0, -1);
      const destination = path.join(scope.root, ...parts);
      const parent = directoryBelow(scope.root, parents, false, undefined, true);
      const existing = parent ? statIfPresent(destination) : undefined;
      if ((parent && fs.lstatSync(parent).dev !== transactionDevice) || (existing && existing.dev !== transactionDevice)) {
        throw error('E_CHECKPOINT_PATH', 'A mounted volume blocks checkpoint restore');
      }
      if (before ? !existing?.isFile() : existing !== undefined) {
        throw error('E_CHECKPOINT_CHANGED', 'A concurrent file or directory blocks checkpoint restore');
      }
      const staged = after ? path.join(transaction, `new-${index}`) : undefined;
      if (staged) {
        fs.writeFileSync(staged, after!.content, { mode: after!.mode, flag: 'wx' });
        fs.chmodSync(staged, after!.mode);
      }
      return { destination, parents, before, staged: staged && { file: staged, hash: after!.hash, mode: after!.mode },
        previous: before ? path.join(transaction, `old-${index}`) : undefined };
    });
    for (const { destination, parents, before, previous, staged } of plan) {
      scope.assertRoot();
      directoryBelow(scope.root, parents, !!staged, created, true);
      const state: (typeof applied)[number] = { destination, parents };
      applied.push(state);
      if (previous) {
        const existing = readRegular(destination, maxFileBytes);
        if (hash(existing.content) !== before!.hash || existing.mode !== before!.mode) {
          throw error('E_CHECKPOINT_CHANGED', 'Workspace file changed during restore');
        }
        fs.renameSync(destination, previous);
        state.previous = previous;
        const moved = readRegular(previous, maxFileBytes);
        if (hash(moved.content) !== before!.hash || moved.mode !== before!.mode) {
          throw error('E_CHECKPOINT_CHANGED', 'Workspace file changed during restore');
        }
      }
      if (staged) {
        fs.linkSync(staged.file, destination);
        state.staged = staged;
      }
    }
  } catch (cause) {
    for (const step of applied.reverse()) {
      try {
        scope.assertRoot();
        if (!directoryBelow(scope.root, step.parents, false, undefined, true)) throw cause;
        if (step.staged) {
          const expected = fs.lstatSync(step.staged.file);
          const live = statIfPresent(step.destination);
          if (!live || expected.dev !== live.dev || expected.ino !== live.ino) throw cause;
          const image = readRegular(step.destination, maxFileBytes, 2);
          if (hash(image.content) !== step.staged.hash || image.mode !== step.staged.mode) throw cause;
          fs.unlinkSync(step.destination);
        }
        if (step.previous) fs.linkSync(step.previous, step.destination);
      } catch { preserveTransaction = true; }
    }
    for (const directory of created.reverse()) {
      try { fs.rmdirSync(directory); } catch { /* An unrelated new entry is preserved. */ }
    }
    if (preserveTransaction) throw Object.assign(error('E_CHECKPOINT_RESTORE_INTERRUPTED', 'Workspace changed during rollback'), { safetyCheckpointId: safetyId });
    throw cause;
  } finally {
    if (!preserveTransaction) fs.rmSync(transaction, { recursive: true, force: true });
  }
}
