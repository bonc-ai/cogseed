import * as path from "node:path";
import type { ToolContext } from "#core-agent";
import type { P3394ParentInvocationBinding } from "../p3394_bridge/outbound-outbox";
import type { TaskTerminalEvent, TaskTerminalStatus } from "./execution-event-projection";
import type { OriginalKstarSource } from "./kstar-entry";
import { type Actor, USER_ID, readState } from "./state";
import type { GroupMessage, ChatUseSelection, ChatMessageReference, MarketplaceInstallRequest, WakeRequestSummary } from "./visibility";
import type { ConversationSpaceMove } from "./conversation-space-change";
import type { RunKstarProvenanceResolutionV1 } from "./run_store";
import type { GroupSteering } from "./group-steering";
import type { GroupChatFormTaskOwner } from "../cogseed_backend/group-chat-task-bridge";
import type { CoordinatorAccessAdmission } from "./coordinator_admission";
import { t } from "../../i18n";
import type { KStarDecisionRecord } from "../kstar/dispatch-decision";

export type GroupEvent =
  | { type: 'tool.output'; cid: string; actor: string; turn_id: string; id: string; stream: 'stdout' | 'stderr'; text: string }
  /** A persisted group message. `turn_end: true` ONLY when this message is
   * the actor's own runTurn-end output (the "official" end-of-turn reply).
   * Tool-emitted side-effect messages (e.g. plan_set's plan announcement
   * or plan_executor's commander → agent dispatch) carry `turn_end: false`
   * (or absent). Renderer uses this to decide whether the message should
   * consume the actor's streaming placeholder (turn_end=true), finalize a
   * dispatch segment (`seg` present), or append a side-effect bubble alongside
   * (turn_end=false, no `seg`). Without this distinction,
   * a tool-emitted mid-turn message wrongly consumes commander's placeholder
   * and a NEW placeholder gets recreated by post-tool process events, ending
   * up as a stuck "thinking" bubble when commander's turn ends silently. */
  | {
      type: "message";
      cid: string;
      msg: GroupMessage;
      turn_end?: boolean;
      turn_id?: string;
      source_msg_id?: string;
      seg?: number;
    }
  | {
      type: "process";
      cid: string;
      actor: string;
      turn_id?: string;
      run_id?: string;
      data: Record<string, unknown>;
    }
  /** Low-volume model run telemetry. Emitted live for analytics only; never
   * persisted as process history and never rendered in the process rail. */
  | {
      type: "agent_run_result";
      cid: string;
      actor: string;
      actor_type: "commander" | "agent";
      turn_id?: string;
      data: Record<string, unknown>;
    }
  /** A `create_artifact` tool call finished writing its bundle. The final
   * end-of-turn message still carries `msg.artifacts` for persistence; this
   * live event lets the renderer mount the iframe immediately instead of
   * waiting for the whole actor turn to finish. */
  | {
      type: "artifact_created";
      cid: string;
      actor: string;
      turn_id?: string;
      artifact: { id: string; title: string; agent_id: string };
    }
  | {
      type: "state_changed";
      cid: string;
      state: Awaited<ReturnType<typeof readState>>;
      active_turns?: ActiveTurn[];
    }
  | { type: "member_joined"; cid: string; actor: Actor }
  | { type: "wake_request"; cid: string; request: WakeRequestSummary }
  | { type: "run_summary_updated"; cid: string; msg: GroupMessage }
  | { type: "aborted"; cid: string }
  /** Sent when an actor's turn ended without producing a persisted message
   * (executor outcome=silent). Renderer uses this to clear any unfinalized
   * placeholder bubble for that actor. Layered on top of `turn_end` flag —
   * the flag handles "consume only on my own end-of-turn", `turn_silent`
   * handles "I had no end-of-turn message at all". `terminal_handoff` is an
   * explicit instruction to discard even a process-bearing commander
   * placeholder: the target agent's bubble is already the final delivery. */
  | {
      type: "turn_silent";
      cid: string;
      actor: string;
      turn_id?: string;
      source_msg_id?: string;
      run_id?: string;
      reason?: "terminal_handoff";
      /** 渠道任务接续失败回执：仅当回合因意外错误终止时由 worker
       *  catch 分支携带（截断后的错误摘要）。正常 silent 与用户取消不带，
       *  渠道 runtime 依此区分"要不要给用户一条失败提示"。 */
      error?: string;
    };

export type GroupListener = (ev: GroupEvent) => void;

