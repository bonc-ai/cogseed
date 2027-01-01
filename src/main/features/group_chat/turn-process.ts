/** Bounded process history shared by native and managed gateway turns. */
import { t } from '../../i18n';
import type { StreamEvent } from '../../model/client';
import type { AgentRunStatus } from '../agent_runtime_stats';
import type { PersistedChatEntry, ProcessCollector } from '../chat_events/process-persist';
import { activityFromProcessEvent, type TurnLeaseMonitor } from './coordinator_runtime';
import type { TurnReply } from './turn-reply';

const MAX_PROCESS_ITEMS_PER_TURN = 300;

export type ProcessEvent = { stream: string; data?: unknown };
export type ProcessItem =
  | { type: "event"; event: ProcessEvent }
  // 思考 progress 的运行时标记（内存态专用，落盘 JSON.stringify
  // 会带上但读取方忽略未知字段，无契约影响）。
  | { type: "progress"; text: string; event?: ProcessEvent; _thinking?: boolean };

/**
 * 将兼容格式 processItems 与 chat_events 条目合成单条过程轨迹，
 * 总量不超过 MAX_PROCESS_ITEMS_PER_TURN。
 *
 * 渲染层遇到 chatItem 会整体按事件重放，因此合并结果必须保持到达序。
 * 预算取舍只决定保留哪些条目，不能改变它们的相对顺序。
 *
 * 超额预算分配：
 *   1. 老格式思考 progress（_thinking 内存态标记）与 chat_events reasoning 是
 *      同一次思考的重复存储，超额时先从后往前丢这些重复项。
 *   2. 仍超额才按优先级选保留集合：turn 终态（收束态总耗时的唯一来源）>
 *      非 reasoning（工具/正文/usage）> reasoning；选中后仍按原序输出。
 * 满额时保留终态与协调器诊断，优先替换普通进度。
 */
export function mergeProcessTrail(
  processItems: ProcessItem[],
  chatEntries: readonly PersistedChatEntry[],
): Array<ProcessItem | PersistedChatEntry> {
  const budget = MAX_PROCESS_ITEMS_PER_TURN;
  const turnEntries = chatEntries.filter((e) => e.type === "turn");
  if (processItems.length >= budget) {
    const retained = processItems.slice(0, budget);
    const terminal = turnEntries.at(-1);
    if (!terminal) return retained;
    // Preserve the runtime summary and cancellation diagnostics on long runs.
    let replace = retained.findIndex(item => item.type === 'progress' && !coordinatorDiagnosticPhase(item));
    if (replace < 0) replace = retained.findIndex(item => !coordinatorDiagnosticPhase(item)
      && item.event?.stream !== 'runtime' && item.event?.stream !== 'p3394');
    if (replace < 0) replace = lastOrdinaryProcessItemIndex(retained);
    if (replace < 0) return retained;
    retained.splice(replace, 1);
    return [...retained, terminal];
  }
  const nonTurn = chatEntries.filter((e) => e.type !== "turn");
  const isReasoning = (e: PersistedChatEntry) =>
    e.type === "chatItem" && (e.item as { kind?: string }).kind === "reasoning";
  const isThinkingLegacy = (e: ProcessItem | PersistedChatEntry) =>
    e.type === "progress" && (e as { _thinking?: boolean })._thinking === true;
  const total = (legacy: readonly unknown[]) =>
    legacy.length + nonTurn.length + turnEntries.length;

  // 只在「新条目确有 reasoning」时才把老格式思考当重复——收集器没产出
  // reasoning 的回合（老投影/异常轮次）里老格式思考是唯一来源，必须留。
  let head: ProcessItem[] = processItems;
  if (nonTurn.some(isReasoning) && processItems.some(isThinkingLegacy) && total(processItems) > budget) {
    const kept = [...processItems];
    for (
      let i = kept.length - 1;
      i >= 0 && total(kept) > budget;
      i -= 1
    ) {
      if (isThinkingLegacy(kept[i])) kept.splice(i, 1);
    }
    head = kept;
  }
  // 预算内：原序直出（终态条目本就是时间线最后一条，无需搬家）。上限内
  // 保持原序是硬要求——reasoning 与工具的交错位置就是时间线语义。
  if (total(head) <= budget) {
    return [...head, ...nonTurn, ...turnEntries];
  }
  // 仍超额：先选保留集合（优先级），再按原序拼接（保留项相对位置不变）。
  const restBudget = Math.max(0, budget - head.length);
  const keepTurn = Math.min(turnEntries.length, Math.max(1, restBudget));
  const take = Math.max(0, restBudget - keepTurn);
  const keepIdx = new Set<number>();
  for (let i = 0; i < nonTurn.length && keepIdx.size < take; i += 1) {
    if (!isReasoning(nonTurn[i])) keepIdx.add(i);
  }
  for (let i = 0; i < nonTurn.length && keepIdx.size < take; i += 1) {
    if (isReasoning(nonTurn[i])) keepIdx.add(i);
  }
  return [
    ...head,
    ...nonTurn.filter((_, i) => keepIdx.has(i)),
    ...turnEntries.slice(0, keepTurn),
  ];
}

