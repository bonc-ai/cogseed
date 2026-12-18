/**
 * KSTAR 夜间子链路：查看会话并生成待审批、巡检已有本体与技能、对账已有
 * 待审批，最后补跑所有尚未完成的已收口 requirement 的 evolution card。
 *
 * 运行态、逐条收据和摘要都落在 evolution-nightly 集合：
 *   runtime   正在跑的指针（进程重启后据此收尾 interrupted）
 *   run-<id>  本轮逐条结果，运行中增量写入
 *   last-run  摘要 + 最近 10 轮索引，给控制台和模型状态工具读
 *   last-window-attempt  自动窗口回执，供原调度 tick 去重；手动运行不覆盖
 * 控制台仍只读前三类记录；提取阶段内部复用 recall 夜间 sweep，capture 记录
 * 只作过程收据，候选仍走统一候选入口。
 */
import { randomBytes } from 'node:crypto';

import { createLogger } from '../../logger';
import { safeId } from '../../storage';
import { scheduleBootBackground, type ScheduledBootBackgroundTask } from '../../util/boot_init';
import {
  isWithinNightlyWindow,
  nextNightlyRunAt,
  readRecallCaptureSettings,
  type RecallCaptureSettingsRecord,
} from '../recall/capture-settings';
import { isCaptureModelFailureHeld } from '../recall/capture-model-budget';
import { resolveRecallCaptureModelCandidates } from '../recall/capture-model-selection';
import { listRecallCandidates } from '../recall/candidate-service';
import { notifyCognitionWrite } from '../recall/store-events';
import { listKstarRequirements } from './requirement-store';
import { readKstarJsonRecord, replaceKstarJsonRecord } from './episode-store';
import { closeKstarRequirement } from './requirement-closure';
import {
  evolutionCardId,
  notifyRequirementSettled,
  readEvolutionCard,
  type KstarEvolutionCardRecord,
  type KstarEvolutionTarget,
} from './evolution-card';
import { evaluateKstarEvolution, isEvolutionPending, isEvolutionAwaitingReviewConfirmation, reconcileEvolutionReceipts, type RunKstarEvolutionOptions } from './evolution-evaluate';
import { backgroundModelHeldReason } from './review-inference';
import { readKstarReview } from './review-service';
import { reviewEvolutionTarget } from './review-target';
import {
  conversationItem,
  type NightlyExtractionItem,
  type NightlyExtractionResult,
  type RunNightlyExtractionOptions,
} from './nightly-extraction';
import type { KstarRequirementRecord } from './requirement-types';
import type { KstarJsonRecord } from './types';

const log = createLogger('kstar.nightly-evolution');
const TICK_MS = 15 * 60_000;
const COLLECTION = 'evolution-nightly';
const LAST_RUN_ID = 'last-run';
const LAST_WINDOW_ATTEMPT_ID = 'last-window-attempt';
const RUNTIME_ID = 'runtime';
const RUN_PREFIX = 'run-';
const RECENT_LIMIT = 10;
const DAY_MS = 24 * 60 * 60_000;
const NOTIFY_THROTTLE_MS = 500;
const DECLINE_REASONS = new Set(['model_declined', 'no_actions', 'no_plan', 'no_reusable_lesson']);

export type NightlyTrigger = 'nightly' | 'catchup' | 'manual';
export type NightlyOutcome = 'applied' | 'awaiting_confirmation' | 'no_change'
  | 'blocked' | 'failed' | 'declined' | 'skipped' | 'deferred';
export type NightlyRunStage = 'conversation' | 'inspection' | 'evolution';

export interface NightlyRunTarget {
  kind: 'ontology' | 'skill';
  status: string;
  candidateId?: string;
  skillId?: string;
  proposalId?: string;
  recordIds?: string[];
  observationStatus?: string;
  observationUntil?: string;
  watchUntil?: string;
  regression?: string;
}

export interface NightlyRunItem {
  /** Missing on records written before the extraction stages existed. */
  stage?: NightlyRunStage;
  requirementId?: string;
  conversationId?: string;
  captureId?: string;
  findingKey?: string;
  findingCategory?: 'duplicate' | 'outdated' | 'conflict';
  candidateIds?: string[];
  assetIds?: string[];
  title: string;
  cardId?: string;
  outcome: NightlyOutcome;
  reasons: string[];
  targets: NightlyRunTarget[];
  at: string;
}

export interface NightlyCounts {
  scanned: number;
  evaluated: number;
  awaiting: number;
  skipped: number;
  blocked: number;
  failed: number;
  declined: number;
  conversations?: number;
  candidates?: number;
  inspected?: number;
  findings?: number;
  pending?: number;
  pendingBefore?: number;
  superseded?: number;
}

export interface NightlySweepSummary {
  ran: boolean;
  reason?: string;
  reviewDay?: string;
  conversations?: number;
  candidates?: number;
  pendingBefore?: number;
  superseded?: number;
  inspected?: number;
  findings?: number;
}

export interface EvolutionRunProgress {
  status?: 'queued' | 'running' | 'completed' | 'held' | 'cancelled' | 'failed';
  reason?: string;
  processed?: number;
  /** Successful full-window completion, never merely a held run's timestamp. */
  lastRunAt?: string;
}
export interface NightlyEvolutionOptions extends RunKstarEvolutionOptions {
  limit?: number;
  /** Externally authorized extraction adapter; configuration/draft quota never grants model fees. */
  runExtraction?: (userId: string, options: RunNightlyExtractionOptions) => Promise<NightlyExtractionResult>;
  /** Production injects the one cognition-scan stage; tests that omit it stay focused. */
  runCognitionScan?: (input: { trigger: NightlyTrigger; signal?: AbortSignal }) => Promise<{ ok: boolean } | void>;
}

export interface NightlyRunRecord extends KstarJsonRecord, EvolutionRunProgress {
  schemaVersion: 1;
  runId: string;
  trigger: NightlyTrigger;
  windowKey?: string;
  startedAt: string;
  finishedAt?: string;
  aborted?: boolean;
  interrupted?: boolean;
  items: NightlyRunItem[];
  maintenance?: { closed: number; failed: number };
  counts: NightlyCounts;
  sweep?: NightlySweepSummary;
}

export interface NightlyRuntimeRecord extends KstarJsonRecord {
  schemaVersion: 1;
  running: boolean;
  runId?: string;
  trigger?: NightlyTrigger;
  startedAt?: string;
  finishedAt?: string;
  windowKey?: string;
  total: number;
  done: number;
  phase?: 'scan' | 'conversations' | 'inspection' | 'evolution' | 'finalizing';
  currentRequirementId?: string;
  currentTitle?: string;
  stopRequested: boolean;
  updatedAt: string;
}

export interface NightlyRunSummary extends EvolutionRunProgress {
  scanned: number;
  evaluated: number;
  skipped: number;
  failed: number;
  windowKey?: string;
  runId: string;
  trigger: NightlyTrigger;
  startedAt: string;
  finishedAt?: string;
  aborted?: boolean;
  interrupted?: boolean;
  counts: NightlyCounts;
}

export interface NightlyLastRunRecord extends KstarJsonRecord, EvolutionRunProgress {
  schemaVersion: 1;
  lastRunAt?: string;
  windowKey?: string;
  /** Last window where an automatic pass ran to any terminal state. */
  attemptedWindowKey?: string;
  /** Requirements still waiting after this pass filled the batch limit. */
  pendingRemaining?: number;
  trigger: NightlyTrigger;
  scanned: number;
  evaluated: number;
  awaiting?: number;
  skipped: number;
  failed: number;
  blocked: number;
  declined: number;
  runId: string;
  startedAt: string;
  finishedAt?: string;
  aborted?: boolean;
  interrupted?: boolean;
  conversations?: number;
  candidates?: number;
  inspected?: number;
  findings?: number;
  pending?: number;
  pendingBefore?: number;
  superseded?: number;
  recent: NightlyRunSummary[];
}