export interface ActiveTurn {
  actor: string;
  turn_id: string;
  msg_id?: string;
  /** Stable wall-clock start for renderer recovery. Unlike state.last_active_at,
   * this never slides when progress heartbeats arrive. */
  started_at_ms: number;
}

// ── Per-cid state ────────────────────────────────────────────────────────

export interface QueueItem {
  creationDraft?: GroupMessage['creation_draft'];
  groupFormTaskOwner?: GroupChatFormTaskOwner;
  /** Captured account and original host-source proof, never serialized. */
  executionFence?: () => void;
  /** Original host account/grant lease carried across queue waits. */
  serviceExecutionFence?: () => void;
  /** Target actor of this turn — who runs it. Top-level turns funnel
   * through one per-conversation runtime (not a per-actor worker map), so the
   * target rides on the item and the runtime sets its `actor` per turn before
   * `runTurn`. */
  actor: Actor;
  /** Stable identity for exactly one actor execution. Renderer placeholders,
   * process events, final messages and silent-turn cleanup all use this key
   * instead of actor id so a later turn cannot re-adopt an older bubble. */
  turnId: string;
  msgId: string;
  fromActorId: string;
  /** Trusted A2A inbound origin, carried through this turn's nested dispatches. */
  receptionSourceActorId?: string;
  /** Host-internal control turn (review request etc.): routed with
   * `fromActorId: USER_ID` but must NOT behave like a user message — no
   * auto-close cancellation, no KStar host routing (see the commander turn
   * gate). */
  internalControl?: boolean;
  /** Present when the turn originated from a scheduled auto task; never
   * counts as a live user instruction for direct cognition/ontology writes. */
  originAutoTaskId?: string;
  /** User-authored task text, with any already handled workspace command
   * removed. Injected references and attachments cannot supply teaching intent. */
  sourceMessageText?: string;
  /** One-off invitations and personal direct retries use only the frozen request and selected references. */
  frozenPersonalInput?: true;
  temporaryResponderId?: string;
  requestedResponderId?: string;
  /** Workspace command and remaining user text parsed by the local composer submission. */
  conversationSpaceMove?: ConversationSpaceMove;
  /** P3394 信封（翻译官模式）：渠道入站消息投影出的统一信封，随派发 item
   * 运行时携带，不持久化到 GroupMessage。 */
  /** Composed runtime payload — what the worker actually feeds the LLM,
   * including the `<msg from=X>...</msg>` wrapper. Built at enqueue time
   * so the queue is a real FIFO of LLM-ready turns, no last-minute
   * formatting at consume time. */
  llmPayload: string;
  /** Attachment file names declared on the source GroupMessage. The worker
   * builds a `<attachments><file path=... kind=.../></attachments>` block
   * via `buildAttachmentManifest` at consume time and prepends it to the
   * LLM payload so commander / agent can see file paths + kinds and
   * extract values for `inputs_schema` (especially `type=file` fields). */
  attachments?: string[];
  /** Flattened cross-task reference snapshots carried separately from text.
   * Used to grant read-only access to source attachment directories. */
  references?: ChatMessageReference[];
  useSelections?: ChatUseSelection[];
  committedProjectionId?: string;
  forecastId?: string;
  /** Preserve the target persistent session's active durable turn. */
  resumeActiveTurn?: boolean;
  continuationClaim?: import('./execution-receipts').RunContinuationClaim;
  retainedToolResults?: readonly import('#core-agent').RetainedToolResult[];
  /** Shadow-tap marker: this turn was triggered NOT because the actor was
   * a declared recipient (`to` includes them), but because the bus woke
   * them as an observer (e.g. commander wakes on every agent → user reply
   * so it can advance the plan). If the LLM produces an empty final, the
   * post-turn enqueue is suppressed — otherwise every silent observation
   * would emit a "(no reply)" placeholder bubble and pollute the chat. */
  tap?: boolean;
  /** This turn is an in-process nested sub-run (a dispatch tool running a
   * worker/agent turn inside its caller's turn). Threaded into
   * `streamChatWithModel` so the run skips the global concurrency slot the
   * parent already holds. Top-level turns leave it unset. */
  nested?: boolean;
  /** Whether files from this turn are themselves being delivered to the user.
   * Process dispatches still return paths to the commander and retain files in
   * the Files view, but their intermediate agent bubble must not show a file
   * footer. Direct turns and `hand_off_to` are final-delivery turns. */
  outputDelivery?: "final" | "process";
  /** Commander-selected first-stage KSTAR gate for this delegated turn. */
  kstarDecision?: KStarDecisionRecord;
  /** Ability assets the Commander explicitly granted to this delegated
   *  Agent/Worker turn via the dispatch tools' `ability_assets` field. The
   *  host renders them as the ONLY asset context for non-commander turns. */
  dispatchedAssetIds?: string[];
  workflow_step_id?: string;
  /** LOCAL exact original invocation; never the synthetic nested msgId. */
  parentInvocation?: P3394ParentInvocationBinding;
  parentToolProgress?: NonNullable<import('#core-agent').ToolContext['emitProgress']>;
  executionReceiptOwner?: import('./execution-receipts').ExecutionOwner;
  nativeFormTurn?: {owner:import('./execution-receipts').ExecutionOwner;form:import('./execution-receipts').NativeFormContinuation};
  executionReceiptProducer?: import('./execution-receipts').RunExecutionProducer;
  workflowRunId?: string;
  workflowAttempt?: number;
  /** Sender-assigned epoch persisted on the source GroupMessage. */
  incomingEpoch?: number;
  /** Per-task execution config (unified execution entry) captured on the
   *  triggering user message. Consumed by runActorTurnBody to override the
   *  model / thinking strength for THIS turn only. */
  execConfig?: TurnExecutionConfig;
  /** 本条回合所属的协作运行 id：终态回复落盘时带上，便于按 run 汇总。 */
  runId?: string;
  /** A coordinated nested attempt keeps run accounting pending until the
   * retry/fallback policy selects the actor's terminal outcome. */
  deferRunTerminal?: boolean;
}

