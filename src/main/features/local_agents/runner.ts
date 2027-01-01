/**
 * Run a local CLI agent for one dispatch.
 *
 * Invariants:
 *   - Single spawn entry point for the whole project. `bus.ts` must
 *     route here; `features/*` must not call `child_process.spawn`
 *     directly for CLI agents.
 *   - Pre-flight `detectOne` re-probes the binary even if the cached
 *     entry says available — the user might have uninstalled it
 *     mid-conversation. A miss yields `done({status: 'missing_cli'})`
 *     before any persistence happens.
 *   - Persistence wraps every backend event so `events.jsonl` is the
 *     authoritative replay log. Output text is also appended to
 *     output.txt as it streams; the final body lands in meta.json.
 *   - The runner never throws on the happy path; failures are reported
 *     through the same `onEvent({type:'done', status:'failed', ...})`
 *     channel so the caller has a single completion contract.
 */

import * as path from 'node:path';
import { createLogger } from '../../logger.js';
import { logErrorRef, logErrorSummary, logPathRef, maskId } from '../../util/log-redact.js';
import { detectOne, type LocalCliEntry, type LocalCliType } from './registry.js';
import { claudeBackend } from './backends/claude.js';
import { codexBackend } from './backends/codex.js';
import { openclawBackend } from './backends/openclaw.js';
import { opencodeBackend } from './backends/opencode.js';
import { hermesBackend } from './backends/hermes.js';
import { workbuddyBackend } from './backends/workbuddy.js';
import { dshBackend } from './backends/dsh.js';
import { zcodeBackend } from './backends/zcode.js';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { type LocalBackend, type LocalEvent, killProcessTree } from './backends/base.js';
import {
  registerPromotedRun,
  settlePromotedRun,
} from './background_run_registry.js';
import { resolveCliProviderEnv } from './provider_env.js';
import * as persist from './persist.js';
import { sessionToolResultsDir } from '../../paths.js';
import { maybeSpillToolResult, toolResultRefForPath } from '../../util/tool-result-cap.js';
import {
  createBackgroundRun,
  updateBackgroundRun,
  type BackgroundRunRecord,
  type BackgroundRunStatus,
} from './background_runs.js';
import type { ExecutionKind, ExecutionLifecycleSink } from '../execution-records.js';
import type { PreparedExecutionContext } from '../p3394/execution-context.js';
import { isPathAllowed } from '../../util/path-sandbox.js';
import { assertAgentChatDispatchable } from '../agent-dispatch-policy.js';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store.js';

const log = createLogger('local-agents:runner');
export {
  startManagedStdioProcess,
  type ManagedStdioProcess,
  type ManagedStdioProcessOptions,
} from '../../util/managed-stdio-process.js';

/** Hard wall-clock cap for a single CLI dispatch — zombie insurance
 *  only. The hang detector is the idle-kill below, so this can be
 *  generous: healthy coding dispatches routinely pass 20 minutes
 *  (builds, model downloads, renders). The old 20-min value doubled as
 *  the hang detector and killed an actively-working 20-min claude turn
 *  (run 1dffe7c48d18). Override via COGSEED_LOCAL_AGENT_TIMEOUT_MS. */
const DEFAULT_TIMEOUT_MS = 2 * 60 * 60 * 1000;

/** Backends with no mid-run event stream can't be idle-killed (silence
 *  is normal for them), so they keep a long-but-bounded wall-clock cap
 *  as their only hang bound. */
const BACKEND_TIMEOUT_MS: Partial<Record<LocalCliType, number>> = {
  openclaw: 60 * 60 * 1000,
};

function resolveTimeoutMs(cli: LocalCliType): number {
  const fallback = BACKEND_TIMEOUT_MS[cli] ?? DEFAULT_TIMEOUT_MS;
  const raw = process.env.COGSEED_LOCAL_AGENT_TIMEOUT_MS;
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1000) return fallback;
  return n;
}

/** Kill the CLI when it emits NO events for this long. This is the
 *  actual hang detector (vs the wall cap above). Long quiet stretches
 *  can be real during long-running tool calls, so the default stays
 *  comfortably above them.
 *  Override via COGSEED_LOCAL_AGENT_IDLE_KILL_MS; 0 disables. */
const DEFAULT_IDLE_KILL_MS = 30 * 60 * 1000;

/** Idle-kill is meaningless for backends that emit nothing mid-run
 *  (their silence carries no hang signal) — disable it there and rely
 *  on the per-backend wall cap instead. */
const BACKEND_IDLE_KILL_DISABLED: Partial<Record<LocalCliType, boolean>> = {
  openclaw: true,
};

function resolveIdleKillMs(cli: LocalCliType): number | undefined {
  if (BACKEND_IDLE_KILL_DISABLED[cli]) return undefined;
  const raw = process.env.COGSEED_LOCAL_AGENT_IDLE_KILL_MS;
  if (raw !== undefined) {
    const n = Number(raw);
    if (Number.isFinite(n)) {
      if (n <= 0) return undefined;          // explicit disable
      if (n >= 60_000) return n;             // floor guards against drumming kills
    }
  }
  return DEFAULT_IDLE_KILL_MS;
}

/** How long the runner waits without seeing ANY backend event before
 *  emitting an `idle` heartbeat. The ticker below fires every
 *  `IDLE_TICK_MS`; the first emit happens once
 *  `now - lastEventAt > threshold`. Default 90 s because a thinking
 *  turn between tool calls runs ~10-40 s — 90 s comfortably skips real
 *  activity and catches genuine stalls. */
const DEFAULT_IDLE_MS = 90 * 1000;
const DEFAULT_IDLE_TICK_MS = 30 * 1000;
/** Lower bound on user-supplied / backend-supplied idle thresholds so a
 *  misconfigured value can't drum the rail every second. Tests can
 *  shrink this through `COGSEED_LOCAL_AGENT_IDLE_MIN_MS` to exercise the
 *  heartbeat at a manageable speed; production never sets it. */
const MIN_IDLE_MS_DEFAULT = 30 * 1000;

