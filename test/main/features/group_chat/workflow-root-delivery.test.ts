/** Real bus + run/task/workflow storage. Only the provider is scripted; no network/model calls. */
import { beforeAll, beforeEach, afterEach, afterAll, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const provider = vi.hoisted(() => ({ childReturned: false, release: () => {}, gate: Promise.resolve(), error: undefined as unknown, calls: 0 }));
vi.mock('electron', () => ({ app: { isPackaged: false }, BrowserWindow: vi.fn(), dialog: {}, shell: {} }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel(options: any) {
    provider.calls++;
    if (options.agentId === 'owner') {
      try {
        const tool = options.extraTools.find((tool: any) => tool.name === 'dispatch_to');
        const result = await tool.execute({ to: 'child', message: 'Bounded synthetic contribution', kstar: 'skip' });
        if (result.isError) throw new Error(result.content);
        provider.childReturned = true;
        await provider.gate;
      } catch (error) { provider.error = error; throw error; }
    }
    yield { type: 'final', text: 'Synthetic delivery <agent-result status="success" />' };
    yield { type: 'done' };
  },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
  abortActiveSessionsForConversation: () => 0, hasActiveSession: () => false,
}));

const uid = 'workflow-delivery-user';
let dir: string, previous: string | undefined, serial = 0, cid: string;
let bus: typeof import('../../../../src/main/features/group_chat/bus');
let collaboration: typeof import('../../../../src/main/features/group_chat/collaboration');
let runs: typeof import('../../../../src/main/features/group_chat/run_store');
let tasks: typeof import('../../../../src/main/features/cogseed_backend/task-store');
let bridge: typeof import('../../../../src/main/features/cogseed_backend/group-chat-task-bridge')['groupChatTaskBridge'];
beforeAll(async () => {
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-root-delivery-'));
  process.env.COGSEED_WORKSPACE_ROOT = dir;
  (await import('../../../../src/main/features/users')).activateUser(uid);
  for (const id of ['owner', 'child']) {
    const folder = path.join(dir, uid, 'cloud/agents', id); fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'agent.json'), JSON.stringify({ agent_id: id, name: id, workflow: 'Synthetic local workflow', skill_list: [] }));
  }
  bus = await import('../../../../src/main/features/group_chat/bus');
  collaboration = await import('../../../../src/main/features/group_chat/collaboration');
  runs = await import('../../../../src/main/features/group_chat/run_store');
  tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  bridge = (await import('../../../../src/main/features/cogseed_backend/group-chat-task-bridge')).groupChatTaskBridge;
});
beforeEach(async () => {
  (await import('../../../../src/main/features/users')).activateUser(uid);
  cid = `workflow-delivery-${++serial}`;
  await (await import('../../../../src/main/features/chats')).createConversation(uid, { conversationId: cid, personalBotAgentId: 'owner' });
  const state = await import('../../../../src/main/features/group_chat/state');
  for (const id of ['owner', 'child']) await state.addMember(uid, cid, { kind: 'agent', id, name: id });
  provider.calls = 0; provider.childReturned = false; provider.error = undefined;
  provider.gate = new Promise<void>(resolve => { provider.release = resolve; });
});
afterEach(async () => { provider.release(); await bus.dropConv(uid, cid); vi.restoreAllMocks(); });
afterAll(async () => {
  await drainMainRuntimeForTest(uid);
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(dir, { recursive: true, force: true });
});
async function drainBus() {
  await vi.waitFor(() => {
    expect(bus.isQuiescent(uid, cid)).toBe(true);
    expect(bus._cidStateForTest(uid, cid)?.backgroundWrites.size || 0).toBe(0);
  }, { timeout: 10000, interval: 10 });
}
async function storedFinishedRoot() {
  const run = (await runs.createRun({ uid, cid, submittedText: 'Synthetic root goal', memberAgentIds: ['owner', 'child'], mentionAgentIds: ['owner'], personalBotOwnerId: 'owner', personalBotRoot: true }))!;
  const root = (await bridge.startRun({ userId: uid, conversationId: cid, runId: run.run_id, sourceMessageId: 'source' }))!;
  await runs.recordRunDispatch(uid, cid, run.run_id, 'owner', 'owner-turn');
  await runs.recordRunDispatch(uid, cid, run.run_id, 'child', 'child-turn');
  const prepared = await collaboration.prepareNestedDispatchStep(uid, cid, { objective: 'Synthetic root goal', task: 'Child contribution', actor_id: 'child', source_tool: 'dispatch_to', group_chat_run_id: run.run_id });
  await collaboration.beginWorkflowStepAttempt(uid, cid, prepared.step.id, { actor_id: 'child', actor_kind: 'agent' });
  await collaboration.startPreparedNestedDispatchStep(uid, cid, prepared.step.id);
  await collaboration.finishNestedDispatchStep(uid, cid, prepared.step.id, { result: 'Actual stored child result' });
  await collaboration.finishWorkflowStepAttempt(uid, cid, prepared.step.id, { status: 'completed' });
  for (const id of ['owner', 'child']) await runs.recordRunActorTerminal(uid, cid, run.run_id, id, { terminal: 'done', messages: 1, artifacts: [] });
  const { appendJsonlAtomic, nowIso } = await import('../../../../src/main/storage');
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  const deliveryId = `root-delivery-${run.run_id}`;
  await appendJsonlAtomic(conversationLayout(uid, cid).messageFile, { id: deliveryId, ts: nowIso(), from: 'owner', to: ['user'], text: 'Stored final result', run_id: run.run_id, turn_id: 'owner-turn', turn_end: true });
  await runs.recordPersonalBotFinalDelivery(uid, cid, run.run_id, 'owner', deliveryId);
  await runs.finalizeRun(uid, cid, run.run_id);
  const saved = (await runs.readRun(uid, cid, run.run_id))!;
  await runs.publishPendingRunSummary(uid, cid, run.run_id, saved.summary_publication!.publication_id, async () => {});
  expect((await tasks.readCogSeedTask(uid, root.taskId))?.status).toBe('completed');
  return { run, root, prepared };
}

