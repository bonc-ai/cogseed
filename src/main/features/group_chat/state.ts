/**
 * Group-chat state — members.json + state.json IO + session id builders.
 *
 * Two small JSON files per conversation, both under
 * `<uid>/cloud/chats/<cid>/`:
 *
 *   members.json — the current actor roster. Commander + user are seeded
 *     when the conv is first sent to; agents auto-join the first time
 *     they're @-mentioned.
 *
 *   state.json — `status` (idle / running / aborted), `last_active_at`,
 *     and `in_flight` (which actor workers are currently running).
 *     Updated by `bus.ts`; UI subscribes via the streamEvents channel.
 *
 * Reserved actor ids: `commander` (the orchestrator) and `user` (the human).
 * Agent actor ids are the agent_id verbatim — collisions with reserved
 * tokens are rejected by `safeId` ∩ "not in RESERVED" elsewhere.
 */

import * as fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { PersonalResponder, ResponderUpdate } from './temporary-responder';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { Mutex } from 'async-mutex';

import {
  userChatsDir, projectChatIndexFile, userRunningConversationsFile,
} from '../../paths';
import { conversationLayout, listProjectIds } from '../../util/project-layout';
import {
  genId12, nowIso, readJson, writeJson, safeId,
} from '../../storage';
import { createLogger } from '../../logger';
import { t } from '../../i18n';
import { a2aPeerAssistantActorId } from '../a2a/extensions';
import { logErrorRef, maskId } from '../../util/log-redact';
import { isCogSeedConversationDeletingOrDeleted } from '../cogseed_backend/conversation-operation-guard';

const log = createLogger('group_chat.state');

// ── Types ────────────────────────────────────────────────────────────────

export type ActorKind = 'commander' | 'user' | 'agent' | 'worker';

export interface Actor {
  kind: ActorKind;
  /** `commander` / `user` for the two reserved roles; agent_id otherwise. */
  id: string;
  /** Display name. Commander/user fall back to localized strings in UI. */
  name?: string;
  joined_at: string;
  /** Personal task replay identity, never a standing invite. */
  task_only?: true;
}

export interface MembersFile {
  version: 1;
  actors: Actor[];
  /** 指挥官是否已说过话。由消息落盘时（bus.appendMain）顺手写入，
   *  老数据在读取侧懒补记 —— 展示路径据此跳过整份 jsonl 的 commander
   *  正则扫描（工作空间任务列表等每行一次的全量读由此消失）。 */
  commander_spoken?: boolean;
}

export type GroupStatus = 'idle' | 'running' | 'aborted';

export interface RunningConversationEntry {
  conversation_id: string;
  project_id?: string;
}

export interface RunningConversationRegistry {
  version: 1;
  items: RunningConversationEntry[];
}

export interface OrchestrationLedger {
  version: 1;
  id: string;
  kind: 'suspended_orchestration';
  status: 'waiting_for_agent' | 'waiting_for_form' | 'interrupted';
  blocked_on: 'agent_handoff' | 'agent_form';
  source_tool?: 'hand_off_to' | 'dispatch_to' | 'run_worker';
  owner_agent_id: string;
  owner_agent_name?: string;
  form_id?: string;
  user_goal: string;
  handoff_message: string;
  resume_instruction: string;
  created_at: string;
  updated_at: string;
  interrupted_at?: string;
  interrupt_message?: string;
}

export type OrchestrationLedgerInput = Omit<
  OrchestrationLedger,
  'version' | 'id' | 'kind' | 'status' | 'created_at' | 'updated_at'
> & Partial<
  Pick<OrchestrationLedger, 'id' | 'status' | 'created_at'>
>;

export interface HandoffStateGuard {
  signal?: AbortSignal;
  isTerminating?: () => boolean;
}

export interface HandoffStateRollbackToken {
  prior: {
    active_recipient?: string;
    orchestration_ledger?: OrchestrationLedger;
  };
  committed: {
    active_recipient?: string;
    ledger_id?: string;
  };
}

export interface CommitHandoffStateInput {
  /** A newer user message wins over delayed approval or a late reply. */
  expectedUserMessageId?: string;
  requireSelectedRecipient?: boolean;
  recipient_id: string;
  ledger?: OrchestrationLedgerInput;
  guard?: HandoffStateGuard;
}

export interface CommitHandoffStateResult {
  state: StateFile;
  /** Missing when a newer choice superseded this handoff. No writes to undo. */
  rollbackToken?: HandoffStateRollbackToken;
}

export interface RollbackHandoffStateResult {
  state: StateFile;
  floor_restored: boolean;
  ledger_restored: boolean;
}

export interface StateFile {
  version: 1;
  status: GroupStatus;
  last_active_at: string;
  /** Actor ids currently running their worker loop. */
  in_flight: string[];
  /** Per-conversation workspace subdirectory basename (relative to the
   *  user's root workspace). Lazily filled by `conv_workspace.ts` on the
   *  first write_file in this conversation; **empty / missing → legacy
   *  conversations stay at the root workspace** (no migration). Once set
   *  it is **frozen** — renaming the conv title afterwards does not move
   *  the directory or update this field. See `conv_workspace.ts` for the
   *  slug rules and the placeholder fallback. */
  workspace_dir?: string;
  /** Project directory for coding-agent (claude / codex) dispatches in
   *  this conversation. Initialised on the first coding-agent turn from
   *  that agent's detail-page project-dir setting; missing setting =
   *  effective workspace path. Absolute path. Missing / empty → coding
   *  agents fall back to the conv's workspace root. The field is
   *  per-conversation, NOT per-agent: one project for the whole
   *  conversation across however many coding agents it has. */
  coding_project_dir?: string;
  /** True when the user picked `coding_project_dir` explicitly, either
   *  via the agent detail page's custom project-dir setting at initial
   *  conversation setup, or via the `<agent-input-form>` directory
   *  picker (form-submit hook in `group_chat/index.ts`). Cleared
   *  whenever `coding_project_dir` is cleared. */
  coding_project_dir_explicit?: boolean;
  /** Conversation-scoped absolute roots for file tools. Used by narrow
   *  system-created workflows such as sync-conflict resolution where the
   *  target file lives outside the active workspace. */
  tool_extra_roots?: string[];
  /** The "floor": the actor a no-`@` user message currently routes to.
   *  Absent ⇒ commander (the default orchestrator). Set to an agent id when
   *  the commander hands the conversation off to that agent via `hand_off_to`
   *  (so the user keeps talking to it without re-`@`-ing every message), and
   *  reset to commander when the agent hands back, the user `@commander`s, or
   *  the UI returns control. Only explicit user choices can persist beyond delivery. It is the
   *  single source of truth for "who the user is talking to", mirrored to the
   *  renderer for free since `state_changed` carries the whole StateFile. */
  active_recipient?: string;
  /** User-selected collaborator only. The bound personal owner keeps the root and floor. */
  personal_responder?: PersonalResponder;
  pending_collaboration_invite?: PendingCollaborationInvite;
  /** Latest first-persisted user routing choice; never an execution grant. */
  latest_user_recipient_intent?: { messageId: string; targetId?: string };
  /** Lightweight suspended-orchestration state. This is deliberately NOT the
   *  old plan DAG: it records only the interactive hand-off that is currently
   *  blocking a larger commander-owned task, plus the instruction needed to
   *  resume after the agent hands back. `active_recipient` answers "who gets
   *  the next no-@ user message"; this answers "what commander task should be
   *  resumed when that interaction completes." */
  orchestration_ledger?: OrchestrationLedger;
  /** System-created sync-conflict resolution metadata. A commander turn may
   *  close only these records, and only by emitting a matching XML result. */
  sync_conflict_resolution?: {
    version: 1;
    conflicts: {
      id: string;
      rel_path: string;
      current_path: string;
    }[];
  };
}

export const COMMANDER_ID = 'commander';
export const USER_ID = 'user';
export const RESERVED_IDS: ReadonlySet<string> = new Set([COMMANDER_ID, USER_ID]);

export const INVITE_TTL_MS = 15 * 60_000;

export interface PendingCollaborationInvite {
  inviteId: string;
  ownerId: string;
  spaceId: string | null;
  sourceMessageId: string;
  sourceRunId: string;
  originalText: string;
  rawQuery: string;
  /** The user message paired with the latest host notice. */
  promptMessageId: string;
  candidates: Array<{ agentId: string; name: string }>;
  resourceFingerprint?: string;
  status: 'awaiting_name' | 'awaiting_confirmation' | 'awaiting_selection';
  createdAt: string;
  expiresAt: string;
}

export interface CollaborationInviteUpdate {
  previous?: PendingCollaborationInvite;
  next?: PendingCollaborationInvite;
  reason?: 'invite_confirmed' | 'invite_cancelled' | 'invite_unavailable';
}

