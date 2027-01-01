import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

type Turn = { message: string; systemPrompt: string; extraTools?: import('#core-agent').AgentTool[] };
const model = vi.hoisted(() => ({
  turns: [] as Turn[], reply: '', inspect: undefined as ((input: Turn) => Promise<void>) | undefined,
}));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel(input: Turn) {
    model.turns.push(input);
    await model.inspect?.(input);
    yield { type: 'final', text: model.reply };
    yield { type: 'done' };
  },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
  abortActiveSessionsForConversation: () => 0,
  hasActiveSession: () => false,
}));

const UID = 'u-pb-collaboration';
let dir: string;
let previous: string | undefined;
let cid = '';

beforeEach(async () => {
  model.turns = [];
  model.reply = 'Synthetic coordinator reply without final handoff.';
  model.inspect = undefined;
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-collaboration-'));
  process.env.COGSEED_WORKSPACE_ROOT = dir;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
  for (const [id, runtime] of [['owner', undefined], ['policy', undefined], ['coding', { kind: 'p3394-gateway', cli: 'codex' }]] as const) {
    const root = path.join(dir, UID, 'cloud/agents', id);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'agent.json'), JSON.stringify({ agent_id: id, name: id, description_en: 'Synthetic assistant', workflow: 'Complete the requested bounded work.', ...(runtime ? { runtime } : {}) }));
  }
  const personal = await import('../../../../src/main/features/personal_bot');
  cid = (await personal.openPersonalBotConversation(UID, { agentId: 'owner' })).conversation_id;
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await drainMainRuntimeForTest();
  if (cid) await (await import('../../../../src/main/features/group_chat')).dropConv(UID, cid).catch(() => undefined);
  process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(dir, { recursive: true, force: true });
});

function custom(id: string, name: string, description = 'Synthetic help') {
  const root = path.join(dir, UID, 'cloud/agents', id);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'agent.json'), JSON.stringify({
    agent_id: id, name, status: 'approved', description_en: description, workflow: 'Answer the user.',
  }));
}

async function inviteFixture() {
  const api = await import('../../../../src/main/features/group_chat');
  const state = await import('../../../../src/main/features/group_chat/state');
  const store = await import('../../../../src/main/features/group_chat/run_store');
  (await import('../../../../src/main/i18n')).setCurrentUiLang('zh');
  model.reply = 'Visible answer <agent-result status="success" />';
  const send = async (text: string, key: string, extra = {}) => {
    const result = await api.send({ userId: UID, cid, text, submit_request_id: key, ...extra });
    expect(result.ok, result.error).toBe(true);
    expect(result.accepted).toBe(true);
    return result.msg!;
  };
  const read = (id: string) => store.readRun(UID, cid, id);
  const settled = async (id: string) => vi.waitFor(async () => {
    const run = await read(id);
    expect(run?.summary_publication?.status).toBe('published');
    return run!;
  }, { timeout: 6000 });
  return { api, state, store, send, read, settled,
    messages: () => api.readMessages(UID, cid),
    pending: async () => (await state.readState(UID, cid)).pending_collaboration_invite,
    roster: async () => (await state.readMembers(UID, cid)).actors.map(a => a.id),
  };
}

async function bootRecovery() {
  return (await import('../../../../src/main/features/group_chat/run_recovery')).closeStaleRunActorsAtBoot(UID);
}

async function interruptUserAppend(key: string) {
  const storage = await import('../../../../src/main/storage');
  const append = storage.appendJsonlByIdIdempotent;
  const spy = vi.spyOn(storage, 'appendJsonlByIdIdempotent').mockImplementation(async (...args) => {
    const result = await append(...args);
    if ((args[1] as { action_request_id?: string }).action_request_id === key && result.inserted) {
      spy.mockRestore();
      throw Object.assign(new Error('after durable row'), { code: 'TEST_CRASH_AFTER_MESSAGE_APPEND' });
    }
    return result;
  });
  return spy;
}

async function inviteWithFile() {
  const f = await inviteFixture();
  const chats = await import('../../../../src/main/features/chats');
  const spaces = await import('../../../../src/main/features/spaces');
  const space = await spaces.createSpace(UID, { name: 'Shared', extra_agents: ['owner', 'policy'] });
  if (!space.ok) throw new Error('fixture space unavailable');
  const spaceId = space.space.space_id;
  await chats.updateConversation(UID, cid, { space_id: spaceId });
  const source = (await chats.createConversation(UID, { agentId: 'owner', personalBotAgentId: 'owner', spaceId })).conversation_id;
  const { chatAttachmentDir } = await import('../../../../src/main/paths');
  const { conversationMessageFile } = await import('../../../../src/main/util/project-layout');
  const folder = chatAttachmentDir(UID, source);
  fs.mkdirSync(folder, { recursive: true });
  const selected = path.join(folder, 'public.pdf');
  fs.writeFileSync(selected, 'public');
  fs.writeFileSync(path.join(folder, 'private.xlsx'), 'secret');
  const file = conversationMessageFile(UID, source);
  const message = { id: 'prior', ts: new Date().toISOString(), from: 'user', to: ['owner'], text: 'source caption',
    attachments: ['public.pdf', 'private.xlsx'], produced: ['/private/sibling.txt'],
    references: [{ source_cid: source, source_msg_id: 'nested', text: 'nested secret' }] };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(message) + '\n');
  const ask = await f.send('让policy回答', 'file-request', {
    composer_references: [{ kind: 'artifact', source, name: 'public.pdf' }], isCurrent: () => true,
  });
  return { f, chats, source, file, message, selected, folder, ask };
}