function envNum(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function resolveIdleMs(backendHint: number | undefined): number {
  const minMs = envNum('COGSEED_LOCAL_AGENT_IDLE_MIN_MS') ?? MIN_IDLE_MS_DEFAULT;
  const candidates: Array<number | undefined> = [
    backendHint,
    envNum('COGSEED_LOCAL_AGENT_IDLE_MS'),
  ];
  for (const c of candidates) {
    if (c !== undefined && c >= minMs) return c;
  }
  return Math.max(DEFAULT_IDLE_MS, minMs);
}

function resolveIdleTickMs(idleMs: number): number {
  // Tick at most every 30 s; for very short thresholds (tests, or a
  // future short-idleMs backend) divide so the user sees ~3 pulses
  // before the threshold is reached.
  return Math.min(DEFAULT_IDLE_TICK_MS, Math.max(50, Math.floor(idleMs / 3)));
}

/** Default idle threshold per backend. Override only when the backend
 *  semantics deviate from "streams events through the turn"; openclaw
 *  emits no mid-run stream, so use the normal 90s/30s heartbeat cadence
 *  instead of the older 30s/10s cadence that was too noisy for long runs. */
const BACKEND_IDLE_MS: Partial<Record<LocalCliType, number>> = {
  openclaw: DEFAULT_IDLE_MS,
};

const BACKENDS: Partial<Record<LocalCliType, LocalBackend>> = {
  claude: claudeBackend,
  codex: codexBackend,
  openclaw: openclawBackend,
  opencode: opencodeBackend,
  hermes: hermesBackend,
  workbuddy: workbuddyBackend,
  dsh: dshBackend,
  zcode: zcodeBackend,
};

/** CLIs that can be held to a `read-only` session on their own: codex gets a
 *  scoped `readOnly` sandbox, claude gets a read/search tool surface plus
 *  denied tool permissions. Anything else would have to drop its bypass flags,
 *  which makes it block on an unanswerable permission prompt (see
 *  `resolveCliSandboxPosture` in `backends/base.ts`). */
const READ_ONLY_CAPABLE_CLIS: ReadonlySet<LocalCliType> = new Set<LocalCliType>(['codex', 'claude']);

/** CLIs whose one-shot path can expose a true zero-tool surface. Only Claude
 *  documents an empty `--tools` value plus strict MCP config; Codex/OpenCode
 *  can only be narrowed to read-only (still file/shell capable), so an analysis
 *  carrying source text must not fall back to them. */
const NO_TOOL_CAPABLE_CLIS: ReadonlySet<LocalCliType> = new Set<LocalCliType>(['claude']);

export function supportsNoTools(cli: LocalCliType): boolean {
  return NO_TOOL_CAPABLE_CLIS.has(cli);
}

function executionKindForCli(cli: LocalCliType): ExecutionKind {
  if (cli === 'codex') return 'codex';
  if (cli === 'openclaw') return 'openclaw';
  return 'local-agent';
}

function executionStatusForLocalStatus(
  status: RunCliAgentResult['status'],
): 'completed' | 'failed' | 'cancelled' | 'timed_out' {
  if (status === 'completed') return 'completed';
  if (status === 'cancelled') return 'cancelled';
  if (status === 'timeout') return 'timed_out';
  return 'failed';
}

function localEventMetadata(e: LocalEvent): Record<string, unknown> {
  const { type: _type, ...metadata } = e;
  if (typeof metadata.outputPath === 'string') {
    metadata.resultRef = `tool-result:${toolResultRefForPath(metadata.outputPath)}`;
    delete metadata.outputPath;
  }
  return metadata;
}

/** CLIs with a supported MCP-config injection path (claude:
 *  `--mcp-config`; codex: `-c mcp_servers.…`). Others run without the
 *  bridge until an injection mechanism exists for them. */
function _bridgeSupported(cli: LocalCliType): boolean {
  return cli === 'claude' || cli === 'codex' || cli === 'hermes';
}

/** Appended to the CLI agent's system prompt when the bridge is live.
 *  Runtime-generated (not a tracked prompt md); keep it to capability
 *  discovery — the tool descriptions carry the details. */
const BRIDGE_SYSTEM_PROMPT =
  'You are running inside CogSeed, the user\'s agent workspace. An MCP server named "cogseed" is '
  + 'connected: it lists and reads the user\'s CogSeed skills (cogseed_list_skills / cogseed_read_skill / '
  + 'cogseed_run_skill), reaches their connected services (cogseed_list_connector_tools / '
  + 'cogseed_call_connector_tool — calls may wait for the user to approve a permission prompt in '
  + 'CogSeed), and browses/searches their knowledge base (cogseed_kb_list / cogseed_kb_search / '
  + 'cogseed_kb_read). Prefer these '
  + 'tools when the task involves the user\'s skills, services, or library content.';

type LocalToolRunCounter = {
  use: number;
  result: number;
  other: number;
};

type LocalToolTimelineLogEntry = {
  seq: number;
  elapsedMs: number;
  tool: string;
  phase: 'use' | 'result' | 'other';
  call_id?: string;
  is_error?: boolean;
  output_chars?: number;
  spilled?: boolean;
};

type LocalEventTimelineLogEntry = {
  seq: number;
  elapsedMs: number;
  event: string;
  detail?: string;
};

export interface LocalAgentRunLogDiagnostics {
  startedAtMs: number;
  eventCount: number;
  eventTypes: Record<string, number>;
  textDeltaChars: number;
  thinkingChars: number;
  stderrLines: number;
  stderrChars: number;
  rawLines: number;
  rawChars: number;
  idleEvents: number;
  maxIdleStalledMs: number;
  permissionRequests: number;
  permissionAutoAllow: number;
  permissionAutoDeny: number;
  fileChangeEvents: number;
  fileChangePathCount: number;
  logLevels: Record<string, number>;
  toolEvents: number;
  toolResultEvents: number;
  spilledToolResults: number;
  toolCounts: Record<string, LocalToolRunCounter>;
  firstEventMs?: number;
  firstTextDeltaMs?: number;
  firstToolMs?: number;
  doneEventMs?: number;
  terminalStatus?: string;
  terminalError: boolean;
  usage?: Record<string, number>;
  toolTimeline: LocalToolTimelineLogEntry[];
  toolTimelineTruncated: number;
  eventTimeline: LocalEventTimelineLogEntry[];
  eventTimelineTruncated: number;
  textDeltaTimelineRecorded: boolean;
}

function finiteNumber(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function safeUsageForLog(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const allowed = new Set([
    'input', 'output', 'total',
    'inputTokens', 'outputTokens', 'totalTokens',
    'cacheRead', 'cacheCreate', 'cacheWrite',
    'cacheReadTokens', 'cacheWriteTokens',
    'costUsd', 'totalCostUsd',
  ]);
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!allowed.has(key)) continue;
    const n = finiteNumber(raw);
    if (n !== undefined) out[key] = n;
  }
  return Object.keys(out).length ? out : undefined;
}

export function createLocalAgentRunLogDiagnostics(nowMs = Date.now()): LocalAgentRunLogDiagnostics {
  return {
    startedAtMs: nowMs,
    eventCount: 0,
    eventTypes: {},
    textDeltaChars: 0,
    thinkingChars: 0,
    stderrLines: 0,
    stderrChars: 0,
    rawLines: 0,
    rawChars: 0,
    idleEvents: 0,
    maxIdleStalledMs: 0,
    permissionRequests: 0,
    permissionAutoAllow: 0,
    permissionAutoDeny: 0,
    fileChangeEvents: 0,
    fileChangePathCount: 0,
    logLevels: {},
    toolEvents: 0,
    toolResultEvents: 0,
    spilledToolResults: 0,
    toolCounts: {},
    terminalError: false,
    toolTimeline: [],
    toolTimelineTruncated: 0,
    eventTimeline: [],
    eventTimelineTruncated: 0,
    textDeltaTimelineRecorded: false,
  };
}

function noteElapsedOnce(target: LocalAgentRunLogDiagnostics, key: keyof LocalAgentRunLogDiagnostics, nowMs: number): void {
  if (target[key] !== undefined) return;
  (target as unknown as Record<string, unknown>)[key as string] = Math.max(0, nowMs - target.startedAtMs);
}

function localToolCounter(stats: LocalAgentRunLogDiagnostics, rawName: unknown): LocalToolRunCounter {
  const name = String(rawName || 'unknown').slice(0, 80) || 'unknown';
  if (!stats.toolCounts[name]) stats.toolCounts[name] = { use: 0, result: 0, other: 0 };
  return stats.toolCounts[name];
}

const MAX_TOOL_TIMELINE_LOG_ENTRIES = 80;
const MAX_EVENT_TIMELINE_LOG_ENTRIES = 120;