function processEventForPersistence(raw: unknown): ProcessEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const event = raw as { stream?: unknown; data?: unknown };
  if (typeof event.stream !== "string" || !event.stream) return null;
  return { stream: event.stream, data: event.data };
}

type CoordinatorDiagnosticPhase = "probe" | "terminating";

function coordinatorDiagnosticPhase(
  item: ProcessItem,
): CoordinatorDiagnosticPhase | null {
  const event = item.event;
  if (event?.stream !== "coordinator") return null;
  const data = event.data;
  if (!data || typeof data !== "object") return null;
  const phase = (data as { phase?: unknown }).phase;
  return phase === "probe" || phase === "terminating" ? phase : null;
}

function lastOrdinaryProcessItemIndex(items: ProcessItem[]): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (!coordinatorDiagnosticPhase(items[index])) return index;
  }
  return -1;
}

export function appendProcessItem(
  items: ProcessItem[],
  item: ProcessItem,
  opts: { forceLast?: boolean } = {},
) {
  if (items.length < MAX_PROCESS_ITEMS_PER_TURN) {
    items.push(item);
  } else if (opts.forceLast && items.length > 0) {
    const replaceIndex = lastOrdinaryProcessItemIndex(items);
    if (replaceIndex >= 0) {
      items.splice(replaceIndex, 1);
      items.push(item);
    }
  }
}

export function appendCoordinatorProcessItem(
  items: ProcessItem[],
  event: ProcessEvent,
): void {
  const item: ProcessItem = { type: "event", event };
  const phase = coordinatorDiagnosticPhase(item);
  if (!phase) {
    appendProcessItem(items, item);
    return;
  }
  const existingIndex = items.findIndex(
    (existing) => coordinatorDiagnosticPhase(existing) === phase,
  );
  if (existingIndex >= 0) {
    items.splice(existingIndex, 1);
    items.push(item);
    return;
  }
  if (items.length < MAX_PROCESS_ITEMS_PER_TURN) {
    items.push(item);
    return;
  }
  const replaceIndex = lastOrdinaryProcessItemIndex(items);
  if (replaceIndex >= 0) {
    items.splice(replaceIndex, 1);
    items.push(item);
    return;
  }
  if (phase === "terminating") {
    const probeIndex = items.findIndex(
      (existing) => coordinatorDiagnosticPhase(existing) === "probe",
    );
    if (probeIndex >= 0) {
      items.splice(probeIndex, 1);
      items.push(item);
    }
  }
}

function processItemEvent(item: ProcessItem): ProcessEvent | null {
  if (!item) return null;
  return item.type === "event" ? item.event : item.event || null;
}

export function processItemsContainContextCompaction(items: ProcessItem[]): boolean {
  return items.some((item) => {
    const event = processItemEvent(item);
    if (event?.stream === "compaction") return true;
    if (event?.stream === "context") {
      const data =
        event.data && typeof event.data === "object"
          ? (event.data as { phase?: unknown })
          : {};
      const phase = String(data.phase || "");
      return phase.includes("compaction") || phase.includes("history_summary");
    }
    if (item.type === "progress") {
      const text = item.text || "";
      return /compacted \d+→\d+ tokens|上下文整理完成|正在整理.*上下文/.test(
        text,
      );
    }
    return false;
  });
}