export function decodeInvite(raw: unknown): PendingCollaborationInvite | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const value = raw as PendingCollaborationInvite;
  const { inviteId, ownerId, spaceId, sourceMessageId, sourceRunId, originalText, rawQuery,
    candidates, promptMessageId, resourceFingerprint, status, createdAt, expiresAt } = value;
  if (![inviteId, ownerId, sourceMessageId, sourceRunId].every(safeId) || RESERVED_IDS.has(ownerId)
    || inviteId !== 'invite_' + sourceMessageId
    || (spaceId !== null && !safeId(spaceId))
    || typeof originalText !== 'string' || !originalText.trim() || originalText.length > 180
    || typeof rawQuery !== 'string' || !rawQuery.trim() || rawQuery.length > 96
    || /[\r\n\u2028\u2029]/u.test(originalText + rawQuery)
    || !safeId(promptMessageId) || 'candidateIds' in value
    || resourceFingerprint !== undefined && !/^[0-9a-f]{64}$/u.test(resourceFingerprint)
    || !Array.isArray(candidates) || candidates.some(row => !row || typeof row !== 'object' || Array.isArray(row)
      || Object.keys(row).length !== 2 || !safeId(row.agentId) || RESERVED_IDS.has(row.agentId) || row.agentId === ownerId
      || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 96 || /[\x00-\x1f\u2028\u2029]/u.test(row.name))
    || new Set(candidates.map(row => row.agentId)).size !== candidates.length
    || status !== (candidates.length === 0 ? 'awaiting_name' : candidates.length === 1
      ? 'awaiting_confirmation' : 'awaiting_selection')
    || typeof createdAt !== 'string' || typeof expiresAt !== 'string'
    || !(Date.parse(createdAt) <= Date.now() && Date.parse(expiresAt) > Date.parse(createdAt)
      && Date.parse(expiresAt) - Date.parse(createdAt) <= INVITE_TTL_MS)) return;
  return { inviteId, ownerId, spaceId, sourceMessageId, sourceRunId, originalText, rawQuery,
    candidates: candidates.map(({ agentId, name }) => ({ agentId, name })), promptMessageId,
    ...(resourceFingerprint ? { resourceFingerprint } : {}), status, createdAt, expiresAt };
}

function _cleanLedgerText(v: unknown, max = 4000): string {
  return String(typeof v === 'string' ? v : '')
    .replace(/\0/g, '')
    .trim()
    .slice(0, max);
}

function _sanitizeOrchestrationLedger(v: unknown): OrchestrationLedger | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const row = v as Record<string, unknown>;
  const owner = typeof row.owner_agent_id === 'string' ? row.owner_agent_id.trim() : '';
  if (!owner || !safeId(owner) || RESERVED_IDS.has(owner)) return undefined;
  const status = row.status === 'interrupted'
    ? 'interrupted'
    : row.status === 'waiting_for_form'
      ? 'waiting_for_form'
      : 'waiting_for_agent';
  const blocked_on = row.blocked_on === 'agent_form' || status === 'waiting_for_form'
    ? 'agent_form'
    : 'agent_handoff';
  const sourceTool = row.source_tool === 'hand_off_to' || row.source_tool === 'dispatch_to' || row.source_tool === 'run_worker'
    ? row.source_tool
    : undefined;
  const formId = typeof row.form_id === 'string' && /^[a-f0-9]{8,64}$/.test(row.form_id)
    ? row.form_id
    : undefined;
  const id = typeof row.id === 'string' && /^[A-Za-z0-9_.-]+$/.test(row.id) ? row.id : genId12();
  const now = nowIso();
  const user_goal = _cleanLedgerText(row.user_goal);
  const handoff_message = _cleanLedgerText(row.handoff_message);
  const resume_instruction = _cleanLedgerText(row.resume_instruction);
  if (!resume_instruction) return undefined;
  return {
    version: 1,
    id,
    kind: 'suspended_orchestration',
    status,
    blocked_on,
    ...(sourceTool ? { source_tool: sourceTool } : {}),
    owner_agent_id: owner,
    ...(formId ? { form_id: formId } : {}),
    ...(typeof row.owner_agent_name === 'string' && row.owner_agent_name.trim()
      ? { owner_agent_name: _cleanLedgerText(row.owner_agent_name, 200) }
      : {}),
    user_goal,
    handoff_message,
    resume_instruction,
    created_at: typeof row.created_at === 'string' && row.created_at ? row.created_at : now,
    updated_at: typeof row.updated_at === 'string' && row.updated_at ? row.updated_at : now,
    ...(typeof row.interrupted_at === 'string' && row.interrupted_at ? { interrupted_at: row.interrupted_at } : {}),
    ...(typeof row.interrupt_message === 'string' && row.interrupt_message.trim()
      ? { interrupt_message: _cleanLedgerText(row.interrupt_message) }
      : {}),
  };
}

function _normalizeActiveRecipient(recipientId: string): string | undefined {
  const normalized = String(recipientId || '').trim();
  return normalized && normalized !== COMMANDER_ID && normalized !== USER_ID
    ? normalized
    : undefined;
}

function _buildOrchestrationLedger(
  ledger: OrchestrationLedgerInput,
  now = nowIso(),
): OrchestrationLedger {
  return {
    version: 1,
    id: ledger.id || genId12(),
    kind: 'suspended_orchestration',
    status: ledger.status || 'waiting_for_agent',
    blocked_on: ledger.blocked_on,
    ...(ledger.source_tool ? { source_tool: ledger.source_tool } : {}),
    owner_agent_id: ledger.owner_agent_id,
    ...(ledger.form_id ? { form_id: ledger.form_id } : {}),
    ...(ledger.owner_agent_name ? { owner_agent_name: ledger.owner_agent_name } : {}),
    user_goal: _cleanLedgerText(ledger.user_goal),
    handoff_message: _cleanLedgerText(ledger.handoff_message),
    resume_instruction: _cleanLedgerText(ledger.resume_instruction),
    created_at: ledger.created_at || now,
    updated_at: now,
  };
}

function _copyLedger(
  ledger: OrchestrationLedger | undefined,
): OrchestrationLedger | undefined {
  return ledger ? { ...ledger } : undefined;
}

function _handoffGuardCancelled(
  state: StateFile | null,
  guard: HandoffStateGuard | undefined,
): boolean {
  return !!(
    guard?.signal?.aborted ||
    guard?.isTerminating?.() ||
    state?.status === 'aborted'
  );
}

function _handoffStateError(
  message:
    | 'handoff state commit cancelled'
    | 'handoff state commit invariant'
    | 'handoff state commit rollback invariant',
  rollbackToken?: HandoffStateRollbackToken,
): Error {
  return Object.assign(new Error(message), {
    code:
      message === 'handoff state commit cancelled'
        ? 'E_HANDOFF_STATE_CANCELLED'
        : message === 'handoff state commit invariant'
          ? 'E_HANDOFF_STATE_COMMIT_INVARIANT'
          : 'E_HANDOFF_STATE_ROLLBACK_INVARIANT',
    ...(rollbackToken ? { rollbackToken } : {}),
  });
}

type HandoffStateWriteBoundary = 'before_write' | 'after_write' | 'before_restore';
let _handoffStateWriteBoundaryHookForTest:
  | ((boundary: HandoffStateWriteBoundary) => void | Promise<void>)
  | null = null;

export function _setHandoffStateWriteBoundaryHookForTest(
  hook: ((boundary: HandoffStateWriteBoundary) => void | Promise<void>) | null,
): void {
  _handoffStateWriteBoundaryHookForTest = hook;
}

// ── session_id builders ──────────────────────────────────────────────────
// Format: `<kind>-<tail>` (CLAUDE.md §5). User scoping comes from the path root
// (`<activeUid>/{cloud,local}/sessions/<sid>.jsonl`), not from the session_id.

/** Commander session — one per conversation, shared across all turns. */
export function buildGconvSessionId(cid: string): string {
  return `gconv-${cid}`;
}

/** Per-agent session — one per (conv, agent), shared across all the agent's
 * turns in that conv. */
export function buildGmemberSessionId(cid: string, agentId: string): string {
  return `gmember-${cid}-${agentId}`;
}

/** Ephemeral anonymous-worker session (G8b). One per spun-up worker; throwaway
 * — lands under `local/sessions/` (machine-private, GC'd, never synced) since
 * the worker is one-shot and explicitly purged after it hands its result back
 * to the commander. The `gworker` kind is registered as ephemeral in
 * `session-store.ts`. */
export function buildGworkerSessionId(cid: string, workerId: string): string {
  return `gworker-${cid}-${workerId}`;
}

/** Resolve an actor's session id from its kind/id. The user actor has no
 * session — it's the human. Throws on unknown kind. */
