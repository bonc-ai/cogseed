/**
 * core-agent-backed implementation of `chatWithModel` / `streamChatWithModel`.
 *
 * Signatures match `main/model/client.ts` (the openclaw client) so feature
 * code (`features/chats`, `features/skills`, `features/agents`,
 * `features/contexts_organizer`) can stay unchanged — the dispatcher in
 * `model/client.ts` routes between the two backends based on
 * `process.env.COGSEED_MODEL_BACKEND`.
 *
 * Compared to the openclaw client, this one is all in-process:
 *   - No subprocess spawn
 *   - No JSON-block output parsing
 *   - No preload/bridge hooks — events come straight from core-agent
 *   - Session = `PersistentSession` file under <WS_ROOT>/<user>/sessions/
 *
 * What stays the same:
 *   - Per-session Mutex + 5-slot global Semaphore (`util/locks`)
 *   - Idle watchdog: no event for `idleTimeout` seconds → abort
 *   - External AbortSignal honored
 *   - Returned event shapes + final reply accumulation
 */

import {
  sessionLock, globalSlots,
  type Releaser,
} from '../../util/locks';
import type { AgentRunTimings, AgentTool } from '#core-agent';
import { createLogger } from '../../logger';
import { logErrorRef, logErrorSummary, logPathRef, maskId } from '../../util/log-redact';

const log = createLogger('model');
import { genConversationId } from '../../storage';
import type { ChatOptions, ChatResolvedRuntime, ChatResult, StreamEvent } from '../client';

import type { ToolDefSnapshot } from './runner';
import { mapCoreAgentEvents } from './event-mapper';
import { getSession as _getCachedSession, captureSessionAccountGuard } from './session-store';
import { app } from 'electron';
import * as fs from 'node:fs';
import * as paths from '../../paths';
import { getCurrentLang } from '../../i18n';
import { bundledRuntimeEnv, bundledRuntimePathEntries } from '../../util/bundled-runtime';
import { validateReasoningEffort } from '../reasoning_effort';

interface NoopRecorder {
  record(event: unknown): void;
  setActiveCandidate(info: unknown): void;
  finish(output: unknown): void;
}

function startRecording(_input: unknown): NoopRecorder {
  return {
    record() {},
    setActiveCandidate() {},
    finish() {},
  };
}

export function createResolvedRuntimePublisher(
  callback?: (runtime: ChatResolvedRuntime) => void,
): {
  setToolNames(names: readonly string[]): void;
  publish(runtime: Omit<ChatResolvedRuntime, 'toolNames'>): void;
} {
  let toolNames: string[] = [];
  return {
    setToolNames(names) {
      toolNames = [...new Set(names.filter(Boolean))];
    },
    publish(runtime) {
      if (!callback) return;
      try {
        callback({ ...runtime, toolNames: [...toolNames] });
      } catch (error) {
        log.warn('resolved runtime callback failed', { error: logErrorSummary(error) });
      }
    },
  };
}

export async function* stopStreamOnAbort<T>(
  events: AsyncIterable<T>,
  signal: AbortSignal,
  label = 'stream',
): AsyncGenerator<T, void, unknown> {
  const iterator = events[Symbol.asyncIterator]();
  const aborted = Symbol('aborted');
  let abortListener: (() => void) | null = null;
  const abortPromise = new Promise<typeof aborted>((resolve) => {
    abortListener = () => resolve(aborted);
    if (signal.aborted) resolve(aborted);
    else signal.addEventListener('abort', abortListener, { once: true });
  });

  let completed = false;
  try {
    while (true) {
      const next = iterator.next();
      const result = await Promise.race([next, abortPromise]);
      if (result === aborted) {
        const ret = iterator.return?.();
        if (ret) {
          void Promise.resolve(ret).catch((err) => {
            // Expected cleanup failures: the stream already ended, the abort
            // signal was already active, or the underlying iterator rejects
            // with AbortError when closed. Only unexpected failures while the
            // stream is still active are worth a warning.
            const expected = completed || (err as Error)?.name === 'AbortError';
            if (!expected) {
              log.warn('abortable stream return failed', { label, error: logErrorSummary(err) });
            }
          });
        }
        return;
      }
      if (result.done) {
        completed = true;
        return;
      }
      yield result.value;
    }
  } finally {
    if (abortListener) signal.removeEventListener('abort', abortListener);
  }
}

/**
 * Env vars injected into the sandbox child process so skill scripts can
 * run under Electron-as-Node:
 *   - `COGSEED_NODE` = Electron binary path (runs as stock Node because of
 *     `ELECTRON_RUN_AS_NODE=1` in the child env)
 *   - `COGSEED_PC_DIR` = PC root, rewritten to `app.asar.unpacked` in
 *     packaged mode so `bin/run-skill.cjs` + tsx + skills resolve on real disk
 *   - `COGSEED_WORKSPACE_ROOT` = canonical data root so `run-skill.cjs` can
 *     find installed per-user skills under `<uid>/local/marketplace/skills`
 *   - `COGSEED_PYTHON` / `COGSEED_UV` / `COGSEED_BUNDLED_NODE` = optional bundled
 *     runtimes under resources/runtime. `COGSEED_NODE` intentionally remains
 *     Electron-as-Node for CogSeed internal scripts; package CLIs use bundled
 *     Node via PATH / `COGSEED_BUNDLED_NODE`.
 *   - `COGSEED_VENV_ROOT` = shared machine-local dependency env root under
 *     data/venv, plus uv/pip/npm cache dirs there so package installs survive
 *     app updates and are reused across CogSeed accounts on this device
 *   - `ELECTRON_RUN_AS_NODE` = makes the Electron binary boot as Node
 *
 * Injected via `AgentRunParams.sandboxEnv` → `ToolContext.state.sandboxEnv`
 * → `SandboxExecutor.config.env`, so the env only reaches the bash-tool
 * child process. Never set on the host `process.env`: that would leak to
 * Electron's own GPU/renderer/utility helpers and crash the app at boot.
 */
let _skillSandboxEnvStatic: Record<string, string> | null = null;
function buildSkillSandboxEnvStatic(): Record<string, string> {
  if (_skillSandboxEnvStatic) return _skillSandboxEnvStatic;
  // `app` is undefined when running under vitest (no Electron runtime). Treat
  // missing/!isPackaged the same — dev layout has everything on real disk.
  const isPackaged = !!app && app.isPackaged;
  const pcDir = isPackaged
    ? paths.PC_ROOT.replace(/\bapp\.asar\b/, 'app.asar.unpacked')
    : paths.PC_ROOT;
  _skillSandboxEnvStatic = {
    COGSEED_NODE: process.execPath,
    COGSEED_PC_DIR: pcDir,
    COGSEED_WORKSPACE_ROOT: paths.WS_ROOT,
    ELECTRON_RUN_AS_NODE: '1',
  };
  return _skillSandboxEnvStatic;
}

/**
 * Per-turn sandbox env = cached static part + uid-derived dynamic part
 * (never cached module-level — CLAUDE.md §4):
 *   - `COGSEED_UID` = the turn's user id, so `bin/cogseed-pkg.cjs` (and other
 *     bash-driven CLIs) resolve the right per-user data tree without
 *     parsing users.json.
 *   - `COGSEED_AGENT_ID` = the current acting agent id, so `bin/run-skill.cjs`
 *     can resolve agent-private installed skills from the per-user data tree.
   *   - `COGSEED_PATH_PREPEND` = bundled runtime bins plus enabled external
   *     package CLI dirs (`.bin`, package-local bin fallbacks) when present.
   *     Composed into PATH by the sandbox executor (see core-agent
   *     sandbox/executor.ts) so the augmented brew/system PATH is preserved.
 */
function safeAgentEnvId(agentId?: string): string {
  const text = String(agentId || '').trim();
  if (!text || text === '.' || text === '..') return '';
  if (text.includes('/') || text.includes('\\') || text.includes('\0') || text.includes('..')) return '';
  return text;
}

export function buildSkillSandboxEnv(userId?: string, agentId?: string): Record<string, string> {
  const env = { ...buildSkillSandboxEnvStatic(), ...bundledRuntimeEnv() };
  env.COGSEED_UI_LANG = getCurrentLang();
  env.COGSEED_VENV_ROOT = paths.VENV_ROOT;
  env.COGSEED_PYTHON_VENV_ROOT = paths.PYTHON_VENV_ROOT;
  env.UV_CACHE_DIR = paths.PYTHON_VENV_UV_CACHE_DIR;
  env.PIP_CACHE_DIR = paths.PYTHON_VENV_PIP_CACHE_DIR;
  env.NPM_CONFIG_CACHE = paths.NODE_NPM_CACHE_DIR;
  env.NPM_CONFIG_PREFIX = paths.NODE_NPM_PREFIX_DIR;
  env.NPM_CONFIG_FUND = 'false';
  env.NPM_CONFIG_AUDIT = 'false';
  env.NPM_CONFIG_UPDATE_NOTIFIER = 'false';
  const pathEntries = bundledRuntimePathEntries();
  try {
    if (fs.statSync(paths.NODE_NPM_GLOBAL_BIN_DIR).isDirectory()) {
      pathEntries.push(paths.NODE_NPM_GLOBAL_BIN_DIR);
    }
  } catch { /* npm global shims are created on demand */ }
  try {
    if (fs.statSync(paths.PYTHON_VENV_BIN_DIR).isDirectory()) {
      pathEntries.push(paths.PYTHON_VENV_BIN_DIR);
    }
  } catch { /* shared venv shims are created on demand */ }
  if (userId) {
    env.COGSEED_UID = userId;
    const safeAgentId = safeAgentEnvId(agentId);
    if (safeAgentId) env.COGSEED_AGENT_ID = safeAgentId;
    try {
      // Lazy require keeps module-load order safe (client.ts loads before
      // some features in boot paths) and avoids a static feature import in
      // the model layer beyond what's already here.
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      const pkgs = require('../../features/packages') as typeof import('../../features/packages');
      if (typeof pkgs.packagePathEntriesIfActive === 'function') {
        pathEntries.push(...pkgs.packagePathEntriesIfActive(userId));
      } else {
        const binDir = pkgs.packagesBinDirIfActive(userId);
        if (binDir) pathEntries.push(binDir);
      }
    } catch { /* packages feature unavailable → no shim PATH this turn */ }
  }
  if (pathEntries.length) {
    env.COGSEED_PATH_PREPEND = pathEntries.join(process.platform === 'win32' ? ';' : ':');
  }
  return env;
}

type ActiveSessionAbort = {
  abort: () => void;
};

const activeSessionAborts = new Map<string, Set<ActiveSessionAbort>>();

function addActiveSessionAbort(sessionId: string, entry: ActiveSessionAbort): void {
  let set = activeSessionAborts.get(sessionId);
  if (!set) {
    set = new Set();
    activeSessionAborts.set(sessionId, set);
  }
  set.add(entry);
}

function removeActiveSessionAbort(sessionId: string, entry: ActiveSessionAbort): void {
  const set = activeSessionAborts.get(sessionId);
  if (!set) return;
  set.delete(entry);
  if (set.size === 0) activeSessionAborts.delete(sessionId);
}

export function hasActiveSession(sessionId: string): boolean {
  return (activeSessionAborts.get(sessionId)?.size || 0) > 0;
}

export function abortActiveSession(sessionId: string): number {
  const set = activeSessionAborts.get(sessionId);
  if (!set || set.size === 0) return 0;
  let count = 0;
  for (const entry of Array.from(set)) {
    try {
      entry.abort();
      count += 1;
    } catch { /* already aborted */ }
  }
  return count;
}

export function abortActiveSessionsForConversation(cid: string): number {
  if (!cid) return 0;
  let count = 0;
  const commanderSession = `gconv-${cid}`;
  const memberPrefix = `gmember-${cid}-`;
  // Anonymous in-process `run_worker` sub-runs stream on `gworker-<cid>-<id>`
  // sessions (see state.ts::buildGworkerSessionId). They are NOT in
  // state.workers, so the bus's state.workers abort loop never touches them;
  // this by-cid fallback is the safety net for exactly that — include the
  // worker prefix so a Stop also kills any in-flight anonymous worker call.
  const workerPrefix = `gworker-${cid}-`;
  for (const sessionId of Array.from(activeSessionAborts.keys())) {
    if (sessionId === commanderSession || sessionId.startsWith(memberPrefix) || sessionId.startsWith(workerPrefix)) {
      count += abortActiveSession(sessionId);
    }
  }
  return count;
}