interface NightlyWindowAttemptRecord extends NightlyLastRunRecord {
  trigger: 'nightly' | 'catchup';
  attemptedWindowKey: string;
  completeWindow: boolean;
  pendingRemaining: number;
}

export interface NightlyLastRunView extends NightlyRunSummary {
  lastRunAt?: string;
  items: NightlyRunItem[];
}

export type NightlyWindowState = 'idle' | 'running' | 'scheduled' | 'completed'
  | 'partial' | 'failed' | 'aborted' | 'interrupted' | 'paused' | 'missed';

export interface NightlyWindowStatus {
  state: NightlyWindowState;
  withinWindow: boolean;
  nextRunAt?: string;
  lastRunAt?: string;
}

export interface NightlyStatus {
  settings: RecallCaptureSettingsRecord;
  window: NightlyWindowStatus;
  runtime: NightlyRuntimeRecord;
  lastRun: NightlyLastRunView | null;
  recentRuns: NightlyRunSummary[];
}

export interface StartNightlyEvolutionResult {
  accepted: boolean;
  runId?: string;
  reason?: string;
  pass?: Promise<NightlyRunSummary>;
}

export interface KstarNightlyEvolutionHandle {
  stop(): void;
}

interface ActiveRun {
  userId: string;
  processed: number;
  fullWindow: boolean;
  runId: string;
  trigger: NightlyTrigger;
  startedAt: string;
  windowKey: string;
  abortRequested: boolean;
  total: number;
  controller: AbortController;
  pass?: Promise<NightlyRunSummary>;
}

let activeNightlyRun: ActiveRun | null = null;

function isDeclineReason(reason: string): boolean {
  return DECLINE_REASONS.has(reason) || reason.startsWith('model_declined:');
}

function minutesOf(value: string): number { const [h, m] = value.split(':').map(Number); return h * 60 + m; }
function windowKeyOf(now: Date, settings: RecallCaptureSettingsRecord): string {
  now = new Date(now);
  if (minutesOf(settings.nightlyStart) > minutesOf(settings.nightlyEnd) && now.getHours() * 60 + now.getMinutes() < minutesOf(settings.nightlyEnd)) now.setDate(now.getDate() - 1);
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function makeRunId(): string {
  return `${RUN_PREFIX}${Date.now()}-${randomBytes(3).toString('hex')}`;
}

function boundedTitle(value: unknown): string {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 160);
}

function emptyCounts(): NightlyCounts {
  return {
    scanned: 0, evaluated: 0, awaiting: 0, skipped: 0, blocked: 0, failed: 0, declined: 0,
    conversations: 0, candidates: 0, inspected: 0, findings: 0, pending: 0, pendingBefore: 0, superseded: 0,
  };
}

function stageOf(item: NightlyRunItem): NightlyRunStage {
  return item.stage || 'evolution';
}

function deriveCounts(items: NightlyRunItem[], sweep?: NightlySweepSummary): NightlyCounts {
  const counts = emptyCounts();
  counts.scanned = items.length;
  for (const item of items) {
    const evolution = stageOf(item) === 'evolution';
    switch (item.outcome) {
      case 'applied':
      case 'no_change':
        if (evolution) counts.evaluated += 1;
        break;
      case 'awaiting_confirmation':
        if (evolution) counts.evaluated += 1;
        counts.awaiting += 1;
        break;
      case 'blocked':
        counts.blocked += 1;
        break;
      case 'failed':
        counts.failed += 1;
        break;
      case 'declined':
        if (evolution) counts.declined += 1;
        else counts.skipped += 1;
        break;
      case 'deferred':
        counts.skipped += 1;
        break;
      default:
        counts.skipped += 1;
    }
  }
  if (sweep) {
    counts.conversations = Number(sweep.conversations) || 0;
    counts.candidates = Number(sweep.candidates) || 0;
    counts.inspected = Number(sweep.inspected) || 0;
    counts.findings = Number(sweep.findings) || 0;
    counts.pendingBefore = Number(sweep.pendingBefore) || 0;
    counts.superseded = Number(sweep.superseded) || 0;
  }
  // A partial sweep receipt can be missing while the item list already has
  // finished work (live progress, restart recovery). Items are authoritative.
  const conversationItems = items.filter(item => stageOf(item) === 'conversation');
  counts.conversations = Math.max(counts.conversations, new Set(conversationItems
    .flatMap(item => item.conversationId ? [item.conversationId] : [])).size, conversationItems.length);
  counts.candidates = Math.max(counts.candidates, new Set(items.flatMap(item => item.candidateIds || [])).size);
  counts.findings = Math.max(counts.findings, items.filter(item =>
    stageOf(item) === 'inspection' && item.findingKey).length);
  // Suggestions and findings are reviewable even when their originating item
  // is a failed conversation or a stopped stock pass.
  const evolutionAwaiting = items.filter(item =>
    stageOf(item) === 'evolution' && item.outcome === 'awaiting_confirmation').length;
  counts.pending = (counts.candidates || 0) + (counts.findings || 0) + evolutionAwaiting;
  return counts;
}

/** last-run 的 skipped 沿用旧聚合口径：跳过 + 模型放弃 + 重试耗尽的阻塞卡。 */
function legacySkippedCount(items: NightlyRunItem[], counts: NightlyCounts): number {
  const retryBlocked = items.filter((item) => item.outcome === 'blocked' && item.reasons.includes('retry_exhausted')).length;
  return counts.skipped + counts.declined + retryBlocked;
}

function lastReasons(card: KstarEvolutionCardRecord): string[] {
  const attempts = Array.isArray(card.attempts) ? card.attempts : [];
  const last = attempts.at(-1);
  return Array.isArray(last?.reasons) ? [...last.reasons] : [];
}

function mapTargets(targets: KstarEvolutionTarget[] | undefined): NightlyRunTarget[] {
  if (!Array.isArray(targets)) return [];
  return targets.map((target) => target.kind === 'ontology'
    ? {
      kind: 'ontology' as const,
      status: target.status,
      candidateId: target.candidateId,
      ...(target.recordIds?.length ? { recordIds: [...target.recordIds] } : {}),
      ...(target.observation ? {
        observationStatus: target.observation.status,
        observationUntil: target.observation.until,
      } : {}),
    }
    : {
      kind: 'skill' as const,
      status: target.status,
      skillId: target.skillId,
      proposalId: target.proposalId,
      ...(target.mode === 'create' ? { candidateId: target.proposalId } : {}),
      ...(target.watchUntil ? { watchUntil: target.watchUntil } : {}),
      ...(target.regression ? { regression: target.regression } : {}),
    });
}

function outcomeForCardStatus(status: KstarEvolutionCardRecord['status']): NightlyOutcome {
  switch (status) {
    case 'applied': return 'applied';
    case 'awaiting_confirmation': return 'awaiting_confirmation';
    case 'no_change': return 'no_change';
    case 'blocked': return 'blocked';
    case 'failed': return 'failed';
    default: return 'skipped';
  }
}

function summaryOf(record: NightlyRunRecord): NightlyRunSummary {
  const counts = record.counts || deriveCounts(Array.isArray(record.items) ? record.items : []);
  return {
    runId: record.runId,
    trigger: record.trigger,
    startedAt: record.startedAt,
    ...(record.finishedAt ? { finishedAt: record.finishedAt } : {}),
    ...(record.aborted ? { aborted: true } : {}),
    ...(record.interrupted ? { interrupted: true } : {}),
    counts,
    scanned: counts.scanned, evaluated: counts.evaluated,
    skipped: counts.skipped, failed: counts.failed,
    status: record.status, processed: record.processed || 0,
    ...(record.reason ? { reason: record.reason } : {}),
    ...(record.lastRunAt ? { lastRunAt: record.lastRunAt } : {}),
    ...(record.windowKey ? { windowKey: record.windowKey } : {}),
  };
}

