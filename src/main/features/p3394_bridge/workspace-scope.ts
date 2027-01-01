/** A P3394 context belongs to the local account, originating BOT and space.
 * The peer is added by the session store. The key stays local and never
 * replaces the original conversation/task evidence used to deliver a reply.
 * Restricted-space personal scopes also bind the assistant's grant
 * generation; a legacy grant without an id gets a distinct token that no
 * pre-generation key can match. */
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { dirname } from 'node:path';
import { createReadInputProof } from '../../util/read-input-proof';
import { conversationLayout } from '../../util/project-layout';
import { readJsonSync } from '../../storage';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';
import { captureConversationSourceScopeGuard, readConversationSourceSync, type Conversation } from '../chats';
import { t } from '../../i18n';
import { resolvePersonalBotAgent, validatePersonalBotSpace } from '../personal_bot';

/** Bind the canonical path to the directory itself, never to changing
 * contents or mtime. Implicit workspaces are lazy: pin their nearest existing
 * ancestor until the directory exists. Never mkdir or grant a fallback path. */
function directoryIdentity(root: string): string {
  let existing = root;
  for (;;) {
    const stat = statSync(existing, { bigint: true, throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      const identity = [root, existing, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)];
      return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    }
    if (stat || existing === dirname(existing)) throw new Error('p3394_codex_scope_unavailable');
    existing = dirname(existing);
  }
}

async function managedCodexGuard() {
  const { listExternalGateways } = await import('./external-gateways');
  const { listP3394Peers } = await import('./app-wiring');
  return () => {
    const managed = listExternalGateways().find(g => g.running && g.cli === 'codex');
    const peer = listP3394Peers().find(p => p.agent_id === 'codex');
    // The manager holds the live child handle. Persisted peers may omit
    // their advisory PID, but must point only at this child's loopback port.
    if (!managed || !peer || peer.disabled || (peer.gateway_pid !== undefined && peer.gateway_pid !== managed.pid)
      || peer.endpoints.length !== 1
      || peer.endpoints[0] !== 'http://127.0.0.1:' + managed.port) throw new Error('p3394_codex_gateway_changed');
  };
}

async function captureGroupGatewayScope(
  userId: string, conversation: Conversation, codex: { workingDir?: string; agentId?: string },
) {
  const { conversation_id: cid, space_id: spaceId, group_parent_id: parentId } = conversation;
  if (!spaceId || !codex.agentId || !codex.workingDir) throw new Error('p3394_codex_scope_unavailable');
  const account = captureSessionAccountGuard(userId);
  const scope = captureConversationSourceScopeGuard(userId, conversation);
  const parent = parentId && readConversationSourceSync(userId, parentId);
  if (parentId && !parent) throw new Error('p3394_group_parent_unavailable');
  const checkParent = parent ? captureConversationSourceScopeGuard(userId, parent) : undefined;
  const proof = createReadInputProof();
  const { groupCandidates } = await import('../group_chat/message-routing');
  const member = (await groupCandidates(userId, cid, proof)).find(agent => agent.agent_id === codex.agentId);
  if (member?.runtime?.kind !== 'p3394-gateway' || member.runtime.cli !== 'codex') {
    throw new Error('p3394_codex_scope_unavailable');
  }
  // groupCandidates has already pinned the parent/topic rosters and space
  // metadata in this proof. A re-invite must not reopen an old peer thread.
  const { getSpace } = await import('../spaces');
  const { readMembers } = await import('../group_chat/state');
  const space = await getSpace(userId, spaceId);
  if (!space) throw new Error('p3394_group_scope_changed');
  const joined = async (id: string) => (await readMembers(userId, id)).actors
    .find(actor => actor.kind === 'agent' && actor.id === codex.agentId)?.joined_at;
  const grants = [space.agent_grant_ids?.[codex.agentId], await joined(cid), parentId && await joined(parentId)];
  const { resolveTurnWorkspace } = await import('../group_chat/conv_workspace');
  const { captureWorkspacePathIdentity } = await import('../personal_bot_file_scope');
  const { canonicalizePath } = await import('../../util/path-sandbox');
  const file = conversationLayout(userId, cid, conversation.project_id ?? null).stateFile;
  // Status and activity writes are frequent and do not change directory access.
  const selection = () => {
    const state = readJsonSync(file, { strict: true });
    return JSON.stringify([state.coding_project_dir_explicit, state.coding_project_dir, state.workspace_dir]);
  };
  const selected = selection();
  const { workingDir } = await resolveTurnWorkspace(userId, cid);
  const root = canonicalizePath(workingDir);
  if (root !== canonicalizePath(codex.workingDir)) throw new Error('p3394_codex_workspace_mismatch');
  const directory = captureWorkspacePathIdentity(workingDir);
  const assertGateway = await managedCodexGuard();
  const assertCurrent = () => {
    account();
    scope();
    checkParent?.();
    proof.assertCurrent();
    directory();
    if (selection() !== selected || readConversationSourceSync(userId, cid)?.group_parent_id !== parentId) {
      throw new Error('p3394_group_scope_changed');
    }
  };
  assertCurrent();
  // Group/topic ids are derived from client request ids and can coincide
  // across accounts. Never adopt an old cid-only session as proof of ownership.
  const directoryId = directoryIdentity(root);
  const key = JSON.stringify(['group-workspace', userId, spaceId, cid, codex.agentId, directoryId, ...grants]);
  return { key, assertCurrent, assertGateway, codexWorkspace: true, codexThreadName: undefined };
}

