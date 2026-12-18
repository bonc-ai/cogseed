/** First-send canonical blocks. Raw rows are authoritative; snapshots are a
 * verified derivation of the final stamped row, never model-supplied authority.
 * No store imports at runtime: SessionRunner finalizes before its single append.
 */
import { safeText } from './prompt-assembler';
import type { RuntimePromptMessage } from './model-adapter';
import type { NativeRuntimeTurnRecord } from './session-store';
import { PROMPT_RENDERER_VERSION, promptTextDigest, stablePromptJson } from './prompt-checkpoint';
import { createHiddenMetadataFilter } from '../../../util/hidden-metadata';

export interface RuntimePromptBlockSnapshot {
  version: 2;
  rendererVersion: number;
  scopeHash: string;
  sourceDigest: string;
  textDigest: string;
  sourceRecordIds: readonly number[];
  message: RuntimePromptMessage;
}
export interface RuntimePromptControl {
  kind: 'budget' | 'confirmation' | 'empty_response_retry' | 'history_reset' | 'terminal_replan';
  version: 1;
}
export interface RuntimeHistorySourceCoordinate { rawIndex: number; sourceDigest: string }
export interface RuntimeHistoryAuthorization {
  allowed: number[];
  denied: Array<{ rawIndex: number; reason: 'source_unavailable' | 'record_changed' }>;
}
export type RuntimeHistoryAuthorizer = (sources: readonly RuntimeHistorySourceCoordinate[], signal?: AbortSignal | null) => Promise<RuntimeHistoryAuthorization | null>;

export function promptRecordDigest(row: NativeRuntimeTurnRecord): string {
  const { prompt_block: _snapshot, ...raw } = row;
  return promptTextDigest(stablePromptJson(raw));
}
export function isRuntimePromptControl(control: unknown): control is RuntimePromptControl {
  const c = control as RuntimePromptControl | undefined;
  return !!c && c.version === 1 && ['budget', 'confirmation', 'empty_response_retry', 'history_reset', 'terminal_replan'].includes(c.kind);
}
function roleFor(row: NativeRuntimeTurnRecord): RuntimePromptMessage['role'] | null {
  if (row.projection_control || row.type !== 'turn' || (row.role === 'tool' && !row.tool)) return null;
  if (row.role === 'system') return isRuntimePromptControl(row.control) ? 'user' : null;
  return row.role === 'assistant' ? 'assistant' : 'user';
}

/** One renderer for current results, legacy replay and safe reconstruction.
 * A caller may supply the actual safe user envelope, never a system envelope.
 */
function cleanAssistantPromptText(text: string): string {
  const filter = createHiddenMetadataFilter();
  return filter.push(text) + filter.finish();
}

export function renderRuntimePromptRecord(row: NativeRuntimeTurnRecord): RuntimePromptMessage | null {
  const role = roleFor(row);
  if (!role) return null;
  if (row.role === 'tool' && row.tool && !row.content.startsWith('<runtime-tool-call')) {
    return { role, content: renderRuntimeToolObservation({ id: row.tool.call_id ?? 'legacy', name: row.tool.name, arguments: row.tool.input }, row.tool.result) };
  }
  return { role, content: row.role === 'assistant' ? cleanAssistantPromptText(row.content) : row.role === 'user' ? safeText(row.content) : row.content };
}
export function finalizePromptBlock(row: NativeRuntimeTurnRecord, message: RuntimePromptMessage,
  sourceRecordIds: readonly number[] = []): NativeRuntimeTurnRecord {
  if (roleFor(row) !== message.role || typeof message.content !== 'string' || !row.prompt_scope_hash
    || !sourceRecordIds.every(id => Number.isSafeInteger(id) && id >= 0)) throw new Error('E_RUNTIME_PROMPT_INVALID');
  const captured = { role: message.role, content: row.role === 'assistant' ? cleanAssistantPromptText(message.content) : message.content };
  return { ...row, prompt_block: { version: 2, rendererVersion: PROMPT_RENDERER_VERSION,
    scopeHash: row.prompt_scope_hash, sourceDigest: promptRecordDigest(row),
    textDigest: promptTextDigest(stablePromptJson(captured)), sourceRecordIds: [...new Set(sourceRecordIds)].sort((a, b) => a - b), message: captured } };
}
export function validPromptBlock(row: NativeRuntimeTurnRecord, scopeHash: string, rawIndex: number): boolean {
  const b = row.prompt_block;
  return !!b && b.version === 2 && b.rendererVersion === PROMPT_RENDERER_VERSION
    && b.scopeHash === scopeHash && row.prompt_scope_hash === scopeHash
    && b.sourceDigest === promptRecordDigest(row) && !!b.message && b.message.role === roleFor(row)
    && typeof b.message.content === 'string' && b.textDigest === promptTextDigest(stablePromptJson(b.message))
    && Array.isArray(b.sourceRecordIds) && b.sourceRecordIds.every((id, i, ids) => Number.isSafeInteger(id)
      && id >= 0 && id < rawIndex && (i === 0 || id > ids[i - 1]))
    && (row.role === 'user' || b.message.content === renderRuntimePromptRecord(row)?.content);
}
const LARGE_ARG_KEYS = new Set(['content', 'text', 'body', 'old_string', 'new_string', 'patch']);
function summarizeToolInput(input: Record<string, unknown>): string {
  const summary: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    summary[key] = typeof value === 'string' && LARGE_ARG_KEYS.has(key) ? `<${value.length} chars>`
      : typeof value === 'string' && value.length > 120 ? `${value.slice(0, 120)}…(${value.length})`
      : Array.isArray(value) ? `<${value.length} items>` : value;
  }
  const raw = JSON.stringify(summary);
  return raw.length > 800 ? `${raw.slice(0, 800)}…` : raw;
}
export function renderRuntimeToolObservation(call: { id: string; name: string; arguments: Record<string, unknown> }, result: { content: string; isError?: boolean }): string {
  return [`<runtime-tool-call id="${call.id}" name="${call.name}">${summarizeToolInput(call.arguments)}</runtime-tool-call>`,
    `<runtime-tool-result id="${call.id}" name="${call.name}" status="${result.isError ? 'error' : 'ok'}">`, result.content, '</runtime-tool-result>'].join('\n');
}
export const RUNTIME_CONTROL_TEXT = {
  budget: '## Tool budget exhausted\nDo not call tools. Summarise completed work, exact remaining work and blocked items in under 1200 tokens. Completion remains unverified.',
  empty_response_retry: 'Your previous response was empty. Reply now with the next tool call, or with the final answer for the user. Keep reasoning short and write long documents with write_file.',
  history_reset: '## History scope reset\nSome earlier tool results and derived replies cannot be replayed under current permissions. The original history is retained. Do not infer earlier completion or approval from omitted content. Revalidate only currently authorized inputs, or ask for the missing context.',
} as const;

