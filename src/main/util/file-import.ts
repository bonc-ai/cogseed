import { streamFileSha256 } from './sha256';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

export interface LocalImportSource {
  absPath: string;
  bytes: number;
  mtimeMs: number;
  sha1: string;
}

const _importLocks = new Map<string, Promise<void>>();

/**
 * Serialize the small check-name/copy/publish critical section for one Library.
 * Hashing stays outside the lock, while duplicate checks and unique-name
 * allocation cannot race with another renderer window or native picker.
 */
export async function withLocalImportLock<T>(key: string, worker: () => Promise<T>): Promise<T> {
  const previous = _importLocks.get(key) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.catch(() => {}).then(() => current);
  _importLocks.set(key, tail);
  await previous.catch(() => {});
  try {
    return await worker();
  } finally {
    release();
    if (_importLocks.get(key) === tail) _importLocks.delete(key);
  }
}

export async function inspectLocalImportSource(
  absPath: string,
  maxBytes: number,
  opts?: { skipHash?: boolean },
): Promise<LocalImportSource> {
  if (!path.isAbsolute(absPath)) throw Object.assign(new Error('source path must be absolute'), { code: 'E_IMPORT_SOURCE' });
  const lst = await fsp.lstat(absPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw Object.assign(new Error('source must be a regular file'), { code: 'E_IMPORT_SOURCE' });
  }
  if (lst.size > maxBytes) {
    throw Object.assign(new Error(`file exceeds ${Math.round(maxBytes / 1024 / 1024)}MB limit`), {
      code: 'E_FILE_TOO_LARGE',
      bytes: lst.size,
    });
  }
  // 批量导入场景（如个人库→空间）不需要内容哈希做去重，跳过可省一次全文件读取。
  if (opts?.skipHash) {
    return { absPath, bytes: lst.size, mtimeMs: lst.mtimeMs, sha1: '' };
  }
  const hash = crypto.createHash('sha1');
  const stream = fs.createReadStream(absPath);
  for await (const chunk of stream) hash.update(chunk as Buffer);
  return { absPath, bytes: lst.size, mtimeMs: lst.mtimeMs, sha1: hash.digest('hex') };
}

/** Reject an existing symlink anywhere below an owned Library root. */
export async function assertLocalImportTarget(root: string, target: string): Promise<void> {
  const base = path.resolve(root);
  const absolute = path.resolve(target);
  const relative = path.relative(base, absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw Object.assign(new Error('invalid import target'), { code: 'E_IMPORT_TARGET' });
  }
  let current = base;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    try {
      const stat = await fsp.lstat(current);
      if (stat.isSymbolicLink()) {
        throw Object.assign(new Error('symbolic links are not supported for Library imports'), {
          code: 'E_IMPORT_TARGET_SYMLINK',
        });
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw err;
    }
  }
}

/**
 * Check-copy-publish an owned file or directory without deleting a concurrent
 * owner's target. The staged entry is published by an exclusive file link (or
 * directory rename) only after the per-Library lock sees the target free; on
 * failure cleanup touches only the staging path.
 */
export async function copyLocalEntryAtomic(
  sourceAbs: string,
  targetAbs: string,
  options: { root: string; lockKey: string; recursive?: boolean },
): Promise<{ published: boolean }> {
  await assertLocalImportTarget(options.root, targetAbs);
  await fsp.mkdir(path.dirname(targetAbs), { recursive: true });
  return withLocalImportLock(options.lockKey, async () => {
    await assertLocalImportTarget(options.root, targetAbs);
    if (fs.existsSync(targetAbs)) return { published: false };
    const staged = path.join(
      path.dirname(targetAbs),
      `.cogseed-transfer-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`,
    );
    try {
      await fsp.cp(sourceAbs, staged, {
        recursive: options.recursive === true,
        force: false,
        errorOnExist: true,
        dereference: false,
      });
      const st = await fsp.lstat(staged);
      if (st.isDirectory()) {
        await fsp.rename(staged, targetAbs);
      } else {
        // link never replaces an externally created regular file.
        await fsp.link(staged, targetAbs);
      }
      return { published: true };
    } finally {
      await fsp.rm(staged, { recursive: true, force: true }).catch(() => {});
    }
  });
}

/** Copy without loading file bytes into the Electron main-process heap. */
export async function copyLocalFileAtomic(
  source: string,
  target: string,
  expected?: Pick<LocalImportSource, 'bytes' | 'mtimeMs'>,
  options?: { beforePublish?: () => void; exclusive?: boolean },
): Promise<void> {
  return withStagedCopy(source, target, expected, async (temp) => {
    options?.beforePublish?.();
    if (options?.exclusive) {
      // Publish the completed file without replacing a new occupant at target.
      await fsp.link(temp, target);
      return;
    }
    try {
      await fsp.rename(temp, target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'EPERM') throw err;
      options?.beforePublish?.();
      await fsp.rm(target, { force: true });
      await fsp.rename(temp, target);
    }
  });
}

