/**
 * Auto tasks — sidebar "Automation" tab feature.
 *
 * Each task is a self-contained directory at either
 *   `<uid>/cloud/auto_tasks/<task_id>/` (global) or
 *   `<uid>/cloud/projects/<pid>/auto_tasks/<task_id>/` (project-scoped),
 * holding `config.json` (spec) + `attachments/<filename>` (per-task files
 * pre-staged by the user). Deletion is `rm -rf <task_id>/`; cloud sync
 * ships only the bytes that changed (no global file bottleneck).
 *
 * Fire path: `chats.createConversation({projectId})` → copy attachments
 * into the new conv's resolved `chat_attachments/<cid>/` → `groupChat.send({text,
 * attachments})`. Same single-dispatch bus entry as a manual send (per
 * PC/CLAUDE.md §5).
 *
 * Schedule shapes (Schedule union):
 *   - one_time: { at: ISO datetime }       fires once; after fire enabled=false
 *   - daily:    { hour, minute }
 *   - weekly:   { weekday, hour, minute }
 *   - monthly:  { day, hour, minute }      day=31 → last day of shorter months
 *
 * Scheduler: one in-process `setInterval(TICK_MS)` (30s) started by
 * `startScheduler()` after `activateUser()`. Missed boundaries while the
 * app was closed do NOT back-fire.
 *
 * Fire-time seed text composition mirrors the commander composer:
 *   - new UI tasks render ordered `message_parts` into localized inline text;
 *   - legacy tasks wrap clean `content` with their single skill / connector;
 *   - agent recipients still prepend `@<agent.name> ` after either path.
 *
 * Content is stored clean (no renderer token metadata). `message_parts` is
 * plain JSON so multiple resource chips retain their original positions.
 */

import * as crypto from 'node:crypto';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import type { RoutineRunV2 } from './personal_bot_routine_runs';
import type { RoutineDecisionAdmission } from './personal_bot_routine_dispatch';
import { subscribeCogSeedDashboardChanges } from './cogseed_backend/event-store';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { withAssistantLifecycleAdmissions } from './assistant_lifecycle/admission';
import * as path from 'node:path';

import {
  userLocalRoot, userProjectsDir, userAutoTasksDir, projectAutoTasksDir,
  projectMetaFile,
  projectBindingsFile,
} from '../paths';
import {
  autoTaskLocationForTask,
  chatAttachmentDirForConversation,
  cloudRelForAbs,
  findAutoTaskLocation,
  globalAutoTaskLocation,
  listAutoTaskLocations,
} from '../util/project-layout';
import { cachedConversationSpace, warmConversationSpace } from './chat_attachments';
import { readJson, writeJson, nowIso, safeId } from '../storage';
import { createLogger } from '../logger';
import { t as translate } from '../i18n';
import { getCurrentDevice } from '../util/device';
import { limitNameDisplayText } from '../util/name-limit';
import { findOuterTagRanges } from '../util/markdown-prose-code';
import type { RefResolution, TemplateRef } from './template_types';
export { getCurrentDevice };
import { getActiveUserId, hasActiveUser } from './users';
import * as chats from './chats';
import * as groupChat from './group_chat';
import { getAgentForChatDispatch, getAgentDispatchPolicy, isAgentChatDispatchable } from './agents';
import { assembleBriefingText, dispatchBriefingTouchpoint, dispatchToFeishuHome } from './personal_context/feishu-dispatch';

const log = createLogger('auto-tasks');

const SCHEMA_VERSION = 2;
const MAX_CONTENT_LEN = 8000;
const MAX_MESSAGE_PARTS = 256;
// Per-user task cap — every tick scans + reads each task's config.json, so a
// runaway count can't be allowed to push a tick past TICK_MS.
const MAX_TASKS_PER_USER = 200;
const AUTO_TASK_CLAIMS_DIR = 'auto_task_claims';

export type ScheduleOneTime = { type: 'one_time'; at: string };
export type ScheduleDaily   = { type: 'daily';   hour: number; minute: number };
export type ScheduleWeekly  = { type: 'weekly';  weekday: number; hour: number; minute: number };
export type ScheduleMonthly = { type: 'monthly'; day: number; hour: number; minute: number };
export type Schedule = ScheduleOneTime | ScheduleDaily | ScheduleWeekly | ScheduleMonthly;

export type TaskRecipient =
  | { kind: 'commander' }
  | { kind: 'agent'; id: string; name: string }
  /** 外部通道目标（方案 A）：推送到指定消息实例的归属人主页会话。
   *  recipient 固定为 'owner'（主页会话 = 归属人），不放开任意会话，
   *  收窄攻击面。fire 时不建 PC 会话，走 messaging 幂等投递。 */
  | { kind: 'messaging'; instanceId: string; recipient: 'owner' };

export type TaskSkillRef = { id: string; name: string };
export type TaskConnectorRef = { id: string; name: string };
export type TaskMessagePart =
  | { type: 'text'; text: string }
  | { type: 'use'; kind: 'skill' | 'connector'; id: string; name: string };

export interface AutoTask {
  id: string;
  enabled: boolean;
  title?: string;
  content: string;                       // clean text, NO @ tokens
  recipient?: TaskRecipient;
  /** 每日简报任务标记：fire 时用 personal_context/briefing 组装
   *  「本体已确认事实 + 授权日历」生成简报文本，而非 content 原文。
   *  幂等键前缀 briefing:${taskId}:${日期}。仅 messaging recipient 有效。 */
  briefing?: boolean;
  /** Ordered composer content for tasks created by inline-chip aware clients.
   *  Legacy `skill` / `connector` remain as first-ref fallbacks for old clients. */
  message_parts?: TaskMessagePart[];
  skill?: TaskSkillRef;
  connector?: TaskConnectorRef;
  project_id?: string;
  schedule: Schedule;
  attachments?: string[];                // file names under <task_dir>/attachments/
  /** Device the task is bound to — only this machine fires the schedule.
   *  Every device can still read / edit the config (the file cloud-syncs).
   *  `device_id` is the MAC address of the bound device's first non-internal
   *  NIC; `device_name` is its hostname at bind time (display only). New
   *  tasks bind to their creator, and an explicit edit can rebind them to
   *  the device performing the update. */
  device_id?: string;
  device_name?: string;
  created_at: string;
  updated_at: string;
  last_run_at?: string;
  /** Manual runs are receipts only; last_run_at remains the scheduler baseline. */
  last_manual_run_at?: string;
  /** Hub 任务模板来源（FR-041）：只记录、不展示；指挥官容器路径不可写、不可改。 */
  template_origin?: TaskTemplateOrigin;
  /** 执行前复查依据（FR-038 / FR-053）：按保存时内容里留着的 Agent / Skill 标签生成。
   *  有这个字段才做复查；手建任务没有，行为不变。 */
  requirements?: TaskRequirements;
  /** 模板任务的启用时刻：调度基线取它，使「启用后从下一个时间点开始」（R7）。
   *  手建任务不写，保持「停用再启用会补一次」的既有行为。 */
  enabled_at?: string;
  /** 最近一次「到点未执行」；下一次成功执行后清除（FR-051）。 */
  last_skip?: TaskSkipRecord;
  /** 个人 Bot 例程的可选配置段（P1-B2）。缺失 = 既有自动任务，原路径与
   *  既有语义完全不变。有这一段时才按 Bot 归属、IANA 时区、漏跑策略与
   *  预授权派发，并写入机器本地的派发记录做触发点去重。 */
  personal_bot?: PersonalBotRoutineConfig;
}

export type PersonalBotRoutineMissedRunPolicy = 'skip' | 'run_once' | 'ask';

/** 个人 Bot 例程配置。新建默认暂停（前端不带 enabled 由调度侧决定）。 */
export interface PersonalBotRoutineConfig {
  /** Internal adoption/control. A3 owns mutations; renderer drafts cannot set it. */
  control?: { generation: number; configFingerprint: string; enabledBoundaryUtc?: string; handledThroughUtc?: string; olderSkippedRange?: { afterUtc: string; beforeUtc: string } };
  space_id?: string;
  /** 归属 Bot（稳定 Agent ID）。 */
  agentId: string;
  /** 绑定时设备的 IANA 时区；系统时区变化后暂停该例程待用户确认。 */
  timezone: string;
  /** 漏跑策略：默认跳过；只补最近一个触发点。 */
  missed_run_policy?: PersonalBotRoutineMissedRunPolicy;
  /** 用户显式确认过「关窗口也允许在后台触发」。 */
  background_confirmed?: boolean;
  /** 预授权范围引用（工作区/工具），派发前再校验一次。 */
  grant_refs?: string[];
}

/** 到点复查不通过时记下的原因；任务行据此显示「到点未执行：原因」。 */
export interface TaskSkipRecord {
  at: string;
  reason: 'requirements_not_ready';
  items: RefResolution[];
}

/** Hub 任务模板来源。`request_id` 同时是创建幂等键（FR-022）。 */
export interface TaskTemplateOrigin {
  template_id: string;
  version: string;
  request_id: string;
}

/** 模板任务的依赖声明；与 `templates.refs.resolve` 的入参同构。 */
export interface TaskRequirements {
  agent?: TemplateRef;
  /** Extra dependency refs. The frozen Hub contract permits Agent and Skill extras; field name is retained for storage compatibility. */
  skills: TemplateRef[];
  /** Legacy S5 draft field. Preserved when reading old tasks but ignored by execution;
   *  connector access follows the selected execution Agent. */
  connector_types?: string[];
}

function genTaskId(): string { return 'at_' + crypto.randomBytes(4).toString('hex'); }

/** Renderer-side helper: pre-allocate a task id so attachments can upload
 *  into its dir before the user hits "create". The id is also adopted by
 *  `createTask` when submitted. */
export function allocateDraftTaskId(): string { return genTaskId(); }

// ── Validation ────────────────────────────────────────────────────────────

const _VALID_TASK_ID_RE = /^at_[0-9a-f]{8}$/;
function _isValidTaskId(id: unknown): id is string {
  return typeof id === 'string' && _VALID_TASK_ID_RE.test(id);
}

function _isHM(h: unknown, m: unknown): boolean {
  return Number.isInteger(h) && (h as number) >= 0 && (h as number) <= 23
    && Number.isInteger(m) && (m as number) >= 0 && (m as number) <= 59;
}

function _isValidSchedule(s: any): s is Schedule {
  if (!s || typeof s !== 'object') return false;
  if (s.type === 'one_time') {
    if (typeof s.at !== 'string' || !s.at) return false;
    const d = new Date(s.at);
    return !Number.isNaN(d.getTime());
  }
  if (s.type === 'daily') return _isHM(s.hour, s.minute);
  if (s.type === 'weekly') {
    return _isHM(s.hour, s.minute)
      && Number.isInteger(s.weekday) && s.weekday >= 0 && s.weekday <= 6;
  }
  if (s.type === 'monthly') {
    return _isHM(s.hour, s.minute)
      && Number.isInteger(s.day) && s.day >= 1 && s.day <= 31;
  }
  return false;
}

function _isValidRecipient(r: any): r is TaskRecipient {
  if (!r || typeof r !== 'object') return false;
  if (r.kind === 'commander') return true;
  // Agent recipients carry both id (storage / cross-device) and name
  // (the bus router matches `@<name>`, not `@<id>`).
  if (r.kind === 'agent' && typeof r.id === 'string' && r.id
      && typeof r.name === 'string' && r.name) return true;
  // Messaging recipients: fixed owner home-chat target; instanceId required
  // and recipient must be exactly 'owner'（不放开任意会话，收窄攻击面）。
  if (r.kind === 'messaging' && typeof r.instanceId === 'string' && r.instanceId
      && r.recipient === 'owner') return true;
  return false;
}

function _isValidRef(r: any): r is { id: string; name: string } {
  return !!r && typeof r === 'object'
    && typeof r.id === 'string' && r.id
    && typeof r.name === 'string' && r.name;
}

function _normaliseMessageParts(value: unknown): TaskMessagePart[] | null {
  if (!Array.isArray(value) || !value.length || value.length > MAX_MESSAGE_PARTS) return null;
  const out: TaskMessagePart[] = [];
  let textLength = 0;
  let hasUse = false;
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') return null;
    if ((raw as any).type === 'text') {
      const text = (raw as any).text;
      if (typeof text !== 'string' || !text.length) return null;
      textLength += text.length;
      if (textLength > MAX_CONTENT_LEN) return null;
      out.push({ type: 'text', text });
      continue;
    }
    if ((raw as any).type !== 'use') return null;
    const kind = (raw as any).kind;
    if (kind !== 'skill' && kind !== 'connector') return null;
    if (!_isValidRef(raw)) return null;
    out.push({ type: 'use', kind, id: (raw as any).id, name: (raw as any).name });
    hasUse = true;
  }
  return hasUse ? out : null;
}

