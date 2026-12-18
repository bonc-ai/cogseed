// Same-(userId, agentId) lifecycle mutex. Always acquire the real lock: async
// ancestry is never ownership. Callers enter before their business single-step
// lock and must not call another wrapper for a key they already hold.
import { fileEditLock } from '../../util/locks';
import { readAssistantLifecycleGate } from './store';
import { AssistantLifecycleError, type AssistantLifecycleGate, type AssistantDeleteImpact } from './types';

/** Both the staged gate and direct recycle must block every unsettled category. */
export function assertNoAssistantActivity(activity: AssistantDeleteImpact['activity']): void {
  if (Object.values(activity).some(ids => ids.length > 0)) {
    throw new AssistantLifecycleError('E_ASSISTANT_LIFECYCLE_ACTIVE_WORK', 'The assistant still has unfinished work.');
  }
}

function lockKey(userId: string, agentId: string): string {
  return `assistant-lifecycle:${JSON.stringify([userId, agentId])}`;
}

function blocked(gate: AssistantLifecycleGate): AssistantLifecycleError {
  return new AssistantLifecycleError(
    'E_ASSISTANT_LIFECYCLE_BLOCKED',
    `assistant lifecycle is ${gate.state}`,
    { state: gate.state, ...(gate.operationId ? { operationId: gate.operationId } : {}) },
  );
}

/** Read-only final admission check. The caller must hold the lifecycle lock
 *  when this guards a final write; entry wrappers below do that. */
export async function assertAssistantLifecycleAvailable(userId: string, agentId: string): Promise<void> {
  if (!agentId) return;
  const gate = await readAssistantLifecycleGate(userId, agentId);
  if (!gate) return;
  if (gate.state === 'deletion_pending' || gate.state === 'archived' || gate.state === 'deleted') {
    throw blocked(gate);
  }
}

export async function withAssistantLifecycleAdmission<T>(
  userId: string,
  agentId: string | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  return withAssistantLifecycleAdmissions(userId, agentId ? [agentId] : [], operation);
}

/** Acquire all affected assistants in a stable order before a short owning
 *  write/admission. No callback capability or implicit bypass escapes the lock.
 *  Callers must keep model/tool/executor waits outside this boundary. */
export async function withAssistantLifecycleAdmissions<T>(
  userId: string,
  agentIds: readonly string[],
  operation: () => Promise<T>,
): Promise<T> {
  const ids = [...new Set(agentIds.filter(Boolean))].sort();
  const acquire = async (index: number): Promise<T> => {
    if (index < ids.length) {
      return withAssistantLifecycleGateLock(userId, ids[index], () => acquire(index + 1));
    }
    for (const id of ids) await assertAssistantLifecycleAvailable(userId, id);
    return operation();
  };
  return acquire(0);
}

/** Service-only lock that permits observing/continuing a pending gate.
 *  It is deliberately non-reentrant, including in inherited async chains. */
export async function withAssistantLifecycleGateLock<T>(
  userId: string,
  agentId: string,
  operation: () => Promise<T>,
): Promise<T> {
  return fileEditLock(lockKey(userId, agentId)).runExclusive(operation);
}
