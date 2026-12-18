import {
  spawn,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import * as path from 'node:path';

/** `taskkill` is a bounded utility, not a daemon: if it has not exited by then it never will. */
const TASKKILL_TIMEOUT_MS = 10_000;

type KillableChild = Pick<ChildProcessWithoutNullStreams, 'kill' | 'pid'>;
type SpawnFn = typeof spawn;

/** 为什么树终止失败——调用方据此记日志（本文件禁止依赖 logger，见 boundary 测试）。 */
export type TreeKillFailureReason = 'tree_command_failed' | 'tree_command_nonzero_exit' | 'tree_command_timeout';

// Evidence is tied to this live ChildProcess object, never a recycled PID.
const windowsTreeProof = new WeakMap<object, boolean>();

function windowsSystem32Tool(name: string): string {
  const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  return path.win32.join(root, 'System32', name);
}

/** Terminate the complete child process tree without invoking a shell. */
export function killProcessTree(
  child: KillableChild,
  signal: NodeJS.Signals,
  opts: { platform?: NodeJS.Platform; spawnFn?: SpawnFn; signal?: AbortSignal; onFailure?: (reason: TreeKillFailureReason) => void } = {},
): Promise<boolean> {
  const pid = child.pid;
  const platform = opts.platform ?? process.platform;
  if (pid && platform === 'win32') {
    if (opts.signal?.aborted) return Promise.resolve(false);
    windowsTreeProof.set(child, false);
    return new Promise<boolean>((resolve) => {
      let finished = false;
      let killer: ReturnType<SpawnFn> | undefined;
      let timer: NodeJS.Timeout | undefined;
      const finish = (ok: boolean, reason?: TreeKillFailureReason, fallback = true) => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        windowsTreeProof.set(child, ok);
        if (!ok && fallback) {
          try { opts.onFailure?.(reason!); } catch { /* caller owns reporting */ }
          try { child.kill(signal); } catch { /* parent only; not tree proof */ }
        }
        resolve(ok);
      };
      const onAbort = () => {
        finish(false, undefined, false);
        try { killer?.kill('SIGKILL'); } catch { /* utility only, no parent fallback */ }
      };
      try {
        killer = (opts.spawnFn ?? spawn)(windowsSystem32Tool('taskkill.exe'),
          ['/pid', String(pid), '/t', '/f'],
          { stdio: 'ignore', windowsHide: true, timeout: TASKKILL_TIMEOUT_MS });
        killer.once('error', () => finish(false, 'tree_command_failed'));
        killer.once('exit', (code) => finish(code === 0, 'tree_command_nonzero_exit'));
        timer = setTimeout(() => {
          finish(false, 'tree_command_timeout');
          try { killer?.kill('SIGKILL'); } catch { /* utility only */ }
        }, TASKKILL_TIMEOUT_MS);
        timer.unref?.();
        killer.unref?.();
        if (opts.signal?.aborted) onAbort();
        else opts.signal?.addEventListener('abort', onAbort, { once: true });
      } catch { finish(false, 'tree_command_failed'); }
    });
  }
  if (pid && platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return Promise.resolve(true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return Promise.resolve(true);
    }
  }
  try { child.kill(signal); } catch { /* already gone */ }
  return Promise.resolve(false);
}

