import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { publicServiceAgentId } from '../../../../src/main/features/p3394_bridge/service-identity';
import { P3394PeerRegistry } from '../../../../src/main/features/p3394_bridge/registry';
let base: string;
let prior: string | undefined;
const pins = vi.hoisted(() => ({ value: { id: 'a'.repeat(64), ownerAccountId: 'owner', accountId: 'peer', botId: 'reviewer', applicationId: 'cogseed', endpoint: 'https://peer.example', publicKey: 'fixture', contactGeneration: 1, confirmedAt: 'now' }, confirm: vi.fn() }));
vi.mock('../../../../src/main/features/contacts/service-authorizations', () => ({
  getServicePeerPin: async (_user: string, id: string) => id === pins.value.id ? pins.value : null,
  confirmServicePeer: async (_user: string, input: unknown) => { pins.confirm(input); return pins.value; },
}));
import { addRemoteNode, bindRemoteNodeServiceIdentity, registerServiceRemoteNode, updateRemoteNode } from '../../../../src/main/features/p3394_bridge/remote-nodes';
beforeEach(() => { base = fs.mkdtempSync(path.join(os.tmpdir(), 'service-remote-')); prior = process.env.COGSEED_VARIANT_BASE_DIR; process.env.COGSEED_VARIANT_BASE_DIR = base; pins.value = { ...pins.value, id: 'a'.repeat(64), accountId: 'peer', endpoint: 'https://peer.example' }; });
afterEach(() => { if (prior === undefined) delete process.env.COGSEED_VARIANT_BASE_DIR; else process.env.COGSEED_VARIANT_BASE_DIR = prior; fs.rmSync(base, { recursive: true, force: true }); });
it('existing remote-node entry explicitly pairs/registers a service pin; bare add remains connection-only', async () => {
  pins.confirm.mockClear();
  const added = addRemoteNode({ endpoint: pins.value.endpoint, token: 'existing', expected_identity: 'cogseed' });
  expect(added.ok).toBe(true); if (!added.ok) return;
  expect(pins.confirm).not.toHaveBeenCalled();
  const paired = await bindRemoteNodeServiceIdentity('owner', added.node.id, { peerAccountId: 'peer', peerBotId: 'reviewer', applicationId: 'cogseed', publicKey: 'fixture', confirmation: 'owner-confirmed' });
  const registry = new P3394PeerRegistry();
  expect((await registerServiceRemoteNode('owner', paired.nodeId, paired.pin.id, registry)).ok).toBe(true);
  const firstPin = { ...paired.pin };
  const firstPublicId = publicServiceAgentId(firstPin);
  expect(paired.publicAgentId).toBe(firstPublicId);
  expect(registry.resolve(firstPublicId)).toMatchObject({ ok: true, value: { service_pin_id: firstPin.id, identity: { display_name: added.node.label } } });
  expect(registry.resolve('reviewer').ok).toBe(false);
  // Same BOT id and display label under a second account coexist.
  pins.value = { ...firstPin, id: 'b'.repeat(64), accountId: 'another_peer', endpoint: 'https://another.example' };
  const second = addRemoteNode({ endpoint: pins.value.endpoint, label: added.node.label, token: 'other-token', expected_identity: 'cogseed' });
  expect(second.ok).toBe(true); if (!second.ok) return;
  expect((await registerServiceRemoteNode('owner', second.node.id, pins.value.id, registry)).ok).toBe(true);
  expect(registry.resolve(publicServiceAgentId(pins.value))).toMatchObject({ ok: true, value: { service_pin_id: pins.value.id } });
  expect(registry.resolve(firstPublicId)).toMatchObject({ ok: true, value: { service_pin_id: firstPin.id } });
  expect(registry.list()).toHaveLength(2);
  // A different pin cannot take over the same verified triple's public id.
  pins.value = { ...firstPin, id: 'c'.repeat(64) };
  await expect(registerServiceRemoteNode('owner', paired.nodeId, pins.value.id, registry)).rejects.toThrow('identity_conflict');
  pins.value = firstPin;
  registry.disable(firstPublicId);
  await expect(registerServiceRemoteNode('owner', paired.nodeId, firstPin.id, registry)).rejects.toThrow('peer_disabled');
  expect(registry.list().find(peer => peer.identity.agent_id === firstPublicId)?.disabled).toBe(true);
  expect(updateRemoteNode(added.node.id, { endpoint: 'https://changed.example', token: 'fixture-other-origin' }).ok).toBe(true);
  await expect(registerServiceRemoteNode('owner', paired.nodeId, pins.value.id, registry)).rejects.toThrow('pin_mismatch');
});
