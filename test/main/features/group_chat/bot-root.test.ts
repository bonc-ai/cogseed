/** Host binding, root capability and required-vs-candidate contracts. No providers. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
type ModelTurn = { onFileWritten: (file: string) => Promise<void>; onOutputsPublished: (files: string[]) => Promise<unknown>; systemPrompt: string; message: string; modelOverride?: { provider?: string; model?: string }; thinkingLevel?: string; extraTools?: import('#core-agent').AgentTool[]; drainSteer?: () => string[] };
const formFixture = vi.hoisted(() => ({ replies: [] as string[], deltas: [] as string[], calls: 0, prompts: [] as string[], beforeReply: undefined as undefined | ((options: ModelTurn) => Promise<void>), decision: '' }));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel(options: ModelTurn) { formFixture.prompts.push(options.systemPrompt); formFixture.calls += 1;
    await formFixture.beforeReply?.(options);
    for (const text of formFixture.deltas.splice(0)) yield { type: 'delta', text };
    yield { type: 'final', text: formFixture.replies.shift() ?? 'Root delivery <agent-result status="success" />' }; yield { type: 'done' }; },
  async chatWithModel() { return { ok: true, text: formFixture.decision, error: '', aborted: false }; },
  abortActiveSessionsForConversation: () => 0, hasActiveSession: () => false,
}));
const uid = 'bot-root-user'; let root: string, previous: string | undefined, cid: string;
const executionFixture = { provider: 'fixture-provider', model: 'fixture-model', effort: 'high' as const };
async function stubExecutionConfigCatalog() {
  const auth = await import('../../../../src/main/features/auth');
  const listEntries = vi.spyOn(auth, 'listEntries').mockResolvedValue({
    entries: [{ provider: executionFixture.provider, model: executionFixture.model }],
  } as any);
  const listModels = vi.spyOn(auth, 'listModels').mockResolvedValue({
    models: [{ id: executionFixture.model, name: 'Fixture model', reasoning: true }],
  } as any);
  return () => { listEntries.mockRestore(); listModels.mockRestore(); };
}
beforeEach(async () => {
  formFixture.beforeReply = undefined; formFixture.decision = '';
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-root-'));
  process.env.COGSEED_WORKSPACE_ROOT = root; vi.resetModules(); formFixture.replies = []; formFixture.deltas = []; formFixture.calls = 0; formFixture.prompts = [];
  (await import('../../../../src/main/features/users')).activateUser(uid);
  for (const id of ['owner', 'policy', 'uninvited']) {
    const dir = path.join(root, uid, 'cloud/agents', id); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ agent_id: id, name: id, description_zh: id === 'policy' ? '报销核对' : '资料研究', workflow: 'Bound workflow ' + id }));
  }
  cid = (await (await import('../../../../src/main/features/personal_bot')).openPersonalBotConversation(uid, { agentId: 'owner' })).conversation_id;
});
afterEach(async () => {
  await drainMainRuntimeForTest();
  await (await import('../../../../src/main/features/group_chat')).dropConv(uid, cid);
  process.env.COGSEED_WORKSPACE_ROOT = previous; fs.rmSync(root, { recursive: true, force: true });
});
it.each([
  ['课程辅导', '帮助理解概念', '用贴近生活的例子解释，不代答测验。', '解释什么是惯性', '换成公交车的例子'],
  ['沟通写作', '起草简短通知', '只输出可复制的成稿，不外发。', '通知同事本周会议改到周四', '改成更正式的语气'],
  ['代码排障', '根据日志定位问题', '只读诊断，区分已证实的原因和猜测。', '分析构建故障', '只给出验证步骤'],
  ['方案比较', '整理可选方案', '比较成本和周期，按指定格式输出。', '用表格比较两种方案', '只给一句建议'],
  ['报销核对', '检查已有票据', '按票号去重，缺金额单列，不代为提交。', '核对这批票据', '改成按日期排序'],
  ['资料研究', '整理可追溯的来源', '按主题分组，不确定处保留原文，不发邮件。', '整理这些摘录', '只保留有出处的部分'],
  ['发布检查', '评估变更影响', '只读核对测试证据，不构建、不部署。', '给变更列风险', '按优先级调整'],
])('delivers the saved %s workflow to the first turn and revision', async (name, description, instructions, first, revision) => {
  const agents = await import('../../../../src/main/features/agents');
  const bots = await import('../../../../src/main/features/personal_bot');
  const api = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const created = await agents.createPersonalAssistantForUser(uid, { name, description, instructions });
  const agentId = created!.agent_id;
  await bots.addPersonalBotToShelf(uid, agentId);
  const session = await bots.openPersonalBotConversation(uid, { agentId });
  const source = session.conversation_id;
  try {
    for (const [index, text] of [first, revision].entries()) {
      const result = await api.send({ userId: uid, cid: source, text, submit_request_id: 'profile-turn-' + index });
      expect(result.ok, result.error).toBe(true);
      await vi.waitFor(() => {
        expect(formFixture.prompts).toHaveLength(index + 1);
        expect(bus.isQuiescent(uid, source)).toBe(true);
      }, { timeout: 5000 });
      const prompt = formFixture.prompts[index];
      const policy = (await import('../../../../src/main/prompts/loader')).prompts.load('chat_reply_policy').trim();
      expect(policy).toContain('## Ordinary reply structure');
      expect(prompt.split(policy)).toHaveLength(2);
      expect(prompt.indexOf(policy)).toBeLessThan(prompt.indexOf('## Runtime injection'));
      for (const part of [name, description, instructions]) expect(prompt).toContain(part);
      expect(prompt).not.toMatch(/daily report|itemized timesheet|Bound workflow owner/i);
    }
  } finally {
    await api.dropConv(uid, source);
  }
});

it('resolves bound root without mentions and separates available members from required actors', async () => {
  const policy = await import('../../../../src/main/features/personal_bot_collaboration');
  expect(await policy.resolvePersonalBotCollaboration(uid, cid, 'owner', ['policy'], [])).toEqual({ ownerId: 'owner', memberIds: ['owner', 'policy'], requiredIds: ['owner'] });
  await expect(policy.resolvePersonalBotCollaboration(uid, cid, 'uninvited', ['policy'], [])).rejects.toThrow('binding');
});
it('routes the real root to the bound BOT and persists root mode without Commander delivery', async () => {
  const facade = await import('../../../../src/main/features/group_chat');
  const sent = await facade.send({ userId: uid, cid, text: 'Synthetic root work', member_agent_ids: ['policy'], submit_request_id: 'root-once' });
  expect(sent.ok).toBe(true); expect(sent.msg?.to).toEqual(['owner']);
  expect(sent.msg?.member_snapshot).toMatchObject({ personal_bot_owner_id: 'owner', personal_bot_root: true });
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const run = await store.readRun(uid, cid, (await store.listRunIds(uid, cid))[0]);
  expect(run?.input_snapshot).toMatchObject({ personal_bot_owner_id: 'owner', personal_bot_root: true, mention_agent_ids: ['owner'] });
  expect(run?.actors.map(a => a.agent_id)).toEqual(['owner']);
});
it('grants coordination only to the live host-bound top-level root, preserving historical mode', async () => {
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const policy = await import('../../../../src/main/features/personal_bot_collaboration');
  const create = (personalBotRoot = true) => store.createRun({ uid, cid, submittedText: 'root', memberAgentIds: ['owner', 'policy'], mentionAgentIds: ['owner'], personalBotOwnerId: 'owner', personalBotRoot });
  const run = (await create())!;
  expect(await policy.resolvePersonalBotRootRole(uid, cid, run.run_id, 'owner', false)).toBe(true);
  expect(await policy.resolvePersonalBotRootRole(uid, cid, run.run_id, 'owner', true)).toBe(false);
  expect(await policy.resolvePersonalBotRootRole(uid, cid, run.run_id, 'policy', false)).toBe(false);
  expect(await policy.resolvePersonalBotRootRole(uid, cid, (await create(false))!.run_id, 'owner', false)).toBe(false);
  await (await import('../../../../src/main/features/chats')).updateConversation(uid, cid, { personal_bot_agent_id: 'policy' });
  await expect(policy.resolvePersonalBotRootRole(uid, cid, run.run_id, 'owner', false)).rejects.toThrow('binding');
});
it('final delivery checks actually dispatched optional collaborators as well as mentions', async () => {
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const run = (await store.createRun({ uid, cid, submittedText: 'root', memberAgentIds: ['owner', 'policy'], mentionAgentIds: ['owner'], personalBotOwnerId: 'owner', personalBotRoot: true }))!;
  await store.recordRunDispatch(uid, cid, run.run_id, 'policy', 'optional-turn');
  const { assertPersonalBotCollaborationDispatch: check } = await import('../../../../src/main/features/personal_bot_collaboration');
  await expect(check(uid, cid, run.run_id, 'owner', true)).rejects.toThrow('not settled');
  await store.recordRunActorTerminal(uid, cid, run.run_id, 'policy', { terminal: 'blocked', reason: 'waiting_user' });
  await expect(check(uid, cid, run.run_id, 'owner', true)).rejects.toThrow('not settled');
  await store.recordRunActorTerminal(uid, cid, run.run_id, 'policy', { terminal: 'failed', reason: 'unavailable' });
  await expect(check(uid, cid, run.run_id, 'owner', true)).resolves.toBeUndefined();
});

it.each(['disabled', 'space'])('stale historical candidate %s cannot lock the bound BOT; explicit selection still fails and authorization can recover', async kind => {
  const state = await import('../../../../src/main/features/group_chat/state');
  await state.addMember(uid, cid, { kind: 'agent', id: 'policy', name: 'policy' });
  const enabled = await import('../../../../src/main/features/component_enabled');
  const chats = await import('../../../../src/main/features/chats');
  const spaces = await import('../../../../src/main/features/spaces');
  if (kind === 'disabled') enabled.setAgentEnabled(uid, 'policy', false);
  else {
    const space = await spaces.createSpace(uid, { name: 'owner only', extra_agents: ['owner'] });
    if (!space.ok) throw new Error('space fixture failed');
    await chats.updateConversation(uid, cid, { space_id: space.space.space_id });
  }
  const { resolvePersonalBotCollaboration: resolve } = await import('../../../../src/main/features/personal_bot_collaboration');
  expect(await resolve(uid, cid, 'owner', [], [])).toMatchObject({ memberIds: ['owner'], requiredIds: ['owner'] });
  await expect(resolve(uid, cid, 'owner', ['policy'], [])).rejects.toThrow();
  await expect(resolve(uid, cid, 'owner', [], ['policy'])).rejects.toThrow();
  if (kind === 'disabled') enabled.setAgentEnabled(uid, 'policy', true);
  else {
    const space = await spaces.createSpace(uid, { name: 'restored', extra_agents: ['owner', 'policy'] });
    if (!space.ok) throw new Error('space fixture failed');
    await chats.updateConversation(uid, cid, { space_id: space.space.space_id });
  }
  expect(await resolve(uid, cid, 'owner', [], [])).toMatchObject({ memberIds: ['owner', 'policy'], requiredIds: ['owner'] });
});

it('a waiting native execution keeps its existing executor instead of acquiring a new group root', async () => {
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const created = await tasks.createCogSeedTask(uid, { requestId: 'req-older-native', task: 'Original native goal', conversationId: cid, agentId: 'owner', executionKind: 'cogseed-native' });
  await tasks.updateCogSeedTask(uid, created.task.taskId, task => ({ ...task, status: 'waiting_user' }));
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const admissions: any[] = [];
  bus._setInteractiveFollowupStarterForTest(async input => { admissions.push(input); return { taskId: created.task.taskId, status: 'waiting_user' }; });
  try {
    const send = (await import('../../../../src/main/features/group_chat')).send;
    const input = { userId: uid, cid, text: 'Continue the original waiting task', submit_request_id: 'native-continuation' };
    const sent = await send(input);
    expect(sent.ok).toBe(true);expect(admissions).toHaveLength(1);
    expect(sent.msg?.member_snapshot?.personal_bot_root).toBeUndefined();
    expect((await tasks.readCogSeedTask(uid, created.task.taskId))?.status).toBe('waiting_user');
    const replay = await send(input);
    expect(replay.ok).toBe(true);
    expect(replay.msg?.id).toBe(sent.msg?.id);
    expect(admissions).toHaveLength(1);
    expect((await (await import('../../../../src/main/features/group_chat')).readMessages(uid, cid))
      .filter(row => row.from === 'user')).toHaveLength(1);
  } finally { bus._setInteractiveFollowupStarterForTest(null); }
});

it.each(['created', 'queued', 'running', 'waiting_user', 'recoverable'] as const)(
  'rejects a model-setting message while the Runtime root task is %s without writing', async status => {
    const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
    const runs = await import('../../../../src/main/features/group_chat/run_store');
    const api = await import('../../../../src/main/features/group_chat');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const restoreAuth = await stubExecutionConfigCatalog();
    const created = await tasks.createCogSeedTask(uid, {
      requestId: `req-q3-continuation-${status}`, task: 'Original runtime goal',
      conversationId: cid, agentId: 'owner', executionKind: 'cogseed-native',
    });
    if (status !== 'created') {
      await tasks.updateCogSeedTask(uid, created.task.taskId, task => ({ ...task, status }));
    }
    const admissions: any[] = [];
    bus._setInteractiveFollowupStarterForTest(async input => {
      admissions.push(input);
      return { taskId: created.task.taskId, status: 'waiting_user' };
    });
    try {
      const messagesBefore = (await api.readMessages(uid, cid)).length;
      const runIdsBefore = (await runs.listRunIds(uid, cid)).length;
      const sent = await api.send({
        userId: uid, cid, text: 'Continue with another model',
        submit_request_id: `q3-continuation-config-${status}`,
        execution_config: executionFixture,
      });
      expect(sent.ok).toBe(false);
      expect(sent.code).toBe('E_RUNTIME_CONTINUATION_MODEL_LOCKED');
      expect(sent.error).toBe((await import('../../../../src/main/i18n')).t('cogseed.execution_config_continuation_locked'));
      expect(admissions).toHaveLength(0);
      expect((await api.readMessages(uid, cid)).length).toBe(messagesBefore);
      expect((await runs.listRunIds(uid, cid)).length).toBe(runIdsBefore);
      expect((await tasks.listCogSeedTasks(uid)).map(task => task.taskId)).toEqual([created.task.taskId]);
      expect((await tasks.readCogSeedTask(uid, created.task.taskId))?.status).toBe(status);
    } finally {
      bus._setInteractiveFollowupStarterForTest(null);
      restoreAuth();
    }
  });

it.each(['completed', 'failed', 'cancelled'] as const)(
  'applies the new execution config after the Runtime root task is terminal: %s', async status => {
    const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
    const api = await import('../../../../src/main/features/group_chat');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const restoreAuth = await stubExecutionConfigCatalog();
    const created = await tasks.createCogSeedTask(uid, {
      requestId: `req-q3-terminal-${status}`, task: 'Already finished runtime goal',
      conversationId: cid, agentId: 'owner', executionKind: 'cogseed-native',
    });
    await tasks.updateCogSeedTask(uid, created.task.taskId, task => ({ ...task, status }));
    let observed: ModelTurn | undefined;
    formFixture.beforeReply = async options => { observed = options; };
    formFixture.replies = ['Fresh work <agent-result status="success" />'];
    try {
      const sent = await api.send({
        userId: uid, cid, text: 'A fresh request after the terminal task',
        submit_request_id: `q3-terminal-config-${status}`,
        execution_config: executionFixture,
      });
      expect(sent.ok, sent.error).toBe(true);
      await vi.waitFor(() => expect(formFixture.calls).toBe(1), { timeout: 5000 });
      expect(observed?.modelOverride).toEqual({
        provider: executionFixture.provider, model: executionFixture.model,
      });
      expect(observed?.thinkingLevel).toBe(executionFixture.effort);
      await vi.waitFor(async () => expect(bus.isQuiescent(uid, cid)).toBe(true), { timeout: 5000 });
    } finally {
      restoreAuth();
    }
  });

it('rejects per-source execution configs for a Runtime continuation without claiming the request', async () => {
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const api = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const restoreAuth = await stubExecutionConfigCatalog();
  const created = await tasks.createCogSeedTask(uid, {
    requestId: 'req-q3-source-config', task: 'Original runtime source config goal',
    conversationId: cid, agentId: 'owner', executionKind: 'cogseed-native',
  });
  await tasks.updateCogSeedTask(uid, created.task.taskId, task => ({ ...task, status: 'waiting_user' }));
  const admissions: any[] = [];
  bus._setInteractiveFollowupStarterForTest(async input => {
    admissions.push(input);
    return { taskId: created.task.taskId, status: 'waiting_user' };
  });
  try {
    const request = { userId: uid, cid, text: 'Continue with a per-source model' };
    const sent = await api.send({
      ...request, submit_request_id: 'q3-source-config',
      execution_configs: { internal: executionFixture },
    });
    expect(sent.ok).toBe(false);
    expect(sent.code).toBe('E_RUNTIME_CONTINUATION_MODEL_LOCKED');
    expect(sent.error).toBe((await import('../../../../src/main/i18n')).t('cogseed.execution_config_continuation_locked'));
    expect(admissions).toHaveLength(0);
    expect(await api.readMessages(uid, cid)).toHaveLength(0);
    expect((await tasks.listCogSeedTasks(uid)).map(task => task.taskId)).toEqual([created.task.taskId]);

    const retried = await api.send({ ...request, submit_request_id: 'q3-source-config' });
    expect(retried.ok, retried.error).toBe(true);
    expect(admissions).toHaveLength(1);
    expect((await api.readMessages(uid, cid)).filter(row => row.from === 'user')).toHaveLength(1);
  } finally {
    bus._setInteractiveFollowupStarterForTest(null);
    restoreAuth();
  }
});

it('keeps the browser verification refusal ahead of the execution-config continuation guard', async () => {
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const api = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const restoreAuth = await stubExecutionConfigCatalog();
  const created = await tasks.createCogSeedTask(uid, {
    requestId: 'req-q3-browser-wait', task: 'Wait for browser verification',
    conversationId: cid, agentId: 'owner', executionKind: 'cogseed-native',
  });
  await tasks.updateCogSeedTask(uid, created.task.taskId, task => ({
    ...task, status: 'waiting_user', errorCode: 'browser_verification_required',
  }));
  const admissions: any[] = [];
  bus._setInteractiveFollowupStarterForTest(async input => {
    admissions.push(input);
    return { taskId: created.task.taskId, status: 'waiting_user' };
  });
  try {
    const messagesBefore = (await api.readMessages(uid, cid)).length;
    const sent = await api.send({
      userId: uid, cid, text: 'Continue after browser verification',
      submit_request_id: 'q3-browser-config', execution_config: executionFixture,
    });
    expect(sent.ok).toBe(false);
    expect(sent.error).toBe((await import('../../../../src/main/i18n')).t('cogseed.browser_verification_required'));
    expect(admissions).toHaveLength(0);
    expect((await api.readMessages(uid, cid)).length).toBe(messagesBefore);
    expect((await tasks.listCogSeedTasks(uid)).map(task => task.taskId)).toEqual([created.task.taskId]);
  } finally {
    bus._setInteractiveFollowupStarterForTest(null);
    restoreAuth();
  }
});

it('keeps a waiting Group Chat projection task (form owner) out of the Runtime config guard', async () => {
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const api = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const restoreAuth = await stubExecutionConfigCatalog();
  const run = (await runs.createRun({
    uid, cid, submittedText: 'Ask a group-chat-owned form question',
    memberAgentIds: ['owner'], mentionAgentIds: ['owner'],
    personalBotOwnerId: 'owner', personalBotRoot: true,
  }))!;
  const created = await tasks.createCogSeedTask(uid, {
    requestId: 'req-q3-form-projection', task: 'Ask a group-chat-owned form question',
    conversationId: cid, agentId: 'owner', executionKind: 'group-chat',
    groupChatRunId: run.run_id,
    groupChatTurnId: 'turn-q3-form-projection',
    groupChatSourceMessageId: 'msg-q3-form-projection',
    groupChatActorKind: 'agent',
  });
  await tasks.updateCogSeedTask(uid, created.task.taskId, task => ({ ...task, status: 'waiting_user' }));
  expect(created.task).toMatchObject({ executionKind: 'group-chat', groupChatRunId: run.run_id });
  expect((await tasks.readCogSeedTask(uid, created.task.taskId))?.status).toBe('waiting_user');
  let observed: ModelTurn | undefined;
  formFixture.beforeReply = async options => { observed = options; };
  formFixture.replies = ['Form owner continues here <agent-result status="success" />'];
  try {
    const sent = await api.send({
      userId: uid, cid, text: 'Answer with a fresh model selection',
      submit_request_id: 'q3-form-config', execution_config: executionFixture,
    });
    expect(sent.ok, sent.error).toBe(true);
    await vi.waitFor(() => expect(formFixture.calls).toBe(1), { timeout: 5000 });
    expect(observed?.modelOverride).toEqual({
      provider: executionFixture.provider, model: executionFixture.model,
    });
    expect(observed?.thinkingLevel).toBe(executionFixture.effort);
    await vi.waitFor(async () => expect(bus.isQuiescent(uid, cid)).toBe(true), { timeout: 5000 });
  } finally {
    restoreAuth();
  }
});

it('retrying only unfinished collaborator work also resumes its waiting root BOT', async () => {
  const facade = await import('../../../../src/main/features/group_chat');
  const store = await import('../../../../src/main/features/group_chat/run_store');
  // Persist the previous schema explicitly. New mentions no longer create a
  // required owner handoff, but existing waiting runs must still resume it.
  const state = await import('../../../../src/main/features/group_chat/state');
  for (const id of ['owner', 'policy']) await state.addMember(uid, cid, { kind: 'agent', id });
  const run = await store.createRun({ uid, cid, submittedText: 'Root work with a required collaborator',
    memberAgentIds: ['owner', 'policy'], mentionAgentIds: ['owner', 'policy'], personalBotOwnerId: 'owner', personalBotRoot: true });
  const runId = run!.run_id;
  await store.recordRunDispatch(uid, cid, runId, 'owner', 'prior-turn');
  await store.recordRunActorTerminal(uid, cid, runId, 'owner', { terminal: 'blocked', reason: 'waiting_user' });
  await store.finalizeRun(uid, cid, runId);
  const retry = await facade.retryRun({ userId: uid, cid, runId, agentIds: ['policy'], requestId: 'retry-policy-only' });
  expect(retry.ok).toBe(true);expect(retry.msg?.to).toEqual(['owner']);
  await vi.waitFor(async () => expect((await store.readRun(uid, cid, runId))?.actors.find(a => a.agent_id === 'owner')?.attempts).toBe(2));
});

it('editing a root-only message preserves the BOT root submission and authorized candidate scope', async () => {
  const facade = await import('../../../../src/main/features/group_chat');
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const sent = await facade.send({ userId: uid, cid, text: 'Original goal', member_agent_ids: ['policy'], submit_request_id: 'root-before-edit' });
  expect(sent.ok, sent.error).toBe(true);
  // The actor queue can drain before the backend finishes publishing the root turn.
  await vi.waitFor(async () => {
    expect(await store.readRun(uid, cid, sent.msg!.run_id!)).toMatchObject({
      status: 'completed', summary_publication: { status: 'published' },
    });
    expect((await facade.runtimeStatus(uid, cid)).processing).toBe(false);
  });
  const edited = await facade.replaceUserMessage({ userId: uid, cid, messageId: sent.msg!.id, text: 'Revised goal' });
  expect(edited.ok, edited.error).toBe(true);
  expect(edited.msg?.to).toEqual(['owner']);
  expect(edited.msg?.member_snapshot).toMatchObject({ personal_bot_root: true, personal_bot_owner_id: 'owner', member_agent_ids: ['owner', 'policy'] });
});

it.each(['cli', 'p3394-gateway'] as const)('single external %s conversation retains its execution actor without platform root authority', async kind => {
  const externalCid = 'single-' + kind;
  const dir = path.join(root, uid, 'cloud/agents', 'external');fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ agent_id: 'external', name: 'external', workflow: 'External work', runtime: { kind, cli: 'codex' } }));
  (await import('../../../../src/main/features/agents')).invalidateAgentListCacheForUser(uid);
  await (await import('../../../../src/main/features/chats')).createConversation(uid, { conversationId: externalCid });
  const bus = await import('../../../../src/main/features/group_chat/bus');const seen: string[] = [];
  bus._setActorTurnPreBodyHookForTest(async (_state, actor) => { seen.push(actor.id); throw new Error('Synthetic external execution boundary: never launch a CLI or remote transport'); });
  try {
    const sent = await (await import('../../../../src/main/features/group_chat')).send({ userId: uid, cid: externalCid, text: 'External standalone goal', recipient_agent_id: 'external', recipient_origin: 'user_selection', submit_request_id: 'external-once' });
    expect(sent.ok).toBe(true);expect(sent.msg?.to).toEqual(['external']);
    expect(sent.msg?.member_snapshot?.personal_bot_root).toBeUndefined();
    await vi.waitFor(() => expect(seen).toEqual(['external']));
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const run = (await store.readRun(uid, externalCid, sent.msg!.run_id!))!;
    expect(run.input_snapshot.personal_bot_owner_id).toBeUndefined();expect(run.input_snapshot.personal_bot_root).toBeUndefined();
    expect(await (await import('../../../../src/main/features/personal_bot_collaboration')).resolvePersonalBotRootRole(uid, externalCid, run.run_id, 'external', false)).toBe(false);
    expect(run.actors.some(a => a.reason === 'owner_final_delivery_missing')).toBe(false);
  } finally { bus._setActorTurnPreBodyHookForTest(null);await bus.dropConv(uid, externalCid); }
});


it('hides ordinary group observation rows from task cards while retaining original form work', async () => {
  formFixture.replies = [
    'A plain reply. <agent-result status="success" />',
    '<agent-input-form>\n{"fields":[{"id":"answer","label":"Answer","type":"text","required":true}]}\n</agent-input-form>',
  ];
  const api=await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const tasks=await import('../../../../src/main/features/cogseed_backend/task-store');
  const {readPersonalBotThreadTasks}=await import('../../../../src/main/features/personal_bot_thread_tasks');
  const first=await api.send({userId:uid,cid,text:'What is one plus one?',submit_request_id:'thread-card-plain'});
  expect(first.ok,first.error).toBe(true);
  await vi.waitFor(async()=>expect((await tasks.listCogSeedTasks(uid)).find(task=>task.groupChatRunId===first.msg?.run_id && task.parentTaskId)?.status).toBe('completed'));
  await vi.waitFor(() => expect(bus.isQuiescent(uid, cid)).toBe(true));
  const request={assistantId:'owner',filter:{kind:'all-readable-spaces' as const}};
  expect((await readPersonalBotThreadTasks(uid,request)).items).toEqual([]);
  expect((await readPersonalBotThreadTasks(uid,{...request,includeConversationRuns:true})).items)
    .toEqual([expect.objectContaining({cid,runId:first.msg?.run_id,conversationRun:true})]);

  const next=await api.send({userId:uid,cid,text:'Need one explicit confirmation',submit_request_id:'thread-card-work'});
  expect(next.ok,next.error).toBe(true);
  const original=await vi.waitFor(async()=>{
    const observed=(await tasks.listCogSeedTasks(uid)).find(task=>task.groupChatRunId===next.msg?.run_id && task.parentTaskId);
    expect(observed?.status).toBe('waiting_user');
    return observed!;
  });
  await vi.waitFor(() => expect(bus.isQuiescent(uid, cid)).toBe(true));
  const items=(await readPersonalBotThreadTasks(uid,request)).items;
  expect(items.some(task=>task.runId===first.msg?.run_id)).toBe(false);
  expect(items).toEqual(expect.arrayContaining([expect.objectContaining({
    id:original.taskId,cid,runId:next.msg?.run_id,status:'waiting_user',
    waitingFor:expect.objectContaining({what:'form',messageId:original.groupChatMessageId}),
  })]));
  const oneCard = (await readPersonalBotThreadTasks(uid, { ...request, limit: 1 })).items;
  expect(oneCard.filter(task => !task.parentTaskId).map(task => task.id)).toEqual([original.parentTaskId]);
  expect(oneCard).toContainEqual(expect.objectContaining({
    id: original.taskId, parentTaskId: original.parentTaskId,
    waitingFor: expect.objectContaining({ what: 'form', messageId: original.groupChatMessageId }),
  }));
});

it.each([1, 3])('keeps the original form after %i overlapping task writes', async writes => {
  formFixture.replies = ['<agent-input-form>\n{"fields":[{"id":"answer","label":"Answer","type":"text","required":true}]}\n</agent-input-form>'];
  const api = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const { readRun } = await import('../../../../src/main/features/group_chat/run_store');
  const { readPersonalBotThreadTasks } = await import('../../../../src/main/features/personal_bot_thread_tasks');
  const sent = await api.send({ userId: uid, cid, text: 'Ask once', submit_request_id: 'thread-form-read-overlap' });
  expect(sent.ok, sent.error).toBe(true);
  const child = await vi.waitFor(async () => {
    expect(bus.isQuiescent(uid, cid)).toBe(true);
    // Bus quiescence can precede the detached run-summary publication. Wait
    // for that writer so only the controlled updates invalidate snapshots.
    expect((await readRun(uid, cid, sent.msg!.run_id!))?.summary_publication?.status).toBe('published');
    const observed = (await tasks.listCogSeedTasks(uid)).find(task => task.groupChatRunId === sent.msg?.run_id && task.parentTaskId);
    expect(observed?.status).toBe('waiting_user');
    return observed!;
  });
  const readRows = tasks.readCogSeedTaskProjectionRows;
  const start = Date.now();
  let changes = 0;
  const race = vi.spyOn(tasks, 'readCogSeedTaskProjectionRows').mockImplementation(async (...args) => {
    const snapshot = await readRows(...args);
    if (changes < writes) {
      const updatedAt = new Date(start + ++changes * 1000).toISOString();
      await tasks.updateCogSeedTask(uid, child.parentTaskId!, task => ({ ...task, updatedAt }));
    }
    return snapshot;
  });
  const updatedAt = new Date(start + writes * 1000).toISOString();
  try {
    const { items } = await readPersonalBotThreadTasks(uid, { assistantId: 'owner', filter: { kind: 'all-readable-spaces' } });
    expect(race).toHaveBeenCalledTimes(writes + 1);
    expect(items).toContainEqual(expect.objectContaining({ id: child.parentTaskId, updatedAt }));
    expect(items).toContainEqual(expect.objectContaining({ id: child.taskId, parentTaskId: child.parentTaskId,
      waitingFor: expect.objectContaining({ what: 'form', messageId: child.groupChatMessageId }),
    }));
  } finally {
    race.mockRestore();
  }
});


it('rejects a continuously changing task list and never retries through an account switch', async () => {
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const { ReadInputChangedError } = await import('../../../../src/main/util/read-input-proof');
  const { readPersonalBotThreadTasks } = await import('../../../../src/main/features/personal_bot_thread_tasks');
  const users = await import('../../../../src/main/features/users');
  const request = { assistantId: 'owner', filter: { kind: 'all-readable-spaces' as const } };
  const race = vi.spyOn(tasks, 'readCogSeedTaskProjectionRows').mockRejectedValue(new ReadInputChangedError());
  try {
    await expect(readPersonalBotThreadTasks(uid, request)).rejects.toBeInstanceOf(ReadInputChangedError);
    race.mockClear().mockImplementationOnce(async () => {
      users.activateUser('other-user');
      users.activateUser(uid);
      throw new ReadInputChangedError();
    });
    await expect(readPersonalBotThreadTasks(uid, request)).rejects.toThrow(/account/);
    expect(race).toHaveBeenCalledTimes(1);
  } finally {
    race.mockRestore();
  }
});

it('continues the exact bus-owned form without entering native resume or creating a new task', async () => {
  formFixture.replies = ['<agent-input-form>\n{"fields":[{"id":"answer","label":"Answer","type":"text","required":true}]}\n</agent-input-form>'];
  const api=await import('../../../../src/main/features/group_chat');
  const tasks=await import('../../../../src/main/features/cogseed_backend/task-store');
  const sent=await api.send({userId:uid,cid,text:'Ask one bounded question',submit_request_id:'thread-original-bus-form'});
  expect(sent.ok,sent.error).toBe(true);
  const source=await vi.waitFor(async()=>{
    const row=(await api.readMessages(uid,cid)).find(message=>message.form);
    expect(row?.form).toBeTruthy();
    return row!;
  });
  const original=await vi.waitFor(async()=>{
    const observed=(await tasks.listCogSeedTasks(uid)).find(task=>task.parentTaskId && task.groupChatMessageId===source.id);
    expect(observed?.status).toBe('waiting_user');
    return observed!;
  });
  const bus=await import('../../../../src/main/features/group_chat/bus');
  const runStore=await import('../../../../src/main/features/group_chat/run_store');
  await vi.waitFor(async()=>{
    expect(bus.isQuiescent(uid,cid)).toBe(true);
    expect((await runStore.readRun(uid,cid,source.run_id!))?.status).toBe('blocked');
  });
  const {continuePersonalBotThreadTask}=await import('../../../../src/main/features/personal_bot_thread_continuation');
  const runtime=await import('../../../../src/main/features/cogseed_backend/runtime-controller');
  const resume=vi.spyOn(runtime.cogseedRuntimeController,'resumeCogSeedTask');
  const input={taskId:original.taskId,runId:source.run_id,requestId:'thread-bus-confirm'};
  expect(await continuePersonalBotThreadTask(uid,{...input,content:'Generic response'})).toMatchObject({action:'unavailable',reason:'confirmation_required'});
  const ids=(await tasks.listCogSeedTasks(uid)).map(task=>task.taskId).sort();
  const confirmation={messageId:source.id,formId:source.form!.form_id,values:{answer:'Bound answer'}};
  expect(await continuePersonalBotThreadTask(uid,{...input,confirmation})).toMatchObject({accepted:true,action:'group-form',taskId:original.taskId,cid});
  await vi.waitFor(async()=>expect((await tasks.readCogSeedTask(uid,original.taskId))?.status).toBe('completed'));
  expect(await continuePersonalBotThreadTask(uid,{...input,confirmation})).toMatchObject({accepted:true,action:'group-form',replayed:true,taskId:original.taskId});
  expect(resume).not.toHaveBeenCalled();
  resume.mockRestore();
  expect((await tasks.listCogSeedTasks(uid)).map(task=>task.taskId).sort()).toEqual(ids);
  expect(formFixture.calls).toBe(2);
});


it('confirms successive root forms on the same observed task while rejecting the older form', async () => {
  const form = (id:string) => '<agent-input-form>\n'+JSON.stringify({fields:[{id,type:'text',label:id,required:true}]})+'\n</agent-input-form>';
  formFixture.replies = [form('first'),form('second'),'Root delivery <agent-result status="success" />'];
  const api=await import('../../../../src/main/features/group_chat');
  const store=await import('../../../../src/main/features/cogseed_backend/task-store');
  const runs=await import('../../../../src/main/features/group_chat/run_store');
  const sent=await api.send({userId:uid,cid,text:'Two progressive questions',submit_request_id:'root-form-first'});
  expect(sent.ok,sent.error).toBe(true);
  const readForm=async(id:string)=> (await api.readMessages(uid,cid)).find(m=>m.form?.fields[0]?.id===id);
  const first=await vi.waitFor(async()=>{const m=await readForm('first');expect(m?.form).toBeTruthy();return m!;});
  await vi.waitFor(async()=>expect((await store.listCogSeedTasks(uid)).find(t=>t.parentTaskId)?.status).toBe('waiting_user'));
  const original=(await store.listCogSeedTasks(uid)).find(t=>t.parentTaskId)!;
  const c1=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:first.id,formId:first.form!.form_id,values:{first:'one'}});
  expect(c1.ok,c1.error).toBe(true);
  const submit=(c:typeof c1)=>({userId:uid,cid,text:c.submission!.text,recipient_agent_id:'owner',submit_request_id:c.submission!.submit_request_id});
  expect((await api.send(submit(c1))).ok).toBe(true);
  const second=await vi.waitFor(async()=>{const m=await readForm('second');expect(m?.form).toBeTruthy();return m!;});
  await vi.waitFor(async()=>expect((await store.readCogSeedTask(uid,original.taskId))?.status).toBe('waiting_user'));
  expect((await store.readCogSeedTask(uid,original.taskId))?.groupChatTurnId).toBe(second.turn_id);
  expect((await store.readCogSeedTask(uid,original.taskId))?.requestId).toBe(original.requestId);
  expect((await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:first.id,formId:first.form!.form_id,values:{first:'one'}})).ok).toBe(false);
  const c2=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:second.id,formId:second.form!.form_id,values:{second:'two'}});
  expect(c2.ok,c2.error).toBe(true);
  const [accepted,replayed]=await Promise.all([api.send(submit(c2)),api.send(submit(c2))]);
  expect(accepted.ok,accepted.error).toBe(true);expect(replayed.ok,replayed.error).toBe(true);
  await vi.waitFor(async()=>expect((await runs.readRun(uid,cid,sent.msg!.run_id!))?.status).toBe('completed'));
  expect((await store.readCogSeedTask(uid,original.taskId))?.status).toBe('completed');
  expect(formFixture.calls).toBe(3);
});


it.each(['ambiguous','message','turn','root-terminal'])('rejects an invalid root-form observed owner: %s', async fault => {
  formFixture.replies=['<agent-input-form>\n{"fields":[{"id":"answer","label":"Answer","type":"text","required":true}]}\n</agent-input-form>'];
  const api=await import('../../../../src/main/features/group_chat');
  const tasks=await import('../../../../src/main/features/cogseed_backend/task-store');
  const sent=await api.send({userId:uid,cid,text:'One bounded question',submit_request_id:'root-form-owner'});
  expect(sent.ok,sent.error).toBe(true);
  const source=await vi.waitFor(async()=>{const m=(await api.readMessages(uid,cid)).find(m=>m.form);expect(m).toBeTruthy();return m!;});
  const task=await vi.waitFor(async()=>{const t=(await tasks.listCogSeedTasks(uid)).find(t=>t.parentTaskId);expect(t?.status).toBe('waiting_user');return t!;});
  if(fault==='ambiguous') {
    const duplicate=await tasks.createCogSeedTask(uid,{requestId:'req-root-form-duplicate',task:'Ambiguous observed tuple',conversationId:cid,agentId:'owner',executionKind:'group-chat',
      parentTaskId:task.parentTaskId,groupChatRunId:task.groupChatRunId,groupChatTurnId:task.groupChatTurnId,groupChatActorKind:'agent'});
    await tasks.updateCogSeedTask(uid,duplicate.task.taskId,t=>({...t,status:'waiting_user',groupChatMessageId:source.id}));
  }
  if(fault==='message')await tasks.updateCogSeedTask(uid,task.taskId,t=>({...t,groupChatMessageId:'another-form-message'}));
  if(fault==='turn')await tasks.updateCogSeedTask(uid,task.taskId,t=>({...t,groupChatTurnId:'another-observed-turn'}));
  if(fault==='root-terminal')await tasks.updateCogSeedTask(uid,task.parentTaskId!,t=>({...t,status:'cancelled'}));
  const result=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:source.id,formId:source.form!.form_id,values:{answer:'must not dispatch'}});
  expect(result.ok).toBe(false);expect(formFixture.calls).toBe(1);
  expect((await api.readMessages(uid,cid)).find(m=>m.id===source.id)?.form?.submitted).toBe(false);
});


it('recovers a confirmed root form after retry reservation before dispatch without another execution', async () => {
  formFixture.replies=['<agent-input-form>\n{"fields":[{"id":"answer","label":"Answer","type":"text","required":true}]}\n</agent-input-form>','Root delivery <agent-result status="success" />'];
  const api=await import('../../../../src/main/features/group_chat');
  const bus=await import('../../../../src/main/features/group_chat/bus');
  const tasks=await import('../../../../src/main/features/cogseed_backend/task-store');
  const runStore=await import('../../../../src/main/features/group_chat/run_store');
  const sent=await api.send({userId:uid,cid,text:'Answer one question',submit_request_id:'root-form-gap'});
  expect(sent.ok).toBe(true);
  const source=await vi.waitFor(async()=>{const m=(await api.readMessages(uid,cid)).find(m=>m.form);expect(m).toBeTruthy();return m!;});
  const task=await vi.waitFor(async()=>{const t=(await tasks.listCogSeedTasks(uid)).find(t=>t.parentTaskId);expect(t?.status).toBe('waiting_user');return t!;});
  await vi.waitFor(async()=>{
    expect(bus.isQuiescent(uid,cid)).toBe(true);
    expect((await runStore.readRun(uid,cid,sent.msg!.run_id!))?.status).toBe('blocked');
  });
  const values={answer:'confirmed'};
  const confirmed=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:source.id,formId:source.form!.form_id,values});
  expect(confirmed.ok,confirmed.error).toBe(true);
  const input={userId:uid,cid,text:confirmed.submission!.text,recipient_agent_id:'owner',submit_request_id:confirmed.submission!.submit_request_id};
  const prepare=runStore.prepareRunRetry;
  const fault=vi.spyOn(runStore,'prepareRunRetry').mockImplementationOnce(async (...args) => {
    await prepare(...args);
    throw new Error('synthetic interruption after durable retry reservation');
  });
  try { expect((await api.send(input)).ok).toBe(false); } finally { fault.mockRestore(); }
  expect(formFixture.calls).toBe(1);
  const pending=await runStore.readRun(uid,cid,sent.msg!.run_id!);
  expect(pending?.actors[0]).toMatchObject({terminal:'pending',retry_operation_id:input.submit_request_id});
  expect(pending?.actors[0].dispatched.at(-1)).toBe(source.turn_id);
  const retry=await api.markFormSubmittedAndDispatch({userId:uid,cid,msgId:source.id,formId:source.form!.form_id,values});
  expect(retry.ok,retry.error).toBe(true);expect(retry.submission?.submit_request_id).toBe(input.submit_request_id);
  expect((await api.send(input)).ok).toBe(true);
  await vi.waitFor(async()=>expect((await runStore.readRun(uid,cid,sent.msg!.run_id!))?.status).toBe('completed'));
  expect((await tasks.readCogSeedTask(uid,task.taskId))?.status).toBe('completed');
  expect(formFixture.calls).toBe(2);
});

it('projects a real workflow review gate onto the personal thread task card', async () => {
  const api = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const collaboration = await import('../../../../src/main/features/group_chat/collaboration');
  const { readPersonalBotThreadTasks } = await import('../../../../src/main/features/personal_bot_thread_tasks');
  const storage = await import('../../../../src/main/storage');
  const sent = await api.send({ userId: uid, cid, text: 'Run gated review check', submit_request_id: 'thread-gate-work' });
  expect(sent.ok, sent.error).toBe(true);
  await vi.waitFor(() => expect(bus.isQuiescent(uid, cid)).toBe(true));
  const rootTask = await vi.waitFor(async () => {
    const row = (await tasks.listCogSeedTasks(uid)).find(t => t.groupChatRunId === sent.msg?.run_id && !t.parentTaskId);
    // An empty actor queue precedes the durable summary write. Let the
    // original run finish before installing a simulated subsequent gate.
    const runs = await import('../../../../src/main/features/group_chat/run_store');
    expect((await runs.readRun(uid, cid, sent.msg!.run_id!))?.summary_publication?.status).toBe('published');
    expect(row?.status).toBe('completed');
    expect(row).toBeTruthy();
    return row!;
  });
  const wfRunId = 'wf-run-gate-1';
  const ctxId = 'wf-ctx-gate-1';
  const now = new Date().toISOString();
  const paths = collaboration.collaborationPaths(uid, cid);
  await storage.writeJson(paths.runFile(wfRunId), {
    version: 1, id: wfRunId, cid, goal: 'Gated check', status: 'running', phase: 'review',
    context_id: ctxId, created_at: now, updated_at: now,
    steps: [{ id: 'step-1', run_id: wfRunId, title: 'Review', actor_id: 'owner', type: 'review',
      status: 'running', depends_on: [], created_at: now, updated_at: now }],
  });
  await storage.writeJson(paths.contextFile(ctxId), {
    version: 1, id: ctxId, cid, run_id: wfRunId, objective: 'Gated check', phase: 'review', revision: 1,
    constraints: [], facts: [], decisions: [], open_questions: [], risks: [], artifacts: [], agent_outputs: {},
    gates: [{ id: 'gate-approval-1', step_id: 'step-1', reviewer_id: 'user', status: 'needs_review',
      blocks_workflow: true, summary: 'Approve expense settlement', findings: [], created_at: now, updated_at: now }],
    proposals: [], conflicts: [], updated_at: now,
  });
  const { bindDelegation, markDelegationAwaitingReconciliation } = await import('../../../../src/main/features/personal_bot_delegation');
  const bound = await bindDelegation(uid, {
    parentTaskId: rootTask.taskId, peerId: 'workbuddy', protocolTaskId: 'tsk-p3394-gate-1', purpose: 'Verify external policy',
  });
  expect(bound.ok).toBe(true);
  await markDelegationAwaitingReconciliation(uid, rootTask.taskId, 'network_timeout');
  await tasks.updateCogSeedTask(uid, rootTask.taskId, current => ({
    ...current, status: 'running', groupChatWorkflowRunId: wfRunId, updatedAt: now,
    milestones: [{
      id: 'ms-1', goal: 'Audit output', requiredEvidence: ['audit-summary.md'], status: 'verified',
      receipts: [{ evidenceId: '/tmp/private/audit-summary.md', taskId: rootTask.taskId,
        runtimeSessionId: current.runtimeSessionId, workingDir: '/tmp/private', kind: 'file', version: 'v1' }],
    }],
  }));
  const items = (await readPersonalBotThreadTasks(uid, { assistantId: 'owner', filter: { kind: 'all-readable-spaces' } })).items;
  expect(items).toEqual(expect.arrayContaining([expect.objectContaining({
    id: rootTask.taskId, cid, blockedBy: 'gate', executionKind: 'group-chat',
    waitingFor: expect.objectContaining({ who: 'user', what: 'approval', entry: 'review-gate', taskId: rootTask.taskId, gateId: 'gate-approval-1' }),
    steps: [expect.objectContaining({ id: 'step-1', title: 'Review', status: 'running', actorId: 'owner' })],
    artifacts: ['audit-summary.md'],
    delegation: expect.objectContaining({ peerId: 'workbuddy', protocolTaskId: 'tsk-p3394-gate-1', state: 'awaiting_reconciliation' }),
  })]));
});

it('projects an uncertain external run after reload without clearing the original dispatch barrier', async () => {
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const run = (await runs.createRun({ uid, cid, submittedText: 'Audit', personalBotOwnerId: 'owner', personalBotRoot: true,
    memberAgentIds: ['owner', 'external'], mentionAgentIds: ['owner', 'external'], externalAgentIds: ['external'] }))!;
  const runId = run.run_id;
  const { task } = await tasks.createCogSeedTask(uid, { requestId: 'req-peer-uncertain', task: 'Audit',
    conversationId: cid, agentId: 'owner', executionKind: 'group-chat', groupChatRunId: runId });
  await runs.recordRunDispatch(uid, cid, runId, 'owner', 'parent-turn');
  await runs.recordRunDispatch(uid, cid, runId, 'external', 'external-turn');
  await runs.recordRunActorTerminal(uid, cid, runId, 'external', { terminal: 'failed', reason: 'p3394_execution_uncertain' });
  await runs.recordRunActorTerminal(uid, cid, runId, 'owner', { terminal: 'failed', reason: 'model_stream_error' });
  await tasks.updateCogSeedTask(uid, task.taskId, row => ({ ...row, status: 'failed' }));
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(uid);
  const { readPersonalBotThreadTasks } = await import('../../../../src/main/features/personal_bot_thread_tasks');
  const request = { assistantId: 'owner', filter: { kind: 'all-readable-spaces' as const } };
  const { items } = await readPersonalBotThreadTasks(uid, request);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ id: task.taskId, runId, status: 'awaiting_reconciliation',
    presentedState: 'awaiting_reconciliation', resultDeliveryState: 'unknown',
    collaborators: [{ agentId: 'external', status: 'awaiting_reconciliation' }] });
  expect(items[0].steps?.map(step => step.status)).toEqual(['awaiting_reconciliation', 'awaiting_reconciliation']);
  const reopened = await import('../../../../src/main/features/group_chat/run_store');
  const blocked = await reopened.recordRunDispatch(uid, cid, runId, 'external', 'unexpected-retry');
  expect(blocked?.actors.find(row => row.agent_id === 'external')).toMatchObject({
    reason: 'p3394_execution_uncertain', attempts: 1, dispatched: ['external-turn'],
  });
});

it('rejects a provider pseudo-form on a report draft without exposing JSON or recording completion', async () => {
  formFixture.replies = [
    '\n<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="agent-result" status="waiting_input">\n' +
      '<parameter name="agent-input-form">{"fields":[{"id":"daily_format","label":"上周确认的日报格式","type":"textarea","required":true}]}</parameter>\n</agent-result>',
  ];
  const api = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const sent = await api.send({ userId: uid, cid, text: '按上周格式给我日报草稿，今天共 8 小时', submit_request_id: 'report-form' });
  expect(sent.ok).toBe(true);
  await vi.waitFor(async () => {
    const rows = (await tasks.listCogSeedTasks(uid)).filter(task => task.groupChatRunId === sent.msg!.run_id);
    expect(rows.map(row => row.status)).toEqual(['failed', 'failed']);
    expect(bus.isQuiescent(uid, cid)).toBe(true);
  });
  const reply = (await api.readMessages(uid, cid)).find(m => m.from === 'owner' && m.turn_end);
  expect(reply).toMatchObject({ failure_kind: 'model', failure_code: 'invalid_model_reply' });
  expect(reply?.form).toBeUndefined();
  expect(reply?.text).not.toMatch(/DSML|daily_format|agent-input-form/);
  expect(formFixture.calls).toBe(1);
});

it('settles a plain solo clarification without leaving an unanswerable task after a follow-up', async () => {
  formFixture.replies = [
    '有票合计 174 元，打车费金额未提供。<agent-result status="waiting_input" />',
    '有票 174 元，无票 26 元，暂估 200 元。<agent-result status="success" />',
  ];
  const api = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const { readPersonalBotThreadTasks } = await import('../../../../src/main/features/personal_bot_thread_tasks');
  const runIds = new Set<string>();
  for (const [index, text] of ['核对 128 元、46 元和一笔无票打车费', '打车费 26 元，算暂估'].entries()) {
    const sent = await api.send({ userId: uid, cid, text, submit_request_id: 'plain-clarification-' + index });
    expect(sent.ok, sent.error).toBe(true);
    runIds.add(sent.msg!.run_id!);
    await vi.waitFor(async () => {
      expect(bus.isQuiescent(uid, cid)).toBe(true);
      const rootTask = (await tasks.listCogSeedTasks(uid)).find(t => !t.parentTaskId && t.groupChatRunId === sent.msg!.run_id);
      expect(rootTask?.status).toMatch(/^(completed|failed|waiting_user|cancelled)$/);
    });
  }
  expect(runIds.size).toBe(2);
  const answers = (await api.readMessages(uid, cid)).filter(m => m.from === 'owner' && m.turn_end);
  expect(answers.map(m => m.text)).toEqual(['有票合计 174 元，打车费金额未提供。', '有票 174 元，无票 26 元，暂估 200 元。']);
  expect(answers.some(m => m.form || m.terminal_status === 'waiting_input')).toBe(false);
  for (const runId of runIds) {
    expect((await runs.readRun(uid, cid, runId))?.status).toBe('completed');
    const rows = (await tasks.listCogSeedTasks(uid)).filter(t => t.groupChatRunId === runId);
    expect(rows.map(row => row.status)).toEqual(['completed', 'completed']);
  }
  expect((await readPersonalBotThreadTasks(uid, { assistantId: 'owner', filter: { kind: 'all-readable-spaces' } })).items).toEqual([]);
});

it('reviews the bound BOT root but never the same agent’s observed turn', async () => {
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const { groupChatTaskBridge: bridge, recordGroupChatReview } = await import('../../../../src/main/features/cogseed_backend/group-chat-task-bridge');
  const { cogseedIpcService: service } = await import('../../../../src/main/features/cogseed_backend/ipc-service');
  const run = (await runs.createRun({ uid, cid, submittedText: 'Review synthetic output', memberAgentIds: ['owner'],
    mentionAgentIds: ['owner'], personalBotOwnerId: 'owner', personalBotRoot: true }))!;
  const scope = { userId: uid, conversationId: cid, runId: run.run_id, sourceMessageId: 'msg-review' };
  const task = (await bridge.startRun(scope))!;
  expect(task).toMatchObject({ agentId: 'owner', groupChatActorKind: 'agent' });
  const turn = (await bridge.startTurn({ ...scope, parentTaskId: task.taskId, actorId: 'owner', actorKind: 'agent', turnId: 'turn-review' }))!;
  await expect(recordGroupChatReview(uid, cid, run.run_id, turn.taskId, 'unverified_output')).rejects.toThrow('scope changed');
  await recordGroupChatReview(uid, cid, run.run_id, task.taskId, 'unverified_output');
  for (const taskId of [turn.taskId, task.taskId]) await bridge.finishTask({ userId: uid, taskId, status: 'completed' });
  expect(await service.read(uid, { taskId: turn.taskId })).not.toHaveProperty('reviewStatus');
  expect(await service.read(uid, { taskId: task.taskId })).toMatchObject({ canAcknowledgeReview: true,
    reviewStatus: 'waiting_confirmation', reviewReason: 'unverified_output', reviewVersion: 1 });
  const action = { action: 'acknowledge-review', requestId: 'req-bot-review', reviewVersion: 1 };
  expect((await service.action(uid, { ...action, taskId: turn.taskId })).reviewOutcome).toBe('conflict');
  expect(await service.action(uid, { ...action, taskId: task.taskId })).toMatchObject({
    reviewOutcome: 'applied', task: { reviewStatus: 'acknowledged', reviewVersion: 2 },
  });
});

it.each([
  ['<｜｜DSML｜｜ calls>hidden</｜｜DSML｜｜ calls>', ''],
  ['<||DSML|| function_calls>internal', ''],
  ['<||DSML|| ordinary text', '<||DSML|| ordinary text'],
  ['<div>code</div>', '<div>code</div>'],
])('streams ordinary text but withholds split provider envelopes %s', async (text, expected) => {
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const api = await import('../../../../src/main/features/group_chat');
  const deltas: string[] = [];
  const unsub = bus.subscribe(uid, cid, e => {
    if (e.type === 'process' && e.data?.type === 'delta') deltas.push(String(e.data.text));
  });
  try {
    formFixture.deltas.push(...text);
    formFixture.replies.push(text);
    expect((await api.send({ userId: uid, cid, text: 'Synthetic check', submit_request_id: 'stream-marker' })).ok).toBe(true);
    await vi.waitFor(() => expect(bus.isQuiescent(uid, cid) && formFixture.calls > 0).toBe(true), { timeout: 4000 });
    expect(deltas.join('')).toBe(expected);
  } finally { unsub(); }
});

it('keeps a browser retry on one native task through lost acknowledgement and a reopened window', async () => {
  const api = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const runtime = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
  const actions = await import('../../../../src/main/features/cogseed_backend/browser-actions');
  let starts = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const controller = runtime.createCogSeedRuntimeController({ runtime: {
    async *run(_userId, request) {
      const ids = { request_id: request.request_id, runtime_session_id: request.runtime_session_id };
      if (++starts === 1) {
        await gate;
        yield { ...ids, type: 'error', status: 'failed', metadata: { code: 'browser_verification_required' } };
      } else yield { ...ids, type: 'result', status: 'completed', text: 'Synthetic finished' };
    },
    async shutdown() {},
  } });
  const mock = vi.spyOn(runtime.cogseedRuntimeController, 'startCogSeedTask').mockImplementation(controller.startCogSeedTask.bind(controller));
  const req = { userId: uid, cid, text: '用浏览器打开 https://example.org', submit_request_id: 'browser-ack', isCurrent: () => true };
  try {
    api._setSubmitPersistenceHooksForTest({ afterMessageAppend() {
      throw Object.assign(new Error('lost acknowledgement'), { code: 'TEST_CRASH_AFTER_MESSAGE_APPEND' });
    } });
    expect((await api.send(req)).ok).toBe(false);
    api._setSubmitPersistenceHooksForTest(null);
    await vi.waitFor(() => expect(starts).toBe(1));
    const task = (await tasks.listCogSeedTasks(uid)).find(row => row.executionKind === 'cogseed-native')!;
    const retry = await api.send(req);
    expect(retry.ok, retry.error).toBe(true);
    expect(retry.msg?.id).toBe(task.groupChatSourceMessageId);
    expect(mock).toHaveBeenCalledTimes(1);
    release();
    await controller.waitForTaskTurn(uid, task.taskId);
    const readRun = () => runs.readRun(uid, cid, task.groupChatRunId!);
    await vi.waitFor(async () => expect((await readRun())?.status).toBe('blocked'));
    const waiting = (await tasks.readCogSeedTask(uid, task.taskId))!;
    expect(waiting.status).toBe('waiting_user');
    const chat = await api.send({ ...req, text: '我已经操作完了，继续吧', submit_request_id: 'browser-chat' });
    expect(chat.ok).toBe(false);
    expect((await api.readMessages(uid, cid)).some(row => row.failure_code === 'runtime_admission_failed')).toBe(false);
    await actions.performBrowserAction(uid, waiting, 'browser-reopen', task.requestId, controller);
    await controller.waitForTaskTurn(uid, task.taskId);
    await vi.waitFor(async () => {
      expect(bus.isQuiescent(uid, cid)).toBe(true);
      expect((await readRun())?.status).toBe('completed');
    }, { timeout: 3000 });
    expect((await tasks.readCogSeedTask(uid, task.taskId))?.status).toBe('completed');
    expect(formFixture.calls).toBe(0);
    expect(starts).toBe(2);
    expect((await api.readMessages(uid, cid)).filter(row => row.text === 'Synthetic finished')).toHaveLength(1);
  } finally {
    release();
    api._setSubmitPersistenceHooksForTest(null);
    mock.mockRestore();
    await controller.shutdown?.();
  }
}, 15000);

it('reports partial backend cancellation and retries cleanup behind the durable stop', async () => {
  const api = await import('../../../../src/main/features/group_chat');
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const { cogseedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
  const run = (await runs.createRun({ uid, cid, submittedText: 'test', memberAgentIds: ['owner'], mentionAgentIds: ['owner'] }))!;
  const { task } = await tasks.createCogSeedTask(uid, { requestId: 'req-test-stop', task: 'test', agentId: 'owner',
    conversationId: cid, groupChatRunId: run.run_id, executionKind: 'cogseed-native' });
  await tasks.updateCogSeedTask(uid, task.taskId, current => ({ ...current, status: 'waiting_user' }));
  const spy = vi.spyOn(cogseedRuntimeController, 'cancelCogSeedTask').mockRejectedValueOnce(new Error('synthetic failure'));
  try {
    await expect(api.abort(uid, cid, { runId: run.run_id })).rejects.toThrow(/cancellation incomplete/);
    expect((await runs.readRun(uid, cid, run.run_id))?.status).toBe('stopped');
    expect((await tasks.readCogSeedTask(uid, task.taskId))?.status).toBe('waiting_user');
    await expect(api.abort(uid, cid, { runId: run.run_id })).resolves.toEqual({ ok: true });
    expect((await tasks.readCogSeedTask(uid, task.taskId))?.status).toBe('cancelled');
  } finally { spy.mockRestore(); }
});

it('does not expose an actionable root form before the actor wait is durable', async () => {
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const tasks = await import('../../../../src/main/features/personal_bot_thread_tasks');
  const api = await import('../../../../src/main/features/group_chat');
  const { continuePersonalBotThreadTask } = await import('../../../../src/main/features/personal_bot_thread_continuation');
  const entered = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  const original = runs.recordRunActorTerminal;
  const spy = vi.spyOn(runs, 'recordRunActorTerminal').mockImplementation(async (...args) => {
    if (args[4].terminal === 'blocked' && args[4].reason === 'waiting_user') {
      entered.resolve();
      await unblock.promise;
    }
    return original(...args);
  });
  const readFormCard = async () => (await tasks.readPersonalBotThreadTasks(uid, {
    assistantId: 'owner', filter: { kind: 'all-readable-spaces' },
  })).items.find(row => row.waitingFor?.what === 'form');
  try {
    formFixture.replies = ['<agent-input-form>\n{"fields":[{"id":"answer","label":"Answer","type":"text","required":true}]}\n</agent-input-form>'];
    expect((await api.send({ userId: uid, cid, text: 'Form timing', submit_request_id: 'form-timing' })).ok).toBe(true);
    await entered.promise;
    expect(await readFormCard()).toBeUndefined();
    unblock.resolve();
    const card = await vi.waitFor(async () => {
      const current = await readFormCard();
      expect(current?.waitingFor?.formId).toBeTruthy();
      return current!;
    });
    const request = { taskId: card.id, runId: card.runId, cid, assistantId: 'owner', requestId: 'form-timing-submit',
      confirmation: { formId: card.waitingFor!.formId!, messageId: card.waitingFor!.messageId!, values: { answer: 'one' } } };
    expect(await continuePersonalBotThreadTask(uid, request)).toMatchObject({ accepted: true, action: 'group-form' });
    await vi.waitFor(async () => expect((await runs.readRun(uid, cid, card.runId!))?.status).toBe('completed'));
    expect(formFixture.calls).toBe(2);
  } finally {
    unblock.resolve();
    spy.mockRestore();
  }
}, 15000);

it('delivers each structured mention once and keeps new work with the personal owner', async () => {
  const api = await import('../../../../src/main/features/group_chat');
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const send = async (key: string, text: string, mentions: string[] = [], quote?: string) => {
    const input = { userId: uid, cid, text, submit_request_id: key, mention_agent_ids: mentions,
      ...(quote ? { references: [{ source_cid: cid, source_msg_id: quote }] } : {}) };
    const [sent, replay] = await Promise.all([api.send(input), api.send(input)]);
    expect(sent.ok, sent.error).toBe(true);
    expect(replay.msg?.id).toBe(sent.msg?.id);
    const run = await vi.waitFor(async () => {
      const current = await runs.readRun(uid, cid, sent.msg!.run_id!);
      expect(current?.summary_publication?.status).toBe('published');
      return current!;
    }, { timeout: 4000 });
    expect(run.status, JSON.stringify(run.actors)).toBe('completed');
    const roots = (await tasks.listCogSeedTasks(uid)).filter(row => row.groupChatRunId === run.run_id && !row.parentTaskId);
    expect(roots.map(row => row.agentId)).toEqual(['owner']);
    return sent.msg!;
  };
  const first = await send('multi', '各自检查', ['policy', 'policy', 'uninvited']);
  expect(first.to).toEqual(['policy', 'uninvited']);
  expect(formFixture.calls).toBe(2);
  const replies = (await api.readMessages(uid, cid)).filter(m => m.from !== 'user');
  expect(replies.map(msg => msg.from).sort()).toEqual(['policy', 'uninvited']);
  const quote = replies.find(msg => msg.from === 'policy')!.id;
  expect((await send('quoted', '请说明依据', [], quote)).to).toEqual(['policy']);
  expect((await send('continued', '继续')).to).toEqual(['policy']);
  expect((await send('override', '另外核对', ['uninvited'], quote)).to).toEqual(['uninvited']);
  const next = await send('fresh', '写一封邀请信');
  expect(next.to).toEqual(['owner']);
  expect(next.member_snapshot?.member_agent_ids).toEqual(['owner']);
  expect(formFixture.calls).toBe(6);
});

it('creates only explicit groups, asks when ambiguous and rejects revoked or non-member targets', async () => {
  const api = await import('../../../../src/main/features/group_chat');
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  const { readRun } = await import('../../../../src/main/features/group_chat/run_store');
  const { readConversationSourceSync } = await import('../../../../src/main/features/chats');
  const { removeSpaceResource } = await import('../../../../src/main/features/spaces');
  const input = { title: 'Team A', requestId: 'group-a', memberAgentIds: ['owner', 'policy'], sourceCid: cid };
  const [group, replay] = await Promise.all([createGroup(uid, input), createGroup(uid, input)]);
  expect(group.conversation_id).toBe(replay.conversation_id);
  expect(group.conversation_id).not.toBe(cid);
  expect(readConversationSourceSync(uid, cid)?.personal_bot_agent_id).toBe('owner');
  const other = await createGroup(uid, { ...input, title: 'Team B', requestId: 'group-b' });
  expect(other.space_id).not.toBe(group.space_id);
  const { listPersonalBotWorkspaces } = await import('../../../../src/main/features/personal_bot_workspace');
  const personal = await listPersonalBotWorkspaces(uid, 'owner');
  expect(personal.some(space => [other.space_id, group.space_id].includes(space.space_id))).toBe(false);
  await expect((await import('../../../../src/main/features/personal_bot')).openPersonalBotConversation(uid,
    { agentId: 'owner', spaceId: group.space_id })).rejects.toThrow();
  const send = (text: string, mentions: string[] = []) => api.send({ userId: uid, cid: group.conversation_id, text, mention_agent_ids: mentions });
  try {
    expect((await send('hello')).ok).toBe(false);
    expect((await send('hello', ['uninvited'])).ok).toBe(false);
    const matched = await send('核对报销');
    expect(matched.msg?.to, matched.error).toEqual(['policy']);
    await vi.waitFor(async () => expect((await readRun(uid, group.conversation_id, matched.msg!.run_id!))?.status).toBe('completed'));
    expect((await send('hello')).ok).toBe(false);
    const sent = await send('核对', ['owner', 'policy', 'policy']);
    expect(sent.ok, sent.error).toBe(true);
    expect(sent.msg?.to).toEqual(['owner', 'policy']);
    await vi.waitFor(async () => expect((await readRun(uid, group.conversation_id, sent.msg!.run_id!))?.status).toBe('completed'), { timeout: 4000 });
    expect((await api.readMessages(uid, other.conversation_id))).toHaveLength(0);
    expect((await removeSpaceResource(uid, group.space_id!, 'agent', 'policy')).ok).toBe(true);
    expect((await send('核对', ['policy'])).ok).toBe(false);
    expect((await send('@policy 核对报销')).ok).toBe(false);
    const again = await createGroup(uid, input);
    expect(again.conversation_id).toBe(group.conversation_id);
    expect((await send('核对', ['policy'])).ok).toBe(false);
    expect(formFixture.calls).toBe(3);
  } finally {
    await api.dropConv(uid, group.conversation_id);
    await api.dropConv(uid, other.conversation_id);
  }
});

it.each(['personal', 'group', 'invited'])('returns a direct %s form to its original worker and run', async kind => {
  const api = await import('../../../../src/main/features/group_chat');
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  if (kind === 'group') cid = (await createGroup(uid, { requestId: 'form-team', title: 'Forms', memberAgentIds: ['owner', 'policy'] })).conversation_id;
  formFixture.replies = ['<agent-input-form>\n{"fields":[{"id":"answer","label":"Answer","type":"text","required":true}]}\n</agent-input-form>', 'Checked <agent-result status="success" />'];
  const messages: string[] = [];
  formFixture.beforeReply = async options => { messages.push(options.message); };
  if (kind === 'invited') expect((await api.send({ userId: uid, cid, text: 'let policy reply' })).ok).toBe(true);
  const original = await api.send({ userId: uid, cid, ...(kind === 'invited'
    ? { text: 'yes' } : { text: 'Ask for a decision', mention_agent_ids: ['policy'] }) });
  expect(original.ok, original.error).toBe(true);
  expect(original.msg?.to).toEqual(['policy']);
  const runId = original.msg!.run_id!;
  await vi.waitFor(async () => expect((await runs.readRun(uid, cid, runId))?.status).toBe('blocked'));
  const source = (await api.readMessages(uid, cid)).find(row => row.form)!;
  if (kind === 'invited') {
    const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
    const worker = await tasks.readCogSeedGroupChatTurnTask(uid, { conversationId: cid, runId, agentId: 'policy', turnIds: [source.turn_id!] });
    expect(worker).toMatchObject({ status: 'waiting_user', groupChatMessageId: source.id });
    expect(await tasks.readCogSeedTask(uid, worker!.parentTaskId!)).toMatchObject({ agentId: 'owner', groupChatRunId: runId });
  }
  const answer = await api.markFormSubmittedAndDispatch({ userId: uid, cid, msgId: source.id, formId: source.form!.form_id, values: { answer: 'yes' } });
  expect(answer.ok, answer.error).toBe(true);
  const input = { userId: uid, cid, text: answer.submission!.text, recipient_agent_id: 'policy', submit_request_id: answer.submission!.submit_request_id };
  expect((await api.send({ ...input, mention_agent_ids: ['owner'] })).ok).toBe(false);
  const sent = await api.send(input);
  expect(sent.ok, sent.error).toBe(true);
  expect(sent.msg).toMatchObject({ to: ['policy'], run_id: runId });
  await vi.waitFor(async () => expect((await runs.readRun(uid, cid, runId))?.status).toBe('completed'));
  expect((await api.send(input)).msg?.id).toBe(sent.msg?.id);
  expect(formFixture.calls).toBe(2);
  expect(messages[1]).toContain('<agent-input-submission');
  expect(messages[1]).toContain(answer.submission!.text);
  expect((await import('../../../../src/main/features/group_chat/router')).decodeSubmission(messages[1]))
    .toMatchObject({ form_id: source.form!.form_id, agent_id: 'policy', values: { answer: 'yes' } });
});

it('retries only the failed direct worker under the same personal run', async () => {
  const api = await import('../../../../src/main/features/group_chat');
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  formFixture.replies = ['Failed <agent-result status="failure" />', 'Ready <agent-result status="success" />'];
  const sent = await api.send({ userId: uid, cid, text: 'Check both', mention_agent_ids: ['policy', 'uninvited'] });
  const runId = sent.msg!.run_id!;
  const original = await vi.waitFor(async () => {
    const run = await runs.readRun(uid, cid, runId);
    expect(run?.summary_publication?.status).toBe('published');
    return run!;
  });
  const failed = original.actors.filter(actor => actor.terminal === 'failed');
  expect(failed).toHaveLength(1);
  const retry = await api.retryRun({ userId: uid, cid, runId, agentIds: ['policy', 'uninvited'], requestId: 'retry-one-direct' });
  expect(retry.msg?.to, retry.error).toEqual([failed[0].agent_id]);
  expect(retry.msg?.run_id).toBe(runId);
  await vi.waitFor(async () => expect((await runs.readRun(uid, cid, runId))?.status).toBe('completed'));
  expect(formFixture.calls).toBe(3);
  await vi.waitFor(async () => expect((await runs.readRun(uid, cid, runId))?.summary_publication?.status).toBe('published'));
  const messages = await api.readMessages(uid, cid);
  expect(messages.some(row => row.from === 'owner' && !row.run_summary)).toBe(false);
  expect(messages.filter(row => row.run_summary).map(row => row.run_summary!.status)).toEqual(['completed']);
});

it('does not grant membership back through an old quote, retry or form after removal', async () => {
  const api = await import('../../../../src/main/features/group_chat');
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const state = await import('../../../../src/main/features/group_chat/state');
  formFixture.replies = ['Failed <agent-result status="failure" />',
    '<agent-input-form>\n{"fields":[{"id":"answer","label":"Answer","type":"text","required":true}]}\n</agent-input-form>'];
  const send = (text: string) => api.send({ userId: uid, cid, text, mention_agent_ids: ['policy'] });
  const first = await send('Review');
  const runId = first.msg!.run_id!;
  await vi.waitFor(async () => expect((await runs.readRun(uid, cid, runId))?.status).toBe('failed'));
  const second = await send('Ask for a decision');
  await vi.waitFor(async () => expect((await runs.readRun(uid, cid, second.msg!.run_id!))?.status).toBe('blocked'));
  const source = (await api.readMessages(uid, cid)).find(row => row.form)!;
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  const roster = await state.readMembers(uid, cid);
  fs.writeFileSync(conversationLayout(uid, cid).membersFile, JSON.stringify({ ...roster,
    actors: roster.actors.filter(actor => actor.id !== 'policy') }));
  const quote = await api.send({ userId: uid, cid, text: 'Explain', references: [{ source_cid: cid, source_msg_id: source.id }] });
  expect(quote.ok).toBe(false);
  const retry = await api.retryRun({ userId: uid, cid, runId, agentIds: ['policy'], requestId: 'retry-after-removal' });
  expect(retry.ok).toBe(false);
  expect((await runs.readRun(uid, cid, runId))?.status).toBe('failed');
  const answer = await api.markFormSubmittedAndDispatch({ userId: uid, cid, msgId: source.id, formId: source.form!.form_id, values: { answer: 'yes' } });
  expect(answer.ok).toBe(false);
  expect((await state.readMembers(uid, cid)).actors.some(actor => actor.id === 'policy')).toBe(false);
  expect(formFixture.calls).toBe(2);
});

it.each(['assistant', 'workspace'])('attaches an editable %s draft to a real BOT reply without granting access', async kind => {
  const api = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const draft = { kind, name: '资料审阅', description: '整理调研资料', instructions: '按主题分类并标明出处' };
  formFixture.beforeReply = async options => {
    const tool = options.extraTools!.find(row => row.name === 'propose_creation')!;
    expect((await tool.execute({ ...draft, projectDir: '/private' })).isError).toBe(true);
    expect((await tool.execute(draft)).isError).toBeFalsy();
  };
  formFixture.replies.push('<agent-result status="success" />');
  const sent = await api.send({ userId: uid, cid, text: '帮我建一个资料审阅' + kind });
  expect(sent.ok, sent.error).toBe(true);
  await vi.waitFor(() => expect(bus.isQuiescent(uid, cid)).toBe(true), { timeout: 5000 });
  const messages = await api.readMessages(uid, cid);
  expect(messages.find(row => row.from === 'owner')?.creation_draft).toEqual(draft);
  expect(fs.readdirSync(path.join(root, uid, 'cloud/agents')).sort()).toEqual(['owner', 'policy', 'uninvited']);
});

it('isolates topics, checks the parent and rejects stale shared board edits', async () => {
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  const { accessGroupBoard } = await import('../../../../src/main/features/group_chat/group-board');
  const { readConversationSourceSync } = await import('../../../../src/main/features/chats');
  const { groupCandidates } = await import('../../../../src/main/features/group_chat/message-routing');
  const parent = await createGroup(uid, { title: '研发', requestId: 'dev', memberAgentIds: ['owner', 'policy'] });
  const input = { title: '上线', parentCid: parent.conversation_id, requestId: 'topic1', memberAgentIds: [] };
  const topic = await createGroup(uid, input);
  expect((await createGroup(uid, input)).conversation_id).toBe(topic.conversation_id);
  const id = topic.conversation_id;
  expect(readConversationSourceSync(uid, id)).toMatchObject({ space_id: parent.space_id, group_parent_id: parent.conversation_id });
  await expect(createGroup(uid, { ...input, parentCid: id })).rejects.toThrow();
  await expect(createGroup(uid, { ...input, memberAgentIds: ['uninvited'] })).rejects.toThrow();
  await expect(accessGroupBoard(uid, { cid })).rejects.toThrow();
  const results = await Promise.all(['first', 'second'].map(text => accessGroupBoard(uid, { cid: id, update: { text, revision: 0 } })));
  expect(results.filter(result => result.conflict)).toHaveLength(1);
  expect((await accessGroupBoard(uid, { cid: id })).board.revision).toBe(1);
  expect((await accessGroupBoard(uid, { cid: parent.conversation_id })).board.text).toBe('');
  await (await import('../../../../src/main/features/spaces')).removeSpaceResource(uid, parent.space_id!, 'agent', 'policy');
  expect((await groupCandidates(uid, id)).map(agent => agent.agent_id)).toEqual(['owner']);
});

it('routes by validated model indexes and passes only the settled earlier contribution in order', async () => {
  const api = await import('../../../../src/main/features/group_chat');
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  const { readRun } = await import('../../../../src/main/features/group_chat/run_store');
  const { accessGroupBoard } = await import('../../../../src/main/features/group_chat/group-board');
  const group = await createGroup(uid, { title: '评审', requestId: 'panel', memberAgentIds: ['owner', 'policy'] });
  const id = group.conversation_id;
  const send = () => api.send({ userId: uid, cid: id, text: '各位怎么看？', semantic_route: true });
  const history: string[] = [];
  try {
    for (const invalid of ['{}', '{"targets":[3],"confidence":1}', '{"targets":[0],"confidence":0.2}']) {
      formFixture.decision = invalid;
      expect((await send()).ok).toBe(false);
    }
    formFixture.decision = '{"targets":[1,0],"confidence":0.9}';
    formFixture.beforeReply = async options => {
      history.push(options.message);
      const board = options.extraTools!.find(tool => tool.name === 'group_board')!;
      const update = { revision: 0, text: '版本计划' };
      if (history.length === 1) {
        expect((await board.execute(update)).isError).toBe(true);
        await board.execute({});
        expect((await board.execute(update)).isError).toBe(false);
      }
    };
    formFixture.replies.push('建议周四灰度 <agent-result status="success" />', 'NO_REPLY <agent-result status="success" />');
    const sent = await send();
    expect(sent.msg?.to, sent.error).toEqual(['policy', 'owner']);
    await vi.waitFor(async () => expect((await readRun(uid, id, sent.msg!.run_id!))?.status).toBe('completed'), { timeout: 5000 });
    expect(history).toHaveLength(2);
    expect(history[1]).toContain('建议周四灰度');
    expect((await accessGroupBoard(uid, { cid: id })).board.text).toBe('版本计划');
    const rows = await api.readMessages(uid, id);
    expect(rows.some(row => row.group_ack && row.from === 'owner')).toBe(true);
    expect(rows.some(row => row.text.includes('NO_REPLY'))).toBe(false);
  } finally { await api.dropConv(uid, id); }
});


it.each(['failed', 'waiting', 'deleted', 'bare-file', 'required-silence', 'ready'])('gates the second real group turn on %s', async scenario => {
  const api = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const { readRun } = await import('../../../../src/main/features/group_chat/run_store');
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  const { getConversationWorkspacePath } = await import('../../../../src/main/features/group_chat/conv_workspace');
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  const { rewriteJsonlRecords } = await import('../../../../src/main/storage');
  cid = (await createGroup(uid, { requestId: 'chain', title: '接力', memberAgentIds: ['owner', 'policy'] })).conversation_id;
  const workspace = await getConversationWorkspacePath(uid, cid);
  fs.mkdirSync(workspace, { recursive: true });
  const report = path.join(workspace, 'verified.md');
  const bareFile = path.join(workspace, 'source.md');
  const writeReport = vi.fn(async (options: ModelTurn) => {
    fs.writeFileSync(report, 'checked');
    await options.onFileWritten(report);
  });
  let revised = 0;
  let currentActor = '';
  bus._setActorTurnPreBodyHookForTest(async (_state, actor, item) => {
    currentActor = actor.id;
    if (actor.id !== 'policy' || (scenario !== 'deleted' && scenario !== 'bare-file')) return;
    // Simulate a synced tombstone or an unversioned file reference arriving
    // between upstream settlement and downstream admission, under the log lock.
    if (scenario === 'bare-file') fs.writeFileSync(bareFile, 'unverified working version');
    const file = conversationLayout(uid, cid).messageFile;
    const change = await rewriteJsonlRecords<import('../../../../src/main/features/group_chat/visibility').GroupMessage>(
      file, rows => rows.map(row => {
        if (row.from !== 'owner' || !row.turn_end || row.run_id !== item.runId) return row;
        revised++;
        return scenario === 'deleted'
          ? { ...row, deleted_at: new Date().toISOString() }
          : { ...row, produced: [bareFile] };
      }),
    );
    if (!change.ok) throw new Error('upstream revision failed');
  });
  const history: string[] = [];
  formFixture.beforeReply = async options => {
    history.push(options.message);
    if (currentActor === 'policy' && scenario !== 'required-silence') await writeReport(options);
  };
  const first = scenario === 'waiting' ? '<agent-input-form>\n{"fields":[{"id":"answer","label":"Answer","type":"text","required":true}]}\n</agent-input-form>'
    : scenario === 'failed' ? '失败 <agent-result status="failure" />' : 'VERSION=2 <agent-result status="success" />';
  formFixture.replies.push(first, scenario === 'required-silence' ? 'NO_REPLY <agent-result status="success" />' : '已核验 <agent-result status="success" />');
  const sent = await api.send({ userId: uid, cid, text: '先起草再核验，每人必须回复', mention_agent_ids: ['owner', 'policy'] });
  expect(sent.ok, sent.error).toBe(true);
  const runId = sent.msg!.run_id!;
  const run = await vi.waitFor(async () => {
    const current = await readRun(uid, cid, runId);
    expect(current?.summary_publication?.status).toBe('published');
    return current!;
  }, { timeout: 5000 });
  expect(run.input_snapshot.requires_sequential).toBe(true);
  expect((await api.readMessages(uid, cid)).some(row => row.text?.includes('NO_REPLY'))).toBe(false);
  bus._setActorTurnPreBodyHookForTest(null);
  if (scenario === 'waiting' || scenario === 'failed' || scenario === 'deleted' || scenario === 'bare-file') {
    const reason = scenario === 'deleted' ? 'missing' : scenario === 'bare-file' ? 'unverified' : scenario;
    if (scenario === 'deleted' || scenario === 'bare-file') expect(revised).toBe(1);
    expect(history).toHaveLength(1);
    expect(formFixture.calls).toBe(1);
    expect(writeReport).not.toHaveBeenCalled();
    expect(fs.existsSync(report)).toBe(false);
    expect(run.actors.find(actor => actor.agent_id === 'policy')).toMatchObject({ terminal: 'blocked', reason: `group_dependency_${reason}` });
    if (scenario === 'waiting') {
      formFixture.beforeReply = async options => { history.push(options.message); };
      const source = (await api.readMessages(uid, cid)).find(row => row.form)!;
      const answer = await api.markFormSubmittedAndDispatch({ userId: uid, cid, msgId: source.id, formId: source.form!.form_id, values: { answer: 'yes, @policy' } });
      expect(answer.ok, answer.error).toBe(true);
      const continued = await api.send({ userId: uid, cid, text: answer.submission!.text, recipient_agent_id: 'owner', submit_request_id: answer.submission!.submit_request_id });
      expect(continued.msg?.to, continued.error).toEqual(['owner']);
      expect(continued.msg?.run_id).toBe(runId);
      await vi.waitFor(async () => expect((await readRun(uid, cid, runId))?.summary_publication.status).toBe('published'));
      const retry = await api.retryRun({ userId: uid, cid, runId, agentIds: ['owner', 'policy'], requestId: 'resume-dependency' });
      expect(retry.msg?.to, retry.error).toEqual(['policy']);
      await vi.waitFor(async () => expect((await readRun(uid, cid, runId))?.status).toBe('completed'));
      expect(history).toHaveLength(3);
      expect(history[2]).toContain('已核验');
      expect(history[2]).not.toContain('<agent-input-form>');
    }
  } else {
    expect(history).toHaveLength(2);
    expect(history[1]).toContain('VERSION=2');
    expect(run.status === 'completed').toBe(scenario === 'ready');
    if (scenario === 'ready') {
      expect(writeReport).toHaveBeenCalledOnce();
      expect(fs.readFileSync(report, 'utf8')).toBe('checked');
    }
  }
});

it('relays the published Markdown bytes to the next actor after the working copy changes', async () => {
  const api = await import('../../../../src/main/features/group_chat');
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  const { getConversationWorkspacePath } = await import('../../../../src/main/features/group_chat/conv_workspace');
  const { readRun } = await import('../../../../src/main/features/group_chat/run_store');
  cid = (await createGroup(uid, { requestId: 'publish', title: '文件接力', memberAgentIds: ['owner', 'policy'] })).conversation_id;
  const workspace = await getConversationWorkspacePath(uid, cid);
  fs.mkdirSync(workspace, { recursive: true });
  const file = path.join(workspace, 'handoff.md');
  const prompts: string[] = [];
  formFixture.beforeReply = async options => {
    prompts.push(options.message);
    if (prompts.length !== 1) return;
    fs.writeFileSync(file, '# Published version V2');
    await options.onFileWritten(file);
    await options.onOutputsPublished([file]);
    fs.writeFileSync(file, '# Replaced version V3');
  };
  formFixture.replies.push('<agent-result status="success" />', '核验完成 <agent-result status="success" />');
  const sent = await api.send({ userId: uid, cid, text: '先交付文件再核验内容', mention_agent_ids: ['owner', 'policy'] });
  expect(sent.ok, sent.error).toBe(true);
  const runId = sent.msg!.run_id!;
  await vi.waitFor(async () => expect((await readRun(uid, cid, runId))?.summary_publication?.status).toBe('published'));
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain('Published version V2');
  expect(prompts[1]).not.toContain('Replaced version V3');
  expect((await readRun(uid, cid, runId))?.status).toBe('completed');
});

function csvActors() {
  for (const [id, name] of [['policy', '开发助手'], ['uninvited', '测试助手']]) {
    const spec = path.join(root, uid, 'cloud/agents', id, 'agent.json');
    fs.writeFileSync(spec, JSON.stringify({ ...JSON.parse(fs.readFileSync(spec, 'utf8')), name }));
  }
  return ['policy', 'uninvited'];
}

it.each(['personal', 'group'] as const)('checks only the published CSV version in a %s handoff', async scope => {
  const api = await import('../../../../src/main/features/group_chat');
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  const { getConversationWorkspacePath } = await import('../../../../src/main/features/group_chat/conv_workspace');
  const { readRun } = await import('../../../../src/main/features/group_chat/run_store');
  const actors = csvActors();
  if (scope === 'group') {
    cid = (await createGroup(uid, { requestId: 'csv', title: '导出验证', memberAgentIds: actors })).conversation_id;
  }
  const workspace = await getConversationWorkspacePath(uid, cid);
  fs.mkdirSync(workspace, { recursive: true });
  const file = path.join(workspace, 'export.csv');
  const prompts: string[] = [];
  formFixture.beforeReply = async options => {
    prompts.push(options.message);
    if (prompts.length !== 1) return;
    fs.writeFileSync(file, 'code,version\n123,published_V2');
    await options.onFileWritten(file);
    await options.onOutputsPublished([file]);
    fs.writeFileSync(file, 'code,version\n456,replaced_V3');
  };
  formFixture.replies.push('<agent-result status="success" />', '核验完成 <agent-result status="success" />');
  const text = '只处理 CSV，先让开发修复导出，再让测试验证文件';
  const incomplete = await api.send({ userId: uid, cid, text, mention_agent_ids: [actors[0]] });
  expect(incomplete.ok).toBe(false);
  expect(formFixture.calls).toBe(0);
  const input = { userId: uid, cid, text, mention_agent_ids: [...actors].reverse(), submit_request_id: 'csv-handoff' };
  const sent = await api.send(input);
  expect(sent.msg?.to, sent.error).toEqual(actors);
  const run = await vi.waitFor(async () => {
    const record = await readRun(uid, cid, sent.msg!.run_id!);
    expect(record?.summary_publication?.status).toBe('published');
    return record!;
  }, { timeout: 5000 });
  expect(run.input_snapshot.personal_bot_owner_id).toBe(scope === 'personal' ? 'owner' : undefined);
  expect(run.status, JSON.stringify(run.actors)).toBe('completed');
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain('123,published_V2');
  expect(prompts[1]).not.toContain('456,replaced_V3');
  expect((await api.send(input)).msg?.id).toBe(sent.msg?.id);
  expect(formFixture.calls).toBe(2);
});

it.each(['personal', 'group'] as const)('blocks an unverified CSV claim in a %s handoff', async scope => {
  const api = await import('../../../../src/main/features/group_chat');
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  const { readRun } = await import('../../../../src/main/features/group_chat/run_store');
  const actors = csvActors();
  if (scope === 'group') {
    cid = (await createGroup(uid, { requestId: 'unverified', title: '检查文件', memberAgentIds: actors })).conversation_id;
  }
  formFixture.replies.push('已交付 export.csv <agent-result status="success" />', '不应执行');
  const sent = await api.send({ userId: uid, cid, text: '先导出 CSV 文件，再让测试验证文件', mention_agent_ids: actors });
  expect(sent.ok, sent.error).toBe(true);
  const run = await vi.waitFor(async () => {
    const record = await readRun(uid, cid, sent.msg!.run_id!);
    expect(record?.summary_publication?.status).toBe('published');
    return record!;
  }, { timeout: 5000 });
  expect(formFixture.calls).toBe(1);
  expect(run.actors.find(actor => actor.agent_id === actors[1])?.terminal).toBe('blocked');
});
