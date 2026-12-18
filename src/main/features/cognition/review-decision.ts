/**
 * Review Decision Ledger — 候选审查决定的审计记录。
 *
 * 解决两个产品契约问题：
 * 1. 短确认语前指绑定："采用/确认/是"必须绑定原建议
 *    （antecedent_ref）、决定类型、作用域和替代关系；无法唯一解析时
 *    不得写入（调用方必须显式传 antecedent_ref，缺省拒绝）。
 * 2. 拒绝/暂缓抑制：同候选被 defer/reject 后，无新 Evidence
 *    不得重复提示——列表层通过本账本过滤（不侵入三个底层候选存储）。
 *
 * 存储：`<uid>/cloud/cogseed/review-decisions/<candidate_id>.jsonl`
 * （append-only；每候选一文件；与资产事件账本同模式）。文件名按 targetRef
 * 折叠净化——`recall_candidate:abc` 与 `recall_candidate/abc` 会落到同一个
 * jsonl——因此**账本行必须自描述**：每行带真实 target_ref，读取
 * 按精确匹配过滤，折叠同名不再串档（B 的决定改不动 A 的抑制状态）。
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { createLogger } from '../../logger';
import { appendJsonlAtomic, readJsonl, nowIso, safeId, withJsonlLineLock } from '../../storage';
import { cogseedAgentReviewDecisionsDir } from '../../paths';
import { maskId } from '../../util/log-redact';
import { notifyCognitionWrite } from '../recall/store-events';

const log = createLogger('review-decision');

/** 候选审查四决定（PRD §5.6 候选卡：保存/修改后保存/暂缓/拒绝）。 */
export type ReviewDecisionType = 'accept' | 'modify' | 'defer' | 'reject' | 'ignore' | 'keep_current' | 'trial';
export type ReviewDecisionActor = 'user' | 'system';

export interface ReviewDecision {
  decision_id: string;
  /** 被审查的候选（稳定 ID，如 `p3394_experience:xxx`）。 */
  target_ref: string;
  /** 前指建议（短确认语场景必填；无唯一前指不得写入）。 */
  antecedent_ref?: string;
  decision_type: ReviewDecisionType;
  /** 用户原始表达或规范化决定。 */
  decision: string;
  /** Who applied the decision. Automatic capture writes are explicitly system-authored. */
  actor?: ReviewDecisionActor;
  /** 作用域（PRD：必须绑定作用域；缺省 'default'）。 */
  scope?: string;
  /** 来源信号引用（Teaching Signal / 对话消息 id）。 */
  source_signal_ref?: string;
  /** 被取代的旧决定（如 reject 后 accept 覆盖）。 */
  supersedes_ref?: string;
  reason?: string;
  /** modify 时的用户修改内容。 */
  modified_content?: string;
  /** Stable retry boundary supplied by the confirmation workflow. */
  idempotency_key?: string;
  asset_id?: string;
  outcome?: 'recorded' | 'asset_created' | 'asset_failed';
  failure_code?: string;
  timestamp: string;
}

export interface WriteReviewDecisionInput {
  targetRef: string;
  decisionType: ReviewDecisionType;
  decision: string;
  actor?: ReviewDecisionActor;
  antecedentRef?: string;
  scope?: string;
  sourceSignalRef?: string;
  supersedesRef?: string;
  reason?: string;
  modifiedContent?: string;
  idempotencyKey?: string;
  decisionId?: string;
}

function assertDecisionType(v: unknown): asserts v is ReviewDecisionType {
  const allowed: readonly string[] = ['accept', 'modify', 'defer', 'reject', 'ignore', 'keep_current', 'trial'];
  if (typeof v !== 'string' || !allowed.includes(v)) throw new Error('invalid review decision type');
}

/** 短确认语义：decision 属于 "采用/确认/是" 类短确认时必须带 antecedent_ref。 */
const SHORT_CONFIRMATIONS = new Set(['accept', 'yes', 'confirm', '采用', '确认', '是', 'ok']);