function safeToolNameForLog(rawName: unknown): string {
  return String(rawName || 'unknown').slice(0, 80) || 'unknown';
}

function safeLocalToolPhaseForLog(rawPhase: unknown): LocalToolTimelineLogEntry['phase'] {
  const phase = String(rawPhase || '');
  if (phase === 'use' || phase === 'result') return phase;
  return 'other';
}

function noteLocalToolTimelineForLog(stats: LocalAgentRunLogDiagnostics, e: LocalEvent, nowMs: number): void {
  if (stats.toolTimeline.length >= MAX_TOOL_TIMELINE_LOG_ENTRIES) {
    stats.toolTimelineTruncated += 1;
    return;
  }
  const phase = safeLocalToolPhaseForLog(e.phase);
  const entry: LocalToolTimelineLogEntry = {
    seq: stats.toolTimeline.length + stats.toolTimelineTruncated + 1,
    elapsedMs: Math.max(0, nowMs - stats.startedAtMs),
    tool: safeToolNameForLog(e.tool),
    phase,
  };
  const callId = e.callId;
  if (callId !== undefined && callId !== null && String(callId)) entry.call_id = maskId(callId);
  const isError = !!e.isError || !!e.error;
  if (isError) entry.is_error = true;
  if (phase === 'result') {
    if (typeof e.output === 'string') entry.output_chars = e.output.length;
    entry.spilled = !!e.outputPath;
  }
  stats.toolTimeline.push(entry);
}

function noteLocalEventTimelineForLog(
  stats: LocalAgentRunLogDiagnostics,
  event: string,
  nowMs: number,
  detail?: string,
): void {
  if (stats.eventTimeline.length >= MAX_EVENT_TIMELINE_LOG_ENTRIES) {
    stats.eventTimelineTruncated += 1;
    return;
  }
  stats.eventTimeline.push({
    seq: stats.eventTimeline.length + stats.eventTimelineTruncated + 1,
    elapsedMs: Math.max(0, nowMs - stats.startedAtMs),
    event,
    ...(detail ? { detail } : {}),
  });
}

function formatLocalEventTimelineEntryForLog(entry: LocalEventTimelineLogEntry): string {
  return [
    `#${entry.seq}`,
    `+${entry.elapsedMs}ms`,
    entry.event,
    entry.detail,
  ].filter(Boolean).join(' ');
}

function formatLocalToolTimelineEntryForLog(entry: LocalToolTimelineLogEntry): string {
  const parts = [
    `#${entry.seq}`,
    `+${entry.elapsedMs}ms`,
    entry.tool,
    entry.phase,
  ];
  if (entry.call_id) parts.push(`call=${entry.call_id}`);
  if (entry.is_error !== undefined) parts.push(`error=${entry.is_error ? 'true' : 'false'}`);
  if (entry.output_chars !== undefined) parts.push(`output_chars=${entry.output_chars}`);
  if (entry.spilled !== undefined) parts.push(`spilled=${entry.spilled ? 'true' : 'false'}`);
  return parts.join(' ');
}

export function recordLocalAgentEventForLog(stats: LocalAgentRunLogDiagnostics, e: LocalEvent, nowMs = Date.now()): void {
  if (!stats || !e) return;
  stats.eventCount += 1;
  stats.eventTypes[e.type] = (stats.eventTypes[e.type] || 0) + 1;
  noteElapsedOnce(stats, 'firstEventMs', nowMs);

  switch (e.type) {
    case 'process-info':
      noteLocalEventTimelineForLog(stats, 'process_info', nowMs, `pid=${finiteNumber(e.pid) ?? 'unknown'}`);
      break;
    case 'text-delta':
      stats.textDeltaChars += typeof e.text === 'string' ? e.text.length : 0;
      noteElapsedOnce(stats, 'firstTextDeltaMs', nowMs);
      if (!stats.textDeltaTimelineRecorded) {
        stats.textDeltaTimelineRecorded = true;
        noteLocalEventTimelineForLog(stats, 'text_delta', nowMs, `chars=${typeof e.text === 'string' ? e.text.length : 0}`);
      }
      break;
    case 'thinking':
      stats.thinkingChars += typeof e.text === 'string' ? e.text.length : 0;
      noteLocalEventTimelineForLog(stats, 'thinking', nowMs, `chars=${typeof e.text === 'string' ? e.text.length : 0}`);
      break;
    case 'stderr-line':
      stats.stderrLines += 1;
      stats.stderrChars += typeof e.line === 'string' ? e.line.length : 0;
      if (stats.stderrLines === 1) noteLocalEventTimelineForLog(stats, 'stderr_line', nowMs, `chars=${typeof e.line === 'string' ? e.line.length : 0}`);
      break;
    case 'raw-line':
      stats.rawLines += 1;
      stats.rawChars += typeof e.line === 'string' ? e.line.length : 0;
      if (stats.rawLines === 1) noteLocalEventTimelineForLog(stats, 'raw_line', nowMs, `chars=${typeof e.line === 'string' ? e.line.length : 0}`);
      break;
    case 'idle': {
      stats.idleEvents += 1;
      const stalledMs = finiteNumber(e.stalledMs) || 0;
      stats.maxIdleStalledMs = Math.max(stats.maxIdleStalledMs, stalledMs);
      noteLocalEventTimelineForLog(stats, 'idle', nowMs, `stalled_ms=${stalledMs}`);
      break;
    }
    case 'permission-request':
      stats.permissionRequests += 1;
      if (e.autoDecided === 'allow') stats.permissionAutoAllow += 1;
      if (e.autoDecided === 'deny') stats.permissionAutoDeny += 1;
      noteLocalEventTimelineForLog(
        stats,
        'permission_request',
        nowMs,
        `tool=${safeToolNameForLog(e.tool)} auto=${String(e.autoDecided || 'manual')}`,
      );
      break;
    case 'file-change':
      stats.fileChangeEvents += 1;
      stats.fileChangePathCount += Array.isArray(e.paths) ? e.paths.length : 0;
      noteLocalEventTimelineForLog(stats, 'file_change', nowMs, `paths=${Array.isArray(e.paths) ? e.paths.length : 0}`);
      break;
    case 'log': {
      const level = String(e.level || 'info').toLowerCase();
      stats.logLevels[level] = (stats.logLevels[level] || 0) + 1;
      noteLocalEventTimelineForLog(stats, 'log', nowMs, `level=${level}`);
      break;
    }
    case 'tool-event': {
      stats.toolEvents += 1;
      const counter = localToolCounter(stats, e.tool);
      const phase = String(e.phase || '');
      if (phase === 'use') counter.use += 1;
      else if (phase === 'result') {
        counter.result += 1;
        stats.toolResultEvents += 1;
        if (e.outputPath) stats.spilledToolResults += 1;
      } else {
        counter.other += 1;
      }
      noteLocalToolTimelineForLog(stats, e, nowMs);
      noteLocalEventTimelineForLog(stats, 'tool_event', nowMs, `tool=${safeToolNameForLog(e.tool)} phase=${safeLocalToolPhaseForLog(e.phase)}`);
      noteElapsedOnce(stats, 'firstToolMs', nowMs);
      break;
    }
    case 'status':
      stats.usage = safeUsageForLog(e.usage) || stats.usage;
      noteLocalEventTimelineForLog(stats, 'status', nowMs, `status=${String(e.status || '')}`);
      break;
    case 'done':
      noteElapsedOnce(stats, 'doneEventMs', nowMs);
      stats.terminalStatus = typeof e.status === 'string' ? e.status : stats.terminalStatus;
      stats.terminalError = !!e.error;
      stats.usage = safeUsageForLog(e.usage) || stats.usage;
      noteLocalEventTimelineForLog(stats, 'done', nowMs, `status=${String(e.status || '')} error=${e.error ? 'true' : 'false'}`);
      break;
    default:
      break;
  }
}

