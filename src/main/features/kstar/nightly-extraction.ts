/**
 * KSTAR 夜间提取阶段：把会话提取与已有内容巡检包成一条可读的收据。
 *
 * 真正的提取、形成、巡检、对账由 recall 夜间 sweep 执行；本模块只负责
 * 启动它并把 capture 收据与 inbox 巡检发现映射成 KSTAR 运行明细。
 * capture 记录是过程收据，不是永久认知资产；候选仍由统一候选入口写入。
 */
import { createLogger } from '../../logger';
import { twoHomesInboxEntries } from '../cognition/two-homes-inspection';
import { readRecallCaptureSettings } from '../recall/capture-settings';
import {
  manualNightlyReviewDay,
  nightlyReviewDay,
  runNightlyCaptureSweep,
  type RecallNightlySweepProgress,
  type RecallNightlySweepReceipt,
  type RecallNightlySweepResult,
} from '../recall/capture-service';

const log = createLogger('kstar.nightly-extraction');

export type NightlyExtractionTrigger = 'nightly' | 'catchup' | 'manual';
export type NightlyExtractionOutcome = 'awaiting_confirmation' | 'no_change' | 'skipped' | 'failed' | 'deferred';

export interface NightlyExtractionItem {
  stage: 'conversation' | 'inspection';
  title: string;
  outcome: NightlyExtractionOutcome;
  reasons: string[];
  at: string;
  conversationId?: string;
  captureId?: string;
  candidateIds?: string[];
  findingKey?: string;
  findingCategory?: 'duplicate' | 'outdated' | 'conflict';
  assetIds?: string[];
}

export interface NightlyExtractionCounts {
  conversations: number;
  candidates: number;
  inspected: number;
  findings: number;
  pendingBefore: number;
  pendingAfter?: number;
  superseded: number;
}

export interface NightlyExtractionResult {
  ran: boolean;
  reason?: string;
  reviewDay?: string;
  items: NightlyExtractionItem[];
  counts: NightlyExtractionCounts;
  candidateIds: string[];
  findingKeys: string[];
}

export interface RunNightlyExtractionOptions {
  trigger: NightlyExtractionTrigger;
  signal?: AbortSignal;
  onProgress?: (progress: RecallNightlySweepProgress) => void;
  /** The cognition scan already refreshed two-homes inspection this pass. */
  skipInspection?: boolean;
}

const EMPTY_COUNTS: NightlyExtractionCounts = {
  conversations: 0, candidates: 0, inspected: 0, findings: 0, pendingBefore: 0, superseded: 0,
};

function emptyResult(reason?: string): NightlyExtractionResult {
  return { ran: false, ...(reason ? { reason } : {}), items: [], counts: { ...EMPTY_COUNTS }, candidateIds: [], findingKeys: [] };
}

function uniqueStrings(values: Iterable<unknown>): string[] {
  return [...new Set([...values].flatMap(value => typeof value === 'string' && value.trim() ? [value.trim()] : []))];
}

/** A conversation receipt becomes an item the user can read; a pending
 * capture is deferred rather than reported as a finished result. */
export function conversationItem(receipt: RecallNightlySweepReceipt['items'][number], at: string): NightlyExtractionItem {
  const candidateIds = uniqueStrings(receipt.candidateIds || []);
  const outcome: NightlyExtractionOutcome = receipt.status === 'completed'
    ? (candidateIds.length ? 'awaiting_confirmation' : 'no_change')
    : receipt.status === 'skipped' ? 'skipped'
      : receipt.status === 'pending' ? 'deferred' : 'failed';
  const reasons = uniqueStrings([
    receipt.errorCode,
    receipt.reasonCode,
    ...(receipt.failures || []).map(failure => failure.reason),
  ]);
  return {
    stage: 'conversation',
    title: receipt.title || receipt.conversationId,
    outcome,
    reasons,
    at,
    ...(receipt.conversationId ? { conversationId: receipt.conversationId } : {}),
    ...(receipt.captureId ? { captureId: receipt.captureId } : {}),
    ...(candidateIds.length ? { candidateIds } : {}),
  };
}

/** Findings only count for this run when the inbox still carries the exact
 * `inspection:<key>` entry the sweep reported. */
