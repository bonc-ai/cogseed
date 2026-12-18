import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let root: string;
let previous: string | undefined;
const account = { accountId: 'cs_owner', sessionId: 'session', generation: 1 };
let current: typeof account | null = account;
vi.mock('../../../../src/main/features/hub_account/transport', () => ({
  currentHubIdentity: () => current,
  isHubIdentityCurrent: (_uid: string, scope: typeof account) => current === scope,
}));
vi.mock('../../../../src/main/util/local-secret-store', () => ({
  encryptLocalSecret: (_ctx: unknown, value: string) => `fixture:${Buffer.from(value).toString('base64')}`,
  decryptLocalSecret: (_ctx: unknown, value: string) => Buffer.from(value.slice(8), 'base64').toString('utf8'),
}));
vi.mock('../../../../src/main/features/contacts/store', () => ({
  getCachedContact: async (_uid: string, peer: string) => peer === 'cs_peer' ? { userId: peer, name: 'Peer', addedAt: 'now' } : null,
}));
vi.mock('../../../../src/main/features/agents', () => ({ getAgentForUser: async (_uid: string, bot: string) => ['bot-a', 'bot-b'].includes(bot) ? { agent_id: bot } : null }));
let generation = 1;
let fenced = false;
beforeEach(() => {
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-service-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  current = account; generation = 1; fenced = false;
  vi.resetModules();
});
afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});
async function persistFence() {
  const { userContactDeletionFencesFile } = await import('../../../../src/main/paths');
  const file = userContactDeletionFencesFile('owner');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, entries: { cs_peer: {
    peerUserId: 'cs_peer', generation, fenced, cleanup: 'complete', state: fenced ? 'deleted' : 'active', updatedAt: new Date().toISOString(),
  } } }));
}
async function subject() {
  const module = await import('../../../../src/main/features/contacts/service-authorizations').catch(() => null);
  expect(module, 'service authorization implementation must exist').not.toBeNull();
  return module!;
}
function pinInput() {
  const key = crypto.generateKeyPairSync('ed25519');
  return {
    peerAccountId: 'cs_peer', peerBotId: 'bot-a', endpoint: 'https://peer.example', applicationId: 'cogseed',
    publicKey: key.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    confirmation: 'owner-confirmed' as const,
  };
}
it('a connection and contact alone never yield a service grant; explicit approval stays exact', async () => {
  const s = await subject();
  const pin = await s.confirmServicePeer('owner', pinInput());
  expect(await s.isServiceGranted('owner', pin.id, 'bot-b', 'summarize')).toBe(false);
  const receipt = await s.approveServiceGrant('owner', { pinId: pin.id, targetBotId: 'bot-b', capability: 'summarize', expiresAt: new Date(Date.now() + 60_000).toISOString(), confirmation: 'owner-confirmed' });
  expect(receipt.grant).toMatchObject({ callerAccountId: 'cs_peer', callerBotId: 'bot-a', targetBotId: 'bot-b', capability: 'summarize' });
  expect(await s.isServiceGranted('owner', pin.id, 'bot-b', 'summarize')).toBe(true);
  expect(await s.isServiceGranted('owner', pin.id, 'other-bot', 'summarize')).toBe(false);
  expect(await s.isServiceGranted('owner', pin.id, 'bot-b', 'shell')).toBe(false);
  await s.revokeServiceGrant('owner', receipt.grant.id);
  expect(await s.isServiceGranted('owner', pin.id, 'bot-b', 'summarize')).toBe(false);
});
it('deletion, re-add, logout, key rotation and missing contacts cannot revive grants', async () => {
  const s = await subject();
  await expect(s.confirmServicePeer('owner', { ...pinInput(), peerAccountId: 'cs_stranger' })).rejects.toThrow('contact');
  const pin = await s.confirmServicePeer('owner', pinInput());
  await s.approveServiceGrant('owner', { pinId: pin.id, targetBotId: 'bot-b', capability: 'summarize', expiresAt: new Date(Date.now() + 60_000).toISOString(), confirmation: 'owner-confirmed' });
  fenced = true; await persistFence();
  expect(await s.isServiceGranted('owner', pin.id, 'bot-b', 'summarize')).toBe(false);
  fenced = false; generation++; await persistFence();
  expect(await s.isServiceGranted('owner', pin.id, 'bot-b', 'summarize')).toBe(false);
  generation--; await persistFence();
  await s.confirmServicePeer('owner', pinInput());
  expect(await s.isServiceGranted('owner', pin.id, 'bot-b', 'summarize')).toBe(false);
  current = null;
  expect(await s.isServiceGranted('owner', pin.id, 'bot-b', 'summarize')).toBe(false);
});
it('owner confirmation is mandatory and simultaneous approvals retain both grants', async () => {
  const s = await subject();
  await expect(s.confirmServicePeer('owner', { ...pinInput(), confirmation: undefined } as never)).rejects.toThrow('confirmation');
  const pin = await s.confirmServicePeer('owner', pinInput());
  const input = { pinId: pin.id, targetBotId: 'bot-b', capability: 'summarize', expiresAt: new Date(Date.now() + 60_000).toISOString(), confirmation: 'owner-confirmed' as const };
  await Promise.all([s.approveServiceGrant('owner', input), s.approveServiceGrant('owner', { ...input, capability: 'translate' })]);
  expect(await s.isServiceGranted('owner', pin.id, 'bot-b', 'summarize')).toBe(true);
  expect(await s.isServiceGranted('owner', pin.id, 'bot-b', 'translate')).toBe(true);
});