export function summarizeLocalAgentRunForLog(stats: LocalAgentRunLogDiagnostics, nowMs = Date.now()): Record<string, unknown> {
  return {
    durationMs: Math.max(0, nowMs - stats.startedAtMs),
    eventCount: stats.eventCount,
    eventTypes: stats.eventTypes,
    textDeltaChars: stats.textDeltaChars,
    thinkingChars: stats.thinkingChars,
    stderrLines: stats.stderrLines,
    stderrChars: stats.stderrChars,
    rawLines: stats.rawLines,
    rawChars: stats.rawChars,
    idleEvents: stats.idleEvents,
    maxIdleStalledMs: stats.maxIdleStalledMs,
    permissionRequests: stats.permissionRequests,
    permissionAutoAllow: stats.permissionAutoAllow,
    permissionAutoDeny: stats.permissionAutoDeny,
    fileChangeEvents: stats.fileChangeEvents,
    fileChangePathCount: stats.fileChangePathCount,
    logLevels: stats.logLevels,
    toolEvents: stats.toolEvents,
    toolResultEvents: stats.toolResultEvents,
    spilledToolResults: stats.spilledToolResults,
    toolNames: Object.keys(stats.toolCounts).sort(),
    toolCounts: stats.toolCounts,
    toolTimeline: stats.toolTimeline.map(formatLocalToolTimelineEntryForLog),
    toolTimelineTruncated: stats.toolTimelineTruncated,
    eventTimeline: stats.eventTimeline.map(formatLocalEventTimelineEntryForLog),
    eventTimelineTruncated: stats.eventTimelineTruncated,
    firstEventMs: stats.firstEventMs,
    firstTextDeltaMs: stats.firstTextDeltaMs,
    firstToolMs: stats.firstToolMs,
    doneEventMs: stats.doneEventMs,
    terminalStatus: stats.terminalStatus,
    terminalError: stats.terminalError,
    usage: stats.usage,
  };
}

export function localAgentRunContextForLog(opts: {
  uid?: string;
  cid?: string;
  agentId?: string;
  projectId?: string;
  cli?: LocalCliType;
  model?: string;
  customArgs?: readonly string[];
  resumeSessionId?: string;
  prompt?: string;
  cwd?: string;
  runId?: string;
  cliAvailable?: boolean;
  cliVersion?: string | null;
  bridgeSupported?: boolean;
  timeoutMs?: number;
  idleKillMs?: number;
  idleMs?: number;
}): Record<string, unknown> {
  return {
    run_id: maskId(opts.runId),
    user_id: maskId(opts.uid),
    cid: maskId(opts.cid),
    agent_id: maskId(opts.agentId),
    project_id: maskId(opts.projectId),
    cli: opts.cli,
    model: opts.model || undefined,
    cli_available: opts.cliAvailable,
    cli_version: opts.cliVersion || undefined,
    bridge_supported: opts.bridgeSupported,
    custom_arg_count: opts.customArgs?.length || 0,
    has_resume_session: !!opts.resumeSessionId,
    prompt_chars: String(opts.prompt || '').length,
    has_cwd: !!opts.cwd,
    cwd: opts.cwd ? logPathRef(opts.cwd) : undefined,
    timeout_ms: opts.timeoutMs,
    idle_kill_ms: opts.idleKillMs,
    idle_ms: opts.idleMs,
  };
}

export interface RunCliAgentOpts {
  uid: string;
  cid: string;
  agentId: string;
  /** CogSeed attempt correlation. Never forwarded as a CLI argument. */
  executionId?: string;
  /** Display name for permission dialogs; falls back to agentId. */
  agentName?: string;
  /** Conversation project scope, when the CLI turn belongs to a project. */
  projectId?: string;
  cli: LocalCliType;
  model?: string;
  customArgs?: string[];
  /** Per-task reasoning effort from the unified execution entry. Only
   *  forwarded by backends with a known switch (claude → MAX_THINKING_TOKENS
   *  env, codex → model_reasoning_effort config override); other CLIs
   *  ignore the field and keep their own configuration. */
  thinkingLevel?: 'off' | 'low' | 'high';
  /** Optional synthetic custom-provider id bound to this CLI Agent. */
  cliProviderId?: string;
  /** If set, the dispatch resumes a CLI-side session (claude
   *  `--resume <id>`) and the caller has already trimmed the prompt
   *  to "just the new turn" content — the CLI provides the prior
   *  context out of its own memory. The backend ignores the field
   *  when it doesn't support resume. */
  resumeSessionId?: string;
  /** Host-only source fence; propagated to the original backend transport. */
  beforeDispatch?: () => void;
  prompt: string;
  cwd: string;
  signal: AbortSignal;
  /** Optional host orchestration tools exposed through cogseed-bridge. */
  bridgeOrchestration?: import('./bridge').BridgeOrchestrationTools;
  /** Optional shared execution recorder. Absent keeps legacy behavior. */
  executionLifecycle?: ExecutionLifecycleSink;
  /** Prepared receipt-bound prompt/root/permission context. */
  preparedContext?: PreparedExecutionContext;
  /** Internal one-shot calls (e.g. onboarding cognition extraction) may pass
   *  a synthetic agent id that is not a registered user Agent. Those callers
   *  opt out of the chat-dispatch policy check explicitly; ordinary dispatch
   *  keeps the assertion. */
  skipDispatchCheck?: boolean;
  /** Accept a wall-clock / idle deadline as a promotion instead of a kill: the
   *  CLI keeps running, this turn returns a `background` handle, and the record
   *  under `local/background_runs` follows the run to its real ending. Opt-in —
   *  internal callers (import / capture / extraction) keep the killing default. */
  promoteOnDeadline?: boolean;
  /** `none` requires a zero-tool surface (no shell/files/skills/MCP). Used for
   *  analyses whose prompt may contain user source text. Unsupported CLIs are
   *  refused before any run record is created. */
  toolPolicy?: 'default' | 'none';
  /** Forwarded each backend event verbatim, after persistence. */
  onEvent: (e: LocalEvent) => void;
}

export interface RunCliAgentResult {
  runId: string;
  status: 'completed' | 'failed' | 'cancelled' | 'timeout' | 'missing_cli' | 'background';
  output?: string;
  error?: string;
  cliError?: LocalCliEntry['error'];
  cliPath?: string;
  cliVersion?: string;
  /** Real external CLI session/thread id returned by the backend. */
  sessionId?: string;
  /** Set when a deadline was accepted as a promotion instead of a kill: the CLI
   *  is still working, its output keeps filling `outputPath`, and the background
   *  record under `local/background_runs` tracks its ending. */
  background?: {
    runId: string;
    outputPath: string;
    promotedBy: 'wall' | 'idle';
  };
}

const PERSONAL_WORKSPACE_UNSUPPORTED = 'E_LOCAL_AGENT_PERSONAL_SCOPE_UNSUPPORTED: local CLI cannot enforce the original personal workspace';

