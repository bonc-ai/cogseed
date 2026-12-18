// DS-03 wiring proof: real job-store/gate/session facts through the original
// Main aggregation. Storage and original-owner boundaries are the only mocks;
// record shapes are the real production types.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const UID = 'ds03-wiring-user';
const CID = 'ds03-wiring-conversation';
let workspace: string;
let previousRoot: string | undefined;

function iso(at: number): string { return new Date(Date.UTC(2026, 11, 1, 0, 0, at)).toISOString(); }

function session(overrides: Record<string, unknown> = {}): any {
  return {
    schemaVersion: 1, sessionId: 'cogseed-session-wiring', runtimeSessionId: 'mruntime-wiring',
    ownerId: UID, conversationId: CID, createdAt: iso(0), updatedAt: iso(9),
    sessionKind: 'generic', actorRole: 'commander', lifecycleState: 'active', ...overrides,
  };
}

function task(overrides: Record<string, unknown> = {}): any {
  return {
    schemaVersion: 1, taskId: 'cogseed-task-wiring', sessionId: 'cogseed-session-wiring',
    runtimeSessionId: 'mruntime-wiring', requestId: 'req-wiring', ownerId: UID,
    status: 'completed', task: 'Wire proof task', conversationId: CID, agentId: 'wiring-agent',
    executionKind: 'cogseed-native', executionId: 'cogseed-exec-wiring', createdAt: iso(1), updatedAt: iso(2), ...overrides,
  };
}

async function createService(deps: Record<string, unknown>) {
  const { createCogSeedIpcService } = await import('../../../../src/main/features/cogseed_backend/ipc-service');
  return createCogSeedIpcService(deps as any);
}

async function writeJob(job: Record<string, unknown>): Promise<void> {
  const store = await import('../../../../src/main/features/p3394_bridge/background-job-store');
  const record: any = {
    job_id: 'bg-codex-task-wiring', peer: 'codex', reply_endpoint: 'http://127.0.0.1:1', reply_token: 'token',
    deadline: iso(3600), state: 'pending', accepted_at: iso(1), updated_at: iso(2),
    session_id: 'wire-session', conversation_id: CID, task_id: 'tsk-msg-wiring',
    hostBinding: { uid: UID, cid: CID, actorId: 'wiring-agent', turnId: 'turn-wiring', executionId: 'cogseed-exec-wiring', observedTaskId: 'cogseed-task-wiring', rootTaskId: 'cogseed-task-wiring' },
    outboundWire: { message_id: 'msg-wiring', session_id: 'wire-session', task_id: 'tsk-msg-wiring', sender_id: 'cogseed', recipient_ids: ['codex'] },
    ...job,
  };
  if (job.conversation_id) record.hostBinding.cid = job.conversation_id;
  if (job.hostBinding === null) { delete record.hostBinding; delete record.outboundWire; }
  store.saveBackgroundJobs(UID, [record]);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso(10)));
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ds03-main-wiring-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = workspace;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
});