async function outboundFixture(scopeDigest?: string) {
  const s = await subject();
  const receiver = crypto.generateKeyPairSync('ed25519');
  const receiverPublic = receiver.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const pin = await s.confirmServicePeer('owner', { ...pinInput(), peerBotId: 'bot-b', publicKey: receiverPublic });
  const own = await s.provisionServiceBot('owner', 'bot-a');
  const identity = await import('../../../../src/main/features/p3394_bridge/service-identity');
  const grant = { id: 'receipt', issuerAccountId: 'cs_peer', targetBotId: 'bot-b', callerAccountId: 'cs_owner', callerBotId: 'bot-a', callerKeyFingerprint: identity.serviceKeyFingerprint(own.publicKey), capability: scopeDigest ? 'workspace.summary.read.v1' : 'summarize', ...(scopeDigest ? { scopeDigest } : {}), expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const signature = identity.signServiceValue('p3394-service-grant-v1', grant, receiver.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  await s.importServiceGrantReceipt('owner', pin.id, { grant, signature });
  return { s, pin, grant, signature };
}
it('execution service send requires the exact imported grant and signed scope; a capability grant cannot select another workspace', async () => {
  const scopeDigest = 'a'.repeat(64);
  const { pin } = await outboundFixture(scopeDigest);
  const api = await import('../../../../src/main/features/p3394_bridge/service-admission');
  const { publicServiceAgentId } = await import('../../../../src/main/features/p3394_bridge/service-identity');
  const callerPublicAgentId = publicServiceAgentId({ accountId: 'cs_owner', botId: 'bot-a', applicationId: 'cogseed' });
  const admission = api.createServiceSendAdmission('owner', async () => ({ rootTaskId: 'root', callerBotId: 'bot-a', callerPublicAgentId, isCurrent: () => true }));
  const envelope = { spec_version: 'p3394/1.0', message_id: 'm', task_id: 'task', session_id: 'session', kind: 'task', performative: 'request',
    sender: { agent_id: callerPublicAgentId }, recipients: [{ agent_id: publicServiceAgentId(pin) }], payload: { parts: [{ type: 'text', text: 'synthetic summary' }] }, idempotency_key: 'm',
    extensions: { service_capability: 'workspace.summary.read.v1', service_grant_id: 'receipt', service_scope_digest: scopeDigest } } as const;
  await expect(admission.admit({ pinId: pin.id, capability: 'workspace.summary.read.v1', envelope: envelope as never, bearerToken: 'fixture' })).resolves.toMatchObject({ rootTaskId: 'root' });
  for (const changes of [{ service_grant_id: undefined }, { service_scope_digest: undefined }, { service_grant_id: 'other' }, { service_scope_digest: 'b'.repeat(64) }]) {
    await expect(admission.admit({ pinId: pin.id, capability: 'workspace.summary.read.v1', envelope: { ...envelope, extensions: { ...envelope.extensions, ...changes } } as never, bearerToken: 'fixture' })).rejects.toThrow('service_not_authorized');
  }
});
it('a receiver-signed receipt enables filtered discovery; tampering cannot create a local receiving grant', async () => {
  const { s, pin, grant, signature } = await outboundFixture();
  expect(await s.hasOutboundServiceGrant('owner', pin.id, 'bot-a', 'summarize')).toBe(true);
  expect(await s.hasOutboundServiceGrant('owner', pin.id, 'bot-b', 'summarize')).toBe(false);
  expect(await s.isServiceGranted('owner', pin.id, 'bot-a', 'summarize')).toBe(false);
  await expect(s.importServiceGrantReceipt('owner', pin.id, { grant: { ...grant, capability: 'shell' }, signature })).rejects.toThrow('receipt_invalid');
});
it('send admission derives caller/root from the host and rechecks them after dial, including live relation revocation', async () => {
  const { pin } = await outboundFixture();
  const api = await import('../../../../src/main/features/p3394_bridge/service-admission');
  const { publicServiceAgentId } = await import('../../../../src/main/features/p3394_bridge/service-identity');
  let rootTaskId = 'root-1'; let callerBotId = 'bot-a'; let live = true;
  const callerPublicId = () => publicServiceAgentId({ accountId: 'cs_owner', botId: callerBotId, applicationId: 'cogseed' });
  const admission = api.createServiceSendAdmission('owner', async () => ({ rootTaskId, callerBotId, callerPublicAgentId: callerPublicId(), isCurrent: () => live }));
  expect((await admission.list('summarize')).map(p => p.id)).toEqual([pin.id]);
  expect(await admission.list('shell')).toEqual([]);
  const envelope = { spec_version: 'p3394/1.0', message_id: 'm', task_id: 'remote-task', session_id: 's', kind: 'task', performative: 'request', sender: { agent_id: callerPublicId() }, recipients: [{ agent_id: publicServiceAgentId(pin) }], payload: { parts: [{ type: 'text', text: 'hello' }] }, idempotency_key: 'i', extensions: { service_capability: 'summarize' } } as never;
  const admitted = await admission.admit({ pinId: pin.id, capability: 'summarize', envelope, bearerToken: 'existing' });
  expect(admitted.rootTaskId).toBe('root-1');
  expect(admitted.callerPublicAgentId).toBe(callerPublicId());
  expect(admitted.targetPublicAgentId).toBe(publicServiceAgentId(pin));
  const fakeHost = api.createServiceSendAdmission('owner', async () => ({ rootTaskId, callerBotId, callerPublicAgentId: publicServiceAgentId({ accountId: 'cs_other', botId: callerBotId, applicationId: 'cogseed' }), isCurrent: () => true }));
  await expect(fakeHost.admit({ pinId: pin.id, capability: 'summarize', envelope, bearerToken: 'existing' })).rejects.toThrow('execution_required');
  for (const participants of [{ sender: { agent_id: 'bot-a' } }, { recipients: [{ agent_id: 'bot-b' }] }]) {
    await expect(admission.admit({ pinId: pin.id, capability: 'summarize', envelope: { ...envelope as object, ...participants } as never, bearerToken: 'existing' })).rejects.toThrow('execution_changed');
  }
  expect(await admitted.dial.signServiceEnvelope!(envelope, pin.endpoint)).toMatchObject({ identity: { accountId: 'cs_owner', botId: 'bot-a' } });
  rootTaskId = 'forged-root';
  await expect(admitted.authorize()).rejects.toThrow('execution_changed');
  rootTaskId = 'root-1'; callerBotId = 'bot-b';
  await expect(admitted.authorize()).rejects.toThrow('execution_changed');
  callerBotId = 'bot-a'; fenced = true; await persistFence();
  await expect(admitted.dial.signServiceEnvelope!(envelope, pin.endpoint)).rejects.toThrow('not_authorized');
  fenced = false; await persistFence(); live = false;
  await expect(admitted.authorize()).rejects.toThrow('execution_required');
});
it('the HTTP verifier rejects replay and a legacy scope-less grant never upgrades into native execution', async () => {
  const s = await subject();
  const caller = crypto.generateKeyPairSync('ed25519');
  const pin = await s.confirmServicePeer('owner', { ...pinInput(), publicKey: caller.publicKey.export({ type: 'spki', format: 'pem' }).toString() });
  await s.provisionServiceBot('owner', 'bot-b');
  const api = await import('../../../../src/main/features/p3394_bridge/service-admission');
  const identity = await import('../../../../src/main/features/p3394_bridge/service-identity');
  const target = { accountId: 'cs_owner', botId: 'bot-b', applicationId: 'cogseed' };
  const envelope = { spec_version: 'p3394/1.0', message_id: 'm', task_id: 't', session_id: 's', kind: 'task', performative: 'request', sender: { agent_id: identity.publicServiceAgentId(pin) }, recipients: [{ agent_id: identity.publicServiceAgentId(target) }], payload: { parts: [{ type: 'text', text: 'hello' }] }, idempotency_key: 'i', extensions: { service_capability: 'summarize' } } as never;
  const proof = identity.signServiceEnvelope(envelope, pin, target, 'https://owner.example', caller.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const hooks = api.createServiceHttpIdentity('owner', () => 'https://owner.example', () => {});
  const auth = await hooks.verify(envelope, proof);
  expect(auth).toMatchObject({ kind: 'service-bot', target: { accountId: 'cs_owner', botId: 'bot-b' }, pin: { accountId: 'cs_peer', botId: 'bot-a' } });
  expect(await hooks.verify(envelope, proof)).toBeNull();
  expect(await api.authorizeServiceRequest('owner', envelope, auth!)).toBe(false);
  await s.approveServiceGrant('owner', { pinId: pin.id, targetBotId: 'bot-b', capability: 'summarize', expiresAt: new Date(Date.now() + 60_000).toISOString(), confirmation: 'owner-confirmed' });
  // Legacy generic grants lack the selected signed grant/scope binding.
  expect(await api.authorizeServiceRequest('owner', envelope, auth!, () => {})).toBe(false);
  expect(await api.authorizeServiceRequest('owner', { ...envelope as object, reply_to: 'self-asserted' } as never, auth!)).toBe(false);
});

it('existing corrupt/unknown/nested/duplicate stores are never reset or overwritten', async () => {
  const s = await subject();
  const file = s.serviceAuthorizationFile('owner');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const empty = { version: 1, pins: [], keys: [], inbound: [], outbound: [] };
  for (const invalid of [{}, null, { ...empty, version: 2 }, { ...empty, pins: [{}] }, { ...empty, keys: [{}] }, { ...empty, inbound: [{}] }, { ...empty, outbound: [{}] }]) {
    const bytes = JSON.stringify(invalid);
    fs.writeFileSync(file, bytes);
    await expect(s.confirmServicePeer('owner', pinInput())).rejects.toThrow('service_state_invalid');
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    expect(await s.isServiceGranted('owner', 'missing', 'bot-b', 'summarize')).toBe(false);
  }
  fs.writeFileSync(file, JSON.stringify(empty));
  await s.confirmServicePeer('owner', pinInput());
  const good = JSON.parse(fs.readFileSync(file, 'utf8'));
  good.pins.push(good.pins[0]);
  const duplicateBytes = JSON.stringify(good);
  fs.writeFileSync(file, duplicateBytes);
  await expect(s.provisionServiceBot('owner', 'bot-b')).rejects.toThrow('service_state_invalid');
  expect(fs.readFileSync(file, 'utf8')).toBe(duplicateBytes);
});
