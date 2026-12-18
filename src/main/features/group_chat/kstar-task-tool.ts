/**
 * 组聊任务分量的模型自判工具。
 *
 * 任务分量判定属于主回复：模型在自己的思考里决定「轻量问答 / 新任务 /
 * 延续当前任务」，需要开/关任务时调用本工具，宿主经 executeKstarControl
 * 执行（代码闸全保留），结果作为工具回执进入同一回合的上下文。
 */
import type { TaskReviewReason } from '../../../shared/task-review';
import type { AgentTool, ToolResult } from '#core-agent';
import { executeKstarControl } from '../kstar/control-service';
import { readContextProjection } from '../recall/context-projection';
import { readTaskRuleDigest } from '../cognition/ontology-md/task-rule-digest';
import { readConversationTaskState, readKstarRequirement, recordKstarRoutingDecision } from '../kstar/requirement-store';
import { readKstarTaskLifecycle } from '../kstar/lifecycle-adapter';
import { readKnowledgeRecord } from '../cognition/knowledge-service';
import { listActionSnapshots } from '../kstar/action-snapshot';
import { groupRunSessionId } from '../kstar/episode-builder';
import type { KstarEvidenceItem, KstarForecastCheck, KstarForecastCheckItem } from '../kstar/requirement-types';
import { findConversationMessageById } from '../recall/conversation-message-lookup';
import { sessionLock } from '../../util/locks';
import { hasMissingOutputValue } from '../produced_files';
import { safeId } from '../../storage';

/** Host-owned actor execution and its ordered real source members. Model
 * arguments never select a member; the latest admitted FIFO member owns each
 * operation. Saved text is re-read through the owning uid/cid transcript. */
export interface KstarTaskSource {
  uid: string;
  cid: string;
  actorId: string;
  turnId: string;
  runId?: string;
  messages: ReadonlyArray<{ messageId: string; turnId: string }>;
}

export interface KstarTaskToolInput {
  uid: string;
  cid: string;
  /** Fixed host source for callers without in-turn steer. Never model input. */
  sourceMessageId?: string;
  sourceMessageText?: string;
  runId?: string;
  actorId?: string;
  turnId?: string;
  /** Live host ledger; undefined means the actor execution is no longer valid. */
  resolveSource?: () => KstarTaskSource | undefined;
  workspaceId?: string;
  /** 任务开后回填本回合的任务运行溯源（bus 注入，避免反向依赖）。 */
  onOpened?: (provenance: {
    taskId?: string;
    requirementId?: string;
    projectionId?: string;
  }) => void;
  /** 测试接缝：替换控制执行器；生产默认走 executeKstarControl。 */
  executeControl?: typeof executeKstarControl;
  /** 回合开始时是否已有未结任务；由 bus 读取生命周期后传入。 */
  taskOpen?: boolean;
  /** Host-only checks. The model cannot attest to its own deliverables. */
  hasIncompleteOutputs?: () => boolean | Promise<boolean | 'unverified_output' | 'incomplete_output'>;
  onReviewRequired?: (reason: TaskReviewReason) => void | Promise<void>;
}

function alreadyClosedResult(): ToolResult {
  return {
    isError: false,
    workPhase: false,
    content: JSON.stringify({
      ok: true,
      action: 'finish',
      already_closed: true,
      note: 'No open tracked task remained; it may already have been closed by the host. This call did not close it.',
    }),
    finalizeWithPrompt: [
      'KSTAR finish found no open tracked task: it was already closed before this call.',
      'This call did not close it; do not claim it did. In the final reply, state that the task was already closed, then deliver the complete result the user needs.',
    ].join(' '),
  };
}

function alreadyClosedAbandonResult(): ToolResult {
  return {
    isError: false,
    workPhase: false,
    content: JSON.stringify({
      ok: true,
      action: 'abandon',
      already_closed: true,
      note: 'No open tracked task remained; it may already have been closed or abandoned. This call did not close it.',
    }),
    finalizeWithPrompt: [
      'KSTAR abandon found no open tracked task: it was already closed or abandoned before this call.',
      'This call did not close it; do not claim it did. In the final reply, state that no tracked task remained open.',
    ].join(' '),
  };
}

function finishFailedResult(message: string): ToolResult {
  return {
    isError: false,
    // The turn's loop is closed for a failure report; the task remains open
    // across turns, where the next turn's initial taskOpen re-enters work phase.
    workPhase: false,
    content: JSON.stringify({ ok: false, action: 'finish', code: 'finish_failed', message, task_state: 'open' }),
    finalizeWithPrompt: [
      'KSTAR finish failed and the tracked task is still open. Do not claim it is closed.',
      'In the final reply, state that closing failed, give the reason, tell the user the task remains open, and deliver any completed result that is already verified.',
    ].join(' '),
  };
}

function isAlreadyClosedMessage(message: string): boolean {
  return /active Task and Requirement|no open/i.test(message);
}

