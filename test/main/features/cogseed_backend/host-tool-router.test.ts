import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRuntimeToolRunner } from '../../../../src/main/features/cogseed_runtime/kernel/tools/runner';
import { deriveRuntimeToolPolicy } from '../../../../src/main/features/cogseed_backend/runtime-tool-policy';
import { createRuntimeActionApprovalClient } from '../../../../src/main/features/cogseed_runtime/kernel/tools/action-approval';

import { createCogSeedHostToolRouter } from '../../../../src/main/features/cogseed_backend/host-tool-router';
import * as paths from '../../../../src/main/paths';
import {
  _resetActionApprovalForTest,
  _setActionApprovalBroadcastForTest,
  respondActionApproval,
} from '../../../../src/main/features/action_approval';

const { publishRuntimeOutputs, resolveRuntimeCapabilities, runMessagingHostTool, cogseedControlService, runDesktopConnectorTool, runEduSeedWriteTool } = vi.hoisted(() => ({
  publishRuntimeOutputs: vi.fn(),
  resolveRuntimeCapabilities: vi.fn(),
  runMessagingHostTool: vi.fn(),
  runDesktopConnectorTool: vi.fn(),
  runEduSeedWriteTool: vi.fn(),
  cogseedControlService: {
    retryStep: vi.fn(),
    skipStep: vi.fn(),
    resume: vi.fn(),
    workflow: vi.fn(),
  },
}));

vi.mock('../../../../src/main/features/cogseed_backend/desktop-connectors', () => ({ runDesktopConnectorTool }));

vi.mock('../../../../src/main/features/cogseed_backend/messaging-capability-policy', () => ({
  resolveRuntimeCapabilities,
}));
vi.mock('../../../../src/main/features/cogseed_backend/messaging-host-adapter', () => ({
  runMessagingHostTool,
}));
vi.mock('../../../../src/main/features/eduseed_bot_tools', () => ({ runEduSeedWriteTool }));
vi.mock('../../../../src/main/features/cogseed_backend/cogseed-control-service', () => ({
  cogseedControlService,
}));
vi.mock('../../../../src/main/features/cogseed_backend/publish-runtime-outputs', () => ({
  runPublishRuntimeOutputs: publishRuntimeOutputs,
}));

let conversationId: string;
let runtimeSessionId: string;
const context: any = { request: { user_id: 'router-user', request_id: 'req-parent', runtime_session_id: '', read_only_roots: ['/tmp'], writable_roots: ['/tmp'], working_dir: '/tmp' }, signal: new AbortController().signal };

beforeEach(async () => {
  publishRuntimeOutputs.mockReset();
  publishRuntimeOutputs.mockResolvedValue({ content: '{"published":4}' });
  resolveRuntimeCapabilities.mockReset();
  runMessagingHostTool.mockReset();
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const sessions = await import('../../../../src/main/features/cogseed_backend/session-store');
  const chats = await import('../../../../src/main/features/chats');
  conversationId = (await chats.createConversation('router-user', { title: 'Host tool scope' })).conversation_id;
  // Keep the task, request claim, active session and permission mode in the
  // same store the host router reopens through its lazy imports.
  const { task } = await tasks.createCogSeedTask('router-user', {
    requestId: 'req-parent', task: 'Use the host tools', conversationId,
  });
  const session = await sessions.setCogSeedSessionActiveTask('router-user', task.sessionId, task.taskId);
  runtimeSessionId = session.runtimeSessionId;
  context.request.runtime_session_id = runtimeSessionId;
  runDesktopConnectorTool.mockReset();
  for (const fn of Object.values(cogseedControlService)) fn.mockReset();
});

afterEach(() => {
  _resetActionApprovalForTest();
  fs.rmSync(paths.userRoot('router-user'), { recursive: true, force: true });
});

async function seedReception() {
  const chats = await import('../../../../src/main/features/chats');
  await chats.updateConversationAtomic('router-user', conversationId, () => ({
    a2a: { inbound: true, peer_user_id: 'cs_fixture_peer', state: 'active' },
  }));
}

