import { createHash } from 'node:crypto';

import { createLogger } from '../../logger';
import { nowIso, safeId } from '../../storage';
import { maskId } from '../../util/log-redact';
import { listContextProjections, previewContextProjection } from '../recall/context-projection';
import { commitCommanderForecast } from './forecast-commit';
import { assertKstarTransition, KstarInvalidTransitionError } from './state-machine';
import { kstarRequirementCloseReason } from './requirement-closure';
import {
  createInitialConversationTaskState,
  createKstarRequirementRecord,
  createKstarTaskRecord,
  readConversationTaskState,
  readKstarRequirement,
  readKstarTask,
  replaceConversationTaskState,
  replaceKstarRequirement,
  replaceKstarTask,
} from './requirement-store';
import type {
  KstarCompletionEvidence,
  KstarConversationTaskStateRecord,
  KstarEvidenceItem,
  KstarExpectedResult,
  KstarForecastCheck,
  KstarRequirementRecord,
  KstarTaskRecord,
} from './requirement-types';
import type {
  KstarControlErrorCode,
  KstarControlHostContext,
  KstarControlInput,
  KstarControlOperation,
  KstarControlReceipt,
  KstarControlResult,
  KstarForecastProposal,
  KstarProjectionProposal,
  KstarRequirementMutation,
  KstarResultProposal,
  KstarTaskMutation,
} from './control-types';
import { recordKstarFailure } from './failure-service';

const log = createLogger('kstar.control');
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{1,160}$/;
const OPERATIONS = new Set<KstarControlOperation>([
  'upsert_state',
  'request_projection',
  'commit_forecast',
  'finish',
  'abandon',
]);
const MAX_RECEIPTS = 100;


class ControlInputError extends Error {}

function invalid(message: string): Extract<KstarControlResult, { ok: false }> {
  return { ok: false, code: 'kstar_control_invalid_input', message };
}

function publicError(code: KstarControlErrorCode, message: string): Extract<KstarControlResult, { ok: false }> {
  return { ok: false, code, message };
}

function plain(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function text(value: unknown, field: string, max: number, required = false): string | undefined {
  if (value === undefined) {
    if (required) throw new ControlInputError(`${field} is required`);
    return undefined;
  }
  if (typeof value !== 'string') throw new ControlInputError(`${field} must be a string`);
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (required && !normalized) throw new ControlInputError(`${field} is required`);
  if (normalized.length > max) throw new ControlInputError(`${field} is too long`);
  return normalized || undefined;
}

function id(value: unknown, field: string, required = false): string | undefined {
  const normalized = text(value, field, 160, required);
  if (normalized !== undefined && !safeId(normalized)) throw new ControlInputError(`${field} is invalid`);
  return normalized;
}

function stringList(value: unknown, field: string, maxItems: number, maxLength: number): string[] | undefined {
  if (value === undefined) return undefined;
  // Tolerant normalization: deepseek-v4-flash may flatten a list into a
  // single string (live-observed: forecast.constraints). Treat a plain
  // string as a one-item list.
  const items = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(items) || items.length > maxItems) throw new ControlInputError(`${field} is invalid`);
  return items.map((item) => {
    const normalized = text(item, field, maxLength, true);
    if (!normalized) throw new ControlInputError(`${field} is invalid`);
    return normalized;
  });
}

function expectedResult(value: unknown): KstarExpectedResult | undefined {
  if (value === undefined) return undefined;
  if (!plain(value)) throw new ControlInputError('expectedResult is invalid');
  const summary = text(value.summary, 'expectedResult.summary', 4_000, true)!;
  const acceptanceSignals = stringList(
    value.acceptanceSignals,
    'expectedResult.acceptanceSignals',
    24,
    1_000,
  );
  if (!acceptanceSignals) throw new ControlInputError('expectedResult.acceptanceSignals is required');
  const source = value.source;
  if (!['user_message', 'router', 'model', 'unknown'].includes(String(source))) {
    throw new ControlInputError('expectedResult.source is invalid');
  }
  const confidence = Number(value.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new ControlInputError('expectedResult.confidence is invalid');
  }
  return {
    summary,
    acceptanceSignals,
    source: source as KstarExpectedResult['source'],
    confidence,
  };
}

function taskMutation(value: unknown): KstarTaskMutation {
  if (!plain(value)) throw new ControlInputError('task mutation is required');
  const operation = value.operation;
  if (!['keep', 'create', 'update', 'close'].includes(String(operation))) {
    throw new ControlInputError('task operation is invalid');
  }
  return {
    operation: operation as KstarTaskMutation['operation'],
    ...(id(value.taskId, 'task.taskId') ? { taskId: id(value.taskId, 'task.taskId') } : {}),
    ...(text(value.title, 'task.title', 200) ? { title: text(value.title, 'task.title', 200) } : {}),
    ...(text(value.closeReason, 'task.closeReason', 1_000) ? { closeReason: text(value.closeReason, 'task.closeReason', 1_000) } : {}),
  };
}

