import type { PersistedOutput } from '../../util/persisted-output';
import type { ToolExecutionUnconfirmed } from '../tool-execution-contract';
import { TRANSCRIPT_TOOL_DEFINITIONS, type TranscriptCorrectionEvidence } from '../transcript-tool-contract';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  cogseedRuntimeSessionsDir,
  userChatsDir,
  userCloudRoot,
  userLocalSessionsDir,
  userSessionsDir,
} from '../../paths';
import { genId12, safeId } from '../../storage';
import { isPathAllowed } from '../../util/path-sandbox';
import { normalizeToolCallBudget } from '../../util/execution-policy';
import type { RuntimeToolPolicy } from './kernel/types';

export const COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION = 2;

/**
 * `background` (decision 1B) marks a run that outlived its turn: the CLI process
 * was promoted instead of killed (see the B line / `promoteOnDeadline`), so the
 * run is still alive but no longer owns the foreground turn. It is deliberately
 * NOT terminal — completion/failure still arrives later as `completed`/`failed`,
 * and readers must treat it like `running` for liveness purposes.
 */
export type RuntimeStatus = 'started' | 'running' | 'background' | 'completed' | 'failed' | 'cancelled';

export interface RuntimeTextContext {
  type: 'text';
  content: string;
  label?: string;
}

export interface RuntimeFileContext {
  type: 'file';
  path: string;
  label?: string;
}

export type RuntimeContextItem = RuntimeTextContext | RuntimeFileContext;

export interface RuntimeAttachment {
  type: 'file';
  path: string;
  name?: string;
}

export interface RuntimeSkillVersionPin {
  skillId: string;
  version: string;
  manifestHash: string;
  revisionId?: string;
}

export interface RuntimeRunRequest {
  protocol_version: number;
  type: 'run';
  request_id: string;
  runtime_session_id: string;
  user_id: string;
  task: string;
  context: RuntimeContextItem[];
  attachments: RuntimeAttachment[];
  agent_id?: string;
  execution_kind?: 'cogseed-native' | 'local-cli';
  allowed_skill_ids?: string[];
  skill_version_pins?: RuntimeSkillVersionPin[];
  model_profile?: string;
  working_dir?: string;
  /** Canonical workspace root derived by the main process (ADR-006). */
  workspace_root?: string;
  workspace_id?: string;
  workspace_source?: 'task' | 'conversation' | 'space' | 'project' | 'default';
  temp_roots?: string[];
  protected_paths?: string[];
  /** Root task id of the delegation tree (observability only). */
  trace_id?: string;
  read_only_roots?: string[];
  writable_roots?: string[];
  /** Trusted capability grants derived by the main process from the persisted
   *  CogSeed task/session (never self-declared by the worker or the model). The
   *  tool runner filters its catalog by these; the host router re-validates
   *  against the persisted session independently. */
  capabilities?: string[];
  /** Trusted per-run tool policy, derived by the main process from the persisted
   *  conversation (permission mode) plus the run's workspace roots. Never
   *  self-declared by the worker or the model; it decides which kernel tools are
   *  even advertised and what `bash`/`write_file`/`edit_file` may do. */
  tool_policy?: RuntimeToolPolicy;
  /** Narrows the worker catalog; never establishes host authority. */
  service_execution?: true;
  /** Host-pinned execution loop for this run (D10). Post-cutover runs always
   *  use `joint-v1` (omitted defaults to `joint-v1`). A run never switches
   *  route mid-flight. */
  execution_route?: 'joint-v1';
  /** Optional cap on actually executed tool calls (distinct from tool rounds). */
  max_tool_calls?: number;
}

/** Optional single host-call cancellation (capability `host-call-cancel-v1`). */
export interface RuntimeHostToolCancel {
  type: 'host_tool_cancel';
  request_id: string;
  runtime_session_id: string;
  call_id: string;
  reason: 'user_cancel' | 'tool_timeout' | 'run_end';
}

