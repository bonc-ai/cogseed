#!/usr/bin/env node
/**
 * CodexAppServerRuntime 会话持久化回归测试（2026-09-11 修复）：
 * 网关重启（threads 内存清空）后，同一 P3394 会话必须 thread/resume 续接
 * 原 thread，而不是 thread/start 换新原生会话。
 *
 * 关键断言：
 *  1. 首次 deliver（无盘绑定）→ thread/start，成功后 cli-session.json 落盘；
 *  2. 新实例（模拟网关重启）→ thread/resume 用盘上 id，不再 thread/start；
 *  3. 恢复拒绝、权限降级、重叠发言均不得自动创建第二条线程。
 *
 * 运行：node test/codex-thread-persistence.cjs
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'gateway.cjs'), 'utf8');

// 从 gateway.cjs 提取依赖函数与类源码（与 smoke.cjs 的 vm 提取法同风格）。
function extract(name, kind = 'function') {
  const marker = kind === 'class' ? `class ${name} ` : `function ${name}(`;
  const start = src.indexOf(marker);
  if (start < 0) throw new Error('extract failed: ' + name);
  let depth = 0, i = src.indexOf('{', start);
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (depth === 0) { return src.slice(start, j + 1); } }
  }
  throw new Error('unbalanced: ' + name);
}

const GATEWAY_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'p3394-codex-persist-'));
const sandbox = {
  fs, path, TIMEOUT_MS: 30000, isCodexModelRejection: () => false, crypto: require('node:crypto'), probeCodexConfigModel: () => '', probeCodexModelsCache: () => null, codexModelProblem: () => null,
  console: { warn() {}, error() {}, log() {} },
  process: { env: { P3394_GATEWAY_HOME: GATEWAY_HOME } },
  setTimeout: () => 0, clearTimeout() {},
};
// readCliSession/writeCliSession/clearCliSession/sessionDir 引用模块级
// GATEWAY_HOME 常量——把提取的函数与该常量一起求值进同一沙箱。
vm.runInNewContext(
  `const GATEWAY_HOME = ${JSON.stringify(GATEWAY_HOME)};`
  + `const AGENT_ID = 'codex';`
  + extract('sessionDir')
  + extract('cliSessionFile')
  + extract('readCliSession')
  + extract('writeCliSession')
  + extract('clearCliSession')
  + extract('CodexAppServerRuntime', 'class')
  + `
    globalThis.__factory = {
      sessionDir, readCliSession, writeCliSession, clearCliSession,
      makeRuntime: () => {
        const r = new CodexAppServerRuntime();
        r.start = async () => {}; // 不 spawn 真进程
        return r;
      },
    };
  `,
  sandbox,
);
const { makeRuntime, sessionDir, readCliSession } = sandbox.__factory;

// _request stub：记录调用序列，按 script 返回结果。
function stubRequests(runtime, script) {
  const calls = [];
  runtime._request = async (method, params) => {
    calls.push({ method, params });
    const step = script.find((s) => s.method === method && !s.used) || script.find((s) => s.method === method);
    if (!step) throw new Error('unexpected method: ' + method);
    if (step.reject) throw new Error(step.reject);
    if (method === 'turn/start') settleTurn(runtime);
    return typeof step.result === 'function' ? step.result(params) : step.result;
  };
  return calls;
}
// deliver 的 promise 由 pending 的 turn 完成结算——stub 手动 resolve。
function settleTurn(runtime) {
  for (const [, entry] of runtime.pending) entry.resolve({});
}

(async () => {
  const SESSION = 'ses-regression-1';
  let failed = 0;
  const check = (name, cond, detail) => {
    console.log((cond ? '  ✓ ' : '  ✗ ') + name + (cond ? '' : '  ← ' + String(detail)));
    if (!cond) failed++;
  };

  // ── 1. 首次 deliver：thread/start + 落盘 ──
  {
    const rt = makeRuntime();
    const calls = stubRequests(rt, [
      { method: 'thread/start', result: { thread: { id: 'thread-AAA' } } },
      { method: 'turn/start', result: {} },
    ]);
    const p = rt.deliver(SESSION, 'msg-1', 'hello', {}, () => {}, () => {});
    await p;
    check('首次 deliver 走 thread/start', calls.some((c) => c.method === 'thread/start'));
    const saved = readCliSession(SESSION);
    check('threadId 落盘 cli-session.json', !!saved && saved.sessionId === 'thread-AAA', JSON.stringify(saved));
  }

  // ── 2. 网关重启（新实例）：thread/resume 续接，不再 start ──
  {
    const rt = makeRuntime(); // 内存 threads 为空 = 重启后
    const calls = stubRequests(rt, [
      { method: 'thread/resume', result: { thread: { id: 'thread-AAA' } } },
      { method: 'turn/start', result: {} },
    ]);
    const p = rt.deliver(SESSION, 'msg-2', 'again', {}, () => {}, () => {});
    await p;
    const resume = calls.find((c) => c.method === 'thread/resume');
    check('重启后走 thread/resume', !!resume);
    check('resume 用盘上的原 threadId', resume && resume.params.threadId === 'thread-AAA', JSON.stringify(resume && resume.params));
    check('恢复携带与首次相同的写入策略', resume.params.sandbox === 'workspace-write' && resume.params.approvalPolicy === 'never');
    check('未再 thread/start', !calls.some((c) => c.method === 'thread/start'));
    check('turn 用续接的 threadId', calls.find((c) => c.method === 'turn/start' && c.params.threadId === 'thread-AAA') != null);
  }

  for (const step of [{ reject: 'writer busy' }, { result: { thread: { id: 'other' } } }]) {
    const rt = makeRuntime();
    const calls = stubRequests(rt, [{ method: 'thread/resume', ...step }]);
    const error = await rt.deliver(SESSION, 'msg-3', 'third', {}).catch(e => e);
    check('恢复失败不会另起线程', !!error.message && calls.length === 1 && calls[0].method === 'thread/resume');
    check('保留原绑定', readCliSession(SESSION).sessionId === 'thread-AAA');
  }
  {
    const rt = makeRuntime();
    const opts = { cwd: GATEWAY_HOME, codexWorkspace: true };
    const calls = stubRequests(rt, [
      { method: 'thread/resume', result: params => {
        const rules = params.config.permissions[params.permissions].filesystem;
        check('恢复只授权当前目录', params.cwd === GATEWAY_HOME && rules[GATEWAY_HOME] === 'write' && rules[':minimal'] === 'read');
        return { thread: { id: 'thread-AAA' }, cwd: params.cwd, approvalPolicy: 'never',
          activePermissionProfile: { id: params.permissions }, sandbox: { type: 'workspaceWrite', networkAccess: false,
            excludeTmpdirEnvVar: true, excludeSlashTmp: true, writableRoots: [] } };
      } },
      { method: 'turn/start', result: {} },
    ]);
    const first = rt.deliver(SESSION, 'a', 'write', opts);
    const conflict = await rt.deliver(SESSION, 'b', 'overlap', opts).catch(e => e);
    check('重叠调用不能创建第二个线程', conflict.message === 'p3394_session_conflict');
    await first;
    await rt.deliver(SESSION, 'c', 'continue', opts);
    check('两次发言共用一个线程', calls.map(x => x.method).join(',') === 'thread/resume,turn/start,turn/start'
      && calls.every(x => x.params.threadId === 'thread-AAA'));
    const changed = await rt.deliver(SESSION, 'd', 'changed', { ...opts, cwd: path.dirname(GATEWAY_HOME) }).catch(e => e);
    check('内存线程不可借用变更的目录', changed.message === 'p3394_codex_workspace_changed' && calls.length === 3);
  }
  {
    const rt = makeRuntime();
    const calls = stubRequests(rt, [{ method: 'thread/resume', result: { thread: { id: 'thread-AAA' } } }]);
    const error = await rt.deliver(SESSION, 'e', 'scope', { cwd: GATEWAY_HOME, codexWorkspace: true }).catch(e => e);
    check('不支持受限权限的 CLI 不执行任务', error.message === 'p3394_codex_workspace_profile_unavailable' && calls.length === 1);
  }
  {
    const session = 'ses-naming';
    const thread = { id: 'thread-naming', name: null };
    const title = '研发协作助手 · 页面研发';
    const script = [
      { method: 'thread/start', result: { thread } },
      { method: 'thread/resume', result: { thread } },
      { method: 'thread/read', result: { thread } },
      { method: 'thread/name/set', result: params => { thread.name = params.name; return {}; } },
      { method: 'turn/start', result: {} },
    ];
    const first = makeRuntime();
    const initial = stubRequests(first, script);
    await first.deliver(session, 'a', 'first request', { codexThreadName: title });
    await first.deliver(session, 'b', 'second request', { codexThreadName: title });
    check('多轮仅命名一次，不用请求正文', thread.name === title
      && initial.filter(c => c.method === 'thread/name/set').length === 1);
    const resumed = makeRuntime();
    const calls = stubRequests(resumed, script);
    await resumed.deliver(session, 'c', 'new name', { codexThreadName: '研发协作助手 · 设计' });
    check('重启后空间更名沿用原线程', thread.name === '研发协作助手 · 设计'
      && !calls.some(c => c.method === 'thread/start'));
    thread.name = '手动标题';
    await resumed.deliver(session, 'd', 'changed', { codexThreadName: '新助手 · 设计' });
    check('手动标题不被自动覆盖', thread.name === '手动标题'
      && calls.filter(c => c.method === 'thread/name/set').length === 1);
    const unavailable = makeRuntime();
    const unsupported = stubRequests(unavailable, [
      { method: 'thread/resume', result: { thread } },
      { method: 'thread/read', reject: 'unsupported' },
      { method: 'turn/start', result: {} },
    ]);
    await unavailable.deliver(session, 'e', 'retry', { codexThreadName: title });
    check('标题接口不可用不阻断正常协作', unsupported.at(-1).method === 'turn/start');
  }
  {
    fs.writeFileSync(path.join(sessionDir(SESSION), 'cli-session.json'), '{');
    const rt = makeRuntime();
    const calls = stubRequests(rt, []);
    const error = await rt.deliver(SESSION, 'f', 'corrupt', {}).catch(e => e);
    check('绑定文件损坏不另起线程', error.message === 'p3394_codex_binding_invalid' && !calls.length);
  }

  console.log(failed ? `\nFAIL: ${failed} 项断言未过` : '\nPASS: codex thread 持久化回归全过');
  fs.rmSync(GATEWAY_HOME, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})();
