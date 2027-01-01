/**
 * Per-conversation file attachments for main chat (`normal`).
 * Layout:
 *   sent/committed attachments: `data/<uid>/cloud/chat_attachments/<cid>/`
 *     —— 空间会话的附件按空间分柜：`data/<uid>/cloud/spaces/<sid>/chat_attachments/<cid>/`
 *   composer-only drafts:       `data/<uid>/local/chat_attachment_drafts/<draftCid>/`
 *
 * Supported kinds — mirrors `contexts` upload whitelist:
 *   text   — .md / .markdown / .txt / .csv / .tsv / .json / .yaml / .yml / .log
 *   pdf    — .pdf
 *   docx   — .docx / .docm
 *   spreadsheet  — .xlsx / .xlsm
 *   presentation — .pptx / .pptm
 *   image  — .png / .jpg / .jpeg / .webp / .gif
 *   archive — .zip (kept intact; available to local file tools, not extracted on upload)
 *   folder  — copied directory snapshot, preserving its internal hierarchy
 *   video  — .mp4 / .webm / .mov / .m4v / .ogv (display-only, not sent to
 *            the model; bytes streamed to the renderer via the
 *            `chat-media://` protocol)
 *
 * Lifecycle:
 *   uploadAttachment   — write original to disk; NO preprocessing. Draft CIDs
 *                        (`main_chat`, `projchat-*`) are local-only until
 *                        adoptDraftAttachments moves them into a real cid.
 *                        PDF/DOCX/
 *                        XLSX/PPTX extract + image grayscale happen lazily on read via
 *                        features/file_indexer (which caches under
 *                        <uid>/local/file_cache/<hash>/). Video is kept raw
 *                        and never cached.
 *   deleteAttachment   — remove original + invalidate its file_cache entry
 *   purgeByCid         — wipe the whole <cid>/ dir + drop all cache entries
 *                        tagged with this cid (called from
 *                        chats.deleteConversation)
 *   buildAttachmentManifest — produce (manifest XML + images) tuple for the
 *                              model; images are compressed in real time on
 *                              every turn (no cached preview sibling); video
 *                              entries are skipped entirely (model can't see
 *                              them — display-only).
 *   resolveAttachmentAbsPath — pure helper used by the `chat-media://`
 *                              protocol handler; validates inputs and
 *                              enforces "abs path stays inside <cid>/"
 *
 * Size caps and extension whitelists align with `features/contexts`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

import { chatAttachmentDir, chatAttachmentDraftDir, userChatAttachmentDraftsDir, userChatAttachmentsDir } from '../paths';
import { writeJson } from '../storage';
import { createReadInputProof } from '../util/read-input-proof';
import {
  chatAttachmentDirForConversation,
  chatAttachmentRelPath,
  conversationMessageReadFile,
} from '../util/project-layout';
import { createLogger } from '../logger';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { t } from '../i18n';
import { toCompressedGrayJpeg } from '../util/image-transform';
import { MAX_BYTES_DOCX, MAX_BYTES_OFFICE, MAX_BYTES_PDF } from '../util/document-size-limits';
import {
  invalidateFileCache,
  purgeFileCacheByCid,
  statFile,
  getCachedMeta,
} from './file_indexer';

const log = createLogger('chat_attachments');

// ── Whitelists & caps (aligned with features/contexts) ────────────────────

const TEXT_EXTS: ReadonlySet<string> = new Set([
  '.md', '.markdown', '.txt', '.csv', '.tsv',
  '.json', '.yaml', '.yml', '.log',
]);
const IMAGE_EXTS: ReadonlySet<string> = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
// SVG is intentionally display-only. Keep it out of IMAGE_EXTS so attachment
// upload, model vision input, image transforms, and per-cid attachment serving
// retain their existing raster-only contract.
const LOCAL_DISPLAY_IMAGE_EXTS: ReadonlySet<string> = new Set([...IMAGE_EXTS, '.svg']);
const VIDEO_EXTS: ReadonlySet<string> = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogv']);
const AUDIO_EXTS: ReadonlySet<string> = new Set(['.mp3', '.wav', '.ogg', '.opus', '.m4a', '.aac', '.flac']);
const ARCHIVE_EXTS: ReadonlySet<string> = new Set(['.zip']);
const PDF_EXT = '.pdf';
const DOCX_EXTS: ReadonlySet<string> = new Set(['.docx', '.docm']);
const SPREADSHEET_EXTS: ReadonlySet<string> = new Set(['.xlsx', '.xlsm']);
const PRESENTATION_EXTS: ReadonlySet<string> = new Set(['.pptx', '.pptm']);
export const ALLOWED_EXTENSIONS: ReadonlySet<string> = new Set([
  ...TEXT_EXTS,
  PDF_EXT, ...DOCX_EXTS, ...SPREADSHEET_EXTS, ...PRESENTATION_EXTS,
  ...IMAGE_EXTS, ...VIDEO_EXTS, ...AUDIO_EXTS, ...ARCHIVE_EXTS,
]);

const MAX_BYTES_TEXT  = 5   * 1024 * 1024;
const MAX_BYTES_IMAGE = 20  * 1024 * 1024;
const MAX_BYTES_VIDEO = 200 * 1024 * 1024;
const MAX_BYTES_AUDIO = 50  * 1024 * 1024;
const MAX_BYTES_ARCHIVE = 200 * 1024 * 1024;

/** Folder imports are bounded so a dependency tree cannot silently turn one
 * chat turn into thousands of attachments. */
export const MAX_FOLDER_IMPORT_FILES = 200;
export const MAX_FOLDER_IMPORT_BYTES = 200 * 1024 * 1024;
const FOLDER_IMPORT_IGNORED_DIRS: ReadonlySet<string> = new Set(['node_modules']);
const FOLDER_STORAGE_DIR = 'folders';
const FOLDER_INDEX_FILE = 'index.json';
const FOLDER_REF_PREFIX = 'folder:';

const MAX_FILENAME_LEN = 200;
const MAX_CONVERSATION_ATTACHMENT_INDEX_FILES = 40;

// ── Types ────────────────────────────────────────────────────────────────

export type AttachmentKind =
  | 'text'
  | 'pdf'
  | 'docx'
  | 'spreadsheet'
  | 'presentation'
  | 'image'
  | 'video'
  | 'audio'
  | 'archive'
  | 'folder';
export type ImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

export interface AttachmentInfo {
  name: string;
  bytes: number;
  kind: AttachmentKind;
  mtime: number;      // epoch seconds
  /** User-facing source folder name. Present only for `kind: folder`. */
  displayName?: string;
  /** Number of regular files copied into a folder snapshot. */
  fileCount?: number;
  /** Personal-draft owner identity; absent for legacy/committed attachments. */
  attachmentId?: string;
  /** Content/version identity of the exact bytes for a personal draft. */
  revision?: string;
}

interface FolderAttachmentRecord {
  id: string;
  name: string;
  bytes: number;
  fileCount: number;
  mtime: number;
}

export type Result<T = {}> = ({ ok: true } & T) | { ok: false; error: string };

// ── Helpers ──────────────────────────────────────────────────────────────

function safeAttachmentName(name: unknown): string {
  if (typeof name !== 'string') throw new Error('filename required');
  const s = name.trim();
  if (!s || s === '.' || s === '..') throw new Error('invalid filename');
  if (s.includes('/') || s.includes('\\') || s.includes('\x00')) {
    throw new Error('filename must not contain path separators');
  }
  if (s.startsWith('.')) throw new Error("filename must not start with '.'");
  if (s.length > MAX_FILENAME_LEN) throw new Error('filename too long');
  const ext = path.extname(s).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(t('errors.unsupported_file_ext', { ext: ext || t('errors.unsupported_file_no_ext') }));
  }
  return s;
}

function folderStorageDir(attachmentDir: string): string {
  return path.join(attachmentDir, FOLDER_STORAGE_DIR);
}

function folderIndexPath(attachmentDir: string): string {
  return path.join(folderStorageDir(attachmentDir), FOLDER_INDEX_FILE);
}

function safeFolderId(value: unknown): string | null {
  return typeof value === 'string' && /^folder-[A-Za-z0-9_-]{8,80}$/.test(value) ? value : null;
}

function folderReference(id: string, name: string): string {
  return `${FOLDER_REF_PREFIX}${id}:${encodeURIComponent(name)}`;
}

function parseFolderReference(value: unknown): { id: string; displayName: string } | null {
  if (typeof value !== 'string' || !value.startsWith(FOLDER_REF_PREFIX)) return null;
  const body = value.slice(FOLDER_REF_PREFIX.length);
  const marker = body.indexOf(':');
  if (marker <= 0) return null;
  const id = safeFolderId(body.slice(0, marker));
  if (!id) return null;
  try {
    const displayName = decodeURIComponent(body.slice(marker + 1));
    if (!displayName || displayName.length > MAX_FILENAME_LEN || displayName.includes('/') || displayName.includes('\\') || displayName.includes('\x00')) return null;
    return { id, displayName };
  } catch { return null; }
}

export function isFolderAttachmentReference(value: unknown): boolean {
  return parseFolderReference(value) !== null;
}

function readFolderIndex(attachmentDir: string): FolderAttachmentRecord[] {
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(folderIndexPath(attachmentDir), 'utf8')); }
  catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const records: FolderAttachmentRecord[] = [];
  for (const raw of parsed) {
    if (!raw || typeof raw !== 'object') continue;
    const value = raw as Record<string, unknown>;
    const id = safeFolderId(value.id);
    const name = typeof value.name === 'string' ? value.name : '';
    const bytes = Number(value.bytes);
    const fileCount = Number(value.fileCount);
    const mtime = Number(value.mtime);
    if (!id || !name || name.length > MAX_FILENAME_LEN || name.includes('/') || name.includes('\\') || name.includes('\x00')
      || !Number.isSafeInteger(bytes) || bytes < 0
      || !Number.isSafeInteger(fileCount) || fileCount < 0
      || !Number.isSafeInteger(mtime) || mtime < 0) continue;
    const snapshot = path.join(folderStorageDir(attachmentDir), id);
    try {
      if (!fs.statSync(snapshot).isDirectory()) continue;
    } catch { continue; }
    records.push({ id, name, bytes, fileCount, mtime });
  }
  return records;
}