/** 目标本身要求一个可验证的写动作（删除/创建/修改/转 SKILL 等）。 */
const WRITE_GOAL_RE = /(删除|删掉|移除|创建|新建|建立|修改|改写|更新|写入|保存|编写|撰写|写.*(?:周报|报告|文档|文件|代码|表格|PPT|PDF|图片|数据|内容|产物)|生成.*(?:文件|文档|报告|表格|PPT|PDF|图片|代码|产物)|产出.*(?:文件|文档|报告|表格|PPT|PDF|图片|代码|产物)|导出|落盘|转换|迁移|重命名|归档|安装|卸载|改成|改为|转为|转成)/i;
/** 证据里出现正向写回执或产物文件路径。 */
const WRITE_EVIDENCE_RE = /(已写入|已删除|已创建|已修改|已更新|已生成|已落盘|已导出|已转换|已归档|已保存|File written|written to|applied|updated|deleted|created|saved)/i;
const WRITE_FILE_EVIDENCE_RE = /(?:^|\s)(?:\/|[A-Za-z]:\\)[^\s]+\.(?:md|markdown|pdf|docx|pptx|xlsx|csv|txt|json|html?)(?:\s|$)/i;
/** 证据自己承认“没有改”。 */
const NEGATIVE_WRITE_EVIDENCE_RE = /(未产生任何.*写入|未调用.*(?:create|edit)|未修改|没有改|未变更|未删除|未创建|not modified|no writes?|nothing was changed)/i;

function finishNeedsConfirmation(goal: string, evidence: readonly string[]): boolean {
  // 无证据已经走 unverified，不重复标记；只有“有证据但没有写动作”才转等待确认。
  if (!evidence.length || !WRITE_GOAL_RE.test(goal)) return false;
  const positive = evidence.some((row) => /^artifact\s*[:：]/i.test(row)
    || WRITE_EVIDENCE_RE.test(row) || WRITE_FILE_EVIDENCE_RE.test(row));
  const negative = evidence.some((row) => NEGATIVE_WRITE_EVIDENCE_RE.test(row));
  return !positive || negative;
}

const EVIDENCE_PREFIX_RE = /^(artifact|reply_excerpt|check)\s*[:：]\s*/i;
function classifyEvidenceItem(text: string): KstarEvidenceItem {
  const prefixed = text.match(EVIDENCE_PREFIX_RE);
  if (prefixed) return { kind: prefixed[1].toLowerCase() as KstarEvidenceItem['kind'], text: text.slice(prefixed[0].length).trim() };
  if (WRITE_FILE_EVIDENCE_RE.test(text) || WRITE_EVIDENCE_RE.test(text)) return { kind: 'artifact', text };
  if (/(测试|检查|校验|构建|test|check|build).*(通过|passed|succeeded|ok)/i.test(text)) return { kind: 'check', text };
  return { kind: 'general', text };
}

/** 行动前预测冻在 run 级快照里；收口要求模型逐条回显验收信号。 */
async function forecastSignals(uid: string, runId?: string, actor?: { cid: string; actorId: string; turnId: string }): Promise<{ signals: string[]; ids: string[]; ownershipUnverified?: true }> {
  if (!runId) return { signals: [], ids: [] };
  try {
    const all = await listActionSnapshots(uid, groupRunSessionId(runId));
    let snapshots = all;
    if (actor && actor.cid && actor.actorId) {
      const ownRequestId = `${actor.cid}:${runId}:${actor.actorId}`;
      const legacyRequestId = `${actor.cid}:${runId}`;
      const own = all.filter((row) => row.instance && row.instance.requestId === ownRequestId);
      // Legacy run-wide request ids were written by the Commander path.
      // They are usable only with its exact host-owned actor turn, never by
      // another actor or from a legacy row lacking that turn proof.
      const legacy = actor.actorId === 'commander' && actor.turnId
        ? all.filter(row => row.instance?.requestId === legacyRequestId && row.knowledgePin?.turnId === actor.turnId)
        : [];
      snapshots = own.length ? own : legacy;
      if (!snapshots.length && all.length) return { signals: [], ids: [], ownershipUnverified: true };
    }
    const signals = [...new Set(snapshots.flatMap((snapshot) => snapshot.rHat.acceptanceSignals))].filter(Boolean);
    const summaries = [...new Set(snapshots.map((snapshot) => snapshot.rHat.summary).filter(Boolean))];
    return { signals: (signals.length ? signals : summaries).slice(0, 24), ids: snapshots.map((snapshot) => snapshot.id) };
  } catch {
    return { signals: [], ids: [], ownershipUnverified: true };
  }
}