it('actual bus leaves completed child running until root final delivery, then closes aggregate', async () => {
  const sent = await (await import('../../../../src/main/features/group_chat')).send({ userId: uid, cid, text: 'Synthetic bounded goal', member_agent_ids: ['child'], submit_request_id: 'live-root' });
  expect(sent.ok).toBe(true);
  try {
    await vi.waitFor(() => { expect(provider.error).toBeUndefined(); expect(provider.childReturned).toBe(true); }, { timeout: 10000, interval: 10 });
    const workflow = (await collaboration.readActiveWorkflowRun(uid, cid))!;
    expect(workflow.steps).toHaveLength(1); expect(workflow.steps[0].status).toBe('completed');
    expect(workflow.status).toBe('running'); expect(workflow.steps[0].group_chat_run_id).toBe(sent.msg!.run_id);
    provider.release(); await drainBus();
    expect((await runs.readRun(uid, cid, sent.msg!.run_id!))?.status).toBe('completed');
    // Raw durable read proves bus settlement; a status reader must not hide a missing live hook.
    const persisted = JSON.parse(fs.readFileSync(collaboration.collaborationPaths(uid, cid).runFile(workflow.id), 'utf8'));
    expect(persisted).toMatchObject({ status: 'completed', phase: 'completed' });
  } finally { provider.release(); }
});

it('reopen reconciles an already published completed root and ignores an older waiting root', async () => {
  const old = (await runs.createRun({ uid, cid, submittedText: 'Earlier unrelated wait', memberAgentIds: ['owner'], mentionAgentIds: ['owner'], personalBotOwnerId: 'owner', personalBotRoot: true }))!;
  const oldRoot = (await bridge.startRun({ userId: uid, conversationId: cid, runId: old.run_id, sourceMessageId: 'old-source' }))!;
  await bridge.finishTask({ userId: uid, taskId: oldRoot.taskId, status: 'waiting_input' });
  const { prepared } = await storedFinishedRoot();
  const off = bus.subscribe(uid, cid, () => {});
  try { await drainBus(); } finally { off(); }
  expect((await collaboration.readWorkflowRun(uid, cid, prepared.run.id))?.status).toBe('completed');
  expect((await tasks.readCogSeedTask(uid, oldRoot.taskId))?.status).toBe('waiting_user');
  expect(provider.calls).toBe(0);
});

it('main snapshot read repairs persisted workflow/context once after restart without re-executing', async () => {
  const { prepared } = await storedFinishedRoot();
  const snapshot = await collaboration.readActiveCollaborationState(uid, cid);
  expect(snapshot?.run.status).toBe('completed'); expect(snapshot?.context.phase).toBe('completed');
  expect(snapshot?.snapshot.status).toBe('completed');
  const files = collaboration.collaborationPaths(uid, cid);
  const before = [files.runFile(prepared.run.id), files.contextFile(prepared.context.id), files.eventsFile].map(file => fs.readFileSync(file, 'utf8'));
  await collaboration.readActiveCollaborationState(uid, cid);
  expect([files.runFile(prepared.run.id), files.contextFile(prepared.context.id), files.eventsFile].map(file => fs.readFileSync(file, 'utf8'))).toEqual(before);
  expect(provider.calls).toBe(0);
});