describe('one-off personal collaboration', () => {
  it.each(['let us reply', 'ask for a reply', 'let me know your answer'])('routes ordinary prose to the owner: %s', async text => {
    const f = await inviteFixture();
    const ordinary = await f.send(text, 'ordinary');
    expect(ordinary.to).toEqual(['owner']);
    expect(await f.pending()).toBeUndefined();
    await f.settled(ordinary.run_id!);
  });

  it.each([['请 让助手2回答', '2'], ['ask Writing  Helper to reply', 'Writing Helper']])(
    'matches whitespace in %s and preserves the original request', async (text, name) => {
      const f = await inviteFixture();
      custom('writer', name);
      await f.send(text, 'request');
      expect((await f.pending())?.candidates).toEqual([{ agentId: 'writer', name }]);
      const sent = await f.send('yes', 'confirm');
      expect(sent).toMatchObject({ to: ['writer'], model_text: text });
      await f.settled(sent.run_id!);
    });

  it('keeps private transcript and prior attachment index out of the complete invited model call', async () => {
    const f = await inviteFixture();
    const { chatAttachmentDir } = await import('../../../../src/main/paths');
    const root = chatAttachmentDir(UID, cid);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'prior-confidential.txt'), 'restricted-data');
    const prior = await f.send('Private payroll note SECRET_7742', 'history');
    await f.settled(prior.run_id!);
    model.turns = [];
    custom('lin-key', 'Lin');
    const request = 'ask  Lin to reply';
    const ask = await f.send(request, 'ask');
    expect(ask.text).toBe(request);
    const catalog = await import('../../../../src/main/features/agents');
    const scan = vi.spyOn(catalog, 'listAgentAvailabilitySpecsForUser');
    const answer = await f.send('yes', 'allow');
    await f.settled(answer.run_id!);
    expect(answer.to).toEqual(['lin-key']);
    expect(model.turns).toHaveLength(1);
    expect(model.turns[0].message).toContain(request);
    expect(model.turns[0]).toMatchObject({ cid, isolateConversationAttachments: true });
    expect(JSON.stringify(model.turns[0])).not.toMatch(/SECRET_7742|prior-confidential|group-context-summary|restricted-data/);
    expect(scan).toHaveBeenCalled();
    for (const [, opts] of scan.mock.calls) expect(opts?.agentIds).toBeDefined();
  }, 15000);

  it('keeps only the exact selected file in the delivery, read roots and model input', async () => {
    const { f, ask, selected, folder } = await inviteWithFile();
    const sent = await f.send('confirm', 'send-file');
    expect(sent.references).toEqual(ask.references);
    expect(sent.references?.[0].attachments).toEqual([{ name: 'public.pdf', kind: 'pdf' }]);
    const run = await f.settled(sent.run_id!);
    expect(run.input_snapshot.references).toEqual(ask.references);
    expect(model.turns[0].message).toContain('public.pdf');
    expect(JSON.stringify(model.turns[0])).not.toMatch(/private.xlsx|sibling.txt|nested secret/);
    const roots = (model.turns[0] as Turn & { readOnlyExtraRoots: string[] }).readOnlyExtraRoots;
    expect(roots).toContain(selected);
    expect(roots).not.toContain(folder);
  });

  it('grants a current-conversation upload as an exact read-only path', async () => {
    const f = await inviteFixture();
    const folder = (await import('../../../../src/main/paths')).chatAttachmentDir(UID, cid);
    fs.mkdirSync(folder, { recursive: true });
    const selected = path.join(folder, 'public.pdf');
    fs.writeFileSync(selected, 'public');
    fs.writeFileSync(path.join(folder, 'private.xlsx'), 'secret');
    await f.send('let policy reply', 'attach', { attachments: ['public.pdf'] });
    await f.settled((await f.send('yes', 'deliver')).run_id!);
    expect(model.turns[0]).toMatchObject({ cid, isolateConversationAttachments: true,
      readOnlyExtraRoots: expect.arrayContaining([selected]) });
    expect(JSON.stringify(model.turns[0])).not.toContain('private.xlsx');
  });

  it.each(['file', 'row', 'owner', 'space'] as const)('refuses a changed reference %s', async kind => {
    const { f, chats, source, selected, message, file } = await inviteWithFile();
    if (kind === 'file') fs.writeFileSync(selected, 'replacement bytes');
    if (kind === 'row') fs.writeFileSync(file, JSON.stringify({ ...message, id: 'substitute' }) + '\n');
    if (kind === 'owner') await chats.updateConversation(UID, source, { personal_bot_agent_id: 'policy' });
    if (kind === 'space') await chats.updateConversation(UID, source, { space_id: null });
    expect(await f.api.send({ userId: UID, cid, text: '确认', submit_request_id: 'file' })).toMatchObject({ ok: false });
    expect(await f.roster()).not.toContain('policy');
    expect(model.turns).toHaveLength(0);
  });

  it('requires confirmation after a bare name while awaiting a missing target', async () => {
    const f = await inviteFixture();
    custom('number-two', '2');
    const request = await f.send('让助手missing回答', 'missing');
    expect((await f.pending())?.status).toBe('awaiting_name');
    expect((await f.send('2', 'name')).to).toEqual(['user']);
    expect((await f.pending())?.status).toBe('awaiting_confirmation');
    expect(model.turns).toHaveLength(0);
    const delivery = await f.send('是的', 'confirmed');
    expect(delivery.to).toEqual(['number-two']);
    expect(delivery.model_text).toBe(request.text);
    await f.settled(delivery.run_id!);
  });

  it.each(['Lin', 'lin'])('does not redirect a disappeared Lin to the remaining %s', async name => {
    const f = await inviteFixture();
    custom('first', 'Lin');
    custom('second', name);
    await f.send('ask LIN to answer my question', 'ask');
    expect((await f.pending())?.candidates.map(row => row.name)).toEqual(['Lin', name]);
    fs.rmSync(path.join(dir, UID, 'cloud/agents/first'), { recursive: true });
    expect((await f.send('Lin', 'choice')).to).toEqual(['user']);
    expect(await f.roster()).not.toContain('second');
    expect(model.turns).toHaveLength(0);
  });

  it('rejects a previously unique exact spelling when another offered assistant acquires it', async () => {
    const f = await inviteFixture();
    custom('first', 'Lin');
    custom('second', 'lin');
    await f.send('ask LIN to reply', 'names');
    custom('second', 'Lin');
    expect((await f.send('Lin', 'choice')).to).toEqual(['user']);
    expect(await f.roster()).not.toContain('first');
    expect(model.turns).toHaveLength(0);
  });

  it('localizes invitation classification failures without exposing ids', async () => {
    const f = await inviteFixture();
    await f.send('let policy reply', 'ask');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    vi.spyOn(bus, 'classifyRecipientRuntimes').mockRejectedValueOnce(new Error('recipient classification unavailable: policy'));
    const result = await f.api.send({ userId: UID, cid, text: 'yes', submit_request_id: 'bad-class' });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('已失效') });
    expect(result.error).not.toContain('policy');
  });

  it('waits without enrollment, confirms once under concurrent replay, and returns ordinary work to the owner', async () => {
    const f = await inviteFixture();
    custom('a1b2c3d4e5f6', '2');
    const request = '你让助手2给我回答';
    const [ask, replay] = await Promise.all([f.send(request, 'ask'), f.send(request, 'ask')]);
    expect(replay.id).toBe(ask.id);
    expect(ask.to).toEqual(['user']);
    const invite = await f.pending();
    expect(invite).toMatchObject({ status: 'awaiting_confirmation', candidates: [{ agentId: 'a1b2c3d4e5f6', name: '2' }],
      ownerId: 'owner', spaceId: null, sourceMessageId: ask.id, sourceRunId: ask.run_id, originalText: request });
    expect(await f.read(ask.run_id!)).toMatchObject({ status: 'blocked',
      actors: [{ agent_id: 'owner', terminal: 'blocked', reason: 'waiting_user', dispatched: [] }],
      summary: { missing: [{ agent_id: 'owner', reason: 'waiting_user' }] } });
    expect(await f.roster()).not.toContain('a1b2c3d4e5f6');
    expect(model.turns).toHaveLength(0);
    const before = await f.messages();
    expect(before).toHaveLength(2);
    expect(before[1].text).toContain('助手「2」');
    expect(before[1].text).not.toContain('a1b2c3d4e5f6');
    const [one, two] = await Promise.all([f.send('确认', 'confirm'), f.send('确认', 'confirm')]);
    expect(one.id).toBe(two.id);
    expect(one.to).toEqual(['a1b2c3d4e5f6']);
    expect(one.text).toBe('确认');
    expect(one.model_text).toBe(request);
    const run = await f.settled(one.run_id!);
    const snapshot = { member_agent_ids: one.to, mention_agent_ids: one.to, direct_delivery: true, personal_bot_owner_id: 'owner' };
    expect(one.member_snapshot).toMatchObject(snapshot);
    expect(run.input_snapshot).toMatchObject({ ...snapshot, submitted_text: request });
    expect(run.status).toBe('completed');
    expect(run.actors[0].dispatched).toHaveLength(1);
    expect((await f.read(ask.run_id!))?.status).toBe('stopped');
    expect(await f.pending()).toBeUndefined();
    expect((await f.state.readState(UID, cid)).personal_responder).toBeUndefined();
    expect((await f.send('确认', 'confirm')).id).toBe(one.id);
    expect(model.turns).toHaveLength(1);
    expect(model.turns[0].message).toContain(request);
    expect(model.turns[0].extraTools?.some(tool => tool.name === 'list_collaboration_candidates')).toBeFalsy();
    model.reply = '@a1b2c3d4e5f6 is available to invite.';
    const next = await f.send('他的名字叫2', 'unrelated');
    expect(next.to).toEqual(['owner']);
    expect(next.member_snapshot?.member_agent_ids).toEqual(['owner']);
    expect((await f.settled(next.run_id!)).status).toBe('completed');
    expect(await f.pending()).toBeUndefined();
    const { readSlice } = await import('../../../../src/main/features/group_chat/visibility');
    expect((await readSlice(UID, cid, 'a1b2c3d4e5f6')).some(row => row.run_id === next.run_id)).toBe(false);
  }, 15000);

  it('clarifies a missing exact name against the same request without extending its lifetime', async () => {
    const f = await inviteFixture();
    custom('number-two', '2');
    custom('almost', '22');
    const first = await f.send('叫小二来回答这个问题', 'miss');
    const waiting = await f.pending();
    expect(waiting).toMatchObject({ status: 'awaiting_name', candidates: [] });
    expect((await f.messages()).at(-1)?.text).toContain('@');
    const clarified = await f.send('他的名字叫2', 'clarify');
    expect(clarified.run_id).toBe(first.run_id);
    expect(await f.pending()).toMatchObject({ inviteId: waiting!.inviteId, originalText: first.text, rawQuery: '2',
      status: 'awaiting_confirmation', expiresAt: waiting!.expiresAt, candidates: [{ agentId: 'number-two', name: '2' }] });
    expect(model.turns).toHaveLength(0);
    const reply = await f.send('yes', 'answer');
    expect(reply.to).toEqual(['number-two']);
    expect((await f.settled(reply.run_id!)).submitted_text).toBe(first.text);
  });

  it('resumes a preparing request after Run creation without changing its original candidates or deadline', async () => {
    const f = await inviteFixture();
    const bus = await import('../../../../src/main/features/group_chat/bus');
    custom('first', 'Lin');
    bus._setEnqueueAdmissionGateForTest(async () => { throw new Error('before first user append'); });
    try {
      expect(await f.api.send({ userId: UID, cid, text: 'ask Lin to reply', submit_request_id: 'begin' })).toMatchObject({ ok: false });
    } finally { bus._setEnqueueAdmissionGateForTest(null); }
    const frozen = await f.api._readSubmitClaim(UID, cid, 'begin');
    expect(frozen?.invite?.update.next?.candidates).toEqual([{ agentId: 'first', name: 'Lin' }]);
    expect((await f.read(frozen!.run_id))?.input_snapshot.collaboration_invite).toEqual(frozen!.invite!.origin);
    custom('other', 'Lin');
    await f.send('ask Lin to reply', 'begin');
    expect(await f.pending()).toEqual(frozen!.invite!.update.next);
    expect(await f.messages()).toHaveLength(2);
  });

  it.each(['ask', 'cancel', 'clarify'] as const)('repairs interrupted %s after the user row and before state', async stage => {
    const f = await inviteFixture();
    const initial = '让助手missing回答';
    if (stage !== 'ask') await f.send(initial, 'ask');
    const text = stage === 'ask' ? initial : stage === 'clarify' ? '他叫policy' : '取消';
    await interruptUserAppend(stage);
    expect(await f.api.send({ userId: UID, cid, text, submit_request_id: stage })).toMatchObject({ ok: false, error: 'after durable row' });
    const frozen = (await f.api._readSubmitClaim(UID, cid, stage))!;
    expect(frozen.state).toBe('preparing');
    const msg = await f.send(text, stage);
    expect(await f.pending()).toEqual(frozen.invite!.update.next);
    expect((await f.read(msg.run_id!))?.actors[0].reason).toBe(stage === 'cancel' ? 'invite_cancelled' : 'waiting_user');
    expect((await f.messages()).filter(row => row.id === 'notice_' + msg.id)).toHaveLength(1);
    expect(model.turns).toHaveLength(0);
  });

  it.each(['before', 'after', 'removed'] as const)('recovers enrollment once across %s membership interruption', async stage => {
    const f = await inviteFixture();
    const claims = await import('../../../../src/main/features/group_chat/submit-claims');
    await f.send('让policy回答', 'request');
    const write = claims._writeSubmitClaim;
    const spy = vi.spyOn(claims, '_writeSubmitClaim').mockImplementation(async (...args) => {
      const membership = args[3].invite?.membership;
      if (membership && membership.complete && stage !== 'before') throw new Error('after admission');
      await write(...args);
      if (membership && stage === 'before') throw new Error('before admission');
    });
    const input = { userId: UID, cid, text: 'yes', submit_request_id: 'interrupted-member' };
    try { expect(await f.api.send(input)).toMatchObject({ ok: false }); } finally { spy.mockRestore(); }
    expect((await f.roster()).includes('policy')).toBe(stage !== 'before');
    if (stage === 'removed') {
      const { conversationLayout } = await import('../../../../src/main/util/project-layout');
      const file = conversationLayout(UID, cid).membersFile;
      const roster = await f.state.readMembers(UID, cid);
      fs.writeFileSync(file, JSON.stringify({ ...roster, actors: roster.actors.filter(row => row.id !== 'policy') }));
      expect(await f.api.send(input)).toMatchObject({ ok: false });
      expect(await f.roster()).not.toContain('policy');
      return;
    }
    const sent = await f.send(input.text, input.submit_request_id);
    expect(sent.to).toEqual(['policy']);
    await f.settled(sent.run_id!);
    expect((await f.roster()).filter(id => id === 'policy')).toHaveLength(1);
    expect(model.turns).toHaveLength(1);
  });

  it('resumes only the original confirmation after consumption and a restart before user append', async () => {
    const f = await inviteFixture();
    const ask = await f.send('let policy reply', 'ask');
    const storage = await import('../../../../src/main/storage');
    const append = vi.spyOn(storage, 'appendJsonlByIdIdempotent').mockRejectedValueOnce(new Error('lost writer'));
    try {
      expect(await f.api.send({ userId: UID, cid, text: 'yes', submit_request_id: 'claim' })).toMatchObject({ ok: false });
    } finally { append.mockRestore(); }
    const claim = (await f.api._readSubmitClaim(UID, cid, 'claim'))!;
    expect((await f.read(ask.run_id!))?.invite_consumption).toEqual({ submitRequestId: 'claim', deliveryRunId: claim.run_id });
    expect(await bootRecovery()).toMatchObject({ closedActors: 0, scannedRuns: 2 });
    expect(await f.api.send({ userId: UID, cid, text: 'yes', submit_request_id: 'other' })).toMatchObject({ ok: false });
    expect((await f.send('yes', 'claim')).run_id).toBe(claim.run_id);
    await f.settled(claim.run_id);
    expect(model.turns).toHaveLength(1);
  });

  it('repairs a consumed confirmation after append and prevents clarification from reviving it', async () => {
    const f = await inviteFixture();
    custom('second', '2');
    const history = await f.send('PRIVATE_RECOVERY_CONTEXT', 'prior');
    await f.settled(history.run_id!);
    const ask = await f.send('让policy回答', 'ask');
    await interruptUserAppend('confirm');
    const input = { userId: UID, cid, text: '是的', submit_request_id: 'confirm' };
    expect(await f.api.send(input)).toMatchObject({ ok: false, error: 'after durable row' });
    expect((await f.pending())?.sourceRunId).toBe(ask.run_id);
    expect(await bootRecovery()).toMatchObject({ closedActors: 0, scannedRuns: 3 });
    expect(await f.api.send({ ...input, text: '他的名字叫2', submit_request_id: 'stale' })).toMatchObject({ ok: false });
    const confirmation = await f.send(input.text, input.submit_request_id);
    expect(await f.pending()).toBeUndefined();
    expect(await f.read(ask.run_id!)).toMatchObject({ status: 'stopped',
      invite_consumption: { submitRequestId: 'confirm', deliveryRunId: confirmation.run_id } });
    expect((await f.settled(confirmation.run_id!)).actors[0].dispatched).toHaveLength(1);
    expect(JSON.stringify(model.turns.at(-1))).not.toContain('PRIVATE_RECOVERY_CONTEXT');
    expect((await f.send(input.text, input.submit_request_id)).id).toBe(confirmation.id);
    for (const [text, key] of [['他的名字叫2', 'later'], ['是的', 'later-yes']]) {
      const ordinary = await f.send(text, key);
      expect(ordinary.to).toEqual(['owner']);
      await f.settled(ordinary.run_id!);
    }
    expect(await f.roster()).not.toContain('second');
    expect((await f.messages()).filter(row => row.from === 'user' && row.to.includes('policy'))).toHaveLength(1);
  }, 20000);

  it('retains the personal permission guard across recovery through the visibility write', async () => {
    const f = await inviteFixture();
    await f.send('let policy reply', 'ask');
    const key = 'revoke';
    await interruptUserAppend(key);
    const input = { userId: UID, cid, text: 'confirm', submit_request_id: key };
    expect(await f.api.send(input)).toMatchObject({ ok: false, error: 'after durable row' });
    const storage = await import('../../../../src/main/storage');
    const append = storage.appendJsonlByIdIdempotent;
    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    const target = conversationLayout(UID, cid).visibilityFile('policy');
    const disable = (await import('../../../../src/main/features/component_enabled')).setAgentEnabled;
    let revoked = false;
    vi.spyOn(storage, 'appendJsonlByIdIdempotent').mockImplementation(async (...args) => {
      if (args[0] === target) {
        await disable(UID, 'policy', false);
        revoked = true;
      }
      return append(...args);
    });
    const replay = await f.api.send(input);
    expect(revoked).toBe(true);
    expect(replay.ok).toBe(false);
    expect(replay.error).not.toContain('policy');
    const claim = await f.api._readSubmitClaim(UID, cid, key);
    expect(claim?.state).not.toBe('accepted');
    expect((await f.read(claim!.run_id))?.actors[0].dispatched).toEqual([]);
    expect(await (await import('../../../../src/main/features/group_chat/visibility')).readSlice(UID, cid, 'policy')).toEqual([]);
    expect(model.turns).toHaveLength(0);
  });

  it.each(['visible', 'deleted', 'internal'] as const)('binds bare consent to the latest visible question after a %s reply', async kind => {
    const f = await inviteFixture();
    const ask = await f.send('let policy reply', 'ask');
    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    await (await import('../../../../src/main/storage')).appendJsonl(conversationLayout(UID, cid).messageFile, {
      id: 'other-question', from: 'owner', to: kind === 'internal' ? ['commander'] : ['user'],
      text: 'Should I continue the earlier task?', ts: new Date().toISOString(),
      ...(kind === 'deleted' ? { deleted_by_user: true } : {}),
    });
    const answer = await f.send('yes', 'answer');
    expect(answer.to).toEqual([kind === 'visible' ? 'owner' : 'policy']);
    expect((await f.read(ask.run_id!))?.actors[0].reason).toBe(kind === 'visible' ? 'invite_superseded' : 'invite_confirmed');
    expect(await f.pending()).toBeUndefined();
    await f.settled(answer.run_id!);
    if (kind === 'visible') expect(await f.roster()).not.toContain('policy');
  });

  it('rejects a confirmation if another visible question arrives during enqueue admission', async () => {
    const f = await inviteFixture();
    await f.send('let policy reply', 'ask');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    bus._setEnqueueAdmissionGateForTest(async () => {
      await (await import('../../../../src/main/storage')).appendJsonl(conversationLayout(UID, cid).messageFile, {
        id: 'late-question', from: 'owner', to: ['user'], text: 'Continue?', ts: new Date().toISOString(),
      });
    });
    try {
      expect(await f.api.send({ userId: UID, cid, text: 'yes', submit_request_id: 'late' })).toMatchObject({ ok: false });
    } finally { bus._setEnqueueAdmissionGateForTest(null); }
    const claim = (await f.api._readSubmitClaim(UID, cid, 'late'))!;
    expect(await f.read(claim.run_id)).toMatchObject({ status: 'stopped', actors: [{ terminal: 'stopped', dispatched: [] }] });
    expect((await f.messages()).some(row => row.id === claim.message_id)).toBe(false);
    expect(model.turns).toHaveLength(0);
  });

  it('fails closed if scoped Stop wins between validation and consumption', async () => {
    const f = await inviteFixture();
    const ask = await f.send('let policy reply', 'ask');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const { persistScopedStop } = await import('../../../../src/main/features/group_chat/run-stop');
    bus._setEnqueueAdmissionGateForTest(async () => {
      await persistScopedStop(UID, cid, { runId: ask.run_id!, agentIds: [] }, false);
    });
    try {
      expect(await f.api.send({ userId: UID, cid, text: 'yes', submit_request_id: 'race' })).toMatchObject({ ok: false });
    } finally { bus._setEnqueueAdmissionGateForTest(null); }
    expect((await f.read(ask.run_id!))?.actors[0].reason).toBe('user_stopped');
    const claim = (await f.api._readSubmitClaim(UID, cid, 'race'))!;
    expect(await f.read(claim.run_id)).toMatchObject({ status: 'stopped', actors: [{ terminal: 'stopped', dispatched: [] }] });
    expect((await f.store.listAssistantRunActivityStrict(UID, 'policy')).activeTaskIds).toEqual([]);
    expect(await bootRecovery()).toMatchObject({ closedActors: 0 });
    expect(await f.api.retryRun({ userId: UID, cid, runId: claim.run_id, agentIds: ['policy'], requestId: 'orphan' }))
      .toMatchObject({ ok: false });
    expect(await f.messages()).toHaveLength(2);
    expect(model.turns).toHaveLength(0);
  });

  it('checks expiry after waiting for the final append lock', async () => {
    const f = await inviteFixture();
    await f.send('let policy reply', 'ask');
    const expires = Date.parse((await f.pending())!.expiresAt);
    const storage = await import('../../../../src/main/storage');
    const append = storage.appendJsonlByIdIdempotent;
    let reached = false;
    vi.spyOn(storage, 'appendJsonlByIdIdempotent').mockImplementation(async (...args) => {
      const authorize = args[4];
      if (authorize) args[4] = async () => {
        const fence = await authorize();
        reached = true;
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(expires);
        return fence;
      };
      return append(...args);
    });
    expect(await f.api.send({ userId: UID, cid, text: 'yes', submit_request_id: 'expired' })).toMatchObject({ ok: false });
    expect(reached).toBe(true);
    const claim = (await f.api._readSubmitClaim(UID, cid, 'expired'))!;
    expect(await f.read(claim.run_id)).toMatchObject({ status: 'stopped', actors: [{ terminal: 'stopped', dispatched: [] }] });
    expect((await f.store.listAssistantRunActivityStrict(UID, 'policy')).activeTaskIds).toEqual([]);
    expect(await bootRecovery()).toMatchObject({ closedActors: 0 });
    expect(await f.api.retryRun({ userId: UID, cid, runId: claim.run_id, agentIds: ['policy'], requestId: 'orphan' }))
      .toMatchObject({ ok: false });
    expect(await f.messages()).toHaveLength(2);
    expect(model.turns).toHaveLength(0);
  });

  it.each([true, false])('reconciles terminal evidence without redispatch (boot=%s)', async boot => {
    const f = await inviteFixture();
    await f.send('let policy reply', 'ask');
    await interruptUserAppend('terminal');
    expect(await f.api.send({ userId: UID, cid, text: 'yes', submit_request_id: 'terminal' }))
      .toMatchObject({ ok: false, error: 'after durable row' });
    const claim = (await f.api._readSubmitClaim(UID, cid, 'terminal'))!;
    const turn = claim.dispatch_turn_ids.policy;
    await f.store.recordRunDispatch(UID, cid, claim.run_id, 'policy', turn);
    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    const file = conversationLayout(UID, cid).messageFile;
    await (await import('../../../../src/main/storage')).appendJsonl(file, {
      id: 'done', from: 'policy', to: ['user'], text: 'Already done', ts: new Date().toISOString(),
      run_id: claim.run_id, turn_id: turn, turn_end: true, terminal_status: 'completed',
    });
    if (boot) {
      await bootRecovery();
      expect((await f.read(claim.run_id))?.actors[0].terminal).toBe('done');
    }
    await f.send('yes', 'terminal');
    const run = await f.settled(claim.run_id);
    expect(run.status).toBe('completed');
    expect(run.actors[0]).toMatchObject({ terminal: 'done', dispatched: [turn] });
    expect(model.turns).toHaveLength(0);
  });

  it('recovers the confirmed invite form with only its answer file after an interrupted append', async () => {
    const f = await inviteFixture();
    const folder = (await import('../../../../src/main/paths')).chatAttachmentDir(UID, cid);
    fs.mkdirSync(folder, { recursive: true });
    const selected = path.join(folder, 'answer.txt');
    fs.writeFileSync(selected, 'Approved');
    fs.writeFileSync(path.join(folder, 'private.xlsx'), 'secret');
    model.reply = '<agent-input-form>\n{"fields":[{"id":"proof","label":"Evidence","type":"file","required":true}]}\n</agent-input-form>';
    await f.send('let policy reply', 'ask');
    const original = await f.send('yes', 'confirm');
    expect((await f.settled(original.run_id!)).status).toBe('blocked');
    const source = (await f.messages()).find(row => row.form)!;
    const { submission } = await f.api.markFormSubmittedAndDispatch({
      userId: UID, cid, msgId: source.id, formId: source.form!.form_id, values: { proof: 'answer.txt' },
    });
    const key = submission!.submit_request_id!;
    const input = { userId: UID, cid, submit_request_id: key, text: submission!.text, recipient_agent_id: 'policy',
      attachments: ['answer.txt'] };
    model.reply = 'Checked <agent-result status="success" />';
    await interruptUserAppend(key);
    expect(await f.api.send(input)).toMatchObject({ ok: false, error: 'after durable row' });
    expect((await f.api.send({ ...input, attachments: ['private.xlsx'] })).ok).toBe(false);
    const sent = await f.api.send(input);
    expect(sent.ok, sent.error).toBe(true);
    expect((await f.settled(original.run_id!)).status).toBe('completed');
    expect(model.turns).toHaveLength(2);
    expect(model.turns[1]).toMatchObject({ message: expect.stringContaining(input.text),
      isolateConversationAttachments: true, readOnlyExtraRoots: expect.arrayContaining([selected]) });
    expect(JSON.stringify(model.turns[1])).not.toContain('private.xlsx');
  });

  it.each([false, true])('recovers only the active form dispatch after its terminal row outlives the actor write (boot=%s)', async boot => {
    const f = await inviteFixture();
    const { reconcileDirectTerminal } = await import('../../../../src/main/features/group_chat/dispatch-recovery');
    model.reply = '<agent-input-form>\n{"fields":[{"id":"answer","label":"Answer","type":"text","required":true}]}\n</agent-input-form>';
    const original = await f.send('Ask for a decision', 'original', { mention_agent_ids: ['policy'] });
    const runId = original.run_id!;
    await vi.waitFor(async () => expect((await f.read(runId))?.status).toBe('blocked'));
    const source = (await f.messages()).find(row => row.form)!;
    const { submission } = await f.api.markFormSubmittedAndDispatch({
      userId: UID, cid, msgId: source.id, formId: source.form!.form_id, values: { answer: 'approved' },
    });
    const key = submission!.submit_request_id;
    const input = { userId: UID, cid, submit_request_id: key, text: submission!.text, recipient_agent_id: 'policy' };
    await interruptUserAppend(key);
    expect(await f.api.send(input)).toMatchObject({ ok: false, error: 'after durable row' });
    const claim = (await f.api._readSubmitClaim(UID, cid, key))!;
    const turn = claim.dispatch_turn_ids.policy;
    expect(turn).toMatch(/^turn-submit-/);
    const reserved = (await f.read(runId))!;
    expect(reserved.actors[0]).toMatchObject({ terminal: 'pending', retry_operation_id: key });
    expect(await reconcileDirectTerminal(UID, reserved, source)).toBe(false);
    // Reproduce the host writes up to the crash. A real worker resumes its
    // waiting task before emitting a terminal and settling the Run actor.
    const { groupChatTaskBridge } = await import('../../../../src/main/features/cogseed_backend/group-chat-task-bridge');
    const resume = { userId: UID, conversationId: cid, runId, sourceMessageId: claim.message_id, resumeWaiting: true };
    const root = await groupChatTaskBridge.startRun(resume);
    expect(root?.status).toBe('running');
    const dispatched = await f.store.recordRunDispatch(UID, cid, runId, 'policy', turn);
    expect(await reconcileDirectTerminal(UID, dispatched!, source)).toBe(false);
    const worker = await groupChatTaskBridge.startTurn({ ...resume, actorId: 'policy', actorKind: 'agent',
      turnId: turn, parentTaskId: root!.taskId });
    expect(worker?.status).toBe('running');
    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    await (await import('../../../../src/main/storage')).appendJsonl(conversationLayout(UID, cid).messageFile, {
      id: 'answered', from: 'policy', to: ['user'], text: 'Checked', ts: new Date().toISOString(),
      run_id: runId, turn_id: turn, turn_end: true, terminal_status: 'completed',
    });
    await groupChatTaskBridge.finishTask({ userId: UID, taskId: worker!.taskId, status: 'completed', messageId: 'answered' });
    await (await import('../../../../src/main/features/group_chat/bus')).dropConv(UID, cid);
    if (boot) {
      expect(await bootRecovery()).toMatchObject({ closedActors: 0 });
      expect((await f.read(runId))?.actors[0].terminal).toBe('done');
    }
    expect(await f.api.send(input)).toMatchObject({ ok: true, accepted: true });
    expect((await f.read(runId))?.actors[0]).toMatchObject({ terminal: 'done', dispatched: [source.turn_id, turn] });
    expect((await f.settled(runId)).status).toBe('completed');
    expect(model.turns).toHaveLength(1);
  });

  it.each(['invite', 'invite-revoked', 'direct', 'direct-revoked'])('keeps failed-bubble %s bound to the original personal Run and its access', async mode => {
    const f = await inviteFixture();
    const spaces = await import('../../../../src/main/features/spaces');
    const chats = await import('../../../../src/main/features/chats');
    const space = await spaces.createSpace(UID, { name: 'Retry', extra_agents: ['owner', 'policy'] });
    if (!space.ok) throw new Error('fixture space unavailable');
    await chats.updateConversation(UID, cid, { space_id: space.space.space_id });
    const direct = mode.startsWith('direct');
    const request = direct ? 'Review this specific original request' : 'let policy reply';
    if (!direct) await f.send(request, 'ask');
    model.reply = '';
    const sent = direct ? await f.send(request, 'fail', { mention_agent_ids: ['policy'] })
      : await f.send('confirm', 'fail');
    expect(!!(await f.read(sent.run_id!))?.input_snapshot.collaboration_invite).toBe(!direct);
    await f.settled(sent.run_id!);
    const failed = (await f.messages()).find(row => row.run_id === sent.run_id && row.from === 'policy' && row.failure_kind);
    expect(failed).toBeDefined();
    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    const file = conversationLayout(UID, cid).messageFile;
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    rows.splice(rows.findIndex(row => row.id === failed!.id), 0, { id: 'other-request', ts: new Date().toISOString(),
      from: 'user', to: ['owner'], text: 'UNRELATED_PRIVATE_USER_NOTE' });
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    if (mode.endsWith('revoked')) await spaces.removeSpaceResource(UID, space.space.space_id, 'agent', 'policy');
    model.reply = 'Answer <agent-result status="success" />';
    const input = { userId: UID, cid, failedMessageId: failed!.id, visibleText: 'Retry', requestId: 'retry-bubble' };
    const retry = await f.api.retryFailedTurn(input);
    if (mode.endsWith('revoked')) {
      expect(retry.ok).toBe(false);
      expect(model.turns).toHaveLength(1);
      return;
    }
    expect(retry.ok, retry.error).toBe(true);
    expect(retry.msg).toMatchObject({ run_id: sent.run_id, to: ['policy'], model_text: request });
    await f.settled(sent.run_id!);
    expect((await f.api.retryFailedTurn(input)).msg?.id).toBe(retry.msg!.id);
    expect(model.turns).toHaveLength(2);
    expect(model.turns[1].message).toContain(request);
    expect(JSON.stringify(model.turns[1])).not.toMatch(/UNRELATED_PRIVATE_USER_NOTE|group-context-summary/);
  }, 15000);

  it('repairs an ordinary supersession after state committed but source settlement failed', async () => {
    const f = await inviteFixture();
    const ask = await f.send('let policy reply', 'ask');
    const storage = await import('../../../../src/main/storage');
    const write = storage.writeJson;
    const file = f.store.runFileOf(UID, cid, ask.run_id!);
    const spy = vi.spyOn(storage, 'writeJson').mockImplementation(async (...args) => {
      if (args[0] === file) throw new Error('source unavailable');
      await write(...args);
    });
    const input = { userId: UID, cid, text: 'What is the weather today?', submit_request_id: 'ordinary' };
    try {
      expect(await f.api.send(input)).toMatchObject({ ok: false });
      expect(await f.pending()).toBeUndefined();
      expect((await f.read(ask.run_id!))?.actors[0].reason).toBe('waiting_user');
      expect(await f.api._readSubmitClaim(UID, cid, 'ordinary')).toMatchObject({
        state: 'message_persisted', retired_invite: { sourceRunId: ask.run_id },
      });
      expect(model.turns).toHaveLength(0);
    } finally { spy.mockRestore(); }
    const sent = await f.send(input.text, 'ordinary');
    await f.settled(sent.run_id!);
    expect((await f.read(ask.run_id!))?.actors[0].reason).toBe('invite_superseded');
    expect((await f.send(input.text, 'ordinary')).id).toBe(sent.id);
    expect((await f.api._readSubmitClaim(UID, cid, 'ordinary'))?.retired_invite).toBeUndefined();
    expect((await f.messages()).filter(row => row.action_request_id === 'ordinary')).toHaveLength(1);
    expect(model.turns).toHaveLength(1);
  });

  it('leaves a failed source settlement recoverable without appending a delivery', async () => {
    const f = await inviteFixture();
    const ask = await f.send('let policy reply', 'ask');
    const storage = await import('../../../../src/main/storage');
    const write = storage.writeJson;
    const file = f.store.runFileOf(UID, cid, ask.run_id!);
    const spy = vi.spyOn(storage, 'writeJson').mockImplementation(async (...args) => {
      if (args[0] === file) throw new Error('failed settlement');
      await write(...args);
    });
    try {
      expect(await f.api.send({ userId: UID, cid, text: 'yes', submit_request_id: 'repair' })).toMatchObject({ ok: false });
    } finally { spy.mockRestore(); }
    expect((await f.api._readSubmitClaim(UID, cid, 'repair'))?.state).toBe('preparing');
    expect(await f.messages()).toHaveLength(2);
    expect((await f.read(ask.run_id!))?.actors[0].reason).toBe('waiting_user');
    expect(await bootRecovery()).toMatchObject({ closedActors: 0, scannedRuns: 2 });
    const sent = await f.send('yes', 'repair');
    await f.settled(sent.run_id!);
    expect(model.turns).toHaveLength(1);
  });

  it('recovers the same prompt after a missing host append and a consumed confirmation after a lost receipt', async () => {
    const f = await inviteFixture();
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const ask = { userId: UID, cid, text: '让policy回答', submit_request_id: 'lost-notice' };
    let appends = 0;
    bus._setEnqueueAdmissionGateForTest(async () => {
      if (++appends === 2) throw new Error('interrupted host append');
    });
    try {
      expect(await f.api.send(ask)).toMatchObject({ ok: false });
    } finally {
      bus._setEnqueueAdmissionGateForTest(null);
    }
    expect(await f.messages()).toHaveLength(1);
    const original = await f.send(ask.text, ask.submit_request_id);
    expect(await f.messages()).toMatchObject([{ id: original.id }, { id: 'notice_' + original.id }]);
    expect(model.turns).toHaveLength(0);
    const confirm = { userId: UID, cid, text: '确认', submit_request_id: 'lost-receipt' };
    f.api._setSubmitPersistenceHooksForTest({ afterMessageAppend() {
      throw Object.assign(new Error('lost receipt'), { code: 'TEST_CRASH_AFTER_MESSAGE_APPEND' });
    } });
    try {
      expect(await f.api.send(confirm)).toMatchObject({ ok: false, error: 'lost receipt' });
    } finally {
      f.api._setSubmitPersistenceHooksForTest(null);
    }
    expect(await f.pending()).toBeUndefined();
    const recovered = await f.send(confirm.text, confirm.submit_request_id);
    expect(recovered.to).toEqual(['policy']);
    expect((await f.settled(recovered.run_id!)).status).toBe('completed');
    expect(model.turns).toHaveLength(1);
    expect((await f.messages()).filter(row => row.action_request_id === confirm.submit_request_id)).toHaveLength(1);
  });

  it('allows at most one use of the same invitation across different request ids', async () => {
    const f = await inviteFixture();
    await f.send('请policy回复', 'request');
    const replies = await Promise.all(['one', 'two'].map(submit_request_id =>
      f.api.send({ userId: UID, cid, text: '确认', submit_request_id })));
    const deliveries = replies.filter(r => r.msg?.to.includes('policy'));
    expect(deliveries).toHaveLength(1);
    const sent = deliveries[0].msg!;
    expect((await f.settled(sent.run_id!)).actors[0].dispatched).toHaveLength(1);
    expect((await f.messages()).filter(row => row.from === 'user' && row.to.includes('policy'))).toHaveLength(1);
    expect(await f.pending()).toBeUndefined();
  });

  it('never repairs an interrupted prompt after the invitation has expired', async () => {
    const f = await inviteFixture();
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const ask = { userId: UID, cid, text: '让policy回答', submit_request_id: 'expired-notice' };
    let appends = 0;
    bus._setEnqueueAdmissionGateForTest(async () => {
      if (++appends === 2) throw new Error('interrupted host append');
    });
    try {
      expect((await f.api.send(ask)).ok).toBe(false);
    } finally {
      bus._setEnqueueAdmissionGateForTest(null);
    }
    const pending = await f.pending();
    const activity = () => f.store.listAssistantRunActivityStrict(UID, 'owner');
    const waitingId = 'run:' + cid + ':' + pending!.sourceRunId;
    expect((await activity()).waitingTaskIds).toContain(waitingId);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse(pending!.expiresAt));
    expect(await activity()).toMatchObject({ activeTaskIds: [], waitingTaskIds: [] });
    expect(await f.api.send(ask)).toMatchObject({ ok: false, error: expect.stringContaining('已失效') });
    expect(await f.pending()).toBeUndefined();
    expect(await f.messages()).toHaveLength(1);
    expect(model.turns).toHaveLength(0);
  });

  it('prefers an exact name to its stripped alias, cancels once and ignores later clarification', async () => {
    const f = await inviteFixture();
    custom('literal', '助手2');
    custom('other', '2');
    const ask = await f.send('让助手2回答', 'ask');
    expect((await f.pending())?.candidates).toEqual([{ agentId: 'literal', name: '助手2' }]);
    const cancel = await f.send('取消', 'cancel');
    expect((await f.send('取消', 'cancel')).id).toBe(cancel.id);
    expect(await f.pending()).toBeUndefined();
    expect((await f.read(ask.run_id!))?.status).toBe('stopped');
    expect((await f.messages()).at(-1)?.text).toContain('已取消');
    expect(await f.roster()).not.toContain('literal');
    expect(model.turns).toHaveLength(0);
    expect((await f.send('他的名字叫2', 'late')).to).toEqual(['owner']);
    expect(await f.pending()).toBeUndefined();
  });

  it('keeps an existing responder intact when a one-off reply from the same agent hands back', async () => {
    const f = await inviteFixture();
    const takeover = await f.send('接下来让policy接管对话', 'takeover', {
      member_agent_ids: ['policy'], mention_agent_ids: ['policy'],
    });
    await f.settled(takeover.run_id!);
    const before = (await f.state.readState(UID, cid)).personal_responder;
    expect(before?.agentId).toBe('policy');
    await f.send('让policy回答', 'invite');
    model.reply = 'One-off answer.\n<handback />';
    const answer = await f.send('好', 'once');
    expect((await f.settled(answer.run_id!)).status).toBe('completed');
    expect((await f.state.readState(UID, cid)).personal_responder).toEqual(before);
    model.reply = 'Back with the owner.';
    const reset = await f.send('结束接管', 'back');
    expect(reset.to).toEqual(['owner']);
    await f.settled(reset.run_id!);
    expect((await f.state.readState(UID, cid)).personal_responder).toBeUndefined();
  });

  it('requires selection among homonyms and retains the offered identity by index', async () => {
    const f = await inviteFixture();
    custom('first-choice', '林', 'Accounting');
    custom('second-choice', '林', 'Writing');
    await f.send('请「林」回复一下', 'choose');
    expect(await f.pending()).toMatchObject({ status: 'awaiting_selection', candidates: [{ agentId: 'first-choice', name: '林' }, { agentId: 'second-choice', name: '林' }] });
    const prompt = (await f.messages()).at(-1)!.text;
    expect(prompt).toContain('Accounting');
    expect(prompt).toContain('Writing');
    expect(prompt).not.toMatch(/first-choice|second-choice/);
    await f.send('好', 'ambiguous');
    expect(model.turns).toHaveLength(0);
    custom('a-new-earlier-id', '林');
    const selected = await f.send('2', 'chosen');
    expect(selected.to).toEqual(['second-choice']);
    expect((await f.settled(selected.run_id!)).status).toBe('completed');
    expect(await f.roster()).not.toContain('first-choice');
  });

  it('accepts an unambiguous candidate spelling and never grants a replacement the same slot', async () => {
    const f = await inviteFixture();
    custom('lower', 'lin');
    custom('upper', 'Lin');
    await f.send('let LIN reply', 'choose');
    expect((await f.pending())?.status).toBe('awaiting_selection');
    const selected = await f.send('Lin', 'by-name');
    expect(selected.to).toEqual(['upper']);
    await f.settled(selected.run_id!);
    await f.send('let LIN reply', 'choose-again');
    custom('lower', 'renamed');
    custom('replacement', 'lin');
    await f.send('1', 'stale-choice');
    expect(await f.pending()).toBeUndefined();
    expect(model.turns).toHaveLength(1);
    expect(await f.roster()).not.toContain('replacement');
  });

  it.each(['before', 'after'] as const)('refuses disablement %s the prompt and never shares a slice', async when => {
    const f = await inviteFixture();
    const { setAgentEnabled } = await import('../../../../src/main/features/component_enabled');
    if (when === 'before') await setAgentEnabled(UID, 'policy', false);
    const first = await f.send('ask assistant policy to answer', 'ask');
    if (when === 'after') {
      await setAgentEnabled(UID, 'policy', false);
      await f.send('confirm', 'revoked');
    }
    expect(await f.pending()).toBeUndefined();
    expect((await f.messages()).at(-1)?.text).toContain('停用');
    expect((await f.read(first.run_id!))?.status).toBe('blocked');
    expect(model.turns).toHaveLength(0);
    expect(await f.roster()).not.toContain('policy');
    expect(await (await import('../../../../src/main/features/group_chat/visibility')).readSlice(UID, cid, 'policy')).toEqual([]);
  });

  it('invalidates an invite across a space round-trip and explains outside-space restrictions', async () => {
    const f = await inviteFixture();
    const spaces = await import('../../../../src/main/features/spaces');
    const chats = await import('../../../../src/main/features/chats');
    const space = await spaces.createSpace(UID, { name: 'Restricted', extra_agents: ['owner'] });
    if (!space.ok) throw new Error('fixture space unavailable');
    const original = await f.send('让policy回答', 'invite');
    await chats.updateConversation(UID, cid, { space_id: space.space.space_id });
    expect(await f.pending()).toBeUndefined();
    expect((await f.read(original.run_id!))?.status).toBe('stopped');
    await f.send('让policy回答', 'out');
    expect((await f.messages()).at(-1)?.text).toContain('不在当前空间');
    expect(await f.pending()).toBeUndefined();
    await chats.updateConversation(UID, cid, { space_id: undefined });
    expect((await f.send('确认', 'stale')).to).toEqual(['owner']);
    expect(await f.roster()).not.toContain('policy');
  });

  it('denies revoked creator permissions even with the same name and owner', async () => {
    const f = await inviteFixture();
    const first = await f.send('let policy reply', 'invite');
    const spec = path.join(dir, UID, 'cloud/agents/policy/agent.json');
    fs.writeFileSync(spec, JSON.stringify({ ...JSON.parse(fs.readFileSync(spec, 'utf8')), creator_binding: {
      schemaVersion: 1, presetId: 'no-longer-granted', version: '1.0.0',
      manifestDigest: 'sha256:' + 'a'.repeat(64), materializationRevision: 'rev',
    } }));
    await f.send('yes', 'confirm');
    expect((await f.messages()).at(-1)?.text).toContain('权限');
    expect(await f.pending()).toBeUndefined();
    expect((await f.read(first.run_id!))?.actors[0].reason).toBe('invite_unavailable');
    expect(await f.roster()).not.toContain('policy');
    expect(model.turns).toHaveLength(0);
  });

  it('rechecks membership after the target leaves the same space', async () => {
    const f = await inviteFixture();
    const spaces = await import('../../../../src/main/features/spaces');
    const chats = await import('../../../../src/main/features/chats');
    const space = await spaces.createSpace(UID, { name: 'Shared', extra_agents: ['owner', 'policy'] });
    if (!space.ok) throw new Error('fixture space unavailable');
    const spaceId = space.space.space_id;
    await chats.updateConversation(UID, cid, { space_id: spaceId });
    await f.send('让policy回答', 'in-space');
    expect(await f.pending()).toMatchObject({ status: 'awaiting_confirmation', spaceId });
    expect((await spaces.removeSpaceResource(UID, spaceId, 'agent', 'policy')).ok).toBe(true);
    await f.send('确认', 'revoked');
    expect((await f.messages()).at(-1)?.text).toContain('不在当前空间');
    expect(await f.pending()).toBeUndefined();
    expect(await f.roster()).not.toContain('policy');
    expect(model.turns).toHaveLength(0);
  });

  it.each(['disabled', 'moved'])('rejects a scope change during the confirmation claim write (%s)', async kind => {
    const f = await inviteFixture();
    const spaces = await import('../../../../src/main/features/spaces');
    const chats = await import('../../../../src/main/features/chats');
    const space = await spaces.createSpace(UID, { name: 'Other', extra_agents: ['owner', 'policy'] });
    if (!space.ok) throw new Error('fixture space unavailable');
    await f.send('让policy回答', 'request');
    let changed = false;
    f.api._setSubmitPersistenceHooksForTest({ async beforeClaimWrite() {
      if (changed) return;
      changed = true;
      if (kind === 'disabled') {
        await (await import('../../../../src/main/features/component_enabled')).setAgentEnabled(UID, 'policy', false);
      } else {
        await chats.updateConversation(UID, cid, { space_id: space.space.space_id });
      }
    } });
    try {
      const confirmation = await f.api.send({ userId: UID, cid, text: '确认', submit_request_id: 'racing' });
      expect(changed).toBe(true);
      expect(confirmation.ok).toBe(false);
      expect(confirmation.error).not.toContain('policy');
      expect(await f.pending()).toBeUndefined();
      expect(await f.roster()).not.toContain('policy');
      expect(await f.store.listRunIds(UID, cid)).toHaveLength(1);
      expect(model.turns).toHaveLength(0);
    } finally {
      f.api._setSubmitPersistenceHooksForTest(null);
    }
  });

  it('rejects malformed state and invalidates the original pending request on an owner change', async () => {
    const f = await inviteFixture();
    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    const chats = await import('../../../../src/main/features/chats');
    const first = await f.send('let policy reply', 'invite');
    const stateFile = conversationLayout(UID, cid).stateFile;
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    for (const bad of [
      { ownerId: 'user' }, { sourceRunId: '../outside' }, { candidateIds: ['owner'] },
      { candidates: [{ agentId: 'owner', name: '2' }] }, { candidates: [{ agentId: 'policy' }] },
      { candidates: [{ agentId: 'policy', name: ' ' }] }, { candidates: [{ agentId: '../policy', name: '2' }] },
      { candidates: [{ agentId: 'policy', name: 'A' }, { agentId: 'policy', name: 'B' }], status: 'awaiting_selection' },
      { candidateIds: ['policy', 'policy'], status: 'awaiting_selection' }, { status: 'awaiting_name' },
      { expiresAt: new Date(Date.now() + 60 * 60_000).toISOString() },
    ]) {
      fs.writeFileSync(stateFile, JSON.stringify({ ...state,
        pending_collaboration_invite: { ...state.pending_collaboration_invite, ...bad } }));
      expect(await f.pending()).toBeUndefined();
    }
    fs.writeFileSync(stateFile, JSON.stringify(state));
    await chats.updateConversation(UID, cid, { personal_bot_agent_id: 'policy' });
    await chats.updateConversation(UID, cid, { personal_bot_agent_id: 'owner' });
    expect(await f.pending()).toBeUndefined();
    expect((await f.read(first.run_id!))?.status).toBe('stopped');
    expect(model.turns).toHaveLength(0);
  });

  it('omits both the discovery tool and the instruction from an effective Creator-bound root', async () => {
    const f = await inviteFixture();
    const agents = await import('../../../../src/main/features/agents');
    const get = agents.getAgentForChatDispatch;
    vi.spyOn(agents, 'getAgentForChatDispatch').mockImplementation(async (...args) => {
      const agent = await get(...args);
      if (agent?.agent_id !== 'owner') return agent;
      return { ...agent, creator_binding: { schemaVersion: 1, presetId: 'creator', version: '1',
        manifestDigest: 'a'.repeat(64), materializationRevision: 'test' } };
    });
    const question = await f.send('Who is available locally?', 'creator-list');
    await f.settled(question.run_id!);
    expect(model.turns).toHaveLength(1);
    expect(model.turns[0].extraTools?.map(tool => tool.name)).not.toContain('list_collaboration_candidates');
    expect(model.turns[0].systemPrompt).not.toContain('list_collaboration_candidates');
    expect(model.turns[0].systemPrompt).toContain('broader availability cannot be verified');
  });

  it('lets an ordinary question supersede a pending invite and uses the read-only root tool', async () => {
    const f = await inviteFixture();
    const list = vi.spyOn(await import('../../../../src/main/features/agents'), 'listChatDispatchableAgentsForUser');
    const first = await f.send('让policy回答', 'invite');
    custom('fedcba987654', '小林', '/private/tmp/secret');
    custom('unlabelled-internal-key', '');
    custom('catalog-key', 'Agent catalog-key', 'Speak to unlabelled-internal-key');
    custom('helper-key', 'Helper', 'For internal use by owner only');
    custom('disabled', '受限');
    await (await import('../../../../src/main/features/component_enabled')).setAgentEnabled(UID, 'disabled', false);
    let content = '';
    model.inspect = async turn => {
      const tool = turn.extraTools?.find(row => row.name === 'list_collaboration_candidates');
      if (tool) content = String((await tool.execute({})).content);
    };
    const question = await f.send('本地协作名单都有什么', 'roster');
    expect(question.to).toEqual(['owner']);
    expect((await f.settled(question.run_id!)).status).toBe('completed');
    expect((await f.read(first.run_id!))?.status).toBe('stopped');
    expect(await f.pending()).toBeUndefined();
    expect(model.turns[0].systemPrompt).toContain('list_collaboration_candidates');
    expect(model.turns[0].systemPrompt).not.toMatch(/\(no agents\)|read_file\(<ROOT>|marketplace\/agents|cloud\/agents/);
    expect(content).not.toMatch(/fedcba987654|private\/tmp|agentId|owner|unlabelled-internal-key|catalog-key/);
    const listing = JSON.parse(content);
    expect(listing.invited).toEqual([]);
    expect(listing.invitable).toContainEqual(expect.objectContaining({ name: '小林', kind: 'native' }));
    expect(listing.invitable).toContainEqual(expect.objectContaining({ name: 'Helper', description: '' }));
    expect(listing.unavailable).toContainEqual(expect.objectContaining({ name: '受限', reasons: ['disabled'], action: 'manage_agent' }));
    const scoped = await f.send('本次可邀请谁', 'with-member', { member_agent_ids: ['policy'] });
    await f.settled(scoped.run_id!);
    expect(JSON.parse(content).invited).toHaveLength(1);
    expect(content).not.toContain('policy');
    expect(list).not.toHaveBeenCalled();
  }, 15000);

  it('does not allow a stale invite or a raw-looking example to enroll the collaborator', async () => {
    const f = await inviteFixture();
    const ask = await f.send('让policy回答', 'invite');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 16 * 60_000);
    expect(await f.pending()).toBeUndefined();
    expect((await f.read(ask.run_id!))?.status).toBe('stopped');
    const stale = await f.send('好', 'expired');
    expect(stale.to).toEqual(['owner']);
    await f.settled(stale.run_id!);
    vi.useRealTimers();
    const quote = await f.send('比如让policy回答', 'example');
    expect(quote.to).toEqual(['owner']);
    expect(await f.pending()).toBeUndefined();
    expect(await f.roster()).not.toContain('policy');
  });

  it.each(['<agent-result status="success" />', 'Cannot answer <agent-result status="failure" />', 'NO_REPLY'])(
    'does not complete a confirmed run without visible success (%s)', async reply => {
    const f = await inviteFixture();
    model.reply = reply;
    await f.send('let policy reply', 'invite');
    const sent = await f.send('好的', 'confirmed');
    const run = await f.settled(sent.run_id!);
    expect(['blocked', 'failed']).toContain(run.status);
    expect(run.summary?.missing).toContainEqual(expect.objectContaining({ agent_id: 'policy' }));
    expect((await f.messages()).some(row => row.text === '(no reply)' || row.text === 'NO_REPLY')).toBe(false);
  });

  it('retires the pending invitation when its waiting Run is stopped, so later replies stay ordinary', async () => {
    const f = await inviteFixture();
    custom('number-two', '2');
    const ask = await f.send('让助手2回答', 'stop-waiting-invite');
    expect(await f.pending()).toMatchObject({ status: 'awaiting_confirmation' });
    expect((await f.read(ask.run_id!))?.status).toBe('blocked');

    // Same durable stop the UI invokes. The source Run is already waiting on
    // the user; Stop must both terminalize it and retire the invitation.
    expect(await f.api.abort(UID, cid, { runId: ask.run_id!, reason: 'user_stopped' })).toEqual({ ok: true });
    expect(await f.pending()).toBeUndefined();
    expect((await f.read(ask.run_id!))?.status).toBe('stopped');

    // A later "确认" is now ordinary owner text, not a stale invitation that
    // rejects and leaves the composer pending.
    const next = await f.send('确认', 'after-stopped-invite');
    expect(next.to).toEqual(['owner']);
    await f.settled(next.run_id!);
    expect(await f.pending()).toBeUndefined();
  });
});

