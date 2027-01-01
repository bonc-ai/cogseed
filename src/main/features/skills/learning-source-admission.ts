/** Read-only use of an exact published skill. Frozen approval is distinct from
 * mutable candidate lifecycle and from draft/new-publication grants. No writes,
 * recovery, model work, or persistent permission/cache store. */
import { isDeepStrictEqual } from 'node:util';
import { userKstarSkillGrandfatherFile } from '../../paths';
import { safeId } from '../../storage';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';
import { createReadInputProof } from '../../util/read-input-proof';
import { isAssetScopeAllowed, type AssetScopeContext } from '../cognition/scope-policy';
import {
  computeKstarGrandfatherBindingHash,
  ensureKstarLegacyCutoverMigrated,
  readKstarGrandfatherReceiptSync,
} from '../kstar/kstar-legacy-cutover-migrate';
import { readApprovedSkillVersionSource } from '../skill_evolution/service';
import { readSkillVersionEnvelope, skillVersionsPath, type SkillVersionRecord } from './version-store';

export interface SkillVersionUseContext extends AssetScopeContext {
  /** Host logical identity: missing=unknown, null=verified default space. */
  resolvedWorkspaceId?: string | null;
  conversationId?: string;
  /** Operation-local host task/session/context fence, never serialized. */
  assertCurrent?: () => void;
}
export interface SkillVersionUseAdmission {
  kind: 'legacy' | 'manual' | 'scoped';
  assertCurrent(): void;
}

/** Host-only convenience for registry/runner contexts; the active conversation
 * is read through its owner, never guessed from absent params or filesystem cwd. */
export async function captureSkillUseContext(userId: string, conversationId: string, agentId?: string): Promise<SkillVersionUseContext> {
  const account = captureSessionAccountGuard(userId), inputs = createReadInputProof();
  if (!safeId(conversationId)) throw new Error('skill use conversation unavailable');
  const source = await (await import('../chats')).getConversationSourceSnapshot(userId, conversationId);
  if (!source) throw new Error('skill use conversation unavailable');
  const conversation = source.conversation;
  const assertCurrent = () => { account(); source.assertCurrent(); inputs.assertCurrent(); };
  assertCurrent();
  return { ...(agentId ? { agentId } : {}), conversationId,
    resolvedWorkspaceId: conversation.space_id || null,
    ...(conversation.space_id ? { workspaceId: conversation.space_id } : {}),
    ...(conversation.project_id ? { projectId: conversation.project_id } : {}),
    conversationKind: conversation.kind, assertCurrent };
}

/** Exact record is re-read from its original ledger, never trusted from caller.
 * BOT-native `bot_envelope` skills verify directly against their envelope/proposal
 * lineage; pre-cutover `evolutionMode === 'kstar'` versions verify fail-closed
 * against their tamper-evident grandfather receipt without traversing legacy 4 tables. */
export async function assertSkillVersionUse(userId: string, skillId: string, requested: SkillVersionRecord,
  context: SkillVersionUseContext = {}): Promise<SkillVersionUseAdmission> {
  // Capture before the first await even when old manual callers have no active
  // account. A failed capture cannot later heal into scoped source authority.
  let account: () => void;
  try { account = captureSessionAccountGuard(userId); }
  catch (error) { account = () => { throw error; }; }
  const inputs = createReadInputProof();
  if (!safeId(skillId) || !safeId(requested.revisionId)) throw new Error('skill exact version unavailable');
  inputs.file(skillVersionsPath(userId, skillId));
  const envelope = await readSkillVersionEnvelope(userId, skillId);
  const records = envelope.records.filter(record => record.revisionId === requested.revisionId
    && record.version === requested.version && record.manifestHash === requested.manifestHash);
  if (records.length !== 1 || !isDeepStrictEqual(records[0].source, requested.source))
    throw new Error('skill exact version/source conflict');
  const record = records[0];
  let scoped = false;
  const assertCurrent = () => { if (scoped) account(); context.assertCurrent?.(); inputs.assertCurrent(); };

  const snapshot = readApprovedSkillVersionSource(userId, skillId, record, inputs);
  const isLegacyKstar = record.source.evolutionMode === 'kstar' || Boolean(snapshot);
  if (!isLegacyKstar) {
    assertCurrent();
    return {
      kind: record.source.kind === 'manual_edit'
        || record.source.evolutionMode === 'human'
        || record.source.evolutionMode === 'bot_envelope'
        ? 'manual'
        : 'legacy',
      assertCurrent,
    };
  }

  // Legacy KSTAR-promoted version: verify against tamper-evident grandfather receipt.
  await ensureKstarLegacyCutoverMigrated(userId);
  const grandfatherFile = userKstarSkillGrandfatherFile(userId);
  inputs.file(grandfatherFile);
  const receipt = readKstarGrandfatherReceiptSync(userId);
  const entry = receipt?.entries?.[`${skillId}:${record.revisionId}`];
  if (!receipt || receipt.ownerId !== userId || !entry) {
    throw new Error('skill legacy kstar grandfather receipt unavailable');
  }
  const expectedBinding = computeKstarGrandfatherBindingHash(userId, skillId, record);
  if (entry.bindingHash !== expectedBinding) {
    throw new Error('skill legacy kstar grandfather receipt tampered');
  }

  const origin = entry.sourceOrigin;
  const scopePolicy = entry.scopePolicy || snapshot?.scopePolicy;
  if (origin && scopePolicy) {
    scoped = true;
    account();
    if (
      (origin.assistantId !== undefined && context.agentId !== origin.assistantId)
      || context.resolvedWorkspaceId === undefined
      || (origin.workspaceId !== undefined && context.resolvedWorkspaceId !== origin.workspaceId)
      || (context.workspaceId !== undefined && origin.workspaceId !== undefined && context.workspaceId !== (origin.workspaceId ?? undefined))
      || (origin.projectId !== undefined && context.projectId !== origin.projectId)
      || !isAssetScopeAllowed(scopePolicy, { ...context, workspaceId: context.resolvedWorkspaceId ?? undefined })
    ) {
      throw new Error('skill source scope does not allow this actor/space/project');
    }
    assertCurrent();
    return { kind: 'scoped', assertCurrent };
  }

  assertCurrent();
  return { kind: 'legacy', assertCurrent };
}
