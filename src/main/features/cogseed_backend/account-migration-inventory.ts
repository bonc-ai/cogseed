/**
 * Read-only account inventory for the W08 migration coordinator.
 *
 * This module never writes, creates, renames or repairs anything. It scans an
 * explicit account root, records path-derived source identity plus a digest,
 * and reports unreadable/symlinked entries as skipped. The caller decides
 * whether the target is a synthetic fixture or an authorized isolated copy;
 * production activation belongs to the account-migration coordinator.
 */
import type { Dirent } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

export type AccountInventoryStorage = 'cloud' | 'local';

export class AccountInventoryError extends Error {
  readonly code: string;
  constructor(code: string, message = 'account inventory rejected') {
    super(message);
    this.name = 'AccountInventoryError';
    this.code = code;
  }
}

export interface AccountInventoryEntry {
  domain: string;
  storage: AccountInventoryStorage;
  relPath: string;
  objectKind: string;
  /** Path-derived clue only. W08.2 must confirm the stable source id via the
   * domain's path helper or original field; never use it as a primary key. */
  sourceIdHint: string;
  sourceIdVerified: false;
  size: number;
  sha256: string | null;
  hashSkipped?: 'too-large';
}

export interface AccountInventoryDomain {
  domain: string;
  storage: AccountInventoryStorage;
  files: number;
  bytes: number;
}

export interface AccountInventorySkip {
  relPath: string;
  reason: 'symlink' | 'unreadable' | 'outside-root' | 'not-a-file';
}

export interface AccountInventory {
  schemaVersion: 1;
  userId: string;
  root: string;
  domains: AccountInventoryDomain[];
  entries: AccountInventoryEntry[];
  skipped: AccountInventorySkip[];
  totals: { files: number; bytes: number };
  /** `entries` is a prefix; domain counts above still cover the full scan. */
  truncated: boolean;
  /** False when a maxEntries truncation or any skipped/unreadable path exists. */
  complete: boolean;
  partialReason: 'max-entries' | 'skipped' | null;
  returnedEntries: number;
}

export interface AccountInventoryOptions {
  root: string;
  userId: string;
  /** Explicit authorization root; defaults to `root`. */
  authorizedRoot?: string;
  /** Maximum returned entries; domain counts still scan the whole account. */
  maxEntries?: number;
  /** Maximum hashed bytes per file, per domain; domains not listed use
   * `maxHashBytes`. Attachments need their own cap because a valid uploaded
   * video/archive may be far larger than a JSON record. */
  maxHashBytesByDomain?: Readonly<Record<string, number>>;
  maxHashBytes?: number;
}

const DOMAINS: ReadonlyArray<{ domain: string; storage: AccountInventoryStorage; rel: string }> = [
  { domain: 'agents', storage: 'cloud', rel: 'cloud/agents' },
  { domain: 'spaces', storage: 'cloud', rel: 'cloud/spaces' },
  { domain: 'projects', storage: 'cloud', rel: 'cloud/projects' },
  { domain: 'config', storage: 'cloud', rel: 'cloud/config' },
  { domain: 'chats', storage: 'cloud', rel: 'cloud/chats' },
  { domain: 'discover', storage: 'cloud', rel: 'cloud/discover' },
  { domain: 'attachments', storage: 'cloud', rel: 'cloud/chat_attachments' },
  { domain: 'artifacts', storage: 'cloud', rel: 'cloud/chat_artifacts' },
  { domain: 'saved_apps', storage: 'cloud', rel: 'cloud/saved_apps' },
  { domain: 'personal_bot', storage: 'cloud', rel: 'cloud/personal_bot' },
  { domain: 'cogseed_tasks', storage: 'cloud', rel: 'cloud/cogseed' },
  { domain: 'kstar', storage: 'cloud', rel: 'cloud/kstar' },
  { domain: 'cognition', storage: 'cloud', rel: 'cloud/cognition' },
  { domain: 'recall', storage: 'cloud', rel: 'cloud/recall' },
  { domain: 'clean_core_state', storage: 'cloud', rel: 'cloud/state.db' },
  { domain: 'routines', storage: 'cloud', rel: 'cloud/auto_tasks' },
  { domain: 'sessions', storage: 'cloud', rel: 'cloud/sessions' },
  { domain: 'skills', storage: 'cloud', rel: 'cloud/skills' },
  { domain: 'contexts', storage: 'cloud', rel: 'cloud/contexts' },
  { domain: 'marketplace', storage: 'cloud', rel: 'cloud/marketplace' },
  { domain: 'local_sessions', storage: 'local', rel: 'local/sessions' },
  { domain: 'runtime_sessions', storage: 'local', rel: 'local/cogseed_runtime' },
  { domain: 'result_outbox', storage: 'local', rel: 'local/cogseed/pending-result-deliveries' },
  { domain: 'routine_ledger', storage: 'local', rel: 'local/personal_bot' },
  { domain: 'p3394', storage: 'local', rel: 'local/p3394' },
  { domain: 'packages', storage: 'local', rel: 'local/packages' },
  { domain: 'approvals', storage: 'local', rel: 'local/action_approvals' },
  { domain: 'marketplace_local', storage: 'local', rel: 'local/marketplace' },
  { domain: 'kstar_local', storage: 'local', rel: 'local/kstar' },
];

