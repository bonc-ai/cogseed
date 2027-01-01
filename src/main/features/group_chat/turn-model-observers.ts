/** Model observations are scoped to the live dispatch. Durable execution
 * receipts and publication checks have their own ownership guards. */
import type { ChatOptions, ChatResolvedRuntime } from '../../model/client';
import type { SkillTurnBuffer } from '../expert_signals/turn_hooks';
import type { AssetUsageClaim } from '../cognition/asset-usage-claim';
import type { GroupListener } from './bus';
import type { Actor } from './state';
import type { GroupMessage } from './visibility';

export function nativeTurnObservers(input: {
  actor: Actor;
  cid: string;
  turnId: string;
  turnThinkingLevel: 'auto' | 'off' | 'low' | 'high';
  acceptsCallback: () => boolean;
  emit: GroupListener;
  recordRuntime: (runtime: ChatResolvedRuntime, meta: NonNullable<GroupMessage['exec_meta']>) => void;
  turnCognitionSaveReceipts: NonNullable<GroupMessage['cognition_save_receipts']>;
  turnAssetUsageClaims: AssetUsageClaim[];
  turnArtifacts: Array<{ id: string; title: string }>;
  skillBuffer: SkillTurnBuffer;
  invokedSkillIds: Set<string>;
}) {
  const { actor, cid, turnId, turnThinkingLevel, acceptsCallback, turnCognitionSaveReceipts,
    turnAssetUsageClaims, turnArtifacts, skillBuffer, invokedSkillIds } = input;
  return {
    onCognitionSaveReceipt: (receipt) => {
      if (!acceptsCallback()) return;
      const existingIndex = turnCognitionSaveReceipts.findIndex((item) => item.target === receipt.target && item.id === receipt.id && item.outcome === receipt.outcome);
      if (existingIndex >= 0) {
        turnCognitionSaveReceipts[existingIndex] = { ...receipt };
        return;
      }
      turnCognitionSaveReceipts.push({ ...receipt });
    },
    onAssetUsageClaim: (claim) => {
      if (!acceptsCallback()) return;
      const index = turnAssetUsageClaims.findIndex((item) => item.assetId === claim.assetId && item.assetVersion === claim.assetVersion);
      if (index >= 0) turnAssetUsageClaims[index] = { ...claim };
      else if (turnAssetUsageClaims.length < 12) turnAssetUsageClaims.push({ ...claim });
      else throw new Error('asset usage report limit reached');
    },
    onResolvedRuntime(runtime) {
      if (!acceptsCallback()) return;
      const meta = { provider: runtime.providerId, model: runtime.modelId, effort: turnThinkingLevel };
      input.recordRuntime(runtime, meta);
      input.emit({
        type: 'process', cid, actor: actor.id, turn_id: turnId,
        data: {
          type: 'event',
          event: {
            stream: 'execution',
            data: { phase: 'config', actor: actor.id, agent_id: actor.id, ...meta, runtime: 'model' },
          },
        },
      });
    },
    onArtifactCreated: artifact => {
      if (!acceptsCallback()) return;
      turnArtifacts.push(artifact);
      input.emit({
        type: "artifact_created", cid, actor: actor.id, turn_id: turnId,
        artifact: { id: artifact.id, title: artifact.title, agent_id: actor.id },
      });
    },
    onSkillAdvertised: (id, sys) => { if (acceptsCallback()) skillBuffer.recordAdvertised(id, sys); },
    onSkillInvoked: (id, sys, trig, evidence) => {
      if (!acceptsCallback()) return;
      if (id) invokedSkillIds.add(id);
      skillBuffer.recordInvoked(id, sys, trig, evidence);
    },
  } satisfies Partial<ChatOptions>;
}
