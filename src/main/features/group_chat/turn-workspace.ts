/** Per-turn directory, historical source and reception authorization. */
import * as path from 'node:path';
import { createLogger } from '../../logger';
import { logErrorRef, maskId } from '../../util/log-redact';
import type { ChatOptions } from '../../model/client';
import type { QueueItem } from './bus';
import { readState, type Actor } from './state';
import type { GroupMessage } from './visibility';

const log = createLogger('group_chat.turn-workspace');

async function writableRoots(uid: string, cid: string, workingDir: string) {
  // The resolver has already applied a valid explicit directory. A stale
  // coding-agent cwd is not an independent writable grant.
  const state = await readState(uid, cid);
  const roots = (state.tool_extra_roots || []).filter(root => path.isAbsolute(root));
  if (path.isAbsolute(workingDir) && !roots.some(root => path.resolve(root) === path.resolve(workingDir))) {
    roots.push(path.resolve(workingDir));
  }
  return roots;
}

export async function prepareTurnWorkspace(uid: string, cid: string, actor: Actor, item: Readonly<QueueItem>) {
  const { resolveTurnWorkspace } = await import('./conv_workspace');
  const { conversation, workingDir } = await resolveTurnWorkspace(uid, cid);
  const turnProjectId = typeof conversation?.project_id === 'string' && conversation.project_id || undefined;
  const turnSpaceId = typeof conversation?.space_id === 'string' && conversation.space_id || undefined;
  const turnConversationKind = (typeof conversation?.kind === 'string' && conversation.kind) || (actor.kind === 'commander' ? 'normal' : undefined);
  const terminalSourceScope: GroupMessage['source_scope'] = conversation ? Object.freeze({
    version: 1 as const, assistant_id: actor.id, workspace_id: turnSpaceId ?? null,
    ...(turnProjectId ? { project_id: turnProjectId } : {}),
  }) : undefined;
  const mode = conversation?.permission_mode;
  let turnPermissionMode = (mode === 'full' || mode === 'auto_approve' || mode === 'ask' || mode === 'danger_full_access')
    ? mode as ChatOptions['permissionMode'] : undefined;
  let turnWriteApproval: ChatOptions['beforeWriteApproval'];
  let turnShellApproval: ChatOptions['beforeShellApproval'];
  let turnReceptionScope: import('../a2a/reception-scope').TrustedReceptionScope | null = null;
  // Approval setup errors stop a known inbound reception before any model/tool
  // work. A local user's turn in the same bidirectional CID keeps its own mode.
  if (item.receptionSourceActorId) {
    const { receptionApprovalsForTurn } = await import('../a2a/reception-approval');
    const approvals = await receptionApprovalsForTurn(uid, cid, item.turnId, item.receptionSourceActorId);
    if (!approvals?.beforeWriteApproval || !approvals.beforeShellApproval) {
      throw new Error('E_ACTION_APPROVAL_UNAVAILABLE');
    }
    turnPermissionMode = 'ask';
    turnWriteApproval = approvals.beforeWriteApproval;
    turnShellApproval = approvals.beforeShellApproval;
    // A trusted inbound reception without a currently valid single-root grant
    // must not run at all: refusing here is the fail-closed boundary (never
    // mkdir a new grant, never fall back to the default workspace).
    const { freezeTrustedReceptionScope } = await import('../a2a/reception-service');
    turnReceptionScope = freezeTrustedReceptionScope(
      uid, cid, conversation?.a2a, item.receptionSourceActorId,
    );
    if (!turnReceptionScope) throw new Error('E_RECEPTION_SCOPE_UNAVAILABLE');
  }

  const turnSpaceScope = turnSpaceId
    ? await (await import('../spaces')).resolveSpaceScope(uid, turnSpaceId).catch(error => {
        log.warn('space scope resolution failed', { cid: maskId(cid), error: logErrorRef(error) });
        return null;
      })
    : null;
  return {
    workingDir, turnProjectId, turnSpaceId, turnConversationKind, terminalSourceScope, turnSpaceScope,
    personalWorkspace: !!conversation?.personal_bot_agent_id, turnPermissionMode, turnWriteApproval,
    turnShellApproval, turnReceptionScope, turnToolExtraRoots: await writableRoots(uid, cid, workingDir),
  };
}
