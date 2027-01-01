/**
 * Main-process assembly of confirmed recall ability assets for CogSeed Runtime
 * tasks.
 *
 * The CogSeed Runtime worker is an isolated process and must never read the
 * recall store itself. The main process reads confirmed projections here and
 * ships the assembled text block through the existing `context` slot of the
 * Runtime JSONL protocol — the same path `resolveRuntimeCapabilities` uses
 * for trusted host capabilities ("never accepted from external callers").
 *
 * On Runtime acknowledgement, record the ContextReuseReceipt and
 * one InjectionReceipt per injected asset. Host task/execution coordinates bind
 * new runtime receipts to the persisted terminal result, not a UI message.
 * Never candidates, assets, or projections. Record both receipts at the
 * injection site so terminal transfer proofs refer to the exact loaded assets.
 */

import { safeId } from '../../storage';
import { createReadInputProof } from '../../util/read-input-proof';
import type { CogSeedTaskRecord } from './types';
import type { AssetRuntimeContext } from '../cognition/runtime-eligibility';
import { createLogger } from '../../logger';
import { readDisabledSets } from '../component_enabled';
import type { RuntimeContextItem } from '../cogseed_runtime/protocol';
import { buildDispatchedAssetsPromptBlock } from '../cognition/harness/context-block';
import { runtimeResultAnchor } from '../cognition/runtime-result-content';

const log = createLogger('cogseed-backend:runtime-asset-context');

/** Bounded size for the assembled asset block shipped to the Runtime worker.
 *  Recall's own `buildConfirmedProjectionPromptBlock` caps at 14k; keep the
 *  worker-facing contract slightly above that so recall-level limits remain
 *  authoritative, while this module still enforces a hard ceiling. */
export const MAX_RUNTIME_ASSET_CONTEXT_CHARS = 16_000;

/** These callbacks stay on the host. Only the items cross the worker boundary. */
export interface RuntimeContextAssembly {
  items: RuntimeContextItem[];
  assertCurrent?: () => void;
  recordDelivery?: () => Promise<void>;
}

export interface RuntimeAssetContextAssembly extends RuntimeContextAssembly {
  assetIds: string[];
  omittedAssetIds?: string[];
}

export type RuntimeDispatchedAssetContextAssembly = RuntimeAssetContextAssembly;

export interface RuntimeOntologyContextInput {
  taskText: string;
  purpose?: string;
  taskKind?: string;
  topicQuery?: string;
  executionId?: string;
  agentId?: string;
  projectId?: string;
  workspaceId?: string;
  resolvedWorkspaceId?: string | null;
  conversationKind?: string;
  fileKinds?: string[];
  allowedSkillIds?: readonly string[];
  injectedAssetIds?: string[];
}

export interface DispatchedRuntimeAssetContextInput {
  agentId?: string;
  taskText: string;
  purpose: string;
  taskId?: string;
  executionId?: string;
  projectId?: string;
  workspaceId?: string;
  conversationKind?: string;
}

/**
 * 一个会话属于个人 Bot 时，装配该 Bot 已确认的规则引用。
 *
 * 只返回真正被 Recall 接受、且当前版本仍等于确认版本的引用；任何失败都
 * 退化为空（不阻断任务），并把丢弃原因留在日志里。
 */
