import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

const catalogs = [
  ['CogSeed', 'src/main/data/avatars.json'],
] as const;

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function validateCatalog(label: string, relPath: string, catalog: any): void {
  expect(catalog && typeof catalog, `${label} must be an object: ${relPath}`).toBe('object');
  expect(typeof catalog.commander_default?.icon, `${label} missing commander_default.icon: ${relPath}`).toBe('string');
  expect(typeof catalog.commander_default?.color, `${label} missing commander_default.color: ${relPath}`).toBe('string');
  expect(Array.isArray(catalog.icons) && catalog.icons.length > 0, `${label}.icons must be non-empty: ${relPath}`).toBe(true);
  expect(Array.isArray(catalog.colors) && catalog.colors.length > 0, `${label}.colors must be non-empty: ${relPath}`).toBe(true);

  const iconIds = new Set<string>();
  for (const icon of catalog.icons || []) {
    expect(typeof icon?.id, `${label}.icons contains invalid entry: ${relPath}`).toBe('string');
    expect(typeof icon?.label, `${label}.icons contains invalid entry: ${relPath}`).toBe('string');
    expect(typeof icon?.svg, `${label}.icons contains invalid entry: ${relPath}`).toBe('string');
    expect(iconIds.has(icon.id), `${label}.icons duplicate id "${icon.id}": ${relPath}`).toBe(false);
    iconIds.add(icon.id);
  }

  const colorIds = new Set<string>();
  for (const color of catalog.colors || []) {
    expect(typeof color?.id, `${label}.colors contains invalid entry: ${relPath}`).toBe('string');
    expect(typeof color?.label, `${label}.colors contains invalid entry: ${relPath}`).toBe('string');
    expect(typeof color?.bg, `${label}.colors contains invalid entry: ${relPath}`).toBe('string');
    expect(typeof color?.fg, `${label}.colors contains invalid entry: ${relPath}`).toBe('string');
    expect(colorIds.has(color.id), `${label}.colors duplicate id "${color.id}": ${relPath}`).toBe(false);
    colorIds.add(color.id);
  }

  expect(iconIds.has(catalog.commander_default.icon), `${label}.commander_default.icon is not in icons: ${relPath}`).toBe(true);
  expect(colorIds.has(catalog.commander_default.color), `${label}.commander_default.color is not in colors: ${relPath}`).toBe(true);
}

describe('avatar catalogs', () => {
  it('bundles six distinct original companions outside the frozen native seed pool', () => {
    const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, catalogs[0][1]), 'utf8'));
    const brands = catalog.icons.filter((icon: any) => icon.external_cli);
    expect(brands.map((icon: any) => icon.external_cli).sort()).toEqual(['claude', 'codex', 'hermes', 'openclaw', 'opencode', 'workbuddy']);
    const provenance = JSON.parse(fs.readFileSync(path.join(repoRoot, 'src/resources/avatars/external-original/provenance.json'), 'utf8'));
    const hashes = new Set<string>();
    for (const icon of brands) {
      expect(icon.id).toBe('external-' + icon.external_cli);
      expect(icon.assistant_portrait).not.toBe(true);
      expect(catalog.assistant_defaults).not.toContain(icon.id);
      expect(icon.source_url).toBeUndefined();
      expect(icon.source_type).toBe('original-ai-generated');
      expect(icon.source_file).toBe('src/resources/avatars/external-original/provenance.json');
      expect(icon.imageUrl).toBe('../resources/avatars/external-original/' + icon.external_cli + '.webp');
      const file = path.resolve(repoRoot, 'src/renderer', icon.imageUrl);
      const bytes = fs.readFileSync(file);
      const hash = createHash('sha256').update(bytes).digest('hex');
      const source = provenance.assets.find((row: any) => row.id === icon.id);
      expect(source?.sha256).toBe(hash);
      expect(source?.dimensions).toEqual([256, 256]);
      expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
      expect(bytes.toString('ascii', 8, 12)).toBe('WEBP');
      hashes.add(hash);
    }
    expect(hashes.size).toBe(6);
    expect(catalog.commander_default).toEqual({ icon: 'cogseed', color: 'mint' });
    expect(catalog.assistant_defaults).toEqual([
      'squirrel-classic', 'squirrel-round-glasses', 'squirrel-headset', 'squirrel-magnifier',
      'squirrel-goggles', 'squirrel-graduation-cap', 'squirrel-beret', 'squirrel-safety-helmet',
      'squirrel-detective-cap', 'squirrel-leaf-sprout', 'squirrel-bandana', 'squirrel-wink-wave',
    ]);
  });
  it('ships every selectable portrait and keeps the default identity pool valid', () => {
    const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, catalogs[0][1]), 'utf8'));
    const portraits = catalog.icons.filter((icon: any) => icon.assistant_portrait);
    expect(portraits.length).toBeGreaterThanOrEqual(12);
    for (const icon of portraits) {
      const file = path.resolve(repoRoot, 'src/renderer', icon.imageUrl);
      const bytes = fs.readFileSync(file);
      expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
      expect(bytes.toString('ascii', 8, 12)).toBe('WEBP');
    }
    expect(new Set(catalog.assistant_defaults).size).toBe(12);
    for (const id of catalog.assistant_defaults) expect(portraits.some((icon: any) => icon.id === id)).toBe(true);
    const build = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).build;
    expect(build.files).toContain('src/resources/avatars/**/*');
  });
  it('keeps the bundled avatar resource valid', () => {
    const rows = catalogs.map(([label, relPath]) => {
      const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, relPath), 'utf8'));
      validateCatalog(label, relPath, catalog);
      return { label, relPath, normalized: stableStringify(catalog) };
    });

    expect(rows[0].normalized.length).toBeGreaterThan(0);
  });
});
