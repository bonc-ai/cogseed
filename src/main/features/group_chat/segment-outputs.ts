/** A publication closes over the bytes accepted by publish_outputs.
 * Only successful current-phase writes are admitted by the caller. The
 * model sees its working filenames, while history and archives share the
 * original read-only publication even when a later actor reuses the path. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  isPublishedOutputSnapshot, publishedOutputSnapshotPath, snapshotPublishedOutput,
} from '../cogseed_backend/published-output-snapshots';
import { inspectWrittenOutputs, selectVisibleProducedFiles } from '../produced_files';

export function createSegmentOutputs(userId: string, cid: string, writableRoots?: readonly string[]) {
  const closed = new Set<string>();
  // An explicit empty declaration suppresses heuristics just like a failed
  // snapshot. Only absence of a declaration permits implicit selection.
  let declaration: { sources: Set<string>; files: string[]; failed: boolean } | undefined;
  return {
    get declared() { return declaration !== undefined; },

    acceptPeerSnapshots(files: readonly string[]) {
      if (!files.every(file => isPublishedOutputSnapshot(userId, cid, file))) throw new Error('E_OUTPUT_UNVERIFIED');
      declaration = { sources: new Set(), files: [...files], failed: false };
    },

    async capture(accepted: readonly string[]) {
      const sources = new Set(accepted);
      const versions = new Map<string, string>();
      try {
        for (const file of sources) {
          // Legacy unscoped turns do not participate in run-scoped archiving.
          if (!writableRoots) { versions.set(file, file); continue; }
          const version = await snapshotPublishedOutput(userId, cid, file, writableRoots);
          const frozen = version && publishedOutputSnapshotPath(userId, cid, version, path.basename(file));
          if (!frozen || !isPublishedOutputSnapshot(userId, cid, frozen)) break;
          versions.set(file, frozen);
        }
      } catch { /* Incomplete capture is a failed declaration, never a workspace fallback. */ }
      const failed = versions.size !== sources.size;
      declaration = { sources, files: failed ? [] : [...versions.values()], failed };
      return failed ? null : {
        acceptedAbsPaths: accepted,
        ...(writableRoots ? { sourceVersions: versions } : {}),
      };
    },

    async inspect(candidates: Iterable<string> = []) {
      if (declaration?.failed) return { ready: [], error: 'E_OUTPUT_UNVERIFIED' };
      // Reused closed paths require a fresh explicit declaration. They must
      // not become deliverables simply by winning the extension ranking.
      const paths = declaration?.files ?? selectVisibleProducedFiles([...candidates].filter(file => !closed.has(file)));
      return inspectWrittenOutputs(paths);
    },

    close() {
      if (declaration) for (const file of declaration.sources) closed.add(file);
      declaration = undefined;
    },
  };
}

export function isExistingProducedFile(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isFile();
  } catch {
    return false;
  }
}

export function existingProducedFiles(
  paths: Iterable<string>,
  onStale?: (absPath: string) => void,
): string[] {
  const out: string[] = [];
  for (const p of paths) {
    if (!p) continue;
    if (isExistingProducedFile(p)) {
      out.push(p);
    } else {
      onStale?.(p);
    }
  }
  return out;
}
