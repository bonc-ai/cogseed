/**
 * IPC handlers for the client-side Skill contribution flow.
 * Renderer reaches these via `window.cogseed.invoke('contribution.*', payload)`.
 *
 *   contribution.preflight   → { identity, components }      开始前的两道门，不建副本
 *   contribution.start       → { token, admission, completion, preview }
 *   contribution.complete    → { completion, admission, preview }   补齐后自动重检
 *   contribution.recheck     → { admission, completion, preview }   副本被外部改动后重检
 *   contribution.readFile    → { content, binary, size }      预览中打开单个文件
 *   contribution.terms       → { state }                      条款全文与生效版本
 *   contribution.declare     → { declarations, missing }       三项声明之一
 *   contribution.confirm     → { confirmed }                  贡献者确认预览
 *   contribution.cancel      → { cancelled }                  销毁副本
 *   contribution.endAll      → { ended }                      登出/切号时终止全部会话
 *
 * ## 三条设计约束
 *
 * 1. **判定结论不跨调用沿用**。`complete` 与 `recheck` 都在写入后立即重跑准入并重建
 *    预览，而不是把"要重跑"这件事交给渲染层记得调用——`C-FR-004c` 的要求是机械的，
 *    不该依赖调用方自律。
 *
 * 2. **`token` 不是授权凭据**。每个 handler 都用 `ctx.userId` 取会话，跨账号取不到。
 *    token 随机只保证不可猜，不等于可以当凭据用。
 *
 * 3. **任何阻断都不返回内容**。`admission` 里只有规则 id、包内相对路径与修复建议
 *    （`toUploadableIssue` 已剥掉 `Violation.snippet` 命中原文）；`preview` 只在
 *    准入通过后才构建——阻断时渲染层拿不到文件清单，也就没有"先看到再说"的路径。
 */
import { randomUUID } from 'node:crypto';

import * as nodePath from 'node:path';
import { agentDir, marketplaceCacheSkillsDir, userMarketplaceSkillDir, userSkillsDir } from '../paths';
import { readSkillDisplayName } from '../features/contribution/skill-display-name';
import { cleanupOrphanedStaging } from '../features/contribution/staging';
import { contributionComponents, componentsReady } from '../features/contribution/components';
import { gateIdentity } from '../features/contribution/identity';
import { getSession, endSession, endAllSessions } from '../features/contribution/session';
import { fetchTerms } from '../features/contribution/terms';
import {
  createSubmission, getSubmission, withdrawSubmission, listMine,
  createWithdrawalRequest, listWithdrawalRequests, clientAppVersion, ContributionApiError,
} from '../features/contribution/hub-client';
import {
  contributionTarget, localSkillUuid, mergeMine, readContributionStore, safeStoreView, localAgentUuid,
} from '../features/contribution/store';
import {
  confirmAgentPreview, recheckAgentContribution, startAgentContribution, submitAgentContribution,
  type AgentContributionDeps,
} from '../features/contribution/agent-contribution';
import {
  completeSkillContribution, confirmSkillPreview, declareSkillContribution, readContributionPreviewFile,
  recheckSkillContribution, startSkillContribution, submitSkillContribution, type SkillContributionDeps,
} from '../features/contribution/skill-contribution';
import type { AgentSubmissionManifest, AnySubmissionManifest } from '../features/contribution/hub-client';

function assertToken(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{12}$/.test(value)) throw new Error('invalid token');
  return value;
}

function assertHubId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(value)) throw new Error(`invalid ${field}`);
  return value;
}

/** 本机 Agent id：与 `agents.ts` 的目录名同一字符集；先校验再拼路径，防目录穿越。 */
function assertAgentId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new Error('invalid agent_id');
  return value;
}

