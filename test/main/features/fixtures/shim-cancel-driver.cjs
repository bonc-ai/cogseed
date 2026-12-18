// PR209 评审 M6 复核返工回归 · shim cancel 驱动器
//
// 用法：node shim-cancel-driver.cjs <scenario>
//   scenario = hit        —— cancel(task_id) 命中在跑任务，断言真 kill（failed 帧）
//   scenario = no-kill    —— cancel(别的 task_id) 不得误杀；再 cancel(正确 task_id) 才 kill
//   scenario = request-id —— cancel 帧带 request_id（无 task_id 调用方兼容）也能命中
//
// 直接驱动 sscli-shim.cjs（p3394-sscli/1.0 JSONL 协议），假 CLI 为同目录
// shim-sleep-cli.cjs（跨平台挂起 30s、SIGTERM 可终结）。结果以单行 JSON
// 打到 stdout：{ ok, killed, misfire, error }，退出码 0/1 供测试断言。
'use strict';
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SHIM = path.join(__dirname, '..', '..', '..', '..', 'p3394-gateway', 'sscli-shim.cjs');
const SLEEP_CLI = path.join(__dirname, 'shim-sleep-cli.cjs');

// Shared W3a helpers reuse the real runtime parser and existing admission VM.
// Importing this driver never launches a child; only its CLI entry does.
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../../../../p3394-gateway/gateway.cjs'), 'utf8');
function gatewayHarness(vi) {
  const replies = [];
  const logs = [];
  const deliver = vi.fn(async () => 'done');
  let open = async () => {};
  let openSeen = false;
  const context = vm.createContext({
    console: { log: (...args) => logs.push(args.map(String).join(' ')), error() {}, warn() {} },
    processed: new Map(), MAX_MESSAGE_LEN: 1000, MAX_REPLY_BYTES: 1000, PEER_CALL_HINT: '',
    postReply: (envelope, text) => { replies.push({ envelope, text }); },
    cancelTask: async () => false,
    streamJsonRuntime: { cancel: async () => false }, codexAppServerRuntime: { cancel: async () => false },
    claudePersistentRuntime: { cancel: async () => false }, opencodeRuntime: { cancel: async () => false }, sscliRuntime: { cancel: async () => false },
    envelopeText: () => 'fake', workspaceDirs: () => ({ inDir: '', outDir: '', dir: '' }),
    resolveEnvelopeWorkingDir: () => '', decodeResourceParts: () => [], fetchObjectParts: async () => [],
    createStreamEmitter: () => ({ stop() {}, push() {}, pushProgress() {}, async finish() {} }),
    runtimeFor: () => ({ openSession: () => { openSeen = true; return open(); }, deliver }),
    createBackgroundController: () => ({ promoted: false }), executionPrefsFor: () => ({}),
    collectOutParts: () => [], remember: vi.fn(), sanitizeStreamText: (v) => v,
  });
  // Admission data/helpers live next to the existing queue, not another scheduler.
  const start = source.indexOf('const RUNS_OWN_CLI_PROCESS');
  const queueEnd = source.indexOf('/** 取消控制帧', start);
  const handlers = source.slice(source.indexOf('async function handleCancel'), source.indexOf('const server = http.createServer'));
  const queue = source.slice(start, queueEnd).replace(/const RUNS_OWN_CLI_PROCESS[^;]+;/, '');
  vm.runInContext(queue + handlers, context);
  const original = { message_id: 'm1', task_id: 'task1', session_id: 's1', sender: { agent_id: 'host' }, recipients: [{ agent_id: 'peer' }], idempotency_key: 'i1' };
  return { context, original, replies, logs, deliver, remember: context.remember, openSeen: () => openSeen,
    admit: (e = original) => vm.runInContext('typeof admitEnvelope === "function" ? admitEnvelope(incoming) : undefined', Object.assign(context, { incoming: e })),
    cancel: (e) => vm.runInContext('handleCancel(incoming)', Object.assign(context, { incoming: e })),
    run: (e = original) => vm.runInContext('handleEnvelope(incoming)', Object.assign(context, { incoming: e })),
    holdOpen: () => { let release; open = () => new Promise(r => { release = r; }); return () => release(); },
  };
}

