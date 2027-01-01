import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const requireCjs = createRequire(import.meta.url);
const rendererEntry = resolve(__dirname, '../../src/renderer-next/dist/index.html');

function runWorkspace(mode: 'workspace' | 'peer' | 'scale' | 'empty') {
  expect(existsSync(rendererEntry), 'Build the production renderer before opening Electron').toBe(true);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const temporary = mkdtempSync(join(tmpdir(), 'cogseed-ontology-'));
  try {
    const result = spawnSync(electron, [resolve(__dirname, 'fixtures/react-ontology-md.cjs'), rendererEntry, mode], {
      env: { ...env, COGSEED_ONTOLOGY_FIXTURE_DIR: temporary },
      encoding: 'utf8', timeout: mode === 'scale' ? 120_000 : 60_000, killSignal: 'SIGKILL',
    });
    expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || result.signal || ''}`).toBe(0);
    const report = JSON.parse(result.stdout.trim().split('\n').filter(Boolean).pop()!);
    expect(report.mode).toBe(mode);
    expect(report.failed).toEqual([]);
    return report;
  } finally {
    rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
  }
}

const desktop = it.runIf(process.env.COGSEED_VERIFY_REACT_DESKTOP === '1');

desktop('reads, edits, versions and deep-links the Markdown-first ontology page', () => {
  expect(runWorkspace('workspace').passes.length).toBeGreaterThanOrEqual(13);
}, 70_000);

desktop('refreshes open documents across two windows and rejects stale confirmation and stale drafts', () => {
  expect(runWorkspace('peer').metrics).toMatchObject({ lifecycleWrites: 2, conflict: true });
}, 70_000);

desktop('searches 1000 stored Markdown documents and opens the final rule through the real IPC handlers', () => {
  const { metrics } = runWorkspace('scale');
  process.stdout.write(`ONTOLOGY_SCALE ${JSON.stringify(metrics)}\n`);
  expect(metrics.records).toBe(1000);
  expect(metrics.searchRequests).toBeGreaterThan(0);
  expect(metrics.last.rendererWorkingSetMiB).toBeGreaterThan(0);
}, 130_000);

desktop('keeps the empty ontology state compact and centered', () => {
  const { passes } = runWorkspace('empty');
  expect(passes).toContain('empty ontology state keeps a compact vertical rhythm');
}, 70_000);
