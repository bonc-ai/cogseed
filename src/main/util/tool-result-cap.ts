/**
 * Tool-result inline budget + durable oversized-output persistence.
 *
 * AgentRunner calls `capToolResult` at its final successful-result boundary,
 * covering builtins, host tools, and late-added evolution tools uniformly.
 * `wrapToolWithCap` remains available for standalone callers and tests. Results
 * within the token budget pass through. Larger results are always persisted
 * losslessly and replaced with a bounded preview plus a stable result reference.
 * Retrieval goes through the dedicated
 * `tool_result_search` / `tool_result_read_chunk` tools so a persisted result
 * can never be pulled back into context as one unbounded read.
 *
 * Budgets are token-aware (including CJK) rather than fixed character counts.
 *
 * Pure-function util: Node stdlib only, never imports features/ or model/.
 */

import { isGovernedCognitionResult, resolveToolResultRef } from './tool-result-ref';
export { isGovernedCognitionResult } from './tool-result-ref';
import type { PersistedOutput } from './persisted-output';
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { StringDecoder } from 'string_decoder';
import type { AgentTool, ToolResult, ToolContext } from '#core-agent';
import { createLogger } from '../logger';
import { logErrorRef, logPathRef, maskId } from './log-redact';

const log = createLogger('util/tool-result-cap');

// ── Config ───────────────────────────────────────────────────────────────

/** One simple default for original tool results. Results above this estimated
 * token count are persisted losslessly; smaller results may still spill when
 * the shared per-model-step inline ledger is exhausted. Persisted-result
 * retrieval tools retain their own stricter 2K/4K limits. */
export const DEFAULT_INLINE_RESULT_TOKENS = 8_000;

function sourceReadDeferred(toolName: string): ToolResult {
  return { isError: true, content: JSON.stringify({ code: 'E_SOURCE_READ_OUTPUT_BUDGET', tool: toolName,
    contentDelivered: false, retrySameCursor: true,
    message: 'This response was not delivered or persisted. Retry the same domain read with a smaller inventory limit, or contentCursor=0 for its complete version-bound contract. Preserve the original task mode and query parameters; manage still requires current user authorization. If this round budget is exhausted, retry in the next model step. Do not advance the original cursor.' }) };
}

/** `AgentRunner` creates one of these ledgers for every model tool-use step.
 * The result transformer consumes it synchronously after each tool completes,
 * so even parallel tool calls cannot inline more than the round allowance. */
export const TOOL_RESULT_INLINE_LEDGER_STATE_KEY = 'toolResultInlineLedger';

export type ToolResultInlineLedger = {
  initialTokens: number;
  remainingTokens: number;
};

/** Backward-compatible ASCII-sized threshold used by CLI tests/callers. The
 * actual spill decision is token-aware through `esticogseedToolResultTokens`. */
export const PERSIST_THRESHOLD = DEFAULT_INLINE_RESULT_TOKENS * 4;

export const PERSISTED_PREVIEW_TOKENS = 600;
const PREVIEW_DELIVERY_NOTICE = '[Preview only: embedded ranges, EOF and completeness describe the producer output, not delivered coverage.]';
/** New refs retain the full SHA-256 digest. The reader still accepts legacy
 *  16-hex refs so existing persisted markers remain usable. */
export const TOOL_RESULT_REF_HASH_HEX = 64;
/** Machine-local CLI/local-agent result cache budget. Resumable core-agent
 *  result directories follow their conversation lifecycle instead. */
export const DEFAULT_LOCAL_TOOL_RESULTS_MAX_BYTES = 1024 * 1024 * 1024;

// ── Wrapping ─────────────────────────────────────────────────────────────

export interface WrapOpts {
  /** Estimated-token budget allowed inline for this tool. */
  maxInlineTokens: number;
  /** Opt-in completion proof: never report success after lost spill bytes. */
  persistence?: 'required' | 'verify-existing';
  /** Spill directory (local for CLI/local-agent; cloud-adjacent for resumable core-agent sessions).
   *  The decorator does not care about uid / sessionId; the caller assembles
   *  the path and passes it in. The directory is mkdir'd on demand, not
   *  required to exist beforehand. */
  toolResultsDir: string;
}

