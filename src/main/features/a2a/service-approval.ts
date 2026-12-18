/** Optional explicit extension of the existing reception-owner flow. Ordinary
 * confirmReception/default scope/contact acceptance NEVER grants services.
 * A host UI must show the exact pin, both BOT ids, capability and expiry before
 * passing owner-confirmed. No renderer/model endpoint is added by this module. */
import { getConversation } from '../chats';
import { parseA2AConversationMarker, isInboundMarker } from './conversation-marker';
import { approveServiceGrant, getServicePeerPin } from '../contacts/service-authorizations';

export async function approveReceptionService(userId: string, input: {
  conversationId: string; expectedMessageId: string; pinId: string; targetBotId: string;
  capability: string; expiresAt: string; confirmation: 'owner-confirmed';
}) {
  const conversation = await getConversation(userId, input.conversationId);
  const marker = parseA2AConversationMarker(conversation?.a2a);
  const pin = await getServicePeerPin(userId, input.pinId);
  if (!marker || !isInboundMarker(marker) || marker.state !== 'active' || !pin
    || marker.peer_user_id !== pin.accountId || marker.assistant_agent_id !== input.targetBotId
    || !input.expectedMessageId || conversation?.a2a_pending_reception?.messageId !== input.expectedMessageId
    || !['claimed', 'running'].includes(conversation.a2a_pending_reception.state)) throw new Error('service_reception_confirmation_mismatch');
  return approveServiceGrant(userId, input);
}

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { safeId } from '../../storage';
import { spaceWorkspaceDir, userContactDeletionFencesFile, userContactsFile } from '../../paths';
import { isValidP3394AgentId } from '../p3394_bridge/identity';
import { serviceDigest, serviceKeyFingerprint, type ServiceGrantReceipt } from '../p3394_bridge/service-identity';
import { captureServiceOwnerGuard, SERVICE_EXECUTION_CAPABILITY } from '../p3394_bridge/service-execution-grants';
import { importServiceGrantReceipt, listServiceOwnerContacts, listServicePeerPins, serviceContactGeneration } from '../contacts/service-authorizations';

/** Existing data only: no provisioning, Hub round trip, private BOT history,
 * default workspace or implicit authority is introduced by the owner panel. */
