/**
 * Personal Bot — 个人 Bot 本地工作台的归属与入口（P0-A1）。
 *
 * 一个 CogSeed 应用可以管理多个具名 Bot，每个 Bot 就是当前用户可读取的
 * 原生 Agent（自建或已安装市场定义）：稳定 Agent ID 是身份，显示名可改。
 * 工作台复用这些 Agent 的原 ID 与配置，
 * 不复制或迁移；外接 CLI / P3394、管理专用 Agent 与指挥官不进入这条路。
 * 导航只列已使用或明确添加的身份；可安装/可用目录仍由 Agent 注册表管理。
 *
 * 会话归属存在 `Conversation.personal_bot_agent_id`：只有携带该字段的
 * 会话属于某个 Bot 的工作台。普通会话即便起始 Agent 相同，也不会因为
 * 参与者快照而被吸收进来。
 *
 * 本模块只管「身份校验 + 会话归属 + 规则引用」；任务、事件、产物仍然
 * 读 `cogseed_backend` 的同一套记录，不另建任务存储。
 */

import type { RoutineRunV2 } from './personal_bot_routine_runs';
import type { ReadInputProof } from '../util/read-input-proof';
import { conversationLayout } from '../util/project-layout';
import { createLogger } from '../logger';
import { getLanguage } from './config';
import { descriptionLang } from '../i18n';
import {
  getAgentForChatDispatch,
  getAgentDispatchPolicy,
  isAgentChatDispatchable,
  listAgentsForUser,
  isCliAgent,
  isP3394GatewayAgent,
  type Agent,
} from './agents';
import {
  ensurePersonalBotConversation,
  listPersonalBotConversations,
  listUsedAssistantIds,
  createConversation,
  getConversation,
  type Conversation,
} from './chats';
import { safeId } from '../storage';
import { addPersonalBotShelfId, readHiddenPersonalBotShelfIds, readPersonalBotShelfIds } from './personal_bot_shelf';

const log = createLogger('personal_bot');

export type PersonalBotErrorCode =
  | 'invalid_agent_id'
  | 'invalid_mode'
  | 'invalid_space_id'
  | 'space_unavailable'
  | 'agent_outside_space'
  | 'agent_not_found'
  | 'agent_not_self_built'
  | 'agent_commander_reserved'
  | 'agent_not_native_runtime'
  | 'agent_management_only'
  | 'agent_disabled'
  | 'invalid_hidden'
  | 'conversation_not_found'
  | 'invalid_asset_id'
  | 'invalid_rule'
  | 'rule_asset_unavailable'
  | 'rule_version_changed'
  | 'rule_limit_reached';

export class PersonalBotError extends Error {
  constructor(message: string, readonly code: PersonalBotErrorCode) {
    super(message);
    this.name = 'PersonalBotError';
  }
}

/** 两种旧入口均打开助手当前空间的主对话。 */
export type PersonalBotOpenMode = 'latest' | 'new';

export interface OpenPersonalBotConversationInput {
  agentId?: unknown;
  mode?: unknown;
  spaceId?: unknown;
}

/** Renderer 可见的 Bot 身份投影：不带 workflow / skill / 连接器等运行细节。 */
export interface PersonalBotSummary {
  agent_id: string;
  name: string;
  description: string;
  icon?: string;
  color?: string;
  enabled: boolean;
  source: Agent['source'];
  model_policy?: 'locked' | 'agent_default';
}

export interface PersonalBotSessionSummary {
  conversation_id: string;
  title: string;
  created_at: string;
  updated_at: string;
  space_id: string | null;
  checkpoint_branch?: true;
  resumable?: true;
}

export interface PersonalBotSessionGroup {
  space_id: string | null;
  space_name: string | null;
  sessions: PersonalBotSessionSummary[];
  total: number;
  next_offset: number | null;
}

export interface OpenPersonalBotConversationResult {
  bot: PersonalBotSummary;
  conversation_id: string;
  /** true 表示此次首次建立主对话。 */
  created: boolean;
}

/** 原生 Runtime = 无 runtime 字段或 in_process；外接 CLI / P3394 网关排除。 */
function hasNativeRuntime(agent: Agent): boolean {
  if (isCliAgent(agent) || isP3394GatewayAgent(agent)) return false;
  return !agent.runtime || agent.runtime.kind === 'in_process';
}