export function inspectionItems(
  findingKeys: readonly string[],
  inbox: ReadonlyArray<{ id: string; kind: string; title?: string; findingCategory?: 'duplicate' | 'outdated' | 'conflict'; assetIds?: readonly string[] }>,
  at: string,
): NightlyExtractionItem[] {
  const byId = new Map(inbox.map(item => [item.id, item]));
  const items: NightlyExtractionItem[] = [];
  for (const key of uniqueStrings(findingKeys)) {
    const entry = byId.get(`inspection:${key}`);
    if (!entry || entry.kind !== 'inspection_finding') continue;
    items.push({
      stage: 'inspection',
      title: entry.title || key,
      outcome: 'awaiting_confirmation',
      reasons: [],
      at,
      findingKey: key,
      ...(entry.findingCategory ? { findingCategory: entry.findingCategory } : {}),
      ...(entry.assetIds?.length ? { assetIds: uniqueStrings(entry.assetIds) } : {}),
    });
  }
  return items;
}

export function mapExtractionResult(
  result: RecallNightlySweepResult,
  inbox: Parameters<typeof inspectionItems>[1],
): NightlyExtractionResult {
  const receipt = result.receipt || { runId: '', captureIds: [], candidateIds: [], findingKeys: [], items: [] };
  const at = result.finishedAt;
  const conversationItems = (receipt.items || [])
    .filter(item => item.conversationId || item.captureId)
    .map(item => conversationItem(item, at));
  const findings = uniqueStrings(receipt.findingKeys || []);
  const findingsItems = inspectionItems(findings, inbox, at);
  const candidateIds = uniqueStrings([
    ...(receipt.candidateIds || []),
    ...conversationItems.flatMap(item => item.candidateIds || []),
  ]);
  return {
    ran: true,
    ...(result.reviewDay ? { reviewDay: result.reviewDay } : {}),
    items: [...conversationItems, ...findingsItems],
    counts: {
      conversations: new Set(conversationItems.flatMap(item => item.conversationId ? [item.conversationId] : [])).size
        || conversationItems.length,
      candidates: candidateIds.length,
      inspected: Number(result.inspection?.scanned) || 0,
      findings: findingsItems.length || findings.length,
      pendingBefore: Number(result.pendingBefore) || 0,
      ...(result.reconcile?.pendingAfter !== undefined ? { pendingAfter: result.reconcile.pendingAfter } : {}),
      superseded: Number(result.reconcile?.superseded) || 0,
    },
    candidateIds,
    findingKeys: findings,
  };
}

/** Runs the nightly extraction stage. A disabled or already-running sweep is
 * reported as not run; the KSTAR evolution stage still proceeds. */
export async function runNightlyExtractionStage(
  userId: string,
  options: RunNightlyExtractionOptions,
): Promise<NightlyExtractionResult> {
  let settings: Awaited<ReturnType<typeof readRecallCaptureSettings>>;
  try {
    settings = await readRecallCaptureSettings(userId);
  } catch (error) {
    log.warn('kstar nightly extraction settings unavailable', {
      userId, error: (error as Error).message.slice(0, 300),
    });
    return emptyResult('settings_unavailable');
  }
  const now = new Date();
  const manual = options.trigger !== 'nightly';
  // Catch-up reviews the complete day the missed window would have covered.
  // Manual runs review today once the window has opened, otherwise yesterday.
  const reviewDay = options.trigger === 'catchup'
    ? nightlyReviewDay(now.toISOString())
    : options.trigger === 'manual' ? manualNightlyReviewDay(now, settings) : undefined;
  let result: RecallNightlySweepResult;
  try {
    const run = await runNightlyCaptureSweep(userId, now.toISOString(), settings, options.signal, {
      manual,
      // The KSTAR nightly executor already owns the boot model lane and awaits
      // this sweep; capture tasks must run inside it instead of queueing for it.
      parentHoldsModelLane: true,
      ...(reviewDay ? { reviewDay } : {}),
      ...(options.skipInspection ? { skipInspection: true } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    });
    if (!run.ran) return emptyResult((run as { reason?: string }).reason);
    result = run;
  } catch (error) {
    log.warn('kstar nightly extraction failed', {
      userId, trigger: options.trigger, error: (error as Error).message.slice(0, 300),
    });
    return emptyResult('extraction_failed');
  }
  return mapExtractionResult(result, twoHomesInboxEntries(userId));
}