type SafeUsage = {
  /** Complete prompt input including caches; absent means unknown. */
  totalInputTokens?: number;
  requestedModel?: string;
  /** Last-call observation only; does not describe every call in the turn. */
  reportedModel?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  /** 最后一次调用的 prompt 侧用量（2026-09-11）：当前上下文占用的权威
   *  口径；上方字段为整轮累加（消耗口径）。 */
  lastCallUsage?: {
    totalInputTokens?: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
};

export type LiveRunTimingPhase = 'provider' | 'tool' | 'compaction' | 'retry_wait' | 'other';

export type LiveRunTimingState = {
  phase: LiveRunTimingPhase;
  phaseStartedAtMs: number;
  providerMs: number;
  toolMs: number;
  compactionMs: number;
  retryWaitMs: number;
  otherMs: number;
};

function liveTimingKey(phase: LiveRunTimingPhase): keyof AgentRunTimings {
  if (phase === 'provider') return 'providerMs';
  if (phase === 'tool') return 'toolMs';
  if (phase === 'compaction') return 'compactionMs';
  if (phase === 'retry_wait') return 'retryWaitMs';
  return 'otherMs';
}

export function createLiveRunTimings(startedAtMs = Date.now()): LiveRunTimingState {
  return {
    phase: 'other',
    phaseStartedAtMs: startedAtMs,
    providerMs: 0,
    toolMs: 0,
    compactionMs: 0,
    retryWaitMs: 0,
    otherMs: 0,
  };
}

export function transitionLiveRunTimings(
  state: LiveRunTimingState,
  phase: LiveRunTimingPhase,
  nowMs = Date.now(),
): void {
  const elapsed = Math.max(0, nowMs - state.phaseStartedAtMs);
  const key = liveTimingKey(state.phase);
  state[key] += elapsed;
  state.phase = phase;
  state.phaseStartedAtMs = nowMs;
}

export function snapshotLiveRunTimings(
  state: LiveRunTimingState,
  nowMs = Date.now(),
): AgentRunTimings {
  const snapshot: AgentRunTimings = {
    providerMs: state.providerMs,
    toolMs: state.toolMs,
    compactionMs: state.compactionMs,
    retryWaitMs: state.retryWaitMs,
    otherMs: state.otherMs,
  };
  snapshot[liveTimingKey(state.phase)] += Math.max(0, nowMs - state.phaseStartedAtMs);
  return snapshot;
}

function liveRunFailurePhase(phase: LiveRunTimingPhase): StreamEvent['failurePhase'] {
  if (phase === 'tool') return 'tool';
  if (phase === 'compaction') return 'compaction';
  if (phase === 'other') return 'preflight';
  return 'provider_wait';
}

type ToolRunLogCounter = {
  starts: number;
  progress: number;
  ends: number;
  errors: number;
};

type ToolTimelineLogEntry = {
  seq: number;
  elapsedMs: number;
  tool: string;
  phase: 'start' | 'progress' | 'end';
  call_id?: string;
  is_error?: boolean;
  result_chars?: number;
};

type RunTimelineLogEntry = {
  seq: number;
  elapsedMs: number;
  event: string;
  detail?: string;
};

export interface ModelRunLogDiagnostics {
  startedAtMs: number;
  rawEventCount: number;
  streamEventCount: number;
  textDeltaEvents: number;
  textDeltaChars: number;
  clientDeltaEvents: number;
  clientDeltaChars: number;
  progressEvents: number;
  eventPayloads: number;
  finalEvents: number;
  errorEvents: number;
  retryCount: number;
  compactionCount: number;
  compactionAttemptCount: number;
  compactionFailureCount: number;
  toolDeltaCount: number;
  toolStarts: number;
  toolProgress: number;
  toolEnds: number;
  toolErrors: number;
  firstRawEventMs?: number;
  firstClientEventMs?: number;
  firstTextDeltaMs?: number;
  firstToolMs?: number;
  doneRawEventMs?: number;
  providerDurationMs?: number;
  provider?: string;
  model?: string;
  stopReason?: string;
  errorKind?: string;
  usage?: SafeUsage;
  resultTextChars?: number;
  resultContentBlocks?: number;
  toolLoops?: number;
  skillsLoadedCount?: number;
  transientToolErrors?: number;
  permanentToolErrors?: number;
  lastCompactionTokensBefore?: number;
  lastCompactionTokensAfter?: number;
  retryKinds: Record<string, number>;
  toolCounts: Record<string, ToolRunLogCounter>;
  toolTimeline: ToolTimelineLogEntry[];
  toolTimelineTruncated: number;
  runTimeline: RunTimelineLogEntry[];
  runTimelineTruncated: number;
  rawTextTimelineRecorded: boolean;
  clientDeltaTimelineRecorded: boolean;
  seenToolDeltaIds: Record<string, boolean>;
}

function sessionKindForLog(sessionId: string | undefined): string {
  const raw = String(sessionId || '');
  const idx = raw.indexOf('-');
  return idx > 0 ? raw.slice(0, idx) : (raw ? 'unknown' : '');
}

function finiteNumber(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

// Usage is a presence contract: null and numeric strings must not become zero.
function usageNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function safeUsageForLog(usage: unknown): SafeUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const u = usage as Record<string, unknown>;
  const out: SafeUsage = {};
  const inputTokens = usageNumber(u.inputTokens);
  const outputTokens = usageNumber(u.outputTokens);
  const cacheReadTokens = usageNumber(u.cacheReadTokens);
  const cacheWriteTokens = usageNumber(u.cacheWriteTokens);
  const totalTokens = usageNumber(u.totalTokens);
  const totalInputTokens = usageNumber(u.totalInputTokens);
  if (totalInputTokens !== undefined) out.totalInputTokens = totalInputTokens;
  for (const key of ['requestedModel', 'reportedModel'] as const) {
    const value = u[key];
    if (typeof value === 'string' && /^[A-Za-z0-9._:/@+\-]{1,160}$/.test(value)) out[key] = value;
  }
  if (inputTokens !== undefined) out.inputTokens = inputTokens;
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  if (cacheReadTokens !== undefined) out.cacheReadTokens = cacheReadTokens;
  if (cacheWriteTokens !== undefined) out.cacheWriteTokens = cacheWriteTokens;
  if (totalTokens !== undefined) out.totalTokens = totalTokens;
  const nestedRaw = u.lastCallUsage;
  if (nestedRaw && typeof nestedRaw === 'object' && !Array.isArray(nestedRaw)) {
    const n = nestedRaw as Record<string, unknown>;
    const nested: NonNullable<SafeUsage['lastCallUsage']> = {};
    const ni = usageNumber(n.inputTokens);
    const no = usageNumber(n.outputTokens);
    const ncr = usageNumber(n.cacheReadTokens);
    const ncw = usageNumber(n.cacheWriteTokens);
    const nt = usageNumber(n.totalInputTokens);
    if (nt !== undefined) nested.totalInputTokens = nt;
    if (ni !== undefined) nested.inputTokens = ni;
    if (no !== undefined) nested.outputTokens = no;
    if (ncr !== undefined) nested.cacheReadTokens = ncr;
    if (ncw !== undefined) nested.cacheWriteTokens = ncw;
    if (Object.keys(nested).length) out.lastCallUsage = nested;
  }
  return Object.keys(out).length ? out : undefined;
}

export function createModelRunLogDiagnostics(nowMs = Date.now()): ModelRunLogDiagnostics {
  return {
    startedAtMs: nowMs,
    rawEventCount: 0,
    streamEventCount: 0,
    textDeltaEvents: 0,
    textDeltaChars: 0,
    clientDeltaEvents: 0,
    clientDeltaChars: 0,
    progressEvents: 0,
    eventPayloads: 0,
    finalEvents: 0,
    errorEvents: 0,
    retryCount: 0,
    compactionCount: 0,
    compactionAttemptCount: 0,
    compactionFailureCount: 0,
    toolDeltaCount: 0,
    toolStarts: 0,
    toolProgress: 0,
    toolEnds: 0,
    toolErrors: 0,
    retryKinds: {},
    toolCounts: {},
    toolTimeline: [],
    toolTimelineTruncated: 0,
    runTimeline: [],
    runTimelineTruncated: 0,
    rawTextTimelineRecorded: false,
    clientDeltaTimelineRecorded: false,
    seenToolDeltaIds: {},
  };
}

function noteElapsedOnce(target: ModelRunLogDiagnostics, key: keyof ModelRunLogDiagnostics, nowMs: number): void {
  if (target[key] !== undefined) return;
  (target as unknown as Record<string, unknown>)[key as string] = Math.max(0, nowMs - target.startedAtMs);
}

function toolCounter(stats: ModelRunLogDiagnostics, rawName: unknown): ToolRunLogCounter {
  const name = String(rawName || 'unknown').slice(0, 80) || 'unknown';
  if (!stats.toolCounts[name]) {
    stats.toolCounts[name] = { starts: 0, progress: 0, ends: 0, errors: 0 };
  }
  return stats.toolCounts[name];
}

/** A turn that takes longer than this before its first stream event is worth a
 *  warn: it separates "endpoint/network stall before the response" from "slow
 *  stream mid-turn" (N-05). Not a timeout — the provider SDK still owns that. */
const FIRST_BYTE_SLOW_MS = 30_000;

const MAX_TOOL_TIMELINE_LOG_ENTRIES = 80;
const MAX_RUN_TIMELINE_LOG_ENTRIES = 120;

function safeToolNameForLog(rawName: unknown): string {
  return String(rawName || 'unknown').slice(0, 80) || 'unknown';
}

function noteToolTimelineForLog(
  stats: ModelRunLogDiagnostics,
  ev: Record<string, unknown>,
  phase: ToolTimelineLogEntry['phase'],
  nowMs: number,
): void {
  if (stats.toolTimeline.length >= MAX_TOOL_TIMELINE_LOG_ENTRIES) {
    stats.toolTimelineTruncated += 1;
    return;
  }
  const entry: ToolTimelineLogEntry = {
    seq: stats.toolTimeline.length + stats.toolTimelineTruncated + 1,
    elapsedMs: Math.max(0, nowMs - stats.startedAtMs),
    tool: safeToolNameForLog(ev.name),
    phase,
  };
  const rawId = ev.id;
  if (rawId !== undefined && rawId !== null && String(rawId)) entry.call_id = maskId(rawId);
  if (phase === 'end') {
    if (ev.isError !== undefined) entry.is_error = !!ev.isError;
    if (typeof ev.result === 'string') entry.result_chars = ev.result.length;
  }
  stats.toolTimeline.push(entry);
}

function noteRunTimelineForLog(
  stats: ModelRunLogDiagnostics,
  event: string,
  nowMs: number,
  detail?: string,
): void {
  if (stats.runTimeline.length >= MAX_RUN_TIMELINE_LOG_ENTRIES) {
    stats.runTimelineTruncated += 1;
    return;
  }
  stats.runTimeline.push({
    seq: stats.runTimeline.length + stats.runTimelineTruncated + 1,
    elapsedMs: Math.max(0, nowMs - stats.startedAtMs),
    event,
    ...(detail ? { detail } : {}),
  });
}

function formatRunTimelineEntryForLog(entry: RunTimelineLogEntry): string {
  return [
    `#${entry.seq}`,
    `+${entry.elapsedMs}ms`,
    entry.event,
    entry.detail,
  ].filter(Boolean).join(' ');
}

function formatToolTimelineEntryForLog(entry: ToolTimelineLogEntry): string {
  const parts = [
    `#${entry.seq}`,
    `+${entry.elapsedMs}ms`,
    entry.tool,
    entry.phase,
  ];
  if (entry.call_id) parts.push(`call=${entry.call_id}`);
  if (entry.is_error !== undefined) parts.push(`error=${entry.is_error ? 'true' : 'false'}`);
  if (entry.result_chars !== undefined) parts.push(`result_chars=${entry.result_chars}`);
  return parts.join(' ');
}

function retryKindForLog(rawReason: unknown): string {
  const reason = String(rawReason || '').toLowerCase();
  if (!reason) return 'unknown';
  if (reason.includes('rate') || reason.includes('429')) return 'rate_limit';
  if (reason.includes('timeout') || reason.includes('timed out') || reason.includes('etimedout')) return 'timeout';
  if (reason.includes('abort')) return 'aborted';
  if (reason.includes('network') || reason.includes('fetch') || reason.includes('econn') || reason.includes('socket')) return 'network';
  if (reason.includes('auth') || reason.includes('unauthorized') || reason.includes('forbidden') || reason.includes('401') || reason.includes('403')) return 'auth';
  if (reason.includes('context')) return 'context';
  if (reason.includes('overload') || reason.includes('busy') || reason.includes('503') || reason.includes('502')) return 'overloaded';
  return 'provider';
}

export function recordModelRawEventForLog(stats: ModelRunLogDiagnostics, ev: unknown, nowMs = Date.now()): void {
  if (!stats || !ev || typeof ev !== 'object') return;
  stats.rawEventCount += 1;
  noteElapsedOnce(stats, 'firstRawEventMs', nowMs);
  const e = ev as Record<string, unknown>;
  switch (e.type) {
    case 'text_delta': {
      stats.textDeltaEvents += 1;
      stats.textDeltaChars += typeof e.text === 'string' ? e.text.length : 0;
      noteElapsedOnce(stats, 'firstTextDeltaMs', nowMs);
      if (!stats.rawTextTimelineRecorded) {
        stats.rawTextTimelineRecorded = true;
        noteRunTimelineForLog(stats, 'raw_text_delta', nowMs, `chars=${typeof e.text === 'string' ? e.text.length : 0}`);
      }
      break;
    }
    case 'tool_delta': {
      stats.toolDeltaCount += 1;
      const rawId = String(e.id || '');
      const key = rawId || `unknown-${stats.toolDeltaCount}`;
      if (!stats.seenToolDeltaIds[key]) {
        stats.seenToolDeltaIds[key] = true;
        const inputBytes = finiteNumber(e.inputBytes);
        noteRunTimelineForLog(
          stats,
          'tool_input_delta',
          nowMs,
          [
            `tool=${safeToolNameForLog(e.name)}`,
            rawId ? `call=${maskId(rawId)}` : '',
            inputBytes !== undefined ? `input_bytes=${inputBytes}` : '',
          ].filter(Boolean).join(' '),
        );
      }
      break;
    }
    case 'tool_start': {
      stats.toolStarts += 1;
      toolCounter(stats, e.name).starts += 1;
      noteToolTimelineForLog(stats, e, 'start', nowMs);
      noteRunTimelineForLog(stats, 'tool_start', nowMs, `tool=${safeToolNameForLog(e.name)} call=${maskId(e.id)}`);
      noteElapsedOnce(stats, 'firstToolMs', nowMs);
      break;
    }
    case 'tool_progress': {
      stats.toolProgress += 1;
      toolCounter(stats, e.name).progress += 1;
      noteToolTimelineForLog(stats, e, 'progress', nowMs);
      noteRunTimelineForLog(stats, 'tool_progress', nowMs, `tool=${safeToolNameForLog(e.name)} call=${maskId(e.id)}`);
      break;
    }
    case 'tool_end': {
      stats.toolEnds += 1;
      const c = toolCounter(stats, e.name);
      c.ends += 1;
      if (e.isError && e.errorSeverity !== 'recoverable') {
        stats.toolErrors += 1;
        c.errors += 1;
      }
      noteToolTimelineForLog(stats, e, 'end', nowMs);
      noteRunTimelineForLog(
        stats,
        'tool_end',
        nowMs,
        `tool=${safeToolNameForLog(e.name)} call=${maskId(e.id)} error=${e.isError ? 'true' : 'false'}${e.errorSeverity ? ` severity=${e.errorSeverity}` : ''}`,
      );
      break;
    }
    case 'retry': {
      stats.retryCount += 1;
      const kind = retryKindForLog(e.reason);
      stats.retryKinds[kind] = (stats.retryKinds[kind] || 0) + 1;
      const attempt = finiteNumber(e.attempt);
      noteRunTimelineForLog(stats, 'retry', nowMs, `kind=${kind}${attempt !== undefined ? ` attempt=${attempt}` : ''}`);
      break;
    }
    case 'compaction': {
      stats.compactionCount += 1;
      stats.lastCompactionTokensBefore = finiteNumber(e.tokensBefore) ?? stats.lastCompactionTokensBefore;
      stats.lastCompactionTokensAfter = finiteNumber(e.tokensAfter) ?? stats.lastCompactionTokensAfter;
      noteRunTimelineForLog(
        stats,
        'compaction',
        nowMs,
        [
          stats.lastCompactionTokensBefore !== undefined ? `before=${stats.lastCompactionTokensBefore}` : '',
          stats.lastCompactionTokensAfter !== undefined ? `after=${stats.lastCompactionTokensAfter}` : '',
        ].filter(Boolean).join(' '),
      );
      break;
    }
    case 'context_status': {
      const phase = typeof e.phase === 'string' ? e.phase : '';
      if (phase.endsWith('_start')) stats.compactionAttemptCount += 1;
      if (phase.endsWith('_failed')) stats.compactionFailureCount += 1;
      noteRunTimelineForLog(
        stats,
        'context_status',
        nowMs,
        [phase, e.data && typeof e.data === 'object'
          ? String((e.data as Record<string, unknown>).disabledReason || '')
          : ''].filter(Boolean).join(' '),
      );
      break;
    }
    case 'done': {
      noteElapsedOnce(stats, 'doneRawEventMs', nowMs);
      const result = e.result as { meta?: Record<string, unknown> } | undefined;
      const meta = result?.meta || {};
      // meta.lastCallUsage（2026-09-11）平级挂在 meta 上，先并入 usage 再
      // 走白名单过滤，否则占用口径字段会在这一站被剥掉。
      stats.usage = safeUsageForLog(
        {
          ...(meta.usage && typeof meta.usage === 'object' ? meta.usage : {}),
          ...(meta.lastCallUsage ? { lastCallUsage: meta.lastCallUsage } : {}),
          ...(meta.model !== undefined ? { requestedModel: meta.model } : {}),
          ...(meta.reportedModel !== undefined ? { reportedModel: meta.reportedModel } : {}),
        },
      ) || stats.usage;
      stats.providerDurationMs = finiteNumber(meta.durationMs) ?? stats.providerDurationMs;
      stats.provider = typeof meta.provider === 'string' ? meta.provider : stats.provider;
      stats.model = typeof meta.model === 'string' ? meta.model : stats.model;
      stats.stopReason = typeof meta.stopReason === 'string' ? meta.stopReason : stats.stopReason;
      stats.toolLoops = finiteNumber(meta.toolLoops) ?? stats.toolLoops;
      stats.skillsLoadedCount = Array.isArray(meta.skillsLoaded) ? meta.skillsLoaded.length : stats.skillsLoadedCount;
      stats.transientToolErrors = finiteNumber(meta.transientToolErrors) ?? stats.transientToolErrors;
      stats.permanentToolErrors = finiteNumber(meta.permanentToolErrors) ?? stats.permanentToolErrors;
      stats.resultTextChars = typeof (e.result as { text?: unknown } | undefined)?.text === 'string'
        ? ((e.result as { text: string }).text.length)
        : stats.resultTextChars;
      stats.resultContentBlocks = Array.isArray((e.result as { content?: unknown } | undefined)?.content)
        ? ((e.result as { content: unknown[] }).content.length)
        : stats.resultContentBlocks;
      const err = meta.error as Record<string, unknown> | undefined;
      stats.errorKind = typeof err?.kind === 'string' ? err.kind : stats.errorKind;
      noteRunTimelineForLog(
        stats,
        'raw_done',
        nowMs,
        [
          stats.stopReason ? `stop=${stats.stopReason}` : '',
          stats.resultTextChars !== undefined ? `text_chars=${stats.resultTextChars}` : '',
          stats.errorKind ? `error_kind=${stats.errorKind}` : '',
        ].filter(Boolean).join(' '),
      );
      break;
    }
    default:
      break;
  }
}

export function recordModelStreamEventForLog(stats: ModelRunLogDiagnostics, ev: StreamEvent, nowMs = Date.now()): void {
  if (!stats || !ev) return;
  stats.streamEventCount += 1;
  noteElapsedOnce(stats, 'firstClientEventMs', nowMs);
  switch (ev.type) {
    case 'delta':
      stats.clientDeltaEvents += 1;
      stats.clientDeltaChars += typeof ev.text === 'string' ? ev.text.length : 0;
      if (!stats.clientDeltaTimelineRecorded) {
        stats.clientDeltaTimelineRecorded = true;
        noteRunTimelineForLog(stats, 'client_delta', nowMs, `chars=${typeof ev.text === 'string' ? ev.text.length : 0}`);
      }
      break;
    case 'progress':
      stats.progressEvents += 1;
      break;
    case 'event':
      stats.eventPayloads += 1;
      break;
    case 'final':
      stats.finalEvents += 1;
      noteRunTimelineForLog(stats, 'client_final', nowMs, `chars=${typeof ev.text === 'string' ? ev.text.length : 0}`);
      break;
    case 'error':
      stats.errorEvents += 1;
      noteRunTimelineForLog(stats, 'client_error', nowMs, `chars=${typeof ev.text === 'string' ? ev.text.length : 0} aborted=${ev.aborted ? 'true' : 'false'}`);
      break;
    case 'done':
      noteRunTimelineForLog(stats, 'client_done', nowMs);
      break;
    default:
      break;
  }
}

export function summarizeModelRunForLog(stats: ModelRunLogDiagnostics, nowMs = Date.now()): Record<string, unknown> {
  const toolNames = Object.keys(stats.toolCounts).sort();
  return {
    durationMs: Math.max(0, nowMs - stats.startedAtMs),
    rawEventCount: stats.rawEventCount,
    streamEventCount: stats.streamEventCount,
    textDeltaEvents: stats.textDeltaEvents,
    textDeltaChars: stats.textDeltaChars,
    clientDeltaEvents: stats.clientDeltaEvents,
    clientDeltaChars: stats.clientDeltaChars,
    progressEvents: stats.progressEvents,
    eventPayloads: stats.eventPayloads,
    finalEvents: stats.finalEvents,
    errorEvents: stats.errorEvents,
    retryCount: stats.retryCount,
    compactionCount: stats.compactionCount,
    compactionAttemptCount: stats.compactionAttemptCount,
    compactionFailureCount: stats.compactionFailureCount,
    toolDeltaCount: stats.toolDeltaCount,
    toolStarts: stats.toolStarts,
    toolProgress: stats.toolProgress,
    toolEnds: stats.toolEnds,
    toolErrors: stats.toolErrors,
    toolNames,
    toolCounts: stats.toolCounts,
    toolTimeline: stats.toolTimeline.map(formatToolTimelineEntryForLog),
    toolTimelineTruncated: stats.toolTimelineTruncated,
    firstRawEventMs: stats.firstRawEventMs,
    firstClientEventMs: stats.firstClientEventMs,
    firstTextDeltaMs: stats.firstTextDeltaMs,
    firstToolMs: stats.firstToolMs,
    doneRawEventMs: stats.doneRawEventMs,
    providerDurationMs: stats.providerDurationMs,
    provider: stats.provider,
    model: stats.model,
    stopReason: stats.stopReason,
    errorKind: stats.errorKind,
    usage: stats.usage,
    resultTextChars: stats.resultTextChars,
    resultContentBlocks: stats.resultContentBlocks,
    toolLoops: stats.toolLoops,
    skillsLoadedCount: stats.skillsLoadedCount,
    transientToolErrors: stats.transientToolErrors,
    permanentToolErrors: stats.permanentToolErrors,
    lastCompactionTokensBefore: stats.lastCompactionTokensBefore,
    lastCompactionTokensAfter: stats.lastCompactionTokensAfter,
    retryKinds: stats.retryKinds,
    runTimeline: stats.runTimeline.map(formatRunTimelineEntryForLog),
    runTimelineTruncated: stats.runTimelineTruncated,
  };
}

function providerCategoryForTelemetry(providerId?: string): string {
  const text = String(providerId || '').toLowerCase();
  if (!text) return 'unknown';
  const patterns: Array<[string, RegExp]> = [
    ['openai', /\b(openai|chatgpt|gpt)\b/],
    ['anthropic', /\b(anthropic|claude)\b/],
    ['google', /\b(google|gemini|vertex)\b/],
    ['xai', /\b(xai|grok)\b/],
    ['deepseek', /\bdeepseek\b/],
    ['qwen', /\b(qwen|dashscope|aliyun)\b/],
    ['doubao', /\b(doubao|volc|bytedance)\b/],
    ['moonshot', /\b(moonshot|kimi)\b/],
    ['zhipu', /\b(zhipu|glm)\b/],
    ['minimax', /\bminimax\b/],
    ['mistral', /\bmistral\b/],
    ['openrouter', /\bopenrouter\b/],
    ['azure', /\bazure\b/],
    ['bedrock', /\bbedrock\b/],
    ['ollama', /\bollama\b/],
    ['lmstudio', /\b(lmstudio|lm-studio)\b/],
    ['siliconflow', /\bsiliconflow\b/],
  ];
  for (const [category, pattern] of patterns) {
    if (pattern.test(text)) return category;
  }
  return 'custom';
}

function modelFamilyForTelemetry(modelId?: string, providerId?: string): string {
  const text = `${String(providerId || '')} ${String(modelId || '')}`.toLowerCase();
  if (!String(modelId || '').trim() && !String(providerId || '').trim()) return 'unknown';
  const patterns: Array<[string, RegExp]> = [
    ['gpt', /\b(gpt|o[1-9]|chatgpt)\b/],
    ['claude', /\bclaude\b/],
    ['gemini', /\bgemini\b/],
    ['grok', /\bgrok\b/],
    ['deepseek', /\bdeepseek\b/],
    ['qwen', /\bqwen\b/],
    ['doubao', /\bdoubao\b/],
    ['kimi', /\b(kimi|moonshot)\b/],
    ['glm', /\b(glm|zhipu)\b/],
    ['minimax', /\bminimax\b/],
    ['mistral', /\bmistral\b/],
    ['llama', /\b(llama|llm)\b/],
  ];
  for (const [family, pattern] of patterns) {
    if (pattern.test(text)) return family;
  }
  return 'other';
}

function toolCountBucketForTelemetry(count: number): string {
  const n = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
  if (n === 0) return '0';
  if (n <= 5) return '1-5';
  if (n <= 20) return '6-20';
  if (n <= 50) return '21-50';
  return '51+';
}

function agentRunResultEventForTelemetry(input: {
  status: 'completed' | 'aborted' | 'idle_timeout' | 'error' | 'empty';
  durationMs: number;
  providerId?: string;
  modelId?: string;
  toolCount: number;
  nested: boolean;
  idleWindowSec?: number;
  idleTimeoutSec?: number;
  streamIdleTimeoutSec?: number;
  timings?: AgentRunTimings;
  failureCode?: string;
  failureKind?: StreamEvent['failureKind'];
  failurePhase?: StreamEvent['failurePhase'];
  /** Terminal usage totals for this run (SafeUsage — provider-reported
   *  numbers only). Consumed by the group-chat bus to attach metrics to the
   *  settled assistant reply. */
  usage?: SafeUsage;
  /** Wall-clock delay from run start to the first text delta, when one
   *  arrived. Lets the bus derive firstTokenAt for reply metrics. */
  firstTokenMs?: number;
  /** Actual tool invocations this run (tool_start count, NOT the available
   *  tool definition count used by has_tools/tool_count_bucket). */
  toolCalls?: number;
}): StreamEvent {
  const result = input.status === 'completed'
    ? 'success'
    : (input.status === 'aborted' ? 'aborted' : 'failure');
  const errorCode = input.status === 'completed'
    ? ''
    : (input.failureCode || (input.status === 'empty' ? 'empty_response' : input.status));
  const data: Record<string, unknown> = {
    result,
    provider: providerCategoryForTelemetry(input.providerId),
    model: modelFamilyForTelemetry(input.modelId, input.providerId),
    duration_ms: Math.max(0, Math.round(input.durationMs)),
    run_kind: input.nested ? 'nested' : 'top_level',
    has_tools: input.toolCount > 0,
    tool_count_bucket: toolCountBucketForTelemetry(input.toolCount),
  };
  if (Number.isFinite(input.idleTimeoutSec)) data.idle_timeout_sec = Math.max(0, Math.round(input.idleTimeoutSec || 0));
  if (Number.isFinite(input.streamIdleTimeoutSec)) data.stream_idle_timeout_sec = Math.max(0, Math.round(input.streamIdleTimeoutSec || 0));
  if (Number.isFinite(input.idleWindowSec)) data.idle_window_sec = Math.max(0, Math.round(input.idleWindowSec || 0));
  if (input.failurePhase) data.failure_phase = input.failurePhase;
  if (input.timings) {
    data.provider_ms = Math.max(0, Math.round(input.timings.providerMs));
    data.tool_ms = Math.max(0, Math.round(input.timings.toolMs));
    data.compaction_ms = Math.max(0, Math.round(input.timings.compactionMs));
    data.retry_wait_ms = Math.max(0, Math.round(input.timings.retryWaitMs));
    data.other_ms = Math.max(0, Math.round(input.timings.otherMs));
  }
  if (input.usage) data.usage = input.usage;
  if (Number.isFinite(input.firstTokenMs)) data.first_token_ms = Math.max(0, Math.round(input.firstTokenMs || 0));
  if (Number.isFinite(input.toolCalls) && (input.toolCalls || 0) > 0) data.tool_calls = input.toolCalls;
  if (errorCode) data.error_code = errorCode;
  if (input.failureKind) data.failure_kind = input.failureKind;
  return { type: 'event', event: { stream: 'agent_run_result', data } };
}

export function modelTurnContextForLog(input: {
  userId?: string;
  disableTools?: boolean;
  sessionId?: string;
  cid?: string;
  agentId?: string;
  projectId?: string;
  spaceId?: string;
  workingDir?: string;
  message?: string;
  systemPrompt?: string;
  images?: readonly unknown[];
  attachmentMetadata?: { hasAttachments?: boolean; attachmentTypes?: readonly string[] };
  historyResources?: readonly unknown[];
  idleTimeout?: number;
  streamIdleTimeout?: number;
  maxToolLoops?: number;
  skillList?: readonly string[];
  forceOpenSkillRefs?: readonly string[];
  projectAllowedSkillIds?: readonly string[];
  extraTools?: readonly AgentTool[];
  extraRoots?: readonly string[];
  readOnlyExtraRoots?: readonly string[];
  fileReadOnlyExtraRoots?: readonly string[];
  cacheRetention?: string;
  thinkingLevel?: string;
  modelOverride?: { provider: string; model: string };
  nested?: boolean;
  hasAbortSignal?: boolean;
  drainSteer?: unknown;
  providerId?: string;
  modelId?: string;
  profileId?: string;
  entryId?: string;
  resolvedSystemPrompt?: string;
  toolDefs?: readonly ToolDefSnapshot[];
  buildDurationMs?: number;
}): Record<string, unknown> {
  const toolDefs = input.toolDefs || [];
  const toolSourceCounts = toolDefs.reduce<Record<string, number>>((acc, t) => {
    const source = t?.source || 'unknown';
    acc[source] = (acc[source] || 0) + 1;
    return acc;
  }, {});
  return {
    user_id: maskId(input.userId),
    disable_tools: input.disableTools === true,
    session_id: maskId(input.sessionId),
    session_kind: sessionKindForLog(input.sessionId),
    cid: maskId(input.cid),
    agent_id: maskId(input.agentId),
    project_id: maskId(input.projectId),
    space_id: input.spaceId ? maskId(input.spaceId) : undefined,
    provider: input.providerId || undefined,
    model: input.modelId || undefined,
    profile_id: maskId(input.profileId),
    entry_id: maskId(input.entryId),
    message_chars: String(input.message || '').length,
    system_prompt_chars: String(input.systemPrompt || '').length,
    resolved_system_prompt_chars: input.resolvedSystemPrompt ? input.resolvedSystemPrompt.length : undefined,
    image_count: Array.isArray(input.images) ? input.images.length : 0,
    has_attachments: input.attachmentMetadata?.hasAttachments,
    attachment_types: input.attachmentMetadata?.attachmentTypes ? [...input.attachmentMetadata.attachmentTypes].slice(0, 20) : undefined,
    history_resource_count: Array.isArray(input.historyResources) ? input.historyResources.length : 0,
    has_working_dir: !!input.workingDir,
    working_dir: input.workingDir ? logPathRef(input.workingDir) : undefined,
    idle_timeout_sec: input.idleTimeout,
    stream_idle_timeout_sec: input.streamIdleTimeout,
    max_tool_loops: input.maxToolLoops,
    skill_list_mode: input.skillList === undefined ? 'all' : 'allowlist',
    skill_list_count: input.skillList === undefined ? undefined : input.skillList.length,
    force_open_skill_count: input.forceOpenSkillRefs?.length,
    project_skill_allowlist_count: input.projectAllowedSkillIds?.length,
    extra_tool_count: input.extraTools?.length || 0,
    extra_root_count: input.extraRoots?.length || 0,
    read_only_extra_root_count: input.readOnlyExtraRoots?.length || 0,
    file_read_only_extra_root_count: input.fileReadOnlyExtraRoots?.length || 0,
    cache_retention: input.cacheRetention || undefined,
    thinking_level: input.thinkingLevel || undefined,
    model_override: input.modelOverride
      ? `${input.modelOverride.provider}/${input.modelOverride.model}`
      : undefined,
    nested: !!input.nested,
    has_abort_signal: !!input.hasAbortSignal,
    has_drain_steer: typeof input.drainSteer === 'function',
    tool_count: toolDefs.length,
    tool_source_counts: toolSourceCounts,
    tool_names: toolDefs.map((t) => t.name).filter(Boolean).sort().slice(0, 80),
    tool_names_truncated: toolDefs.length > 80,
    build_duration_ms: input.buildDurationMs,
  };
}

/**
 * Stream chat using core-agent. Yields the same events as the openclaw
 * client so existing consumers don't care which backend is live.
 */
/** Bind raw end events to actual SDK execute contexts, never to model text or
 * event ids alone. This stays generic; features own all business validation. */
export function createPostPolicyObserver(
  sessionId: string,
  callback: NonNullable<ChatOptions['onCanonicalToolResult']>,
  policy?: import('./completion-policy').CompletionPolicyBoundary,
) {
  const calls = new Map<string, import('../client').CanonicalToolResultReceipt['invocation']>();
  const key = (id: string, name: string) => JSON.stringify([id, name]);
  return {
    wrapTools(tools: readonly AgentTool[]): AgentTool[] {
      return tools.map(tool => ({ ...tool, async execute(input, ctx) {
        const invocation = ctx.invocation;
        if (invocation?.sessionId === sessionId && invocation.toolName === tool.name
          && invocation.toolUseId && Number.isSafeInteger(invocation.turnId) && invocation.turnId! > 0) {
          const k = key(invocation.toolUseId, invocation.toolName);
          if (calls.has(k)) throw new Error('ambiguous live tool invocation');
          calls.set(k, Object.freeze({ ...invocation }) as Required<typeof invocation>);
        }
        return tool.execute(input, ctx);
      } }));
    },
    async *events(events: AsyncIterable<import('#core-agent').AgentRunEvent>) {
      for await (const event of events) {
        const policyReceipt = policy ? await policy.observe(event) : undefined;
        if (policyReceipt) { await callback(policyReceipt); yield event; continue; }
        if (event.type === 'tool_end') {
          const k = key(event.id, event.name);
          const invocation = calls.get(k);
          if (invocation) {
            calls.delete(k);
            await callback({ invocation, result: structuredClone({ content: event.result,
              ...(event.isError !== undefined ? { isError: event.isError } : {}),
              ...(event.execution !== undefined ? { execution: event.execution } : {}),
            }) });
          }
        }
        yield event;
      }
    },
  };
}

export async function* streamChatWithModel(opts: ChatOptions): AsyncGenerator<StreamEvent, void, unknown> {
  const turn = createModelTurn(opts);

  const session = await acquireModelSession(turn);

  const stream = createStreamState(turn, session);
  try {
    const engine = await buildModelRunner(turn, stream);
    const configuration = configureModelRun(turn, stream, engine);
    const provider = await startModelStream(turn, session, stream, engine, configuration);

    const observer = createResultCapture(turn, session, stream);

    yield* forwardStreamEvents(turn, session, stream, engine, provider, observer);
  } catch (err) {
    yield* reportStreamFailure(err, turn, session, stream);
  } finally {
    yield* finishModelStream(turn, session, stream);
  }
}

function createModelTurn(
  opts: ChatOptions,
) {
  // Snapshot before the first await; callers cannot change the strict batch
  // or callback while waiting on the session lock.
  opts = { ...opts, ...(opts.completionPolicy ? { completionPolicy: { ...opts.completionPolicy } } : {}), ...(opts.retainedToolResults !== undefined
    ? { retainedToolResults: structuredClone(opts.retainedToolResults) } : {}) };
  const strictAccountGuard = opts.retainedToolResults !== undefined ? captureSessionAccountGuard(opts.userId) : undefined;
  // Abort can finish the outer consumer while policy durability is still
  // pending. Protect its cached cluster before any callback can settle/fail.
  let preserveUncommittedSession = opts.retainedToolResults !== undefined || opts.completionPolicy !== undefined;
  let canonicalObserver = opts.onCanonicalToolResult
    ? createPostPolicyObserver(opts.sessionId || '', async receipt => {
      try { await opts.onCanonicalToolResult!(receipt); }
      catch (error) { preserveUncommittedSession = true; throw error; }
    }) : undefined;
  const runStartedAt = Date.now();
  const liveRunTimings = createLiveRunTimings(runStartedAt);
  const {
    userId, message,
    disableTools = false,
    sessionId = `anon-${genConversationId().slice(0, 8)}`,
    resumeActiveTurn = false,
    systemPrompt,
    recallAnswerEvidence,
    agentName,
    workingDir,
    images,
    attachmentMetadata,
    historyResources,
    idleTimeout = 1800,
    streamIdleTimeout = 180,
    maxToolLoops,
    maxToolCalls,
    toolAllowlist,
    toolDenylist,
    suppressExecutionPlanInstructions,
    abortSignal = null,
    skillList,
    forceOpenSkillRefs,
    projectAllowedSkillIds,
    extraTools,
    extraRoots,
    readOnlyExtraRoots,
    fileReadOnlyExtraRoots,
    agentId,
    cid,
    turnId,
    sourceMessageId,
    sourceMessageFromUser,
    sourceMessageText,
    onCognitionSaveReceipt,
    onAssetUsageClaim,
    suppliedAbilityAssets,
    onResolvedRuntime,
    projectId,
    spaceId,
    conversationKind,
    onFileWritten,
    onOutputsPublished,
    hasProducedPath,
    onArtifactCreated,
    executionLifecycle,
    onSkillAdvertised,
    onSkillInvoked,
    onBeforeToolExecute,
    onCognitionToolObservation,
    cacheRetention,
    thinkingLevel,
    supportedReasoningLevels,
    modelOverride,
    nested = false,
    drainSteer,
    toolAccess,
    ephemeralSession,
    receptionScope,
  } = opts;

  const diagnostics = createModelRunLogDiagnostics();
  let turnLogContext = modelTurnContextForLog({
    userId,
    disableTools,
    sessionId,
    cid,
    agentId,
    projectId,
    spaceId,
    workingDir,
    message,
    systemPrompt,
    images,
    attachmentMetadata,
    historyResources,
    idleTimeout,
    streamIdleTimeout,
    maxToolLoops,
    skillList,
    forceOpenSkillRefs,
    projectAllowedSkillIds,
    extraTools,
    extraRoots,
    readOnlyExtraRoots,
    fileReadOnlyExtraRoots,
    cacheRetention,
    thinkingLevel,
    modelOverride,
    nested,
    hasAbortSignal: !!abortSignal,
    drainSteer,
  });
  const maskedSessionId = maskId(sessionId);
  const turnTag = `session=${maskedSessionId}`;
  let executionLifecycleTail = Promise.resolve();
  const queueExecutionLifecycle = (phase: string, task: (() => void | Promise<unknown>) | undefined): void => {
    if (!task) return;
    executionLifecycleTail = executionLifecycleTail
      .then(() => task())
      .then(() => undefined)
      .catch((err) => {
        log.warn('core execution lifecycle callback failed', {
          session_id: maskedSessionId,
          phase,
          error: logErrorRef(err),
        });
      });
  };
  const executionStart = {
    kind: 'core-agent' as const,
    sessionId,
    ...(cid ? { conversationId: cid } : {}),
    ...(agentId ? { agentId } : {}),
  };
  queueExecutionLifecycle('queued', executionLifecycle
    ? () => executionLifecycle.queued(executionStart)
    : undefined);
  return {
    maskedSessionId, sessionId, nested, idleTimeout, streamIdleTimeout, abortSignal, onResolvedRuntime,
    receptionScope, userId, strictAccountGuard, systemPrompt, modelOverride, disableTools, toolAccess,
    agentId, agentName, maxToolLoops, toolAllowlist, toolDenylist, ephemeralSession, cid, turnId,
    sourceMessageId, sourceMessageFromUser, onCognitionSaveReceipt, onAssetUsageClaim,
    suppliedAbilityAssets, sourceMessageText, message, recallAnswerEvidence, projectId, spaceId,
    conversationKind, attachmentMetadata, skillList, forceOpenSkillRefs, projectAllowedSkillIds,
    extraTools, extraRoots, readOnlyExtraRoots, fileReadOnlyExtraRoots, onFileWritten,
    onOutputsPublished, hasProducedPath, onArtifactCreated, executionLifecycle,
    queueExecutionLifecycle, onSkillAdvertised, onSkillInvoked, onBeforeToolExecute,
    onCognitionToolObservation, workingDir, images, historyResources, cacheRetention, thinkingLevel,
    drainSteer, supportedReasoningLevels, executionStart, liveRunTimings, maxToolCalls,
    suppressExecutionPlanInstructions, resumeActiveTurn, diagnostics, turnTag, runStartedAt, opts,
    get turnLogContext() { return turnLogContext; },
    set turnLogContext(value: typeof turnLogContext) { turnLogContext = value; },
    get canonicalObserver() { return canonicalObserver; },
    set canonicalObserver(value: typeof canonicalObserver) { canonicalObserver = value; },
    get preserveUncommittedSession() { return preserveUncommittedSession; },
    set preserveUncommittedSession(value: typeof preserveUncommittedSession) { preserveUncommittedSession = value; },
    get executionLifecycleTail() { return executionLifecycleTail; },
  };
}

async function acquireModelSession(
  turn: Awaited<ReturnType<typeof createModelTurn>>,
) {
  const {
    maskedSessionId, sessionId, nested, idleTimeout, streamIdleTimeout, opts, abortSignal
  } = turn;
  // Acquire session lock first (scoped to this conversation), then one of
  // the global slots. Release in reverse order in `finally`. Both releases
  // go through idempotent wrappers so the abort-triggered immediate
  // release (see `onExternalAbort` / idle watchdog) and the generator's
  // natural `finally` can't both flip the Mutex and get into an
  // inconsistent state — whichever fires second is a no-op. We only log
  // release when `reason !== 'finally'` (i.e. an abort path) so the happy
  // path stays quiet.
  let _releaseSession: Releaser | undefined;
  let _slotRelease: Releaser | undefined;
  let sessionReleased = false;
  let slotReleased = false;

  const releaseSessionOnce = (reason: string): void => {
    if (sessionReleased) return;
    sessionReleased = true;
    if (reason !== 'finally') log.info('release session-lock', { session_id: maskedSessionId, reason });
    try { _releaseSession?.(); } catch (err) { log.warn('release session-lock failed', { error: logErrorRef(err) }); }
  };
  const releaseSlotOnce = (reason: string): void => {
    if (slotReleased) return;
    slotReleased = true;
    if (reason !== 'finally') log.info('release global-slot', { session_id: maskedSessionId, reason });
    try { _slotRelease?.(); } catch (err) { log.warn('release global-slot failed', { error: logErrorRef(err) }); }
  };

  const lockWaitStartedAt = Date.now();
  log.info('model turn queued', turn.turnLogContext);
  _releaseSession = await sessionLock(sessionId).acquire();
  if (nested) {
    // G8d nested sub-run: do NOT take a global slot — the parent turn already
    // holds one, and acquiring another here would deadlock when the slot pool
    // is exhausted (parent holds a slot, blocks on the child's slot, no slot
    // ever frees). Bounded by the caller's dispatch cap instead. Mark the slot
    // released so every slot-release path (abort / idle / finally) is a no-op.
    slotReleased = true;
  } else {
    const [, slotRelease] = await globalSlots.acquire();
    _slotRelease = slotRelease;
  }
  log.info('model turn locks acquired', {
    ...turn.turnLogContext,
    lock_wait_ms: Date.now() - lockWaitStartedAt,
    global_slot_acquired: !nested,
  });

  // Build an AbortController that fires when:
  //   (a) no event has been produced for idleTimeout seconds, OR
  //   (b) the caller's external abortSignal fires
  // core-agent honors the signal via params.signal on every provider call.
  //
  // On either abort we release the session + global-slot locks **immediately**,
  // not waiting for the generator's `finally` to run. Some provider stream
  // implementations (observed with pi-ai's WebSocket/SSE transports) don't
  // respond to `signal.aborted` promptly, so the `await iter.next()` stays
  // parked and the generator's `finally` never runs — which would leave the
  // session lock permanently held and the next turn stuck in "thinking". Since
  // `releaseXxxOnce` is idempotent, the `finally` block calling it again
  // is a no-op.
  const controller = new AbortController();
  let idleTimer: NodeJS.Timeout | null = null;
  let idleHit = false;
  let externalAbort = false;
  let directSessionAbort = false;
  // Phase-aware idle watchdog. `toolDepth` > 0 means a tool is executing (a
  // long/silent download is normal there — bash heartbeats + core-agent's
  // per-tool watchdog handle that), so we use the long `idleTimeout`.
  // `assemblingToolCallIds` covers the model-side gap after a streamed tool
  // call begins but before core-agent has the complete JSON needed to emit
  // `tool_start`; large `write_file` payloads can legitimately be silent there.
  // Only when ordinary assistant text has begun streaming with no tool activity
  // do we apply the short `streamIdleTimeout`, which catches a provider stream
  // that started then went silent mid-generation. Cold starts, post-tool model
  // calls, and compaction/retry handoffs keep the long `idleTimeout` until the
  // next text delta arrives. `idleHitWindow` records which window actually fired
  // for the surfaced error text.
  let toolDepth = 0;
  const openToolIds=new Set<string>();
  const leasedToolProgress=new Map<string,unknown>();
  const assemblingToolCallIds = new Set<string>();
  let modelTextStreamActive = false;
  let idleHitWindow = idleTimeout;
  let idleHitPhase: NonNullable<StreamEvent['failurePhase']> = 'provider_wait';
  const activeAbortEntry: ActiveSessionAbort = {
    abort: () => {
      directSessionAbort = true;
      log.info('direct session abort; releasing locks immediately', { session_id: maskedSessionId });
      controller.abort();
      releaseSlotOnce('session-abort');
      releaseSessionOnce('session-abort');
    },
  };
  addActiveSessionAbort(sessionId, activeAbortEntry);

  const resetIdle = () => {
    if (controller.signal.aborted) return;
    if (idleTimer) clearTimeout(idleTimer);
    const assemblingToolCall = assemblingToolCallIds.size > 0;
    const inToolPhase = toolDepth > 0 || assemblingToolCall;
    let window = !inToolPhase && modelTextStreamActive ? streamIdleTimeout : idleTimeout;
    if(toolDepth>0&&openToolIds.size&&opts.toolProgressLease) {
      const deadlines=[...openToolIds].map(id=>opts.toolProgressLease!(id,leasedToolProgress.get(id)));
      const now=Date.now();
      if(deadlines.every(d=>typeof d==='number'&&Number.isFinite(d)&&d>now&&d-now<=60*60*1000))
        window=Math.max(window,(Math.min(...deadlines as number[])-now)/1000);
    }
    const phase: NonNullable<StreamEvent['failurePhase']> = toolDepth > 0
      ? 'tool'
      : (assemblingToolCall ? 'tool_input' : (modelTextStreamActive ? 'model_text' : 'provider_wait'));
    idleTimer = setTimeout(() => {
      idleHit = true;
      idleHitWindow = window;
      idleHitPhase = phase;
      log.warn('idle-watchdog fired; aborting and releasing locks', {
        session_id: maskedSessionId,
        idle_seconds: window,
        phase,
      });
      controller.abort();
      releaseSlotOnce('idle-watchdog');
      releaseSessionOnce('idle-watchdog');
    }, window * 1000);
  };
  resetIdle();

  const onExternalAbort = () => {
    externalAbort = true;
    log.info('external abort; releasing locks immediately', { session_id: maskedSessionId });
    controller.abort();
    releaseSlotOnce('external-abort');
    releaseSessionOnce('external-abort');
  };
  if (abortSignal) {
    if (abortSignal.aborted) onExternalAbort();
    else abortSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  return {
    controller, assemblingToolCallIds, openToolIds, leasedToolProgress, resetIdle, activeAbortEntry,
    onExternalAbort, releaseSlotOnce, releaseSessionOnce,
    get externalAbort() { return externalAbort; },
    get directSessionAbort() { return directSessionAbort; },
    get idleHit() { return idleHit; },
    get toolDepth() { return toolDepth; },
    set toolDepth(value: typeof toolDepth) { toolDepth = value; },
    get modelTextStreamActive() { return modelTextStreamActive; },
    set modelTextStreamActive(value: typeof modelTextStreamActive) { modelTextStreamActive = value; },
    get idleHitWindow() { return idleHitWindow; },
    get idleHitPhase() { return idleHitPhase; },
    get idleTimer() { return idleTimer; },
  };
}

function createStreamState(
  turn: Awaited<ReturnType<typeof createModelTurn>>,
  session: Awaited<ReturnType<typeof acquireModelSession>>,
) {
  const { onResolvedRuntime } = turn;
  const recorder: ReturnType<typeof startRecording> = startRecording(null);
  const resolvedRuntimePublisher = createResolvedRuntimePublisher(onResolvedRuntime);
  let finalText = '';
  let errText: string | null = null;
  let abortedFlag = false;
  /** Reporting half of the deterministic-failure breaker. Hoisted because the
   *  terminal-status block runs in `finally`, where `built` is out of scope. */
  let toolFailureProbe: (() => { kind: string; code: string; reason: string; failures: number; tool: string } | null)
    | null = null;
  // Consume only the runner's structured breaker receipt. Individual tool
  // errors can recover and must never decide the terminal state here.
  const toolFailureEvent = (): StreamEvent | null => {
    if (errText || abortedFlag || session.externalAbort || session.directSessionAbort || session.idleHit) return null;
    const trip = toolFailureProbe?.();
    if (!trip) return null;
    const failureKind: StreamEvent['failureKind'] = trip.kind === 'missing_dependency' ? 'dependency'
      : trip.kind === 'invalid_args' ? 'validation'
        : trip.kind === 'policy_denied' || trip.kind === 'missing_user_input' ? 'operation' : 'runtime';
    log.warn('model turn ended after repeated deterministic tool failures', {
      ...turn.turnLogContext,
      tool: safeToolNameForLog(trip.tool),
      failureCode: trip.code,
      failureKind,
      countedFailures: trip.failures,
    });
    // endTurn skips synthesis. The receipt already contains cause, progress and
    // recovery; use it verbatim without another model call. Earlier deltas and
    // successful tool/artifact observations remain in the process trail.
    finalText = trip.reason;
    return { type: 'error', text: trip.reason, failureKind, failureCode: trip.code, failurePhase: 'tool' };
  };
  // Set only after runner construction and all host-side preflight gates pass.
  // This is the taxonomy boundary between setup/config failures and failures
  // produced by an attempted model run; do not replace it with text matching.
  const progress: {
    agentRunResult: import('#core-agent').AgentRunResult | null;
    terminalFailureKind: StreamEvent['failureKind'];
    terminalFailurePhase: StreamEvent['failurePhase'];
  } = {
    agentRunResult: null,
    terminalFailureKind: undefined,
    terminalFailurePhase: undefined,
  };
  return {
    ...progress,
    activeModelId: '',
    activeProviderId: '',
    activeToolCount: 0,
    modelRunStarted: false,
    terminalFailureCode: '',
    recorder, resolvedRuntimePublisher, toolFailureEvent,
    get toolFailureProbe() { return toolFailureProbe; },
    set toolFailureProbe(value: typeof toolFailureProbe) { toolFailureProbe = value; },
    get finalText() { return finalText; },
    set finalText(value: typeof finalText) { finalText = value; },
    get errText() { return errText; },
    set errText(value: typeof errText) { errText = value; },
    get abortedFlag() { return abortedFlag; },
    set abortedFlag(value: typeof abortedFlag) { abortedFlag = value; },
  };
}

async function buildModelRunner(
  turn: Awaited<ReturnType<typeof createModelTurn>>,
  stream: Awaited<ReturnType<typeof createStreamState>>,
) {
  const {
    receptionScope, userId, maskedSessionId, strictAccountGuard, opts, sessionId, systemPrompt,
    modelOverride, disableTools, toolAccess, agentId, agentName, maxToolLoops, toolAllowlist,
    toolDenylist, ephemeralSession, streamIdleTimeout, cid, turnId, sourceMessageId,
    sourceMessageFromUser, onCognitionSaveReceipt, onAssetUsageClaim, suppliedAbilityAssets,
    sourceMessageText, message, recallAnswerEvidence, projectId, spaceId, conversationKind,
    attachmentMetadata, skillList, forceOpenSkillRefs, projectAllowedSkillIds, extraTools, extraRoots,
    readOnlyExtraRoots, fileReadOnlyExtraRoots, onFileWritten, onOutputsPublished, hasProducedPath,
    onArtifactCreated, executionLifecycle, queueExecutionLifecycle, onSkillAdvertised, onSkillInvoked,
    onBeforeToolExecute, onCognitionToolObservation
  } = turn;
  const { recorder, resolvedRuntimePublisher } = stream;

  // Called back when pi-ai's onPayload hook injects the native web
  // search tool — write the event straight into the recorder so the
  // devtools archive's events[] shows
  // `progress/native_search/injected`. The recorder is instantiated
  // after buildRunner, but onPayload only fires after
  // runner.runStream, by which time the recorder is ready, so the
  // closure can simply read the outer `let` variable.
  const buildStartedAt = Date.now();
  log.info('model turn build start', turn.turnLogContext);
  // Trusted external reception: the model-facing history is rebuilt from the
  // host-owned conversation transcript, never from the local resumable
  // session. A pair is admitted only when the transcript itself carries the
  // host-owned relation (the reply row's persisted `turn_id` is
  // `turn-<question id>`); row order is never used to guess ownership. The
  // runner opens an in-memory session for this turn and replays only these
  // pairs.
  let receptionHistory: import('../../features/a2a/reception-context').ReceptionHistoryTurn[] | undefined;
  if (receptionScope) {
    try {
      const { loadReceptionHistory } = await import('../../features/a2a/reception-context');
      receptionHistory = await loadReceptionHistory(userId, receptionScope);
    } catch (error) {
      // Fail closed toward less history, never toward local history: the turn
      // still runs, on an empty in-memory session.
      log.warn('reception history projection failed; external turn runs without prior history', {
        session_id: maskedSessionId,
        error: logErrorRef(error),
      });
      receptionHistory = [];
    }
  }
  // The tool graph reaches IPC and P3394, both of which own Runtime entrypoints.
  // Load it only for a model turn, before revalidating the account and receipts.
  const { buildRunner } = await import('./runner');
  strictAccountGuard?.();
  await opts.validateRetainedToolResults?.();
  strictAccountGuard?.();
  const built = await buildRunner({
    ...(opts.beforeModelDispatch ? { beforeModelDispatch: opts.beforeModelDispatch } : {}),
    ...(opts.completionPolicy ? { completionPolicy: opts.completionPolicy } : {}),
    sessionId,
    ...(opts.retainedToolResults !== undefined ? { retainedToolResults: opts.retainedToolResults } : {}),
    ...(opts.authorizeInitialLoad ? { authorizeInitialLoad: opts.authorizeInitialLoad } : {}),
    systemPrompt,
    userId,
    ...(modelOverride ? { modelOverride } : {}),
    ...(disableTools ? { disableTools: true } : {}),
    ...(toolAccess === 'read-only' ? { toolAccess: 'read-only' } : {}),
    agentId,
    ...(agentName ? { agentName } : {}),
    ...(maxToolLoops ? { maxToolLoops } : {}),
    ...(toolAllowlist !== undefined ? { toolAllowlist } : {}),
    ...(toolDenylist !== undefined ? { toolDenylist } : {}),
    ...(disableTools ? { disableTools: true } : {}),
    ...(toolAccess === 'read-only' ? { toolAccess: 'read-only' } : {}),
    ...(ephemeralSession ? { ephemeralSession: true } : {}),
    // Frozen once by the host; the runner and tool layer may only narrow it.
    ...(receptionScope ? { receptionScope } : {}),
    // Allowed external history for the in-memory session; only set alongside
    // a reception scope so ordinary local turns keep their persistent session.
    ...(receptionScope ? { receptionHistory } : {}),
    providerFirstEventTimeoutMs: Math.max(1, streamIdleTimeout * 1000),
    ...(cid ? { cid } : {}),
    ...(opts.rootCognition ? { rootCognition: opts.rootCognition } : {}),
    ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
    ...(opts.beforeWriteApproval ? { beforeWriteApproval: opts.beforeWriteApproval } : {}),
    ...(opts.beforeShellApproval ? { beforeShellApproval: opts.beforeShellApproval } : {}),
    ...(turnId ? { turnId } : {}),
    ...(sourceMessageId ? { sourceMessageId } : {}),
    ...(sourceMessageFromUser ? { sourceMessageFromUser: true } : {}),
    ...(onCognitionSaveReceipt ? { onCognitionSaveReceipt } : {}),
    ...(onAssetUsageClaim ? { onAssetUsageClaim } : {}),
    ...(suppliedAbilityAssets ? { suppliedAbilityAssets } : {}),
    ...(sourceMessageText ? { userMessage: sourceMessageText } : message ? { userMessage: message } : {}),
    ...(recallAnswerEvidence ? { recallAnswerEvidence } : {}),
    ...(projectId ? { projectId } : {}),
    ...(spaceId ? { spaceId } : {}),
    ...(conversationKind ? { conversationKind } : {}),
    ...(attachmentMetadata?.attachmentTypes?.length ? { fileKinds: [...attachmentMetadata.attachmentTypes] } : {}),
    ...(skillList !== undefined ? { skillList } : {}),
    ...(forceOpenSkillRefs && forceOpenSkillRefs.length ? { forceOpenSkillRefs } : {}),
    ...(projectAllowedSkillIds !== undefined ? { projectAllowedSkillIds } : {}),
    ...(extraTools && extraTools.length ? { extraTools: turn.canonicalObserver ? turn.canonicalObserver.wrapTools(extraTools) : extraTools } : {}),
    ...(extraRoots && extraRoots.length ? { extraRoots } : {}),
    ...(opts.isolateConversationAttachments ? { isolateConversationAttachments: true } : {}),
    ...(readOnlyExtraRoots && readOnlyExtraRoots.length ? { readOnlyExtraRoots } : {}),
    ...(fileReadOnlyExtraRoots && fileReadOnlyExtraRoots.length ? { fileReadOnlyExtraRoots } : {}),
    ...(onFileWritten ? { onFileWritten } : {}),
    ...(onOutputsPublished ? { onOutputsPublished } : {}),
    ...(hasProducedPath ? { hasProducedPath } : {}),
    ...(onArtifactCreated ? { onArtifactCreated } : {}),
    ...(onArtifactCreated && executionLifecycle && cid ? {
      onExecutionArtifactCreated: (artifact: { id: string; title: string }) => {
        queueExecutionLifecycle('artifact', () => executionLifecycle.artifact({
          cid,
          artifactId: artifact.id,
          title: artifact.title,
        }));
      },
    } : {}),
    ...(onSkillAdvertised ? { onSkillAdvertised } : {}),
    ...(onSkillInvoked ? { onSkillInvoked } : {}),
    ...(onBeforeToolExecute ? { onBeforeToolExecute } : {}),
    ...(onCognitionToolObservation ? { onCognitionToolObservation } : {}),
    onNativeSearchInjected: (info) => {
      recorder.record({
        type: 'progress',
        event: { stream: 'native_search', data: { phase: 'injected', ...info } },
      });
    },
    // rotating-provider commits / surfaced-error candidate notice. Rewrite
    // the archive row so model / provider / profile reflect the candidate
    // that actually owned this call's visible outcome, not the rotating-
    // provider's primary label. Recorder may not be set yet at the moment
    // buildRunner eagerly constructs the rotating-provider; fires at runtime
    // when complete()/stream() actually picks a candidate, so the recorder
    // is always live by then.
    onCandidateChosen: (info) => {
      recorder.setActiveCandidate(info);
      resolvedRuntimePublisher.publish(info);
    },
  });
  const { runner, providerId, modelId, resolvedSystemPrompt, turnEphemeral, profileId, entryId, toolDefs, skillDisplayNameById, agentDisplayNameById } = built;
  return {
    built, toolDefs, providerId, modelId, profileId, entryId, resolvedSystemPrompt, buildStartedAt,
    runner, turnEphemeral, skillDisplayNameById, agentDisplayNameById
  };
}

function configureModelRun(
  turn: Awaited<ReturnType<typeof createModelTurn>>,
  stream: Awaited<ReturnType<typeof createStreamState>>,
  engine: Awaited<ReturnType<typeof buildModelRunner>>,
) {
  const {
    userId, disableTools, sessionId, cid, agentId, projectId, spaceId, workingDir, message,
    systemPrompt, images, attachmentMetadata, historyResources, idleTimeout, streamIdleTimeout,
    maxToolLoops, skillList, forceOpenSkillRefs, projectAllowedSkillIds, extraTools, extraRoots,
    readOnlyExtraRoots, fileReadOnlyExtraRoots, cacheRetention, thinkingLevel, nested, abortSignal,
    drainSteer, supportedReasoningLevels
  } = turn;
  const { resolvedRuntimePublisher } = stream;
  const {
    built, toolDefs, providerId, modelId, profileId, entryId, resolvedSystemPrompt, buildStartedAt
  } = engine;
  stream.toolFailureProbe = built.toolFailure;
  resolvedRuntimePublisher.setToolNames(toolDefs.map((tool) => tool.name));
  resolvedRuntimePublisher.publish({
    providerId,
    modelId,
    ...(profileId ? { profileId } : {}),
    ...(entryId ? { entryId } : {}),
  });
  stream.activeProviderId = providerId || '';
  stream.activeModelId = modelId || '';
  stream.activeToolCount = toolDefs.length;
  turn.turnLogContext = modelTurnContextForLog({
    userId,
    disableTools,
    sessionId,
    cid,
    agentId,
    projectId,
    spaceId,
    workingDir,
    message,
    systemPrompt,
    images,
    attachmentMetadata,
    historyResources,
    idleTimeout,
    streamIdleTimeout,
    maxToolLoops,
    skillList,
    forceOpenSkillRefs,
    projectAllowedSkillIds,
    extraTools,
    extraRoots,
    readOnlyExtraRoots,
    fileReadOnlyExtraRoots,
    cacheRetention,
    thinkingLevel,
    nested,
    hasAbortSignal: !!abortSignal,
    drainSteer,
    providerId,
    modelId,
    profileId,
    entryId,
    resolvedSystemPrompt,
    toolDefs,
    buildDurationMs: Date.now() - buildStartedAt,
  });
  log.info('model turn ready', turn.turnLogContext);

  startRecording({
    userId,
    sessionId,
    input: {
      message,
      systemPrompt: resolvedSystemPrompt,
      model: modelId,
      provider: providerId,
      profileId,
      entryId,
      tools: toolDefs,
    },
    context: {
      ...(agentId ? { agentId } : {}),
      ...(cid ? { cid } : {}),
      ...(workingDir ? { workingDir } : {}),
      // skillList: undefined → no allowlist (full listing); preserve as null
      // so the renderer can distinguish "all skills" from "explicit []".
      skillList: skillList === undefined ? null : [...skillList],
      ...(extraRoots && extraRoots.length ? { extraRoots: [...extraRoots] } : {}),
      ...(readOnlyExtraRoots && readOnlyExtraRoots.length ? { readOnlyExtraRoots: [...readOnlyExtraRoots] } : {}),
      ...(fileReadOnlyExtraRoots && fileReadOnlyExtraRoots.length ? { fileReadOnlyExtraRoots: [...fileReadOnlyExtraRoots] } : {}),
      ...(cacheRetention ? { cacheRetention } : {}),
      idleTimeoutSec: idleTimeout,
      ...(images && images.length ? { imageCount: images.length } : {}),
      ...(attachmentMetadata ? {
        attachmentMetadata: {
          hasAttachments: !!attachmentMetadata.hasAttachments,
          attachmentTypes: [...(attachmentMetadata.attachmentTypes || [])],
        },
      } : {}),
      ...(historyResources && historyResources.length ? { historyResourceCount: historyResources.length } : {}),
      ...(abortSignal ? { hasAbortSignal: true } : {}),
    },
  });

  const sandboxEnv = buildSkillSandboxEnv(userId, agentId);

  // Option C preflight (before `modelRunStarted`, so the taxonomy stays
  // model_preflight): refuse an explicit tier the effective model does not
  // declare. Only fires when the caller resolved a declaration — an absent
  // list means "unknown", not "none", so third-party callers keep today's
  // behavior.
  const effortVerdict = validateReasoningEffort({
    model: `${providerId || ''}/${modelId || ''}`,
    supported: supportedReasoningLevels,
    requested: thinkingLevel,
  });
  if (!effortVerdict.ok) {
    log.warn('reasoning effort refused before provider call', {
      ...turn.turnLogContext,
      requested_thinking_level: thinkingLevel,
      supported_thinking_levels: supportedReasoningLevels,
    });
    throw new Error(`unsupported reasoning effort '${thinkingLevel}' for ${providerId || ''}/${modelId || ''}`);
  }

  log.info('model turn run start', turn.turnLogContext);
  return { sandboxEnv };
}

async function startModelStream(
  turn: Awaited<ReturnType<typeof createModelTurn>>,
  session: Awaited<ReturnType<typeof acquireModelSession>>,
  stream: Awaited<ReturnType<typeof createStreamState>>,
  engine: Awaited<ReturnType<typeof buildModelRunner>>,
  configuration: Awaited<ReturnType<typeof configureModelRun>>,
) {
  const {
    attachmentMetadata, queueExecutionLifecycle, executionLifecycle, executionStart, liveRunTimings,
    strictAccountGuard, opts, sessionId, receptionScope, ephemeralSession, maskedSessionId, message,
    maxToolCalls, suppressExecutionPlanInstructions, resumeActiveTurn, workingDir, images,
    historyResources, cacheRetention, thinkingLevel, drainSteer
  } = turn;
  const { controller } = session;
  const { providerId, modelId, toolDefs, runner, turnEphemeral } = engine;
  const { sandboxEnv } = configuration;
  const requestMetadata = attachmentMetadata ? { attachmentMetadata } : {};

  stream.modelRunStarted = true;
  queueExecutionLifecycle('started', executionLifecycle
    ? () => executionLifecycle.started(executionStart)
    : undefined);
  queueExecutionLifecycle('process', executionLifecycle
    ? () => executionLifecycle.event('process', {
      backend: 'in-process',
      providerId,
      modelId,
      toolCount: toolDefs.length,
    })
    : undefined);
  transitionLiveRunTimings(liveRunTimings, 'provider');
  strictAccountGuard?.();
  await opts.validateRetainedToolResults?.();
  strictAccountGuard?.();
  if (opts.requiredActiveTurnId !== undefined) {
    const session = await _getCachedSession(sessionId);
    if (session.getSerializedContextState()?.activeTurn?.id !== opts.requiredActiveTurnId) {
      throw new Error('original SDK active turn unavailable');
    }
  }
  // A policy stream owns exact canonical completion, including after abort;
  // default orphan repair must never race its unresolved durable callbacks.
  turn.preserveUncommittedSession = opts.completionPolicy !== undefined;
  // R-09 mitigation (host side): run the session's tool-protocol repair
  // *before* the provider sees the session, not only in the post-turn finally.
  // A chain left broken by a previous turn (orphan tool_use, unmatched
  // tool_result, duplicated tool_call_id — the image-as-user-message shape the
  // vendored provider emits) otherwise surfaces as a hard provider 400 on the
  // very first attempt of the next turn; the 2026-10-13 run shows exactly that
  // ("CogSeed model provider request failed (400)" on the worker's first try,
  // while the post-turn log still reported changed: true).
  // Reception and ephemeral runs use throwaway in-memory sessions, so there
  // is no local session protocol to heal — and the local session must not be
  // loaded (or persisted) on this path at all.
  if (!receptionScope && !ephemeralSession) {
    try {
      const cachedForHeal = await _getCachedSession(sessionId);
      const heal = (cachedForHeal as { healAndPersist?: () => boolean } | null | undefined)?.healAndPersist;
      if (typeof heal === 'function' && heal.call(cachedForHeal)) {
        const report = typeof (cachedForHeal as { getLastToolProtocolRepairReport?: () => unknown })
          .getLastToolProtocolRepairReport === 'function'
          ? (cachedForHeal as { getLastToolProtocolRepairReport: () => Record<string, unknown> })
            .getLastToolProtocolRepairReport()
          : {};
        log.warn('repaired tool protocol before provider call', { session_id: maskedSessionId, ...report });
      }
    } catch (err) {
      // Advisory: a heal failure must not block the turn.
      log.warn('pre-turn tool protocol heal failed', { ...turn.turnLogContext, error: logErrorRef(err) });
    }
  }
  const rawEvents = runner.runStream({
    message,
    ...(maxToolCalls !== undefined ? { maxToolCalls } : {}),
    ...(suppressExecutionPlanInstructions !== undefined ? { suppressExecutionPlanInstructions } : {}),
    ...(resumeActiveTurn ? { resumeActiveTurn: true } : {}),
    signal: controller.signal,
    sandboxEnv,
    ...(workingDir ? { workingDir } : {}),
    ...(turnEphemeral ? { turnEphemeral } : {}),
    ...(images && images.length ? { images } : {}),
    ...(historyResources && historyResources.length ? { historyResources } : {}),
    ...(Object.keys(requestMetadata).length ? { requestMetadata } : {}),
    ...(cacheRetention ? { cacheRetention } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(drainSteer ? { drainSteer } : {}),
    ...(opts.onSteerApplied ? { onSteerApplied: opts.onSteerApplied } : {}),
  });
  return { rawEvents };
}

function createResultCapture(
  turn: Awaited<ReturnType<typeof createModelTurn>>,
  session: Awaited<ReturnType<typeof acquireModelSession>>,
  stream: Awaited<ReturnType<typeof createStreamState>>,
) {
  const { liveRunTimings, diagnostics, queueExecutionLifecycle, executionLifecycle, opts } = turn;
  const { assemblingToolCallIds, openToolIds, leasedToolProgress, resetIdle } = session;
  // Wrap raw events to capture the AgentRunResult for termination reporting and telemetry.
  async function* captureResult(events: AsyncIterable<import('#core-agent').AgentRunEvent>) {
    for await (const ev of events) {
      const liveNow = Date.now();
      if (liveRunTimings.phase === 'retry_wait' && ev.type !== 'retry') {
        transitionLiveRunTimings(liveRunTimings, 'provider', liveNow);
      }
      if (ev.type === 'context_status') {
        if (ev.phase.endsWith('_start')) {
          transitionLiveRunTimings(liveRunTimings, 'compaction', liveNow);
        } else if (liveRunTimings.phase === 'compaction') {
          transitionLiveRunTimings(liveRunTimings, 'provider', liveNow);
        }
      } else if (ev.type === 'retry') {
        transitionLiveRunTimings(liveRunTimings, 'retry_wait', liveNow);
      } else if (ev.type === 'tool_start' && session.toolDepth === 0) {
        transitionLiveRunTimings(liveRunTimings, 'tool', liveNow);
      }
      recordModelRawEventForLog(diagnostics, ev);
      if (ev.type === 'text_delta') {
        queueExecutionLifecycle('output', executionLifecycle
          ? () => executionLifecycle.event('output', { output: ev.text })
          : undefined);
      } else if (ev.type === 'tool_start') {
        const inputKeys = ev.input && typeof ev.input === 'object' && !Array.isArray(ev.input)
          ? Object.keys(ev.input as Record<string, unknown>).slice(0, 64)
          : [];
        let inputChars = 0;
        try { inputChars = JSON.stringify(ev.input ?? null).length; } catch { /* bounded metadata only */ }
        queueExecutionLifecycle('tool', executionLifecycle
          ? () => executionLifecycle.event('tool', {
            phase: 'use', tool: ev.name, callId: ev.id, inputKeys, inputChars,
          })
          : undefined);
      } else if (ev.type === 'tool_progress') {
        queueExecutionLifecycle('tool', executionLifecycle
          ? () => executionLifecycle.event('tool', {
            phase: ev.phase || 'progress', tool: ev.name, callId: ev.id,
            message: ev.message,
          })
          : undefined);
      } else if (ev.type === 'tool_end') {
        queueExecutionLifecycle('tool', executionLifecycle
          ? () => executionLifecycle.event('tool', {
            phase: 'result', tool: ev.name, callId: ev.id,
            resultChars: typeof ev.result === 'string' ? ev.result.length : 0,
            resultRef: ev.persistedOutput?.ref,
            isError: !!ev.isError,
            durationMs: ev.durationMs,
          })
          : undefined);
      } else if (ev.type === 'tool_delta') {
        queueExecutionLifecycle('tool', executionLifecycle
          ? () => executionLifecycle.event('tool', {
            phase: 'input', tool: ev.name, callId: ev.id, inputBytes: ev.inputBytes,
          })
          : undefined);
      } else if (ev.type === 'compaction') {
        queueExecutionLifecycle('event', executionLifecycle
          ? () => executionLifecycle.event('event', {
            eventType: ev.type, tokensBefore: ev.tokensBefore, tokensAfter: ev.tokensAfter,
            durationMs: ev.durationMs,
          })
          : undefined);
      } else if (ev.type !== 'done') {
        const { type: eventType, ...metadata } = ev;
        queueExecutionLifecycle('event', executionLifecycle
          ? () => executionLifecycle.event('event', { eventType, ...metadata })
          : undefined);
      }
      if (ev.type === 'done') stream.agentRunResult = ev.result;
      // Track tool-execution phase from the RAW events (stable discriminants)
      // so the idle watchdog uses the long window while a tool is in flight.
      // tool_start fires before the tool body awaits and tool_end after, so
      // toolDepth > 0 spans the whole (possibly silent) tool execution.
      else if (ev.type === 'text_delta') {
        session.modelTextStreamActive = true;
      } else if (ev.type === 'tool_delta') {
        session.modelTextStreamActive = false;
        assemblingToolCallIds.add(ev.id || 'stream_tool');
      } else if (ev.type === 'tool_start') {
        session.modelTextStreamActive = false;
        assemblingToolCallIds.clear();
        session.toolDepth += 1;
        if(ev.id)openToolIds.add(ev.id);
      } else if(ev.type==='tool_progress') {
        if(ev.id&&openToolIds.has(ev.id)&&opts.toolProgressLease?.(ev.id,ev.data))leasedToolProgress.set(ev.id,ev.data);
      } else if (ev.type === 'tool_end') {
        openToolIds.delete(ev.id);leasedToolProgress.delete(ev.id);
        session.modelTextStreamActive = false;
        assemblingToolCallIds.delete(ev.id || 'stream_tool');
        session.toolDepth = Math.max(0, session.toolDepth - 1);
        if (session.toolDepth === 0 && liveRunTimings.phase === 'tool') {
          transitionLiveRunTimings(liveRunTimings, 'provider', liveNow);
        }
      }
      // Some raw events intentionally do not map to visible UI events
      // (e.g. an empty tool-input delta before a large write_file argument).
      // They are still provider activity and must refresh the watchdog.
      resetIdle();
      yield ev;
    }
  }
  return { captureResult };
}

async function* forwardStreamEvents(
  turn: Awaited<ReturnType<typeof createModelTurn>>,
  session: Awaited<ReturnType<typeof acquireModelSession>>,
  stream: Awaited<ReturnType<typeof createStreamState>>,
  engine: Awaited<ReturnType<typeof buildModelRunner>>,
  provider: Awaited<ReturnType<typeof startModelStream>>,
  observer: Awaited<ReturnType<typeof createResultCapture>>,
): AsyncGenerator<StreamEvent> {
  const { sessionId, opts, userId, turnTag, runStartedAt, diagnostics } = turn;
  const { controller, resetIdle } = session;
  const { toolFailureEvent, recorder } = stream;
  const { built, skillDisplayNameById, agentDisplayNameById, providerId, modelId } = engine;
  const { rawEvents } = provider;
  const { captureResult } = observer;
  // The event mapper yields CogSeed-shape events and handles the
  // terminal final/error synthesis. We re-yield every event it produces,
  // resetting the idle timer on each one.
  let eventCount = 0;
  // N-05 visibility: time to the first stream event. "Request timed out." is
  // raised by the provider SDK, not by us, so the useful question is *where* a
  // slow turn spends its time — before the first byte (endpoint/network or a
  // pre-header stall) or between events mid-stream. The provider line below
  // makes that answer retrievable from the log alone.
  let firstStreamEventAt: number | null = null;
  if (built.completionPolicy) turn.canonicalObserver = createPostPolicyObserver(sessionId, async receipt => {
    try { await opts.onCanonicalToolResult?.(receipt); }
    catch (error) { turn.preserveUncommittedSession = true; throw error; }
  }, { async observe(event) {
    try { return await built.completionPolicy!.observe(event); }
    catch (error) { turn.preserveUncommittedSession = true; throw error; }
  } });
  const mappedEvents = mapCoreAgentEvents(captureResult(turn.canonicalObserver ? turn.canonicalObserver.events(rawEvents) : rawEvents), { userId, skillDisplayNameById, agentDisplayNameById });
  for await (const ev of stopStreamOnAbort(mappedEvents, controller.signal, turnTag)) {
    // The raw-event wrapper owns phase tracking. Reset here too because
    // mapped UI events can be synthesized from accumulated raw state.
    resetIdle();
    eventCount += 1;
    if (firstStreamEventAt === null) {
      firstStreamEventAt = Date.now();
      const firstByteMs = firstStreamEventAt - runStartedAt;
      // Compact, greppable line. The structured variant buried `ms` at the end of a
      // very long context spread, so the one number that answers "network or model?"
      // could not be extracted from the log (2026-10-13). Detail stays on the slow path.
      log.info(`model turn first byte ms=${firstByteMs}`);
      if (firstByteMs >= FIRST_BYTE_SLOW_MS) {
        log.warn('model turn slow to first byte', {
          ...turn.turnLogContext,
          ms: firstByteMs,
          provider: providerId,
          model: modelId,
        });
      }
    }
    let outgoing: StreamEvent = ev;
    // The mapper cannot see host breaker receipts and otherwise promotes
    // pre-tool narration to final (or emits a synthetic empty-response error).
    // Resolve that terminal event before any upstream consumer sees it.
    if (ev.type === 'final' || (ev.type === 'error' && ev.failureCode === 'empty_response')) {
      outgoing = toolFailureEvent() || ev;
    }
    if (outgoing.type === 'error' && !outgoing.aborted) {
      // The mapper owns explicit Core termination classification. Preserve
      // its deterministic receipt as lifecycle output instead of promoting
      // an earlier delta. Match metadata only, never tool output or prose.
      const terminationReason = (stream.agentRunResult as import('#core-agent').AgentRunResult | null)?.meta.terminationReason;
      if (terminationReason && outgoing.failureKind === 'runtime' && outgoing.failureCode === terminationReason) {
        stream.finalText = outgoing.text || stream.finalText;
      }
      stream.terminalFailureCode = outgoing.failureCode || 'model_stream_error';
      stream.terminalFailureKind = outgoing.failureKind || 'model';
      stream.terminalFailurePhase = outgoing.failurePhase || (stream.finalText ? 'model_text' : 'provider_wait');
      outgoing = {
        ...outgoing,
        failureKind: stream.terminalFailureKind,
        failureCode: stream.terminalFailureCode,
        failurePhase: stream.terminalFailurePhase,
      };
    }
    recordModelStreamEventForLog(diagnostics, outgoing);
    recorder.record(outgoing as any);
    if (outgoing.type === 'delta') stream.finalText += outgoing.text || '';
    if (outgoing.type === 'final') stream.finalText = outgoing.text || stream.finalText;
    if (outgoing.type === 'error') {
      stream.errText = outgoing.text || stream.errText;
      if (outgoing.aborted) stream.abortedFlag = true;
    }
    // NOTE: compaction summaries are deliberately NOT mined into cross-session
    // memory. That hook persisted transient task progress (the summary is
    // work-in-progress, not durable user facts) into MEMORY.md. Memory is now
    // written only by the explicit `cross_session_memory` tool.
    yield outgoing;
  }
  log.info('model turn stream drained', {
    ...turn.turnLogContext,
    mapped_events: eventCount,
    final_chars: stream.finalText.length,
    has_error: !!stream.errText,
    diagnostics: summarizeModelRunForLog(diagnostics),
  });

  if (session.externalAbort || session.directSessionAbort) {
    // mapCoreAgentEvents may have already yielded 'error: empty response'
    // for the short-circuit; tag the stream as aborted for the client.
    stream.abortedFlag = true;
    const abortEvent: StreamEvent = { type: 'error', text: 'aborted', aborted: true };
    recordModelStreamEventForLog(diagnostics, abortEvent);
    recorder.record(abortEvent as any);
    yield abortEvent;
  } else if (session.idleHit) {
    stream.errText = stream.errText || `Model exceeded ${session.idleHitWindow}s with no response (aborted)`;
    stream.terminalFailureCode = 'idle_timeout';
    stream.terminalFailureKind = 'model';
    stream.terminalFailurePhase = session.idleHitPhase;
    const idleEvent: StreamEvent = {
      type: 'error',
      text: stream.errText,
      failureKind: 'model',
      failureCode: 'idle_timeout',
      failurePhase: session.idleHitPhase,
    };
    recordModelStreamEventForLog(diagnostics, idleEvent);
    recorder.record(idleEvent as any);
    yield idleEvent;
  }
}

async function* reportStreamFailure(
  err: unknown,
  turn: Awaited<ReturnType<typeof createModelTurn>>,
  session: Awaited<ReturnType<typeof acquireModelSession>>,
  stream: Awaited<ReturnType<typeof createStreamState>>,
): AsyncGenerator<StreamEvent> {
  const { diagnostics } = turn;
  const { controller } = session;
  const { recorder } = stream;
  if (session.idleHit && !session.externalAbort && !session.directSessionAbort) {
    stream.errText = `Model exceeded ${session.idleHitWindow}s with no response (aborted)`;
    stream.terminalFailureCode = 'idle_timeout';
    stream.terminalFailureKind = 'model';
    stream.terminalFailurePhase = session.idleHitPhase;
    log.warn('model turn idle timeout surfaced after stream error', { ...turn.turnLogContext, error: logErrorSummary(err) });
    const idleEvent: StreamEvent = {
      type: 'error',
      text: stream.errText,
      failureKind: 'model',
      failureCode: 'idle_timeout',
      failurePhase: session.idleHitPhase,
    };
    recordModelStreamEventForLog(diagnostics, idleEvent);
    recorder.record(idleEvent as any);
    yield idleEvent;
  } else if (session.externalAbort || session.directSessionAbort || controller.signal.aborted) {
    stream.errText = 'aborted';
    stream.abortedFlag = true;
    log.info('model turn aborted', turn.turnLogContext);
    const abortEvent: StreamEvent = { type: 'error', text: stream.errText, aborted: true };
    recordModelStreamEventForLog(diagnostics, abortEvent);
    recorder.record(abortEvent as any);
    yield abortEvent;
  } else {
    stream.errText = (err as Error).message || String(err);
    stream.terminalFailureCode = stream.modelRunStarted ? 'model_stream_error' : 'model_preflight';
    stream.terminalFailureKind = stream.modelRunStarted ? 'model' : 'config';
    stream.terminalFailurePhase = stream.modelRunStarted ? 'provider_wait' : 'preflight';
    log.error('model turn stream error', { ...turn.turnLogContext, error: logErrorSummary(err) });
    const errorEvent: StreamEvent = {
      type: 'error',
      text: stream.errText,
      failureKind: stream.modelRunStarted ? 'model' : 'config',
      failureCode: stream.terminalFailureCode,
      failurePhase: stream.terminalFailurePhase,
    };
    recordModelStreamEventForLog(diagnostics, errorEvent);
    recorder.record(errorEvent as any);
    yield errorEvent;
  }
}

async function* finishModelStream(
  turn: Awaited<ReturnType<typeof createModelTurn>>,
  session: Awaited<ReturnType<typeof acquireModelSession>>,
  stream: Awaited<ReturnType<typeof createStreamState>>,
): AsyncGenerator<StreamEvent> {
  const {
    sessionId, abortSignal, receptionScope, ephemeralSession, maskedSessionId, diagnostics,
    queueExecutionLifecycle, executionLifecycle, runStartedAt, nested, idleTimeout, streamIdleTimeout,
    liveRunTimings
  } = turn;
  const { activeAbortEntry, onExternalAbort, releaseSlotOnce, releaseSessionOnce } = session;
  const { toolFailureEvent, recorder } = stream;
  removeActiveSessionAbort(sessionId, activeAbortEntry);
  if (session.idleTimer) clearTimeout(session.idleTimer);
  if (abortSignal) abortSignal.removeEventListener?.('abort', onExternalAbort);
  // Heal orphan tool_use in the cached session before releasing the
  // per-session lock. The PersistentSession instance is cached per
  // sessionId (session-store.ts) and survives across turns, so the
  // constructor's load-time heal doesn't fire again once a turn aborts
  // mid-tool-execution. Without this, the next turn would reuse a
  // memory-resident session whose last assistant message has an
  // unmatched tool_use — provider APIs silently hang on that shape,
  // which surfaces as a "thinking" state that never ends. Heal is idempotent and
  // a no-op on healthy sessions, so running it unconditionally every
  // persistent turn is safe. Reception and ephemeral runs have no cached local
  // session to heal: its in-memory transcript is discarded with the turn, so
  // the local session file is left untouched.
  if (!receptionScope && !ephemeralSession && !turn.preserveUncommittedSession) {
    try {
      const cached = await _getCachedSession(sessionId);
      if (cached && typeof (cached as { healAndPersist?: () => boolean }).healAndPersist === 'function') {
        if (cached.healAndPersist()) {
          const report = typeof (cached as { getLastToolProtocolRepairReport?: () => unknown }).getLastToolProtocolRepairReport === 'function'
            ? (cached as { getLastToolProtocolRepairReport: () => Record<string, unknown> }).getLastToolProtocolRepairReport()
            : {};
          const invalid = Number(report.synthesizedOrphanResults || 0) > 0
            || Number(report.droppedUnmatchedResults || 0) > 0;
          if (invalid) {
            log.warn('repaired invalid tool protocol after turn', { session_id: maskedSessionId, ...report });
          } else {
            log.info('normalized parallel tool results after turn', { session_id: maskedSessionId, ...report });
          }
        }
      }
    } catch (err) {
      log.warn('post-turn heal failed', { ...turn.turnLogContext, error: logErrorRef(err) });
    }
  }
  releaseSlotOnce('finally');
  releaseSessionOnce('finally');
  const breakerEvent = toolFailureEvent();
  if (breakerEvent) {
    stream.errText = breakerEvent.text || null;
    stream.terminalFailureCode = breakerEvent.failureCode || '';
    stream.terminalFailureKind = breakerEvent.failureKind;
    stream.terminalFailurePhase = breakerEvent.failurePhase;
    recordModelStreamEventForLog(diagnostics, breakerEvent);
    recorder.record(breakerEvent as any);
    yield breakerEvent;
  }
  // Cancellation wins even if an earlier terminal observation carried a
  // failure. Do not leak that stale failure classification into telemetry.
  const failureDetails = !stream.abortedFlag && stream.terminalFailureCode ? {
    failureKind: stream.terminalFailureKind,
    failureCode: stream.terminalFailureCode,
    failurePhase: stream.terminalFailurePhase,
  } : {};
  const doneEvent: StreamEvent = { type: 'done' };
  recordModelStreamEventForLog(diagnostics, doneEvent);
  const terminalStatus = stream.abortedFlag
    ? 'aborted'
    : (stream.errText ? (session.idleHit ? 'idle_timeout' : 'error') : (stream.finalText ? 'completed' : 'empty'));
  const sharedTerminalStatus = stream.abortedFlag
    ? 'cancelled'
    : (session.idleHit ? 'timed_out' : (stream.errText || !stream.finalText ? 'failed' : 'completed'));
  queueExecutionLifecycle('error', executionLifecycle && stream.terminalFailureCode && !stream.abortedFlag
    ? () => executionLifecycle.event('error', failureDetails)
    : undefined);
  queueExecutionLifecycle('terminal', executionLifecycle
    ? () => executionLifecycle.terminal({
      status: sharedTerminalStatus,
      sessionId,
      ...(stream.finalText ? { output: stream.finalText } : {}),
    })
    : undefined);
  await turn.executionLifecycleTail;
  yield agentRunResultEventForTelemetry({
    status: terminalStatus,
    durationMs: Date.now() - runStartedAt,
    providerId: diagnostics.provider || stream.activeProviderId,
    modelId: diagnostics.model || stream.activeModelId,
    toolCount: stream.activeToolCount,
    nested,
    idleWindowSec: session.idleHit ? session.idleHitWindow : undefined,
    idleTimeoutSec: idleTimeout,
    streamIdleTimeoutSec: streamIdleTimeout,
    timings: stream.agentRunResult?.meta.timings || snapshotLiveRunTimings(liveRunTimings),
    ...failureDetails,
    failurePhase: stream.abortedFlag ? liveRunFailurePhase(liveRunTimings.phase) : stream.terminalFailurePhase,
    usage: diagnostics.usage,
    firstTokenMs: diagnostics.firstTextDeltaMs,
    toolCalls: diagnostics.toolStarts > 0 ? diagnostics.toolStarts : undefined,
  });
  log.info('model turn finish', {
    ...turn.turnLogContext,
    status: terminalStatus,
    aborted: stream.abortedFlag,
    idle_hit: session.idleHit,
    idle_window_sec: session.idleHit ? session.idleHitWindow : undefined,
    final_chars: stream.finalText.length,
    has_error: !!stream.errText,
    error: stream.errText ? logErrorRef(new Error(stream.errText)) : undefined,
    diagnostics: summarizeModelRunForLog(diagnostics),
  });
  try { recorder.finish({ text: stream.finalText, aborted: stream.abortedFlag, error: stream.errText }); }
  catch (err) { log.warn('archive finish failed', { error: logErrorRef(err) }); }
  yield doneEvent;
}

/** Blocking chat — drains the stream and picks up the final/error event. */
export async function chatWithModel(opts: ChatOptions): Promise<ChatResult> {
  let finalText: string | null = null;
  let errText: string | null = null;
  let aborted = false;
  let partialText = '';
  for await (const ev of streamChatWithModel(opts)) {
    if (ev.type === 'final') finalText = ev.text || '';
    else if (ev.type === 'delta') partialText += ev.text || '';
    else if (ev.type === 'error' && !errText) errText = ev.text || '';
    if (ev.aborted) aborted = true;
  }
  if (aborted || errText) return { ok: false, text: finalText || partialText, error: errText || 'aborted', aborted };
  if (finalText) return { ok: true, text: finalText, error: '', aborted: false };
  return { ok: false, text: '', error: errText || 'unknown error', aborted };
}
