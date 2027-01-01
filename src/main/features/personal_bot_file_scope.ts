/**
 * Personal file-preview and execution workspace authority over the original
 * conversation source. Short reads retain the full source/path proof; long
 * execution retains the selected authority across all physical sources and the
 * original workspace directory inputs.
 * No grants or UI cache entries are persisted here. Capture observes the
 * original account/source, native definition, space membership and directory
 * inputs; callers retain assertCurrent through their final byte delivery.
 * Ordinary live sources and cid-less legacy imports keep their existing path
 * policy. A supplied but unavailable source never falls back to that policy.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { captureConversationSourceScopeGuard, capturePersonalBotConversationScopeProof, getConversationSourceSnapshot, readConversationSourceSync } from './chats';
import { resolvePersonalBotAgent, validatePersonalBotSpace } from './personal_bot';
import { getConversationWorkspaceReadRoots, resolveReceptionWorkspaceReadOnly } from './group_chat/conv_workspace';
import { getWorkspacePathReadOnly } from './user_workspace';
import { isPublishedOutputSnapshot, isPublishedOutputStoragePath } from './cogseed_backend/published-output-snapshots';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { safeId } from '../storage';
import { projectMetaFile, spaceMetaFile, userWorkspaceConfigFile } from '../paths';
import { chatAttachmentDirForConversation, conversationLayout } from '../util/project-layout';
import { createReadInputProof } from '../util/read-input-proof';
import { canonicalizePath, isPathAllowed } from '../util/path-sandbox';

export interface ConversationFileScope {
  /** Null delegates to the original ordinary/cid-less path policy. */
  readonly roots: readonly string[] | null;
  /** Undefined delegates; true/false is the personal source's ceiling.
   * Successful checks are retained for the final synchronous assertion. */
  allowsPath(candidate: string): boolean | undefined;
  assertCurrent(): void;
}

const unavailable = () => new Error('path is outside the user workspace');

export async function capturePersonalBotFileScope(userId: string, cid: unknown): Promise<ConversationFileScope> {
  try {
    const account = captureSessionAccountGuard(userId);
    if (cid === undefined || cid === null || cid === '') {
      return { roots: null, allowsPath: () => undefined, assertCurrent: account };
    }
    if (typeof cid !== 'string' || !safeId(cid)) throw unavailable();
    const source = await getConversationSourceSnapshot(userId, cid);
    if (!source) throw unavailable();
    const conversation = source.conversation;
    const assertSource = conversation.personal_bot_agent_id
      ? captureConversationSourceScopeGuard(userId, conversation) : source.assertCurrent;
    const proof = createReadInputProof();
    const retainedPaths = new Set<string>();
    let roots: string[] | null = null;
    let mutablePathGuard: (() => void) | undefined;
    const pathAllowed = (candidate: string): boolean => {
      // Frozen UID/CID publications retain source/read/account authority, but
      // never acquire the mutable working folder's lifetime requirement.
      if (isPublishedOutputStoragePath(candidate)) return isPublishedOutputSnapshot(userId, cid, candidate);
      if (roots === null || !roots.length || !mutablePathGuard) return false;
      try { mutablePathGuard(); } catch { throw unavailable(); }
      return isPathAllowed(candidate, roots);
    };
    const assertCurrent = () => {
      try {
        account();
        assertSource();
        proof.assertCurrent();
        for (const candidate of retainedPaths) if (!pathAllowed(candidate)) throw unavailable();
      } catch { throw unavailable(); }
    };
    if (conversation.personal_bot_agent_id) {
      const assistantId = conversation.personal_bot_agent_id;
      const spaceId = conversation.space_id || null;
      const projectId = conversation.project_id || null;
      proof.file(conversationLayout(userId, cid, projectId).stateFile);
      proof.file(userWorkspaceConfigFile(userId));
      if (spaceId) proof.file(spaceMetaFile(userId, spaceId));
      await resolvePersonalBotAgent(userId, assistantId, { proof });
      await validatePersonalBotSpace(userId, spaceId, assistantId, proof, 'read');

      roots = await getConversationWorkspaceReadRoots(userId, cid, conversation);
      assertCurrent();
      const current = await resolveReceptionWorkspaceReadOnly(userId, cid, conversation, { includeLogicalRoot: true });
      roots = current ? roots.filter(root => isPathAllowed(root, [current.root])) : [];
      if (current && roots.length) {
        try {
          // The original resolver chooses the landing. Capture its lexical
          // path and canonical directory identities ONCE, before any mutable
          // lane is admitted; never refresh this guard in allowsPath/checks.
          const logicalRoot = current.logicalRoot ?? current.root;
          if (!path.isAbsolute(logicalRoot) || canonicalizePath(logicalRoot) !== canonicalizePath(current.root)) throw unavailable();
          const guards = [...new Set([logicalRoot, current.root])].map(captureWorkspacePathIdentity);
          for (const guard of guards) guard();
          mutablePathGuard = () => { for (const guard of guards) guard(); };
        } catch {
          // A directory lost during capture closes mutable/attachment reads,
          // while the independent verified-history lane may remain readable.
          roots = [];
        }
      }
      // A missing mutable cwd closes direct paths AND the attachment lane.
      // It does not erase a frozen historical publication: pathAllowed still
      // requires the original exact UID/CID snapshot owner, while the source,
      // account, native definition and read membership proofs above remain
      // mandatory and retained through final delivery. Empty roots never
      // delegate to the legacy/default-workspace policy (only null does).
      if (roots.length) {
        roots = [...new Set([...roots, path.resolve(chatAttachmentDirForConversation(userId, cid, projectId))])];
      }
    }
    assertCurrent();
    return {
      roots,
      allowsPath(candidate) {
        assertCurrent();
        if (roots === null) return undefined;
        const allowed = pathAllowed(candidate);
        if (allowed) retainedPaths.add(candidate);
        return allowed;
      },
      assertCurrent,
    };
  } catch { throw unavailable(); }
}