export interface RuntimeSteerRequest {
  protocol_version: number;
  type: 'steer';
  request_id: string;
  runtime_session_id: string;
  /** Host-generated steering identity; never model input. */
  message_id: string;
  content: string;
}

export interface RuntimeSteerMessage {
  id: string;
  content: string;
}

export interface RuntimeCancelRequest {
  protocol_version: number;
  type: 'cancel';
  request_id: string;
}

export interface RuntimeHelloRequest {
  type: 'hello';
  protocol_version: number;
}

export interface RuntimeHelloResponse {
  type: 'hello';
  protocol_version: number;
  capabilities: string[];
}

/** Capability grants a Runtime run can carry. `messaging.proactive` enables
 *  the Commander-only Feishu/Lark send tools; `cogseed.coordination` enables
 *  the parent side of delegation (delegate / join / tasks / cancel). */
export const RUNTIME_CAPABILITIES = Object.freeze([
  'messaging.proactive',
  'p3394.interop',
  // 只有真正存在协作 workflow（task.coordinationId → coordination.workflowRunId）
  // 的任务才拿得到它；否则 cogseed_workflow / retry_step / skip_step /
  // resume_workflow 这四个宿主工具既不该出现在目录里、也不该能被调用。
  'cogseed.workflow',
  // 委派是父任务的权力，不是被委派者的：子 Agent 若也能继续委派，会形成
  // 无界 fan-out，且它没有结果回传通道。目录过滤 + 宿主重推双重门控。
  'cogseed.coordination',
  // 仅授予当前账号的 EduSeed 教育 BOT（持久化 task.agentId 与 approved BOT 一致，
  // 且 BOT 已就绪）。解锁 edu_write 宿主工具：写操作先弹确认卡再签发批准文件。
  'edu.write',
] as const);

export type RuntimeCapability = (typeof RUNTIME_CAPABILITIES)[number];

export function isRuntimeCapability(value: string): value is RuntimeCapability {
  return (RUNTIME_CAPABILITIES as readonly string[]).includes(value);
}

export const RUNTIME_HOST_TOOL_NAMES = Object.freeze([
  ...TRANSCRIPT_TOOL_DEFINITIONS.map((tool) => tool.name),
  'office_read', 'office_create', 'office_edit', 'office_render',
  'browser_open', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_screenshot',
  'cogseed_delegate', 'cogseed_join', 'cogseed_tasks', 'cogseed_cancel', 'cogseed_retry_step', 'cogseed_skip_step', 'cogseed_resume_workflow', 'cogseed_workflow',
  'publish_outputs',
  'messaging_list_targets', 'messaging_send',
  'p3394_send',
  'ontology_graph_read', 'ontology_projection_apply', 'ontology_task_query', 'search_ability_assets',
  // Internal only: these are never exposed in the Runtime model tool catalog.
  // They let an isolated Worker wait for the main-process human approval gate
  // and append the eventual execution outcome to its local audit journal.
  'desktop_connector_list_tools', 'desktop_connector_call_tool',
  'action_approval_request', 'action_approval_execution', 'ontology_operation_preflight', 'runtime_result_source_authorize', 'runtime_history_sources_authorize', 'kstar_check_terminal',
  // EduSeed BOT 写操作宿主工具（能力门控；仅教育 BOT 的 Runtime 可见/可调）。
  'edu_write',
] as const);

export type RuntimeHostToolName = typeof RUNTIME_HOST_TOOL_NAMES[number];

export function isRuntimeHostToolName(name: string): name is RuntimeHostToolName {
  return (RUNTIME_HOST_TOOL_NAMES as readonly string[]).includes(name);
}

export interface RuntimeHostToolCall {
  type: 'host_tool_call';
  request_id: string;
  runtime_session_id: string;
  call_id: string;
  name: RuntimeHostToolName;
  input: Record<string, unknown>;
}

export interface RuntimeHostToolResult {
  persistedOutput?: PersistedOutput;
  execution?: ToolExecutionUnconfirmed;
  type: 'host_tool_result';
  request_id: string;
  runtime_session_id: string;
  call_id: string;
  content: string;
  is_error?: boolean;
  correction?: TranscriptCorrectionEvidence;
}

