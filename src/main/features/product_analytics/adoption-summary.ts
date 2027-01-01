/**
 * 采用三态闭环：把本地回执收敛成「用上了 / 没算上 / 无法判定」的计数。
 *
 * 口径：specs/011-s6-north-star-metrics/client-tracking-list.md §2.3。
 *
 * 两类资产的判定域不同，不能共用：
 *  - 能力资产：注入回执 injected + boundary=real，排除 exp-*（经验条目）与 onto-*（遗留画像镜像）。
 *  - 本体：查询回执的 recordRefs；投影带入的 onto-* 只有本地回执，拿不到采用凭据，只能落无法判定。
 *
 * 关键不变量：无回执 ≠ 没用。能力资产没有回执一律落「无法判定」。
 * 计数省略（missing/conflict）与显式 0 是两件事，调用方不得互相顶替。
 */
import type { InjectionReceipt } from '../cognition/injection-receipt';
import type { AssetUsageReceipt } from '../cognition/asset-usage-receipt';
import type { OntologyQueryReadRef } from '../cognition/ontology-shared/query-receipt';

export interface AdoptionInput {
  injections: ReadonlyArray<Pick<InjectionReceipt, 'assetId' | 'assetVersion' | 'status' | 'boundary'>>;
  /**
   * 已采用回执：**必须来自 `listAppliedUsageReceipts`**（applied + boundary=real 的
   * 唯一判定入口）。本模块不自己组合状态，避免出现第二处采用判定。
   */
  appliedReceipts: ReadonlyArray<Pick<AssetUsageReceipt, 'assetId' | 'assetVersion'>>;
  /** 其余回执（未采用 / 被否定 / 无法核验），由调用方按真实边界预筛。 */
  otherReceipts: ReadonlyArray<Pick<AssetUsageReceipt, 'assetId' | 'assetVersion' | 'status'>>;
  ontologyQueryRefs: ReadonlyArray<Pick<OntologyQueryReadRef, 'moduleId' | 'recordId' | 'recordVersion'>>;
  ontologyUsage: ReadonlyArray<{ moduleId: string; recordId: string; recordVersion: number }>;
  /** 产出是否可读。false → 整条摘要落 missing（证据链没收尾）。 */
  resultReadable: boolean;
}

export interface AdoptionCounts {
  ontology_count: number;
  ability_asset_count: number;
  unverified_count: number;
}

export type AdoptionClosure =
  | { state: 'complete'; counts: AdoptionCounts }
  | { state: 'missing' }
  | { state: 'conflict' };

const version = (value: string): string => String(value).replace(/^v/, '');
const NOT_ADOPTED = new Set(['considered_not_applicable', 'available_no_opportunity', 'contradicted']);

function isFormalAbilityAssetId(id: string): boolean {
  return !id.startsWith('exp-') && !id.startsWith('onto-');
}

/** 能力资产判定域：real 注入的正式资产，按对象去重（不按版本）。 */
function abilityDomain(injections: AdoptionInput['injections']): Map<string, Set<string>> {
  const domain = new Map<string, Set<string>>();
  for (const receipt of injections) {
    if (receipt.status !== 'injected' || receipt.boundary !== 'real') continue;
    if (!isFormalAbilityAssetId(receipt.assetId)) continue;
    const versions = domain.get(receipt.assetId) ?? new Set<string>();
    versions.add(version(receipt.assetVersion));
    domain.set(receipt.assetId, versions);
  }
  return domain;
}

/** 本体判定域：查询回执里的记录版本 + 仅经投影带入的 onto-* 对象。 */
function ontologyDomains(injections: AdoptionInput['injections'], refs: AdoptionInput['ontologyQueryRefs']): {
  queried: Set<string>;
  projectedOnly: Set<string>;
} {
  const queried = new Set<string>();
  for (const ref of refs) queried.add(`${ref.moduleId}:${ref.recordId}@${ref.recordVersion}`);
  const projectedOnly = new Set<string>();
  for (const receipt of injections) {
    if (receipt.status !== 'injected' || receipt.boundary !== 'real') continue;
    if (!receipt.assetId.startsWith('onto-')) continue;
    projectedOnly.add(receipt.assetId);
  }
  return { queried, projectedOnly };
}

/**
 * 收敛一次运行的采用结果。冲突（同一对象既采用又被否定）返回 conflict，
 * 证据链未收尾（产出读不到）返回 missing——两者都不出计数。
 */
export function summarizeAdoption(input: AdoptionInput): AdoptionClosure {
  if (!input.resultReadable) return { state: 'missing' };
  if (hasConflictingReceipts(input.appliedReceipts, input.otherReceipts)) return { state: 'conflict' };

  let abilityAdopted = 0;
  let unverified = 0;

  for (const [assetId, injectedVersions] of abilityDomain(input.injections)) {
    const applied = input.appliedReceipts.filter((receipt) => receipt.assetId === assetId);
    const others = input.otherReceipts.filter((receipt) => receipt.assetId === assetId);

    if (applied.some((receipt) => injectedVersions.has(version(receipt.assetVersion)))) {
      abilityAdopted += 1;
      continue;
    }
    if (applied.length > 0 || others.length > 0) {
      // 有回执但版本对不上：版本漂移，落无法判定。
      const aligned = [...applied, ...others].some(
        (receipt) => injectedVersions.has(version(receipt.assetVersion)),
      );
      if (!aligned) {
        unverified += 1;
        continue;
      }
      if (others.some((receipt) => NOT_ADOPTED.has(receipt.status))) continue;
      unverified += 1;
      continue;
    }
    // 无回执 ≠ 没用：只有无法判定。
    unverified += 1;
  }

  const { queried, projectedOnly } = ontologyDomains(input.injections, input.ontologyQueryRefs);
  const cited = new Set(input.ontologyUsage.map((row) => `${row.moduleId}:${row.recordId}@${row.recordVersion}`));
  let ontologyAdopted = 0;
  for (const key of queried) {
    if (cited.has(key)) ontologyAdopted += 1;
  }
  // 仅投影带入的本体拿不到采用凭据；引用与否都无法判定。
  unverified += projectedOnly.size;

  return {
    state: 'complete',
    counts: { ontology_count: ontologyAdopted, ability_asset_count: abilityAdopted, unverified_count: unverified },
  };
}

function hasConflictingReceipts(
  appliedReceipts: AdoptionInput['appliedReceipts'],
  otherReceipts: AdoptionInput['otherReceipts'],
): boolean {
  const adopted = new Set(appliedReceipts.map((receipt) => receipt.assetId));
  const contradicted = new Set(
    otherReceipts.filter((receipt) => receipt.status === 'contradicted').map((receipt) => receipt.assetId),
  );
  for (const id of adopted) if (contradicted.has(id)) return true;
  return false;
}