async function withStagedCopy<T>(
  source: string | Buffer,
  target: string,
  expected: Pick<LocalImportSource, 'bytes' | 'mtimeMs'> | undefined,
  publish: (temp: string) => Promise<T>,
): Promise<T> {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const temp = path.join(
    path.dirname(target),
    `.cogseed-import-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    if (typeof source === 'string') await fsp.copyFile(source, temp);
    else await fsp.writeFile(temp, source, { flag: 'wx' });
    if (expected && typeof source === 'string') {
      const [sourceAfter, tempAfter] = await Promise.all([fsp.stat(source), fsp.stat(temp)]);
      if (
        !sourceAfter.isFile()
        || tempAfter.size !== expected.bytes
        || sourceAfter.size !== expected.bytes
        || Math.abs(sourceAfter.mtimeMs - expected.mtimeMs) > 1
      ) {
        throw Object.assign(new Error('source file changed during import; retry the upload'), {
          code: 'E_IMPORT_SOURCE_CHANGED',
        });
      }
    }
    return await publish(temp);
  } finally {
    await fsp.rm(temp, { force: true }).catch(() => {});
  }
}

/** Compare the exact staged bytes without materialising two Office/PDF files in Main. */
async function sameFileBytes(staged: string, existing: string): Promise<boolean> {
  const file = await fsp.open(existing, 'r');
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for await (const chunk of fs.createReadStream(staged, { highWaterMark: buffer.length })) {
      const bytes = chunk as Buffer;
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(buffer, offset, bytes.length - offset);
        if (!bytesRead) return false;
        offset += bytesRead;
      }
      if (!bytes.equals(buffer.subarray(0, bytes.length))) return false;
    }
    return (await file.read(buffer, 0, 1)).bytesRead === 0;
  } finally {
    await file.close();
  }
}

/** Archive-only policy. Library owners validate both the requested and final
 * relative paths. Compare every version, even beyond a gap or a restart.
 * Publish the very same staged inode under the import lock, never replacing
 * a concurrent writer's file or deleting it on an uncertain outcome. */
export async function copyVersionedLocalFile(
  sourceAbs: string | Buffer,
  relative: string,
  options: {
    lock: string;
    root: string;
    maxBytes: number;
    resolve: (relative: string) => string;
    assertCurrent: () => void;
    onPublished: (rel: string) => void;
    validate?: (staged: string) => Promise<void>;
    /** Advance an explicit _vNNN suffix instead of appending a second one. */
    numberedRevision?: boolean;
    expectedSha256?: string;
  },
): Promise<{ path: string; skipped: boolean }> {
  const target = options.resolve(relative);
  const source = typeof sourceAbs === 'string'
    ? await inspectLocalImportSource(sourceAbs, options.maxBytes, { skipHash: true }) : undefined;
  const size = Buffer.isBuffer(sourceAbs) ? sourceAbs.length : source!.bytes;
  if (size > options.maxBytes) throw new Error('archive file exceeds size limit');
  return withLocalImportLock(options.lock, async () => {
    try {
      await assertLocalImportTarget(options.root, target);
    } catch (error) {
      // This check runs before staging or linking. A failure here is a
      // definitive rejection, unlike a lost acknowledgement after publish.
      if (options.expectedSha256) throw Object.assign(new Error('archive target unavailable'), { code: 'E_ARCHIVE_TARGET' });
      throw error;
    }
    options.assertCurrent();
    return withStagedCopy(sourceAbs, target, source, async (temp) => {
      if (options.expectedSha256 && await streamFileSha256(temp) !== options.expectedSha256) {
        throw new Error('archive source changed');
      }
      await options.validate?.(temp);
      const { dir, name, ext } = path.posix.parse(relative);
      const parent = path.dirname(target);
      const names = new Set(await fsp.readdir(parent));
      const suffixMatch = options.numberedRevision && /_v(\d{1,3})$/.exec(name);
      const stem = suffixMatch ? name.slice(0, suffixMatch.index) : name;
      const first = suffixMatch ? Number(suffixMatch[1]) : 1;
      const version = (n: number) => n === first ? name + ext : stem + '_v' + String(n).padStart(3, '0') + ext;
      for (const entry of names) {
        if (!entry.startsWith(stem) || !entry.endsWith(ext)) continue;
        const suffix = entry.slice(stem.length, -ext.length);
        if (suffixMatch && entry !== name + ext && !(/^_v\d{3,}$/.test(suffix) && Number(suffix.slice(2)) > first)) continue;
        // Include timestamp copies made by the original space uploader.
        if (entry !== name + ext && suffix && !/^(_v\d{3,}|-\d{8}-\d{6}(-\d+)?)$/.test(suffix)) continue;
        const existing = path.join(parent, entry);
        const stat = await fsp.lstat(existing);
        if (!stat.isFile()) throw new Error('invalid archive destination');
        if (stat.size === size && await sameFileBytes(temp, existing)) {
          options.assertCurrent();
          return { path: path.posix.join(dir, entry), skipped: true };
        }
      }
      let index = first;
      while (names.has(version(index))) index++;
      const rel = path.posix.join(dir, version(index));
      const destination = options.resolve(rel);
      await assertLocalImportTarget(options.root, destination);
      options.assertCurrent();
      // No await between the account/scope check and exclusive publication.
      fs.linkSync(temp, destination);
      options.onPublished(rel);
      return { path: rel, skipped: false };
    });
  });
}