function writeFolderIndex(attachmentDir: string, records: FolderAttachmentRecord[]): void {
  const storage = folderStorageDir(attachmentDir);
  fs.mkdirSync(storage, { recursive: true });
  const target = folderIndexPath(attachmentDir);
  const temp = path.join(storage, `.index-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  fs.writeFileSync(temp, JSON.stringify(records));
  fs.renameSync(temp, target);
}

function folderInfo(record: FolderAttachmentRecord): AttachmentInfo {
  return {
    name: folderReference(record.id, record.name),
    displayName: record.name,
    bytes: record.bytes,
    fileCount: record.fileCount,
    kind: 'folder',
    mtime: record.mtime,
  };
}

function safeCid(cid: unknown): string {
  if (typeof cid !== 'string' || !cid) throw new Error('cid required');
  if (cid.includes('/') || cid.includes('\\') || cid.includes('\x00') || cid === '.' || cid === '..') {
    throw new Error('invalid cid');
  }
  return cid;
}

const COMMANDER_DRAFT_CID = 'main_chat';
const PROJECT_DRAFT_PREFIX = 'projchat-';

export function isDraftAttachmentCid(cid: unknown): boolean {
  return typeof cid === 'string' && (
    cid === COMMANDER_DRAFT_CID
    || cid.startsWith(PROJECT_DRAFT_PREFIX)
  );
}

function kindOf(ext: string): AttachmentKind {
  const e = ext.toLowerCase();
  if (e === PDF_EXT) return 'pdf';
  if (DOCX_EXTS.has(e)) return 'docx';
  if (SPREADSHEET_EXTS.has(e)) return 'spreadsheet';
  if (PRESENTATION_EXTS.has(e)) return 'presentation';
  if (IMAGE_EXTS.has(e)) return 'image';
  if (VIDEO_EXTS.has(e)) return 'video';
  if (AUDIO_EXTS.has(e)) return 'audio';
  if (ARCHIVE_EXTS.has(e)) return 'archive';
  return 'text';
}

function maxBytesFor(ext: string): number {
  const e = ext.toLowerCase();
  if (e === PDF_EXT) return MAX_BYTES_PDF;
  if (DOCX_EXTS.has(e)) return MAX_BYTES_DOCX;
  if (SPREADSHEET_EXTS.has(e) || PRESENTATION_EXTS.has(e)) return MAX_BYTES_OFFICE;
  if (IMAGE_EXTS.has(e)) return MAX_BYTES_IMAGE;
  if (VIDEO_EXTS.has(e)) return MAX_BYTES_VIDEO;
  if (AUDIO_EXTS.has(e)) return MAX_BYTES_AUDIO;
  if (ARCHIVE_EXTS.has(e)) return MAX_BYTES_ARCHIVE;
  return MAX_BYTES_TEXT;
}

function _moveFileBestEffort(from: string, to: string): void {
  try { fs.renameSync(from, to); }
  catch {
    fs.copyFileSync(from, to);
    try { fs.unlinkSync(from); } catch { /* best-effort */ }
  }
}

function _moveDirectoryBestEffort(from: string, to: string): void {
  try { fs.renameSync(from, to); }
  catch {
    fs.cpSync(from, to, { recursive: true, dereference: false, errorOnExist: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

function _legacyDraftCloudDir(userId: string, cid: string): string {
  return chatAttachmentDir(userId, cid);
}

function migrateLegacyDraftCloudDir(userId: string, cid: string): void {
  if (!isDraftAttachmentCid(cid)) return;
  const legacy = _legacyDraftCloudDir(userId, cid);
  if (!fs.existsSync(legacy)) return;

  const local = chatAttachmentDraftDir(userId, cid);
  let names: string[] = [];
  try { names = fs.readdirSync(legacy).filter((n) => !n.startsWith('.')); }
  catch { /* ignore */ }

  try {
    if (!fs.existsSync(local)) {
      fs.mkdirSync(path.dirname(local), { recursive: true });
      fs.renameSync(legacy, local);
    } else {
      fs.mkdirSync(local, { recursive: true });
      for (const name of fs.readdirSync(legacy)) {
        const from = path.join(legacy, name);
        let st: fs.Stats;
        try { st = fs.statSync(from); } catch { continue; }
        if (!st.isFile()) continue;
        _moveFileBestEffort(from, uniqueTarget(local, name));
      }
      try { fs.rmdirSync(legacy); } catch { /* best-effort */ }
    }
  } catch (err) {
    log.warn(`migrate legacy draft attachments user=${userId} cid=${cid}: ${(err as Error).message}`);
    return;
  }

  for (const name of names) notifyAttachmentDeleted(userId, cid, name);
}

// ── 会话 → 空间归属缓存（同步读取用）─────────────────────────────────────
// 空间化落盘：附件写入口（async）解析会话空间并写入 spaces/<sid>/；同步读/删
// 函数（listAttachments / deleteAttachment / resolveAttachmentAbsPath）查此缓存
// 定位空间目录。会话绑定空间后不迁移，缓存无需过期；IPC 层在请求前 warm。
const _spaceByCid = new Map<string, string>(); // `${uid}:${cid}` → spaceId

export function cachedConversationSpace(uid: string, cid: string): string | undefined {
  return _spaceByCid.get(`${uid}:${cid}`);
}

/** IPC/HTTP 层预热：请求前解析会话空间，使同步读取命中空间目录。 */
export async function warmConversationSpace(uid: string, cid: string): Promise<void> {
  if (!cid || _spaceByCid.has(`${uid}:${cid}`)) return;
  try {
    const { conversationSpaceId } = await import('./chats');
    const sid = await conversationSpaceId(uid, cid);
    if (sid) _spaceByCid.set(`${uid}:${cid}`, sid);
  } catch { /* 预热失败按无空间处理 */ }
}

/** Conversation attachment directory (used by the P3394 bridge to stage
 *  inbound peer artifacts next to the conversation). */
export function attachmentDirForCid(userId: string, cid: string): string {
  if (isPersonalDraftCid(cid)) {
    // Personal drafts are an owner-scoped local pool. They deliberately are not
    // returned by isDraftAttachmentCid, so legacy adopt/migration never sees
    // them as main_chat/projchat drafts.
    return chatAttachmentDraftDir(userId, cid);
  }
  if (isDraftAttachmentCid(cid)) {
    migrateLegacyDraftCloudDir(userId, cid);
    return chatAttachmentDraftDir(userId, cid);
  }
  // Preserve this entry's existing global attachment location without
  // setting projectHint:null: that also clears the conversation's project
  // routing cache, causing the following root guard to read the wrong Run.
  return chatAttachmentDir(userId, cid);
}

const PERSONAL_DRAFT_CID_RE = /^pdraft\.[a-f0-9]{32,96}$/;
const PERSONAL_DRAFT_BINDING_FILE = '.personal-draft.json';

export function isPersonalDraftCid(cid: unknown): cid is string {
  return typeof cid === 'string' && PERSONAL_DRAFT_CID_RE.test(cid);
}

interface PersonalDraftEntry {
  name: string;
  attachmentId: string;
  revision: string;
}

interface PersonalDraftBinding {
  version: 1;
  ownerId: string;
  assistantId: string;
  spaceId: string | null;
  bindingToken: string;
  createdAt: string;
  entries: Record<string, PersonalDraftEntry>;
}

export interface PersonalDraftHandle {
  draftCid: string;
  bindingToken: string;
  assistantId: string;
  spaceId: string | null;
}

export interface PersonalDraftSelection {
  draftCid: string;
  bindingToken: string;
  selected: PersonalDraftEntry[];
}

export interface PersonalDraftAdoption {
  draftCid: string;
  items: Array<PersonalDraftEntry & { destinationName: string }>;
}

function assertPersonalDraftHandle(binding: PersonalDraftBinding, handle: PersonalDraftHandle): void {
  if (binding.assistantId !== handle.assistantId || binding.spaceId !== handle.spaceId
    || !sameDraftToken(binding.bindingToken, handle.bindingToken)) {
    throw new Error('personal draft binding or scope mismatch');
  }
}

function personalDraftBindingFile(userId: string, draftCid: string): string {
  return path.join(chatAttachmentDraftDir(userId, draftCid), PERSONAL_DRAFT_BINDING_FILE);
}

function personalDraftIdentity(draftCid: string, name: string): string {
  return `att_${crypto.createHash('sha256').update(`${draftCid}\0${name}`, 'utf8').digest('hex').slice(0, 32)}`;
}

function validDraftEntry(raw: unknown): PersonalDraftEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.name !== 'string' || typeof row.attachmentId !== 'string' || !row.attachmentId
    || typeof row.revision !== 'string' || !/^[a-f0-9]{64}$/.test(row.revision)) return null;
  if (!parseFolderReference(row.name)) {
    try { if (safeAttachmentName(row.name) !== row.name) return null; } catch { return null; }
  }
  return { name: row.name, attachmentId: row.attachmentId, revision: row.revision };
}

function parsePersonalDraftBinding(userId: string, draftCid: string, raw: unknown): PersonalDraftBinding {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('personal draft binding is corrupt');
  const row = raw as Record<string, any>;
  if (row.version !== 1 || row.ownerId !== userId
    || typeof row.assistantId !== 'string' || !row.assistantId
    || (row.spaceId !== null && (typeof row.spaceId !== 'string' || !row.spaceId))
    || typeof row.bindingToken !== 'string' || !/^[a-f0-9]{64}$/.test(row.bindingToken)
    || typeof row.createdAt !== 'string' || !Number.isFinite(Date.parse(row.createdAt))
    || !row.entries || typeof row.entries !== 'object' || Array.isArray(row.entries)) {
    throw new Error('personal draft binding is corrupt');
  }
  const entries: Record<string, PersonalDraftEntry> = {};
  for (const [name, value] of Object.entries(row.entries)) {
    const entry = validDraftEntry(value);
    if (!entry || entry.name !== name) throw new Error('personal draft binding is corrupt');
    entries[name] = entry;
  }
  return {
    version: 1, ownerId: userId, assistantId: row.assistantId, spaceId: row.spaceId,
    bindingToken: row.bindingToken, createdAt: row.createdAt, entries,
  };
}

function readPersonalDraftBinding(userId: string, draftCid: string): PersonalDraftBinding {
  if (!isPersonalDraftCid(draftCid)) throw new Error('not a personal draft');
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(personalDraftBindingFile(userId, draftCid), 'utf8')); }
  catch { throw new Error('personal draft binding is unavailable'); }
  return parsePersonalDraftBinding(userId, draftCid, raw);
}

async function writePersonalDraftBinding(
  userId: string,
  draftCid: string,
  binding: PersonalDraftBinding,
  isCurrent?: () => boolean,
): Promise<void> {
  const target = personalDraftBindingFile(userId, draftCid);
  // Reuse the repository storage owner's atomic guarded JSON writer.
  await writeJson(target, binding, isCurrent);
  try { fs.chmodSync(target, 0o600); } catch { /* best effort on platforms without POSIX modes */ }
}

function sameDraftToken(expected: string, actual: unknown): boolean {
  if (typeof actual !== 'string' || !/^[a-f0-9]{64}$/.test(actual)) return false;
  return crypto.timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(actual, 'utf8'));
}

function ensureDir(userId: string, cid: string): string {
  const dir = attachmentDirForCid(userId, cid);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function notifyAttachmentDirty(userId: string, cid: string, name: string): void {
  void userId;
  void cid;
  void name;
}

function notifyAttachmentDeleted(userId: string, cid: string, name: string): void {
  void userId;
  void cid;
  void name;
}

function notifyAttachmentDirtyIfSyncable(userId: string, cid: string, name: string): void {
  if (!isDraftAttachmentCid(cid)) notifyAttachmentDirty(userId, cid, name);
}

function notifyAttachmentDeletedIfSyncable(userId: string, cid: string, name: string): void {
  if (!isDraftAttachmentCid(cid)) notifyAttachmentDeleted(userId, cid, name);
}

function uniqueTarget(dir: string, name: string): string {
  let target = path.join(dir, name);
  if (!fs.existsSync(target)) return target;
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  const now = new Date();
  const pad = (v: number) => String(v).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return path.join(dir, `${stem}-${stamp}${ext}`);
}

const attachmentWriteLocks = new Map<string, Promise<void>>();

async function withAttachmentWriteLock<T>(
  userId: string,
  cid: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const key = JSON.stringify([userId, cid]);
  const prev = attachmentWriteLocks.get(key) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  attachmentWriteLocks.set(key, current);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (attachmentWriteLocks.get(key) === current) {
      attachmentWriteLocks.delete(key);
    }
  }
}

function attachmentInfoForPath(absPath: string, name = path.basename(absPath)): AttachmentInfo | null {
  const ext = path.extname(name).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) return null;
  let st: fs.Stats;
  try { st = fs.statSync(absPath); }
  catch { return null; }
  if (!st.isFile()) return null;
  return {
    name,
    bytes: st.size,
    kind: kindOf(ext),
    mtime: Math.floor(st.mtimeMs / 1000),
  };
}

function hashBuffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function hashFile(absPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(absPath);
    s.on('data', (chunk) => h.update(chunk));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

async function findDuplicateByHash(
  dir: string,
  bytes: number,
  sha256: string,
): Promise<AttachmentInfo | null> {
  let items: fs.Dirent[];
  try { items = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return null; }
  items.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  for (const e of items) {
    if (!e.isFile() || e.name.startsWith('.')) continue;
    const ext = path.extname(e.name).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) continue;
    const abs = path.join(dir, e.name);
    let st: fs.Stats;
    try { st = fs.statSync(abs); }
    catch { continue; }
    if (st.size !== bytes) continue;
    try {
      if (await hashFile(abs) === sha256) {
        return attachmentInfoForPath(abs, e.name);
      }
    } catch { /* skip unreadable */ }
  }
  return null;
}

// ── Public API ───────────────────────────────────────────────────────────

/** Create one host-issued personal draft scope. The opaque dotted cid is not
 *  recognized by legacy isDraftAttachmentCid/IPC safeId, so old adopt/migration
 *  and ordinary attachment routes cannot claim it. */
export async function createPersonalDraft(
  userId: string,
  input: { assistantId: string; spaceId: string | null },
): Promise<{ draftCid: string; bindingToken: string }> {
  if (typeof userId !== 'string' || !userId) throw new Error('userId required');
  const assistantId = typeof input?.assistantId === 'string' ? input.assistantId : '';
  if (!assistantId) throw new Error('assistantId required');
  if (!input || !Object.prototype.hasOwnProperty.call(input, 'spaceId')) throw new Error('spaceId required');
  const rawSpaceId = input.spaceId;
  if (rawSpaceId === undefined) throw new Error('spaceId required');
  if (rawSpaceId !== null && (typeof rawSpaceId !== 'string' || !rawSpaceId || rawSpaceId !== rawSpaceId.trim())) {
    throw new Error('invalid spaceId');
  }
  const spaceId: string | null = rawSpaceId;
  const account = captureSessionAccountGuard(userId);
  const scopeProof = createReadInputProof();
  const current = () => { account(); scopeProof.assertCurrent(); return true; };
  const { resolvePersonalBotAgent, validatePersonalBotSpace } = await import('./personal_bot');
  current();
  await resolvePersonalBotAgent(userId, assistantId, { submit: true, proof: scopeProof });
  current();
  await validatePersonalBotSpace(userId, spaceId, assistantId, scopeProof, 'execute');
  current();
  const draftCid = `pdraft.${crypto.randomBytes(24).toString('hex')}`;
  const bindingToken = crypto.randomBytes(32).toString('hex');
  const dir = chatAttachmentDraftDir(userId, draftCid);
  let createdDir = false;
  try {
    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    fs.mkdirSync(dir, { mode: 0o700 });
    createdDir = true;
    await writePersonalDraftBinding(userId, draftCid, {
      version: 1, ownerId: userId, assistantId, spaceId, bindingToken,
      createdAt: new Date().toISOString(), entries: {},
    }, current);
    current();
    return { draftCid, bindingToken };
  } catch (error) {
    // Never clear a pre-existing directory that this call did not create.
    if (createdDir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }
    throw error;
  }
}

async function assertPersonalDraftExecutionScope(
  userId: string,
  binding: PersonalDraftBinding,
  account: () => void,
  proof: ReturnType<typeof createReadInputProof>,
): Promise<void> {
  account();
  const { resolvePersonalBotAgent, validatePersonalBotSpace } = await import('./personal_bot');
  account();
  await resolvePersonalBotAgent(userId, binding.assistantId, { submit: true, proof });
  account();
  await validatePersonalBotSpace(userId, binding.spaceId, binding.assistantId, proof, 'execute');
  account();
  proof.assertCurrent();
}

function assertPersonalDraftPhysicalRoot(userId: string, draftCid: string): void {
  const dir = chatAttachmentDraftDir(userId, draftCid);
  let lst: fs.Stats;
  try { lst = fs.lstatSync(dir); } catch { throw new Error('personal draft unavailable'); }
  if (lst.isSymbolicLink() || !lst.isDirectory()) throw new Error('personal draft is not a local directory');
  const realRoot = fs.realpathSync(userChatAttachmentDraftsDir(userId));
  const realDir = fs.realpathSync(dir);
  if (realDir !== path.join(realRoot, draftCid)) throw new Error('personal draft escaped local draft root');
  try { fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK); }
  catch { throw new Error('personal draft is not writable'); }
}

function personalDraftUniqueTarget(dir: string, name: string): string {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let index = 0; index < 10_000; index += 1) {
    const candidate = path.join(dir, index === 0 ? name : `${stem}-${index}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error('personal draft filename exhausted');
}

async function personalDraftInfoForUpload(
  userId: string,
  draftCid: string,
  dir: string,
  info: AttachmentInfo,
  binding: PersonalDraftBinding,
  account: () => void,
  proof: ReturnType<typeof createReadInputProof>,
  bindingProof: ReturnType<typeof createReadInputProof>,
): Promise<AttachmentInfo> {
  bindingProof.assertCurrent();
  const attachment = await captureStoredAttachmentVersion(dir, info.name);
  const { revision } = attachment;
  bindingProof.assertCurrent();
  const existing = binding.entries[info.name];
  const attachmentId = existing?.attachmentId || personalDraftIdentity(draftCid, info.name);
  binding.entries[info.name] = { name: info.name, attachmentId, revision };
  await writePersonalDraftBinding(userId, draftCid, binding, () => {
    account();
    proof.assertCurrent();
    bindingProof.assertCurrent();
    attachment.assertCurrent();
    return true;
  });
  account();
  proof.assertCurrent();
  return { ...info, attachmentId, revision };
}


export async function uploadAttachment(
  userId: string,
  cid: string,
  name: string,
  raw: Buffer | Uint8Array | null | undefined,
  draft?: PersonalDraftHandle,
): Promise<Result<{ info: AttachmentInfo; reused?: boolean }>> {
  let safeName: string;
  let safeConvId: string;
  try {
    safeName = safeAttachmentName(name);
    safeConvId = safeCid(cid);
  } catch (err) { return { ok: false, error: (err as Error).message }; }

  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
  const ext = path.extname(safeName).toLowerCase();
  const cap = maxBytesFor(ext);
  if (buf.length > cap) {
    return { ok: false, error: t('errors.file_too_large_mb', { mb: Math.round(cap / 1024 / 1024) }) };
  }
  if (TEXT_EXTS.has(ext)) {
    const s = buf.toString('utf8');
    if (Buffer.from(s, 'utf8').length !== buf.length) {
      return { ok: false, error: t('errors.not_utf8') };
    }
  }

  const personalDraft = isPersonalDraftCid(safeConvId);
  if (draft && (!personalDraft || draft.draftCid !== safeConvId)) {
    return { ok: false, error: 'invalid personal draft identity' };
  }
  // Capture the account before any lock wait. Binding/space proofs are captured
  // INSIDE the original per-cid write lock, before this operation's first read.
  const account = personalDraft ? captureSessionAccountGuard(userId) : undefined;
  if (!personalDraft) await warmConversationSpace(userId, safeConvId);

  const incomingHash = hashBuffer(buf);
  return withAttachmentWriteLock(userId, safeConvId, async () => {
    let dir: string;
    let binding: PersonalDraftBinding | undefined;
    let bindingProof: ReturnType<typeof createReadInputProof> | undefined;
    let scopeProof: ReturnType<typeof createReadInputProof> | undefined;
    if (personalDraft) {
      dir = chatAttachmentDraftDir(userId, safeConvId);
      try {
        assertPersonalDraftPhysicalRoot(userId, safeConvId);
        bindingProof = createReadInputProof();
        bindingProof.file(personalDraftBindingFile(userId, safeConvId));
        binding = readPersonalDraftBinding(userId, safeConvId);
        if (draft) assertPersonalDraftHandle(binding, draft);
        scopeProof = createReadInputProof();
        await assertPersonalDraftExecutionScope(userId, binding, account!, scopeProof);
        bindingProof.assertCurrent();
        scopeProof.assertCurrent();
      } catch { return { ok: false, error: 'personal draft scope unavailable' }; }
    } else {
      dir = ensureDir(userId, safeConvId);
    }

    const duplicate = await findDuplicateByHash(dir, buf.length, incomingHash);
    if (duplicate) {
      log.info(`upload dedupe user=${userId} cid=${safeConvId} reuse=${duplicate.name} bytes=${duplicate.bytes}`);
      if (personalDraft) {
        try {
          return {
            ok: true,
            info: await personalDraftInfoForUpload(
              userId, safeConvId, dir, duplicate, binding!, account!, scopeProof!, bindingProof!,
            ),
            reused: true,
          };
        } catch { return { ok: false, error: 'personal draft scope unavailable' }; }
      }
      return { ok: true, info: duplicate, reused: true };
    }

    const target = personalDraft ? personalDraftUniqueTarget(dir, safeName) : uniqueTarget(dir, safeName);
    const finalName = path.basename(target);
    if (personalDraft) {
      try {
        // Recheck the same operation-local proofs after the dedupe await,
        // immediately before creating bytes.
        account!();
        bindingProof!.assertCurrent();
        scopeProof!.assertCurrent();
      } catch { return { ok: false, error: 'personal draft scope unavailable' }; }
    }
    try { fs.writeFileSync(target, buf, personalDraft ? { flag: 'wx' } : undefined); }
    catch (err) {
      try {
        if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      } catch { /* best-effort */ }
      return { ok: false, error: (err as Error).message };
    }

    const st = fs.statSync(target);
    const kind = kindOf(ext);
    log.info(`upload user=${userId} cid=${safeConvId} name=${finalName} kind=${kind} bytes=${st.size}`);
    notifyAttachmentDirtyIfSyncable(userId, safeConvId, finalName);
    const info: AttachmentInfo = {
      name: finalName,
      bytes: st.size,
      kind,
      mtime: Math.floor(st.mtimeMs / 1000),
    };
    if (personalDraft) {
      try {
        return {
          ok: true,
          info: await personalDraftInfoForUpload(
            userId, safeConvId, dir, info, binding!, account!, scopeProof!, bindingProof!,
          ),
        };
      } catch {
        // Do not leave a new file without its owner metadata receipt.
        try {
          const remaining = fs.lstatSync(target);
          if (remaining.dev === st.dev && remaining.ino === st.ino) fs.unlinkSync(target);
        } catch { /* best effort */ }
        return { ok: false, error: 'personal draft scope unavailable' };
      }
    }
    return { ok: true, info };
  });
}

/** Validate a selected personal-draft set against the owner-issued binding,
 *  exact current bytes and original assistant/space authority. Throws on any
 *  mismatch; success is only a pre-submit selection receipt, not an adoption. */
export async function verifyPersonalDraftSelection(
  userId: string,
  input: PersonalDraftHandle & Pick<PersonalDraftSelection, 'selected'>,
): Promise<{ ok: true; draftCid: string; items: Array<PersonalDraftEntry & { bytes: number }>; assertCurrent(): void }> {
  const draftCid = typeof input?.draftCid === 'string' ? input.draftCid : '';
  if (!isPersonalDraftCid(draftCid)) throw new Error('invalid personal draft');
  // Validate the physical draft root before reading its binding metadata.
  assertPersonalDraftPhysicalRoot(userId, draftCid);
  const bindingProof = createReadInputProof();
  bindingProof.file(personalDraftBindingFile(userId, draftCid));
  const binding = readPersonalDraftBinding(userId, draftCid);
  assertPersonalDraftHandle(binding, input);
  const { assistantId, spaceId } = binding;
  if (!Array.isArray(input?.selected)) throw new Error('personal draft selection is required');
  const account = captureSessionAccountGuard(userId);
  const proof = createReadInputProof();
  const { resolvePersonalBotAgent, validatePersonalBotSpace } = await import('./personal_bot');
  account();
  await resolvePersonalBotAgent(userId, assistantId, { submit: true, proof });
  account();
  await validatePersonalBotSpace(userId, spaceId, assistantId, proof, 'execute');
  account();
  proof.assertCurrent();
  bindingProof.assertCurrent();
  const dir = chatAttachmentDraftDir(userId, draftCid);
  let realRoot = '';
  let realDir = '';
  try {
    realRoot = fs.realpathSync(userChatAttachmentDraftsDir(userId));
    realDir = fs.realpathSync(dir);
  } catch { throw new Error('personal draft unavailable'); }
  if (realDir !== path.join(realRoot, draftCid)) throw new Error('personal draft escaped local draft root');
  const items: Array<{ attachmentId: string; name: string; revision: string; bytes: number }> = [];
  const assertFiles: Array<() => void> = [];
  const used = new Set<string>();
  for (const selected of input.selected) {
    if (!selected || typeof selected.attachmentId !== 'string' || typeof selected.name !== 'string'
      || typeof selected.revision !== 'string') throw new Error('invalid personal draft selection');
    const entry = binding.entries[selected.name];
    if (!entry || entry.attachmentId !== selected.attachmentId || entry.revision !== selected.revision) {
      throw new Error('personal draft selection version mismatch');
    }
    if (used.has(entry.attachmentId)) throw new Error('duplicate personal draft selection');
    used.add(entry.attachmentId);
    const actual = await captureStoredAttachmentVersion(dir, entry.name);
    if (actual.revision !== entry.revision) throw new Error('personal draft revision changed');
    assertFiles.push(actual.assertCurrent);
    items.push({ ...entry, bytes: actual.bytes });
  }
  const assertCurrent = () => {
    account();
    proof.assertCurrent();
    bindingProof.assertCurrent();
    for (const assertFile of assertFiles) assertFile();
  };
  assertCurrent();
  return { ok: true, draftCid, items, assertCurrent };
}

function captureRegularAttachment(file: string): () => void {
  const identity = () => {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile()) throw new Error('personal attachment path is not a regular file');
    return [fs.realpathSync(file), stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  };
  const original = identity();
  return () => {
    if (identity() !== original) throw new Error('personal attachment bytes changed');
  };
}

interface AttachmentVersion {
  revision: string;
  bytes: number;
  fileCount: number;
  assertCurrent(): void;
}

async function captureFolderVersion(snapshot: string): Promise<AttachmentVersion> {
  const proof = createReadInputProof();
  const files: Array<() => void> = [];
  const digest = crypto.createHash('sha256');
  let bytes = 0;
  async function walk(dir: string, relative: string): Promise<void> {
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('personal attachment is not a folder snapshot');
    proof.directory(dir);
    digest.update(JSON.stringify(['dir', relative]));
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const target = path.join(dir, entry.name);
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { await walk(target, child); continue; }
      if (!entry.isFile()) throw new Error('personal attachment is not a regular folder snapshot');
      const assertFile = captureRegularAttachment(target);
      bytes += fs.statSync(target).size;
      if (files.length >= MAX_FOLDER_IMPORT_FILES || bytes > MAX_FOLDER_IMPORT_BYTES) throw new Error('personal folder snapshot exceeds limits');
      digest.update(JSON.stringify(['file', child, await hashFile(target)]));
      files.push(assertFile);
    }
  }
  await walk(snapshot, '');
  const assertCurrent = () => {
    proof.assertCurrent();
    for (const assertFile of files) assertFile();
  };
  assertCurrent();
  return { revision: digest.digest('hex'), bytes, fileCount: files.length, assertCurrent };
}

