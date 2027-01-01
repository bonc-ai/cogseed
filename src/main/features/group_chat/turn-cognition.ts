/** Per-turn native cognition. No queue, dispatch, or cross-turn state. */
import { isDeepStrictEqual } from 'node:util';
import { createLogger } from '../../logger';
import { logErrorRef, maskId } from '../../util/log-redact';
import { readDisabledSets } from '../component_enabled';
import * as agentsFeat from '../agents';
import { buildDispatchedAssetsPromptBlock } from '../cognition/harness/context-block';
import type { RecallPromptCitation } from '../cognition/asset-read-filter';
import type { OntologyAnswerEvidenceBundle } from '../cognition/ontology-answer-validation';
import { USER_ID, type Actor } from './state';
import type { GroupMessage, RecallFallbackInfo } from './visibility';

const log = createLogger('group_chat.turn-cognition');

interface TurnCognitionInput {
  actor: Actor;
  item: {
    turnId: string;
    msgId: string;
    fromActorId: string;
    llmPayload: string;
    sourceMessageText?: string;
    internalControl?: boolean;
    nested?: boolean;
    originAutoTaskId?: string;
    committedProjectionId?: string;
    forecastId?: string;
    dispatchedAssetIds?: string[];
  };
  sessionId: string;
  systemPrompt: string;
  skillList?: string[];
  turnProjectId?: string;
  turnSpaceId?: string;
  turnConversationKind?: string;
  turnAttachmentMetadata: { attachmentTypes: string[] };
  terminalSourceScope?: GroupMessage['source_scope'];
  external: boolean;
  receptionTurn: boolean;
  isPersonalRoot?: boolean;
  rootTaskTracking?: boolean;
  turnLearningDenied?: boolean;
  rulePointerAccountFence: () => void;
  rootCognitionFence?: () => void;
  onReuse: () => void;
  onEscalated: (source: { taskId: string; requirementId?: string; projectionId?: string }) => void;
}

// The prompt and scope can change at the last delivery check. Keep one
// turn-local state object, never a copy of the pre-refresh fields.
interface TurnContext {
  systemPrompt: string;
  refreshRulePointerPrompt?: () => Promise<void>;
  assertRulePointerDelivery?: () => void;
  recallCitations: RecallPromptCitation[];
  recallFallback?: RecallFallbackInfo;
  recallProfileMemory: Array<{ id: string; source: string; version: string }>;
  recallProfileBlock: string;
  recallAnswerEvidence?: OntologyAnswerEvidenceBundle;
  recallTaskGoal: string;
  activeKstarTaskId?: string;
  markdownTaskScope?: { agentId: string; resolvedWorkspaceId: string | null };
  markdownStandingItems: Awaited<ReturnType<typeof import('../cognition/harness/cognition-harness').prepareCognitionBeforeTurn>>['standingItems'];
  dispatchedUsage: Array<{ assetId: string; assetVersion: string }>;
  turnReuseReceiptPrepared: boolean;
}

export async function prepareTurnCognition(
  uid: string, cid: string, input: TurnCognitionInput,
): Promise<Readonly<TurnContext>> {
  const turn: TurnContext = {
    systemPrompt: input.systemPrompt, recallCitations: [], recallProfileMemory: [],
    recallProfileBlock: '', recallTaskGoal: '', markdownStandingItems: [],
    dispatchedUsage: [], turnReuseReceiptPrepared: false,
  };
  // No receiver-private material on visitor turns, including descendants.
  // External gateways own their prompt and never receive these receipts.
  if (input.external || input.receptionTurn) return turn;
  if (input.actor.kind === 'commander' || input.rootCognitionFence) {
    await prepareRootRecall(uid, cid, input, turn);
    await composeRootPrompt(uid, cid, input, turn);
  } else {
    await prepareDelegatedPrompt(uid, cid, input, turn);
  }
  if (agentsFeat.isValidAgentId(input.actor.id)) await appendInheritedPrompt(uid, cid, input, turn);
  return turn;
}

