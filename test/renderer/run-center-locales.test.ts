// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const root = join(__dirname, '../../src');
const dir = join(root, 'renderer-next/src/components');
const files = readdirSync(dir).filter(file => /^RunCenter.*\.tsx$/.test(file));
const source = files.map(file => readFileSync(join(dir, file), 'utf8')).join('\n');
const keys = new Set([...source.matchAll(/['"](rendererNext\.runCenter\.[\w.]+)['"]/g)].map(match => match[1]));
for (const match of source.matchAll(/['"]((?:common|run_center|rendererNext\.session)\.[\w.-]+)['"]/g)) keys.add(match[1]);
keys.add('common.stop');
keys.add('rendererNext.execution.stopUnconfirmed');
const load = (language: string): Record<string, string> =>
  JSON.parse(readFileSync(join(root, 'renderer/locales', language + '.json'), 'utf8'));
const placeholders = (value: string) => (value.match(/\{\w+\}/g) ?? []).sort();

it('keeps visible Chinese and translation fallbacks out of Run Center views', () => {
  const strings = source.match(/['"`>][^<'"\n`]*\p{Script=Han}[^<'"\n`]*/gu);
  expect(strings).toBeNull();
});

it.each(['zh', 'en', 'ja', 'pt'])('has all Run Center keys and matching placeholders in %s', lang => {
  const table = load(lang);
  const english = load('en');
  expect(keys.has('rendererNext.runCenter.notifyCompleted')).toBe(true);
  for (const key of keys) {
    expect(table[key]?.trim(), key).toBeTruthy();
    expect(english[key]?.trim(), key).toBeTruthy();
    expect(placeholders(table[key]), key).toEqual(placeholders(english[key]));
  }
});
