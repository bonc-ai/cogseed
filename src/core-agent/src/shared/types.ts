import type { ToolExecutionUnconfirmed } from "./tool-execution.js";
/** Unified message content types for LLM interactions. */
export type TextContent = {
  type: "text";
  text: string;
};

export type ImageContent = {
  type: "image";
  /** Base64-encoded image data or URL. */
  data: string;
  mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  /** Producing `tool_use` id when this image came from a tool result. Absent for
   *  user attachments, whose vision path is separate. Attribution is what lets the
   *  host externalize exactly the tool images when a request is over budget
   *  (see `shared/tool-result-images.ts`) instead of guessing by position. */
  toolUseId?: string;
  /** Display name of the produced image, when the tool knows one. */
  name?: string;
  /** Read-only path the model may read with file tools once the image is
   *  externalized to a text handle. */
  readonlyPath?: string;
  /** Set once this occurrence has been replaced by its text handle in a request.
   *  The mark makes the decision replay-stable rather than re-derived per request. */
  offloaded?: boolean;
};

export type ToolUseContent = {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** Opaque provider state for replaying tool calls, notably Gemini thought signatures. */
  thoughtSignature?: string;
};

export type ToolResultContent = {
  type: "tool_result";
  toolUseId: string;
  content: string;
  isError?: boolean;
  /** Durable host-only execution evidence; omitted from model projections. */
  execution?: ToolExecutionUnconfirmed;
};

/** Reasoning / chain-of-thought block emitted by reasoning models.
 *  Must be round-tripped back to the API on the next turn — DeepSeek's
 *  reasoner endpoints 400 with "reasoning_content in the thinking mode must
 *  be passed back" if the prior assistant turn's reasoning is dropped from
 *  history. `thinkingSignature` is opaque per-provider state: for OpenAI-
 *  compatible reasoners it's the JSON field name to write back
 *  (`reasoning_content` / `reasoning` / `reasoning_text`); for Anthropic
 *  encrypted thinking it's the signature blob. */
export type ThinkingContent = {
  type: "thinking";
  thinking: string;
  thinkingSignature?: string;
  redacted?: boolean;
};

export type MessageContent =
  | TextContent
  | ImageContent
  | ToolUseContent
  | ToolResultContent
  | ThinkingContent;

export type MessageRole = "user" | "assistant" | "system";

export type Message = {
  role: MessageRole;
  content: MessageContent[];
  /**
   * CogSeed-owned UI turn identity. Assigned by Session, persisted for healing /
   * restart, and stripped from provider-facing projections. Models never
   * create, read, or reconcile this field.
   */
  turnId?: number;
};

/** Presence-aware usage. Prefer authoritative totalInputTokens for complete
 * input; otherwise all three legacy input buckets must be known. Absence of a
 * count means unknown; numeric zero remains meaningful. A successful response
 * with no usage is an empty object, distinct from no contribution. With an
 * incomplete wire breakdown, legacy inputTokens may remain SDK-normalized and
 * must not be used to infer exact fresh input or a price estimate. */
export type Usage = {
  /** Authoritative inclusive prompt total from the wire, when known. */
  totalInputTokens?: number;
  /** Uncached input, excluding cache reads AND writes (legacy contract). */
  inputTokens?: number;
  outputTokens?: number;
  /** Cache-read input. In a sum, absent if any contribution omitted it. */
  cacheReadTokens?: number;
  /** Cache-write input. In a sum, absent if any contribution omitted it. */
  cacheWriteTokens?: number;
  /** Reported inclusive total, or a safe sum of known inclusive input and
   * output counts. Never a fallback for missing input/output evidence. */
  totalTokens?: number;
};

/** Cache counts received from compatible providers are untrusted at runtime. */
export function isValidTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Stop reasons from LLM API calls. */
export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "stop_sequence";

/** Streaming event types. */
export type StreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "retry"; attempt: number; reason: string }
  | { type: "provider_fallback"; reason: "auth" | "no_first_event_timeout"; providerId: string }
  | { type: "tool_use_start"; id: string; name: string }
  | { type: "tool_use_delta"; id: string; input: string }
  | { type: "tool_use_end"; id: string }
  | { type: "message_start"; usage?: Partial<Usage> }
  | {
      type: "message_end";
      stopReason: StopReason;
      usage?: Partial<Usage>;
      /**
       * Full reconstructed assistant message content. Populated by providers
       * whose stream emits it at the end (pi-provider fills this from pi-ai's
       * `done.message`), allowing callers to feed the tool-loop / session
       * persistence without running a second non-streaming completion.
       */
      content?: MessageContent[];
      /** Model id echoed back so CompletionResult callers can record it. */
      model?: string;
      /** Bounded model identifier actually reported by the endpoint. */
      reportedModel?: string;
    }
  | { type: "error"; error: Error };
