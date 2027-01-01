// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { createCogSeedIpcService } from '../../../../src/main/features/cogseed_backend/ipc-service';
import type { CogSeedSessionRecord, CogSeedTaskRecord } from '../../../../src/main/features/cogseed_backend/types';

const TEST_UID = 'user-a';

let sessionRecords: Array<Record<string, unknown>> = [];
let sessionReadError: Error | null = null;

vi.mock('../../../../src/main/features/cogseed_runtime/kernel/session-store', () => ({
  async readNativeRuntimeSession() {
    if (sessionReadError) throw sessionReadError;
    return { header: { type: 'header' }, records: sessionRecords };
  },
}));

vi.mock('../../../../src/main/features/cogseed_backend/browser-manager', async () => {
  // Real gate logic for public URLs: only http(s), no credentials, no local hosts.
  const actual = await vi.importActual<typeof import('../../../../src/main/features/cogseed_backend/browser-manager')>(
    '../../../../src/main/features/cogseed_backend/browser-manager',
  );
  return actual;
});

let injectedAssets: Array<Record<string, unknown>> = [];
vi.mock('../../../../src/main/features/cognition/injection-receipt', () => ({
  async listInjectionReceipts() { return injectedAssets; },
}));

const session: CogSeedSessionRecord = {
  schemaVersion: 1,
  sessionId: 'cogseed-session-gconv-conv-a',
  runtimeSessionId: 'mruntime-conv-a',
  ownerId: TEST_UID,
  createdAt: '2026-11-23T00:00:00.000Z',
  updatedAt: '2026-11-23T00:00:00.000Z',
  sessionKind: 'member_agent',
  actorRole: 'member_agent',
  actorId: 'dev-progress',
  conversationId: 'conv-a',
  displayName: 'Release audit',
  lifecycleState: 'active',
  roster: [],
};

function task(over: Partial<CogSeedTaskRecord> = {}): CogSeedTaskRecord {
  return {
    schemaVersion: 1,
    taskId: 'cogseed-task-a',
    sessionId: session.sessionId,
    runtimeSessionId: session.runtimeSessionId,
    requestId: 'req-a',
    ownerId: TEST_UID,
    status: 'completed',
    task: 'Release audit',
    conversationId: 'conv-a',
    agentId: 'dev-progress',
    executionKind: 'cogseed-native',
    createdAt: '2026-11-23T00:00:00.000Z',
    updatedAt: '2026-11-23T00:01:00.000Z',
    ...over,
  };
}

function serviceFor(taskRecord: CogSeedTaskRecord | null) {
  return createCogSeedIpcService({
    controller: {} as never,
    readTask: (async () => taskRecord) as never,
    listTasks: (async () => (taskRecord ? [taskRecord] : [])) as never,
    listSessions: (async () => [session]) as never,
    readSession: (async () => session) as never,
    readEvents: (async () => []) as never,
    readCoordination: (async () => null) as never,
    readWorkflowRun: async () => null,
    readWorkflowContext: async () => null,
    readWorkflowEvents: async () => [],
  });
}

function toolTurn(name: string, input: Record<string, unknown>, resultContent = '{}', requestId = 'req-a') {
  return {
    type: 'turn',
    request_id: requestId,
    role: 'tool',
    content: '',
    created_at: '2026-11-23T00:00:30.000Z',
    tool: { name, input, result: { content: resultContent, isError: false } },
  };
}

beforeEach(() => {
  sessionRecords = [];
  sessionReadError = null;
  injectedAssets = [];
});