function summaryOfView(view: NightlyLastRunView): NightlyRunSummary {
  return {
    runId: view.runId,
    trigger: view.trigger,
    startedAt: view.startedAt,
    ...(view.finishedAt ? { finishedAt: view.finishedAt } : {}),
    ...(view.aborted ? { aborted: true } : {}),
    ...(view.interrupted ? { interrupted: true } : {}),
    counts: view.counts,
    scanned: view.counts.scanned, evaluated: view.counts.evaluated,
    skipped: view.counts.skipped, failed: view.counts.failed,
    status: view.status, processed: view.processed || 0,
    ...(view.reason ? { reason: view.reason } : {}),
  };
}

function countsFromLastRun(record: NightlyLastRunRecord): NightlyCounts {
  // 旧记录没有逐条明细：skipped 已包含 declined 与重试耗尽的阻塞卡，不能再相加。
  return {
    scanned: Number(record.scanned) || 0,
    evaluated: Number(record.evaluated) || 0,
    awaiting: Number(record.awaiting) || 0,
    skipped: Number(record.skipped) || 0,
    blocked: Number(record.blocked) || 0,
    failed: Number(record.failed) || 0,
    declined: 0,
    conversations: Number(record.conversations) || 0,
    candidates: Number(record.candidates) || 0,
    inspected: Number(record.inspected) || 0,
    findings: Number(record.findings) || 0,
    pending: Number(record.pending) || 0,
    pendingBefore: Number(record.pendingBefore) || 0,
    superseded: Number(record.superseded) || 0,
  };
}

function notifyNightly(userId: string, runId: string): void {
  notifyCognitionWrite(userId, COLLECTION, 'update', runId);
}

async function readRuntime(userId: string): Promise<NightlyRuntimeRecord | null> {
  const record = await readKstarJsonRecord(userId, COLLECTION, RUNTIME_ID).catch(() => null);
  return record ? record as NightlyRuntimeRecord : null;
}

async function readLastRun(userId: string): Promise<NightlyLastRunRecord | null> {
  const record = await readKstarJsonRecord(userId, COLLECTION, LAST_RUN_ID).catch(() => null);
  return record ? record as NightlyLastRunRecord : null;
}

/** Automatic admission facts are separate from the latest UI/manual summary. */
async function readLastWindowAttempt(userId: string): Promise<NightlyLastRunRecord | null> {
  // Propagate damaged/unreadable receipts: treating them as absent would dispatch
  // another automatic pass. The existing tick catch holds until a later tick.
  const record = await readKstarJsonRecord(userId, COLLECTION, LAST_WINDOW_ATTEMPT_ID);
  if (record) {
    const pendingRemaining = record.pendingRemaining === undefined ? 0 : record.pendingRemaining;
    if (!['nightly', 'catchup'].includes(String(record.trigger))
      || typeof record.attemptedWindowKey !== 'string' || !record.attemptedWindowKey
      || typeof record.completeWindow !== 'boolean'
      || !Number.isSafeInteger(pendingRemaining) || Number(pendingRemaining) < 0
      || !['completed', 'held', 'failed', 'cancelled'].includes(String(record.status))) {
      throw new Error('malformed kstar nightly window attempt');
    }
    return { ...record, pendingRemaining } as NightlyWindowAttemptRecord;
  }
  // Prior versions kept automatic facts only in last-run. Use only an explicit
  // automatic owner; a manual summary provides no evidence of a window attempt.
  const legacy = await readKstarJsonRecord(userId, COLLECTION, LAST_RUN_ID) as NightlyLastRunRecord | null;
  return legacy && (legacy.trigger === 'nightly' || legacy.trigger === 'catchup') ? legacy : null;
}

export async function readNightlyRun(userId: string, runId: string): Promise<NightlyRunRecord | null> {
  if (!safeId(userId)) throw new Error('invalid kstar nightly user');
  if (!safeId(runId) || !runId.startsWith(RUN_PREFIX)) throw new Error('invalid kstar nightly run id');
  const record = await readKstarJsonRecord(userId, COLLECTION, runId);
  return record ? record as NightlyRunRecord : null;
}

function normalizeRuntime(record: NightlyRuntimeRecord | null): NightlyRuntimeRecord {
  if (!record) {
    return {
      schemaVersion: 1, ownerId: '', id: RUNTIME_ID, running: false,
      total: 0, done: 0, stopRequested: false, updatedAt: new Date().toISOString(),
    };
  }
  return {
    ...record,
    running: record.running === true,
    total: Number(record.total) || 0,
    done: Number(record.done) || 0,
    stopRequested: record.stopRequested === true,
  };
}

async function writeRuntime(userId: string, runtime: NightlyRuntimeRecord): Promise<void> {
  await replaceKstarJsonRecord(userId, COLLECTION, runtime);
}

function runtimeRecord(
  userId: string,
  context: ActiveRun,
  patch: {
    running: boolean;
    total: number;
    done: number;
    phase?: NightlyRuntimeRecord['phase'];
    currentRequirementId?: string;
    currentTitle?: string;
    finishedAt?: string;
    stopRequested?: boolean;
  },
): NightlyRuntimeRecord {
  return {
    schemaVersion: 1,
    ownerId: userId,
    id: RUNTIME_ID,
    running: patch.running,
    runId: context.runId,
    trigger: context.trigger,
    startedAt: context.startedAt,
    windowKey: context.windowKey,
    total: patch.total,
    done: patch.done,
    ...(patch.phase ? { phase: patch.phase } : {}),
    ...(patch.currentRequirementId ? { currentRequirementId: patch.currentRequirementId } : {}),
    ...(patch.currentTitle ? { currentTitle: patch.currentTitle } : {}),
    stopRequested: patch.stopRequested ?? context.abortRequested,
    updatedAt: new Date().toISOString(),
    ...(patch.finishedAt ? { finishedAt: patch.finishedAt } : {}),
  };
}

export function activeNightlyRunId(userId?: string): string | null {
  const entries = [...executions].filter(([ownerId]) => !userId || ownerId === userId)
    .flatMap(([, owned]) => [...owned.values()]);
  return entries.find(execution => execution.started)?.context.runId
    || (activeNightlyRun && (!userId || activeNightlyRun.userId === userId) ? activeNightlyRun.runId : null);
}

/** Synchronous UI request; stopKstarEvolution also awaits the same handles. */
export function stopKstarNightlyEvolution(userId?: string): boolean {
  let stopped = false;
  if (activeNightlyRun && (!userId || activeNightlyRun.userId === userId)) {
    activeNightlyRun.abortRequested = true; activeNightlyRun.controller.abort(); stopped = true;
  }
  for (const [ownerId, entries] of executions) {
    if (userId && ownerId !== userId) continue;
    for (const execution of entries.values()) {
      execution.context.abortRequested = true;
      execution.context.controller.abort();
      execution.scheduled.cancel();
      if (!execution.started) execution.finish();
      stopped = true;
    }
  }
  return stopped;
}

async function evaluateNightlyRequirement(userId: string, requirement: KstarRequirementRecord,
  options: RunKstarEvolutionOptions = {}): Promise<NightlyRunItem> {
  const base = { stage: 'evolution' as const, requirementId: requirement.id, conversationId: requirement.conversationId,
    title: boundedTitle(requirement.title || requirement.goalText), at: new Date().toISOString(), cardId: evolutionCardId(requirement.id) };
  try {
    const result = await evaluateKstarEvolution(userId, requirement.id, { ...options, trigger: options.trigger || 'nightly_catchup' });
    if (!result) return { ...base, outcome: 'skipped', reasons: ['no_episode'], targets: [] };
    const reasons = lastReasons(result);
    let outcome = outcomeForCardStatus(result.status);
    if (outcome === 'no_change' && reasons.some(isDeclineReason)) outcome = 'declined';
    const candidateIds = result.targets.filter(target => target.kind === 'skill' && target.mode === 'create')
      .map(target => target.kind === 'skill' ? target.proposalId : '').filter(Boolean);
    return { ...base, cardId: result.id, outcome, reasons: reasons.length ? reasons : [result.status], targets: mapTargets(result.targets),
      ...(candidateIds.length ? { candidateIds } : {}) };
  } catch (error) {
    return { ...base, outcome: 'failed', reasons: [(error as Error).name === 'AbortError' ? 'cancelled' : 'evolution_failed'], targets: [] };
  }
}

