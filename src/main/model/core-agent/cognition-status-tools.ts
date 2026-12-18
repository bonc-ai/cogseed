/**
 * 对话内的认知资产 / KSTAR 链路只读视图。
 *
 * 与 `cognition_ontology_query` 的分工：那里读正文与盘点分页，这里只回答
 * "现在整体是什么状况"——资产规模、待我处理的审批项、KSTAR 需求链路和
 * 夜间演进子线。清单判断不在这里重算：待办直接复用 `listCognitionInbox`，
 * 演进卡直接复用 `listEvolutionCards`，避免与页面/收口各算一套。
 */

import type { AgentTool } from '#core-agent';
import { createLogger } from '../../logger';
import { nowIso, safeId } from '../../storage';
import { logErrorRef, maskId } from '../../util/log-redact';
import { listCognitionInbox } from '../../features/cognition';
import { listOntologiesMd } from '../../features/cognition/ontology-md/store';
import { listSkillCapabilityIndexForUser } from '../../features/skills';
import { listKstarRequirements } from '../../features/kstar/requirement-store';
import {
  evolutionCardId,
  isNoInputBlockedEvolutionCard,
  listEvolutionCards,
  readEvolutionCard,
  type KstarEvolutionCardRecord,
  type KstarEvolutionTarget,
} from '../../features/kstar/evolution-card';
import { readKstarJsonRecord } from '../../features/kstar/episode-store';
import { collectKstarObservabilitySummary } from '../../features/kstar/observability-metrics';
import type {
  KstarCompletionEvidence,
  KstarRequirementRecord,
} from '../../features/kstar/requirement-types';

const log = createLogger('cognition-status-tools');

const SECTIONS = ['assets', 'inbox', 'kstar', 'nightly', 'metrics'] as const;
type StatusSection = typeof SECTIONS[number];

export interface CognitionStatusToolsOpts {
  userId: string;
}