async function _personalBotRuleBlock(
  userId: string,
  conversationId: string,
  runtimeContext: AssetRuntimeContext,
  taskId: string | undefined,
  executionId: string | undefined,
  supplied: ReadonlySet<string>,
  maxChars: number,
): Promise<{ block: string; assets: Array<{ id: string; version: string }>; assertCurrent: () => void } | null> {
  try {
    const rules = await import('../personal_bot_rules');
    const agentId = await rules.personalBotAgentIdForConversation(userId, conversationId);
    if (!agentId || (runtimeContext.agentId && runtimeContext.agentId !== agentId)) return null;
    const scope = await rules.personalBotRuleScope(userId, conversationId, agentId);
    if (taskId || executionId) {
      if (!safeId(taskId) || !safeId(executionId) || runtimeContext.agentId !== agentId
        || runtimeContext.workspaceId !== scope.workspaceId || runtimeContext.projectId !== scope.projectId
        || !runtimeContext.taskText?.trim()) return null;
    }
    const proof = createReadInputProof();
    const resolved = await rules.resolvePersonalBotRulesForRun(userId, agentId,
      { ...(taskId ? runtimeContext : {}), ...scope }, supplied, maxChars, proof);
    if (!resolved.promptBlock) {
      if (resolved.dropped.length) {
        log.info('personal bot rules not injected', {
          agent: agentId,
          dropped: resolved.dropped.map((item) => item.reason).join(','),
        });
      }
      return null;
    }
    proof.assertCurrent();
    return { block: resolved.promptBlock, assets: resolved.assets, assertCurrent: proof.assertCurrent };
  } catch (error) {
    log.warn('personal bot rule injection failed', { error: (error as Error).message });
    return null;
  }
}

/**
 * Assemble the explicit assets granted by Commander for a Runtime launch.
 *
 * This remains in the main-process asset assembler so every Recall read has a
 * single, auditable boundary before text crosses into the isolated worker.
 */
export async function buildDispatchedRuntimeAssetContextAssembly(
  userId: string,
  assetIds: string[],
  context: DispatchedRuntimeAssetContextInput,
): Promise<RuntimeDispatchedAssetContextAssembly> {
  try {
    const dispatched = await buildDispatchedAssetsPromptBlock(userId, assetIds, context);
    if (!dispatched.promptBlock) return { items: [], assetIds: [] };
    const { taskId, executionId } = context;
    const recordDelivery = taskId && executionId ? async () => {
      const { recordInjectionBatch } = await import('../cognition/injection-receipt');
      await recordInjectionBatch(userId, dispatched.assets.map(asset => ({ taskRunId: taskId,
        assetId: asset.id, assetVersion: asset.version, boundary: 'real', status: 'injected', channel: 'runtime',
        messageId: runtimeResultAnchor(executionId) })));
    } : undefined;
    return {
      items: [{
        type: 'text',
        label: 'Commander-dispatched ability assets',
        content: dispatched.promptBlock,
      }],
      assetIds: dispatched.assets.map(asset => asset.id),
      ...(recordDelivery ? { recordDelivery } : {}),
    };
  } catch (error) {
    log.warn('Commander-dispatched asset context assembly failed', { error: (error as Error).message });
    return { items: [], assetIds: [] };
  }
}

export async function buildDispatchedRuntimeAssetContext(
  userId: string,
  assetIds: string[],
  context: DispatchedRuntimeAssetContextInput,
): Promise<RuntimeContextItem[]> {
  return (await buildDispatchedRuntimeAssetContextAssembly(userId, assetIds, context)).items;
}

/**
 * Assemble confirmed reusable ability assets for a CogSeed Runtime task.
 *
 * Returns an empty array when the conversation has no confirmed projection,
 * when no asset is active, or on any recall read failure (soft failure: the
 * runtime task must still run without assets).
 */
