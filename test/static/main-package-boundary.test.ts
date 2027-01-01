import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import { expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { FileMatcher } = createRequire(require.resolve('electron-builder'))('app-builder-lib/out/fileMatcher');
const root = process.cwd();
const patterns: string[] = require('../../package.json').build.files;
const matcher = new FileMatcher(root, root, (pattern: string) => pattern, patterns).createFilter();
const packaged = (file: string) => matcher(file, fs.statSync(file));

it('packages desktop entry points and omits offline main-process sources', () => {
  for (const file of [
    'src/main/features/creator/creator-agent-service.ts', 'src/main/features/creator/creator-agent-types.ts',
    'src/main/features/personal_context/callback-server.ts', 'src/main/features/personal_context/manager.ts',
    'src/main/features/personal_context/feishu-dispatch.ts', 'src/main/features/personal_context/application/index.ts',
    'src/main/features/stt/stt-service.ts', 'src/main/features/session_import/extraction-state.ts',
    'src/main/features/session_import/task-context.ts', 'src/main/features/session_import/welcome-message.ts',
    'src/main/util/migrate-agent-layout.ts', 'src/main/features/cogseed_backend/account-migration-files.ts',
    'src/core-agent/src/evolution/user-correction.ts',
    'bootstrap.cjs', 'src/main/index.ts', 'src/main/preload.js', 'src/main/wecom-popup-preload.js',
    'src/main/features/cogseed_runtime/worker-entry.ts', 'src/main/features/kb_embed_worker_entry.ts',
  ]) expect(packaged(path.resolve(file)), file).toBe(true);
  for (const file of [
    'src/main/features/creator/creator-agent-tools.ts', 'src/main/security/creator-validation-runner.ts',
    'src/main/features/jev/adapter.ts', 'src/main/prompts/session-extract.ts',
    'src/main/smoke.ts', 'src/core-agent/src/main.ts',
    'p3394-gateway/test/smoke.cjs', 'p3394-gateway/test/fake-sscli-agent.cjs',
    'p3394-gateway/test/codex-thread-persistence.cjs', 'src/core-agent/src/demo.ts', 'src/core-agent/src/test-scenarios.ts',
  ]) expect(packaged(path.resolve(file)), file).toBe(false);
  for (const pattern of patterns) {
    if (!pattern.startsWith('!src/main/') || pattern.includes('*')) continue;
    const file = path.resolve(pattern.slice(1));
    // Optional development handlers may not exist in every source distribution.
    if (pattern === '!src/main/ipc/dev_handlers.ts' && !fs.existsSync(file)) continue;
    expect(packaged(file), pattern).toBe(false);
  }
});

it('ships only historical session readers and keeps retired management channels out of desktop IPC', () => {
  const main = path.join(root, 'src/main');
  const sources = ts.sys.readDirectory(main, ['.ts', '.js']).map(file => path.normalize(file)).filter(packaged);
  const relative = sources.map(file => path.relative(main, file).split(path.sep).join('/'));
  expect(relative.filter(file => file.startsWith('features/session_import/')).sort()).toEqual([
    'features/session_import/extraction-state.ts',
    'features/session_import/task-context.ts',
    'features/session_import/welcome-message.ts',
  ]);
  expect(relative.filter(file =>
    /^(ipc\/(personal-context|desktop-workbench)\.ts|features\/(desktop_workbench\/|tts(?:_|\.)|reflection-(orchestrator|transcript)\.ts|metacognition\.ts|personal_context\/(application\/management|management|sync-scheduler)\.ts|local_agents\/(?:import_sessions|\w+_sessions|opencode_memory|opencode_tasks)\.ts))/.test(file)
  )).toEqual([]);
  const handlers = sources.filter(file => path.dirname(file) === path.join(main, 'ipc'))
    .map(file => fs.readFileSync(file, 'utf8')).join('\n');
  expect(handlers).not.toMatch(/['"](?:sessionImport\.|ttsAuth\.|personal_context\.|desktop_workbench\.|prefs\.(?:get|set)Metacognition|localAgents\.(?:importClaude|listClaude|listAcp))/);
  for (const channel of ['stt.start', 'stt.results', 'chats.getWelcomePanel', 'chats.getImportedContinuationRequest']) {
    expect(handlers).toContain(`'${channel}'`);
  }
  expect(fs.readFileSync(path.join(main, 'preload.js'), 'utf8')).not.toContain('personal-context:');
});

it('keeps relative imports from shipped main modules inside the desktop package', () => {
  const options = { allowJs: true, resolveJsonModule: true, moduleResolution: ts.ModuleResolutionKind.Bundler };
  const cache = ts.createModuleResolutionCache(root, ts.sys.useCaseSensitiveFileNames ? s => s : s => s.toLowerCase(), options);
  // A declaration such as hub-content-status.d.ts must not hide its runtime .js sibling.
  const host = { ...ts.sys, fileExists: (file: string) => !/\.d\.[cm]?ts$/.test(file) && ts.sys.fileExists(file) };
  const { REQUIRED_RUNTIME_FILES } = require('../../scripts/verify-packaged-launch.cjs');
  const sources = ts.sys.readDirectory(path.join(root, 'src/main'), ['.ts', '.js', '.cjs', '.mjs']);
  const included = new Set(sources.map(file => path.normalize(file)).filter(packaged));
  const checked = new Map<string, boolean>();
  const missing: string[] = [];
  // Follow imports across the Main boundary, including imports of shared dependencies.
  for (const file of included) {
    const text = fs.readFileSync(file, 'utf8');
    for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
      if (!fileName.startsWith('.')) continue;
      const resolved = ts.resolveModuleName(fileName, file, options, host, cache).resolvedModule;
      if (!resolved) {
        missing.push(`${path.relative(root, file)} -> ${fileName} (unresolved)`);
        continue;
      }
      const target = path.normalize(resolved.resolvedFileName);
      if (!checked.has(target)) checked.set(target, packaged(target));
      if (!checked.get(target)) missing.push(`${path.relative(root, file)} -> ${fileName}`);
      else if (/\.[cm]?[jt]s$/.test(target)) included.add(target);
    }
  }
  expect(missing).toEqual([]);
  for (const target of checked.keys()) {
    const relative = path.relative(root, target).split(path.sep).join('/');
    if (relative.startsWith('src/shared/')) expect(REQUIRED_RUNTIME_FILES).toContain(relative);
  }
});