// Projection and delegated grants share one receipt key per real execution.
// Only the writer of a prepared receipt may register it for completion.
async function recordProjectionReuse(
  uid: string, executionId: string, refs: string[], targetSessionId: string, sessionId: string,
  fence?: () => void,
): Promise<boolean> {
  try {
    const { prepareReceipt } = await import('../p3394/context-reuse-receipt');
    fence?.();
    const prepared = await prepareReceipt(uid, {
      executionId, targetSessionId, reusedRefs: refs, omittedRefs: [],
      permissionMode: 'read-only', allowedScopes: ['cognition:projection'], boundary: 'real',
    }, { sessionId });
    fence?.();
    return !!prepared;
  } catch (error) {
    fence?.();
    log.warn('Projection reuse receipt unavailable', { error: logErrorRef(error) });
    return false;
  }
}

async function prepareRootRecall(
  uid: string, cid: string, input: TurnCognitionInput, turn: TurnContext,
) {
  const { actor, item, sessionId, turnProjectId, turnSpaceId, turnConversationKind, rootCognitionFence, onReuse } = input;
  try {
    rootCognitionFence?.();
    const { resolveConversationPinnedContext } = await import('../cognition/pinned-context');
    const pinned = await resolveConversationPinnedContext(uid, cid, {
      agentId: actor.id,
      taskRunId: item.turnId,
      ...(turnProjectId ? { projectId: turnProjectId } : {}),
      ...(turnSpaceId ? { workspaceId: turnSpaceId } : {}),
      ...(turnConversationKind ? { conversationKind: turnConversationKind } : {}),
    });
    rootCognitionFence?.();
    if (pinned.citations.length) {
      turn.recallCitations = pinned.citations;
      if (await recordProjectionReuse(
        uid, `turn-${item.turnId}`, turn.recallCitations.map(c => c.assetId), sessionId, sessionId, rootCognitionFence,
      )) {
        turn.turnReuseReceiptPrepared = true;
        onReuse();
      }
    }
  } catch (error) {
    rootCognitionFence?.(); // revocation is fatal, never a fallback to stale context
    log.warn('Pinned context recall failed', { cid: maskId(cid), error: logErrorRef(error) });
  }
}

