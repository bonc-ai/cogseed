#!/usr/bin/env node
'use strict';
// The Git metadata directory is per worktree. A quick check never authorizes a push.
// `fast` is a change-scoped pre-push gate; `full` (or the legacy `changed`) is the
// full verification gate. Both receipts bind HEAD + base; pre-push accepts either.
const fs = require('node:fs');
const os = require('node:os');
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
const required = ['environment', 'diff', 'hygiene', 'parse', ...staticChecks, 'eduseed', 'contracts', 'skips', 'resources', 'changed'];
const policyPath = 'docs/local-gate-baseline.json';
const gateDir = () => path.resolve(git('rev-parse', '--git-path', 'cogseed-gate'));
// Allow mapped hub-touching changes (typically 150–350 selected test files, ~2–3 min)
// to execute directly in `gate:fast` while still escalating truly massive sweeps (> 400 files),
// unmapped paths, and zero-evidence changes to `gate:full`.
const FAST_TEST_FILE_LIMIT = 400;
const FAST_HEAVY_SUITE_THRESHOLD = 100;
const FAST_FIXED_STEPS = ['environment', 'diff', 'hygiene', 'parse', 'check:line-endings', 'skips'];
const FAST_OPTIONAL_STEPS = ['typecheck', 'lint:changed', 'tests'];
const CHECK_NAMES = [
  'readme:check', 'tokens:check', 'class-names:check', 'builtin:manifest:check', 'security:pin:check',
  'template-refs:manifest:check', 'sbom:check', 'reuse:check', 'eduseed', 'contracts',
  'plugin:validate', 'gateway-smoke', 'renderer-build', 'resources', 'community:skills:check',
];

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
function reportSummary(report, options = {}) {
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
  assert(options.allowEmpty || tests.passed + tests.failed > 0, 'No test evidence for changed gate');
  return { tests, testFiles, failures };
}

// ---------------------------------------------------------------------------
// Path -> check mapping (change-scoped fast gate).
// ---------------------------------------------------------------------------
function globToRegExp(glob) {
  let out = '^';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; out += '(?:.*/)?'; }
        else out += '.*';
      } else out += '[^/]*';
    } else if (ch === '?') out += '[^/]';
    else out += /[.+^${}()|[\]\\]/.test(ch) ? '\\' + ch : ch;
  }
  return new RegExp(out + '$');
}
function matchesPath(file, pattern) {
  const norm = value => value.replace(/\\/g, '/').replace(/^\.\//, '');
  return globToRegExp(norm(pattern)).test(norm(file));
}
function loadImpact() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'gate-impact.json'), 'utf8'));
}
function isTestFile(file) {
  return file.endsWith('.test.ts') && (file.startsWith('test/') || file.startsWith('src/core-agent/test/'));
}

