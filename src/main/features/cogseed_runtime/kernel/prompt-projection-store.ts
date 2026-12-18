import { restorePromptEpoch } from './prompt-epoch';
import { promptRecordDigest, validCheckpointReplacement, type RuntimeCheckpointReplacement, type RuntimeCheckpointCoverage, validPromptBlock, renderRuntimePromptRecord, isRuntimePromptControl, type RuntimeHistoryAuthorizer } from './prompt-transcript';
import type { RuntimePromptMessage } from './model-adapter';
/** Atomic, user-local derived projection store (D06/WP5). Never the fact source. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { cogseedRuntimeRoot } from '../../../paths';
import { fileEditLock } from '../../../util/locks';
import {
  PROMPT_RENDERER_VERSION, promptScopeHash, promptTextDigest, rawPromptSourceDigest,
  stablePromptJson, type PromptCheckpoint,
} from './prompt-checkpoint';
import { isPathAllowed } from '../../../util/path-sandbox';
import type { NativeRuntimeTurnRecord } from './session-store';
import type { RuntimeKernelRequest } from './types';

function projectionPath(userId: string, runtimeSessionId: string, runtimeRoot: string): string {
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(runtimeSessionId)) throw new Error('invalid runtime session id');
  return path.join(runtimeRoot, 'prompt-projections', `${runtimeSessionId}.json`);
}

export interface PromptProjectionOptions { runtimeRoot?: string }

function rootFor(userId: string, options: PromptProjectionOptions): string {
  return options.runtimeRoot ?? cogseedRuntimeRoot(userId);
}

export async function readPromptProjection(userId: string, runtimeSessionId: string, options: PromptProjectionOptions = {}): Promise<PromptCheckpoint | null> {
  try {
    const raw = JSON.parse(await fs.readFile(projectionPath(userId, runtimeSessionId, rootFor(userId, options)), 'utf8')) as PromptCheckpoint;
    return raw && raw.version === 1 && Array.isArray(raw.frozenBlocks) ? raw : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return null; // a half-written/corrupt derivation is discarded, not trusted
  }
}

export async function writePromptProjection(userId: string, runtimeSessionId: string, checkpoint: PromptCheckpoint, options: PromptProjectionOptions = {}): Promise<void> {
  const target = projectionPath(userId, runtimeSessionId, rootFor(userId, options));
  const lock = fileEditLock(`${target}.lock`);
  await lock.runExclusive(async () => {
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(checkpoint)}\n`, 'utf8');
    await fs.rename(tmp, target);
  });
}

export async function clearPromptProjection(userId: string, runtimeSessionId: string, options: PromptProjectionOptions = {}): Promise<void> {
  await fs.rm(projectionPath(userId, runtimeSessionId, rootFor(userId, options)), { force: true });
}

/**
 * Derived cache proof has two independent coordinates: rawCursor counts every
 * native turn; index counts rendered blocks after filtering/deduplication.
 * Never advance a raw reader by blocks.length. Missing proof is a cache miss.
 */
export interface FrozenPriorBlock {
  index: number;
  rawIndex: number;
  digest: string;
  textDigest: string;
  text: string;
}
export interface FrozenPriorCache {
  rendererVersion: number;
  scopeHash: string;
  rawCursor: number;
  sourceDigest: string;
  checkpointEpoch: number;
  coverage?: RuntimeCheckpointCoverage;
  replacement?: RuntimeCheckpointReplacement;
  blocks: FrozenPriorBlock[];
  omittedRawIndices?: number[];
}

export type PriorTranscriptResetReason =
  | 'scope_changed'
  | 'legacy_scope_unproven'
  | 'cache_corrupt'
  | 'cache_unproven'
  | 'cache_unavailable'
  | 'renderer_changed'
  | 'source_changed'
  | 'projection_changed'
  | 'legacy_projection';

const RESET_REASON_PRIORITY: readonly PriorTranscriptResetReason[] = [
  'scope_changed', 'legacy_scope_unproven', 'cache_corrupt', 'cache_unproven',
  'cache_unavailable', 'renderer_changed', 'source_changed', 'projection_changed', 'legacy_projection',
];

function priorCachePath(userId: string, runtimeSessionId: string, runtimeRoot: string): string {
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(runtimeSessionId)) throw new Error('invalid runtime session id');
  return path.join(runtimeRoot, 'prompt-projections', `${runtimeSessionId}.prior.json`);
}