// Provider fields are data, never authority. Only receipts minted here or
// received on the identity-checked host wire can be considered for reuse.
const trustedReceipts = new WeakMap<ToolResult, PersistedOutput>();
export function trustHostToolResult<T extends ToolResult>(result: T): T {
  if (result.persistedOutput) {
    result.persistedOutput = Object.freeze({ ...result.persistedOutput });
    trustedReceipts.set(result, result.persistedOutput);
  }
  return result;
}

function reusableReceipt(result: ToolResult, dir: string): PersistedOutput | null {
  const receipt = trustedReceipts.get(result);
  if (!receipt || result.persistedOutput !== receipt
    || (receipt.sourceVersion !== undefined && !/^[a-f0-9]{64}$/.test(receipt.sourceVersion))) return null;
  try {
    const root = fs.realpathSync(path.resolve(dir));
    const file = fs.realpathSync(receipt.path);
    if (path.dirname(file) !== root || path.resolve(path.dirname(receipt.path)) !== path.resolve(dir)
      || receipt.ref !== toolResultRefForPath(file)
      || !/^[a-zA-Z0-9_-]+\.(?:[a-f0-9]{16}|[a-f0-9]{64})$/.test(receipt.ref)
      || !fs.lstatSync(receipt.path).isFile()) return null;
    const hash = createHash('sha256');
    const fd = fs.openSync(file, 'r');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    try {
      for (;;) { const n = fs.readSync(fd, buffer, 0, buffer.length, null); if (!n) break; hash.update(buffer.subarray(0, n)); }
    } finally { fs.closeSync(fd); }
    const sourceVersion = hash.digest('hex');
    if (receipt.sourceVersion !== undefined && receipt.sourceVersion !== sourceVersion) return null;
    return { ...receipt, sourceVersion, sourceStatus: receipt.sourceStatus ?? 'unknown' };
  } catch { return null; }
}

/** Apply the result policy after any tool has executed. Kept separate from the
 * decorator so AgentRunner can transform its own late-added tools (notably
 * skill_manage) at the final execution boundary as well. */
