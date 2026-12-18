/** 认知资产的空间归属分层。归属不是隔离：绑定的空间内优先使用，通用资产
 *  次之，跨空间资产仍可绕路使用（排在最后，并在注入时标注所属空间）。 */
export function affiliationTier(
  affiliationSpaceId: string | undefined,
  workspaceId: string | undefined,
): number {
  if (!workspaceId) return 0;
  if (affiliationSpaceId && affiliationSpaceId === workspaceId) return 2;
  return affiliationSpaceId ? 0 : 1;
}

/** 稳定分层排序：tier 高者在前，同层保持输入顺序（语义序等）。 */
export function orderByAffiliation<T extends { affiliationSpaceId?: string }>(
  assets: readonly T[],
  workspaceId: string | undefined,
): T[] {
  if (!workspaceId) return [...assets];
  return assets
    .map((asset, index) => ({ asset, index, tier: affiliationTier(asset.affiliationSpaceId, workspaceId) }))
    .sort((a, b) => b.tier - a.tier || a.index - b.index)
    .map((row) => row.asset);
}