function requirementMutation(value: unknown): KstarRequirementMutation {
  if (!plain(value)) throw new ControlInputError('requirement mutation is required');
  const operation = value.operation;
  if (!['keep', 'create', 'update', 'close'].includes(String(operation))) {
    throw new ControlInputError('requirement operation is invalid');
  }
  const normalizedExpectedResult = expectedResult(value.expectedResult);
  return {
    operation: operation as KstarRequirementMutation['operation'],
    ...(id(value.requirementId, 'requirement.requirementId')
      ? { requirementId: id(value.requirementId, 'requirement.requirementId') }
      : {}),
    ...(text(value.goalText, 'requirement.goalText', 4_000)
      ? { goalText: text(value.goalText, 'requirement.goalText', 4_000) }
      : {}),
    ...(normalizedExpectedResult ? { expectedResult: normalizedExpectedResult } : {}),
  };
}

function projectionProposal(value: unknown): KstarProjectionProposal {
  if (!plain(value)) throw new ControlInputError('projection proposal is required');
  return {
    ...(id(value.requirementId, 'projection.requirementId')
      ? { requirementId: id(value.requirementId, 'projection.requirementId') }
      : {}),
    purpose: text(value.purpose, 'projection.purpose', 120, true)!,
    ...(text(value.taskText, 'projection.taskText', 4_000)
      ? { taskText: text(value.taskText, 'projection.taskText', 4_000) }
      : {}),
  };
}

function forecastProposal(value: unknown): KstarForecastProposal {
  // The Commander's tool call may arrive with `forecast` as a JSON STRING
  // (deepseek-v4-flash serializes nested objects into strings — live
  // observed: forecast was a quoted JSON blob), or with the runtime IDs
  // guessed/absent (the model cannot know taskRunId/requirementId/
  // projectionId — those are host-generated). Both shapes must be accepted;
  // commitForecast resolves the REAL ids from the current state and ignores
  // any model-supplied ones.
  let parsed: unknown = value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) throw new ControlInputError('forecast proposal is required');
    try { parsed = JSON.parse(trimmed); }
    catch { throw new ControlInputError('forecast proposal is invalid'); }
  }
  if (!plain(parsed)) throw new ControlInputError('forecast proposal is required');
  if (!Array.isArray(parsed.candidates)) throw new ControlInputError('forecast.candidates is invalid');
  return {
    candidates: parsed.candidates,
    ...(stringList(parsed.constraints, 'forecast.constraints', 20, 1_000)
      ? { constraints: stringList(parsed.constraints, 'forecast.constraints', 20, 1_000) }
      : {}),
    ...(stringList(parsed.acceptanceCriteria, 'forecast.acceptanceCriteria', 20, 1_000)
      ? { acceptanceCriteria: stringList(parsed.acceptanceCriteria, 'forecast.acceptanceCriteria', 20, 1_000) }
      : {}),
  };
}

function evidenceItems(value: unknown): KstarEvidenceItem[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || value.length > 24) throw new ControlInputError('result.evidenceItems is invalid');
  return value.map((item) => {
    if (!plain(item)) throw new ControlInputError('result.evidenceItems is invalid');
    const kind = String(item.kind || '');
    if (!['artifact', 'reply_excerpt', 'check', 'general'].includes(kind)) throw new ControlInputError('result.evidenceItems.kind is invalid');
    const body = text(item.text, 'result.evidenceItems.text', 1_000, true)!;
    return { kind: kind as KstarEvidenceItem['kind'], text: body };
  });
}

function forecastCheck(value: unknown): KstarForecastCheck | undefined {
  if (value === undefined) return undefined;
  if (!plain(value)) throw new ControlInputError('result.forecastCheck is invalid');
  const verdict = String(value.verdict || '');
  if (!['met', 'not_met', 'unknown', 'partial'].includes(verdict)) throw new ControlInputError('result.forecastCheck.verdict is invalid');
  if (!Array.isArray(value.items) || !value.items.length || value.items.length > 24)
    throw new ControlInputError('result.forecastCheck.items is invalid');
  const items = value.items.map((item) => {
    if (!plain(item)) throw new ControlInputError('result.forecastCheck.items is invalid');
    const itemVerdict = String(item.verdict || '');
    if (!['met', 'not_met', 'unknown'].includes(itemVerdict)) throw new ControlInputError('result.forecastCheck.items.verdict is invalid');
    return {
      signal: text(item.signal, 'result.forecastCheck.signal', 300, true)!,
      verdict: itemVerdict as KstarForecastCheckItemVerdict,
      ...(text(item.evidence, 'result.forecastCheck.evidence', 1_000) ? { evidence: text(item.evidence, 'result.forecastCheck.evidence', 1_000) } : {}),
    };
  });
  const computed = items.every((item) => item.verdict === 'met') ? 'met'
    : items.some((item) => item.verdict === 'not_met') ? 'not_met'
      : items.every((item) => item.verdict === 'unknown') ? 'unknown' : 'partial';
  if (computed !== verdict) throw new ControlInputError('result.forecastCheck.verdict does not match its items');
  return { verdict: verdict as KstarForecastCheck['verdict'], items };
}
type KstarForecastCheckItemVerdict = KstarForecastCheck['items'][number]['verdict'];