function isScopedPersonalConversation(conversation: {
  personal_bot_agent_id?: string; space_id?: string; project_id?: string;
} | null | undefined): boolean {
  return Boolean(conversation?.personal_bot_agent_id && (conversation.space_id || conversation.project_id));
}

/** Backend terminal statuses map onto the background-run vocabulary one to one;
 *  an unknown status must not masquerade as success. */
function backgroundStatusFor(status: RunCliAgentResult['status']): BackgroundRunStatus {
  switch (status) {
    case 'completed': return 'completed';
    case 'cancelled': return 'cancelled';
    case 'timeout': return 'timeout';
    default: return 'failed';
  }
}

export async function run(opts: RunCliAgentOpts): Promise<RunCliAgentResult> {
  // The typed contract requires a signal; internal callers are JS/dynamic
  // imports and may omit it. A missing signal must not become a TypeError in
  // the cancellation check below.
  const signal = opts.signal ?? new AbortController().signal;
  const toolPolicy = opts.toolPolicy === 'none' ? 'none' : 'default';
  if (toolPolicy === 'none' && !supportsNoTools(opts.cli)) {
    const error = `E_LOCAL_AGENT_NO_TOOL_UNSUPPORTED: ${opts.cli} cannot be held to a zero-tool session`;
    opts.onEvent({ type: 'done', status: 'failed', error });
    return { runId: '', status: 'failed', error };
  }
  const customArgs = toolPolicy === 'none' ? undefined : opts.customArgs;
  const resumeSessionId = toolPolicy === 'none' ? undefined : opts.resumeSessionId;
  if (!opts.skipDispatchCheck) {
    await assertAgentChatDispatchable(opts.uid, opts.agentId);
  }
  const block = (error: string): RunCliAgentResult => {
    opts.onEvent({ type: 'done', status: 'failed', error, blocked: true });
    return { runId: '', status: 'failed', error };
  };
  let guardSource: (() => void) | undefined;
  if (toolPolicy === 'default' && opts.cid) {
    try {
      const account = captureSessionAccountGuard(opts.uid);
      const { getConversationSourceSnapshot, captureConversationSourceScopeGuard } = await import('../chats');
      const source = await getConversationSourceSnapshot(opts.uid, opts.cid);
      account();
      // A cwd or a read-only flag cannot bound the CLI's actual reads. The
      // existing supported zero-tool analysis path has no filesystem surface.
      if (isScopedPersonalConversation(source?.conversation)) return block(PERSONAL_WORKSPACE_UNSUPPORTED);
      if (source) {
        const current = captureConversationSourceScopeGuard(opts.uid, source.conversation);
        guardSource = () => { account(); current(); };
        guardSource();
      }
    } catch {
      return block('E_LOCAL_AGENT_CONVERSATION_SCOPE_UNAVAILABLE: original conversation authority is unavailable');
    }
  }
  const beforeDispatch = guardSource || opts.beforeDispatch ? () => {
    guardSource?.();
    opts.beforeDispatch?.();
  } : undefined;

  if (opts.preparedContext) {
    const roots = opts.preparedContext.permissionMode === 'read-only' ? opts.preparedContext.readOnlyRoots : [...opts.preparedContext.writableRoots, ...opts.preparedContext.readOnlyRoots];
    if (opts.prompt !== opts.preparedContext.prompt || !isPathAllowed(opts.cwd, roots)) {
      const error = 'prepared execution context denied prompt or working directory';
      opts.onEvent({ type: 'done', status: 'failed', error, blocked: true });
      return { runId: '', status: 'failed', error };
    }
  }
  const backend = BACKENDS[opts.cli];
  let runLogContext = localAgentRunContextForLog({
    uid: opts.uid,
    cid: opts.cid,
    agentId: opts.agentId,
    projectId: opts.projectId,
    cli: opts.cli,
    model: opts.model,
    customArgs,
    resumeSessionId,
    prompt: opts.prompt,
    cwd: opts.cwd,
    bridgeSupported: _bridgeSupported(opts.cli),
  });
  let lifecycleTail = Promise.resolve();
  const queueLifecycle = (label: string, task: (() => Promise<unknown>) | undefined): void => {
    if (!task) return;
    lifecycleTail = lifecycleTail
      .then(() => task())
      .then(() => undefined)
      .catch((err) => {
        log.warn('execution lifecycle callback failed', {
          ...runLogContext,
          phase: label,
          error: logErrorRef(err),
        });
      });
  };
  const flushLifecycle = (): Promise<void> => lifecycleTail;
  const lifecycleStart = {
    kind: executionKindForCli(opts.cli),
    ...(resumeSessionId ? { sessionId: resumeSessionId } : {}),
    conversationId: opts.cid,
    agentId: opts.agentId,
    cli: opts.cli,
  };
  queueLifecycle('queued', opts.executionLifecycle
    ? () => opts.executionLifecycle!.queued(lifecycleStart)
    : undefined);

  if (!backend) {
    log.warn('local agent backend missing', runLogContext);
    const err = `local CLI backend not implemented: ${opts.cli}`;
    opts.onEvent({ type: 'done', status: 'failed', error: err });
    queueLifecycle('terminal', opts.executionLifecycle
      ? () => opts.executionLifecycle!.terminal({ status: 'failed' })
      : undefined);
    await flushLifecycle();
    return { runId: '', status: 'failed', error: err };
  }

  // Pre-flight probe (cache-busting). A user might have uninstalled
  // the CLI between create-time detection and now.
  const entry = await detectOne(opts.cli);
  if (!entry.available || !entry.path) {
    const result = await _missing(opts, entry);
    queueLifecycle('terminal', opts.executionLifecycle
      ? () => opts.executionLifecycle!.terminal({ status: 'failed' })
      : undefined);
    await flushLifecycle();
    return result;
  }

  const timeoutMs = resolveTimeoutMs(opts.cli);
  const idleKillMs = resolveIdleKillMs(opts.cli);
  const idleThresholdMs = resolveIdleMs(BACKEND_IDLE_MS[opts.cli]);

  const handle = await persist.start(opts.uid, {
    agentId: opts.agentId,
    cid: opts.cid,
    cli: opts.cli,
    model: opts.model,
    cliPath: entry.path,
    prompt: opts.prompt,
  });
  const startedAtMs = Date.now();
  const runDiagnostics = createLocalAgentRunLogDiagnostics(startedAtMs);
  const startedAtIso = new Date(startedAtMs).toISOString();
  runLogContext = localAgentRunContextForLog({
    uid: opts.uid,
    cid: opts.cid,
    agentId: opts.agentId,
    projectId: opts.projectId,
    cli: opts.cli,
    model: opts.model,
    customArgs,
    resumeSessionId,
    prompt: opts.prompt,
    cwd: opts.cwd,
    runId: handle.runId,
    cliAvailable: entry.available,
    cliVersion: entry.version,
    bridgeSupported: _bridgeSupported(opts.cli),
    timeoutMs,
    idleKillMs,
    idleMs: idleThresholdMs,
  });
  log.info('local agent run start', runLogContext);
  queueLifecycle('started', opts.executionLifecycle
    ? () => opts.executionLifecycle!.started(lifecycleStart)
    : undefined);

  const events = collectRunEvents(opts, handle, runDiagnostics, queueLifecycle);
  const { onEvent } = events;

  // Idle ticker — purely informational; never kills the process itself.
  // Killing is the backend watchdog's job (idle-kill at `idleKillMs` +
  // wall cap, see resolveIdleKillMs/resolveTimeoutMs above); this
  // threshold sits far below the kill window so the user sees a steady
  // drumbeat ("○ no output for 30s" repeated) well before any kill,
  // rather than a single heartbeat that ages out.
  const idleTickMs = resolveIdleTickMs(idleThresholdMs);
  const idleTimer = setInterval(() => {
    if (events.terminal) return;  // run already finished, don't keep pulsing
    const stalledMs = Date.now() - events.lastEventAt;
    if (stalledMs > idleThresholdMs) {
      onEvent({ type: 'idle', stalledMs });
    }
  }, idleTickMs);
  if (typeof idleTimer.unref === 'function') idleTimer.unref();

  const bridge = await openAgentBridge(toolPolicy, opts, handle, runLogContext);

  // Promotion state (B) lives outside the try so the finally can consult it: a
  // promoted run must NOT get the bridge torn down under it.
  let promoted: { kind: 'wall' | 'idle'; idleMs: number } | null = null;
  let acceptDeadline: ((kind: 'wall' | 'idle', idleMs: number, child: ChildProcessWithoutNullStreams) => boolean) | undefined;
  // A promoted run outlives this turn, so the only way to stop it later is the
  // child the watchdog hands us at promotion time (see background_run_registry).
  let promotedChild: ChildProcessWithoutNullStreams | null = null;
  const promotionGate = new Promise<{ kind: 'wall' | 'idle'; idleMs: number }>((resolve) => {
    acceptDeadline = (kind, idleMs, child) => { promotedChild = child; resolve({ kind, idleMs }); return true; };
  });
  const closeBridge = async (): Promise<void> => {
    if (!bridge) return;
    try { await bridge.close(); }
    catch (err) { log.warn('bridge close failed', { ...runLogContext, error: logErrorRef(err) }); }
  };

  try {
    const { backendRun } = await startAgentBackend({
      opts, runLogContext, toolPolicy, signal, beforeDispatch, backend, entry, customArgs,
      resumeSessionId, onEvent, timeoutMs, idleKillMs, bridge, acceptDeadline, events
    });

    // A deadline is a decision point: when the watchdog accepted it, hand the turn
    // back now. The CLI keeps working, its own stream consumers keep draining into
    // the persisted output, and the continuation below owns the run's ending.
    const raced = await Promise.race([backendRun.then(() => null), promotionGate]);
    if (raced) {
      promoted = raced;
      return promoteBackgroundRun({
      raced, handle, opts, entry, promotedChild, startedAtMs, runLogContext, onEvent, backendRun,
      closeBridge, idleTimer, timeoutMs, events
    });
    }
    // Not promoted: the ordinary path, unchanged — including the bridge teardown
    // in the finally below.
    await backendRun;
  } catch (err) {
    const msg = (err as Error).message || String(err);
    log.error('local agent backend threw', { ...runLogContext, error: logErrorSummary(err) });
    if (!events.terminal) {
      onEvent({ type: 'done', status: 'failed', error: msg });
    }
  } finally {
    if (!promoted) await closeBridge();
  }

  return await finalizeAgentRun({
    idleTimer, onEvent, handle, startedAtMs, runLogContext, runDiagnostics, queueLifecycle, opts,
    flushLifecycle, events
  });
}

