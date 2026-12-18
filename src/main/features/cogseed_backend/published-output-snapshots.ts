import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream, promises as fs, realpathSync } from 'node:fs';
import * as path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { cogseedPublishedOutputsDir, WS_ROOT } from '../../paths';
import { safeId } from '../../storage';
import { MAX_BYTES_PDF } from '../../util/document-size-limits';
import { isPathAllowed } from '../../util/path-sandbox';

export function publishedOutputSnapshotPath(userId: string, cid: string, version: string, name: string): string | undefined {
  if (!safeId(cid) || !/^[a-f0-9]{64}$/.test(version) || !name || name === '.' || name === '..' || path.basename(name) !== name) {
    return undefined;
  }
  return path.join(cogseedPublishedOutputsDir(userId), cid, version, name);
}

export function isPublishedOutputStoragePath(candidate: string): boolean {
  const matches = (root: string, file: string) => {
    const [uid, local, runtime, published] = path.relative(root, file).split(path.sep);
    return safeId(uid) && local === 'local' && runtime === 'cogseed_runtime' && published === 'published-outputs';
  };
  if (matches(WS_ROOT, path.resolve(candidate))) return true;
  try {
    return matches(realpathSync(WS_ROOT), realpathSync(candidate));
  } catch {
    return false;
  }
}

export function isPublishedOutputSnapshot(userId: string, cid: string, candidate: string): boolean {
  if (!safeId(cid)) return false;
  const root = path.join(cogseedPublishedOutputsDir(userId), cid);
  const [version, name, ...tail] = path.relative(root, path.resolve(candidate)).split(path.sep);
  if (!name || tail.length || publishedOutputSnapshotPath(userId, cid, version, name) !== path.resolve(candidate)) return false;
  return isPathAllowed(candidate, [root]);
}

/** Pin the bytes of a verified publication before the next turn can overwrite
 * its working file. Unchanged bytes reuse the same version. */
export async function snapshotPublishedOutput(
  userId: string,
  cid: string,
  source: string,
  writableRoots: readonly string[],
): Promise<string | undefined> {
  if (!safeId(cid) || !writableRoots.length) return undefined;
  const real = await fs.realpath(source);
  if (!isPathAllowed(real, writableRoots)) return undefined;
  const input = await fs.open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const root = path.join(cogseedPublishedOutputsDir(userId), cid);
  const temporary = path.join(root, `.copy-${randomUUID()}`);
  try {
    const before = await input.stat();
    if (!before.isFile() || before.size > MAX_BYTES_PDF) return undefined;
    const hash = createHash('sha256');
    await fs.mkdir(root, { recursive: true });
    if (before.size === 0) {
      await fs.writeFile(temporary, '', { flag: 'wx', mode: 0o600 });
    } else {
      await pipeline(input.createReadStream({ end: before.size - 1, autoClose: false }),
        new Transform({
          transform(chunk: Buffer, _format, callback) {
            hash.update(chunk);
            callback(null, chunk);
          },
        }), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    }
    const after = await input.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) return undefined;
    const version = hash.digest('hex');
    const output = publishedOutputSnapshotPath(userId, cid, version, path.basename(source));
    if (!output) return undefined;
    await fs.mkdir(path.dirname(output), { recursive: true });
    try {
      await fs.link(temporary, output);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    return version;
  } finally {
    await input.close();
    await fs.rm(temporary, { force: true });
  }
}