function parseShimFrames(frames) {
  const start = source.indexOf('class SscliRuntime {');
  const end = source.indexOf('const sscliRuntime =', start);
  const Runtime = vm.runInNewContext(source.slice(start, end) + '\nSscliRuntime', { setTimeout, clearTimeout });
  const runtime = new Runtime();
  let resolve, reject;
  const completion = new Promise((yes, no) => { resolve = yes; reject = no; });
  runtime.pending.set('w3a-request', { resolve, reject, deltas: [], timer: null });
  for (const frame of frames) runtime._parseLine(JSON.stringify(frame));
  return { completion, runtime };
}
function runW3a(scenario) {
  const result = spawnSync(process.execPath, [__filename, 'w3a-' + scenario], { encoding: 'utf8', timeout: 8000 });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || String(result.error));
  return JSON.parse(result.stdout.trim().split('\n').pop());
}
module.exports = { gatewayHarness, parseShimFrames, runW3a };

if (require.main === module) {
const scenario = String(process.argv[2] || '');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shim-cancel-driver-'));
const treePidFile = path.join(home, 'tree-pids.txt');
const treeScenario = scenario.startsWith('tree-');
const w3a = scenario.startsWith('w3a-');
const mode = scenario.slice(4);
const sidDir = path.join(home, 'shim-sessions', 's-cancel-driver');
const attemptsFile = path.join(home, 'attempts.jsonl');
const persisted = {};
if (w3a && ['resume', 'resume-nonzero', 'fresh-auth'].includes(mode)) {
  fs.mkdirSync(sidDir, { recursive: true });
  if (mode !== 'fresh-auth') {
    persisted['cli-session.json'] = JSON.stringify({ cli: 'workbuddy', sessionId: 'old-session', updatedAt: 'before' });
    persisted['transcript.jsonl'] = JSON.stringify({ role: 'out', text: 'earlier reply' }) + '\n';
    for (const [name, bytes] of Object.entries(persisted)) fs.writeFileSync(path.join(sidDir, name), bytes);
  }
}
const shimArgs = [SHIM, '--exec', process.execPath, '--args', SLEEP_CLI, '--home', home];
if (w3a) {
  shimArgs.push('--preset', mode === 'other-preset' ? 'hermes' : 'workbuddy');
  if (mode.startsWith('resume')) shimArgs.push('--resume-config', Buffer.from(JSON.stringify({ resumeArgs: '--resume {cli_session_id}', sessionIdPattern: 'SESSION:([a-z-]+)' })).toString('base64'));
}

const child = spawn(process.execPath, shimArgs, {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: {
    ...process.env,
    ...(w3a ? { SHIM_W3A_MODE: mode, SHIM_W3A_ATTEMPTS: attemptsFile, HOME: home, USERPROFILE: home } : {}),
    ...(w3a && mode === 'timeout' ? { P3394_AGENT_TIMEOUT_MS: '1000' } : {}),
    ...(treeScenario ? { SHIM_TREE_PID_FILE: treePidFile } : {}),
    ...(scenario === 'tree-timeout' ? { P3394_AGENT_TIMEOUT_MS: '500' } : {}),
  },
});

let lineBuf = '';
const frames = [];
child.stderr.on('data', (c) => { process.stderr.write(String(c)); }); // shim 崩溃可见
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  lineBuf += chunk;
  const lines = lineBuf.split('\n');
  lineBuf = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    try { frames.push(JSON.parse(line)); } catch { /* 非 JSON 行忽略 */ }
  }
});

