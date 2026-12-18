import { finalizePromptBlock, renderRuntimePromptRecord } from './prompt-transcript';
import { nowIso } from '../../../storage';
import { DEFAULT_RUNTIME_KERNEL_CONFIG } from './config';
import {
  createNativeRuntimeSession, appendNativeSessionRecord, readNativeRuntimeSession,
} from './session-store';
import { promptScopeHash } from './prompt-checkpoint';
import { runRuntimeExecutionLoop, type RuntimeExecutionLoopDeps } from './execution-loop';
import type { RuntimeKernelEvent, RuntimeKernelRequest, RuntimeKernelRunOptions } from './types';

export interface RuntimeSessionRunnerDeps extends RuntimeExecutionLoopDeps {}

export interface RuntimeSessionRunner {
  run(request: RuntimeKernelRequest, options?: RuntimeKernelRunOptions): AsyncIterable<RuntimeKernelEvent>;
}

export function createRuntimeSessionRunner(deps: RuntimeSessionRunnerDeps): RuntimeSessionRunner {
  return {
    async *run(request: RuntimeKernelRequest, options: RuntimeKernelRunOptions = {}): AsyncGenerator<RuntimeKernelEvent, void, unknown> {
      if (options.signal?.aborted) {
        yield { type: 'cancelled', requestId: request.requestId, runtimeSessionId: request.runtimeSessionId, metadata: { code: 'aborted' } };
        return;
      }
      await createNativeRuntimeSession(request.userId, request.runtimeSessionId, nowIso());
      // Full raw replay is the safe baseline. Rendered blocks cannot supply a
      // raw offset: system/current/duplicate/hidden records all count as turns.
      const history = await readNativeRuntimeSession(request.userId, request.runtimeSessionId);
      const retained = history.records.filter((row): row is import('./session-store').NativeRuntimeTurnRecord => row.type === 'turn');
      const scopeHash = promptScopeHash(request);
      try {
        yield* runRuntimeExecutionLoop(request, {
          ...deps,
          maxToolRounds: deps.maxToolRounds ?? DEFAULT_RUNTIME_KERNEL_CONFIG.maxToolRounds,
        }, {
          signal: options.signal ?? null,
          ...(options.drainSteer ? { drainSteer: options.drainSteer } : {}),
          priorRecords: retained,
          onRecord: async (role, content, tool, draft, metadata) => {
            let record: import('./session-store').NativeRuntimeTurnRecord = {
              type: 'turn',
              request_id: request.requestId,
              role,
              content,
              ...(tool ? { tool } : {}),
              ...(metadata?.projectionControl ? { projection_control: metadata.projectionControl } : {}),
              ...(metadata?.control ? { control: metadata.control } : {}),
              created_at: nowIso(),
              prompt_scope_hash: scopeHash,
            };
            const message = draft?.promptMessage ?? renderRuntimePromptRecord(record);
            if (message) record = finalizePromptBlock(record, message, draft?.sourceRecordIds);
            await appendNativeSessionRecord(request.userId, request.runtimeSessionId, record);
            return record;
          },
        });
      } catch (error) {
        if (!(error instanceof Error) || !['E_RUNTIME_HISTORY_AUTHORIZATION_REQUIRED', 'E_RUNTIME_CURRENT_RECEIPT_AUTHORIZATION_REQUIRED', 'E_RUNTIME_PROMPT_BUDGET'].includes(error.message)) throw error;
        if (error.message === 'E_RUNTIME_PROMPT_BUDGET') {
          yield { type: 'error', requestId: request.requestId, runtimeSessionId: request.runtimeSessionId,
            error: 'Required prompt context and host receipts cannot fit the prompt budget. Task completion remains unverified.',
            metadata: { code: 'E_RUNTIME_PROMPT_BUDGET', incomplete: true } };
          return;
        }
        const currentReceipt = error.message === 'E_RUNTIME_CURRENT_RECEIPT_AUTHORIZATION_REQUIRED';
        yield options.signal?.aborted
          ? { type: 'cancelled', requestId: request.requestId, runtimeSessionId: request.runtimeSessionId, metadata: { code: 'aborted' } }
          : { type: 'error', requestId: request.requestId, runtimeSessionId: request.runtimeSessionId,
            error: currentReceipt
              ? 'A required current tool receipt could not be authorized. Execution stopped without another model request; do not repeat the action.'
              : 'Current history source authority could not be verified. No model request was sent.',
            metadata: { code: currentReceipt ? 'runtime_current_receipt_authorization_required' : 'runtime_history_authorization_required' } };
      }
    },
  };
}