async function captureStoredAttachmentVersion(directory: string, name: string): Promise<AttachmentVersion> {
  const folder = parseFolderReference(name);
  if (folder) {
    const proof = createReadInputProof();
    proof.file(folderIndexPath(directory));
    const record = readFolderIndex(directory).find(row => row.id === folder.id && row.name === folder.displayName);
    if (!record) throw Object.assign(new Error('personal folder snapshot is unavailable'), { code: 'ENOENT' });
    const snapshot = await captureFolderVersion(path.join(folderStorageDir(directory), folder.id));
    if (record.bytes !== snapshot.bytes || record.fileCount !== snapshot.fileCount) throw new Error('personal folder snapshot index changed');
    proof.assertCurrent();
    return { ...snapshot, assertCurrent() { proof.assertCurrent(); snapshot.assertCurrent(); } };
  }
  const file = path.join(directory, safeAttachmentName(name));
  const assertCurrent = captureRegularAttachment(file);
  if (path.dirname(fs.realpathSync(file)) !== fs.realpathSync(directory)) throw new Error('personal draft escaped its physical root');
  const bytes = fs.statSync(file).size;
  const revision = await hashFile(file);
  assertCurrent();
  return { revision, bytes, fileCount: 1, assertCurrent };
}

/** Destination names are allocated before the pin is written, and survive retries.
 * The token is intentionally excluded from the durable plan. */
