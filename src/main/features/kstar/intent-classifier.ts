/**
 * P3-5: Local synchronous lightweight linear/logistic binary intent classifier
 * with high/low dual rejection thresholds.
 *
 * STRICT CONTRACT:
 * - 100% synchronous execution.
 * - ZERO disk IO, ZERO network calls, ZERO external/remote model calls.
 * - Operates strictly on in-memory weights and token-ngram features.
 * - When `localIntentRouter` flag is disabled or no trained weights are loaded
 *   (cold-start), deterministically returns `'abstain'` so `task-route.ts`
 *   falls back to the P1/P2 deterministic rule baseline.
 */
import { isP3FeatureEnabled, type P3FeatureFlags } from '../cognition/p3-feature-flags';

export type IntentLabel = 'task' | 'chitchat';
export type IntentClassifierDecision = 'task' | 'chitchat' | 'abstain';

export interface IntentTrainingExample {
  text: string;
  label: IntentLabel;
}

export interface IntentClassifierModel {
  version: 1;
  bias: number;
  weights: Record<string, number>;
  trainedSamples: number;
  highThreshold: number;
  lowThreshold: number;
}

export const DEFAULT_INTENT_HIGH_THRESHOLD = 0.8;
export const DEFAULT_INTENT_LOW_THRESHOLD = 0.2;

/**
 * Empty cold-start weights: without explicitly trained/loaded weights,
 * `classifyTaskIntent` deterministically returns `'abstain'`.
 */
export const DEFAULT_INTENT_WEIGHTS: Readonly<IntentClassifierModel> = Object.freeze({
  version: 1,
  bias: 0,
  weights: Object.freeze({}),
  trainedSamples: 0,
  highThreshold: DEFAULT_INTENT_HIGH_THRESHOLD,
  lowThreshold: DEFAULT_INTENT_LOW_THRESHOLD,
});

export interface IntentClassificationResult {
  intent: IntentClassifierDecision;
  score: number;
  logit: number;
  coldStartFallback: boolean;
  reason:
    | 'classified_task'
    | 'classified_chitchat'
    | 'grey_zone_abstain'
    | 'flag_disabled'
    | 'no_weights'
    | 'empty_text';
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
 * Pure synchronous token-ngram + structural feature extraction.
 * Produces an L2-normalized sparse feature map.
 */
export function extractIntentFeatures(text: string): Record<string, number> {
  const raw = typeof text === 'string' ? text.trim() : '';
  if (!raw) return {};
  const clean = raw.toLowerCase();
  const counts: Record<string, number> = {};
  const add = (key: string, weight = 1): void => {
    counts[key] = (counts[key] ?? 0) + weight;
  };

  // ASCII / word unigrams and bigrams
  const words = clean.match(/[a-z0-9_/-]+/g) ?? [];
  for (let i = 0; i < words.length; i += 1) {
    add(`w:${words[i]}`);
    if (i + 1 < words.length) {
      add(`wb:${words[i]}_${words[i + 1]}`);
    }
  }

  // CJK unigrams and overlapping bigrams
  const cjkRuns = clean.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length; i += 1) {
      add(`c:${run[i]}`);
      if (i + 1 < run.length) {
        add(`cb:${run.slice(i, i + 2)}`);
      }
    }
  }

  // Lightweight structural indicators (strictly from input string)
  if (raw.length <= 12) add('__len_short', 0.5);
  else if (raw.length > 40) add('__len_long', 0.5);
  if (/\d/.test(raw)) add('__has_digit', 0.5);
  if (/[?？]/.test(raw)) add('__has_question', 0.4);
  if (/\n/.test(raw)) add('__has_newline', 0.5);

  let normSq = 0;
  for (const val of Object.values(counts)) normSq += val * val;
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (const key of Object.keys(counts)) {
      counts[key] /= norm;
    }
  }
  return counts;
}

export interface TrainIntentClassifierOptions {
  epochs?: number;
  learningRate?: number;
  l2?: number;
  highThreshold?: number;
  lowThreshold?: number;
}

function normalizeThresholds(high?: number, low?: number): { highThreshold: number; lowThreshold: number } {
  const lo = Number.isFinite(low) ? Math.max(0, Math.min(0.49, Number(low))) : DEFAULT_INTENT_LOW_THRESHOLD;
  const hi = Number.isFinite(high) ? Math.max(lo + 0.02, Math.min(1, Number(high))) : DEFAULT_INTENT_HIGH_THRESHOLD;
  return { highThreshold: hi, lowThreshold: lo };
}

/**
 * Synchronously train a lightweight L2-regularized logistic regression classifier
 * in memory from labeled examples (`'task' = 1`, `'chitchat' = 0`).
 */
