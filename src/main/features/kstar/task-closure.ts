import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { prepareTaskOwnedReview, continueTaskOwnedDraft, type TaskOwnedReviewDispatch } from './task-owned-review';
import { reusableReviewLesson } from './review-lesson';
import { createLogger } from '../../logger';
import { safeId, nowIso } from '../../storage';
import { cidFromProjectSessionId } from '../../util/project-layout';
import { normalizeCognitionSourceRefs, type CognitionSourceRef } from '../recall/source-service';
import { listInjectionReceipts, type InjectionReceipt } from '../recall/injection-receipt';
import {
  recordAssetUsageReceipt,
  listAssetUsageReceipts,
  type AssetUsageEvidenceKind,
} from '../recall/asset-usage-receipt';
import { subscribeTaskTerminals, type TaskTerminalEvent, type TaskTerminalListener, type TaskTerminalStatus } from '../group_chat/bus';
import type { RecallCandidateRecord } from '../recall/candidate-service';
import {
  readKstarEpisode,
  readKstarJsonRecord,
  replaceKstarJsonRecord,
  writeKstarEpisode,
} from './episode-store';
import { buildGroupKstarEpisode, buildRuntimeKstarEpisode, type GroupKstarEpisodeInput, type GroupKstarMessageInput, type RuntimeKstarEpisodeInput } from './episode-builder';
import { createInitialKstarReview, isKstarReviewDraftEligible, isKstarReviewEvolutionReady, readKstarReview, saveKstarReview, saveKstarReviewRecord, settleKstarReviewForSystem } from './review-service';
import { inferKstarReview, type KstarReviewInferenceOptions, type KstarReviewInferenceResult } from './review-inference';
import { postKstarReviewCard } from './review-card';
import { recordKstarImprovementOutcome } from './improvement-outcome';
import { ownedActionSnapshots } from './snapshot-knowledge';
import { forecastFromSnapshot, forecastFromSnapshots, listActionSnapshots, listActionSnapshotsByTaskRef } from './action-snapshot';
import type { KstarCandidateProposal, KstarEpisodeRecord, KstarExtractionRunRecord, KstarReviewRecord } from './types';
import type { WorldModelForecast } from '../recall/world-model-types';
import type { KstarEvidenceItem, KstarForecastCheck, KstarRequirementRecord } from './requirement-types';
import { appendKstarEpisodeMembership, listKstarRequirementsForTask, readConversationTaskState, readKstarRequirement } from './requirement-store';
import { recordKstarFailure } from './failure-service';
import { aggregateTaskSkillUsage } from './skill-usage';
import { queryKstarEpisodeSkillSignals } from './knowledge-audit';
import { reconcileCognitionSkillVersions } from '../cognition/skill-version-reconcile';

const log = createLogger('kstar.task-closure');
const closureLocks = new Map<string, Promise<unknown>>();
const confirmationLocks = new Map<string, Promise<unknown>>();

export interface KstarClosureResult {
  episode: KstarEpisodeRecord;
  review?: KstarReviewRecord;
  candidates: RecallCandidateRecord[];
  extractionRun?: KstarExtractionRunRecord;
}

export type KstarCandidateBridge = (
  userId: string,
  proposals: KstarCandidateProposal[],
) => Promise<RecallCandidateRecord[]>;

const retiredCandidateBridge: KstarCandidateBridge = async () => [];

export type KstarReviewInfer = (
  userId: string,
  episode: KstarEpisodeRecord,
  options?: KstarReviewInferenceOptions,
) => Promise<KstarReviewInferenceResult>;

export interface RuntimeKstarClosureInput extends RuntimeKstarEpisodeInput {
  bridge?: KstarCandidateBridge;
  inferReview?: KstarReviewInfer;
}

export interface GroupKstarClosureInput extends GroupKstarEpisodeInput {
  bridge?: KstarCandidateBridge;
  inferReview?: KstarReviewInfer;
}

function validExtractionRun(userId: string, episodeId: string, reviewId: string, runId: string, raw: Record<string, unknown>): KstarExtractionRunRecord {
  if (
    raw.ownerId !== userId || raw.id !== runId || raw.episodeId !== episodeId || raw.reviewId !== reviewId ||
    !Array.isArray(raw.candidateIds) || raw.candidateIds.some((id) => typeof id !== 'string') ||
    !['created', 'partial', 'degraded', 'failed'].includes(String(raw.status)) ||
    (raw.createdAssetIds !== undefined && (!Array.isArray(raw.createdAssetIds) || raw.createdAssetIds.some((id) => typeof id !== 'string' || !safeId(id)))) ||
    (raw.mergedIntoIds !== undefined && (!Array.isArray(raw.mergedIntoIds) || raw.mergedIntoIds.some((id) => typeof id !== 'string' || !safeId(id)))) ||
    (raw.updateCandidateIds !== undefined && (!Array.isArray(raw.updateCandidateIds) || raw.updateCandidateIds.some((id) => typeof id !== 'string' || !safeId(id)))) ||
    (raw.failureIds !== undefined && (!Array.isArray(raw.failureIds) || raw.failureIds.some((id) => typeof id !== 'string' || !safeId(id)))) ||
    (raw.completedAt !== undefined && typeof raw.completedAt !== 'string') ||
    typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string' ||
    (raw.error !== undefined && typeof raw.error !== 'string')
  ) throw new Error('malformed kstar extraction run');
  return raw as KstarExtractionRunRecord;
}

function serializeClosure<T>(
  locks: Map<string, Promise<unknown>>,
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = locks.get(key);
  const current = (previous ? previous.catch(() => undefined) : Promise.resolve(undefined)).then(task);
  locks.set(key, current);
  void current.then(
    () => { if (locks.get(key) === current) locks.delete(key); },
    () => { if (locks.get(key) === current) locks.delete(key); },
  );
  return current;
}

async function reconcileKstarExtraction(
  userId: string,
  episode: KstarEpisodeRecord,
  review: KstarReviewRecord,
) : Promise<Required<KstarClosureResult>> {
  const extractionRunId = `ksx-${episode.id}`;
  let existingRun: KstarExtractionRunRecord | null = null;
  try {
    const raw = await readKstarJsonRecord(userId, 'extraction-runs', extractionRunId);
    existingRun = raw ? validExtractionRun(userId, episode.id, review.id, extractionRunId, raw) : null;
  } catch {
    // A malformed/future synced run is rebuilt below with the current schema.
  }
  // Review-only closure: this pass captures the episode + Commander review
  // and marks the run reviewed. NO precipitation happens here — the KStar
  // line precipitates only at the WHOLE-TASK loop boundary (finish/abandon/
  // task switch, where requirement-level aggregation runs). Per-run closure
  // precipitation would fragment lessons before the task closes.
  if (existingRun?.status === 'created') {
    return { episode, review, candidates: [], extractionRun: existingRun };
  }
  const extractionRun: KstarExtractionRunRecord = {
    schemaVersion: 1,
    ownerId: userId,
    id: extractionRunId,
    episodeId: episode.id,
    reviewId: review.id,
    candidateIds: [],
    status: 'created',
    createdAt: episode.createdAt,
    updatedAt: episode.updatedAt,
  };
  await replaceKstarJsonRecord(userId, 'extraction-runs', extractionRun);
  return { episode, review, candidates: [], extractionRun };
}

