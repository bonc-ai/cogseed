/**
 * S6 product analytics: closed event types and fail-closed serialization.
 *
 * 口径来源：specs/011-s6-north-star-metrics/client-tracking-list.md（v6.0，评审通过版）。
 * 阶段一只发两个事件、只加两个字段。阶段二字段出现即拒收，不静默忽略——
 * 静默忽略会让客户端以为已经在采。
 *
 * 序列化必须是递归白名单：任何嵌套层级出现禁止字段都整条拒收。
 */

export type AnalyticsEventKind = 'root_run_started' | 'root_run_terminal';
export type Outcome = 'success' | 'failure' | 'cancelled';
export type CompletionKind = 'user_visible_result';
export type TriggerKind = 'user';
export type EntryKind = 'conversation' | 'agent' | 'skill';
export type AvailabilityState = 'available' | 'none' | 'unknown';
export type AdoptionState = 'complete' | 'missing' | 'conflict';

/** 六值闭集；只在 outcome=failure 时出现，不含原始错误。 */
export type FailureCode =
  | 'task_failed'
  | 'model_failed'
  | 'tool_failed'
  | 'dependency_unavailable'
  | 'delivery_failed'
  | 'internal_error';

export const FAILURE_CODES: ReadonlySet<FailureCode> = new Set([
  'task_failed', 'model_failed', 'tool_failed', 'dependency_unavailable', 'delivery_failed', 'internal_error',
]);

export interface AdoptionSummary {
  state: AdoptionState;
  /** complete 时必填，可为 0；missing/conflict 时必须缺省。 */
  ontology_count?: number;
  ability_asset_count?: number;
  unverified_count?: number;
  evidence_profile_version: 's6-adoption-v1';
}

export interface RootRunStartedEvent {
  schema_version: 1;
  event_id: string;
  event_kind: 'root_run_started';
  root_run_id: string;
  occurred_at: string;
  trigger_kind: TriggerKind;
  entry_kind: EntryKind;
  asset_availability_state: AvailabilityState;
  asset_available_count?: number;
  collection_policy_version: string;
}

export interface RootRunTerminalEvent {
  schema_version: 1;
  event_id: string;
  event_kind: 'root_run_terminal';
  root_run_id: string;
  occurred_at: string;
  trigger_kind: TriggerKind;
  entry_kind: EntryKind;
  outcome: Outcome;
  completion_kind?: CompletionKind;
  failure_code?: FailureCode;
  duration_ms?: number;
  adoption_summary: AdoptionSummary;
  collection_policy_version: string;
}

export type AnalyticsEvent = RootRunStartedEvent | RootRunTerminalEvent;

/**
 * 与联调合同 v1.1 §7 的错误码一致。生产者只用到前六个；
 * 其余是接收侧会返回的码，客户端据此决定隔离还是退避。
 */
export type RejectCode =
  | 'S6_SCHEMA_FIELD_FORBIDDEN'
  | 'S6_SCHEMA_FIELD_NOT_IN_PHASE'
  | 'S6_SCHEMA_FIELD_UNKNOWN'
  | 'S6_SCHEMA_VERSION_UNSUPPORTED'
  | 'S6_EVENT_KIND_NOT_IN_PHASE'
  | 'S6_EVENT_KIND_UNKNOWN'
  | 'S6_EVENT_ID_INVALID'
  | 'S6_ENUM_INVALID'
  | 'S6_REQUIRED_FIELD_MISSING'
  | 'S6_COUNT_INVALID'
  | 'S6_OCCURRED_AT_INVALID'
  | 'S6_OCCURRED_AT_FUTURE'
  | 'S6_SCHEMA_COUNT_ABSENT_WHEN_MISSING'
  | 'S6_SCHEMA_STATE_COUNT_INCONSISTENT'
  | 'S6_BATCH_TOO_LARGE'
  | 'S6_PAYLOAD_TOO_LARGE'
  | 'S6_EVENT_TOO_LARGE';

/** 契约 §6.3：`occurred_at` 超前容忍 5 分钟；超过即不可重试拒收。 */
export const OCCURRED_AT_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

export interface Rejection {
  ok: false;
  code: RejectCode;
  field: string;
}

export type SerializeResult = { ok: true; value: AnalyticsEvent } | Rejection;

/** 阶段二字段：出现即拒收。键名匹配，路径仍报给调用方。 */
export const PHASE_TWO_FIELDS: ReadonlySet<string> = new Set([
  'injection_summary', 'turn_count', 'assistant_reply_count',
  'by_type', 'by_channel', 'depth_bucket', 'adopted_by_evidence',
  'not_adopted_by_reason', 'contradicted_count', 'unverified_by_reason',
  'newly_adopted_ontology_count', 'newly_adopted_ability_asset_count',
  'adoption_age_bucket', 'adoption_newly_count',
]);