it.each(['root-running', 'root-failed', 'root-cancelled', 'root-waiting', 'run-running', 'actor-pending', 'duplicate-root', 'missing-delivery', 'foreign-delivery', 'pending-step', 'mixed-run', 'unbound-step', 'blocking-gate', 'review-gate', 'missing-gate', 'failed-step', 'running-attempt', 'failed-attempt', 'wrong-account'] as const)('does not falsely settle %s', async variant => {
  const { run, root, prepared } = await storedFinishedRoot();
  if (variant.startsWith('root-')) await tasks.updateCogSeedTask(uid, root.taskId, task => ({ ...task, status: variant === 'root-running' ? 'running' : variant === 'root-failed' ? 'failed' : variant === 'root-waiting' ? 'waiting_user' : 'cancelled' }));
  if (variant === 'run-running') await runs.updateRun(uid, cid, run.run_id, row => ({ ...row, status: 'running' }));
  if (variant === 'actor-pending') await runs.updateRun(uid, cid, run.run_id, row => { row.actors.find(actor => actor.agent_id === 'child')!.terminal = 'pending'; return row; });
  if (variant === 'duplicate-root') await tasks.createCogSeedTask(uid, { requestId: 'req-ambiguous-root', task: 'Other exact-run root', conversationId: cid, executionKind: 'group-chat', groupChatRunId: run.run_id });
  if (variant === 'missing-delivery') await runs.updateRun(uid, cid, run.run_id, row => { delete row.owner_final_delivery_step_id; return row; });
  if (variant === 'foreign-delivery') await runs.updateRun(uid, cid, run.run_id, row => ({ ...row, owner_final_delivery_step_id: 'not-this-run-message' }));
  if (variant === 'pending-step') await collaboration.planWorkflowSteps(uid, cid, prepared.run.id, [{ title: 'Still owed', actor_id: 'child' }]);
  if (variant === 'mixed-run') {
    const foreign = await collaboration.prepareNestedDispatchStep(uid, cid, { objective: 'Other run', task: 'Foreign contribution', actor_id: 'child', source_tool: 'dispatch_to', group_chat_run_id: 'run-foreign' });
    await collaboration.startPreparedNestedDispatchStep(uid, cid, foreign.step.id);
    await collaboration.finishNestedDispatchStep(uid, cid, foreign.step.id, { result: 'Foreign success still grants no ownership' });
  }
  if (variant === 'unbound-step' || variant === 'failed-step' || variant === 'running-attempt' || variant === 'failed-attempt' || variant === 'missing-gate') {
    // Legacy/corrupt persisted shapes are isolated to this synthetic workspace.
    const file = collaboration.collaborationPaths(uid, cid).runFile(prepared.run.id), value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (variant === 'unbound-step') delete value.steps[0].group_chat_run_id;
    if (variant === 'failed-step') value.steps[0].status = 'failed';
    if (variant === 'running-attempt') { value.steps[0].attempts[0].status = 'running'; delete value.steps[0].attempts[0].completed_at; }
    if (variant === 'failed-attempt') value.steps[0].attempts[0].status = 'failed';
    if (variant === 'missing-gate') delete value.steps[0].gate_result_id;
    fs.writeFileSync(file, JSON.stringify(value));
  }
  if (variant === 'blocking-gate') await collaboration.recordGateResult(uid, cid, prepared.run.id, prepared.step.id, { name: 'Review required', status: 'needs_review', checks: [], blocks_workflow: true });
  if (variant === 'review-gate') await collaboration.recordGateResult(uid, cid, prepared.run.id, prepared.step.id, { name: 'Unresolved result', status: 'needs_review', checks: [], blocks_workflow: false });
  if (variant === 'wrong-account') (await import('../../../../src/main/features/users')).activateUser('other-user');
  const files = collaboration.collaborationPaths(uid, cid);
  const before = [files.runFile(prepared.run.id), files.contextFile(prepared.context.id)].map(file => fs.readFileSync(file, 'utf8'));
  await collaboration.readActiveCollaborationState(uid, cid).catch(error => { if (variant !== 'wrong-account') throw error; });
  expect([files.runFile(prepared.run.id), files.contextFile(prepared.context.id)].map(file => fs.readFileSync(file, 'utf8'))).toEqual(before);
  expect(provider.calls).toBe(0);
});