function hasCacheProof(raw: unknown): raw is FrozenPriorCache {
  if (!raw || typeof raw !== 'object') return false;
  const cache = raw as FrozenPriorCache;
  const isDigest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  return Number.isSafeInteger(cache.rendererVersion) && cache.rendererVersion > 0
    && isDigest(cache.scopeHash) && isDigest(cache.sourceDigest)
    && Number.isSafeInteger(cache.rawCursor) && cache.rawCursor >= 0
    && (cache.replacement === undefined || (validCheckpointReplacement(cache.replacement)
      && stablePromptJson(cache.coverage) === stablePromptJson(cache.replacement.coverage)
      && Number.isSafeInteger(cache.checkpointEpoch) && cache.checkpointEpoch! > 0))
    && Array.isArray(cache.blocks) && cache.blocks.every((block, index) =>
      block && block.index === index && Number.isSafeInteger(block.rawIndex)
      && block.rawIndex >= 0 && block.rawIndex < cache.rawCursor
      && (index === 0 || block.rawIndex > cache.blocks[index - 1].rawIndex)
      && isDigest(block.digest) && typeof block.text === 'string'
      && isDigest(block.textDigest) && block.textDigest === promptTextDigest(block.text));
}

/** Fixed reason codes only: never include parser errors, paths or cached text. */
async function readPriorTranscriptCacheState(
  userId: string,
  runtimeSessionId: string,
  options: PromptProjectionOptions = {},
): Promise<{ cache: FrozenPriorCache | null; resetReason: PriorTranscriptResetReason | null }> {
  let text: string;
  try {
    text = await fs.readFile(priorCachePath(userId, runtimeSessionId, rootFor(userId, options)), 'utf8');
  } catch (error) {
    return { cache: null, resetReason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'cache_unavailable' };
  }
  let raw: unknown;
  try { raw = JSON.parse(text); }
  catch { return { cache: null, resetReason: 'cache_corrupt' }; }
  if (!hasCacheProof(raw)) {
    const value = raw as Partial<FrozenPriorCache> | null;
    const unproven = value && typeof value === 'object' && Array.isArray(value.blocks)
      && (value.scopeHash === undefined || value.sourceDigest === undefined || value.rawCursor === undefined
        || value.blocks.some(block => block && (block.rawIndex === undefined || block.textDigest === undefined)));
    return { cache: null, resetReason: unproven ? 'cache_unproven' : 'cache_corrupt' };
  }
  return raw.rendererVersion === PROMPT_RENDERER_VERSION
    ? { cache: raw, resetReason: null } : { cache: null, resetReason: 'renderer_changed' };
}

/** Structural/text proof only. Source and scope are checked by prepare below. */
export async function readPriorTranscriptCache(
  userId: string,
  runtimeSessionId: string,
  options: PromptProjectionOptions = {},
): Promise<FrozenPriorCache | null> {
  return (await readPriorTranscriptCacheState(userId, runtimeSessionId, options)).cache;
}

