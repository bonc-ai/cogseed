import type { ToolExecutionUnconfirmed } from "../shared/tool-execution.js";
import type { ToolDefinition } from "../providers/base.js";
import { createLogger } from "../shared/logger.js";

const log = createLogger("tool-definitions");

/** Runner-owned identity of one actual provider invocation. Anonymous sessions
 * and untracked helper turns deliberately omit their unavailable identity. */
export type ToolInvocationIdentity = Readonly<{
  toolUseId: string;
  toolName: string;
  sessionId?: string;
  turnId?: number;
}>;

/** Context passed to a tool when it executes. */
export type ToolContext = {
  /** Immutable, per-invocation provider/session identity; never sourced from state. */
  readonly invocation?: ToolInvocationIdentity;
  workingDir?: string;
  signal?: AbortSignal;
  /** Host-only synchronous acknowledgement at the actual dispatch boundary,
   * after approval/authorization and abort checks. Marks that an action may have
   * begun, so idle timeout has an unknown outcome. Does not defer cancellation
   * or wait for a receipt. Never call for preparation, discovery or approval. */
  onDispatched?: () => void;
  /** Host-only handshake immediately before an irreversible atomic save.
   * Once called, cancellation waits for this tool's real result/receipt.
   * Preparation, approval and lock waits must remain cancellable. */
  beginAtomicCommit?: () => void;
  /** Emit user-visible progress while a long-running tool is still executing. */
  emitProgress?: (progress: ToolProgress) => void;
  /** Arbitrary context data tools can read/write. */
  state: Record<string, unknown>;
};

export type ToolProgress = {
  /** Short phase id, e.g. "upload", "poll", "download". */
  phase?: string;
  /** Human-readable status text for the process rail. */
  message: string;
  /** Optional structured metadata for renderers / logs.
   * Set `heartbeat: true` for "still running" keepalive updates that should
   * not reset the runner's tool-idle watchdog. */
  data?: Record<string, unknown>;
};

/** Image content that can ride along with a tool result. */
export type ToolResultImage = {
  /** Base64-encoded bytes (no data: prefix). */
  data: string;
  /** e.g. 'image/jpeg', 'image/png'. */
  mediaType: string;
  /** Display name of the produced image, when the tool knows one. */
  name?: string;
  /** Read-only path to the image on disk. Carried into the text handle the model
   *  receives once the image leaves the request (see `shared/tool-result-images.ts`),
   *  so "externalized" still leaves a way to read it back. */
  readonlyPath?: string;
};

/** Host-observed text snapshot, never derived from proposed offsets or model text.
 * Offsets use JS UTF-16 characters, matching the file reader's slice operation.
 * Candidate evidence only: policies must discard it if the body is not intact. */
export type FileReadEvidence = {
  sourceId: string;
  sourceHash: string;
  totalChars: number;
  charStart: number;
  charEnd: number;
};

/** Result returned from a tool execution. */
export type ToolResult = {
  content: string;
  /** Host-only actual read coverage; never serialized into model messages. */
  fileRead?: FileReadEvidence;
  /** Host-only handoff for process output that was streamed to a session temp
   * file instead of being truncated at the in-memory capture threshold. The
   * final host result transformer must content-address/adopt this file before
   * the result enters model context. Never expose this path in `content`. */
  streamedOutput?: {
    path: string;
    size: number;
    sourceTruncated?: boolean;
    /** Producer proof for the captured source; absence is unknown. */
    sourceStatus?: 'complete' | 'incomplete' | 'unknown';
  };
  /** Host-only metadata for an oversized result persisted outside model
   *  context. The runner forwards it to UI events, but only `content` enters
   *  the conversation, so the model never learns the backing path. */
  persistedOutput?: { path: string; size: number; ref: string; sourceVersion?: string; sourceStatus?: 'complete' | 'incomplete' | 'unknown' };
  /** Optional image payload. Delivered to the model as a user message
   *  immediately following the tool_result message (works across providers
   *  even when the provider's tool_result channel doesn't accept images). */
  images?: ToolResultImage[];
  isError?: boolean;
  /** Host-owned evidence, never copied from raw provider output. Stops incomplete. */
  execution?: ToolExecutionUnconfirmed;
  /** Terminal tool: end the run after committing this result, WITHOUT a
   *  follow-up inference. The model's text streamed in the same round becomes
   *  the final reply; no synthesis call is made. Used for actions that are the
   *  deliberate last act of a turn — e.g. handing the conversation off to
   *  another agent, where a commander "synthesis" turn would be wasted. */
  endTurn?: boolean;
  /** Control-plane tool: after committing this result, close the tool phase and
   *  run exactly one final, tool-free inference carrying this control prompt.
   *  That round's text is the delivered reply. Used when a loop must finish
   *  before the answer is written (e.g. KSTAR closure). */
  finalizeWithPrompt?: string;
  /** Host-only task phase. `true` means the tracked task is still open: the
   *  runner withholds long assistant text and rejects a final answer until a
   *  later tool result closes the phase. Never sent to the model. */
  workPhase?: boolean;
  /** Host-only control-plane signal. `true` means this trusted host tool paused
   *  for explicit user confirmation before retrying (e.g. target confirmation),
   *  allowing the next assistant turn to explain the confirmation prompt within
   *  the pause text budget. Never sent to the model and never inferred from
   *  untrusted tool output strings. */
  requestsUserConfirmation?: boolean;
};

