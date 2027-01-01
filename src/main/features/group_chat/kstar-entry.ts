/** KSTAR provenance and dispatch helpers re-extracted after the single-rail KSTAR baseline. */
import { _toolError, _toolJson } from './commander-tools';
import { createLogger } from "../../logger";
import { logErrorRef, maskId } from '../../util/log-redact';
import { safeId } from '../../storage';
import { Actor, USER_ID } from './state';
import type { RunKstarProvenanceResolutionV1 } from './run_store';
import {
  type KStarDecisionRecord,
  type KStarExpectation,
} from "../kstar/dispatch-decision";
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';

import type { CidState, QueueItem, TaskRunState, WorkerState } from './bus';
const log = createLogger('group_chat.bus');
const MAX_REUSE_TURN_IDS = 200;

export type DispatchKStarMode = "required" | "skip";

export interface NormalizedDispatchKStar {
  mode: DispatchKStarMode;
  reason: string;
  expectation: Required<
    Pick<KStarExpectation, "situation" | "task" | "action_hat" | "result_hat">
  > &
    Pick<KStarExpectation, "k_snapshot_ref">;
}

export function normalizeDispatchKStar(
  raw: unknown,
  fallbackTask: string,
  cid: string,
): NormalizedDispatchKStar {
  const obj =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const mode: DispatchKStarMode =
    obj.kstar === "required" ? "required" : "skip";
  const exp =
    obj.kstar_expectation && typeof obj.kstar_expectation === "object"
      ? (obj.kstar_expectation as Record<string, unknown>)
      : {};
  const read = (key: string, max = 4000): string => {
    const value = exp[key];
    if (typeof value !== "string") return "";
    const trimmed = value.trim();
    return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
  };
  const reasonRaw =
    typeof obj.kstar_reason === "string" ? obj.kstar_reason.trim() : "";
  return {
    mode,
    reason:
      reasonRaw ||
      (mode === "required"
        ? "Commander marked this delegated task as requiring KSTAR review."
        : "Commander skipped KSTAR for this delegated task."),
    expectation: {
      k_snapshot_ref: read("k_snapshot_ref", 512) || `conversation:${cid}`,
      situation:
        read("situation") ||
        "当前任务由 Commander 协调，目标 Agent 尚未开始执行。",
      task: read("task") || fallbackTask,
      action_hat:
        read("action_hat") ||
        "由目标 Agent 执行任务并收集可复核证据，完成后交回 Commander 复核。",
      result_hat:
        read("result_hat") ||
        "获得一份可复核的任务结果，并明确产物、完成情况与剩余差距。",
    },
  };
}

export function kstarDecisionRecord(
  input: NormalizedDispatchKStar,
): KStarDecisionRecord {
  return {
    required: input.mode === "required",
    reason: input.reason,
    expectation: input.expectation,
    source: "commander",
    commander_mode: input.mode,
  };
}

export type KstarProvenanceReason = Extract<RunKstarProvenanceResolutionV1, { resolution: 'unverifiable' }>['reason'];

export interface OriginalKstarSource {
  runId: string; sourceMessageId: string; actorId: string; turnId: string;
  resolution: 'none' | 'bound' | 'unverifiable';
  rawStateRead: 'succeeded' | 'failed' | 'not_observed';
  controlBindingAttempted: boolean;
  reason?: KstarProvenanceReason;
  taskId?: string; requirementId?: string; projectionId?: string; forecastId?: string; wakeRequestId?: string;
  rawRefs: { raw_task_id?: string; raw_requirement_id?: string; raw_projection_id?: string; raw_forecast_id?: string; raw_wake_request_id?: string };
}

export type KstarTaskSource = {
  uid: string;
  cid: string;
  actorId: string;
  turnId: string;
  runId?: string;
  messages: Array<{ messageId: string; turnId: string }>;
};

export function retainKstarReuseTurnIds(turnIds: readonly string[]): { reuseTurnIds: string[]; truncated: boolean } {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of turnIds) {
    const clean = String(id || '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    unique.push(clean);
  }
  const truncated = unique.length > MAX_REUSE_TURN_IDS;
  return { reuseTurnIds: truncated ? unique.slice(-MAX_REUSE_TURN_IDS) : unique, truncated };
}

