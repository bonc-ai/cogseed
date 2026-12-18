/** DS06 local two-user journey. Real service stores, signatures, contact fences,
 * receiver association, guest bus/controller and durable native terminal reader.
 * Hub login, OS secret storage, model facade and HTTP request socket are fixed
 * fixture boundaries. No listener, product model or real user data is touched.
 */
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { EventEmitter } from 'node:events';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';
import type { P3394Envelope } from '../../../../src/main/features/p3394_bridge/envelope';

const callerUid = 'ds06-caller', receiverUid = 'ds06-receiver';
const callerBot = 'caller-bot', otherCallerBot = 'other-caller-bot', receiverBot = 'receiver-bot';
const endpoint = { caller: 'https://ds06-caller.invalid', receiver: 'https://ds06-receiver.invalid' };
const fixture = vi.hoisted(() => ({
  identities: new Map<string, { accountId: string; sessionId: string; generation: number }>(),
  calls: [] as Array<{ uid: string; input: any; options: any }>,
}));
vi.mock('../../../../src/main/features/hub_account/transport', () => ({
  currentHubIdentity: (uid: string) => fixture.identities.get(uid) ?? null,
  isHubIdentityCurrent: (uid: string, scope: unknown) => fixture.identities.get(uid) === scope,
}));
vi.mock('../../../../src/main/util/local-secret-store', () => ({
  encryptLocalSecret: (_context: unknown, value: string) => Buffer.from(value).toString('base64'),
  decryptLocalSecret: (_context: unknown, value: string) => Buffer.from(value, 'base64').toString(),
}));
vi.mock('../../../../src/main/features/cogseed_runtime', () => ({ cogseedAgentRuntime: {
  async *run(uid: string, input: any, options: any) {
    fixture.calls.push({ uid, input, options });
    const store = await import('../../../../src/main/features/cogseed_runtime/store');
    const runId = 'run_ds06_guest';
    const event: any = { type: 'result', request_id: input.request_id,
      runtime_session_id: input.runtime_session_id, status: 'completed',
      text: 'Synthetic summary from the approved guest run', metadata: { runtime_run_id: runId } };
    await store.writeRuntimeRunMeta(uid, runId, { run_id: runId, request_id: input.request_id,
      runtime_session_id: input.runtime_session_id, status: 'completed', created_at: new Date().toISOString() });
    await store.appendRuntimeRunEvent(uid, runId, event);
    yield event;
  },
  async shutdown() {},
} }));

let root: string, previousRoot: string | undefined, previousVariant: string | undefined;
let receiver: import('../../../../src/main/features/p3394_bridge/service-receiver').P3394ServiceReceiver | undefined;
let responseHub: import('../../../../src/main/features/p3394_bridge/outbound-hub').P3394OutboundHub | undefined;
beforeEach(async () => {
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  previousVariant = process.env.COGSEED_VARIANT_BASE_DIR;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ds06-two-user-')));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  process.env.COGSEED_VARIANT_BASE_DIR = root;
  vi.resetModules(); fixture.calls = []; fixture.identities.clear(); receiver = undefined; responseHub = undefined;
  fixture.identities.set(callerUid, { accountId: 'cs_ds06_caller', sessionId: 'fixture-caller', generation: 1 });
  fixture.identities.set(receiverUid, { accountId: 'cs_ds06_receiver', sessionId: 'fixture-receiver', generation: 1 });
  (await import('../../../../src/main/features/users')).activateUser(receiverUid);
  const paths = await import('../../../../src/main/paths');
  for (const [uid, bot, peer] of [[callerUid, callerBot, 'cs_ds06_receiver'], [callerUid, otherCallerBot, 'cs_ds06_receiver'], [receiverUid, receiverBot, 'cs_ds06_caller']]) {
    const file = paths.agentDefinitionFile(uid, bot);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ agent_id: bot, name: 'Same visible BOT name', enabled: true,
      workflow: 'Summarize approved material only', runtime: { kind: 'in_process' }, skill_list: ['private-skill'] }));
    const contacts = paths.userContactsFile(uid);
    fs.mkdirSync(path.dirname(contacts), { recursive: true });
    fs.writeFileSync(contacts, JSON.stringify({ version: 1, contacts: [{ userId: peer,
      name: 'Same visible account name', addedAt: new Date().toISOString() }] }));
  }
  fs.mkdirSync(path.join(root, 'approved'));
  fs.writeFileSync(path.join(root, 'approved', 'input.txt'), 'Synthetic permitted material');
});
afterEach(async () => {
  receiver?.close(); await responseHub?.close();
  await drainMainRuntimeForTest(callerUid, receiverUid);
  vi.restoreAllMocks();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  if (previousVariant === undefined) delete process.env.COGSEED_VARIANT_BASE_DIR;
  else process.env.COGSEED_VARIANT_BASE_DIR = previousVariant;
  fs.rmSync(root, { recursive: true, force: true });
});