function resultProposal(value: unknown): KstarResultProposal | undefined {
  if (value === undefined) return undefined;
  if (!plain(value)) throw new ControlInputError('result proposal is invalid');
  const finalStatus = value.finalStatus;
  if (finalStatus !== undefined && !['completed', 'failed', 'cancelled', 'timed_out', 'waiting_confirmation'].includes(String(finalStatus))) {
    throw new ControlInputError('result.finalStatus is invalid');
  }
  return {
    ...(finalStatus ? { finalStatus: finalStatus as KstarResultProposal['finalStatus'] } : {}),
    ...(text(value.finalText, 'result.finalText', 4_000) ? { finalText: text(value.finalText, 'result.finalText', 4_000) } : {}),
    ...(stringList(value.producedFiles, 'result.producedFiles', 50, 1_000)
      ? { producedFiles: stringList(value.producedFiles, 'result.producedFiles', 50, 1_000) }
      : {}),
    ...(stringList(value.acceptanceEvidence, 'result.acceptanceEvidence', 24, 1_000)
      ? { acceptanceEvidence: stringList(value.acceptanceEvidence, 'result.acceptanceEvidence', 24, 1_000) }
      : {}),
    ...(evidenceItems(value.evidenceItems) ? { evidenceItems: evidenceItems(value.evidenceItems) } : {}),
    ...(forecastCheck(value.forecastCheck) ? { forecastCheck: forecastCheck(value.forecastCheck) } : {}),
    ...(text(value.closeReason, 'result.closeReason', 1_000) ? { closeReason: text(value.closeReason, 'result.closeReason', 1_000) } : {}),
  };
}

function normalizeInput(value: unknown): KstarControlInput {
  if (!plain(value)) throw new ControlInputError('control input must be an object');
  if (!OPERATIONS.has(value.operation as KstarControlOperation)) {
    throw new ControlInputError('control operation is invalid');
  }
  const idempotencyKey = text(value.idempotencyKey, 'idempotencyKey', 160, true)!;
  if (!IDEMPOTENCY_KEY.test(idempotencyKey)) throw new ControlInputError('idempotencyKey is invalid');
  const operation = value.operation as KstarControlOperation;
  if (operation === 'upsert_state') {
    // Tolerant parse: task/requirement payloads may be missing or empty when
    // the Commander's tool call carries no args. The host fills them from the
    // triggering user message in upsertState (self-healing routing), so an
    // empty kstar_control call still opens a governed task instead of being
    // rejected into ungoverned execution.
    const task = value.task === undefined || value.task === null ? undefined : taskMutation(value.task);
    const requirement = value.requirement === undefined || value.requirement === null ? undefined : requirementMutation(value.requirement);
    return { operation, idempotencyKey, ...(task ? { task } : {}), ...(requirement ? { requirement } : {}) };
  }
  if (operation === 'request_projection') {
    return { operation, idempotencyKey, projection: projectionProposal(value.projection) };
  }
  if (operation === 'commit_forecast') {
    return { operation, idempotencyKey, forecast: forecastProposal(value.forecast) };
  }
  return {
    operation,
    idempotencyKey,
    ...(resultProposal(value.result) ? { result: resultProposal(value.result) } : {}),
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!plain(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonical(entry)]),
  );
}

function inputHash(input: KstarControlInput): string {
  return createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex');
}

function assertContext(context: KstarControlHostContext): void {
  if (
    !safeId(context.userId)
    || !safeId(context.conversationId)
    || (context.sourceMessageId !== undefined && !safeId(context.sourceMessageId))
    || (context.workspaceId !== undefined && !safeId(context.workspaceId))
    || !context.allowedToolNames
    || typeof context.allowedToolNames[Symbol.iterator] !== 'function'
  ) throw new ControlInputError('host control context is invalid');
}

async function currentRecords(
  context: KstarControlHostContext,
  state: KstarConversationTaskStateRecord,
): Promise<{ task: KstarTaskRecord | null; requirement: KstarRequirementRecord | null }> {
  const task = state.currentTaskId ? await readKstarTask(context.userId, state.currentTaskId) : null;
  const requirement = state.currentRequirementId
    ? await readKstarRequirement(context.userId, state.currentRequirementId)
    : null;
  if ((state.currentTaskId && !task) || (state.currentRequirementId && !requirement)) {
    throw new ControlInputError('current KStar state is incomplete');
  }
  if (task && task.conversationId !== context.conversationId) throw new ControlInputError('current Task conversation mismatch');
  if (requirement && requirement.conversationId !== context.conversationId) {
    throw new ControlInputError('current Requirement conversation mismatch');
  }
  return { task, requirement };
}