export type RuntimeWorkerRequest = RuntimeHelloRequest | RuntimeRunRequest | RuntimeCancelRequest | RuntimeSteerRequest | { type: 'health'; request_id?: string } | { type: 'shutdown' } | RuntimeHostToolResult;

export interface RuntimeEventEnvelope {
  type: 'event' | 'result' | 'error';
  request_id: string;
  runtime_session_id: string;
  status: RuntimeStatus;
  text?: string;
  error?: string | null;
  metadata?: Record<string, unknown>;
  /**
   * Conversation-facing projection of the same occurrence, in the `StreamEvent` shape that
   * `features/group_chat` persists into the process trail and the renderer formats. The
   * runtime is emitted out of the process by plain `JSON.stringify`, so unknown fields such
   * as this one survive the boundary; `metadata` stays the runtime/audit-side protocol
   * (task events, KSTAR episodes) and both are carried side by side on purpose.
   */
  event?: { stream: string; data?: unknown };
}

export type RuntimeNormalizeErrorCode =
  | 'E_RUNTIME_INVALID_REQUEST'
  | 'E_RUNTIME_FORBIDDEN_FIELD'
  | 'E_RUNTIME_INVALID_ID'
  | 'E_RUNTIME_PATH_DENIED'
  | 'E_RUNTIME_TRANSCRIPT_PATH';

export type RuntimeNormalizeResult =
  | { ok: true; request: RuntimeRunRequest }
  | { ok: false; code: RuntimeNormalizeErrorCode; error: string };

export interface RuntimeNormalizeOptions {
  allowedRoots: readonly string[];
  requestId?: string;
  runtimeSessionId?: string;
}

const FORBIDDEN_FIELDS = new Set([
  'cid',
  'conversation_id',
  'conversationId',
  'session_id',
  'sessionId',
  'transcript_path',
  'conversation_file',
  'conversationFile',
]);

function fail(code: RuntimeNormalizeErrorCode, error: string): RuntimeNormalizeResult {
  return { ok: false, code, error };
}

function runtimeId(prefix: 'req' | 'mruntime', provided?: string): string {
  if (provided) return provided;
  return `${prefix}-${genId12()}`;
}

function validateId(value: string, expectedPrefix: 'req' | 'mruntime', field: string): RuntimeNormalizeResult | null {
  if (!value.startsWith(`${expectedPrefix}-`) || !safeId(value)) {
    return fail('E_RUNTIME_INVALID_ID', `invalid ${field}`);
  }
  return null;
}

/** Profile ids are `<provider>:<label>` (e.g. `openai-compatible:default`) or
 *  `cp:<id>` for custom providers — the `:` separator is NOT covered by
 *  `safeId`. Accept the character set `makeProfileId` / `sanitizeLabel` /
 *  custom-provider ids actually produce (alphanumerics plus `: _ -`), bounded
 *  to the same 300-char cap the CogSeed IPC layer applies. */
function isModelProfileId(value: string): boolean {
  return value.length > 0 && value.length <= 300 && /^[A-Za-z0-9:_-]+$/.test(value);
}

function realOrResolve(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    const resolved = path.resolve(p);
    let existing = resolved;
    const missing: string[] = [];
    while (existing && existing !== path.dirname(existing)) {
      try {
        existing = fs.realpathSync(existing);
        break;
      } catch {
        missing.unshift(path.basename(existing));
        existing = path.dirname(existing);
      }
    }
    return missing.length ? path.join(existing, ...missing) : existing;
  }
}

function isProjectTranscriptPath(uid: string, candidate: string): boolean {
  const realCandidate = realOrResolve(candidate);
  if (!realCandidate.endsWith('.jsonl')) return false;
  const realCloudRoot = realOrResolve(userCloudRoot(uid));
  const relative = path.relative(realCloudRoot, realCandidate);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  const segments = relative.split(path.sep);
  return segments.length >= 4
    && segments[0] === 'projects'
    && Boolean(segments[1])
    && (segments[2] === 'chats' || segments[2] === 'sessions')
    && Boolean(segments[3]);
}

