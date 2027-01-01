/**
 * 对话内的认知资产 / KSTAR 链路只读视图（单轨）。
 *
 * 读取 ONTOLOGY.md + 技能索引、统一审批提案（CognitionProposal）、
 * BOT 任务信封（BotTaskKstarEnvelope）、夜间巡检记录与观测汇总。
 */
import type { AgentTool } from '#core-agent';
import { createLogger } from '../../logger';
import { nowIso, safeId } from '../../storage';
import { logErrorRef, maskId } from '../../util/log-redact';
import { listOntologiesMd } from '../../features/cognition/ontology-md/store';
import { listOpenCognitionScanProposals } from '../../features/cognition/scan/proposals';
import { listSkillCapabilityIndexForUser } from '../../features/skills';
import { findBotKstarEnvelopeByTaskOrRun, listBotKstarEnvelopes } from '../../features/kstar/envelope-store';
import type { BotTaskKstarEnvelopeRecord } from '../../features/kstar/envelope-types';
import { listOntologyObservations } from '../../features/kstar/evolution-ontology-observation';
import { collectKstarObservabilitySummary } from '../../features/kstar/observability-metrics';
import { readKstarJsonRecord } from '../../features/kstar/record-store';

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

async function readAssetSection(userId: string): Promise<Record<string, unknown>> {
  const degraded: string[] = [];
  let ontology: Record<string, unknown>;
  try {
    const all = listOntologiesMd(userId, { includeArchived: true });
    const visible = all.filter((row) => row.scope === 'personal' && row.access === 'task');
    const active = visible.filter((row) => row.status === 'active');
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
      modules: active.slice(0, 50).map((row) => ({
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
  const proposals = await listOpenCognitionScanProposals(userId);
  return {
    total: proposals.length,
    counts: {
      confirm: proposals.length,
      lowDisturbance: 0,
      byKind: countBy(proposals.map((p) => p.action)),
    },
    items: proposals.slice(0, limit).map((p) => ({
      id: `scan:${p.id}`,
      kind: 'scan_adjustment',
      urgency: 'confirm',
      title: bounded(p.target?.title || p.summary || p.id, 200),
      detail: bounded(p.summary, 500),
      actions: ['approve', 'reject'],
      ...(p.target?.id ? { assetId: p.target.id } : {}),
      ...(p.sourceBotId ? { sourceBotId: p.sourceBotId } : {}),
      ...(p.sourceSpaceId ? { sourceSpaceId: p.sourceSpaceId } : {}),
    })),
    truncated: proposals.length > limit,
  };
}

function envelopeItem(envelope: BotTaskKstarEnvelopeRecord): Record<string, unknown> {
  return {
    id: envelope.id,
    phase: envelope.phase,
    triggerKind: envelope.triggerKind,
    engineTrack: envelope.engineTrack,
    ...(envelope.botId ? { botId: envelope.botId } : {}),
    ...(envelope.spaceId ? { spaceId: envelope.spaceId } : {}),
    ...(envelope.conversationId ? { conversationId: envelope.conversationId } : {}),
    ...(envelope.cogseedTaskId ? { cogseedTaskId: envelope.cogseedTaskId } : {}),
    title: bounded(envelope.title, 200),
    goal: bounded(envelope.goalText, 300),
    updatedAt: envelope.updatedAt,
    ...(envelope.closedAt ? { closedAt: envelope.closedAt } : {}),
    ...(envelope.forecast ? { expectedResult: bounded(envelope.forecast.summary, 300) } : {}),
    ...(envelope.terminalVerdict ? { terminalVerdict: envelope.terminalVerdict.verdict } : {}),
    ...(envelope.userConfirmation ? { userConfirmation: envelope.userConfirmation.status } : {}),
    ...(envelope.review ? {
      review: {
        status: envelope.review.status,
        ...(envelope.review.outcome ? { outcome: envelope.review.outcome } : {}),
        ...(envelope.review.attribution ? { attribution: envelope.review.attribution } : {}),
        ...(envelope.review.attributionScope ? { attributionScope: envelope.review.attributionScope } : {}),
        ...(envelope.review.reason ? { reason: bounded(envelope.review.reason, 500) } : {}),
        ...(envelope.review.evidenceGrade ? { evidenceGrade: envelope.review.evidenceGrade } : {}),
        ...(envelope.review.heldReason ? { heldReason: envelope.review.heldReason } : {}),
      },
    } : {}),
    ...(envelope.proposalIds?.length ? { proposalIds: envelope.proposalIds.slice(0, 10) } : {}),
  };
}

function envelopeDetailItem(envelope: BotTaskKstarEnvelopeRecord): Record<string, unknown> {
  return {
    ...envelopeItem(envelope),
    goalText: bounded(envelope.goalText, 2_000),
    createdAt: envelope.createdAt,
    ...(envelope.rootRunId ? { rootRunId: envelope.rootRunId } : {}),
    ...(envelope.openSource ? { openSource: envelope.openSource } : {}),
    learningPolicy: envelope.learningPolicy,
    ...(envelope.forecast ? {
      forecast: {
        summary: bounded(envelope.forecast.summary, 2_000),
        acceptanceSignals: envelope.forecast.acceptanceSignals.slice(0, 20).map((s) => bounded(s, 500)),
        source: envelope.forecast.source,
        frozenAt: envelope.forecast.frozenAt,
      },
    } : {}),
    knowledge: {
      l1RuleCount: envelope.knowledge.l1RuleIds.length,
      l2ReadRefs: envelope.knowledge.l2ReadRefs.slice(0, 20),
      invokedSkills: envelope.knowledge.invokedSkills.slice(0, 20).map((s) => ({
        skillId: s.skillId,
        ...(s.version ? { version: s.version } : {}),
        ...(s.status ? { status: s.status } : {}),
      })),
      directWrites: envelope.knowledge.directWrites.slice(0, 20),
    },
    evidence: {
      finalStatus: envelope.evidence.finalStatus ?? null,
      toolCallCount: envelope.evidence.toolCalls.length,
      failedToolCount: envelope.evidence.toolCalls.filter((c) => c.status === 'error').length,
      producedFiles: envelope.evidence.producedFiles.slice(0, 20),
      writeReceipts: envelope.evidence.writeReceipts.slice(0, 20),
      ...(envelope.evidence.failureCode ? { failureCode: envelope.evidence.failureCode } : {}),
      ...(envelope.evidence.durationMs !== undefined ? { durationMs: envelope.evidence.durationMs } : {}),
    },
    ...(envelope.terminalVerdict ? { terminalVerdictDetail: envelope.terminalVerdict } : {}),
    ...(envelope.userConfirmation ? { userConfirmationDetail: envelope.userConfirmation } : {}),
    ...(envelope.legacyRequirementId ? { legacyRequirementId: envelope.legacyRequirementId } : {}),
    ...(envelope.legacyEpisodeId ? { legacyEpisodeId: envelope.legacyEpisodeId } : {}),
  };
}

async function readKstarSection(
  userId: string,
  limit: number,
  conversationId: string | undefined,
  requirementId: string | undefined,
  taskId: string | undefined,
): Promise<Record<string, unknown>> {
  const envelopes = await listBotKstarEnvelopes(userId, conversationId ? { conversationId } : {})
    .catch(() => [] as BotTaskKstarEnvelopeRecord[]);
  const envelopeCounts = {
    total: envelopes.length,
    pendingConfirm: envelopes.filter((env) => env.userConfirmation?.status === 'pending').length,
    ...countBy(envelopes.map((env) => env.phase)),
  };
  const section: Record<string, unknown> = {
    ...(conversationId ? { conversationId } : {}),
    counts: envelopeCounts,
    items: envelopes.slice(0, limit).map(envelopeItem),
    truncated: envelopes.length > limit,
    envelopes: {
      counts: envelopeCounts,
      items: envelopes.slice(0, limit).map(envelopeItem),
      truncated: envelopes.length > limit,
    },
  };

  const matchesConversationScope = (env: BotTaskKstarEnvelopeRecord | null): BotTaskKstarEnvelopeRecord | null => (
    env && (!conversationId || env.conversationId === conversationId) ? env : null
  );

  const lookupId = taskId || requirementId;
  if (lookupId) {
    const matchedEnvelope = matchesConversationScope(
      await findBotKstarEnvelopeByTaskOrRun(userId, {
        envelopeId: lookupId,
        cogseedTaskId: lookupId,
        rootRunId: lookupId,
      }).catch(() => null),
    );
    const detail = matchedEnvelope ? envelopeDetailItem(matchedEnvelope) : null;
    if (taskId) section.envelopeDetail = detail;
    if (requirementId) section.detail = detail;
  }
  return section;
}

async function readNightlySection(userId: string, limit: number): Promise<Record<string, unknown>> {
  const [run, windowAttempt, observations] = await Promise.all([
    readKstarJsonRecord(userId, 'evolution-nightly', 'last-run').catch(() => null),
    readKstarJsonRecord(userId, 'evolution-nightly', 'last-window-attempt').catch(() => null) as Promise<Record<string, unknown> | null>,
    listOntologyObservations(userId).catch(() => []),
  ]);
  const runId = typeof run?.runId === 'string' && safeId(run.runId) ? run.runId : '';
  const receipt = runId
    ? await readKstarJsonRecord(userId, 'evolution-nightly', runId).catch(() => null) as Record<string, unknown> | null
    : null;
  const items = Array.isArray(receipt?.items) ? receipt.items as Array<Record<string, unknown>> : [];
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
        title: typeof item.title === 'string' ? item.title.slice(0, 160) : null,
        outcome: typeof item.outcome === 'string' ? item.outcome : null,
        reasons: Array.isArray(item.reasons) ? item.reasons.slice(0, 5) : [],
        targets: Array.isArray(item.targets)
          ? (item.targets as Array<Record<string, unknown>>).map((target) => ({
            kind: target.kind ?? null,
            status: target.status ?? null,
            proposalId: target.proposalId ?? target.candidateId ?? null,
            skillId: target.skillId ?? null,
          }))
          : [],
      })),
      itemsTruncated: items.length > limit,
    } : null,
    counts: countBy(observations.map((obs) => obs.status)),
    total: observations.length,
    observations: observations.slice(0, limit).map((obs) => ({
      id: obs.id,
      ontologyId: obs.ontologyId,
      status: obs.status,
      baselineRevision: obs.baselineRevision,
      appliedRevision: obs.appliedRevision,
      since: obs.since,
      until: obs.until,
    })),
    truncated: observations.length > limit,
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
  };
}

