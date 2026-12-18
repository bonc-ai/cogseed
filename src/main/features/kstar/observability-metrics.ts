/**
 * Pure read-only KSTAR & Harness observability metrics aggregator (P2c).
 *
 * Reads ONLY existing persisted ledgers, receipts, traces, and ONTOLOGY.md version
 * histories. Never creates a third knowledge base and never writes to ONTOLOGY.md,
 * SKILL.md, or any disk store.
 */
import { nowIso, safeId } from '../../storage';
import { listOntologiesMd, readOntologyMd } from '../cognition/ontology-md/store';
import {
  listOntologyQueryEmptyResults,
  listOntologyQueryReadReceipts,
  type OntologyQueryEmptyReceipt,
  type OntologyQueryReadReceipt,
} from '../cognition/ontology-shared/query-receipt';
import { listOntologyUsageReceipts } from '../cognition/ontology-shared/usage-receipt';
import { listCognitionScanProposals } from '../cognition/scan/store';
import { readSkillTaskUsage } from '../cognition/skill-task-usage';
import { listRecallJsonlRecords } from '../recall/store';
import { listKstarEpisodes, listKstarJsonRecords } from './episode-store';
import { listEvolutionCards } from './evolution-card';
import { listKstarRequirements } from './requirement-store';
import { readKstarReview } from './review-service';
import { listRunTraces } from './run-trace-store';
import { collectTaskSkillUsage } from './skill-usage';
import type { KstarEpisodeRecord, KstarReviewRecord } from './types';

export interface KstarObservabilitySummary {
  asOf: string;
  retrieval: {
    standingExposureCount: number;
    readReceiptCount: number;
    readRecordCount: number;
    usageReceiptCount: number;
    emptyResultCount: number;
    adoptionRate: number | null;
    sampleCount: number;
  };
  writeStability: {
    ontologyMd: {
      documentCount: number;
      totalVersions: number;
      byActor: { user: number; system: number; migration: number };
      rollbackCount: number;
      proposalOutcomes: { applied: number; superseded: number; rejected: number; pending: number };
      directWriteConflicts: null;
      gateBlocks: null;
      sampleCount: number;
    };
    skills: {
      evolutionTargets: {
        applied: number;
        awaitingConfirmation: number;
        rejected: number;
        failed: number;
        rolledBack: number;
        skipped: number;
      };
      proposalOutcomes: { applied: number; superseded: number; rejected: number; pending: number };
      taskUsage: { skillCount: number; totalTasks: number; succeededTasks: number };
      sampleCount: number;
    };
  };
  evolutionApproval: {
    proposals: {
      total: number;
      pendingReview: number;
      applied: number;
      rejected: number;
      superseded: number;
      approvalRate: number | null;
      labeledApprovalCount: number;
    };
    reviews: {
      total: number;
      confirmed: number;
      pending: number;
      rejected: number;
      skipped: number;
      labeledApprovalCount: number;
      byOutcome: Record<string, number>;
      byAttribution: Record<string, number>;
    };
  };
  regressionSafety: {
    observedTotal: number;
    watching: number;
    healthy: number;
    rolledBack: number;
    rollbackBlocked: number;
    rollbackRate: number | null;
    skillRolledBack: number;
  };
  latencyAndCost: {
    turnCount: number;
    failedTurns: number;
    cancelledTurns: number;
    toolCallTotal: number;
    toolFailureCount: number;
    toolRetryCount: number;
    userAcceptedCount: number;
    userRejectedCount: number;
    episodeCount: number;
    requirementCount: number;
    durationP95Ms: number | null;
    durationSampleCount: number;
    tokenCost: null;
    sampleCount: number;
  };
}

function computeP95(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return sorted[idx];
}

function incrementCount(map: Record<string, number>, key: string | undefined): void {
  const clean = typeof key === 'string' && key.trim() ? key.trim() : 'unknown';
  map[clean] = (map[clean] ?? 0) + 1;
}