export interface PersonalBotExecutionWorkspaceOptions {
  actorId?: string;
  spaceId?: string | null;
  projectId?: string | null;
  /** Trusted host role requirement, never a replacement for original scope. */
  requirePersonal?: boolean;
}

const executionUnavailable = () => new Error('E_PERSONAL_BOT_WORKSPACE_UNAVAILABLE: original workspace authority changed or is unavailable');

/** Raw projections are evidence for the original semantic readers, not a
 * second resolver. Absence and progress-only state both have no selection;
 * corrupt/unreadable state never silently becomes an empty selection. */
function workspaceInputObject(file: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw executionUnavailable();
    return value as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Observe directory identity without treating mtime/contents as authority.
 * A prospective implicit subdirectory may be created by the original tools;
 * retain its original existing ancestor and canonical path, never rebase the
 * proof after that creation. Existing bound roots retain their own inode. */
export function captureWorkspacePathIdentity(selected: string): () => void {
  const canonical = canonicalizePath(selected);
  let existing = path.resolve(selected);
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) throw executionUnavailable();
    existing = parent;
  }
  const real = fs.realpathSync(existing);
  const identity = fs.statSync(real);
  if (!identity.isDirectory()) throw executionUnavailable();
  return () => {
    if (canonicalizePath(selected) !== canonical || fs.realpathSync(existing) !== real) throw executionUnavailable();
    const current = fs.statSync(real);
    if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) throw executionUnavailable();
    if (fs.existsSync(selected) && !fs.statSync(selected).isDirectory()) throw executionUnavailable();
  };
}

/** Long execution lease over the SAME original owner/space/workspace policy.
 * The selected authority is rechecked across physical roots after dispatch;
 * queue/floor/status/activity and sibling rows never become long-run guards.
 * No lease refresh, writes, grants or model-layer business reads occur here. */