/** 禁止出端：账号与会话标识、资产对象、正文、路径、凭据、原始错误。 */
export const FORBIDDEN_FIELDS: ReadonlySet<string> = new Set([
  'account_id', 'user_id', 'uid', 'actor_key', 'email', 'phone', 'device_id',
  'conversation_id', 'cid', 'workspace_id', 'project_id', 'message_id',
  'turn_id', 'turnId', 'task_id', 'execution_id', 'child_task_id', 'retry_id',
  'asset_id', 'asset_ids', 'ontology_id', 'record_id', 'module_id',
  'asset_hash', 'asset_title', 'title', 'body', 'content', 'excerpt',
  'task_text', 'prompt', 'output', 'path', 'file_path',
  'credential', 'token', 'access_token', 'error', 'raw_error', 'stack',
  'app_version', 'platform', 'arch', 'channel', 'os_version',
]);

const STARTED_KEYS: ReadonlySet<string> = new Set([
  'schema_version', 'event_id', 'event_kind', 'root_run_id', 'occurred_at',
  'trigger_kind', 'entry_kind', 'asset_availability_state',
  'asset_available_count', 'collection_policy_version',
]);

const TERMINAL_KEYS: ReadonlySet<string> = new Set([
  'schema_version', 'event_id', 'event_kind', 'root_run_id', 'occurred_at',
  'trigger_kind', 'entry_kind', 'outcome', 'completion_kind', 'failure_code',
  'duration_ms', 'adoption_summary', 'collection_policy_version',
]);

const ADOPTION_KEYS: ReadonlySet<string> = new Set([
  'state', 'ontology_count', 'ability_asset_count', 'unverified_count',
  'evidence_profile_version',
]);

const ENTRY_KINDS: ReadonlySet<string> = new Set(['conversation', 'agent', 'skill']);
const AVAILABILITY: ReadonlySet<string> = new Set(['available', 'none', 'unknown']);
const OUTCOMES: ReadonlySet<string> = new Set(['success', 'failure', 'cancelled']);
const ADOPTION_STATES: ReadonlySet<string> = new Set(['complete', 'missing', 'conflict']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 9999;
}

/**
 * 耗时不是"条数"：契约只要求非负整数，没有 9999 上界。
 * 用 isCount 校验会把 30 秒的任务截成 9.999 秒，静默丢失时长分布。
 */
function isDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 86_400_000;
}

function isNonEmptyId(value: unknown): value is string {
  // 契约 §6.3：1–64 个可打印 ASCII 且不含空白；客户端只生成 UUID v4，这里从严校验到契约上界。
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && /^[!-~]+$/.test(value);
}

function isIsoUtc(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value);
}

/** 递归查找禁止/阶段二字段；返回首个命中的 JSON 路径。 */
function inspect(value: unknown, path: string): Rejection | null {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = inspect(value[i], `${path}/${i}`);
      if (hit) return hit;
    }
    return null;
  }
  if (!isPlainObject(value)) return null;
  for (const [key, nested] of Object.entries(value)) {
    const here = `${path}/${key}`;
    if (FORBIDDEN_FIELDS.has(key)) return { ok: false, code: 'S6_SCHEMA_FIELD_FORBIDDEN', field: here };
    if (PHASE_TWO_FIELDS.has(key)) return { ok: false, code: 'S6_SCHEMA_FIELD_NOT_IN_PHASE', field: here };
    const hit = inspect(nested, here);
    if (hit) return hit;
  }
  return null;
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>, path: string): Rejection | null {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return { ok: false, code: 'S6_SCHEMA_FIELD_FORBIDDEN', field: `${path}/${key}` };
  }
  return null;
}

function validateAdoption(value: unknown): { ok: true; value: AdoptionSummary } | Rejection {
  if (!isPlainObject(value)) return { ok: false, code: 'S6_REQUIRED_FIELD_MISSING', field: '/adoption_summary' };
  const unknown = rejectUnknownKeys(value, ADOPTION_KEYS, '/adoption_summary');
  if (unknown) return unknown;
  if (typeof value.state !== 'string' || !ADOPTION_STATES.has(value.state)) {
    return { ok: false, code: 'S6_ENUM_INVALID', field: '/adoption_summary/state' };
  }
  if (value.evidence_profile_version !== 's6-adoption-v1') {
    return { ok: false, code: 'S6_ENUM_INVALID', field: '/adoption_summary/evidence_profile_version' };
  }
  const counts = ['ontology_count', 'ability_asset_count', 'unverified_count'] as const;
  const present = counts.filter((key) => value[key] !== undefined);
  if (value.state === 'complete') {
    if (present.length !== counts.length) {
      return { ok: false, code: 'S6_SCHEMA_STATE_COUNT_INCONSISTENT', field: '/adoption_summary' };
    }
    for (const key of counts) {
      if (!isCount(value[key])) return { ok: false, code: 'S6_COUNT_INVALID', field: `/adoption_summary/${key}` };
    }
  } else {
    if (present.length > 0) {
      // 缺失/冲突时计数必须省略——用 0 冒充会让"不知道"被读成"确认没用"。
      return { ok: false, code: 'S6_SCHEMA_COUNT_ABSENT_WHEN_MISSING', field: `/adoption_summary/${present[0]}` };
    }
  }
  return { ok: true, value: value as unknown as AdoptionSummary };
}

