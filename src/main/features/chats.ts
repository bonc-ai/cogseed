/**
 * Conversations (per-user) — CRUD + message reads.
 *
 * Send paths live in `features/group_chat/` — every conversation is a group
 * chat now (commander + user + N agents). This module owns:
 *
 *   - The per-conversation `<cid>/meta.json` recovery metadata
 *   - The `_index.json` registry (primary list snapshot for versioned rows)
 *   - The on-disk `<cid>.jsonl` (group message log; format: GroupMessage)
 *   - Conversation-level CRUD (create / list / get / update / delete)
 *   - Cascade cleanup on delete (group dir + sessions + attachments)
 *
 * "Processing" state (a turn is currently running) lives in
 * `<cid>/state.json` (`status: 'idle' | 'running' | 'aborted'` +
 * `in_flight: actor_id[]`). Stale-state sweep on boot lives here too.
 */

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { randomUUID } from 'node:crypto';

import {
  userChatsDir, userProjectsDir, userLocalConfigDir, projectChatsDir, projectChatIndexFile, projectMetaFile, userSpacesDir, spaceChatIndexFile, spaceChatJsonlFile, spaceContentDir, WS_ROOT,
} from '../paths';
import {
  conversationLayout,
  conversationMessageFile,
  conversationMessageReadFile,
  listProjectIds,
  projectSessionRoots,
} from '../util/project-layout';
import { evictSession, deleteSessionFileForUser, captureSessionAccountGuard } from '../model/core-agent/session-store';
import {
  nowIso, genConversationId, genId12, safeId,
  readJson, writeJson, invalidateLineCount, readJsonl, readJsonlPage, readJsonlWindow, appendJsonlAtomic,
  appendJsonlByIdIdempotent, withJsonlLineLock,
  readJsonlFrontier, type JsonlReadFrontier,
} from '../storage';
import { createLogger } from '../logger';
import { withAssistantLifecycleAdmission, withAssistantLifecycleAdmissions } from './assistant_lifecycle/admission';
import {
  parseA2AConversationMarker,
  type A2AConversationMarker,
  type A2AConversationState,
} from './a2a/conversation-marker';
import { t } from '../i18n';
import {
  ZH_FILLER_RE, EN_FILLER_RE, TITLE_MAX, findTitleClauseBoundary,
} from '../util/auto-title';
import { isExpiredIsoTombstone, pruneExpiredDeletedRecords } from '../util/tombstone_retention';
import { isLegacyWelcomePlanDispatch, isSubstantiveTaskText, normalizeTaskRequest, parseSeedModelText } from './session_import/task-context';
import {
  RECORD_SYNC_DEVICE_FIELD,
  RECORD_SYNC_REV_FIELD,
  bumpRecordSyncVersion,
  recordSyncRev,
} from '../util/record_sync_fields';
import { limitNameDisplayText } from '../util/name-limit';
import { deviceIdFile, getOrCreateDeviceId } from '../util/device_identity';
import { createReadInputProof, type ReadInputProof } from '../util/read-input-proof';
import { fileEditLock } from '../util/locks';

const log = createLogger('chats');
// A boot-time stale-state sweep may run twice: once before the first window
// and again as a deferred cross-user maintenance pass. Only a state whose
// activity predates this main-process module can belong to a previous crash.
// Without this cutoff, the deferred pass can wake several minutes later while
// a newly-started long agent turn is legitimately running and manufacture a
// false "reply interrupted" message in the middle of that live bubble.
const PROCESS_BOOT_CUTOFF_MS = Date.now();
import * as search from './search';
import {
  ensureRunningConversationRegistry,
  purgeGroupDir,
  readMembers,
  readRunningConversationRegistry,
  readState,
  setStatus,
  untrackRunningConversation,
} from './group_chat/state';
import type { ActorKind } from './group_chat/state';
import { appendVisible, type GroupMessage } from './group_chat/visibility';

function conversationIndexName(): string {
  return '_index.json';
}

function conversationMetaName(): string {
  return 'meta.json';
}

const RESERVED_CHAT_DIRS = new Set(['agent', 'skill', 'subagents']);

function isConversationMetaDirName(name: string): boolean {
  return safeId(name) && !RESERVED_CHAT_DIRS.has(name);
}

function buildConversationSessionId(cid: string): string {
  return `gconv-${cid}`;
}

export type ConversationKind = 'normal' | string;

export interface Conversation {
  conversation_id: string;
  title: string;
  kind: ConversationKind;
  /** Optional starting agent — UI can suggest "@<this agent>" on the input
   * draft. The bus does not bind to it; group membership is dynamic. */
  agent_id: string;
  skill_id: string;
  /** Per-conversation agent tool permission mode. Maps to the CLI agent's
   *  `--permission-mode` (Claude Code / Codex). `full` = bypass permissions
   *  (current default); `auto_approve` / `ask` require the interactive
   *  approval UI (phase 2) before they are enforced. */
  permission_mode?: 'full' | 'auto_approve' | 'ask' | 'danger_full_access';
  /** Commander session id (`<uid>-gconv-<cid>`). Stored for cleanup;
   * agents in the group have their own per-(conv,agent) session ids derived
   * via state.buildGmemberSessionId. */
  session_id: string;
  /** Optional project membership. Frozen at create time; not mutable after
   *  creation. Empty / absent → conversation lives outside any project (the
   *  default sidebar group). The project itself is just metadata —
   *  `<cid>.jsonl`, `groupChatDir`, `chat_attachments`, and `session_id`
   *  paths stay verbatim, so cid uniqueness + §5 isolation are unaffected. */
  /** A2A 会话标识（MVP）：本方角色、对方、接待范围与状态；关系权威仍在 Hub。 */
  a2a?: A2AConversationMarker;
  /** Main-owned inbound payload while an A2A reception awaits confirmation.
   * It is claimed and removed atomically with waiting -> active. */
  a2a_pending_reception?: A2APendingReceptionBinding;
  project_id?: string;
  /** 空间化重构（删项目层）：会话直接挂空间。缺失/空 = orphan 会话，不算任何
   *  空间（任务/产物列表不纳入）。阶段 0 与 project_id 双字段兼容并存。 */
  space_id?: string;
  group_parent_id?: string;
  /** Set when this conversation was created by an auto-task fire (sidebar
   *  "Automation" tab). Used by the renderer to render the clock icon next
   * to the title and to group the conv under its originating task in the
   * auto-tab expand panel. Stable id; survives task deletion. */
  origin_auto_task_id?: string;
  /** Messaging channel this conversation was created by (e.g. `feishu_lark`,
   *  `wechat_personal`). Set once at binding creation; the renderer groups
   *  such conversations under a collapsible per-channel sidebar section.
   *  Absent → ordinary in-app conversation. */
  channel_platform?: string;
  /** Personal Bot ownership. Set once when the conversation is opened from the
   *  personal Bot workbench (`features/personal_bot.ts`). Only conversations
   *  carrying this field belong to that Bot's workbench: an ordinary
   *  conversation that merely starts with the same agent never acquires the
   *  attribution, and the participant snapshot is not a substitute for it.
   *  Stores the stable Agent ID, so renaming the Bot keeps the binding. The
   *  value is never cleared once bound — "this conversation belongs to that
   *  Bot" is what lets the workbench find its history again. */
  personal_bot_agent_id?: string;
  /** Explicit default segment, stamped only on new personal conversations.
   * Absence on historical null-space records never implies default admission. */
  personal_bot_default_scope?: true;
  /** Durable routing choice within one owner's space. Activity on an older
   * task must never change the destination of the next ordinary message. */
  personal_bot_primary?: true;
  /** Optional sidebar pin timestamp. Pinned conversations sort to the top of
   *  whichever sidebar list currently contains them (project or unprojected). */
  pinned_at?: string;
  /** Logical clock for pin/unpin state. Unlike `updated_at`, this does not
   *  affect last-activity ordering; it exists so sync/meta merges can tell a
   *  deliberate unpin from an old missing/duplicated `pinned_at` value. */
  pin_state_updated_at?: string;
  /** True after an explicit user rename. Auto-title must never overwrite a
   *  title once the user has named the task, even if they chose default-like
   *  text such as "New conversation". */
  title_manually_set?: boolean;
  /** 空间模式（space_builder）会话已产出空间的完成时间戳。设置后「空间模式」
   *  入口不再复用该会话，下次点击会新建引导会话。 */
  space_builder_completed?: string;
  /** Record-level sync tombstone. Deleted conversations stay in `_index.json`
   *  long enough to propagate across offline devices; user-facing readers
   *  filter them out. */
  deleted_at?: string;
  /** Record-level conflict clock for aggregate `_index.json` merges. */
  _sync_rev?: number;
  _sync_device_id?: string;
  /** Main-process-only generation fence for retained terminal result delivery. */
  _cogseed_result_generation?: string;
  created_at: string;
  updated_at: string;
  /** Derived from group_chat state.json at read time; never persisted on
   * the index. */
  processing?: boolean;
  processing_since?: string | null;
  /** Derived: max(<cid>.jsonl mtime, updated_at). Drives sidebar
   * last-activity ordering; never persisted. */
  last_active_at?: string;
  /** Denormalized sidebar participant summary. Current records persist this
   *  on the index/meta and update it with message activity; legacy records
   *  derive it once from members.json and are backfilled. */
  agent_ids?: string[];
  /** Denormalized true iff the main JSONL contains a commander message.
   *  `members.json` is not a reliable signal because commander is seeded
   *  before it speaks. */
  commander_in_chat?: boolean;
  /** Activity timestamp covered by the participant summary. A record from an
   *  older client can advance `updated_at` without updating the summary; the
   *  mismatch makes the reader fall back to members/history instead of
   *  trusting stale data. */
  participant_summary_updated_at?: string;
  /** True if this conversation was imported from another agent (Claude Code,
   *  Codex, etc.) during onboarding. Used to identify imported sessions for
   *  special handling. */
  imported?: boolean;
  /** True if the user hasn't opened this imported conversation yet. When true,
   *  opening the conversation triggers a welcome message from commander that
   *  summarizes extracted cognitions and offers to continue the work. Reset to
   *  false after the welcome message is inserted. */
  needs_welcome?: boolean;
  /** 任务级引用（空间任务 = 空间会话）：开新任务/已有任务时引用的空间产物与资产。
   *  产物 → 发送时并入消息 references（LLM 可读文件）；资产 → 发送时并入模型上下文块。 */
  task_references?: TaskReference[];
}

export interface A2APendingReceptionBinding {
  messageId: string;
  conversationId: string;
  peerUserId: string;
  peerName?: string;
  /** 等待确认的正文；过期清理后为 ''（只保留脱敏原因）。 */
  text: string;
  /** 原消息时间：暂存 TTL 的唯一锚点，重启/重试不改变。 */
  receivedAt: string;
  state?: 'pending' | 'claimed' | 'running';
  /** 暂存过期的脱敏原因（不含正文）。 */
  expired_reason?: 'stale';
}

/** 空间任务引用项（持久化在会话记录上，任务级作用域）。 */
export interface TaskReference {
  kind: 'artifact' | 'asset';
  /** 展示名（产物 = 文件名；资产 = 标题）。 */
  name: string;
  /** 产物：源会话 + 附件名（走现成跨任务引用链路，LLM 可读文件内容）。 */
  source_cid?: string;
  source_title?: string;
  source_msg_id?: string;
  source_ts?: string;
  file_name?: string;
  /** 资产：资产 id + 类型 + 摘要（上下文块注入）。 */
  asset_id?: string;
  asset_type?: string;
  summary?: string;
}

/** Persisted record on `<cid>.jsonl`. Aliased for legacy callers; the new
 *  canonical type is `GroupMessage` from `group_chat/visibility`. */
export type MessageRecord = GroupMessage;

// ── CRUD ─────────────────────────────────────────────────────────────────

function isDeletedConversation(c: Pick<Conversation, 'deleted_at'> | null | undefined): boolean {
  return typeof c?.deleted_at === 'string' && c.deleted_at.length > 0;
}

function tsMs(value: unknown): number {
  if (typeof value !== 'string' || !value) return 0;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : 0;
}

function ensureUserDir(userId: string): string {
  const d = userChatsDir(userId);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function conversationMetaFile(userId: string, cid: string, projectId?: string | null): string {
  if (!projectId) ensureUserDir(userId);
  return conversationLayout(userId, cid, projectId).metaFile;
}

function conversationIndexFile(userId: string, projectId?: string | null): string {
  if (projectId) return projectChatIndexFile(userId, projectId);
  return path.join(ensureUserDir(userId), conversationIndexName());
}

interface ConversationPhysicalRoot {
  projectId: string | null;
  dir: string;
  indexFile: string;
}

function conversationSourceProjectIds(userId: string, proof?: ReadInputProof): string[] {
  const dir = userProjectsDir(userId);
  proof?.directory(dir);
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const ids: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !safeId(entry.name)) continue;
    const file = projectMetaFile(userId, entry.name);
    // A previously empty directory can become authoritative during an await.
    proof?.file(file);
    try { fs.statSync(file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    ids.push(entry.name);
  }
  return ids.sort();
}

function conversationRoots(userId: string, source?: { proof?: ReadInputProof }): ConversationPhysicalRoot[] {
  const roots: ConversationPhysicalRoot[] = [{
    projectId: null,
    dir: source ? userChatsDir(userId) : ensureUserDir(userId),
    indexFile: source ? path.join(userChatsDir(userId), conversationIndexName()) : conversationIndexFile(userId),
  }];
  const projectIds = source ? conversationSourceProjectIds(userId, source.proof) : listProjectIds(userId);
  for (const pid of projectIds) {
    roots.push({
      projectId: pid,
      dir: projectChatsDir(userId, pid),
      indexFile: conversationIndexFile(userId, pid),
    });
  }
  return roots;
}

async function _runBounded<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    while (true) {
      if (signal?.aborted) return;
      const index = next++;
      if (index >= items.length) return;
      await fn(items[index]);
    }
  });
  await Promise.all(workers);
}

function _cleanConversation(c: Conversation): Conversation {
  const { processing, processing_since, last_active_at, ...rest } = c;
  return rest;
}

function _cleanConversationMeta(c: Conversation): Conversation {
  const out = _cleanConversation(c);
  delete out._sync_rev;
  delete out._sync_device_id;
  return out;
}

function _normaliseConversation(raw: any, fallbackCid = ''): Conversation | null {
  if (!raw || typeof raw !== 'object') return null;
  const cid = typeof raw.conversation_id === 'string' && safeId(raw.conversation_id)
    ? raw.conversation_id
    : (safeId(fallbackCid) ? fallbackCid : '');
  if (!cid) return null;
  const createdAt = typeof raw.created_at === 'string' && raw.created_at
    ? raw.created_at
    : (typeof raw.updated_at === 'string' && raw.updated_at ? raw.updated_at : nowIso());
  const updatedAt = typeof raw.updated_at === 'string' && raw.updated_at ? raw.updated_at : createdAt;
  const out: Conversation = {
    conversation_id: cid,
    title: normaliseConversationTitle(raw.title),
    kind: typeof raw.kind === 'string' && raw.kind ? raw.kind : 'normal',
    agent_id: typeof raw.agent_id === 'string' ? raw.agent_id : '',
    skill_id: typeof raw.skill_id === 'string' ? raw.skill_id : '',
    session_id: typeof raw.session_id === 'string' && raw.session_id ? raw.session_id : buildConversationSessionId(cid),
    created_at: createdAt,
    updated_at: updatedAt,
  };
  if (typeof raw.permission_mode === 'string' && ['full', 'auto_approve', 'ask', 'danger_full_access'].includes(raw.permission_mode)) {
    out.permission_mode = raw.permission_mode as Conversation['permission_mode'];
  }
  if (typeof raw.project_id === 'string' && raw.project_id) out.project_id = raw.project_id;
  {
    const marker = parseA2AConversationMarker(raw.a2a);
    if (marker) out.a2a = marker;
  }
  if (raw.a2a_pending_reception && typeof raw.a2a_pending_reception === 'object') {
    const pending = raw.a2a_pending_reception as Record<string, unknown>;
    const messageId = typeof pending.messageId === 'string' ? pending.messageId.trim().slice(0, 160) : '';
    const conversationId = typeof pending.conversationId === 'string' ? pending.conversationId.trim() : '';
    const peerUserId = typeof pending.peerUserId === 'string' ? pending.peerUserId.trim().slice(0, 128) : '';
    const text = typeof pending.text === 'string' ? pending.text.slice(0, 4_000) : '';
    const receivedAt = typeof pending.receivedAt === 'string' ? pending.receivedAt.trim().slice(0, 80) : '';
    if (messageId && conversationId === cid && peerUserId && receivedAt) {
      out.a2a_pending_reception = {
        messageId,
        conversationId,
        peerUserId,
        ...(typeof pending.peerName === 'string' && pending.peerName.trim()
          ? { peerName: pending.peerName.trim().slice(0, 200) }
          : {}),
        text,
        receivedAt,
        state: pending.state === 'claimed' || pending.state === 'running' ? pending.state : 'pending',
        ...(pending.expired_reason === 'stale' ? { expired_reason: 'stale' as const } : {}),
      };
    }
  }
  if (typeof raw.space_id === 'string' && raw.space_id) out.space_id = raw.space_id;
  if (out.kind === 'group' && typeof raw.group_parent_id === 'string' && safeId(raw.group_parent_id)) out.group_parent_id = raw.group_parent_id;
  if (typeof raw.origin_auto_task_id === 'string' && raw.origin_auto_task_id) out.origin_auto_task_id = raw.origin_auto_task_id;
  if (typeof raw.channel_platform === 'string' && raw.channel_platform) out.channel_platform = raw.channel_platform;
  if (typeof raw.personal_bot_agent_id === 'string' && safeId(raw.personal_bot_agent_id)) {
    out.personal_bot_agent_id = raw.personal_bot_agent_id;
  }
  if (raw.personal_bot_default_scope === true) out.personal_bot_default_scope = true;
  if (raw.personal_bot_primary === true) out.personal_bot_primary = true;
  if (typeof raw.pinned_at === 'string' && raw.pinned_at) out.pinned_at = raw.pinned_at;
  if (typeof raw.pin_state_updated_at === 'string' && raw.pin_state_updated_at) out.pin_state_updated_at = raw.pin_state_updated_at;
  if (raw.title_manually_set === true) out.title_manually_set = true;
  if (typeof raw.space_builder_completed === 'string' && raw.space_builder_completed) {
    out.space_builder_completed = raw.space_builder_completed;
  }
  if (typeof raw.deleted_at === 'string' && raw.deleted_at) out.deleted_at = raw.deleted_at;
  if (Array.isArray(raw.agent_ids)) out.agent_ids = _normaliseAgentIds(raw.agent_ids);
  if (typeof raw.commander_in_chat === 'boolean') out.commander_in_chat = raw.commander_in_chat;
  if (typeof raw.participant_summary_updated_at === 'string' && raw.participant_summary_updated_at) {
    out.participant_summary_updated_at = raw.participant_summary_updated_at;
  }
  if (raw.imported === true) out.imported = true;
  if (raw.needs_welcome === true) out.needs_welcome = true;
  if (Array.isArray(raw.task_references)) {
    const refs = raw.task_references
      .filter((r: any) => r && typeof r === 'object' && (r.kind === 'artifact' || r.kind === 'asset') && typeof r.name === 'string' && r.name)
      .map((r: any) => ({
        kind: r.kind,
        name: String(r.name).slice(0, 200),
        ...(typeof r.source_cid === 'string' && r.source_cid ? { source_cid: r.source_cid } : {}),
        ...(typeof r.source_title === 'string' && r.source_title ? { source_title: r.source_title.slice(0, 200) } : {}),
        ...(typeof r.source_msg_id === 'string' && r.source_msg_id ? { source_msg_id: r.source_msg_id } : {}),
        ...(typeof r.source_ts === 'string' && r.source_ts ? { source_ts: r.source_ts } : {}),
        ...(typeof r.file_name === 'string' && r.file_name ? { file_name: r.file_name.slice(0, 200) } : {}),
        ...(typeof r.asset_id === 'string' && r.asset_id ? { asset_id: r.asset_id } : {}),
        ...(typeof r.asset_type === 'string' && r.asset_type ? { asset_type: r.asset_type.slice(0, 60) } : {}),
        ...(typeof r.summary === 'string' && r.summary ? { summary: r.summary.slice(0, 400) } : {}),
      }))
      .slice(0, 20);
    if (refs.length) out.task_references = refs;
  }
  const syncRev = Number(raw[RECORD_SYNC_REV_FIELD]) || 0;
  if (Number.isFinite(syncRev) && syncRev > 0) out._sync_rev = Math.floor(syncRev);
  if (typeof raw[RECORD_SYNC_DEVICE_FIELD] === 'string' && raw[RECORD_SYNC_DEVICE_FIELD]) {
    out._sync_device_id = raw[RECORD_SYNC_DEVICE_FIELD];
  }
  if (typeof raw._cogseed_result_generation === 'string'
    && /^cogseed-generation-[A-Za-z0-9_-]+$/.test(raw._cogseed_result_generation)) {
    out._cogseed_result_generation = raw._cogseed_result_generation;
  }
  return out;
}

