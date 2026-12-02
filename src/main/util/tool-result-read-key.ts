/** Durable result-read coordinates; never reconstruct them from observation prose. */
import { createHash } from 'node:crypto';
export function resultQueryDigest(query: string): string {
  return createHash('sha256').update(query.toLocaleLowerCase().replace(/\s+/g, ' ').trim()).digest('hex');
}
export function resultReadKey(input: { epoch: number; ref: string; sourceVersion: string; kind: 'chunk' | 'search'; cursor?: number; queryDigest?: string }): string {
  return `${input.epoch}:${input.kind}:${input.ref}:${input.sourceVersion}:${input.kind === 'chunk' ? input.cursor : input.queryDigest}`;
}
