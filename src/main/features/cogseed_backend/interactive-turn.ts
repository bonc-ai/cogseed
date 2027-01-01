import { taskLearningMetadata, type TaskLearningMetadata } from './types';
import type { CogSeedRuntimeController } from './runtime-controller';
import {
  buildCogSeedAgentRuntimeContext,
  resolveCogSeedAgentExecutionContext,
  type CogSeedAgentExecutionContext,
} from './agent-execution-context';
import { getOrCreateCogSeedAgentSession } from './session-store';
import { isRuntimeOwnedCogSeedTask, readLatestCogSeedTaskForAgent } from './task-store';
import {
  CogSeedFollowupNotRuntimeOwnedError,
  isCogSeedGroupChatTaskAdmissionError,
} from './followup-errors';
import { assertCogSeedAgentId, assertCogSeedConversationId, assertCogSeedRequestId, assertCogSeedUserId } from './paths';
import type { CogSeedTaskRecord } from './types';

const MAX_VISIBLE_CONTEXT_CHARS = 12_000;

export interface StartCogSeedInteractiveFollowupInput extends TaskLearningMetadata {
  /** Host routine intent; ordinary continuations keep their owner routing. */
  requireFreshRoot?: boolean;
  browserTask?: boolean;
  /** Host-confirmed source only; never renderer task selection. */
  exactTaskId?: string;
  nativeFormMessageId?: string;
  isCurrent?: () => boolean;
  onAccepted?: () => void;
  groupChatSourceMessageId?: string;
  conversationId: string;
  agentId: string;
  requestId: string;
  task: string;
  visibleContext?: string;
  groupChatRunId?: string;
  attachments?: unknown[];
  workingDir?: string;
}

export interface StartCogSeedInteractiveFollowupDeps {
  runtimeController?: Pick<CogSeedRuntimeController, 'startCogSeedTask'> & Partial<Pick<CogSeedRuntimeController, 'resumeCogSeedTask'>>;
  resolveExecutionContext?: (
    userId: string,
    agentId: string,
    conversationId: string,
  ) => Promise<CogSeedAgentExecutionContext>;
}