function _contentFromMessageParts(parts: TaskMessagePart[]): string {
  return parts
    .filter((part): part is Extract<TaskMessagePart, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function _isValidTaskShape(t: any): t is AutoTask {
  if (!t || typeof t !== 'object') return false;
  if (!_isValidTaskId(t.id)) return false;
  if (typeof t.content !== 'string') return false;
  if (typeof t.enabled !== 'boolean') return false;
  if (!_isValidSchedule(t.schedule)) return false;
  if (t.message_parts !== undefined && !_normaliseMessageParts(t.message_parts)) return false;
  if (t.attachments !== undefined) {
    if (!Array.isArray(t.attachments)) return false;
    if (t.attachments.some((n: any) => typeof n !== 'string' || !n)) return false;
  }
  return true;
}

// ── File IO (serialised per uid) ──────────────────────────────────────────

const _tails = new Map<string, Promise<unknown>>();
type SyncDirtyNotifier = (domain: string, relPath: string) => void;
let _syncDirtyNotifierForTest: SyncDirtyNotifier | null = null;
type SyncDeletedNotifier = (relPath: string) => void;
let _syncDeletedNotifierForTest: SyncDeletedNotifier | null = null;
let _markRanFailureForTest: Error | null = null;

export function _setSyncDirtyNotifierForTest(fn: SyncDirtyNotifier | null): void {
  _syncDirtyNotifierForTest = fn;
}

export function _setSyncDeletedNotifierForTest(fn: SyncDeletedNotifier | null): void {
  _syncDeletedNotifierForTest = fn;
}

export function _setMarkRanFailureForTest(error: Error | null): void {
  _markRanFailureForTest = error;
}

function _runExclusive<T>(uid: string, fn: () => Promise<T>): Promise<T> {
  const prev = _tails.get(uid) || Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  _tails.set(uid, next);
  return next;
}

async function _readOne(uid: string, taskId: string): Promise<AutoTask | null> {
  const loc = findAutoTaskLocation(uid, taskId);
  const cfg = loc?.configFile || globalAutoTaskLocation(uid, taskId).configFile;
  if (!fs.existsSync(cfg)) return null;
  try {
    const raw: any = await readJson(cfg);
    if (!raw || typeof raw !== 'object') return null;
    if (!_isValidTaskShape(raw)) return null;
    if (loc?.projectId && !raw.project_id) raw.project_id = loc.projectId;
    return raw;
  } catch (err) {
    log.warn(`read failed uid=${uid} id=${taskId}: ${(err as Error).message}`);
    return null;
  }
}

/** Host fence reader; never normalizes or repairs config. */
export function readPersonalBotRoutineTaskCurrent(uid: string, taskId: string): { task: AutoTask; file: string } | null {
  if (!_isValidTaskId(taskId)) return null;
  const loc = findAutoTaskLocation(uid, taskId);
  const file = loc?.configFile || globalAutoTaskLocation(uid, taskId).configFile;
  try {
    const task: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!_isValidTaskShape(task) || task.id !== taskId) return null;
    if (loc?.projectId && task.project_id && task.project_id !== loc.projectId) return null;
    return { task: { ...task, ...(loc?.projectId ? { project_id: loc.projectId } : {}) }, file: fs.realpathSync(file) };
  } catch { return null; }
}

/** Capture existing scheduler lifetime; no timer or new scheduler is created. */
export function capturePersonalBotRoutineSchedulerFence(): () => boolean {
  const epoch = _schedulerEpoch;
  return () => _started && _schedulerEpoch === epoch;
}

async function _writeOne(uid: string, task: AutoTask, isCurrent?: () => boolean): Promise<void> {
  if(isCurrent&&!isCurrent())throw new Error('routine_configuration_commit_cancelled');
  const loc = autoTaskLocationForTask(uid, task.id, task.project_id);
  const existing = findAutoTaskLocation(uid, task.id);
  const globalDraft = globalAutoTaskLocation(uid, task.id);
  // Attachments may be uploaded before config.json exists. Such drafts live
  // in the global task directory because project membership is only known on
  // submit; adopt that config-less directory when creating a project task.
  const prev = existing || (
    loc.projectId
    && loc.dir !== globalDraft.dir
    && fs.existsSync(globalDraft.dir)
    ? globalDraft
    : null
  );
  if (prev && prev.dir !== loc.dir && fs.existsSync(prev.dir)) {
    const prevRelPaths = _relFilesUnder(uid, prev.dir, prev.configRelPath);
    fs.mkdirSync(path.dirname(loc.dir), { recursive: true });
    if (!fs.existsSync(loc.dir)) {
      try { fs.renameSync(prev.dir, loc.dir); }
      catch {
        fs.cpSync(prev.dir, loc.dir, { recursive: true });
        fs.rmSync(prev.dir, { recursive: true, force: true });
      }
    } else {
      const srcAtt = prev.attachmentsDir;
      const dstAtt = loc.attachmentsDir;
      if (fs.existsSync(srcAtt)) {
        fs.mkdirSync(dstAtt, { recursive: true });
        for (const name of fs.readdirSync(srcAtt)) {
          const src = path.join(srcAtt, name);
          const dst = path.join(dstAtt, name);
          if (fs.existsSync(dst)) continue;
          try { fs.renameSync(src, dst); }
          catch { try { fs.copyFileSync(src, dst); fs.unlinkSync(src); } catch { /* best effort */ } }
        }
      }
      fs.rmSync(prev.dir, { recursive: true, force: true });
    }
    for (const relPath of prevRelPaths) _notifyDeleted(relPath);
  }
  fs.mkdirSync(loc.dir, { recursive: true });
  await writeJson(loc.configFile, task, isCurrent);
  _notifyDirty(loc.configRelPath);
}

// Sync engine dirty signal (lazy-require: `features/sync` is stripped from
// the open-source build). Auto tasks live in per-task directories, so a single path hint is
// enough to wake the sync debounce; the engine still scans the whole cloud tree.
function _notifyDirty(relPath: string): void {
  if (_syncDirtyNotifierForTest) {
    _syncDirtyNotifierForTest('auto_tasks', relPath);
    return;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const sync = null as { markDirty?: (domain: string, relPath: string) => void };
    sync?.markDirty?.('auto_tasks', relPath);
  } catch { /* features/sync stripped */ }
}

function _notifyDeleted(relPath: string): void {
  if (_syncDeletedNotifierForTest) {
    _syncDeletedNotifierForTest(relPath);
  }
}

function _relFilesUnder(uid: string, dir: string, fallback: string): string[] {
  if (!fs.existsSync(dir)) return [fallback];
  const out: string[] = [];
  const walk = (absDir: string) => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      const abs = path.join(absDir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) out.push(cloudRelForAbs(uid, abs));
    }
  };
  walk(dir);
  return out.length ? out : [fallback];
}

async function _readAll(uid: string): Promise<AutoTask[]> {
  const out: AutoTask[] = [];
  for (const loc of listAutoTaskLocations(uid)) {
    if (!_isValidTaskId(loc.taskId)) continue;
    const task = await _readOne(uid, loc.taskId);
    if (task) out.push(task);
  }
  // Newest-first by created_at — a brand-new task lands at the top so the
  // user sees what they just created without scrolling. Stable across
  // ticks because created_at is immutable (unlike last_run_at, which
  // would scramble the list every fire).
  out.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  return out;
}

// ── Public CRUD ───────────────────────────────────────────────────────────

export type TaskDraft = {
  schedule: Schedule;
  content: string;
  title?: string;
  enabled?: boolean;
  recipient?: TaskRecipient;
  /** 每日简报任务标记（见 AutoTask.briefing） */
  briefing?: boolean;
  message_parts?: TaskMessagePart[] | null;
  skill?: TaskSkillRef;
  connector?: TaskConnectorRef;
  project_id?: string | null;
  attachments?: string[];
  /** Hub 模板来源；创建时按 `request_id` 去重。 */
  template_origin?: TaskTemplateOrigin;
  /** 模板任务依赖声明；手建任务不传。 */
  requirements?: TaskRequirements;
  /** 个人 Bot 例程配置（P1-B2）；手建自动任务不传，语义不变。 */
  personal_bot?: Omit<PersonalBotRoutineConfig, 'control'> | null;
  // Caller-supplied id (renderer pre-allocates so attachments can upload
  // before submit). The pre-allocated id IS also the on-disk dir name.
  id?: string;
};

export type TaskUpdatePatch = Partial<TaskDraft> & {
  /** Semantic update-only flag. Device identifiers always come from main so
   *  renderer callers cannot bind a task to an arbitrary machine. */
  run_on_current_device?: boolean;
};

export type TaskError =
  | 'invalid_schedule'
  | 'invalid_content'
  | 'invalid_recipient'
  | 'invalid_message_parts'
  | 'invalid_skill'
  | 'invalid_connector'
  | 'invalid_project'
  | 'invalid_id'
  | 'not_found'
  | 'task_changed'
  | 'too_many_tasks'
  | 'invalid_template_origin'
  | 'invalid_requirements'
  | 'invalid_personal_bot'
  | 'routine_grants_unsupported'
  | 'routine_scope_unavailable'
  /** 模板单次任务的时间已经过去：启用被拒（FR-024）。 */
  | 'one_time_expired'
  /** 模板任务的依赖在启用 / 立即运行时不就绪；明细随结果返回（FR-050）。 */
  | 'requirements_not_ready';

type NormalisedFields = Omit<AutoTask, 'id' | 'created_at' | 'updated_at' | 'last_run_at' | 'enabled_at'>;

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TEMPLATE_REF_SOURCES = new Set(['builtin', 'hub']);
const TEMPLATE_REF_KINDS = new Set(['agent', 'skill', 'role_template']);

function _isValidTemplateOrigin(v: any): v is TaskTemplateOrigin {
  return !!v && typeof v === 'object'
    && typeof v.template_id === 'string' && v.template_id.length > 0 && v.template_id.length <= 128
    && typeof v.version === 'string' && v.version.length <= 64
    && typeof v.request_id === 'string' && REQUEST_ID_RE.test(v.request_id);
}

function _normaliseTemplateRef(v: any): TemplateRef | null {
  if (!v || typeof v !== 'object') return null;
  if (!TEMPLATE_REF_SOURCES.has(v.source) || !TEMPLATE_REF_KINDS.has(v.kind)) return null;
  if (typeof v.id !== 'string' || !v.id || v.id.length > 128) return null;
  const minVersion = v.compat && typeof v.compat.min_version === 'string' ? v.compat.min_version : undefined;
  return {
    source: v.source,
    kind: v.kind,
    id: v.id,
    ...(minVersion ? { compat: { min_version: minVersion } } : {}),
    ...(v.hub_availability === 'available' || v.hub_availability === 'missing'
      || v.hub_availability === 'disabled' || v.hub_availability === 'incompatible'
      || v.hub_availability === 'unknown'
      ? { hub_availability: v.hub_availability }
      : {}),
  };
}

/** requirements 归一化：Agent / Skill 走同一个 ref 校验；旧 connector_types 只保留以兼容已落盘任务。 */
function _normaliseRequirements(v: any): TaskRequirements | null {
  if (!v || typeof v !== 'object') return null;
  const agent = v.agent === undefined || v.agent === null ? undefined : _normaliseTemplateRef(v.agent);
  if (v.agent !== undefined && v.agent !== null && !agent) return null;
  const skills: TemplateRef[] = [];
  if (v.skills !== undefined) {
    if (!Array.isArray(v.skills) || v.skills.length > 32) return null;
    for (const raw of v.skills) {
      const ref = _normaliseTemplateRef(raw);
      if (!ref) return null;
      skills.push(ref);
    }
  }
  const connectorTypes: string[] = [];
  if (v.connector_types !== undefined) {
    if (!Array.isArray(v.connector_types) || v.connector_types.length > 32) return null;
    for (const raw of v.connector_types) {
      if (typeof raw !== 'string') return null;
      const type = raw.trim();
      if (type && !connectorTypes.includes(type)) connectorTypes.push(type);
    }
  }
  return {
    ...(agent ? { agent } : {}),
    skills,
    ...(v.connector_types !== undefined ? { connector_types: connectorTypes } : {}),
  };
}

/** IANA 时区名（`Area/Location`，也接受 `UTC`）。非法名会让例程在错误
 *  的时间触发，所以保存时就拒绝，而不是到点再猜。 */
function _isValidIanaTimezone(value: string): boolean {
  if (value === 'UTC') return true;
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z][A-Za-z0-9_+-]*)+$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function _normaliseDraft(d: TaskDraft): { ok: true; fields: NormalisedFields } | { ok: false; error: TaskError } {
  if (!_isValidSchedule(d.schedule)) return { ok: false, error: 'invalid_schedule' };
  let messageParts: TaskMessagePart[] | undefined;
  if (d.message_parts !== undefined && d.message_parts !== null) {
    const normalised = _normaliseMessageParts(d.message_parts);
    if (!normalised) return { ok: false, error: 'invalid_message_parts' };
    messageParts = normalised;
  }
  let content = messageParts
    ? _contentFromMessageParts(messageParts)
    : (typeof d.content === 'string' ? d.content.trim() : '');
  if (!content) return { ok: false, error: 'invalid_content' };
  // FR-042：超过上限就拒绝，不截断——截断会让用户以为保存了完整内容。
  if (content.length > MAX_CONTENT_LEN) return { ok: false, error: 'invalid_content' };
  let title = typeof d.title === 'string' ? d.title.trim() : '';
  title = limitNameDisplayText(title);
  const enabled = d.enabled === false ? false : true;
  const briefing = d.briefing === true;
  let recipient: TaskRecipient | undefined;
  if (d.recipient !== undefined) {
    if (!_isValidRecipient(d.recipient)) return { ok: false, error: 'invalid_recipient' };
    recipient = d.recipient;
  }
  let skill: TaskSkillRef | undefined;
  if (d.skill !== undefined) {
    if (!_isValidRef(d.skill)) return { ok: false, error: 'invalid_skill' };
    skill = { id: d.skill.id, name: d.skill.name };
  }
  let connector: TaskConnectorRef | undefined;
  if (d.connector !== undefined) {
    if (!_isValidRef(d.connector)) return { ok: false, error: 'invalid_connector' };
    connector = { id: d.connector.id, name: d.connector.name };
  }
  const projectId = typeof d.project_id === 'string' && d.project_id ? d.project_id : undefined;
  if (projectId && !safeId(projectId)) return { ok: false, error: 'invalid_project' };
  const attachments = Array.isArray(d.attachments)
    ? d.attachments.filter((n) => typeof n === 'string' && n.length > 0)
    : undefined;
  let templateOrigin: TaskTemplateOrigin | undefined;
  if (d.template_origin !== undefined && d.template_origin !== null) {
    if (!_isValidTemplateOrigin(d.template_origin)) return { ok: false, error: 'invalid_template_origin' };
    templateOrigin = {
      template_id: d.template_origin.template_id,
      version: d.template_origin.version,
      request_id: d.template_origin.request_id,
    };
  }
  let requirements: TaskRequirements | undefined;
  if (d.requirements !== undefined && d.requirements !== null) {
    const normalised = _normaliseRequirements(d.requirements);
    if (!normalised) return { ok: false, error: 'invalid_requirements' };
    requirements = normalised;
  }
  // 个人 Bot 例程（P1-B2）：可选段，缺失时既有自动任务语义完全不变。
  let personalBot: PersonalBotRoutineConfig | undefined;
  if ((d as TaskDraft).personal_bot !== undefined && (d as TaskDraft).personal_bot !== null) {
    const raw = (d as TaskDraft).personal_bot as PersonalBotRoutineConfig;
    const agentId = typeof raw?.agentId === 'string' ? raw.agentId.trim() : '';
    if (!safeId(agentId)) return { ok: false, error: 'invalid_personal_bot' };
    if (raw.space_id !== undefined && (typeof raw.space_id !== 'string' || !safeId(raw.space_id))) {
      return { ok: false, error: 'invalid_personal_bot' };
    }
    const timezone = typeof raw?.timezone === 'string' ? raw.timezone.trim() : '';
    if (!timezone || !_isValidIanaTimezone(timezone)) return { ok: false, error: 'invalid_personal_bot' };
    const policy: PersonalBotRoutineMissedRunPolicy = raw.missed_run_policy === 'run_once' || raw.missed_run_policy === 'ask'
      ? raw.missed_run_policy
      : 'skip';
    const grants = Array.isArray(raw.grant_refs)
      ? raw.grant_refs.filter((item): item is string => typeof item === 'string' && !!item).slice(0, 32)
      : [];
    personalBot = {
      agentId,
      timezone,
      ...(typeof raw.space_id === 'string' && safeId(raw.space_id) ? { space_id: raw.space_id } : {}),
      missed_run_policy: policy,
      ...(raw.background_confirmed === true ? { background_confirmed: true } : {}),
      ...(grants.length ? { grant_refs: grants } : {}),
    };
  }
  return {
    ok: true,
    fields: {
      enabled,
      content,
      schedule: d.schedule,
      ...(messageParts ? { message_parts: messageParts } : {}),
      ...(title ? { title } : {}),
      ...(recipient ? { recipient } : {}),
      ...(briefing ? { briefing: true } : {}),
      ...(skill ? { skill } : {}),
      ...(connector ? { connector } : {}),
      ...(projectId ? { project_id: projectId } : {}),
      ...(attachments && attachments.length ? { attachments } : {}),
      ...(templateOrigin ? { template_origin: templateOrigin } : {}),
      ...(requirements ? { requirements } : {}),
      ...(personalBot ? { personal_bot: personalBot } : {}),
    },
  };
}

async function _projectAllowsRecipientAgent(uid: string, fields: NormalisedFields): Promise<boolean> {
  const projectId = fields.project_id;
  const recipient = fields.recipient;
  if (!recipient || recipient.kind !== 'agent') return true;
  if (!isAgentChatDispatchable(await getAgentDispatchPolicy(uid, recipient.id))) return false;
  const agent = await getAgentForChatDispatch(uid, recipient.id);
  if (!isAgentChatDispatchable(agent)) return false;
  if (!projectId) return true;
  if (!fs.existsSync(projectMetaFile(uid, projectId))) return true;
  const raw: any = await readJson(projectBindingsFile(uid, projectId));
  const allowed = Array.isArray(raw?.agents)
    ? raw.agents.filter((id: any) => typeof id === 'string' && id)
    : [];
  return allowed.includes(recipient.id);
}

export async function listTasks(uid: string, opts?: { projectId?: string | null }): Promise<AutoTask[]> {
  return _runExclusive(uid, async () => {
    const all = await _readAll(uid);
    if (!opts) return all;
    if (opts.projectId === null) return all.filter((t) => !t.project_id);
    if (typeof opts.projectId === 'string' && opts.projectId) {
      const pid = opts.projectId;
      return all.filter((t) => t.project_id === pid);
    }
    return all;
  });
}

/** Display-only enrichment. Raw listTasks remains the scheduler/config reader.
 * Release the config owner before any ledger, Run or root proof work. */
