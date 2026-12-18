import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const { PARENT_TASK_ID } = vi.hoisted(() => ({ PARENT_TASK_ID: 'cogseed-task-parent' }));
const parentTasks = new Set<string>([PARENT_TASK_ID]);
const customParentTasks = new Map<string, any>();
vi.mock('../../../src/main/features/cogseed_backend/task-store', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    async readCogSeedTask(_uid: string, taskId: string) {
      if (customParentTasks.has(taskId)) return customParentTasks.get(taskId);
      return parentTasks.has(taskId) ? { taskId, ownerId: _uid, conversationId: 'conv-a', agentId: 'reimbursement-bot', workingDir: '/trusted/work' } : null;
    },
    async listCogSeedTasks() { return []; },
  };
});

const hubState = { available: true, failWith: '' as string, sent: [] as Array<{ peer: string; envelope: any }> };
vi.mock('../../../src/main/features/p3394_bridge/app-wiring', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getP3394OutboundHub: () => (hubState.available ? {
      async sendOnce(peer: string, envelope: any) {
        if (hubState.failWith) throw new Error(hubState.failWith);
        hubState.sent.push({ peer, envelope });
      },
    } : null),
    getP3394BridgeInfo: () => null,
  };
});

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';
const PARENT = PARENT_TASK_ID;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-pb-delegation-'));
  vi.stubEnv('COGSEED_VARIANT_BASE_DIR', tmpDir);
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  hubState.available = true;
  hubState.failWith = '';
  hubState.sent = [];
  customParentTasks.clear();
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(async () => {
  await drainMainRuntimeForTest();
  vi.unstubAllEnvs();
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function load() {
  return import('../../../src/main/features/personal_bot_delegation');
}

const receipt = {
  parentTaskId: PARENT,
  peerId: 'peer-abc',
  protocolTaskId: 'p3394-task-1',
  eventId: 'evt-1',
  outcome: 'delivered' as const,
};

describe('delegation payload guard', () => {
  it('keeps public clues and necessary text', async () => {
    const delegation = await load();
    const result = delegation.guardDelegationPayload({
      purpose: '查公开提交',
      clue: 'repo: bonc-ai/cogseed-internal PR #268',
      text: '请核对这条提交是否已合入',
    });
    expect(result.ok).toBe(true);
    expect(result.rejected).toEqual([]);
    expect(result.payload.purpose).toBe('查公开提交');
  });

  it('refuses local paths, file urls and private asset references', async () => {
    const delegation = await load();
    for (const file of ['/Users/me/secret.md', 'C:\\Users\\me\\secret.md', '~/secret.md', 'file:///etc/passwd']) {
      const result = delegation.guardDelegationPayload({ clue: 'ok', attachment: file });
      expect(result.ok).toBe(false);
      expect(result.rejected).toEqual(['attachment']);
      // The rejected value must not be echoed back.
      expect(JSON.stringify(result.rejected)).not.toContain('secret');
    }
    const assets = delegation.guardDelegationPayload({ ability_assets: ['aa-1'], nested: { assetId: 'aa-2' } });
    expect(assets.ok).toBe(false);
    expect(assets.rejected.sort()).toEqual(['ability_assets', 'nested.assetId'].sort());
  });
});

describe('delegation binding', () => {
  it('binds once and refuses a rebind with a new protocol task id', async () => {
    const delegation = await load();
    const first = await delegation.bindDelegation(TEST_UID, {
      parentTaskId: PARENT, peerId: 'peer-abc', protocolTaskId: 'p3394-task-1', purpose: '查公开提交',
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.delegation.state).toBe('pending');
    expect(first.delegation.idempotencyKey).toContain(PARENT);

    const again = await delegation.bindDelegation(TEST_UID, {
      parentTaskId: PARENT, peerId: 'peer-abc', protocolTaskId: 'p3394-task-1',
    });
    expect(again).toMatchObject({ ok: false, reason: 'already_bound' });

    const rebind = await delegation.bindDelegation(TEST_UID, {
      parentTaskId: PARENT, peerId: 'peer-abc', protocolTaskId: 'p3394-task-2',
    });
    expect(rebind).toMatchObject({ ok: false, reason: 'conflict' });
  });

  it('rejects malformed identity', async () => {
    const delegation = await load();
    expect(await delegation.bindDelegation(TEST_UID, { parentTaskId: '../x', peerId: 'p', protocolTaskId: 't' }))
      .toMatchObject({ ok: false, reason: 'invalid' });
    expect(await delegation.bindDelegation(TEST_UID, { parentTaskId: PARENT, peerId: '', protocolTaskId: 't' }))
      .toMatchObject({ ok: false, reason: 'invalid' });
  });
});

describe('delegation receipts', () => {
  beforeEach(async () => {
    const delegation = await load();
    await delegation.bindDelegation(TEST_UID, {
      parentTaskId: PARENT, peerId: 'peer-abc', protocolTaskId: 'p3394-task-1',
    });
  });

  it('applies one terminal receipt and ignores the repeated one', async () => {
    const delegation = await load();
    const first = await delegation.applyDelegationReceipt(TEST_UID, receipt);
    expect(first).toMatchObject({ ok: true, applied: true });
    if (!first.ok) return;
    expect(first.delegation?.state).toBe('delivered');

    const repeat = await delegation.applyDelegationReceipt(TEST_UID, receipt);
    expect(repeat).toMatchObject({ ok: true, applied: false, reason: 'duplicate' });
  });

  it('does not let a late different outcome overwrite a terminal one', async () => {
    const delegation = await load();
    await delegation.applyDelegationReceipt(TEST_UID, receipt);
    const late = await delegation.applyDelegationReceipt(TEST_UID, { ...receipt, eventId: 'evt-2', outcome: 'failed', errorCode: 'peer_error' });
    expect(late).toMatchObject({ ok: true, applied: false, reason: 'terminal_locked' });
  });

  it('refuses a receipt from another peer or protocol task id', async () => {
    const delegation = await load();
    expect(await delegation.applyDelegationReceipt(TEST_UID, { ...receipt, peerId: 'peer-other' }))
      .toMatchObject({ ok: false, reason: 'mismatch' });
    expect(await delegation.applyDelegationReceipt(TEST_UID, { ...receipt, protocolTaskId: 'p3394-task-9' }))
      .toMatchObject({ ok: false, reason: 'mismatch' });
  });

  it('records an unconfirmed result as awaiting reconciliation, never pending again', async () => {
    const delegation = await load();
    const marked = await delegation.markDelegationAwaitingReconciliation(TEST_UID, PARENT, 'send_timeout');
    expect(marked).toMatchObject({ state: 'awaiting_reconciliation', errorCode: 'send_timeout' });

    // The original protocol task id is reused for the query: a receipt that
    // finally arrives still applies to the same binding.
    const late = await delegation.applyDelegationReceipt(TEST_UID, receipt);
    expect(late).toMatchObject({ ok: true, applied: true });
  });

  it('reports not_found for an unbound parent task', async () => {
    const delegation = await load();
    expect(await delegation.applyDelegationReceipt(TEST_UID, { ...receipt, parentTaskId: 'cogseed-task-none' }))
      .toMatchObject({ ok: false, reason: 'not_found' });
  });
});

describe('delegation send', () => {
  const base = { parentTaskId: PARENT, peerId: 'peer-abc', message: '请核对这条公开提交是否已合入' };

  it('binds before it sends and keeps the delegation pending', async () => {
    const delegation = await load();
    const result = await delegation.sendDelegation(TEST_UID, base);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(hubState.sent).toHaveLength(1);
    // The persisted binding must already know the protocol task id the hub got.
    const bound = await delegation.readDelegationByParent(TEST_UID, PARENT);
    expect(bound?.protocolTaskId).toBe(hubState.sent[0].envelope.task_id);
    expect(bound?.state).toBe('pending');
  });

  it('refuses a second delegation for the same parent task', async () => {
    const delegation = await load();
    await delegation.sendDelegation(TEST_UID, base);
    // A fresh envelope would carry a new protocol task id; that is a resend of a
    // task that already has a delegation, so it is refused rather than re-bound.
    const again = await delegation.sendDelegation(TEST_UID, base);
    expect(again).toMatchObject({ ok: false, error: 'delegation_conflict' });
    expect(hubState.sent).toHaveLength(1);
  });

  it('refuses payloads that carry local paths or an unknown parent', async () => {
    const delegation = await load();
    expect(await delegation.sendDelegation(TEST_UID, { ...base, message: '见 /Users/me/secret.md' }))
      .toMatchObject({ ok: false, error: 'payload_contains_local_path' });
    expect(await delegation.sendDelegation(TEST_UID, { ...base, parentTaskId: 'cogseed-task-none' }))
      .toMatchObject({ ok: false, error: 'parent_task_not_found' });
    expect(hubState.sent).toHaveLength(0);
  });

  it('parks an unconfirmed send instead of leaving it pending', async () => {
    const delegation = await load();
    hubState.failWith = 'write EPIPE';
    const result = await delegation.sendDelegation(TEST_UID, base);
    expect(result).toMatchObject({ ok: false, error: 'send_unconfirmed' });
    const bound = await delegation.readDelegationByParent(TEST_UID, PARENT);
    expect(bound).toMatchObject({ state: 'awaiting_reconciliation', errorCode: 'send_unconfirmed' });
  });

  it('fails a send when the peer is not registered, because nothing left the machine', async () => {
    const delegation = await load();
    hubState.failWith = 'p3394_peer_not_registered';
    const result = await delegation.sendDelegation(TEST_UID, base);
    expect(result).toMatchObject({ ok: false, error: 'peer_unavailable' });
    const bound = await delegation.readDelegationByParent(TEST_UID, PARENT);
    expect(bound).toMatchObject({ state: 'failed', errorCode: 'peer_unavailable' });
  });

  it('reports a missing bridge without sending or binding', async () => {
    const delegation = await load();
    hubState.available = false;
    expect(await delegation.sendDelegation(TEST_UID, base)).toMatchObject({ ok: false, error: 'bridge_unavailable' });
    expect(await delegation.readDelegationByParent(TEST_UID, PARENT)).toBeNull();
  });
});

describe('delegation inbound receipts', () => {
  it('finds the parent task from a peer protocol task id and applies once', async () => {
    const delegation = await load();
    const sent = await delegation.bindDelegation(TEST_UID, { parentTaskId: PARENT, peerId: 'peer-abc', protocolTaskId: 'legacy-task' });
    expect(sent.ok).toBe(true);
    if (!sent.ok) return;
    const protocolTaskId = sent.delegation.protocolTaskId;

    const first = await delegation.applyDelegationReceiptByProtocol(TEST_UID, {
      peerId: 'peer-abc', protocolTaskId, eventId: 'evt-in-1', outcome: 'delivered',
    });
    expect(first).toMatchObject({ ok: true, applied: true, parentTaskId: PARENT });

    const repeat = await delegation.applyDelegationReceiptByProtocol(TEST_UID, {
      peerId: 'peer-abc', protocolTaskId, eventId: 'evt-in-1', outcome: 'delivered',
    });
    expect(repeat).toMatchObject({ ok: true, applied: false, reason: 'duplicate' });
  });

  it('refuses a receipt for an unknown protocol task or a different peer', async () => {
    const delegation = await load();
    const sent = await delegation.sendDelegation(TEST_UID, {
      parentTaskId: PARENT, peerId: 'peer-abc', message: '请核对这条公开提交',
    });
    expect(sent.ok).toBe(true);
    if (!sent.ok) return;
    const protocolTaskId = sent.delegation.protocolTaskId;

    expect(await delegation.applyDelegationReceiptByProtocol(TEST_UID, {
      peerId: 'peer-abc', protocolTaskId: 'tsk-unknown', eventId: 'e1', outcome: 'delivered',
    })).toEqual({ ok: false, reason: 'not_found' });

    // Same protocol id, different peer: never applied to this binding.
    expect(await delegation.applyDelegationReceiptByProtocol(TEST_UID, {
      peerId: 'peer-other', protocolTaskId, eventId: 'e2', outcome: 'delivered',
    })).toEqual({ ok: false, reason: 'not_found' });
  });
});


describe('BOT09 durable exact delegation ownership', () => {
  async function sentWire() {
    const api = await load();
    const sent = await api.sendDelegation(TEST_UID, { parentTaskId: PARENT, peerId: 'peer-abc', message: '审核合成材料', workingDir: '/untrusted/input' });
    expect(sent.ok).toBe(true);
    const wire = hubState.sent[0].envelope;
    const reply = { spec_version: 'p3394/1.0', message_id: 'receipt-1', session_id: wire.session_id,
      task_id: wire.task_id, kind: 'message', performative: 'response', sender: { agent_id: 'peer-abc' },
      recipients: [{ agent_id: wire.sender.agent_id }], payload: { parts: [{ type: 'text', text: '合成检查完成' }] },
      reply_to: wire.message_id, idempotency_key: 'receipt-1' };
    return { api, wire, reply };
  }
  it('persists original conversation/BOT/wire identity before send and ignores advisory cwd', async () => {
    const { api, wire } = await sentWire();
    expect(await api.readDelegationByParent(TEST_UID, PARENT)).toMatchObject({ conversationId: 'conv-a', ownerAgentId: 'reimbursement-bot',
      protocolSessionId: wire.session_id, protocolMessageId: wire.message_id, protocolSenderId: wire.sender.agent_id });
    expect(wire.extensions.working_dir).toBe('/trusted/work');
  });
  it('refuses self-reported terminal results for a wire-bound record', async () => {
    const { api, wire } = await sentWire();
    expect(await api.applyDelegationReceipt(TEST_UID, { ...receipt, protocolTaskId: wire.task_id })).toMatchObject({ok:false,reason:'mismatch'});
    expect((await api.readDelegationByParent(TEST_UID, PARENT))?.state).toBe('pending');
  });
  it.each(['session', 'request', 'recipient', 'task', 'sender'])('rejects wrong %s and applies exact original receipt once after reload', async key => {
    const { api, wire, reply } = await sentWire();
    const bad:any = structuredClone(reply);
    if(key==='session') bad.session_id='another-session';
    if(key==='request') bad.reply_to='another-request';
    if(key==='recipient') bad.recipients=[{agent_id:'another-bot'}];
    if(key==='task') bad.task_id='another-task';
    if(key==='sender') bad.sender.agent_id='another-peer';
    expect(await (api as any).consumePersonalBotDelegationEnvelope(TEST_UID,bad)).toBe(false);
    vi.resetModules(); (await import('../../../src/main/features/users')).activateUser(TEST_UID); const reloaded:any=await load();
    expect(await reloaded.consumePersonalBotDelegationEnvelope(TEST_UID,reply)).toBe(true);
    expect(await reloaded.consumePersonalBotDelegationEnvelope(TEST_UID,reply)).toBe(true);
    expect(await reloaded.readDelegationByParent(TEST_UID,PARENT)).toMatchObject({state:'delivered',appliedEventIds:[reply.message_id],protocolTaskId:wire.task_id});
    await reloaded.markDelegationAwaitingReconciliation(TEST_UID,PARENT,'late_timeout');
    expect((await reloaded.readDelegationByParent(TEST_UID,PARENT)).state).toBe('delivered');
  });
  it.each([
    ['   [p3394_gateway_error] provider unavailable', 'failed'],
    ['I documented the [p3394_gateway_error] marker.', 'delivered'],
  ] as const)('classifies the legacy gateway reply without changing duplicate behavior (%s)', async (text, expected) => {
    const { api, reply } = await sentWire();
    reply.payload.parts[0].text = text;
    expect(await api.consumePersonalBotDelegationEnvelope(TEST_UID, reply as any)).toBe(true);
    expect(await api.consumePersonalBotDelegationEnvelope(TEST_UID, reply as any)).toBe(true);
    expect(await api.readDelegationByParent(TEST_UID, PARENT)).toMatchObject({
      state: expected, appliedEventIds: [reply.message_id],
      ...(expected === 'failed' ? { errorCode: 'p3394_gateway_error' } : {}),
    });
  });
  it.each(['accept','stream','background'])('does not complete from %s progress',async kind=>{
    const {api,reply}=await sentWire(); const interim:any=structuredClone(reply);
    if(kind==='accept')interim.performative='accept';
    if(kind==='stream')interim.payload.metadata={stream_event:'text_delta'};
    if(kind==='background')interim.extensions={background:{phase:'accepted',job_id:'bg-1'}};
    expect(await (api as any).consumePersonalBotDelegationEnvelope(TEST_UID,interim)).toBe(true);
    expect((await api.readDelegationByParent(TEST_UID,PARENT))?.state).toBe('pending');
  });
  it('retains a malformed declared mapping and refuses to bind/send over it', async()=>{
    const {api}=await sentWire();
    const {userPersonalBotDelegationFile}=await import('../../../src/main/paths');
    const file=userPersonalBotDelegationFile(TEST_UID,PARENT);
    const row=JSON.parse(fs.readFileSync(file,'utf8')); delete row.protocolSessionId;
    const raw=JSON.stringify(row);fs.writeFileSync(file,raw);
    await expect(api.sendDelegation(TEST_UID,{parentTaskId:PARENT,peerId:'peer-abc',message:'重试'})).rejects.toThrow(/invalid/);
    expect(fs.readFileSync(file,'utf8')).toBe(raw);expect(hubState.sent).toHaveLength(1);
  });
  it('rejects rebinding another peer with the same protocol task id',async()=>{
    const api=await load(); await api.bindDelegation(TEST_UID,{parentTaskId:PARENT,peerId:'peer-a',protocolTaskId:'legacy-task'});
    expect(await api.bindDelegation(TEST_UID,{parentTaskId:PARENT,peerId:'peer-b',protocolTaskId:'legacy-task'})).toMatchObject({ok:false,reason:'conflict'});
  });

  it('isolates same conversation ids between accounts without putting account ids on the wire',async()=>{
    const {wire,api}=await sentWire();
    const users=await import('../../../src/main/features/users');users.activateUser('u2');
    const second=await api.sendDelegation('u2',{parentTaskId:PARENT,peerId:'peer-abc',message:'账户二的合成材料'});
    expect(second.ok).toBe(true);const secondWire=hubState.sent[1].envelope;
    expect(secondWire.session_id).not.toBe(wire.session_id);
    expect(secondWire.session_id).not.toContain('u2');
  });

  it('parks a matching explicit uncertain result and accepts a later real terminal',async()=>{
    const {api,wire,reply}=await sentWire();
    const {backgroundJobId}=await import('../../../src/main/features/p3394_bridge/background-jobs');
    const timeout:any={...reply,extensions:{background:{phase:'finished',job_id:backgroundJobId('peer-abc',wire.task_id),outcome:'timeout'}}};
    expect(await (api as any).consumePersonalBotDelegationEnvelope(TEST_UID,timeout)).toBe(true);
    expect((await api.readDelegationByParent(TEST_UID,PARENT))?.state).toBe('awaiting_reconciliation');
    expect(await (api as any).consumePersonalBotDelegationEnvelope(TEST_UID,{...reply,message_id:'actual-terminal',idempotency_key:'actual-terminal'})).toBe(true);
    expect((await api.readDelegationByParent(TEST_UID,PARENT))?.state).toBe('delivered');
  });

  it('checks the original uncertainty write fence at commit',async()=>{
    const {api}=await sentWire();
    await expect((api as any).markDelegationAwaitingReconciliation(TEST_UID,PARENT,'late',()=>false)).rejects.toThrow();
    expect((await api.readDelegationByParent(TEST_UID,PARENT))?.state).toBe('pending');
  });

  async function scopedFixture() {
    const agents = await import('../../../src/main/features/agents');
    const spaces = await import('../../../src/main/features/spaces');
    const chats = await import('../../../src/main/features/chats');
    const bot = (await agents.createPersonalAssistantForUser(TEST_UID, {
      name: 'Scoped Delegation Bot', description: 'Verify scope', instructions: 'Verify scope',
    }))!;
    expect(bot).toBeTruthy();
    const space = await spaces.createSpace(TEST_UID, { name: 'Delegation Space', extra_agents: [bot.agent_id] });
    const { conversation } = await chats.ensurePersonalBotConversation(TEST_UID, bot.agent_id, space.space.space_id);
    const scopedParentId = 'cogseed-task-scoped-parent';
    customParentTasks.set(scopedParentId, {
      taskId: scopedParentId, ownerId: TEST_UID, conversationId: conversation.conversation_id,
      agentId: bot.agent_id, spaceId: space.space.space_id, workingDir: '/trusted/work',
    });
    const api = await load();
    return { api, spaces, bot, space, chats, scopedParentId, cid: conversation.conversation_id };
  }

  it('rejects an invalid digest, then retains both same-name versions once on the original task', async () => {
    const { api, bot, space, chats, scopedParentId, cid } = await scopedFixture();
    const { sha256Hex } = await import('../../../src/main/features/p3394_bridge/artifact-parts');
    const { listPersonalBotArtifacts, resolvePersonalBotArtifact } = await import('../../../src/main/features/personal_bot_artifacts');
    const scope = { assistantId: bot.agent_id, spaceId: space.space.space_id };
    const send = await api.sendDelegation(TEST_UID, { parentTaskId: scopedParentId, peerId: 'codex', message: '核对单' });
    expect(send.ok).toBe(true);
    const wire = hubState.sent[0].envelope;
    const bodies = ['核对合计 568.00', '更正合计 569.00'];
    const files = bodies.map(text => ({ type: 'resource' as const, name: 'report.md', digest: sha256Hex(text),
      uri: 'data:text/markdown;base64,' + Buffer.from(text).toString('base64') }));
    const reply = { ...wire, kind: 'message', performative: 'inform', message_id: 'return-1', reply_to: wire.message_id,
      recipients: [wire.sender], sender: { agent_id: 'codex' }, payload: { parts: [{ type: 'text', text: '核验结果' }, ...files] } };
    const bad = structuredClone(reply);
    bad.payload.parts[1].digest = '0'.repeat(64);
    await expect(api.consumePersonalBotDelegationEnvelope(TEST_UID, bad)).rejects.toThrow(/not_retained/);
    expect(await api.readDelegationByParent(TEST_UID, scopedParentId)).toMatchObject({ state: 'awaiting_reconciliation' });
    expect(await listPersonalBotArtifacts(TEST_UID, scope)).toEqual([]);
    await Promise.all([1, 2].map(() => api.consumePersonalBotDelegationEnvelope(TEST_UID, reply)));
    expect(await api.readDelegationByParent(TEST_UID, scopedParentId)).toMatchObject({ state: 'delivered', appliedEventIds: ['return-1'] });
    expect((await chats.getMessages(TEST_UID, cid)).filter(row => row.delegation_task_id === scopedParentId)).toHaveLength(1);
    const records = await listPersonalBotArtifacts(TEST_UID, { ...scope, taskId: scopedParentId });
    expect(records).toHaveLength(2);
    expect(new Set(records.map(row => row.id)).size).toBe(2);
    const contents = await Promise.all(records.map(async row => {
      expect(row).toMatchObject({ cid, name: 'report.md', executor: 'Codex' });
      const { output } = await resolvePersonalBotArtifact(TEST_UID, { ...scope, cid, id: row.id });
      return fs.readFileSync(output.path, 'utf8');
    }));
    expect(contents.sort()).toEqual(bodies.sort());
    const other = 'cogseed-task-no-delegation';
    customParentTasks.set(other, { ...customParentTasks.get(scopedParentId), taskId: other });
    expect(await listPersonalBotArtifacts(TEST_UID, { ...scope, taskId: other })).toEqual([]);
    const { userPersonalBotDelegationFile } = await import('../../../src/main/paths');
    const ledger = userPersonalBotDelegationFile(TEST_UID, scopedParentId);
    const committed = JSON.parse(fs.readFileSync(ledger, 'utf8'));
    const original = { ...scope, cid, id: records[0].id };
    for (const change of [{ state: 'pending' }, { state: 'awaiting_reconciliation' }, { protocolTaskId: 'wrong-task' },
      { projectionDigest: undefined }, { appliedEventIds: ['other-event'] }]) {
      fs.writeFileSync(ledger, JSON.stringify({ ...committed, ...change }));
      expect(await listPersonalBotArtifacts(TEST_UID, scope)).toEqual([]);
      await expect(resolvePersonalBotArtifact(TEST_UID, original)).rejects.toThrow(/unavailable/);
    }
    fs.writeFileSync(ledger, JSON.stringify(committed));
    const prior = await resolvePersonalBotArtifact(TEST_UID, original);
    fs.writeFileSync(prior.output.path, '更正合计 999.00');
    expect(prior.assertCurrent).toThrow(/changed/);
    expect((await listPersonalBotArtifacts(TEST_UID, scope)).map(row => row.id)).toEqual([records[1].id]);
    await expect(resolvePersonalBotArtifact(TEST_UID, original)).rejects.toThrow(/unavailable/);
    expect(hubState.sent).toHaveLength(1);
  });

  it('rechecks peer receipts and bytes on warm, persisted and fresh space lists and composer admission', async () => {
    const { api, space, scopedParentId, cid } = await scopedFixture();
    const sid = space.space.space_id;
    const { sha256Hex } = await import('../../../src/main/features/p3394_bridge/peer-output-parts');
    const { userPersonalBotDelegationFile } = await import('../../../src/main/paths');
    const { prepareComposerBatch } = await import('../../../src/main/features/group_chat/composer-references');
    const artifacts = await import('../../../src/main/features/spaces_artifacts');
    const meta = await import('../../../src/main/features/workspace_meta');
    expect((await api.sendDelegation(TEST_UID, { parentTaskId: scopedParentId, peerId: 'codex', message: '核验' })).ok).toBe(true);
    const wire = hubState.sent[0].envelope;
    const body = Buffer.from('Total 568.00');
    const name = 'verified.md';
    await api.consumePersonalBotDelegationEnvelope(TEST_UID, { ...wire, kind: 'message', performative: 'inform',
      message_id: 'return-3', reply_to: wire.message_id, recipients: [wire.sender], sender: { agent_id: 'codex' },
      payload: { parts: [{ type: 'text', text: '核验结果' }, { type: 'resource', name, digest: sha256Hex(body),
        uri: 'data:text/markdown;base64,' + body.toString('base64') }] } });
    const visible = async () => (await artifacts.listSpaceArtifacts(TEST_UID, sid)).filter(item => item.name === name);
    const [record] = await visible();
    expect(record).toMatchObject({ source: 'produced', confirmed: true, sourceSessionId: cid });
    const prepare = () => prepareComposerBatch(TEST_UID, { cid, runId: 'run-space', requestId: 'request-space',
      messageId: 'msg-space', items: [{ kind: 'artifact', source: cid, name }], isCurrent: () => true });
    const batch = await prepare();
    expect(batch.references[0].produced).toEqual([record.path]);
    const ledger = userPersonalBotDelegationFile(TEST_UID, scopedParentId);
    const committed = fs.readFileSync(ledger, 'utf8');
    fs.writeFileSync(ledger, JSON.stringify({ ...JSON.parse(committed), state: 'pending' }));
    expect(await visible()).toEqual([]);
    await expect(batch.authorize()).rejects.toThrow();
    await expect(prepare()).rejects.toThrow('E_COMPOSER_REFERENCE_INVALID');
    fs.writeFileSync(ledger, committed);
    expect(await visible()).toHaveLength(1);
    await meta.flush(TEST_UID);
    meta._resetForTests();
    fs.writeFileSync(record.path!, 'Total 999.00');
    expect(await visible()).toEqual([]);
    await expect(prepare()).rejects.toThrow('E_COMPOSER_REFERENCE_INVALID');
    vi.resetModules();
    (await import('../../../src/main/features/users')).activateUser(TEST_UID);
    const reloaded = await import('../../../src/main/features/spaces_artifacts');
    expect((await reloaded.listSpaceArtifacts(TEST_UID, sid)).some(item => item.name === name)).toBe(false);
    reloaded.invalidateSpaceArtifacts(sid);
    const metadata = await import('../../../src/main/features/workspace_meta');
    await metadata.dropEntry(TEST_UID, 'artifacts', sid);
    expect((await reloaded.listSpaceArtifacts(TEST_UID, sid)).some(item => item.name === name)).toBe(false);
    metadata._resetForTests();
  });

  it('rechecks membership after send, before writing a terminal message', async () => {
    const { api, spaces, bot, space, scopedParentId, chats, cid } = await scopedFixture();
    expect((await api.sendDelegation(TEST_UID, { parentTaskId: scopedParentId, peerId: 'codex', message: '核验' })).ok).toBe(true);
    const wire = hubState.sent[0].envelope;
    await spaces.removeSpaceResource(TEST_UID, space.space.space_id, 'agent', bot.agent_id);
    const reply = { ...wire, kind: 'message', performative: 'inform', message_id: 'return-2', reply_to: wire.message_id,
      recipients: [wire.sender], sender: { agent_id: 'codex' }, payload: { parts: [{ type: 'text', text: '核验结果' }] } };
    await expect(api.consumePersonalBotDelegationEnvelope(TEST_UID, reply)).rejects.toThrow(/not_retained/);
    expect(await api.readDelegationByParent(TEST_UID, scopedParentId)).toMatchObject({ state: 'awaiting_reconciliation' });
    expect((await chats.getMessages(TEST_UID, cid)).some(row => row.delegation_task_id === scopedParentId)).toBe(false);
  });

  it('blocks personal-bot delegation when the original space revokes the assistant', async () => {
    const { api, spaces, bot, space, scopedParentId } = await scopedFixture();
    // Revoke the assistant from the space before delegating.
    const removed = await spaces.removeSpaceResource(TEST_UID, space.space.space_id, 'agent', bot.agent_id);
    expect(removed.ok).toBe(true);
    const denied = await api.sendDelegation(TEST_UID, {
      parentTaskId: scopedParentId, peerId: 'peer-abc', message: '请核验公开条目',
    });
    expect(denied).toMatchObject({ ok: false, error: 'parent_task_scope_unavailable' });
    expect(hubState.sent).toHaveLength(0);
    expect(await api.readDelegationByParent(TEST_UID, scopedParentId)).toBeNull();
  });

});
