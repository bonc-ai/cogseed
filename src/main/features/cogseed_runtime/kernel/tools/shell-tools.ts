import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

import { classifyBashCommand } from '../../../../util/bash-risk';
import { capToolResult, DEFAULT_INLINE_RESULT_TOKENS, type WrapOpts } from '../../../../util/tool-result-cap';
import { cogseedRuntimeRoot, cogseedRuntimeSessionToolResultsDir, userRoot } from '../../../../paths';
import { normalizeRuntimePath } from './permissions';
import type { RuntimeToolCallContext, RuntimeToolResult, RuntimeToolResultOptions } from './file-tools';
import { runWithRuntimeActionApproval, runWithRuntimeActionApprovalGrant } from './action-approval';
import { wrapBashForOsSandbox } from './os-sandbox';
import { containsProtectedPathHint, runtimeProtectedRoots } from './protected-paths';
import { killProcessTree, verifyProcessTreeStopped, normalProcessExitProof, verifyWindowsNormalExit, windowsNormalExitDiagnostic } from '../../../../util/process-tree';
import { observeProcess, type ProcessSettlement } from '../../../../util/process-lifecycle';
import { randomUUID } from 'node:crypto';
import { beginExecutionCleanup } from '../execution-isolation';
import { formatProcessOutput } from '../../../../util/process-output';
import { withSourceEvidence } from '../../../../util/source-evidence';

function linuxSandboxAvailable(): boolean {
  return ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'].some(candidate => fs.existsSync(candidate));
}

function osSandboxAvailable(): boolean {
  if (process.platform === 'darwin') return fs.existsSync('/usr/bin/sandbox-exec');
  if (process.platform === 'linux') return process.env.COGSEED_OS_SANDBOX === '1' || linuxSandboxAvailable();
  return false;
}

function formatError(code: string, message: string): RuntimeToolResult {
  return { content: `[${code}] ${message}`, isError: true };
}