export function isShortConfirmation(decision: string): boolean {
  return SHORT_CONFIRMATIONS.has(decision.trim().toLowerCase());
}

export function reviewDecisionLogPath(uid: string, targetRef: string): string {
  // targetRef 可能是 `source:xxx` 形式——文件名仅取候选 id 段，防止路径注入
  const safeTail = targetRef.replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(cogseedAgentReviewDecisionsDir(uid), `${safeTail}.jsonl`);
}

/**
 * 写入一条审查决定。短确认语缺 antecedent_ref 时拒绝写入
 * （FR-REV-03：无法唯一解析时不得生效，正式资产零变化）。
 */
export async function writeReviewDecision(
  uid: string,
  input: WriteReviewDecisionInput,
  options: { isCurrent?: () => boolean } = {},
): Promise<ReviewDecision> {
  if (options.isCurrent?.() === false) throw new Error('review decision source changed');
  if (!input.targetRef || typeof input.targetRef !== 'string') throw new Error('invalid review target');
  assertDecisionType(input.decisionType);
  if (!input.decision || typeof input.decision !== 'string') throw new Error('invalid review decision');
  if (input.actor !== undefined && input.actor !== 'user' && input.actor !== 'system') {
    throw new Error('invalid review decision actor');
  }
  if (isShortConfirmation(input.decision) && !input.antecedentRef) {
    throw new Error('short confirmation requires antecedent_ref');
  }

  const normalizedKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  if (normalizedKey) {
    const existing = (await listReviewDecisions(uid, input.targetRef))
      .find((decision) => decision.idempotency_key === normalizedKey);
    if (options.isCurrent?.() === false) throw new Error('review decision source changed');
    if (existing) return existing;
  }
  const decisionId = input.decisionId || (normalizedKey
    ? `rd_${createHash('sha256').update(`${input.targetRef}\n${normalizedKey}`).digest('hex').slice(0, 24)}`
    : `rd_${randomUUID().replace(/-/g, '').slice(0, 24)}`);
  if (!/^rd_[A-Za-z0-9_-]{8,64}$/.test(decisionId)) throw new Error('invalid review decision id');
  const record: ReviewDecision = {
    decision_id: decisionId,
    target_ref: input.targetRef,
    ...(input.antecedentRef ? { antecedent_ref: input.antecedentRef } : {}),
    decision_type: input.decisionType,
    decision: input.decision,
    ...(input.actor ? { actor: input.actor } : {}),
    ...(input.scope ? { scope: input.scope } : {}),
    ...(input.sourceSignalRef ? { source_signal_ref: input.sourceSignalRef } : {}),
    ...(input.supersedesRef ? { supersedes_ref: input.supersedesRef } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.modifiedContent ? { modified_content: input.modifiedContent } : {}),
    ...(normalizedKey ? { idempotency_key: normalizedKey } : {}),
    outcome: 'recorded',
    timestamp: nowIso(),
  };
  await appendJsonlAtomic<ReviewDecision>(reviewDecisionLogPath(uid, input.targetRef), record, options);
  if (options.isCurrent?.() === false) throw new Error('review decision source changed');
  notifyCognitionWrite(uid, 'candidates', 'append', decisionId);
  log.info(`review decision actor=${input.actor || 'user'} user=${maskId(uid)} target=${maskId(input.targetRef)} type=${input.decisionType}`);
  // 夜间筛选统计：只记决策类型计数，不落任何原文——reason 是
  // 用户自由文本，不能作为聚合键（统计不泄露原文）。
  void import('../recall/capture-stats').then(({ bumpRecallCaptureStats }) => (
    bumpRecallCaptureStats(uid, {
      decisions: { [input.decisionType]: 1 },
    })
  )).catch(() => {
    // 统计失败不影响决定账本主流程。
  });
  return record;
}

