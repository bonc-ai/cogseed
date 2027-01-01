/** Account for delivered context only after the host has chosen a durable result anchor. */
import type { prepareTurnCognition } from './turn-cognition';
import { maskId, logErrorRef } from '../../util/log-redact';
import type { Actor } from './state';
import type { AssetUsageClaim } from '../cognition/asset-usage-claim';
import { createLogger } from '../../logger';
import type { DispatchBinding } from '../cognition/execution-result-content';
import { safeId } from '../../storage';
import { resolveInstalledSkillMeta } from '../cognition/harness/skill-bridge';
import { recordRecallUsage, type RecordRecallUsageInput } from '../cognition/usage-service';
import type { RecallMessageCitation } from './visibility';

const log = createLogger('group_chat.turn-recall');

interface Turn {
  taskRunId: string;
  projectId?: string;
  messageId?: string;
}

async function recordUsage(uid: string, turn: Turn, entries: RecordRecallUsageInput[]) {
  const results = await Promise.allSettled(entries.map(entry => recordRecallUsage(uid, {
    ...entry, boundary: 'real',
    ...(turn.projectId ? { workspaceId: turn.projectId } : {}),
    ...(turn.messageId ? { messageId: turn.messageId } : {}),
  })));
  const failed = results.filter(result => result.status === 'rejected').length;
  if (failed) log.warn('Recall usage persistence partially failed', { failed, total: results.length });
}

export type SkillUsageOutcome = 'succeeded' | 'failed' | 'cancelled';

/** Record task-level skill usage for turns whose skill citations were not already settled via settleVisibleRecall. */
export async function recordInvokedSkillUsage(
  uid: string,
  turn: Turn & { agentId?: string },
  skillRefs: Iterable<string>,
  outcome: SkillUsageOutcome,
  excludeAssetIds?: ReadonlySet<string>,
): Promise<void> {
  const seen = new Set<string>(excludeAssetIds);
  const turnTag = turn.taskRunId.replace(/[^A-Za-z0-9_-]/g, '').slice(-24) || 'turn';
  const entries: RecordRecallUsageInput[] = [];
  for (const rawSkillId of skillRefs) {
    const trimmed = String(rawSkillId || '').trim();
    if (!trimmed) continue;
    const strippedColon = trimmed.replace(/^skill:/i, '');
    if (!strippedColon || !safeId(strippedColon)) continue;
    const meta = resolveInstalledSkillMeta(uid, strippedColon, ...(turn.agentId ? [{ agentId: turn.agentId }] : []));
    const skillId = meta?.skillId
      ?? (/^skill-/i.test(strippedColon) && strippedColon.length > 6 ? strippedColon.slice(6) : strippedColon);
    if (!skillId || !safeId(skillId)) continue;
    const assetId = `skill-${skillId}`;
    if (seen.has(assetId)) continue;
    seen.add(assetId);
    entries.push({
      assetId,
      assetVersion: meta?.version || '1',
      projectionId: `skill-invoked-${turnTag}`,
      taskRunId: turn.taskRunId,
      outcome,
    });
  }
  if (entries.length) await recordUsage(uid, turn, entries);
}

export async function settleVisibleRecall(uid: string, turn: Turn & {
  messageId: string;
  citations: RecallMessageCitation[];
  profile: Array<{ id: string; source: string; version: string }>;
  finalText?: string;
  skillOutcome?: SkillUsageOutcome | 'skip';
}) {
  const { taskRunId, messageId, finalText } = turn;
  const projections = turn.citations.filter(citation =>
    !/^(standing-|ont-read-|skill-invoked-)/.test(citation.projection_id || ''));
  if (projections.length) {
    const refs = projections.map(citation => ({
      assetId: citation.asset_id, assetVersion: citation.version, projectionId: citation.projection_id, taskRunId,
    }));
    await recordUsage(uid, turn, refs.map((ref, index) => {
      const score = projections[index].match_score;
      return { ...ref, outcome: 'injected', ...(Number.isFinite(score) ? { matchScore: score } : {}) };
    }));
    const { recordInjectionBatch } = await import('../cognition/injection-receipt');
    await recordInjectionBatch(uid, refs.map(ref => ({
      ...ref, messageId, boundary: 'real', status: 'injected', channel: 'projection',
    })));
  }
  const skillOutcome = turn.skillOutcome ?? 'succeeded';
  if (skillOutcome !== 'skip') {
    const invokedSkills = turn.citations.filter(citation =>
      (citation.projection_id || '').startsWith('skill-invoked-')
      && String(citation.asset_id || '').startsWith('skill-'));
    if (invokedSkills.length) {
      await recordUsage(uid, turn, invokedSkills.map(citation => ({
        assetId: citation.asset_id,
        assetVersion: citation.version || '1',
        projectionId: citation.projection_id,
        taskRunId,
        outcome: skillOutcome,
      })));
    }
  }
  if (finalText?.includes('[[ontology:')) {
    try {
      const { finalizeOntologyUsageCitations } = await import('../cognition/ontology-shared/usage-receipt');
      await finalizeOntologyUsageCitations(uid, { taskRunId, messageId, finalText });
    } catch {
      log.warn('ontology usage persistence failed; final message preserved');
    }
  }
  if (turn.profile.length) {
    try {
      const { recordProfileMemoryInjection } = await import('../cognition/injection-receipt');
      await recordProfileMemoryInjection(uid, turn.profile, { taskRunId, messageId });
    } catch {
      log.warn('Recall profile-memory persistence failed');
    }
  }
}