function escapeAttr(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function capRuntimeResult(
  name: string,
  result: RuntimeToolResult,
  opts: RuntimeToolResultOptions,
): Promise<RuntimeToolResult> {
  const capped = capToolResult(name, result as any, { state: {} } as any, {
    maxInlineTokens: opts.maxInlineTokens ?? DEFAULT_INLINE_RESULT_TOKENS,
    toolResultsDir: cogseedRuntimeSessionToolResultsDir(opts.userId, opts.runtimeSessionId),
  } satisfies WrapOpts);
  return capped as RuntimeToolResult;
}

function resolveCwd(input: unknown, ctx: RuntimeToolCallContext): string {
  const fallback = ctx.workspaceRoot || ctx.allowedRoots[0] || process.cwd();
  if (typeof input !== 'string' || !input.trim()) return fallback;
  if (ctx.toolPolicy.fileWrite === 'all') {
    const abs = path.resolve(input);
    if (path.isAbsolute(abs)) return abs;
  }
  return normalizeRuntimePath(input, ctx.allowedRoots);
}

async function runProcess(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number | undefined,
  argv: { file: string; args: string[] } | undefined,
  signal: AbortSignal | null | undefined,
  ctx: RuntimeToolCallContext,
  onOutput?: RuntimeToolResultOptions['onOutput'],
): Promise<ProcessSettlement> {
  const id = randomUUID();
  const lease = beginExecutionCleanup(ctx.userId, {
    executionId: `${ctx.runtimeSessionId}:${id}`, callId: `shell:${id}`,
    workspaceRoot: ctx.workspaceRoot || cwd, cleanup: 'pending', reason: 'running',
  });
  await lease.ready;
  if (signal?.aborted) {
    await lease.finish('not_needed', 'not_started');
    throw Object.assign(new Error('action cancelled before spawn'), { code: 'E_RUNTIME_ABORTED' });
  }
  let child: ReturnType<typeof spawn>;
  try {
    child = argv
      ? spawn(argv.file, argv.args, {
        cwd,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      })
      : spawn(command, {
        cwd,
        env,
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
  } catch (error) {
    await lease.finish('not_needed', 'spawn_error');
    throw error;
  }
  const treeUtility = new AbortController();
  const stdout = new StringDecoder();
  const stderr = new StringDecoder();
  let settlement: ProcessSettlement;
  try {
    settlement = await observeProcess({
      child: child as never, signal, timeoutMs,
      ...(onOutput ? {
        onStdout: (chunk: Buffer) => onOutput('stdout', stdout.write(chunk)),
        onStderr: (chunk: Buffer) => onOutput('stderr', stderr.write(chunk)),
      } : {}),
      terminate: (sig) => killProcessTree(child, sig, { signal: treeUtility.signal }),
      verifyStopped: async () => verifyProcessTreeStopped(child),
      normalExitProof: normalProcessExitProof(),
      normalProofTimeoutMs: 10_000,
      verifyNormalExit: () => verifyWindowsNormalExit(child, { signal: treeUtility.signal }),
      output: { directory: cogseedRuntimeSessionToolResultsDir(ctx.userId, ctx.runtimeSessionId),
        allowedRoot: cogseedRuntimeRoot(ctx.userId), toolName: 'bash' },
    });
  } finally { treeUtility.abort(); }
  onOutput?.('stdout', stdout.end());
  onOutput?.('stderr', stderr.end());
  await lease.finish(settlement.cleanup, settlement.reason);
  return settlement;
}

export async function runRuntimeBashTool(
  input: { command?: string; timeoutMs?: number; working_dir?: string },
  ctx: RuntimeToolCallContext,
  opts: RuntimeToolResultOptions,
): Promise<RuntimeToolResult> {
  const command = String(input.command ?? '').trim();
  if (!command) return formatError('E_BAD_INPUT', '`command` is required');
  if (ctx.toolPolicy.shell === 'none') {
    return formatError('E_RUNTIME_PERMISSION_DENIED', 'runtime bash is not enabled by policy');
  }

  let cwd: string;
  try {
    cwd = resolveCwd(input.working_dir, ctx);
  } catch (error) {
    return formatError((error as { code?: string }).code || 'E_RUNTIME_PATH_DENIED', (error as Error).message);
  }
  const risk = classifyBashCommand(command);
  if (risk.risky && ctx.toolPolicy.shell !== 'allow_with_confirmation') {
    return formatError('E_RUNTIME_BASH_REQUIRES_APPROVAL', `runtime bash requires approval for ${risk.reasons.join(', ')}`);
  }

  const execute = async (): Promise<RuntimeToolResult> => {
    // Conversation workspaces are lazy. Only materialize an explicitly
    // writable cwd, after command approval and the normal path checks.
    if (!fs.existsSync(cwd) && ctx.toolPolicy.fileWrite === 'explicit_writable_roots') {
      try {
        normalizeRuntimePath(cwd, ctx.writableRoots);
        fs.mkdirSync(cwd, { recursive: true });
      } catch (error) {
        return formatError('E_RUNTIME_PATH_DENIED', (error as Error).message);
      }
    }
    const canWrite = ctx.toolPolicy.fileWrite === 'all' || ctx.toolPolicy.fileWrite === 'explicit_writable_roots';
    const sandboxTemp = canWrite
      ? path.join(ctx.workspaceRoot || ctx.writableRoots[0] || ctx.allowedRoots[0] || os.tmpdir(), '.cogseed-tmp')
      : os.tmpdir();
    if (canWrite) {
      try { fs.mkdirSync(sandboxTemp, { recursive: true }); } catch { /* shell temp is best effort */ }
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TMPDIR: sandboxTemp,
      TMP: sandboxTemp,
      TEMP: sandboxTemp,
      COGSEED_NODE: process.execPath,
      COGSEED_PC_DIR: ctx.pcDir,
      COGSEED_WORKSPACE_ROOT: path.dirname(userRoot(ctx.userId)),
      ...(ctx.workspaceRoot ? { COGSEED_WORKSPACE_DIR: ctx.workspaceRoot } : {}),
      COGSEED_UID: ctx.userId,
      ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE || '1',
    };
    const sandboxRequested = osSandboxAvailable();
    if (!sandboxRequested && containsProtectedPathHint(ctx.userId, command)) {
      return formatError('E_RUNTIME_COGNITION_PATH', 'shell command references CogSeed private cognition data');
    }
    if (process.platform === 'win32' && process.env.COGSEED_OS_SANDBOX === '1') {
      return formatError('E_RUNTIME_OS_SANDBOX_UNSUPPORTED', 'OS sandbox is not available on Windows; refusing to run bash unconfined');
    }
    const wrapped = sandboxRequested
      ? wrapBashForOsSandbox(command, {
        ...(ctx.workspaceRoot ? { workspaceRoot: ctx.workspaceRoot } : {}),
        writableRoots: ctx.writableRoots,
        protectedPaths: [
          ...runtimeProtectedRoots(ctx.userId),
          ...(ctx.workspaceRoot ? [path.join(ctx.workspaceRoot, '.git')] : []),
        ],
        tempRoots: canWrite ? [sandboxTemp] : [],
        allowAllWrites: ctx.toolPolicy.fileWrite === 'all',
      })
      : null;
    const preflight: (RuntimeToolResult & { approvalRequestId?: string }) | undefined = ctx.beforeAction
      ? await ctx.beforeAction('bash', { ...input, command, working_dir: cwd }, opts.signal)
      : formatError('E_ONTOLOGY_OPERATION_PRECONDITION_UNAVAILABLE', 'current host conditions unavailable');
    if (preflight && !preflight.approvalRequestId) return preflight;
    const run = async (): Promise<RuntimeToolResult> => {
      if (opts.signal?.aborted) return formatError('E_RUNTIME_ABORTED', 'action cancelled');
      try {
        const result = await runProcess(command, cwd, env, input.timeoutMs, wrapped ?? undefined, opts.signal, ctx, opts.onOutput);
        const unresolved = result.cleanup === 'pending' || result.cleanup === 'failed';
        let status = '';
        if (unresolved) status = `[E_RUNTIME_CLEANUP_PENDING] runtime bash ${result.reason}; cleanup is ${result.cleanup}; conflicting writes are blocked`
          + (result.cleanupReason === 'normal_exit_tree_unverified' ? `; windows-normal-exit-proof=${windowsNormalExitDiagnostic() || 'unknown'}` : '');
        else if (result.reason === 'cancelled') status = '[E_RUNTIME_ABORTED] runtime bash was cancelled; the process group is stopped';
        else if (result.reason === 'timeout') status = '[E_RUNTIME_TIMEOUT] runtime bash timed out; the process group is stopped';
        else if (result.reason === 'spawn_error') status = '[E_RUNTIME_TOOL_FAILED] runtime bash failed to spawn';
        const isError = !!status || result.exitCode !== 0;
        const output = formatProcessOutput(result.stdout!, result.stderr!, 'bash', isError);
        const completionNotice = result.cleanupReason === 'normal_exit_cim_snapshot'
          ? '[PROCESS_CAPABILITY] Windows normal completion: read-only CIM found no current root PID or discoverable live descendants; vanished intermediate ancestry is not reconstructed.' : '';
        return capRuntimeResult('bash', withSourceEvidence(command,
          { content: [status, completionNotice, output || (isError ? `shell exited with code ${result.exitCode}` : '')].filter(Boolean).join('\n'),
            ...(isError ? { isError: true } : {}) },
          { text: result.stdout!.preview,
            outputLimited: result.stdout!.previewTruncated || result.stdout!.fileTruncated || !!result.stdout!.saveError
              || result.stderr!.previewTruncated || result.stderr!.fileTruncated || !!result.stderr!.saveError }), opts);
      } catch (error) {
        return formatError((error as { code?: string }).code || 'E_RUNTIME_TOOL_FAILED', (error as Error).message);
      }
    };
    return preflight?.approvalRequestId
      ? runWithRuntimeActionApprovalGrant(ctx.actionApproval, preflight.approvalRequestId, run, opts.signal)
      : run();
  };

  // Low-risk reception commands are approved in the host preflight inside
  // execute(); ordinary low-risk commands retain their direct execution path.
  if (!risk.risky) return execute();
  return runWithRuntimeActionApproval(ctx.actionApproval, {
    action: 'bash',
    target: command,
    verbatimTarget: true,
    scope: `仅在工作目录 ${cwd} 中执行这一条命令`,
    auditTarget: 'Sensitive shell command',
    auditScope: `risk categories: ${risk.reasons.join(', ')}`,
    risk: risk.reasons.includes('destructive') || risk.reasons.includes('priv_esc') ? 'critical' : 'high',
    reasons: risk.reasons,
    execution: { command, cwd, timeoutMs: input.timeoutMs ?? null },
  }, execute, opts.signal);
}

export function formatRuntimeBashCommand(command: string): string {
  return escapeAttr(command);
}
