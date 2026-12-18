/**
 * EduSeed BOT 的模型写工具（`edu_write` 宿主工具）实现。
 *
 * 链路：模型调用 edu_write → 宿主校验（身份/角色/策略）→ 弹统一确认卡
 * （action_approval，用户明确批准）→ 签发一次性批准文件 → 调 plugin runtime
 * （runtime 再次校验并消费批准文件）→ 回执 + 执行审计。
 *
 * 读命令由同模块的 edu_read 宿主工具承载：BOT 的个人助手会话默认禁用 bash / run_skill
 * （scoped workspace），只注入技能模型无法执行；edu_read 直接调同一套 runtime 读命令。
 * 写命令即使模型走 bash/run_skill 也绕不过：runtime 缺批准文件直接 CONFIRM_REQUIRED。
 */
import type { AgentTool } from '#core-agent';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { EDUSEED_PACKAGE } from '../../shared/eduseed-bot-contract';
import { recordActionApprovalExecution, requestActionApproval } from './action_approval';
import { admitEduSeedBot } from './eduseed_bot';
import { eduSeedError } from './eduseed_bot_lifecycle';
import {
  eduSeedWriteNeedsApproval, eduSeedWriteRoleAllowed, findEduSeedWritePolicy,
  issueEduSeedWriteApproval, readEduSeedCommandPolicy, removeEduSeedWriteApproval,
} from './eduseed_write_gate';
import { invokePluginRuntime } from './plugin_ui';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { isPathAllowed } from '../util/path-sandbox';
import { createLogger } from '../logger';

const log = createLogger('eduseed-bot');
const APPROVAL_FILE_TTL_MS = 2 * 60_000;

export interface EduSeedWriteToolContext {
  runtimeSessionId: string;
  runtimeRequestId: string;
  actor: string;
  signal?: AbortSignal | null;
}

export type EduSeedWriteToolOutcome =
  | { ok: true; command: string; result: Record<string, unknown> }
  | { ok: false; command?: string; error: { code: string; message: string }; result?: Record<string, unknown> };

function fail(code: string, message: string, command?: string, result?: Record<string, unknown>): EduSeedWriteToolOutcome {
  return { ok: false, ...(command ? { command } : {}), error: { code, message }, ...(result ? { result } : {}) };
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
}

function shortText(value: unknown, max = 400): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 执行一次经用户确认的 EduSeed 写命令。
 * 任何失败都返回结构化结果（不抛出），由 host-tool-router 转成工具结果给模型。
 */
