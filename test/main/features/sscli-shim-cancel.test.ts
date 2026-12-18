// PR209 评审 M6 复核返工回归：sscli-shim 的 cancel 必须真正 kill「目标
// 在跑任务」且绝不误杀其他任务。首版修复比对 activeTurn.requestId（网关
// 内部 req-N）与 cancel 帧 task_id（外部取消键）——两个命名空间永不相等，
// 取消静默失效。断言 kill 的真实效果（failed 帧），非走读。
//
// 进程驱动在 fixtures/shim-cancel-driver.cjs（直接驱动 shim 的
// p3394-sscli/1.0 JSONL 协议，假 CLI 为 fixtures/shim-sleep-cli.cjs），
// 本文件以固定场景调驱动器并断言其 JSON 结果（cwd 为仓库根，与 vitest
// 其余用例的运行前提一致）。
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';

interface DriverResult { ok: boolean; killed: boolean; misfire: boolean; treeGone?: boolean; pids?: number[]; error: string }

function parseResult(stdout: string): DriverResult {
  const line = stdout.trim().split('\n').pop() || '{}';
  return JSON.parse(line) as DriverResult;
}

function runDriver(scenario: string): DriverResult {
  const result = spawnSync(process.execPath, ['test/main/features/fixtures/shim-cancel-driver.cjs', scenario], { encoding: 'utf8', timeout: 45_000 });
  if (!result.stdout.trim()) throw new Error(result.stderr || result.error?.message || `driver ${scenario} produced no output`);
  return parseResult(result.stdout);
}

function loadRunCliOnce(context: Record<string, unknown>) {
  const source = fs.readFileSync(path.join(process.cwd(), 'p3394-gateway', 'sscli-shim.cjs'), 'utf8');
  const method = /function runCliOnce\([\s\S]*?^}/m.exec(source)?.[0];
  if (!method) throw new Error('runCliOnce not found');
  return vm.runInNewContext(`(${method})`, context) as (
    requestId: string,
    taskId: string,
    prompt: string,
    extraArgs: string[],
    cwd: string | null,
  ) => Promise<string>;
}

