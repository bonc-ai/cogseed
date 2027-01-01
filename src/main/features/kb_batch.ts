/** Batch Library deletion with per-item receipts. Recycle archiving and actual
 * removal stay behind the existing personal/project owners; a failed item never
 * prevents the independently guarded items that follow. */
import { captureSessionAccountGuard } from '../model/core-agent/session-store';

import * as contexts from './contexts';
import * as projectFiles from './project_files';

export type KbBatchScope = 'personal' | 'workspace' | 'external';
export type KbBatchEntryType = 'file' | 'dir';

export interface KbBatchItem {
  path: string;
  type: KbBatchEntryType;
}

export interface KbBatchReceiptItem {
  path: string;
  ok: boolean;
  recycled: boolean;
  error?: string;
}

export type KbBatchReceipt = {
  results: KbBatchReceiptItem[];
  succeeded: number;
  failed: number;
  skippedNested: number;
  recycled: number;
};

const MAX_BATCH_ENTRIES = 100;

function normalizePath(input: unknown): string {
  if (typeof input !== 'string') throw new Error('invalid_path');
  const raw = input.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!raw || raw.includes('\x00')) throw new Error('invalid_path');
  const parts = raw.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.startsWith('.'))) {
    throw new Error('invalid_path');
  }
  return parts.join('/');
}

function validateScope(scope: unknown): asserts scope is Exclude<KbBatchScope, 'external'> {
  if (scope !== 'personal' && scope !== 'workspace') throw new Error('invalid_scope');
}

function validateItems(items: unknown): KbBatchItem[] {
  if (!Array.isArray(items) || !items.length || items.length > MAX_BATCH_ENTRIES) {
    throw new Error('invalid_batch');
  }
  const seen = new Map<string, KbBatchEntryType>();
  for (const item of items) {
    const path = normalizePath((item as KbBatchItem)?.path);
    const type = (item as KbBatchItem)?.type;
    if (type !== 'file' && type !== 'dir') throw new Error('invalid_entry_type');
    const prior = seen.get(path);
    if (prior && prior !== type) throw new Error('conflicting_entry_type');
    seen.set(path, type);
  }
  return Array.from(seen, ([path, type]) => ({ path, type }));
}

function validateSpaceId(value: string | undefined): string {
  if (typeof value !== 'string' || !value || /[\\/\x00]/.test(value) || value === '.' || value === '..') {
    throw new Error('invalid_space');
  }
  return value;
}

/** Return requested paths whose selected ancestor is also requested. Each still
 * gets a receipt so the renderer can explain why it was not separately deleted. */
function nestedChildren(items: KbBatchItem[]): Set<string> {
  const paths = items.map(item => item.path).sort((a, b) =>
    a.split('/').length - b.split('/').length || a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  const parents: string[] = [];
  const nested = new Set<string>();
  for (const path of paths) {
    if (parents.some(parent => path.startsWith(`${parent}/`))) nested.add(path);
    else parents.push(path);
  }
  return nested;
}

function normalizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (message.includes('session account')) return 'account_changed';
  if (message.includes('recycle')) return 'recycle_failed';
  if (message.includes('not found') || message === 'not_found') return 'not_found';
  if (message.includes('forbidden') || message.includes('invalid')) return 'invalid_path';
  if (message === 'space_file_recycle_failed') return 'recycle_failed';
  return 'delete_failed';
}

export async function deleteKbEntries(
  userId: string,
  scope: KbBatchScope,
  spaceId: string | undefined,
  items: unknown,
): Promise<KbBatchReceipt> {
  if (scope === 'external') return emptyReceipt('results', 'external_forbidden');
  try { validateScope(scope); } catch { return emptyReceipt('results', 'invalid_scope'); }
  let entries: KbBatchItem[];
  let workspaceId = '';
  try { entries = validateItems(items); }
  catch (err) { return emptyReceipt('results', normalizeError(err)); }
  if (scope === 'workspace') {
    try { workspaceId = validateSpaceId(spaceId); }
    catch (err) { return emptyReceipt('results', normalizeError(err)); }
  }

  const nested = nestedChildren(entries);
  const assertCurrent = captureSessionAccountGuard(userId);
  const results: KbBatchReceiptItem[] = [];
  for (const entry of entries) {
    const result: KbBatchReceiptItem = { path: entry.path, ok: false, recycled: false };
    try {
      assertCurrent();
      if (nested.has(entry.path)) {
        results.push({ ...result, error: 'nested_parent_selected' });
        continue;
      }
      if (scope === 'personal') {
        assertCurrent();
        const batch = await import('./recycle_bin').then(module => module.createAppRecycleBatchForCloudEntry(
          userId,
          `cloud/contexts/${entry.path}`,
          'context',
          { targetPath: `cloud/contexts/${entry.path}`, strict: true },
        ));
        assertCurrent();
        if (!batch) throw new Error('recycle_failed');
        const removed = contexts.deleteContextTargetForUser(userId, entry.path);
        if (removed.ok === false) throw new Error(removed.error);
        if (removed.deletedPaths.length) {
          const { recordRemovedContextFiles } = await import('./cognition/source-removal');
          await recordRemovedContextFiles(userId, removed.deletedPaths);
        }
      } else {
        assertCurrent();
        const removed = await projectFiles.deleteSpaceEntry(userId, workspaceId, entry.path, {
          recycle: true,
          assertCurrent,
        });
        if (removed.ok === false) throw new Error(removed.error);
        result.recycled = removed.recycled !== false;
      }
      if (scope === 'personal') result.recycled = true;
      result.ok = true;
    } catch (err) {
      result.error = normalizeError(err);
    }
    results.push(result);
  }

  const succeededRows = results.filter(row => row.ok);
  return {
    results,
    succeeded: succeededRows.length,
    failed: results.length - succeededRows.length,
    skippedNested: nested.size,
    recycled: succeededRows.filter(row => row.recycled).length,
  };
}

function emptyReceipt<K extends string>(_: K, error: string): KbBatchReceipt {
  return { results: [{ path: '', ok: false, recycled: false, error }], succeeded: 0, failed: 1, skippedNested: 0, recycled: 0 };
}
