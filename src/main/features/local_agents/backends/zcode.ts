/**
 * ZCode CLI backend — headless one-shot with the CLI's own NDJSON event
 * stream (`zcode -p "<prompt>" --output-format stream-json`).
 *
 * NOT claude's stream-json and NOT ACP: the wire is ZCode's internal event
 * protocol, one JSON object per line with a shared envelope
 * `{eventId, payload, seq, sessionId, timestamp, traceId, turnId, type}`.
 * Verified against zcode 0.17.0 (MIN_VERSIONS gates on exactly that shape):
 *
 *   turn.started                      → status pulse + sessionId capture
 *   model.streaming (payload.kind)    → text_delta / reasoning_delta stream
 *                                       tool_call / tool_input_* carry the
 *                                       same input as tool.updated below —
 *                                       skipped to avoid duplicate rows
 *   tool.updated (payload.kind)       → scheduled: tool use (full input)
 *                                       result:   tool result + success flag
 *                                       started/batch: bookkeeping noise
 *   turn.completed                    → resultType + final usage
 *   result (terminal, no eventId)     → final response + usage + sessionId
 *
 * Model / thinking-level: the headless surface exposes no `--model` or
 * effort flag (verified: global options are json/locale/output-format/
 * verbose/...), so this backend ignores both fields — the run uses whatever
 * model ZCode itself is configured with, and the UI hides the controls
 * (CLI_EXEC_CONTROL.zcode in models.ts).
 *
 * Resume: `--resume <sessionId>` is the documented flag and was verified to
 * restore exactly the referenced session; the session id is captured from
 * any event envelope (they all carry it) and returned on `done`.
 *
 * Permission posture: `-p` defaults to `--mode yolo` (full access) and no
 * zcode mode has been verified to hold a read-only session, so this backend
 * stays out of READ_ONLY_CAPABLE_CLIS — the runner refuses read-only
 * dispatches rather than silently granting write access. Bridge: no MCP
 * config channel exists on the headless surface, so the field is ignored.
 *
 * Provider config: the bundled CLI cannot locate its own provider config
 * (its entrypoint-relative candidates miss `Resources/config/provider/...`),
 * so every headless spawn needs ZCode's env pair injected — see
 * `zcode_provider.ts`. Without it the child exits in <1s with the opaque
 * `无法定位 CLI ZCode Built-in Provider Config`; we resolve the pair up front
 * and fail the turn with an actionable message instead.
 *
 * Version-drift posture: the event vocabulary is ZCode-internal and carries
 * no cross-version promise. Known-noise types are dropped, and any UNKNOWN
 * `type` surfaces as a level=info log row (trimmed) so a renamed event
 * stays visible in the rail instead of silently vanishing.
 */

import { createLogger } from '../../../logger.js';
import { logErrorSummary } from '../../../util/log-redact.js';
import { resolveZcodeProviderEnv } from '../zcode_provider.js';
import {
  type LocalBackend,
  type BackendRunOptions,
  type LocalEvent,
  StderrTail,
  spawnCli,
  bindAbort,
  armKillWatchdog,
  LineSplitter,
  FileChangeFallbackTracker,
} from './base.js';

const log = createLogger('local-agents:zcode');

/** Per-run mapper state: callId → tool name (tool.updated/result carries no
 *  toolName — the scheduled event that carried it happened earlier in the
 *  stream) plus the turn-completion resultType seen so far. */
export interface ZcodeMapperState {
  toolNames: Map<string, string>;
  resultType?: string;
}

export function createZcodeMapperState(): ZcodeMapperState {
  return { toolNames: new Map() };
}