export async function capturePersonalBotExecutionWorkspaceScope(
  userId: string, cid: string, options: PersonalBotExecutionWorkspaceOptions = {},
): Promise<{ root: string; assertCurrent(): void } | null> {
  try {
    // Capture at first call, before any bootstrap or admission await. Returning
    // to the same account later cannot renew this generation.
    const account = captureSessionAccountGuard(userId);
    const conversation = readConversationSourceSync(userId, cid);
    if (!conversation?.personal_bot_agent_id) {
      account();
      if (options.requirePersonal) throw executionUnavailable();
      return null;
    }
    const ownerId = conversation.personal_bot_agent_id;
    const spaceId = conversation.space_id || null;
    const projectId = conversation.project_id || null;
    if (options.spaceId !== undefined && options.spaceId !== spaceId
      || options.projectId !== undefined && options.projectId !== projectId) throw executionUnavailable();
    // Capture before semantic readers; selected raw owner/space/project,
    // deletion and source presence are stable even when progress is updated.
    const authority = capturePersonalBotConversationScopeProof(userId, cid, ownerId, conversation);
    const layout = conversationLayout(userId, cid, projectId);
    if (projectId) authority.file(projectMetaFile(userId, projectId));
    if (spaceId) authority.file(spaceMetaFile(userId, spaceId));

    const initialState = workspaceInputObject(layout.stateFile);
    const initialSpace = spaceId ? workspaceInputObject(spaceMetaFile(userId, spaceId)) : null;
    const explicit = initialState?.coding_project_dir_explicit === true;
    const boundSpace = !explicit && initialSpace?.project_dir !== undefined;
    const readSelection = () => {
      const state = workspaceInputObject(layout.stateFile);
      return JSON.stringify([
        canonicalizePath(layout.stateFile),
        state?.coding_project_dir_explicit,
        // Fields ignored by the original resolver cannot invalidate its lease.
        explicit ? state?.coding_project_dir : undefined,
        !explicit && !boundSpace ? state?.workspace_dir : undefined,
      ]);
    };
    const selectedState = readSelection();
    // Use the original config owner only when the resolver can actually use
    // that default/project selection. recentPaths and other projects do not
    // participate in this proof.
    const usesWorkspaceConfig = !explicit && !spaceId;
    const configuredRoot = usesWorkspaceConfig ? getWorkspacePathReadOnly(userId, projectId || undefined) : undefined;
    const assertInputs = () => {
      account(); authority.assertCurrent();
      if (readSelection() !== selectedState
        || usesWorkspaceConfig && getWorkspacePathReadOnly(userId, projectId || undefined) !== configuredRoot) throw executionUnavailable();
    };

    await resolvePersonalBotAgent(userId, ownerId, { submit: true, proof: authority });
    await validatePersonalBotSpace(userId, spaceId, ownerId, authority, 'execute');
    if (options.actorId !== undefined && options.actorId !== ownerId) {
      // The original native-agent and strict space owners admit the acting
      // participant; no caller-provided actor/root becomes a grant.
      await resolvePersonalBotAgent(userId, options.actorId, { submit: true, proof: authority });
      await validatePersonalBotSpace(userId, spaceId, options.actorId, authority, 'execute');
    }
    assertInputs();
    const resolved = await resolveReceptionWorkspaceReadOnly(userId, cid, conversation, { includeLogicalRoot: true });
    if (!resolved || !path.isAbsolute(resolved.root)) throw executionUnavailable();
    const root = canonicalizePath(resolved.root);
    // The original resolver owns the lexical selection. Freezing canonical A
    // alone misses logical chat-x -> A becoming chat-x -> B while A survives.
    // Capture both once, and reject a change between resolution and capture.
    const logicalRoot = resolved.logicalRoot ?? resolved.root;
    if (!path.isAbsolute(logicalRoot) || canonicalizePath(logicalRoot) !== root) throw executionUnavailable();
    const pathGuards = [...new Set([logicalRoot, resolved.root])].map(captureWorkspacePathIdentity);
    const binding = explicit ? initialState?.coding_project_dir
      : boundSpace ? initialSpace?.project_dir : configuredRoot;
    if (binding !== undefined) {
      if (typeof binding !== 'string' || !path.isAbsolute(binding)) throw executionUnavailable();
      pathGuards.push(captureWorkspacePathIdentity(binding));
    }
    const assertCurrent = () => {
      try {
        assertInputs();
        for (const guard of pathGuards) guard();
      } catch { throw executionUnavailable(); }
    };
    assertCurrent();
    return { root, assertCurrent };
  } catch { throw executionUnavailable(); }
}
