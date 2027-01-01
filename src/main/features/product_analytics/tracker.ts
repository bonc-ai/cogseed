/**
 * 把规范化任务生命周期投影成两个 S6 事件。
 *
 * 口径：一次运行 = 一条 `root_run_started` + 一条不可变的 `root_run_terminal`。
 * 未登录、未授权、等待用户补充、无可信终态都不发事件；恢复与重试沿用原运行标识。
 *
 * 这里只依赖既有事实源（bus 的终态快照 + recall/cognition 的本地回执），
 * 不复制执行状态机，也不写业务数据。
 */
import { randomUUID } from 'node:crypto';

import { createLogger } from '../../logger';
import { isAnonymousLocalId } from '../users';
import { listInjectionReceipts, type InjectionReceipt } from '../cognition/injection-receipt';
import { listAppliedUsageReceipts, listAssetUsageReceipts, type AssetUsageReceipt } from '../cognition/asset-usage-receipt';
import { listOntologyQueryReadReceipts, type OntologyQueryReadRef } from '../cognition/ontology-shared/query-receipt';
import { listOntologyUsageReceipts, type OntologyUsageReceipt } from '../cognition/ontology-shared/usage-receipt';
import type { TaskTerminalEvent, TaskTerminalStatus } from '../group_chat/bus';
import { readConsent } from './consent';
import { readAssetAvailability } from './asset-availability';
import { summarizeAdoption } from './adoption-summary';
import { enqueueEvent, findQueuedStarted } from './outbox';
import { serializeEvent, type EntryKind, type FailureCode, type Outcome } from './types';

const log = createLogger('product_analytics/tracker');

/**
 * 采集政策版本。生产采集在人工 Gate 通过前保持关闭：
 * 没有服务端认可的版本，就不该有事件被生成。
 */
export const COLLECTION_POLICY_VERSION = 'pending-human-approval';

const TERMINAL_OUTCOME: Record<TaskTerminalStatus, Outcome | null> = {
  completed: 'success',
  failed: 'failure',
  cancelled: 'cancelled',
  // 交回用户补充信息既不是成功也不是失败；发终态只会污染"终态缺失率"。
  waiting_input: null,
};

export interface RunStartedInput {
  userId: string;
  rootRunId: string;
  entryKind: EntryKind;
  occurredAtMs: number;
  /**
   * 这个运行标识可能是复用来的（崩溃恢复重建）。只有这种情形才需要回查本地台账：
   * 正常路径的 run id 是新随机值，不可能本地已有一份，回查只会把每次开运行
   * 退化成一次 outbox 全量解析。
   */
  resumed?: boolean;
}

/**
 * 开始决策表：一个运行只决定一次「发不发开始」，终态据此放行（见 noteRunTerminal）。
 *
 * 决策必须**同步登记**：极短的运行可能在 await（consent / 可用性快照 / 本地台账）期间就收尾，
 * 终态那一刻必须读得到决策，否则会把「还没决定」误读成「没有开始」。
 * 容量有界，且只淘汰已结算项——pending 项被淘汰会让终态读不到决策。
 */
interface StartDecision {
  promise: Promise<boolean>;
  settled: boolean;
  entryKind: EntryKind;
  terminalClaimed: boolean;
}

const STARTED = new Map<string, StartDecision>();
const STARTED_LIMIT = 4096;

function startKey(userId: string, rootRunId: string): string {
  return `${userId}\u0000${rootRunId}`;
}

function settleStartDecision(key: string): void {
  const state = STARTED.get(key);
  if (!state) return;
  state.settled = true;
  if (STARTED.size <= STARTED_LIMIT) return;
  for (const [candidate, entry] of STARTED) {
    if (candidate === key || !entry.settled) continue;
    STARTED.delete(candidate);
    if (STARTED.size <= STARTED_LIMIT) return;
  }
  log.warn('start decision table above limit; pending decisions kept', { size: STARTED.size });
}

async function decideRunStarted(input: RunStartedInput, state: StartDecision): Promise<boolean> {
  if (!input.userId || isAnonymousLocalId(input.userId)) return false;
  if ((await readConsent(input.userId)) !== 'granted') return false;
  // 跨进程幂等：上一进程已为这个运行发过开始，就不再造第二条（内容不完全一致会撞
  // 接收侧的语义冲突，整条运行被排除，比少发一条更糟）。只对复用标识的运行回查台账。
  const alreadyQueued = input.resumed === true
    ? await findQueuedStarted(input.userId, input.rootRunId)
    : null;
  if (alreadyQueued) {
    state.entryKind = alreadyQueued.entry_kind;
    return true;
  }
  const availability = await readAssetAvailability(input.userId);
  const event = {
    schema_version: 1 as const,
    event_id: randomUUID(),
    event_kind: 'root_run_started' as const,
    root_run_id: input.rootRunId,
    occurred_at: new Date(input.occurredAtMs).toISOString(),
    trigger_kind: 'user' as const,
    entry_kind: input.entryKind,
    asset_availability_state: availability.state,
    ...(availability.count !== undefined && availability.state !== 'unknown'
      ? { asset_available_count: availability.count }
      : {}),
    collection_policy_version: COLLECTION_POLICY_VERSION,
  };
  const checked = serializeEvent(event);
  if (checked.ok === false) {
    log.warn('started event rejected before enqueue', { code: checked.code, field: checked.field });
    return false;
  }
  await enqueueEvent(input.userId, checked.value, COLLECTION_POLICY_VERSION);
  return true;
}

/**
 * 唯一开始入口：返回「本运行是否已有开始事件」（含上一进程留下的）。
 * 重复调用返回同一个决策，不重复发射。
 */