// Direct-import approximation: read every tracked *.test.ts once and resolve its
// quoted relative specifiers. This is deliberately narrower than Vitest's full
// transitive closure; tests that import a module indirectly are left to gate:full.
let importerIndex = { cwd: null, keys: null };
function buildImporterIndex() {
  const cwd = process.cwd();
  if (importerIndex.cwd === cwd && importerIndex.keys) return importerIndex.keys;
  const keys = new Map();
  let files = [];
  try {
    files = git('ls-files', 'test', 'src/core-agent/test').split('\n').filter(f => f.endsWith('.test.ts'));
  } catch { /* not in a git checkout: no direct-import evidence */ }
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const re = /["'](\.[^"'\n]+)["']/g;
    let match;
    while ((match = re.exec(text))) {
      const spec = match[1].split(/[?#]/)[0];
      if (!spec) continue;
      let normalized = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
      if (normalized.startsWith('../') || normalized.startsWith('/')) continue;
      normalized = normalized.replace(/\.(?:[cm]?[jt]sx?)$/i, '');
      if (normalized.endsWith('/index')) normalized = normalized.slice(0, -6);
      if (!keys.has(normalized)) keys.set(normalized, new Set());
      keys.get(normalized).add(file);
    }
  }
  importerIndex = { cwd, keys };
  return keys;
}
function directImportersFor(file) {
  const keys = buildImporterIndex();
  const norm = path.posix.normalize(file).replace(/^\.\//, '');
  const noExt = norm.replace(/\.(?:[cm]?[jt]sx?)$/i, '');
  const candidates = new Set([norm, noExt]);
  if (noExt.endsWith('/index')) candidates.add(noExt.slice(0, -6));
  const hits = new Set();
  for (const key of candidates) {
    for (const testFile of keys.get(key) || []) hits.add(testFile);
  }
  return [...hits];
}

/**
 * Pure planner for gate:fast. Every changed file must match a rule (or be a test
 * file); selected checks/tests are the union. A missing map entry or an oversized
 * test set requires gate:full rather than silently becoming a vacuous pass.
 */
function planFast(files, impact = loadImpact(), options = {}) {
  const changedFiles = [...new Set((files || []).map(f => f.trim()).filter(Boolean))];
  const maxTestFiles = options.maxTestFiles ?? FAST_TEST_FILE_LIMIT;
  if (!changedFiles.length) {
    return { changedFiles: [], checks: [], tests: [], unmapped: [], zeroTestsAllowed: false, noTestReason: null,
      requiresFull: '没有可检查的变更文件' };
  }
  const checks = new Set();
  const tests = new Set();
  const unmapped = [];
  const reasons = new Set();
  let allZeroTestsOK = true;
  for (const file of changedFiles) {
    const matched = (impact.rules || []).filter(rule =>
      (rule.paths || []).some(pattern => matchesPath(file, pattern))
      && !(rule.exclude || []).some(pattern => matchesPath(file, pattern)));
    if (!matched.length) {
      if (isTestFile(file) && fs.existsSync(file)) {
        tests.add(file);
        continue;
      }
      unmapped.push(file);
      allZeroTestsOK = false;
      continue;
    }
    let fileZeroTestsOK = false;
    for (const rule of matched) {
      for (const check of rule.checks || []) checks.add(check);
      for (const testFile of rule.tests || []) if (fs.existsSync(testFile)) tests.add(testFile);
      if (rule.directImporters) {
        for (const testFile of directImportersFor(file)) if (fs.existsSync(testFile)) tests.add(testFile);
      }
      if (rule.zeroTestsOK === true) {
        fileZeroTestsOK = true;
        if (rule.noTestReason) reasons.add(rule.noTestReason);
      }
    }
    if (!fileZeroTestsOK) allZeroTestsOK = false;
    if (isTestFile(file) && fs.existsSync(file)) tests.add(file);
  }
  const checkList = [...checks].sort();
  const testList = [...tests].sort();
  let requiresFull = null;
  if (unmapped.length) {
    requiresFull = `未登记改动路径：${unmapped.join(', ')}；请补充 scripts/gate-impact.json 规则或运行 gate:full`;
  } else if (testList.length > maxTestFiles) {
    requiresFull = `选中的测试文件数 ${testList.length} 超过阈值 ${maxTestFiles}，需要 gate:full（FULL_REQUIRED）`;
  } else if (!testList.length && !allZeroTestsOK) {
    requiresFull = '未选择到测试，且改动未标记为允许无测试；请补充 scripts/gate-impact.json 规则或运行 gate:full';
  }
  const zeroTestsAllowed = !requiresFull && !testList.length && allZeroTestsOK;
  const noTestReason = zeroTestsAllowed
    ? ([...reasons].join('；') || '改动仅依赖路径检查，无需 Vitest 测试')
    : null;
  return { changedFiles, checks: checkList, tests: testList, unmapped, zeroTestsAllowed, noTestReason, requiresFull };
}

// ---------------------------------------------------------------------------
// Commit hygiene (same email allowlist as .github/workflows/email-gate.yml).
// ---------------------------------------------------------------------------
const GIT_LOG_FORMAT = '%H%x1f%ae%x1f%P%x1f%B%x1e';
const ALLOWED_AUTHOR_EMAIL = /^(?:\d+\+[^@]+@users\.noreply\.github\.com|business@bonc\.com\.cn|fzywind@gmail\.com)$/i;
const ALLOWED_MESSAGE_EMAIL = /^(?:\d+\+[^@]+@users\.noreply\.github\.com|business@bonc\.com\.cn|support@github\.com|noreply@anthropic\.com)$/i;
function parseCommitLog(text) {
  return String(text).split('\x1e').map(record => record.replace(/^\r?\n+/, '')).filter(record => record.trim()).map(record => {
    const parts = record.split('\x1f');
    assert(parts.length >= 4, 'Unexpected git log record');
    const [commitSha, authorEmail, parentsText, ...messageParts] = parts;
    return {
      sha: commitSha,
      authorEmail,
      parents: parentsText ? parentsText.split(/\s+/).filter(Boolean) : [],
      message: messageParts.join('\x1f'),
    };
  });
}
function hygieneProblems(commits) {
  const problems = [];
  for (const commit of commits) {
    const short = commit.sha.slice(0, 8);
    if (!ALLOWED_AUTHOR_EMAIL.test(commit.authorEmail)) {
      problems.push(`${short} 作者邮箱不在允许清单: ${commit.authorEmail}`);
    }
    const emails = commit.message.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
    for (const email of emails) {
      if (!ALLOWED_MESSAGE_EMAIL.test(email)) problems.push(`${short} 提交信息 / trailer 含不允许的邮箱: ${email}`);
    }
    const isMerge = commit.parents.length > 1;
    if (!isMerge && !/^Signed-off-by:\s+.+<[^>]+>\s*$/m.test(commit.message)) {
      problems.push(`${short} 缺少 Signed-off-by（DCO）`);
    }
  }
  return problems;
}

function workerCount(platform = process.platform, cpus = 4) {
  if (platform === 'win32') return 1;
  return Math.min(6, Math.max(2, (cpus || 1) - 2));
}
function fastWorkerCount(testCount, platform = process.platform, cpus = 4) {
  const base = workerCount(platform, cpus);
  return testCount > FAST_HEAVY_SUITE_THRESHOLD ? Math.min(2, base) : base;
}
function autoRunEnabled(env = process.env) {
  return env.COGSEED_GATE_AUTORUN !== '0';
}
function gateNpmPath({ env = process.env, recorded, exists = fs.existsSync } = {}) {
  if (env.npm_execpath) return env.npm_execpath;
  if (recorded && exists(recorded)) return recorded;
  return '';
}
function needsTypecheck(files) {
  return files.some(file => {
    const normalized = file.replace(/\\/g, '/');
    return /\.(?:ts|tsx|mts|cts)$/.test(normalized)
      || (/^src\/main\/.*\.(?:js|mjs)$/.test(normalized));
  });
}
function fullTestArgs(report) {
  return ['scripts/run-tests.mjs', 'run', '--maxWorkers=2', '--reporter=default', '--reporter=json', '--outputFile.json=' + report];
}
function validateDataFiles(files) {
  const problems = [];
  let yaml;
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    try {
      if (file.endsWith('.json')) JSON.parse(fs.readFileSync(file, 'utf8'));
      else if (/\.ya?ml$/i.test(file)) {
        if (!yaml) yaml = require('yaml');
        yaml.parse(fs.readFileSync(file, 'utf8'));
      }
    } catch (err) {
      problems.push(`${file}: ${err.message}`);
    }
  }
  return problems;
}
function changedFiles(base, head) {
  return git('diff', '--name-only', '--no-renames', base, head).split('\n').map(line => line.trim()).filter(Boolean);
}
function contractTestFiles() {
  return fs.readdirSync('scripts/opensource').filter(f => f.endsWith('.test.mjs')).map(f => 'scripts/opensource/' + f).sort();
}

function checkInvocation(name, { npm, python }) {
  const scriptChecks = {
    eduseed: 'scripts/check-eduseed-package-version.mjs',
    'plugin:validate': 'resources/builtin-packages/eduseed-course-client/scripts/validate-plugin.mjs',
    'gateway-smoke': 'p3394-gateway/test/smoke.cjs',
    'renderer-build': 'scripts/build-bot-renderer.cjs',
  };
  if (scriptChecks[name]) return { args: [scriptChecks[name]] };
  if (name === 'contracts') return { args: ['--test', ...contractTestFiles()] };
  if (name === 'resources') return { args: [npm, 'run', 'test:resources'], env: { COGSEED_TEST_PYTHON: python } };
  if (staticChecks.includes(name) || ['sbom:check', 'reuse:check', 'template-refs:manifest:check'].includes(name)) {
    return { args: [npm, 'run', name] };
  }
  throw new Error('Unknown gate check: ' + name);
}

// ---------------------------------------------------------------------------
// Receipts.
// ---------------------------------------------------------------------------
function validateFullReceipt(dir, head, base, entries) {
  const r = JSON.parse(fs.readFileSync(path.join(dir, head + '.json'), 'utf8'));
  const log = path.join(dir, 'logs', head + '.log');
  const report = path.join(dir, 'logs', head + '.vitest.json');
  assert(r.schemaVersion === 1 && r.head === head && r.base === base && r.repo === repo, 'Stale receipt');
  assert(r.finishedAt && Date.parse(r.finishedAt) >= Date.parse(r.startedAt), 'Incomplete gate');
  assert.equal(r.logSha256, sha(log), 'Missing or altered log');
  assert.equal(r.reportSha256, sha(report), 'Missing or altered test report');
  assert.deepEqual(r.steps.slice(0, required.length).map(step => step.name), required, 'Missing gate step');
  const extras = r.steps.slice(required.length);
  assert(extras.every(step => CHECK_NAMES.includes(step.name) && !required.includes(step.name)), 'Unexpected gate step');
  const summary = reportSummary(JSON.parse(fs.readFileSync(report, 'utf8')));
  assert.deepEqual(r.summary, summary);
  const n = summary.failures.length;
  assert.equal(r.knownBaselineFailures, n);
  assert.equal(r.status, n ? 'pass_with_baseline' : 'pass');
  assert(allowedFailures(summary.failures, entries), 'Unapproved or expired baseline failure');
  for (const step of r.steps) assert.equal(step.exitCode, n && step.name === 'changed' ? 1 : 0);
  return true;
}

function fastReceiptValid(dir, head, base, entries) {
  const r = JSON.parse(fs.readFileSync(path.join(dir, head + '.fast.json'), 'utf8'));
  const log = path.join(dir, 'logs', head + '.fast.log');
  const report = path.join(dir, 'logs', head + '.fast.vitest.json');
  assert(r.schemaVersion === 1 && r.mode === 'fast' && r.head === head && r.base === base && r.repo === repo, 'Stale fast receipt');
  assert(r.finishedAt && Date.parse(r.finishedAt) >= Date.parse(r.startedAt), 'Incomplete fast gate');
  assert.equal(r.logSha256, sha(log), 'Missing or altered fast log');
  assert.equal(r.reportSha256, sha(report), 'Missing or altered fast test report');
  const summary = reportSummary(JSON.parse(fs.readFileSync(report, 'utf8')), { allowEmpty: true });
  assert.deepEqual(r.summary, summary);
  const names = r.steps.map(step => step.name);
  assert.equal(new Set(names).size, names.length, 'Duplicate fast gate step');
  for (const fixed of FAST_FIXED_STEPS) assert(names.includes(fixed), 'Missing fast gate step ' + fixed);
  const allowed = new Set([...FAST_FIXED_STEPS, ...FAST_OPTIONAL_STEPS, ...CHECK_NAMES]);
  for (const step of r.steps) {
    assert(allowed.has(step.name), 'Unknown fast gate step ' + step.name);
    assert(step.exitCode === 0 || (step.name === 'tests' && step.exitCode === 1), 'Fast gate step failed: ' + step.name);
  }
  const n = summary.failures.length;
  assert.equal(r.knownBaselineFailures, n);
  assert.equal(r.status, n ? 'pass_with_baseline' : 'pass');
  assert(allowedFailures(summary.failures, entries), 'Unapproved or expired baseline failure');
  const totalTests = summary.tests.passed + summary.tests.failed;
  const testStep = r.steps.find(step => step.name === 'tests');
  if (!totalTests) {
    assert(!testStep, 'Test step without tests');
    assert(typeof r.noTestReason === 'string' && r.noTestReason.trim(), 'noTestReason missing for zero-test fast receipt');
  } else {
    assert(testStep, 'Missing tests step');
    assert.equal(testStep.exitCode, n ? 1 : 0, 'Fast test exit/status mismatch');
  }
  return true;
}

function receiptValid(dir, head, base, entries) {
  let fullError;
  try { validateFullReceipt(dir, head, base, entries); return true; } catch (err) { fullError = err; }
  try { fastReceiptValid(dir, head, base, entries); return true; } catch { /* report the full-gate error */ }
  throw fullError;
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
  let { head, base } = baseline(remote);
  for (const [, id, target] of updates) {
    assert(/^refs\/heads\//.test(target), 'Push a feature branch and use a pull request.');
    assert.equal(id, head, 'Gate the actual outgoing branch tip in its checkout.');
  }
  const verify = () => receiptValid(gateDir(), head, base, JSON.parse(fs.readFileSync(policyPath, 'utf8')));
  try { verify(); } catch (err) {
    if (!autoRunEnabled(process.env)) throw err;
    console.warn('[cogseed-gate] No valid fast/full receipt; running gate:fast automatically before push.');
    runGate('fast');
    const refreshed = baseline(remote);
    assert.equal(refreshed.head, head, 'Outgoing HEAD changed while automatically gating.');
    base = refreshed.base;
    verify();
  }
  const tip = git('ls-remote', '--exit-code', url, 'refs/heads/develop').split(/\s+/)[0];
  assert.equal(base, tip, 'Remote develop changed. Sync and gate again.');
  console.log('[cogseed-gate] Verified ' + head);
}

function runGate(mode, targets = []) {
  const quick = mode === 'quick';
  const fast = mode === 'fast';
  const isFull = !quick && !fast;
  const remote = remoteName();
  if (!quick) {
    clean();
    git('fetch', '--no-tags', remote, 'refs/heads/develop:refs/remotes/' + remote + '/develop');
  }
  const { head, base } = baseline(remote);
  const dir = gateDir();
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  const id = quick ? head + '.quick' : fast ? head + '.fast' : head;
  const log = path.join(dir, 'logs', id + '.log');
  const report = path.join(dir, 'logs', id + '.vitest.json');
  const receipt = path.join(dir, id + '.json');
  const lock = path.join(dir, 'running');
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  const data = { schemaVersion: 1, mode, repo, head, base, startedAt: now(), status: 'running', steps: [] };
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
    const testStep = name === 'changed' || name === 'tests';
    assert(!result.signal && (result.status === 0 || (testStep && result.status === 1)), name + ' failed');
    return result.status;
  }
  const localStep = (name, fn) => {
    append('## ' + name);
    try {
      fn();
      data.steps.push({ name, exitCode: 0 });
      write();
    } catch (err) {
      append(String(err?.stack || err));
      data.steps.push({ name, exitCode: 1 });
      write();
      throw err;
    }
  };
  try {
    write();
    fs.writeFileSync(log, JSON.stringify({ head, base, node: process.version, mode }) + '\n', { mode: 0o600 });
    fs.rmSync(report, { force: true });
    let recordedNpm = '';
    try { recordedNpm = git('config', '--get', 'cogseed.npmExecPath'); } catch {}
    const npm = gateNpmPath({ recorded: recordedNpm })
      || path.join(path.dirname(node), process.platform === 'win32' ? 'node_modules/npm/bin/npm-cli.js' : '../lib/node_modules/npm/bin/npm-cli.js');
    assert.equal(process.versions.node.split('.')[0], '24');
    const version = execFileSync(node, [npm, '--version'], { encoding: 'utf8' }).trim();
    assert.equal('npm@' + version, require('../package.json').packageManager);
    const python = path.resolve(process.platform === 'win32' ? 'venv/Scripts/python.exe' : 'venv/bin/python');
    assert(fs.existsSync(python), 'Run npm run test:resources:setup first');
    append('npm ' + version + ' / ' + execFileSync(python, ['-m', 'pytest', '--version'], { encoding: 'utf8' }));
    data.steps.push({ name: 'environment', exitCode: 0 });
    write();
    git('diff', '--check', base, quick ? '--' : head);
    append('git diff --check passed against ' + base);
    data.steps.push({ name: 'diff', exitCode: 0 });
    write();
    if (quick) {
      for (const name of staticChecks) execute(name, [npm, 'run', name]);
      execute('eduseed', ['scripts/check-eduseed-package-version.mjs']);
      execute('contracts', ['--test', ...contractTestFiles()]);
      execute('skips', ['scripts/check-skipped-tests.mjs', '--strict']);
      execute('targeted', ['scripts/run-tests.mjs', 'run', '--maxWorkers=2', ...(targets.length ? targets : ['test/private/local-gate.test.ts'])]);
      data.status = 'quick';
    } else if (fast) {
      const files = changedFiles(base, head);
      const plan = planFast(files, loadImpact());
      append('## plan ' + JSON.stringify(plan));
      if (plan.requiresFull) throw new Error('gate:fast needs gate:full: ' + plan.requiresFull);
      const skipped = [];
      const codeFiles = files.filter(file => /\.(?:js|cjs|mjs|ts|tsx)$/.test(file) && fs.existsSync(file));
      const typecheckNeeded = needsTypecheck(files);
      if (!typecheckNeeded) skipped.push('typecheck: 没有 TS 文件变更');
      if (!codeFiles.length) skipped.push('lint:changed: 没有可 lint 的代码文件');
      if (!plan.tests.length) skipped.push('tests: ' + (plan.noTestReason || '由路径检查覆盖'));
      data.scope = { changedFiles: files, checks: plan.checks, tests: plan.tests, zeroTestsAllowed: plan.zeroTestsAllowed };
      data.skipped = skipped;
      localStep('hygiene', () => {
        const problems = hygieneProblems(parseCommitLog(git('log', '--format=' + GIT_LOG_FORMAT, base + '..' + head)));
        if (problems.length) throw new Error(problems.join('\n'));
      });
      localStep('parse', () => {
        const problems = validateDataFiles(files);
        if (problems.length) throw new Error(problems.join('\n'));
      });
      execute('check:line-endings', [npm, 'run', 'check:line-endings']);
      execute('skips', ['scripts/check-skipped-tests.mjs', '--strict']);
      if (typecheckNeeded) {
        execute('typecheck', [npm, 'run', 'typecheck', '--', '--incremental', '--tsBuildInfoFile', path.join(dir, 'tsc.fast.tsbuildinfo')]);
      }
      if (codeFiles.length) {
        execute('lint:changed', [path.resolve('node_modules/eslint/bin/eslint.js'), ...codeFiles,
          '--cache', '--cache-location', path.join(dir, 'eslint-cache')]);
      }
      for (const name of plan.checks) {
        const invocation = checkInvocation(name, { npm, python });
        execute(name, invocation.args, invocation.env ? { env: { ...process.env, ...invocation.env } } : {});
      }
      if (plan.tests.length) {
        const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
        const code = execute('tests', ['scripts/run-tests.mjs', 'run', ...plan.tests,
          '--maxWorkers=' + fastWorkerCount(plan.tests.length, process.platform, cpus), '--reporter=default', '--reporter=json',
          '--outputFile.json=' + report]);
        const result = JSON.parse(fs.readFileSync(report, 'utf8'));
        data.summary = reportSummary(result);
        const failures = data.summary.failures;
        assert.equal(code, failures.length ? 1 : 0, 'Unexpected test exit');
        assert(allowedFailures(failures, JSON.parse(fs.readFileSync(policyPath, 'utf8'))), 'Unapproved or expired failures');
        data.knownBaselineFailures = failures.length;
        for (const failure of failures) console.warn('[baseline]', failure.file, failure.test);
        data.status = failures.length ? 'pass_with_baseline' : 'pass';
        console.log(data.summary.tests);
      } else {
        fs.writeFileSync(report, JSON.stringify({ success: true, numTotalTests: 0, numFailedTests: 0, testResults: [] }), { mode: 0o600 });
        data.summary = reportSummary(JSON.parse(fs.readFileSync(report, 'utf8')), { allowEmpty: true });
        data.knownBaselineFailures = 0;
        data.noTestReason = plan.noTestReason;
        data.status = 'pass';
      }
      clean();
      assert.deepEqual(baseline(remote), { head, base });
      data.logSha256 = sha(log);
      data.reportSha256 = sha(report);
    } else {
      const files = changedFiles(base, head);
      localStep('hygiene', () => {
        const problems = hygieneProblems(parseCommitLog(git('log', '--format=' + GIT_LOG_FORMAT, base + '..' + head)));
        if (problems.length) throw new Error(problems.join('\n'));
      });
      localStep('parse', () => {
        const problems = validateDataFiles(files);
        if (problems.length) throw new Error(problems.join('\n'));
      });
      for (const name of staticChecks) execute(name, [npm, 'run', name]);
      execute('eduseed', ['scripts/check-eduseed-package-version.mjs']);
      execute('contracts', ['--test', ...contractTestFiles()]);
      execute('skips', ['scripts/check-skipped-tests.mjs', '--strict']);
      execute('resources', [npm, 'run', 'test:resources'], { env: { ...process.env, COGSEED_TEST_PYTHON: python } });
      const code = execute('changed', fullTestArgs(report));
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
      const extras = planFast(changedFiles(base, head), loadImpact()).checks.filter(name => !required.includes(name));
      for (const name of extras) {
        const invocation = checkInvocation(name, { npm, python });
        execute(name, invocation.args, invocation.env ? { env: { ...process.env, ...invocation.env } } : {});
      }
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

module.exports = {
  allowedFailures, reportSummary, receiptValid, fastReceiptValid, required, isBot,
  loadImpact, planFast, parseCommitLog, hygieneProblems, workerCount, fastWorkerCount, matchesPath, checkInvocation, CHECK_NAMES,
  FAST_TEST_FILE_LIMIT, FAST_HEAVY_SUITE_THRESHOLD, needsTypecheck, fullTestArgs, autoRunEnabled, gateNpmPath,
};
if (require.main === module) {
  const [mode, ...args] = process.argv.slice(2);
  try {
    if (mode === 'pre-push') prePush(args[1], fs.readFileSync(0, 'utf8'));
    else if (mode === 'changed' || mode === 'quick' || mode === 'fast' || mode === 'full') {
      runGate(mode === 'changed' ? 'full' : mode, args);
    } else throw new Error('Use npm run gate:fast, gate:full (or gate:changed), or gate:quick.');
  } catch (err) {
    console.error('[cogseed-gate]', err.message);
    if (mode === 'pre-push') console.error('Push blocked. Run npm run gate:fast or npm run gate:full on the outgoing HEAD. Do not bypass hooks.');
    process.exitCode = 1;
  }
}