// Directory availability is a read-only projection, never execution authority.
export async function isPersonalBotAvailable(userId: string, agent: Agent, proof?: ReadInputProof): Promise<boolean> {
  return isLocallyAvailable(agent) && isAgentChatDispatchable(await getAgentDispatchPolicy(userId, agent.agent_id, proof));
}

async function projection(userId: string, agent: Agent, proof?: ReadInputProof): Promise<PersonalBotSummary> {
  const lang = descriptionLang(getLanguage());
  return {
    agent_id: agent.agent_id,
    name: agent.name,
    description: (lang === 'zh' ? agent.description_zh : agent.description_en) || '',
    ...(agent.icon ? { icon: agent.icon } : {}),
    ...(agent.color ? { color: agent.color } : {}),
    enabled: await isPersonalBotAvailable(userId, agent, proof),
    source: agent.source,
    ...(agent.creator_binding ? { model_policy: 'locked' as const }
      : agent.default_model ? { model_policy: 'agent_default' as const } : {}),
  };
}

function isLocallyAvailable(agent: Agent): boolean {
  return agent.enabled !== false && agent.hub_disabled !== true
    && agent.dependency_state?.status !== 'deps_blocked';
}

/** Pure identity predicate shared with collaboration availability. Same rule
 *  as the private catalog filter below; it never grants dispatch. */
export function isPersonalBotAgentDefinition(
  agent: Pick<Agent, 'agent_id' | 'source' | 'interaction_mode' | 'runtime'>,
): boolean {
  return (agent.source === 'custom' || agent.source === 'marketplace')
    && agent.agent_id !== 'commander'
    && agent.interaction_mode !== 'management_only' && hasNativeRuntime(agent as Agent);
}

function isPersonalBotDefinition(agent: Agent): boolean {
  return isPersonalBotAgentDefinition(agent);
}

/**
 * 校验一个 Agent 能不能作为个人 Bot 使用，并返回运行配置。
 *
 * `submit: true` 时额外要求当前可派发（已启用、非 management_only、未被
 * Hub 停用），用于真正要执行任务的路径；只读列举时用 `submit: false`，
 * 这样停用的 Bot 仍能看到历史与规则。结论来自 Agent 注册表的加载期事实，
 * 不做第二套判定。
 */
export async function resolvePersonalBotAgent(
  userId: string,
  agentId: unknown,
  opts?: { submit?: boolean; proof?: ReadInputProof },
): Promise<Agent> {
  const id = typeof agentId === 'string' ? agentId.trim() : '';
  if (!id || !safeId(id)) {
    throw new PersonalBotError('invalid personal bot agent id', 'invalid_agent_id');
  }
  // Dispatch refreshes installed Hub state before the fresh catalog facts below.
  // Read-only directory/history resolution must not trigger that network path.
  const chatDispatchable = opts?.submit
    ? await getAgentForChatDispatch(userId, id, opts?.proof).catch((error: unknown) => {
      log.warn('personal bot agent lookup failed', {
        agent_id: id, error: error instanceof Error ? error.message : String(error),
      });
      return null;
    })
    : null;
  // Sealed ownership checks need this exact native definition and its actual
  // dependencies, not every unrelated marketplace installation's freshness.
  const agent = (await listAgentsForUser(userId, opts?.proof, opts?.proof ? id : undefined)).find((item) => item.agent_id === id) ?? null;
  if (!agent) throw new PersonalBotError('personal bot agent not found', 'agent_not_found');
  if (agent.source !== 'custom' && agent.source !== 'marketplace') {
    throw new PersonalBotError('personal bot must be a local agent definition', 'agent_not_self_built');
  }
  if (agent.agent_id === 'commander') {
    throw new PersonalBotError('commander is not a personal assistant', 'agent_commander_reserved');
  }
  if (!hasNativeRuntime(agent)) {
    throw new PersonalBotError('personal bot must run on the native runtime', 'agent_not_native_runtime');
  }
  // 管理专用 Agent 有独立的管理界面，不作为可对话的个人 Bot。
  if (agent.interaction_mode === 'management_only') {
    throw new PersonalBotError('management-only agents cannot be personal bots', 'agent_management_only');
  }
  if (opts?.submit) {
    if (!isLocallyAvailable(agent) || !chatDispatchable || !isLocallyAvailable(chatDispatchable)
      || !isPersonalBotDefinition(chatDispatchable)) {
      throw new PersonalBotError('personal bot agent is not dispatchable', 'agent_disabled');
    }
    return chatDispatchable;
  }
  return agent;
}