describe('CogSeed host tool router', () => {
  it.each([
    '/private/reception  workspace/with   spaces',
    `/private/${'long-directory/'.repeat(90)}exact-cwd-suffix`,
  ])('scope fidelity regression: kernel bridge displays the exact working directory %#', async cwd => {
    const router = createCogSeedHostToolRouter();
    const client = createRuntimeActionApprovalClient({
      requestId: context.request.request_id, runtimeSessionId: context.request.runtime_session_id, actor: 'receiver',
      hostToolClient: {
        call: async (call: any) => router.handle({
          type: 'host_tool_call', request_id: call.requestId, runtime_session_id: call.runtimeSessionId,
          call_id: 'scope-fidelity', name: call.name, input: call.input,
        }, context),
      },
    });
    const pushed: any[] = [];
    _setActionApprovalBroadcastForTest((_channel, payload: any) => {
      pushed.push(payload);
      void respondActionApproval('router-user', payload.request_id, 'deny');
    });
    const scope = `Run this command once in ${cwd}`;
    expect(await client.request({
      action: 'bash', target: 'pwd', verbatimTarget: true, scope,
      auditTarget: 'Shell command', auditScope: 'One command', risk: 'high',
      reasons: ['a2a_reception_shell'], execution: { command: 'pwd', cwd },
    })).toEqual({ approved: false, code: 'E_ACTION_APPROVAL_DENIED' });
    expect(pushed).toHaveLength(1);
    expect(pushed[0].scope).toBe(scope);
    expect(pushed[0].scope).toContain(cwd);
    expect(fs.readFileSync(paths.actionApprovalAuditFile('router-user'), 'utf8')).not.toContain(cwd);
  });

  function shellRunner(afterPreflight?: () => void) {
    const root = path.join(paths.userRoot('router-user'), 'local', 'shell-test');
    fs.mkdirSync(root, { recursive: true });
    const router = createCogSeedHostToolRouter();
    const tools = createRuntimeToolRunner({
      userId: 'router-user', requestId: 'req-parent', runtimeSessionId: runtimeSessionId,
      allowedRoots: [root], writableRoots: [root], toolPolicy: deriveRuntimeToolPolicy('full', root),
      hostToolClient: {
        call: async (call: any) => {
          const result = await router.handle({
            type: 'host_tool_call', request_id: call.requestId, runtime_session_id: call.runtimeSessionId,
            call_id: 'shell-host-call', name: call.name, input: call.input,
          }, { ...context, signal: call.signal, request: { ...context.request, read_only_roots: [root], writable_roots: [root], working_dir: root } });
          if (call.name === 'ontology_operation_preflight') afterPreflight?.();
          return result;
        },
      } as any,
    });
    return { tools, root };
  }

  it.each(['success', 'failure', 'cancel'] as const)('quality regression: worker records the actual low-risk reception outcome %s after host preflight', async outcome => {
    await seedReception();
    const controller = new AbortController();
    const { tools, root } = shellRunner(() => {
      const records = fs.readFileSync(paths.actionApprovalAuditFile('router-user'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(records.map(record => record.event)).toEqual(['requested', 'approved']);
      if (outcome === 'cancel') controller.abort();
    });
    fs.mkdirSync(path.join(root, 'already-exists'));
    const pushed: any[] = [];
    _setActionApprovalBroadcastForTest((_channel, payload: any) => {
      pushed.push(payload);
      void respondActionApproval('router-user', payload.request_id, 'approve');
    });
    const result = await tools.run('bash', {
      command: outcome === 'failure' ? 'mkdir already-exists' : 'mkdir private-worker-marker',
    }, { signal: controller.signal });
    expect(Boolean(result.isError), result.content).toBe(outcome !== 'success');
    expect(pushed).toHaveLength(1);
    const audit = fs.readFileSync(paths.actionApprovalAuditFile('router-user'), 'utf8');
    const records = audit.trim().split('\n').map(line => JSON.parse(line));
    expect(records.map(record => record.event)).toEqual([
      'requested', 'approved', 'execution_started', outcome === 'success' ? 'execution_succeeded' : 'execution_failed',
    ]);
    expect(audit).not.toContain('private-worker-marker');
    expect(audit).not.toContain(root);
    expect(fs.existsSync(path.join(root, 'private-worker-marker'))).toBe(outcome === 'success');
  });

  it.each(['deny', 'approve'])('Runtime reception low-risk shell requires receiver %s for every call', async decision => {
    await seedReception();
    const { tools, root } = shellRunner();
    const pushed: any[] = [];
    _setActionApprovalBroadcastForTest((_channel, payload: any) => {
      pushed.push(payload);
      expect(fs.existsSync(path.join(root, `marker-${pushed.length}`))).toBe(false);
      void respondActionApproval('router-user', payload.request_id, decision as 'deny' | 'approve');
    });
    for (let i = 1; i <= 2; i++) {
      const result = await tools.run('bash', { command: `mkdir marker-${i}` });
      expect(pushed).toHaveLength(i);
      expect(result.isError, result.content).toBe(decision === 'deny' ? true : undefined);
      if (decision === 'deny') expect(result.content).toContain('E_ACTION_APPROVAL_DENIED');
      expect(fs.existsSync(path.join(root, `marker-${i}`))).toBe(decision === 'approve');
    }
    expect(pushed[0]).toMatchObject({ action: 'bash', target: 'mkdir marker-1', reasons: ['a2a_reception_shell'] });
    expect(pushed[0].scope).toContain(root);
  });

  it('Runtime reception high-risk shell prompts only once through the existing approval client', async () => {
    await seedReception();
    const { tools, root } = shellRunner();
    fs.mkdirSync(path.join(root, 'remove-me'));
    const pushed: any[] = [];
    _setActionApprovalBroadcastForTest((_channel, payload: any) => {
      pushed.push(payload);
      void respondActionApproval('router-user', payload.request_id, 'approve');
    });
    const result = await tools.run('bash', { command: 'rmdir remove-me' });
    expect(result.isError, result.content).toBeFalsy();
    expect(pushed).toHaveLength(1);
    expect(pushed[0].reasons).toContain('destructive');
    expect(fs.existsSync(path.join(root, 'remove-me'))).toBe(false);
  });

  it('Runtime ordinary low-risk shell keeps direct execution', async () => {
    const { tools, root } = shellRunner();
    const pushed = vi.fn();
    _setActionApprovalBroadcastForTest(pushed);
    const direct = await tools.run('bash', { command: 'mkdir local-own' });
    expect(direct.isError, direct.content).toBeFalsy();
    expect(fs.existsSync(path.join(root, 'local-own'))).toBe(true);
    expect(pushed).not.toHaveBeenCalled();
  });

  it('Runtime reception low-risk shell fails closed when approval or reception lookup is unavailable', async () => {
    await seedReception();
    const { tools, root } = shellRunner();
    _setActionApprovalBroadcastForTest(() => false);
    const unavailable = await tools.run('bash', { command: 'mkdir unavailable' });
    expect(unavailable).toMatchObject({ isError: true, content: expect.stringContaining('E_ACTION_APPROVAL_UNAVAILABLE') });
    const chats = await import('../../../../src/main/features/chats');
    expect(await chats.deleteConversation('router-user', conversationId)).toBe(true);
    expect((await tools.run('bash', { command: 'mkdir lookup-error' })).isError).toBe(true);
    expect(fs.existsSync(path.join(root, 'unavailable'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'lookup-error'))).toBe(false);
  });

  it('rechecks the persisted task scope at final desktop connector dispatch', async () => {

    const execute = vi.fn();
    runDesktopConnectorTool.mockImplementation(async (_user, _name, _input, _request, _signal, beforeDispatch) => {
      const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
      const sessions = await import('../../../../src/main/features/cogseed_backend/session-store');
      const current = await tasks.readCogSeedTaskByRequestIdStrict('router-user', 'req-parent');
      if (!current) throw new Error('missing persisted task in test');
      await sessions.clearCogSeedSessionActiveTask('router-user', current.sessionId, current.taskId);
      await beforeDispatch();
      execute();
      return { content: 'sent' };
    });
    const router = createCogSeedHostToolRouter({});
    const result = await router.handle({ type: 'host_tool_call', request_id: 'req-parent',
      runtime_session_id: runtimeSessionId, call_id: 'host-connector', name: 'desktop_connector_call_tool',
      input: { connector_id: 'tencent-survey', tool_name: 'get_survey', arguments: {} } }, context);
    expect(result).toMatchObject({ isError: true, content: expect.stringContaining('current task scope unavailable') });
    expect(execute).not.toHaveBeenCalled();
    expect(runDesktopConnectorTool).toHaveBeenCalledTimes(1);
  });

  it('routes allowlisted capabilities with request scope and caps results', async () => {
    resolveRuntimeCapabilities.mockResolvedValue(['cogseed.coordination']);
    const office = { run: vi.fn(async () => ({ content: 'office-result' })) };
    const browser = { run: vi.fn(async () => ({ content: 'browser-result' })) };
    const coordinator = { delegate: vi.fn(async () => ({ taskId: 'cogseed-task-child', status: 'running' })), tasks: vi.fn(), cancel: vi.fn() };
    const router = createCogSeedHostToolRouter({ office, browser, coordinator: coordinator as any });
    await expect(router.handle({ type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId, call_id: 'host-call-1', name: 'office_read', input: { path: '/tmp/a.docx' } }, context)).resolves.toEqual({ content: 'office-result' });
    await expect(router.handle({ type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId, call_id: 'host-call-2', name: 'browser_snapshot', input: {} }, context)).resolves.toEqual({ content: 'browser-result' });
    expect(office.run).toHaveBeenCalledWith('office_read', { path: '/tmp/a.docx' }, expect.objectContaining({ userId: 'router-user', runtimeSessionId: runtimeSessionId }), expect.anything());
    const child = await router.handle({ type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId, call_id: 'host-call-3', name: 'cogseed_delegate', input: { task: 'child' } }, context);
    expect(child.content).toContain('cogseed-task-child'); expect(coordinator.delegate).toHaveBeenCalledWith('router-user', 'req-parent', expect.objectContaining({ requestId: expect.stringMatching(/^req-/), task: 'child' }));
  });

  it('denies unknown host calls and caps oversized output', async () => {
    const office = { run: vi.fn(async () => ({ content: 'x'.repeat(30_000) })) };
    const router = createCogSeedHostToolRouter({ office: office as any });
    const result = await router.handle({ type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId, call_id: 'host-call-1', name: 'office_read', input: {} }, context);
    expect(result.content.length).toBeLessThan(25_000);
    const denied = await router.handle({ type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId, call_id: 'host-call-1', name: 'not-allowed' as any, input: {} }, context);
    expect(denied).toMatchObject({ isError: true, content: expect.stringContaining('E_RUNTIME_HOST_TOOL_UNKNOWN') });
    const prefixSpoof = await router.handle({ type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId, call_id: 'host-call-2', name: 'office_delete' as any, input: {} }, context);
    expect(prefixSpoof).toMatchObject({ isError: true, content: expect.stringContaining('E_RUNTIME_HOST_TOOL_UNKNOWN') });
    expect(office.run).not.toHaveBeenCalledWith('office_delete', expect.anything(), expect.anything(), expect.anything());
  });

  it('denies messaging host tools when no Commander capability is derived', async () => {
    resolveRuntimeCapabilities.mockResolvedValue([]);
    const router = createCogSeedHostToolRouter({});
    const denied = await router.handle({
      type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId, call_id: 'host-m1',
      name: 'messaging_send', input: { target: 'self', text: 'hi' },
    }, context);
    expect(denied).toMatchObject({ isError: true, content: expect.stringContaining('E_RUNTIME_HOST_TOOL_FORBIDDEN') });
    expect(runMessagingHostTool).not.toHaveBeenCalled();
    expect(resolveRuntimeCapabilities).toHaveBeenCalledWith('router-user', 'req-parent', runtimeSessionId);
  });

  it('routes messaging host tools only for a derived Commander capability', async () => {
    resolveRuntimeCapabilities.mockResolvedValue(['messaging.proactive']);
    runMessagingHostTool.mockResolvedValue({ content: JSON.stringify({ status: 'sent', instance_id: 'bot-1' }) });
    const router = createCogSeedHostToolRouter({});
    const result = await router.handle({
      type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId, call_id: 'host-m2',
      name: 'messaging_send', input: { target: 'self', text: 'hello' },
    }, context);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('"status":"sent"');
    expect(runMessagingHostTool).toHaveBeenCalledWith('messaging_send', { target: 'self', text: 'hello' }, expect.objectContaining({
      userId: 'router-user',
      sourceKey: 'req-parent:host-m2',
    }));
  });

  it('bridges a Worker approval request to the main-owned action gate and records the outcome', async () => {
    const pushed: any[] = [];
    _setActionApprovalBroadcastForTest((_channel, payload) => pushed.push(payload));
    const router = createCogSeedHostToolRouter({});
    const waiting = router.handle({
      type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId, call_id: 'host-a1',
      name: 'action_approval_request',
      input: {
        actor: 'writer', action: 'run_skill', target: 'writer / create', scope: 'run one script',
        audit_target: 'Skill script: writer/create', audit_scope: 'argument count: 0', risk: 'high',
        reasons: ['local_skill_execution'], fingerprint: 'b'.repeat(64),
      },
    }, context);
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    await respondActionApproval('router-user', pushed[0].request_id, 'approve');
    const approval = await waiting;
    const requestId = JSON.parse(approval.content).request_id;
    expect(approval.isError).toBeFalsy();

    await expect(router.handle({
      type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId, call_id: 'host-a2',
      name: 'action_approval_execution', input: { approval_request_id: requestId, phase: 'started' },
    }, context)).resolves.toEqual({ content: JSON.stringify({ ok: true }) });
    await expect(router.handle({
      type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId, call_id: 'host-a3',
      name: 'action_approval_execution', input: { approval_request_id: requestId, phase: 'succeeded' },
    }, context)).resolves.toEqual({ content: JSON.stringify({ ok: true }) });
  });

  it('auto-approves a sensitive action when the persisted conversation mode allows it', async () => {
    const pushed: any[] = [];
    _setActionApprovalBroadcastForTest((_channel, payload) => {
      pushed.push(payload);
      return true;
    });
    const chats = await import('../../../../src/main/features/chats');
    await chats.updateConversationAtomic('router-user', conversationId, () => ({ permission_mode: 'auto_approve' }));
    const router = createCogSeedHostToolRouter({});
    const approval = await router.handle({
      type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId, call_id: 'host-auto-1',
      name: 'action_approval_request',
      input: {
        actor: 'writer', action: 'bash', target: 'rm -rf build', scope: 'clean the workspace',
        audit_target: 'Sensitive shell command', audit_scope: 'risk categories: destructive', risk: 'critical',
        reasons: ['destructive'], fingerprint: 'c'.repeat(64),
      },
    }, context);

    expect(approval.isError).toBeFalsy();
    // No human prompt was broadcast.
    expect(pushed).toHaveLength(0);


    // The auto grant is still consumable by the execution audit bridge.
    const requestId = JSON.parse(approval.content).request_id;
    await expect(router.handle({
      type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId, call_id: 'host-auto-2',
      name: 'action_approval_execution', input: { approval_request_id: requestId, phase: 'started' },
    }, context)).resolves.toEqual({ content: JSON.stringify({ ok: true }) });
  });

  it('refuses the workflow tools unless the host derives the workflow capability', async () => {
    resolveRuntimeCapabilities.mockResolvedValue([]);
    const router = createCogSeedHostToolRouter({});
    const denied = await router.handle({
      type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId, call_id: 'host-w1',
      name: 'cogseed_workflow', input: {},
    }, context);
    expect(denied).toMatchObject({ isError: true, content: expect.stringContaining('E_RUNTIME_HOST_TOOL_FORBIDDEN') });
    expect(cogseedControlService.workflow).not.toHaveBeenCalled();

    resolveRuntimeCapabilities.mockResolvedValue(['cogseed.workflow']);
    cogseedControlService.workflow.mockResolvedValue({ runId: 'wrun-1', status: 'running' });
    const allowed = await router.handle({
      type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId, call_id: 'host-w2',
      name: 'cogseed_workflow', input: {},
    }, context);
    expect(allowed.isError).toBeFalsy();
    expect(allowed.content).toContain('wrun-1');
    expect(cogseedControlService.workflow).toHaveBeenCalledWith('router-user', 'req-parent');
  });

  it('routes ontology host tools with the request scope and keeps projection inside the Runtime roots', async () => {
    const router = createCogSeedHostToolRouter();
    const read = await router.handle({ type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId, call_id: 'host-call-o1', name: 'ontology_graph_read', input: {} }, context);
    expect(read.isError).toBeFalsy();
    expect(JSON.parse(read.content)).toMatchObject({ total: 0, entities: [] });
    const escaped = await router.handle({ type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId, call_id: 'host-call-o2', name: 'ontology_projection_apply', input: { record_path: '/etc/meeting.json' } }, context);
    expect(escaped).toEqual({ content: expect.stringMatching(/^\[E_PATH_OUT_OF_SCOPE\]/), isError: true });
  });

  it('routes the cognition query host tools and rejects Worker-supplied scope fields', async () => {
    const router = createCogSeedHostToolRouter();
    const query = await router.handle({
      type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId,
      call_id: 'host-cq1', name: 'ontology_task_query', input: { query: 'CogSeed' },
    }, context);
    expect(query.isError).toBeFalsy();
    expect(JSON.parse(query.content)).toMatchObject({ query: 'CogSeed' });


    const escalated = await router.handle({
      type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId,
      call_id: 'host-cq3', name: 'ontology_task_query', input: { query: 'CogSeed', project_id: 'project-b' },
    }, context);
    expect(escalated).toEqual({ content: expect.stringMatching(/^\[E_COGNITION_QUERY_INPUT_REJECTED\]/), isError: true });
  });

  it('routes publish_outputs with the persisted request scope and writable roots', async () => {
    const router = createCogSeedHostToolRouter({});
    const result = await router.handle({
      type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId,
      call_id: 'host-publish', name: 'publish_outputs', input: { paths: ['/tmp/minutes.md'] },
    }, context);

    expect(result).toEqual({ content: '{"published":4}' });
    expect(publishRuntimeOutputs).toHaveBeenCalledWith({
      userId: 'router-user',
      requestId: 'req-parent',
      runtimeSessionId: runtimeSessionId,
      workingDir: '/tmp',
      writableRoots: ['/tmp'],
      input: { paths: ['/tmp/minutes.md'] },
    });
  });

});

describe('authoritative join milestone receipts', () => {
  it('uses completed valid children returned by join, never requested ids or prose', async () => {
    resolveRuntimeCapabilities.mockResolvedValue(['cogseed.coordination']);
    const evidence = await import('../../../../src/main/features/cogseed_backend/milestone-evidence');
    const apply = vi.spyOn(evidence, 'applyMilestoneEvidence').mockResolvedValue(undefined);
    const structured = { status: 'completed' as const, summary: 'done', files: [], openQuestions: [] };
    const valid = { taskId: 'cogseed-task-returned', status: 'completed', updatedAt: '2026-11-11T00:00:00Z', structured };
    const tasks = [valid,
      { ...valid, taskId: 'cogseed-task-failed', status: 'failed' },
      { ...valid, taskId: 'cogseed-task-pending', status: 'running', timedOut: true },
      { ...valid, taskId: 'cogseed-task-error', structuredError: 'invalid_shape' },
      { ...valid, taskId: 'cogseed-task-partial', structured: { ...structured, status: 'partial' } },
      { ...valid, taskId: 'cogseed-task-missing', structured: undefined, result: 'cogseed-task-prose' },
    ];
    const router = createCogSeedHostToolRouter({ coordinator: { join: vi.fn(async () => ({ tasks, settled: false, timedOut: true })) } as any });
    try {
      const result = await router.handle({ type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId,
        call_id: 'join-proof', name: 'cogseed_join', input: { task_ids: ['cogseed-task-requested'] } }, context);
      expect(result.isError).not.toBe(true);
      expect(apply).toHaveBeenCalledWith('router-user', 'req-parent', { joinedTasks: tasks });
      // Filtering is owned by the evidence contract, which receives the actual response.
    } finally { apply.mockRestore(); }
  });
});


it('retains the full host payload before the 24K boundary with per-request identity', async () => {
  const content = 'host middle 完整 '.repeat(5000);
  const office = { run: vi.fn(async () => ({ content, isError: true, execution: { outcome: 'unknown', reasonCode: 'runtime_tool_timeout' } })) };
  const router = createCogSeedHostToolRouter({ office: office as any });
  const call: any = { type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId, call_id: 'retention', name: 'office_read', input: {} };
  const result = await router.handle(call, context);
  expect(result.persistedOutput?.sourceStatus).toBe('complete');
  expect(fs.readFileSync(result.persistedOutput!.path, 'utf8')).toBe(content);
  expect(result.persistedOutput!.path).toContain(paths.cogseedRuntimeSessionToolResultsDir('router-user', runtimeSessionId));
  expect(result.execution?.outcome).toBe('unknown'); expect(result.isError).toBe(true);
  expect(await router.handle({ ...call, runtime_session_id: 'foreign' }, context)).toMatchObject({ isError: true, content: expect.stringContaining('E_RUNTIME_HOST_TOOL_SCOPE') });
  expect(office.run).toHaveBeenCalledTimes(1);
});


it('keeps the full normalized connector transcript available to the specialized host spill', async () => {
  const root = path.join(paths.userRoot('router-user'), 'local', 'transcript-fixture'); fs.mkdirSync(root, { recursive: true });
  const text = 'full middle transcript '.repeat(5000);
  runDesktopConnectorTool.mockResolvedValue({ content: JSON.stringify({ record_file_id: '71', paragraphs: [{ pid: '0', text }], text, more: true }) });
  const router = createCogSeedHostToolRouter();
  const result = await router.handle({ type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId,
    call_id: 'transcript-retention', name: 'desktop_connector_call_tool', input: {} }, {
    ...context, request: { ...context.request, working_dir: root, writable_roots: [root] },
  });
  const payload = JSON.parse(result.content);
  expect(payload.more).toBe(true); expect(payload.transcript_path).toBe(path.join(root, 'transcript_71.txt'));
  expect(fs.readFileSync(payload.transcript_path, 'utf8')).toBe(text);
  expect(result.content).toContain('transcript_glossary_scan'); expect(result.persistedOutput).toBeUndefined();
});


describe('edu_write host tool gate', () => {
  it('requires the edu.write capability and the EduSeed BOT agent identity', async () => {
    const router = createCogSeedHostToolRouter();
    const call: any = {
      type: 'host_tool_call', request_id: 'req-parent', runtime_session_id: runtimeSessionId,
      call_id: 'edu-write-1', name: 'edu_write', input: { command: 'submit-project', args: {} },
    };
    resolveRuntimeCapabilities.mockResolvedValueOnce([]);
    const denied = await router.handle(call, context);
    expect(denied.isError).toBe(true);
    expect(denied.content).toContain('E_RUNTIME_HOST_TOOL_FORBIDDEN');

    resolveRuntimeCapabilities.mockResolvedValue(['edu.write']);
    const noAgent = await router.handle({ ...call, call_id: 'edu-write-2' }, context);
    expect(noAgent.isError).toBe(true);
    expect(noAgent.content).toContain('E_RUNTIME_HOST_TOOL_FORBIDDEN');

    context.request.agent_id = 'edu-bot-1';
    try {
      runEduSeedWriteTool.mockReset();
      runEduSeedWriteTool.mockResolvedValueOnce({ ok: true, command: 'submit-project', result: { ok: true } });
      const ok = await router.handle({ ...call, call_id: 'edu-write-3' }, context);
      expect(ok.isError).toBeFalsy();
      expect(JSON.parse(ok.content)).toEqual({ ok: true, command: 'submit-project', result: { ok: true } });
      expect(runEduSeedWriteTool).toHaveBeenCalledWith('router-user', 'edu-bot-1',
        { command: 'submit-project', args: {} },
        expect.objectContaining({ runtimeSessionId, runtimeRequestId: 'req-parent', actor: 'EduSeed BOT' }));

      runEduSeedWriteTool.mockResolvedValueOnce({ ok: false, error: { code: 'E_EDUSEED_ROLE_DENIED', message: 'denied' } });
      const failed = await router.handle({ ...call, call_id: 'edu-write-4' }, context);
      expect(failed.isError).toBe(true);
      expect(JSON.parse(failed.content)).toMatchObject({ ok: false, error: { code: 'E_EDUSEED_ROLE_DENIED' } });
    } finally {
      delete context.request.agent_id;
    }
  });
});