export async function buildRuntimeAssetContextAssembly(
  userId: string,
  conversationId: string,
  taskId?: string,
  executionId?: string,
  runtimeContext: AssetRuntimeContext & {
    resolvedWorkspaceId?: string | null;
    injectedAssetIds?: readonly string[];
    skipPersonalRules?: boolean;
  } = {},
): Promise<RuntimeAssetContextAssembly> {
  const supplied = new Set(runtimeContext.injectedAssetIds);
  let block: string;
  let citations: Array<{ assetId: string; version: string; projectionId: string }> = [];
  try {
    const { resolveConversationPinnedContext } = await import('../cognition/pinned-context');
    const pinned = await resolveConversationPinnedContext(
      userId,
      conversationId,
      { ...runtimeContext, ...(taskId ? { taskRunId: taskId } : {}) },
      supplied,
    );
    for (const citation of pinned.citations) {
      supplied.add(citation.assetId);
      if (citation.recordId) supplied.add(citation.recordId);
    }
    block = pinned.promptBlock;
    citations = pinned.citations.map((citation) => ({
      assetId: citation.assetId,
      version: citation.version,
      projectionId: citation.projectionId,
    }));
  } catch (error) {
    log.warn('runtime asset context assembly failed', { error: (error as Error).message });
    return { items: [], assetIds: [] };
  }
  // 个人 Bot 的规则引用：正文仍在 Recall，这里只把用户确认过的引用按当前
  // 版本与用途再装配一次；版本对不上或已撤销的引用不进入 block。
  const personalBotBlock = !runtimeContext.skipPersonalRules && await _personalBotRuleBlock(
    userId, conversationId, runtimeContext, taskId, executionId, supplied,
    MAX_RUNTIME_ASSET_CONTEXT_CHARS - block.length - (block ? 2 : 0),
  );
  if (personalBotBlock) {
    block = block ? `${block}\n\n${personalBotBlock.block}` : personalBotBlock.block;
    citations.push(...personalBotBlock.assets.map((asset) => ({
      assetId: asset.id,
      version: asset.version,
      projectionId: 'personal-bot-rules',
    })));
  }
  const assetIds = [...new Set(citations.map((citation) => citation.assetId).filter(Boolean))];
  if (!block) return { items: [], assetIds: [] };
  // A whole block is either supplied or omitted; never cut its final exception
  // while recording every asset as successfully supplied.
  if (block.length > MAX_RUNTIME_ASSET_CONTEXT_CHARS) {
    return { items: [], assetIds: [], omittedAssetIds: assetIds };
  }
  // 回执键与终态事件对齐：`recall-bridge` 用 taskId 作为 reuse turn id，
  // `terminal-proof.collectLoadedAssetsFromReceipts` 按 `turn-<id>` 回读。
  // 只有真的注入了资产（citations 非空）才落——没有注入就不该有加载凭证。
  const recordDelivery = taskId && assetIds.length ? async () => {
    try {
      const { prepareReceipt } = await import('../p3394/context-reuse-receipt');
      await prepareReceipt(
        userId,
        {
          executionId: `turn-${taskId}`,
          targetSessionId: conversationId,
          reusedRefs: assetIds,
          omittedRefs: [],
          permissionMode: 'read-only',
          allowedScopes: ['cognition:projection'],
          boundary: 'real',
        },
        { sessionId: conversationId },
      ).catch(() => undefined);
    } catch (error) {
      // 回执落库失败不阻断任务启动——只是这次不产生迁移凭证。
      log.warn('runtime asset reuse receipt failed', { error: (error as Error).message });
    }
    // Runtime has no required group-chat message. New host launches supply the
    // execution identity, so the receipt can use a stable terminal-result
    // anchor; historical three-argument callers retain their old receipt shape.
    try {
      const { recordInjectionBatch } = await import('../cognition/injection-receipt');
      await recordInjectionBatch(userId, citations.map((citation) => ({
        assetId: citation.assetId,
        assetVersion: citation.version,
        taskRunId: taskId,
        boundary: 'real',
        status: 'injected',
        channel: executionId ? 'runtime' : 'projection',
        ...(executionId ? { messageId: runtimeResultAnchor(executionId), projectionId: citation.projectionId } : {}),
      })));
    } catch (error) {
      log.warn('runtime asset injection receipts failed', { error: (error as Error).message });
    }
  } : undefined;
  return {
    ...(recordDelivery ? { recordDelivery } : {}),
    ...(personalBotBlock ? { assertCurrent: personalBotBlock.assertCurrent } : {}),
    items: [{
      type: 'text',
      label: 'Confirmed reusable ability assets',
      content: block,
    }],
    assetIds,
  };
}