export async function getServiceOwnerOptions(uid: string, hostGuard: () => void) {
  const assert = captureServiceOwnerGuard(uid, hostGuard);
  const { listReceptionAgentsReadOnly, getAgentRuntimeSpecForUser } = await import('../agents');
  const { isAgentEnabled } = await import('../component_enabled');
  const contacts = await listServiceOwnerContacts(uid); assert();
  const agents: Array<{ agentId: string; name: string }> = [];
  for (const row of await listReceptionAgentsReadOnly(uid)) {
    const agent = await getAgentRuntimeSpecForUser(uid, row.agent_id); assert();
    if (agent && agent.agent_id === row.agent_id && agent.enabled !== false && isAgentEnabled(uid, row.agent_id, agent.enabled)
      && (!agent.runtime || agent.runtime.kind === 'in_process')) agents.push({ agentId: row.agent_id, name: row.name });
  }
  const pins = (await listServicePeerPins(uid)).map(pin => ({ id: pin.id, accountId: pin.accountId, botId: pin.botId, applicationId: pin.applicationId, endpoint: pin.endpoint, publicKeyFingerprint: serviceKeyFingerprint(pin.publicKey) })); assert();
  const { listReceptionSpacesReadOnly } = await import('../spaces');
  const { validateReceptionWorkspaceGrant } = await import('./reception-service');
  const workspaces: Array<{ spaceId: string; name: string; workspaceRoot: string }> = [];
  for (const space of await listReceptionSpacesReadOnly(uid)) {
    const root = validateReceptionWorkspaceGrant(spaceWorkspaceDir(uid, space.space_id));
    if (root) workspaces.push({ spaceId: space.space_id, name: space.name, workspaceRoot: root });
  }
  assert(); return { agents, contacts, pins, workspaces, capabilities: [SERVICE_EXECUTION_CAPABILITY] };
}
export interface ServicePeerPairingSelection { remoteNodeId: string; peerAccountId: string; peerBotId: string; applicationId: string; publicKey: string }
async function resolvePairing(uid: string, input: ServicePeerPairingSelection, assert: () => void) {
  assert();
  if (!safeId(input.peerAccountId) || !isValidP3394AgentId(input.peerBotId) || !isValidP3394AgentId(input.applicationId)) throw new Error('service_invalid_identity');
  const publicKeyFingerprint = serviceKeyFingerprint(input.publicKey);
  const { listRemoteNodes } = await import('../p3394_bridge/remote-nodes'); assert();
  const node = listRemoteNodes().nodes.find(n => n.id === input.remoteNodeId && n.enabled);
  if (!node) throw new Error('service_remote_node_unavailable');
  if (node.expected_identity && node.expected_identity !== input.applicationId) throw new Error('service_application_identity_mismatch');
  const readFacts = () => {
    const raw = (file: string) => { try { return fs.readFileSync(file, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; } };
    return serviceDigest([listRemoteNodes().nodes.find(n => n.id === input.remoteNodeId), raw(userContactDeletionFencesFile(uid)), raw(userContactsFile(uid))]);
  };
  const facts = readFacts();
  const generation = await serviceContactGeneration(uid, input.peerAccountId); assert();
  const assertFacts = () => { assert(); if (readFacts() !== facts) throw new Error('service_pairing_preview_changed'); };
  assertFacts();
  return { endpoint: node.endpoint, publicKeyFingerprint, assertFacts, digest: serviceDigest([input, node.endpoint, node.expected_identity, generation, facts]) };
}
const pairingPreviews = new Map<string, { uid: string; digest: string; assert: () => void; expires: number }>();
export async function previewServicePeerPairing(uid: string, input: ServicePeerPairingSelection, hostGuard: () => void) {
  const assert = captureServiceOwnerGuard(uid, hostGuard); const resolved = await resolvePairing(uid, input, assert);
  for (const [key, entry] of pairingPreviews) if (entry.expires <= Date.now()) pairingPreviews.delete(key);
  if (pairingPreviews.size >= 128) throw new Error('service_pairing_preview_busy');
  const snapshot = crypto.randomBytes(24).toString('hex'); pairingPreviews.set(snapshot, { uid, digest: resolved.digest, assert: resolved.assertFacts, expires: Date.now() + 300_000 });
  return { ...input, endpoint: resolved.endpoint, publicKeyFingerprint: resolved.publicKeyFingerprint, snapshot };
}
export async function confirmServicePeerPairing(uid: string, input: ServicePeerPairingSelection & { expectedPreviewSnapshot: string; confirmation: 'owner-confirmed' }, hostGuard: () => void) {
  const assert = captureServiceOwnerGuard(uid, hostGuard);
  if (input.confirmation !== 'owner-confirmed') throw new Error('service_owner_confirmation_required');
  const preview = pairingPreviews.get(input.expectedPreviewSnapshot); pairingPreviews.delete(input.expectedPreviewSnapshot);
  if (!preview || preview.uid !== uid || preview.expires <= Date.now()) throw new Error('service_pairing_preview_changed');
  preview.assert(); const { expectedPreviewSnapshot: _snapshot, confirmation: _confirmation, ...selection } = input;
  const resolved = await resolvePairing(uid, selection, assert); preview.assert();
  if (resolved.digest !== preview.digest) throw new Error('service_pairing_preview_changed');
  const { getP3394BridgeHandle } = await import('../p3394_bridge/app-wiring');
  const { bindRemoteNodeServiceIdentity, registerServiceRemoteNode } = await import('../p3394_bridge/remote-nodes');
  const handle = getP3394BridgeHandle();
  if (!handle || handle.ownerUserId !== uid || !handle.assertCurrentAccount) throw new Error('service_bridge_owner_required');
  const commit = () => {
    assert(); preview.assert(); resolved.assertFacts();
    const current = getP3394BridgeHandle();
    if (current !== handle) throw new Error('service_bridge_owner_changed');
    handle.assertCurrentAccount!();
  };
  commit();
  const paired = await bindRemoteNodeServiceIdentity(uid, input.remoteNodeId, { peerAccountId: input.peerAccountId, peerBotId: input.peerBotId, applicationId: input.applicationId, publicKey: input.publicKey, confirmation: 'owner-confirmed' }, commit);
  commit();
  const registered = await registerServiceRemoteNode(uid, input.remoteNodeId, paired.pin.id, handle.registry, commit);
  commit();
  if (!registered.ok) throw new Error('service_registry_registration_failed');
  return paired;
}
export async function importServiceOwnerReceipt(uid: string, input: { pinId: string; receipt: ServiceGrantReceipt }, hostGuard: () => void): Promise<{ grantId: string; scopeDigest: string }> {
  const assert = captureServiceOwnerGuard(uid, hostGuard);
  const digest = (input.receipt?.grant as { scopeDigest?: unknown })?.scopeDigest;
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) || input.receipt.grant.capability !== SERVICE_EXECUTION_CAPABILITY) throw new Error('service_grant_receipt_invalid');
  await importServiceGrantReceipt(uid, input.pinId, input.receipt, assert); assert();
  return { grantId: input.receipt.grant.id, scopeDigest: digest };
}
