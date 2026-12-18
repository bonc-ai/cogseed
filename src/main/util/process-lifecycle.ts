/**
 * Lifecycle for an already-started child process (execution-layer plan D02/WP1).
 *
 * The caller owns spawn, sandbox and permission decisions. This module only
 * observes and stops that process:
 * - `exit` is not `close`: a process that exited can still hold inherited pipes,
 *   so settlement waits for the streams to close (or for the bounded force wait).
 * - cancellation and timeout share one idempotent stop sequence: graceful
 *   termination, a grace window, then a forced termination.
 * - `cleanup = confirmed` requires the caller's `verifyStopped()` to prove the
 *   process (group) is gone. Sending a signal is not proof.
 * - Output is drained even after the per-stream preview cap, so the child is
 *   never blocked by our buffer; extra bytes are simply not retained.
 *
 * No spawn, no business data, no logging (callers own the log line).
 */

import type { ChildProcess } from 'node:child_process';

import type { CleanupState } from './execution-receipt';
import { createProcessOutputCapture, type CapturedProcessOutput } from './process-output';
export { createProcessOutputCapture } from './process-output';

export const DEFAULT_PREVIEW_BYTES = 1 * 1024 * 1024;
export const DEFAULT_GRACE_MS = 5_000;
export const DEFAULT_FORCE_WAIT_MS = 5_000;

export type ProcessSettlementReason = 'exit' | 'cancelled' | 'timeout' | 'spawn_error';

export interface ProcessLifecycleOptions {
  child: Pick<ChildProcess, 'stdout' | 'stderr' | 'pid' | 'exitCode' | 'on' | 'off' | 'once'>;
  signal?: AbortSignal | null;
  /** Per-call deadline; 0/undefined disables it. */
  timeoutMs?: number;
  /** Terminate the child's whole tree. Must not throw; failures are observations. */
  terminate: (signal: NodeJS.Signals) => void | Promise<unknown>;
  /** Resolve true only when the process (group) is provably gone. */
  verifyStopped: () => Promise<boolean>;
  /** Windows uses a separate read-only CIM proof for NORMAL completion. An
   * accepted stop still requires verifyStopped and can never use this proof. */
  normalExitProof?: 'tree' | 'windows_cim';
  verifyNormalExit?: () => Promise<boolean>;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
  /** Bytes retained per stream before truncation (default 1 MiB). */
  maxPreviewBytes?: number;
  /** Optional full-stream capture under the caller's allowed local Result Store. */
  output?: { directory: string; allowedRoot: string; toolName: string };
  /** Grace period after the graceful signal before the forced signal. */
  graceMs?: number;
  /** How long to wait for close after the forced signal. */
  forceWaitMs?: number;
  /** Maximum wait for the read-only Windows normal-exit proof (defaults to forceWaitMs). */
  normalProofTimeoutMs?: number;
}

export interface ProcessSettlement {
  exitCode: number | null;
  reason: ProcessSettlementReason;
  cleanup: CleanupState;
  /** Stable, data-free explanation for the cleanup state. */
  cleanupReason?: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  stdout?: CapturedProcessOutput;
  stderr?: CapturedProcessOutput;
}

/**
 * Observe one started child. Settlement happens exactly once.
 * A pre-aborted signal runs the same stop sequence immediately (the caller is
 * still expected to have refused to spawn in that case).
 */