it.each(['running', 'waiting_input'] as const)('protects exact-run asynchronous child task %s despite an inconsistent completed root', async status => {
  const { run, root, prepared } = await storedFinishedRoot();
  const child = (await bridge.startTurn({ userId: uid, conversationId: cid, runId: run.run_id, parentTaskId: root.taskId, turnId: `async-child-${cid}`, sourceMessageId: 'async-source', actorId: 'child', actorKind: 'agent' }))!;
  if (status === 'waiting_input') await bridge.finishTask({ userId: uid, taskId: child.taskId, status });
  expect((await collaboration.readActiveCollaborationState(uid, cid))?.run.status).toBe('running');
  expect((await collaboration.readWorkflowRun(uid, cid, prepared.run.id))?.status).toBe('running');
});

it.each(['context', 'aggregate'] as const)('recovers a failed %s write through the next owning read', async boundary => {
  const { prepared } = await storedFinishedRoot();
  const files = collaboration.collaborationPaths(uid, cid);
  const target = boundary === 'context' ? files.contextFile(prepared.context.id) : files.runFile(prepared.run.id);
  const storage = await import('../../../../src/main/storage'), original = storage.writeJson;
  let injected = false;
  const write = vi.spyOn(storage, 'writeJson').mockImplementation(async (file, value, current) => {
    if (!injected && file === target) { injected = true; throw new Error('Synthetic interrupted aggregate persistence'); }
    return original(file, value, current);
  });
  await expect(collaboration.readActiveCollaborationState(uid, cid)).rejects.toThrow('Synthetic interrupted');
  write.mockRestore(); expect(injected).toBe(true);
  expect((await collaboration.readWorkflowRun(uid, cid, prepared.run.id))?.status).toBe('running');
  const recovered = await collaboration.readActiveCollaborationState(uid, cid);
  expect(recovered?.run.status).toBe('completed'); expect(recovered?.context.phase).toBe('completed');
  expect(provider.calls).toBe(0);
});

it.each(['account-switch', 'run-reopened'] as const)('fences %s at the actual atomic storage boundary', async boundary => {
  const { run, prepared } = await storedFinishedRoot();
  const files = collaboration.collaborationPaths(uid, cid);
  const before = fs.readFileSync(files.contextFile(prepared.context.id), 'utf8');
  const storage = await import('../../../../src/main/storage'), original = storage.writeJson;
  let injected = false;
  const write = vi.spyOn(storage, 'writeJson').mockImplementation(async (file, value, current) => {
    if (!injected && file === files.contextFile(prepared.context.id)) {
      injected = true;
      if (boundary === 'account-switch') (await import('../../../../src/main/features/users')).activateUser('other-user');
      else await runs.updateRun(uid, cid, run.run_id, row => ({ ...row, status: 'running' }));
    }
    return original(file, value, current);
  });
  await expect(collaboration.readActiveCollaborationState(uid, cid)).rejects.toThrow();
  write.mockRestore(); expect(injected).toBe(true);
  expect(fs.readFileSync(files.contextFile(prepared.context.id), 'utf8')).toBe(before);
  expect((await collaboration.readWorkflowRun(uid, cid, prepared.run.id))?.status).toBe('running');
});

it('repairs an already completed aggregate with stale context and missing completion audit', async () => {
  const { prepared } = await storedFinishedRoot();
  const files = collaboration.collaborationPaths(uid, cid);
  await (await import('../../../../src/main/storage')).writeJson(files.runFile(prepared.run.id), { ...prepared.run, status: 'completed', phase: 'completed', steps: (await collaboration.readWorkflowRun(uid, cid, prepared.run.id))!.steps });
  const recovered = await collaboration.readActiveCollaborationState(uid, cid);
  expect(recovered?.run.status).toBe('completed'); expect(recovered?.context.phase).toBe('completed');
  const events = await collaboration.readCollaborationEvents(uid, cid, 0);
  expect(events.filter(event => event.type === 'workflow_completed')).toHaveLength(1);
});

it.each(['before', 'after'] as const)('repairs %s-append audit failure without duplicate completion events', async boundary => {
  const { prepared } = await storedFinishedRoot();
  const files = collaboration.collaborationPaths(uid, cid);
  const storage = await import('../../../../src/main/storage'), original = storage.appendJsonlAtomic;
  let injected = false;
  const append = vi.spyOn(storage, 'appendJsonlAtomic').mockImplementation(async (file, record: any, options: any) => {
    if (!injected && file === files.eventsFile && record.type === 'workflow_completed') {
      injected = true;
      if (boundary === 'after') await original(file, record, options);
      throw new Error('Synthetic interrupted completion audit');
    }
    return original(file, record, options);
  });
  await expect(collaboration.readActiveCollaborationState(uid, cid)).rejects.toThrow('Synthetic interrupted');
  append.mockRestore(); expect(injected).toBe(true);
  expect((await collaboration.readWorkflowRun(uid, cid, prepared.run.id))?.status).toBe('completed');
  await collaboration.readActiveCollaborationState(uid, cid);
  await collaboration.readActiveCollaborationState(uid, cid);
  expect((await collaboration.readCollaborationEvents(uid, cid, 0)).filter(event => event.type === 'workflow_completed')).toHaveLength(1);
  expect(provider.calls).toBe(0);
});