/** Verify only the currently observed tree; never used to kill saved PIDs on restart. */
export function verifyProcessTreeStopped(
  child: Pick<ChildProcessWithoutNullStreams, 'pid' | 'exitCode'>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!child.pid) return true; // failed spawn has no tree
  if (platform === 'win32') return windowsTreeProof.get(child) === true;
  try { process.kill(-child.pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}


/**
 * Node exposes no Windows Job Object membership handle in this boundary. The
 * existing taskkill helper proves an accepted stop, not natural completion.
 * Use a separate read-only CIM current-snapshot proof for ordinary completion;
 * cancellation and timeout NEVER use this downgrade as tree-stop evidence.
 */
export function normalProcessExitProof(platform: NodeJS.Platform = process.platform): 'tree' | 'windows_cim' {
  return platform === 'win32' ? 'windows_cim' : 'tree';
}

export const WINDOWS_CIM_TIMEOUT_MS = 6_000;
const WINDOWS_CIM_OUTPUT_BYTES = 4_096;
let lastWindowsNormalExitDiagnostic = '';

/** Data-free latest proof diagnostic for the read-only Windows normal-exit check. */
export function windowsNormalExitDiagnostic(): string {
  return lastWindowsNormalExitDiagnostic;
}

/**
 * Normal-completion proof from a bounded, read-only current CIM snapshot. The
 * parent must already have exited and the caller must have observed close.
 * A present root PID (including PID reuse), any discoverable current descendant,
 * incomplete/failed query, diagnostic output or malformed protocol rejects.
 * This cannot reconstruct ancestry through vanished intermediate parents and
 * must NEVER replace the taskkill receipt required after an accepted stop.
 * Only this utility's live handle is killed on timeout/abort; never rootPid.
 */
export function verifyWindowsNormalExit(
  child: Pick<ChildProcessWithoutNullStreams, 'pid' | 'exitCode'>,
  opts: { platform?: NodeJS.Platform; spawnFn?: SpawnFn; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<boolean> {
  const rootPid = child.pid;
  if ((opts.platform ?? process.platform) !== 'win32' || child.exitCode === null
    || !Number.isInteger(rootPid) || !rootPid || rootPid < 1 || rootPid > 0xffffffff || opts.signal?.aborted) {
    lastWindowsNormalExitDiagnostic = 'invalid_input';
    return Promise.resolve(false);
  }
  const timeoutMs = Math.min(WINDOWS_CIM_TIMEOUT_MS, Math.max(1,
    Number.isFinite(opts.timeoutMs) ? opts.timeoutMs! : WINDOWS_CIM_TIMEOUT_MS));
  // rootPid is a validated uint32 literal, never command text. Query all current
  // parent edges so a vanished root record still exposes surviving children.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    `  $rootProcessId = [uint32]${rootPid}`,
    '  $snapshot = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId -ErrorAction Stop)',
    '  if ($snapshot.Count -eq 0 -or @($snapshot | Where-Object { $_.ProcessId -eq $PID }).Count -ne 1) { exit 1 }',
    '  $rootPresent = @($snapshot | Where-Object { $_.ProcessId -eq $rootProcessId }).Count -ne 0',
    '  $seenProcessIds = New-Object "System.Collections.Generic.HashSet[uint32]"',
    '  [void]$seenProcessIds.Add($rootProcessId)',
    '  do {',
    '    $addedProcess = $false',
    '    foreach ($item in $snapshot) {',
    '      if ($seenProcessIds.Contains([uint32]$item.ParentProcessId) -and $seenProcessIds.Add([uint32]$item.ProcessId)) { $addedProcess = $true }',
    '    }',
    '  } while ($addedProcess)',
    '  $receipt = @{ schemaVersion = 1; rootPid = $rootProcessId; rootPresent = [bool]$rootPresent; descendantCount = $seenProcessIds.Count - 1; snapshotComplete = $true }',
    '  [Console]::Out.Write(($receipt | ConvertTo-Json -Compress))',
    '  exit 0',
    '} catch { exit 1 }',
  ].join('\n');
  return new Promise<boolean>(resolve => {
    let query: ReturnType<SpawnFn> | undefined;
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    let stdout = '';
    let stdoutBytes = 0;
    let stderrSeen = false;
    let failure = 'unknown';
    const finish = (proof: boolean, stopUtility = false) => {
      if (settled) return;
      settled = true;
      lastWindowsNormalExitDiagnostic = proof ? 'ok' : failure;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      query?.stdout?.off('data', onOutput);
      query?.stderr?.off('data', onDiagnostic);
      query?.stdout?.resume(); query?.stderr?.resume();
      if (stopUtility) { try { query?.kill('SIGKILL'); } catch { /* utility only */ } }
      resolve(proof);
    };
    function onAbort(): void { failure = 'aborted'; finish(false, true); }
    function onDiagnostic(): void { stderrSeen = true; }
    function onOutput(chunk: Buffer): void {
      stdoutBytes += chunk.length;
      if (stdoutBytes > WINDOWS_CIM_OUTPUT_BYTES) { failure = 'stdout_limit'; finish(false, true); return; }
      stdout += chunk.toString('utf8'); // protocol is ASCII booleans and numbers
    }
    try {
      query = (opts.spawnFn ?? spawn)(windowsSystem32Tool('WindowsPowerShell\\v1.0\\powershell.exe'),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
        { shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: timeoutMs });
      query.stdout?.on('data', onOutput); query.stderr?.on('data', onDiagnostic);
      query.once('error', () => { failure = 'spawn_error'; finish(false, true); });
      query.once('close', (code, signal) => {
        if (settled) return;
        let proof = false;
        if (code === 0 && !signal && !stderrSeen) {
          try {
            const receipt = JSON.parse(stdout);
            proof = receipt?.schemaVersion === 1 && receipt.rootPid === rootPid && receipt.rootPresent === false
              && receipt.snapshotComplete === true && receipt.descendantCount === 0;
            if (!proof) failure = `receipt:${JSON.stringify(receipt).slice(0, 300)}`;
          } catch { failure = 'invalid_json'; }
        } else failure = `exit:${code},signal:${signal},stderr:${stderrSeen}`;
        finish(proof);
      });
      timer = setTimeout(() => { failure = 'timeout'; finish(false, true); }, timeoutMs);
      timer.unref?.(); query.unref?.();
      if (opts.signal?.aborted) onAbort();
      else opts.signal?.addEventListener('abort', onAbort, { once: true });
    } catch { failure = 'spawn_throw'; finish(false, true); }
  });
}
