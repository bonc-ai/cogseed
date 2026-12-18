#!/usr/bin/env node
'use strict';
// The Git metadata directory is per worktree. A quick check never authorizes a push.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { strict: assert } = require('node:assert');

const repo = 'bonc-ai/cogseed-bot-internal';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const now = () => new Date().toISOString();
const isBot = url => /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@(?:github\.com|ssh\.github\.com(?::443)?)\/)bonc-ai\/cogseed-bot-internal(?:\.git)?\/?$/i.test(url);
const staticChecks = [
  'typecheck', 'lint', 'tokens:check', 'class-names:check', 'builtin:manifest:check',
  'security:pin:check', 'readme:check', 'community:skills:check', 'check:line-endings',
];
const required = ['environment', 'diff', ...staticChecks, 'eduseed', 'contracts', 'skips', 'resources', 'changed'];
const policyPath = 'docs/local-gate-baseline.json';
const gateDir = () => path.resolve(git('rev-parse', '--git-path', 'cogseed-gate'));

function remoteName() {
  const names = git('remote').split('\n');
  const remote = names.find(name => isBot(git('remote', 'get-url', name)));
  assert(remote, 'Missing private remote for ' + repo);
  return remote;
}
function baseline(remote) {
  const head = git('rev-parse', 'HEAD');
  const base = git('rev-parse', 'refs/remotes/' + remote + '/develop');
  assert.equal(git('merge-base', base, head), base, 'Sync the latest private develop before gating.');
  return { head, base };
}
function clean() {
  assert(!git('status', '--porcelain', '--untracked-files=normal'), 'Commit or set aside local changes before gate:changed.');
}
function allowedFailures(failures, entries, time = Date.now()) {
  assert(Array.isArray(entries), 'Invalid baseline policy');
  return failures.every(({ file, test }) => entries.some(row =>
    row.file === file && row.test === test && row.owner?.trim() && row.reason?.trim()
    && Date.parse(row.expiresAt) > time));
}
function reportSummary(report) {
  const tests = { passed: 0, failed: 0, skipped: 0 };
  const testFiles = { ...tests };
  const failures = [];
  for (const suite of report.testResults) {
    const file = path.relative(process.cwd(), suite.name).split(path.sep).join('/');
    const cases = suite.assertionResults;
    const failed = cases.filter(t => t.status === 'failed');
    assert(!suite.message && (suite.status === 'passed' || (suite.status === 'failed' && failed.length)), 'Suite or collection error: ' + file);
    testFiles[failed.length ? 'failed' : cases.some(t => t.status === 'passed') ? 'passed' : 'skipped']++;
    for (const t of cases) {
      assert(['passed', 'failed', 'skipped', 'todo'].includes(t.status), 'Unexpected test status');
      tests[['passed', 'failed'].includes(t.status) ? t.status : 'skipped']++;
    }
    for (const t of failed) failures.push({ file, test: t.fullName });
  }
  assert.equal(report.success, !failures.length, 'Runner status mismatch');
  assert(!report.snapshot?.failure && !report.snapshot?.unchecked, 'Snapshot failure');
  assert.equal(tests.failed, report.numFailedTests);
  assert.equal(tests.passed + tests.failed + tests.skipped, report.numTotalTests);
  assert(tests.passed + tests.failed > 0, 'No test evidence for changed gate');
  return { tests, testFiles, failures };
}

function receiptValid(dir, head, base, entries) {
  const r = JSON.parse(fs.readFileSync(path.join(dir, head + '.json'), 'utf8'));
  const log = path.join(dir, 'logs', head + '.log');
  const report = path.join(dir, 'logs', head + '.vitest.json');
  assert(r.schemaVersion === 1 && r.head === head && r.base === base && r.repo === repo, 'Stale receipt');
  assert(r.finishedAt && Date.parse(r.finishedAt) >= Date.parse(r.startedAt), 'Incomplete gate');
  assert.equal(r.logSha256, sha(log), 'Missing or altered log');
  assert.equal(r.reportSha256, sha(report), 'Missing or altered test report');
  assert.deepEqual(r.steps.map(step => step.name), required);
  const summary = reportSummary(JSON.parse(fs.readFileSync(report, 'utf8')));
  assert.deepEqual(r.summary, summary);
  const n = summary.failures.length;
  assert.equal(r.knownBaselineFailures, n);
  assert.equal(r.status, n ? 'pass_with_baseline' : 'pass');
  assert(allowedFailures(summary.failures, entries), 'Unapproved or expired baseline failure');
  for (const step of r.steps) assert.equal(step.exitCode, n && step.name === 'changed' ? 1 : 0);
  return true;
}

