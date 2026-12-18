import * as crypto from 'node:crypto';
import * as fs from 'node:fs';

/** sha256 of a file's bytes, hex. Returns undefined on any IO error so callers
 *  fall through to whatever fallback they implement (typically: pretend the
 *  file has no recorded sha — preserves pre-feature behaviour). */
export function sha256OfFile(absPath: string): string | undefined {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
  } catch {
    return undefined;
  }
}

/** Bounded memory verification for large staged attachments and published files. */
export async function streamFileSha256(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  const input = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    for await (const chunk of input.createReadStream()) hash.update(chunk);
  } finally {
    await input.close();
  }
  return hash.digest('hex');
}
