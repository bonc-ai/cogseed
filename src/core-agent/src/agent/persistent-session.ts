import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  planRetainedToolResults,
  type RetainedToolResult,
  type RetainedToolResultReconciliationReceipt,
} from "./retained-tool-results.js";
export type { RetainedToolResult, RetainedToolResultReconciliationReceipt } from "./retained-tool-results.js";

import type {
  Message,
  MessageContent,
  ToolResultContent,
  ToolUseContent,
} from "../shared/types.js";
import { createLogger } from "../shared/logger.js";
import {
  Session,
  type CompletedWorkEntry,
  type CompletedWorkInput,
  type ExecutionPlanState,
  type ExecutionPlanUpdate,
  type HistoryResource,
  type SerializedSessionContextState,
} from "./session.js";

const log = createLogger("persistent-session");

const transcriptHash = (raw: string): string => createHash("sha256").update(raw).digest("hex");
type BoundContext = { transcriptSha256: string; context: SerializedSessionContextState | null };
type ContextCommit = { version: 1; before: BoundContext; after: BoundContext };

/** The existing sidecar carries both index snapshots while its JSONL rename is
 * pending. Either complete JSONL generation selects exactly its own context.
 * No recovery file or journal is needed; ordinary context writes retire this
 * binding after loading the selected generation. */
function selectContextSnapshot(parsed: SerializedSessionContextState & {
  retainedToolResultCommit?: ContextCommit;
}, transcript: string, strict: boolean): SerializedSessionContextState | null {
  const commit = parsed?.retainedToolResultCommit;
  let state: SerializedSessionContextState | null = parsed;
  if (commit) {
    const hash = transcriptHash(transcript);
    if (commit.version !== 1 || !commit.before || !commit.after) throw new Error("Invalid retained result context binding");
    if (hash === commit.after.transcriptSha256) state = commit.after.context;
    else if (hash === commit.before.transcriptSha256) state = commit.before.context;
    else throw new Error("Retained result context does not match durable transcript");
  }
  if (strict && state !== null && (!state || state.version !== 1
    || !Number.isSafeInteger(state.nextTurnId) || state.nextTurnId <= 0)) {
    throw new Error("Invalid retained result context state");
  }
  return state;
}


/** Synthetic content written when a prior run aborted after the model
 * issued a tool_use but before the tool produced a tool_result. Both
 * OpenAI and Anthropic chat-completion contracts require tool_use to be
 * immediately followed by tool_result for the same id; history that
 * violates this rule silently hangs the provider stream on the next
 * turn. We heal the history at load time so those runs can recover
 * instead of looping in "thinking…" forever. */
const INTERRUPTED_TOOL_RESULT =
  "[interrupted: previous run aborted before this tool produced a result]";

export type ToolProtocolRepairReport = {
  changed: boolean;
  synthesizedOrphanResults: number;
  droppedUnmatchedResults: number;
  mergedParallelResultMessages: number;
  deduplicatedResults: number;
};

function emptyToolProtocolRepairReport(): ToolProtocolRepairReport {
  return {
    changed: false,
    synthesizedOrphanResults: 0,
    droppedUnmatchedResults: 0,
    mergedParallelResultMessages: 0,
    deduplicatedResults: 0,
  };
}

/**
 * PersistentSession — a `Session` that mirrors every message to a JSONL file
 * and can reload prior messages on construction.
 *
 * This is the standalone equivalent of OpenClaw's per-session JSONL history:
 * each session_id maps 1:1 to a file path, and opening the same session_id
 * again on a later run resumes the conversation.
 *
 * Format (one JSON object per line):
 *   { "role": "user", "content": [...], "ts": 1728000000000 }
 *
 * Unknown / malformed lines are skipped with a warning, not thrown — a
 * partially corrupted file on disk still recovers as much history as
 * possible rather than losing the entire session.
 */
export class PersistentSession extends Session {
  private readonly sessionFile: string;
  private readonly contextFile: string;
  private lastToolProtocolRepairReport = emptyToolProtocolRepairReport();
  private readonly retainedToolResults?: readonly RetainedToolResult[];
  private reconciliationReceipt?: RetainedToolResultReconciliationReceipt;
  private boundContextNeedsRetirement = false;
  /** healAndPersist() merged rows only in memory; disk still has the old row
   * layout while the in-memory turn indices reference the merged layout. */
  private pendingNormalizedDiskSync = false;
  private syncingNormalizedDisk = false;

