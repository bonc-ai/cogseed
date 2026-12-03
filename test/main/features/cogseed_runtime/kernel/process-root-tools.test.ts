/** Production chokepoints: durable quarantine must precede spawn and survive deadlines. */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runRuntimeBashTool } from '../../../../../src/main/features/cogseed_runtime/kernel/tools/shell-tools';
import { runRuntimeSkillTool } from '../../../../../src/main/features/cogseed_runtime/kernel/tools/skill-tools';
import { cleanupConflict } from '../../../../../src/main/features/cogseed_runtime/kernel/execution-isolation';
import { cogseedRuntimeRoot } from '../../../../../src/main/paths';
import type { RuntimeToolCallContext } from '../../../../../src/main/features/cogseed_runtime/kernel/tools/file-tools';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), normalExitProof: vi.fn(() => 'tree'), normalProof: vi.fn(async () => true),
  killTree: vi.fn(async () => true), treeStopped: vi.fn(async () => true) }));
vi.mock('../../../../../src/main/util/process-tree', async (original) => ({
  ...await original<typeof import('../../../../../src/main/util/process-tree')>(),
  normalProcessExitProof: mocks.normalExitProof,
  verifyWindowsNormalExit: mocks.normalProof,
  // Tree termination is not the subject here: on Windows these helpers spawn
  // taskkill/powershell, and the mocked `spawn` cannot answer them. Stub them so
  // the quarantine-ordering assertions behave the same on both platforms.
  killProcessTree: mocks.killTree,
  verifyProcessTreeStopped: mocks.treeStopped,
}));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('../../../../../src/main/features/cogseed_runtime/kernel/tools/os-sandbox', () => ({
  wrapBashForOsSandbox: () => null, wrapProcessForOsSandbox: () => null,
}));
vi.mock('../../../../../src/main/paths', async (original) => ({
  ...await original<typeof import('../../../../../src/main/paths')>(),
  cogseedRuntimeRoot: (uid: string) => path.join(process.env.COGSEED_WORKSPACE_ROOT!, uid, 'local', 'runtime'),
  cogseedRuntimeSessionToolResultsDir: (uid: string, sid: string) => path.join(process.env.COGSEED_WORKSPACE_ROOT!, uid, 'local', 'runtime', `${sid}.tool-results`),
}));
let root: string;
let proc: ReturnType<typeof makeChild>;
function makeChild() { return Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(),
  pid: 424242, exitCode: null as number | null, kill: vi.fn(() => true) }); }
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'process-root-tools-')));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  proc = makeChild(); mocks.spawn.mockReset().mockReturnValue(proc); mocks.normalExitProof.mockReturnValue('tree'); mocks.normalProof.mockResolvedValue(true);
  mocks.killTree.mockReset().mockResolvedValue(true); mocks.treeStopped.mockReset().mockResolvedValue(true);
  vi.spyOn(process, 'kill').mockImplementation((() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); }) as never);
  const dir = path.join(root, '.cogseed', 'skills', 'demo'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'SKILL.md'), 'demo');
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
function context(): RuntimeToolCallContext { return { userId: 'u1', runtimeSessionId: 'mruntime-test', workspaceRoot: root,
  pcDir: process.cwd(), allowedRoots: [root], writableRoots: [root], allowedSkillIds: ['ws-demo'],
  beforeAction: async () => undefined, actionApproval: { request: async () => ({ approved: true, requestId: 'approved' }), record: async () => {} },
  toolPolicy: { fileRead: 'explicit_roots', fileWrite: 'explicit_writable_roots', shell: 'allow_with_confirmation',
    skillRun: 'allowlisted_skills', network: 'none', connectors: 'enabled' } }; }
function start(kind: 'bash' | 'skill', abort?: AbortSignal, timeoutMs?: number) {
  const opts = { userId: 'u1', runtimeSessionId: 'mruntime-test', signal: abort };
  return kind === 'bash' ? runRuntimeBashTool({ command: 'printf hello', timeoutMs }, context(), opts)
    : runRuntimeSkillTool({ skill_id: 'ws-demo', script: 'echo' }, context(), opts);
}
async function spawned() { await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce()); }

