import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
let root: string; let previous: string | undefined; let previousVariant: string | undefined; let nativeGeneration = 1;
const ownerCalls = vi.hoisted(() => ({ configure: vi.fn(), beforeBind: null as null | (() => void), realPairing: false }));
const bridgeHandle = { ownerUserId: 'owner', assertCurrentAccount: () => {}, registry: {} };
vi.mock('../../../../src/main/features/p3394_bridge/app-wiring', () => ({ configureP3394RemoteService: async (...args: unknown[]) => { ownerCalls.beforeBind?.(); return ownerCalls.configure(...args); }, getP3394BridgeHandle: () => bridgeHandle }));
let remoteEndpoint = 'https://peer.example';
vi.mock('../../../../src/main/features/p3394_bridge/remote-nodes', async original => {
 const actual = await original<typeof import('../../../../src/main/features/p3394_bridge/remote-nodes')>();
 return { ...actual,
 listRemoteNodes: () => ownerCalls.realPairing ? actual.listRemoteNodes() : ({ ok: true, nodes: [{ id: 'remote_fixture', label: 'Peer', endpoint: remoteEndpoint, expected_identity: 'cogseed', enabled: true, tokenPreview: '***', created_at: 'now' }] }),
 bindRemoteNodeServiceIdentity: async (...args: Parameters<typeof actual.bindRemoteNodeServiceIdentity>) => { if (ownerCalls.realPairing) return actual.bindRemoteNodeServiceIdentity(...args); ownerCalls.beforeBind?.(); args[3]?.(); return ownerCalls.configure(...args); },
 registerServiceRemoteNode: async (...args: Parameters<typeof actual.registerServiceRemoteNode>) => { if (ownerCalls.realPairing) return actual.registerServiceRemoteNode(...args); args[4]?.(); return { ok: true }; },
 }; });