async function finishClosure(
  userId: string,
  episode: KstarEpisodeRecord,
  bridge: KstarCandidateBridge = retiredCandidateBridge,
  inferReview: KstarReviewInfer = inferKstarReview,
  options: {
    forecast?: WorldModelForecast | null;
    forecastStatus?: string;
    messages?: Array<{ from: string; text: string; ts?: string }>;
    groupMessages?: GroupKstarMessageInput[];
    conversationId?: string;
  } = {},
): Promise<KstarClosureResult> {
  // 行动前快照：同 runtime session 的预测由宿主在环内冻结；终态聚合时回填
  // forecastId，并把全部快照合并为复盘的世界模型预期（只取首条会让后续
  // 行动的预期写了却从不参与比对）。缺失 = 没有预测，不伪造。
  let derivedForecast: ReturnType<typeof forecastFromSnapshot> | undefined;
  const taskSkillVersionPins: Record<string, string> = {};
  const mergeSkillVersionPins = (snapshots: readonly { knowledgePin: { skillVersionPins: Record<string, string> } }[]) => {
    for (const snapshot of snapshots) {
      for (const [skillId, version] of Object.entries(snapshot.knowledgePin.skillVersionPins || {})) {
        if (skillId && version) taskSkillVersionPins[skillId] = version;
      }
    }
  };
  if (episode.runtimeSessionId) {
    try {
      const snapshots = await ownedActionSnapshots(userId, episode, await listActionSnapshots(userId, episode.runtimeSessionId));
      if (snapshots.length) {
        derivedForecast = forecastFromSnapshots(snapshots)!;
        mergeSkillVersionPins(snapshots);
        // Native identity still comes only from the frozen host binding.
        // Snapshot ownership above is request/run membership, never session reuse.
        if (!episode.forecastId && episode.sessionKind !== 'cogseed_runtime') episode = { ...episode, forecastId: snapshots[0].id };
      }
    } catch {
      // 快照读失败不阻断收口；复盘回落为任务文本预期。
    }
  }
  if (!derivedForecast) {
    // 群聊终态的 run id 与模型回合 id 不同；预测里落的 taskRef 是两边的
    // 桥。时间窗隔离同一任务的其他回合，避免把旧预测算进本轮。
    const taskRef = episode.taskId || episode.logicalRunId;
    if (taskRef) {
      try {
        // episode.createdAt 是收口时刻（本地时间），不是回合开始；用运行
        // 时长反推窗口，并留 5 分钟余量，避免把本回合预测滤掉。
        const finishedMs = Date.parse(episode.updatedAt || episode.createdAt);
        const startedMs = Number.isFinite(finishedMs)
          ? finishedMs - Math.max(0, Number(episode.r.durationMs) || 0) - 5 * 60_000
          : Number.NaN;
        const snapshots = await ownedActionSnapshots(userId, episode, await listActionSnapshotsByTaskRef(userId, taskRef,
          Number.isFinite(startedMs) ? new Date(startedMs).toISOString() : undefined,
          Number.isFinite(finishedMs) ? new Date(finishedMs + 5 * 60_000).toISOString() : undefined));
        if (snapshots.length) {
          derivedForecast = forecastFromSnapshots(snapshots)!;
          mergeSkillVersionPins(snapshots);
          if (!episode.forecastId && episode.sessionKind !== 'cogseed_runtime') episode = { ...episode, forecastId: snapshots[0].id };
        }
      } catch {
        // 任务引用查找失败同样不阻断收口。
      }
    }
  }
  await writeKstarEpisode(userId, episode);
  if (episode.requirementId) {
    try {
      await appendKstarEpisodeMembership(userId, episode.id, episode);
    } catch {
      // Legacy incomplete provenance is held for repair; never guess the
      // conversation's latest requirement or turn indexing into acceptance.
      log.warn('kstar episode membership append degraded', { userId, episodeId: episode.id,
        requirementId: episode.requirementId, errorCode: 'episode_membership_unavailable' });
    }
  }
  await persistAssetUsageTruth(userId, episode, options.groupMessages, options.conversationId);
  // A user question is a resumable factual state, not a final retrospective.
  if (episode.r.status === 'waiting_input') return { episode, candidates: [] };
  let attributionReceipts: { injectionReceipts: InjectionReceipt[]; usageReceipts: Awaited<ReturnType<typeof listAssetUsageReceipts>> } = {
    injectionReceipts: [],
    usageReceipts: [],
  };
  const receiptRunIds = episode.reuseTurnIds !== undefined
    ? [...new Set(episode.reuseTurnIds)]
    : episode.taskRunId
      ? [episode.taskRunId]
      : [];
  if (receiptRunIds.length) {
    try {
      const receiptRunIdSet = new Set(receiptRunIds);
      const [injectionReceipts, usageReceipts] = await Promise.all([
        listInjectionReceipts(userId),
        listAssetUsageReceipts(userId),
      ]);
      attributionReceipts = {
        injectionReceipts: injectionReceipts.filter((receipt) => receiptRunIdSet.has(receipt.taskRunId)),
        usageReceipts: usageReceipts.filter((receipt) => receiptRunIdSet.has(receipt.taskRunId)),
      };
    } catch (error) {
      log.warn('kstar attribution receipt read degraded', {
        userId,
        episodeId: episode.id,
        error: (error as Error).message,
      });
      // 回执写路径允许跳过无关撕裂行，但 KSTAR 证据读口仍保持整流严格；
      // 读不出来就必须在 capture 阶段留痕，不能只在日志里降级。
      await recordKstarFailure(userId, {
        stage: 'capture',
        errorCode: 'asset_usage_persistence_failed',
        errorMessage: 'KSTAR attribution receipts were unreadable; terminal result was preserved.',
        operationKey: `usage-${episode.id}`,
        ...(options.conversationId ? { conversationId: options.conversationId } : {}),
        episodeId: episode.id,
      }).catch(() => undefined);
    }
  }
  let storedReview: KstarReviewRecord | null = null;
  try {
    storedReview = await readKstarReview(userId, episode.id);
  } catch {
    // A malformed synced review is degraded; replace it with a conservative review.
  }
  const requirement = episode.requirementId
    ? await readKstarRequirement(userId, episode.requirementId).catch(() => null)
    : null;
  await reconcileCognitionSkillVersions(userId).catch(() => undefined);
  const skillUsage = requirement ? aggregateTaskSkillUsage(await queryKstarEpisodeSkillSignals(userId, episode.id,
    requirement.conversationId).catch(() => []), taskSkillVersionPins) : undefined;
  let taskOwnedReview: TaskOwnedReviewDispatch | undefined;
  let taskReviewHoldReason: string | undefined;
  if (!storedReview && inferReview === inferKstarReview) {
    try { taskOwnedReview = await prepareTaskOwnedReview(userId, episode); }
    catch (error) {
      if ((error as { code?: string }).code === 'TASK_REVIEW_FENCE_CHANGED') throw error;
      taskReviewHoldReason = (error as Error).message;
    }
  }
  let review = storedReview;
  if (!review) {
    try {
      // fallback 推理也走确定性世界模型度量（forecast）：期望 vs 实际由
      // reconcileWorldModel 确定性计算，模型只做归因与教训提炼——不依赖
      // Commander 回合（不占队列）。对话历史（messages）恢复执行情境
      // （中途变更/失败/临时决策），质量与 Commander review 相当。
      // Keep the existing world-model measurements when supplied, while the
      // owned action ledger remains authoritative for snapshot declarations.
      const forecast = options.forecast && derivedForecast
        ? { ...options.forecast, knowledgeDeclarations: derivedForecast.knowledgeDeclarations }
        : options.forecast ?? derivedForecast;
      const inferred = await inferReview(userId, episode, {
        allowProvisionalEvidenceFallback: true,
        ...(taskOwnedReview ? { taskOwnedReview } : {}),
        ...(taskReviewHoldReason ? { taskReviewHoldReason } : {}),
        ...(forecast ? { forecast } : {}),
        ...(options.forecastStatus ? { forecastStatus: options.forecastStatus } : {}),
        ...(options.messages?.length ? { messages: options.messages } : {}),
        ...(requirement ? {
          requirement: {
            goalText: requirement.goalText,
            ...(requirement.rHat ? { rHat: requirement.rHat } : {}),
            ...(requirement.completionEvidence ? { completionEvidence: requirement.completionEvidence } : {}),
          },
        } : {}),
        ...(skillUsage ? { skillUsage } : {}),
        injectionReceipts: attributionReceipts.injectionReceipts,
        usageReceipts: attributionReceipts.usageReceipts,
      });
      await taskOwnedReview?.assertCurrent();
      review = await saveKstarReview(userId, episode, {
        ...inferred.review,
        reviewState: inferred.reviewState,
        inferenceMethod: inferred.inferenceMethod,
        needsConfirmation: inferred.needsConfirmation,
        ...(Object.keys(taskSkillVersionPins).length ? { skillVersionPins: taskSkillVersionPins } : {}),
        ...(skillUsage ? { skillUsage } : {}),
      });
      // A completed model review may have unknown forecast numbers. Keep its
      // reusable lesson inferred; this grants draft eligibility, not acceptance.
      const settlement = taskOwnedReview && reusableReviewLesson(review)
        ? { review, action: 'confirm' as const } : await settleKstarReviewForSystem(userId, review);
      review = settlement.review;
      // 自动结案是可用的完成证据；只有这一支能触发需求收口，跳过的复盘不走
      // 用户反馈口径（R04：不伪造用户判定）。
      if (settlement.action === 'confirm' && episode.requirementId) {
        try {
          const { closeKstarRequirement } = await import('./requirement-closure');
          await closeKstarRequirement(userId, {
            requirementId: episode.requirementId,
            settledReview: review,
            ...(taskOwnedReview ? { taskOwnedDraft: true as const } : {}),
          });
        } catch (error) {
          log.warn('kstar auto requirement closure degraded', {
            userId,
            episodeId: episode.id,
            requirementId: episode.requirementId,
            error: (error as Error).message,
          });
        }
      }
    } catch {
      // A lifecycle/source fence is terminal for learning, including the
      // conservative fallback. Never write a late response under an old uid.
      await taskOwnedReview?.assertCurrent();
      await recordKstarFailure(userId, {
        stage: 'review_inference', errorCode: 'review_inference_failed',
        errorMessage: 'KSTAR review inference failed; a conservative review was stored.',
        operationKey: `review-${episode.id}`, episodeId: episode.id,
      }).catch(() => undefined);
      review = await saveKstarReviewRecord(userId, {
        ...createInitialKstarReview(episode),
        ...(Object.keys(taskSkillVersionPins).length ? { skillVersionPins: taskSkillVersionPins } : {}),
        ...(skillUsage ? { skillUsage } : {}),
      });
      review = (await settleKstarReviewForSystem(userId, review)).review;
    }
  }
  const result = await reconcileKstarExtraction(userId, episode, review);
  if (taskOwnedReview && reusableReviewLesson(review)) {
    try {
      const draft = await continueTaskOwnedDraft(userId, episode, review, taskOwnedReview);
      if (draft.candidateId) {
        const { readRecallCandidate } = await import('../recall/candidate-service');
        result.candidates = [await readRecallCandidate(userId, draft.candidateId)];
        result.extractionRun = { ...result.extractionRun, candidateIds: [draft.candidateId] };
        await taskOwnedReview.assertCurrent();
        await replaceKstarJsonRecord(userId, 'extraction-runs', result.extractionRun);
      }
    } catch (error) {
      await recordKstarFailure(userId, { stage: 'review_inference', errorCode: 'task_owned_draft_held',
        errorMessage: (error as Error).message, operationKey: `draft-${episode.id}`, episodeId: episode.id }).catch(() => undefined);
    }
  }
  return result;
}

