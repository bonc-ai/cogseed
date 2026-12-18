import * as autoTasks from '../features/auto_tasks';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';

export async function setAutoTaskEnabled(
  { taskId, enabled, expected, consent }: Record<string, any>, ctx: { userId: string },
) {
  if (consent !== undefined && (enabled !== true || !consent || typeof consent !== 'object' || Array.isArray(consent)
    || typeof consent.agentId !== 'string' || !consent.agentId || consent.background !== true
    || !['skip', 'ask', 'run_once'].includes(consent.missed)
    || (consent.generation !== undefined && (!Number.isSafeInteger(consent.generation) || consent.generation < 1)))) {
    throw new Error('invalid routine confirmation');
  }
  if (typeof enabled !== 'boolean') throw new Error('invalid enabled');
  if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
  if (expected !== undefined && (!expected || typeof expected !== 'object' || typeof expected.enabled !== 'boolean'
    || (expected.updatedAt !== undefined && typeof expected.updatedAt !== 'string')
    || (expected.deviceId !== undefined && typeof expected.deviceId !== 'string'))) throw new Error('invalid task state');
  const assertCurrent = captureSessionAccountGuard(ctx.userId);
  const result = await autoTasks.setTaskEnabled(ctx.userId, taskId, enabled, { assertCurrent, expected, consent });
  if (!result.ok) {
    const failure = result as { error: string; items?: unknown };
    // 依赖不就绪：把明细原样回给渲染层去提示，不抛成一句无法区分的错误。
    if (failure.error === 'requirements_not_ready') {
      return { ok: false, error: failure.error, items: Array.isArray(failure.items) ? failure.items : [] };
    }
    if (failure.error === 'task_changed') return { ok: false, error: failure.error };
    throw new Error(failure.error);
  }
  return { task: result.task };
}
