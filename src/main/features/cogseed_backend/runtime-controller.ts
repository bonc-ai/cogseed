import { isToolExecutionUnconfirmed } from '../tool-execution-contract';
import {
  cogseedAgentRuntime,
  type CogSeedAgentRuntimeFacade,
  type CogSeedAgentRuntimeInput,
} from '../cogseed_runtime';
import type { RuntimeEventEnvelope } from '../cogseed_runtime/protocol';
import * as path from 'node:path';

import { genId12, nowIso, writeJson } from '../../storage';
import { createLogger } from '../../logger';
import { onBackgroundJobFinished } from '../background-job-settler';
import { logErrorRef } from '../../util/log-redact';
import { fileEditLock } from '../../util/locks';
import { executionRunIdForRequest } from '../kstar/execution-instance-service';
import {
  markCogSeedTaskRecoverable,
  retryCogSeedTask as retryStoredCogSeedTask,
  transitionCogSeedTask,
} from './lifecycle';
import {
  admitPlannedCogSeedTask,
  appendCogSeedTaskEventIfActive,
  createCogSeedTask,
  listCogSeedTasks,
  readCogSeedTask,
  updateCogSeedTask,
} from './task-store';
import { CogSeedGroupChatTaskAdmissionError } from './followup-errors';
import { resolveRuntimeCapabilities } from './messaging-capability-policy';
import { resolveRuntimeToolPolicyForRun } from './runtime-tool-policy';
import {
  buildDispatchedRuntimeAssetContextAssembly,
  buildRuntimeAssetContextAssembly,
  buildRuntimeOntologyContext,
} from './runtime-asset-context';
import { cogSeedRequestFingerprint } from './request-fingerprint';
import { readCogSeedSession } from './session-store';
import type { CogSeedTaskRecord } from './types';
import type { CogSeedGroupChatProjectionInput, CogSeedProjectionEvent } from './group-chat-projection';
import type { CogSeedLocalCliExecutionAdapter } from './local-cli-execution-adapter';
import type { CogSeedLocalCliConfig } from './types';
import {
  cogseedResultDeliveryStore,
  type CogSeedResultDeliveryStore,
  type CogSeedTerminalProjectionEvent,
} from './result-delivery-store';
import { acquireCogSeedResultDeliveryLease } from './result-delivery-lease';
import {
  reconcileCogSeedConversationResults,
  reconcileCogSeedExecutionResult,
} from './result-delivery-reconciler';
import { withCogSeedConversationAdmission } from './conversation-operation-guard';
import { resolveCogSeedSessionIdentity } from './actor-session-facade';
import { cogseedRecoveryStateFile } from './paths';
import { recoverCogSeedCollaborationSteps, recoverCogSeedTask, type CogSeedRecoveryReport } from './recovery';
import {
  createCogSeedRuntimeHealthWatchdog,
  type CogSeedExecutionProcessHealth,
  type CogSeedRuntimeHealthScanReport,
  type CogSeedRuntimeHealthWatchdogOptions,
} from './runtime-health-watchdog';

const log = createLogger('cogseed-backend:runtime-controller');

export interface StartCogSeedTaskInput {
  requestId: string;
  task: string;
  /** Product Agent identity passed to Runtime tools; never use this as a model profile id. */
  agentId?: string;
  conversationId?: string;
  /** Space scope persisted on the task for isolation/analytics; never inferred from text. */
  spaceId?: string;
  executionKind?: 'cogseed-native' | 'local-cli';
  /** Host-pinned KSTAR execution loop for this task's runs. Absent means
   * `legacy`; a task keeps the route it was started with. */
  executionRoute?: 'legacy' | 'joint-v1';
  /** Host-defined acceptance assertions for joint-v1 runs. Never model input;
   * a task without them has no acceptance-defined terminal gate. */
  acceptance?: unknown[];
  /** Host-defined milestone evidence declarations; verified before completion. */
  milestones?: Array<{ id: string; goal: string; requiredEvidence: string[] }>;
  /** Optional Group Chat collaboration ledger correlation for wake-gated tasks. */
  groupChatRunId?: string;
  allowedSkillIds?: string[];
  skillVersionPins?: import('./types').CogSeedTaskSkillVersionPin[];
  localCli?: CogSeedLocalCliConfig;
  sessionId?: string;
  profileId?: string;
  context?: unknown[];
  attachments?: unknown[];
  workingDir?: string;
  coordinationId?: string;
  parentTaskId?: string;
  coordinationDepth?: number;
  /** Links a new execution to the task it replaces without mutating history. */
  retryOfTaskId?: string;
  /** Ability asset ids granted for this task. Persisted so a wake-gated
   *  dispatch restores the grant after user approval. */
  abilityAssetIds?: string[];
  /** Trusted host capabilities derived from the persisted task/session (e.g.
   * `messaging.proactive`). Set by the controller from
   * `resolveRuntimeCapabilities`; never accepted from external callers. */
  capabilities?: string[];
}

export interface ResumeCogSeedTaskInput {
  requestId: string;
  groupChatRunId?: string;
  continuation: string;
  profileId?: string;
  context?: unknown[];
  attachments?: unknown[];
  workingDir?: string;
  coordinationId?: string;
  parentTaskId?: string;
  coordinationDepth?: number;
}

export interface CogSeedRuntimeStatus {
  backend: 'cogseed';
  activeTaskCount: number;
  activeTaskIds: string[];
}

export interface CogSeedRuntimeController {
  startCogSeedTask(userId: string, input: StartCogSeedTaskInput): Promise<CogSeedTaskRecord>;
  startPlannedCogSeedTask(userId: string, taskId: string, input: StartCogSeedTaskInput): Promise<CogSeedTaskRecord>;
  retryCogSeedTask(userId: string, taskId: string, requestId: string): Promise<CogSeedTaskRecord>;
  resumeCogSeedTask(userId: string, taskId: string, input: ResumeCogSeedTaskInput): Promise<CogSeedTaskRecord>;
  retryCogSeedResultDelivery(userId: string, taskId: string): Promise<CogSeedTaskRecord>;
  cancelCogSeedTask(userId: string, taskId: string): Promise<CogSeedTaskRecord>;
  cancelConversationTasks(userId: string, conversationId: string): Promise<CogSeedTaskRecord[]>;
  cancelConversationTasksForDeletion(userId: string, conversationId: string): Promise<{
    cancelled: CogSeedTaskRecord[];
    settled: Promise<void>;
  }>;
  reconcileConversationResultDeliveries(userId: string, conversationId: string): Promise<void>;
  recoverOrphanedTasks(userId: string): Promise<CogSeedRecoveryReport>;
  scanRuntimeHealth(userId: string): Promise<CogSeedRuntimeHealthScanReport>;
  waitForTaskTurn(userId: string, taskId: string): Promise<void>;
  hasActiveWork(): boolean;
  runtimeStatus(): Promise<CogSeedRuntimeStatus>;
  restartRuntime(): Promise<{ restarted: true }>;
  shutdown(): Promise<void>;
}

export interface CogSeedRuntimeControllerWatchdogOptions extends Partial<Pick<
  CogSeedRuntimeHealthWatchdogOptions,
  'intervalMs' | 'orphanGraceMs' | 'slowThresholdMs' | 'now' | 'setTimeoutFn' | 'clearTimeoutFn'
>> {
  autoStart?: boolean;
  probeProcess?: (userId: string, task: CogSeedTaskRecord) => CogSeedExecutionProcessHealth | Promise<CogSeedExecutionProcessHealth>;
}

export interface CogSeedRuntimeControllerOptions {
  runtime?: CogSeedAgentRuntimeFacade;
  cancelChildrenForParent?: (userId: string, parentTaskId: string) => Promise<void>;
  projectTaskEvent?: (input: CogSeedGroupChatProjectionInput) => Promise<unknown>;
  localCliAdapter?: CogSeedLocalCliExecutionAdapter;
  resultDeliveryStore?: CogSeedResultDeliveryStore;
  runtimeHealthWatchdog?: false | CogSeedRuntimeControllerWatchdogOptions;
}

function asRuntimeInput(
  input: StartCogSeedTaskInput & {
    runtimeSessionId?: string;
    capabilities?: string[];
    trace_id?: string;
    toolPolicy?: import('../cogseed_runtime/kernel/types').RuntimeToolPolicy;
    executionRoute?: 'legacy' | 'joint-v1';
  },
): CogSeedAgentRuntimeInput {
  return {
    task: input.task,
    request_id: input.requestId,
    ...(input.agentId ? { agent_id: input.agentId } : {}),
    ...(input.executionKind ? { execution_kind: input.executionKind } : {}),
    ...(input.executionRoute ? { execution_route: input.executionRoute } : {}),
    ...(input.allowedSkillIds !== undefined ? { allowed_skill_ids: input.allowedSkillIds } : {}),
    ...(input.skillVersionPins !== undefined ? { skill_version_pins: input.skillVersionPins } : {}),
    ...(input.runtimeSessionId ? { runtime_session_id: input.runtimeSessionId } : {}),
    ...(input.trace_id ? { trace_id: input.trace_id } : {}),
    ...(input.context ? { context: input.context } : {}),
    ...(input.attachments ? { attachments: input.attachments } : {}),
    ...(input.profileId ? { model_profile: input.profileId } : {}),
    ...(input.workingDir ? { working_dir: input.workingDir } : {}),
    ...(input.capabilities?.length ? { capabilities: input.capabilities } : {}),
    ...(input.toolPolicy ? { tool_policy: input.toolPolicy } : {}),
  };
}

function terminal(task: CogSeedTaskRecord): boolean {
  return task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled';
}

function cancellationOrder(tasks: CogSeedTaskRecord[]): CogSeedTaskRecord[] {
  const remaining = [...tasks];
  const ordered: CogSeedTaskRecord[] = [];
  while (remaining.length) {
    const leaves = remaining.filter((task) => !remaining.some((candidate) => (
      candidate.retryOfTaskId === task.taskId || candidate.parentTaskId === task.taskId
    )));
    if (!leaves.length) return [...ordered, ...remaining];
    const leafIds = new Set(leaves.map((task) => task.taskId));
    ordered.push(...leaves);
    for (let index = remaining.length - 1; index >= 0; index -= 1) {
      if (leafIds.has(remaining[index].taskId)) remaining.splice(index, 1);
    }
  }
  return ordered;
}

function classifyRuntimeFailure(error: unknown): string {
  if (error instanceof CogSeedTerminalResultRetentionError) return 'result_retention_failed';
  const code = typeof (error as { code?: unknown })?.code === 'string'
    ? String((error as { code: string }).code)
    : '';
  if (code.startsWith('E_WORKSPACE_')) return runtimeErrorCode(code);
  if (code === 'E_RUNTIME_PATH_DENIED' || code === 'E_RUNTIME_TRANSCRIPT_PATH') {
    return 'E_WORKSPACE_OUTSIDE_DECLARED_ROOTS';
  }
  const message = error instanceof Error ? error.message : String(error || '');
  const workspaceCode = message.match(/\b(E_WORKSPACE_[A-Z_]+)\b/);
  if (workspaceCode) return runtimeErrorCode(workspaceCode[1]);
  if (/outside the explicit sandbox|outside the allowed workspace/i.test(message)) {
    return 'E_WORKSPACE_OUTSIDE_DECLARED_ROOTS';
  }
  return 'runtime_worker_error';
}

function runtimeErrorCode(value: unknown): string {
  const code = typeof value === 'string' ? value.trim() : '';
  return code && code.length <= 120 && /^[A-Za-z0-9_.:-]+$/.test(code) ? code : 'runtime_failed';
}

