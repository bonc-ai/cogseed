/** Bounded KSTAR experience projection for knowledge-agent context.
 *  This reads only host-owned requirement/task/forecast records, never exposes
 *  raw episodes, and excludes the current conversation from "past" examples. */

import { listBotKstarEnvelopes } from '../../kstar/envelope-store';
import type { BotTaskKstarEnvelopeRecord } from '../../kstar/envelope-types';
import { ensureKstarLegacyCutoverMigrated } from '../../kstar/kstar-legacy-cutover-migrate';
import { listAbilityAssets } from '../../cognition/asset-service';
import type { RecallAbilityAssetRecord } from '../../cognition/asset-types';
import { evaluateAssetRuntimeEligibility } from '../../cognition/runtime-eligibility';
import { normalized } from '../graph/lightrag-mapper';
import { rankKstarSemanticCandidates, type KstarSemanticRankResult } from './semantic-ranker';

export interface ReadKstarExperienceInput {
  userId: string;
  query: string;
  cid?: string | null;
  workspaceId?: string | null;
  problemType?: string;
  concepts?: string[];
  maxPastTasks?: number;
  maxForecasts?: number;
  /** Opt-in for optional embedding recall; lexical admission remains the safe fallback. */
  semantic?: boolean;
}

export interface KstarExperienceDeps {
  listAssets?: typeof listAbilityAssets;
  listEnvelopes?: typeof listBotKstarEnvelopes;
  semanticRank?: typeof rankKstarSemanticCandidates;
}

export interface KstarAssetView {
  assetId: string;
  assetType: 'method' | 'skill' | 'mistake-rule' | 'checklist' | 'forecast' | 'fact' | 'rule' | 'cognition';
  title: string;
  statement: string;
  version: string;
  citation: string;
  confidence: number;
  status: 'active' | 'candidate' | 'deprecated';
  evidenceRefs: string[];
  problemType?: string;
  applicableWhen?: string[];
  forbiddenWhen?: string[];
}

export interface KstarAssetsResult {
  applicableAssets: KstarAssetView[];
  degradationReason?: 'kstar_empty' | 'query_error';
}

export interface KstarRelatedTaskView {
  taskId: string;
  requirementId: string;
  title: string;
  summary: string;
  outcome: 'success' | 'failure' | 'partial' | 'unknown';
  similarity: number;
  problemType?: string;
  citation: string;
  evidenceRefs: string[];
}

export interface KstarForecastView {
  forecastId: string;
  requirementId?: string;
  risk: string;
  recommendedAction: string;
  status: 'active' | 'candidate' | 'expired';
  severity?: 'high' | 'medium' | 'low';
  confidence?: number;
  evidenceRefs: string[];
  citation: string;
}

export interface KstarExperienceResult {
  relatedPastTasks: KstarRelatedTaskView[];
  forecasts: KstarForecastView[];
  degradationReason?:
    | 'kstar_empty'
    | 'no_related_task'
    | 'query_error'
    | 'disabled_by_mode';
}

function bounded(value: unknown, max = 1_200): string | undefined {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : undefined;
}

function queryTokens(text: string): string[] {
  return normalized(text).split(' ').filter(token => token.length > 1);
}

function querySignals(input: ReadKstarExperienceInput): string[] {
  return queryTokens([
    input.query,
    input.problemType ?? '',
    ...(input.concepts ?? []),
  ].join(' '));
}

function assetType(asset: RecallAbilityAssetRecord): KstarAssetView['assetType'] {
  if (isMistakeRule(asset)) return 'mistake-rule';
  if (asset.type === 'rule') return 'rule';
  if (asset.type === 'fact') return 'fact';
  if (asset.type === 'skill_method') return 'skill';
  if (asset.type === 'template') return 'checklist';
  if (asset.type === 'cognition') return 'cognition';
  return 'method';
}