export async function runEduSeedWriteTool(
  userId: string,
  agentId: string,
  input: unknown,
  context: EduSeedWriteToolContext,
): Promise<EduSeedWriteToolOutcome> {
  if (!agentId) return fail('INVALID_AGENT', 'EduSeed write tool requires the EduSeed BOT identity.');
  if (!isPlainObject(input)) return fail('INVALID_INPUT', 'edu_write expects { command, args }.');
  const command = typeof input.command === 'string' ? input.command.trim() : '';
  const rawArgs = input.args;
  const args = isPlainObject(rawArgs) ? rawArgs : null;
  if (!command || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(command) || !args) {
    return fail('INVALID_INPUT', 'edu_write requires a valid command name and an object args payload.', command || undefined);
  }

  let approvalId: string | undefined;
  try {
    const account = captureSessionAccountGuard(userId);
    account();
    const admitted = admitEduSeedBot(userId, agentId);
    const policy = readEduSeedCommandPolicy(userId);
    if (!policy) throw eduSeedError('WRITE_POLICY_MISSING', '当前 EduSeed 插件版本不支持写操作确认，请更新插件。');
    const entry = findEduSeedWritePolicy(policy, command);
    if (!entry) throw eduSeedError('NOT_WRITE_COMMAND', `命令 ${command} 不在写操作策略内（读命令请走技能）。`);
    if (!eduSeedWriteNeedsApproval(entry, args)) {
      throw eduSeedError('APPLY_REQUIRED', `${command} 需要以 mode=apply 执行并经用户确认；preview 请走技能。`);
    }
    if (!eduSeedWriteRoleAllowed(entry, admitted.role)) {
      throw eduSeedError('ROLE_DENIED', `当前课程角色（${admitted.role}）不能执行 ${command}。`);
    }

    const argsSummary = shortText(JSON.stringify(args), 1800);
    const fingerprint = createHash('sha256').update(canonical({
      userId, agentId, command, args,
      personId: admitted.personId, role: admitted.role,
      serverUrl: admitted.serverUrl, courseId: admitted.courseId ?? '',
    })).digest('hex');
    const decision = await requestActionApproval({
      userId,
      runtimeSessionId: context.runtimeSessionId,
      runtimeRequestId: context.runtimeRequestId,
      actor: context.actor || 'EduSeed BOT',
      action: 'edu_write',
      target: `EduSeed 写操作：${command}；参数：${argsSummary}`,
      scope: `以${admitted.role === 'teacher' ? '教师' : '学生'}身份（${admitted.personId}）写入 EduSeed${admitted.courseId ? `，课程 ${admitted.courseId}` : ''}；仅本次执行。`,
      auditTarget: shortText(`eduseed write ${command}`, 300),
      auditScope: shortText(`eduseed role=${admitted.role}`, 300),
      risk: 'high',
      reasons: ['edu_seed_write'],
      fingerprint,
      signal: context.signal,
    });
    if (!('requestId' in decision)) {
      return fail(decision.code, '用户未批准该写操作；未执行。', command);
    }
    approvalId = decision.requestId;
    await recordActionApprovalExecution({
      userId, runtimeSessionId: context.runtimeSessionId, runtimeRequestId: context.runtimeRequestId,
      requestId: approvalId, phase: 'started',
    });

    // 确认期间账号/身份/策略可能变化：执行前重新推导并逐项比对。
    account();
    const current = admitEduSeedBot(userId, agentId);
    if (!isDeepStrictEqual(current, admitted)) {
      throw eduSeedError('AUTH_CHANGED', 'The course account or its authorization changed.');
    }
    const currentEntry = findEduSeedWritePolicy(readEduSeedCommandPolicy(userId), command);
    if (!currentEntry || !eduSeedWriteNeedsApproval(currentEntry, args)) {
      throw eduSeedError('WRITE_POLICY_CHANGED', 'EduSeed 写操作策略在确认期间发生了变化，请重试。');
    }

    const issued = issueEduSeedWriteApproval(userId, {
      command, args, approvalId, ttlMs: APPROVAL_FILE_TTL_MS,
    });
    let reply;
    try {
      reply = await invokePluginRuntime(userId, EDUSEED_PACKAGE, 'runtime', {
        skill: admitted.role === 'teacher' ? 'eduseed-teacher-publish' : 'eduseed-student-submit',
        command,
        args,
      }, {
        writeApprovalFile: issued.file,
        allowPolicyCommands: true,
        assertAuthority(method, role, personId, serverUrl) {
          account();
          if (method !== 'oauth' || role !== admitted.role || personId !== admitted.personId
            || serverUrl !== admitted.serverUrl) {
            throw eduSeedError('AUTH_CHANGED', 'The course account or its authorization changed.');
          }
        },
      });
    } finally {
      removeEduSeedWriteApproval(issued.file);
    }

    const resultValue = isPlainObject(reply.result) ? reply.result : undefined;
    const platformError = isPlainObject(resultValue?.error) ? resultValue.error : undefined;
    const ok = reply.ok && resultValue?.ok === true;
    if (!ok) {
      const code = String(platformError?.code || reply.error || 'PLATFORM_FAILED').slice(0, 80);
      const message = String(platformError?.message || reply.error || 'EduSeed 写操作未完成').slice(0, 400);
      await recordActionApprovalExecution({
        userId, runtimeSessionId: context.runtimeSessionId, runtimeRequestId: context.runtimeRequestId,
        requestId: approvalId, phase: 'failed', resultCode: code,
      });
      log.warn('edu write tool failed', { command, code });
      return fail(code, message, command, resultValue);
    }
    await recordActionApprovalExecution({
      userId, runtimeSessionId: context.runtimeSessionId, runtimeRequestId: context.runtimeRequestId,
      requestId: approvalId, phase: 'succeeded',
    });
    log.info('edu write tool completed', { command });
    return { ok: true, command, result: resultValue as Record<string, unknown> };
  } catch (cause) {
    const error = cause as { code?: unknown; message?: unknown };
    const code = typeof error.code === 'string' ? error.code : 'EDUSEED_WRITE_FAILED';
    const message = shortText(typeof error.message === 'string' ? error.message : cause, 400);
    if (approvalId) {
      await recordActionApprovalExecution({
        userId, runtimeSessionId: context.runtimeSessionId, runtimeRequestId: context.runtimeRequestId,
        requestId: approvalId, phase: 'failed', resultCode: code.slice(0, 80),
      }).catch(() => { /* audit failure must not mask the tool error */ });
    }
    log.warn('edu write tool rejected', { command, code });
    return fail(code, message, command);
  }
}


