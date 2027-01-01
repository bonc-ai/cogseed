/**
 * KSTAR 夜间单轨总链：
 *   1. P3 回归观察巡检（`sweepOntologyObservations` + `sweepSkillObservations`）
 *   2. 统一认知扫描（`runCognitionScan`，覆盖会话提取 + 本体/技能提案生成）
 *   3. BOT 任务信封复盘补跑（`runBotEnvelopeReview`）
 *
 * 运行态、逐条收据和摘要落在 `evolution-nightly` 集合：
 *   runtime / run-<id> / last-run / last-window-attempt
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { createLogger } from '../../logger';
import { safeId } from '../../storage';
import { scheduleBootBackground, type ScheduledBootBackgroundTask } from '../../util/boot_init';
import {
  isWithinNightlyWindow,
  nextNightlyRunAt,
  onNightlyScheduleChanged,
  readRecallCaptureSettings,
  type RecallCaptureSettingsRecord,
} from '../cognition/capture-settings';
import { isCaptureModelFailureHeld } from '../cognition/capture-model-budget';
import { resolveRecallCaptureModelCandidates } from '../cognition/capture-model-selection';
import { notifyCognitionWrite } from '../cognition/store-events';
import type { CognitionScanReceipt } from '../cognition/scan/types';
import { kstarRecordPath } from './paths';
import { readKstarJsonRecord, replaceKstarJsonRecord } from './record-store';
import type { KstarJsonRecord } from './types';

const log = createLogger('kstar.nightly-evolution');
const TICK_MS = 15 * 60_000;
const COLLECTION = 'evolution-nightly';
const LAST_RUN_ID = 'last-run';
const LAST_WINDOW_ATTEMPT_ID = 'last-window-attempt';
const RUNTIME_ID = 'runtime';
const RUN_PREFIX = 'run-';
const RECENT_LIMIT = 10;
const MAX_NIGHTLY_RUN_FILES = 30;
const STALE_TMP_AGE_MS = 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export type NightlyTrigger = 'nightly' | 'catchup' | 'manual';
export type NightlyOutcome = 'applied' | 'awaiting_confirmation' | 'no_change'
  | 'blocked' | 'failed' | 'declined' | 'skipped' | 'deferred' | 'rejected' | 'superseded';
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
  lastRunAt?: string;
}

export interface NightlyEvolutionOptions {
  limit?: number;
  signal?: AbortSignal;
  heldReason?: string;
  runModel?: (input: { systemPrompt: string; message: string; signal?: AbortSignal }) => Promise<string>;
  evalModel?: (input: { systemPrompt: string; message: string; signal?: AbortSignal }) => Promise<string>;
  modelCandidates?: Array<{ provider: string; model: string }>;
  scan?: (dir: string) => Promise<{ blocked: boolean; detail?: string }>;
  /** Legacy field retained as undefined-only optional for test compatibility. */
  runExtraction?: undefined;
  /** Production injects the one cognition-scan stage; tests that omit it stay focused. */
  runCognitionScan?: (input: { trigger: NightlyTrigger; signal?: AbortSignal }) => Promise<{ ok: boolean; receipt?: CognitionScanReceipt } | void>;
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
  attemptedWindowKey?: string;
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

function minutesOf(value: string): number {
  const [h, m] = value.split(':').map(Number);
  return h * 60 + m;
}

function windowKeyOf(now: Date, settings: RecallCaptureSettingsRecord): string {
  now = new Date(now);
  if (minutesOf(settings.nightlyStart) > minutesOf(settings.nightlyEnd) && now.getHours() * 60 + now.getMinutes() < minutesOf(settings.nightlyEnd)) {
    now.setDate(now.getDate() - 1);
  }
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

// Older BOT receipts recorded an outcome without proposal IDs. Count those once;
// newer ones are already included in the de-duplicated candidate total.
function pendingCount(items: NightlyRunItem[], candidates: number, findings = 0): number {
  const unlinked = items.filter(item => stageOf(item) === 'evolution'
    && item.outcome === 'awaiting_confirmation' && !item.candidateIds?.length).length;
  return candidates + findings + unlinked;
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
  const conversationItems = items.filter((item) => stageOf(item) === 'conversation');
  counts.conversations = Math.max(
    counts.conversations,
    new Set(conversationItems.flatMap((item) => (item.conversationId ? [item.conversationId] : []))).size,
    conversationItems.length,
  );
  counts.candidates = Math.max(counts.candidates, new Set(items.flatMap((item) => item.candidateIds || [])).size);
  counts.findings = Math.max(counts.findings, items.filter((item) => stageOf(item) === 'inspection' && item.findingKey).length);
  counts.pending = pendingCount(items, counts.candidates, counts.findings);
  return counts;
}

function legacySkippedCount(items: NightlyRunItem[], counts: NightlyCounts): number {
  const retryBlocked = items.filter((item) => item.outcome === 'blocked' && item.reasons.includes('retry_exhausted')).length;
  return counts.skipped + counts.declined + retryBlocked;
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
    scanned: counts.scanned,
    evaluated: counts.evaluated,
    skipped: counts.skipped,
    failed: counts.failed,
    status: record.status,
    processed: record.processed || 0,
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
    scanned: view.counts.scanned,
    evaluated: view.counts.evaluated,
    skipped: view.counts.skipped,
    failed: view.counts.failed,
    status: view.status,
    processed: view.processed || 0,
    ...(view.reason ? { reason: view.reason } : {}),
  };
}