export function personalDraftAdoptionPlan(
  requestId: string, draftCid: string, selected: readonly PersonalDraftEntry[],
): PersonalDraftAdoption {
  if (!isPersonalDraftCid(draftCid) || !Array.isArray(selected) || !selected.length || selected.length > 64) {
    throw new Error('invalid personal draft selection');
  }
  const seen = new Set<string>();
  const items = selected.map(raw => {
    const entry = validDraftEntry(raw);
    if (!entry || !/^att_[a-f0-9]{32}$/.test(entry.attachmentId) || seen.has(entry.attachmentId)) {
      throw new Error('invalid personal draft attachment');
    }
    seen.add(entry.attachmentId);
    const suffix = hashBuffer(Buffer.from(JSON.stringify([requestId, draftCid, entry.attachmentId]))).slice(0, 16);
    const folder = parseFolderReference(entry.name);
    const ext = folder ? '' : path.extname(entry.name);
    const stem = Array.from(entry.name.slice(0, -ext.length)).slice(0, 46).join('');
    const destinationName = folder ? folderReference(`folder-${suffix}`, folder.displayName)
      : safeAttachmentName(`${stem}-${suffix}${ext}`);
    return { ...entry, destinationName };
  });
  return { draftCid, items };
}

export async function captureAdoptedPersonalDraft(
  userId: string, cid: string, projectId: string | null, spaceId: string | null, plan: PersonalDraftAdoption,
): Promise<() => void> {
  const directory = chatAttachmentDirForConversation(userId, cid, projectId, spaceId);
  const checks = [];
  for (const item of plan.items) {
    const version = await captureStoredAttachmentVersion(directory, item.destinationName);
    if (version.revision !== item.revision) throw new Error('adopted attachment bytes changed');
    checks.push(version.assertCurrent);
  }
  return () => { for (const check of checks) check(); };
}

/** Resume an original pinned set without overwrite or duplicate copies. A
 * temporary copy is never visible to readers until verified and linked. */