/** The scan owns ontology adjustments and existing-skill patches once it has
 * succeeded. Only new-skill creation and malformed/empty cards still need the
 * legacy nightly auto-evaluation. */
async function legacyEvolutionCardRequired(userId: string, requirementId: string): Promise<boolean> {
  const card = await readEvolutionCard(userId, evolutionCardId(requirementId)).catch(() => null);
  if (!card || !card.evidence.episodeIds.length) return true;
  let sawReview = false;
  for (const episodeId of card.evidence.episodeIds) {
    const review = await readKstarReview(userId, episodeId).catch(() => null);
    if (!review) continue;
    sawReview = true;
    if (reviewEvolutionTarget(review) === 'skill' && review.skillTarget?.mode === 'new') return true;
  }
  return !sawReview;
}

async function finalizeNightlyRun(
  userId: string,
  context: ActiveRun,
  record: NightlyRunRecord,
  options: { aborted?: boolean; interrupted?: boolean; pendingRemaining?: number; maintenance?: { closed: number; failed: number } },
): Promise<NightlyRunSummary> {
  const finishedAt = new Date().toISOString();
  const items = Array.isArray(record.items) ? record.items : [];
  const counts = deriveCounts(items, record.sweep);
  const heldItem = items.find(item => ['blocked', 'deferred'].includes(item.outcome)
    || item.outcome === 'skipped' && item.reasons.some(reason => ['no_review', 'no_episode', 'review_confirmation_pending'].includes(reason)));
  const reason = record.reason || heldItem?.reasons[0];
  // Remaining work or the per-run apply cap is normal pacing, not a fee/model hold.
  const deferredReasons = new Set(['backlog_remaining', 'auto_apply_cap']);
  const blockingReason = reason && !deferredReasons.has(reason)
    ? reason
    : heldItem?.reasons.find(r => !deferredReasons.has(r));
  const status = options.aborted || context.controller.signal.aborted ? 'cancelled' : options.interrupted || counts.failed ? 'failed' : blockingReason ? 'held' : 'completed';
  // Remaining backlog or the apply cap keeps the window open for another pass,
  // while the run itself still reads as completed rather than "held".
  const deferredRemaining = reason === 'backlog_remaining' || reason === 'auto_apply_cap';
  const completeWindow = status === 'completed' && context.fullWindow && context.trigger !== 'manual' && !deferredRemaining;
  const attemptWindow = context.trigger !== 'manual' && context.fullWindow && !options.interrupted;
  const finalRecord: NightlyRunRecord = {
    ...record, status, processed: context.processed,
    ...(reason ? { reason } : {}),
    windowKey: completeWindow ? context.windowKey : undefined,
    ...(completeWindow ? { lastRunAt: finishedAt } : {}),
    items,
    finishedAt,
    counts,
    ...(status === 'cancelled' ? { aborted: true } : {}),
    ...(options.interrupted ? { interrupted: true } : {}),
    ...(options.maintenance ? { maintenance: options.maintenance } : {}),
  };
  await replaceKstarJsonRecord(userId, COLLECTION, finalRecord);
  await writeRuntime(userId, runtimeRecord(userId, context, {
    running: false,
    total: context.total,
    done: items.length,
    finishedAt,
    stopRequested: false,
  }));
  const previous = await readLastRun(userId).catch(() => null);
  const summary = summaryOf(finalRecord);
  const recent = [summary, ...(previous?.recent || []).filter((row) => row.runId !== summary.runId)].slice(0, RECENT_LIMIT);
  const lastRun: NightlyLastRunRecord = {
    schemaVersion: 1,
    ownerId: userId,
    id: LAST_RUN_ID,
    ...(completeWindow ? { lastRunAt: finishedAt, windowKey: context.windowKey } : {}),
    ...(attemptWindow ? { attemptedWindowKey: context.windowKey } : {}),
    ...(options.pendingRemaining ? { pendingRemaining: options.pendingRemaining } : {}),
    status, processed: context.processed, ...(reason ? { reason } : {}),
    trigger: context.trigger,
    scanned: counts.scanned,
    evaluated: counts.evaluated,
    ...(counts.awaiting ? { awaiting: counts.awaiting } : {}),
    skipped: legacySkippedCount(items, counts),
    failed: counts.failed,
    blocked: counts.blocked,
    declined: counts.declined,
    runId: context.runId,
    startedAt: context.startedAt,
    finishedAt,
    ...(counts.conversations ? { conversations: counts.conversations } : {}),
    ...(counts.candidates ? { candidates: counts.candidates } : {}),
    ...(counts.inspected ? { inspected: counts.inspected } : {}),
    ...(counts.findings ? { findings: counts.findings } : {}),
    ...(counts.pending ? { pending: counts.pending } : {}),
    ...(counts.pendingBefore ? { pendingBefore: counts.pendingBefore } : {}),
    ...(counts.superseded ? { superseded: counts.superseded } : {}),
    ...(finalRecord.aborted ? { aborted: true } : {}),
    ...(finalRecord.interrupted ? { interrupted: true } : {}),
    recent,
  };
  if (attemptWindow && context.trigger !== 'manual') {
    const windowAttempt: NightlyWindowAttemptRecord = {
      ...lastRun,
      id: LAST_WINDOW_ATTEMPT_ID,
      trigger: context.trigger,
      attemptedWindowKey: context.windowKey,
      completeWindow,
      pendingRemaining: options.pendingRemaining ?? 0,
    };
    await replaceKstarJsonRecord(userId, COLLECTION, windowAttempt);
  }
  await replaceKstarJsonRecord(userId, COLLECTION, lastRun);
  notifyNightly(userId, context.runId);
  log.info('kstar nightly evolution completed', {
    userId, runId: context.runId, trigger: context.trigger, ...counts,
    ...(finalRecord.aborted ? { aborted: true } : {}),
    ...(finalRecord.interrupted ? { interrupted: true } : {}),
  });
  return summary;
}

function extractionItemToRunItem(item: NightlyExtractionItem): NightlyRunItem {
  return {
    stage: item.stage,
    ...(item.conversationId ? { conversationId: item.conversationId } : {}),
    ...(item.captureId ? { captureId: item.captureId } : {}),
    ...(item.candidateIds?.length ? { candidateIds: [...item.candidateIds] } : {}),
    ...(item.findingKey ? { findingKey: item.findingKey } : {}),
    ...(item.findingCategory ? { findingCategory: item.findingCategory } : {}),
    ...(item.assetIds?.length ? { assetIds: [...item.assetIds] } : {}),
    title: boundedTitle(item.title) || (item.stage === 'conversation' ? '未命名会话' : '已有内容'),
    outcome: item.outcome,
    reasons: [...item.reasons],
    targets: [],
    at: item.at,
  };
}

function sweepSummaryOf(extraction: NightlyExtractionResult | null, error?: string): NightlySweepSummary {
  if (!extraction) return { ran: false, ...(error ? { reason: error } : {}) };
  return {
    ran: extraction.ran,
    ...(extraction.reason ? { reason: extraction.reason } : {}),
    ...(extraction.reviewDay ? { reviewDay: extraction.reviewDay } : {}),
    ...(extraction.counts.conversations ? { conversations: extraction.counts.conversations } : {}),
    ...(extraction.counts.candidates ? { candidates: extraction.counts.candidates } : {}),
    ...(extraction.counts.inspected ? { inspected: extraction.counts.inspected } : {}),
    ...(extraction.counts.findings ? { findings: extraction.counts.findings } : {}),
    ...(extraction.counts.pendingBefore ? { pendingBefore: extraction.counts.pendingBefore } : {}),
    ...(extraction.counts.superseded ? { superseded: extraction.counts.superseded } : {}),
  };
}