function assertSingleSegment(value: string, label: string): string {
  if (!value || value === '.' || value === '..' || /[/\\\0]/.test(value)) {
    throw new Error(`invalid ${label}`);
  }
  return value;
}

function within(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function identityFor(relPath: string): { objectKind: string; sourceIdHint: string } {
  const parts = relPath.split('/');
  const base = parts[parts.length - 1] || '';
  const stem = base.replace(/\.(jsonl|json|md|txt)$/i, '');
  if (parts[0] === 'cloud' && parts[1] === 'agents' && parts[2]) return { objectKind: 'agent', sourceIdHint: parts[2] };
  if (parts[0] === 'cloud' && parts[1] === 'spaces' && parts[2]) return { objectKind: 'space', sourceIdHint: stem };
  if (parts[0] === 'cloud' && parts[1] === 'projects' && parts[2]) return { objectKind: 'project', sourceIdHint: parts[2] };
  if (parts[0] === 'cloud' && parts[1] === 'chats' && parts[2]) return { objectKind: 'conversation', sourceIdHint: parts[2].replace(/\.jsonl$/i, '') };
  if (parts[0] === 'cloud' && parts[1] === 'chat_attachments' && parts[2]) return { objectKind: 'attachment', sourceIdHint: `${parts[2]}/${parts.slice(3).join('/')}` };
  if (parts[0] === 'cloud' && parts[1] === 'chat_artifacts' && parts[2] && parts[3]) return { objectKind: 'artifact', sourceIdHint: parts[3] };
  if (parts[0] === 'cloud' && parts[1] === 'cogseed' && parts[2] && parts[3]) {
    return { objectKind: parts[2] === 'task-events' ? 'task_event' : parts[2].replace(/s$/, ''), sourceIdHint: stem };
  }
  if (parts[0] === 'cloud' && parts[1] === 'kstar' && parts[2] && parts[3]) return { objectKind: parts[2].replace(/s$/, ''), sourceIdHint: stem };
  if (parts[0] === 'cloud' && parts[1] === 'personal_bot' && parts[2] && parts[3]) {
    return { objectKind: parts[2].replace(/s$/, ''), sourceIdHint: parts[2] === 'rules' ? stem : (parts[3] || stem) };
  }
  if (parts[0] === 'cloud' && parts[1] === 'auto_tasks' && parts[2]) return { objectKind: 'routine', sourceIdHint: parts[2] };
  if (parts[0] === 'local' && parts[1] === 'p3394') return { objectKind: 'p3394_state', sourceIdHint: stem };
  if (parts[0] === 'local' && parts[1] === 'packages' && parts[2]) return { objectKind: 'package', sourceIdHint: parts[2] };
  if (parts[0] === 'local' && parts[1] === 'personal_bot') return { objectKind: 'routine_ledger', sourceIdHint: stem };
  if (parts[0] === 'local' && parts[1] === 'action_approvals') return { objectKind: 'approval_audit', sourceIdHint: stem };
  return { objectKind: 'file', sourceIdHint: relPath };
}

async function walk(root: string, current: string, out: string[], skipped: AccountInventorySkip[]): Promise<void> {
  let entries: Dirent[];
  try { entries = await fsp.readdir(current, { withFileTypes: true }) as Dirent[]; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    skipped.push({ relPath: path.relative(root, current).split(path.sep).join('/'), reason: 'unreadable' });
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const abs = path.join(current, entry.name);
    if (!within(root, abs)) { skipped.push({ relPath: path.relative(root, abs).split(path.sep).join('/'), reason: 'outside-root' }); continue; }
    if (entry.isSymbolicLink()) { skipped.push({ relPath: path.relative(root, abs).split(path.sep).join('/'), reason: 'symlink' }); continue; }
    if (entry.isDirectory()) { await walk(root, abs, out, skipped); continue; }
    if (!entry.isFile()) { skipped.push({ relPath: path.relative(root, abs).split(path.sep).join('/'), reason: 'not-a-file' }); continue; }
    out.push(abs);
  }
}

async function authorizedAccountRoot(options: AccountInventoryOptions, userId: string): Promise<string> {
  const requestedRoot = path.resolve(options.root);
  const authorizedRoot = path.resolve(options.authorizedRoot ?? options.root);
  let authorizedStat;
  try { authorizedStat = await fsp.lstat(authorizedRoot); }
  catch { throw new AccountInventoryError('E_INVENTORY_ROOT_UNAVAILABLE'); }
  if (!authorizedStat.isDirectory()) throw new AccountInventoryError('E_INVENTORY_ROOT_NOT_DIRECTORY');
  const authorizedReal = await fsp.realpath(authorizedRoot);
  const requestedAccountRoot = path.resolve(requestedRoot, userId);
  let accountStat;
  try { accountStat = await fsp.lstat(requestedAccountRoot); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new AccountInventoryError('E_INVENTORY_ACCOUNT_MISSING');
    throw new AccountInventoryError('E_INVENTORY_ACCOUNT_UNREADABLE');
  }
  if (accountStat.isSymbolicLink()) throw new AccountInventoryError('E_INVENTORY_ACCOUNT_ALIAS');
  if (!accountStat.isDirectory()) throw new AccountInventoryError('E_INVENTORY_ACCOUNT_NOT_DIRECTORY');
  const accountReal = await fsp.realpath(requestedAccountRoot);
  const expected = path.join(authorizedReal, userId);
  if (accountReal !== expected || !within(authorizedReal, accountReal)) {
    throw new AccountInventoryError('E_INVENTORY_ACCOUNT_OUTSIDE_ROOT');
  }
  return accountReal;
}

export async function inventoryAccountData(options: AccountInventoryOptions): Promise<AccountInventory> {
  const userId = assertSingleSegment(options.userId, 'inventory user id');
  const root = await authorizedAccountRoot(options, userId);
  const maxEntries = Math.max(1, Math.min(100_000, options.maxEntries ?? 50_000));
  const maxHashBytes = Math.max(0, options.maxHashBytes ?? 8 * 1024 * 1024);
  const files: string[] = [];
  const skipped: AccountInventorySkip[] = [];
  await walk(root, root, files, skipped);
  const byDomain = new Map<string, AccountInventoryDomain>();
  const entries: AccountInventoryEntry[] = [];
  let truncated = false;
  for (const abs of files) {
    const relPath = path.relative(root, abs).split(path.sep).join('/');
    const hit = DOMAINS.find(row => relPath === row.rel || relPath.startsWith(row.rel + '/'));
    if (!hit) continue;
    let size = 0;
    try { size = (await fsp.stat(abs)).size; }
    catch { skipped.push({ relPath, reason: 'unreadable' }); continue; }
    const domain = byDomain.get(hit.domain) ?? { domain: hit.domain, storage: hit.storage, files: 0, bytes: 0 };
    domain.files += 1;
    domain.bytes += size;
    byDomain.set(hit.domain, domain);
    if (entries.length >= maxEntries) { truncated = true; continue; }
    let sha256: string | null = null;
    let hashSkipped: AccountInventoryEntry['hashSkipped'];
    const domainCap = options.maxHashBytesByDomain?.[hit.domain];
    const cap = domainCap === undefined ? maxHashBytes : Math.max(0, domainCap);
    if (size <= cap) {
      try {
        const hash = createHash('sha256');
        const handle = await fsp.open(abs, 'r');
        try {
          const buffer = Buffer.alloc(64 * 1024);
          let position = 0;
          for (;;) {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
            if (!bytesRead) break;
            hash.update(buffer.subarray(0, bytesRead));
            position += bytesRead;
          }
        } finally { await handle.close(); }
        sha256 = hash.digest('hex');
      } catch { skipped.push({ relPath, reason: 'unreadable' }); continue; }
    } else {
      hashSkipped = 'too-large';
    }
    const identity = identityFor(relPath);
    entries.push({ domain: hit.domain, storage: hit.storage, relPath, ...identity, sourceIdVerified: false, size, sha256, ...(hashSkipped ? { hashSkipped } : {}) });
  }
  entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
  const domains = Array.from(byDomain.values()).sort((a, b) => a.domain.localeCompare(b.domain));
  const totals = { files: domains.reduce((n, d) => n + d.files, 0), bytes: domains.reduce((n, d) => n + d.bytes, 0) };
  const partialReason = truncated ? 'max-entries' as const : skipped.length ? 'skipped' as const : null;
  return {
    schemaVersion: 1,
    userId,
    root,
    domains,
    entries,
    skipped: skipped.sort((a, b) => a.relPath.localeCompare(b.relPath)),
    totals,
    truncated,
    complete: partialReason === null,
    partialReason,
    returnedEntries: entries.length,
  };
}
