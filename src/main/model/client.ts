/**
 * Model interaction client.
 *
 * Thin wrapper over the core-agent backend — see `./core-agent/client.ts`
 * for the actual implementation. This file exists so feature code can
 * keep doing `require('../model/client')` / `import { chatWithModel } from
 * '../model/client'` with no path changes.
 *
 * Public API:
 *   - `chatWithModel(opts)`        — blocking; returns { ok, text, error }
 *   - `streamChatWithModel(opts)`  — async generator yielding SSE-shape events
 *
 * Types (`ChatOptions`, `ChatResult`, `StreamEvent`) are defined here as the
 * cross-module contract between features/ and model/.
 */

import type { AgentTool, HistoryResource } from '#core-agent';
import type { OntologyAnswerEvidenceBundle } from '../features/cognition/ontology-answer-validation';
import type { SkillInvokeTrigger, SkillSystem } from '../features/expert_signals/types';
import type { SkillBodyReadEvidence } from '../features/expert_signals';

export interface ShellApprovalInput {
  toolName: 'bash' | 'interactive_cli_start';
  command: string;
  workingDir: string;
  signal?: AbortSignal | null;
}

/** Invocation-local grant; execution reporting never contains command inputs. */
export interface ShellApprovalGrant {
  requestId: string;
  record(requestId: string, phase: 'started' | 'succeeded' | 'failed', resultCode?: string): Promise<void>;
}

export type ShellApprovalDecision = string | null | ShellApprovalGrant;

import {
  abortActiveSession as _abortActiveSession,
  abortActiveSessionsForConversation as _abortActiveSessionsForConversation,
  hasActiveSession as _hasActiveSession,
  chatWithModel as _chatWithModel,
  streamChatWithModel as _streamChatWithModel,
} from './core-agent/client';

export interface StreamEvent {
  type: 'progress' | 'event' | 'delta' | 'final' | 'error' | 'done';
  text?: string;
  event?: Record<string, unknown>;
  aborted?: boolean;
  /** PR209 评审 M9：progress 的来源标记——'thinking' = 模型思考流聚合段
   *  （event-mapper flushThink 产出）。bus 旧格式 processItems 据此把
   *  同段思考续写到上一条（一次思考一条记录，与投影层 cardinality 一致），
   *  而非逐条 append 洪泛挤占 300 上限。其它 progress（retry/compaction/
   *  context_status 等）不带此标记，行为不变。 */
  origin?: 'thinking';
  /** Structured source for terminal failures. */
  failureKind?: 'model' | 'config' | 'dependency' | 'validation' | 'operation' | 'runtime';
  /** Stable low-cardinality reason paired with `failureKind`. */
  failureCode?: string;
  /** Runtime phase where the terminal failure occurred. */
  failurePhase?: 'preflight' | 'provider_wait' | 'model_text' | 'tool_input' | 'tool' | 'compaction';
  /** Only present on the main-chat `final` event when the assistant text
   * contained a fenced `agent-input-form` block. Carries the parsed form
   * payload + the msgIndex at which the assistant message will land, so
   * the renderer can attach the widget live. */
  form?: unknown;
  msgIndex?: number;
}

export interface ChatResult {
  ok: boolean;
  text: string;
  error: string;
  aborted: boolean;
}

export interface ChatAttachmentMetadata {
  hasAttachments: boolean;
  attachmentTypes: string[];
}

/** Host-owned result of a cross-session cognition save. Persisted with the
 * assistant message so the user sees the real status even if model narration
 * omits or misstates it.
 *
 * 2026-09-28 四病整改（设计 7.0 修7 / 深探 F39）：教学回执并入保存回执——
 * 旧记忆条目 replace 第三层（旧链）产出的教学信号没有 asset/candidate 快照，
 * 但 teaching-service 落信号时必建候选（signal.candidateIds[0]），所以以
 * `target: 'candidate'` + `outcome: 'taught-pending-review'` 装进同一回执链，
 * 渲染层不再有独立教学卡。 */
export interface CognitionSaveReceipt {
  target: 'asset' | 'candidate' | 'ontology';
  moduleId?: string;
  version?: number;
  id: string;
  summary: string;
  outcome: 'created' | 'already-confirmed' | 'pending-review' | 'merged' | 'fused-update-pending' | 'taught-pending-review' | 'ontology-saved' | 'ontology-pending';
  mdRollback?: { ontologyId: string; targetVersion: number; appliedVersion: number };
}

export interface ChatResolvedRuntime {
  providerId: string;
  modelId: string;
  profileId?: string;
  entryId?: string;
  toolNames: string[];
}