function messageHasSuccessfulToolCall(message: GroupKstarMessageInput): boolean {
  return (message.process || []).some((item) => {
    // 老格式两形态都可能有 event；chat_events 新条目（chatItem/turn）无此字段。
    const event = item.type === 'event' || item.type === 'progress' ? item.event : undefined;
    if (!event || event.stream !== 'tool' || !event.data || typeof event.data !== 'object' || Array.isArray(event.data)) {
      return false;
    }
    const data = event.data as Record<string, unknown>;
    const phase = typeof data.phase === 'string' ? data.phase.toLowerCase() : '';
    return (phase === 'end' || phase === 'complete' || phase === 'completed') && data.isError !== true;
  });
}

function hostObservableUsageEvidence(episode: KstarEpisodeRecord, message?: GroupKstarMessageInput): {
  evidenceKind: AssetUsageEvidenceKind;
  evidenceRefs: CognitionSourceRef[];
} | undefined {
  if (episode.r.status !== 'completed') return undefined;
  const executionRef = normalizeCognitionSourceRefs([{
    kind: 'execution_evaluation',
    id: episode.id,
    subtype: 'execution',
    title: 'Persisted KSTAR episode',
  }]);
  // The evidence must be tied to the exact persisted message that carried the
  // citation. A successful call elsewhere in the episode proves that the run
  // did work, but not that this particular asset was adopted.
  if (!message) return undefined;
  if (messageHasSuccessfulToolCall(message)) {
    return { evidenceKind: 'tool_call', evidenceRefs: executionRef };
  }
  const artifactRefs = normalizeCognitionSourceRefs([
    ...(message.produced || []).map((file) => ({ kind: 'artifact_file' as const, id: `artifact-${file}` })),
    ...(message.artifacts || []).map((artifact) => ({ kind: 'artifact_file' as const, id: artifact.id, title: artifact.title })),
  ]);
  if (artifactRefs.length) {
    return { evidenceKind: 'artifact', evidenceRefs: artifactRefs };
  }
  return undefined;
}

interface InjectedCitationForEpisode {
  injection: InjectionReceipt;
  message: GroupKstarMessageInput;
  ambiguous: boolean;
}

function injectedCitationsForEpisode(
  episode: KstarEpisodeRecord,
  messages: GroupKstarMessageInput[] | undefined,
  receipts: InjectionReceipt[],
): InjectedCitationForEpisode[] {
  if (!episode.projectionId || !messages?.length || !episode.k.abilityAssetRefs.length) return [];
  const evidenceMessageIds = new Set(episode.evidenceRefs
    .filter((ref) => ref.kind === 'conversation' || ref.kind === 'message')
    .map((ref) => ref.id));
  const citedByMessage = new Map<string, Set<string>>();
  for (const message of messages) {
    if (!evidenceMessageIds.has(message.id)) continue;
    for (const citation of message.recall_citations || []) {
      if (
        citation.projection_id === episode.projectionId
        && episode.k.abilityAssetRefs.includes(citation.asset_id)
      ) {
        const cited = citedByMessage.get(message.id) || new Set<string>();
        cited.add(`${citation.asset_id}:${citation.version}`);
        citedByMessage.set(message.id, cited);
      }
    }
  }
  return receipts.flatMap((injection) => {
    if (
      injection.boundary !== 'real'
      || (injection.status !== 'injected' && injection.status !== 'dispatched')
      || injection.projectionId !== episode.projectionId
      || !injection.messageId
    ) return [];
    const message = messages.find((candidate) => candidate.id === injection.messageId);
    const cited = message ? citedByMessage.get(message.id) : undefined;
    if (!message || !cited?.has(`${injection.assetId}:${injection.assetVersion}`)) return [];
    return [{ injection, message, ambiguous: cited.size > 1 }];
  });
}

async function persistAssetUsageTruth(
  userId: string,
  episode: KstarEpisodeRecord,
  messages?: GroupKstarMessageInput[],
  conversationId?: string,
): Promise<void> {
  try {
    const injections = injectedCitationsForEpisode(
      episode,
      messages,
      await listInjectionReceipts(userId),
    );
    if (!injections.length) return;
    const writes = await Promise.allSettled(injections.map(({ injection, message, ambiguous }) => {
      const observable = ambiguous ? undefined : hostObservableUsageEvidence(episode, message);
      return recordAssetUsageReceipt(userId, {
        taskRunId: injection.taskRunId,
        projectionId: injection.projectionId!,
        assetId: injection.assetId,
        assetVersion: injection.assetVersion,
        injectionReceiptId: injection.id,
        status: observable ? 'applied' : 'usage_unknown',
        evidenceKind: observable?.evidenceKind || 'none',
        evidenceRefs: observable?.evidenceRefs || [],
        boundary: 'real',
      });
    }));
    if (writes.some((result) => result.status === 'rejected')) {
      throw new Error('one or more asset usage receipts failed');
    }
  } catch (error) {
    log.warn('kstar asset usage persistence degraded', {
      userId,
      episodeId: episode.id,
      error: (error as Error).message,
    });
    await recordKstarFailure(userId, {
      stage: 'capture',
      errorCode: 'asset_usage_persistence_failed',
      errorMessage: 'KSTAR asset usage persistence degraded; terminal result was preserved.',
      operationKey: `usage-${episode.id}`,
      ...(conversationId ? { conversationId } : {}),
      episodeId: episode.id,
    }).catch(() => undefined);
  }
}

export type KstarReviewVerdict = 'met' | 'partial' | 'not_met' | 'skip';
export interface ConfirmKstarReviewInput {
  verdict: KstarReviewVerdict;
  actualResult?: string;
  reason?: string;
  attributionDetails?: unknown;
  expectedRevision?: string;
  isCurrent?: () => boolean;
}

export class KstarReviewChangedError extends Error {}

export function kstarReviewRevision(episode: KstarEpisodeRecord, review: KstarReviewRecord): string {
  return createHash('sha256').update(JSON.stringify([episode, review])).digest('hex');
}

function confirmationReviewInput(
  episode: KstarEpisodeRecord,
  current: KstarReviewRecord,
  input: ConfirmKstarReviewInput,
): Parameters<typeof saveKstarReview>[2] {
  const confirmedAt = new Date().toISOString();
  const actualResult = typeof input.actualResult === 'string' && input.actualResult.trim()
    ? input.actualResult.trim()
    : current.actualResult;
  const reason = typeof input.reason === 'string' && input.reason.trim()
    ? input.reason.trim()
    : input.verdict === 'met'
      ? 'The user confirmed that the task met the expected result.'
      : input.verdict === 'partial'
        ? 'The user confirmed that the task only partially met the expected result.'
        : input.verdict === 'not_met'
          ? 'The user confirmed that the task did not meet the expected result.'
          : 'The user skipped outcome confirmation.';
  const common = {
    ...(current.expectedResult ? { expectedResult: current.expectedResult } : {}),
    ...(actualResult ? { actualResult } : {}),
    evidenceRefs: current.evidenceRefs.length ? current.evidenceRefs : episode.evidenceRefs,
    ...(input.attributionDetails !== undefined
      ? { attributionDetails: input.attributionDetails }
      : current.attributionDetails
        ? { attributionDetails: current.attributionDetails }
        : {}),
    ...(current.knowledgeAudits !== undefined ? { knowledgeAudits: current.knowledgeAudits } : {}),
    ...(current.knowledgeAudit !== undefined ? { knowledgeAudit: current.knowledgeAudit } : {}),
    inferenceMethod: 'user' as const,
    confirmedAt,
    ...(current.skillUsage ? { skillUsage: current.skillUsage } : {}),
    ...(current.skillTarget ? { skillTarget: current.skillTarget } : {}),
    ...(current.lesson ? { lesson: current.lesson } : {}),
    ...(current.skillVersionPins && Object.keys(current.skillVersionPins).length
      ? { skillVersionPins: current.skillVersionPins }
      : {}),
  };
  if (input.verdict === 'skip') return {
    ...common,
    deltaR: current.deltaR, deltaA: current.deltaA, outcome: current.outcome, attribution: current.attribution,
    reason, confidence: current.confidence, reviewStatus: 'skipped', reviewState: 'unknown', needsConfirmation: false,
  };
  if (input.verdict === 'met') return {
    ...common,
    deltaR: 0, deltaA: 0, outcome: 'met_expected', attribution: 'unclear',
    reason, confidence: 1, reviewState: 'confirmed', needsConfirmation: false,
  };
  // 用户说没达到时保留复盘原来的归因：原来是技能/模板问题，就仍然进技能演进；
  // 一律改写成执行问题会把用户反馈从技能链路上抹掉。
  const preservedAttribution = current.attribution && current.attribution !== 'unclear'
    ? current.attribution
    : 'execution_gap';
  return {
    ...common,
    deltaR: input.verdict === 'partial' ? -0.5 : -1,
    deltaA: 'unknown', outcome: 'worse_than_expected', attribution: preservedAttribution,
    reason, confidence: 1, reviewState: 'confirmed', needsConfirmation: false,
  };
}

