#!/usr/bin/env node
// Manual Windows release gate: the same scope as the public repository's
// windows-tests + verify-windows-package jobs, executed on the frozen candidate.
// Run from the candidate checkout on Windows: `npm run gate:windows`.
// `--plan` prints the ordered steps without running them (safe on any OS).
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const repo = 'bonc-ai/cogseed-bot-internal';

export function defaultNpmCommand() {
  if (process.env.npm_execpath) return [process.execPath, process.env.npm_execpath];
  return process.platform === 'win32' ? ['npm.cmd'] : ['npm'];
}

function windowsPathWithGitBash(existingPath = process.env.PATH || '') {
  if (process.platform !== 'win32') return existingPath;
  const candidates = [
    process.env.COGSEED_BASH,
    // The managed Windows toolchain exposes a Git-compatible bash shim here.
    // It must precede System32\bash.exe, which is the WSL launcher and fails
    // when no WSL distribution is installed. This directory contains only the
    // bash shim, so native tar/node resolution remains unchanged.
    'C:\\Program\\bin',
    'C:\\Program\\usr\\bin',
    'C:\\Program Files\\Git\\usr\\bin',
    'C:\\Program Files\\Git\\bin',
  ].filter(Boolean);
  const bashDir = candidates.find((candidate) => fs.existsSync(path.join(candidate, 'bash.exe')));
  if (!bashDir) return existingPath;
  const parts = existingPath.split(path.delimiter).filter(Boolean);
  const companionDirs = [
    bashDir,
    path.join(path.dirname(bashDir), 'usr', 'bin'),
  ].filter((entry, index, all) => fs.existsSync(entry) && all.findIndex((candidate) => path.normalize(candidate).toLowerCase() === path.normalize(entry).toLowerCase()) === index);
  const normalized = new Set(parts.map((entry) => path.normalize(entry).toLowerCase()));
  const prepend = companionDirs.filter((entry) => !normalized.has(path.normalize(entry).toLowerCase()));
  if (!prepend.length) return existingPath;
  // Put the verified Git Bash directory first so `bash` cannot resolve to the
  // WSL launcher in System32 when no distribution is installed. `tar` is
  // forced to treat Windows drive paths as local below, so this ordering is
  // safe for the release-gate staging commands as well.
  return [...prepend, ...parts].join(path.delimiter);
}

function windowsGateWorkers() {
  const raw = Number.parseInt(process.env.COGSEED_WINDOWS_GATE_WORKERS || '1', 10);
  return Number.isInteger(raw) && raw >= 1 && raw <= 8 ? raw : 1;
}

export function buildWindowsSteps({ npm = defaultNpmCommand(), node: nodeExec = process.execPath } = {}) {
  const workers = windowsGateWorkers();
  return [
    { id: 'install', title: 'Install root dependencies', argv: [...npm, 'ci', '--foreground-scripts'] },
    { id: 'renderer-deps', title: 'Install renderer-next dependencies', argv: [...npm, 'ci', '--prefix', 'src/renderer-next', '--ignore-scripts'] },
    { id: 'python-test-env', title: 'Prepare the Python resources test environment', argv: [...npm, 'run', 'test:resources:setup'] },
    { id: 'test-js', title: `Full JS suite (Windows workers=${workers})`, argv: [...npm, 'run', 'test:js', '--', `--maxWorkers=${workers}`] },
    { id: 'test-resources', title: 'Python resources tests', argv: [...npm, 'run', 'test:resources'] },
    { id: 'test-platform-native', title: 'Platform-native tests', argv: [...npm, 'run', 'test:platform-native'] },
    { id: 'test-p3394-windows', title: 'P3394 Windows CLI tests', argv: [...npm, 'run', 'test:p3394:windows'] },
    { id: 'gateway-smoke', title: 'P3394 gateway smoke', argv: [nodeExec, 'p3394-gateway/test/smoke.cjs'] },
    { id: 'write-build-info', title: 'Write CI build identity', argv: [nodeExec, 'scripts/write-build-info.cjs', '--channel=ci'] },
    { id: 'build-win', title: 'Build the Windows unpacked package', argv: [...npm, 'run', 'build:win'] },
    { id: 'verify-package-build-info', title: 'Verify packaged build metadata', argv: [...npm, 'run', 'verify:package:build-info', '--', '--channel=ci'] },
    { id: 'verify-package-launch', title: 'Packaged launch smoke', argv: [...npm, 'run', 'verify:package:launch'] },
    { id: 'verify-package-stt-win', title: 'Packaged Windows STT smoke', argv: [...npm, 'run', 'verify:package:stt:win'] },
    { id: 'check-fuses', title: 'Check Electron fuses', argv: [nodeExec, 'scripts/check-fuses.cjs', 'dist/win-unpacked/CogSeed.exe'] },
  ];
}

