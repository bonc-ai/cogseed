import { z } from 'zod';
import { invokeContract } from './bridge';

const id = z.string().min(1);
const success = z.object({ ok: z.literal(true) });
export const summaryCapability = 'workspace.summary.read.v1';
const options = z.object({
  contacts: z.array(z.object({ accountId: id, name: z.string() })),
  pins: z.array(z.object({ id, accountId: id, botId: id, endpoint: id, applicationId: id })),
  agents: z.array(z.object({ agentId: id, name: z.string() })),
  workspaces: z.array(z.object({ spaceId: id, name: z.string(), workspaceRoot: id })),
  capabilities: z.array(id),
});
export type ServiceOptions = z.output<typeof options>;

export async function readServiceOptions(nodeId: string) {
  const result = await invokeContract({ channel: 'p3394.remote.service.options', result: success.extend({ options }) }, { nodeId });
  return result.options;
}

const pairing = z.object({ remoteNodeId: id, peerAccountId: id, peerBotId: id, applicationId: id, publicKey: id });
const grant = z.object({ pinId: id, targetBotId: id, capability: z.literal(summaryCapability), workspace: id, expiresAt: id });
const pairPreview = pairing.extend({ endpoint: id, publicKeyFingerprint: id, snapshot: id });
const grantPreview = grant.extend({
  callerAccountId: id, callerBotId: id, targetName: id, workspaceRoot: id, scopeDigest: id, snapshot: id,
});
export type ServiceSelection = z.input<typeof pairing> | z.input<typeof grant>;
export type ServicePreview = z.output<typeof pairPreview> | z.output<typeof grantPreview>;

export async function previewService(selection: ServiceSelection): Promise<ServicePreview> {
  if ('remoteNodeId' in selection) {
    return (await invokeContract({ channel: 'p3394.remote.service.pairPreview',
      result: success.extend({ preview: pairPreview }) }, selection)).preview;
  }
  return (await invokeContract({ channel: 'p3394.remote.service.preview',
    result: success.extend({ preview: grantPreview }) }, selection)).preview;
}

export type ServiceReceipt = { grantId: string; scopeDigest: string; receipt?: unknown };
export async function confirmService(selection: ServiceSelection, snapshot: string): Promise<ServiceReceipt | null> {
  const input = { ...selection, expectedPreviewSnapshot: snapshot, confirmation: 'owner-confirmed' };
  if ('remoteNodeId' in selection) {
    const result = await invokeContract({ channel: 'p3394.remote.service.pairConfirm',
      result: success.extend({ nodeId: id, pinId: id }) }, input);
    if (result.nodeId !== selection.remoteNodeId) throw new Error('service_pairing_preview_changed');
    return null;
  }
  const result = await invokeContract({ channel: 'p3394.remote.service.confirm', result: success.extend({
    grant: z.object({ id, scopeDigest: id }), receipt: z.record(z.unknown()),
  }) }, input);
  return { grantId: result.grant.id, scopeDigest: result.grant.scopeDigest, receipt: result.receipt };
}

export async function importServiceReceipt(pinId: string, receipt: unknown): Promise<ServiceReceipt> {
  return invokeContract({ channel: 'p3394.remote.service.importReceipt',
    result: success.extend({ grantId: id, scopeDigest: id }) }, { pinId, receipt });
}
