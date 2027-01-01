/** F3a: actual hub/channel + fake peer + scratch outbox; no app/CLI/model. */
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import { P3394OutboundHub } from '../../../../src/main/features/p3394_bridge/outbound-hub';
import * as outbox from '../../../../src/main/features/p3394_bridge/outbound-outbox';
import type { P3394Envelope } from '../../../../src/main/features/p3394_bridge/envelope';
import { P3394BridgeExecutor } from '../../../../src/main/features/p3394_bridge/executor';
import { P3394BridgeKernel } from '../../../../src/main/features/p3394_bridge/bridge';
import { buildP3394BridgeManifest } from '../../../../src/main/features/p3394_bridge/manifest';
import { P3394InMemoryRuntimeAdapter } from '../../../../src/main/features/p3394_bridge/runtime-adapter';

const binding = { uid: 'user-f3a', cid: 'c1', actorId: 'external-1', turnId: 't1', executionId: 'turn-t1', runId: 'r1',
  sourceMessageId: 'source-1', fromActorId: 'commander', nested: true, outputDelivery: 'process' as const };
const request = (): P3394Envelope => ({ message_id: 'm1', session_id: 's1', task_id: 'task1', kind: 'task', performative: 'request',
  sender: { agent_id: 'host' }, recipients: [{ agent_id: 'fake-peer' }], payload: { parts: [{ type: 'text', text: 'bounded fake task' }] }, idempotency_key: 'i1' });
const response = (overrides = {}): P3394Envelope => ({ ...request(), message_id: 'reply1', kind: 'message', performative: 'response',
  reply_to: 'm1', sender: { agent_id: 'fake-peer' }, recipients: [{ agent_id: 'host' }], ...overrides });
let scratch: string;
let previous: Array<string | undefined>;
let server: http.Server;
let hub: P3394OutboundHub;
let frames: P3394Envelope[];
let endpoint: string;
let dropReceipt: boolean;
let failCancel: boolean;
let failManifest: boolean;
let manifestHold: (() => void) | undefined;
let manifestSeen: boolean;
const manifest = { identity: { agent_id: 'fake-peer', display_name: 'Fake peer' }, capability_profile: {
  agent_id: 'fake-peer', runtime_kind: 'cogseed-native', capabilities: ['handle_message'], supported_performatives: ['request', 'response', 'cancel'] } };
function makeHub(uid: string | (() => string) = binding.uid) {
  return new P3394OutboundHub({ listPeers: () => [{ identity: manifest.identity, aliases: [], endpoints: [endpoint],
    manifest, updated_at: 'now' } as never], userId: () => typeof uid === 'function' ? uid() : uid, replyTimeoutMs: 350 });
}
beforeEach(async () => {
  previous = [process.env.COGSEED_VARIANT_BASE_DIR, process.env.COGSEED_RUNTIME_VARIANT];
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'f3a-hub-'));
  process.env.COGSEED_VARIANT_BASE_DIR = scratch;
  process.env.COGSEED_RUNTIME_VARIANT = 'cogseed';
  frames = []; dropReceipt = false; failCancel = false; failManifest = false; manifestHold = undefined; manifestSeen = false;
  server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      manifestSeen = true;
      const answer = () => { res.writeHead(failManifest ? 503 : 200); res.end(JSON.stringify({ ok: true, manifest })); };
      if (manifestHold) manifestHold = answer; else answer();
      return;
    }
    let raw = '';
    req.on('data', b => { raw += b; });
    req.on('end', () => {
      const frame = JSON.parse(raw).envelope;
      frames.push(frame);
      if (dropReceipt && frame.performative !== 'cancel') { req.socket.destroy(); return; }
      res.writeHead(failCancel && frame.performative === 'cancel' ? 503 : 200);
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  endpoint = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  hub = makeHub();
});
afterEach(async () => {
  manifestHold?.();
  await hub.close();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  ['COGSEED_VARIANT_BASE_DIR', 'COGSEED_RUNTIME_VARIANT'].forEach((key, i) => {
    if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i];
  });
  fs.rmSync(scratch, { recursive: true, force: true });
});
const waitFrame = (n: number) => vi.waitFor(() => expect(frames).toHaveLength(n), { timeout: 1000, interval: 5 });