export const zcodeBackend: LocalBackend = {
  async run(opts: BackendRunOptions): Promise<void> {
    // Pre-flight: the CLI refuses to start without its provider-config pair,
    // and its own error names two paths that never exist for the bundled
    // layout. Resolve first so a missing login/broken install surfaces as one
    // readable sentence instead of a stderr line the user has to reverse.
    const provider = resolveZcodeProviderEnv({ binPath: opts.binPath });
    if (provider.error) {
      opts.onEvent({ type: 'log', level: 'error', message: `zcode provider config missing: ${provider.error}`, source: 'zcode' });
      opts.onEvent({ type: 'done', status: 'failed', durationMs: 0, error: provider.error });
      return;
    }
    const args = buildZcodeArgs(opts);
    // provider.env is ZCode's own provider-config pair (not a custom LLM
    // provider); merged last so discovery wins over an empty inherited value.
    const child = spawnCli(opts.binPath, args, opts.cwd, undefined, { ...opts.providerEnv, ...provider.env });
    const detachAbort = bindAbort(child, opts.signal);
    const tail = new StderrTail();
    const startedAt = Date.now();
    // Fallback file-change detection: the zcode event stream reports tool
    // calls but not the paths they touched, so the snapshot diff is the only
    // file-change signal. See FileChangeFallbackTracker in backends/base.ts.
    const fileChangeFallback = new FileChangeFallbackTracker(opts.cwd);

    let sessionId: string | undefined;
    let exited = false;
    let resultText = '';
    let resultStatus: 'completed' | 'failed' | undefined;
    let resultError: string | undefined;
    let resultUsage: Record<string, number | string> | undefined;
    const mapperState = createZcodeMapperState();

    opts.onEvent({
      type: 'process-info',
      pid: child.pid ?? -1,
      cwd: opts.cwd,
      cmd: opts.binPath,
      args,
    });

    const watchdog = armKillWatchdog(child, {
      timeoutMs: opts.timeoutMs,
      idleKillMs: opts.idleKillMs,
      lastEventAt: opts.lastEventAt,
      ...(opts.onDeadline ? { onDeadline: opts.onDeadline } : {}),
    });

    // stdout: line-buffered NDJSON. A non-JSON line means the CLI logged
    // straight to stdout (should not happen in stream-json mode) — surface
    // as raw-line so it stays visible instead of vanishing.
    const splitter = new LineSplitter();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      splitter.push(chunk, line => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let obj: any;
        try { obj = JSON.parse(trimmed); }
        catch {
          opts.onEvent({ type: 'raw-line', line: trimmed });
          return;
        }
        if (typeof obj?.sessionId === 'string' && obj.sessionId && !sessionId) {
          sessionId = obj.sessionId;
        }
        const mapped = mapZcodeEvent(obj, mapperState);
        if (mapped?.event) opts.onEvent(mapped.event);
        if (mapped?.terminal) {
          resultStatus = mapped.terminal.status;
          resultText = mapped.terminal.text;
          resultError = mapped.terminal.error;
          resultUsage = mapped.terminal.usage as typeof resultUsage;
          // Terminal record received — end stdin so post-result cleanup can
          // exit promptly (zcode exits on its own, this only hurries it).
          // EPIPE is swallowed by base.ts's stdin error handler.
          try { child.stdin.end(); } catch { /* already gone */ }
        }
      });
    });
    child.stdout.on('end', () => splitter.flush(line => {
      const trimmed = line.trim();
      if (trimmed) opts.onEvent({ type: 'raw-line', line: trimmed });
    }));

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      tail.push(chunk);
      for (const line of chunk.split(/\r?\n/)) {
        if (line) opts.onEvent({ type: 'stderr-line', line });
      }
    });

    return new Promise<void>(resolve => {
      const finish = (status: 'completed' | 'failed' | 'cancelled' | 'timeout', extra: Partial<LocalEvent> = {}) => {
        if (exited) return;
        exited = true;
        watchdog.disarm();
        detachAbort();
        const durationMs = Date.now() - startedAt;
        // Best-effort — swallowed internally, never blocks the terminal
        // `done` event below.
        if (status === 'completed') fileChangeFallback.sweep(e => opts.onEvent(e));
        opts.onEvent({
          type: 'done',
          status,
          durationMs,
          sessionId,
          ...extra,
        });
        resolve();
      };

      child.on('error', err => {
        log.warn('zcode spawn error', { error: logErrorSummary(err) });
        finish('failed', { error: (err as Error).message, stderrTail: tail.toString() });
      });
      child.on('close', code => {
        if (opts.signal.aborted) return finish('cancelled', { output: resultText });
        if (watchdog.fired()) return finish('timeout', { error: `zcode ${watchdog.reason()}`, output: resultText, stderrTail: tail.toString() });
        if (code === 0 && resultStatus === 'completed') {
          return finish('completed', { output: resultText, usage: resultUsage });
        }
        if (code === 0 && resultStatus === 'failed') {
          return finish('failed', { error: resultError || 'zcode reported a failed turn', output: resultText, stderrTail: tail.toString(), usage: resultUsage });
        }
        const err = resultError
          || (code !== 0 ? `zcode exited with code ${code}` : 'zcode closed without a result event');
        finish('failed', { error: err, output: resultText, stderrTail: tail.toString() });
      });
    });
  },
};

/** Args for one headless run. The prompt is a single argv value (no shell
 *  interpolation anywhere); `--output-format stream-json` selects the NDJSON
 *  event stream this backend parses; `--resume` restores a prior session
 *  exactly. Exported for tests. */
export function buildZcodeArgs(
  opts: Pick<BackendRunOptions, 'prompt' | 'resumeSessionId' | 'customArgs'>,
): string[] {
  const args = ['-p', opts.prompt, '--output-format', 'stream-json'];
  if (opts.resumeSessionId) args.push('--resume', opts.resumeSessionId);
  if (opts.customArgs && opts.customArgs.length) args.push(...opts.customArgs);
  return args;
}

/**
 * Translate one parsed zcode NDJSON event into our event model. Returns
 * `undefined` for recognized-but-silent types (session bookkeeping noise),
 * a log event for unknown types (version drift stays visible), and a
 * terminal descriptor only for the final `result` event. Pure apart from
 * `state` — exported for unit testing without spawning the CLI.
 */