async function finalizeAgentRun({
  idleTimer, onEvent, handle, startedAtMs, runLogContext, runDiagnostics, queueLifecycle, opts,
  flushLifecycle, events
}: {
  idleTimer: NodeJS.Timeout;
  onEvent: (e: LocalEvent) => void;
  handle: persist.RunHandle;
  startedAtMs: number;
  runLogContext: Record<string, unknown>;
  runDiagnostics: LocalAgentRunLogDiagnostics;
  queueLifecycle: (label: string, task: (() => Promise<unknown>) | undefined) => void;
  opts: RunCliAgentOpts;
  flushLifecycle: () => Promise<void>;
  events: ReturnType<typeof collectRunEvents>;
}): Promise<RunCliAgentResult> {
  let { terminal, streamedOutput } = events;
  clearInterval(idleTimer);

  // Backends are required to emit a `done` — if missing, treat as
  // failure so callers don't hang on an absent terminal event.
  if (!terminal) {
    onEvent({ type: 'done', status: 'failed', error: 'backend exited without terminal event' });
    terminal = { status: 'failed', error: 'backend exited without terminal event' };
  }

  const finalOutput = terminal.output ?? streamedOutput;
  const endedAtMs = Date.now();
  await persist.finalize(handle, {
    status: terminal.status,
    output: finalOutput,
    error: terminal.error,
    sessionId: terminal.sessionId,
    durationMs: endedAtMs - startedAtMs,
  });
  log.info('local agent run finish', {
    ...runLogContext,
    status: terminal.status,
    output_chars: finalOutput?.length ?? 0,
    has_error: !!terminal.error,
    error: terminal.error ? logErrorRef(new Error(terminal.error)) : undefined,
    duration_ms: endedAtMs - startedAtMs,
    diagnostics: summarizeLocalAgentRunForLog(runDiagnostics, endedAtMs),
  });
  queueLifecycle('terminal', opts.executionLifecycle
    ? () => opts.executionLifecycle!.terminal({
      status: executionStatusForLocalStatus(terminal!.status),
      ...(terminal!.sessionId ? { sessionId: terminal!.sessionId } : {}),
      ...(finalOutput !== undefined ? { output: finalOutput } : {}),
    })
    : undefined);
  await flushLifecycle();
  return {
    runId: handle.runId,
    status: terminal.status,
    output: finalOutput,
    error: terminal.error,
    ...(terminal.sessionId ? { sessionId: terminal.sessionId } : {}),
  };
}