export async function adoptPersonalDraftSelection(
  userId: string,
  target: { cid: string; projectId: string | null; spaceId: string | null; assistantId: string },
  plan: PersonalDraftAdoption,
  bindingToken: string,
  assertRoute: () => void,
): Promise<void> {
  const source = await verifyPersonalDraftSelection(userId, {
    draftCid: plan.draftCid,
    bindingToken,
    assistantId: target.assistantId,
    spaceId: target.spaceId,
    selected: plan.items,
  });
  const current = () => { assertRoute(); source.assertCurrent(); };
  const dest = chatAttachmentDirForConversation(userId, target.cid, target.projectId, target.spaceId);
  const draft = chatAttachmentDraftDir(userId, plan.draftCid);
  await withAttachmentWriteLock(userId, target.cid, async () => {
    current();
    fs.mkdirSync(dest, { recursive: true });
    for (const item of plan.items) {
      current();
      const folder = parseFolderReference(item.name);
      const targetFolder = parseFolderReference(item.destinationName);
      if (folder && targetFolder) {
        const storage = folderStorageDir(dest);
        fs.mkdirSync(storage, { recursive: true });
        const snapshot = path.join(storage, targetFolder.id);
        if (!fs.existsSync(snapshot)) {
          const staging = path.join(storage, `.${crypto.randomBytes(12).toString('hex')}.folder-tmp`);
          try {
            await fs.promises.cp(path.join(folderStorageDir(draft), folder.id), staging,
              { recursive: true, force: false, errorOnExist: true });
            const copied = await captureFolderVersion(staging);
            if (copied.revision !== item.revision) throw new Error('personal draft folder revision changed');
            current();
            if (!fs.existsSync(snapshot)) fs.renameSync(staging, snapshot);
          } finally {
            await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
          }
        }
        const copied = await captureFolderVersion(snapshot);
        if (copied.revision !== item.revision) throw new Error('personal draft folder destination conflict');
        current(); copied.assertCurrent();
        const records = readFolderIndex(dest);
        const existing = records.find(row => row.id === targetFolder.id);
        if (existing && (existing.name !== targetFolder.displayName || existing.bytes !== copied.bytes || existing.fileCount !== copied.fileCount)) {
          throw new Error('personal draft folder index conflict');
        }
        if (!existing) writeFolderIndex(dest, [...records, {
          id: targetFolder.id, name: targetFolder.displayName, bytes: copied.bytes, fileCount: copied.fileCount,
          mtime: Math.floor(Date.now() / 1000),
        }]);
        continue;
      }
      const file = path.join(dest, item.destinationName);
      const tmp = path.join(dest, `.${crypto.randomBytes(12).toString('hex')}.attachment-tmp`);
      await fs.promises.copyFile(path.join(draft, item.name), tmp, fs.constants.COPYFILE_EXCL);
      try {
        if (await hashFile(tmp) !== item.revision) throw new Error('personal draft copy revision changed');
        current();
        try { await fs.promises.link(tmp, file); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        const assertFile = captureRegularAttachment(file);
        if (await hashFile(file) !== item.revision) throw new Error('personal draft attachment destination conflict');
        assertFile();
        notifyAttachmentDirtyIfSyncable(userId, target.cid, item.destinationName);
      } finally {
        await fs.promises.unlink(tmp).catch(() => undefined);
      }
    }
    current();
  });
}

export async function importAttachmentFromPath(
  userId: string,
  cid: string,
  sourcePath: string,
  name?: string,
): Promise<Result<{ info: AttachmentInfo; reused?: boolean }>> {
  let safeName: string;
  let safeConvId: string;
  try {
    safeName = safeAttachmentName(name || path.basename(sourcePath || ''));
    safeConvId = safeCid(cid);
  } catch (err) { return { ok: false, error: (err as Error).message }; }

  const absSource = path.resolve(String(sourcePath || ''));
  let sourceStat: fs.Stats;
  try { sourceStat = fs.statSync(absSource); }
  catch { return { ok: false, error: 'file not found' }; }
  if (!sourceStat.isFile()) return { ok: false, error: 'file not found' };

  const ext = path.extname(safeName).toLowerCase();
  const cap = maxBytesFor(ext);
  if (sourceStat.size > cap) {
    return { ok: false, error: t('errors.file_too_large_mb', { mb: Math.round(cap / 1024 / 1024) }) };
  }
  if (TEXT_EXTS.has(ext)) {
    let buf: Buffer;
    try { buf = fs.readFileSync(absSource); }
    catch (err) { return { ok: false, error: (err as Error).message }; }
    const s = buf.toString('utf8');
    if (Buffer.from(s, 'utf8').length !== buf.length) {
      return { ok: false, error: t('errors.not_utf8') };
    }
  }

  return withAttachmentWriteLock(userId, safeConvId, async () => {
    // 空间化落盘：解析会话空间并缓存，附件导入空间目录
    await warmConversationSpace(userId, safeConvId);
    const dir = ensureDir(userId, safeConvId);
    let incomingHash: string;
    try { incomingHash = await hashFile(absSource); }
    catch (err) { return { ok: false, error: (err as Error).message }; }

    const duplicate = await findDuplicateByHash(dir, sourceStat.size, incomingHash);
    if (duplicate) {
      log.info(`import dedupe user=${userId} cid=${safeConvId} reuse=${duplicate.name} bytes=${duplicate.bytes}`);
      return { ok: true, info: duplicate, reused: true };
    }

    const target = uniqueTarget(dir, safeName);
    const finalName = path.basename(target);
    try { fs.copyFileSync(absSource, target); }
    catch (err) {
      try {
        if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      } catch { /* best-effort */ }
      return { ok: false, error: (err as Error).message };
    }

    const st = fs.statSync(target);
    const kind = kindOf(ext);
    log.info(`import user=${userId} cid=${safeConvId} name=${finalName} kind=${kind} bytes=${st.size}`);
    notifyAttachmentDirtyIfSyncable(userId, safeConvId, finalName);
    return {
      ok: true,
      info: {
        name: finalName,
        bytes: st.size,
        kind,
        mtime: Math.floor(st.mtimeMs / 1000),
      },
    };
  });
}

export interface AttachmentFolderFile {
  /** Absolute source path selected from the local folder. */
  abs: string;
  /** Path relative to the selected folder, for progress and diagnostics. */
  rel: string;
}

/**
 * Recursively enumerate uploadable files from a user-selected folder.
 * Symlinks and hidden entries are deliberately ignored: attachments are
 * copied, and following a link would disclose files outside the selected root.
 */
export async function collectImportableAttachmentFilesFromDir(absDir: string): Promise<AttachmentFolderFile[]> {
  const out: AttachmentFolderFile[] = [];
  const compareNames = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

  async function walk(dir: string, rel: string): Promise<void> {
    if (out.length >= MAX_FOLDER_IMPORT_FILES) return;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
    catch { return; }
    entries.sort((a, b) => compareNames(a.name, b.name));
    for (const entry of entries) {
      if (out.length >= MAX_FOLDER_IMPORT_FILES) return;
      if (entry.name.startsWith('.')) continue;
      const entryRel = rel ? path.join(rel, entry.name) : entry.name;
      const entryAbs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!FOLDER_IMPORT_IGNORED_DIRS.has(entry.name)) await walk(entryAbs, entryRel);
      } else if (entry.isFile() && ALLOWED_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        out.push({ abs: entryAbs, rel: entryRel });
      }
    }
  }

  await walk(path.resolve(absDir), '');
  return out;
}

/**
 * Copy a selected folder into the conversation attachment pool as one stable
 * attachment. The source is never retained as a live path grant: this makes
 * the sent message reproducible even after the user edits, moves, or deletes
 * the original folder.
 */
export async function importFolderAttachment(
  userId: string,
  cid: string,
  sourcePath: string,
  draft?: PersonalDraftHandle,
): Promise<Result<{ info: AttachmentInfo }>> {
  let safeConvId: string;
  try { safeConvId = safeCid(cid); }
  catch (err) { return { ok: false, error: (err as Error).message }; }

  const source = path.resolve(String(sourcePath || ''));
  let sourceStat: fs.Stats;
  try { sourceStat = fs.lstatSync(source); }
  catch { return { ok: false, error: 'folder not found' }; }
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) return { ok: false, error: 'folder not found' };
  const sourceName = path.basename(source);
  if (!sourceName || sourceName.length > MAX_FILENAME_LEN) return { ok: false, error: 'invalid folder name' };
  if (isPersonalDraftCid(safeConvId) && (!draft || draft.draftCid !== safeConvId)) {
    return { ok: false, error: 'invalid personal draft identity' };
  }
  const account = draft ? captureSessionAccountGuard(userId) : () => undefined;

  return withAttachmentWriteLock(userId, safeConvId, async () => {
    let binding: PersonalDraftBinding | undefined;
    const proof = createReadInputProof();
    const bindingProof = createReadInputProof();
    const current = () => { account(); proof.assertCurrent(); bindingProof.assertCurrent(); };
    if (draft) {
      try {
        assertPersonalDraftPhysicalRoot(userId, safeConvId);
        bindingProof.file(personalDraftBindingFile(userId, safeConvId));
        binding = readPersonalDraftBinding(userId, safeConvId);
        assertPersonalDraftHandle(binding, draft);
        await assertPersonalDraftExecutionScope(userId, binding, account, proof);
        current();
      } catch { return { ok: false, error: 'personal draft scope unavailable' }; }
    } else {
      await warmConversationSpace(userId, safeConvId);
    }
    const attachmentDir = draft ? chatAttachmentDraftDir(userId, safeConvId) : ensureDir(userId, safeConvId);
    const storage = folderStorageDir(attachmentDir);
    fs.mkdirSync(storage, { recursive: true });
    const id = `folder-${Date.now().toString(36)}-${crypto.randomBytes(8).toString('hex')}`;
    const staging = path.join(storage, `.${id}.tmp`);
    const snapshot = path.join(storage, id);
    let fileCount = 0;
    let bytes = 0;

    const cleanup = () => {
      try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* best-effort */ }
    };
    const copy = (from: string, to: string): void => {
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(from, { withFileTypes: true }); }
      catch (err) { throw new Error(`cannot read folder: ${(err as Error).message}`); }
      entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        if (entry.isSymbolicLink()) continue;
        const fromEntry = path.join(from, entry.name);
        const toEntry = path.join(to, entry.name);
        if (entry.isDirectory()) {
          if (FOLDER_IMPORT_IGNORED_DIRS.has(entry.name)) continue;
          fs.mkdirSync(toEntry, { recursive: true });
          copy(fromEntry, toEntry);
          continue;
        }
        if (!entry.isFile()) continue;
        let stat: fs.Stats;
        try { stat = fs.statSync(fromEntry); }
        catch { continue; }
        if (fileCount >= MAX_FOLDER_IMPORT_FILES) throw new Error(`folder contains more than ${MAX_FOLDER_IMPORT_FILES} files`);
        if (bytes + stat.size > MAX_FOLDER_IMPORT_BYTES) {
          throw new Error(`folder exceeds ${Math.round(MAX_FOLDER_IMPORT_BYTES / 1024 / 1024)}MB`);
        }
        fs.copyFileSync(fromEntry, toEntry);
        fileCount += 1;
        bytes += stat.size;
      }
    };

    try {
      fs.mkdirSync(staging, { recursive: true });
      copy(source, staging);
      current();
      fs.renameSync(staging, snapshot);
      const record: FolderAttachmentRecord = {
        id,
        name: sourceName,
        bytes,
        fileCount,
        mtime: Math.floor(Date.now() / 1000),
      };
      const records = readFolderIndex(attachmentDir);
      records.push(record);
      writeFolderIndex(attachmentDir, records);
      notifyAttachmentDirtyIfSyncable(userId, safeConvId, folderReference(id, sourceName));
      log.info(`folder import user=${userId} cid=${safeConvId} name=${sourceName} files=${fileCount} bytes=${bytes}`);
      const info = folderInfo(record);
      return { ok: true, info: binding
        ? await personalDraftInfoForUpload(userId, safeConvId, attachmentDir, info, binding, account, proof, bindingProof)
        : info };
    } catch (err) {
      cleanup();
      try { fs.rmSync(snapshot, { recursive: true, force: true }); } catch { /* best-effort */ }
      return { ok: false, error: (err as Error).message };
    }
  });
}