export function trainLocalIntentClassifier(
  examples: readonly IntentTrainingExample[],
  options: TrainIntentClassifierOptions = {},
): IntentClassifierModel {
  const { highThreshold, lowThreshold } = normalizeThresholds(options.highThreshold, options.lowThreshold);
  const valid = examples.filter((ex) => typeof ex.text === 'string' && ex.text.trim().length > 0);
  if (!valid.length) {
    return {
      version: 1,
      bias: 0,
      weights: {},
      trainedSamples: 0,
      highThreshold,
      lowThreshold,
    };
  }

  const epochs = Math.max(1, Math.min(200, Math.trunc(options.epochs ?? 40)));
  const lr = Math.max(1e-3, Math.min(2, options.learningRate ?? 0.5));
  const l2 = Math.max(0, Math.min(0.5, options.l2 ?? 1e-4));

  const prepared = valid.map((ex) => ({
    features: extractIntentFeatures(ex.text),
    y: ex.label === 'task' ? 1 : 0,
  }));

  const weights: Record<string, number> = {};
  let bias = 0;
  const n = prepared.length;

  for (let epoch = 0; epoch < epochs; epoch += 1) {
    const gradW: Record<string, number> = {};
    let gradB = 0;

    for (const row of prepared) {
      let z = bias;
      for (const [k, v] of Object.entries(row.features)) {
        z += (weights[k] ?? 0) * v;
      }
      const pred = sigmoid(z);
      const err = pred - row.y;
      gradB += err / n;
      for (const [k, v] of Object.entries(row.features)) {
        gradW[k] = (gradW[k] ?? 0) + (err * v) / n;
      }
    }

    bias -= lr * gradB;
    for (const [k, g] of Object.entries(gradW)) {
      const prev = weights[k] ?? 0;
      weights[k] = prev - lr * (g + l2 * prev);
    }
  }

  // Prune near-zero weights to keep in-memory model compact
  for (const key of Object.keys(weights)) {
    if (Math.abs(weights[key]) < 1e-6) delete weights[key];
  }

  return {
    version: 1,
    bias,
    weights,
    trainedSamples: valid.length,
    highThreshold,
    lowThreshold,
  };
}

export function hasTrainedIntentWeights(model?: IntentClassifierModel | null): model is IntentClassifierModel {
  return Boolean(
    model
    && model.trainedSamples > 0
    && model.weights
    && Object.keys(model.weights).length > 0,
  );
}

/**
 * Synchronously classify user text as `'task'`, `'chitchat'`, or `'abstain'`
 * using dual confidence thresholds. Zero disk/network/model IO.
 */
export function classifyTaskIntent(
  text: string,
  options: {
    userId?: string;
    model?: IntentClassifierModel | null;
    highThreshold?: number;
    lowThreshold?: number;
    p3Flags?: Partial<P3FeatureFlags>;
  } = {},
): IntentClassificationResult {
  if (!isP3FeatureEnabled('localIntentRouter', options.p3Flags, { userId: options.userId })) {
    return {
      intent: 'abstain',
      score: 0.5,
      logit: 0,
      coldStartFallback: true,
      reason: 'flag_disabled',
    };
  }

  const model = options.model ?? DEFAULT_INTENT_WEIGHTS;
  if (!hasTrainedIntentWeights(model)) {
    return {
      intent: 'abstain',
      score: 0.5,
      logit: 0,
      coldStartFallback: true,
      reason: 'no_weights',
    };
  }

  const features = extractIntentFeatures(text);
  if (!Object.keys(features).length) {
    return {
      intent: 'abstain',
      score: 0.5,
      logit: 0,
      coldStartFallback: false,
      reason: 'empty_text',
    };
  }

  const { highThreshold, lowThreshold } = normalizeThresholds(
    options.highThreshold ?? model.highThreshold,
    options.lowThreshold ?? model.lowThreshold,
  );

  let logit = model.bias;
  for (const [k, v] of Object.entries(features)) {
    const w = model.weights[k];
    if (w !== undefined) logit += w * v;
  }
  const score = sigmoid(logit);

  if (score >= highThreshold) {
    return {
      intent: 'task',
      score,
      logit,
      coldStartFallback: false,
      reason: 'classified_task',
    };
  }
  if (score <= lowThreshold) {
    return {
      intent: 'chitchat',
      score,
      logit,
      coldStartFallback: false,
      reason: 'classified_chitchat',
    };
  }
  return {
    intent: 'abstain',
    score,
    logit,
    coldStartFallback: false,
    reason: 'grey_zone_abstain',
  };
}