/**
 * T035（US-704）：复盘确认后，这条 review 首次落**用户确认的终态**；
 * 演进评估统一走 KSTAR evolution card（`evolution-card.ts`），由 card
 * 决定本体/SKILL 目标。确认只改变评估依据，不另起分析管线。
 *
 * best-effort：链路异常只记日志与结论，**不回抛**——review 的终态在调用本函数
 * 之前已经落盘（`saveKstarReview`），确认失败不阻断终态，也不静默。
 */
async function requirementForConfirmedReview(
  userId: string,
  episode: KstarEpisodeRecord,
): Promise<KstarRequirementRecord | null> {
  if (episode.requirementId && safeId(episode.requirementId)) {
    const requirement = await readKstarRequirement(userId, episode.requirementId);
    if (requirement) return requirement;
  }
  // 没带 requirementId 的 episode：按任务成员表找回（`episodeIds` 是权威归属）。
  if (episode.taskId && safeId(episode.taskId)) {
    const member = (await listKstarRequirementsForTask(userId, episode.taskId))
      .find((requirement) => requirement.episodeIds.includes(episode.id));
    if (member) return member;
  }
  // 存量 episode（连 taskId 都没有）：只剩会话这条线索。需求必须真的把这条
  // episode 记进 `episodeIds` 才认——否则宁可不分析，也不挂到无关需求上。
  const conversationId = cidFromProjectSessionId(userId, episode.sessionId || '');
  if (!conversationId) return null;
  const state = await readConversationTaskState(userId, conversationId);
  const currentRequirementId = state?.currentRequirementId;
  if (!currentRequirementId || !safeId(currentRequirementId)) return null;
  const requirement = await readKstarRequirement(userId, currentRequirementId);
  return requirement && requirement.episodeIds.includes(episode.id) ? requirement : null;
}

async function continueImprovementAnalysisAfterConfirm(
  userId: string,
  episode: KstarEpisodeRecord,
  review: KstarReviewRecord,
  verdict: KstarReviewVerdict,
): Promise<void> {
  const recordConclusion = async (
    conclusion: 'insufficient_evidence' | 'analysis_failed',
    reason: string,
    options: { requirementId?: string; failureCategory?: 'unknown' } = {},
  ): Promise<void> => {
    try {
      await recordKstarImprovementOutcome(userId, {
        episodeId: episode.id,
        reviewId: review.id,
        conclusion,
        reason,
        ...(options.requirementId ? { requirementId: options.requirementId } : {}),
        ...(options.failureCategory ? { failureCategory: options.failureCategory } : {}),
        evidenceRefs: [{ kind: 'execution', id: episode.id }],
      });
    } catch (error) {
      log.warn('kstar confirm improvement conclusion degraded', {
        userId,
        episodeId: episode.id,
        error: (error as Error).message,
      });
    }
  };
  // 「需要修正」= 复盘结论未定（复盘卡两态里的第二态，research D8）：不放行任何
  // 候选，也不重跑聚合线——聚合线覆盖其他 episode 与偏好线，不该由一次"未确认"
  // 的处置触发；只如实留痕一条结论。
  if (verdict === 'skip') {
    await recordConclusion(
      'insufficient_evidence',
      '复盘被标记为需要修正，结论未定，本次没有产出改进候选；修正后可再次确认，由改进分析链路重新分析。',
    );
    return;
  }
  let requirement: KstarRequirementRecord | null = null;
  try {
    requirement = await requirementForConfirmedReview(userId, episode);
  } catch (error) {
    log.warn('kstar confirm requirement lookup degraded', {
      userId,
      episodeId: episode.id,
      error: (error as Error).message,
    });
  }
  if (!requirement) {
    // 缺必需上下文（没有归属的任务需求）：如实落一条结论，不静默什么都不做。
    await recordConclusion(
      'insufficient_evidence',
      '这条复盘没有归属到任务需求，改进分析链路没有可分析的范围，本次没有产出候选；补上任务归属后可再次确认。',
    );
    return;
  }
  try {
    const { notifyRequirementSettled } = await import('./evolution-card');
    await notifyRequirementSettled(userId, requirement.id, 'review_confirmed');
    const { scheduleKstarEvolution } = await import('./evolution-evaluate');
    scheduleKstarEvolution(userId, requirement.id, 'review_confirmed');
  } catch (error) {
    log.warn('kstar confirm improvement analysis degraded', {
      userId,
      episodeId: episode.id,
      requirementId: requirement.id,
      error: (error as Error).message,
    });
    await recordConclusion(
      'analysis_failed',
      '改进分析链路执行失败（归因：unknown），本次没有产出候选。',
      { requirementId: requirement.id, failureCategory: 'unknown' },
    );
  }
}

/** 用户可人工裁决两类复盘：显式待确认，以及系统因证据不足自动跳过且尚未由用户处置的未判定记录。 */
export function canConfirmKstarReview(
  review: Pick<KstarReviewRecord, 'reviewState' | 'reviewStatus' | 'inferenceMethod'>,
): boolean {
  if (review.reviewStatus === 'rejected') return false;
  if (review.reviewState === 'needs_confirmation' && review.reviewStatus !== 'skipped') return true;
  return review.reviewState === 'unknown' && review.inferenceMethod !== 'user';
}

export async function confirmKstarReview(
  userId: string,
  episodeId: string,
  input: ConfirmKstarReviewInput,
  bridge: KstarCandidateBridge = retiredCandidateBridge,
): Promise<KstarClosureResult> {
  return serializeClosure(confirmationLocks, `${userId}:${episodeId}`, async () => {
    const episode = await readKstarEpisode(userId, episodeId);
    if (!episode) throw new Error('kstar episode not found');
    const current = await readKstarReview(userId, episodeId);
    if (!current) throw new Error('kstar review not found');
    const checkRevision = input.expectedRevision !== undefined;
    if (checkRevision && (!canConfirmKstarReview(current)
      || kstarReviewRevision(episode, current) !== input.expectedRevision)) {
      throw new KstarReviewChangedError('kstar review changed since it was opened');
    }
    const review = await saveKstarReview(userId, episode, confirmationReviewInput(episode, current, input), checkRevision
      ? { expectedReview: current, isCurrent: input.isCurrent }
      : undefined);
    const { notifyCognitionWrite } = await import('../recall/store-events');
    notifyCognitionWrite(userId, 'kstar-reviews', 'update', review.id);
    const result = await reconcileKstarExtraction(userId, episode, review);
    // 用户判定是需求验收的权威来源（R04）：回写需求收口。skip 不算判定，
    // 不能拿它抹掉已有推断；收口失败只降级，不影响已落盘的评审终态。
    if (episode.requirementId && input.verdict !== 'skip') {
      try {
        const { closeKstarRequirement } = await import('./requirement-closure');
        const feedbackText = input.reason || input.actualResult;
        await closeKstarRequirement(userId, {
          requirementId: episode.requirementId,
          userFeedback: { verdict: input.verdict, ...(feedbackText ? { text: feedbackText } : {}) },
        });
      } catch (error) {
        log.warn('kstar requirement verdict closure degraded', {
          userId, episodeId: episode.id, error: (error as Error).message,
        });
      }
    }
    // review 已落终态 → 改进分析链路放到后台继续（判断 8：同步落账、异步
    // 加工）。用户确认的响应不等模型分析；链路失败只记日志，终态已持久化。
    void continueImprovementAnalysisAfterConfirm(userId, episode, review, input.verdict).catch((error) => {
      log.warn('kstar improvement analysis after confirm degraded', {
        userId, episodeId: episode.id, error: (error as Error).message,
      });
    });
    return result;
  });
}

/**
 * Draft candidates are the user's decision unit: accepting the concrete change
 * confirms the evidence review, rejecting it retires the review. Neither path
 * closes the requirement or schedules another evolution pass.
 */
