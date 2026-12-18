/**
 * P3-3: Bayesian Beta-Binomial observation & SPRT sequential testing +
 * L2-receipt-based multi-asset incremental attribution for KSTAR ontology evolution.
 *
 * Fixes the legacy `worse >= 2 && better === 0` blind spot: even after one or
 * more positive/neutral uses, subsequent degradation updates the Beta posterior
 * and SPRT log-likelihood ratio until rollback is triggered. Conversely,
 * sustained clean uses converge early to `healthy` before the 7-day window ends.
 */

export type BayesianObservationDecision = 'rollback' | 'healthy' | 'watching';

export interface BayesianObservationCounts {
  worse: number;
  better: number;
  uses?: number;
}

export interface BayesianObservationConfig {
  /** Beta prior alpha (pseudo-count of degradation outcomes). Default 1. */
  priorAlpha?: number;
  /** Beta prior beta (pseudo-count of clean/non-degraded outcomes). Default 1. */
  priorBeta?: number;
  /** Null hypothesis H0 degradation rate (healthy baseline). Default 0.10. */
  h0DegradationRate?: number;
  /** Alternative hypothesis H1 degradation rate (degraded change). Default 0.55. */
  h1DegradationRate?: number;
  /** Type I error rate (false rollback probability). Default 0.05. */
  alphaError?: number;
  /** Type II error rate (missed degradation probability). Default 0.15. */
  betaError?: number;
  /** Minimum confirmed uses before rollback can fire. Default 2. */
  minUsesForRollback?: number;
  /** Minimum confirmed uses before early healthy convergence can fire. Default 3. */
  minUsesForHealthy?: number;
}

export const DEFAULT_BAYESIAN_OBSERVATION_CONFIG: Required<BayesianObservationConfig> = {
  priorAlpha: 1,
  priorBeta: 1,
  h0DegradationRate: 0.10,
  h1DegradationRate: 0.55,
  alphaError: 0.05,
  betaError: 0.15,
  minUsesForRollback: 2,
  minUsesForHealthy: 3,
};

export interface BayesianObservationResult {
  decision: BayesianObservationDecision;
  worse: number;
  clean: number;
  uses: number;
  posteriorAlpha: number;
  posteriorBeta: number;
  posteriorMean: number;
  posteriorVariance: number;
  /** P(theta > midpoint | data) where midpoint = (h0 + h1) / 2. */
  degradationTailProb: number;
  llr: number;
  upperBound: number;
  lowerBound: number;
  reason: string;
}

function clampProb(value: number, eps = 1e-6): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(eps, Math.min(1 - eps, value));
}

function logGamma(z: number): number {
  const g = 7;
  const p = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI) - Math.log(Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const shifted = z - 1;
  let x = p[0];
  for (let i = 1; i < g + 2; i += 1) {
    x += p[i] / (shifted + i);
  }
  const t = shifted + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (shifted + 0.5) * Math.log(t) - t + Math.log(x);
}

function betacf(a: number, b: number, x: number): number {
  const maxIter = 200;
  const eps = 3e-7;
  const fpmin = 1e-30;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpmin) d = fpmin;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIter; m += 1) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < eps) break;
  }
  return h;
}

/** Regularized incomplete beta I_x(a, b) = P(Beta(a, b) <= x). */
export function betaCdf(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betacf(a, b, x)) / a;
  }
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/**
 * Evaluate observation outcomes using Beta-Binomial posterior updating and SPRT.
 */
export function evaluateBayesianObservation(
  counts: BayesianObservationCounts,
  config: BayesianObservationConfig = {},
): BayesianObservationResult {
  const cfg = { ...DEFAULT_BAYESIAN_OBSERVATION_CONFIG, ...config };
  const h0 = clampProb(cfg.h0DegradationRate, 1e-4);
  const h1 = Math.max(h0 + 1e-3, clampProb(cfg.h1DegradationRate, 1e-4));
  const alphaErr = clampProb(cfg.alphaError, 1e-4);
  const betaErr = clampProb(cfg.betaError, 1e-4);

  const worse = Math.max(0, Number.isFinite(counts.worse) ? counts.worse : 0);
  const better = Math.max(0, Number.isFinite(counts.better) ? counts.better : 0);
  const uses = Math.max(worse + better, Number.isFinite(counts.uses) ? Number(counts.uses) : worse + better);
  const clean = Math.max(better, uses - worse);

  const posteriorAlpha = Math.max(1e-3, cfg.priorAlpha) + worse;
  const posteriorBeta = Math.max(1e-3, cfg.priorBeta) + clean;
  const sum = posteriorAlpha + posteriorBeta;
  const posteriorMean = posteriorAlpha / sum;
  const posteriorVariance = (posteriorAlpha * posteriorBeta) / (sum * sum * (sum + 1));

  const midpoint = (h0 + h1) / 2;
  const degradationTailProb = Math.max(0, Math.min(1, 1 - betaCdf(midpoint, posteriorAlpha, posteriorBeta)));

  const llrWorse = Math.log(h1 / h0);
  const llrClean = Math.log((1 - h1) / (1 - h0));
  const llr = worse * llrWorse + clean * llrClean;

  const upperBound = Math.log((1 - betaErr) / alphaErr);
  const lowerBound = Math.log(betaErr / (1 - alphaErr));

  let decision: BayesianObservationDecision = 'watching';
  let reason = 'sprt_inconclusive';
  if (uses >= cfg.minUsesForRollback && llr >= upperBound) {
    decision = 'rollback';
    reason = 'sprt_degradation_threshold_crossed';
  } else if (uses >= cfg.minUsesForHealthy && llr <= lowerBound) {
    decision = 'healthy';
    reason = 'sprt_healthy_convergence';
  }

  return {
    decision,
    worse,
    clean,
    uses,
    posteriorAlpha,
    posteriorBeta,
    posteriorMean,
    posteriorVariance,
    degradationTailProb,
    llr,
    upperBound,
    lowerBound,
    reason,
  };
}