vi.mock('../../../../src/main/features/spaces', () => ({ listReceptionSpacesReadOnly: async () => [] }));
let hub: { accountId: string; sessionId: string; generation: number } | null;
vi.mock('../../../../src/main/features/hub_account/transport', () => ({ currentHubIdentity: () => hub, isHubIdentityCurrent: (_uid: string, scope: unknown) => hub === scope }));
vi.mock('../../../../src/main/model/core-agent/session-store', () => ({ captureSessionAccountGuard: () => { const captured = nativeGeneration; return () => { if (captured !== nativeGeneration) throw new Error('native_account_changed'); }; } }));
vi.mock('../../../../src/main/util/local-secret-store', () => ({ encryptLocalSecret: (_ctx: unknown, value: string) => Buffer.from(value).toString('base64'), decryptLocalSecret: (_ctx: unknown, value: string) => Buffer.from(value, 'base64').toString() }));
vi.mock('../../../../src/main/features/contacts/store', () => ({ getCachedContact: async (_uid: string, id: string) => id === 'cs_peer' ? { userId: id, name: 'Peer' } : null }));
vi.mock('../../../../src/main/features/agents', () => ({
  listReceptionAgentsReadOnly: async () => [{ agent_id: 'receiver', name: 'Receiver' }],
  getAgentRuntimeSpecForUser: async (uid: string, id: string) => { const { agentDefinitionFile } = await import('../../../../src/main/paths'); try { return JSON.parse(fs.readFileSync(agentDefinitionFile(uid, id), 'utf8')); } catch { return null; } },
  getAgentForUser: async (uid: string, id: string) => { const { agentDefinitionFile } = await import('../../../../src/main/paths'); try { return JSON.parse(fs.readFileSync(agentDefinitionFile(uid, id), 'utf8')); } catch { return null; } },
}));
beforeEach(async () => {
 previousVariant = process.env.COGSEED_VARIANT_BASE_DIR; previous = process.env.COGSEED_WORKSPACE_ROOT; root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'execution-owner-'))); process.env.COGSEED_WORKSPACE_ROOT = root; process.env.COGSEED_VARIANT_BASE_DIR = root;
 ownerCalls.realPairing = false; remoteEndpoint = 'https://peer.example'; ownerCalls.configure.mockReset(); ownerCalls.beforeBind = null; nativeGeneration = 1; hub = { accountId: 'cs_owner', sessionId: 'hub', generation: 1 }; vi.resetModules();
 const { agentDefinitionFile, userContactsFile } = await import('../../../../src/main/paths');
 fs.mkdirSync(path.dirname(userContactsFile('owner')), { recursive: true }); fs.writeFileSync(userContactsFile('owner'), JSON.stringify({ version: 1, contacts: [{ userId: 'cs_peer', name: 'Peer' }] }));
 const file = agentDefinitionFile('owner', 'receiver');
 fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ agent_id: 'receiver', name: 'Receiver', runtime: { kind: 'in_process' }, enabled: true, workflow: 'Summarize' }));
 fs.mkdirSync(path.join(root, 'approved-workspace'));
});
afterEach(() => { if (previousVariant === undefined) delete process.env.COGSEED_VARIANT_BASE_DIR; else process.env.COGSEED_VARIANT_BASE_DIR = previousVariant; if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous; fs.rmSync(root, { recursive: true, force: true }); });
function guard() { const captured = nativeGeneration; return () => { if (captured !== nativeGeneration) throw new Error('native_account_changed'); }; }
async function fixture() {
 const api = await import('../../../../src/main/features/p3394_bridge/service-execution-grants').catch(() => null);
 expect(api, 'execution grant APIs must exist').not.toBeNull();
 const store = await import('../../../../src/main/features/contacts/service-authorizations');
 const pair = crypto.generateKeyPairSync('ed25519');
 const pin = await store.confirmServicePeer('owner', { peerAccountId: 'cs_peer', peerBotId: 'caller', applicationId: 'cogseed', endpoint: 'https://peer.example', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(), confirmation: 'owner-confirmed' });
 const selection = { pinId: pin.id, targetBotId: 'receiver', capability: 'workspace.summary.read.v1' as const, workspace: path.join(root, 'approved-workspace'), expiresAt: new Date(Date.now() + 120_000).toISOString() };
 return { api: api!, store, pin, selection, pair };
}
it('preview is read-only; explicit confirmation stores exact execution scope and signs only its digest', async () => {
 const { api, store, selection } = await fixture(); const file = store.serviceAuthorizationFile('owner'); const before = fs.readFileSync(file, 'utf8');
 const preview = await api.previewServiceExecutionGrant('owner', selection, guard()); expect(fs.readFileSync(file, 'utf8')).toBe(before);
 const view = await api.confirmServiceExecutionGrant('owner', { ...selection, expectedPreviewSnapshot: preview.snapshot, confirmation: 'owner-confirmed' }, guard());
 expect(view.execution).toMatchObject({ targetBotId: 'receiver', capability: selection.capability, workspaceRoot: selection.workspace, toolPolicy: { fileRead: 'explicit_roots', fileWrite: 'none', shell: 'none', skillRun: 'none', network: 'none', connectors: 'none' } });
 expect(view.receipt.grant.scopeDigest).toBe(preview.scopeDigest); expect(JSON.stringify(view.receipt)).not.toContain(selection.workspace);
 const ref = { pinId: selection.pinId, grantId: view.receipt.grant.id, scopeDigest: view.execution.scopeDigest };
 expect(await api.readServiceExecutionGrant('owner', ref, guard())).toMatchObject({ receipt: view.receipt });
 await store.revokeServiceGrant('owner', ref.grantId); expect(await api.readServiceExecutionGrant('owner', ref, guard())).toBeNull();
});
it('missing/disabled/non-native exact BOT, non-existing/symlink root and unsupported capability cannot be previewed', async () => {
 const { api, selection } = await fixture();
 await expect(api.previewServiceExecutionGrant('owner', { ...selection, targetBotId: 'missing' }, guard())).rejects.toThrow('target_unavailable');
 for (const patch of [{ enabled: false }, { runtime: { kind: 'cli', cli: 'codex' } }]) {
  const { agentDefinitionFile } = await import('../../../../src/main/paths'); fs.writeFileSync(agentDefinitionFile('owner', 'receiver'), JSON.stringify({ agent_id: 'receiver', name: 'Receiver', ...patch }));
  await expect(api.previewServiceExecutionGrant('owner', selection, guard())).rejects.toThrow('target_unavailable');
 }
});
it('root/capability/target/pin changes and a same-uid switch-away/back invalidate the displayed preview', async () => {
 const { api, store, selection } = await fixture();
 const preview = await api.previewServiceExecutionGrant('owner', selection, guard());
 await expect(api.confirmServiceExecutionGrant('owner', { ...selection, workspace: root, expectedPreviewSnapshot: preview.snapshot, confirmation: 'owner-confirmed' }, guard())).rejects.toThrow('preview_changed');
 const fresh = await api.previewServiceExecutionGrant('owner', selection, guard()); nativeGeneration += 2;
 await expect(api.confirmServiceExecutionGrant('owner', { ...selection, expectedPreviewSnapshot: fresh.snapshot, confirmation: 'owner-confirmed' }, guard())).rejects.toThrow();
 expect(JSON.parse(fs.readFileSync(store.serviceAuthorizationFile('owner'), 'utf8')).inbound).toEqual([]);
});
it('execution read refuses legacy scope-less grants and capture fences revoke/root replacement after an await', async () => {
 const { api, store, selection } = await fixture();
 const old = await store.approveServiceGrant('owner', { ...selection, confirmation: 'owner-confirmed' });
 expect(await api.readServiceExecutionGrant('owner', { pinId: selection.pinId, grantId: old.grant.id, scopeDigest: '0'.repeat(64) }, guard())).toBeNull();
 const preview = await api.previewServiceExecutionGrant('owner', selection, guard());
 const view = await api.confirmServiceExecutionGrant('owner', { ...selection, expectedPreviewSnapshot: preview.snapshot, confirmation: 'owner-confirmed' }, guard());
 const ref = { pinId: selection.pinId, grantId: view.receipt.grant.id, scopeDigest: view.execution.scopeDigest };
 const lease = await api.captureServiceExecutionGrant('owner', ref, guard()); expect(lease).not.toBeNull();
 await store.revokeServiceGrant('owner', ref.grantId); expect(() => lease!.assertCurrent()).toThrow();
});
it('confirmation waiting for the real store lock keeps the original host guard and cannot write after account generation changes', async () => {
 const { api, store, selection } = await fixture(); const preview = await api.previewServiceExecutionGrant('owner', selection, guard());
 const file = store.serviceAuthorizationFile('owner'); const before = fs.readFileSync(file, 'utf8');
 const { fileEditLock } = await import('../../../../src/main/util/locks'); const lock = fileEditLock(file); const release = await lock.acquire();
 const pending = api.confirmServiceExecutionGrant('owner', { ...selection, expectedPreviewSnapshot: preview.snapshot, confirmation: 'owner-confirmed' }, guard()).then(() => null, e => e);
 await new Promise(resolve => setImmediate(resolve)); nativeGeneration += 2; release();
 expect(await pending).toBeInstanceOf(Error); expect(fs.readFileSync(file, 'utf8')).toBe(before);
});