export function capToolResult(
  toolName: string,
  result: ToolResult,
  ctx: ToolContext,
  opts: WrapOpts,
): ToolResult {
  if (trustedReceipts.has(result)) {
    // A retained preview never grants fresh domain-read authority, regardless
    // of the current wrapper tool or historical chunk/search ancestry.
    if (isGovernedCognitionResult(toolName)) return sourceReadDeferred(toolName);
    const source = resolveToolResultRef(opts.toolResultsDir, trustedReceipts.get(result)!.ref);
    if (source.ok === false && source.code === 'E_RESULT_SOURCE_RECHECK_REQUIRED') return sourceReadDeferred(toolName);
    const receipt = reusableReceipt(result, opts.toolResultsDir);
    if (!receipt) {
      const { persistedOutput: _invalid, ...rest } = result;
      return { ...rest, isError: true, content: '[E_RESULT_SOURCE_UNAVAILABLE] The retained source is missing, changed or outside this session. Its preview cannot recover the original result; obtain a fresh source.' };
    }
    // Reuse does not buy extra inline/round budget. Keep the original receipt
    // even if no reference text fits; never spill a preview as a fresh source.
    const ledger = ctx.state[TOOL_RESULT_INLINE_LEDGER_STATE_KEY] as Partial<ToolResultInlineLedger> | undefined;
    const remaining = Number.isFinite(ledger?.remainingTokens) ? Math.max(0, Math.floor(ledger!.remainingTokens!)) : Infinity;
    const budget = Math.max(0, Math.min(1_000, Math.floor(opts.maxInlineTokens), remaining));
    const status = receipt.sourceStatus ?? 'unknown';
    const reference = `<persisted-output ref="${escapeAttr(receipt.ref)}" source_status="${status}" source_truncated="${status === 'incomplete'}" source_is_error="${!!result.isError}" source_unconfirmed="${result.execution?.outcome === 'unknown'}" delivery="withheld" complete="false"/>`;
    const content = esticogseedToolResultTokens(result.content) <= budget ? result.content
      : esticogseedToolResultTokens(reference) <= budget ? reference : '';
    claimRoundInlineBudget(ctx, esticogseedToolResultTokens(content));
    return trustHostToolResult({ ...result, persistedOutput: receipt, content });
  }
  if (result.persistedOutput) {
    const { persistedOutput: _untrusted, ...withoutReceipt } = result;
    result = withoutReceipt;
  }
  if (result.streamedOutput) {
    if (isGovernedCognitionResult(toolName)) return sourceReadDeferred(toolName);
    const { streamedOutput, ...resultWithoutStreamPath } = result;
    const sid = path.basename(opts.toolResultsDir);
    const sourceStatus = streamedOutput.sourceTruncated ? 'incomplete' : streamedOutput.sourceStatus ?? 'unknown';
    try {
      const persisted = persistStreamedToolResult(
        opts.toolResultsDir,
        toolName,
        streamedOutput.path,
      );
      log.info('streamed tool result adopted', {
        tool: toolName,
        session_id: maskId(sid),
        size: persisted.chars,
        size_bytes: persisted.bytes,
        estimated_tokens: persisted.estimatedTokens,
        source_truncated: sourceStatus === 'incomplete',
        is_error: !!result.isError,
        path: logPathRef(persisted.path),
      });
      return trustHostToolResult({
        ...resultWithoutStreamPath,
        fileRead: undefined,
        content: buildPersistedOutputMarkerFromPreview(
          persisted.path,
          toolName,
          result.content,
          {
            sizeChars: persisted.chars,
            estimatedTokens: persisted.estimatedTokens,
            isError: !!result.isError,
            sourceTruncated: sourceStatus === 'incomplete',
            sourceStatus,
            sourceUnconfirmed: result.execution?.outcome === 'unknown',
          },
        ),
        persistedOutput: {
          path: persisted.path,
          size: persisted.chars,
          ref: toolResultRefForPath(persisted.path),
          sourceVersion: persisted.sourceVersion,
          sourceStatus,
        },
      });
    } catch (err) {
      if (opts.persistence) throw err;
      log.warn('streamed tool result adoption failed; returning bounded preview', {
        tool: toolName,
        session_id: maskId(sid),
        size_bytes: streamedOutput.size,
        error: logErrorRef(err),
      });
      return {
        ...resultWithoutStreamPath,
        fileRead: undefined,
        content:
          PREVIEW_DELIVERY_NOTICE + '\n' + buildBoundedPreview(result.content, PERSISTED_PREVIEW_TOKENS) +
          '\n\n[ERROR: streamed output adoption failed; the full output was not preserved. Retry with a narrower command or query.]',
        isError: true,
      };
    }
  }

  const content = result.content || '';
  const len = content.length;
  const estimatedTokens = esticogseedToolResultTokens(content);
  const exceedsPerResultBudget = estimatedTokens > opts.maxInlineTokens;
  const exceedsRoundBudget = !exceedsPerResultBudget && !claimRoundInlineBudget(ctx, estimatedTokens);
  if (!exceedsPerResultBudget && !exceedsRoundBudget) return result;
  if (isGovernedCognitionResult(toolName)) return sourceReadDeferred(toolName);

  const sid = path.basename(opts.toolResultsDir);
  try {
    const absPath = persistToolResult(opts.toolResultsDir, toolName, content, opts.persistence);
    log.info('tool result persisted', {
      tool: toolName,
      session_id: maskId(sid),
      size: len,
      estimated_tokens: estimatedTokens,
      inline_budget_tokens: opts.maxInlineTokens,
      spill_reason: exceedsPerResultBudget ? 'per_result_limit' : 'round_limit',
      is_error: !!result.isError,
      path: logPathRef(absPath),
    });
    return trustHostToolResult({
      ...result,
      fileRead: undefined,
      content: buildPersistedOutputMarker(absPath, toolName, content, result.isError, result.execution?.outcome === 'unknown'),
      persistedOutput: {
        path: absPath,
        size: content.length,
        ref: toolResultRefForPath(absPath),
        sourceVersion: createHash('sha256').update(content, 'utf8').digest('hex'),
        sourceStatus: 'complete',
      },
    });
  } catch (err) {
    if (opts.persistence) throw err;
    log.warn('tool result persist failed; falling back to bounded preview', {
      tool: toolName,
      session_id: maskId(sid),
      size: len,
      error: logErrorRef(err),
    });
    return {
      ...result,
      fileRead: undefined,
      content:
        PREVIEW_DELIVERY_NOTICE + '\n' + buildBoundedPreview(content, PERSISTED_PREVIEW_TOKENS) +
        '\n\n[ERROR: oversized output persistence failed; the full output was not preserved. Retry with a narrower command or query.]',
      isError: true,
    };
  }
}

