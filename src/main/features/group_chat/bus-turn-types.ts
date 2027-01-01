import type { Actor } from "./state";
import type { ChatFormPayload } from "./router";
import type { TurnAbortSource } from "./bus-runtime-types";
import type { TaskTerminalStatus } from "./execution-event-projection";
import type { GroupMessage } from "./visibility";
import type * as planExecutor from "./plan_executor";

export type ActorTurnResult =
  | {
      kind: "early";
      failureCode?: string;
      text?: string;
      produced?: string[];
      infrastructureFailure?: boolean;
    }
  | {
      kind: "completed";
      text: string;
      produced: string[];
      outcome: planExecutor.TurnOutcome;
      persistedMsg: GroupMessage | null;
      errText?: string;
      aborted?: boolean;
      /** LOCAL progress only: actual Gateway accepted response on an A2-owned execution. */
      backgroundAccepted?: true;
      originalAcceptancePending?:true;
      formWaitRecorded?: boolean;
      gatewayDeliveryPhase?: 'pre_send' | 'uncertain';
      infrastructureFailure?: boolean;
      terminalStatus: TaskTerminalStatus;
    };

export type NestedDispatchOutcome =
  | {
      ok: true;
      actor: Actor;
      workflowStepId?: string;
      text: string;
      produced: string[];
      form?: ChatFormPayload;
      /** Trusted LOCAL progress marker, never inferred from returned text. */
      backgroundAccepted?: true;
      originalAcceptancePending?:true;
      payload: string;
    }
  | {
      ok: false;
      actor: Actor;
      workflowStepId?: string;
      text: string;
      produced: string[];
      failureCode: string;
      retryable: boolean;
      abortSource?: TurnAbortSource["kind"];
      executionTurnId?: string;
      executionRetryOperationId?: string;
      infrastructureFailure?: boolean;
      payload: string;
    };