it('explicit existing canonical workspace and the single fixed capability are mandatory; no owner scope is auto-provisioned', async () => {
 const { api, selection } = await fixture();
 await expect(api.previewServiceExecutionGrant('owner', { ...selection, workspace: path.join(root, 'missing') }, guard())).rejects.toThrow('workspace_invalid');
 const link = path.join(root, 'workspace-link'); fs.symlinkSync(selection.workspace, link, 'dir');
 await expect(api.previewServiceExecutionGrant('owner', { ...selection, workspace: link }, guard())).rejects.toThrow('workspace_invalid');
 await expect(api.previewServiceExecutionGrant('owner', { ...selection, capability: '*' } as never, guard())).rejects.toThrow('capability_unsupported');
 hub = null; await expect(api.previewServiceExecutionGrant('owner', selection, guard())).rejects.toThrow('account_required');
 expect(fs.existsSync(path.join(root, 'missing'))).toBe(false);
});

it('exact outbound receipt reads keep two scopes distinct and never use any-grant permission', async () => {
 const { store, pin, pair, selection } = await fixture();
 expect(store.readOutboundServiceExecutionGrant).toBeTypeOf('function');
 const caller = await store.provisionServiceBot('owner', 'receiver');
 const cryptoApi = await import('../../../../src/main/features/p3394_bridge/service-identity');
 const receipts = ['a', 'b'].map(letter => {
  const grant = { id: 'grant-' + letter, scopeDigest: letter.repeat(64), issuerAccountId: pin.accountId, targetBotId: pin.botId, callerAccountId: 'cs_owner', callerBotId: 'receiver', callerKeyFingerprint: cryptoApi.serviceKeyFingerprint(caller.publicKey), capability: selection.capability, expiresAt: selection.expiresAt };
  return { grant, signature: cryptoApi.signServiceValue('p3394-service-grant-v1', grant, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()) };
 });
 for (const receipt of receipts) await store.importServiceGrantReceipt('owner', pin.id, receipt);
 const refs = receipts.map(r => ({ pinId: pin.id, grantId: r.grant.id, scopeDigest: r.grant.scopeDigest }));
 expect(await store.listOutboundServiceExecutionGrantReferences('owner', 'receiver', selection.capability, guard())).toEqual(refs);
 expect(await store.readOutboundServiceExecutionGrant('owner', refs[1], 'receiver', selection.capability, guard())).toEqual(receipts[1]);
 expect(await store.readOutboundServiceExecutionGrant('owner', { ...refs[1], scopeDigest: refs[0].scopeDigest }, 'receiver', selection.capability, guard())).toBeNull();
 expect(await store.readOutboundServiceExecutionGrant('owner', refs[1], 'wrong', selection.capability, guard())).toBeNull();

 const { createServiceSendAdmission } = await import('../../../../src/main/features/p3394_bridge/service-admission');
 const sender = createServiceSendAdmission('owner', async () => ({
  callerBotId: caller.botId, callerPublicAgentId: cryptoApi.publicServiceAgentId({ ...caller, applicationId: 'cogseed' }),
  rootTaskId: 'fixture-root', isCurrent: () => true,
 }));
 const alternatePin = await store.confirmServicePeer('owner', { peerAccountId: pin.accountId, peerBotId: pin.botId,
  endpoint: 'https://alternate-peer.example', applicationId: pin.applicationId, publicKey: pin.publicKey, confirmation: 'owner-confirmed' });
 expect(alternatePin.id).not.toBe(pin.id);
 expect(await sender.list(selection.capability)).toEqual([pin]);

 const rotatedKey = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
 await store.confirmServicePeer('owner', { peerAccountId: pin.accountId, peerBotId: pin.botId,
  endpoint: pin.endpoint, applicationId: pin.applicationId, publicKey: rotatedKey, confirmation: 'owner-confirmed' });
 await store.confirmServicePeer('owner', { peerAccountId: pin.accountId, peerBotId: pin.botId,
  endpoint: pin.endpoint, applicationId: pin.applicationId, publicKey: pin.publicKey, confirmation: 'owner-confirmed' });
 expect(await store.listOutboundServiceExecutionGrantReferences('owner', caller.botId, selection.capability, guard())).toEqual([]);
 expect(await sender.list(selection.capability)).toEqual([]);
});
it('owner options and pairing use main-owned previews without implicit grants or IPC business logic', async () => {
 const { store, pin, pair } = await fixture(); const owner = await import('../../../../src/main/features/a2a/service-approval');
 expect(owner.getServiceOwnerOptions).toBeTypeOf('function'); expect(owner.previewServicePeerPairing).toBeTypeOf('function');
 const file = store.serviceAuthorizationFile('owner'); const before = fs.readFileSync(file, 'utf8');
 const options = await owner.getServiceOwnerOptions('owner', guard()); expect(options.agents).toEqual([{ agentId: 'receiver', name: 'Receiver' }]); expect(options.contacts).toEqual([{ accountId: 'cs_peer', name: 'Peer' }]);
 const input = { remoteNodeId: 'remote_fixture', peerAccountId: pin.accountId, peerBotId: pin.botId, applicationId: pin.applicationId, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() };
 const preview = await owner.previewServicePeerPairing('owner', input, guard()); expect(ownerCalls.configure).not.toHaveBeenCalled(); expect(fs.readFileSync(file, 'utf8')).toBe(before);
 remoteEndpoint = 'https://changed.example';
 await expect(owner.confirmServicePeerPairing('owner', { ...input, expectedPreviewSnapshot: preview.snapshot, confirmation: 'owner-confirmed' }, guard())).rejects.toThrow('pairing_preview_changed');
 expect(ownerCalls.configure).not.toHaveBeenCalled(); remoteEndpoint = 'https://peer.example';
 const fresh = await owner.previewServicePeerPairing('owner', input, guard()); ownerCalls.configure.mockResolvedValue({ pin, nodeId: input.remoteNodeId, publicAgentId: 'public' });
 await owner.confirmServicePeerPairing('owner', { ...input, expectedPreviewSnapshot: fresh.snapshot, confirmation: 'owner-confirmed' }, guard()); expect(ownerCalls.configure).toHaveBeenCalledTimes(1);
 expect(JSON.parse(fs.readFileSync(file, 'utf8')).inbound).toEqual([]);
});
it('a pin committed by an already-held writer while confirmation waits cannot receive the old preview scope', async () => {
 const { api, store, selection } = await fixture(); const preview = await api.previewServiceExecutionGrant('owner', selection, guard());
 const file = store.serviceAuthorizationFile('owner'); const { fileEditLock } = await import('../../../../src/main/util/locks'); const lock = fileEditLock(file); const release = await lock.acquire();
 let queued!: () => void; const reached = new Promise<void>(resolve => { queued = resolve; }); const run = lock.runExclusive.bind(lock);
 const spy = vi.spyOn(lock, 'runExclusive').mockImplementation((...args) => { queued(); return run(...args); });
 const pending = api.confirmServiceExecutionGrant('owner', { ...selection, expectedPreviewSnapshot: preview.snapshot, confirmation: 'owner-confirmed' }, guard()).then(() => null, error => error);
 await reached;
 const updated = JSON.parse(fs.readFileSync(file, 'utf8')); updated.pins[0].publicKey = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString(); fs.writeFileSync(file, JSON.stringify(updated));
 const before = fs.readFileSync(file, 'utf8'); release(); expect(await pending).toBeInstanceOf(Error); spy.mockRestore(); expect(fs.readFileSync(file, 'utf8')).toBe(before);
});
it('a host execution lease cannot silently authorize a caller-mutated scope DTO', async () => {
 const { api, selection } = await fixture(); const preview = await api.previewServiceExecutionGrant('owner', selection, guard());
 const view = await api.confirmServiceExecutionGrant('owner', { ...selection, expectedPreviewSnapshot: preview.snapshot, confirmation: 'owner-confirmed' }, guard());
 const lease = (await api.captureServiceExecutionGrant('owner', { pinId: selection.pinId, grantId: view.receipt.grant.id, scopeDigest: view.execution.scopeDigest }, guard()))!;
 let changed = false; try { lease.grant.execution.workspaceRoot = root; changed = true; } catch { /* immutable host proof is also acceptable */ }
 if (changed) expect(() => lease.assertCurrent()).toThrow(); else expect(lease.grant.execution.workspaceRoot).toBe(selection.workspace);
});
it('root inode replacement, disabled target and corrupted persisted binding cannot remain executable', async () => {
 const { api, store, selection } = await fixture(); const preview = await api.previewServiceExecutionGrant('owner', selection, guard());
 const view = await api.confirmServiceExecutionGrant('owner', { ...selection, expectedPreviewSnapshot: preview.snapshot, confirmation: 'owner-confirmed' }, guard());
 const ref = { pinId: selection.pinId, grantId: view.receipt.grant.id, scopeDigest: view.execution.scopeDigest };
 const lease = (await api.captureServiceExecutionGrant('owner', ref, guard()))!;
 fs.renameSync(selection.workspace, selection.workspace + '-old'); fs.mkdirSync(selection.workspace);
 expect(() => lease.assertCurrent()).toThrow(); expect(await api.readServiceExecutionGrant('owner', ref, guard())).toBeNull();
 fs.rmdirSync(selection.workspace); fs.renameSync(selection.workspace + '-old', selection.workspace);
 const { agentDefinitionFile } = await import('../../../../src/main/paths'); const botFile = agentDefinitionFile('owner', selection.targetBotId); const original = fs.readFileSync(botFile, 'utf8'); fs.writeFileSync(botFile, JSON.stringify({ ...JSON.parse(original), enabled: false }));
 await expect(api.readServiceExecutionGrant('owner', ref, guard())).rejects.toThrow('target_unavailable'); fs.writeFileSync(botFile, original);
 const file = store.serviceAuthorizationFile('owner'); const data = JSON.parse(fs.readFileSync(file, 'utf8')); data.inbound[0].execution.toolPolicy.shell = 'allow_with_confirmation'; const bytes = JSON.stringify(data); fs.writeFileSync(file, bytes);
 await expect(api.readServiceExecutionGrant('owner', ref, guard())).rejects.toThrow('service_state_invalid'); expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
});
it('runtime scopes of two owner-approved workspaces are selected only by exact grant id and digest', async () => {
 const { api, selection } = await fixture(); const a = await api.previewServiceExecutionGrant('owner', selection, guard());
 const first = await api.confirmServiceExecutionGrant('owner', { ...selection, expectedPreviewSnapshot: a.snapshot, confirmation: 'owner-confirmed' }, guard());
 const otherRoot = path.join(root, 'second-workspace'); fs.mkdirSync(otherRoot); const secondSelection = { ...selection, workspace: otherRoot };
 const b = await api.previewServiceExecutionGrant('owner', secondSelection, guard()); const second = await api.confirmServiceExecutionGrant('owner', { ...secondSelection, expectedPreviewSnapshot: b.snapshot, confirmation: 'owner-confirmed' }, guard());
 expect(first.receipt.grant.id).not.toBe(second.receipt.grant.id); expect(first.execution.scopeDigest).not.toBe(second.execution.scopeDigest);
 expect(await api.readServiceExecutionGrant('owner', { pinId: selection.pinId, grantId: first.receipt.grant.id, scopeDigest: second.execution.scopeDigest }, guard())).toBeNull();
 expect((await api.readServiceExecutionGrant('owner', { pinId: selection.pinId, grantId: second.receipt.grant.id, scopeDigest: second.execution.scopeDigest }, guard()))?.execution.workspaceRoot).toBe(otherRoot);
});
it('explicit owner receipt import returns only exact opaque selection and uses its original host generation guard', async () => {
 const { store, pair, pin, selection } = await fixture(); const owner = await import('../../../../src/main/features/a2a/service-approval');
 const caller = await store.provisionServiceBot('owner', 'receiver'); const cryptoApi = await import('../../../../src/main/features/p3394_bridge/service-identity');
 const grant = { id: 'owner-import', scopeDigest: 'a'.repeat(64), issuerAccountId: pin.accountId, targetBotId: pin.botId, callerAccountId: 'cs_owner', callerBotId: 'receiver', callerKeyFingerprint: cryptoApi.serviceKeyFingerprint(caller.publicKey), capability: selection.capability, expiresAt: selection.expiresAt };
 const receipt = { grant, signature: cryptoApi.signServiceValue('p3394-service-grant-v1', grant, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()) };
 expect(await owner.importServiceOwnerReceipt('owner', { pinId: pin.id, receipt }, guard())).toEqual({ grantId: grant.id, scopeDigest: grant.scopeDigest });
 const stale = guard(); nativeGeneration += 2; const file = store.serviceAuthorizationFile('owner'); const before = fs.readFileSync(file, 'utf8');
 await expect(owner.importServiceOwnerReceipt('owner', { pinId: pin.id, receipt }, stale)).rejects.toThrow('native_account_changed'); expect(fs.readFileSync(file, 'utf8')).toBe(before);
});

