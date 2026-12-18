import { describe, it, expect } from 'vitest';
import {
  TASK_EXECUTION_STATES, deriveDeliveryState, deriveExecutionState, deriveRecoveryAdvice,
  derivePresentedExecutionState, deriveSnapshotPresentation, deriveWaitingFor, isRetrySafe, isSubStep,
  selectCurrentBusinessTask, subStepsCompletedWithoutRootDelivery,
} from '../../../src/main/features/task-presentation';
import type { CogSeedTaskRecord, CogSeedTaskStatus } from '../../../src/main/features/cogseed_backend/types';

function task(overrides: Partial<CogSeedTaskRecord> = {}): CogSeedTaskRecord {
  return {
    schemaVersion: 3 as never,
    taskId: 'task-1',
    sessionId: 'session-1',
    runtimeSessionId: 'runtime-1',
    requestId: 'req-1',
    ownerId: 'user-1',
    status: 'running',
    task: 'do the thing',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  } as unknown as CogSeedTaskRecord;
}

describe('DS-03 执行状态（10 态）与投递状态（4+unknown）', () => {
  it('keeps every original status as-is, including a host-owned background run', () => {
    const statuses: CogSeedTaskStatus[] = ['planned', 'created', 'queued', 'running', 'waiting_user', 'recoverable', 'background', 'completed', 'failed', 'cancelled'];
    const derived = statuses.map((status) => deriveExecutionState(task({ status })));
    expect(derived).toEqual(statuses);
    expect(new Set(TASK_EXECUTION_STATES)).toEqual(new Set(statuses));
    // A job id alone never turns a running task into background.
    const withJob = task({ status: 'running', backgroundJobId: 'job-1' });
    expect(deriveExecutionState(withJob)).toBe('running');
  });

  it('never infers delivery: explicit values pass through, a saved plan is not-applicable, otherwise unknown', () => {
    expect(deriveDeliveryState(task({ status: 'planned' }))).toBe('not-applicable');
    expect(deriveDeliveryState(task({ status: 'planned', resultDeliveryState: 'pending' }))).toBe('not-applicable');
    expect(deriveDeliveryState(task({ status: 'completed', resultDeliveryState: 'delivered' }))).toBe('delivered');
    expect(deriveDeliveryState(task({ status: 'completed', resultDeliveryState: 'pending' }))).toBe('pending');
    expect(deriveDeliveryState(task({ status: 'completed', resultDeliveryState: 'pending-recovery' }))).toBe('pending-recovery');
    // Historical records without delivery evidence must stay unknown.
    expect(deriveDeliveryState(task({ status: 'completed' }))).toBe('unknown');
    expect(deriveDeliveryState(task({ status: 'running' }))).toBe('unknown');
    expect(deriveDeliveryState(task({ status: 'failed' }))).toBe('unknown');
  });

  it('derives the waiting party and original entry only from durable wait evidence', () => {
    expect(deriveWaitingFor(task({ status: 'completed' }))).toBeUndefined();
    const native = task({
      status: 'waiting_user', executionKind: 'cogseed-native', executionId: 'exec-1',
      agentId: 'agent-1', conversationId: 'conv-1', groupChatRunId: 'run-1', groupChatSourceMessageId: 'msg-1',
      nativeFormWait: {
        taskId: 'task-1', executionId: 'exec-1', ownerId: 'user-1', conversationId: 'conv-1',
        agentId: 'agent-1', runId: 'run-1', sourceMessageId: 'msg-1', turnId: 'turn-1', messageId: 'message-1',
        formId: 'form-1', fields: [{ id: 'f1', label: 'Name', type: 'text' }], cleanText: 'fill it',
        requestId: 'req-1',
      } as never,
    });
    expect(deriveWaitingFor(native)).toMatchObject({
      who: 'user', what: 'form', entry: 'native-form', taskId: 'task-1',
      formId: 'form-1', messageId: 'message-1', requestId: 'req-1',
    });
    // An approval/material wait has no separate descriptor: route to the original
    // task detail instead of guessing the kind.
    expect(deriveWaitingFor(task({ status: 'waiting_user' }))).toMatchObject({
      who: 'user', what: 'unknown', entry: 'task-detail',
    });
  });

  it('offers no automatic retry for an unverified outcome', () => {
    expect(deriveRecoveryAdvice(task({ status: 'recoverable' }))).toMatchObject({ mode: 'resume', entry: 'resume' });
    expect(deriveRecoveryAdvice(task({ status: 'completed', resultDeliveryState: 'pending-recovery' })))
      .toMatchObject({ mode: 'verify-receipt', entry: 'recover-result' });
    expect(deriveRecoveryAdvice(task({ status: 'completed', resultDeliveryState: 'pending' })))
      .toMatchObject({ mode: 'verify-receipt', entry: 'recover-result' });
    // Unknown delivery + failed = inspect the original task, never a retry-safe claim.
    const failed = deriveRecoveryAdvice(task({ status: 'failed', errorCode: 'timeout' }));
    expect(failed.mode).toBe('inspect');
    expect(failed.entry).toBe('open-task');
    expect(deriveRecoveryAdvice(task({ status: 'running' })).mode).toBe('none');
  });

  it('keeps the root as current, accepts a newer legitimate plan, and never lets a child steal it', () => {
    const completed = task({ taskId: 'root-old', status: 'completed', updatedAt: '2026-12-01T00:00:00.000Z' });
    const newerChild = task({ taskId: 'child-new', status: 'running', updatedAt: '2026-12-02T00:00:00.000Z', parentTaskId: 'root-old' });
    const newerPlan = task({ taskId: 'plan-new', status: 'planned', updatedAt: '2026-12-03T00:00:00.000Z' });
    // A child never displaces its root.
    expect(selectCurrentBusinessTask([completed, newerChild])).toBe(0);
    // A legitimately newer planned root is the current business item.
    expect(selectCurrentBusinessTask([completed, newerPlan])).toBe(1);
    // The trusted current child resolves its own root, not another newer root.
    expect(selectCurrentBusinessTask([completed, newerChild, newerPlan], { currentTaskId: 'child-new' })).toBe(0);
    expect(selectCurrentBusinessTask([newerChild], { currentTaskId: 'child-new' })).toBe(-1);
    // Archived rows are skipped; only children means the latest child.
    const archived = task({ taskId: 'archived', status: 'completed', updatedAt: '2026-12-04T00:00:00.000Z', archivedAt: '2026-12-04T01:00:00.000Z' });
    expect(selectCurrentBusinessTask([archived, newerChild])).toBe(1);
    expect(selectCurrentBusinessTask([])).toBe(-1);
  });

  it('presents residual background and collaborator waits as their own states', () => {
    const background = task({ status: 'background' });
    expect(derivePresentedExecutionState(background)).toBe('needs-verification');
    expect(derivePresentedExecutionState(background, { backgroundInFlight: true })).toBe('background');
    expect(derivePresentedExecutionState(task({ status: 'running' }), { waitingCollaborator: true })).toBe('waiting-collaborator');
    expect(derivePresentedExecutionState(task({ status: 'running' }))).toBe('running');
  });

  it('routes recoverable by the original execution kind and verifies an existing result first', () => {
    expect(deriveRecoveryAdvice(task({ status: 'recoverable' }))).toMatchObject({ mode: 'resume', entry: 'resume' });
    expect(deriveRecoveryAdvice(task({ status: 'recoverable', executionKind: 'group-chat' })))
      .toMatchObject({ mode: 'inspect', entry: 'open-task' });
    expect(deriveRecoveryAdvice(task({ status: 'recoverable', resultDeliveryState: 'pending-recovery' })))
      .toMatchObject({ mode: 'verify-receipt', entry: 'recover-result' });
    // Group Chat has no original result-receipt entry: never claim re-delivery.
    expect(deriveRecoveryAdvice(task({ status: 'completed', executionKind: 'group-chat', resultDeliveryState: 'pending-recovery' })))
      .toMatchObject({ mode: 'none' });
    // A real needs_review gate turns the human wait into the original approval entry.
    const gated = deriveSnapshotPresentation(task({ status: 'waiting_user' }), [], { pendingGate: { gateId: 'gate-1' } });
    expect(gated.waitingFor).toMatchObject({ who: 'user', what: 'approval', entry: 'review-gate', gateId: 'gate-1' });
    expect(gated.presentedState).toBe('waiting_user');
  });

  it('sub-step completion never proves the root result was delivered', () => {
    const steps = [task({ status: 'completed' }), task({ status: 'completed' })];
    expect(subStepsCompletedWithoutRootDelivery(task({ resultDeliveryState: 'pending-recovery' }), steps)).toBe(true);
    expect(subStepsCompletedWithoutRootDelivery(task({ resultDeliveryState: undefined }), steps)).toBe(true);
    expect(subStepsCompletedWithoutRootDelivery(task({ resultDeliveryState: 'delivered' }), steps)).toBe(false);
    expect(subStepsCompletedWithoutRootDelivery(task({ resultDeliveryState: 'pending' }), [task({ status: 'failed' })])).toBe(false);
    expect(subStepsCompletedWithoutRootDelivery(null, steps)).toBe(false);
    expect(isSubStep(task({ parentTaskId: 'root-1' }))).toBe(true);
    expect(isSubStep(task())).toBe(false);
  });

  it('never calls an ordinary retry safe without an owner-produced no-side-effect proof', () => {
    // Neither a missing executionStartedAt nor an error code proves the task had
    // no side effects; the current original protocol produces no such proof, so
    // the Main boundary must keep refusing the ordinary retry.
    expect(isRetrySafe(task({ status: 'failed' }))).toBe(false);
    expect(isRetrySafe(task({ status: 'failed', executionStartedAt: '2026-12-01T00:00:01.000Z' }))).toBe(false);
    expect(isRetrySafe(task({ status: 'failed', errorCode: 'runtime_restart' }))).toBe(false);
    expect(isRetrySafe(task({ status: 'failed', errorCode: 'model_preflight' }))).toBe(false);
    expect(isRetrySafe(task({ status: 'failed', errorCode: 'provider_error', executionStartedAt: '2026-12-01T00:00:01.000Z' }))).toBe(false);
    expect(isRetrySafe(task({ status: 'completed', errorCode: 'model_preflight' }))).toBe(false);
  });

  it('snapshot presentation keeps waiting/delivery/root-substep facts separate', () => {
    const root = task({ taskId: 'root-1', status: 'completed', resultDeliveryState: 'unknown' });
    const children = [
      task({ taskId: 'step-1', status: 'completed', parentTaskId: 'root-1' }),
      task({ taskId: 'step-2', status: 'completed', parentTaskId: 'root-1' }),
    ];
    const presentation = deriveSnapshotPresentation(root, [root, ...children]);
    expect(presentation).toMatchObject({
      executionState: 'completed', presentedState: 'completed', deliveryState: 'unknown',
      rootDeliveryConfirmed: false, substepsCompletedWithoutRootDelivery: true,
    });
    expect(presentation.recovery.mode).toBe('none');
    const waiting = deriveSnapshotPresentation(
      task({ status: 'waiting_user' }),
      [task({ status: 'waiting_user' })],
    );
    expect(waiting.waitingFor).toMatchObject({ who: 'user', what: 'unknown', entry: 'task-detail' });
    expect(waiting.substepsCompletedWithoutRootDelivery).toBe(false);
    const delivered = deriveSnapshotPresentation(task({ status: 'completed', resultDeliveryState: 'delivered' }), []);
    expect(delivered).toMatchObject({ deliveryState: 'delivered', rootDeliveryConfirmed: true, substepsCompletedWithoutRootDelivery: false });
  });
});
