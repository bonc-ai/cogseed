import { isDeepStrictEqual } from 'node:util';
import {
  EDUSEED_PACKAGE, eduSeedRead, eduSeedReadResult, eduSeedWrite,
  type EduSeedRead, type EduSeedStatus, type EduSeedWrite,
} from '../../shared/eduseed-bot-contract';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { invokePluginRuntime } from './plugin_ui';
import { hubSessionGeneration } from './hub_account/tokens';
import { eduSeedError, readEduSeedContext } from './eduseed_bot_lifecycle';
import { eduSeedWriteNeedsApproval, findEduSeedWritePolicy, issueEduSeedWriteApproval, readEduSeedCommandPolicy, removeEduSeedWriteApproval } from './eduseed_write_gate';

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
async function invokeCourseAction(userId: string, action: EduSeedRead | EduSeedWrite, authorized: Admission, account: () => void) {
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
  // 0.7.11 写门：BOT 面板只走只读命令；写操作由模型的 edu_write 工具经
  // action_approval 确认后签发一次性批准文件，这里仅在命令属于写策略时同样签发。
  const policy = readEduSeedCommandPolicy(userId);
  const writeEntry = findEduSeedWritePolicy(policy, command);
  if (writeEntry && !eduSeedWriteNeedsApproval(writeEntry, writeArgs)) {
    // when=apply 的预览不是写操作，不需要批准文件。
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