export function observeProcess(options: ProcessLifecycleOptions): Promise<ProcessSettlement> {
  const child = options.child;
  const signal = options.signal ?? null;
  const maxPreviewBytes = options.maxPreviewBytes ?? DEFAULT_PREVIEW_BYTES;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const forceWaitMs = options.forceWaitMs ?? DEFAULT_FORCE_WAIT_MS;
  const stdout = options.output ? createProcessOutputCapture({ ...options.output, stream: 'stdout' }) : undefined;
  const stderr = options.output ? createProcessOutputCapture({ ...options.output, stream: 'stderr' }) : undefined;

  return new Promise<ProcessSettlement>((resolve) => {
    let settled = false;
    let exitCode: number | null = child.exitCode ?? null;
    let closeSeen = false;
    let stopReason: ProcessSettlementReason | null = null;
    let probing = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    const timers = new Set<NodeJS.Timeout>();
    let deadlineTimer: NodeJS.Timeout | undefined;
    let normalProofTimer: NodeJS.Timeout | undefined;
    let normalVerificationStarted = false;

    const later = (fn: () => void, ms: number) => {
      const timer = setTimeout(() => { timers.delete(timer); if (!settled) fn(); }, ms);
      timer.unref?.();
      timers.add(timer);
      return timer;
    };
    const finish = (reason: ProcessSettlementReason, cleanup: CleanupState, cleanupReason?: string) => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      signal?.removeEventListener('abort', onAbort);
      child.stdout?.off('data', onStdout);
      child.stderr?.off('data', onStderr);
      child.off('exit', onExit);
      child.off('close', onClose);
      child.off('error', onError);
      // Keep pipe consumption enabled even if cleanup could not be proved.
      child.stdout?.resume();
      child.stderr?.resume();
      resolve({ exitCode, reason, cleanup, ...(cleanupReason ? { cleanupReason } : {}),
        stdoutTruncated, stderrTruncated,
        ...(stdout ? { stdout: stdout.finish(closeSeen) } : {}),
        ...(stderr ? { stderr: stderr.finish(closeSeen) } : {}) });
    };
    const send = (sig: NodeJS.Signals) => {
      try {
        // Tree termination (notably taskkill) may finish after the parent's
        // close. Observe its completion without giving it ownership of a turn.
        Promise.resolve(options.terminate(sig)).then(checkStopped, checkStopped);
      } catch { checkStopped(); }
    };
    const beginStop = (reason: ProcessSettlementReason) => {
      if (settled || stopReason !== null) return;
      stopReason = reason;
      if (normalProofTimer) { clearTimeout(normalProofTimer); timers.delete(normalProofTimer); }
      if (deadlineTimer) { clearTimeout(deadlineTimer); timers.delete(deadlineTimer); }
      if (normalVerificationStarted) {
        // Parent close preceded this stop; its numeric PID may already belong
        // to someone else. Retain quarantine rather than signal that PID.
        finish(reason, 'failed', 'normal_exit_tree_unverified');
        return;
      }
      // Install both bounds before signalling: terminate can synchronously
      // emit close/error. The first accepted stop reason remains authoritative.
      later(() => {
        later(() => finish(stopReason!, closeSeen ? 'failed' : 'pending',
          closeSeen ? 'process_still_alive_or_unverified' : 'close_not_observed'), forceWaitMs);
        send('SIGKILL');
      }, graceMs);
      send('SIGTERM');
    };
    function checkStopped(): void {
      if (settled || !closeSeen || probing) return;
      probing = true;
      // Never await an arbitrary verifier in the settlement path. A hung
      // verifier is covered by the same grace + force-wait bounds as cleanup.
      Promise.resolve().then(options.verifyStopped).then((stopped) => {
        probing = false;
        if (settled) return;
        if (stopped) {
          finish(stopReason ?? 'exit', stopReason === null ? 'not_needed' : 'confirmed');
        } else {
          beginStop(stopReason ?? 'exit');
          later(checkStopped, Math.min(50, Math.max(1, forceWaitMs / 4)));
        }
      }, () => {
        probing = false;
        if (!settled) {
          beginStop(stopReason ?? 'exit');
          later(checkStopped, Math.min(50, Math.max(1, forceWaitMs / 4)));
        }
      });
    }
    function onStdout(chunk: Buffer): void {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdout?.write(data);
      const room = Math.max(0, maxPreviewBytes - stdoutBytes);
      if (data.length > room) stdoutTruncated = true;
      if (room) options.onStdout?.(data.subarray(0, room));
      stdoutBytes += Math.min(data.length, room);
    }
    function onStderr(chunk: Buffer): void {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderr?.write(data);
      const room = Math.max(0, maxPreviewBytes - stderrBytes);
      if (data.length > room) stderrTruncated = true;
      if (room) options.onStderr?.(data.subarray(0, room));
      stderrBytes += Math.min(data.length, room);
    }
    function onExit(code: number | null): void { exitCode = code; }
    function onClose(code: number | null): void {
      closeSeen = true;
      exitCode = code;
      // An already accepted stop always takes precedence over normal completion.
      if (signal?.aborted) beginStop('cancelled');
      if (stopReason === null && options.normalExitProof === 'windows_cim') {
        normalVerificationStarted = true;
        // Never signal an exited / possibly reused root PID to compensate for a
        // failed normal proof. Quarantine and report the unavailable evidence.
        normalProofTimer = later(() => finish('exit', 'failed', 'normal_exit_tree_unverified'), options.normalProofTimeoutMs ?? forceWaitMs);
        const verifyNormalCompletion = (): void => {
          Promise.resolve().then(() => options.verifyNormalExit?.() ?? false).then((proved) => {
            if (settled || stopReason !== null) return;
            if (proved) {
              finish('exit', 'not_needed', 'normal_exit_cim_snapshot');
              return;
            }
            // A just-exited root or a short-lived console helper can still
            // appear in an early CIM snapshot on Windows. Re-read until the
            // normal-proof deadline; this read-only proof never signals the
            // exited (possibly reused) PID. The deadline timer settles failure.
            later(verifyNormalCompletion, Math.min(50, Math.max(1, forceWaitMs / 4)));
          }, () => {
            if (!settled && stopReason === null) finish('exit', 'failed', 'normal_exit_tree_unverified');
          });
        };
        verifyNormalCompletion();
        return;
      }
      // close only proves pipe closure, not that detached descendants stopped.
      if (stopReason === null) later(() => beginStop('exit'), graceMs);
      checkStopped();
    }
    function onError(): void {
      if (!child.pid) finish(stopReason ?? 'spawn_error', 'not_needed');
      else beginStop(stopReason ?? 'spawn_error');
    }
    function onAbort(): void { beginStop('cancelled'); }

    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.once('exit', onExit);
    child.once('close', onClose);
    child.once('error', onError);
    if (options.timeoutMs && options.timeoutMs > 0) {
      deadlineTimer = later(() => beginStop('timeout'), options.timeoutMs);
    }
    if (signal?.aborted) beginStop('cancelled');
    else signal?.addEventListener('abort', onAbort, { once: true });
    // An exitCode is deliberately not a close receipt. Even an already-exited
    // child must close inherited pipes and meet the configured normal-exit proof.
  });
}