export async function buildRuntimeAssetContext(
  userId: string,
  conversationId: string,
  taskId?: string,
  executionId?: string,
  runtimeContext: import('../cognition/runtime-eligibility').AssetRuntimeContext = {},
): Promise<RuntimeContextItem[]> {
  return (await buildRuntimeAssetContextAssembly(userId, conversationId, taskId, executionId, runtimeContext)).items;
}

/** Direct consumers take delivery here. Queued launches wait for a worker acknowledgement. */
export async function buildRuntimeOntologyContext(
  userId: string,
  taskId: string,
  input: RuntimeOntologyContextInput,
): Promise<RuntimeContextItem[]> {
  const assembly = await buildRuntimeOntologyAssembly(userId, taskId, input);
  await assembly.recordDelivery?.();
  assembly.assertCurrent?.();
  return assembly.items;
}

async function buildRuntimeOntologyAssembly(
  userId: string,
  taskId: string,
  input: RuntimeOntologyContextInput,
): Promise<RuntimeContextAssembly> {
  try {
    const { prepareCognitionBeforeTurn, recordOntologyMdReadReceipt } = await import('../cognition/harness/cognition-harness');
    const { ontologyMdReadRef, ontologyMdTaskContext } = await import('../cognition/ontology-md/task-read');
    const turnText = [input.taskText, input.topicQuery, input.purpose, input.taskKind].filter(Boolean).join('\n');
    const harness = await prepareCognitionBeforeTurn({
      userId, cid: taskId, fromUser: true, turnText, markdownOnly: true,
      ...ontologyMdTaskContext(input),
      injectedAssetIds: input.injectedAssetIds,
      allowedSkillIds: new Set(input.allowedSkillIds),
      disabledSkillIds: readDisabledSets(userId).skills,
    });
    harness.assertCurrent();
    if (!harness.promptAppend) return { items: [] };
    const refs = harness.standingItems.flatMap(item => {
      const ref = ontologyMdReadRef(item.moduleId, item.recordId, item.version, item.kind);
      return ref ? [ref] : [];
    });
    return {
      items: [{ type: 'text', label: 'Task ontology', content: harness.promptAppend }],
      assertCurrent: harness.assertCurrent,
      recordDelivery: async () => { await recordOntologyMdReadReceipt(userId, taskId, refs, input.executionId); },
    };
  } catch (error) {
    log.warn('runtime ontology context assembly failed', { error: (error as Error).message });
    return { items: [] };
  }
}

// Interactive turns carry a parent for trace continuity. Only the same assistant
// in its own conversation and session may reuse that thread's personal grants.
async function isPersonalFollowup(userId: string, task: CogSeedTaskRecord, conversationId: string): Promise<boolean> {
  if (!task.parentTaskId || !task.agentId || task.conversationId !== conversationId) return false;
  const { readCogSeedTask } = await import('./task-store');
  const parent = await readCogSeedTask(userId, task.parentTaskId).catch(() => null);
  return !!parent && parent.ownerId === userId && parent.agentId === task.agentId
    && parent.conversationId === conversationId && parent.sessionId === task.sessionId
    && parent.runtimeSessionId === task.runtimeSessionId && !parent.coordinationId && !parent.coordinationDepth;
}

