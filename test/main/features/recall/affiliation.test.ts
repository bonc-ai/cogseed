import { describe, expect, it } from 'vitest';
import { affiliationTier, orderByAffiliation } from '../../../../src/main/features/recall/affiliation';

describe('认知资产空间归属分层', () => {
  it('ranks bound-to-current above general above cross-space', () => {
    expect(affiliationTier('space-a', 'space-a')).toBe(2);
    expect(affiliationTier(undefined, 'space-a')).toBe(1);
    expect(affiliationTier('space-b', 'space-a')).toBe(0);
  });

  it('keeps a single tier when no space context exists', () => {
    expect(affiliationTier('space-a', undefined)).toBe(0);
    expect(affiliationTier(undefined, undefined)).toBe(0);
  });

  it('orders stably inside each tier', () => {
    const assets = [
      { id: 'cross', affiliationSpaceId: 'space-b' },
      { id: 'mine-1', affiliationSpaceId: 'space-a' },
      { id: 'general-1' },
      { id: 'mine-2', affiliationSpaceId: 'space-a' },
      { id: 'general-2' },
    ];
    expect(orderByAffiliation(assets, 'space-a').map((asset) => asset.id))
      .toEqual(['mine-1', 'mine-2', 'general-1', 'general-2', 'cross']);
  });

  it('leaves the input order untouched without a space context', () => {
    const assets = [{ id: 'a', affiliationSpaceId: 'space-b' }, { id: 'b' }];
    expect(orderByAffiliation(assets, undefined).map((asset) => asset.id)).toEqual(['a', 'b']);
  });
});