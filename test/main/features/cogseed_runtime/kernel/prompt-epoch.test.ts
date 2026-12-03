import { describe, expect, it } from 'vitest';
import { buildProjectionControl, restorePromptEpoch, hasNewProjectionLoss } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-epoch';
import { rawPromptSourceDigest } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint';
import type { NativeRuntimeTurnRecord } from '../../../../../src/main/features/cogseed_runtime/kernel/session-store';
const row = (content: string): NativeRuntimeTurnRecord => ({ type: 'turn', role: 'system', content, request_id: 'req-test', created_at: 'now' });
const scopeHash = 'a'.repeat(64);
describe('durable projection epoch', () => {
  it('proves every raw turn excluding itself and restores a continuous parent chain', () => {
    const rows = [row('system'), row('filtered')];
    const control = buildProjectionControl(rows, { epoch: 0, losses: [] }, { reason: 'prune', scopeHash, losses: [{ rawIndex: 1, retainedChars: 20 }] });
    expect(control).toMatchObject({ version: 1, epoch: 1, parentEpoch: 0, throughRawRecord: 2, sourceDigest: rawPromptSourceDigest(rows) });
    rows.push({ ...row(''), projection_control: control });
    expect(restorePromptEpoch(rows)).toMatchObject({ epoch: 1, invalid: false });
    expect(hasNewProjectionLoss(restorePromptEpoch(rows), [{ rawIndex: 1, retainedChars: 20 }])).toBe(false);
    expect(hasNewProjectionLoss(restorePromptEpoch(rows), [{ rawIndex: 1, retainedChars: 10 }])).toBe(true);
    rows.push(row('ordinary append'));
    expect(restorePromptEpoch(rows).epoch).toBe(1);
    rows[0].content = 'rewritten';
    expect(restorePromptEpoch(rows)).toMatchObject({ epoch: 0, invalid: true });
  });
  it('does not trust a cursor counting blocks or a broken parent', () => {
    const rows = [row('a')];
    const control = buildProjectionControl(rows, { epoch: 0, losses: [] }, { reason: 'prune', scopeHash, losses: [] });
    for (const corrupt of [{ ...control, throughRawRecord: 0 }, { ...control, parentEpoch: 7 }]) {
      expect(restorePromptEpoch([...rows, { ...row(''), projection_control: corrupt }]).epoch).toBe(0);
    }
  });
});