export type AutoTaskDisplay = AutoTask & {routineStatus?: import('./personal_bot').PersonalBotRoutineRunProjection};
export async function listTasksForDisplay(uid:string,opts?:{projectId?:string|null;agentId?:string}):Promise<AutoTaskDisplay[]> {
  const inScope=(tasks:AutoTask[])=>opts?.agentId?tasks.filter(task=>task.personal_bot?.agentId===opts.agentId):tasks;
  const account=captureSessionAccountGuard(uid),selected=inScope(await listTasks(uid,opts));account();
  if(!selected.some(task=>task.personal_bot))return selected;
  for(const task of selected){
    if(!task.personal_bot)continue;
    try{await reconcilePersonalBotRoutineRuns(uid,task.id);}catch{account();/* Keep unreadable history visible below. */}
    account();
  }
  const tasks=inScope(await listTasks(uid,opts));account();
  const {runs,issues}=await (await import('./personal_bot_routine_runs')).readRoutineLedger(uid);account();
  const projection=await import('./personal_bot');
  const result:AutoTaskDisplay[]=[];
  for(const task of tasks){
    account();const latest=task.personal_bot?projection.latestPersonalBotRoutineRun(runs,task.id):undefined;
    if(!latest){result.push(task);continue;}
    const status=await projection.projectRoutineReceipt(uid,latest);account();
    result.push({...task,routineStatus:issues.length?{...status,phase:'awaiting_reconciliation',executionStatus:undefined,executionStartedAt:undefined,rootTaskId:undefined,conversationId:undefined}:status});
  }
  return result;
}

export async function getTask(uid: string, taskId: string): Promise<AutoTask | null> {
  if (!_isValidTaskId(taskId)) return null;
  return _runExclusive(uid, () => _readOne(uid, taskId));
}

/** Own-field absence is legacy; every present persisted value is decoded,
 * never coerced or repaired by enable/metadata writes. */
function _validRoutineControl(value:unknown):value is NonNullable<PersonalBotRoutineConfig['control']>{
  const plain=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)
    &&(Object.getPrototypeOf(v)===Object.prototype||Object.getPrototypeOf(v)===null);
  const own=(v:object,k:string)=>Object.prototype.hasOwnProperty.call(v,k);
  const utc=(v:unknown):v is string=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
  if(!plain(value)||Object.keys(value).some(k=>!['generation','configFingerprint','enabledBoundaryUtc','handledThroughUtc','olderSkippedRange'].includes(k))
    ||!own(value,'generation')||typeof value.generation!=='number'||!Number.isSafeInteger(value.generation)||value.generation<1
    ||!own(value,'configFingerprint')||typeof value.configFingerprint!=='string'||!/^[a-f0-9]{64}$/.test(value.configFingerprint))return false;
  for(const key of ['enabledBoundaryUtc','handledThroughUtc'])if(own(value,key)&&!utc(value[key]))return false;
  if(own(value,'olderSkippedRange')){
    const range=value.olderSkippedRange;
    if(!plain(range)||Object.keys(range).sort().join(',')!=='afterUtc,beforeUtc'||!utc(range.afterUtc)||!utc(range.beforeUtc)||range.afterUtc>=range.beforeUtc)return false;
  }
  return true;
}
/** Internal control is derived after normalization/device binding, never from drafts.
 * Config queue only; no ledger/dispatch work is performed here. */
async function _prepareRoutineControl(uid:string,next:AutoTask,previous?:AutoTask,enableRequested=false):Promise<TaskError|null>{
  if(!next.personal_bot)return null;
  const dispatcher=await import('./personal_bot_routine_dispatch');
  const hasOldControl=!!previous?.personal_bot&&Object.prototype.hasOwnProperty.call(previous.personal_bot,'control');
  const old=previous?.personal_bot?.control;
  if(hasOldControl&&!_validRoutineControl(old))return 'routine_scope_unavailable';
  const fp=dispatcher.personalBotRoutineConfigFingerprint(next);
  const executableChanged=!previous?.personal_bot || fp!==dispatcher.personalBotRoutineConfigFingerprint(previous);
  const enabling=next.enabled&&(!previous?.enabled||!hasOldControl&&enableRequested);
  if(next.personal_bot.grant_refs?.length&&(executableChanged||enabling||enableRequested))return 'routine_grants_unsupported';
  if(executableChanged||enabling||!previous){
    try{const current=await dispatcher.validatePersonalBotRoutineTask(uid,next);current();}catch{return 'routine_scope_unavailable';}
  }
  if(!previous){next.enabled=false;next.personal_bot.control={generation:1,configFingerprint:fp};}
  else if(!hasOldControl){
    // Legacy is adopted only by explicit enable, never by metadata save.
    if(next.enabled&&enabling)next.personal_bot.control={generation:1,configFingerprint:fp,enabledBoundaryUtc:new Date().toISOString()};
    else delete next.personal_bot.control;
  }else if(executableChanged||enabling){
    next.personal_bot.control={generation:old!.generation+1,configFingerprint:fp,...(next.enabled?{enabledBoundaryUtc:new Date().toISOString()}:{})};
  }else next.personal_bot.control={...old!};
  return null;
}

function taskAssistantIds(task: Pick<AutoTask, 'recipient' | 'personal_bot'>): string[] {
  return [...new Set([
    ...(task.recipient?.kind === 'agent' ? [task.recipient.id] : []),
    ...(task.personal_bot?.agentId ? [task.personal_bot.agentId] : []),
  ])].sort();
}

function taskMutationAdmissionIds(current: AutoTask, patch: TaskUpdatePatch): string[] {
  const next = {
    recipient: patch.recipient !== undefined ? patch.recipient : current.recipient,
    personal_bot: patch.personal_bot === null ? undefined : patch.personal_bot ?? current.personal_bot,
  };
  const oldIds = taskAssistantIds(current);
  return taskAssistantIds(next).filter(id => patch.enabled === true || !oldIds.includes(id));
}

/** Lifecycle -> original uid queue, never its inverse. Recompute the new
 * dependencies after waiting for the queue; restart lock selection if needed.
 * Pause/history mutations have no new execution dependency to admit. */
async function withTaskLifecycleMutation<T>(
  uid: string, taskId: string, patch: TaskUpdatePatch, operation: (current: AutoTask | null) => Promise<T>,
): Promise<T> {
  const retry = Symbol('routine binding changed');
  for (;;) {
    const before = await _readOne(uid, taskId);
    const ids = before ? taskMutationAdmissionIds(before, patch) : [];
    const result = await withAssistantLifecycleAdmissions(uid, ids, () =>
      _runExclusive(uid, async () => {
        const current = await _readOne(uid, taskId);
        if (current && taskMutationAdmissionIds(current, patch).some(id => !ids.includes(id))) return retry;
        return operation(current);
      }));
    if (result !== retry) return result as T;
  }
}

