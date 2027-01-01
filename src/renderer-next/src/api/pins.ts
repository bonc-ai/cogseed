import { z } from 'zod';
import { invokeContract } from './bridge';

export const pinnedAssetSchema = z.object({
  projectionId: z.string().min(1),
  assetId: z.string().min(1),
  title: z.string(),
  version: z.string(),
});

export type PinnedAsset = z.output<typeof pinnedAssetSchema>;

const listPinsContract = {
  channel: 'cognition.pins.list',
  result: z.object({ items: z.array(pinnedAssetSchema) }),
} as const;

const revokePinContract = {
  channel: 'cognition.pins.revoke',
  result: z.object({ projection: z.object({ status: z.literal('revoked') }) }),
} as const;

export async function listConversationPins(cid: string): Promise<PinnedAsset[]> {
  const res = await invokeContract(listPinsContract, { cid });
  return res.items;
}

export async function revokeConversationPin(projectionId: string): Promise<{ status: 'revoked' }> {
  const res = await invokeContract(revokePinContract, { pinId: projectionId, projectionId });
  return res.projection;
}
