#!/usr/bin/env node
/**
 * Run Vitest with Electron's embedded Node runtime.
 *
 * The application loads native addons such as better-sqlite3 under Electron.
 * Running tests under the same runtime keeps one native ABI in node_modules and
 * avoids rebuilding the addon before and after every test run.
 */
import { checkLaunch, completion } from './test-env/test-child.cjs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withDefaultWorkerLimit } from './test-worker-args.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const require_ = createRequire(import.meta.url);
const electronBin = require_('electron');
const vitestBin = resolve(here, '..', 'node_modules', 'vitest', 'vitest.mjs');

const forwardedArgs = withDefaultWorkerLimit(process.argv.slice(2));

// `convert-source-map` crashes on malformed inline sourceMappingURL comments
// (tsx dist bundles are a known offender) and Vitest calls it without a
// try/catch while rendering error stacks — one bad file turns a green suite
// into an unhandled SyntaxError. The guard degrades those parses to "no
// sourcemap". It must load before Vitest's own imports, so it is injected
// twice: `--require` for the Vitest main process and NODE_OPTIONS so forked
// workers and helper node processes inherit it too. Loading twice is a no-op.
const sourcemapGuard = resolve(here, 'test-env', 'convert-source-map-guard.cjs');
// 信号退出护栏：vitest 回收 worker 时发 SIGTERM/SIGINT，Node 默认处理走
// `process.exit()` → C++ 静态析构（worker 里已加载 onnxruntime/tokenizers）抛异常
// → std::terminate → abort，每次全量跑留下十几份假「Electron 崩溃」报告。护栏把
// 已被要求终止的进程直接升级成 SIGKILL（无析构、无报告）。见该文件头注释。
const signalGuard = resolve(here, 'test-env', 'child-signal-guard.cjs');
// NODE_OPTIONS is a string parsed by Node. On Windows a raw `--require` path
// loses its backslashes when parsed, so normalize to forward slashes only for
// that string (the spawn argv below keeps the native path).
const optionPath = value => value.replace(/\\/g, '/');
// Paths are double-quoted inside NODE_OPTIONS: the checkout may live under a
// directory containing spaces (e.g. ".../Cogseed bot/..."), and Node splits
// unquoted NODE_OPTIONS entries on whitespace — a split --require path then
// fails with MODULE_NOT_FOUND in internal/preload. The double quotes are
// consumed by Node's NODE_OPTIONS parser, so unquoted environments still work.
const nodeOptions = [
  process.env.NODE_OPTIONS,
  `--require="${optionPath(sourcemapGuard)}"`,
  `--require="${optionPath(signalGuard)}"`,
].filter(Boolean).join(' ');

const cwd = resolve(here, '..');
checkLaunch(cwd, vitestBin);
const child = spawn(electronBin, ['--require', sourcemapGuard, '--require', signalGuard, vitestBin, ...forwardedArgs], {
  cwd, stdio: 'inherit',
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    // Test files that need to launch standalone JS helpers must not reuse
    // Electron's process.execPath: if they replace the child environment and
    // drop ELECTRON_RUN_AS_NODE, macOS launches another GUI app. Preserve the
    // outer npm/node executable as the explicit test-helper runtime.
    COGSEED_TEST_NODE: process.execPath,
    NODE_OPTIONS: nodeOptions,
  },
});

let forwardedSignal = null;
const signalHandlers = new Map();

function removeSignalHandlers() {
  for (const [signal, handler] of signalHandlers) {
    process.off(signal, handler);
  }
  signalHandlers.clear();
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']) {
  const handler = () => {
    if (forwardedSignal) return;
    forwardedSignal = signal;
    if (!child.killed) child.kill(signal);
  };
  signalHandlers.set(signal, handler);
  process.on(signal, handler);
}

const { code, signal, error } = await completion(child);
removeSignalHandlers();
const terminalSignal = forwardedSignal || signal;
if (error) {
  console.error(`[run-tests] ${error.syscall || 'spawn'}: ${error.message}`);
  process.exitCode = 1;
} else if (terminalSignal) {
  process.kill(process.pid, terminalSignal);
} else {
  process.exitCode = code ?? 1;
}
