/**
 * 开始时刻的资产可用性快照：`available` / `none` / `unknown`。
 *
 * 口径：可用 = 至少一条 status=active 且未失效的本体或能力资产（可手动选用即算，
 * 不要求达到默认自动带入档）。读失败一律 `unknown`——**不把未知填成无**，
 * 否则"读不到"会被读成"用户还没有资产"，北极星的护栏就失效了。
 */
import { createLogger } from '../../logger';
import { listAbilityAssets } from '../cognition/asset-service';
import { listOntologiesMd } from '../cognition/ontology-md/store';
import type { AvailabilityState } from './types';

const log = createLogger('product_analytics/asset-availability');

export interface AssetAvailability {
  state: AvailabilityState;
  count?: number;
}

export async function readAssetAvailability(userId: string): Promise<AssetAvailability> {
  try {
    const [mdOntologies, assets] = await Promise.all([
      Promise.resolve(listOntologiesMd(userId, { includeArchived: false })),
      listAbilityAssets(userId),
    ]);
    // listAbilityAssets also projects Markdown rules and entities. Count
    // those once through the document summary alongside its other items.
    const activeAssets = assets.filter((asset) => asset.status === 'active' && asset.home !== 'ontology').length;
    const mdItems = mdOntologies.reduce(
      (sum, summary) =>
        sum
        + summary.counts.concepts
        + summary.counts.entities
        + summary.counts.relations
        + summary.counts.facts
        + summary.counts.rules
        + summary.counts.openIssues,
      0,
    );
    const count = activeAssets + mdItems;
    return count > 0 ? { state: 'available', count } : { state: 'none', count: 0 };
  } catch (error) {
    log.warn('asset availability read failed; reporting unknown', { error: (error as Error)?.message });
    return { state: 'unknown' };
  }
}
