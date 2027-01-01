/**
 * Async runtime admission & read-filtering over formal cognition/ability assets.
 *
 * Extracted from legacy `recall/prompt-injection.ts` and
 * `recall/asset-source-availability.ts` with zero dependency on retired
 * `recall/candidate-service.ts` or `recall/context-projection.ts`.
 */
import { createLogger } from '../../logger';
import { logErrorRef, maskId } from '../../util/log-redact';
import { isCognitionSourceEnabled } from './source-control';
import { readLocatedSource } from './source-locator';
import type { RecallAbilityAssetRecord } from './asset-types';
import {
  evaluateAssetRuntimeEligibility,
  type AssetRuntimeContext,
  type AssetRuntimeEligibility,
} from './runtime-eligibility';
import type { CognitionSourceRef } from './source-service';

const log = createLogger('cognition.asset-read-filter');

export interface RecallPromptCitation {
  assetId: string;
  recordId?: string;
  title: string;
  type: RecallAbilityAssetRecord['type'];
  version: string;
  scope: string;
  projectionId: string;
  forecastId?: string;
  matchScore?: number;
  matchMethod?: 'ontology' | 'manual' | 'semantic' | 'skill_invoked' | 'semantic_ontology' | 'recency_fallback' | 'standing_preference';
  home?: 'ontology' | 'skill';
  homeLabel?: string;
  homeKind?: 'assertion' | 'rule' | 'bundle';
  homeId?: string;
  homeTitle?: string;
}

export type RecallAgentReadContext = Pick<
  AssetRuntimeContext,
  'agentId' | 'roleId' | 'projectId' | 'workspaceId' | 'conversationKind' | 'fileKinds' | 'purpose' | 'taskText' | 'scope'
>;

type AssetSourceDependencies = Pick<
  RecallAbilityAssetRecord,
  'id' | 'evidenceRefs' | 'candidateId' | 'sourceCandidateIds' | 'sourceSessionIds'
>;

export type AssetSourceAvailability = (asset: AssetSourceDependencies) => Promise<boolean>;

const CONTENT_VERSION_RE = /^sha256:[a-f0-9]{64}$/;

/**
 * Per-read source availability checker.
 * Verifies every evidence source ref is still enabled (not paused/removed) and,
 * when a located message carries a content digest, verifies the message is still live.
 */
export function createAssetSourceAvailability(userId: string): AssetSourceAvailability {
  const controlCache = new Map<string, Promise<boolean>>();
  const locatedCache = new Map<string, Promise<boolean>>();

  const sourceEnabled = (ref: CognitionSourceRef): Promise<boolean> => {
    const key = `${ref.kind}:${ref.subtype || ''}:${ref.id}`;
    if (!controlCache.has(key)) {
      controlCache.set(key, isCognitionSourceEnabled(userId, ref).catch(() => false));
    }
    return controlCache.get(key)!;
  };

  const locatedAvailable = (ref: CognitionSourceRef): Promise<boolean> => {
    const key = JSON.stringify([ref.kind, ref.id, ref.sourceVersion, ref.locator]);
    if (!locatedCache.has(key)) {
      locatedCache.set(
        key,
        readLocatedSource(userId, ref).then((res) => res.state === 'available').catch(() => false),
      );
    }
    return locatedCache.get(key)!;
  };

  return async (asset: AssetSourceDependencies): Promise<boolean> => {
    const refs = Array.isArray(asset.evidenceRefs) ? asset.evidenceRefs : [];
    for (const ref of refs) {
      if (!(await sourceEnabled(ref))) return false;
      if (ref.kind === 'conversation' && ref.subtype === 'message' && ref.locator && CONTENT_VERSION_RE.test(ref.sourceVersion || '')) {
        if (!(await locatedAvailable(ref))) return false;
      }
    }
    return true;
  };
}