async function transitionDraftReview(
  userId: string,
  episodeId: string,
  candidateId: string,
  target: 'confirmed' | 'skipped',
  actor: 'user' | 'system' = 'user',
  options?: { expectedReview: KstarReviewRecord; isCurrent?: () => boolean },
): Promise<KstarReviewRecord> {
  return serializeClosure(confirmationLocks, `${userId}:${episodeId}`, async () => {
    const episode = await readKstarEpisode(userId, episodeId);
    if (!episode) throw new Error('kstar episode not found');
    const current = await readKstarReview(userId, episodeId);
    if (!current) throw new Error('kstar review not found');
    if (options && !isDeepStrictEqual(current, options.expectedReview)) throw new Error('KSTAR review changed before decision');
    if (target === 'confirmed' && isKstarReviewEvolutionReady(current)) return current;
    if (target === 'skipped' && current.reviewStatus === 'skipped') return current;
    if (target === 'confirmed' && (current.reviewStatus === 'skipped' || current.reviewState === 'unknown'))
      throw new Error('draft review is retired');
    if (target === 'skipped' && isKstarReviewEvolutionReady(current))
      throw new Error('draft review is already accepted');
    const now = new Date().toISOString();
    const next = await saveKstarReviewRecord(userId, {
      ...current,
      ...(target === 'confirmed'
        ? {
          reviewState: 'confirmed',
          reviewStatus: 'confirmed',
          needsConfirmation: false,
          confirmedAt: now,
          inferenceMethod: actor === 'system' ? 'auto' : 'user',
          ...(isKstarReviewDraftEligible(current) ? { draftApproval: {
            confirmedAt: now,
            ...(current.confirmedAt !== undefined ? { originalConfirmedAt: current.confirmedAt } : {}),
            ...(current.inferenceMethod !== undefined ? { originalInferenceMethod: current.inferenceMethod } : {}),
            ...(current.needsConfirmation === false ? { originalNeedsConfirmation: false as const } : {}),
          } } : {}),
        }
        : {
          reviewState: 'unknown',
          reviewStatus: 'skipped',
          needsConfirmation: false,
          inferenceMethod: 'user',
        }),
    }, episode.evidenceRefs, { expectedReview: current, isCurrent: options?.isCurrent });
    const { notifyCognitionWrite } = await import('../recall/store-events');
    notifyCognitionWrite(userId, 'kstar-reviews', 'update', next.id);
    log.info('kstar draft review transitioned', { userId, episodeId, candidateId, target });
    return next;
  });
}

export function confirmKstarReviewForDraftApproval(
  userId: string,
  episodeId: string,
  candidateId: string,
  actor: 'user' | 'system' = 'user',
  options?: { expectedReview: KstarReviewRecord; isCurrent?: () => boolean },
): Promise<KstarReviewRecord> {
  return transitionDraftReview(userId, episodeId, candidateId, 'confirmed', actor, options);
}

/** Task-time automatic evolution accepted the review's concrete change. */
export function confirmKstarReviewForAutoEvolution(
  userId: string,
  episodeId: string,
): Promise<KstarReviewRecord> {
  return transitionDraftReview(userId, episodeId, 'auto-evolution', 'confirmed', 'system');
}

export function skipKstarReviewForDraftRejection(
  userId: string,
  episodeId: string,
  candidateId: string,
  options?: { expectedReview: KstarReviewRecord; isCurrent?: () => boolean },
): Promise<KstarReviewRecord> {
  return transitionDraftReview(userId, episodeId, candidateId, 'skipped', 'user', options);
}

/** Merge Commander-submitted completion evidence (kstar_control.finish) into
 *  an episode, so the review pipeline consumes the terminal evidence the
 *  Commander explicitly declared. Explicit evidence wins over message-derived
 *  text; missing evidence leaves the episode untouched. */
/**
 * 宿主收尾证据 → 结构化 verification。
 *
 * R04：任务验收由用户/宿主合同定，模型自报的 `completed` 不是通过证据。
 * 因此失败态（failed/cancelled/timed_out）可以确定为不通过；`completed`
 * 只记原文与状态，留给比对侧判 unknown——unknown 不等于 0，也不等于成功。
 */
function hostVerification(evidence: {
  finalStatus?: 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'waiting_confirmation';
  acceptanceEvidence: string[];
  producedFiles: string[];
  evidenceItems?: KstarEvidenceItem[];
  forecastCheck?: KstarForecastCheck;
}): { source: 'host_close'; status: 'failed' | 'unknown'; evidence: string[]; producedFiles: string[];
  evidenceItems?: KstarEvidenceItem[]; forecastCheck?: KstarForecastCheck } | undefined {
  // waiting_confirmation 是“目标未证实、等用户确认”，不是失败，也不是通过。
  // 即使校准缺席也保留收口证据；unknown 不能被解释为验收成功。
  if (!evidence.finalStatus) return undefined;
  if (evidence.finalStatus === 'waiting_confirmation') {
    return {
      source: 'host_close', status: 'unknown',
      evidence: evidence.acceptanceEvidence.slice(0, 24).map(row => String(row).slice(0, 1_000)),
      producedFiles: evidence.producedFiles.slice(0, 50),
      ...(evidence.evidenceItems?.length ? { evidenceItems: evidence.evidenceItems } : {}),
      ...(evidence.forecastCheck ? { forecastCheck: evidence.forecastCheck } : {}),
    };
  }
  const failed = evidence.finalStatus === 'failed' || evidence.finalStatus === 'cancelled' || evidence.finalStatus === 'timed_out';
  return {
    source: 'host_close',
    status: failed ? 'failed' : 'unknown',
    evidence: evidence.acceptanceEvidence.slice(0, 24).map(row => String(row).slice(0, 1_000)),
    producedFiles: evidence.producedFiles.slice(0, 50),
    ...(evidence.evidenceItems?.length ? { evidenceItems: evidence.evidenceItems } : {}),
    ...(evidence.forecastCheck ? { forecastCheck: evidence.forecastCheck } : {}),
  };
}

async function enrichEpisodeFromRequirementEvidence(
  userId: string,
  conversationId: string,
  episode: KstarEpisodeRecord,
  requirementId?: string,
): Promise<KstarEpisodeRecord> {
  try {
    const state = requirementId ? null : await readConversationTaskState(userId, conversationId);
    const resolvedRequirementId = requirementId || state?.currentRequirementId;
    const requirement = resolvedRequirementId
      ? await readKstarRequirement(userId, resolvedRequirementId)
      : null;
    if (requirement && requirement.conversationId !== conversationId) {
      throw new Error('KSTAR requirement conversation mismatch');
    }
    const evidence = requirement?.completionEvidence;
    if (!evidence) return episode;
    const r = { ...episode.r };
    // Explicit Commander-submitted terminal evidence wins over message-derived text.
    if (evidence.finalText?.trim()) r.finalText = evidence.finalText;
    if (evidence.producedFiles.length) {
      r.producedFiles = Array.from(new Set([...(r.producedFiles || []), ...evidence.producedFiles])).slice(0, 50);
    }
    const verification = hostVerification(evidence);
    if (verification) r.verification = verification;
    if (!r.finalText?.trim() && !r.producedFiles.length && !verification) return episode;
    return { ...episode, r };
  } catch (error) {
    log.warn('kstar completion evidence merge degraded', {
      userId,
      conversationId,
      error: (error as Error).message,
    });
    return episode;
  }
}

export async function captureRuntimeKstarClosure(input: RuntimeKstarClosureInput): Promise<KstarClosureResult> {
  const { bindNativeFormationEpisode, reconcileAcceptedFormationReferences } = await import('./formation-consumer');
  const episode = await bindNativeFormationEpisode(input.userId, buildRuntimeKstarEpisode(input));
  return serializeClosure(closureLocks, `${input.userId}:${episode.id}`, async () => {
    const closed = await finishClosure(input.userId, episode, input.bridge, input.inferReview);
    if (episode.requirementId) {
      const { appendNativeKstarEpisodeMembership } = await import('./requirement-store');
      await appendNativeKstarEpisodeMembership(input.userId, episode.id, closed.episode);
      await reconcileAcceptedFormationReferences(input.userId, episode.requirementId, [closed.episode.id]).catch(() => undefined);
    }
    return closed;
  });
}

