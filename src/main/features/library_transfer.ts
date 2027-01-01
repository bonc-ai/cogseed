/**
 * Unified Library copy/move operations.
 *
 * Renderer payloads contain only relative paths and logical Library refs.
 * Source resolution and every destination write stay behind the global and
 * project Library path validators. Cross-Library moves are copy-then-delete:
 * the source is removed only after the destination copy and index refresh
 * succeed; a failed source delete rolls the destination back best-effort.
 */

import * as path from 'node:path';

import * as contexts from './contexts';
import * as spaceFiles from './project_files';
import { getActiveUserGeneration, getActiveUserId } from './users';

export type LibraryScope = 'global' | 'space';
export type TransferMode = 'copy' | 'move';

export interface LibraryRef {
  scope: LibraryScope;
  spaceId?: string;
}

export interface TransferRequest {
  mode: TransferMode;
  source: LibraryRef;
  paths: string[];
  destination: LibraryRef & { dir?: string };
  /** Default `skip`. The renderer may ask for a safe duplicate only after the
   * user explicitly confirms a reported conflict. */
  collision?: 'skip' | 'duplicate';
}

export interface TransferItemResult {
  source: string;
  destination: string;
  ok: boolean;
  error?: string;
  fileCount?: number;
  bytes?: number;
}

export type TransferResult =
  | { ok: false; error: string }
  | {
    ok: true;
    mode: TransferMode;
    results: TransferItemResult[];
    succeeded: number;
    failed: number;
    skippedNested: number;
  };

export type MigrationResult =
  | { ok: false; error: string }
  | {
    ok: true;
    results: TransferItemResult[];
    succeeded: number;
    failed: number;
    skipped: number;
    /** Set only when files migrated successfully but index reconciliation failed. */
    reconcileError?: string;
  };

const MAX_BATCH_ENTRIES = 100;

function normalizeRel(input: unknown, allowEmpty = false): string {
  if (typeof input !== 'string') throw new Error('invalid_path');
  const raw = input.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!raw) {
    if (allowEmpty) return '';
    throw new Error('invalid_path');
  }
  if (path.isAbsolute(raw) || raw.includes('\x00')) throw new Error('invalid_path');
  const parts = raw.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part.startsWith('.'))) {
    throw new Error('invalid_path');
  }
  return parts.join('/');
}

function normalizeRef(input: unknown): LibraryRef {
  const raw = input as { scope?: unknown; spaceId?: unknown } | null;
  if (!raw || (raw.scope !== 'global' && raw.scope !== 'space')) throw new Error('invalid_scope');
  if (raw.scope === 'global') return { scope: 'global' };
  if (typeof raw.spaceId !== 'string' || !raw.spaceId || /[\\/\x00]/.test(raw.spaceId)) {
    throw new Error('invalid_space');
  }
  return { scope: 'space', spaceId: raw.spaceId };
}

function libraryKey(ref: LibraryRef): string {
  return ref.scope === 'global' ? 'global' : `project:${ref.spaceId}`;
}

function dedupeNested(paths: string[]): { paths: string[]; skipped: number } {
  const unique = Array.from(new Set(paths)).sort((a, b) => {
    const depth = a.split('/').length - b.split('/').length;
    return depth || a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  });
  const kept: string[] = [];
  for (const rel of unique) {
    if (kept.some((parent) => rel.startsWith(`${parent}/`))) continue;
    kept.push(rel);
  }
  return { paths: kept, skipped: unique.length - kept.length };
}

type OwnerGuard = () => void;

function ownerGuard(userId: string): OwnerGuard {
  const generation = getActiveUserGeneration();
  return () => {
    if (userId !== getActiveUserId() || generation !== getActiveUserGeneration()) {
      throw new Error('account_changed');
    }
  };
}

async function guarded<T>(guard: OwnerGuard, operation: () => Promise<T> | T): Promise<T> {
  guard();
  try {
    return await operation();
  } finally {
    guard();
  }
}

async function resolveSourceAbs(
  guard: OwnerGuard,
  userId: string,
  ref: LibraryRef,
  rel: string,
): Promise<
  { ok: true; absPath: string } | { ok: false; error: string }