async function paired() {
  const auth = await import('../../../../src/main/features/contacts/service-authorizations');
  const owner = await import('../../../../src/main/features/p3394_bridge/service-execution-grants');
  const identity = await import('../../../../src/main/features/p3394_bridge/service-identity');
  const admission = await import('../../../../src/main/features/p3394_bridge/service-admission');
  const callerKey = await auth.provisionServiceBot(callerUid, callerBot);
  const receiverKey = await auth.provisionServiceBot(receiverUid, receiverBot);
  const receivingPin = await auth.confirmServicePeer(receiverUid, { peerAccountId: callerKey.accountId,
    peerBotId: callerBot, endpoint: endpoint.caller, applicationId: 'cogseed', publicKey: callerKey.publicKey,
    confirmation: 'owner-confirmed' });
  const sendingPin = await auth.confirmServicePeer(callerUid, { peerAccountId: receiverKey.accountId,
    peerBotId: receiverBot, endpoint: endpoint.receiver, applicationId: 'cogseed', publicKey: receiverKey.publicKey,
    confirmation: 'owner-confirmed' });
  const senderFor = (botId: string, isCurrent = () => true) => admission.createServiceSendAdmission(callerUid, async () => ({
    callerBotId: botId, callerPublicAgentId: identity.publicServiceAgentId({ accountId: callerKey.accountId, botId, applicationId: 'cogseed' }),
    rootTaskId: 'fixture-original-caller-task', isCurrent,
  }));
  const sender = senderFor(callerBot);
  const selection = { pinId: receivingPin.id, targetBotId: receiverBot, capability: owner.SERVICE_EXECUTION_CAPABILITY,
    workspace: path.join(root, 'approved'), expiresAt: new Date(Date.now() + 120_000).toISOString() };
  return { auth, owner, identity, admission, callerKey, receiverKey, receivingPin, sendingPin, sender, senderFor, selection };
}
async function approved() {
  const f = await paired();
  const preview = await f.owner.previewServiceExecutionGrant(receiverUid, f.selection, () => {});
  const grant = await f.owner.confirmServiceExecutionGrant(receiverUid, { ...f.selection,
    expectedPreviewSnapshot: preview.snapshot, confirmation: 'owner-confirmed' }, () => {});
  const ownerFeature = await import('../../../../src/main/features/a2a/service-approval');
  const users = await import('../../../../src/main/features/users');
  users.activateUser(callerUid);
  try { await ownerFeature.importServiceOwnerReceipt(callerUid, { pinId: f.sendingPin.id, receipt: grant.receipt }, () => {}); }
  finally { users.activateUser(receiverUid); }
  const target = { accountId: f.receiverKey.accountId, botId: receiverBot, applicationId: 'cogseed' };
  const wire: P3394Envelope = { spec_version: 'p3394/1.0', message_id: 'ds06-original-call',
    idempotency_key: 'ds06-original-call', task_id: 'ds06-original-task', session_id: 'ds06-original-session',
    kind: 'task', performative: 'request', sender: { agent_id: f.identity.publicServiceAgentId(f.receivingPin) },
    recipients: [{ agent_id: f.identity.publicServiceAgentId(target) }],
    payload: { parts: [{ type: 'text', text: 'Summarize only approved material' }] },
    extensions: { service_capability: f.selection.capability, service_grant_id: grant.receipt.grant.id,
      service_scope_digest: grant.execution.scopeDigest } };
  const incoming = { kind: 'service-bot' as const, pin: f.receivingPin, target };
  return { ...f, grant, wire, incoming };
}