/** Used/explicitly added native assistants only. The full Agent catalog is
 * separate; installation alone never populates the navigation shelf. */
export async function listPersonalBotBots(userId: string, options: { includeHidden?: boolean } = {}): Promise<PersonalBotSummary[]> {
  const [agents, explicitIds, usedIds, hiddenIds] = await Promise.all([
    listAgentsForUser(userId), readPersonalBotShelfIds(userId), listUsedAssistantIds(userId),
    readHiddenPersonalBotShelfIds(userId),
  ]);
  // Common favorites = (explicit ∪ used) − hidden. Hidden still keeps the
  // definition, history and workbench readable; the full Agent catalog is the
  // independent recovery path.
  const hidden = new Set(hiddenIds);
  const visible = new Set([...explicitIds, ...usedIds, ...(options.includeHidden ? hiddenIds : [])]
    .filter((id) => options.includeHidden || !hidden.has(id)));
  const rows = await Promise.all(agents.filter(agent => visible.has(agent.agent_id) && isPersonalBotDefinition(agent))
    .map((agent) => projection(userId, agent)));
  return rows.sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/** Explicit Use/add records membership without opening a chat or running a
 * task. Eligibility is checked locally; send still owns fresh authorization.
 * Disabled assistants may be re-added (membership must not enable them). */
export async function addPersonalBotToShelf(userId: string, agentId: unknown, requestId?: string): Promise<PersonalBotSummary> {
  if (requestId !== undefined) {
    if (typeof agentId !== 'string' || !safeId(agentId)) throw new Error('invalid assistant id');
    const { completePersonalAssistantCreation } = await import('./personal_bot_creation');
    const created = await completePersonalAssistantCreation(userId, requestId, agentId);
    if (!created) throw new Error('assistant creation unavailable');
    return projection(userId, created);
  }
  const agent = await resolvePersonalBotAgent(userId, agentId);
  await addPersonalBotShelfId(userId, agent.agent_id);
  return projection(userId, agent);
}

/** Explicitly move one native assistant out of (or back into) the common shelf.
 * This is navigation only: it never enables/disables, runs or deletes. */
export async function setPersonalBotShelfVisibility(userId: string, agentId: unknown, hidden: unknown): Promise<boolean> {
  if (typeof hidden !== 'boolean') throw new PersonalBotError('invalid shelf visibility flag', 'invalid_hidden');
  const agent = await resolvePersonalBotAgent(userId, agentId);
  if (agent.agent_id === 'commander') throw new PersonalBotError('commander is not a personal assistant', 'agent_commander_reserved');
  const { setPersonalBotShelfVisibility: write } = await import('./personal_bot_shelf');
  await write(userId, agent.agent_id, hidden);
  return hidden;
}

export function isResumablePersonalBotSession(conversation: Conversation): boolean {
  return conversation.kind === 'normal' && !conversation.deleted_at && !!conversation.personal_bot_agent_id
    && (!!conversation.space_id || (conversation.personal_bot_default_scope === true && !conversation.project_id));
}

export function sessionSummary(conversation: Conversation): PersonalBotSessionSummary {
  return {
    conversation_id: conversation.conversation_id,
    title: conversation.title,
    created_at: conversation.created_at,
    updated_at: conversation.updated_at,
    space_id: conversation.space_id || null,
    ...(conversation.kind === 'checkpoint-branch' ? { checkpoint_branch: true as const } : {}),
    ...(isResumablePersonalBotSession(conversation) ? { resumable: true as const } : {}),
  };
}

/** Renderer 可见的例程摘要（只读；启用/改配置仍走既有自动任务入口）。 */
export interface PersonalBotRoutineSummary {
  routineId: string;
  title: string;
  enabled: boolean;
  timezone: string;
  missedRunPolicy: string;
  backgroundConfirmed: boolean;
  scheduleType: string;
  generation?: number;
  adoptionReason?: string;
  blockReason?: string;
  ledgerIssues?: Array<{line: number; reason: string}>;
  latestRun?: PersonalBotRoutineRunProjection;
  decision?: {runKey: string; plannedAtUtc: string; generation: number};
  lastRunAt?: string;
  /** 为什么这条例程现在不会触发；缺失表示按计划正常。 */
  pausedReason?: 'device_changed' | 'timezone_changed';
}

export interface PersonalBotRoutineProjectionContext {
  /** 当前设备的稳定标识（与本机不符 = 设备已更换）。 */
  currentDeviceId?: string;
  /** 当前系统 IANA 时区（与绑定不符 = 时区已变）。 */
  currentTimezone?: string;
}

/**
 * 从自动任务记录里挑出属于这个 Bot 的例程。
 *
 * 纯投影：不解析调度、不判断到点，只把既有字段摊平成界面能直接显示的形状。
 * 没有 `personal_bot` 配置段的自动任务不属于任何 Bot，不会出现在这里。
 */
export function projectPersonalBotRoutines(
  tasks: ReadonlyArray<{
    id: string;
    title?: string;
    content?: string;
    enabled?: boolean;
    device_id?: string;
    personal_bot?: {
      agentId: string;
      timezone: string;
      missed_run_policy?: string;
      background_confirmed?: boolean;
      grant_refs?: string[];
      control?: {generation: number; configFingerprint: string};
    };
    schedule?: { type?: string };
    last_run_at?: string;
  }>,
  agentId: string,
  context: PersonalBotRoutineProjectionContext = {},
): PersonalBotRoutineSummary[] {
  if (!safeId(agentId)) return [];
  return tasks
    .filter((task) => task.personal_bot && task.personal_bot.agentId === agentId)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((task) => ({
      routineId: task.id,
      title: (task.title && task.title.trim()) || (task.content || '').trim().slice(0, 60) || task.id,
      enabled: task.enabled !== false,
      timezone: task.personal_bot!.timezone,
      missedRunPolicy: task.personal_bot!.missed_run_policy === 'run_once' || task.personal_bot!.missed_run_policy === 'ask'
        ? task.personal_bot!.missed_run_policy
        : 'skip',
      backgroundConfirmed: task.personal_bot!.background_confirmed === true,
      scheduleType: task.schedule?.type || '',
      ...(task.personal_bot!.control ? {generation:task.personal_bot!.control.generation} : {adoptionReason:'routine_adoption_required'}),
      ...(task.personal_bot!.grant_refs?.length ? {blockReason:'routine_grants_unsupported'} : {}),
      ...(task.last_run_at ? { lastRunAt: task.last_run_at } : {}),
      // 设备或时区变了就不再按原计划跑；这里只如实标出原因，暂停/重绑仍由用户确认。
      ...(pauseReasonOf(task, context) ? { pausedReason: pauseReasonOf(task, context)! } : {}),
    }));
}

function pauseReasonOf(
  task: { device_id?: string; personal_bot?: { timezone: string } },
  context: PersonalBotRoutineProjectionContext,
): 'device_changed' | 'timezone_changed' | undefined {
  if (task.device_id && context.currentDeviceId && task.device_id !== context.currentDeviceId) {
    return 'device_changed';
  }
  const bound = task.personal_bot?.timezone || '';
  if (bound && context.currentTimezone && bound !== context.currentTimezone) return 'timezone_changed';
  return undefined;
}

/** 某个 Bot 的例程（读既有自动任务记录，不另建存储）。 */
export async function listPersonalBotRoutines(
  userId: string,
  agentId: unknown,
): Promise<PersonalBotRoutineSummary[]> {
  const agent = await resolvePersonalBotAgent(userId, agentId);
  const auto = await import('./auto_tasks');
  const dispatch = await import('./personal_bot_routine_dispatch');
  const tasks = await auto.listTasksForDisplay(userId,{agentId:agent.agent_id});
  const summaries = projectPersonalBotRoutines(tasks as never, agent.agent_id, {
    currentDeviceId: auto.getCurrentDevice().id,
    currentTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  const {issues} = await (await import('./personal_bot_routine_runs')).readRoutineLedger(userId);
  if (issues.length && !summaries.length) throw new Error('routine_ledger_unreadable');
  for (const summary of summaries) {
    const task=tasks.find(t=>t.id===summary.routineId)!;
    if(task.personal_bot?.control?.configFingerprint!==dispatch.personalBotRoutineConfigFingerprint(task))summary.adoptionReason='routine_adoption_required';
    if(summary.pausedReason)summary.blockReason=summary.pausedReason;
    summary.ledgerIssues=issues.slice(0,200);
    if(task.routineStatus){
      summary.latestRun=task.routineStatus;
      if(task.routineStatus.phase==='blocked'&&task.routineStatus.reason)summary.blockReason=task.routineStatus.reason;
    }
    if(!issues.length)summary.decision=await auto.personalBotReplayDecision(userId,summary.routineId) ?? undefined;
  }
  return summaries;
}

/** Current display is separate from the append-only ledger's last-known
 * terminal. Read locks have ended before the owning receipt reads begin. */
export interface PersonalBotRoutineRunProjection {
  schemaVersion: number; routineId: string; runKey?: string;
  trigger?: RoutineRunV2['trigger']; phase: string; recordedAt: string;
  generation?: number; plannedAtUtc?: string; executionStartedAt?: string; source: string;
  executionStatus?: RoutineRunV2['executionStatus']; rootTaskId?: string; conversationId?: string;
  lastKnownPhase?: string;
  reason?: string;
}
/** Latest attempt, independent of current config generation or trial UI intent. */
export function latestPersonalBotRoutineRun(runs:Awaited<ReturnType<typeof import('./personal_bot_routine_runs').readRoutineLedger>>['runs'],routineId:string){
  return runs.filter(row=>row.routineId===routineId).reduce<(typeof runs)[number]|undefined>((latest,row)=>{
    if(!latest)return row;
    const previous=Date.parse(latest.recordedAt),next=Date.parse(row.recordedAt);
    return Number.isFinite(next)&&(!Number.isFinite(previous)||next>=previous)?row:latest;
  },undefined);
}
export async function projectRoutineReceipt(userId:string,row:Awaited<ReturnType<typeof import('./personal_bot_routine_runs').readRoutineLedger>>['runs'][number]):Promise<PersonalBotRoutineRunProjection>{
  if(row.schemaVersion===1)return {...row,phase:'awaiting_reconciliation',lastKnownPhase:row.status};
  const base:PersonalBotRoutineRunProjection={schemaVersion:2,routineId:row.routineId,runKey:row.runKey,trigger:row.trigger,
    generation:row.generation,source:row.source,phase:row.phase,recordedAt:row.recordedAt,
    ...(row.trigger.kind==='time'?{plannedAtUtc:row.trigger.plannedAtUtc}:{}),lastKnownPhase:row.phase};
  // A stored reason describes the ledger observation, which fresh proof can supersede.
  const ledgerReason=row.reason?{reason:row.reason}:{};
  if(!row.rootTaskId&&!row.acceptedRunId&&['reserved','waiting_decision','skipped','blocked'].includes(row.phase))return {...base,...ledgerReason};
  const unresolved={...base,...ledgerReason,phase:'awaiting_reconciliation'};
  const proof=await (await import('./personal_bot_routine_dispatch')).readPersonalBotRoutineAdmission(userId,row.routineId,row.runKey,'projection');
  if(!proof)return unresolved;
  try {proof.isCurrent();return {...base,phase:proof.row.phase,executionStatus:proof.row.executionStatus,
    rootTaskId:proof.row.rootTaskId,conversationId:proof.row.intendedConversationId,executionStartedAt:proof.executionStartedAt};}
  catch{return unresolved;}
}
export async function readPersonalBotRoutineRuns(userId:string,routineId:string,limit=50){
  if(!safeId(routineId))throw new Error('invalid routine id');
  const {runs,issues}=await (await import('./personal_bot_routine_runs')).readRoutineLedger(userId);
  const bounded=runs.filter(row=>row.routineId===routineId).sort((a,b)=>{
    const at=(r:typeof a)=>r.schemaVersion===1?r.plannedAtUtc:r.trigger.kind==='time'?r.trigger.plannedAtUtc:r.recordedAt;
    return at(b).localeCompare(at(a));
  }).slice(0,Math.max(1,Math.min(200,limit)));
  return {routineId,runs:await Promise.all(bounded.map(row=>projectRoutineReceipt(userId,row))),issues:issues.slice(0,200)};
}

/** 某个 Bot 的会话历史，按最近活动倒序。 */
export async function listPersonalBotSessions(
  userId: string,
  agentId: unknown,
  limit = 20,
  spaceId?: unknown,
  offset = 0,
  conversationIds?: unknown,
): Promise<PersonalBotSessionSummary[]> {
  let ids: Set<string> | undefined;
  if (conversationIds !== undefined) {
    if (!Array.isArray(conversationIds) || conversationIds.length > 100
      || conversationIds.some(id => typeof id !== 'string' || !safeId(id))) {
      throw new Error('invalid history selection');
    }
    ids = new Set(conversationIds);
  }
  const agent = await resolvePersonalBotAgent(userId, agentId);
  const scope = spaceId === undefined ? undefined : normalizePersonalBotSpace(spaceId);
  const rows = await listPersonalBotConversations(userId, agent.agent_id, 0, scope, ids);
  if (!ids) return rows.slice(offset, limit > 0 ? offset + limit : undefined).map(sessionSummary);
  // An id is a filter, never proof of membership. Recheck current read
  // access per space before returning even a historical title to the board.
  const allowed = new Set<string>();
  for (const space of new Set(rows.map(row => row.space_id))) {
    if (!space) continue;
    try {
      await validatePersonalBotSpace(userId, space, agent.agent_id, undefined, 'read');
      allowed.add(space);
    } catch { /* Unavailable or revoked workspace. */ }
  }
  return rows.filter(row => !row.space_id || allowed.has(row.space_id))
    .slice(offset, offset + limit).map(sessionSummary);
}

function normalizePersonalBotSpace(spaceId: unknown): string | null {
  if (spaceId === undefined || spaceId === null) return null;
  if (typeof spaceId !== 'string' || !spaceId.trim() || !safeId(spaceId.trim())) {
    throw new PersonalBotError('invalid personal bot space id', 'invalid_space_id');
  }
  return spaceId.trim();
}

/** Shared personal read/dispatch admission. Null retains the existing default
 * workspace contract; explicit spaces require the exact owner in a verified
 * effective set. `read` retains disabled definitions as historical members;
 * the default `execute` additionally excludes disabled/unavailable members.
 * UI/global S1 is never authority for personal admission. */
export async function validatePersonalBotSpace(
  userId: string, spaceId: string | null, agentId: string, proof?: ReadInputProof,
  operation: 'read' | 'execute' = 'execute',
): Promise<ReadonlySet<string> | undefined> {
  if (spaceId === null) return;
  const { inspectSpaceScope, isGroupSpaceId } = await import('./spaces');
  if (isGroupSpaceId(spaceId)) throw new PersonalBotError('group space is not personal', 'space_unavailable');
  const scope = await inspectSpaceScope(userId, spaceId, { strict: true, proof, operation });
  if (scope.state === 'unverifiable') {
    throw new PersonalBotError('personal bot space is unavailable', 'space_unavailable');
  }
  if (scope.state !== 'restricted' || !scope.agents.has(agentId)) {
    throw new PersonalBotError('personal bot is outside the space scope', 'agent_outside_space');
  }
  return scope.skills;
}

export async function listPersonalBotSessionGroups(
  userId: string,
  agentId: unknown,
  limit = 20,
): Promise<PersonalBotSessionGroup[]> {
  const agent = await resolvePersonalBotAgent(userId, agentId);
  const rows = await listPersonalBotConversations(userId, agent.agent_id, 0);
  const grouped = new Map<string | null, Conversation[]>([[null, []]]);
  for (const row of rows) {
    const spaceId = row.space_id || null;
    if (!grouped.has(spaceId)) grouped.set(spaceId, []);
    grouped.get(spaceId)!.push(row);
  }
  const { getSpace, listReceptionSpacesReadOnly, resolveSpaceScope, isGroupSpaceId } = await import('./spaces');
  const spaces = await listReceptionSpacesReadOnly(userId);
  const availableSpaces = await Promise.all(spaces.map(async (space) => {
    if (isGroupSpaceId(space.space_id)) return null;
    const scope = await resolveSpaceScope(userId, space.space_id);
    return !scope || scope.agents.includes(agent.agent_id) ? space : null;
  }));
  for (const space of availableSpaces) {
    if (space && !grouped.has(space.space_id)) grouped.set(space.space_id, []);
  }
  return Promise.all([...grouped].map(async ([spaceId, conversations]) => ({
    space_id: spaceId,
    space_name: spaceId ? (await getSpace(userId, spaceId))?.name || null : null,
    sessions: conversations.slice(0, limit).map(sessionSummary),
    total: conversations.length,
    next_offset: conversations.length > limit ? limit : null,
  })));
}

/** 把会话楼层交给 Bot：首轮消息据此进入"隐含楼层 → 原生 Runtime"链路。 */
async function _assignFloor(userId: string, cid: string, agentId: string): Promise<void> {
  try {
    const { setActiveRecipient } = await import('./group_chat/state');
    await setActiveRecipient(userId, cid, agentId);
  } catch (error) {
    log.warn('personal bot floor assignment failed', {
      cid,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Internal routine creation: exact reserved CID; no latest/revival or grants. */
export async function createPersonalBotRoutineConversation(userId: string, input: {
  agentId: string; spaceId: string | null; projectId?: string;
  conversationId: string; routineId: string; title: string; isCurrent: () => boolean;
}): Promise<Conversation> {
  const current = () => { if (!input.isCurrent()) throw new Error('routine authority changed'); };
  current();
  await resolvePersonalBotAgent(userId, input.agentId, { submit: true });
  const spaceId = normalizePersonalBotSpace(input.spaceId);
  await validatePersonalBotSpace(userId, spaceId, input.agentId);
  current();
  const conversation = await createConversation(userId, {
    agentId: input.agentId, personalBotAgentId: input.agentId, originAutoTaskId: input.routineId,
    conversationId: input.conversationId, title: input.title,
    ...(spaceId ? { spaceId } : input.projectId ? {} : { personalBotDefaultScope: true }),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    isCurrent: input.isCurrent,
  });
  const exact = (row: Conversation | null) => !!row && !row.deleted_at
    && row.conversation_id === input.conversationId && row.personal_bot_agent_id === input.agentId
    && row.origin_auto_task_id === input.routineId && (row.space_id || null) === spaceId
    && (row.project_id || '') === (input.projectId || '');
  current();
  if (!exact(conversation)) throw new Error('routine conversation collision');
  await _assignFloor(userId, conversation.conversation_id, input.agentId);
  current();
  const state = await (await import('./group_chat/state')).readState(userId, conversation.conversation_id);
  const workspace = await (await import('./group_chat/conv_workspace')).getConversationWorkspacePath(userId, conversation.conversation_id);
  const stored = await getConversation(userId, conversation.conversation_id);
  current();
  if (!exact(stored) || state.active_recipient !== input.agentId || !workspace) throw new Error('routine conversation binding unavailable');
  return stored!;
}

/** 兼容旧入口的 new 请求。打开和普通发送共用主对话，打开本身不写消息。 */
export async function openPersonalBotConversation(
  userId: string,
  input: OpenPersonalBotConversationInput = {},
): Promise<OpenPersonalBotConversationResult> {
  if (input.mode !== undefined && input.mode !== 'latest' && input.mode !== 'new') {
    throw new PersonalBotError('unsupported personal bot open mode', 'invalid_mode');
  }
  const agent = await resolvePersonalBotAgent(userId, input.agentId);
  const bot = await projection(userId, agent);
  const spaceId = normalizePersonalBotSpace(input.spaceId);
  await validatePersonalBotSpace(userId, spaceId, agent.agent_id);
  const { conversation, created } = await ensurePersonalBotConversation(userId, agent.agent_id, spaceId, {
  });
  await _assignFloor(userId, conversation.conversation_id, agent.agent_id);
  log.info(`opened personal bot conversation user=${userId} agent=${agent.agent_id} cid=${conversation.conversation_id} created=${created}`);
  return { bot, conversation_id: conversation.conversation_id, created };
}

/** 会话是否属于某个个人 Bot（供派发前与任务投影校验归属）。 */
export async function conversationBelongsToPersonalBot(
  conversation: Conversation | null | undefined,
  agentId: string,
): Promise<boolean> {
  return !!conversation
    && !!safeId(agentId)
    && conversation.personal_bot_agent_id === agentId;
}

/**
 * 一条会话的个人 Bot 绑定（工作台面板据此决定是否显示）。
 *
 * Bot 已被删除或不再可读时仍返回 `agentId`——会话归属不会因为 Bot 消失而
 * 变成普通会话；此时 `bot` 为 null，界面按"Bot 不可用"处理。
 */
export async function getPersonalBotBinding(
  userId: string,
  cid: string,
  proof?: ReadInputProof,
): Promise<{
  agentId: string;
  bot: PersonalBotSummary | null;
  spaceId: string | null;
  spaceName: string | null;
  availability: { canSend: boolean; reason?: PersonalBotErrorCode | 'unavailable' };
} | null> {
  if (!safeId(cid)) return null;
  if(proof){const layout=conversationLayout(userId,cid);proof.file(layout.metaFile);proof.file(layout.indexFile);}
  const conversation = await getConversation(userId, cid);
  const agentId = conversation?.personal_bot_agent_id;
  if (!agentId || !safeId(agentId)) return null;
  const spaceId = conversation?.space_id || null;
  const { getSpace } = await import('./spaces');
  const space = spaceId ? await getSpace(userId, spaceId) : null;
  let bot: PersonalBotSummary | null = null;
  let reason: PersonalBotErrorCode | 'unavailable' | undefined;
  try {
    bot = await projection(userId, await resolvePersonalBotAgent(userId, agentId,{proof}),proof);
    // History binding is local browsing. Only actual submission refreshes Hub.
    if (!bot.enabled) throw new PersonalBotError('personal bot agent is not dispatchable', 'agent_disabled');
    await validatePersonalBotSpace(userId, spaceId, agentId, proof);
  } catch (error) {
    reason = error instanceof PersonalBotError ? error.code : 'unavailable';
    log.warn('personal bot binding resolves without a bot', {
      agent_id: agentId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { agentId, bot, spaceId, spaceName: space?.name || null,
    availability: reason ? { canSend: false, reason } : { canSend: true } };
}

/**
 * 派发前的个人 Bot 归属解析（供 `group_chat/index.ts::send` 调用）。
 *
 * 返回非 null 表示这条会话属于某个 Bot。调用方的语义是：
 * - 收件人只能是这个 Bot，别的一律拒绝（不静默改派）；
 * - 不要附加结构化单接收者路由（`userRoute` / `forceTo`），也不要解析
 *   `implicitActiveRecipient`——首轮必须走"隐含楼层 → 原生 Runtime"的既有
 *   受理链路，否则首轮会落到 Group Chat 执行器并生成 group-chat 投影任务，
 *   之后每一轮都被所有者原则留在那里。
 *
 * 楼层（`active_recipient`）在这里顺手校正：打开工作台时已写入，缺失或
 * 被改走时按绑定恢复一次。
 */
export async function resolvePersonalBotSendRoute(
  userId: string,
  cid: string,
): Promise<{ agentId: string } | null> {
  if (!safeId(cid)) return null;
  const conversation = await getConversation(userId, cid);
  const agentId = conversation?.personal_bot_agent_id;
  if (!agentId || !safeId(agentId)) return null;
  await resolvePersonalBotAgent(userId, agentId, { submit: true });
  await validatePersonalBotSpace(userId, conversation?.space_id || null, agentId);
  const { readState, setActiveRecipient } = await import('./group_chat/state');
  const state = await readState(userId, cid);
  if (state.coding_project_dir_explicit === true) {
    const { getConversationWorkspacePath } = await import('./group_chat/conv_workspace');
    await getConversationWorkspacePath(userId, cid);
  }
  if (state.active_recipient !== agentId) {
    await setActiveRecipient(userId, cid, agentId);
    log.info(`restored personal bot floor user=${userId} cid=${cid} agent=${agentId}`);
  }
  return { agentId };
}
