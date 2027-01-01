import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const projectionStorageFaults = vi.hoisted(() => ({
  failCommitAfterSideEffect: false,
  sideEffectCompleted: false,
}));

vi.mock('../../../../src/main/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/storage')>();
  return {
    ...actual,
    writeJson: async (...args: Parameters<typeof actual.writeJson>) => {
      const [file] = args;
      if (projectionStorageFaults.failCommitAfterSideEffect
        && projectionStorageFaults.sideEffectCompleted
        && String(file).includes(`${path.sep}_projections${path.sep}`)) {
        projectionStorageFaults.failCommitAfterSideEffect = false;
        throw new Error('simulated projection state commit failure');
      }
      return actual.writeJson(...args);
    },
  };
});

let tmpDir: string;
let previousWorkspaceRoot: string | undefined;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-group-chat-projection-'));
  previousWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  projectionStorageFaults.failCommitAfterSideEffect = false;
  projectionStorageFaults.sideEffectCompleted = false;
});

afterEach(() => {
  if (previousWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWorkspaceRoot;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('CogSeed Group Chat projection bridge', () => {
  it('maps Backend event kinds to the existing Group Chat process schema used by renderer and messaging', async () => {
    const { groupChatProcessDataForProjection } = await import('../../../../src/main/features/cogseed_backend/group-chat-projection');
    expect(groupChatProcessDataForProjection('model.delta', { text: 'hello' })).toEqual({ type: 'delta', text: 'hello' });
    expect(groupChatProcessDataForProjection('tool.started', { name: 'read_file' })).toEqual({
      type: 'event',
      event: { stream: 'tool', data: { phase: 'start', name: 'read_file' } },
    });
    expect(groupChatProcessDataForProjection('tool.finished', { name: 'read_file', isError: false })).toEqual({
      type: 'event',
      event: { stream: 'tool', data: { phase: 'end', name: 'read_file', isError: false } },
    });
    expect(groupChatProcessDataForProjection('task.started', { kind: 'task.completed' })).toEqual({
      type: 'event',
      event: { stream: 'runtime', data: { kind: 'task.started' } },
    });
    expect(groupChatProcessDataForProjection('artifact', {
      uri: 'p3394-object:sha256:abc', digest: 'abc', name: 'report.md', media_type: 'text/markdown',
    })).toEqual({
      type: 'event',
      event: {
        stream: 'runtime',
        data: { uri: 'p3394-object:sha256:abc', digest: 'abc', name: 'report.md', media_type: 'text/markdown', kind: 'artifact' },
      },
    });
  });

  it('keeps the Group Chat event stream active for a projected Backend task until its terminal event', async () => {
    const chats = await import('../../../../src/main/features/chats');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const { cogseedGroupChatProjection } = await import('../../../../src/main/features/cogseed_backend/group-chat-projection');
    (await import('../../../../src/main/features/users')).activateUser('projection-live-user');
    const conversation = await chats.createConversation('projection-live-user', { title: 'Projected task lifecycle' });
    const cid = conversation.conversation_id;
    const base = {
      userId: 'projection-live-user',
      conversationId: cid,
      agentId: 'agent-projection-live',
      taskId: 'cogseed-task-projection-live',
      sessionId: 'cogseed-session-projection-live',
    };

    await expect(cogseedGroupChatProjection.project({
      ...base,
      event: { eventId: 'cogseed-event-projection-started', type: 'task.started', payload: { kind: 'task.completed' } },
    })).resolves.toBe('projected');

    expect(bus.isQuiescent(base.userId, cid)).toBe(false);
    expect(bus.runtimeSnapshot(base.userId, cid)).toEqual(expect.objectContaining({
      processing: true,
      activeTurns: [expect.objectContaining({
        actor: base.agentId,
        turn_id: base.taskId,
      })],
    }));

    await expect(cogseedGroupChatProjection.project({
      ...base,
      event: { eventId: 'cogseed-event-projection-completed-empty', type: 'task.completed', payload: { text: '' } },
    })).resolves.toBe('projected');

    expect(bus.isQuiescent(base.userId, cid)).toBe(true);
    const groupChat = await import('../../../../src/main/features/group_chat');
    expect(await groupChat.readMessages(base.userId, cid)).toEqual([]);
    await bus.dropConv(base.userId, cid);
  });

  it.each([false, true])('settles projected run bookkeeping and wakes Commander only when explicitly owed: %s', async (reportRequested) => {
    const chats = await import('../../../../src/main/features/chats');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const groupChat = await import('../../../../src/main/features/group_chat');
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const { cogseedGroupChatProjection } = await import('../../../../src/main/features/cogseed_backend/group-chat-projection');
    const userId = 'projection-run-ledger-user';
    (await import('../../../../src/main/features/users')).activateUser(userId);
    const agentId = 'agent-projection-run-ledger';
    const conversation = await chats.createConversation(userId, { title: 'Projected run ledger' });
    const cid = conversation.conversation_id;
    const run = await store.createRun({
      uid: userId,
      cid,
      submittedText: '让 backend Agent 完成任务',
      memberAgentIds: [agentId],
      mentionAgentIds: [agentId],
    });
    if (reportRequested) await store.requestActorReport(userId, cid, run!.run_id);
    const base = {
      userId,
      conversationId: cid,
      agentId,
      taskId: 'cogseed-task-projection-run-ledger',
      sessionId: 'cogseed-session-projection-run-ledger',
      groupChatRunId: run!.run_id,
    };

    await cogseedGroupChatProjection.project({
      ...base,
      event: { eventId: 'projection-run-ledger-start', type: 'task.started', payload: {} },
    });
    await cogseedGroupChatProjection.project({
      ...base,
      event: {
        eventId: 'projection-run-ledger-complete',
        type: 'task.completed',
        payload: { text: 'backend contribution' },
      },
    });

    const settled = await store.readRun(userId, cid, run!.run_id);
    // Projection covers both direct user requests and parent-owned dispatches.
    // Only the latter owe a Commander model round; both keep host accounting.
    expect(settled?.actor_report_enqueued === true).toBe(reportRequested);
    expect(settled).toMatchObject({
      status: 'completed',
      actors: [{
        agent_id: agentId,
        terminal: 'done',
        produced: { messages: 1, artifacts: [] },
      }],
      summary: {
        contributed: [{ agent_id: agentId, messages: 1, artifacts: [] }],
        missing: [],
      },
    });
    const messages = await groupChat.readMessages(userId, cid);
    expect(messages.filter((message) => message.run_id === run!.run_id)).toEqual([
      expect.objectContaining({ from: agentId, text: 'backend contribution' }),
      expect.objectContaining({
        from: 'commander',
        run_summary: expect.objectContaining({ run_id: run!.run_id, status: 'completed' }),
      }),
    ]);
    await bus.dropConv(userId, cid);
  });

  it.each(['transcript_correction_incomplete', 'transcript_confirmation_required', 'transcript_scope_mismatch'])('keeps the durable collaboration summary incomplete for %s', async (code) => {
    const chats = await import('../../../../src/main/features/chats');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const groupChat = await import('../../../../src/main/features/group_chat');
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const { cogseedGroupChatProjection } = await import('../../../../src/main/features/cogseed_backend/group-chat-projection');
    const userId = 'projection-correction-user';
    (await import('../../../../src/main/features/users')).activateUser(userId);
    const agentId = 'agent-correction';
    const conversation = await chats.createConversation(userId, { title: 'Correction gate regression' });
    const cid = conversation.conversation_id;
    const run = await store.createRun({ uid: userId, cid, submittedText: 'Summarize meeting', memberAgentIds: [agentId], mentionAgentIds: [agentId] });
    const base = { userId, conversationId: cid, agentId, taskId: `cogseed-task-${cid}`, sessionId: `cogseed-session-${cid}`, groupChatRunId: run!.run_id };
    await cogseedGroupChatProjection.project({ ...base, event: { eventId: `start-${cid}`, type: 'task.started', payload: {} } });
    const detail = code === 'transcript_confirmation_required' ? '- 「原词」 → 「建议词」 (1)\n  原始上下文' : 'Correction not complete';
    await cogseedGroupChatProjection.project({ ...base, event: { eventId: `stop-${cid}`, type: 'task.failed', payload: { code, error: detail } } });
    expect((await store.readRun(userId, cid, run!.run_id))?.status).not.toBe('completed');
    const messages = await groupChat.readMessages(userId, cid);
    expect(messages.find(message => message.from === agentId)).toMatchObject({ failure_code: code });
    if (code === 'transcript_confirmation_required') expect(messages.find(message => message.from === agentId)?.text).toContain(detail);
    expect(messages.some(message => message.run_summary?.status === 'completed')).toBe(false);
    await bus.dropConv(userId, cid);
  });

  it.each(['missing-prompt', 'conflicting-failure'] as const)('aligns durable reply and collaboration outcome: %s', async scenario => {
    const userId = 'projection-state-user', agentId = 'agent-state';
    (await import('../../../../src/main/features/users')).activateUser(userId);
    const { createConversation } = await import('../../../../src/main/features/chats');
    const { conversation_id: cid } = await createConversation(userId, { title: 'State reconciliation' });
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const { readMessages } = await import('../../../../src/main/features/group_chat');
    const run = await store.createRun({ uid: userId, cid, submittedText: 'Review', memberAgentIds: [agentId], mentionAgentIds: [agentId] });
    const runId = run!.run_id;
    const wait = scenario === 'missing-prompt';
    try {
      if (wait) {
        const { cogseedGroupChatProjection } = await import('../../../../src/main/features/cogseed_backend/group-chat-projection');
        const base = { userId, conversationId: cid, agentId, taskId: 'cogseed-task-state', sessionId: 'cogseed-session-state', groupChatRunId: runId };
        await cogseedGroupChatProjection.project({ ...base, event: { eventId: 'start-state', type: 'task.started', payload: {} } });
        await cogseedGroupChatProjection.project({ ...base, event: { eventId: 'wait-state', type: 'task.waiting_user', payload: { text: '  ' } } });
      } else {
        await bus.appendProjectedAgentMessage({ uid: userId, cid, runId, agentId, turnId: 'turn-state',
          text: 'Incomplete', terminalStatus: 'completed', failureKind: 'runtime', failureCode: 'connection_lost' });
      }
      const messages = (await readMessages(userId, cid)).filter(m => m.from === agentId);
      expect(messages).toHaveLength(1);
      expect(messages[0].terminal_status).toBe(wait ? 'waiting_input' : 'failed');
      expect(messages[0].text).not.toContain('cogseed.');
      if (wait) expect(messages[0].failure_kind).toBeUndefined();
      expect((await store.readRun(userId, cid, runId))?.actors[0]).toMatchObject({
        terminal: wait ? 'blocked' : 'failed', reason: wait ? 'waiting_user' : 'connection_lost',
      });
    } finally { await bus.dropConv(userId, cid); }
  });

  it('settles the active projected member on cancellation without manufacturing an answer', async () => {
    const userId = 'projection-cancel-user', agentId = 'cancel-agent';
    (await import('../../../../src/main/features/users')).activateUser(userId);
    const { createConversation } = await import('../../../../src/main/features/chats');
    const { conversation_id: cid } = await createConversation(userId, { title: 'Cancel' });
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const { readMessages } = await import('../../../../src/main/features/group_chat');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const { cogseedGroupChatProjection: projection } = await import('../../../../src/main/features/cogseed_backend/group-chat-projection');
    const run = await store.createRun({ uid: userId, cid, submittedText: 'Check', memberAgentIds: [agentId], mentionAgentIds: [agentId] });
    const base = { userId, conversationId: cid, agentId, taskId: 'cogseed-task-cancel', sessionId: 'cogseed-session-cancel', groupChatRunId: run!.run_id };
    try {
      await projection.project({ ...base, event: { eventId: 'cancel-start', type: 'task.started', payload: {} } });
      await projection.project({ ...base, event: { eventId: 'cancel-stop', type: 'task.cancelled', payload: {} } });
      expect(await projection.project({ ...base, event: { eventId: 'cancel-late', type: 'task.completed', payload: { text: 'late' } } })).toBe('dropped');
      expect((await readMessages(userId, cid)).some(row => row.from === agentId)).toBe(false);
      const persisted = await store.readRun(userId, cid, run!.run_id);
      expect(persisted?.actors[0]).toMatchObject({ terminal: 'stopped', reason: 'user_stopped' });
      expect(persisted?.status).toBe('stopped');
    } finally { await bus.dropConv(userId, cid); }
  });

  it('projects confirmation as waiting and resumes the same task in a fresh bubble exactly once', async () => {
    const { createCogSeedGroupChatProjection } = await import('../../../../src/main/features/cogseed_backend/group-chat-projection');
    const appendTerminalMessage = vi.fn(async (_input: unknown) => true);
    const projection = createCogSeedGroupChatProjection({
      conversationExists: async () => true,
      appendProcessEvent: vi.fn(async () => undefined),
      appendTerminalMessage,
    });
    const base = { userId: 'waiting-user', conversationId: 'waiting-cid', agentId: 'meeting-agent', taskId: 'cogseed-task-waiting', sessionId: 'cogseed-session-waiting' };
    await projection.project({ ...base, event: { eventId: 'start-initial', type: 'task.started', payload: {} } });
    await projection.project({ ...base, event: { eventId: 'wait-initial', type: 'task.waiting_user', payload: { text: 'Please choose corrections.' } } });
    expect(appendTerminalMessage).toHaveBeenLastCalledWith(expect.objectContaining({ terminalStatus: 'waiting_input', text: 'Please choose corrections.' }));
    const payload = { continuationRequestId: 'req-confirmation' };
    await projection.project({ ...base, event: { eventId: 'start-resume', type: 'task.started', payload } });
    const terminal = { ...base, event: { eventId: 'done-resume', type: 'task.completed' as const, payload: { ...payload, text: 'Minutes ready.' } } };
    await projection.project(terminal);
    expect(await projection.project(terminal)).toBe('duplicate');
    expect(appendTerminalMessage).toHaveBeenCalledTimes(2);
    expect(appendTerminalMessage.mock.calls[1][0]).toMatchObject({ terminalStatus: 'completed', text: 'Minutes ready.', turnId: 'cogseed-task-waiting-req-confirmation' });
  });

  it('shows the Agent ask instead of the raw candidate list when it answered a pending confirmation', async () => {
    const { createCogSeedGroupChatProjection } = await import('../../../../src/main/features/cogseed_backend/group-chat-projection');
    const appendTerminalMessage = vi.fn(async (_input: unknown) => true);
    const projection = createCogSeedGroupChatProjection({
      conversationExists: async () => true,
      appendProcessEvent: vi.fn(async () => undefined),
      appendTerminalMessage,
    });
    const base = { userId: 'reply-user', conversationId: 'reply-cid', agentId: 'meeting-agent', taskId: 'cogseed-task-reply', sessionId: 'cogseed-session-reply' };
    await projection.project({ ...base, event: { eventId: 'start-reply', type: 'task.started', payload: {} } });
    await projection.project({ ...base, event: { eventId: 'wait-reply', type: 'task.waiting_user', payload: {
      code: 'transcript_confirmation_required', error: '- 「机制」 → 「机智」 (1)\n  ctx', reply: '机制要改成机智吗？' } } });
    const text = (appendTerminalMessage.mock.lastCall![0] as { text: string }).text;
    expect(text).toContain('机制要改成机智吗？');
    expect(text).not.toContain('「机制」 → 「机智」');
  });

  it('lets deletion finish while a detached projection waits, then rejects every late side effect', async () => {
    const userId = 'projection-delete-race-user';
    const taskId = 'cogseed-task-projection-delete-race';
    const chats = await import('../../../../src/main/features/chats');
    const { fileEditLock } = await import('../../../../src/main/util/locks');
    const paths = await import('../../../../src/main/features/cogseed_backend/paths');
    const { createCogSeedGroupChatProjection } = await import(
      '../../../../src/main/features/cogseed_backend/group-chat-projection'
    );
    const conversation = await chats.createConversation(userId, { title: 'Projection deletion race' });
    const stateFile = paths.cogseedTaskProjectionFile(userId, taskId);
    let releaseStateLock!: () => void;
    let stateLockEntered!: () => void;
    const stateLockGate = new Promise<void>((resolve) => { releaseStateLock = resolve; });
    const stateLockStarted = new Promise<void>((resolve) => { stateLockEntered = resolve; });
    const heldStateLock = fileEditLock(stateFile).runExclusive(async () => {
      stateLockEntered();
      await stateLockGate;
    });
    await stateLockStarted;

    let existenceChecked!: () => void;
    const checked = new Promise<void>((resolve) => { existenceChecked = resolve; });
    const appendProcessEvent = vi.fn(async () => undefined);
    const appendTerminalMessage = vi.fn(async () => true);
    const projection = createCogSeedGroupChatProjection({
      async conversationExists(input) {
        const exists = Boolean(await chats.getConversation(input.userId, input.conversationId));
        existenceChecked();
        return exists;
      },
      appendProcessEvent,
      appendTerminalMessage,
    });
    const projecting = projection.project({
      userId,
      conversationId: conversation.conversation_id,
      agentId: 'agent-projection-delete-race',
      taskId,
      sessionId: 'cogseed-session-projection-delete-race',
      event: {
        eventId: 'cogseed-event-projection-delete-race',
        type: 'task.started',
        payload: {},
      },
    });
    await checked;
    await new Promise((resolve) => setImmediate(resolve));

    const deleting = chats.deleteConversation(userId, conversation.conversation_id);
    try {
      const deletionFinishedPromptly = await Promise.race([
        deleting.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 2_000)),
      ]);
      expect(deletionFinishedPromptly).toBe(true);
      expect(await deleting).toBe(true);
    } finally {
      releaseStateLock();
      await heldStateLock;
    }

    await expect(projecting).resolves.toBe('dropped');
    expect(appendProcessEvent).not.toHaveBeenCalled();
    expect(appendTerminalMessage).not.toHaveBeenCalled();
    expect(fs.existsSync(stateFile)).toBe(false);
    await expect(chats.getConversation(userId, conversation.conversation_id)).resolves.toBeNull();
    await new Promise((resolve) => setImmediate(resolve));
    expect(fs.existsSync(stateFile)).toBe(false);
  }, 10_000);

  it('does not duplicate a persisted terminal Agent message when projection retries after a partial failure', async () => {
    const chats = await import('../../../../src/main/features/chats');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    (await import('../../../../src/main/features/users')).activateUser('projection-retry-user');
    const conversation = await chats.createConversation('projection-retry-user', { title: 'Projected terminal retry' });
    const cid = conversation.conversation_id;
    const messageEvents: any[] = [];
    const unsubscribe = bus.subscribe('projection-retry-user', cid, (event) => {
      if (event.type === 'message') messageEvents.push(event);
    });
    const input = {
      uid: 'projection-retry-user',
      cid,
      agentId: 'agent-projection-retry',
      turnId: 'cogseed-task-projection-retry',
      text: 'one terminal answer',
      terminalStatus: 'completed' as const,
    };

    await Promise.all([bus.appendProjectedAgentMessage(input), bus.appendProjectedAgentMessage(input)]);
    await bus.appendProjectedAgentMessage(input);

    const groupChat = await import('../../../../src/main/features/group_chat');
    const messages = await groupChat.readMessages(input.uid, cid);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      from: input.agentId,
      turn_id: input.turnId,
      text: input.text,
    });
    expect(messageEvents).toHaveLength(1);
    unsubscribe();
    await bus.dropConv(input.uid, cid);
  });

  it('treats a user-deleted terminal reply as durable evidence after the projection marker commit fails', async () => {
    const chats = await import('../../../../src/main/features/chats');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const groupChat = await import('../../../../src/main/features/group_chat');
    const layout = await import('../../../../src/main/util/project-layout');
    const { createCogSeedGroupChatProjection } = await import('../../../../src/main/features/cogseed_backend/group-chat-projection');
    const userId = 'projection-deleted-retry-user';
    (await import('../../../../src/main/features/users')).activateUser(userId);
    const conversation = await chats.createConversation(userId, { title: 'Deleted projected terminal retry' });
    const cid = conversation.conversation_id;
    const messageEvents: unknown[] = [];
    const unsubscribe = bus.subscribe(userId, cid, (event) => {
      if (event.type === 'message') messageEvents.push(event);
    });
    const appendTerminalMessage = vi.fn(async (input: {
      userId: string;
      conversationId: string;
      agentId: string;
      turnId: string;
      text: string;
      terminalStatus?: 'completed' | 'failed';
    }) => {
      const appended = await bus.appendProjectedAgentMessage({
        uid: input.userId,
        cid: input.conversationId,
        agentId: input.agentId,
        turnId: input.turnId,
        text: input.text,
        ...(input.terminalStatus ? { terminalStatus: input.terminalStatus } : {}),
      });
      projectionStorageFaults.sideEffectCompleted = true;
      return Boolean(appended);
    });
    const projection = createCogSeedGroupChatProjection({ appendTerminalMessage });
    const input = {
      userId,
      conversationId: cid,
      agentId: 'agent-projection-deleted-retry',
      taskId: 'cogseed-task-projection-deleted-retry',
      executionId: 'cogseed-exec-projection-deleted-retry',
      sessionId: 'cogseed-session-projection-deleted-retry',
      event: {
        eventId: 'cogseed-event-projection-deleted-retry',
        type: 'task.completed' as const,
        payload: { text: 'one terminal answer' },
      },
    };

    projectionStorageFaults.failCommitAfterSideEffect = true;
    await expect(projection.project(input)).rejects.toThrow(/state commit failure/i);
    const visible = await groupChat.readMessages(userId, cid);
    expect(visible).toHaveLength(1);
    await expect(groupChat.deleteMessages(userId, cid, [visible[0].id])).resolves.toMatchObject({
      ok: true,
      deleted: [visible[0].id],
    });

    const afterDelete = fs.readFileSync(layout.conversationMessageFile(userId, cid), 'utf8')
      .split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    expect(afterDelete).toHaveLength(1);
    expect(afterDelete[0]).toMatchObject({
      id: visible[0].id,
      text: '',
      deleted_by_user: true,
      turn_id: input.executionId,
    });
    expect(afterDelete[0]).not.toHaveProperty('process');

    // A tombstone outside the recent history window still owns the turn.
    const padding = Array.from({ length: 10_000 }, (_, i) => ({
      id: 'pad' + i, from: 'user', to: ['owner'], text: 'pad', ts: new Date().toISOString(),
    }));
    fs.appendFileSync(layout.conversationMessageFile(userId, cid), padding.map(row => JSON.stringify(row)).join('\n') + '\n');
    await expect(projection.project(input)).resolves.toBe('projected');
    const afterRecovery = fs.readFileSync(layout.conversationMessageFile(userId, cid), 'utf8')
      .split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    expect(afterRecovery).toHaveLength(padding.length + 1);
    expect(afterRecovery.filter(row => row.turn_id === input.executionId)).toEqual(afterDelete);
    expect(messageEvents).toHaveLength(1);
    expect(appendTerminalMessage).toHaveBeenCalledTimes(2);

    unsubscribe();
    await bus.dropConv(userId, cid);
  });

  it('persists a Run Center task as one idempotent user message without dispatching a second executor', async () => {
    const chats = await import('../../../../src/main/features/chats');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const groupChat = await import('../../../../src/main/features/group_chat');
    const visibility = await import('../../../../src/main/features/group_chat/visibility');
    const conversation = await chats.createConversation('projection-run-center-user', {
      conversationId: 'run-center-projection-task',
      title: 'Run Center task',
      agentId: 'agent-run-center',
    });
    const input = {
      uid: 'projection-run-center-user',
      cid: conversation.conversation_id,
      agentId: 'agent-run-center',
      requestId: 'req-run-center-projection-task',
      text: 'Inspect the current change.',
    };

    await Promise.all([
      bus.appendProjectedUserTaskMessage(input),
      bus.appendProjectedUserTaskMessage(input),
    ]);
    await expect(bus.appendProjectedUserTaskMessage({
      ...input,
      agentId: 'agent-run-center-conflict',
      text: 'Conflicting task body.',
    })).rejects.toThrow(/payload conflict/i);

    expect(await groupChat.readMessages(input.uid, input.cid)).toEqual([
      expect.objectContaining({
        from: 'user',
        to: [input.agentId],
        text: input.text,
        action_request_id: input.requestId,
      }),
    ]);
    expect(await visibility.readSlice(input.uid, input.cid, input.agentId)).toEqual([
      expect.objectContaining({ from: 'user', text: input.text }),
    ]);
    expect(bus.isQuiescent(input.uid, input.cid)).toBe(true);
    const state = await import('../../../../src/main/features/group_chat/state');
    expect((await state.readMembers(input.uid, input.cid)).actors.some((actor) => actor.id === 'agent-run-center-conflict')).toBe(false);
    await bus.dropConv(input.uid, input.cid);
  });

  it('retries a terminal projection after a visibility slice write fails', async () => {
    const chats = await import('../../../../src/main/features/chats');
    const groupChat = await import('../../../../src/main/features/group_chat');
    const visibility = await import('../../../../src/main/features/group_chat/visibility');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const layout = await import('../../../../src/main/util/project-layout');
    (await import('../../../../src/main/features/users')).activateUser('projection-slice-retry-user');
    const conversation = await chats.createConversation('projection-slice-retry-user', { title: 'Projected slice retry' });
    const cid = conversation.conversation_id;
    const base = {
      userId: 'projection-slice-retry-user',
      conversationId: cid,
      agentId: 'agent-projection-slice-retry',
      taskId: 'cogseed-task-projection-slice-retry',
      sessionId: 'cogseed-session-projection-slice-retry',
    };
    const bridge = (await import('../../../../src/main/features/cogseed_backend/group-chat-projection')).cogseedGroupChatProjection;

    await expect(bridge.project({
      ...base,
      event: { eventId: 'cogseed-event-slice-started', type: 'task.started', payload: {} },
    })).resolves.toBe('projected');

    const brokenSlice = layout.conversationLayout(base.userId, cid).visibilityFile(base.agentId);
    fs.mkdirSync(brokenSlice, { recursive: true });
    await expect(bridge.project({
      ...base,
      event: { eventId: 'cogseed-event-slice-completed', type: 'task.completed', payload: { text: 'retryable answer' } },
    })).rejects.toThrow();
    fs.rmSync(brokenSlice, { recursive: true, force: true });

    await expect(bridge.project({
      ...base,
      event: { eventId: 'cogseed-event-slice-completed', type: 'task.completed', payload: { text: 'retryable answer' } },
    })).resolves.toBe('projected');

    expect(await groupChat.readMessages(base.userId, cid)).toHaveLength(1);
    expect(await groupChat.readMessages(base.userId, cid)).toEqual([expect.objectContaining({ text: 'retryable answer' })]);
    expect(await visibility.readSlice(base.userId, cid, base.agentId)).toEqual([expect.objectContaining({ text: 'retryable answer' })]);
    await bus.dropConv(base.userId, cid);
  });

  it('persists idempotency, emits process events, and rejects late terminal output', async () => {
    const processEvents: any[] = [];
    const messages: any[] = [];
    const { createCogSeedGroupChatProjection } = await import('../../../../src/main/features/cogseed_backend/group-chat-projection');
    const bridge = createCogSeedGroupChatProjection({
      conversationExists: vi.fn(async () => true),
      appendProcessEvent: vi.fn(async (input) => { processEvents.push(input); }),
      appendTerminalMessage: vi.fn(async (input) => { messages.push(input); }),
    });
    const base = {
      userId: 'projection-state-user',
      conversationId: 'cid-projection-state',
      agentId: 'agent-projection-state',
      taskId: 'cogseed-task-projection-state',
      executionId: 'cogseed-exec-projection-state',
      sessionId: 'cogseed-session-projection-state',
    };

    await expect(bridge.project({ ...base, event: { eventId: 'cogseed-event-delta', type: 'model.delta', payload: { text: 'working' } } })).resolves.toBe('projected');
    await expect(bridge.project({ ...base, event: { eventId: 'cogseed-event-terminal', type: 'task.completed', payload: { text: 'done' } } })).resolves.toBe('projected');
    await expect(bridge.project({ ...base, event: { eventId: 'cogseed-event-terminal', type: 'task.completed', payload: { text: 'done' } } })).resolves.toBe('duplicate');
    await expect(bridge.project({ ...base, event: { eventId: 'cogseed-event-late', type: 'model.delta', payload: { text: 'late' } } })).resolves.toBe('dropped');

    expect(processEvents).toHaveLength(1);
    expect(messages).toEqual([expect.objectContaining({
      agentId: 'agent-projection-state',
      turnId: 'cogseed-exec-projection-state',
      text: 'done',
      process: [],
    })]);
    expect(processEvents).toEqual([expect.objectContaining({ turnId: 'cogseed-exec-projection-state' })]);
  });

  it('streams all five native reply fragments but persists only canonical operations', async () => {
    const { createCogSeedGroupChatProjection } = await import('../../../../src/main/features/cogseed_backend/group-chat-projection');
    const live: any[] = [], messages: any[] = [];
    const bridge = createCogSeedGroupChatProjection({
      conversationExists: async () => true,
      appendProcessEvent: async (event) => { live.push(event); },
      appendTerminalMessage: async (message) => { messages.push(message); },
    });
    const base = { userId: 'w3-user', conversationId: '1399edbb5755', agentId: 'ecc7d75d6355',
      taskId: 'cogseed-task-59b11a416384', executionId: 'cogseed-exec-741d199fd9d2', sessionId: 'cogseed-session-w3' };
    const fragments = ['验收', '1128', '：', '4', '2'];
    await bridge.project({ ...base, event: { eventId: 'w3-start', type: 'task.started', payload: { kind: 'task.failed' } } });
    for (const [i, text] of fragments.entries()) await bridge.project({ ...base, event: { eventId: `w3-delta-${i}`, type: 'model.delta', payload: { text } } });
    const end = { ...base, event: { eventId: 'w3-done', type: 'task.completed' as const, payload: { text: fragments.join('') } } };
    await bridge.project(end);
    await bridge.project(end);
    expect(live.filter(e => e.kind === 'model.delta').map(e => e.data.text)).toEqual(fragments);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ text: '验收1128：42', process: [
      { type: 'event', event: { stream: 'runtime', data: { kind: 'task.started' } } },
    ] });
    const paths = await import('../../../../src/main/features/cogseed_backend/paths');
    const state = JSON.parse(fs.readFileSync(paths.cogseedTaskProjectionFile(base.userId, base.taskId), 'utf8'));
    expect(state.process).toEqual(messages[0].process);
    expect(state.processedEventIds).toHaveLength(7);
  });

  it.each(['task.failed', 'task.waiting_user'] as const)('retains undelivered partial reply once at a native exceptional terminal: %s', async type => {
    const { createCogSeedGroupChatProjection } = await import('../../../../src/main/features/cogseed_backend/group-chat-projection');
    const messages: any[] = [];
    const bridge = createCogSeedGroupChatProjection({ conversationExists: async () => true,
      appendProcessEvent: async () => undefined, appendTerminalMessage: async message => { messages.push(message); } });
    const base = { userId: 'w3-partial-user', conversationId: 'w3-partial-cid', agentId: 'w3-partial-agent',
      taskId: 'cogseed-task-partial', executionId: 'cogseed-exec-partial', sessionId: 'cogseed-session-partial' };
    await bridge.project({ ...base, event: { eventId: 'start-partial', type: 'task.started', payload: {} } });
    for (const [i, text] of ['Useful ', 'partial reply'].entries()) {
      await bridge.project({ ...base, event: { eventId: `delta-partial-${i}`, type: 'model.delta', payload: { text } } });
    }
    const end = { ...base, event: { eventId: 'end-partial', type, payload: { text: 'Please confirm.', error: 'connection lost' } } };
    await bridge.project(end); await bridge.project(end);
    expect(messages).toHaveLength(1);
    expect(messages[0].process.filter((item: any) => item.type === 'progress')).toEqual([
      { type: 'progress', text: 'Useful partial reply' },
    ]);
    expect(messages[0].process.at(-1).event.data.kind).toBe(type);
    expect(messages[0].text).toContain(type === 'task.failed' ? 'connection lost' : 'Please confirm.');
    expect(messages[0].terminalStatus).toBe(type === 'task.failed' ? 'failed' : 'waiting_input');
  });

  it('drops events for a deleted conversation without creating projection state', async () => {
    const { createCogSeedGroupChatProjection } = await import('../../../../src/main/features/cogseed_backend/group-chat-projection');
    const appendProcessEvent = vi.fn();
    const bridge = createCogSeedGroupChatProjection({
      conversationExists: vi.fn(async () => false),
      appendProcessEvent,
      appendTerminalMessage: vi.fn(),
    });
    await expect(bridge.project({
      userId: 'projection-deleted-user',
      conversationId: 'cid-deleted',
      agentId: 'agent-deleted',
      taskId: 'cogseed-task-deleted',
      sessionId: 'cogseed-session-deleted',
      event: { eventId: 'cogseed-event-deleted', type: 'model.delta', payload: { text: 'late' } },
    })).resolves.toBe('dropped');
    expect(appendProcessEvent).not.toHaveBeenCalled();
  });

  it('keeps a terminal event retryable when its Conversation disappears during append', async () => {
    const { createCogSeedGroupChatProjection } = await import('../../../../src/main/features/cogseed_backend/group-chat-projection');
    let destinationAvailable = false;
    const appendTerminalMessage = vi.fn(async () => destinationAvailable);
    const bridge = createCogSeedGroupChatProjection({
      conversationExists: vi.fn(async () => true),
      appendProcessEvent: vi.fn(async () => undefined),
      appendTerminalMessage,
    });
    const input = {
      userId: 'projection-delete-race-user',
      conversationId: 'cid-delete-race',
      agentId: 'agent-delete-race',
      taskId: 'cogseed-task-delete-race',
      executionId: 'cogseed-exec-delete-race',
      sessionId: 'cogseed-session-delete-race',
      event: { eventId: 'cogseed-event-delete-race', type: 'task.completed' as const, payload: { text: 'retained result' } },
    };

    await expect(bridge.project(input)).rejects.toThrow(/destination disappeared/i);
    destinationAvailable = true;
    await expect(bridge.project(input)).resolves.toBe('projected');
    expect(appendTerminalMessage).toHaveBeenCalledTimes(2);
  });

  it('commits a terminal event marker only after idempotent process and message side effects succeed', async () => {
    const { createCogSeedGroupChatProjection } = await import('../../../../src/main/features/cogseed_backend/group-chat-projection');
    const paths = await import('../../../../src/main/features/cogseed_backend/paths');
    const input = {
      userId: 'projection-commit-race-user',
      conversationId: 'cid-commit-race',
      agentId: 'agent-commit-race',
      taskId: 'cogseed-task-commit-race',
      executionId: 'cogseed-exec-commit-race',
      sessionId: 'cogseed-session-commit-race',
      event: {
        eventId: 'cogseed-event-commit-race',
        type: 'task.failed' as const,
        payload: { error: 'simulated failure' },
      },
    };
    const stateFile = paths.cogseedTaskProjectionFile(input.userId, input.taskId);
    const processSideEffects = new Set<string>();
    const terminalMessages = new Map<string, string>();
    let markerVisibleBeforeSideEffects = false;
    const readProcessedEventIds = () => {
      if (!fs.existsSync(stateFile)) return [] as string[];
      return (JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { processedEventIds?: string[] }).processedEventIds ?? [];
    };
    const appendProcessEvent = vi.fn(async (event: { turnId: string; kind: string }) => {
      markerVisibleBeforeSideEffects ||= readProcessedEventIds().includes(input.event.eventId);
      processSideEffects.add(`${event.turnId}:${event.kind}`);
    });
    const appendTerminalMessage = vi.fn(async (message: { turnId: string; text: string }) => {
      markerVisibleBeforeSideEffects ||= readProcessedEventIds().includes(input.event.eventId);
      if (!terminalMessages.has(message.turnId)) terminalMessages.set(message.turnId, message.text);
      projectionStorageFaults.sideEffectCompleted = true;
      return true;
    });
    const bridge = createCogSeedGroupChatProjection({
      conversationExists: vi.fn(async () => true),
      appendProcessEvent,
      appendTerminalMessage,
    });

    projectionStorageFaults.failCommitAfterSideEffect = true;
    await expect(bridge.project(input)).rejects.toThrow(/state commit failure/i);

    expect(markerVisibleBeforeSideEffects).toBe(false);
    expect(readProcessedEventIds()).not.toContain(input.event.eventId);
    expect(processSideEffects).toEqual(new Set([`${input.executionId}:task.failed`]));
    expect(terminalMessages.size).toBe(1);

    await expect(bridge.project(input)).resolves.toBe('projected');
    await expect(bridge.project(input)).resolves.toBe('duplicate');
    expect(readProcessedEventIds()).toContain(input.event.eventId);
    expect(processSideEffects).toEqual(new Set([`${input.executionId}:task.failed`]));
    expect(terminalMessages.size).toBe(1);
    expect(appendProcessEvent).toHaveBeenCalledTimes(2);
    expect(appendTerminalMessage).toHaveBeenCalledTimes(2);
  });

  it('returns the floor to Commander only for an explicit projected handback marker', async () => {
    const state = await import('../../../../src/main/features/group_chat/state');
    const { applyCogSeedProjectedHandback } = await import('../../../../src/main/features/cogseed_backend/group-chat-projection');
    await state.commitHandoffState('projection-handback-user', 'cid-handback', {
      recipient_id: 'agent-handback',
      ledger: {
        status: 'waiting_for_agent',
        blocked_on: 'agent_handoff',
        source_tool: 'hand_off_to',
        owner_agent_id: 'agent-handback',
        user_goal: 'Finish interactively',
        handoff_message: 'Continue',
        resume_instruction: 'Resume after handback',
      },
    });

    await expect(applyCogSeedProjectedHandback(
      'projection-handback-user', 'cid-handback', 'agent-handback', 'Still interactive.',
    )).resolves.toEqual({ text: 'Still interactive.', handedBack: false });
    expect((await state.readState('projection-handback-user', 'cid-handback')).active_recipient).toBe('agent-handback');

    await expect(applyCogSeedProjectedHandback(
      'projection-handback-user', 'cid-handback', 'agent-handback', 'Finished.\n<handback />',
    )).resolves.toEqual({ text: 'Finished.', handedBack: true });
    const after = await state.readState('projection-handback-user', 'cid-handback');
    expect(after.active_recipient).toBeUndefined();
    expect(after.orchestration_ledger).toBeUndefined();
  });
});