it('DS06 RED: scope-less execution receipts never make a BOT discoverable as executable', async () => {
  const f = await paired();
  expect(await f.sender.list(f.selection.capability)).toEqual([]);
  // Compatibility approval is deliberately allowed to exist, but cannot stand
  // in for the separate exact-workspace execution preview and owner confirmation.
  const legacy = await f.auth.approveServiceGrant(receiverUid, { ...f.selection, confirmation: 'owner-confirmed' });
  expect(legacy.grant).not.toHaveProperty('scopeDigest');
  await f.auth.importServiceGrantReceipt(callerUid, f.sendingPin.id, legacy);
  expect(await f.auth.hasOutboundServiceGrant(callerUid, f.sendingPin.id, callerBot, f.selection.capability)).toBe(true);
  expect(await f.auth.listOutboundServiceExecutionGrantReferences(callerUid, callerBot, f.selection.capability, () => {})).toEqual([]);
  expect(await f.sender.list(f.selection.capability)).toEqual([]);
});

it('DS06 exact owner scope reaches guest Runtime, signed original terminal, reopen and revoke', async () => {
  const f = await approved();
  expect((await f.sender.list(f.selection.capability)).map(pin => pin.id)).toEqual([f.sendingPin.id]);
  expect(await f.auth.isServiceGranted(callerUid, f.sendingPin.id, callerBot, f.selection.capability)).toBe(false);
  expect(JSON.stringify(f.grant.receipt)).not.toContain(f.selection.workspace);
  const send = await f.sender.admit({ pinId: f.sendingPin.id, capability: f.selection.capability,
    envelope: f.wire, bearerToken: 'synthetic-existing-transport' });
  const proof = await send.dial.signServiceEnvelope!(f.wire, endpoint.receiver);
  const verifier = f.admission.createServiceHttpIdentity(receiverUid, () => endpoint.receiver, () => {});
  const incoming = await verifier.verify(f.wire, proof);
  expect(incoming).toMatchObject(f.incoming);
  expect(await verifier.verify(f.wire, proof)).toBeNull();
  const remote = await import('../../../../src/main/features/p3394_bridge/remote-nodes');
  expect(remote.addRemoteNode({ endpoint: endpoint.caller, token: 'fixture-transport', expected_identity: 'cogseed' }).ok).toBe(true);
  const manifestResult = (await import('../../../../src/main/features/p3394_bridge/manifest')).buildP3394BridgeManifest({
    agent_id: 'cogseed', name: 'Fixture', description_zh: '', description_en: '', workflow: '', category: 'general',
  } as never);
  if (!manifestResult.ok) throw new Error('fixture_manifest_invalid');
  const frames: Array<{ wire: P3394Envelope; proof: any }> = [];
  const callerSigner = await f.auth.localServiceSigningKey(callerUid, callerBot);
  const { P3394HttpChannel } = await import('../../../../src/main/features/p3394_bridge/http-channel');
  vi.spyOn(P3394HttpChannel.prototype as any, 'requestFor').mockImplementation((_url, method, _path, dial, signature) => {
    const request: any = new EventEmitter(); request.setTimeout = () => {}; request.destroy = () => {};
    request.end = (body?: string) => {
      if (method === 'POST') frames.push({ wire: JSON.parse(body!).envelope, proof: signature });
      const response: any = new EventEmitter(); response.statusCode = 200;
      queueMicrotask(() => { request.emit('response', response);
        response.emit('data', Buffer.from(JSON.stringify(method === 'GET' ? { ok: true,
          manifest: manifestResult.manifest, identity_proof: f.identity.signServiceChallenge(f.receivingPin,
            (dial as any).serviceChallenge, callerSigner!.privateKey) } : { ok: true })));
        response.emit('end'); });
    };
    return request;
  });
  const { P3394OutboundHub } = await import('../../../../src/main/features/p3394_bridge/outbound-hub');
  responseHub = new P3394OutboundHub({ userId: () => receiverUid, listPeers: () => [{
    identity: { agent_id: f.identity.publicServiceAgentId(f.receivingPin), display_name: 'Same visible BOT name' },
    aliases: [], endpoints: [endpoint.caller], manifest: manifestResult.manifest,
    service_pin_id: f.receivingPin.id, updated_at: 'fixture',
  } as never] });
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const { P3394ServiceReceiver } = await import('../../../../src/main/features/p3394_bridge/service-receiver');
  const { P3394ServiceAssociationStore } = await import('../../../../src/main/features/p3394_bridge/service-execution-associations');
  receiver = new P3394ServiceReceiver({ userId: receiverUid, assertCurrent: () => {}, bus,
    sendOnce: responseHub.sendOnce.bind(responseHub) });
  await receiver.receive(f.wire, incoming!);
  const ledger = new P3394ServiceAssociationStore({ assertCurrent: () => {} });
  const row = (await ledger.read(receiverUid)).calls[0];
  await vi.waitFor(() => expect(bus.isQuiescent(receiverUid, row.conversationId!)).toBe(true));
  await receiver.recover();
  await vi.waitFor(() => expect(frames).toHaveLength(1));
  expect(fixture.calls).toHaveLength(1);
  expect(fixture.calls[0]).toMatchObject({ uid: receiverUid, input: { service_execution: true,
    agent_id: receiverBot, working_dir: f.selection.workspace, allowed_skill_ids: [], attachments: [],
    request_id: 'req-groupchat-turn-' + row.call.dispatchTurnId } });
  expect(fixture.calls[0].options.allowedRoots).toEqual([f.selection.workspace]);
  const native = await import('../../../../src/main/features/a2a/service-execution-context');
  expect(await native.readServiceExecutionReceipt(receiverUid, row.reference!, () => {})).toMatchObject({
    state: 'completed', proof: { taskId: expect.any(String), conversationId: row.conversationId,
      sourceMessageId: row.call.sourceMessageId, dispatchTurnId: row.call.dispatchTurnId, targetBotId: receiverBot } });
  expect(frames[0].wire).toMatchObject({ kind: 'message', performative: 'response', reply_to: f.wire.message_id,
    task_id: f.wire.task_id, session_id: f.wire.session_id, extensions: { service_result: {
      status: 'completed', grant_id: f.grant.receipt.grant.id, scope_digest: f.grant.execution.scopeDigest } } });
  const callerVerifier = f.admission.createServiceHttpIdentity(callerUid, () => endpoint.caller, () => {});
  expect(await callerVerifier.verify(frames[0].wire, frames[0].proof)).toMatchObject({ kind: 'service-bot',
    pin: { accountId: f.receiverKey.accountId, botId: receiverBot }, target: { accountId: f.callerKey.accountId, botId: callerBot } });
  await vi.waitFor(async () => expect((await ledger.read(receiverUid)).calls[0].state).toBe('responded'));
  receiver.close();
  receiver = new P3394ServiceReceiver({ userId: receiverUid, assertCurrent: () => {}, bus,
    sendOnce: responseHub.sendOnce.bind(responseHub) });
  await receiver.recover(); await receiver.receive(f.wire, incoming!);
  expect((await ledger.read(receiverUid)).calls).toMatchObject([{ state: 'responded', response: frames[0].wire }]);
  expect(fixture.calls).toHaveLength(1); expect(frames).toHaveLength(1);
  await f.auth.revokeServiceGrant(receiverUid, f.grant.receipt.grant.id);
  await expect(receiver.receive({ ...f.wire, message_id: 'ds06-after-revoke', idempotency_key: 'ds06-after-revoke',
    task_id: 'ds06-after-revoke' }, incoming!)).rejects.toThrow();
  expect(fixture.calls).toHaveLength(1); expect(frames).toHaveLength(1);
});