function isTranscriptPath(uid: string, candidate: string): boolean {
  const realCandidate = realOrResolve(candidate);
  if (!realCandidate.endsWith('.jsonl')) return false;
  const transcriptRoots = [
    userChatsDir(uid),
    userSessionsDir(uid),
    userLocalSessionsDir(uid),
    cogseedRuntimeSessionsDir(uid),
  ];
  return isPathAllowed(realCandidate, transcriptRoots) || isProjectTranscriptPath(uid, realCandidate);
}

function normalizeFilePath(uid: string, rawPath: unknown, allowedRoots: readonly string[]): { ok: true; path: string } | { ok: false; code: RuntimeNormalizeErrorCode; error: string } {
  if (typeof rawPath !== 'string' || !path.isAbsolute(rawPath)) {
    return { ok: false, code: 'E_RUNTIME_PATH_DENIED', error: 'runtime file path must be absolute' };
  }
  const resolved = path.resolve(rawPath);
  if (isTranscriptPath(uid, resolved)) {
    return { ok: false, code: 'E_RUNTIME_TRANSCRIPT_PATH', error: 'Runtime request cannot include CogSeed transcript paths' };
  }
  if (!isPathAllowed(resolved, allowedRoots)) {
    return { ok: false, code: 'E_RUNTIME_PATH_DENIED', error: 'runtime file path is outside the explicit sandbox' };
  }
  return { ok: true, path: resolved };
}

function normalizeContext(uid: string, value: unknown, allowedRoots: readonly string[]): { ok: true; context: RuntimeContextItem[]; roots: string[] } | { ok: false; code: RuntimeNormalizeErrorCode; error: string } {
  if (value === undefined || value === null) return { ok: true, context: [], roots: [] };
  if (!Array.isArray(value)) return { ok: false, code: 'E_RUNTIME_INVALID_REQUEST', error: 'runtime context must be an array' };
  const context: RuntimeContextItem[] = [];
  const roots: string[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') return { ok: false, code: 'E_RUNTIME_INVALID_REQUEST', error: 'invalid runtime context item' };
    const type = (item as any).type;
    if (type === 'text') {
      const content = (item as any).content;
      if (typeof content !== 'string') return { ok: false, code: 'E_RUNTIME_INVALID_REQUEST', error: 'text context content must be a string' };
      const out: RuntimeTextContext = { type: 'text', content };
      if (typeof (item as any).label === 'string') out.label = (item as any).label;
      context.push(out);
      continue;
    }
    if (type === 'file') {
      const normalized = normalizeFilePath(uid, (item as any).path, allowedRoots);
      if (normalized.ok === false) return { ok: false, code: normalized.code, error: normalized.error };
      const out: RuntimeFileContext = { type: 'file', path: normalized.path };
      if (typeof (item as any).label === 'string') out.label = (item as any).label;
      context.push(out);
      roots.push(normalized.path);
      continue;
    }
    return { ok: false, code: 'E_RUNTIME_INVALID_REQUEST', error: 'unsupported runtime context item type' };
  }
  return { ok: true, context, roots };
}

function defaultTempRoots(): string[] {
  const candidates = process.platform === 'win32' ? [os.tmpdir()] : ['/tmp', os.tmpdir()];
  const roots: string[] = [];
  for (const candidate of candidates) {
    try {
      const real = fs.realpathSync(candidate);
      if (fs.statSync(real).isDirectory() && !roots.includes(real)) roots.push(real);
    } catch {
      // A platform may not expose /tmp; omit it rather than inventing a path.
    }
  }
  return roots;
}