async function runFixture() {
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const run = await store.createRun({ uid: UID, cid, submittedText: 'Reconcile the synthetic expense sheets',
    memberAgentIds: ['owner', 'policy', 'coding'], mentionAgentIds: ['owner', 'policy', 'coding'],
    externalAgentIds: ['coding'], personalBotOwnerId: 'owner',
  });
  return { store, run: run! };
}

describe('personal Bot collaboration closed loop', () => {
  it('accepts named collaborators with one durable root submission and host-derived owner', async () => {
    const facade = await import('../../../../src/main/features/group_chat');
    const input = { userId: UID, cid, text: '核对材料并由报销助手交付', recipient_agent_id: 'owner',
      member_agent_ids: ['policy', 'coding'], mention_agent_ids: ['policy', 'coding'], submit_request_id: 'submit-collab-one' };
    const [first, replay] = await Promise.all([facade.send(input), facade.send(input)]);
    expect(first.ok).toBe(true);
    expect(replay.msg?.id).toBe(first.msg?.id);
    expect(first.msg?.to).toEqual(['policy', 'coding']);
    expect(first.msg?.member_snapshot?.direct_delivery).toBe(true);
    expect(first.msg?.member_snapshot?.personal_bot_root).toBe(true);
    expect(first.msg?.member_snapshot?.personal_bot_owner_id).toBe('owner');
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const ids = await store.listRunIds(UID, cid);
    expect(ids).toHaveLength(1);
    const run = await store.readRun(UID, cid, ids[0]);
    expect(run?.input_snapshot.personal_bot_owner_id).toBe('owner');
    expect(run?.input_snapshot.member_agent_ids).toEqual(['owner', 'policy', 'coding']);
  });

  it('keeps owner metadata out of external actor slices', async () => {
    const { projectMessageForActorSlice } = await import('../../../../src/main/features/group_chat/visibility');
    const projected = projectMessageForActorSlice('coding', { id: 'synthetic', ts: new Date().toISOString(), from: 'user', to: ['commander'], text: 'bounded task',
      member_snapshot: { member_agent_ids: ['owner', 'coding'], personal_bot_owner_id: 'owner', external_agent_ids: ['coding'] },
    });
    expect(projected.member_snapshot).toEqual({ member_agent_ids: ['coding'], external_agent_ids: ['coding'] });
  });

  it('does not count an early owner process reply as final delivery', async () => {
    const { store, run } = await runFixture();
    for (const id of ['owner', 'policy', 'coding']) await store.recordRunActorTerminal(UID, cid, run.run_id, id, { terminal: 'done', messages: 1 });
    const final = await store.finalizeRun(UID, cid, run.run_id);
    expect(final?.status).toBe('blocked');
    expect(final?.summary?.missing).toContainEqual(expect.objectContaining({ agent_id: 'owner', reason: 'owner_final_delivery_missing' }));
    expect(store.retryableRunActorIds(final!)).toEqual(['owner']);
    expect(final?.actors.find(row => row.agent_id === 'owner')?.produced?.messages).toBe(1);
  });

  it('enforces frozen dispatch scope and waits before final owner handoff', async () => {
    const { run, store } = await runFixture();
    const { assertPersonalBotCollaborationDispatch: check } = await import('../../../../src/main/features/personal_bot_collaboration');
    await expect(check(UID, cid, run.run_id, 'uninvited')).rejects.toThrow('outside frozen scope');
    await expect(check(UID, cid, run.run_id, 'coding', true)).rejects.toThrow('primary assistant');
    await expect(check(UID, cid, run.run_id, 'owner', true)).rejects.toThrow('not settled');
    await store.recordRunActorTerminal(UID, cid, run.run_id, 'policy', { terminal: 'done', messages: 1 });
    await store.recordRunActorTerminal(UID, cid, run.run_id, 'coding', { terminal: 'failed', reason: 'unavailable' });
    await expect(check(UID, cid, run.run_id, 'owner', true)).resolves.toBeUndefined();
  });

  it.each([
    { change: 'title', patch: { title: 'Synthetic auto-title' }, allowed: true },
    { change: 'activity', patch: { participant_summary_updated_at: '2026-12-03T10:03:00.000Z' }, allowed: true },
    { change: 'owner', patch: { personal_bot_agent_id: 'policy' }, allowed: false },
  ])('rechecks dispatch safely when the conversation $change changes during admission', async ({ patch, allowed }) => {
    const { run } = await runFixture();
    const chats = await import('../../../../src/main/features/chats');
    const agents = await import('../../../../src/main/features/agents');
    const { assertPersonalBotCollaborationDispatch } = await import('../../../../src/main/features/personal_bot_collaboration');
    const dispatchable = agents.getAgentForChatDispatch;
    const race = vi.spyOn(agents, 'getAgentForChatDispatch').mockImplementationOnce(async (...args) => {
      await chats.updateConversation(UID, cid, patch);
      return dispatchable(...args);
    });
    try {
      const dispatch = assertPersonalBotCollaborationDispatch(UID, cid, run.run_id, 'owner');
      if (allowed) await expect(dispatch).resolves.toBeUndefined();
      else await expect(dispatch).rejects.toThrow(/(binding|authority|ownership).*chang|ownership unavailable/i);
      expect(race).toHaveBeenCalled();
    } finally { race.mockRestore(); }
  });

  it('requires a host final receipt and invalidates it when work reopens', async () => {
    const { run, store } = await runFixture();
    await store.recordRunDispatch(UID, cid, run.run_id, 'owner', 'owner-process');
    for (const id of ['owner', 'policy', 'coding']) await store.recordRunActorTerminal(UID, cid, run.run_id, id, { terminal: 'done', messages: 1 });
    await store.recordRunDispatch(UID, cid, run.run_id, 'owner', 'owner-final', undefined, { ownerFinalDelivery: true });
    expect((await store.readRun(UID, cid, run.run_id))?.actors.find(row => row.agent_id === 'owner')?.terminal).toBe('pending');
    await store.recordRunActorTerminal(UID, cid, run.run_id, 'owner', { terminal: 'done', messages: 1 });
    await store.recordPersonalBotFinalDelivery(UID, cid, run.run_id, 'owner', 'step-owner-final');
    expect((await store.finalizeRun(UID, cid, run.run_id))?.status).toBe('completed');
    // A completed run does not reopen implicitly; the receipt is cleared only
    // on a real new dispatch within a running run / an authorized retry.
    await store.updateRun(UID, cid, run.run_id, current => {
      current.status = 'running'; delete current.summary; delete current.summary_publication;
      current.actors.find(row => row.agent_id === 'policy')!.terminal = 'pending'; return current;
    });
    await store.recordRunDispatch(UID, cid, run.run_id, 'policy', 'policy-new');
    expect((await store.readRun(UID, cid, run.run_id))?.owner_final_delivery_step_id).toBeUndefined();
  });

  it('rejects personal-bot collaboration in an empty-policy space or missing space while accepting explicit members', async () => {
    const spaces = await import('../../../../src/main/features/spaces');
    const emptySpace = await spaces.createSpace(UID, { name: 'Synthetic empty space', extra_agents: [], extra_skills: [] });
    const allowedSpace = await spaces.createSpace(UID, { name: 'Synthetic explicit space', extra_agents: ['owner', 'policy'], extra_skills: [] });
    if (!emptySpace.ok || !allowedSpace.ok) throw new Error('fixture space unavailable');
    const chats = await import('../../../../src/main/features/chats');
    await chats.updateConversation(UID, cid, { space_id: emptySpace.space.space_id });
    const { resolvePersonalBotCollaboration: resolve } = await import('../../../../src/main/features/personal_bot_collaboration');
    await expect(resolve(UID, cid, 'owner', [], ['policy'])).rejects.toThrow('unavailable');
    await chats.updateConversation(UID, cid, { space_id: allowedSpace.space.space_id });
    await expect(resolve(UID, cid, 'owner', [], ['policy'])).resolves.toEqual({ ownerId: 'owner', memberIds: ['owner', 'policy'], requiredIds: ['policy'] });
    await chats.updateConversation(UID, cid, { space_id: 'sp_missing' });
    await expect(resolve(UID, cid, 'owner', [], ['policy'])).rejects.toThrow('unavailable');
    expect(await (await import('../../../../src/main/features/group_chat/run_store')).listRunIds(UID, cid)).toEqual([]);
  });

  it('rejects a collaborator outside the current space before creating a run', async () => {
    const spaces = await import('../../../../src/main/features/spaces');
    const space = await spaces.createSpace(UID, { name: 'Synthetic finance', extra_agents: ['owner'] });
    if (!space.ok) throw new Error('fixture space unavailable');
    const chats = await import('../../../../src/main/features/chats');
    await chats.updateConversation(UID, cid, { space_id: space.space.space_id });
    const { resolvePersonalBotCollaboration: resolve } = await import('../../../../src/main/features/personal_bot_collaboration');
    await expect(resolve(UID, cid, 'owner', [], ['coding'])).rejects.toThrow('outside space');
    expect(await (await import('../../../../src/main/features/group_chat/run_store')).listRunIds(UID, cid)).toEqual([]);
  });

  it('withholds a managed local gateway collaborator even when its identity belongs to the personal space', async () => {
    const spaces = await import('../../../../src/main/features/spaces');
    const created = await spaces.createSpace(UID, { name: 'Synthetic contained task', extra_agents: ['owner', 'coding'] });
    if (!created.ok) throw new Error('Original space fixture not created');
    const chats = await import('../../../../src/main/features/chats');
    await chats.updateConversation(UID, cid, { space_id: created.space.space_id });
    const scope = await spaces.inspectSpaceScope(UID, created.space.space_id, { strict: true, operation: 'execute' });
    expect(scope).toMatchObject({ state: 'restricted', agents: new Set(['owner', 'coding']) });
    const { getAgentForChatDispatch } = await import('../../../../src/main/features/agents');
    expect(await getAgentForChatDispatch(UID, 'coding')).toMatchObject({
      runtime: { kind: 'p3394-gateway', cli: 'codex' },
    });

    const { resolvePersonalBotCollaboration } = await import('../../../../src/main/features/personal_bot_collaboration');
    await expect(resolvePersonalBotCollaboration(UID, cid, 'owner', [], ['coding']))
      .rejects.toThrow('personal bot collaborator cannot enforce workspace scope');
    expect((await (await import('../../../../src/main/features/group_chat/run_store')).listRunIds(UID, cid))).toEqual([]);
  });

  it('keeps failed and stopped work honest when final delivery is missing', async () => {
    const { store, run } = await runFixture();
    for (const id of ['owner', 'policy', 'coding']) await store.recordRunActorTerminal(UID, cid, run.run_id, id, { terminal: 'stopped', reason: 'user_stopped' });
    expect((await store.finalizeRun(UID, cid, run.run_id))?.status).toBe('stopped');
  });
});


