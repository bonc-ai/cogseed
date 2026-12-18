/** Pure wire checks. Do not import the filesystem-backed object store here. */
import * as crypto from 'node:crypto';
import type { P3394PayloadPart } from './envelope';

export const P3394_ARTIFACT_LIMITS = {
  /** Max files attached per envelope. */
  maxFiles: 3,
  /** Max bytes per file (inline base64 in the envelope). */
  maxFileBytes: 2 * 1024 * 1024,
  /** Max bytes for inbound decoding (defense in depth). */
  maxDecodeBytes: 4 * 1024 * 1024,
} as const;

const DIGEST_PREFIX = 'sha256:';

export function sha256Hex(content: Buffer | string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/** Normalize a digest: accepts both bare hex and the guide's sha256: form. */
export function normalizeDigest(digest: string): string | null {
  const raw = String(digest || '').trim().toLowerCase();
  const hex = raw.startsWith(DIGEST_PREFIX) ? raw.slice(DIGEST_PREFIX.length) : raw;
  return /^[a-f0-9]{64}$/.test(hex) ? hex : null;
}

/** The managed peer's terminal protocol is stricter than legacy inbound
 * attachments. A bare URI, missing digest or ambiguous filename is no proof. */
export function peerOutputDeclarations(parts: readonly P3394PayloadPart[]) {
  const resources = parts.filter(part => part.type !== 'text');
  if (!resources.length) return [];
  const invalid = () => new Error('p3394_output_unverified');
  if (resources.length > P3394_ARTIFACT_LIMITS.maxFiles) throw invalid();
  return resources.map(part => {
    const name = typeof part.name === 'string' ? part.name.trim() : '';
    const digest = typeof part.digest === 'string' && normalizeDigest(part.digest);
    if ((part.type !== 'resource' && part.type !== 'artifact') || !digest
      || !name || Buffer.byteLength(name) > 200 || /^[. ]|[. ]$|[\\/<>:"|?*\x00-\x1f\u202a-\u202e\u2066-\u2069]/u.test(name)
      || /^(?:con|prn|aux|nul|com\d|lpt\d)\./i.test(name)
      || !part.uri?.startsWith('data:') || part.uri.length > P3394_ARTIFACT_LIMITS.maxDecodeBytes
      || !/^data:[^,]*;base64,[A-Za-z0-9+/]+={0,2}$/.test(part.uri)) throw invalid();
    const payload = part.uri.slice(part.uri.indexOf(',') + 1);
    const content = Buffer.from(payload, 'base64');
    if (!content.length || content.length > P3394_ARTIFACT_LIMITS.maxFileBytes
      || content.toString('base64') !== payload || sha256Hex(content) !== digest) throw invalid();
    return { name, digest, content };
  });
}

export function validPeerReplyParts(parts: readonly P3394PayloadPart[]): boolean {
  try { peerOutputDeclarations(parts); return true; } catch { return false; }
}