/** Keep proof and acknowledgement callbacks paired with the blocks actually sent. */
export async function buildRuntimeLaunchAssets(
  userId: string, task: CogSeedTaskRecord, taskText: string, conversationId: string | undefined,
  ontologyGoal: string, deferKstarContext: boolean,
) {
  const conversation = conversationId ? await (await import('../chats')).getConversation(userId, conversationId).catch(() => undefined) : undefined;
  const assetScope = { ...(task.agentId ? { agentId: task.agentId } : {}), taskText, purpose: taskText,
    ...(conversation?.project_id ? { projectId: conversation.project_id } : {}),
    ...(conversation?.space_id || task.spaceId ? { workspaceId: conversation?.space_id || task.spaceId } : {}),
    ...(conversation?.kind ? { conversationKind: conversation.kind } : {}) };
  const scope = { ...assetScope, ...(conversation && !conversation.deleted_at && (!task.spaceId || task.spaceId === conversation.space_id)
    ? { resolvedWorkspaceId: conversation.space_id || null } : {}) };
  const injectedAssetIds = new Set<string>();
  const items: RuntimeContextItem[] = [];
  const checks: Array<() => void> = [];
  const receipts: Array<() => Promise<void>> = [];
  function append(block: RuntimeContextAssembly) {
    if (!block.items.length) return;
    items.push(...block.items);
    if (block.assertCurrent) checks.push(block.assertCurrent);
    if (block.recordDelivery) receipts.push(block.recordDelivery);
  }
  if (task.abilityAssetIds?.length) {
    const dispatchedAssembly = await buildDispatchedRuntimeAssetContextAssembly(userId, task.abilityAssetIds, {
      taskId: task.taskId, executionId: task.executionId,
      ...assetScope,
    });
    append(dispatchedAssembly);
    for (const assetId of dispatchedAssembly.assetIds) injectedAssetIds.add(assetId);
  }
  const delegated = !!task.coordinationId || (task.coordinationDepth ?? 0) > 0;
  const childTask = Boolean(task.parentTaskId) || (task.coordinationDepth ?? 0) > 0;
  const receptionTask = conversationId
    ? await (await import('./runtime-tool-policy'))
      .isA2AReceptionRequest(userId, task.requestId, task.runtimeSessionId).catch(() => true)
    : false;
  if (conversationId && !deferKstarContext) {
    const personalTurn = !delegated && !receptionTask && (!task.parentTaskId
      || (conversation?.personal_bot_agent_id === task.agentId && await isPersonalFollowup(userId, task, conversationId)));
    const assetAssembly = await buildRuntimeAssetContextAssembly(
      userId, conversationId, task.taskId, task.executionId, {
        ...scope,
        injectedAssetIds: [...injectedAssetIds],
        skipPersonalRules: !personalTurn || task.executionKind === 'local-cli'
          || !conversation || !!conversation.deleted_at || !!(task.spaceId && task.spaceId !== conversation.space_id),
      },
    );
    append(assetAssembly);
    for (const assetId of assetAssembly.assetIds) injectedAssetIds.add(assetId);
  }
  if (conversationId && !childTask && !receptionTask && !deferKstarContext) {
    const ontology = await buildRuntimeOntologyAssembly(userId, task.taskId, {
      ...scope, purpose: ontologyGoal || taskText,
      ...(ontologyGoal ? { topicQuery: ontologyGoal } : {}),
      ...(task.executionId ? { executionId: task.executionId } : {}),
      allowedSkillIds: task.allowedSkillIds,
      injectedAssetIds: [...injectedAssetIds],
    });
    append(ontology);
  }
  return { items, childTask, receptionTask, delivery: { checks, receipts } };
}

export interface RuntimeRulePointerScope {
  agentId?: string;
  workspaceId?: string;
  projectId?: string;
  resolvedWorkspaceId?: string | null;
  conversationKind?: string;
  taskText?: string;
  purpose?: string;
}