export function wrapToolWithCap(tool: AgentTool, opts: WrapOpts): AgentTool {
  if (!Number.isFinite(opts.maxInlineTokens)) return tool;

  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    // Preserve the concurrency flag — without this the wrapper silently makes
    // EVERY capped tool sequential (the runner's partitioner keys on
    // `executionMode === 'parallel'`), defeating parallel reads/search AND
    // concurrent dispatch (run_worker / dispatch_to). This now also matters for
    // read_file / kb_read: they used to be returned unwrapped (Infinity) and
    // kept their parallel mode natively, but now flow through this wrapper, so
    // their executionMode must be carried over here.
    ...(tool.executionMode ? { executionMode: tool.executionMode } : {}),
    async execute(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
      const result = await tool.execute(input, ctx);
      return capToolResult(tool.name, result, ctx, opts);
    },
  };
}

function claimRoundInlineBudget(ctx: ToolContext, estimatedTokens: number): boolean {
  const value = ctx.state[TOOL_RESULT_INLINE_LEDGER_STATE_KEY];
  if (!value || typeof value !== 'object') return true;
  const ledger = value as Partial<ToolResultInlineLedger>;
  if (!Number.isFinite(ledger.remainingTokens)) return true;
  const remaining = Math.max(0, Math.floor(ledger.remainingTokens!));
  if (estimatedTokens > remaining) return false;
  ledger.remainingTokens = remaining - estimatedTokens;
  return true;
}

// ── Core helpers ─────────────────────────────────────────────────────────

export function esticogseedToolResultTokens(text: string): number {
  const { cjk, other } = countTokenCharacters(text);
  return Math.ceil(cjk * 1.5 + other / 4);
}

function countTokenCharacters(text: string): { cjk: number; other: number } {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0x3000 && code <= 0x303F) ||
      (code >= 0x3040 && code <= 0x30FF) ||
      (code >= 0xFF00 && code <= 0xFFEF) ||
      (code >= 0xAC00 && code <= 0xD7AF)
    ) cjk++;
    else other++;
  }
  return { cjk, other };
}