/** Agent 贡献的外部能力组装点：业务在 `features/contribution/agent-contribution.ts`，这里只接线。 */
const agentContributionDeps: AgentContributionDeps = {
  gateIdentity,
  resolveSources: (uid, agentId) => ({
    agentDir: agentDir(uid, agentId),
    userSkillsDir: userSkillsDir(uid),
    stagingRoot: marketplaceCacheSkillsDir(uid),
  }),
  cleanupOrphans: cleanupOrphanedStaging,
  skillDisplayName: (uid, skillId) => readSkillDisplayName([
    userMarketplaceSkillDir(uid, skillId),
    nodePath.join(userSkillsDir(uid), skillId),
  ]),
  fetchTerms,
  createSubmission: (uid, args) => createSubmission(uid, { ...args, manifest: args.manifest as AgentSubmissionManifest }),
  contributionTarget,
  localAgentUuid,
  clientVersion: clientAppVersion,
  newIdempotencyKey: randomUUID,
};

const skillContributionDeps: SkillContributionDeps = {
  gateIdentity,
  fetchTerms,
  createSubmission: (uid, args) => createSubmission(uid, {
    ...args, manifest: args.manifest as unknown as AnySubmissionManifest,
  }),
  contributionTarget,
  localSkillUuid,
  clientVersion: clientAppVersion,
  newIdempotencyKey: randomUUID,
};

function renderableApiError(err: unknown) {
  if (!(err instanceof ContributionApiError)) throw err;
  return {
    ok: false,
    error: {
      code: err.code,
      message: err.message,
      retryable: err.retryable,
      request_id: err.requestId,
      details: err.details,
      delivery: err.status >= 400 && err.status < 500 ? 'arrived_rejected' : 'not_confirmed',
    },
  };
}

async function syncMine(userId: string, updatedSince?: string): Promise<Record<string, unknown>> {
  const items: unknown[] = [];
  let page = 1;
  let generatedAt: unknown = null;
  let total = Number.POSITIVE_INFINITY;
  while (items.length < total && page <= 100) {
    const response = await listMine(userId, { page, size: 100, updatedSince });
    const batch = Array.isArray(response.items) ? response.items : [];
    items.push(...batch);
    generatedAt = response.generated_at ?? generatedAt;
    total = typeof response.total === 'number' && response.total >= 0 ? response.total : items.length;
    if (batch.length === 0 || batch.length < 100) break;
    page += 1;
  }
  return { generated_at: generatedAt, total: Number.isFinite(total) ? total : items.length, items };
}

