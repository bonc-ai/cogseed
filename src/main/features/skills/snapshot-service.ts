import { createHash } from 'node:crypto';
import * as syncFs from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ReadInputProof } from '../../util/read-input-proof';

export type SkillSnapshotEncoding = 'utf8' | 'base64';

export interface SkillSnapshotFile {
  path: string;
  content: string;
  contentHash: string;
  encoding?: SkillSnapshotEncoding;
}

export interface SkillSnapshotFileInput {
  path: string;
  content: string;
  contentHash?: string;
  encoding?: SkillSnapshotEncoding;
}

export interface SkillTreeSnapshot {
  files: SkillSnapshotFile[];
  manifestHash: string;
}

export type UnsupportedSkillSnapshotEntry = {
  path: string;
  kind: 'binary' | 'symlink' | 'too_large';
};

const MAX_FILES = 256;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MUST_BE_UTF8_PATHS = new Set(['SKILL.md', 'evals/evals.json']);
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const IGNORED_NAMES = new Set([
  '.DS_Store', '__MACOSX', '__pycache__', '.git', 'node_modules',
  '.venv', 'venv', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.uv-cache',
  '.tox', '.nox', '.nyc_output', 'htmlcov', 'dist', 'build', 'out', 'target',
  'coverage', '.cache', '.parcel-cache', '.next', '.nuxt', '.turbo', '.npm',
  '.pnpm-store', '.yarn', '.vite', '.svelte-kit', 'tmp', 'temp', '.tmp',
  'logs', 'log', '_install.json', '_cache.json', '_resource_manifest.json',
  '_marketplace.json', '_meta.json',
]);

function codepointCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hashText(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hashBytes(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function isValidUtf8Buffer(buffer: Buffer): boolean {
  try {
    STRICT_UTF8_DECODER.decode(buffer);
    return true;
  } catch {
    return false;
  }
}

export function normalizeSkillSnapshotPath(value: string): string {
  const input = String(value || '').trim();
  const raw = input.replace(/\\/g, '/');
  if (
    !raw
    || raw.startsWith('/')
    || raw.startsWith('//')
    || path.posix.isAbsolute(raw)
    || path.win32.isAbsolute(input)
    || /^[A-Za-z]:/.test(raw)
  ) throw new Error('invalid skill snapshot path');
  const parts = raw.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part.includes('\0'))) {
    throw new Error('invalid skill snapshot path');
  }
  if (parts.some((part) => part.startsWith('.') || IGNORED_NAMES.has(part))) {
    throw new Error('ignored skill snapshot path');
  }
  return parts.join('/');
}

export function skillSnapshotContentHash(content: string, encoding: SkillSnapshotEncoding = 'utf8'): string {
  if (encoding === 'base64') {
    return hashBytes(Buffer.from(content, 'base64'));
  }
  return hashText(content);
}

export function normalizeSkillSnapshotFiles(
  input: ReadonlyArray<SkillSnapshotFileInput>,
): SkillSnapshotFile[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_FILES) {
    throw new Error('invalid skill snapshot file count');
  }
  const seen = new Set<string>();
  let totalBytes = 0;
  const files = input.map((item): SkillSnapshotFile => {
    const rel = normalizeSkillSnapshotPath(item.path);
    if (seen.has(rel)) throw new Error(`duplicate skill snapshot path: ${rel}`);
    seen.add(rel);
    if (item.encoding !== undefined && item.encoding !== 'utf8' && item.encoding !== 'base64') {
      throw new Error(`invalid skill snapshot encoding: ${rel}`);
    }
    if (item.encoding === 'base64') {
      if (MUST_BE_UTF8_PATHS.has(rel)) {
        throw new Error(`binary skill snapshot file is not allowed for ${rel}`);
      }
      if (typeof item.content !== 'string') {
        throw new Error(`invalid skill snapshot content: ${rel}`);
      }
      const compact = item.content.replace(/\s+/g, '');
      if (compact.length > 0 && (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact))) {
        throw new Error(`invalid base64 skill snapshot content: ${rel}`);
      }
      // Guard against oversized base64 payloads before decoding into a Buffer.
      if (Math.ceil(compact.length / 4) * 3 > MAX_FILE_BYTES + 3) {
        throw new Error(`skill snapshot file too large: ${rel}`);
      }
      const rawBytes = Buffer.from(compact, 'base64');
      const canonical = rawBytes.toString('base64');
      if (canonical !== compact) {
        throw new Error(`invalid base64 skill snapshot content: ${rel}`);
      }
      if (rawBytes.length > MAX_FILE_BYTES) throw new Error(`skill snapshot file too large: ${rel}`);
      totalBytes += rawBytes.length;
      if (totalBytes > MAX_TOTAL_BYTES) throw new Error('skill snapshot tree too large');
      const contentHash = hashBytes(rawBytes);
      if (item.contentHash !== undefined && item.contentHash !== contentHash) {
        throw new Error(`skill snapshot content hash mismatch: ${rel}`);
      }
      return { path: rel, content: canonical, contentHash, encoding: 'base64' };
    }
    if (typeof item.content !== 'string' || item.content.includes('\0')) {
      throw new Error(`invalid skill snapshot content: ${rel}`);
    }
    const bytes = Buffer.byteLength(item.content, 'utf8');
    if (bytes > MAX_FILE_BYTES) throw new Error(`skill snapshot file too large: ${rel}`);
    totalBytes += bytes;
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error('skill snapshot tree too large');
    const contentHash = hashText(item.content);
    if (item.contentHash !== undefined && item.contentHash !== contentHash) {
      throw new Error(`skill snapshot content hash mismatch: ${rel}`);
    }
    return { path: rel, content: item.content, contentHash };
  }).sort((a, b) => codepointCompare(a.path, b.path));
  if (!files.some((file) => file.path === 'SKILL.md')) {
    throw new Error('skill snapshot is missing SKILL.md');
  }
  return files;
}

