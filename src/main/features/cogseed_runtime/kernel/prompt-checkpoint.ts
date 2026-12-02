/**
 * Stable prompt projection checkpoint (execution-layer plan D06, WP5).
 * Pure builder: no I/O, no provider call. Frozen blocks are rendered once and
 * then only appended to; the digest proves which source records they cover.
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { canonicalizePath } from '../../../util/path-sandbox';
import { renderRuntimePromptRecord, boundRuntimeToolObservation, type RuntimeCheckpointCoverage, type RuntimeCheckpointReplacement } from './prompt-transcript';
import type { NativeRuntimeTurnRecord } from './session-store';
import type { RuntimePromptMessage } from './model-adapter';
import type { ProjectionLoss } from './prompt-epoch';
import type { RuntimeKernelRequest } from './types';

export const PROMPT_RENDERER_VERSION = 2;

export interface PromptSourceRecord {
  record: number;
  role: 'user' | 'assistant' | 'tool';
  text: string;
  toolCallId?: string;
}

export interface PromptCheckpoint {
  version: 1;
  rendererVersion: number;
  scopeHash: string;
  checkpointEpoch: number;
  coverage?: RuntimeCheckpointCoverage;
  replacement?: RuntimeCheckpointReplacement;
  throughRecord: number;
  sourceDigest: string;
  summary: string;
  frozenBlocks: Array<{ record: number; digest: string; text: string }>;
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function renderPromptBlock(record: PromptSourceRecord): string {
  const label = record.role === 'tool'
    ? `tool${record.toolCallId ? ` ${record.toolCallId}` : ''}`
    : record.role;
  return `### ${record.record} ${label}\n${record.text}`;
}

export function sourceDigest(records: readonly PromptSourceRecord[]): string {
  return digest(records.map(record => `${record.record}\u0000${record.role}\u0000${record.toolCallId ?? ''}\u0000${record.text}`).join('\n'));
}

/** Deterministic, evidence-only summary; never inferred from model prose. */
export function checkpointSummary(records: readonly PromptSourceRecord[]): string {
  const lastUser = [...records].reverse().find(record => record.role === 'user');
  return `Goal: ${lastUser ? lastUser.text.replace(/\\s+/g, ' ').slice(0, 240) : '(none)'}`;
}

export function buildPromptCheckpoint(input: {
  scopeHash: string;
  records: readonly PromptSourceRecord[];
  rendererVersion?: number;
}): PromptCheckpoint {
  if (!input.scopeHash) throw new Error('checkpoint requires a scope hash');
  const records = [...input.records].sort((left, right) => left.record - right.record);
  const throughRecord = records.length ? records[records.length - 1].record : 0;
  return {
    version: 1,
    checkpointEpoch: 0,
    rendererVersion: input.rendererVersion ?? PROMPT_RENDERER_VERSION,
    scopeHash: input.scopeHash,
    throughRecord,
    sourceDigest: sourceDigest(records),
    summary: checkpointSummary(records),
    frozenBlocks: records.map(record => ({
      record: record.record,
      digest: digest(renderPromptBlock(record)),
      text: renderPromptBlock(record),
    })),
  };
}

export function renderCheckpoint(checkpoint: PromptCheckpoint): string {
  return [`## Checkpoint through ${checkpoint.throughRecord}`, checkpoint.summary, ...checkpoint.frozenBlocks.map(block => block.text)].join('\n\n');
}

/** Projection is reusable only on the exact same scope, source and renderer. */
export function checkpointMatches(
  checkpoint: PromptCheckpoint | null | undefined,
  current: { scopeHash: string; sourceDigest: string; rendererVersion?: number },
): boolean {
  if (!checkpoint) return false;
  return checkpoint.version === 1
    && checkpoint.scopeHash === current.scopeHash
    && checkpoint.sourceDigest === current.sourceDigest
    && checkpoint.rendererVersion === (current.rendererVersion ?? PROMPT_RENDERER_VERSION);
}

/** Stable object ordering keeps proof independent of JSON property order. */
export function stablePromptJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

export function promptTextDigest(text: string): string { return digest(text); }

