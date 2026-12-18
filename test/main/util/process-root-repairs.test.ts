/** Root regressions for SA05/SA06, tree proof and fail-closed cleanup. */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as lifecycle from '../../../src/main/util/process-lifecycle';
import { observeProcess } from '../../../src/main/util/process-lifecycle';
import { killProcessTree, verifyProcessTreeStopped } from '../../../src/main/util/process-tree';
import { cogseedRuntimeRoot } from '../../../src/main/paths';
import * as isolation from '../../../src/main/features/cogseed_runtime/kernel/execution-isolation';

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return { ...actual, writeSync: vi.fn(actual.writeSync) };
});

vi.mock('../../../src/main/paths', async (original) => ({
  ...await original<typeof import('../../../src/main/paths')>(),
  cogseedRuntimeRoot: (uid: string) => path.join(process.env.COGSEED_WORKSPACE_ROOT!, uid, 'local', 'cogseed_runtime'),
}));

function child() {
  return Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), pid: 424242,
    exitCode: null as number | null, kill: vi.fn(() => true),
  });
}
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'process-root-repairs-'));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

describe('stop sequence root regressions', () => {
  it('shares one TERM/KILL sequence for abort followed by deadline and clears every timer', async () => {
    vi.useFakeTimers();
    const proc = child();
    const abort = new AbortController();
    const terminate = vi.fn();
    const pending = observeProcess({ child: proc as never, signal: abort.signal, timeoutMs: 5,
      terminate, verifyStopped: async () => false, graceMs: 10, forceWaitMs: 10 });
    abort.abort();
    await vi.advanceTimersByTimeAsync(30);
    expect((await pending).reason).toBe('cancelled');
    expect(terminate.mock.calls.map(([sig]) => sig)).toEqual(['SIGTERM', 'SIGKILL']);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('does not equate an already available exitCode with close', async () => {
    const proc = child(); proc.exitCode = 0;
    let settled = false;
    const pending = observeProcess({ child: proc as never, terminate: vi.fn(), verifyStopped: async () => true });
    void pending.then(() => { settled = true; });
    await Promise.resolve(); await Promise.resolve();
    expect(settled).toBe(false);
    proc.emit('close', 0);
    expect((await pending).reason).toBe('exit');
  });
  it('keeps the force escalation after parent close while descendants survive', async () => {
    vi.useFakeTimers();
    const proc = child(); const abort = new AbortController(); let stopped = false;
    const terminate = vi.fn((sig) => { if (sig === 'SIGKILL') stopped = true; });
    const pending = observeProcess({ child: proc as never, signal: abort.signal, terminate,
      verifyStopped: async () => stopped, graceMs: 10, forceWaitMs: 10 });
    abort.abort(); proc.emit('close', null);
    await vi.advanceTimersByTimeAsync(30);
    expect(terminate.mock.calls.map(([sig]) => sig)).toEqual(['SIGTERM', 'SIGKILL']);
    expect((await pending).cleanup).toBe('confirmed');
    expect(vi.getTimerCount()).toBe(0);
  });
  it('does not discard descendants on a normal parent close either', async () => {
    vi.useFakeTimers(); const proc = child(); let stopped = false;
    const terminate = vi.fn((sig) => { if (sig === 'SIGKILL') stopped = true; });
    const pending = observeProcess({ child: proc as never, terminate, verifyStopped: async () => stopped,
      graceMs: 10, forceWaitMs: 10 });
    proc.emit('close', 0);
    await vi.advanceTimersByTimeAsync(30);
    expect(terminate).toHaveBeenCalledWith('SIGKILL');
    expect((await pending).cleanup).toBe('confirmed');
  });
  it('bounds a verifier that ignores completion', async () => {
    vi.useFakeTimers(); const proc = child(); const abort = new AbortController();
    const pending = observeProcess({ child: proc as never, signal: abort.signal, terminate: vi.fn(),
      verifyStopped: () => new Promise<boolean>(() => {}), graceMs: 10, forceWaitMs: 10 });
    abort.abort(); proc.emit('close', null);
    await vi.advanceTimersByTimeAsync(30);
    // Must resolve without waiting indefinitely for the verifier.
    const result = await Promise.race([pending, Promise.resolve('still waiting')]);
    expect(result).toMatchObject({ reason: 'cancelled', cleanup: 'failed' });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Windows tree proof', () => {
  it.each([0, 1])('returns taskkill success evidence for status %i', async (code) => {
    const killer = Object.assign(new EventEmitter(), { unref: vi.fn() });
    const pending = killProcessTree(child() as never, 'SIGKILL', { platform: 'win32', spawnFn: (() => killer) as never });
    killer.emit('exit', code);
    await expect(Promise.resolve(pending)).resolves.toBe(code === 0);
  });
});

function statePath() { return path.join(cogseedRuntimeRoot('u1'), 'execution-isolation.json'); }
function record() { return { executionId: 'exec', callId: 'call', workspaceRoot: root, cleanup: 'pending' as const, reason: 'timeout' }; }
function corrupt(value: unknown) {
  fs.mkdirSync(path.dirname(statePath()), { recursive: true });
  fs.writeFileSync(statePath(), JSON.stringify(value));
}
describe('isolation store proof', () => {
  it.each([{ schemaVersion: 1 }, { schemaVersion: 1, records: [{ cleanup: 'pending' }] }, { schemaVersion: 7, records: [] }])(
    'rejects malformed state instead of dropping unresolved entries: %j', async (value) => {
      corrupt(value);
      await expect(isolation.cleanupConflict('u1', root)).rejects.toThrow();
    });
  it('does not overwrite corruption while recording another cleanup', async () => {
    corrupt({ schemaVersion: 1, records: [{ cleanup: 'failed' }] });
    const original = fs.readFileSync(statePath(), 'utf8');
    await expect(isolation.recordCleanupPending('u1', record())).rejects.toThrow();
    expect(fs.readFileSync(statePath(), 'utf8')).toBe(original);
  });
  it('blocks an unknown workspace if that user has unresolved cleanup', async () => {
    await isolation.recordCleanupPending('u1', record());
    await expect(isolation.cleanupConflict('u1', undefined)).resolves.toBeTruthy();
  });
});

describe('active lifecycle quarantine', () => {
  it('quarantines before async persistence, scopes by user/workspace, and clears only on proof', async () => {
    expect(typeof isolation.beginExecutionCleanup).toBe('function');
    const lease = isolation.beginExecutionCleanup('u1', record());
    // No await of ready: an outer deadline may win immediately.
    await expect(isolation.cleanupConflict('u1', root)).resolves.toBeTruthy();
    await lease.ready;
    await expect(isolation.cleanupConflict('u2', root)).resolves.toBeUndefined();
    await expect(isolation.cleanupConflict('u1', `${root}-other`)).resolves.toBeUndefined();
    await lease.finish('failed', 'timeout');
    await expect(isolation.cleanupConflict('u1', root)).resolves.toMatchObject({ reason: 'timeout', cleanup: 'failed' });
    await lease.finish('confirmed', 'stopped');
    await expect(isolation.cleanupConflict('u1', root)).resolves.toBeUndefined();
  });
  it('retains in-memory quarantine and rejects when durable writes fail', async () => {
    expect(typeof isolation.beginExecutionCleanup).toBe('function');
    fs.mkdirSync(statePath(), { recursive: true }); // a directory cannot be read as JSON
    const lease = isolation.beginExecutionCleanup('u1', record());
    await expect(lease.ready).rejects.toThrow();
    await expect(isolation.cleanupConflict('u1', root)).resolves.toBeTruthy();
  });
  it('recognizes a symlink alias as the same workspace', async () => {
    const real = path.join(root, 'real'); fs.mkdirSync(real);
    const alias = path.join(root, 'alias'); fs.symlinkSync(real, alias, 'dir');
    await isolation.recordCleanupPending('u1', { ...record(), workspaceRoot: real });
    await expect(isolation.cleanupConflict('u1', alias)).resolves.toBeTruthy();
  });
});


describe('bounded raw output capture', () => {
  it('retains exact stream prefixes with independent preview/file caps and drains all bytes', () => {
    expect(typeof lifecycle.createProcessOutputCapture).toBe('function');
    const capture = lifecycle.createProcessOutputCapture({ directory: path.join(root, 'results'), allowedRoot: root,
      toolName: 'bash', stream: 'stdout', maxPreviewBytes: 4, maxFileBytes: 9 });
    for (const chunk of ['abc', 'defghi', 'jklm']) capture.write(Buffer.from(chunk));
    const result = capture.finish();
    expect(result).toMatchObject({ preview: 'abcd', previewTruncated: true, fileTruncated: true,
      receivedBytes: 13, savedBytes: 9 });
    expect(fs.readFileSync(result.path!, 'utf8')).toBe('abcdefghi');
    expect(result.ref).toMatch(/^bash_stdout\.[a-f0-9]{64}$/);
  });
  it('reports a disk failure but keeps a bounded preview and drains later chunks', () => {
    expect(typeof lifecycle.createProcessOutputCapture).toBe('function');
    const blocked = path.join(root, 'blocked'); fs.writeFileSync(blocked, 'file');
    const capture = lifecycle.createProcessOutputCapture({ directory: path.join(blocked, 'results'), allowedRoot: root,
      toolName: 'run_skill', stream: 'stderr', maxPreviewBytes: 4 });
    capture.write(Buffer.from('abcdef')); capture.write(Buffer.alloc(100));
    expect(capture.finish()).toMatchObject({ preview: 'abcd', receivedBytes: 106,
      previewTruncated: true, saveError: expect.any(String) });
  });
  it('preserves UTF-8 split across chunks and rejects output paths outside the permitted store', () => {
    expect(typeof lifecycle.createProcessOutputCapture).toBe('function');
    const capture = lifecycle.createProcessOutputCapture({ directory: path.join(root, 'results'), allowedRoot: root,
      toolName: 'bash', stream: 'stderr' });
    const data = Buffer.from('中文'); capture.write(data.subarray(0, 2)); capture.write(data.subarray(2));
    expect(capture.finish()).toMatchObject({ preview: '中文', previewTruncated: false });
    const denied = lifecycle.createProcessOutputCapture({ directory: path.dirname(root), allowedRoot: root,
      toolName: 'bash', stream: 'stdout' });
    denied.write(Buffer.from('private'));
    expect(denied.finish()).toMatchObject({ saveError: expect.any(String), savedBytes: 0 });
  });
  it('retains the real 1 MiB preview and 64 MiB file limits without buffering the full stream', () => {
    expect(typeof lifecycle.createProcessOutputCapture).toBe('function');
    const capture = lifecycle.createProcessOutputCapture({ directory: path.join(root, 'results'), allowedRoot: root,
      toolName: 'bash', stream: 'stdout' });
    const chunk = Buffer.alloc(1024 * 1024, 65);
    for (let index = 0; index < 65; index++) capture.write(chunk);
    const result = capture.finish();
    expect(Buffer.byteLength(result.preview)).toBe(1024 * 1024);
    expect(fs.statSync(result.path!).size).toBe(64 * 1024 * 1024);
    expect(result).toMatchObject({ receivedBytes: 65 * 1024 * 1024, fileTruncated: true, previewTruncated: true });
  });
});


it('does not replace another worker storage mutation or wait indefinitely for its guard', async () => {
  const guard = `${statePath()}.guard`;
  fs.mkdirSync(path.dirname(guard), { recursive: true }); fs.writeFileSync(guard, 'other worker');
  await expect(isolation.recordCleanupPending('u1', record())).rejects.toThrow();
  expect(fs.existsSync(statePath())).toBe(false);
  expect(fs.readFileSync(guard, 'utf8')).toBe('other worker');
});
it('retains isolation across module restart without using saved PIDs as kill authority', async () => {
  await isolation.recordCleanupPending('u1', record());
  vi.resetModules();
  const kill = vi.spyOn(process, 'kill');
  try {
    const restarted = await import('../../../src/main/features/cogseed_runtime/kernel/execution-isolation');
    await expect(restarted.cleanupConflict('u1', root)).resolves.toMatchObject({ cleanup: 'pending' });
    expect(kill).not.toHaveBeenCalled();
  } finally { kill.mockRestore(); }
});


it('does not accept an exited Windows parent as proof after taskkill failure', async () => {
  const proc = child(); proc.exitCode = 0;
  const killer = Object.assign(new EventEmitter(), { unref: vi.fn() });
  const pending = killProcessTree(proc as never, 'SIGKILL', { platform: 'win32', spawnFn: (() => killer) as never });
  expect(verifyProcessTreeStopped(proc, 'win32')).toBe(false);
  killer.emit('exit', 1);
  await expect(pending).resolves.toBe(false);
  expect(verifyProcessTreeStopped(proc, 'win32')).toBe(false);
});
it('drains after a real write boundary reports ENOSPC, keeping failure explicit', () => {
  const capture = lifecycle.createProcessOutputCapture({ directory: path.join(root, 'results'), allowedRoot: root,
    toolName: 'bash', stream: 'stdout', maxPreviewBytes: 4 });
  vi.mocked(fs.writeSync).mockImplementationOnce(() => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
  capture.write(Buffer.from('abcdef')); capture.write(Buffer.alloc(100));
  expect(capture.finish()).toMatchObject({ preview: 'abcd', saveError: 'ENOSPC', savedBytes: 0, receivedBytes: 106 });
});

it('does not claim a full stored result when disk failure leaves only a preview', async () => {
  const { formatProcessOutput } = await import('../../../src/main/util/process-output');
  const stdout = lifecycle.createProcessOutputCapture({ directory: path.join(root, 'results'), allowedRoot: root,
    toolName: 'bash', stream: 'stdout', maxPreviewBytes: 4096 });
  vi.mocked(fs.writeSync).mockImplementationOnce(() => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
  stdout.write(Buffer.alloc(5000, 65));
  const empty = lifecycle.createProcessOutputCapture({ directory: root, allowedRoot: root, toolName: 'bash', stream: 'stderr' }).finish();
  const text = formatProcessOutput(stdout.finish(), empty, 'bash', false);
  expect(text).toContain('output save failed: ENOSPC');
  expect(text).not.toContain('full result is stored');
});
it('cancels a pending Windows tree utility at lifecycle settlement and releases its timer', async () => {
  vi.useFakeTimers();
  const abort = new AbortController();
  const killer = Object.assign(new EventEmitter(), { unref: vi.fn(), kill: vi.fn() });
  const pending = killProcessTree(child() as never, 'SIGKILL', {
    platform: 'win32', spawnFn: (() => killer) as never, signal: abort.signal,
  });
  abort.abort();
  const result = await Promise.race([pending, Promise.resolve('still waiting')]);
  expect(result).toBe(false);
  expect(killer.kill).toHaveBeenCalledWith('SIGKILL');
  expect(vi.getTimerCount()).toBe(0);
});

describe('Windows normal completion CIM proof', () => {
  it.each([0, 7])('completes normal exit %i after close without inventing a tree-stop receipt', async (code) => {
    vi.useFakeTimers();
    const proc = child(); proc.exitCode = code;
    const terminate = vi.fn(); const verifyStopped = vi.fn(async () => false);
    const pending = observeProcess({ child: proc as never, terminate, verifyStopped,
      normalExitProof: 'windows_cim', verifyNormalExit: async () => true, graceMs: 2, forceWaitMs: 2 });
    let done = false; void pending.then(() => { done = true; });
    await Promise.resolve(); await Promise.resolve();
    expect(done).toBe(false);
    proc.emit('close', code);
    await vi.advanceTimersByTimeAsync(0);
    expect(await Promise.race([pending, Promise.resolve('not settled')])).toMatchObject({ reason: 'exit',
      exitCode: code, cleanup: 'not_needed', cleanupReason: 'normal_exit_cim_snapshot' });
    expect(terminate).not.toHaveBeenCalled();
    expect(verifyStopped).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['cancelled', 'timeout'] as const)('requires tree proof after accepted %s, even with parent exit 0 and close', async reason => {
    vi.useFakeTimers();
    const proc = child(); const abort = new AbortController();
    const terminate = vi.fn();
    const pending = observeProcess({ child: proc as never, terminate, verifyStopped: async () => false,
      normalExitProof: 'windows_cim', verifyNormalExit: async () => true, signal: abort.signal, timeoutMs: 1, graceMs: 2, forceWaitMs: 2 });
    if (reason === 'cancelled') abort.abort(); else await vi.advanceTimersByTimeAsync(1);
    proc.exitCode = 0; proc.emit('close', 0);
    await vi.advanceTimersByTimeAsync(5);
    expect(await pending).toMatchObject({ reason, cleanup: 'failed' });
    expect(terminate.mock.calls.map(([sig]) => sig)).toEqual(['SIGTERM', 'SIGKILL']);
    expect(vi.getTimerCount()).toBe(0);
  });
});
it('bounds a hung verifier after a normal POSIX close without requiring an abort', async () => {
  vi.useFakeTimers(); const proc = child(); const terminate = vi.fn();
  const pending = observeProcess({ child: proc as never, terminate, verifyStopped: () => new Promise<boolean>(() => {}),
    graceMs: 2, forceWaitMs: 2 });
  proc.emit('close', 0); await vi.advanceTimersByTimeAsync(7);
  expect(await Promise.race([pending, Promise.resolve('not settled')])).toMatchObject({ reason: 'exit', cleanup: 'failed' });
  expect(terminate.mock.calls.map(([sig]) => sig)).toEqual(['SIGTERM', 'SIGKILL']);
  expect(vi.getTimerCount()).toBe(0);
});


describe('Windows CIM lifecycle failure boundaries', () => {
  it('does not kill an exited or possibly reused root PID when normal verification fails', async () => {
    vi.useFakeTimers(); const proc = child(); proc.exitCode = 0; const terminate = vi.fn();
    const pending = observeProcess({ child: proc as never, terminate, verifyStopped: async () => false,
      normalExitProof: 'windows_cim', verifyNormalExit: async () => false, graceMs: 2, forceWaitMs: 2 });
    proc.emit('close', 0); await vi.advanceTimersByTimeAsync(2);
    expect(await Promise.race([pending, Promise.resolve('not settled')])).toMatchObject({ reason: 'exit', cleanup: 'failed', cleanupReason: 'normal_exit_tree_unverified' });
    expect(terminate).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  });
  it('allows one bounded CIM re-read when the first snapshot still sees the just-exited root', async () => {
    vi.useFakeTimers(); const proc = child(); proc.exitCode = 0; const terminate = vi.fn(); let calls = 0;
    const pending = observeProcess({ child: proc as never, terminate, verifyStopped: async () => false,
      normalExitProof: 'windows_cim', verifyNormalExit: async () => ++calls > 1, graceMs: 2, forceWaitMs: 100 });
    proc.emit('close', 0); await vi.advanceTimersByTimeAsync(50);
    expect(await Promise.race([pending, Promise.resolve('not settled')])).toMatchObject({ reason: 'exit', cleanup: 'not_needed', cleanupReason: 'normal_exit_cim_snapshot' });
    expect(calls).toBe(2); expect(terminate).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  });
  it('bounds a hung normal CIM verifier without issuing a root termination', async () => {
    vi.useFakeTimers(); const proc = child(); const terminate = vi.fn();
    const pending = observeProcess({ child: proc as never, terminate, verifyStopped: async () => false,
      normalExitProof: 'windows_cim', verifyNormalExit: () => new Promise<boolean>(() => {}), graceMs: 2, forceWaitMs: 2 });
    proc.emit('close', 0); await vi.advanceTimersByTimeAsync(3);
    expect(await Promise.race([pending, Promise.resolve('not settled')])).toMatchObject({ reason: 'exit', cleanup: 'failed' });
    expect(terminate).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  });
  it('does not let a late normal proof override an accepted cancel', async () => {
    vi.useFakeTimers(); const proc = child(); const abort = new AbortController();
    let resolveProof!: (proof: boolean) => void;
    const normal = new Promise<boolean>(resolve => { resolveProof = resolve; });
    const pending = observeProcess({ child: proc as never, terminate: vi.fn(), verifyStopped: async () => false,
      normalExitProof: 'windows_cim', verifyNormalExit: () => normal, signal: abort.signal, graceMs: 2, forceWaitMs: 2 });
    proc.emit('close', 0); await Promise.resolve(); abort.abort(); resolveProof(true);
    await vi.advanceTimersByTimeAsync(5);
    expect(await pending).toMatchObject({ reason: 'cancelled', cleanup: 'failed' });
    expect(vi.getTimerCount()).toBe(0);
  });
});
