import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ioHooks = vi.hoisted(() => ({ afterWrite: null as null | ((file: unknown) => void) }));
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
    const result = await actual.writeFile(...args);
    ioHooks.afterWrite?.(args[0]);
    return result;
  } };
});
const account = { accountId: 'cs_owner', sessionId: 'normal-session', generation: 1 };
let scope = account;
let root: string;
let previousRoot: string | undefined;
let previousVariant: string | undefined;
vi.mock('../../../../src/main/features/hub_account/transport', () => ({
  currentHubIdentity: () => scope,
  isHubIdentityCurrent: (_uid: string, captured: typeof account) => captured.accountId === scope.accountId && captured.sessionId === scope.sessionId && captured.generation === scope.generation,
}));
vi.mock('../../../../src/main/util/local-secret-store', () => ({
  encryptLocalSecret: (_ctx: unknown, value: string) => `fixture:${Buffer.from(value).toString('base64')}`,
  decryptLocalSecret: (_ctx: unknown, value: string) => Buffer.from(value.slice(8), 'base64').toString('utf8'),
}));
vi.mock('../../../../src/main/features/agents', () => ({ getAgentForUser: async (_uid: string, bot: string) => ['bot-a', 'bot-b'].includes(bot) ? { agent_id: bot } : null }));
// Keep the real contact store/cache and original fence parser. Only unused
// exchange cleanup is isolated; no Hub request/list/model operation is called.
vi.mock('../../../../src/main/features/a2a/end-exchange', () => ({ endExchangesWithPeer: async () => 0, reconcileExchangesWithContacts: async () => 0 }));
beforeEach(async () => {
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  previousVariant = process.env.COGSEED_VARIANT_BASE_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'service-mustfix124-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  process.env.COGSEED_VARIANT_BASE_DIR = root;
  scope = account; vi.resetModules();
  const { userContactsFile } = await import('../../../../src/main/paths');
  const file = userContactsFile('owner');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, contacts: [{ userId: 'cs_peer', name: 'Peer', addedAt: '2026-12-02T00:00:00Z' }] }));
});
afterEach(() => {
  ioHooks.afterWrite = null; vi.restoreAllMocks();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  if (previousVariant === undefined) delete process.env.COGSEED_VARIANT_BASE_DIR; else process.env.COGSEED_VARIANT_BASE_DIR = previousVariant;
  fs.rmSync(root, { recursive: true, force: true });
});
function pinInput() {
  const pair = crypto.generateKeyPairSync('ed25519');
  return { peerAccountId: 'cs_peer', peerBotId: 'bot-b', endpoint: 'https://peer.example', applicationId: 'cogseed', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(), confirmation: 'owner-confirmed' as const };
}
async function readd() {
  const f = await import('../../../../src/main/features/contacts/deletion-fence');
  const deleted = await f.beginContactDeletionFence('owner', 'cs_peer');
  await f.completeContactDeletionCleanup('owner', 'cs_peer', deleted.generation);
  const adding = await f.beginContactReAdd('owner', 'cs_peer', { userId: 'cs_peer', name: 'Peer', addedAt: '2026-12-02T00:00:00Z' });
  await f.completeContactReAdd('owner', 'cs_peer', adding.generation);
}
it('P1 real malformed fence after delete/re-add cannot revive a first-generation pin/grant or be overwritten', async () => {
  const s = await import('../../../../src/main/features/contacts/service-authorizations');
  const input = pinInput();
  const pin = await s.confirmServicePeer('owner', input);
  await s.approveServiceGrant('owner', { pinId: pin.id, targetBotId: 'bot-a', capability: 'summarize', expiresAt: new Date(Date.now() + 60_000).toISOString(), confirmation: 'owner-confirmed' });
  await readd();
  expect(await s.isServiceGranted('owner', pin.id, 'bot-a', 'summarize')).toBe(false);
  const { userContactDeletionFencesFile } = await import('../../../../src/main/paths');
  const file = userContactDeletionFencesFile('owner');
  const active = { peerUserId: 'cs_peer', generation: 2, fenced: false, cleanup: 'complete', state: 'active', updatedAt: '2026-12-02T00:00:00Z' };
  const bad = ['{', '{}', 'null', JSON.stringify({ version: 2, entries: {} }), JSON.stringify({ version: 1, entries: [] }),
    ...[0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1].map(generation => JSON.stringify({ version: 1, entries: { cs_peer: { ...active, generation } } })),
    ...[{ peerUserId: 'other' }, { fenced: 'false' }, { state: 'unknown' }, { fenced: true }, { cleanup: 'lost' }].map(patch => JSON.stringify({ version: 1, entries: { cs_peer: { ...active, ...patch } } }))];
  const serviceBytes = fs.readFileSync(s.serviceAuthorizationFile('owner'), 'utf8');
  for (const bytes of bad) {
    fs.writeFileSync(file, bytes);
    expect(await s.isServiceGranted('owner', pin.id, 'bot-a', 'summarize'), bytes).toBe(false);
    await expect(s.confirmServicePeer('owner', input)).rejects.toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    expect(fs.readFileSync(s.serviceAuthorizationFile('owner'), 'utf8')).toBe(serviceBytes);
  }
});
it('P1 missing fence and valid empty original ledger still allow an initial generation without creating another fence', async () => {
  const s = await import('../../../../src/main/features/contacts/service-authorizations');
  const { userContactDeletionFencesFile } = await import('../../../../src/main/paths');
  const pin = await s.confirmServicePeer('owner', pinInput());
  expect(pin.contactGeneration).toBe(1);
  expect(fs.existsSync(userContactDeletionFencesFile('owner'))).toBe(false);
  fs.writeFileSync(userContactDeletionFencesFile('owner'), JSON.stringify({ version: 1, entries: {} }));
  expect((await s.getServicePeerPin('owner', pin.id))?.contactGeneration).toBe(1);
});
async function imported() {
  const s = await import('../../../../src/main/features/contacts/service-authorizations');
  const cryptoApi = await import('../../../../src/main/features/p3394_bridge/service-identity');
  const receiver = crypto.generateKeyPairSync('ed25519');
  const input = { ...pinInput(), publicKey: receiver.publicKey.export({ type: 'spki', format: 'pem' }).toString() };
  const pin = await s.confirmServicePeer('owner', input);
  const caller = await s.provisionServiceBot('owner', 'bot-a');
  const grant = { id: 'original-owner-grant', issuerAccountId: 'cs_peer', targetBotId: 'bot-b', callerAccountId: 'cs_owner', callerBotId: 'bot-a', callerKeyFingerprint: cryptoApi.serviceKeyFingerprint(caller.publicKey), capability: 'summarize', expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const sign = (g: typeof grant) => ({ grant: g, signature: cryptoApi.signServiceValue('p3394-service-grant-v1', g, receiver.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()) });
  const receipt = sign(grant); await s.importServiceGrantReceipt('owner', pin.id, receipt);
  return { s, input, pin, receipt, sign };
}
it('P2 rotation away/back retains the revoked receipt tombstone, including import to a new pin; a new owner grant id works', async () => {
  const { s, input, pin, receipt, sign } = await imported();
  await s.confirmServicePeer('owner', { ...input, publicKey: pinInput().publicKey });
  await s.confirmServicePeer('owner', input);
  expect(await s.hasOutboundServiceGrant('owner', pin.id, 'bot-a', 'summarize')).toBe(false);
  const before = fs.readFileSync(s.serviceAuthorizationFile('owner'), 'utf8');
  await expect(s.importServiceGrantReceipt('owner', pin.id, receipt)).rejects.toThrow();
  expect(fs.readFileSync(s.serviceAuthorizationFile('owner'), 'utf8')).toBe(before);
  const next = await s.confirmServicePeer('owner', { ...input, endpoint: 'https://new-peer.example' });
  await expect(s.importServiceGrantReceipt('owner', next.id, receipt)).rejects.toThrow();
  await s.importServiceGrantReceipt('owner', next.id, sign({ ...receipt.grant, id: 'fresh-owner-grant' }));
  expect(await s.hasOutboundServiceGrant('owner', next.id, 'bot-a', 'summarize')).toBe(true);
});
it('P2 delete/re-add and re-pin cannot re-import an old grant; unchanged import stays idempotent', async () => {
  const { s, input, pin, receipt } = await imported();
  await s.importServiceGrantReceipt('owner', pin.id, receipt);
  await readd();
  await s.confirmServicePeer('owner', input);
  await expect(s.importServiceGrantReceipt('owner', pin.id, receipt)).rejects.toThrow();
  const next = await s.confirmServicePeer('owner', { ...input, endpoint: 'https://other.example' });
  await expect(s.importServiceGrantReceipt('owner', next.id, receipt)).rejects.toThrow();
});
it('P2 one imported id cannot be rebound to another pin or have its signed content replaced', async () => {
  const { s, input, pin, receipt, sign } = await imported();
  const next = await s.confirmServicePeer('owner', { ...input, endpoint: 'https://other.example' });
  await expect(s.importServiceGrantReceipt('owner', next.id, receipt)).rejects.toThrow();
  await expect(s.importServiceGrantReceipt('owner', pin.id, sign({ ...receipt.grant, capability: 'shell' }))).rejects.toThrow();
});
it('P4 original host generation guards a real bind waiting on the service-file lock, even with the same uid/Hub session after switch-back', async () => {
  const s = await import('../../../../src/main/features/contacts/service-authorizations');
  const remote = await import('../../../../src/main/features/p3394_bridge/remote-nodes');
  const { fileEditLock } = await import('../../../../src/main/util/locks');
  const input = pinInput();
  const node = remote.addRemoteNode({ endpoint: input.endpoint, token: 'fixture', expected_identity: 'cogseed' });
  expect(node.ok).toBe(true); if (!node.ok) return;
  const lock = fileEditLock(s.serviceAuthorizationFile('owner'));
  const release = await lock.acquire();
  let hostGeneration = 1; const captured = hostGeneration;
  const guard = () => { if (hostGeneration !== captured) throw new Error('original_host_generation_changed'); };
  let queued!: () => void; const reached = new Promise<void>(resolve => { queued = resolve; });
  const run = lock.runExclusive.bind(lock);
  vi.spyOn(lock, 'runExclusive').mockImplementation((...args) => { queued(); return run(...args); });
  const pending = remote.bindRemoteNodeServiceIdentity('owner', node.node.id, input, guard);
  // Attach rejection handling before releasing the real lock.
  const result = pending.then(() => null, error => error);
  await reached;
  hostGeneration += 2; // switch away/back: uid and normal Hub scope stay equal
  release();
  expect(await result).toBeInstanceOf(Error);
  expect(fs.existsSync(s.serviceAuthorizationFile('owner'))).toBe(false);
});
it('P4 original host generation is checked by writeJson at commit after its temp-file await', async () => {
  const s = await import('../../../../src/main/features/contacts/service-authorizations');
  const input = pinInput(); const file = s.serviceAuthorizationFile('owner');
  let hostGeneration = 1; const captured = hostGeneration;
  const guard = () => { if (hostGeneration !== captured) throw new Error('original_host_generation_changed'); };
  ioHooks.afterWrite = written => {
    if (String(written).startsWith(file + '.') && String(written).endsWith('.tmp')) hostGeneration += 2;
  };
  await expect(s.confirmServicePeer('owner', input, guard)).rejects.toThrow('original_host_generation_changed');
  expect(fs.existsSync(file)).toBe(false);
});

it.each([
  { label: 'empty new id', patch: { id: '' } },
  { label: 'wildcard capability', patch: { capability: '*' } },
])('quality: validly signed but schema-invalid receipt ($label) is rejected before write and leaves existing grants usable', async ({ patch }) => {
  const { s, pin, receipt, sign } = await imported();
  const malformed = sign({ ...receipt.grant, id: 'new-schema-invalid-grant', ...patch });
  const { verifyServiceValue } = await import('../../../../src/main/features/p3394_bridge/service-identity');
  expect(verifyServiceValue('p3394-service-grant-v1', malformed.grant, malformed.signature, pin.publicKey)).toBe(true);
  const file = s.serviceAuthorizationFile('owner');
  const before = fs.readFileSync(file, 'utf8');
  await expect(s.importServiceGrantReceipt('owner', pin.id, malformed)).rejects.toThrow('service_grant_receipt_invalid');
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
  expect(await s.hasOutboundServiceGrant('owner', pin.id, 'bot-a', 'summarize')).toBe(true);
  // Exercise strict read + an ordinary idempotent mutation after rejection.
  await s.importServiceGrantReceipt('owner', pin.id, receipt);
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
});
