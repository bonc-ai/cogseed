/**
 * Which user-facing line a failed gateway turn deserves.
 *
 * A deadline cutoff and a crashed run are different events. A cutoff means the
 * agent was (usually) still working when the turn ceiling hit: the useful
 * user action is "split the task / retry". A crash means the CLI itself
 * failed: that is when "check that its CLI is signed in and working" is
 * honest advice.
 *
 * Kept in its own dependency-free module on purpose: the group-chat bus and
 * the gateway-turn runner both need it, and the turn runner itself is a
 * favourite `vi.mock` target — a helper living there turns any partial mock
 * into a `TypeError` that the caller's catch-all reports as `cli_exception`
 * (2026-10-30: that is exactly how a timeout got reported as a crash).
 */

/** Timeout codes the gateway/runners emit, all ending in `_timeout`. */
const TIMEOUT_CODE = /(?:^|_)(?:agent|sscli|reply)_timeout$/;

export function gatewayFailureMessageKey(error?: string): string {
  return TIMEOUT_CODE.test(String(error || '').trim())
    ? 'cli_agent.timeout_detail'
    : 'cli_agent.run_failed_detail';
}