function assertOwnedId(submitted: string | undefined, current: string, field: string): void {
  if (submitted !== undefined && submitted !== current) throw new ControlInputError(`${field} does not match current state`);
}

function unique(values: string[], next?: string): string[] {
  if (!next || values.includes(next)) return values;
  return [...values, next];
}

async function upsertState(
  context: KstarControlHostContext,
  state: KstarConversationTaskStateRecord,
  input: KstarControlInput,
): Promise<{ result: KstarControlResult; state: KstarConversationTaskStateRecord }> {
  let { task, requirement } = await currentRecords(context, state);
  // Self-healing routing: an empty kstar_control upsert_state call (the
  // Commander emitted the tool with no payload) is filled from the triggering
  // user message so the turn still opens a governed task. This is the host's
  // deterministic fallback for model arg-emission failures.
  let taskMutation = input.task;
  let requirementMutation = input.requirement;
  if (!task && !taskMutation && !requirementMutation && context.sourceMessageText?.trim()) {
    const goal = context.sourceMessageText.replace(/\s+/g, ' ').trim().slice(0, 4_000);
    taskMutation = { operation: 'create', title: goal.slice(0, 200) };
    requirementMutation = { operation: 'create', goalText: goal };
  }
  const now = nowIso();

  if (!task) {
    if (taskMutation.operation !== 'create' || requirementMutation.operation !== 'create') {
      throw new ControlInputError('creating KStar state requires create Task and Requirement operations');
    }
    const title = taskMutation.title || requirementMutation.goalText;
    const goalText = requirementMutation.goalText || taskMutation.title;
    if (!title || !goalText) throw new ControlInputError('Task title and Requirement goal are required');
    task = createKstarTaskRecord(context.userId, {
      conversationId: context.conversationId,
      title,
      ...(context.workspaceId ? { workspaceId: context.workspaceId } : {}),
    });
    requirement = createKstarRequirementRecord(context.userId, {
      taskId: task.id,
      conversationId: context.conversationId,
      userMessageIds: context.sourceMessageId ? [context.sourceMessageId] : [],
      title: goalText.slice(0, 200),
      goalText,
      ...(requirementMutation.expectedResult ? { rHat: requirementMutation.expectedResult } : {}),
    });
    task.requirementIds = [requirement.id];
    task.currentRequirementId = requirement.id;
    await replaceKstarRequirement(context.userId, requirement);
    await replaceKstarTask(context.userId, task);
    state = {
      ...state,
      currentTaskId: task.id,
      currentRequirementId: requirement.id,
      requirementJustClosed: undefined,
      taskComplete: false,
      updatedAt: now,
    };
    await replaceConversationTaskState(context.userId, state);
    return {
      result: { ok: true, status: 'state_committed', taskId: task.id, requirementId: requirement.id },
      state,
    };
  }

  if (taskMutation.operation === 'create') {
    // B2: new-task switch while a task is open. Automatically close the old
    // task/requirement into the closure pipeline, precipitate requirement-level
    // ability assets (best-effort), then open the fresh task/requirement.
    const title = taskMutation.title || requirementMutation.goalText;
    const goalText = requirementMutation.goalText || taskMutation.title;
    if (!title || !goalText) throw new ControlInputError('Task title and Requirement goal are required');

    if (requirement && requirement.status === 'open') {
      assertKstarTransition('requirement', requirement.status, 'waiting_review');
      requirement = await replaceKstarRequirement(context.userId, {
        ...requirement,
        status: 'waiting_review',
        closeReason: 'topic_switch',
        updatedAt: now,
      });
    }
    if (task.status === 'open' || task.status === 'closing') {
      assertKstarTransition('task', task.status, 'closing');
      await replaceKstarTask(context.userId, {
        ...task,
        status: 'closing',
        closeReason: 'topic_switch',
        updatedAt: now,
      });
      // 话题切换后本会话未必再有回合一一收尾：旧任务/旧需求必须当场终局，
      // 不能把账挂给"回合结束时的 drain"（该回合可能永远不来——历史 14 个
      // 任务卡 closing 的根因）。需求按收口路径关闭，演进卡照常生成。
      if (requirement && (requirement.status === 'waiting_review' || requirement.status === 'open')) {
        try {
          const { closeKstarRequirement } = await import('./requirement-closure');
          await closeKstarRequirement(context.userId, { requirementId: requirement.id });
        } catch (error) {
          log.warn('kstar topic-switch requirement settle degraded', {
            userId: context.userId,
            requirementId: requirement.id,
            error: (error as Error).message,
          });
        }
      }
      try {
        const { settleKstarTaskRecord } = await import('./task-aggregate');
        await settleKstarTaskRecord(context.userId, await readKstarTask(context.userId, task.id) ?? task);
      } catch (error) {
        log.warn('kstar topic-switch task settle degraded', {
          userId: context.userId,
          taskId: task.id,
          error: (error as Error).message,
        });
      }
    }

    const nextTask = createKstarTaskRecord(context.userId, {
      conversationId: context.conversationId,
      title,
      ...(context.workspaceId ? { workspaceId: context.workspaceId } : {}),
    });
    const nextRequirement = createKstarRequirementRecord(context.userId, {
      taskId: nextTask.id,
      conversationId: context.conversationId,
      userMessageIds: context.sourceMessageId ? [context.sourceMessageId] : [],
      title: goalText.slice(0, 200),
      goalText,
      ...(requirementMutation.expectedResult ? { rHat: requirementMutation.expectedResult } : {}),
    });
    nextTask.requirementIds = [nextRequirement.id];
    nextTask.currentRequirementId = nextRequirement.id;
    await replaceKstarRequirement(context.userId, nextRequirement);
    await replaceKstarTask(context.userId, nextTask);
    state = {
      ...state,
      currentTaskId: nextTask.id,
      currentRequirementId: nextRequirement.id,
      // 旧需求已在上面临近关闭，不再挂 requirementJustClosed 等 drain 兜底。
      requirementJustClosed: undefined,
      taskComplete: false,
      updatedAt: now,
    };
    await replaceConversationTaskState(context.userId, state);
    return {
      result: { ok: true, status: 'state_committed', taskId: nextTask.id, requirementId: nextRequirement.id },
      state,
    };
  }
  assertOwnedId(taskMutation.taskId, task.id, 'task.taskId');
  if (!requirement) {
    if (requirementMutation.operation !== 'create') throw new ControlInputError('current Requirement is missing');
    const goalText = requirementMutation.goalText;
    if (!goalText) throw new ControlInputError('Requirement goal is required');
    requirement = createKstarRequirementRecord(context.userId, {
      taskId: task.id,
      conversationId: context.conversationId,
      userMessageIds: context.sourceMessageId ? [context.sourceMessageId] : [],
      title: goalText.slice(0, 200),
      goalText,
      ...(requirementMutation.expectedResult ? { rHat: requirementMutation.expectedResult } : {}),
    });
    task = {
      ...task,
      status: 'open',
      closeReason: undefined,
      requirementIds: unique(task.requirementIds, requirement.id),
      currentRequirementId: requirement.id,
      updatedAt: now,
    };
  } else {
    if (requirementMutation.operation === 'create') throw new ControlInputError('an open KStar Requirement already exists');
    assertOwnedId(requirementMutation.requirementId, requirement.id, 'requirement.requirementId');
    requirement = {
      ...requirement,
      userMessageIds: unique(requirement.userMessageIds, context.sourceMessageId),
      ...(requirementMutation.operation === 'update' && requirementMutation.goalText
        ? { goalText: requirementMutation.goalText, title: requirementMutation.goalText.slice(0, 200) }
        : {}),
      ...(requirementMutation.expectedResult ? { rHat: requirementMutation.expectedResult } : {}),
      updatedAt: now,
    };
  }

  if (taskMutation.operation === 'update' && taskMutation.title) {
    task = { ...task, title: taskMutation.title, updatedAt: now };
  }
  const closing = taskMutation.operation === 'close' || requirementMutation.operation === 'close';
  if (closing) {
    assertKstarTransition('task', task.status, 'closing');
    assertKstarTransition('requirement', requirement.status, 'waiting_review');
    task = { ...task, status: 'closing', closeReason: 'user_complete', updatedAt: now };
    requirement = { ...requirement, status: 'waiting_review', closeReason: 'user_complete', updatedAt: now };
    state = {
      ...state,
      requirementJustClosed: requirement.id,
      taskComplete: true,
      pendingAutoCloseAt: undefined,
      updatedAt: now,
    };
  } else {
    state = {
      ...state,
      currentTaskId: task.id,
      currentRequirementId: requirement.id,
      taskComplete: false,
      updatedAt: now,
    };
  }
  await replaceKstarRequirement(context.userId, requirement);
  await replaceKstarTask(context.userId, task);
  await replaceConversationTaskState(context.userId, state);
  return {
    result: { ok: true, status: 'state_committed', taskId: task.id, requirementId: requirement.id },
    state,
  };
}

