/**
 * 「待我处理」的读适配器。
 *
 * 只做一件事：把统一候选池、来源目录读出来，喂给 `buildCognitionInbox`。
 * 判断"什么算待办"的规则一条都不在这里——那些在 `candidate-inbox.ts`，
 * 与晋升 gate、Runtime gate 复用同一批函数。这里如果自己加一句 if，
 * 待办就会和 gate 分叉，用户看到的和系统执行的就不是同一套标准了。
 */

import { createLogger } from '../../logger';
import { safeId } from '../../storage';
import {
  comparableJudgmentText,
  ignoreRecallCandidate,
  listRecallCandidates,
  promoteRecallCandidate,
  recallCandidateConflictingTypes,
  rejectRecallCandidate,
} from '../recall/candidate-service';
import { RECALL_CANDIDATE_TERMINAL_ERROR_CODE } from '../recall/candidate-capabilities';
import { assertProductionCandidateTarget } from '../recall/production-target';
import { buildCognitionInbox, groupCognitionInbox, type CognitionInboxItem } from './candidate-inbox';
import { resolveCognitionScanProposal } from './scan/proposals';

// 治理分组从本桶透出：IPC 层经 cognition.* 统一取件，
// 不再开第二条 import 路径。
export { groupCognitionInbox };

const log = createLogger('cognition.inbox');

/** 待办条目的 id 前缀 → 它背后真正的对象。前缀由本模块的 `item()` 调用点决定，
 *  是**稳定契约**（同样的事实必须算出同样的 id，否则前端
 *  列表会闪）——所以这里按前缀分发，而不是重新算一遍"这条待办是什么"。 */
const CANDIDATE_ITEM_PREFIXES = ['candidate:', 'conflict:', 'ineligible:', 'evidence:'] as const;
const SCAN_ITEM_PREFIX = 'scan:';
export interface CognitionInboxResolveInput {
  id?: unknown;
  action?: unknown;
  note?: unknown;
  /** `set_boundary` 的条件；IPC 层已校验数组形状。 */
  applicableWhen?: unknown;
  forbiddenWhen?: unknown;
  /** `keep`/`merge` 的保留/合并目标。 */
  targetAssetId?: unknown;
}

export type CognitionInboxResolveAction = 'reject' | 'ignore' | 'claim';

export type CognitionInboxResolveErrorCode =
  /** id 形状就不对。 */
  | 'invalid_item_id'
  /** 这类待办今天没有一键处置动作（回执里写明该去哪里处理）。 */
  | 'unsupported_item_kind'
  /** 对象对，但这个动作不适用。 */
  | 'unsupported_action'
  /** 补条件未过门禁——**且不落库**。 */
  | 'invalid_boundary'
  /** 锁内 expectedVersion 重检不一致——不静默覆盖。 */
  | 'version_conflict'
  /** 标签在提议后别处被改过——整组替换会覆盖新标签，提议已作废。 */
  | 'tags_conflict'
  /** 选边后保留侧没过晋升闸门：另一边已出局、保留侧
   *  待用户到候选详情完成完整确认——不是失败态，是半程回执。 */
  | 'promotion_gate_rejected';

export interface CognitionInboxResolveResult {
  ok: true;
  /** 实际被动到的对象类型与状态，供前端原地更新。 */
  target: 'recall_candidate' | 'cognition_scan_proposal';
  status: string;
}

/** 与 `recallCandidateError` 同约定：错误码挂在 Error 上，由 IPC 包装层透出成
 *  `{ ok:false, error, code }`——全仓统一一种错误形状，渲染层不必按通道分支。 */
function inboxResolveError(code: CognitionInboxResolveErrorCode, message: string, extra?: Record<string, string>): Error & { code: CognitionInboxResolveErrorCode } {
  const error = new Error(message) as Error & { code: CognitionInboxResolveErrorCode } & Record<string, string>;
  error.code = code;
  if (extra) Object.assign(error, extra);
  return error;
}

/**
 * 待确认清单的处置通道。
 *
 * 分发原则：**只有真正落到了某个对象上的处置才算成功**。没有动作可做的类别
 * 抛 `unsupported_item_kind` 并指出该去哪里处理——被拦截的操作不得计为成功，
 * 假装成功比拒绝更糟（用户会以为事情办完了）。
 */