class CogSeedTerminalResultRetentionError extends Error {
  constructor() {
    super('CogSeed terminal result could not be retained');
    this.name = 'CogSeedTerminalResultRetentionError';
  }
}

function withCogSeedTaskOperation<T>(
  userId: string,
  taskId: string,
  operation: () => Promise<T>,
): Promise<T> {
  return fileEditLock(`cogseed-runtime-operation:${userId}:${taskId}`).runExclusive(operation);
}

function withCogSeedLaunchRecoveryOperation<T>(
  userId: string,
  taskId: string,
  operation: () => Promise<T>,
): Promise<T> {
  return fileEditLock(`cogseed-runtime-launch-recovery:${userId}:${taskId}`).runExclusive(operation);
}

function withCogSeedUserLaunchRecoveryAdmission<T>(
  userId: string,
  operation: () => Promise<T>,
): Promise<T> {
  return fileEditLock(`cogseed-runtime-launch-recovery-user:${userId}`).runExclusive(operation);
}

async function resolveInputConversationId(
  userId: string,
  input: Pick<StartCogSeedTaskInput, 'conversationId' | 'sessionId'>,
): Promise<string | undefined> {
  if (input.conversationId) return input.conversationId;
  if (!input.sessionId) return undefined;
  const identity = resolveCogSeedSessionIdentity(input.sessionId);
  if (identity.conversationId) return identity.conversationId;
  return (await readCogSeedSession(userId, identity.canonicalSessionId))?.conversationId;
}

async function assertLocalCliConversationExists(userId: string, conversationId: string): Promise<void> {
  const { getConversation } = await import('../chats');
  if (!await getConversation(userId, conversationId)) {
    throw new Error('CogSeed local CLI conversation is unavailable');
  }
}

async function withTaskConversationAdmission<T>(
  userId: string,
  conversationId: string | undefined,
  executionKind: StartCogSeedTaskInput['executionKind'] | 'group-chat' | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  if (!conversationId) {
    if (executionKind === 'local-cli') throw new Error('CogSeed local CLI task requires a conversation');
    return operation();
  }
  return withCogSeedConversationAdmission(userId, conversationId, async () => {
    if (executionKind === 'local-cli') await assertLocalCliConversationExists(userId, conversationId);
    return operation();
  });
}

/**
 * Resolve the conversation binding for a CogSeed task, preferring the explicit
 * input field and falling back to the persisted CogSeed session record. Returns
 * undefined when neither source carries a conversation — in that case the
 * runtime task runs without recall asset injection (soft degradation).
 */
async function resolveConversationIdForTask(
  userId: string,
  task: CogSeedTaskRecord,
  input: StartCogSeedTaskInput,
): Promise<string | undefined> {
  if (input.conversationId) return input.conversationId;
  try {
    const session = await readCogSeedSession(userId, task.sessionId);
    return session?.conversationId || undefined;
  } catch {
    return undefined;
  }
}

async function buildTaskExecutionContext(
  userId: string,
  task: CogSeedTaskRecord,
  input: StartCogSeedTaskInput,
  conversationId?: string,
  ontologyGoal = '',
  /**
   * joint-v1 defers the *automatic* KSTAR recall/ontology preloads to the
   * in-loop knowledge query tools (D02=A). Explicitly dispatched assets stay:
   * they are a Commander grant for this task, not an automatic prefetch. The
   * base context, attachments and static rules are untouched either way.
   */
  deferKstarContext = false,
): Promise<unknown[] | undefined> {
  const context = [...(input.context ?? [])];
  const conversation = conversationId ? await (await import('../chats')).getConversation(userId, conversationId).catch(() => undefined) : undefined;
  const assetScope = { ...(task.agentId ? { agentId: task.agentId } : {}), taskText: input.task, purpose: input.task,
    ...(conversation?.project_id ? { projectId: conversation.project_id } : {}),
    ...(conversation?.space_id || task.spaceId ? { workspaceId: conversation?.space_id || task.spaceId } : {}),
    ...(conversation?.kind ? { conversationKind: conversation.kind } : {}) };
  const injectedAssetIds = new Set<string>();
  if (task.abilityAssetIds?.length) {
    const dispatchedAssembly = await buildDispatchedRuntimeAssetContextAssembly(userId, task.abilityAssetIds, {
      taskId: task.taskId, executionId: task.executionId,
      ...assetScope,
    });
    if (dispatchedAssembly.items.length) {
      context.push(...dispatchedAssembly.items);
      for (const assetId of dispatchedAssembly.assetIds) injectedAssetIds.add(assetId);
    }
  }
  if (conversationId && !deferKstarContext) {
    const assetAssembly = await buildRuntimeAssetContextAssembly(
      userId, conversationId, task.taskId, task.executionId, assetScope,
    );
    if (assetAssembly.items.length) {
      context.push(...assetAssembly.items);
      for (const assetId of assetAssembly.assetIds) injectedAssetIds.add(assetId);
    }
  }
  const childTask = Boolean(task.parentTaskId) || (task.coordinationDepth ?? 0) > 0;
  const receptionTask = conversationId
    ? await (await import('./runtime-tool-policy'))
      .isA2AReceptionRequest(userId, task.requestId, task.runtimeSessionId).catch(() => true)
    : false;
  if (conversationId && !childTask && !receptionTask && !deferKstarContext) {
    const ontologyPurpose = ontologyGoal || input.task;
    const ontologyItems = await buildRuntimeOntologyContext(userId, task.taskId, {
      taskText: input.task,
      purpose: ontologyPurpose,
      ...(ontologyGoal ? { topicQuery: ontologyGoal } : {}),
      ...(task.executionId ? { executionId: task.executionId } : {}),
      ...(task.agentId ? { agentId: task.agentId } : {}),
      ...(conversation?.project_id ? { projectId: conversation.project_id } : {}),
      ...(conversation?.space_id || task.spaceId ? { workspaceId: conversation?.space_id || task.spaceId } : {}),
      ...(conversation?.kind ? { conversationKind: conversation.kind } : {}),
      injectedAssetIds: [...injectedAssetIds],
    });
    if (ontologyItems.length) context.push(...ontologyItems);
  }
  return context.length ? context : undefined;
}

async function readKstarGoal(userId: string, conversationId: string | undefined): Promise<string> {
  if (!conversationId) return '';
  try {
    const lifecycle = await (await import('../kstar/lifecycle-adapter')).readKstarTaskLifecycle(userId, conversationId);
    return String(lifecycle.requirement?.goalText || '').trim().slice(0, 4_000);
  } catch {
    return '';
  }
}

async function linkKstarTask(userId: string, conversationId: string | undefined, cogseedTaskId: string): Promise<string> {
  if (!conversationId) return '';
  try {
    const lifecycle = await (await import('../kstar/lifecycle-adapter')).readKstarTaskLifecycle(userId, conversationId);
    const goal = String(lifecycle.requirement?.goalText || '').trim().slice(0, 4_000);
    const task = lifecycle.task;
    if (!task || task.conversationId !== conversationId) return goal;
    const kstar = await import('../kstar/requirement-store');
    if (task.cogseedTaskId !== cogseedTaskId) {
      await kstar.replaceKstarTask(userId, { ...task, cogseedTaskId, updatedAt: new Date().toISOString() });
    }
    await updateCogSeedTask(userId, cogseedTaskId, (current) => ({
      ...current,
      kstarTaskId: task.id,
      ...(lifecycle.requirement?.id ? { kstarRequirementId: lifecycle.requirement.id } : {}),
      ...(lifecycle.projection?.id ? { kstarProjectionId: lifecycle.projection.id } : {}),
      ...(lifecycle.requirement?.forecastId ? { kstarForecastId: lifecycle.requirement.forecastId } : {}),
      updatedAt: new Date().toISOString(),
    }));
    return goal;
  } catch (error) {
    log.warn('KSTAR/CogSeed task bridge degraded', { taskId: cogseedTaskId, error: logErrorRef(error) });
    return '';
  }
}

async function projectTaskEventBestEffort(
  userId: string,
  task: CogSeedTaskRecord,
  event: CogSeedProjectionEvent,
  projectTaskEvent: (input: CogSeedGroupChatProjectionInput) => Promise<unknown>,
): Promise<'not-applicable' | 'projected' | 'failed'> {
  if (!task.conversationId || !task.agentId) return 'not-applicable';
  try {
    const result = await projectTaskEvent({
      userId,
      conversationId: task.conversationId,
      agentId: task.agentId,
      taskId: task.taskId,
      ...(task.executionId ? { executionId: task.executionId } : {}),
      ...(task.groupChatRunId ? { groupChatRunId: task.groupChatRunId } : {}),
      sessionId: task.sessionId,
      event: { ...event, payload: { ...event.payload, ...(task.lastResumeRequestId ? { continuationRequestId: task.lastResumeRequestId } : {}) } },
    });
    if (result === 'dropped') return 'failed';
    return 'projected';
  } catch (error) {
    log.warn('CogSeed Runtime event projection failed', { error: logErrorRef(error) });
    return 'failed';
  }
}