/** Original picker/drag inputs are admitted into their fixed personal pool. */
export async function importPersonalDraftPath(
  userId: string, draft: PersonalDraftHandle, sourcePath: string, name?: string,
  trustedLibrary = false,
): Promise<Result<{ info: AttachmentInfo }>> {
  try {
    if (!path.isAbsolute(sourcePath)) throw new Error('invalid attachment path');
    const scope = await verifyPersonalDraftSelection(userId, { ...draft, selected: [] });
    const stat = fs.lstatSync(sourcePath);
    // Trusted Library callers have already resolved the path inside a managed
    // personal or workspace Library root. That admission covers folders too;
    // user-picked local directories still require an explicit granted root.
    if (!trustedLibrary) {
      const { denyReason } = await import('./granted_roots');
      const denied = denyReason(sourcePath);
      if (denied) throw new Error(denied);
    }
    if (stat.isDirectory()) {
      scope.assertCurrent();
      return importFolderAttachment(userId, draft.draftCid, sourcePath, draft);
    }
    if (!stat.isFile()) throw new Error('not a file');
    const chosenName = safeAttachmentName(name || path.basename(sourcePath));
    const cap = maxBytesFor(path.extname(chosenName));
    if (stat.size > cap) throw new Error(t('errors.file_too_large_mb', { mb: Math.round(cap / 1024 / 1024) }));
    const currentFile = captureRegularAttachment(sourcePath);
    const bytes = await fs.promises.readFile(sourcePath);
    currentFile();
    scope.assertCurrent();
    return uploadAttachment(userId, draft.draftCid, chosenName, bytes, draft);
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

export function listAttachments(userId: string, cid: string): AttachmentInfo[] {
  let safeConvId: string;
  try { safeConvId = safeCid(cid); }
  catch { return []; }
  const dir = attachmentDirForCid(userId, safeConvId);
  let items: fs.Dirent[];
  try { items = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return []; }
  items.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  const out: AttachmentInfo[] = [];
  for (const e of items) {
    if (!e.isFile()) continue;
    if (e.name.startsWith('.')) continue;  // skip any lingering legacy sibling
    const ext = path.extname(e.name).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) continue;
    try {
      const st = fs.statSync(path.join(dir, e.name));
      out.push({
        name: e.name,
        bytes: st.size,
        kind: kindOf(ext),
        mtime: Math.floor(st.mtimeMs / 1000),
      });
    } catch { /* skip unreadable */ }
  }
  for (const record of readFolderIndex(dir)) out.push(folderInfo(record));
  out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return out;
}

/**
 * Same as listAttachments, minus files that are already referenced by any
 * user message in the conversation's jsonl. Used by the chip area
 * (`/api/conversations/:cid/attachments`) to restore only the "uploaded but
 * not yet sent" pool on app restart — without also re-chiping files that
 * already belong to prior messages.
 */
export function listPendingAttachments(userId: string, cid: string): AttachmentInfo[] {
  const all = listAttachments(userId, cid);
  if (!all.length) return all;

  let safeConvId: string;
  try { safeConvId = safeCid(cid); }
  catch { return all; }

  const committed = new Set<string>();
  const jsonlPath = conversationMessageReadFile(userId, safeConvId);
  let raw: string;
  try { raw = fs.readFileSync(jsonlPath, 'utf8'); }
  catch { return all; }  // new conv, no messages yet → everything is pending

  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const rec = JSON.parse(s) as { attachments?: unknown };
      if (Array.isArray(rec.attachments)) {
        for (const name of rec.attachments) {
          if (typeof name === 'string') committed.add(name);
        }
      }
    } catch { /* skip malformed line */ }
  }

  return all.filter((a) => !committed.has(a.name));
}

