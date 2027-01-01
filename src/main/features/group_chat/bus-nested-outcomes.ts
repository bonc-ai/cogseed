import { escapeXmlAttr } from "./turn-input";
import type { Actor } from "./state";
import type { ChatFormPayload } from "./router";
import type { TurnAbortSource } from "./bus-runtime-types";
import type { ActorTurnResult, NestedDispatchOutcome } from "./bus-turn-types";

let _nestedDispatchOutcomeObserverForTest:
  | ((outcome: NestedDispatchOutcome) => void)
  | null = null;

export function escapeXmlText(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function _setNestedDispatchOutcomeObserverForTest(
  observer: ((outcome: NestedDispatchOutcome) => void) | null,
): void {
  _nestedDispatchOutcomeObserverForTest = observer;
}

export function completeNestedDispatchOutcome(
  outcome: NestedDispatchOutcome,
): NestedDispatchOutcome {
  _nestedDispatchOutcomeObserverForTest?.(outcome);
  return outcome;
}

export function buildWorkerResultPayload(
  workerName: string,
  text: string,
  produced?: string[],
  form?: ChatFormPayload,
  workflowStepId?: string,
): string {
  const attrs = [
    `from="${escapeXmlAttr(workerName)}"`,
    workflowStepId
      ? `workflow_step_id="${escapeXmlAttr(workflowStepId)}"`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  const files =
    produced && produced.length
      ? `\n<files>\n${produced.map((file) => escapeXmlText(file)).join("\n")}\n</files>`
      : "";
  const blocked = form
    ? `\n<blocked-on-form form_id="${escapeXmlAttr(form.form_id)}" agent_id="${escapeXmlAttr(form.agent_id)}" />`
    : "";
  const resultText =
    text && text.trim() ? escapeXmlText(text) : "(no textual reply)";
  return [
    `<worker-result ${attrs}>`,
    resultText,
    `${blocked}${files}</worker-result>`,
  ].join("\n");
}

export function buildWorkerErrorPayload(
  workerName: string,
  errorText: string,
  opts?: {
    workflowStepId?: string;
    aborted?: boolean;
    failureCode?: string;
    retryable?: boolean;
    produced?: string[];
  },
): string {
  const message =
    String(errorText || "").trim() || "Worker failed without an error message.";
  const attrs = [
    `from="${escapeXmlAttr(workerName)}"`,
    opts?.workflowStepId
      ? `workflow_step_id="${escapeXmlAttr(opts.workflowStepId)}"`
      : "",
    typeof opts?.aborted === "boolean"
      ? `aborted="${opts.aborted ? "true" : "false"}"`
      : "",
    opts?.failureCode
      ? `failure_code="${escapeXmlAttr(opts.failureCode)}"`
      : "",
    typeof opts?.retryable === "boolean"
      ? `retryable="${opts.retryable ? "true" : "false"}"`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  const files =
    opts?.produced && opts.produced.length
      ? `\n<files>\n${opts.produced.map((file) => escapeXmlText(file)).join("\n")}\n</files>`
      : "";
  return [
    `<worker-error ${attrs}>`,
    `${escapeXmlText(message)}${files}`,
    `</worker-error>`,
  ].join("\n");
}

export function abortSourceFromSignal(signal: AbortSignal): TurnAbortSource | null {
  const reason = signal.reason;
  if (!reason || typeof reason !== "object") return null;
  const kind = (reason as { kind?: unknown }).kind;
  if (kind === "group_abort") return { kind };
  if (kind === "parent_abort") return { kind };
  if (kind === "coordinator") {
    const coordinatorReason = (reason as { reason?: unknown }).reason;
    if (coordinatorReason === "tool_idle" || coordinatorReason === "agent_idle")
      return { kind, reason: coordinatorReason };
  }
  return null;
}

export function nestedAbortMessage(
  source: TurnAbortSource,
  partialText: string,
): string {
  const partial = String(partialText || "").trim();
  const lead =
    source.kind === "group_abort"
      ? "Task was stopped by the user."
      : source.kind === "parent_abort"
        ? "The parent turn stopped before the delegated task completed."
        : `The coordinator stopped the delegated task after ${source.reason.replace("_", " ")}.`;
  return partial ? `${lead}\n\nPartial result:\n${partial}` : lead;
}

export function buildNestedAbortOutcome(input: {
  actor: Actor;
  workflowStepId?: string;
  source: TurnAbortSource;
  text?: string;
  produced?: string[];
}): NestedDispatchOutcome {
  const text = input.text || "";
  const produced = input.produced || [];
  const failureCode =
    input.source.kind === "coordinator"
      ? `coordinator_${input.source.reason}`
      : input.source.kind;
  const retryable = input.source.kind === "coordinator";
  const payload = buildWorkerErrorPayload(
    input.actor.name || input.actor.id,
    nestedAbortMessage(input.source, text),
    {
      ...(input.workflowStepId
        ? { workflowStepId: input.workflowStepId }
        : {}),
      aborted: input.source.kind !== "coordinator",
      failureCode,
      retryable,
    },
  );
  return {
    ok: false,
    actor: input.actor,
    ...(input.workflowStepId
      ? { workflowStepId: input.workflowStepId }
      : {}),
    text,
    produced,
    failureCode,
    retryable,
    abortSource: input.source.kind,
    payload,
  };
}

export function uncertainNestedDispatchOutcome(actor: Actor, workflowStepId?: string,
  executionAttempt?: { turnId: string; retryOperationId?: string }): NestedDispatchOutcome {
  const failureCode = 'p3394_execution_uncertain';
  return completeNestedDispatchOutcome({ ok: false, actor,
    ...(workflowStepId ? { workflowStepId } : {}), text: '', produced: [],
    failureCode, retryable: false, infrastructureFailure: true,
    ...(executionAttempt ? { executionTurnId: executionAttempt.turnId,
      ...(executionAttempt.retryOperationId ? { executionRetryOperationId: executionAttempt.retryOperationId } : {}) } : {}),
    payload: buildWorkerErrorPayload(actor.name || actor.id,
      'The original external execution is unconfirmed; reconcile it before an explicit user retry.',
      { ...(workflowStepId ? { workflowStepId } : {}), aborted: false, failureCode, retryable: false }),
  });
}

export function rejectNestedResult(r: Extract<ActorTurnResult, { kind: "early" }>, nestedAbortSource: () => TurnAbortSource, actor: Actor, workflowStepId: string): NestedDispatchOutcome {
  const abortSource = nestedAbortSource();
  if (abortSource) {
    return completeNestedDispatchOutcome(
      buildNestedAbortOutcome({
        actor,
        ...(workflowStepId ? { workflowStepId } : {}),
        source: abortSource,
        text: r.text,
        produced: r.produced,
      }),
    );
  }
  const failureCode = r.failureCode || "nested_dispatch_incomplete";
  const message =
    failureCode === "agent_unavailable"
      ? "The requested Agent is unavailable."
      : "Worker turn ended before producing a result.";
  const payload = buildWorkerErrorPayload(
    actor.name || actor.id,
    message,
    {
      ...(workflowStepId ? { workflowStepId } : {}),
      aborted: false,
      failureCode,
      retryable: false,
    },
  );
  return completeNestedDispatchOutcome({
    ok: false,
    actor,
    ...(workflowStepId ? { workflowStepId } : {}),
    text: r.text || "",
    produced: r.produced || [],
    failureCode,
    retryable: false,
    ...(r.infrastructureFailure ? { infrastructureFailure: true } : {}),
    payload,
  });
}