function normalizeForecastSignal(text: unknown): string {
  return String(text ?? '').replace(/[「」“”"'‘’]/g, '').replace(/\s+/g, ' ').trim();
}

function parseForecastCheck(raw: unknown, expected: string[]): { check?: KstarForecastCheck; missing?: boolean; invalid?: string } {
  if (!expected.length) return {};
  if (raw === undefined) return { missing: true };
  if (!Array.isArray(raw) || !raw.length) return { invalid: 'forecast_check must be a non-empty array covering every frozen acceptance signal.' };
  const entries: Record<string, unknown>[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { invalid: 'forecast_check entries must be objects.' };
    entries.push(entry as Record<string, unknown>);
  }
  const expectedText = expected.map((signal) => `「${signal}」`).join('、');
  const items: KstarForecastCheckItem[] = [];
  const seen = new Set<string>();
  const positional = entries.every((row) => !String(row.signal ?? '').trim());
  if (positional) {
    if (entries.length !== expected.length) {
      return { invalid: `forecast_check has ${entries.length} verdict(s) but the frozen forecast has ${expected.length} signal(s): ${expectedText}.` };
    }
    for (let index = 0; index < entries.length; index += 1) {
      const verdict = String(entries[index].verdict ?? '');
      if (!['met', 'not_met', 'unknown'].includes(verdict)) {
        return { invalid: `forecast_check for 「${expected[index]}」 needs verdict met | not_met | unknown.` };
      }
      const rawEvidence = entries[index].evidence;
      const evidence = typeof rawEvidence === 'string' ? rawEvidence.replace(/\s+/g, ' ').trim().slice(0, 1_000) : '';
      items.push({
        signal: expected[index],
        verdict: verdict as KstarForecastCheckItem['verdict'],
        ...(evidence ? { evidence } : {}),
      });
    }
  } else {
    const byNormalized = new Map(expected.map((signal) => [normalizeForecastSignal(signal), signal]));
    for (const row of entries) {
      const signalText = String(row.signal ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
      if (!signalText) return { invalid: 'forecast_check mixes ordered and signal-named entries; use one form.' };
      const signal = byNormalized.get(normalizeForecastSignal(signalText));
      if (!signal) return { invalid: `forecast_check signal 「${signalText}」 was not in the frozen forecast. Use exactly: ${expectedText}.` };
      if (seen.has(signal)) return { invalid: `forecast_check repeats signal 「${signal}」.` };
      seen.add(signal);
      const verdict = String(row.verdict ?? '');
      if (!['met', 'not_met', 'unknown'].includes(verdict)) {
        return { invalid: `forecast_check for 「${signal}」 needs verdict met | not_met | unknown.` };
      }
      const rawEvidence = row.evidence;
      const evidence = typeof rawEvidence === 'string' ? rawEvidence.replace(/\s+/g, ' ').trim().slice(0, 1_000) : '';
      items.push({
        signal,
        verdict: verdict as KstarForecastCheckItem['verdict'],
        ...(evidence ? { evidence } : {}),
      });
    }
    const missing = expected.filter((signal) => !seen.has(signal));
    if (missing.length) return { invalid: `forecast_check is missing: ${missing.map((signal) => `「${signal}」`).join('、')}.` };
  }
  const verdict = items.every((item) => item.verdict === 'met') ? 'met'
    : items.some((item) => item.verdict === 'not_met') ? 'not_met'
      : items.every((item) => item.verdict === 'unknown') ? 'unknown' : 'partial';
  return { check: { verdict, items } };
}

function forecastFinalizeNotes(check: KstarForecastCheck): string[] {
  const rows = check.items.map((item) => `「${item.signal}」=${item.verdict}`).join('；');
  const notes = [`Forecast check: ${rows}.`];
  if (check.verdict === 'not_met') {
    const missed = check.items.filter((item) => item.verdict === 'not_met').map((item) => `「${item.signal}」`);
    notes.push(`Your own forecast check marks ${missed.join('、')} as NOT MET. In the final reply, state this plainly and do not claim the task fully achieved it.`);
  } else if (check.verdict === 'unknown' || check.verdict === 'partial') {
    const unverified = check.items.filter((item) => item.verdict === 'unknown').map((item) => `「${item.signal}」`);
    notes.push(`These forecast signals remain UNVERIFIED: ${unverified.join('、')}. Say so in the final reply instead of implying they passed.`);
  }
  return notes;
}

interface OpenRequirement {
  requirementId: string;
  goalText: string;
}

async function openRequirementOf(uid: string, cid: string): Promise<OpenRequirement | undefined> {
  const lifecycle = await readKstarTaskLifecycle(uid, cid);
  return lifecycle.requirement && lifecycle.requirement.status === 'open'
    ? { requirementId: lifecycle.requirement.id, goalText: lifecycle.requirement.goalText }
    : undefined;
}

async function projectedAssetTitles(uid: string, projectionId: string | undefined): Promise<string[]> {
  if (!projectionId) return [];
  try {
    const projection = await readContextProjection(uid, projectionId);
    const titles: string[] = [];
    for (const assetId of projection.assetIds.slice(0, 8)) {
      const asset = await readKnowledgeRecord(uid, assetId).catch(() => null);
      if (asset) titles.push(String(asset.title || asset.id));
    }
    return titles;
  } catch {
    return [];
  }
}

export function buildKstarTaskTool(input: KstarTaskToolInput): AgentTool {
  const { uid, cid } = input;
  const runControl = input.executeControl ?? executeKstarControl;
  // Capture scope, not source authority: the host source is resolved afresh
  // before any state read, supersede, control mutation or routing audit.
  const projectedReviews = new Set<string>();
  async function projectReview(requirementId: string, reason: TaskReviewReason) {
    if (!input.onReviewRequired || projectedReviews.has(requirementId)) return;
    await input.onReviewRequired(reason);
    projectedReviews.add(requirementId);
  }
  const fixedSource: KstarTaskSource | undefined = input.actorId && input.turnId && input.sourceMessageId ? {
    uid, cid, actorId: input.actorId, turnId: input.turnId, runId: input.runId,
    messages: [{ messageId: input.sourceMessageId, turnId: input.turnId }],
  } : undefined;
  return {
    name: 'kstar_task',
    workPhase: input.taskOpen === true,
    description: [
      'Declare the KStar tracking decision for the current user message, as the first thing you do — the decision itself happens in your own thinking.',
      'Call action "open" (with a one-line goal) when this turn must deliver a verifiable/persistent result: research, reports, code changes, durable deliverables. Do not open for transient answers, greetings, quick questions or small talk.',
      'Call action "finish" as the LAST work action, BEFORE you write the final reply, when the open tracked task is done. Any text you stream before finish returns is working trace, not the delivered reply. While the task is open, keep assistant text to short progress notes: the host stops a long premature answer, so do not write the deliverable before finish.',
      'Call action "abandon" (with a short reason) only when the tracked task is being dropped without a new task — user changed their mind, cancelled, or the goal is no longer relevant. Abandon closes the task as abandoned; never use finish to claim completion for dropped work.',
      'For "finish", cite acceptance evidence in "evidence". Prefix each item with its form when possible: "artifact:" for a produced file/write receipt, "reply_excerpt:" for a locatable fragment of the final reply (section title + key sentence), "check:" for a passed check. Without evidence the task closes as UNVERIFIED (not completed) and awaits user review.',
      'If a forecast was frozen this run, report a closing calibration in "forecast_check": one entry per frozen acceptance signal, giving verdict met | not_met | unknown and optional evidence. Entries may omit "signal" and follow the frozen signal order; the host fills in the signal text. A missing or malformed check closes the task UNVERIFIED (not completed) and waits for user review.',
      'If the goal requires a write (delete/create/edit/convert/SKILL) and the evidence only proves investigation or says nothing was changed, finish records waiting_confirmation, not completed; the final reply must ask the user to confirm and must not claim the change was made.',
      'After finish returns, the host opens one tool-free delivery round: write the complete final reply there, standing on its own — never refer to earlier notes as "above". The host rejects a closing-only reply when substantial working text preceded finish, so restate the deliverable itself.',
      'If finish returns a failure, the tracked task remains open (persistence failures are retried inside the tool): say closing failed and the task remains open — never claim it is closed. If finish finds no open task, it was already closed: say so; do not claim this call closed it.',
      'Do NOT call it to CONTINUE an open task (just do the work); a continuing topic is not a new result.',
      'Opening a new task automatically supersedes any older open one. The result reports the task/requirement/projection ids and the projected asset titles for this same turn.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['open', 'finish', 'abandon'],
          description: '"open" starts a new tracked task; "finish" closes the open one; "abandon" drops the open one without claiming completion.',
        },
        goal: {
          type: 'string',
          description: 'Required for "open". One-line goal taken from the user\'s words.',
        },
        reason: {
          type: 'string',
          description: 'Required for "finish" and "abandon". Why the tracked task is done, or why it is being dropped.',
        },
        evidence: {
          type: 'array',
          items: { type: 'string' },
          description: 'For "finish": acceptance evidence. Prefix with artifact: / reply_excerpt: / check: to declare its form; unprefixed strings are classified by the host. Empty means the close is unverified.',
        },
        forecast_check: {
          type: 'array',
          maxItems: 24,
          items: {
            type: 'object',
            properties: {
              signal: { type: 'string', maxLength: 300 },
              verdict: { type: 'string', enum: ['met', 'not_met', 'unknown'] },
              evidence: { type: 'string', maxLength: 1000 },
            },
            required: ['verdict'],
            additionalProperties: false,
          },
          description: 'For "finish": one verdict per frozen acceptance signal, in frozen order. Signal text is optional. Missing or invalid calibration closes unverified instead of blocking.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    } as AgentTool['inputSchema'],
    async execute(raw: Record<string, unknown>) {
      const action = String(raw?.action || '');
      if (action !== 'open' && action !== 'finish' && action !== 'abandon') {
        return { content: '[E_KSTAR_TASK_INVALID] action must be "open", "finish" or "abandon".', isError: true };
      }
      // Serialize the entire read/supersede/create/project sequence, including
      // across rebuilt tools. Never retarget queued calls to a newer steer.
      let queued: KstarTaskSource | undefined;
      try { queued = input.resolveSource ? input.resolveSource() : fixedSource; }
      catch { return { content: '[E_KSTAR_TASK_SOURCE] Source is no longer available.', isError: true }; }
      const queuedMember = queued?.messages.at(-1);
      const release = await sessionLock(JSON.stringify(['kstar-task', uid, cid])).acquire();
      const sourceChanged = new Error('The host actor turn or source changed during this operation.');
      const committedControls: Array<{
        idempotencyKey: string;
        result: Extract<Awaited<ReturnType<typeof executeKstarControl>>, { ok: true }>;
      }> = [];
      let pendingReviewId: string | undefined;
      let checkLiveSource: (() => void) | undefined;
      try {
        const source = input.resolveSource ? input.resolveSource() : fixedSource;
        const member = source?.messages.at(-1);
        if (!source || member?.messageId !== queuedMember?.messageId || member?.turnId !== queuedMember?.turnId || source.uid !== uid || source.cid !== cid
          || source.actorId !== input.actorId || source.turnId !== input.turnId
          || source.runId !== input.runId
          || !safeId(uid) || !safeId(cid) || !safeId(source.actorId) || !safeId(source.turnId)
          || !member || !safeId(member.messageId) || !safeId(member.turnId)) {
          return { content: '[E_KSTAR_TASK_SOURCE] No current host-owned user source; leave pending work for its queued actor turn.', isError: true };
        }
        // This authority is live across every await, not just the transcript
        // lookup. A previously started control may commit after Stop; do not
        // start the next control/audit using its now-revoked host context.
        const assertCurrentSource = () => {
          const current = input.resolveSource ? input.resolveSource() : fixedSource;
          if (!current || current.uid !== uid || current.cid !== cid
            || current.actorId !== source.actorId || current.turnId !== source.turnId
            || current.runId !== source.runId
            || current.messages.at(-1)?.messageId !== member.messageId
            || current.messages.at(-1)?.turnId !== member.turnId) throw sourceChanged;
        };
        checkLiveSource = assertCurrentSource;
        assertCurrentSource();
        const saved = await findConversationMessageById(uid, cid, member.messageId);
        if (!saved || saved.deleted_at || saved.from !== 'user' || saved.dispatch
          || !Array.isArray(saved.to) || !saved.to.includes(source.actorId)
          || typeof saved.text !== 'string' || !saved.text.trim()) {
          return { content: '[E_KSTAR_TASK_SOURCE] The owning persisted user message is missing, deleted or foreign.', isError: true };
        }
        assertCurrentSource();
        const sourceMessageId = saved.id;
        const messageKey = sourceMessageId;
        const hostContext = {
          userId: uid, conversationId: cid, sourceMessageId,
          sourceMessageText: saved.text,
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          allowedToolNames: new Set(['kstar_task']),
        };
        const runScopedControl = async (proposal: { operation: string; idempotencyKey: string; [key: string]: unknown }) => {
          assertCurrentSource();
          // Rejections are checked by the outer catch too, preserving their
          // actual cause instead of replacing it with the revocation marker.
          const result = await runControl(hostContext, proposal);
          // Preserve confirmed durable effects in the stale-scope response.
          // This is a receipt, not a rollback or a claim of task completion.
          if (result.ok === true) committedControls.push({ idempotencyKey: proposal.idempotencyKey, result });
          assertCurrentSource();
          return result;
        };
        const state = await readConversationTaskState(uid, cid);
        assertCurrentSource();
        const decisionsForMessage = (state?.routingDecisions || [])
          .filter((decision) => decision.sourceMessageId === sourceMessageId);
        const prefix = `kstar-task-${cid}:${messageKey}:`;
        const receipts = state?.controlReceipts?.filter(row => row.status === 'ok' && row.conversationId === cid) ?? [];
        const priorOpen = receipts.find(row => row.idempotencyKey === prefix + 'open');
        const priorClose = receipts.find(row => ['finish', 'finish-retry', 'abandon'].some(op => row.idempotencyKey === prefix + op));
        // Recover a crash between the durable finish and its separate UI
        // projection. Only the original source's current receipt may do this.
        if (action === 'finish' && priorClose?.operation === 'finish' && priorClose.requirementId
          && priorClose.requirementId === state?.currentRequirementId && input.onReviewRequired) {
          const closed = await readKstarRequirement(uid, priorClose.requirementId);
          assertCurrentSource();
          if (closed?.conversationId === cid && closed.taskId === priorClose.taskId && closed.status === 'waiting_review'
            && (closed.completionEvidence?.finalStatus === 'waiting_confirmation'
              || (!closed.completionEvidence?.finalStatus && !closed.completionEvidence?.acceptanceEvidence.length))) {
            pendingReviewId = priorClose.requirementId;
            // Pre-versioned closures carry no reason. Do not turn a replay of
            // an acknowledged legacy finding into a new missing-evidence alert.
            await projectReview(priorClose.requirementId, closed.completionEvidence?.reviewReason ?? 'legacy');
            assertCurrentSource();
          }
        }
        // An old source must never supersede or close the newer current task.
        if (priorClose || decisionsForMessage.some(d => d.kind === 'model_tool_finish' || d.kind === 'model_tool_abandon')
          || (priorOpen && (state?.taskComplete || priorOpen.requirementId !== state?.currentRequirementId))) {
          if (action === 'open') return { content: '[E_KSTAR_TASK_CLOSED] This source already has a closed or superseded task.', isError: true };
          return action === 'abandon' ? alreadyClosedAbandonResult() : alreadyClosedResult();
        }
        if (action === 'open') {
          const goal = String(raw?.goal || '').replace(/\s+/g, ' ').trim().slice(0, 4_000);
          if (!goal) {
            return { content: '[E_KSTAR_TASK_INVALID] "open" requires a one-line goal.', isError: true };
          }
          const alreadyOpened = !!priorOpen || decisionsForMessage.some((decision) => decision.kind === 'model_tool_open');
          if (!alreadyOpened) {
            const open = await openRequirementOf(uid, cid);
            assertCurrentSource();
            if (open) {
              const superseded = await runScopedControl({
                operation: 'finish',
                idempotencyKey: `kstar-task-${cid}:${messageKey}:supersede`,
                result: {
                  finalStatus: 'cancelled',
                  finalText: goal,
                  producedFiles: [],
                  acceptanceEvidence: [],
                  closeReason: 'user moved to a new task',
                },
              });
              if (superseded.ok === false) return finishFailedResult(superseded.message);
            }
            assertCurrentSource();
            await recordKstarRoutingDecision(uid, cid, {
              at: new Date().toISOString(),
              kind: 'model_tool_open',
              isTask: true,
              continuation: false,
              reason: 'kstar_task open by the model in-turn',
              sourceMessageId,
            });
            assertCurrentSource();
          }
          const created = await runScopedControl({
            operation: 'upsert_state',
            idempotencyKey: `kstar-task-${cid}:${messageKey}:open`,
            task: { operation: 'create', title: goal.slice(0, 200) },
            requirement: { operation: 'create', goalText: goal },
          });
          if (created.ok !== true) {
            return {
              content: JSON.stringify({
                ok: false, action, code: 'E_KSTAR_TASK_REJECTED', message: created.message,
                control_error: created.code, source_revoked: false, committed_controls: committedControls,
              }),
              isError: true,
              // Supersede may have cancelled the previous task before the new
              // one failed; do not leave the runner stuck in a work phase.
              workPhase: false,
            };
          }
          const requirementId = created.requirementId;
          const projection = await runScopedControl({
            operation: 'request_projection',
            idempotencyKey: `kstar-task-${cid}:${messageKey}:open-proj`,
            projection: {
              requirementId,
              purpose: 'review',
              taskText: goal,
            },
          });
          let projectionId = '';
          let projectionStatus = 'rejected';
          if (projection.ok === true && (projection.status === 'projection_confirmed' || projection.status === 'confirmation_required')) {
            projectionId = projection.projectionId;
            projectionStatus = projection.status;
          } else if (projection.ok === false) {
            projectionStatus = `rejected: ${projection.code}`;
          }
          assertCurrentSource();
          input.onOpened?.({
            taskId: created.taskId,
            requirementId,
            ...(projectionId ? { projectionId } : {}),
          });
          assertCurrentSource();
          const ruleDigest = await readTaskRuleDigest(uid, {
            goal,
            receiptRunId: created.taskId,
            context: {
              ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
              taskText: goal,
            },
          }).catch(() => ({ rules: [], complete: false, errorCode: 'rule_digest_failed' }));
          assertCurrentSource();
          const titles = await projectedAssetTitles(uid, projectionId);
          assertCurrentSource();
          return {
            workPhase: true,
            content: JSON.stringify({
              ok: true,
              action: 'open',
              task_id: created.taskId,
              requirement_id: requirementId,
              ...(projectionId ? { projection_id: projectionId, projection_status: projectionStatus } : {}),
              ...(titles.length ? { projected_assets: titles } : {}),
              ...(ruleDigest.rules.length ? { projected_rules: ruleDigest.rules } : {}),
              ...(ruleDigest.rules.length ? { projected_rules_complete: ruleDigest.complete } : {}),
              ...(ruleDigest.errorCode ? { projected_rules_error: ruleDigest.errorCode } : {}),
              ...(ruleDigest.rules.length ? {
                projected_rules_note: 'The rules above apply to this task now. Read their citation before planning; a rule match does not mean the rule was executed.',
              } : {}),
              note: 'Task tracked. The projected assets apply from the next turn; titles above are for your awareness now. Before your first real action, call kstar_forecast once to freeze what you expect (actions, tools, expected result, acceptance signals) — the host compares the actual steps against it.',
            }),
          };
        }
        if (action === 'abandon') {
          const abandonReason = String(raw?.reason || '').replace(/\s+/g, ' ').trim().slice(0, 1_000);
          if (!abandonReason) {
            return { content: '[E_KSTAR_TASK_INVALID] "abandon" requires a short reason.', isError: true };
          }
          const open = await openRequirementOf(uid, cid);
          assertCurrentSource();
          if (!open) return alreadyClosedAbandonResult();
          const abandoned = await runScopedControl({
            operation: 'abandon',
            idempotencyKey: `kstar-task-${cid}:${messageKey}:abandon`,
            result: { closeReason: abandonReason },
          });
          if (abandoned.ok !== true) {
            return {
              content: JSON.stringify({
                ok: false, action, code: 'E_KSTAR_TASK_REJECTED', message: abandoned.message,
                control_error: abandoned.code, source_revoked: false, committed_controls: committedControls,
              }),
              isError: true,
              workPhase: false,
            };
          }
          assertCurrentSource();
          await recordKstarRoutingDecision(uid, cid, {
            at: new Date().toISOString(),
            kind: 'model_tool_abandon',
            isTask: true,
            reason: `kstar_task abandon by the model: ${abandonReason.slice(0, 120)}`,
            sourceMessageId,
          }).catch(() => undefined);
          assertCurrentSource();
          return {
            workPhase: false,
            content: JSON.stringify({
              ok: true,
              action: 'abandon',
              requirement_id: open.requirementId,
              close_reason: 'abandoned',
              note: 'The tracked task was abandoned. It was not completed; no acceptance claim was recorded.',
            }),
            finalizeWithPrompt: [
              'The tracked task was abandoned.',
              'Do not claim it was completed. In the final reply, state that it was abandoned and why, and include any partial result that is already verified.',
            ].join(' '),
          };
        }
        const reason = String(raw?.reason || '').trim().slice(0, 4_000);
        if (!reason) {
          return { content: '[E_KSTAR_TASK_INVALID] "finish" requires a short reason.', isError: true };
        }
        const evidence = (Array.isArray(raw?.evidence) ? raw.evidence : [])
          .map((row: unknown) => String(row ?? '').replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .slice(0, 24)
          .map((row: string) => row.slice(0, 1_000));
        const open = await openRequirementOf(uid, cid);
        assertCurrentSource();
        if (!open) return alreadyClosedResult();
        const forecast = await forecastSignals(uid, source.runId, { cid, actorId: source.actorId, turnId: source.turnId });
        assertCurrentSource();
        const parsedCheck = forecast.ownershipUnverified
          ? { missing: true as const, check: undefined, invalid: undefined }
          : parseForecastCheck(raw?.forecast_check, forecast.signals);
        const calibration: 'not_required' | 'present' | 'missing' | 'invalid' = forecast.ownershipUnverified
          ? 'missing'
          : !forecast.signals.length ? 'not_required'
            : parsedCheck.check ? 'present' : parsedCheck.missing ? 'missing' : 'invalid';
        const forecastCheck = parsedCheck.check;
        const evidenceItems = evidence.map(classifyEvidenceItem);
        const forecastBlocksCompletion = calibration === 'missing' || calibration === 'invalid'
          || forecastCheck?.verdict === 'not_met' || forecastCheck?.verdict === 'unknown';
        const calibrationNote = forecast.ownershipUnverified
          ? 'The frozen forecast ownership could not be verified for this host actor turn. The task closes UNVERIFIED (not completed).'
          : calibration === 'missing'
          ? 'The frozen forecast was not checked: forecast_check was missing, so the task closes UNVERIFIED (not completed).'
          : calibration === 'invalid'
            ? `The frozen forecast check did not match the forecast (${parsedCheck.invalid}). The task closes UNVERIFIED (not completed).`
            : undefined;
        const writeNeedsConfirmation = finishNeedsConfirmation(open.goalText, evidence);
        const hostOutput = await input.hasIncompleteOutputs?.();
        const incompleteOutput = hostOutput || evidence.some(row =>
          hasMissingOutputValue(row.replace(EVIDENCE_PREFIX_RE, '')));
        assertCurrentSource();
        const awaitingConfirmation = incompleteOutput || writeNeedsConfirmation || (evidence.length > 0 && forecastBlocksCompletion);
        const finalStatus = awaitingConfirmation
          ? 'waiting_confirmation' as const
          : evidence.length ? 'completed' as const : undefined;
        const reviewReason: TaskReviewReason | undefined = finalStatus === 'completed' ? undefined
          : hostOutput === 'unverified_output' ? 'unverified_output'
          : incompleteOutput ? 'incomplete_output' : !evidence.length ? 'missing_evidence'
          : writeNeedsConfirmation ? 'unverified_write' : calibrationNote ? 'missing_forecast_check' : 'unmet_forecast';
        const finishResult = {
          ...(reviewReason ? { reviewReason } : {}),
          // 无验收依据不带 completed 断言：收口记 unknown，等用户评审（R04）。
          // 目标要求写动作、证据却没有写回执时同样不能记 completed。
          ...(finalStatus ? { finalStatus } : {}),
          finalText: reason,
          producedFiles: [],
          acceptanceEvidence: evidence,
          ...(evidenceItems.length ? { evidenceItems } : {}),
          ...(forecastCheck ? { forecastCheck } : {}),
          closeReason: 'model_finish',
        };
        let finished = await runScopedControl({
          operation: 'finish',
          idempotencyKey: `kstar-task-${cid}:${messageKey}:finish`,
          result: finishResult,
        });
        if (finished.ok !== true) {
          if (isAlreadyClosedMessage(finished.message)) return alreadyClosedResult();
          // 持久化类失败重试一次；输入类失败重试没有意义，直接如实报告。
          if (finished.code === 'kstar_persistence_failed') {
            finished = await runScopedControl({
              operation: 'finish',
              idempotencyKey: `kstar-task-${cid}:${messageKey}:finish-retry`,
              result: finishResult,
            });
            if (finished.ok !== true && isAlreadyClosedMessage(finished.message)) return alreadyClosedResult();
          }
          if (finished.ok !== true) {
            const failed = finishFailedResult(finished.message);
            return {
              ...failed,
              content: JSON.stringify({ ...JSON.parse(failed.content),
                source_revoked: false, committed_controls: committedControls }),
            };
          }
        }
        // 收尾审计不能把已成功的收口翻成失败；它只记录路由决定。
        assertCurrentSource();
        await recordKstarRoutingDecision(uid, cid, {
          at: new Date().toISOString(),
          kind: 'model_tool_finish',
          isTask: true,
          reason: `kstar_task finish by the model: ${reason.slice(0, 120)}`,
          sourceMessageId,
        }).catch(() => undefined);
        assertCurrentSource();
        if (reviewReason) {
          pendingReviewId = open.requirementId;
          await projectReview(open.requirementId, reviewReason);
          assertCurrentSource();
        }
        const replyExcerpts = evidenceItems.filter((item) => item.kind === 'reply_excerpt').map((item) => item.text);
        return {
          workPhase: false,
          content: JSON.stringify({
            ok: true,
            action: 'finish',
            requirement_id: open.requirementId,
            close_reason: 'model_finish',
            acceptance: awaitingConfirmation
              ? 'waiting_confirmation'
              : evidence.length ? 'evidence_recorded' : 'unverified_pending_review',
            ...(forecastCheck ? { forecast_check: forecastCheck } : {}),
            ...(calibration !== 'not_required' ? { calibration } : {}),
            ...(forecast.signals.length ? { forecast_signals: forecast.signals } : {}),
            ...(calibrationNote ? { calibration_note: calibrationNote } : {}),
            ...(incompleteOutput ? {
              note: 'The deliverable contains missing values and requires user review.',
            } : calibrationNote ? {
              note: `${calibrationNote} It waits for the user to confirm or request more work.`,
            } : forecastCheck && forecastBlocksCompletion ? {
              note: 'One or more frozen forecast signals were marked not met or unverified. The task is NOT marked completed; it waits for the user to confirm or request more work.',
            } : awaitingConfirmation ? {
              note: 'The goal requires a write, but the evidence does not prove the write happened. The task is NOT marked completed; it waits for the user to confirm or request the change.',
            } : evidence.length ? {} : {
              note: 'No acceptance evidence was provided, so the task is NOT marked completed; it awaits user review.',
            }),
          }),
          // The loop closes before the reply: the runner drops every tool for
          // the delivery round and carries this control instruction verbatim.
          finalizeWithPrompt: [
            'KSTAR loop closed. No more tool calls are available.',
            ...(forecastCheck ? forecastFinalizeNotes(forecastCheck) : []),
            ...(incompleteOutput || !evidence.length ? [
              'Explain what remains unverified and ask the user to review it. Do not claim completion.',
            ] : calibrationNote ? [
              'The frozen forecast was not checked at closing (missing or invalid forecast_check). State that the task is UNVERIFIED and awaits user review; do not claim full completion.',
            ] : forecastCheck && forecastBlocksCompletion ? [
              "Because the forecast check is not fully met, state in the final reply that the task is waiting for the user and do not claim full completion.",
            ] : awaitingConfirmation ? [
              "The finish evidence did not prove the goal's write. In the final reply, state that the task is waiting for the user's confirmation and do not claim the change was made.",
            ] : []),
            ...(replyExcerpts.length ? [
              `The final reply must include these acceptance fragments as written: ${replyExcerpts.map((text) => `「${text}」`).join('、')}.`,
            ] : []),
            'Write the final reply to the user now: one complete, self-contained answer that includes the deliverable itself.',
            'Reuse any working notes you already streamed as source material, but restate the full content here.',
            'Text streamed before the close was working trace and is not shown as the reply; never refer to it as "above" or ask the user to look back at it.',
          ].join(' '),
        };
      } catch (error) {
        // A rejected await skips its fulfillment guard. Recheck here for all
        // local rejection paths, without erasing already-confirmed controls or
        // confusing an ordinary persistence error with revoked authority.
        let sourceRevoked = error === sourceChanged;
        if (!sourceRevoked) {
          try { checkLiveSource?.(); } catch { sourceRevoked = true; }
        }
        const operationError = error === sourceChanged ? undefined
          : error instanceof Error ? error.message || 'kstar_task failed' : String(error ?? 'kstar_task failed');
        const failure = {
          ok: false,
          action,
          source_revoked: sourceRevoked,
          ...(operationError ? { operation_error: operationError } : {}),
          committed_controls: committedControls,
          note: 'Previously started controls or audits may already be durable; committed_controls lists only confirmed successful responses. No rollback or additional completion is claimed.',
        };
        if (sourceRevoked) {
          return {
            isError: true,
            content: JSON.stringify({ ...failure, code: 'E_KSTAR_TASK_SOURCE',
              message: 'The host execution or source changed. This call stopped before further work.' }),
          };
        }
        if (pendingReviewId) {
          // The control already committed. A failed display write must not
          // roll it back, mark it unknown, or induce another finish action.
          return {
            workPhase: false,
            content: JSON.stringify({ ok: true, action: 'finish', requirement_id: pendingReviewId,
              acceptance: 'waiting_confirmation', review_projection: 'pending' }),
            finalizeWithPrompt: 'The result awaits review. The review label could not be saved. Tell the user what is unverified and do not claim completion.',
          };
        }
        if (action === 'finish') {
          // A thrown control may have persisted before losing its response.
          // Unlike an explicit rejection, it cannot establish "still open".
          return {
            isError: false,
            workPhase: false,
            content: JSON.stringify({ ...failure, code: 'finish_failed',
              message: operationError, task_state: 'unknown' }),
            finalizeWithPrompt: 'KSTAR finish could not be confirmed; the task state is unknown. Report the error and any confirmed receipts. Do not claim that the task is open, closed or completed; deliver only results that are independently verified.',
          };
        }
        return {
          content: JSON.stringify({ ...failure, code: 'E_KSTAR_TASK_REJECTED', message: operationError }),
          isError: true,
        };
      } finally { release(); }
    },
  };
}