function confidenceForAsset(asset: RecallAbilityAssetRecord): number {
  switch (asset.maturity) {
    case 'effectiveness_validated': return 0.9;
    case 'transfer_validated': return 0.8;
    case 'bud': return 0.6;
    default: return asset.lifecycleStatus === 'user_confirmed_unverified' ? 0.5 : 0.35;
  }
}

function isMistakeRule(asset: RecallAbilityAssetRecord): boolean {
  return /mistake|error|错因|易错|错误/.test(normalized([
    asset.title,
    asset.statement,
    ...(asset.tags ?? []),
  ].join(' ')));
}

function problemTypeFromText(text: string): string | undefined {
  const normalizedText = text.toLocaleLowerCase();
  if (/闭区间|closed interval/.test(normalizedText)
    || (/最大值|maximum/.test(normalizedText) && /最小值|minimum/.test(normalizedText))) {
    return 'closed-interval-extrema';
  }
  if (/驻点|critical point/.test(normalizedText) && /极值|extrem/.test(normalizedText)) {
    return 'critical-point-extrema';
  }
  if (/单调|monotonic/.test(normalizedText)) return 'monotonicity';
  return undefined;
}

/** Minimum cosine similarity required for pure semantic admission when lexical overlap is 0. */
const MIN_SEMANTIC_ONLY_SCORE = 0.45;
/** Upper bound on past-requirement candidates sent to embedding ranker per query. */
const MAX_SEMANTIC_EXPERIENCE_CANDIDATES = 60;

function assetRelevanceScore(asset: RecallAbilityAssetRecord, input: ReadKstarExperienceInput, semanticScore = 0): number {
  const signals = querySignals(input);
  if (!signals.length) return semanticScore >= MIN_SEMANTIC_ONLY_SCORE ? Math.min(1, semanticScore * 0.7) : 0;
  const haystack = normalized([
    asset.title,
    asset.statement,
    asset.value,
    ...(asset.tags ?? []),
    ...(asset.applicableWhen ?? []),
  ].filter(Boolean).join(' '));
  const uniqueSignals = [...new Set(signals)];
  let matches = 0;
  for (const signal of uniqueSignals) {
    if (haystack.includes(signal)) matches += 1;
  }
  let score = matches / uniqueSignals.length;
  if (input.problemType && haystack.includes(normalized(input.problemType))) score += 0.25;
  if (score > 0 && isMistakeRule(asset)) score += 0.15;
  score = Math.min(1, score);
  if (score > 0) {
    return semanticScore ? Math.min(1, score * 0.65 + semanticScore * 0.35) : score;
  }
  if (semanticScore >= MIN_SEMANTIC_ONLY_SCORE) {
    const base = Math.min(1, semanticScore * 0.7);
    return isMistakeRule(asset) ? Math.min(1, base + 0.1) : base;
  }
  return 0;
}