export async function resolveCognitionInboxItem(
  userId: string,
  input: CognitionInboxResolveInput,
): Promise<CognitionInboxResolveResult> {
  const id = typeof input.id === 'string' ? input.id : '';
  const action = typeof input.action === 'string' ? input.action : '';
  const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim() : undefined;
  if (!id) throw inboxResolveError('invalid_item_id', '待办 id 不能为空');

  if (id.startsWith(SCAN_ITEM_PREFIX)) {
    const proposalId = id.slice(SCAN_ITEM_PREFIX.length);
    if (!safeId(proposalId)) throw inboxResolveError('invalid_item_id', `待办 id 里的扫描提案编号不合法：${proposalId}`);
    if (action !== 'approve' && action !== 'reject') {
      throw inboxResolveError('unsupported_action', '扫描调整只支持批准或拒绝。');
    }
    const proposal = await resolveCognitionScanProposal(userId, proposalId, action === 'approve' ? 'approve' : 'reject');
    return { ok: true, target: 'cognition_scan_proposal', status: proposal.status };
  }

  const candidatePrefix = CANDIDATE_ITEM_PREFIXES.find((prefix) => id.startsWith(prefix));
  if (candidatePrefix) {
    const candidateId = id.slice(candidatePrefix.length);
    if (!safeId(candidateId)) {
      throw inboxResolveError('invalid_item_id', `待办 id 里的候选编号不合法：${candidateId}`);
    }
    // 冲突选边：claim = 保留本边。另一边**不由客户端
    // 提供**——主进程用同一套冲突口径重算同组候选并逐一 reject，避免客户端
    // 缓存与闸门分叉。顺序必须**先拒其余、再晋升**：晋升闸门会把"同判断已存在
    // 另一类型"拦下（假审批的根源），选边的语义就是先让另一边出局。
    if (action === 'claim' && candidatePrefix === 'conflict:') {
      const candidates = await listRecallCandidates(userId);
      const conflicting = recallCandidateConflictingTypes(candidates);
      const mine = candidates.find((candidate) => candidate.id === candidateId);
      if (!mine) throw inboxResolveError('unsupported_item_kind', '这条冲突待办指向的候选已经不存在了。');
      assertProductionCandidateTarget(userId, mine.proposalTarget);
      // 竞态加固：终态候选（rejected/ignored/expired——与 promote 锁内抛
      // RecallCandidateStateError 的集合一致）已不在待办里（needsUserAction=
      // false）；id 仍被直接提交时提前如实拒绝，也避免先把 others 拒掉造成
      // 无主处置。锁内识别保留作兜底（读后写前再被动过的窗口）。
      const claimTerminalMessage = '这条冲突待办指向的候选刚被处置过了（已是终态），请刷新清单。';
      if (mine.status === 'rejected' || mine.status === 'ignored' || mine.status === 'expired') {
        throw inboxResolveError('unsupported_item_kind', claimTerminalMessage);
      }
      const reason = note || `与候选 ${candidateId} 冲突，裁定保留后者`;
      const others = candidates.filter((candidate) => {
        if (candidate.id === candidateId) return false;
        // 冲突表记的是「与它不同类型的那些类型」——非空即在同一冲突组。
        const conflictTypes = conflicting.get(candidate.id) || [];
        // 文本口径 + 类型口径都必须与冲突表/晋升闸门对齐：文本用
        // comparableJudgmentText（NFKC+剥标点，自算宽松版会让标点变体漏拒、
        // 选边收不了口）；类型必须**不同**才构成冲突——同类型同文本的兄弟
        // 不在冲突面里，连带终态拒绝会剥夺它 forceCreateSimilar 的出路。
        return conflictTypes.length > 0 && candidate.suggestedType !== mine.suggestedType
          && comparableJudgmentText(candidate.judgment) === comparableJudgmentText(mine.judgment);
      });
      // 记录每条冲突候选的拒绝结果。拒绝失败的成员仍会阻止晋升，
      // 回执保留成功数量与失败原因。
      let rejectedSiblingCount = 0;
      const siblingRejectFailures: string[] = [];
      for (const other of others) {
        try {
          await rejectRecallCandidate(userId, other.id, reason);
          rejectedSiblingCount += 1;
        } catch (error) {
          const message = String((error as Error)?.message || error);
          siblingRejectFailures.push(`${other.id}：${message}`);
          log.warn('inbox conflict claim: sibling reject degraded', {
            userId, candidateId: other.id, error: message,
          });
        }
      }
      // 晋升闸门（证据/风险/相似）照旧生效：它拒绝时
      // 不再裸抛内部错误——转成结构化 code（promotion_gate_rejected）带
      // 候选编号，前端据此引导去候选详情走完整三选一，而不是笼统报错。
      try {
        await promoteRecallCandidate(userId, candidateId, { actor: 'user', ...(note ? { decisionReason: note } : {}) });
      } catch (error) {
        // 终态竞态（读清单后、点 claim 前候选被别处处置，锁内重检撞上）：按
        // 「对象已被处置」口径如实拒绝——UI 靠 code 翻译、不拼英文内部
        // message（capability 契约），也不给「到候选详情完成确认」的落空
        // 引导（终态候选 needsUserAction=false，详情里已无事可做）。
        if ((error as { name?: string }).name === 'RecallCandidateStateError'
          || (error as { code?: unknown }).code === RECALL_CANDIDATE_TERMINAL_ERROR_CODE) {
          throw inboxResolveError('unsupported_item_kind', claimTerminalMessage);
        }
        // 按错误类型映射：只有晋升闸门
        // （PromotionBlockedError）才映射 promotion_gate_rejected；候选服务的
        // 结构化错误码（recall_candidate_*：证据不足 / 高风险未确认 / 疑似
        // 重复 / 安全拦截……）原样透出，由渲染层码表翻译——把它们一刀切包
        // 成「没通过晋升检查」会误导用户去改内容，而真正的处置是补证据、
        // 确认风险或裁定相似。not found / version conflict 在此稳定化。
        const message = error instanceof Error ? error.message : String(error);
        if (/not found/i.test(message)) {
          throw inboxResolveError('unsupported_item_kind', '这条冲突待办指向的候选已经不存在了。');
        }
        if (/version conflict/i.test(message)) {
          throw inboxResolveError('version_conflict', '这条候选刚被别的改动更新过（版本冲突），请重试');
        }
        const isPromotionGateBlocked = (error as { name?: string }).name === 'PromotionBlockedError'
          || (error as { code?: unknown }).code === 'promotion_blocked';
        if (!isPromotionGateBlocked) throw error;
        // 回执区分无冲突成员、全部拒绝与部分拒绝，保留服务层失败原因。
        let settledPart: string;
        if (!others.length) {
          settledPart = `保留的这一条没有通过晋升检查：${message}`;
        } else if (rejectedSiblingCount === others.length) {
          settledPart = `选边已生效（另一条已出局），但保留的这一条没有通过晋升检查：${message}`;
        } else {
          settledPart = `另一条共 ${others.length} 条，本轮拒掉 ${rejectedSiblingCount} 条、没拒掉 ${siblingRejectFailures.length} 条（${siblingRejectFailures.join('；')}）——没拒掉的另一条仍在冲突面里，会挡住这次晋升。保留的这一条没有通过晋升检查：${message}`;
        }
        throw inboxResolveError('promotion_gate_rejected',
          `${settledPart}。可到「待我处理」的候选详情里查看并完成确认。`,
          { candidateId });
      }
      return { ok: true, target: 'recall_candidate', status: 'claimed' };
    }
    // 普通候选的确认由候选详情处理，避免缺少冲突选项的第二条确认链。
    // 此处只处理移出清单的拒绝与忽略动作。
    if (action === 'reject') {
      await rejectRecallCandidate(userId, candidateId, note);
      return { ok: true, target: 'recall_candidate', status: 'rejected' };
    }
    if (action === 'ignore') {
      await ignoreRecallCandidate(userId, candidateId, note);
      return { ok: true, target: 'recall_candidate', status: 'ignored' };
    }
    throw inboxResolveError(
      'unsupported_action',
      `候选类待办只支持 reject / ignore${candidatePrefix === 'conflict:' ? ' / claim' : ''}，收到 ${action || '(空)'}`,
    );
  }

  throw inboxResolveError('unsupported_item_kind', `没有处置动作能对应这个待办 id：${id}`);
}

