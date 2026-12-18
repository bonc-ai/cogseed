import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel() { yield { type: 'final', text: 'Synthetic coordinator reply without final handoff.' }; yield { type: 'done' }; },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
  abortActiveSessionsForConversation: () => 0,
  hasActiveSession: () => false,
}));

const UID = 'u-pb-collaboration';
let dir: string;
let previous: string | undefined;
let cid = '';

beforeEach(async () => {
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
  await drainMainRuntimeForTest();
  if (cid) await (await import('../../../../src/main/features/group_chat')).dropConv(UID, cid).catch(() => undefined);
  process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(dir, { recursive: true, force: true });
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
    expect(first.msg?.to).toEqual(['owner']);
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
    await expect(resolve(UID, cid, 'owner', [], ['policy'])).resolves.toEqual({ ownerId: 'owner', memberIds: ['owner', 'policy'], requiredIds: ['owner', 'policy'] });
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