/** All authority inputs, never task/request ids or other volatile prompt text. */
export function promptScopeHash(request: RuntimeKernelRequest): string {
  const roots = (values: readonly string[] | null | undefined) =>
    [...new Set((values ?? []).map(value => canonicalizePath(value)))].sort();
  const contextFiles = (request.context ?? []).flatMap(item => item.type === 'file' ? [item.path] : []);
  return digest(stablePromptJson({
    userId: request.userId, runtimeSessionId: request.runtimeSessionId, agentId: request.agentId,
    readOnlyRoots: roots(request.readOnlyRoots), writableRoots: roots(request.writableRoots),
    workspaceRoot: request.workspaceRoot ? canonicalizePath(request.workspaceRoot) : undefined,
    workingDir: request.workingDir ? canonicalizePath(request.workingDir) : undefined,
    // Office resolves relative inputs lexically before filesystem access.
    // Canonical cwd alone aliases symlink spellings with different parents.
    workingDirLexical: request.workingDir ? path.resolve(request.workingDir) : undefined,
    toolPolicy: request.toolPolicy, capabilities: [...new Set(request.capabilities ?? [])].sort(),
    allowedSkillIds: [...new Set(request.allowedSkillIds ?? [])].sort(),
    skillVersionPins: [...(request.skillVersionPins ?? [])].sort((a, b) => stablePromptJson(a).localeCompare(stablePromptJson(b))),
    attachments: roots((request.attachments ?? []).map(item => item.path)),
    contextFiles: roots(contextFiles),
  }));
}

/** Full raw turn prefix, including system/current/duplicate/filtered records. */
export function rawPromptSourceDigest(records: readonly unknown[]): string {
  const hash = createHash('sha256');
  for (const record of records) hash.update(stablePromptJson(record)).update('\n');
  return hash.digest('hex');
}

/** Character budget of the complete canonical payload, including definitions.
 * The compatibility `message` string is not a second copy of the messages. */
export function runtimePromptCost(system: string, tools: unknown, messages: readonly RuntimePromptMessage[]): number {
  return system.length + JSON.stringify(tools ?? []).length + JSON.stringify(messages).length;
}
export interface PressureCheckpointInput {
  rawRecords: readonly NativeRuntimeTurnRecord[];
  records: readonly NativeRuntimeTurnRecord[];
  rawIndices: readonly number[];
  messages: readonly RuntimePromptMessage[];
  scopeHash: string;
  requestId: string;
  system: string;
  tools: unknown;
  softMaxChars?: number;
  maxChars: number;
  previousReplacement?: RuntimeCheckpointReplacement;
  historyBudget: { maxChars: number; headChars: number; tailChars: number; keepRecent: number };
}
/** Mandatory facts come only from host records, never assistant conclusions.
 * Full effect receipts preserve tokens/paths whose schemas are tool-owned.
 * If these cannot fit we stop, rather than inventing successful completion. */
function checkpointFact(row: NativeRuntimeTurnRecord, rawIndex: number): object | null {
  const t = row.tool;
  if (!t) return row.control?.kind === 'confirmation' ? { rawIndex, confirmation: (row.prompt_block?.message ?? renderRuntimePromptRecord(row))!.content } : null;
  const r = t.result;
  const effect = !['read_file', 'stat_file', 'search_files', 'grep_files', 'tool_result_search', 'tool_result_read_chunk', 'list_connector_tools', 'search_mate_kb', 'read_mate_kb', 'ontology_graph_read', 'office_read', 'browser_snapshot', 'cogseed_tasks'].includes(t.name);
  if (!effect && !r.execution && !r.correction && !r.persistedOutput && !r.retrieval) return null;
  return { rawIndex, callId: t.call_id ?? 'legacy', tool: t.name,
    status: r.execution?.outcome ?? (r.isError ? 'error' : 'received'), isError: r.isError === true,
    // Read execution and source provenance are independent: a successful
    // chunk read may carry a failed, incomplete or unconfirmed source.
    sourceStatus: r.retrieval?.sourceStatus ?? r.persistedOutput?.sourceStatus ?? 'unknown',
    sourceIsError: r.retrieval?.sourceIsError ?? (r.isError === true),
    sourceUnconfirmed: r.retrieval?.sourceUnconfirmed ?? (r.execution?.outcome === 'unknown'),
    ...(r.execution ? { execution: r.execution } : {}),
    ...(r.correction ? { correction: r.correction } : {}),
    ...(r.persistedOutput ? { persistedOutput: r.persistedOutput } : {}),
    ...(r.retrieval ? { retrieval: r.retrieval } : {}),
    ...(effect ? { input: Object.fromEntries(Object.entries(t.input).filter(([key]) => !['content', 'text', 'body', 'patch', 'old_string', 'new_string'].includes(key))), receipt: r.content } : {}) };
}

