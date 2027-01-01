import { z } from 'zod';
import { invokeContract } from './bridge';

const localCli = z.object({
  type: z.string(),
  available: z.boolean(),
  version: z.string().nullable().optional(),
});
const gateway = z.object({
  cli: z.string(),
  agent_id: z.string(),
  running: z.boolean(),
  port: z.number().int().positive().max(65535).optional(),
  pid: z.number().int().positive().optional(),
});
const peer = z.object({
  agent_id: z.string(),
  online: z.boolean(),
  gateway_pid: z.number().int().positive().optional(),
  disabled: z.boolean(),
  endpoints: z.array(z.string()),
});
const remoteNode = z.object({
  id: z.string(),
  label: z.string(),
  endpoint: z.string(),
  expected_identity: z.string().optional(),
  enabled: z.boolean(),
});
const snapshot = z.object({ entries: z.array(localCli), gateways: z.array(gateway), peers: z.array(peer),
  bound: z.record(z.array(z.string())).optional() });
const addResult = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), node: remoteNode }),
  z.object({ ok: z.literal(false), error: z.object({ reason: z.string() }) }),
]);

export type ExternalAgentsSnapshot = z.output<typeof snapshot>;
export type RemoteAgentNode = z.output<typeof remoteNode>;

export async function readExternalAgents(force = false) {
  return invokeContract({ channel: 'p3394.external.list', result: snapshot }, { force });
}

export async function readRemoteAgentNodes() {
  const result = await invokeContract({
    channel: 'p3394.remote.list',
    result: z.object({ nodes: z.array(remoteNode) }),
  }, {});
  return result.nodes;
}

export async function startExternalAgent(cli: string, alias?: string) {
  const result = await invokeContract({
    channel: 'p3394.external.start', result: z.object({ ok: z.literal(true), gateway }),
  }, { cli, ...(alias ? { alias } : {}) });
  if (result.gateway.cli !== cli) throw new Error('Gateway does not match requested CLI');
  return result.gateway;
}

export async function stopExternalAgent(cli: string) {
  await invokeContract({
    channel: 'p3394.external.stop', result: z.object({ ok: z.literal(true) }).passthrough(),
  }, { cli });
}

export function addRemoteAgentNode(input: {
  label: string;
  endpoint: string;
  token: string;
  expected_identity?: string;
}) {
  return invokeContract({ channel: 'p3394.remote.add', result: addResult, acceptFailure: true }, input);
}

export function editRemoteAgentNode(input: {
  id: string; label: string; endpoint: string; token?: string; expected_identity?: string;
}) {
  return invokeContract({ channel: 'p3394.remote.update', result: addResult, acceptFailure: true }, input);
}

const probeResult = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), peer_agent_id: z.string().min(1) }),
  z.object({ ok: z.literal(false), error: z.object({ reason: z.string() }) }),
]);

export function testRemoteAgentNode(id: string) {
  return invokeContract({ channel: 'p3394.remote.test', result: probeResult, acceptFailure: true }, { id });
}

const peerToggleResult = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), agent_id: z.string(), disabled: z.boolean() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

export async function toggleExternalAgentPeer(agentId: string, disabled: boolean) {
  const result = await invokeContract({ channel: 'p3394.peers.toggle', result: peerToggleResult, acceptFailure: true },
    { agentId, disabled });
  if (result.ok && (result.agent_id !== agentId || result.disabled !== disabled)) {
    throw new Error('p3394_peer_toggle_mismatch');
  }
  return result;
}

const peerRevokeResult = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), removed: z.string() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

export async function revokeExternalAgentPeer(agentId: string) {
  const result = await invokeContract({ channel: 'p3394.peers.revoke', result: peerRevokeResult, acceptFailure: true },
    { agentId });
  if (result.ok && result.removed !== agentId) throw new Error('p3394_peer_revoke_mismatch');
  return result;
}

const remoteRemoveResult = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), expected_identity: z.string().optional() }).passthrough(),
  z.object({ ok: z.literal(false), error: z.object({ reason: z.string(), message: z.string().optional() }).passthrough() }),
]);

export async function removeRemoteAgentNode(id: string) {
  return invokeContract({ channel: 'p3394.remote.remove', result: remoteRemoveResult, acceptFailure: true }, { id });
}
