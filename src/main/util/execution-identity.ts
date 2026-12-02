/** Pure storage projection. Raw identities remain provenance, never paths.
 * Preserve valid legacy derived ids; hash the complete overlong/unsafe form.
 * No uid, clock, lifecycle state or runtime-run inference participates. */
import { createHash } from 'node:crypto';

export function executionStorageIdentity(prefix: string, value: string): string {
  const legacy = prefix + value;
  return /^[A-Za-z0-9_-]{1,200}$/.test(legacy)
    ? legacy : `${prefix}h${createHash('sha256').update(legacy).digest('hex')}`;
}

/** Preserve every safe legacy revision; hash the complete identity including
 * its suffix on overflow. The revision stays recoverable from taskRevision,
 * so even an arbitrarily long decimal revision never grows the storage id. */
export function executionInstanceRevisionIdentity(baseId: string, revision: bigint): string {
  if (revision < 1n) throw new Error('invalid execution instance revision');
  const derived = `${baseId}-r${revision}`;
  return /^[A-Za-z0-9_-]{1,200}$/.test(derived)
    ? derived : `inst-h${createHash('sha256').update(derived).digest('hex')}`;
}

/** Host-generated taskRevision carries the unprojected lineage and sequence.
 * It is structural context only; source authority still comes from the owner. */
export function executionInstanceRevisionContext(taskRevision: string): { baseId: string; revision: bigint } | null {
  const match = /^(.*)-rev-([1-9][0-9]*)$/.exec(taskRevision);
  return match ? { baseId: match[1], revision: BigInt(match[2]) } : null;
}
