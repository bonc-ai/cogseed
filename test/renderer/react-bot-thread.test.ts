import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';

const rendererEntry = join(__dirname, '../../src/renderer-next/dist/index.html');
const restartScenarios: Record<string, string[]> = {
  ROUTE_RESTART: ['selecting', 'decided', 'replay'],
  STEER_RESTART: ['pending', 'taken', 'consumed', 'replay'],
  GROUP_CREATION_RESTART: ['space', 'roster', 'replay'],
};
const modes = ['WORKBENCH', 'BOT_CREATION', 'COLLABORATION', 'GROUP_BOUNDARIES', ...Object.keys(restartScenarios), 'EXECUTION_ONLY', 'PERSONAL_RULES', 'TIMELINE_ONLY'];
const modeKey = (mode: string) => 'COGSEED_VERIFY_REACT_' + mode;
const selected = modes.filter(mode => process.env[modeKey(mode)] === '1');
// Keep every desktop mode visible in the Vitest report even when the
// current gate selects only specific modes. Workbench includes the timeline.
const scenarios = modes.filter(mode => mode !== 'TIMELINE_ONLY' || selected.includes(mode));
for (const mode of scenarios) {
  const enabled = selected.length ? selected.includes(mode) : process.env.COGSEED_VERIFY_REACT_DESKTOP === '1';
  it.runIf(enabled)(`exercises the production Electron assistant page in ${mode} mode`, () => exercise(mode), 60000);
}

function exercise(mode: string) {
  expect(existsSync(rendererEntry), 'Build the production renderer before running its Electron fixture').toBe(true);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  for (const key of modes) delete env[modeKey(key)];
  if (mode !== 'WORKBENCH') env[modeKey(mode)] = '1';
  const requireCjs = createRequire(import.meta.url);
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const phases = restartScenarios[mode];
  if (phases) {
    const isolated = mkdtempSync(join(tmpdir(), 'cogseed-restart-'));
    try {
      for (const phase of phases) {
        const result = spawnSync(electron, [join(__dirname, 'fixtures/react-bot-thread.cjs'), rendererEntry], {
          env: { ...env, COGSEED_VERIFY_REACT_GROUP_BOUNDARIES: '1', COGSEED_RESTART_DIR: isolated, COGSEED_RESTART_PHASE: phase },
          encoding: 'utf8', timeout: 18000, killSignal: 'SIGKILL',
        });
        expect(result.status, `${phase}\n${result.stdout}\n${result.stderr}`).toBe(phase === 'replay' ? 0 : 73);
        if (mode === 'GROUP_CREATION_RESTART') {
          const home = join(isolated, 'data', 'react-desktop-fixture');
          const folder = join(home, 'local', 'creator', 'group-requests');
          const files = readdirSync(folder).filter(name => name.endsWith('.json'));
          expect(files).toHaveLength(1);
          const receipt = JSON.parse(readFileSync(join(folder, files[0]), 'utf8'));
          expect(Boolean(receipt.pending)).toBe(phase !== 'replay');
          const spaces = readdirSync(join(home, 'cloud', 'spaces')).filter(name => /^sp_group_.*\.json$/.test(name));
          expect(spaces).toEqual([receipt.spaceId + '.json']);
          const group = join(home, 'cloud', 'chats', receipt.cid);
          expect(existsSync(join(group, 'meta.json'))).toBe(phase !== 'space');
          expect(existsSync(join(group, 'members.json'))).toBe(phase === 'replay');
        }
        if (mode === 'STEER_RESTART' && phase !== 'replay') {
          const { cid } = JSON.parse(readFileSync(join(isolated, 'ids.json'), 'utf8'));
          const folder = join(isolated, 'data', 'react-desktop-fixture', 'local', 'group-steering', cid);
          const pointer = JSON.parse(readFileSync(join(folder, 'draft.json'), 'utf8'));
          const receipt = JSON.parse(readFileSync(join(folder, pointer.runId, pointer.turnId, `${pointer.requestId}.json`), 'utf8'));
          expect(receipt).toMatchObject({ cid, state: phase, content: `补充-${phase}`, fingerprint: pointer.fingerprint });
        }
      }
    } finally {
      rmSync(isolated, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
    return;
  }
  const result = spawnSync(electron, [join(__dirname, 'fixtures/react-bot-thread.cjs'), rendererEntry], {
    env, encoding: 'utf8', timeout: mode === 'GROUP_BOUNDARIES' ? 50000 : 30000, killSignal: 'SIGKILL',
  });
  expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || result.signal || ''}`).toBe(0);
}
