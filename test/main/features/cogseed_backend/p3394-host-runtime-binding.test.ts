/** Runtime host -> persisted native scope -> real Hub/outbox; no app/model/network. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { P3394OutboundHub } from '../../../../src/main/features/p3394_bridge/outbound-hub';
import * as outbox from '../../../../src/main/features/p3394_bridge/outbound-outbox';
import { getBackgroundJob } from '../../../../src/main/features/p3394_bridge/background-job-store';
import { backgroundJobId } from '../../../../src/main/features/p3394_bridge/background-jobs';
import type { P3394Envelope } from '../../../../src/main/features/p3394_bridge/envelope';
import { createCogSeedHostToolRouter } from '../../../../src/main/features/cogseed_backend/host-tool-router';
import { runP3394HostTool } from '../../../../src/main/features/cogseed_backend/p3394-host-adapter';
import { cogseedRequestClaimFile, cogseedSessionFile, cogseedTaskFile } from '../../../../src/main/features/cogseed_backend/paths';

const state = vi.hoisted(() => ({
  hub: undefined as any, frames: [] as any[], binds: [] as any[], generation: 0,
  dialError: false, autoReply: true, beforeSend: undefined as undefined | (() => void),
  bindGate: undefined as undefined | Promise<void>, dialGate: undefined as undefined | Promise<void>, onDial: undefined as undefined | (()=>void), activeUid: 'interop-user',
}));
vi.mock('../../../../src/main/features/p3394_bridge/app-wiring', () => ({
  getP3394BridgeInfo: () => null,
  getP3394OutboundHub: () => state.hub,
  getP3394BridgeHandle: () => ({ bindSessionCid: (s: string, c: string) => { state.binds.push([s, c]); return state.bindGate; } }),
  resolveP3394Peer: (peer: string) => peer === 'peer' ? { ok: true, agent_id: peer } : { ok: false, error: 'unregistered' },
}));
vi.mock('../../../../src/main/features/users', async original => ({
  ...await original<typeof import('../../../../src/main/features/users')>(),
  getActiveUserId: () => state.activeUid,
  getActiveUserGeneration: () => state.generation,
}));
vi.mock('../../../../src/main/features/p3394_bridge/http-channel', () => ({
  P3394HttpChannel: class {
    async negotiate() {
      state.onDial?.();
      await state.dialGate;
      return state.dialError ? { ok: false, error: { message: 'fixture offline' } } : { ok: true, peer_agent_id: 'peer' };
    }
    async dial() { await this.negotiate(); }
    async send(envelope: P3394Envelope) {
      state.beforeSend?.();
      state.frames.push(structuredClone(envelope));
      if (envelope.performative === 'request' && state.autoReply) state.hub.tryResolveReply(reply(envelope));
      return { channel_id: 'fixture', message_id: envelope.message_id, accepted: true };
    }
    async close() {}
  },
}));
vi.mock('../../../../src/main/features/chats', () => ({ getConversation: async () => ({}), readConversationSourceSync: () => null }));

const uid = 'interop-user';
const stamp = '2026-12-02T00:00:00.000Z';
let scratch: string;
let oldEnv: Array<string | undefined>;
const created: string[] = [];
function write(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value));
  if (!created.includes(file)) created.push(file);
}
function change(file: string, patch: Record<string, unknown>) { write(file, { ...JSON.parse(fs.readFileSync(file, 'utf8')), ...patch }); }
function fixture(suffix = 'one', userId = uid) {
  const taskId = `cogseed-task-${suffix}`, sessionId = `cogseed-session-${suffix}`, requestId = `req-${suffix}`;
  const runtimeSessionId = `mruntime-${suffix}`, cid = `conv-${suffix}`;
  const taskFile = cogseedTaskFile(userId, taskId), sessionFile = cogseedSessionFile(userId, sessionId), claimFile = cogseedRequestClaimFile(userId, requestId);
  const fingerprint = createHash('sha256').update(requestId).digest('hex');
  write(taskFile, { schemaVersion: 1, taskId, sessionId, runtimeSessionId, executionId: `cogseed-exec-${suffix}`,
    requestId, requestFingerprint: fingerprint, ownerId: userId, status: 'running', task: 'bounded task',
    conversationId: cid, executionKind: 'cogseed-native', createdAt: stamp, updatedAt: stamp });
  write(sessionFile, { schemaVersion: 1, sessionId, runtimeSessionId, ownerId: userId, sessionKind: 'commander',
    actorRole: 'commander', actorId: 'commander', conversationId: cid, lifecycleState: 'active', activeTaskId: taskId,
    roster: [], createdAt: stamp, updatedAt: stamp });
  write(claimFile, { schemaVersion: 1, requestId, ownerId: userId, taskId, createdAt: stamp, requestFingerprint: fingerprint });
  const context = { request: { protocol_version: 2, type: 'run' as const, user_id: userId, request_id: requestId,
    runtime_session_id: runtimeSessionId, task: 'bounded task', context: [], attachments: [] }, signal: undefined as AbortSignal | undefined };
  const call = { type: 'host_tool_call' as const, request_id: requestId, runtime_session_id: runtimeSessionId,
    call_id: 'host-call-one', name: 'p3394_send' as const, input: { peer: 'peer', message: 'review bounded text' } as Record<string, unknown> };
  return { taskId, sessionId, requestId, runtimeSessionId, cid, taskFile, sessionFile, claimFile, context, call };
}
function hub() {
  return new P3394OutboundHub({ listPeers: () => [{ identity: { agent_id: 'peer', display_name: 'Peer' }, aliases: [],
    endpoints: ['http://fixture.invalid'], updated_at: stamp } as any], userId: () => state.activeUid,
    replyTimeoutMs: 1000, captureAccountGuard: user => {
      const generation = state.generation;
      return () => { if (user !== state.activeUid || generation !== state.generation) throw new Error('account changed'); };
    } });
}
function reply(e: P3394Envelope, patch: Partial<P3394Envelope> = {}): P3394Envelope {
  return { ...e, message_id: `reply-${e.message_id}`, kind: 'message', performative: 'response', reply_to: e.message_id,
    sender: { agent_id: 'peer' }, recipients: [{ agent_id: 'cogseed' }],
    payload: { parts: [{ type: 'text', text: 'verified reply' }] }, idempotency_key: `reply-${e.idempotency_key}`, ...patch };
}
const result = (r: {content: string}) => JSON.parse(r.content);
const run = (f: ReturnType<typeof fixture>) => createCogSeedHostToolRouter().handle(f.call, f.context);
const waitFrames = (n: number) => vi.waitFor(() => expect(state.frames.filter(f => f.performative === 'request')).toHaveLength(n), { interval: 5 });
beforeEach(() => {
  oldEnv = [process.env.COGSEED_VARIANT_BASE_DIR, process.env.COGSEED_RUNTIME_VARIANT];
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-interop-'));
  process.env.COGSEED_VARIANT_BASE_DIR = scratch; process.env.COGSEED_RUNTIME_VARIANT = 'cogseed';
  state.frames = []; state.binds = []; state.generation = 0; state.activeUid = uid;
  state.dialError = false; state.autoReply = true; state.beforeSend = undefined; state.bindGate = undefined; state.dialGate = undefined; state.onDial = undefined;
  state.hub = hub();
});
afterEach(async () => {
  await state.hub.close(); vi.restoreAllMocks();
  for (const file of created.splice(0)) fs.rmSync(file, { force: true });
  fs.rmSync(scratch, { recursive: true, force: true });
  ['COGSEED_VARIANT_BASE_DIR', 'COGSEED_RUNTIME_VARIANT'].forEach((key, i) => {
    if (oldEnv[i] === undefined) delete process.env[key]; else process.env[key] = oldEnv[i];
  });
});

describe('Runtime host p3394_send trusted local binding', () => {
  it('binds two persisted conversations independently and ignores model cid/actor/root claims', async () => {
    const a = fixture(), b = fixture('two');
    a.call.input.cid = b.cid; a.call.input.actorId = 'forged'; a.call.input.rootTaskId = b.taskId;
    expect(result(await run(a))).toMatchObject({ status: 'ok', reply: 'verified reply' });
    expect(result(await run(b))).toMatchObject({ status: 'ok' });
    const records = outbox.outboxListRecords();
    expect(records.map(r => r.hostBinding)).toEqual([
      expect.objectContaining({ uid, cid: a.cid, actorId: 'commander', executionId: 'cogseed-exec-one', rootTaskId: a.taskId, observedTaskId: a.taskId, nested: true, outputDelivery: 'process' }),
      expect.objectContaining({ cid: b.cid }),
    ]);
    expect(records[0].session_id).not.toBe(records[1].session_id);
    expect(state.binds).toEqual(records.map(r => [r.session_id, r.hostBinding!.cid]));
    expect(state.frames[0].sender.agent_id).toBe('cogseed');
    expect(JSON.stringify(state.frames)).not.toContain('cogseed-exec-one');
  });

  it.each(['missing-claim', 'wrong-owner', 'wrong-session-cid', 'inactive-task', 'missing-execution', 'old-request', 'missing-parent'])(
    'rejects %s before any wire side effect', async kind => {
      const f = fixture();
      if (kind === 'missing-claim') fs.rmSync(f.claimFile);
      if (kind === 'wrong-owner') change(f.claimFile, { ownerId: 'other' });
      if (kind === 'wrong-session-cid') change(f.sessionFile, { conversationId: 'conv-other' });
      if (kind === 'inactive-task') change(f.sessionFile, { activeTaskId: 'cogseed-task-other' });
      if (kind === 'missing-execution') change(f.taskFile, { executionId: undefined });
      if (kind === 'old-request') change(f.taskFile, { lastResumeRequestId: 'req-newer' });
      if (kind === 'missing-parent') change(f.taskFile, { parentTaskId: 'cogseed-task-missing' });
      expect(await run(f)).toMatchObject({ isError: true }); expect(state.frames).toHaveLength(0);
    });

  it('derives the root from persisted parents, never from traceId', async () => {
    const parent = fixture('root'), child = fixture();
    change(parent.taskFile, { conversationId: child.cid });
    change(child.taskFile, { parentTaskId: parent.taskId, traceId: 'cogseed-task-forged-observability' });
    await run(child);
    expect(outbox.outboxListRecords()[0].hostBinding).toMatchObject({ rootTaskId: parent.taskId, observedTaskId: child.taskId });
  });

  it('isolates identical cids for different users in the variant-wide session store', async () => {
    const a = fixture(); await run(a); await state.hub.close();
    const b = fixture('one', 'interop-other'); state.activeUid = 'interop-other'; state.generation++; state.hub = hub();
    expect(result(await run(b))).toMatchObject({ status: 'ok' });
    expect(state.frames[0].session_id).not.toBe(state.frames[1].session_id);
    expect(state.frames.every(f => !f.session_id.includes('interop-'))).toBe(true);
  });

  it('refuses direct adapter calls lacking persisted request/call identity', async () => {
    const f = fixture();
    expect(await runP3394HostTool(f.call.input, { userId: uid, sourceKey: 'invented' })).toMatchObject({ isError: true });
    expect(state.frames).toHaveLength(0);
  });

  it('reuses retained exact-call foreground after reload without sending twice', async () => {
    const f = fixture();
    const first = await run(f); await state.hub.close(); state.hub = hub();
    expect(await run(f)).toEqual(first); expect(state.frames).toHaveLength(1);
    expect(await state.hub.replayOutbox()).toMatchObject({ replayed: 0 });
  });

  it('does not restore a retained reply or resend when the session mapping has disappeared', async () => {
    const f = fixture();
    expect(result(await run(f))).toMatchObject({ status: 'ok', reply: 'verified reply' });
    const { clearSessionForTest, listSessions } = await import('../../../../src/main/features/p3394_bridge/session-store');
    const key = JSON.stringify(['runtime', uid, f.cid]);
    expect(listSessions(key)).toHaveLength(1);
    clearSessionForTest(key, 'peer');
    expect(await run(f)).toMatchObject({ isError: true });
    expect(state.frames).toHaveLength(1);
    expect(listSessions(key)).toEqual([]);
  });

  it('rejects the same call rebound to different content', async () => {
    const f = fixture(); await run(f); f.call.input.message = 'different action';
    expect(await run(f)).toMatchObject({ isError: true }); expect(state.frames).toHaveLength(1);
  });

  it('refuses the same request/call rebound to a replacement native execution', async () => {
    const f = fixture(); await run(f);
    change(f.taskFile, { executionId: 'cogseed-exec-replacement' });
    expect(await run(f)).toMatchObject({ isError: true }); expect(state.frames).toHaveLength(1);
  });

  it('refuses the same request/call rebound to another Runtime session with the same execution id', async () => {
    const f = fixture(); await run(f);
    change(f.taskFile, { runtimeSessionId: 'mruntime-replacement' });
    change(f.sessionFile, { runtimeSessionId: 'mruntime-replacement' });
    f.context.request.runtime_session_id = f.call.runtime_session_id = 'mruntime-replacement';
    expect(await run(f)).toMatchObject({ isError: true }); expect(state.frames).toHaveLength(1);
  });

  it('serializes simultaneous duplicate calls with one durable wire envelope', async () => {
    const f = fixture();
    const outcomes = await Promise.all([run(f), run(f)]);
    expect(outcomes.every(r => !r.isError)).toBe(true); expect(state.frames).toHaveLength(1);
  });

  it('retries only a known pre-send failure with the original envelope', async () => {
    const f = fixture(); state.dialError = true;
    expect(await run(f)).toMatchObject({ isError: true });
    const saved = outbox.outboxListRecords()[0]; state.dialError = false;
    expect(result(await run(f))).toMatchObject({ status: 'ok' });
    expect(state.frames).toEqual([saved.envelope]);
  });

  it('propagates signal, parks an ambiguous send and consumes late original without claiming completion', async () => {
    const f = fixture(), ac = new AbortController(); f.context.signal = ac.signal; state.autoReply = false;
    const pending = run(f); await waitFrames(1); const original = state.frames[0]; ac.abort();
    expect(result(await pending)).toMatchObject({ status: 'awaiting_reconciliation' });
    f.context.signal = undefined;
    expect(result(await run(f))).toMatchObject({ status: 'awaiting_reconciliation' });
    expect(state.hub.tryResolveReply(reply(original))).toBe(true);
    expect(state.frames.filter(f => f.performative === 'request')).toHaveLength(1);
    expect(outbox.outboxListForReplay()).toEqual([]);
  });

  it('rechecks persisted ownership after negotiation and before wire', async () => {
    const f = fixture(); let release!: () => void;
    state.dialGate = new Promise<void>(resolve => { release = resolve; });
    const pending = run(f);
    await vi.waitFor(() => expect(outbox.outboxListRecords()).toHaveLength(1), { interval: 5 });
    change(f.sessionFile, { activeTaskId: 'cogseed-task-replacement' }); release();
    expect(await pending).toMatchObject({ isError: true }); expect(state.frames).toHaveLength(0);
  });

  it('does not return successful foreground if account generation changes while awaiting the peer', async () => {
    const f = fixture(); state.beforeSend = () => { state.generation++; };
    expect(await run(f)).toMatchObject({ isError: true });
  });

  it('parks background acceptance and retains native binding that cannot authorize gateway recovery', async () => {
    const f = fixture(); state.autoReply = false;
    const pending = run(f); await waitFrames(1); const original = state.frames[0];
    const background = { phase: 'accepted', job_id: backgroundJobId('peer', original.task_id!), eta_seconds: 1 };
    state.hub.tryResolveReply(reply(original, { extensions: { background } }));
    expect(result(await pending)).toMatchObject({ status: 'awaiting_reconciliation' });
    expect(result(await run(f))).toMatchObject({ status: 'awaiting_reconciliation' });
    const job = getBackgroundJob(uid, background.job_id)!;
    expect(job).toMatchObject({ conversation_id: f.cid, hostBinding: { nested: true, executionId: 'cogseed-exec-one' } });
    // Exact existing flat gateway gate rejects nested native host invocations;
    // no parentInvocation is provided to the strong SDK gateway consumer either.
    expect(job.hostBinding).not.toHaveProperty('parentInvocation');
    expect(job.hostBinding!.executionId).not.toBe(`turn-${job.hostBinding!.turnId}`);
    expect(state.frames).toHaveLength(1);
    const { consumeP3394OwnedBackgroundResult } = await vi.importActual<typeof import('../../../../src/main/features/p3394_bridge/app-wiring')>(
      '../../../../src/main/features/p3394_bridge/app-wiring');
    const sink = vi.fn();
    const finished = { phase: 'finished' as const, job_id: job.job_id, outcome: 'completed' as const, summary: 'remote finished' };
    const before = fs.readFileSync(f.taskFile);
    await expect(consumeP3394OwnedBackgroundResult(uid, { job: { ...job, result: finished,
      resultWire: { message_id: 'finished-message', idempotency_key: 'finished-key' } }, result: finished } as any, sink))
      .rejects.toThrow('p3394_legacy_original_binding_invalid');
    expect(sink).not.toHaveBeenCalled(); expect(fs.readFileSync(f.taskFile)).toEqual(before);
  });

  it('a new call in the same task cannot consume the cancelled original reply', async () => {
    const f = fixture(), ac = new AbortController(); state.autoReply = false; f.context.signal = ac.signal;
    const first = run(f); await waitFrames(1); const original = state.frames[0]; ac.abort(); await first;
    f.context.signal = undefined; f.call.call_id = 'host-call-two';
    const second = run(f); await waitFrames(2);
    expect(state.hub.tryResolveReply(reply(original))).toBe(true);
    const next = state.frames.filter(e => e.performative === 'request')[1];
    expect(state.hub.isSessionBusy(next.session_id)).toBe(true);
    state.hub.tryResolveReply(reply(next));
    expect(result(await second)).toMatchObject({ status: 'ok', reply: 'verified reply' });
    expect(state.frames.filter(e => e.performative === 'request')).toHaveLength(2);
  });
  it('parks an already-sent native invocation when the Hub closes without terminal proof',async()=>{
    const f=fixture();state.autoReply=false;const pending=run(f);await waitFrames(1);await state.hub.close();
    expect(result(await pending)).toMatchObject({status:'awaiting_reconciliation',completed:false});
  });

  it('does not send a cancellation after account switch-away/back',async()=>{
    const f=fixture(),ac=new AbortController();state.autoReply=false;f.context.signal=ac.signal;
    const pending=run(f);await waitFrames(1);state.generation+=2;ac.abort();await pending;
    expect(state.frames.filter(e=>e.performative==='cancel')).toHaveLength(0);
  });
  it('can cancel the original execution after its local task/session enter cancelled lifecycle',async()=>{
    const f=fixture(),ac=new AbortController();state.autoReply=false;f.context.signal=ac.signal;
    const pending=run(f);await waitFrames(1);change(f.taskFile,{status:'cancelled'});change(f.sessionFile,{activeTaskId:undefined,lifecycleState:'aborted'});ac.abort();await pending;
    expect(state.frames.filter(e=>e.performative==='cancel')).toHaveLength(1);
  });

  it('reauthorizes original Stop after local lifecycle changes during cancel negotiation',async()=>{
    const f=fixture(),ac=new AbortController();state.autoReply=false;f.context.signal=ac.signal;
    const pending=run(f);await waitFrames(1);let release!:()=>void,seen=false;
    state.dialGate=new Promise<void>(resolve=>{release=resolve;});state.onDial=()=>{seen=true;};ac.abort();
    await vi.waitFor(()=>expect(seen).toBe(true),{interval:5});
    change(f.taskFile,{status:'cancelled'});change(f.sessionFile,{activeTaskId:undefined,lifecycleState:'aborted'});release();await pending;
    expect(state.frames.filter(e=>e.performative==='cancel')).toHaveLength(1);
  });

  it('waits for the native durable conversation bind before outbound wire',async()=>{
    const f=fixture();let release!:()=>void;state.bindGate=new Promise<void>(r=>{release=r;});
    const send=vi.spyOn(state.hub,'sendAndWait');
    const pending=run(f);await vi.waitFor(()=>expect(state.binds).toHaveLength(1),{interval:5});
    expect(send).not.toHaveBeenCalled();expect(state.frames).toHaveLength(0);release();expect(result(await pending)).toMatchObject({status:'ok'});
  });

});