/** Do not synthesize missing proof when persisting caller data. */
export async function writePriorTranscriptCache(
  userId: string,
  runtimeSessionId: string,
  cache: FrozenPriorCache,
  options: PromptProjectionOptions = {},
): Promise<void> {
  const target = priorCachePath(userId, runtimeSessionId, rootFor(userId, options));
  const lock = fileEditLock(`${target}.lock`);
  await lock.runExclusive(async () => {
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(cache)}\n`, 'utf8');
    await fs.rename(tmp, target);
  });
}

/** Fail closed for legacy generated prose: its private sources are unknown. */
function visiblePriorRecord(request: RuntimeKernelRequest, row: NativeRuntimeTurnRecord, scopeHash: string, includeCurrent = false): boolean {
  if ((row.role === 'system' && !isRuntimePromptControl(row.control)) || (!includeCurrent && row.request_id === request.requestId)) return false;
  if (row.role === 'user') return true;
  if (row.prompt_scope_hash) return row.prompt_scope_hash === scopeHash;
  if (row.role !== 'tool' || !row.tool) return false;
  // Legacy raw file results can be re-authorized from their exact source path.
  // Other tools (shell/connectors/skills/search) may contain unrelated sources.
  const { name, input } = row.tool;
  if (name !== 'read_file' && name !== 'stat_file') return false;
  if (request.toolPolicy.fileRead === 'none' || typeof input?.path !== 'string') return false;
  return request.toolPolicy.fileRead === 'all'
    || isPathAllowed(input.path, [...(request.readOnlyRoots ?? []), ...(request.writableRoots ?? [])]);
}

export interface PreparedPriorTranscript {
  userId: string;
  runtimeSessionId: string;
  scopeHash: string;
  rawCursor: number;
  sourceDigest: string;
  /** Business evidence deduplication only; never use to reconstruct sent messages. */
  records: NativeRuntimeTurnRecord[];
  rawIndices: number[];
  replayRecords: NativeRuntimeTurnRecord[];
  replayRawIndices: number[];
  omittedRawIndices: number[];
  authorityChanged: boolean;
  cache: FrozenPriorCache | null;
  checkpointEpoch: number;
  replacement?: RuntimeCheckpointReplacement;
  invalidatedRawIndices: number[];
  /** Permission reasons take precedence; all simultaneous causes remain below. */
  resetReason: PriorTranscriptResetReason | null;
  resetReasons: PriorTranscriptResetReason[];
  /** Only authority omissions; excludes system/current-request/deduped rows. */
  omittedCount: number;
  omittedByReason: { scope_changed: number; legacy_scope_unproven: number };
}

/**
 * Correctness path deliberately reads a complete authoritative raw snapshot.
 * A derived cache never replaces raw history, including on corrupt/missing
 * cache, source rewrite, scope change or renderer upgrade.
 */
export async function preparePriorTranscript(
  request: RuntimeKernelRequest,
  rawRecords: readonly NativeRuntimeTurnRecord[],
  authorize?: RuntimeHistoryAuthorizer,
  signal?: AbortSignal | null,
  includeCurrent = false,
): Promise<PreparedPriorTranscript> {
  const scopeHash = promptScopeHash(request);
  const epoch = restorePromptEpoch(rawRecords);
  // A rewritten covered prefix cannot resurrect discarded private envelopes.
  // Persist this quarantine in the next receipt; new reads use new raw ids.
  const invalidated = new Set(epoch.projection?.invalidatedRawIndices ?? []);
  if (epoch.invalid) {
    const covered = Math.max(0, ...rawRecords.map(r => r.projection_control?.replacement?.coverage.throughRawRecord ?? 0));
    // Tool-only dependencies cannot prove that a later reply/control did not
    // quote a covered user envelope. Quarantine the whole pre-recovery view,
    // including its generated tail. New rows appended after recovery are not
    // tainted; user records below still keep their safe explicit-text fallback.
    if (covered > 0) rawRecords.forEach((r, i) => {
      if (r.role !== 'system' || isRuntimePromptControl(r.control)) invalidated.add(i);
    });
  }
  const records: NativeRuntimeTurnRecord[] = [];
  const rawIndices: number[] = [];
  const receipts = new Set<string>();
  const reasons = new Set<PriorTranscriptResetReason>();
  if (epoch.invalid) reasons.add('source_changed');
  const omittedByReason = { scope_changed: 0, legacy_scope_unproven: 0 };
  const replayRecords: NativeRuntimeTurnRecord[] = [], replayRawIndices: number[] = [];
  const omittedRawIndices: number[] = [];
  const sources = rawRecords.flatMap((r, rawIndex) => r.tool ? [{ rawIndex, sourceDigest: promptRecordDigest(r) }] : []);
  const live = sources.length && authorize ? await authorize(sources, signal) : undefined;
  if (sources.length && authorize && (!live || signal?.aborted)) throw new Error('E_RUNTIME_HISTORY_AUTHORIZATION_REQUIRED');
  const allowed = new Set(live?.allowed);
  const rejected = new Set(sources.filter(s => invalidated.has(s.rawIndex) || (live && !allowed.has(s.rawIndex))
    || !visiblePriorRecord(request, rawRecords[s.rawIndex], scopeHash, true)).map(s => s.rawIndex));
  for (let rawIndex = 0; rawIndex < rawRecords.length; rawIndex += 1) {
    const row = rawRecords[rawIndex];
    if (request.serviceExecution && row.request_id !== request.requestId) {
      reasons.add('scope_changed'); omittedByReason.scope_changed++; omittedRawIndices.push(rawIndex);
      continue;
    }
    if (row.projection_control || (!includeCurrent && row.request_id === request.requestId) || (row.role === 'system' && !isRuntimePromptControl(row.control))) continue;
    const valid = validPromptBlock(row, scopeHash, rawIndex);
    const dependencies = valid ? row.prompt_block!.sourceRecordIds : null;
    const deniedDependency = invalidated.has(rawIndex) || (dependencies ? dependencies.some(id => rejected.has(id) || !rawRecords[id]?.tool)
      : row.role !== 'user' && [...rejected].some(id => id < rawIndex));
    const visible = (includeCurrent && row.request_id === request.requestId
      ? row.role === 'user' || row.prompt_scope_hash === scopeHash
      : visiblePriorRecord(request, row, scopeHash));
    if (!visible || rejected.has(rawIndex) || deniedDependency) {
      // User words remain explicit input; discard their stale private envelope.
      if (row.role === 'user') {
        const explicit = { ...row, prompt_block: undefined };
        replayRecords.push(explicit); replayRawIndices.push(rawIndex);
        records.push(explicit); rawIndices.push(rawIndex);
        reasons.add('scope_changed');
        omittedRawIndices.push(rawIndex);
        continue;
      }
      const reason = row.prompt_scope_hash ? 'scope_changed' : 'legacy_scope_unproven';
      omittedByReason[reason] += 1; reasons.add(reason); omittedRawIndices.push(rawIndex);
      continue;
    }
    let projected = row;
    if (row.prompt_block && !valid) {
      projected = { ...row, prompt_block: undefined };
    }
    replayRecords.push(projected); replayRawIndices.push(rawIndex);
    const evidence = row.tool?.result?.correction;
    if (evidence) {
      const key = stablePromptJson([row.tool!.name, evidence.docId, evidence.sourceHash, evidence.state]);
      if (receipts.has(key)) continue;
      receipts.add(key);
    }
    records.push(projected); rawIndices.push(rawIndex);
  }
  const cacheState = await readPriorTranscriptCacheState(request.userId, request.runtimeSessionId);
  if (cacheState.resetReason) reasons.add(cacheState.resetReason);
  let cache = cacheState.cache;
  const previous = cache;
  const receipt = !epoch.invalid && epoch.scopeHash === scopeHash ? epoch.projection : undefined;
  let replacement = !epoch.invalid ? epoch.replacement : undefined;
  if (replacement) {
    const c = replacement.coverage;
    if (c.scopeHash !== scopeHash) { reasons.add('scope_changed'); replacement = undefined; }
    else if (c.rendererVersion !== PROMPT_RENDERER_VERSION) { reasons.add('renderer_changed'); replacement = undefined; }
    else if (c.throughRawRecord > rawRecords.length || c.sourceDigest !== rawPromptSourceDigest(rawRecords.slice(0, c.throughRawRecord))) {
      reasons.add('source_changed'); replacement = undefined;
    } else if (!receipt || stablePromptJson(receipt.omittedRawIndices.filter(i => i < c.throughRawRecord))
      !== stablePromptJson(omittedRawIndices.filter(i => i < c.throughRawRecord))
      || replacement.sourceRecordIds.some(id => rejected.has(id) || !rawRecords[id]?.tool)) {
      reasons.add('scope_changed'); replacement = undefined;
    }
  }
  const coveredByReceipt = (rawIndex: number) => receipt?.rendererVersion === PROMPT_RENDERER_VERSION && rawIndex < receipt.throughRawRecord;
  if (receipt && receipt.rendererVersion !== PROMPT_RENDERER_VERSION) reasons.add('renderer_changed');
  if (replayRecords.some((row, index) => rawRecords[replayRawIndices[index]].prompt_block && !row.prompt_block && !coveredByReceipt(replayRawIndices[index])
    && !previous?.blocks.some(b => b.rawIndex === replayRawIndices[index]
      && b.digest === promptRecordDigest(row)
      && b.text === renderRuntimePromptRecord(row)?.content))) reasons.add('projection_changed');
  const authorityChanged = (!!previous && (previous.scopeHash !== scopeHash
    || stablePromptJson(previous.omittedRawIndices ?? []) !== stablePromptJson(omittedRawIndices.filter(i => i < previous.rawCursor))))
    || (!!receipt && stablePromptJson(receipt.omittedRawIndices) !== stablePromptJson(omittedRawIndices.filter(i => i < receipt.throughRawRecord)));
  if (authorityChanged) reasons.add('scope_changed');
  if (replayRecords.some((_row, i) => !rawRecords[replayRawIndices[i]].prompt_block && !coveredByReceipt(replayRawIndices[i]) && !previous?.blocks.some(b => b.rawIndex === replayRawIndices[i]))) reasons.add('legacy_projection');
  if (cache && cache.scopeHash !== scopeHash) { reasons.add('scope_changed'); cache = null; }
  if (cache && (cache.rawCursor > rawRecords.length
    || cache.sourceDigest !== rawPromptSourceDigest(rawRecords.slice(0, cache.rawCursor)))) {
    reasons.add('source_changed'); cache = null;
  }
  if (cache && (authorityChanged || (cache.replacement && (!replacement || cache.checkpointEpoch !== epoch.epoch
    || stablePromptJson(cache.replacement) !== stablePromptJson(replacement))))) cache = null;
  if (cache) {
    const prefixIndices = replayRawIndices.filter(index => index >= (replacement?.coverage.throughRawRecord ?? 0) && index < cache!.rawCursor);
    if (prefixIndices.length !== cache.blocks.length || cache.blocks.some((block, index) =>
      block.rawIndex !== prefixIndices[index]
      || block.digest !== promptRecordDigest(rawRecords[block.rawIndex])
      || (rawRecords[block.rawIndex].role === 'user'
        && !replayRecords[replayRawIndices.indexOf(block.rawIndex)].prompt_block
        && block.text !== renderRuntimePromptRecord(replayRecords[replayRawIndices.indexOf(block.rawIndex)])?.content)
      || (validPromptBlock(rawRecords[block.rawIndex], scopeHash, block.rawIndex)
        && block.text !== rawRecords[block.rawIndex].prompt_block!.message.content)
      || (rawRecords[block.rawIndex].prompt_block && !validPromptBlock(rawRecords[block.rawIndex], scopeHash, block.rawIndex)
        && block.text !== renderRuntimePromptRecord({ ...rawRecords[block.rawIndex], prompt_block: undefined })?.content))) {
      reasons.add('projection_changed'); cache = null;
    }
  }
  const resetReasons = RESET_REASON_PRIORITY.filter(reason => reasons.has(reason));
  return { userId: request.userId, runtimeSessionId: request.runtimeSessionId, scopeHash,
    checkpointEpoch: epoch.epoch, replacement, invalidatedRawIndices: [...invalidated].sort((a, b) => a - b),
    records, rawIndices, replayRecords, replayRawIndices, omittedRawIndices, authorityChanged, cache, rawCursor: rawRecords.length, sourceDigest: rawPromptSourceDigest(rawRecords),
    resetReason: resetReasons[0] ?? null, resetReasons, omittedByReason,
    omittedCount: omittedByReason.scope_changed + omittedByReason.legacy_scope_unproven };
}

/** Render missing blocks only; matching same-scope blocks stay byte-for-byte. */
export async function freezePriorTranscript(
  prepared: PreparedPriorTranscript,
  render?: (row: NativeRuntimeTurnRecord, index: number, records: readonly NativeRuntimeTurnRecord[]) => string | null,
): Promise<{ renderedRecords: string[]; messages: RuntimePromptMessage[] }> {
  const byRawIndex = new Map(prepared.cache?.blocks.map(block => [block.rawIndex, block]) ?? []);
  const blocks: FrozenPriorBlock[] = [];
  for (let index = 0; index < prepared.replayRecords.length; index += 1) {
    const row = prepared.replayRecords[index];
    const rawIndex = prepared.replayRawIndices[index];
    if (rawIndex < (prepared.replacement?.coverage.throughRawRecord ?? 0)) continue;
    const digest = promptRecordDigest(row);
    const frozen = byRawIndex.get(rawIndex);
    // Invoke the renderer even on hits: callbacks may maintain per-source state
    // (e.g. exact correction input deduplication) needed by later missing blocks.
    const rendered = row.prompt_block?.message.content ?? (row.role === 'user'
      ? renderRuntimePromptRecord(row)?.content ?? null
      : render ? render(row, index, prepared.replayRecords) : renderRuntimePromptRecord(row)?.content ?? null);
    const text = row.prompt_block?.message.content ?? (frozen?.digest === digest ? frozen.text : rendered);
    if (text === null) continue;
    blocks.push({ index: blocks.length, rawIndex, digest, text, textDigest: promptTextDigest(text) });
  }
  const next: FrozenPriorCache = { rendererVersion: PROMPT_RENDERER_VERSION,
    checkpointEpoch: prepared.checkpointEpoch, ...(prepared.replacement ? { coverage: prepared.replacement.coverage, replacement: prepared.replacement } : {}),
    scopeHash: prepared.scopeHash, rawCursor: prepared.rawCursor, sourceDigest: prepared.sourceDigest, blocks, omittedRawIndices: prepared.omittedRawIndices };
  if (stablePromptJson(next) !== stablePromptJson(prepared.cache)) {
    await writePriorTranscriptCache(prepared.userId, prepared.runtimeSessionId, next).catch(() => undefined);
  }
  const messages: RuntimePromptMessage[] = [...(prepared.replacement?.messages ?? []), ...blocks.map(block => ({
    role: prepared.replayRecords[prepared.replayRawIndices.indexOf(block.rawIndex)].role === 'assistant' ? 'assistant' as const : 'user' as const, content: block.text,
  }))];
  return { renderedRecords: messages.map(m => m.content), messages };
}