describe.each(['bash', 'skill'] as const)('%s lifecycle wiring', kind => {
  it('blocks conflicts while cleanup is running, before the tool has returned', async () => {
    const abort = new AbortController(); const running = start(kind, abort.signal);
    await spawned(); abort.abort();
    const conflict = await cleanupConflict('u1', root);
    proc.emit('close', null);
    await running;
    expect(conflict).toBeTruthy();
    await expect(cleanupConflict('u1', root)).resolves.toBeUndefined();
  });
  it('saves both raw streams and reports truncated previews', async () => {
    const running = start(kind); await spawned();
    proc.stdout.write(Buffer.alloc(1024 * 1024 + 5, 65)); proc.stderr.write('diagnostic');
    proc.emit('close', 0);
    const result = await running;
    expect(result.content).toContain('stdout preview truncated');
    expect(result.content).toContain('diagnostic');
    const store = path.join(cogseedRuntimeRoot('u1'), 'mruntime-test.tool-results');
    const raw = fs.readdirSync(store).find(name => name.startsWith(`${kind === 'bash' ? 'bash' : 'run_skill'}_stdout.`));
    expect(raw).toBeTruthy(); expect(fs.statSync(path.join(store, raw!)).size).toBe(1024 * 1024 + 5);
  });
  it('refuses to spawn if durable isolation state is corrupt', async () => {
    const target = path.join(cogseedRuntimeRoot('u1'), 'execution-isolation.json');
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, '{bad json');
    mocks.spawn.mockImplementation(() => { queueMicrotask(() => proc.emit('close', 0)); return proc; });
    const result = await start(kind);
    expect(result.content).toContain('E_RUNTIME_ISOLATION_UNAVAILABLE');
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
});
it('persists unresolved timeout cleanup, without waiting for pipe closure forever', async () => {
  vi.useFakeTimers();
  vi.mocked(process.kill).mockReturnValue(true);
  const running = start('bash', undefined, 1);
  await spawned();
  await vi.advanceTimersByTimeAsync(10_100);
  const result = await running;
  expect(result.content).toContain('E_RUNTIME_CLEANUP_PENDING');
  await expect(cleanupConflict('u1', root)).resolves.toMatchObject({ reason: 'timeout', cleanup: 'pending' });
});


describe.each(['bash', 'skill'] as const)('%s Windows normal-exit CIM wiring', kind => {
  it('returns normal output and releases quarantine only after CIM proof', async () => {
    mocks.normalExitProof.mockReturnValue('windows_cim');
    vi.mocked(process.kill).mockReturnValue(true); // no POSIX group proof available in this Windows contract
    const running = start(kind); await spawned(); proc.stdout.write('completed'); proc.exitCode = 0; proc.emit('close', 0);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([running, new Promise(resolve => { timer = setTimeout(() => resolve('still waiting'), 100); })]);
    if (timer) clearTimeout(timer);
    // The CIM proof is host evidence that releases the quarantine; it must never
    // be prepended to model-visible content.
    expect((outcome as { content: string }).content.trim()).toBe('completed');
    expect((outcome as { isError?: boolean }).isError).not.toBe(true);
    await expect(cleanupConflict('u1', root)).resolves.toBeUndefined();
  });
  it('retains isolation and does not kill the exited root after a failed normal CIM proof', async () => {
    mocks.normalExitProof.mockReturnValue('windows_cim'); mocks.normalProof.mockResolvedValue(false);
    vi.mocked(process.kill).mockReturnValue(true);
    const running = start(kind); await spawned(); proc.exitCode = 0; proc.emit('close', 0);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([running, new Promise(resolve => { timer = setTimeout(() => resolve('still waiting'), 100); })]);
    if (timer) clearTimeout(timer);
    expect(outcome).toMatchObject({ isError: true, content: expect.stringContaining('E_RUNTIME_CLEANUP_PENDING') });
    await expect(cleanupConflict('u1', root)).resolves.toMatchObject({ reason: 'exit', cleanup: 'failed' });
    expect(proc.kill).not.toHaveBeenCalled(); expect(mocks.spawn).toHaveBeenCalledOnce();
  });
});
