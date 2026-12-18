import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const requireCjs = createRequire(import.meta.url);
describe('W3b slow switch compatibility', () => {
  it('uses one isolated compatibility page at 1280/600 for ownership retirement and shared select keyboard behavior', () => {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(requireCjs('electron'), [path.join(__dirname, 'fixtures/external-agent-cancel-search-page.cjs')], {
      env, encoding: 'utf8', timeout: 45_000,
    });
    expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || result.signal || ''}`).toBe(0);
    expect(String(result.stdout).trim(), `${result.stderr}\n${result.error || result.signal || ''}`).not.toBe('');
    const report = JSON.parse(String(result.stdout).trim().split('\n').filter(Boolean).pop()!);
    process.stdout.write('W3B_KEY_DIAGNOSTIC ' + JSON.stringify(report) + '\n');
    expect(report).toMatchObject({ ok: true, mode: 'w3b-slow-switch', widths: [1280, 600] });
    expect(report.rows).toHaveLength(2);
    for (const row of report.rows) {
      expect(row, JSON.stringify(row)).toMatchObject({
        sharedSelect: true, accessible: true, keyboard: true, fitsViewport: true,
        leftRetired: true, newCidEffects: 0, reentryRetired: true, reentryEffects: 0,
        sameUidRetired: true, sameUidEffects: 0, originalFailureVisible: true,
        realEventBeforeCidAssignment: true,
      });
    }
    expect(report.mutations).toEqual([]);
  }, 50_000);
});