function normalizeAttachments(uid: string, value: unknown, allowedRoots: readonly string[]): { ok: true; attachments: RuntimeAttachment[]; roots: string[] } | { ok: false; code: RuntimeNormalizeErrorCode; error: string } {
  if (value === undefined || value === null) return { ok: true, attachments: [], roots: [] };
  if (!Array.isArray(value)) return { ok: false, code: 'E_RUNTIME_INVALID_REQUEST', error: 'runtime attachments must be an array' };
  const attachments: RuntimeAttachment[] = [];
  const roots: string[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || (item as any).type !== 'file') {
      return { ok: false, code: 'E_RUNTIME_INVALID_REQUEST', error: 'unsupported runtime attachment' };
    }
    const normalized = normalizeFilePath(uid, (item as any).path, allowedRoots);
    if (normalized.ok === false) return { ok: false, code: normalized.code, error: normalized.error };
    const out: RuntimeAttachment = { type: 'file', path: normalized.path };
    if (typeof (item as any).name === 'string') out.name = (item as any).name;
    attachments.push(out);
    roots.push(normalized.path);
  }
  return { ok: true, attachments, roots };
}

const TOOL_POLICY_FIELDS = [
  'fileRead',
  'fileWrite',
  'shell',
  'skillRun',
  'network',
  'connectors',
] as const;

/** 逐字段白名单校验受信策略：必须是恰好这六个字段、取值只能是已知枚举。
 *  缺字段、多个字段、非对象、未知枚举一律判非法（宁可拒绝也不静默放宽）。 */
function normalizeRuntimeToolPolicy(
  raw: unknown,
): { ok: true; value?: RuntimeToolPolicy } | { ok: false } {
  if (raw === undefined) return { ok: true };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false };
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== TOOL_POLICY_FIELDS.length) return { ok: false };
  if (TOOL_POLICY_FIELDS.some((field) => !Object.prototype.hasOwnProperty.call(record, field))) {
    return { ok: false };
  }
  if (keys.some((key) => !(TOOL_POLICY_FIELDS as readonly string[]).includes(key))) {
    return { ok: false };
  }
  const { fileRead, fileWrite, shell, skillRun, network, connectors } = record;
  if (fileRead !== 'none' && fileRead !== 'explicit_roots' && fileRead !== 'all') return { ok: false };
  if (fileWrite !== 'none' && fileWrite !== 'explicit_writable_roots' && fileWrite !== 'all') return { ok: false };
  if (shell !== 'none' && shell !== 'low_risk_only' && shell !== 'allow_with_confirmation') {
    return { ok: false };
  }
  if (skillRun !== 'none' && skillRun !== 'allowlisted_skills') return { ok: false };
  if (network !== 'none') return { ok: false };
  if (connectors !== 'none' && connectors !== 'enabled') return { ok: false };
  return {
    ok: true,
    value: { fileRead, fileWrite, shell, skillRun, network, connectors } as RuntimeToolPolicy,
  };
}