export async function readReviewDecision(
  uid: string,
  targetRef: string,
  decisionId: string,
): Promise<ReviewDecision | undefined> {
  return (await listReviewDecisions(uid, targetRef)).find((decision) => decision.decision_id === decisionId);
}

/** Append the immutable outcome of a decision. Latest record for the id is authoritative. */
export async function recordReviewDecisionOutcome(
  uid: string,
  targetRef: string,
  decisionId: string,
  outcome: { assetId?: string; failureCode?: string },
  options: { isCurrent?: () => boolean } = {},
): Promise<ReviewDecision> {
  if (options.isCurrent?.() === false) throw new Error('review decision source changed');
  const current = await readReviewDecision(uid, targetRef, decisionId);
  if (options.isCurrent?.() === false) throw new Error('review decision source changed');
  if (!current) throw new Error('review decision not found');
  if (current.asset_id) return current;
  const updated: ReviewDecision = {
    ...current,
    ...(outcome.assetId ? { asset_id: outcome.assetId } : {}),
    failure_code: outcome.failureCode,
    outcome: outcome.assetId ? 'asset_created' : 'asset_failed',
    timestamp: nowIso(),
  };
  await appendJsonlAtomic<ReviewDecision>(reviewDecisionLogPath(uid, targetRef), updated, options);
  if (options.isCurrent?.() === false) throw new Error('review decision source changed');
  notifyCognitionWrite(uid, 'candidates', 'append', decisionId);
  return updated;
}

/** 清除资产正文时同步抹掉审查账本里的用户文本。
 *
 * 账本本身按决定保留（id、类型、时间、结果、目标），只移除可识别的
 * `modified_content` 与自由文本 `reason`。匹配既支持决定 id（资产记录了
 * reviewDecisionId/appliedReviewDecisionIds），也支持候选 targetRef（同一候选
 * 的编辑历史可能有多条决定）。匹配行按原顺序重写；坏行属于不可读残留，
 * 直接丢弃，避免清除后仍能从撕裂字节里还原正文。 */
export async function redactReviewDecisionContent(
  uid: string,
  scope: { decisionIds?: readonly string[]; targetRefs?: readonly string[] },
): Promise<number> {
  if (!safeId(uid)) throw new Error('invalid uid');
  const decisionIds = new Set((scope.decisionIds || []).filter((id): id is string => typeof id === 'string' && id.trim() !== ''));
  const targetRefs = new Set((scope.targetRefs || []).filter((ref): ref is string => typeof ref === 'string' && ref.trim() !== ''));
  if (!decisionIds.size && !targetRefs.size) return 0;
  const dir = cogseedAgentReviewDecisionsDir(uid);
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  let redacted = 0;
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const file = path.join(dir, name);
    redacted += await withJsonlLineLock(file, async () => {
      const text = await fs.readFile(file, 'utf8');
      const rewritten: string[] = [];
      let changed = false;
      let fileRedacted = 0;
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let record: ReviewDecision;
        try {
          record = JSON.parse(line) as ReviewDecision;
        } catch {
          changed = true;
          continue;
        }
        const matches = decisionIds.has(record.decision_id) || targetRefs.has(record.target_ref);
        if (!matches) {
          rewritten.push(line);
          continue;
        }
        const next: ReviewDecision = { ...record };
        let local = false;
        if (next.modified_content !== undefined) {
          delete next.modified_content;
          local = true;
        }
        if (next.reason !== undefined) {
          delete next.reason;
          local = true;
        }
        if (local) {
          changed = true;
          fileRedacted += 1;
          rewritten.push(JSON.stringify(next));
        } else {
          rewritten.push(line);
        }
      }
      if (!changed) return 0;
      const tmp = `${file}.purge-${process.pid}.tmp`;
      await fs.writeFile(tmp, rewritten.length ? `${rewritten.join('\n')}\n` : '', 'utf8');
      await fs.rename(tmp, file);
      return fileRedacted;
    });
  }
  return redacted;
}