export function actorSessionId(cid: string, actor: Actor): string {
  if (actor.kind === 'commander') return buildGconvSessionId(cid);
  if (actor.kind === 'agent') return buildGmemberSessionId(cid, actor.id);
  if (actor.kind === 'worker') return buildGworkerSessionId(cid, actor.id);
  throw new Error(`actor ${actor.kind}/${actor.id} has no session`);
}

// ── Members IO ───────────────────────────────────────────────────────────

function ensureGroupDir(uid: string, cid: string, projectIdHint?: string | null): string {
  const d = conversationLayout(uid, cid, projectIdHint).groupDir;
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** members.json 解析缓存：按文件指纹（mtimeMs:size）复用解析结果。
 *  任务列表每行要读一次 members，几百个会话时是几百次小文件读——
 *  指纹不变直接复用，把 N 次读压成 0 次。写入路径（writeMembers /
 *  markCommanderSpoken）直接删键，不依赖指纹失效；外部直接改文件
 *  则靠指纹失效。返回浅拷贝，防止调用方 mutate 污染缓存。 */
const _membersCache = new Map<string, { stamp: string; value: MembersFile }>();
const MEMBERS_CACHE_MAX = 1024;

function _membersCachePut(file: string, value: MembersFile, stamp: string): void {
  if (_membersCache.size >= MEMBERS_CACHE_MAX) {
    const oldest = _membersCache.keys().next().value;
    if (oldest !== undefined) _membersCache.delete(oldest);
  }
  _membersCache.set(file, { stamp, value });
}

function _cloneMembers(value: MembersFile): MembersFile {
  return {
    version: 1,
    actors: value.actors.slice(),
    ...(value.commander_spoken ? { commander_spoken: true as const } : {}),
  };
}

export async function readMembers(
  uid: string,
  cid: string,
  projectIdHint?: string | null,
): Promise<MembersFile> {
  const file = conversationLayout(uid, cid, projectIdHint).membersFile;
  let stamp = '';
  try {
    const st = fs.statSync(file);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch {
    return { version: 1, actors: [] };
  }
  const hit = _membersCache.get(file);
  if (hit && hit.stamp === stamp) return _cloneMembers(hit.value);
  try {
    const data: any = await readJson(file);
    if (data && typeof data === 'object' && Array.isArray(data.actors)) {
      const value: MembersFile = {
        version: 1,
        actors: data.actors as Actor[],
        ...(data.commander_spoken === true ? { commander_spoken: true as const } : {}),
      };
      _membersCachePut(file, value, stamp);
      return _cloneMembers(value);
    }
  } catch {
    log.warn('members read failed', {
      user_id: maskId(uid),
      cid: maskId(cid),
      failure_code: 'members_read_failed',
      error: logErrorRef(new Error('Members read failed.')),
    });
  }
  return { version: 1, actors: [] };
}

async function writeMembers(
  uid: string,
  cid: string,
  m: MembersFile,
  projectIdHint?: string | null,
  isCurrent?: () => boolean,
): Promise<boolean> {
  // members.json races conversation deletion exactly like state.json: a roster
  // growth that lands while an actor unwinds after a stop can arrive after
  // `chats.deleteConversation` purged the directory, and nobody holds the
  // promise. Recreating the deleted directory is not acceptable, so skip with
  // a warn; real persistence failures of a live conversation still throw.
  // (`_conversationRemoved` / `_logSkippedRemovedWrite` live with the other
  // removal guards below and are hoisted.)
  const layout = conversationLayout(uid, cid, projectIdHint);
  const file = layout.membersFile;
  if (_conversationRemoved(uid, cid)) {
    _logSkippedRemovedWrite(uid, cid, 'members', 'members_write_conversation_removed');
    _membersCache.delete(file);
    return false;
  }
  ensureGroupDir(uid, cid, projectIdHint);
  try {
    await writeJson(file, m, isCurrent);
  } catch (err) {
    // Deletion can purge the directory between the mkdir above and the atomic
    // tmp-file open. The destination is gone, so this is the owner leaving, not
    // a persistence failure of a live conversation.
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (
      (code === 'ENOENT' || code === 'ENOTDIR')
      && !fs.existsSync(layout.groupDir)
    ) {
      _logSkippedRemovedWrite(uid, cid, 'members', 'members_write_target_removed', err);
      _membersCache.delete(file);
      return false;
    }
    throw err;
  }
  _membersCache.delete(file);
  return true;
}

/** 标记「指挥官已发言」。幂等：已标记过只读一次 members.json 就返回。
 *
 *  与 addMember 一样走 per-(uid,cid) 的 _stateLock —— read-modify-write
 *  若与并发的 addMember 竞争，会互相覆盖对方刚写入的字段
 *  （members.json tmp-rename 竞态，此前真实出现过）。 */
export async function markCommanderSpoken(
  uid: string,
  cid: string,
  projectIdHint?: string | null,
): Promise<boolean> {
  return _stateLock(uid, cid).runExclusive(async () => {
    const members = await readMembers(uid, cid, projectIdHint);
    if (members.commander_spoken) return false;
    members.commander_spoken = true;
    return writeMembers(uid, cid, members, projectIdHint);
  });
}

/** Idempotent. Returns true if the actor was newly added.
 *
 *  Mutex-guarded against concurrent callers — `groupChat.send` and
 *  `streamEvents` both call `seedReservedActors` on the same microtask
 *  cycle when the user submits the very first message of a new conv, and
 *  without serialisation the two `addMember(commander)` calls race on the
 *  members.json tmp-rename, surfacing as
 *  `ENOENT: ... members.json.tmp -> members.json` and killing the stream.
 *  Reuses `_stateLock` because it's already per-`(uid,cid)` and members
 *  shares the cid scope. */
export async function addMember(
  uid: string,
  cid: string,
  actor: Omit<Actor, 'joined_at'>,
  projectIdHint?: string | null,
  isCurrent?: () => boolean,
): Promise<boolean> {
  return _stateLock(uid, cid).runExclusive(async () => {
    const members = await readMembers(uid, cid, projectIdHint);
    if (isCurrent && !isCurrent()) return false;
    if (members.actors.find((a) => a.id === actor.id)) return false;
    const next: Actor = { ...actor, joined_at: nowIso() };
    members.actors.push(next);
    const persisted = await writeMembers(uid, cid, members, projectIdHint, isCurrent);
    if (!persisted) return false;
    log.info('member joined', {
      user_id: maskId(uid),
      cid: maskId(cid),
      actor_id: maskId(actor.id),
      kind: actor.kind,
    });
    return true;
  });
}

/** One atomic roster write. Replaying creation must not re-add removed members. */
export async function initializeGroupMembers(uid: string, cid: string,
  members: { id: string; name: string }[], isCurrent: () => boolean): Promise<void> {
  await _stateLock(uid, cid).runExclusive(async () => {
    const file = conversationLayout(uid, cid).membersFile;
    if (fs.existsSync(file)) {
      const previous = await readMembers(uid, cid);
      if (!previous.actors.length) throw new Error('group roster unavailable');
      return;
    }
    const joined_at = nowIso();
    const actors: Actor[] = [
      { kind: 'commander', id: COMMANDER_ID, joined_at },
      { kind: 'user', id: USER_ID, joined_at },
      ...members.map(member => ({ ...member, kind: 'agent' as const, joined_at })),
    ];
    if (!await writeMembers(uid, cid, { version: 1, actors }, undefined, isCurrent)) throw new Error('group roster unavailable');
  });
}

// A membership write can outlive its submit claim update. A replacement
// roster must never authorize re-enrollment after a subsequent removal.
export function inviteRosterStamp(uid: string, cid: string): string {
  const stat = fs.statSync(conversationLayout(uid, cid).membersFile, { bigint: true });
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

export async function admitInviteMembers(
  uid: string, cid: string, actors: Omit<Actor, 'joined_at'>[], before: string, isCurrent: () => boolean,
) {
  await _stateLock(uid, cid).runExclusive(async () => {
    const members = await readMembers(uid, cid);
    const missing = actors.filter(a => !members.actors.some(row => row.kind === 'agent' && row.id === a.id));
    if (!missing.length) return;
    const current = () => isCurrent() && inviteRosterStamp(uid, cid) === before;
    if (!current()) throw new Error(t('chat.invite_changed'));
    members.actors.push(...missing.map(actor => ({ ...actor, joined_at: nowIso() })));
    if (!await writeMembers(uid, cid, members, undefined, current)) throw new Error(t('chat.invite_changed'));
  });
}

/** Seed commander + user at conv creation / first activity. Idempotent. */
export async function seedReservedActors(
  uid: string,
  cid: string,
  projectIdHint?: string | null,
  isCurrent?: () => boolean,
): Promise<void> {
  await addMember(uid, cid, { kind: 'commander', id: COMMANDER_ID, name: 'Commander' }, projectIdHint, isCurrent);
  await addMember(uid, cid, { kind: 'user', id: USER_ID, name: 'User' }, projectIdHint, isCurrent);
}

export async function findActor(uid: string, cid: string, actorId: string): Promise<Actor | null> {
  const m = await readMembers(uid, cid);
  return m.actors.find((a) => a.id === actorId) || null;
}

export async function isMember(uid: string, cid: string, actorId: string): Promise<boolean> {
  return (await findActor(uid, cid, actorId)) !== null;
}

/** Lazy-add an agent actor; called by router when @<aid> resolves to an
 * unknown-but-valid agent. Returns true if the actor was newly added. */
export async function ensureAgentMember(
  uid: string, cid: string, agentId: string, name?: string,
): Promise<boolean> {
  if (!safeId(agentId) || RESERVED_IDS.has(agentId)) return false;
  return addMember(uid, cid, { kind: 'agent', id: agentId, ...(name ? { name } : {}) });
}

/** T6 authoritative contact-name refresh. Match the existing visitor and outbound
 * assistant identities, never display names. Shares the member/state mutex with joins
 * and commander markers, preserves every other field and never edits messages.
 * The T3 session fence also reaches the atomic storage commit. */
export async function refreshContactNamesInMembers(
  userId: string,
  contacts: ReadonlyArray<{ accountId: string; name: string }>,
  isCurrent: () => boolean,
): Promise<number> {
  if (!safeId(userId) || !isCurrent()) return 0;
  const names = new Map<string, string>();
  for (const row of contacts) {
    if (!safeId(row.accountId) || !row.name) continue;
    names.set(`a2a_${row.accountId}`, row.name);
    names.set(a2aPeerAssistantActorId(row.accountId), t('a2a.source_assistant', { name: row.name }));
  }
  if (!names.size) return 0;
  const indexFiles = [path.join(userChatsDir(userId), '_index.json'),
    ...listProjectIds(userId).map(pid => projectChatIndexFile(userId, pid))];
  const cids = new Set<string>();
  for (const file of indexFiles) {
    const data = await readJson<unknown>(file);
    if (!isCurrent()) return 0;
    const items = Array.isArray(data) ? data : (data as { items?: unknown[] })?.items;
    for (const item of items || []) {
      const cid = (item as { conversation_id?: string })?.conversation_id;
      if (cid && safeId(cid)) cids.add(cid);
    }
  }
  let touched = 0;
  for (const cid of cids) {
    if (!isCurrent()) break;
    const changed = await _stateLock(userId, cid).runExclusive(async () => {
      const file = conversationLayout(userId, cid).membersFile;
      if (!isCurrent() || !fs.existsSync(file)) return false;
      // Read the persisted object to retain unknown member/file metadata too.
      const members = await readJson<MembersFile>(file);
      if (!isCurrent() || !Array.isArray(members?.actors)) return false;
      let changed = false;
      members.actors = members.actors.map(actor => {
        const name = names.get(actor.id);
        if (!name || actor.name === name) return actor;
        changed = true;
        return { ...actor, name };
      });
      if (!changed) return false;
      const canCommit = () => isCurrent() && fs.existsSync(file);
      if (!canCommit()) return false;
      return writeMembers(userId, cid, members, undefined, canCommit);
    });
    if (changed) touched += 1;
  }
  return touched;
}

/** Sync an agent's display name into every conversation roster that already
 *  has it as a member. Called by `agents.updateCustomAgent` when the name
 *  changes — without it, the @-router's roster-first lookup keeps resolving
 *  on the snapshot copied at member-join time, so old conversations would
 *  still respond to `@<old-name>`. Returns the number of rosters touched. */
export async function renameAgentInMembers(
  uid: string, agentId: string, newName: string,
): Promise<number> {
  if (!uid || !safeId(agentId) || RESERVED_IDS.has(agentId) || !newName) return 0;
  const indexFiles = [
    path.join(userChatsDir(uid), '_index.json'),
    ...listProjectIds(uid).map((pid) => projectChatIndexFile(uid, pid)),
  ];
  const cids = new Set<string>();
  try {
    for (const indexFile of indexFiles) {
      if (!fs.existsSync(indexFile)) continue;
      const data: any = await readJson(indexFile);
      const items: any[] = Array.isArray(data) ? data
        : (data && Array.isArray(data.items) ? data.items : []);
      for (const item of items) {
        const cid = item && typeof item.conversation_id === 'string' ? item.conversation_id : '';
        if (cid && safeId(cid)) cids.add(cid);
      }
    }
  } catch {
    log.warn('member rename index read failed', {
      user_id: maskId(uid),
      actor_id: maskId(agentId),
      kind: 'agent',
      failure_code: 'member_rename_index_read_failed',
      error: logErrorRef(new Error('Member rename index read failed.')),
    });
    return 0;
  }
  let touched = 0;
  for (const cid of cids) {
    const file = conversationLayout(uid, cid).membersFile;
    if (!fs.existsSync(file)) continue;
    let m: MembersFile;
    try { m = await readMembers(uid, cid); }
    catch { continue; }
    const actor = m.actors.find((a) => a.id === agentId);
    if (!actor || actor.name === newName) continue;
    actor.name = newName;
    try {
      if (await writeMembers(uid, cid, m)) touched += 1;
    } catch {
      log.warn('member rename write failed', {
        user_id: maskId(uid),
        cid: maskId(cid),
        actor_id: maskId(agentId),
        kind: 'agent',
        failure_code: 'member_rename_write_failed',
        error: logErrorRef(new Error('Member rename write failed.')),
      });
    }
  }
  if (touched > 0) {
    log.info('member rename completed', {
      user_id: maskId(uid),
      actor_id: maskId(agentId),
      kind: 'agent',
      count: touched,
    });
  }
  return touched;
}

// ── State IO ─────────────────────────────────────────────────────────────

export async function readState(
  uid: string,
  cid: string,
  projectIdHint?: string | null,
): Promise<StateFile> {
  const state = await readStateRecord(uid, cid, projectIdHint);
  const invite = state.pending_collaboration_invite;
  if (invite && !await inviteCurrent(uid, cid, invite)) delete state.pending_collaboration_invite;
  return state;
}

async function inviteCurrent(uid: string, cid: string, invite: PendingCollaborationInvite) {
  const conversation = (await import('../chats')).readConversationSourceSync(uid, cid);
  return Date.parse(invite.expiresAt) > Date.now() && conversation?.personal_bot_agent_id === invite.ownerId
    && (conversation.space_id || null) === invite.spaceId;
}

async function readStateRecord(uid: string, cid: string, projectIdHint?: string | null): Promise<StateFile> {
  const file = conversationLayout(uid, cid, projectIdHint).stateFile;
  if (!fs.existsSync(file)) {
    return { version: 1, status: 'idle', last_active_at: nowIso(), in_flight: [] };
  }
  try {
    const data: any = await readJson(file);
    if (data && typeof data === 'object') {
      const orchestrationLedger = _sanitizeOrchestrationLedger(data.orchestration_ledger);
      const invite = decodeInvite(data.pending_collaboration_invite);
      return {
        version: 1,
        ...(invite ? { pending_collaboration_invite: invite } : {}),
        status: (data.status as GroupStatus) || 'idle',
        last_active_at: typeof data.last_active_at === 'string' ? data.last_active_at : nowIso(),
        in_flight: Array.isArray(data.in_flight) ? data.in_flight.filter((s: unknown) => typeof s === 'string') : [],
        ...(typeof data.workspace_dir === 'string' && data.workspace_dir
          ? { workspace_dir: data.workspace_dir }
          : {}),
        ...(typeof data.coding_project_dir === 'string' && data.coding_project_dir
          ? { coding_project_dir: data.coding_project_dir }
          : {}),
        ...(typeof data.coding_project_dir_explicit === 'boolean'
          ? { coding_project_dir_explicit: data.coding_project_dir_explicit }
          : {}),
        ...(Array.isArray(data.tool_extra_roots)
          ? { tool_extra_roots: data.tool_extra_roots.filter((s: unknown) => (
              typeof s === 'string' && path.isAbsolute(s)
            )) }
          : {}),
        ...(typeof data.active_recipient === 'string' && data.active_recipient
          && data.active_recipient !== COMMANDER_ID
          ? { active_recipient: data.active_recipient }
          : {}),
        ...(data.personal_responder && safeId(data.personal_responder.ownerId)
          && safeId(data.personal_responder.agentId) && safeId(data.personal_responder.sourceId)
          && (data.personal_responder.spaceId === null || safeId(data.personal_responder.spaceId))
          && !RESERVED_IDS.has(data.personal_responder.agentId)
          && data.personal_responder.ownerId !== data.personal_responder.agentId
          ? { personal_responder: { ownerId: data.personal_responder.ownerId, spaceId: data.personal_responder.spaceId,
            agentId: data.personal_responder.agentId, sourceId: data.personal_responder.sourceId } } : {}),
        ...(data.latest_user_recipient_intent && safeId(data.latest_user_recipient_intent.messageId)
          && (data.latest_user_recipient_intent.targetId === undefined
            || safeId(data.latest_user_recipient_intent.targetId) && !RESERVED_IDS.has(data.latest_user_recipient_intent.targetId))
          ? { latest_user_recipient_intent: { messageId: data.latest_user_recipient_intent.messageId,
            ...(data.latest_user_recipient_intent.targetId ? { targetId: data.latest_user_recipient_intent.targetId } : {}) } } : {}),
        ...(orchestrationLedger ? { orchestration_ledger: orchestrationLedger } : {}),
        ...(Array.isArray(data.sync_conflict_resolution?.conflicts)
          ? {
              sync_conflict_resolution: {
                version: 1,
                conflicts: data.sync_conflict_resolution.conflicts
                  .map((item: unknown) => {
                    const row = item as Record<string, unknown>;
                    return {
                      id: typeof row?.id === 'string' ? row.id : '',
                      rel_path: typeof row?.rel_path === 'string' ? row.rel_path : '',
                      current_path: typeof row?.current_path === 'string' ? row.current_path : '',
                    };
                  })
                  .filter((item: { id: string; rel_path: string; current_path: string }) => (
                    /^[A-Za-z0-9_.-]+$/.test(item.id)
                    && item.rel_path.startsWith('cloud/')
                    && path.isAbsolute(item.current_path)
                  )),
              },
            }
          : {}),
      };
    }
  } catch (err) {
    log.warn(`read state failed user=${uid} cid=${cid}: ${(err as Error).message}`);
  }
  return { version: 1, status: 'idle', last_active_at: nowIso(), in_flight: [] };
}

/** True while conversation deletion is removing this conversation, and for the
 *  rest of the process lifetime once it removed it. Actor unwinding, the
 *  stuck-turn watchdog and handoff rollback keep writing state after a stop,
 *  and nothing holds those promises: writing anyway both resurrects the
 *  deleted directory and hands the caller a rejection it cannot catch. */
function _conversationRemoved(uid: string, cid: string): boolean {
  return isCogSeedConversationDeletingOrDeleted(uid, cid);
}

function _logSkippedRemovedWrite(
  uid: string,
  cid: string,
  target: 'state' | 'members',
  failureCode: string,
  err?: unknown,
): void {
  log.warn(`skipped ${target} write for a removed conversation`, {
    user_id: maskId(uid),
    cid: maskId(cid),
    failure_code: failureCode,
    ...(err ? { error: logErrorRef(err) } : {}),
  });
}

async function writeStateRaw(uid: string, cid: string, s: StateFile, isCurrent?: () => boolean): Promise<void> {
  if (isCurrent && !isCurrent()) throw new Error('routing authority changed');
  if (_conversationRemoved(uid, cid)) {
    _logSkippedRemovedWrite(uid, cid, 'state', 'state_write_conversation_removed');
    return;
  }
  ensureGroupDir(uid, cid);
  try {
    await writeJson(conversationLayout(uid, cid).stateFile, s, isCurrent);
  } catch (err) {
    // Deletion can purge the directory between the mkdir above and the atomic
    // tmp-file open. The destination is gone, so this is the owner leaving, not
    // a persistence failure of a live conversation: skip it (recreating the
    // directory for a deleted conversation is not acceptable) and warn instead
    // of rejecting.
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (
      (code === 'ENOENT' || code === 'ENOTDIR')
      && !fs.existsSync(conversationLayout(uid, cid).groupDir)
    ) {
      _logSkippedRemovedWrite(uid, cid, 'state', 'state_write_target_removed', err);
      return;
    }
    throw err;
  }
}

// A compact local journal makes boot crash recovery proportional to the
// number of turns that were running at shutdown instead of total history.
// Per-user serialisation prevents two conversations starting/stopping at the
// same time from losing each other's registry update.
const _runningRegistryMutex = new Map<string, Mutex>();
function _runningRegistryLock(uid: string): Mutex {
  let m = _runningRegistryMutex.get(uid);
  if (!m) { m = new Mutex(); _runningRegistryMutex.set(uid, m); }
  return m;
}

function _sanitizeRunningRegistry(data: unknown): RunningConversationRegistry | null {
  const row = data as Record<string, unknown> | null;
  if (!row || row.version !== 1 || !Array.isArray(row.items)) return null;
  const seen = new Set<string>();
  const items: RunningConversationEntry[] = [];
  for (const raw of row.items) {
    const item = raw as Record<string, unknown> | null;
    const cid = typeof item?.conversation_id === 'string' ? item.conversation_id : '';
    if (!safeId(cid)) return null;
    if (seen.has(cid)) continue;
    seen.add(cid);
    if (item?.project_id !== undefined
      && (typeof item.project_id !== 'string' || !safeId(item.project_id))) return null;
    const pid = typeof item?.project_id === 'string' ? item.project_id : '';
    items.push({ conversation_id: cid, ...(pid ? { project_id: pid } : {}) });
  }
  return { version: 1, items };
}

async function _readRunningRegistry(uid: string): Promise<RunningConversationRegistry | null> {
  try {
    return _sanitizeRunningRegistry(await readJson(userRunningConversationsFile(uid)));
  } catch {
    return null;
  }
}

/** Read the compact boot journal. `valid=false` requests a one-time indexed
 * migration scan for installs upgrading from before the journal existed. */
export async function readRunningConversationRegistry(
  uid: string,
): Promise<{ valid: boolean; items: RunningConversationEntry[] }> {
  return _runningRegistryLock(uid).runExclusive(async () => {
    const registry = await _readRunningRegistry(uid);
    return registry
      ? { valid: true, items: registry.items }
      : { valid: false, items: [] };
  });
}

/** Establish an empty valid journal without overwriting a concurrently
 * created entry. Used after the one-time migration fallback is selected. */
export async function ensureRunningConversationRegistry(uid: string): Promise<void> {
  await _runningRegistryLock(uid).runExclusive(async () => {
    if (await _readRunningRegistry(uid)) return;
    await writeJson(userRunningConversationsFile(uid), { version: 1, items: [] });
  });
}

async function _trackRunningConversation(uid: string, cid: string): Promise<void> {
  await _runningRegistryLock(uid).runExclusive(async () => {
    const registry = await _readRunningRegistry(uid) || { version: 1 as const, items: [] };
    const layout = conversationLayout(uid, cid);
    const next: RunningConversationEntry = {
      conversation_id: cid,
      ...(layout.projectId ? { project_id: layout.projectId } : {}),
    };
    const index = registry.items.findIndex((item) => item.conversation_id === cid);
    if (index >= 0
      && registry.items[index].project_id === next.project_id) return;
    if (index >= 0) registry.items[index] = next;
    else registry.items.push(next);
    await writeJson(userRunningConversationsFile(uid), registry);
  });
}

export async function untrackRunningConversation(uid: string, cid: string): Promise<void> {
  await _runningRegistryLock(uid).runExclusive(async () => {
    const registry = await _readRunningRegistry(uid);
    if (!registry) return;
    const items = registry.items.filter((item) => item.conversation_id !== cid);
    if (items.length === registry.items.length) return;
    await writeJson(userRunningConversationsFile(uid), { version: 1, items });
  });
}

async function _writeStatusTransition(
  uid: string, cid: string, current: GroupStatus, next: GroupStatus, state: StateFile,
): Promise<void> {
  // Checked before the running registry is touched: a deleted conversation
  // must not be journaled as running for boot recovery.
  if (_conversationRemoved(uid, cid)) {
    _logSkippedRemovedWrite(uid, cid, 'state', 'status_transition_conversation_removed');
    return;
  }
  // Register before persisting `running`: a crash can leave an extra journal
  // row (self-healing), but must never leave an untracked running state.
  if (current !== 'running' && next === 'running') {
    await _trackRunningConversation(uid, cid);
  }
  await writeStateRaw(uid, cid, state);
  // Persist non-running state before removing the row for the same reason.
  if (current === 'running' && next !== 'running') {
    await untrackRunningConversation(uid, cid);
  }
}

// Per-cid serialisation lock for state.json read-modify-write. Without
// it, concurrent `setStatus` / `markInFlight` calls (e.g. abort racing
// against a worker's turn-start `_syncStateStatus(forceRunning)`) can
// both read the same baseline, both write, and the slower one's write
// wins — silently overwriting the other's intent. async-mutex serialises
// per-cid and is already in the dep whitelist (used elsewhere for jsonl
// append). Lazy create so we only pay for cids that actually see traffic.
const _stateMutex = new Map<string, Mutex>();
function _stateLock(uid: string, cid: string): Mutex {
  const k = `${uid}:${cid}`;
  let m = _stateMutex.get(k);
  if (!m) { m = new Mutex(); _stateMutex.set(k, m); }
  return m;
}

export async function setStatus(uid: string, cid: string, status: GroupStatus): Promise<StateFile> {
  return _stateLock(uid, cid).runExclusive(async () => {
    const s = await readState(uid, cid);
    const current = s.status;
    s.status = status;
    if (status === 'aborted') delete s.latest_user_recipient_intent;
    s.last_active_at = nowIso();
    if (status !== 'running') s.in_flight = [];
    await _writeStatusTransition(uid, cid, current, status, s);
    return s;
  });
}

/** Atomic read-decide-write status transition. The `decide` callback runs
 *  with the lock held and the current status passed in; return the new
 *  status or `null` to leave it unchanged. Callers needing "set X only if
 *  Y" semantics use this so the read + decision can't race a concurrent
 *  writer (e.g. `_syncStateStatus` deciding 'running' vs 'idle' must NOT
 *  override an `abort` that happened in the meantime). */
export async function transitionStatus(
  uid: string, cid: string,
  decide: (cur: GroupStatus) => GroupStatus | null,
): Promise<{ changed: boolean; state: StateFile }> {
  return _stateLock(uid, cid).runExclusive(async () => {
    const s = await readState(uid, cid);
    const cur = s.status;
    const next = decide(cur);
    if (next === null || next === cur) return { changed: false, state: s };
    s.status = next;
    if (next === 'aborted') delete s.latest_user_recipient_intent;
    s.last_active_at = nowIso();
    if (next !== 'running') s.in_flight = [];
    await _writeStatusTransition(uid, cid, cur, next, s);
    return { changed: true, state: s };
  });
}

/** Set the conversation floor (`active_recipient`). Pass an agent id to hand the
 *  user off to that agent; pass `commander` / `user` / empty to reset the floor
 *  to the commander (stored as absence). Mutex-guarded like `setStatus` so a
 *  hand-off can't race a concurrent status write. Returns the new state. */
export async function setActiveRecipient(uid: string, cid: string, recipientId: string): Promise<StateFile> {
  return _stateLock(uid, cid).runExclusive(async () => {
    const s = await readState(uid, cid);
    const next = _normalizeActiveRecipient(recipientId);
    if (s.personal_responder?.ownerId !== next) delete s.personal_responder;
    if (s.pending_collaboration_invite?.ownerId !== next) delete s.pending_collaboration_invite;
    delete s.latest_user_recipient_intent;
    if (next) s.active_recipient = next;
    else delete s.active_recipient;
    s.last_active_at = nowIso();
    await writeStateRaw(uid, cid, s);
    return s;
  });
}

/** A late contribution cannot release a more recent selection, even if
 * the same collaborator was selected again. Keep the personal owner intact. */
export async function releasePersonalResponder(
  uid: string, cid: string, ownerId: string, agentId: string, messageId: string,
): Promise<void> {
  await _stateLock(uid, cid).runExclusive(async () => {
    const state = await readState(uid, cid);
    if (state.personal_responder?.ownerId !== ownerId || state.personal_responder.agentId !== agentId
      || state.latest_user_recipient_intent?.messageId !== messageId) return;
    delete state.personal_responder;
    await writeStateRaw(uid, cid, state);
  });
}

/** Serialize the first user append with floor owners. A failed append writes no
 * intent; a duplicate cannot promote an old choice. No execution is queued here. */
export async function recordUserRecipientIntent<T>(
  uid: string, cid: string, intent: NonNullable<StateFile['latest_user_recipient_intent']>,
  append: () => Promise<T | null>, nextFloor?: string, isCurrent?: () => boolean,
  responder?: ResponderUpdate,
  inviteUpdate?: CollaborationInviteUpdate,
  onRetiringInvite?: (previous: PendingCollaborationInvite) => Promise<void>,
): Promise<{ duplicate: T | null; previousFloor?: string; retiredInvite?: PendingCollaborationInvite }> {
  if (!safeId(intent.messageId) || intent.targetId !== undefined && (!safeId(intent.targetId) || RESERVED_IDS.has(intent.targetId))) {
    throw new Error('invalid recipient intent');
  }
  return _stateLock(uid, cid).runExclusive(async () => {
    if (isCurrent && !isCurrent()) throw new Error('routing authority changed');
    const state = await readStateRecord(uid, cid);
    const previous = state.pending_collaboration_invite;
    if (inviteUpdate) {
      const live = previous && await inviteCurrent(uid, cid, previous) ? previous : undefined;
      const next = inviteUpdate.next;
      if (!isDeepStrictEqual(live, inviteUpdate.previous)
        || next && (!isDeepStrictEqual(decodeInvite(next), next) || !await inviteCurrent(uid, cid, next))) {
        throw new Error(t('chat.invite_changed'));
      }
    }
    if (responder && !isDeepStrictEqual(state.personal_responder, responder.previous)) {
      throw new Error('personal responder changed during submission');
    }
    // Save the exact wait on the ordinary claim before its user row can
    // commit. Settlement itself must stay outside this state mutex.
    if (previous && !inviteUpdate) await onRetiringInvite?.(previous);
    const duplicate = await append();
    if (duplicate) return { duplicate };
    const previousFloor = state.active_recipient;
    if (nextFloor !== undefined) {
      const next = _normalizeActiveRecipient(nextFloor);
      if (next) state.active_recipient = next;
      else delete state.active_recipient;
    }
    if (responder?.next) state.personal_responder = responder.next;
    else if (responder) delete state.personal_responder;
    if (inviteUpdate?.next) state.pending_collaboration_invite = inviteUpdate.next;
    else delete state.pending_collaboration_invite;
    state.latest_user_recipient_intent = { ...intent };
    await writeStateRaw(uid, cid, state, isCurrent);
    return { duplicate: null, previousFloor,
      ...(previous && previous.inviteId !== inviteUpdate?.next?.inviteId ? { retiredInvite: previous } : {}) };
  });
}

// A crash can leave the user row durable before state.json is replaced.
// Only replay the exact transition, never overwrite a more recent intent.
export async function repairInviteIntent(
  uid: string, cid: string, messageId: string, previousMessageId: string | null,
  update: CollaborationInviteUpdate, isCurrent: () => boolean,
): Promise<void> {
  await _stateLock(uid, cid).runExclusive(async () => {
    const state = await readStateRecord(uid, cid);
    const latest = state.latest_user_recipient_intent?.messageId ?? null;
    if (latest === messageId && isDeepStrictEqual(state.pending_collaboration_invite, update.next)) return;
    if (latest !== previousMessageId || !isDeepStrictEqual(state.pending_collaboration_invite, update.previous)
      || update.next && !await inviteCurrent(uid, cid, update.next)) throw new Error(t('chat.invite_changed'));
    state.latest_user_recipient_intent = { messageId };
    if (update.next) state.pending_collaboration_invite = update.next;
    else delete state.pending_collaboration_invite;
    await writeStateRaw(uid, cid, state, isCurrent);
  });
}

/** Called after releasing the conversation index queue, or when admission
 * rejects the exact pending selection. Never nest the state mutex and Run
 * lock, or clear a newer invite in the new scope. */
export async function discardStaleCollaborationInvite(
  uid: string, cid: string, rejected?: PendingCollaborationInvite,
): Promise<void> {
  const retired = await _stateLock(uid, cid).runExclusive(async () => {
    const state = await readStateRecord(uid, cid);
    const invite = state.pending_collaboration_invite;
    if (!invite || (rejected ? !isDeepStrictEqual(rejected, invite) : await inviteCurrent(uid, cid, invite))) return;
    delete state.pending_collaboration_invite;
    await writeStateRaw(uid, cid, state);
    return invite;
  });
  if (retired) await (await import('./run_store')).settleCollaborationInvite(uid, cid, retired,
    rejected ? 'invite_unavailable' : Date.parse(retired.expiresAt) <= Date.now() ? 'invite_expired' : 'invite_scope_changed');
}

/** Retire the pending one-off invitation owned by a Run that is being
 * stopped. Stop is a first-class user decision, so the source Run is already
 * terminal by the time this runs; only the invitation state needs clearing.
 * Never clears a newer invite that belongs to another Run. */
export async function clearPendingCollaborationInviteForRun(
  uid: string, cid: string, sourceRunId: string,
): Promise<PendingCollaborationInvite | undefined> {
  if (!safeId(sourceRunId)) return;
  return _stateLock(uid, cid).runExclusive(async () => {
    const state = await readStateRecord(uid, cid);
    const invite = state.pending_collaboration_invite;
    if (!invite || invite.sourceRunId !== sourceRunId) return;
    delete state.pending_collaboration_invite;
    await writeStateRaw(uid, cid, state);
    return invite;
  });
}

/** Routing-only CAS after exact durable Wake admission. Authorization is
 * rechecked under the owner lock and by writeJson at its final rename. */
export async function commitWakeRecipientIntent(
  uid: string, cid: string, intent: { messageId: string; targetId: string }, isCurrent: () => boolean,
): Promise<boolean> {
  return _stateLock(uid, cid).runExclusive(async () => {
    if (!isCurrent()) throw new Error('routing authority changed');
    const state = await readState(uid, cid);
    const matches = (value: StateFile) => value.status !== 'aborted'
      && value.latest_user_recipient_intent?.messageId === intent.messageId
      && value.latest_user_recipient_intent?.targetId === intent.targetId;
    if (!matches(state)) return false;
    const guarded = () => {
      if (!isCurrent() || _conversationRemoved(uid, cid)) return false;
      // Other owner writes (including deletion and handback) may cross processes.
      try { return matches(JSON.parse(fs.readFileSync(conversationLayout(uid, cid).stateFile, 'utf8'))); }
      catch { return false; }
    };
    if (state.active_recipient !== intent.targetId) {
      state.active_recipient = intent.targetId;
      state.last_active_at = nowIso();
      await writeStateRaw(uid, cid, state, guarded);
    } else if (!guarded()) throw new Error('routing authority changed');
    return true; // A repeat can repair an interrupted notification, never execution.
  });
}

/** Atomically finalize the hand-off floor and, when supplied, its resume ledger.
 * The rollback token is process-memory only and must never be logged or persisted. */
export async function commitHandoffState(
  userId: string,
  cid: string,
  input: CommitHandoffStateInput,
): Promise<CommitHandoffStateResult> {
  if (_handoffGuardCancelled(null, input.guard)) {
    throw _handoffStateError('handoff state commit cancelled');
  }
  return _stateLock(userId, cid).runExclusive(async () => {
    const state = await readState(userId, cid);
    if (_handoffGuardCancelled(state, input.guard)) {
      throw _handoffStateError('handoff state commit cancelled');
    }
    const intent = state.latest_user_recipient_intent;
    if ((input.expectedUserMessageId && intent?.messageId !== input.expectedUserMessageId)
      || (input.requireSelectedRecipient && (!input.expectedUserMessageId || intent?.targetId !== input.recipient_id))) {
      return { state };
    }
    const snapshot: StateFile = {
      ...state,
      in_flight: [...state.in_flight],
      orchestration_ledger: _copyLedger(state.orchestration_ledger),
    };
    const nextRecipient = _normalizeActiveRecipient(input.recipient_id);
    const nextLedger = input.ledger
      ? _buildOrchestrationLedger(input.ledger)
      : undefined;
    const rollbackToken: HandoffStateRollbackToken = {
      prior: {
        ...(snapshot.active_recipient
          ? { active_recipient: snapshot.active_recipient }
          : {}),
        ...(snapshot.orchestration_ledger
          ? { orchestration_ledger: snapshot.orchestration_ledger }
          : {}),
      },
      committed: {
        ...(nextRecipient ? { active_recipient: nextRecipient } : {}),
        ...(nextLedger ? { ledger_id: nextLedger.id } : {}),
      },
    };
    delete state.latest_user_recipient_intent;
    if (nextRecipient) state.active_recipient = nextRecipient;
    else delete state.active_recipient;
    if (nextLedger) state.orchestration_ledger = nextLedger;
    state.last_active_at = nowIso();
    if (_handoffGuardCancelled(state, input.guard)) {
      throw _handoffStateError('handoff state commit cancelled');
    }
    await _handoffStateWriteBoundaryHookForTest?.('before_write');
    try {
      await writeStateRaw(userId, cid, state);
    } catch {
      throw _handoffStateError('handoff state commit invariant');
    }
    await _handoffStateWriteBoundaryHookForTest?.('after_write');
    if (_handoffGuardCancelled(state, input.guard)) {
      try {
        await _handoffStateWriteBoundaryHookForTest?.('before_restore');
        await writeStateRaw(userId, cid, snapshot);
      } catch {
        throw _handoffStateError(
          'handoff state commit rollback invariant',
          rollbackToken,
        );
      }
      throw _handoffStateError('handoff state commit cancelled');
    }
    return { state, rollbackToken };
  });
}

/** Compare-and-swap rollback for a previously committed hand-off. Each field is
 * restored only while it still carries this hand-off's committed identity. */
export async function rollbackHandoffState(
  userId: string,
  cid: string,
  token: HandoffStateRollbackToken,
): Promise<RollbackHandoffStateResult> {
  return _stateLock(userId, cid).runExclusive(async () => {
    const state = await readState(userId, cid);
    const currentFloor = _normalizeActiveRecipient(state.active_recipient || '');
    const floorMatches = !state.latest_user_recipient_intent && currentFloor === token.committed.active_recipient;
    const ledgerMatches = !!(
      token.committed.ledger_id &&
      state.orchestration_ledger?.id === token.committed.ledger_id
    );
    if (floorMatches) {
      delete state.latest_user_recipient_intent;
      if (token.prior.active_recipient) {
        state.active_recipient = token.prior.active_recipient;
      } else {
        delete state.active_recipient;
      }
    }
    if (ledgerMatches) {
      if (token.prior.orchestration_ledger) {
        state.orchestration_ledger = _copyLedger(
          token.prior.orchestration_ledger,
        );
      } else {
        delete state.orchestration_ledger;
      }
    }
    if (floorMatches || ledgerMatches) {
      state.last_active_at = nowIso();
      try {
        await writeStateRaw(userId, cid, state);
      } catch {
        throw new Error('handoff state rollback invariant');
      }
    }
    return {
      state,
      floor_restored: floorMatches,
      ledger_restored: ledgerMatches,
    };
  });
}

export async function setOrchestrationLedger(
  uid: string,
  cid: string,
  ledger: OrchestrationLedgerInput,
): Promise<StateFile> {
  return _stateLock(uid, cid).runExclusive(async () => {
    const s = await readState(uid, cid);
    const now = nowIso();
    s.orchestration_ledger = _buildOrchestrationLedger(ledger, now);
    s.last_active_at = now;
    await writeStateRaw(uid, cid, s);
    return s;
  });
}

export async function clearOrchestrationLedger(uid: string, cid: string): Promise<StateFile> {
  return _stateLock(uid, cid).runExclusive(async () => {
    const s = await readState(uid, cid);
    delete s.orchestration_ledger;
    s.last_active_at = nowIso();
    await writeStateRaw(uid, cid, s);
    return s;
  });
}

/** Reset routing state after a historical user-message replacement. The
 * workspace and coding-project bindings deliberately remain: they are
 * conversation-owned resources, not model-derived turn state. */
export async function resetConversationRoutingState(uid: string, cid: string): Promise<StateFile> {
  return _stateLock(uid, cid).runExclusive(async () => {
    const s = await readState(uid, cid);
    const previousStatus = s.status;
    s.status = 'idle';
    s.in_flight = [];
    delete s.active_recipient;
    delete s.personal_responder;
    delete s.pending_collaboration_invite;
    delete s.latest_user_recipient_intent;
    delete s.orchestration_ledger;
    s.last_active_at = nowIso();
    await _writeStatusTransition(uid, cid, previousStatus, 'idle', s);
    return s;
  });
}

/** Terminal user abort: stop the conversation and clear all interactive
 * routing state in one persisted transition. */
export async function abortConversationRoutingState(uid: string, cid: string): Promise<StateFile> {
  return _stateLock(uid, cid).runExclusive(async () => {
    const s = await readState(uid, cid);
    const previousStatus = s.status;
    s.status = 'aborted';
    s.in_flight = [];
    delete s.active_recipient;
    delete s.personal_responder;
    delete s.pending_collaboration_invite;
    delete s.latest_user_recipient_intent;
    delete s.orchestration_ledger;
    s.last_active_at = nowIso();
    await _writeStatusTransition(uid, cid, previousStatus, 'aborted', s);
    return s;
  });
}

export async function markOrchestrationInterrupted(
  uid: string,
  cid: string,
  interruptMessage: string,
  ownerAgentId?: string,
): Promise<StateFile> {
  return _stateLock(uid, cid).runExclusive(async () => {
    const s = await readState(uid, cid);
    if (
      s.orchestration_ledger
      && s.orchestration_ledger.status !== 'interrupted'
      && (!ownerAgentId || s.orchestration_ledger.owner_agent_id === ownerAgentId)
    ) {
      const now = nowIso();
      s.orchestration_ledger = {
        ...s.orchestration_ledger,
        status: 'interrupted',
        interrupt_message: _cleanLedgerText(interruptMessage),
        interrupted_at: now,
        updated_at: now,
      };
      s.last_active_at = now;
      await writeStateRaw(uid, cid, s);
    }
    return s;
  });
}

export async function takeOrchestrationLedgerForAgent(
  uid: string,
  cid: string,
  agentId: string,
): Promise<OrchestrationLedger | null> {
  return _stateLock(uid, cid).runExclusive(async () => {
    const s = await readState(uid, cid);
    const ledger = s.orchestration_ledger;
    if (!ledger || ledger.owner_agent_id !== agentId || ledger.status !== 'waiting_for_agent') return null;
    delete s.orchestration_ledger;
    s.last_active_at = nowIso();
    await writeStateRaw(uid, cid, s);
    return ledger;
  });
}

export async function takeOrchestrationLedgerForForm(
  uid: string,
  cid: string,
  agentId: string,
  formId: string,
): Promise<OrchestrationLedger | null> {
  return _stateLock(uid, cid).runExclusive(async () => {
    const s = await readState(uid, cid);
    const ledger = s.orchestration_ledger;
    if (
      !ledger
      || ledger.owner_agent_id !== agentId
      || ledger.status !== 'waiting_for_form'
      || (ledger.form_id && ledger.form_id !== formId)
    ) return null;
    delete s.orchestration_ledger;
    s.last_active_at = nowIso();
    await writeStateRaw(uid, cid, s);
    return ledger;
  });
}

/** Add / remove an actor from the in_flight roster. **Does NOT touch
 *  `status`** — status is owned by `bus.ts::_syncStateStatus` which has
 *  visibility into queue state too. Touching status here would race the
 *  post-turn enqueue: turn ends → markInFlight(false) → status briefly
 *  flips to 'idle' before the next worker picks up its queued item, and
 *  any IPC consumer watching for 'idle' would break out prematurely.
 *
 *  Mutex-guarded against concurrent `setStatus` so the "read s, mutate
 *  in_flight, write s" cycle doesn't lose status changes that landed
 *  while we held a stale `s` snapshot. */
export async function markInFlight(uid: string, cid: string, actorId: string, running: boolean): Promise<StateFile> {
  return _stateLock(uid, cid).runExclusive(async () => {
    const s = await readState(uid, cid);
    const have = s.in_flight.includes(actorId);
    if (running && !have) s.in_flight.push(actorId);
    if (!running && have) s.in_flight = s.in_flight.filter((id) => id !== actorId);
    s.last_active_at = nowIso();
    await writeStateRaw(uid, cid, s);
    return s;
  });
}

// In-memory throttle for `touchActivity`. `last_active_at` otherwise only
// moves at turn boundaries (setStatus / markInFlight), so a single long turn
// — a CLI agent rendering for 14 min, or a model turn grinding through many
// tool calls — leaves it frozen at turn-start. The renderer's stuck-turn
// watchdog (`renderer/modules/state.js`) reads `processing_since` (= this
// field) and declares "service restarted, resend" once it's >12 min stale,
// false-positiving on a turn that's actively streaming. `touchActivity`
// advances it on real activity so the watchdog only fires when the process
// is genuinely dead (no events → no bumps → it ages out correctly).
const _activityBumpAt = new Map<string, number>(); // `${uid}:${cid}` → epoch ms
const ACTIVITY_BUMP_THROTTLE_MS = 30 * 1000;

/** Bump `last_active_at` to now if it's been more than the throttle window
 *  since the last bump for this conversation. Hot-path safe: the throttle
 *  check is synchronous and short-circuits before any lock/IO, so callers
 *  may fire it per streamed event. Only writes while `status === 'running'`
 *  — a bump that lands just after turn-end must not resurrect an idle conv.
 *  Self-contained error handling: a transient state read/write failure
 *  during streaming must never break the turn, so callers fire-and-forget. */
export async function touchActivity(uid: string, cid: string): Promise<void> {
  const k = `${uid}:${cid}`;
  const now = Date.now();
  if (now - (_activityBumpAt.get(k) || 0) < ACTIVITY_BUMP_THROTTLE_MS) return;
  _activityBumpAt.set(k, now);
  try {
    await _stateLock(uid, cid).runExclusive(async () => {
      const s = await readState(uid, cid);
      if (s.status !== 'running') return;
      s.last_active_at = nowIso();
      await writeStateRaw(uid, cid, s);
    });
  } catch (err) {
    log.warn(`touchActivity failed cid=${cid}: ${(err as Error).message}`);
  }
}

/** Atomically lock in the per-conversation workspace subdirectory basename.
 *  No-op if the field is already set (frozen-on-first-write semantics — see
 *  `conv_workspace.ts`). Returns the resulting state. */
export async function setWorkspaceDirOnce(uid: string, cid: string, dir: string): Promise<StateFile> {
  return _stateLock(uid, cid).runExclusive(async () => {
    const s = await readState(uid, cid);
    if (s.workspace_dir) return s;
    s.workspace_dir = dir;
    s.last_active_at = nowIso();
    await writeStateRaw(uid, cid, s);
    return s;
  });
}

/** Replace a frozen workspace slug after a successful ownership migration.
 * The expected value prevents a stale migration from overwriting a newer one. */
export async function replaceWorkspaceDir(
  uid: string,
  cid: string,
  expectedDir: string,
  nextDir: string,
): Promise<StateFile> {
  return _stateLock(uid, cid).runExclusive(async () => {
    const s = await readState(uid, cid);
    if (s.workspace_dir !== expectedDir) return s;
    s.workspace_dir = nextDir;
    s.last_active_at = nowIso();
    await writeStateRaw(uid, cid, s);
    return s;
  });
}

/** Set / clear the per-conversation coding-agent project directory.
 *  Pass `''` (or missing) to clear; an absolute path otherwise.
 *  Caller is responsible for absolute-path validation — we only do
 *  string handling here. Returns the resulting state.
 *
 *  `opts.explicit` records whether this value came from a user-chosen
 *  custom directory (agent detail setting or `<agent-input-form>`).
 *  Clearing `dir` also clears the flag so the next initialisation
 *  doesn't accidentally inherit a stale `true`. */
export async function setCodingProjectDir(
  uid: string, cid: string, dir: string,
  opts: { explicit: boolean; isCurrent?: () => boolean; replay?: boolean },
): Promise<StateFile> {
  return _stateLock(uid, cid).runExclusive(async () => {
    const s = await readState(uid, cid);
    const trimmed = String(dir || '').trim();
    // Check inside the same lock as the write. A delayed form retry or
    // automatic initialization cannot replace a newer manual selection.
    if (s.coding_project_dir_explicit && (opts.replay || (!opts.explicit && trimmed))) {
      if (opts.isCurrent && !opts.isCurrent()) throw new Error('workspace authority changed');
      if (opts.replay && trimmed !== s.coding_project_dir) throw new Error('project_dir_changed');
      return s;
    }
    if (trimmed) {
      s.coding_project_dir = trimmed;
      if (opts.explicit) s.coding_project_dir_explicit = true;
      else delete s.coding_project_dir_explicit;
    } else {
      delete s.coding_project_dir;
      delete s.coding_project_dir_explicit;
    }
    s.last_active_at = nowIso();
    await writeStateRaw(uid, cid, s, opts.isCurrent);
    return s;
  });
}

export async function setToolExtraRoots(uid: string, cid: string, roots: readonly string[]): Promise<StateFile> {
  return _stateLock(uid, cid).runExclusive(async () => {
    const s = await readState(uid, cid);
    const clean = Array.from(new Set(
      roots
        .map((r) => String(r || '').trim())
        .filter((r) => r && path.isAbsolute(r)),
    ));
    if (clean.length) s.tool_extra_roots = clean;
    else delete s.tool_extra_roots;
    s.last_active_at = nowIso();
    await writeStateRaw(uid, cid, s);
    return s;
  });
}

export async function setSyncConflictResolution(
  uid: string,
  cid: string,
  conflicts: readonly { id: string; rel_path: string; current_path: string }[],
): Promise<StateFile> {
  return _stateLock(uid, cid).runExclusive(async () => {
    const s = await readState(uid, cid);
    const clean = conflicts
      .map((item) => ({
        id: String(item.id || '').trim(),
        rel_path: String(item.rel_path || '').replace(/\\/g, '/'),
        current_path: String(item.current_path || '').trim(),
      }))
      .filter((item) => (
        /^[A-Za-z0-9_.-]+$/.test(item.id)
        && item.rel_path.startsWith('cloud/')
        && path.isAbsolute(item.current_path)
      ));
    if (clean.length) {
      s.sync_conflict_resolution = { version: 1, conflicts: clean };
    } else {
      delete s.sync_conflict_resolution;
    }
    s.last_active_at = nowIso();
    await writeStateRaw(uid, cid, s);
    return s;
  });
}

/** Drop the whole group dir (called from chats.deleteConversation). */
export async function purgeGroupDir(uid: string, cid: string): Promise<void> {
  const dir = conversationLayout(uid, cid).groupDir;
  try { await fsp.rm(dir, { recursive: true, force: true }); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn(`purge group dir failed user=${uid} cid=${cid}: ${(err as Error).message}`);
    }
  }
  await untrackRunningConversation(uid, cid);
  // Suppress unused import lint when the function body is the only path consumer.
  void path;
}
