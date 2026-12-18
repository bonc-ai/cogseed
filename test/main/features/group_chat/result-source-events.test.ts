/** Actual bus publication, synthetic model boundary. No adapter/fake-bus field repair. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const fixture = vi.hoisted(() => ({ mode: 'reply', calls: [] as any[] }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel(opts: any) {
    fixture.calls.push(opts);
    if (fixture.mode === 'silent') {
      yield { type: 'error', text: 'Synthetic user abort', aborted: true };
    } else if (fixture.mode === 'waiting') {
      yield { type: 'final', text: '<agent-input-form>\n{"agent_id":"owner","fields":[{"id":"period","label":"Period","type":"text","required":true}]}\n</agent-input-form>\n<agent-result status="waiting_input" />' };
    } else {
      const bus = await import('../../../../src/main/features/group_chat/bus');
      await bus.enqueue({ uid: opts.userId, cid: opts.cid, fromActorId: 'owner', forceTo: ['user'],
        text: 'Unrelated host status', turn_id: 'unrelated-turn' });
      await bus.enqueue({ uid: opts.userId, cid: opts.cid, fromActorId: 'owner', forceTo: ['user'],
        text: 'Status without turn' });
      await bus.enqueue({ uid: opts.userId, cid: opts.cid, fromActorId: 'commander', forceTo: ['user'],
        text: 'Different actor status', turn_id: opts.turnId });
      yield { type: 'final', text: 'Synthetic reply <agent-result status="success" />' };
    }
    yield { type: 'done' };
  },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
  abortActiveSessionsForConversation: () => 0,
  hasActiveSession: () => false,
}));

const uid = 'source-events-user';
let root: string, previous: string | undefined, cid: string;
beforeEach(async () => {
  fixture.mode = 'reply'; fixture.calls = []; vi.resetModules();
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bus-source-events-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  (await import('../../../../src/main/features/users')).activateUser(uid);
  const dir = path.join(root, uid, 'cloud/agents/owner'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ agent_id: 'owner', name: 'Owner', workflow: 'Synthetic root workflow', skill_list: [] }));
  cid = (await (await import('../../../../src/main/features/personal_bot')).openPersonalBotConversation(uid, { agentId: 'owner' })).conversation_id;
  await (await import('../../../../src/main/features/chats')).updateConversation(uid, cid, { title: 'Synthetic source contract', title_manually_set: true });
});
afterEach(async () => {
  await drainMainRuntimeForTest();
  await (await import('../../../../src/main/features/group_chat/bus')).dropConv(uid, cid);
  process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

it.each(['reply', 'waiting', 'silent'])('publishes precise host source for a real %s turn without adopting unrelated traffic', async mode => {
  fixture.mode = mode;
  // A no-output user abort is silent on the legacy Commander path; native
  // agents retain their existing abort process bubble instead.
  if (mode === 'silent') {
    cid = (await (await import('../../../../src/main/features/chats')).createConversation(uid, {
      title: 'Synthetic silent source', title_manually_set: true,
    })).conversation_id;
  }
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const events: any[] = [], off = bus.subscribe(uid, cid, event => events.push(event));
  try {
    const sent = await (await import('../../../../src/main/features/group_chat')).send({
      userId: uid, cid, text: '你好', submit_request_id: 'source-' + mode,
    });
    expect(sent.ok).toBe(true);
    await vi.waitFor(() => expect(bus.isQuiescent(uid, cid)).toBe(true));
    expect(fixture.calls).toHaveLength(1);
    const turn = fixture.calls[0].turnId;
    const output = events.find(event => mode === 'silent'
      ? event.type === 'turn_silent' && event.turn_id === turn
      : event.type === 'message' && event.turn_end === true && event.msg.from === 'owner' && event.turn_id === turn);
    expect(output).toBeTruthy();
    expect(output).toMatchObject({ cid, turn_id: turn, source_msg_id: sent.msg!.id });
    if (mode !== 'silent') {
      expect(output.msg.id).not.toBe(output.source_msg_id);
      expect(output.msg).not.toHaveProperty('source_msg_id'); // transport metadata only
      expect(output.msg.from).toBe('owner');
      if (mode === 'waiting') expect(output.msg).toMatchObject({ terminal_status: 'waiting_input', form: { agent_id: 'owner', submitted: false } });
    }
    const inbound = events.find(event => event.type === 'message' && event.msg.id === sent.msg!.id);
    expect(inbound).not.toHaveProperty('source_msg_id');
    const unrelated = events.filter(event => event.type === 'message' && ['Unrelated host status', 'Status without turn', 'Different actor status'].includes(event.msg.text));
    if (mode === 'reply') expect(unrelated).toHaveLength(3);
    for (const event of unrelated) {
      expect(event).not.toHaveProperty('source_msg_id');
    }
  } finally { off(); }
});