/** A tool that can be called by the agent during an LLM interaction. */
export interface AgentTool {
  /** Tool name (must be unique within an agent run). */
  readonly name: string;
  /** Human-readable description shown to the LLM. */
  readonly description: string;
  /** JSON Schema for the tool's input parameters. */
  readonly inputSchema: Record<string, unknown>;

  /** Host-only initial phase for an already-open tracked task. Assistant text
   *  before the task closes is working trace; the runner caps/discards it and
   *  requires the task to close before a final reply. Never sent to the model. */
  readonly workPhase?: boolean;
  /** Whether this tool may run concurrently with ADJACENT same-mode tool
   *  calls in one tool-use batch. Defaults to "sequential". Only
   *  side-effect-free, `ctx.state`-non-mutating tools (read / list / grep /
   *  search / web / kb_read …) should opt into "parallel"; write / edit /
   *  delete / bash / pdf / generate / connector-call / skill tools stay
   *  sequential. Engine-internal — never sent to the model. */
  readonly executionMode?: "sequential" | "parallel";

  /** Execute the tool with the given input. */
  execute(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export const TOOL_DESCRIPTION_SOFT_BUDGET_CHARS = 480;
export const SCHEMA_DESCRIPTION_SOFT_BUDGET_CHARS = 220;

/** Convert an AgentTool to the provider ToolDefinition format. */
export function toToolDefinition(tool: AgentTool): ToolDefinition {
  const description = normalizeDescription(tool.description);
  warnLongDescriptionOnce(
    `tool:${tool.name}:description`,
    tool.name,
    "tool description",
    description.length,
    TOOL_DESCRIPTION_SOFT_BUDGET_CHARS,
  );
  return {
    name: tool.name,
    description,
    inputSchema: compactSchema(tool.inputSchema, tool.name),
  };
}

const DROPPED_SCHEMA_KEYS = new Set([
  "$comment",
  "$schema",
  "example",
  "examples",
  "markdownDescription",
]);

const warnedLongDescriptions = new Set<string>();

function compactSchema(value: Record<string, unknown>, toolName: string): Record<string, unknown> {
  const compacted = compactSchemaValue(value, toolName, "/inputSchema");
  return isRecord(compacted) ? compacted : value;
}

function compactSchemaValue(value: unknown, toolName: string, pointer: string): unknown {
  if (Array.isArray(value)) {
    return value.map((entry, index) => compactSchemaValue(entry, toolName, `${pointer}/${index}`));
  }
  if (!isRecord(value)) return value;

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (DROPPED_SCHEMA_KEYS.has(key)) continue;
    if (key === "description" && typeof entry === "string") {
      const description = normalizeDescription(entry);
      warnLongDescriptionOnce(
        `schema:${toolName}:${pointer}/description`,
        toolName,
        `schema description at ${pointer}`,
        description.length,
        SCHEMA_DESCRIPTION_SOFT_BUDGET_CHARS,
      );
      out[key] = description;
    } else {
      out[key] = compactSchemaValue(entry, toolName, `${pointer}/${escapePointerSegment(key)}`);
    }
  }
  return out;
}

function normalizeDescription(text: string): string {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function warnLongDescriptionOnce(
  key: string,
  toolName: string,
  field: string,
  chars: number,
  softBudget: number,
): void {
  if (chars <= softBudget || warnedLongDescriptions.has(key)) return;
  warnedLongDescriptions.add(key);
  log.warn("tool definition description exceeds soft budget; sent untruncated", {
    tool: toolName,
    field,
    chars,
    softBudget,
  });
}

function escapePointerSegment(value: string): string {
  return value.replace(/~/g, "~0").replace(/\//g, "~1");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Helper to define a tool inline. */
export function defineTool(opts: {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  executionMode?: "sequential" | "parallel";
  workPhase?: boolean;
  execute: (input: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
}): AgentTool {
  return {
    name: opts.name,
    description: opts.description,
    inputSchema: opts.inputSchema,
    ...(opts.executionMode ? { executionMode: opts.executionMode } : {}),
    ...(opts.workPhase !== undefined ? { workPhase: opts.workPhase } : {}),
    execute: opts.execute,
  };
}
