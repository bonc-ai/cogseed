import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

let root: string;
let previous: string | undefined;
const uid = 'skill-formation-user';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-skill-formation-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});
afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

function candidate(extra: Record<string, unknown> = {}) {
  return {
    id: 'cand-skill-1', status: 'pending_review', judgment: '整理材料时先分类，再合并，最后复核。', summary: '材料整理三步法',
    value: '适用于会议材料整理。', suggestedType: 'skill_method', suggestedScope: 'general', suggestedAction: 'create',
    risk: 'low', sourceRefs: [], evidenceRefs: [], createdAt: '2026-11-10T00:00:00Z', updatedAt: '2026-11-10T00:00:00Z',
    ...extra,
  } as never;
}

describe('cognition/skill-formation — candidate write authority', () => {
  it('refuses an unpersisted candidate instead of manufacturing a package and authority', async () => {
    const { writeSkillFromCandidate, skillIdForCandidate } = await import('../../../../src/main/features/cognition/skill-formation');
    await expect(writeSkillFromCandidate(uid, candidate(), { actor: 'user' })).rejects.toThrow();
    expect(fs.existsSync(path.join(root, uid, 'cloud', 'skills', skillIdForCandidate(candidate())))).toBe(false);
  });
});