function formatMarkdownRulePointerLines(
  pointers: ReadonlyArray<{ recordId: string; moduleId: string; title: string; applicableWhen: readonly string[]; moduleMoreCount?: number }>,
  options: { maxPointers?: number; maxChars?: number; maxLineChars?: number } = {},
): string {
  const maxPointers = Math.max(1, options.maxPointers ?? 12);
  const maxChars = options.maxChars ?? 1_650;
  const maxLineChars = options.maxLineChars ?? 550;
  const lines: string[] = [];
  const annotatedModules = new Set<string>();
  let used = 0;
  for (const pointer of pointers.slice(0, maxPointers)) {
    const conditions = pointer.applicableWhen
      .slice(0, 4)
      .map(condition => String(condition ?? '').replace(/\s+/g, ' ').trim().slice(0, 120))
      .filter(Boolean)
      .join('; ');
    const moreHint = pointer.moduleMoreCount && pointer.moduleMoreCount > 0 && !annotatedModules.has(pointer.moduleId)
      ? `; +${pointer.moduleMoreCount} more in module`
      : '';
    if (moreHint) annotatedModules.add(pointer.moduleId);
    let line = `- ${pointer.title} (recordId: ${pointer.recordId}; module: ${pointer.moduleId}${moreHint}`
      + `${conditions ? `; applies_when: ${conditions}` : ''})`;
    if (line.length > maxLineChars) line = `${line.slice(0, maxLineChars - 1)}…`;
    const nextLength = used + (lines.length ? 1 : 0) + line.length;
    if (nextLength > maxChars) break;
    lines.push(line);
    used = nextLength;
  }
  return lines.join('\n');
}

/** Pointer-only joint-v1 context. No body/read/use receipt is produced here.
 * A refresh rechecks the original admitted records without ranking a second
 * time; the controller separately re-derives live task/conversation scope. */
export async function buildRuntimeRulePointerContext(
  userId: string,
  conversationId: string,
  taskText: string,
  scope: RuntimeRulePointerScope,
  allowedSkillIds: readonly string[] = [],
): Promise<{ refresh: () => Promise<RuntimeContextAssembly> }> {
  const { prepareCognitionBeforeTurn } = await import('../cognition/harness/cognition-harness');
  const { ontologyMdReadRef, ontologyMdTaskContext } = await import('../cognition/ontology-md/task-read');
  const markdown = await prepareCognitionBeforeTurn({
    userId, cid: conversationId, fromUser: true, turnText: taskText, markdownOnly: true,
    ...ontologyMdTaskContext(scope),
    allowedSkillIds: new Set(allowedSkillIds),
    disabledSkillIds: readDisabledSets(userId).skills,
  }).catch(error => {
    log.warn('markdown rule pointer context unavailable', { error: (error as Error).name });
    return undefined;
  });
  const markdownPointers = [
    ...(markdown?.rulePointers ?? []),
    ...(markdown?.standingItems ?? []).filter(item => item.kind === 'rule').map(item => ({
      recordId: item.recordId, moduleId: item.moduleId, title: item.title,
      strength: item.strength ?? 'required', match: 'content' as const, score: 0,
      applicableWhen: [], forbiddenWhen: [],
    })),
  ].filter(pointer => ontologyMdReadRef(pointer.moduleId, pointer.recordId, 1, 'rule'))
    .map(pointer => ({ ...pointer, moduleId: `md:${pointer.moduleId}` }));
  const renderMarkdown = (): RuntimeContextAssembly => {
    if (!markdown || !markdownPointers.length && !markdown.linkedSkillBlock) return { items: [] };
    try { markdown.assertCurrent(); }
    catch {
      return { items: [{ type: 'text', label: 'Markdown rule pointers',
        content: 'Markdown rule pointer coverage changed. Refresh with ontology_task_query before using these rules.' }] };
    }
    const lines = formatMarkdownRulePointerLines(markdownPointers, { maxChars: 1_650, maxLineChars: 550 });
    if (!lines && !markdown.linkedSkillBlock) return { items: [] };
    return { assertCurrent: markdown.assertCurrent, items: [{ type: 'text', label: 'Markdown rule pointers', content: [
      ...(lines ? ['### Stored Markdown rules',
        lines,
        'Read the exact rule with ontology_task_query using query=recordId and module_id=module. Check any conditions and exceptions before use.'] : []),
      ...(markdown.linkedSkillBlock ? ['### Related Skills', markdown.linkedSkillBlock] : []),
    ].join('\n') }] };
  };
  return { refresh: async () => renderMarkdown() };
}