async function requestProjection(
  context: KstarControlHostContext,
  state: KstarConversationTaskStateRecord,
  proposal: KstarProjectionProposal,
): Promise<{ result: KstarControlResult; state: KstarConversationTaskStateRecord }> {
  const { task, requirement } = await currentRecords(context, state);
  if (!task || !requirement || task.status !== 'open' || requirement.status !== 'open') {
    throw new ControlInputError('an open Task and Requirement are required');
  }
  // The model cannot know the host-generated requirementId; resolve it from
  // the current state when the submitted one is absent/mismatched.
  if (proposal.requirementId && proposal.requirementId !== requirement.id) {
    assertOwnedId(proposal.requirementId, requirement.id, 'projection.requirementId');
  }
  const workspaceId = context.workspaceId || task.workspaceId;
  // Projection creation and requirement binding are separate durable writes.
  // If the process dies after the first write, retry the same logical request
  // by binding the already-confirmed workspace-policy projection instead of
  // creating an orphan duplicate.
  const existing = (await listContextProjections(context.userId, {
    taskRunId: task.id,
    ...(workspaceId ? { workspaceId } : {}),
    status: 'confirmed',
  })).find((projection) => (
    projection.authorization === 'workspace_policy'
    && projection.purpose === proposal.purpose
  ));
  const projection = existing || await previewContextProjection(context.userId, {
    taskRunId: task.id,
    // conversationId（2026-09-22 清单 #16）：时间线要能看出投影发生在哪个
    // 对话——宿主上下文一直带着，此前创建投影时漏传。
    conversationId: context.conversationId,
    ...(workspaceId ? { workspaceId } : {}),
    purpose: proposal.purpose,
    taskText: proposal.taskText || requirement.goalText,
    authorization: 'workspace_policy',
    confirm: true,
  });
  assertKstarTransition('requirement', requirement.status, 'waiting_review');
  assertKstarTransition('task', task.status, 'closing');
  await replaceKstarRequirement(context.userId, {
    ...requirement,
    projectionId: projection.id,
    projectionIds: unique(requirement.projectionIds, projection.id),
    updatedAt: nowIso(),
  });
  return {
    result: {
      ok: true,
      status: 'projection_confirmed',
      taskId: task.id,
      requirementId: requirement.id,
      projectionId: projection.id,
      // Hard next-step instruction: the projection being confirmed means the
      // Commander MUST commit a forecast before executing — this is the
      // predict-then-execute contract, not a suggestion.
      next_step: `Projection ${projection.id} is confirmed. You MUST now call kstar_control with operation 'commit_forecast' (2-4 candidates with plan/expectedTools/expectedActors/predictedResult) BEFORE executing any work. Execution before commit_forecast is a contract violation.`,
    },
    state,
  };
}