function send(frame) { child.stdin.write(JSON.stringify(frame) + '\n'); }
function deliver(requestId, taskId) {
  send({ op: 'deliver', request_id: requestId, task_id: taskId, session_id: 's-cancel-driver', message: { payload: { parts: [{ type: 'text', text: 'hello' }] } } });
}
function waitFor(pred, what, timeoutMs) {
  const hit = () => frames.find(pred);
  const existing = hit();
  if (existing) return Promise.resolve(existing);
  const started = Date.now();
  return new Promise((resolve, reject) => {
    (function poll() {
      const f = hit();
      if (f) return resolve(f);
      if (Date.now() - started > timeoutMs) return reject(new Error('timeout waiting for ' + what + '; frames=' + JSON.stringify(frames.slice(-5))));
      setTimeout(poll, 50);
    })();
  });
}
async function waitSilence(pred, withinMs) {
  const before = frames.length;
  await new Promise((r) => setTimeout(r, withinMs));
  return !frames.slice(before).some(pred);
}
function readTreePids() {
  try {
    return fs.readFileSync(treePidFile, 'utf8').split(/\r?\n/).filter(Boolean).map(Number).filter((pid) => pid > 0);
  } catch { return []; }
}
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function waitTreeGone(timeoutMs = 8000) {
  const pids = readTreePids();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && pids.some(pidAlive)) await new Promise((resolve) => setTimeout(resolve, 100));
  return { pids, gone: pids.length === 2 && pids.every((pid) => !pidAlive(pid)) };
}
function cleanupTree() {
  for (const pid of readTreePids()) {
    if (!pidAlive(pid)) continue;
    if (process.platform === 'win32') {
      const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
      spawnSync(path.win32.join(root, 'System32', 'taskkill.exe'), ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    } else {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }
}
function finish(result) {
  try { child.stdin.end(); } catch { /* already gone */ }
  try { child.kill('SIGTERM'); } catch { /* already gone */ }
  cleanupTree();
  try {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch (error) {
    result = { ...result, ok: false, error: 'cleanup failed: ' + ((error && error.message) || String(error)) };
  }
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exit(result.ok ? 0 : 1);
}

(async () => {
  try {
    send({ op: 'hello', protocol: 'p3394-sscli/1.0', request_id: 'h1' });
    await waitFor((f) => f.ok === true && f.request_id === 'h1', 'hello ack', 10000);

    if (w3a) {
      send({ op: 'deliver', request_id: 'w3a-request', task_id: 'w3a-task', session_id: 's-cancel-driver', message: { payload: { parts: [{ type: 'text', text: mode === 'prompt' ? 'Authentication required. Please use /login command to sign in to your account' : 'hello' }] } } });
      if (mode === 'cancel' || mode === 'cancel-exit0') {
        await waitFor((f) => f.event === 'progress' && f.text === 'w3a-ready', 'fake CLI auth emitted', 3000);
        send({ op: 'cancel', request_id: 'w3a-cancel', task_id: 'w3a-task' });
        await waitFor((f) => f.request_id === 'w3a-cancel' && f.ok, 'cancel ack', 3000);
      }
      if (mode === 'unmatched') {
        await waitFor((f) => f.event === 'progress' && f.text === 'w3a-ready', 'fake CLI awaiting release', 3000);
        send({ op: 'cancel', request_id: 'w3a-miss', task_id: 'another-task' });
        await waitFor((f) => f.request_id === 'w3a-miss' && f.ok && f.killed === false, 'unmatched cancel ack', 3000);
        send({ op: 'heartbeat', request_id: 'w3a-barrier' });
        await waitFor((f) => f.request_id === 'w3a-barrier' && f.ok, 'post-cancel protocol barrier', 3000);
        if (frames.some((f) => ['completed', 'failed'].includes(f.event))) throw new Error('unmatched cancel terminated active turn');
        fs.writeFileSync(attemptsFile + '.release', 'finish normally');
      }
      await waitFor((f) => f.request_id === 'w3a-request' && ['completed', 'failed'].includes(f.event), 'terminal frame', 4000);
      const after = {};
      for (const name of ['cli-session.json', 'transcript.jsonl']) {
        try { after[name] = fs.readFileSync(path.join(sidDir, name), 'utf8'); } catch { /* absent */ }
      }
      let firstAfter;
      if (mode === 'cancel-exit0' || mode === 'unmatched') {
        firstAfter = { ...after };
        send({ op: 'deliver', request_id: 'w3a-next', task_id: 'w3a-next-task', session_id: 's-cancel-driver', message: { payload: { parts: [{ type: 'text', text: 'next turn' }] } } });
        await waitFor((f) => f.request_id === 'w3a-next' && ['completed', 'failed'].includes(f.event), 'next turn terminal', 4000);
        for (const name of ['cli-session.json', 'transcript.jsonl']) {
          try { after[name] = fs.readFileSync(path.join(sidDir, name), 'utf8'); } catch { /* absent */ }
        }
      }
      const allAttempts = fs.readFileSync(attemptsFile, 'utf8').trim().split('\n').map(JSON.parse);
      finish({ ok: true, frames, before: persisted, after, attempts: allAttempts, ...(firstAfter ? { firstAfter } : {}) });
    } else if (scenario === 'hit') {
      deliver('r1', 't-target');
      await waitFor((f) => f.event === 'progress' && f.request_id === 'r1', '启动 progress', 10000);
      send({ op: 'cancel', request_id: 'c1', task_id: 't-target' });
      await waitFor((f) => f.ok === true && f.request_id === 'c1' && f.killed === true, 'cancel ack', 10000);
      const failed = await waitFor((f) => f.event === 'failed' && f.request_id === 'r1', 'cancelled failed', 10000);
      const errText = String((failed && failed.error) || '');
      finish({ ok: !errText.includes('timeout'), killed: true, misfire: false, error: errText });
    } else if (scenario === 'no-kill') {
      deliver('r2', 't-real');
      await waitFor((f) => f.event === 'progress' && f.request_id === 'r2', '启动 progress', 10000);
      send({ op: 'cancel', request_id: 'c2-miss', task_id: 't-other' });
      await waitFor((f) => f.ok === true && f.request_id === 'c2-miss' && f.killed === false, 'miss cancel ack', 10000);
      const untouched = await waitSilence((f) => f.event === 'failed' || f.event === 'completed', 1500);
      if (!untouched) { finish({ ok: false, killed: false, misfire: true, error: 'cancel 未命中却杀掉了在跑任务' }); return; }
      send({ op: 'cancel', request_id: 'c2-hit', task_id: 't-real' });
      await waitFor((f) => f.ok === true && f.request_id === 'c2-hit' && f.killed === true, 'hit cancel ack', 10000);
      await waitFor((f) => f.event === 'failed' && f.request_id === 'r2', 'cancelled failed', 10000);
      finish({ ok: true, killed: true, misfire: false, error: '' });
    } else if (scenario === 'request-id') {
      deliver('r3', 't3');
      await waitFor((f) => f.event === 'progress' && f.request_id === 'r3', '启动 progress', 10000);
      send({ op: 'cancel', request_id: 'r3' });
      await waitFor((f) => f.event === 'failed' && f.request_id === 'r3', 'cancelled failed', 10000);
      finish({ ok: true, killed: true, misfire: false, error: '' });
    } else if (scenario === 'tree-cancel') {
      deliver('rt1', 'tt1');
      await waitFor(() => readTreePids().length === 2, 'CLI + descendant pids', 10000);
      send({ op: 'cancel', request_id: 'ct1', task_id: 'tt1' });
      await waitFor((f) => f.ok === true && f.request_id === 'ct1' && f.killed === true, 'tree cancel ack', 10000);
      const pids = readTreePids();
      const tree = { pids, gone: pids.length === 2 && pids.every((pid) => !pidAlive(pid)) };
      finish({ ok: tree.gone, killed: true, misfire: false, treeGone: tree.gone, pids: tree.pids, error: tree.gone ? '' : 'cancel left a descendant alive' });
    } else if (scenario === 'tree-timeout') {
      deliver('rt2', 'tt2');
      await waitFor(() => readTreePids().length === 2, 'CLI + descendant pids', 10000);
      await waitFor((f) => f.event === 'failed' && f.request_id === 'rt2' && String(f.error || '').includes('timeout'), 'tree timeout failed frame', 10000);
      const pids = readTreePids();
      const tree = { pids, gone: pids.length === 2 && pids.every((pid) => !pidAlive(pid)) };
      finish({ ok: tree.gone, killed: true, misfire: false, treeGone: tree.gone, pids: tree.pids, error: tree.gone ? '' : 'timeout left a descendant alive' });
    } else {
      finish({ ok: false, killed: false, misfire: false, error: 'unknown scenario: ' + scenario });
    }
  } catch (err) {
    finish({ ok: false, killed: false, misfire: false, error: String((err && err.message) || err) });
  }
})();

}