export async function readKstarAssets(
  input: ReadKstarExperienceInput & {
    agentId?: string;
    maxAssets?: number;
  },
  deps: Pick<KstarExperienceDeps, 'listAssets' | 'semanticRank'> = {},
): Promise<KstarAssetsResult> {
  const listAssets = deps.listAssets || listAbilityAssets;
  const semanticRank = deps.semanticRank || rankKstarSemanticCandidates;
  const maxAssets = Math.min(Math.max(Number(input.maxAssets ?? 6), 0), 20);
  try {
    const assets = await listAssets(input.userId);
    const runtimeContext = {
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      taskText: input.query,
      operation: 'inspect' as const,
    };
    const eligibleAssets = assets
      .map(asset => ({ asset, eligibility: evaluateAssetRuntimeEligibility(asset, runtimeContext) }))
      .filter(row => row.eligibility.accessAllowed);
    let semanticScores = new Map<string, number>();
    if (input.semantic && eligibleAssets.length) {
      const semantic = await semanticRank(input.userId, input.query, eligibleAssets.map(({ asset }) => ({
        id: asset.id,
        text: [asset.title, asset.statement, asset.value, ...(asset.tags ?? [])].filter(Boolean).join('\n'),
      })));
      if (semantic.status === 'ok') semanticScores = semantic.scores;
    }
    const applicableAssets = eligibleAssets
      .map(row => ({ ...row, score: assetRelevanceScore(row.asset, input, semanticScores.get(row.asset.id) ?? 0) }))
      .filter(row => row.score > 0)
      .sort((left, right) => right.score - left.score
        || confidenceForAsset(right.asset) - confidenceForAsset(left.asset))
      .slice(0, maxAssets)
      .map(({ asset }) => {
        const problemType = problemTypeFromText([
          asset.title,
          asset.statement,
          ...(asset.tags ?? []),
        ].join(' '));
        return {
          assetId: asset.id,
          assetType: assetType(asset),
          title: bounded(asset.title, 200) ?? '',
          statement: bounded(asset.statement) ?? '',
          version: asset.activeVersion || asset.version,
          citation: `kstar:${asset.id}@${asset.activeVersion || asset.version}`,
          confidence: confidenceForAsset(asset),
          status: asset.lifecycleStatus === 'user_confirmed_unverified' ? 'active' as const : 'candidate' as const,
          evidenceRefs: asset.evidenceRefs.map(ref => `${ref.kind}:${ref.id}`),
          ...(problemType ? { problemType } : {}),
          ...(asset.applicableWhen?.length ? { applicableWhen: asset.applicableWhen } : {}),
          ...(asset.forbiddenWhen?.length ? { forbiddenWhen: asset.forbiddenWhen } : {}),
        };
      });
    return {
      applicableAssets,
      ...(applicableAssets.length ? {} : { degradationReason: 'kstar_empty' }),
    };
  } catch {
    return {
      applicableAssets: [],
      degradationReason: 'query_error',
    };
  }
}

function relevanceScore(row: { text: string; problemType?: string }, input: ReadKstarExperienceInput): number {
  const queryTokensList = querySignals(input);
  if (!queryTokensList.length) return 0;
  const haystack = normalized(row.text);
  let score = 0;
  for (const token of new Set(queryTokensList)) {
    if (haystack.includes(token)) score += 1;
  }
  if (row.problemType && input.problemType && row.problemType === input.problemType) score += 3;
  return score;
}

function envelopeText(envelope: BotTaskKstarEnvelopeRecord): string {
  return [
    envelope.title,
    envelope.goalText,
    envelope.forecast?.summary,
    ...(envelope.forecast?.acceptanceSignals ?? []),
    envelope.review?.reason,
    envelope.review?.lesson,
    envelope.userConfirmation?.note,
  ].filter(Boolean).join('\n');
}

function mapEnvelopeOutcome(envelope: BotTaskKstarEnvelopeRecord): KstarRelatedTaskView['outcome'] {
  if (envelope.userConfirmation?.status === 'met') return 'success';
  if (envelope.userConfirmation?.status === 'missed') return 'failure';
  const outcome = envelope.review?.outcome;
  if (outcome === 'better_than_expected' || outcome === 'met_expected') return 'success';
  if (outcome === 'worse_than_expected') return 'failure';
  if (envelope.evidence.finalStatus === 'completed') return 'success';
  if (envelope.evidence.finalStatus === 'failed'
    || envelope.evidence.finalStatus === 'cancelled'
    || envelope.evidence.finalStatus === 'timed_out') return 'failure';
  if (envelope.evidence.finalStatus === 'waiting_user') return 'partial';
  return 'unknown';
}

