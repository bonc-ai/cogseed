import type { RunCenterTask } from '../api/runCenter';

/** The host owns continuation and delivery proofs. Never infer permission
 * from a status label, even when a cached board omits its action set. */
export function isTaskArchivable(task: Pick<RunCenterTask, 'actions' | 'reviewStatus' | 'browser' | 'resultDeliveryState'>) {
  return (task.actions?.archiveBatch ?? task.actions?.archive) === true
    && !task.browser && task.reviewStatus !== 'waiting_confirmation'
    && task.resultDeliveryState !== 'pending' && task.resultDeliveryState !== 'pending-recovery';
}

export function isTaskPurgeable(task: Pick<RunCenterTask, 'actions' | 'reviewStatus' | 'browser' | 'resultDeliveryState'>) {
  return task.actions?.purge === true && !task.browser && task.reviewStatus !== 'waiting_confirmation'
    && task.resultDeliveryState !== 'pending' && task.resultDeliveryState !== 'pending-recovery';
}

export interface CleanupReceipt {
  changed: string[];
  failed: string[];
  retained?: string[];
  changedCount?: number;
  skippedCount?: number;
}

/** A duplicate in one category is harmless. A contradiction affects only
 * that ID. Never accept an out-of-scope ID, or replay a questionable batch. */
function reconcile(batch: string[], receipt: CleanupReceipt) {
  const changed = new Set(receipt.changed);
  const failed = new Set(receipt.failed);
  const retained = new Set(receipt.retained);
  const scope = new Set(batch);
  const reported = [...changed, ...failed, ...retained];
  const inconsistent = reported.some(id => !scope.has(id))
    || (receipt.changedCount !== undefined && receipt.changedCount !== changed.size)
    || (receipt.skippedCount !== undefined && receipt.skippedCount + reported.length !== batch.length);
  const confirmed = new Set<string>();
  const unknown = new Set<string>();
  let failures = 0;
  for (const id of batch) {
    const categories = Number(changed.has(id)) + Number(failed.has(id)) + Number(retained.has(id));
    if (categories > 1 || (!categories && (inconsistent || receipt.retained !== undefined))) unknown.add(id);
    else if (changed.has(id)) confirmed.add(id);
    else if (failed.has(id)) failures++;
  }
  return { confirmed, unknown, failures, inconsistent: inconsistent || unknown.size > 0 };
}

/** Only one request per confirmed batch. Stop on ambiguous results and
 * distinguish unsent IDs from an in-flight operation with a lost receipt. */
export async function processTaskSelection(
  ids: string[],
  execute: (batch: string[]) => Promise<CleanupReceipt>,
  isCurrent: () => boolean,
) {
  const selection = [...new Set(ids)];
  const changed = new Set<string>();
  const unknown = new Set<string>();
  let failed = 0;
  let issue: 'request' | 'receipt' | undefined;
  let cause: unknown;
  for (let offset = 0; offset < selection.length; offset += 500) {
    if (!isCurrent()) return null;
    const batch = selection.slice(offset, offset + 500);
    let receipt: CleanupReceipt;
    try {
      receipt = await execute(batch);
    } catch (error) {
      issue = 'request';
      cause = error;
      for (const id of batch) unknown.add(id);
      break;
    }
    const result = reconcile(batch, receipt);
    for (const id of result.confirmed) changed.add(id);
    for (const id of result.unknown) unknown.add(id);
    failed += result.failures;
    if (result.inconsistent) {
      issue = 'receipt';
      break;
    }
  }
  return isCurrent() ? {
    changed, failed, unknown, issue, cause, unconfirmed: unknown.size,
    skipped: selection.length - changed.size - failed - unknown.size,
  } : null;
}