it('review: bounded canonical expiry cannot write a grant that strict read rejects', async () => {
 const { api, store, selection } = await fixture(); const file = store.serviceAuthorizationFile('owner'); const before = fs.readFileSync(file, 'utf8');
 const bad = { ...selection, expiresAt: ' ' + new Date(selection.expiresAt).toUTCString() + ' ' }; expect(Number.isFinite(Date.parse(bad.expiresAt))).toBe(true);
 const result = await api.previewServiceExecutionGrant('owner', bad, guard()).then(preview => api.confirmServiceExecutionGrant('owner', { ...bad, expectedPreviewSnapshot: preview.snapshot, confirmation: 'owner-confirmed' }, guard())).then(() => null, e => e);
 expect(result).toBeInstanceOf(Error); expect(fs.readFileSync(file, 'utf8')).toBe(before);
});
it('review: pairing facts and original guard remain authoritative during the async owner-configure handoff', async () => {
 const { pin, pair } = await fixture(); const owner = await import('../../../../src/main/features/a2a/service-approval');
 const input = { remoteNodeId: 'remote_fixture', peerAccountId: pin.accountId, peerBotId: pin.botId, applicationId: pin.applicationId, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() };
 const preview = await owner.previewServicePeerPairing('owner', input, guard()); ownerCalls.configure.mockResolvedValue({ pin, nodeId: 'remote_fixture', publicAgentId: 'public' });
 ownerCalls.beforeBind = () => { remoteEndpoint = 'https://changed-after-preview.example'; };
 await expect(owner.confirmServicePeerPairing('owner', { ...input, expectedPreviewSnapshot: preview.snapshot, confirmation: 'owner-confirmed' }, guard())).rejects.toThrow('pairing_preview_changed');
});

