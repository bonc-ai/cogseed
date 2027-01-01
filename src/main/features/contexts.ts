import { writeTextAtomicSync } from '../storage';
/**
 * Knowledge base — single-region model (user-owned directory tree).
 *
 * Per Phase 2 of the kb-vector plan, the two-region model has been retired:
 * there is no more `contexts_tmp/` staging + organizer pipeline. Users now
 * directly manage `<uid>/cloud/contexts/`:
 *   - `createContextDir` — new subdirectory
 *   - `writeContextFile`  — new / overwrite a text file
 *   - `updateContextFile` — edit an existing text file
 *   - `uploadContextFile` — save a binary upload (pdf / modern Office / image)
 *   - `renameContextEntry` — rename a file or directory
 *   - `deleteContextTarget` — delete a file or directory (recursive)
 *   - `listContextsTree`  — browse
 *   - `readContextFile`   — read a single file's text
 *
 * Each mutation triggers a `search.*` idx update and a `kb_indexer.enqueue`
 * call so the vector store reconciles with disk in the background.
 *
 * `_INDEX.md` is still written, but only at the root: it's a human-readable
 * overview for Finder browsing, not a model routing input (the model uses
 * `kb_search` / `kb_read` tools). Sub-directory index files are no longer
 * generated.
 */

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { shell } from 'electron';

import { userCloudRoot, userContextsDir } from '../paths';
import * as search from './search';
import * as kbIndexer from './kb_indexer';
import * as kbVector from './kb_vector';
import { recordImportLinkForUser } from './local_file_links';
import { createLogger } from '../logger';
import { t } from '../i18n';
import { getActiveUserGeneration, getActiveUserId } from './users';
import { officePreviewKindForExt } from '../util/office-preview';
import { buildOfficePreview } from './office/office_preview';
import {
  assertLocalImportTarget,
  copyLocalEntryAtomic,
  copyLocalFileAtomic,
  copyVersionedLocalFile,
  inspectLocalImportSource,
  withLocalImportLock,
} from '../util/file-import';
import { logErrorSummary, logPathRef, maskId } from '../util/log-redact';

const log = createLogger('contexts');

function contextsRoot(): string {
  return contextsRootForUser(getActiveUserId());
}

/** 某个用户的知识库域根目录（`<uid>/cloud/contexts`）。
 *  公开理由：调用方（如会议产物沉淀）需要在**不要求目标已存在**的前提下算出落点，
 *  而本模块的 `resolveContextEntryAbsPath` 是 `mustExist: true` 语义，不能用于此用途。
 *  只读暴露；写入仍必须走本模块的写入原语。 */
export function libraryRootAbsForUser(uid: string): string {
  return contextsRootForUser(uid);
}

function contextsRootForUser(uid: string): string {
  return userContextsDir(uid);
}

export const CONTEXTS_INDEX_FILENAME = '_INDEX.md';

// Anything dot-prefixed is hidden from listings (includes `.kb/` where the
// vector DB lives, `.DS_Store`, any user-created hidden file).
const CONTEXTS_IGNORE: ReadonlySet<string> = new Set([
  '.DS_Store', '__pycache__', '.git', 'node_modules',
  CONTEXTS_INDEX_FILENAME,
]);

// Single file-name whitelist now shared with kb_indexer's `kindFor`. Text
// files must be UTF-8 (enforced by `writeContextFile` / `updateContextFile`);
// binaries bypass UTF-8 and go through `uploadContextFile` which writes byte-
// for-byte. Size cap defensive only — content gets chunked before hitting
// the LLM so no practical ceiling on "how big a file can the KB take".
const TEXT_EXTS: ReadonlySet<string> = new Set([
  '.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.yaml', '.yml', '.log',
  '.html', '.htm', '.xml', '.toml', '.ini', '.conf',
  '.py', '.pyi', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.sh', '.bash', '.zsh', '.ps1', '.cmd', '.bat', '.rb', '.go', '.rs', '.java', '.kt',
  '.c', '.cpp', '.cc', '.h', '.hpp', '.css', '.scss', '.less',
  '.sql', '.graphql', '.gql',
]);
const BINARY_EXTS: ReadonlySet<string> = new Set([
  '.pdf',
  '.docx', '.docm',
  '.xlsx', '.xlsm',
  '.pptx', '.pptm',
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
]);
const ALLOWED_EXTS: ReadonlySet<string> = new Set([...TEXT_EXTS, ...BINARY_EXTS]);
const MAX_FILE_BYTES = 200 * 1024 * 1024; // 200MB — defensive cap per plan §3.3

/** Max basename / dirname length in **weighted code points**: CJK / Hangul /
 *  Kana count as 2, everything else (ASCII, Latin-extended, Cyrillic, emoji…)
 *  counts as 1. The split prevents a single uniform cap from either
 *  squashing English to a few words OR letting Chinese filenames balloon
 *  past readable. Budget 100:
 *    - pure Chinese: ~50 chars (a long sentence)
 *    - pure English: ~100 chars (descriptive long filename)
 *    - mixed:        weights add up
 *  Real FS basename limits (HFS+ / NTFS = 255 UTF-16 units) are far higher;
 *  this is a UX bound, not a FS bound. Applied to every path segment in
 *  `resolvePath`, so it covers writes / uploads / mkdir / rename through
 *  one chokepoint. */
const MAX_BASENAME_WEIGHT = 100;

/** Char-class regex for the "double-width" group: CJK Unified Ideographs
 *  (incl. extension A), Hangul, Hiragana, Katakana. Tested per code point. */
const DOUBLE_WIDTH_CHAR = /[㐀-鿿가-힯぀-ゟ゠-ヿ]/;

function _filenameWeight(s: string): number {
  let w = 0;
  for (const ch of s) {
    w += DOUBLE_WIDTH_CHAR.test(ch) ? 2 : 1;
  }
  return w;
}

export interface ResultError {
  ok: false;
  error: string;
  code?: string;
  existingDir?: string;
  /** 已有内容所在库内相对路径（去重命中时给，供 UI 提示"在哪一份"）。 */
  existingPath?: string;
  /** 显式覆盖导入凭据（见 `importContextFileAsDuplicate`）。 */
  duplicateToken?: string;
}

export type Result<T = Record<string, unknown>> = ({ ok: true } & T) | ResultError;

export interface ContextNode {
  name: string;
  path: string;
  type: 'dir' | 'file';
  children?: ContextNode[];
  bytes?: number;
  mtime?: number;
}

export interface ContextIndexEntry {
  path: string;
  title: string;
}

interface IndexCache {
  mtime: number;
  rootMarkdown: string;
  flatMarkdown: string;
  entries: ContextIndexEntry[];
}

// ── Path safety ──────────────────────────────────────────────────────────

interface ResolveOpts { mustExist?: boolean }

function contextPathSegments(relpath: string): string[] {
  const s = String(relpath || '').trim().replace(/^\/+|\/+$/g, '');
  return s ? s.split('/') : [];
}