export async function startCogSeedInteractiveFollowup(
  userId: string,
  input: StartCogSeedInteractiveFollowupInput,
  deps: StartCogSeedInteractiveFollowupDeps = {},
): Promise<CogSeedTaskRecord> {
  const current = () => { if(input.isCurrent && !input.isCurrent())throw new Error('native admission changed'); };
  current();
  assertCogSeedUserId(userId);
  const conversationId = assertCogSeedConversationId(input.conversationId);
  const agentId = assertCogSeedAgentId(input.agentId);
  const requestId = assertCogSeedRequestId(input.requestId);
  const task = String(input.task || '').trim();
  if (!task) throw new Error('CogSeed follow-up task is required');
  const session = await getOrCreateCogSeedAgentSession(userId, conversationId, agentId);
  let parent = input.exactTaskId ? await (await import('./task-store')).readCogSeedTask(userId,input.exactTaskId) : await readLatestCogSeedTaskForAgent(userId, conversationId, agentId);
  let browserSpace: string | undefined;
  if (input.browserTask) {
    if (input.exactTaskId || input.requireFreshRoot || !input.isCurrent ||
      (parent && !['completed', 'cancelled', 'failed'].includes(parent.status))) throw new Error('browser task requires an idle assistant');
    const binding = await (await import('../personal_bot')).getPersonalBotBinding(userId, conversationId);
    if (!binding?.availability.canSend || binding.agentId !== agentId) throw new Error('browser task binding changed');
    browserSpace = binding.spaceId ?? undefined;
    parent = null;
  }
  if(input.exactTaskId && (!parent || parent.ownerId!==userId || parent.conversationId!==conversationId || parent.agentId!==agentId || parent.groupChatRunId!==input.groupChatRunId))throw new Error('native form exact task mismatch');
  if(input.requireFreshRoot && parent)throw new Error('routine_fresh_root_conflict');
  // Owner principle: the executor that produced the asking turn continues it.
  // A Group Chat projection task shares the task schema but is executed by the
  // Group Chat bus; resuming it from the Runtime would be refused downstream
  // and turn a valid answer into a failed turn. Signal the caller to dispatch
  // through Group Chat instead (the bus falls back to its normal path).
  if (parent && !isRuntimeOwnedCogSeedTask(parent)) {
    throw new CogSeedFollowupNotRuntimeOwnedError('group-chat-owned', parent.taskId);
  }
  const resolveContext = deps.resolveExecutionContext ?? resolveCogSeedAgentExecutionContext;
  const executionContext = await resolveContext(userId, agentId, conversationId);
  const executionCurrent = () => { current(); executionContext.assertSkillInstructionsCurrent?.(); return true; };
  const workingDir = input.workingDir || parent?.workingDir
    || await (await import('../group_chat/conv_workspace')).getConversationWorkspacePath(userId, conversationId);
  const context: unknown[] = [...buildCogSeedAgentRuntimeContext(executionContext)];
  if (input.browserTask) context.push({ type: 'text', label: 'Browser request',
    content: 'Use the isolated browser to open the requested public page. Pause for human verification. Never request passwords or verification codes in chat.' });
  const visibleContext = String(input.visibleContext || '').trim();
  if (visibleContext) {
    context.push({
      type: 'text',
      label: 'Visible Group Chat context',
      content: visibleContext.slice(0, MAX_VISIBLE_CONTEXT_CHARS),
    });
  }
  current();
  const controller = deps.runtimeController ?? (await import('./runtime-controller')).cogseedRuntimeController;
  if (parent && ['waiting_user', 'recoverable'].includes(parent.status) && controller.resumeCogSeedTask) {
    try {
      return await controller.resumeCogSeedTask(userId, parent.taskId, {
        requestId, continuation: task, context,
        ...taskLearningMetadata(parent),
        isCurrent: executionCurrent,
        ...(input.onAccepted ? {onAccepted:input.onAccepted} : {}),
        ...(input.nativeFormMessageId ? {nativeFormMessageId:input.nativeFormMessageId} : {}),
        ...(input.groupChatRunId ? { groupChatRunId: input.groupChatRunId } : {}),
        ...(input.groupChatSourceMessageId ? { shellOutputSourceMessageId: input.groupChatSourceMessageId } : {}),
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        workingDir,
      });
    } catch (error) {
      // Defence in depth: the pre-check above covers today's data shape; a
      // concurrent task transition could still surface the Runtime refusal.
      // Translate it into the same "let Group Chat own this" signal instead of
      // failing the user's answer.
      if (isCogSeedGroupChatTaskAdmissionError(error)) {
        throw new CogSeedFollowupNotRuntimeOwnedError('group-chat-owned', parent.taskId);
      }
      throw error;
    }
  }
  if(input.exactTaskId)throw new Error('native form original task is not resumable');
  // 执行后端判定与 wake-dispatcher 对齐：runtime.kind 归一后外接智能体一律
  // 'p3394-gateway'（legacy 'cli' 兼容）——只认 'cli' 会把网关型智能体误判
  // 成 cogseed-native 由内置模型代答（CLI 从未被调用：模型/强度控制全部
  // 无效，回复口径也与真实 CLI 不符）。
  const rt = executionContext.runtime as {
    kind?: string; cli?: string; model?: string;
    custom_args?: string[]; cli_provider_id?: string;
  };
  if (input.browserTask && rt.kind && rt.kind !== 'in_process') throw new Error('browser task requires a native assistant');
  const isLocalCli = rt.kind === 'cli' || rt.kind === 'p3394-gateway';
  current();
  return controller.startCogSeedTask(userId, {
    ...taskLearningMetadata(input),
    ...(input.requireFreshRoot ? {requireFreshRoot:true} : {}),
    isCurrent: executionCurrent,
    ...(input.onAccepted ? {onAccepted:input.onAccepted} : {}),
    ...(input.groupChatSourceMessageId ? {groupChatSourceMessageId:input.groupChatSourceMessageId} : {}),
    requestId,
    task,
    conversationId,
    agentId,
    sessionId: session.sessionId,
    ...(browserSpace ? { spaceId: browserSpace } : {}),
    ...(input.groupChatRunId ? { groupChatRunId: input.groupChatRunId } : {}),
    ...(parent ? { parentTaskId: parent.taskId } : {}),
    executionKind: isLocalCli ? 'local-cli' : 'cogseed-native',
    ...(isLocalCli ? {
      localCli: {
        cli: rt.cli,
        agentName: executionContext.agentName,
        ...(rt.model ? { model: rt.model } : {}),
        ...(rt.custom_args?.length ? { customArgs: rt.custom_args } : {}),
        ...(rt.cli_provider_id ? { cliProviderId: rt.cli_provider_id } : {}),
        // 网关型外接智能体：与 wake/对话派发同一条托管 gateway 执行路径。
        ...(rt.kind === 'p3394-gateway' ? { viaP3394Gateway: true } : {}),
      },
    } : {}),
    ...(executionContext.skillList !== undefined ? { allowedSkillIds: executionContext.skillList } : {}),
    context,
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    workingDir,
  });
}