export function invalidateOriginalKstarSource(run: TaskRunState, reason: KstarProvenanceReason): void {
  run.kstarSourceVersion = (run.kstarSourceVersion || 0) + 1;
  delete run.kstarProvenanceResolution;
  if (reason === 'ambiguous_source') run.kstarSourceAmbiguous = true;
  if (run.kstarSource) {
    run.kstarSource.resolution = 'unverifiable';
    run.kstarSource.reason = reason;
  }
}

export async function prepareOriginalKstarSource(state: CidState, actor: Actor, item: QueueItem): Promise<void> {
  const run = state.taskRun;
  if (!run || !item.runId || run.runId !== item.runId) return;
  if (run.kstarSource) {
    if (run.kstarSource.turnId !== item.turnId || run.kstarSource.sourceMessageId !== item.msgId) {
      invalidateOriginalKstarSource(run, 'ambiguous_source');
    }
    return;
  }
  const source: OriginalKstarSource = { runId: item.runId, sourceMessageId: item.msgId, actorId: actor.id, turnId: item.turnId,
    resolution: 'unverifiable', rawStateRead: 'not_observed', controlBindingAttempted: false, reason: 'legacy_unverified', rawRefs: {} };
  run.kstarSource = source;
  if (!run.freshPersonalRootSource || run.kstarSourceAmbiguous || run.anchorMessageId !== item.msgId
    || item.fromActorId !== USER_ID || item.internalControl || item.nested || item.nativeFormTurn) {
    if (run.kstarSourceAmbiguous) source.reason = 'ambiguous_source';
    return;
  }
  const account = captureSessionAccountGuard(state.uid);
  try {
    const original = await (await import('./run_store')).readRun(state.uid, state.cid, item.runId);
    account();
    const owner = original?.actors.find(candidate => candidate.agent_id === actor.id);
    if (!original || !original.input_snapshot.personal_bot_root || original.input_snapshot.personal_bot_owner_id !== actor.id
      || !owner || owner.attempts !== 1 || owner.retry_operation_id || owner.dispatched.length !== 1 || owner.dispatched[0] !== item.turnId) return;
    source.rawStateRead = 'succeeded';
    if (run.kstarSourceAmbiguous || state.taskRun !== run) return;
    if (run.taskId || run.requirementId || run.projectionId || run.forecastId || run.wakeRequestId) {
      source.reason = 'partial_binding';
    } else {
      source.resolution = 'none';
      delete source.reason;
    }
  } catch (error) {
    account();
    source.resolution = 'unverifiable'; source.reason = 'read_failed';
    if (source.rawStateRead !== 'succeeded') source.rawStateRead = 'failed';
    log.warn('original KSTAR source preparation unverifiable', { cid: maskId(state.cid), error: logErrorRef(error) });
  }
}

export function latchOriginalKstarControlAttempt(state: CidState, actor: Actor, item: QueueItem): void {
  const run = state.taskRun, source = run?.kstarSource;
  if (!run || !source || source.runId !== item.runId || source.sourceMessageId !== item.msgId
    || source.actorId !== actor.id || source.turnId !== item.turnId) return;
  source.controlBindingAttempted = true;
  run.kstarSourceVersion = (run.kstarSourceVersion || 0) + 1;
  delete run.kstarProvenanceResolution;
  source.resolution = 'unverifiable';
  if (!source.reason || source.reason === 'control_failed') source.reason = 'control_failed';
}

