/**
 * 「待我处理」的单一读/处置适配器（CognitionProposal 单轨）。
 *
 * 历史 `recall/candidate-service` 候选已由启动迁移器 `kstar-legacy-cutover-migrate`
 * 一次性转入 `cognition/scan/store.ts`（`CognitionProposal`），因此待办队列与处置口
 * 统一只认 `scan:<proposalId>`，彻底消除双轨分叉。
 */

import { safeId } from '../../storage';
import type { CognitionInboxItem } from './asset-types';
import { resolveCognitionScanProposal, updateCognitionScanProposal, type CognitionScanProposalUpdateInput } from './scan/proposals';

export interface CognitionInboxGroup {
  kind: string;
  items: CognitionInboxItem[];
}

export function groupCognitionInbox(items: readonly CognitionInboxItem[]): CognitionInboxGroup[] {
  const byKind = new Map<string, CognitionInboxItem[]>();
  for (const item of items) {
    const key = String((item as { kind?: unknown }).kind || 'scan_proposal');
    const bucket = byKind.get(key) || [];
    bucket.push(item);
    byKind.set(key, bucket);
  }
  return [...byKind.entries()].map(([kind, grouped]) => ({ kind, items: grouped }));
}

const SCAN_ITEM_PREFIX = 'scan:';

export interface CognitionInboxResolveInput {
  id?: unknown;
  action?: unknown;
  note?: unknown;
  applicableWhen?: unknown;
  forbiddenWhen?: unknown;
  targetAssetId?: unknown;
}

export type CognitionInboxResolveAction = 'approve' | 'reject';

export type CognitionInboxResolveErrorCode =
  | 'invalid_item_id'
  | 'unsupported_item_kind'
  | 'unsupported_action'
  | 'invalid_boundary'
  | 'version_conflict'
  | 'tags_conflict'
  | 'promotion_gate_rejected';

export interface CognitionInboxResolveResult {
  ok: true;
  target: 'cognition_scan_proposal';
  status: string;
}

function inboxResolveError(
  code: CognitionInboxResolveErrorCode,
  message: string,
  extra?: Record<string, string>,
): Error & { code: CognitionInboxResolveErrorCode } {
  const error = new Error(message) as Error & { code: CognitionInboxResolveErrorCode } & Record<string, string>;
  error.code = code;
  if (extra) Object.assign(error, extra);
  return error;
}

export async function resolveCognitionInboxItem(
  userId: string,
  input: CognitionInboxResolveInput,
): Promise<CognitionInboxResolveResult> {
  const id = typeof input.id === 'string' ? input.id : '';
  const action = typeof input.action === 'string' ? input.action : '';
  if (!id) throw inboxResolveError('invalid_item_id', '待办 id 不能为空');

  if (id.startsWith(SCAN_ITEM_PREFIX)) {
    const proposalId = id.slice(SCAN_ITEM_PREFIX.length);
    if (!safeId(proposalId)) throw inboxResolveError('invalid_item_id', `待办 id 里的扫描提案编号不合法：${proposalId}`);
    if (action !== 'approve' && action !== 'reject') {
      throw inboxResolveError('unsupported_action', '审批提案只支持批准或拒绝。');
    }
    const proposal = await resolveCognitionScanProposal(userId, proposalId, action);
    return { ok: true, target: 'cognition_scan_proposal', status: proposal.status };
  }

  throw inboxResolveError('unsupported_item_kind', `没有处置动作能对应这个待办 id：${id}`);
}

export async function updateCognitionInboxProposal(
  userId: string,
  id: string,
  patch: CognitionScanProposalUpdateInput,
) {
  const proposalId = id.startsWith(SCAN_ITEM_PREFIX) ? id.slice(SCAN_ITEM_PREFIX.length) : id;
  if (!safeId(proposalId)) throw inboxResolveError('invalid_item_id', `待办 id 里的扫描提案编号不合法：${proposalId}`);
  return updateCognitionScanProposal(userId, proposalId, patch);
}

/**
 * Legacy recall candidates have been migrated into `cognition/scan/store.ts`;
 * `cognition.inbox.list` reads open & resolved `CognitionProposal`s directly.
 */
export async function listCognitionInbox(_userId: string): Promise<CognitionInboxItem[]> {
  return [];
}
