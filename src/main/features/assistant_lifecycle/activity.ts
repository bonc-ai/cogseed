/** Strict read-only lifecycle activity. Durable evidence and the actual bus
 * are observations only; never invoke recovery, reconciliation, consumption,
 * session construction or display-list enrichment from this reader. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createReadInputProof } from '../../util/read-input-proof';
import { listCogSeedTasks } from '../cogseed_backend/task-store';
import { cogseedTasksDirectory, cogseedPendingResultDeliveriesDirectory } from '../cogseed_backend/paths';
import { cogseedResultDeliveryStore } from '../cogseed_backend/result-delivery-store';
import { listAssistantRunActivityStrict } from '../group_chat/run_store';
import { readAssistantBusActivity } from '../group_chat/bus';
import { AssistantLifecycleError, type AssistantDeleteImpact } from './types';
type Activity = AssistantDeleteImpact['activity'];
const categories: readonly (keyof Activity)[] = ['activeTaskIds', 'waitingTaskIds', 'recoverableTaskIds', 'unknownTaskIds'];

export async function readAssistantLifecycleActivityStrict(userId: string, agentId: string): Promise<Activity> {
  const result: Activity = { activeTaskIds: [], waitingTaskIds: [], recoverableTaskIds: [], unknownTaskIds: [] };
  const merge = (activity: Activity) => { for (const key of categories) result[key].push(...activity[key]); };
  const proof = createReadInputProof();
  const observe = async (dir: string) => {
    proof.directory(dir);
    let entries: import('node:fs').Dirent[];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      if (!entry.name.endsWith('.json')) continue;
      if (!entry.isFile() || entry.isSymbolicLink()) throw new Error(`not a regular activity file: ${path.join(dir, entry.name)}`);
      proof.file(path.join(dir, entry.name));
    }
  };
  try {
    merge(readAssistantBusActivity(userId, agentId));
    await observe(cogseedTasksDirectory(userId));
    for (const task of await listCogSeedTasks(userId)) {
      if (task.agentId !== agentId) continue;
      if (['created', 'queued', 'running', 'waiting_user', 'recoverable', 'background'].includes(task.status)) result.activeTaskIds.push(task.taskId);
      if (task.status === 'waiting_user') result.waitingTaskIds.push(task.taskId);
      if (task.status === 'recoverable') result.recoverableTaskIds.push(task.taskId);
      if (task.resultDeliveryState === 'pending' || task.resultDeliveryState === 'pending-recovery'
        || task.errorCode === 'p3394_execution_uncertain') {
        result.activeTaskIds.push(task.taskId); result.unknownTaskIds.push(task.taskId);
      }
    }
    await observe(cogseedPendingResultDeliveriesDirectory(userId));
    for (const file of await cogseedResultDeliveryStore.listPendingFiles(userId)) {
      if (!file.executionId) throw new Error(`invalid pending delivery filename: ${file.fileName}`);
      const row = await cogseedResultDeliveryStore.read(userId, file.executionId);
      if (!row) throw new Error(`pending delivery disappeared: ${file.fileName}`);
      if (row.agentId === agentId) { result.activeTaskIds.push(row.taskId); result.unknownTaskIds.push(row.taskId); }
    }
    merge(await listAssistantRunActivityStrict(userId, agentId));
    merge(readAssistantBusActivity(userId, agentId));
    proof.assertCurrent();
    for (const key of categories) result[key] = [...new Set(result[key])].sort();
    return result;
  } catch (error) {
    if (error instanceof AssistantLifecycleError) throw error;
    throw new AssistantLifecycleError('E_ASSISTANT_LIFECYCLE_INVALID',
      `assistant activity read failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
