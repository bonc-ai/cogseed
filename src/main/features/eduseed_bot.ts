import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import {
  EDUSEED_PACKAGE, eduSeedRead, eduSeedReadResult, eduSeedWrite, eduSeedWriteResult,
  type EduSeedRead, type EduSeedStatus, type EduSeedWrite,
} from '../../shared/eduseed-bot-contract';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { invokePluginRuntime } from './plugin_ui';
import { hubSessionGeneration } from './hub_account/tokens';
import { eduSeedError, readEduSeedContext } from './eduseed_bot_lifecycle';
import { eduSeedWriteNeedsApproval, findEduSeedWritePolicy, issueEduSeedWriteApproval, readEduSeedCommandPolicy, removeEduSeedWriteApproval } from './eduseed_write_gate';

const PREVIEW_LIFETIME_MS = 5 * 60 * 1000;
const MAX_PENDING_WRITES = 64;
type Action = EduSeedRead['action'] | EduSeedWrite['action'];

export function readEduSeedBot(userId: string): EduSeedStatus {
  return readEduSeedContext(userId).status;
}

/** 教育 BOT 基础准入：插件启用、账号已连、学生/教师角色、BOT 绑定且就绪。
 *  不涉及具体动作的角色裁剪；调用方（面板契约/模型写工具）在此之上再校验命令角色。 */
export function admitEduSeedBot(userId: string, botId: string) {
  const { entry, status, personId } = readEduSeedContext(userId);
  if (!status.enabled) throw eduSeedError('PLUGIN_UNAVAILABLE', 'EduSeed is missing or disabled.');
  const role = status.role;
  if (!status.hubSignedIn || !personId) throw eduSeedError('AUTH_REQUIRED', 'Connect your EduSeed account first.');
  // 角色为 null 不只代表“没授权”：管理员账号的平台绑定 role='admin' 时，
  // eduSeedRole 解析失败会让这里一直是 null，用户只会看到“先连接”的误导文案。
  // 教育 BOT 本期只支持学生/教师，明确告诉用户该走桌面端。
  if (!role) throw eduSeedError('ROLE_UNSUPPORTED', '当前教育账号没有可用的课程角色（学生/教师/管理员）。');
  if (!entry || entry.id !== botId || status.bot?.state !== 'ready') {
    throw eduSeedError('BOT_REQUIRED', 'Open the EduSeed BOT connected to the current account first.');
  }
  return {
    botId, revision: entry.revision, role, personId, serverUrl: status.platformUrl, courseId: status.courseId,
    hubGeneration: hubSessionGeneration(userId),
  };
}

function admitAction(userId: string, botId: string, action: Action) {
  const admitted = admitEduSeedBot(userId, botId);
  const teacherAction = ['get-dashboard', 'publish-challenge', 'submit-review'].includes(action);
  const studentAction = ['list-my-submissions', 'get-evaluation', 'submit-project'].includes(action);
  if ((teacherAction && admitted.role !== 'teacher') || (studentAction && admitted.role !== 'student'))
    throw eduSeedError('ROLE_DENIED', 'This action is unavailable for the current course role.');
  return admitted;
}

type Admission = ReturnType<typeof admitAction>;
type Confirmation = { userId: string; authorized: Admission; action: EduSeedWrite; until: number; account: () => void };
const confirmations = new Map<string, Confirmation>();

export function prepareEduSeedWrite(userId: string, input: unknown, botId: string) {
  const account = captureSessionAccountGuard(userId);
  account();
  const action = eduSeedWrite.parse(input);
  const authorized = admitAction(userId, botId, action.action);
  const now = Date.now();
  for (const [id, item] of confirmations) if (item.until <= now) confirmations.delete(id);
  if (confirmations.size >= MAX_PENDING_WRITES)
    throw eduSeedError('CONFIRMATION_BUSY', 'Too many pending course operations.');
  const token = randomUUID();
  confirmations.set(token, { userId, action, authorized, until: now + PREVIEW_LIFETIME_MS, account });
  const { action: name, ...parameters } = action;
  return { token, action: name, input: parameters };
}