async function projectTaskEventBounded(
  userId: string,
  task: CogSeedTaskRecord,
  event: CogSeedProjectionEvent,
  projectTaskEvent: (input: CogSeedGroupChatProjectionInput) => Promise<unknown>,
): Promise<'not-applicable' | 'projected' | 'failed' | 'timed-out'> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timed-out'>((resolve) => {
    timer = setTimeout(() => resolve('timed-out'), 1_000);
    timer.unref?.();
  });
  let outcome: 'not-applicable' | 'projected' | 'failed' | 'timed-out';
  try {
    outcome = await Promise.race([
      projectTaskEventBestEffort(userId, task, event, projectTaskEvent),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (outcome === 'timed-out') log.warn('CogSeed Runtime event projection timed out');
  return outcome;
}

function projectTaskEventDetached(
  userId: string,
  task: CogSeedTaskRecord,
  event: CogSeedProjectionEvent,
  projectTaskEvent: (input: CogSeedGroupChatProjectionInput) => Promise<unknown>,
): void {
  void projectTaskEventBounded(userId, task, event, projectTaskEvent).catch((error) => {
    log.warn('CogSeed Runtime detached projection failed', { error: logErrorRef(error) });
  });
}

function hasTerminalDeliveryBinding(task: CogSeedTaskRecord): task is CogSeedTaskRecord & {
  executionId: string;
  conversationId: string;
  agentId: string;
} {
  return task.executionKind !== 'group-chat' && !!task.executionId && !!task.conversationId && !!task.agentId;
}

async function finishRuntimeTask(
  userId: string,
  task: CogSeedTaskRecord,
  nextStatus: 'completed' | 'failed',
  transitionPayload: Record<string, unknown>,
  event: CogSeedTerminalProjectionEvent,
  projectTaskEvent: (input: CogSeedGroupChatProjectionInput) => Promise<unknown>,
  resultDeliveryStore: CogSeedResultDeliveryStore,
  isCurrentRun: () => boolean,
): Promise<CogSeedTaskRecord> {
  const outcome = await withCogSeedTaskOperation(userId, task.taskId, async () => {
    const latest = await readCogSeedTask(userId, task.taskId);
    if (!latest) throw new Error('CogSeed task not found');
    if (!isCurrentRun() || latest.status === 'recoverable') return { task: latest, won: false as const };
    if (terminal(latest)) return { task: latest, won: false as const };
    let deliveryLease: Awaited<ReturnType<typeof acquireCogSeedResultDeliveryLease>> = null;
    try {
      if (hasTerminalDeliveryBinding(latest)) {
        deliveryLease = await acquireCogSeedResultDeliveryLease(userId, latest.executionId, { waitMs: 1_000 });
        if (!deliveryLease) throw new CogSeedTerminalResultRetentionError();
        try {
          const chats = await import('../chats');
          const destinationGeneration = await chats.ensureCogSeedConversationDeliveryGeneration(
            userId,
            latest.conversationId,
          ) ?? `cogseed-generation-unavailable-${latest.executionId.slice('cogseed-exec-'.length)}`;
          await resultDeliveryStore.save(userId, {
            taskId: latest.taskId,
            executionId: latest.executionId,
            conversationId: latest.conversationId,
            agentId: latest.agentId,
            sessionId: latest.sessionId,
            destinationGeneration,
            event,
          });
        } catch (error) {
          log.warn('CogSeed terminal result retention failed', { error: logErrorRef(error) });
          throw new CogSeedTerminalResultRetentionError();
        }
      }
      const terminalTask = await transitionCogSeedTask(userId, latest.taskId, nextStatus, transitionPayload);
      return { task: terminalTask, won: true as const };
    } finally {
      await deliveryLease?.release();
    }
  });
  if (!outcome.won || !hasTerminalDeliveryBinding(outcome.task)) return outcome.task;
  const reconciled = await reconcileCogSeedExecutionResult(userId, outcome.task.executionId, {
    store: resultDeliveryStore,
    projectTaskEvent,
  });
  return reconciled.task ?? outcome.task;
}

async function mapRuntimeEvent(
  userId: string,
  task: CogSeedTaskRecord,
  event: RuntimeEventEnvelope,
  projectTaskEvent: (input: CogSeedGroupChatProjectionInput) => Promise<unknown>,
  resultDeliveryStore: CogSeedResultDeliveryStore,
  signal: AbortSignal,
  isCurrentRun: () => boolean,
): Promise<CogSeedTaskRecord> {
  const latest = await readCogSeedTask(userId, task.taskId);
  if (!isCurrentRun() || latest?.status === 'recoverable') return latest ?? task;
  if (latest && terminal(latest)) return latest;
  const runtimeRunId = typeof event.metadata?.runtime_run_id === 'string' ? event.metadata.runtime_run_id : undefined;
  if (runtimeRunId && latest && latest.runtimeRunId !== runtimeRunId) {
    await updateCogSeedTask(userId, task.taskId, (current) => (
      terminal(current) ? current : { ...current, runtimeRunId }
    ));
  }
  if (event.type === 'result' && event.status === 'background') {
    // Decision 1B: the run outlived its turn and keeps going in the background.
    // The task stays live (`terminal()` does not include this status) and the UI
    // shows "已转后台"; completion or failure still arrives through this loop.
    const jobId = String((event.metadata as { background?: { job_id?: string } } | undefined)?.background?.job_id || '');
    const promotedTask = await updateCogSeedTask(userId, task.taskId, (current) => (
      terminal(current) ? current : {
        ...current,
        status: 'background',
        // Remember which job this task was promoted into: phase 2 carries the same
        // job id, and that is how the finishing link finds the task again.
        ...(jobId ? { backgroundJobId: jobId } : {}),
      }
    ));
    await projectTaskEventBestEffort(userId, promotedTask, {
      eventId: `cogseed-event-background-${task.taskId}`,
      type: 'task.recoverable',
      payload: { errorCode: 'background' },
    }, projectTaskEvent);
    return promotedTask;
  }
  if (event.type === 'result' && event.status === 'completed') {
    const { extractActorResultFromFinal, extractPlanInteractionFromFinal } = await import('../group_chat/router');
    const actorResult = extractActorResultFromFinal(String(event.text || ''));
    const interaction = extractPlanInteractionFromFinal(actorResult.cleanText);
    event = { ...event, text: interaction.cleanText };
    if (actorResult.status === 'waiting_input' || interaction.status === 'open') {
      const waiting = await transitionCogSeedTask(userId, task.taskId, 'waiting_user', {});
      await projectTaskEventBestEffort(userId, waiting, {
        eventId: `cogseed-event-waiting-${task.taskId}${task.lastResumeRequestId ? '-' + task.lastResumeRequestId : ''}`,
        type: 'task.waiting_user', payload: { text: interaction.cleanText },
      }, projectTaskEvent);
      return waiting;
    }

    // WP8/D08: a declared milestone is verified by the host from real files
    // before the task can report completed. A successful tool call alone is
    // not evidence.
    const declaredMilestones = (latest ?? task).milestones ?? [];
    if (declaredMilestones.length) {
      const { reconcileMilestoneEvidence } = await import('./milestone-evidence');
      const missing = await reconcileMilestoneEvidence(userId, event.request_id);
      if (missing.length) {
        const code = 'milestone_evidence_missing';
        const error = `Required milestone evidence is missing: ${missing
          .map(item => `${item.milestoneId}: ${item.missing.join(', ')}`).join('; ')}`.slice(0, 2000);
        return finishRuntimeTask(
          userId,
          latest ?? task,
          'failed',
          { errorCode: code },
          {
            eventId: `cogseed-event-terminal-${task.taskId}${task.lastResumeRequestId ? '-' + task.lastResumeRequestId : ''}`,
            type: 'task.failed',
            payload: { code, error, missing },
          },
          projectTaskEvent,
          resultDeliveryStore,
          isCurrentRun,
        );
      }
    }

    // 透传 adapter 终态信封携带的用量/模型自报（metadata.metrics）——
    // exec 投影路径落库 metrics 与回读校验的数据源。
    const metricsMeta = event.metadata && typeof (event.metadata as { metrics?: unknown }).metrics === 'object'
      ? (event.metadata as { metrics?: unknown }).metrics
      : undefined;
    const terminalEvent: CogSeedTerminalProjectionEvent = {
      eventId: `cogseed-event-terminal-${task.taskId}${task.lastResumeRequestId ? '-' + task.lastResumeRequestId : ''}`,
      type: 'task.completed',
      payload: { text: String(event.text || ''), ...(metricsMeta ? { metrics: metricsMeta } : {}) },
    };
    const finished = await finishRuntimeTask(
      userId,
      latest ?? task,
      'completed',
      { outputChars: String(event.text || '').length },
      terminalEvent,
      projectTaskEvent,
      resultDeliveryStore,
      isCurrentRun,
    );
    if ((!finished.executionKind || finished.executionKind === 'cogseed-native') && finished.status === 'completed') {
      try {
        const { checkPersistedRuntimeCognitionOutput } = await import('../recall/cognition-output-check');
        await checkPersistedRuntimeCognitionOutput(userId, finished.taskId, signal);
      } catch { log.warn('Runtime terminal text check unavailable; completed task preserved'); }
      try {
        const [{ readRuntimeResultContent }, { finalizeOntologyUsageCitations }] = await Promise.all([
          import('../recall/runtime-result-content'),
          import('../cognition/ontology/usage-receipt'),
        ]);
        const result = await readRuntimeResultContent(userId, finished.taskId);
        await finalizeOntologyUsageCitations(userId, {
          taskRunId: finished.taskId,
          messageId: result.anchorId,
          finalText: result.content.text,
          ...(finished.executionId ? { executionId: finished.executionId } : {}),
        });
      } catch { log.warn('Runtime ontology usage receipt unavailable; completed task preserved'); }
    }
    if (finished.executionKind === 'local-cli' && finished.status === 'completed') {
      try {
        const [{ runtimeResultAnchor }, { finalizeOntologyUsageCitations }] = await Promise.all([
          import('../recall/runtime-result-content'),
          import('../cognition/ontology/usage-receipt'),
        ]);
        const text = String(event.text || '');
        if (text.trim()) {
          await finalizeOntologyUsageCitations(userId, {
            taskRunId: finished.taskId,
            messageId: runtimeResultAnchor(finished.executionId || finished.taskId),
            finalText: text,
            ...(finished.executionId ? { executionId: finished.executionId } : {}),
          });
        }
      } catch { log.warn('Local CLI ontology usage receipt unavailable; completed task preserved'); }
    }
    return finished;
  }
  if (event.type === 'error' && event.status === 'cancelled') {
    if (signal.aborted && signal.reason === 'runtime_restart') {
      const recoverable = await markCogSeedTaskRecoverable(userId, task.taskId, 'runtime_restart');
      await projectTaskEventBestEffort(userId, recoverable, {
        eventId: `cogseed-event-recoverable-${task.taskId}`,
        type: 'task.recoverable',
        payload: { errorCode: 'runtime_restart' },
      }, projectTaskEvent);
      return recoverable;
    }
    const cancelled = await transitionCogSeedTask(userId, task.taskId, 'cancelled', {});
    await projectTaskEventBestEffort(userId, cancelled, {
      eventId: `cogseed-event-terminal-${task.taskId}${task.lastResumeRequestId ? '-' + task.lastResumeRequestId : ''}`,
      type: 'task.cancelled',
      payload: {},
    }, projectTaskEvent);
    return cancelled;
  }
  if (event.type === 'error' && event.status === 'failed') {
    const failureCode = runtimeErrorCode(event.metadata?.code);
    // Carry the executor's failure detail (gateway/CLI error text, failure
    // code) into the projected event — without it every failure collapses
    // into the generic retry notice and the root cause is unrecoverable
    // from the conversation history alone.
    const failureDetail = String(event.error || '').trim();
    if (failureCode === 'transcript_confirmation_required') {
      const waiting = await transitionCogSeedTask(userId, task.taskId, 'waiting_user', { errorCode: failureCode });
      await projectTaskEventBestEffort(userId, waiting, {
        eventId: `cogseed-event-waiting-${task.taskId}${task.lastResumeRequestId ? '-' + task.lastResumeRequestId : ''}`,
        type: 'task.waiting_user',
        payload: { code: failureCode, error: failureDetail.slice(0, 6000),
          // The Agent's own ask about the undecided items, when it wrote one.
          ...(typeof event.metadata?.reply === 'string' && event.metadata.reply.trim()
            ? { reply: event.metadata.reply.trim().slice(0, 4000) } : {}) },
      }, projectTaskEvent);
      return waiting;
    }

    const terminalEvent: CogSeedTerminalProjectionEvent = {
      eventId: `cogseed-event-terminal-${task.taskId}${task.lastResumeRequestId ? '-' + task.lastResumeRequestId : ''}`,
      type: 'task.failed',
      payload: {
        ...(failureDetail ? { error: failureDetail.slice(0, failureCode === 'transcript_confirmation_required' ? 6000 : 2000) } : {}),
        ...(failureCode ? { code: failureCode } : {}),
        // A budget wrap-up is useful partial output, carried on a FAILED
        // terminal event. Retention/replay must never promote it to completed.
        ...(typeof event.metadata?.reply === 'string' && event.metadata.reply.trim()
          ? { reply: event.metadata.reply.trim().slice(0, 4000) } : {}),
        ...(event.metadata?.incomplete === true ? { incomplete: true } : {}),
      },
    };
    return finishRuntimeTask(
      userId,
      latest ?? task,
      'failed',
      { errorCode: failureCode },
      terminalEvent,
      projectTaskEvent,
      resultDeliveryStore,
      isCurrentRun,
    );
  }
  if (event.type === 'event' && event.status === 'running') {
    const kernelEvent = event.metadata?.kernel_event;
    if (kernelEvent === 'tool_call') {
      const stored = await appendCogSeedTaskEventIfActive(userId, task.taskId, 'tool.started', {
        ...(typeof event.metadata?.id === 'string' ? { id: event.metadata.id } : {}),
        ...(event.metadata?.arguments && typeof event.metadata.arguments === 'object' ? { arguments: event.metadata.arguments } : {}),
        ...(typeof event.metadata?.name === 'string' ? { name: event.metadata.name } : {}),
      });
      if (stored) await projectTaskEventBestEffort(userId, task, stored, projectTaskEvent);
    } else if (kernelEvent === 'tool_result') {
      const toolError = typeof event.metadata?.error === 'string' ? event.metadata.error.trim() : '';
      const stored = await appendCogSeedTaskEventIfActive(userId, task.taskId, 'tool.finished', {
        ...(typeof event.metadata?.id === 'string' ? { id: event.metadata.id } : {}),
        ...(typeof event.metadata?.name === 'string' ? { name: event.metadata.name } : {}),
        ...(typeof event.metadata?.isError === 'boolean' ? { isError: event.metadata.isError } : {}),
        ...(event.metadata?.isError === true && toolError ? { error: toolError.slice(0, 2000) } : {}),
      });
      if (stored) await projectTaskEventBestEffort(userId, task, stored, projectTaskEvent);
    } else if (kernelEvent === 'forecast' || kernelEvent === 'kstar_forecast') {
      // Forecasts are machine notifications only. PR snapshots are bound by
      // the current host observer below; retired stream forecasts cannot write
      // another ledger, replace acceptance or become user-visible prose.
    } else if (kernelEvent === 'artifact') {
      const artifact: Record<string, unknown> = {};
      for (const key of ['uri', 'digest', 'name', 'media_type'] as const) {
        if (typeof event.metadata?.[key] === 'string') artifact[key] = event.metadata[key];
      }
      const stored = await appendCogSeedTaskEventIfActive(userId, task.taskId, 'artifact', artifact);
      if (stored) await projectTaskEventBestEffort(userId, task, stored, projectTaskEvent);
    } else if (event.text) {
      const stored = await appendCogSeedTaskEventIfActive(userId, task.taskId, 'model.delta', { text: event.text });
      if (stored) await projectTaskEventBestEffort(userId, task, stored, projectTaskEvent);
    }
  }
  return (await readCogSeedTask(userId, task.taskId)) ?? task;
}

export function createCogSeedRuntimeController(options: CogSeedRuntimeControllerOptions = {}): CogSeedRuntimeController {

  // Decision 1B/2: close the loop for a promoted task. The p3394 bridge delivers
  // phase 2 into the conversation and reports it here; the task then moves out of
  // `background` instead of staying there forever.
  onBackgroundJobFinished(async ({ uid, job_id, outcome, summary, errorMessage }) => {
    if (!uid || !job_id) return;
    const tasks = await listCogSeedTasks(uid);
    const promoted = tasks.find((task) => task.status === 'background' && task.backgroundJobId === job_id);
    if (!promoted) return;
    const nextStatus = outcome === 'completed' ? 'completed' : 'failed';
    try {
      await transitionCogSeedTask(uid, promoted.taskId, nextStatus, {
        ...(outcome === 'completed'
          ? { text: summary || '' }
          : { errorCode: 'p3394_background_' + outcome }),
      });
    } catch (error) {
      log.warn('background task settle failed', { taskId: promoted.taskId, error: logErrorRef(error) });
    }
  });

  const runtime = options.runtime ?? cogseedAgentRuntime;
  const activeRuns = new Map<string, AbortController>();
  const activeRunPromises = new Map<string, Promise<void>>();
  let pendingStarts = 0;
  const launchClaims = new Map<string, Promise<CogSeedTaskRecord>>();
  const sourceOperationClaims = new Map<string, {
    kind: 'replacement' | 'resume';
    requestId: string;
    requestFingerprint: string;
    promise: Promise<CogSeedTaskRecord>;
  }>();
  const resultDeliveryClaims = new Map<string, Promise<CogSeedTaskRecord>>();
  const cancellationClaims = new Map<string, Promise<CogSeedTaskRecord>>();
  const orphanRecoveryClaims = new Map<string, Promise<CogSeedRecoveryReport>>();
  let runtimeRestart: Promise<void> | null = null;
  let runtimeShutdown: Promise<void> | null = null;
  const runtimeWorkerId = 'cogseed-worker-' + genId12();
  const projectTaskEvent = options.projectTaskEvent ?? (async (input) => {
    const { cogseedGroupChatProjection } = await import('./group-chat-projection');
    return cogseedGroupChatProjection.project(input);
  });
  const resultDeliveryStore = options.resultDeliveryStore ?? cogseedResultDeliveryStore;
  let defaultLocalCliAdapter: CogSeedLocalCliExecutionAdapter | null = null;
  const localCliAdapter = async (): Promise<CogSeedLocalCliExecutionAdapter> => {
    if (options.localCliAdapter) return options.localCliAdapter;
    if (!defaultLocalCliAdapter) {
      defaultLocalCliAdapter = (await import('./local-cli-execution-adapter')).cogseedLocalCliExecutionAdapter;
    }
    return defaultLocalCliAdapter;
  };
  const watchdogOptions = options.runtimeHealthWatchdog === false
    ? null
    : options.runtimeHealthWatchdog ?? {};

  async function probeTaskProcess(
    userId: string,
    task: CogSeedTaskRecord,
  ): Promise<CogSeedExecutionProcessHealth> {
    if (watchdogOptions?.probeProcess) return watchdogOptions.probeProcess(userId, task);
    if (launchClaims.has(task.taskId)) return 'unknown';
    if (task.executionKind === 'local-cli') {
      const adapter = await localCliAdapter();
      return adapter.probeProcess
        ? adapter.probeProcess({ taskId: task.taskId, executionId: task.executionId })
        : 'unknown';
    }
    if (task.executionKind === 'group-chat') return 'unknown';
    // Native runs share one worker process, so PID liveness is not a per-task
    // signal. The controller's run registry is the authoritative execution
    // handle: no matching handle means this task cannot receive another event.
    return activeRuns.has(task.taskId) ? 'unknown' : 'invalid';
  }

  async function recoverWatchdogTask(userId: string, candidate: CogSeedTaskRecord): Promise<boolean> {
    return withCogSeedLaunchRecoveryOperation(userId, candidate.taskId, async () => {
      if (launchClaims.has(candidate.taskId)) return false;
      const current = await readCogSeedTask(userId, candidate.taskId);
      if (!current || current.status === 'waiting_user') return false;
      const processHealth = await probeTaskProcess(userId, current);
      if (processHealth !== 'missing' && processHealth !== 'invalid') return false;

      const owner = activeRuns.get(candidate.taskId);
      if (owner) {
        owner.abort('runtime_watchdog_process_lost');
        if (activeRuns.get(candidate.taskId) === owner) activeRuns.delete(candidate.taskId);
      }
      // A confirmed-dead executor must not leave retry/resume waiting forever
      // on a consumer promise whose transport will never settle. Late consumer
      // work is fenced by the ownership checks in consumeRuntime.
      activeRunPromises.delete(candidate.taskId);
      const recovered = await recoverCogSeedTask(userId, candidate.taskId, {
        errorCode: 'runtime_watchdog_orphaned',
        projectTaskEvent,
        canRecover: () => !launchClaims.has(candidate.taskId) && !activeRuns.has(candidate.taskId),
      });
      return !!recovered;
    });
  }

  const runtimeHealthWatchdog = watchdogOptions
    ? createCogSeedRuntimeHealthWatchdog({
        listTasks: listCogSeedTasks,
        controllerOwnsTask: (_userId, task) => launchClaims.has(task.taskId) || activeRuns.has(task.taskId),
        probeProcess: probeTaskProcess,
        recoverTask: recoverWatchdogTask,
        ...(watchdogOptions.intervalMs !== undefined ? { intervalMs: watchdogOptions.intervalMs } : {}),
        ...(watchdogOptions.orphanGraceMs !== undefined ? { orphanGraceMs: watchdogOptions.orphanGraceMs } : {}),
        ...(watchdogOptions.slowThresholdMs !== undefined ? { slowThresholdMs: watchdogOptions.slowThresholdMs } : {}),
        ...(watchdogOptions.now ? { now: watchdogOptions.now } : {}),
        ...(watchdogOptions.setTimeoutFn ? { setTimeoutFn: watchdogOptions.setTimeoutFn } : {}),
        ...(watchdogOptions.clearTimeoutFn ? { clearTimeoutFn: watchdogOptions.clearTimeoutFn } : {}),
      })
    : null;
  if (watchdogOptions?.autoStart) runtimeHealthWatchdog?.start();

  function watchUser(userId: string): void {
    runtimeHealthWatchdog?.watchUser(userId);
  }

  async function consumeRuntime(userId: string, task: CogSeedTaskRecord, input: StartCogSeedTaskInput & { runtimeSessionId?: string }, controller: AbortController): Promise<void> {
    let current = task;
    try {
      if (task.executionKind === 'local-cli' && !task.conversationId) {
        throw new Error('CogSeed local CLI task requires a conversation');
      }
      if (task.executionKind === 'local-cli') {
        await withTaskConversationAdmission(
          userId,
          task.conversationId,
          task.executionKind,
          async () => undefined,
        );
      }
      const runWorkingDir = input.workingDir ?? task.workingDir;
      const runtimeAllowedRoots = [
        runWorkingDir,
        ...(Array.isArray(input.attachments) ? input.attachments : [])
          .map((attachment) => (attachment && typeof attachment === 'object'
            ? (attachment as { path?: unknown }).path
            : null))
          .filter((value): value is string => typeof value === 'string' && path.isAbsolute(value)),
        ...(Array.isArray(input.context) ? input.context : [])
          .filter((item) => item && typeof item === 'object' && (item as { type?: unknown }).type === 'file')
          .map((item) => (item as { path?: unknown }).path)
          .filter((value): value is string => typeof value === 'string' && path.isAbsolute(value)),
      ].filter((value): value is string => typeof value === 'string' && path.isAbsolute(value))
        .filter((value, index, all) => all.indexOf(value) === index);
      if (runWorkingDir && process.env.COGSEED_WORKSPACE_DIAGNOSTIC === '1') {
        // Phase 0 read-only diagnostic: resolve the root but never use it for
        // execution. Off by default so task behavior and latency are unchanged.
        void import('../workspace-context')
          .then(({ resolveWorkspaceContext }) => resolveWorkspaceContext(userId, {
            task: { taskId: task.taskId, workspaceRoot: runWorkingDir },
          }))
          .then((context) => log.info('workspace context diagnostic', {
            taskId: task.taskId,
            status: context.status,
            source: context.source,
            code: context.diagnostics.code,
            sameRoot: context.root === runWorkingDir,
          }))
          .catch((error) => log.warn('workspace context diagnostic failed', {
            taskId: task.taskId,
            error: logErrorRef(error),
          }));
      }
      const stream = task.executionKind === 'local-cli'
        ? (await localCliAdapter()).run({
            userId,
            conversationId: task.conversationId || task.sessionId,
            agentId: task.agentId!,
            agentName: task.localCli?.agentName,
            requestId: input.requestId,
            taskId: task.taskId,
            executionId: task.executionId,
            sessionId: task.sessionId,
            runtimeSessionId: task.runtimeSessionId,
            task: input.task,
            context: input.context,
            attachments: input.attachments,
            workingDir: input.workingDir,
            abilityAssetIds: task.abilityAssetIds,
            localCli: task.localCli!,
          }, { signal: controller.signal })
        : runtime.run(
            userId,
            asRuntimeInput({
              ...input,
              // Library paths the Commander cites in prose are unreadable to
              // the Agent; copy them into its workspace first.
              task: (await import('./library-staging')).stageLibraryReferences(
                userId, input.task, runWorkingDir).task,
              // The persisted task owns the session for initial runs, retries
              // and resumes. Omitting it makes normalization mint a different
              // session, which correctly fails every scoped host-tool check.
              runtimeSessionId: task.runtimeSessionId,
              ...(task.traceId ? { trace_id: task.traceId } : {}),
              // 工具策略由主进程从持久化会话（权限模式）+ 工作区推导，随请求下发；
              // worker/模型不得自述。推导不出来时不带字段，kernel 落回 deny-all。
              toolPolicy: await resolveRuntimeToolPolicyForRun(
                userId,
                task.conversationId,
                runWorkingDir,
              ),
            }),
            {
              signal: controller.signal,
              // The selected Run Center workspace and the conversation's
              // attachment/context files are main-derived and must extend the
              // runtime sandbox; otherwise normalization rejects them before
              // the worker starts.
              ...(runtimeAllowedRoots.length ? { allowedRoots: runtimeAllowedRoots } : {}),
            },
          );
      // joint-v1: the host owns the run's execution instance and its
      // append-only observation log. A legacy run keeps exactly today's
      // behaviour and writes none of this.
      let kstarObserver: import('../kstar/execution-instance-service').InstanceObserver | null = null;
      if (task.executionRoute === 'joint-v1') {
        try {
          const { startOrdinaryInstance, startContinuationInstance, createInstanceObserver } = await import('../kstar/execution-instance-service');
          const { resolveHostExecutionOrigin } = await import('../kstar/host-execution-origin');
          const kstarOrigin = input.requestId === task.requestId ? await resolveHostExecutionOrigin(userId, task) : undefined;
          const instance = input.requestId !== task.requestId
            ? await startContinuationInstance(userId, { taskId: task.taskId, requestId: input.requestId, runtimeSessionId: task.runtimeSessionId })
            : await startOrdinaryInstance(userId, {
                taskId: task.taskId,
                requestId: task.requestId,
                runtimeSessionId: task.runtimeSessionId,
                ...(kstarOrigin === undefined ? {} : { kstarOrigin }),
                route: 'joint-v1',
                ...(task.acceptance ? { acceptance: task.acceptance } : {}),
              });
          // A recoverable continuation may relaunch the same host request.
          // Append after its durable sequence instead of colliding with and
          // silently retaining an earlier successful receipt at sequence 1/2.
          const previous = instance.continuation
            ? (await (await import('../kstar/observation-service')).readInstanceObservations(userId, instance.instanceId)).observations
            : [];
          const startSequence = previous.reduce((max, observation) => Math.max(max, observation.sequence), 0);
          kstarObserver = createInstanceObserver(userId, instance, { startSequence });
        } catch (error) {
          // Fail closed: a joint-v1 run without its instance/observation ledger
          // would act without durable intent. The outer handler turns this into
          // a recoverable task instead of silently running unledgered.
          log.warn('kstar execution instance start failed', {
            taskId: task.taskId,
            error: logErrorRef(error),
          });
          throw new Error('kstar execution instance unavailable');
        }
      }
      // A receipt is captured immediately after this run's successful write,
      // never reconstructed at terminal time from a pre-existing path. Pair by
      // request/session/call identity and tool name. Keep consumed identities
      // until the stream ends: replay must never certify a newer file version.
      // null also fences an unpaired result; the first call's arguments win.
      const milestoneWrites = new Map<string, { name: string; path: string } | null>();
      for await (const event of stream) {
        // One host-owned event scope gate precedes every consumer, including
        // runtimeRunId persistence, terminal transitions and tool evidence.
        // Resumes use the current launch request while keeping the real session.
        if (event.request_id !== input.requestId || event.runtime_session_id !== task.runtimeSessionId) continue;
        if (task.milestones?.length && event.request_id === input.requestId
          && event.runtime_session_id === task.runtimeSessionId) {
          const meta = event.metadata;
          const id = typeof meta?.id === 'string' ? meta.id : '';
          const name = typeof meta?.name === 'string' ? meta.name : '';
          const identity = JSON.stringify([event.request_id, event.runtime_session_id, id]);
          if (meta?.kernel_event === 'tool_call' && id && !milestoneWrites.has(identity)) {
            const args = meta.arguments as Record<string, unknown> | undefined;
            milestoneWrites.set(identity,
              ['write_file', 'edit_file', 'office_create', 'office_edit'].includes(name) && typeof args?.path === 'string'
                ? { name, path: args.path } : null);
          } else if (meta?.kernel_event === 'tool_result' && id) {
            const write = milestoneWrites.get(identity);
            milestoneWrites.set(identity, null);
            if (write?.name === name && meta.isError === false) {
              const { applyMilestoneEvidence } = await import('./milestone-evidence');
              await applyMilestoneEvidence(userId, input.requestId, { files: [write.path] });
            }
          }
        }
        if (kstarObserver) {
          const kernelEvent = event.metadata?.kernel_event;
          const toolId = typeof event.metadata?.id === 'string' ? event.metadata.id : '';
          try {
            const toolName = typeof event.metadata?.name === 'string' ? event.metadata.name : undefined;
            if (kernelEvent === 'tool_call' && toolId) {
              await kstarObserver.observeToolCall({ id: toolId, ...(toolName ? { name: toolName } : {}) });
            } else if (kernelEvent === 'tool_result' && toolId) {
              await kstarObserver.observeToolResult({
                id: toolId,
                ...(toolName ? { name: toolName } : {}),
                isError: event.metadata?.isError === true,
                ...(isToolExecutionUnconfirmed(event.metadata?.execution) ? { execution: event.metadata.execution } : {}),
              });
            } else if (kernelEvent === 'kstar_forecast'
              && event.request_id === task.requestId && event.runtime_session_id === task.runtimeSessionId
              && activeRuns.get(task.taskId) === controller && !controller.signal.aborted) {
              // The upstream sink has already persisted the PR snapshots. The
              // event/model's ids, counts and prose are never binding inputs.
              try {
                const { bindActionSnapshotsForTask } = await import('../kstar/action-snapshot-binding');
                await bindActionSnapshotsForTask(userId, {
                  taskId: task.taskId, requestId: task.requestId, runtimeSessionId: task.runtimeSessionId,
                  expectedInstanceId: kstarObserver.instance.instanceId,
                });
              } catch {
                // Missing/foreign/unwritable forecast references mean unknown
                // learning evidence. Actual observations and the terminal host
                // acceptance gate retain their existing authority.
                log.warn('kstar snapshot references unavailable', { taskId: task.taskId });
              }
            }
          } catch (error) {
            const code = (error as { code?: string }).code;
            if (code === 'OBSERVATION_WRITE_FAILED' || code === 'INSTANCE_BINDING_FAILED') {
              // A fact/binding that cannot be persisted must stop NEW side effects.
              log.warn('kstar durable state unavailable; stopping the run', { taskId: task.taskId, code });
              controller.abort();
            } else {
              log.warn('kstar observation skipped', { taskId: task.taskId, error: logErrorRef(error) });
            }
          }
        }
        let mappedEvent = event;
        // FK-12: the model's final answer is an input. When the host supplied
        // acceptance criteria, grade them against the observation ledger before
        // the terminal state is committed.
        if (task.executionRoute === 'joint-v1' && event.type === 'result') {
          try {
            const { evaluateRunTerminalGate } = await import('../kstar/execution-terminal-gate');
            const gate = await evaluateRunTerminalGate({
              userId,
              requestId: input.requestId,
              runId: executionRunIdForRequest(input.requestId),
              runtimeSessionId: task.runtimeSessionId,
              taskId: task.taskId,
              expectedInstanceId: kstarObserver?.instance.instanceId,
              cancelAccepted: controller.signal.aborted,
            });
            if (gate?.override) {
              mappedEvent = {
                ...event,
                type: 'error',
                status: 'failed',
                error: gate.override.error,
                metadata: { ...(event.metadata || {}), code: gate.override.code },
              } as typeof event;
            }
          } catch (error) {
            // The gate could not run: continuing with the original `completed`
            // event would report success without verifiable evidence. Fail
            // closed and let the task surface as a recoverable failure.
            log.warn('kstar terminal acceptance gate failed', {
              taskId: task.taskId,
              error: logErrorRef(error),
            });
            mappedEvent = {
              ...event,
              type: 'error',
              status: 'failed',
              error: 'The host acceptance gate could not evaluate this result.',
              metadata: { ...(event.metadata || {}), code: 'kstar_acceptance_gate_unavailable' },
            } as typeof event;
          }
        }
        current = await mapRuntimeEvent(
          userId,
          current,
          mappedEvent,
          projectTaskEvent,
          resultDeliveryStore,
          controller.signal,
          () => activeRuns.get(task.taskId) === controller,
        );
        if (terminal(current) || current.status === 'recoverable' || current.status === 'waiting_user') break;
      }
      // Historical READ compatibility: grade an already-frozen old prediction
      // against the host's observation ledger. New streams never freeze one.
      // The verdict is separate from task status (FK-12): it may be unknown
      // without changing the result; PR prose is not assertion-graded here.
      if (task.executionRoute === 'joint-v1') {
        try {
          const { readActiveExecutionInstance } = await import('../kstar/execution-instance-store');
          const { readInstanceObservations } = await import('../kstar/observation-service');
          const { evaluateFrozenForecastForRun } = await import('../kstar/prediction-store');
          const active = await readActiveExecutionInstance(userId, executionRunIdForRequest(input.requestId));
          if (active) {
            const observations = (await readInstanceObservations(userId, active.instance.instanceId)).observations;
            const evaluation = await evaluateFrozenForecastForRun(userId, {
              requestId: input.requestId,
              observations,
            });
            if (evaluation) {
              log.info('kstar forecast evaluated', {
                taskId: task.taskId,
                quality: evaluation.quality,
                met: evaluation.met,
                missed: evaluation.missed,
                unknown: evaluation.unknown,
              });
            }
          }
        } catch (error) {
          log.warn('kstar forecast evaluation failed', { taskId: task.taskId, error: logErrorRef(error) });
        }
      }
      // Completion already persisted the pending marker in the same task write.
      // Boot/manual recovery resumes this exact hook after a host exit; settled
      // held outcomes never become catch-up work when authorization changes.
      if (task.executionRoute === 'joint-v1') {
        try {
          const { reconcileProductionFormationCapture } = await import('../kstar/formation-recovery');
          await reconcileProductionFormationCapture(userId, task.taskId);
        } catch {
          log.warn('kstar formation recovery unavailable', { taskId: task.taskId });
        }
      }
      const latest = await readCogSeedTask(userId, task.taskId);
      // Terminal safety net: archive the transcript + corrected transcript from
      // the session's own write records when the model never declared them.
      // Declaration-only for minutes/actions (confirmation cannot be inferred
      // from a file), so this never bypasses the second gate.
      if (latest && latest.executionKind === 'cogseed-native'
        && (latest.status === 'completed' || latest.status === 'cancelled')) {
        void import('../meeting_kb_precipitate')
          .then(({ sweepRuntimeCorrectionArtifacts }) => (
            sweepRuntimeCorrectionArtifacts(userId, latest.runtimeSessionId, latest.conversationId)
          ))
          .catch((error) => log.warn('CogSeed correction artifact sweep failed', { error: logErrorRef(error) }));
      }
      if (activeRuns.get(task.taskId) === controller
        && latest && !terminal(latest) && latest.status !== 'recoverable' && latest.status !== 'waiting_user') {
        const errorCode = controller.signal.aborted && controller.signal.reason === 'runtime_restart'
          ? 'runtime_restart'
          : 'runtime_stream_ended';
        const recoverable = await markCogSeedTaskRecoverable(userId, task.taskId, errorCode);
        await projectTaskEventBestEffort(userId, recoverable, {
          eventId: `cogseed-event-recoverable-${task.taskId}`,
          type: 'task.recoverable',
          payload: { errorCode },
        }, projectTaskEvent);
      }
    } catch (error) {
      log.warn('CogSeed Runtime run failed', { taskId: task.taskId, error: logErrorRef(error) });
      const latest = await readCogSeedTask(userId, task.taskId);
      if (activeRuns.get(task.taskId) === controller
        && latest && !terminal(latest) && latest.status !== 'recoverable' && latest.status !== 'waiting_user') {
        const errorCode = controller.signal.aborted && controller.signal.reason === 'runtime_restart'
          ? 'runtime_restart'
          : classifyRuntimeFailure(error);
        try {
          const recoverable = await markCogSeedTaskRecoverable(userId, task.taskId, errorCode);
          await projectTaskEventBestEffort(userId, recoverable, {
            eventId: `cogseed-event-recoverable-${task.taskId}`,
            type: 'task.recoverable',
            payload: { errorCode },
          }, projectTaskEvent);
        } catch (recoveryError) {
          log.warn('CogSeed Runtime recovery transition failed', { error: logErrorRef(recoveryError) });
        }
      }
    } finally {
      if (activeRuns.get(task.taskId) === controller) activeRuns.delete(task.taskId);
    }
  }

  async function performLaunchTask(userId: string, initial: CogSeedTaskRecord, input: StartCogSeedTaskInput & { runtimeSessionId?: string }): Promise<CogSeedTaskRecord> {
    while (runtimeRestart) await runtimeRestart;
    const admission = await withCogSeedLaunchRecoveryOperation(userId, initial.taskId, async () => {
      const persisted = await readCogSeedTask(userId, initial.taskId);
      if (!persisted) throw new Error('CogSeed task not found');
      if (activeRuns.has(initial.taskId)) return { task: persisted };
      if (persisted.status !== initial.status) return { task: persisted };
      let task = persisted;
      if (task.status === 'planned') {
        task = await admitPlannedCogSeedTask(userId, task.taskId, {
          ...input,
          initialStatus: 'planned',
          spaceId: task.spaceId,
          worktreeName: task.worktreeName,
          runtimeWorkerId,
        });
      } else if (!task.runtimeWorkerId) {
        task = await updateCogSeedTask(userId, task.taskId, (current) => ({ ...current, runtimeWorkerId }));
      }
      if (task.status === 'created' || task.status === 'recoverable' || task.status === 'waiting_user') {
        task = await transitionCogSeedTask(userId, task.taskId, 'queued');
      }
      if (task.status !== 'queued') return { task };
      task = await transitionCogSeedTask(userId, task.taskId, 'running');
      const controller = new AbortController();
      activeRuns.set(task.taskId, controller);
      return { task, controller };
    });
    const { task, controller } = admission;
    if (controller) {
      await projectTaskEventBounded(userId, task, {
        eventId: `cogseed-event-started-${task.taskId}${task.lastResumeRequestId ? '-' + task.lastResumeRequestId : ''}`,
        type: 'task.started',
        payload: {},
      }, projectTaskEvent);
      const latest = await readCogSeedTask(userId, task.taskId);
      if (!latest) throw new Error('CogSeed task not found');
      if (latest.status !== 'running' || controller.signal.aborted) {
        if (latest.status === 'running' && controller.signal.aborted) {
          const recoverable = await markCogSeedTaskRecoverable(userId, task.taskId, 'runtime_launch_aborted');
          if (activeRuns.get(task.taskId) === controller) activeRuns.delete(task.taskId);
          return recoverable;
        }
        if (activeRuns.get(task.taskId) === controller) activeRuns.delete(task.taskId);
        return latest;
      }
      const runPromise = new Promise<void>((resolve) => {
        setImmediate(() => {
          void consumeRuntime(userId, latest, input, controller)
            .catch((error) => log.error('CogSeed Runtime consumer failed', { error: logErrorRef(error) }))
            .then(resolve);
        });
      });
      activeRunPromises.set(task.taskId, runPromise);
      const clearRun = () => {
        if (activeRunPromises.get(task.taskId) === runPromise) activeRunPromises.delete(task.taskId);
      };
      void runPromise.then(clearRun, clearRun);
      return latest;
    }
    return task;
  }

  function launchTask(userId: string, initial: CogSeedTaskRecord, input: StartCogSeedTaskInput & { runtimeSessionId?: string }): Promise<CogSeedTaskRecord> {
    const existing = launchClaims.get(initial.taskId);
    if (existing) return existing;
    const launch = Promise.resolve().then(() => performLaunchTask(userId, initial, input));
    launchClaims.set(initial.taskId, launch);
    const clearLaunch = () => {
      if (launchClaims.get(initial.taskId) === launch) launchClaims.delete(initial.taskId);
    };
    void launch.then(clearLaunch, clearLaunch);
    return launch;
  }

  async function cancelTask(
    userId: string,
    taskId: string,
    cancellationOptions: { ignoreReplacement?: boolean } = {},
  ): Promise<CogSeedTaskRecord> {
    const current = await readCogSeedTask(userId, taskId);
    if (current?.executionId && terminal(current)
      && (current.resultDeliveryState === 'pending' || current.resultDeliveryState === 'pending-recovery')) {
      const delivery = resultDeliveryClaims.get(`${userId}:${current.executionId}`);
      if (delivery) return delivery;
    }
    const claimKey = `${userId}:${taskId}`;
    const inFlight = cancellationClaims.get(claimKey);
    if (inFlight) return inFlight;
    // Register the single-flight before aborting: AbortSignal listeners run
    // synchronously and may re-enter cancellation for the same task.
    const cancellation = Promise.resolve().then(async () => {
      activeRuns.get(taskId)?.abort('user_cancelled');
      const outcome = await withCogSeedTaskOperation(userId, taskId, async () => {
        const task = await readCogSeedTask(userId, taskId);
        if (!task) throw new Error('CogSeed task not found');
        if (terminal(task)) return { task, cancelled: false as const };
        if (!cancellationOptions.ignoreReplacement) {
          const replacement = (await listCogSeedTasks(userId)).find((candidate) => (
            candidate.retryOfTaskId === taskId && candidate.status !== 'cancelled'
          ));
          if (replacement) throw new Error('CogSeed task replacement already started');
        }
        try {
          return {
            task: await transitionCogSeedTask(userId, taskId, 'cancelled', {}),
            cancelled: true as const,
          };
        } catch (error) {
          const latest = await readCogSeedTask(userId, taskId);
          if (!latest || !terminal(latest)) throw error;
          return { task: latest, cancelled: false as const };
        }
      });
      activeRuns.get(taskId)?.abort('user_cancelled');
      if (!outcome.cancelled) return outcome.task;
      projectTaskEventDetached(userId, outcome.task, {
        eventId: `cogseed-event-terminal-${taskId}`,
        type: 'task.cancelled',
        payload: {},
      }, projectTaskEvent);
      try { await options.cancelChildrenForParent?.(userId, taskId); }
      catch (error) { log.warn('CogSeed child cancellation cleanup failed', { error: logErrorRef(error) }); }
      return outcome.task;
    });
    cancellationClaims.set(claimKey, cancellation);
    const clear = () => {
      if (cancellationClaims.get(claimKey) === cancellation) cancellationClaims.delete(claimKey);
    };
    void cancellation.then(clear, clear);
    return cancellation;
  }

  async function cancelConversationTasksForDeletion(
    userId: string,
    conversationId: string,
    ignoreReplacement = false,
  ): Promise<{ cancelled: CogSeedTaskRecord[]; settled: Promise<void> }> {
    const active = (await listCogSeedTasks(userId)).filter((task) => (
      task.conversationId === conversationId && !terminal(task)
    ));
    const settling = active
      .map((task) => activeRunPromises.get(task.taskId))
      .filter((run): run is Promise<void> => !!run);
    const cancelled: CogSeedTaskRecord[] = [];
    // A source cannot be cancelled while a live replacement exists. Cancel
    // leaves/replacements first, then walk back toward their source/parent.
    // Each cancelTask acquires and releases its own Task lock; this loop never
    // nests one Task operation lock inside another.
    for (const task of cancellationOrder(active)) {
      cancelled.push(await cancelTask(userId, task.taskId, { ignoreReplacement }));
    }
    return {
      cancelled,
      settled: Promise.allSettled(settling).then(() => undefined),
    };
  }

  function reserveSourceOperation(
    userId: string,
    sourceTaskId: string,
    kind: 'replacement' | 'resume',
    requestId: string,
    requestFingerprint: string,
    operation: () => Promise<CogSeedTaskRecord>,
  ): Promise<CogSeedTaskRecord> {
    const key = `${userId}:${sourceTaskId}`;
    const inFlight = sourceOperationClaims.get(key);
    if (inFlight) {
      if (inFlight.requestId === requestId && inFlight.requestFingerprint === requestFingerprint) {
        return inFlight.promise;
      }
      if (inFlight.requestId === requestId) {
        return Promise.reject(new Error('CogSeed request ID payload conflict'));
      }
      return Promise.reject(new Error('CogSeed source task operation is already in progress'));
    }

    // Defer the operation by one microtask so the reservation is observable
    // before source reads or Conversation resolution can yield to a competitor.
    const reserved = Promise.resolve().then(operation);
    sourceOperationClaims.set(key, { kind, requestId, requestFingerprint, promise: reserved });
    const clear = () => {
      if (sourceOperationClaims.get(key)?.promise === reserved) sourceOperationClaims.delete(key);
    };
    void reserved.then(clear, clear);
    return reserved;
  }

  function performReplacementOperation(
    userId: string,
    sourceTaskId: string,
    requestId: string,
    operation: () => Promise<CogSeedTaskRecord>,
  ): Promise<CogSeedTaskRecord> {
    return withCogSeedTaskOperation(userId, sourceTaskId, async () => {
      const source = await readCogSeedTask(userId, sourceTaskId);
      if (!source) throw new Error('CogSeed task not found');
      if (source.status === 'completed' || source.status === 'cancelled') {
        throw new Error('CogSeed source task is not replaceable');
      }
      const prior = (await listCogSeedTasks(userId)).find((candidate) => (
        candidate.retryOfTaskId === sourceTaskId
        && candidate.requestId !== requestId
        && candidate.status !== 'cancelled'
      ));
      if (prior) throw new Error('CogSeed task already has a replacement');
      return operation();
    });
  }

  async function performStartTaskUnlocked(userId: string, input: StartCogSeedTaskInput): Promise<CogSeedTaskRecord> {
    // D10: the run route is resolved once, before the task record exists. A
    // conflicting/hold resolution never opens the new loop implicitly.
    const { resolveRunRoute } = await import('../kstar/legacy-bridge');
    const routeResolution = resolveRunRoute({
      runId: input.requestId,
      ...(input.executionRoute !== undefined ? { requestedRoute: input.executionRoute } : {}),
      entry: 'worker',
      sessionKind: 'mruntime',
    });
    const resolvedRoute = routeResolution.ok ? routeResolution.route : 'legacy';
    if (!routeResolution.ok) {
      log.warn('kstar run route held; starting on the legacy loop', {
        requestId: input.requestId,
        code: routeResolution.ok === false ? routeResolution.code : undefined,
      });
    }
    const created = await createCogSeedTask(userId, {
      ...input,
      executionRoute: resolvedRoute,
    });
    if (!created.created && (created.task.status !== 'created' || created.task.runtimeWorkerId)) return created.task;
    const capabilities = await resolveRuntimeCapabilities(userId, created.task.requestId, created.task.runtimeSessionId);
    const launchInput: StartCogSeedTaskInput & { runtimeSessionId?: string } = {
      ...input,
      ...(created.task.abilityAssetIds ? { abilityAssetIds: created.task.abilityAssetIds } : {}),
      ...(created.task.workingDir ? { workingDir: created.task.workingDir } : {}),
      // The persisted task owns the route; an initializing caller cannot reopen
      // a different loop for a task that already started one.
      ...(created.task.executionRoute ? { executionRoute: created.task.executionRoute } : {}),
      ...(created.task.acceptance ? { acceptance: created.task.acceptance } : {}),
      capabilities,
    };
    const conversationId = await resolveConversationIdForTask(userId, created.task, input);
    const ontologyGoal = await linkKstarTask(userId, conversationId, created.task.taskId);
    launchInput.context = await buildTaskExecutionContext(
      userId,
      created.task,
      launchInput,
      conversationId,
      ontologyGoal,
      launchInput.executionRoute === 'joint-v1',
    );
    return launchTask(userId, created.task, launchInput);
  }

  function performStartTask(userId: string, input: StartCogSeedTaskInput): Promise<CogSeedTaskRecord> {
    return withCogSeedUserLaunchRecoveryAdmission(userId, () => performStartTaskUnlocked(userId, input));
  }

  async function startTask(userId: string, input: StartCogSeedTaskInput): Promise<CogSeedTaskRecord> {
    const conversationId = await resolveInputConversationId(userId, input);
    return withTaskConversationAdmission(
      userId,
      conversationId,
      input.executionKind,
      () => performStartTask(userId, input),
    );
  }

  async function trackStart(start: () => Promise<CogSeedTaskRecord>): Promise<CogSeedTaskRecord> {
    pendingStarts += 1;
    try {
      return await start();
    } finally {
      pendingStarts -= 1;
    }
  }

  async function startPlannedTask(
    userId: string,
    taskId: string,
    input: StartCogSeedTaskInput,
  ): Promise<CogSeedTaskRecord> {
    const planned = await readCogSeedTask(userId, taskId);
    if (!planned) throw new Error('CogSeed task not found');
    if (planned.status !== 'planned') return planned;
    const capabilities = await resolveRuntimeCapabilities(userId, input.requestId, planned.runtimeSessionId);
    const launchInput: StartCogSeedTaskInput & { runtimeSessionId?: string } = {
      ...input,
      ...(planned.abilityAssetIds ? { abilityAssetIds: planned.abilityAssetIds } : {}),
      ...(input.workingDir || planned.workingDir ? { workingDir: input.workingDir || planned.workingDir } : {}),
      capabilities,
    };
    const conversationId = await resolveConversationIdForTask(userId, planned, launchInput);
    const ontologyGoal = await readKstarGoal(userId, conversationId);
    launchInput.context = await buildTaskExecutionContext(userId, planned, launchInput, conversationId, ontologyGoal);
    return withTaskConversationAdmission(
      userId,
      conversationId,
      launchInput.executionKind,
      () => withCogSeedUserLaunchRecoveryAdmission(userId, () => launchTask(userId, planned, launchInput)),
    );
  }

  async function retryTaskUnlocked(userId: string, taskId: string, requestId: string): Promise<CogSeedTaskRecord> {
    const operation = async (): Promise<CogSeedTaskRecord> => {
      const retried = await retryStoredCogSeedTask(userId, taskId, requestId);
      if (retried.executionKind === 'group-chat') throw new CogSeedGroupChatTaskAdmissionError(retried.taskId);
      if (retried.status !== 'created') return retried;
      const capabilities = await resolveRuntimeCapabilities(userId, retried.requestId, retried.runtimeSessionId);
      const retryInput: StartCogSeedTaskInput & { runtimeSessionId?: string } = {
        requestId,
        task: retried.task,
        ...(retried.agentId ? { agentId: retried.agentId } : {}),
        ...(retried.conversationId ? { conversationId: retried.conversationId } : {}),
        ...(retried.executionKind ? { executionKind: retried.executionKind } : {}),
        ...(retried.executionRoute ? { executionRoute: retried.executionRoute } : {}),
        ...(retried.acceptance ? { acceptance: retried.acceptance } : {}),
        ...(retried.milestones ? { milestones: retried.milestones } : {}),
        ...(retried.allowedSkillIds !== undefined ? { allowedSkillIds: retried.allowedSkillIds } : {}),
        ...(retried.skillVersionPins !== undefined ? { skillVersionPins: retried.skillVersionPins } : {}),
        ...(retried.localCli ? { localCli: retried.localCli } : {}),
        ...(retried.profileId ? { profileId: retried.profileId } : {}),
        ...(retried.abilityAssetIds ? { abilityAssetIds: retried.abilityAssetIds } : {}),
        ...(retried.workingDir ? { workingDir: retried.workingDir } : {}),
        capabilities,
      };
      const retryConversationId = await resolveConversationIdForTask(userId, retried, retryInput);
      const retryOntologyGoal = await readKstarGoal(userId, retryConversationId);
      retryInput.context = await buildTaskExecutionContext(
        userId,
        retried,
        retryInput,
        retryConversationId,
        retryOntologyGoal,
        retryInput.executionRoute === 'joint-v1',
      );
      return launchTask(userId, retried, retryInput);
    };
    return operation();
  }

  function retryTask(userId: string, taskId: string, requestId: string): Promise<CogSeedTaskRecord> {
    return withCogSeedUserLaunchRecoveryAdmission(
      userId,
      () => retryTaskUnlocked(userId, taskId, requestId),
    );
  }

  function recoverResultDelivery(
    userId: string,
    initial: CogSeedTaskRecord,
    allowInactiveExecutionRecovery = false,
  ): Promise<CogSeedTaskRecord> {
    if (!initial.executionId) return Promise.reject(new Error('CogSeed task result is not recoverable'));
    const claimKey = `${userId}:${initial.executionId}`;
    const inFlight = resultDeliveryClaims.get(claimKey);
    if (inFlight) return inFlight;
    const recovery = Promise.resolve().then(() => withCogSeedTaskOperation(
      userId,
      initial.taskId,
      async (): Promise<CogSeedTaskRecord> => {
        const task = await readCogSeedTask(userId, initial.taskId);
        if (!task) throw new Error('CogSeed task not found');
        if (task.resultDeliveryState === 'delivered') {
          if (!terminal(task)) throw new Error('CogSeed delivered result has no terminal task');
          try { await resultDeliveryStore.remove(userId, task.executionId!); }
          catch (error) { log.warn('CogSeed delivered-result cleanup failed', { error: logErrorRef(error) }); }
          return task;
        }
        if (task.resultDeliveryState === 'not-applicable' && terminal(task)) return task;
        if ((task.resultDeliveryState !== 'pending-recovery' && task.resultDeliveryState !== 'pending')
          || !task.executionId || !task.conversationId || !task.agentId || task.executionKind === 'group-chat') {
          throw new Error('CogSeed task result is not recoverable');
        }
        if (!terminal(task) && task.status !== 'recoverable'
          && (!allowInactiveExecutionRecovery || activeRuns.has(task.taskId))) {
          throw new Error('CogSeed task result cannot be delivered before execution is recoverable');
        }
        return task;
      },
    )).then(async (task) => {
      if (task.resultDeliveryState === 'delivered' || task.resultDeliveryState === 'not-applicable') return task;
      const outcome = await reconcileCogSeedExecutionResult(userId, task.executionId!, {
        store: resultDeliveryStore,
        projectTaskEvent,
        allowInactiveExecutionRecovery,
        isExecutionActive: (taskId) => activeRuns.has(taskId),
        leaseWaitMs: 1_000,
      });
      if (outcome.task && (outcome.status === 'delivered' || outcome.status === 'cleaned'
        || outcome.status === 'quarantined')) return outcome.task;
      if (outcome.status === 'lease-busy') throw new Error('CogSeed result delivery is already in progress');
      throw new Error(outcome.reason === 'projection-failed'
        ? 'CogSeed result writeback failed'
        : 'CogSeed pending result is unavailable');
    });
    resultDeliveryClaims.set(claimKey, recovery);
    const clearRecovery = () => {
      if (resultDeliveryClaims.get(claimKey) === recovery) resultDeliveryClaims.delete(claimKey);
    };
    void recovery.then(clearRecovery, clearRecovery);
    return recovery;
  }

  async function settleReplacementSource(
    userId: string,
    taskId: string,
  ): Promise<{ task: CogSeedTaskRecord; recoveredResult: boolean }> {
    const initial = await readCogSeedTask(userId, taskId);
    if (!initial) throw new Error('CogSeed task not found');
    const priorRun = activeRunPromises.get(taskId);
    if (priorRun) await priorRun;
    const settled = await readCogSeedTask(userId, taskId);
    if (!settled) throw new Error('CogSeed task not found');
    if (settled.executionId && await resultDeliveryStore.read(userId, settled.executionId)) {
      return {
        task: await recoverResultDelivery(userId, settled, true),
        recoveredResult: true,
      };
    }
    return { task: settled, recoveredResult: false };
  }

  return {
    async startCogSeedTask(userId, input) {
      watchUser(userId);
      if (!input.retryOfTaskId) return trackStart(() => startTask(userId, input));
      const requestFingerprint = cogSeedRequestFingerprint('create', input);
      return reserveSourceOperation(
        userId,
        input.retryOfTaskId,
        'replacement',
        input.requestId,
        requestFingerprint,
        async () => {
          const source = await settleReplacementSource(userId, input.retryOfTaskId!);
          if (source.recoveredResult) return source.task;
          const conversationId = await resolveInputConversationId(userId, input);
          return withTaskConversationAdmission(
            userId,
            conversationId,
            input.executionKind,
            () => performReplacementOperation(
              userId,
              input.retryOfTaskId!,
              input.requestId,
              () => performStartTask(userId, input),
            ),
          );
        },
      );
    },

    async startPlannedCogSeedTask(userId, taskId, input) {
      watchUser(userId);
      return trackStart(() => startPlannedTask(userId, taskId, input));
    },

    async retryCogSeedTask(userId, taskId, requestId) {
      watchUser(userId);
      const requestFingerprint = cogSeedRequestFingerprint('retry', { taskId });
      return reserveSourceOperation(
        userId,
        taskId,
        'replacement',
        requestId,
        requestFingerprint,
        async () => {
          const source = await settleReplacementSource(userId, taskId);
          if (source.recoveredResult) return source.task;
          return withTaskConversationAdmission(
            userId,
            source.task.conversationId,
            source.task.executionKind,
            () => performReplacementOperation(
              userId,
              taskId,
              requestId,
              () => retryTask(userId, taskId, requestId),
            ),
          );
        },
      );
    },

    async waitForTaskTurn(userId, taskId) {
      if (!await readCogSeedTask(userId, taskId)) throw new Error('CogSeed task not found');
      await activeRunPromises.get(taskId);
    },

    async resumeCogSeedTask(userId, taskId, input) {
      watchUser(userId);
      const continuation = input.continuation.trim();
      if (!continuation) throw new Error('CogSeed continuation is required');
      const requestFingerprint = cogSeedRequestFingerprint('resume', {
        taskId,
        groupChatRunId: input.groupChatRunId,
        continuation,
        profileId: input.profileId,
        context: input.context,
        attachments: input.attachments,
        workingDir: input.workingDir,
        coordinationId: input.coordinationId,
        parentTaskId: input.parentTaskId,
        coordinationDepth: input.coordinationDepth,
      });
      return reserveSourceOperation(
        userId,
        taskId,
        'resume',
        input.requestId,
        requestFingerprint,
        async () => {
          const current = await readCogSeedTask(userId, taskId);
          if (!current) throw new Error('CogSeed task not found');
          if (current.executionKind === 'group-chat') throw new CogSeedGroupChatTaskAdmissionError(current.taskId);
          if (current.lastResumeRequestId === input.requestId
            && current.lastResumeRequestFingerprint
            && current.lastResumeRequestFingerprint !== requestFingerprint) {
            throw new Error('CogSeed request ID payload conflict');
          }
          if (current.lastResumeRequestId === input.requestId && !['recoverable', 'waiting_user'].includes(current.status)) return current;
          if (current.status === 'completed' || current.status === 'cancelled') return current;
          if (!['recoverable', 'waiting_user'].includes(current.status)) throw new Error('CogSeed task is not resumable');

          // A live executor may have been externally marked recoverable while
          // it is still winding down. Never wait for that executor while
          // holding the Conversation or Task operation lock: its late terminal
          // callback needs the Task lock in order to settle.
          const priorRun = activeRunPromises.get(taskId);
          if (priorRun) await priorRun;
          const settled = await readCogSeedTask(userId, taskId);
          if (!settled) throw new Error('CogSeed task not found');
          if (settled.lastResumeRequestId === input.requestId
            && settled.lastResumeRequestFingerprint
            && settled.lastResumeRequestFingerprint !== requestFingerprint) {
            throw new Error('CogSeed request ID payload conflict');
          }
          if (settled.lastResumeRequestId === input.requestId && !['recoverable', 'waiting_user'].includes(settled.status)) return settled;
          if (settled.status === 'completed' || settled.status === 'cancelled') return settled;
          if (settled.executionId && await resultDeliveryStore.read(userId, settled.executionId)) {
            return recoverResultDelivery(userId, settled, true);
          }
          const performResume = async (): Promise<CogSeedTaskRecord> => {
            const latest = await readCogSeedTask(userId, taskId);
            if (!latest) throw new Error('CogSeed task not found');
            if (latest.lastResumeRequestId === input.requestId
              && latest.lastResumeRequestFingerprint
              && latest.lastResumeRequestFingerprint !== requestFingerprint) {
              throw new Error('CogSeed request ID payload conflict');
            }
            if (latest.lastResumeRequestId === input.requestId && !['recoverable', 'waiting_user'].includes(latest.status)) return latest;
            if (latest.status === 'completed' || latest.status === 'cancelled') return latest;
            if (!['recoverable', 'waiting_user'].includes(latest.status)) throw new Error('CogSeed task is not resumable');
            const replacement = (await listCogSeedTasks(userId)).find((candidate) => (
              candidate.retryOfTaskId === taskId && candidate.status !== 'cancelled'
            ));
            if (replacement) throw new Error('CogSeed task already has a replacement');
            const reserved = await updateCogSeedTask(userId, taskId, (task) => {
              if (!['recoverable', 'waiting_user'].includes(task.status)) throw new Error('CogSeed task is not resumable');
              if (task.lastResumeRequestId === input.requestId) {
                if (task.lastResumeRequestFingerprint && task.lastResumeRequestFingerprint !== requestFingerprint) {
                  throw new Error('CogSeed request ID payload conflict');
                }
                return task;
              }
              return { ...task, ...(input.groupChatRunId ? { groupChatRunId: input.groupChatRunId } : {}), lastResumeRequestId: input.requestId, lastResumeRequestFingerprint: requestFingerprint };
            });
            if (reserved.executionKind === 'group-chat') throw new CogSeedGroupChatTaskAdmissionError(reserved.taskId);
            const resumeInput: StartCogSeedTaskInput & { runtimeSessionId?: string } = {
              requestId: input.requestId,
              task: continuation,
              runtimeSessionId: reserved.runtimeSessionId,
              ...(reserved.agentId ? { agentId: reserved.agentId } : {}),
              ...(reserved.conversationId ? { conversationId: reserved.conversationId } : {}),
              ...(reserved.executionKind ? { executionKind: reserved.executionKind } : {}),
              ...(reserved.executionRoute ? { executionRoute: reserved.executionRoute } : {}),
              ...(reserved.acceptance ? { acceptance: reserved.acceptance } : {}),
              ...(reserved.allowedSkillIds !== undefined ? { allowedSkillIds: reserved.allowedSkillIds } : {}),
              ...(reserved.skillVersionPins !== undefined ? { skillVersionPins: reserved.skillVersionPins } : {}),
              ...(reserved.localCli ? { localCli: reserved.localCli } : {}),
              ...(reserved.abilityAssetIds ? { abilityAssetIds: reserved.abilityAssetIds } : {}),
              ...(input.profileId || reserved.profileId ? { profileId: input.profileId || reserved.profileId } : {}),
              ...(input.context ? { context: input.context } : {}),
              ...(input.attachments ? { attachments: input.attachments } : {}),
              ...(input.workingDir || reserved.workingDir ? { workingDir: input.workingDir || reserved.workingDir } : {}),
              capabilities: await resolveRuntimeCapabilities(userId, input.requestId, reserved.runtimeSessionId),
            };
            const conversationId = await resolveConversationIdForTask(userId, reserved, resumeInput);
            const ontologyGoal = await readKstarGoal(userId, conversationId);
            resumeInput.context = await buildTaskExecutionContext(
              userId,
              reserved,
              resumeInput,
              conversationId,
              ontologyGoal,
              resumeInput.executionRoute === 'joint-v1',
            );
            return launchTask(userId, reserved, resumeInput);
          };
          return withTaskConversationAdmission(
            userId,
            settled.conversationId,
            settled.executionKind,
            () => withCogSeedTaskOperation(userId, taskId, performResume),
          );
        },
      );
    },

    async retryCogSeedResultDelivery(userId, taskId) {
      watchUser(userId);
      const initial = await readCogSeedTask(userId, taskId);
      if (!initial) throw new Error('CogSeed task not found');
      return recoverResultDelivery(userId, initial);
    },

    async cancelCogSeedTask(userId, taskId) {
      watchUser(userId);
      return cancelTask(userId, taskId);
    },

    async cancelConversationTasks(userId, conversationId) {
      watchUser(userId);
      const cancellation = await cancelConversationTasksForDeletion(userId, conversationId, true);
      await cancellation.settled;
      return cancellation.cancelled;
    },

    async cancelConversationTasksForDeletion(userId, conversationId) {
      watchUser(userId);
      return cancelConversationTasksForDeletion(userId, conversationId, true);
    },

    async reconcileConversationResultDeliveries(userId, conversationId) {
      watchUser(userId);
      await reconcileCogSeedConversationResults(userId, conversationId, {
        store: resultDeliveryStore,
        projectTaskEvent,
        allowInactiveExecutionRecovery: true,
        isExecutionActive: (taskId) => activeRuns.has(taskId),
      });
    },

    async recoverOrphanedTasks(userId) {
      watchUser(userId);
      const inFlight = orphanRecoveryClaims.get(userId);
      if (inFlight) return inFlight;
      const recovery = (async (): Promise<CogSeedRecoveryReport> => {
        const recovered = await withCogSeedUserLaunchRecoveryAdmission(userId, async () => {
          const candidates = await listCogSeedTasks(userId);
          const records: CogSeedTaskRecord[] = [];
          for (const candidate of candidates) {
            const updated = await withCogSeedLaunchRecoveryOperation(userId, candidate.taskId, async () => {
              if (launchClaims.has(candidate.taskId) || activeRuns.has(candidate.taskId)) return null;
              const current = await readCogSeedTask(userId, candidate.taskId);
              // A settled interaction intentionally has no worker. Preserve
              // its confirmation state across application restarts.
              if (!current || (current.status !== 'created' && current.status !== 'queued'
                && current.status !== 'running')) return null;
              let recoverable: CogSeedTaskRecord;
              try {
                recoverable = await markCogSeedTaskRecoverable(userId, current.taskId, 'worker_restart');
              } catch (error) {
                const latest = await readCogSeedTask(userId, current.taskId);
                if (latest && terminal(latest)) return null;
                throw error;
              }
              await projectTaskEventBounded(userId, recoverable, {
                eventId: `cogseed-event-recovery-${recoverable.taskId}`,
                type: 'task.recoverable',
                payload: { errorCode: 'worker_restart' },
              }, projectTaskEvent);
              return recoverable;
            });
            if (updated) records.push(updated);
          }
          return records;
        });
        const collaborationRecovery = await recoverCogSeedCollaborationSteps(userId);
        const taskIds = recovered.map((task) => task.taskId);
        await writeJson(cogseedRecoveryStateFile(userId), {
          schemaVersion: 1,
          ownerId: userId,
          recoveredAt: nowIso(),
          recoveredTaskIds: taskIds,
        });
        const { reconcileProductionFormationCapture } = await import('../kstar/formation-recovery');
        for (const task of await listCogSeedTasks(userId)) {
          await reconcileProductionFormationCapture(userId, task.taskId);
        }
        return {
          recoveredCount: taskIds.length,
          workflowStepsReconciled: collaborationRecovery.reconciledCount,
          dispatchedCount: 0,
          taskIds,
        };
      })();
      orphanRecoveryClaims.set(userId, recovery);
      const clearRecovery = () => {
        if (orphanRecoveryClaims.get(userId) === recovery) orphanRecoveryClaims.delete(userId);
      };
      void recovery.then(clearRecovery, clearRecovery);
      return recovery;
    },

    async scanRuntimeHealth(userId) {
      watchUser(userId);
      runtimeHealthWatchdog?.start();
      return runtimeHealthWatchdog?.scanNow() ?? {
        scannedCount: 0,
        recoveredCount: 0,
        failedCount: 0,
        states: { active: 0, 'slow-but-alive': 0, stale: 0, orphaned: 0 },
      };
    },

    hasActiveWork() {
      return pendingStarts > 0 || sourceOperationClaims.size > 0 || activeRunPromises.size > 0;
    },

    async runtimeStatus() {
      return { backend: 'cogseed', activeTaskCount: activeRuns.size, activeTaskIds: Array.from(activeRuns.keys()) };
    },

    async restartRuntime() {
      if (runtimeRestart) {
        await runtimeRestart;
        return { restarted: true as const };
      }
      let releaseRestart!: () => void;
      runtimeRestart = new Promise<void>((resolve) => { releaseRestart = resolve; });
      try {
        const launching = [...launchClaims.values()];
        for (const signal of activeRuns.values()) signal.abort('runtime_restart');
        await Promise.allSettled(launching);
        for (const signal of activeRuns.values()) signal.abort('runtime_restart');
        await runtime.shutdown();
        await Promise.allSettled([...activeRunPromises.values()]);
      } finally {
        const restart = runtimeRestart;
        runtimeRestart = null;
        releaseRestart();
        await restart;
      }
      return { restarted: true as const };
    },

    shutdown() {
      if (runtimeShutdown) return runtimeShutdown;
      runtimeShutdown = (async () => {
        await runtimeHealthWatchdog?.shutdown();
        const launching = [...launchClaims.values()];
        for (const signal of activeRuns.values()) signal.abort('runtime_shutdown');
        await Promise.allSettled(launching);
        for (const signal of activeRuns.values()) signal.abort('runtime_shutdown');
        await runtime.shutdown();
        await Promise.allSettled([...activeRunPromises.values()]);
      })();
      return runtimeShutdown;
    },
  };
}


export const cogseedRuntimeController: CogSeedRuntimeController = (() => {
  let controller: CogSeedRuntimeController;
  controller = createCogSeedRuntimeController({
    runtimeHealthWatchdog: { autoStart: true },
    cancelChildrenForParent: async (userId, parentTaskId) => {
      const { createCogSeedCoordinator } = await import('./coordinator');
      const coordinator = createCogSeedCoordinator({
        startTask: (uid, input) => controller.startCogSeedTask(uid, input),
        cancelTask: (uid, taskId) => controller.cancelCogSeedTask(uid, taskId),
      });
      await coordinator.cancelChildrenForParent(userId, parentTaskId);
    },
  });
  return controller;
})();