export function normalizeRuntimeRunRequest(uid: string, raw: unknown, opts: RuntimeNormalizeOptions): RuntimeNormalizeResult {
  if (!safeId(uid)) return fail('E_RUNTIME_INVALID_ID', 'invalid user id');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('E_RUNTIME_INVALID_REQUEST', 'runtime request must be an object');
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (FORBIDDEN_FIELDS.has(key)) return fail('E_RUNTIME_FORBIDDEN_FIELD', `field ${key} is not accepted by Runtime requests`);
  }
  const task = (raw as any).task;
  if (typeof task !== 'string' || !task.trim()) return fail('E_RUNTIME_INVALID_REQUEST', 'runtime task must be a non-empty string');
  const toolPolicy = normalizeRuntimeToolPolicy((raw as any).tool_policy);
  if (toolPolicy.ok === false) return fail('E_RUNTIME_INVALID_REQUEST', 'invalid tool_policy');

  const request_id = runtimeId('req', opts.requestId || (raw as any).request_id);
  const runtime_session_id = runtimeId('mruntime', opts.runtimeSessionId || (raw as any).runtime_session_id);
  const badReq = validateId(request_id, 'req', 'request_id');
  if (badReq) return badReq;
  const badSession = validateId(runtime_session_id, 'mruntime', 'runtime_session_id');
  if (badSession) return badSession;

  const context = normalizeContext(uid, (raw as any).context, opts.allowedRoots);
  if (context.ok === false) return { ok: false, code: context.code, error: context.error };
  const attachments = normalizeAttachments(uid, (raw as any).attachments, opts.allowedRoots);
  if (attachments.ok === false) return { ok: false, code: attachments.code, error: attachments.error };

  const agentId = (raw as any).agent_id;
  if (agentId !== undefined && (typeof agentId !== 'string' || !safeId(agentId))) return fail('E_RUNTIME_INVALID_ID', 'invalid agent_id');
  const modelProfile = (raw as any).model_profile;
  if (modelProfile !== undefined && (typeof modelProfile !== 'string' || !isModelProfileId(modelProfile))) return fail('E_RUNTIME_INVALID_ID', 'invalid model_profile');
  const executionKind = (raw as any).execution_kind ?? 'cogseed-native';
  if (executionKind !== 'cogseed-native' && executionKind !== 'local-cli') {
    return fail('E_RUNTIME_INVALID_REQUEST', 'invalid runtime execution_kind');
  }
  if (executionKind === 'local-cli') {
    return fail('E_RUNTIME_INVALID_REQUEST', 'local CLI execution is owned by the CogSeed Backend adapter');
  }
  const rawAllowedSkillIds = (raw as any).allowed_skill_ids;
  if (rawAllowedSkillIds !== undefined && (!Array.isArray(rawAllowedSkillIds) || rawAllowedSkillIds.length > 128)) {
    return fail('E_RUNTIME_INVALID_REQUEST', 'allowed_skill_ids must be a bounded array');
  }
  const allowedSkillIds: string[] | undefined = rawAllowedSkillIds === undefined
    ? undefined
    : Array.from(new Set(rawAllowedSkillIds.map((item: unknown) => String(item || '').trim())));
  if (allowedSkillIds?.some((item) => !safeId(item))) {
    return fail('E_RUNTIME_INVALID_ID', 'invalid allowed_skill_ids');
  }
  const rawPins = (raw as any).skill_version_pins;
  if (rawPins !== undefined && (!Array.isArray(rawPins) || rawPins.length > 128)) {
    return fail('E_RUNTIME_INVALID_REQUEST', 'skill_version_pins must be a bounded array');
  }
  const skillVersionPins: RuntimeSkillVersionPin[] | undefined = rawPins === undefined
    ? undefined
    : rawPins.map((item: any) => ({
      skillId: String(item?.skillId || '').trim(),
      version: String(item?.version || '').trim(),
      manifestHash: String(item?.manifestHash || '').trim(),
      ...(item?.revisionId ? { revisionId: String(item.revisionId) } : {}),
    }));
  if (skillVersionPins?.some((pin, index) => !safeId(pin.skillId) || !pin.version
    || !/^[a-f0-9]{64}$/.test(pin.manifestHash)
    || (pin.revisionId !== undefined && !safeId(pin.revisionId))
    || skillVersionPins.findIndex((candidate) => candidate.skillId === pin.skillId) !== index)) {
    return fail('E_RUNTIME_INVALID_REQUEST', 'invalid skill_version_pins');
  }
  const rawWorkspaceRoot = (raw as any).workspace_root;
  const rawWorkingDir = (raw as any).working_dir;
  let workspaceRoot: string | undefined;
  if (rawWorkspaceRoot !== undefined || rawWorkingDir !== undefined) {
    const candidate = rawWorkspaceRoot !== undefined ? rawWorkspaceRoot : rawWorkingDir;
    const normalized = normalizeFilePath(uid, candidate, opts.allowedRoots);
    if (normalized.ok === false) return { ok: false, code: normalized.code, error: normalized.error };
    workspaceRoot = normalized.path;
    if (rawWorkspaceRoot !== undefined && rawWorkingDir !== undefined) {
      const normalizedWorking = normalizeFilePath(uid, rawWorkingDir, opts.allowedRoots);
      if (normalizedWorking.ok === false) return { ok: false, code: normalizedWorking.code, error: normalizedWorking.error };
      if (normalizedWorking.path !== workspaceRoot) {
        return fail('E_RUNTIME_INVALID_REQUEST', 'workspace_root and working_dir must resolve to the same path');
      }
    }
  }
  const workspaceId = (raw as any).workspace_id;
  if (workspaceId !== undefined
    && (typeof workspaceId !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(workspaceId))) {
    return fail('E_RUNTIME_INVALID_ID', 'invalid workspace_id');
  }
  const workspaceSource = (raw as any).workspace_source;
  if (workspaceSource !== undefined
    && !['task', 'conversation', 'space', 'project', 'default'].includes(String(workspaceSource))) {
    return fail('E_RUNTIME_INVALID_REQUEST', 'invalid workspace_source');
  }
  const rawTempRoots = (raw as any).temp_roots;
  const tempRoots: string[] = rawTempRoots === undefined ? defaultTempRoots() : [];
  if (rawTempRoots !== undefined) {
    if (!Array.isArray(rawTempRoots) || rawTempRoots.length > 8) {
      return fail('E_RUNTIME_INVALID_REQUEST', 'temp_roots must be a bounded array');
    }
    for (const item of rawTempRoots) {
      if (typeof item !== 'string' || !path.isAbsolute(item)) {
        return fail('E_RUNTIME_INVALID_REQUEST', 'temp_roots must contain absolute paths');
      }
      const resolved = path.resolve(item);
      if (!tempRoots.includes(resolved)) tempRoots.push(resolved);
    }
  }
  const rawProtectedPaths = (raw as any).protected_paths;
  const protectedPaths: string[] = [];
  if (rawProtectedPaths !== undefined) {
    if (!Array.isArray(rawProtectedPaths) || rawProtectedPaths.length > 16) {
      return fail('E_RUNTIME_INVALID_REQUEST', 'protected_paths must be a bounded array');
    }
    for (const item of rawProtectedPaths) {
      if (typeof item !== 'string' || !path.isAbsolute(item)) {
        return fail('E_RUNTIME_INVALID_REQUEST', 'protected_paths must contain absolute paths');
      }
      const resolved = path.resolve(item);
      if (!protectedPaths.includes(resolved)) protectedPaths.push(resolved);
    }
  }
  const traceId = (raw as any).trace_id;
  if (traceId !== undefined && (typeof traceId !== 'string' || !/^cogseed-task-[A-Za-z0-9_-]{1,80}$/.test(traceId))) {
    return fail('E_RUNTIME_INVALID_ID', 'invalid trace_id');
  }
  const rawMaxToolCalls = (raw as any).max_tool_calls;
  let maxToolCalls: number | undefined;
  if (rawMaxToolCalls !== undefined) {
    try {
      maxToolCalls = normalizeToolCallBudget(rawMaxToolCalls);
    } catch {
      return fail('E_RUNTIME_INVALID_REQUEST', 'invalid max_tool_calls');
    }
  }
  const executionRoute = (raw as any).execution_route;
  if (executionRoute !== undefined && executionRoute !== 'joint-v1') {
    return fail('E_RUNTIME_INVALID_REQUEST', 'invalid execution_route');
  }
  const capabilities = (raw as any).capabilities;
  if (capabilities !== undefined) {
    if (!Array.isArray(capabilities) || capabilities.length > 8
      || capabilities.some((item) => typeof item !== 'string' || !isRuntimeCapability(item))) {
      return fail('E_RUNTIME_INVALID_REQUEST', 'runtime capabilities must be a bounded array of known capability names');
    }
  }

  let readOnlyRoots = Array.from(new Set([...context.roots, ...attachments.roots]));
  const request: RuntimeRunRequest = {
    protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION,
    type: 'run',
    request_id,
    runtime_session_id,
    user_id: uid,
    task: task.trim(),
    context: context.context,
    attachments: attachments.attachments,
    execution_kind: 'cogseed-native',
  };
  if ((raw as any).service_execution !== undefined) {
    if ((raw as any).service_execution !== true) return fail('E_RUNTIME_INVALID_REQUEST', 'invalid service execution ceiling');
    request.service_execution = true;
    request.attachments = [];
    request.capabilities = [];
  }
  if (traceId) request.trace_id = traceId;
  if (agentId) request.agent_id = agentId;
  if (modelProfile) request.model_profile = modelProfile;
  if (allowedSkillIds !== undefined) request.allowed_skill_ids = allowedSkillIds;
  if (skillVersionPins !== undefined) request.skill_version_pins = skillVersionPins;
  if (workspaceRoot) {
    request.workspace_root = workspaceRoot;
    request.working_dir = workspaceRoot;
    request.writable_roots = [workspaceRoot, ...tempRoots]
      .filter((value, index, all) => all.indexOf(value) === index);
    // 工作空间目录也作为只读根兜底：无附件的纯文字任务仍能用 search_files /
    // grep_files 访问自己的工作空间，否则 read_only_roots 为空会触发
    // E_RUNTIME_NO_ROOTS，让这类 agent 直接失败。
    readOnlyRoots.push(workspaceRoot);
    const defaults = [path.join(workspaceRoot, '.git')];
    for (const protectedPath of defaults) {
      if (!protectedPaths.includes(protectedPath)) protectedPaths.push(protectedPath);
    }
  }
  if (workspaceId) request.workspace_id = workspaceId;
  if (workspaceSource) request.workspace_source = workspaceSource;
  if (tempRoots.length) request.temp_roots = tempRoots;
  if (protectedPaths.length) request.protected_paths = protectedPaths;
  if (readOnlyRoots.length) request.read_only_roots = Array.from(new Set(readOnlyRoots));
  if (capabilities?.length) request.capabilities = [...capabilities] as string[];
  if (toolPolicy.value) request.tool_policy = toolPolicy.value;
  request.execution_route = executionRoute ?? 'joint-v1';
  if (maxToolCalls !== undefined) request.max_tool_calls = maxToolCalls;
  if (request.service_execution) {
    request.read_only_roots = workspaceRoot ? [workspaceRoot] : [];
    request.writable_roots = [];
    request.allowed_skill_ids = [];
    request.skill_version_pins = [];
    request.capabilities = [];
    request.tool_policy = { fileRead: request.tool_policy?.fileRead === 'none' ? 'none' : 'explicit_roots',
      fileWrite: 'none', shell: 'none', skillRun: 'none', network: 'none', connectors: 'none' };
  }
  return { ok: true, request };
}

export function buildRuntimePrompt(input: Pick<RuntimeRunRequest, 'task' | 'context' | 'attachments'>): string {
  const parts = [
    'CogSeed Runtime request.',
    'Use only the explicit task, context, and attachments listed in this request. Do not infer or request CogSeed transcripts.',
    '',
    '## Task',
    input.task,
  ];
  if (input.context?.length) {
    parts.push('', '## Explicit context');
    input.context.forEach((item, idx) => {
      if (item.type === 'text') {
        parts.push(`### Text ${idx + 1}${item.label ? ` — ${item.label}` : ''}`, item.content);
      } else {
        parts.push(`### File ${idx + 1}${item.label ? ` — ${item.label}` : ''}`, item.path);
      }
    });
  }
  if (input.attachments?.length) {
    parts.push('', '## Explicit attachments');
    input.attachments.forEach((item, idx) => {
      parts.push(`- ${item.name || `attachment ${idx + 1}`}: ${item.path}`);
    });
  }
  return parts.join('\n');
}

export function isRuntimeTerminalEvent(event: RuntimeEventEnvelope): boolean {
  return event.type === 'result' || event.status === 'failed' || event.status === 'cancelled' || event.type === 'error';
}