export interface ObservationTaskEvidence {
  taskRunId: string;
  outcome: 'worse' | 'better' | 'neutral' | 'unclear';
  /** L2 ontology query read receipt recordIds observed in this task. */
  readRefIds?: readonly string[];
  /** L2 ontology usage receipt recordIds cited in this task. */
  usedRefIds?: readonly string[];
  /** Skills invoked/used during this task. */
  usedSkillIds?: readonly string[];
  /** True when deterministic/tool telemetry attributes failure to external tools/environment. */
  externalToolFailure?: boolean;
  /** Explicit override indicating whether the target version under watch was used. */
  targetUsed?: boolean;
}

export interface ConfoundingAssetAttribution {
  id: string;
  baselineWorseRate: number;
  baselineUses: number;
  coOccurredWorseCount: number;
}

export interface IncrementalAttributionResult {
  targetRecordIds: string[];
  treatmentTasks: number;
  baselineTasks: number;
  rawCounts: { worse: number; better: number; uses: number };
  effectiveCounts: { worse: number; better: number; uses: number };
  isolatedExternalFailures: number;
  confoundingSkills: ConfoundingAssetAttribution[];
  confoundingAssets: ConfoundingAssetAttribution[];
  treatmentWorseRate: number;
  baselineWorseRate: number;
  incrementalWorseDelta: number;
}

function taskUsedTarget(task: ObservationTaskEvidence, targetSet: ReadonlySet<string>): boolean {
  if (typeof task.targetUsed === 'boolean') return task.targetUsed;
  const refs = task.usedRefIds && task.usedRefIds.length > 0
    ? task.usedRefIds
    : (task.readRefIds ?? []);
  return refs.some((id) => targetSet.has(id));
}

function buildBaselineRateMap(
  baseline: readonly ObservationTaskEvidence[],
  selector: (task: ObservationTaskEvidence) => readonly string[],
): Map<string, { worse: number; total: number }> {
  const stats = new Map<string, { worse: number; total: number }>();
  for (const task of baseline) {
    if (task.externalToolFailure) continue;
    const seen = new Set(selector(task));
    for (const id of seen) {
      const entry = stats.get(id) ?? { worse: 0, total: 0 };
      entry.total += 1;
      if (task.outcome === 'worse') entry.worse += 1;
      stats.set(id, entry);
    }
  }
  return stats;
}

/**
 * Multi-asset incremental attribution using L2 read/usage receipts and skill usage.
 * Compares treatment tasks (new asset version used) vs baseline tasks (not used),
 * isolating external tool failures and high-failure confounding skills/assets.
 */