async function hasUserAuthorizedPersonalDefaultUse(
  userId: string,
  asset: RecallAbilityAssetRecord,
): Promise<boolean> {
  if (asset.type !== 'personal' || asset.lifecycleStatus !== 'user_confirmed_unverified' || asset.maturity === 'seed') {
    return false;
  }
  const { readReviewDecision } = await import('./review-decision');
  for (const candidateId of new Set([asset.candidateId, ...(asset.sourceCandidateIds || [])])) {
    if (!candidateId || !asset.reviewDecisionId) continue;
    const decision = await readReviewDecision(userId, `recall_candidate:${candidateId}`, asset.reviewDecisionId);
    if (decision?.actor === 'user' && (decision.decision_type === 'accept' || decision.decision_type === 'modify')) {
      return true;
    }
  }
  return false;
}

export async function evaluateRecallAssetRuntimeEligibility(
  userId: string,
  asset: RecallAbilityAssetRecord,
  context: AssetRuntimeContext = {},
  sourcesAvailable: AssetSourceAvailability = createAssetSourceAvailability(userId),
): Promise<AssetRuntimeEligibility> {
  const defaultUseAuthorized = await hasUserAuthorizedPersonalDefaultUse(userId, asset);
  const sourceAvailable = await sourcesAvailable(asset);
  return evaluateAssetRuntimeEligibility({
    defaultUseAuthorized,
    status: asset.status,
    maturity: asset.maturity,
    lifecycleStatus: asset.lifecycleStatus,
    scope: asset.scope,
    ...(asset.access ? { access: asset.access } : {}),
    ...(asset.crossScopeConfirmedAt ? { crossScopeConfirmedAt: asset.crossScopeConfirmedAt } : {}),
    ...(asset.scopePolicy ? { scopePolicy: asset.scopePolicy } : {}),
    applicableWhen: asset.applicableWhen,
    ...(asset.forbiddenWhen ? { forbiddenWhen: asset.forbiddenWhen } : {}),
  }, {
    ...context,
    sourceAvailable: sourceAvailable && context.sourceAvailable !== false,
  });
}

export async function evaluateRecallAssetAgentReadEligibility(
  userId: string,
  asset: RecallAbilityAssetRecord,
  context: RecallAgentReadContext = {},
  sourcesAvailable: AssetSourceAvailability = createAssetSourceAvailability(userId),
): Promise<AssetRuntimeEligibility> {
  return evaluateRecallAssetRuntimeEligibility(userId, asset, {
    ...context,
    purpose: context.purpose || context.taskText,
    operation: 'inspect',
  }, sourcesAvailable);
}

export function recallAssetAgentReadBlockReasons(
  eligibility: AssetRuntimeEligibility,
): AssetRuntimeEligibility['reasons'] {
  return eligibility.reasons;
}

export async function filterRecallAssetsForAgentRead(
  userId: string,
  assets: readonly RecallAbilityAssetRecord[],
  context: RecallAgentReadContext = {},
  operation: 'inspect' | 'default_injection' = 'inspect',
): Promise<RecallAbilityAssetRecord[]> {
  const sourcesAvailable = createAssetSourceAvailability(userId);
  const eligible = new Array<RecallAbilityAssetRecord | null>(assets.length).fill(null);
  let next = 0;
  const workerCount = Math.min(8, assets.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (next < assets.length) {
      const index = next;
      next += 1;
      const asset = assets[index];
      try {
        const result = operation === 'inspect'
          ? await evaluateRecallAssetAgentReadEligibility(userId, asset, context, sourcesAvailable)
          : await evaluateRecallAssetRuntimeEligibility(userId, asset, {
            ...context,
            purpose: context.purpose || context.taskText,
            operation,
          }, sourcesAvailable);
        if (!recallAssetAgentReadBlockReasons(result).length) eligible[index] = asset;
      } catch (error) {
        log.warn('asset runtime eligibility failed during agent read', {
          userId: maskId(userId),
          assetId: maskId(asset.id),
          error: logErrorRef(error as Error),
        });
      }
    }
  }));
  return eligible.filter((asset): asset is RecallAbilityAssetRecord => asset !== null);
}

export async function filterRecallAssetsForDefaultInjection(
  userId: string,
  assets: readonly RecallAbilityAssetRecord[],
  context: RecallAgentReadContext = {},
): Promise<RecallAbilityAssetRecord[]> {
  return filterRecallAssetsForAgentRead(userId, assets, context, 'default_injection');
}