// Delegation tools + the read-only file tools the commander uses to decide the
// routing. Mirror of conversation.js's `_ROUTING_TOOL_NAMES` /
// `_ROUTING_SUPPORT_TOOL_NAMES`; keep the routing set in sync with the
// OrchestrationLedger `source_tool` union (state.ts).
const ROUTING_TOOL_NAMES = new Set([
  "hand_off_to",
  "dispatch_to",
  "run_worker",
]);
const ROUTING_SUPPORT_TOOL_NAMES = new Set([
  "read_file",
  "search_files",
  "grep_files",
  "stat_file",
]);

function processItemToolName(item: ProcessItem): string {
  const event = processItemEvent(item);
  if (!event) return "";
  const data = (
    event.data && typeof event.data === "object" ? event.data : {}
  ) as {
    name?: unknown;
    toolName?: unknown;
    type?: unknown;
    tool?: unknown;
  };
  if (event.stream === "tool") return String(data.name || data.toolName || "");
  if (
    event.stream === "cli" &&
    String(data.type || "").toLowerCase() === "tool-event"
  ) {
    return String(data.tool || "");
  }
  return "";
}

/** True when a commander turn's process trail ONLY routed: it carries at least
 *  one delegation tool and every other item is that delegation, a read used to
 *  decide it, or a non-tool line (progress / runtime / context). Such a trail is
 *  redundant with the commander's own narration seg bubble, so an aborted
 *  routing-only turn is NOT promoted into a persisted empty bubble. Any real work
 *  (plan_set, write_file, bash, generate_image, …) makes it NOT routing-only.
 *  Mirror of conversation.js's `_isRoutingOnlyEventNames` (renderer turn_silent
 *  guard) so aborted and non-aborted routing turns behave the same.
 *  Exported for testing. */
export function processItemsAreRoutingOnly(items: ProcessItem[]): boolean {
  let sawRoutingTool = false;
  for (const item of items) {
    const name = processItemToolName(item);
    if (ROUTING_TOOL_NAMES.has(name)) {
      sawRoutingTool = true;
      continue;
    }
    if (!name) continue; // non-tool line (progress / runtime / context / thinking)
    if (ROUTING_SUPPORT_TOOL_NAMES.has(name)) continue; // routing-support read
    return false; // a real-work tool → keep
  }
  return sawRoutingTool;
}

export function runtimeProcessItem(
  durationMs: number,
  status: AgentRunStatus,
  aborted: boolean,
  errored: boolean,
  breakdown?: Record<string, unknown>,
): ProcessItem {
  const timing = (key: string): number | undefined => {
    const value = Number(breakdown?.[key]);
    return Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
  };
  const failurePhase = String(breakdown?.failure_phase || "");
  const safeFailurePhase =
    /^(preflight|provider_wait|model_text|tool_input|tool|compaction)$/.test(
      failurePhase,
    )
      ? failurePhase
      : "";
  return {
    type: "event",
    event: {
      stream: "runtime",
      data: {
        phase: "end",
        duration_ms: Math.max(0, Math.round(durationMs)),
        status,
        aborted,
        errored,
        ...(safeFailurePhase ? { failure_phase: safeFailurePhase } : {}),
        ...(timing("provider_ms") !== undefined
          ? { provider_ms: timing("provider_ms") }
          : {}),
        ...(timing("tool_ms") !== undefined
          ? { tool_ms: timing("tool_ms") }
          : {}),
        ...(timing("compaction_ms") !== undefined
          ? { compaction_ms: timing("compaction_ms") }
          : {}),
        ...(timing("retry_wait_ms") !== undefined
          ? { retry_wait_ms: timing("retry_wait_ms") }
          : {}),
        ...(timing("other_ms") !== undefined
          ? { other_ms: timing("other_ms") }
          : {}),
      },
    },
  };
}