async function readAllQueryReceipts(
  userId: string,
  episodes: readonly KstarEpisodeRecord[],
  runTraceTurnIds: readonly string[],
): Promise<{ readReceipts: OntologyQueryReadReceipt[]; emptyResults: OntologyQueryEmptyReceipt[] }> {
  const [rawReads, rawEmpties] = await Promise.all([
    listRecallJsonlRecords(userId, 'ontology-query-receipts', 'events', 0, { skipMalformedLines: true }).catch(() => []),
    listRecallJsonlRecords(userId, 'ontology-query-attempts', 'events', 0, { skipMalformedLines: true }).catch(() => []),
  ]);

  const readById = new Map<string, OntologyQueryReadReceipt>();
  for (const row of rawReads) {
    if (
      row
      && row.schemaVersion === 1
      && row.ownerId === userId
      && row.status === 'result_produced'
      && typeof row.id === 'string'
      && Array.isArray(row.recordRefs)
    ) {
      readById.set(row.id, row as unknown as OntologyQueryReadReceipt);
    }
  }

  const emptyById = new Map<string, OntologyQueryEmptyReceipt>();
  for (const row of rawEmpties) {
    if (
      row
      && row.schemaVersion === 1
      && row.ownerId === userId
      && row.status === 'empty_result'
      && typeof row.id === 'string'
    ) {
      emptyById.set(row.id, row as unknown as OntologyQueryEmptyReceipt);
    }
  }

  // Fallback for unit-test mocks or callers that stub `query-receipt.ts` without backing JSONL files.
  if (readById.size === 0 || emptyById.size === 0) {
    const candidateRunIds = new Set<string>(runTraceTurnIds);
    for (const ep of episodes.slice(0, 50)) {
      if (ep.taskRunId) candidateRunIds.add(ep.taskRunId);
      if (ep.taskId) candidateRunIds.add(ep.taskId);
    }
    const runIds = [...candidateRunIds].filter((id) => safeId(id)).slice(0, 50);
    if (runIds.length > 0) {
      await Promise.all(runIds.map(async (runId) => {
        if (readById.size === 0) {
          const rows = await listOntologyQueryReadReceipts(userId, runId).catch(() => []);
          for (const r of rows) readById.set(r.id, r);
        }
        if (emptyById.size === 0) {
          const rows = await listOntologyQueryEmptyResults(userId, runId).catch(() => []);
          for (const r of rows) emptyById.set(r.id, r);
        }
      }));
    }
  }

  return {
    readReceipts: [...readById.values()],
    emptyResults: [...emptyById.values()],
  };
}