/** Optional host-owned lifecycle sink for shared execution records. The model
 * layer emits only bounded callback data and never imports execution storage. */
export interface ChatExecutionLifecycle {
  queued(input: {
    kind?: 'core-agent';
    sessionId?: string;
    conversationId?: string;
    agentId?: string;
  }): void | Promise<void>;
  started(input: {
    kind?: 'core-agent';
    sessionId?: string;
    conversationId?: string;
    agentId?: string;
  }): void | Promise<void>;
  event(type: string, metadata?: Record<string, unknown>, at?: string): void | Promise<void>;
  artifact(input: { cid: string; artifactId: string; title: string }): void | Promise<void>;
  terminal(input: {
    status: 'completed' | 'failed' | 'cancelled' | 'timed_out';
    sessionId?: string;
    output?: string;
  }): void | Promise<unknown>;
}

/** Raw SDK post-policy projection, before its generator can commit results. */
export interface CanonicalToolResultReceipt {
  invocation: Readonly<Required<import('#core-agent').ToolInvocationIdentity>>;
  result: import('#core-agent').RetainedToolResult['result'];
}

export interface ChatOptions {
  /** Host-only retained source fence at each actual model dispatch. */
  beforeModelDispatch?: () => void;
  /** Generic HOST-authorized live operation deadline; never inferred from raw tool/model data. */
  toolProgressLease?: (callId:string,data:unknown)=>number|null;
  /** Optional generic whole-cluster policy proof; feature host owns durable storage. */
  completionPolicy?: import('./core-agent/completion-policy').CompletionPolicyCallbacks;
  /** Feature-host prevalidation, uncached INITIAL load under the existing sessionLock. */
  requiredActiveTurnId?: number;
  /** Revalidate feature-owned evidence under the existing sessionLock, before any default load. */
  validateRetainedToolResults?: () => Promise<void>;
  /** Strict initial-load HOST proof, awaited after constructor initialization.
   * Return a synchronous fence; it runs immediately before persistent construction. */
  authorizeInitialLoad?: () => Promise<() => void>;
  retainedToolResults?: readonly import('#core-agent').RetainedToolResult[];
  /** Awaited durability barrier. Failure terminates this stream before SDK commitment. */
  onCanonicalToolResult?: (receipt: CanonicalToolResultReceipt) => Promise<void>;

