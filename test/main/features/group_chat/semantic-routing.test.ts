/** W01 message selection: deterministic inputs win, one semantic decision is
 * shared by concurrent duplicates, and a revoked permission slice dispatches
 * nothing. The model transport is inert; all other state is real. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const model = vi.hoisted(() => ({
  chatCalls: [] as any[],
  streamCalls: [] as any[],
  chat: null as null | ((options: any) => Promise<any>),
  replies: [] as string[],
}));

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}));

vi.mock('../../../../src/main/model/client', () => ({
  async chatWithModel(options: any) {
    model.chatCalls.push(options);
    if (model.chat) return model.chat(options);
    return { ok: true, text: '{"targets":[0],"confidence":0.9}', error: '', aborted: false };
  },
  async *streamChatWithModel(options: any) {
    model.streamCalls.push(options);
    yield { type: 'final', text: model.replies.shift() ?? 'Synthetic member reply <agent-result status="success" />' };
    yield { type: 'done' };
  },
  abortActiveSessionsForConversation: () => 0,
  hasActiveSession: () => false,
}));

const uid = 'semantic-routing-user';
const otherUid = 'semantic-routing-other';
const agents = [
  ['writer', '资料研究'],
  ['reviewer', '报销核对'],
] as const;

let root: string;
let previousRoot: string | undefined;
let cid = '';
let extraCids: string[] = [];

function decisionFor(name: string, options: any, confidence = 0.9) {
  const roster = JSON.parse(options.message).roster as Array<{ index: number; name: string }>;
  const row = roster.find(entry => entry.name === name);
  if (!row) throw new Error('missing roster entry: ' + name);
  return { ok: true, text: JSON.stringify({ targets: [row.index], confidence }), error: '', aborted: false };
}

async function api() {
  return import('../../../../src/main/features/group_chat');
}

async function messageRows() {
  const { readJsonl } = await import('../../../../src/main/storage');
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  return readJsonl<any>(conversationLayout(uid, cid).messageFile, 1000);
}

async function userMessages(requestId: string) {
  return (await messageRows()).filter(row => row.from === 'user' && row.action_request_id === requestId);
}

async function waitForCompleted(runId: string) {
  const store = await import('../../../../src/main/features/group_chat/run_store');
  await vi.waitFor(async () => {
    expect((await store.readRun(uid, cid, runId))?.status).toBe('completed');
  }, { timeout: 5000 });
}

async function writeRoster(roster: any) {
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  fs.writeFileSync(conversationLayout(uid, cid).membersFile, JSON.stringify(roster));
}

beforeEach(async () => {
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-semantic-routing-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  model.chatCalls.length = 0;
  model.streamCalls.length = 0;
  model.replies.length = 0;
  model.chat = null;
  cid = '';
  extraCids = [];
  const users = await import('../../../../src/main/features/users');
  users.activateUser(uid);
  for (const [agentId, description] of agents) {
    const dir = path.join(root, uid, 'cloud/agents', agentId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
      agent_id: agentId, name: agentId, description_zh: description,
      workflow: `Synthetic ${agentId} workflow.`,
    }));
  }
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  const group = await createGroup(uid, {
    title: '语义选人', requestId: 'semantic-routing-fixture', memberAgentIds: ['writer', 'reviewer'],
  });
  cid = group.conversation_id;
});

afterEach(async () => {
  try { await drainMainRuntimeForTest(); } catch { /* best effort test cleanup */ }
  try {
    const users = await import('../../../../src/main/features/users');
    users.activateUser(uid);
  } catch { /* best effort */ }
  try {
    const f = await api();
    for (const id of [cid, ...extraCids]) {
      if (id) await f.dropConv(uid, id).catch(() => undefined);
    }
  } catch { /* best effort */ }
  vi.restoreAllMocks();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('group_chat › semantic routing and submit coalescing', () => {
  it('keeps the historical switch-off payload hash and adds only the enabled semantic route', async () => {
    const groupChat = await api();
    const { cogSeedRequestFingerprint } = await import(
      '../../../../src/main/features/cogseed_backend/request-fingerprint'
    );
    const base = { cid, text: '请帮我处理一下' };
    const legacy = cogSeedRequestFingerprint('submit', {
      cid, text: base.text, model_text: '', attachments: [], use_selections: [], references: [],
      recipient_agent_id: '', recipient_origin: '', execution_config: null,
      member_agent_ids: [], mention_agent_ids: [], execution_configs: null,
      recall_projection_card: null, kstar_review_card: null, p3394_envelope: null,
    });
    expect(groupChat.submitPayloadFingerprint(base)).toBe(legacy);
    expect(groupChat.submitPayloadFingerprint({ ...base, semantic_route: false })).toBe(legacy);
    expect(groupChat.submitPayloadFingerprint({ ...base, semantic_route: true })).not.toBe(legacy);
    expect(groupChat.submitPayloadForFingerprint({ ...base, semantic_route: true }))
      .toMatchObject({ semantic_route: true });
    expect('semantic_route' in groupChat.submitPayloadForFingerprint({ ...base, semantic_route: false }))
      .toBe(false);
  });

  it('W01-01: switch off prompts with zero model calls; switch on routes one target once', async () => {
    const groupChat = await api();
    const store = await import('../../../../src/main/features/group_chat/run_store');

    const off = await groupChat.send({
      userId: uid, cid, text: '请帮我处理一下', submit_request_id: 'w01-01-off',
    });
    expect(off.ok).toBe(false);
    expect(off.error).toBeTruthy();
    expect(model.chatCalls).toHaveLength(0);
    expect(model.streamCalls).toHaveLength(0);
    expect(await store.listRunIds(uid, cid)).toEqual([]);
    expect(await userMessages('w01-01-off')).toEqual([]);

    model.chat = async options => decisionFor('reviewer', options);
    const on = await groupChat.send({
      userId: uid, cid, text: '请帮我处理一下', semantic_route: true, submit_request_id: 'w01-01-on',
    });
    expect(on.ok, on.error).toBe(true);
    expect(on.msg?.to).toEqual(['reviewer']);
    expect(on.msg?.member_snapshot?.mention_agent_ids).toEqual(['reviewer']);
    expect(model.chatCalls).toHaveLength(1);

    const call = model.chatCalls[0];
    expect(call).toMatchObject({
      userId: uid, ephemeralSession: true, disableTools: true, skillList: [],
      idleTimeout: 8, streamIdleTimeout: 8,
    });
    expect(call.extraTools).toBeUndefined();
    expect(call.systemPrompt).toContain('Return only JSON');
    const payload = JSON.parse(call.message);
    expect(payload.request).toBe('请帮我处理一下');
    expect(payload.roster.map((row: any) => row.name).sort()).toEqual(['reviewer', 'writer']);
    expect(payload.roster.map((row: any) => row.index)).toEqual(payload.roster.map((_: any, index: number) => index));
    expect(payload.history).toEqual([]);

    await vi.waitFor(() => expect(model.streamCalls).toHaveLength(1), { timeout: 5000 });
    await waitForCompleted(on.msg!.run_id!);
    expect(await userMessages('w01-01-on')).toHaveLength(1);
    expect(await store.listRunIds(uid, cid)).toHaveLength(1);
  });

  it('W01-02: structured selection dedupes in order; local duty, quote and content @ skip the model', async () => {
    const groupChat = await api();
    const { groupCandidates, routeGroupMessage } = await import(
      '../../../../src/main/features/group_chat/message-routing'
    );
    const candidates = await groupCandidates(uid, cid);
    const candidateIds = candidates.map(agent => agent.agent_id);
    expect(candidateIds.slice().sort()).toEqual(['reviewer', 'writer']);

    const selected = await routeGroupMessage(uid, cid, '随便看看',
      [candidateIds[0], candidateIds[1], candidateIds[0]], [], true);
    expect(selected).toEqual([candidateIds[0], candidateIds[1]]);
    expect(model.chatCalls).toHaveLength(0);

    const unique = await groupChat.send({
      userId: uid, cid, text: '请帮我做资料研究', semantic_route: true, submit_request_id: 'w01-02-unique',
    });
    expect(unique.ok, unique.error).toBe(true);
    expect(unique.msg?.to).toEqual(['writer']);
    expect(model.chatCalls).toHaveLength(0);
    await vi.waitFor(() => expect(model.streamCalls).toHaveLength(1), { timeout: 5000 });
    await waitForCompleted(unique.msg!.run_id!);

    // A same-group reply reference continues its executor without a model call.
    const reply = (await messageRows()).find(row => row.from === 'writer' && row.turn_end
      && !row.group_ack && !row.dispatch && String(row.text || '').includes('Synthetic member reply'));
    expect(reply).toBeTruthy();
    const quoted = await groupChat.send({
      userId: uid, cid, text: '继续', semantic_route: true, submit_request_id: 'w01-02-quote',
      references: [{ source_cid: cid, source_msg_id: reply!.id }],
    });
    expect(quoted.ok, quoted.error).toBe(true);
    expect(quoted.msg?.to).toEqual(['writer']);
    expect(model.chatCalls).toHaveLength(0);
    await vi.waitFor(() => expect(model.streamCalls).toHaveLength(2), { timeout: 5000 });
    await waitForCompleted(quoted.msg!.run_id!);

    // Text @ never becomes an identity. A validated structured selection (a
    // form continuation keeps its original recipient) wins; text is content.
    await expect(routeGroupMessage(uid, cid, '@reviewer 请帮我处理一下', [], [], true)).rejects.toThrow();
    expect(model.chatCalls).toHaveLength(0);
    const structured = await routeGroupMessage(uid, cid, '@reviewer 请做资料研究', ['writer'], [], true);
    expect(structured).toEqual(['writer']);
    expect(model.chatCalls).toHaveLength(0);
  });

  it('W01-03: concurrent duplicates share one decision and the accepted receipt rejects variants', async () => {
    const groupChat = await api();
    const store = await import('../../../../src/main/features/group_chat/run_store');

    let release!: (value: any) => void;
    const gate = new Promise<any>(resolve => { release = resolve; });
    model.chat = () => gate;
    const input = {
      userId: uid, cid, text: '请帮我处理一下', semantic_route: true, submit_request_id: 'w01-03-shared',
    };
    const first = groupChat.send(input);
    const second = groupChat.send({ ...input });
    await vi.waitFor(() => expect(model.chatCalls).toHaveLength(1), { timeout: 5000 });
    expect(model.chatCalls).toHaveLength(1);

    release(decisionFor('reviewer', model.chatCalls[0]));
    const [a, b] = await Promise.all([first, second]);
    expect(a.ok, a.error).toBe(true);
    expect(b.ok, b.error).toBe(true);
    expect(a.accepted).toBe(true);
    expect(b.accepted).toBe(true);
    expect(a.msg?.id).toBeTruthy();
    expect(b.msg?.id).toBe(a.msg?.id);
    expect(model.chatCalls).toHaveLength(1);

    await vi.waitFor(() => expect(model.streamCalls).toHaveLength(1), { timeout: 5000 });
    await waitForCompleted(a.msg!.run_id!);
    expect(await store.listRunIds(uid, cid)).toHaveLength(1);
    expect(await userMessages('w01-03-shared')).toHaveLength(1);

    const replay = await groupChat.send(input);
    expect(replay).toMatchObject({
      ok: true, accepted: true, submit_request_id: 'w01-03-shared', msg: { id: a.msg!.id },
    });
    expect(model.chatCalls).toHaveLength(1);
    expect(model.streamCalls).toHaveLength(1);

    const switched = await groupChat.send({ ...input, semantic_route: false });
    expect(switched).toMatchObject({ ok: false, error: 'submit request ID payload conflict' });
    const changed = await groupChat.send({ ...input, text: '请帮我处理一下！' });
    expect(changed).toMatchObject({ ok: false, error: 'submit request ID payload conflict' });

    const claim = await groupChat._readSubmitClaimStrict(uid, cid, 'w01-03-shared');
    expect(claim).toMatchObject({
      state: 'accepted', message_id: a.msg!.id, payload_hash: groupChat.submitPayloadFingerprint(input),
    });
    expect(model.chatCalls).toHaveLength(1);
    expect(await userMessages('w01-03-shared')).toHaveLength(1);
  });

  it('W01-04: invalid or external-only decisions prompt; model history drops internal and deleted text', async () => {
    const { routeGroupMessage } = await import('../../../../src/main/features/group_chat/message-routing');

    const invalid: Array<() => Promise<any>> = [
      async () => ({ ok: true, text: '{"targets":[9],"confidence":0.9}', error: '', aborted: false }),
      async () => ({ ok: true, text: '{"targets":[0.5],"confidence":0.9}', error: '', aborted: false }),
      async () => ({ ok: true, text: '{"targets":["0"],"confidence":0.9}', error: '', aborted: false }),
      async () => ({ ok: true, text: '{"targets":[0],"confidence":0.69}', error: '', aborted: false }),
      async () => ({ ok: true, text: '{"targets":[0],"confidence":1.1}', error: '', aborted: false }),
      async () => ({ ok: true, text: '{"targets":[],"confidence":0.9}', error: '', aborted: false }),
      async () => ({ ok: true, text: '{"targets":[0', error: '', aborted: false }),
      async () => ({ ok: true, text: '{"targets":[0],"confidence":0.9}', error: '', aborted: true }),
      async () => ({ ok: false, text: '', error: 'synthetic timeout', aborted: false }),
      async () => { throw new Error('synthetic timeout'); },
    ];
    for (const response of invalid) {
      model.chat = response;
      await expect(routeGroupMessage(uid, cid, '请帮我处理一下', [], [], true)).rejects.toThrow();
    }

    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    const messageFile = conversationLayout(uid, cid).messageFile;
    const ts = new Date().toISOString();
    const rows = [
      { id: 'hist-user-1', ts, from: 'user', to: ['writer'], text: '历史公开请求',
        member_snapshot: { member_agent_ids: ['writer', 'reviewer'], direct_delivery: true, mention_agent_ids: ['writer'] },
        run_id: 'hist-run-1' },
      { id: 'hist-agent-1', ts, from: 'writer', to: ['user'], text: '历史公开答复', turn_end: true, run_id: 'hist-run-1' },
      { id: 'hist-ack-1', ts, from: 'reviewer', to: ['user'], text: 'SECRET_GROUP_ACK', turn_end: true, group_ack: true, run_id: 'hist-run-1' },
      { id: 'hist-deleted-1', ts, from: 'reviewer', to: ['user'], text: 'SECRET_DELETED', turn_end: true, deleted_at: ts, run_id: 'hist-run-1' },
      { id: 'hist-retracted', ts, from: 'writer', to: ['user'], text: 'SECRET_OLD_VERSION', turn_end: true, run_id: 'hist-run-1' },
      { id: 'hist-retracted', ts, from: 'writer', to: ['user'], text: '', deleted_by_user: true },
      { id: 'hist-form-1', ts, from: 'reviewer', to: ['user'], text: 'SECRET_FORM', turn_end: true,
        form: { form_id: 'synthetic-form', agent_id: 'reviewer', fields: [] }, run_id: 'hist-run-1' },
      { id: 'hist-failed-1', ts, from: 'reviewer', to: ['user'], text: 'SECRET_FAILURE', turn_end: true, failure_kind: 'model', run_id: 'hist-run-1' },
      { id: 'hist-dispatch-1', ts, from: 'reviewer', to: ['user'], text: 'SECRET_PRIVATE', dispatch: true, run_id: 'hist-run-1' },
    ];
    fs.appendFileSync(messageFile, rows.map(row => JSON.stringify(row)).join('\n') + '\n');

    model.chatCalls.length = 0;
    model.chat = async options => decisionFor('writer', options);
    const routed = await routeGroupMessage(uid, cid, '请帮我处理一下', [], [], true);
    expect(routed).toEqual(['writer']);
    expect(model.chatCalls).toHaveLength(1);
    const payload = JSON.parse(model.chatCalls[0].message);
    expect(payload.history).toEqual(expect.arrayContaining([
      expect.objectContaining({ speaker: 'user', text: '历史公开请求' }),
      expect.objectContaining({ speaker: payload.roster.find((row: any) => row.name === 'writer').index, text: '历史公开答复' }),
    ]));
    expect(JSON.stringify(payload.history)).not.toContain('SECRET_');
  });

  it('W01-04: an external-only candidate roster prompts without a semantic model call', async () => {
    const { _semanticRouteForTest } = await import('../../../../src/main/features/group_chat/message-routing');
    const external = ['ext-a', 'ext-b'].map(agentId => ({
      agent_id: agentId, name: agentId, runtime: { kind: 'p3394-gateway', cli: 'codex' },
    })) as any;
    model.chatCalls.length = 0;
    await expect(_semanticRouteForTest(uid, cid, '请帮我处理一下', external)).rejects.toThrow();
    expect(model.chatCalls).toHaveLength(0);
  });

  it('W01-05: a member removed during the model wait dispatches nothing and a replay needs an explicit fresh choice', async () => {
    const groupChat = await api();
    const store = await import('../../../../src/main/features/group_chat/run_store');

    let release!: (value: any) => void;
    const gate = new Promise<any>(resolve => { release = resolve; });
    model.chat = () => gate;
    const input = {
      userId: uid, cid, text: '请帮我处理一下', semantic_route: true, submit_request_id: 'w01-05-revoked',
    };
    const pending = groupChat.send(input);
    await vi.waitFor(() => expect(model.chatCalls).toHaveLength(1), { timeout: 5000 });
    const target = JSON.parse(model.chatCalls[0].message).roster.find((row: any) => row.name === 'reviewer');
    const { readMembers } = await import('../../../../src/main/features/group_chat/state');
    const roster = await readMembers(uid, cid);
    await writeRoster({ ...roster, actors: roster.actors.filter(actor => actor.kind !== 'agent' || actor.id === 'writer') });

    release({ ok: true, text: JSON.stringify({ targets: [target.index], confidence: 0.9 }), error: '', aborted: false });
    const blocked = await pending;
    expect(blocked.ok).toBe(false);
    expect(model.streamCalls).toHaveLength(0);
    expect(await store.listRunIds(uid, cid)).toEqual([]);
    expect(await userMessages('w01-05-revoked')).toEqual([]);
    const stale = await groupChat._readSubmitClaim(uid, cid, 'w01-05-revoked');
    expect(stale).toMatchObject({ state: 'preparing', route_decision: { state: 'started' } });
    expect(stale?.route_decision?.recipients).toBeUndefined();

    await writeRoster(roster);
    model.chat = async options => decisionFor('reviewer', options);
    const retried = await groupChat.send(input);
    expect(retried.ok).toBe(false);
    expect(retried.error).toBe((await import('../../../../src/main/i18n')).t('errors.choose_group_recipient'));
    expect(model.chatCalls).toHaveLength(1);
    expect(await userMessages('w01-05-revoked')).toEqual([]);
    expect(await store.listRunIds(uid, cid)).toEqual([]);

    const chosen = await groupChat.send({
      ...input, submit_request_id: 'w01-05-revoked-choice', mention_agent_ids: ['reviewer'],
    });
    expect(chosen.ok, chosen.error).toBe(true);
    expect(chosen.msg?.to).toEqual(['reviewer']);
    expect(model.chatCalls).toHaveLength(1);
    await vi.waitFor(() => expect(model.streamCalls).toHaveLength(1), { timeout: 5000 });
    await waitForCompleted(chosen.msg!.run_id!);
  });

  it('W01-05: an account switch during the model wait blocks replay until a fresh explicit choice', async () => {
    const groupChat = await api();
    const users = await import('../../../../src/main/features/users');
    const store = await import('../../../../src/main/features/group_chat/run_store');

    let release!: (value: any) => void;
    const gate = new Promise<any>(resolve => { release = resolve; });
    model.chat = () => gate;
    const input = {
      userId: uid, cid, text: '请帮我处理一下', semantic_route: true, submit_request_id: 'w01-05-account',
    };
    const pending = groupChat.send(input);
    await vi.waitFor(() => expect(model.chatCalls).toHaveLength(1), { timeout: 5000 });
    try {
      users.activateUser(otherUid);
      release(decisionFor('reviewer', model.chatCalls[0]));
      const blocked = await pending;
      expect(blocked.ok).toBe(false);
      expect(model.streamCalls).toHaveLength(0);
      expect(await store.listRunIds(uid, cid)).toEqual([]);

      users.activateUser(uid);
      model.chat = async options => decisionFor('reviewer', options);
      const retried = await groupChat.send(input);
      expect(retried.ok).toBe(false);
      expect(retried.error).toBe((await import('../../../../src/main/i18n')).t('errors.choose_group_recipient'));
      expect(model.chatCalls).toHaveLength(1);

      const chosen = await groupChat.send({
        ...input, submit_request_id: 'w01-05-account-choice', mention_agent_ids: ['reviewer'],
      });
      expect(chosen.ok, chosen.error).toBe(true);
      expect(chosen.msg?.to).toEqual(['reviewer']);
      expect(model.chatCalls).toHaveLength(1);
      await vi.waitFor(() => expect(model.streamCalls).toHaveLength(1), { timeout: 5000 });
      await waitForCompleted(chosen.msg!.run_id!);
    } finally {
      users.activateUser(uid);
    }
  });

  it('W01-06: records selection start before the model call and blocks blind replay after a lost result', async () => {
    const groupChat = await api();
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const requestId = 'w01-06-started';
    let startedClaim: any;
    model.chat = async () => {
      startedClaim = await groupChat._readSubmitClaim(uid, cid, requestId);
      throw new Error('synthetic semantic result lost');
    };
    const failed = await groupChat.send({
      userId: uid, cid, text: '请帮我处理一下', semantic_route: true, submit_request_id: requestId,
    });
    expect(failed.ok).toBe(false);
    expect(model.chatCalls).toHaveLength(1);
    expect(startedClaim).toMatchObject({ state: 'preparing', route_decision: { state: 'started' } });
    expect(startedClaim.route_decision.generation).toBeTruthy();
    expect(startedClaim.route_decision.recipients).toBeUndefined();
    expect(await store.listRunIds(uid, cid)).toEqual([]);
    expect(await userMessages(requestId)).toEqual([]);

    model.chat = async options => decisionFor('reviewer', options);
    const replay = await groupChat.send({
      userId: uid, cid, text: '请帮我处理一下', semantic_route: true, submit_request_id: requestId,
    });
    expect(replay.ok).toBe(false);
    expect(replay.error).toBe((await import('../../../../src/main/i18n')).t('errors.choose_group_recipient'));
    expect(model.chatCalls).toHaveLength(1);
    expect(await store.listRunIds(uid, cid)).toEqual([]);
    expect(await userMessages(requestId)).toEqual([]);
    expect(await groupChat._readSubmitClaim(uid, cid, requestId)).toMatchObject({
      state: 'preparing', route_decision: { state: 'started' },
    });
  });

  it('W01-06: a decision saved before the run survives a lost acknowledgement without another model call', async () => {
    const groupChat = await api();
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const requestId = 'w01-06-decided';
    model.chat = async options => decisionFor('reviewer', options);
    groupChat._setSubmitPersistenceHooksForTest({
      beforeRunWrite() { throw new Error('synthetic crash after decision'); },
    });
    try {
      const lost = await groupChat.send({
        userId: uid, cid, text: '请帮我处理一下', semantic_route: true, submit_request_id: requestId,
      });
      expect(lost).toMatchObject({ ok: false, error: 'synthetic crash after decision' });
    } finally {
      groupChat._setSubmitPersistenceHooksForTest(null);
    }
    expect(model.chatCalls).toHaveLength(1);
    const claim = await groupChat._readSubmitClaim(uid, cid, requestId);
    expect(claim).toMatchObject({ state: 'preparing', route_decision: { state: 'decided', recipients: ['reviewer'] } });
    expect(claim?.route_decision?.generation).toBeTruthy();
    expect(claim?.route_decision?.input_version).toBe(
      groupChat.submitPayloadFingerprint({ cid, text: '请帮我处理一下', semantic_route: true }),
    );
    expect(typeof claim?.route_decision?.requires_sequential).toBe('boolean');

    // A different model opinion must not rewrite the frozen decision.
    model.chat = async options => decisionFor('writer', options);
    const replay = await groupChat.send({
      userId: uid, cid, text: '请帮我处理一下', semantic_route: true, submit_request_id: requestId,
    });
    expect(replay.ok, replay.error).toBe(true);
    expect(replay.msg?.to).toEqual(['reviewer']);
    expect(model.chatCalls).toHaveLength(1);
    expect(await store.listRunIds(uid, cid)).toHaveLength(1);
    expect(await userMessages(requestId)).toHaveLength(1);
    expect(await groupChat._readSubmitClaim(uid, cid, requestId)).toMatchObject({ state: 'accepted' });
    await vi.waitFor(() => expect(model.streamCalls).toHaveLength(1), { timeout: 5000 });
    await waitForCompleted(replay.msg!.run_id!);
  });

  it('rejects a saved decision after the same member rejoins with a new grant', async () => {
    const groupChat = await api();
    const { readMembers } = await import('../../../../src/main/features/group_chat/state');
    const input = { userId: uid, cid, text: '请帮我处理一下', semantic_route: true, submit_request_id: 'rejoin' };
    model.chat = async options => decisionFor('reviewer', options);
    groupChat._setSubmitPersistenceHooksForTest({
      beforeRunWrite() { throw new Error('interrupt after selection'); },
    });
    try {
      expect((await groupChat.send(input)).error).toBe('interrupt after selection');
    } finally {
      groupChat._setSubmitPersistenceHooksForTest(null);
    }
    const roster = await readMembers(uid, cid);
    await writeRoster({ ...roster, actors: roster.actors.filter(row => row.id !== 'reviewer') });
    expect((await groupChat.send(input)).ok).toBe(false);
    await writeRoster({ ...roster, actors: roster.actors.map(row => row.id === 'reviewer'
      ? { ...row, joined_at: new Date(Date.parse(row.joined_at) + 1000).toISOString() } : row) });
    expect((await groupChat.send(input)).ok).toBe(false);
    expect(model.chatCalls).toHaveLength(1);
    expect(model.streamCalls).toHaveLength(0);
    expect(await userMessages('rejoin')).toEqual([]);
  });

  it('W01-06: recovers a legacy claim from its persisted message, while an ambiguous legacy selection blocks', async () => {
    const groupChat = await api();
    const store = await import('../../../../src/main/features/group_chat/run_store');
    model.chat = async options => decisionFor('reviewer', options);
    const ambiguousId = 'w01-06-legacy-ambiguous';
    groupChat._setSubmitPersistenceHooksForTest({
      beforeRunWrite() { throw new Error('synthetic legacy hold'); },
    });
    try {
      await groupChat.send({
        userId: uid, cid, text: '请帮我处理一下', semantic_route: true, submit_request_id: ambiguousId,
      });
    } finally {
      groupChat._setSubmitPersistenceHooksForTest(null);
    }
    const held = await groupChat._readSubmitClaim(uid, cid, ambiguousId);
    await groupChat._writeSubmitClaim(uid, cid, ambiguousId, { ...held!, route_decision: undefined });
    const calls = model.chatCalls.length;
    const blocked = await groupChat.send({
      userId: uid, cid, text: '请帮我处理一下', semantic_route: true, submit_request_id: ambiguousId,
    });
    expect(blocked).toMatchObject({ ok: false });
    expect(blocked.error).toBe((await import('../../../../src/main/i18n')).t('errors.choose_group_recipient'));
    expect(model.chatCalls).toHaveLength(calls);
    expect(await store.listRunIds(uid, cid)).toEqual([]);

    const recoveredId = 'w01-06-legacy-recovered';
    groupChat._setSubmitPersistenceHooksForTest({
      afterMessageAppend() {
        throw Object.assign(new Error('synthetic legacy append gap'), { code: 'TEST_CRASH_AFTER_MESSAGE_APPEND' });
      },
    });
    let first: any;
    try {
      first = await groupChat.send({
        userId: uid, cid, text: '请帮我处理一下', semantic_route: true, submit_request_id: recoveredId,
      });
    } finally {
      groupChat._setSubmitPersistenceHooksForTest(null);
    }
    expect(first).toMatchObject({ ok: false, error: 'synthetic legacy append gap' });
    const rows = await userMessages(recoveredId);
    expect(rows).toHaveLength(1);
    const accepted = await groupChat._readSubmitClaim(uid, cid, recoveredId);
    expect(accepted).toMatchObject({ state: 'preparing', route_decision: { state: 'decided' } });
    await groupChat._writeSubmitClaim(uid, cid, recoveredId, {
      ...accepted!, route_decision: undefined,
    });
    const callsAfter = model.chatCalls.length;
    const replay = await groupChat.send({
      userId: uid, cid, text: '请帮我处理一下', semantic_route: true, submit_request_id: recoveredId,
    });
    expect(replay.ok, replay.error).toBe(true);
    expect(replay.msg?.id).toBe(rows[0].id);
    expect(model.chatCalls).toHaveLength(callsAfter);
    expect(await userMessages(recoveredId)).toHaveLength(1);
    expect(await groupChat._readSubmitClaim(uid, cid, recoveredId)).toMatchObject({ state: 'accepted' });
    await vi.waitFor(() => expect(model.streamCalls).toHaveLength(1), { timeout: 5000 });
    await waitForCompleted(rows[0].run_id!);
  });

  it('W01-06: a same-id different-content duplicate is rejected before a second selection', async () => {
    const groupChat = await api();
    const requestId = 'w01-06-conflict';
    let release!: (value: any) => void;
    const gate = new Promise<any>(resolve => { release = resolve; });
    model.chat = () => gate;
    const input = {
      userId: uid, cid, text: '请帮我处理一下', semantic_route: true, submit_request_id: requestId,
    };
    const first = groupChat.send(input);
    await vi.waitFor(() => expect(model.chatCalls).toHaveLength(1), { timeout: 5000 });
    const conflict = await groupChat.send({ ...input, text: '请帮我处理一下（改）' });
    expect(conflict).toMatchObject({ ok: false, error: 'submit request ID payload conflict' });
    expect(model.chatCalls).toHaveLength(1);
    release(decisionFor('reviewer', model.chatCalls[0]));
    const accepted = await first;
    expect(accepted.ok, accepted.error).toBe(true);
    expect(accepted.msg?.to).toEqual(['reviewer']);
    await vi.waitFor(() => expect(model.streamCalls).toHaveLength(1), { timeout: 5000 });
    await waitForCompleted(accepted.msg!.run_id!);
    expect(await userMessages(requestId)).toHaveLength(1);
  });

  it('Q3-A04: semantic multi-selection is refined by the confirmed dependency order once', async () => {
    const groupChat = await api();
    const store = await import('../../../../src/main/features/group_chat/run_store');
    model.chat = async options => {
      const roster = JSON.parse(options.message).roster as Array<{ index: number; name: string }>;
      const indexOf = (name: string) => roster.find(entry => entry.name === name)!.index;
      return {
        ok: true,
        text: JSON.stringify({ targets: [indexOf('writer'), indexOf('reviewer')], confidence: 0.9 }),
        error: '', aborted: false,
      };
    };
    const sent = await groupChat.send({
      userId: uid, cid, semantic_route: true, submit_request_id: 'q3-semantic-dependency',
      text: '先让 reviewer 处理，再让 writer 整理',
    });
    expect(sent.ok, sent.error).toBe(true);
    expect(model.chatCalls).toHaveLength(1);
    const run = await store.readRun(uid, cid, sent.msg!.run_id!);
    const snapshot = run!.input_snapshot;
    expect(snapshot.mention_order).toEqual(['reviewer', 'writer']);
    expect(snapshot.requires_sequential).toBe(true);
    expect(snapshot.dependency_steps?.map(step => step.agent_id)).toEqual(['reviewer', 'writer']);
    expect(snapshot.dependency_steps?.[1].depends_on).toEqual([snapshot.dependency_steps?.[0].step_id]);
    const claim = await groupChat._readSubmitClaimStrict(uid, cid, 'q3-semantic-dependency');
    expect(claim?.route_decision).toMatchObject({
      state: 'decided', recipients: ['reviewer', 'writer'], requires_sequential: true,
    });
    expect(claim?.route_decision?.steps?.map(step => step.agent_id)).toEqual(['reviewer', 'writer']);
    await vi.waitFor(() => expect(model.streamCalls).toHaveLength(2), { timeout: 5000 });
    await waitForCompleted(sent.msg!.run_id!);
  });

  it('Q3-A04: structured independent branches stay independent and keep both recipients', async () => {
    const groupChat = await api();
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const sent = await groupChat.send({
      userId: uid, cid, submit_request_id: 'q3-independent-branches',
      text: '先让 writer 做资料研究，再让 reviewer 报销核对，各自检查',
      mention_agent_ids: ['writer', 'reviewer'],
    });
    expect(sent.ok, sent.error).toBe(true);
    const run = await store.readRun(uid, cid, sent.msg!.run_id!);
    expect(run?.input_snapshot.requires_sequential).toBe(false);
    expect(run?.input_snapshot.dependency_steps?.map(step => step.agent_id).sort())
      .toEqual(['reviewer', 'writer']);
    expect(run?.input_snapshot.dependency_steps?.every(step => step.depends_on.length === 0)).toBe(true);
    await vi.waitFor(() => expect(model.streamCalls).toHaveLength(2), { timeout: 5000 });
    await waitForCompleted(sent.msg!.run_id!);
  });

  it('Q3-A04: replay keeps a frozen reversed dependency plan without another planner pass', async () => {
    const groupChat = await api();
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const input = {
      userId: uid, cid, submit_request_id: 'q3-replay-order',
      text: '先让 reviewer 核对，再让 writer 整理',
      mention_agent_ids: ['writer', 'reviewer'],
    };
    groupChat._setSubmitPersistenceHooksForTest({
      beforeRunWrite() { throw new Error('synthetic crash after route plan'); },
    });
    try {
      const lost = await groupChat.send(input);
      expect(lost).toMatchObject({ ok: false, error: 'synthetic crash after route plan' });
    } finally {
      groupChat._setSubmitPersistenceHooksForTest(null);
    }
    const held = await groupChat._readSubmitClaimStrict(uid, cid, 'q3-replay-order');
    expect(held?.route_decision).toMatchObject({
      state: 'decided', recipients: ['reviewer', 'writer'], requires_sequential: true,
    });
    expect(held?.route_decision?.steps?.map(step => step.agent_id)).toEqual(['reviewer', 'writer']);
    const replay = await groupChat.send(input);
    expect(replay.ok, replay.error).toBe(true);
    expect(replay.msg?.id).toBe(held?.message_id);
    expect(await store.listRunIds(uid, cid)).toHaveLength(1);
    const run = await store.readRun(uid, cid, replay.msg!.run_id!);
    expect(run?.input_snapshot.mention_order).toEqual(['reviewer', 'writer']);
    expect(run?.input_snapshot.dependency_steps?.map(step => step.agent_id))
      .toEqual(['reviewer', 'writer']);
    await vi.waitFor(() => expect(model.streamCalls).toHaveLength(2), { timeout: 5000 });
    await waitForCompleted(replay.msg!.run_id!);
    expect(model.chatCalls).toHaveLength(0);
  });
});