it('DS06 exact account, BOT, capability, scope and expiry refuse before native admission', async () => {
  const f = await approved();
  expect(await f.admission.authorizeServiceRequest(receiverUid, f.wire, f.incoming, () => {})).toBe(true);
  for (const patch of [{ target: { ...f.incoming.target, botId: 'same-name-other-bot' } },
    { target: { ...f.incoming.target, accountId: 'cs_wrong_owner' } },
    { pin: { ...f.incoming.pin, accountId: 'cs_wrong_caller' } },
    { pin: { ...f.incoming.pin, botId: 'same-name-other-caller' } }]) {
    expect(await f.admission.authorizeServiceRequest(receiverUid, f.wire, { ...f.incoming, ...patch }, () => {})).toBe(false);
  }
  for (const patch of [{ service_capability: 'shell' }, { service_grant_id: 'wrong-grant' },
    { service_scope_digest: 'f'.repeat(64) }]) {
    expect(await f.admission.authorizeServiceRequest(receiverUid, { ...f.wire,
      extensions: { ...f.wire.extensions, ...patch } }, f.incoming, () => {})).toBe(false);
  }
  await f.auth.provisionServiceBot(callerUid, otherCallerBot);
  expect(await f.senderFor(otherCallerBot).list(f.selection.capability)).toEqual([]);
  expect(await f.sender.list('summarize')).toEqual([]);

  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(f.selection.expiresAt));
  try {
    expect(await f.admission.authorizeServiceRequest(receiverUid, f.wire, f.incoming, () => {})).toBe(false);
    expect(await f.sender.list(f.selection.capability)).toEqual([]);
    await expect(f.sender.admit({ pinId: f.sendingPin.id, capability: f.selection.capability,
      envelope: f.wire, bearerToken: 'synthetic-existing-transport' })).rejects.toThrow('service_not_authorized');
  } finally { now.mockRestore(); }
  expect(fixture.calls).toEqual([]);
});