  userId: string;
  message: string;
  sessionId?: string;
  /** Continue a verified failed active turn in the same persistent session.
   * Falls back to a normal new turn if no active turn remains. */
  resumeActiveTurn?: boolean;
  /** Extra system prompt prepended to core-agent's auto-generated skills block.
   * Use this for conversation-level rules that must stay in context for every
   * turn (kept on the system channel, not duplicated into each user message). */
  systemPrompt?: string;
  /** Governed, turn-local evidence attached to automatically injected
   * Semantica assets. It is consumed only by the final response gate. */
  recallAnswerEvidence?: OntologyAnswerEvidenceBundle;
  /** Human-readable actor name used in user-facing local permission prompts. */
  agentName?: string;
  /** Working directory for tool execution (list_files, read_file, bash, etc.).
   * Defaults to process.cwd() if omitted. */
  workingDir?: string;
  /** Image attachments forwarded to vision-capable providers. `data` is base64
   * (no `data:` prefix). Used by `features/contexts_extract` for vision-based
   * description of uploaded images in the knowledge base staging area. */
  images?: Array<{ data: string; mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' }>;
  /** Current-turn attachment metadata forwarded only as provider request
   * metadata. CogSeed-managed LLM uses it server-side to route model families;
   * third-party providers do not receive it. */
  attachmentMetadata?: ChatAttachmentMetadata;
  /** Durable, host-verified resources that should survive history summaries. */
  historyResources?: HistoryResource[];
  /** Hard idle window (seconds) for the tool-execution phase and cold start
   *  (before the first stream event). Default 1800. core-agent's per-tool
   *  watchdog stays authoritative for tool stalls; this is the outer backstop. */
  idleTimeout?: number;
  /** Short idle window (seconds) applied ONLY after ordinary assistant text
   *  has begun streaming with NO tool in flight. Catches a provider stream
   *  that started then went silent mid-generation, without false-killing
   *  cold starts, post-tool model thinking, or long/silent tools (those run
   *  under `idleTimeout` + the per-tool watchdog). Default 180. */
  streamIdleTimeout?: number;
  /** Max tool-call rounds in a single turn before the run is force-ended with
   *  "(Tool loop limit reached)". Undefined → core-agent schema default (100).
   *  Group chat pins this for the commander (120) and named agent workers (100),
   *  which legitimately run long multi-step builds (e.g. DeepResearcher
   *  gathering); loop_detection still guards true runaway loops. */
  maxToolLoops?: number;
  /** Per-turn tool invocation budget; zero explicitly allows no tool calls. */
  maxToolCalls?: number;
  /** Host-selected tool names to exclude from this invocation. */
  toolDenylist?: readonly string[];
  /** Omit execution-plan instructions when the host disables planning this turn. */
  suppressExecutionPlanInstructions?: boolean;
  /**
   * Hard opt-out of every tool for this turn: no local tools, no file tools,
   * no MCP, no extras. For explain-only callers such as
   * `features/conversation_aside`.
   *
   * Note `maxToolLoops: 0` does NOT do this — falsy values are dropped by the
   * option spreads on the way to the runner, so the turn keeps the default loop
   * budget and the full tool set.
   */
  disableTools?: boolean;
  /** Restrict tools to a read-only allowlist (anonymous worker helper use only). */
  toolAccess?: 'read-only';
  /** Host-selected closed allowlist applied after read-only policy and before
   * denylist. Unlike denylist, absent means "no extra allowlist narrowing". */
  toolAllowlist?: readonly string[];
  /**
   * Run this call on an in-memory session that never writes a session file
   * (no `<sessionId>.jsonl` / `.context.json` under cloud/sessions). Used by
   * internal one-shot calls whose content must not persist — notably the
   * skill instruction audit (attacker-authored text must not reach disk or
   * a resumable context). Defaults to false: every other caller keeps its
   * existing persistent-session behavior byte-for-byte.
   */
  ephemeralSession?: boolean;
  abortSignal?: AbortSignal | null;
  /** Legacy openclaw CLI timeout — ignored, retained for signature parity. */
  timeout?: number;
  /** Subset of skill ids to inject into this call's system prompt. Undefined
   * keeps the legacy behavior (every discovered skill is listed). Empty array
   * produces no skills block — used when the target agent declares
   * `skill_list: []`. Sourced from the target agent's `skill_list` field
   * (see `features/agents.ts`). */
  skillList?: string[];
  /** User-explicit skill refs selected in the composer. Open/global skills
   *  named here may be rendered even when an agent skill allowlist is active. */
  forceOpenSkillRefs?: readonly string[];
  /** Project-scope skill allowlist applied ONLY to the System A render
   *  block (`getSystemPromptBlock`). Resolved from the conversation's
   *  project bindings at the top of `runTurn`. The runner intersects this
   *  with `skillList` for prompt rendering but leaves SkillStore (System B,
   *  agent's self-evolved skills) constrained by `skillList` alone — so
   *  agents in projects retain access to their own evolved skills.
   *  Undefined = orphan conversation, no project filter. */
  projectAllowedSkillIds?: readonly string[];
  /** Extra tools merged into core-agent's builtin tool set for this call.
   * Currently used by group_chat commander to surface `plan_set` and
   * agent-management tools alongside the builtin set. */
  extraTools?: AgentTool[];
  /** Host hint; SDK runner must revalidate the actual bound gmember root. */
  rootCognition?: { runId: string; turnId: string };
  /** Agent id bound to the conversation for agent-specific memory and skills. */
  agentId?: string;
  /** Conversation id. Propagated into the file-tools factory so
   *  read_file / search_files / grep_files scope to this conv's attachment
   *  dir in addition to the user's active workspace. */
  cid?: string;
  /** 每会话访问权限模式（full / auto_approve / ask），由调用方从会话元数据
   *  解析后传入，透传给 local-tools / file-tools 的敏感操作门。 */
  permissionMode?: 'full' | 'auto_approve' | 'ask';
  /** 逐次写入审批（A2A 接待）：调用方在接访会话里注入，返回拒绝码表示本人没有批准。
   *  普通会话不传，写路径行为不变。 */
  beforeWriteApproval?: (input: { toolName: 'write_file' | 'edit_file'; path: string; content: string }) => Promise<string | null>;
  /** Receiver approval for each shell invocation, independent of permission mode. */
  beforeShellApproval?: (input: ShellApprovalInput) => Promise<ShellApprovalDecision>;
  /** Stable id for the visible actor turn. Group chat passes this through as
   *  part of its turn-scoped execution contract; file output now stays in the
   *  conversation workspace rather than a turn-specific subdirectory. */
  turnId?: string;
  /** Stable persisted id of the visible source message that triggered this
   * turn. Used only for provenance-bound teaching receipts. */
  sourceMessageId?: string;
  /** True only when sourceMessageId belongs to a visible user-authored row. */
  sourceMessageFromUser?: boolean;
  /** Exact visible user-authored text for provenance-bound teaching intent.
   * This excludes model-only reference, attachment, and replay envelopes. */
  sourceMessageText?: string;
  /** Host-owned cognition save receipt sink. Teaching receipts merged into
   * this chain on 2026-09-28 (四病整改 7.0 修7): the runner emits
   * candidate+taught-pending-review here instead of a separate callback. */
  onCognitionSaveReceipt?: (receipt: CognitionSaveReceipt) => void | Promise<void>;
  onAssetUsageClaim?: (claim: import('../features/cognition/asset-usage-claim').AssetUsageClaim) => void | Promise<void>;
  suppliedAbilityAssets?: Array<{ assetId: string; assetVersion: string }>;
  /** Immutable execution/context ceiling for a trusted inbound A2A reception
   *  turn, frozen by the host from the conversation marker + the validated
   *  workspace grant before any model or tool work. Undefined for ordinary
   *  local turns, which keep their existing workspace and history behavior. */
  receptionScope?: import('../features/a2a/reception-scope').TrustedReceptionScope;
  /** Host observation of the actual runtime candidate and final tool catalog. */
  onResolvedRuntime?: (runtime: ChatResolvedRuntime) => void;
  /** Project id of the conversation, when it belongs to one. Threaded
   *  through to local-tools / file-tools / image-gen-tool so workspace
   *  resolution picks up the project-scoped selection. Caller (group_chat
   *  or skill/agent edit) resolves it once before invoking. */
  projectId?: string;
  /** 空间化重构：会话绑定的空间 id（会话直接挂空间）。Threaded through to
   *  the core-agent runner（params.spaceId），gate 空间指令 / 角色画像 /
   *  context-policy 系统提示词块注入 + 空间 memory 层级与 instructions 工具。
   *  由 group_chat 每 turn 从 conversation.space_id 解析一次传入。 */
  spaceId?: string;
  /** 会话类型（conversation.kind）；作为 recall scopePolicy.conversationKinds 上下文。 */
  conversationKind?: string;
  /** Extra absolute directory roots whitelisted for file-tools on top of
   *  workspace + attachment. Read AND write are permitted under these roots.
   *  Per-skill edit chats pass the skill dir so the LLM can read / search /
   *  overwrite files it manages. */
  extraRoots?: readonly string[];
  /** Read-only extra roots: read tools (read_file / search_files /
   *  grep_files / stat_file) can see these, but write-side tools
   *  (edit_file / write_file / bash / markdown_to_pdf / html_to_pdf /
   *  generate_image) cannot mutate paths inside. Used by group-chat
   *  commander to inspect agent / skill specs while the structured
   *  `<agent>` / `<skill>` containers remain the only sanctioned mutation
   *  channels. */
  readOnlyExtraRoots?: readonly string[];
  /** Host-only. Personal deliveries grant individual attachment paths, never the whole CID. */
  isolateConversationAttachments?: boolean;
  /** File-tool-only read roots. These are visible to `read_file` /
   *  `search_files` / `grep_files` / `stat_file`, but are intentionally not
   *  passed to local-exec tools such as `delete_file`, `bash`, `write_file`,
   *  `markdown_to_pdf`, or `html_to_pdf`. Used for user-approved read-only
   *  folder grants. */
  fileReadOnlyExtraRoots?: readonly string[];
  /** Fired with the absolute path of every file produced by the local-exec
   * tools (`write_file`, `markdown_to_pdf`, `html_to_pdf`, `bash`)
   * during this run.
   * `features/chats` uses this to attach a `produced[]` list to the
   * assistant message so the UI can offer a "reveal in Finder" chip. */
  onFileWritten?: (absPath: string) => void | Promise<void>;
  /** Accepts the model's complete final-deliverable declaration for this
   * turn and returns the subset accepted by the conversation owner. Paths
   * are absolute before this callback runs. */
  onOutputsPublished?: (absPaths: string[]) => string[] | Promise<string[]>;
  /** Predicate: true when the given absolute path was already written by
   * this caller's session (typically: a `Set` populated by `onFileWritten`
   * earlier in the same turn). Used by the write-style tools' uniquify
   * logic to distinguish refinement (overwrite in place) from foreign
   * collision (rename to `-2 / -3 / ...`). When undefined, every
   * pre-existing path at the target is treated as a foreign collision. */
  hasProducedPath?: (absPath: string) => boolean;
  /** Fired after each successful `create_artifact` call with the new
   *  artifact's id + title. `features/group_chat` collects these per turn
   *  and attaches a `artifacts[]` list to the assistant message so the
   *  renderer embeds each interactive web-app artifact in the bubble. */
  onArtifactCreated?: (a: { id: string; title: string }) => void;
  /** Shared execution lifecycle callback. Feature/main callers own the sink;
   * core-agent emits process/tool/output/artifact/terminal observations only. */
  executionLifecycle?: ChatExecutionLifecycle;
  /** Fired at turn start with each skill id that entered the system-prompt
   *  index, split by source system (`A.custom` / `A.platform` / `B`).
   *  `features/group_chat` buffers per turn and emits `skill_advertised`
   *  signals at turn-end (grouped by system). See expert-signals plan
   *  §4.1 + PC/CLAUDE.md §4 constraint 9. */
  onSkillAdvertised?: (skill_id: string, system: SkillSystem) => void;
  /** Fired when the agent's `read_file` resolves to a SKILL.md path inside
   *  any skill root, or a successful bash path invocation. Bus
   *  buffers one `skill_invoked` signal per (system, skill_id) at turn-end. */
  onSkillInvoked?: (skill_id: string, system: SkillSystem, trigger: SkillInvokeTrigger, evidence?: SkillBodyReadEvidence) => void;
  /** Non-blocking host hook invoked immediately before a permitted tool runs. */
  onBeforeToolExecute?: (call: { name: string; input: Record<string, unknown> }) => Promise<void> | void;
  /** Optional cognition harness tool observation listener. */
  onCognitionToolObservation?: (obs: import('../features/cognition/harness/tool-wrapper').CognitionToolObservation) => void;
  /** Prompt-cache TTL policy. Undefined lets pi-ai pick its default
   * (`"short"` = Anthropic 5m / OpenAI in-memory). `"long"` opts into
   * extended retention (Anthropic 1h with 2x write premium / OpenAI 24h).
   * `"none"` disables caching. Feature layer leaves this undefined today;
   * a future settings-page toggle will flip it per-user. Providers without
   * prompt-cache support (e.g. Mistral) silently ignore it. */
  cacheRetention?: 'none' | 'short' | 'long';
  /** Thinking/reasoning effort for reasoner models. Undefined lets the
   *  provider pick its default — for DeepSeek V4 Pro that's `'low'`
   *  (the API requires `reasoning_effort` whenever `model.reasoning` is
   *  true, otherwise 400 with a misleading "reasoning_content must be
   *  passed back" error); for Anthropic / OpenAI it stays off (cost-
   *  preserving). Set `'off'` to suppress thinking even on a reasoner;
   *  set `'low'` / `'high'` to override. */
  thinkingLevel?: 'off' | 'low' | 'high';
  /**
   * Option C preflight: the thinking tiers the effective model declares (host
   * vocabulary `off` | `low` | `high`). When provided and `thinkingLevel` is an
   * explicit tier outside the list, the call is refused **before** the provider
   * sees it — the throw lands while the run has not started, so it is classified
   * `model_preflight` rather than an opaque provider 400. Omit the field when no
   * declaration could be resolved: absent means "not validated", never "no tiers".
   */
  supportedReasoningLevels?: readonly string[];
  /** Per-task model override from the unified execution entry (user picked a
   *  specific provider+model for this conversation, or temporarily switched
   *  an in-process agent's model). Resolved against the user's configured
   *  entries at runner build time; when the provider has no usable entry the
   *  run falls back to the default priority group — the resolved-runtime
   *  callback then reports what actually ran. */
  modelOverride?: { provider: string; model: string };
  /** G8d in-process nested sub-run (a dispatch tool running a worker/agent turn
   *  inside its caller's turn). When true, the run does NOT acquire a global
   *  concurrency slot — the parent turn already holds one, and a nested
   *  acquire would deadlock once the slot pool is exhausted (parent holds a
   *  slot, waits for the child's slot, pool full). Nested concurrency is bounded
   *  by the caller's dispatch cap instead. The per-session lock is still taken
   *  (the nested session is fresh/unique, so it's uncontended). Default false =
   *  top-level turn = current behavior. */
  nested?: boolean;
  /** interrupt-steer (G9). Called at each tool-loop boundary; returns user
   *  messages to fold into THIS run instead of running them as a follow-up
   *  turn. The group-chat bus passes a closure that drains pending user
   *  messages aimed at the running actor from its FIFO. Synchronous. */
  drainSteer?: () => string[] | undefined;
  onSteerApplied?: () => void;
}

export const chatWithModel = _chatWithModel;
export const streamChatWithModel = _streamChatWithModel;
export const abortActiveSession = _abortActiveSession;
export const hasActiveSession = _hasActiveSession;
export const abortActiveSessionsForConversation = _abortActiveSessionsForConversation;