/** Dispatch tools whose RESULT is a worker/agent's full reply (the handback). */
const _DISPATCH_TOOL_NAMES = new Set(["run_worker", "dispatch_to"]);

/** Redact a dispatch tool's result from the user-facing process rail. The
 *  result is the worker's full output, which the commander synthesises — the
 *  user should never see raw worker output in the rail (worker process is
 *  already suppressed; this is the tool-result line). The commander STILL gets
 *  the real result on its own tool_result channel; this only scrubs the
 *  display-side `result_preview` on the tool 'end' event. Mutates in place (the
 *  event object is per-iteration display data, not the handback). Exported for
 *  fixture tests (matching dispatch results vs look-alike non-dispatch tools). */
export function _redactDispatchToolResult(inner: unknown): void {
  const e = inner as
    { stream?: string; data?: Record<string, unknown> } | undefined;
  const d = e?.data;
  if (e?.stream !== "tool" || !d) return;
  const name = String((d.name as string) || (d.toolName as string) || "");
  const phase = d.phase ?? d.status;
  if (
    (phase === "end" || phase === "result") &&
    _DISPATCH_TOOL_NAMES.has(name)
  ) {
    if (d.result_preview != null)
      d.result_preview = t("chat.dispatch_result_hidden");
  }
}

/** A background wait extends only the matching call's existing lease. */
export function observeNativeActivity(
  lease: TurnLeaseMonitor | null, frame: StreamEvent,
  readDeadline: (callId: string, data: unknown) => number | null | undefined,
) {
  if (!lease) return;
  const event = processEventForPersistence(frame.event);
  const data = event?.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : undefined;
  if (event?.stream === 'tool' && data) {
    const callId = String(data.id || data.callId || '');
    const deadline = readDeadline(callId, data.progress_data);
    if (deadline) lease.observe({ kind: 'background_wait', callId, deadline });
  }
  lease.observe(event ? activityFromProcessEvent({ stream: event.stream, data }) : { kind: 'activity' });
}

/** Feed both persisted shapes from the same redacted frame before live emission. */
export function recordNativeProcess(
  frame: StreamEvent, items: ProcessItem[], collector: ProcessCollector, reply: TurnReply,
) {
  _redactDispatchToolResult(frame.event);
  const event = processEventForPersistence(frame.event);
  if (frame.type === 'progress') {
    const text = frame.text || '';
    const thinking = frame.origin === 'thinking';
    if (text) {
      const previous = items.at(-1);
      if (thinking && previous?.type === 'progress' && previous._thinking) {
        previous.text += text;
      } else {
        appendProcessItem(items, {
          type: 'progress', text, ...(event ? { event } : {}), ...(thinking ? { _thinking: true } : {}),
        });
      }
      reply.flushIntermediate();
    }
    collector.feed({ type: 'progress', text, ...(thinking ? { origin: 'thinking' } : {}), ...(event ? { event } : {}) });
    return;
  }
  if (frame.type !== 'event' || !event) return;
  if (event.stream !== 'assistant') appendProcessItem(items, { type: 'event', event });
  if (event.stream === 'tool') {
    const data = event.data as { name?: unknown; toolName?: unknown } | undefined;
    reply.onTool(data?.name ?? data?.toolName);
  }
  collector.feed({ type: 'event', event });
}

/** Only the final gateway result is authoritative. Keep the streamed prefix
 * for an interrupted reply, and leave live execution config out of history. */
export function recordGatewayProcess(
  frame: Record<string, unknown>, items: ProcessItem[], collector: ProcessCollector, reply: TurnReply,
) {
  const event = processEventForPersistence(frame.event);
  if (frame.type === 'delta' && typeof frame.text === 'string') {
    reply.delta({ text: frame.text });
  } else if (frame.type === 'progress' && typeof frame.text === 'string' && frame.text) {
    appendProcessItem(items, { type: 'progress', text: frame.text, ...(event ? { event } : {}) });
  } else if (frame.type === 'event' && event && event.stream !== 'execution') {
    appendProcessItem(items, { type: 'event', event });
  }
  collector.feed(frame);
}
