/** Shared accounting for full asset bodies delivered to a model. Reading is never adoption. */
import { createLogger } from '../../logger';
import { logErrorRef, maskId } from '../../util/log-redact';
import { recordInjectionReceipt, listInjectionReceipts } from './injection-receipt';
import { recordRecallUsage } from './usage-service';
const log = createLogger('asset-agent-read');
export interface AssetAgentReadContext { userId: string; turnId?: string; cid?: string; spaceId?: string; }
export async function recordAssetAgentReads(
  opts: AssetAgentReadContext,
  entries: Array<{ assetId: string; assetVersion: string }>,
): Promise<void> {
  const turnId = String(opts.turnId || '');
  if (!entries.length) return;
  if (!turnId) {
    // taskRunId 必填；没有回合 id 时如实告警，不能静默丢弃读取记录。
    log.warn('agent_read not recorded: tool built without a turn id', { userId: maskId(opts.userId) });
    return;
  }
  try {
    const seenThisTurn = new Set(
      (await listInjectionReceipts(opts.userId, turnId))
        .filter((row) => String(row.channel || '') === 'agent_read')
        .map((row) => String(row.assetId || '')),
    );
    for (const entry of entries) {
      await recordInjectionReceipt(opts.userId, {
        taskRunId: turnId,
        assetId: entry.assetId,
        assetVersion: entry.assetVersion,
        boundary: 'real',
        status: 'injected',
        channel: 'agent_read',
      });
      if (seenThisTurn.has(entry.assetId)) continue;
      seenThisTurn.add(entry.assetId);
      await recordRecallUsage(opts.userId, {
        assetId: entry.assetId,
        assetVersion: entry.assetVersion,
        taskRunId: turnId,
        ...(opts.spaceId ? { workspaceId: opts.spaceId } : {}),
        boundary: 'real',
        outcome: 'agent_read',
      });
    }
  } catch (err) {
    log.warn('agent_read accounting failed', { userId: maskId(opts.userId), error: logErrorRef(err as Error) });
  }
}