function createStatusTool(opts: CognitionStatusToolsOpts): AgentTool {
  return {
    name: 'read_cognition_status',
    executionMode: 'parallel',
    description:
      '只读读取认知资产与 KSTAR 链路的现状。sections 可选：assets=本体模块/记录计数与全来源技能索引；'
      + 'inbox=与「待我处理」同一份待确认提案清单（含可用动作）；'
      + 'kstar=最近 BOT 任务信封（envelopes，含预期/实绩/收口/复盘/待确认数）；'
      + 'nightly=夜间 KSTAR 演进子线（上次运行计数、状态、逐条结果与回归观察）；'
      + 'metrics=只读 KSTAR 与 Harness 运行观测指标（检索采纳率、写稳定性、审批率、回滚安全与耗时 P95）。',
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
        conversationId: { type: 'string', description: '只读取这条会话的 KSTAR 任务信封。' },
        requirementId: { type: 'string', description: '附带的信封或历史需求 id；返回单条详情。' },
        taskId: { type: 'string', description: '附带的 BOT 任务或信封 id（cogseedTaskId / rootRunId / envelopeId）；返回该条任务信封完整链路。' },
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
      const taskId = input.taskId === undefined ? undefined : String(input.taskId);
      if (conversationId !== undefined && !safeId(conversationId)) {
        return { content: 'read_cognition_status: conversationId 不合法', isError: true };
      }
      if (requirementId !== undefined && !safeId(requirementId)) {
        return { content: 'read_cognition_status: requirementId 不合法', isError: true };
      }
      if (taskId !== undefined && !safeId(taskId)) {
        return { content: 'read_cognition_status: taskId 不合法', isError: true };
      }

      const output: Record<string, unknown> = {};
      for (const section of sections) {
        try {
          if (section === 'assets') output.assets = await readAssetSection(opts.userId);
          else if (section === 'inbox') output.inbox = await readInboxSection(opts.userId, limit);
          else if (section === 'kstar') output.kstar = await readKstarSection(opts.userId, limit, conversationId, requirementId, taskId);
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
