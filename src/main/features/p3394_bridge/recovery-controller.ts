/**
 * P3394 自动恢复控制器（C-03 / R-06 / S-05 的最后一环）。
 *
 * 断线 → executor 把任务标记 recoverable → 本控制器按持久化游标调用
 * resumeForward 续读事件流，任务不重新 deliver、不重复执行：
 *
 *   sweep() 扫描 recoverable 与有新持久游标的 input-required，逐个 recoverTask()；
 *   每次尝试按 maxAttempts 封顶，失败的任务留在 pending 等待下一轮。
 */

import type { P3394BridgeExecutor } from './executor';

export interface P3394RecoveryControllerOptions {
  /** 每个任务最后确认送达的事件序列（持久化游标）；缺省 0（全量重放）。 */
  cursorFor?: (taskId: string) => number;
  /** 每个任务自动恢复尝试上限（默认 3）。 */
  maxAttempts?: number;
  /** 每次尝试的观察回调（日志/遥测）。 */
  onAttempt?: (taskId: string, ok: boolean, error?: string) => void;
}

export interface P3394RecoverySweepResult {
  recovered: string[];
  pending: string[];
}

export class P3394RecoveryController {
  private readonly attempts = new Map<string, number>();
  private readonly evidenceSequences = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<boolean>>();

  constructor(
    private readonly executor: P3394BridgeExecutor,
    private readonly options: P3394RecoveryControllerOptions = {},
  ) {}

  private cursorFor(taskId: string): number {
    const cursor = this.options.cursorFor?.(taskId);
    return Math.max(this.executor.forwardedSequenceFor(taskId), Math.max(0, Math.floor(Number(cursor) || 0)));
  }

  private maxAttempts(): number {
    return Math.max(1, Math.floor(Number(this.options.maxAttempts) || 3));
  }

  /** Read evidence without calling resume: unchanged waits are not attempts. */
  private async waitingSequence(taskId: string): Promise<number | undefined> {
    if (!this.executor.runtime.eventSequenceFor) return undefined;
    try {
      const sequence = await this.executor.runtime.eventSequenceFor(taskId);
      return Number.isSafeInteger(sequence) && sequence > this.cursorFor(taskId) ? sequence : undefined;
    } catch { return undefined; }
  }

  private async forward(taskId: string, sequence?: number): Promise<boolean> {
    const active = this.inFlight.get(taskId);
    if (active) return active;
    const task = this.executor.tasks.get(taskId);
    if (!task) return false;
    // A new durable cursor starts a fresh bounded retry budget. Repeated
    // sweeps of the same evidence cannot reset it, including sink failures.
    if (sequence !== undefined && this.evidenceSequences.get(taskId) !== sequence) {
      this.evidenceSequences.set(taskId, sequence); this.attempts.delete(taskId);
    }
    const tried = this.attempts.get(taskId) ?? 0;
    if (tried >= this.maxAttempts()) return false;
    this.attempts.set(taskId, tried + 1);
    const work = (async () => {
      try {
        await this.executor.resumeForward(taskId, task.session_id, this.cursorFor(taskId));
        this.options.onAttempt?.(taskId, true); return true;
      } catch (error) {
        this.options.onAttempt?.(taskId, false, error instanceof Error ? error.message : String(error)); return false;
      }
    })();
    this.inFlight.set(taskId, work);
    try { return await work; } finally { if (this.inFlight.get(taskId) === work) this.inFlight.delete(taskId); }
  }

  /** Transport failures retry within budget; input-required needs a new cursor. */
  async recoverTask(taskId: string): Promise<boolean> {
    const task = this.executor.tasks.get(taskId);
    if (!task) return false;
    if (task.state === 'recoverable') return this.forward(taskId, await this.waitingSequence(taskId));
    if (task.state !== 'input-required') return true;
    const sequence = await this.waitingSequence(taskId);
    return sequence === undefined ? true : this.forward(taskId, sequence);
  }

  /** Reuses the existing sweep. No timers or execution admission are added. */
  async sweep(): Promise<P3394RecoverySweepResult> {
    const recovered: string[] = [], pending: string[] = [];
    for (const task of this.executor.tasks.list()) {
      let sequence: number | undefined;
      if (task.state === 'input-required') {
        sequence = await this.waitingSequence(task.task_id);
        if (sequence === undefined) continue;
      } else if (task.state === 'recoverable') sequence = await this.waitingSequence(task.task_id);
      else continue;
      const ok = await this.forward(task.task_id, sequence);
      (ok ? recovered : pending).push(task.task_id);
    }
    return { recovered, pending };
  }
}
