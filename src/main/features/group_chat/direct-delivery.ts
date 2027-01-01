/**
 * Evidence for an explicit group run's direct deliveries.
 *
 * A delivery is a single final message from the actor's last dispatched turn,
 * addressed to the user, with real output: body text, a structurally valid
 * creation draft, a persisted chat artifact, or a host-recorded produced file.
 * Forms, failures, internal dispatches, run summaries, system rows, tombstones
 * and group acknowledgements are not deliveries.
 *
 * This module classifies ordinary final delivery only. A file dependency has
 * a stricter, separately owned gate in group-relay: only a host-recorded
 * published snapshot with matching version bytes can feed a downstream step.
 *
 * `allowsGroupSilence` is the snapshot-level gate for NO_REPLY handling in the
 * bus: a NO_REPLY becomes a `group_ack` only when this returns true. An
 * acknowledgement never counts as a delivery by itself. Finalization accepts
 * one only for an allowed optional discussion with another actor's real
 * delivery, so everyone-silent and required-task silence still fail.
 *
 * The reader walks newest pages until the file start. A RunRecord has no
 * durable source-message id, so an earlier start marker would be a guess;
 * scanning to the beginning also keeps retried and form-continued turns in the
 * same run. Memory is bounded by one page plus the per-actor evidence below:
 * the first (newest) record for a message id decides that message, including
 * a tombstone revision whose rewrite omitted `run_id`, and only two distinct
 * delivery ids are retained as conflict provenance.
 */

import { chatCreationDraft } from '../../../shared/chat-creation-draft';
import { readJsonlPage } from '../../storage';
import { USER_ID } from './state';
import type { RunActorRecord, RunInputSnapshot, RunRecord } from './run_store';
import type { GroupMessage } from './visibility';

const DIRECT_DELIVERY_PAGE_SIZE = 256;
const NO_REPLY = 'NO_REPLY';

export type DirectDeliveryOutcome = 'delivered' | 'missing' | 'duplicate' | 'silent';

export interface DirectDeliveryCheck {
  agent_id: string;
  /** Last dispatched turn examined for this actor; null when none was dispatched. */
  turn_id: string | null;
  outcome: DirectDeliveryOutcome;
  /**
   * Distinct, latest-revision, valid delivery ids, newest first. Delivered
   * has one; duplicate keeps the first two conflict sources; missing/silent
   * have none. `delivery_count` remains the count up to two.
   */
  message_ids: string[];
  delivery_count: number;
  /** The last turn persisted an allowed group acknowledgement. */
  acknowledged: boolean;
}