async function commitForecast(
  context: KstarControlHostContext,
  state: KstarConversationTaskStateRecord,
  proposal: KstarForecastProposal,
): Promise<{ result: KstarControlResult; state: KstarConversationTaskStateRecord }> {
  const { task, requirement } = await currentRecords(context, state);
  if (!task || !requirement) throw new ControlInputError('an active Task and Requirement are required');
  // The Commander cannot know the host-generated runtime ids (taskRunId /
  // requirementId / projectionId) and live model output guessed or omitted
  // them. Resolve the REAL ids from the current state here — model-supplied
  // ids are advisory at most and must never be trusted.
  if (!requirement.projectionId) throw new ControlInputError('a confirmed projection is required before forecasting');
  const record = await commitCommanderForecast(context.userId, {
    taskRunId: task.id,
    requirementId: requirement.id,
    projectionId: requirement.projectionId,
    candidates: proposal.candidates,
    allowedToolNames: context.allowedToolNames,
    ...(context.workspaceId || task.workspaceId
      ? { workspaceId: context.workspaceId || task.workspaceId }
      : {}),
    taskText: requirement.goalText,
    constraints: proposal.constraints,
    acceptanceCriteria: proposal.acceptanceCriteria || requirement.rHat?.acceptanceSignals || [],
  });
  const selectedCandidateId = record.forecast.selectedCandidateId;
  if (!selectedCandidateId) throw new ControlInputError('Forecast selected candidate is missing');
  return {
    result: {
      ok: true,
      status: 'forecast_committed',
      taskId: task.id,
      requirementId: requirement.id,
      projectionId: requirement.projectionId,
      forecastId: record.id,
      selectedCandidateId,
    },
    state,
  };
}