function buildEnvelopeForecastView(env: BotTaskKstarEnvelopeRecord): KstarForecastView | null {
  const isNegative = env.userConfirmation?.status === 'missed'
    || env.review?.outcome === 'worse_than_expected'
    || env.evidence.finalStatus === 'failed'
    || Boolean(env.evidence.failureCode);
  const risk = bounded(
    isNegative
      ? (env.review?.reason
        || env.userConfirmation?.note
        || (env.evidence.failureCode ? `Past failure: ${env.evidence.failureCode}` : undefined)
        || env.terminalVerdict?.reasons?.join('; '))
      : (env.forecast?.summary && (env.forecast.acceptanceSignals.length || env.review?.lesson)
        ? env.forecast.summary
        : undefined),
    600,
  );
  const recommendedAction = bounded(
    env.review?.lesson
    || env.forecast?.acceptanceSignals?.join('; ')
    || (isNegative ? env.forecast?.summary : undefined),
    600,
  );
  if (!risk && !recommendedAction) return null;
  const severity: KstarForecastView['severity'] =
    env.userConfirmation?.status === 'missed'
    || env.evidence.finalStatus === 'failed'
    || env.review?.evidenceGrade === 'hard'
      ? 'high'
      : env.review?.outcome === 'worse_than_expected' || env.terminalVerdict?.verdict === 'partial'
        ? 'medium'
        : 'low';
  const status: KstarForecastView['status'] = env.review?.status === 'skipped' ? 'expired' : 'active';
  const confidence = env.review?.confidence
    ?? (env.userConfirmation?.status === 'missed' ? 0.9 : 0.6);
  const forecastId = env.forecast?.forecastId || `env-forecast-${env.id}`;
  return {
    forecastId,
    requirementId: env.legacyRequirementId || env.id,
    risk: risk || 'No explicit risk was recorded.',
    recommendedAction: recommendedAction || 'Review the related KSTAR task before applying this forecast.',
    status,
    severity,
    confidence,
    evidenceRefs: [...new Set([
      `envelope:${env.id}`,
      ...(env.forecast?.forecastId ? [`forecast:${env.forecast.forecastId}`] : []),
      ...env.knowledge.l1RuleIds.slice(0, 6).map(r => `rule:${r}`),
    ])],
    citation: env.forecast?.forecastId ? `kstar:forecast/${env.forecast.forecastId}` : `kstar:envelope/${env.id}`,
  };
}

