import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';

const rendererEntry = join(__dirname, '../../src/renderer-next/dist/index.html');
const timelineOnly = process.env.COGSEED_VERIFY_REACT_TIMELINE_ONLY === '1';
const botCreation = process.env.COGSEED_VERIFY_REACT_BOT_CREATION === '1';
const collaboration = process.env.COGSEED_VERIFY_REACT_COLLABORATION === '1';
const executionOnly = process.env.COGSEED_VERIFY_REACT_EXECUTION_ONLY === '1';
const personalRules = process.env.COGSEED_VERIFY_REACT_PERSONAL_RULES === '1';
const enabled = personalRules || collaboration || botCreation || timelineOnly || executionOnly || process.env.COGSEED_VERIFY_REACT_DESKTOP === '1';

it.runIf(enabled)(personalRules ? 'manages pinned materials and personal assistant rules from history in Electron' :
  collaboration ? 'sends scoped members, mentions and references in one Electron submission and recovers its receipt' :
  executionOnly ? 'shows and controls the original task from the Electron timeline' : botCreation
  ? 'opens and saves the new BOT form through Electron' : timelineOnly
  ? 'keeps the built React timeline, workspace and composer consistent through Electron'
  : 'opens the built React workbench and plugin management through the original Electron preload', () => {
  expect(existsSync(rendererEntry), 'Build the production renderer before running its Electron fixture').toBe(true);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const requireCjs = createRequire(import.meta.url);
  const stock = join(dirname(requireCjs.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireCjs('electron');
  const result = spawnSync(electron, [join(__dirname, 'fixtures/react-bot-thread.cjs'), rendererEntry], {
    env, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL',
  });
  expect(result.status, `${result.stdout}\n${result.stderr}\n${result.error || result.signal || ''}`).toBe(0);
}, 40000);