export function computeIncrementalAssetAttribution(
  targetRecordIds: readonly string[],
  tasks: readonly ObservationTaskEvidence[],
  options: {
    confounderMinBaselineUses?: number;
    confounderExcessRateThreshold?: number;
  } = {},
): IncrementalAttributionResult {
  const targetSet = new Set(targetRecordIds);
  const minBaselineUses = Math.max(1, options.confounderMinBaselineUses ?? 1);
  const excessThreshold = options.confounderExcessRateThreshold ?? 0.2;

  const treatment: ObservationTaskEvidence[] = [];
  const baseline: ObservationTaskEvidence[] = [];
  const seenTreatmentRuns = new Set<string>();
  const seenBaselineRuns = new Set<string>();

  for (const task of tasks) {
    if (taskUsedTarget(task, targetSet)) {
      if (seenTreatmentRuns.has(task.taskRunId)) continue;
      seenTreatmentRuns.add(task.taskRunId);
      treatment.push(task);
    } else {
      if (seenBaselineRuns.has(task.taskRunId)) continue;
      seenBaselineRuns.add(task.taskRunId);
      baseline.push(task);
    }
  }

  const validBaseline = baseline.filter((t) => !t.externalToolFailure);
  const baselineWorseRate = validBaseline.length > 0
    ? validBaseline.filter((t) => t.outcome === 'worse').length / validBaseline.length
    : 0;

  const skillBaseline = buildBaselineRateMap(baseline, (t) => t.usedSkillIds ?? []);
  const refBaseline = buildBaselineRateMap(baseline, (t) => {
    const refs = [...(t.usedRefIds ?? []), ...(t.readRefIds ?? [])];
    return refs.filter((id) => !targetSet.has(id));
  });

  const rawCounts = { worse: 0, better: 0, uses: 0 };
  let effectiveWorse = 0;
  let effectiveBetter = 0;
  let effectiveUnclear = 0;
  let isolatedExternalFailures = 0;
  const skillCoWorse = new Map<string, number>();
  const assetCoWorse = new Map<string, number>();

  for (const task of treatment) {
    rawCounts.uses += 1;
    if (task.outcome === 'worse') rawCounts.worse += 1;
    else if (task.outcome === 'better' || task.outcome === 'neutral') rawCounts.better += 1;

    if (task.outcome === 'worse') {
      if (task.externalToolFailure) {
        isolatedExternalFailures += 1;
        continue;
      }

      let maxConfounderRate = 0;
      for (const skillId of new Set(task.usedSkillIds ?? [])) {
        const stat = skillBaseline.get(skillId);
        if (!stat || stat.total < minBaselineUses) continue;
        const rate = stat.worse / stat.total;
        if (rate >= 0.5 && rate > baselineWorseRate + excessThreshold) {
          skillCoWorse.set(skillId, (skillCoWorse.get(skillId) ?? 0) + 1);
          if (rate > maxConfounderRate) maxConfounderRate = rate;
        }
      }

      const otherRefs = new Set([
        ...(task.usedRefIds ?? []),
        ...(task.readRefIds ?? []),
      ].filter((id) => !targetSet.has(id)));
      for (const refId of otherRefs) {
        const stat = refBaseline.get(refId);
        if (!stat || stat.total < minBaselineUses) continue;
        const rate = stat.worse / stat.total;
        if (rate >= 0.5 && rate > baselineWorseRate + excessThreshold) {
          assetCoWorse.set(refId, (assetCoWorse.get(refId) ?? 0) + 1);
          if (rate > maxConfounderRate) maxConfounderRate = rate;
        }
      }

      const attributedWeight = maxConfounderRate > 0 ? Math.max(0, 1 - maxConfounderRate) : 1;
      effectiveWorse += attributedWeight;
    } else if (task.outcome === 'better' || task.outcome === 'neutral') {
      effectiveBetter += 1;
    } else {
      effectiveUnclear += 1;
    }
  }

  const effectiveUses = effectiveWorse + effectiveBetter + effectiveUnclear;
  const treatmentWorseRate = effectiveUses > 0 ? effectiveWorse / effectiveUses : 0;

  const confoundingSkills: ConfoundingAssetAttribution[] = [...skillCoWorse.entries()]
    .map(([id, coOccurredWorseCount]) => {
      const stat = skillBaseline.get(id)!;
      return {
        id,
        baselineWorseRate: stat.worse / stat.total,
        baselineUses: stat.total,
        coOccurredWorseCount,
      };
    })
    .sort((a, b) => b.coOccurredWorseCount - a.coOccurredWorseCount || b.baselineWorseRate - a.baselineWorseRate);

  const confoundingAssets: ConfoundingAssetAttribution[] = [...assetCoWorse.entries()]
    .map(([id, coOccurredWorseCount]) => {
      const stat = refBaseline.get(id)!;
      return {
        id,
        baselineWorseRate: stat.worse / stat.total,
        baselineUses: stat.total,
        coOccurredWorseCount,
      };
    })
    .sort((a, b) => b.coOccurredWorseCount - a.coOccurredWorseCount || b.baselineWorseRate - a.baselineWorseRate);

  return {
    targetRecordIds: [...targetRecordIds],
    treatmentTasks: treatment.length,
    baselineTasks: baseline.length,
    rawCounts,
    effectiveCounts: {
      worse: Number(effectiveWorse.toFixed(6)),
      better: effectiveBetter,
      uses: Number(effectiveUses.toFixed(6)),
    },
    isolatedExternalFailures,
    confoundingSkills,
    confoundingAssets,
    treatmentWorseRate,
    baselineWorseRate,
    incrementalWorseDelta: treatmentWorseRate - baselineWorseRate,
  };
}
