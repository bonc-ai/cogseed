import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpDir: string;
let previousWorkspaceRoot: string | undefined;

beforeEach(() => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-review-'));
  previousWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
});

afterEach(() => {
  if (previousWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWorkspaceRoot;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function episode(toolCalls: Array<{ name: string; status?: 'ok' | 'error' | 'unknown' }> = []) {
  return {
    schemaVersion: 1 as const,
    ownerId: 'review-user',
    id: 'kse-run-review',
    sessionId: 'mruntime-review',
    k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] },
    s: {},
    t: { userGoal: 'Create a reliable report.', constraints: [] },
    a: { toolCalls, agentActions: [] },
    r: { status: 'completed' as const, finalText: 'Done.', producedFiles: [] },
    evidenceRefs: [{ kind: 'execution' as const, id: 'run-review' }],
    createdAt: '2026-08-05T00:00:00.000Z',
    updatedAt: '2026-08-05T00:00:00.000Z',
  };
}

describe('KSTAR review and Recall bridge', () => {
  it('keeps initial review unclear when expectation or verification evidence is missing', async () => {
    const { createInitialKstarReview } = await import('../../../../src/main/features/kstar/review-service');
    expect(createInitialKstarReview(episode())).toMatchObject({
      id: 'ksr-kse-run-review',
      deltaR: 'unknown',
      deltaA: 'unknown',
      outcome: 'unclear',
      attribution: 'unclear',
      confidence: 0,
    });
  });

  it('preserves the original task boundary instead of widening a goal to a general scope', async () => {
    const { sourceTaskBoundary } = await import('../../../../src/main/features/recall/scope-policy');
    for (const task of ['审查 Group Chat 消息路由', '修复 OAuth 回调函数缺陷', '生成一份架构审查报告']) {
      expect(sourceTaskBoundary(task)).toBe(task);
    }
    expect(sourceTaskBoundary('general')).toBeUndefined();
    expect(sourceTaskBoundary('*')).toBeUndefined();
  });
});
