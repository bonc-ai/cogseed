/** Host-owned execution evidence. Tool/provider text must never create this marker.
 * Structural contract allows standalone hosts to bridge their own dispatch errors
 * without Core importing application features or connector implementations.
 */
export type ToolExecutionUnconfirmed = {
  outcome: "unknown";
  reasonCode: "connector_dispatch_unconfirmed" | "runtime_tool_timeout" | "runtime_tool_cancelled";
};

export function isToolExecutionUnconfirmed(value: unknown): value is ToolExecutionUnconfirmed {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return row.outcome === "unknown" && (row.reasonCode === "connector_dispatch_unconfirmed"
    || row.reasonCode === "runtime_tool_timeout" || row.reasonCode === "runtime_tool_cancelled");
}

export const TOOL_EXECUTION_UNCONFIRMED_CODE = "E_TOOL_EXECUTION_UNCONFIRMED";
export const TOOL_EXECUTION_UNCONFIRMED_MESSAGE =
  "The action outcome is unknown. Check external state before repeating it; do not replay automatically.";

/** Exact machine-owned result used when a producer reports uncertainty. Exported
 * for host policy receipts; no ordinary failure/cap policy may touch this body. */
export function normalizeToolExecutionUnconfirmed(execution: ToolExecutionUnconfirmed) {
  return { content: `[${TOOL_EXECUTION_UNCONFIRMED_CODE}] ${TOOL_EXECUTION_UNCONFIRMED_MESSAGE}`,
    isError: true, execution: { ...execution } };
}