function buildReplacement(input: PressureCheckpointInput, messages: RuntimePromptMessage[],
  recordMessages: NonNullable<RuntimeCheckpointReplacement['recordMessages']>): RuntimeCheckpointReplacement {
  const sourceRecordIds = [...new Set(input.records.flatMap((row, i) => [
    ...(row.tool ? [input.rawIndices[i]] : []), ...(row.prompt_block?.sourceRecordIds ?? []),
  ]))].sort((a, b) => a - b);
  return { coverage: { throughRawRecord: input.rawRecords.length, sourceDigest: rawPromptSourceDigest(input.rawRecords), scopeHash: input.scopeHash, rendererVersion: PROMPT_RENDERER_VERSION },
    messages, messageDigests: messages.map(message => promptTextDigest(stablePromptJson(message))), sourceRecordIds, recordMessages };
}

/** Rewrite only already visible assistant blocks, never rehydrate a covered
 * raw row. Keep the current request and the two preceding user turns intact. */
function excerptHistoricalReplies(input: PressureCheckpointInput, currentCost: number): ReturnType<typeof buildPressureCheckpoint> {
  const softMax = input.softMaxChars;
  if (!softMax || softMax >= input.maxChars || currentCost <= softMax) return null;
  // Tool observations and confirmations share the durable read epoch. A
  // prose-only change must not invalidate their read keys or receipt status.
  if (input.rawRecords.some(row => row.tool || row.control?.kind === 'confirmation')) return null;
  const previous = input.previousReplacement;
  if (previous && !previous.recordMessages) return null;
  const protectedStart = input.rawIndices.filter(index => input.rawRecords[index].role === 'user').slice(-3)[0];
  const tail = input.rawIndices.filter(index => index >= (previous?.coverage.throughRawRecord ?? 0));
  const offset = previous?.messages.length ?? 0;
  if (protectedStart === undefined || offset + tail.length !== input.messages.length) return null;
  const recordMessages = [...(previous?.recordMessages ?? []), ...tail.map((rawIndex, i) => ({ rawIndex, messageIndex: offset + i }))];
  const messages = [...input.messages];
  const losses: ProjectionLoss[] = [];
  // A minimum saving avoids creating a new cache epoch for tiny differences.
  const minimumSaving = 4_096;
  for (const { rawIndex, messageIndex } of recordMessages) {
    if (rawIndex >= protectedStart) break;
    const row = input.rawRecords[rawIndex];
    const message = messages[messageIndex];
    if (row.role !== 'assistant' || row.request_id === input.requestId || message.role !== 'assistant'
      || message.content.length < 2_000) continue;
    const head = message.content.slice(0, 1_200).replace(/[\uD800-\uDBFF]$/u, '');
    const tailText = message.content.slice(-600).replace(/^[\uDC00-\uDFFF]/u, '');
    const content = `${head}\n[Earlier assistant response excerpted; the original remains in the conversation.]\n${tailText}`;
    messages[messageIndex] = { role: 'assistant', content };
    losses.push({ rawIndex, retainedChars: content.length });
  }
  if (!losses.length || currentCost - runtimePromptCost(input.system, input.tools, messages) < minimumSaving) return null;
  return { losses, replacement: buildReplacement(input, messages, recordMessages) };
}

const HISTORY_CHECKPOINT_SUMMARY: RuntimePromptMessage = {
  role: 'user',
  content: '## Runtime history checkpoint\nOlder conversation omitted under pressure. Use host receipts for facts; task completion and approval remain unverified. Retrieve original text only through currently authorized tools.',
};

/** Prefer a bounded excerpt of old replies under soft pressure. The hard cap
 * still protects the current explicit request and mandatory host receipts. */
