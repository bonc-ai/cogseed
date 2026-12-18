import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';

import { capToolResult, DEFAULT_INLINE_RESULT_TOKENS, type WrapOpts } from '../../../../util/tool-result-cap';
import { cogseedRuntimeRoot, cogseedRuntimeSessionToolResultsDir, userRoot } from '../../../../paths';
import { userSkillsDir } from '../../../../paths';
// Imported from the feature module rather than `model/core-agent/skill-registry`
// on purpose: this runs inside the isolated Runtime worker, and the registry's
// module graph reaches `#core-agent`, which must stay dynamic-import-only
// (PC/CLAUDE.md §Boundary). `skill_reverify` depends only on quality + paths.
import { isSkillTrustedForLoadDeep } from '../../../skill_reverify';
import { normalizeRuntimePath } from './permissions';
import { isPathAllowed } from '../../../../util/path-sandbox';
import { captureSkillTree } from '../../../skills/snapshot-service';
import { verifySkillRuntimeSnapshot } from '../../../skills/runtime-snapshot-service';
import { executionPin, resolveSkillExecutionSource, SkillVersionUnavailable } from '../../../skills/execution-source';
import { isContentDisabled } from '../../../marketplace/installed-version';
import { recordHubContentUsage } from '../../../marketplace/usage-event';
import type { RuntimeToolCallContext, RuntimeToolResult, RuntimeToolResultOptions } from './file-tools';
import { runWithRuntimeActionApproval } from './action-approval';
import { wrapProcessForOsSandbox } from './os-sandbox';
import { runtimeProtectedRoots } from './protected-paths';
import { killProcessTree, verifyProcessTreeStopped, normalProcessExitProof, verifyWindowsNormalExit } from '../../../../util/process-tree';
import { observeProcess, type ProcessSettlement } from '../../../../util/process-lifecycle';
import { randomUUID } from 'node:crypto';
import { beginExecutionCleanup } from '../execution-isolation';
import { formatProcessOutput } from '../../../../util/process-output';
import { createReadInputProof } from '../../../../util/read-input-proof';

function formatError(code: string, message: string): RuntimeToolResult {
  return { content: `[${code}] ${message}`, isError: true };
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

async function runProcess(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number | undefined,
  wrapped: { file: string; args: string[] } | null,
  signal: AbortSignal | null | undefined,
  ctx: RuntimeToolCallContext,
  beforeSpawn: () => Promise<RuntimeToolResult | (() => void) | undefined>,
): Promise<ProcessSettlement> {
  const id = randomUUID();
  const lease = beginExecutionCleanup(ctx.userId, {
    executionId: `${ctx.runtimeSessionId}:${id}`, callId: `skill:${id}`,
    workspaceRoot: ctx.workspaceRoot || cwd, cleanup: 'pending', reason: 'running',
  });
  await lease.ready;
  if (signal?.aborted) {
    await lease.finish('not_needed', 'not_started');
    throw Object.assign(new Error('action cancelled before spawn'), { code: 'E_RUNTIME_ABORTED' });
  }
  let child: ReturnType<typeof spawn>;
  try {
    // The cleanup lease may await durable I/O. Re-derive original host scope
    // after it is ready, immediately before the one physical spawn path.
    const denied = await beforeSpawn();
    if (denied && typeof denied !== 'function') {
      if (denied.content.startsWith('[E_RUNTIME_SKILL_VERSION_UNAVAILABLE]')) throw new SkillVersionUnavailable();
      throw Object.assign(new Error(denied.content), { code: 'E_RUNTIME_SKILL_SOURCE_UNAVAILABLE' });
    }
    if (typeof denied === 'function') denied();
    if (signal?.aborted) throw Object.assign(new Error('action cancelled before spawn'), { code: 'E_RUNTIME_ABORTED' });
    child = spawn(wrapped?.file ?? process.execPath, wrapped?.args ?? args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // POSIX: own process group so a cancellation also stops descendants.
      detached: process.platform !== 'win32',
    });
  } catch (error) {
    await lease.finish('not_needed', 'spawn_error');
    throw error;
  }
  const treeUtility = new AbortController();
  let settlement: ProcessSettlement;
  try {
    settlement = await observeProcess({
      child: child as never, signal, timeoutMs,
      terminate: (sig) => killProcessTree(child, sig, { signal: treeUtility.signal }),
      verifyStopped: async () => verifyProcessTreeStopped(child),
      normalExitProof: normalProcessExitProof(),
      normalProofTimeoutMs: 10_000,
      verifyNormalExit: () => verifyWindowsNormalExit(child, { signal: treeUtility.signal }),
      output: { directory: cogseedRuntimeSessionToolResultsDir(ctx.userId, ctx.runtimeSessionId),
        allowedRoot: cogseedRuntimeRoot(ctx.userId), toolName: 'run_skill' },
    });
  } finally { treeUtility.abort(); }
  await lease.finish(settlement.cleanup, settlement.reason);
  return settlement;
}