describe('task evidence projection', () => {
  it('records only public pages the task actually opened', async () => {
    sessionRecords = [
      toolTurn('browser_open', { url: 'https://example.com/releases' }),
      toolTurn('browser_open', { url: 'http://localhost:3000/admin' }),
      toolTurn('browser_open', { url: 'file:///etc/passwd' }),
    ];
    const evidence = await serviceFor(task()).evidence(TEST_UID, { taskId: 'cogseed-task-a' });
    expect(evidence.pages.map((page) => page.url)).toEqual(['https://example.com/releases']);
  });

  it('separates observations from screenshots and checks the file still exists', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-evidence-'));
    const present = path.join(dir, 'shot.png');
    fs.writeFileSync(present, 'x');
    try {
      sessionRecords = [
        toolTurn('browser_snapshot', { maxChars: 2000 }),
        toolTurn('browser_screenshot', { path: 'shot.png' }, JSON.stringify({ path: present })),
        toolTurn('browser_screenshot', { path: 'gone.png' }, JSON.stringify({ path: path.join(dir, 'gone.png') })),
      ];
      const evidence = await serviceFor(task()).evidence(TEST_UID, { taskId: 'cogseed-task-a' });
      expect(evidence.snapshots).toHaveLength(3);
      expect(evidence.snapshots[0]).toMatchObject({ kind: 'snapshot' });
      expect(evidence.snapshots.find((item) => item.path === present)).toMatchObject({ kind: 'screenshot', exists: true });
      expect(evidence.snapshots.find((item) => item.path?.endsWith('gone.png'))).toMatchObject({ exists: false });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads the per-file publish receipt instead of assuming success', async () => {
    sessionRecords = [
      toolTurn('publish_outputs', {}, JSON.stringify({
        published: 2,
        results: [
          { path: '/work/out/release-audit.md', status: 'added' },
          { path: '/work/out/release-audit.json', status: 'failed', reason: 'outside_roots' },
        ],
      })),
      toolTurn('publish_outputs', {}, 'not json'),
    ];
    const evidence = await serviceFor(task()).evidence(TEST_UID, { taskId: 'cogseed-task-a' });
    expect(evidence.publishes).toEqual([
      { path: '/work/out/release-audit.md', status: 'added' },
      { path: '/work/out/release-audit.json', status: 'failed', reason: 'outside_roots' },
    ]);
  });

  it('isolates tasks sharing a session and includes all recorded continuations', async () => {
    const publish = (requestId: string, file: string) => toolTurn('publish_outputs', {}, JSON.stringify({
      requested: 1, results: [{ path: file, status: 'added' }],
    }), requestId);
    sessionRecords = [
      publish('req-previous-task', '/work/other-task.md'),
      toolTurn('browser_open', { url: 'https://example.com/other-task' }, '{}', 'req-previous-task'),
      publish('req-first-resume', '/work/first-resume.md'),
      publish('req-last-resume', '/work/final.md'),
    ];
    const waiting = await serviceFor(task({ status: 'waiting_user' })).evidence(TEST_UID, { taskId: 'cogseed-task-a' });
    expect(waiting.publishes).toEqual([]);
    expect(waiting.pages).toEqual([]);
    const completed = await serviceFor(task({
      resumeRequestIds: ['req-first-resume', 'req-last-resume'],
      lastResumeRequestId: 'req-last-resume',
    })).evidence(TEST_UID, { taskId: 'cogseed-task-a' });
    expect(completed.publishes.map(file => file.path)).toEqual(['/work/first-resume.md', '/work/final.md']);
  });

  it('reports an unreadable session as unavailable rather than as no evidence', async () => {
    sessionReadError = new Error('ENOENT: session missing');
    const evidence = await serviceFor(task()).evidence(TEST_UID, { taskId: 'cogseed-task-a' });
    expect(evidence).toMatchObject({ taskId: 'cogseed-task-a', pages: [], snapshots: [], publishes: [] });
    expect(evidence.unavailable).toContain('ENOENT');
  });

  it('reports the assets the run actually loaded, with their versions', async () => {
    injectedAssets = [
      { taskRunId: 'cogseed-task-a', assetId: 'aa-release-rule', assetVersion: 'v3', status: 'injected', channel: 'runtime' },
      { taskRunId: 'cogseed-task-a', assetId: 'aa-release-rule', assetVersion: 'v3', status: 'injected', channel: 'runtime' },
      { taskRunId: 'cogseed-task-a', assetId: 'aa-skipped', assetVersion: 'v1', status: 'omitted' },
    ];
    const evidence = await serviceFor(task()).evidence(TEST_UID, { taskId: 'cogseed-task-a' });
    // Only real injections, deduped by asset+version — this is what the user
    // is asked to confirm as a rule for the Bot.
    expect(evidence.assets).toEqual([{ assetId: 'aa-release-rule', assetVersion: 'v3', channel: 'runtime' }]);
  });

  it('rejects an unknown task', async () => {
    await expect(serviceFor(null).evidence(TEST_UID, { taskId: 'cogseed-task-a' })).rejects.toThrow();
    await expect(serviceFor(task()).evidence(TEST_UID, { taskId: '../escape' })).rejects.toThrow();
  });
});