> {
  return guarded(guard, () => {
    if (ref.scope === 'global') {
      try { return { ok: true, absPath: contexts.resolveContextEntryAbsPathForUser(userId, rel) }; }
      catch { return { ok: false, error: 'not_found' }; }
    }
    void userId;
    return Promise.resolve(spaceFiles.resolveSpaceEntryAbsPath(userId, ref.spaceId!, rel)).then((resolved) => (
      resolved.ok === false ? { ok: false, error: resolved.error } : { ok: true, absPath: resolved.absPath }
    ));
  });
}

async function copyInto(
  guard: OwnerGuard,
  userId: string,
  destination: LibraryRef,
  sourceAbs: string,
  targetRel: string,
): Promise<{ ok: true; fileCount: number; bytes: number; path: string } | { ok: false; error: string }> {
  return guarded(guard, async () => {
    if (destination.scope === 'global') {
      const copied = await contexts.copyContextEntryFromPathForUser(userId, sourceAbs, targetRel);
      if (copied.ok === false) return { ok: false, error: copied.error };
      return { ok: true, fileCount: copied.fileCount, bytes: copied.bytes, path: copied.path };
    }
    const copied = await spaceFiles.copySpaceEntryFromPath(
      userId,
      destination.spaceId!,
      sourceAbs,
      targetRel,
    );
    if (copied.ok === false) return { ok: false, error: copied.error };
    return { ok: true, fileCount: copied.fileCount, bytes: copied.bytes, path: 'name' in copied ? String(copied.name) : targetRel };
  });
}

/** Archive a source before a cross-Library move so a failed delete remains
 * recoverable in the owner's recycle bin. */
async function deleteFrom(
  guard: OwnerGuard,
  userId: string,
  ref: LibraryRef,
  rel: string,
): Promise<{ ok: true; deletedPaths?: string[] } | { ok: false; error: string }> {
  try {
    return await guarded(guard, async () => {
      if (ref.scope === 'global') {
        const archiveRel = `cloud/contexts/${rel}`;
        const { createAppRecycleBatchForCloudEntry } = await import('./recycle_bin');
        const archived = await createAppRecycleBatchForCloudEntry(
          userId,
          archiveRel,
          'context',
          { strict: true, targetPath: archiveRel },
        );
        if (!archived) return { ok: false, error: 'source_recycle_failed' };
        guard();
        const removed = contexts.deleteContextTargetForUser(userId, rel);
        guard();
        if (removed.ok === false) return { ok: false, error: removed.error };
        return { ok: true, deletedPaths: removed.deletedPaths };
      }
      const removed = await spaceFiles.deleteSpaceEntry(userId, ref.spaceId!, rel, {
        recycle: true,
        assertCurrent: guard,
      });
      if (removed.ok === false) return { ok: false, error: removed.error };
      return { ok: true };
    });
  } catch (err) {
    const message = (err as Error).message;
    if (message === 'account_changed') return { ok: false, error: message };
    return { ok: false, error: 'source_recycle_failed' };
  }
}

/** A destination copy is not the original source; remove it directly on a
 * failed source move without creating a second recycle entry. */
async function deleteDestinationRollback(
  guard: OwnerGuard,
  userId: string,
  ref: LibraryRef,
  rel: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    return await guarded(guard, async () => {
      if (ref.scope === 'global') return contexts.deleteContextTargetForUser(userId, rel);
      return spaceFiles.deleteSpaceEntry(userId, ref.spaceId!, rel);
    });
  } catch (err) {
    return { ok: false, error: (err as Error).message === 'account_changed' ? 'account_changed' : 'transfer_failed' };
  }
}

async function moveWithin(
  guard: OwnerGuard,
  userId: string,
  ref: LibraryRef,
  sourceRel: string,
  targetRel: string,
): Promise<{ ok: boolean; error?: string }> {
  return guarded(guard, async () => {
    if (ref.scope === 'global') return contexts.renameContextEntryForUser(userId, sourceRel, targetRel);
    return spaceFiles.renameSpaceFile(userId, ref.spaceId!, sourceRel, targetRel);
  });
}