async function finish(
  context: KstarControlHostContext,
  state: KstarConversationTaskStateRecord,
  result?: KstarResultProposal,
): Promise<{ result: KstarControlResult; state: KstarConversationTaskStateRecord }> {
  const { task, requirement } = await currentRecords(context, state);
  if (!task || !requirement) throw new ControlInputError('an active Task and Requirement are required');
  const now = nowIso();
  const producedFiles = result?.producedFiles || [];
  const acceptanceEvidence = result?.acceptanceEvidence || [];
  // R04/C2：completed 是验收断言，没有验收依据只能记 unknown（unknown≠成功）；
  // 负向终态（failed/cancelled/timed_out）是确定拒绝，不需要证据。
  // 模型自己的收口校准说“有信号未达成”时，也不能记 completed。
  let finalStatus = result?.finalStatus === 'completed' && producedFiles.length === 0 && acceptanceEvidence.length === 0
    ? undefined
    : result?.finalStatus;
  if (finalStatus === 'completed' && result?.forecastCheck?.verdict === 'not_met') finalStatus = 'waiting_confirmation';
  if (result?.closeReason === 'auto_close_quiet' && !finalStatus
    && producedFiles.length === 0 && acceptanceEvidence.length === 0 && !(result?.evidenceItems?.length)) {
    finalStatus = 'waiting_confirmation';
  }
  if (result?.finalStatus === 'completed' && !finalStatus) {
    log.info('kstar.finish completed claim without acceptance basis recorded as unknown', {
      cid: maskId(context.conversationId),
      requirement: maskId(requirement.id),
    });
  }
  const completionEvidence: KstarCompletionEvidence = {
    producedFiles,
    acceptanceEvidence,
    ...(result?.evidenceItems?.length ? { evidenceItems: result.evidenceItems } : {}),
    ...(result?.forecastCheck ? { forecastCheck: result.forecastCheck } : {}),
    ...(finalStatus ? { finalStatus } : {}),
    ...(result?.finalText ? { finalText: result.finalText } : {}),
    ...(result?.closeReason ? { closeReason: result.closeReason } : {}),
  };
  await replaceKstarRequirement(context.userId, {
    ...requirement,
    status: 'waiting_review',
    completionEvidence,
    closeReason: kstarRequirementCloseReason(result?.closeReason) ?? 'user_complete',
    updatedAt: now,
  });
  await replaceKstarTask(context.userId, {
    ...task,
    status: 'closing',
    // 任务级 closeReason 是枚举；自由文本原因留在 completionEvidence。
    closeReason: kstarRequirementCloseReason(result?.closeReason) ?? 'user_complete',
    updatedAt: now,
  });
  state = {
    ...state,
    requirementJustClosed: requirement.id,
    taskComplete: true,
    pendingAutoCloseAt: undefined,
    updatedAt: now,
  };
  await replaceConversationTaskState(context.userId, state);
  return {
    result: { ok: true, status: 'finished', taskId: task.id, requirementId: requirement.id },
    state,
  };
}

async function abandon(
  context: KstarControlHostContext,
  state: KstarConversationTaskStateRecord,
  result?: KstarResultProposal,
): Promise<{ result: KstarControlResult; state: KstarConversationTaskStateRecord }> {
  const { task, requirement } = await currentRecords(context, state);
  if (!task) throw new ControlInputError('an active Task is required');
  const now = nowIso();
  if (requirement) {
    const completionEvidence: KstarCompletionEvidence = {
      producedFiles: [],
      acceptanceEvidence: [],
      ...(result?.closeReason ? { closeReason: result.closeReason } : { closeReason: 'aborted' }),
    };
    assertKstarTransition('requirement', requirement.status, 'abandoned');
    await replaceKstarRequirement(context.userId, {
      ...requirement,
      status: 'abandoned',
      completionEvidence,
      closeReason: 'aborted',
      updatedAt: now,
    });
  }
  assertKstarTransition('task', task.status, 'abandoned');
  await replaceKstarTask(context.userId, {
    ...task,
    status: 'abandoned',
    closeReason: 'aborted',
    currentRequirementId: undefined,
    updatedAt: now,
  });
  state = {
    ...state,
    currentTaskId: undefined,
    currentRequirementId: undefined,
    requirementJustClosed: undefined,
    taskComplete: false,
    updatedAt: now,
  };
  await replaceConversationTaskState(context.userId, state);
  // 放弃是一个终态，但只有已经形成复盘的 requirement 才有可评估的演进信号；
  // 没有复盘时由后续补收口/夜间任务处理，不在 abandon 里凭空造卡片。
  if (requirement) {
    try {
      const { readKstarReview } = await import('./review-service');
      let hasReview = false;
      for (const episodeId of requirement.episodeIds || []) {
        if (await readKstarReview(context.userId, episodeId).catch(() => null)) {
          hasReview = true;
          break;
        }
      }
      if (hasReview) {
        const { notifyRequirementSettled } = await import('./evolution-card');
        await notifyRequirementSettled(context.userId, requirement.id, 'requirement_abandoned');
        const { scheduleKstarEvolution } = await import('./evolution-evaluate');
        scheduleKstarEvolution(context.userId, requirement.id, 'requirement_abandoned');
      }
    } catch (error) {
      log.warn('kstar evolution settle on abandon degraded', {
        userId: context.userId,
        requirementId: requirement.id,
        error: (error as Error).message,
      });
    }
  }
  return {
    result: {
      ok: true,
      status: 'abandoned',
      taskId: task.id,
      ...(requirement ? { requirementId: requirement.id } : {}),
    },
    state,
  };
}