export interface EduSeedChatWriteToolInput {
  userId: string;
  agentId: string;
  runtimeSessionId: string;
  runtimeRequestId: string;
  actor?: string;
}

/**
 * core-agent 对话路径的 edu_write 工具（extraTools）。
 *
 * 助理/个人 BOT 的对话走 core-agent（不是 cogseed_runtime worker），所以除了
 * worker 的 catalog 入口外，还必须在真实对话回合里挂上同名工具。两者都调用
 * 同一个 runEduSeedWriteTool 实现：统一确认卡 + 一次性批准文件 + 审计。
 */
export function buildEduSeedChatWriteTool(input: EduSeedChatWriteToolInput): AgentTool {
  return {
    name: 'edu_write',
    description: [
      'Execute one EduSeed write command as the current course identity (submit project/review, publish challenge, claim challenge, notify, class/seat changes...).',
      'The host shows a confirmation card with the exact command and arguments and issues a one-time approval only after the user approves.',
      'Never pass write commands to bash or run_skill: without an approval the runtime refuses them with CONFIRM_REQUIRED.',
      'Read commands continue through the EduSeed skills plus run_skill.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Write command name from the installed EduSeed command policy (e.g. submit-project, publish-challenge, submit-review).' },
        args: { type: 'object', description: 'Exact command payload, identical to the runtime command args. Shown on the confirmation card and bound into the approval.', additionalProperties: true },
      },
      required: ['command', 'args'],
      additionalProperties: false,
    },
    async execute(raw) {
      const outcome = await runEduSeedWriteTool(input.userId, input.agentId, raw, {
        runtimeSessionId: input.runtimeSessionId,
        runtimeRequestId: input.runtimeRequestId,
        actor: input.actor || 'EduSeed BOT',
      });
      return { content: JSON.stringify(outcome), ...(outcome.ok ? {} : { isError: true }) };
    },
  };
}


/** 会向本地 workdir 写文件/读文件的命令：必须把 workdir 限定在当前助手工作空间内。 */
const FILE_WORKDIR_COMMANDS = new Set([
  'check-deliverables', 'prepare-submission',
  'download-course-materials', 'download-challenge-materials',
  'export-challenge-pack', 'export-dashboard',
]);

export interface EduSeedReadToolContext extends EduSeedWriteToolContext {
  workspaceRoot?: string;
}