async function composeRootPrompt(
  uid: string, cid: string, input: TurnCognitionInput, turn: TurnContext,
) {
  const { actor, item, skillList, rulePointerAccountFence, rootCognitionFence, onReuse } = input;
  // 判断 7 的普通回合补充：只给本轮适用规则的指针，正文与读取回执仍由
  // cognition_ontology_query 产生；自动投影被 joint-v1 跳过时同样可用。
  let semanticRulePointerBlock = '';
  let markdownStandingBlock = '', markdownPointerBlock = '', linkedSkillBlock = '';
  let updateRulePointerContext = () => {};
  if (item.fromActorId === USER_ID && !item.nested && !item.internalControl) {
    const pointerFence = () => { rulePointerAccountFence(); rootCognitionFence?.(); };
    turn.assertRulePointerDelivery = pointerFence;
    pointerFence();
    const resolvePointerScope = async () => {
      pointerFence();
      const conversation = await (await import('../chats')).getConversation(uid, cid);
      pointerFence();
      if (!conversation || conversation.deleted_at) return undefined;
      return { agentId: actor.id, taskText: String(item.sourceMessageText || item.llmPayload || ''),
        workspaceId: conversation.space_id || undefined, resolvedWorkspaceId: conversation.space_id || null,
        projectId: conversation.project_id || undefined, conversationKind: conversation.kind };
    };
    turn.refreshRulePointerPrompt = async () => {
      semanticRulePointerBlock = '';
      turn.assertRulePointerDelivery = pointerFence;
      pointerFence();
      turn.markdownTaskScope = undefined;
      turn.markdownStandingItems = [];
      markdownStandingBlock = '';
      markdownPointerBlock = '';
      linkedSkillBlock = '';
      try {
        const scope = await resolvePointerScope();
        if (!scope) throw new Error('ontology workspace unavailable');
        const { prepareCognitionBeforeTurn } = await import('../cognition/harness/cognition-harness');
        const beforeTurn = await prepareCognitionBeforeTurn({
          userId: uid, cid, fromUser: true, markdownOnly: true,
          turnText: scope.taskText, taskGoal: turn.recallTaskGoal,
          projectId: scope.projectId, workspaceId: scope.workspaceId,
          agentId: scope.agentId, resolvedWorkspaceId: scope.resolvedWorkspaceId,
          ...(skillList !== undefined ? { allowedSkillIds: new Set(skillList) } : {}),
          disabledSkillIds: readDisabledSets(uid).skills,
        });
        if (!isDeepStrictEqual(scope, await resolvePointerScope())) throw new Error('ontology workspace changed');
        beforeTurn.assertCurrent();
        if (beforeTurn.standingItems.length) {
          const { ontologyMdReadRef } = await import('../cognition/ontology-md/task-read');
          const { recordOntologyMdReadReceipt } = await import('../cognition/harness/cognition-harness');
          pointerFence();
          beforeTurn.assertCurrent();
          const refs = beforeTurn.standingItems.flatMap(item => {
            const ref = ontologyMdReadRef(item.moduleId, item.recordId, item.version, item.kind);
            return ref ? [ref] : [];
          });
          const receipt = await recordOntologyMdReadReceipt(uid, item.turnId, refs);
          if (receipt.status === 'recorded') onReuse();
        }
        pointerFence();
        beforeTurn.assertCurrent();
        turn.markdownTaskScope = { agentId: scope.agentId, resolvedWorkspaceId: scope.resolvedWorkspaceId };
        turn.markdownStandingItems = beforeTurn.standingItems;
        markdownStandingBlock = beforeTurn.standingBlock;
        markdownPointerBlock = beforeTurn.rulePointerBlock;
        semanticRulePointerBlock = beforeTurn.semanticRulePointerBlock || '';
        linkedSkillBlock = beforeTurn.linkedSkillBlock;
        turn.assertRulePointerDelivery = () => {
          pointerFence();
          beforeTurn.assertCurrent();
        };
      } catch (error) {
        pointerFence();
        log.warn('Markdown ontology context unavailable', { cid: maskId(cid), error: logErrorRef(error) });
      }
      updateRulePointerContext();
    };
    pointerFence();
  }

  // 判断 7：知识检索不预注入。授权资产只留指针（确认投影的 id/标题/版本），
  // 正文由模型思考后用环内工具取；旧库发现目录、本体切片与经验清单一并退役。
  const knowledgePointers = turn.recallCitations.length
    ? turn.recallCitations.slice(0, 12).map((citation) => `- ${citation.title} (${citation.assetId} v${citation.version})`).join('\n')
    : '';
  const pointerParts = () => ({
    ...(markdownPointerBlock ? { rulePointers: markdownPointerBlock } : {}),
    ...(markdownStandingBlock ? { standingOntology: markdownStandingBlock } : {}),
    ...(linkedSkillBlock ? { linkedSkills: linkedSkillBlock } : {}),
    ...(semanticRulePointerBlock ? { semanticRulePointers: semanticRulePointerBlock } : {}),
  });
  let installedContext = '';
  try {
    const { composeAssetContextBlock } = await import('../cognition/harness/context-block');
    const compose = () => composeAssetContextBlock({
      ...(knowledgePointers ? { pointers: knowledgePointers } : {}),
      ...(turn.recallProfileBlock ? { profile: turn.recallProfileBlock } : {}), ...pointerParts(),
    });
    updateRulePointerContext = () => {
      const next = compose();
      if (installedContext) turn.systemPrompt = turn.systemPrompt.replace(installedContext, () => next);
      else if (next) turn.systemPrompt = `${turn.systemPrompt}\n\n${next}`;
      installedContext = next;
    };
    updateRulePointerContext();
  } catch (error) {
    log.warn('asset context compose failed', { cid: maskId(cid), error: logErrorRef(error) });
    if (turn.recallProfileBlock) turn.systemPrompt = `${turn.systemPrompt}\n\n${turn.recallProfileBlock}`;
    if (knowledgePointers) turn.systemPrompt = `${turn.systemPrompt}\n\n${knowledgePointers}`;
    updateRulePointerContext = () => {
      const next = [markdownStandingBlock, markdownPointerBlock, linkedSkillBlock,
        semanticRulePointerBlock ? `Stored rule candidates (applicability unknown/unconfirmed):\n${semanticRulePointerBlock}` : ''].filter(Boolean).join('\n');
      if (installedContext) turn.systemPrompt = turn.systemPrompt.replace(installedContext, () => next);
      else if (next) turn.systemPrompt = `${turn.systemPrompt}\n\n${next}`;
      installedContext = next;
    };
    updateRulePointerContext();
  }
}