afterEach(() => {
  vi.useRealTimers();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('DS-03 Main wiring: background liveness', () => {
  it('presents background as running only with a real pending job for the same task/conversation', async () => {
    await writeJob({ state: 'pending' });
    const background = task({ status: 'background', backgroundJobId: 'bg-codex-task-wiring', updatedAt: iso(5) });
    const service = await createService({
      listTasks: vi.fn(async () => [background]),
      readSession: vi.fn(async () => session({ activeTaskId: background.taskId })),
      isConversationAvailable: vi.fn(async () => true),
      countConversationAgents: vi.fn(async () => 1),
    });
    const result = await service.collaborationSnapshot(UID, { taskId: background.taskId });
    expect(result.presentation.presentedState).toBe('background');
    expect(result.presentation.executionState).toBe('background');
  });

  it('keeps a residual background task as needs-verification without live job evidence', async () => {
    await writeJob({ state: 'finished' });
    const background = task({ status: 'background', backgroundJobId: 'bg-codex-task-wiring', updatedAt: iso(5) });
    const service = await createService({
      listTasks: vi.fn(async () => [background]),
      readSession: vi.fn(async () => session({ activeTaskId: background.taskId })),
      isConversationAvailable: vi.fn(async () => true),
      countConversationAgents: vi.fn(async () => 1),
    });
    expect((await service.collaborationSnapshot(UID, { taskId: background.taskId })).presentation.presentedState)
      .toBe('needs-verification');
    // A pending job that belongs to another task/conversation cannot confirm it.
    await writeJob({ state: 'pending', task_id: 'another-task' });
    expect((await service.collaborationSnapshot(UID, { taskId: background.taskId })).presentation.presentedState)
      .toBe('needs-verification');
    await writeJob({ state: 'pending', deadline: iso(5) });
    expect((await service.collaborationSnapshot(UID, { taskId: background.taskId })).presentation.presentedState).toBe('needs-verification');
    await writeJob({ state: 'pending', hostBinding: null });
    expect((await service.collaborationSnapshot(UID, { taskId: background.taskId })).presentation.presentedState).toBe('needs-verification');
    await writeJob({ state: 'pending', conversation_id: 'another-conversation' });
    expect((await service.collaborationSnapshot(UID, { taskId: background.taskId })).presentation.presentedState)
      .toBe('needs-verification');
  });
});

describe('DS-03 Main wiring: needs_review gate', () => {
  const gate = (status: string) => ({
    id: 'gate-wiring-1', run_id: 'workflow-run-wiring', step_id: 'step-1', name: 'Review gate',
    status, checks: [], blocks_workflow: true, created_at: iso(2),
  });

  async function gatedService(status: string, taskFields: Record<string, unknown> = {}, gateFields: Record<string, unknown> = {}) {
    const waiting = task({
      taskId: 'cogseed-task-gated', status: 'waiting_user', coordinationId: 'coordination-wiring',
      updatedAt: iso(4), ...taskFields,
    });
    return {
      waiting,
      service: await createService({
        listTasks: vi.fn(async () => [waiting]),
        readSession: vi.fn(async () => session({ activeTaskId: waiting.taskId })),
        isConversationAvailable: vi.fn(async () => true),
        countConversationAgents: vi.fn(async () => 1),
        readCoordination: vi.fn(async () => ({
          coordinationId: 'coordination-wiring', workflowRunId: 'workflow-run-wiring', childTaskIds: [],
        })),
        readWorkflowRun: vi.fn(async () => ({
          id: 'workflow-run-wiring', context_id: 'workflow-context-wiring', status: 'running', steps: [],
        })),
        readWorkflowContext: vi.fn(async () => ({
          version: 1, id: 'workflow-context-wiring', cid: CID, run_id: 'workflow-run-wiring',
          objective: 'wire', phase: 'review', revision: 1, constraints: [], facts: [], decisions: [],
          open_questions: [], risks: [], artifacts: [], agent_outputs: {}, proposals: [], conflicts: [],
          updated_at: iso(3), gates: [{ ...gate(status), ...gateFields }],
        })),
        readWorkflowEvents: vi.fn(async () => []),
      }),
    };
  }

  it('maps a real needs_review gate record to the original approval entry', async () => {
    const { waiting, service } = await gatedService('needs_review');
    const result = await service.collaborationSnapshot(UID, { taskId: waiting.taskId });
    expect(result.reviews).toEqual([expect.objectContaining({ gateId: 'gate-wiring-1', status: 'needs_review' })]);
    expect(result.presentation.waitingFor).toMatchObject({
      who: 'user', what: 'approval', entry: 'review-gate', gateId: 'gate-wiring-1',
    });
    expect(result.presentation.blockedBy).toBe('gate');
    expect(result.actions.abort).toBe(true);
  });

  it('does not turn a nonblocking gate into a task blocker', async () => {
    const { waiting, service } = await gatedService('needs_review', {}, { blocks_workflow: false });
    const result = await service.collaborationSnapshot(UID, { taskId: waiting.taskId });
    expect(result.presentation.blockedBy).toBeUndefined();
    expect(result.presentation.waitingFor?.entry).not.toBe('review-gate');
  });

  it('exposes a blocking approval for a running task while preserving a real native form wait', async () => {
    const running = await gatedService('needs_review', { status: 'running' });
    expect((await running.service.collaborationSnapshot(UID, { taskId: running.waiting.taskId })).presentation.waitingFor)
      .toMatchObject({ entry: 'review-gate', gateId: 'gate-wiring-1' });
    const { makeDirectNativeFormWait } = await import('../../../../src/main/features/cogseed_backend/native-form-record');
    const formTask = task({ taskId: 'cogseed-task-gated', status: 'waiting_user', groupChatRunId: 'run-form', groupChatSourceMessageId: 'source-form' });
    const { validateAgentInputs } = await import('../../../../src/main/features/agents');
    const wait = makeDirectNativeFormWait(formTask, validateAgentInputs([{ id: 'note', label: 'Note', type: 'text' }]), 'please fill');
    const form = await gatedService('needs_review', { ...formTask, nativeFormWait: wait });
    expect((await form.service.collaborationSnapshot(UID, { taskId: form.waiting.taskId })).presentation.waitingFor)
      .toMatchObject({ entry: 'native-form', formId: wait.formId, messageId: wait.messageId });
  });

  it('does not claim an approval entry for a non-pending gate', async () => {
    const { waiting, service } = await gatedService('approved');
    const result = await service.collaborationSnapshot(UID, { taskId: waiting.taskId });
    expect(result.presentation.waitingFor).toMatchObject({ what: 'unknown', entry: 'task-detail' });
    expect(result.presentation.blockedBy).toBeUndefined();
  });
});

describe('DS-03 Main wiring: session current root', () => {
  it('uses the host activeTaskId (root) over a newer child and keeps explicit history addressable', async () => {
    const rootTask = task({ taskId: 'cogseed-task-root-current', status: 'running', updatedAt: iso(3) });
    const child = task({
      taskId: 'cogseed-task-child-newer', status: 'completed', parentTaskId: rootTask.taskId,
      sessionId: 'cogseed-session-wiring', updatedAt: iso(6),
    });
    const older = task({ taskId: 'cogseed-task-old-history', status: 'completed', updatedAt: iso(2) });
    const hostSession = session({ activeTaskId: rootTask.taskId });
    const service = await createService({
      listSessions: vi.fn(async () => [hostSession]),
      readSession: vi.fn(async () => hostSession),
      listTasks: vi.fn(async () => [rootTask, child, older]),
      isConversationAvailable: vi.fn(async () => true),
      countConversationAgents: vi.fn(async () => 1),
    });
    const summary = await service.sessionListProjection(UID);
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({ latestTaskId: rootTask.taskId, latestStatus: 'running' });
    const snapshot = await service.collaborationSnapshot(UID, { sessionId: hostSession.sessionId });
    expect(snapshot.task?.taskId).toBe(rootTask.taskId);
    // An explicit historical task request still resolves that exact record.
    const historical = await service.collaborationSnapshot(UID, { taskId: older.taskId });
    expect(historical.task?.taskId).toBe(older.taskId);
  });

  it('resolves a host active child to its own verified root', async () => {
    const root = task({ taskId: 'cogseed-task-root-current', status: 'running', updatedAt: iso(2) });
    const child = task({ taskId: 'cogseed-task-child-active', status: 'running', parentTaskId: root.taskId, updatedAt: iso(6) });
    const host = session({ activeTaskId: child.taskId });
    const service = await createService({ listTasks: async () => [root, child], listSessions: async () => [host], readSession: async () => host, isConversationAvailable: async () => true, countConversationAgents: async () => 1 });
    expect((await service.sessionListProjection(UID))[0].latestTaskId).toBe(root.taskId);
    expect((await service.collaborationSnapshot(UID, { sessionId: host.sessionId })).task?.taskId).toBe(root.taskId);
    expect((await service.collaborationSnapshot(UID, { taskId: child.taskId })).task?.taskId).toBe(child.taskId);
  });

  it('lets a legitimately newer planned root be current without demoting planned by enum', async () => {
    const completed = task({ taskId: 'cogseed-task-old-completed', status: 'completed', updatedAt: iso(2) });
    const planned = task({ taskId: 'cogseed-task-new-plan', status: 'planned', updatedAt: iso(5) });
    const hostSession = session();
    const service = await createService({
      listSessions: vi.fn(async () => [hostSession]),
      readSession: vi.fn(async () => hostSession),
      listTasks: vi.fn(async () => [completed, planned]),
      isConversationAvailable: vi.fn(async () => true),
      countConversationAgents: vi.fn(async () => 1),
    });
    const summary = await service.sessionListProjection(UID);
    expect(summary[0]).toMatchObject({ latestTaskId: planned.taskId, latestStatus: 'planned' });
    const snapshot = await service.collaborationSnapshot(UID, { sessionId: hostSession.sessionId });
    expect(snapshot.task?.taskId).toBe(planned.taskId);
  });
});