export async function captureGroupKstarClosure(input: GroupKstarClosureInput): Promise<KstarClosureResult> {
  // Five-source evidence context: delta-r/delta-a reasoning evolves from ALL
  // cognition sources. Teaching signals + execution evaluations bound to this
  // conversation are resolved host-side and attached to the episode before
  // review inference; connectors may add authorized_external_system refs.
  let teachingRefs: CognitionSourceRef[] = [];
  let executionRefs: CognitionSourceRef[] = [];
  try {
    const [signals, executionGroups] = await Promise.all([
      import('../recall/teaching-service').then((m) => m.listUserTeachingSignals(input.userId, {
        conversationId: input.conversationId,
        status: 'active',
        limit: 50,
      })),
      import('../recall/source-catalog').then((m) => m.listCognitionSources(input.userId, {
        kinds: ['execution_evaluation'],
        conversationId: input.conversationId,
        limit: 10,
      })),
    ]);
    teachingRefs = normalizeCognitionSourceRefs(signals.map((signal) => ({
      kind: 'user_teaching_signal',
      subtype: 'teaching',
      scope: signal.scope,
      id: signal.id,
      ...(signal.title ? { title: signal.title } : {}),
    })));
    executionRefs = executionGroups.flatMap((group) => group.items);
  } catch (error) {
    log.warn('kstar five-source evidence resolution degraded', {
      userId: input.userId,
      conversationId: input.conversationId,
      error: (error as Error).message,
    });
  }
  const built = buildGroupKstarEpisode({
    ...input,
    ...(teachingRefs.length ? { userTeachingSignalRefs: teachingRefs } : {}),
    ...(executionRefs.length ? { executionEvaluationRefs: executionRefs } : {}),
  });
  // New-format snapshot terminal events carry reuse_turn_ids ([] here is
  // authoritative-empty, not "unknown"). When such an event reaches capture
  // WITHOUT its task/requirement identity (transient provenance loss), the
  // post-run current lifecycle may already belong to a LATER requirement — do
  // not enrich from it. True legacy events (reuse_turn_ids undefined) keep the
  // current-state fallback for backward compatibility.
  const hasSnapshotFormat = built.reuseTurnIds !== undefined;
  const degradedSnapshotWithoutRequirement = hasSnapshotFormat && !input.requirementId;
  let episode = degradedSnapshotWithoutRequirement
    ? built
    : await enrichEpisodeFromRequirementEvidence(
        input.userId,
        input.conversationId,
        built,
        input.requirementId,
      );
  // 空间归属：episode 构建链路（buildGroupKstarEpisode）不透传 workspaceId，
  // 这里从会话的 space_id 补齐——KStar 沉淀的资产才挂得到空间（空间资产
  // tab 按 asset.spaceId 过滤；否则全局可见但空间里看不到）。runtime 链路
  // （RuntimeRunRequest 禁止 conversation_id）无会话上下文，不做空间归属。
  try {
    const { getConversation } = await import('../chats');
    const conversation = await getConversation(input.userId, input.conversationId);
    const spaceId = conversation && typeof (conversation as { space_id?: unknown }).space_id === 'string'
      ? (conversation as { space_id: string }).space_id
      : undefined;
    if (spaceId && safeId(spaceId) && !episode.s?.workspaceId) {
      episode = { ...episode, s: { ...(episode.s || {}), workspaceId: spaceId } };
    }
  } catch (error) {
    log.warn('kstar episode space attribution degraded', {
      userId: input.userId,
      conversationId: input.conversationId,
      error: (error as Error).message,
    });
  }
  // 确定性世界模型度量（review 推理用）：期望 vs 实际由 forecast 记录
  // 确定性计算，模型只归因——全程独立后台 runner，不占 Commander 队列
  // （Commander review 回合已移除：实测其占队列 8-10s 且 lesson 产出为
  // 空，而确定性度量 + 对话历史的后台推理质量更稳定）。
  let forecast: Awaited<ReturnType<typeof import('../recall/world-model').readWorldModelForecast>> | null = null;
  if (input.forecastId) {
    try {
      const { readWorldModelForecast } = await import('../recall/world-model');
      forecast = await readWorldModelForecast(input.userId, input.forecastId);
    } catch {
      // 无 forecast 记录 → 退化为机械推断（现状行为）。
    }
  }
  const result = await serializeClosure(closureLocks, `${input.userId}:${episode.id}`, async () => {
    return finishClosure(input.userId, episode, input.bridge, input.inferReview, {
      // readWorldModelForecast returns the RECORD (forecast nested under
      // `record.forecast`); inferKstarReview expects the flat WorldModelForecast.
      ...(forecast ? { forecast: forecast.forecast } : {}),
      ...(input.forecastId ? { forecastStatus: forecast ? 'committed' : 'failed' } : {}),
      ...(input.messages?.length ? { messages: input.messages } : {}),
      ...(input.messages?.length ? { groupMessages: input.messages } : {}),
      conversationId: input.conversationId,
    });
  });
  const degradedSnapshotWithoutIdentity = hasSnapshotFormat
    && !input.taskId
    && !input.requirementId
    && !input.projectionId
    && !input.wakeRequestId;
  if (degradedSnapshotWithoutRequirement) {
    // Snapshot episodes without a requirement identity can bind ONLY through a
    // resolved projection/wake provenance match under the explicitly provided
    // task — never through the post-run current-lifecycle fallback. Surface
    // them so unattached degraded episodes stay observable (identifiers only,
    // no private text).
    log.warn('kstar snapshot episode has no requirement identity; attachment limited to provenance match', {
      userId: input.userId,
      episodeId: episode.id,
    });
  }
  if (!degradedSnapshotWithoutIdentity) {
    try {
      const { attachKstarEpisodeToRequirement } = await import('./requirement-state');
      await attachKstarEpisodeToRequirement(input.userId, {
        conversationId: input.conversationId,
        episodeId: episode.id,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.requirementId ? { requirementId: input.requirementId } : {}),
        ...(input.projectionId ? { projectionId: input.projectionId } : {}),
        ...(input.wakeRequestId ? { wakeRequestId: input.wakeRequestId } : {}),
      }, { allowCurrentRequirementFallback: !hasSnapshotFormat });
    } catch (error) {
      log.warn('kstar requirement episode attachment degraded', {
        userId: input.userId,
        episodeId: episode.id,
        error: (error as Error).message,
      });
    }
  }
  try {
    const { drainKstarTaskState } = await import('./task-aggregate');
    await drainKstarTaskState(input.userId, input.conversationId);
  } catch (error) {
    log.warn('kstar task drain degraded', {
      userId: input.userId,
      episodeId: episode.id,
      error: (error as Error).message,
    });
  }
  return result;
}

/** Historical indexing only: no inference, settlement, draft or publication.
 * A completed pass may be awaited before dependent card maintenance. Read or
 * association failures reject rather than report a false empty/complete scan. */
export async function reconcileKstarEpisodeMembership(
  userIdInput?: string,
  options: { signal?: AbortSignal; assertCurrent?: () => void } = {},
): Promise<{ scanned: number; appended: number; skipped: number }> {
  options.assertCurrent?.();
  const { captureSessionAccountGuard } = await import('../../model/core-agent/session-store');
  const userId = userIdInput ?? (await import('../users')).getActiveUserId();
  const account = captureSessionAccountGuard(userId);
  const assertCurrent = () => {
    account(); options.assertCurrent?.();
    if (options.signal?.aborted) throw new Error('kstar_membership_reconcile_aborted');
  };
  assertCurrent();
  const { listKstarEpisodes } = await import('./episode-store');
  const episodes = await listKstarEpisodes(userId, { strict: true });
  assertCurrent();
  const stats = { scanned: 0, appended: 0, skipped: 0 };
  for (const episode of episodes) {
    assertCurrent();
    if (!episode.requirementId) { stats.skipped += 1; continue; }
    stats.scanned += 1;
    const requirement = await readKstarRequirement(userId, episode.requirementId);
    assertCurrent();
    if (!requirement) throw new Error('kstar_membership_requirement_unavailable');
    if (requirement.episodeIds.includes(episode.id)) { stats.skipped += 1; continue; }
    await appendKstarEpisodeMembership(userId, episode.id, episode, assertCurrent);
    assertCurrent(); stats.appended += 1;
  }
  return stats;
}

/** Card owner awaits strict membership repair before any retirement. */
export async function reconcileNoInputEvolutionCards(
  userIdInput?: string, options: { signal?: AbortSignal; assertCurrent?: () => void } = {},
): Promise<number> {
  const userId = userIdInput ?? (await import('../users')).getActiveUserId();
  const { retireNoInputEvolutionCards } = await import('./evolution-card');
  return retireNoInputEvolutionCards(userId, options);
}

export type GroupKstarTerminalSubscribe = (listener: TaskTerminalListener) => () => void;
/** 会话消息形态：episode 构建用的窄输入 + 复盘卡标识。发卡幂等必须能按
 *  `reviewId` 在消息里查重，而 `GroupKstarMessageInput` 不含卡片字段——默认
 *  loader 从真实消息映射它；测试注入的 loader 不带该字段即视为"历史里没有卡"。 */
export interface GroupKstarMessageWithReviewCard extends GroupKstarMessageInput {
  kstar_review_card?: { kind?: string; reviewId?: string };
}
export type GroupKstarMessageLoader = (userId: string, conversationId: string, limit: number) => Promise<GroupKstarMessageWithReviewCard[]>;
export type GroupKstarReviewCardPublisher = (userId: string, conversationId: string, review: KstarReviewRecord) => Promise<void>;

export interface GroupKstarClosureRuntime {
  subscribe?: GroupKstarTerminalSubscribe;
  readMessages?: GroupKstarMessageLoader;
  capture?: (input: GroupKstarClosureInput) => Promise<KstarClosureResult>;
  publishReviewCard?: GroupKstarReviewCardPublisher;
}


