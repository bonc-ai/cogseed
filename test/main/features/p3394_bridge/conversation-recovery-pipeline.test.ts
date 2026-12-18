import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { P3394ConversationRuntimeAdapter, type P3394ConversationBus, type P3394ConversationMessageEvent } from '../../../../src/main/features/p3394_bridge/conversation-runtime';
import { P3394ConversationAssociationStore } from '../../../../src/main/features/p3394_bridge/conversation-association-store';
import { P3394BridgeExecutor } from '../../../../src/main/features/p3394_bridge/executor';
import { P3394RecoveryController } from '../../../../src/main/features/p3394_bridge/recovery-controller';
import { P3394BridgeKernel } from '../../../../src/main/features/p3394_bridge/bridge';
import { buildP3394BridgeManifest } from '../../../../src/main/features/p3394_bridge/manifest';
import type { P3394Envelope } from '../../../../src/main/features/p3394_bridge/envelope';
import type { P3394RuntimeEvent } from '../../../../src/main/features/p3394_bridge/runtime-adapter';
let scratch: string;
beforeEach(async () => { scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'bot09-pipeline-')); });
afterEach(async () => { await fs.rm(scratch, { recursive: true, force: true }); });
const uid = 'pipeline-owner';
const envelope: P3394Envelope = { spec_version: 'p3394/1.0', session_id: 'session', task_id: 'task', message_id: 'message',
  kind: 'task', performative: 'request', sender: { agent_id: 'peer' }, recipients: [{ agent_id: 'local' }],
  payload: { parts: [{ type: 'text', text: 'question' }] }, idempotency_key: 'once' };
async function fixture(options: { cursor?: boolean; rejectTerminal?: boolean; autoReply?: boolean } = {}) {
  const store = new P3394ConversationAssociationStore({ fileFor: id => path.join(scratch, id, 'ledger.json') });
  let listener!: (event: P3394ConversationMessageEvent) => void, admitted!: () => void;
  const enqueued = new Promise<void>(r => { admitted = r; });
  const calls: Parameters<P3394ConversationBus['enqueue']>[0][] = [];
  const bus: P3394ConversationBus = { enqueue: async params => { calls.push(params); admitted(); },
    subscribe: (_uid, _cid, callback) => { listener = callback; return () => {}; } };
  const runtime = new P3394ConversationRuntimeAdapter({ userId: () => uid, associationStore: store, bus,
    ensureConversation: async () => {}, ensurePeerActor: async () => {}, replyTimeoutMs: 15 });
  const bridge = new P3394BridgeKernel();
  for (const id of ['peer', 'local']) {
    const manifest = buildP3394BridgeManifest({ agent_id: id, name: id, description_zh: '', description_en: '', workflow: '', category: 'general' } as never);
    if (!manifest.ok) throw new Error('manifest');
    bridge.registry.register({ identity: { agent_id: id, display_name: id }, manifest: manifest.manifest });
  }
  const delivered: P3394RuntimeEvent[] = [];
  const posts: P3394Envelope[] = [];
  let cursor = 0;
  const executor = new P3394BridgeExecutor({ bridge, runtime, autoReply: { enabled: !!options.autoReply, post: async (_endpoint, _token, reply) => { posts.push(reply); } }, onEvent: async (_session, event) => {
    if (options.rejectTerminal && event.kind === 'delta') throw new Error('sink unavailable');
    delivered.push(event); cursor = event.sequence;
  } });
  const recovery = new P3394RecoveryController(executor, options.cursor === false ? {} : { cursorFor: () => cursor });
  const result = executor.execute(options.autoReply ? { ...envelope, extensions: { reply_endpoint: 'http://127.0.0.1:9999', reply_token: 'test-only' } } : envelope);
  if (!result.ok) throw new Error('admission');
  await enqueued;
  const emit = (msg: Record<string, unknown> = {}, event: Record<string, unknown> = {}) => listener({ type: 'message', cid: calls[0].cid,
    turn_id: calls[0].dispatchTurnId, source_msg_id: calls[0].messageId, turn_end: true,
    msg: { id: 'reply', from: 'commander', turn_id: calls[0].dispatchTurnId, text: 'actual root result', ...msg }, ...event });
  return { runtime, executor, recovery, store, calls, delivered, posts, emit, bridge };
}