function countsFromLastRun(record: NightlyLastRunRecord): NightlyCounts {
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

async function readLastWindowAttempt(userId: string): Promise<NightlyLastRunRecord | null> {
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
  return entries.find((execution) => execution.started)?.context.runId
    || (activeNightlyRun && (!userId || activeNightlyRun.userId === userId) ? activeNightlyRun.runId : null);
}

export function stopKstarNightlyEvolution(userId?: string): boolean {
  let stopped = false;
  if (activeNightlyRun && (!userId || activeNightlyRun.userId === userId)) {
    activeNightlyRun.abortRequested = true;
    activeNightlyRun.controller.abort();
    stopped = true;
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

async function finalizeNightlyRun(
  userId: string,
  context: ActiveRun,
  record: NightlyRunRecord,
  options: { aborted?: boolean; interrupted?: boolean; pendingRemaining?: number; maintenance?: { closed: number; failed: number } },
): Promise<NightlyRunSummary> {
  const finishedAt = new Date().toISOString();
  const items = Array.isArray(record.items) ? record.items : [];
  const counts = deriveCounts(items, record.sweep);
  const heldItem = items.find((item) => ['blocked', 'deferred'].includes(item.outcome));
  const reason = record.reason || heldItem?.reasons[0];
  const deferredReasons = new Set(['backlog_remaining', 'auto_apply_cap']);
  const blockingReason = reason && !deferredReasons.has(reason)
    ? reason
    : heldItem?.reasons.find((r) => !deferredReasons.has(r));
  const status = options.aborted || context.controller.signal.aborted
    ? 'cancelled'
    : options.interrupted || counts.failed
      ? 'failed'
      : blockingReason
        ? 'held'
        : 'completed';
  const deferredRemaining = reason === 'backlog_remaining' || reason === 'auto_apply_cap';
  const completeWindow = status === 'completed' && context.fullWindow && context.trigger !== 'manual' && !deferredRemaining;
  const attemptWindow = context.trigger !== 'manual' && context.fullWindow && !options.interrupted;
  const finalRecord: NightlyRunRecord = {
    ...record,
    status,
    processed: context.processed,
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
    status,
    processed: context.processed,
    ...(reason ? { reason } : {}),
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
  await pruneNightlyReceipts(userId, { keepRunId: context.runId }).catch((error) => {
    log.warn('kstar nightly receipt pruning degraded', { userId, error: (error as Error).message });
  });
  await import('../execution-records')
    .then(({ pruneOldExecutionDirs }) => pruneOldExecutionDirs(userId))
    .catch((error) => {
      log.warn('kstar execution dir pruning degraded', { userId, error: (error as Error).message });
    });
  log.info('kstar nightly evolution completed', {
    userId, runId: context.runId, trigger: context.trigger, ...counts,
    ...(finalRecord.aborted ? { aborted: true } : {}),
    ...(finalRecord.interrupted ? { interrupted: true } : {}),
  });
  return summary;
}

export async function pruneNightlyReceipts(
  userId: string,
  options: { maxRuns?: number; staleTmpAgeMs?: number; nowMs?: number; keepRunId?: string } = {},
): Promise<{ prunedRuns: number; prunedTmp: number }> {
  if (!safeId(userId)) return { prunedRuns: 0, prunedTmp: 0 };
  const maxRuns = Math.max(0, Math.floor(options.maxRuns ?? MAX_NIGHTLY_RUN_FILES));
  const staleTmpAgeMs = Math.max(0, Math.floor(options.staleTmpAgeMs ?? STALE_TMP_AGE_MS));
  const nowMs = options.nowMs ?? Date.now();
  const dir = path.dirname(kstarRecordPath(userId, COLLECTION, LAST_RUN_ID));
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { prunedRuns: 0, prunedTmp: 0 };
    throw error;
  }

  let prunedTmp = 0;
  const runFiles: Array<{ name: string; fullPath: string; sortTs: number; keep: boolean }> = [];
  for (const name of names) {
    const fullPath = path.join(dir, name);
    if (name.endsWith('.tmp') || name.includes('.tmp.')) {
      try {
        const stat = await fs.stat(fullPath);
        if ((nowMs - stat.mtimeMs) >= staleTmpAgeMs) {
          await fs.rm(fullPath, { force: true });
          prunedTmp += 1;
        }
      } catch {
        // Ignore vanished temp files.
      }
      continue;
    }
    if (!name.startsWith(RUN_PREFIX) || !name.endsWith('.json')) continue;
    try {
      const stat = await fs.stat(fullPath);
      const id = name.slice(0, -5);
      const match = /^run-(\d+)-/.exec(name);
      const parsedMs = match ? Number(match[1]) : Number.NaN;
      const sortTs = Number.isFinite(parsedMs) ? parsedMs : stat.mtimeMs;
      runFiles.push({ name, fullPath, sortTs, keep: Boolean(options.keepRunId && id === options.keepRunId) });
    } catch {
      // Ignore vanished run files.
    }
  }

  runFiles.sort((a, b) => b.sortTs - a.sortTs || b.name.localeCompare(a.name));
  let prunedRuns = 0;
  let keptCount = 0;
  for (const file of runFiles) {
    if (file.keep || keptCount < maxRuns) {
      keptCount += 1;
      continue;
    }
    try {
      await fs.rm(file.fullPath, { force: true });
      prunedRuns += 1;
    } catch {
      // Best-effort pruning.
    }
  }
  return { prunedRuns, prunedTmp };
}

function isFailedScanWorkOrder(order: CognitionScanReceipt['workOrders'][number]): boolean {
  const reason = String(order.reason || '').trim();
  return reason === 'semantic_model_failed'
    || reason === 'semantic_unparsable'
    || reason === 'semantic_invalid_create'
    || reason.endsWith('_failed');
}

function scanReceiptToRunItems(receipt: CognitionScanReceipt): NightlyRunItem[] {
  const items: NightlyRunItem[] = [];
  for (const proposal of receipt.proposals || []) {
    const assetIds = [...new Set([
      ...(proposal.target?.id ? [proposal.target.id] : []),
      ...(proposal.mergeInto?.id ? [proposal.mergeInto.id] : []),
    ])];
    const targetKind: 'ontology' | 'skill' = proposal.target?.kind === 'skill' || proposal.skillPatch || proposal.skillPatches?.length
      ? 'skill'
      : 'ontology';
    items.push({
      stage: 'inspection',
      ...(proposal.evidence.conversationIds[0] ? { conversationId: proposal.evidence.conversationIds[0] } : {}),
      candidateIds: [proposal.id],
      ...(assetIds.length ? { assetIds } : {}),
      title: boundedTitle(proposal.summary || proposal.target?.title || '认知资产调整建议'),
      outcome: 'awaiting_confirmation',
      reasons: [`scan_${proposal.action}`],
      targets: [{
        kind: targetKind,
        status: 'awaiting_confirmation',
        proposalId: proposal.id,
        candidateId: proposal.id,
        ...(targetKind === 'skill' && proposal.target?.id ? { skillId: proposal.target.id } : {}),
      }],
      at: proposal.createdAt || receipt.finishedAt || receipt.startedAt,
    });
  }
  if (receipt.status === 'cancelled') return items;
  const errors = (receipt.errors || []).slice(0, 10);
  for (const err of errors) {
    items.push({
      stage: 'inspection',
      title: boundedTitle(err || '认知资产巡检失败'),
      outcome: 'failed',
      reasons: [boundedTitle(err || 'scan_failed')],
      targets: [],
      at: receipt.finishedAt || receipt.startedAt,
    });
  }
  const hasScanFailure = receipt.status === 'failed'
    || (receipt.status === 'partial' && (Number(receipt.counts?.failed) || 0) > 0);
  if (errors.length === 0 && hasScanFailure) {
    const failedOrders = (receipt.workOrders || []).filter(isFailedScanWorkOrder).slice(0, 10);
    if (failedOrders.length > 0) {
      for (const order of failedOrders) {
        items.push({
          stage: 'inspection',
          ...(order.evidence.conversationIds[0] ? { conversationId: order.evidence.conversationIds[0] } : {}),
          ...(order.asset?.id ? { assetIds: [order.asset.id] } : {}),
          title: boundedTitle(order.asset?.title || '认知资产巡检失败'),
          outcome: 'failed',
          reasons: [boundedTitle(order.reason || receipt.reason || 'scan_failed')],
          targets: [],
          at: order.at || receipt.finishedAt || receipt.startedAt,
        });
      }
    } else {
      const reason = boundedTitle(receipt.reason || 'scan_failed');
      items.push({
        stage: 'inspection',
        title: boundedTitle(receipt.reason || '认知资产巡检失败'),
        outcome: 'failed',
        reasons: [reason],
        targets: [],
        at: receipt.finishedAt || receipt.startedAt,
      });
    }
  }
  return items;
}

interface ScanSweepCounts {
  conversations: number;
  inspected: number;
  proposals: number;
  failed: number;
}

function mergeSweepWithScan(
  base: NightlySweepSummary | undefined,
  scan: ScanSweepCounts | null,
): NightlySweepSummary | undefined {
  if (!scan) return base;
  const conversations = Math.max(Number(base?.conversations) || 0, scan.conversations);
  const inspected = Math.max(Number(base?.inspected) || 0, scan.inspected);
  const candidates = (Number(base?.candidates) || 0) + scan.proposals;
  const ran = Boolean(base?.ran || scan.inspected || scan.conversations || scan.proposals || scan.failed);
  return {
    ...(base || { ran }),
    ran,
    ...(conversations ? { conversations } : {}),
    ...(inspected ? { inspected } : {}),
    ...(candidates ? { candidates } : {}),
  };
}

async function runNightlyEvolutionPass(
  userId: string,
  context: ActiveRun,
  initialRecord: NightlyRunRecord,
  options: NightlyEvolutionOptions = {},
): Promise<NightlyRunSummary> {
  let record = initialRecord;
  let aborted = false;
  let writeChain: Promise<void> = Promise.resolve();
  const persistRecord = () => {
    record = { ...record, counts: deriveCounts(record.items, record.sweep) };
    const snapshot = record;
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
    const settings = await readRecallCaptureSettings(userId);
    const manualRun = context.trigger === 'manual';
    if ((!manualRun && !settings.enabled) || (context.trigger === 'catchup' && !settings.catchUpMissed)) {
      record.reason = !settings.enabled ? 'background_learning_disabled' : 'catchup_disabled';
      return await finalizeNightlyRun(userId, context, record, {});
    }
    if (options.heldReason) {
      record.reason = options.heldReason;
      return await finalizeNightlyRun(userId, context, record, {});
    }
    if (!options.runCognitionScan && !options.runModel && (await isCaptureModelFailureHeld(userId).catch(() => false))) {
      record.reason = 'capture_model_failure_hold';
      return await finalizeNightlyRun(userId, context, record, {});
    }
    const modelCandidates = await resolveRecallCaptureModelCandidates(userId, settings.modelCandidates).catch(() => []);
    if (!options.runCognitionScan && !options.runModel && !modelCandidates.length) {
      record.reason = 'model_unavailable';
      return await finalizeNightlyRun(userId, context, record, {});
    }

    // Stage 1: P3 Bayesian observation sweeps (ONTOLOGY.md + SKILL.md)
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

    // Stage 2: Unified cognition scan (conversations + ONTOLOGY.md + SKILL.md)
    if (options.runCognitionScan && !context.abortRequested) {
      await writeRuntime(userId, runtimeRecord(userId, context, {
        running: true, total: 0, done: 0, phase: 'scan', currentTitle: '正在扫描认知资产',
      })).catch((error) => log.warn('kstar nightly runtime update failed', { userId, error: (error as Error).message }));
      try {
        const result = await options.runCognitionScan({ trigger: context.trigger, signal: context.controller.signal });
        const scanReceipt = result && typeof result === 'object' ? (result as { receipt?: CognitionScanReceipt }).receipt : undefined;
        if (scanReceipt) {
          const scanItems = scanReceiptToRunItems(scanReceipt);
          const scanSweep: ScanSweepCounts = {
            conversations: Number(scanReceipt.snapshot?.conversations) || 0,
            inspected: Number(scanReceipt.snapshot?.assets) || Number(scanReceipt.counts?.workOrders) || 0,
            proposals: (scanReceipt.proposals || []).length,
            failed: Number(scanReceipt.counts?.failed) || 0,
          };
          if ((scanReceipt.status === 'failed'
            || (scanReceipt.status === 'partial' && (Number(scanReceipt.counts?.failed) || 0) > 0))
            && scanReceipt.reason) {
            record.reason ||= scanReceipt.reason;
          }
          if (scanItems.length || scanSweep.conversations || scanSweep.inspected || scanSweep.failed) {
            record = {
              ...record,
              items: [...record.items, ...scanItems],
              sweep: mergeSweepWithScan(record.sweep, scanSweep),
            };
            context.processed += Math.max(scanItems.length, Number(scanReceipt.counts?.workOrders) || 0);
            await persistRecord();
            notifyNightly(userId, context.runId);
          }
        }
      } catch (error) {
        log.warn('cognition scan stage failed', { userId, runId: context.runId, error: (error as Error).message });
        if (!context.abortRequested && !context.controller.signal.aborted) {
          record.reason ||= 'cognition_scan_failed';
          record = {
            ...record,
            items: [...record.items, {
              stage: 'inspection',
              title: boundedTitle((error as Error)?.message || '认知资产巡检失败'),
              outcome: 'failed',
              reasons: ['cognition_scan_failed'],
              targets: [],
              at: new Date().toISOString(),
            }],
          };
          await persistRecord();
          notifyNightly(userId, context.runId);
        }
      }
    }

    if (context.abortRequested) aborted = true;

    // Stage 3: BOT task envelope catch-up reviews (interactive + Routine + delegated).
    if (!context.abortRequested && options.runModel && !(await isCaptureModelFailureHeld(userId))) {
      try {
        const [{ listBotKstarEnvelopes, readBotKstarEnvelope }, { runBotEnvelopeReview }] = await Promise.all([
          import('./envelope-store'),
          import('./bot-kstar-review'),
        ]);
        const envelopes = (await listBotKstarEnvelopes(userId, { phase: 'closed' }))
          .filter((env) => env.learningPolicy === 'allowed' && (!env.review || env.review.status === 'pending' || env.review.status === 'held'))
          .slice(0, 20);
        context.total = envelopes.length;
        for (let idx = 0; idx < envelopes.length; idx += 1) {
          const env = envelopes[idx];
          if (context.abortRequested || context.controller.signal.aborted) {
            aborted = true;
            break;
          }
          await writeRuntime(userId, runtimeRecord(userId, context, {
            running: true,
            total: envelopes.length,
            done: idx,
            phase: 'evolution',
            currentTitle: boundedTitle(env.title || env.goalText),
          })).catch(() => undefined);
          const priorProposals = new Set(env.proposalIds || []);
          const review = await runBotEnvelopeReview(userId, env.id, {
            manual: manualRun,
            signal: context.controller.signal,
            runModel: options.runModel,
          });
          if (!review) continue;
          const refreshed = await readBotKstarEnvelope(userId, env.id).catch(() => null);
          const candidateIds = (refreshed?.proposalIds || []).filter(id => !priorProposals.has(id));
          const outcome: NightlyOutcome = review.status === 'completed'
            ? (candidateIds.length ? 'awaiting_confirmation' : 'no_change')
            : review.status === 'held' ? 'deferred' : 'skipped';
          record = {
            ...record,
            items: [...record.items, {
              stage: 'evolution',
              conversationId: env.conversationId,
              ...(candidateIds.length ? { candidateIds } : {}),
              title: boundedTitle(env.title || env.goalText),
              outcome,
              reasons: review.heldReason ? [review.heldReason] : [review.outcome || review.status],
              targets: [],
              at: new Date().toISOString(),
            }],
          };
          context.processed++;
          await persistRecord();
        }
      } catch (error) {
        log.warn('kstar nightly bot envelope catchup degraded', {
          userId, runId: context.runId, error: (error as Error).message,
        });
      }
    }
  } catch (error) {
    record.reason ||= 'nightly_pass_failed';
    log.warn('kstar nightly evolution pass failed', { userId, runId: context.runId, error: (error as Error).message });
  }
  await writeChain;
  try {
    return await finalizeNightlyRun(userId, context, record, { aborted });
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
  done: Promise<void>;
  started: boolean;
  record?: NightlyRunSummary;
  error?: unknown;
  finish(): void;
}
const executions = new Map<string, Map<string, Execution>>();

async function enqueue(
  userId: string,
  key: string,
  context: ActiveRun,
  work: (signal: AbortSignal, e: Execution) => Promise<void>,
): Promise<Execution> {
  if (!safeId(userId)) throw new Error('invalid kstar evolution user');
  let entries = executions.get(userId);
  if (!entries) { entries = new Map(); executions.set(userId, entries); }
  const prior = entries.get(key);
  if (prior) { await prior.done; return prior; }
  let finish!: () => void;
  const done = new Promise<void>((r) => { finish = r; });
  const e = { done, finish, started: false, context } as Execution;
  entries.set(key, e);
  e.scheduled = scheduleBootBackground('kstar:evolution-executor', async (signal) => {
    e.started = true;
    e.startedAt = new Date().toISOString();
    const abort = () => { context.abortRequested = true; context.controller.abort(); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    try { await work(context.controller.signal, e); } catch (error) { e.error = error; }
    finally {
      signal?.removeEventListener('abort', abort);
      entries!.delete(key);
      if (!entries!.size) executions.delete(userId);
      finish();
    }
  }, 0, { resourceClass: 'model', preferIdle: true, recentActivityMs: 0 });
  await done;
  if (!e.started) { entries.delete(key); if (!entries.size) executions.delete(userId); }
  if (e.error) throw e.error;
  return e;
}

async function createContext(userId: string, trigger: NightlyTrigger, fullWindow: boolean): Promise<ActiveRun> {
  const settings = await readRecallCaptureSettings(userId);
  return {
    userId,
    runId: makeRunId(),
    trigger,
    startedAt: new Date().toISOString(),
    windowKey: windowKeyOf(new Date(), settings),
    abortRequested: false,
    total: 0,
    processed: 0,
    fullWindow,
    controller: new AbortController(),
  };
}

function initialRun(userId: string, context: ActiveRun): NightlyRunRecord {
  return {
    schemaVersion: 1,
    ownerId: userId,
    id: context.runId,
    runId: context.runId,
    trigger: context.trigger,
    startedAt: context.startedAt,
    items: [],
    counts: emptyCounts(),
    status: 'queued',
    processed: 0,
  };
}

export async function readKstarEvolutionRun(userId: string): Promise<NightlyLastRunRecord | null> {
  return readLastRun(userId);
}

export function readKstarEvolutionRuntime(userId: string) {
  const entries = [...(executions.get(userId)?.values() || [])];
  return {
    running: entries.some((e) => e.started),
    startedAt: entries.find((e) => e.started)?.startedAt,
    queued: entries.filter((e) => !e.started).length,
    mode: 'kstar-evolution',
  };
}

export async function readKstarEvolutionStatus(userId: string) {
  const status = await readNightlyStatus(userId);
  const record = await readLastRun(userId);
  const phase = record?.status === 'cancelled' ? 'stopped' : record?.status === 'held' ? 'budget_held' : record?.status;
  const state = status.runtime.running ? 'running' : !status.settings.enabled || phase === 'stopped' ? 'stopped'
    : phase === 'budget_held' ? 'failure_held' : phase === 'failed' ? 'error' : phase === 'completed' ? 'completed' : 'scheduled';
  return {
    runtime: { ...status.runtime, ...readKstarEvolutionRuntime(userId) },
    sweep: record ? {
      ...record,
      phase,
      lastResult: {
        scanned: record.scanned,
        failed: record.failed,
        deferred: record.skipped,
        evaluated: record.evaluated,
        processed: record.processed || 0,
      },
    } : null,
    window: {
      ...status.window,
      state,
      start: status.settings.nightlyStart,
      end: status.settings.nightlyEnd,
      reason: record?.reason,
      mode: 'kstar-evolution',
    },
  };
}

export async function stopKstarEvolution(userId: string) {
  const active = [...(executions.get(userId)?.values() || [])];
  const pass = activeNightlyRun?.userId === userId ? activeNightlyRun.pass : undefined;
  const stopped = stopKstarNightlyEvolution(userId);
  await Promise.all(active.map((execution) => execution.done));
  await pass?.catch(() => undefined);
  if (stopped) {
    const previous = await readLastRun(userId);
    if (previous && previous.status !== 'cancelled') {
      await replaceKstarJsonRecord(userId, COLLECTION, { ...previous, status: 'cancelled', reason: 'cancelled' });
    }
  }
  return { stopped, ...readKstarEvolutionRuntime(userId) };
}

export async function startNightlyEvolution(
  userId: string,
  trigger: NightlyTrigger = 'nightly',
  options: NightlyEvolutionOptions = {},
): Promise<StartNightlyEvolutionResult> {
  if (!safeId(userId)) throw new Error('invalid kstar nightly user');
  if (activeNightlyRun) {
    return {
      accepted: false,
      runId: activeNightlyRun.userId === userId ? activeNightlyRun.runId : undefined,
      reason: 'already_running',
    };
  }
  const context = await createContext(userId, trigger, true);
  if (activeNightlyRun) {
    return {
      accepted: false,
      runId: activeNightlyRun.userId === userId ? activeNightlyRun.runId : undefined,
      reason: 'already_running',
    };
  }
  activeNightlyRun = context;
  const record = initialRun(userId, context);
  try { await replaceKstarJsonRecord(userId, COLLECTION, record); }
  catch (error) { activeNightlyRun = null; throw error; }
  const pass = enqueue(userId, '*', context, async (_signal, execution) => {
    if (options.signal?.aborted) { context.abortRequested = true; context.controller.abort(); }
    const abort = () => { context.abortRequested = true; context.controller.abort(); };
    options.signal?.addEventListener('abort', abort, { once: true });
    try { execution.record = await runNightlyEvolutionPass(userId, context, { ...record, status: 'running' }, options); }
    finally { options.signal?.removeEventListener('abort', abort); }
  }).then(async (execution) => execution.record || await finalizeNightlyRun(userId, context, record, { aborted: true }))
    .finally(() => { if (activeNightlyRun === context) activeNightlyRun = null; });
  context.pass = pass;
  void pass.catch(() => log.error('kstar nightly evolution pass failed', { userId, runId: context.runId }));
  notifyNightly(userId, context.runId);
  return { accepted: true, runId: context.runId, pass };
}

export async function runNightlyEvolution(
  userId: string,
  trigger: NightlyTrigger = 'nightly',
  options: NightlyEvolutionOptions = {},
): Promise<NightlyRunSummary> {
  const started = await startNightlyEvolution(userId, trigger, options);
  if (started.pass) return started.pass;
  const existing = started.runId ? await readNightlyRun(userId, started.runId) : null;
  return existing ? summaryOf(existing) : {
    runId: started.runId || '',
    trigger,
    startedAt: new Date().toISOString(),
    counts: emptyCounts(),
    scanned: 0,
    evaluated: 0,
    skipped: 0,
    failed: 0,
    processed: 0,
    status: 'held',
    reason: 'already_running',
  };
}

export async function recoverInterruptedNightlyRun(userId: string): Promise<boolean> {
  if (!safeId(userId) || activeNightlyRun || executions.get(userId)?.size) return false;
  const runtime = await readRuntime(userId);
  if (!runtime?.running) return false;
  const runId = typeof runtime.runId === 'string' ? runtime.runId : '';
  const record = runId ? await readNightlyRun(userId, runId).catch(() => null) : null;
  const context: ActiveRun = {
    userId,
    processed: record?.processed || 0,
    fullWindow: false,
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

function windowDue(record: NightlyLastRunRecord | null, key: string): boolean {
  return record?.windowKey !== key && (record?.attemptedWindowKey !== key
    || (record.status === 'completed' && Number(record.pendingRemaining) > 0));
}

export function nightlyWindowStatus(
  settings: RecallCaptureSettingsRecord,
  lastRun: NightlyLastRunRecord | null,
  runtime: NightlyRuntimeRecord,
  now: Date,
  attempt: NightlyLastRunRecord | null = lastRun,
): NightlyWindowStatus {
  const withinWindow = isWithinNightlyWindow(now, settings.nightlyStart, settings.nightlyEnd);
  const consumed = withinWindow && !windowDue(attempt, windowKeyOf(now, settings));
  const nextRunAt = settings.enabled
    ? nextNightlyRunAt(now, settings.nightlyStart, settings.nightlyEnd, consumed).toISOString() : undefined;
  const lastRunAt = typeof lastRun?.lastRunAt === 'string' ? lastRun.lastRunAt : undefined;
  const stale = lastRunAt ? now.getTime() - Date.parse(lastRunAt) >= DAY_MS : false;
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

export async function readNightlyRunView(userId: string, runId: string): Promise<NightlyRunRecord | null> {
  const run = await readNightlyRun(userId, runId);
  if (!run) return null;
  const rawItems: NightlyRunItem[] = Array.isArray(run.items) ? run.items : [];
  // Project current decisions for the UI; the original run stays an immutable receipt.
  const { readCognitionScanProposal } = await import('../cognition/scan/store');
  const ids = new Set(rawItems.flatMap(item => item.candidateIds || []));
  const decisions = new Map<string, NightlyOutcome>();
  for (const id of ids) {
    const proposal = await readCognitionScanProposal(userId, id).catch(() => null);
    if (proposal?.status === 'applied' || proposal?.status === 'rejected' || proposal?.status === 'superseded') {
      decisions.set(id, proposal.status);
    }
  }
  const items = rawItems.map((item): NightlyRunItem => {
    if (!Array.isArray(item.candidateIds) || !item.candidateIds.length) return item;
    const candidateIds = item.candidateIds.filter(id => !decisions.has(id));
    if (candidateIds.length === item.candidateIds.length) return item;
    const targets = (item.targets || []).map(target => {
      const status = target.candidateId && decisions.get(target.candidateId);
      return status ? { ...target, status } : target;
    });
    const outcome = !candidateIds.length && item.outcome === 'awaiting_confirmation'
      ? decisions.get(item.candidateIds[0]) ?? item.outcome : item.outcome;
    return { ...item, outcome, candidateIds, targets };
  });
  const counts = { ...run.counts };
  if (items.length) {
    const conversations = items.filter((item) => stageOf(item) === 'conversation');
    counts.conversations = Math.max(
      Number(counts.conversations) || 0,
      new Set(conversations.flatMap((item) => (item.conversationId ? [item.conversationId] : []))).size
        || conversations.length,
    );
    // The run still produced these suggestions even when none need a decision now.
    counts.candidates = Math.max(counts.candidates || 0, ids.size);
    const open = new Set(items.flatMap(item => item.candidateIds || [])).size;
    counts.findings = Math.max(Number(counts.findings) || 0,
      items.filter((item) => stageOf(item) === 'inspection' && item.findingKey).length);
    counts.awaiting = items.filter(item => item.outcome === 'awaiting_confirmation').length;
    counts.pending = pendingCount(items, open, counts.findings);
  }
  return { ...run, items, counts };
}

async function buildLastRunView(userId: string, record: NightlyLastRunRecord): Promise<NightlyLastRunView> {
  const run = typeof record.runId === 'string' ? await readNightlyRunView(userId, record.runId).catch(() => null) : null;
  const items = run?.items ?? [];
  const counts = run?.counts ?? countsFromLastRun(record);
  return {
    runId: typeof record.runId === 'string' ? record.runId : '',
    trigger: record.trigger || 'nightly',
    startedAt: record.startedAt || record.lastRunAt || '',
    ...(record.finishedAt ? { finishedAt: record.finishedAt } : {}),
    ...(record.aborted ? { aborted: true } : {}),
    ...(record.interrupted ? { interrupted: true } : {}),
    counts,
    ...(record.lastRunAt ? { lastRunAt: record.lastRunAt } : {}),
    scanned: counts.scanned,
    evaluated: counts.evaluated,
    skipped: counts.skipped,
    failed: counts.failed,
    status: record.status,
    processed: record.processed || 0,
    ...(record.reason ? { reason: record.reason } : {}),
    items,
  };
}

export async function readNightlyStatus(userId: string): Promise<NightlyStatus> {
  if (!safeId(userId)) throw new Error('invalid kstar nightly user');
  const [settings, runtimeRec, lastRunRecord] = await Promise.all([
    readRecallCaptureSettings(userId),
    readRuntime(userId),
    readLastRun(userId),
  ]);
  const runtime = normalizeRuntime(runtimeRec);
  const live = [...(executions.get(userId)?.values() || [])].find((execution) => execution.started);
  if (live) {
    runtime.running = true;
    runtime.runId = live.context.runId;
    runtime.stopRequested = live.context.abortRequested;
  }
  // A manual run replaces the latest receipt, but never consumes an automatic window.
  const attempt = settings.enabled && lastRunRecord && !lastRunRecord.attemptedWindowKey
    ? await readLastWindowAttempt(userId).catch(() => lastRunRecord) : lastRunRecord;
  const lastRun = lastRunRecord ? await buildLastRunView(userId, lastRunRecord) : null;
  const recentRuns = Array.isArray(lastRunRecord?.recent) && lastRunRecord.recent.length
    ? lastRunRecord.recent.map(row => row.runId === lastRun?.runId ? { ...row, counts: lastRun.counts } : row)
    : lastRun ? [summaryOfView(lastRun)] : [];
  return {
    settings,
    window: nightlyWindowStatus(settings, lastRunRecord, runtime, new Date(), attempt),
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
    let nextDelay = TICK_MS;
    const tick = scheduleBootBackground('kstar:nightly-evolution-tick', async (signal) => {
      if (stopped) return;
      await recovered;
      try {
        const settings = await readRecallCaptureSettings(userId);
        const record = await readLastWindowAttempt(userId);
        const now = new Date();
        if (signal?.aborted || !settings.enabled) return;
        const inWindow = isWithinNightlyWindow(now, settings.nightlyStart, settings.nightlyEnd);
        // A valid window can be shorter than the normal polling interval.
        if (!inWindow) {
          const start = nextNightlyRunAt(now, settings.nightlyStart, settings.nightlyEnd);
          nextDelay = Math.min(TICK_MS, start.getTime() - now.getTime());
        }
        const due = inWindow
          ? windowDue(record, windowKeyOf(now, settings))
          : settings.catchUpMissed && (!record?.lastRunAt || now.getTime() - Date.parse(record.lastRunAt) >= 86_400_000);
        if (due) {
          const options = optionsProvider ? await optionsProvider().catch(() => ({})) : {};
          if (signal?.aborted) return;
          void runNightlyEvolution(userId, inWindow ? 'nightly' : 'catchup', options)
            .catch(() => log.warn('kstar nightly queue failed', { userId }));
        }
      } catch {
        log.warn('kstar nightly tick failed', { userId });
      }
    }, delayMs, { resourceClass: 'disk', preferIdle: true });
    scheduled = tick;
    void tick.promise.finally(() => {
      if (scheduled === tick && !stopped) scheduleNext(nextDelay);
    });
  };
  const unsubscribe = onNightlyScheduleChanged((uid) => {
    if (uid !== userId || stopped) return;
    scheduled?.cancel();
    scheduleNext(0);
  });
  scheduleNext(0);
  return {
    stop() {
      stopped = true;
      unsubscribe();
      scheduled?.cancel();
      scheduled = null;
      void stopKstarEvolution(userId);
    },
  };
}