describe('factual final delivery host context', () => {
  async function finalFixture() {
    const { store, run } = await runFixture();
    await store.recordRunDispatch(UID, cid, run.run_id, 'policy', 'prior-policy');
    await store.recordRunDispatch(UID, cid, run.run_id, 'owner', 'prior-owner');
    for (const id of ['owner', 'policy', 'coding']) await store.recordRunActorTerminal(UID, cid, run.run_id, id, { terminal: 'done', messages: 1 });
    await store.recordRunDispatch(UID, cid, run.run_id, 'owner', 'current-final', undefined, { ownerFinalDelivery: true });
    const feature = await import('../../../../src/main/features/personal_bot_collaboration');
    const context = (uid = UID, conv = cid, runId = run.run_id, target = 'owner', turn = 'current-final') =>
      feature.buildPersonalBotFinalDeliveryContext(uid, conv, runId, target, turn);
    return { store, run, context };
  }

  it('factual final delivery uses only host facts from this run without mutation or private content', async () => {
    const { store, run, context } = await finalFixture();
    const prior = await runFixture();
    await prior.store.recordRunDispatch(UID, cid, prior.run.run_id, 'policy', 'other-run-turn');
    // Duplicate turn IDs are not extra dispatches; produced files and submitted
    // prose are not receipts of tool use or writes.
    await store.updateRun(UID, cid, run.run_id, row => {
      row.actors.find(a => a.agent_id === 'coding')!.dispatched = ['prior-policy'];
      row.actors[0].produced = { messages: 1, artifacts: ['private-path'] };
      return row;
    });
    const before = JSON.stringify(await store.readRun(UID, cid, run.run_id));
    const filesBefore = fs.readdirSync(dir, { recursive: true }).filter(name => fs.statSync(path.join(dir, String(name))).isFile()).map(name => [name, fs.readFileSync(path.join(dir, String(name)), 'utf8')]);
    const block = await context();
    expect(block).toContain('<host-context kind="personal-bot-final-delivery">');
    expect(block).toContain('"recorded_prior_dispatch_turn_count":2');
    expect(block).toContain('"current_final_handoff_observed":true');
    expect(block).toContain('"total_tool_calls":"unknown"');
    expect(block).toContain('"business_tool_calls":"unknown"');
    expect(block).toContain('"file_writes":"unknown"');
    expect(block).toContain('unverified');
    expect(block).toContain('keep business-tool use and file access unverified in every section, including later conclusions');
    expect(block).toContain('Explain these facts in plain user language; do not expose raw field names, context tags, or run identifiers in the user-facing answer.');
    expect(block).not.toMatch(/PRIVATE|private-path|other-run-turn|prior-policy/);
    expect(JSON.stringify(await store.readRun(UID, cid, run.run_id))).toBe(before);
    expect(filesBefore.map(([name]) => [name, fs.readFileSync(path.join(dir, String(name)), 'utf8')])).toEqual(filesBefore);
  });

  it('factual final delivery excludes wrong uid/cid/run/owner and stale or ordinary runs', async () => {
    const { store, run, context } = await finalFixture();
    expect(await context('another-user')).toBe('');
    expect(await context(UID, 'another-conversation')).toBe('');
    expect(await context(UID, cid, 'missing-run')).toBe('');
    expect(await context(UID, cid, run.run_id, 'policy')).toBe('');
    expect(await context(UID, cid, run.run_id, 'coding')).toBe('');
    expect(await context(UID, cid, run.run_id, 'owner', 'not-recorded')).toBe('');
    const ordinary = await store.createRun({ uid: UID, cid, submittedText: 'ordinary', memberAgentIds: ['owner'], mentionAgentIds: ['owner'] });
    expect(await context(UID, cid, ordinary!.run_id)).toBe('');
    await store.updateRun(UID, cid, run.run_id, row => ({ ...row, status: 'stopped' }));
    expect(await context()).toBe('');
  });

  it('factual final delivery rechecks persisted binding and external classification', async () => {
    const { store, run, context } = await finalFixture();
    const runFile = path.join(dir, UID, 'cloud/chats', cid, 'runs', run.run_id + '.json');
    const valid = fs.readFileSync(runFile, 'utf8');
    const external = JSON.parse(valid);
    external.input_snapshot.external_agent_ids.push('owner');
    external.external_agent_ids.push('owner');
    fs.writeFileSync(runFile, JSON.stringify(external));
    expect(await context()).toBe('');
    fs.writeFileSync(runFile, valid);
    const chats = await import('../../../../src/main/features/chats');
    await chats.updateConversation(UID, cid, { personal_bot_agent_id: 'policy' });
    expect(await context()).toBe('');
    await chats.updateConversation(UID, cid, { personal_bot_agent_id: 'coding' });
    // Even a stale snapshot that labels this actual gateway as native cannot
    // override the current catalog/binding's native-recipient check.
    const stale = await store.createRun({ uid: UID, cid, submittedText: 'synthetic stale runtime classification', memberAgentIds: ['coding'], mentionAgentIds: ['coding'], personalBotOwnerId: 'coding' });
    await store.recordRunDispatch(UID, cid, stale!.run_id, 'coding', 'current-final');
    expect(await context(UID, cid, stale!.run_id, 'coding')).toBe('');
  });

  it('factual final delivery rejects a run stopped during asynchronous binding lookup', async () => {
    const { store, run, context } = await finalFixture();
    const personal = await import('../../../../src/main/features/personal_bot');
    const original = personal.getPersonalBotBinding;
    const spy = vi.spyOn(personal, 'getPersonalBotBinding').mockImplementationOnce(async (uid, conv) => {
      const binding = await original(uid, conv);
      await store.updateRun(UID, cid, run.run_id, row => ({ ...row, status: 'stopped' }));
      return binding;
    });
    try { expect(await context()).toBe(''); } finally { spy.mockRestore(); }
  });

  it('factual final delivery never invents zero totals from empty or unavailable dispatch evidence', async () => {
    const { store, run, context } = await finalFixture();
    await store.updateRun(UID, cid, run.run_id, row => {
      row.actors.forEach(a => { a.dispatched = a.agent_id === 'owner' ? ['current-final'] : []; }); return row;
    });
    const block = await context();
    expect(block).toContain('"recorded_prior_dispatch_turn_count":0');
    expect(block).toContain('"current_final_handoff_observed":true');
    expect(block).toContain('"business_tool_calls":"unknown"');
    expect(block).toContain('"file_writes":"unknown"');
    await store.updateRun(UID, cid, run.run_id, row => { row.actors = row.actors.filter(a => a.agent_id !== 'coding'); return row; });
    expect(await context()).toContain('\"recorded_prior_dispatch_turn_count\":\"unknown\"');
    // Corrupt/unavailable run metadata fails closed, never fabricates zeros.
    const runFile = path.join(dir, UID, 'cloud/chats', cid, 'runs', run.run_id + '.json');
    const raw = JSON.parse(fs.readFileSync(runFile, 'utf8'));
    delete raw.actors[1].dispatched;
    fs.writeFileSync(runFile, JSON.stringify(raw));
    expect(await context()).toBe('');
    raw.actors[1].dispatched = 'malformed';
    fs.writeFileSync(runFile, JSON.stringify(raw));
    expect(await context()).toBe('');
  });
});
