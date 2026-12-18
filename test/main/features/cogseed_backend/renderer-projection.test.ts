import { describe, expect, it, vi } from 'vitest';

import { createCogSeedIpcService } from '../../../../src/main/features/cogseed_backend/ipc-service';

const session = {
  schemaVersion: 1 as const,
  sessionId: 'cogseed-session-root',
  runtimeSessionId: 'mruntime-root',
  ownerId: 'renderer-user',
  createdAt: '2026-08-05T00:00:00.000Z',
  updatedAt: '2026-08-05T00:01:00.000Z',
  displayName: 'Private session alice@example.internal 192.0.2.6',
};

const parentTask = {
  schemaVersion: 1 as const,
  taskId: 'cogseed-task-root',
  sessionId: session.sessionId,
  runtimeSessionId: session.runtimeSessionId,
  requestId: 'req-root',
  ownerId: 'renderer-user',
  status: 'recoverable' as const,
  task: 'Coordinate the release plan.',
  coordinationId: 'cogseed-coord-root',
  createdAt: '2026-08-05T00:00:00.000Z',
  updatedAt: '2026-08-05T00:01:00.000Z',
};

const childTask = {
  schemaVersion: 1 as const,
  taskId: 'cogseed-task-child',
  sessionId: 'cogseed-session-child',
  runtimeSessionId: 'mruntime-child',
  requestId: 'req-child',
  ownerId: 'renderer-user',
  status: 'completed' as const,
  task: 'Inspect /Users/secret/project and report the token=do-not-leak result.',
  parentTaskId: parentTask.taskId,
  coordinationId: parentTask.coordinationId,
  createdAt: '2026-08-05T00:00:10.000Z',
  updatedAt: '2026-08-05T00:00:50.000Z',
};

const events = [
  {
    schemaVersion: 1 as const,
    eventId: 'cogseed-event-1',
    taskId: parentTask.taskId,
    sessionId: parentTask.sessionId,
    sequence: 1,
    type: 'task.recoverable' as const,
    createdAt: '2026-08-05T00:01:00.000Z',
    payload: {
      errorCode: 'runtime_restart',
      error: 'Worker restarted at /Users/secret/project with token=do-not-leak',
      secret: 'token=do-not-leak',
    },
  },
  {
    schemaVersion: 1 as const,
    eventId: 'cogseed-event-2',
    taskId: parentTask.taskId,
    sessionId: parentTask.sessionId,
    sequence: 2,
    type: 'task.failed' as const,
    createdAt: '2026-08-05T00:01:01.000Z',
    payload: {
      message: 'Authorization: Bearer do-not-leak failed at /Users/secret/output.txt',
      outputPath: '/Users/secret/output.txt',
    },
  },
];