it('keeps completion audits independent for successive workflows in one conversation', async () => {
  const first = await storedFinishedRoot();
  await collaboration.readActiveCollaborationState(uid, cid);
  const second = await storedFinishedRoot();
  expect(second.prepared.run.id).not.toBe(first.prepared.run.id);
  const latest = await collaboration.readActiveCollaborationState(uid, cid);
  expect(latest?.run.status).toBe('completed');
  await collaboration.readActiveCollaborationState(uid, cid);
  const events = (await collaboration.readCollaborationEvents(uid, cid, 0))
    .filter(event => event.type === 'workflow_completed');
  expect(events).toHaveLength(2);
  expect(new Set(events.map(event => event.run_id))).toEqual(new Set([first.prepared.run.id, second.prepared.run.id]));
  expect(provider.calls).toBe(0);
});

it('continues independent run settlement when workflow recovery throws', async () => {
  vi.spyOn(collaboration, 'reconcileCompletedRootWorkflow').mockRejectedValue(new Error('Synthetic workflow read failure'));
  const terminals: any[] = [];
  const off = bus.subscribeTaskTerminals(event => { if (event.conversation_id === cid) terminals.push(event); });
  try {
    provider.release();
    const sent = await (await import('../../../../src/main/features/group_chat')).send({ userId: uid, cid,
      text: 'Synthetic bounded goal', member_agent_ids: ['child'], submit_request_id: 'repair-read-failure' });
    expect(sent.ok).toBe(true);
    await drainBus();
    await vi.waitFor(() => expect((bus._cidStateForTest(uid, cid)?.memberRunIds.size || 0)).toBe(0));
    const run = await runs.readRun(uid, cid, sent.msg!.run_id!);
    expect(run?.status).toBe('completed');
    expect(run?.summary_publication?.status).toBe('published');
    expect(terminals.some(event => event.run_id === sent.msg!.run_id && event.status === 'completed')).toBe(true);
  } finally { off(); }
});

it('publishes the run summary despite workflow completion audit failure', async () => {
  const storage = await import('../../../../src/main/storage'), original = storage.appendJsonlAtomic;
  vi.spyOn(storage, 'appendJsonlAtomic').mockImplementation(async (file, record: any, options: any) => {
    if (record.type === 'workflow_completed') throw new Error('Synthetic completion audit unavailable');
    return original(file, record, options);
  });
  provider.release();
  const sent = await (await import('../../../../src/main/features/group_chat')).send({ userId: uid, cid,
    text: 'Synthetic bounded goal', member_agent_ids: ['child'], submit_request_id: 'repair-audit-failure' });
  expect(sent.ok).toBe(true);
  await drainBus();
  const run = await runs.readRun(uid, cid, sent.msg!.run_id!);
  expect(run?.status).toBe('completed');
  expect(run?.summary_publication?.status).toBe('published');
});

it('retains the old account task run if the account switches inside run-specific repair', async () => {
  const users = await import('../../../../src/main/features/users');
  const repair = collaboration.reconcileCompletedRootWorkflow;
  let switched = false;
  vi.spyOn(collaboration, 'reconcileCompletedRootWorkflow').mockImplementation(async (userId, conversationId, runId) => {
    if (runId) {
      switched = true;
      users.activateUser('other-user');
      throw new Error('Synthetic account switch during owned repair');
    }
    return repair(userId, conversationId, runId);
  });
  try {
    provider.release();
    const sent = await (await import('../../../../src/main/features/group_chat')).send({ userId: uid, cid,
      text: 'Synthetic bounded goal', member_agent_ids: ['child'], submit_request_id: 'repair-account-switch' });
    expect(sent.ok).toBe(true);
    await vi.waitFor(() => expect(switched).toBe(true));
    await drainBus();
    expect(bus._cidStateForTest(uid, cid)?.taskRun?.runId).toBe(sent.msg!.run_id);
    expect((await runs.readRun(uid, cid, sent.msg!.run_id!))?.summary_publication?.status).toBe('pending');
  } finally { users.activateUser(uid); }
});