it.each(['account', 'root'] as const)('DS06 discovery rejects a %s change during the lookup', async scope => {
  const f = await approved();
  let currentRoot = true;
  const sender = f.senderFor(callerBot, () => currentRoot);
  const pins = f.auth.listServicePeerPins;
  vi.spyOn(f.auth, 'listServicePeerPins').mockImplementationOnce(async uid => {
    const result = await pins(uid);
    if (scope === 'account') {
      fixture.identities.set(callerUid, { accountId: f.callerKey.accountId, sessionId: 'fixture-switched-session', generation: 2 });
    } else {
      currentRoot = false;
    }
    return result;
  });
  await expect(sender.list(f.selection.capability)).rejects.toThrow('service_host_execution_changed');
});

it('DS06 deletion and re-add generation cannot revive the original imported scope', async () => {
  const f = await approved();
  const fence = await import('../../../../src/main/features/contacts/deletion-fence');
  const deleted = await fence.beginContactDeletionFence(callerUid, f.receiverKey.accountId);
  expect((await fence.completeContactDeletionCleanup(callerUid, f.receiverKey.accountId, deleted.generation)).applied).toBe(true);
  expect(await f.sender.list(f.selection.capability)).toEqual([]);
  const adding = await fence.beginContactReAdd(callerUid, f.receiverKey.accountId, {
    userId: f.receiverKey.accountId, name: 'Same visible account name', addedAt: new Date().toISOString() });
  expect((await fence.completeContactReAdd(callerUid, f.receiverKey.accountId, adding.generation)).applied).toBe(true);
  const freshPin = await f.auth.confirmServicePeer(callerUid, { peerAccountId: f.receiverKey.accountId,
    peerBotId: receiverBot, endpoint: endpoint.receiver, applicationId: 'cogseed', publicKey: f.receiverKey.publicKey,
    confirmation: 'owner-confirmed' });
  expect(freshPin.id).toBe(f.sendingPin.id);
  expect(freshPin.contactGeneration).toBeGreaterThan(f.sendingPin.contactGeneration);
  await expect(f.auth.importServiceGrantReceipt(callerUid, freshPin.id, f.grant.receipt)).rejects.toThrow('service_grant_revoked');
  expect(await f.sender.list(f.selection.capability)).toEqual([]);
  await expect(f.sender.admit({ pinId: freshPin.id, capability: f.selection.capability,
    envelope: f.wire, bearerToken: 'synthetic-existing-transport' })).rejects.toThrow('service_not_authorized');
  expect(fixture.calls).toEqual([]);
});