export async function collectKstarObservabilitySummary(userId: string): Promise<KstarObservabilitySummary> {
  if (!safeId(userId)) throw new Error('invalid observability user');

  const [
    episodes,
    rawReviews,
    requirements,
    usageReceipts,
    skillTaskUsageMap,
    proposals,
    cards,
    runTraces,
  ] = await Promise.all([
    listKstarEpisodes(userId).catch(() => []),
    listKstarJsonRecords(userId, 'reviews').catch(() => []),
    listKstarRequirements(userId).catch(() => []),
    listOntologyUsageReceipts(userId).catch(() => []),
    readSkillTaskUsage(userId).catch(() => ({})),
    listCognitionScanProposals(userId).catch(() => []),
    listEvolutionCards(userId).catch(() => []),
    listRunTraces(userId, { days: 30, limit: 1_000 }).catch(() => []),
  ]);

  const runTraceTurnIds = runTraces
    .map((t) => (typeof t.turnId === 'string' ? t.turnId : ''))
    .filter((id) => Boolean(id));

  const { readReceipts, emptyResults } = await readAllQueryReceipts(userId, episodes, runTraceTurnIds);

  // ── 1. Retrieval ──
  const standingExposureCount = runTraces.filter(
    (t) => t.kind === 'turn' && Array.isArray(t.ontologyStandingIds) && t.ontologyStandingIds.length > 0,
  ).length;
  const readReceiptCount = readReceipts.length;
  const readRecordCount = readReceipts.reduce(
    (sum, receipt) => sum + (Array.isArray(receipt.recordRefs) ? receipt.recordRefs.length : 0),
    0,
  );
  const usageReceiptCount = usageReceipts.length;
  const emptyResultCount = emptyResults.length;
  const adoptionRate = readRecordCount > 0 ? usageReceiptCount / readRecordCount : null;

  // ── 2. Write Stability ──
  let ontSummaries: ReturnType<typeof listOntologiesMd> = [];
  try {
    ontSummaries = listOntologiesMd(userId, { includeArchived: true });
  } catch {
    ontSummaries = [];
  }
  const byActor = { user: 0, system: 0, migration: 0 };
  let totalVersions = 0;
  let rollbackCount = 0;
  let documentCount = 0;
  for (const summary of ontSummaries) {
    let doc: ReturnType<typeof readOntologyMd> = null;
    try {
      doc = readOntologyMd(userId, summary.id);
    } catch {
      doc = null;
    }
    if (!doc) continue;
    documentCount += 1;
    for (const v of doc.versions) {
      totalVersions += 1;
      if (v.actor === 'user') byActor.user += 1;
      else if (v.actor === 'system') byActor.system += 1;
      else if (v.actor === 'migration') byActor.migration += 1;
      if (typeof v.summary === 'string' && v.summary.includes('回退')) {
        rollbackCount += 1;
      }
    }
  }

  const ontProposalOutcomes = { applied: 0, superseded: 0, rejected: 0, pending: 0 };
  const skillProposalOutcomes = { applied: 0, superseded: 0, rejected: 0, pending: 0 };
  for (const p of proposals) {
    const isSkill = Boolean(p.skillPatch || p.target?.kind === 'skill' || p.createRecord?.kind === 'skill');
    const bucket = isSkill ? skillProposalOutcomes : ontProposalOutcomes;
    if (p.status === 'applied') bucket.applied += 1;
    else if (p.status === 'superseded') bucket.superseded += 1;
    else if (p.status === 'rejected') bucket.rejected += 1;
    else if (p.status === 'pending_review') bucket.pending += 1;
  }

  const skillEvoTargets = {
    applied: 0,
    awaitingConfirmation: 0,
    rejected: 0,
    failed: 0,
    rolledBack: 0,
    skipped: 0,
  };
  let observedTotal = 0;
  let watching = 0;
  let healthy = 0;
  let rolledBack = 0;
  let rollbackBlocked = 0;
  let skillRolledBack = 0;

  for (const card of cards) {
    for (const target of card.targets) {
      if (target.kind === 'skill') {
        if (target.status === 'applied') skillEvoTargets.applied += 1;
        else if (target.status === 'awaiting_confirmation') skillEvoTargets.awaitingConfirmation += 1;
        else if (target.status === 'rejected') skillEvoTargets.rejected += 1;
        else if (target.status === 'failed') skillEvoTargets.failed += 1;
        else if (target.status === 'rolled_back') {
          skillEvoTargets.rolledBack += 1;
          skillRolledBack += 1;
        } else if (target.status === 'skipped') {
          skillEvoTargets.skipped += 1;
        }
      } else if (target.kind === 'ontology' && target.observation) {
        observedTotal += 1;
        if (target.observation.status === 'watching') watching += 1;
        else if (target.observation.status === 'healthy') healthy += 1;
        else if (target.observation.status === 'rolled_back') rolledBack += 1;
        else if (target.observation.status === 'rollback_blocked') rollbackBlocked += 1;
      }
    }
  }

  // Merge recall skill usage + episode skill signals (when recall usage has no entry for a skill).
  const skillUsageRows = { ...skillTaskUsageMap };
  const skillSignalTasks = new Map<string, number>();
  for (const [skillId, stats] of Object.entries(skillUsageRows)) {
    skillSignalTasks.set(skillId, stats.tasks);
  }
  if (episodes.length > 0 && Object.keys(skillUsageRows).length === 0) {
    const recentEpisodes = episodes.slice(0, 50);
    const usages = await Promise.all(
      recentEpisodes.map((ep) => collectTaskSkillUsage(userId, ep).catch(() => undefined)),
    );
    for (const usage of usages) {
      if (!usage) continue;
      for (const [skillId, entry] of Object.entries(usage)) {
        const invokedTurns = typeof (entry as { invokedTurns?: unknown } | undefined)?.invokedTurns === 'number'
          ? (entry as { invokedTurns: number }).invokedTurns
          : 0;
        skillSignalTasks.set(skillId, (skillSignalTasks.get(skillId) ?? 0) + (invokedTurns > 0 ? 1 : 1));
      }
    }
  }
  const skillTotalTasks = Object.keys(skillUsageRows).length > 0
    ? Object.values(skillUsageRows).reduce((sum, s) => sum + s.tasks, 0)
    : [...skillSignalTasks.values()].reduce((sum, n) => sum + n, 0);
  const skillSucceededTasks = Object.values(skillUsageRows).reduce((sum, s) => sum + s.succeededTasks, 0);

  // ── 3. Evolution Approval & Reviews ──
  const propPending = proposals.filter((p) => p.status === 'pending_review').length;
  const propApplied = proposals.filter((p) => p.status === 'applied').length;
  const propRejected = proposals.filter((p) => p.status === 'rejected').length;
  const propSuperseded = proposals.filter((p) => p.status === 'superseded').length;
  const propLabeledCount = propApplied + propRejected;
  const propApprovalRate = propLabeledCount > 0 ? propApplied / propLabeledCount : null;

  const reviews: KstarReviewRecord[] = [];
  for (const raw of rawReviews) {
    const epId = typeof raw.episodeId === 'string'
      ? raw.episodeId
      : typeof raw.id === 'string' && raw.id.startsWith('ksr-') ? raw.id.slice(4) : '';
    if (epId) {
      const validated = await readKstarReview(userId, epId).catch(() => null);
      if (validated) {
        reviews.push(validated);
        continue;
      }
    }
    if (typeof raw.outcome === 'string' && typeof raw.attribution === 'string') {
      reviews.push(raw as unknown as KstarReviewRecord);
    }
  }

  let revConfirmed = 0;
  let revPending = 0;
  let revRejected = 0;
  let revSkipped = 0;
  const byOutcome: Record<string, number> = {};
  const byAttribution: Record<string, number> = {};
  for (const r of reviews) {
    incrementCount(byOutcome, r.outcome);
    incrementCount(byAttribution, r.attribution);
    if (r.reviewStatus === 'confirmed' || (!r.reviewStatus && r.reviewState === 'confirmed')) {
      revConfirmed += 1;
    } else if (r.reviewStatus === 'rejected') {
      revRejected += 1;
    } else if (r.reviewStatus === 'skipped' || (!r.reviewStatus && r.reviewState === 'unknown')) {
      revSkipped += 1;
    } else {
      revPending += 1;
    }
  }

  // ── 4. Regression Safety ──
  const rollbackRate = observedTotal > 0 ? rolledBack / observedTotal : null;

  // ── 5. Latency & Cost ──
  let turnCount = 0;
  let failedTurns = 0;
  let cancelledTurns = 0;
  let toolCallTotal = 0;
  let toolFailureCount = 0;
  let toolRetryCount = 0;
  let userAcceptedCount = 0;
  let userRejectedCount = 0;
  const durationSamples: number[] = [];

  for (const trace of runTraces) {
    if (trace.kind === 'user_reaction') {
      if (trace.reaction === 'accepted') userAcceptedCount += 1;
      else if (trace.reaction === 'rejected') userRejectedCount += 1;
      continue;
    }
    if (trace.kind !== 'turn') continue;
    turnCount += 1;
    if (trace.status === 'failed') failedTurns += 1;
    else if (trace.status === 'cancelled') cancelledTurns += 1;
    if (typeof trace.toolTotal === 'number' && Number.isFinite(trace.toolTotal) && trace.toolTotal > 0) {
      toolCallTotal += trace.toolTotal;
    }
    if (Array.isArray(trace.toolFailures)) {
      for (const item of trace.toolFailures) {
        if (item && typeof item.count === 'number' && Number.isFinite(item.count) && item.count > 0) {
          toolFailureCount += item.count;
        }
      }
    }
    if (Array.isArray(trace.toolRetries)) {
      for (const item of trace.toolRetries) {
        if (item && typeof item.count === 'number' && Number.isFinite(item.count) && item.count > 0) {
          toolRetryCount += item.count;
        }
      }
    }
    const rawDuration = (trace as Record<string, unknown>).durationMs;
    if (typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration >= 0) {
      durationSamples.push(rawDuration);
    }
  }

  for (const ep of episodes) {
    const d = ep.r?.durationMs;
    if (typeof d === 'number' && Number.isFinite(d) && d >= 0) {
      durationSamples.push(d);
    }
  }

  const durationP95Ms = computeP95(durationSamples);

  const ontProposalTotal = ontProposalOutcomes.applied + ontProposalOutcomes.superseded
    + ontProposalOutcomes.rejected + ontProposalOutcomes.pending;
  const skillTargetTotal = skillEvoTargets.applied + skillEvoTargets.awaitingConfirmation
    + skillEvoTargets.rejected + skillEvoTargets.failed + skillEvoTargets.rolledBack + skillEvoTargets.skipped;
  const skillProposalTotal = skillProposalOutcomes.applied + skillProposalOutcomes.superseded
    + skillProposalOutcomes.rejected + skillProposalOutcomes.pending;

  return {
    asOf: nowIso(),
    retrieval: {
      standingExposureCount,
      readReceiptCount,
      readRecordCount,
      usageReceiptCount,
      emptyResultCount,
      adoptionRate,
      sampleCount: readReceiptCount + emptyResultCount + standingExposureCount,
    },
    writeStability: {
      ontologyMd: {
        documentCount,
        totalVersions,
        byActor,
        rollbackCount,
        proposalOutcomes: ontProposalOutcomes,
        directWriteConflicts: null,
        gateBlocks: null,
        sampleCount: totalVersions + ontProposalTotal,
      },
      skills: {
        evolutionTargets: skillEvoTargets,
        proposalOutcomes: skillProposalOutcomes,
        taskUsage: {
          skillCount: skillSignalTasks.size,
          totalTasks: skillTotalTasks,
          succeededTasks: skillSucceededTasks,
        },
        sampleCount: skillTargetTotal + skillProposalTotal + skillTotalTasks,
      },
    },
    evolutionApproval: {
      proposals: {
        total: proposals.length,
        pendingReview: propPending,
        applied: propApplied,
        rejected: propRejected,
        superseded: propSuperseded,
        approvalRate: propApprovalRate,
        labeledApprovalCount: propLabeledCount,
      },
      reviews: {
        total: reviews.length,
        confirmed: revConfirmed,
        pending: revPending,
        rejected: revRejected,
        skipped: revSkipped,
        labeledApprovalCount: revConfirmed + revRejected,
        byOutcome,
        byAttribution,
      },
    },
    regressionSafety: {
      observedTotal,
      watching,
      healthy,
      rolledBack,
      rollbackBlocked,
      rollbackRate,
      skillRolledBack,
    },
    latencyAndCost: {
      turnCount,
      failedTurns,
      cancelledTurns,
      toolCallTotal,
      toolFailureCount,
      toolRetryCount,
      userAcceptedCount,
      userRejectedCount,
      episodeCount: episodes.length,
      requirementCount: requirements.length,
      durationP95Ms,
      durationSampleCount: durationSamples.length,
      tokenCost: null,
      sampleCount: turnCount + episodes.length,
    },
  };
}