function promoteBackgroundRun({
  raced, handle, opts, entry, promotedChild, startedAtMs, runLogContext, onEvent, backendRun,
  closeBridge, idleTimer, timeoutMs, events
}: {
  raced: { kind: 'wall' | 'idle'; idleMs: number };
  handle: persist.RunHandle;
  opts: RunCliAgentOpts;
  entry: import('./registry').LocalCliEntry;
  promotedChild: ChildProcessWithoutNullStreams;
  startedAtMs: number;
  runLogContext: Record<string, unknown>;
  onEvent: (e: LocalEvent) => void;
  backendRun: Promise<void>;
  closeBridge: () => Promise<void>;
  idleTimer: NodeJS.Timeout;
  timeoutMs: number;
  events: ReturnType<typeof collectRunEvents>;
}): RunCliAgentResult {
  const promotedRecord: BackgroundRunRecord = {
    runId: handle.runId,
    kind: 'local-cli',
    cli: opts.cli,
    uid: opts.uid,
    cwd: opts.cwd,
    argv: [entry.path],
    pid: promotedChild?.pid ?? null,
    startedAt: new Date(startedAtMs).toISOString(),
    promotedBy: raced.kind,
    outputPath: handle.outputPath,
    resultRef: `tool-result:${toolResultRefForPath(handle.outputPath)}`,
    status: 'running',
    updatedAt: new Date().toISOString(),
  };
  createBackgroundRun(promotedRecord);
  if (promotedChild) {
    const survivor = promotedChild;
    registerPromotedRun({
      runId: handle.runId,
      uid: opts.uid,
      cli: opts.cli,
      pid: survivor.pid ?? null,
      stop: () => {
        try { killProcessTree(survivor, 'SIGKILL'); }
        catch (err) { log.warn('promoted run stop failed', { ...runLogContext, error: logErrorRef(err) }); }
      },
    });
  }
  onEvent({
    type: 'log',
    level: 'warn',
    message: `promoted to background (${raced.kind} deadline): run ${handle.runId}; output keeps filling ${handle.outputPath}`,
  });
  // Detached: nothing awaits this continuation. It settles the persisted run
  // and the record once the CLI really exits, and owns the bridge teardown.
  void backendRun.then(async () => {
    try {
      await closeBridge();
      const { terminal, streamedOutput } = events;
      const status = terminal?.status ?? 'timeout';
      const output = terminal?.output ?? streamedOutput;
      await persist.finalize(handle, {
        status,
        ...(output !== undefined ? { output } : {}),
        ...(terminal?.error ? { error: terminal.error } : {}),
        ...(terminal?.sessionId ? { sessionId: terminal.sessionId } : {}),
        durationMs: Date.now() - startedAtMs,
      });
      updateBackgroundRun(opts.uid, handle.runId, {
        status: backgroundStatusFor(status),
        outputPath: handle.outputPath,
        ...(terminal?.error ? { error: terminal.error } : {}),
      });
      settlePromotedRun(handle.runId);
    } catch (err) {
      log.warn('promoted run finalize failed', { ...runLogContext, error: logErrorRef(err) });
      updateBackgroundRun(opts.uid, handle.runId, {
        status: 'failed',
        error: (err as Error).message || String(err),
      });
      settlePromotedRun(handle.runId);
    }
  });
  clearInterval(idleTimer);
  return {
    runId: handle.runId,
    status: 'background',
    ...(events.streamedOutput ? { output: events.streamedOutput } : {}),
    error: `moved to background after ${raced.kind === 'idle' ? `${raced.idleMs}ms without activity` : `the ${timeoutMs}ms wall-clock cap`}; the CLI keeps running and its output stays at ${handle.outputPath}`,
    background: { runId: handle.runId, outputPath: handle.outputPath, promotedBy: raced.kind },
  };
}

async function startAgentBackend({
  opts, runLogContext, toolPolicy, signal, beforeDispatch, backend, entry, customArgs,
  resumeSessionId, onEvent, timeoutMs, idleKillMs, bridge, acceptDeadline, events
}: {
  opts: RunCliAgentOpts;
  runLogContext: Record<string, unknown>;
  toolPolicy: "none" | "default";
  signal: AbortSignal;
  beforeDispatch: () => void;
  backend: import('./backends/base').LocalBackend;
  entry: import('./registry').LocalCliEntry;
  customArgs: string[];
  resumeSessionId: string;
  onEvent: (e: LocalEvent) => void;
  timeoutMs: number;
  idleKillMs: number;
  bridge: import('./bridge').BridgeHandle | null;
  acceptDeadline: (kind: "wall" | "idle", idleMs: number, child: ChildProcessWithoutNullStreams) => boolean;
  events: ReturnType<typeof collectRunEvents>;
}) {
  const providerEnv = resolveCliProviderEnv(opts.uid, opts.cli, opts.cliProviderId);
  if (providerEnv) {
    log.info('local agent provider env injected', {
      ...runLogContext,
      cli_provider: maskId(opts.cliProviderId || ''),
      env_keys: Object.keys(providerEnv).join(','),
    });
  }
  // This executor can run arbitrary nested CLI/Skill actions. Derive scope
  // from the host conversation, never from CLI-produced labels or prompts.
  const { getConversation } = await import('../chats');
  const conversation = opts.cid ? await getConversation(opts.uid, opts.cid) : undefined;
  if (toolPolicy === 'default' && isScopedPersonalConversation(conversation)) {
    throw new Error(PERSONAL_WORKSPACE_UNSUPPORTED);
  }
  if (signal.aborted) throw new Error('local action cancelled');
  // A `read-only` run (review / scan / import) must not let the child CLI
  // change the workspace. Only codex (scoped `readOnly` sandbox) and claude
  // (read-only tool surface + denied tool permissions) can be held to that;
  // for every other CLI the only way to keep the flag would be to remove its
  // bypass flags, which makes it block on an unanswerable permission prompt
  // and hang the run. Refuse here — the single dispatch path — rather than
  // silently granting write access in a read-only session.
  const readOnlyRun = opts.preparedContext?.permissionMode === 'read-only';
  if (readOnlyRun && !READ_ONLY_CAPABLE_CLIS.has(opts.cli)) {
    throw new Error(
      `E_LOCAL_AGENT_READ_ONLY_UNSUPPORTED: ${opts.cli} cannot be held to a read-only session yet `
      + '(no sandbox or tool-surface scoping); run this task with a CLI that supports it or switch the session out of read-only',
    );
  }
  beforeDispatch?.();
  const backendRun = backend.run({
    ...(beforeDispatch ? { beforeDispatch } : {}),
    binPath: entry.path,
    prompt: opts.prompt,
    cwd: opts.cwd,
    model: opts.model,
    customArgs,
    ...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
    resumeSessionId,
    signal,
    toolPolicy,
    onEvent,
    timeoutMs,
    idleKillMs,
    ...(providerEnv ? { providerEnv } : {}),
    ...(opts.preparedContext ? { executionContext: { sessionId: opts.preparedContext.sessionId, ...(opts.preparedContext.contextId ? { contextId: opts.preparedContext.contextId } : {}), readOnlyRoots: [...opts.preparedContext.readOnlyRoots], writableRoots: [...opts.preparedContext.writableRoots], permissionMode: opts.preparedContext.permissionMode, receiptId: opts.preparedContext.receiptId } } : {}),
    // Activity clock for the backend's idle-kill watchdog. Reads the
    // same `lastEventAt` the idle heartbeat uses (self-emitted idle
    // pulses excluded), so heartbeat rows always precede a kill.
    lastEventAt: () => events.lastEventAt,
    idleMs: BACKEND_IDLE_MS[opts.cli],
    ...(bridge ? {
      bridge: {
        mcpConfigPath: bridge.mcpConfigPath,
        server: {
          command: bridge.serverEnv.COGSEED_NODE || process.execPath,
          args: [`${bridge.serverEnv.COGSEED_PC_DIR}/bin/cogseed-bridge.cjs`],
          env: bridge.serverEnv,
        },
        appendSystemPrompt: BRIDGE_SYSTEM_PROMPT,
      },
    } : {}),
    // Deadline promotion (B): reachable only when the caller opted in; with no
    // callback the watchdog keeps killing exactly as before.
    ...(opts.promoteOnDeadline && acceptDeadline ? { onDeadline: acceptDeadline } : {}),
  });
  return { backendRun };
}

