/** Pure failure identity shared by Core and Runtime. No I/O or raw state retention. */
import { createHash } from 'node:crypto';
import path from 'node:path';

export type ToolFailureKind =
  | 'missing_dependency'
  | 'missing_user_input'
  | 'invalid_args'
  | 'policy_denied'
  | 'transient'
  | 'stalled'
  | 'unclassified';

export interface ToolFailureClassification {
  kind: ToolFailureKind;
  /** Stable, log-safe identifier for the classified failure. */
  code: string;
}

/**
 * Ordered table: the first match wins. Order matters — a message that mentions
 * both a network error and a policy hint must classify as the more specific one,
 * and transient detection has to run before generic argument patterns so a
 * "Request timed out" is never counted as a deterministic dead end.
 */
const FAILURE_PATTERNS: Array<{ kind: ToolFailureKind; code: string; test: RegExp }> = [
  {
    kind: 'stalled',
    code: 'E_BASH_STALLED',
    test: /E_BASH_STALLED|produced no output for the stall window/i,
  },
  {
    kind: 'transient',
    code: 'transient_network',
    test: /E_RUNTIME_TRANSIENT_NETWORK|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|EPIPE|ENOTFOUND|ENETDOWN|ENETUNREACH|EHOSTUNREACH|ECONNABORTED|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT)|\bterminated\b|ERR_STREAM_PREMATURE_CLOSE|socket (?:hang up|closed)|connection (?:reset|closed)|stream (?:disconnected|interrupted)|rate limit|too many requests|\b429\b|\b50[234]\b|request timed out|timed out/i,
  },
  {
    kind: 'policy_denied',
    code: 'policy_denied',
    test: /_DENIED\b|permission denied|not allowed|forbidden|sandbox|权限不足|拒绝访问|被策略拒绝/i,
  },
  {
    kind: 'missing_dependency',
    code: 'missing_dependency',
    test: /没有可填字段|尚未安装|未安装|not installed|missing (dependency|template)|ENOENT.*(template|model)|角色模板/i,
  },
  {
    kind: 'missing_user_input',
    code: 'missing_user_input',
    test: /缺少.{0,6}(信息|参数|输入)|请(用户)?提供|需要用户|waiting for user|please provide|user input required/i,
  },
  {
    kind: 'invalid_args',
    code: 'invalid_args',
    test: /at most one in_progress|必须是|只能是|取值范围|不能为空|invalid |unresolved variable|E_BASH_DYNAMIC_PATH_UNSUPPORTED|unsupported variable/i,
  },
];

/** Read the leading error envelope, never an error code quoted in recovery text. */
export function leadingErrorCode(content: string): string | undefined {
  return content.trim().match(/^(?:<tool-error\s+code=["']|\[)?(E_[A-Z][A-Z0-9_]*)(?=["':\s>\]]|$)/)?.[1];
}

/** Classify a failed tool result's message. Never throws; unknown shapes fall
 *  back to `unclassified`, which still counts toward the breaker — bounded
 *  retries are the point, not perfect taxonomy. */
export function classifyToolFailure(content: string): ToolFailureClassification {
  const text = typeof content === 'string' ? content : String(content ?? '');
  const recoveryCode = leadingErrorCode(text);
  if (recoveryCode && ['E_NOT_READ', 'E_STALE', 'E_BAD_INPUT', 'E_NO_MATCH'].includes(recoveryCode)) return { kind: 'invalid_args', code: recoveryCode };
  for (const pattern of FAILURE_PATTERNS) {
    if (pattern.test.test(text)) return { kind: pattern.kind, code: pattern.code };
  }
  return { kind: 'unclassified', code: 'tool_error_unclassified' };
}

export function operationKey(observation: { tool: string; input?: unknown; workingDir?: string }): string {
  const object = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const input = object(observation.input);
  const identities: unknown[] = [observation.tool];
  let resource = input;
  if (observation.tool === 'call_connector_tool') {
    identities.push(typeof input.connector_id === 'string' ? input.connector_id : '',
      typeof input.tool_name === 'string' ? input.tool_name : '');
    let args = input.arguments ?? input.args;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { args = {}; }
    }
    resource = object(args);
  }
  const resourceFields = ['edit_file', 'write_file', 'read_file', 'stat_file'].includes(observation.tool)
    ? [['path']] // These tools use only path; ignored fields cannot split retries.
    : [
    ['path', 'file_path', 'filePath', 'target_path'],
    ['url', 'uri'],
    ['id', 'resource_id', 'note_id', 'reminder_id'],
    ['target'],
  ];
  for (const aliases of resourceFields) {
    const field = aliases.find(key => typeof resource[key] === 'string' || typeof resource[key] === 'number');
    if (!field) continue;
    const value = resource[field];
    identities.push(aliases[0], aliases[0] === 'path' && typeof value === 'string'
      ? path.resolve(observation.workingDir || '.', value) : value);
  }
  return createHash('sha256').update(JSON.stringify(identities)).digest('hex');
}


export function excludesFailureWindow(content: string): boolean {
  const code = leadingErrorCode(content);
  return !!code?.startsWith('E_RESULT_') || ['E_RUNTIME_TOOL_CANCELLED', 'E_RUNTIME_ABORTED', 'E_CANCELLED', 'E_ABORTED', 'E_TOOL_CALL_BUDGET'].includes(code ?? '') || classifyToolFailure(content).kind === 'transient';
}

/** Preserve structured transport identity before callers flatten an exception.
 * Bounded cause traversal handles Node/undici errors without retaining them.
 */
export function toolExceptionContent(error: unknown, tool: string): string {
  let cursor: unknown = error;
  const seen = new Set<unknown>();
  let transient = false;
  for (let depth = 0; cursor && depth < 5 && !seen.has(cursor); depth++) {
    seen.add(cursor);
    const record = typeof cursor === 'object' ? cursor as { code?: unknown; message?: unknown; cause?: unknown; status?: unknown } : {};
    const text = [record.code, record.message, typeof cursor === 'string' ? cursor : ''].filter(value => typeof value === 'string').join(' ');
    if (classifyToolFailure(text).kind === 'transient'
      || record.status === 429 || (typeof record.status === 'number' && record.status >= 500 && record.status < 600)) transient = true;
    cursor = record.cause;
  }
  const message = error instanceof Error ? error.message : String(error);
  return `[${transient ? 'E_RUNTIME_TRANSIENT_NETWORK' : 'E_RUNTIME_TOOL_ERROR'}] ${tool}: ${message}`;
}