async function settleDispatchedRecall(uid: string, turn: Turn & {
  grants: Array<{ assetId: string; assetVersion: string }>;
  resultAnchor?: string;
  dispatchBinding?: DispatchBinding;
}) {
  const { taskRunId, grants, resultAnchor, dispatchBinding } = turn;
  // Anonymous workers have a host result anchor, never an invented visible message.
  await recordUsage(uid, turn, grants.map(grant => ({ ...grant, taskRunId, outcome: 'dispatched' })));
  const { recordInjectionBatch } = await import('../cognition/injection-receipt');
  await recordInjectionBatch(uid, grants.map(grant => ({
    ...grant, taskRunId, boundary: 'real', status: 'dispatched', channel: 'projection',
    ...(resultAnchor ? { messageId: resultAnchor } : {}),
    ...(dispatchBinding ? { dispatchBinding } : {}),
  })));
}

/** A visible turn belongs to its durable message. An anonymous worker has
 * only an execution result. Failed or incomplete turns can record dispatch,
 * but cannot supply an adoption claim or trigger an output quality check. */
export async function settleTurnRecall(uid: string, turn: Turn & {
  cid: string;
  runId?: string;
  actor: Pick<Actor, 'id' | 'kind'>;
  successful: boolean;
  workingText: string;
  produced: string[];
  grants: Array<{ assetId: string; assetVersion: string }>;
  claims: AssetUsageClaim[];
  recallTaskGoal: string;
  currentTaskText: string;
  workspaceId?: string;
  conversationKind?: string;
  fileKinds: string[];
}) {
  const { cid, actor, successful, taskRunId, messageId, grants, claims, currentTaskText, recallTaskGoal } = turn;
  const executionId = `turn-${taskRunId}`;
  const executionSource = actor.kind === 'worker'
    ? { kind: 'group_execution' as const, executionId, conversationId: cid, actorId: actor.id } : undefined;
  if (executionSource && successful) {
    try {
      const { bindExecutionResultOutput } = await import('../cognition/execution-result-content');
      await bindExecutionResultOutput(uid, executionId, cid, actor.id, turn.workingText, turn.produced);
    } catch (error) {
      log.warn('anonymous execution result binding unavailable', { error: logErrorRef(error) });
    }
  }

  if (grants.length) {
    const { readDispatchSourceMessage, executionResultAnchor } = await import('../cognition/execution-result-content');
    const resultAnchor = messageId || (executionSource ? executionResultAnchor(executionId) : undefined);
    let dispatchBinding: DispatchBinding | undefined;
    if (successful && resultAnchor) {
      const source = await readDispatchSourceMessage(uid, cid, turn.runId).catch(() => undefined);
      dispatchBinding = {
        executionId, conversationId: cid, actorId: actor.id,
        ...(turn.runId ? { runId: turn.runId } : {}), ...(source ? { sourceMessageId: source.id } : {}),
        scope: {
          ...(turn.projectId ? { projectId: turn.projectId } : {}),
          ...(turn.workspaceId ? { workspaceId: turn.workspaceId } : {}),
          ...(turn.conversationKind ? { conversationKind: turn.conversationKind } : {}),
          ...(actor.kind === 'agent' ? { agentId: actor.id } : {}),
          ...(turn.fileKinds.length ? { fileKinds: turn.fileKinds } : {}),
        },
      };
    }
    await settleDispatchedRecall(uid, { taskRunId, projectId: turn.projectId, messageId, grants, resultAnchor, dispatchBinding });
  }

  if (!successful) return;
  const taskText = recallTaskGoal.trim() === currentTaskText.trim() ? currentTaskText
    : [recallTaskGoal, currentTaskText].filter(Boolean).join('\n');
  if (claims.length) {
    try {
      const { finalizeAssetUsageClaims, finalizeExecutionAssetUsageClaims } = await import('../cognition/asset-usage-claim');
      if (executionSource) await finalizeExecutionAssetUsageClaims(uid, executionSource, claims, taskText);
      else if (messageId) await finalizeAssetUsageClaims(uid, { cid, taskRunId, messageId, claims, taskText });
    } catch { log.warn('asset-specific adoption persistence failed; result preserved'); }
  }
  try {
    const { checkPersistedCognitionOutput, checkPersistedExecutionCognitionOutput } = await import('../cognition/cognition-output-check');
    if (executionSource) await checkPersistedExecutionCognitionOutput(uid, executionSource, taskText);
    else if (messageId) await checkPersistedCognitionOutput(uid, { cid, taskRunId, messageId, taskText });
  } catch { log.warn('cognition result check unavailable; successful result preserved'); }
}