export function mapZcodeEvent(
  obj: any,
  state: ZcodeMapperState = createZcodeMapperState(),
):
  | undefined
  | { event?: LocalEvent; terminal?: { status: 'completed' | 'failed'; text: string; error?: string; usage?: Record<string, number | string> } } {
  if (!obj || typeof obj !== 'object') return undefined;
  const type = obj.type;
  const payload = obj.payload && typeof obj.payload === 'object' ? obj.payload : {};

  if (type === 'model.streaming') {
    const kind = typeof payload.kind === 'string' ? payload.kind : '';
    if (kind === 'text_delta' && typeof payload.delta === 'string' && payload.delta.length) {
      return { event: { type: 'text-delta', text: payload.delta } };
    }
    if (kind === 'reasoning_delta' && typeof payload.delta === 'string' && payload.delta.length) {
      return { event: { type: 'thinking', text: payload.delta } };
    }
    // start/finish/text_start/text_end/reasoning_start/reasoning_end:
    // envelope markers with empty payloads. tool_call/tool_input_*: the
    // tool's full input arrives again on tool.updated/scheduled — emitting
    // both produced duplicate `■ tool · 开始` rows (same rationale as
    // claude's content_block_start skip).
    return undefined;
  }

  if (type === 'tool.updated') {
    const kind = typeof payload.kind === 'string' ? payload.kind : '';
    const callId = String(payload.toolCallId || '');
    if (kind === 'scheduled') {
      const toolName = String(payload.toolName || 'tool');
      if (callId) state.toolNames.set(callId, toolName);
      return {
        event: {
          type: 'tool-event',
          tool: toolName,
          callId,
          phase: 'use',
          input: payload.input ?? {},
        },
      };
    }
    if (kind === 'result') {
      const result = payload.result && typeof payload.result === 'object' ? payload.result : {};
      const output = typeof result.content === 'string' ? result.content : '';
      return {
        event: {
          type: 'tool-event',
          tool: (callId && state.toolNames.get(callId)) || 'tool_result',
          callId,
          phase: 'result',
          output,
          ...(result.success === false ? { isError: true } : {}),
        },
      };
    }
    // started: no user-visible fact beyond "use" already emitted. batch:
    // per-turn tool batch tally.
    return undefined;
  }

  if (type === 'turn.started') {
    return { event: { type: 'status', status: 'running' } };
  }

  if (type === 'turn.completed') {
    // resultType is the CLI's own success verdict; remember it for the
    // terminal mapping and surface a result pulse with the final usage so
    // the rail shows the token cost at turn end (zcode emits usage only
    // here — no live counters, same as claude).
    if (typeof payload.resultType === 'string') state.resultType = payload.resultType;
    const usage = extractZcodeUsage(payload);
    return {
      event: {
        type: 'status',
        status: 'result',
        ...(usage ? { usage } : {}),
      },
    };
  }

  if (type === 'result') {
    const ok = state.resultType === undefined || state.resultType === 'success';
    const text = typeof obj.response === 'string' ? obj.response : '';
    const usage = extractZcodeUsage(obj);
    const error = !ok && typeof obj.response === 'string' && obj.response
      ? obj.response
      : (!ok ? `zcode turn ended with resultType ${state.resultType}` : undefined);
    return {
      terminal: {
        status: ok ? 'completed' : 'failed',
        text,
        error,
        ...(usage ? { usage } : {}),
      },
    };
  }

  if (type === 'session.titleUpdated' || type === 'session.updated' || type === 'streamRecovery.updated') {
    // Session bookkeeping: title generation, message/tool count tallies,
    // stream recovery anchors. No user-visible fact per event.
    return undefined;
  }

  // Unknown type: surface trimmed at info level so protocol drift shows up
  // in the rail instead of silently dropping the CLI's traffic.
  const summary = JSON.stringify(obj).slice(0, 200);
  return {
    event: {
      type: 'log',
      level: 'info',
      message: `${String(type)}: ${summary}`,
      source: 'zcode',
    },
  };
}

/**
 * Pull token-usage fields out of a zcode usage block (turn.completed's
 * payload or the terminal result envelope) into our normalized shape.
 * Returns undefined when no recognizable numeric field is present so the
 * caller can omit the `usage` key rather than emit zeros. Exposed for unit
 * testing.
 */
export function extractZcodeUsage(obj: any): undefined | {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheCreate?: number;
  reasoning?: number;
} {
  const u = obj && typeof obj === 'object' ? (obj.usage && typeof obj.usage === 'object' ? obj.usage : obj) : null;
  if (!u || typeof u !== 'object') return undefined;
  const out: Record<string, number> = {};
  if (typeof u.inputTokens === 'number' && Number.isFinite(u.inputTokens)) out.input = u.inputTokens;
  if (typeof u.outputTokens === 'number' && Number.isFinite(u.outputTokens)) out.output = u.outputTokens;
  if (typeof u.cacheReadTokens === 'number' && Number.isFinite(u.cacheReadTokens)) out.cacheRead = u.cacheReadTokens;
  if (typeof u.cacheWriteTokens === 'number' && Number.isFinite(u.cacheWriteTokens)) out.cacheCreate = u.cacheWriteTokens;
  if (typeof u.reasoningTokens === 'number' && Number.isFinite(u.reasoningTokens)) out.reasoning = u.reasoningTokens;
  return Object.keys(out).length ? (out as any) : undefined;
}