async function defaultReviewCardPublisher(userId: string, conversationId: string, review: KstarReviewRecord): Promise<void> {
  const bus = await import('../group_chat/bus');
  await postKstarReviewCard(userId, conversationId, review, {
    send: async (payload) => {
      const message = await bus.enqueue({
        uid: userId,
        cid: conversationId,
        fromActorId: 'commander',
        text: payload.text,
        kstar_review_card: payload.kstar_review_card,
        forceTo: ['user'],
      });
      return { id: message.id };
    },
  });
}

/** 发卡幂等的进程内占位（键 = userId:conversationId:reviewId）。两层各有分工：
 *  消息里查重覆盖重启/历史重放；这张表覆盖"并发触发都在对方落盘之前通过查重"
 *  的窗口——占位在第一个 await 之前完成，所以同一 review 只有一条路径能到发送。 */
const reviewCardClaims = new Set<string>();

function reviewCardClaimKey(userId: string, conversationId: string, reviewId: string): string {
  return `${userId}:${conversationId}:${reviewId}`;
}

/** 触发条件收口：只在**终态收口**（waiting_input 是非终态，不发）且 review
 *  明确需要用户确认时发卡；其余路径零发卡。 */
function shouldPublishReviewCard(status: TaskTerminalStatus, review: KstarReviewRecord | undefined): review is KstarReviewRecord {
  if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') return false;
  return Boolean(review && review.needsConfirmation === true);
}

/** 在 capture 完成、review 落盘之后发卡（一 review 一卡）。发卡失败只记
 *  KstarFailureRecord(stage='control_receipt') + 日志：任务与 review 状态不变、
 *  不重试风暴，也不把异常抛回 capture 重试链（那会重跑整个 capture）。 */