async function openAgentBridge(toolPolicy: "none" | "default", opts: RunCliAgentOpts, handle: persist.RunHandle, runLogContext: Record<string, unknown>) {
  // cogseed-bridge (plan §D): per-run host exposing the user's CogSeed
  // skills / connectors / KB to the CLI agent over a local socket. Bridge
  // failures never fail the dispatch — the CLI just runs without the
  // `cogseed` MCP server, same as before the bridge existed.
  let bridge: import('./bridge').BridgeHandle | null = null;
  if (toolPolicy !== 'none' && _bridgeSupported(opts.cli) && process.env.COGSEED_BRIDGE_DISABLED !== '1') {
    try {
      const [{ startBridge }, { buildSkillSandboxEnv }] = await Promise.all([
        import('./bridge.js'),
        import('../../model/core-agent/client.js'),
      ]);
      bridge = await startBridge({
        uid: opts.uid,
        cid: opts.cid,
        agentId: opts.agentId,
        agentName: opts.agentName || opts.agentId,
        ...(opts.projectId ? { projectId: opts.projectId } : {}),
        runId: handle.runId,
        configDir: handle.dir,
        sandboxEnv: buildSkillSandboxEnv(opts.uid, opts.agentId),
        ...(opts.bridgeOrchestration ? { orchestration: opts.bridgeOrchestration } : {}),
      });
      log.info('local agent bridge ready', runLogContext);
    } catch (err) {
      log.warn('bridge start failed — running without cogseed MCP server', {
        ...runLogContext,
        error: logErrorRef(err),
      });
    }
  }
  return bridge;
}

function collectRunEvents(opts: RunCliAgentOpts, handle: persist.RunHandle, runDiagnostics: LocalAgentRunLogDiagnostics, queueLifecycle: (label: string, task: (() => Promise<unknown>) | undefined) => void) {
  // Wrapper writes events to disk before forwarding upstream so that
  // a renderer crash mid-run still leaves a complete jsonl trail.
  let streamedOutput = '';
  let terminal: { status: RunCliAgentResult['status']; output?: string; error?: string; sessionId?: string } | null = null;
  // CLI dispatch session id. The per-session spill dir is anchored on
  // this so sweep / read paths can find the file again.
  const cliSessionId = `cli-${opts.cli}-${handle.runId}`;
  const spillDir = sessionToolResultsDir(opts.uid, cliSessionId);
  let lastEventAt = Date.now();
  // 外接 run 计时打点（2026-08-27）：startedAt=run 创建时刻；首个 text-delta
  // 记 firstTokenAt。两者随 done 事件挂到 done.metrics 供群聊落盘消费。
  // 注意：这里不做台账入账（emitModelUsage 属于 usage-ledger 线，未进主线；
  // 待该线合入后在 done 分支补转发）。
  const cliRunStartedAt = Date.now();
  let cliFirstTokenAt: number | null = null;
  const onEvent = (e: LocalEvent) => {
    // Self-emitted idle pulses don't count as "the CLI did something"
    // — without this carve-out we'd reset our own deadline and stop
    // pulsing during a real stall.
    if (e.type !== 'idle') lastEventAt = Date.now();
    // Tool-event result phase: spill oversized output to disk before
    // it lands in events.jsonl / the renderer stream. Above the estimated
    // inline-token budget the raw output bloats the persistence log and the
    // renderer memory; the spill keeps a bounded preview inline (matching
    // the in-process tool-result spill format) and exposes the full
    // path via `outputPath` for click-to-expand. Backends don't know
    // about this — they always emit the full output.
    if (e.type === 'tool-event' && (e as any).phase === 'result' && typeof (e as any).output === 'string') {
      const { output, outputPath } = maybeSpillToolResult({
        toolResultsDir: spillDir,
        toolName: String((e as any).tool || 'tool'),
        callId: String((e as any).callId || ''),
        output: (e as any).output as string,
      });
      // Rewrite in place so the persisted event and the forwarded
      // event match exactly — no divergence between disk replay and
      // live render.
      (e as any).output = output;
      if (outputPath) (e as any).outputPath = outputPath;
    }
    recordLocalAgentEventForLog(runDiagnostics, e);
    persist.append(handle, e);
    if (e.type === 'text-delta' && typeof e.text === 'string') {
      if (cliFirstTokenAt === null) cliFirstTokenAt = Date.now();
      streamedOutput += e.text;
      persist.appendOutput(handle, e.text);
    }
    if (e.type === 'done') {
      (e as { metrics?: { startedAt: number; firstTokenAt: number | null } }).metrics = {
        startedAt: cliRunStartedAt,
        firstTokenAt: cliFirstTokenAt,
      };
      terminal = {
        status: (e.status as RunCliAgentResult['status']) || 'failed',
        output: typeof e.output === 'string' ? e.output : undefined,
        error: typeof e.error === 'string' ? e.error : undefined,
        sessionId: typeof e.sessionId === 'string' ? e.sessionId : undefined,
      };
    } else if (e.type === 'artifact') {
      const artifact = e as LocalEvent & { cid?: unknown; artifactId?: unknown; title?: unknown };
      if (
        typeof artifact.cid === 'string' &&
        typeof artifact.artifactId === 'string' &&
        typeof artifact.title === 'string'
      ) {
        queueLifecycle('artifact', opts.executionLifecycle
          ? () => opts.executionLifecycle!.artifact({
            cid: artifact.cid as string,
            artifactId: artifact.artifactId as string,
            title: artifact.title as string,
          })
          : undefined);
      }
    } else if (e.type === 'process-info') {
      queueLifecycle('process', opts.executionLifecycle
        ? () => opts.executionLifecycle!.event('process', localEventMetadata(e))
        : undefined);
    } else if (e.type === 'tool-event') {
      queueLifecycle('tool', opts.executionLifecycle
        ? () => opts.executionLifecycle!.event('tool', localEventMetadata(e))
        : undefined);
    } else if (e.type === 'text-delta') {
      queueLifecycle('output', opts.executionLifecycle
        ? () => opts.executionLifecycle!.event('output', {
          output: typeof e.text === 'string' ? e.text : '',
        })
        : undefined);
    } else {
      queueLifecycle('event', opts.executionLifecycle
        ? () => opts.executionLifecycle!.event('event', {
          eventType: e.type,
          ...localEventMetadata(e),
        })
        : undefined);
    }
    opts.onEvent(e);
  };
  return { onEvent, get terminal() { return terminal; }, get lastEventAt() { return lastEventAt; }, get streamedOutput() { return streamedOutput; } };
}

async function _missing(opts: RunCliAgentOpts, entry: LocalCliEntry): Promise<RunCliAgentResult> {
  const err = entry.errorDetail || `local CLI '${opts.cli}' is not installed or not on PATH`;
  log.warn('local agent cli missing', {
    ...localAgentRunContextForLog({
      uid: opts.uid,
      cid: opts.cid,
      agentId: opts.agentId,
      projectId: opts.projectId,
      cli: opts.cli,
      model: opts.model,
      customArgs: opts.customArgs,
      resumeSessionId: opts.resumeSessionId,
      prompt: opts.prompt,
      cwd: opts.cwd,
      cliAvailable: entry.available,
      cliVersion: entry.version,
      bridgeSupported: _bridgeSupported(opts.cli),
    }),
    error: logErrorRef(new Error(err)),
  });
  opts.onEvent({
    type: 'done',
    status: 'missing_cli',
    error: err,
    cliError: entry.error || 'not_found',
    ...(entry.path ? { cliPath: entry.path } : {}),
    ...(entry.version ? { cliVersion: entry.version } : {}),
  });
  return {
    runId: '',
    status: 'missing_cli',
    error: err,
    cliError: entry.error || 'not_found',
    ...(entry.path ? { cliPath: entry.path } : {}),
    ...(entry.version ? { cliVersion: entry.version } : {}),
  };
}