export const invokeHandlers = {
  /**
   * 开始前的两道门：身份与组件。**不建副本**——身份或组件不过关时建副本只会留垃圾。
   *
   * 渲染层据此决定弹登录提示、提示能力未开放、还是提示检查组件异常。
   */
  'contribution.preflight': async (_payload: unknown, ctx: { userId: string }) => {
    const identity = await gateIdentity(ctx.userId);
    const components = contributionComponents();
    const readiness = componentsReady(components);
    return {
      identity,
      components: {
        ruleset: components.ruleset,
        sentry: components.sentry,
        declaration: components.declaration,
        ontologyVersion: components.ontologyVersion,
        ready: readiness.ready,
        blocking: readiness.blocking,
      },
    };
  },

  'contribution.start': async (payload: { skill_id?: unknown; defer_check?: unknown }, ctx: { userId: string }) =>
    startSkillContribution(ctx.userId, payload, skillContributionDeps),

  /** 写入补齐值并**立即重检**。重检不交给渲染层调用——`C-FR-004c` 是机械要求。 */
  /** 开始一次 Agent 贡献：身份门 → 暂存副本 → 准入（逐个随包 Skill）→ 预览。业务见 agent-contribution.ts。 */
  'contribution.agent.start': async (payload: { agent_id?: unknown }, ctx: { userId: string }) =>
    startAgentContribution(ctx.userId, assertAgentId(payload?.agent_id), agentContributionDeps),

  'contribution.agent.confirm': async (
    payload: { token?: unknown; digest?: unknown; acknowledge_hints?: unknown },
    ctx: { userId: string },
  ) =>
    confirmAgentPreview(
      ctx.userId, assertToken(payload?.token), typeof payload?.digest === 'string' ? payload.digest : '', agentContributionDeps,
      { acknowledgeHints: payload?.acknowledge_hints === true },
    ),

  'contribution.agent.submit': async (
    payload: { token?: unknown; version?: unknown; target_content_id?: unknown; replace_confirmed?: unknown },
    ctx: { userId: string },
  ) => {
    const target = payload?.target_content_id == null || payload.target_content_id === ''
      ? null : assertHubId(payload.target_content_id, 'target_content_id');
    const result = await submitAgentContribution(ctx.userId, assertToken(payload?.token), {
      version: typeof payload?.version === 'string' ? payload.version.trim() : '',
      targetContentId: target,
      replaceConfirmed: payload?.replace_confirmed === true,
    }, agentContributionDeps);
    return 'apiError' in result ? renderableApiError(result.apiError) : result;
  },

  'contribution.complete': async (
    payload: {
      token?: unknown; name?: unknown; description?: unknown; version?: unknown;
      security_manifest?: unknown; security_declaration?: unknown;
    },
    ctx: { userId: string },
  ) => completeSkillContribution(ctx.userId, assertToken(payload?.token), payload, skillContributionDeps),

  /** 副本被外部改动（贡献者在本机改了原 Skill 后重新发起）时的显式重检。 */
  'contribution.recheck': async (payload: { token?: unknown }, ctx: { userId: string }) => {
    const token = assertToken(payload?.token);
    const session = getSession(ctx.userId, token);
    if (!session) throw new Error('session not found');
    return session.agent
      ? await recheckAgentContribution(ctx.userId, token, agentContributionDeps)
      : await recheckSkillContribution(ctx.userId, token);
  },

  /**
   * 读取预览中的单个文件（`C-FR-004`「每个文件可打开的只读内容」）。
   *
   * 三条约束：
   * 1. **路径必须来自本次预览清单**——不接受任意相对路径。否则一个构造过的路径
   *    就能把副本目录之外的文件读出来，而副本目录在用户数据区内。
   * 2. **只读**，没有对应的写接口。预览内不可编辑是 `C-FR-004` 的要求：要改内容
   *    得退出预览、在本机改完重新发起。
   * 3. 二进制文件**不返回内容**，只回大小。`C-FR-004` 的边界情况要求二进制以
   *    「二进制文件，{size}」提示，而把字节塞进 IPC 既无用又放大内存。
   */
  'contribution.readFile': async (
    payload: { token?: unknown; path?: unknown },
    ctx: { userId: string },
  ) => readContributionPreviewFile(
    ctx.userId, assertToken(payload?.token), typeof payload?.path === 'string' ? payload.path : '',
  ),

  /**
   * 取当前生效条款（`C-FR-007`）。
   *
   * 三态原样透出：`open` / `closed` / `unavailable`。**不把后两者合并**——
   * 「暂未开放」是产品状态，「无法获取」是故障且可重试，合并会让一次服务端
   * 故障看起来像产品状态。
   */
  'contribution.terms': async () => ({ state: await fetchTerms() }),

  /**
   * 记录三项声明之一（`C-FR-005`～`C-FR-008`）。
   *
   * 条款版本**不从参数取**：只收 Hub 当前返回的条款对象，由主进程重新拉取。
   * 让渲染层传 version 进来，就等于让它能声称接受了一个别的版本
   * （`C-FR-004b`：条款版本不可由 Skill 包或手工输入替代）。
   */
  'contribution.declare': async (
    payload: { token?: unknown; kind?: unknown; origin_type?: unknown; note?: unknown; forked_from?: unknown },
    ctx: { userId: string },
  ) => declareSkillContribution(ctx.userId, assertToken(payload?.token), payload, skillContributionDeps),

  /**
   * 贡献者确认预览。
   *
   * 确认的是**一份具体的 digest**，不是"我看过了"这个动作。提交时若副本的 digest
   * 与此处记下的不一致，必须回到重检（`C-FR-012a`）。
   */
  'contribution.confirm': async (payload: { token?: unknown; digest?: unknown }, ctx: { userId: string }) =>
    confirmSkillPreview(
      ctx.userId, assertToken(payload?.token), typeof payload?.digest === 'string' ? payload.digest : '',
      skillContributionDeps,
    ),

  /** Submit the exact bytes captured by contribution.confirm. */
  'contribution.submit': async (
    payload: { token?: unknown; target_content_id?: unknown; replace_confirmed?: unknown },
    ctx: { userId: string },
  ) => {
    const target = payload?.target_content_id == null || payload.target_content_id === ''
      ? undefined : assertHubId(payload.target_content_id, 'target_content_id');
    const result = await submitSkillContribution(ctx.userId, assertToken(payload?.token), {
      ...(target !== undefined ? { target_content_id: target } : {}),
      replace_confirmed: payload?.replace_confirmed === true,
    }, skillContributionDeps);
    return 'apiError' in result ? renderableApiError(result.apiError) : result;
  },

  /** 中止当前上传尝试但保留确认副本和幂等键，以便同键同字节重试。 */
  'contribution.abortUpload': async (payload: { token?: unknown }, ctx: { userId: string }) => {
    const session = getSession(ctx.userId, assertToken(payload?.token));
    if (!session) return { cancelled: false };
    session.uploadController?.abort();
    return { cancelled: true };
  },

  'contribution.submission': async (payload: { submission_id?: unknown }, ctx: { userId: string }) => {
    try { return { ok: true, result: await getSubmission(ctx.userId, assertHubId(payload?.submission_id, 'submission_id')) }; }
    catch (err) { return renderableApiError(err); }
  },

  'contribution.withdrawPending': async (payload: { submission_id?: unknown }, ctx: { userId: string }) => {
    try { return { ok: true, result: await withdrawSubmission(ctx.userId, assertHubId(payload?.submission_id, 'submission_id')) }; }
    catch (err) { return renderableApiError(err); }
  },

  'contribution.mine': async (payload: { refresh?: unknown }, ctx: { userId: string }) => {
    const identity = await gateIdentity(ctx.userId);
    if (identity.outcome !== 'ready' || !identity.accountId) return { ok: false, reason: identity.reason };
    const cached = readContributionStore(ctx.userId, identity.accountId);
    try {
      const result = await syncMine(ctx.userId, payload?.refresh === true ? undefined : cached.generated_at || undefined);
      return { ok: true, stale: false, cache: safeStoreView(mergeMine(ctx.userId, identity.accountId, result)) };
    } catch (err) {
      const safe = renderableApiError(err);
      return { ...safe, stale: true, cache: safeStoreView(cached) };
    }
  },

  'contribution.requestWithdrawal': async (
    payload: { content_id?: unknown; reason?: unknown }, ctx: { userId: string },
  ) => {
    const contentId = assertHubId(payload?.content_id, 'content_id');
    const reason = typeof payload?.reason === 'string' ? payload.reason.trim() : '';
    if (!reason || reason.length > 2000) throw new Error('invalid reason');
    try { return { ok: true, result: await createWithdrawalRequest(ctx.userId, contentId, reason) }; }
    catch (err) { return renderableApiError(err); }
  },

  'contribution.withdrawalHistory': async (payload: { content_id?: unknown }, ctx: { userId: string }) => {
    try { return { ok: true, result: await listWithdrawalRequests(ctx.userId, assertHubId(payload?.content_id, 'content_id')) }; }
    catch (err) { return renderableApiError(err); }
  },

  'contribution.cancel': async (payload: { token?: unknown }, ctx: { userId: string }) => {
    const token = assertToken(payload?.token);
    await endSession(ctx.userId, token);
    return { cancelled: true };
  },

  /** 登出 / 切号时由账号层调用：进行中的检查与预览立即终止（`C-FR-003` 边界情况）。 */
  'contribution.endAll': async (_payload: unknown, ctx: { userId: string }) => ({
    ended: await endAllSessions(ctx.userId),
  }),
};
