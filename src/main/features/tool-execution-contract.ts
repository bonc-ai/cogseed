/** Host/kernel-owned execution evidence, separate from model-visible content.
 * Unknown means the action was handed to execution but no authoritative result
 * returned. A cancelled in-flight delegation has no dispatch acknowledgement:
 * it is conservatively unknown, not proof that the provider executed it. It is neither permission to replay nor a confirmed error receipt.
 * This pure contract must not import provider, storage, model or Electron code.
 */
export interface ToolExecutionUnconfirmed {
  outcome: 'unknown';
  reasonCode: 'connector_dispatch_unconfirmed' | 'runtime_tool_timeout' | 'runtime_tool_cancelled';
}
export interface ToolExecutionResult {
  content: string;
  isError?: boolean;
  execution?: ToolExecutionUnconfirmed;
}

export function isToolExecutionUnconfirmed(value: unknown): value is ToolExecutionUnconfirmed {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return row.outcome === 'unknown'
    && (row.reasonCode === 'connector_dispatch_unconfirmed' || row.reasonCode === 'runtime_tool_timeout' || row.reasonCode === 'runtime_tool_cancelled');
}

/** Only wrap the actual dispatch, after authorization, connection and abort checks.
 * Resolved business errors are authoritative results and pass through unchanged.
 * Keep the original message/cause for existing provider status repair logic.
 * The synchronous host acknowledgement runs immediately before the actual call.
 * It may refuse a late dispatch; that refusal is still known not-executed.
 */
export class ToolExecutionUnconfirmedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Connector result unavailable', { cause });
    this.name = 'ToolExecutionUnconfirmedError';
  }
}
export async function dispatchWithUnconfirmedOutcome<T>(dispatch: () => Promise<T>, onDispatched?: () => void): Promise<T> {
  onDispatched?.();
  try { return await dispatch(); }
  catch (error) { throw new ToolExecutionUnconfirmedError(error); }
}
export function unconfirmedConnectorResult(error: unknown): ToolExecutionResult | undefined {
  if (!(error instanceof ToolExecutionUnconfirmedError)) return undefined;
  return { content: '[E_TOOL_EXECUTION_UNCONFIRMED] The connector action outcome is unknown. Check external state before repeating it; do not replay automatically.',
    isError: true, execution: { outcome: 'unknown', reasonCode: 'connector_dispatch_unconfirmed' } };
}

/** The caller must have handed off the attempt first. This does not assert a
 * provider dispatch: cancellation cannot prove the delegated action stopped.
 * A pre-dispatch abort must instead retain its definite not-executed result.
 */
export function unconfirmedToolCancellationResult(): ToolExecutionResult {
  return {
    content: '[E_RUNTIME_TOOL_CANCELLED] The in-flight action was cancelled before its outcome was confirmed. Do not replay automatically.',
    isError: true,
    execution: { outcome: 'unknown', reasonCode: 'runtime_tool_cancelled' },
  };
}