export function ensureRunStarted(input: RunStartedInput): Promise<boolean> {
  const key = startKey(input.userId, input.rootRunId);
  const existing = STARTED.get(key);
  if (existing) return existing.promise;
  const state: StartDecision = {
    promise: Promise.resolve(false),
    settled: false,
    entryKind: input.entryKind,
    terminalClaimed: false,
  };
  const promise = decideRunStarted(input, state)
    .catch((error: unknown) => {
      // 采集失败绝不影响用户任务。
      log.warn('run start projection failed; task unaffected', { error: (error as Error)?.message });
      return false;
    })
    .finally(() => {
      settleStartDecision(key);
    });
  state.promise = promise;
  STARTED.set(key, state);
  return promise;
}

/** 兼容旧调用名；行为与 ensureRunStarted 完全一致。 */
export const noteRunStarted = ensureRunStarted;

export async function noteRunTerminal(event: TaskTerminalEvent): Promise<void> {
  try {
    const outcome = TERMINAL_OUTCOME[event.status];
    if (!outcome) return;
    if (!event.user_id || isAnonymousLocalId(event.user_id)) return;
    // 终态必须有同运行的开始决策，否则就是「只有结账没有下单」的孤立终态：
    // 外部通道（从不登记）、授权未开（决策 false）都属于这一类，一律不发。
    const key = startKey(event.user_id, event.run_id);
    const startState = STARTED.get(key);
    const runRef = String(event.run_id ?? '').slice(0, 12);
    if (!startState) {
      log.warn('terminal skipped without start decision', { runId: runRef, status: event.status });
      return;
    }
    // Claim synchronously so repeated notifications cannot enqueue two terminal events.
    if (startState.terminalClaimed) return;
    if (outcome === 'success' && !event.finished_message_id) return;
    startState.terminalClaimed = true;
    const started = await startState.promise;
    if (!started) {
      log.debug('terminal skipped because start was suppressed', { runId: runRef, status: event.status });
      return;
    }
    // 决策即授权快照：开始已经发出，这里不再重读 consent——撤权再拦一次只会把已发出的开始
    // 留在孤岛里（接收侧记 terminal_missing），比少算一条更难解释。

    // 轮次清单是采用判定的判定域来源：缺失或被截断时，读不到回执不等于没有回执，
    // 只能落 missing。否则会把"我们没读到"写成"确认没采用"。
    const turnsKnown = event.reuse_turn_ids !== undefined && event.reuse_turn_ids_truncated !== true;
    const adoption = turnsKnown
      ? await readAdoptionClosure(event.user_id, event.reuse_turn_ids ?? [])
      : ({ state: 'missing' } as const);
    const duration = event.finished_at_ms - event.started_at_ms;
    const terminal = {
      schema_version: 1 as const,
      event_id: randomUUID(),
      event_kind: 'root_run_terminal' as const,
      root_run_id: event.run_id,
      occurred_at: new Date(event.finished_at_ms).toISOString(),
      trigger_kind: 'user' as const,
      entry_kind: startState.entryKind,
      outcome,
      ...(outcome === 'success' ? { completion_kind: 'user_visible_result' as const } : {}),
      ...(outcome === 'failure' ? { failure_code: 'task_failed' as FailureCode } : {}),
      ...(duration > 0 ? { duration_ms: duration } : {}),
      adoption_summary: {
        state: adoption.state,
        ...(adoption.state === 'complete' ? adoption.counts : {}),
        evidence_profile_version: 's6-adoption-v1' as const,
      },
      collection_policy_version: COLLECTION_POLICY_VERSION,
    };
    const checked = serializeEvent(terminal);
    if (checked.ok === false) {
      log.warn('terminal event rejected before enqueue', { code: checked.code, field: checked.field });
      return;
    }
    await enqueueEvent(event.user_id, checked.value, COLLECTION_POLICY_VERSION);
  } catch (error) {
    log.warn('run terminal projection failed; task unaffected', { error: (error as Error)?.message });
  }
}

async function readAdoptionClosure(userId: string, turnIds: readonly string[]) {
  const injections: InjectionReceipt[] = [];
  const otherReceipts: AssetUsageReceipt[] = [];
  const queryRefs: OntologyQueryReadRef[] = [];
  const usage: OntologyUsageReceipt[] = [];
  let readable = true;

  // 采用判定只走 listAppliedUsageReceipts（applied + boundary=real 的唯一入口），
  // 本模块不自己组合状态，避免出现第二处采用判定。
  let applied: Awaited<ReturnType<typeof listAppliedUsageReceipts>> = [];
  if (turnIds.length > 0) {
    try {
      applied = await listAppliedUsageReceipts(userId, { taskRunIds: [...turnIds] });
    } catch {
      readable = false;
    }
  }

  for (const turnId of turnIds) {
    try {
      const [turnInjections, turnReceipts, turnQueries, turnUsage] = await Promise.all([
        listInjectionReceipts(userId, turnId),
        listAssetUsageReceipts(userId, turnId),
        listOntologyQueryReadReceipts(userId, turnId),
        listOntologyUsageReceipts(userId, turnId),
      ]);
      injections.push(...turnInjections);
      // 其余回执只用于区分"未采用"与"无法判定"；真实边界在这里预筛。
      otherReceipts.push(...turnReceipts.filter((receipt) => receipt.boundary === 'real'));
      queryRefs.push(...turnQueries.flatMap((receipt) => receipt.recordRefs));
      usage.push(...turnUsage);
    } catch {
      // 证据链没收尾：如实落 missing，不用 0 冒充"确认没采用"。
      readable = false;
    }
  }
  return summarizeAdoption({
    injections,
    appliedReceipts: applied,
    otherReceipts,
    ontologyQueryRefs: queryRefs,
    ontologyUsage: usage,
    resultReadable: readable,
  });
}
