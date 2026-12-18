import { createHash } from 'node:crypto';
import { createLogger } from '../../logger';
import { readJsonl, rewriteJsonlLine, safeId, nowIso } from '../../storage';
import { mainJsonlFile, send } from './index.js';
import type { GroupMessage } from './visibility';

/**
 * Artifact 确认卡片专用通道（2026-09-14 Bug3 修复 + 评审补强）。
 *
 * 设计要点：
 * - 不经渲染层 FIFO 队列：主进程直达总线发送，避免 busy 标记死锁导致
 *   「待发送」卡死；
 * - 同一卡片的相同决定共享本地请求和持久化发送回执。写卡片失败后重试时，
 *   原提交由群聊按 submit_request_id 查回。
 * - 已确认/已取消的卡片在历史界面按终态回放。
 */

const log = createLogger('group_chat.confirm-cards');

export type ConfirmCardAction = 'confirm' | 'cancel';

export interface SendConfirmInput {
  userId: string;
  cid: string;
  artifactId: string;
  op: string;
  payload?: unknown;
  action?: ConfirmCardAction;
}

export interface SendConfirmResult {
  ok: boolean;
  code?: 'ALREADY_CONFIRMED' | 'ALREADY_CANCELLED' | 'CONFLICT';
  error?: string;
  confirm_state?: 'confirmed' | 'cancelled';
  confirmed_at?: string;
}

const inFlight = new Map<string, { json: string; task: Promise<SendConfirmResult> }>();

function flightKey(userId: string, cid: string, artifactId: string): string {
  return `${userId}:${cid}:${artifactId}`;
}

function encodeConfirmDecision(action: ConfirmCardAction, op: string, payload: unknown): string {
  if (action === 'cancel') return JSON.stringify({ action: 'plugin-cancel', op });
  const normalized = payload === undefined ? undefined : JSON.parse(JSON.stringify(payload));
  return JSON.stringify({ action: 'plugin-confirm', op, payload: normalized }, (key, value) => {
    if (key === '' || !value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(name => [name, value[name]]));
  });
}

export async function sendConfirmAndMark(input: SendConfirmInput): Promise<SendConfirmResult> {
  if (!safeId(input.cid) || !safeId(input.artifactId)) return { ok: false, error: 'invalid cid/artifactId' };
  const action: ConfirmCardAction = input.action === 'cancel' ? 'cancel' : 'confirm';
  let json: string;
  try { json = encodeConfirmDecision(action, input.op, input.payload); }
  catch { return { ok: false, error: 'invalid confirmation payload' }; }
  const key = flightKey(input.userId, input.cid, input.artifactId);
  const existing = inFlight.get(key);
  if (existing) return existing.json === json ? existing.task : { ok: false, code: 'CONFLICT', error: '确认卡片正在处理另一项决定' };

  const task = runConfirmTask(input, action, json).finally(() => { inFlight.delete(key); });
  inFlight.set(key, { json, task });
  return task;
}

async function runConfirmTask(input: SendConfirmInput, action: ConfirmCardAction, json: string): Promise<SendConfirmResult> {
  const { userId, cid, artifactId, op } = input;

  const file = mainJsonlFile(userId, cid);
  const all = await readJsonl<GroupMessage>(file, 100_000);
  // 按行索引定位（消息行可能没有 id 字段——历史/合成数据），
  // 写回时再按 artifactId 复核，防并发追加导致行位移。
  let ownerIdx = -1;
  let artIdx = -1;
  for (let i = 0; i < all.length; i++) {
    const m = all[i];
    if (!m || !Array.isArray(m.artifacts)) continue;
    const j = m.artifacts.findIndex((a) => a && a.id === artifactId);
    if (j >= 0) { ownerIdx = i; artIdx = j; break; }
  }
  if (ownerIdx < 0 || artIdx < 0) return { ok: false, error: 'artifact not found' };
  const ownerMsg = all[ownerIdx];
  const art = ownerMsg.artifacts![artIdx];

  const payloadHash = createHash('sha256').update(json).digest('hex');
  // Legacy rows predate confirm_op/payload_hash; they can only be read back,
  // not used to prove a conflicting condition. New rows enforce exact match.
  const sameDecision = !art.confirm_op
    || (art.confirm_op === op && (!art.confirm_payload_hash || art.confirm_payload_hash === payloadHash));
  // 终态互斥：confirmed / cancelled 后不再接受任何动作。重复同一决定只读
  // 已有 receipt；改变 op/payload 是冲突，不能复用旧确认。
  if (art.confirm_state === 'confirmed') {
    if (action === 'confirm' && !sameDecision) return { ok: false, code: 'CONFLICT', error: '该确认卡片已用不同条件提交' };
    return {
      ok: false, code: 'ALREADY_CONFIRMED', error: '该确认卡片已提交过',
      confirm_state: 'confirmed', confirmed_at: art.confirmed_at,
    };
  }
  if (art.confirm_state === 'cancelled') {
    if (action === 'cancel' && !sameDecision) return { ok: false, code: 'CONFLICT', error: '该确认卡片已用不同条件取消' };
    return {
      ok: false, code: 'ALREADY_CANCELLED', error: '该确认卡片已取消',
      confirm_state: 'cancelled', confirmed_at: art.confirmed_at,
    };
  }

  // 编码与渲染层 encodeArtifactResult 同构；agent_id 决定回路由
  const agentId = String(art.agent_id || '').trim();
  const routeToAgent = agentId && agentId !== 'commander';
  const mention = routeToAgent ? `@${agentId} ` : '';
  const title = String(art.title || 'Interactive app');
  const text = `${mention}Result from "${title}"\n\n<artifact-result artifact_id="${artifactId}" agent_id="${agentId}">\n${json}\n</artifact-result>`;

  const sendRes = await send({
    userId,
    cid,
    text,
    submit_request_id: `artifact_confirm_${createHash('sha256').update(artifactId).digest('hex')}`,
    ...(routeToAgent ? { recipient_agent_id: agentId, recipient_origin: 'user_selection' as const } : {}),
  });
  if (!sendRes.ok) return sendRes.error === 'submit request ID payload conflict'
    ? { ok: false, code: 'CONFLICT', error: '确认卡片已接受不同的决定' }
    : { ok: false, error: sendRes.error || 'send failed' };

  // 成功后才落标记（先标记后发送会让失败永久拒重试——WIP 缺陷修正）
  const state = action === 'cancel' ? 'cancelled' as const : 'confirmed' as const;
  const confirmedAt = nowIso();
  const r = await rewriteJsonlLine<GroupMessage>(file, ownerIdx, (rec) => {
    if (!rec || rec.id !== ownerMsg.id || !Array.isArray(rec.artifacts)) return null;
    const j = rec.artifacts.findIndex((a) => a && a.id === artifactId);
    if (j < 0) return null;
    const arts = rec.artifacts.map((a, i) =>
      i === j ? { ...a, confirm_state: state, confirm_op: op, confirm_payload_hash: payloadHash, confirmed_at: confirmedAt } : a);
    return { ...rec, artifacts: arts };
  });
  if (r.ok === false) {
    log.warn(`confirm mark failed user=${userId} cid=${cid} artifactId=${artifactId} state=${state}: ${r.error}`);
    return { ok: false, error: '确认动作已受理，更新卡片失败，重试会恢复原回执' };
  }
  log.info(`artifact-${state} user=${userId} cid=${cid} artifactId=${artifactId} op=${op}`);
  return { ok: true, confirm_state: state, confirmed_at: confirmedAt };
}
