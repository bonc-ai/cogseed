/** Only a correlated reply may reach this module. Peer paths and prose are
 * never locators. Decode each digest-verified inline part in private staging
 * and reuse the conversation's immutable, content-addressed output store. */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { cogseedPublishedOutputsDir } from '../../paths';
import type { ReadInputProof } from '../../util/read-input-proof';
import { isPathAllowed } from '../../util/path-sandbox';
import { isPublishedOutputSnapshot, publishedOutputSnapshotPath, snapshotPublishedOutput } from '../cogseed_backend/published-output-snapshots';
import { inspectWrittenOutputs } from '../produced_files';
import { isProducedExt } from '../produced-file-extensions';
import { peerOutputDeclarations, P3394_ARTIFACT_LIMITS, sha256Hex } from './peer-output-parts';
import type { P3394PayloadPart } from './envelope';

export async function retainPeerOutputs(
  userId: string, cid: string, parts: readonly P3394PayloadPart[], assertCurrent: () => void,
): Promise<string[]> {
  const declarations = peerOutputDeclarations(parts);
  if (!declarations.length) return [];
  const invalid = () => new Error('p3394_output_unverified');
  assertCurrent();
  const root = cogseedPublishedOutputsDir(userId);
  await fs.mkdir(root, { recursive: true });
  const stage = await fs.mkdtemp(path.join(root, '.p3394-'));
  try {
    for (const [index, { name, digest, content }] of declarations.entries()) {
      assertCurrent();
      const folder = path.join(stage, String(index));
      if (!isProducedExt(path.extname(name).toLowerCase())) throw invalid();
      const file = path.join(folder, name);
      const frozen = publishedOutputSnapshotPath(userId, cid, digest, name);
      if (!frozen || !isPathAllowed(frozen, [root])) throw invalid();
      await fs.mkdir(folder);
      await fs.writeFile(file, content, { flag: 'wx', mode: 0o600 });
      assertCurrent();
      const version = await snapshotPublishedOutput(userId, cid, file, [folder]);
      if (version !== digest) throw invalid();
    }
    return await verifyPeerOutputs(userId, cid, parts, assertCurrent);
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

export async function verifyPeerSnapshot(userId: string, cid: string, file: string, proof?: ReadInputProof) {
  if (!isPublishedOutputSnapshot(userId, cid, file) || !isProducedExt(path.extname(file).toLowerCase())) return false;
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > P3394_ARTIFACT_LIMITS.maxFileBytes) return false;
  proof?.file(file);
  return sha256Hex(await fs.readFile(file)) === path.basename(path.dirname(file));
}

/** A recovered execution can verify an existing snapshot but cannot create
 * one from an old wire declaration or a mutable working directory. */
export async function verifyPeerOutputs(
  userId: string, cid: string, parts: readonly P3394PayloadPart[], assertCurrent: () => void, proof?: ReadInputProof,
): Promise<string[]> {
  const files = new Set<string>();
  for (const { digest, name } of peerOutputDeclarations(parts)) {
    assertCurrent();
    const file = publishedOutputSnapshotPath(userId, cid, digest, name);
    if (!file || !await verifyPeerSnapshot(userId, cid, file, proof)) throw new Error('p3394_output_unverified');
    files.add(file);
  }
  if (files.size && (await inspectWrittenOutputs(files)).error) throw new Error('p3394_output_unverified');
  assertCurrent();
  return [...files];
}