async function prepareDelegatedPrompt(
  uid: string, cid: string, input: TurnCognitionInput, turn: TurnContext,
) {
  const { actor, item, turnProjectId, turnSpaceId, turnConversationKind, turnAttachmentMetadata, terminalSourceScope, onReuse } = input;
  // 统一 CognitionHarness Before-Turn 钩子扩展到子 Agent 与临时 Worker（仅非接访会话）。
  try {
    const { prepareCognitionBeforeTurn } = await import('../cognition/harness/cognition-harness');
    const resolvedWorkspaceId = terminalSourceScope ? terminalSourceScope.workspace_id : (turnSpaceId ?? undefined);
    const beforeTurn = await prepareCognitionBeforeTurn({
      userId: uid,
      cid,
      fromUser: true,
      turnText: String(item.sourceMessageText || item.llmPayload || '').trim(),
      ...(actor.kind === 'agent' ? { agentId: actor.id } : {}),
      ...(turnProjectId ? { projectId: turnProjectId } : {}),
      ...(turnSpaceId ? { workspaceId: turnSpaceId } : {}),
      ...(resolvedWorkspaceId !== undefined ? { resolvedWorkspaceId } : {}),
      ...(item.turnId ? { receiptRunId: item.turnId } : {}),
    });
    beforeTurn.assertCurrent();
    if (resolvedWorkspaceId !== undefined) {
      turn.markdownTaskScope = { agentId: actor.id, resolvedWorkspaceId };
    }
    turn.markdownStandingItems = beforeTurn.standingItems;
    if (beforeTurn.promptAppend) turn.systemPrompt = `${turn.systemPrompt}\n\n${beforeTurn.promptAppend}`;
  } catch (error) {
    log.warn('subagent cognition harness beforeTurn failed', { cid: maskId(cid), error: logErrorRef(error) });
  }
  if (item.dispatchedAssetIds?.length) {
    // Commander-granted assets only — no host-side Recall selection.
    try {
      const dispatched = await buildDispatchedAssetsPromptBlock(uid, item.dispatchedAssetIds, {
        ...(actor.kind === "agent" ? { agentId: actor.id } : {}),
        taskText: String(item.sourceMessageText || item.llmPayload || ''),
        purpose: String(item.sourceMessageText || item.llmPayload || ''),
        ...(turnProjectId ? { projectId: turnProjectId } : {}),
        ...(turnSpaceId ? { workspaceId: turnSpaceId } : {}),
        ...(turnConversationKind ? { conversationKind: turnConversationKind } : {}),
        ...(turnAttachmentMetadata.attachmentTypes.length
          ? { fileKinds: turnAttachmentMetadata.attachmentTypes }
          : {}),
      });
      if (dispatched.promptBlock) {
        turn.systemPrompt = `${turn.systemPrompt}\n\n${dispatched.promptBlock}`;
      }
      if (dispatched.assets.length) {
        turn.dispatchedUsage = dispatched.assets.map((asset) => ({
          assetId: asset.id,
          assetVersion: asset.version,
        }));
        const memberSession = `gmember-${cid}-${actor.id}`;
        if (await recordProjectionReuse(
          uid, `turn-${item.turnId}`, dispatched.assets.map(asset => asset.id),
          actor.kind === 'agent' ? memberSession : `gconv-${cid}`, memberSession,
        )) {
          turn.turnReuseReceiptPrepared = true;
          onReuse();
        }
      }
    } catch (error) {
      log.warn('Commander-dispatched asset injection failed', { cid: maskId(cid), error: logErrorRef(error) });
    }
  }
}

