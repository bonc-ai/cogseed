import { isAttemptTerminal, canTransitionTask, STATUS_EVENT, needsLocalExecutor } from './task-status';
import { taskLearningMetadata, type TaskLearningMetadata } from './types';
import { isServiceGuestConversationId, resolveServiceExecutionContext, resolveServiceExecutionTask,
  serviceExecutionRuntimeContext, projectServiceExecutionEvent, bindServiceExecutionRunLease,
  assertServiceExecutionRunLease } from '../a2a/service-execution-context';
import { isToolExecutionUnconfirmed } from '../tool-execution-contract';
import {
  cogseedAgentRuntime,
  type CogSeedAgentRuntimeFacade,
  type CogSeedAgentRuntimeInput,
} from '../cogseed_runtime';
import { isRuntimeTerminalEvent, type RuntimeEventEnvelope } from '../cogseed_runtime/protocol';
import * as path from 'node:path';

import { genId12, nowIso, safeId, writeJson } from '../../storage';
import { createLogger } from '../../logger';
import { onBackgroundJobFinished } from '../background-job-settler';
import { logErrorRef } from '../../util/log-redact';
import { fileEditLock } from '../../util/locks';
import {
  createInstanceObserver,
  executionInstanceIdForRequest,
  executionRunIdForRequest,
  startContinuationInstance,
  startOrdinaryInstance,
  type InstanceObserver,
} from '../kstar/execution-instance-service';
import { readExecutionInstance } from '../kstar/execution-instance-store';
import { readInstanceObservations } from '../kstar/observation-service';
import { resetObservedToolResults, noteObservedToolResult } from './kstar-observation-barrier';
import { extractInvokedSkillIdFromToolCall } from '../cognition/harness/tool-wrapper';
import { finalizeCognitionAfterTurn } from '../cognition/harness/cognition-harness';
import { resolveInstalledSkillMeta } from '../cognition/harness/skill-bridge';
import { stageLibraryReferences } from './library-staging';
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
  readCogSeedTaskByRequestId,
  updateCogSeedTask,
} from './task-store';
import { CogSeedGroupChatTaskAdmissionError } from './followup-errors';
import { resolveRuntimeCapabilities } from './messaging-capability-policy';
import { resolveRuntimeToolPolicyForRun } from './runtime-tool-policy';
import {
  buildRuntimeLaunchAssets,
  buildRuntimeRulePointerContext,
  type RuntimeContextAssembly, type RuntimeRulePointerScope,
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
import { withAssistantLifecycleAdmission, withAssistantLifecycleAdmissions, assertAssistantLifecycleAvailable } from '../assistant_lifecycle/admission';
import { captureSessionAccountGuard } from '../session-account';
import { withCogSeedConversationAdmission } from './conversation-operation-guard';
import { resolveCogSeedSessionIdentity } from './actor-session-facade';
import { cogseedRecoveryStateFile } from './paths';
import { captureShellOutputAccount, isShellOutputAccountCurrent, type ShellOutputAccount, type ShellOutputSource } from './shell-output-replay';
import {
  CogSeedSteeringRegistry,
  steerContentDigest,
  steerError,
  type CogSeedSteerInput,
  type CogSeedSteerReceipt,
  type CogSeedSteerStatusReport,
} from './runtime-steering';
import { recoverCogSeedCollaborationSteps, recoverCogSeedTask, type CogSeedRecoveryReport } from './recovery';
import {
  createCogSeedRuntimeHealthWatchdog,
  type CogSeedExecutionProcessHealth,
  type CogSeedRuntimeHealthScanReport,
  type CogSeedRuntimeHealthWatchdogOptions,
} from './runtime-health-watchdog';

const log = createLogger('cogseed-backend:runtime-controller');

export interface StartCogSeedTaskInput extends TaskLearningMetadata {
  /** Host-only: reject an unrelated lineage under conversation admission. */
  requireFreshRoot?: boolean;
  /** Host-only admission, released after durable queued + event readback. */
  isCurrent?: () => boolean;
  onAccepted?: () => void;
  nativeFormMessageId?: string;
  groupChatSourceMessageId?: string;
  groupChatTurnId?: string;
  groupChatActorKind?: 'commander' | 'agent' | 'worker';
  requestId: string;
  task: string;
  /** Product Agent identity passed to Runtime tools; never use this as a model profile id. */
  agentId?: string;
  conversationId?: string;
  /** Space scope persisted on the task for isolation/analytics; never inferred from text. */
  spaceId?: string;
  executionKind?: 'cogseed-native' | 'local-cli';
  /** Host-pinned KSTAR execution loop for native Worker runs (defaults to
   * `joint-v1`; `local-cli` stays outside the Worker KSTAR loop). */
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
  /** Host-only binding. Generic chat text and renderer resume cannot release a browser wait. */
  browserWaitRequestId?: string;
  isCurrent?:()=>boolean;
  /** Host continuation distinct from the original result recovery action. */
  deferRetainedResultDelivery?: true;
  onAccepted?:()=>void;
  nativeFormMessageId?:string;
  requestId: string;
  groupChatRunId?: string;
  /** Host-owned message that triggered this turn. The task's original
   * learning source stays unchanged across continuations. */
  shellOutputSourceMessageId?: string;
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
  steerCogSeedTask(userId: string, taskId: string, input: CogSeedSteerInput): Promise<CogSeedSteerReceipt>;
  steerStatus(userId: string, taskId: string, requestIds?: readonly string[]): Promise<CogSeedSteerStatusReport>;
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
  /** Deterministic test barrier after resume reserves and before launch. */
  beforeResumeLaunch?: (input: { userId: string; taskId: string; requestId: string }) => Promise<void> | void;
}

function asRuntimeInput(
  input: StartCogSeedTaskInput & {
    runtimeSessionId?: string;
    capabilities?: string[];
    trace_id?: string;
    toolPolicy?: import('../cogseed_runtime/kernel/types').RuntimeToolPolicy;
    serviceExecution?: true;
    executionRoute?: 'legacy' | 'joint-v1';
  },
): CogSeedAgentRuntimeInput {
  return {
    task: input.task,
    request_id: input.requestId,
    ...(input.agentId ? { agent_id: input.agentId } : {}),
    ...(input.executionKind ? { execution_kind: input.executionKind } : {}),
    ...(input.executionRoute === 'joint-v1' ? { execution_route: 'joint-v1' as const } : {}),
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
    ...(input.serviceExecution ? { service_execution: true as const } : {}),
  };
}

/** Host-only source fence. Capture before the first await, preserving callers'
 * current-source proof and switch-away/switch-back account generation. */
function captureExecutionInput<T extends { isCurrent?: () => boolean }>(userId: string, input: T): T {
  const account = captureSessionAccountGuard(userId), prior = input.isCurrent;
  return { ...input, isCurrent: () => { account(); return !prior || prior(); } };
}

function terminal(task: CogSeedTaskRecord): boolean {
  return isAttemptTerminal(task.status);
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

type LegacyCutoverTaskRecord = CogSeedTaskRecord & {
  legacyCutoverNeedsInitialInstance?: boolean;
};

async function createRunInstanceObserver(
  userId: string,
  task: LegacyCutoverTaskRecord,
  requestId: string,
): Promise<InstanceObserver> {
  const isContinuation = requestId !== task.requestId;
  let instance: Awaited<ReturnType<typeof startOrdinaryInstance>>;
  if (isContinuation) {
    if (task.legacyCutoverNeedsInitialInstance) {
      const existingSource = await readExecutionInstance(userId, executionInstanceIdForRequest(task.requestId));
      if (!existingSource) {
        await startOrdinaryInstance(userId, {
          taskId: task.taskId,
          requestId: task.requestId,
          runtimeSessionId: task.runtimeSessionId,
          route: 'joint-v1',
          ...(task.acceptance ? { acceptance: task.acceptance } : {}),
        });
      }
    }
    instance = await startContinuationInstance(userId, {
      taskId: task.taskId,
      requestId,
      runtimeSessionId: task.runtimeSessionId,
    });
  } else {
    instance = await startOrdinaryInstance(userId, {
      taskId: task.taskId,
      requestId,
      runtimeSessionId: task.runtimeSessionId,
      route: 'joint-v1',
      ...(task.acceptance ? { acceptance: task.acceptance } : {}),
    });
  }
  const previous = instance.continuation
    ? (await readInstanceObservations(userId, instance.instanceId)).observations
    : [];
  const startSequence = previous.reduce((max, observation) => Math.max(max, observation.sequence), 0);
  return createInstanceObserver(userId, instance, { startSequence });
}

function resolveTaskExecutionRoute(
  requestedRoute: unknown,
  options: { isLocalCli: boolean; persistedRoute?: unknown; allowLegacyPersisted?: boolean },
): 'legacy' | 'joint-v1' {
  if (options.isLocalCli) {
    if (requestedRoute !== undefined && requestedRoute !== 'legacy') {
      throw Object.assign(new Error(`Invalid executionRoute for local-cli task: ${String(requestedRoute)}`), {
        code: 'E_RUNTIME_INVALID_REQUEST',
      });
    }
    return 'legacy';
  }
  if (requestedRoute !== undefined && requestedRoute !== 'joint-v1') {
    throw Object.assign(new Error(`Invalid executionRoute: ${String(requestedRoute)}; only joint-v1 is supported`), {
      code: 'E_RUNTIME_INVALID_REQUEST',
    });
  }
  if (options.persistedRoute !== undefined) {
    if (options.persistedRoute === 'joint-v1') return 'joint-v1';
    if (options.persistedRoute === 'legacy') {
      return options.allowLegacyPersisted ? 'joint-v1' : 'legacy';
    }
    throw Object.assign(new Error(`Invalid persisted executionRoute: ${String(options.persistedRoute)}`), {
      code: 'E_RUNTIME_INVALID_REQUEST',
    });
  }
  return 'joint-v1';
}

// Per-launch host callback only: a Symbol is never serialized into Runtime
// context, task storage or caller/model schemas. No authorization is cached.
const refreshNativeRulePointers = Symbol('refreshNativeRulePointers');
const contextDelivery = Symbol('contextDelivery');
type NativePointerLaunchInput = StartCogSeedTaskInput & {
  [refreshNativeRulePointers]?: () => Promise<void>;
  [contextDelivery]?: Awaited<ReturnType<typeof buildRuntimeLaunchAssets>>['delivery'];
};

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
  const service = await resolveServiceExecutionTask(userId, task);
  if (service) return serviceExecutionRuntimeContext(service, userId);
  const context = [...(input.context ?? [])];
  const { items, childTask, receptionTask, delivery } = await buildRuntimeLaunchAssets(
    userId, task, input.task, conversationId, ontologyGoal, deferKstarContext,
  );
  context.push(...items);
  if (conversationId && !childTask && !receptionTask && deferKstarContext
    && task.executionKind === 'cogseed-native' && task.executionRoute === 'joint-v1') {
    const account = captureSessionAccountGuard(userId);
    const assertCurrent = () => { account(); if (input.isCurrent && !input.isCurrent()) throw new Error('native admission changed'); };
    const resolveScope = async (): Promise<RuntimeRulePointerScope | undefined> => {
      assertCurrent();
      const { deriveRuntimeTaskScope } = await import('./cognition-query-host-adapter');
      const derived = await deriveRuntimeTaskScope({ userId, requestId: input.requestId,
        runtimeSessionId: task.runtimeSessionId, readOnlyRoots: [], writableRoots: [] });
      assertCurrent();
      if ('error' in derived || derived.taskId !== task.taskId || derived.agentId !== task.agentId
        || derived.conversationId !== conversationId || derived.childTask || derived.resolvedWorkspaceId === undefined) return undefined;
      const reception = await (await import('./runtime-tool-policy'))
        .isA2AReceptionRequest(userId, input.requestId, task.runtimeSessionId).catch(() => true);
      assertCurrent();
      if (reception) return undefined;
      return { agentId: derived.agentId, workspaceId: derived.workspaceId, projectId: derived.projectId,
        resolvedWorkspaceId: derived.resolvedWorkspaceId, conversationKind: derived.conversationKind,
        taskText: input.task, purpose: ontologyGoal || input.task };
    };
    const sameScope = (left: Awaited<ReturnType<typeof resolveScope>>, right: Awaited<ReturnType<typeof resolveScope>>) =>
      !!left && !!right && left.agentId === right.agentId && left.workspaceId === right.workspaceId
      && left.resolvedWorkspaceId === right.resolvedWorkspaceId && left.projectId === right.projectId
      && left.conversationKind === right.conversationKind;
    const scope = await resolveScope();
    if (scope) {
      let selection: Awaited<ReturnType<typeof buildRuntimeRulePointerContext>> | undefined;
      try { selection = await buildRuntimeRulePointerContext(userId, conversationId, input.task, scope, task.allowedSkillIds); }
      catch (error) { log.warn('native rule pointer context unavailable', { error: logErrorRef(error) }); }
      assertCurrent(); // account invalidation is dispatch failure, never omission
      const baseLength = context.length, baselineChecks = delivery.checks.length;
      const unavailable = (): import('../cogseed_runtime/protocol').RuntimeContextItem[] => [{ type: 'text',
        label: 'Stored rule pointers',
        content: 'Stored rule pointer coverage is unavailable. Do not infer absence or claim a complete rule check. Use ontology_task_query only within the current task scope; no rule was read or applied by this projection.' }];
      const refresh = async () => {
        assertCurrent();
        const before = await resolveScope();
        let block: RuntimeContextAssembly = { items: selection ? [] : unavailable() };
        if (selection && sameScope(scope, before)) {
          try { block = await selection.refresh(); }
          catch (error) { block = { items: unavailable() }; log.warn('native rule pointer admission unavailable', { error: logErrorRef(error) }); }
        }
        assertCurrent();
        const after = await resolveScope();
        assertCurrent();
        if (!sameScope(scope, after)) block = { items: [] };
        // Replace the pointer tail and its proof together, preserving caller context.
        delivery.checks.splice(baselineChecks, delivery.checks.length - baselineChecks, ...(block.assertCurrent ? [block.assertCurrent] : []));
        context.splice(baseLength, context.length - baseLength, ...block.items);
      };
      await refresh();
      Object.defineProperty(input, refreshNativeRulePointers, { value: refresh, configurable: true });
    }
  }
  // Enumerable across performLaunchTask's host copy, excluded from asRuntimeInput.
  (input as NativePointerLaunchInput)[contextDelivery] = delivery;
  return context.length ? context : undefined;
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
      ...taskLearningMetadata(task),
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
): Promise<void> {
  return projectTaskEventBounded(userId, task, event, projectTaskEvent)
    .then(() => undefined)
    .catch((error) => {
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
  event={...event,payload:{...event.payload,...(task.lastResumeRequestId?{continuationRequestId:task.lastResumeRequestId}:{})}};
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
  shellOutputAccount: ShellOutputAccount,
  shellOutputSource?: ShellOutputSource,
): Promise<CogSeedTaskRecord> {
  const latest = await readCogSeedTask(userId, task.taskId);
  if (!isCurrentRun() || latest?.status === 'recoverable') return latest ?? task;
  if (latest && terminal(latest)) return latest;
  if (event.type === 'event' && event.event?.stream === 'tool-output') {
    const output = event.event.data as { id?: unknown; stream?: unknown; text?: unknown; truncated?: unknown } | undefined;
    if (!signal.aborted && latest?.status === 'running' && latest.conversationId && latest.agentId
      && !isServiceGuestConversationId(latest.conversationId) && typeof output?.id === 'string'
      && (output.stream === 'stdout' || output.stream === 'stderr') && typeof output.text === 'string') {
      const { emitBackendToolOutput } = await import('../group_chat/bus');
      const suffix = latest.lastResumeRequestId ? `-${latest.lastResumeRequestId}` : '';
      if (isCurrentRun() && !signal.aborted && isShellOutputAccountCurrent(userId, shellOutputAccount)) emitBackendToolOutput(userId, {
        type: 'tool.output', cid: latest.conversationId, actor: latest.agentId,
        turn_id: `${latest.executionId || latest.taskId}${suffix}`, id: output.id.slice(0, 160),
        stream: output.stream, text: output.text.slice(0, 8192),
      }, shellOutputSource ? {
        ...shellOutputSource, account: shellOutputAccount,
        truncated: output.truncated === true || output.text.length > 8192,
      } : undefined);
    }
    return latest ?? task;
  }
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
    const { updateCogSeedTaskWithEvent } = await import('./task-store');
    const promotedTask = await updateCogSeedTaskWithEvent(userId, task.taskId, current => {
      // A cancellation or a retry may have won the file lock after our read.
      if (!isCurrentRun() || signal.aborted || current.executionId !== task.executionId
        || current.lastResumeRequestId !== task.lastResumeRequestId
        || !canTransitionTask(current.status, 'background')) return current;
      return { ...current, status: 'background', updatedAt: nowIso(), ...(jobId ? { backgroundJobId: jobId } : {}) };
    }, { type: STATUS_EVENT.background, payload: {} });
    if (promotedTask.status !== 'background' || !isCurrentRun()) return promotedTask;
    await projectTaskEventBestEffort(userId, promotedTask, {
      eventId: `cogseed-event-background-${task.taskId}`,
      type: STATUS_EVENT.background,
      payload: {},
    }, projectTaskEvent);
    return promotedTask;
  }
  if (event.type === 'result' && event.status === 'completed') {
    const { extractActorResultFromFinal, extractPlanInteractionFromFinal, extractFormFromFinal } = await import('../group_chat/router');
    const actorResult = extractActorResultFromFinal(String(event.text || ''));
    const interaction = extractPlanInteractionFromFinal(actorResult.cleanText);
    const parsedForm = extractFormFromFinal(interaction.cleanText, task.agentId);
    if (parsedForm.error) {
      return finishRuntimeTask(userId, latest ?? task, 'failed', { errorCode: parsedForm.error }, {
        eventId: `cogseed-event-terminal-${task.taskId}${task.lastResumeRequestId ? '-' + task.lastResumeRequestId : ''}`,
        type: 'task.failed', payload: { code: parsedForm.error, error: parsedForm.error },
      }, projectTaskEvent, resultDeliveryStore, isCurrentRun);
    }
    if (parsedForm.form && parsedForm.form.agent_id === task.agentId && task.executionKind === 'cogseed-native'
      && task.conversationId && task.groupChatRunId && task.groupChatSourceMessageId) {
      const { makeDirectNativeFormWait } = await import('./native-form-record');
      const { updateCogSeedTaskWithEvent } = await import('./task-store');
      const wait = makeDirectNativeFormWait(latest ?? task, parsedForm.form.fields, parsedForm.cleanText);
      const waiting = await updateCogSeedTaskWithEvent(userId, task.taskId, current => {
        if (current.status !== 'running' || current.executionId !== wait.executionId
          || (current.lastResumeRequestId || current.requestId) !== wait.requestId) throw new Error('native form turn changed');
        return { ...current, status: 'waiting_user', nativeFormWait: wait, updatedAt: nowIso() };
      }, { type: 'task.waiting_user', payload: { nativeFormMessageId: wait.messageId, ...(task.lastResumeRequestId ? {continuationRequestId:task.lastResumeRequestId} : {}) } });
      await projectTaskEventBestEffort(userId, waiting, {
        eventId: `native-form-wait-${wait.messageId}`, type: 'task.waiting_user',
        payload: { nativeFormMessageId: wait.messageId, text: wait.cleanText },
      }, projectTaskEvent);
      return waiting;
    }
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
    if (!isServiceGuestConversationId(finished.conversationId)
      && (!finished.executionKind || finished.executionKind === 'cogseed-native') && finished.status === 'completed') {
      try {
        const { checkPersistedRuntimeCognitionOutput } = await import('../cognition/cognition-output-check');
        await checkPersistedRuntimeCognitionOutput(userId, finished.taskId, signal);
      } catch { log.warn('Runtime terminal text check unavailable; completed task preserved'); }
      try {
        const [{ readRuntimeResultContent }, { finalizeOntologyUsageCitations }] = await Promise.all([
          import('../cognition/runtime-result-content'),
          import('../cognition/ontology-shared/usage-receipt'),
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
          import('../cognition/runtime-result-content'),
          import('../cognition/ontology-shared/usage-receipt'),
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
    if (failureCode === 'transcript_confirmation_required' || failureCode === 'browser_verification_required') {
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

interface ExecutionHandles {
  activeRuns: Map<string, AbortController>;
  steering: CogSeedSteeringRegistry;
  localCliAdapter: () => Promise<CogSeedLocalCliExecutionAdapter>;
  projectTaskEvent: NonNullable<CogSeedRuntimeControllerOptions['projectTaskEvent']>;
}

function createControllerWatchdog({
  options, launchClaims, activeRunPromises, activeRuns, steering, localCliAdapter, projectTaskEvent,
}: ExecutionHandles & {
  options: Pick<CogSeedRuntimeControllerOptions, 'runtimeHealthWatchdog'>;
  launchClaims: ReadonlyMap<string, Promise<CogSeedTaskRecord>>;
  activeRunPromises: Map<string, Promise<void>>;
}) {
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
      if (!current || !needsLocalExecutor(current)) return false;
      const processHealth = await probeTaskProcess(userId, current);
      if (processHealth !== 'missing' && processHealth !== 'invalid') return false;

      const owner = activeRuns.get(candidate.taskId);
      if (owner) {
        owner.abort('runtime_watchdog_process_lost');
        if (activeRuns.get(candidate.taskId) === owner) {
          activeRuns.delete(candidate.taskId);
          steering.finish(candidate.taskId);
        }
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
  return runtimeHealthWatchdog;
}

/** Start the iterator while admission is held, then release before awaiting
 * its first event. Creating an async generator alone does not start Runtime. */
async function* admittedRuntimeEvents(
  userId: string, task: CogSeedTaskRecord, input: StartCogSeedTaskInput,
  controller: AbortController, create: () => AsyncIterable<RuntimeEventEnvelope>,
): AsyncGenerator<RuntimeEventEnvelope> {
  const { iterator, first } = await withAssistantLifecycleAdmission(userId, task.agentId, () =>
    withCogSeedTaskOperation(userId, task.taskId, async () => {
      if (input.isCurrent && !input.isCurrent()) throw new Error('native admission changed');
      const persisted = await readCogSeedTask(userId, task.taskId);
      if (!persisted || persisted.status !== 'running' || persisted.agentId !== task.agentId
        || persisted.runtimeSessionId !== task.runtimeSessionId || persisted.executionId !== task.executionId
        || (persisted.lastResumeRequestId || persisted.requestId) !== input.requestId
        || controller.signal.aborted) throw new Error('runtime source changed before start');
      // The task read is an async boundary: reuse the captured source/account
      // fence after it, immediately before the synchronous transport kickoff.
      if (input.isCurrent && !input.isCurrent()) throw new Error('native admission changed');
      // The pointer-only host tail must survive current source/scope checks
      // at the real transport boundary, not just while context was assembled.
      const refreshPointers = (input as NativePointerLaunchInput)[refreshNativeRulePointers];
      if (refreshPointers) {
        await refreshPointers();
        if (input.isCurrent && !input.isCurrent()) throw new Error('native admission changed');
      }
      for (const check of (input as NativePointerLaunchInput)[contextDelivery]?.checks ?? []) check();
      // Do not await next(): model/tool/executor waits stay outside admission.
      const iterator = create()[Symbol.asyncIterator]();
      return { iterator, first: iterator.next() };
    }),
  );
  try {
    let event = await first;
    while (!event.done) {
      yield event.value;
      event = await iterator.next();
    }
  } finally {
    await iterator.return?.();
  }
}

type LaunchInput = StartCogSeedTaskInput & { runtimeSessionId?: string; shellOutputSource?: ShellOutputSource };

/** The consumer may settle its own run only. Start, cancellation and restart
 * claims remain exclusively with the controller. */
function createRuntimeConsumer({
  runtime, activeRuns, steering, localCliAdapter, projectTaskEvent, resultDeliveryStore,
}: ExecutionHandles & { runtime: CogSeedAgentRuntimeFacade; resultDeliveryStore: CogSeedResultDeliveryStore }) {
  return async function consumeRuntime(
    userId: string,
    task: CogSeedTaskRecord,
    input: LaunchInput,
    controller: AbortController,
    shellOutputAccount: ShellOutputAccount,
    preparePlannedContext = false,
    kstarObserver: InstanceObserver | null = null,
  ): Promise<void> {
    let current = task;
    const runStartedAtMs = Date.now();
    const workerSkills = new Map<string, import('../kstar/envelope-types').BotKstarInvokedSkillReceipt>();
    const workerProducedFiles = new Set<string>();
    let botKstarHarness: import('../kstar/bot-kstar-harness').BotKstarHarness | undefined;
    let botKstarHarnessClosed = false;
    let isServiceExecution = false;
    let recordedSkillUsage = false;
    const recordWorkerSkillUsage = async (status: string): Promise<void> => {
      if (recordedSkillUsage || workerSkills.size === 0) return;
      if (isServiceExecution || isServiceGuestConversationId(current.conversationId)) return;
      if (
        task.task_learning_deny_refs?.length
        || task.task_learning_unresolved
        || current.task_learning_deny_refs?.length
        || current.task_learning_unresolved
      ) return;
      if (status === 'waiting_user' || status === 'waiting_input') return;
      const outcome: 'succeeded' | 'failed' | 'cancelled' =
        status === 'completed'
          ? 'succeeded'
          : (status === 'cancelled' || status === 'aborted')
            ? 'cancelled'
            : 'failed';
      recordedSkillUsage = true;
      const versions = new Map<string, string>();
      for (const { skillId: rawSkillId, version } of workerSkills.values()) {
        // A run_skill snapshot is authoritative even if the live install was replaced or removed.
        if (version) {
          versions.set(`skill-${rawSkillId}`, version);
          continue;
        }
        const strippedColon = rawSkillId.trim().replace(/^skill:/i, '');
        if (!strippedColon || !safeId(strippedColon)) continue;
        const meta = resolveInstalledSkillMeta(
          userId,
          strippedColon,
          ...(current.agentId ? [{ agentId: current.agentId }] : []),
        );
        const skillId = meta?.skillId
          ?? (/^skill-/i.test(strippedColon) && strippedColon.length > 6 ? strippedColon.slice(6) : strippedColon);
        if (!skillId || !safeId(skillId)) continue;
        const assetId = `skill-${skillId}`;
        if (!versions.has(assetId)) versions.set(assetId, meta?.version || '1');
      }
      if (!versions.size) return;
      try {
        const { recordRecallUsage } = await import('../cognition/usage-service');
        const results = await Promise.allSettled(
          Array.from(versions, ([assetId, assetVersion]) => recordRecallUsage(userId, {
            assetId,
            assetVersion,
            taskRunId: task.taskId,
            outcome,
            boundary: 'real',
            ...(current.spaceId ? { workspaceId: current.spaceId } : {}),
          })),
        );
        const failed = results.filter((result) => result.status === 'rejected').length;
        if (failed > 0) {
          log.warn('worker skill usage persistence partially failed', {
            taskId: task.taskId,
            failed,
            total: results.length,
          });
        }
      } catch (error) {
        log.warn('worker skill usage persistence failed', {
          taskId: task.taskId,
          error: logErrorRef(error),
        });
      }
    };
    try {
      // Acceptance and the deferred consumer are separate boundaries. A gate
      // may close after start returns; reject through the original recovery
      // and active-run cleanup instead of starting the transport.
      await withAssistantLifecycleAdmission(userId, task.agentId, async () => {
        if (input.isCurrent && !input.isCurrent()) throw new Error('native admission changed');
        const persisted = await readCogSeedTask(userId, task.taskId);
        if (!persisted || persisted.agentId !== task.agentId || persisted.status !== 'running'
          || controller.signal.aborted) throw new Error('runtime launch is no longer current');
      });
      // Planned roots gain their real active session binding only at admission.
      // Assemble here under the existing consumer failure/cleanup path, using
      // the same strict host scope resolver and transport refresh as direct runs.
      if (preparePlannedContext) {
        const conversationId = await resolveConversationIdForTask(userId, task, input);
        input.context = await buildTaskExecutionContext(userId, task, input, conversationId, '', true);
      }
      if (isServiceGuestConversationId(task.conversationId)) assertServiceExecutionRunLease(userId, task);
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
      const service = await resolveServiceExecutionTask(userId, task, () => {
        if (input.isCurrent && !input.isCurrent()) throw new Error('native admission changed');
        assertServiceExecutionRunLease(userId, task);
      });
      isServiceExecution = Boolean(service);
      if (service) {
        if (input.workingDir && input.workingDir !== service.grant.execution.workspaceRoot) throw new Error('service_execution_workspace_mismatch');
        input = { ...input, workingDir: service.grant.execution.workspaceRoot,
          context: await serviceExecutionRuntimeContext(service, userId), attachments: [], allowedSkillIds: [], skillVersionPins: [],
          abilityAssetIds: [], capabilities: [], executionRoute: 'legacy', acceptance: [], milestones: [] };
        service.assertCurrent();
      }
      const runWorkingDir = input.workingDir ?? task.workingDir;
      const runtimeAllowedRoots = service ? [service.grant.execution.workspaceRoot] : [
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
      const cliAdapter = task.executionKind === 'local-cli' ? await localCliAdapter() : undefined;
      const preparedRuntimeInput = cliAdapter ? undefined : asRuntimeInput({
        ...input,
        // Task creation filters disabled skills and resolves immutable versions. A launch
        // (including a planned run) must use the same grants and pins as host preflight.
        ...(!service ? { allowedSkillIds: task.allowedSkillIds, skillVersionPins: task.skillVersionPins } : {}),
        task: service ? input.task : stageLibraryReferences(
          userId, input.task, runWorkingDir).task,
        runtimeSessionId: task.runtimeSessionId,
        ...(task.traceId ? { trace_id: task.traceId } : {}),
        toolPolicy: await resolveRuntimeToolPolicyForRun(userId, task.conversationId, runWorkingDir),
        ...(service ? { serviceExecution: true as const } : {}),
      });
      const delivery = (input as NativePointerLaunchInput)[contextDelivery];
      const beforeDispatch = () => {
        if (input.isCurrent && !input.isCurrent()) throw new Error('native admission changed');
        for (const check of delivery?.checks ?? []) check();
      };
      const createStream = () => cliAdapter
        ? cliAdapter.run({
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
          }, { signal: controller.signal, beforeDispatch })
        : runtime.run(userId, preparedRuntimeInput!, {
            beforeDispatch,
            signal: controller.signal,
            ...(runtimeAllowedRoots.length ? { allowedRoots: runtimeAllowedRoots } : {}),
          });
      service?.assertCurrent();
      // joint-v1: the host owns the run's execution instance and its
      // append-only observation log. A legacy run keeps exactly today's
      // behaviour and writes none of this.
      if (!kstarObserver && task.executionRoute === 'joint-v1') {
        try {
          kstarObserver = await createRunInstanceObserver(userId, task as LegacyCutoverTaskRecord, input.requestId);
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
      resetObservedToolResults(input.requestId);
      const milestoneWrites = new Map<string, { name: string; path: string } | null>();
      const workerSkillCalls = new Map<string, { skillId: string; script?: string; argsSummary?: string; startedAt: number }>();
      const workerToolNames = new Map<string, string>();
      const workerWritePaths = new Map<string, string[]>();
      try {
        const { createBotKstarHarness } = await import('../kstar/bot-kstar-harness');
        let isRoutineConversation = false;
        if (task.conversationId) {
          const conv = await (await import('../chats')).getConversation(userId, task.conversationId).catch(() => null);
          isRoutineConversation = Boolean(conv?.origin_auto_task_id);
        }
        const learningDenied = Boolean(
          service
          || task.task_learning_deny_refs?.length
          || task.task_learning_unresolved
          || isServiceGuestConversationId(task.conversationId),
        );
        botKstarHarness = createBotKstarHarness({
          userId,
          envelopeId: task.taskId,
          ...(task.agentId ? { botId: task.agentId } : {}),
          ...(task.spaceId ? { spaceId: task.spaceId } : {}),
          ...(task.conversationId ? { conversationId: task.conversationId } : {}),
          cogseedTaskId: task.taskId,
          ...(task.groupChatRunId ? { rootRunId: task.groupChatRunId } : {}),
          ...(task.parentTaskId ? { parentEnvelopeId: task.parentTaskId } : {}),
          engineTrack: task.executionKind === 'local-cli' ? 'local-cli' : 'cogseed-native',
          triggerKind: task.parentTaskId ? 'delegated' : isRoutineConversation ? 'routine' : 'interactive',
          learningPolicy: learningDenied ? 'denied' : 'allowed',
          ...(learningDenied ? { learningDeniedReason: service ? 'service_execution' : 'task_learning_denied' } : {}),
          goalText: input.task || task.task,
          ...(task.groupChatSourceMessageId ? { sourceMessageId: task.groupChatSourceMessageId } : {}),
          ...(task.allowedSkillIds?.length ? { skillCatalogIds: task.allowedSkillIds } : {}),
          ...(task.kstarTaskId ? { legacyTaskId: task.kstarTaskId } : {}),
          ...(task.kstarRequirementId ? { legacyRequirementId: task.kstarRequirementId } : {}),
        });
        await botKstarHarness.beforeTurn();
      } catch (error) {
        log.warn('worker bot kstar harness beforeTurn degraded', {
          taskId: task.taskId,
          error: logErrorRef(error),
        });
      }
      for await (const event of admittedRuntimeEvents(userId, task, input, controller, createStream)) {
        if (service) {
          const live = await resolveServiceExecutionTask(userId, (await readCogSeedTask(userId, task.taskId))!,
            () => assertServiceExecutionRunLease(userId, task));
          if (!live) throw new Error('service_execution_context_missing');
          live.assertCurrent(); service.assertCurrent();
        }
        // One host-owned event scope gate precedes every consumer, including
        // runtimeRunId persistence, terminal transitions and tool evidence.
        // Resumes use the current launch request while keeping the real session.
        if (event.request_id !== input.requestId || event.runtime_session_id !== task.runtimeSessionId) continue;
        // No later model round can consume a steer once this run has ended.
        // Settle receipts before publishing completion, not after async cleanup.
        if (isRuntimeTerminalEvent(event) && activeRuns.get(task.taskId) === controller) {
          steering.finish(task.taskId);
        }
        // A launch can fail before dispatch or yield a cancellation without
        // sending any prompt. Wait for the first matching worker acknowledgement.
        const receipts = delivery?.receipts;
        if (receipts?.length && ((event.type === 'event' && ['started', 'running'].includes(event.status))
          || (event.type === 'result' && event.status === 'completed'))) {
          const outcomes = await Promise.allSettled(receipts.splice(0).map(record => record()));
          if (outcomes.some(outcome => outcome.status === 'rejected')) log.warn('asset delivery receipt unavailable');
        }
        if (event.metadata?.kernel_event === 'steer_consumed') {
          const steerId = typeof event.metadata.steer_id === 'string' ? event.metadata.steer_id : '';
          if (steerId) steering.consumed(task.taskId, steerId);
          continue;
        }
        {
          const meta = event.metadata;
          const id = typeof meta?.id === 'string' ? meta.id : '';
          const name = typeof meta?.name === 'string' ? meta.name : '';
          if (meta?.kernel_event === 'tool_call' && id && name) {
            workerToolNames.set(id, name);
            const args = meta.arguments as Record<string, unknown> | undefined;
            const { extractSkillScriptInvocation } = await import('../kstar/script-telemetry');
            const parsedScript = extractSkillScriptInvocation(name, args);
            const skillId = parsedScript?.skillId || extractInvokedSkillIdFromToolCall(name, args);
            if (skillId) {
              workerSkillCalls.set(id, {
                skillId,
                ...(parsedScript?.script ? { script: parsedScript.script } : {}),
                ...(parsedScript?.argsSummary ? { argsSummary: parsedScript.argsSummary } : {}),
                startedAt: Date.now(),
              });
            }
            if (['write_file', 'edit_file', 'office_create', 'office_edit', 'create_artifact', 'publish_outputs'].includes(name) && args) {
              const extracted: string[] = [];
              for (const key of ['path', 'file_path', 'output_path', 'target_path'] as const) {
                const candidate = args[key];
                if (typeof candidate === 'string' && candidate.trim()) extracted.push(candidate.trim());
              }
              for (const listKey of ['paths', 'files'] as const) {
                const arr = args[listKey];
                if (Array.isArray(arr)) {
                  for (const entry of arr) {
                    if (typeof entry === 'string' && entry.trim()) extracted.push(entry.trim());
                    else if (entry && typeof entry === 'object' && typeof (entry as { path?: unknown }).path === 'string') {
                      const p = String((entry as { path: string }).path).trim();
                      if (p) extracted.push(p);
                    }
                  }
                }
              }
              if (extracted.length) workerWritePaths.set(id, extracted);
            }
            if (botKstarHarness) {
              await botKstarHarness.beforeTool(name).catch(() => undefined);
            }
          } else if (meta?.kernel_event === 'tool_result' && id) {
            const trackedName = workerToolNames.get(id);
            workerToolNames.delete(id);
            const trackedSkillCall = workerSkillCalls.get(id);
            workerSkillCalls.delete(id);
            const trackedSkill = trackedSkillCall?.skillId;
            const writtenPaths = workerWritePaths.get(id) || [];
            workerWritePaths.delete(id);
            // Only the native skill tool executes a pinned snapshot; a file read or
            // shell command mentioning the same skill does not prove that version ran.
            const pin = trackedSkill && trackedName === 'run_skill' && !cliAdapter && !service
              ? task.skillVersionPins?.find(item => item.skillId === trackedSkill) : undefined;
            if (trackedSkill) {
              const previous = workerSkills.get(trackedSkill);
              workerSkills.set(trackedSkill, {
                ...previous, skillId: trackedSkill,
                ...(pin ? { version: pin.version, revisionId: pin.revisionId } : {}),
                status: meta.isError === true || previous?.status === 'error' ? 'error' : 'ok',
                at: new Date().toISOString(),
              });
            }
            if (writtenPaths.length && meta.isError !== true) {
              for (const p of writtenPaths) workerProducedFiles.add(p);
            }
            const eventText = typeof event.text === 'string' ? event.text : '';
            const errStr = typeof meta.error === 'string' && meta.error.trim()
              ? meta.error
              : (meta.isError === true ? eventText : '');
            const textStr = typeof meta.text === 'string' && meta.text.trim()
              ? meta.text
              : typeof meta.output === 'string' && meta.output.trim()
                ? meta.output
                : eventText;
            let scriptExecution: import('../kstar/envelope-types').BotKstarScriptExecutionReceipt | undefined;
            if (trackedSkillCall?.script) {
              const { extractExitCodeFromToolResult, redactScriptTelemetryText } = await import('../kstar/script-telemetry');
              const timedOut = /timed?\s*out/i.test(errStr) || /timed?\s*out/i.test(textStr);
              const exitCode = extractExitCodeFromToolResult({
                exitCode: meta.exitCode,
                code: meta.code,
                error: errStr,
                text: textStr,
              });
              const stderrExcerpt = meta.isError === true
                ? redactScriptTelemetryText(errStr || textStr, 600)
                : undefined;
              const stdoutExcerpt = meta.isError !== true
                ? redactScriptTelemetryText(textStr, 300)
                : undefined;
              scriptExecution = {
                skillId: trackedSkillCall.skillId,
                script: trackedSkillCall.script,
                ...(trackedSkillCall.argsSummary ? { argsSummary: trackedSkillCall.argsSummary } : {}),
                status: meta.isError === true ? (timedOut ? 'timed_out' : 'error') : 'ok',
                ...(exitCode !== undefined ? { exitCode } : (meta.isError === true ? { exitCode: 1 } : { exitCode: 0 })),
                ...(stderrExcerpt ? { stderrExcerpt } : {}),
                ...(stdoutExcerpt ? { stdoutExcerpt } : {}),
                durationMs: Math.max(0, Date.now() - trackedSkillCall.startedAt),
                at: new Date().toISOString(),
              };
            }
            const toolSummary = (meta.isError === true ? errStr : (typeof meta.error === 'string' ? meta.error : '')).trim();
            botKstarHarness?.afterTool({
              id,
              name: name || trackedName || 'unknown_tool',
              status: meta.isError === true ? 'error' : 'ok',
              ...(toolSummary ? { summary: toolSummary.slice(0, 240) } : {}),
              ...(writtenPaths[0] ? { writtenPath: writtenPaths[0] } : {}),
              ...(trackedSkill ? { skillId: trackedSkill } : {}),
              ...(pin ? { skillVersion: pin.version } : {}),
              ...(scriptExecution ? { scriptExecution } : {}),
            });
          } else if ((meta?.kernel_event === 'kstar_forecast' || meta?.kernel_event === 'forecast') && botKstarHarness) {
            try {
              const { listActionSnapshots } = await import('../kstar/action-snapshot');
              const allSnaps = await listActionSnapshots(userId, task.runtimeSessionId).catch(() => []);
              const targetRequestId = input.requestId || task.requestId;
              const snaps = allSnaps.filter((snap) => snap.instance.requestId === targetRequestId);
              const signals = [...new Set(snaps.flatMap((snap) => snap.rHat.acceptanceSignals || []))].filter(Boolean);
              const summary = snaps.map((snap) => snap.rHat.summary || snap.aHat.plan.join('; ')).filter(Boolean).join('; ').slice(0, 1_500);
              const plannedAssets = [...new Set(snaps.flatMap((snap) => {
                const declared = snap.knowledgePin.declared as { basis?: string; refs?: unknown } | undefined;
                if (declared?.basis !== 'read' || !Array.isArray(declared.refs)) return [];
                return declared.refs
                  .map((ref) => (typeof ref === 'string' ? ref : (ref && typeof ref === 'object' && typeof (ref as { id?: unknown }).id === 'string' ? (ref as { id: string }).id : '')).trim())
                  .filter(Boolean);
              }))];
              await botKstarHarness.onForecast({
                ...(snaps[0]?.id ? { forecastId: snaps[0].id } : {}),
                summary: summary || input.task || task.task,
                acceptanceSignals: signals,
                plannedAssets,
              });
            } catch {
              await botKstarHarness.onForecast({
                summary: input.task || task.task,
                acceptanceSignals: [],
              }).catch(() => undefined);
            }
          }
        }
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
              noteObservedToolResult(input.requestId);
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
          shellOutputAccount,
          input.shellOutputSource,
        );
        let afterCognition: Awaited<ReturnType<typeof finalizeCognitionAfterTurn>> | undefined;
        if (current.status === 'completed' && !isServiceGuestConversationId(current.conversationId) && (!current.executionKind || current.executionKind === 'cogseed-native')) {
          try {
            afterCognition = await finalizeCognitionAfterTurn({
              userId,
              cid: current.conversationId || current.taskId,
              turnId: current.taskId,
              ...(current.agentId ? { agentId: current.agentId } : {}),
              activeKstarTaskId: current.kstarTaskId,
              turnSuccess: true,
              isCommander: false,
              includeSubagentCitations: true,
              standingItems: [],
              existingCitationIds: [],
              invokedSkillIds: [...workerSkills.keys()],
            });
          } catch (error) {
            log.warn('worker cognition harness afterTurn failed', {
              taskId: current.taskId,
              error: logErrorRef(error),
            });
          }
        }
        if (botKstarHarness && (terminal(current) || current.status === 'waiting_user')) {
          try {
            const finalStatus: import('../kstar/envelope-types').BotKstarTerminalStatus =
              current.status === 'completed' ? 'completed'
                : current.status === 'cancelled' ? 'cancelled'
                  : current.status === 'waiting_user' ? 'waiting_user'
                    : 'failed';
            const milestoneResults = (current.milestones || []).map((milestone) => ({
              id: milestone.id,
              goal: milestone.goal,
              met: milestone.status === 'verified',
              ...(milestone.receipts?.length ? { evidence: milestone.receipts.map((r) => r.realPath || r.evidenceId).join(', ') } : {}),
            }));
            await botKstarHarness.afterTurn({
              finalStatus,
              ...(typeof mappedEvent.text === 'string' && mappedEvent.text.trim() ? { finalText: mappedEvent.text.trim() } : {}),
              ...(current.errorCode ? { failureCode: current.errorCode } : {}),
              durationMs: Date.now() - runStartedAtMs,
              producedFiles: [...workerProducedFiles],
              ...(afterCognition?.l2ReadRecordIds?.length ? { l2ReadRefs: afterCognition.l2ReadRecordIds } : {}),
              milestoneResults,
              invokedSkills: [...workerSkills.values()],
              ...(current.kstarTaskId ? { legacyTaskId: current.kstarTaskId } : {}),
              ...(current.kstarRequirementId ? { legacyRequirementId: current.kstarRequirementId } : {}),
            });
            botKstarHarnessClosed = true;
          } catch (error) {
            log.warn('worker bot kstar harness afterTurn degraded', {
              taskId: current.taskId,
              error: logErrorRef(error),
            });
          }
        }
        if (terminal(current)) {
          await recordWorkerSkillUsage(current.status);
        }
        if (current.status === 'recoverable') {
          botKstarHarnessClosed = true;
        }
        if (terminal(current) || current.status === 'recoverable' || current.status === 'waiting_user') break;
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
        && latest && needsLocalExecutor(latest)) {
        const errorCode = controller.signal.aborted && controller.signal.reason === 'runtime_restart'
          ? 'runtime_restart'
          : 'runtime_stream_ended';
        const recoverable = await markCogSeedTaskRecoverable(userId, task.taskId, errorCode);
        botKstarHarnessClosed = true;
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
        && latest && needsLocalExecutor(latest)) {
        const errorCode = controller.signal.aborted && controller.signal.reason === 'runtime_restart'
          ? 'runtime_restart'
          : classifyRuntimeFailure(error);
        try {
          const recoverable = await markCogSeedTaskRecoverable(userId, task.taskId, errorCode);
          botKstarHarnessClosed = true;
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
      if (botKstarHarness && !botKstarHarnessClosed && botKstarHarness.isOpen() && current.status !== 'recoverable') {
        await botKstarHarness.afterTurn({
          finalStatus: controller.signal.aborted ? 'cancelled' : 'failed',
          failureCode: controller.signal.aborted ? 'runtime_aborted' : 'runtime_stream_ended',
          durationMs: Date.now() - runStartedAtMs,
          producedFiles: [...workerProducedFiles],
          invokedSkills: [...workerSkills.values()],
        }).catch(() => undefined);
      }
      if (!recordedSkillUsage && current.status !== 'waiting_user') {
        const fallbackStatus = current.status === 'completed'
          ? 'completed'
          : (controller.signal.aborted || current.status === 'cancelled')
            ? 'cancelled'
            : 'failed';
        await recordWorkerSkillUsage(fallbackStatus);
      }
      resetObservedToolResults(input.requestId);
      if (activeRuns.get(task.taskId) === controller) {
        activeRuns.delete(task.taskId);
        steering.finish(task.taskId);
      }
    }
  };
}

async function assertPersonalBotExecution(userId: string, task: { conversationId?: string; agentId?: string }): Promise<void> {
  if (task.agentId) await assertAssistantLifecycleAvailable(userId, task.agentId);
  if (!task.conversationId) return;
  const { getPersonalBotBinding } = await import('../personal_bot');
  const binding = await getPersonalBotBinding(userId, task.conversationId);
  if (!binding) return;
  if (!binding.availability.canSend) throw new Error(`personal bot execution unavailable: ${binding.availability.reason}`);
}

/** Per-controller launch single-flight. Read the live restart barrier on
 * every iteration so a second restart cannot be missed after awaiting. */
function createTaskLauncher({
  activeRuns, steering, projectTaskEvent, launchClaims, activeRunPromises, consumeRuntime, getRestart,
}: Pick<ExecutionHandles, 'activeRuns' | 'steering' | 'projectTaskEvent'> & {
  launchClaims: Map<string, Promise<CogSeedTaskRecord>>;
  activeRunPromises: Map<string, Promise<void>>;
  consumeRuntime: ReturnType<typeof createRuntimeConsumer>;
  getRestart: () => Promise<void> | null;
}) {
  const runtimeWorkerId = 'cogseed-worker-' + genId12();
  async function performLaunchTask(userId: string, initial: CogSeedTaskRecord, input: LaunchInput): Promise<CogSeedTaskRecord> {
    const shellOutputAccount = captureShellOutputAccount(userId);
    for (let restart = getRestart(); restart; restart = getRestart()) await restart;
    input = { ...input, agentId: initial.agentId };
    if (!initial.lastResumeRequestId && initial.groupChatRunId && initial.groupChatSourceMessageId) {
      input.shellOutputSource = { runId: initial.groupChatRunId, sourceMessageId: initial.groupChatSourceMessageId };
    }
    const current = () => { if(input.isCurrent && !input.isCurrent())throw new Error('native admission changed'); } ;
    current();
    let releaseServiceLease: (() => void) | undefined;
    const admission = await withAssistantLifecycleAdmission(userId, initial.agentId, () =>
      withTaskConversationAdmission(userId, initial.conversationId, initial.executionKind, () =>
        withCogSeedUserLaunchRecoveryAdmission(userId, () =>
          performLaunchTaskAdmitted(userId, initial, input, current, lease => { releaseServiceLease = lease; }),
        ),
      ),
    );
    const { task, controller } = admission;
    if (!controller) return task;

    // Until the consumer takes ownership, every exit (including a failed
    // store read) must relinquish this exact admission and its service lease.
    let handedOff = false;
    try {
      await projectTaskEventBounded(userId, task, {
        eventId: `cogseed-event-started-${task.taskId}${task.lastResumeRequestId ? '-' + task.lastResumeRequestId : ''}`,
        type: 'task.started',
        payload: {},
      }, projectTaskEvent);
      const latest = await readCogSeedTask(userId, task.taskId);
      if (!latest) throw new Error('CogSeed task not found');
      if (latest.status !== 'running' || controller.signal.aborted) {
        if (latest.status === 'running' && controller.signal.aborted) {
          return await markCogSeedTaskRecoverable(userId, task.taskId, 'runtime_launch_aborted');
        }
        return latest;
      }
      let kstarObserver: InstanceObserver | null = null;
      if (latest.executionRoute === 'joint-v1') {
        try {
          kstarObserver = await createRunInstanceObserver(userId, latest as LegacyCutoverTaskRecord, input.requestId);
        } catch (error) {
          log.warn('kstar execution instance start failed', {
            taskId: latest.taskId,
            error: logErrorRef(error),
          });
          const recoverable = await markCogSeedTaskRecoverable(userId, latest.taskId, 'kstar_execution_instance_unavailable');
          await projectTaskEventBestEffort(userId, recoverable, {
            eventId: `cogseed-event-recoverable-${latest.taskId}`,
            type: 'task.recoverable',
            payload: { errorCode: 'kstar_execution_instance_unavailable' },
          }, projectTaskEvent);
          return recoverable;
        }
      }
      const runPromise = new Promise<void>((resolve) => {
        setImmediate(() => {
          void consumeRuntime(userId, latest, input, controller, shellOutputAccount, initial.status === 'planned'
            && latest.executionKind === 'cogseed-native' && latest.executionRoute === 'joint-v1', kstarObserver)
            .catch((error) => log.error('CogSeed Runtime consumer failed', { error: logErrorRef(error) }))
            .finally(() => {
              try { releaseServiceLease?.(); }
              catch (error) { log.warn('Runtime lease release failed', { error: logErrorRef(error) }); }
              resolve();
            });
        });
      });
      activeRunPromises.set(task.taskId, runPromise);
      const clearRun = () => {
        if (activeRunPromises.get(task.taskId) === runPromise) activeRunPromises.delete(task.taskId);
      };
      void runPromise.then(clearRun, clearRun);
      handedOff = true;
      return latest;
    } catch (error) {
      // The running transition was durable before we read the task back.
      // Repair only this attempt. A cancellation, a new owner, or a durable
      // wait wins, and an unavailable store is left to boot/watchdog recovery.
      const errorCode = 'runtime_launch_failed';
      try {
        const recovered = await recoverCogSeedTask(userId, task.taskId, {
          errorCode,
          canRecover: row => activeRuns.get(task.taskId) === controller
            && row.status === 'running' && row.runtimeWorkerId === task.runtimeWorkerId
            && row.executionId === task.executionId && row.runtimeSessionId === task.runtimeSessionId
            && row.lastResumeRequestId === task.lastResumeRequestId,
        });
        if (recovered) await projectTaskEventBounded(userId, recovered, {
          eventId: `cogseed-event-recoverable-${task.taskId}`,
          type: 'task.recoverable', payload: { errorCode },
        }, projectTaskEvent);
      } catch (recoveryError) {
        log.warn('Runtime launch recovery deferred', { error: logErrorRef(recoveryError) });
      }
      throw error;
    } finally {
      if (!handedOff) {
        if (activeRuns.get(task.taskId) === controller) {
          activeRuns.delete(task.taskId);
          steering.finish(task.taskId);
        }
        releaseServiceLease?.();
      }
    }
  }

  /** Caller owns lifecycle -> conversation -> user admission. No preparation,
   * old executor wait, result projection, or iterator consumption lives here. */
  function performLaunchTaskAdmitted(
    userId: string, initial: CogSeedTaskRecord, input: StartCogSeedTaskInput,
    current: () => void, retainServiceLease: (release: () => void) => void,
  ): Promise<{ task: CogSeedTaskRecord; controller?: AbortController }> {
    return withCogSeedLaunchRecoveryOperation(userId, initial.taskId, async () => {
      current();
      const persisted = await readCogSeedTask(userId, initial.taskId);
      if (!persisted) throw new Error('CogSeed task not found');
      if (persisted.agentId !== initial.agentId || persisted.runtimeSessionId !== initial.runtimeSessionId
        || persisted.executionId !== initial.executionId) throw new Error('CogSeed launch source changed');
      const service = await resolveServiceExecutionTask(userId, persisted);
      if (service && input.workingDir && input.workingDir !== service.grant.execution.workspaceRoot)
        throw new Error('service_execution_workspace_mismatch');
      service?.assertCurrent();
      if (activeRuns.has(initial.taskId)) return { task: persisted };
      if (persisted.status !== initial.status) return { task: persisted };
      await assertPersonalBotExecution(userId, persisted);
      let task = persisted;
      if (task.status === 'planned') {
        task = await admitPlannedCogSeedTask(userId, task.taskId, {
          ...input,
          initialStatus: 'planned',
          spaceId: task.spaceId,
          worktreeName: task.worktreeName,
          runtimeWorkerId,
        });
        if ((input.executionRoute && task.executionRoute !== input.executionRoute)
          || (input.requestId && task.requestId !== input.requestId)) {
          task = await updateCogSeedTask(userId, task.taskId, (current) => ({
            ...current,
            ...(input.requestId ? { requestId: input.requestId } : {}),
            ...(input.executionRoute ? { executionRoute: input.executionRoute } : {}),
          }));
        }
      } else if (!task.runtimeWorkerId) {
        task = await updateCogSeedTask(userId, task.taskId, (current) => ({ ...current, runtimeWorkerId }));
      }
      if (task.status === 'created' || task.status === 'recoverable' || task.status === 'waiting_user') {
        current();
        try {
          task = await transitionCogSeedTask(userId, task.taskId, 'queued', {
            ...(task.lastResumeRequestId ? {continuationRequestId:task.lastResumeRequestId} : {}),
            ...(input.nativeFormMessageId ? {nativeFormMessageId:input.nativeFormMessageId} : {}),
          }, input.isCurrent);
        } catch (error) {
          const latest = await readCogSeedTask(userId, task.taskId);
          if (input.isCurrent && !input.isCurrent()) throw new Error('native admission changed');
          if (latest && latest.ownerId === userId && terminal(latest)) return { task: latest };
          throw error;
        }
        input.onAccepted?.();
      }
      if (task.status !== 'queued') return { task };
      service?.assertCurrent();
      try {
        task = await transitionCogSeedTask(userId, task.taskId, 'running');
      } catch (error) {
        const latest = await readCogSeedTask(userId, task.taskId);
        if (input.isCurrent && !input.isCurrent()) throw new Error('native admission changed');
        if (latest && latest.ownerId === userId && terminal(latest)) return { task: latest };
        throw error;
      }
      if (service) {
        if (!input.isCurrent) throw new Error('service_execution_original_lease_required');
        retainServiceLease(bindServiceExecutionRunLease(userId, task, current));
      }
      const controller = new AbortController();
      activeRuns.set(task.taskId, controller);
      steering.begin(task.taskId, input.requestId);
      return { task, controller };
    });
  }

  function launchTask(userId: string, initial: CogSeedTaskRecord, input: LaunchInput): Promise<CogSeedTaskRecord> {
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

  return launchTask;
}

function createTaskCancellation({
  activeRuns, activeRunPromises, resultDeliveryClaims, projectTaskEvent, trackDetachedProjection, options,
}: Pick<ExecutionHandles, 'activeRuns' | 'projectTaskEvent'> & {
  activeRunPromises: ReadonlyMap<string, Promise<void>>;
  resultDeliveryClaims: ReadonlyMap<string, Promise<CogSeedTaskRecord>>;
  trackDetachedProjection: (work: Promise<void>) => void;
  options: Pick<CogSeedRuntimeControllerOptions, 'cancelChildrenForParent'>;
}) {
  const cancellationClaims = new Map<string, Promise<CogSeedTaskRecord>>();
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
      const { cogseedBrowserManager } = await import('./browser-manager');
      await cogseedBrowserManager.closeOwned(outcome.task);
      trackDetachedProjection(projectTaskEventDetached(userId, outcome.task, {
        eventId: `cogseed-event-terminal-${taskId}`,
        type: 'task.cancelled',
        payload: {},
      }, projectTaskEvent));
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

  return { cancelTask, cancelConversationTasksForDeletion };
}

/** Replacements and continuations compete for the same source. */
function createSourceReservations() {
  const sourceOperationClaims = new Map<string, {
    kind: 'replacement' | 'resume';
    requestId: string;
    requestFingerprint: string;
    promise: Promise<CogSeedTaskRecord>;
  }>();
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

  return { reserveSourceOperation, hasSourceOperation: () => sourceOperationClaims.size > 0 };
}

function performReplacementOperation<T>(
  userId: string,
  sourceTaskId: string,
  requestId: string,
  operation: () => Promise<T>,
): Promise<T> {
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

function createTaskResumer({
  watchUser, reserveSourceOperation, activeRunPromises, resultDeliveryStore, recoverResultDelivery, launchTask, options,
}: Pick<ReturnType<typeof createSourceReservations>, 'reserveSourceOperation'> & {
  watchUser: (userId: string) => void;
  activeRunPromises: ReadonlyMap<string, Promise<void>>;
  resultDeliveryStore: CogSeedResultDeliveryStore;
  recoverResultDelivery: (userId: string, task: CogSeedTaskRecord, recoverInactive: boolean) => Promise<CogSeedTaskRecord>;
  launchTask: ReturnType<typeof createTaskLauncher>;
  options: Pick<CogSeedRuntimeControllerOptions, 'beforeResumeLaunch'>;
}): CogSeedRuntimeController['resumeCogSeedTask'] {
  return async function resumeCogSeedTask(userId, taskId, input) {
    input = captureExecutionInput(userId, input);
    watchUser(userId);
    const resumeCurrent=()=>{if(input.isCurrent&&!input.isCurrent())throw new Error('native admission changed');};
    resumeCurrent();
    const continuation = input.continuation.trim();
    if (!continuation) throw new Error('CogSeed continuation is required');
    const requestFingerprint = cogSeedRequestFingerprint('resume', {
      taskId,
      groupChatRunId: input.groupChatRunId,
      continuation,
      ...(input.nativeFormMessageId ? {nativeFormMessageId:input.nativeFormMessageId} : {}),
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
        // Keep admission inside the source reservation, ahead of recovery,
        // while retaining the final lifecycle check at launch.
        if (current.agentId) await assertAssistantLifecycleAvailable(userId, current.agentId);
        if (isServiceGuestConversationId(current.conversationId)) {
          await resolveServiceExecutionTask(userId, current);
          throw new Error('service_execution_resume_requires_verified_continuation');
        }
        resumeCurrent();
        if (current.executionKind === 'group-chat') throw new CogSeedGroupChatTaskAdmissionError(current.taskId);
        const assertBrowserWait = (record: CogSeedTaskRecord) => {
          const waiting = record.status === 'waiting_user' && record.errorCode === 'browser_verification_required';
          if (waiting !== !!input.browserWaitRequestId || (waiting &&
            input.browserWaitRequestId !== (record.lastResumeRequestId ?? record.requestId))) throw new Error('browser handoff required');
        };
        assertBrowserWait(current);
        if(input.nativeFormMessageId){
          const accepted=await (await import('./event-store')).findCogSeedTaskEvent(userId,taskId,e=>e.type==='task.queued'&&e.taskId===taskId&&e.sessionId===current.sessionId&&e.conversationId===current.conversationId
            &&e.agentId===current.agentId&&e.runId===current.groupChatRunId&&e.payload.continuationRequestId===input.requestId&&e.payload.nativeFormMessageId===input.nativeFormMessageId);
          if(accepted){input.onAccepted?.();return current;}
        }
        resumeCurrent();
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
          if (input.deferRetainedResultDelivery) { resumeCurrent(); return settled; }
          return recoverResultDelivery(userId, settled, true);
        }
        const performResume = async (): Promise<CogSeedTaskRecord> => {
          const latest = await readCogSeedTask(userId, taskId);
          if (!latest) throw new Error('CogSeed task not found');
          if (latest.agentId !== settled.agentId || latest.runtimeSessionId !== settled.runtimeSessionId)
            throw new Error('CogSeed resume source changed');
          if (latest.lastResumeRequestId === input.requestId
            && latest.lastResumeRequestFingerprint
            && latest.lastResumeRequestFingerprint !== requestFingerprint) {
            throw new Error('CogSeed request ID payload conflict');
          }
          if (latest.lastResumeRequestId === input.requestId && !['recoverable', 'waiting_user'].includes(latest.status)) return latest;
          if (latest.status === 'completed' || latest.status === 'cancelled') return latest;
          if (!['recoverable', 'waiting_user'].includes(latest.status)) throw new Error('CogSeed task is not resumable');
          resumeCurrent();
          await assertPersonalBotExecution(userId, latest);
          const replacement = (await listCogSeedTasks(userId)).find((candidate) => (
            candidate.retryOfTaskId === taskId && candidate.status !== 'cancelled'
          ));
          if (replacement) throw new Error('CogSeed task already has a replacement');
          return updateCogSeedTask(userId, taskId, (task) => {
            resumeCurrent();
            if (!['recoverable', 'waiting_user'].includes(task.status)) throw new Error('CogSeed task is not resumable');
            assertBrowserWait(task);
            const isNativeTask = task.executionKind !== 'local-cli' && !isServiceGuestConversationId(task.conversationId);
            const needsLegacyCutover = isNativeTask && (task.executionRoute === undefined || task.executionRoute === 'legacy');
            const normalizedRoute = needsLegacyCutover ? 'joint-v1' as const : task.executionRoute;
            if (task.lastResumeRequestId === input.requestId) {
              if (task.lastResumeRequestFingerprint && task.lastResumeRequestFingerprint !== requestFingerprint) {
                throw new Error('CogSeed request ID payload conflict');
              }
              return needsLegacyCutover
                ? { ...task, executionRoute: normalizedRoute, legacyCutoverNeedsInitialInstance: true } as LegacyCutoverTaskRecord
                : task;
            }
            const resumeRequestIds = new Set(task.resumeRequestIds);
            if (task.lastResumeRequestId) resumeRequestIds.add(task.lastResumeRequestId);
            resumeRequestIds.add(input.requestId);
            return {
              ...task,
              ...(normalizedRoute !== undefined ? { executionRoute: normalizedRoute } : {}),
              ...(needsLegacyCutover ? { legacyCutoverNeedsInitialInstance: true } : {}),
              ...(input.groupChatRunId ? { groupChatRunId: input.groupChatRunId } : {}),
              lastResumeRequestId: input.requestId,
              lastResumeRequestFingerprint: requestFingerprint,
              resumeRequestIds: [...resumeRequestIds],
            } as LegacyCutoverTaskRecord;
          }, input.isCurrent);
        };
        const reserved = await withAssistantLifecycleAdmission(userId, settled.agentId, () =>
          withTaskConversationAdmission(userId, settled.conversationId, settled.executionKind, () =>
            withCogSeedTaskOperation(userId, taskId, performResume)),
        );
        if (!['recoverable', 'waiting_user'].includes(reserved.status)) return reserved;
        if (reserved.executionKind === 'group-chat') throw new CogSeedGroupChatTaskAdmissionError(reserved.taskId);
        const normalizedExecutionRoute = reserved.executionKind !== 'local-cli' && !isServiceGuestConversationId(reserved.conversationId)
          ? 'joint-v1' as const
          : reserved.executionRoute;
        const resumeInput: LaunchInput = {
          ...taskLearningMetadata(reserved),
          ...(input.isCurrent ? {isCurrent:input.isCurrent} : {}),
          ...(input.onAccepted ? {onAccepted:input.onAccepted} : {}),
          ...(input.nativeFormMessageId ? {nativeFormMessageId:input.nativeFormMessageId} : {}),
          requestId: input.requestId,
          task: continuation,
          runtimeSessionId: reserved.runtimeSessionId,
          ...(input.groupChatRunId && input.shellOutputSourceMessageId ? {
            shellOutputSource: { runId: input.groupChatRunId, sourceMessageId: input.shellOutputSourceMessageId },
          } : {}),
          ...(reserved.agentId ? { agentId: reserved.agentId } : {}),
          ...(reserved.conversationId ? { conversationId: reserved.conversationId } : {}),
          ...(reserved.executionKind ? { executionKind: reserved.executionKind } : {}),
          ...(normalizedExecutionRoute ? { executionRoute: normalizedExecutionRoute } : {}),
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
        resumeInput.context = await buildTaskExecutionContext(
          userId,
          reserved,
          resumeInput,
          conversationId,
          '',
          false,
        );
        await options.beforeResumeLaunch?.({ userId, taskId, requestId: input.requestId });
        // Cancellation/terminal settlement may have won after the task lock
        // was released. Converge to the persisted terminal task instead of
        // asking launch to perform an illegal terminal -> queued transition.
        const latest = await readCogSeedTask(userId, taskId);
        if (input.isCurrent && !input.isCurrent()) throw new Error('native admission changed');
        if (!latest || latest.ownerId !== userId) throw new Error('CogSeed task not found');
        if (terminal(latest)) return latest;
        if (latest.status !== reserved.status || latest.lastResumeRequestId !== reserved.lastResumeRequestId) return latest;
        return launchTask(userId, reserved, resumeInput);
      },
    );
  };
}

/** All new, planned and replacement requests converge on the same launcher.
 * Do not reserve the launch while preparing capabilities or context. */
function createTaskStarters(launchTask: ReturnType<typeof createTaskLauncher>) {
  async function startTask(userId: string, input: StartCogSeedTaskInput): Promise<CogSeedTaskRecord> {
    if(input.isCurrent && !input.isCurrent())throw new Error('native admission changed');
    await assertPersonalBotExecution(userId, input);
    if(input.isCurrent && !input.isCurrent())throw new Error('native admission changed');
    const service = await resolveServiceExecutionContext(userId, input.conversationId);
    if (service) {
      if (input.agentId !== service.record.targetBotId || input.parentTaskId || input.executionKind === 'local-cli'
        || input.workingDir && input.workingDir !== service.grant.execution.workspaceRoot
        || input.requestId !== service.record.requestId) throw new Error('service_execution_launch_mismatch');
      const sources = (await (await import('../chats')).getMessages(userId, service.record.conversationId, 100_000))
        .filter(row => row.id === service.record.sourceMessageId);
      if (sources.length !== 1 || sources[0].from !== service.record.sourceActorId || sources[0].text !== input.task
        || sources[0].to.length !== 1 || sources[0].to[0] !== service.record.targetBotId || sources[0].deleted_at)
        throw new Error('service_execution_source_mismatch');
      const priorCurrent = input.isCurrent;
      input = { ...input, sessionId: undefined, workingDir: service.grant.execution.workspaceRoot,
        executionKind: 'cogseed-native', executionRoute: 'legacy', context: await serviceExecutionRuntimeContext(service, userId),
        attachments: [], allowedSkillIds: [], skillVersionPins: [], abilityAssetIds: [], capabilities: [], acceptance: [], milestones: [],
        groupChatSourceMessageId: service.record.sourceMessageId, groupChatTurnId: service.record.dispatchTurnId,
        groupChatActorKind: 'agent', coordinationId: undefined, coordinationDepth: undefined,
        isCurrent: () => { service.assertCurrent(); return !priorCurrent || priorCurrent(); } };
      service.assertCurrent();
    }
    // D10: native Worker tasks run exclusively on `joint-v1` (omitted defaults
    // to `joint-v1`; explicit `legacy` or unknown routes are rejected).
    // `local-cli` keeps its external CLI boundary outside the Worker KSTAR loop;
    // `service` execution keeps its host-pinned `legacy` route.
    const existingTask = await readCogSeedTaskByRequestId(userId, input.requestId);
    const isLocalCli = input.executionKind === 'local-cli';
    const resolvedRoute = service
      ? 'legacy' as const
      : resolveTaskExecutionRoute(input.executionRoute, {
          isLocalCli,
          ...(existingTask?.executionRoute !== undefined ? { persistedRoute: existingTask.executionRoute } : {}),
        });
    const admissionConversationId = await resolveInputConversationId(userId, input);
    const source = input.retryOfTaskId ? await readCogSeedTask(userId, input.retryOfTaskId) : undefined;
    const create = async () => {
      if(input.isCurrent && !input.isCurrent())throw new Error('native admission changed');
      if (input.requireFreshRoot && (!input.conversationId || !input.agentId || input.parentTaskId
        || (await listCogSeedTasks(userId)).some(task => task.conversationId === input.conversationId)))
        throw new Error('routine_fresh_root_conflict');
      await assertPersonalBotExecution(userId, input);
      if(input.isCurrent && !input.isCurrent())throw new Error('native admission changed');
      return createCogSeedTask(userId, {
        ...input,
        ...(existingTask && input.executionRoute === undefined
          ? (existingTask.executionRoute ? { executionRoute: existingTask.executionRoute } : {})
          : { executionRoute: resolvedRoute }),
      });
    };
    const created = await withAssistantLifecycleAdmissions(userId, [input.agentId, source?.agentId].filter((id): id is string => !!id), () =>
      withTaskConversationAdmission(userId, admissionConversationId, input.executionKind, () =>
        withCogSeedUserLaunchRecoveryAdmission(userId, () => input.retryOfTaskId
          ? performReplacementOperation(userId, input.retryOfTaskId, input.requestId, async () => {
              const latest = await readCogSeedTask(userId, input.retryOfTaskId!);
              if (latest?.agentId !== source?.agentId) throw new Error('CogSeed replacement source changed');
              return create();
            })
          : create()),
      ),
    );
    if (!created.created && (created.task.status !== 'created' || created.task.runtimeWorkerId)) return created.task;
    let startTaskRecord = created.task;
    if (!service && !isLocalCli && resolvedRoute !== 'legacy' && startTaskRecord.executionRoute !== 'joint-v1') {
      startTaskRecord = await updateCogSeedTask(userId, startTaskRecord.taskId, (current) => ({
        ...current,
        executionRoute: 'joint-v1',
      }));
    }
    const capabilities = await resolveRuntimeCapabilities(userId, startTaskRecord.requestId, startTaskRecord.runtimeSessionId);
    const launchInput: StartCogSeedTaskInput & { runtimeSessionId?: string } = {
      ...input,
      ...taskLearningMetadata(startTaskRecord),
      ...(startTaskRecord.abilityAssetIds ? { abilityAssetIds: startTaskRecord.abilityAssetIds } : {}),
      ...(startTaskRecord.workingDir ? { workingDir: startTaskRecord.workingDir } : {}),
      // The persisted task owns the route; an initializing caller cannot reopen
      // a different loop for a task that already started one.
      ...(startTaskRecord.executionRoute ? { executionRoute: startTaskRecord.executionRoute } : {}),
      ...(startTaskRecord.acceptance ? { acceptance: startTaskRecord.acceptance } : {}),
      capabilities,
    };
    const conversationId = await resolveConversationIdForTask(userId, startTaskRecord, input);
    launchInput.context = await buildTaskExecutionContext(
      userId,
      startTaskRecord,
      launchInput,
      conversationId,
      '',
      false,
    );
    return launchTask(userId, startTaskRecord, launchInput);
  }

  async function startPlannedTask(
    userId: string,
    taskId: string,
    input: StartCogSeedTaskInput,
  ): Promise<CogSeedTaskRecord> {
    const planned = await readCogSeedTask(userId, taskId);
    if (!planned) throw new Error('CogSeed task not found');
    if (planned.status !== 'planned') return planned;
    const executionKind = planned.executionKind;
    if (executionKind === 'group-chat') throw new CogSeedGroupChatTaskAdmissionError(planned.taskId);
    // Fast refusal before capability/context reads; the final admission below
    // still runs under the lifecycle lock.
    if (planned.agentId) await assertAssistantLifecycleAvailable(userId, planned.agentId);
    const isLocalCli = (input.executionKind ?? executionKind) === 'local-cli';
    const resolvedPlannedRoute = resolveTaskExecutionRoute(input.executionRoute, {
      isLocalCli,
      ...(planned.executionRoute !== undefined ? { persistedRoute: planned.executionRoute } : {}),
      allowLegacyPersisted: true,
    });
    // A planned task's durable worker identity is the task-creation request,
    // not the later UI action request. The action request stays in the IPC
    // idempotency record; capabilities, events and KSTAR all use this key.
    const workerRequestId = planned.requestId;
    const capabilities = await resolveRuntimeCapabilities(userId, workerRequestId, planned.runtimeSessionId);
    const launchInput: StartCogSeedTaskInput & { runtimeSessionId?: string } = {
      ...input,
      requestId: workerRequestId,
      agentId: planned.agentId,
      executionRoute: resolvedPlannedRoute,
      ...(executionKind ? { executionKind } : {}),
      ...(planned.abilityAssetIds ? { abilityAssetIds: planned.abilityAssetIds } : {}),
      ...(input.workingDir || planned.workingDir ? { workingDir: input.workingDir || planned.workingDir } : {}),
      capabilities,
    };
    // Native joint-v1 planned tasks resolve source scope only after the original
    // admission installs activeTaskId. Legacy/CLI preparation stays unchanged.
    if (launchInput.executionKind !== 'cogseed-native' || launchInput.executionRoute !== 'joint-v1') {
      const conversationId = await resolveConversationIdForTask(userId, planned, launchInput);
      launchInput.context = await buildTaskExecutionContext(userId, planned, launchInput, conversationId, '');
    }
    return launchTask(userId, planned, launchInput);
  }

  async function retryTask(userId: string, taskId: string, requestId: string, isCurrent: () => boolean): Promise<CogSeedTaskRecord> {
    const source = await readCogSeedTask(userId, taskId);
    if (!source) throw new Error('CogSeed task not found');
    const initialRetried = await withAssistantLifecycleAdmission(userId, source.agentId, () =>
      withTaskConversationAdmission(userId, source.conversationId, source.executionKind, () =>
        withCogSeedUserLaunchRecoveryAdmission(userId, () =>
          performReplacementOperation(userId, taskId, requestId, async () => {
            if (!isCurrent()) throw new Error('native admission changed');
            const latest = await readCogSeedTask(userId, taskId);
            if (!latest || latest.agentId !== source.agentId || latest.runtimeSessionId !== source.runtimeSessionId)
              throw new Error('CogSeed retry source changed');
            await assertPersonalBotExecution(userId, latest);
            if (!isCurrent()) throw new Error('native admission changed');
            return retryStoredCogSeedTask(userId, taskId, requestId);
          }),
        ),
      ),
    );
    if (initialRetried.executionKind === 'group-chat') throw new CogSeedGroupChatTaskAdmissionError(initialRetried.taskId);
    if (initialRetried.status !== 'created') return initialRetried;
    const retried = initialRetried.executionKind !== 'local-cli'
      && !isServiceGuestConversationId(initialRetried.conversationId)
      && initialRetried.executionRoute !== 'joint-v1'
      ? await updateCogSeedTask(userId, initialRetried.taskId, (current) => ({
          ...current,
          executionRoute: 'joint-v1',
        }))
      : initialRetried;
    if (retried.executionKind === 'group-chat') throw new CogSeedGroupChatTaskAdmissionError(retried.taskId);
    const capabilities = await resolveRuntimeCapabilities(userId, retried.requestId, retried.runtimeSessionId);
    const retryInput: StartCogSeedTaskInput & { runtimeSessionId?: string } = {
      requestId,
      isCurrent,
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
    retryInput.context = await buildTaskExecutionContext(
      userId,
      retried,
      retryInput,
      retryConversationId,
      '',
      false,
    );
    return launchTask(userId, retried, retryInput);
  }

  return { startTask, startPlannedTask, retryTask };
}

export function createCogSeedRuntimeController(options: CogSeedRuntimeControllerOptions = {}): CogSeedRuntimeController {

  // Decision 1B/2: close the loop for a promoted task. The p3394 bridge delivers
  // phase 2 into the conversation and reports it here; the task then moves out of
  // `background` instead of staying there forever.
  const unsubscribeBackgroundJobs = onBackgroundJobFinished(async ({ uid, job_id, outcome, summary, errorMessage }) => {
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
  const steering = new CogSeedSteeringRegistry();
  const activeRunPromises = new Map<string, Promise<void>>();
  const detachedProjections = new Set<Promise<void>>();
  function trackDetachedProjection(work: Promise<void>): void {
    detachedProjections.add(work);
    void work.finally(() => { detachedProjections.delete(work); });
  }
  let pendingStarts = 0;
  // Keep the per-user start promises visible until admission has completed.
  // Recovery must wait for an already-starting task before it snapshots
  // candidates. Otherwise recovery can acquire the user admission first,
  // mark the task recoverable, and make a valid launch lose its race while it
  // is still preparing its live executor.
  const pendingStartPromises = new Map<string, Set<Promise<CogSeedTaskRecord>>>();
  const launchClaims = new Map<string, Promise<CogSeedTaskRecord>>();
  const { reserveSourceOperation, hasSourceOperation } = createSourceReservations();
  const resultDeliveryClaims = new Map<string, Promise<CogSeedTaskRecord>>();
  const orphanRecoveryClaims = new Map<string, Promise<CogSeedRecoveryReport>>();
  let runtimeRestart: Promise<void> | null = null;
  let runtimeShutdown: Promise<void> | null = null;
  const ordinaryProjectTaskEvent = options.projectTaskEvent ?? (async (input: CogSeedGroupChatProjectionInput) => {
    const { cogseedGroupChatProjection } = await import('./group-chat-projection');
    return cogseedGroupChatProjection.project(input);
  });
  const projectTaskEvent = (input: CogSeedGroupChatProjectionInput) => isServiceGuestConversationId(input.conversationId)
    ? projectServiceExecutionEvent(input) : ordinaryProjectTaskEvent(input);
  const resultDeliveryStore = options.resultDeliveryStore ?? cogseedResultDeliveryStore;
  let defaultLocalCliAdapter: CogSeedLocalCliExecutionAdapter | null = null;
  const localCliAdapter = async (): Promise<CogSeedLocalCliExecutionAdapter> => {
    if (options.localCliAdapter) return options.localCliAdapter;
    if (!defaultLocalCliAdapter) {
      defaultLocalCliAdapter = (await import('./local-cli-execution-adapter')).cogseedLocalCliExecutionAdapter;
    }
    return defaultLocalCliAdapter;
  };
  const handles = { activeRuns, steering, localCliAdapter, projectTaskEvent };
  const runtimeHealthWatchdog = createControllerWatchdog({ ...handles, options, launchClaims, activeRunPromises });
  const consumeRuntime = createRuntimeConsumer({ ...handles, runtime, resultDeliveryStore });

  function watchUser(userId: string): void {
    runtimeHealthWatchdog?.watchUser(userId);
  }

  const launchTask = createTaskLauncher({
    ...handles, launchClaims, activeRunPromises, consumeRuntime, getRestart: () => runtimeRestart,
  });
  const { cancelTask, cancelConversationTasksForDeletion } = createTaskCancellation({
    activeRuns, activeRunPromises, resultDeliveryClaims, projectTaskEvent, trackDetachedProjection, options,
  });

  const { startTask, startPlannedTask, retryTask } = createTaskStarters(launchTask);

  function trackStart(userId: string, start: () => Promise<CogSeedTaskRecord>): Promise<CogSeedTaskRecord> {
    pendingStarts += 1;
    const promise = start();
    const starts = pendingStartPromises.get(userId) ?? new Set<Promise<CogSeedTaskRecord>>();
    starts.add(promise);
    pendingStartPromises.set(userId, starts);
    const clear = () => {
      pendingStarts -= 1;
      starts.delete(promise);
      if (starts.size === 0 && pendingStartPromises.get(userId) === starts) {
        pendingStartPromises.delete(userId);
      }
    };
    void promise.then(clear, clear);
    return promise;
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
      input = captureExecutionInput(userId, input);
      watchUser(userId);
      if (!input.retryOfTaskId) return trackStart(userId, () => startTask(userId, input));
      const requestFingerprint = cogSeedRequestFingerprint('create', input);
      const replacement = () => reserveSourceOperation(
        userId,
        input.retryOfTaskId,
        'replacement',
        input.requestId,
        requestFingerprint,
        async () => {
          const source = await settleReplacementSource(userId, input.retryOfTaskId!);
          if (source.recoveredResult) return source.task;
          if (input.isCurrent && !input.isCurrent()) throw new Error('native admission changed');
          return startTask(userId, input);
        },
      );
      return replacement();
    },

    async startPlannedCogSeedTask(userId, taskId, input) {
      input = captureExecutionInput(userId, input);
      watchUser(userId);
      return trackStart(userId, () => startPlannedTask(userId, taskId, input));
    },

    async retryCogSeedTask(userId, taskId, requestId) {
      const isCurrent = captureExecutionInput<{ isCurrent?: () => boolean }>(userId, {}).isCurrent!;
      watchUser(userId);
      const requestFingerprint = cogSeedRequestFingerprint('retry', { taskId });
      return reserveSourceOperation(
        userId,
        taskId,
        'replacement',
        requestId,
        requestFingerprint,
        async () => {
          // Reserve first so a slower source read cannot reverse the user's
          // retry/resume order. Verify guest scope before any settlement.
          const original = await readCogSeedTask(userId, taskId);
          if (isServiceGuestConversationId(original?.conversationId)) {
            await resolveServiceExecutionTask(userId, original!);
            throw new Error('service_execution_retry_requires_new_verified_call');
          }
          const source = await settleReplacementSource(userId, taskId);
          if (source.recoveredResult) return source.task;
          return retryTask(userId, taskId, requestId, isCurrent);
        },
      );
    },

    async waitForTaskTurn(userId, taskId) {
      if (!await readCogSeedTask(userId, taskId)) throw new Error('CogSeed task not found');
      await activeRunPromises.get(taskId);
    },

    resumeCogSeedTask: createTaskResumer({
      watchUser, reserveSourceOperation, activeRunPromises, resultDeliveryStore, recoverResultDelivery, launchTask, options,
    }),

    async retryCogSeedResultDelivery(userId, taskId) {
      watchUser(userId);
      const initial = await readCogSeedTask(userId, taskId);
      if (!initial) throw new Error('CogSeed task not found');
      return recoverResultDelivery(userId, initial);
    },

    async steerCogSeedTask(userId, taskId, input) {
      try { watchUser(userId); } catch { throw steerError('steer_account_changed', 'the active account changed before steering'); }
      const content = String(input.content || '').trim();
      if (!content || content.length > 4_000) throw steerError('steer_content_invalid', 'steering content must be non-empty and at most 4000 characters');
      const contentDigest = steerContentDigest(content);
      // Ownership is checked before the idempotency receipt so a caller can
      // never observe another account's steering record by guessing ids.
      const task = await readCogSeedTask(userId, taskId);
      if (!task || task.ownerId !== userId) throw steerError('steer_task_not_found', 'CogSeed task not found');
      const prior = steering.byRequest(taskId, input.requestId);
      if (prior) {
        if (steering.requestDigest(taskId, input.requestId) !== contentDigest) {
          throw steerError('steer_request_conflict', 'the same steering request id was submitted with different content');
        }
        return { taskId, ...prior };
      }
      if (terminal(task) || task.status !== 'running') {
        throw steerError('steer_task_not_running', 'the original task is no longer running; it was left unchanged');
      }
      const controller = activeRuns.get(taskId);
      const runId = steering.activeRunId(taskId);
      if (!controller || controller.signal.aborted || !runId) {
        throw steerError('steer_task_not_running', 'the original task has no live runtime lease; it was left unchanged');
      }
      let account: () => void;
      try {
        account = captureSessionAccountGuard(userId);
        account();
      } catch {
        throw steerError('steer_account_changed', 'the active account changed before steering');
      }
      if (task.conversationId) {
        const conversation = await (await import('../chats')).getConversation(userId, task.conversationId).catch(() => undefined);
        if (!conversation) throw steerError('steer_conversation_unavailable', 'the original conversation is unavailable');
        if ((conversation.space_id ?? null) !== (task.spaceId ?? null)) {
          throw steerError('steer_space_changed', 'the original conversation moved to another space; it was left unchanged');
        }
      }
      try { account(); } catch { throw steerError('steer_account_changed', 'the active account changed before steering'); }
      const latest = await readCogSeedTask(userId, taskId);
      if (!latest || terminal(latest) || latest.status !== 'running'
        || activeRuns.get(taskId) !== controller || steering.activeRunId(taskId) !== runId) {
        throw steerError('steer_task_not_running', 'the original task ended before steering was admitted; it was left unchanged');
      }
      if ((latest.spaceId ?? null) !== (task.spaceId ?? null)) {
        throw steerError('steer_space_changed', 'the original task moved to another space; it was left unchanged');
      }
      const messageId = `steer_${genId12()}`;
      return steering.submit({
        taskId,
        runId,
        requestId: input.requestId,
        messageId,
        contentDigest,
        deliver: (id) => runtime.steer?.(userId, runId, id, content) === true,
      });
    },

    async steerStatus(userId, taskId, requestIds) {
      watchUser(userId);
      const task = await readCogSeedTask(userId, taskId);
      if (!task || task.ownerId !== userId) throw steerError('steer_task_not_found', 'CogSeed task not found');
      return steering.status(taskId, requestIds);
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
        // Let a launch already admitted by this user finish before taking the
        // recovery admission. This preserves the live executor ownership that
        // the launch is about to register.
        const starts = pendingStartPromises.get(userId);
        if (starts?.size) await Promise.allSettled([...starts]);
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
      return pendingStarts > 0 || hasSourceOperation() || activeRunPromises.size > 0;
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
        await Promise.allSettled([...activeRunPromises.values(), ...detachedProjections]);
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
        unsubscribeBackgroundJobs();
        await runtimeHealthWatchdog?.shutdown();
        const launching = [...launchClaims.values()];
        for (const signal of activeRuns.values()) signal.abort('runtime_shutdown');
        await Promise.allSettled(launching);
        for (const signal of activeRuns.values()) signal.abort('runtime_shutdown');
        await runtime.shutdown();
        await Promise.allSettled([...activeRunPromises.values(), ...detachedProjections]);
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