export type TurnAbortSource =
  | { kind: "group_abort" }
  | { kind: "parent_abort" }
  | { kind: "coordinator"; reason: "tool_idle" | "agent_idle" };

export interface WorkerState {
  steering?: GroupSteering;
  executionFence?: () => void;
  uid: string;
  cid: string;
  actor: Actor;
  queue: QueueItem[];
  running: boolean;
  /** Pending wake promise — resolved on enqueue to break the await. */
  wake: (() => void) | null;
  abortController: AbortController | null;
  abortSource: TurnAbortSource | null;
  /** QueueItem.turnId currently owned by this worker, while `running=true`. */
  currentTurnId: string | null;
  /** Collaboration run currently owning this worker turn. */
  currentRunId: string | null;
  /** GroupMessage id that triggered the currently running turn. */
  currentMsgId: string | null;
  /** Monotonic per-conversation order stamped when the worker claims a turn.
   * Keeps `active_turns` in execution-start order instead of worker Map order. */
  currentTurnOrder: number | null;
  /** Wall-clock start of the claimed turn. Exported through active_turns so a
   * renderer reload can rebuild the elapsed clock without resetting it. */
  currentTurnStartedAtMs: number | null;
  turnsThisActivation: number;
  /** Set by `dropConv` so the worker loop can exit cleanly instead of
   * blocking forever on `wake` after the cid state is gone. */
  terminated: boolean;
  /** Resolves after the background loop has fully unwound. Deletion paths
   * await this before removing conversation files so Windows never observes
   * an in-flight writer under the directory being deleted. */
  loopDone: Promise<void> | null;
  /** Marketplace install confirmations requested during a commander turn.
   * The model can stage these via `marketplace_request_install`; the user
   * decides in the renderer before any install side effect happens. */
  pendingMarketplaceRequests?: MarketplaceInstallRequest[];
  /** Last marketplace rows returned to the model in this turn, keyed by
   *  `${kind}:${id}`. `marketplace_request_install` uses this to carry UI
   *  metadata such as agent avatar tokens without relying on the model to
   *  copy every field back. */
  marketplaceSearchResults?: Map<string, Partial<MarketplaceInstallRequest>>;
  /** Set by attach_assets_to_task during the active turn; runActorTurn persists
   * it on the final user-visible message instead of exposing a second bubble. */
  projectionReceipt?: { projectionId: string; authorization: string };
}

