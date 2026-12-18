/** Read the persisted state of existing imports without loading an importer. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { userLocalRoot } from '../../paths';

export type ExtractionPhase = 'pending' | 'done' | 'failed';

export interface ExtractionState {
  status: ExtractionPhase;
  startedAt: string;
  finishedAt?: string;
  reason?: string;
  cognitions?: { personal: number; rule: number; template: number; skill_method: number };
  degraded?: boolean;
}

export function stateFile(userId: string): string {
  return path.join(userLocalRoot(userId), 'session_import', 'extractions.json');
}

export async function readState(userId: string): Promise<Record<string, ExtractionState>> {
  try {
    const raw = await fs.readFile(stateFile(userId), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, ExtractionState>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export async function getExtractionState(userId: string, cid: string): Promise<ExtractionState | null> {
  const all = await readState(userId);
  return all[cid] || null;
}

/** Whether a conversation is still waiting for its background extraction. */
export function isExtractionPending(state: ExtractionState | null | undefined): boolean {
  return !!state && state.status === 'pending';
}
