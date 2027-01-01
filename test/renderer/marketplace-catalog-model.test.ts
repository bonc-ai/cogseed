import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  compareMarketplaceVersions,
  marketplaceCatalogRowSchema,
  marketplaceCategoryLabel,
  marketplaceDescription,
  marketplaceExampleTexts,
  marketplaceSkillLabels,
  marketplaceStringList,
  marketplaceUpdateAvailable,
} from '../../src/renderer-next/src/api/marketplace';

describe('marketplace catalog presentation helpers', () => {
  it('picks the description for the active language with a cross-language fallback', () => {
    const both = { description_zh: '中文说明', description_en: 'English description' };
    expect(marketplaceDescription(both, 'zh')).toBe('中文说明');
    expect(marketplaceDescription(both, 'en')).toBe('English description');
    expect(marketplaceDescription(both, 'ja')).toBe('English description');
    expect(marketplaceDescription({ description_zh: '只有中文' }, 'en')).toBe('只有中文');
    expect(marketplaceDescription({ description_en: 'Only English' }, 'zh')).toBe('Only English');
    expect(marketplaceDescription({}, 'zh')).toBe('');
  });

  it('falls back to the live Hub description field when the localized fields are absent', () => {
    // 2026-12-24 真实 Hub: skills return `description` with no description_zh/en.
    const liveRow = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../fixtures/marketplace/live-skill-row.json'), 'utf8'),
    );
    expect(liveRow.description_zh).toBeUndefined();
    expect(liveRow.description_en).toBeUndefined();
    expect(marketplaceCatalogRowSchema.parse(liveRow).description).toBe(liveRow.description);
    expect(marketplaceDescription(liveRow, 'zh')).toBe(liveRow.description);
    expect(marketplaceDescription(liveRow, 'en')).toBe(liveRow.description);
    expect(marketplaceDescription({ description: '当用户提供学习目标…' }, 'zh')).toBe('当用户提供学习目标…');
    expect(marketplaceDescription({ description: 'Live description' }, 'en')).toBe('Live description');
    expect(marketplaceDescription({ description: 'generic', description_zh: '中文说明' }, 'zh')).toBe('中文说明');
    expect(marketplaceDescription({ description: 'generic', description_en: 'English description' }, 'zh')).toBe('English description');
    expect(marketplaceDescription({ description: 'generic', description_en: 'English description' }, 'en')).toBe('English description');
  });

  it('takes at most five examples from strings or prompt objects and falls back to a generic example', () => {
    expect(marketplaceExampleTexts({
      examples: ['a', { prompt: 'b' }, { text: 'c' }, '', { other: 'd' }, 'e', 'f'],
    }, 'generic')).toEqual(['a', 'b', 'c', 'e', 'f']);
    expect(marketplaceExampleTexts({ example_prompts: [{ text: 'legacy' }] }, 'generic')).toEqual(['legacy']);
    expect(marketplaceExampleTexts({ examples: [] }, '请用「A」帮我处理这项工作。'))
      .toEqual(['请用「A」帮我处理这项工作。']);
    expect(marketplaceExampleTexts({}, '')).toEqual([]);
  });

  it('normalizes only non-empty string items for tags and does lists', () => {
    expect(marketplaceStringList(['  表格 ', '', '摘要', 42, null, { name: 'x' }])).toEqual(['表格', '摘要']);
    expect(marketplaceStringList('not-an-array')).toEqual([]);
    expect(marketplaceStringList(undefined)).toEqual([]);
  });

  it('resolves a category label in the active language and falls back to its code', () => {
    const category = { code: 'office', name_zh: '办公', name_en: 'Office', sort_order: 1 };
    expect(marketplaceCategoryLabel(category, 'zh')).toBe('办公');
    expect(marketplaceCategoryLabel(category, 'en')).toBe('Office');
    expect(marketplaceCategoryLabel(category, 'ja')).toBe('Office');
    expect(marketplaceCategoryLabel(undefined, 'zh')).toBe('');
  });

  it('deduplicates the skill labels an agent says it will use', () => {
    expect(marketplaceSkillLabels({
      skill_refs: [{ content_id: 'skill-a', name: 'Alpha' }, { id: 'skill-b' }, 'skill-c'],
      skill_list: ['skill-b', 'Legacy'],
      bundled_skills: [{ name: 'invoice-ocr' }],
      builtin_refs: [{ id: 'builtin:coding' }],
    })).toEqual(['Alpha', 'skill-b', 'skill-c', 'Legacy', 'invoice-ocr', 'coding']);
    expect(marketplaceSkillLabels({})).toEqual([]);
  });

  it('compares dotted and prefixed versions like the classic marketplace helper', () => {
    expect(compareMarketplaceVersions('v1.10.0', '1.9.0')).toBeGreaterThan(0);
    expect(compareMarketplaceVersions('1.0.0', '1.0')).toBe(0);
    expect(compareMarketplaceVersions('1.2.0-beta', '1.2.0')).toBeGreaterThan(0);
    expect(compareMarketplaceVersions('', '1.0.0')).toBe(0);
  });

  it('flags an installed row as an update only when the catalog row is newer', () => {
    const installed = { enabled: true, version: '1.0.0', publishedAt: 100, updatedAt: 100 };
    const row = (version: string, published_at: number, updated_at: number) =>
      ({ version, published_at, updated_at });
    expect(marketplaceUpdateAvailable(row('1.1.0', 100, 100), installed)).toBe(true);
    expect(marketplaceUpdateAvailable(row('v1.0.0', 100, 200), installed)).toBe(true);
    expect(marketplaceUpdateAvailable(row('1.0.0', 100, 100), installed)).toBe(false);
    expect(marketplaceUpdateAvailable(row('0.9.0', 100, 50), installed)).toBe(false);
    expect(marketplaceUpdateAvailable(row('2.0.0', 100, 100), undefined)).toBe(false);
  });
});