/** Coordinates always count native turns, including hidden/control rows. */
export interface RuntimeCheckpointCoverage {
  throughRawRecord: number;
  sourceDigest: string;
  scopeHash: string;
  rendererVersion: number;
}
export interface RuntimeCheckpointReplacement {
  coverage: RuntimeCheckpointCoverage;
  messages: readonly RuntimePromptMessage[];
  messageDigests: readonly string[];
  sourceRecordIds: readonly number[];
  /** Current retained raw representations, pointing into messages/digests.
   * Covered coordinates absent here are omitted. Missing field is legacy,
   * never evidence that a record is full or already excerpted. */
  recordMessages?: readonly { rawIndex: number; messageIndex: number }[];
}

/** Structural proof only; callers must also verify raw prefix and live authority. */
export function validCheckpointReplacement(value: unknown): value is RuntimeCheckpointReplacement {
  const r = value as RuntimeCheckpointReplacement | undefined;
  const c = r?.coverage;
  const digest = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
  return !!c && Number.isSafeInteger(c.throughRawRecord) && c.throughRawRecord >= 0
    && digest(c.sourceDigest) && digest(c.scopeHash) && Number.isSafeInteger(c.rendererVersion) && c.rendererVersion > 0
    && Array.isArray(r!.messages) && Array.isArray(r!.messageDigests) && r!.messages.length === r!.messageDigests.length
    && r!.messages.every((m, i) => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string'
      && r!.messageDigests[i] === promptTextDigest(stablePromptJson(m)))
    && (r!.recordMessages === undefined || (Array.isArray(r!.recordMessages) && r!.recordMessages.every((m, i, refs) =>
      m && Number.isSafeInteger(m.rawIndex) && m.rawIndex >= 0 && m.rawIndex < c.throughRawRecord
      && Number.isSafeInteger(m.messageIndex) && m.messageIndex >= 0 && m.messageIndex < r!.messages.length
      && (i === 0 || (m.rawIndex > refs[i - 1].rawIndex && m.messageIndex > refs[i - 1].messageIndex)))))
    && Array.isArray(r!.sourceRecordIds) && r!.sourceRecordIds.every((id, i, ids) => Number.isSafeInteger(id)
      && id >= 0 && id < c.throughRawRecord && (i === 0 || id > ids[i - 1]));
}

/** Excerpt only the body; the call/result XML pair is indivisible. */
export function boundRuntimeToolObservation(row: NativeRuntimeTurnRecord, head: number, tail: number): string {
  const tool = row.tool!;
  const body = tool.result.content;
  const kept = Math.max(0, head) + Math.max(0, tail);
  const excerpt = body.length > kept + 80
    ? `${body.slice(0, Math.max(0, head))}\n[tool result middle omitted: ${body.length - kept} chars]\n${tail > 0 ? body.slice(-tail) : ''}` : body;
  return renderRuntimeToolObservation({ id: tool.call_id ?? 'legacy', name: tool.name, arguments: tool.input }, { ...tool.result, content: excerpt });
}