export function persistToolResult(
  toolResultsDir: string,
  toolName: string,
  content: string,
  persistence?: WrapOpts['persistence'],
): string {
  if (persistence !== 'verify-existing') fs.mkdirSync(toolResultsDir, { recursive: true });
  const safeTool = toolName.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48) || 'tool';
  const id = createHash('sha256')
    .update(toolName)
    .update('\0')
    .update(content)
    .digest('hex')
    .slice(0, TOOL_RESULT_REF_HASH_HEX);
  const abs = path.join(toolResultsDir, `${safeTool}.${id}.txt`);
  if (persistence && (fs.existsSync(abs) || persistence === 'verify-existing')) {
    if (!fs.lstatSync(abs).isFile() || fs.lstatSync(abs).isSymbolicLink()
      || fs.realpathSync(path.dirname(abs)) !== fs.realpathSync(toolResultsDir)
      || !fs.readFileSync(abs).equals(Buffer.from(content, 'utf8'))) throw new Error('tool result spill bytes conflict');
    return abs;
  }
  if (fs.existsSync(abs)) return abs;
  const tmp = `${abs}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, abs);
  } catch (err) {
    if (fs.existsSync(abs) && (!persistence || fs.readFileSync(abs).equals(Buffer.from(content, 'utf8')))) {
      try { fs.unlinkSync(tmp); } catch { /* another writer won */ }
      return abs;
    }
    try { fs.unlinkSync(tmp); } catch { /* best-effort partial temp cleanup */ }
    throw err;
  }
  return abs;
}

export function persistStreamedToolResult(
  toolResultsDir: string,
  toolName: string,
  sourcePath: string,
): { path: string; bytes: number; chars: number; estimatedTokens: number; sourceVersion: string } {
  fs.mkdirSync(toolResultsDir, { recursive: true });
  const root = fs.realpathSync(path.resolve(toolResultsDir));
  const source = fs.realpathSync(path.resolve(sourcePath));
  if (!isInsideRoot(root, source)) {
    throw new Error('streamed output is outside the active Result Store');
  }
  const st = fs.statSync(source);
  if (!st.isFile()) throw new Error('streamed output is not a regular file');

  const hash = createHash('sha256').update(toolName).update('\0');
  const sourceHash = createHash('sha256');
  const decoder = new StringDecoder('utf8');
  const fd = fs.openSync(source, 'r');
  const buf = Buffer.allocUnsafe(64 * 1024);
  let bytes = 0;
  let chars = 0;
  let cjk = 0;
  let other = 0;
  const countDecoded = (text: string) => {
    chars += text.length;
    const counts = countTokenCharacters(text);
    cjk += counts.cjk;
    other += counts.other;
  };
  try {
    while (true) {
      const read = fs.readSync(fd, buf, 0, buf.length, null);
      if (!read) break;
      const chunk = buf.subarray(0, read);
      bytes += read;
      hash.update(chunk);
      sourceHash.update(chunk);
      countDecoded(decoder.write(chunk));
    }
    countDecoded(decoder.end());
  } finally {
    fs.closeSync(fd);
  }

  const safeTool = toolName.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48) || 'tool';
  const id = hash.digest('hex').slice(0, TOOL_RESULT_REF_HASH_HEX);
  const abs = path.join(root, `${safeTool}.${id}.txt`);
  if (path.resolve(source) !== path.resolve(abs)) {
    if (fs.existsSync(abs)) {
      fs.unlinkSync(source);
    } else {
      try { fs.renameSync(source, abs); }
      catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        // Parallel identical results can race between existsSync and rename.
        // The content address guarantees an existing destination is the same
        // payload, so the losing writer only needs to remove its temp file.
        if (fs.existsSync(abs)) {
          fs.unlinkSync(source);
        } else if (code === 'EXDEV') {
          try { fs.copyFileSync(source, abs, fs.constants.COPYFILE_EXCL); }
          catch (copyErr) {
            if (!fs.existsSync(abs)) throw copyErr;
          }
          fs.unlinkSync(source);
        } else {
          throw err;
        }
      }
    }
  }
  return {
    path: abs,
    sourceVersion: sourceHash.digest('hex'),
    bytes,
    chars,
    estimatedTokens: Math.ceil(cjk * 1.5 + other / 4),
  };
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

export function toolResultRefForPath(absPath: string): string {
  return path.basename(absPath).replace(/\.txt$/i, '');
}

/** Spill a CLI tool-event's full output to disk when it exceeds its estimated
 *  token budget. Mirrors the in-process tool spill policy so an oversized bash
 *  output looks the same to the renderer regardless of whether it came from `wrapToolWithCap`
 *  (in-process tools) or a CLI subprocess's tool-event.
 *
 *  Used by `local_agents/runner.ts` to wrap each `tool-event
 *  phase:'result'` before forwarding to the renderer. Backends stay
 *  unaware of the spill mechanism — they always emit the full output.
 *
 *  Returns the rewritten `{output, outputPath}`. When below threshold,
 *  `outputPath` is undefined and `output` is the original content
 *  unchanged. */
export function maybeSpillToolResult(opts: {
  toolResultsDir: string;
  toolName: string;
  callId: string;
  output: string;
  maxInlineTokens?: number;
}): { output: string; outputPath?: string } {
  const { toolResultsDir, toolName, output } = opts;
  const maxInlineTokens = opts.maxInlineTokens ?? DEFAULT_INLINE_RESULT_TOKENS;
  if (!output || esticogseedToolResultTokens(output) <= maxInlineTokens) {
    return { output };
  }
  try {
    const abs = persistToolResult(toolResultsDir, toolName, output);
    log.info('cli tool result spilled', {
      tool: toolName,
      session_id: maskId(path.basename(toolResultsDir)),
      size: output.length,
      path: logPathRef(abs),
    });
    // Same preview shape as the in-process path so the renderer's
    // click-to-expand logic works identically.
    return {
      output: buildPersistedOutputMarker(abs, toolName, output),
      outputPath: abs,
    };
  } catch (err) {
    // Disk-write failure: surface a bounded preview rather than the
    // full payload so we don't blow up the event stream.
    log.warn('cli tool spill failed; falling back to bounded preview', {
      tool: toolName,
      error: logErrorRef(err),
    });
    return {
      output: `${PREVIEW_DELIVERY_NOTICE}\n${buildBoundedPreview(output, PERSISTED_PREVIEW_TOKENS)}\n\n[ERROR: oversized output spill failed; the full output was not preserved.]`,
    };
  }
}

export function buildPersistedOutputMarker(
  absPath: string,
  toolName: string,
  content: string,
  isError = false,
  sourceUnconfirmed = false,
): string {
  return buildPersistedOutputMarkerFromPreview(absPath, toolName, content, {
    sizeChars: content.length,
    estimatedTokens: esticogseedToolResultTokens(content),
    isError,
    sourceTruncated: false,
    sourceStatus: 'complete',
    sourceUnconfirmed,
  });
}

export function buildPersistedOutputMarkerFromPreview(
  absPath: string,
  toolName: string,
  preview: string,
  meta: {
    sizeChars: number;
    estimatedTokens: number;
    isError: boolean;
    sourceTruncated: boolean;
    sourceStatus?: PersistedOutput['sourceStatus'];
    sourceUnconfirmed?: boolean;
  },
): string {
  const ref = toolResultRefForPath(absPath);
  const body = buildBoundedPreview(preview, PERSISTED_PREVIEW_TOKENS);
  const sourceStatus = meta.sourceTruncated ? 'incomplete' : meta.sourceStatus ?? 'unknown';
  const sourceWarning = sourceStatus === 'incomplete'
    ? '[WARNING: The producer exceeded its hard safety limit. The stored file is an incomplete prefix; do not treat it as a lossless full result.]\n'
    : '';
  return (
    `<persisted-output ref="${escapeAttr(ref)}" tool="${escapeAttr(toolName)}" size="${meta.sizeChars}" estimated_tokens="${meta.estimatedTokens}" status="${meta.sourceUnconfirmed ? 'unknown' : meta.isError ? 'error' : 'success'}" source_truncated="${sourceStatus === 'incomplete' ? 'true' : 'false'}" source_status="${sourceStatus}" source_is_error="${meta.isError}" source_unconfirmed="${!!meta.sourceUnconfirmed}" delivery="preview" complete="false">\n` +
    `${PREVIEW_DELIVERY_NOTICE}\n` +
    sourceWarning +
    `${body}\n` +
    `[Full content is stored under result ref ${ref}. Use tool_result_search(ref, query) first, or tool_result_read_chunk(ref, cursor, maxTokens) for an exact bounded slice. Do not use read_file on the stored path.]\n` +
    `</persisted-output>`
  );
}

export function buildBoundedPreview(content: string, maxTokens: number): string {
  if (esticogseedToolResultTokens(content) <= maxTokens) return content;
  const headBudget = Math.max(1, Math.floor(maxTokens * 0.72));
  const tailBudget = Math.max(1, maxTokens - headBudget);
  const head = prefixWithinTokenBudget(content, headBudget);
  const tail = suffixWithinTokenBudget(content.slice(head.length), tailBudget);
  const omittedChars = Math.max(0, content.length - head.length - tail.length);
  return `${head}\n\n... [${omittedChars} chars omitted; full result is stored] ...\n\n${tail}`;
}

function prefixWithinTokenBudget(text: string, maxTokens: number): string {
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (esticogseedToolResultTokens(text.slice(0, mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo);
}

function suffixWithinTokenBudget(text: string, maxTokens: number): string {
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (esticogseedToolResultTokens(text.slice(text.length - mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(text.length - lo);
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// ── Sweep ────────────────────────────────────────────────────────────────

export type ToolResultSweepStats = {
  removedStale: number;
  removedForQuota: number;
  retainedBytes: number;
};

/** Startup sweep for the machine-local Result Store. Deletes stale top-level
 *  session entries first, then evicts the oldest remaining entries until the
 *  total is within `maxTotalBytes`. Best-effort and symlink-safe: size scans do
 *  not follow symlinks outside the store. */
export function sweepToolResults(
  userToolResultsDir: string,
  maxAgeDays = 7,
  maxTotalBytes = DEFAULT_LOCAL_TOOL_RESULTS_MAX_BYTES,
): ToolResultSweepStats {
  const stats: ToolResultSweepStats = { removedStale: 0, removedForQuota: 0, retainedBytes: 0 };
  if (!fs.existsSync(userToolResultsDir)) return stats;
  const cutoffMs = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(userToolResultsDir, { withFileTypes: true });
  } catch { return stats; }
  const retained: Array<{ abs: string; isDirectory: boolean; mtimeMs: number; bytes: number }> = [];
  for (const ent of entries) {
    const abs = path.join(userToolResultsDir, ent.name);
    try {
      const st = fs.lstatSync(abs);
      if (st.mtimeMs < cutoffMs) {
        removeToolResultEntry(abs, ent.isDirectory());
        stats.removedStale++;
      } else {
        retained.push({
          abs,
          isDirectory: ent.isDirectory(),
          mtimeMs: st.mtimeMs,
          bytes: toolResultEntryBytes(abs),
        });
      }
    } catch { /* per-entry best-effort */ }
  }
  stats.retainedBytes = retained.reduce((sum, entry) => sum + entry.bytes, 0);
  const quota = Number.isFinite(maxTotalBytes) ? Math.max(0, Math.floor(maxTotalBytes)) : Infinity;
  if (stats.retainedBytes > quota) {
    retained.sort((a, b) => a.mtimeMs - b.mtimeMs || a.abs.localeCompare(b.abs));
    for (const entry of retained) {
      if (stats.retainedBytes <= quota) break;
      try {
        removeToolResultEntry(entry.abs, entry.isDirectory);
        stats.retainedBytes = Math.max(0, stats.retainedBytes - entry.bytes);
        stats.removedForQuota++;
      } catch { /* per-entry best-effort */ }
    }
  }
  if (stats.removedStale || stats.removedForQuota) log.info('swept tool-result entries', {
    removed_stale: stats.removedStale,
    removed_for_quota: stats.removedForQuota,
    retained_bytes: stats.retainedBytes,
    dir: logPathRef(userToolResultsDir),
    maxAgeDays,
    max_total_bytes: Number.isFinite(quota) ? quota : undefined,
  });
  return stats;
}

function toolResultEntryBytes(abs: string): number {
  let st: fs.Stats;
  try { st = fs.lstatSync(abs); }
  catch { return 0; }
  if (st.isSymbolicLink()) return st.size;
  if (!st.isDirectory()) return st.size;
  let total = 0;
  let names: string[];
  try { names = fs.readdirSync(abs); }
  catch { return 0; }
  for (const name of names) total += toolResultEntryBytes(path.join(abs, name));
  return total;
}

function removeToolResultEntry(abs: string, isDirectory: boolean): void {
  if (isDirectory) fs.rmSync(abs, { recursive: true, force: true });
  else fs.unlinkSync(abs);
}