/** 供 edu_read 工具使用：执行不需要用户确认的读命令（含 when=apply 的 preview）。 */
export async function runEduSeedReadTool(
  userId: string,
  agentId: string,
  input: unknown,
  context: EduSeedReadToolContext,
): Promise<EduSeedWriteToolOutcome> {
  if (!agentId) return fail('INVALID_AGENT', 'EduSeed read tool requires the EduSeed BOT identity.');
  if (!isPlainObject(input)) return fail('INVALID_INPUT', 'edu_read expects { command, args }.');
  const command = typeof input.command === 'string' ? input.command.trim() : '';
  const args = isPlainObject(input.args) ? input.args : null;
  if (!command || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(command) || !args) {
    return fail('INVALID_INPUT', 'edu_read requires a valid command name and an object args payload.', command || undefined);
  }
  try {
    const account = captureSessionAccountGuard(userId);
    account();
    const admitted = admitEduSeedBot(userId, agentId);
    const policy = readEduSeedCommandPolicy(userId);
    if (!policy) throw eduSeedError('PLUGIN_OUTDATED', '当前 EduSeed 插件版本不支持命令策略，请更新插件。');
    const writeEntry = findEduSeedWritePolicy(policy, command);
    if (writeEntry && eduSeedWriteNeedsApproval(writeEntry, args)) {
      throw eduSeedError('USE_EDU_WRITE', '该命令是需要用户确认的写操作，请改用 edu_write 工具。');
    }
    if (FILE_WORKDIR_COMMANDS.has(command)) {
      const workdir = typeof args.workdir === 'string' ? args.workdir.trim() : '';
      if (!workdir) throw eduSeedError('WORKDIR_REQUIRED', '该命令需要 workdir，且必须位于当前助手工作空间内。');
      if (!context.workspaceRoot || !isPathAllowed(workdir, [context.workspaceRoot])) {
        throw eduSeedError('SCOPE_DENIED', 'workdir 必须位于当前助手工作空间内。');
      }
    }
    const reply = await invokePluginRuntime(userId, EDUSEED_PACKAGE, 'runtime', {
      skill: admitted.role === 'teacher' || admitted.role === 'admin'
        ? 'eduseed-teacher-publish' : 'eduseed-student-submit',
      command,
      args,
    }, {
      allowUnlistedReadCommands: true,
      assertAuthority(method, role, personId, serverUrl) {
        account();
        if (method !== 'oauth' || role !== admitted.role || personId !== admitted.personId
          || serverUrl !== admitted.serverUrl) {
          throw eduSeedError('AUTH_CHANGED', 'The course account or its authorization changed.');
        }
      },
    });
    const resultValue = isPlainObject(reply.result) ? reply.result : undefined;
    const platformError = isPlainObject(resultValue?.error) ? resultValue.error : undefined;
    const ok = reply.ok && resultValue?.ok === true;
    if (!ok) {
      const code = String(platformError?.code || reply.error || 'PLATFORM_FAILED').slice(0, 80);
      const message = String(platformError?.message || reply.error || 'EduSeed read did not complete.').slice(0, 400);
      return fail(code, message, command, resultValue);
    }
    return { ok: true, command, result: resultValue as Record<string, unknown> };
  } catch (cause) {
    const error = cause as { code?: unknown; message?: unknown };
    const code = typeof error.code === 'string' ? error.code : 'EDUSEED_READ_FAILED';
    const message = shortText(typeof error.message === 'string' ? error.message : cause, 400);
    log.warn('edu read tool failed', { command, code });
    return fail(code, message, command);
  }
}

export interface EduSeedChatReadToolInput {
  userId: string;
  agentId: string;
  runtimeSessionId: string;
  runtimeRequestId: string;
  actor?: string;
  workspaceRoot?: string;
}

/** core-agent 对话路径的 edu_read 工具（extraTools）；用于 BOT 禁用 bash/run_skill 的会话。 */
export function buildEduSeedChatReadTool(input: EduSeedChatReadToolInput): AgentTool {
  return {
    name: 'edu_read',
    description: [
      'Read data from EduSeed as the current course identity: challenges, challenge content/materials, submissions, evaluations, dashboard, class/seat rosters, admin overviews and other read commands.',
      'Use this instead of bash/run_skill when the host provides it (the education BOT chat blocks shell and skill execution).',
      'Commands that require user confirmation are refused here: use edu_write for those, never try to read-write them through this tool.',
      'For commands that read/write local files, pass a workdir inside the current assistant workspace.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Read command name from the EduSeed runtime (e.g. list-challenges, get-challenge, list-my-submissions, get-evaluation, get-dashboard, get-task, class-list).' },
        args: { type: 'object', description: 'Command payload (e.g. { challengeId }, { workdir, requiredDeliverables }).', additionalProperties: true },
      },
      required: ['command', 'args'],
      additionalProperties: false,
    },
    async execute(raw) {
      const outcome = await runEduSeedReadTool(input.userId, input.agentId, raw, {
        runtimeSessionId: input.runtimeSessionId,
        runtimeRequestId: input.runtimeRequestId,
        actor: input.actor || 'EduSeed BOT',
        ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      });
      return { content: JSON.stringify(outcome), ...(outcome.ok ? {} : { isError: true }) };
    },
  };
}