function _normaliseAgentIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of raw) {
    const id = typeof value === 'string' ? value : '';
    if (!safeId(id) || id === 'commander' || id === 'user' || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function _hasFreshParticipantSummary(c: Conversation): boolean {
  if (!Array.isArray(c.agent_ids) || typeof c.commander_in_chat !== 'boolean') return false;
  if (!c.participant_summary_updated_at || c.participant_summary_updated_at !== c.updated_at) return false;
  return !c.agent_id || c.agent_ids.includes(c.agent_id);
}

// 空间可用智能体：会话参与智能体单一事实源。
// 汇总语义与 listConversations 完全一致：kind==='agent' 去重（同一 Agent 多次调用
// 只计 1 个；角色/Skill/工具不计入）+ 起始 agent_id 兜底 + commander 独立布尔。
// 数据源 = members.json（运行协作区域 /api/conversations/:cid/members 同一份文件），
// 保证会话行、会话页与运行协作区域的数量和名单一致。
// 不落盘（磁盘索引回写由 listConversations 统一路径负责，避免以空间子集重写全局索引）；
// 进程内 60s 缓存仅在 bus 空闲时生效——运行中不缓存，与运行协作区域保持同步。
interface ParticipantSummary { agentIds: string[]; commanderInChat: boolean; }
const _convSummaryCache = new Map<string, { at: number; summary: ParticipantSummary }>();
const _convSummaryTtlMs = 60_000;

async function _resolveParticipantSummary(
  userId: string,
  c: Conversation,
  opts?: { liveMembersOnly?: boolean },
): Promise<ParticipantSummary> {
  // liveMembersOnly：空间任务行路径——空间索引行由创建/绑定时刻写入，bus 不增量维护，
  // 行内"新鲜"摘要可能是创建时的旧快照（真实 bug：空间详情 1 个 vs 会话页 2 个）。
  // 该路径永远以 members.json（运行协作区域数据源）为准，不做行内摘要短路。
  if (!opts?.liveMembersOnly && _hasFreshParticipantSummary(c)) {
    return { agentIds: _normaliseAgentIds(c.agent_ids), commanderInChat: c.commander_in_chat === true };
  }
  const cacheKey = `${userId}:${c.conversation_id}`;
  // 运行中的会话（bus 忙）不走缓存：members.json 随 turn 更新，需与运行协作区域同步
  const bus = require('./group_chat/bus') as typeof import('./group_chat/bus');
  if (bus.isQuiescent(userId, c.conversation_id)) {
    const cached = _convSummaryCache.get(cacheKey);
    if (cached && Date.now() - cached.at < _convSummaryTtlMs) return cached.summary;
  }
  const membersRes = await readMembers(userId, c.conversation_id, c.project_id ?? null).catch(() => null);
  // 指挥官在场：优先用 members.json 的 commander_spoken 标志（消息落盘时
  // 由 bus.appendMain 顺手写入）。无标志的老数据懒补记：扫一次 jsonl，
  // 命中即回写标志 —— 此后只读 members.json 小文件。指挥官从未发言的
  // 会话 jsonl 极小（或不存在），扫描成本可忽略；真正长且费的是指挥官
  // 已发言的会话，它们都被标志覆盖，不再进扫描分支。
  let commanderInChat = membersRes?.commander_spoken === true;
  if (!commanderInChat) {
    const file = conversationMessageReadFile(userId, c.conversation_id, c.project_id ?? null);
    if (fs.existsSync(file)) {
      try {
        const text = await fsp.readFile(file, 'utf8');
        if (/"from"\s*:\s*"commander"/.test(text)) {
          commanderInChat = true;
          try {
            const { markCommanderSpoken } = await import('./group_chat/state');
            await markCommanderSpoken(userId, c.conversation_id, c.project_id ?? null);
          } catch { /* 补记失败不阻断展示 */ }
        }
      } catch { /* 扫描失败按 false 处理 */ }
    }
  }
  let agentIds: string[] = [];
  if (membersRes) {
    const seen = new Set<string>();
    for (const a of membersRes.actors) {
      if (a && a.kind === 'agent' && a.id && !seen.has(a.id)) {
        seen.add(a.id);
        agentIds.push(a.id);
      }
    }
    // Union in the starting `agent_id` defensively（新建会话 members 文件未落前）
    if (c.agent_id && !seen.has(c.agent_id)) agentIds.push(c.agent_id);
  } else if (c.agent_id) {
    agentIds = [c.agent_id];
  }
  const summary: ParticipantSummary = { agentIds: _normaliseAgentIds(agentIds), commanderInChat };
  if (bus.isQuiescent(userId, c.conversation_id)) {
    _convSummaryCache.set(cacheKey, { at: Date.now(), summary });
  }
  return summary;
}

function _lastActionMs(c: Conversation | null | undefined): number {
  if (!c) return 0;
  return Math.max(tsMs(c.deleted_at), tsMs(c.updated_at), tsMs(c.created_at));
}

function _recordDeviceFile(userId: string): string {
  // 单一来源：见 util/device_identity.ts —— 模块 A 的设备绑定用同一个文件，
  // 避免出现"两份设备身份"（安全审计 2026-09-21）。
  return deviceIdFile(userId);
}

function _recordDeviceId(userId: string): string {
  return getOrCreateDeviceId(userId);
}

function _stampConversationSync(userId: string, c: Conversation): Conversation {
  return bumpRecordSyncVersion(c, _recordDeviceId(userId)) as Conversation;
}

const CLEARABLE_CONVERSATION_FIELDS = [
  'project_id',
  'space_id',
  'origin_auto_task_id',
  'pinned_at',
  'pin_state_updated_at',
  'title_manually_set',
  'deleted_at',
  '_cogseed_result_generation',
] as const satisfies readonly (keyof Conversation)[];

function hasOwn(obj: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function _mergeWithWinningConversationFields(
  loser: Conversation,
  winner: Conversation,
  clearMissingWinnerFields = false,
): Conversation {
  const out = { ...loser, ...winner };
  if (clearMissingWinnerFields) {
    for (const field of CLEARABLE_CONVERSATION_FIELDS) {
      if (!hasOwn(winner, field)) delete (out as any)[field];
    }
  }
  return out;
}

function _mergeWithWinningMetaFields(indexRow: Conversation, metaRow: Conversation): Conversation {
  const out = { ...indexRow, ...metaRow };
  const metaPinClock = tsMs(metaRow.pin_state_updated_at);
  const indexPinClock = tsMs(indexRow.pin_state_updated_at);
  if (metaPinClock && metaPinClock >= indexPinClock && !hasOwn(metaRow, 'pinned_at')) {
    delete out.pinned_at;
  }
  return out;
}

function _mergeConversationRecord(indexRow: Conversation | undefined, metaRow: Conversation): Conversation {
  if (!indexRow) return metaRow;
  const indexMs = _lastActionMs(indexRow);
  const metaMs = _lastActionMs(metaRow);
  if (metaMs > indexMs) return _mergeWithWinningMetaFields(indexRow, metaRow);
  if (indexMs > metaMs) return _mergeWithWinningConversationFields(metaRow, indexRow, true);
  if (isDeletedConversation(indexRow) && !isDeletedConversation(metaRow)) {
    return _mergeWithWinningConversationFields(metaRow, indexRow, true);
  }
  // When sync pulls a newer `_index.json` before the matching per-cid
  // `meta.json`, timestamps can tie because pin/unpin intentionally does not
  // bump `updated_at`. In that case the sync-stamped index row is the better
  // authority; otherwise stale meta can resurrect an old `pinned_at`.
  if (recordSyncRev(indexRow) > 0) {
    return _mergeWithWinningConversationFields(metaRow, indexRow, true);
  }
  return _mergeWithWinningMetaFields(indexRow, metaRow);
}

async function _readConversationIndexRoot(
  userId: string,
  projectId?: string | null,
  sourceProof?: ReadInputProof,
): Promise<Conversation[]> {
  // Source reads must not reach ensureUserDir(), even for a missing root.
  const indexFile = sourceProof
    ? (projectId ? projectChatIndexFile(userId, projectId) : path.join(userChatsDir(userId), conversationIndexName()))
    : conversationIndexFile(userId, projectId);
  sourceProof?.file(indexFile);
  const data = sourceProof ? await conversationJsonStrictOptional(indexFile) : await readJson(indexFile);
  return _conversationIndexRows(data, projectId, !!sourceProof);
}

function _conversationIndexRows(
  data: unknown, projectId: string | null | undefined, strict: boolean, cid?: string,
): Conversation[] {
  const items = Array.isArray(data) ? data
    : data && typeof data === 'object' && 'items' in data && Array.isArray(data.items) ? data.items : null;
  if (strict && data !== undefined && items === null) {
    throw new Error('invalid conversation source index');
  }
  const rows: Conversation[] = [];
  for (const raw of items ?? []) {
    if (cid && raw?.conversation_id !== cid && typeof raw?.conversation_id === 'string'
      && safeId(raw.conversation_id)) continue;
    const row = strict ? conversationReferenceRowStrict(raw) : _normaliseConversation(raw);
    if (!row) continue;
    if (projectId && !row.project_id) row.project_id = projectId;
    rows.push(row);
  }
  return rows;
}

async function _readIndexConversations(userId: string, sourceProof?: ReadInputProof): Promise<Conversation[]> {
  const readRoots = async () => {
    const roots = conversationRoots(userId, sourceProof && { proof: sourceProof });
    const rowsByRoot: Conversation[][] = roots.map(() => []);
    await _runBounded(
      roots.map((root, index) => ({ root, index })),
      8,
      async ({ root, index }) => {
        rowsByRoot[index] = await _readConversationIndexRoot(userId, root.projectId, sourceProof);
      },
    );
    return rowsByRoot.flat();
  };
  // Operation-local proof means a fresh compact read. Do not consume/populate
  // the UI cache or join an unrelated in-flight enrichment/backfill read.
  if (sourceProof) return readRoots();
  const cached = _conversationIndexCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) return _cloneConversationList(cached.items);
  const existing = _conversationIndexInFlight.get(userId);
  if (existing) return _cloneConversationList(await existing);

  const generation = _conversationIndexGeneration.get(userId) || 0;
  const run = readRoots();
  _conversationIndexInFlight.set(userId, run);
  try {
    const items = await run;
    if ((_conversationIndexGeneration.get(userId) || 0) === generation) {
      _conversationIndexCache.set(userId, {
        expiresAt: Date.now() + CONVERSATION_INDEX_CACHE_TTL_MS,
        items: _cloneConversationList(items),
      });
    }
    return _cloneConversationList(items);
  } finally {
    if (_conversationIndexInFlight.get(userId) === run) {
      _conversationIndexInFlight.delete(userId);
    }
  }
}

/** Compact project counts derived from the same parsed index snapshot the
 * Stage B conversation list consumes. Stage A can call this first without
 * causing every project `_index.json` to be reopened moments later. */
export async function getProjectConversationCounts(userId: string): Promise<Map<string, number>> {
  const liveByProject = new Map<string, Map<string, boolean>>();
  for (const row of await _readIndexConversations(userId)) {
    const pid = typeof row.project_id === 'string' && safeId(row.project_id)
      ? row.project_id : '';
    if (!pid) continue;
    let liveByCid = liveByProject.get(pid);
    if (!liveByCid) {
      liveByCid = new Map();
      liveByProject.set(pid, liveByCid);
    }
    liveByCid.set(row.conversation_id, !isDeletedConversation(row));
  }
  const counts = new Map<string, number>();
  for (const [pid, liveByCid] of liveByProject) {
    let count = 0;
    for (const live of liveByCid.values()) if (live) count += 1;
    counts.set(pid, count);
  }
  return counts;
}

/** Compact maintenance reader for session ownership. It opens only aggregate
 * conversation indexes and skips runtime/member/history enrichment. */
export async function listActiveConversationIds(userId: string): Promise<string[]> {
  const ids = new Set<string>();
  for (const row of await _readIndexConversations(userId)) {
    if (!isDeletedConversation(row) && safeId(row.conversation_id)) ids.add(row.conversation_id);
  }
  return Array.from(ids);
}

export interface ConversationDisplayRow {
  conversation_id: string;
  title: string;
  project_id: string;
  space_id: string;
}

/** Compact search/display catalog. Reuses the central parsed index snapshot
 * and deliberately excludes runtime, participants, history, and metadata. */
export async function listConversationDisplayRows(userId: string): Promise<ConversationDisplayRow[]> {
  const { items } = _mergeNormalizedConversationRows(await _readIndexConversations(userId));
  return items
    .filter((row) => !isDeletedConversation(row))
    .map((row) => ({
      conversation_id: row.conversation_id,
      title: row.title || '',
      project_id: typeof row.project_id === 'string' ? row.project_id : '',
      space_id: typeof row.space_id === 'string' ? row.space_id : '',
    }));
}

/** Read-only usage evidence for the assistant shelf. Installation and group
 * membership are not use. Never read messages or backfill/rebind conversations. */
export async function listUsedAssistantIds(userId: string): Promise<string[]> {
  const { items } = _mergeNormalizedConversationRows(await _readIndexConversations(userId));
  const ids = new Set<string>();
  for (const row of items) {
    if (isDeletedConversation(row)) continue;
    if (safeId(row.personal_bot_agent_id)) ids.add(row.personal_bot_agent_id!);
    else if (safeId(row.agent_id)) ids.add(row.agent_id);
  }
  return [...ids];
}

export interface A2AConversationDirectoryRow {
  conversation_id: string;
  title: string;
  project_id?: string;
  updated_at: string;
  a2a?: Readonly<{
    inbound?: true;
    outgoing?: true;
    peer_user_id: string;
    state: A2AConversationState;
  }>;
}

/** Compact A2A directory source. Reads only aggregate indexes and leaves
 * runtime, participant, metadata, and message enrichment to bounded callers. */
export async function listA2AConversationDirectoryRows(
  userId: string,
): Promise<A2AConversationDirectoryRow[]> {
  const { items } = _mergeNormalizedConversationRows(await _readIndexConversations(userId));
  return items
    .filter((row) => !isDeletedConversation(row) && !!row.a2a)
    .map((row) => {
      const activityMs = _conversationActivityMs(row);
      const marker = row.a2a!;
      return {
        conversation_id: row.conversation_id,
        title: row.title || '',
        ...(row.project_id ? { project_id: row.project_id } : {}),
        updated_at: activityMs ? new Date(activityMs).toISOString() : row.updated_at,
        a2a: {
          ...(marker.inbound === true ? { inbound: true as const } : {}),
          ...(marker.outgoing === true ? { outgoing: true as const } : {}),
          peer_user_id: marker.peer_user_id,
          state: marker.state,
        },
      };
    });
}

async function _readConversationMetas(
  userId: string,
  authoritativeIndexCids: ReadonlySet<string>,
  signal?: AbortSignal,
  sourceProof?: ReadInputProof,
): Promise<Conversation[]> {
  const out: Conversation[] = [];
  await Promise.all(conversationRoots(userId, sourceProof && { proof: sourceProof }).map(async (root) => {
    if (signal?.aborted) return;
    sourceProof?.directory(root.dir);
    let entries: fs.Dirent[] = [];
    try { entries = await fsp.readdir(root.dir, { withFileTypes: true }); }
    catch (error) {
      if (sourceProof && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return;
    }
    await _runBounded(entries, 32, async (entry) => {
      if (!entry.isDirectory() || entry.name.startsWith('.') || !isConversationMetaDirName(entry.name)) return;
      // Current writers persist the complete record to the aggregate index
      // and stamp it with a record-level sync revision. Its duplicate
      // meta.json is a recovery copy, not a routine list dependency. Legacy
      // rows (no revision) and cids absent from the index still take the
      // compatibility path below.
      if (authoritativeIndexCids.has(entry.name)) return;
      const file = path.join(root.dir, entry.name, conversationMetaName());
      try {
        sourceProof?.file(file);
        const raw = sourceProof ? await conversationJsonStrictOptional(file) : JSON.parse(await fsp.readFile(file, 'utf8'));
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
        const hasMetaShape = typeof raw.conversation_id === 'string'
          || typeof raw.title === 'string'
          || typeof raw.created_at === 'string'
          || typeof raw.updated_at === 'string';
        if (!hasMetaShape) return;
        const row = sourceProof ? conversationReferenceRowStrict(raw, entry.name) : _normaliseConversation(raw, entry.name);
        if (row) {
          if (root.projectId && !row.project_id) row.project_id = root.projectId;
          out.push(row);
        }
      } catch (error) {
        if (sourceProof) throw error;
        // UI compatibility continues to ignore malformed recovery metadata.
      }
    }, signal);
  }));
  return out;
}

/** Read recovery metadata only for revisionless rows already present in an
 * aggregate index. This preserves legacy timestamp merging without listing
 * every conversation directory on the routine startup path. Discovery of
 * metadata that is missing from all indexes remains an explicit repair job. */
async function _readKnownConversationMetas(
  userId: string,
  indexRows: readonly Conversation[],
): Promise<Conversation[]> {
  const out: Conversation[] = [];
  const legacyRows = indexRows.filter((row) => recordSyncRev(row) <= 0 && safeId(row.conversation_id));
  await _runBounded(legacyRows, 32, async (row) => {
    const root = row.project_id ? projectChatsDir(userId, row.project_id) : userChatsDir(userId);
    const file = path.join(root, row.conversation_id, conversationMetaName());
    try {
      const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const metaRow = _normaliseConversation(raw, row.conversation_id);
      if (!metaRow) return;
      if (row.project_id && !metaRow.project_id) metaRow.project_id = row.project_id;
      out.push(metaRow);
    } catch { /* missing/malformed recovery copy is non-authoritative */ }
  });
  return out;
}

interface ReadRawConversationOptions {
  /** Enumerate conversation directories to discover recovery rows absent
   * from aggregate indexes. Expensive; routine startup deliberately opts out. */
  discoverUnindexedMetas?: boolean;
  signal?: AbortSignal;
}

async function _mergeConversationIndexRows(
  userId: string,
  indexRows: Conversation[],
  discoverUnindexedMetas: boolean,
  signal?: AbortSignal,
): Promise<Conversation[]> {
  const { items: out, positions } = _mergeNormalizedConversationRows(indexRows);
  const authoritativeIndexCids = new Set(
    out.filter((row) => recordSyncRev(row) > 0).map((row) => row.conversation_id),
  );
  const metaRows = discoverUnindexedMetas
    ? await _readConversationMetas(userId, authoritativeIndexCids, signal)
    : await _readKnownConversationMetas(userId, out);
  for (const metaRow of metaRows) {
    const pos = positions.get(metaRow.conversation_id);
    if (pos === undefined) {
      positions.set(metaRow.conversation_id, out.length);
      out.push(metaRow);
    } else {
      out[pos] = _mergeConversationRecord(out[pos], metaRow);
    }
  }
  return out;
}

/** Merge duplicate normalized index rows without opening recovery metadata. */
function _mergeNormalizedConversationRows(
  indexRows: readonly Conversation[],
): { items: Conversation[]; positions: Map<string, number> } {
  const out: Conversation[] = [];
  const positions = new Map<string, number>();
  for (const row of indexRows) {
    const pos = positions.get(row.conversation_id);
    if (pos === undefined) {
      positions.set(row.conversation_id, out.length);
      out.push(row);
    } else {
      out[pos] = _mergeConversationRecord(out[pos], row);
    }
  }
  return { items: out, positions };
}

async function _readRawConversations(
  userId: string,
  { discoverUnindexedMetas = true, signal }: ReadRawConversationOptions = {},
): Promise<Conversation[]> {
  const indexRows = await _readIndexConversations(userId);
  return _mergeConversationIndexRows(userId, indexRows, discoverUnindexedMetas, signal);
}

/** Read one physical conversation root. A warm startup snapshot can satisfy
 * this without disk I/O; once it expires, project/old-bucket interactions open
 * only their owning compact index instead of reconstructing every root. */
async function _readScopedRawConversations(
  userId: string,
  projectId?: string | null,
): Promise<Conversation[]> {
  const cached = _conversationIndexCache.get(userId);
  const rows = cached && cached.expiresAt > Date.now()
    ? _cloneConversationList(cached.items).filter((row) => (
        projectId ? row.project_id === projectId : !row.project_id
      ))
    : await _readConversationIndexRoot(userId, projectId);
  return _mergeConversationIndexRows(userId, rows, false);
}

/** Resolve one conversation from its physical index root. `projectIdHint` is
 * supplied by the renderer's already-loaded sidebar row: string = project
 * root, null = global root, undefined = no trustworthy hint. Main validates
 * the hint by finding the cid in that root; stale hints fall back to the
 * shared all-root index snapshot so project moves and sync races stay correct.
 * Only the selected row is passed into legacy-meta and runtime enrichment. */
async function _readTargetRawConversation(
  userId: string,
  cid: string,
  projectIdHint?: string | null,
): Promise<Conversation[]> {
  const cached = _conversationIndexCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) {
    const matches = _cloneConversationList(cached.items)
      .filter((row) => row.conversation_id === cid);
    if (projectIdHint === null || (typeof projectIdHint === 'string' && safeId(projectIdHint))) {
      const hintedMatches = matches.filter((row) => (
        projectIdHint === null ? !row.project_id : row.project_id === projectIdHint
      ));
      if (hintedMatches.length) {
        return _mergeConversationIndexRows(userId, hintedMatches, false);
      }
    }
    return _mergeConversationIndexRows(userId, matches, false);
  }

  if (projectIdHint === null || (typeof projectIdHint === 'string' && safeId(projectIdHint))) {
    const hintedRows = (await _readConversationIndexRoot(userId, projectIdHint))
      .filter((row) => row.conversation_id === cid);
    if (hintedRows.length) {
      return _mergeConversationIndexRows(userId, hintedRows, false);
    }
  }

  const matches = (await _readIndexConversations(userId))
    .filter((row) => row.conversation_id === cid);
  if (matches.length) return _mergeConversationIndexRows(userId, matches, false);

  // Space-owned conversations live in `cloud/spaces/<sid>/chats/_index.json`
  // and are not part of the legacy global/project roots. Resolve them here so
  // callers such as the group-chat CLI cwd selector can still recover the
  // immutable `space_id` from a conversation id.
  try {
    const entries = await fsp.readdir(userSpacesDir(userId), { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const sid = entry.name.slice(0, -'.json'.length);
      if (!safeId(sid)) continue;
      const raw = await readJson(spaceChatIndexFile(userId, sid));
      const rows = Array.isArray(raw) ? raw : raw && Array.isArray(raw.items) ? raw.items : [];
      const found = rows
        .map((row: unknown) => _normaliseConversation(row))
        .find((row): row is Conversation => !!row && row.conversation_id === cid);
      if (found) {
        if (!found.space_id) found.space_id = sid;
        return _mergeConversationIndexRows(userId, [found], false);
      }
    }
  } catch {
    // A missing/unreadable space index is equivalent to a missing conversation.
  }
  return [];
}

async function _writeJsonIfChanged(file: string, data: unknown, isCurrent?: () => boolean): Promise<void> {
  const next = JSON.stringify(data, null, 2);
  try {
    const cur = await fsp.readFile(file, 'utf8');
    if (cur === next) return;
  } catch { /* missing or unreadable => write */ }
  await writeJson(file, data, isCurrent);
}

async function _saveConversationMetas(
  userId: string,
  items: Conversation[],
  changedCids?: ReadonlySet<string>,
): Promise<void> {
  const selected = changedCids
    ? items.filter((c) => changedCids.has(c.conversation_id))
    : items;
  await _runBounded(selected, 32, async (c) => {
    if (!safeId(c.conversation_id)) return;
    const file = conversationMetaFile(userId, c.conversation_id, c.project_id);
    if (isDeletedConversation(c)) {
      try { await fsp.unlink(file); } catch { /* missing is fine */ }
      return;
    }
    await _writeJsonIfChanged(file, _cleanConversationMeta(c));
  });
}

async function _removeConversationMeta(userId: string, cid: string): Promise<void> {
  if (!safeId(cid)) return;
  for (const root of conversationRoots(userId)) {
    try { await fsp.unlink(path.join(root.dir, cid, conversationMetaName())); } catch { /* ignore */ }
  }
}

function _notifyChatIndexDirty(projectId?: string | null): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const sync = null as { markDirty?: (domain: string, relPath: string) => void };
    sync?.markDirty?.('chats', `cloud/chats/${conversationIndexName()}`);
  } catch { /* features/sync stripped */ }
}

function _messageText(raw: any): string {
  if (!raw || typeof raw !== 'object') return '';
  if (typeof raw.text === 'string') return raw.text;
  if (typeof raw.content === 'string') return raw.content;
  if (Array.isArray(raw.content)) {
    return raw.content
      .map((part: any) => (typeof part === 'string'
        ? part
        : (part && typeof part.text === 'string' ? part.text : '')))
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

function _normaliseMessageTs(raw: any): string | null {
  const ts = typeof raw?.ts === 'string' ? raw.ts : (typeof raw?.created_at === 'string' ? raw.created_at : '');
  if (!ts) return null;
  const ms = new Date(ts).getTime();
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

const REPAIR_SEED_MAX_LINES = 200;

async function _readConversationSeed(
  file: string,
  signal?: AbortSignal,
): Promise<{ title: string; createdAt: string | null; updatedAt: string | null } | null> {
  let firstUserText = '';
  let createdMs = 0;
  let stream: fs.ReadStream | null = null;
  let lines: readline.Interface | null = null;
  try {
    stream = fs.createReadStream(file, { encoding: 'utf8', signal });
    lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let inspected = 0;
    for await (const line of lines) {
      if (signal?.aborted) return null;
      inspected += 1;
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg: any;
      try { msg = JSON.parse(trimmed); } catch { continue; }
      const iso = _normaliseMessageTs(msg);
      if (iso) {
        const ms = new Date(iso).getTime();
        if (!createdMs || ms < createdMs) createdMs = ms;
      }
      const from = typeof msg?.from === 'string' ? msg.from : (typeof msg?.role === 'string' ? msg.role : '');
      if (!firstUserText && from === 'user') {
        firstUserText = _messageText(msg).trim();
      }
      if (firstUserText || inspected >= REPAIR_SEED_MAX_LINES) break;
    }
  } catch (err) {
    if (signal?.aborted || (err as NodeJS.ErrnoException).name === 'AbortError') return null;
    // Fall back to stat/default title for unreadable recovery candidates.
  } finally {
    lines?.close();
    stream?.destroy();
  }
  return {
    title: firstUserText ? autoTitle(firstUserText) : t('chat.default_title'),
    createdAt: createdMs ? new Date(createdMs).toISOString() : null,
    // File mtime is the bounded recovery source for latest activity; scanning
    // an entire multi-year JSONL only to rediscover its tail is not justified.
    updatedAt: null,
  };
}

interface ConversationRepairRun {
  items: Conversation[];
  cancelled: boolean;
}

function _repairIndexTails(): Map<string, Promise<ConversationRepairRun>> {
  const g = globalThis as typeof globalThis & { __cogseedChatRepairIndexTails?: Map<string, Promise<ConversationRepairRun>> };
  if (!g.__cogseedChatRepairIndexTails) g.__cogseedChatRepairIndexTails = new Map();
  return g.__cogseedChatRepairIndexTails;
}

function _conversationWriteTails(): Map<string, Promise<void>> {
  const g = globalThis as typeof globalThis & { __cogseedChatWriteTails?: Map<string, Promise<void>> };
  if (!g.__cogseedChatWriteTails) g.__cogseedChatWriteTails = new Map();
  return g.__cogseedChatWriteTails;
}

async function _withConversationWrite<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const tails = _conversationWriteTails();
  const previous = tails.get(userId) || Promise.resolve();
  const result = previous.catch(() => undefined).then(fn);
  const tail = result.then(() => undefined, () => undefined);
  tails.set(userId, tail);
  try {
    return await result;
  } finally {
    if (tails.get(userId) === tail) tails.delete(userId);
  }
}

/** Keep a bounded source read + local commit consistent with the real chat
 * writers. Deletion's existing side-effect lease is registered BEFORE entering
 * the metadata queue: deletion waits for effects before prepare/purge and thus
 * cannot hold that queue while waiting for us. No operation mutex is acquired.
 *
 * Order: deletion leases -> metadata queue -> sorted JSONL line mutexes.
 * A2A writers already use queue -> line; group tombstones/append release the
 * line mutex before metadata effects. Read callbacks must not enqueue chat
 * mutations or execute model work. Both canonical and legacy read paths are
 * fenced so promotion cannot bypass the message owner.
 */
export async function withConversationSourceConsistency<T>(
  userId: string,
  conversationIds: readonly string[],
  work: () => Promise<T>,
): Promise<T> {
  const ids = [...new Set(conversationIds)].sort();
  if (!ids.length || ids.some(cid => !safeId(cid))) throw new Error('invalid source conversation ids');
  const { withCogSeedConversationProjectionEffect } = await import('./cogseed_backend/conversation-operation-guard');
  const queued = () => _withConversationWrite(userId, async () => {
    // Discard any cached list/index snapshot that raced an earlier writer.
    // getConversation's targeted uncached read disables backfill persistence,
    // so it does not recursively enter this non-reentrant queue.
    _invalidateConversationListCache(userId);
    const files = [...new Set(ids.flatMap(cid => [
      conversationMessageFile(userId, cid), conversationMessageReadFile(userId, cid),
    ]))].sort();
    const locked = (index: number): Promise<T> => index === files.length ? work()
      : withJsonlLineLock(files[index], () => locked(index + 1));
    try { return await locked(0); }
    finally { _invalidateConversationListCache(userId); }
  });
  const leased = (index: number): Promise<T> => index === ids.length ? queued()
    : withCogSeedConversationProjectionEffect(userId, ids[index], () => leased(index + 1));
  return leased(0);
}

async function _repairConversationIndexFromDiskUnlocked(
  userId: string,
  items: Conversation[],
  discoveredMetaRows = 0,
  signal?: AbortSignal,
): Promise<ConversationRepairRun> {
  if (signal?.aborted) return { items, cancelled: true };
  const existing = new Set(items.map((c) => c.conversation_id).filter(Boolean));
  const recovered: Conversation[] = [];
  let resurrected = 0;
  for (let index = 0; index < items.length; index++) {
    if (index > 0 && index % 100 === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const c = items[index];
    if (!isDeletedConversation(c) || !safeId(c.conversation_id)) continue;
    const file = conversationMessageReadFile(userId, c.conversation_id, c.project_id ?? null);
    let st: fs.Stats | null = null;
    try { st = await fsp.stat(file); } catch {
      await _removeConversationMeta(userId, c.conversation_id);
      continue;
    }
    if (!st.isFile()) {
      await _removeConversationMeta(userId, c.conversation_id);
      continue;
    }
    const deletedMs = tsMs(c.deleted_at);
    if (!deletedMs || st.mtimeMs <= deletedMs) {
      await _removeConversationMeta(userId, c.conversation_id);
      if (isExpiredIsoTombstone(c.deleted_at)) {
        try { await fsp.unlink(file); } catch { /* ignore */ }
        invalidateLineCount(file);
      }
      continue;
    }
    delete c.deleted_at;
    const restoredAt = new Date(Number.isFinite(st.mtimeMs) ? st.mtimeMs : Date.now()).toISOString();
    if (tsMs(c.updated_at) < tsMs(restoredAt)) c.updated_at = restoredAt;
    _stampConversationSync(userId, c);
    resurrected += 1;
  }
  const compacted = pruneExpiredDeletedRecords(items) as Conversation[];
  const expiredTombstoneCount = items.length - compacted.length;
  items = compacted;

  const finish = async (cancelled: boolean, includeRecovered: boolean): Promise<ConversationRepairRun> => {
    const acceptedRecovered = includeRecovered ? recovered : [];
    if (!acceptedRecovered.length && !resurrected && !expiredTombstoneCount && !discoveredMetaRows) {
      return { items, cancelled };
    }
    const repaired = [...items, ...acceptedRecovered];
    // Once a repair commit begins it runs to completion. Stopping between
    // physical root writes could leave project/global indexes inconsistent.
    await saveConversations(userId, repaired);
    _notifyChatIndexDirty();
    try {
      createLogger('chats').info(
        `repaired conversation index user=${userId} recovered=${acceptedRecovered.length} recovered_meta=${discoveredMetaRows} resurrected=${resurrected} pruned_tombstones=${expiredTombstoneCount} cancelled=${cancelled}`,
      );
    } catch { /* early circular init */ }
    return { items: repaired, cancelled };
  };

  if (signal?.aborted) return finish(true, false);
  for (const root of conversationRoots(userId)) {
    if (signal?.aborted) return finish(true, false);
    let entries: fs.Dirent[] = [];
    try {
      entries = await fsp.readdir(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (let index = 0; index < entries.length; index++) {
      if (index > 0 && index % 100 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (signal?.aborted) return finish(true, false);
      }
      const e = entries[index];
      if (!e.isFile() || !e.name.endsWith('.jsonl') || e.name.startsWith('.')) continue;
      const cid = e.name.slice(0, -'.jsonl'.length);
      if (!safeId(cid) || existing.has(cid)) continue;
      const file = path.join(root.dir, e.name);
      let st: fs.Stats | null = null;
      try { st = await fsp.stat(file); } catch { continue; }
      if (!st.isFile()) continue;
      const seed = await _readConversationSeed(file, signal);
      if (!seed && signal?.aborted) return finish(true, false);
      const fallbackTs = new Date(Number.isFinite(st.mtimeMs) ? st.mtimeMs : Date.now()).toISOString();
      const createdAt = seed?.createdAt || fallbackTs;
      const updatedAt = seed?.updatedAt || fallbackTs;
      recovered.push(_stampConversationSync(userId, {
        conversation_id: cid,
        title: seed?.title || t('chat.default_title'),
        kind: 'normal',
        agent_id: '',
        skill_id: '',
        session_id: buildConversationSessionId(cid),
        ...(root.projectId ? { project_id: root.projectId } : {}),
        created_at: createdAt,
        updated_at: updatedAt,
      }));
      existing.add(cid);
    }
  }
  return finish(false, true);
}

async function _repairConversationIndexFromDisk(
  userId: string,
  signal?: AbortSignal,
): Promise<ConversationRepairRun> {
  const tails = _repairIndexTails();
  const prev = tails.get(userId) || Promise.resolve({ items: [], cancelled: false });
  const next = prev.catch(() => ({ items: [], cancelled: false })).then(async () => {
    const indexed = await _readIndexConversations(userId);
    if (signal?.aborted) return { items: indexed, cancelled: true };
    const indexedCids = new Set(indexed.map((row) => row.conversation_id));
    const latest = await _readRawConversations(userId, { signal });
    if (signal?.aborted) return { items: indexed, cancelled: true };
    const discoveredMetaRows = latest.reduce(
      (count, row) => count + (indexedCids.has(row.conversation_id) ? 0 : 1),
      0,
    );
    return _repairConversationIndexFromDiskUnlocked(userId, latest, discoveredMetaRows, signal);
  });
  tails.set(userId, next);
  try {
    return await next;
  } finally {
    if (tails.get(userId) === next) tails.delete(userId);
  }
}

/** Full recovery hook for maintenance / explicit repair. Unlike the routine
 * sidebar list, this enumerates metadata directories and JSONLs so files
 * dropped in out-of-band are promoted back into aggregate indexes. */
export async function repairConversationIndex(
  userId: string,
  signal?: AbortSignal,
): Promise<{ conversations: number; cancelled?: boolean }> {
  const run = await _repairConversationIndexFromDisk(userId, signal);
  _invalidateConversationListCache(userId);
  return {
    conversations: run.items.filter((c) => !isDeletedConversation(c)).length,
    ...(run.cancelled ? { cancelled: true } : {}),
  };
}

// Covers the complete renderer Stage A → Stage B handoff even on a slow disk.
// Normal writes and sync pulls invalidate eagerly, so this is not a freshness
// delay for supported mutation paths.
const CONVERSATION_INDEX_CACHE_TTL_MS = 10_000;
const _conversationIndexCache = new Map<string, { expiresAt: number; items: Conversation[] }>();
const _conversationIndexInFlight = new Map<string, Promise<Conversation[]>>();
const _conversationIndexGeneration = new Map<string, number>();

function _invalidateConversationIndexCache(userId: string): void {
  _conversationIndexCache.delete(userId);
  _conversationIndexInFlight.delete(userId);
  _conversationIndexGeneration.set(userId, (_conversationIndexGeneration.get(userId) || 0) + 1);
  search.invalidateChatDisplayCatalog(userId);
}

const CONVERSATION_LIST_CACHE_TTL_MS = 2_000;
const _conversationListCache = new Map<string, { expiresAt: number; items: Conversation[] }>();
const _conversationListInFlight = new Map<string, Promise<Conversation[]>>();
const _conversationListGeneration = new Map<string, number>();

function _cloneConversationList(items: Conversation[]): Conversation[] {
  return items.map((c) => ({ ...c, ...(c.agent_ids ? { agent_ids: [...c.agent_ids] } : {}) }));
}

function _invalidateConversationListCache(userId: string): void {
  _invalidateConversationIndexCache(userId);
  _conversationListCache.delete(userId);
  _conversationListInFlight.delete(userId);
  _conversationListGeneration.set(userId, (_conversationListGeneration.get(userId) || 0) + 1);
}

/** Sync pulls bypass normal conversation writers, so their data-changed hook
 * uses this public invalidation before the renderer asks for fresh rows. */
export function invalidateConversationCaches(userId: string): void {
  _invalidateConversationListCache(userId);
}

async function _listConversationsUncached(
  userId: string,
  shouldPersistBackfill: () => boolean,
  selectItems?: (items: Conversation[]) => Conversation[],
  readRawItems: () => Promise<Conversation[]> = () => (
    _readRawConversations(userId, { discoverUnindexedMetas: false })
  ),
): Promise<Conversation[]> {
  // First paint trusts aggregate indexes and directly opens recovery metadata
  // only for revisionless legacy rows. Directory/JSONL discovery is deferred
  // to `repairConversationIndex` outside the startup interaction window.
  const rawItems = (await readRawItems())
    .filter((c) => !isDeletedConversation(c));
  const items = selectItems ? selectItems(rawItems) : rawItems;
  if (!items.length) return items;
  // Derive `processing` from each cid's state.json AND the bus's in-memory
  // quiescence. Two cases mean "renderer should keep watching":
  //   1. state.status === 'running' — the obvious one
  //   2. bus is mid-flush — e.g. user clicked abort while a tool was in
  //      flight; state.json flips to 'aborted' immediately but the worker's
  //      runTurn still has to unwind (await tool finish → outcome → enqueue
  //      the "(stopped)" + processItems message). On-disk status looks
  //      terminal but jsonl is still growing. If the renderer reloads in
  //      this window (Cmd+R right after stop) and we say processing=false,
  //      it stops polling and never picks up the late abort message — user
  //      sees only their own msg, "everything I watched stream is gone".
  // Parallelize the remaining per-conversation enrichment. Current records
  // carry a participant summary, so they need at most the recent state read;
  // legacy records additionally read members.json + <cid>.jsonl once and
  // backfill the summary. The bus module is loaded once outside the map so
  // we don't re-enter the module cache N times.
  //
  // CJS require (not dynamic `import()`) so bus.ts resolves through the
  // same module cache as the static-import chain. Node's dynamic `import()`
  // is always ESM, which would load bus.ts as a SECOND module instance with
  // its own _cids Map — splitting the bus state into two and silently
  // losing every event that's emitted on the wrong half (see bus.ts comment
  // at planExecutor.bindBusHooks for why ESM-vs-CJS duplication corrupts
  // plan_executor's hooks).
  const bus = require('./group_chat/bus') as typeof import('./group_chat/bus');
  // 15-minute fast-path for the `processing` derivation only: any conv
  // whose last_active_at is older than the renderer's `processingFresh`
  // window (`conversation.js`: 15 * 60 * 1000) CAN'T surface a
  // `processing: true` chip in the UI even if state.json still says
  // `running` (crashed prior session, stuck flag) — the renderer filters
  // it out. So we skip the `readState` IO for stale convs entirely.
  // The in-memory `bus.isQuiescent` Map lookup still applies to ALL
  // convs, including stale ones whose clock skewed past 15min.
  // A fresh participant summary removes members/history IO for all age
  // buckets. Legacy rows still take the compatibility scan once so their
  // sidebar badges remain correct before the summary is persisted.
  const STALE_MS = 15 * 60 * 1000;
  const now = Date.now();
  const summariesToBackfill: Conversation[] = [];
  const out: Conversation[] = await Promise.all(items.map(async (c) => {
    let processing = false;
    let since: string | null = null;
    const summaryFresh = _hasFreshParticipantSummary(c);
    let agentIds: string[] = summaryFresh ? _normaliseAgentIds(c.agent_ids) : [];
    let commanderInChat = summaryFresh ? c.commander_in_chat === true : false;
    const updatedMs = c.updated_at ? new Date(c.updated_at).getTime() : 0;
    const createdMs = c.created_at ? new Date(c.created_at).getTime() : 0;
    const lastActiveMs = Math.max(updatedMs || 0, createdMs || 0);
    const busBusy = !bus.isQuiescent(userId, c.conversation_id);
    const stale = lastActiveMs > 0 && (now - lastActiveMs) > STALE_MS;
    const [stateRes, summaryRes] = await Promise.allSettled([
      stale ? Promise.resolve(null) : readState(userId, c.conversation_id, c.project_id ?? null),
      summaryFresh ? Promise.resolve(null) : _resolveParticipantSummary(userId, c),
    ]);
    if (stale) {
      // Stale: state.json was skipped, only bus quiescence drives processing.
      processing = busBusy;
    } else if (stateRes.status === 'fulfilled' && stateRes.value) {
      const s = stateRes.value;
      processing = s.status === 'running' || busBusy;
      since = processing ? s.last_active_at : null;
    }
    if (!summaryFresh && summaryRes.status === 'fulfilled') {
      agentIds = summaryRes.value.agentIds;
      commanderInChat = summaryRes.value.commanderInChat;
      c.agent_ids = agentIds;
      c.commander_in_chat = commanderInChat;
      c.participant_summary_updated_at = c.updated_at;
      summariesToBackfill.push(c);
    }
    // Last-activity = max(updated_at, created_at). `updated_at` is bumped
    // by `bumpConversationActivity` on every message append (group_chat/
    // bus.ts::appendMain), so it tracks the real per-conversation timeline
    // and survives sync. The _index.json array merge now prefers the
    // record-level `_sync_rev` written by local index mutations, falling
    // back to updated_at only for legacy rows. We deliberately do NOT
    // consult `<cid>.jsonl` mtime: sync rewrites mtime when pulling, and any
    // file-system tool
    // that touches the bytes (backup restore, IDE, tar, manual edit) would
    // falsify the sort.
    //
    // CAREFUL: `nowIso()` returns local-time ISO without `Z` suffix
    // ("2026-05-07T15:00:00") while ISO with `Z` is UTC. Compare on
    // numeric ms and emit a UTC ISO so the downstream sort can
    // string-compare safely across both shapes.
    const lastActiveAt = lastActiveMs ? new Date(lastActiveMs).toISOString() : (c.updated_at || c.created_at || '');
    return {
      ...c,
      processing,
      processing_since: since,
      last_active_at: lastActiveAt,
      agent_ids: _normaliseAgentIds(agentIds),
      commander_in_chat: commanderInChat,
    };
  }));
  if (summariesToBackfill.length && shouldPersistBackfill()) {
    await _withConversationWrite(userId, async () => {
      // Recheck after waiting for the user's write queue. A normal mutation
      // invalidates this list generation before it queues its own write, so
      // an older startup snapshot can never commit after a newer mutation.
      if (!shouldPersistBackfill()) return;
      const deviceId = _recordDeviceId(userId);
      for (const c of summariesToBackfill) bumpRecordSyncVersion(c, deviceId);
      const cleaned = pruneExpiredDeletedRecords(items.map(_cleanConversation)) as Conversation[];
      const writtenRoots = await _writeConversationIndexes(userId, cleaned);
      for (const root of writtenRoots) _notifyChatIndexDirty(root || undefined);
      log.info(`backfilled participant summaries user=${userId} conversations=${summariesToBackfill.length}`);
    });
  }
  out.sort((a, b) => {
    const ap = a.pinned_at || '';
    const bp = b.pinned_at || '';
    if (ap && !bp) return -1;
    if (!ap && bp) return 1;
    if (ap && bp) {
      const pinCmp = bp.localeCompare(ap);
      if (pinCmp) return pinCmp;
    }
    return (b.last_active_at || '').localeCompare(a.last_active_at || '');
  });
  return out;
}

export async function listConversations(userId: string, options?: { persistBackfill?: boolean }): Promise<Conversation[]> {
  // Source readers may already hold the metadata queue. Never join a cached
  // in-flight list that can enqueue backfill onto that same queue.
  if (options?.persistBackfill === false) return _listConversationsUncached(userId, () => false);
  const cached = _conversationListCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) return _cloneConversationList(cached.items);
  const existing = _conversationListInFlight.get(userId);
  if (existing) return _cloneConversationList(await existing);

  const generation = _conversationListGeneration.get(userId) || 0;
  const run = _listConversationsUncached(
    userId,
    () => (_conversationListGeneration.get(userId) || 0) === generation,
  );
  _conversationListInFlight.set(userId, run);
  try {
    const items = await run;
    if ((_conversationListGeneration.get(userId) || 0) === generation) {
      _conversationListCache.set(userId, {
        expiresAt: Date.now() + CONVERSATION_LIST_CACHE_TTL_MS,
        items: _cloneConversationList(items),
      });
    }
    return _cloneConversationList(items);
  } finally {
    if (_conversationListInFlight.get(userId) === run) _conversationListInFlight.delete(userId);
  }
}

/** 空间化重构（删项目层）：查某空间下的会话（空间「任务」tab 数据源）。
 *  直接按 conversation.space_id 匹配——先读空间自有索引（v5 迁移后 / 空间根落点），
 *  再扫全局+项目根兜底双字段兼容期带 space_id 的会话，按 conversation_id 去重
 *  （空间索引优先），过滤墓碑，活动倒序。 */
/** 会话 → 空间 id 解析（带短 TTL 缓存）。供附件/网页产物路径空间化使用：
 *  写路径需要知道会话所属空间才能把文件放进 spaces/<sid>/ 对应目录。 */
const _spaceIdCache = new Map<string, { sid: string | undefined; at: number }>();
const SPACE_ID_CACHE_TTL_MS = 30_000;
export async function conversationSpaceId(uid: string, cid: string): Promise<string | undefined> {
  const key = `${uid}:${cid}`;
  const hit = _spaceIdCache.get(key);
  if (hit && Date.now() - hit.at < SPACE_ID_CACHE_TTL_MS) return hit.sid;
  let sid: string | undefined;
  try {
    const conv = await getConversation(uid, cid);
    sid = conv && typeof (conv as any).space_id === 'string' && (conv as any).space_id
      ? (conv as any).space_id
      : undefined;
  } catch { /* 解析失败按无空间处理 */ }
  _spaceIdCache.set(key, { sid, at: Date.now() });
  return sid;
}

/** 轻量版空间会话列表 —— 仅服务于「最近会话」展示（标题/时间）。
 *  与 listSpaceConversations 同口径合并空间索引 + 全局索引，但跳过
 *  _resolveParticipantSummary：那一步会读每个会话的 members.json 并
 *  把整份 <cid>.jsonl 读进内存做 commander 正则扫描。工作空间中心
 *  （listSpaces）对 N 个空间 × M 个会话调用它，成本会放大成「全部
 *  消息字节总和」，是工作空间首屏卡顿的主因之一。最近会话只用到
 *  convs[0].title / updated_at，不需要智能体名单口径（空间可用智能体 的
 *  名单一致性只作用于空间任务行，仍走完整版路径）。 */
export async function listSpaceConversationsLight(userId: string, spaceId: string): Promise<Conversation[]> {
  if (!safeId(spaceId)) return [];
  const byCid = new Map<string, Conversation>();

  const spaceRaw: any = await readJson(spaceChatIndexFile(userId, spaceId));
  const spaceItems = Array.isArray(spaceRaw)
    ? spaceRaw : (spaceRaw && Array.isArray(spaceRaw.items) ? spaceRaw.items : []);
  for (const raw of spaceItems) {
    const row = _normaliseConversation(raw);
    if (!row) continue;
    if (!row.space_id) row.space_id = spaceId;
    byCid.set(row.conversation_id, row);
  }

  for (const c of await _readIndexConversations(userId)) {
    if (c.space_id !== spaceId) continue;
    if (!byCid.has(c.conversation_id)) byCid.set(c.conversation_id, c);
  }

  return Array.from(byCid.values())
    .filter((c) => !isDeletedConversation(c))
    .sort(_compareConversationIndexRows);
}

export async function listSpaceConversations(userId: string, spaceId: string): Promise<Conversation[]> {
  if (!safeId(spaceId)) return [];
  const startedAt = Date.now();
  // 持久化元数据表路径：全部会话空闲（quiescent）且指纹命中 → 直接返回，
  // 不再逐行读 members.json（空间可用智能体：bus 忙时必须实时，名单随 turn 变）。
  const meta = await import('./workspace_meta');
  const bus = require('./group_chat/bus') as typeof import('./group_chat/bus');
  const tableEntry = await meta.getEntry<Conversation[]>(userId, 'conversations', spaceId);
  if (tableEntry && Array.isArray(tableEntry.data)) {
    let allQuiescent = true;
    for (const c of tableEntry.data) {
      if (!c || !c.conversation_id || !bus.isQuiescent(userId, c.conversation_id)) {
        allQuiescent = false;
        break;
      }
    }
    if (allQuiescent && (await _spaceConversationsStamp(userId, spaceId, tableEntry.data)) === tableEntry.stamp) {
      log.info('listSpaceConversations table hit', { rows: tableEntry.data.length, ms: Date.now() - startedAt });
      return tableEntry.data.map((c) => ({ ...c }));
    }
  }
  const byCid = new Map<string, Conversation>();

  const spaceRaw: any = await readJson(spaceChatIndexFile(userId, spaceId));
  const spaceItems = Array.isArray(spaceRaw)
    ? spaceRaw : (spaceRaw && Array.isArray(spaceRaw.items) ? spaceRaw.items : []);
  for (const raw of spaceItems) {
    const row = _normaliseConversation(raw);
    if (!row) continue;
    if (!row.space_id) row.space_id = spaceId;
    byCid.set(row.conversation_id, row);
  }

  for (const c of await _readIndexConversations(userId)) {
    if (c.space_id !== spaceId) continue;
    if (!byCid.has(c.conversation_id)) byCid.set(c.conversation_id, c);
  }

  const rows = Array.from(byCid.values())
    .filter((c) => !isDeletedConversation(c))
    .sort(_compareConversationIndexRows);

  // 空间可用智能体：空间任务行的智能体数量/名单与运行协作区域同一事实源
  // （members.json 派生，kind==='agent' 去重；liveMembersOnly 跳过行内旧快照）。
  // 只覆盖返回行，不落盘。
  await Promise.all(rows.map(async (c) => {
    const s = await _resolveParticipantSummary(userId, c, { liveMembersOnly: true });
    c.agent_ids = s.agentIds;
    c.commander_in_chat = s.commanderInChat;
  }));
  // 回写持久化元数据表：下次冷启动/跨空间重进直接查表。
  try {
    const meta = await import('./workspace_meta');
    await meta.putEntry(userId, 'conversations', spaceId, await _spaceConversationsStamp(userId, spaceId, rows), rows);
  } catch { /* 表写入失败不阻断 */ }
  // 性能埋点：空间任务列表耗时（诊断用，仅计数/时长）。
  log.info('listSpaceConversations done', { rows: rows.length, ms: Date.now() - startedAt });
  return rows;
}

/** 会话索引文件指纹（全部根）：spaces.list 等工作空间摘要用它做验证。 */
export async function conversationIndexStamp(userId: string): Promise<string> {
  const parts: string[] = [];
  for (const root of conversationRoots(userId)) {
    parts.push(`ci:${root.indexFile}:${await _fileStamp(root.indexFile)}`);
  }
  return parts.join('|');
}

async function _fileStamp(file: string): Promise<string> {
  try {
    const st = await fsp.stat(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

async function _entryStamp(dir: string): Promise<string> {
  try {
    const st = await fsp.stat(dir);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

/** 空间任务列表的验证指纹：空间会话索引 + 全部会话索引根 + 每行 members
 *  文件（名单/commander 标志的真源）。三者任一变化即失配 → 实时重算。 */
async function _spaceConversationsStamp(userId: string, spaceId: string, rows: Conversation[]): Promise<string> {
  const parts: string[] = [
    `si:${await _fileStamp(spaceChatIndexFile(userId, spaceId))}`,
    await conversationIndexStamp(userId),
  ];
  for (const c of rows) {
    if (!c?.conversation_id) continue;
    const layout = conversationLayout(userId, c.conversation_id, c.project_id ?? null);
    parts.push(`m:${c.conversation_id}:${await _fileStamp(layout.membersFile)}`);
  }
  return parts.join('|');
}

export interface StartupConversationList {
  conversations: Conversation[];
  deferred_unprojected: { last30: number; older: number };
  loaded_project_ids: string[];
  project_pagination: Record<string, ConversationPageInfo>;
}

export interface ConversationPageInfo {
  total: number;
  next_offset: number | null;
}

export interface ConversationPage extends ConversationPageInfo {
  conversations: Conversation[];
}

export const CONVERSATION_LIST_PAGE_SIZE = 10;

function _conversationActivityMs(c: Conversation): number {
  return Math.max(tsMs(c.updated_at), tsMs(c.created_at));
}

function _compareConversationIndexRows(a: Conversation, b: Conversation): number {
  const ap = a.pinned_at || '';
  const bp = b.pinned_at || '';
  if (ap && !bp) return -1;
  if (!ap && bp) return 1;
  if (ap && bp) {
    const pinCmp = bp.localeCompare(ap);
    if (pinCmp) return pinCmp;
  }
  const activityCmp = _conversationActivityMs(b) - _conversationActivityMs(a);
  if (activityCmp) return activityCmp;
  return String(a.conversation_id || '').localeCompare(String(b.conversation_id || ''));
}

function _pageOffset(value: unknown): number {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

async function _enrichConversationPage(
  userId: string,
  rows: Conversation[],
  offset: number,
): Promise<ConversationPage> {
  const start = _pageOffset(offset);
  const sorted = rows
    .filter((c) => !isDeletedConversation(c))
    .sort(_compareConversationIndexRows);
  const pageRows = sorted.slice(start, start + CONVERSATION_LIST_PAGE_SIZE);
  const conversations = await _listConversationsUncached(
    userId,
    () => false,
    undefined,
    () => Promise.resolve(pageRows),
  );
  const next = start + pageRows.length;
  return {
    conversations,
    total: sorted.length,
    next_offset: next < sorted.length ? next : null,
  };
}

function _startupOldBucket(c: Conversation, now = new Date()): 'last30' | 'older' | null {
  if (c.pinned_at) return null;
  const activityMs = _conversationActivityMs(c);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const dayMs = 24 * 60 * 60 * 1000;
  if (activityMs >= today.getTime() - 7 * dayMs) return null;
  if (activityMs >= today.getTime() - 30 * dayMs) return 'last30';
  return 'older';
}

/** Startup-only sidebar slice. Aggregate indexes are still the authority, but
 * per-conversation state/member/history enrichment is limited to rows that can
 * actually appear on first paint. Collapsed project rows and old unprojected
 * buckets are fetched through the scoped readers below when opened. */
export async function listStartupConversations(
  userId: string,
  options: { activeConversationId?: string; expandedProjectIds?: string[] } = {},
): Promise<StartupConversationList> {
  const requestedProjects = new Set(
    (options.expandedProjectIds || []).filter((id) => typeof id === 'string' && safeId(id)),
  );
  const activeCid = safeId(options.activeConversationId || '') ? options.activeConversationId! : '';
  const deferred = { last30: 0, older: 0 };
  let loadedProjects: string[] = [];
  const projectPagination: Record<string, ConversationPageInfo> = {};
  const conversations = await _listConversationsUncached(userId, () => false, (all) => {
    const visibleProjects = new Set(requestedProjects);
    const active = activeCid ? all.find((c) => c.conversation_id === activeCid) : undefined;
    if (active?.project_id && safeId(active.project_id)) visibleProjects.add(active.project_id);
    loadedProjects = Array.from(visibleProjects);
    const selectedProjectCids = new Set<string>();
    for (const projectId of visibleProjects) {
      const rows = all
        .filter((c) => c.project_id === projectId)
        .sort(_compareConversationIndexRows);
      for (const row of rows.slice(0, CONVERSATION_LIST_PAGE_SIZE)) {
        selectedProjectCids.add(row.conversation_id);
      }
      projectPagination[projectId] = {
        total: rows.length,
        next_offset: rows.length > CONVERSATION_LIST_PAGE_SIZE
          ? CONVERSATION_LIST_PAGE_SIZE
          : null,
      };
    }
    if (active?.project_id) selectedProjectCids.add(active.conversation_id);
    for (const c of all) {
      // 空间化语义统一：space_id 非空 = 空间会话（归侧栏空间组，不 lazy）；
      // 纯 project_id（无 space_id）旧孤儿按 unprojected 放行（F2-A 可见）。
      if (c.space_id || c.pinned_at) continue;
      const bucket = _startupOldBucket(c);
      if (bucket) deferred[bucket] += 1;
    }
    return all.filter((c) => {
      if (c.conversation_id === activeCid) return true;
      if (c.space_id) return true; // 空间会话始终返回（侧栏空间组展示，不分页懒加载）
      if (c.pinned_at) return true;
      return _startupOldBucket(c) === null;
    });
  });
  return {
    conversations,
    deferred_unprojected: deferred,
    loaded_project_ids: loadedProjects,
    project_pagination: projectPagination,
  };
}

/** Read and enrich one 10-row page from exactly one project's compact index. */
export async function listProjectConversationPage(
  userId: string,
  projectId: string,
  offset = 0,
): Promise<ConversationPage> {
  if (!safeId(projectId)) return { conversations: [], total: 0, next_offset: null };
  return _enrichConversationPage(
    userId,
    await _readScopedRawConversations(userId, projectId),
    offset,
  );
}

/** Read one 10-row execution-history page for an automation task.
 *
 * Automation runs may live in the global conversation root or in any
 * project root, so this intentionally reads the compact aggregate indexes
 * once and filters before enrichment. It must not reuse the renderer's
 * startup slice: that cache only contains the first visible project page and
 * would make both the total and the pagination cursor incorrect. */
export async function listAutoTaskConversationPage(
  userId: string,
  taskId: string,
  offset = 0,
): Promise<ConversationPage> {
  if (!safeId(taskId)) return { conversations: [], total: 0, next_offset: null };
  const rows = (await _readRawConversations(userId, { discoverUnindexedMetas: false }))
    .filter((c) => c.origin_auto_task_id === taskId);
  return _enrichConversationPage(userId, rows, offset);
}

/** Count execution conversations for many automation tasks with one index
 * scan. The task list uses this before rendering so its labels show the real
 * total instead of the number currently present in the bounded sidebar
 * cache. */
export async function countAutoTaskConversations(
  userId: string,
  taskIds: string[],
): Promise<Record<string, number>> {
  const ids = Array.from(new Set(
    (Array.isArray(taskIds) ? taskIds : [])
      .filter((id) => typeof id === 'string' && safeId(id))
      .slice(0, 500),
  ));
  const counts: Record<string, number> = Object.fromEntries(ids.map((id) => [id, 0]));
  if (!ids.length) return counts;
  const wanted = new Set(ids);
  const rows = await _readRawConversations(userId, { discoverUnindexedMetas: false });
  for (const row of rows) {
    if (isDeletedConversation(row)) continue;
    const taskId = row.origin_auto_task_id || '';
    if (wanted.has(taskId)) counts[taskId] += 1;
  }
  return counts;
}

/** Read and enrich one 10-row page from one old unprojected age bucket. */
export async function listOldUnprojectedConversationPage(
  userId: string,
  bucket: 'last30' | 'older',
  offset = 0,
): Promise<ConversationPage> {
  if (bucket !== 'last30' && bucket !== 'older') {
    return { conversations: [], total: 0, next_offset: null };
  }
  const rows = (await _readScopedRawConversations(userId))
    .filter((c) => !c.space_id && _startupOldBucket(c) === bucket);
  return _enrichConversationPage(userId, rows, offset);
}

/** Load one expanded project's rows without touching other collapsed projects. */
export async function listProjectConversations(userId: string, projectId: string): Promise<Conversation[]> {
  if (!safeId(projectId)) return [];
  return _listConversationsUncached(
    userId,
    () => false,
    undefined,
    () => _readScopedRawConversations(userId, projectId),
  );
}

/** Load the two collapsed age buckets for the unprojected sidebar only.
 *  语义与 Page 版统一（bug 4）：space_id 非空 = 空间会话（归空间组），
 *  纯 project_id 旧孤儿（无 space_id）按 unprojected 放行（F2-A）。 */
export async function listOldUnprojectedConversations(userId: string): Promise<Conversation[]> {
  return _listConversationsUncached(
    userId,
    () => false,
    (all) => all.filter((c) => !c.space_id && !c.pinned_at && _startupOldBucket(c) !== null),
    () => _readScopedRawConversations(userId),
  );
}

function _conversationRootKey(projectId?: string | null): string {
  return typeof projectId === 'string' && safeId(projectId) ? projectId : '';
}

function _conversationMetaFileForRoot(userId: string, cid: string, rootKey: string): string {
  const dir = rootKey ? projectChatsDir(userId, rootKey) : userChatsDir(userId);
  return path.join(dir, cid, conversationMetaName());
}

interface ConversationIndexTarget {
  rootKey: string;
  rows: Conversation[];
  index: number;
  conversation: Conversation;
}

interface ConversationSourceIndex {
  root: ConversationPhysicalRoot;
  rows: Conversation[];
}

function _mergeSourceRows(rows: readonly Conversation[]): Conversation | null {
  return _mergeNormalizedConversationRows(rows).items[0] ?? null;
}

/** Share physical inputs and merge order between the retained snapshot and
 * the synchronous execution check. Preserve each row's own revision until
 * legacy recovery has been admitted at that row's physical metadata path. */
function _prepareConversationSource(cid: string, indexes: ConversationSourceIndex[]) {
  const inputs = indexes.map(({ root, rows }) => ({
    projectId: root.projectId,
    file: path.join(root.dir, cid, conversationMetaName()),
    rows: rows.filter(row => row.conversation_id === cid),
  }));
  const merge = (metadata: ReadonlyMap<string, Conversation>) => {
    const indexed = inputs.flatMap(({ file, rows }) => {
      const meta = metadata.get(file);
      const winner = _mergeSourceRows(meta ? rows.map(row =>
        recordSyncRev(row) <= 0 && !isDeletedConversation(row) ? _mergeConversationRecord(row, meta) : row,
      ) : rows);
      return winner ? [winner] : [];
    });
    return _mergeSourceRows(indexed.length ? indexed : [...metadata.values()]);
  };
  const indexed = merge(new Map());
  // An existing index tombstone cannot be weakened by a recovery copy.
  const metaInputs = indexed && isDeletedConversation(indexed)
    ? [] : inputs.filter(({ rows }) => !indexed
      || rows.some(row => recordSyncRev(row) <= 0 && !isDeletedConversation(row)));
  return { metaInputs, merge };
}

function _conversationSourceMeta(raw: unknown, cid: string, projectId: string | null): Conversation | undefined {
  if (raw === undefined) return undefined;
  const meta = conversationReferenceRowStrict(raw, cid);
  if (projectId && !meta.project_id) meta.project_id = projectId;
  return meta;
}

/** Internal source-of-truth adapter for normal one-conversation mutations.
 * It owns physical-root reads, target legacy-meta merge, root selection and
 * atomic root commits. Mutation instances live inside the per-user write queue. */
class ConversationIndexStore {
  private readonly roots = new Map<string, Conversation[]>();

  constructor(private readonly userId: string) {}

  async readRoot(rootKey: string): Promise<Conversation[]> {
    const key = _conversationRootKey(rootKey);
    const cached = this.roots.get(key);
    if (cached) return cached;
    const raw = await _readConversationIndexRoot(this.userId, key || null);
    const rows = _mergeNormalizedConversationRows(raw).items;
    this.roots.set(key, rows);
    return rows;
  }

  private async targetInRoot(rootKey: string, cid: string): Promise<ConversationIndexTarget | null> {
    const rows = await this.readRoot(rootKey);
    const index = rows.findIndex((row) => row.conversation_id === cid);
    if (index < 0) return null;
    let conversation = rows[index];
    // Current sync-stamped rows are complete. Only a legacy target needs its
    // recovery copy; unrelated legacy rows in the same root stay unopened.
    if (recordSyncRev(conversation) <= 0) {
      try {
        const raw = JSON.parse(await fsp.readFile(
          _conversationMetaFileForRoot(this.userId, cid, rootKey), 'utf8'));
        const meta = _normaliseConversation(raw, cid);
        if (meta) {
          if (rootKey && !meta.project_id) meta.project_id = rootKey;
          conversation = _mergeConversationRecord(conversation, meta);
          rows[index] = conversation;
        }
      } catch { /* index row remains authoritative enough for mutation */ }
    }
    return { rootKey, rows, index, conversation };
  }

  async findTarget(
    cid: string,
    projectIdHint?: string | null,
    fallbackAcrossRoots = true,
  ): Promise<ConversationIndexTarget | null> {
    if (projectIdHint === null || (typeof projectIdHint === 'string' && safeId(projectIdHint))) {
      const hinted = await this.targetInRoot(_conversationRootKey(projectIdHint), cid);
      if (hinted) return hinted;
      if (!fallbackAcrossRoots) return null;
    }

    // Hintless and stale-hint calls retain correctness by locating the record
    // across compact indexes. Normal UI and message-write paths provide a
    // validated hint, so they never enter this fallback.
    const rootKeys = ['', ...listProjectIds(this.userId)];
    await _runBounded(rootKeys, 8, async (rootKey) => { await this.readRoot(rootKey); });
    const candidates: Conversation[] = [];
    for (const rows of this.roots.values()) {
      const row = rows.find((item) => item.conversation_id === cid);
      if (row) candidates.push(row);
    }
    const winner = _mergeNormalizedConversationRows(candidates).items[0];
    if (!winner) return null;
    const winnerRoot = _conversationRootKey(winner.project_id);
    return this.targetInRoot(winnerRoot, cid);
  }

  /** A2A lifecycle mutations must also see retained tombstones, but callers
   * never receive the underlying deleted conversation records. */
  async listA2ATargets(): Promise<ConversationIndexTarget[]> {
    const rootKeys = ['', ...listProjectIds(this.userId)];
    await _runBounded(rootKeys, 8, async (rootKey) => { await this.readRoot(rootKey); });
    const cids = new Set<string>();
    for (const rows of this.roots.values()) {
      for (const row of rows) {
        if (row.a2a && safeId(row.conversation_id)) cids.add(row.conversation_id);
      }
    }
    const targets: ConversationIndexTarget[] = [];
    for (const cid of cids) {
      const target = await this.findTarget(cid);
      if (target && parseA2AConversationMarker(target.conversation.a2a)) targets.push(target);
    }
    return targets;
  }

  async persistTarget(target: ConversationIndexTarget, next: Conversation, isCurrent?: () => boolean): Promise<void> {
    const oldRoot = target.rootKey;
    const newRoot = _conversationRootKey(next.project_id);
    const changedRoots = new Set<string>([oldRoot, newRoot]);
    const oldRows = await this.readRoot(oldRoot);
    const oldIndex = oldRows.findIndex((row) => row.conversation_id === next.conversation_id);
    if (oldRoot === newRoot) {
      if (oldIndex >= 0) oldRows[oldIndex] = next;
      else oldRows.unshift(next);
    } else {
      for (let i = oldRows.length - 1; i >= 0; i -= 1) {
        if (oldRows[i].conversation_id === next.conversation_id) oldRows.splice(i, 1);
      }
      const newRows = await this.readRoot(newRoot);
      for (let i = newRows.length - 1; i >= 0; i -= 1) {
        if (newRows[i].conversation_id === next.conversation_id) newRows.splice(i, 1);
      }
      newRows.unshift(next);
    }
    await this.commitRoots(changedRoots, isCurrent);
    if (isCurrent && !isCurrent()) return;
    if (isDeletedConversation(next)) {
      try { await fsp.unlink(_conversationMetaFileForRoot(this.userId, next.conversation_id, newRoot)); }
      catch { /* missing is fine */ }
    } else {
      await _writeJsonIfChanged(
        _conversationMetaFileForRoot(this.userId, next.conversation_id, newRoot),
        _cleanConversationMeta(next),
        isCurrent,
      );
    }
    if (oldRoot !== newRoot) {
      if (isCurrent && !isCurrent()) return;
      try { await fsp.unlink(_conversationMetaFileForRoot(this.userId, next.conversation_id, oldRoot)); }
      catch { /* missing is fine */ }
    }
  }

  async insert(rootKey: string, conversation: Conversation, isCurrent?: () => boolean): Promise<void> {
    const key = _conversationRootKey(rootKey);
    const rows = await this.readRoot(key);
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (rows[i].conversation_id === conversation.conversation_id) rows.splice(i, 1);
    }
    rows.unshift(conversation);
    await this.commitRoots(new Set([key]), isCurrent);
    await _writeJsonIfChanged(
      _conversationMetaFileForRoot(this.userId, conversation.conversation_id, key),
      _cleanConversationMeta(conversation),
      isCurrent,
    );
  }

  private async commitRoots(rootKeys: ReadonlySet<string>, isCurrent?: () => boolean): Promise<void> {
    await Promise.all(Array.from(rootKeys, async (rootKey) => {
      const rows = await this.readRoot(rootKey);
      const cleaned = pruneExpiredDeletedRecords(rows.map(_cleanConversation)) as Conversation[];
      await writeJson(conversationIndexFile(this.userId, rootKey || null), cleaned, isCurrent);
      if (!isCurrent || isCurrent()) _notifyChatIndexDirty(rootKey || undefined);
    }));
  }
}

async function _withConversationIndexStore<T>(
  userId: string,
  fn: (store: ConversationIndexStore) => Promise<T>,
): Promise<T> {
  _invalidateConversationListCache(userId);
  try {
    return await _withConversationWrite(userId, () => fn(new ConversationIndexStore(userId)));
  } finally {
    // Readers may race the multi-file commit; never retain a partial view.
    _invalidateConversationListCache(userId);
  }
}

async function _writeConversationIndexes(
  userId: string,
  cleaned: Conversation[],
  affectedRoots?: ReadonlySet<string>,
): Promise<Set<string>> {
  _invalidateConversationIndexCache(userId);
  const globalRows: Conversation[] = [];
  const projectRows = new Map<string, Conversation[]>();
  for (const c of cleaned) {
    const pid = _conversationRootKey(c.project_id);
    if (affectedRoots && !affectedRoots.has(pid)) continue;
    if (pid) {
      if (!projectRows.has(pid)) projectRows.set(pid, []);
      projectRows.get(pid)!.push(c);
    } else {
      globalRows.push(c);
    }
  }
  const roots = affectedRoots
    ? new Set(Array.from(affectedRoots, (root) => _conversationRootKey(root)))
    : new Set(['', ...listProjectIds(userId), ...projectRows.keys()]);
  try {
    await Promise.all(Array.from(roots, async (root) => {
      await writeJson(
        conversationIndexFile(userId, root || undefined),
        root ? (projectRows.get(root) || []) : globalRows,
      );
    }));
  } finally {
    // A reader could have started while multiple roots were being committed;
    // never retain that partial snapshot.
    _invalidateConversationIndexCache(userId);
  }
  return roots;
}

async function _saveConversations(
  userId: string,
  items: Conversation[],
): Promise<void> {
  _invalidateConversationListCache(userId);
  try {
    await _withConversationWrite(userId, async () => {
      const rawCleaned = items.map(_cleanConversation);
      const cleaned = pruneExpiredDeletedRecords(rawCleaned) as Conversation[];
      const writtenRoots = await _writeConversationIndexes(userId, cleaned);
      await _saveConversationMetas(userId, rawCleaned);
      for (const root of writtenRoots) _notifyChatIndexDirty(root || undefined);
    });
  } finally {
    // A list can start while the index/meta writes above are in flight. Bump
    // the generation again after commit so that partial snapshot cannot land
    // in the short-lived cache after this save returns.
    _invalidateConversationListCache(userId);
  }
}

/** Full-snapshot persistence for repair/migration callers. Routine CRUD uses
 * `ConversationIndexStore` so it never enters this all-root path. */
export async function saveConversations(userId: string, items: Conversation[]): Promise<void> {
  await _saveConversations(userId, items);
}

export interface ConversationParticipantActivity {
  senderKind: ActorKind;
  senderId: string;
  agentIds?: string[];
}

/** Stamp `updated_at` on the cid's index row to the timestamp of the message
 *  just written. Called by `group_chat/bus.ts::appendMain` after every
 *  `<cid>.jsonl` append. listConversations sorts by `updated_at` (rather than
 *  file mtime) so cross-device sync is well-behaved — manifest-merge of the
 *  index array is a union-by-id with `updated_at` tiebreak, so both devices
 *  converge on the actual last-activity time. No-op when the row doesn't
 *  exist (the conv may have been deleted between message-write and bump). */
export async function bumpConversationActivity(
  userId: string,
  cid: string,
  tsIso: string,
  participantActivity?: ConversationParticipantActivity,
  projectIdHint?: string | null,
  isCurrent?: () => boolean,
): Promise<void> {
  if (!cid || !tsIso) return;
  await _withConversationIndexStore(userId, async (store) => {
    const target = await store.findTarget(cid, projectIdHint);
    if (isCurrent && !isCurrent()) return;
    if (!target || isDeletedConversation(target.conversation)) return;
    const c = { ...target.conversation };
    let changed = false;
    const summaryWasFresh = _hasFreshParticipantSummary(c);
    if (c.updated_at !== tsIso) {
      c.updated_at = tsIso;
      changed = true;
    }
    if (summaryWasFresh && participantActivity) {
      const nextAgentIds = _normaliseAgentIds([
        ...(c.agent_ids || []),
        ...(c.agent_id ? [c.agent_id] : []),
        ...(participantActivity.agentIds || []),
        ...(participantActivity.senderKind === 'agent' ? [participantActivity.senderId] : []),
      ]);
      const commanderInChat = c.commander_in_chat === true
        || participantActivity.senderKind === 'commander';
      if (JSON.stringify(nextAgentIds) !== JSON.stringify(c.agent_ids || [])) {
        c.agent_ids = nextAgentIds;
        changed = true;
      }
      if (commanderInChat !== c.commander_in_chat) {
        c.commander_in_chat = commanderInChat;
        changed = true;
      }
      if (c.participant_summary_updated_at !== tsIso) {
        c.participant_summary_updated_at = tsIso;
        changed = true;
      }
    }
    if (!changed) return;
    _stampConversationSync(userId, c);
    await store.persistTarget(target, c, isCurrent);
  });
}

async function _readConversationSource(
  cid: string, indexes: ConversationSourceIndex[], proof: ReadInputProof,
): Promise<Conversation | null> {
  const source = _prepareConversationSource(cid, indexes);
  const metadata = source.metaInputs.map(input => ({ ...input, row: undefined as Conversation | undefined }));
  await _runBounded(metadata, 8, async input => {
    proof.file(input.file);
    input.row = _conversationSourceMeta(await conversationJsonStrictOptional(input.file), cid, input.projectId);
  });
  return source.merge(new Map(metadata.flatMap(({ file, row }) => row ? [[file, row]] : [])));
}

interface SearchConversationIndex {
  root: ConversationPhysicalRoot;
  rowsByCid: Map<string, Conversation[]>;
}

const _searchConversationIndexes = new Map<string, {
  stamp: string;
  indexes: Promise<SearchConversationIndex[]>;
}>();

function _searchConversationIndexStamp(roots: ConversationPhysicalRoot[]): string {
  return JSON.stringify(roots.map(({ indexFile }) => {
    try {
      const stat = fs.statSync(indexFile, { bigint: true });
      return [indexFile, ...[stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [indexFile];
      throw error;
    }
  }));
}

/** Query-local reader of compact roots and only the candidates' recovery metadata.
 * Parsed roots can be shared across searches while their disk revisions agree.
 * A tombstone remains distinguishable from a legacy JSONL with no metadata. */
export async function openConversationSearchSources(userId: string): Promise<{
  read(cid: string): Promise<{ conversation: Conversation | null; assertCurrent(): void }>;
  assertCurrent(): void;
}> {
  const account = captureSessionAccountGuard(userId);
  const roots = conversationRoots(userId, {});
  const stamp = _searchConversationIndexStamp(roots);
  const assertCurrent = () => {
    account();
    if (_searchConversationIndexStamp(conversationRoots(userId, {})) !== stamp) {
      throw new Error('conversation search sources changed');
    }
  };
  let indexes = _searchConversationIndexes.get(userId);
  if (!indexes || indexes.stamp !== stamp) {
    const entries = roots.map(root => ({ root, rowsByCid: new Map<string, Conversation[]>() }));
    const readIndexes = _runBounded(entries, 8, async ({ root, rowsByCid }) => {
      const raw = await conversationJsonStrictOptional(root.indexFile);
      for (const row of _conversationIndexRows(raw, root.projectId, true)) {
        const rows = rowsByCid.get(row.conversation_id);
        if (rows) rows.push(row);
        else rowsByCid.set(row.conversation_id, [row]);
      }
    }).then(() => {
      assertCurrent();
      return entries;
    });
    indexes = { stamp, indexes: readIndexes };
    _searchConversationIndexes.set(userId, indexes);
    const pending = indexes;
    void readIndexes.catch(() => {
      if (_searchConversationIndexes.get(userId) === pending) _searchConversationIndexes.delete(userId);
    });
  }
  const entries = await indexes.indexes;
  assertCurrent();
  return {
    assertCurrent,
    async read(cid) {
      account();
      if (!safeId(cid)) throw new Error('invalid search conversation id');
      const proof = createReadInputProof();
      const conversation = await _readConversationSource(cid,
        entries.map(({ root, rowsByCid }) => ({ root, rows: rowsByCid.get(cid) ?? [] })), proof);
      proof.assertCurrent();
      return {
        conversation: conversation && _cloneConversationList([conversation])[0],
        assertCurrent: () => proof.assertCurrent(),
      };
    },
  };
}

/** Source admission must observe the authoritative index before reading it.
 * Unlike the UI reader this never consumes a cached DTO or repairs/backfills
 * metadata. It is safe inside the existing source-consistency write lease.
 * The returned proof must survive to the caller's final side-effect boundary. */
export async function getConversationSourceSnapshot(
  userId: string, cid: string, projectIdHint?: string | null,
): Promise<{ conversation: Conversation; assertCurrent(): void } | null> {
  if (!safeId(cid) || projectIdHint !== undefined && projectIdHint !== null && !safeId(projectIdHint)) return null;
  const account = (await import('../model/core-agent/session-store')).captureSessionAccountGuard(userId);
  const proof = createReadInputProof();
  const roots = conversationRoots(userId, { proof });
  const indexes: ConversationSourceIndex[] = roots.map(root => ({ root, rows: [] }));
  await _runBounded(indexes, 8, async index => {
    index.rows = await _readConversationIndexRoot(userId, index.root.projectId, proof);
  });
  const conversation = await _readConversationSource(cid, indexes, proof);
  const assertCurrent = () => { account(); proof.assertCurrent(); };
  assertCurrent();
  if (!conversation || isDeletedConversation(conversation)) return null;
  return { conversation: _cloneConversationList([conversation])[0], assertCurrent };
}

/** Original-store read for source-scoped admission. Callers retain their
 * account guard and prove the selected authority across later awaits. */
export function readConversationSourceSync(userId: string, cid: string): Conversation | null {
  if (!safeId(cid)) return null;
  const indexes = conversationRoots(userId, {}).map(root => ({
    root, rows: _conversationIndexRows(conversationJsonStrictOptionalSync(root.indexFile), root.projectId, true, cid),
  }));
  const source = _prepareConversationSource(cid, indexes);
  const metadata = new Map<string, Conversation>();
  for (const { file, projectId } of source.metaInputs) {
    const row = _conversationSourceMeta(conversationJsonStrictOptionalSync(file), cid, projectId);
    if (row) metadata.set(file, row);
  }
  const conversation = source.merge(metadata);
  return conversation && !isDeletedConversation(conversation) ? conversation : null;
}

function conversationAuthorityFields(row: Partial<Conversation>) {
  return [row.personal_bot_agent_id ?? null, row.space_id ?? null, row.project_id ?? null, row.deleted_at ?? null];
}

/** Re-evaluate only the selected conversation's authority at the owning
 * boundary. Title, activity and unrelated index rows are not authority. */
export function captureConversationSourceScopeGuard(userId: string, source: Conversation): () => void {
  const cid = source.conversation_id;
  const scope = (row: Conversation) => JSON.stringify([
    ...conversationAuthorityFields(row), row.kind, row._cogseed_result_generation, row.personal_bot_default_scope,
  ]);
  const expected = scope(source);
  return () => {
    const conversation = readConversationSourceSync(userId, cid);
    if (!conversation || scope(conversation) !== expected) throw new Error('conversation source authority changed');
  };
}

/** A legacy direct result can refresh the participant summary during its
 * own delivery. Keep the selected source and physical metadata stable except
 * for the derived display flags. Pin the complete roster and actual actor. */
export function captureDirectResultConversationGuard(userId: string, cid: string, actorId: string): () => void {
  const source = readConversationSourceSync(userId, cid);
  if (!source) throw new Error('direct result conversation unavailable');
  const assertSource = captureConversationSourceScopeGuard(userId, source);
  const { metaFile: file, membersFile } = conversationLayout(userId, cid);
  const readRoster = () => {
    const raw = conversationJsonStrictOptionalSync(membersFile);
    if (!raw || typeof raw !== 'object') throw new Error('direct result members unavailable');
    const { commander_spoken, ...roster } = raw as import('./group_chat/state').MembersFile;
    if ((commander_spoken !== undefined && typeof commander_spoken !== 'boolean')
      || !Array.isArray(roster.actors) || !roster.actors.some(a => a.kind === 'agent' && a.id === actorId)) {
      throw new Error('direct result membership unavailable');
    }
    return JSON.stringify([fs.realpathSync(membersFile), roster]);
  };
  const readMetadata = () => {
    const raw = conversationJsonStrictOptionalSync(file);
    if (raw === undefined) return null;
    conversationReferenceRowStrict(raw, cid);
    // A successful direct delivery appends a visible message and may advance
    // the conversation activity/participant summary before the final fence.
    // Those fields are derived display state. Authority is fenced separately
    // by captureConversationSourceScopeGuard above.
    const { commander_in_chat, updated_at, agent_ids, participant_summary_updated_at, ...metadata } = raw as Conversation;
    void commander_in_chat;
    void updated_at;
    void agent_ids;
    void participant_summary_updated_at;
    if (commander_in_chat !== undefined && typeof commander_in_chat !== 'boolean') {
      throw new Error('invalid conversation participant summary');
    }
    return JSON.stringify([fs.realpathSync(file), metadata]);
  };
  const expected = readMetadata(), roster = readRoster();
  return () => {
    assertSource();
    if (readRoster() !== roster) throw new Error('direct result membership changed');
    if (readMetadata() !== expected) throw new Error('direct result conversation changed');
  };
}

/** Personal BOT mutations retain both the authoritative resolved scope and
 * agreement of the selected physical records. Other inputs registered by the
 * owning operation retain their ordinary file/directory proofs. */
export function capturePersonalBotConversationScopeProof(
  userId: string, cid: string, ownerId: string, source = readConversationSourceSync(userId, cid),
): ReadInputProof {
  if (!source || source.conversation_id !== cid || source.personal_bot_agent_id !== ownerId) {
    throw new Error('personal bot collaboration binding unavailable');
  }
  const files = createReadInputProof();
  const layout = conversationLayout(userId, cid, source.project_id ?? null);
  const assertSource = captureConversationSourceScopeGuard(userId, source);

  const physicalAuthority = (file: string, raw: unknown) => {
    if (raw === undefined) return null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('collaboration scope invalid');
    const row = raw as Partial<Conversation>;
    if (row.conversation_id && row.conversation_id !== cid) throw new Error('collaboration scope invalid');
    return { path: fs.realpathSync(file), scope: conversationAuthorityFields(row) };
  };
  const readScope = () => {
    const meta = physicalAuthority(layout.metaFile, conversationJsonStrictOptionalSync(layout.metaFile));
    const index = conversationJsonStrictOptionalSync(layout.indexFile) as { items?: unknown } | unknown[] | undefined;
    const rows = index === undefined ? [] : Array.isArray(index) ? index : index?.items;
    if (!Array.isArray(rows)) throw new Error('collaboration index invalid');
    const selected = rows.filter((row: Partial<Conversation> | null) => row?.conversation_id === cid);
    if (selected.length > 1) throw new Error('collaboration index ambiguous');
    const indexed = physicalAuthority(layout.indexFile, selected[0]);
    if (meta && indexed && JSON.stringify(meta.scope) !== JSON.stringify(indexed.scope)) {
      throw new Error('collaboration scope ambiguous');
    }
    const current = meta ?? indexed;
    if (!current || current.scope[0] !== ownerId || current.scope[3]) throw new Error('collaboration ownership unavailable');
    return JSON.stringify([meta, indexed]);
  };

  const expected = readScope();
  assertSource();
  const assertCurrent = () => {
    files.assertCurrent();
    if (readScope() !== expected) throw new Error('collaboration authority changed');
    assertSource();
  };
  return {
    file(file) { if (file === layout.metaFile || file === layout.indexFile) assertCurrent(); else files.file(file); },
    directory: files.directory,
    assertCurrent,
  };
}

export async function getConversation(
  userId: string,
  cid: string,
  projectIdHint?: string | null,
): Promise<Conversation | null> {
  if (!safeId(cid)) return null;
  // Preserve the short-lived enriched-list fast path when the sidebar just
  // loaded, but never construct that full list merely to resolve one cid.
  const cached = _conversationListCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) {
    const found = cached.items.find((c) => c.conversation_id === cid);
    const hintMatches = projectIdHint === undefined
      || (projectIdHint === null ? !found?.project_id : found?.project_id === projectIdHint);
    if (!found || hintMatches) return found ? _cloneConversationList([found])[0] : null;
  }
  const target = await _listConversationsUncached(
    userId,
    () => false,
    undefined,
    () => _readTargetRawConversation(userId, cid, projectIdHint),
  );
  return target.find((c) => c.conversation_id === cid) || null;
}

/** 批量会话标题上限：来源解析按批取名，超出直接拒绝（不做隐式截断——
 *  截断会让"查不到"与"没问"混为一谈，界面就会误报「来源记录不可用」）。 */
const CONVERSATION_TITLE_BATCH_LIMIT = 50;

/** 批量取会话标题（2026-09-25 验收修复 US-603）：证据来源要把 cid 翻成用户
 *  看得懂的标题，且五处展示必须同名，因此需要一个按 id 批量取名的窄口——
 *  `conversations.list` 是分页 + 频道标注重口，不适合逐条解析。
 *  只返回 `{cid,title}`：不带消息正文、不带附件、不带项目/成员信息。
 *  查无的 cid **不出现在结果里**（调用方据此判来源失效）；查到但标题为空的
 *  仍返回空串（会话存在，只是还没起名——由界面给泛称，不谎称失效）。 */
export async function listConversationTitles(
  userId: string,
  cids: readonly string[],
): Promise<Array<{ cid: string; title: string }>> {
  if (!Array.isArray(cids)) throw new Error('invalid conversation title batch');
  const wanted: string[] = [];
  const seen = new Set<string>();
  for (const cid of cids) {
    if (typeof cid !== 'string' || !safeId(cid)) throw new Error('invalid conversation title batch');
    if (seen.has(cid)) continue;
    seen.add(cid);
    wanted.push(cid);
  }
  if (wanted.length > CONVERSATION_TITLE_BATCH_LIMIT) throw new Error('invalid conversation title batch');
  if (!wanted.length) return [];

  const titles = new Map<string, string>();
  // 侧栏刚加载过时整份列表已在内存缓存里，一次命中即可；只为漏网的 cid 逐条读。
  const cached = _conversationListCache.get(userId);
  const missing: string[] = [];
  if (cached && cached.expiresAt > Date.now()) {
    const byId = new Map(cached.items.map((c) => [c.conversation_id, c]));
    for (const cid of wanted) {
      const found = byId.get(cid);
      if (found) titles.set(cid, String(found.title || ''));
      else missing.push(cid);
    }
  } else {
    missing.push(...wanted);
  }
  for (const cid of missing) {
    const conversation = await getConversation(userId, cid);
    if (conversation) titles.set(cid, String(conversation.title || ''));
  }
  return wanted.filter((cid) => titles.has(cid)).map((cid) => ({ cid, title: titles.get(cid) as string }));
}

export type CogSeedConversationDeliveryBinding =
  | { state: 'missing' }
  | { state: 'deleted'; generation?: string }
  | { state: 'active'; generation?: string };

/** Read the durable destination fence without using the user-facing list,
 * which intentionally filters tombstones. */
export async function readCogSeedConversationDeliveryBinding(
  userId: string,
  cid: string,
): Promise<CogSeedConversationDeliveryBinding> {
  if (!safeId(cid)) return { state: 'missing' };
  return _withConversationIndexStore(userId, async (store) => {
    const target = await store.findTarget(cid);
    if (!target) return { state: 'missing' } as const;
    const generation = target.conversation._cogseed_result_generation;
    return isDeletedConversation(target.conversation)
      ? { state: 'deleted' as const, ...(generation ? { generation } : {}) }
      : { state: 'active' as const, ...(generation ? { generation } : {}) };
  });
}

export type A2AConversationIdReservation =
  | { state: 'missing' }
  | { state: 'live' | 'deleted'; marker: A2AConversationMarker | null };

/** Inspect one exact A2A id inside the canonical write queue, including a
 * retained tombstone, without exposing deleted conversation data generally. */
export async function reserveA2AConversationId(
  userId: string,
  cid: string,
): Promise<A2AConversationIdReservation> {
  if (!safeId(cid)) return { state: 'missing' };
  return _withConversationIndexStore(userId, async (store) => {
    const target = await store.findTarget(cid);
    if (!target) return { state: 'missing' } as const;
    return {
      state: isDeletedConversation(target.conversation) ? 'deleted' as const : 'live' as const,
      marker: parseA2AConversationMarker(target.conversation.a2a),
    };
  });
}

export type InboundA2AAdmission =
  | { accepted: false }
  | {
    accepted: true;
    conversationId: string;
    marker: A2AConversationMarker;
    pending?: A2APendingReceptionBinding;
  };

/** Create/revive/update one inbound A2A row in the canonical chat queue.
 * Ordinary collisions, peer mismatches, and terminal tombstones are rejected
 * before any row is changed. The pending payload is committed with the marker. */
export async function admitInboundA2AConversationAtomic(
  userId: string,
  input: {
    conversationId: string;
    peerUserId: string;
    title: string;
    /** Journal reconciliation may create a missing row, but never revive or
     * replace a different conversation generation. */
    recoveryGeneration?: string;
    isCurrent?: () => boolean;
    decide: (
      current: A2AConversationMarker | null,
      pending: A2APendingReceptionBinding | null,
      generation: string,
    ) => Promise<{ marker: A2AConversationMarker; pending?: A2APendingReceptionBinding | null } | null>,
  },
): Promise<InboundA2AAdmission> {
  const cid = String(input.conversationId || '').trim();
  if (!safeId(cid)) return { accepted: false };
  let touchedMessages = false;
  const result = await _withConversationIndexStore(userId, async (store) => {
    const target = await store.findTarget(cid);
    const current = target?.conversation;
    const marker = parseA2AConversationMarker(current?.a2a);
    if (input.recoveryGeneration && current && (isDeletedConversation(current)
      || current._cogseed_result_generation !== input.recoveryGeneration)) return { accepted: false } as const;
    if (current && (!marker
      || marker.peer_user_id !== input.peerUserId
      || marker.exchange_id !== cid
      || marker.state === 'ended')) return { accepted: false } as const;
    const pending = current?.a2a_pending_reception || null;
    const generation = input.recoveryGeneration || (current && !isDeletedConversation(current)
      ? current._cogseed_result_generation : undefined) || `cogseed-generation-${genId12()}`;
    const decision = await input.decide(marker, pending, generation);
    if (input.isCurrent && !input.isCurrent()) return { accepted: false } as const;
    if (!decision) return { accepted: false } as const;
    if (decision.marker.peer_user_id !== input.peerUserId
      || decision.marker.exchange_id !== cid
      || decision.marker.state === 'ended') return { accepted: false } as const;
    const now = nowIso();
    if (target) {
      const wasDeleted = isDeletedConversation(target.conversation);
      const next = _stampConversationSync(userId, {
        ...target.conversation,
        _cogseed_result_generation: generation,
        title: wasDeleted && input.title ? normaliseConversationTitle(input.title) : target.conversation.title,
        a2a: decision.marker,
        updated_at: now,
      });
      if (decision.pending === null) delete next.a2a_pending_reception;
      else if (decision.pending) next.a2a_pending_reception = decision.pending;
      delete next.deleted_at;
      await store.persistTarget(target, next, input.isCurrent);
      touchedMessages = wasDeleted;
      return {
        accepted: true,
        conversationId: cid,
        marker: decision.marker,
        ...(next.a2a_pending_reception ? { pending: next.a2a_pending_reception } : {}),
      } as const;
    }
    const created: Conversation = _stampConversationSync(userId, {
      conversation_id: cid,
      _cogseed_result_generation: generation,
      title: normaliseConversationTitle(input.title),
      kind: 'normal',
      agent_id: '',
      skill_id: '',
      session_id: buildConversationSessionId(cid),
      created_at: now,
      updated_at: now,
      agent_ids: [],
      commander_in_chat: false,
      participant_summary_updated_at: now,
      a2a: decision.marker,
      ...(decision.pending ? { a2a_pending_reception: decision.pending } : {}),
    });
    await store.insert('', created, input.isCurrent);
    touchedMessages = true;
    return {
      accepted: true,
      conversationId: cid,
      marker: decision.marker,
      ...(decision.pending ? { pending: decision.pending } : {}),
    } as const;
  });
  if (result.accepted && touchedMessages) {
    const msgFile = conversationMessageFile(userId, cid, null);
    await fsp.mkdir(path.dirname(msgFile), { recursive: true });
    await fsp.writeFile(msgFile, '', { flag: 'a' });
  }
  return result;
}

export type OutboundA2AAdmission =
  | { accepted: false }
  | { accepted: true; marker: A2AConversationMarker };

/** Reserve/create the sender row and marker in one canonical index write. */
export async function admitOutboundA2AConversationAtomic(
  userId: string,
  input: {
    conversationId: string;
    peerUserId: string;
    title: string;
    decide: (current: A2AConversationMarker | null) => Promise<A2AConversationMarker | null>;
  },
): Promise<OutboundA2AAdmission> {
  const cid = String(input.conversationId || '').trim();
  if (!safeId(cid)) return { accepted: false };
  return _withConversationIndexStore(userId, async (store) => {
    const target = await store.findTarget(cid);
    const current = target?.conversation;
    const marker = parseA2AConversationMarker(current?.a2a);
    if (current && (!marker || marker.peer_user_id !== input.peerUserId
      || marker.exchange_id !== cid)) return { accepted: false } as const;
    // Admission callers need the terminal marker to classify a deletion race
    // as contact loss. Returning it does not revive a tombstone or invoke the
    // mutator; the caller can only cancel the pending send.
    if (marker?.state === 'ended') return { accepted: true, marker } as const;
    const nextMarker = await input.decide(marker);
    if (!nextMarker || nextMarker.peer_user_id !== input.peerUserId
      || nextMarker.exchange_id !== cid) return { accepted: false } as const;
    const now = nowIso();
    if (target) {
      const wasDeleted = isDeletedConversation(target.conversation);
      const next = _stampConversationSync(userId, {
        ...target.conversation,
        ...(wasDeleted ? { _cogseed_result_generation: `cogseed-generation-${genId12()}` } : {}),
        title: wasDeleted ? normaliseConversationTitle(input.title) : target.conversation.title,
        a2a: nextMarker,
        updated_at: now,
      });
      delete next.deleted_at;
      await store.persistTarget(target, next);
      return { accepted: true, marker: nextMarker } as const;
    }
    const created: Conversation = _stampConversationSync(userId, {
      conversation_id: cid,
      _cogseed_result_generation: `cogseed-generation-${genId12()}`,
      title: normaliseConversationTitle(input.title),
      kind: 'normal',
      agent_id: '',
      skill_id: '',
      session_id: buildConversationSessionId(cid),
      created_at: now,
      updated_at: now,
      agent_ids: [],
      commander_in_chat: false,
      participant_summary_updated_at: now,
      a2a: nextMarker,
    });
    await store.insert('', created);
    return { accepted: true, marker: nextMarker } as const;
  });
}

/** Persist one A2A fact bubble once while marker authority is held. */
export async function appendA2AConversationMessageAtomic(
  userId: string,
  input: {
    conversationId: string;
    peerUserId: string;
    /** Display name captured at send time (presentation only). */
    peerName?: string;
    messageId: string;
    actorId: string;
    text: string;
    /** Route fact for this message; defaults to a cross ask for the peer. */
    visibility?: 'local' | 'cross';
  },
): Promise<{ accepted: boolean; inserted: boolean }> {
  return _withConversationIndexStore(userId, async (store) => {
    const target = await store.findTarget(input.conversationId);
    const marker = parseA2AConversationMarker(target?.conversation.a2a);
    if (!target || isDeletedConversation(target.conversation) || !marker
      || marker.peer_user_id !== input.peerUserId || marker.state === 'ended') {
      return { accepted: false, inserted: false };
    }
    const visibility = input.visibility === 'local' ? 'local' : 'cross';
    const peerName = String(input.peerName || '').trim();
    const result = await appendJsonlByIdIdempotent<GroupMessage>(
      conversationMessageFile(userId, input.conversationId, target.conversation.project_id ?? null),
      {
        id: input.messageId,
        ts: nowIso(),
        from: input.actorId,
        to: ['user'],
        text: input.text,
        // T1.3: keep the routing fact on the message itself. A local message
        // never carries a peer recipient; a cross one keeps a stable account id
        // plus the name shown at send time (never used for routing).
        a2a: visibility === 'cross'
          ? {
            visibility,
            recipient_user: input.peerUserId,
            ...(peerName ? { recipient_name: peerName } : {}),
          }
          : { visibility },
      },
    );
    return { accepted: true, inserted: result.inserted };
  });
}

/** Mutate only valid A2A markers under the canonical per-user write queue.
 * Unlike ordinary conversation APIs this includes tombstones, while retaining
 * their deletion metadata and exposing no deleted record fields to callers. */
export async function updateA2AMarkersIncludingDeletedAtomic(
  userId: string,
  mutate: (
    marker: Readonly<A2AConversationMarker>,
  ) => A2AConversationMarker | null | Promise<A2AConversationMarker | null>,
  isCurrent?: () => boolean,
): Promise<number> {
  return _withConversationIndexStore(userId, async (store) => {
    const targets = await store.listA2ATargets();
    let updated = 0;
    for (const target of targets) {
      if (isCurrent && !isCurrent()) return updated;
      const marker = parseA2AConversationMarker(target.conversation.a2a);
      if (!marker) continue;
      const nextMarker = await mutate(marker);
      if (isCurrent && !isCurrent()) return updated;
      if (!nextMarker) continue;
      const next = _stampConversationSync(userId, {
        ...target.conversation,
        a2a: nextMarker,
        updated_at: nowIso(),
      });
      if (nextMarker.state === 'ended') delete next.a2a_pending_reception;
      await store.persistTarget(target, next, isCurrent);
      updated += 1;
    }
    return updated;
  });
}

/** Lazily fence legacy active conversations when the first v2 result is
 * retained. A deleted row is never revived by this migration. */
export async function ensureCogSeedConversationDeliveryGeneration(
  userId: string,
  cid: string,
): Promise<string | null> {
  if (!safeId(cid)) return null;
  return _withConversationIndexStore(userId, async (store) => {
    const target = await store.findTarget(cid);
    if (!target || isDeletedConversation(target.conversation)) return null;
    if (target.conversation._cogseed_result_generation) {
      return target.conversation._cogseed_result_generation;
    }
    const generation = `cogseed-generation-${genId12()}`;
    const next = _stampConversationSync(userId, {
      ...target.conversation,
      _cogseed_result_generation: generation,
    });
    await store.persistTarget(target, next);
    return generation;
  });
}

export interface CreateConversationOptions {
  /** Host-only optimistic fence, never accepted from renderer input. */
  isCurrent?: () => boolean;
  kind?: ConversationKind;
  agentId?: string;
  skillId?: string;
  title?: string;
  /** Optional project membership. Caller (IPC layer) is responsible for
   *  validating the projectId exists for this user — chats.ts persists it
   *  verbatim. */
  projectId?: string;
  /** 空间化重构：会话直接挂空间。语义同 projectId——IPC 层负责校验存在性，
   *  chats.ts 原样持久化。缺失 = orphan 会话。 */
  spaceId?: string;
  groupParentId?: string;
  /** Optional explicit conversation id. Used when an external source already
   *  minted the id. Must be a `safeId`; if it collides with an existing conv,
   *  that conv is returned unchanged. Defaults to a fresh generated id. */
  conversationId?: string;
  /** Internal import-only escape hatch. Explicit ids do not normally revive a
   * user-deleted Conversation. */
  reviveDeleted?: boolean;
  /** A2A-only revival rule, checked against the tombstone inside the same
   * write transaction. Terminal or peer-mismatched exchanges stay deleted. */
  reviveDeletedA2AForPeer?: string;
  /** Set by `features/auto_tasks.ts::_fireTask` so the conversation carries
   *  a back-link to the task that spawned it. Used by the renderer for the
   *  clock-icon prefix and the auto-tab expand-panel grouping. */
  originAutoTaskId?: string;
  /** Messaging channel platform id (e.g. `feishu_lark`), set by
   *  `features/messaging/bindings.ts` when a channel conversation is
   *  created. Renderer groups channel conversations per platform. */
  channelPlatform?: string;
  /** Personal Bot ownership (`features/personal_bot.ts`). Persists
   *  `personal_bot_agent_id`; the caller validates that the agent is the
   *  current user's own enabled native Agent before passing it. */
  personalBotAgentId?: string;
  /** Host-only admission for a newly created personal default segment.
   * Never stamps an existing orphan or changes its original scope. */
  personalBotDefaultScope?: boolean;
  /** True if this conversation was imported from another agent (Claude Code,
   *  Codex, etc.) during onboarding. Used to identify imported sessions for
   *  special handling. */
  imported?: boolean;
  /** True if the user hasn't opened this imported conversation yet. When true,
   *  opening the conversation triggers a welcome message from commander that
   *  summarizes extracted cognitions and offers to continue the work. Reset to
   *  false after the welcome message is inserted. */
  needs_welcome?: boolean;
}

function normaliseConversationTitle(raw: unknown): string {
  let title = typeof raw === 'string' ? raw.trim() : '';
  title = limitNameDisplayText(title);
  return title || t('chat.default_title');
}

export async function createConversation(
  userId: string,
  options: CreateConversationOptions = {},
): Promise<Conversation> {
  options = { ...options };
  const ids = [options.personalBotAgentId, options.agentId].filter((id): id is string => !!id);
  return withAssistantLifecycleAdmissions(userId, ids, () => createConversationAdmitted(userId, options));
}

async function createConversationAdmitted(userId: string, {
  kind = 'normal', agentId = '', skillId = '', title = '', projectId = '', spaceId = '', groupParentId = '', conversationId = '', originAutoTaskId = '',
  channelPlatform = '', personalBotAgentId = '', personalBotDefaultScope = false, imported = false, needs_welcome = false, reviveDeleted = false,
  reviveDeletedA2AForPeer = '', isCurrent,
}: CreateConversationOptions = {}, primary = false): Promise<Conversation> {
  const current = () => { if (isCurrent && !isCurrent()) throw new Error('routine authority changed'); };
  current();
  if (personalBotDefaultScope && (!safeId(personalBotAgentId) || projectId || spaceId)) {
    throw new Error('personal default conversation requires personal ownership and no project or space');
  }
  const explicitCid = conversationId && safeId(conversationId) ? conversationId : '';
  const conversationGuard = explicitCid
    ? await import('./cogseed_backend/conversation-operation-guard')
    : null;
  const create = async (): Promise<Conversation> => {
    const outcome = await _withConversationIndexStore(userId, async (store) => {
    current();
    if (explicitCid) {
      // Externally supplied ids must retain global collision semantics. This
      // rare path may inspect all compact roots; generated ids below do not.
      const existing = await store.findTarget(explicitCid);
      current();
      // The creation flag cannot promote/revive an old source into a default.
      if (existing && personalBotDefaultScope && (isDeletedConversation(existing.conversation)
          || existing.conversation.personal_bot_default_scope !== true
          || existing.conversation.personal_bot_agent_id !== personalBotAgentId
          || existing.conversation.project_id || existing.conversation.space_id)) {
        throw new Error('cannot mark an existing conversation as personal default');
      }
      if (existing && !isDeletedConversation(existing.conversation)) {
        return { conversation: existing.conversation, action: 'existing' as const };
      }
      if (existing) {
        const deletedMarker = parseA2AConversationMarker(existing.conversation.a2a);
        const mayReviveA2A = !!reviveDeletedA2AForPeer
          && deletedMarker?.peer_user_id === reviveDeletedA2AForPeer
          && deletedMarker.state !== 'ended';
        if (!reviveDeleted && !mayReviveA2A) {
          throw new conversationGuard!.CogSeedConversationUnavailableError();
        }
        const current = existing.conversation;
        const previousProjectId = current.project_id;
        const now = nowIso();
        const revived: Conversation = _stampConversationSync(userId, {
          ...current,
          _cogseed_result_generation: `cogseed-generation-${genId12()}`,
          title: title ? normaliseConversationTitle(title) : (current.title || t('chat.default_title')),
          kind,
          agent_id: agentId || current.agent_id || '',
          skill_id: skillId || current.skill_id || '',
          session_id: current.session_id || buildConversationSessionId(explicitCid),
          ...(projectId ? { project_id: projectId } : {}),
          ...(spaceId ? { space_id: spaceId } : {}),
          ...(originAutoTaskId ? { origin_auto_task_id: originAutoTaskId } : {}),
          ...(channelPlatform ? { channel_platform: channelPlatform } : {}),
          ...(personalBotAgentId ? { personal_bot_agent_id: personalBotAgentId } : {}),
          ...(imported ? { imported: true } : {}),
          ...(needs_welcome ? { needs_welcome: true } : {}),
          updated_at: now,
        });
        delete revived.deleted_at;
        await store.persistTarget(existing, revived, isCurrent);
        return {
          conversation: revived,
          action: 'revived' as const,
          previousProjectId,
        };
      }
    }

    let cid = explicitCid || genConversationId();
    const destinationHint = projectId ? projectId : null;
    // Collision avoidance stays root-local for random ids. Cross-root random
    // collisions are cryptographically negligible; explicit ids above keep
    // the stronger all-root contract needed by future migrations.
    while (!explicitCid && await store.findTarget(cid, destinationHint, false)) {
      cid = genConversationId();
    }
    const now = nowIso();
    const created: Conversation = _stampConversationSync(userId, {
      conversation_id: cid,
      _cogseed_result_generation: `cogseed-generation-${genId12()}`,
      title: normaliseConversationTitle(title),
      kind,
      agent_id: agentId || '',
      skill_id: skillId || '',
      session_id: buildConversationSessionId(cid),
      ...(projectId ? { project_id: projectId } : {}),
      ...(spaceId ? { space_id: spaceId } : {}),
      ...(kind === 'group' && groupParentId ? { group_parent_id: groupParentId } : {}),
      ...(originAutoTaskId ? { origin_auto_task_id: originAutoTaskId } : {}),
      ...(channelPlatform ? { channel_platform: channelPlatform } : {}),
      ...(personalBotAgentId ? { personal_bot_agent_id: personalBotAgentId } : {}),
      ...(personalBotDefaultScope ? { personal_bot_default_scope: true as const } : {}),
      ...(primary ? { personal_bot_primary: true as const } : {}),
      ...(imported ? { imported: true } : {}),
      ...(needs_welcome ? { needs_welcome: true } : {}),
      created_at: now,
      updated_at: now,
      agent_ids: _normaliseAgentIds(agentId ? [agentId] : []),
      commander_in_chat: false,
      participant_summary_updated_at: now,
    });
    current();
    await store.insert(_conversationRootKey(created.project_id), created, isCurrent);
    current();
    return { conversation: created, action: 'created' as const };
    });

    current();
    const conv = outcome.conversation;
    if (outcome.action === 'existing') return conv;

  // 空间内新建会话会让空间产物列表多一个新来源：主动失效产物缓存，
  // 避免下次打开产物 tab 还显示旧列表（动态 import 避免与 spaces_artifacts 成环）。
    if (spaceId) {
      try {
        await import('./spaces_artifacts').then((m) => m.invalidateSpaceArtifacts(spaceId));
      } catch { /* best-effort：失效失败只是多一次全量扫描 */ }
    }

  // Touch jsonl so subsequent reads don't 404.
    const msgFile = conversationMessageFile(userId, conv.conversation_id, conv.project_id ?? null);
    await fsp.mkdir(path.dirname(msgFile), { recursive: true });
    current();
    await fsp.writeFile(msgFile, '', { flag: 'a' });
    current();
    if (outcome.action === 'revived') {
      log.info(`revived user=${userId} cid=${conv.conversation_id} kind=${kind} agent=${agentId || '-'} skill=${skillId || '-'} project=${projectId || outcome.previousProjectId || '-'}`);
    } else {
      log.info(`created user=${userId} cid=${conv.conversation_id} kind=${kind} agent=${agentId || '-'} skill=${skillId || '-'} project=${projectId || '-'}`);
    }
    return conv;
  };
  if (!explicitCid) return create();
  return conversationGuard!.withCogSeedConversationCreation(
    userId,
    explicitCid,
    { reviveDeleted: reviveDeleted || !!reviveDeletedA2AForPeer },
    create,
  );
}

// ── Personal Bot binding (see features/personal_bot.ts) ──────────────────

/** Compact source candidates only. Never open participants, history, runtime
 * state or the enriched UI list. Read original recovery metadata only for cids
 * absent from compact indexes; indexed rows/tombstones always take precedence.
 * Per-source authoritative
 * snapshots still decide actual admission; this retained proof fences the
 * original directory/index enumeration at the caller's final return boundary. */
export async function listPersonalBotConversationSources(
  userId: string, agentId: string,
): Promise<{ conversations: Conversation[]; assertCurrent(): void }> {
  const account = (await import('../model/core-agent/session-store')).captureSessionAccountGuard(userId);
  const proof = createReadInputProof();
  const { items: indexed } = _mergeNormalizedConversationRows(await _readIndexConversations(userId, proof));
  const metadata = await _readConversationMetas(userId,
    new Set(indexed.map(row => row.conversation_id)), undefined, proof);
  const { items } = _mergeNormalizedConversationRows([...indexed, ...metadata]);
  const conversations = items.filter(row => !isDeletedConversation(row) && row.kind !== 'checkpoint-branch-preparing' && safeId(agentId)
    && row.personal_bot_agent_id === agentId);
  const assertCurrent = () => { account(); proof.assertCurrent(); };
  assertCurrent();
  return { conversations, assertCurrent };
}

/** Serialize find-or-create per (user, Bot) so two concurrent "open the latest
 *  conversation" actions cannot mint two default conversations. The
 *  conversation write queue is deliberately not held here: `createConversation`
 *  enters it itself and that queue is not reentrant. */
const _personalBotOpenTails = new Map<string, Promise<void>>();

async function _withPersonalBotOpen<T>(
  userId: string,
  agentId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = `${userId}:${agentId}`;
  const run = (_personalBotOpenTails.get(key) || Promise.resolve()).then(fn);
  const tail = run.then(() => undefined, () => undefined);
  _personalBotOpenTails.set(key, tail);
  try {
    return await run;
  } finally {
    if (_personalBotOpenTails.get(key) === tail) _personalBotOpenTails.delete(key);
  }
}

/** Every conversation bound to one personal Bot, newest activity first.
 *  `updated_at` ties fall back to the conversation id so the "latest" pick is
 *  stable across reads and restarts. Ordinary conversations that merely share
 *  the Agent are excluded: attribution is the binding field, never the
 *  participant snapshot. */
export async function listPersonalBotConversations(
  userId: string,
  agentId: string,
  limit = 50,
  spaceId?: string | null,
  selectedIds?: ReadonlySet<string>,
): Promise<Conversation[]> {
  if (!safeId(agentId) || selectedIds?.size === 0) return [];
  // History summaries need the same index and legacy metadata resolution as
  // the sidebar, but no live state, member roster or transcript enrichment.
  const indexes = await _readIndexConversations(userId);
  const candidates = selectedIds ? indexes.filter(row => selectedIds.has(row.conversation_id)) : indexes;
  const rows = (await _mergeConversationIndexRows(userId, candidates, false))
    .filter((c) => (!selectedIds || selectedIds.has(c.conversation_id))
      && !isDeletedConversation(c) && c.kind !== 'checkpoint-branch-preparing' && c.personal_bot_agent_id === agentId
      && (spaceId === undefined || (c.space_id || null) === spaceId));
  rows.sort((a, b) => {
    const delta = _lastActionMs(b) - _lastActionMs(a);
    if (delta) return delta;
    return a.conversation_id < b.conversation_id ? -1 : (a.conversation_id > b.conversation_id ? 1 : 0);
  });
  return limit > 0 ? rows.slice(0, limit) : rows;
}

async function conversationEntriesStrict(dir: string): Promise<fs.Dirent[]> {
  try { return await fsp.readdir(dir, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

async function conversationJsonStrictOptional(file: string): Promise<unknown | undefined> {
  let text: string;
  try { text = await fsp.readFile(file, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  return JSON.parse(text);
}

function conversationJsonStrictOptionalSync(file: string): unknown | undefined {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

function conversationReferenceRowStrict(raw: unknown, fallbackCid = ''): Conversation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid assistant conversation reference');
  const row = raw as Record<string, unknown>;
  const cid = row.conversation_id ?? fallbackCid;
  if (typeof cid !== 'string' || !safeId(cid) || (fallbackCid && cid !== fallbackCid)) throw new Error('invalid assistant conversation identity');
  // Preserve missing/legacy empty-string scope; malformed present scope must
  // never be erased by normalization and reclassified as unscoped history.
  for (const key of ['personal_bot_agent_id', 'agent_id', 'project_id', 'space_id', 'deleted_at', 'created_at', 'updated_at']) {
    if (row[key] !== undefined && typeof row[key] !== 'string') throw new Error('invalid assistant conversation reference field');
  }
  for (const key of ['personal_bot_agent_id', 'agent_id', 'project_id', 'space_id']) {
    if (row[key] && !safeId(row[key])) throw new Error('invalid assistant conversation reference identity');
  }
  if (row.personal_bot_agent_id !== undefined && !row.personal_bot_agent_id) throw new Error('invalid personal assistant binding');
  for (const key of ['deleted_at', 'created_at', 'updated_at']) {
    if (row[key] !== undefined && !Number.isFinite(Date.parse(row[key] as string))) throw new Error('invalid assistant conversation reference timestamp');
  }
  if (row.agent_ids !== undefined && (!Array.isArray(row.agent_ids) || row.agent_ids.some(id => typeof id !== 'string' || !safeId(id)))) {
    throw new Error('invalid assistant conversation participant summary');
  }
  return _normaliseConversation(raw, fallbackCid)!;
}

/** Strict compact owning lookup. Enumerate physical roots directly, merge
 * index/recovery metadata with existing pure rules, and read present rosters.
 * No ensureUserDir, list cache, participant body enrichment or repairs. */
export async function listAssistantConversationReferencesStrict(userId: string, agentId: string): Promise<string[]> {
  const roots = [{ dir: userChatsDir(userId), projectId: '' }];
  for (const entry of await conversationEntriesStrict(userProjectsDir(userId))) {
    if (entry.isDirectory() && safeId(entry.name)) roots.push({ dir: projectChatsDir(userId, entry.name), projectId: entry.name });
  }
  // Existing space layouts include both legacy <sid>/chats and folders named
  // for display (with .space-id). Read their physical roots without resolving
  // through the provisioning/cache path or requiring space catalog enrichment.
  for (const entry of await conversationEntriesStrict(userSpacesDir(userId))) {
    if (entry.isDirectory()) roots.push({ dir: path.join(userSpacesDir(userId), entry.name, 'chats'), projectId: '' });
  }
  const rows: Conversation[] = [];
  const rosters = new Map<string, Array<{ file: string }>>();
  for (const root of roots) {
    const index = await conversationJsonStrictOptional(path.join(root.dir, conversationIndexName()));
    const rootRows: Conversation[] = [];
    if (index !== undefined) {
      const items = Array.isArray(index) ? index
        : index && typeof index === 'object' && Array.isArray((index as { items?: unknown }).items)
          ? (index as { items: unknown[] }).items : null;
      if (!items) throw new Error('invalid assistant conversation index');
      for (const item of items) {
        const row = conversationReferenceRowStrict(item);
        if (root.projectId && !row.project_id) row.project_id = root.projectId;
        rootRows.push(row);
      }
    }
    const cids = new Set(rootRows.map(row => row.conversation_id));
    for (const entry of await conversationEntriesStrict(root.dir)) {
      if (!entry.isDirectory() || !isConversationMetaDirName(entry.name)) continue;
      const meta = await conversationJsonStrictOptional(path.join(root.dir, entry.name, conversationMetaName()));
      if (meta !== undefined) {
        const row = conversationReferenceRowStrict(meta, entry.name);
        if (root.projectId && !row.project_id) row.project_id = root.projectId;
        const position = rootRows.findIndex(item => item.conversation_id === row.conversation_id);
        if (position < 0) rootRows.push(row);
        else rootRows[position] = _mergeConversationRecord(rootRows[position], row);
      }
      cids.add(entry.name);
    }
    rows.push(...rootRows);
    for (const cid of cids) {
      const list = rosters.get(cid) || [];
      list.push({ file: path.join(root.dir, cid, 'members.json') });
      rosters.set(cid, list);
    }
  }
  const merged = _mergeNormalizedConversationRows(rows).items;
  const byId = new Map(merged.map(row => [row.conversation_id, row]));
  const refs = new Set(merged.filter(row => !isDeletedConversation(row)
    && (row.personal_bot_agent_id === agentId || row.agent_id === agentId)).map(row => row.conversation_id));
  for (const [cid, locations] of rosters) {
    if (byId.get(cid) && isDeletedConversation(byId.get(cid)!)) continue;
    for (const { file } of locations) {
      const raw = await conversationJsonStrictOptional(file);
      if (raw === undefined) continue;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)
          || (raw as { version?: unknown }).version !== 1 || !Array.isArray((raw as { actors?: unknown }).actors)) {
        throw new Error('invalid assistant conversation roster');
      }
      for (const actor of (raw as { actors: unknown[] }).actors) {
        if (!actor || typeof actor !== 'object' || Array.isArray(actor)) throw new Error('invalid assistant conversation member');
        const member = actor as { id?: unknown; kind?: unknown };
        if (typeof member.id !== 'string' || !safeId(member.id) || !['commander', 'user', 'agent', 'worker'].includes(String(member.kind))) {
          throw new Error('invalid assistant conversation member identity');
        }
        if ((member.kind === 'agent' || member.kind === 'worker') && member.id === agentId) refs.add(cid);
      }
    }
  }
  return [...refs].sort();
}

/** Ordinary opens and submissions share one serialized choice per Bot and space. */
export function ensurePersonalBotConversation(
  userId: string,
  agentId: string,
  spaceId: string | null = null,
  options?: PersonalBotConversationResolutionOptions,
): Promise<PersonalBotConversationResolution> {
  return withPersonalBotConversationResolution(userId, agentId, spaceId, options, resolveOnce => resolveOnce());
}

interface PersonalBotConversationResolutionOptions {
  checkLatest?: (cid: string | undefined) => void;
  isCurrent?: () => boolean;
}

interface PersonalBotConversationResolution {
  conversation: Conversation;
  created: boolean;
}

function isPersonalBotMainCandidate(row: Conversation, agentId: string, spaceId: string | null): boolean {
  if (row.personal_bot_agent_id !== agentId || isDeletedConversation(row) || row.kind !== 'normal'
      || row.origin_auto_task_id || row.channel_platform || row.a2a || row.imported) return false;
  return spaceId === null
    ? row.personal_bot_default_scope === true && !row.space_id && !row.project_id
    : row.space_id === spaceId && !row.personal_bot_default_scope;
}

function comparePersonalBotMain(a: Conversation, b: Conversation): number {
  // Independently elected records can meet during sync. Resolve such ties
  // deterministically, without consulting mutable activity timestamps.
  if (a.personal_bot_primary !== b.personal_bot_primary) return a.personal_bot_primary ? -1 : 1;
  const activity = a.personal_bot_primary ? 0 : _lastActionMs(b) - _lastActionMs(a);
  return activity || (a.conversation_id < b.conversation_id ? -1 : a.conversation_id > b.conversation_id ? 1 : 0);
}

async function resolvePersonalBotMain(
  userId: string, agentId: string, spaceId: string | null,
  options: Readonly<PersonalBotConversationResolutionOptions>, current: () => boolean,
): Promise<Conversation | undefined> {
  const source = await listPersonalBotConversationSources(userId, agentId);
  const [selected] = source.conversations
    .filter(row => isPersonalBotMainCandidate(row, agentId, spaceId))
    .sort(comparePersonalBotMain);
  source.assertCurrent();
  current();
  options.checkLatest?.(selected?.conversation_id);
  if (!selected || selected.personal_bot_primary) return selected;

  // Adopt once under the existing index queue. Keep message bytes and the
  // activity clock intact, including when only recovery metadata survived.
  return _withConversationIndexStore(userId, async store => {
    const target = await store.findTarget(selected.conversation_id, selected.project_id ?? null);
    source.assertCurrent();
    current();
    const row = target?.conversation ?? selected;
    if (!isPersonalBotMainCandidate(row, agentId, spaceId)) throw new Error('personal conversation source changed');
    const primary = _stampConversationSync(userId, { ...row, personal_bot_primary: true });
    if (target) await store.persistTarget(target, primary, current);
    else await store.insert(_conversationRootKey(row.project_id), primary, current);
    return primary;
  });
}

/** Host-only scope for short routing operations that must take their request
 * lock after lifecycle admission. The resolver owns the existing Bot-open
 * and metadata queues. A caller may replay an existing route without resolving. */
export async function withPersonalBotConversationResolution<T>(
  userId: string,
  agentId: string,
  spaceId: string | null,
  options: Readonly<PersonalBotConversationResolutionOptions> | undefined,
  operation: (resolveOnce: () => Promise<PersonalBotConversationResolution>) => Promise<T>,
): Promise<T> {
  // Capture the original account generation synchronously, before admission
  // can wait. Recapturing after a lock wait would accept an account ABA.
  const account = options ? captureSessionAccountGuard(userId) : undefined;
  const callerIsCurrent = options?.isCurrent;
  // Scoped callers require a marked default. Legacy three-argument callers
  // still resolve their existing history without adopting it as the primary.
  const markDefaultScope = !!options && spaceId === null;
  const assertAuthority = () => {
    account?.();
    if (callerIsCurrent && !callerIsCurrent()) throw new Error('personal conversation authority changed');
  };
  assertAuthority();
  return withAssistantLifecycleAdmission(userId, agentId, async () => {
    assertAuthority();
    let open = true;
    let resolution: Promise<PersonalBotConversationResolution> | undefined;
    const current = () => {
      if (!open) throw new Error('personal conversation resolution scope closed');
      assertAuthority();
      return true;
    };
    const resolve = async (): Promise<PersonalBotConversationResolution> => {
      current();
      let latest: Conversation | undefined;
      if (options) {
        latest = await resolvePersonalBotMain(userId, agentId, spaceId, options, current);
      } else {
        // Existing three-argument callers retain their original selection.
        latest = (await listPersonalBotConversations(userId, agentId, 0, spaceId)).find(row => row.kind !== 'checkpoint-branch');
      }
      current();
      if (latest) return { conversation: latest, created: false };
      const conversation = await createConversationAdmitted(userId, {
        agentId,
        personalBotAgentId: agentId,
        ...(spaceId ? { spaceId } : {}),
        ...(markDefaultScope ? { personalBotDefaultScope: true } : {}),
        isCurrent: current,
      }, !!options);
      current();
      return { conversation, created: true };
    };
    const resolveOnce = () => {
      if (!open) return Promise.reject(new Error('personal conversation resolution scope closed'));
      if (resolution) return Promise.reject(new Error('personal conversation resolution already used'));
      resolution = _withPersonalBotOpen(userId, agentId, resolve);
      void resolution.catch(() => undefined);
      return resolution;
    };

    let result: T;
    try {
      result = await operation(resolveOnce);
    } catch (error) {
      open = false;
      // Keep lifecycle admission until pending resolution observes closure.
      await resolution?.catch(() => undefined);
      throw error;
    }
    open = false;
    await resolution;
    assertAuthority();
    return result;
  });
}

export async function updateConversation(
  userId: string,
  cid: string,
  updates: Partial<Conversation>,
  projectIdHint?: string | null,
): Promise<Conversation | null> {
  return updateConversationAtomic(userId, cid, () => updates, projectIdHint);
}

/** Read, validate and update one conversation within the canonical write queue. */
export async function updateConversationAtomic(
  userId: string,
  cid: string,
  mutate: (current: Readonly<Conversation>) => Partial<Conversation> | null | Promise<Partial<Conversation> | null>,
  projectIdHint?: string | null,
  isCurrent?: () => boolean,
): Promise<Conversation | null> {
  let inviteScopeChanged = false;
  const apply = async (store: ConversationIndexStore, target: ConversationIndexTarget, updates: Partial<Conversation>): Promise<Conversation> => {
    const previous = target.conversation;
    const updatedAt = nowIso();
    const next = _stampConversationSync(userId, {
      ...previous, ...updates, updated_at: updatedAt,
      ...(_hasFreshParticipantSummary(previous) ? { participant_summary_updated_at: updatedAt } : {}),
    });
    delete next.deleted_at;
    await store.persistTarget(target, next, isCurrent);
    inviteScopeChanged = !!previous.personal_bot_agent_id && (previous.personal_bot_agent_id !== next.personal_bot_agent_id
      || (previous.space_id || null) !== (next.space_id || null));
    return next;
  };
  const additions = (previous: Conversation, updates: Partial<Conversation>): string[] => [
    updates.personal_bot_agent_id && updates.personal_bot_agent_id !== previous.personal_bot_agent_id
      ? updates.personal_bot_agent_id : '',
    updates.agent_id && updates.agent_id !== previous.agent_id ? updates.agent_id : '',
  ].filter(Boolean);
  const staged = await _withConversationIndexStore(userId, async (store) => {
    const target = await store.findTarget(cid, projectIdHint);
    if (!target || isDeletedConversation(target.conversation)) return null;
    const previous = target.conversation;
    const proposed = await mutate(Object.freeze({ ...previous }));
    if (!proposed || (isCurrent && !isCurrent())) return null;
    const updates = structuredClone(proposed);
    const ids = additions(previous, updates);
    if (!ids.length) return { committed: true as const, conversation: await apply(store, target, updates) };
    return { committed: false as const, previous, updates, ids };
  });
  if (!staged) return null;
  const afterCommit = async (conversation: Conversation | null) => {
    if (inviteScopeChanged) {
      await (await import('./group_chat/state')).discardStaleCollaborationInvite(userId, cid);
    }
    return conversation;
  };
  if (staged.committed) return afterCommit(staged.conversation);
  // Lifecycle -> canonical queue. Do not replay an async mutator on conflict,
  // and do not let another canonical edit be overwritten by this staged one.
  const pending = staged as Extract<NonNullable<typeof staged>, { committed: false }>;
  return afterCommit(await withAssistantLifecycleAdmissions(userId, pending.ids, () =>
    _withConversationIndexStore(userId, async (store) => {
      const target = await store.findTarget(cid, projectIdHint);
      if (!target || isDeletedConversation(target.conversation) || (isCurrent && !isCurrent())) return null;
      if (JSON.stringify(target.conversation) !== JSON.stringify(pending.previous)) return null;
      return apply(store, target, pending.updates);
    })));
}

export async function renameConversation(
  userId: string,
  cid: string,
  title: unknown,
  projectIdHint?: string | null,
): Promise<Conversation | null> {
  if (!safeId(cid)) return null;
  return updateConversation(userId, cid, {
    title: normaliseConversationTitle(title),
    title_manually_set: true,
  }, projectIdHint);
}

/**
 * Batch update multiple conversations to assign them to a project.
 * Used by onboarding to group imported sessions under a role workspace.
 * Returns the count of successfully updated conversations.
 */
export async function batchUpdateConversationProject(
  userId: string,
  conversationIds: string[],
  projectId: string,
): Promise<{ ok: boolean; updated: number }> {
  if (!projectId || !safeId(projectId)) {
    return { ok: false, updated: 0 };
  }

  let updated = 0;
  for (const cid of conversationIds) {
    if (!safeId(cid)) continue;
    try {
      const result = await updateConversation(userId, cid, { project_id: projectId });
      if (result) updated++;
    } catch (err) {
      log.warn(`failed to update conversation project cid=${cid}`, { error: String(err) });
    }
  }

  log.info(`batch updated conversations to project user=${userId} project=${projectId} updated=${updated}/${conversationIds.length}`);
  return { ok: true, updated };
}

/** 空间化重构（删项目层）：把已有会话绑定到空间（问题 A 缺口补齐）。
 *
 *  * `spaceId` = 合法空间 id → 绑定；`null`/`''` → 解绑（移出空间，回到普通列表）。
 *  * 只写 `conversation.space_id`（与 `conversations.create({spaceId})` 语义一致），
 *    不动 `project_id`（已废弃字段，F2 侧栏可见性判定用 `project_id && space_id`，
 *    新建空间会话同样只有 space_id，保持行为一致——绑定后仍留在侧栏，同时进空间任务列表）。
 *  * 绑定后即被 `listSpaceConversations`（按 space_id 匹配全局索引兜底）纳入
 *    空间「任务」tab；解绑则从空间任务列表消失。
 *  * **工作区随归属迁移（方案 Y）**：space_id 变更时，把会话工作区从旧位置
 *    （旧空间目录 / userWorkSpace）搬到新位置，解绑/换空间/删空间都不丢产出文件。
 *  * 个人助手会话保留原始归属，重复设置原空间仍成功。
 *  * 返回 null = 会话不存在、已删除或不允许变更空间。 */
export async function setConversationSpace(
  userId: string,
  cid: string,
  spaceId: string | null,
  projectIdHint?: string | null,
  guard?: { expectedSpaceId: string | null; signal?: AbortSignal },
): Promise<Conversation | null> {
  if (!safeId(cid)) return null;
  if (spaceId !== null && !safeId(spaceId)) return null;
  return _withConversationIndexStore(userId, async (store) => {
    const target = await store.findTarget(cid, projectIdHint);
    if (!target || isDeletedConversation(target.conversation)) return null;
    const next = { ...target.conversation };
    const normalized = spaceId || null;
    const current = target.conversation.space_id || null;
    if (target.conversation.personal_bot_agent_id || target.conversation.kind === 'group') {
      return current === normalized && !guard?.signal?.aborted ? next : null;
    }
    if (guard) {
      if (current !== normalized && current !== guard.expectedSpaceId) return null;
      if (normalized && !(await (await import('./spaces')).spaceExists(userId, normalized))) return null;
      if (guard.signal?.aborted) return null;
    }
    if (normalized) next.space_id = normalized;
    else delete next.space_id;
    if (next.space_id !== target.conversation.space_id) {
      const prevSid = target.conversation.space_id || null;
      next.updated_at = nowIso();
      _stampConversationSync(userId, next);
      await store.persistTarget(target, next);
      _spaceIdCache.delete(`${userId}:${cid}`);
      // 工作区随归属迁移（尽力而为；失败由 getConversationWorkspacePath 惰性兜底）
      try {
        const { migrateConversationWorkspace } = await import('./group_chat/conv_workspace');
        const r = await migrateConversationWorkspace(userId, cid, prevSid, normalized);
        if (r.moved) log.info(`workspace moved with space change user=${userId} cid=${cid} ${prevSid ?? 'user'}->${normalized ?? 'user'}`);
      } catch (err) {
        log.warn(`migrate workspace on space change user=${userId} cid=${cid}: ${(err as Error).message}`);
      }
    }
    return next;
  });
}

export async function setConversationPinned(
  userId: string,
  cid: string,
  pinned: boolean,
  projectIdHint?: string | null,
): Promise<Conversation | null> {
  if (!safeId(cid)) return null;
  return _withConversationIndexStore(userId, async (store) => {
    const target = await store.findTarget(cid, projectIdHint);
    if (!target || isDeletedConversation(target.conversation)) return null;
    const next = { ...target.conversation };
    const pinStateUpdatedAt = nowIso();
    let changed = false;
    if (pinned && !next.pinned_at) {
      next.pinned_at = pinStateUpdatedAt;
      next.pin_state_updated_at = pinStateUpdatedAt;
      changed = true;
    } else if (!pinned && next.pinned_at) {
      delete next.pinned_at;
      next.pin_state_updated_at = pinStateUpdatedAt;
      changed = true;
    }
    if (changed) {
      _stampConversationSync(userId, next);
      await store.persistTarget(target, next);
    }
    return next;
  });
}

/** Drop a session jsonl + its in-memory cache entry. Routes through
 *  resolveSessionPath so kind (cloud vs local) is respected. */
function purgeSession(userId: string, sessionId: string): void {
  if (!sessionId) return;
  try { evictSession(sessionId); } catch { /* not in cache */ }
  deleteSessionFileForUser(userId, sessionId);
}

async function _purgeDeletedConversationFiles(userId: string, cid: string, removed?: Conversation): Promise<void> {
  // Purge group dir (members.json / state.json / plan.md / visibility/) + bus state.
  // CJS require (same reason as listConversations above) — dynamic `import()`
  // would load bus.ts as a second ESM module and dropConv would clear the
  // wrong _cids.
  try {
    const bus = require('./group_chat/bus') as typeof import('./group_chat/bus');
    await bus.dropConv(userId, cid);
    await purgeGroupDir(userId, cid);
  }
  catch (err) { log.warn(`group_chat dropConv failed user=${userId} cid=${cid}: ${(err as Error).message}`); }

  // Purge main jsonl.
  const msgFile = conversationMessageFile(userId, cid, removed?.project_id ?? null);
  try { await fsp.unlink(msgFile); } catch { /* ignore missing */ }
  invalidateLineCount(msgFile);
  search.dropChatConversation(userId, cid);

  // Purge commander session + every per-agent member session.
  purgeSession(userId, removed?.session_id || buildConversationSessionId(cid));
  // gmember sessions: glob the sessions dir for `<uid>-gmember-<cid>-*` —
  // we can't rely on readMembers() because `groupChat.dropConv` above has
  // already removed members.json (the historical cause of the 50+ orphan
  // gmember files we found on the dev box: readMembers returns {actors:[]}
  // → the for-loop never ran → every per-agent worker session leaked).
  // Scanning the actual filesystem is the truth source.
  const gmemberPrefix = `gmember-${cid}-`;
  for (const sessionsDir of projectSessionRoots(userId, cid)) {
    try {
      const names = await fsp.readdir(sessionsDir);
      for (const n of names) {
        if (!n.startsWith(gmemberPrefix) || !n.endsWith('.jsonl')) continue;
        purgeSession(userId, n.slice(0, -'.jsonl'.length));
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(`gmember sweep user=${userId} cid=${cid}: ${(err as Error).message}`);
      }
    }
  }

  // Purge attachments + their extract caches.
  try {
    const att = require('./chat_attachments');
    if (typeof att?.purgeByCid === 'function') await att.purgeByCid(userId, cid);
  } catch (err) { log.warn(`purge attachments user=${userId} cid=${cid}: ${(err as Error).message}`); }

  // Purge interactive web-app artifacts (chat_artifacts/<cid>/).
  try {
    const art = require('./chat_artifacts');
    if (typeof art?.purgeByCid === 'function') await art.purgeByCid(userId, cid);
  } catch (err) { log.warn(`purge artifacts user=${userId} cid=${cid}: ${(err as Error).message}`); }

  // Drop CLI session bindings — the next time this cid is reused (or
  // a same-id collision, defensive), CLI agents start fresh. Their
  // own machine-local session files (~/.claude/...) are left alone;
  // claude self-GCs.
  try {
    const cliSessions = await import('./local_agents/sessions');
    await cliSessions.clearForConversation(userId, cid);
  } catch (err) { log.warn(`purge cli sessions user=${userId} cid=${cid}: ${(err as Error).message}`); }

  // Purge the Group Chat shadow tasks this conversation projected into the
  // CogSeed backend (task JSON + events JSONL + projection cache + request
  // claim). The Run Center already hides them once the conversation is gone,
  // but hidden is not deleted: they stayed on disk forever, kept being read by
  // every dashboard scan, and left request claims that still resolved. Tasks
  // holding an undelivered terminal result are retained by the primitive.
  try {
    const cogseedTasks = await import('./cogseed_backend/task-store');
    const purge = await cogseedTasks.purgeCogSeedGroupChatTasksByConversation(userId, cid);
    if (purge.failedTaskIds.length) {
      log.warn(`purge cogseed tasks user=${userId} cid=${cid}: unreadable ${purge.failedTaskIds.join(',')}`);
    }
  } catch (err) { log.warn(`purge cogseed tasks user=${userId} cid=${cid}: ${(err as Error).message}`); }

  // Published snapshots are owned by this conversation and device.
  try {
    const { cogseedPublishedOutputsDir } = await import('../paths');
    const { rm } = await import('node:fs/promises');
    await rm(path.join(cogseedPublishedOutputsDir(userId), cid), { recursive: true, force: true });
  } catch (err) { log.warn(`purge published files user=${userId} cid=${cid}: ${(err as Error).message}`); }

  // Pending terminal results remain execution-owned after the destination is
  // deleted. Recovery may report the missing destination, but must not destroy
  // the only durable copy or recreate the conversation implicitly.

  log.info(`deleted user=${userId} cid=${cid}`);
}

async function prepareConversationDeletion(
  userId: string,
  cid: string,
  projectIdHint?: string | null,
): Promise<{
  removed: Conversation | null;
  settled: Promise<void>;
}> {
  let settled = Promise.resolve();
  let markTombstoned = () => {};
  const tombstoned = new Promise<void>((resolve) => { markTombstoned = resolve; });
  try {
    const { cogseedRuntimeController } = await import('./cogseed_backend/runtime-controller');
    const cancellation = await cogseedRuntimeController.cancelConversationTasksForDeletion(userId, cid);
    settled = Promise.all([cancellation.settled, tombstoned]).then(async () => {
      try {
        await cogseedRuntimeController.reconcileConversationResultDeliveries(userId, cid);
      } catch (error) {
        log.warn(`pending result reconciliation failed user=${userId} cid=${cid}: ${(error as Error).message}`);
      }
    });
  } catch {
    log.warn('Unable to stop CogSeed tasks before deleting a conversation');
    throw new Error('Unable to stop CogSeed tasks before deleting the conversation');
  }
  let removed: Conversation | null = null;
  const found = await _withConversationIndexStore(userId, async (store) => {
    const target = await store.findTarget(cid, projectIdHint);
    if (!target) return false;
    removed = target.conversation;
    if (!isDeletedConversation(target.conversation)) {
      const deletedAt = nowIso();
      const tombstone = _stampConversationSync(userId, {
        ...target.conversation,
        deleted_at: deletedAt,
        updated_at: deletedAt,
      });
      await store.persistTarget(target, tombstone);
    } else {
      try {
        await fsp.unlink(_conversationMetaFileForRoot(userId, cid, target.rootKey));
      } catch { /* missing is fine */ }
    }
    return true;
  });
  markTombstoned();
  return { removed: found ? removed : null, settled };
}

export async function deleteConversation(
  userId: string,
  cid: string,
  projectIdHint?: string | null,
): Promise<boolean> {
  const { withCogSeedConversationDeletionPhases } = await import('./cogseed_backend/conversation-operation-guard');
  let removed: Conversation | null = null;
  return withCogSeedConversationDeletionPhases(
    userId,
    cid,
    async () => {
      const prepared = await prepareConversationDeletion(userId, cid, projectIdHint);
      removed = prepared.removed;
      return { removed: !!prepared.removed, settled: prepared.settled };
    },
    async () => _purgeDeletedConversationFiles(userId, cid, removed!),
  );
}

/** Read raw group messages from `<cid>.jsonl`. UI uses this for initial
 *  history load; subsequent updates flow through group_chat.streamEvents. */
export async function getMessages(userId: string, cid: string, limit = 200): Promise<MessageRecord[]> {
  return (await getMessagesPage(userId, cid, limit)).history;
}

/** Read a space-owned conversation only through an explicit userId+spaceId
 *  identity. The global `getMessages(cid)` seam cannot disambiguate the same
 *  cid across spaces and must keep its existing behavior. */
export async function getSpaceMessagesPage(
  userId: string,
  spaceId: string,
  cid: string,
  limit = 10,
  before?: number | null,
): Promise<{ history: MessageRecord[]; nextCursor: number | null }> {
  if (!safeId(userId) || !safeId(spaceId) || !safeId(cid)) return { history: [], nextCursor: null };
  if (!(await (await import('./spaces')).spaceExists(userId, spaceId))) return { history: [], nextCursor: null };

  const spacesRoot = path.resolve(userSpacesDir(userId));
  const contentDir = path.resolve(spaceContentDir(userId, spaceId));
  const within = (root: string, candidate: string): boolean => {
    const rel = path.relative(root, candidate);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  const assertRealDirectoryChain = (root: string, target: string): boolean => {
    if (!within(root, target) || target === root) return false;
    let current = root;
    try {
      const rootStat = fs.lstatSync(root);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
      for (const segment of path.relative(root, target).split(path.sep)) {
        if (!segment) continue;
        current = path.join(current, segment);
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
      }
    } catch { return false; }
    return true;
  };
  if (!assertRealDirectoryChain(spacesRoot, contentDir)) return { history: [], nextCursor: null };

  const marker = path.join(contentDir, '.space-id');
  const indexFile = path.resolve(spaceChatIndexFile(userId, spaceId));
  const messageFile = path.resolve(spaceChatJsonlFile(userId, spaceId, cid));
  if (!within(contentDir, indexFile) || !within(contentDir, messageFile)) return { history: [], nextCursor: null };
  const proof = createReadInputProof();
  try {
    proof.directory(spacesRoot);
    proof.directory(contentDir);
    proof.file(marker);
    proof.file(indexFile);
    proof.file(messageFile);
    if (fs.readFileSync(marker, 'utf8').trim() !== spaceId) return { history: [], nextCursor: null };
    const indexStat = fs.lstatSync(indexFile);
    const messageStat = fs.lstatSync(messageFile);
    if (indexStat.isSymbolicLink() || !indexStat.isFile()) return { history: [], nextCursor: null };
    if (messageStat.isSymbolicLink() || !messageStat.isFile()) return { history: [], nextCursor: null };
  } catch { return { history: [], nextCursor: null }; }

  return fileEditLock(indexFile).runExclusive(async () => {
    let rows: any[];
    try {
      const raw: any = await readJson(indexFile);
      rows = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.items) ? raw.items : []);
    } catch { return { history: [], nextCursor: null }; }
    const matching = rows.map((value) => _normaliseConversation(value))
      .filter((conversation) => conversation?.conversation_id === cid);
    // A duplicate cid row in one space is ambiguous (possibly a conflicting
    // scope/tombstone); reject rather than pick one.
    if (matching.length !== 1) return { history: [], nextCursor: null };
    const row = matching[0];
    if (row.space_id && row.space_id !== spaceId) return { history: [], nextCursor: null };
    if (isDeletedConversation(row)) return { history: [], nextCursor: null };
    const wanted = Math.max(1, Math.min(500, Math.floor(Number(limit) || 1)));
    try {
      const page = await readJsonlPage<MessageRecord>(messageFile, wanted, before ?? undefined);
      proof.assertCurrent();
      return {
        history: page.records.filter(message => !message.deleted_at),
        nextCursor: page.nextCursor,
      };
    } catch { return { history: [], nextCursor: null }; }
  });
}

/** Bounded, cursor-paged message reads for the conversation detail view.
 *  The cursor is an opaque JSONL byte offset returned by the previous page. */
export async function getMessagesPage(
  userId: string,
  cid: string,
  limit = 10,
  before?: number | null,
  projectIdHint?: string | null,
  options?: { strict?: boolean; includeByteOffsets?: boolean; includeDeleted?: boolean },
): Promise<{ history: MessageRecord[]; nextCursor: number | null; byteOffsets?: number[] }> {
  const file = conversationMessageReadFile(userId, cid, projectIdHint);
  const wanted = Math.max(1, Math.floor(Number(limit) || 1));
  let cursor = before;
  let nextCursor: number | null = before ?? null;
  let history: MessageRecord[] = [];
  let byteOffsets: number[] = [];
  while (history.length < wanted) {
    const page = await readJsonlPage<MessageRecord>(file, wanted - history.length, cursor, options);
    // Source projections need newest-id resolution BEFORE hiding tombstones.
    // All existing UI readers retain the default visible-only behavior.
    const visible = page.records.filter((message) => options?.includeDeleted || !message.deleted_at);
    if (options?.includeByteOffsets) {
      byteOffsets = page.records.flatMap((message, index) => !options?.includeDeleted && message.deleted_at ? [] : [page.byteOffsets![index]])
        .concat(byteOffsets);
    }
    history = visible.concat(history);
    nextCursor = page.nextCursor;
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  return { history, nextCursor, ...(options?.includeByteOffsets ? { byteOffsets } : {}) };
}

/** Read-only original-store adapter for an aggregate display. The fixed prefix
 * survives append-only activity between pages; existing bytes must not change.
 * Locations come from readJsonlPage's parser, including legacy/id-less rows.
 * Account, conversation ownership and space admission remain the caller's job. */
export async function getConversationMessageSourceSnapshot(
  userId: string, cid: string, projectIdHint: string | null, expected?: JsonlReadFrontier,
): Promise<{
  frontier: JsonlReadFrontier;
  page(limit: number, before?: number | null): ReturnType<typeof getMessagesPage>;
  assertCurrent(): Promise<void>;
  assertUnchanged(): void;
}> {
  if (!safeId(cid) || projectIdHint !== null && !safeId(projectIdHint)) throw new Error('invalid message source identity');
  const file = conversationMessageReadFile(userId, cid, projectIdHint);
  // Request-local only: a later page captures a new proof, so appends between
  // pages are valid. Within a request retain both bytes and stat generation;
  // content hashes alone cannot detect an A -> B -> A rewrite during awaits.
  const proof = createReadInputProof();
  proof.file(file);
  const revision = () => {
    const stat = fs.statSync(file, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  };
  const originalRevision = revision();
  const realFile = await fsp.realpath(file);
  const frontier = await readJsonlFrontier(file, expected?.bytes);
  if (expected && frontier.sha256 !== expected.sha256) throw new Error('message source prefix changed');
  return {
    frontier,
    assertUnchanged() {
      proof.assertCurrent();
      if (revision() !== originalRevision || fs.realpathSync.native(file) !== realFile
        || conversationMessageReadFile(userId, cid, projectIdHint) !== file) {
        throw new Error('message source changed during read');
      }
    },
    page: (limit, before) => getMessagesPage(userId, cid, limit,
      Math.min(before ?? frontier.bytes, frontier.bytes), projectIdHint,
      { strict: true, includeByteOffsets: true, includeDeleted: true }),
    async assertCurrent() {
      if (conversationMessageReadFile(userId, cid, projectIdHint) !== file || await fsp.realpath(file) !== realFile) {
        throw new Error('message source location changed');
      }
      if ((await readJsonlFrontier(file, frontier.bytes)).sha256 !== frontier.sha256) {
        throw new Error('message source prefix changed');
      }
    },
  };
}

/** Load from the fixed-size page containing a search hit through the newest
 * record. The search index gives us the absolute record index, so this is one
 * direct forward read rather than a renderer-driven chain of older-page IPC
 * requests. `nextCursor` still points immediately before the target page so
 * normal upward pagination remains available. */
export async function getMessagesPageAtIndex(
  userId: string,
  cid: string,
  messageIndex: number,
  limit = 10,
  projectIdHint?: string | null,
): Promise<{
  history: MessageRecord[];
  historyIndexes: number[];
  nextCursor: number | null;
  pageStart: number;
}> {
  const file = conversationMessageReadFile(userId, cid, projectIdHint);
  const wanted = Math.max(1, Math.floor(Number(limit) || 1));
  const index = Math.max(0, Math.floor(Number(messageIndex) || 0));
  const pageStart = Math.floor(index / wanted) * wanted;
  const page = await readJsonlWindow<MessageRecord>(file, pageStart, Number.MAX_SAFE_INTEGER);
  const visible = page.records
    .map((message, offset) => ({ message, index: pageStart + offset }))
    .filter(({ message }) => !message.deleted_at);
  return {
    history: visible.map(({ message }) => message),
    // Keep the source JSONL indexes aligned with `history`. The renderer uses
    // this as the final navigation identity for old records that predate
    // stable message ids/timestamps; filtering a tombstone must not shift the
    // remaining page-relative offsets.
    historyIndexes: visible.map(({ index: recordIndex }) => recordIndex),
    nextCursor: page.previousCursor,
    pageStart,
  };
}

/** Drop every conversation belonging to `userId`. Loops `deleteConversation`
 *  so the full cascade (group dir / main jsonl / sessions / attachments / CLI
 *  / search index) runs per cid; one cid's failure doesn't abort the rest.
 *  Returns the number actually removed. Used by Settings → "Clear all
 *  conversations". */
export async function deleteAllConversations(userId: string): Promise<number> {
  const items = await listConversations(userId);
  if (!items.length) return 0;
  let deleted = 0;
  for (const c of items) {
    try {
      if (await deleteConversation(userId, c.conversation_id, c.project_id || null)) deleted++;
    } catch (err) {
      log.warn(`bulk-delete failed user=${userId} cid=${c.conversation_id}: ${(err as Error).message}`);
    }
  }
  log.info(`deleted-all user=${userId} count=${deleted}`);
  return deleted;
}

/** Drop every conversation tied to `agentId` across every user. Called when
 *  a custom agent is deleted. */
export async function deleteConversationsByAgent(agentId: string): Promise<number> {
  let total = 0;
  if (!fs.existsSync(WS_ROOT)) return 0;

  for (const entry of await fsp.readdir(WS_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const uid = entry.name;
    const chatsDir = userChatsDir(uid);
    if (!fs.existsSync(chatsDir)) continue;

    const items = await listConversations(uid);
    if (!items.length) continue;
    const removed = items.filter((c) => (c.agent_id || '') === agentId);
    if (!removed.length) continue;
    for (const c of removed) {
      await deleteConversation(uid, c.conversation_id, c.project_id || null);
    }
    log.info(`deleted ${removed.length} conversation(s) for user=${uid} agent=${agentId}`);
    total += removed.length;
  }
  return total;
}

// Filler-word prefixes commonly written before the actual ask. Ordered
// longest-first within each regex so JS regex alternation (left-biased)
// doesn't match a shorter prefix when a longer one is also valid. Single-
// character fillers (e.g. bare `请`) are intentionally NOT listed — too
// likely to clip real content like `请教...`.
// Heuristic auto-title regex/constants — see top-of-file import.

export function autoTitle(content: string): string {
  const raw = (content || '').trim().replace(/\s+/g, ' ');
  if (!raw) return t('chat.default_title');
  let text = raw;
  // Strip stacked fillers ("请帮我看下..." → "请帮我" first, then "看下");
  // cap iterations so a pathological self-similar prefix can't loop.
  for (let i = 0; i < 5; i++) {
    const before = text;
    text = text.replace(ZH_FILLER_RE, '').replace(EN_FILLER_RE, '');
    if (text === before) break;
  }
  text = text.trim();
  // Take the first clause IF it's long enough on its own — guards against
  // clipping "AI，怎么样" down to bare "AI" which loses all signal.
  const clauseIdx = findTitleClauseBoundary(text);
  if (clauseIdx >= 4) text = text.slice(0, clauseIdx);
  text = text.trim();
  // If stripping killed everything (input was pure filler), fall back to
  // the original trimmed input so the sidebar still shows what the user
  // actually typed.
  if (!text) text = raw;
  if (text.length > TITLE_MAX) text = text.slice(0, TITLE_MAX) + '…';
  return text || t('chat.default_title');
}

// ── Boot-time stale state sweep ──────────────────────────────────────────

interface ConversationStateCandidate {
  uid: string;
  cid: string;
  file: string;
}

async function _conversationStateCandidates(uid: string): Promise<ConversationStateCandidate[]> {
  const out: ConversationStateCandidate[] = [];
  for (const root of conversationRoots(uid)) {
    let entries: fs.Dirent[] = [];
    try { entries = await fsp.readdir(root.dir, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || !isConversationMetaDirName(entry.name)) continue;
      out.push({
        uid,
        cid: entry.name,
        file: conversationLayout(uid, entry.name, root.projectId).stateFile,
      });
    }
  }
  return out;
}

async function _indexedConversationStateCandidates(uid: string): Promise<ConversationStateCandidate[]> {
  const rows = await _readIndexConversations(uid);
  const seen = new Set<string>();
  const out: ConversationStateCandidate[] = [];
  for (const row of rows) {
    if (!safeId(row.conversation_id) || seen.has(row.conversation_id)) continue;
    seen.add(row.conversation_id);
    out.push({
      uid,
      cid: row.conversation_id,
      file: conversationLayout(uid, row.conversation_id, row.project_id ?? null).stateFile,
    });
  }
  return out;
}

/**
 * Any group whose state.json says `running` when the app starts was
 * interrupted by a crash or hard quit. Flip them to `idle` (not aborted —
 * abort is a deliberate user action) and persist one actor-owned interruption
 * bubble so a reload cannot silently erase the live assistant placeholder.
 * The next user message kicks off a fresh worker from durable state.
 */
export async function sweepStaleProcessing(activeUserId?: string): Promise<{ swept: number }> {
  if (!fs.existsSync(WS_ROOT)) return { swept: 0 };
  let swept = 0;
  let pruneJournalRows = false;
  const candidates: ConversationStateCandidate[] = [];
  if (activeUserId) {
    const tracked = await readRunningConversationRegistry(activeUserId);
    if (tracked.valid) {
      pruneJournalRows = true;
      // Normal pre-window path: one compact read, then only the handful of
      // conversations that were actually running when the process stopped.
      for (const item of tracked.items) {
        candidates.push({
          uid: activeUserId,
          cid: item.conversation_id,
          file: conversationLayout(
            activeUserId, item.conversation_id, item.project_id,
          ).stateFile,
        });
      }
    } else {
      // One-time upgrade/corruption fallback. Establish the marker first so
      // future boots stay O(running), without overwriting a concurrent start.
      await ensureRunningConversationRegistry(activeUserId);
      candidates.push(...await _indexedConversationStateCandidates(activeUserId));
    }
  } else {
    // Maintenance/recovery path: retain full discovery for unindexed state
    // directories and inactive users, but run it after the startup window.
    for (const entry of await fsp.readdir(WS_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const uid = entry.name;
      const chatsDir = userChatsDir(uid);
      if (!fs.existsSync(chatsDir)) continue;
      candidates.push(...await _conversationStateCandidates(uid));
    }
  }
  // Loaded lazily to avoid the chats ↔ bus module cycle during startup. The
  // CJS path deliberately shares the same in-memory runtime map as send().
  const bus = require('./group_chat/bus') as typeof import('./group_chat/bus');
  await _runBounded(candidates, 32, async ({ uid, cid, file }) => {
    try {
      const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (raw?.status !== 'running') {
        if (pruneJournalRows) await untrackRunningConversation(uid, cid);
        return;
      }
      const lastActiveMs = Date.parse(String(raw.last_active_at || ''));
      if (Number.isFinite(lastActiveMs) && lastActiveMs >= PROCESS_BOOT_CUTOFF_MS) {
        // This state was created or refreshed by the current process. It is
        // never stale startup residue, even if this deferred sweep was queued
        // before the user started the turn.
        return;
      }
      if (!bus.isQuiescent(uid, cid)) {
        // Belt-and-braces for legacy/malformed timestamps and turn-start races:
        // live in-memory work always wins over disk maintenance.
        return;
      }
      const { recoverAbandonedCommanderRuns } = await import('./group_chat/run_store');
      await recoverAbandonedCommanderRuns(uid, cid, PROCESS_BOOT_CUTOFF_MS);
      await setStatus(uid, cid, 'idle');
      const interruptedActors = Array.isArray(raw.in_flight)
        ? raw.in_flight.filter((actorId: unknown): actorId is string => safeId(actorId))
        : [];
      const members = await readMembers(uid, cid);
      const memberIds = members.actors.map((actor) => actor.id).filter(safeId);
      const senderId = interruptedActors.find((actorId) => memberIds.includes(actorId))
        || interruptedActors[0]
        || 'commander';
      const ts = new Date().toISOString();
      const interruptedMessage: GroupMessage = {
        id: genId12(),
        ts,
        from: senderId,
        to: ['user'],
        system_kind: 'reply_interrupted',
        text: t('chat.reply_interrupted'),
        model_text: 'The previous assistant run was interrupted by an application exit or crash before it produced a complete reply. Do not assume the interrupted operation completed; recover durable state before continuing.',
      };
      const layout = conversationLayout(uid, cid);
      await appendJsonlAtomic<GroupMessage>(layout.messageFile, interruptedMessage);
      await appendVisible(uid, cid, interruptedMessage, [...new Set([...memberIds, senderId, 'commander'])]);
      const senderKind = members.actors.find((actor) => actor.id === senderId)?.kind
        || (senderId === 'commander' ? 'commander' : 'agent');
      await bumpConversationActivity(uid, cid, ts, {
        senderKind,
        senderId,
        ...(senderKind === 'agent' ? { agentIds: [senderId] } : {}),
      }, layout.projectId);
      swept += 1;
    } catch {
      // Missing/malformed state is idle; prune any stale journal row.
      if (pruneJournalRows) await untrackRunningConversation(uid, cid);
    }
  });
  if (swept) log.info(`cleared ${swept} stale running conversations`);
  return { swept };
}

/** Recover the seed brief + current request from the first commander message.
 *  Uses the shared seed parser, so readers (welcome panel, snapshot) cannot
 *  drift from the writer (`materialize` / background extraction). */
async function readSeedContext(
  userId: string,
  conversationId: string,
  projectId: string | null | undefined,
): Promise<{ summary: string; currentRequest: string }> {
  try {
    const layout = conversationLayout(userId, conversationId, projectId);
    const content = await fsp.readFile(layout.messageFile, 'utf8');
    const lines = content.trim().split('\n').filter(Boolean);
    if (!lines.length) return { summary: '', currentRequest: '' };
    const firstMsg = JSON.parse(lines[0]) as GroupMessage;
    if (firstMsg.from === 'commander' && firstMsg.model_text) {
      return parseSeedModelText(firstMsg.model_text);
    }
  } catch (err) {
    log.warn('failed to read seed message for welcome', { conversationId, error: String(err) });
  }
  return { summary: '', currentRequest: '' };
}

async function readLatestContinuationTurn(userId: string, conversation: Conversation): Promise<{
  request?: GroupMessage;
  attempt?: GroupMessage;
  replies: GroupMessage[];
}> {
  const replies: GroupMessage[] = [];
  let attempt: GroupMessage | undefined;
  let cursor: number | null = null;
  do {
    const page = await getMessagesPage(userId, conversation.conversation_id, 50, cursor, conversation.project_id ?? null);
    for (let index = page.history.length - 1; index >= 0; index -= 1) {
      const message = page.history[index];
      if (message.dispatch) continue;
      if (message.from === 'user') {
        const legacyDispatch = isLegacyWelcomePlanDispatch((message.text || '').trim());
        if (!legacyDispatch && (!message.model_text || message.run_id) && isSubstantiveTaskText(message.text)) {
          return { request: message, attempt: attempt ?? message, replies };
        }
        // A retry or an older welcome dispatch can execute a task without
        // becoming the user's latest goal.
        if (!attempt && (message.action_request_id || message.run_id) && (message.model_text || legacyDispatch)) {
          attempt = message;
        }
      } else if (message.to?.includes('user') && !message.imported_seed && !message.welcome_resume
        && !message.plan_announcement && !message.run_summary && message.system_kind !== 'kstar_review'
        && (!message.turn_id || message.turn_end || message.terminal_status)) {
        replies.push(message);
      }
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
  return { attempt, replies };
}

type ImportedContinuationRequest =
  | { ok: false; error: 'not_imported' }
  | { ok: true; status: 'ready'; currentRequest: string; submitRequestId: string }
  | { ok: true; status: 'retry'; failedMessageId: string }
  | { ok: true; status: 'need_request' | 'running' | 'waiting_input' | 'completed' | 'interrupted' };

/** Resolve the welcome action from the live runtime and the persisted turn. */
export async function getImportedContinuationRequest(
  userId: string,
  conversationId: string,
): Promise<ImportedContinuationRequest> {
  const conversation = await getConversation(userId, conversationId);
  if (!conversation?.imported) return { ok: false, error: 'not_imported' };
  const groupChat = await import('./group_chat');
  const runtime = await groupChat.runtimeStatus(userId, conversationId, conversation.project_id);
  if (runtime.processing) return { ok: true, status: 'running' };
  if (runtime.waiting_approval) return { ok: true, status: 'waiting_input' };

  const { request, attempt, replies } = await readLatestContinuationTurn(userId, conversation);
  if (attempt) {
    const claim = attempt.action_request_id && safeId(attempt.action_request_id)
      ? await groupChat._readSubmitClaim(userId, conversationId, attempt.action_request_id)
      : null;
    const turnIds = claim?.message_id === attempt.id ? Object.values(claim.dispatch_turn_ids) : [];
    const reply = replies.find((row) => {
      if (row.run_id && attempt.run_id) return row.run_id === attempt.run_id;
      if (turnIds.length) return !!row.turn_id && turnIds.includes(row.turn_id);
      return !attempt.run_id && attempt.to?.includes(row.from);
    });
    if (reply?.terminal_status === 'waiting_input' || (reply?.wake_requests?.length && !reply.failure_kind)) {
      return { ok: true, status: 'waiting_input' };
    }
    if (reply?.terminal_status === 'cancelled' || reply?.system_kind === 'reply_interrupted') {
      return { ok: true, status: 'interrupted' };
    }
    if (reply?.failure_kind || reply?.failure_code || reply?.terminal_status === 'failed') {
      if (safeId(reply.id) && (reply.failure_kind || reply.failure_code)
        && !reply.failure_code?.startsWith('conversation_space_move_')) {
        return { ok: true, status: 'retry', failedMessageId: reply.id };
      }
      return { ok: true, status: 'interrupted' };
    }
    if (reply) return { ok: true, status: 'completed' };
    if (attempt.run_id) {
      const { readRun } = await import('./group_chat/run_store');
      const run = await readRun(userId, conversationId, attempt.run_id);
      if (run?.status === 'completed') return { ok: true, status: 'completed' };
    }
    if (attempt.run_id || attempt.action_request_id) return { ok: true, status: 'interrupted' };
  }

  if (request) {
    return { ok: true, status: 'ready', currentRequest: request.text.trim(), submitRequestId: 'welcome-continue-message-' + request.id };
  }
  const seed = await readSeedContext(userId, conversationId, conversation.project_id);
  const { readContinuationSnapshot } = await import('./task_continuation');
  const currentRequest = seed.currentRequest
    || (await readContinuationSnapshot(userId, conversationId, conversation.project_id ?? null))?.currentRequest;
  return currentRequest
    ? { ok: true, status: 'ready', currentRequest, submitRequestId: 'welcome-continue-seed' }
    : { ok: true, status: 'need_request' };
}

/**
 * Insert a welcome message into an imported conversation and clear the
 * needs_welcome flag. Called when the user opens an imported conversation
 * for the first time.
 */
export async function insertWelcomeMessage(
  userId: string,
  conversationId: string,
): Promise<{ ok: boolean; error?: string }> { try {
    // Read conversation to verify it needs a welcome
    const conv = await getConversation(userId, conversationId);
    if (!conv) return { ok: false, error: 'conversation_not_found' };
    if (!conv.needs_welcome) return { ok: false, error: 'already_welcomed' };

    const layout = conversationLayout(userId, conversationId, conv.project_id);
    const seed = await readSeedContext(userId, conversationId, conv.project_id);
    const sessionSummary = seed.summary || undefined;

    // Generate welcome message
    const { generateWelcomeMessage } = await import('./session_import/welcome-message');
    const { text, modelText, carry } = await generateWelcomeMessage({
      userId,
      conversationId,
      spaceId: (conv as any)?.space_id ?? null,
      sessionSummary,
      currentRequest: (conv.imported ? (await readLatestContinuationTurn(userId, conv)).request?.text.trim() : undefined)
        || seed.currentRequest || undefined,
    });

    // Build and append the message
    const welcomeMessage: GroupMessage = {
      id: genId12(),
      ts: nowIso(),
      from: 'commander',
      to: ['user'],
      text,
      model_text: modelText,
      // Structured carry metadata rides along for the「查看依据」expand.
      // GroupMessage allows extra fields; renderer reads `welcome_carry`.
      ...(carry.length ? { welcome_carry: JSON.stringify(carry) } : {}),
    };

    await appendJsonlAtomic<GroupMessage>(layout.messageFile, welcomeMessage);
    await appendVisible(userId, conversationId, welcomeMessage, ['user', 'commander']);

    // Clear the needs_welcome flag
    await updateConversation(userId, conversationId, { needs_welcome: false }, conv.project_id ?? null);

    log.info(`inserted welcome message cid=${conversationId}`);
    return { ok: true };
  } catch (err) {
    log.error('failed to insert welcome message', { conversationId, error: String(err) });
    return { ok: false, error: String(err) };
  }
}

/**
 * Build the resume welcome panel for an imported conversation (v1.6 three-part
 * template): 复述 / 准备携带 / Action Plan + boundary. Does NOT append any
 * message and does NOT clear `needs_welcome`.
 *
 * `options.currentRequest` lets the handoff path make a request stated in THIS
 * turn the execution target without regenerating the whole welcome a second
 * time. `modelText` is returned for that same single-generation handoff.
 */
export async function getWelcomePanel(
  userId: string,
  conversationId: string,
  options: { currentRequest?: string } = {},
): Promise<{
  ok: boolean;
  error?: string;
  restatement?: string;
  carrySummary?: string;
  carry?: Array<{ kind: string; label: string; count: number; sources: string[] }>;
  plan?: string[];
  boundary?: string;
  summary?: string;
  currentRequest?: string;
  modelText?: string;
  text?: string;
  sessionSummary?: string;
}> {
  try {
    const conv = await getConversation(userId, conversationId);
    if (!conv) return { ok: false, error: 'conversation_not_found' };

    const seed = await readSeedContext(userId, conversationId, conv.project_id);
    const sessionSummary = seed.summary || undefined;
    const currentRequest = String(options.currentRequest ?? '').trim()
      || (conv.imported ? (await readLatestContinuationTurn(userId, conv)).request?.text.trim() : undefined)
      || seed.currentRequest
      || undefined;

    const { generateWelcomeMessage } = await import('./session_import/welcome-message');
    const data = await generateWelcomeMessage({
      userId,
      conversationId,
      spaceId: (conv as any)?.space_id ?? null,
      sessionSummary,
      currentRequest,
    });

    return {
      ok: true,
      restatement: data.restatement,
      carrySummary: data.carrySummary,
      carry: data.carry,
      plan: data.plan,
      boundary: data.boundary,
      summary: data.summary,
      currentRequest: data.currentRequest,
      modelText: data.modelText,
      text: data.text,
      sessionSummary,
    };
  } catch (err) {
    log.error('failed to build welcome panel', { conversationId, error: String(err) });
    return { ok: false, error: String(err) };
  }
}

/** Mark an imported conversation's welcome as seen (clears `needs_welcome`)
 *  without appending any message. Called after the user confirms「带着这些继续」
 *  so the panel does not reappear on the next open. */
export async function markWelcomeSeen(
  userId: string,
  conversationId: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const conv = await getConversation(userId, conversationId);
    if (!conv) return { ok: false, error: 'conversation_not_found' };
    if (conv.needs_welcome !== true) return { ok: true };
    await updateConversation(userId, conversationId, { needs_welcome: false }, conv.project_id ?? null);
    return { ok: true };
  } catch (err) {
    log.error('failed to mark welcome seen', { conversationId, error: String(err) });
    return { ok: false, error: String(err) };
  }
}

/**
 * Template-based handoff reply for an imported conversation. When the user
 * sends a handoff/continue prompt ("继续这项工作", "现在做到哪里…"), we answer
 * from REAL CogSeed data. The user's CURRENT REQUEST (this turn's text when it
 * states a task, otherwise the request imported from the source session) is
 * the execution target; the imported summary / snapshot are material. The
 * user message (when provided) and the commander reply are appended to the
 * conversation.
 *
 * Imported conversations only: a normal conversation must never have its
 * turn replaced by this template (the renderer would otherwise swallow the
 * user's task when it happens to contain a handoff phrase).
 */
export async function handoffWelcomeReply(
  userId: string,
  conversationId: string,
  userText?: string,
): Promise<{
  ok: boolean;
  error?: string;
  text?: string;
  modelText?: string;
}> {
  try {
    const conv = await getConversation(userId, conversationId);
    if (!conv) return { ok: false, error: 'conversation_not_found' };
    if (conv.imported !== true) return { ok: false, error: 'not_imported' };

    // First handoff: if the imported summary's goal is unusable boilerplate,
    // distill a real 1-2 line project brief via a local CLI (one-time cost,
    // cached into the snapshot). Run it BEFORE building the panel so the
    // restatement uses the distilled goal.
    try {
      const { ensureProjectBrief } = await import('./task_continuation');
      await ensureProjectBrief(userId, conversationId, conv.project_id ?? null);
    } catch (err) {
      log.warn('project brief ensure failed', { conversationId, error: String(err) });
    }

    // A request stated in this turn is the strongest target. For a bare
    // handoff, the panel resolves the latest saved user goal before the seed.
    // Pass it into the ONE panel generation below instead of generating the
    // welcome twice (the old path ran the plan model twice per handoff).
    const typedRequest = typeof userText === 'string' && isSubstantiveTaskText(userText)
      ? normalizeTaskRequest(userText)
      : '';
    const panel = await getWelcomePanel(userId, conversationId, {
      currentRequest: typedRequest || undefined,
    });
    if (!panel.ok || !panel.text || !panel.modelText) {
      return { ok: false, error: panel.error || 'no welcome template' };
    }

    const layout = conversationLayout(userId, conversationId, conv.project_id ?? null);

    // Persist the user's handoff message so the transcript stays consistent.
    if (typeof userText === 'string' && userText.trim()) {
      const userMsg: GroupMessage = {
        id: genId12(),
        ts: nowIso(),
        from: 'user',
        to: ['commander'],
        text: userText.trim(),
      };
      await appendJsonlAtomic(layout.messageFile, userMsg);
      await appendVisible(userId, conversationId, userMsg, ['user', 'commander']);
    }

    let pendingExtraction = false;
    try {
      const { getExtractionState, isExtractionPending } = await import('./session_import/extraction-state');
      pendingExtraction = isExtractionPending(await getExtractionState(userId, conversationId));
    } catch {
      pendingExtraction = false;
    }

    const carry = panel.carry ?? [];
    const reply: GroupMessage = {
      id: genId12(),
      ts: nowIso(),
      from: 'commander',
      to: ['user'],
      text: panel.text,
      model_text: panel.modelText,
      ...(pendingExtraction ? { welcome_pending: true } : {}),
      ...(carry.length ? { welcome_carry: JSON.stringify(carry) } : {}),
      // Full resume bundle for「查看依据」右栏 + 「带着这些继续」Action Plan.
      // `currentRequest` is the execution target the continue action must
      // carry; an empty value means the renderer must ask, not invent one.
      welcome_resume: JSON.stringify({
        restatement: panel.restatement,
        carry,
        boundary: panel.boundary,
        plan: panel.plan,
        summary: panel.summary,
        currentRequest: panel.currentRequest,
      }),
    };

    await appendJsonlAtomic(layout.messageFile, reply);
    await appendVisible(userId, conversationId, reply, ['user', 'commander']);
    await updateConversation(userId, conversationId, { needs_welcome: false }, conv.project_id ?? null);

    log.info(`handoff welcome reply cid=${conversationId}`);
    return { ok: true, text: panel.text, modelText: panel.modelText };
  } catch (err) {
    log.error('handoff welcome reply failed', { conversationId, error: String(err) });
    return { ok: false, error: String(err) };
  }
}

/**
 * Validate (and thus "begin") the welcome flow for an imported conversation.
 *
 * It deliberately writes NOTHING. The previous implementation inserted a
 * fixed "继续这项工作。先告诉我现在做到哪里…" sentence as a USER turn on open —
 * the user never said it, and the model then treated it as the request. The
 * visible first message is the commander welcome appended by
 * `handoffWelcomeReply`, which also clears `needs_welcome`. That append +
 * clear is the commit point: if it never happens (crash / navigation away),
 * the flag stays set and the next open retries instead of leaving an empty
 * conversation. Callers must therefore call `handoffWelcomeReply` after this
 * returns ok.
 */
export async function beginWelcome(
  userId: string,
  conversationId: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const conv = await getConversation(userId, conversationId);
    if (!conv) return { ok: false, error: 'conversation_not_found' };
    if (conv.imported !== true) return { ok: false, error: 'not_imported' };
    if (conv.needs_welcome !== true) return { ok: false, error: 'already_welcomed' };
    return { ok: true };
  } catch (err) {
    log.error('begin welcome failed', { conversationId, error: String(err) });
    return { ok: false, error: String(err) };
  }
}