function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}
function commandVersion(argv) {
  try {
    return execFileSync(argv[0], argv.slice(1), { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}
function printPlan(steps) {
  console.log('[gate:windows] plan (run on win32 only):');
  steps.forEach((step, index) => console.log(`${index + 1}. ${step.id}: ${step.argv.join(' ')}`));
}
function printEvidence(evidence) {
  console.log('\n[gate:windows] evidence summary (paste into the release PR):\n');
  console.log('| 项目 | 内容 |');
  console.log('|---|---|');
  console.log(`| Candidate SHA | \`${evidence.candidateSha}\` |`);
  console.log(`| Status | ${evidence.status} |`);
  console.log(`| Platform | ${evidence.platform.platform} ${evidence.platform.release} ${evidence.platform.arch} |`);
  console.log(`| Node / npm | ${evidence.runtime.node} / ${evidence.runtime.npm} |`);
  console.log(`| Executor | ${evidence.executedBy || '（填写执行人）'} |`);
  console.log(`| Started / finished | ${evidence.startedAt} → ${evidence.finishedAt} |`);
  console.log('\n| 步骤 | 退出码 | 耗时(ms) | 命令 |');
  console.log('|---|---|---|---|');
  for (const step of evidence.steps) {
    console.log(`| ${step.id} | ${step.exitCode} | ${step.durationMs} | \`${step.command.join(' ')}\` |`);
  }
  if (evidence.failedStep) console.log(`\nFailed step: ${evidence.failedStep}`);
}

async function main() {
  const argv = process.argv.slice(2);
  const steps = buildWindowsSteps();
  if (argv.includes('--plan')) {
    printPlan(steps);
    return;
  }
  if (argv.includes('--help')) {
    console.log('Usage: npm run gate:windows  (on Windows; optional --plan on any OS)');
    return;
  }
  if (process.platform !== 'win32') {
    console.error('[gate:windows] requires Windows (win32); use --plan to inspect the steps.');
    process.exitCode = 1;
    return;
  }
  let candidateSha;
  try {
    candidateSha = git('rev-parse', 'HEAD');
    if (git('status', '--porcelain', '--untracked-files=normal')) {
      throw new Error('Commit or set aside local changes before gate:windows');
    }
  } catch (err) {
    console.error('[gate:windows]', err.message);
    process.exitCode = 1;
    return;
  }
  const gateDir = path.resolve(root, git('rev-parse', '--git-path', 'cogseed-gate'));
  fs.mkdirSync(path.join(gateDir, 'logs'), { recursive: true });
  const evidencePath = path.join(gateDir, 'windows-full-' + candidateSha + '.json');
  const startedAt = new Date().toISOString();
  const results = [];
  let status = 'pass';
  let failedStep = null;
  const childPath = windowsPathWithGitBash();
  if (childPath !== (process.env.PATH || '')) {
    console.log(`[gate:windows] Git Bash PATH enabled: ${childPath.split(path.delimiter)[0]}`);
  }
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    console.log(`\n[gate:windows] (${i + 1}/${steps.length}) ${step.id}: ${step.title}`);
    const started = Date.now();
    const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
    const useSystemCa = process.platform === 'win32'
      && Number.isInteger(nodeMajor)
      && nodeMajor >= 22;
    if (useSystemCa) {
      console.log(`[gate:windows] ${step.id}: Node system CA enabled for the Windows certificate chain`);
    }
    const result = spawnSync(step.argv[0], step.argv.slice(1), {
      cwd: root,
      stdio: 'inherit',
      env: {
        ...process.env,
        CI: '1',
        PATH: childPath,
        ...(process.platform === 'win32' ? { TAR_OPTIONS: '--force-local' } : {}),
        ...(useSystemCa
          ? { NODE_OPTIONS: [process.env.NODE_OPTIONS, '--use-system-ca'].filter(Boolean).join(' ') }
          : {}),
      },
      windowsHide: true,
    });
    const durationMs = Date.now() - started;
    results.push({ id: step.id, command: step.argv, exitCode: result.status ?? -1, durationMs });
    if (result.error) console.error('[gate:windows]', result.error.message);
    if (result.status !== 0) {
      status = 'fail';
      failedStep = step.id;
      break;
    }
  }
  const npm = defaultNpmCommand();
  const python = path.join(root, 'venv', 'Scripts', 'python.exe');
  const evidence = {
    schemaVersion: 1,
    gate: 'windows',
    repo,
    candidateSha,
    status,
    failedStep,
    executedBy: process.env.USERNAME || null,
    startedAt,
    finishedAt: new Date().toISOString(),
    platform: { platform: process.platform, release: os.release(), arch: os.arch() },
    runtime: {
      node: process.version,
      npm: commandVersion([...npm, '--version']),
      python: fs.existsSync(python) ? commandVersion([python, '--version']) : 'unknown',
    },
    steps: results,
  };
  fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
  printEvidence(evidence);
  console.log('\n[gate:windows] evidence: ' + evidencePath);
  console.log('[gate:windows] done: ' + status);
  if (status !== 'pass') process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
