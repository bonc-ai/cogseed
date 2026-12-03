/** Read-only Windows CIM proof; fake utilities only, never a native Windows claim. */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as tree from '../../../src/main/util/process-tree';

function utility() { return Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(),
  kill: vi.fn(() => true), unref: vi.fn() }); }
function proof(patch: Record<string, unknown> = {}) {
  return { schemaVersion: 1, rootPid: 424242, rootPresent: false, descendantCount: 0, snapshotComplete: true, ...patch };
}
function start(child = { pid: 424242, exitCode: 0 }, extra: Record<string, unknown> = {}) {
  expect(typeof tree.verifyWindowsNormalExit).toBe('function');
  const query = utility(); const spawn = vi.fn((..._args: unknown[]) => query);
  const pending = tree.verifyWindowsNormalExit(child, { platform: 'win32', spawnFn: spawn as never, timeoutMs: 20, ...extra });
  return { query, spawn, pending };
}
afterEach(() => vi.useRealTimers());

describe('Windows CIM normal completion', () => {
  it('accepts a completed query with absent root and zero current descendants', async () => {
    const { query, spawn, pending } = start();
    query.stdout.write(JSON.stringify(proof())); query.emit('close', 0);
    await expect(pending).resolves.toBe(true);
    expect(spawn).toHaveBeenCalledWith(expect.stringMatching(/WindowsPowerShell.*powershell\.exe$/i),
      expect.arrayContaining(['-NoProfile', '-NonInteractive', '-Command']),
      expect.objectContaining({ shell: false, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20 }));
    const script = (spawn.mock.calls[0][1] as string[]).join(' ');
    expect(script).toContain('Get-CimInstance'); expect(script).toContain('ParentProcessId');
    expect(script).not.toContain('Stop-Process'); expect(script).not.toContain('taskkill');
  });
  it.each([
    { rootPresent: true }, { descendantCount: 1 }, { rootPid: 777 }, { snapshotComplete: false },
    { schemaVersion: 9 }, { descendantCount: -1 }, { descendantCount: '0' }, { rootPresent: 'false' },
  ])('fails closed on reused PID, surviving descendants or malformed proof: %j', async patch => {
    const { query, pending } = start(); query.stdout.write(JSON.stringify(proof(patch))); query.emit('close', 0);
    await expect(pending).resolves.toBe(false);
  });
  it.each(['{bad json', 'banner\n'+JSON.stringify(proof()), ''])('rejects non-protocol output %j', async output => {
    const { query, pending } = start(); query.stdout.write(output); query.emit('close', 0);
    await expect(pending).resolves.toBe(false);
  });
  it('rejects utility failure even with otherwise valid output', async () => {
    const { query, pending } = start(); query.stdout.write(JSON.stringify(proof())); query.emit('close', 1);
    await expect(pending).resolves.toBe(false);
  });
  it('rejects permission diagnostics even with exit 0', async () => {
    const { query, pending } = start(); query.stderr.write('access denied'); query.stdout.write(JSON.stringify(proof())); query.emit('close', 0);
    await expect(pending).resolves.toBe(false);
  });
  it('bounds a stuck query and kills only its own utility handle', async () => {
    vi.useFakeTimers(); const { query, pending } = start();
    await vi.advanceTimersByTimeAsync(21);
    await expect(pending).resolves.toBe(false); expect(query.kill).toHaveBeenCalledWith('SIGKILL');
    expect(vi.getTimerCount()).toBe(0);
  });
  it('cancels a query without signalling the saved root PID', async () => {
    vi.useFakeTimers(); const abort = new AbortController(); const { query, pending } = start(undefined, { signal: abort.signal });
    abort.abort(); await expect(pending).resolves.toBe(false);
    expect(query.kill).toHaveBeenCalledWith('SIGKILL'); expect(vi.getTimerCount()).toBe(0);
  });
  it('bounds utility stdout and drains excess instead of accumulating it', async () => {
    const { query, pending } = start(); query.stdout.write(Buffer.alloc(8192));
    await expect(pending).resolves.toBe(false); expect(query.kill).toHaveBeenCalledWith('SIGKILL');
  });
  it('rejects spawn failure and never turns it into a proof', async () => {
    expect(typeof tree.verifyWindowsNormalExit).toBe('function');
    await expect(tree.verifyWindowsNormalExit({ pid: 424242, exitCode: 0 }, { platform: 'win32',
      spawnFn: (() => { throw new Error('unavailable'); }) as never })).resolves.toBe(false);
  });
  it('requires an observed parent exit before running the read-only query', async () => {
    const { spawn, pending } = start({ pid: 424242, exitCode: null } as never);
    await expect(pending).resolves.toBe(false); expect(spawn).not.toHaveBeenCalled();
  });
});