export async function listCognitionInbox(userId: string): Promise<CognitionInboxItem[]> {
  const candidates = await listRecallCandidates(userId).catch((error) => {
    log.warn('inbox candidate read degraded', { userId, error: (error as Error).message });
    return [];
  });

  // 同文本被分成两类的冲突表。跨候选判断，单条算不出来，能力判据要靠它才能
  // 得出与晋升闸门一致的 eligibility——`promoteRecallCandidate` 也是这么算的。
  const conflictingTypes = recallCandidateConflictingTypes(candidates);
  return buildCognitionInbox({
    assets: [],
    candidates: candidates.map((candidate) => ({
      id: candidate.id,
      status: candidate.status,
      ...(candidate.judgment ? { judgment: candidate.judgment } : {}),
      ...(candidate.suggestedType ? { suggestedType: candidate.suggestedType } : {}),
      // 下面这批内容字段不是给展示用的，是给能力判据跑正式资产准入门槛用的。
      // 少给一个，这条候选就会被当成"无法评估、不收紧"，不合格候选又会混回
      // `candidate_pending_review`——那正是假审批的入口。
      ...(candidate.value !== undefined ? { value: candidate.value } : {}),
      ...(candidate.summary !== undefined ? { summary: candidate.summary } : {}),
      ...(candidate.suggestedScope ? { suggestedScope: candidate.suggestedScope } : {}),
      ...(candidate.suggestedAction ? { suggestedAction: candidate.suggestedAction } : {}),
      ...(candidate.applicableWhen ? { applicableWhen: candidate.applicableWhen } : {}),
      ...(candidate.forbiddenWhen ? { forbiddenWhen: candidate.forbiddenWhen } : {}),
      ...(conflictingTypes.get(candidate.id)?.length
        ? { conflictingTypes: conflictingTypes.get(candidate.id)! }
        : {}),
      // 两个 refs 都要给：能力判据对"证据是否齐全"看的是 sourceRefs 与
      // evidenceRefs 两者（asCandidate 的不变量也是两者）。只给一个，待办算出
      // 来的可操作性就和 `recall.candidates.list` 分叉——同一条候选在两个页面
      // 上一个说能确认、一个说不能。
      ...(candidate.sourceRefs ? { sourceRefs: candidate.sourceRefs } : {}),
      ...(candidate.evidenceRefs ? { evidenceRefs: candidate.evidenceRefs } : {}),
    })),
    unavailableSourceIds: new Set(),
  });
}