/** Capture citation homes and host read receipts before the message is written. */
export async function prepareMessageRecall(uid: string, input: {
  cid: string;
  actor: Actor;
  turnId: string;
  cognition: Awaited<ReturnType<typeof prepareTurnCognition>>;
  successful: boolean;
  native: boolean;
  isPersonalRoot: boolean;
  turnProjectId?: string;
  turnSpaceId?: string;
  invokedSkillIds: ReadonlySet<string>;
  rulePointerAccountFence: () => void;
  rootCognitionFence?: () => void;
}) {
  const { cid, actor, isPersonalRoot, turnProjectId, turnSpaceId, invokedSkillIds,
    rulePointerAccountFence, rootCognitionFence, cognition } = input;
  const { activeKstarTaskId, markdownTaskScope, markdownStandingItems } = cognition;
  let turnL2ReadRecordIds: string[] = [];
  const visibleRecallCitations = input.successful ? cognition.recallCitations : [];
  const citationHomes = await import('../cognition/citation-homes');
  const persistedRecallCitations: RecallMessageCitation[] = await Promise.all(visibleRecallCitations.map(async (citation) => {
    // 实时消息与历史消息同一口径：缺归属的记录在落盘前补一次，直播卡
    // 不再回退到旧 type/scope 文案。
    const resolved = citation.home
      ? { home: citation.home, homeLabel: citation.homeLabel, title: citation.homeTitle }
      : citationHomes.resolveCitationHome(uid, citation.assetId);
    const homeKind = citation.homeKind
      ?? (resolved?.home === 'skill' ? 'bundle'
        : resolved?.homeLabel === '本体·规则' ? 'rule'
          : resolved?.homeLabel === '本体·模板包' ? 'bundle' : 'assertion');
    return {
      asset_id: citation.assetId,
      ...(citation.recordId || resolved?.recordId
        ? { record_id: citation.recordId ?? resolved?.recordId }
        : {}),
      title: citation.title,
      type: citation.type,
      version: citation.version,
      scope: citation.scope,
      projection_id: citation.projectionId,
      ...(citation.forecastId ? { forecast_id: citation.forecastId } : {}),
      ...(citation.matchScore !== undefined ? { match_score: citation.matchScore } : {}),
      match_method: citation.matchMethod,
      ...(resolved ? {
        home: resolved.home,
        home_label: resolved.homeLabel,
        home_kind: homeKind,
        home_id: citation.homeId ?? citation.assetId,
        home_title: resolved.title ?? citation.title,
      } : {}),
    };
  }));
  // 统一 CognitionHarness After-Turn 钩子：汇总主对话、子 Agent 与临时 Worker 的 L1/L2 读取回执与实调技能回执。
  if (input.native && input.successful) {
    try {
      const { finalizeCognitionAfterTurn } = await import('../cognition/harness/cognition-harness');
      rulePointerAccountFence();
      rootCognitionFence?.();
      const isPrimaryRootTurn = actor.kind === 'commander' || isPersonalRoot;
      const receipt = await finalizeCognitionAfterTurn({
        userId: uid,
        cid,
        turnId: input.turnId,
        turnSuccess: true,
        isCommander: isPrimaryRootTurn,
        includeSubagentCitations: !isPrimaryRootTurn,
        ...(isPrimaryRootTurn ? { markdownOnly: true } : {}),
        ...(activeKstarTaskId ? { activeKstarTaskId } : {}),
        projectId: turnProjectId,
        workspaceId: turnSpaceId,
        agentId: markdownTaskScope?.agentId ?? (actor.kind === 'agent' ? actor.id : undefined),
        resolvedWorkspaceId: markdownTaskScope?.resolvedWorkspaceId,
        standingItems: markdownStandingItems,
        invokedSkillIds: [...invokedSkillIds],
        existingCitationIds: persistedRecallCitations.map(citation => String(citation.record_id ?? citation.asset_id ?? '')).filter(Boolean),
      });
      rulePointerAccountFence();
      rootCognitionFence?.();
      persistedRecallCitations.push(...receipt.addedCitations);
      turnL2ReadRecordIds = receipt.l2ReadRecordIds;
    } catch (error) {
      log.warn('Markdown ontology receipt reconciliation unavailable', { cid: maskId(cid), error: logErrorRef(error) });
    }
  }
  return {
    citations: persistedRecallCitations,
    fallback: input.successful ? cognition.recallFallback : undefined,
    turnL2ReadRecordIds,
  };
}