export function hasHiddenContextPathSegment(relpath: string): boolean {
  return contextPathSegments(relpath).some((p) => p.startsWith('.'));
}

/**
 * Resolve a user-supplied relative path safely under contextsRoot().
 * Returns absolute path; throws on traversal, absolute inputs, empty
 * segments, or (when mustExist) missing files.
 */
function resolvePathForRoot(rootDir: string, relpath: string, { mustExist = false }: ResolveOpts = {}): string {
  if (typeof relpath !== 'string') throw new Error('path required');
  const s = relpath.trim().replace(/^\/+|\/+$/g, '');
  if (!s) return path.resolve(rootDir);
  const parts = contextPathSegments(s);
  if (parts.some((p) => p === '' || p === '.' || p === '..')) throw new Error('invalid path segment');
  if (parts.some((p) => p.includes('\x00'))) throw new Error('invalid character');
  // Reject any segment starting with '.' — keeps `.kb/` (vector db) and other
  // hidden dirs off-limits to user mutations.
  if (hasHiddenContextPathSegment(s)) throw new Error('hidden entries are reserved');
  // Length cap (per-segment, weighted — see MAX_BASENAME_WEIGHT).
  // The first offending segment is surfaced verbatim so the user knows which
  // part of the path is too long (file basename vs. some parent dir).
  for (const p of parts) {
    if (_filenameWeight(p) > MAX_BASENAME_WEIGHT) {
      throw new Error(t('errors.kb_name_too_long', { name: p }));
    }
  }
  const root = path.resolve(rootDir);
  const target = path.resolve(root, s);
  const rel = path.relative(root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('path escapes contexts root');
  if (mustExist && !fs.existsSync(target)) {
    const err = new Error(`not found: ${s}`) as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    throw err;
  }
  return target;
}


function resolvePath(relpath: string, opts: ResolveOpts = {}): string {
  return resolvePathForRoot(contextsRoot(), relpath, opts);
}

/** Absolute path of a context file for a user-supplied relpath, with the same
 *  safety checks as readContextFile (traversal / hidden / must-exist). Used by
 *  the "ask the commander about this file" flow to import the KB file as a chat
 *  attachment. Throws on an invalid or missing path. */
export function resolveContextFileAbsPath(relpath: string): string {
  return resolvePath(relpath, { mustExist: true });
}

/** Resolve either a file or folder for internal Library transfer workflows.
 * Renderer callers still pass only relative paths through IPC; absolute paths
 * never cross the bridge. */
export function resolveContextEntryAbsPath(relpath: string): string {
  return resolvePath(relpath, { mustExist: true });
}

/** User-scoped variant used by cross-library workflows. */
export function resolveContextEntryAbsPathForUser(uid: string, relpath: string): string {
  return resolvePathForRoot(contextsRootForUser(uid), relpath, { mustExist: true });
}

/** List a validated Library directory's copyable children. Hidden entries are
 * intentionally excluded: they are reserved for indexes, caches and metadata. */
export function listContextChildAbsPathsForUser(uid: string, relpath: string): string[] {
  const root = resolvePathForRoot(contextsRootForUser(uid), relpath, { mustExist: true });
  return fs.readdirSync(root, { withFileTypes: true })
    .filter(entry => !entry.name.startsWith('.') && (entry.isFile() || entry.isDirectory()))
    .map(entry => path.join(root, entry.name));
}

function extOf(name: string): string {
  return path.extname(name).toLowerCase();
}

function isAllowedName(name: string): boolean {
  return ALLOWED_EXTS.has(extOf(name));
}

export function isSupportedContextFileName(name: string): boolean {
  return isAllowedName(name);
}

/** 文件夹导入时单次扫描的文件上限（防超大目录拖垮主进程）。 */
const MAX_FOLDER_IMPORT_FILES = 500;

export interface ImportableFile {
  /** 磁盘绝对路径（导入源）。 */
  abs: string;
  /** 相对所选文件夹的路径（不含文件夹名本身，用于镜像目录结构）。 */
  rel: string;
}

/**
 * 递归扫描一个本地目录，收集知识库白名单内的可导入文件（跳过隐藏项与
 * 忽略目录），按名称排序，单次最多 MAX_FOLDER_IMPORT_FILES 个。
 */
export async function collectImportableFilesFromDir(absDir: string): Promise<ImportableFile[]> {
  const out: ImportableFile[] = [];
  const compareNames = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
  async function walk(d: string, rel: string) {
    if (out.length >= MAX_FOLDER_IMPORT_FILES) return;
    let entries;
    try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => compareNames(a.name, b.name));
    for (const e of entries) {
      if (out.length >= MAX_FOLDER_IMPORT_FILES) return;
      if (e.name.startsWith('.') || CONTEXTS_IGNORE.has(e.name)) continue;
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        await walk(full, relPath);
      } else if (e.isFile() && isSupportedContextFileName(e.name)) {
        out.push({ abs: full, rel: relPath });
      }
    }
  }
  await walk(absDir, '');
  return out;
}

// ── Listing / Reading ────────────────────────────────────────────────────

/** 并发相同 uid 的树遍历 in-flight 去重（导入/树接口叠加时共享一次遍历）。
 *  结果每次都是新鲜数据，不引入陈旧窗口。 */
const _treeInFlight = new Map<string, Promise<ContextNode[]>>();

export function listContextsTreeForUser(uid: string): Promise<ContextNode[]> {
  const existing = _treeInFlight.get(uid);
  if (existing) return existing;
  const run = walkContextsTree(uid).then(
    (tree) => {
      if (_treeInFlight.get(uid) === run) _treeInFlight.delete(uid);
      return tree;
    },
    (err) => {
      if (_treeInFlight.get(uid) === run) _treeInFlight.delete(uid);
      throw err;
    },
  );
  _treeInFlight.set(uid, run);
  return run;
}

async function walkContextsTree(uid: string): Promise<ContextNode[]> {
  const root = contextsRootForUser(uid);
  fs.mkdirSync(root, { recursive: true });

  async function walk(d: string, rel = ''): Promise<ContextNode[]> {
    let items;
    try {
      items = (await fsp.readdir(d, { withFileTypes: true })).sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      });
    } catch { return []; }

    const out: ContextNode[] = [];
    for (const e of items) {
      if (CONTEXTS_IGNORE.has(e.name) || e.name.startsWith('.')) continue;
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        const stat = await fsp.lstat(full).catch(() => undefined);
        if (stat && !stat.isDirectory()) continue;
        out.push({ name: e.name, path: relPath, type: 'dir',
          ...(stat ? { mtime: stat.mtimeMs / 1000 } : {}), children: await walk(full, relPath) });
      } else if (e.isFile()) {
        // Show every supported KB file kind in the tree — text + binary both
        // get vectorized, both deserve to be visible.
        if (!isAllowedName(e.name)) continue;
        let size = 0; let mtime = 0;
        try { const st = await fsp.stat(full); size = st.size; mtime = st.mtimeMs / 1000; }
        catch { /* ignore */ }
        out.push({ name: e.name, path: relPath, type: 'file', bytes: size, mtime });
      }
    }
    return out;
  }
  return walk(root);
}