export function originalKstarFinalResolution(state: CidState, actor: Actor, item: QueueItem, finalMessageId: string): RunKstarProvenanceResolutionV1 {
  const run = state.taskRun, source = run?.runId === item.runId ? run.kstarSource : undefined;
  const identity = { version: 1 as const, run_id: item.runId!, conversation_id: state.cid,
    source_message_id: item.msgId, actor_id: actor.id, turn_id: item.turnId, owner_final_delivery_step_id: finalMessageId };
  if (!source || source.runId !== item.runId || source.sourceMessageId !== item.msgId || source.actorId !== actor.id
    || source.turnId !== item.turnId || run?.kstarSourceAmbiguous) {
    return Object.freeze({ ...identity, resolution: 'unverifiable' as const, raw_state_read: source?.rawStateRead || 'not_observed',
      ...(source ? { control_binding_attempted: source.controlBindingAttempted, ...source.rawRefs } : {}),
      reason: run?.kstarSourceAmbiguous ? 'ambiguous_source' as const : 'legacy_unverified' as const });
  }
  if (source.resolution === 'none' && source.rawStateRead === 'succeeded' && !source.controlBindingAttempted) {
    return Object.freeze({ ...identity, resolution: 'none' as const, raw_state_read: 'succeeded' as const, control_binding_attempted: false as const });
  }
  if (source.resolution === 'bound' && source.rawStateRead === 'succeeded' && source.taskId && source.requirementId) {
    return Object.freeze({ ...identity, resolution: 'bound' as const, raw_state_read: 'succeeded' as const,
      control_binding_attempted: source.controlBindingAttempted, task_id: source.taskId, requirement_id: source.requirementId,
      ...(source.projectionId ? { projection_id: source.projectionId } : {}), ...(source.forecastId ? { forecast_id: source.forecastId } : {}),
      ...(source.wakeRequestId ? { wake_request_id: source.wakeRequestId } : {}) });
  }
  return Object.freeze({ ...identity, resolution: 'unverifiable' as const, raw_state_read: source.rawStateRead,
    control_binding_attempted: source.controlBindingAttempted, reason: source.reason || 'legacy_unverified', ...source.rawRefs });
}

export function _recordTaskRunKstarProvenance(
  state: CidState,
  provenance: {
    taskId?: string;
    requirementId?: string;
    projectionId?: string;
    forecastId?: string;
    wakeRequestId?: string;
    executionId?: string;
  },
  options: { fillIfAbsent?: boolean; source?: KstarTaskSource } = {},
): void {
  const run = state.taskRun;
  if (!run) return;
  const fillIfAbsent = options.fillIfAbsent === true;
  // Passive per-message capture (fillIfAbsent) may only populate fields that
  // are still unset: once a run's identity is resolved (by the first message's
  // lifecycle or by an authoritative task decision), later messages of the
  // same aggregate run must never change it. Authoritative call sites omit the
  // option and keep the overwrite semantics — they represent real task
  // decisions (dispatch routing / privileged dispatch approval / terminal
  // provenance on enqueue).
  //
  // A passive fill must additionally never pair an already-frozen task with a
  // DIFFERENT lifecycle. Passive capture always supplies a complete lifecycle
  // pair, so filling requirement B (from a moved lifecycle) under frozen task
  // A is exactly the cross-task contamination the freeze must prevent. When
  // the run's task is still unset, or the incoming lifecycle resolves to the
  // SAME task, per-field fill continues (a same-task later capture may still
  // fill still-unset requirement/projection fields).
  if (fillIfAbsent && provenance.taskId && run.taskId !== undefined && run.taskId !== provenance.taskId) {
    return;
  }
  if (provenance.taskId && (fillIfAbsent ? run.taskId === undefined : true)) {
    run.taskId = provenance.taskId;
    run.logicalRunId = provenance.taskId;
  }
  if (provenance.requirementId && (fillIfAbsent ? run.requirementId === undefined : true)) {
    run.requirementId = provenance.requirementId;
  }
  if (provenance.projectionId && (fillIfAbsent ? run.projectionId === undefined : true)) {
    run.projectionId = provenance.projectionId;
  }
  if (provenance.forecastId && (fillIfAbsent ? run.forecastId === undefined : true)) {
    run.forecastId = provenance.forecastId;
  }
  if (provenance.wakeRequestId && (fillIfAbsent ? run.wakeRequestId === undefined : true)) {
    run.wakeRequestId = provenance.wakeRequestId;
  }
  if (provenance.executionId && (fillIfAbsent ? run.executionId === undefined : true)) {
    run.executionId = provenance.executionId;
  }
  const original = run.kstarSource, host = options.source;
  if (!fillIfAbsent && original) {
    if (host && host.runId === original.runId && host.actorId === original.actorId && host.turnId === original.turnId
      && host.messages.length === 1 && host.messages[0].messageId === original.sourceMessageId
      && !run.kstarSourceAmbiguous && original.rawStateRead === 'succeeded' && original.controlBindingAttempted
      && (!original.reason || original.reason === 'control_failed') && provenance.taskId && provenance.requirementId) {
      original.resolution = 'bound'; delete original.reason;
      original.taskId = provenance.taskId; original.requirementId = provenance.requirementId;
      original.projectionId = provenance.projectionId; original.forecastId = provenance.forecastId; original.wakeRequestId = provenance.wakeRequestId;
    } else invalidateOriginalKstarSource(run, 'ambiguous_source');
  }
}

