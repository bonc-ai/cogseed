import * as path from 'node:path';

import { safeId } from '../../storage';
import { userCloudRoot, userLocalRoot } from '../../paths';

function assertSafeSegment(value: string, label: string): string {
  if (!safeId(value)) throw new Error(`invalid recall ${label}`);
  return value;
}

export function recallRoot(userId: string): string {
  return path.join(userCloudRoot(assertSafeSegment(userId, 'user id')), 'recall');
}

export function recallJsonRecordPath(userId: string, collection: string, recordId: string): string {
  return path.join(
    recallRoot(userId),
    'records',
    assertSafeSegment(collection, 'collection'),
    `${assertSafeSegment(recordId, 'record id')}.json`,
  );
}

export function recallJsonlPath(userId: string, collection: string, stream: string): string {
  return path.join(
    recallRoot(userId),
    'jsonl',
    assertSafeSegment(collection, 'collection'),
    `${assertSafeSegment(stream, 'stream')}.jsonl`,
  );
}

export function pendingInjectionsPath(userId: string): string {
  return path.join(userLocalRoot(assertSafeSegment(userId, 'user id')), 'recall', 'pending-injections.json');
}

export function recallMigrationsPath(userId: string): string {
  return path.join(recallRoot(userId), 'migrations.json');
}

/** 资产版本/审计支撑账归本体名下：旧 ability-assets 退休后随认知主档备份与删除。 */
export function assetVersionLedgerPath(userId: string, assetId: string): string {
  return path.join(userCloudRoot(assertSafeSegment(userId, 'user id')), 'cognition', 'asset-versions', `${assertSafeSegment(assetId, 'asset id')}.jsonl`);
}

export function assetAuditLedgerPath(userId: string, assetId: string): string {
  return path.join(userCloudRoot(assertSafeSegment(userId, 'user id')), 'cognition', 'asset-audit', `${assertSafeSegment(assetId, 'asset id')}.jsonl`);
}