function validateSkillToken(value: unknown, label: string): string {
  const text = String(value ?? '').trim();
  if (!text || /[\\/]/.test(text) || text === '.' || text === '..') {
    throw Object.assign(new Error(`invalid ${label}`), { code: 'E_RUNTIME_INVALID_ID' });
  }
  return text;
}

function skillSandboxAvailable(): boolean {
  if (process.platform === 'darwin') return fs.existsSync('/usr/bin/sandbox-exec');
  if (process.platform === 'linux') return process.env.COGSEED_OS_SANDBOX === '1'
    || ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'].some(candidate => fs.existsSync(candidate));
  return false;
}

export async function runRuntimeSkillTool(
  input: { skill_id?: string; script?: string; args?: string[]; cwd?: string; agent_id?: string },
  ctx: RuntimeToolCallContext,
  opts: RuntimeToolResultOptions,
): Promise<RuntimeToolResult> {
  if (ctx.toolPolicy.skillRun !== 'allowlisted_skills') {
    return formatError('E_RUNTIME_PERMISSION_DENIED', 'runtime skill execution is not enabled by policy');
  }
  try {
    const skillId = validateSkillToken(input.skill_id, 'skill_id');
    if (!(ctx.allowedSkillIds ?? []).includes(skillId)) {
      return formatError('E_RUNTIME_PERMISSION_DENIED', 'runtime skill is outside the persisted Agent allowlist');
    }
    const pin = executionPin(skillId, ctx.skillVersionPins);
    if (!pin && isContentDisabled(ctx.userId, skillId)) {
      return formatError('E_RUNTIME_SKILL_DISABLED', `Hub skill "${skillId}" is disabled for new use`);
    }
    let pinnedSkillDir: string | undefined;
    if (skillId.startsWith('ws-')) {
      const name = skillId.slice(3);
      if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name) || !ctx.workspaceRoot) {
        return formatError('E_RUNTIME_SKILL_WITHHELD', `workspace skill "${skillId}" is unavailable`);
      }
      const candidates = [
        path.join(ctx.workspaceRoot, '.cogseed', 'skills', name),
        path.join(ctx.workspaceRoot, '.claude', 'skills', name),
      ];
      for (const candidate of candidates) {
        try {
          if (!isPathAllowed(candidate, [ctx.workspaceRoot])) continue;
          if (!fs.statSync(candidate).isDirectory()) continue;
          if (!fs.statSync(path.join(candidate, 'SKILL.md')).isFile()) continue;
          pinnedSkillDir = candidate;
          break;
        } catch {
          // Try the other workspace skill root.
        }
      }
      if (!pinnedSkillDir) {
        return formatError('E_RUNTIME_SKILL_WITHHELD', `workspace skill "${skillId}" was not found in this workspace`);
      }
    }
    let resolved: ReturnType<typeof resolveSkillExecutionSource>;
    try {
      resolved = resolveSkillExecutionSource(ctx.userId, skillId, pin);
    } catch (error) {
      if (error instanceof SkillVersionUnavailable && error.hubCopy && pin) {
        recordHubContentUsage({
          userId: ctx.userId, contentId: skillId, pinnedVersion: pin.version,
          result: 'failure', reason: 'content_unavailable',
        });
      }
      throw error;
    }
    const { source, assertCurrent } = resolved;
    if (pin) {
      if (source.kind === 'hub') {
        pinnedSkillDir = source.directory;
      } else if (source.kind === 'snapshot') {
        pinnedSkillDir = await verifySkillRuntimeSnapshot(ctx.userId, skillId, source.revisionId, pin.manifestHash);
        if (!pinnedSkillDir) throw new SkillVersionUnavailable();
      } else {
        // Compatibility for task records created during the short manifest-only
        // pin window: they remain safe (never switch silently), but cannot run
        // after the live tree changes because no immutable revision was named.
        try {
          const current = await captureSkillTree(path.join(userSkillsDir(ctx.userId), skillId));
          if (current.manifestHash !== pin.manifestHash) {
            return formatError('E_RUNTIME_SKILL_VERSION_CHANGED', `skill "${skillId}" no longer matches frozen version ${pin.version}`);
          }
        } catch {
          return formatError('E_RUNTIME_SKILL_VERSION_CHANGED', `frozen skill "${skillId}" is unavailable`);
        }
      }
    }
    const script = validateSkillToken(input.script, 'script');
    // Security-receipt check before spawning. The Runtime worker reaches
    // `run-skill.cjs` directly, so without this a skill withheld from the
    // prompt path would still execute here. Only `blocked` stops the run —
    // `risk` / `unknown` proceed, and a thrown check proceeds too, matching the
    // deliberately fail-open load path (a scanner hiccup must not make a
    // working skill unrunnable).
    //
    // Takes `skill_id` verbatim: this tool's contract is an id, not a display
    // name, so there is no name-resolution hole to close as there is for the
    // free-form bash command path.
    if (!pinnedSkillDir) {
      try {
        const trust = await isSkillTrustedForLoadDeep(ctx.userId, skillId);
        if (!trust.trusted) {
          return formatError(
            'E_RUNTIME_SKILL_WITHHELD',
            `skill "${skillId}" failed security verification (its files changed since it was checked, or the rules were updated) and cannot run`,
          );
        }
      } catch {
        // Verification infrastructure failure is not evidence of tampering.
      }
    }
    const cwd = typeof input.cwd === 'string' && input.cwd.trim()
      ? normalizeRuntimePath(input.cwd, ctx.allowedRoots)
      : (ctx.workspaceRoot || ctx.allowedRoots[0] || process.cwd());
    const args = Array.isArray(input.args) ? input.args.map((arg) => String(arg)) : [];
    const canWrite = ctx.toolPolicy.fileWrite === 'all' || ctx.toolPolicy.fileWrite === 'explicit_writable_roots';
    const skillTemp = canWrite
      ? path.join(ctx.workspaceRoot || ctx.writableRoots[0] || cwd, '.cogseed-tmp')
      : (process.env.TMPDIR || '/tmp');
    if (canWrite) {
      try { fs.mkdirSync(skillTemp, { recursive: true }); } catch { /* skill temp is best effort */ }
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TMPDIR: skillTemp,
      TMP: skillTemp,
      TEMP: skillTemp,
      COGSEED_PC_DIR: ctx.pcDir,
      COGSEED_WORKSPACE_ROOT: path.dirname(userRoot(ctx.userId)),
      ...(ctx.workspaceRoot ? { COGSEED_WORKSPACE_DIR: ctx.workspaceRoot } : {}),
      COGSEED_UID: ctx.userId,
      ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE || '1',
      ...(pinnedSkillDir ? { COGSEED_RUN_SKILL_DIR: pinnedSkillDir } : {}),
      ...(input.agent_id ? { COGSEED_AGENT_ID: String(input.agent_id) } : {}),
    };
    const runSkillPath = path.join(ctx.pcDir, 'bin', 'run-skill.cjs');
    const execute = async (): Promise<RuntimeToolResult> => {
      try {
        // Approval may take time; an unpinned invocation is still a new use at spawn.
        if (!pin && isContentDisabled(ctx.userId, skillId)) {
          return formatError('E_RUNTIME_SKILL_DISABLED', `Hub skill "${skillId}" is disabled for new use`);
        }
        if (opts.signal?.aborted) return formatError('E_RUNTIME_ABORTED', 'action cancelled');
        const skillArgs = [runSkillPath, skillId, script, '--', ...args];
        const sandboxed = skillSandboxAvailable()
          ? wrapProcessForOsSandbox(process.execPath, skillArgs, {
            ...(ctx.workspaceRoot ? { workspaceRoot: ctx.workspaceRoot } : {}),
            writableRoots: ctx.writableRoots,
            protectedPaths: runtimeProtectedRoots(ctx.userId),
            tempRoots: canWrite ? [skillTemp] : [],
            allowAllWrites: ctx.toolPolicy.fileWrite === 'all',
          })
          : null;
        const result = await runProcess(skillArgs, cwd, env, undefined, sandboxed, opts.signal, ctx,
          async () => {
            const denied = ctx.beforeAction ? await ctx.beforeAction('run_skill', input as Record<string, unknown>, opts.signal)
              : formatError('E_ONTOLOGY_OPERATION_PRECONDITION_UNAVAILABLE', 'current host conditions unavailable');
            if (denied) return denied;
            if (pin && source.kind !== 'hub') {
              // Approval and cleanup I/O may have waited since the first tree
              // check. Observe the actual frozen tree before rereading it and
              // retain its input proof across the final async capture.
              const proof = createReadInputProof();
              const tree = await captureSkillTree(pinnedSkillDir || path.join(userSkillsDir(ctx.userId), skillId), proof);
              if (tree.manifestHash !== pin.manifestHash)
                return formatError('E_RUNTIME_SKILL_VERSION_CHANGED', 'skill snapshot changed before execution');
              return () => { assertCurrent(); proof.assertCurrent(); };
            }
            return assertCurrent;
          });
        // ── `hub_content_used` 的采集边界（specs/010 FR-061～FR-066）──────────
        // 这里是**真实使用尝试**真正产生结果的地方：脚本已经跑过了。
        // **不是** UI 点击、不是查看详情、不是安装动作——那些都不产生事件。
        // `version` 取本次使用 pin 固定的版本；无 pin 时采集侧自行跳过。
        // 采集不抛错、不影响本次使用的返回值。
        const usageResult = result.reason === 'exit' && result.exitCode === 0 && (result.cleanup === 'not_needed' || result.cleanup === 'confirmed') ? 'success' : 'failure';
        recordHubContentUsage({
          userId: ctx.userId,
          contentId: skillId,
          pinnedVersion: pin?.version ?? '',
          result: usageResult,
          ...(usageResult === 'failure' ? { reason: 'internal_error' as const } : {}),
        });
        const unresolved = result.cleanup === 'pending' || result.cleanup === 'failed';
        let status = '';
        if (unresolved) status = `[E_RUNTIME_CLEANUP_PENDING] runtime run_skill ${result.reason}; cleanup is ${result.cleanup}; conflicting writes are blocked`;
        else if (result.reason === 'cancelled') status = '[E_RUNTIME_ABORTED] runtime run_skill was cancelled; the process group is stopped';
        else if (result.reason === 'timeout') status = '[E_RUNTIME_TIMEOUT] runtime run_skill timed out; the process group is stopped';
        else if (result.reason === 'spawn_error') status = '[E_RUNTIME_TOOL_FAILED] runtime run_skill failed to spawn';
        const isError = !!status || result.exitCode !== 0;
        const output = formatProcessOutput(result.stdout!, result.stderr!, 'run_skill', isError);
        const completionNotice = result.cleanupReason === 'normal_exit_cim_snapshot'
          ? '[PROCESS_CAPABILITY] Windows normal completion: read-only CIM found no current root PID or discoverable live descendants; vanished intermediate ancestry is not reconstructed.' : '';
        return capRuntimeResult('run_skill', { content: [status, completionNotice, output || (isError ? `run-skill exited with code ${result.exitCode}` : '')].filter(Boolean).join('\n'),
          ...(isError ? { isError: true } : {}) }, opts);
      } catch (error) {
        return formatError((error as { code?: string }).code || 'E_RUNTIME_TOOL_FAILED', (error as Error).message);
      }
    };

    return await runWithRuntimeActionApproval(ctx.actionApproval, {
      action: 'run_skill',
      target: `${skillId} / ${script}`,
      scope: `仅运行该 Skill 脚本，工作目录：${cwd}`,
      auditTarget: `Skill script: ${skillId}/${script}`,
      auditScope: `argument count: ${args.length}`,
      risk: 'high',
      reasons: ['local_skill_execution'],
      execution: { skill_id: skillId, script, args, cwd, agent_id: input.agent_id || null },
    }, execute, opts.signal);
  } catch (err) {
    return formatError((err as { code?: string }).code || 'E_RUNTIME_TOOL_FAILED', (err as Error).message);
  }
}