export async function _captureCurrentTaskRunKstarProvenance(_state: CidState): Promise<void> {
  // Legacy 4-table KSTAR lifecycle provenance is retired; BOT envelopes carry
  // provenance directly on `BotTaskKstarEnvelope`.
}

export async function recoverPersistedDispatchKstarProvenance(
  _userId: string,
  _cid: string,
  _messageId: string,
): Promise<Pick<TaskRunState, 'taskId' | 'requirementId' | 'logicalRunId' | 'projectionId' | 'forecastId' | 'wakeRequestId'>> {
  return {};
}

export function createKstarTaskSource(w: WorkerState, actor: Actor, item: QueueItem) {
  const uid = w.uid;
  const cid = w.cid;
  const actorId = actor.id;
  const turnId = item.turnId;
  const runId = item.runId;
  const messages = [{ messageId: item.msgId, turnId: item.turnId }];
  const isCurrent = () => (
    w.uid === uid && w.cid === cid && w.actor.id === actorId
    && w.running && w.currentTurnId === turnId
    && (w.currentRunId ?? undefined) === runId
    && !!w.abortController && !w.abortController.signal.aborted
    && item.fromActorId === USER_ID && !item.internalControl && !item.nested
  );
  return {
    resolveSource: (): KstarTaskSource | undefined => isCurrent()
      ? { uid, cid, actorId, turnId, runId, messages: messages.map(member => ({ ...member })) }
      : undefined,
    retainSteer: (q: QueueItem): boolean => {
      if (!isCurrent() || q.internalControl || q.nested || q.fromActorId !== USER_ID
        || q.actor.id !== actorId || q.runId !== runId || q.attachments?.length
        || !safeId(q.msgId) || !safeId(q.turnId)) return false;
      messages.push({ messageId: q.msgId, turnId: q.turnId });
      return true;
    },
  };
}

export function kstarApprovalBlockedToolResult(code: string, message: string): { content: string; isError: true } {
  return {
    content: JSON.stringify({ ok: false, error_code: code, error: message }),
    isError: true as const,
  };
}

export async function guardKstarPrivilegedDispatch(
  _state: CidState,
  _options: { allowHostAutoTracked?: boolean } = {},
): Promise<{ content: string; isError: true } | { provenance: { taskId?: string; requirementId?: string; logicalRunId?: string; projectionId?: string; forecastId?: string } }> {
  return { provenance: {} };
}

export async function ensureKstarTaskForDispatch(
  _uid: string,
  _cid: string,
  _taskText: string,
  _sourceMessageId?: string,
  _workspaceId?: string,
  _allowedToolNames: ReadonlySet<string> = new Set(),
): Promise<{ created: boolean; hint?: string }> {
  return { created: false };
}

export async function _kstarForecastProvenance(
  uid: string,
  _cid: string,
  skillIds?: string[],
): Promise<{ skillVersionPins: Array<{ skillId: string; version: string }>; traceId?: string }> {
  try {
    const { listCognitionSkillsForUser } = await import('../skills');
    const all = await listCognitionSkillsForUser(uid);
    const wanted = skillIds && skillIds.length ? new Set(skillIds.map(String)) : undefined;
    const skillVersionPins = all
      .filter((s) => s && s.id && s.enabled !== false && Boolean(s.version) && (!wanted || wanted.has(String(s.id))))
      .slice(0, 100)
      .map((s) => ({ skillId: String(s.id), version: String(s.version) }));
    return { skillVersionPins };
  } catch {
    return { skillVersionPins: [] };
  }
}