function normalizeError(error: string | undefined): string {
  if (!error) return 'transfer_failed';
  if (error === 'account_changed' || error.includes('session account')) return 'account_changed';
  if (error === 'destination already exists' || error === 'target_exists') return 'target_exists';
  if (error === 'unsupported_destination' || error.includes('unsupported')) return 'unsupported_destination';
  if (error === 'not_found') return 'not_found';
  if (error === 'forbidden' || error === 'invalid_target') return 'invalid_target';
  return 'transfer_failed';
}

function duplicateTarget(targetRel: string, attempt: number): string {
  const stem = path.posix.basename(targetRel);
  const ext = path.posix.extname(stem);
  const base = ext ? stem.slice(0, -ext.length) : stem;
  const parent = path.posix.dirname(targetRel);
  const suffix = `${Date.now().toString(36)}${attempt > 0 ? `-${attempt}` : ''}`;
  const name = `${base}-copy-${suffix}${ext}`;
  return parent === '.' ? name : `${parent}/${name}`;
}

/** Copy every child from one personal Library into another. Conflict children
 * are skipped, never overwritten; the source remains untouched on any failure. */
export async function migratePersonalLibrary(
  userId: string,
  from: string,
  to: string,
  reconcile?: () => Promise<unknown>,
): Promise<MigrationResult> {
  const normalizeName = (value: unknown): string => {
    const rel = normalizeRel(value);
    if (rel.includes('/')) throw new Error('invalid_library');
    return rel;
  };
  let sourceName: string;
  let targetName: string;
  try {
    sourceName = normalizeName(from);
    targetName = normalizeName(to);
    if (sourceName === targetName) throw new Error('same_library');
    contexts.resolveContextEntryAbsPathForUser(userId, sourceName);
    contexts.resolveContextEntryAbsPathForUser(userId, targetName);
  } catch (err) {
    const message = (err as Error).message;
    return {
      ok: false,
      error: message === 'same_library' || message === 'invalid_library'
        ? message
        : message.includes('not found') ? 'not_found' : 'invalid_library',
    };
  }

  let children: string[];
  try { children = contexts.listContextChildAbsPathsForUser(userId, sourceName); }
  catch { return { ok: false, error: 'source_read_failed' }; }

  const guard = ownerGuard(userId);
  const results: TransferItemResult[] = [];
  for (const childAbs of children) {
    const name = path.basename(childAbs);
    const targetRel = `${targetName}/${name}`;
    let copied;
    try { copied = await guarded(guard, () => contexts.copyContextEntryFromPathForUser(userId, childAbs, targetRel)); }
    catch (err) { copied = { ok: false as const, error: (err as Error).message }; }
    if (copied.ok === true) {
      results.push({ source: name, destination: copied.path, ok: true, fileCount: copied.fileCount, bytes: copied.bytes });
    } else {
      results.push({
        source: name,
        destination: targetRel,
        ok: false,
        error: normalizeError(copied.error),
      });
    }
  }
  const succeeded = results.filter(row => row.ok).length;
  const skipped = results.filter(row => !row.ok && row.error === 'target_exists').length;
  const receipt: Extract<MigrationResult, { ok: true }> = {
    ok: true,
    results,
    succeeded,
    failed: results.length - succeeded - skipped,
    skipped,
  };
  if (reconcile) {
    try { await guarded(guard, reconcile); }
    catch (err) {
      const message = (err as Error).message;
      if (message === 'account_changed') return { ...receipt, reconcileError: message };
      receipt.reconcileError = message || 'reconcile_failed';
    }
  }
  return receipt;
}

