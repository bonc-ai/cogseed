import { beforeAll, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import path from 'node:path';

const requireCjs = createRequire(import.meta.url);
beforeAll(() => {
  const root = path.resolve(__dirname, '../..');
  if (!existsSync(path.join(root, 'src/renderer-next/dist/index.html'))) {
    execFileSync(process.execPath, ['scripts/build-bot-renderer.cjs'], { cwd: root, timeout: 120000 });
  }
}, 130_000);

function runPage(name: string) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(requireCjs('electron'), [path.join(__dirname, 'fixtures', name)], {
    env, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL',
  });
  expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || result.signal || ''}`).toBe(0);
  return JSON.parse(String(result.stdout).trim().split('\n').filter(Boolean).pop()!);
}

it('confirms transcript access on the real production page before submitting', () => {
  expect(runPage('tencent-permission-page.cjs')).toMatchObject({
    ok: true, widths: [1280, 600], previewEscaped: true, keyboard: true, denialBlocked: true, confirmedFixtureCommits: 1,
  });
}, 70_000);

it('cancels real approval dialogs and drains the production page queue', () => {
  expect(runPage('bash-permission-cancel-page.cjs')).toMatchObject({
    ok: true, widths: [1280, 600], cancelledDenied: true, queueRecovered: true,
    staleAllowIgnored: true, keyboard: true, focusReturned: true, modeWrites: 0,
  });
}, 70_000);