async function runNightlyEvolutionPass(
  userId: string,
  context: ActiveRun,
  initialRecord: NightlyRunRecord,
  options: NightlyEvolutionOptions = {},
): Promise<NightlyRunSummary> {
  let record = initialRecord;
  const maintenance = { closed: 0, failed: 0 };
  let pendingRemaining = 0;
  let aborted = false;
  let lastNotifyAt = 0;
  let lastPartialWriteAt = 0;
  let extraction: NightlyExtractionResult | null = null;
  let writeChain: Promise<void> = Promise.resolve();
  const persistRecord = () => {
    record = { ...record, counts: deriveCounts(record.items, record.sweep) };
    const snapshot = record;
    // Serialize writes so a late progress snapshot can never overwrite the
    // final receipt or a newer progress snapshot.
    writeChain = writeChain.then(async () => {
      try {
        await replaceKstarJsonRecord(userId, COLLECTION, snapshot);
      } catch (error) {
        log.warn('kstar nightly receipt write failed', { userId, runId: context.runId, error: (error as Error).message });
      }
    });
    return writeChain;
  };
  try {
    const now = new Date();
    const cutoff = now.getTime() - DAY_MS;
    const settings = await readRecallCaptureSettings(userId);
    const modelCandidates = settings.modelCandidates.length
      ? await resolveRecallCaptureModelCandidates(userId, settings.modelCandidates)
      : undefined;
    if (!settings.enabled || context.trigger === 'catchup' && !settings.catchUpMissed) {
      record.reason = !settings.enabled ? 'background_learning_disabled' : 'catchup_disabled';
      return await finalizeNightlyRun(userId, context, record, { maintenance, pendingRemaining });
    }
    const { expireStaleReviewConfirmations } = await import('./review-service');
    const expiredReviews = await expireStaleReviewConfirmations(userId, new Date(cutoff).toISOString(), 100);
    if (expiredReviews) log.info('kstar stale review confirmations expired', { userId, count: expiredReviews });
    try {
      const { sweepOntologyObservations } = await import('./evolution-ontology-observation');
      await sweepOntologyObservations(userId, now.getTime());
    } catch (error) {
      log.warn('kstar ontology observation sweep degraded', { userId, error: (error as Error).message });
    }
    try {
      const { sweepSkillObservations } = await import('./evolution-skill-observation');
      await sweepSkillObservations(userId, now.getTime());
    } catch (error) {
      log.warn('kstar skill observation sweep degraded', { userId, error: (error as Error).message });
    }
    // The one cognition scan runs inside this same nightly/manual pass. It is a
    // separate stage, not a second nightly job; the legacy KSTAR stages below
    // remain until their replacement is verified.
    let cognitionScanOk = false;
    if (options.runCognitionScan && !context.abortRequested) {
      // The scan stage can run for minutes; without its own runtime phase the
      // console keeps showing the previous run's stale phase ("finalizing").
      await writeRuntime(userId, runtimeRecord(userId, context, {
        running: true, total: 0, done: 0, phase: 'scan', currentTitle: '正在扫描认知资产',
      })).catch((error) => log.warn('kstar nightly runtime update failed', { userId, error: (error as Error).message }));
      try {
        const result = await options.runCognitionScan({ trigger: context.trigger, signal: context.controller.signal });
        cognitionScanOk = Boolean(result && (result as { ok?: boolean }).ok === true);
      } catch (error) {
        log.warn('cognition scan stage failed', {
          userId, runId: context.runId, error: (error as Error).message,
        });
      }
    }
    const requirements = (await listKstarRequirements(userId)).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const pending: Array<{ requirement: KstarRequirementRecord; attempts: number }> = [];
    for (let requirement of requirements) {
      if (context.controller.signal.aborted) break;
      if (!safeId(requirement.id)) continue;
      if (requirement.status === 'waiting_review' && Date.parse(requirement.updatedAt) < cutoff) {
        try { requirement = await closeKstarRequirement(userId, { requirementId: requirement.id }); maintenance.closed++; }
        catch { maintenance.failed++; continue; }
      }
      if (!['closed', 'abandoned'].includes(requirement.status)) continue;
      let card = await notifyRequirementSettled(userId, requirement.id, 'nightly_catchup');
      if (!card) continue;
      card = await reconcileEvolutionReceipts(userId, card, { signal: context.controller.signal });
      if (card && await isEvolutionAwaitingReviewConfirmation(userId, card)) {
        record.items.push({ stage: 'evolution', requirementId: requirement.id, conversationId: requirement.conversationId,
          title: boundedTitle(requirement.title || requirement.goalText), cardId: card.id,
          outcome: 'skipped', reasons: ['review_not_draftable'],
          targets: mapTargets(card.targets), at: new Date().toISOString() });
        continue;
      }
      if (card && !isEvolutionPending(card)) {
        const exhausted = card.evaluatedFingerprint !== card.fingerprint;
        const reasons = exhausted ? ['retry_exhausted', ...lastReasons(card)] : ['already_evaluated'];
        if (exhausted) record.reason ||= lastReasons(card)[0] || 'retry_exhausted';
        record.items.push({ stage: 'evolution', requirementId: requirement.id, conversationId: requirement.conversationId,
          title: boundedTitle(requirement.title || requirement.goalText), cardId: card.id,
          outcome: exhausted ? 'blocked' : 'skipped', reasons, targets: mapTargets(card.targets), at: new Date().toISOString() });
        continue;
      }
      pending.push({ requirement, attempts: card?.attempts.filter(attempt => attempt.fingerprint === card.fingerprint).length || 0 });
    }
    pending.sort((a, b) => a.attempts - b.attempts);
    const limit = Number.isSafeInteger(options.limit) && options.limit! > 0 ? options.limit! : 20;
    const candidates = pending.slice(0, limit).map(item => item.requirement);
    pendingRemaining = pending.length - candidates.length;
    if (pending.length > candidates.length) record.reason ||= 'backlog_remaining';

    // Stage 1: conversations + existing ontology/skill inspection.
    const extractionHeld = await backgroundModelHeldReason(userId, options.runExtraction);
    if (extractionHeld) { record.reason ||= extractionHeld; record.sweep = sweepSummaryOf(null, extractionHeld); }
    if (!context.abortRequested && !extractionHeld && options.runExtraction) {
      await writeRuntime(userId, runtimeRecord(userId, context, {
        running: true, total: 0, done: 0, phase: 'conversations', currentTitle: '正在查看会话',
      })).catch((error) => log.warn('kstar nightly runtime update failed', { userId, error: (error as Error).message }));
      try {
        extraction = await options.runExtraction(userId, {
          trigger: context.trigger,
          signal: context.controller.signal,
          skipInspection: cognitionScanOk,
          onProgress: (progress) => {
            if (context.controller.signal.aborted) return;
            const inspection = progress.inspection;
            const discovery = progress.discovery;
            let total = 0;
            let done = 0;
            let phase: NightlyRuntimeRecord['phase'] = 'conversations';
            let currentTitle = progress.phase === 'inventory' ? '正在清点会话' : '正在查看会话';
            if (inspection?.coverage) {
              total = inspection.coverage.total;
              done = inspection.coverage.evaluated;
              phase = 'inspection';
              currentTitle = '正在巡检已有内容';
            } else if (discovery?.ranges) {
              total = discovery.ranges;
              done = Math.min(total, (Number(discovery.queued) || 0) + (Number(discovery.skipped) || 0)
                + (Number(discovery.deferred) || 0) + (Number(discovery.failed) || 0));
            } else if (progress.phase === 'reconcile') {
              phase = 'inspection';
              currentTitle = '正在对账已有待审批';
            }
            void writeRuntime(userId, runtimeRecord(userId, context, {
              running: true, total, done, phase, currentTitle,
            })).catch(() => undefined);
            // Publish finished conversations before the whole extraction stage
            // settles, so the console never shows a long-running job with an
            // empty result list.
            const at = new Date().toISOString();
            const liveItems = (progress.receipt?.items || [])
              .filter(item => item.conversationId || item.captureId)
              .map(item => extractionItemToRunItem(conversationItem(item, at)));
            const preserved = record.items.filter(item => stageOf(item) === 'evolution');
            record = {
              ...record,
              items: [...preserved, ...liveItems],
              sweep: {
                ran: true,
                ...(liveItems.some(item => stageOf(item) === 'conversation')
                  ? { conversations: new Set(liveItems.flatMap(item => stageOf(item) === 'conversation' && item.conversationId
                    ? [item.conversationId] : [])).size } : {}),
                ...(progress.receipt?.candidateIds?.length ? { candidates: progress.receipt.candidateIds.length } : {}),
                ...(progress.inspection?.scanned ? { inspected: progress.inspection.scanned } : {}),
                ...(progress.receipt?.findingKeys?.length ? { findings: progress.receipt.findingKeys.length } : {}),
                ...(progress.pendingBefore ? { pendingBefore: progress.pendingBefore } : {}),
                ...(progress.reconcile?.superseded ? { superseded: progress.reconcile.superseded } : {}),
              },
            };
            const nowMs = Date.now();
            if (nowMs - lastPartialWriteAt >= 1_000) {
              lastPartialWriteAt = nowMs;
              void persistRecord();
            }
            if (nowMs - lastNotifyAt >= NOTIFY_THROTTLE_MS) {
              lastNotifyAt = nowMs;
              notifyNightly(userId, context.runId);
            }
          },
        });
        if (!extraction.ran) record.reason ||= extraction.reason || 'extraction_not_run';
        const extractionItems = extraction.items.map(extractionItemToRunItem);
        const preserved = record.items.filter(item => stageOf(item) === 'evolution');
        record = { ...record, items: [...preserved, ...extractionItems], sweep: sweepSummaryOf(extraction) };
        await persistRecord();
        notifyNightly(userId, context.runId);
      } catch (error) {
        log.warn('kstar nightly extraction stage failed', {
          userId, runId: context.runId, error: (error as Error).message,
        });
        const reason = context.controller.signal.aborted ? 'cancelled' : 'extraction_failed';
        record.reason ||= reason;
        record.sweep = { ...record.sweep, ran: false, reason };
        extraction = null;
      }
    }
    if (context.abortRequested) aborted = true;

    // Stage 2: evolution cards for recently settled requirements.
    const evolutionBase = record.items.length;
    context.total = evolutionBase + candidates.length;
    await writeRuntime(userId, runtimeRecord(userId, context, {
      running: true, total: context.total, done: evolutionBase, phase: 'evolution', currentTitle: '正在补跑演进卡',
    })).catch((error) => log.warn('kstar nightly runtime update failed', { userId, error: (error as Error).message }));
    let done = evolutionBase;
    const draftAllowance = { remaining: 5 };
    let appliedBudget = 5;
    if (!context.abortRequested) {
      for (const requirement of candidates) {
        if (context.abortRequested) {
          aborted = true;
          break;
        }
        if (await isCaptureModelFailureHeld(userId)) {
          record.reason ||= 'capture_model_failure_hold';
          break;
        }
        await writeRuntime(userId, runtimeRecord(userId, context, {
          running: true,
          total: context.total,
          done,
          phase: 'evolution',
          currentRequirementId: requirement.id,
          currentTitle: boundedTitle(requirement.title || requirement.goalText),
        })).catch((error) => log.warn('kstar nightly runtime update failed', { userId, error: (error as Error).message }));
        if (cognitionScanOk && !(await legacyEvolutionCardRequired(userId, requirement.id))) {
          record = { ...record, items: [...record.items, {
            stage: 'evolution', requirementId: requirement.id, conversationId: requirement.conversationId,
            title: boundedTitle(requirement.title || requirement.goalText), cardId: evolutionCardId(requirement.id),
            outcome: 'no_change', reasons: ['cognition_scan_owns_adjustment'], targets: [], at: new Date().toISOString(),
          }] };
          context.processed++;
          done += 1;
          await persistRecord();
          await writeRuntime(userId, runtimeRecord(userId, context, { running: true, total: context.total, done, phase: 'evolution' }))
            .catch((error) => log.warn('kstar nightly runtime update failed', { userId, error: (error as Error).message }));
          continue;
        }
        const item: NightlyRunItem = {
          ...(await evaluateNightlyRequirement(userId, requirement, { ...options, signal: context.controller.signal,
            draftAllowance,
            ...(modelCandidates?.length ? { modelCandidates } : {}) })),
          stage: 'evolution',
        };
        context.processed++;
        record = { ...record, items: [...record.items, item] };
        await persistRecord();
        appliedBudget -= item.targets.filter((target) => target.status === 'applied').length;
        if (appliedBudget <= 0) {
          record.reason ||= 'auto_apply_cap';
          break;
        }
        done += 1;
        await writeRuntime(userId, runtimeRecord(userId, context, { running: true, total: context.total, done, phase: 'evolution' }))
          .catch((error) => log.warn('kstar nightly runtime update failed', { userId, error: (error as Error).message }));
        const nowMs = Date.now();
        if (nowMs - lastNotifyAt >= NOTIFY_THROTTLE_MS) {
          lastNotifyAt = nowMs;
          notifyNightly(userId, context.runId);
        }
      }
    }
    if (context.abortRequested) aborted = true;
  } catch (error) {
    record.reason ||= 'nightly_pass_failed';
    log.warn('kstar nightly evolution pass failed', { userId, runId: context.runId, error: (error as Error).message });
  }
  await writeChain;
  if (extraction) record = { ...record, sweep: record.sweep || sweepSummaryOf(extraction) };
  try {
    return await finalizeNightlyRun(userId, context, record, { aborted, maintenance, pendingRemaining });
  } catch (error) {
    log.error('kstar nightly finalize failed', { userId, runId: context.runId, error: (error as Error).message });
    await writeRuntime(userId, runtimeRecord(userId, context, {
      running: false, total: context.total, done: record.items.length, finishedAt: new Date().toISOString(), stopRequested: false,
    })).catch(() => undefined);
    return summaryOf(record);
  }
}