export function deleteAttachment(userId: string, cid: string, name: string): Result {
  let safeConvId: string;
  try {
    safeConvId = safeCid(cid);
  } catch (err) { return { ok: false, error: (err as Error).message }; }
  const dir = attachmentDirForCid(userId, safeConvId);
  const folder = parseFolderReference(name);
  if (folder) {
    const records = readFolderIndex(dir);
    const record = records.find((item) => item.id === folder.id);
    if (!record) return { ok: false, error: 'not found' };
    try { fs.rmSync(path.join(folderStorageDir(dir), record.id), { recursive: true, force: true }); }
    catch (err) { return { ok: false, error: (err as Error).message }; }
    const remaining = records.filter((item) => item.id !== record.id);
    try {
      if (remaining.length) writeFolderIndex(dir, remaining);
      else fs.rmSync(folderStorageDir(dir), { recursive: true, force: true });
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    }
    catch (err) { return { ok: false, error: (err as Error).message }; }
    notifyAttachmentDeletedIfSyncable(userId, safeConvId, name);
    return { ok: true };
  }
  let safeName: string;
  try { safeName = safeAttachmentName(name); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  const p = path.join(dir, safeName);
  if (!fs.existsSync(p)) return { ok: false, error: 'not found' };
  try { fs.unlinkSync(p); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  // Drop the lazy file_cache entry for this source (if any was materialised).
  try { invalidateFileCache(userId, p); }
  catch (err) { log.warn(`invalidate cache ${p}: ${(err as Error).message}`); }
  // Remove the per-cid directory if this was the last attachment — leaving
  // empty `chat_attachments/<cid>/` shells around violates the "no payload,
  // no directory" expectation, and the user has no UI to clean them up.
  try {
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch { /* best-effort */ }
  notifyAttachmentDeletedIfSyncable(userId, safeConvId, safeName);
  return { ok: true };
}

/**
 * Resolve (uid, cid, name) → absolute on-disk path, with every guard rail the
 * `chat-media://` protocol handler needs:
 *   - safeCid / safeAttachmentName reject path separators, traversal names,
 *     empty strings, non-whitelisted extensions
 *   - After `path.resolve` the final abs path MUST still live under the cid
 *     dir (belt-and-braces anti-traversal; the name checks above already
 *     block `..` but a defensive `path.relative` check survives future edits)
 *   - File must exist and be a regular file
 *
 * Returns `{ok:true, absPath, kind}` on success. Errors use codes suitable
 * for HTTP status mapping by the protocol handler:
 *   'bad_input' → 400, 'forbidden' → 403, 'not_found' → 404
 */
export function resolveAttachmentAbsPath(
  userId: string,
  cid: string,
  name: string,
): Result<{ absPath: string; kind: AttachmentKind }> | { ok: false; code: 'bad_input' | 'forbidden' | 'not_found'; error: string } {
  let safeConvId: string;
  try {
    safeConvId = safeCid(cid);
  } catch (err) {
    return { ok: false, code: 'bad_input', error: (err as Error).message };
  }
  const root = path.resolve(attachmentDirForCid(userId, safeConvId));
  const folder = parseFolderReference(name);
  if (folder) {
    const record = readFolderIndex(root).find((item) => item.id === folder.id);
    if (!record) return { ok: false, code: 'not_found', error: 'not found' };
    const absPath = path.resolve(folderStorageDir(root), record.id);
    return { ok: true, absPath, kind: 'folder' };
  }
  let safeName: string;
  try { safeName = safeAttachmentName(name); }
  catch (err) { return { ok: false, code: 'bad_input', error: (err as Error).message }; }
  const abs = path.resolve(root, safeName);
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, code: 'forbidden', error: 'path traversal blocked' };
  }
  let stat: fs.Stats;
  try { stat = fs.statSync(abs); }
  catch { return { ok: false, code: 'not_found', error: 'not found' }; }
  if (!stat.isFile()) return { ok: false, code: 'not_found', error: 'not a file' };
  const ext = path.extname(safeName).toLowerCase();
  return { ok: true, absPath: abs, kind: kindOf(ext) };
}

/**
 * Resolve an arbitrary absolute local path → streamable media file, for the
 * `chat-media://local/<abs-path>` protocol route. Unlike per-cid attachments
 * this serves files from anywhere on the user's machine — but only when they
 * look like media (image, video, or audio extension) and aren't obscenely large.
 *
 * Threat model: the user runs the LLM on their own machine; worst case is
 * the LLM asks the renderer to display one of the user's own files. Not
 * exfiltration. No dir whitelist; the extension + size checks are the only
 * gates.
 *
 * Accepts: absolute path (caller has already decoded URL + OS-normalized)
 * Rejects: relative paths, non-existent targets, non-file targets,
 *          non-media extensions, files over the per-kind cap.
 */
export function resolveLocalMediaPath(
  absPath: string,
): { ok: true; absPath: string; kind: 'image' | 'video' | 'audio' } | { ok: false; code: 'bad_input' | 'not_found' | 'too_large'; error: string } {
  if (typeof absPath !== 'string' || !absPath) {
    return { ok: false, code: 'bad_input', error: 'path required' };
  }
  if (!path.isAbsolute(absPath)) {
    return { ok: false, code: 'bad_input', error: 'path must be absolute' };
  }
  const normalized = path.resolve(absPath);
  const ext = path.extname(normalized).toLowerCase();
  if (!LOCAL_DISPLAY_IMAGE_EXTS.has(ext) && !VIDEO_EXTS.has(ext) && !AUDIO_EXTS.has(ext)) {
    return { ok: false, code: 'bad_input', error: `unsupported extension: ${ext || '(none)'}` };
  }
  let stat: fs.Stats;
  try { stat = fs.statSync(normalized); }
  catch { return { ok: false, code: 'not_found', error: 'not found' }; }
  if (!stat.isFile()) return { ok: false, code: 'not_found', error: 'not a file' };
  const cap = LOCAL_DISPLAY_IMAGE_EXTS.has(ext) ? MAX_BYTES_IMAGE : maxBytesFor(ext);
  if (stat.size > cap) {
    const mb = Math.round(cap / 1024 / 1024);
    return { ok: false, code: 'too_large', error: `file exceeds ${mb}MB cap` };
  }
  if (ext === '.svg') {
    let body: string;
    try { body = fs.readFileSync(normalized, 'utf8'); }
    catch { return { ok: false, code: 'not_found', error: 'not found' }; }
    // Do not run markup-pattern checks across opaque raster base64 payloads;
    // arbitrary encoded bytes can coincidentally end with text like `onfoo=`.
    const bodyForSafety = body.replace(
      /data:image\/(?:png|jpe?g|webp|gif);base64,[a-z0-9+/=\r\n]+/gi,
      'data:image/png;base64,',
    );
    // Local SVGs render inside an <img>, but still reject active/remote content.
    if (
      /<!DOCTYPE\b|<!ENTITY\b|<script\b|<foreignObject\b|<(?:iframe|object|embed)\b/i.test(bodyForSafety)
      || /\bon[a-z]+\s*=/i.test(bodyForSafety)
      || /javascript\s*:|data\s*:\s*text\/html/i.test(bodyForSafety)
      || /(?:href|xlink:href|src)\s*=\s*["']\s*(?:https?:|\/\/)/i.test(bodyForSafety)
      || /(?:@import|url\s*\()\s*["']?\s*(?:https?:|\/\/)/i.test(bodyForSafety)
    ) {
      return { ok: false, code: 'bad_input', error: 'unsafe SVG content' };
    }
  }
  const kind = VIDEO_EXTS.has(ext) ? 'video' : (AUDIO_EXTS.has(ext) ? 'audio' : 'image');
  return { ok: true, absPath: normalized, kind };
}

/**
 * Make a passive local SVG self-contained before returning it to an <img>.
 * Chromium intentionally blocks external subresources for SVG-as-image, so
 * legacy local SVG previews with relative PNG hrefs otherwise render only
 * their labels. New previews should already be self-contained.
 */
export function materializeLocalDisplaySvg(
  absPath: string,
): { ok: true; body: string } | { ok: false; code: 'bad_input' | 'not_found' | 'too_large'; error: string } {
  const resolved = resolveLocalMediaPath(absPath);
  if (!resolved.ok) {
    const err = resolved as { code: 'bad_input' | 'not_found' | 'too_large'; error: string };
    return { ok: false, code: err.code, error: err.error };
  }
  if (path.extname(resolved.absPath).toLowerCase() !== '.svg') {
    return { ok: false, code: 'bad_input', error: 'path is not an SVG' };
  }

  let body: string;
  try { body = fs.readFileSync(resolved.absPath, 'utf8'); }
  catch { return { ok: false, code: 'not_found', error: 'not found' }; }

  const root = path.dirname(resolved.absPath);
  let inlineError: { code: 'bad_input' | 'not_found' | 'too_large'; error: string } | null = null;
  let refCount = 0;
  body = body.replace(
    /(<image\b[^>]*?\b(?:href|xlink:href)\s*=\s*)(["'])([^"']*)\2/gi,
    (full, prefix: string, quote: string, rawRef: string) => {
      if (inlineError) return full;
      const ref = String(rawRef || '').trim();
      if (/^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(ref)) return full;
      refCount += 1;
      if (refCount > 20) {
        inlineError = { code: 'too_large', error: 'SVG contains too many image references' };
        return full;
      }
      if (!ref || ref.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith('//')) {
        inlineError = { code: 'bad_input', error: 'unsupported SVG image reference' };
        return full;
      }
      const decodedRef = ref.replace(/&amp;/g, '&');
      const imageAbs = path.resolve(root, decodedRef);
      const rel = path.relative(root, imageAbs);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        inlineError = { code: 'bad_input', error: 'SVG image reference escapes its directory' };
        return full;
      }
      const imageExt = path.extname(imageAbs).toLowerCase();
      if (!IMAGE_EXTS.has(imageExt)) {
        inlineError = { code: 'bad_input', error: `unsupported SVG image extension: ${imageExt || '(none)'}` };
        return full;
      }
      let stat: fs.Stats;
      try { stat = fs.statSync(imageAbs); }
      catch {
        inlineError = { code: 'not_found', error: 'SVG image reference not found' };
        return full;
      }
      if (!stat.isFile()) {
        inlineError = { code: 'not_found', error: 'SVG image reference is not a file' };
        return full;
      }
      if (stat.size > MAX_BYTES_IMAGE) {
        inlineError = { code: 'too_large', error: 'SVG image reference exceeds image size cap' };
        return full;
      }
      const data = fs.readFileSync(imageAbs).toString('base64');
      return `${prefix}${quote}data:${mediaMimeFor(imageAbs)};base64,${data}${quote}`;
    },
  );

  if (inlineError) return { ok: false, ...inlineError };
  if (Buffer.byteLength(body, 'utf8') > MAX_BYTES_IMAGE) {
    return { ok: false, code: 'too_large', error: 'materialized SVG exceeds image size cap' };
  }
  return { ok: true, body };
}

/**
 * Sibling of `resolveLocalMediaPath` for files that aren't media but still
 * need to be streamed through `chat-media://local/<abs>` so the renderer can
 * preview them in-app (PDF via Chromium's PDFium, HTML via a sandboxed
 * iframe). Same threat model: extension allow-list, no directory allow-list.
 *
 * No size cap — these are served via `serveFileRange`, so Chromium streams
 * the bytes directly into the iframe (or PDF viewer) without ever touching
 * the JS heap. Worst case of a huge file is a few seconds of busy GPU
 * process while the user dismisses the overlay.
 */
const PREVIEW_DOC_EXTS: ReadonlySet<string> = new Set(['.pdf', '.html', '.htm']);

export function resolveLocalPreviewPath(
  absPath: string,
): { ok: true; absPath: string; kind: 'pdf' | 'html' } | { ok: false; code: 'bad_input' | 'not_found'; error: string } {
  if (typeof absPath !== 'string' || !absPath) {
    return { ok: false, code: 'bad_input', error: 'path required' };
  }
  if (!path.isAbsolute(absPath)) {
    return { ok: false, code: 'bad_input', error: 'path must be absolute' };
  }
  const normalized = path.resolve(absPath);
  const ext = path.extname(normalized).toLowerCase();
  if (!PREVIEW_DOC_EXTS.has(ext)) {
    return { ok: false, code: 'bad_input', error: `unsupported extension: ${ext || '(none)'}` };
  }
  let stat: fs.Stats;
  try { stat = fs.statSync(normalized); }
  catch { return { ok: false, code: 'not_found', error: 'not found' }; }
  if (!stat.isFile()) return { ok: false, code: 'not_found', error: 'not a file' };
  return { ok: true, absPath: normalized, kind: ext === '.pdf' ? 'pdf' : 'html' };
}

/** MIME lookup for the chat-media:// protocol handler. Covers images, videos,
 *  audio, and the in-app preview docs served via `resolveLocalPreviewPath` (pdf /
 *  html). Text/markdown go through the `produced.readText` IPC instead. */
export function mediaMimeFor(name: string): string {
  const ext = path.extname(name).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.mp4') return 'video/mp4';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.m4v') return 'video/x-m4v';
  if (ext === '.ogv') return 'video/ogg';
  if (ext === '.mp3') return 'audio/mpeg';
  if (ext === '.wav') return 'audio/wav';
  if (ext === '.ogg' || ext === '.opus') return 'audio/ogg';
  if (ext === '.m4a') return 'audio/mp4';
  if (ext === '.aac') return 'audio/aac';
  if (ext === '.flac') return 'audio/flac';
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.html' || ext === '.htm') return 'text/html';
  return 'application/octet-stream';
}

/** MIME lookup for `chat-media://local`. SVG support is deliberately kept
 * separate from `mediaMimeFor`, which is also used by per-cid attachments. */
export function localMediaMimeFor(name: string): string {
  if (path.extname(name).toLowerCase() === '.svg') return 'image/svg+xml';
  return mediaMimeFor(name);
}

function imageMimeFromExt(ext: string): ImageMimeType {
  const e = ext.toLowerCase();
  if (e === '.png') return 'image/png';
  if (e === '.webp') return 'image/webp';
  if (e === '.gif') return 'image/gif';
  return 'image/jpeg'; // .jpg / .jpeg / fallback
}

/** Best-effort image extension from magic bytes. Channel image references
 * (e.g. a channel image key or a raw-byte path) carry no extension; imported
 * attachments need one for mime routing. Unknown signatures fall back to png. */
export function imageExtForBytes(bytes: Buffer): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes.length >= 6 && bytes.subarray(0, 3).toString('latin1') === 'GIF') return 'gif';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return 'png';
}

/**
 * Move an entire draft attachment dir (e.g. `main_chat/`, used by the
 * commander tab
 * before a conversation exists) into a freshly-minted `<cid>/`. No caches
 * need to follow — cache entries are keyed by absolute path and will simply
 * point at the old draft location until next access, at which point
 * ensureFresh rebuilds for the new path. pruneOrphans sweeps the stale
 * draft-path cache at startup.
 */
export async function adoptDraftAttachments(
  userId: string,
  fromCid: string,
  toCid: string,
): Promise<Result<{ count: number }>> {
  let srcSafe: string;
  let dstSafe: string;
  try { srcSafe = safeCid(fromCid); dstSafe = safeCid(toCid); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (srcSafe === dstSafe) return { ok: false, error: 'same cid' };
  // The legacy whole-pool adopt/migration never recognizes a personal draft.
  // Reject before reading either side or warming a conversation space.
  if (isPersonalDraftCid(srcSafe) || isPersonalDraftCid(dstSafe)) {
    return { ok: false, error: 'personal draft cannot be adopted by legacy path' };
  }

  const src = attachmentDirForCid(userId, srcSafe);
  if (!fs.existsSync(src)) return { ok: true, count: 0 };
  // 目标会话空间化：adopt 后文件进入空间目录
  await warmConversationSpace(userId, dstSafe);
  const dst = chatAttachmentDirForConversation(userId, dstSafe, null, cachedConversationSpace(userId, dstSafe));
  let movedNames: string[] = [];
  try { movedNames = fs.readdirSync(src).filter((n) => !n.startsWith('.')); }
  catch { /* ignore */ }

  try {
    if (!fs.existsSync(dst)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
    } else {
      for (const name of fs.readdirSync(src)) {
        const from = path.join(src, name);
        const to = path.join(dst, name);
        if (name === FOLDER_STORAGE_DIR) {
          const incoming = readFolderIndex(src);
          const current = readFolderIndex(dst);
          fs.mkdirSync(to, { recursive: true });
          for (const record of incoming) {
            const fromSnapshot = path.join(from, record.id);
            const toSnapshot = path.join(to, record.id);
            if (!fs.existsSync(toSnapshot)) _moveDirectoryBestEffort(fromSnapshot, toSnapshot);
          }
          const ids = new Set(current.map((record) => record.id));
          writeFolderIndex(dst, current.concat(incoming.filter((record) => !ids.has(record.id))));
          try { fs.rmSync(from, { recursive: true, force: true }); } catch { /* best-effort */ }
          continue;
        }
        try { fs.renameSync(from, to); }
        catch {
          // Cross-device or already-exists → fall back to copy+unlink.
          fs.copyFileSync(from, to);
          try { fs.unlinkSync(from); } catch { /* best-effort */ }
        }
      }
      try { fs.rmdirSync(src); } catch { /* best-effort */ }
    }
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }

  let count = 0;
  try { count = fs.readdirSync(dst).filter((n) => !n.startsWith('.')).length; }
  catch { /* ignore */ }
  for (const name of movedNames) {
    notifyAttachmentDeletedIfSyncable(userId, srcSafe, name);
    notifyAttachmentDirty(userId, dstSafe, name);
  }
  log.info(`adopt user=${userId} ${srcSafe} → ${dstSafe} count=${count}`);
  return { ok: true, count };
}

/** Remove the entire `<cid>/` attachment dir + drop all file_cache entries
 *  tagged with this cid. Returns count of attachment files deleted. */
export async function purgeByCid(userId: string, cid: string): Promise<number> {
  let safeConvId: string;
  try { safeConvId = safeCid(cid); }
  catch { return 0; }
  await warmConversationSpace(userId, safeConvId);
  // 双目录清理：空间目录（迁移后落点）+ 全局目录（迁移前/未迁移兜底）
  const dirs = new Set<string>();
  if (cachedConversationSpace(userId, safeConvId)) {
    dirs.add(attachmentDirForCid(userId, safeConvId));
  }
  dirs.add(chatAttachmentDirForConversation(userId, safeConvId)); // 全局根
  let count = 0;
  let names: string[] = [];
  for (const dir of dirs) {
    try {
      if (fs.existsSync(dir)) {
        const entries = fs.readdirSync(dir);
        names = names.concat(entries.filter((n) => !n.startsWith('.')));
        count += entries.length;
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch (err) { log.warn(`purgeByCid(${cid}): ${(err as Error).message}`); }
  }
  try { await purgeFileCacheByCid(userId, safeConvId); }
  catch (err) { log.warn(`purge file_cache cid=${safeConvId}: ${(err as Error).message}`); }
  for (const name of names) notifyAttachmentDeletedIfSyncable(userId, safeConvId, name);
  return count;
}

// ── Prompt injection (manifest + images) ─────────────────────────────────

export interface AttachmentManifest {
  /** `<attachments>…</attachments>` XML listing model-readable attachments
   *  with absolute paths + kind + optional total_chars. Empty string when no text-ish
   *  attachments are attached. The model uses this as a directory listing
   *  and calls the on-demand file tools for content. */
  manifest: string;
  /** Compressed gray JPEG images formatted for `ChatOptions.images` (pi-ai
   *  ImageContent). Produced in real time on each call — no cache. */
  images: Array<{ data: string; mediaType: ImageMimeType }>;
  /** Names of attachments we couldn't pack (missing / too big / load error). */
  skipped: Array<{ name: string; reason: string }>;
  /** Current-turn attachment metadata for CogSeed-managed server routing. */
  metadata: AttachmentRequestMetadata;
}

export interface AttachmentRequestMetadata {
  hasAttachments: boolean;
  attachmentTypes: AttachmentKind[];
}

export interface BuildManifestOpts {
  /** Max number of images attached to a single message. Default 5. */
  maxImages?: number;
}

export interface BuildConversationAttachmentIndexOpts {
  /** Attachment names already represented by the current-turn manifest. */
  excludeNames?: readonly string[];
  /** Max files listed in the lightweight conversation-wide index. */
  maxFiles?: number;
}

/**
 * Produce the model-facing view of the attachments for one turn:
 *   - text            → listed with `total_chars` (cheap: one fs.readFileSync
 *                       + .length via file_indexer.statFile). Model can go
 *                       straight to read_file.
 *   - pdf / docx /
 *     spreadsheet /
 *     presentation   → listed with `total_chars` ONLY if the cache already has
 *                       it (i.e. someone has read/stated this file before).
 *                       Otherwise `total_chars` is omitted and the model must
 *                       call stat_file before read_file. Never eagerly extract
 *                       here — upload stays zero-cost.
 *   - image           → compressed grayscale JPEG via real-time
 *                       toCompressedGrayJpeg on the raw source → images[]
 *                       for pi-ai vision.
 *   - video           → skipped entirely (display-only).
 *   - audio           → listed by path as non-inline media input.
 *   - archive         → listed by path for local tools; never unpacked automatically.
 */
export async function buildAttachmentManifest(
  userId: string,
  cid: string,
  names: string[],
  opts: BuildManifestOpts = {},
): Promise<AttachmentManifest> {
  const maxImages = opts.maxImages ?? 5;
  const skipped: Array<{ name: string; reason: string }> = [];
  const entries: string[] = [];
  const images: Array<{ data: string; mediaType: ImageMimeType }> = [];
  const attachmentTypes: AttachmentKind[] = [];
  const seenTypes = new Set<AttachmentKind>();
  let attachmentCount = 0;

  const addAttachmentType = (kind: AttachmentKind) => {
    attachmentCount += 1;
    if (!seenTypes.has(kind)) {
      seenTypes.add(kind);
      attachmentTypes.push(kind);
    }
  };
  const metadata = (): AttachmentRequestMetadata => ({
    hasAttachments: attachmentCount > 0,
    attachmentTypes: [...attachmentTypes],
  });

  let safeConvId: string;
  try { safeConvId = safeCid(cid); }
  catch (err) { return { manifest: '', images: [], skipped: [{ name: '', reason: (err as Error).message }], metadata: metadata() }; }
  const dir = attachmentDirForCid(userId, safeConvId);

  for (const rawName of names) {
    const folder = parseFolderReference(rawName);
    if (folder) {
      const record = readFolderIndex(dir).find((item) => item.id === folder.id);
      if (!record) {
        skipped.push({ name: String(rawName), reason: t('attachments.skipped.missing') });
        continue;
      }
      const abs = path.join(folderStorageDir(dir), record.id);
      addAttachmentType('folder');
      entries.push(
        `<folder name="${escapeAttr(record.name)}" path="${escapeAttr(abs)}" file_count="${record.fileCount}" size="${record.bytes}" read_only="true"/>`,
      );
      continue;
    }
    let nm: string;
    try { nm = safeAttachmentName(rawName); }
    catch (err) { skipped.push({ name: String(rawName), reason: (err as Error).message }); continue; }
    const abs = path.join(dir, nm);
    const ext = path.extname(nm).toLowerCase();
    const kind = kindOf(ext);
    addAttachmentType(kind);
    if (!fs.existsSync(abs)) { skipped.push({ name: nm, reason: t('attachments.skipped.missing') }); continue; }

    if (kind === 'image') {
      if (images.length >= maxImages) { skipped.push({ name: nm, reason: t('attachments.skipped.too_many_images', { max: maxImages }) }); continue; }
      try {
        const buf = fs.readFileSync(abs);
        const compressed = await toCompressedGrayJpeg(buf, { maxDim: 1024, quality: 70, grayscale: true });
        images.push({ data: compressed.buf.toString('base64'), mediaType: 'image/jpeg' });
        // Also list the image in the manifest so the LLM has a text-side
        // hint (filename + abs path) tying its inline-attached vision input
        // to the user's intent ("this image is 证书.jpg"). `attached="inline"`
        // tells the LLM bytes are already on this turn — see chat_commander.md
        // attachments section — so it doesn't waste a read_file round-trip.
        entries.push(`<file name="${escapeAttr(nm)}" path="${escapeAttr(abs)}" kind="image" attached="inline"/>`);
      } catch (err) {
        skipped.push({ name: nm, reason: t('attachments.skipped.compress_failed', { message: (err as Error).message }) });
      }
      continue;
    }

    if (kind === 'video') {
      // Video files remain available to the renderer's ordinary attachment
      // player, but are not exposed to model tools as processable input.
      continue;
    }

    if (kind === 'audio') {
      entries.push(`<file name="${escapeAttr(nm)}" path="${escapeAttr(abs)}" kind="audio" model_readable="false"/>`);
      continue;
    }

    if (kind === 'archive') {
      entries.push(`<file name="${escapeAttr(nm)}" path="${escapeAttr(abs)}" kind="archive" model_readable="false"/>`);
      continue;
    }

    // text / pdf / modern Office → manifest entry (path + kind + total_chars if known).
    let totalChars: number | undefined;
    if (kind === 'text') {
      // Text is cheap to stat (one fs.readFileSync). Always include total_chars
      // so the first read_file can land on the right range without a stat round-trip.
      try {
        const meta = await statFile(userId, abs);
        totalChars = meta.totalChars;
      } catch (err) {
        log.warn(`manifest statFile text failed name=${nm}: ${(err as Error).message}`);
      }
    } else {
      // Rich documents: peek only — no extract. total_chars appears only when
      // a prior read/stat already materialised the cache.
      const cached = getCachedMeta(userId, abs);
      if (cached?.totalChars !== undefined) totalChars = cached.totalChars;
    }

    const attrs = [
      `name="${escapeAttr(nm)}"`,
      `path="${escapeAttr(abs)}"`,
      `kind="${kind}"`,
    ];
    if (totalChars !== undefined) attrs.push(`total_chars="${totalChars}"`);
    entries.push(`<file ${attrs.join(' ')}/>`);
  }

  const hasAudio = entries.some((e) => e.includes('kind="audio"'));
  const hasArchive = entries.some((e) => e.includes('kind="archive"'));
  const hasFolder = entries.some((e) => e.startsWith('<folder '));
  const mediaNotes = [
    ...(hasAudio ? ['<!-- Audio is not inline model input; use an available audio tool with the path when needed. -->'] : []),
    ...(hasArchive ? ['<!-- ZIP archives are opaque input; use a local tool to inspect or extract them into the workspace when needed. -->'] : []),
    ...(hasFolder ? ['<!-- Folder snapshots preserve their hierarchy. Use list_files, search_files, grep_files, or read_file inside the folder path; treat them as read-only source material. -->'] : []),
  ];
  const mediaNote = mediaNotes.length ? `\n${mediaNotes.join('\n')}` : '';
  const manifest = entries.length
    ? `<attachments>${mediaNote}\n${entries.join('\n')}\n</attachments>`
    : '';
  return { manifest, images, skipped, metadata: metadata() };
}

/**
 * Build a cheap, conversation-wide attachment directory listing. Unlike the
 * current-turn manifest above, this is meant to survive session history trims:
 * it lists already-uploaded files by name/path/kind, without inlining image
 * bytes or file contents.
 */
export async function buildConversationAttachmentIndex(
  userId: string,
  cid: string,
  opts: BuildConversationAttachmentIndexOpts = {},
): Promise<string> {
  let safeConvId: string;
  try { safeConvId = safeCid(cid); }
  catch { return ''; }

  const dir = attachmentDirForCid(userId, safeConvId);
  let dirents: fs.Dirent[];
  try { dirents = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return ''; }

  const excluded = new Set<string>();
  for (const rawName of opts.excludeNames || []) {
    if (parseFolderReference(rawName)) excluded.add(String(rawName));
    else {
      try { excluded.add(safeAttachmentName(rawName)); }
      catch { /* ignore invalid caller input */ }
    }
  }

  const maxFiles = Math.max(1, Math.min(200, opts.maxFiles ?? MAX_CONVERSATION_ATTACHMENT_INDEX_FILES));
  const files = dirents
    .filter((d) => d.isFile() && !d.name.startsWith('.') && !excluded.has(d.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  const folders = readFolderIndex(dir)
    .filter((record) => !excluded.has(folderReference(record.id, record.name)));
  if (!files.length && !folders.length) return '';

  const entries: string[] = [];
  for (const d of files.slice(0, maxFiles)) {
    let nm: string;
    try { nm = safeAttachmentName(d.name); }
    catch { continue; }
    const abs = path.join(dir, nm);
    let st: fs.Stats;
    try { st = fs.statSync(abs); }
    catch { continue; }
    const ext = path.extname(nm).toLowerCase();
    const kind = kindOf(ext);
    if (kind === 'video') continue;
    const attrs = [
      `name="${escapeAttr(nm)}"`,
      `path="${escapeAttr(abs)}"`,
      `kind="${kind}"`,
      `size="${st.size}"`,
    ];

    if (kind === 'text') {
      try {
        const meta = await statFile(userId, abs);
        attrs.push(`total_chars="${meta.totalChars}"`);
      } catch (err) {
        log.warn(`attachment index statFile text failed name=${nm}: ${(err as Error).message}`);
      }
    } else {
      const cached = getCachedMeta(userId, abs);
      if (cached?.totalChars !== undefined) attrs.push(`total_chars="${cached.totalChars}"`);
    }

    if (kind === 'image') attrs.push('inline="false"');
    if (kind === 'audio' || kind === 'archive') attrs.push('model_readable="false"');
    entries.push(`<file ${attrs.join(' ')}/>`);
  }

  for (const record of folders.slice(0, Math.max(0, maxFiles - entries.length))) {
    const abs = path.join(folderStorageDir(dir), record.id);
    entries.push(`<folder name="${escapeAttr(record.name)}" path="${escapeAttr(abs)}" file_count="${record.fileCount}" size="${record.bytes}" read_only="true"/>`);
  }

  if (!entries.length) return '';
  const totalEntries = files.length + folders.length;
  const omitted = totalEntries > entries.length
    ? `\n<omitted count="${totalEntries - entries.length}"/>`
    : '';
  return (
    `<conversation-attachments cid="${escapeAttr(safeConvId)}">\n` +
    '<!-- Files and folder snapshots uploaded earlier in this conversation. Use list_files inside a folder path, or read_file/stat_file with a file path; images are not inline. -->\n' +
    entries.join('\n') +
    omitted +
    '\n</conversation-attachments>'
  );
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Exported for ipc handlers that list by user.
export { userChatAttachmentsDir };