export function skillSnapshotManifestHash(files: ReadonlyArray<SkillSnapshotFile>): string {
  const normalized = normalizeSkillSnapshotFiles(files);
  const hash = createHash('sha256');
  hash.update('cogseed-skill-snapshot-v2\0');
  for (const file of normalized) {
    hash.update(file.path);
    if (file.encoding === 'base64') {
      hash.update('\0base64\0');
    } else {
      hash.update('\0');
    }
    hash.update(file.contentHash);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function snapshotSkillFiles(
  files: ReadonlyArray<SkillSnapshotFileInput>,
): SkillTreeSnapshot {
  const normalized = normalizeSkillSnapshotFiles(files);
  return { files: normalized, manifestHash: skillSnapshotManifestHash(normalized) };
}

function ignoredEntry(name: string): boolean {
  return name.startsWith('.')
    || IGNORED_NAMES.has(name)
    || /\.(pyc|pyo|log|tmp|temp|tsbuildinfo)$/.test(name)
    || name.includes('.bak-');
}

/**
 * Synchronously scan `skillDir` using the exact same ignore/symlink/binary/size
 * rules as `captureSkillTree` and return the first unsupported entry (symlink,
 * binary file in a required UTF-8 path such as `SKILL.md`/`evals/evals.json`,
 * or file/tree exceeding snapshot limits), or `null` if snapshot-compatible.
 */
export function findUnsupportedSkillSnapshotEntry(
  skillDir: string,
): UnsupportedSkillSnapshotEntry | null {
  const root = path.resolve(skillDir);
  let fileCount = 0;
  let totalBytes = 0;
  const walk = (dir: string, relBase = ''): UnsupportedSkillSnapshotEntry | null => {
    let entries: syncFs.Dirent[];
    try {
      entries = syncFs.readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => codepointCompare(a.name, b.name));
    } catch {
      return null;
    }
    for (const entry of entries) {
      if (ignoredEntry(entry.name)) continue;
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) return { path: rel, kind: 'symlink' };
      if (entry.isDirectory()) {
        const nested = walk(abs, rel);
        if (nested) return nested;
      } else if (entry.isFile()) {
        fileCount += 1;
        if (fileCount > MAX_FILES) return { path: rel, kind: 'too_large' };
        let size: number;
        try {
          size = syncFs.statSync(abs).size;
        } catch {
          continue;
        }
        if (size > MAX_FILE_BYTES) return { path: rel, kind: 'too_large' };
        totalBytes += size;
        if (totalBytes > MAX_TOTAL_BYTES) return { path: rel, kind: 'too_large' };
        if (MUST_BE_UTF8_PATHS.has(rel)) {
          const buffer = syncFs.readFileSync(abs);
          if (buffer.includes(0)) return { path: rel, kind: 'binary' };
        }
      }
    }
    return null;
  };
  return walk(root);
}

export async function captureSkillTree(skillDir: string, readProof?: ReadInputProof): Promise<SkillTreeSnapshot> {
  const root = path.resolve(skillDir);
  const files: SkillSnapshotFileInput[] = [];
  let totalBytes = 0;
  const walk = async (dir: string, relBase = ''): Promise<void> => {
    readProof?.directory(dir);
    const entries = (await fs.readdir(dir, { withFileTypes: true }))
      .sort((a, b) => codepointCompare(a.name, b.name));
    for (const entry of entries) {
      if (ignoredEntry(entry.name)) continue;
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`skill snapshot symlink is not allowed: ${rel}`);
      if (entry.isDirectory()) {
        await walk(abs, rel);
      } else if (entry.isFile()) {
        readProof?.file(abs);
        if (files.length >= MAX_FILES) throw new Error('invalid skill snapshot file count');
        const stat = await fs.stat(abs);
        if (stat.size > MAX_FILE_BYTES) throw new Error(`skill snapshot file too large: ${rel}`);
        totalBytes += stat.size;
        if (totalBytes > MAX_TOTAL_BYTES) throw new Error('skill snapshot tree too large');
        const buffer = await fs.readFile(abs);
        if (buffer.includes(0)) {
          if (MUST_BE_UTF8_PATHS.has(rel)) {
            throw new Error(`binary skill snapshot file is not allowed: ${rel}`);
          }
          files.push({ path: rel, content: buffer.toString('base64'), encoding: 'base64' });
        } else if (!MUST_BE_UTF8_PATHS.has(rel) && !isValidUtf8Buffer(buffer)) {
          files.push({ path: rel, content: buffer.toString('base64'), encoding: 'base64' });
        } else {
          files.push({ path: rel, content: buffer.toString('utf8') });
        }
      }
    }
  };
  await walk(root);
  readProof?.assertCurrent();
  return snapshotSkillFiles(files);
}

export async function materializeSkillTree(
  targetDir: string,
  files: ReadonlyArray<SkillSnapshotFile>,
): Promise<SkillTreeSnapshot> {
  const snapshot = snapshotSkillFiles(files);
  const root = path.resolve(targetDir);
  await fs.mkdir(root, { recursive: true });
  for (const file of snapshot.files) {
    const target = path.resolve(root, file.path);
    const relative = path.relative(root, target);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('invalid skill materialization path');
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    if (file.encoding === 'base64') {
      await fs.writeFile(target, Buffer.from(file.content, 'base64'));
    } else {
      await fs.writeFile(target, file.content, 'utf8');
    }
  }
  return snapshot;
}
