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
});
const peer = z.object({
  agent_id: z.string(),
  online: z.boolean(),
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
const snapshot = z.object({ entries: z.array(localCli), gateways: z.array(gateway), peers: z.array(peer) });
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

export async function startExternalAgent(cli: string) {
  const result = await invokeContract({
    channel: 'p3394.external.start', result: z.object({ ok: z.literal(true), gateway }),
  }, { cli });
  if (result.gateway.cli !== cli) throw new Error('Gateway does not match requested CLI');
  return result.gateway;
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