export function listContextsTree(): Promise<ContextNode[]> {
  return listContextsTreeForUser(getActiveUserId());
}

export function readContextFile(relpath: string): Result<{ content: string; path: string }> {
  let p: string;
  try { p = resolvePath(relpath, { mustExist: true }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (!fs.statSync(p).isFile()) return { ok: false, error: 'not a file' };
  const ext = extOf(p);
  if (!TEXT_EXTS.has(ext)) {
    return { ok: false, error: `binary file cannot be read as text: ${ext}` };
  }
  try { return { ok: true, content: fs.readFileSync(p, 'utf8'), path: relpath }; }
  catch (err) { return { ok: false, error: (err as Error).message }; }
}

/** Convert a .docx file to HTML for inline preview (via mammoth). Refuses
 *  anything outside .docx — this is a "render" endpoint, not a generic
 *  binary reader. Caller decides how to style / sanitize the output. */
export async function readContextDocxHtml(relpath: string): Promise<Result<{ html: string }>> {
  let p: string;
  try { p = resolvePath(relpath, { mustExist: true }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (!fs.statSync(p).isFile()) return { ok: false, error: 'not a file' };
  if (extOf(p) !== '.docx') return { ok: false, error: 'not a docx file' };
  try {
    const { docxBufferToHtml } = await import('../util/extract-docx');
    const buf = fs.readFileSync(p);
    const html = await docxBufferToHtml(buf);
    return { ok: true, html };
  } catch (err) {
    log.warn(`docx→html ${relpath}: ${(err as Error).message}`);
    return { ok: false, error: (err as Error).message };
  }
}

/** Convert a modern Office file to a full, sandbox-friendly HTML preview.
 *  This is a lightweight content preview, not a high-fidelity layout render. */
export async function readContextOfficeHtml(
  relpath: string,
): Promise<Result<{ html: string; kind: 'word' | 'spreadsheet' | 'presentation'; previewHeight?: number }>> {
  let p: string;
  try { p = resolvePath(relpath, { mustExist: true }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (!fs.statSync(p).isFile()) return { ok: false, error: 'not a file' };
  const kind = officePreviewKindForExt(extOf(p));
  if (!kind) return { ok: false, error: 'not a supported office file' };
  try {
    const preview = await buildOfficePreview({ absPath: p, kind, title: path.basename(p) });
    return { ok: true, html: preview.html, kind };
  } catch (err) {
    log.warn(`office→html ${relpath}: ${(err as Error).message}`);
    return { ok: false, error: (err as Error).message };
  }
}

/** Read an image (png/jpg/jpeg/webp/gif) back as base64 for inline viewer
 *  display. Refuses anything outside the image extension set so callers
 *  can't use it as a generic binary exfil. */
export function readContextImage(relpath: string): Result<{ base64: string; mediaType: string; bytes: number }> {
  let p: string;
  try { p = resolvePath(relpath, { mustExist: true }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (!fs.statSync(p).isFile()) return { ok: false, error: 'not a file' };
  const ext = extOf(p);
  const mediaType = IMAGE_MEDIA_TYPE[ext];
  if (!mediaType) return { ok: false, error: `not a supported image format: ${ext}` };
  try {
    const buf = fs.readFileSync(p);
    return { ok: true, base64: buf.toString('base64'), mediaType, bytes: buf.length };
  } catch (err) { return { ok: false, error: (err as Error).message }; }
}

/** Reveal a Library file in the OS file manager.
 *  The path is validated against the Library root first, so a caller can't
 *  escape the contexts tree. */
export async function showContextFileInSystem(relpath: string): Promise<Result> {
  let p: string;
  try { p = resolvePath(relpath, { mustExist: true }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (!fs.statSync(p).isFile()) return { ok: false, error: 'not a file' };
  try {
    shell.showItemInFolder(p);
    return { ok: true };
  } catch (err) {
    log.warn(`showItemInFolder ${relpath}: ${(err as Error).message}`);
    return { ok: false, error: (err as Error).message };
  }
}

const IMAGE_MEDIA_TYPE: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

// ── Mutations (user-facing) ──────────────────────────────────────────────

/**
 * Create or overwrite a text file at `relpath`. Accepts any supported text
 * extension. Triggers KB reindex of the new content.
 */
/**
 * 内容去重的作用域是「同一个库」：`cloud/contexts/<库名>/…` 的第一段就是库名
 * （根目录下的文件归 '' 库）。同一份字节允许同时存在于**不同库**——同一份资料
 * 常常要放进多个库，早先"全库任何位置都不许有第二份"的规则会让用户导入失败且
 * 看不出原因（真机反馈：把同一份 PDF 导进第二个库时只弹"文件已存在"）。
 * **同一个库内**仍然拒绝重复（含同一路径重传），避免一个库里出现两份相同内容；
 * 用户确实要在同库留副本时走显式覆盖（`importContextFileAsDuplicate`）。
 *
 * Path-based imports serialize their duplicate-check/copy critical section so
 * renderer windows and native pickers cannot exploit the indexer's short row-
 * creation delay. In-memory upload callers remain synchronous after hashing.
 */
function libraryKeyForRelPath(relPath: string): string {
  const parts = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter(Boolean);
  return parts.length > 1 ? parts[0] : '';
}

function checkDuplicateContentForUser(
  uid: string,
  sha1: string,
  targetRelPath?: string,
  opts: { allowDuplicate?: boolean } = {},
): Result<null> | null {
  if (opts.allowDuplicate) return null;
  let existing: kbVector.KbFileRow | null;
  try {
    existing = kbVector.findBySha1(uid, sha1);
  } catch (err) {
    log.warn(`duplicate content check skipped: ${(err as Error).message}`);
    return null;
  }
  if (!existing) return null;
  // 跨库不算重复：只在"目标库 == 已有内容所在库"时拦
  if (targetRelPath !== undefined
    && libraryKeyForRelPath(existing.rel_path) !== libraryKeyForRelPath(targetRelPath)) return null;
  const existingDir = path.posix.dirname(existing.rel_path.replace(/\\/g, '/'));
  return {
    ok: false,
    error: t('errors.kb_duplicate_sha1'),
    code: 'duplicate_content',
    existingDir: existingDir === '.' ? '' : existingDir,
    existingPath: existing.rel_path,
  };
}

function checkDuplicateContent(
  sha1: string,
  targetRelPath?: string,
  opts?: { allowDuplicate?: boolean },
): Result<null> | null {
  return checkDuplicateContentForUser(getActiveUserId(), sha1, targetRelPath, opts);
}

/**
 * 被去重拦下的导入先记在这里，渲染层弹窗上的「仍要导入一份」凭 token 回来取
 * （同一会话/15 分钟内有效）。记 token 而不是把源文件绝对路径回给渲染层：
 * 覆盖导入只允许"刚刚被拦下的那一份"，不构成任意路径读取的入口。
 */
const PENDING_DUPLICATE_IMPORTS = new Map<string, {
  uid: string;
  generation: number;
  sourceAbs: string;
  sha1: string;
  targetRel: string;
  at: number;
}>();
const PENDING_DUPLICATE_TTL_MS = 15 * 60 * 1000;

function rememberDuplicateImport(uid: string, generation: number, sourceAbs: string, sha1: string, targetRel: string): string {
  const now = Date.now();
  for (const [key, value] of PENDING_DUPLICATE_IMPORTS) {
    if (now - value.at > PENDING_DUPLICATE_TTL_MS) PENDING_DUPLICATE_IMPORTS.delete(key);
  }
  const token = crypto.randomBytes(12).toString('hex');
  PENDING_DUPLICATE_IMPORTS.set(token, { uid, generation, sourceAbs, sha1, targetRel, at: now });
  return token;
}

/** 同目录下找一个没占用的名字：`名称-2.pdf`（与 IPC 层 `_uniqueContextImportPath` 同约定）。 */
function uniqueRelPathForImport(root: string, relPath: string): string {
  const norm = String(relPath || '').replace(/\\/g, '/');
  const dir = path.posix.dirname(norm);
  const base = path.posix.basename(norm);
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';
  const join = (name: string) => (dir && dir !== '.' ? `${dir}/${name}` : name);
  if (!fs.existsSync(resolvePathForRoot(root, norm))) return norm;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = join(`${stem}-${i}${ext}`);
    if (!fs.existsSync(resolvePathForRoot(root, candidate))) return candidate;
  }
  return join(`${stem}-${Date.now()}${ext}`);
}

/**
 * 显式覆盖：用户在「文件已存在」弹窗上点「仍要导入一份」时，把刚才被去重拦下的
 * 那份本地文件复制成目标库里的一个新名字（同库内允许留副本，但必须是用户的明确动作）。
 */
export async function importContextFileAsDuplicate(token: string): Promise<Result<{ path: string; bytes: number }>> {
  const key = String(token || '');
  const pending = key ? PENDING_DUPLICATE_IMPORTS.get(key) : undefined;
  if (!pending || pending.uid !== getActiveUserId() || pending.generation !== getActiveUserGeneration()
    || Date.now() - pending.at > PENDING_DUPLICATE_TTL_MS) {
    return { ok: false, error: 'duplicate import token expired', code: 'E_IMPORT_TOKEN' };
  }
  PENDING_DUPLICATE_IMPORTS.delete(key);
  return importContextFileFromPath(pending.targetRel, pending.sourceAbs, { duplicateSha1: pending.sha1 });
}

function kbKindForContextName(name: string): kbVector.KbKind {
  const ext = extOf(name);
  if (ext === '.pdf') return 'pdf';
  if (ext === '.docx' || ext === '.docm') return 'docx';
  if (ext === '.xlsx' || ext === '.xlsm') return 'spreadsheet';
  if (ext === '.pptx' || ext === '.pptm') return 'presentation';
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) return 'image';
  return 'text';
}

function notifyDeletedContext(relPath: string): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const sync = null as { markDeleted?: (relPath: string) => Promise<void> | void };
    void sync?.markDeleted?.(`cloud/contexts/${relPath}`);
  } catch { /* features/sync stripped */ }
}

function notifyDirtyContext(relPath: string): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const sync = null as { markDirty?: (domain: string, relPath: string) => void };
    sync?.markDirty?.('contexts', `cloud/contexts/${relPath}`);
  } catch { /* features/sync stripped */ }
}

export function writeContextFile(relpath: string, content: string): Result<{ path: string }> {
  return writeContextFileForUser(getActiveUserId(), relpath, content);
}

export function writeContextFileForUser(
  uid: string, relpath: string, content: string, options: { createOnly?: boolean } = {},
): Result<{ path: string }> {
  let p: string;
  try { p = resolvePathForRoot(contextsRootForUser(uid), relpath); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  const ext = extOf(p);
  if (!TEXT_EXTS.has(ext)) {
    return { ok: false, error: `unsupported text extension: ${ext || '(none)'}` };
  }
  fs.mkdirSync(path.dirname(p), { recursive: true });
  if (fs.existsSync(p) && !fs.statSync(p).isFile()) {
    return { ok: false, error: 'path is a directory' };
  }
  const body = typeof content === 'string' ? content : '';
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes > MAX_FILE_BYTES) {
    return { ok: false, error: `file exceeds ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB limit` };
  }
  // Content-level dedup: reject if the same bytes are already tracked at a
  // different path. Skips the root-index file (never vectorised) and empty
  // content (sha1 of an empty string is meaningless for dedup).
  if (path.basename(p) !== CONTEXTS_INDEX_FILENAME && body.length > 0) {
    const sha1 = crypto.createHash('sha1').update(body, 'utf8').digest('hex');
    const dup = checkDuplicateContentForUser(uid, sha1, relpath);
    if (dup) return dup;
  }
  try { fs.writeFileSync(p, body, { encoding: 'utf8', flag: options.createOnly ? 'wx' : 'w' }); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return { ok: false, code: 'target_exists', error: 'destination already exists' };
    }
    return { ok: false, error: (err as Error).message };
  }
  if (uid === getActiveUserId()) invalidateIndex();
  if (path.basename(p) !== CONTEXTS_INDEX_FILENAME) {
    search.upsertContext(uid, relpath);
    kbIndexer.enqueue(uid, relpath, 'upsert');
    notifyDirtyContext(relpath);
  }
  return { ok: true, path: relpath };
}

/**
 * Edit an existing text file — refuses to create new files and refuses to
 * touch the root `_INDEX.md` (auto-generated).
 */
export function updateContextFile(relpath: string, content: string): Result<{ path: string }> {
  return updateContextFileForUser(getActiveUserId(), relpath, content);
}

export function updateContextFileForUser(uid: string, relpath: string, content: string): Result<{ path: string }> {
  let p: string;
  try { p = resolvePathForRoot(contextsRootForUser(uid), relpath, { mustExist: true }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (!fs.statSync(p).isFile()) return { ok: false, error: 'not a file' };
  const ext = extOf(p);
  if (!TEXT_EXTS.has(ext)) {
    return { ok: false, error: `binary file cannot be edited as text: ${ext}` };
  }
  if (path.basename(p) === CONTEXTS_INDEX_FILENAME) {
    return { ok: false, error: t('errors.cant_edit_index') };
  }
  const body = typeof content === 'string' ? content : '';
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes > MAX_FILE_BYTES) {
    return { ok: false, error: `file exceeds ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB limit` };
  }
  try { fs.writeFileSync(p, body, 'utf8'); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (uid === getActiveUserId()) invalidateIndex();
  search.upsertContext(uid, relpath);
  kbIndexer.enqueue(uid, relpath, 'upsert');
  notifyDirtyContext(relpath);
  return { ok: true, path: relpath };
}

/**
 * Save an uploaded binary (pdf / modern Office / image) at `relpath`. Text types are
 * accepted too — the buffer is written byte-for-byte; UTF-8 validation is
 * the caller's job (text uploads usually go through `writeContextFile`
 * after the renderer reads the file as string).
 */
export function uploadContextFile(relpath: string, raw: Buffer | Uint8Array | null | undefined): Result<{ path: string; bytes: number }> {
  let p: string;
  try { p = resolvePath(relpath); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  const ext = extOf(p);
  if (!ALLOWED_EXTS.has(ext)) {
    const allowed = [...ALLOWED_EXTS].sort().join(', ');
    return { ok: false, error: t('errors.contexts.formats_only', { allowed }) };
  }
  if (path.basename(p) === CONTEXTS_INDEX_FILENAME) {
    return { ok: false, error: t('errors.cant_edit_index') };
  }
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
  if (buf.length > MAX_FILE_BYTES) {
    return { ok: false, error: `file exceeds ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB limit` };
  }
  if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
    return { ok: false, error: 'path is a directory' };
  }
  // Content-level dedup: reject identical content already tracked in the SAME
  // library. Empty uploads skip (no signal). Cross-library copies are allowed.
  if (buf.length > 0) {
    const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
    const dup = checkDuplicateContent(sha1, relpath);
    if (dup) return dup;
  }
  fs.mkdirSync(path.dirname(p), { recursive: true });
  try { fs.writeFileSync(p, buf); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  invalidateIndex();
  const uid = getActiveUserId();
  search.upsertContext(uid, relpath);
  kbIndexer.enqueue(uid, relpath, 'upsert');
  notifyDirtyContext(relpath);
  return { ok: true, path: relpath, bytes: buf.length };
}

/**
 * Import a user-selected local file without materialising it as ArrayBuffer →
 * binary string → base64 → Buffer across the renderer/main IPC boundary.
 * Hashing and copying are streamed/asynchronous, so a large PDF does not block
 * Electron's main event loop or multiply its bytes in the JS heap.
 */
export async function importContextFileFromPath(
  relpath: string,
  sourceAbs: string,
  opts: { duplicateSha1?: string; assertCurrent?: () => void } = {},
): Promise<Result<{ path: string; bytes: number }>> {
  const startedAt = Date.now();
  const uid = getActiveUserId();
  const generation = getActiveUserGeneration();
  const root = contextsRootForUser(uid);
  const assertCurrent = () => {
    opts.assertCurrent?.();
    if (getActiveUserId() !== uid || getActiveUserGeneration() !== generation) {
      throw Object.assign(new Error('library account changed during import'), { code: 'E_IMPORT_ACCOUNT_CHANGED' });
    }
  };
  let target: string;
  try { target = resolvePathForRoot(root, relpath); }
  catch (err) { return { ok: false, error: (err as Error).message, code: 'E_IMPORT_TARGET' }; }
  if (!isAllowedName(path.basename(target))) {
    return { ok: false, error: t('errors.contexts.formats_only', { allowed: [...ALLOWED_EXTS].sort().join(', ') }), code: 'E_IMPORT_EXT' };
  }
  if (path.basename(target) === CONTEXTS_INDEX_FILENAME) {
    return { ok: false, error: t('errors.cant_edit_index'), code: 'E_IMPORT_TARGET' };
  }
  if (opts.duplicateSha1 === undefined && fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    return { ok: false, error: 'path is a directory', code: 'E_IMPORT_TARGET' };
  }
  try {
    assertCurrent();
    const source = await inspectLocalImportSource(sourceAbs, MAX_FILE_BYTES);
    const isDuplicateOverride = opts.duplicateSha1 !== undefined;
    if (isDuplicateOverride && source.sha1 !== opts.duplicateSha1) {
      return { ok: false, error: 'source file changed during import; retry the upload', code: 'E_IMPORT_SOURCE_CHANGED' };
    }
    const result = await withLocalImportLock(`contexts:${uid}`, async () => {
      assertCurrent();
      const dup = source.bytes > 0 && !isDuplicateOverride
        ? checkDuplicateContentForUser(uid, source.sha1, relpath)
        : null;
      if (dup) {
        // 命中去重也一样是"用户指明了这份库内文件的本机出处"：内容 sha1 相同，就是同一份文件。
        // 记下这条线索，老库文件才有办法拿到本地落点（否则只能等用户在保存框里手选一次）——
        // 这也是"重新导入一次原文件"能修好历史数据的依据。
        const existingPath = String((dup as { existingPath?: string }).existingPath || '');
        if (existingPath) recordImportLinkForUser(uid, existingPath, source.absPath);
        // 命中也要留痕：此前静默 return，用户反复导入却在日志里看不到任何记录。
        log.info('local library import blocked by duplicate content', {
          user_id: maskId(uid),
          path: logPathRef(relpath),
          existing: logPathRef(String((dup as { existingPath?: string }).existingPath || '')),
          bytes: source.bytes,
        });
        return { ...dup, duplicateToken: rememberDuplicateImport(uid, generation, source.absPath, source.sha1, relpath) };
      }
      // A local import adds a file. Only the explicit edit APIs may replace existing bytes.
      // Choose the name under the import lock, and refuse any later race at publication.
      const publishedPath = uniqueRelPathForImport(root, relpath);
      const publishedTarget = publishedPath === relpath ? target : resolvePathForRoot(root, publishedPath);
      await assertLocalImportTarget(root, publishedTarget);
      assertCurrent();
      await copyLocalFileAtomic(source.absPath, publishedTarget, source, { beforePublish: assertCurrent, exclusive: true });
      try {
        // Publish a pending row before releasing the import lock. Without this,
        // a second same-content import can arrive before the async index worker
        // creates its row and both copies slip past content deduplication.
        await kbVector.setFileStatus(uid, publishedPath, 'pending', {
          kind: kbKindForContextName(publishedPath),
          bytes: source.bytes,
          mtime: source.mtimeMs / 1000,
          sha1: source.sha1,
        });
      } catch (err) {
        // The vector DB is derived state: keep the successfully copied source
        // file and let enqueue/reconcile rebuild it rather than failing import.
        log.warn('failed to publish pending library row after import', {
          user_id: maskId(uid),
          path: logPathRef(publishedPath),
          error: logErrorSummary(err),
        });
      }
      invalidateIndex();
      search.upsertContext(uid, publishedPath);
      kbIndexer.enqueue(uid, publishedPath, 'upsert');
      notifyDirtyContext(publishedPath);
      return { ok: true as const, path: publishedPath, bytes: source.bytes };
    });
    if (!result.ok) return result;
    // 记下"这份库内文件是从本地哪个文件复制来的"：库内是副本，不留这条线索，
    // 之后任何"写回原文所在文件夹"的能力都无从下手（见 features/import_origins）。
    recordImportLinkForUser(uid, result.path, source.absPath);
    log.info('imported local library file', {
      user_id: maskId(uid),
      path: logPathRef(result.path),
      ext: extOf(result.path),
      bytes: source.bytes,
      duration_ms: Date.now() - startedAt,
    });
    return result;
  } catch (err) {
    log.warn('local library file import failed', {
      user_id: maskId(uid),
      path: logPathRef(relpath),
      ext: extOf(relpath),
      duration_ms: Date.now() - startedAt,
      error: logErrorSummary(err),
    });
    return {
      ok: false,
      error: (err as Error).message || String(err),
      code: typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : 'E_IMPORT_FAILED',
    };
  }
}

/** User-facing delete — files or dirs (recursive), refuses to touch the root index. */
export function deleteContextTarget(relpath: string): Result<{ deletedPaths: string[] }> {
  return deleteContextTargetForUser(getActiveUserId(), relpath);
}

export function deleteContextTargetForUser(uid: string, relpath: string): Result<{ deletedPaths: string[] }> {
  if (!relpath.trim()) {
    return { ok: false, error: 'contexts root cannot be deleted', code: 'E_CONTEXTS_ROOT' };
  }
  let p: string;
  try { p = resolvePathForRoot(contextsRootForUser(uid), relpath, { mustExist: true }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (path.basename(p) === CONTEXTS_INDEX_FILENAME) {
    return { ok: false, error: t('errors.cant_delete_index') };
  }
  const droppedRels = _collectRelsUnder(p, relpath);
  try {
    const st = fs.statSync(p);
    if (st.isDirectory()) fs.rmSync(p, { recursive: true, force: true });
    else fs.unlinkSync(p);
  } catch (err) { return { ok: false, error: (err as Error).message }; }
  if (uid === getActiveUserId()) invalidateIndex();
  for (const r of droppedRels) {
    search.dropContext(uid, r);
    kbIndexer.enqueue(uid, r, 'delete');
    notifyDeletedContext(r);
  }
  return { ok: true, deletedPaths: droppedRels };
}

/** Walk a path that's about to be deleted; collect every KB-supported doc-id we hold. */
function _collectRelsUnder(absPath: string, rel: string): string[] {
  const out: string[] = [];
  let st: fs.Stats;
  try { st = fs.statSync(absPath); } catch { return out; }
  if (st.isFile()) {
    if (isAllowedName(path.basename(absPath))) out.push(rel);
    return out;
  }
  const stack: Array<{ abs: string; rel: string }> = [{ abs: absPath, rel }];
  while (stack.length) {
    const cur = stack.pop()!;
    let items: fs.Dirent[];
    try { items = fs.readdirSync(cur.abs, { withFileTypes: true }); } catch { continue; }
    for (const e of items) {
      if (CONTEXTS_IGNORE.has(e.name) || e.name.startsWith('.')) continue;
      const childRel = cur.rel ? `${cur.rel}/${e.name}` : e.name;
      const childAbs = path.join(cur.abs, e.name);
      if (e.isDirectory()) stack.push({ abs: childAbs, rel: childRel });
      else if (e.isFile() && isAllowedName(e.name)) out.push(childRel);
    }
  }
  return out;
}

export function createContextDir(relpath: string): Result<{ path: string; existed?: boolean }> {
  let p: string;
  try { p = resolvePath(relpath); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (fs.existsSync(p)) {
    if (fs.statSync(p).isDirectory()) return { ok: true, path: relpath, existed: true };
    return { ok: false, error: 'path exists and is not a directory' };
  }
  try { fs.mkdirSync(p, { recursive: true }); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  invalidateIndex();
  return { ok: true, path: relpath };
}

function validateContextCopySource(sourceAbs: string): Result<{ fileCount: number; bytes: number }> {
  const stack = [sourceAbs];
  let fileCount = 0;
  let bytes = 0;
  while (stack.length) {
    const current = stack.pop()!;
    let st: fs.Stats;
    try { st = fs.lstatSync(current); }
    catch { return { ok: false, error: 'not_found' }; }
    if (st.isSymbolicLink()) return { ok: false, error: 'symlink_not_supported' };
    if (st.isDirectory()) {
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(current, { withFileTypes: true }); }
      catch { return { ok: false, error: 'read_failed' }; }
      for (const entry of entries) {
        if (entry.name.startsWith('.') || CONTEXTS_IGNORE.has(entry.name)) {
          return { ok: false, error: 'unsupported_destination' };
        }
        stack.push(path.join(current, entry.name));
      }
      continue;
    }
    if (!st.isFile()) return { ok: false, error: 'unsupported_destination' };
    if (!isAllowedName(path.basename(current)) || st.size > MAX_FILE_BYTES) {
      return { ok: false, error: 'unsupported_destination' };
    }
    fileCount += 1;
    bytes += st.size;
  }
  return { ok: true, fileCount, bytes };
}

function indexCopiedContext(uid: string, rel: string): void {
  search.upsertContext(uid, rel);
  kbIndexer.enqueue(uid, rel, 'upsert');
  notifyDirtyContext(rel);
}

/** Terminal task copies use their original account, never the active user's root. */
export async function archiveContextFileForUser(
  uid: string, sourceAbs: string, rel: string, assertCurrent: () => void, expectedSha256?: string,
) {
  if (!isAllowedName(path.basename(sourceAbs))) throw new Error('unsupported archive source');
  return copyVersionedLocalFile(sourceAbs, rel, {
    expectedSha256,
    lock: `contexts:${uid}`,
    root: userCloudRoot(uid),
    maxBytes: MAX_FILE_BYTES,
    resolve: (candidate) => {
      const target = resolvePathForRoot(contextsRootForUser(uid), candidate);
      if (!isAllowedName(path.basename(target)) || path.basename(target) === CONTEXTS_INDEX_FILENAME) {
        throw new Error('unsupported archive destination');
      }
      return target;
    },
    assertCurrent,
    onPublished: (published) => {
      invalidateIndex();
      indexCopiedContext(uid, published);
    },
  });
}

/** Copy a trusted internal source entry into a user-owned global Library.
 * The explicit uid keeps the check and publish in the source account even if
 * the application-level active account changes during the async copy. */
export async function copyContextEntryFromPathForUser(
  uid: string,
  sourceAbs: string,
  targetRel: string,
): Promise<Result<{ path: string; fileCount: number; bytes: number }>> {
  const root = contextsRootForUser(uid);
  let targetAbs: string;
  try { targetAbs = resolvePathForRoot(root, targetRel); }
  catch (err) { return { ok: false, error: (err as Error).message }; }

  let sourceStat: fs.Stats;
  try { sourceStat = fs.lstatSync(sourceAbs); }
  catch { return { ok: false, error: 'not_found' }; }
  if (sourceStat.isSymbolicLink() || (!sourceStat.isFile() && !sourceStat.isDirectory())) {
    return { ok: false, error: 'unsupported_destination' };
  }
  if (sourceStat.isFile() && !isAllowedName(path.basename(targetAbs))) {
    return { ok: false, error: 'unsupported_destination' };
  }
  const checked = validateContextCopySource(sourceAbs);
  if (checked.ok === false) return { ok: false, error: checked.error };
  const targetParent = path.dirname(targetAbs);
  try {
    if (!fs.statSync(targetParent).isDirectory()) return { ok: false, error: 'not_found' };
  } catch { return { ok: false, error: 'not_found' }; }

  try {
    const published = await copyLocalEntryAtomic(sourceAbs, targetAbs, {
      root,
      lockKey: `contexts:${uid}`,
      recursive: sourceStat.isDirectory(),
    });
    if (!published.published) return { ok: false, error: 'target_exists' };
    if (uid === getActiveUserId()) invalidateIndex();
    for (const rel of _collectRelsUnder(targetAbs, targetRel)) indexCopiedContext(uid, rel);
    return { ok: true, path: targetRel, fileCount: checked.fileCount, bytes: checked.bytes };
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'copy_failed' };
  }
}

/** Backward-compatible synchronous active-user wrapper for existing callers.
 * New transfer/import callers must use the explicit-uid atomic variant above. */
export function copyContextEntryFromPath(
  sourceAbs: string,
  targetRel: string,
): Result<{ path: string; fileCount: number; bytes: number }> {
  const uid = getActiveUserId();
  const root = contextsRootForUser(uid);
  let targetAbs: string;
  try { targetAbs = resolvePathForRoot(root, targetRel); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (fs.existsSync(targetAbs)) return { ok: false, error: 'target_exists' };
  const targetParent = path.dirname(targetAbs);
  try {
    if (!fs.statSync(targetParent).isDirectory()) return { ok: false, error: 'not_found' };
  } catch { return { ok: false, error: 'not_found' }; }
  let sourceStat: fs.Stats;
  try { sourceStat = fs.lstatSync(sourceAbs); }
  catch { return { ok: false, error: 'not_found' }; }
  if (sourceStat.isSymbolicLink() || (!sourceStat.isFile() && !sourceStat.isDirectory())) {
    return { ok: false, error: 'unsupported_destination' };
  }
  const checked = validateContextCopySource(sourceAbs);
  if (checked.ok === false) return { ok: false, error: checked.error };
  try {
    fs.cpSync(sourceAbs, targetAbs, {
      recursive: sourceStat.isDirectory(),
      errorOnExist: true,
      force: false,
      dereference: false,
    });
  } catch (err) {
    try { fs.rmSync(targetAbs, { recursive: true, force: true }); } catch { /* rollback staging copy */ }
    return { ok: false, error: (err as Error).message };
  }
  if (uid === getActiveUserId()) invalidateIndex();
  for (const rel of _collectRelsUnder(targetAbs, targetRel)) indexCopiedContext(uid, rel);
  return { ok: true, path: targetRel, fileCount: checked.fileCount, bytes: checked.bytes };
}

// ── Body helpers ────────────────────────────────────────────────────────
// No frontmatter. Files are plain markdown/text; `_INDEX.md` + first heading
// is enough for human browsing, `kb_search` covers model routing. Anything
// legacy organizer emitted as frontmatter is stripped on read.

type LibraryMetadata = { description?: string; cover?: string };

function libraryMetadataFile(userId: string): string {
  return path.join(contextsRootForUser(userId), '.kb', 'lib-meta.json');
}

function readLibraryMetadata(userId: string): Record<string, LibraryMetadata> {
  try {
    const stored: unknown = JSON.parse(fs.readFileSync(libraryMetadataFile(userId), 'utf8'));
    return stored && typeof stored === 'object' && !Array.isArray(stored)
      ? Object.assign(Object.create(null), stored) : Object.create(null);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.create(null);
    throw error;
  }
}

function libraryMetadataKey(userId: string, name: string): string {
  const root = contextsRootForUser(userId);
  const directory = resolvePathForRoot(root, name, { mustExist: true });
  const relative = path.relative(root, directory);
  if (!relative || relative.includes(path.sep) || !fs.lstatSync(directory).isDirectory()) {
    throw new Error('invalid library directory');
  }
  return relative;
}

export function getContextLibMeta(userId: string, name: string): LibraryMetadata {
  const key = libraryMetadataKey(userId, name);
  const entry = readLibraryMetadata(userId)[key];
  return {
    ...(typeof entry?.description === 'string' ? { description: entry.description } : {}),
    ...(typeof entry?.cover === 'string' ? { cover: entry.cover } : {}),
  };
}

export function setContextLibMeta(userId: string, name: string, patch: LibraryMetadata): Result {
  try {
    const key = libraryMetadataKey(userId, name);
    if (patch.cover !== undefined && patch.cover !== '' &&
      (patch.cover.length > 4 * 1024 * 1024 + 128 ||
        !/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(patch.cover))) {
      return { ok: false, error: 'invalid library cover' };
    }
    const entries = readLibraryMetadata(userId);
    entries[key] = { ...entries[key], ...patch,
      ...(patch.description !== undefined ? { description: patch.description.trim().slice(0, 500) } : {}) };
    const file = libraryMetadataFile(userId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeTextAtomicSync(file, JSON.stringify(entries, null, 2));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/** Rename within one explicit user's global Library. */
function renameContextEntryForUid(
  uid: string,
  srcRel: string,
  dstRel: string,
): Result<{ src: string; dst: string }> {
  const root = contextsRootForUser(uid);
  let src: string;
  let dst: string;
  try {
    src = resolvePathForRoot(root, srcRel, { mustExist: true });
    dst = resolvePathForRoot(root, dstRel);
  } catch (err) { return { ok: false, error: (err as Error).message }; }
  // On case-insensitive filesystems an inode check distinguishes a case-only
  // rename from a real collision.
  if (fs.existsSync(dst)) {
    let sameEntry = false;
    try {
      const s = fs.statSync(src);
      const d = fs.statSync(dst);
      sameEntry = typeof s.ino === 'number' && s.ino !== 0 && s.ino === d.ino;
    } catch { /* stat failure means potentially different entries */ }
    if (!sameEntry) return { ok: false, error: 'destination already exists' };
  }
  const srcIsFile = fs.statSync(src).isFile();
  if (src === dst) return { ok: true, src: srcRel, dst: dstRel };
  if (srcIsFile && !isAllowedName(path.basename(dst))) {
    return { ok: false, error: 'destination has unsupported extension' };
  }
  const oldKey = path.relative(root, src);
  const newKey = path.relative(root, dst);
  let metadata: Record<string, LibraryMetadata> | undefined;
  if (!srcIsFile && !oldKey.includes(path.sep) && !newKey.includes(path.sep)) {
    try {
      const entries = readLibraryMetadata(uid);
      if (Object.hasOwn(entries, oldKey)) {
        if (Object.hasOwn(entries, newKey)) return { ok: false, error: 'destination already has library metadata' };
        entries[newKey] = entries[oldKey];
        delete entries[oldKey];
        metadata = entries;
      }
    } catch (error) { return { ok: false, error: (error as Error).message }; }
  }
  const oldRels = _collectRelsUnder(src, srcRel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try { fs.renameSync(src, dst); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  if (metadata) {
    try { writeTextAtomicSync(libraryMetadataFile(uid), JSON.stringify(metadata, null, 2)); }
    catch (error) {
      try { fs.renameSync(dst, src); }
      catch (rollbackError) {
        log.error('library rename rollback failed', logErrorSummary(rollbackError));
        if (uid === getActiveUserId()) invalidateIndex();
        return { ok: false, error: 'could not restore library after metadata write failed' };
      }
      return { ok: false, error: (error as Error).message };
    }
  }
  if (uid === getActiveUserId()) invalidateIndex();
  for (const r of oldRels) {
    search.dropContext(uid, r);
    kbIndexer.enqueue(uid, r, 'delete');
    notifyDeletedContext(r);
  }
  for (const r of _collectRelsUnder(dst, dstRel)) {
    search.upsertContext(uid, r);
    kbIndexer.enqueue(uid, r, 'upsert');
    notifyDirtyContext(r);
  }
  return { ok: true, src: srcRel, dst: dstRel };
}

export function renameContextEntry(srcRel: string, dstRel: string): Result<{ src: string; dst: string }> {
  return renameContextEntryForUid(getActiveUserId(), srcRel, dstRel);
}

export function renameContextEntryForUser(
  uid: string,
  srcRel: string,
  dstRel: string,
): Result<{ src: string; dst: string }> {
  return renameContextEntryForUid(uid, srcRel, dstRel);
}

export function stripLegacyFrontmatter(text: string): string {
  if (typeof text !== 'string' || !text.startsWith('---\n')) return text || '';
  const m = text.match(/^---\n[\s\S]*?\n---\n?/);
  return m ? text.slice(m[0].length) : text;
}

export function firstHeading(text: string, maxChars = 100): string {
  const body = stripLegacyFrontmatter(text);
  for (const line of body.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    if (s.startsWith('#')) return s.replace(/^#+/, '').trim().slice(0, maxChars);
    return s.slice(0, maxChars);
  }
  return '';
}

// ── Index ────────────────────────────────────────────────────────────────
// Single root `_INDEX.md` for human browsing. No subdirectory index files.
// Rebuilt after any mutation; slim/flat views derived for the chat prompt
// and the organizer-view backward-compat caller.

const indexCache: IndexCache = {
  mtime: 0, rootMarkdown: '', flatMarkdown: '', entries: [],
};

export function invalidateIndex(): void {
  indexCache.mtime = 0;
  try { rebuildIndex(); }
  catch (err) { log.warn(`index rebuild failed: ${(err as Error).message}`); }
}

interface WalkNode { name: string; rel: string; full: string }

function walkContextNodes(root: string, relBase = ''): { dirs: WalkNode[]; files: WalkNode[] } {
  const dirs: WalkNode[] = [];
  const files: WalkNode[] = [];
  let items: fs.Dirent[];
  try { items = fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
  catch { return { dirs, files }; }
  for (const e of items) {
    if (CONTEXTS_IGNORE.has(e.name) || e.name.startsWith('.')) continue;
    const rel = relBase ? `${relBase}/${e.name}` : e.name;
    const full = path.join(root, e.name);
    if (e.isDirectory()) dirs.push({ name: e.name, rel, full });
    else if (e.isFile() && isAllowedName(e.name)) files.push({ name: e.name, rel, full });
  }
  return { dirs, files };
}

function collectAllEntries(root: string, relBase = ''): ContextIndexEntry[] {
  const out: ContextIndexEntry[] = [];
  const { dirs, files } = walkContextNodes(root, relBase);
  for (const f of files) {
    let title = '';
    if (TEXT_EXTS.has(extOf(f.name))) {
      try { title = firstHeading(fs.readFileSync(f.full, 'utf8')); }
      catch { /* ignore */ }
    }
    out.push({ path: f.rel, title });
  }
  for (const d of dirs) out.push(...collectAllEntries(d.full, d.rel));
  return out;
}

export function rebuildIndex(): IndexCache {
  fs.mkdirSync(contextsRoot(), { recursive: true });
  const allEntries = collectAllEntries(contextsRoot(), '');

  // Root-level view: subdirs with counts + root-level files with titles.
  const { dirs: rootDirs, files: rootFiles } = walkContextNodes(contextsRoot(), '');
  const dirCounts = new Map<string, number>();
  for (const e of allEntries) {
    const top = e.path.includes('/') ? e.path.split('/')[0] : '';
    if (top) dirCounts.set(top, (dirCounts.get(top) || 0) + 1);
  }

  // Root _INDEX.md (human-readable overview).
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const lines: string[] = [];
  lines.push(`# ${t('contexts.index.heading')}`, '');
  lines.push(`_${t('contexts.index.maintained_note', { stamp })}_`, '');
  lines.push(`> ${t('contexts.index.model_access_note')}`, '');
  if (!rootDirs.length && !rootFiles.length) {
    lines.push(t('contexts.index.empty_section'));
  } else {
    if (rootDirs.length) {
      lines.push(`## ${t('contexts.index.dirs_heading')}`);
      for (const d of rootDirs) {
        const n = dirCounts.get(d.name) || 0;
        lines.push(`- 📁 \`${d.name}/\` — ${t('contexts.index.file_count', { count: n })}`);
      }
      lines.push('');
    }
    if (rootFiles.length) {
      lines.push(`## ${t('contexts.index.root_files_heading')}`);
      for (const f of rootFiles) {
        const entry = allEntries.find((e) => e.path === f.name);
        lines.push(`- \`${f.name}\`${entry?.title ? ` — ${entry.title}` : ''}`);
      }
      lines.push('');
    }
  }
  try {
    fs.writeFileSync(
      path.join(contextsRoot(), CONTEXTS_INDEX_FILENAME),
      lines.join('\n').trimEnd() + '\n',
      'utf8',
    );
  } catch (err) { log.warn(`failed to write root _INDEX.md: ${(err as Error).message}`); }

  // Full root markdown — re-read what we just wrote, for getContextIndexMarkdown.
  let rootMd = '';
  try { rootMd = fs.readFileSync(path.join(contextsRoot(), CONTEXTS_INDEX_FILENAME), 'utf8'); }
  catch { rootMd = t('contexts.index.empty_kb'); }

  const flatLines = allEntries.length
    ? allEntries.map((e) => `- \`${e.path}\`${e.title ? ` — ${e.title}` : ''}`).join('\n')
    : t('contexts.index.empty_kb');

  indexCache.mtime = Date.now();
  indexCache.rootMarkdown = rootMd;
  indexCache.flatMarkdown = flatLines;
  indexCache.entries = allEntries;
  return indexCache;
}

export async function getContextIndexMarkdown(): Promise<string> {
  if (indexCache.mtime === 0) rebuildIndex();
  return indexCache.rootMarkdown;
}

export async function getContextIndexEntries(): Promise<ContextIndexEntry[]> {
  if (indexCache.mtime === 0) rebuildIndex();
  return [...indexCache.entries];
}