export interface DirectDeliveryInspection {
  checks: DirectDeliveryCheck[];
  /** At least one actor has exactly one real delivery. */
  has_real_delivery: boolean;
  /** Snapshot-level permission, before requiring another contribution. */
  silence_allowed: boolean;
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function clauseList(text: string): string[] {
  return text.split(/[，,。！？!?；;\n]+/u).map((part) => part.trim()).filter(Boolean);
}

const NEGATED_ACTION_CLAUSE = /(?:不需要|不用|不必|无需|无须|不要|不要求|禁止|勿|免于|no need|not required|don't|do not|need not|without)/iu;
const POSITIVE_OBLIGATION = /(?:务必|必须|一定要|(?<!不)需要|请)/u;
const OPTIONAL_RESPONSE = /(?:可以不|可以|随意|自愿|自由|可选|optional|not required|no need|don't have to|doesn't have to|feel free|if you (?:want|wish|have|like)|can (?:reply|respond|answer)|may (?:reply|respond|answer))/iu;

/**
 * Deliberately conservative task vocabulary. A discussion that also asks for
 * verification, production, delivery or files is not optional silence.
 */
const REQUIRED_WORK = /(?:核对|核查|核验|校验|复核|审查|审计|检查|查核|查看|比对|校对|验证|验收|查证|确认|生产|交付|产出|生成|创建|新建|制作|编写|撰写|写入|写(?:一[份个]|成|出|下|代码|文件|报告|文档|表格|方案)|修改|改动|编辑|实现|修复|部署|发布|构建|编译|测试|执行|运行|保存|导出|上传|下载|提交|整理|汇总|总结|统计|计算|研究|调研|查找|搜索|读取|比较|对比|评估|分析|汇报|答复|决定|定稿|制定|起草|拟定|做(?:一[份个]|出)|(?:给出|形成|拿出|输出).{0,8}(?:结论|结果|答复|方案|报告|清单)|verify|validate|check|inspect|audit|review|confirm|deliver|produce|generate|create|write|save|export|modify|edit|implement|fix|deploy|publish|build|compile|test|research|summari[sz]e|analy[sz]e|draft)/iu;

const DISCUSSION = /(?:讨论|交流|交换.{0,4}(?:意见|看法|观点|想法)|聊聊|聊一聊|谈谈|头脑风暴|各抒己见|畅所欲言|怎么看|怎么想|有何.{0,5}(?:看法|意见|建议|想法)|有什么.{0,6}(?:看法|意见|建议|想法|补充)|(?:发表|说说|提出|提|给出|分享).{0,6}(?:意见|看法|观点|想法|建议)|(?:想|要|来)补充|补充.{0,3}(?:一下|吗|呢)|(?:give|share).{0,16}(?:thoughts|opinions|ideas|views|feedback)|discuss|discussion|brainstorm|weigh in|thoughts on|opinions on|any (?:comments|feedback))/iu;

const COLLECTIVE = /(?:每(?:一)?(?:个|位)?(?:人|成员|位)|每人|全员|所有人|全体|逐人|逐一|逐个|分别|各自|everyone|everybody|each (?:one|member|agent)|all (?:members|participants|agents)|individually)/iu;
const RESPONSE_VERB = /(?:回答|回复|发言|给出|提交|汇报|确认|表态|总结|结论|结果|答复|(?:给|分享|说说|说出|谈谈|提供).{0,8}(?:意见|看法|想法|建议|观点)|report|reply|answer|submit|respond)/iu;
const OBLIGATION = /(?:必须|务必|一定要?|都要|都需|均须|均应|must|should|required|have to|need to|needs to)/iu;
const ADDRESSED_GROUP = /(?:各位|大家|你们|all of you)/iu;

function withoutNegatedWork(text: string): string {
  return clauseList(text).map((clause) => {
    if (NEGATED_ACTION_CLAUSE.test(clause) && !POSITIVE_OBLIGATION.test(clause)) return '';
    return clause;
  }).join(' ');
}

function hasForcedIndividualResponse(text: string): boolean {
  for (const clause of clauseList(text)) {
    if (OPTIONAL_RESPONSE.test(clause)) continue;
    if (COLLECTIVE.test(clause) && RESPONSE_VERB.test(clause)) return true;
    if (ADDRESSED_GROUP.test(clause) && OBLIGATION.test(clause) && RESPONSE_VERB.test(clause)) return true;
  }
  return false;
}

/**
 * Whether this frozen submission explicitly asks for an optional discussion.
 *
 * Personal/root runs, sequential chains and tasks that require checking,
 * production or delivery are never silence-eligible. A forced individual
 * answer request is rejected even when the prose also mentions discussion.
 * This only answers the snapshot question; finalization separately requires a
 * real contribution from another actor before accepting a group_ack.
 */
export function allowsGroupSilence(snapshot: RunRecord['input_snapshot']): boolean {
  if (!snapshot || snapshot.direct_delivery !== true) return false;
  if (snapshot.personal_bot_owner_id || snapshot.personal_bot_root) return false;
  if (snapshot.requires_sequential) return false;
  const text = textOf(snapshot.submitted_text).trim();
  if (!text) return false;
  if (hasForcedIndividualResponse(text)) return false;
  if (REQUIRED_WORK.test(withoutNegatedWork(text))) return false;
  return DISCUSSION.test(text);
}

function isNonEmptyId(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasDeliveryEvidence(row: GroupMessage): boolean {
  if (row.group_ack === true) return false;
  const text = textOf(row.text).trim();
  // The planner persists this fallback for an empty agent final. A draft
  // or file on the same row may still independently prove delivery.
  if (text && text !== NO_REPLY && text !== '(no reply)') return true;
  if (chatCreationDraft.safeParse(row.creation_draft).success) return true;
  if (Array.isArray(row.artifacts) && row.artifacts.some((artifact) => (
    !!artifact && typeof artifact === 'object' && isNonEmptyId((artifact as { id?: unknown }).id)
  ))) return true;
  if (Array.isArray(row.produced) && row.produced.some((file) => isNonEmptyId(file))) return true;
  return false;
}

/** Shared by delivery evidence and semantic routing. Callers still verify
 * the audience, actor and whether an acknowledgement is meaningful. */
export function isPublicGroupContent(row: GroupMessage): boolean {
  return !row.deleted_at && row.deleted_by_user !== true
    && !row.dispatch
    && !row.run_summary
    && !row.system_kind
    && !row.form
    && !row.failure_kind
    && !row.failure_code
    && (row.terminal_status === undefined || row.terminal_status === 'completed');
}

export interface InspectDirectDeliveriesInput {
  /** Main conversation JSONL (`conversationLayout(...).messageFile`). */
  messageFile: string;
  runId: string;
  snapshot: RunInputSnapshot;
  /**
   * Actors whose terminal state is `done`. Their last dispatched turn is the
   * only turn allowed to prove delivery.
   */
  actors: ReadonlyArray<Pick<RunActorRecord, 'agent_id' | 'dispatched'>>;
}

/** Read only the latest attempt per participant. Newest revisions win even
 * when a deletion dropped its run id. A retry can refer to a delivery before
 * its trigger, so never use the prompt text or mention order as a cursor. */
export async function latestDeliveryRows(messageFile: string, runId: string,
  actors: InspectDirectDeliveriesInput['actors'], triggerId?: string) {
  const turns = new Map(actors.map(actor => [actor.agent_id, actor.dispatched.at(-1)]));
  const rows = new Map<string, GroupMessage[]>();
  const seen = new Set<string>();
  let trigger: GroupMessage | undefined;
  let cursor: number | null = null;
  do {
    const page = await readJsonlPage<GroupMessage>(messageFile, DIRECT_DELIVERY_PAGE_SIZE, cursor, { strict: true })
      .catch(error => {
        if (error.code !== 'ENOENT' || cursor !== null) throw error;
        return { records: [], nextCursor: null };
      });
    for (let index = page.records.length - 1; index >= 0; index--) {
      const row = page.records[index];
      if (!row?.id || seen.has(row.id)) continue;
      if (row.id === triggerId) {
        seen.add(row.id);
        if (row.from === USER_ID && row.run_id === runId && !row.deleted_at && !row.deleted_by_user) trigger = row;
        continue;
      }
      // Older deletion revisions may carry only the stable message id.
      if (row.deleted_at || row.deleted_by_user) {
        seen.add(row.id);
        continue;
      }
      if (row.run_id !== runId || !row.turn_id || turns.get(row.from) !== row.turn_id) continue;
      seen.add(row.id);
      if (row.turn_end !== true || !Array.isArray(row.to) || !row.to.includes(USER_ID)) continue;
      if (!isPublicGroupContent(row) || (!row.group_ack && !hasDeliveryEvidence(row))) continue;
      const finals = rows.get(row.from) ?? [];
      if (finals.length < 2) finals.push(row);
      rows.set(row.from, finals);
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
  return { rows, trigger };
}

export async function inspectDirectDeliveries(input: InspectDirectDeliveriesInput): Promise<DirectDeliveryInspection> {
  const { messageFile, runId, snapshot, actors } = input;
  const silenceAllowed = allowsGroupSilence(snapshot);
  const { rows } = await latestDeliveryRows(messageFile, runId, actors);
  const hasRealDelivery = [...rows.values()].some(items => items.length === 1 && !items[0].group_ack);
  const checks = actors.map((actor): DirectDeliveryCheck => {
    const items = rows.get(actor.agent_id) ?? [];
    const acknowledged = items.some(row => row.group_ack);
    const ids = items.filter(row => !row.group_ack).map(row => row.id);
    let outcome: DirectDeliveryOutcome = 'missing';
    if (items.length > 1) outcome = 'duplicate';
    else if (ids.length) outcome = 'delivered';
    else if (acknowledged && silenceAllowed && hasRealDelivery) outcome = 'silent';
    return { agent_id: actor.agent_id, turn_id: actor.dispatched.at(-1) ?? null,
      outcome, message_ids: ids, delivery_count: ids.length, acknowledged };
  });
  return { checks, has_real_delivery: hasRealDelivery, silence_allowed: silenceAllowed };
}

/** One actor's durable settlement after the direct-delivery inspection.
 * `outcome === 'delivered'` is the only branch that proves a contribution. */
export interface DirectDeliverySettlementDecision {
  agent_id: string;
  outcome: DirectDeliveryOutcome;
  terminal: 'done' | 'blocked';
  /** `allowed_silence`, `direct_delivery_duplicate` or
   * `direct_delivery_missing`. Absent for an ordinary delivery. */
  reason?: string;
  /** Present only when the decision changes the stored contribution counts. */
  produced?: { messages: number; artifacts: string[] };
}

/**
 * Decide the final actor settlement from one inspection snapshot. Pure: the
 * caller holds the Run lock across inspection and write, and this never
 * re-reads the transcript or rewrites a prior attempt.
 *
 * A delivered actor keeps its existing artifact list and records at least one
 * message (an earlier crash can have missed the counter). An allowed
 * acknowledgement clears the contribution instead of counting as work.
 * Duplicate or missing evidence blocks the actor with a stable reason.
 */
export function decideDirectDeliverySettlement(
  actors: ReadonlyArray<Pick<RunActorRecord, 'agent_id' | 'produced'>>,
  inspection: DirectDeliveryInspection,
): DirectDeliverySettlementDecision[] {
  const byAgent = new Map(inspection.checks.map(check => [check.agent_id, check]));
  const decisions: DirectDeliverySettlementDecision[] = [];
  for (const actor of actors) {
    const check = byAgent.get(actor.agent_id);
    if (!check) continue;
    if (check.outcome === 'delivered') {
      const produced = actor.produced || { messages: 0, artifacts: [] };
      decisions.push({
        agent_id: actor.agent_id,
        outcome: check.outcome,
        terminal: 'done',
        ...(produced.messages < 1 ? { produced: { ...produced, messages: 1 } } : {}),
      });
      continue;
    }
    if (check.outcome === 'silent') {
      decisions.push({
        agent_id: actor.agent_id,
        outcome: check.outcome,
        terminal: 'done',
        reason: 'allowed_silence',
        produced: { messages: 0, artifacts: [] },
      });
      continue;
    }
    decisions.push({
      agent_id: actor.agent_id,
      outcome: check.outcome,
      terminal: 'blocked',
      reason: check.outcome === 'duplicate'
        ? 'direct_delivery_duplicate'
        : 'direct_delivery_missing',
    });
  }
  return decisions;
}