async function persistReceipt(
  context: KstarControlHostContext,
  state: KstarConversationTaskStateRecord,
  input: KstarControlInput,
  hash: string,
  result: KstarControlResult,
): Promise<void> {
  const latest = await readConversationTaskState(context.userId, context.conversationId) || state;
  const receipt: KstarControlReceipt = {
    idempotencyKey: input.idempotencyKey,
    inputHash: hash,
    operation: input.operation,
    actor: 'commander',
    conversationId: context.conversationId,
    ...(result.ok && result.taskId ? { taskId: result.taskId } : {}),
    ...(result.ok && result.requirementId ? { requirementId: result.requirementId } : {}),
    ...('projectionId' in result && result.projectionId ? { projectionId: result.projectionId } : {}),
    ...('forecastId' in result && result.forecastId ? { forecastId: result.forecastId } : {}),
    status: result.ok ? 'ok' : 'failed',
    result,
    createdAt: nowIso(),
  };
  await replaceConversationTaskState(context.userId, {
    ...latest,
    controlReceipts: [...(latest.controlReceipts || []), receipt].slice(-MAX_RECEIPTS),
    updatedAt: nowIso(),
  });
}

function replayResult(receipt: KstarControlReceipt, hash: string): KstarControlResult {
  if (receipt.inputHash !== hash) return invalid('idempotencyKey was already used for different input');
  if (!receipt.result.ok) return receipt.result;
  return { ...receipt.result, replayed: true };
}

function mapError(error: unknown): Extract<KstarControlResult, { ok: false }> {
  if (error instanceof ControlInputError) return invalid(error.message);
  if (error instanceof KstarInvalidTransitionError) return invalid(error.message);
  const code = (error as { code?: unknown })?.code;
  if (
    code === 'kstar_projection_not_confirmed'
    || code === 'kstar_invalid_candidate'
    || code === 'kstar_unavailable_tool'
    || code === 'kstar_invalid_rule_ref'
    || code === 'kstar_persistence_failed'
  ) {
    return publicError(code, (error as Error)?.message || code);
  }
  return publicError('kstar_persistence_failed', 'KStar control persistence failed');
}

export async function executeKstarControl(
  context: KstarControlHostContext,
  rawInput: unknown,
): Promise<KstarControlResult> {
  let operation: KstarControlOperation | 'invalid' = 'invalid';
  let parsedInput: KstarControlInput | undefined;
  let parsedHash = '';
  try {
    assertContext(context);
    const input = normalizeInput(rawInput);
    operation = input.operation;
    const hash = inputHash(input);
    parsedInput = input;
    parsedHash = hash;
    let state = await readConversationTaskState(context.userId, context.conversationId);
    if (!state) state = createInitialConversationTaskState(context.userId, context.conversationId);
    const existing = state.controlReceipts?.find((receipt) => receipt.idempotencyKey === input.idempotencyKey);
    if (existing) {
      const replayed = replayResult(existing, hash);
      log.info('kstar.control', {
        operation,
        result: replayed.ok ? 'ok' : 'rejected',
        cid: maskId(context.conversationId),
        task: maskId(existing.taskId),
      });
      return replayed;
    }

    let committed: { result: KstarControlResult; state: KstarConversationTaskStateRecord };
    if (input.operation === 'upsert_state') {
      committed = await upsertState(
        context,
        state,
        input as KstarControlInput & { task: KstarTaskMutation; requirement: KstarRequirementMutation },
      );
    } else if (input.operation === 'request_projection') {
      committed = await requestProjection(context, state, input.projection!);
    } else if (input.operation === 'commit_forecast') {
      committed = await commitForecast(context, state, input.forecast!);
    } else if (input.operation === 'finish') {
      committed = await finish(context, state, input.result);
    } else {
      committed = await abandon(context, state, input.result);
    }
    if (!committed.result.ok) return committed.result;
    await persistReceipt(context, committed.state, input, hash, committed.result);
    log.info('kstar.control', {
      operation,
      result: 'ok',
      cid: maskId(context.conversationId),
      task: maskId(committed.result.taskId),
    });
    return committed.result;
  } catch (error) {
    const result = mapError(error);
    if (parsedInput && parsedHash && safeId(context?.userId) && safeId(context?.conversationId)) {
      await persistReceipt(context, await readConversationTaskState(context.userId, context.conversationId) || createInitialConversationTaskState(context.userId, context.conversationId), parsedInput, parsedHash, result).catch(() => undefined);
      await recordKstarFailure(context.userId, {
        stage: 'control_receipt', errorCode: result.code,
        errorMessage: result.message, operationKey: parsedInput.idempotencyKey, conversationId: context.conversationId,
      }).catch(() => undefined);
    }
    log.info('kstar.control', {
      operation,
      result: result.code === 'kstar_persistence_failed' ? 'failed' : 'rejected',
      cid: maskId(context?.conversationId),
      task: '',
    });
    return result;
  }
}