describe('production executor and recovery sweep for parked conversation requests', () => {
  it.each([true, false])('forwards a late exact terminal once without redeliver (persistent cursor %s)', async cursor => {
    const f = await fixture({ cursor });
    await f.executor.awaitForward('task');
    expect(f.executor.tasks.require('task').state).toBe('input-required');
    const resume = vi.spyOn(f.runtime, 'resume');
    for (let i = 0; i < 3; i++) expect(await f.recovery.sweep()).toEqual({ recovered: [], pending: [] });
    expect(resume).not.toHaveBeenCalled();
    f.emit(); await f.runtime.snapshot('session');
    expect(await f.recovery.sweep()).toEqual({ recovered: ['task'], pending: [] });
    expect(f.executor.tasks.require('task').state).toBe('completed');
    expect(f.delivered.filter(e => e.kind === 'delta').map(e => e.data?.text)).toEqual(['actual root result']);
    expect(resume).toHaveBeenCalledTimes(1); expect(f.calls).toHaveLength(1);
    await f.recovery.sweep(); expect(resume).toHaveBeenCalledTimes(1);
  });
  it.each(['waiting_input', 'form', 'unrecognized'])('parks an actual %s receipt and later forwards the real terminal', async kind => {
    const f = await fixture();
    f.emit(kind === 'form' ? { form: { form_id: 'form', agent_id: 'commander', submitted: false, fields: [] } }
      : { terminal_status: kind });
    await f.executor.awaitForward('task');
    const row = (await f.store.read(uid)).requests[0];
    expect(row.state).toBe(kind === 'unrecognized' ? 'unknown' : 'waiting');
    expect(f.executor.tasks.require('task').state).toBe('input-required');
    expect(f.delivered.some(e => e.kind === 'completed')).toBe(false);
    f.emit({ id: 'true-terminal', terminal_status: 'completed' }); await f.runtime.snapshot('session');
    await f.recovery.sweep();
    expect(f.executor.tasks.require('task').state).toBe('completed');
    expect(f.delivered.filter(e => e.kind === 'completed')).toHaveLength(1);
    expect(f.calls).toHaveLength(1);
  });
  it('does not treat an uncorrelated producer event as new completion evidence', async () => {
    const f = await fixture(); await f.executor.awaitForward('task');
    f.emit({}, { source_msg_id: undefined }); await f.runtime.snapshot('session');
    await f.recovery.sweep(); expect(f.delivered.some(e => e.kind === 'completed')).toBe(false);
    expect(f.executor.tasks.require('task').state).toBe('input-required');
  });
  it('bounds a failing sink on the same late cursor without endlessly resuming or reexecuting', async () => {
    const f = await fixture({ rejectTerminal: true }); await f.executor.awaitForward('task');
    f.emit(); await f.runtime.snapshot('session');
    const resume = vi.spyOn(f.runtime, 'resume');
    for (let i = 0; i < 6; i++) await f.recovery.sweep();
    expect(resume).toHaveBeenCalledTimes(3); expect(f.calls).toHaveLength(1);
    expect(f.executor.tasks.require('task').state).toBe('recoverable');
  });
  it('forwards the late terminal through the original auto-reply pipeline as well as onEvent', async () => {
    const f = await fixture({ autoReply: true }); await f.executor.awaitForward('task');
    expect(f.posts).toHaveLength(0);
    f.emit(); await f.runtime.snapshot('session'); await f.recovery.sweep();
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]).toMatchObject({ session_id: 'session', reply_to: 'message', performative: 'inform',
      payload: { parts: [{ type: 'text', text: 'actual root result' }] } });
    await f.recovery.sweep(); expect(f.posts).toHaveLength(1); expect(f.calls).toHaveLength(1);
  });

  it.each(['current', 'reopened'])('rejects conflicting S2/T before mutating waiting S1/T (%s executor)', async kind => {
    const f = await fixture({ autoReply: true }); await f.executor.awaitForward('task');
    const beforeTask = { ...f.executor.tasks.require('task') };
    const beforeCursor = f.executor.forwardedSequenceFor('task');
    const beforeLedger = await f.store.read(uid);
    const conflictingEvents: P3394RuntimeEvent[] = [];
    const target = kind === 'current' ? f.executor : new P3394BridgeExecutor({ bridge: f.bridge, runtime: f.runtime,
      autoReply: { enabled: false }, onEvent: (_session, event) => { conflictingEvents.push(event); } });
    const conflict = target.execute({ ...envelope, session_id: 'S2', message_id: 'M2', idempotency_key: 'second-request',
      extensions: { reply_endpoint: 'http://127.0.0.1:9998', reply_token: 'conflict-only' } });
    let rejected = conflict.ok === false ? conflict.error.message : '';
    if (conflict.ok) {
      try { if (conflict.completion) await conflict.completion; else await target.awaitForward('task'); }
      catch (error) { rejected = (error as Error).message; }
    }
    expect.soft(rejected).toBe('p3394_request_identity_conflict');
    expect.soft(f.executor.tasks.require('task')).toEqual(beforeTask);
    expect.soft(f.executor.forwardedSequenceFor('task')).toBe(beforeCursor);
    expect.soft(await f.store.read(uid)).toEqual(beforeLedger);
    expect.soft(conflictingEvents).toEqual([]);
    expect.soft(f.delivered.some(event => event.kind === 'failed')).toBe(false);
    f.emit({ terminal_status: 'completed' }); await f.runtime.snapshot('session'); await f.recovery.sweep();
    expect(f.executor.tasks.require('task').state).toBe('completed');
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]).toMatchObject({ session_id: 'session', reply_to: 'message', performative: 'inform' });
    expect(f.calls).toHaveLength(1);
  });

});
