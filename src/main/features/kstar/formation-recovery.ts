/**
 * Reconcile completion-owned draft capture through the existing production
 * receiver. The pending marker is written WITH task completion, including
 * retained-result completion, so a dead host cannot lose the capture hook.
 * Historical tasks without a marker and settled outcomes are never backfilled.
 *
 * This lock is independent of the task-file lock: the receiver needs that
 * owning lock itself. Pending/unknown submissions are reconciled only by the
 * adapter's authoritative receipt protocol; this service never resets intent
 * or directly enqueues work. No scheduler, model or permanent knowledge write.
 */
import { createLogger } from '../../logger';
import { fileEditLock } from '../../util/locks';
import { logErrorSummary } from '../../util/log-redact';
import { readCogSeedTask, updateCogSeedTask } from '../cogseed_backend/task-store';
import { captureFormationForRun } from './formation-adapter';
import { createProductionFormationDeps } from './formation-receiver';

const log = createLogger('kstar.formation-recovery');

export async function reconcileProductionFormationCapture(userId: string, taskId: string): Promise<void> {
  await fileEditLock(`kstar-formation-capture:${userId}:${taskId}`).runExclusive(async () => {
    try {
      const task = await readCogSeedTask(userId, taskId);
      const marker = task?.formationCapture;
      if (!task || task.status !== 'completed' || task.executionRoute !== 'joint-v1'
        || marker?.status !== 'pending' || marker.requestId !== (task.lastResumeRequestId ?? task.requestId)) return;

      const capture = await captureFormationForRun(userId, { taskId, requestId: marker.requestId }, {
        ...createProductionFormationDeps(userId),
        // Empty observation logs otherwise acquire a new wall-clock timestamp
        // on each recovery and conflict before submit can look up its receipt.
        ...(task.terminalAt ? { now: () => task.terminalAt! } : {}),
      });
      await updateCogSeedTask(userId, taskId, current => {
        if (current.status !== 'completed' || current.executionRoute !== 'joint-v1'
          || (current.lastResumeRequestId ?? current.requestId) !== marker.requestId || current.formationCapture?.status !== 'pending'
          || current.formationCapture.requestId !== marker.requestId) return current;
        return { ...current, formationCapture: {
          requestId: marker.requestId, status: capture.status, reasons: [...capture.reasons],
          ...(capture.referenceId === undefined ? {} : { referenceId: capture.referenceId }),
        } };
      });
    } catch (error) {
      // Keep pending on infrastructure failures. One bad task must not abort
      // boot/manual recovery, and arbitrary user/error bodies stay out of logs.
      log.warn('formation capture recovery isolated one failure', { taskId, error: logErrorSummary(error) });
    }
  });
}
