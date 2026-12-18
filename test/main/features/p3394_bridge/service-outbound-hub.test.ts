/** Real hub/outbox/HTTP + fixture signed peer. No real account, grant or model. */
import { beforeEach, afterEach, expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import { P3394OutboundHub } from '../../../../src/main/features/p3394_bridge/outbound-hub';
import { outboxListRecords, outboxListForReplay, compactOutboxFile, outboxFilePath } from '../../../../src/main/features/p3394_bridge/outbound-outbox';
import { publicServiceAgentId, signServiceChallenge, signServiceEnvelope, verifyServiceEnvelope, type ServicePeerPin } from '../../../../src/main/features/p3394_bridge/service-identity';
import { buildP3394BridgeManifest } from '../../../../src/main/features/p3394_bridge/manifest';
import type { P3394Envelope } from '../../../../src/main/features/p3394_bridge/envelope';

const pair = crypto.generateKeyPairSync('ed25519');
const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const caller = { accountId: 'cs_owner', botId: 'bot-a', applicationId: 'cogseed' };
let pin: ServicePeerPin;
let server: http.Server;
let hub: P3394OutboundHub;
let scratch: string;
let previous: string | undefined;
let allowed: boolean;
let revokeOnManifest: boolean;
let losePost: boolean;
let frames: Array<{ envelope: P3394Envelope; proof: any }>;
let manifests: number;
let onPost: ((envelope: P3394Envelope) => void) | undefined;
const manifestResult = buildP3394BridgeManifest({ agent_id: 'cogseed', name: 'Fixture app', description_zh: '', description_en: '', workflow: '', category: 'general' } as never);
if (!manifestResult.ok) throw new Error('fixture manifest');
const manifest = manifestResult.manifest;
const wire = (id = 'one', identity = caller): P3394Envelope => ({ spec_version: 'p3394/1.0', message_id: id, idempotency_key: id,
  task_id: 'task-' + id, session_id: 'session-' + id, kind: 'task', performative: 'request',
  sender: { agent_id: publicServiceAgentId(identity) }, recipients: [{ agent_id: publicServiceAgentId(pin) }],
  extensions: { service_capability: 'workspace.summary.read.v1', service_grant_id: 'fixture-grant', service_scope_digest: 'a'.repeat(64) }, payload: { parts: [{ type: 'text', text: 'synthetic summary' }] } });
const delivery = (identity = caller) => ({ uid: 'owner', pin,
  serviceBinding: { version: 1 as const, uid: 'owner', cid: 'local-conversation', actorId: identity.botId, nativeTaskId: 'native-task',
    requestId: 'req-native', sourceMessageId: 'source-message', turnId: 'native-turn', callId: 'actual-call',
    grantId: 'fixture-grant', scopeDigest: 'a'.repeat(64), direction: 'request' as const },
  authorize: async () => { if (!allowed) throw new Error('service_not_authorized'); },
  dial: { endpoints: [pin.endpoint], bearerToken: 'fixture-token', expected_identity: 'cogseed', expected_service_identity: pin,
    signServiceEnvelope: async (envelope: P3394Envelope, endpoint: string) => signServiceEnvelope(envelope, identity, pin, endpoint, privateKey) } });
const sendOnce = (env: P3394Envelope, options?: ReturnType<typeof delivery>) => hub.sendOnce(publicServiceAgentId(pin), env, undefined, undefined, options);

beforeEach(async () => {
  previous = process.env.COGSEED_VARIANT_BASE_DIR;
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'service-hub-'));
  process.env.COGSEED_VARIANT_BASE_DIR = scratch;
  allowed = true; revokeOnManifest = false; losePost = false; frames = []; manifests = 0; onPost = undefined;
  server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      manifests++;
      const challenge = String(req.headers['x-p3394-identity-challenge'] || '');
      if (revokeOnManifest) allowed = false;
      res.writeHead(200); res.end(JSON.stringify({ ok: true, manifest,
        ...(challenge ? { identity_proof: signServiceChallenge(pin, challenge, privateKey) } : {}) }));
      return;
    }
    let raw = ''; req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const env = JSON.parse(raw).envelope as P3394Envelope;
      const header = req.headers['x-p3394-bot-proof'];
      const proof = typeof header === 'string' ? JSON.parse(Buffer.from(header, 'base64').toString('utf8')) : null;
      frames.push({ envelope: env, proof });
      onPost?.(env);
      if (losePost) { req.socket.destroy(); return; }
      res.writeHead(200); res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  pin = { id: 'fixture-pin', ownerAccountId: 'cs_owner', accountId: 'cs_peer', botId: 'bot-b', applicationId: 'cogseed',
    endpoint: 'http://127.0.0.1:' + (server.address() as { port: number }).port, publicKey, contactGeneration: 1, confirmedAt: '2026-12-02T00:00:00Z' };
  hub = new P3394OutboundHub({ userId: () => 'owner', replyTimeoutMs: 300,
    listPeers: () => [{ identity: { agent_id: publicServiceAgentId(pin), display_name: 'Fixture BOT' }, aliases: [],
      endpoints: [pin.endpoint], manifest, expected_identity: 'cogseed', service_pin_id: pin.id, updated_at: 'now' } as never] });
});
afterEach(async () => {
  await hub.close(); server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  if (previous === undefined) delete process.env.COGSEED_VARIANT_BASE_DIR; else process.env.COGSEED_VARIANT_BASE_DIR = previous;
  fs.rmSync(scratch, { recursive: true, force: true });
});

