/** Runtime steering registry.
 *
 * One accepted steering instruction is a host-owned record keyed by the
 * client's idempotency request id. `accepted` means the worker transport took
 * the frame; `consumed` means the kernel recorded it as a user turn for a later
 * model round; `unconsumed` means the run ended first. Nothing here schedules a
 * turn or starts a task: delivery stays on the existing runtime run.
 */
import { createHash } from 'node:crypto';

export type CogSeedSteerStatus = 'accepted' | 'consumed' | 'unconsumed';

export interface CogSeedSteerRecord {
  requestId: string;
  messageId: string;
  /** The runtime request that accepted this instruction, retained across
   * resumes so an idempotent retry reports the original delivery. */
  runId: string;
  status: CogSeedSteerStatus;
  acceptedAt: string;
  consumedAt?: string;
}

export interface CogSeedSteerReceipt extends CogSeedSteerRecord {
  taskId: string;
  runId: string;
}

export interface CogSeedSteerInput {
  content: string;
  requestId: string;
}

export interface CogSeedSteerStatusReport {
  taskId: string;
  active: boolean;
  steers: CogSeedSteerRecord[];
}

export type CogSeedSteerErrorCode =
  | 'steer_task_not_found'
  | 'steer_task_not_running'
  | 'steer_account_changed'
  | 'steer_conversation_unavailable'
  | 'steer_space_changed'
  | 'steer_request_conflict'
  | 'steer_not_delivered'
  | 'steer_content_invalid';

export class CogSeedSteerError extends Error {
  readonly code: CogSeedSteerErrorCode;
  constructor(code: CogSeedSteerErrorCode, message: string) {
    super(message);
    this.name = 'CogSeedSteerError';
    this.code = code;
  }
}

export function steerError(code: CogSeedSteerErrorCode, message: string): CogSeedSteerError {
  return new CogSeedSteerError(code, message);
}

export function steerContentDigest(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

interface TaskState {
  runId: string;
  active: boolean;
  records: Map<string, CogSeedSteerRecord>;
  byRequest: Map<string, string>;
  digests: Map<string, string>;
}

const MAX_RECORDS_PER_TASK = 100;

export class CogSeedSteeringRegistry {
  private readonly tasks = new Map<string, TaskState>();

  private state(taskId: string): TaskState {
    let state = this.tasks.get(taskId);
    if (!state) {
      state = { runId: '', active: false, records: new Map(), byRequest: new Map(), digests: new Map() };
      this.tasks.set(taskId, state);
    }
    return state;
  }

  /** Called after the controller registers a launch. A previous attempt's
   * still-accepted records become unconsumed; the original task is untouched. */
  begin(taskId: string, runId: string): void {
    const state = this.state(taskId);
    if (state.active) {
      for (const record of state.records.values()) {
        if (record.status === 'accepted') record.status = 'unconsumed';
      }
    }
    state.runId = runId;
    state.active = true;
  }

  /** Mark a run terminal. Accepted-but-not-yet-consumed instructions become
   * `unconsumed`; they are never replayed into another run automatically. */
  finish(taskId: string): void {
    const state = this.tasks.get(taskId);
    if (!state) return;
    state.active = false;
    for (const record of state.records.values()) {
      if (record.status === 'accepted') record.status = 'unconsumed';
    }
  }

  activeRunId(taskId: string): string | undefined {
    const state = this.tasks.get(taskId);
    return state?.active ? state.runId : undefined;
  }

  byRequest(taskId: string, requestId: string): CogSeedSteerRecord | undefined {
    const state = this.tasks.get(taskId);
    const messageId = state?.byRequest.get(requestId);
    return messageId ? state!.records.get(messageId) : undefined;
  }

  requestDigest(taskId: string, requestId: string): string | undefined {
    const state = this.tasks.get(taskId);
    const messageId = state?.byRequest.get(requestId);
    return messageId ? state!.digests.get(messageId) : undefined;
  }

  submit(input: {
    taskId: string;
    runId: string;
    requestId: string;
    messageId: string;
    contentDigest: string;
    deliver: (messageId: string) => boolean;
  }): CogSeedSteerReceipt {
    if (!input.requestId || !input.messageId) throw steerError('steer_content_invalid', 'invalid steering identity');
    const state = this.state(input.taskId);
    const priorId = state.byRequest.get(input.requestId);
    if (priorId) {
      if (state.digests.get(priorId) !== input.contentDigest) {
        throw steerError('steer_request_conflict', 'the same steering request id was submitted with different content');
      }
      const prior = state.records.get(priorId);
      if (!prior) throw steerError('steer_not_delivered', 'steering receipt is unavailable');
      return this.receipt(input.taskId, prior);
    }
    if (!state.active || state.runId !== input.runId) {
      throw steerError('steer_task_not_running', 'the runtime task is no longer running');
    }
    let delivered = false;
    try { delivered = input.deliver(input.messageId) === true; }
    catch { delivered = false; }
    if (!delivered) throw steerError('steer_not_delivered', 'the runtime worker did not accept the steering frame');
    const record: CogSeedSteerRecord = {
      requestId: input.requestId,
      messageId: input.messageId,
      runId: state.runId,
      status: 'accepted',
      acceptedAt: new Date().toISOString(),
    };
    state.records.set(record.messageId, record);
    state.byRequest.set(record.requestId, record.messageId);
    state.digests.set(record.messageId, input.contentDigest);
    this.cap(state);
    return this.receipt(input.taskId, record);
  }

  /** Kernel acknowledgement: the user text has been folded into a later model
   * round. Unknown ids are ignored (a late/duplicate frame is not success). */
  consumed(taskId: string, messageId: string): boolean {
    const record = this.tasks.get(taskId)?.records.get(messageId);
    if (!record || record.status === 'consumed') return false;
    record.status = 'consumed';
    record.consumedAt = new Date().toISOString();
    return true;
  }

  status(taskId: string, requestIds?: readonly string[]): CogSeedSteerStatusReport {
    const state = this.tasks.get(taskId);
    if (!state) return { taskId, active: false, steers: [] };
    const wanted = requestIds?.length ? new Set(requestIds) : null;
    const steers = [...state.records.values()]
      .filter(record => !wanted || wanted.has(record.requestId))
      .sort((left, right) => left.acceptedAt.localeCompare(right.acceptedAt))
      .map(record => ({ ...record }));
    return { taskId, active: state.active, steers };
  }

  private receipt(taskId: string, record: CogSeedSteerRecord): CogSeedSteerReceipt {
    return { taskId, ...record };
  }

  private cap(state: TaskState): void {
    if (state.records.size <= MAX_RECORDS_PER_TASK) return;
    const oldest = [...state.records.values()].sort((left, right) => left.acceptedAt.localeCompare(right.acceptedAt))[0];
    if (!oldest) return;
    state.records.delete(oldest.messageId);
    state.byRequest.delete(oldest.requestId);
    state.digests.delete(oldest.messageId);
  }
}
