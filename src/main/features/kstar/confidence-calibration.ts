/**
 * P3-4: Confidence calibration (PAV Isotonic Regression & Temperature Scaling),
 * ECE evaluation helper, and cross-turn failure error pattern clustering.
 *
 * Cold-start contract: when sampleCount < MIN_CALIBRATION_SAMPLES (30),
 * `calibrateConfidence` deterministically returns `{ calibrated: rawConfidence,
 * coldStartFallback: true, method: 'fallback' }`.
 */
import { createHash } from 'node:crypto';

export const MIN_CALIBRATION_SAMPLES = 30;
export const DEFAULT_MIN_AUTO_APPLY_CONFIDENCE = 0.7;

export interface CalibrationSample {
  rawConfidence: number;
  correct: boolean;
}

export interface IsotonicBin {
  minScore: number;
  maxScore: number;
  value: number;
  count: number;
}

export interface IsotonicCalibrator {
  method: 'isotonic';
  bins: IsotonicBin[];
  sampleCount: number;
}

export interface TemperatureCalibrator {
  method: 'temperature';
  temperature: number;
  sampleCount: number;
}

export type CalibrationMethod = 'isotonic' | 'temperature';

export interface ConfidenceCalibrationResult {
  rawConfidence: number;
  calibrated: number;
  coldStartFallback: boolean;
  method: CalibrationMethod | 'fallback';
  sampleCount: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function clampProb(value: number, eps = 1e-6): number {
  const v = clamp01(value);
  return Math.max(eps, Math.min(1 - eps, v));
}

function sigmoid(z: number): number {
  if (z >= 0) {
    const ez = Math.exp(-z);
    return 1 / (1 + ez);
  }
  const ez = Math.exp(z);
  return ez / (1 + ez);
}

/**
 * Fit a Pool Adjacent Violators (PAV) isotonic regression calibrator.
 * Guarantees monotonically non-decreasing calibrated probabilities.
 */
export function fitIsotonicCalibrator(samples: readonly CalibrationSample[]): IsotonicCalibrator {
  if (!samples.length) {
    return { method: 'isotonic', bins: [], sampleCount: 0 };
  }

  const normalized = samples
    .map((s) => ({
      score: clamp01(s.rawConfidence),
      y: s.correct ? 1 : 0,
    }))
    .sort((a, b) => a.score - b.score);

  // Merge exact ties into initial groups so fit is order-invariant on ties.
  const blocks: Array<{ minScore: number; maxScore: number; sumY: number; count: number }> = [];
  for (const item of normalized) {
    const last = blocks[blocks.length - 1];
    if (last && last.maxScore === item.score) {
      last.sumY += item.y;
      last.count += 1;
    } else {
      blocks.push({
        minScore: item.score,
        maxScore: item.score,
        sumY: item.y,
        count: 1,
      });
    }
    while (blocks.length >= 2) {
      const curr = blocks[blocks.length - 1];
      const prev = blocks[blocks.length - 2];
      if (prev.sumY / prev.count <= curr.sumY / curr.count) break;
      prev.sumY += curr.sumY;
      prev.count += curr.count;
      prev.maxScore = curr.maxScore;
      blocks.pop();
    }
  }

  return {
    method: 'isotonic',
    bins: blocks.map((b) => ({
      minScore: b.minScore,
      maxScore: b.maxScore,
      value: clamp01(b.sumY / b.count),
      count: b.count,
    })),
    sampleCount: normalized.length,
  };
}

/** Apply a fitted PAV isotonic calibrator to a raw confidence score. */
export function applyIsotonicCalibrator(calibrator: IsotonicCalibrator, rawConfidence: number): number {
  const x = clamp01(rawConfidence);
  const { bins } = calibrator;
  if (!bins.length) return x;
  if (x <= bins[0].maxScore) return bins[0].value;
  const last = bins[bins.length - 1];
  if (x >= last.minScore) return last.value;

  for (let i = 0; i < bins.length; i += 1) {
    const bin = bins[i];
    if (x >= bin.minScore && x <= bin.maxScore) return bin.value;
    const next = bins[i + 1];
    if (next && x > bin.maxScore && x < next.minScore) {
      const span = next.minScore - bin.maxScore;
      if (span <= 0) return bin.value;
      const ratio = (x - bin.maxScore) / span;
      return clamp01(bin.value + ratio * (next.value - bin.value));
    }
  }
  return last.value;
}

/**
 * Fit scalar Temperature Scaling (`sigma(logit(p) / T)`) minimizing NLL.
 */
export function fitTemperatureCalibrator(samples: readonly CalibrationSample[]): TemperatureCalibrator {
  if (!samples.length) {
    return { method: 'temperature', temperature: 1, sampleCount: 0 };
  }

  const pairs = samples.map((s) => {
    const p = clampProb(s.rawConfidence);
    return {
      logit: Math.log(p / (1 - p)),
      y: s.correct ? 1 : 0,
    };
  });

  const nll = (logT: number): number => {
    const t = Math.exp(logT);
    let loss = 0;
    for (const pair of pairs) {
      const p = clampProb(sigmoid(pair.logit / t), 1e-12);
      loss -= pair.y * Math.log(p) + (1 - pair.y) * Math.log(1 - p);
    }
    return loss / pairs.length;
  };

  const minLogT = Math.log(0.1);
  const maxLogT = Math.log(10.0);
  const gridSteps = 60;
  let bestIdx = 0;
  let bestLoss = Infinity;
  for (let i = 0; i <= gridSteps; i += 1) {
    const lt = minLogT + ((maxLogT - minLogT) * i) / gridSteps;
    const loss = nll(lt);
    if (loss < bestLoss) {
      bestLoss = loss;
      bestIdx = i;
    }
  }

  let lo = minLogT + ((maxLogT - minLogT) * Math.max(0, bestIdx - 1)) / gridSteps;
  let hi = minLogT + ((maxLogT - minLogT) * Math.min(gridSteps, bestIdx + 1)) / gridSteps;
  const phi = (Math.sqrt(5) - 1) / 2;
  let c = hi - phi * (hi - lo);
  let d = lo + phi * (hi - lo);
  let fc = nll(c);
  let fd = nll(d);
  for (let iter = 0; iter < 40; iter += 1) {
    if (fc < fd) {
      hi = d;
      d = c;
      fd = fc;
      c = hi - phi * (hi - lo);
      fc = nll(c);
    } else {
      lo = c;
      c = d;
      fc = fd;
      d = lo + phi * (hi - lo);
      fd = nll(d);
    }
  }
  const temperature = Math.exp((lo + hi) / 2);

  return {
    method: 'temperature',
    temperature: Number.isFinite(temperature) && temperature > 0 ? temperature : 1,
    sampleCount: samples.length,
  };
}

/** Apply a fitted Temperature Scaling calibrator to a raw confidence score. */
export function applyTemperatureCalibrator(calibrator: TemperatureCalibrator, rawConfidence: number): number {
  const p = clampProb(rawConfidence);
  const t = Number.isFinite(calibrator.temperature) && calibrator.temperature > 0 ? calibrator.temperature : 1;
  const logit = Math.log(p / (1 - p));
  return clamp01(sigmoid(logit / t));
}

/**
 * Calibrate a raw confidence score given historical samples.
 * Deterministically falls back to uncalibrated `rawConfidence` when
 * `samples.length < minSamples` (default `MIN_CALIBRATION_SAMPLES = 30`).
 */
export function calibrateConfidence(
  rawConfidence: number,
  samples: readonly CalibrationSample[],
  options: {
    method?: CalibrationMethod;
    minSamples?: number;
  } = {},
): ConfidenceCalibrationResult {
  const raw = clamp01(rawConfidence);
  const minSamples = Math.max(1, Math.trunc(options.minSamples ?? MIN_CALIBRATION_SAMPLES));
  const sampleCount = samples?.length ?? 0;

  if (sampleCount < minSamples) {
    return {
      rawConfidence: raw,
      calibrated: raw,
      coldStartFallback: true,
      method: 'fallback',
      sampleCount,
    };
  }

  const method: CalibrationMethod = options.method ?? 'isotonic';
  if (method === 'temperature') {
    const model = fitTemperatureCalibrator(samples);
    return {
      rawConfidence: raw,
      calibrated: applyTemperatureCalibrator(model, raw),
      coldStartFallback: false,
      method,
      sampleCount,
    };
  }

  const model = fitIsotonicCalibrator(samples);
  return {
    rawConfidence: raw,
    calibrated: applyIsotonicCalibrator(model, raw),
    coldStartFallback: false,
    method: 'isotonic',
    sampleCount,
  };
}

export interface EceBinStats {
  index: number;
  lower: number;
  upper: number;
  count: number;
  avgConfidence: number;
  accuracy: number;
  gap: number;
}

export interface EceEvaluationResult {
  ece: number;
  mce: number;
  sampleCount: number;
  bins: EceBinStats[];
}

/** Compute Expected Calibration Error (ECE) and Maximum Calibration Error (MCE). */
export function computeExpectedCalibrationError(
  predictions: ReadonlyArray<{ confidence: number; correct: boolean }>,
  numBins = 10,
): EceEvaluationResult {
  const binCount = Math.max(2, Math.trunc(numBins));
  const buckets = Array.from({ length: binCount }, (_, index) => ({
    index,
    lower: index / binCount,
    upper: (index + 1) / binCount,
    sumConf: 0,
    sumAcc: 0,
    count: 0,
  }));

  for (const pred of predictions) {
    const c = clamp01(pred.confidence);
    const idx = Math.min(binCount - 1, Math.floor(c * binCount));
    buckets[idx].count += 1;
    buckets[idx].sumConf += c;
    buckets[idx].sumAcc += pred.correct ? 1 : 0;
  }

  const total = predictions.length;
  let ece = 0;
  let mce = 0;
  const bins: EceBinStats[] = buckets.map((b) => {
    const avgConfidence = b.count > 0 ? b.sumConf / b.count : 0;
    const accuracy = b.count > 0 ? b.sumAcc / b.count : 0;
    const gap = b.count > 0 ? Math.abs(accuracy - avgConfidence) : 0;
    if (total > 0 && b.count > 0) {
      ece += (b.count / total) * gap;
      if (gap > mce) mce = gap;
    }
    return {
      index: b.index,
      lower: b.lower,
      upper: b.upper,
      count: b.count,
      avgConfidence,
      accuracy,
      gap,
    };
  });

  return { ece, mce, sampleCount: total, bins };
}

export interface ErrorPatternInput {
  id: string;
  attribution?: string;
  reason?: string;
  lesson?: string;
  taskGoal?: string;
  errorCode?: string;
  skillId?: string;
  vector?: readonly number[];
  confidence?: number;
}

export interface ErrorPatternCluster {
  clusterId: string;
  representativePattern: string;
  attribution: string;
  memberIds: string[];
  count: number;
  sampleReasons: string[];
  topTerms: string[];
  suggestedRuleHint: string;
}

const CJK_RE = /[\u4e00-\u9fff]/;

function tokenizeErrorText(text: string): string[] {
  const clean = String(text || '').toLowerCase().trim();
  if (!clean) return [];
  const tokens: string[] = [];

  // ASCII / alphanumeric words
  for (const match of clean.matchAll(/[a-z0-9_:-]{2,}/g)) {
    tokens.push(match[0]);
  }

  // CJK unigrams and overlapping bigrams for robust Chinese phrase matching
  const cjkRuns = clean.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.push(run);
      continue;
    }
    for (let i = 0; i < run.length; i += 1) {
      tokens.push(run[i]);
      if (i + 1 < run.length) {
        tokens.push(run.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

function buildNormalizedTfMap(tokens: readonly string[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const token of tokens) {
    map.set(token, (map.get(token) ?? 0) + 1);
  }
  let normSq = 0;
  for (const v of map.values()) normSq += v * v;
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (const [k, v] of map.entries()) map.set(k, v / norm);
  }
  return map;
}

function sparseCosine(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): number {
  if (!a.size || !b.size) return 0;
  let dot = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const [k, v] of smaller.entries()) {
    const bv = larger.get(k);
    if (bv !== undefined) dot += v * bv;
  }
  return dot;
}

function denseCosine(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return Number.NaN;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function pickRepresentativeText(item: ErrorPatternInput): string {
  return String(item.lesson || item.reason || item.errorCode || item.taskGoal || item.attribution || item.id).trim();
}

/**
 * Group recurring cross-turn KSTAR failure reviews into generalized error clusters
 * before suggesting rules. Supports sparse CJK/ASCII ngram similarity and optional
 * precomputed dense embedding vectors.
 */
export function clusterErrorPatterns(
  items: readonly ErrorPatternInput[],
  options: {
    similarityThreshold?: number;
    requireSameAttribution?: boolean;
  } = {},
): ErrorPatternCluster[] {
  if (!items.length) return [];
  const threshold = options.similarityThreshold ?? 0.42;
  const requireSameAttribution = options.requireSameAttribution ?? true;

  const prepared = items.map((item) => {
    const text = [item.lesson, item.reason, item.errorCode, item.skillId, item.taskGoal]
      .filter(Boolean)
      .join(' ');
    return {
      item,
      attribution: item.attribution || 'unclear',
      representative: pickRepresentativeText(item),
      tf: buildNormalizedTfMap(tokenizeErrorText(text)),
    };
  });

  interface WorkingCluster {
    attribution: string;
    members: typeof prepared;
    centroidTf: Map<string, number>;
    centroidVec?: number[];
  }

  const clusters: WorkingCluster[] = [];

  for (const entry of prepared) {
    let bestCluster: WorkingCluster | null = null;
    let bestSim = -1;

    for (const cluster of clusters) {
      if (requireSameAttribution && cluster.attribution !== entry.attribution) continue;

      let sim: number;
      if (entry.item.vector && cluster.centroidVec) {
        const denseSim = denseCosine(entry.item.vector, cluster.centroidVec);
        sim = Number.isFinite(denseSim) ? denseSim : sparseCosine(entry.tf, cluster.centroidTf);
      } else {
        sim = sparseCosine(entry.tf, cluster.centroidTf);
      }

      if (entry.item.errorCode && cluster.members.some((m) => m.item.errorCode === entry.item.errorCode)) {
        sim = Math.max(sim, threshold + 0.15);
      }
      if (entry.item.skillId && cluster.members.some((m) => m.item.skillId === entry.item.skillId) && sim > 0.25) {
        sim = Math.min(1, sim + 0.15);
      }

      if (sim >= threshold && sim > bestSim) {
        bestSim = sim;
        bestCluster = cluster;
      }
    }

    if (!bestCluster) {
      clusters.push({
        attribution: entry.attribution,
        members: [entry],
        centroidTf: new Map(entry.tf),
        ...(entry.item.vector ? { centroidVec: [...entry.item.vector] } : {}),
      });
      continue;
    }

    bestCluster.members.push(entry);
    // Update normalized TF centroid
    const merged = new Map<string, number>();
    const count = bestCluster.members.length;
    for (const m of bestCluster.members) {
      for (const [k, v] of m.tf.entries()) {
        merged.set(k, (merged.get(k) ?? 0) + v / count);
      }
    }
    let normSq = 0;
    for (const v of merged.values()) normSq += v * v;
    const norm = Math.sqrt(normSq);
    if (norm > 0) {
      for (const [k, v] of merged.entries()) merged.set(k, v / norm);
    }
    bestCluster.centroidTf = merged;

    if (bestCluster.centroidVec && entry.item.vector && bestCluster.centroidVec.length === entry.item.vector.length) {
      const prevCount = count - 1;
      bestCluster.centroidVec = bestCluster.centroidVec.map(
        (v, idx) => (v * prevCount + entry.item.vector![idx]) / count,
      );
    }
  }

  return clusters
    .map((cluster) => {
      const memberIds = cluster.members.map((m) => m.item.id);
      const sampleReasons = [...new Set(
        cluster.members
          .map((m) => m.representative)
          .filter(Boolean),
      )].slice(0, 5);
      const topTerms = [...cluster.centroidTf.entries()]
        .filter(([term]) => term.length >= 2 || CJK_RE.test(term))
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 6)
        .map(([term]) => term);
      const representativePattern = sampleReasons[0] || cluster.attribution;
      const clusterId = `errclus-${createHash('sha256')
        .update(`${cluster.attribution}:${memberIds.slice().sort().join(',')}`)
        .digest('hex')
        .slice(0, 12)}`;
      const suggestedRuleHint = `[${cluster.attribution}] (${cluster.members.length}x): ${representativePattern}`;
      return {
        clusterId,
        representativePattern,
        attribution: cluster.attribution,
        memberIds,
        count: cluster.members.length,
        sampleReasons,
        topTerms,
        suggestedRuleHint,
      };
    })
    .sort((a, b) => b.count - a.count || a.clusterId.localeCompare(b.clusterId));
}