function bounded(value: unknown, max: number): string {
  const normalized = String(value ?? '').replace(/\s+/g, ' ').trim();
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}…`;
}

function countBy(values: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

function distribution(values: readonly string[], maxKeys = 30): Record<string, number> {
  const counts = countBy(values);
  return Object.fromEntries(
    Object.entries(counts)
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .slice(0, maxKeys),
  );
}

function mapForecastCheck(evidence: KstarCompletionEvidence | undefined): Record<string, unknown> | undefined {
  const check = evidence?.forecastCheck;
  if (!check) return undefined;
  return {
    verdict: check.verdict,
    items: check.items.slice(0, 24).map((item) => ({
      signal: bounded(item.signal, 300),
      verdict: item.verdict,
      ...(item.evidence ? { evidence: bounded(item.evidence, 500) } : {}),
    })),
  };
}

function mapCompletion(evidence: KstarCompletionEvidence | undefined): Record<string, unknown> | undefined {
  if (!evidence) return undefined;
  return {
    ...(evidence.finalStatus ? { finalStatus: evidence.finalStatus } : {}),
    ...(evidence.closeReason ? { closeReason: bounded(evidence.closeReason, 500) } : {}),
    evidenceItems: (evidence.evidenceItems ?? []).slice(0, 24).map((item) => ({
      kind: item.kind,
      text: bounded(item.text, 500),
    })),
    ...(mapForecastCheck(evidence) ? { forecastCheck: mapForecastCheck(evidence) } : {}),
  };
}

function mapReview(requirement: KstarRequirementRecord): Record<string, unknown> | undefined {
  const review = requirement.prmReview;
  if (!review) return undefined;
  return {
    outcome: review.outcome,
    reason: bounded(review.reason, 500),
    deltaR: review.deltaR,
    deltaA: review.deltaA,
    confidence: review.confidence,
    scores: review.scores,
  };
}

function requirementItem(requirement: KstarRequirementRecord): Record<string, unknown> {
  return {
    id: requirement.id,
    status: requirement.status,
    title: bounded(requirement.title, 200),
    goal: bounded(requirement.goalText, 300),
    conversationId: requirement.conversationId,
    updatedAt: requirement.updatedAt,
    ...(requirement.rHat ? { expectedResult: bounded(requirement.rHat.summary, 300) } : {}),
    ...(mapCompletion(requirement.completionEvidence) ? { completion: mapCompletion(requirement.completionEvidence) } : {}),
    ...(mapReview(requirement) ? { review: mapReview(requirement) } : {}),
  };
}

function mapTarget(target: KstarEvolutionTarget): Record<string, unknown> {
  if (target.kind === 'ontology') {
    return {
      kind: 'ontology',
      status: target.status,
      box: target.box,
      autoApply: target.autoApply,
      baselineRevision: target.baselineRevision,
      ...(target.appliedRevision !== undefined ? { appliedRevision: target.appliedRevision } : {}),
      recordIds: target.recordIds.slice(0, 20),
      ...(target.failureCode ? { failureCode: target.failureCode } : {}),
    };
  }
  return {
    kind: 'skill',
    status: target.status,
    skillId: target.skillId,
    proposalId: target.proposalId,
    ...(target.promotedVersion ? { promotedVersion: target.promotedVersion } : {}),
    ...(target.failureCode ? { failureCode: target.failureCode } : {}),
  };
}

function mapEvolutionCard(card: KstarEvolutionCardRecord): Record<string, unknown> {
  const last = card.attempts[card.attempts.length - 1];
  return {
    id: card.id,
    requirementId: card.requirementId,
    status: card.status,
    riskClass: card.riskClass,
    createdAt: card.createdAt,
    updatedAt: card.updatedAt,
    reviewIds: card.reviewIds.slice(0, 10),
    episodeIds: card.evidence.episodeIds.slice(0, 10),
    ...(card.evidence.forecastId ? { forecastId: card.evidence.forecastId } : {}),
    targets: card.targets.map(mapTarget),
    ...(last ? {
      lastAttempt: {
        trigger: last.trigger,
        outcome: last.outcome,
        at: last.at,
        reasons: last.reasons.slice(0, 5).map((reason) => bounded(reason, 300)),
      },
    } : {}),
  };
}

async function readAssetSection(userId: string): Promise<Record<string, unknown>> {
  const degraded: string[] = [];
  let ontology: Record<string, unknown>;
  try {
    // This status tool receives no resolved workspace. Publish the totals
    // only for active task-visible personal documents, plus archived and withheld counts.
    const all = listOntologiesMd(userId, { includeArchived: true });
    const visible = all.filter(row => row.scope === 'personal' && row.access === 'task');
    const active = visible.filter(row => row.status === 'active');
    const archivedModules = visible.length - active.length;
    const totals = { concept: 0, entity: 0, rule: 0 };
    for (const row of active) {
      totals.concept += row.counts.concepts;
      totals.entity += row.counts.entities;
      totals.rule += row.counts.rules;
    }
    ontology = {
      source: 'ontology-md',
      counts: {
        total: active.length + totals.concept + totals.entity + totals.rule,
        modules: active.length,
        archivedModules,
        concepts: totals.concept,
        entities: totals.entity,
        rules: totals.rule,
      },
      recordsByKind: { module: active.length, ...totals },
      modules: active.slice(0, 50).map(row => ({
        id: `md:${row.id}`,
        name: bounded(row.title, 200),
        description: bounded(row.description, 160),
        status: row.status,
        version: row.version,
        records: row.counts.concepts + row.counts.entities + row.counts.rules,
      })),
      scopeExcluded: all.length - visible.length,
    };
  } catch (error) {
    degraded.push('ontology');
    ontology = { error: '本体读取失败' };
    log.warn('cognition status ontology read failed', { userId: maskId(userId), error: logErrorRef(error as Error) });
  }

  let skills: Record<string, unknown>;
  try {
    const listings = await listSkillCapabilityIndexForUser(userId);
    skills = {
      total: listings.length,
      items: listings.map((listing) => ({
        id: listing.id,
        name: bounded(listing.name, 200),
        source: listing.source,
        enabled: listing.enabled,
        description: bounded(listing.description_zh || listing.description_en, 160),
        ...(listing.cognitionOwned ? { cognition: true } : {}),
      })),
    };
  } catch (error) {
    degraded.push('skills');
    skills = { total: null, items: [], error: '技能索引读取失败' };
    log.warn('cognition status skill read failed', { userId: maskId(userId), error: logErrorRef(error as Error) });
  }

  return {
    ontology,
    skills,
    hint: '正文按需用 cognition_ontology_query 读单条记录或盘点分页；SKILL 正文读对应 SKILL.md。',
    ...(degraded.length ? { degraded } : {}),
  };
}

async function readInboxSection(userId: string, limit: number): Promise<Record<string, unknown>> {
  const items = await listCognitionInbox(userId);
  return {
    total: items.length,
    counts: {
      confirm: items.filter((item) => item.urgency === 'confirm').length,
      lowDisturbance: items.filter((item) => item.urgency === 'low_disturbance').length,
      byKind: countBy(items.map((item) => item.kind)),
    },
    items: items.slice(0, limit).map((item) => ({
      id: item.id,
      kind: item.kind,
      urgency: item.urgency,
      title: bounded(item.title, 200),
      ...(item.detail ? { detail: bounded(item.detail, 500) } : {}),
      ...(item.actions?.length ? { actions: [...item.actions] } : {}),
      ...(item.assetType ? { assetType: item.assetType } : {}),
      ...(item.assetId ? { assetId: item.assetId } : {}),
      ...(item.candidateId ? { candidateId: item.candidateId } : {}),
      ...(item.assetIds?.length ? { assetIds: [...item.assetIds].slice(0, 20) } : {}),
      ...(item.findingCategory ? { findingCategory: item.findingCategory } : {}),
    })),
    truncated: items.length > limit,
  };
}

async function readKstarSection(
  userId: string,
  limit: number,
  conversationId: string | undefined,
  requirementId: string | undefined,
): Promise<Record<string, unknown>> {
  const all = await listKstarRequirements(userId);
  const scoped = conversationId ? all.filter((requirement) => requirement.conversationId === conversationId) : all;
  const counts = { total: scoped.length, ...countBy(scoped.map((requirement) => requirement.status)) };
  const section: Record<string, unknown> = {
    ...(conversationId ? { conversationId } : {}),
    counts,
    items: scoped.slice(0, limit).map(requirementItem),
    truncated: scoped.length > limit,
  };
  if (!requirementId) return section;

  const requirement = scoped.find((row) => row.id === requirementId);
  if (!requirement) return { ...section, detail: null };
  const card = await readEvolutionCard(userId, evolutionCardId(requirement.id)).catch(() => null);
  const review = requirement.prmReview;
  section.detail = {
    ...requirementItem(requirement),
    goalText: bounded(requirement.goalText, 2_000),
    taskId: requirement.taskId,
    createdAt: requirement.createdAt,
    ...(requirement.rHat ? {
      expectedResult: {
        summary: bounded(requirement.rHat.summary, 2_000),
        acceptanceSignals: requirement.rHat.acceptanceSignals.slice(0, 20).map((signal) => bounded(signal, 500)),
      },
    } : {}),
    ...(requirement.aar ? {
      afterActionReview: {
        keep: requirement.aar.keep.slice(0, 10).map((item) => bounded(item, 500)),
        change: requirement.aar.change.slice(0, 10).map((item) => bounded(item, 500)),
        lesson: bounded(requirement.aar.lesson, 1_000),
      },
    } : {}),
    ...(review ? {
      review: {
        ...(review.expectedResult ? { expectedResult: bounded(review.expectedResult, 500) } : {}),
        ...(review.actualResult ? { actualResult: bounded(review.actualResult, 500) } : {}),
        outcome: review.outcome,
        reason: bounded(review.reason, 1_000),
        deltaR: review.deltaR,
        deltaA: review.deltaA,
        confidence: review.confidence,
        scores: review.scores,
      },
    } : {}),
    evolution: card ? mapEvolutionCard(card) : null,
  };
  return section;
}

async function readNightlySection(userId: string, limit: number): Promise<Record<string, unknown>> {
  const run = await readKstarJsonRecord(userId, 'evolution-nightly', 'last-run').catch(() => null);
  const runId = typeof run?.runId === 'string' && safeId(run.runId) ? run.runId : '';
  const receipt = runId
    ? await readKstarJsonRecord(userId, 'evolution-nightly', runId).catch(() => null) as Record<string, unknown> | null
    : null;
  const items = Array.isArray(receipt?.items) ? receipt.items as Array<Record<string, unknown>> : [];
  const cards = await listEvolutionCards(userId);
  const windowAttempt = await readKstarJsonRecord(userId, 'evolution-nightly', 'last-window-attempt')
    .catch(() => null) as Record<string, unknown> | null;
  const noInputBlocked = cards.filter((card) => card.status === 'blocked' && isNoInputBlockedEvolutionCard(card)).length;
  return {
    lastRun: run ? {
      runId: runId || null,
      lastRunAt: run.lastRunAt ?? null,
      trigger: run.trigger ?? null,
      windowKey: run.windowKey ?? null,
      status: (receipt?.status ?? run.status) ?? null,
      reason: (receipt?.reason ?? run.reason) ?? null,
      attemptedWindowKey: (receipt?.attemptedWindowKey ?? run.attemptedWindowKey) ?? null,
      scanned: run.scanned ?? null,
      evaluated: run.evaluated ?? null,
      skipped: run.skipped ?? null,
      failed: run.failed ?? null,
      blocked: run.blocked ?? null,
      declined: run.declined ?? null,
      outcomeCounts: distribution(items.map((item) => (typeof item.outcome === 'string' ? item.outcome : 'unknown'))),
      reasonCounts: distribution(items.flatMap((item) => (Array.isArray(item.reasons) ? item.reasons.map((reason) => bounded(reason, 120)) : []))),
      ...(typeof receipt?.finishedAt === 'string' ? { finishedAt: receipt.finishedAt } : {}),
      ...(receipt?.aborted === true ? { aborted: true } : {}),
      ...(receipt?.interrupted === true ? { interrupted: true } : {}),
      items: items.slice(0, limit).map((item) => ({
        requirementId: typeof item.requirementId === 'string' ? item.requirementId : null,
        title: typeof item.title === 'string' ? item.title.slice(0, 160) : null,
        outcome: typeof item.outcome === 'string' ? item.outcome : null,
        reasons: Array.isArray(item.reasons) ? item.reasons.slice(0, 5) : [],
        targets: Array.isArray(item.targets)
          ? (item.targets as Array<Record<string, unknown>>).map((target) => ({
            kind: target.kind ?? null,
            status: target.status ?? null,
            candidateId: target.candidateId ?? null,
            skillId: target.skillId ?? null,
          }))
          : [],
      })),
      itemsTruncated: items.length > limit,
    } : null,
    counts: countBy(cards.map((card) => card.status)),
    total: cards.length,
    cards: cards.slice(0, limit).map(mapEvolutionCard),
    truncated: cards.length > limit,
    lastWindowAttempt: windowAttempt ? {
      runId: windowAttempt.runId ?? null,
      attemptedWindowKey: windowAttempt.attemptedWindowKey ?? null,
      status: windowAttempt.status ?? null,
      reason: windowAttempt.reason ?? null,
      startedAt: windowAttempt.startedAt ?? null,
      finishedAt: windowAttempt.finishedAt ?? null,
      completeWindow: windowAttempt.completeWindow === true,
      scanned: windowAttempt.scanned ?? null,
      evaluated: windowAttempt.evaluated ?? null,
      skipped: windowAttempt.skipped ?? null,
      blocked: windowAttempt.blocked ?? null,
      failed: windowAttempt.failed ?? null,
    } : null,
    diagnostics: {
      noInputBlocked,
      note: 'Blocked evolution cards without review input are system faults; they need no user action.',
    },
  };
}

function createStatusTool(opts: CognitionStatusToolsOpts): AgentTool {
  return {
    name: 'read_cognition_status',
    executionMode: 'parallel',
    description:
      '只读读取认知资产与 KSTAR 链路的现状。sections 可选：assets=本体模块/记录计数与全来源技能索引'
      + '（自建/平台/随包/外部/系统自带，只给名称与描述，认知技能标 cognition）；'
      + 'inbox=与「待我处理」同一份待确认清单（含可用动作）；'
      + 'kstar=最近需求、收口判定（forecastCheck）与复盘结论；'
      + 'nightly=夜间 KSTAR 演进子线（上次运行计数、状态 status/reason、尝试窗口 attemptedWindowKey、'
      + '逐条结果/原因分布 outcomeCounts/reasonCounts 与演进卡；分布按全量 items 统计、不受 limit 截断；'
      + 'evaluated=0 时先看 status/reason 分清 held/模型失败与正确跳过，再看 reasonCounts；'
      + 'lastWindowAttempt=最近一次窗口尝试（manual 运行不会覆盖它）；diagnostics.noInputBlocked=缺复盘类系统故障卡数，无需用户处理）；'
      + 'metrics=只读 KSTAR 与 Harness 运行观测指标（检索采纳率、写稳定性、审批率、回滚安全与耗时 P95；无样本返回 null）。'
      + '用户问「我有哪些认知资产」「待我处理里有什么」「昨晚夜间 KSTAR 跑了什么」「最近任务复盘」时，'
      + '先调用本工具并按返回内容回答，不要凭印象或说读不到；传 requirementId 可取一条需求的完整链路（含演进卡）。',
    inputSchema: {
      type: 'object',
      properties: {
        sections: {
          type: 'array',
          items: { type: 'string', enum: [...SECTIONS] },
          minItems: 1,
          uniqueItems: true,
          description: '要读取的部分；省略=全部。',
        },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '每个列表最多返回多少条，默认 20。' },
        conversationId: { type: 'string', description: '只读取这条会话的 KSTAR 需求。' },
        requirementId: { type: 'string', description: '附带的 KSTAR 需求 id；返回该条完整链路详情。' },
      },
      additionalProperties: false,
    },
    async execute(input) {
      const rawSections = input.sections;
      if (rawSections !== undefined && (!Array.isArray(rawSections) || rawSections.length === 0
        || rawSections.some((section) => !SECTIONS.includes(section as StatusSection)))) {
        return { content: 'read_cognition_status: sections 只支持 assets / inbox / kstar / nightly / metrics', isError: true };
      }
      const sections = [...new Set((rawSections ?? SECTIONS) as StatusSection[])];
      const limit = input.limit === undefined ? 20 : Number(input.limit);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
        return { content: 'read_cognition_status: limit 需为 1-50 的整数', isError: true };
      }
      const conversationId = input.conversationId === undefined ? undefined : String(input.conversationId);
      const requirementId = input.requirementId === undefined ? undefined : String(input.requirementId);
      if (conversationId !== undefined && !safeId(conversationId)) {
        return { content: 'read_cognition_status: conversationId 不合法', isError: true };
      }
      if (requirementId !== undefined && !safeId(requirementId)) {
        return { content: 'read_cognition_status: requirementId 不合法', isError: true };
      }

      const output: Record<string, unknown> = {};
      for (const section of sections) {
        try {
          if (section === 'assets') output.assets = await readAssetSection(opts.userId);
          else if (section === 'inbox') output.inbox = await readInboxSection(opts.userId, limit);
          else if (section === 'kstar') output.kstar = await readKstarSection(opts.userId, limit, conversationId, requirementId);
          else if (section === 'metrics') output.metrics = await collectKstarObservabilitySummary(opts.userId);
          else output.nightly = await readNightlySection(opts.userId, limit);
        } catch (error) {
          output[section] = { error: '读取失败' };
          log.warn('cognition status section read failed', {
            userId: maskId(opts.userId), section, error: logErrorRef(error as Error),
          });
        }
      }
      return { content: JSON.stringify({ asOf: nowIso(), sections: output }, null, 2) };
    },
  };
}

export function createCognitionStatusTools(opts: CognitionStatusToolsOpts): AgentTool[] {
  return [createStatusTool(opts)];
}