it('review: real pairing bind waiting on the actual service-store lock refuses a changed endpoint before committing any pin', async () => {
 const { store, pin, pair } = await fixture(); ownerCalls.realPairing = true;
 const remote = await import('../../../../src/main/features/p3394_bridge/remote-nodes'); const node = remote.addRemoteNode({ endpoint: pin.endpoint, token: 'fixture', expected_identity: pin.applicationId }); expect(node.ok).toBe(true); if (!node.ok) return;
 const owner = await import('../../../../src/main/features/a2a/service-approval'); const input = { remoteNodeId: node.node.id, peerAccountId: pin.accountId, peerBotId: pin.botId, applicationId: pin.applicationId, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() };
 const preview = await owner.previewServicePeerPairing('owner', input, guard());
 const file = store.serviceAuthorizationFile('owner'); const before = fs.readFileSync(file, 'utf8'); const { fileEditLock } = await import('../../../../src/main/util/locks'); const lock = fileEditLock(file); const release = await lock.acquire();
 let queued!: () => void; const reached = new Promise<void>(resolve => { queued = resolve; }); const run = lock.runExclusive.bind(lock); const spy = vi.spyOn(lock, 'runExclusive').mockImplementation((...args) => { queued(); return run(...args); });
 const pending = owner.confirmServicePeerPairing('owner', { ...input, expectedPreviewSnapshot: preview.snapshot, confirmation: 'owner-confirmed' }, guard()).then(() => null, e => e);
 await reached; expect(remote.updateRemoteNode(node.node.id, { endpoint: 'https://changed-during-lock.example', token: 'fixture-other-origin' }).ok).toBe(true); release(); const error = await pending; spy.mockRestore();
 expect(error).toBeInstanceOf(Error); expect(error.message).toBe('service_pairing_preview_changed'); expect(fs.readFileSync(file, 'utf8')).toBe(before);
});
