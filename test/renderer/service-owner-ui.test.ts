import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const require = createRequire(import.meta.url);
it.skipIf(process.platform === 'win32')('original settings remote-node entry previews explicit owner scope with stale/busy/error guards', () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(require('electron'), [resolve(__dirname, 'fixtures/service-owner-ui.cjs')], {
    cwd: resolve(__dirname, '../..'), env, encoding: 'utf8', timeout: 45000, killSignal: 'SIGKILL',
  });
  expect(result.status, `${result.error || ''}\n${result.stdout}\n${result.stderr}`).toBe(0);
  const output = JSON.parse(result.stdout.trim().split('\n').filter(Boolean).at(-1) || '{}');
  expect(output.failed).toEqual([]);
  expect(output.total).toBeGreaterThanOrEqual(12);
}, 50000);
