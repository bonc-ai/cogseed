import { trustHostToolResult } from '../../../../util/tool-result-cap';
import { isToolExecutionUnconfirmed, unconfirmedToolCancellationResult } from '../../../tool-execution-contract';
import type {
  RuntimeHostToolCall,
  RuntimeHostToolCancel,
  RuntimeHostToolName,
  RuntimeHostToolResult,
} from '../../protocol';
import type { RuntimeToolResult } from './file-tools';

export interface RuntimeHostToolClient {
  call(input: {
    requestId: string;
    runtimeSessionId: string;
    name: RuntimeHostToolName;
    input: Record<string, unknown>;
    signal?: AbortSignal | null;
  }): Promise<RuntimeToolResult>;
  resolve(result: RuntimeHostToolResult): boolean;
  rejectAll(error: Error): void;
  /** Request cancellation of one pending call; the host may refuse to abort. */
  cancel(callId: string, reason?: RuntimeHostToolCancel['reason'], identity?: Pick<RuntimeHostToolCancel, 'request_id' | 'runtime_session_id'>): boolean;
}

export function createRuntimeHostToolClient(
  write: (message: RuntimeHostToolCall | RuntimeHostToolCancel) => void,
  options: { canCancel?: () => boolean } = {},
): RuntimeHostToolClient {
  let sequence = 0;
  const pending = new Map<string, {
    resolve: (value: RuntimeToolResult) => void;
    reject: (error: Error) => void;
    requestId: string;
    runtimeSessionId: string;
    name: RuntimeHostToolName;
    signal?: AbortSignal | null;
    onAbort?: () => void;
  }>();

  function settle(callId: string) {
    const item = pending.get(callId);
    if (!item) return undefined;
    pending.delete(callId);
    if (item.signal && item.onAbort) item.signal.removeEventListener('abort', item.onAbort);
    return item;
  }

  function cancelWaiter(callId: string, message: string) {
    const item = settle(callId);
    if (!item) return;
    // The request was delegated, but this wire has no host dispatch ACK.
    // Release it as conservative unknown instead of awaiting a late reply or
    // manufacturing a definite failure for a possibly executed connector call.
    if (item.name === 'desktop_connector_call_tool') item.resolve(unconfirmedToolCancellationResult());
    else item.reject(new Error(message));
  }

  return {
    call(input) {
      if (input.signal?.aborted) return Promise.reject(new Error('Runtime host tool call aborted'));
      const callId = `host-call-${Date.now().toString(36)}-${(++sequence).toString(36)}`;
      return new Promise<RuntimeToolResult>((resolve, reject) => {
        const onAbort = () => {
          // Tell the host which single call is being given up; ending the local
          // wait is not proof that the host action stopped.
          try {
            if (options.canCancel?.() !== false) write({
              type: 'host_tool_cancel',
              request_id: input.requestId,
              runtime_session_id: input.runtimeSessionId,
              call_id: callId,
              reason: 'user_cancel',
            } satisfies RuntimeHostToolCancel);
          } catch { /* transport already closed */ }
          cancelWaiter(callId, 'Runtime host tool call aborted');
        };
        pending.set(callId, {
          resolve, reject, signal: input.signal, onAbort,
          requestId: input.requestId, runtimeSessionId: input.runtimeSessionId, name: input.name,
        });
        input.signal?.addEventListener('abort', onAbort, { once: true });
        write({
          type: 'host_tool_call',
          request_id: input.requestId,
          runtime_session_id: input.runtimeSessionId,
          call_id: callId,
          name: input.name,
          input: input.input,
        });
      });
    },
    resolve(result) {
      const expected = pending.get(result.call_id);
      if (!expected || result.request_id !== expected.requestId || result.runtime_session_id !== expected.runtimeSessionId) return false;
      const item = settle(result.call_id)!;
      item.resolve(trustHostToolResult({ ...(isToolExecutionUnconfirmed(result.execution) ? { execution: result.execution } : {}), content: result.content, ...(result.persistedOutput ? { persistedOutput: result.persistedOutput } : {}), isError: result.is_error === true, ...(result.correction ? { correction: result.correction } : {}) }));
      return true;
    },
    rejectAll(error) {
      for (const callId of Array.from(pending.keys())) settle(callId)?.reject(error);
    },
    cancel(callId, reason = 'user_cancel', identity) {
      const item = pending.get(callId);
      if (!item || (identity && (identity.request_id !== item.requestId || identity.runtime_session_id !== item.runtimeSessionId))) return false;
      try {
        if (options.canCancel?.() !== false) write({
          type: 'host_tool_cancel',
          request_id: item.requestId,
          runtime_session_id: item.runtimeSessionId,
          call_id: callId,
          reason,
        } satisfies RuntimeHostToolCancel);
      } catch { /* transport closed; settle below still releases the waiter */ }
      cancelWaiter(callId, 'Runtime host tool call cancelled');
      return true;
    },
  };
}
