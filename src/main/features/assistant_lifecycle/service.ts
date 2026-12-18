// Internal DS-04 stage-1 lifecycle service: read-only preview + durable
// deletion gate admission. Archive/cleanup/restore are intentionally absent.
import { readAssistantDeleteImpactAdmitted, type AssistantLifecycleImpactDeps } from './impact';
import {
  assertAssistantLifecycleAvailable, assertNoAssistantActivity, withAssistantLifecycleAdmission,
  withAssistantLifecycleGateLock,
} from './admission';
import { readAssistantLifecycleGate, writeAssistantLifecycleGate } from './store';
import {
  AssistantLifecycleError, type AssistantDeleteImpact, type AssistantLifecycleGate,
  type AssistantLifecycleReceipt,
} from './types';

const OPERATION_ID = /^[A-Za-z0-9._:-]{1,120}$/;

function assertOperationId(value: unknown): string {
  if (typeof value !== 'string' || !OPERATION_ID.test(value)) {
    throw new AssistantLifecycleError('E_ASSISTANT_LIFECYCLE_INVALID', 'invalid operation id');
  }
  return value;
}

function assertRevision(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new AssistantLifecycleError('E_ASSISTANT_LIFECYCLE_INVALID', 'invalid revision');
  }
  return value;
}

function receipt(gate: AssistantLifecycleGate): AssistantLifecycleReceipt {
  if (!gate.operationId) {
    throw new AssistantLifecycleError('E_ASSISTANT_LIFECYCLE_CORRUPT', 'pending lifecycle gate has no operation');
  }
  return {
    schemaVersion: 1,
    ownerId: gate.ownerId,
    agentId: gate.agentId,
    operationId: gate.operationId,
    state: gate.state,
    revision: gate.revision,
    startedAt: gate.updatedAt,
  };
}

export async function previewAssistantDeletion(
  userId: string,
  agentId: string,
  deps: AssistantLifecycleImpactDeps = {},
): Promise<AssistantDeleteImpact> {
  return withAssistantLifecycleGateLock(userId, agentId, async () => {
    await assertAssistantLifecycleAvailable(userId, agentId);
    return readAssistantDeleteImpactAdmitted(userId, agentId, deps);
  });
}

/** Persist the deletion gate only after the caller confirmed this exact
 *  revision. Same operation is idempotent; a different operation must not
 *  overwrite the first. No archive/delete happens here. */
export async function beginAssistantDeletion(
  userId: string,
  request: { agentId: string; revision: string; operationId: string },
  deps: AssistantLifecycleImpactDeps = {},
): Promise<AssistantLifecycleReceipt> {
  const agentId = String(request?.agentId || '');
  if (!agentId) throw new AssistantLifecycleError('E_ASSISTANT_LIFECYCLE_INVALID', 'agent id required');
  const operationId = assertOperationId(request?.operationId);
  const revision = assertRevision(request?.revision);
  return withAssistantLifecycleGateLock(userId, agentId, async () => {
    const existing = await readAssistantLifecycleGate(userId, agentId);
    if (existing && existing.state !== 'available') {
      if (existing.state === 'deletion_pending') {
        if (existing.operationId === operationId) return receipt(existing);
        throw new AssistantLifecycleError(
          'E_ASSISTANT_LIFECYCLE_ALREADY_PROCESSING',
          'another assistant lifecycle operation is in progress',
          { state: existing.state, ...(existing.operationId ? { operationId: existing.operationId } : {}) },
        );
      }
      throw new AssistantLifecycleError(
        'E_ASSISTANT_LIFECYCLE_BLOCKED',
        `assistant lifecycle is ${existing.state}`,
        { state: existing.state, ...(existing.operationId ? { operationId: existing.operationId } : {}) },
      );
    }
    const impact = await readAssistantDeleteImpactAdmitted(userId, agentId, deps);
    if (impact.revision !== revision) {
      throw new AssistantLifecycleError(
        'E_ASSISTANT_LIFECYCLE_REVISION_STALE',
        'assistant deletion preview is stale',
      );
    }
    assertNoAssistantActivity(impact.activity);
    const gate = await writeAssistantLifecycleGate(userId, {
      schemaVersion: 1,
      ownerId: userId,
      agentId,
      state: 'deletion_pending',
      revision,
      operationId,
      updatedAt: new Date().toISOString(),
    });
    return receipt(gate);
  });
}

/** Read-only helper for stage-2 wiring: the caller still owns admission. */
export async function assertAssistantLifecycleAdmission(
  userId: string,
  agentId: string,
): Promise<void> {
  await assertAssistantLifecycleAvailable(userId, agentId);
}

export async function withAssistantLifecycleOperation<T>(
  userId: string,
  agentId: string,
  operation: () => Promise<T>,
): Promise<T> {
  return withAssistantLifecycleAdmission(userId, agentId, operation);
}
