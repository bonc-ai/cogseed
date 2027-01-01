/** A publication closes over the bytes accepted by publish_outputs.
 * Only successful current-phase writes are admitted by the caller. The
 * model sees its working filenames, while history and archives share the
 * original read-only publication even when a later actor reuses the path. */
import { finalizeProducedFile } from '../produced_output_hooks';
import { emitProducedOutputs } from '../produced_outputs_bus';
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

    async capture(accepted: readonly string[], isCurrent: () => boolean = () => true) {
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
      if (!isCurrent()) return null;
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

function isExistingProducedFile(absPath: string): boolean {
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

/** An old model callback must not acquire overwrite rights in a new turn.
 * Check again after each async boundary, before changing shared state. */
export function createNativeOutputCallbacks(userId: string, cid: string, input: {
  turnProduced: Set<string>;
  producedPaths: Set<string>;
  segmentOutputs: ReturnType<typeof createSegmentOutputs>;
  projectId?: string;
  spaceId?: string | null;
  acceptsCallback: () => boolean;
  validatePublication: () => void;
  onValidation: (error?: string) => void;
}) {
  const { acceptsCallback, turnProduced, producedPaths } = input;
  return {
    async onFileWritten(absPath: string) {
      if (!acceptsCallback()) return;
      await finalizeProducedFile(absPath, { userId, cid, projectId: input.projectId, source: 'group_chat' });
      if (!acceptsCallback()) return;
      turnProduced.add(absPath);
      producedPaths.add(absPath);
    },
    hasProducedPath: (file: string) => acceptsCallback() && producedPaths.has(file),
    async onOutputsPublished(paths: string[]): Promise<string[]> {
      if (!acceptsCallback()) return [];
      const accepted = paths.map(file => path.resolve(file))
        .filter(file => turnProduced.has(file) && isExistingProducedFile(file));
      // An invalid correction must not replace a prior valid declaration.
      // An explicit empty declaration, however, suppresses heuristics.
      if (paths.length && !accepted.length) return [];
      const { error } = await inspectWrittenOutputs(accepted);
      if (!acceptsCallback()) return [];
      if (error) {
        input.onValidation(error);
        throw Object.assign(new Error('Deliverable validation failed'), { code: error });
      }
      input.validatePublication();
      const publication = await input.segmentOutputs.capture(accepted, acceptsCallback);
      if (!acceptsCallback()) return [];
      if (!publication) {
        input.onValidation('E_OUTPUT_UNVERIFIED');
        throw Object.assign(new Error('Publication snapshot unavailable'), { code: 'E_OUTPUT_UNVERIFIED' });
      }
      input.validatePublication();
      input.onValidation();
      emitProducedOutputs({ uid: userId, conversationId: cid, ...publication, publicationSpaceId: input.spaceId });
      return accepted;
    },
  };
}