it('refuses a service peer without host service admission before negotiation or persistence', async () => {
  await expect(sendOnce(wire())).rejects.toThrow('service_host_admission_required');
  expect(manifests).toBe(0); expect(frames).toEqual([]); expect(outboxListRecords()).toEqual([]);
});
it('uses the host signed dial on the existing sendOnce/outbox path and accepts app plus pinned BOT negotiation', async () => {
  const env = wire(); await sendOnce(env, delivery());
  expect(frames).toHaveLength(1);
  expect(verifyServiceEnvelope(env, frames[0].proof, { ...pin, ...caller }, pin, pin.endpoint)).toBe(true);
  expect(outboxListRecords()).toMatchObject([{ message_id: env.message_id, status: 'completed' }]);
  expect(outboxListForReplay()).toEqual([]);
});
it('rechecks asynchronous host authorization after negotiation and keeps service records out of generic replay', async () => {
  revokeOnManifest = true;
  await expect(sendOnce(wire(), delivery())).rejects.toThrow('service_not_authorized');
  expect(manifests).toBe(1); expect(frames).toEqual([]); expect(outboxListForReplay()).toEqual([]);
});
it('never shares a caller signer between two simultaneous BOTs targeting the same peer', async () => {
  const other = { ...caller, botId: 'bot-c' };
  await Promise.all([sendOnce(wire('one'), delivery()), sendOnce(wire('two', other), delivery(other))]);
  expect(frames).toHaveLength(2);
  for (const frame of frames) {
    expect(frame.envelope.sender.agent_id).toBe(publicServiceAgentId(frame.proof.identity));
    expect(verifyServiceEnvelope(frame.envelope, frame.proof, { ...pin, ...frame.proof.identity }, pin, pin.endpoint)).toBe(true);
  }
  expect(manifests).toBe(2);
});
it('retains an uncertain service wire through compaction and never adopts it into legacy resend', async () => {
  losePost = true;
  await expect(sendOnce(wire(), delivery())).rejects.toMatchObject({ deliveryPhase: 'uncertain' });
  expect(frames).toHaveLength(1); expect(outboxListRecords()[0].status).toBe('uncertain');
  compactOutboxFile(outboxFilePath());
  expect(outboxListRecords()[0].status).toBe('uncertain'); expect(outboxListForReplay()).toEqual([]);
});
it('refuses a second service send for an uncertain wire and treats a delivered duplicate as idempotent', async () => {
  const env = wire(); await sendOnce(env, delivery());
  await sendOnce(env, delivery());
  expect(frames).toHaveLength(1);
  await expect(sendOnce({ ...env, payload: { parts: [{ type: 'text', text: 'different work' }] } }, delivery())).rejects.toThrow('service_wire_conflict');
  losePost = true;
  const pending = wire('uncertain');
  await expect(sendOnce(pending, delivery())).rejects.toMatchObject({ deliveryPhase: 'uncertain' });
  losePost = false;
  await expect(sendOnce(pending, delivery())).rejects.toMatchObject({ deliveryPhase: 'uncertain' });
  expect(frames).toHaveLength(2);
});
it('keeps signed sendAndWait attached until an exact original terminal and does not accept missing reply_to', async () => {
  const env = wire();
  let dispatches = 0;
  const pending = hub.sendAndWait(publicServiceAgentId(pin), env, undefined, { serviceDelivery: delivery(), onDispatched: () => { dispatches++; } });
  const observed = pending.then(value => value, error => { throw error; });
  // Waiting on the real HTTP receipt rather than an arbitrary delay.
  await new Promise<void>((resolve, reject) => {
    const started = Date.now();
    const probe = () => frames.length ? resolve() : Date.now() - started > 1000 ? reject(new Error('no HTTP request')) : setTimeout(probe, 5);
    probe();
  });
  expect(dispatches).toBe(1);
  const reply: P3394Envelope = { ...env, message_id: 'reply', idempotency_key: 'reply', kind: 'message', performative: 'response',
    extensions: { service_result: { status: 'completed', grant_id: 'fixture-grant', scope_digest: 'a'.repeat(64) } },
    sender: { agent_id: publicServiceAgentId(pin) }, recipients: [env.sender], payload: { parts: [{ type: 'text', text: 'finished' }] } };
  hub.tryResolveReply(reply);
  expect(hub.isSessionBusy(env.session_id)).toBe(true);
  hub.tryResolveReply({ ...reply, reply_to: env.message_id, performative: 'request' });
  expect(hub.isSessionBusy(env.session_id)).toBe(true);
  hub.tryResolveReply({ ...reply, reply_to: env.message_id, extensions: { service_result: { status: 'waiting_input', grant_id: 'fixture-grant', scope_digest: 'a'.repeat(64) } } });
  expect(hub.isSessionBusy(env.session_id)).toBe(true);
  hub.tryResolveReply({ ...reply, reply_to: env.message_id, extensions: { service_result: { status: ['failed'], grant_id: 'fixture-grant', scope_digest: 'a'.repeat(64) } } });
  expect(hub.isSessionBusy(env.session_id)).toBe(true);
  hub.tryResolveReply({ ...reply, reply_to: env.message_id, extensions: { service_result: { status: 'completed', grant_id: 'other-grant', scope_digest: 'a'.repeat(64) } } });
  expect(hub.isSessionBusy(env.session_id)).toBe(true);
  hub.tryResolveReply({ ...reply, reply_to: env.message_id });
  expect((await observed).text).toBe('finished');
  expect(outboxListRecords()[0].serviceTerminal).toMatchObject({ version: 1, envelope: { message_id: 'reply' }, text: 'finished' });
});
it('requires real native call ownership rather than a supplied signer alone and retains it on disk', async () => {
  const missing = { ...delivery(), serviceBinding: undefined };
  await expect(sendOnce(wire(), missing as never)).rejects.toThrow('service_native_binding_required');
  expect(outboxListRecords()).toEqual([]);
  const admitted = delivery(); await sendOnce(wire(), admitted);
  expect(outboxListRecords()[0].serviceBinding).toEqual(admitted.serviceBinding);
  compactOutboxFile(outboxFilePath());
  expect(outboxListRecords()[0].serviceBinding).toEqual(admitted.serviceBinding);
  expect(outboxListForReplay()).toEqual([]);
});
it('refuses a native response binding on a request wire before persisting another ownership shape', async () => {
  const options = delivery();
  await expect(sendOnce(wire(), { ...options, serviceBinding: { ...options.serviceBinding, direction: 'response' } } as never)).rejects.toThrow('service_binding_invalid');
  expect(frames).toEqual([]); expect(outboxListRecords()).toEqual([]);
});
it('retains an exact late signed terminal after the original waiter closes without resending or executing a new task', async () => {
  const env = wire();
  const pending = hub.sendAndWait(publicServiceAgentId(pin), env, undefined, { serviceDelivery: delivery() });
  const outcome = pending.catch(error => error);
  await new Promise<void>((resolve, reject) => {
    const started = Date.now(); const probe = () => frames.length ? resolve() : Date.now() - started > 1000 ? reject(new Error('no wire')) : setTimeout(probe, 5); probe();
  });
  await hub.close(); expect(await outcome).toMatchObject({ deliveryPhase: 'uncertain' });
  hub = new P3394OutboundHub({ userId: () => 'owner', listPeers: () => [] });
  const reply: P3394Envelope = { ...env, message_id: 'late', idempotency_key: 'late', kind: 'message', performative: 'response', reply_to: env.message_id,
    sender: { agent_id: publicServiceAgentId(pin) }, recipients: [env.sender], payload: { parts: [{ type: 'text', text: 'late genuine result' }] },
    extensions: { service_result: { status: 'completed', grant_id: 'fixture-grant', scope_digest: 'a'.repeat(64) } } };
  expect(hub.tryResolveReply({ ...reply, task_id: 'wrong-task' })).toBe(false);
  expect(hub.tryResolveReply(reply)).toBe(true);
  expect(outboxListRecords()[0]).toMatchObject({ status: 'completed', serviceTerminal: { text: 'late genuine result' } });
  expect(hub.tryResolveReply(reply)).toBe(true);
  compactOutboxFile(outboxFilePath());
  expect(outboxListRecords()[0].serviceTerminal).toMatchObject({ text: 'late genuine result' });
  expect(frames).toHaveLength(1); expect(outboxListForReplay()).toEqual([]);
});
it('does not acknowledge HTTP dispatch when final service signing authorization refuses the POST', async () => {
  let dispatches = 0;
  const options = delivery();
  const original = options.dial.signServiceEnvelope;
  options.dial.signServiceEnvelope = async (...args) => { const proof = await original(...args); allowed = false; return proof; };
  await expect(hub.sendAndWait(publicServiceAgentId(pin), wire(), undefined, { serviceDelivery: options, onDispatched: () => { dispatches++; } })).rejects.toBeInstanceOf(Error);
  expect(manifests).toBe(1); expect(frames).toEqual([]); expect(dispatches).toBe(0);
});
it('retains an older exact terminal while a newer call waits on the same session without settling the new waiter', async () => {
  const old = wire();
  await sendOnce(old, delivery()); // The actual original wire exists; late reply comes after delivery-only admission.
  const next = { ...wire('next'), session_id: old.session_id };
  const options = delivery(); options.serviceBinding.callId = 'second-actual-call';
  const pending = hub.sendAndWait(publicServiceAgentId(pin), next, undefined, { serviceDelivery: options });
  const outcome = pending.catch(error => error);
  await new Promise<void>((resolve, reject) => {
    const started = Date.now(); const probe = () => frames.length === 2 ? resolve() : Date.now() - started > 1000 ? reject(new Error('no second wire')) : setTimeout(probe, 5); probe();
  });
  const reply = (original: P3394Envelope): P3394Envelope => ({ ...original, message_id: 'reply-' + original.message_id, idempotency_key: 'reply-' + original.message_id,
    kind: 'message', performative: 'response', reply_to: original.message_id, sender: { agent_id: publicServiceAgentId(pin) }, recipients: [original.sender],
    payload: { parts: [{ type: 'text', text: 'actual ' + original.message_id }] },
    extensions: { service_result: { status: 'completed', grant_id: 'fixture-grant', scope_digest: 'a'.repeat(64) } } });
  expect(hub.tryResolveReply(reply(old))).toBe(true);
  expect(outboxListRecords().find(row => row.message_id === old.message_id)?.serviceTerminal?.text).toBe('actual one');
  expect(hub.isSessionBusy(next.session_id)).toBe(true);
  hub.tryResolveReply(reply(next)); expect((await outcome).text).toBe('actual next');
});
it('keeps a verified fast terminal monotonic when the original POST ACK later appends sent/completed', async () => {
  onPost = original => {
    expect(hub.tryResolveReply({ ...original, message_id: 'fast-terminal', idempotency_key: 'fast-terminal',
      kind: 'message', performative: 'response', reply_to: original.message_id,
      sender: { agent_id: publicServiceAgentId(pin) }, recipients: [original.sender], payload: { parts: [{ type: 'text', text: 'fast result' }] },
      extensions: { service_result: { status: 'completed', grant_id: 'fixture-grant', scope_digest: 'a'.repeat(64) } } })).toBe(true);
  };
  await sendOnce(wire(), delivery());
  expect(outboxListRecords()[0].serviceTerminal?.text).toBe('fast result');
  compactOutboxFile(outboxFilePath());
  expect(outboxListRecords()[0].serviceTerminal?.text).toBe('fast result');
});