async function publishReviewCardOnce(
  userId: string,
  conversationId: string,
  review: KstarReviewRecord,
  loadMessages: GroupKstarMessageLoader,
  publish: GroupKstarReviewCardPublisher,
): Promise<void> {
  const reviewId = typeof review.id === 'string' ? review.id.trim() : '';
  if (!reviewId) return;
  const claim = reviewCardClaimKey(userId, conversationId, reviewId);
  if (reviewCardClaims.has(claim)) return;
  reviewCardClaims.add(claim);
  try {
    // 消息里已有同 reviewId 的卡 → 已经发过（重启、历史重放、并发触发）。
    const messages = await loadMessages(userId, conversationId, 500);
    if (messages.some((message) => message.kstar_review_card?.reviewId === reviewId)) return;
    await publish(userId, conversationId, review);
  } catch (error) {
    // 失败不占位：本路径不重试（不给重试风暴），但后续独立的终态触发可以再试一次。
    reviewCardClaims.delete(claim);
    log.warn('kstar review card publish degraded', {
      userId,
      conversationId,
      reviewId,
      errorCode: 'review_card_publish_failed',
      error: (error as Error).message,
    });
    await recordKstarFailure(userId, {
      stage: 'control_receipt', errorCode: 'review_card_publish_failed',
      errorMessage: 'KSTAR review card publish failed; task closure and review state were preserved.',
      operationKey: `review-card-${reviewId}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 100),
      conversationId,
      ...(safeId(review.episodeId) ? { episodeId: review.episodeId } : {}),
    }).catch(() => undefined);
  }
}

async function defaultGroupMessageLoader(userId: string, conversationId: string, limit: number): Promise<GroupKstarMessageWithReviewCard[]> {
  const groupChat = await import('../group_chat');
  const messages = await groupChat.readMessages(userId, conversationId, limit);
  return messages.map((message) => {
    const base: GroupKstarMessageWithReviewCard = {
    id: message.id,
    ts: message.ts,
    from: message.from,
    ...(message.run_id ? { run_id: message.run_id } : {}),
    text: message.text,
    ...(message.produced ? { produced: message.produced } : {}),
    ...(message.failure_kind ? { failure_kind: message.failure_kind } : {}),
    ...(message.failure_code ? { failure_code: message.failure_code } : {}),
    ...(message.system_kind ? { system_kind: message.system_kind } : {}),
    ...(message.artifacts ? { artifacts: message.artifacts.slice(0, 10).map((artifact) => ({ id: artifact.id, title: artifact.title })) } : {}),
    ...(message.created_agents ? { created_agents: message.created_agents.slice(0, 10).map((agent) => ({ agent_id: agent.agent_id, name: agent.name })) } : {}),
    ...(message.created_skills ? { created_skills: message.created_skills.slice(0, 10).map((skill) => ({ skill_id: skill.skill_id, name: skill.name })) } : {}),
    ...(message.plan_announcement ? { plan_announcement: true } : {}),
    ...(message.dispatch ? { dispatch: true } : {}),
    ...(message.kstar_dispatch_narration ? { kstar_dispatch_narration: { ...message.kstar_dispatch_narration } } : {}),
    ...(message.process ? { process: message.process.slice(0, 300) } : {}),
    ...(message.recall_citations ? { recall_citations: message.recall_citations.slice(0, 12).map((citation) => ({
      asset_id: citation.asset_id,
      ...(citation.record_id ? { record_id: citation.record_id } : {}),
      version: citation.version,
      projection_id: citation.projection_id,
      ...(citation.forecast_id ? { forecast_id: citation.forecast_id } : {}),
    })) } : {}),
    };
    // 发卡幂等按 reviewId 查重需要看到历史卡片（卡片正文不进 episode 构建输入）。
    return message.kstar_review_card ? { ...base, kstar_review_card: message.kstar_review_card } : base;
  });
}

/** Subscribe to content-free group terminal events and capture details asynchronously. */
export function startGroupKstarClosure(runtime: GroupKstarClosureRuntime = {}): () => void {
  const subscribe = runtime.subscribe || subscribeTaskTerminals;
  const loadMessages = runtime.readMessages || defaultGroupMessageLoader;
  const capture = runtime.capture || captureGroupKstarClosure;
  const publishReviewCard = runtime.publishReviewCard || defaultReviewCardPublisher;
  const seen = new Set<string>();
  const inFlight = new Set<string>();
  const listener: TaskTerminalListener = (event: TaskTerminalEvent) => {
    const key = `${event.user_id}:${event.run_id}`;
    if (seen.has(key) || inFlight.has(key)) return;
    // 静默窗口自动闭环（设计 §5）：completed 终态立即安排窗口，不等待
    // capture（Commander review 可能耗时）——窗口计时从任务终态起算。
    // cancelled（用户中止）也安排窗口：中止任务不再悬挂——30min 静默后
    // 自动闭环（中止回合 review 证据不足 → 不沉淀，仅关任务）。
    if (event.status === 'completed' || event.status === 'cancelled') {
      void scheduleAutoClose(event.user_id, event.conversation_id);
    }
    const runCapture = async (attempt: number): Promise<void> => {
      inFlight.add(key);
      try {
        // The event only notifies. Admission re-reads the exact durable Run and
        // its formal delivery; aggregate last-message ids are not source proof.
        const resolution = event.kstar_provenance_resolution;
        if (event.status === 'completed' && resolution?.resolution === 'none'
          && resolution.run_id === event.run_id && resolution.conversation_id === event.conversation_id) {
          const ordinary = await (await import('../recall/turn-capture')).admitConversationTurnCapture({
            userId: event.user_id, conversationId: event.conversation_id,
            runId: resolution.run_id, terminalMessageId: resolution.owner_final_delivery_step_id,
          });
          if (ordinary.status === 'queued') {
            await (await import('../recall/capture-service')).scheduleRecallCapture(event.user_id, ordinary.captureId);
          }
          inFlight.delete(key); seen.add(key); return;
        }
        const messages = await loadMessages(event.user_id, event.conversation_id, 500);
            const result = await capture({
          userId: event.user_id,
          runId: event.run_id,
          conversationId: event.conversation_id,
          status: event.status,
          startedAtMs: event.started_at_ms,
          finishedAtMs: event.finished_at_ms,
          messages,
          ...(event.logical_run_id ? { logicalRunId: event.logical_run_id } : {}),
          ...(event.task_id ? { taskId: event.task_id } : {}),
          ...(event.requirement_id ? { requirementId: event.requirement_id } : {}),
          ...(event.execution_id ? { executionId: event.execution_id } : {}),
          ...(event.reuse_turn_ids !== undefined ? { reuseTurnIds: event.reuse_turn_ids } : {}),
          ...(event.reuse_turn_ids_truncated ? { reuseTurnIdsTruncated: true } : {}),
          ...(event.projection_id ? { projectionId: event.projection_id } : {}),
          ...(event.forecast_id ? { forecastId: event.forecast_id } : {}),
        });
        // 复盘卡恢复发送（US-704，D11）：capture 完成、review 落盘之后发卡。
        // 只发一次（reviewId 幂等）、只在终态收口且 review 需要确认时发；
        // 发卡失败不改任务/review 状态（见 publishReviewCardOnce）。
        if (shouldPublishReviewCard(event.status, result?.review)) {
          await publishReviewCardOnce(event.user_id, event.conversation_id, result.review, loadMessages, publishReviewCard);
        }
        inFlight.delete(key);
        seen.add(key);
      } catch {
        inFlight.delete(key);
        if (attempt < 1 && !seen.has(key)) {
          setTimeout(() => { void runCapture(attempt + 1); }, 0);
          return;
        }
        log.warn('kstar group terminal capture failed', {
          userId: event.user_id,
          runId: event.run_id,
          conversationId: event.conversation_id,
          errorCode: 'group_capture_failed',
        });
        void recordKstarFailure(event.user_id, {
          stage: 'capture', errorCode: 'group_capture_failed',
          errorMessage: 'KSTAR group terminal capture failed after retry.', conversationId: event.conversation_id,
          operationKey: `capture-${event.run_id}`, episodeId: `kse-${event.run_id}`,
        }).catch(() => undefined);
      }
    };
    void runCapture(0);
  };
  const unsubscribe = subscribe(listener);
  return () => {
    unsubscribe();
    seen.clear();
    inFlight.clear();
  };
}

// ──────────────────────────────────────────────────────────────────────────
// 静默窗口自动闭环（设计 §5）：任务终态后启动窗口，窗口内无新用户消息 →
// 自动 finish（沉淀）。用户消息到达 → 清除（见 bus.ts 的 cancel 钩子）。
// 重启恢复：startAutoCloseRecovery 扫描 task-state 中未过期且仍 open 的
// pendingAutoCloseAt，按剩余时间重建定时器。
// ──────────────────────────────────────────────────────────────────────────

/** 静默窗口默认时长：30 分钟（任务级闭环，不宜过短——OQ-7 可校准）。 */
export const AUTO_CLOSE_QUIET_MS = 30 * 60 * 1_000;

/** 测试注入：缩短窗口。 */
let _autoCloseQuietMsOverride: number | undefined;
export function _setAutoCloseQuietMsForTest(ms: number | undefined): void {
  _autoCloseQuietMsOverride = ms;
}

function autoCloseQuietMs(): number {
  return _autoCloseQuietMsOverride ?? AUTO_CLOSE_QUIET_MS;
}

/** 运行时到期定时器：key = userId:conversationId。
 *  终端调度时按剩余时间 arm；用户消息到达时清除；重启由 recovery 重建。
 *  （旧实现只在 boot 时 setTimeout(0) 检查一次，runAutoClose 未到期时仅
 *  重写 state 不建 timer——窗口到期永远不触发，只能靠下次重启补跑。） */
const autoCloseTimers = new Map<string, NodeJS.Timeout>();

function autoCloseKey(userId: string, conversationId: string): string {
  return `${userId}:${conversationId}`;
}

function clearAutoCloseTimer(key: string): void {
  const timer = autoCloseTimers.get(key);
  if (timer) clearTimeout(timer);
  autoCloseTimers.delete(key);
}

function armAutoCloseTimer(userId: string, conversationId: string, atMs: number): void {
  const key = autoCloseKey(userId, conversationId);
  clearAutoCloseTimer(key);
  const timer = setTimeout(() => {
    autoCloseTimers.delete(key);
    void runAutoClose(userId, conversationId);
  }, Math.max(0, atMs - Date.now()));
  autoCloseTimers.set(key, timer);
}

/** 在任务终态（completed run）后安排自动闭环。幂等：已有 pending 不重复；
 *  但每次都会按剩余时间重建运行时定时器（防 timer 丢失）。 */
export async function scheduleAutoClose(
  userId: string,
  conversationId: string,
): Promise<{ scheduled: boolean; at?: string }> {
  try {
    const { readConversationTaskState, replaceConversationTaskState } = await import('./requirement-store');
    const state = await readConversationTaskState(userId, conversationId);
    if (!state?.currentTaskId || !state.currentRequirementId) return { scheduled: false };
    if (state.taskComplete) return { scheduled: false }; // already closed
    if (state.pendingAutoCloseAt) {
      // 幂等：窗口已存在。重建定时器（可能在 cancel 后被重新调度时丢失）。
      armAutoCloseTimer(userId, conversationId, Date.parse(state.pendingAutoCloseAt));
      return { scheduled: true, at: state.pendingAutoCloseAt };
    }
    const at = new Date(Date.now() + autoCloseQuietMs()).toISOString();
    await replaceConversationTaskState(userId, {
      ...state,
      pendingAutoCloseAt: at,
      updatedAt: new Date().toISOString(),
    });
    armAutoCloseTimer(userId, conversationId, Date.parse(at));
    return { scheduled: true, at };
  } catch (error) {
    log.warn('kstar auto-close schedule degraded', {
      userId,
      conversationId,
      error: (error as Error).message,
    });
    return { scheduled: false };
  }
}

/** 用户新消息到达时清除 pending 自动闭环（由 bus enqueue 调用）。 */
export async function cancelAutoClose(
  userId: string,
  conversationId: string,
): Promise<void> {
  const key = autoCloseKey(userId, conversationId);
  clearAutoCloseTimer(key);
  try {
    const { readConversationTaskState, replaceConversationTaskState } = await import('./requirement-store');
    const state = await readConversationTaskState(userId, conversationId);
    if (!state?.pendingAutoCloseAt) return;
    await replaceConversationTaskState(userId, {
      ...state,
      pendingAutoCloseAt: undefined,
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    log.warn('kstar auto-close cancel degraded', {
      userId,
      conversationId,
      error: (error as Error).message,
    });
  }
}

/** 执行自动闭环：走 finish 控制路径（沉淀在 finish 内）。幂等。 */
export async function runAutoClose(
  userId: string,
  conversationId: string,
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const { readConversationTaskState } = await import('./requirement-store');
    const state = await readConversationTaskState(userId, conversationId);
    if (!state?.pendingAutoCloseAt) return { ok: false, reason: 'no pending auto-close' };
    if (state.taskComplete) return { ok: false, reason: 'already closed' };
    // 到期校验：窗口必须真的过了（重启恢复的定时器按剩余时间，仍可能早触发）。
    if (Date.parse(state.pendingAutoCloseAt) <= Date.now()) {
      const { executeKstarControl } = await import('./control-service');
      await executeKstarControl({ userId, conversationId, allowedToolNames: new Set(['kstar_control']) }, {
        operation: 'finish',
        idempotencyKey: `auto-close-${conversationId}-${state.currentRequirementId}`,
        result: {
          // 静默期不是验收：不带终态断言，收口记 unknown 等用户评审（R04）。
          finalText: 'Auto-closed after a quiet period (no further user input).',
          producedFiles: [],
          acceptanceEvidence: [],
          closeReason: 'auto_close_quiet',
        },
      }).catch(() => undefined);
      // 静默收口没有后续模型回合，回合结束时的 drain 不会发生：必须当场补
      // drain 把需求/任务落终局并清会话状态，否则任务永远停在 closing。
      try {
        const { drainKstarTaskState } = await import('./task-aggregate');
        await drainKstarTaskState(userId, conversationId);
      } catch (error) {
        log.warn('kstar auto-close drain degraded', {
          userId,
          conversationId,
          error: (error as Error).message,
        });
      }
      clearAutoCloseTimer(autoCloseKey(userId, conversationId));
      return { ok: true };
    }
    // 窗口未到期（恢复定时器早触发）：按剩余时间重建。
    const { scheduleAutoClose: reschedule } = await import('./task-closure');
    await reschedule(userId, conversationId);
    return { ok: false, reason: 'window not expired yet' };
  } catch (error) {
    log.warn('kstar auto-close run degraded', {
      userId,
      conversationId,
      error: (error as Error).message,
    });
    return { ok: false, reason: (error as Error).message };
  }
}

/** 启动时恢复：扫描当前激活用户的 task-states，为未过期的 pendingAutoCloseAt
 *  按剩余时间重建运行时定时器；已过期的直接跑 auto-close。 */
export function startAutoCloseRecovery(
  runtime: { scan?: () => Promise<Array<{ userId: string; conversationId: string }>> } = {},
): () => void {
  const scan = runtime.scan || (async () => {
    try {
      const { listKstarJsonRecords } = await import('./episode-store');
      const { getActiveUserId } = await import('../users');
      const userId = getActiveUserId();
      const records = await listKstarJsonRecords(userId, 'task-states');
      return records.map((r) => ({ userId, conversationId: r.id }));
    } catch {
      return [];
    }
  });
  void scan().then((entries) => {
    for (const entry of entries) {
      void (async () => {
        try {
          const { readConversationTaskState } = await import('./requirement-store');
          const state = await readConversationTaskState(entry.userId, entry.conversationId);
          if (!state?.pendingAutoCloseAt || state.taskComplete) return;
          const atMs = Date.parse(state.pendingAutoCloseAt);
          if (atMs <= Date.now()) {
            void runAutoClose(entry.userId, entry.conversationId);
          } else {
            armAutoCloseTimer(entry.userId, entry.conversationId, atMs);
          }
        } catch {
          // degraded state → skip; a later boot re-scans.
        }
      })();
    }
  }).catch((error) => {
    log.warn('kstar auto-close recovery scan degraded', { error: (error as Error).message });
  });
  return () => {
    for (const timer of autoCloseTimers.values()) clearTimeout(timer);
    autoCloseTimers.clear();
  };
}