/** A member admitted before grant generations were recorded has no id.
 * Absence does not prove that no remove/re-invite happened while old builds
 * reused the same key. Keep that current membership usable, but give the
 * unproven generation its own non-string token. Previous key formats used
 * `null` or omitted the slot, so they can never be re-entered by accident;
 * a string grant id can never equal this array. No grant is invented and
 * no stored session is removed. Once the member is removed and re-added,
 * spaces.ts allocates a fresh UUID and the scope rotates normally. */
const LEGACY_GRANT_GENERATION = ['legacy-grant-generation', 'unproven'] as const;
function grantGeneration(
  space: { agent_grant_ids?: Record<string, string> } | null, agentId: string,
): string | readonly string[] {
  return space?.agent_grant_ids?.[agentId] ?? LEGACY_GRANT_GENERATION;
}

export async function captureP3394WorkspaceScope(
  userId: string, cid: string, codex?: { workingDir?: string; agentId?: string },
  gatewayTurn = false,
) {
  const conversation = readConversationSourceSync(userId, cid);
  const assistantId = conversation?.personal_bot_agent_id;
  if (conversation?.kind === 'group' && !assistantId && !conversation.a2a && (gatewayTurn || codex)) {
    if (!codex) throw new Error('p3394_group_gateway_unavailable');
    return captureGroupGatewayScope(userId, conversation, codex);
  }
  if (!conversation || !assistantId || conversation.a2a || conversation.kind === 'service_guest') return;
  const spaceId = conversation.space_id || null;
  // An unscoped historical record cannot claim the BOT's default space.
  if (!spaceId && (conversation.project_id ||
    (conversation.personal_bot_default_scope !== true && conversation.kind !== 'checkpoint-branch'))) return;
  const account = captureSessionAccountGuard(userId);
  const scope = captureConversationSourceScopeGuard(userId, conversation);
  const proof = createReadInputProof();
  await validatePersonalBotSpace(userId, spaceId, assistantId, proof, 'execute');
  const identity: unknown[] = ['bot-workspace', userId, assistantId, spaceId];
  // Restricted personal scopes must carry the assistant's own grant
  // generation on every peer path, not only the Codex one. The default
  // space has no membership grant and keeps its existing identity exactly.
  let space: { name: string; agent_grant_ids?: Record<string, string> } | null = null;
  if (spaceId) space = await (await import('../spaces')).getSpace(userId, spaceId);
  let directory: { root: string; assertCurrent(): void } | null = null;
  let assertGateway: (() => void) | undefined;
  let codexThreadName: string | undefined;
  if (codex) {
    const { capturePersonalBotExecutionWorkspaceScope } = await import('../personal_bot_file_scope');
    const { canonicalizePath } = await import('../../util/path-sandbox');
    directory = await capturePersonalBotExecutionWorkspaceScope(userId, cid, { requirePersonal: true, spaceId });
    if (!directory || !codex.workingDir || directory.root !== canonicalizePath(codex.workingDir)) {
      throw new Error('p3394_codex_workspace_mismatch');
    }
    if (spaceId) {
      // A bare peer string is not a space member. Only an admitted local
      // collaborator can request a scoped native thread.
      if (!codex.agentId) throw new Error('p3394_codex_scope_unavailable');
      await validatePersonalBotSpace(userId, spaceId, codex.agentId, proof, 'execute');
      const { getAgentForChatDispatch } = await import('../agents');
      const member = await getAgentForChatDispatch(userId, codex.agentId, proof);
      if (member?.runtime?.kind !== 'p3394-gateway' || member.runtime.cli !== 'codex' || member.enabled === false) {
        throw new Error('p3394_codex_scope_unavailable');
      }
    }
    // Presentation only. Keep the stable account/assistant/space key below
    // independent of renames, locale changes, message text and task ids.
    const owner = await resolvePersonalBotAgent(userId, assistantId, { proof });
    if (spaceId && !space) throw new Error('p3394_codex_scope_unavailable');
    identity.push(codex.agentId ?? 'codex', directoryIdentity(directory.root));
    if (space && codex.agentId) {
      // A re-invitation must not revive the thread from an earlier grant.
      // Scope only this collaborator, so unrelated member edits do not reset it.
      identity.push(grantGeneration(space, assistantId), grantGeneration(space, codex.agentId));
    }
    const label = (value?: string) => Array.from((value ?? '').replace(/\s+/gu, ' ').trim()).slice(0, 100).join('');
    const assistant = label(owner.name);
    const spaceName = label(space ? space.name : t('p3394.default_space'));
    if (assistant && spaceName) codexThreadName = assistant + ' · ' + spaceName;
    assertGateway = await managedCodexGuard();
  } else if (spaceId) {
    // Before this slot existed, a personal-bot scope without a Codex
    // collaborator ignored the assistant's grant generation entirely: a
    // re-invited assistant kept writing to its pre-revocation P3394 context.
    identity.push(grantGeneration(space, assistantId));
  }
  const assertCurrent = () => { account(); scope(); proof.assertCurrent(); directory?.assertCurrent(); };
  assertCurrent();
  return { key: JSON.stringify(identity), assertCurrent, assertGateway, codexThreadName,
    ...(directory ? { codexWorkspace: true } : {}) };
}
