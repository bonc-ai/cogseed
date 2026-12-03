import * as path from 'node:path';

import { userCognitionDir } from '../../../paths';
import { safeId } from '../../../storage';

function segment(value: string, label: string): string {
  if (!safeId(value)) throw new Error(`invalid cognition scan ${label}`);
  return value;
}

export function cognitionScanRoot(userId: string): string {
  return path.join(userCognitionDir(segment(userId, 'user id')), 'scan');
}

export function cognitionScanRunPath(userId: string, runId: string): string {
  return path.join(cognitionScanRoot(userId), 'runs', `${segment(runId, 'run id')}.json`);
}

export function cognitionScanRuntimePath(userId: string): string {
  return path.join(cognitionScanRoot(userId), 'runtime.json');
}

export function cognitionScanStatePath(userId: string): string {
  return path.join(cognitionScanRoot(userId), 'state.json');
}

export function cognitionScanLastRunPath(userId: string): string {
  return path.join(cognitionScanRoot(userId), 'last-run.json');
}

export function cognitionScanProposalPath(userId: string, proposalId: string): string {
  return path.join(cognitionScanRoot(userId), 'proposals', `${segment(proposalId, 'proposal id')}.json`);
}

export function cognitionScanProposalsDir(userId: string): string {
  return path.join(cognitionScanRoot(userId), 'proposals');
}