function prePush(url, lines) {
  const refs = lines.trim().split(/\r?\n/).filter(Boolean).map(line => line.split(/\s+/));
  for (const row of refs) {
    assert(row.length === 4 && /^[a-f0-9]{40}$/.test(row[1]), 'Invalid pre-push input');
    assert(!/^refs\/heads\/(main|master|develop|cicd)$/.test(row[2]), 'Protected branch');
  }
  const updates = refs.filter(([, id]) => !/^0+$/.test(id));
  if (!updates.length) return;
  assert(isBot(url), 'Use only the private BOT remote.');
  const remote = remoteName();
  clean();
  const { head, base } = baseline(remote);
  for (const [, id, target] of updates) {
    assert(/^refs\/heads\//.test(target),
      'Push a feature branch and use a pull request.');
    assert.equal(id, head, 'Gate the actual outgoing branch tip in its checkout.');
  }
  const verify = () => receiptValid(gateDir(), head, base, JSON.parse(fs.readFileSync(policyPath, 'utf8')));
  try { verify(); } catch (err) {
    if (process.env.COGSEED_GATE_AUTORUN !== '1') throw err;
    runGate(false);
    verify();
  }
  const tip = git('ls-remote', '--exit-code', url, 'refs/heads/develop').split(/\s+/)[0];
  assert.equal(base, tip, 'Remote develop changed. Sync and gate again.');
  console.log('[cogseed-gate] Verified ' + head);
}

