import { t } from '../../i18n';
import type { GroupMessage } from './visibility';

export function unconfirmedRetry() {
  return { ok: false as const, error: t('cli_agent.awaiting_parent_reconciliation') };
}

// An old parent bubble can report an ordinary model failure while a child
// is still unconfirmed. Look up the original run before replaying any claim.
export async function failedTurnUncertain(userId: string, cid: string, rows: GroupMessage[], index: number) {
  const failed = rows[index];
  if (!failed) return false;
  if (failed.failure_code === 'p3394_execution_uncertain') return true;
  let runId = failed.run_id;
  if (!runId) {
    for (let i = index - 1; i >= 0; i--) {
      if (rows[i].from === 'user' && !rows[i].deleted_at && !rows[i].dispatch) { runId = rows[i].run_id; break; }
    }
  }
  if (!runId) return false;
  const { readRun, hasRunExecutionUncertainty } = await import('./run_store');
  return hasRunExecutionUncertainty(await readRun(userId, cid, runId));
}

export function processHasCompletedOrStartedTool(msg: GroupMessage): boolean {
  return (msg.process || []).some((item) => {
    const event = item && typeof item === 'object' && 'event' in item ? item.event : undefined;
    if (!event || event.stream !== 'tool') return false;
    const data = event.data && typeof event.data === 'object'
      ? event.data as Record<string, unknown>
      : {};
    return /^(?:start|running|request|call|begin|end|result)$/.test(String(data.phase || data.status || '').toLowerCase());
  });
}

const RECOVERY_FAILURE_CODE_RE = /^[A-Za-z0-9._-]{1,96}$/;

function normalizeRecoveryFailureCode(failureCode: string | undefined): string | undefined {
  return typeof failureCode === 'string' && RECOVERY_FAILURE_CODE_RE.test(failureCode)
    ? failureCode
    : undefined;
}

export function buildRetryResumeModelText(input: {
  originalRequest: string;
  uncertainToolState: boolean;
  failureCode?: string;
}): string {
  const recoveryFailureCode = normalizeRecoveryFailureCode(input.failureCode);
  const rules = [
    '<task-retry mode="resume">',
    'Continue the unfinished task from the durable state in this same session.',
    'Read the authoritative execution plan, completed-work ledger, prior tool results, and history resources before acting.',
    'Do not repeat work already verified as successful.',
    input.uncertainToolState
      ? 'A tool started without a confirmed result. Verify its current state before deciding whether to run it again; never blindly repeat an external, paid, destructive, or otherwise non-idempotent operation.'
      : 'If an external, paid, destructive, or otherwise non-idempotent operation has an uncertain outcome, verify its current state before deciding whether to run it again.',
    'Respect every existing confirmation and permission gate. Complete the remaining work or report the smallest blocker that still requires the user.',
    ...(recoveryFailureCode ? [`Recovery reason: ${recoveryFailureCode}.`] : []),
    '</task-retry>',
    '',
    'Authoritative original request (quoted for objective continuity):',
    JSON.stringify(String(input.originalRequest || '')),
  ];
  return rules.join('\n');
}