/** 某候选的全部审查决定（按追加顺序）。 */
export async function listReviewDecisions(uid: string, targetRef: string): Promise<ReviewDecision[]> {
  const records = await readJsonl<ReviewDecision>(reviewDecisionLogPath(uid, targetRef), 10000);
  const latest = new Map<string, ReviewDecision>();
  for (const record of records) {
    if (!record || typeof record.decision_id !== 'string') continue;
    // 行级 target_ref 过滤：文件名折叠净化会让不同 targetRef 共用
    // 一个 jsonl；账本行自带真实 target_ref，按精确匹配过滤后折叠不再串档。
    // 存量行的 target_ref 一直是真实值，过滤对旧档同样成立。
    if (record.target_ref !== targetRef) continue;
    // Reinsert outcome records so decision order follows the append-only ledger,
    // rather than the first occurrence of a decision id.
    latest.delete(record.decision_id);
    latest.set(record.decision_id, record);
  }
  return [...latest.values()];
}

export interface ReviewDecisionHistoryPage {
  items: ReviewDecision[];
  /** 已落账决定的**真实**总数，不受 limit 影响。 */
  total: number;
}

/**
 * 「已处理历史」的读口：跨全部候选，按处理时间倒序。
 *
 * **为什么要单开一个**：`listReviewDecisions` 是按 `targetRef` 单读的（存储就是
 * 一个 targetRef 一个 jsonl），回答不了"我一共处理过什么"。这里扫目录再合并，
 * 与 `listContinuationSnapshots` 同一形态——决定账本没有聚合索引，也不为这一个
 * 只读视图新建一份（多一份索引就多一处会和账本失步的状态）。
 *
 * **只读真实落账记录**：不补任何"应该有"的条目。每个文件内沿用
 * `listReviewDecisions` 的去重口径（同一 decision_id 以账本中最后一条为准，
 * 这样 outcome 回填后拿到的是终态），跨文件只做合并排序。
 */
export async function listRecentReviewDecisions(
  uid: string,
  options: { limit?: number } = {},
): Promise<ReviewDecisionHistoryPage> {
  const limit = Math.max(1, Math.min(200, Math.floor(Number(options.limit) || 50)));
  let names: string[];
  try {
    names = await fs.readdir(cogseedAgentReviewDecisionsDir(uid));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { items: [], total: 0 };
    throw error;
  }
  const perTarget = await Promise.all(names
    .filter((name) => name.endsWith('.jsonl'))
    .map(async (name) => {
      try {
        const records = await readJsonl<ReviewDecision>(
          path.join(cogseedAgentReviewDecisionsDir(uid), name),
          10000,
        );
        const latest = new Map<string, ReviewDecision>();
        for (const record of records) {
          if (!record || typeof record.decision_id !== 'string') continue;
          latest.delete(record.decision_id);
          latest.set(record.decision_id, record);
        }
        return [...latest.values()];
      } catch (error) {
        // 单个账本损坏不该让整页打不开——其余记录仍是既成事实。
        log.warn('review decision history skipped a log', {
          file: name, error: (error as Error).message,
        });
        return [] as ReviewDecision[];
      }
    }));
  const all = perTarget
    .flat()
    .filter((record) => typeof record.timestamp === 'string')
    .sort((left, right) => String(right.timestamp).localeCompare(String(left.timestamp)));
  return { items: all.slice(0, limit), total: all.length };
}

/**
 * 该候选是否被"抑制"（最近决定为 defer 或 reject，且之后没有 accept 覆盖）。
 * 列表层据此过滤，避免同一 Evidence 重复提示。
 */
export async function isCandidateSuppressed(uid: string, targetRef: string): Promise<boolean> {
  const decisions = await listReviewDecisions(uid, targetRef);
  if (!decisions.length) return false;
  const last = decisions[decisions.length - 1];
  return last.decision_type === 'defer'
    || last.decision_type === 'reject'
    || last.decision_type === 'ignore'
    || last.decision_type === 'keep_current';
}
