import { it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const requireCjs = createRequire(import.meta.url);
function runReplayFixture(...args: string[]) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(requireCjs('electron'), [path.join(__dirname, 'fixtures/chat-stream-replay-page.cjs'), ...args], {
    env, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL',
  });
  expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || result.signal || ''}`).toBe(0);
  return JSON.parse(String(result.stdout).trim().split('\n').filter(Boolean).pop()!);
}

it.skipIf(process.platform === 'win32')('restores replayed live replies on the compatibility page without overriding disclosure choices', () => {
  const report = runReplayFixture();
  expect(report).toMatchObject({ ok: true, widths: [1280, 600], executionRequests: 0, forbidden: [] });
  expect(report.streamChannels).toEqual(expect.arrayContaining(['sessionImport.events', 'cogseed.dashboard.watch']));
  // Routine streams belong to the mounted routine page only.
  expect(report.streamChannels.every((channel: string) =>
    ['sessionImport.events', 'cogseed.dashboard.watch'].includes(channel))).toBe(true);
  expect(report.scenarios).toEqual([1280, 600].flatMap(width =>
    ['default', 'started', 'expanded', 'collapsed', 'terminal'].map(state => ({ width, state }))));
}, 70_000);

it.skipIf(process.platform === 'win32')('keeps a completed assistant reply settled when stale tool events reach a reopened conversation', () => {
  expect(runReplayFixture('--completed-reopen')).toMatchObject({ ok: true, completedReopen: true, executionRequests: 0, forbidden: [] });
}, 70_000);

// Parent runs this with final-source Electron acceptance; W3 does not launch it.
it.skipIf(process.platform === 'win32')('replays native live/terminal/reopen semantics on the compatibility page at both widths', () => {
  const report = runReplayFixture('--native-process');
  expect(report).toMatchObject({ ok: true, nativeProcess: true, widths: [1280, 600], executionRequests: 0, forbidden: [] });
  expect(report.scenarios).toEqual([1280, 600].flatMap(width =>
    ['completed', 'failed', 'waiting_user', 'cancelled'].map(state => ({ width, state }))));
}, 70_000);


it.skipIf(process.platform === 'win32')('prefers durable message terminals over missing or stale process completion on both production replay paths', () => {
  const report = runReplayFixture('--message-terminal');
  expect(report).toMatchObject({ok:true,messageTerminal:true,executionRequests:0,forbidden:[]});
  expect(report.scenarios).toEqual([
    ...[1280,600].flatMap(width => ['completed','failed','waiting_user','cancelled'].map(state => ({width,state}))),
    ...[1280,600].flatMap(width => ['legacy-kind','legacy-code','unknown-status','cancelled-failure'].map(variant =>
      ({width,state:variant==='cancelled-failure'?'cancelled':'failed',variant}))),
  ]);
  expect(report.retryRequests).toHaveLength(4);
  for(const request of report.retryRequests) expect(request).toMatchObject({run_id:'summary',agent_ids:['failed']});
},70_000);