describe('CogSeed renderer-safe projections', () => {
  it('projects sessions without owner/runtime identifiers and includes task counts', async () => {
    const service = createCogSeedIpcService({
      listSessions: vi.fn(async () => [session]),
      listTasks: vi.fn(async () => [parentTask, childTask]),
    } as any);

    await expect(service.sessionListProjection('renderer-user')).resolves.toEqual([
      expect.objectContaining({
        sessionId: session.sessionId,
        taskCount: 1,
        activeTaskCount: 0,
        latestStatus: 'recoverable',
        hasRecovery: true,
      }),
    ]);

    const result = await service.sessionListProjection('renderer-user');
    expect(result[0]).not.toHaveProperty('ownerId');
    expect(result[0]).not.toHaveProperty('runtimeSessionId');
    expect(result[0]).toMatchObject({ title: 'CogSeed task', titleKey: 'run_center.task_kind_cogseed' });
    expect(JSON.stringify(result)).not.toContain('Private session');
    expect(JSON.stringify(result)).not.toContain('alice@example.internal');
  });



  it('accepts a gconv compatibility id and reads the canonical CogSeed session', async () => {
    const canonicalSession = { ...session, sessionId: 'cogseed-session-gconv-conversation-a' };
    const readSession = vi.fn(async (_userId: string, sessionId: string) => sessionId === canonicalSession.sessionId ? canonicalSession : null);
    const service = createCogSeedIpcService({
      readSession,
      listTasks: vi.fn(async () => []),
    } as any);

    await expect(service.session('renderer-user', { sessionId: 'gconv-conversation-a' })).resolves.toMatchObject({
      session: expect.objectContaining({ sessionId: canonicalSession.sessionId }),
      collaboration: null,
    });
    expect(readSession).toHaveBeenCalledWith('renderer-user', canonicalSession.sessionId);
  });



  it('returns an empty projection when a conversation has no CogSeed session yet', async () => {
    const service = createCogSeedIpcService({
      readSession: vi.fn(async () => null),
    } as any);

    await expect(service.session('renderer-user', { sessionId: 'gconv-conversation-without-cogseed' })).resolves.toEqual({
      session: null,
      collaboration: null,
    });
  });

  it('builds a collaboration snapshot with actor roster, child tree, recovery timeline, and redacted event summaries', async () => {
    const service = createCogSeedIpcService({
      readTask: vi.fn(async (_userId: string, taskId: string) => taskId === parentTask.taskId ? parentTask : taskId === childTask.taskId ? childTask : null),
      listTasks: vi.fn(async () => [parentTask, childTask]),
      listSessions: vi.fn(async () => [session]),
      readSession: vi.fn(async (_userId: string, sessionId: string) => sessionId === session.sessionId ? session : null),
      readEvents: vi.fn(async (_userId: string, taskId: string) => taskId === parentTask.taskId ? events : []),
      readCoordination: vi.fn(async () => ({
        schemaVersion: 1,
        coordinationId: parentTask.coordinationId,
        ownerId: 'renderer-user',
        parentTaskId: parentTask.taskId,
        parentRuntimeSessionId: parentTask.runtimeSessionId,
        status: 'running',
        childTaskIds: [childTask.taskId],
        maxChildren: 4,
        maxDepth: 1,
        createdAt: parentTask.createdAt,
        updatedAt: parentTask.updatedAt,
      })),
    } as any);

    const result = await service.collaborationSnapshot('renderer-user', { taskId: parentTask.taskId });

    expect(result).toMatchObject({
      schemaVersion: 1,
      sessionId: parentTask.sessionId,
      task: expect.objectContaining({ taskId: parentTask.taskId, status: 'recoverable' }),
      recovery: expect.objectContaining({ recoverable: true }),
      workflow: expect.objectContaining({ childTaskIds: [childTask.taskId] }),
    });
    expect(result.actors).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'commander' }),
      expect.objectContaining({ role: 'member_agent', taskId: childTask.taskId }),
    ]));
    expect(result.tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskId: childTask.taskId, parentTaskId: parentTask.taskId }),
    ]));
    expect(result.timeline[0]).toMatchObject({ type: 'task.recoverable', summary: 'Task requires recovery.' });
    expect(result.timeline[1]).toMatchObject({ type: 'task.failed', summary: 'Task failed.' });
    expect(result.timeline[0]).toMatchObject({
      errorCode: 'runtime_restart',
      failureReason: 'Worker restarted at [path] with token=[redacted]',
    });
    expect(result.timeline[1].failureReason).toBe('Authorization: Bearer [redacted] failed at [path]');
    expect(JSON.stringify(result.timeline)).not.toContain('/Users/secret');
    expect(JSON.stringify(result.timeline)).not.toContain('do-not-leak');
    expect(JSON.stringify(result)).not.toContain('renderer-user');
    expect(JSON.stringify(result)).not.toContain('mruntime-');
    expect(JSON.stringify(result)).not.toContain('private.txt');
    expect(JSON.stringify(result)).not.toContain('arguments');
    expect(JSON.stringify(result)).not.toContain('"output":');
    expect(JSON.stringify(result)).not.toContain('Coordinate the release plan.');
    expect(JSON.stringify(result)).not.toContain('Inspect /Users/secret/project');
  });

  // R-08 / R-04 / R-10：失败原因之外，还要能独立回答"最后进展"和"该怎么恢复"，
  // 且只允许安全投影（不得带路径/token/工具参数/原始错误文本）。
  it('projects an independent last-progress snapshot and a child-degradation recovery advice', async () => {
    const groupParent = {
      ...parentTask,
      status: 'running' as const,
      executionKind: 'group-chat' as const,
      conversationId: 'conv-degraded',
      groupChatRunId: 'run-degraded',
    };
    const degradedChild = {
      ...childTask,
      conversationId: groupParent.conversationId,
      status: 'failed' as const,
      errorCode: 'coordinator_agent_idle',
      parentTaskId: groupParent.taskId,
      task: 'Inspect /Users/alice/private/report.md and report with secret-token',
    };
    const childEvents = [
      {
        schemaVersion: 1 as const,
        eventId: 'cogseed-event-child-started',
        taskId: degradedChild.taskId,
        sessionId: degradedChild.sessionId,
        sequence: 1,
        type: 'task.started' as const,
        createdAt: '2026-08-05T00:00:11.000Z',
        payload: {},
      },
      {
        schemaVersion: 1 as const,
        eventId: 'cogseed-event-child-tool-start',
        taskId: degradedChild.taskId,
        sessionId: degradedChild.sessionId,
        sequence: 2,
        type: 'tool.started' as const,
        createdAt: '2026-08-05T00:00:12.000Z',
        payload: { toolName: 'read_file', arguments: { path: '/Users/alice/private/report.md' } },
      },
      {
        schemaVersion: 1 as const,
        eventId: 'cogseed-event-child-tool-done',
        taskId: degradedChild.taskId,
        sessionId: degradedChild.sessionId,
        sequence: 3,
        type: 'tool.finished' as const,
        createdAt: '2026-08-05T00:00:13.000Z',
        payload: { toolName: 'read_file', isError: false, output: 'secret-token' },
      },
      {
        schemaVersion: 1 as const,
        eventId: 'cogseed-event-child-failed',
        taskId: degradedChild.taskId,
        sessionId: degradedChild.sessionId,
        sequence: 4,
        type: 'task.failed' as const,
        createdAt: '2026-08-05T00:00:14.000Z',
        payload: { errorCode: 'coordinator_agent_idle' },
      },
    ];
    const service = createCogSeedIpcService({
      readTask: vi.fn(async (_userId: string, taskId: string) => (taskId === groupParent.taskId ? groupParent : taskId === degradedChild.taskId ? degradedChild : null)),
      listTasks: vi.fn(async () => [groupParent, degradedChild]),
      listSessions: vi.fn(async () => [session]),
      readSession: vi.fn(async (_userId: string, sessionId: string) => (sessionId === session.sessionId ? session : null)),
      readEvents: vi.fn(async (_userId: string, taskId: string) => (taskId === degradedChild.taskId ? childEvents : [])),
      readCoordination: vi.fn(async () => null),
      isConversationAvailable: vi.fn(async () => true),
    } as any);

    const result = await service.collaborationSnapshot('renderer-user', { taskId: groupParent.taskId });

    expect(result.lastProgress).toEqual(expect.objectContaining({
      taskId: degradedChild.taskId,
      labelKey: 'run_center.progress_tool_finished',
      toolName: 'read_file',
    }));
    expect(result.recoveryAdvice).toEqual(expect.objectContaining({
      kind: 'inspect',
      reasonKey: 'run_center.recovery_child_degraded',
      taskId: degradedChild.taskId,
    }));
    expect(JSON.stringify(result)).not.toContain('/Users/alice');
    expect(JSON.stringify(result)).not.toContain('secret-token');
    expect(JSON.stringify(result)).not.toContain('"arguments"');
  });

  it('classifies a timeout-shaped failure as open-task recovery instead of blind retry', async () => {
    const timedOut = {
      ...parentTask,
      status: 'failed' as const,
      errorCode: 'provider_timeout',
      task: 'Timed out while reading /Users/alice/private/timeout.md',
    };
    const service = createCogSeedIpcService({
      readTask: vi.fn(async (_userId: string, taskId: string) => (taskId === timedOut.taskId ? timedOut : null)),
      listTasks: vi.fn(async () => [timedOut]),
      listSessions: vi.fn(async () => [session]),
      readSession: vi.fn(async (_userId: string, sessionId: string) => (sessionId === session.sessionId ? session : null)),
      readEvents: vi.fn(async () => []),
      readCoordination: vi.fn(async () => null),
    } as any);

    const timeoutResult = await service.collaborationSnapshot('renderer-user', { taskId: timedOut.taskId });

    expect(timeoutResult.recoveryAdvice).toEqual(expect.objectContaining({
      kind: 'open-task',
      reasonKey: 'run_center.recovery_open_task',
      taskId: timedOut.taskId,
    }));
    expect(timeoutResult.recoveryAdvice?.taskId).toBe(timedOut.taskId);
    expect(JSON.stringify(timeoutResult)).not.toContain('/Users/alice');
  });

  // C-09：工作流步骤只有在拿到**安全非空** stepId 时才可操作；否则必须投影成
  // 确定的占位（actionable:false），否则前端会渲染出点了没反应的"空 chip"。
  it('normalizes an unsafe workflow step id into a non-actionable placeholder', async () => {
    const coordinated = { ...parentTask, status: 'failed' as const, errorCode: 'step_failed' };
    const service = createCogSeedIpcService({
      readTask: vi.fn(async (_userId: string, taskId: string) => (taskId === coordinated.taskId ? coordinated : null)),
      listTasks: vi.fn(async () => [coordinated]),
      listSessions: vi.fn(async () => [session]),
      readSession: vi.fn(async (_userId: string, sessionId: string) => (sessionId === session.sessionId ? session : null)),
      readEvents: vi.fn(async () => []),
      readCoordination: vi.fn(async () => ({
        schemaVersion: 1,
        coordinationId: coordinated.coordinationId,
        ownerId: 'renderer-user',
        parentTaskId: coordinated.taskId,
        parentRuntimeSessionId: coordinated.runtimeSessionId,
        status: 'failed',
        workflowRunId: 'workflow-run-private',
        childTaskIds: [],
        maxChildren: 4,
        maxDepth: 1,
        createdAt: coordinated.createdAt,
        updatedAt: coordinated.updatedAt,
      })),
      readWorkflowContext: vi.fn(async () => null),
      readWorkflowEvents: vi.fn(async () => []),
      readWorkflowRun: vi.fn(async () => ({
        id: 'workflow-run-private',
        coordinationId: coordinated.coordinationId,
        contextId: 'context-private',
        status: 'failed',
        phase: 'review',
        created_at: coordinated.createdAt,
        updated_at: coordinated.updatedAt,
        steps: [
          { id: '', type: 'review', status: 'failed', actor_id: '', depends_on: ['../escape', 'step-safe'], attempts: [] },
          { id: 'step-safe', type: 'review', status: 'pending', actor_id: 'agent-a', depends_on: ['../escape'], attempts: [] },
        ],
      })),
    } as any);

    const result = await service.collaborationSnapshot('renderer-user', { taskId: coordinated.taskId });

    expect(result.workflow.steps).toEqual([
      expect.objectContaining({
        stepId: 'workflow-step-unavailable',
        actionable: false,
        titleKey: 'run_center.workflow_step_unavailable',
        dependsOn: ['step-safe'],
      }),
      expect.objectContaining({
        stepId: 'step-safe',
        actionable: true,
        titleKey: 'run_center.workflow_step',
        dependsOn: [],
      }),
    ]);
    expect(JSON.stringify(result.workflow)).not.toContain('../escape');
  });

  it('projects Group Chat parents as runs and deduplicates repeated actor turns', async () => {
    const groupSession = {
      ...session,
      sessionId: 'cogseed-session-gconv-actor-test',
      runtimeSessionId: 'mruntime-gconv-actor-test',
      displayName: 'Confidential customer launch user@example.internal',
    };
    const groupParent = {
      ...parentTask,
      taskId: 'cogseed-task-group-parent',
      sessionId: groupSession.sessionId,
      runtimeSessionId: groupSession.runtimeSessionId,
      requestId: 'req-groupchat-run-actor-test',
      status: 'failed' as const,
      executionKind: 'group-chat' as const,
      coordinationId: undefined,
      agentId: undefined,
      conversationId: 'actor-test',
      groupChatRunId: 'run-actor-test',
    };
    const commanderFirst = {
      ...groupParent,
      taskId: 'cogseed-task-group-commander-first',
      requestId: 'req-groupchat-turn-commander-first',
      task: 'Commander turn',
      parentTaskId: groupParent.taskId,
      groupChatTurnId: 'turn-commander-first',
      groupChatActorKind: 'commander' as const,
      updatedAt: '2026-08-05T00:01:01.000Z',
    };
    const commanderLatest = {
      ...commanderFirst,
      taskId: 'cogseed-task-group-commander-latest',
      requestId: 'req-groupchat-turn-commander-latest',
      groupChatTurnId: 'turn-commander-latest',
      status: 'completed' as const,
      updatedAt: '2026-08-05T00:01:03.000Z',
    };
    const reviewer = {
      ...commanderFirst,
      taskId: 'cogseed-task-group-reviewer',
      requestId: 'req-groupchat-turn-reviewer',
      task: 'Reviewer turn',
      groupChatTurnId: 'turn-reviewer',
      groupChatActorKind: 'agent' as const,
      agentId: 'agent-reviewer',
      groupChatWorkflowRunId: 'wf-actor-test',
      groupChatWorkflowStepId: 'wstep-reviewer',
      status: 'completed' as const,
      updatedAt: '2026-08-05T00:01:02.000Z',
    };
    const worker = {
      ...commanderFirst,
      taskId: 'cogseed-task-group-worker',
      requestId: 'req-groupchat-turn-worker',
      task: 'Worker turn',
      groupChatTurnId: 'turn-worker',
      groupChatActorKind: 'worker' as const,
      agentId: 'worker-ephemeral',
      status: 'completed' as const,
      updatedAt: '2026-08-05T00:01:02.500Z',
    };
    const tasks = [groupParent, commanderFirst, reviewer, worker, commanderLatest];
    const groupChatToolEvent = {
      schemaVersion: 1 as const,
      eventId: 'cogseed-event-group-tool',
      taskId: reviewer.taskId,
      sessionId: reviewer.sessionId,
      sequence: 1,
      type: 'tool.finished' as const,
      createdAt: reviewer.updatedAt,
      payload: { toolName: 'read_file', isError: false },
    };
    const service = createCogSeedIpcService({
      readTask: vi.fn(async (_userId: string, taskId: string) => tasks.find((task) => task.taskId === taskId) ?? null),
      listTasks: vi.fn(async () => tasks),
      listSessions: vi.fn(async () => [groupSession]),
      readSession: vi.fn(async (_userId: string, sessionId: string) => sessionId === groupSession.sessionId ? groupSession : null),
      readEvents: vi.fn(async (_userId: string, taskId: string) => taskId === reviewer.taskId ? [groupChatToolEvent] : []),
      isConversationAvailable: vi.fn(async () => true),
      countConversationAgents: vi.fn(async () => 2),
      readGroupChatWorkflowRun: vi.fn(async () => ({
        version: 1,
        id: 'wf-actor-test',
        cid: 'actor-test',
        objective: 'Coordinate confidential release review for user@example.internal',
        kind: 'review',
        status: 'completed',
        phase: 'quality',
        context_id: 'wctx-actor-test',
        created_by: 'commander',
        created_at: groupParent.createdAt,
        updated_at: reviewer.updatedAt,
        steps: [{
          id: 'wstep-reviewer',
          run_id: 'wf-actor-test',
          title: 'Review private acquisition plan',
          actor_id: reviewer.agentId,
          type: 'review',
          status: 'completed',
          depends_on: ['wstep-build'],
          attempts: [],
          result_summary: 'Customer secret output must stay private',
        }],
      })),
      readGroupChatWorkflowContext: vi.fn(async () => ({
        version: 1,
        id: 'wctx-actor-test',
        cid: 'actor-test',
        run_id: 'wf-actor-test',
        revision: 1,
        facts: [], decisions: [], risks: [], artifacts: [], agent_outputs: [], proposals: [], conflicts: [],
        gates: [{ id: 'gate-actor-test', step_id: 'wstep-reviewer', name: 'Private customer approval', status: 'passed', checks: [], created_at: reviewer.updatedAt }],
        created_at: groupParent.createdAt,
        updated_at: reviewer.updatedAt,
      })),
      readGroupChatWorkflowEvents: vi.fn(async () => [{
        version: 1,
        id: 'wevt-actor-test',
        cid: 'actor-test',
        run_id: 'wf-actor-test',
        type: 'step_completed',
        step_id: 'wstep-reviewer',
        created_at: reviewer.updatedAt,
      }]),
    } as any);

    const result = await service.collaborationSnapshot('renderer-user', { taskId: groupParent.taskId });

    expect(result.actors).toEqual([
      expect.objectContaining({
        actorId: 'commander',
        role: 'commander',
        taskId: commanderLatest.taskId,
        status: 'completed',
      }),
      expect.objectContaining({
        actorId: reviewer.agentId,
        role: 'member_agent',
        taskId: reviewer.taskId,
        status: 'completed',
      }),
      expect.objectContaining({
        actorId: worker.agentId,
        role: 'child_agent',
        taskId: worker.taskId,
        status: 'completed',
      }),
    ]);
    expect(JSON.stringify(result.actors)).not.toContain(`member:${groupParent.taskId}`);
    expect(JSON.stringify(result.actors)).not.toContain(commanderFirst.taskId);
    expect(result.timeline).toEqual([
      expect.objectContaining({
        taskId: reviewer.taskId,
        type: 'tool.finished',
        toolName: 'read_file',
        isError: false,
      }),
    ]);
    expect(result.workflow.steps).toEqual([
      expect.objectContaining({ stepId: 'wstep-reviewer', dependsOn: ['wstep-build'], status: 'completed' }),
    ]);
    expect(result.reviews).toEqual([expect.objectContaining({ gateId: 'gate-actor-test', status: 'passed' })]);
    expect(result.activity).toEqual([expect.objectContaining({ eventId: 'wevt-actor-test', type: 'step_completed' })]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('Confidential customer launch');
    expect(serialized).not.toContain('Coordinate confidential release review');
    expect(serialized).not.toContain('Review private acquisition plan');
    expect(serialized).not.toContain('Customer secret output');
    expect(serialized).not.toContain('Private customer approval');
    expect(result.workflow).not.toHaveProperty('objective');
    expect(result.workflow.steps[0]).not.toHaveProperty('resultSummary');
    expect(result.timeline[0]).toHaveProperty('summaryKey');

    const board = await service.boardProjection('renderer-user');
    expect(board.groups).toEqual([
      expect.objectContaining({ groupId: groupParent.taskId, parentTaskId: groupParent.taskId, progress: { total: 5, completed: 3, failed: 2, active: 0, attention: 0 } }),
    ]);
    expect(board.tasks.every((task) => task.groupId === groupParent.taskId)).toBe(true);
  });

  it('labels one-Agent conversations separately from multi-Agent Group Chats and keeps the open-task link', async () => {
    const conversationSession = {
      ...session,
      sessionId: 'cogseed-session-gconv-single-agent',
      conversationId: 'single-agent-conversation',
    };
    const conversationTask = {
      ...parentTask,
      taskId: 'cogseed-task-single-agent',
      sessionId: conversationSession.sessionId,
      executionKind: 'group-chat' as const,
      conversationId: conversationSession.conversationId,
      groupChatRunId: 'run-single-agent',
    };
    const deps = {
      listSessions: vi.fn(async () => [conversationSession]),
      listTasks: vi.fn(async () => [conversationTask]),
      readTask: vi.fn(async () => conversationTask),
      readSession: vi.fn(async () => conversationSession),
      readEvents: vi.fn(async () => []),
      isConversationAvailable: vi.fn(async () => true),
    };
    const singleAgent = createCogSeedIpcService({
      ...deps,
      countConversationAgents: vi.fn(async () => 1),
    } as any);

    await expect(singleAgent.sessionListProjection('renderer-user')).resolves.toEqual([
      expect.objectContaining({
        titleKey: 'run_center.task_kind_agent_conversation',
        conversationId: conversationSession.conversationId,
        conversationMode: 'agent',
        participantCount: 1,
      }),
    ]);
    await expect(singleAgent.boardProjection('renderer-user')).resolves.toMatchObject({
      tasks: [expect.objectContaining({
        titleKey: 'run_center.task_kind_agent_conversation',
        sourceKind: 'agent-conversation',
        conversationId: conversationSession.conversationId,
        conversationMode: 'agent',
        participantCount: 1,
      })],
    });
    await expect(singleAgent.collaborationSnapshot('renderer-user', { taskId: conversationTask.taskId })).resolves.toMatchObject({
      task: {
        titleKey: 'run_center.task_kind_agent_conversation',
        sourceKind: 'agent-conversation',
        conversationId: conversationSession.conversationId,
      },
    });

    const multiAgent = createCogSeedIpcService({
      ...deps,
      countConversationAgents: vi.fn(async () => 2),
    } as any);
    await expect(multiAgent.boardProjection('renderer-user')).resolves.toMatchObject({
      tasks: [expect.objectContaining({
        titleKey: 'run_center.task_kind_group_chat',
        sourceKind: 'group-chat',
        conversationMode: 'group',
        participantCount: 2,
      })],
    });
  });

  it('projects execution binding and delivery state without runtime-private values', async () => {
    const boundSession = {
      ...session,
      sessionId: 'cogseed-session-bound-cli',
      runtimeSessionId: 'private-runtime-session-do-not-leak',
      conversationId: 'run-center-bound-cli',
    };
    const boundTask = {
      ...parentTask,
      taskId: 'cogseed-task-bound-cli',
      sessionId: boundSession.sessionId,
      runtimeSessionId: boundSession.runtimeSessionId,
      executionId: 'cogseed-exec-bound-cli',
      runtimeRunId: 'private-runtime-run-do-not-leak',
      status: 'completed' as const,
      task: 'Use token=do-not-leak in /Users/private/repository',
      conversationId: boundSession.conversationId,
      agentId: 'codex-agent',
      coordinationId: undefined,
      executionKind: 'local-cli' as const,
      resultDeliveryState: 'delivered' as const,
      localCli: { cli: 'codex', model: 'private-model', customArgs: ['--secret', 'do-not-leak'] },
      workingDir: '/Users/private/repository',
    };
    const service = createCogSeedIpcService({
      listSessions: vi.fn(async () => [boundSession]),
      listTasks: vi.fn(async () => [boundTask]),
      readTask: vi.fn(async () => boundTask),
      readSession: vi.fn(async () => boundSession),
      readEvents: vi.fn(async () => []),
      isConversationAvailable: vi.fn(async () => true),
      countConversationAgents: vi.fn(async () => 1),
    } as any);

    const board = await service.boardProjection('renderer-user');
    expect(board.tasks).toEqual([expect.objectContaining({
      taskId: boundTask.taskId,
      executionId: 'cogseed-exec-bound-cli',
      runtimeKind: 'codex',
      conversationMode: 'agent',
      participantCount: 1,
      resumable: false,
      resultDeliveryState: 'delivered',
      agentId: 'codex-agent',
      conversationId: boundSession.conversationId,
    })]);
    const serialized = JSON.stringify(board);
    for (const value of ['token=do-not-leak', '/Users/private', 'private-runtime-session', 'private-runtime-run', 'private-model', '--secret']) {
      expect(serialized).not.toContain(value);
    }
    await expect(service.collaborationSnapshot('renderer-user', { taskId: boundTask.taskId })).resolves.toMatchObject({
      actors: [{
        actorId: 'codex-agent',
        role: 'member_agent',
        taskId: boundTask.taskId,
        status: 'completed',
      }],
    });
  });

  it('hides deleted Group Chat conversations while keeping non-chat tasks visible', async () => {
    const deletedSession = { ...session, sessionId: 'cogseed-session-gconv-deleted', conversationId: 'deleted-conversation' };
    const deletedTask = {
      ...parentTask,
      taskId: 'cogseed-task-deleted-conversation',
      sessionId: deletedSession.sessionId,
      runtimeSessionId: deletedSession.runtimeSessionId,
      executionKind: 'group-chat' as const,
      conversationId: deletedSession.conversationId,
      groupChatRunId: 'run-deleted-conversation',
    };
    const service = createCogSeedIpcService({
      listSessions: vi.fn(async () => [deletedSession, session]),
      listTasks: vi.fn(async () => [deletedTask, parentTask]),
      readSession: vi.fn(async (_userId: string, sessionId: string) => sessionId === deletedSession.sessionId ? deletedSession : null),
      readTask: vi.fn(async () => deletedTask),
      isConversationAvailable: vi.fn(async () => false),
    } as any);

    await expect(service.boardProjection('renderer-user')).resolves.toMatchObject({
      tasks: [expect.objectContaining({ taskId: parentTask.taskId })],
    });
    await expect(service.sessionListProjection('renderer-user')).resolves.toEqual([
      expect.objectContaining({ sessionId: session.sessionId }),
    ]);
    await expect(service.sessionProjection('renderer-user', { sessionId: deletedSession.sessionId })).resolves.toEqual({
      session: null,
      collaboration: null,
    });
  });

  it('enforces visible task IDs and session/task binding for detail projections', async () => {
    const visibleSession = {
      ...session,
      sessionId: 'cogseed-session-visible-detail',
      conversationId: undefined,
    };
    const hiddenSession = {
      ...session,
      sessionId: 'cogseed-session-hidden-detail',
      conversationId: 'run-center-hidden-detail',
    };
    const visibleTask = {
      ...parentTask,
      taskId: 'cogseed-task-visible-detail',
      sessionId: visibleSession.sessionId,
      conversationId: undefined,
    };
    const hiddenTask = {
      ...parentTask,
      taskId: 'cogseed-task-hidden-detail',
      sessionId: hiddenSession.sessionId,
      executionKind: 'group-chat' as const,
      conversationId: hiddenSession.conversationId,
    };
    const tasks = [visibleTask, hiddenTask];
    const service = createCogSeedIpcService({
      listSessions: vi.fn(async () => [visibleSession, hiddenSession]),
      listTasks: vi.fn(async () => tasks),
      readTask: vi.fn(async (_userId: string, taskId: string) => tasks.find((task) => task.taskId === taskId) ?? null),
      readSession: vi.fn(async (_userId: string, sessionId: string) => [visibleSession, hiddenSession].find((item) => item.sessionId === sessionId) ?? null),
      isConversationAvailable: vi.fn(async () => false),
    } as any);

    await expect(service.sessionProjection('renderer-user', { taskId: hiddenTask.taskId })).resolves.toEqual({
      session: null,
      collaboration: null,
    });
    await expect(service.collaborationSnapshot('renderer-user', { taskId: hiddenTask.taskId })).rejects.toThrow('task not found');
    await expect(service.collaborationSnapshot('renderer-user', {
      sessionId: visibleSession.sessionId,
      taskId: hiddenTask.taskId,
    })).rejects.toThrow('task not found');

    await expect(service.sessionProjection('renderer-user', {
      sessionId: hiddenSession.sessionId,
      taskId: visibleTask.taskId,
    })).resolves.toEqual({
      session: null,
      collaboration: null,
    });
    await expect(service.collaborationSnapshot('renderer-user', {
      sessionId: hiddenSession.sessionId,
      taskId: visibleTask.taskId,
    })).rejects.toThrow('session/task mismatch');
  });

  it('omits sessions without tasks and sorts real runs by latest task activity', async () => {
    const emptySession = { ...session, sessionId: 'cogseed-session-empty', displayName: 'Empty' };
    const olderSession = {
      ...session,
      sessionId: 'cogseed-session-older',
      displayName: undefined,
      conversationId: undefined,
      updatedAt: '2026-08-04T00:00:00.000Z',
    };
    const olderTask = {
      ...parentTask,
      sessionId: olderSession.sessionId,
      taskId: 'cogseed-task-older',
      task: 'Older task title',
      updatedAt: '2026-08-04T00:00:00.000Z',
    };
    const service = createCogSeedIpcService({
      listSessions: vi.fn(async () => [olderSession, emptySession, session]),
      listTasks: vi.fn(async () => [olderTask, parentTask]),
    } as any);

    const result = await service.sessionListProjection('renderer-user');
    expect(result.map((item) => item.sessionId)).toEqual([session.sessionId, olderSession.sessionId]);
    expect(result[1]).toEqual(expect.objectContaining({
      title: 'CogSeed task',
      titleKey: 'run_center.task_kind_cogseed',
      latestTaskId: olderTask.taskId,
    }));
    expect(JSON.stringify(result)).not.toContain('Older task title');
  });
});