export interface CidState {
  uid: string;
  cid: string;
  /** Compatibility/cache field for the most recently observed collaboration
   * run. Never use this as workflow-attribution authority. */
  memberRunId?: string;
  /** All collaboration runs admitted in this conversation but not yet summarized. */
  memberRunIds: Set<string>;
  workers: Map<string, WorkerState>;
  listeners: Set<GroupListener>;
  /** Number of `enqueue()` calls currently in their async body. Each
   * enqueue does multiple awaits between "sender hands off the message"
   * and "recipient worker has the queue item" — during that window all
   * worker queues / running flags can transiently report empty even
   * though work is in flight. `isQuiescent` checks this counter so
   * upstream waiters (IPC stream / waitForQuiescent in tests) don't
   * declare the bus done in the gap. */
  pendingEnqueues: number;
  // Worker shutdown can finish before the backend cancels and stopRun commits.
  // Concurrent stops must all release their own claim before publishing idle.
  pendingSessionStops: number;
  /** Set before deletion starts. New enqueue calls fail fast while existing
   * calls drain, preventing a late admission from recreating an orphan worker
   * or conversation file after dropConv returns. */
  terminating: boolean;
  pendingEnqueueWaiters: Set<() => void>;
  /** File-persistence work intentionally kept off the worker's hot path.
   * Conversation deletion drains this set before removing the directory. */
  backgroundWrites: Set<Promise<void>>;
  nextTurnOrder: number;
  /** Visible nested dispatches (dispatch_to / hand_off_to / named run_worker)
   *  currently running in-process, keyed by their turnId. The nested worker is
   *  deliberately NOT in `workers` (quiescence / abort / scheduler ignore it),
   *  so its live turn is mirrored here for `activeTurnsForState` — that's what
   *  lets the renderer paint the agent's "thinking" placeholder during the gap
   *  between the commander's narration and the agent's first token. Anonymous
   *  workers (kind:'worker') are NOT mirrored: their stream is suppressed. */
  nestedTurns: Map<string, ActiveTurn & { order: number }>;
  /** Abort handles for in-process nested Agent turns, scoped by collaboration run. */
  nestedWorkers: Map<string, { worker: WorkerState; runId?: string; agentId: string }>;
  /** Formal Agent turns executed by CogSeed Backend. Unlike nested Group Chat
   * dispatches these are authoritative for quiescence because no Group Chat
   * worker remains running while Runtime produces the projected reply. */
  backendTurns: Map<string, ActiveTurn & { order: number }>;
  /** Abortable, timeout-free logical read/write admission for this cid. */
  accessAdmission: CoordinatorAccessAdmission;
  /** Absolute paths written by any actor in THIS conversation since the
   *  bus was loaded. Feeds the write-tools' uniquify `isMine` predicate
   *  so refining a file across turns overwrites in place — the LLM's
   *  mental model stays in lockstep with disk. Files the user pre-created
   *  are NOT in this set and still get `-N` suffixed, protecting work the
   *  model didn't author. In-memory only; an app restart resets it (a
   *  fresh process can't tell its own prior writes from the user's
   *  anyway). */
  producedPaths: Set<string>;
  /** One user-triggered run spans every top-level turn until the whole
   * conversation bus becomes quiescent. It is intentionally content-free:
   * terminal listeners may feed OS notifications and must never receive
   * prompts, titles, or model output. */
  taskRun?: TaskRunState;
  /** Prevent duplicate summary messages when several idle reconciliations race. */
  finalizingMemberRuns: Set<string>;
}




export interface TaskRunState {
    runId: string;
    freshPersonalRootSource?: true;
    /** Local pending-adoption fence, not a task identity or permission epoch. */
    kstarSourceVersion?: number;
    terminalRevoked?: true;
    terminalPublishing?: true;
    terminalPublished?: true;
    kstarSourceAmbiguous?: true;
    kstarSource?: OriginalKstarSource;
    /** Adopted only from this source's successfully persisted final Run. */
    kstarProvenanceResolution?: RunKstarProvenanceResolutionV1;
    personalBotRun?: true;
    startedAtMs: number;
    status: TaskTerminalStatus | null;
    anchorMessageId?: string;
    lastMessageId?: string;
    logicalRunId?: string;
    taskId?: string;
    requirementId?: string;
    executionId?: string;
    projectionId?: string;
    forecastId?: string;
    wakeRequestId?: string;
    /** Dashboard projection only; never controls Group Chat execution. */
    cogseedTaskId?: string;
    /** 本次运行里真正落过 ContextReuseReceipt 的轮次 id。
     *  回执按 `turn-<turnId>` 存（与 execution-records 同名），终态事件带上这份
     *  清单，迁移证明就能显式关联到"哪一次真实加载"——不靠时间窗反查，也不靠
     *  execution id 推断粘合。 */
    reuseTurnIds?: string[];
    reuseTurnIdsTruncated?: true;
    learningDenied?: true;
}

export type TaskTerminalListener = (event: TaskTerminalEvent) => void;

export interface TurnExecutionConfig {
  /** Explicit provider id (built-in or `cp:<id>` custom). */
  provider?: string;
  /** Explicit model id under that provider. */
  model?: string;
  /** Explicit thinking strength. 'auto' never travels down this path —
   *  the renderer omits the field when the user wants provider default. */
  effort?: 'off' | 'low' | 'high';
}