async function routineEntriesStrict(dir: string): Promise<fs.Dirent[]> {
  try { return await fsp.readdir(dir, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

/** Compact owner query: no scheduler/recovery, display normalizer, caches or
 * skip-on-error location helper. Read every config, including duplicate IDs. */
export async function listAssistantRoutineReferencesStrict(uid: string, agentId: string): Promise<Array<{ id: string; enabled: boolean }>> {
  const roots = [userAutoTasksDir(uid)];
  for (const project of await routineEntriesStrict(userProjectsDir(uid))) {
    if (project.isDirectory() && safeId(project.name)) roots.push(projectAutoTasksDir(uid, project.name));
  }
  const seen = new Map<string, string>();
  const references = new Map<string, { id: string; enabled: boolean }>();
  for (const root of roots) {
    for (const entry of await routineEntriesStrict(root)) {
      if (!entry.name.startsWith('at_')) continue;
      if (!_isValidTaskId(entry.name) || !entry.isDirectory()) throw new Error('invalid routine reference directory');
      const file = path.join(root, entry.name, 'config.json');
      let text: string;
      try { text = await fsp.readFile(file, 'utf8'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      const raw = JSON.parse(text);
      if (!_isValidTaskShape(raw) || raw.id !== entry.name
          || (raw.recipient !== undefined && (!_isValidRecipient(raw.recipient)
            || (raw.recipient.kind === 'agent' && !safeId(raw.recipient.id))))
          || (raw.personal_bot !== undefined && (!raw.personal_bot || typeof raw.personal_bot !== 'object'
            || Array.isArray(raw.personal_bot) || !safeId(raw.personal_bot.agentId)
            || typeof raw.personal_bot.timezone !== 'string' || !_isValidIanaTimezone(raw.personal_bot.timezone)
            || (raw.personal_bot.space_id !== undefined && !safeId(raw.personal_bot.space_id))
            || (raw.personal_bot.control !== undefined && !_validRoutineControl(raw.personal_bot.control))
            || (raw.personal_bot.missed_run_policy !== undefined && !['skip', 'run_once', 'ask'].includes(raw.personal_bot.missed_run_policy))
            || (raw.personal_bot.background_confirmed !== undefined && typeof raw.personal_bot.background_confirmed !== 'boolean')
            || (raw.personal_bot.grant_refs !== undefined && (!Array.isArray(raw.personal_bot.grant_refs)
              || raw.personal_bot.grant_refs.some((id: unknown) => typeof id !== 'string' || !id)))))) {
        throw new Error('invalid assistant routine reference');
      }
      const identity = JSON.stringify({ enabled: raw.enabled, recipient: raw.recipient, personal_bot: raw.personal_bot });
      if (seen.has(raw.id) && seen.get(raw.id) !== identity) throw new Error('ambiguous assistant routine reference');
      seen.set(raw.id, identity);
      if (taskAssistantIds(raw).includes(agentId)) references.set(raw.id, { id: raw.id, enabled: raw.enabled });
    }
  }
  return [...references.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export async function createTask(
  uid: string, draft: TaskDraft,
): Promise<{ ok: true; task: AutoTask } | { ok: false; error: TaskError }> {
  draft = structuredClone(draft);
  const norm = _normaliseDraft(draft);
  if (!norm.ok) return { ok: false, error: (norm as { error: TaskError }).error };
  const desiredId = draft.id !== undefined
    ? (_isValidTaskId(draft.id) ? draft.id : null)
    : genTaskId();
  if (desiredId === null) return { ok: false, error: 'invalid_id' };
  return withAssistantLifecycleAdmissions(uid, taskAssistantIds(norm.fields), () => _runExclusive(uid, async () => {
    const all = await _readAll(uid);
    // FR-022：同一次创建操作的重试按 request_id 返回已有任务，不再建第二个。
    const requestId = norm.fields.template_origin?.request_id;
    if (requestId) {
      const existing = all.find((t) => t.template_origin?.request_id === requestId);
      if (existing) return { ok: true as const, task: existing };
    }
    if (all.length >= MAX_TASKS_PER_USER) {
      log.warn(`task create rejected uid=${uid} reason=too_many_tasks count=${all.length} cap=${MAX_TASKS_PER_USER}`);
      return { ok: false as const, error: 'too_many_tasks' as const };
    }
    if (all.some((t) => t.id === desiredId)) {
      log.warn(`task create id collision uid=${uid} id=${desiredId}`);
      return { ok: false as const, error: 'too_many_tasks' as const };
    }
    if (!await _projectAllowsRecipientAgent(uid, norm.fields)) {
      return { ok: false as const, error: 'invalid_recipient' as const };
    }
    const now = nowIso();
    const device = getCurrentDevice();
    const task: AutoTask = {
      id: desiredId,
      ...norm.fields,
      ...(device.id ? { device_id: device.id } : {}),
      device_name: device.name,
      created_at: now,
      updated_at: now,
    };
    if(task.personal_bot){const error=await _prepareRoutineControl(uid,task);if(error)return {ok:false as const,error};}
    // 模板任务的单次时间已经过去：建也不给建（用户必须重选日期，FR-024 / P7）。
    if (task.template_origin && _templateEnableBlocked(task)) {
      return { ok: false as const, error: 'one_time_expired' as const };
    }
    // 模板任务默认建好即停用；若调用方直接建为启用，启用时刻就是创建时刻（R7）。
    if (task.template_origin && task.enabled) task.enabled_at = now;
    await _writeOne(uid, task);
    log.info(`task created uid=${uid} id=${task.id} type=${task.schedule.type} project=${task.project_id || '-'} attachments=${(task.attachments || []).length} device=${device.name}`);
    _scheduleTask(uid, task);
    return { ok: true as const, task };
  }));
}

export async function updateTask(
  uid: string, taskId: string, patch: TaskUpdatePatch,
): Promise<{ ok: true; task: AutoTask } | { ok: false; error: TaskError }> {
  if (!_isValidTaskId(taskId)) return { ok: false, error: 'invalid_id' };
  patch = structuredClone(patch);
  return withTaskLifecycleMutation(uid, taskId, patch, async (cur) => {
    if (!cur) return { ok: false as const, error: 'not_found' as const };
    const legacyMessageChanged = patch.content !== undefined
      || patch.skill !== undefined
      || patch.connector !== undefined;
    const messageParts = patch.message_parts === null
      ? undefined
      : (patch.message_parts !== undefined
          ? patch.message_parts
          : (legacyMessageChanged ? undefined : cur.message_parts));
    const merged: TaskDraft = {
      schedule: patch.schedule ? patch.schedule : cur.schedule,
      content: typeof patch.content === 'string' ? patch.content : cur.content,
      title: typeof patch.title === 'string' ? patch.title : cur.title,
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled,
      recipient: patch.recipient !== undefined ? patch.recipient : cur.recipient,
      briefing: typeof patch.briefing === 'boolean' ? patch.briefing : cur.briefing,
      message_parts: messageParts,
      // Explicit `null` in the patch clears the field; `undefined` keeps
      // the current value. Mirrors the chip close-button on the renderer.
      skill: patch.skill === null ? undefined : (patch.skill !== undefined ? patch.skill : cur.skill),
      connector: patch.connector === null ? undefined : (patch.connector !== undefined ? patch.connector : cur.connector),
      project_id: patch.project_id === null
        ? undefined
        : (typeof patch.project_id === 'string' ? patch.project_id : cur.project_id),
      attachments: patch.attachments !== undefined ? patch.attachments : cur.attachments,
      // 来源一经写入不可改（FR-041）：patch 只能给还没有来源的任务补写。
      template_origin: cur.template_origin ?? patch.template_origin ?? undefined,
      requirements: patch.requirements !== undefined ? patch.requirements : cur.requirements,
      // 个人 Bot 例程配置只有在 patch 明确给出时才写：`null` 表示摘掉绑定，
      // `undefined` 保持原值（与其它可选字段同语义）。
      personal_bot: patch.personal_bot === null
        ? undefined
        : (patch.personal_bot !== undefined ? patch.personal_bot : cur.personal_bot),
    };
    const norm = _normaliseDraft(merged);
    if (!norm.ok) return { ok: false as const, error: (norm as { error: TaskError }).error };
    if (!await _projectAllowsRecipientAgent(uid, norm.fields)) {
      return { ok: false as const, error: 'invalid_recipient' as const };
    }
    const next: AutoTask = {
      ...cur,
      ...norm.fields,
      updated_at: nowIso(),
    };
    if (patch.run_on_current_device === true) {
      const device = getCurrentDevice();
      if (device.id) {
        next.device_id = device.id;
        next.device_name = device.name;
      } else {
        log.warn(`task device rebind skipped uid=${uid} id=${taskId} reason=missing_device_id`);
      }
    }
    if(patch.personal_bot===null){delete next.personal_bot;next.enabled=false;}
    else if(next.personal_bot){const error=await _prepareRoutineControl(uid,next,cur,patch.enabled===true);if(error)return {ok:false as const,error};}
    // R7：只对模板任务，停用 → 启用时把「启用时刻」记下来作为调度基线。
    if (cur.template_origin && !cur.enabled && next.enabled) {
      const blocked = _templateEnableBlocked(next);
      if (blocked) return { ok: false as const, error: blocked };
      next.enabled_at = nowIso();
    }
    // Strip optional fields when they normalised away.
    if (!norm.fields.title) delete next.title;
    if (!norm.fields.recipient) delete next.recipient;
    if (!norm.fields.message_parts) delete next.message_parts;
    if (!norm.fields.skill) delete next.skill;
    if (!norm.fields.connector) delete next.connector;
    if (!norm.fields.project_id) delete next.project_id;
    if (!norm.fields.attachments) delete next.attachments;
    await _writeOne(uid, next);
    log.info(`task updated uid=${uid} id=${taskId}`);
    _scheduleTask(uid, next);
    return { ok: true as const, task: next };
  });
}

export async function deleteTask(uid: string, taskId: string): Promise<{ ok: boolean }> {
  if (!_isValidTaskId(taskId)) return { ok: false };
  return _runExclusive(uid, async () => {
    const loc = findAutoTaskLocation(uid, taskId);
    if (!loc || !fs.existsSync(loc.dir)) return { ok: false };
    const relPaths = _relFilesUnder(uid, loc.dir, loc.configRelPath);
    try {
      fs.rmSync(loc.dir, { recursive: true, force: true });
      for (const relPath of relPaths) _notifyDeleted(relPath);
      log.info(`task deleted uid=${uid} id=${taskId}`);
      _cancelTimer(taskId);
      return { ok: true };
    } catch (err) {
      log.warn(`task delete failed uid=${uid} id=${taskId}: ${(err as Error).message}`);
      return { ok: false };
    }
  });
}

export async function setTaskEnabled(
  uid: string, taskId: string, enabled: boolean,
  options?: {
    assertCurrent?: () => void;
    expected?: { enabled: boolean; updatedAt?: string; deviceId?: string };
    consent?: { agentId: string; generation?: number; background: true; missed: PersonalBotRoutineMissedRunPolicy };
  },
): Promise<{ ok: true; task: AutoTask } | { ok: false; error: TaskError }> {
  if (!_isValidTaskId(taskId)) return { ok: false, error: 'invalid_id' };
  return withTaskLifecycleMutation(uid, taskId, { enabled: !!enabled }, async (cur) => {
    options?.assertCurrent?.();
    if (!cur) return { ok: false as const, error: 'not_found' as const };
    const expected = options?.expected;
    if (expected && (expected.enabled !== cur.enabled || expected.updatedAt !== cur.updated_at || expected.deviceId !== cur.device_id)) {
      return { ok: false as const, error: 'task_changed' as const };
    }
    const next: AutoTask = { ...cur, enabled: !!enabled, updated_at: nowIso() };
    const consent = options?.consent;
    if (consent !== undefined) {
      if (!enabled || cur.enabled || !next.personal_bot || !expected?.updatedAt || !expected.deviceId
        || !options?.assertCurrent || consent?.background !== true || !['skip', 'ask', 'run_once'].includes(consent.missed)) {
        return { ok: false as const, error: 'invalid_personal_bot' as const };
      }
      if (cur.device_id !== getCurrentDevice().id || consent.agentId !== next.personal_bot.agentId
        || consent.generation !== next.personal_bot.control?.generation) {
        return { ok: false as const, error: 'task_changed' as const };
      }
      next.personal_bot = { ...next.personal_bot, background_confirmed: true, missed_run_policy: consent.missed };
    }
    if(next.personal_bot){const error=await _prepareRoutineControl(uid,next,cur,enabled);if(error)return {ok:false as const,error};}
    if (cur.template_origin && !cur.enabled && enabled) {
      const blocked = _templateEnableBlocked(next);
      if (blocked) return { ok: false as const, error: blocked };
      // FR-050：依赖不就绪就不许启用，返回明细让用户去补。
      const reqState = await _taskRequirementsState(uid, cur);
      const issues = reqState ? _requirementsIssue(reqState) : [];
      if (issues.length) return { ok: false as const, error: 'requirements_not_ready' as const, items: issues };
      next.enabled_at = nowIso();
    }
    const assertCurrent = options?.assertCurrent;
    await _writeOne(uid, next, assertCurrent && (() => { assertCurrent(); return true; }));
    _scheduleTask(uid, next);
    return { ok: true as const, task: next };
  });
}

// ── Commander `<auto-task>` container ────────────────────────────────────
//
// Mutations requested by the commander use a structural block, parallel to
// `<agent>` / `<skill>`. The model never writes `config.json` directly; it
// emits this container and the bus applies it through the same CRUD functions
// used by the renderer.

const AUTO_TASK_OPEN_TAG = '<auto-task>';
const AUTO_TASK_CLOSE_TAG = '</auto-task>';
const AUTO_TASK_CHILD_RE = (tag: string) => new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`);

export type AutoTaskContainerAction = 'create' | 'update' | 'delete' | 'enable' | 'disable';

export interface AutoTaskContainerExtracted {
  action?: AutoTaskContainerAction;
  taskId?: string;
  updates: Partial<TaskDraft>;
}

export interface AutoTaskContainerResult {
  ok: boolean;
  kind?: 'created' | 'updated' | 'deleted' | 'enabled' | 'disabled';
  task?: AutoTask;
  taskId?: string;
  title?: string;
  error?: string;
}

export interface AutoTaskContainerApplyOptions {
  /** Conversation whose current message attachments should be copied into
   *  the task's attachment directory when `<attachments>` is present. */
  sourceAttachmentCid?: string;
}

function _childText(inner: string, tag: string): string | undefined {
  const m = inner.match(AUTO_TASK_CHILD_RE(tag));
  return m ? m[1].trim() : undefined;
}

function _parseJsonChild<T>(inner: string, tag: string): T | undefined {
  const raw = _childText(inner, tag);
  if (raw === undefined || raw === '') return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    log.warn(`<auto-task><${tag}> JSON parse failed: ${(err as Error).message}`);
    return undefined;
  }
}

function _parseMaybeClearableRef<T>(inner: string, tag: string): T | null | undefined {
  const raw = _childText(inner, tag);
  if (raw === undefined) return undefined;
  if (raw === '') return null;
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    log.warn(`<auto-task><${tag}> JSON parse failed: ${(err as Error).message}`);
    return undefined;
  }
}

function _parseAutoTaskAction(raw: string | undefined): AutoTaskContainerAction | undefined {
  const v = String(raw || '').trim().toLowerCase().replace(/_/g, '-');
  if (v === 'create') return 'create';
  if (v === 'update' || v === 'edit') return 'update';
  if (v === 'delete' || v === 'remove') return 'delete';
  if (v === 'enable') return 'enable';
  if (v === 'disable') return 'disable';
  return undefined;
}

function _parseAutoTaskBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  return undefined;
}

function _parseAutoTaskContainer(inner: string): AutoTaskContainerExtracted {
  const updates: Partial<TaskDraft> = {};
  const action = _parseAutoTaskAction(_childText(inner, 'action'));
  const taskId = _childText(inner, 'task_id');
  const title = _childText(inner, 'title');
  const content = _childText(inner, 'content');
  const projectId = _childText(inner, 'project_id');
  const enabled = _parseAutoTaskBool(_childText(inner, 'enabled'));
  const schedule = _parseJsonChild<Schedule>(inner, 'schedule');
  const recipient = _parseJsonChild<TaskRecipient>(inner, 'recipient');
  const skill = _parseMaybeClearableRef<TaskSkillRef>(inner, 'skill');
  const connector = _parseMaybeClearableRef<TaskConnectorRef>(inner, 'connector');
  const attachments = _parseJsonChild<string[]>(inner, 'attachments');

  if (title !== undefined) updates.title = title;
  if (content !== undefined) updates.content = content;
  if (enabled !== undefined) updates.enabled = enabled;
  if (schedule !== undefined) updates.schedule = schedule;
  if (recipient !== undefined) updates.recipient = recipient;
  if (skill !== undefined) updates.skill = skill as any;
  if (connector !== undefined) updates.connector = connector as any;
  if (projectId !== undefined) updates.project_id = projectId || null;
  if (Array.isArray(attachments)) {
    updates.attachments = attachments
      .map((name) => _sanitiseFilename(String(name || '')))
      .filter((name) => !!name);
  }

  return {
    ...(action ? { action } : {}),
    ...(taskId && _isValidTaskId(taskId) ? { taskId } : {}),
    updates,
  };
}

export function extractAutoTaskContainers(
  text: string,
): { cleanText: string; containers: AutoTaskContainerExtracted[] } {
  if (!text || text.indexOf(AUTO_TASK_OPEN_TAG) < 0) return { cleanText: text, containers: [] };
  const ranges = findOuterTagRanges(text, 'auto-task');
  if (!ranges.length) return { cleanText: text, containers: [] };
  const containers: AutoTaskContainerExtracted[] = [];
  let cleaned = '';
  let cursor = 0;
  for (const [s, e] of ranges) {
    cleaned += text.slice(cursor, s);
    const block = text.slice(s, e);
    if (block.startsWith(AUTO_TASK_OPEN_TAG) && block.endsWith(AUTO_TASK_CLOSE_TAG)) {
      const inner = block.slice(AUTO_TASK_OPEN_TAG.length, block.length - AUTO_TASK_CLOSE_TAG.length);
      containers.push(_parseAutoTaskContainer(inner));
    }
    cursor = e;
  }
  cleaned += text.slice(cursor);
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText: cleaned, containers };
}

function _autoTaskResultTitle(task: AutoTask | null | undefined, fallbackId: string): string {
  const title = String(task?.title || '').trim();
  if (title) return title;
  const content = String(task?.content || '').trim();
  if (content) return content.slice(0, 40);
  return fallbackId;
}

export async function applyAutoTaskContainerFromCommander(
  uid: string,
  container: AutoTaskContainerExtracted,
  opts: AutoTaskContainerApplyOptions = {},
): Promise<AutoTaskContainerResult> {
  const action = container.action || (container.taskId ? 'update' : 'create');
  const taskId = container.taskId || '';
  try {
    if (action === 'create') {
      const result = await createTask(uid, container.updates as TaskDraft);
      if (!result.ok) return { ok: false, error: (result as { error: string }).error };
      await _stageContainerAttachments(uid, result.task.id, container, opts);
      return {
        ok: true,
        kind: 'created',
        task: result.task,
        taskId: result.task.id,
        title: _autoTaskResultTitle(result.task, result.task.id),
      };
    }
    if (!taskId) return { ok: false, error: 'task_id_required' };
    if (action === 'delete') {
      const before = await getTask(uid, taskId);
      const result = await deleteTask(uid, taskId);
      if (!result.ok) return { ok: false, error: 'not_found' };
      return {
        ok: true,
        kind: 'deleted',
        taskId,
        title: _autoTaskResultTitle(before, taskId),
      };
    }
    if (action === 'enable' || action === 'disable') {
      const result = await setTaskEnabled(uid, taskId, action === 'enable');
      if (!result.ok) return { ok: false, error: (result as { error: string }).error };
      return {
        ok: true,
        kind: action === 'enable' ? 'enabled' : 'disabled',
        task: result.task,
        taskId,
        title: _autoTaskResultTitle(result.task, taskId),
      };
    }
    if (!Object.keys(container.updates).length) return { ok: false, error: 'empty_update' };
    const result = await updateTask(uid, taskId, container.updates);
    if (!result.ok) return { ok: false, error: (result as { error: string }).error };
    await _stageContainerAttachments(uid, taskId, container, opts);
    return {
      ok: true,
      kind: 'updated',
      task: result.task,
      taskId,
      title: _autoTaskResultTitle(result.task, taskId),
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message || String(err) };
  }
}

async function _stageContainerAttachments(
  uid: string,
  taskId: string,
  container: AutoTaskContainerExtracted,
  opts: AutoTaskContainerApplyOptions,
): Promise<void> {
  if (!_isValidTaskId(taskId)) return;
  const names = Array.isArray(container.updates.attachments)
    ? container.updates.attachments.map((name) => _sanitiseFilename(name)).filter((name) => !!name)
    : [];
  if (!names.length || !opts.sourceAttachmentCid) return;
  await warmConversationSpace(uid, opts.sourceAttachmentCid);
  const srcDir = chatAttachmentDirForConversation(uid, opts.sourceAttachmentCid, null, cachedConversationSpace(uid, opts.sourceAttachmentCid) || null);
  const loc = findAutoTaskLocation(uid, taskId) || globalAutoTaskLocation(uid, taskId);
  const destDir = loc.attachmentsDir;
  if (!fs.existsSync(srcDir)) return;
  try { fs.mkdirSync(destDir, { recursive: true }); } catch { return; }
  for (const name of names) {
    const src = path.join(srcDir, name);
    if (!fs.existsSync(src)) continue;
    try {
      fs.copyFileSync(src, path.join(destDir, name));
      _notifyDirty(`${loc.attachmentsRelBase}/${name}`);
    } catch (err) {
      log.warn(`container attachment stage failed uid=${uid} id=${taskId} name=${name}: ${(err as Error).message}`);
    }
  }
}

async function _markRan(uid: string, taskId: string, atIso: string, alsoDisable: boolean): Promise<void> {
  if (!_isValidTaskId(taskId)) return;
  if (_markRanFailureForTest) throw _markRanFailureForTest;
  await _runExclusive(uid, async () => {
    const cur = await _readOne(uid, taskId);
    if (!cur) return;
    const next: AutoTask = {
      ...cur,
      last_run_at: atIso,
      ...(alsoDisable ? { enabled: false } : {}),
    };
    // 成功执行后清除上次的「到点未执行」，任务行不再挂着旧原因（FR-051）。
    if (next.last_skip) delete next.last_skip;
    await _writeOne(uid, next);
  });
}

// ── Attachment management ────────────────────────────────────────────────

export async function listAttachments(uid: string, taskId: string): Promise<string[]> {
  if (!_isValidTaskId(taskId)) return [];
  const dir = (findAutoTaskLocation(uid, taskId) || globalAutoTaskLocation(uid, taskId)).attachmentsDir;
  if (!fs.existsSync(dir)) return [];
  try {
    return fs.readdirSync(dir).filter((n) => {
      if (n.startsWith('.')) return false;
      try { return fs.statSync(path.join(dir, n)).isFile(); }
      catch { return false; }
    });
  } catch {
    return [];
  }
}

export async function uploadAttachment(
  uid: string, taskId: string, name: string, buf: Buffer,
): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  if (!_isValidTaskId(taskId)) return { ok: false, error: 'invalid_task_id' };
  const safe = _sanitiseFilename(name);
  if (!safe) return { ok: false, error: 'invalid_name' };
  const loc = findAutoTaskLocation(uid, taskId) || globalAutoTaskLocation(uid, taskId);
  const dir = loc.attachmentsDir;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, safe), buf);
    _notifyDirty(`${loc.attachmentsRelBase}/${safe}`);
    log.info(`attachment uploaded uid=${uid} id=${taskId} name=${safe} bytes=${buf.length}`);
    return { ok: true, name: safe };
  } catch (err) {
    log.warn(`attachment upload failed uid=${uid} id=${taskId} name=${safe}: ${(err as Error).message}`);
    return { ok: false, error: (err as Error).message };
  }
}

export async function deleteAttachment(uid: string, taskId: string, name: string): Promise<{ ok: boolean }> {
  if (!_isValidTaskId(taskId)) return { ok: false };
  const safe = _sanitiseFilename(name);
  if (!safe) return { ok: false };
  const loc = findAutoTaskLocation(uid, taskId) || globalAutoTaskLocation(uid, taskId);
  const target = path.join(loc.attachmentsDir, safe);
  try {
    if (fs.existsSync(target)) fs.unlinkSync(target);
    _notifyDeleted(`${loc.attachmentsRelBase}/${safe}`);
    return { ok: true };
  } catch (err) {
    log.warn(`attachment delete failed uid=${uid} id=${taskId} name=${safe}: ${(err as Error).message}`);
    return { ok: false };
  }
}

function _sanitiseFilename(name: string): string {
  if (typeof name !== 'string') return '';
  // Attachment names can cross OS boundaries through IPC and cloud-synced
  // task configs. Treat both separator styles as directory boundaries before
  // taking the basename so the persisted name is host-independent.
  const normalized = name.replace(/\\/g, '/');
  const base = path.posix.basename(normalized).trim();
  if (!base || base === '.' || base === '..') return '';
  if (base.startsWith('.')) return '';
  return base.length > 200 ? base.slice(0, 200) : base;
}

// ── Due-time computation ────────────────────────────────────────────────

/** True iff the task should fire at `now` given its last run. */
export function isDue(task: AutoTask, now: Date, lastRun: Date | null): boolean {
  return _dueBoundary(task, now, lastRun) !== null;
}

function _dueBoundary(task: AutoTask, now: Date, lastRun: Date | null): Date | null {
  if (!task.enabled) return null;
  const sched = task.schedule;
  if (sched.type === 'one_time') {
    if (lastRun) return null; // one_time fires at most once
    const at = new Date(sched.at);
    if (Number.isNaN(at.getTime())) return null;
    return now.getTime() >= at.getTime() ? at : null;
  }
  if (sched.type === 'daily') {
    return _crossedTodayBoundary(now, lastRun, sched.hour, sched.minute);
  }
  if (sched.type === 'weekly') {
    if (now.getDay() !== sched.weekday) return null;
    return _crossedTodayBoundary(now, lastRun, sched.hour, sched.minute);
  }
  if (sched.type === 'monthly') {
    const todayDom = now.getDate();
    const lastDom = _lastDayOfMonth(now);
    const targetDom = Math.min(sched.day, lastDom); // day=31 → last day of month
    if (todayDom !== targetDom) return null;
    return _crossedTodayBoundary(now, lastRun, sched.hour, sched.minute);
  }
  return null;
}

function _crossedTodayBoundary(now: Date, lastRun: Date | null, hour: number, minute: number): Date | null {
  const boundary = new Date(now);
  boundary.setHours(hour, minute, 0, 0);
  if (now.getTime() < boundary.getTime()) return null;
  if (!lastRun) return boundary;
  return lastRun.getTime() < boundary.getTime() ? boundary : null;
}

function _lastDayOfMonth(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
}

function _claimFile(uid: string, taskId: string, boundary: Date): string {
  return path.join(userLocalRoot(uid), AUTO_TASK_CLAIMS_DIR, taskId, `${boundary.getTime()}.json`);
}

function _tryClaimFireBoundary(uid: string, task: AutoTask, boundary: Date, now: Date): boolean {
  const file = _claimFile(uid, task.id, boundary);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      task_id: task.id,
      boundary_at: boundary.toISOString(),
      claimed_at: now.toISOString(),
      pid: process.pid,
      device_id: getCurrentDevice().id || '',
      device_name: getCurrentDevice().name || '',
    }, null, 2), { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return false;
    // If the local claim directory is temporarily unavailable, keep the task
    // available rather than silently dropping the scheduled run. Normal data
    // roots are writable; this branch is defensive for odd filesystem states.
    log.warn(`fire claim unavailable uid=${uid} id=${task.id}: ${(err as Error).message}`);
    return true;
  }
}

function _releaseFireBoundaryClaim(uid: string, task: AutoTask, boundary: Date): void {
  const file = _claimFile(uid, task.id, boundary);
  try {
    fs.unlinkSync(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return;
    log.warn(`fire claim release failed uid=${uid} id=${task.id}: ${(err as Error).message}`);
  }
}

// ── Dispatch ────────────────────────────────────────────────────────────

function _formatSeedPrefix(
  key: string,
  vars: Record<string, string>,
  fallback: string,
): string {
  const translated = translate(key, vars);
  return translated === key ? fallback : translated;
}

function _messagePartsSeedText(parts: TaskMessagePart[]): string {
  return parts.map((part) => {
    if (part.type === 'text') return part.text;
    if (part.kind === 'connector') {
      return _formatSeedPrefix(
        'connectors.inline_text',
        { connector: part.name },
        `${part.name} connector`,
      );
    }
    return _formatSeedPrefix(
      'skills.inline_text',
      { skill: part.name },
      `${part.name} skill`,
    );
  }).join('').trim();
}

/** Compose the seed message dispatched on fire. Mirrors the commander
 *  composer's chip → text chain (transformWithChatUse + applyRecipientPrefix). */
export function buildAutoTaskSeedText(task: AutoTask): string {
  const messageParts = task.message_parts
    ? _normaliseMessageParts(task.message_parts)
    : null;
  let text = messageParts
    ? _messagePartsSeedText(messageParts)
    : (task.content || '').trim();
  if (!messageParts) {
    if (task.skill && task.skill.name) {
      const name = task.skill.name;
      text = _formatSeedPrefix(
        'skills.use_prefix',
        { skill: name, content: text },
        `Use ${name} skill: ${text}`,
      );
    }
    if (task.connector && task.connector.name) {
      const name = task.connector.name;
      text = _formatSeedPrefix(
        'connectors.use_prefix',
        { connector: name, content: text },
        `Use ${name} connector: ${text}`,
      );
    }
  }
  if (task.recipient && task.recipient.kind === 'agent' && task.recipient.name) {
    text = `@${task.recipient.name} ${text}`;
  }
  return `${_fireFramingLine(task)}${text}`;
}

/** Fixed origin line prepended to every fired message.
 *
 *  A fired task lands in a fresh conversation as an ordinary user-role message,
 *  so without this line the model reads a schedule's output as something the
 *  user just typed — it answers the schedule ("why are you telling me this?")
 *  instead of doing the task, and treats a briefing as a live request. The line
 *  states the origin inside the message the model actually reads; the trailing
 *  clock icon in the sidebar (conv.origin_auto_task_id) only tells the human.
 *
 *  Deliberately carries no timestamp: the runtime injection block already
 *  carries the current time for the turn, and a per-fire timestamp here would
 *  make otherwise identical fires read as different messages. */
function _fireFramingLine(task: AutoTask): string {
  const label = (task.title || '').trim() || task.id;
  return _formatSeedPrefix(
    'auto_tasks.fire_prefix',
    { task: label },
    `Automated task "${label}": sent by a schedule, not typed by the user just now.\n\n`,
  );
}

export function _buildSeedTextForTest(task: AutoTask): string {
  return buildAutoTaskSeedText(task);
}

function _buildFireTitle(task: AutoTask): string {
  // No glyph prefix — the renderer reads `conv.origin_auto_task_id` and
  // renders the clock UI icon next to the title (same icon as the sidebar
  // "Automation" tab).
  if (task.title && task.title.trim()) return task.title.trim();
  const firstLine = task.content.split(/\r?\n/)[0] || '';
  return firstLine.length > 40 ? firstLine.slice(0, 40) + '…' : firstLine;
}

export type TaskRunResult = { ok: true; cid?: string } | { ok: false; error: string; items?: RefResolution[] };

// Serialize dispatch per user/task. A manual double-click fails promptly;
// a scheduled boundary waits for an in-progress dispatch, then re-checks due time.
const _taskRuns = new Map<string, Promise<unknown>>();

function _startTaskRun<T>(key: string, run: () => Promise<T>): Promise<T> {
  const pending = run().finally(() => {
    if (_taskRuns.get(key) === pending) _taskRuns.delete(key);
  });
  _taskRuns.set(key, pending);
  return pending;
}

/** Execute the saved task once without consuming or changing its schedule. */
export async function runTaskNow(uid: string, taskId: string, opts?:{requestId?:string}): Promise<TaskRunResult> {
  if (!_isValidTaskId(taskId)) return { ok: false, error: 'invalid_id' };
  const saved=await _readOne(uid,taskId);
  if(saved?.personal_bot)return _runPersonalTrial(uid,saved,opts?.requestId);
  const key = `${uid}/${taskId}`;
  if (_taskRuns.has(key)) return { ok: false, error: 'already_running' };
  return _startTaskRun(key, async () => {
    const task = await _readOne(uid, taskId);
    if (!task) return { ok: false, error: 'not_found' };
    if(task.personal_bot)return _runPersonalTrial(uid,task,opts?.requestId);
    if (task.device_id && task.device_id !== getCurrentDevice().id) {
      return { ok: false, error: 'device_mismatch' };
    }
    // FR-050：依赖不就绪时立即运行也拒绝，并给出明细，不静默改派。
    const reqState = await _taskRequirementsState(uid, task);
    const issues = reqState ? _requirementsIssue(reqState) : [];
    if (issues.length) {
      log.info(`manual run rejected uid=${uid} id=${taskId} reason=requirements_not_ready`);
      return { ok: false, error: 'requirements_not_ready', items: issues };
    }
    const at = new Date().toISOString();
    const gate = await _personalBotGate(uid, task, new Date(at), 'manual_trial');
    if (!gate.allow) return { ok: false, error: 'already_running' };
    try {
      const result = await _fireTask(uid, task, crypto.randomUUID(), gate.runKey);
      await _personalBotRecordOutcome(uid, task.id, gate.plannedAtUtc, result);
      if (result.ok) {
        // Persist only after dispatch succeeds. Receipt failures must not turn
        // an accepted run into an apparent failure that invites duplicate retries.
        try {
          await _runExclusive(uid, async () => {
            const current = await _readOne(uid, taskId);
            if (current) await _writeOne(uid, { ...current, last_manual_run_at: at });
          });
        } catch (err) {
          log.warn(`manual receipt failed id=${taskId}: ${(err as Error).message}`);
        }
      }
      return result;
    } catch (err) {
      log.warn(`manual run failed id=${taskId}: ${(err as Error).message}`);
      return { ok: false, error: 'run_failed' };
    }
  });
}

async function _fireTask(uid: string, task: AutoTask, manualRunId?: string, routineRunKey?: string): Promise<TaskRunResult> {
  if (task.personal_bot) {
    if (!routineRunKey) return { ok: false, error: 'routine_adoption_required' };
    const result = await (await import('./personal_bot_routine_dispatch')).dispatchPersonalBotRoutineRun(uid, task.id, routineRunKey);
    return result.ok ? { ok: true, cid: result.cid } : { ok: false, error: result.error || 'awaiting_reconciliation' };
  }
  const startedAt = Date.now();
  const title = _buildFireTitle(task);
  let cid = '';
  const emitFailure = (errorCode: string): TaskRunResult => {
    _emitFire({
      type: 'fire_failed',
      task_id: task.id,
      user_id: uid,
      ...(cid ? { cid } : {}),
      error_code: errorCode,
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
    return { ok: false, error: errorCode };
  };
  if (task.recipient?.kind === 'agent') {
    if (!isAgentChatDispatchable(await getAgentDispatchPolicy(uid, task.recipient.id))) {
      log.warn(`fire rejected uid=${uid} id=${task.id} reason=recipient_unavailable`);
      return emitFailure('recipient_unavailable');
    }
    const agent = await getAgentForChatDispatch(uid, task.recipient.id);
    if (!isAgentChatDispatchable(agent)) {
      log.warn(`fire rejected uid=${uid} id=${task.id} reason=recipient_unavailable`);
      return emitFailure('recipient_unavailable');
    }
  }
  // 外部通道目标（messaging）：不建 PC 会话，直接投递归属人主页会话。
  // 与 commander/agent 路径完全隔离，互不影响（向后兼容）。
  const messagingRecipient = task.recipient;
  if (messagingRecipient?.kind === 'messaging') {
    return _fireMessagingTask(uid, task, messagingRecipient, emitFailure, manualRunId);
  }
  try {
    const conv = await chats.createConversation(uid, {
      kind: 'normal',
      title,
      ...(task.project_id ? { projectId: task.project_id } : {}),
      originAutoTaskId: task.id,
    });
    cid = conv.conversation_id;
  } catch (err) {
    log.error(`fire conv-create failed uid=${uid} id=${task.id}: ${(err as Error).message}`);
    return emitFailure('conv_create_failed');
  }
  // Copy attachments into the new conversation's chat_attachments dir
  // BEFORE dispatch. The originals stay under the task's attachments/ so
  // recurring schedules re-use them next fire.
  const rollbackEmptyConv = async (reason: string): Promise<void> => {
    try { await chats.deleteConversation(uid, cid, task.project_id || null); }
    catch (e) { log.warn(`fire rollback failed uid=${uid} id=${task.id} cid=${cid} reason=${reason}: ${(e as Error).message}`); }
  };
  try {
    const attachmentNames = await copyAutoTaskAttachmentsForFire(uid, task, cid);
    const text = buildAutoTaskSeedText(task);
    const res = await groupChat.send({
      userId: uid, cid, text,
      // The saved recipient is an explicit user selection. The canonical
      // submit path treats @name in text as presentation, never as routing.
      ...(task.recipient?.kind === 'agent' ? {
        recipient_agent_id: task.recipient.id,
        recipient_origin: 'user_selection' as const,
      } : {}),
      ...(attachmentNames.length ? { attachments: attachmentNames } : {}),
    });
    if (!res.ok) {
      log.warn(`fire send failed uid=${uid} id=${task.id} cid=${cid}: ${res.error || 'unknown'}`);
      await rollbackEmptyConv('send_not_ok');
      return emitFailure('send_not_ok');
    }
    log.info(`fired uid=${uid} id=${task.id} cid=${cid} project=${task.project_id || '-'} attachments=${attachmentNames.length}`);
    _emitFire({
      type: 'conv_created',
      cid,
      task_id: task.id,
      user_id: uid,
      duration_ms: Math.max(0, Date.now() - startedAt),
    });
    return { ok: true, cid };
  } catch (err) {
    log.error(`fire send threw uid=${uid} id=${task.id} cid=${cid}: ${(err as Error).message}`);
    await rollbackEmptyConv('send_threw');
    return emitFailure('send_threw');
  }
}

/** 本地时区 YYYY-MM-DD（幂等键按触发日，与 isDue 的日边界语义一致）。 */
function _localDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Fire 外部通道（messaging）任务：组装文本（简报任务走 briefing 组装，
 *  数据缺失自然降级为通用简报；普通任务用种子文本）→ 幂等投递到主页会话。
 *  失败不重试调度（次日再推），只发 fire_failed 事件；不做 PC 会话回执。 */
async function _fireMessagingTask(
  uid: string,
  task: AutoTask,
  recipient: Extract<TaskRecipient, { kind: 'messaging' }>,
  emitFailure: (errorCode: string) => TaskRunResult,
  manualRunId?: string,
): Promise<TaskRunResult> {
  const startedAt = Date.now();
  let text: string;
  try {
    text = task.briefing ? await assembleBriefingText(uid) : buildAutoTaskSeedText(task);
  } catch (err) {
    log.error(`fire messaging compose failed uid=${uid} id=${task.id}: ${(err as Error).message}`);
    return emitFailure('compose_failed');
  }
  if (!text.trim()) {
    log.warn(`fire messaging empty text uid=${uid} id=${task.id}`);
    return emitFailure('empty_text');
  }
  // 幂等键：简报任务 briefing:${taskId}:${触发日}；普通 messaging 任务
  // auto-task:${taskId}:${触发日}。同一触发日重入不会重复投递（ledger 去重）。
  const sourceKey = `${task.briefing ? 'briefing' : 'auto-task'}:${task.id}:${manualRunId ? `manual:${manualRunId}` : _localDateKey(new Date())}`;
  // 简报走触达点管线（可交互卡片 + 动作回执）；普通 messaging 任务保持文本直发。
  const res = task.briefing
    ? await dispatchBriefingTouchpoint(uid, {
      instanceId: recipient.instanceId,
      text,
      sourceKey,
    })
    : await dispatchToFeishuHome(uid, {
      instanceId: recipient.instanceId,
      text,
      sourceKey,
    });
  // 注：项目 tsconfig 为 strict:false，`if (!res.ok)` 的判别收窄失效，
  // 必须用字面量比较 `res.ok === false` 才能收窄到失败分支。
  if (res.ok === false) {
    log.warn(`fire messaging send failed uid=${uid} id=${task.id} code=${res.code}: ${res.error}`);
    return emitFailure(res.code);
  }
  log.info(`fired messaging uid=${uid} id=${task.id} instance=${recipient.instanceId} briefing=${task.briefing ? 1 : 0} sourceKey=${sourceKey}`);
  _emitFire({
    type: 'delivered',
    task_id: task.id,
    user_id: uid,
    duration_ms: Math.max(0, Date.now() - startedAt),
  });
  return { ok: true };
}

export async function copyAutoTaskAttachmentsForFire(uid: string, task: AutoTask, cid: string, isCurrent?: () => boolean): Promise<string[]> {
  const want = Array.isArray(task.attachments) ? task.attachments.filter((n) => typeof n === 'string' && n) : [];
  if (!want.length) return [];
  if (!_isValidTaskId(task.id)) return [];
  const srcDir = autoTaskLocationForTask(uid, task.id, task.project_id).attachmentsDir;
  if (!fs.existsSync(srcDir)) return [];
  if (isCurrent && !isCurrent()) throw new Error('routine authority changed');
  await warmConversationSpace(uid, cid);
  if (isCurrent && !isCurrent()) throw new Error('routine authority changed');
  const destDir = chatAttachmentDirForConversation(uid, cid, task.project_id, cachedConversationSpace(uid, cid) || null);
  try { fs.mkdirSync(destDir, { recursive: true }); } catch (_) { /* ignore */ }
  const copied: string[] = [];
  for (const name of want) {
    const safe = _sanitiseFilename(name);
    if (!safe) continue;
    const src = path.join(srcDir, safe);
    if (!fs.existsSync(src)) continue;
    try {
      if (isCurrent && !isCurrent()) throw new Error('routine authority changed');
      fs.copyFileSync(src, path.join(destDir, safe));
      copied.push(safe);
    } catch (err) {
      log.warn(`attachment copy failed uid=${uid} id=${task.id} cid=${cid} name=${safe}: ${(err as Error).message}`);
    }
  }
  return copied;
}

// ── Fire pub/sub (renderer-side refresh hook) ───────────────────────────

export type AutoFireEvent = { user_id: string } & (
  | {
      type: 'conv_created';
      cid: string;
      task_id: string;
      duration_ms?: number;
    }
  | {
      /** 外部通道（messaging）投递成功；无 PC 会话，故无 cid。 */
      type: 'delivered';
      task_id: string;
      duration_ms?: number;
    }
  | {
      /** 到点复查不通过：不派发、保持启用，等下一个时间点（FR-051）。 */
      type: 'fire_skipped';
      task_id: string;
      title?: string;
      /** `already_dispatched` / `timezone_changed` / `reservation_failed` are
       *  the personal Bot routine gate; the rest is the existing pre-flight. */
      reason: 'requirements_not_ready' | 'already_dispatched' | 'timezone_changed' | 'reservation_failed'
        | 'routine_background_unconfirmed' | 'routine_waiting_decision' | 'routine_skipped';
      items?: RefResolution[];
    }
  | {
      type: 'fire_failed';
      task_id: string;
      cid?: string;
      error_code: string;
      duration_ms?: number;
    });

type FireListener = (ev: AutoFireEvent) => void;
const _fireListeners = new Set<FireListener>();

export function subscribeFires(fn: FireListener): () => void {
  _fireListeners.add(fn);
  return () => { _fireListeners.delete(fn); };
}

export function subscribeUserFires(userId: string, listener: FireListener): () => void {
  return subscribeFires(event => {
    if (event.user_id === userId) listener(event);
  });
}

function _emitFire(ev: AutoFireEvent): void {
  for (const fn of _fireListeners) {
    try { fn(ev); }
    catch (err) { log.warn(`fire listener threw: ${(err as Error).message}`); }
  }
}

// ── Scheduler ───────────────────────────────────────────────────────────
//
// Per-task setTimeout, no polling. Each enabled own-device task gets a
// single timer set for its next due time (capped at MAX_TIMEOUT_MS so
// system sleep/wake self-corrects within an hour). When the timer fires,
// the task is re-read (config may have changed), `isDue` is re-checked
// against the current wall clock, and if due, fired; then a fresh timer
// is registered for the next occurrence. CRUD operations explicitly
// cancel + re-register the affected task's timer so changes apply
// immediately without waiting for any tick.
//
// Sleep/wake: Node `setTimeout` measures elapsed AWAKE time (uv_now)
// rather than wall clock, so a 1h timer registered before sleep would
// fire 1h AFTER resume even though the wall-clock target is in the past.
// The MAX_TIMEOUT_MS cap bounds that drift; on resume we additionally
// listen for `powerMonitor.on('resume', ...)` and reschedule every
// timer so any past-due task fires immediately.

/** Max single-step delay (1h). Lets sleep/wake re-evaluate against wall
 *  clock within an hour even without the powerMonitor hook firing. Node's
 *  int32 setTimeout limit is ~24.85d; this is well below. */
const MAX_TIMEOUT_MS = 60 * 60 * 1000;

const _timers = new Map<string, NodeJS.Timeout>();
let _resumeListenerAttached = false;
let _started = false;
let _schedulerEpoch = 0;
let _schedulerStart:object|null=null;
let _resumeListener:(()=>void)|null=null;
let _removeResumeListener:(()=>void)|null=null;
let _wake:{uid:string;epoch:number;pending:boolean;current:()=>boolean;promise:Promise<void>}|null=null;
interface RoutineTimer {at:string;generation:number;epoch:number;current:()=>boolean}
const _routineTimers=new Map<string,RoutineTimer>();

/** 任务声明的 Agent / Skill 依赖在本机是否就绪。连接器由执行 Agent 在实际调用时处理。 */
async function _taskRequirementsState(
  uid: string, task: AutoTask,
): Promise<{ items: RefResolution[] } | null> {
  const req = task.requirements;
  if (!req) return null;
  const refs: TemplateRef[] = [
    ...(req.agent ? [req.agent] : []),
    ...(req.skills || []),
  ];
  const { resolveTemplateRequirements } = await import('./template_refs');
  const resolved = resolveTemplateRequirements(uid, refs, [], _currentAppVersion());
  return { items: resolved.items };
}

/** 不就绪项明细仅包含模板显式引用的 Agent / Skill。 */
function _requirementsIssue(state: { items: RefResolution[] }): RefResolution[] {
  return state.items.filter((i) => i.state !== 'ready');
}

/** 客户端版本（引用兼容判断用）；拿不到就当空串，按「没写最低版本」处理。 */
function _currentAppVersion(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const { app } = require('electron') as { app?: { getVersion?: () => string } };
    return app?.getVersion?.() || '';
  } catch {
    return '';
  }
}

async function _recordSkip(uid: string, taskId: string, items: RefResolution[], now: Date): Promise<void> {
  await _runExclusive(uid, async () => {
    const cur = await _readOne(uid, taskId);
    if (!cur) return;
    await _writeOne(uid, {
      ...cur,
      last_skip: { at: now.toISOString(), reason: 'requirements_not_ready', items },
      updated_at: nowIso(),
    });
  });
  log.info(`task fire skipped uid=${uid} id=${taskId} reason=requirements_not_ready items=${items.length}`);
}

/** 模板单次任务的时间已经过去时返回 `one_time_expired`；其它情况返回 null。
 *  只对模板任务生效（手建任务「选了过去时间」的既有行为不改，R7 不覆盖）。 */
function _templateEnableBlocked(task: AutoTask): TaskError | null {
  if (!task.template_origin) return null;
  if (task.schedule.type !== 'one_time') return null;
  const at = new Date(task.schedule.at);
  if (Number.isNaN(at.getTime())) return 'invalid_schedule';
  return at.getTime() <= Date.now() ? 'one_time_expired' : null;
}

/** 调度基线。
 *
 *  手建任务（既有行为，不改）：`last_run_at` → 没有则 `created_at`（单次任务为 null）。
 *  模板任务（R7）：`max(last_run_at, enabled_at, created_at)`——停用期间错过的点不补，
 *  启用后从下一个时间点开始。 */
function _scheduleBaseline(task: AutoTask): Date | null {
  const times: number[] = [];
  const add = (iso: string | undefined) => {
    if (!iso) return;
    const t = new Date(iso).getTime();
    if (!Number.isNaN(t)) times.push(t);
  };
  add(task.last_run_at);
  // 跳过也是一种「这个时间点已经处理过」；否则同一到点会被反复跳过。
  add(task.last_skip?.at);
  if (task.template_origin) {
    add(task.enabled_at);
    add(task.created_at);
  } else if (!times.length && task.schedule.type !== 'one_time') {
    add(task.created_at);
  }
  return times.length ? new Date(Math.max(...times)) : null;
}

/** Compute the next moment a task should fire, or null if it never will
 *  again (disabled, one_time already fired, device-mismatch). Recurring
 *  tasks without a prior run use `created_at` as their baseline so a daily
 *  09:00 task created at 20:00 starts tomorrow instead of immediately
 *  back-filling this morning's missed boundary. */
function _nextDueAt(task: AutoTask, now: Date, lastRun: Date | null): Date | null {
  if (!task.enabled) return null;
  const sched = task.schedule;
  if (sched.type === 'one_time') {
    if (lastRun) return null;
    return new Date(sched.at);  // past = "fire ASAP" (setTimeout(<0) clamps to 0)
  }
  if (sched.type === 'daily') return _nextDailyAt(now, lastRun, sched.hour, sched.minute);
  if (sched.type === 'weekly') return _nextWeeklyAt(now, lastRun, sched.weekday, sched.hour, sched.minute);
  if (sched.type === 'monthly') return _nextMonthlyAt(now, lastRun, sched.day, sched.hour, sched.minute);
  return null;
}

function _nextDailyAt(now: Date, lastRun: Date | null, h: number, m: number): Date {
  const today = new Date(now);
  today.setHours(h, m, 0, 0);
  if (now.getTime() >= today.getTime()) {
    if (!lastRun || lastRun.getTime() < today.getTime()) return now; // already due
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);
    return tomorrow;
  }
  return today;
}

function _nextWeeklyAt(now: Date, lastRun: Date | null, weekday: number, h: number, m: number): Date {
  const today = new Date(now);
  today.setHours(h, m, 0, 0);
  if (now.getDay() === weekday) {
    if (now.getTime() >= today.getTime()) {
      if (!lastRun || lastRun.getTime() < today.getTime()) return now;
      const nextWeek = new Date(today);
      nextWeek.setDate(nextWeek.getDate() + 7);
      return nextWeek;
    }
    return today;
  }
  // Days to skip ahead — `(weekday - currentDow + 7) % 7` gives 0 for "today"
  // which we just handled; substitute 7 when zero so we always project to
  // the future.
  let daysAhead = (weekday - now.getDay() + 7) % 7;
  if (daysAhead === 0) daysAhead = 7;
  const result = new Date(today);
  result.setDate(result.getDate() + daysAhead);
  return result;
}

function _nextMonthlyAt(now: Date, lastRun: Date | null, day: number, h: number, m: number): Date {
  const todayDom = now.getDate();
  const lastDom = _lastDayOfMonth(now);
  const targetDom = Math.min(day, lastDom);  // day=31 → fall back to last day
  const today = new Date(now);
  today.setDate(targetDom);
  today.setHours(h, m, 0, 0);
  if (todayDom === targetDom) {
    if (now.getTime() >= today.getTime()) {
      if (!lastRun || lastRun.getTime() < today.getTime()) return now;
      return _monthsForwardAt(now, 1, day, h, m);
    }
    return today;
  }
  if (todayDom < targetDom) return today; // this month's target still ahead
  return _monthsForwardAt(now, 1, day, h, m); // past it; next month
}

function _monthsForwardAt(from: Date, monthsForward: number, day: number, h: number, m: number): Date {
  const result = new Date(from.getFullYear(), from.getMonth() + monthsForward, 1, h, m, 0, 0);
  const lastDom = new Date(result.getFullYear(), result.getMonth() + 1, 0).getDate();
  result.setDate(Math.min(day, lastDom));
  return result;
}

/** Cancel any existing timer for `taskId`. */
function _cancelTimer(taskId: string): void {
  _routineTimers.delete(taskId);
  const prev = _timers.get(taskId);
  if (prev) {
    clearTimeout(prev);
    _timers.delete(taskId);
  }
}

/** Register / refresh the timer for a single task. Idempotent: existing
 *  timer is cancelled first. Sync — safe to call inside `_runExclusive`. */
function _scheduleTask(uid: string, task: AutoTask, baselineOverride?: Date | null): void {
  _cancelTimer(task.id);
  if(task.personal_bot){_armRoutine(uid,task);return;}
  if (!task.enabled) return;
  if (task.device_id && task.device_id !== getCurrentDevice().id) return;
  const now = new Date();
  const lastRun = baselineOverride === undefined ? _scheduleBaseline(task) : baselineOverride;
  const nextDue = _nextDueAt(task, now, lastRun);
  if (!nextDue) return;
  const wait = nextDue.getTime() - now.getTime();
  const delay = Math.max(0, Math.min(wait, MAX_TIMEOUT_MS));
  const handle = setTimeout(() => {
    _onTimerFire(uid, task.id).catch((err) => log.warn(`timer fire threw id=${task.id}: ${(err as Error).message}`));
  }, delay);
  if (typeof (handle as any).unref === 'function') (handle as any).unref();
  _timers.set(task.id, handle);
}

/** A3: discovery/cursor is separate from execution receipts. No config/ledger
 * lock spans dispatch; the original A2 admission fence owns all effects. */
function _sameRoutine(uid:string,task:AutoTask):boolean{
  const now=readPersonalBotRoutineTaskCurrent(uid,task.id)?.task,c=task.personal_bot?.control,n=now?.personal_bot?.control;
  return !!now&&!!c&&!!n&&hasActiveUser()&&getActiveUserId()===uid&&now.enabled===task.enabled
    &&n.generation===c.generation&&n.configFingerprint===c.configFingerprint
    &&(require('./personal_bot_routine_dispatch') as typeof import('./personal_bot_routine_dispatch')).personalBotRoutineConfigFingerprint(now)===c.configFingerprint;
}
async function _routineReady(uid:string,task:AutoTask,trial:boolean):Promise<string|null>{
  if(!task.personal_bot)return 'not_personal_bot_routine';
  if(!trial&&!task.enabled)return 'disabled';
  const c=task.personal_bot.control,d=await import('./personal_bot_routine_dispatch');
  if(!c||!_validRoutineControl(c)||c.configFingerprint!==d.personalBotRoutineConfigFingerprint(task))return 'routine_adoption_required';
  if(task.personal_bot.grant_refs?.length)return 'routine_grants_unsupported';
  try{const current=await d.validatePersonalBotRoutineTask(uid,task);current();if(!_sameRoutine(uid,task))return 'routine_config_changed';}catch{return 'routine_scope_unavailable';}
  const req=await _taskRequirementsState(uid,task);if(req&&_requirementsIssue(req).length)return 'requirements_not_ready';
  return _sameRoutine(uid,task)?null:'routine_config_changed';
}
async function _reserveTime(uid:string,task:AutoTask,at:string,source:'normal_schedule'|'resume_catchup'|'manual_replay',phase:'reserved'|'waiting_decision'|'skipped'|'blocked',reason?:string):Promise<RoutineRunV2|null>{
  const ledger=await import('./personal_bot_routine_runs'),trigger={kind:'time' as const,plannedAtUtc:at},control=task.personal_bot!.control!;
  const account=source==='manual_replay'?captureSessionAccountGuard(uid):undefined;
  const isCurrent=source==='manual_replay'?()=>{
    try{
      account!();const fresh=readPersonalBotRoutineTaskCurrent(uid,task.id)?.task,c=fresh?.personal_bot?.control;
      return !!fresh&&!!c&&_validRoutineControl(c)&&_sameRoutine(uid,task)&&!!c.enabledBoundaryUtc
        &&at>c.enabledBoundaryUtc&&(!c.handledThroughUtc||at>c.handledThroughUtc)
        &&ledger.latestMissedBoundary(fresh.schedule,new Date())===at;
    }catch{return false;}
  }:undefined;
  const result=await ledger.reserveRoutineRunV2(uid,{schemaVersion:2,routineId:task.id,trigger,runKey:ledger.routineTriggerKey(trigger),generation:control.generation,configFingerprint:control.configFingerprint,source,phase,recordedAt:nowIso(),...(reason?{reason}:{})},isCurrent);
  if(result.ok===true)return result.run;
  if(result.reason!=='already_reserved')throw new Error(result.reason);
  return null;
}
async function _consumeRoutineAdmission(uid:string,task:AutoTask,key:string,lifecycleCurrent?:()=>boolean):Promise<void>{
  const dispatch=await import('./personal_bot_routine_dispatch'),proof=await dispatch.readPersonalBotRoutineAdmission(uid,task.id,key);if(!proof||lifecycleCurrent&&!lifecycleCurrent())return;
  // Historical proof is outside the config owner. It never authorizes a new
  // generation, and ledger phase / ok / CID alone cannot consume a boundary.
  await _runExclusive(uid,async()=>{
    const current=await _readOne(uid,task.id),c=current?.personal_bot?.control;
    if(lifecycleCurrent&&!lifecycleCurrent())return;
    if(!current||!c||!_validRoutineControl(c)||c.generation!==task.personal_bot?.control?.generation
      ||c.generation!==proof.row.generation||c.configFingerprint!==proof.row.configFingerprint
      ||dispatch.personalBotRoutineConfigFingerprint(current)!==c.configFingerprint)return;
    proof.isCurrent();
    if(proof.row.trigger.kind==='time'){
      const at=proof.row.trigger.plannedAtUtc;
      if(current.last_run_at&&(!Number.isFinite(Date.parse(current.last_run_at))||Date.parse(current.last_run_at)>Date.parse(at)))return;
      const disable=current.schedule.type==='one_time'&&current.enabled;
      if(current.last_run_at===at&&!disable)return;
      current.last_run_at=at;
      if(current.schedule.type==='one_time')current.enabled=false;
    }else if(proof.row.trigger.kind==='trial')current.last_manual_run_at=nowIso();
    else return;
    const commitCurrent=()=>{proof.isCurrent();return !lifecycleCurrent||lifecycleCurrent();};
    current.updated_at=nowIso();if(!commitCurrent())return;await _writeOne(uid,current,commitCurrent);
  });
}
async function _runPersonalTrial(uid:string,task:AutoTask,requestId?:string):Promise<TaskRunResult>{
  if(typeof requestId!=='string'||!REQUEST_ID_RE.test(requestId))return {ok:false,error:'trial_request_id_required'};
  const error=await _routineReady(uid,task,true);if(error)return {ok:false,error};
  const ledger=await import('./personal_bot_routine_runs'),dispatch=await import('./personal_bot_routine_dispatch');
  const trigger={kind:'trial' as const,requestId},key=ledger.routineTriggerKey(trigger),doc=await ledger.readRoutineLedger(uid);
  if(doc.issues.length)return {ok:false,error:'routine_ledger_unreadable'};
  if(doc.runs.some(r=>r.routineId===task.id&&r.schemaVersion===2&&r.runKey===key)){
    // Retry of the same intent reads only; even reserved cannot be re-executed.
    try{const row=await dispatch.reconcilePersonalBotRoutineRun(uid,task.id,key);return row.rootTaskId?{ok:true,cid:row.intendedConversationId}:{ok:false,error:'awaiting_reconciliation'};}catch{return {ok:false,error:'awaiting_reconciliation'};}
  }
  const c=task.personal_bot!.control!,reserved=await ledger.reserveRoutineRunV2(uid,{schemaVersion:2,routineId:task.id,trigger,runKey:key,generation:c.generation,configFingerprint:c.configFingerprint,source:'manual_trial',phase:'reserved',recordedAt:nowIso()});
  if(!reserved.ok)return {ok:false,error:'awaiting_reconciliation'};
  const result=await dispatch.dispatchPersonalBotRoutineRun(uid,task.id,key);await _consumeRoutineAdmission(uid,task,key);
  // An intended CID survives even failures before creation. Only a durable
  // conversation binding plus its readable original metadata is a creation fact.
  const receipt=await ledger.readRoutineRunV2(uid,task.id,key);
  const created=receipt?.conversationId?await chats.getConversation(uid,receipt.conversationId):null;
  if(created&&!created.deleted_at&&created.origin_auto_task_id===task.id
    &&created.personal_bot_agent_id===task.personal_bot?.agentId&&hasActiveUser()&&getActiveUserId()===uid)
    _emitFire({type:'conv_created',task_id:task.id,cid:created.conversation_id,user_id:uid});
  return result.ok?{ok:true,cid:result.cid}:{ok:false,error:result.error||'awaiting_reconciliation'};
}
function _armRoutine(uid:string,task:AutoTask):void{
  const c=task.personal_bot?.control;
  if(!_started||!c||!task.enabled||!c.enabledBoundaryUtc||!task.device_id||task.device_id!==getCurrentDevice().id
    ||task.personal_bot!.timezone!==Intl.DateTimeFormat().resolvedOptions().timeZone||!hasActiveUser()||getActiveUserId()!==uid)return;
  const now=new Date(),baseline=new Date(Math.max(Date.parse(c.enabledBoundaryUtc),c.handledThroughUtc?Date.parse(c.handledThroughUtc):0));
  let next=task.schedule.type==='one_time'?new Date(task.schedule.at):_nextDueAt({...task,last_run_at:undefined},now,baseline);
  if(!next)return;
  if(task.schedule.type==='one_time'&&next.getTime()<=baseline.getTime())return;
  if(task.schedule.type==='one_time'&&c.handledThroughUtc&&next.getTime()<=Date.parse(c.handledThroughUtc))return;
  // Recurring future only; an overdue boundary is classified at wake, never invented as now.
  if(next.getTime()<=now.getTime()&&task.schedule.type!=='one_time')next=_nextDueAt({...task,last_run_at:undefined},new Date(now.getTime()+1),now);
  if(!next)return;
  let account:()=>void;try{account=captureSessionAccountGuard(uid);}catch{return;}
  const epoch=_schedulerEpoch,at=next.toISOString();
  const current=()=>{try{account();return _started&&_schedulerEpoch===epoch&&_sameRoutine(uid,task);}catch{return false;}};
  const context={at,generation:c.generation,epoch,current};_routineTimers.set(task.id,context);
  const handle=setTimeout(()=>_onTimerFire(uid,task.id,context).catch(e=>log.warn(`routine timer failed: ${e.message}`)),Math.max(0,Math.min(next.getTime()-now.getTime(),MAX_TIMEOUT_MS)));
  handle.unref?.();_timers.set(task.id,handle);
}
async function _routineTimerFire(uid:string,task:AutoTask):Promise<void>{
  const captured=_routineTimers.get(task.id);if(!captured||!captured.current()||captured.generation!==task.personal_bot?.control?.generation)return;
  if(Date.now()<Date.parse(captured.at)){_scheduleTask(uid,task);return;}
  const ledger=await import('./personal_bot_routine_runs');
  if(ledger.latestRoutineBoundary(task.schedule,new Date())!==captured.at){await _requestWake(uid);return;}
  await _processRoutineBoundary(uid,task,captured.at,'normal_schedule',captured.current);
  const fresh=await _readOne(uid,task.id);if(fresh&&captured.current())_scheduleTask(uid,fresh);
}
async function _processRoutineBoundary(uid:string,task:AutoTask,at:string,source:'normal_schedule'|'resume_catchup',current:()=>boolean):Promise<void>{
  if(!current()||await _routineReady(uid,task,false)||!current())return;
  const ledger=await import('./personal_bot_routine_runs'),c=task.personal_bot!.control!,after=c.handledThroughUtc||c.enabledBoundaryUtc;
  if(!after||at<=after)return;
  const policy=task.personal_bot!.missed_run_policy||'skip';
  const eligible=ledger.latestMissedBoundary(task.schedule,new Date(Date.now()+1))===at;
  const phase=source==='resume_catchup'||!eligible?(policy==='ask'&&eligible?'waiting_decision':policy==='run_once'&&eligible?'reserved':'skipped'):'reserved';
  const blocked=phase==='reserved'&&!task.personal_bot!.background_confirmed;
  const reserved=await _reserveTime(uid,task,at,source,blocked?'blocked':phase,blocked?'routine_background_unconfirmed':undefined);
  // A successful or preexisting row is durable before cursor CAS. A failed
  // atomic ledger write throws and must never advance discovery.
  if(!current())return;
  await _runExclusive(uid,async()=>{
    const fresh=await _readOne(uid,task.id),fc=fresh?.personal_bot?.control;
    if(!fresh||!fc||fc.generation!==c.generation||fc.configFingerprint!==c.configFingerprint||!current())return;
    if(fc.handledThroughUtc&&fc.handledThroughUtc>=at)return;
    const prev=ledger.latestRoutineBoundary(task.schedule,new Date(Date.parse(at)-1));
    fresh.personal_bot!.control={...fc,handledThroughUtc:at,...(source==='resume_catchup'&&prev&&prev>after?{olderSkippedRange:{afterUtc:after,beforeUtc:at}}:{})};
    fresh.updated_at=nowIso();await _writeOne(uid,fresh);
  });
  if(reserved&&reserved.phase==='reserved'&&current()&&_sameRoutine(uid,task)){
    await (await import('./personal_bot_routine_dispatch')).dispatchPersonalBotRoutineRun(uid,task.id,reserved.runKey);
    await _consumeRoutineAdmission(uid,task,reserved.runKey,current);
    const row=await ledger.readRoutineRunV2(uid,task.id,reserved.runKey);
    if(current()&&row?.conversationId)_emitFire({type:'conv_created',task_id:task.id,cid:row.conversationId,user_id:uid});
  }else if(reserved&&current()){
    _emitFire({type:'fire_skipped',task_id:task.id,user_id:uid,reason:blocked?'routine_background_unconfirmed':phase==='waiting_decision'?'routine_waiting_decision':'routine_skipped'});
  }
}
function _requestWake(uid:string):Promise<void>{
  if(!_started)return Promise.resolve();
  _bindRoutineReceiptWatch(uid);
  if(_wake?.uid===uid&&_wake.epoch===_schedulerEpoch&&_wake.current()){
    _wake.pending=true;return _wake.promise;
  }
  const epoch=++_schedulerEpoch;for(const id of Array.from(_timers.keys()))_cancelTimer(id);
  let account:()=>void;try{account=captureSessionAccountGuard(uid);}catch{return Promise.resolve();}
  const current=()=>{try{account();return _started&&epoch===_schedulerEpoch&&hasActiveUser()&&getActiveUserId()===uid;}catch{return false;}};
  // Publish the actual, still-pending owner promise before any async work can
  // re-enter. Every coalesced caller waits for requests made during trailing IO.
  let resolveWake!:()=>void,rejectWake!:(error:unknown)=>void;
  const promise=new Promise<void>((resolve,reject)=>{resolveWake=resolve;rejectWake=reject;});
  const state={uid,epoch,pending:true,current,promise};_wake=state;
  void (async()=>{
    try{
      while(current()&&state.pending){
        state.pending=false;
        const tasks=await listTasks(uid);if(!current())return;
        // Ordinary/IM timers retain their existing route and rearm first on
        // every pass, even while personal receipt reads are slow.
        for(const task of tasks){if(!current())return;if(!task.personal_bot)_scheduleTask(uid,task);}
        await reconcilePersonalBotRoutineRuns(uid,undefined,{isCurrent:current});if(!current())return;
        const ledger=await import('./personal_bot_routine_runs');if(!current())return;
        for(const task of tasks){
          if(!current())return;
          if(task.personal_bot){
            const error=await _routineReady(uid,task,false);if(!current())return;
            if(!error){
              const at=ledger.latestRoutineBoundary(task.schedule,new Date());
              if(at){await _processRoutineBoundary(uid,task,at,'resume_catchup',current);if(!current())return;}
            }
            const fresh=await _readOne(uid,task.id);if(!current())return;
            if(fresh)_scheduleTask(uid,fresh);
          }
        }
      }
    }finally{
      // No await between the final pending check and release; an old account
      // owner must never clear a replacement installed while its IO was held.
      if(_wake===state)_wake=null;
    }
  })().then(resolveWake,rejectWake);
  return promise;
}


/**
 * 个人 Bot 例程的派发闸门（P1-B2）。
 *
 * 顺序：绑定时区是否仍一致 → 占位是否拿得到。时区变了就记 blocked 并暂停
 * 这一次（调度基线已经推进，不会在原地打转）；占位拿不到就说明这个触发点
 * 已经派过或写不进去，同样不派发。非个人 Bot 的自动任务直接放行，语义不变。
 */
async function _personalBotGate(
  uid: string,
  task: AutoTask,
  plannedAt: Date,
  source: 'normal_schedule' | 'manual_trial' | 'manual_replay',
): Promise<{ allow: boolean; plannedAtUtc: string; reason?: string; runKey?: string }> {
  if (!task.personal_bot) return { allow: true, plannedAtUtc: '' };
  const plannedAtUtc = plannedAt.toISOString();
  try {
    const dispatch = await import('./personal_bot_routine_dispatch');
    const control = task.personal_bot.control;
    if (!control || control.configFingerprint !== dispatch.personalBotRoutineConfigFingerprint(task))
      return { allow: false, plannedAtUtc, reason: 'routine_adoption_required' };
    const ledger = await import('./personal_bot_routine_runs');
    const trigger = source !== 'manual_trial' ? { kind: 'time' as const, plannedAtUtc }
      : { kind: 'trial' as const, requestId: 'trial-' + crypto.randomUUID() };
    const runKey = ledger.routineTriggerKey(trigger);
    const reserved = await ledger.reserveRoutineRunV2(uid, {
      schemaVersion: 2, routineId: task.id, trigger, runKey, source,
      generation: control.generation, configFingerprint: control.configFingerprint,
      phase: 'reserved', recordedAt: nowIso(),
    });
    if (reserved.ok === false) {
      return { allow: false, plannedAtUtc, reason: reserved.reason === 'already_reserved' ? 'already_dispatched' : 'reservation_failed' };
    }
    return { allow: true, plannedAtUtc, runKey };
  } catch {
    return { allow: false, plannedAtUtc, reason: 'reservation_failed' };
  }
}

async function _personalBotRecordOutcome(
  uid: string,
  taskId: string,
  plannedAtUtc: string,
  result: TaskRunResult,
): Promise<void> {
  if (!plannedAtUtc) return;
  try {
    const ledger = await import('./personal_bot_routine_runs');
    await ledger.updateRoutineRun(uid, taskId, plannedAtUtc, result.ok
      ? { status: 'dispatched', ...(result.cid ? { conversationId: result.cid } : {}) }
      : { status: 'failed', reason: (result as { error?: string }).error || 'run_failed' });
  } catch (error) {
    log.warn(`personal bot routine receipt failed id=${taskId}: ${(error as Error).message}`);
  }
}

/** Fire handler: re-read the task (may have been edited since scheduled),
 *  real-clock due-check, fire if due, then reschedule for the next due. */
async function _onTimerFire(uid: string, taskId: string, expectedRoutine?:RoutineTimer): Promise<void> {
  const key = `${uid}/${taskId}`;
  while (_taskRuns.has(key)) await _taskRuns.get(key)!.catch(() => undefined);
  if(expectedRoutine&&(_routineTimers.get(taskId)!==expectedRoutine||!expectedRoutine.current()))return;
  return _startTaskRun(key, () => _onTimerFireUnlocked(uid, taskId,expectedRoutine));
}

async function _onTimerFireUnlocked(uid: string, taskId: string,expectedRoutine?:RoutineTimer): Promise<void> {
  if(expectedRoutine&&(_routineTimers.get(taskId)!==expectedRoutine||!expectedRoutine.current()))return;
  const handle=_timers.get(taskId);if(handle)clearTimeout(handle);_timers.delete(taskId);
  const task = await _readOne(uid, taskId);
  if (!task) return;
  if(task.personal_bot){if(!expectedRoutine||_routineTimers.get(taskId)===expectedRoutine)await _routineTimerFire(uid,task);return;}
  const now = new Date();
  const lastRun = _scheduleBaseline(task);
  const dueBoundary = _dueBoundary(task, now, lastRun);
  let claimedElsewhereBoundary: Date | null = null;
  const canFireHere = task.enabled
    && (!task.device_id || task.device_id === getCurrentDevice().id)
    && dueBoundary !== null;
  if (canFireHere) {
    const reqState = await _taskRequirementsState(uid, task);
    const issues = reqState ? _requirementsIssue(reqState) : [];
    if (issues.length) {
      // 到点复查不通过：不派发、不计成功、保持启用，等下一个时间点（FR-051）。
      await _recordSkip(uid, taskId, issues, now);
      _emitFire({ type: 'fire_skipped', task_id: taskId, user_id: uid, title: _buildFireTitle(task), reason: 'requirements_not_ready', items: issues });
    } else if (!_tryClaimFireBoundary(uid, task, dueBoundary, now)) {
      claimedElsewhereBoundary = dueBoundary;
      log.info(`fire skipped duplicate uid=${uid} id=${taskId} boundary=${dueBoundary.toISOString()}`);
    } else {
      try {
        // Stamp last_run_at FIRST (and disable on one_time) so a slow fire
        // can't get re-picked by a future re-schedule.
        if (!task.personal_bot) await _markRan(uid, taskId, now.toISOString(), task.schedule.type === 'one_time');
      } catch (err) {
        _releaseFireBoundaryClaim(uid, task, dueBoundary);
        log.warn(`fire mark failed id=${taskId}: ${(err as Error).message}`);
        const fresh = await _readOne(uid, taskId);
        if (fresh) _scheduleTask(uid, fresh);
        return;
      }
      const gate = await _personalBotGate(uid, task, dueBoundary, 'normal_schedule');
      if (!gate.allow) {
        _emitFire({
          type: 'fire_skipped',
          task_id: taskId,
          user_id: uid,
          title: _buildFireTitle(task),
          reason: (gate.reason === 'already_dispatched' || gate.reason === 'timezone_changed'
            ? gate.reason
            : 'reservation_failed'),
        });
      } else {
        try {
          const result = await _fireTask(uid, task, undefined, gate.runKey);
          if (task.personal_bot && result.ok) await _markRan(uid, taskId, now.toISOString(), task.schedule.type === 'one_time');
          await _personalBotRecordOutcome(uid, task.id, gate.plannedAtUtc, result);
        } catch (err) {
          log.warn(`fire failed id=${taskId}: ${(err as Error).message}`);
          await _personalBotRecordOutcome(uid, task.id, gate.plannedAtUtc, { ok: false, error: 'run_failed' });
        }
      }
    }
  }
  // Re-read for fresh last_run_at / enabled state, then reschedule. This
  // is what makes the cap (MAX_TIMEOUT_MS) self-correcting — if the
  // capped timer fired before the actual due time, no fire happens but a
  // new timer goes in for the remaining gap (or up to another MAX cap).
  const fresh = await _readOne(uid, taskId);
  if (fresh) _scheduleTask(uid, fresh, claimedElsewhereBoundary || undefined);
}

export function _onTimerFireForTest(uid: string, taskId: string): Promise<void> {
  return _onTimerFire(uid, taskId);
}

/** Cancel + re-register every timer. Called on system resume so any
 *  task that became due during sleep fires within ms instead of waiting
 *  out the (capped, but possibly hour-long) pre-sleep timer. */
async function _rescheduleAll(uid: string): Promise<void> {
  // Cancel everything in one pass.
  for (const id of Array.from(_timers.keys())) _cancelTimer(id);
  const tasks = await listTasks(uid);
  for (const t of tasks) _scheduleTask(uid, t);
  log.info(`rescheduler ran timers=${_timers.size}`);
}

export function nextDueAtForTest(task: AutoTask, now: Date): Date | null {
  return _nextDueAt(task, now, _scheduleBaseline(task));
}

/** Public CRUD hook — call after any task mutation lands on disk. */
function _onTaskMutated(uid: string, task: AutoTask | null, taskId?: string): void {
  if (task) _scheduleTask(uid, task);
  else if (taskId) _cancelTimer(taskId);
}

/** Initial bootstrap — list every task and register a timer for each
 *  enabled / own-device one. Called once on startup; deferred via
 *  the deferred boot phase (util/boot_init.ts) so first-paint doesn't pay
 *  the disk scan cost. */
/** Task events are invalidations only. This worker reconciles existing receipts;
 * it never calls wake/discovery, creates a conversation, or submits execution. */
type RoutineReceiptWatch={uid:string;current:()=>boolean;unsubscribe:()=>void;pending:Set<string>;draining:boolean};
let _routineReceiptWatch:RoutineReceiptWatch|null=null;
function _disposeRoutineReceiptWatch():void {
  const previous=_routineReceiptWatch;_routineReceiptWatch=null;
  previous?.pending.clear();previous?.unsubscribe();
}
function _bindRoutineReceiptWatch(uid:string):void {
  if(_routineReceiptWatch?.uid===uid&&_routineReceiptWatch.current())return;
  _disposeRoutineReceiptWatch();
  const account=captureSessionAccountGuard(uid);
  const state:RoutineReceiptWatch={uid,unsubscribe:()=>{},pending:new Set(),draining:false,current:()=>{
    try{account();return _started&&_routineReceiptWatch===state;}catch{return false;}
  }};
  _routineReceiptWatch=state;
  const drain=()=>{
    if(state.draining||!state.current()||!state.pending.size)return;
    state.draining=true;
    void Promise.resolve().then(async()=>{
      while(state.current()&&state.pending.size){
        const taskId=state.pending.values().next().value!;state.pending.delete(taskId);
        try{
          const task=await (await import('./cogseed_backend/task-store')).readCogSeedTask(uid,taskId);
          if(!state.current())return;
          if(!task||task.parentTaskId||!task.conversationId)continue;
          const conversation=await chats.getConversation(uid,task.conversationId);
          if(!state.current())return;
          const routineId=conversation?.origin_auto_task_id;if(!routineId)continue;
          const {runs}=await (await import('./personal_bot_routine_runs')).readRoutineLedger(uid);
          if(!state.current())return;
          for(const row of runs){
            if(!state.current())return;
            if(row.schemaVersion!==2||row.routineId!==routineId||row.intendedConversationId!==task.conversationId)continue;
            if(row.rootTaskId){if(row.rootTaskId!==taskId)continue;}
            else{
              const claim=await groupChat._readSubmitClaimStrict(uid,row.intendedConversationId,row.submitRequestId);
              if(!state.current())return;
              if(!claim||task.groupChatSourceMessageId!==claim.message_id
                ||task.requestId!==(task.executionKind==='group-chat'?'req-groupchat-run-'+claim.run_id:'req-followup-'+claim.message_id))continue;
            }
            await reconcilePersonalBotRoutineRuns(uid,routineId,{runKey:row.runKey,isCurrent:state.current});
          }
        }catch{if(state.current())log.warn('routine receipt reconciliation unavailable',{taskId});}
      }
    }).catch(()=>{/* Per-task errors are handled above; stop/account revocation discards work. */}).finally(()=>{
      state.draining=false;
      // Include a notification arriving between the final empty check and this microtask.
      if(state.current()&&state.pending.size)drain();
    });
  };
  state.unsubscribe=subscribeCogSeedDashboardChanges(uid,change=>{
    if(!state.current()||change.eventType&&!change.eventType.startsWith('task.'))return;
    state.pending.add(change.taskId);drain();
  });
}

export function startScheduler(): void {
  if(_started)return;_started=true;
  const start={};_schedulerStart=start;
  if(hasActiveUser())void _requestWake(getActiveUserId()).catch(e=>log.warn(`bootstrap failed: ${e.message}`));
  // Import lifetime follows start/stop, not account/wake work generations.
  import('electron').then(({powerMonitor})=>{
    if(!_started||_schedulerStart!==start||_resumeListenerAttached||!powerMonitor)return;
    _resumeListener=()=>{if(hasActiveUser())void _requestWake(getActiveUserId()).catch(e=>log.warn(`resume failed: ${e.message}`));};
    powerMonitor.on('resume',_resumeListener);_resumeListenerAttached=true;
    _removeResumeListener=()=>powerMonitor.removeListener('resume',_resumeListener!);
  }).catch(()=>{});
}

/** Re-read task configs after sync writes directly into cloud/auto_tasks.
 *  CRUD paths schedule their own task, but the sync engine bypasses those
 *  hooks while materializing files from another device. */
/**
 * 补跑一次漏掉的触发点（FR-13）。
 *
 * 只允许个人 Bot 例程、只允许策略不是「跳过」、只在绑定的这台设备上、且只
 * 补一个**从未派发过**的计划时间点。占位仍走同一本账，所以补跑和到点派发
 * 共享"同一触发点最多一次"的约束；重复点返回 `already_dispatched`。
 */
export interface RoutineReplayIdentity { runKey: string; generation: number }
export async function replayMissedRoutineRun(uid:string,routineId:string,plannedAtUtc:string,identity?:RoutineReplayIdentity):Promise<TaskRunResult>{
  const task=await _readOne(uid,routineId);if(!task)return {ok:false,error:'not_found'};
  const error=await _routineReady(uid,task,false);if(error)return {ok:false,error};
  const ledger=await import('./personal_bot_routine_runs'),dispatch=await import('./personal_bot_routine_dispatch');
  const control=task.personal_bot!.control!,at=ledger.latestMissedBoundary(task.schedule,new Date());
  if(!at||at!==plannedAtUtc||!control.enabledBoundaryUtc||at<=control.enabledBoundaryUtc)return {ok:false,error:'invalid_replay_point'};
  const policy=task.personal_bot!.missed_run_policy||'skip';if(policy==='skip')return {ok:false,error:'missed_policy_skip'};
  const key=ledger.routineTriggerKey({kind:'time',plannedAtUtc:at});
  if(identity && (identity.generation!==control.generation || identity.runKey!==key))return {ok:false,error:'stale_replay_candidate'};
  let row=await ledger.readRoutineRunV2(uid,routineId,key),decision:RoutineDecisionAdmission|undefined;
  if(policy==='ask'){
    if(!row||row.phase!=='waiting_decision'||row.generation!==control.generation||row.configFingerprint!==control.configFingerprint)return {ok:false,error:'already_dispatched'};
    try{
      const current=await dispatch.validatePersonalBotRoutineTask(uid,task);current();
      if(!_sameRoutine(uid,task))return {ok:false,error:'routine_config_changed'};
      row=await ledger.confirmRoutineDecisionV2(uid,routineId,key,row.revision);
      decision={routineId,runKey:key,generation:row.generation,confirmation:row.decisionConfirmation!};
    }catch{return {ok:false,error:'already_dispatched'};}
  }else{
    if(row)return {ok:false,error:'already_dispatched'};
    if(control.handledThroughUtc&&at<=control.handledThroughUtc)return {ok:false,error:'invalid_replay_point'};
    try{
      const reserved=await _reserveTime(uid,task,at,'manual_replay','reserved');if(!reserved)return {ok:false,error:'already_dispatched'};row=reserved;
    }catch(error){return {ok:false,error:error instanceof Error&&error.message==='routine_reservation_changed'?'invalid_replay_point':'reservation_failed'};}
  }
  const result=await dispatch.dispatchPersonalBotRoutineRun(uid,routineId,key,decision);
  await _consumeRoutineAdmission(uid,task,key);
  return result.ok?{ok:true,cid:result.cid}:{ok:false,error:result.error||'awaiting_reconciliation'};
}
export async function personalBotReplayCandidate(uid:string,routineId:string,now=new Date()):Promise<string|null>{
  const task=await _readOne(uid,routineId);if(!task||await _routineReady(uid,task,false))return null;
  if((task.personal_bot!.missed_run_policy||'skip')==='skip')return null;
  const l=await import('./personal_bot_routine_runs'),at=l.latestMissedBoundary(task.schedule,now),c=task.personal_bot!.control!;
  if(!at||!c.enabledBoundaryUtc||at<=c.enabledBoundaryUtc)return null;
  const doc=await l.readRoutineLedger(uid);if(doc.issues.length)return null;
  const row=doc.runs.find(r=>r.routineId===routineId&&(r.schemaVersion===1?r.plannedAtUtc===at:r.runKey===l.routineTriggerKey({kind:'time',plannedAtUtc:at})));
  if(!row)return !c.handledThroughUtc||at>c.handledThroughUtc?at:null;
  return row.schemaVersion===2&&row.generation===c.generation&&row.configFingerprint===c.configFingerprint&&row.phase==='waiting_decision'?at:null;
}

export async function personalBotReplayDecision(uid:string,routineId:string):Promise<(RoutineReplayIdentity & {plannedAtUtc:string})|null>{
  const before=await _readOne(uid,routineId),control=before?.personal_bot?.control;
  if(!control)return null;
  const at=await personalBotReplayCandidate(uid,routineId);
  const current=await _readOne(uid,routineId),next=current?.personal_bot?.control;
  if(!at||!next||next.generation!==control.generation||next.configFingerprint!==control.configFingerprint)return null;
  const ledger=await import('./personal_bot_routine_runs');
  return {plannedAtUtc:at,generation:next.generation,runKey:ledger.routineTriggerKey({kind:'time',plannedAtUtc:at})};
}

/**
 * 唤醒/重启后核对个人 Bot 例程的派发记录（P1-B2）。
 *
 * 只核对有 personal_bot 配置的例程；记录里带会话引用的才查得到原任务，
 * 没带的（派发前进程就没了）一律停在待核对——没有证据说它没发出去，就
 * 不能重发。
 */
export async function reconcilePersonalBotRoutineRuns(
  uid: string, routineId?: string, scope?: {runKey?:string;isCurrent:()=>boolean},
): Promise<{ checked: number; awaiting: number; resolved: number; completed: number; completedMeaning: 'reconciliation_resolved' }> {
  // Deprecated compatibility field: completed is reconciliation-resolved,
  // never an execution outcome. New consumers use resolved.
  const totals = { checked: 0, awaiting: 0, resolved: 0, completed: 0, completedMeaning: 'reconciliation_resolved' as const };
  if (routineId !== undefined && !_isValidTaskId(routineId)) throw new Error('invalid routine id');
  const routines = new Map<string, AutoTask>();
  // An explicit ledger read remains valid after config deletion. Startup still
  // scans only current personal routines, so this does not broaden scheduling.
  if (routineId) {
    const task = await _readOne(uid, routineId);
    if (task?.personal_bot) routines.set(task.id, task);
  } else {
    for (const task of await listTasks(uid)) if (task.personal_bot) routines.set(task.id, task);
  }
  const ledger = await import('./personal_bot_routine_runs');
  const dispatch = await import('./personal_bot_routine_dispatch');
  const document = await ledger.readRoutineLedger(uid);
  if (document.issues.length) throw new Error('routine_ledger_unreadable');
  for (const row of document.runs) {
    if(scope&&!scope.isCurrent())break;
    if (routineId ? row.routineId !== routineId : !routines.has(row.routineId)) continue;
    if(scope?.runKey&&row.schemaVersion===2&&row.runKey!==scope.runKey)continue;
    totals.checked++;
    if (document.issues.length || row.schemaVersion !== 2) { totals.awaiting++; continue; }
    try {
      await dispatch.reconcilePersonalBotRoutineRun(uid, row.routineId, row.runKey,scope?.isCurrent);
      // Keep A3's native-only/current-generation/fingerprint consumption,
      // including terminal recovery; group proof is projection-only.
      const task = routines.get(row.routineId);
      if(scope&&!scope.isCurrent())break;
      if (task && row.trigger.kind === 'time') await _consumeRoutineAdmission(uid, task, row.runKey,scope?.isCurrent);
      const proof = await dispatch.readPersonalBotRoutineAdmission(uid, row.routineId, row.runKey, 'projection');
      if (proof) { proof.isCurrent(); totals.resolved++; }
      else totals.awaiting++;
    } catch { totals.awaiting++; }
  }
  // resolved counts readable exact receipts, never execution-completed tasks.
  totals.completed = totals.resolved;
  return totals;
}

export async function rescheduleAllForActiveUser(): Promise<void> {
  if (!hasActiveUser()) return;
  if(_started)await _requestWake(getActiveUserId());
}

export function stopScheduler(): void {
  _disposeRoutineReceiptWatch();
  _schedulerStart=null;
  _schedulerEpoch++;
  _removeResumeListener?.();_removeResumeListener=null;_resumeListener=null;_resumeListenerAttached=false;
  _wake=null;
  _routineTimers.clear();
  for (const id of Array.from(_timers.keys())) _cancelTimer(id);
  _started = false;
  log.info('scheduler stopped');
}