async function appendInheritedPrompt(
  uid: string, cid: string, input: TurnCognitionInput, turn: TurnContext,
) {
  const { actor, item, turnProjectId, onReuse } = input;
  try {
    const [{ selectInheritedCognition }, { buildInheritedCognitionPrompt }] = await Promise.all([
      import("../cognition/cognition-selection"),
      import("../cognition/inherited-cognition-prompt"),
    ]);
    const selection = await selectInheritedCognition(uid, actor.id, {
      ...(turnProjectId ? { projectId: turnProjectId } : {}),
    });
    // null = 这个 Agent 生成时还没有继承机制，和「继承了空」不是一回事，
    // 但对提示词而言都是没有可注入的内容。
    if (selection) {
      // 出生时冻结的术语表与认知一起注入，确保继承上下文中的术语含义完整。
      const rendered = buildInheritedCognitionPrompt(selection.selected, selection.glossary);
      if (rendered.promptBlock) {
        turn.systemPrompt = `${turn.systemPrompt}\n\n${rendered.promptBlock}`;
      }
      // 回执要在注入的同一处落，用同一份事实——分开算两次早晚会对不上。
      const { reuseRefsForTurn, truncatedByBudget } = await import(
        "../cognition/inherited-cognition-prompt"
      );
      // 回执落成即登记到本次运行：终态事件靠这份清单把迁移证明关联到
      // 真实加载凭证。登记发生在注入的同一处，与回执用同一份事实。
      const inheritedReceipt = await recordInheritedCognitionReuse(
        uid,
        cid,
        actor.id,
        item.turnId,
        reuseRefsForTurn(
          rendered,
          selection.withheld,
          truncatedByBudget(selection.selected, rendered),
        ),
      );
      if (inheritedReceipt) {
        turn.turnReuseReceiptPrepared = true;
        onReuse();
      }
    }
  } catch (error) {
    // 继承注入失败不该让这一轮对话起不来——降级成这次不带继承认知。
    log.warn('Inherited cognition injection failed', { cid: maskId(cid), error: logErrorRef(error) });
  }
}

/**
 * Record the cognition inherited by this Agent and actually injected this turn,
 * plus omitted entries and their reasons, for the lineage and evidence views.
 * Use the real `turn-<turnId>` execution identity so the receipt points to an
 * existing execution record. A retry may find the same receipt already present.
 *
 * prepared proves loading, not adoption or usefulness. Turn finalization owns
 * completion; delivery, loading, use and effectiveness remain distinct evidence.
 */
/** @returns 是否真的落下了一张 prepared 回执——回合收尾要据此决定是否 complete。
 *  同一回合 Commander 投影可能已经建过 `turn-<turnId>`，这里拿到 'already
 *  exists' 属正常路径，那张回执由建它的那一侧登记。 */
async function recordInheritedCognitionReuse(
  uid: string,
  cid: string,
  agentId: string,
  turnId: string,
  facts: { reusedRefs: string[]; omittedRefs: string[] },
): Promise<boolean> {
  if (!facts.reusedRefs.length && !facts.omittedRefs.length) return false;
  try {
    const [{ prepareReceipt }, { buildGmemberSessionId }] = await Promise.all([
      import("../p3394/context-reuse-receipt"),
      import("./state"),
    ]);
    const targetSessionId = buildGmemberSessionId(cid, agentId);
    await prepareReceipt(
      uid,
      {
        executionId: `turn-${turnId}`,
        targetSessionId,
        reusedRefs: facts.reusedRefs,
        omittedRefs: facts.omittedRefs,
        // 继承注入是只读的：Agent 拿到判断，但不能改写认知资产。
        permissionMode: "read-only",
        allowedScopes: ["cognition:inherited"],
        boundary: "real",
      },
      { sessionId: targetSessionId },
    );
    return true;
  } catch (err) {
    const message = (err as Error).message;
    // 同一轮重试必然走到这里，属正常路径，不该刷 warn。
    if (message.includes("already exists")) return false;
    log.warn(
      `inherited cognition receipt not recorded agent=${agentId} cid=${cid}: ${message}`,
    );
    return false;
  }
}