  constructor(opts: {
    /** Absolute path to the jsonl file that backs this session. */
    sessionFile: string;
    /** Per-parent-class option: cap on how many turns stay in memory. */
    maxHistoryTurns?: number;
    /** Strict initial-load reconciliation, only after host authorization. Omit
     * entirely for legacy tolerant loading. Requires an existing readable log. */
    retainedToolResults?: readonly RetainedToolResult[];
  }) {
    super({
      maxHistoryTurns: opts.maxHistoryTurns,
    });
    this.sessionFile = opts.sessionFile;
    this.contextFile = `${opts.sessionFile}.context.json`;
    this.retainedToolResults = opts.retainedToolResults === undefined
      ? undefined : structuredClone(opts.retainedToolResults);
    this.loadFromDisk();
  }

  /** Path to the backing jsonl file. */
  getSessionFile(): string {
    return this.sessionFile;
  }

  /** Session id derived from the jsonl basename (file stem). Used as
   * `prompt_cache_key` for providers that route cache by opaque string. */
  override getSessionId(): string {
    const base = path.basename(this.sessionFile);
    return base.endsWith(".jsonl") ? base.slice(0, -".jsonl".length) : base;
  }

  /**
   * Load prior messages from disk into memory. Called automatically by the
   * constructor; exposed so callers can force a reload (rare — mostly tests).
   */
  loadFromDisk(): void {
    this.reconciliationReceipt = undefined;
    if (this.retainedToolResults !== undefined) {
      this.loadWithRetainedToolResults(this.retainedToolResults);
      return;
    }
    super.clear();
    if (!fs.existsSync(this.sessionFile)) return;

    let raw: string;
    try {
      raw = fs.readFileSync(this.sessionFile, "utf-8");
    } catch (err) {
      console.warn(`[persistent-session] failed to read ${this.sessionFile}: ${(err as Error).message}`);
      return;
    }

    // Replay into a complete canonical snapshot, not through addMessage(): its
    // rolling-window trim runs before the sidecar can protect active turns.
    // Healing a trimmed replay would then flush that window over the full log.
    const loaded: Message[] = [];
    let skippedMessageRows = false;
    const lines = raw.split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as { role?: string; content?: unknown; turnId?: unknown };
        if (
          (obj.role === "user" || obj.role === "assistant" || obj.role === "system") &&
          Array.isArray(obj.content)
        ) {
          loaded.push({
            role: obj.role as Message["role"],
            content: obj.content as MessageContent[],
            ...(Number.isInteger(obj.turnId) && (obj.turnId as number) > 0
              ? { turnId: obj.turnId as number }
              : {}),
          });
        } else {
          skippedMessageRows = true;
        }
      } catch {
        // Skip corrupt line — keep going rather than throwing away everything.
        skippedMessageRows = true;
      }
    }
    this.replaceMessagesPreservingContext(loaded);
    // Sidecar indices describe the pre-normalization transcript (and may be
    // relative to its retained window). Restore them before changing row counts.
    this.loadContextFromDisk(skippedMessageRows, raw);

    // Heal orphan `tool_use` entries — see `healOrphanToolUses` for why.
    // Runs after all lines parse so it operates on the full, loaded history
    // rather than one line at a time.
    if (this.healOrphanToolUses()) {
      this.flushToDisk();
      this.writeContextToDisk();
      const report = this.lastToolProtocolRepairReport;
      const detail = { sessionId: this.getSessionId(), ...report };
      if (report.synthesizedOrphanResults || report.droppedUnmatchedResults) {
        log.warn("repaired invalid tool protocol", detail);
      } else {
        log.info("normalized parallel tool results", detail);
      }
    }
    // The durable repair is complete. Apply the original memory policy only
    // after restoring turn metadata; never persist the trimmed memory view.
    this.trimHistory();
  }

  /** Present only after the strict load and all required writes/readback succeed. */
  getRetainedToolResultReconciliationReceipt(): RetainedToolResultReconciliationReceipt | undefined {
    return this.reconciliationReceipt ? { ...this.reconciliationReceipt } : undefined;
  }

  private loadWithRetainedToolResults(retained: readonly RetainedToolResult[]): void {
    // Deliberately bypass the tolerant reader/append/flush writers: a failed
    // read must never become an empty snapshot subsequently written over disk.
    const raw = fs.readFileSync(this.sessionFile, "utf-8");
    const loaded: Message[] = [];
    const sourceRows = new Map<Message, string>();
    const sourceBlockOwners = new Map<MessageContent, Message>();
    let whitespace = "";
    for (const line of raw.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      if (!line.trim()) { whitespace += line; continue; }
      const row = JSON.parse(line);
      if (!row || !["user", "assistant", "system"].includes(row.role)
        || !Array.isArray(row.content)
        || (row.turnId !== undefined && (!Number.isSafeInteger(row.turnId) || row.turnId <= 0))) {
        throw new Error("Invalid transcript row during retained result reconciliation");
      }
      const message: Message = {
        role: row.role, content: row.content,
        ...(row.turnId !== undefined ? { turnId: row.turnId } : {}),
      };
      loaded.push(message);
      sourceRows.set(message, whitespace + line);
      for (const block of message.content) sourceBlockOwners.set(block, message);
      whitespace = "";
    }
    let contextRaw: string | undefined;
    try { contextRaw = fs.readFileSync(this.contextFile, "utf-8"); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const contextSnapshot = contextRaw === undefined ? null : JSON.parse(contextRaw);
    this.boundContextNeedsRetirement = !!contextSnapshot?.retainedToolResultCommit;
    const beforeContext = contextRaw === undefined ? null
      : selectContextSnapshot(contextSnapshot, raw, true);
    super.clear();
    this.replaceMessagesPreservingContext(loaded);
    // Restore against the complete durable log, without the legacy reader's
    // eager repair writes. Batch conflicts must leave BOTH source files intact.
    this.restoreContextState(beforeContext);
    const restoredMessages = super.getMessages();
    const plan = planRetainedToolResults(restoredMessages, retained);
    if (plan.applied) {
      const state = this.getSerializedContextState();
      if (state) {
        // This first rewrite is purely additive: every old row keeps its exact
        // object identity. Translate its indices explicitly before the generic
        // cluster normalizer remaps merges. An insertion in a completed turn
        // cannot invalidate a later active turn's already verified checkpoint.
        const positions = new Map(plan.messages.map((message, index) => [message, index]));
        const at = (index: number): number => {
          const mapped = positions.get(restoredMessages[index]);
          if (mapped === undefined) throw new Error("Unmappable retained result context index");
          return mapped;
        };
        for (const turn of state.completedTurns ?? []) {
          const end = turn.endIndex;
          turn.userMessageIndex = at(turn.userMessageIndex);
          turn.startIndex = at(turn.startIndex);
          if (turn.finalAssistantMessageIndex !== undefined) turn.finalAssistantMessageIndex = at(turn.finalAssistantMessageIndex);
          turn.endIndex = end + 1 < restoredMessages.length ? at(end + 1) - 1 : plan.messages.length - 1;
        }
        const active = state.activeTurn;
        if (active) {
          const oldStart = active.startIndex;
          const through = active.checkpointThroughMessageIndex;
          active.userMessageIndex = at(active.userMessageIndex);
          active.startIndex = at(oldStart);
          if (through !== undefined) {
            let boundary = at(through);
            for (let index = oldStart; index <= through; index++) {
              const nextOriginal = index + 1 < restoredMessages.length ? at(index + 1) : plan.messages.length;
              if (nextOriginal > at(index) + 1) boundary = Math.min(boundary, at(index) - 1);
            }
            if (boundary >= active.startIndex) active.checkpointThroughMessageIndex = boundary;
            else {
              delete active.checkpointThroughMessageIndex;
              delete active.checkpointSummary;
            }
          }
        }
      }
      this.replaceMessagesPreservingContext(plan.messages);
      if (state) this.restoreContextState(state);
    }
    this.healOrphanToolUses();
    const finalMessages = super.getMessages();
    let nextRaw = "";
    for (const message of finalMessages) {
      if (nextRaw && !nextRaw.endsWith("\n")) nextRaw += "\n";
      // The protocol normalizer recreates even unchanged result-row objects.
      // Reuse their raw bytes only when the complete ordered block projection
      // and row identity fields are unchanged; never match by prose or call id.
      const owner = sourceBlockOwners.get(message.content[0]);
      const equivalentSource = owner && owner.role === message.role && owner.turnId === message.turnId
        && owner.content.length === message.content.length
        && owner.content.every((block, index) => block === message.content[index]);
      nextRaw += sourceRows.get(message) ?? (equivalentSource && owner ? sourceRows.get(owner) : undefined)
        ?? JSON.stringify(message) + "\n";
    }
    nextRaw += whitespace;
    // A completely unchanged projection must retain exact original bytes,
    // including files lacking a trailing newline or containing empty lines.
    const unchanged = finalMessages.length === loaded.length
      && finalMessages.every((message, index) => message === loaded[index]);
    if (unchanged) nextRaw = raw;
    const nextContext = this.getSerializedContextState();
    if (nextRaw !== raw || !isDeepStrictEqual(JSON.parse(JSON.stringify(nextContext)), beforeContext)) {
      this.persistRetainedSnapshot(raw, nextRaw, beforeContext, nextContext);
    }
    // Observe the committed pair, including interrupted-rename recovery, before
    // publishing a receipt. This is synchronous file durability, not a business ACK.
    const persistedRaw = fs.readFileSync(this.sessionFile, "utf-8");
    if (persistedRaw !== nextRaw) throw new Error("Retained result transcript readback mismatch");
    let persistedContext: SerializedSessionContextState | null = null;
    try {
      persistedContext = selectContextSnapshot(JSON.parse(fs.readFileSync(this.contextFile, "utf-8")), persistedRaw, true);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || nextContext !== null) throw err;
    }
    if (!isDeepStrictEqual(persistedContext, JSON.parse(JSON.stringify(nextContext)))) throw new Error("Retained result context readback mismatch");
    this.reconciliationReceipt = { applied: plan.applied, alreadyPresent: plan.alreadyPresent, transcriptSha256: transcriptHash(persistedRaw) };
    // No writer after this point may flush the rolling window over the full log.
    this.trimHistory();
  }

  private persistRetainedSnapshot(
    before: string, after: string,
    beforeContext: SerializedSessionContextState | null,
    afterContext: SerializedSessionContextState | null,
  ): void {
    const transcriptTmp = `${this.sessionFile}.tmp`;
    const contextTmp = `${this.contextFile}.tmp`;
    const commit: ContextCommit = {
      version: 1,
      before: { transcriptSha256: transcriptHash(before), context: beforeContext },
      after: { transcriptSha256: transcriptHash(after), context: afterContext },
    };
    try {
      // Stage BOTH files before changing either destination. The bound sidecar
      // goes first, so an interrupted JSONL rename selects beforeContext; after
      // the JSONL rename it selects afterContext, with no stale-index interval.
      fs.writeFileSync(transcriptTmp, after, "utf-8");
      fs.writeFileSync(contextTmp, JSON.stringify({ ...afterContext, retainedToolResultCommit: commit }, null, 2) + "\n", "utf-8");
      this.boundContextNeedsRetirement = true;
      fs.renameSync(contextTmp, this.contextFile);
      fs.renameSync(transcriptTmp, this.sessionFile);
    } finally {
      for (const tmp of [transcriptTmp, contextTmp]) {
        try { fs.unlinkSync(tmp); } catch { /* staging cleanup must not mask the original I/O error */ }
      }
    }
  }

  /**
   * Heal **and persist** orphan tool_use entries in one call. Returns true
   * when the session needed repair (both in-memory and on disk). Safe to
   * call repeatedly; no-op on a clean session.
   *
   * This is the entry point callers should use *after* a turn ends
   * (successfully, aborted, or errored) to make sure the next turn sees
   * a provider-valid message array — the constructor's load-time heal
   * isn't enough when the session instance is cached across turns (see
   * `model/core-agent/session-store.ts`).
   */
  healAndPersist(): boolean {
    // Heal the cached in-memory session only. We deliberately do NOT flushToDisk:
    // by this point memory has been trimmed to the rolling window, and flushToDisk
    // rewrites the whole jsonl from that window — which would drop history older
    // than the window from the append-only log. The append log stays intact and
    // the constructor's load-time heal re-applies the same (idempotent) fix on the
    // next reload, where memory holds the full history so a flush is lossless.
    const changed = this.healOrphanToolUses();
    // A merge (e.g. parallel tool_results) changes in-memory row indices, so the
    // turn-state sidecar rebuilt in memory no longer matches the unmerged rows on
    // disk. Reconcile both before the next turn persists those indices.
    if (changed && this.retainedToolResults === undefined) this.pendingNormalizedDiskSync = true;
    return changed;
  }

  /** Rewrite the durable transcripts through a full-history heal without
   * touching this live session (which may hold ephemeral foreground state).
   * This keeps disk rows aligned with the merged in-memory turn indices. */
  private syncNormalizedDiskIfNeeded(): void {
    if (!this.pendingNormalizedDiskSync || this.syncingNormalizedDisk || this.retainedToolResults !== undefined) return;
    this.pendingNormalizedDiskSync = false;
    if (!fs.existsSync(this.sessionFile)) return;
    this.syncingNormalizedDisk = true;
    try {
      new PersistentSession({ sessionFile: this.sessionFile });
    } catch (err) {
      log.warn("post-turn disk normalization failed", { sessionId: this.getSessionId(), error: (err as Error).message });
    } finally {
      this.syncingNormalizedDisk = false;
    }
  }

  getLastToolProtocolRepairReport(): ToolProtocolRepairReport {
    return { ...this.lastToolProtocolRepairReport };
  }

  /**
   * Walk the in-memory history and insert a synthetic `tool_result` for
   * every assistant `tool_use` that isn't followed (in the very next
   * message) by a matching `tool_result`. Those orphans happen when a
   * tool execution was aborted (app kill, user stop, watchdog) after the
   * provider's stream emitted the tool_use but before the runner
   * persisted the result. The next provider call would then send an
   * API-invalid message array and silently hang waiting for a response
   * the server never produces.
   *
   * Returns true if the in-memory state was modified. Callers usually
   * want `healAndPersist()` so disk and memory stay in sync; exposed
   * separately for callers that manage flushing on their own.
   *
   * Heal policy: synthesize `tool_result(isError=true, content="[interrupted: …]")`
   * for each orphan id. If the next message is already a user message
   * carrying other tool_result blocks, append the synthetic ones to that
   * message (one turn = one user response); otherwise insert a new user
   * message before whatever comes next. Idempotent — re-running on an
   * already-healed history is a no-op.
   */
  healOrphanToolUses(): boolean {
    const original = super.getMessages();
    let changed = false;
    const report = emptyToolProtocolRepairReport();

    // Pre-pass — drop orphan tool_results whose toolUseId never appears as
    // a tool_use in any assistant message. Provider APIs reject these with
    // "No tool call found for function call output with call_id ...".
    // Common shape that triggered it: assistant message with only text
    // (the tool_use was lost / never persisted), followed by user messages
    // carrying tool_result blocks — the cluster scan in pass 2 only walks
    // assistant→tool_result clusters, so it won't even visit these orphans.
    const validToolUseIds = new Set<string>();
    for (const m of original) {
      if (m.role !== 'assistant') continue;
      for (const c of m.content) {
        if ((c as { type?: string }).type === 'tool_use') {
          const id = (c as ToolUseContent).id;
          if (id) validToolUseIds.add(id);
        }
      }
    }
    const messages: Message[] = [];
    for (const m of original) {
      if (m.role !== 'user') {
        messages.push(m);
        continue;
      }
      const hasToolResult = m.content.some(
        (c) => (c as { type?: string }).type === 'tool_result',
      );
      if (!hasToolResult) {
        messages.push(m);
        continue;
      }
      const kept = m.content.filter((c) => {
        if ((c as { type?: string }).type !== 'tool_result') return true;
        const id = (c as ToolResultContent).toolUseId;
        return validToolUseIds.has(id);
      });
      if (kept.length === m.content.length) {
        messages.push(m);
      } else {
        changed = true;
        report.droppedUnmatchedResults += m.content.length - kept.length;
        if (kept.length > 0) messages.push({ ...m, content: kept });
        // else: message had ONLY orphan tool_results — drop it entirely
      }
    }

    const fixed: Message[] = [];

    let i = 0;
    while (i < messages.length) {
      const m = messages[i];

      if (m.role !== "assistant") {
        if (m.role === "user" && m.content.some((c) => (c as { type?: string }).type === "tool_result")) {
          const kept = m.content.filter((c) => (c as { type?: string }).type !== "tool_result");
          changed = true;
          report.droppedUnmatchedResults += m.content.length - kept.length;
          if (kept.length > 0) fixed.push({ ...m, content: kept });
        } else {
          fixed.push(m);
        }
        i++;
        continue;
      }

      const toolUses = m.content.filter(
        (c): c is ToolUseContent => (c as { type?: string }).type === "tool_use",
      );
      if (!toolUses.length) {
        fixed.push(m);
        i++;
        continue;
      }

      // Walk the cluster of consecutive *pure* tool_result user messages that
      // follow this assistant turn. The runner's `addToolResult` writes one
      // user message per tool_use_id, so parallel tool_calls expand to N
      // adjacent user messages — we must scan all of them, not just `i+1`.
      // Stops at: next assistant, end of history, or a user message that
      // carries any non-tool_result content (real user text shouldn't be
      // collapsed into the cluster).
      const resultsByCallId = new Map<string, ToolResultContent>();
      let trailingImageMsgs: Message[] = [];
      let j = i + 1;
      while (j < messages.length) {
        const nx = messages[j];
        if (nx.role !== "user") break;
        const onlyToolResults = nx.content.every(
          (c) => (c as { type?: string }).type === "tool_result",
        );
        const onlyImages = nx.content.every(
          (c) => (c as { type?: string }).type === "image",
        );
        if (onlyToolResults) {
          for (const c of nx.content) {
            const tr = c as ToolResultContent;
            // First non-interrupted result wins; otherwise first-seen wins.
            // This drops duplicates (e.g. real result + later synthetic
            // interrupted, or two synthetic markers from repeated heals).
            const existing = resultsByCallId.get(tr.toolUseId);
            const isInterrupted =
              tr.isError === true && tr.content === INTERRUPTED_TOOL_RESULT;
            if (!existing || (existing.content === INTERRUPTED_TOOL_RESULT && !isInterrupted)) {
              resultsByCallId.set(tr.toolUseId, tr);
            }
          }
          j++;
        } else if (onlyImages && resultsByCallId.size > 0) {
          // Image trailer emitted by `addToolResult(...images)` — keep it
          // attached after the merged tool_result message; doesn't break the
          // cluster scan.
          trailingImageMsgs.push(nx);
          j++;
        } else {
          break;
        }
      }

      const allCallIds = toolUses.map((t) => t.id);
      const orphanIds = allCallIds.filter((id) => !resultsByCallId.has(id));
      report.synthesizedOrphanResults += orphanIds.length;
      for (const id of orphanIds) {
        resultsByCallId.set(id, {
          type: "tool_result",
          toolUseId: id,
          content: INTERRUPTED_TOOL_RESULT,
          isError: true,
        });
      }

      // Order results to match the assistant's tool_use declaration order;
      // tool_results whose toolUseId has no matching tool_use in this
      // assistant message are dropped — keeping them produces a
      // function_call_output without function_call, which providers reject
      // with "No tool call found for function call output with call_id ...".
      const orderedResults: MessageContent[] = [];
      let droppedOrphanResults = 0;
      for (const id of allCallIds) {
        const r = resultsByCallId.get(id);
        if (r) orderedResults.push(r);
      }
      for (const id of resultsByCallId.keys()) {
        if (!allCallIds.includes(id)) droppedOrphanResults++;
      }
      report.droppedUnmatchedResults += droppedOrphanResults;

      // Detect whether the rewrite changes anything observable: orphan
      // synthesis, dedup of duplicate tool_call_ids, or merging multiple
      // adjacent user messages into one.
      const originalCluster = messages.slice(i + 1, j);
      const originalToolResultMsgs = originalCluster.filter((mm) =>
        mm.content.every((c) => (c as { type?: string }).type === "tool_result"),
      );
      const originalToolResultCount = originalToolResultMsgs.reduce(
        (sum, mm) => sum + mm.content.length,
        0,
      );
      const distinctOriginalResultIds = new Set(
        originalToolResultMsgs.flatMap((message) =>
          message.content.map((content) =>
            (content as { toolUseId?: unknown }).toolUseId,
          ),
        ),
      ).size;
      report.mergedParallelResultMessages += Math.max(0, originalToolResultMsgs.length - 1);
      report.deduplicatedResults += Math.max(
        0,
        originalToolResultCount - distinctOriginalResultIds,
      );
      if (
        orphanIds.length > 0 ||
        droppedOrphanResults > 0 ||
        originalToolResultMsgs.length > 1 ||
        originalToolResultCount !== orderedResults.length
      ) {
        changed = true;
      }

      fixed.push(m);
      if (orderedResults.length > 0) {
        fixed.push({
          role: "user",
          content: orderedResults,
          ...(m.turnId ? { turnId: m.turnId } : {}),
        });
      }
      for (const im of trailingImageMsgs) fixed.push(im);

      i = j;
    }

    report.changed = changed;
    this.lastToolProtocolRepairReport = report;
    if (!changed) return false;

    // Preserve the rolling summary + resources across the merge — clearing and
    // re-adding would null turnState and drop them (see method doc). Active
    // checkpoint boundaries must follow the same rewrite as the message rows.
    this.replaceMessagesPreservingContext(fixed, {
      // Counts alone cannot prove equivalence: ordering or image placement may
      // also change during a merge. Session verifies the complete ordered
      // projection before retaining any memory-only foreground request bytes.
      preserveForegroundForParallelResultMerge: report.mergedParallelResultMessages > 0
        && report.synthesizedOrphanResults === 0
        && report.droppedUnmatchedResults === 0
        && report.deduplicatedResults === 0,
    });
    return true;
  }

  /** Override: in-memory add + atomic append to disk. */
  override addMessage(role: Message["role"], content: MessageContent[], turnId?: number): Message {
    this.syncNormalizedDiskIfNeeded();
    this.retireBoundContextBeforeMutation();
    const message = super.addMessage(role, content, turnId);
    this.appendToDisk(message);
    this.writeContextToDisk();
    return message;
  }

  /** Override: start a tracked UI turn + atomic append to disk. */
  override beginUserTurn(content: MessageContent[]): number {
    this.syncNormalizedDiskIfNeeded();
    this.retireBoundContextBeforeMutation();
    const id = super.beginUserTurn(content);
    this.appendToDisk({ role: "user", content, turnId: id });
    this.writeContextToDisk();
    return id;
  }

  override completeActiveTurn(outcome?: string): void {
    super.completeActiveTurn(outcome);
    this.writeContextToDisk();
  }

  override addHistoryResource(resource: HistoryResource): void {
    super.addHistoryResource(resource);
    this.writeContextToDisk();
  }

  override recordCompletedWork(input: CompletedWorkInput): CompletedWorkEntry | undefined {
    const entry = super.recordCompletedWork(input);
    if (entry) this.writeContextToDisk();
    return entry;
  }

  override updateExecutionPlan(update: ExecutionPlanUpdate): ExecutionPlanState {
    const plan = super.updateExecutionPlan(update);
    this.writeContextToDisk();
    return plan;
  }

  override ensureExecutionPlanAnchor(): ExecutionPlanState {
    const plan = super.ensureExecutionPlanAnchor();
    this.writeContextToDisk();
    return plan;
  }

  override clearExecutionPlan(): void {
    super.clearExecutionPlan();
    this.writeContextToDisk();
  }

  override applyHistorySummary(summary: string, turnIds: readonly number[]): void {
    super.applyHistorySummary(summary, turnIds);
    this.writeContextToDisk();
  }

  override applyActiveCheckpointSummary(summary: string, checkpointThroughMessageIndex: number): string {
    const appliedSummary = super.applyActiveCheckpointSummary(summary, checkpointThroughMessageIndex);
    this.writeContextToDisk();
    return appliedSummary;
  }

  /**
   * Overwrite the backing file with the current in-memory state.
   * Called after `compact()` so the on-disk jsonl matches the compacted view.
   */
  override compact(summary: string): void {
    this.retireBoundContextBeforeMutation();
    super.compact(summary);
    this.flushToDisk();
    this.writeContextToDisk();
  }

  /** Truncate the on-disk history to match an empty in-memory session. */
  override clear(): void {
    this.retireBoundContextBeforeMutation();
    super.clear();
    try {
      if (fs.existsSync(this.sessionFile)) fs.truncateSync(this.sessionFile, 0);
      if (fs.existsSync(this.contextFile)) fs.unlinkSync(this.contextFile);
    } catch (err) {
      console.warn(`[persistent-session] truncate failed ${this.sessionFile}: ${(err as Error).message}`);
    }
  }

  // ── Disk writes ────────────────────────────────────────────────────────

  /**
   * Append a single record to the jsonl file. `fs.appendFileSync` with
   * `{ flag: "a" }` is atomic for writes up to PIPE_BUF (~4K) on POSIX; for
   * larger payloads we fall back to a write+fsync on a tmp file + rename,
   * but in practice a single message is well under that limit.
   */
  private appendToDisk(record: Message): void {
    this.retireBoundContextBeforeMutation();
    this.ensureDir();
    const line = JSON.stringify({ ...record, ts: Date.now() }) + "\n";
    try {
      fs.appendFileSync(this.sessionFile, line, "utf-8");
    } catch (err) {
      console.warn(`[persistent-session] append failed ${this.sessionFile}: ${(err as Error).message}`);
    }
  }

  /**
   * Rewrite the entire file from current in-memory state — used by compact()
   * so the on-disk view drops old content along with memory.
   */
  private flushToDisk(): void {
    this.retireBoundContextBeforeMutation();
    this.ensureDir();
    const tmp = `${this.sessionFile}.tmp`;
    try {
      const lines = this.getMessages()
        .map((m) => JSON.stringify({
          role: m.role,
          content: m.content,
          ...(m.turnId ? { turnId: m.turnId } : {}),
          ts: Date.now(),
        }))
        .join("\n");
      fs.writeFileSync(tmp, lines ? lines + "\n" : "", "utf-8");
      fs.renameSync(tmp, this.sessionFile);
    } catch (err) {
      console.warn(`[persistent-session] flush failed ${this.sessionFile}: ${(err as Error).message}`);
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  private loadContextFromDisk(discardActiveCheckpoint = false, transcript = ""): void {
    if (!fs.existsSync(this.contextFile)) {
      this.restoreContextState(null);
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.contextFile, "utf-8"));
      this.boundContextNeedsRetirement = !!parsed?.retainedToolResultCommit;
      const raw = selectContextSnapshot(parsed, transcript, false);
      if (!raw) {
        this.restoreContextState(null);
        return;
      }
      // Skipped rows break the sidecar's index mapping, even if the original
      // user anchor survives. A same-turn steer cannot prove that mapping.
      // Replay valid history instead; keep the other summary/ledger state.
      let discardedCheckpoint = false;
      if (discardActiveCheckpoint && raw.activeTurn) {
        discardedCheckpoint = raw.activeTurn.checkpointSummary !== undefined
          || raw.activeTurn.checkpointThroughMessageIndex !== undefined;
        delete raw.activeTurn.checkpointSummary;
        delete raw.activeTurn.checkpointThroughMessageIndex;
      }
      const repaired = this.restoreContextState(raw);
      if (repaired || discardedCheckpoint) {
        const report = this.lastToolProtocolRepairReport;
        const benignParallelNormalization = report.changed
          && report.synthesizedOrphanResults === 0
          && report.droppedUnmatchedResults === 0
          && report.mergedParallelResultMessages > 0;
        const detail = { sessionId: this.getSessionId() };
        if (benignParallelNormalization) {
          log.info("context sidecar normalized after parallel result merge", detail);
        } else {
          log.warn("context sidecar repaired", detail);
        }
        this.writeContextToDisk();
      }
    } catch (err) {
      console.warn(`[persistent-session] failed to read context ${this.contextFile}: ${(err as Error).message}`);
      this.restoreContextState(null);
    }
  }

  private writeContextToDisk(): void {
    const state = this.getSerializedContextState();
    try {
      if (!state) {
        if (fs.existsSync(this.contextFile)) fs.unlinkSync(this.contextFile);
        this.boundContextNeedsRetirement = false;
        return;
      }
      this.ensureDir();
      const tmp = `${this.contextFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf-8");
      fs.renameSync(tmp, this.contextFile);
      this.boundContextNeedsRetirement = false;
    } catch (err) {
      console.warn(`[persistent-session] context write failed ${this.contextFile}: ${(err as Error).message}`);
    }
  }

  /** A bound sidecar is valid for only two exact transcript generations. Retire
   * it to its selected durable context BEFORE ordinary writes can create a
   * third generation. Use the full on-disk state, never trimmed/mutated memory.
   * Legacy unbound sessions retain their existing persistence behavior. */
  private retireBoundContextBeforeMutation(): void {
    this.reconciliationReceipt = undefined;
    if (!this.boundContextNeedsRetirement) return;
    const transcript = fs.readFileSync(this.sessionFile, "utf-8");
    const parsed = JSON.parse(fs.readFileSync(this.contextFile, "utf-8"));
    const selected = selectContextSnapshot(parsed, transcript, true);
    if (!parsed?.retainedToolResultCommit) {
      this.boundContextNeedsRetirement = false;
      return;
    }
    const tmp = `${this.contextFile}.tmp`;
    try {
      // Keep the original transcript unchanged throughout retirement. A stop
      // before this rename leaves a valid binding; afterwards plain context no
      // longer depends on the next append being followed by a context write.
      fs.writeFileSync(tmp, JSON.stringify(selected, null, 2) + "\n", "utf-8");
      fs.renameSync(tmp, this.contextFile);
      const persisted = JSON.parse(fs.readFileSync(this.contextFile, "utf-8"));
      if (persisted?.retainedToolResultCommit || !isDeepStrictEqual(persisted, selected)) {
        throw new Error("Retained result context retirement readback mismatch");
      }
      this.boundContextNeedsRetirement = false;
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* do not mask retirement failures */ }
    }
  }

  private ensureDir(): void {
    const dir = path.dirname(this.sessionFile);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
}