it('DS06 queued call revoked before the actual bus admission never launches Runtime', async () => {
  const f = await approved();
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const actualEnqueue = bus.enqueue;
  const enqueue = vi.spyOn(bus, 'enqueue');
  enqueue.mockImplementation(async input => {
    await f.auth.revokeServiceGrant(receiverUid, f.grant.receipt.grant.id);
    return actualEnqueue(input);
  });
  const { P3394ServiceReceiver } = await import('../../../../src/main/features/p3394_bridge/service-receiver');
  const send = vi.fn();
  receiver = new P3394ServiceReceiver({ userId: receiverUid, assertCurrent: () => {}, bus, sendOnce: send });
  await expect(receiver.receive(f.wire, f.incoming)).rejects.toThrow();
  expect(enqueue).toHaveBeenCalledTimes(1);
  const { P3394ServiceAssociationStore } = await import('../../../../src/main/features/p3394_bridge/service-execution-associations');
  const row = (await new P3394ServiceAssociationStore({ assertCurrent: () => {} }).read(receiverUid)).calls[0];
  expect(row).toMatchObject({ state: 'enqueue_unknown', reference: expect.any(String) });
  await receiver.recover();
  expect(enqueue).toHaveBeenCalledTimes(1); expect(fixture.calls).toEqual([]); expect(send).not.toHaveBeenCalled();
});

it('DS06 uncertain enqueue survives receiver reopen without launching a replacement task', async () => {
  const f = await approved();
  const bus = await import('../../../../src/main/features/group_chat/bus');
  // A thrown submission gives no evidence whether work was enqueued. This is
  // an uncertainty fault, not a fake successful admission or terminal receipt.
  const enqueue = vi.spyOn(bus, 'enqueue').mockRejectedValue(new Error('synthetic_submission_uncertain'));
  const send = vi.fn();
  const { P3394ServiceReceiver } = await import('../../../../src/main/features/p3394_bridge/service-receiver');
  receiver = new P3394ServiceReceiver({ userId: receiverUid, assertCurrent: () => {}, bus, sendOnce: send });
  await receiver.receive(f.wire, f.incoming);
  receiver.close();
  receiver = new P3394ServiceReceiver({ userId: receiverUid, assertCurrent: () => {}, bus, sendOnce: send });
  await receiver.recover(); await receiver.receive(f.wire, f.incoming);
  const { P3394ServiceAssociationStore } = await import('../../../../src/main/features/p3394_bridge/service-execution-associations');
  expect((await new P3394ServiceAssociationStore({ assertCurrent: () => {} }).read(receiverUid)).calls)
    .toMatchObject([{ state: 'unknown', reference: expect.any(String) }]);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(fixture.calls).toEqual([]); expect(send).not.toHaveBeenCalled();
});
