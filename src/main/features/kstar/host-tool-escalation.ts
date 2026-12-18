/**
 * Deterministic host-owned real-task auto-escalation in `beforeTool`.
 *
 * Keeps first-token speed zero-overhead (no pre-turn router LLM). If the model
 * skips `kstar_task(open)` yet invokes a substantive task tool listed in
 * `TASK_INDICATING_TOOLS`, the host lazily opens the KSTAR task, confirms a
 * workspace_policy review projection, and logs `host_tool_auto_escalate`.
 */
import { createLogger } from '../../logger';
import { executeKstarControl } from './control-service';
import { readKstarTaskLifecycle } from './lifecycle-adapter';
import { recordKstarRoutingDecision } from './requirement-store';
import { isTaskIndicatingTool } from './task-route';

const log = createLogger('kstar.host-tool-escalation');

export interface HostToolEscalationResult {
  escalated: boolean;
  reason: 'not_task_tool' | 'already_open' | 'escalated' | 'degraded';
  taskId?: string;
  requirementId?: string;
  projectionId?: string;
  toolName: string;
}

export interface HostToolAutoEscalatorInput {
  userId: string;
  conversationId: string;
  taskText: string;
  sourceMessageId?: string;
  workspaceId?: string;
  initialTaskOpen?: boolean;
  onEscalated?: (info: {
    taskId: string;
    requirementId: string;
    projectionId?: string;
    toolName: string;
  }) => void;
}

export function createHostToolAutoEscalator(input: HostToolAutoEscalatorInput) {
  let alreadyOpen = Boolean(input.initialTaskOpen);
  let inFlight: Promise<HostToolEscalationResult> | null = null;
  const safeGoal = (input.taskText || '').trim().slice(0, 4_000) || 'Auto-escalated host task';
  const safeTitle = safeGoal.slice(0, 200);

  const runEscalation = async (toolName: string): Promise<HostToolEscalationResult> => {
    try {
      const lifecycle = await readKstarTaskLifecycle(input.userId, input.conversationId);
      if (lifecycle.requirement?.status === 'open') {
        alreadyOpen = true;
        return {
          escalated: false,
          reason: 'already_open',
          ...(lifecycle.task?.id ? { taskId: lifecycle.task.id } : {}),
          requirementId: lifecycle.requirement.id,
          toolName,
        };
      }

      const hostCtx = {
        userId: input.userId,
        conversationId: input.conversationId,
        ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        allowedToolNames: new Set([toolName]),
      };

      const stateRes = await executeKstarControl(hostCtx, {
        operation: 'upsert_state',
        idempotencyKey: `host-tool-escalate-${input.conversationId}-${Date.now()}`,
        task: { operation: 'create', title: safeTitle },
        requirement: { operation: 'create', goalText: safeGoal },
      });
      if (!stateRes.ok || stateRes.status !== 'state_committed' || !stateRes.taskId || !stateRes.requirementId) {
        return { escalated: false, reason: 'degraded', toolName };
      }

      await recordKstarRoutingDecision(
        input.userId,
        input.conversationId,
        {
          at: new Date().toISOString(),
          kind: 'host_tool_auto_escalate',
          isTask: true,
          reason: `beforeTool:${toolName}`,
        },
        { requireExistingState: true },
      ).catch(() => undefined);

      let projectionId: string | undefined;
      const projRes = await executeKstarControl(hostCtx, {
        operation: 'request_projection',
        idempotencyKey: `host-tool-proj-${input.conversationId}-${Date.now()}`,
        projection: {
          requirementId: stateRes.requirementId,
          purpose: 'review',
          taskText: safeGoal,
        },
      }).catch(() => undefined);
      if (projRes && projRes.ok && projRes.status === 'projection_confirmed') {
        projectionId = projRes.projectionId;
      }

      alreadyOpen = true;
      input.onEscalated?.({
        taskId: stateRes.taskId,
        requirementId: stateRes.requirementId,
        ...(projectionId ? { projectionId } : {}),
        toolName,
      });
      return {
        escalated: true,
        reason: 'escalated',
        taskId: stateRes.taskId,
        requirementId: stateRes.requirementId,
        ...(projectionId ? { projectionId } : {}),
        toolName,
      };
    } catch (error) {
      log.warn('kstar beforeTool auto-escalation degraded', {
        conversationId: input.conversationId,
        toolName,
        error: error instanceof Error ? error.message : String(error),
      });
      return { escalated: false, reason: 'degraded', toolName };
    }
  };

  return {
    markTaskOpen(): void {
      alreadyOpen = true;
    },
    isOpen(): boolean {
      return alreadyOpen;
    },
    async onBeforeTool(toolName: string): Promise<HostToolEscalationResult> {
      if (!isTaskIndicatingTool(toolName)) {
        return { escalated: false, reason: 'not_task_tool', toolName };
      }
      if (alreadyOpen) {
        return { escalated: false, reason: 'already_open', toolName };
      }
      if (!inFlight) {
        inFlight = runEscalation(toolName).finally(() => {
          inFlight = null;
        });
      }
      return inFlight;
    },
  };
}