describe('F3a bounded host executions', () => {
  function corruptLedger(kind: 'binding' | 'json') {
    const data = kind === 'json' ? '{broken JSON record\n' : [
      { at: 'now', message_id: 'unrelated-bad', status: 'submitted' },
      { at: 'now', message_id: 'unrelated-bad', kind: 'envelope', peer: 'unrelated',
        envelope: { ...request(), message_id: 'unrelated-bad', session_id: 'unrelated-session', task_id: 'unrelated-task' }, hostBinding: {} },
    ].map(row => JSON.stringify(row)).join('\n') + '\n';
    fs.appendFileSync(outbox.outboxFilePath(), data);
  }

  it.each([
    ['binding', true], ['json', true], ['binding', false], ['json', false],
  ] as const)('F3a QUALITY live reply survives unrelated %s corruption; bound=%s', async (corruption, bound) => {
    await hub.close(); let activeUid = binding.uid; hub = makeHub(() => activeUid);
    const pending = hub.sendAndWait('fake-peer', request(), undefined, bound ? { hostBinding: binding } : {});
    void pending.catch(() => {});
    await waitFrame(1); corruptLedger(corruption);
    expect(outbox.outboxListForReplay()).toEqual([]);
    for (const invalid of [{ sender: { agent_id: 'wrong' } }, { task_id: 'wrong' },
      { recipients: [{ agent_id: 'wrong' }] }, { reply_to: 'wrong' }, { session_id: 'wrong' }]) {
      expect(hub.tryResolveReply(response(invalid))).toBe(true);
      expect(hub.isSessionBusy('s1')).toBe(true);
    }
    activeUid = 'other';
    expect(hub.tryResolveReply(response())).toBe(true);
    expect(hub.isSessionBusy('s1')).toBe(true);
    activeUid = binding.uid;

    const bridge = new P3394BridgeKernel();
    for (const agent_id of ['fake-peer', 'host']) {
      const result = buildP3394BridgeManifest({ agent_id, name: agent_id, description_zh: '', description_en: '', workflow: '', category: 'general' } as never);
      if (!result.ok) throw new Error('fixture manifest');
      bridge.registry.register({ identity: { agent_id, display_name: agent_id }, manifest: result.manifest });
    }
    const runtime = new P3394InMemoryRuntimeAdapter();
    const deliver = vi.spyOn(runtime, 'deliver');
    const executor = new P3394BridgeExecutor({ bridge, runtime, outboundHub: hub });
    expect(executor.execute({ spec_version: 'p3394/1.0', ...response() })).toMatchObject({ ok: true, executed: false });
    expect((await pending).text).toBe('bounded fake task');
    expect(hub.isSessionBusy('s1')).toBe(false);
    for (const [index, reply_to] of ['old-original', 'old-original:cancel'].entries()) {
      expect(executor.execute({ spec_version: 'p3394/1.0', ...response({ message_id: 'orphan-' + index,
        idempotency_key: 'orphan-' + index, task_id: 'old-task', reply_to }) })).toMatchObject({ ok: true, executed: false });
    }
    expect(deliver).not.toHaveBeenCalled();
    const incoming = { spec_version: 'p3394/1.0', ...response({ message_id: 'legitimate-request',
      idempotency_key: 'legitimate-request', task_id: 'new-task', performative: 'request', reply_to: 'conversation-parent' }) };
    const accepted = executor.execute(incoming);
    expect(accepted).toMatchObject({ ok: true, executed: true });
    if (accepted.ok && accepted.task_id) await executor.awaitForward(accepted.task_id);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(outbox.outboxListForReplay()).toEqual([]);
  });

  it.each([['binding', true], ['json', true], ['binding', false], ['json', false]] as const)(
    'F3a QUALITY live owned cancel survives unrelated %s corruption; bound=%s', async (corruption, bound) => {
    const ac = new AbortController();
    const stopped = hub.sendAndWait('fake-peer', request(), undefined, { ...(bound ? { hostBinding: binding } : {}), signal: ac.signal }).catch(e => e);
    await waitFrame(1); corruptLedger(corruption); ac.abort();
    expect(await stopped).toMatchObject({ aborted: true, deliveryPhase: 'uncertain', cancelDelivery: 'delivered' });
    expect(frames).toHaveLength(2);
    expect(frames[1]).toMatchObject({ kind: 'control', performative: 'cancel', session_id: 's1', task_id: 'task1' });
    expect(hub.tryResolveReply(response({ reply_to: frames[1].message_id }))).toBe(true);
    expect(hub.tryResolveReply(response())).toBe(true);
    expect(outbox.outboxListForReplay()).toEqual([]);
  });

  it('persists local-only binding before wire; roundtrips exact envelope and blocks restart replay after ambiguity', async () => {
    dropReceipt = true;
    await expect(hub.sendAndWait('fake-peer', request(), undefined, { hostBinding: binding })).rejects.toMatchObject({ deliveryPhase: 'uncertain' });
    expect(frames).toHaveLength(1);
    expect(hub.tryReservePeerWorkspaceChange('fake-peer')).toBeNull();
    expect(JSON.stringify(frames[0])).not.toContain('hostBinding');
    const found = outbox.outboxFindHostExecution(binding);
    expect(found).toMatchObject({ hostBinding: binding, peer: 'fake-peer', status: 'uncertain', envelope: request() });
    outbox.compactOutboxFile(outbox.outboxFilePath());
    expect(outbox.outboxFindHostExecution(binding)).toEqual(found);
    await hub.close(); hub = makeHub();
    expect(await hub.replayOutbox()).toMatchObject({ replayed: 0 });
    await expect(hub.sendAndWait('fake-peer', { ...request(), message_id: 'replacement' }, undefined, { hostBinding: binding }))
      .rejects.toThrow('p3394_execution_uncertain');
    expect(frames).toHaveLength(1);
  });

  it('known pre-send failure reload reuses exact original envelope for the same host attempt', async () => {
    failManifest = true;
    await expect(hub.sendAndWait('fake-peer', request(), undefined, { hostBinding: binding })).rejects.toMatchObject({ deliveryPhase: 'pre_send', recoveryAllowed: true });
    expect(frames).toHaveLength(0);
    outbox.compactOutboxFile(outbox.outboxFilePath());
    await hub.close(); hub = makeHub(); failManifest = false;
    const retry = hub.sendAndWait('fake-peer', { ...request(), message_id: 'new-m', task_id: 'new-task', idempotency_key: 'new-key' }, undefined, { hostBinding: binding });
    void retry.catch(() => {});
    await waitFrame(1);
    expect(frames[0]).toEqual(request());
    expect(hub.tryResolveReply(response())).toBe(true);
    await retry;
  });

  it('quarantines present-but-malformed binding before and after compaction; absent legacy keeps compatibility', async () => {
    outbox.outboxRecordSubmitted(request(), 'fake-peer');
    const file = outbox.outboxFilePath();
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    for (const bad of [null, {}, { ...binding, uid: '../bad' }, { ...binding, nested: 'yes' }]) {
      const damaged = lines.map(line => line.kind === 'envelope' ? { ...line, hostBinding: bad } : line);
      fs.writeFileSync(file, damaged.map(line => JSON.stringify(line)).join('\n') + '\n');
      expect(outbox.outboxListForReplay()).toEqual([]);
      expect(() => outbox.outboxFindHostExecution(binding)).toThrow('p3394_host_binding');
      outbox.compactOutboxFile(file);
      expect(fs.readFileSync(file, 'utf8')).toContain('hostBinding');
      expect(outbox.outboxListForReplay()).toEqual([]);
      expect((await hub.replayOutbox()).replayed).toBe(0);
    }
    fs.writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
    expect(outbox.outboxListForReplay()).toHaveLength(1);
  });

  it('aborts before send during manifest negotiation without execution or cancellation', async () => {
    manifestHold = () => {};
    const ac = new AbortController();
    const outcome = hub.sendAndWait('fake-peer', request(), undefined, { signal: ac.signal, hostBinding: binding }).catch(e => e);
    await vi.waitFor(() => expect(manifestSeen).toBe(true));
    ac.abort(); manifestHold?.(); manifestHold = undefined;
    expect(await outcome).toMatchObject({ aborted: true, deliveryPhase: 'pre_send' });
    expect(frames).toHaveLength(0);
    expect(hub.isSessionBusy('s1')).toBe(false);
  });

  it('F3a SPEC P2 reports pre-wire Stop persistence failure and quarantines the same binding after reload', async () => {
    manifestHold = () => {};
    const ac = new AbortController();
    const stopped = hub.sendAndWait('fake-peer', request(), undefined, { signal: ac.signal, hostBinding: binding }).catch(e => e);
    await vi.waitFor(() => expect(manifestSeen).toBe(true));
    const file = outbox.outboxFilePath();
    fs.renameSync(file, file + '.saved'); fs.mkdirSync(file);
    ac.abort();
    const stopError = await stopped;
    fs.rmSync(file, { recursive: true }); fs.renameSync(file + '.saved', file);
    manifestHold?.(); manifestHold = undefined;
    await hub.close(); hub = makeHub();
    const original = outbox.outboxFindHostExecution(binding);
    const retryError = await hub.sendAndWait('fake-peer', request(), undefined, { hostBinding: binding }).catch(e => e);
    expect(stopError).toMatchObject({ message: 'p3394_cancel_persistence_failed', aborted: true, deliveryPhase: 'pre_send' });
    expect(retryError.message).toBe('p3394_execution_uncertain');
    expect(frames).toHaveLength(0);
    expect(outbox.outboxFindHostExecution(binding)).toEqual(original);
    expect(original).toMatchObject({ hostBinding: binding, envelope: request(), status: 'submitted' });
    expect(outbox.outboxListForReplay()).toEqual([]);
  }, 1500);

  it('cancels original task via channel/outbox and consumes ACK separately from late original reply', async () => {
    const ac = new AbortController();
    const outcome = hub.sendAndWait('fake-peer', request(), undefined, { signal: ac.signal, hostBinding: binding }).catch(e => e);
    await waitFrame(1); ac.abort(); await waitFrame(2);
    expect(await outcome).toMatchObject({ aborted: true, cancelDelivery: 'delivered', deliveryPhase: 'uncertain' });
    const cancel = frames[1];
    expect(cancel).toMatchObject({ kind: 'control', performative: 'cancel', task_id: 'task1', session_id: 's1' });
    expect(cancel.message_id).not.toBe('m1');
    expect(hub.isSessionBusy('s1')).toBe(false);
    expect(hub.tryResolveReply(response({ reply_to: cancel.message_id, task_id: 'wrong' }))).toBe(false);
    expect(hub.tryResolveReply(response({ reply_to: cancel.message_id, sender: { agent_id: 'wrong' } }))).toBe(false);
    expect(hub.tryResolveReply(response({ reply_to: cancel.message_id }))).toBe(true);
    expect(hub.tryResolveReply(response())).toBe(true);
    outbox.compactOutboxFile(outbox.outboxFilePath());
    await hub.close(); hub = makeHub();
    expect(hub.tryResolveReply(response({ reply_to: cancel.message_id }))).toBe(true);
    expect(hub.tryResolveReply(response())).toBe(true);
    await hub.cancelHostExecution(binding);
    expect(frames[2]).toEqual(cancel);
  });

  it('rejects wrong local account and mismatched peer at the host boundary', async () => {
    await expect(hub.sendAndWait('fake-peer', request(), undefined, { hostBinding: { ...binding, uid: 'other' } })).rejects.toThrow('p3394_host_binding');
    await expect(hub.sendAndWait('fake-peer', { ...request(), recipients: [{ agent_id: 'wrong' }] }, undefined, { hostBinding: binding })).rejects.toThrow('p3394_host_binding');
    expect(frames).toHaveLength(0);
  });

  it('does not let wrong peer/task/recipient ACK settle an active bound execution', async () => {
    const outcome = hub.sendAndWait('fake-peer', request(), undefined, { hostBinding: binding });
    void outcome.catch(() => {});
    await waitFrame(1);
    for (const bad of [{ sender: { agent_id: 'other' } }, { task_id: 'other' }, { recipients: [{ agent_id: 'other' }] }, { reply_to: 'm1:cancel' }]) {
      expect(hub.tryResolveReply(response(bad))).toBe(false);
      expect(hub.isSessionBusy('s1')).toBe(true);
    }
    expect(hub.tryResolveReply(response())).toBe(true);
    expect((await outcome).text).toBe('bounded fake task');
  });

  it('reports cancellation delivery failure without claiming remote termination', async () => {
    failCancel = true;
    const ac = new AbortController();
    const outcome = hub.sendAndWait('fake-peer', request(), undefined, { signal: ac.signal, hostBinding: binding }).catch(e => e);
    await waitFrame(1); ac.abort();
    expect(await outcome).toMatchObject({ aborted: true, cancelDelivery: 'failed', deliveryPhase: 'uncertain' });
    expect(outbox.outboxFindHostExecution(binding)).toMatchObject({ status: 'cancelled', hostBinding: binding, envelope: request() });
    // Unconfirmed cancellation must keep the peer workspace reserved: the
    // previous CLI turn may still be running.
    expect(hub.isPeerBusy('fake-peer')).toBe(true);
    expect(hub.tryReservePeerWorkspaceChange('fake-peer')).toBeNull();
  });

  it('releases workspace admission after a delivered cancel', async () => {
    const ac = new AbortController();
    const outcome = hub.sendAndWait('fake-peer', request(), undefined, { signal: ac.signal, hostBinding: binding }).catch(e => e);
    await waitFrame(1); ac.abort();
    expect(await outcome).toMatchObject({ aborted: true, cancelDelivery: 'delivered', deliveryPhase: 'uncertain' });
    await waitFrame(2);
    expect(outbox.outboxFindHostExecution(binding)).toMatchObject({ status: 'cancelled' });
    expect(outbox.outboxListRecords().some(record => record.cancelFor === 'm1' && record.status === 'completed')).toBe(true);
    // The gateway accepted the cancel control frame, so the cancelled turn no
    // longer wedges the shared workspace for the next turn.
    expect(hub.isPeerBusy('fake-peer')).toBe(false);
    const reservation = hub.tryReservePeerWorkspaceChange('fake-peer');
    expect(reservation).not.toBeNull();
    reservation?.release();
  });

  it('rechecks active account after negotiation and never sends using a switched account', async () => {
    await hub.close(); let activeUid = binding.uid; hub = makeHub(() => activeUid);
    manifestHold = () => {};
    const outcome = hub.sendAndWait('fake-peer', request(), undefined, { hostBinding: binding }).catch(e => e);
    await vi.waitFor(() => expect(manifestSeen).toBe(true));
    activeUid = 'other'; manifestHold?.(); manifestHold = undefined;
    expect(await outcome).toMatchObject({ deliveryPhase: 'pre_send' });
    expect(frames).toHaveLength(0);
  });

  it('late original and cancel ACK cannot settle a newer waiter in the same session', async () => {
    const ac = new AbortController();
    const stopped = hub.sendAndWait('fake-peer', request(), undefined, { signal: ac.signal, hostBinding: binding }).catch(e => e);
    await waitFrame(1); ac.abort(); await stopped;
    const next = { ...request(), message_id: 'm2', task_id: 'task2', idempotency_key: 'i2' };
    const pending = hub.sendAndWait('fake-peer', next, undefined, { hostBinding: { ...binding, turnId: 't2', executionId: 'turn-t2' } });
    void pending.catch(() => {});
    await waitFrame(3);
    expect(hub.tryResolveReply(response())).toBe(true);
    expect(hub.tryResolveReply(response({ reply_to: 'm1:cancel' }))).toBe(true);
    expect(hub.isSessionBusy('s1')).toBe(true);
    expect(hub.tryResolveReply(response({ reply_to: 'm2', task_id: 'task2' }))).toBe(true);
    await pending;
  });

  it('fails promptly before wire when the write-ahead marker cannot be persisted', async () => {
    manifestHold = () => {};
    const outcome = hub.sendAndWait('fake-peer', request(), undefined, { hostBinding: binding }).catch(e => e);
    await vi.waitFor(() => expect(manifestSeen).toBe(true));
    const file = outbox.outboxFilePath();
    fs.renameSync(file, file + '.saved'); fs.mkdirSync(file);
    manifestHold?.(); manifestHold = undefined;
    const error = await outcome;
    expect(error.message).toContain('EISDIR');
    expect(error.deliveryPhase).toBe('pre_send');
    expect(frames).toHaveLength(0);
    expect(hub.isSessionBusy('s1')).toBe(false);
  }, 1500);

  it('reservation transfers signal and host binding and releases only its own admission', async () => {
    const reservation = hub.tryReservePeerWorkspaceChange('fake-peer')!;
    const ac = new AbortController(); ac.abort();
    await expect(reservation.sendAndWait(request(), undefined, { signal: ac.signal, hostBinding: binding })).rejects.toMatchObject({ aborted: true });
    expect(frames).toHaveLength(0);
    expect(hub.tryReservePeerWorkspaceChange('fake-peer')).not.toBeNull();
  });
});