export async function readKstarExperience(
  input: ReadKstarExperienceInput,
  deps: KstarExperienceDeps = {},
): Promise<KstarExperienceResult> {
  const listEnvelopes = deps.listEnvelopes || listBotKstarEnvelopes;
  const semanticRank = deps.semanticRank || rankKstarSemanticCandidates;
  const maxPastTasks = Math.min(Math.max(Number(input.maxPastTasks ?? 3), 0), 20);
  const maxForecasts = Math.min(Math.max(Number(input.maxForecasts ?? 3), 0), 20);
  try {
    if (!deps.listEnvelopes) {
      await ensureKstarLegacyCutoverMigrated(input.userId).catch(() => undefined);
    }
    const rawEnvelopes = await listEnvelopes(input.userId, { phase: 'closed' });

    interface ExperienceCandidate {
      candidateId: string;
      updatedAt: string;
      envelope: BotTaskKstarEnvelopeRecord;
      text: string;
      problemType?: string;
      lexicalScore: number;
      score: number;
      normalizedScore: boolean;
    }

    const eligible: ExperienceCandidate[] = rawEnvelopes
      .filter(env => env.ownerId === input.userId)
      .filter(env => env.learningPolicy !== 'denied')
      .filter(env => env.phase === 'closed')
      .filter(env => input.cid ? env.conversationId !== input.cid : true)
      .filter(env => input.workspaceId ? (!env.spaceId || env.spaceId === input.workspaceId) : true)
      .map(env => {
        const text = envelopeText(env);
        const problemType = problemTypeFromText(text);
        const lexicalScore = relevanceScore({ text, problemType }, input);
        return {
          candidateId: `env:${env.id}`,
          updatedAt: env.updatedAt,
          envelope: env,
          text,
          problemType,
          lexicalScore,
          score: lexicalScore,
          normalizedScore: false,
        };
      })
      .sort((left, right) => right.lexicalScore - left.lexicalScore
        || right.updatedAt.localeCompare(left.updatedAt));

    if (input.semantic && eligible.length) {
      const pool = eligible.slice(0, MAX_SEMANTIC_EXPERIENCE_CANDIDATES);
      const semantic: KstarSemanticRankResult = await semanticRank(input.userId, input.query, pool.map(row => ({
        id: row.candidateId,
        text: row.text,
      })));
      if (semantic.status === 'ok') {
        for (const row of pool) {
          const semanticScore = semantic.scores.get(row.candidateId) ?? 0;
          if (row.lexicalScore > 0) {
            const lexicalNorm = Math.min(1, row.lexicalScore / 4);
            row.score = Math.min(1, lexicalNorm * 0.65 + semanticScore * 0.35);
            row.normalizedScore = true;
          } else if (semanticScore >= MIN_SEMANTIC_ONLY_SCORE) {
            row.score = Math.min(1, semanticScore * 0.7);
            row.normalizedScore = true;
          }
        }
        for (const row of eligible.slice(MAX_SEMANTIC_EXPERIENCE_CANDIDATES)) {
          if (row.lexicalScore > 0) {
            row.score = Math.min(1, row.lexicalScore / 4) * 0.65;
            row.normalizedScore = true;
          }
        }
      }
    }

    const usable = eligible
      .filter(row => row.score > 0)
      .sort((left, right) => right.score - left.score
        || right.updatedAt.localeCompare(left.updatedAt));

    const relatedPastTasks: KstarRelatedTaskView[] = [];
    for (const candidate of usable.slice(0, maxPastTasks)) {
      const env = candidate.envelope;
      const title = bounded(env.title, 200) || bounded(env.goalText, 200);
      if (!title) continue;
      const summary = bounded(
        env.review?.lesson
        || env.review?.reason
        || env.userConfirmation?.note
        || env.forecast?.summary
        || env.goalText,
        800,
      );
      if (!summary) continue;
      relatedPastTasks.push({
        taskId: env.cogseedTaskId || env.legacyTaskId || env.id,
        requirementId: env.legacyRequirementId || env.id,
        title,
        summary,
        outcome: mapEnvelopeOutcome(env),
        similarity: candidate.normalizedScore
          ? Math.min(1, candidate.score)
          : Math.min(1, candidate.score / Math.max(4, new Set(querySignals(input)).size)),
        ...(candidate.problemType ? { problemType: candidate.problemType } : {}),
        citation: `kstar:envelope/${env.id}`,
        evidenceRefs: [...new Set([
          `envelope:${env.id}`,
          ...(env.cogseedTaskId ? [`task:${env.cogseedTaskId}`] : []),
          ...(env.legacyTaskId ? [`task:${env.legacyTaskId}`] : []),
          ...(env.review?.reviewId ? [`review:${env.review.reviewId}`] : []),
          ...env.knowledge.l1RuleIds.slice(0, 6).map(refId => `rule:${refId}`),
          ...env.knowledge.l2ReadRefs.slice(0, 6).map(refId => `rule:${refId}`),
        ])],
      });
    }

    const forecasts: KstarForecastView[] = [];
    for (const candidate of usable) {
      if (forecasts.length >= maxForecasts) break;
      const view = buildEnvelopeForecastView(candidate.envelope);
      if (view) forecasts.push(view);
    }

    return {
      relatedPastTasks,
      forecasts,
      ...(relatedPastTasks.length || forecasts.length
        ? {}
        : { degradationReason: usable.length ? 'no_related_task' : 'kstar_empty' }),
    };
  } catch {
    return {
      relatedPastTasks: [],
      forecasts: [],
      degradationReason: 'query_error',
    };
  }
}