/**
 * 校验并返回可发送的事件。任何一条不满足都整条拒收；调用方按 code 决定隔离。
 */
export function serializeEvent(raw: unknown): SerializeResult {
  const poisoned = inspect(raw, '');
  if (poisoned) return poisoned;
  if (!isPlainObject(raw)) return { ok: false, code: 'S6_REQUIRED_FIELD_MISSING', field: '' };

  if (raw.event_kind !== 'root_run_started' && raw.event_kind !== 'root_run_terminal') {
    return { ok: false, code: 'S6_EVENT_KIND_UNKNOWN', field: '/event_kind' };
  }
  const kind = raw.event_kind;
  const unknown = rejectUnknownKeys(raw, kind === 'root_run_started' ? STARTED_KEYS : TERMINAL_KEYS, '');
  if (unknown) return unknown;

  if (raw.schema_version !== 1) return { ok: false, code: 'S6_ENUM_INVALID', field: '/schema_version' };
  if (!isNonEmptyId(raw.event_id)) return { ok: false, code: 'S6_REQUIRED_FIELD_MISSING', field: '/event_id' };
  if (!isNonEmptyId(raw.root_run_id)) return { ok: false, code: 'S6_REQUIRED_FIELD_MISSING', field: '/root_run_id' };
  if (!isIsoUtc(raw.occurred_at)) return { ok: false, code: 'S6_OCCURRED_AT_INVALID', field: '/occurred_at' };
  if (Date.parse(raw.occurred_at) - Date.now() > OCCURRED_AT_FUTURE_TOLERANCE_MS) {
    return { ok: false, code: 'S6_OCCURRED_AT_FUTURE', field: '/occurred_at' };
  }
  if (raw.trigger_kind !== 'user') return { ok: false, code: 'S6_ENUM_INVALID', field: '/trigger_kind' };
  if (typeof raw.entry_kind !== 'string' || !ENTRY_KINDS.has(raw.entry_kind)) {
    return { ok: false, code: 'S6_ENUM_INVALID', field: '/entry_kind' };
  }
  if (typeof raw.collection_policy_version !== 'string' || raw.collection_policy_version.length === 0) {
    return { ok: false, code: 'S6_REQUIRED_FIELD_MISSING', field: '/collection_policy_version' };
  }

  if (kind === 'root_run_started') {
    if (typeof raw.asset_availability_state !== 'string' || !AVAILABILITY.has(raw.asset_availability_state)) {
      return { ok: false, code: 'S6_ENUM_INVALID', field: '/asset_availability_state' };
    }
    if (raw.asset_available_count !== undefined && !isCount(raw.asset_available_count)) {
      return { ok: false, code: 'S6_COUNT_INVALID', field: '/asset_available_count' };
    }
    if (raw.asset_availability_state === 'unknown' && raw.asset_available_count !== undefined) {
      // unknown 配任何条数都是自相矛盾；契约 §6.4 给的是枚举/组合码。
      return { ok: false, code: 'S6_ENUM_INVALID', field: '/asset_available_count' };
    }
    return { ok: true, value: raw as unknown as RootRunStartedEvent };
  }

  if (typeof raw.outcome !== 'string' || !OUTCOMES.has(raw.outcome)) {
    return { ok: false, code: 'S6_ENUM_INVALID', field: '/outcome' };
  }
  if (raw.outcome === 'success' && raw.completion_kind !== 'user_visible_result') {
    return { ok: false, code: raw.completion_kind === undefined ? 'S6_REQUIRED_FIELD_MISSING' : 'S6_ENUM_INVALID', field: '/completion_kind' };
  }
  if (raw.outcome !== 'success' && raw.completion_kind !== undefined) {
    return { ok: false, code: 'S6_ENUM_INVALID', field: '/completion_kind' };
  }
  if (raw.failure_code !== undefined) {
    if (raw.outcome !== 'failure') return { ok: false, code: 'S6_ENUM_INVALID', field: '/failure_code' };
    if (typeof raw.failure_code !== 'string' || !FAILURE_CODES.has(raw.failure_code as FailureCode)) {
      return { ok: false, code: 'S6_ENUM_INVALID', field: '/failure_code' };
    }
  }
  if (raw.duration_ms !== undefined && !isDuration(raw.duration_ms)) {
    return { ok: false, code: 'S6_COUNT_INVALID', field: '/duration_ms' };
  }
  const adoption = validateAdoption(raw.adoption_summary);
  if (adoption.ok === false) return { ok: false, code: adoption.code, field: adoption.field };
  return { ok: true, value: raw as unknown as RootRunTerminalEvent };
}