export function buildPressureCheckpoint(input: PressureCheckpointInput): { replacement: RuntimeCheckpointReplacement; losses: ProjectionLoss[] } | null {
  const { historyBudget: b } = input;
  const toolChars = input.messages.filter(m => m.content.includes('<runtime-tool-result ')).reduce((n, m) => n + m.content.length, 0);
  // History maxChars is the established soft excerpt trigger; recent pairs
  // and mandatory facts may exceed it. maxPromptContextChars is the hard cap.
  const fits = (messages: readonly RuntimePromptMessage[]) => runtimePromptCost(input.system, input.tools, messages) <= input.maxChars;
  const currentCost = runtimePromptCost(input.system, input.tools, input.messages);
  const inputFits = currentCost <= input.maxChars;
  if (inputFits && (b.maxChars <= 0 || toolChars <= b.maxChars)) return excerptHistoricalReplies(input, currentCost);
  // Only the current replacement tells us what a covered coordinate now
  // represents. A covered coordinate missing from the map stays omitted.
  const previous = input.previousReplacement;
  const represented = new Map(previous?.recordMessages?.map(ref => [ref.rawIndex, previous.messages[ref.messageIndex]]) ?? []);
  const covered = previous?.recordMessages ? previous.coverage.throughRawRecord : 0;
  const visible = input.rawIndices.flatMap((rawIndex, i) => rawIndex >= covered || represented.has(rawIndex) ? [i] : []);
  const tools = visible.filter(i => input.records[i].tool);
  const older = new Set(tools.slice(0, Math.max(0, tools.length - Math.max(0, b.keepRecent))));
  const originals = input.records.map(row => row.prompt_block?.message ?? renderRuntimePromptRecord(row)!);
  const current = originals.map((message, i) => represented.get(input.rawIndices[i]) ?? message);
  const projected = current.map((message, i) => {
    if (!older.has(i)) return message;
    const content = boundRuntimeToolObservation(input.records[i], b.headChars, b.tailChars);
    return content.length < message.content.length ? { role: 'user' as const, content } : message;
  });
  if (inputFits && ![...older].some(i => projected[i] !== current[i])) return excerptHistoricalReplies(input, currentCost);
  // Facts are required even at the excerpt-only stage (unknown is not error).
  const facts = input.records.flatMap((row, i) => { const fact = checkpointFact(row, input.rawIndices[i]); return fact ? [fact] : []; });
  const factMessage: RuntimePromptMessage[] = facts.length ? [{ role: 'user', content: '## Runtime checkpoint facts (host receipts; completion is not inferred)\n' + stablePromptJson(facts) }] : [];
  const summary = previous?.messages[0]?.content === HISTORY_CHECKPOINT_SUMMARY.content ? [HISTORY_CHECKPOINT_SUMMARY] : [];
  let retained = visible;
  let messages = [...summary, ...factMessage, ...retained.map(i => projected[i])];
  if (!fits(messages)) {
    const recent = new Set([...(b.keepRecent > 0 ? tools.slice(-b.keepRecent) : []), input.records.length - 1]);
    const mandatory = (row: NativeRuntimeTurnRecord) => row.request_id === input.requestId && row.role === 'user';
    retained = visible.filter(i => mandatory(input.records[i]) || recent.has(i));
    messages = [HISTORY_CHECKPOINT_SUMMARY, ...factMessage, ...retained.map(i => projected[i])];
    // Recent observation pairs and the current user request remain intact.
    // A hard-cap failure must stop before another dispatch.
  }
  if (!fits(messages)) throw new Error('E_RUNTIME_PROMPT_BUDGET');
  // Also covers legacy controls without coordinate loss receipts: a retry
  // proposing identical canonical messages must not advance the read epoch.
  if (stablePromptJson(messages) === stablePromptJson(input.messages)) return null;
  const retainedIndices = new Set(retained);
  const losses = input.rawIndices.flatMap((rawIndex, i) => !retainedIndices.has(i)
    ? [{ rawIndex, retainedChars: 0 }] : projected[i].content !== originals[i].content
      ? [{ rawIndex, retainedChars: projected[i].content.length }] : []);
  const messageOffset = messages.length - retainedIndices.size;
  const recordMessages = retained.map((i, index) => ({ rawIndex: input.rawIndices[i], messageIndex: messageOffset + index }));
  return { losses, replacement: buildReplacement(input, messages, recordMessages) };
}