export async function transferLibraryEntries(
  userId: string,
  request: TransferRequest,
): Promise<TransferResult> {
  let mode: TransferMode;
  let source: LibraryRef;
  let destination: LibraryRef;
  let targetDir: string;
  let normalizedPaths: string[];
  let collision: 'skip' | 'duplicate' = 'skip';
  try {
    mode = request?.mode;
    if (mode !== 'copy' && mode !== 'move') throw new Error('invalid_mode');
    source = normalizeRef(request?.source);
    destination = normalizeRef(request?.destination);
    targetDir = normalizeRel(request?.destination?.dir || '', true);
    if (!Array.isArray(request?.paths) || !request.paths.length || request.paths.length > MAX_BATCH_ENTRIES) {
      throw new Error('invalid_batch');
    }
    normalizedPaths = request.paths.map((entry) => normalizeRel(entry));
    if (request.collision !== undefined && request.collision !== 'skip' && request.collision !== 'duplicate') {
      throw new Error('invalid_collision');
    }
    collision = request.collision ?? 'skip';
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'invalid_request' };
  }

  const deduped = dedupeNested(normalizedPaths);
  const sameLibrary = libraryKey(source) === libraryKey(destination);
  const guard = ownerGuard(userId);
  const results: TransferItemResult[] = [];

  for (const sourceRel of deduped.paths) {
    const base = path.posix.basename(sourceRel);
    const targetRel = targetDir ? `${targetDir}/${base}` : base;
    const resultBase = { source: sourceRel, destination: targetRel };
    if (sameLibrary && (targetRel === sourceRel || targetRel.startsWith(`${sourceRel}/`))) {
      results.push({ ...resultBase, ok: false, error: targetRel === sourceRel ? 'target_exists' : 'invalid_target' });
      continue;
    }

    if (mode === 'move' && sameLibrary) {
      let moveTarget = targetRel;
      let moved = await moveWithin(guard, userId, source, sourceRel, moveTarget);
      let attempts = 0;
      while (!moved.ok && collision === 'duplicate' && moved.error === 'destination already exists' && attempts < 5) {
        moveTarget = duplicateTarget(targetRel, attempts++);
        moved = await moveWithin(guard, userId, source, sourceRel, moveTarget);
      }
      results.push(moved.ok
        ? { ...resultBase, destination: moveTarget, ok: true }
        : { ...resultBase, ok: false, error: normalizeError(moved.error) });
      continue;
    }

    const resolved = await resolveSourceAbs(guard, userId, source, sourceRel);
    if (resolved.ok === false) {
      results.push({ ...resultBase, ok: false, error: normalizeError(resolved.error) });
      continue;
    }
    let copied;
    try { copied = await copyInto(guard, userId, destination, resolved.absPath, targetRel); }
    catch (err) { copied = { ok: false as const, error: (err as Error).message }; }
    let finalCopy = copied;
    let finalTarget = targetRel;
    let attempts = 0;
    while (finalCopy.ok === false && collision === 'duplicate' && finalCopy.error === 'target_exists' && attempts < 5) {
      finalTarget = duplicateTarget(targetRel, attempts++);
      try { finalCopy = await copyInto(guard, userId, destination, resolved.absPath, finalTarget); }
      catch (err) { finalCopy = { ok: false as const, error: (err as Error).message }; }
    }
    if (finalCopy.ok === false) {
      results.push({ ...resultBase, ok: false, error: normalizeError(finalCopy.error) });
      continue;
    }
    if (mode === 'move') {
      const removed = await deleteFrom(guard, userId, source, sourceRel);
      if (!removed.ok) {
        const rollback = await deleteDestinationRollback(guard, userId, destination, finalTarget);
        results.push({
          ...resultBase,
          ok: false,
          error: rollback.ok ? 'source_delete_failed' : 'rollback_failed',
        });
        continue;
      }
      if (source.scope === 'global' && removed.deletedPaths?.length) {
        try {
          const { recordRemovedContextFiles } = await import('./cognition/source-removal');
          await guarded(guard, () => recordRemovedContextFiles(userId, removed.deletedPaths!));
        } catch (err) {
          const message = (err as Error).message;
          results.push({ ...resultBase, destination: finalTarget, ok: false, error: message === 'account_changed' ? message : 'record_failed' });
          continue;
        }
      }
    }
    results.push({
      ...resultBase,
      destination: finalTarget,
      ok: true,
      fileCount: finalCopy.fileCount,
      bytes: finalCopy.bytes,
    });
  }

  const succeeded = results.filter((row) => row.ok).length;
  return {
    ok: true,
    mode,
    results,
    succeeded,
    failed: results.length - succeeded,
    skippedNested: deduped.skipped,
  };
}