interface Execution {
  startedAt?: string;
  context: ActiveRun;
  scheduled: ScheduledBootBackgroundTask;
  done: Promise<void>; started: boolean;
  card?: KstarEvolutionCardRecord | null; record?: NightlyRunSummary; error?: unknown;
  finish(): void;
}
const executions = new Map<string, Map<string, Execution>>();

async function enqueue(userId: string, key: string, context: ActiveRun, work: (signal: AbortSignal, e: Execution) => Promise<void>): Promise<Execution> {
  if (!safeId(userId)) throw new Error('invalid kstar evolution user');
  let entries = executions.get(userId);
  if (!entries) { entries = new Map(); executions.set(userId, entries); }
  const prior = entries.get(key);
  if (prior) { await prior.done; return prior; }
  let finish!: () => void;
  const done = new Promise<void>(r => finish = r);
  const e = { done, finish, started: false, context } as Execution;
  entries.set(key, e);
  e.scheduled = scheduleBootBackground('kstar:evolution-executor', async signal => {
    e.started = true; e.startedAt = new Date().toISOString();
    const abort = () => { context.abortRequested = true; context.controller.abort(); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    try { await work(context.controller.signal, e); } catch (error) { e.error = error; }
    finally { signal?.removeEventListener('abort', abort); entries!.delete(key); if (!entries!.size) executions.delete(userId); finish(); }
  }, 0, { resourceClass: 'model', preferIdle: true, recentActivityMs: 0 });
  await done;
  if (!e.started) { entries.delete(key); if (!entries.size) executions.delete(userId); }
  if (e.error) throw e.error;
  return e;
}
async function createContext(userId: string, trigger: NightlyTrigger, fullWindow: boolean): Promise<ActiveRun> {
  const settings = await readRecallCaptureSettings(userId);
  return { userId, runId: makeRunId(), trigger, startedAt: new Date().toISOString(),
    windowKey: windowKeyOf(new Date(), settings), abortRequested: false, total: 0, processed: 0,
    fullWindow, controller: new AbortController() };
}
function initialRun(userId: string, context: ActiveRun): NightlyRunRecord {
  return { schemaVersion: 1, ownerId: userId, id: context.runId, runId: context.runId,
    trigger: context.trigger, startedAt: context.startedAt, items: [], counts: emptyCounts(), status: 'queued', processed: 0 };
}
export async function enqueueKstarRequirement(userId: string, requirementId: string, options: RunKstarEvolutionOptions = {}) {
  const context = await createContext(userId, 'manual', false);
  const e = await enqueue(userId, requirementId, context, async (signal, execution) => {
    const record = initialRun(userId, context); record.status = 'running';
    await replaceKstarJsonRecord(userId, COLLECTION, record);
    await writeRuntime(userId, runtimeRecord(userId, context, { running: true, total: 1, done: 0, phase: 'evolution', currentRequirementId: requirementId }));
    try {
      execution.card = await evaluateKstarEvolution(userId, requirementId, { ...options,
        signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal });
      context.processed = 1;
      const card = execution.card;
      const reasons = card ? lastReasons(card) : ['no_episode'];
      const feeHeld = reasons.includes('background_model_allowance_missing')
        && reasons.every(reason => ['background_model_allowance_missing', 'explicit_user_confirmation_required'].includes(reason));
      if (feeHeld) record.reason = 'background_model_allowance_missing';
      record.items.push({ stage: 'evolution', requirementId, title: requirementId,
        ...(card ? { cardId: card.id } : {}), outcome: feeHeld ? 'blocked' : card ? outcomeForCardStatus(card.status) : 'skipped',
        reasons, targets: card ? mapTargets(card.targets) : [], at: new Date().toISOString() });
    } catch (error) { record.reason = 'evolution_failed'; throw error; }
    finally { await finalizeNightlyRun(userId, context, record, { aborted: signal.aborted || options.signal?.aborted }); }
  });
  return e.card ?? readEvolutionCard(userId, evolutionCardId(requirementId));
}
export async function readKstarEvolutionRun(userId: string): Promise<NightlyLastRunRecord | null> { return readLastRun(userId); }
export function readKstarEvolutionRuntime(userId: string) {
  const entries = [...(executions.get(userId)?.values() || [])];
  return { running: entries.some(e => e.started), startedAt: entries.find(e => e.started)?.startedAt,
    queued: entries.filter(e => !e.started).length, mode: 'kstar-evolution' };
}
export async function readKstarEvolutionStatus(userId: string) {
  const status = await readNightlyStatus(userId);
  const record = await readLastRun(userId);
  const phase = record?.status === 'cancelled' ? 'stopped' : record?.status === 'held' ? 'budget_held' : record?.status;
  const state = status.runtime.running ? 'running' : !status.settings.enabled || phase === 'stopped' ? 'stopped'
    : phase === 'budget_held' ? 'failure_held' : phase === 'failed' ? 'error' : phase === 'completed' ? 'completed' : 'scheduled';
  return { runtime: { ...status.runtime, ...readKstarEvolutionRuntime(userId) },
    sweep: record ? { ...record, phase, lastResult: { scanned: record.scanned, failed: record.failed,
      deferred: record.skipped, evaluated: record.evaluated, processed: record.processed || 0 } } : null,
    window: { ...status.window, state, start: status.settings.nightlyStart, end: status.settings.nightlyEnd,
      reason: record?.reason, mode: 'kstar-evolution' } };
}
export async function stopKstarEvolution(userId: string) {
  const active = [...(executions.get(userId)?.values() || [])];
  const pass = activeNightlyRun?.userId === userId ? activeNightlyRun.pass : undefined;
  const stopped = stopKstarNightlyEvolution(userId);
  await Promise.all(active.map(execution => execution.done));
  await pass?.catch(() => undefined);
  const previous = await readLastRun(userId);
  if (previous) await replaceKstarJsonRecord(userId, COLLECTION, { ...previous, status: 'cancelled', reason: 'cancelled' });
  return { stopped, ...readKstarEvolutionRuntime(userId) };
}

/** Queue one run and immediately return its durable identity. */
export async function startNightlyEvolution(userId: string, trigger: NightlyTrigger = 'nightly',
  options: NightlyEvolutionOptions = {}): Promise<StartNightlyEvolutionResult> {
  if (!safeId(userId)) throw new Error('invalid kstar nightly user');
  if (activeNightlyRun) return { accepted: false, runId: activeNightlyRun.userId === userId ? activeNightlyRun.runId : undefined, reason: 'already_running' };
  const context = await createContext(userId, trigger, true);
  // Recheck after the async settings read; simultaneous starts share this owner.
  if (activeNightlyRun) return { accepted: false, runId: activeNightlyRun.userId === userId ? activeNightlyRun.runId : undefined, reason: 'already_running' };
  activeNightlyRun = context;
  const record = initialRun(userId, context);
  try { await replaceKstarJsonRecord(userId, COLLECTION, record); }
  catch (error) { activeNightlyRun = null; throw error; }
  const pass = enqueue(userId, '*', context, async (signal, execution) => {
    if (options.signal?.aborted) { context.abortRequested = true; context.controller.abort(); }
    const abort = () => { context.abortRequested = true; context.controller.abort(); };
    options.signal?.addEventListener('abort', abort, { once: true });
    try { execution.record = await runNightlyEvolutionPass(userId, context, { ...record, status: 'running' }, options); }
    finally { options.signal?.removeEventListener('abort', abort); }
  }).then(async execution => execution.record || await finalizeNightlyRun(userId, context, record, { aborted: true }))
    .finally(() => { if (activeNightlyRun === context) activeNightlyRun = null; });
  context.pass = pass;
  void pass.catch(() => log.error('kstar nightly evolution pass failed', { userId, runId: context.runId }));
  notifyNightly(userId, context.runId);
  return { accepted: true, runId: context.runId, pass };
}

/** Internal synchronous adapter; all public controls start this same queued run. */
export async function runNightlyEvolution(userId: string, trigger: NightlyTrigger = 'nightly',
  options: NightlyEvolutionOptions = {}): Promise<NightlyRunSummary> {
  const started = await startNightlyEvolution(userId, trigger, options);
  if (started.pass) return started.pass;
  const existing = started.runId ? await readNightlyRun(userId, started.runId) : null;
  return existing ? summaryOf(existing) : { runId: started.runId || '', trigger, startedAt: new Date().toISOString(),
    counts: emptyCounts(), scanned: 0, evaluated: 0, skipped: 0, failed: 0, processed: 0, status: 'held', reason: 'already_running' };
}

/** 进程重启后把残留的 running 运行态收尾为 interrupted，避免页面永远显示“运行中”。 */
export async function recoverInterruptedNightlyRun(userId: string): Promise<boolean> {
  if (!safeId(userId) || activeNightlyRun || executions.get(userId)?.size) return false;
  const runtime = await readRuntime(userId);
  if (!runtime?.running) return false;
  const runId = typeof runtime.runId === 'string' ? runtime.runId : '';
  const record = runId ? await readNightlyRun(userId, runId).catch(() => null) : null;
  const context: ActiveRun = {
    userId, processed: record?.processed || 0, fullWindow: false,
    runId: runId || `${RUN_PREFIX}interrupted-${Date.now()}`,
    trigger: runtime.trigger || 'nightly',
    startedAt: runtime.startedAt || runtime.updatedAt,
    windowKey: runtime.windowKey || windowKeyOf(new Date(), await readRecallCaptureSettings(userId)),
    abortRequested: false,
    total: Number(runtime.total) || 0,
    controller: new AbortController(),
  };
  if (record) {
    await finalizeNightlyRun(userId, context, record, { interrupted: true });
  } else {
    await writeRuntime(userId, runtimeRecord(userId, context, {
      running: false, total: context.total, done: Number(runtime.done) || 0, finishedAt: new Date().toISOString(), stopRequested: false,
    }));
  }
  log.warn('recovered interrupted kstar nightly run', { userId, runId: context.runId });
  return true;
}

export function nightlyWindowStatus(
  settings: RecallCaptureSettingsRecord,
  lastRun: NightlyLastRunRecord | null,
  runtime: NightlyRuntimeRecord,
  now: Date,
): NightlyWindowStatus {
  const withinWindow = isWithinNightlyWindow(now, settings.nightlyStart, settings.nightlyEnd);
  const nextRunAt = nextNightlyRunAt(now, settings.nightlyStart, settings.nightlyEnd).toISOString();
  const lastRunAt = typeof lastRun?.lastRunAt === 'string' ? lastRun.lastRunAt : undefined;
  const stale = lastRunAt ? Date.now() - Date.parse(lastRunAt) >= DAY_MS : false;
  const state: NightlyWindowState = runtime.running ? 'running'
    : lastRun?.interrupted ? 'interrupted'
      : lastRun?.aborted ? 'aborted'
        : !settings.enabled || lastRun?.status === 'held' ? 'paused'
        : stale && settings.enabled ? 'missed'
          : lastRun ? (Number(lastRun.failed) > 0
            ? (Number(lastRun.evaluated) > 0 || Number(lastRun.candidates) > 0 || Number(lastRun.findings) > 0
              || Number(lastRun.conversations) > Number(lastRun.failed) ? 'partial' : 'failed')
            : 'completed')
            : !settings.enabled ? 'paused'
              : 'scheduled';
  return { state, withinWindow, nextRunAt, ...(lastRunAt ? { lastRunAt } : {}) };
}

async function buildLastRunView(userId: string, record: NightlyLastRunRecord): Promise<NightlyLastRunView> {
  const run = typeof record.runId === 'string' ? await readNightlyRun(userId, record.runId).catch(() => null) : null;
  const rawItems = Array.isArray(run?.items) ? run.items : [];
  // Pending suggestions may have been ignored or replaced since. Only
  // currently pending candidates belong to this run's review filter and
  // suggestion count.
  const pendingIds = new Set((await listRecallCandidates(userId).catch(() => []))
    .filter(candidate => ['pending_review', 'deferred'].includes(candidate.status))
    .map(candidate => candidate.id));
  const items = rawItems.map(item => {
    if (!Array.isArray(item.candidateIds) || !item.candidateIds.length) return item;
    const candidateIds = [...new Set(item.candidateIds.map(String).filter(id => pendingIds.has(id)))];
    if (candidateIds.length === item.candidateIds.length) return item;
    return { ...item, candidateIds };
  });
  const counts: NightlyCounts = run?.counts ? { ...run.counts } : countsFromLastRun(record);
  if (items.length) {
    // Records written before the staged counts existed still carry the raw
    // discovery-range number; the item list is the authoritative count.
    const conversations = items.filter(item => stageOf(item) === 'conversation');
    counts.conversations = new Set(conversations.flatMap(item => item.conversationId ? [item.conversationId] : [])).size
      || conversations.length;
    counts.candidates = new Set(items.flatMap(item => item.candidateIds || [])).size;
    counts.findings = Math.max(Number(counts.findings) || 0,
      items.filter(item => stageOf(item) === 'inspection' && item.findingKey).length);
    counts.pending = (Number(counts.candidates) || 0) + (Number(counts.findings) || 0)
      + items.filter(item => stageOf(item) === 'evolution' && item.outcome === 'awaiting_confirmation').length;
  }
  return {
    runId: typeof record.runId === 'string' ? record.runId : '',
    trigger: record.trigger || 'nightly',
    startedAt: record.startedAt || record.lastRunAt || '',
    ...(record.finishedAt ? { finishedAt: record.finishedAt } : {}),
    ...(record.aborted ? { aborted: true } : {}),
    ...(record.interrupted ? { interrupted: true } : {}),
    counts,
    ...(record.lastRunAt ? { lastRunAt: record.lastRunAt } : {}),
    scanned: counts.scanned, evaluated: counts.evaluated, skipped: counts.skipped, failed: counts.failed,
    status: record.status, processed: record.processed || 0,
    ...(record.reason ? { reason: record.reason } : {}),
    items,
  };
}

/** 控制台唯一读入口：设置、窗口、运行态、上一轮逐条结果与最近轮索引。 */
export async function readNightlyStatus(userId: string): Promise<NightlyStatus> {
  if (!safeId(userId)) throw new Error('invalid kstar nightly user');
  const [settings, runtimeRecord, lastRunRecord] = await Promise.all([
    readRecallCaptureSettings(userId),
    readRuntime(userId),
    readLastRun(userId),
  ]);
  const runtime = normalizeRuntime(runtimeRecord);
  const live = [...(executions.get(userId)?.values() || [])].find(execution => execution.started);
  if (live) {
    runtime.running = true; runtime.runId = live.context.runId; runtime.stopRequested = live.context.abortRequested;
  }
  const lastRun = lastRunRecord ? await buildLastRunView(userId, lastRunRecord) : null;
  const recentRuns = Array.isArray(lastRunRecord?.recent) && lastRunRecord.recent.length
    ? lastRunRecord.recent
    : lastRun ? [summaryOfView(lastRun)] : [];
  return {
    settings,
    window: nightlyWindowStatus(settings, lastRunRecord, runtime, new Date()),
    runtime,
    lastRun,
    recentRuns,
  };
}

export function startKstarNightlyEvolutionLoop(
  userId: string,
  optionsProvider?: () => Promise<NightlyEvolutionOptions>,
): KstarNightlyEvolutionHandle {
  if (!safeId(userId)) throw new Error('invalid kstar nightly user');
  let scheduled: ScheduledBootBackgroundTask | null = null;
  let stopped = false;
  const recovered = recoverInterruptedNightlyRun(userId).catch((error) => {
    log.warn('kstar nightly recovery failed', { userId, error: (error as Error).message });
    return false;
  });

  const scheduleNext = (delayMs: number): void => {
    scheduled = scheduleBootBackground('kstar:nightly-evolution-tick', async () => {
      if (stopped) return;
      await recovered;
      try {
        const settings = await readRecallCaptureSettings(userId), record = await readLastWindowAttempt(userId), now = new Date();
        if (!settings.enabled) return;
        const inWindow = isWithinNightlyWindow(now, settings.nightlyStart, settings.nightlyEnd);
        const windowKey = windowKeyOf(now, settings);
        // One automatic attempt per window. Only normal completed batching may
        // continue; backlog never turns a held/failed/cancelled pass into a retry.
        const due = inWindow ? record?.windowKey !== windowKey
          && (record?.attemptedWindowKey !== windowKey
            || record?.status === 'completed' && Number(record.pendingRemaining) > 0)
          : settings.catchUpMissed && (!record?.lastRunAt || now.getTime() - Date.parse(record.lastRunAt) >= 86_400_000);
        // Queue work after this read-only tick releases its existing admission slot.
        if (due) {
          const options = optionsProvider ? await optionsProvider().catch(() => ({})) : {};
          void runNightlyEvolution(userId, inWindow ? 'nightly' : 'catchup', options)
            .catch(() => log.warn('kstar nightly queue failed', { userId }));
        }
      } catch { log.warn('kstar nightly tick failed', { userId }); }
    }, delayMs, { resourceClass: 'disk', preferIdle: true });
    void scheduled.promise.finally(() => { scheduled = null; if (!stopped) scheduleNext(TICK_MS); });
  };
  scheduleNext(0);
  return { stop() { stopped = true; scheduled?.cancel(); scheduled = null; void stopKstarEvolution(userId); } };
}