async function invokeCourseAction(userId: string, action: EduSeedRead | EduSeedWrite, authorized: Admission, account: () => void, writeConfirmed = false) {
  const { action: command, ...args } = action;
  const check = () => {
    account();
    if (!isDeepStrictEqual(admitAction(userId, authorized.botId, command), authorized))
      throw eduSeedError('AUTH_CHANGED', 'The course account or its authorization changed.');
  };
  check();
  const skill = authorized.role === 'teacher' ? 'eduseed-teacher-publish' : 'eduseed-student-submit';
  const writeArgs = action.action === 'submit-review'
    ? { evaluatorType: 'teacher', submissionId: action.submissionId, submissionRecordId: action.submissionRecordId,
        action: action.decision, score: action.score, feedback: action.feedback }
    : args;
  // 0.7.11 写门：面板的“预览→确认”本身就是用户确认，这里签发一次性批准文件；
  // 运行时会校验并消费。写命令缺少策略时 fail-closed，不允许无门执行。
  const policy = readEduSeedCommandPolicy(userId);
  const writeEntry = findEduSeedWritePolicy(policy, command);
  if (!writeEntry && writeConfirmed) throw eduSeedError('WRITE_POLICY_MISSING', '当前 EduSeed 插件版本不支持写操作确认，请更新插件。');
  if (writeEntry && !writeConfirmed) throw eduSeedError('CONFIRMATION_REQUIRED', 'Write operations require confirmation.');
  if (writeEntry && !eduSeedWriteNeedsApproval(writeEntry, writeArgs)) {
    // when=apply 的命令（目前面板不使用）在 preview 模式不需要批准文件。
  }
  const approval = writeEntry ? issueEduSeedWriteApproval(userId, { command, args: writeArgs, ttlMs: 5 * 60_000 }) : undefined;
  let reply;
  try {
    reply = await invokePluginRuntime(userId, EDUSEED_PACKAGE, 'runtime', { skill, command, args: writeArgs }, {
      ...(approval ? { writeApprovalFile: approval.file } : {}),
      assertAuthority(method, role, personId, serverUrl) {
        check();
        if (method !== 'oauth' || role !== authorized.role || personId !== authorized.personId || serverUrl !== authorized.serverUrl)
          throw eduSeedError('AUTH_CHANGED', 'The course account or its authorization changed.');
      },
    });
  } finally {
    removeEduSeedWriteApproval(approval?.file);
  }
  check();
  const value = reply.result;
  const result = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  if (!reply.ok || result?.ok !== true) {
    const detail = result?.error as { message?: unknown } | undefined;
    throw eduSeedError('PLATFORM_FAILED', String(detail?.message || reply.error || 'EduSeed did not complete the action.').slice(0, 400));
  }
  return result;
}

export async function runEduSeedBot(userId: string, input: unknown, botId: string) {
  const action = eduSeedRead.parse(input);
  const account = captureSessionAccountGuard(userId);
  const authorized = admitAction(userId, botId, action.action);
  const reply = await invokeCourseAction(userId, action, authorized, account);
  const result = { ...reply, action: action.action };
  if (action.action === 'get-evaluation' && reply.evaluation === undefined)
    Object.assign(result, { evaluation: Array.isArray(reply.evaluations) ? reply.evaluations[0] ?? null : null });
  if (Array.isArray(reply.challenges)) Object.assign(result, { challenges: reply.challenges.slice(0, 250) });
  if (Array.isArray(reply.submissions)) Object.assign(result, { submissions: reply.submissions.slice(0, 250) });
  return eduSeedReadResult.parse(result);
}

export async function confirmEduSeedWrite(userId: string, token: string, botId: string) {
  const item = confirmations.get(token);
  if (!item || item.userId !== userId || item.authorized.botId !== botId)
    throw eduSeedError('CONFIRMATION_REQUIRED', 'Prepare the operation again.');
  confirmations.delete(token);
  if (item.until <= Date.now()) throw eduSeedError('CONFIRMATION_REQUIRED', 'The confirmation expired.');
  const reply = await invokeCourseAction(userId, item.action, item.authorized, item.account, true);
  return eduSeedWriteResult.parse({
    ...reply, action: item.action.action,
    ...(typeof reply.submission_id === 'string' && !reply.submissionId ? { submissionId: reply.submission_id } : {}),
    ...(typeof reply.challenge_id === 'string' && !reply.challengeId ? { challengeId: reply.challenge_id } : {}),
    ...(typeof reply.task_id === 'string' && !reply.taskId ? { taskId: reply.task_id } : {}),
  });
}