function loadFunction<T>(file: string, name: string, context: Record<string, unknown>): T {
  const source = fs.readFileSync(path.join(process.cwd(), 'p3394-gateway', file), 'utf8');
  const method = new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?^}`, 'm').exec(source)?.[0];
  if (!method) throw new Error(`${name} not found in ${file}`);
  return vm.runInNewContext(`(${method})`, context) as T;
}

describe('sscli-shim cancel 精确命中（PR209 评审 M6 返工回归）', () => {
  it.each(['gateway.cjs', 'sscli-shim.cjs'])('%s bounds ambiguous cleanup after SIGKILL and reports it as unverified', async (file) => {
    vi.useFakeTimers();
    const processKill = vi.fn(() => true);
    const child = Object.assign(new EventEmitter(), {
      pid: 8642,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
      stdin: { destroy: vi.fn() },
      stdout: { destroy: vi.fn() },
      stderr: { destroy: vi.fn() },
      unref: vi.fn(),
    });
    try {
      const killProcessTree = loadFunction<(
        target: typeof child,
        signal: string,
      ) => Promise<{ status: string }>>(file, 'killProcessTree', {
        process: { platform: 'linux', kill: processKill },
        setTimeout, clearTimeout, setInterval, clearInterval,
      });
      let settled = false;
      const completion = killProcessTree(child, 'SIGTERM').then((outcome) => {
        settled = true;
        return outcome;
      });

      await vi.advanceTimersByTimeAsync(3_000);
      expect(processKill).toHaveBeenCalledWith(-8642, 'SIGKILL');
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(3_000);
      expect(settled).toBe(true);
      await expect(completion).resolves.toEqual({ status: 'termination-unverified' });
      expect(child.stdin.destroy).toHaveBeenCalledOnce();
      expect(child.stdout.destroy).toHaveBeenCalledOnce();
      expect(child.stderr.destroy).toHaveBeenCalledOnce();
      expect(child.unref).toHaveBeenCalledOnce();
      expect(child.listenerCount('close')).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports an unverified shim cancellation instead of claiming the child was killed', async () => {
    const emitted: Array<Record<string, unknown>> = [];
    const child = new EventEmitter();
    const handleCancel = loadFunction<(
      op: Record<string, unknown>,
    ) => Promise<void>>('sscli-shim.cjs', 'handleCancel', {
      activeTurn: { child, requestId: 'req-running', taskId: 'task-running' },
      killProcessTree: vi.fn(async () => ({ status: 'termination-unverified' })),
      emit: (value: Record<string, unknown>) => emitted.push(value),
    });

    await handleCancel({ request_id: 'req-cancel', task_id: 'task-running' });

    expect(emitted).toEqual([{
      ok: true,
      request_id: 'req-cancel',
      killed: false,
      termination_status: 'termination-unverified',
    }]);
  });

  it('does not report an unverified gateway oneshot cancellation as killed', async () => {
    const child = new EventEmitter();
    const activeTasks = new Map([['task-running', child]]);
    const cancelTask = loadFunction<(
      taskId: string,
    ) => Promise<boolean>>('gateway.cjs', 'cancelTask', {
      activeTasks,
      killProcessTree: vi.fn(async () => ({ status: 'termination-unverified' })),
    });

    await expect(cancelTask('task-running')).resolves.toBe(false);
    expect(activeTasks.has('task-running')).toBe(false);
  });

  it('POSIX timeout waits for the tree-termination barrier before settling', async () => {
    vi.useFakeTimers();
    try {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
      });
      let finishTermination: (() => void) | undefined;
      const killProcessTree = vi.fn(() => new Promise<void>((resolve) => { finishTermination = resolve; }));
      let spawnOptions: Record<string, unknown> | undefined;
      const runCliOnce = loadRunCliOnce({
        // shim 的超时定时器用 AGENT_DEADLINE_MS（= TIMEOUT_MS，开启 promote 时 +5s），
        // 只注入 TIMEOUT_MS 会让函数体在 setTimeout 处抛 ReferenceError、根本不进 kill 分支。
        CLI_ARGS: '{message}', CLI: 'fake-cli', AGENT_DEADLINE_MS: 100,
        PROMOTE_ON_DEADLINE: false,
        SLOW_START_HINT_MS: 8_000, MAX_REPLY_BYTES: 1024,
        STREAM_CAP_CHARS: 1024, PROGRESS_MAX_LINES: 10,
        ENVELOPE_CLIS: new Set(), activeTurn: null,
        spawnCli: (_cli: string, _args: string[], options: Record<string, unknown>) => { spawnOptions = options; return child; },
        emitEvent: () => {}, cliLabel: () => 'fake-cli',
        killProcessTree, sanitizeStreamText: String, progressLine: String,
        setTimeout, clearTimeout, process: { platform: 'linux' },
      });

      const result = runCliOnce('req-timeout', 'task-timeout', 'hello', [], null);
      expect(spawnOptions).toMatchObject({ detached: true });
      let settled = false;
      void result.catch(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(100);
      expect(killProcessTree.mock.calls.map((call) => call[1])).toEqual(['SIGTERM']);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(3_000);
      expect(killProcessTree).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);

      finishTermination?.();
      await expect(result).rejects.toThrow('p3394_agent_timeout');
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancel 按 deliver 帧的 task_id 命中在跑任务并真 kill', () => {
    const r = parseResult(execFileSync(process.execPath, ['test/main/features/fixtures/shim-cancel-driver.cjs', 'hit'], { encoding: 'utf8', timeout: 45_000 }));
    expect(r.killed).toBe(true);
    expect(r.misfire).toBe(false);
    // 真 kill 的失败应是被信号终结，而非超时兜底（超时=没杀掉）。
    expect(r.error).not.toContain('timeout');
  }, 60_000);

  it('cancel 未命中 task_id 时绝不误杀在跑任务；命中后才 kill', () => {
    const r = parseResult(execFileSync(process.execPath, ['test/main/features/fixtures/shim-cancel-driver.cjs', 'no-kill'], { encoding: 'utf8', timeout: 45_000 }));
    expect(r.misfire).toBe(false);
    expect(r.killed).toBe(true);
  }, 60_000);

  it('cancel 帧带 request_id（无 task_id 的调用方）也能命中', () => {
    const r = parseResult(execFileSync(process.execPath, ['test/main/features/fixtures/shim-cancel-driver.cjs', 'request-id'], { encoding: 'utf8', timeout: 45_000 }));
    expect(r.killed).toBe(true);
  }, 60_000);

  it.runIf(process.platform === 'win32')('cancel terminates the targeted CLI process tree', () => {
    const r = runDriver('tree-cancel');
    expect(r.pids).toHaveLength(2);
    expect(r.treeGone, r.error).toBe(true);
  }, 60_000);

  it.runIf(process.platform === 'win32')('timeout terminates the CLI process tree', () => {
    const r = runDriver('tree-timeout');
    expect(r.pids).toHaveLength(2);
    expect(r.treeGone, r.error).toBe(true);
  }, 60_000);

});


const { runW3a } = require('./fixtures/shim-cancel-driver.cjs');
describe('W3a WorkBuddy fatal auth', () => {
  it.each(['auth', 'split', 'no-lf', 'noise', 'noise-lines', 'fresh-auth'])('%s produces the same request/task sanitized failed terminal, with no success writes', (mode) => {
    const r = runW3a(mode);
    const terminal = r.frames.filter((f: any) => ['failed', 'completed'].includes(f.event));
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({ event: 'failed', request_id: 'w3a-request', task_id: 'w3a-task', error: 'p3394_workbuddy_auth_required', code: 'p3394_workbuddy_auth_required' });
    expect(r.after).toEqual(r.before);
    expect(r.attempts).toHaveLength(1);
  });
  it.each(['quoted', 'progress', 'embedded', 'prompt', 'stdout', 'other-preset', 'empty'])('%s preserves valid exit-zero behavior', (mode) => {
    const r = runW3a(mode);
    expect(r.frames.filter((f: any) => ['failed', 'completed'].includes(f.event))).toEqual([
      expect.objectContaining({ event: 'completed', request_id: 'w3a-request', text: mode === 'stdout' ? 'Authentication required. Please use /login command to sign in to your account' : '' }),
    ]);
    expect(r.attempts).toHaveLength(1);
  });
  it.each(['resume', 'resume-nonzero'])('%s never clears existing binding, retries replay, or persists a success/session update', (mode) => {
    const r = runW3a(mode);
    expect(r.frames.filter((f: any) => ['failed', 'completed'].includes(f.event))).toEqual([
      expect.objectContaining({ event: 'failed', error: 'p3394_workbuddy_auth_required' }),
    ]);
    expect(r.attempts).toEqual([['--resume', 'old-session']]);
    expect(r.after).toEqual(r.before);
  });
  it('ordinary nonzero preserves the existing error path', () => {
    const r = runW3a('nonzero');
    expect(r.frames.filter((f: any) => ['failed', 'completed'].includes(f.event))).toEqual([
      expect.objectContaining({ event: 'failed', error: expect.stringContaining('agent exited 7: ordinary failure') }),
    ]);
    expect(r.after).toEqual({});
  });
  it.each(['cancel', 'timeout'])('%s wins after the authentic diagnostic was already received', (mode) => {
    const r = runW3a(mode);
    expect(r.frames.some((f: any) => f.event === 'progress' && f.text === 'w3a-ready')).toBe(true);
    const terminal = r.frames.filter((f: any) => ['failed', 'completed'].includes(f.event));
    expect(terminal).toHaveLength(1);
    expect(terminal[0].event).toBe('failed');
    expect(terminal[0].error).not.toBe('p3394_workbuddy_auth_required');
    expect(terminal[0].error).toContain(mode === 'timeout' ? 'p3394_agent_timeout' : 'agent exited');
    expect(r.after).toEqual({});
    expect(r.attempts).toHaveLength(1);
  });
});


describe('W3a WorkBuddy cancel precedence', () => {
  it.runIf(process.platform !== 'win32')('matched cancel wins when actual fake CLI catches SIGTERM and exits zero, then next turn succeeds', () => {
    const r = runW3a('cancel-exit0');
    const first = r.frames.filter((f: any) => f.request_id === 'w3a-request' && ['failed', 'completed'].includes(f.event));
    expect(first).toEqual([expect.objectContaining({ event: 'failed', error: expect.stringContaining('agent exited 0 (cancelled)') })]);
    expect(r.frames.find((f: any) => f.request_id === 'w3a-cancel')).toMatchObject({ ok: true, killed: true });
    expect(r.firstAfter).toEqual({});
    expect(r.frames.filter((f: any) => f.request_id === 'w3a-next' && ['failed', 'completed'].includes(f.event)))
      .toEqual([expect.objectContaining({ event: 'completed', text: '' })]);
    expect(r.attempts).toHaveLength(2); // exactly one explicit next turn, never replay
  });

  it('unmatched cancel does not alter running auth failure or the next actual shim turn', () => {
    const r = runW3a('unmatched');
    expect(r.frames.find((f: any) => f.request_id === 'w3a-miss')).toMatchObject({ ok: true, killed: false });
    expect(r.frames.filter((f: any) => f.request_id === 'w3a-request' && ['failed', 'completed'].includes(f.event)))
      .toEqual([expect.objectContaining({ event: 'failed', error: 'p3394_workbuddy_auth_required' })]);
    expect(r.firstAfter).toEqual({});
    expect(r.frames.filter((f: any) => f.request_id === 'w3a-next' && ['failed', 'completed'].includes(f.event)))
      .toEqual([expect.objectContaining({ event: 'completed', text: '' })]);
    expect(r.attempts).toHaveLength(2);
  });

  it.each([[0, 'terminated'], [7, 'termination-unverified']] as const)(
    'matched cancel beats controlled close(%s, null), preserves %s ack and cannot contaminate a new turn during the pending kill await',
    async (exitCode, terminationStatus) => {
      const source = fs.readFileSync(path.join(process.cwd(), 'p3394-gateway/sscli-shim.cjs'), 'utf8');
      const children = [0, 1].map(() => Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() }));
      let spawnIndex = 0;
      let releaseKill!: () => void;
      const acks: any[] = [];
      const kill = vi.fn((child: EventEmitter) => new Promise(resolve => {
        // Close synchronously inside kill: intent must exist before kill/await.
        child.emit('close', exitCode, null);
        releaseKill = () => resolve({ status: terminationStatus });
      }));
      const context = vm.createContext({
        CLI_ARGS: '{message}', CLI: 'fake-cli', CFG: { preset: 'workbuddy' }, AGENT_DEADLINE_MS: 60000,
        SLOW_START_HINT_MS: 8000, MAX_REPLY_BYTES: 1024, STREAM_CAP_CHARS: 1024, PROGRESS_MAX_LINES: 10,
        ENVELOPE_CLIS: new Set(), activeTurn: null, spawnCli: () => children[spawnIndex++],
        emitEvent: () => {}, emit: (ack: any) => acks.push(ack), cliLabel: () => 'fake-cli',
        killProcessTree: kill, sanitizeStreamText: String, progressLine: String,
        setTimeout, clearTimeout, process: { platform: 'linux' },
      });
      const run = vm.runInContext(`(${/function runCliOnce\([\s\S]*?^}/m.exec(source)![0]})`, context);
      const cancel = vm.runInContext(`(${/async function handleCancel\([\s\S]*?^}/m.exec(source)![0]})`, context);
      const running = run('old-request', 'old-task', 'hello', [], null);
      const result = running.then((text: string) => ({ text }), (error: Error) => ({ error: error.message }));
      children[0].stderr.emit('data', Buffer.from('Authentication required. Please use /login command to sign in to your account\n'));
      const cancelling = cancel({ request_id: 'cancel-old', task_id: 'old-task' });
      const first = await result;
      const next = run('new-request', 'new-task', 'next', [], null);
      releaseKill();
      await cancelling; // old cancel ack must not mark/reset the new turn
      children[1].emit('close', 0, null);
      await expect(next).resolves.toBe('');
      expect(first).toEqual({ error: `agent exited ${exitCode} (cancelled)` });
      expect(kill).toHaveBeenCalledTimes(1);
      expect(kill.mock.calls[0][0]).toBe(children[0]);
      expect(acks).toEqual([{
        ok: true, request_id: 'cancel-old', killed: terminationStatus === 'terminated',
        ...(terminationStatus === 'termination-unverified' ? { termination_status: terminationStatus } : {}),
      }]);
    },
  );
});