function runGate(quick, targets = []) {
  const remote = remoteName();
  if (!quick) {
    clean();
    git('fetch', '--no-tags', remote, 'refs/heads/develop:refs/remotes/' + remote + '/develop');
  }
  const { head, base } = baseline(remote);
  const dir = gateDir();
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  const id = quick ? head + '.quick' : head;
  const log = path.join(dir, 'logs', id + '.log');
  const report = path.join(dir, 'logs', id + '.vitest.json');
  const receipt = path.join(dir, id + '.json');
  const lock = path.join(dir, 'running');
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  const data = { schemaVersion: 1, repo, head, base, startedAt: now(), status: 'running', steps: [] };
  const write = () => {
    fs.writeFileSync(receipt + '.tmp', JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(receipt + '.tmp', receipt);
  };
  const append = text => fs.appendFileSync(log, text + '\n');
  const node = process.execPath;
  function execute(name, args, options = {}) {
    const cmd = [node, ...args];
    console.log('[cogseed-gate]', name);
    append('## ' + name + ' ' + JSON.stringify(cmd));
    const fd = fs.openSync(log, 'a');
    let result;
    try {
      result = spawnSync(node, args, { stdio: ['ignore', fd, fd], env: options.env || process.env });
    } finally { fs.closeSync(fd); }
    data.steps.push({ name, exitCode: result.status, signal: result.signal });
    append('## exit ' + result.status);
    write();
    if (result.error) throw result.error;
    assert(!result.signal && (result.status === 0 || (name === 'changed' && result.status === 1)), name + ' failed');
    return result.status;
  }
  try {
    write();
    fs.writeFileSync(log, JSON.stringify({ head, base, node: process.version }) + '\n', { mode: 0o600 });
    fs.rmSync(report, { force: true });
    const npm = process.env.npm_execpath || path.join(path.dirname(node), process.platform === 'win32' ? 'node_modules/npm/bin/npm-cli.js' : '../lib/node_modules/npm/bin/npm-cli.js');
    assert.equal(process.versions.node.split('.')[0], '24');
    const version = execFileSync(node, [npm, '--version'], { encoding: 'utf8' }).trim();
    assert.equal('npm@' + version, require('../package.json').packageManager);
    const python = path.resolve(process.platform === 'win32' ? 'venv/Scripts/python.exe' : 'venv/bin/python');
    assert(fs.existsSync(python), 'Run npm run test:resources:setup first');
    append('npm ' + version + ' / ' + execFileSync(python, ['-m', 'pytest', '--version'], { encoding: 'utf8' }));
    data.steps.push({ name: 'environment', exitCode: 0 });
    git('diff', '--check', base, quick ? '--' : head);
    append('git diff --check passed against ' + base);
    data.steps.push({ name: 'diff', exitCode: 0 });
    for (const name of staticChecks) execute(name, [npm, 'run', name]);
    execute('eduseed', ['scripts/check-eduseed-package-version.mjs']);
    const contracts = fs.readdirSync('scripts/opensource').filter(f => f.endsWith('.test.mjs'));
    assert(contracts.length);
    execute('contracts', ['--test', ...contracts.map(f => 'scripts/opensource/' + f)]);
    execute('skips', ['scripts/check-skipped-tests.mjs', '--strict']);
    if (quick) {
      execute('targeted', ['scripts/run-tests.mjs', 'run', '--maxWorkers=2', ...(targets.length ? targets : ['test/private/local-gate.test.ts'])]);
      data.status = 'quick';
    } else {
      execute('resources', [npm, 'run', 'test:resources'], { env: { ...process.env, COGSEED_TEST_PYTHON: python } });
      const code = execute('changed', ['scripts/run-tests.mjs', 'run', '--changed', base, '--maxWorkers=2', '--passWithNoTests',
        '--reporter=default', '--reporter=json', '--outputFile.json=' + report]);
      const result = JSON.parse(fs.readFileSync(report, 'utf8'));
      data.summary = reportSummary(result);
      const failures = data.summary.failures;
      assert.equal(code, failures.length ? 1 : 0, 'Unexpected test exit');
      const output = fs.readFileSync(log, 'utf8');
      const dots = [...output.split('## resources ').at(-1).split('## changed ')[0].matchAll(/^([.s]+) +\[/gm)].map(m => m[1]).join('');
      if (dots) data.resources = { passed: dots.split('.').length - 1, skipped: dots.split('s').length - 1 };
      assert(!/Unhandled Errors|Unhandled Rejection|Uncaught Exception|Errors\s+\d+ errors?\b/.test(output.split('## changed ').at(-1)), 'Unhandled runner error');
      const entries = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
      assert(allowedFailures(failures, entries), 'Unapproved or expired failures');
      data.knownBaselineFailures = failures.length;
      for (const failure of failures) console.warn('[baseline]', failure.file, failure.test);
      console.log(data.summary.tests);
      clean();
      assert.deepEqual(baseline(remote), { head, base });
      data.logSha256 = sha(log);
      data.reportSha256 = sha(report);
      data.status = failures.length ? 'pass_with_baseline' : 'pass';
    }
  } catch (err) {
    data.status = 'failed';
    data.error = err.message;
    throw err;
  } finally {
    data.finishedAt = now();
    try { write(); } finally { fs.unlinkSync(lock); }
    console.log('[cogseed-gate]', data.status, log);
  }
}

module.exports = { allowedFailures, reportSummary, receiptValid, required, isBot };
if (require.main === module) {
  const [mode, ...args] = process.argv.slice(2);
  try {
    if (mode === 'pre-push') prePush(args[1], fs.readFileSync(0, 'utf8'));
    else if (mode === 'changed' || mode === 'quick') runGate(mode === 'quick', args);
    else throw new Error('Use npm run gate:quick or npm run gate:changed.');
  } catch (err) {
    console.error('[cogseed-gate]', err.message);
    if (mode === 'pre-push') console.error('Push blocked. Run npm run gate:changed on the outgoing HEAD. Do not bypass hooks.');
    process.exitCode = 1;
  }
}
