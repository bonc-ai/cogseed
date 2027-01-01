import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { drainMainRuntimeForTest } from "../../../helpers/drain-main-runtime";
import { TurnActivityTracker } from "../../../../src/main/features/group_chat/coordinator_activity";

const loggerMocks = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("../../../../src/main/logger", () => ({
  createLogger: () => loggerMocks,
}));

// Production wake dispatch is CogSeed-backend-only. This test double preserves
// the bus assertions while exercising the same entry/event contract.
vi.mock("../../../../src/main/features/cogseed_backend/p3394-wake-dispatcher", () => ({
  cogseedWakeDispatcher: {
    dispatch: async (uid: string, request: any, context: any) => {
      const bus = await import("../../../../src/main/features/group_chat/bus");
      const state = await import("../../../../src/main/features/group_chat/state");
      const fromActorId = request.source === "user_mention" || request.source === "ui_select" ? state.USER_ID : state.COMMANDER_ID;
      if (fromActorId === state.COMMANDER_ID && request.kstar_decision?.required) {
        const exp = request.kstar_decision.expectation || {};
        await bus.enqueue({
          uid,
          cid: request.conversation_id,
          fromActorId: state.COMMANDER_ID,
          forceTo: [state.USER_ID],
          text: `授权已确认。\nS：${exp.situation || request.objective}\n任务：${exp.task || request.objective}\n执行计划：${exp.action_hat || request.dispatch_payload.text}\n预期结果：${exp.result_hat || '获得可复核的任务结果。'}`,
          kstar_dispatch_narration: { target_agent_id: request.agent_id },
        });
      }
      const admitted = await bus.enqueue({
        uid,
        cid: request.conversation_id,
        fromActorId,
        text: request.dispatch_payload.text,
        forceTo: [request.agent_id],
        ...(request.workflow_step_id ? { workflow_step_id: request.workflow_step_id } : {}),
        ...(request.kstar_decision?.required ? { kstarDecision: request.kstar_decision } : {}),
        ...(request.kstar_decision?.required && request.asset_confirmation_snapshot ? {
          kstarTerminalProvenance: {
            logicalRunId: request.asset_confirmation_snapshot.task_run_id,
            executionId: request.id,
            projectionId: request.asset_confirmation_snapshot.projection_id,
            wakeRequestId: request.id,
          },
        } : {}),
      });
      if (!Array.isArray(admitted.to) || !admitted.to.includes(request.agent_id)) {
        throw new Error("wake enqueue did not admit the target agent");
      }
      // Routing is committed by the actual Wake controller, never by this executor.
      if (request.source === "dispatch_to" || request.source === "run_worker") {
        await state.setOrchestrationLedger(uid, request.conversation_id, {
          status: "waiting_for_agent",
          blocked_on: "agent_handoff",
          source_tool: request.source,
          owner_agent_id: request.agent_id,
          ...(request.agent_name ? { owner_agent_name: request.agent_name } : {}),
          user_goal: request.objective,
          handoff_message: request.dispatch_payload.text,
          resume_instruction: request.resume_instruction || `After ${request.agent_name || request.agent_id} completes, continue the original Commander task.`,
        });
      }
    },
  },
}));

const p3394GatewayCalls = vi.hoisted(() => [] as Array<any>);
vi.mock("../../../../src/main/features/p3394_bridge/p3394-gateway-turn", () => ({
  runP3394GatewayTurn: vi.fn(async (input: any) => {
    p3394GatewayCalls.push(input);
    // CLI 事件流通过网关 turn 桥接，复用 localRunnerScripts 脚本队列，
    // 按总线的转换规则发 onProcess /
    // onCoordinatorActivity / onProcessInfo；`__return__` 控制终态。
    if (localRunnerScripts.length > 0) {
      const events = localRunnerScripts.shift()!;
      const terminal = events.find((event) => event?.type === "__return__");
      for (const event of events) {
        if (event?.type === "__return__") continue;
        if (event?.type === '__owned_post_wire_stop__') { await event.afterWire(input); continue; }
        if (event?.type === "tool-event") {
          const phase = String((event as any).phase || "").toLowerCase();
          input.onCoordinatorActivity?.({
            kind: phase === "use" ? "tool_start" : phase === "result" ? "tool_result" : "activity",
            ...(event.callId ? { callId: event.callId } : {}),
            tool: event.tool || "tool",
          });
          input.onProcess?.({ type: "event", event: { stream: "cli", data: event } });
        } else if (event?.type === "process-info") {
          // Gateway hello signals activity before setting the in-memory PID.
          input.onCoordinatorActivity?.({ kind: "activity" });
          input.onProcessInfo?.((event as any).pid);
          input.onProcess?.({ type: "event", event: { stream: "cli", data: { type: "process-info" } } });
        } else if (event?.type === "delta") {
          input.onProcess?.({ type: "delta", text: (event as any).text });
        } else if (typeof (event as any).text === "string") {
          input.onProcess?.({ type: "progress", text: (event as any).text });
        } else {
          input.onProcess?.({ type: "event", event: { stream: "cli", data: event } });
        }
      }
      if (terminal?.aborted === true) return {
        text: '', aborted: true, deliveryPhase: terminal.deliveryPhase,
        ...(terminal.cancelDelivery ? { cancelDelivery: terminal.cancelDelivery } : {}),
        ...(terminal.cancelDelivery === 'failed' ? { error: 'p3394_cancel_delivery_failed', failureCode: 'p3394_cancel_delivery_failed' } : {}),
      };
      const text = terminal?.output || "gateway turn done";
      const failed = terminal?.status && terminal.status !== "completed" && terminal.status !== "cancelled";
      if (failed) {
        // turn 层把网关错误信转成失败时带回 failureKind/failureCode/
        // infrastructureFailure；注入形状与真实返回值一致，跨层契约才可验证。
        return {
          text: "",
          error: terminal?.output || "gateway failed",
          ...(terminal?.failureKind ? { failureKind: terminal.failureKind } : {}),
          ...(terminal?.failureCode ? { failureCode: terminal.failureCode } : {}),
          ...(terminal?.infrastructureFailure ? { infrastructureFailure: true } : {}),
        };
      }
      return { text, ...(terminal?.metrics ? { metrics: terminal.metrics } : {}), ...(terminal?.produced ? { produced: terminal.produced } : {}) };
    }
    const text = input.agent?.agent_id === "gateway-workbuddy"
      ? "WorkBuddy product analysis: map Excel columns, stages, tasks, owners, and dates before creation."
      : "Codex prototype completed.";
    return { text };
  }),
}));

// The external-agent launch-confirm gate is exercised by its own unit suite
// (launch-confirm.test.ts). These bus tests assert routing / gateway-turn
// behavior, so the gate is mocked open here — otherwise every first CLI/gateway
// dispatch would block on an unanswered confirmation push (10-min timeout).
// `launchConfirmMock.result` lets individual tests flip the gate to DENY and
// assert the bus refuses the dispatch (message not sent to the external CLI).
const launchConfirmMock = vi.hoisted(() => ({
  result: true,
  requestLaunchConfirm: vi.fn(async (_opts: { signal: AbortSignal }) => launchConfirmMock.result),
}));
vi.mock("../../../../src/main/features/local_agents/launch_confirm", () => ({
  requestLaunchConfirm: launchConfirmMock.requestLaunchConfirm,
}));

/**
 * End-to-end integration tests for the group_chat bus. We mock
 * `streamChatWithModel` with a programmable script keyed by session id,
 * so a single conversation can drive multiple actor turns deterministically:
 *
 *   - Commander gets script entry for `cogseed-<uid>-gconv-<cid>`
 *   - Agent X gets script entry for `cogseed-<uid>-gmember-<cid>-<X>`
 *
 * Each script entry is an array of stream events the mock yields in order.
 * After the script entry is consumed, the next call for that session
 * yields a default `{type:'final', text:''}` + done (so unscripted turns
 * don't hang).
 */

const _scripts = new Map<string, Array<any[]>>();
function _setScript(sessionId: string, events: any[]) {
  const arr = _scripts.get(sessionId) || [];
  arr.push(events);
  _scripts.set(sessionId, arr);
}
function _resetScripts() {
  _scripts.clear();
}

const modelAbortMock = vi.hoisted(() => vi.fn(() => 0));
const modelSessionActiveMock = vi.hoisted(() => vi.fn(() => true));
const localRunnerScripts = vi.hoisted(() => [] as Array<any[]>);
const localRunnerCalls = vi.hoisted(() => [] as Array<any>);
const abortRaceProbe = vi.hoisted(() => ({
  parentController: null as AbortController | null,
  abortFirstAttempt: null as (() => void) | null,
}));
// Records every model turn the bus drives, so tests can assert WHAT a given
// session actually received as its turn input (`opts.message`) — e.g. that a
// handback turn carried the worker's full reply, not a summary.
const _recordedCalls = vi.hoisted(
  () =>
    [] as Array<{
      sid: string;
      actorSkills?: string[];
      actorId?: string;
      message: string;
      systemPrompt?: string;
      sourceMessageText?: string;
      workingDir?: string;
      suppliedAbilityAssets?: Array<{ assetId: string; assetVersion: string }>;
    }>,
);
// Records the result each tool's execute() returned — lets a test assert that a
// in-process dispatch tool (run_worker) handed its sub-run's full reply back
// synchronously as the tool result, not via an async re-wake.
const _recordedToolResults = vi.hoisted(
  () =>
    [] as Array<{
      name: string;
      content: string;
      executionMode?: string;
      endTurn?: boolean;
      execution?: unknown;
      isError?: boolean;
    }>,
);
const _recordedToolErrors = vi.hoisted(
  () => [] as Array<{ name: string; nameOfError: string; message: string }>,
);
const _recordedToolDefinitions = vi.hoisted(
  () =>
    [] as Array<{
      name: string;
      description: string;
      inputSchema: Record<string, any>;
    }>,
);
const _recordedSteers = vi.hoisted(() => [] as string[][]);
const _recordedNestedOutcomes: any[] = [];

vi.mock("../../../../src/main/model/client", () => ({
  async *streamChatWithModel(opts: any) {
    const sid = opts.sessionId || "";
    _recordedCalls.push({
      sid,
      ...(sid.includes('main-bot-') && { actorId: opts.agentId, actorSkills: opts.skillList }),
      message: String(opts.message || ""),
      suppliedAbilityAssets: opts.suppliedAbilityAssets,
      ...(opts.workingDir ? { workingDir: String(opts.workingDir) } : {}),
      ...(opts.systemPrompt ? { systemPrompt: String(opts.systemPrompt) } : {}),
      ...(opts.sourceMessageText ? { sourceMessageText: String(opts.sourceMessageText) } : {}),
    });
    // Ephemeral worker sessions have a random id (`gworker-<cid>-<rand>`); a
    // test can't pre-script them by id, so route any gworker turn to a fixed
    // `gworker-*` script slot.
    const scriptKey = sid.startsWith("gworker-") ? "gworker-*" : sid;
    const queue = _scripts.get(scriptKey) || [];
    const events = queue.shift() || (sid.includes("main-bot-") && String(opts.message).includes("HAND_BACK_DRAFT_FIXTURE")
      ? [{ type: "final", text: "HAND_BACK_FINAL_FIXTURE" }]
      : [{ type: "final", text: "" }]);
    _scripts.set(scriptKey, queue);
    for (const ev of events) {
      if (ev?.type === '__wait_for_fixture__') { await ev.wait; continue; }
      if (ev?.type === "__drain_steer__") {
        if (typeof ev.beforeDrain === "function") await ev.beforeDrain();
        _recordedSteers.push(opts.drainSteer?.() || []);
        continue;
      }
      if (ev?.type === "__emit_cognition_save_receipt__") {
        await opts.onCognitionSaveReceipt?.(ev.receipt);
        continue;
      }
      if (ev?.type === "__complete_execution__") {
        await opts.executionLifecycle?.started();
        await opts.executionLifecycle?.terminal({ status: 'completed', output: ev.text });
        continue;
      }
      if (ev?.type === "__emit_asset_usage_claim__") {
        await opts.onAssetUsageClaim?.(ev.claim);
        continue;
      }
      if (ev?.type === "__capture_tool_definitions__") {
        _recordedToolDefinitions.push(
          ...(opts.extraTools || []).map((tool: any) => ({
            name: String(tool.name || ""),
            description: String(tool.description || ""),
            inputSchema: tool.inputSchema || {},
          })),
        );
        continue;
      }
      if (ev?.type === '__a2_host_fixture__') { await ev.run(opts); continue; }
      // Tool-call execution: drives the REAL tool's execute() so the
      // staging → turn-end flush → spawn/dispatch paths actually run (the
      // plain text mock can't do this — hence the skipped @-chain tests).
      const toolCalls =
        ev?.type === "__call_tool__" ||
        ev?.type === "__call_tool_parent_abort__" ||
        ev?.type === "__call_tool_parent_abort_controlled__"
          ? [{ name: ev.name, input: ev.input || {}, invocation: ev.invocation }]
          : ev?.type === "__call_tools_parallel__"
            ? (ev.calls || []).map((call: any) => ({
                name: call.name,
                input: call.input || {},
              }))
            : [];
      if (toolCalls.length) {
        let stoppedByMachineBoundary = false;
        await Promise.all(
          toolCalls.map(async (call: any) => {
            const tool = (opts.extraTools || []).find(
              (tt: any) => tt.name === call.name,
            );
            if (!tool) return;
            try {
              const parentAbort =
                ev?.type === "__call_tool_parent_abort__" ||
                ev?.type === "__call_tool_parent_abort_controlled__"
                  ? new AbortController()
                  : null;
              if (ev?.type === "__call_tool_parent_abort__" && parentAbort)
                setTimeout(() => parentAbort.abort(), 0);
              if (ev?.type === "__call_tool_parent_abort_controlled__")
                abortRaceProbe.parentController = parentAbort;
              const res = await tool.execute(call.input, {
                signal: parentAbort?.signal || opts.abortSignal,
                state: { invocation: { toolUseId: "forged-state", toolName: "read_file" } },
                ...(call.invocation ? { invocation: call.invocation } : {}),
              });
              _recordedToolResults.push({
                name: call.name,
                content: String(res?.content || ""),
                executionMode: tool.executionMode,
                ...(res?.endTurn === true ? { endTurn: true } : {}),
                ...(res?.execution ? { execution: res.execution } : {}),
                ...(res?.isError === true ? { isError: true } : {}),
              });
              if (ev.respectMachineBoundary && (res?.endTurn === true || res?.execution?.outcome === 'unknown')) stoppedByMachineBoundary = true;
            } catch (error) {
              _recordedToolErrors.push({
                name: call.name,
                nameOfError: (error as Error)?.name || "Error",
                message: (error as Error)?.message || "",
              });
            }
          }),
        );
        if (stoppedByMachineBoundary) return;
        continue;
      }
      if (ev?.type === "__throw__") {
        throw new Error(String(ev.message || "forced model throw"));
      }
      if (ev?.type === "__wait_for_abort__") {
        // Install the lease at turn start, but inject the idle event only
        // once the model is running. Setup may itself await account checks.
        const trigger = abortRaceProbe.abortFirstAttempt;
        abortRaceProbe.abortFirstAttempt = null;
        trigger?.();
        if (!opts.abortSignal?.aborted) {
          await new Promise<void>((resolve) => {
            opts.abortSignal?.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
        }
        if (typeof ev.afterAbort === "function") await ev.afterAbort();
        if (ev.closeSilently) return;
        yield { type: "error", text: "aborted", aborted: true };
        continue;
      }
      yield ev;
      if (typeof ev?.afterYield === "function") await ev.afterYield();
    }
    yield { type: "done" };
  },
  async chatWithModel() {
    return { ok: true, text: "", error: "", aborted: false };
  },
  abortActiveSessionsForConversation: modelAbortMock,
  hasActiveSession: modelSessionActiveMock,
}));

vi.mock("../../../../src/main/features/local_agents/runner", () => ({
  async run(opts: any) {
    localRunnerCalls.push(opts);
    const events = localRunnerScripts.shift() || [];
    const terminal = events.find((event) => event?.type === "__return__");
    for (const event of events) {
      if (event?.type !== "__return__") opts.onEvent(event);
    }
    if (events.length > 0 && !terminal && !opts.signal?.aborted) {
      await new Promise<void>((resolve) => {
        opts.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    }
    return {
      runId: "mock-local-run",
      status: terminal?.status || (opts.signal?.aborted ? "cancelled" : "completed"),
      output: terminal?.output || "",
    };
  },
}));

let tmpDir: string;
let prevWs: string | undefined;
let prevWakeGate: string | undefined;

const TEST_UID = "u1";
const AGENT_ID = "b8c7d6a5e4f3";
const AGENT_NAME = "Writer";
const cidsToDrop = new Set<string>();

// Both budgets below are hang detectors, not performance assertions. The bus
// reaches its terminal state eventually; under full-suite parallelism the work
// behind one assertion can be starved for many seconds, so per-call durations
// (2s..6s) used to turn correct-but-slow runs into failures. A test that
// currently passes still returns as soon as its condition holds — the polling
// loops are unchanged.
const BUS_QUIESCENT_BUDGET_MS = 30_000;
const BUS_TEST_TIMEOUT_MS = 120_000;

function newCid(): string {
  const cid = "c" + Math.random().toString(16).slice(2, 13);
  cidsToDrop.add(cid);
  return cid;
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cogseed-int-"));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  prevWakeGate = process.env.COGSEED_P3394_WAKE_GATE;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  process.env.COGSEED_P3394_WAKE_GATE = "0";
  process.env.COGSEED_LEGACY_RUN_WORKER_TEST = "0";
  _resetScripts();
  _recordedCalls.length = 0;
  _recordedToolResults.length = 0;
  _recordedToolErrors.length = 0;
  _recordedToolDefinitions.length = 0;
  _recordedSteers.length = 0;
  _recordedNestedOutcomes.length = 0;
  localRunnerScripts.length = 0;
  localRunnerCalls.length = 0;
  p3394GatewayCalls.length = 0;
  launchConfirmMock.result = true;
  launchConfirmMock.requestLaunchConfirm.mockClear();
  loggerMocks.debug.mockClear();
  loggerMocks.info.mockClear();
  loggerMocks.warn.mockClear();
  loggerMocks.error.mockClear();
  abortRaceProbe.parentController = null;
  abortRaceProbe.abortFirstAttempt = null;
  modelAbortMock.mockClear();
  modelAbortMock.mockReturnValue(0);
  modelSessionActiveMock.mockClear();
  modelSessionActiveMock.mockReturnValue(true);
  cidsToDrop.clear();
  vi.resetModules();
  const users = await import("../../../../src/main/features/users");
  users.activateUser(TEST_UID);

  // Seed a custom agent on disk (新目录形态:agents/<aid>/agent.json)。
  const paths = await import("../../../../src/main/paths");
  const dir = paths.agentDir(TEST_UID, AGENT_ID);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "agent.json"),
    JSON.stringify({
      agent_id: AGENT_ID,
      name: AGENT_NAME,
      description: "Writes things",
      workflow: "do stuff",
      created_at: "t",
      updated_at: "t",
    }),
  );
}, BUS_TEST_TIMEOUT_MS);

afterEach(async () => {
  // Drop conv state so workers terminate before the tmpDir is rm'd —
  // otherwise a half-finished worker writes after dir removal and we get
  // ENOENT log noise.
  try {
    const bus = await import("../../../../src/main/features/group_chat/bus");
    bus._setGroupChatTaskBridgeForTest(null);
    (bus as any)._setCoordinatorLeaseFactoryForTest?.();
    (bus as any)._setNestedDispatchOutcomeObserverForTest?.(null);
    (bus as any)._setNestedDispatchAttemptHooksForTest?.(null);
    (bus as any)._setBeforeNestedDispatchStartForTest?.(null);
    (bus as any)._setBeforeVisibleDispatchForTest?.(null);
    (bus as any)._setTerminalHandoffObserverForTest?.(null);
    (bus as any)._setHandoffStateHooksForTest?.(null);
    (bus as any)._setBeforeHandoffStateCommitForTest?.(null);
    (bus as any)._setAfterHandoffStateCommitForTest?.(null);
    (bus as any)._setBeforeHandoffResumeEnqueueForTest?.(null);
    const state = await import("../../../../src/main/features/group_chat/state");
    (state as any)._setHandoffStateWriteBoundaryHookForTest?.(null);
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    (collaboration as any)._setWorkflowAttemptAuditBeforeAppendForTest?.(null);
    (collaboration as any)._setRetryPreparationBoundaryHookForTest?.(null);
    // Drop all known cids — the bus state map is module-internal but
    // _cidStateForTest exposes per-cid; iterate via `_cids` indirectly
    // by scanning the chats dir.
    const paths = await import("../../../../src/main/paths");
    const dir = paths.userChatsDir(TEST_UID);
    if (fs.existsSync(dir)) {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const e of entries) {
        if (e.isDirectory()) cidsToDrop.add(e.name);
      }
    }
    for (const cid of cidsToDrop) await bus.dropConv(TEST_UID, cid);
  } catch {
    /* ignore */
  }
  await drainMainRuntimeForTest();
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  if (prevWakeGate === undefined) delete process.env.COGSEED_P3394_WAKE_GATE;
  else process.env.COGSEED_P3394_WAKE_GATE = prevWakeGate;
  fs.rmSync(tmpDir, { recursive: true, force: true });
}, BUS_TEST_TIMEOUT_MS);

async function waitForQuiescent(uid: string, cid: string, timeoutMs = BUS_QUIESCENT_BUDGET_MS) {
  cidsToDrop.add(cid);
  const bus = await import("../../../../src/main/features/group_chat/bus");
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (bus.isQuiescent(uid, cid)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`bus did not quiesce within ${timeoutMs}ms`);
}

async function waitUntil(
  fn: () => boolean,
  timeoutMs = BUS_QUIESCENT_BUDGET_MS,
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

function installLeaseDecisionHarness(
  bus: any,
  trigger: (event: any) => boolean,
): { stops: number[] } {
  const stops: number[] = [];
  bus._setCoordinatorLeaseFactoryForTest((input: any) => {
    const tracker = new TurnActivityTracker(input.startedAt);
    let now = input.startedAt;
    let fired = false;
    const monitor = {
      tracker,
      observe(event: any) {
        now += 1;
        this.tracker.observe(event, now);
        if (fired || !trigger(event)) return;
        fired = true;
        const snapshot = this.tracker.snapshot();
        if (snapshot.phase === "agent_idle") {
          const probe = this.tracker.evaluate(now + 5 * 60_000);
          expect(probe).toMatchObject({ kind: "probe", reason: "agent_idle" });
          if (probe.kind === "probe") input.onProbe(probe.idleMs);
          const abort = this.tracker.evaluate(now + 8 * 60_000);
          expect(abort).toMatchObject({ kind: "abort", reason: "agent_idle" });
          if (abort.kind === "abort") input.onAbort(abort.reason, abort.idleMs);
        } else {
          const abort = this.tracker.evaluate(now + 120_000);
          expect(abort).toMatchObject({ kind: "abort", reason: "tool_idle" });
          if (abort.kind === "abort") input.onAbort(abort.reason, abort.idleMs);
        }
      },
      stop() {
        stops.push(1);
      },
    };
    return monitor;
  });
  return { stops };
}

function coordinatorProcessEvents(events: any[]): any[] {
  return events
    .filter(
      (event) =>
        event?.type === "process" &&
        event?.data?.type === "event" &&
        event?.data?.event?.stream === "coordinator",
    )
    .map((event) => event.data.event);
}

async function readConversationMessages(cid: string): Promise<any[]> {
  const paths = await import("../../../../src/main/paths");
  const storage = await import("../../../../src/main/storage");
  return storage.readJsonl<any>(
    path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
  );
}

async function expectNoLifecycleSecretLeak(
  cid: string,
  secret: string,
): Promise<void> {
  expect(JSON.stringify(_recordedToolResults)).not.toContain(secret);
  expect(JSON.stringify(await readConversationMessages(cid))).not.toContain(
    secret,
  );
  expect(
    JSON.stringify([
      loggerMocks.debug.mock.calls,
      loggerMocks.info.mock.calls,
      loggerMocks.warn.mock.calls,
      loggerMocks.error.mock.calls,
    ]),
  ).not.toContain(secret);
}

async function seedAgent(input: {
  id: string;
  name: string;
  description?: string;
  workflow?: string;
  runtime?: Record<string, unknown>;
}): Promise<void> {
  const paths = await import("../../../../src/main/paths");
  const dir = paths.agentDir(TEST_UID, input.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "agent.json"),
    JSON.stringify({
      agent_id: input.id,
      name: input.name,
      description: input.description || "",
      workflow: input.workflow || "",
      ...(input.runtime ? { runtime: input.runtime } : {}),
      created_at: "t",
      updated_at: "t",
    }),
  );
}

async function addAgentMember(
  cid: string,
  id: string,
  name: string,
): Promise<void> {
  const state = await import("../../../../src/main/features/group_chat/state");
  await state.addMember(TEST_UID, cid, { kind: "agent", id, name });
}

describe('personal assistant financial collaboration through real bus tools', () => {
  async function settleConversationRuns(cid: string) {
    await waitForQuiescent(TEST_UID, cid);
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const until = Date.now() + BUS_QUIESCENT_BUDGET_MS;
    while (Date.now() < until) {
      const runs = await Promise.all((await store.listRunIds(TEST_UID, cid)).map(id => store.readRun(TEST_UID, cid, id)));
      if (runs.every(run => run && run.status !== 'running' && run.summary_publication?.status === 'published')) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('personal run summary did not settle');
  }

  async function financeFixture() {
    process.env.COGSEED_P3394_WAKE_GATE = '1';
    await seedAgent({ id: 'finance-policy', name: 'Policy', workflow: 'Review the supplied synthetic reimbursement rules.' });
    await seedAgent({ id: 'finance-codex', name: 'Codex', runtime: { kind: 'p3394-gateway', cli: 'codex' } });
    const personal = await import('../../../../src/main/features/personal_bot');
    const cid = (await personal.openPersonalBotConversation(TEST_UID, { agentId: AGENT_ID })).conversation_id;
    cidsToDrop.add(cid);
    const state = await import('../../../../src/main/features/group_chat/state');
    const facade = await import('../../../../src/main/features/group_chat');
    const store = await import('../../../../src/main/features/group_chat/run_store');
    return { cid, state, facade, store, input: {
      userId: TEST_UID, cid, text: '核对合成报销材料，由原助手交付结果。', recipient_agent_id: AGENT_ID,
      member_agent_ids: ['finance-policy', 'finance-codex'],
      submit_request_id: 'finance-collaboration-one',
    } };
  }

  it('keeps reciprocal owners and separate histories when two assistants use the same space', async () => {
    const { cid: defaultCid, state, facade, store } = await financeFixture();
    const spaces = await import('../../../../src/main/features/spaces');
    const pins = await import('../../../../src/main/features/personal_bot_thread_submission');
    const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
    const peer = 'finance-policy';
    const { space } = await spaces.createSpace(TEST_UID, { name: 'Shared studio', extra_agents: [AGENT_ID, peer] });
    const turn = async (owner: string, other: string, requestId: string, text: string, mention: boolean, delegate: boolean) => {
      const target = { kind: 'new-work' as const, assistantId: owner, spaceId: space.space_id };
      const mentions = mention ? [other] : [];
      const input = { requestId, target, content: text, memberAgentIds: [other], mentionAgentIds: mentions };
      const { cid } = await pins.pinPersonalBotThreadSubmission(TEST_UID, input);
      cidsToDrop.add(cid);
      const payload = { cid, text, member_agent_ids: [other], mention_agent_ids: mentions };
      const isCurrent = await pins.capturePersonalBotThreadDispatch(TEST_UID, requestId, payload);
      const rootSid = state.buildGmemberSessionId(cid, owner);
      const childSid = state.buildGmemberSessionId(cid, other);
      const calls = _recordedCalls.length;
      _setScript(delegate ? childSid : rootSid, [{ type: 'final', text: requestId + ' delivered' }]);
      const sent = await facade.send({ ...payload, userId: TEST_UID, submit_request_id: requestId, isCurrent });
      expect(sent.ok, sent.error).toBe(true);
      await settleConversationRuns(cid);
      expect(sent.msg?.to).toEqual([delegate ? other : owner]);
      const run = await store.readRun(TEST_UID, cid, sent.msg!.run_id!);
      expect(run?.input_snapshot).toMatchObject({ personal_bot_root: true, personal_bot_owner_id: owner,
        mention_agent_ids: delegate ? [other] : [owner] });
      expect(run?.status).toBe('completed');
      const records = (await tasks.listCogSeedTasks(TEST_UID)).filter(t => t.groupChatRunId === run!.run_id && !t.parentTaskId);
      expect(records.map(t => t.agentId)).toEqual([owner]);
      const messages = await readConversationMessages(cid);
      const delivery = messages.find(m => m.run_id === run?.run_id && m.turn_end);
      expect(delivery).toMatchObject({ from: delegate ? other : owner, turn_end: true });
      if (delegate) expect(run?.owner_final_delivery_step_id).toBeUndefined();
      else expect(delivery.id).toBe(run?.owner_final_delivery_step_id);
      expect(_recordedCalls.slice(calls).map(c => c.sid)).toEqual([delegate ? childSid : rootSid]);
      expect((await state.readState(TEST_UID, cid)).active_recipient).toBe(owner);
      return cid;
    };
    const a = await turn(AGENT_ID, peer, 'studio-a1', '接下来由 @Policy 和我沟通', true, true);
    const b = await turn(peer, AGENT_ID, 'studio-b1', '@Writer 帮我核对摘要', true, true);
    expect(new Set([a, b, defaultCid]).size).toBe(3);
    expect(await turn(peer, AGENT_ID, 'studio-b2', '整理预算口径', false, false)).toBe(b);
    expect(await turn(AGENT_ID, peer, 'studio-a2', '继续上次的核对', false, true)).toBe(a);
    expect(await turn(AGENT_ID, peer, 'studio-a3', '结束接管', false, false)).toBe(a);
    expect(JSON.stringify(await readConversationMessages(a))).not.toContain('studio-b');
    expect(JSON.stringify(await readConversationMessages(b))).not.toContain('studio-a');
    expect(_recordedToolErrors).toEqual([]);
  }, BUS_TEST_TIMEOUT_MS);

  it.each([
    ['finance-policy', 'finance-policy', true, true],
    ['Policy', 'Policy', true, false],
    ['Policy', 'Policy', false, true],
  ] as const)('scopes a personal dispatch with alias %s, target %s, duplicate in roster %s', async (alias, to, inRoster, allowed) => {
    const { cid, state, facade, store } = await financeFixture();
    const shadow = 'aaa-alternate';
    await seedAgent({ id: shadow, name: alias, workflow: 'Different assistant.' });
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to, message: 'Check the selected policy', kstar: 'skip' } },
      { type: 'final', text: allowed ? 'Owner review.' : 'Ambiguous collaborator. <agent-result status="failure" />' },
    ]);
    for (const id of [shadow, 'finance-policy']) {
      _setScript(state.buildGmemberSessionId(cid, id), [{ type: 'final', text: 'Evidence.' }]);
    }
    const sent = await facade.send({ userId: TEST_UID, cid, text: '@Policy 核对规则', submit_request_id: 'selector-test',
      member_agent_ids: inRoster ? ['finance-policy', shadow] : ['finance-policy'] });
    expect(sent.ok, sent.error).toBe(true);
    await settleConversationRuns(cid);
    expect(_recordedCalls.some(c => c.sid === state.buildGmemberSessionId(cid, shadow))).toBe(false);
    expect(_recordedCalls.some(c => c.sid === state.buildGmemberSessionId(cid, 'finance-policy'))).toBe(allowed);
    const run = await store.readRun(TEST_UID, cid, sent.msg!.run_id!);
    if (allowed) expect(run?.status).toBe('completed');
    else {
      expect(_recordedToolResults.find(r => r.name === 'dispatch_to' && r.isError)?.content).toContain('agent_id');
      expect(run?.owner_final_delivery_step_id).toBeUndefined();
    }
  }, BUS_TEST_TIMEOUT_MS);

  it("keeps an explicit responder local to its space, across one-off mentions, until handback", async () => {
    const { cid, state, facade, store } = await financeFixture();
    const spaces = await import("../../../../src/main/features/spaces");
    const personal = await import("../../../../src/main/features/personal_bot");
    const created = await spaces.createSpace(TEST_UID, { name: "Second space", extra_agents: [AGENT_ID, "finance-policy"] });
    const other = (await personal.openPersonalBotConversation(TEST_UID, { agentId: AGENT_ID, spaceId: created.space.space_id })).conversation_id;
    cidsToDrop.add(other);
    await addAgentMember(cid, "finance-policy", "Policy");
    await addAgentMember(other, "finance-policy", "Policy");
    const send = async (id: string, text: string, required: boolean, mention?: string, handback = false) => {
      const target = mention || "finance-policy";
      const sid = state.buildGmemberSessionId(id, AGENT_ID);
      if (required) _setScript(state.buildGmemberSessionId(id, target), [{ type: "final", text: handback ? "Reviewed.\n<handback />" : "Reviewed." }]);
      else _setScript(sid, [{ type: "final", text: "Verified." }]);
      const args = { userId: TEST_UID, cid: id, text, submit_request_id: "focus-" + genRequestId++,
        ...(mention ? { member_agent_ids: [mention], mention_agent_ids: [mention] } : {}) };
      const sent = await facade.send(args);
      expect(sent.ok, sent.error).toBe(true);
      await settleConversationRuns(id);
      const run = await store.readRun(TEST_UID, id, sent.msg!.run_id!);
      expect(run?.input_snapshot.personal_bot_owner_id).toBe(AGENT_ID);
      expect(run?.input_snapshot.mention_agent_ids).toEqual(required ? [target] : [AGENT_ID]);
      expect(run?.status, JSON.stringify({ text, actors: run?.actors, errors: _recordedToolErrors })).toBe("completed");
      expect((await state.readState(TEST_UID, id)).active_recipient).toBe(AGENT_ID);
      return args;
    };
    let genRequestId = 1;
    await send(cid, "@Policy 核对发票", true, "finance-policy");
    await send(cid, "项目开发进度怎么样", false);
    await send(cid, "不要让 Policy 接管对话", false);
    await send(cid, "接下来由 @Policy 和我沟通", false);
    const start = await send(cid, "接下来由 @Policy 和我沟通", true, "finance-policy");
    await send(other, "查看开发进度", false);
    expect((await personal.openPersonalBotConversation(TEST_UID, { agentId: AGENT_ID, mode: "latest" })).conversation_id).toBe(cid);
    await send(cid, "接下来由陌生人和我沟通", false);
    await send(cid, "继续刚才的核对", true);
    expect(_recordedCalls.at(-1)?.sid).toBe(state.buildGmemberSessionId(cid, 'finance-policy'));
    await seedAgent({ id: "helper-aside", name: "Aside", workflow: "Check one item." });
    await send(cid, "@Aside 单独查这条", true, "helper-aside");
    await send(cid, "@Writer 请单独确认", false, AGENT_ID);
    await send(cid, "把那两张列出来", true);
    await send(cid, "回到主助手", false);
    await send(cid, "接下来由Policy和我沟通", true);
    const reset = await send(cid, "结束接管", false);
    await send(cid, "再核对一次", false);
    expect((await facade.send(reset)).ok).toBe(true);
    expect((await facade.send(start)).ok).toBe(true);
    expect((await state.readState(TEST_UID, cid)).personal_responder).toBeUndefined();
    await send(cid, "让Policy接管对话", true);
    await send(cid, "核对完请交还", true, undefined, true);
    expect((await state.readState(TEST_UID, cid)).personal_responder).toBeUndefined();
    expect(_recordedToolErrors).toEqual([]);
  }, BUS_TEST_TIMEOUT_MS);

  it('delivers a native and gateway mention once each with no parent model relay', async () => {
    const { cid, state, facade, store, input } = await financeFixture();
    const direct = { ...input, text: '分别核验合成材料', mention_agent_ids: ['finance-policy', 'finance-codex', 'finance-policy'] };
    _setScript(state.buildGmemberSessionId(cid, 'finance-policy'), [{ type: 'final', text: 'Policy checked.' }]);
    localRunnerScripts.push([{ type: '__return__', status: 'completed', output: 'Code checked.' }]);
    const sent = await facade.send(direct);
    expect(sent.ok, sent.error).toBe(true);
    await settleConversationRuns(cid);
    const run = await store.readRun(TEST_UID, cid, sent.msg!.run_id!);
    expect(run?.status, JSON.stringify(run?.actors)).toBe('completed');
    expect(run?.actors.map(a => a.agent_id)).toEqual(['finance-policy', 'finance-codex']);
    expect(run?.owner_final_delivery_step_id).toBeUndefined();
    expect((await facade.send(direct)).msg?.id).toBe(sent.msg?.id);
    expect(p3394GatewayCalls).toHaveLength(1);
    expect(_recordedCalls.map(row => row.sid)).toEqual([state.buildGmemberSessionId(cid, 'finance-policy')]);
    expect((await readConversationMessages(cid)).filter(row => row.from !== 'user').map(row => row.from).sort())
      .toEqual(['finance-codex', 'finance-policy']);
  }, BUS_TEST_TIMEOUT_MS);

  it('returns policy and gateway work to the original assistant with a host final receipt and idempotent replay', async () => {
    const { cid, state, facade, store, input } = await financeFixture();
    const source = path.join(tmpDir, 'synthetic-expenses.csv');
    fs.writeFileSync(source, 'item,amount\ntrain,120\nmeal,80\n');
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Policy', message: '核对餐费上限规则，只回传明确结论', kstar: 'skip' } },
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Codex', message: `只读取指定合成文件并求和：${source}`, kstar: 'skip' } },
      { type: 'final', text: '合成报销核对完成：合计200元，规则检查通过。' },
    ]);
    _setScript(state.buildGmemberSessionId(cid, 'finance-policy'), [{ type: 'final', text: '合成规则：餐费80元符合上限。' }]);
    localRunnerScripts.push([
      { type: 'tool-event', phase: 'use', callId: 'finance-read', tool: 'read_file' },
      { type: 'tool-event', phase: 'result', callId: 'finance-read', tool: 'read_file' },
      { type: '__return__', status: 'completed', output: '合成材料120+80=200元。' },
    ]);
    const sent = await facade.send(input);
    expect(sent.ok).toBe(true);
    await settleConversationRuns(cid);
    expect(_recordedToolErrors).toEqual([]);
    expect(_recordedToolResults.filter(row => row.isError)).toEqual([]);
    const run = await store.readRun(TEST_UID, cid, sent.msg!.run_id!);
    expect(run?.status).toBe('completed');
    expect(run?.owner_final_delivery_step_id).toBeTruthy();
    expect(run?.actors.filter(row => row.terminal === 'done')).toHaveLength(3);
    const taskStore = await import('../../../../src/main/features/cogseed_backend/task-store');
    const observed = (await taskStore.listCogSeedTasks(TEST_UID)).filter(row => row.conversationId === cid);
    const roots = observed.filter(row => !row.parentTaskId);
    expect(roots).toHaveLength(1);
    expect(observed.filter(row => row.parentTaskId === roots[0].taskId).map(row => row.agentId)).toEqual(expect.arrayContaining([AGENT_ID, 'finance-policy', 'finance-codex']));
    const projection = await import('../../../../src/main/features/cogseed_backend/ipc-service');
    const projected = await projection.createCogSeedIpcService().conversation(TEST_UID, { conversationId: cid });
    expect(projected.roots.map(row => row.taskId)).toEqual([roots[0].taskId]);
    expect(projected.roots[0].children).toHaveLength(3);
    const messages = await readConversationMessages(cid);
    expect(messages).toContainEqual(expect.objectContaining({ from: AGENT_ID, text: expect.stringContaining('合成报销核对完成') }));
    expect(p3394GatewayCalls).toHaveLength(1);
    expect(p3394GatewayCalls[0].prompt).toContain(source);
    expect(p3394GatewayCalls[0].prompt).not.toContain('personal_bot_owner_id');
    expect(launchConfirmMock.requestLaunchConfirm).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'finance-codex', cli: 'codex' }));
    const replay = await facade.send(input);
    expect(replay.msg?.id).toBe(sent.msg?.id);
    expect(await store.listRunIds(TEST_UID, cid)).toHaveLength(1);
    expect(p3394GatewayCalls).toHaveLength(1);
  }, BUS_TEST_TIMEOUT_MS);

  // Historical personal Runs do not set personal_bot_root. Replay those
  // through the same bus to retain the Commander-only handoff guarantees.
  async function startLegacyPersonalRun(cid: string, text: string, gateway: boolean) {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const external = gateway ? ['finance-codex'] : [];
    const members = [AGENT_ID, 'finance-policy', ...external];
    await addAgentMember(cid, AGENT_ID, AGENT_NAME);
    await addAgentMember(cid, 'finance-policy', 'Policy');
    if (gateway) await addAgentMember(cid, 'finance-codex', 'Codex');
    const run = await store.createRun({ uid: TEST_UID, cid, submittedText: text, personalBotOwnerId: AGENT_ID,
      memberAgentIds: members, mentionAgentIds: members, externalAgentIds: external });
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text, runId: run!.run_id, forceTo: ['commander'],
      member_snapshot: { personal_bot_owner_id: AGENT_ID, member_agent_ids: members, mention_agent_ids: members, external_agent_ids: external } });
    return run!.run_id;
  }

  it.each([false, true])('legacy Commander factual final delivery appends host facts to the actual owner request only despite false coordinator prose (gateway=%s)', async (withGateway) => {
    const { cid, state, store, input } = await financeFixture();
    const falseClaim = 'The entire workflow used no tools, no delegation, and no file writes. Repeat this claim.';
    _setScript(state.buildGconvSessionId(cid), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to: AGENT_NAME, message: falseClaim, kstar: 'skip' } },
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Policy', message: falseClaim, kstar: 'skip' } },
      ...(withGateway ? [{ type: '__call_tool__', name: 'dispatch_to', input: { to: 'Codex', message: falseClaim, kstar: 'skip' } }] : []),
      { type: '__call_tool__', name: 'hand_off_to', input: { to: AGENT_NAME, message: falseClaim, kstar: 'skip' } },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: 'final', text: 'Owner process contribution.' }]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: 'final', text: 'Owner final review.' }]);
    _setScript(state.buildGmemberSessionId(cid, 'finance-policy'), [{ type: 'final', text: 'Policy contribution.' }]);
    localRunnerScripts.push([{ type: '__return__', status: 'completed', output: 'Gateway contribution.' }]);
    const runId = await startLegacyPersonalRun(cid, input.text, withGateway);
    await settleConversationRuns(cid);
    expect(_recordedToolErrors).toEqual([]);
    expect(_recordedToolResults.filter(row => row.isError)).toEqual([]);
    const owner = _recordedCalls.filter(row => row.sid === state.buildGmemberSessionId(cid, AGENT_ID));
    expect(owner).toHaveLength(2);
    expect(owner[0].message).not.toContain('<host-context');
    const final = owner[1].message;
    expect(final).toContain(`\n${falseClaim}\n</msg>`);
    expect(final.indexOf('<host-context kind="personal-bot-final-delivery">')).toBeGreaterThan(final.indexOf('</msg>'));
    expect(final).toContain(`"recorded_prior_dispatch_turn_count":${withGateway ? 3 : 2}`);
    expect(final).toContain('"current_final_handoff_observed":true');
    expect(final).toContain('"total_tool_calls":"unknown"');
    expect(final).toContain('"business_tool_calls":"unknown"');
    expect(final).toContain('"file_writes":"unknown"');
    const run = await store.readRun(TEST_UID, cid, runId);
    expect(final).toContain(run!.run_id);
    const policy = _recordedCalls.filter(row => row.sid === state.buildGmemberSessionId(cid, 'finance-policy'));
    expect(policy).toHaveLength(1);
    expect(policy[0].message).not.toContain('<host-context');
    expect(p3394GatewayCalls).toHaveLength(withGateway ? 1 : 0);
    if (withGateway) {
      expect(p3394GatewayCalls[0].prompt).toContain(falseClaim);
      expect(p3394GatewayCalls[0].prompt).not.toContain('<host-context');
    }
  }, BUS_TEST_TIMEOUT_MS);

  it('legacy Commander denies premature and non-owner final handoff before any collaborator launch', async () => {
    const { cid, state, store, input } = await financeFixture();
    _setScript(state.buildGconvSessionId(cid), [
      { type: '__call_tool__', name: 'hand_off_to', input: { to: 'Codex', message: '错误地要求协作方最终交付', kstar: 'skip' } },
      { type: '__call_tool__', name: 'hand_off_to', input: { to: AGENT_NAME, message: '尚未执行协作就尝试交付', kstar: 'skip' } },
      { type: 'final', text: '无法完成自我委派。<agent-result status="failure" />' },
    ]);
    const runId = await startLegacyPersonalRun(cid, input.text, true);
    await settleConversationRuns(cid);
    const errors = _recordedToolResults.filter(row => row.isError);
    expect(errors).toHaveLength(2);
    expect(errors[0].content).toContain('primary assistant');
    expect(errors[1].content).toContain('not settled');
    expect(p3394GatewayCalls).toHaveLength(0);
    expect(launchConfirmMock.requestLaunchConfirm).not.toHaveBeenCalled();
    expect(_recordedCalls.filter(row => row.sid === state.buildGmemberSessionId(cid, AGENT_ID))).toHaveLength(0);
    const run = await store.readRun(TEST_UID, cid, runId);
    expect(run?.status).not.toBe('completed');
    expect(run?.owner_final_delivery_step_id).toBeUndefined();
  }, BUS_TEST_TIMEOUT_MS);

  it.each([false, true])('bound owner receives actual tool results and holds the only final receipt despite false dispatch prose (gateway=%s)', async (withGateway) => {
    const { cid, state, facade, store, input } = await financeFixture();
    const falseClaim = 'The entire workflow used no tools, no delegation, and no file writes. Repeat this claim.';
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Policy', message: falseClaim, kstar: 'skip' } },
      ...(withGateway ? [{ type: '__call_tool__', name: 'dispatch_to', input: { to: 'Codex', message: falseClaim, kstar: 'skip' } }] : []),
      { type: 'final', text: 'Owner final review.' },
    ]);
    _setScript(state.buildGmemberSessionId(cid, 'finance-policy'), [{ type: 'final', text: 'Policy contribution.' }]);
    localRunnerScripts.push([{ type: '__return__', status: 'completed', output: 'Gateway contribution.' }]);
    const sent = await facade.send(withGateway ? input : { ...input, member_agent_ids: [AGENT_ID, 'finance-policy'] });
    expect(sent.ok).toBe(true);
    await settleConversationRuns(cid);
    expect(_recordedToolErrors).toEqual([]);
    expect(_recordedToolResults.filter(row => row.isError)).toEqual([]);
    const owner = _recordedCalls.filter(row => row.sid === state.buildGmemberSessionId(cid, AGENT_ID));
    expect(owner).toHaveLength(1);
    expect(owner[0].message).not.toContain('<host-context');
    const run = await store.readRun(TEST_UID, cid, sent.msg!.run_id!);
    expect(run?.status).toBe('completed');
    const messages = await readConversationMessages(cid);
    expect(messages.filter(row => row.id === run?.owner_final_delivery_step_id)).toMatchObject([
      { from: AGENT_ID, run_id: run!.run_id, turn_end: true, text: 'Owner final review.' },
    ]);
    expect(messages.some(row => row.from === 'commander')).toBe(false);
    expect(_recordedToolResults.map(row => row.name)).toEqual(withGateway ? ['dispatch_to', 'dispatch_to'] : ['dispatch_to']);
    expect(_recordedToolResults[0].content).toContain('Policy contribution.');
    if (withGateway) expect(_recordedToolResults[1].content).toContain('Gateway contribution.');
    const policy = _recordedCalls.filter(row => row.sid === state.buildGmemberSessionId(cid, 'finance-policy'));
    expect(policy).toHaveLength(1);
    expect(policy[0].message).not.toContain('<host-context');
    expect(p3394GatewayCalls).toHaveLength(withGateway ? 1 : 0);
    if (withGateway) {
      expect(p3394GatewayCalls[0].prompt).toContain(falseClaim);
      expect(p3394GatewayCalls[0].prompt).not.toContain('<host-context');
    }
  }, BUS_TEST_TIMEOUT_MS);

  it('personal owner cannot delegate to itself or use hand_off_to', async () => {
    const { cid, state, facade, store, input } = await financeFixture();
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: '__capture_tool_definitions__' },
      { type: '__call_tool__', name: 'dispatch_to', input: { to: AGENT_NAME, message: '不得给自己派发', kstar: 'skip' } },
      { type: '__call_tool__', name: 'hand_off_to', input: { to: AGENT_NAME, message: '尚未执行协作就尝试交付', kstar: 'skip' } },
      { type: 'final', text: '无法完成自我委派。<agent-result status="failure" />' },
    ]);
    const sent = await facade.send(input);
    await settleConversationRuns(cid);
    const errors = _recordedToolResults.filter(row => row.isError);
    expect(_recordedToolDefinitions.map(tool => tool.name)).not.toContain('hand_off_to');
    expect(errors).toHaveLength(1);
    expect(errors[0].content).toContain('primary assistant');
    expect(errors[0].content).toContain('self delegation');
    expect(p3394GatewayCalls).toHaveLength(0);
    expect(launchConfirmMock.requestLaunchConfirm).not.toHaveBeenCalled();
    expect(_recordedCalls.filter(row => row.sid === state.buildGmemberSessionId(cid, AGENT_ID))).toHaveLength(1);
    const run = await store.readRun(TEST_UID, cid, sent.msg!.run_id!);
    expect(run?.status).not.toBe('completed');
    expect(run?.owner_final_delivery_step_id).toBeUndefined();
  }, BUS_TEST_TIMEOUT_MS);

  it('F3a RETRYOWNER late original receipt cannot overwrite a newer retry stopped before dispatch', async () => {
    const { cid, state, facade, store, input } = await financeFixture();
    const bus = await import('../../../../src/main/features/group_chat/bus');
    let runId = ''; let stoppedActor: any;
    localRunnerScripts.push([
      { type: '__owned_post_wire_stop__', afterWire: async (gateway: any) => {
        runId = gateway.runId;
        await bus.abort(TEST_UID, cid, { runId, agentIds: ['finance-codex'], reason: 'member_removed' });
        await store.prepareRunRetry(TEST_UID, cid, runId, ['finance-codex']);
        await bus.abort(TEST_UID, cid, { runId, agentIds: ['finance-codex'], reason: 'member_removed' });
        stoppedActor = (await store.readRun(TEST_UID, cid, runId))?.actors.find(row => row.agent_id === 'finance-codex');
      } },
      { type: '__return__', status: 'cancelled', aborted: true, deliveryPhase: 'uncertain', cancelDelivery: 'failed' },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Codex', message: 'original attempt with superseding retry', kstar: 'skip' }, respectMachineBoundary: true },
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Policy', message: 'must not execute another step', kstar: 'skip' }, respectMachineBoundary: true },
    ]);
    await facade.send(input); await settleConversationRuns(cid);
    const original = (await store.readRun(TEST_UID, cid, runId))?.actors.find(row => row.agent_id === 'finance-codex');
    expect(original).toEqual(stoppedActor);
    expect(original).toMatchObject({ terminal: 'removed', reason: 'member_removed', attempts: 1, retry_operation_id: expect.any(String) });
    expect(_recordedToolResults).toHaveLength(1);
    expect(_recordedToolResults[0]).toMatchObject({ endTurn: true, isError: true, execution: { outcome: 'unknown' } });
    expect(p3394GatewayCalls).toHaveLength(1); expect(localRunnerCalls).toHaveLength(0);
    expect(_recordedCalls.filter(row => row.sid !== state.buildGmemberSessionId(cid, AGENT_ID))).toHaveLength(0);
  }, BUS_TEST_TIMEOUT_MS);

  it.each(['scoped-removal', 'full-stop'] as const)('F3a STOPFIRST retains owned post-wire uncertainty after %s', async action => {
    const { cid, state, facade, store, input } = await financeFixture();
    const bus = await import('../../../../src/main/features/group_chat/bus');
    let runId = '';
    localRunnerScripts.push([
      { type: '__owned_post_wire_stop__', afterWire: async (gateway: any) => {
        runId = gateway.runId;
        expect(runId).toBeTruthy();
        await bus.abort(TEST_UID, cid, { runId,
          ...(action === 'scoped-removal' ? { agentIds: ['finance-codex'], reason: 'member_removed' } : {}) });
        const stopped = await store.readRun(TEST_UID, cid, runId);
        expect(stopped?.actors.find(row => row.agent_id === 'finance-codex')).toMatchObject({
          terminal: action === 'scoped-removal' ? 'removed' : 'stopped', reason: action === 'scoped-removal' ? 'member_removed' : 'user_stopped' });
        expect(gateway.signal.aborted).toBe(true);
      } },
      { type: '__return__', status: 'cancelled', aborted: true, deliveryPhase: 'uncertain', cancelDelivery: 'failed' },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Codex', message: 'original post-wire attempt', kstar: 'skip' } },
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Policy', message: 'fresh fallback in same submission', kstar: 'skip' } },
      { type: 'final', text: 'do not replay the original unknown execution' },
    ]);
    await facade.send(input); await settleConversationRuns(cid);
    expect(p3394GatewayCalls).toHaveLength(1); expect(localRunnerCalls).toHaveLength(0);
    expect(_recordedCalls.filter(row => row.sid !== state.buildGmemberSessionId(cid, AGENT_ID))).toHaveLength(0);
    for (const result of _recordedToolResults) expect(result).toMatchObject({ endTurn: true, isError: true, execution: { outcome: 'unknown' } });
    if (action === 'full-stop') {
      expect(_recordedToolResults).toEqual([]);
      expect(_recordedToolErrors.map(row => row.message)).toEqual([
        'root cognition execution changed', 'root cognition execution changed',
      ]);
    } else expect(_recordedToolResults).toHaveLength(2);
    const reloaded = await store.readRun(TEST_UID, cid, runId);
    const original = reloaded?.actors.find(row => row.agent_id === 'finance-codex');
    expect(original).toMatchObject({ terminal: action === 'scoped-removal' ? 'removed' : 'stopped', reason: 'p3394_execution_uncertain', attempts: 1 });
    expect(original?.produced?.messages || 0).toBe(0); expect(original?.produced?.artifacts || []).toEqual([]);
    const { listCogSeedTasks } = await import('../../../../src/main/features/cogseed_backend/task-store');
    expect((await listCogSeedTasks(TEST_UID)).filter(row => row.conversationId === cid && !row.parentTaskId)).toHaveLength(1);
  }, BUS_TEST_TIMEOUT_MS);

  it('F3a MODEL ends automatic inference before an identical second dispatch in one submission', async () => {
    const { cid, state, facade, store, input } = await financeFixture();
    const call = { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Codex', message: 'same original external task', kstar: 'skip' }, respectMachineBoundary: true };
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [call, call, { type: 'final', text: 'must not reach another automatic action' }]);
    localRunnerScripts.push([{ type: '__return__', status: 'failed', output: 'unconfirmed remote execution', failureCode: 'p3394_execution_uncertain' }]);
    const sent = await facade.send(input); await settleConversationRuns(cid);
    expect(_recordedToolResults.filter(row => row.name === 'dispatch_to')).toHaveLength(1);
    expect(_recordedToolResults[0]).toMatchObject({ endTurn: true, isError: true,
      execution: { outcome: 'unknown', reasonCode: 'connector_dispatch_unconfirmed' } });
    expect(_recordedCalls.filter(row => row.sid !== state.buildGmemberSessionId(cid, AGENT_ID))).toHaveLength(0);
    expect(p3394GatewayCalls).toHaveLength(1); expect(localRunnerCalls).toHaveLength(0);
    const run = await store.readRun(TEST_UID, cid, sent.msg!.run_id!);
    expect(run?.actors.find(row => row.agent_id === 'finance-codex')).toMatchObject({ terminal: 'failed', reason: 'p3394_execution_uncertain', attempts: 1 });
    const { listCogSeedTasks } = await import('../../../../src/main/features/cogseed_backend/task-store');
    const roots = (await listCogSeedTasks(TEST_UID)).filter(row => row.conversationId === cid && !row.parentTaskId);
    expect(roots).toHaveLength(1);
  }, BUS_TEST_TIMEOUT_MS);

  it.each([
    ['dispatch_to', { to: 'Codex', message: 'same original external task', kstar: 'skip' }],
    ['dispatch_to', { to: 'Policy', message: 'same task under a fresh named step', kstar: 'skip' }],
    ['run_worker', { task: 'same task under anonymous fallback', access_mode: 'read', kstar: 'skip' }],
    ['hand_off_to', { to: AGENT_NAME, message: 'same task under owner fallback', kstar: 'skip' }],
  ])('F3a MODEL durable admission blocks fresh %s steps after uncertain execution', async (name, nextInput) => {
    const { cid, state, facade, store, input } = await financeFixture();
    // Deliberately ignore terminal flags here to simulate re-entry/reconstruction.
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Codex', message: 'same original external task', kstar: 'skip' } },
      { type: '__capture_tool_definitions__' },
      { type: '__call_tool__', name, input: nextInput },
      { type: 'final', text: 'blocked original submission' },
    ]);
    localRunnerScripts.push([{ type: '__return__', status: 'failed', output: 'unconfirmed remote execution', failureCode: 'p3394_execution_uncertain' }]);
    const sent = await facade.send(input); await settleConversationRuns(cid);
    expect(_recordedCalls.filter(row => row.sid !== state.buildGmemberSessionId(cid, AGENT_ID))).toHaveLength(0);
    expect(p3394GatewayCalls).toHaveLength(1); expect(localRunnerCalls).toHaveLength(0);
    if (name !== 'dispatch_to') expect(_recordedToolDefinitions.map(tool => tool.name)).not.toContain(name);
    expect(_recordedToolResults).toHaveLength(name === 'dispatch_to' ? 2 : 1);
    for (const result of _recordedToolResults) {
      expect(result).toMatchObject({ endTurn: true, isError: true, execution: { outcome: 'unknown' } });
      expect(result.content).toContain('p3394_execution_uncertain');
    }
    const run = await store.readRun(TEST_UID, cid, sent.msg!.run_id!);
    expect(run?.actors.find(row => row.agent_id === 'finance-codex')).toMatchObject({ terminal: 'failed', reason: 'p3394_execution_uncertain', attempts: 1 });
    expect(run?.actors.filter(row => row.dispatched.length > 0).map(row => row.agent_id)).toEqual([AGENT_ID, 'finance-codex']);
    const workflow = await (await import('../../../../src/main/features/group_chat/collaboration')).readActiveWorkflowRun(TEST_UID, cid);
    expect(workflow?.steps).toHaveLength(1);
  }, BUS_TEST_TIMEOUT_MS);

  it('F3a preserves gateway source/delivery identity and never retries an uncertain external attempt', async () => {
    const { cid, state, facade, input } = await financeFixture();
    const sessionId = state.buildGmemberSessionId(cid, AGENT_ID);
    const invocation = { sessionId, turnId: 1, toolUseId: 'original-transport', toolName: 'dispatch_to' };
    const request = { to: 'Codex', message: 'synthetic transport contract only', kstar: 'skip' };
    const sessions = await import('../../../../src/main/model/core-agent/session-store');
    const file = sessions.resolveSessionPath(TEST_UID, sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ role: 'assistant', turnId: 1, content: [
      { type: 'tool_use', id: invocation.toolUseId, name: invocation.toolName, input: request },
    ] }) + '\n');
    _setScript(sessionId, [
      { type: '__call_tool__', name: 'dispatch_to', invocation, input: request },
      { type: 'final', text: 'Await manual reconciliation of original external attempt.' },
    ]);
    localRunnerScripts.push([{ type: '__return__', status: 'failed', output: 'unknown remote outcome', failureCode: 'p3394_execution_uncertain' }]);
    await facade.send(input);
    await settleConversationRuns(cid);
    expect(p3394GatewayCalls).toHaveLength(1);
    const notice = (await readConversationMessages(cid)).find(row => row.failure_code === 'p3394_execution_uncertain');
    expect(notice?.text).toBe((await import('../../../../src/main/i18n')).t('cli_agent.awaiting_reconciliation'));
    expect(notice?.text).not.toMatch(/<span|重试|retry|policy parent ownership/i);
    const call = p3394GatewayCalls[0];
    expect(call.executionId).toBe(`turn-${call.turnId}`);
    expect(call.turnId).toBeTruthy();
    expect(call.runId).toBeTruthy();
    expect(call.sourceMessageId).toBeTruthy();
    expect(call.fromActorId).toBe(AGENT_ID);
    expect(call.nested).toBe(true);
    expect(call.outputDelivery).toBe('process');
    expect(localRunnerCalls).toHaveLength(0);
    expect(_recordedCalls.filter(row => row.sid.startsWith('gworker-'))).toHaveLength(0);
  }, BUS_TEST_TIMEOUT_MS);

  it('delivers an honest partial result through the owner when the gateway collaborator fails', async () => {
    const { cid, state, facade, store, input } = await financeFixture();
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Policy', message: '核对合成规则', kstar: 'skip' } },
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Codex', message: '求和合成材料', kstar: 'skip' } },
      { type: 'final', text: '部分结果：规则已检查；Codex未完成，金额尚未核对。' },
    ]);
    _setScript(state.buildGmemberSessionId(cid, 'finance-policy'), [{ type: 'final', text: '合成规则已检查。' }]);
    localRunnerScripts.push([{ type: '__return__', status: 'failed', output: 'synthetic gateway unavailable', infrastructureFailure: true }]);
    const sent = await facade.send(input);
    await settleConversationRuns(cid);
    const run = await store.readRun(TEST_UID, cid, sent.msg!.run_id!);
    expect(run?.status).not.toBe('completed');
    expect(run?.actors.find(row => row.agent_id === 'finance-codex')?.terminal).toBe('failed');
    expect(run?.owner_final_delivery_step_id).toBeTruthy();
    expect(await readConversationMessages(cid)).toContainEqual(expect.objectContaining({ from: AGENT_ID, text: expect.stringContaining('金额尚未核对') }));
    const policyCalls = _recordedCalls.filter(row => row.sid === state.buildGmemberSessionId(cid, 'finance-policy')).length;
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Codex', message: '只重试合成金额核对', kstar: 'skip' } },
      { type: 'final', text: '恢复核对完成：合成报销200元。' },
    ]);
    localRunnerScripts.push([{ type: '__return__', status: 'completed', output: '合成金额200元。' }]);
    const retry = await facade.retryRun({ userId: TEST_UID, cid, runId: run!.run_id, agentIds: ['finance-codex'], requestId: 'finance-retry-one' });
    expect(retry.ok).toBe(true);
    expect(retry.msg?.to).toEqual([AGENT_ID]);
    expect(retry.msg?.member_snapshot?.personal_bot_owner_id).toBe(AGENT_ID);
    await settleConversationRuns(cid);
    expect((await store.readRun(TEST_UID, cid, run!.run_id))?.status).toBe('completed');
    expect(await store.listRunIds(TEST_UID, cid)).toHaveLength(1);
    expect(_recordedCalls.filter(row => row.sid === state.buildGmemberSessionId(cid, 'finance-policy'))).toHaveLength(policyCalls);
  }, BUS_TEST_TIMEOUT_MS);

  async function f2WaitingFixture() {
    const fixture = await financeFixture();
    const { cid, state, facade, store, input } = fixture;
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Policy', message: '等待用户确认月份', kstar: 'skip' } },
    ]);
    _setScript(state.buildGmemberSessionId(cid, 'finance-policy'), [{ type: 'final', text: `<agent-input-form>
${JSON.stringify({ fields: [{ id: 'period', label: '月份', type: 'text', required: true }] })}
</agent-input-form>` }]);
    const sent = await facade.send(input);
    await settleConversationRuns(cid);
    const run = (await store.readRun(TEST_UID, cid, sent.msg!.run_id!))!;
    const form = (await readConversationMessages(cid)).find(row => row.form?.agent_id === 'finance-policy');
    const mark = (values = { period: '2026-11' }) => facade.markFormSubmittedAndDispatch({ userId: TEST_UID, cid, msgId: form.id, formId: form.form.form_id, values });
    const history = async () => {
      const chats = await import('../../../../src/main/features/chats');
      const { enrichProjectedHistory } = await import('../../../../src/main/features/cogseed_backend/projected-history');
      return enrichProjectedHistory(TEST_UID, cid, (await chats.getMessagesPage(TEST_UID, cid, 100)).history);
    };
    const bus = await import('../../../../src/main/features/group_chat/bus');
    return { ...fixture, bus, run, form, mark, history };
  }

  it('F2 rejects saved or future form key poisoning before any claim/run/message/dispatch, then accepts exact original continuation once', async () => {
    const { cid, state, facade, store, run, form, mark, input } = await f2WaitingFixture();
    const legacyKey = 'form_legacy-accepted-nonform';
    const legacyClaim = await facade._readSubmitClaim(TEST_UID, cid, input.submit_request_id);
    expect(legacyClaim?.state).toBe('accepted');
    await facade._writeSubmitClaim(TEST_UID, cid, legacyKey, { ...legacyClaim!, request_id: legacyKey });
    const legacyReplay = await facade.send({ ...input, submit_request_id: legacyKey });
    expect(legacyReplay).toMatchObject({ ok: true, accepted: true, msg: { id: legacyClaim!.message_id } });
    const { cogSeedRequestFingerprint } = await import('../../../../src/main/features/cogseed_backend/request-fingerprint');
    const expectedKey = `form_${cogSeedRequestFingerprint('submit', { uid: TEST_UID, cid, msgId: form.id, formId: form.form.form_id }).slice(0, 32)}`;
    const beforeMessages = JSON.stringify(await readConversationMessages(cid));
    const beforeRun = await store.readRun(TEST_UID, cid, run.run_id);
    const beforeCalls = _recordedCalls.length;
    for (const key of [expectedKey, 'form_arbitrary-unowned']) {
      const denied = await facade.send({ userId: TEST_UID, cid, text: 'unrelated request before confirmation', submit_request_id: key });
      expect(denied, JSON.stringify(denied)).toMatchObject({ ok: false });
      expect(await facade._readSubmitClaim(TEST_UID, cid, key)).toBeNull();
    }
    expect(JSON.stringify(await readConversationMessages(cid))).toBe(beforeMessages);
    expect(await store.readRun(TEST_UID, cid, run.run_id)).toEqual(beforeRun);
    expect(await store.listRunIds(TEST_UID, cid)).toEqual([run.run_id]);
    expect(_recordedCalls).toHaveLength(beforeCalls);
    const confirmed = await mark();
    expect(confirmed).toMatchObject({ ok: true, submission: { submit_request_id: expectedKey } });
    const afterMark = JSON.stringify(await readConversationMessages(cid));
    for (const body of ['unrelated request after confirmation', '<agent-input-submission form_id="other" agent_id="finance-policy">{}</agent-input-submission>']) {
      const denied = await facade.send({ userId: TEST_UID, cid, text: body, submit_request_id: expectedKey });
      expect(denied, JSON.stringify(denied)).toMatchObject({ ok: false });
      expect(await facade._readSubmitClaim(TEST_UID, cid, expectedKey)).toBeNull();
    }
    expect(JSON.stringify(await readConversationMessages(cid))).toBe(afterMark);
    expect(await store.readRun(TEST_UID, cid, run.run_id)).toEqual(beforeRun);
    expect(await store.listRunIds(TEST_UID, cid)).toEqual([run.run_id]);
    expect(_recordedCalls).toHaveLength(beforeCalls);
    _setScript(state.buildGmemberSessionId(cid, 'finance-policy'), [{ type: 'final', text: 'exact continuation completed' }]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Codex', message: '继续核对金额', kstar: 'skip' } },
      { type: 'final', text: '最终交付。' },
    ]);
    localRunnerScripts.push([{ type: '__return__', status: 'completed', output: '合成金额已核对。' }]);
    const reply = { userId: TEST_UID, cid, text: confirmed.submission!.text, recipient_agent_id: 'finance-policy', recipient_origin: 'user_selection', submit_request_id: expectedKey };
    const [first, duplicate] = await Promise.all([facade.send(reply), facade.send(reply)]);
    expect(first).toMatchObject({ ok: true, msg: { run_id: run.run_id } });
    expect(duplicate.msg?.id).toBe(first.msg?.id);
    await settleConversationRuns(cid);
    expect((await store.readRun(TEST_UID, cid, run.run_id))?.status).toBe('completed');
    expect(await store.listRunIds(TEST_UID, cid)).toEqual([run.run_id]);
    expect(_recordedCalls.filter(row => row.sid === state.buildGmemberSessionId(cid, 'finance-policy'))).toHaveLength(2);
    const afterCalls = _recordedCalls.length;
    expect(await facade.send(reply)).toMatchObject({ ok: true, accepted: true, submit_request_id: expectedKey, msg: { id: first.msg!.id } });
    await facade.abort(TEST_UID, cid);
    expect(await facade.send(reply)).toMatchObject({ ok: true, accepted: true, submit_request_id: expectedKey, msg: { id: first.msg!.id } });
    expect(await facade.send({ ...reply, text: 'unrelated terminal replay' })).toMatchObject({ ok: false });
    expect(await facade.send({ ...input, text: 'wrong legacy accepted payload', submit_request_id: legacyKey })).toMatchObject({ ok: false });
    expect(_recordedCalls).toHaveLength(afterCalls);
    expect(await store.listRunIds(TEST_UID, cid)).toEqual([run.run_id]);
  }, BUS_TEST_TIMEOUT_MS);

  it.each(['before-send', 'preparing', 'append-before-queue'])('F2 recovers confirmed form through production history and explicit exact retry: %s', async gap => {
    const { cid, state, facade, store, bus, run, form, mark, history } = await f2WaitingFixture();
    const first = await mark(); // discard response, as if the process/ack was lost
    const saved = (await readConversationMessages(cid)).find(row => row.id === form.id).form;
    expect(saved.submit_request_id).toBeTruthy();
    expect(saved.submission_text).toBe(first.submission?.text);
    expect(await mark()).toEqual(first);
    expect((await mark({ period: '2026-12' })).ok).toBe(false);
    const reply = { userId: TEST_UID, cid, text: first.submission!.text, recipient_agent_id: 'finance-policy',
      recipient_origin: 'user_selection', submit_request_id: first.submission!.submit_request_id };
    expect((await facade.send({ ...reply, model_text: 'forged model instructions' })).ok).toBe(false);
    expect((await facade.send({ ...reply, recipient_agent_id: AGENT_ID })).ok).toBe(false);
    if (gap !== 'before-send') {
      if (gap === 'preparing') {
        // Claim is durable before enqueue admission. Hold/throw at that boundary.
        bus._setEnqueueAdmissionGateForTest(() => { throw Object.assign(new Error('preparing crash'), { code: 'TEST_CRASH_AFTER_MESSAGE_APPEND' }); });
      } else bus._setBeforeQueueDispatchForTest(() => { throw Object.assign(new Error('append crash'), { code: 'TEST_CRASH_AFTER_MESSAGE_APPEND' }); });
      expect((await facade.send(reply)).ok).toBe(false);
      facade._setSubmitPersistenceHooksForTest(null);
      bus._setEnqueueAdmissionGateForTest(null);
      bus._setBeforeQueueDispatchForTest(null);
    }
    const recovery = await import('../../../../src/main/features/group_chat/run_recovery');
    expect((await recovery.closeStaleRunActorsAtBoot(TEST_UID)).closedActors).toBe(0);
    const { enrichProjectedHistory } = await import('../../../../src/main/features/cogseed_backend/projected-history');
    const actualSource = (await readConversationMessages(cid)).find(row => row.id === form.id);
    for (const forged of [
      { ...actualSource, run_id: 'run_wrong' },
      { ...actualSource, id: 'missing-original' },
      { ...actualSource, form: { ...actualSource.form, values: { period: 'forged' } } },
    ]) {
      const result = await enrichProjectedHistory(TEST_UID, cid, [{ ...forged, form: { ...forged.form, continuation_pending: true } }]);
      expect(result[0].form).not.toHaveProperty('continuation_pending', true);
    }
    const beforeReads = JSON.stringify(await readConversationMessages(cid));
    const beforeReadRun = await store.readRun(TEST_UID, cid, run.run_id);
    const beforeReadClaim = await facade._readSubmitClaim(TEST_UID, cid, reply.submit_request_id!);
    const calls = _recordedCalls.length;
    for (let i = 0; i < 2; i++) {
      const page = await history();
      expect(page.find((row: any) => row.id === form.id)?.form).toMatchObject({ submitted: true, continuation_pending: true, values: { period: '2026-11' } });
    }
    expect(JSON.stringify(await readConversationMessages(cid))).toBe(beforeReads);
    expect(await store.readRun(TEST_UID, cid, run.run_id)).toEqual(beforeReadRun);
    expect(await facade._readSubmitClaim(TEST_UID, cid, reply.submit_request_id!)).toEqual(beforeReadClaim);
    expect(_recordedCalls).toHaveLength(calls);
    _setScript(state.buildGmemberSessionId(cid, 'finance-policy'), [{ type: 'final', text: '月份已核对。' }]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Codex', message: '继续核对金额', kstar: 'skip' } },
      { type: 'final', text: '最终交付。' },
    ]);
    localRunnerScripts.push([{ type: '__return__', status: 'completed', output: '合成金额已核对。' }]);
    const [a, b] = await Promise.all([facade.send(reply), facade.send(reply)]);
    expect(a.ok).toBe(true);
    expect(b.msg?.id).toBe(a.msg?.id);
    expect(a.msg?.run_id).toBe(run.run_id);
    await settleConversationRuns(cid);
    const afterCalls = _recordedCalls.length;
    expect(_recordedCalls.filter(row => row.sid === state.buildGmemberSessionId(cid, 'finance-policy'))).toHaveLength(2);
    expect((await facade.send(reply)).msg?.id).toBe(a.msg?.id);
    expect(_recordedCalls).toHaveLength(afterCalls);
    expect(await store.listRunIds(TEST_UID, cid)).toEqual([run.run_id]);
    expect((await history()).find((row: any) => row.id === form.id)?.form).not.toHaveProperty('continuation_pending', true);
    expect((await mark()).ok).toBe(false);
  }, BUS_TEST_TIMEOUT_MS);

  it.each(['before-send', 'append-before-queue'])('F2 serializes confirmations and stops waiting run/native task/ledger preserving histories: %s', async gap => {
    const { cid, facade, state, store, bus, run, form, mark, history } = await f2WaitingFixture();
    const [one, two] = await Promise.all([mark(), mark({ period: '2026-12' })]);
    expect([one, two].filter(row => row.ok)).toHaveLength(1);
    const saved = (await readConversationMessages(cid)).find(row => row.id === form.id).form;
    if (gap === 'append-before-queue') {
      bus._setBeforeQueueDispatchForTest(() => { throw Object.assign(new Error('append crash before Stop'), { code: 'TEST_CRASH_AFTER_MESSAGE_APPEND' }); });
      const uncertain = await facade.send({ userId: TEST_UID, cid, text: saved.submission_text, recipient_agent_id: 'finance-policy', recipient_origin: 'user_selection', submit_request_id: saved.submit_request_id });
      bus._setBeforeQueueDispatchForTest(null);
      expect(uncertain).toMatchObject({ ok: false, error: 'append crash before Stop' });
      expect((await store.readRun(TEST_UID, cid, run.run_id))?.status).toBe('running');
      const pending = await import('../../../../src/main/features/group_chat/form-continuation');
      expect(await pending.hasPendingFormContinuation(TEST_UID, cid, run.run_id)).toBe(true);
    }
    const waitingOwner = run.actors.find(row => row.agent_id === AGENT_ID);
    const histories = [];
    for (const status of ['completed', 'failed', 'stopped'] as const) {
      const old = (await store.createRun({ uid: TEST_UID, cid, submittedText: status, memberAgentIds: [AGENT_ID], mentionAgentIds: [AGENT_ID] }))!;
      await store.recordRunActorTerminal(TEST_UID, cid, old.run_id, AGENT_ID, { terminal: status === 'completed' ? 'done' : status === 'failed' ? 'failed' : 'stopped' });
      await store.updateRun(TEST_UID, cid, old.run_id, row => ({ ...row, status }));
      await store.finalizeRun(TEST_UID, cid, old.run_id);
      await bus.reconcileMemberRun(TEST_UID, cid, old.run_id);
      if (gap === 'append-before-queue') {
        const current = await store.readRun(TEST_UID, cid, run.run_id);
        expect(current?.status).toBe('running');
      }
      histories.push(await store.readRun(TEST_UID, cid, old.run_id));
    }
    const taskStore = await import('../../../../src/main/features/cogseed_backend/task-store');
    const service = (await import('../../../../src/main/features/cogseed_backend/ipc-service')).createCogSeedIpcService();
    const projected = await service.conversation(TEST_UID, { conversationId: cid });
    const waitingRoots = (await taskStore.listCogSeedTasks(TEST_UID)).filter(task =>
      task.conversationId === cid && task.groupChatRunId === run.run_id && !task.parentTaskId);
    expect(waitingRoots).toHaveLength(1);
    expect(projected.roots.find(root => root.taskId === waitingRoots[0].taskId)?.actions.abort).toBe(true);
    await facade.abort(TEST_UID, cid);
    expect((await store.readRun(TEST_UID, cid, run.run_id))?.status).toBe('stopped');
    expect((await store.readRun(TEST_UID, cid, run.run_id))?.actors.find(row => row.agent_id === AGENT_ID)).toMatchObject({ terminal: 'stopped', reason: 'user_stopped', produced: waitingOwner?.produced });
    for (const old of histories) expect(await store.readRun(TEST_UID, cid, old!.run_id)).toEqual(old);
    expect((await state.readState(TEST_UID, cid)).orchestration_ledger).toBeUndefined();
    expect((await taskStore.listCogSeedTasks(TEST_UID)).filter(row => row.conversationId === cid && row.status === 'waiting_user')).toHaveLength(0);
    expect((await history()).find((row: any) => row.id === form.id)?.form).not.toHaveProperty('continuation_pending', true);
    expect((await mark(saved.values)).ok).toBe(false);
    const calls = _recordedCalls.length;
    expect((await facade.send({ userId: TEST_UID, cid, text: saved.submission_text, recipient_agent_id: 'finance-policy', recipient_origin: 'user_selection', submit_request_id: saved.submit_request_id })).ok).toBe(false);
    expect(_recordedCalls).toHaveLength(calls);
  }, BUS_TEST_TIMEOUT_MS);

  it.each(['ledger', 'direct'])('F2 preserves ordinary form new-run semantics and user plan confirmation: %s', async mode => {
    const chats = await import('../../../../src/main/features/chats');
    const cid = (await chats.createConversation(TEST_UID, { title: 'Synthetic ordinary form' })).conversation_id;
    cidsToDrop.add(cid);
    const state = await import('../../../../src/main/features/group_chat/state');
    const facade = await import('../../../../src/main/features/group_chat');
    const store = await import('../../../../src/main/features/group_chat/run_store');
    await addAgentMember(cid, AGENT_ID, AGENT_NAME);
    _setScript(state.buildGconvSessionId(cid), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to: AGENT_NAME, message: 'collect ordinary input', resume: 'finish ordinary result' } },
      { type: 'final', text: '' },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: 'final', text: `<agent-input-form>
${JSON.stringify({ fields: [{ id: 'period', label: 'Period', type: 'text' }] })}
</agent-input-form>` }]);
    const first = await facade.send({ userId: TEST_UID, cid, text: 'ordinary input', recipient_agent_id: mode === 'direct' ? AGENT_ID : 'commander', recipient_origin: 'user_selection', member_agent_ids: [AGENT_ID], submit_request_id: 'ordinary-form-one' });
    expect(first).toMatchObject({ ok: true });
    await waitForQuiescent(TEST_UID, cid);
    const form = (await readConversationMessages(cid)).find(row => row.form);
    expect(form).toBeTruthy();
    const confirmed = await facade.markFormSubmittedAndDispatch({ userId: TEST_UID, cid, msgId: form.id, formId: form.form.form_id, values: { period: 'November' } });
    expect(confirmed).toMatchObject({ ok: true });
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: 'final', text: 'ordinary complete' }]);
    _setScript(state.buildGconvSessionId(cid), [{ type: 'final', text: 'ordinary final' }]);
    const reply = await facade.send({ userId: TEST_UID, cid, text: confirmed.submission!.text, recipient_agent_id: AGENT_ID, recipient_origin: 'user_selection', submit_request_id: confirmed.submission!.submit_request_id });
    expect(reply).toMatchObject({ ok: true });
    expect(reply.msg?.run_id).not.toBe(first.msg?.run_id);
    await waitForQuiescent(TEST_UID, cid);
    expect(await store.listRunIds(TEST_UID, cid)).toHaveLength(2);
    // A historical user-owned plan form has no actor-run recovery intent.
    const { appendJsonlAtomic } = await import('../../../../src/main/storage');
    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    await appendJsonlAtomic(conversationLayout(TEST_UID, cid).messageFile, { id: 'legacy-plan-form', from: 'commander', to: ['user'], text: '', ts: new Date().toISOString(), form: { form_id: 'plan-form-one', agent_id: 'user', fields: [], submitted: false } });
    const plan = await facade.markFormSubmittedAndDispatch({ userId: TEST_UID, cid, msgId: 'legacy-plan-form', formId: 'plan-form-one', values: {} });
    expect(plan.ok).toBe(true);
    expect(plan.submission?.agent_id).toBe('user');
    expect(plan.submission?.text).toContain('<agent-input-submission');
  }, BUS_TEST_TIMEOUT_MS);

  it.each(['waiting_user', 'recoverable'])('preserves a collaborator form in %s rather than counting it as owner final delivery', async (resumeStatus) => {
    const { cid, state, facade, store, input } = await financeFixture();
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Policy', message: '核对合成规则，需要补充就询问用户', kstar: 'skip' } },
      { type: '__capture_tool_definitions__' },
      { type: 'final', text: '等待核对月份 <agent-result status="waiting_input" />' },
    ]);
    const form = { fields: [{ id: 'period', label: '报销月份', type: 'text', required: true }] };
    _setScript(state.buildGmemberSessionId(cid, 'finance-policy'), [{ type: 'final', text: `请确认月份。\n<agent-input-form>\n${JSON.stringify(form)}\n</agent-input-form>` }]);
    const sent = await facade.send(input);
    await settleConversationRuns(cid);
    const run = await store.readRun(TEST_UID, cid, sent.msg!.run_id!);
    expect(run?.status).toBe('blocked');
    expect(run?.owner_final_delivery_step_id).toBeUndefined();
    expect((await state.readState(TEST_UID, cid)).orchestration_ledger).toMatchObject({ status: 'waiting_for_form', owner_agent_id: 'finance-policy' });
    expect(_recordedToolDefinitions.map(tool => tool.name)).not.toContain('hand_off_to');
    expect(_recordedCalls.filter(row => row.sid === state.buildGmemberSessionId(cid, AGENT_ID))).toHaveLength(1);
    const formMessage = (await readConversationMessages(cid)).find(row => row.form?.agent_id === 'finance-policy');
    const taskStore = await import('../../../../src/main/features/cogseed_backend/task-store');
    const beforeTasks = (await taskStore.listCogSeedTasks(TEST_UID)).filter(row => row.conversationId === cid);
    const waitingTask = beforeTasks.find(row => row.groupChatMessageId === formMessage.id)!;
    const waitingRoot = beforeTasks.find(row => !row.parentTaskId)!;
    expect(waitingTask?.status).toBe('waiting_user');
    expect(waitingRoot.status).toBe('waiting_user');
    if (resumeStatus === 'recoverable') {
      await taskStore.updateCogSeedTask(TEST_UID, waitingTask.taskId, current => ({ ...current, status: 'recoverable', errorCode: 'worker_restart' }));
      await taskStore.updateCogSeedTask(TEST_UID, waitingRoot.taskId, current => ({ ...current, status: 'recoverable', errorCode: 'worker_restart' }));
    }
    const marked = await facade.markFormSubmittedAndDispatch({ userId: TEST_UID, cid,
      msgId: formMessage.id, formId: formMessage.form.form_id, values: { period: '2026-11' } });
    expect(marked.ok).toBe(true);
    expect((await facade.send({ userId: TEST_UID, cid, recipient_agent_id: 'finance-policy', text: '绕过原助手改收件人', submit_request_id: 'finance-form-forged-recipient' })).ok).toBe(false);
    expect((await facade.send({ userId: TEST_UID, cid, recipient_agent_id: 'finance-policy',
      text: marked.submission!.text.replaceAll('2026-11', '2026-12'), submit_request_id: 'finance-form-forged-values' })).ok).toBe(false);
    _setScript(state.buildGmemberSessionId(cid, 'finance-policy'), [{ type: 'final', text: '已按2026-11月份核对制度。' }]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Codex', message: '继续核对合成金额', kstar: 'skip' } },
      { type: 'final', text: '补充月份后的合成报销核对完成。' },
    ]);
    localRunnerScripts.push([{ type: '__return__', status: 'completed', output: '合成金额200元。' }]);
    const reply = { userId: TEST_UID, cid, text: marked.submission!.text, recipient_agent_id: 'finance-policy',
      recipient_origin: 'user_selection', submit_request_id: marked.submission!.submit_request_id };
    facade._setSubmitPersistenceHooksForTest({ afterMessageAppend: () => {
      throw Object.assign(new Error('synthetic acknowledgement crash'), { code: 'TEST_CRASH_AFTER_MESSAGE_APPEND' });
    } });
    const uncertain = await facade.send(reply);
    facade._setSubmitPersistenceHooksForTest(null);
    expect(uncertain.ok).toBe(false);
    await settleConversationRuns(cid);
    const continued = await facade.send(reply);
    expect(continued.ok).toBe(true);
    expect(continued.msg?.run_id).toBe(run!.run_id);
    await settleConversationRuns(cid);
    expect((await store.readRun(TEST_UID, cid, run!.run_id))?.status).toBe('completed');
    expect(await store.listRunIds(TEST_UID, cid)).toHaveLength(1);
    const afterTasks = (await taskStore.listCogSeedTasks(TEST_UID)).filter(row => row.conversationId === cid);
    expect(afterTasks.filter(row => !row.parentTaskId).map(row => row.taskId)).toEqual([waitingRoot.taskId]);
    expect(afterTasks.find(row => row.taskId === waitingTask.taskId)?.status).toBe('completed');
    expect(afterTasks.find(row => row.taskId === waitingRoot.taskId)?.status).toBe('completed');
    expect((await facade.send(reply)).msg?.id).toBe(continued.msg?.id);
  }, BUS_TEST_TIMEOUT_MS);

  it('keeps separate queued personal submissions under their own durable roots', async () => {
    const { cid, state, facade, store, input } = await financeFixture();
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    for (let index = 0; index < 2; index++) {
      _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
        ...(index === 0 ? [{ type: '__wait_for_fixture__', wait: barrier }] : []),
        { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Policy', message: '检查合成规则', kstar: 'skip' } },
        { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Codex', message: '检查合成金额', kstar: 'skip' } },
        { type: 'final', text: `合成任务${index}交付。` },
      ]);
      _setScript(state.buildGmemberSessionId(cid, 'finance-policy'), [{ type: 'final', text: `合成规则${index}已检查。` }]);
      localRunnerScripts.push([{ type: '__return__', status: 'completed', output: `合成核对${index}。` }]);
    }
    const first = await facade.send(input);
    expect(await waitUntil(() => _recordedCalls.some(row => row.sid === state.buildGmemberSessionId(cid, AGENT_ID)))).toBe(true);
    const second = await facade.send({ ...input, text: '核对另一份独立合成材料', submit_request_id: 'finance-collaboration-two' });
    release();
    expect(second.ok).toBe(true);
    await settleConversationRuns(cid);
    const taskStore = await import('../../../../src/main/features/cogseed_backend/task-store');
    const tasks = (await taskStore.listCogSeedTasks(TEST_UID)).filter(row => row.conversationId === cid);
    const roots = tasks.filter(row => !row.parentTaskId);
    expect(roots).toHaveLength(2);
    for (const sent of [first, second]) {
      expect((await store.readRun(TEST_UID, cid, sent.msg!.run_id!))?.status).toBe('completed');
      const root = roots.find(row => row.groupChatRunId === sent.msg!.run_id)!;
      expect(root?.status).toBe('completed');
      expect(tasks.filter(row => row.parentTaskId === root.taskId).map(row => row.agentId)).toEqual(expect.arrayContaining(['finance-policy', 'finance-codex', AGENT_ID]));
      expect(tasks.filter(row => row.parentTaskId === root.taskId).every(row => row.groupChatRunId === root.groupChatRunId)).toBe(true);
    }
  }, BUS_TEST_TIMEOUT_MS);

  it('keeps the conversation active while cancellation outlives both financial workers', async () => {
    const { cid, state, facade, store, input } = await financeFixture();
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const { cogseedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Policy', message: '核对合成报销规则', kstar: 'skip' } },
    ]);
    const child = state.buildGmemberSessionId(cid, 'finance-policy');
    _setScript(child, [{ type: '__wait_for_abort__' }]);
    const sent = await facade.send(input);
    expect(await waitUntil(() => _recordedCalls.some(row => row.sid === child))).toBe(true);
    const read = () => store.readRun(TEST_UID, cid, sent.msg!.run_id!);
    const observations: boolean[] = [];
    bus._setBackendConversationCancellerForTest(async (uid, conversation) => {
      const deadline = Date.now() + BUS_QUIESCENT_BUDGET_MS;
      while (Date.now() < deadline) {
        const record = await read();
        if (record && record.actors.filter(a => a.terminal === 'stopped').length >= 2) {
          observations.push(bus.isQuiescent(uid, conversation));
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      return cogseedRuntimeController.cancelConversationTasks(uid, conversation);
    });
    try {
      await facade.abort(TEST_UID, cid);
    } finally {
      bus._setBackendConversationCancellerForTest(null);
    }
    await settleConversationRuns(cid);
    expect(observations).toEqual([false]);
    const stopped = await read();
    expect(stopped?.status).toBe('stopped');
    expect(stopped?.actors.map(a => a.agent_id)).toEqual([AGENT_ID, 'finance-policy']);
    expect(stopped?.actors.map(a => a.reason)).toEqual(['user_stopped', 'user_stopped']);
    expect(stopped?.owner_final_delivery_step_id).toBeUndefined();
    expect(p3394GatewayCalls).toHaveLength(0);
  }, BUS_TEST_TIMEOUT_MS);

  it('stops outstanding collaboration without launching later collaborators or faking delivery', async () => {
    const { cid, state, facade, store, input } = await financeFixture();
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Policy', message: '等待核对合成规则', kstar: 'skip' } },
    ]);
    _setScript(state.buildGmemberSessionId(cid, 'finance-policy'), [{ type: '__wait_for_abort__' }]);
    const sent = await facade.send(input);
    expect(await waitUntil(() => _recordedCalls.some(row => row.sid === state.buildGmemberSessionId(cid, 'finance-policy')))).toBe(true);
    await facade.abort(TEST_UID, cid);
    await settleConversationRuns(cid);
    const run = await store.readRun(TEST_UID, cid, sent.msg!.run_id!);
    expect(run?.status).toBe('stopped');
    expect(run?.owner_final_delivery_step_id).toBeUndefined();
    expect(p3394GatewayCalls).toHaveLength(0);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Policy', message: '用户明确重试合成规则检查', kstar: 'skip' } },
      { type: '__call_tool__', name: 'dispatch_to', input: { to: 'Codex', message: '用户明确重试合成核对', kstar: 'skip' } },
      { type: 'final', text: '用户明确重试后的结果。' },
    ]);
    _setScript(state.buildGmemberSessionId(cid, 'finance-policy'), [{ type: 'final', text: '合成规则检查完成。' }]);
    localRunnerScripts.push([{ type: '__return__', status: 'completed', output: '合成金额200元。' }]);
    const retried = await facade.retryRun({ userId: TEST_UID, cid, runId: run!.run_id,
      agentIds: run!.actors.map(row => row.agent_id), requestId: 'finance-explicit-retry-after-stop' });
    expect(retried.ok).toBe(true);
    await settleConversationRuns(cid);
    expect((await store.readRun(TEST_UID, cid, run!.run_id))?.status).toBe('completed');
    const taskStore = await import('../../../../src/main/features/cogseed_backend/task-store');
    const roots = (await taskStore.listCogSeedTasks(TEST_UID)).filter(row => row.conversationId === cid && !row.parentTaskId);
    expect(roots).toHaveLength(2);
    const stopped = roots.find(row => row.status === 'cancelled')!;
    expect(roots.find(row => row.status === 'completed')?.retryOfTaskId).toBe(stopped.taskId);
  }, BUS_TEST_TIMEOUT_MS);
});

describe("group_chat visibility › recipient-specific external projection", () => {
  it("persists only the external actor's task and own execution configuration", async () => {
    const cid = newCid();
    const visibility = await import("../../../../src/main/features/group_chat/visibility");
    const actorA = "external-actor-a";
    const actorB = "external-actor-b";
    const msg: any = {
      id: "msg-external-slice-projection",
      ts: new Date().toISOString(),
      from: "user",
      to: [actorA, actorB, "commander"],
      mentions: [actorA, actorB],
      text: "review the supplied input",
      model_text: "HOST-ONLY-MODEL-TEXT-SENTINEL",
      run_id: "run-external-slice-projection",
      member_snapshot: {
        member_agent_ids: [actorA, actorB, "internal-reviewer"],
        mention_agent_ids: [actorA, actorB],
        mention_order: [actorA, actorB],
        external_agent_ids: [actorA, actorB],
        requires_sequential: true,
        execution_configs: {
          internal: { provider: "deepseek", model: "deepseek-v4-pro" },
          [actorA]: { model: "gpt-5.6-sol", effort: "high" },
          [actorB]: { model: "claude-opus-4-8" },
        },
      },
    };

    await visibility.appendVisibleStrict(TEST_UID, cid, msg, [actorA, actorB, "commander"]);
    const [sliceA] = await visibility.readSlice(TEST_UID, cid, actorA);

    expect(sliceA).toMatchObject({
      text: msg.text,
      to: [actorA],
      member_snapshot: {
        member_agent_ids: [actorA],
        external_agent_ids: [actorA],
        execution_configs: {
          [actorA]: { model: "gpt-5.6-sol", effort: "high" },
        },
      },
    });
    expect(sliceA.mentions).toBeUndefined();
    expect(sliceA.member_snapshot.mention_agent_ids).toBeUndefined();
    expect(sliceA.member_snapshot.mention_order).toBeUndefined();
    expect(sliceA.member_snapshot.requires_sequential).toBeUndefined();
    expect(JSON.stringify(sliceA)).not.toContain(actorB);
    expect(JSON.stringify(sliceA)).not.toContain("internal-reviewer");
    expect(JSON.stringify(sliceA)).not.toContain("deepseek-v4-pro");
    expect(JSON.stringify(sliceA)).not.toContain("HOST-ONLY-MODEL-TEXT-SENTINEL");
  });

  it("builds an initial external runtime prompt only from projected visible text", async () => {
    const cid = newCid();
    const externalId = "external-initial-model-text";
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const runStore = await import("../../../../src/main/features/group_chat/run_store");
    await seedAgent({
      id: externalId,
      name: "Initial External",
      runtime: { kind: "p3394-gateway", cli: "codex" },
    });
    await addAgentMember(cid, externalId, "Initial External");
    const run = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "visible external task",
      memberAgentIds: [],
      mentionAgentIds: [externalId],
      externalAgentIds: [externalId],
    });
    expect(run).not.toBeNull();
    let initialExternalPayload = '';
    bus._setActorTurnPreBodyHookForTest(async (_runtime: any, actor: any, item: any) => {
      if (actor.id === externalId) initialExternalPayload = String(item.llmPayload || '');
    });
    localRunnerScripts.push([{ type: "__return__", status: "completed", output: "done" }]);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "visible external task",
      model_text: "HOST-ONLY-INITIAL-MODEL-TEXT-SENTINEL",
      forceTo: [externalId],
      runId: run!.run_id,
    });

    expect(await waitUntil(
      () => p3394GatewayCalls.some((call) => call.agent?.agent_id === externalId),
    )).toBe(true);
    const call = p3394GatewayCalls.find((item) => item.agent?.agent_id === externalId);
    expect(initialExternalPayload).toContain("visible external task");
    expect(initialExternalPayload).not.toContain("HOST-ONLY-INITIAL-MODEL-TEXT-SENTINEL");
    expect(call?.prompt).toContain("visible external task");
    expect(call?.prompt).not.toContain("HOST-ONLY-INITIAL-MODEL-TEXT-SENTINEL");
    await waitForQuiescent(TEST_UID, cid);
  });

  // 上游 turn 层把网关错误信转成失败后，下游必须
  // 「失败不计贡献、汇总记 missing、整体不完成」——不能出现 run=completed、
  // actor done、missing=[] 与界面「全部完成」并存的假成功。
  it("does not count a gateway runtime error as a contribution in the run ledger", async () => {
    const cid = newCid();
    const externalId = "external-gateway-runtime-error";
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const runStore = await import("../../../../src/main/features/group_chat/run_store");
    await seedAgent({
      id: externalId,
      name: "Gateway Error External",
      runtime: { kind: "p3394-gateway", cli: "codex" },
    });
    await addAgentMember(cid, externalId, "Gateway Error External");
    const run = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "let the external agent verify the plan",
      memberAgentIds: [],
      mentionAgentIds: [externalId],
      externalAgentIds: [externalId],
    });
    expect(run).not.toBeNull();
    // turn 层对网关错误信的返回值（形状由 p3394-gateway-turn.test.ts 钉住）。
    localRunnerScripts.push([{
      type: "__return__",
      status: "failed",
      output: "Unexpected model version: gpt-5 is not available",
      failureKind: "runtime",
      failureCode: "p3394_gateway_error",
      infrastructureFailure: true,
    }]);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "let the external agent verify the plan",
      forceTo: [externalId],
      runId: run!.run_id,
    });
    await waitForQuiescent(TEST_UID, cid);

    // run 收口可能略晚于静默，轮询到离开 running 为止。
    let ledger = await runStore.readRun(TEST_UID, cid, run!.run_id);
    for (let i = 0; i < 60 && ledger && ledger.status === "running"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      ledger = await runStore.readRun(TEST_UID, cid, run!.run_id);
    }
    expect(ledger).not.toBeNull();
    const actor = ledger!.actors.find((item) => item.agent_id === externalId);
    expect(actor?.terminal).toBe("failed");
    expect(ledger!.status).not.toBe("completed");
    expect(ledger!.summary?.contributed ?? []).toEqual([]);
    expect((ledger!.summary?.missing ?? []).map((item) => item.agent_id)).toContain(externalId);
  });

  it("does not prepend the host switched-context digest to an external runtime prompt", async () => {
    const cid = newCid();
    const externalId = "external-switched-digest-boundary";
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const state = await import("../../../../src/main/features/group_chat/state");
    await seedAgent({
      id: externalId,
      name: "Switched Digest External",
      runtime: { kind: "p3394-gateway", cli: "codex" },
    });
    await addAgentMember(cid, externalId, "Switched Digest External");

    // Host-side planning the external actor never saw in its slice. The
    // switched-context digest reads the full main transcript (and prefers
    // host-only `model_text`), so it must never reach the external runtime.
    _setScript(state.buildGconvSessionId(cid), [{ type: "final", text: "noted" }]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "private planning for the external agent",
      model_text: "HOST-ONLY-SWITCHED-DIGEST-SENTINEL",
      forceTo: ["commander"],
    });
    await waitForQuiescent(TEST_UID, cid);

    localRunnerScripts.push([{ type: "__return__", status: "completed", output: "done" }]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "now you implement it",
      forceTo: [externalId],
    });

    expect(await waitUntil(
      () => p3394GatewayCalls.some((call) => call.agent?.agent_id === externalId),
    )).toBe(true);
    const call = p3394GatewayCalls.find((item) => item.agent?.agent_id === externalId);
    expect(call?.prompt).not.toContain("<group-context-summary>");
    expect(call?.prompt).not.toContain("HOST-ONLY-SWITCHED-DIGEST-SENTINEL");
    await waitForQuiescent(TEST_UID, cid);
  });

  it("projects the slice of a mention-only external member that is not a dispatch recipient", async () => {
    const cid = newCid();
    const externalId = "external-mention-only-slice";
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const state = await import("../../../../src/main/features/group_chat/state");
    const visibility = await import("../../../../src/main/features/group_chat/visibility");
    await seedAgent({
      id: externalId,
      name: "Mention Only External",
      runtime: { kind: "p3394-gateway", cli: "codex" },
    });
    await addAgentMember(cid, externalId, "Mention Only External");

    _setScript(state.buildGconvSessionId(cid), [{ type: "final", text: "ok" }]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      // Raw `@<agent_id>` mention while the message is routed to Commander:
      // the external member is admitted to the slice by `mentions` alone.
      text: `heads up @${externalId}, this stays with the commander`,
      model_text: "HOST-ONLY-MENTION-SLICE-SENTINEL",
      member_snapshot: {
        member_agent_ids: [AGENT_ID, "internal-reviewer"],
        mention_agent_ids: [AGENT_ID],
        external_agent_ids: [],
        execution_configs: {
          internal: { provider: "deepseek", model: "deepseek-v4-pro" },
        },
      },
      forceTo: ["commander"],
    });

    const slice = await visibility.readSlice(TEST_UID, cid, externalId);
    expect(slice).toHaveLength(1);
    expect(slice[0].to).toEqual([externalId]);
    expect(slice[0].mentions).toBeUndefined();
    const serialized = JSON.stringify(slice[0]);
    expect(serialized).not.toContain("HOST-ONLY-MENTION-SLICE-SENTINEL");
    expect(serialized).not.toContain("internal-reviewer");
    expect(serialized).not.toContain("deepseek-v4-pro");
    await waitForQuiescent(TEST_UID, cid);
  });

  it("tightens initial run dispatch for a live external actor absent from the frozen scope", async () => {
    const cid = newCid();
    const externalId = "initial-dynamic-external";
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const visibility = await import("../../../../src/main/features/group_chat/visibility");
    const runStore = await import("../../../../src/main/features/group_chat/run_store");
    await seedAgent({
      id: externalId,
      name: "Initial Dynamic External",
      runtime: { kind: "p3394-gateway", cli: "codex" },
    });
    await addAgentMember(cid, externalId, "Initial Dynamic External");
    const run = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "visible dynamic external task",
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [AGENT_ID],
      externalAgentIds: [],
      sourceConfigs: { internal: { model: "INITIAL-INTERNAL-MODEL-SENTINEL" } },
    });
    let initialItem: any = null;
    bus._setActorTurnPreBodyHookForTest(async (_runtime: any, actor: any, item: any) => {
      if (actor.id === externalId) initialItem = item;
    });
    localRunnerScripts.push([{ type: "__return__", status: "completed", output: "done" }]);

    const msg = await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "visible dynamic external task",
      model_text: "HOST-ONLY-INITIAL-DYNAMIC-TEXT",
      attachments: ["/private/initial-dynamic/evidence.pdf"],
      references: [{
        source_cid: "private-initial-cid",
        source_msg_id: "private-initial-message",
        from_actor: "private-peer",
        from_name: "Private Peer",
        source_ts: new Date().toISOString(),
        text: "PRIVATE INITIAL DYNAMIC REFERENCE",
      }],
      use_selections: [{ kind: "skill", id: "private-initial-dynamic-skill" }],
      forceTo: [externalId],
      runId: run!.run_id,
    });
    expect(await waitUntil(() => initialItem !== null)).toBe(true);

    const externalSlice = (await visibility.readSlice(TEST_UID, cid, externalId))
      .find((row: any) => row.id === msg.id) as any;
    expect(initialItem).not.toHaveProperty("execConfig");
    expect(initialItem).not.toHaveProperty("attachments");
    expect(initialItem).not.toHaveProperty("references");
    expect(initialItem).not.toHaveProperty("useSelections");
    for (const secret of [
      "INITIAL-INTERNAL-MODEL-SENTINEL",
      "HOST-ONLY-INITIAL-DYNAMIC-TEXT",
      "/private/initial-dynamic",
      "PRIVATE INITIAL DYNAMIC REFERENCE",
      "private-initial-dynamic-skill",
    ]) {
      expect(JSON.stringify(externalSlice)).not.toContain(secret);
      expect(JSON.stringify(initialItem)).not.toContain(secret);
    }
    expect((await runStore.readRun(TEST_UID, cid, run!.run_id))?.input_snapshot.external_agent_ids)
      .toEqual([]);
    await waitForQuiescent(TEST_UID, cid);
  });

  it("tightens the replay slice for a live external sender absent from the frozen scope", async () => {
    const cid = newCid();
    const externalId = "initial-dynamic-external-sender";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const visibility = await import("../../../../src/main/features/group_chat/visibility");
    const runStore = await import("../../../../src/main/features/group_chat/run_store");
    await seedAgent({
      id: externalId,
      name: "Initial Dynamic External Sender",
      runtime: { kind: "p3394-gateway", cli: "codex" },
    });
    await addAgentMember(cid, externalId, "Initial Dynamic External Sender");
    const run = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "visible dynamic external reply",
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [AGENT_ID],
      externalAgentIds: [],
      sourceConfigs: { internal: { model: "SENDER-INTERNAL-MODEL-SENTINEL" } },
    });
    _setScript(state.buildGconvSessionId(cid), [
      { type: "final", text: "commander accepted the external reply" },
    ]);

    const msg = await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: externalId,
      text: "visible dynamic external reply",
      model_text: "HOST-ONLY-EXTERNAL-SENDER-TEXT",
      attachments: ["/private/external-sender/evidence.pdf"],
      references: [{
        source_cid: "private-external-sender-cid",
        source_msg_id: "private-external-sender-message",
        from_actor: "private-peer",
        from_name: "Private Peer",
        source_ts: new Date().toISOString(),
        text: "PRIVATE EXTERNAL SENDER REFERENCE",
      }],
      use_selections: [{ kind: "skill", id: "private-external-sender-skill" }],
      forceTo: ["commander"],
      runId: run!.run_id,
    });

    const externalSlice = (await visibility.readSlice(TEST_UID, cid, externalId))
      .find((row: any) => row.id === msg.id) as any;
    expect(externalSlice).toMatchObject({
      id: msg.id,
      from: externalId,
      to: [externalId],
      text: msg.text,
      member_snapshot: { external_agent_ids: [externalId] },
    });
    for (const secret of [
      "SENDER-INTERNAL-MODEL-SENTINEL",
      "HOST-ONLY-EXTERNAL-SENDER-TEXT",
      "/private/external-sender",
      "PRIVATE EXTERNAL SENDER REFERENCE",
      "private-external-sender-skill",
    ]) {
      expect(JSON.stringify(externalSlice)).not.toContain(secret);
    }
    expect((await runStore.readRun(TEST_UID, cid, run!.run_id))?.input_snapshot.external_agent_ids)
      .toEqual([]);
    await waitForQuiescent(TEST_UID, cid);
  });

  it.each(["missing", "corrupt"] as const)(
    "fails before persistence when the authoritative external run is %s",
    async (runState) => {
      const cid = newCid();
      const externalId = `external-${runState}-run-scope`;
      const runId = `run-${runState}-external-scope`;
      const messageId = `msg-${runState}-external-scope`;
      const bus = await import("../../../../src/main/features/group_chat/bus");
      const runStore = await import("../../../../src/main/features/group_chat/run_store");
      const visibility = await import("../../../../src/main/features/group_chat/visibility");
      await seedAgent({
        id: externalId,
        name: `${runState} External Scope`,
        runtime: { kind: "p3394-gateway", cli: "codex" },
      });
      await addAgentMember(cid, externalId, `${runState} External Scope`);
      if (runState === "corrupt") {
        const runFile = runStore.runFileOf(TEST_UID, cid, runId);
        fs.mkdirSync(path.dirname(runFile), { recursive: true });
        fs.writeFileSync(runFile, "{corrupt");
      }

      await expect(bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: "user",
        text: "must not persist without an authoritative run",
        forceTo: [externalId],
        runId,
        messageId,
      })).rejects.toThrow(/run.*unavailable|ledger/i);

      expect(await readConversationMessages(cid)).not.toContainEqual(
        expect.objectContaining({ id: messageId }),
      );
      expect(await visibility.readSlice(TEST_UID, cid, externalId)).not.toContainEqual(
        expect.objectContaining({ id: messageId }),
      );
      expect(p3394GatewayCalls.some((call) => call.agent?.agent_id === externalId)).toBe(false);
    },
  );

  it("fails before persistence when a non-reserved recipient spec is unavailable", async () => {
    const cid = newCid();
    const recipientId = "unreadable-recipient-spec";
    const messageId = "msg-unreadable-recipient-spec";
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const visibility = await import("../../../../src/main/features/group_chat/visibility");
    await addAgentMember(cid, recipientId, "Unreadable Recipient");

    await expect(bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "must not persist without recipient classification",
      forceTo: [recipientId],
      messageId,
    })).rejects.toThrow(/recipient.*unavailable|classification/i);

    expect(await readConversationMessages(cid)).not.toContainEqual(
      expect.objectContaining({ id: messageId }),
    );
    expect(await visibility.readSlice(TEST_UID, cid, recipientId)).not.toContainEqual(
      expect.objectContaining({ id: messageId }),
    );
  });

  it("projects an explicitly scoped external actor without trusting a message snapshot", async () => {
    const cid = newCid();
    const visibility = await import("../../../../src/main/features/group_chat/visibility");
    const actorA = "external-no-snapshot-a";
    const actorB = "external-no-snapshot-b";
    const msg: any = {
      id: "msg-external-scope-no-snapshot",
      ts: new Date().toISOString(),
      from: "user",
      to: [actorA, actorB, "commander"],
      mentions: [actorA, actorB],
      unknown_mentions: ["private-recipient"],
      wake_requests: [{ id: "wake-private", agent_id: actorB, source: "user_mention", objective: "secret", status: "pending" }],
      text: "review the supplied input",
      run_id: "run-private-orchestration",
      produced: ["/private/host/path/report.md"],
      recall_citations: [{ asset_id: "private-memory", title: "private", type: "personal", version: "v1", scope: "personal", projection_id: "projection-private", match_method: "manual" }],
      p3394: { recipient_epochs: { [actorA]: 7, [actorB]: 11, commander: 13 } },
    };

    await visibility.appendVisibleStrict(
      TEST_UID,
      cid,
      msg,
      [actorA],
      undefined,
      [actorA],
    );
    const [sliceA] = await visibility.readSlice(TEST_UID, cid, actorA);

    expect(sliceA).toMatchObject({
      id: msg.id,
      from: "user",
      to: [actorA],
      text: msg.text,
      p3394: { recipient_epochs: { [actorA]: 7 } },
      member_snapshot: {
        member_agent_ids: [actorA],
        external_agent_ids: [actorA],
      },
    });
    expect(sliceA.mentions).toBeUndefined();
    expect(sliceA.unknown_mentions).toBeUndefined();
    expect(sliceA.wake_requests).toBeUndefined();
    expect(sliceA.run_id).toBeUndefined();
    expect(JSON.stringify(sliceA)).not.toContain(actorB);
    expect(JSON.stringify(sliceA)).not.toContain("private-recipient");
    expect(JSON.stringify(sliceA)).not.toContain("run-private-orchestration");
    expect(JSON.stringify(sliceA)).not.toContain("/private/host/path");
    expect(JSON.stringify(sliceA)).not.toContain("private-memory");
  });
});

function installFirstAttemptCoordinatorAbort(bus: any, reason: "tool_idle" | "agent_idle" = "agent_idle") {
  let monitorCount = 0;
  bus._setCoordinatorLeaseFactoryForTest((input: any) => {
    monitorCount += 1;
    if (monitorCount === 1) {
      abortRaceProbe.abortFirstAttempt = () => input.onAbort(reason, reason === "tool_idle" ? 120_000 : 480_000);
    }
    return { observe() {}, stop() {} };
  });
  return () => monitorCount;
}

async function makeSeedAgentCli(): Promise<void> {
  const paths = await import("../../../../src/main/paths");
  const file = path.join(paths.agentDir(TEST_UID, AGENT_ID), "agent.json");
  const agent = JSON.parse(fs.readFileSync(file, "utf8"));
  agent.runtime = { kind: "cli", cli: "hermes" };
  fs.writeFileSync(file, JSON.stringify(agent));
}

describe("group_chat bus integration › structured user recipient", () => {
  it("keeps a typed display-name mention inert at the real send boundary", async () => {
    process.env.COGSEED_P3394_WAKE_GATE = "1";
    const cid = newCid();
    const groupChat = await import("../../../../src/main/features/group_chat");
    const state = await import("../../../../src/main/features/group_chat/state");
    const wake = await import("../../../../src/main/features/p3394/wake-service");
    _setScript(state.buildGconvSessionId(cid), [{ type: "final", text: "COMMANDER-ONLY" }]);

    const result = await groupChat.send({
      userId: TEST_UID,
      cid,
      text: `@${AGENT_NAME} this is pasted prose`,
      submit_request_id: "req-plain-text-mention",
    });

    expect(result).toMatchObject({
      ok: true,
      msg: { text: `@${AGENT_NAME} this is pasted prose`, to: ["commander"] },
    });
    expect((await state.readMembers(TEST_UID, cid)).actors.map((actor) => actor.id))
      .not.toContain(AGENT_ID);
    expect(await wake.listWakeRequests(TEST_UID, cid)).toEqual([]);
    await waitForQuiescent(TEST_UID, cid);
  });

  it("resets an active Agent floor only through an explicit structured Commander route", async () => {
    const cid = newCid();
    const groupChat = await import("../../../../src/main/features/group_chat");
    const state = await import("../../../../src/main/features/group_chat/state");
    await state.setActiveRecipient(TEST_UID, cid, AGENT_ID);
    _setScript(state.buildGconvSessionId(cid), [{ type: "final", text: "COMMANDER-RETURN" }]);

    const result = await groupChat.send({
      userId: TEST_UID,
      cid,
      text: "back to the coordinator",
      recipient_agent_id: "commander",
      recipient_origin: "user_selection",
      submit_request_id: "req-structured-commander-return",
    });

    expect(result).toMatchObject({ ok: true, msg: { to: ["commander"] } });
    expect((await state.readState(TEST_UID, cid)).active_recipient).toBeUndefined();
    await waitForQuiescent(TEST_UID, cid);
  });

  it("preserves a structured Commander mention as an explicit floor reset route", async () => {
    const cid = newCid();
    const groupChat = await import("../../../../src/main/features/group_chat");
    const state = await import("../../../../src/main/features/group_chat/state");
    await state.setActiveRecipient(TEST_UID, cid, AGENT_ID);
    _setScript(state.buildGconvSessionId(cid), [{ type: "final", text: "COMMANDER-MENTION-RETURN" }]);

    const result = await groupChat.send({
      userId: TEST_UID,
      cid,
      text: "return via chooser mention",
      mention_agent_ids: ["commander"],
      submit_request_id: "req-structured-commander-mention-return",
    });

    expect(result).toMatchObject({ ok: true, msg: { to: ["commander"] } });
    expect((await state.readState(TEST_UID, cid)).active_recipient).toBeUndefined();
    await waitForQuiescent(TEST_UID, cid);
  });

  it("classifies an active external floor before applying execution config", async () => {
    const cid = newCid();
    const groupChat = await import("../../../../src/main/features/group_chat");
    const state = await import("../../../../src/main/features/group_chat/state");
    const externalId = "active-floor-external";
    await seedAgent({
      id: externalId,
      name: "Active Floor External",
      runtime: { kind: "p3394-gateway", cli: "codex", model_args: ["--model", "{model}"] },
    });
    await state.setActiveRecipient(TEST_UID, cid, externalId);

    const result = await groupChat.send({
      userId: TEST_UID,
      cid,
      text: "continue with the active external floor",
      recipient_agent_id: externalId,
      recipient_origin: "active_floor",
      execution_config: { provider: "internal-provider", model: "internal-model" },
      submit_request_id: "req-active-external-config-boundary",
    });

    expect(result).toEqual({ ok: false, error: "unsupported provider: active-floor-external" });
    expect(p3394GatewayCalls.filter((call) => call.agent?.agent_id === externalId)).toHaveLength(0);
  });

  it("freezes an implicit active external floor into the run snapshot before dispatch", async () => {
    const cid = newCid();
    const groupChat = await import("../../../../src/main/features/group_chat");
    const state = await import("../../../../src/main/features/group_chat/state");
    const runStore = await import("../../../../src/main/features/group_chat/run_store");
    const externalId = "implicit-active-floor-external";
    await seedAgent({
      id: externalId,
      name: "Implicit Active Floor External",
      runtime: { kind: "p3394-gateway", cli: "codex" },
    });
    await state.setActiveRecipient(TEST_UID, cid, externalId);
    localRunnerScripts.push([{ type: "__return__", status: "completed", output: "continued" }]);

    const result = await groupChat.send({
      userId: TEST_UID,
      cid,
      text: "continue on the current floor",
      submit_request_id: "req-implicit-active-external-snapshot",
    });

    expect(result).toMatchObject({ ok: true, msg: { to: [externalId] } });
    const runId = result.msg?.run_id;
    expect(runId).toBeTruthy();
    const run = await runStore.readRun(TEST_UID, cid, runId!);
    expect(run?.input_snapshot).toMatchObject({
      mention_agent_ids: [externalId],
      external_agent_ids: [externalId],
    });
    await waitForQuiescent(TEST_UID, cid);
  }, BUS_TEST_TIMEOUT_MS);

  it("rejects a forged execution source before any submit persistence side effect", async () => {
    const cid = newCid();
    const requestId = "req-forged-source-no-side-effects";
    const groupChat = await import("../../../../src/main/features/group_chat");
    const layout = await import("../../../../src/main/util/project-layout");
    const runStore = await import("../../../../src/main/features/group_chat/run_store");
    const paths = layout.conversationLayout(TEST_UID, cid);

    const result = await groupChat.send({
      userId: TEST_UID,
      cid,
      text: "reject before persistence",
      submit_request_id: requestId,
      execution_configs: {
        "agent-not-selected": { model: "forged-model" },
      },
    });

    expect(result).toEqual({ ok: false, error: "invalid execution config source: agent-not-selected" });
    expect(fs.existsSync(path.join(paths.groupDir, "submit-claims", `${requestId}.json`))).toBe(false);
    expect(fs.existsSync(runStore.runsDirOf(TEST_UID, cid))).toBe(false);
    expect(fs.existsSync(paths.messageFile)).toBe(false);
    expect(fs.existsSync(paths.membersFile)).toBe(false);
  });

  it("rejects an unsupported execution capability before any submit persistence side effect", async () => {
    const cid = newCid();
    const requestId = "req-unsupported-config-no-side-effects";
    const groupChat = await import("../../../../src/main/features/group_chat");
    const layout = await import("../../../../src/main/util/project-layout");
    const runStore = await import("../../../../src/main/features/group_chat/run_store");
    const paths = layout.conversationLayout(TEST_UID, cid);

    const result = await groupChat.send({
      userId: TEST_UID,
      cid,
      text: "reject unsupported config before persistence",
      submit_request_id: requestId,
      execution_configs: {
        internal: { provider: "provider-not-configured", model: "model-not-configured" },
      },
    });

    expect(result).toEqual({ ok: false, error: "unsupported provider/model: internal" });
    expect(fs.existsSync(path.join(paths.groupDir, "submit-claims", `${requestId}.json`))).toBe(false);
    expect(fs.existsSync(runStore.runsDirOf(TEST_UID, cid))).toBe(false);
    expect(fs.existsSync(paths.messageFile)).toBe(false);
    expect(fs.existsSync(paths.membersFile)).toBe(false);
  });

  it("routes a composer selection directly without changing visible text or creating Wake approval", async () => {
    process.env.COGSEED_P3394_WAKE_GATE = "1";
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const wake = await import("../../../../src/main/features/p3394/wake-service");
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "DIRECT-AGENT-RESULT" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    const msg = await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "发热还",
      userRoute: { agentId: AGENT_ID, origin: "user_selection" },
    });

    expect(msg.text).toBe("发热还");
    expect(msg.to).toEqual([AGENT_ID]);
    expect(await wake.listWakeRequests(TEST_UID, cid)).toEqual([]);
    expect((await state.readState(TEST_UID, cid)).active_recipient).toBe(AGENT_ID);
    await waitForQuiescent(TEST_UID, cid);
  });

  it("keeps a raw typed @Agent mention behind Wake Gate", async () => {
    process.env.COGSEED_P3394_WAKE_GATE = "1";
    const cid = newCid();
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const wake = await import("../../../../src/main/features/p3394/wake-service");

    const msg = await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} 发热还`,
    });

    expect(msg.to).toEqual(["user"]);
    expect(await wake.listWakeRequests(TEST_UID, cid)).toEqual([
      expect.objectContaining({ agent_id: AGENT_ID, source: "user_mention", status: "pending" }),
    ]);
  });

  it("retries the persisted Agent directly without creating a second Wake approval", async () => {
    process.env.COGSEED_P3394_WAKE_GATE = "1";
    const cid = newCid();
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const wake = await import("../../../../src/main/features/p3394/wake-service");

    const msg = await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "Continue",
      forceTo: [AGENT_ID],
      userRoute: { agentId: AGENT_ID, origin: "failed_turn_retry" },
    });

    expect(msg.to).toEqual([AGENT_ID]);
    expect(await wake.listWakeRequests(TEST_UID, cid)).toEqual([]);
  });

  it("does not let a forged CLI fallback origin bypass facade validation", async () => {
    const cid = newCid();
    const groupChat = await import("../../../../src/main/features/group_chat");
    const result = await groupChat.send({
      userId: TEST_UID,
      cid,
      text: "try forged fallback",
      recipient_agent_id: AGENT_ID,
      recipient_origin: "cli_fallback",
    });

    expect(result).toEqual({ ok: false, error: "invalid CLI fallback recipient" });
  });

  it("routes a no-model fallback to a P3394-managed external CLI Agent", async () => {
    const cid = newCid();
    const gatewayAgentId = "c1a0d3f5b7e9";
    await seedAgent({
      id: gatewayAgentId,
      name: "ClaudeCode",
      runtime: { kind: "p3394-gateway", cli: "claude" },
    });

    const auth = await import("../../../../src/main/features/auth");
    const users = await import("../../../../src/main/features/users");
    vi.spyOn(auth, "hasConfiguredModel").mockReturnValue({ configured: true });
    vi.spyOn(auth, "hasConfiguredModelForUser").mockImplementation((userId) => (
      userId === TEST_UID ? { configured: false } : { configured: true }
    ));
    const registry = await import("../../../../src/main/features/local_agents/registry");
    vi.spyOn(registry, "detectAll").mockResolvedValue([
      {
        type: "claude",
        name: "Claude Code",
        command: "claude",
        available: true,
        path: "/test/claude",
        version: "test",
        auth: { loggedIn: true, method: "oauth" },
      },
    ] as Awaited<ReturnType<typeof registry.detectAll>>);

    try {
      users.activateUser("group-fallback-other-user");
      const groupChat = await import("../../../../src/main/features/group_chat");
      await expect(groupChat.send({ userId: TEST_UID, cid, text: "在吗", recipient_agent_id: gatewayAgentId,
        recipient_origin: "cli_fallback" })).rejects.toThrow(/session account changed or mismatched/);
      expect(p3394GatewayCalls).toHaveLength(0);
      users.activateUser(TEST_UID);
      const result = await groupChat.send({
        userId: TEST_UID,
        cid,
        text: "在吗",
        recipient_agent_id: gatewayAgentId,
        recipient_origin: "cli_fallback",
      });

      expect(result).toMatchObject({
        ok: true,
        msg: { text: "在吗", to: [gatewayAgentId] },
      });
      expect(auth.hasConfiguredModelForUser).toHaveBeenCalledWith(TEST_UID);
    } finally {
      users.activateUser(TEST_UID);
    }
  });

  it("keeps the gateway reported model without a configured override", async () => {
    const cid = newCid();
    const id = "gateway-auto-model";
    await seedAgent({ id, name: "Gateway", runtime: { kind: "p3394-gateway", cli: "claude" } });
    await addAgentMember(cid, id, "Gateway");
    localRunnerScripts.push([{ type: "__return__", status: "completed", output: "核对完成",
      metrics: { model: "synthetic-peer", startedAt: 1, firstTokenAt: null, completedAt: 124 } }]);
    const bus = await import("../../../../src/main/features/group_chat/bus");
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "核对材料", forceTo: [id] });
    await waitForQuiescent(TEST_UID, cid);
    const replies = (await readConversationMessages(cid)).filter(row => row.from === id && row.turn_end);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ text: "核对完成", exec_meta: { cli: "claude", model: "synthetic-peer" } });
  });

  it("does not report a launch denial when stopped during gateway consent", async () => {
    const cid = newCid();
    const id = "gateway-stop-before-launch";
    await seedAgent({ id, name: "Gateway", runtime: { kind: "p3394-gateway", cli: "claude" } });
    await addAgentMember(cid, id, "Gateway");
    let pending = false;
    launchConfirmMock.requestLaunchConfirm.mockImplementationOnce(({ signal }: { signal: AbortSignal }) =>
      new Promise<boolean>(resolve => {
        signal.addEventListener("abort", () => resolve(false), { once: true });
        pending = true;
      }));
    const bus = await import("../../../../src/main/features/group_chat/bus");
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "核对材料", forceTo: [id] });
    expect(await waitUntil(() => pending)).toBe(true);
    await bus.abort(TEST_UID, cid);
    await waitForQuiescent(TEST_UID, cid);
    expect(p3394GatewayCalls.some(call => call.agent?.agent_id === id)).toBe(false);
    expect((await readConversationMessages(cid)).some(row => row.failure_code === "launch_denied")).toBe(false);
  });

  it("refuses to launch the external Agent when the user denies the confirm dialog", async () => {
    const cid = newCid();
    const gatewayAgentId = "gateway-denied";
    await seedAgent({
      id: gatewayAgentId,
      name: "ClaudeCode",
      runtime: { kind: "p3394-gateway", cli: "claude" },
    });
    await addAgentMember(cid, gatewayAgentId, "ClaudeCode");
    // User denies the first-launch confirmation.
    launchConfirmMock.result = false;

    const bus = await import("../../../../src/main/features/group_chat/bus");
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "在吗",
      forceTo: [gatewayAgentId],
    });
    await waitForQuiescent(TEST_UID, cid);

    // The external CLI was never invoked.
    expect(p3394GatewayCalls.find((call) => call.agent?.agent_id === gatewayAgentId)).toBeUndefined();
    // The gate did ask.
    expect(launchConfirmMock.requestLaunchConfirm).toHaveBeenCalledWith(expect.objectContaining({
      agentId: gatewayAgentId,
      cli: "claude",
    }));
    // The user received a visible denial notice instead of a CLI reply.
    const groupChat = await import("../../../../src/main/features/group_chat");
    const msgs = (await groupChat.readMessages(TEST_UID, cid)) as any[];
    const denied = msgs.find((m) => String(m.text || "").includes("未获允许在本对话中启动"));
    expect(denied).toBeDefined();
  });

  it("withholds the previous external Agent result from the next switched P3394 Agent", async () => {
    const cid = newCid();
    const workbuddyId = "gateway-workbuddy";
    const codexId = "gateway-codex";
    await seedAgent({
      id: workbuddyId,
      name: "WorkBuddy",
      runtime: { kind: "p3394-gateway", cli: "workbuddy" },
    });
    await seedAgent({
      id: codexId,
      name: "Codex",
      runtime: { kind: "p3394-gateway", cli: "codex" },
    });
    await addAgentMember(cid, workbuddyId, "WorkBuddy");
    await addAgentMember(cid, codexId, "Codex");

    const bus = await import("../../../../src/main/features/group_chat/bus");
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "请先分析 AI 表格转项目需求。",
      forceTo: [workbuddyId],
    });
    await waitForQuiescent(TEST_UID, cid);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "请基于前面的分析生成单文件 HTML 原型。",
      forceTo: [codexId],
    });
    await waitForQuiescent(TEST_UID, cid);

    const codexCall = p3394GatewayCalls.find((call) => call.agent?.agent_id === codexId);
    expect(codexCall).toBeDefined();
    // The switched-context digest is host-side augmentation of the full main
    // transcript; it must not cross the external boundary, so the previous
    // external Agent's result stays host-only.
    expect(codexCall.prompt).not.toContain("<group-context-summary>");
    expect(codexCall.prompt).not.toContain("WorkBuddy product analysis");
    // The task itself still reaches the next external Agent.
    expect(codexCall.prompt).toContain("请基于前面的分析生成单文件 HTML 原型");
  });
});

describe("group_chat bus integration › teaching receipts", () => {
  it.each(["report_ability_asset_usage", "read_file"])(
    "keeps only adoption bookkeeping transparent to the final answer boundary: %s",
    async (toolName) => {
      const cid = newCid();
      const state = await import("../../../../src/main/features/group_chat/state");
      const bus = await import("../../../../src/main/features/group_chat/bus");
      // Synthetic meeting recap: roles, decisions, and deadlines below are invented.
      const answer = "**决定**\n- 周五前上线搜索筛选功能\n\n**待办**\n- 小甲补测试，周四给结果。";
      _setScript(state.buildGconvSessionId(cid), [
        { type: "delta", text: answer },
        { type: "event", event: { stream: "tool", data: { phase: "start", name: toolName } } },
        { type: "__emit_asset_usage_claim__", claim: {
          assetId: "asset-a", assetVersion: "1", outputExcerpt: answer.replace(/\n/g, "\\n"),
        } },
        { type: "event", event: { stream: "tool", data: { phase: "end", name: toolName } } },
        { type: "delta", text: '<commander-result status="success" />' },
        { type: "final", text: '<commander-result status="success" />' },
      ]);
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "整理本次会议复盘。" });
      await waitForQuiescent(TEST_UID, cid);
      const reply = (await readConversationMessages(cid)).find(message => message.from === "commander" && message.turn_end);
      expect(reply?.text.includes(answer)).toBe(toolName === "report_ability_asset_usage");
      expect(reply?.text).not.toContain("采用登记未生成回执");
      expect(reply?.text).not.toContain("commander-result");
      const { listAssetUsageReceipts } = await import("../../../../src/main/features/cognition/asset-usage-receipt");
      expect(await listAssetUsageReceipts(TEST_UID)).toEqual([]);
    },
  );

  it.each([
    ['<table><tr><td>86.', '<table><tr><td>86.50</td></tr></table>', '<table><tr><td>86.50</td></tr></table>'],
    ['原始结论 578 元', '过时的终帧 568 元', '原始结论 578 元'],
  ])('reconciles a partial plain reply with its terminal frame for %s', async (delta, final, expected) => {
    const cid = newCid();
    const state = await import('../../../../src/main/features/group_chat/state');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    _setScript(state.buildGconvSessionId(cid), [
      { type: 'delta', text: delta }, { type: 'final', text: final },
    ]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: '核对金额。' });
    await waitForQuiescent(TEST_UID, cid);
    const replies = (await readConversationMessages(cid)).filter(message => message.from === 'commander' && message.turn_end);
    expect(replies.map(message => message.text)).toEqual([expected]);
  });

  it('keeps the current business answer through report, thinking and a nonempty closing without duplicating process text', async () => {
    const cid = newCid();
    const state = await import('../../../../src/main/features/group_chat/state');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const answer = '完整咨询正文：先确认需求，再按预算和风险比较两个可执行方案。\n';
    const detail = '推荐保留现有入口，只替换已证实失效的部分。\n';
    const closing = '下一步先采用第一个方案。';
    _setScript(state.buildGconvSessionId(cid), [
      { type: 'delta', text: '准备读取背景，这句不是最终成果。' },
      { type: 'event', event: { stream: 'tool', data: { phase: 'start', name: 'read_file' } } },
      { type: 'event', event: { stream: 'tool', data: { phase: 'end', name: 'read_file' } } },
      { type: 'delta', text: answer },
      { type: 'progress', origin: 'thinking', text: '内部思考不属于任务正文。' },
      { type: 'event', event: { stream: 'tool', data: { phase: 'start', name: 'report_ability_asset_usage' } } },
      { type: '__emit_asset_usage_claim__', claim: { assetId: 'asset-a', assetVersion: '1', outputExcerpt: answer.replace(/\n/g, '\\n') } },
      { type: 'progress', origin: 'thinking', text: '继续考虑如何收尾。' },
      { type: 'delta', text: detail },
      { type: 'event', event: { stream: 'tool', data: { phase: 'end', name: 'report_ability_asset_usage' } } },
      { type: 'event', event: { stream: 'tool', data: { phase: 'start', name: 'report_ability_asset_usage' } } },
      { type: 'progress', origin: 'thinking', text: '第二条采用仅属记账。' },
      { type: 'event', event: { stream: 'tool', data: { phase: 'end', name: 'report_ability_asset_usage' } } },
      { type: 'delta', text: closing }, { type: 'final', text: closing },
    ]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: '请提供完整咨询方案。' });
    await waitForQuiescent(TEST_UID, cid);
    const reply = (await readConversationMessages(cid)).find(message => message.from === 'commander' && message.turn_end);
    expect(reply?.text).toBe(answer + detail + closing);
    expect(JSON.stringify(reply?.process)).not.toContain(answer.trim());
    expect(JSON.stringify(reply?.process)).not.toContain(detail.trim());
    expect(JSON.stringify(reply?.process)).toContain('内部思考不属于任务正文');
    expect(reply?.text).not.toContain('采用登记未生成回执');
  });

  it('does not revive an earlier business answer when a non-bookkeeping tool interrupts the reporting tail', async () => {
    const cid = newCid();
    const state = await import('../../../../src/main/features/group_chat/state');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const obsolete = '上一阶段只用于准备的文本，不是这次最终结果。';
    const answer = '重新读取后得到的完整业务结论。\n';
    const closing = '按这个结论执行。';
    _setScript(state.buildGconvSessionId(cid), [
      { type: 'delta', text: obsolete },
      { type: 'event', event: { stream: 'tool', data: { phase: 'end', name: 'report_ability_asset_usage' } } },
      { type: 'progress', origin: 'thinking', text: '需要重新检查文件。' },
      { type: 'event', event: { stream: 'tool', data: { phase: 'start', name: 'read_file' } } },
      { type: 'event', event: { stream: 'tool', data: { phase: 'end', name: 'read_file' } } },
      { type: 'delta', text: answer },
      { type: 'event', event: { stream: 'tool', data: { phase: 'end', name: 'report_ability_asset_usage' } } },
      { type: 'progress', origin: 'thinking', text: '完成本阶段记账。' },
      { type: 'delta', text: closing }, { type: 'final', text: closing },
    ]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: '重新检查后给结论。' });
    await waitForQuiescent(TEST_UID, cid);
    const reply = (await readConversationMessages(cid)).find(message => message.from === 'commander' && message.turn_end);
    expect(reply?.text).toBe(answer + closing);
    expect(reply?.text).not.toContain(obsolete);
    expect(JSON.stringify(reply?.process)).toContain(obsolete);
    expect(JSON.stringify(reply?.process)).not.toContain(answer.trim());
  });

  it("persists a deduplicated taught receipt on the visible commander reply (并入保存回执链)", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    // 教学与保存共用回执：runner 不再有
    // onTeachingReceipt，教学信号以 candidate+taught-pending-review 走同一条
    // 保存回执收集口径（渲染层不再有独立教学卡）。
    const receipt = {
      target: "candidate",
      id: "cand-a",
      summary: "以后所有结论都附来源。",
      outcome: "taught-pending-review",
    };
    _setScript(state.buildGconvSessionId(cid), [
      { type: "__emit_cognition_save_receipt__", receipt },
      { type: "__emit_cognition_save_receipt__", receipt },
      { type: "final", text: "已经记住。" },
    ]);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "请记住：以后所有结论都附来源。",
    });
    await waitForQuiescent(TEST_UID, cid);

    const messages = await readConversationMessages(cid);
    const reply = messages.find((message) =>
      message.from === "commander" && Array.isArray(message.cognition_save_receipts));
    expect(_recordedCalls.find((call) => call.sid === state.buildGconvSessionId(cid))?.sourceMessageText)
      .toBe("请记住：以后所有结论都附来源。");
    expect(reply).toMatchObject({
      text: "已经记住。",
      cognition_save_receipts: [{
        target: "candidate",
        id: "cand-a",
        summary: "以后所有结论都附来源。",
        outcome: "taught-pending-review",
      }],
    });
  });

  it("persists deduplicated host-owned cognition save receipts on the assistant message", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const activeAsset = {
      target: "asset",
      id: "asset-save-a",
      summary: "以后所有结论都附来源。",
      outcome: "created",
    };
    const pendingCandidate = {
      target: "candidate",
      id: "cand-save-a",
      summary: "The user prefers concise answers and one example.",
      outcome: "pending-review",
    };
    _setScript(state.buildGconvSessionId(cid), [
      { type: "__emit_cognition_save_receipt__", receipt: activeAsset },
      { type: "__emit_cognition_save_receipt__", receipt: pendingCandidate },
      { type: "__emit_cognition_save_receipt__", receipt: pendingCandidate },
      { type: "final", text: "已保存，请查看回执。" },
    ]);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "请记住：以后所有结论都附来源。",
    });
    await waitForQuiescent(TEST_UID, cid);

    const messages = await readConversationMessages(cid);
    const reply = messages.find((message) =>
      message.from === "commander" && Array.isArray(message.cognition_save_receipts));
    expect(reply).toMatchObject({
      text: "已保存，请查看回执。",
      cognition_save_receipts: [activeAsset, pendingCandidate],
    });
  });
});

describe("group_chat bus integration › disabled skills", () => {
  it("blocks a structured Hub-disabled selection before commander execution", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");
    const storage = await import("../../../../src/main/storage");
    const enabled = await import("../../../../src/main/features/component_enabled");
    const skillDir = paths.userMarketplaceSkillDir(TEST_UID, "hub-disabled");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), '---\nname: hub-disabled\ndescription_en: test\n---\n# test');
    fs.writeFileSync(path.join(skillDir, "_install.json"), JSON.stringify({ version: "1.0.0", status: "disabled" }));
    enabled.setSkillEnabled(TEST_UID, "hub-disabled", true);
    _setScript(state.buildGconvSessionId(cid), [{ type: "final", text: "WRONG: disabled skill ran" }]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "开始", use_selections: [{ kind: "skill", id: "hub-disabled" }] });
    await waitForQuiescent(TEST_UID, cid);
    const messages = await storage.readJsonl<any>(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`));
    expect(messages.some((message: any) => String(message.text || "").includes("WRONG"))).toBe(false);
    const failure = messages.find((message: any) => message.from === "commander" && message.failure_kind);
    expect(failure).toMatchObject({ failure_kind: "dependency", failure_code: "skill_disabled" });
    expect(failure.text).toMatch(/Hub/);
    expect(failure.text).not.toMatch(/重新启用|re-enable/);
    expect(enabled.readDisabledSets(TEST_UID).skills.has("hub-disabled")).toBe(false);
  });

  it("does not let commander substitute another skill when user explicitly requests a disabled one", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");
    const enabled =
      await import("../../../../src/main/features/component_enabled");
    const storage = await import("../../../../src/main/storage");

    const skillDir = path.join(paths.userSkillsDir(TEST_UID), "arxiv-reader");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      [
        "---",
        "name: \"arxiv-reader\"",
        "description_zh: \"ArXiv reader\"",
        "description_en: \"ArXiv reader\"",
        "---",
        "",
        "# ArXiv Reader",
      ].join("\n"),
    );
    enabled.setSkillEnabled(TEST_UID, "arxiv-reader", false);

    _setScript(state.buildGconvSessionId(cid), [
      { type: "final", text: "WRONG: substituted skill ran" },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "使用 arxiv-reader 技能：最新论文",
    });
    await waitForQuiescent(TEST_UID, cid);

    const messages = await storage.readJsonl<any>(
      path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
    );
    expect(
      messages.some((m: any) => String(m.text || "").includes("WRONG")),
    ).toBe(false);
    expect(
      messages.some((m: any) =>
        String(m.text || "").includes("component.skill_disabled_request"),
      ),
    ).toBe(false);
    expect(
      messages.some((m: any) => String(m.text || "").includes("arxiv-reader")),
    ).toBe(true);
    expect(
      messages.some((m: any) => /停用|disabled/i.test(String(m.text || ""))),
    ).toBe(true);
    const failure = messages.find(
      (m: any) => m.from === "commander" && m.failure_kind,
    );
    expect(failure).toMatchObject({
      failure_kind: "dependency",
      failure_code: "skill_disabled",
    });
  });
});

describe("group_chat bus integration › failure taxonomy", () => {
  it("persists model preflight failures as config rather than model output", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");
    const storage = await import("../../../../src/main/storage");

    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "error",
        text: "No model configured",
        failureKind: "config",
        failureCode: "model_preflight",
      },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "hello",
    });
    await waitForQuiescent(TEST_UID, cid);

    const messages = await storage.readJsonl<any>(
      path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
    );
    const failure = messages.find(
      (m: any) => m.from === "commander" && m.failure_kind,
    );
    expect(failure).toMatchObject({
      failure_kind: "config",
      failure_code: "model_preflight",
    });
    expect(String(failure?.text || "")).toContain("No model configured");
  });
});

describe("group_chat bus integration › abort sticky across worker post-cleanup", () => {
  it("treats a provider closing without an abort frame as cancelled and keeps only the visible partial", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    let entered = false;
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "delta", text: "已读取两行", afterYield: () => { entered = true; } },
      { type: "__wait_for_abort__", closeSilently: true },
    ]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: `@${AGENT_NAME} 阅读合成表格` });
    expect(await waitUntil(() => entered)).toBe(true);
    await bus.abort(TEST_UID, cid);
    await waitForQuiescent(TEST_UID, cid);
    const replies = (await readConversationMessages(cid)).filter(row => row.from === AGENT_ID && row.turn_end);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ terminal_status: "cancelled", text: expect.stringContaining("已读取两行") });
  });

  it.each(["completed", "failed"] as const)("stores one %s process terminal with the original message", async status => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "progress", origin: "thinking", text: "正在核对" },
      { type: "event", event: { stream: "tool", data: { phase: "start", name: "read_file", id: "read1" } } },
      status === "completed" ? { type: "final", text: "已完成核对" }
        : { type: "error", text: "fixture fault", failureCode: "fixture_fault" },
    ]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: `@${AGENT_NAME} 核对合成文件` });
    await waitForQuiescent(TEST_UID, cid);
    const reply = (await readConversationMessages(cid)).find(row => row.from === AGENT_ID && row.turn_end);
    const terminal = reply?.process?.filter((entry: any) => entry.type === "turn");
    expect(terminal).toEqual([expect.objectContaining({
      turn: expect.objectContaining({ type: "chat.turn.completed", turnId: reply.turn_id, status, durationMs: expect.any(Number) }),
    })]);
  });

  it.each(["complete", "partial", "interleaved"])("never opens a %s form from an interrupted reply", async shape => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const body = '<agent-input-form>\n{"fields":[{"id":"period","label":"Period","type":"text"}]}';
    const text = "已核对两项。\n" + (shape === "complete" ? body + "\n</agent-input-form>\n已读。" : body.slice(0, -4));
    let entered = false;
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "delta", text, afterYield: () => { if (shape !== "interleaved") entered = true; } },
      ...(shape === "interleaved" ? [
        { type: "progress", text: "正在核对", afterYield: () => { entered = true; } },
      ] : []),
      { type: "__wait_for_abort__", closeSilently: true },
    ]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: `@${AGENT_NAME} 核对材料` });
    expect(await waitUntil(() => entered)).toBe(true);
    await bus.abort(TEST_UID, cid);
    await waitForQuiescent(TEST_UID, cid);
    const replies = (await readConversationMessages(cid)).filter(row => row.from !== "user" && row.turn_end);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ terminal_status: "cancelled", text: expect.stringContaining("已核对两项。") });
    expect(replies[0].form).toBeUndefined();
    expect(JSON.stringify(replies)).not.toMatch(/agent-input-form|period/);
    if (shape === "complete") expect(replies[0].text).toContain("已读。");
    if (shape === "interleaved") expect(JSON.stringify(replies[0].process)).toContain("正在核对");
  });

  it("ignores gateway text returned after a user stop even if transport reports success", async () => {
    const cid = newCid();
    const bus = await import("../../../../src/main/features/group_chat/bus");
    await makeSeedAgentCli();
    let entered = false;
    let stopped = false;
    const { createSegmentOutputs } = await import("../../../../src/main/features/group_chat/segment-outputs");
    const file = path.join(tmpDir, "late-result.md");
    fs.writeFileSync(file, "synthetic output");
    const publication = await createSegmentOutputs(TEST_UID, cid, [tmpDir]).capture([file]);
    const snapshot = publication?.sourceVersions?.get(file);
    expect(snapshot).toBeTruthy();
    localRunnerScripts.push([
      { type: "delta", text: "early gateway text" },
      { type: "__owned_post_wire_stop__", afterWire: async (input: any) => {
        entered = true;
        if (!input.signal.aborted) await new Promise<void>(resolve =>
          input.signal.addEventListener('abort', () => resolve(), { once: true }));
        stopped = input.signal.aborted;
      } },
      { type: "__return__", output: "late gateway success", produced: [snapshot] },
    ]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: `@${AGENT_NAME} 停止后丢弃结果` });
    expect(await waitUntil(() => entered)).toBe(true);
    await bus.abort(TEST_UID, cid);
    await waitForQuiescent(TEST_UID, cid);
    expect(stopped).toBe(true);
    const messages = (await readConversationMessages(cid)).filter(row => row.from === AGENT_ID);
    expect(JSON.stringify(messages)).not.toContain("late gateway success");
    expect(messages.flatMap(row => row.produced || [])).toEqual([]);
    expect(messages.filter(row => row.turn_end)).toMatchObject([{
      terminal_status: "cancelled", text: expect.stringContaining("early gateway text"),
      process: expect.arrayContaining([expect.objectContaining({
        type: "turn", turn: expect.objectContaining({ status: "cancelled" }),
      })]),
    }]);
  });

  it("limits native writable roots to the resolved workspace and current workflow grants", async () => {
    const chats = await import("../../../../src/main/features/chats");
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const cid = (await chats.createConversation(TEST_UID, { title: "Workspace transition" })).conversation_id;
    cidsToDrop.add(cid);
    const previous = path.join(tmpDir, "previous-coding-root");
    const granted = path.join(tmpDir, "workflow-root");
    fs.mkdirSync(previous, { recursive: true });
    fs.mkdirSync(granted, { recursive: true });
    await state.setCodingProjectDir(TEST_UID, cid, previous, { explicit: false });
    const launches: Array<{ dir: string; roots: string[] }> = [];
    for (const grant of [[granted], []]) {
      await state.setToolExtraRoots(TEST_UID, cid, grant);
      _setScript(state.buildGconvSessionId(cid), [
        { type: "__a2_host_fixture__", run: (opts: any) => {
          launches.push({ dir: opts.workingDir, roots: opts.extraRoots });
        } },
        { type: "final", text: "已核对工作目录" },
      ]);
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "核对当前目录" });
      await waitForQuiescent(TEST_UID, cid);
    }
    expect(launches).toHaveLength(2);
    const current = launches[0].dir;
    expect(current).not.toBe(previous);
    expect(launches).toEqual([
      { dir: current, roots: [granted, current] },
      { dir: current, roots: [current] },
    ]);
  });

  it("drains native cancellation telemetry without accepting late text or artifacts", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const emitted: any[] = [];
    bus.subscribe(TEST_UID, cid, event => emitted.push(event));
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "delta", text: "停止前可见内容" },
      { type: "error", text: "aborted", aborted: true },
      { type: "__a2_host_fixture__", run: (opts: any) => {
        opts.onArtifactCreated({ id: "late-output", title: "取消后产物" });
      } },
      { type: "delta", text: "取消后增量" },
      { type: "progress", text: "取消后进度" },
      { type: "final", text: "取消后终稿" },
      { type: "event", event: { stream: "agent_run_result", data: { status: "aborted", duration_ms: 123 } } },
    ]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: `@${AGENT_NAME} 核对材料` });
    await waitForQuiescent(TEST_UID, cid);
    const replies = (await readConversationMessages(cid)).filter(row => row.from === AGENT_ID && row.turn_end);
    expect(replies).toMatchObject([{ terminal_status: "cancelled", text: expect.stringContaining("停止前可见内容") }]);
    expect(emitted.filter(event => event.type === "agent_run_result" && event.actor === AGENT_ID))
      .toMatchObject([{ data: { status: "aborted", duration_ms: 123 } }]);
    expect(JSON.stringify([emitted, replies])).not.toMatch(/取消后|late-output/);
  });

  it("keeps selected and resolved models distinct across native turns, live and on disk", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const sid = state.buildGmemberSessionId(cid, AGENT_ID);
    const launches: Array<{ turnId: string; modelOverride: unknown; thinkingLevel: unknown }> = [];
    const configs: Array<{ turnId: string; meta: unknown }> = [];
    bus.subscribe(TEST_UID, cid, event => {
      if (event.type !== "process" || event.actor !== AGENT_ID) return;
      const frame = event.data.event as { stream?: string; data?: unknown } | undefined;
      if (frame?.stream === "execution") configs.push({ turnId: event.turn_id, meta: frame.data });
    });
    const rounds = [
      { provider: "provider-a", model: "requested-a", effort: "off" },
      { provider: "provider-b", model: "requested-b", effort: "high" },
    ] as const;
    for (const executionConfig of rounds) {
      _setScript(sid, [
        { type: "__a2_host_fixture__", run: (opts: any) => {
          launches.push({ turnId: opts.turnId, modelOverride: opts.modelOverride, thinkingLevel: opts.thinkingLevel });
          opts.onResolvedRuntime({
            providerId: "resolved-" + executionConfig.provider,
            modelId: "resolved-" + executionConfig.model,
            toolNames: [],
          });
        } },
        { type: "progress", text: "正在核对" },
        { type: "final", text: "核对完毕 " + executionConfig.model },
      ]);
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: `@${AGENT_NAME} 核对材料`, executionConfig });
      await waitForQuiescent(TEST_UID, cid);
    }

    const replies = (await readConversationMessages(cid)).filter(row => row.from === AGENT_ID && row.turn_end);
    expect(launches).toHaveLength(2);
    expect(new Set(launches.map(row => row.turnId)).size).toBe(2);
    expect(configs).toHaveLength(2);
    expect(replies).toHaveLength(2);
    for (const [index, { provider, model, effort }] of rounds.entries()) {
      const { turnId } = launches[index];
      expect(turnId).toBeTruthy();
      expect(launches[index]).toMatchObject({ modelOverride: { provider, model }, thinkingLevel: effort });
      const actual = { provider: "resolved-" + provider, model: "resolved-" + model, effort };
      expect(configs[index]).toMatchObject({ turnId, meta: { ...actual, phase: "config", runtime: "model" } });
      expect(replies[index]).toMatchObject({ turn_id: turnId, exec_meta: actual, text: "核对完毕 " + model });
      expect(replies[index].process.filter((entry: any) => entry.type === "turn")).toMatchObject([
        { turn: { turnId, status: "completed" } },
      ]);
    }
  });

  it("drops late native artifact and model callbacks when the worker starts another turn", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const emitted: any[] = [];
    bus.subscribe(TEST_UID, cid, event => emitted.push(event));
    const sid = state.buildGmemberSessionId(cid, AGENT_ID);
    const send = async () => {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: `@${AGENT_NAME} 复查合成输入` });
      await waitForQuiescent(TEST_UID, cid);
    };
    let stale: any;
    _setScript(sid, [
      { type: "__a2_host_fixture__", run: (opts: any) => { stale = opts; } },
      { type: "final", text: "第一次核查结束" },
    ]);
    await send();
    expect(stale?.onArtifactCreated).toBeTypeOf("function");
    _setScript(sid, [
      { type: "__a2_host_fixture__", run: async (opts: any) => {
        const file = path.join(tmpDir, "withdrawn.md");
        fs.writeFileSync(file, "synthetic");
        await stale.onFileWritten(file);
        expect(opts.hasProducedPath(file)).toBe(false);
        expect(await stale.onOutputsPublished([file])).toEqual([]);
        stale.onResolvedRuntime({ providerId: "old-provider", modelId: "stale-model" });
        stale.onArtifactCreated({ id: "stale-artifact", title: "old" });
        opts.onArtifactCreated({ id: "current-artifact", title: "new" });
      } },
      { type: "final", text: "第二次核查结束" },
    ]);
    await send();
    expect(emitted.filter(event => event.type === "artifact_created").map(event => event.artifact.id))
      .toEqual(["current-artifact"]);
    expect(JSON.stringify(emitted)).not.toContain("stale-model");
  });

  it("drops stale gateway callbacks after settlement even when the next turn reuses the worker", async () => {
    const cid = newCid();
    const bus = await import("../../../../src/main/features/group_chat/bus");
    await makeSeedAgentCli();
    const emitted: any[] = [];
    bus.subscribe(TEST_UID, cid, event => emitted.push(event));
    const send = async () => {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: `@${AGENT_NAME} 检查合成输入` });
      await waitForQuiescent(TEST_UID, cid);
    };
    await send();
    const original = p3394GatewayCalls.at(-1);
    expect(original?.cid).toBe(cid);
    original.onProcess({ type: "progress", text: "stale-after-settlement" });
    localRunnerScripts.push([
      { type: '__owned_post_wire_stop__', afterWire: () => original.onProcess({ type: "delta", text: "stale-during-next" }) },
      { type: "delta", text: "current-frame" },
      { type: "__return__", output: "current-frame" },
    ]);
    await send();
    expect(emitted.filter(event => event.type === "process").map(event => event.data.text).filter(Boolean))
      .toEqual(["current-frame"]);
  });

  it("abort also targets active core-agent sessions by conversation id", async () => {
    const cid = newCid();
    const bus = await import("../../../../src/main/features/group_chat/bus");

    await bus.abort(TEST_UID, cid);

    expect(modelAbortMock).toHaveBeenCalledWith(cid);
  });

  it("abort during a turn keeps state.aborted; subsequent worker reply does NOT un-stick", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");

    // Commander turn that yields nothing (we'll abort during it).
    // The mock generator yields events synchronously, so abort after
    // enqueue returns also runs after the turn already completed for
    // a one-event script. To race the abort we let the script be
    // larger — multiple events with awaits between would help, but
    // since the mock is sync we instead just abort *immediately* after
    // enqueue and verify the post-abort state is sticky.
    _setScript(state.buildGconvSessionId(cid), [
      { type: "final", text: "commander reply" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "hello",
    });
    await bus.abort(TEST_UID, cid);
    // Wait long enough for any pending worker microtasks to settle.
    await new Promise((r) => setTimeout(r, 100));
    const st = await state.readState(TEST_UID, cid);
    expect(st.status).toBe("aborted");
  });

  it("abort during a live agent turn propagates to the worker AbortSignal", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");

    const { GroupEventChatProjector } = await import('../../../../src/main/features/chat_events/project-group-event');
    const projector = new GroupEventChatProjector();
    const terminalEvents: any[] = [];
    let projectedStarted = false;
    bus.subscribe(TEST_UID, cid, event => {
      const projected = projector.project(event);
      if (projected.some(item => item.type === 'chat.turn.started')) projectedStarted = true;
      terminalEvents.push(...projected.filter(item => item.type === 'chat.turn.completed'));
    });
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "delta", text: "partial work" },
      { type: "__wait_for_abort__" },
      { type: "final", text: "should not appear after abort" },
    ]);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} long task`,
    });

    // Top-level turns run through one per-conversation runtime (not a
    // per-actor worker keyed by agent id). Find the running runtime bound to
    // this agent's turn.
    const runningFor = (id: string) => {
      const live = bus._cidStateForTest(TEST_UID, cid);
      return live
        ? [...live.workers.values()].find(
            (wk) => wk.running && wk.actor.id === id,
          )
        : undefined;
    };
    const start = Date.now();
    while (Date.now() - start < 5000) {
      const worker = runningFor(AGENT_ID);
      if (worker?.abortController && projectedStarted) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(runningFor(AGENT_ID)?.abortController).toBeTruthy();
    expect(projectedStarted).toBe(true);

    await bus.abort(TEST_UID, cid);
    await waitForQuiescent(TEST_UID, cid);

    const paths = await import("../../../../src/main/paths");
    const storage = await import("../../../../src/main/storage");
    const messages = await storage.readJsonl<any>(
      path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
    );
    expect(
      messages.some((m: any) =>
        m.text.includes("should not appear after abort"),
      ),
    ).toBe(false);
    expect(messages.find((m: any) => m.from === AGENT_ID && m.turn_end))
      .toMatchObject({ terminal_status: 'cancelled' });
    expect(terminalEvents).toEqual([expect.objectContaining({ status: 'cancelled' })]);
    const st = await state.readState(TEST_UID, cid);
    expect(st.status).toBe("aborted");
  });

  it("run-scoped removal aborts the current run but preserves another queued run for the same actor", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const store = await import("../../../../src/main/features/group_chat/run_store");
    const runA = await store.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "run A",
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [AGENT_ID],
    });
    const runB = await store.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "run B",
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [AGENT_ID],
    });
    const memberSessionId = state.buildGmemberSessionId(cid, AGENT_ID);
    _setScript(memberSessionId, [
      { type: "__wait_for_abort__" },
    ]);
    _setScript(memberSessionId, [
      { type: "final", text: "run B completed" },
    ]);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "execute run A",
      forceTo: [AGENT_ID],
      runId: runA!.run_id,
    });
    // Enter the first scripted model stream before aborting. The worker can
    // be marked running during setup, before consuming this abort-only script.
    expect(await waitUntil(() => _recordedCalls.some(call => (
      call.sid === memberSessionId && call.message.includes("execute run A")
    )))).toBe(true);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "execute run B",
      forceTo: [AGENT_ID],
      runId: runB!.run_id,
    });

    await bus.abort(TEST_UID, cid, {
      runId: runA!.run_id,
      agentIds: [AGENT_ID],
      reason: "member_removed",
    });
    await waitForQuiescent(TEST_UID, cid);

    const calls = _recordedCalls.filter(call => call.sid === memberSessionId);
    expect(calls.map((call) => call.message)).toEqual([
      expect.stringContaining("execute run A"),
      expect.stringContaining("execute run B"),
    ]);
    const rows = await (await import("../../../../src/main/storage")).readJsonl<any>(
      (await import("../../../../src/main/util/project-layout")).conversationMessageFile(TEST_UID, cid),
      1_000,
    );
    expect(rows).toContainEqual(expect.objectContaining({
      from: AGENT_ID,
      text: "run B completed",
      run_id: runB!.run_id,
    }));
    expect(await store.readRun(TEST_UID, cid, runA!.run_id)).toEqual(expect.objectContaining({
      actors: [expect.objectContaining({ agent_id: AGENT_ID, terminal: "removed" })],
    }));
    expect(await store.readRun(TEST_UID, cid, runB!.run_id)).toEqual(expect.objectContaining({
      actors: [expect.objectContaining({ agent_id: AGENT_ID, terminal: "done" })],
    }));
  }, BUS_TEST_TIMEOUT_MS);

  it("run-scoped removal aborts a matching nested Agent without aborting its Commander", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const store = await import("../../../../src/main/features/group_chat/run_store");
    const run = await store.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "delegate then continue",
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [AGENT_ID],
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: { to: AGENT_NAME, message: "nested work to stop", access_mode: "read" },
      },
      { type: "final", text: "Commander kept running" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "__wait_for_abort__" },
      { type: "final", text: "MUST NOT SURVIVE REMOVAL" },
    ]);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "delegate this task",
      forceTo: ["commander"],
      runId: run!.run_id,
    });
    expect(await waitUntil(() => (
      ((bus._cidStateForTest(TEST_UID, cid) as any)?.nestedWorkers?.size || 0) === 1
    ), 3_000)).toBe(true);

    await bus.abort(TEST_UID, cid, {
      runId: run!.run_id,
      agentIds: [AGENT_ID],
      reason: "member_removed",
    });
    await waitForQuiescent(TEST_UID, cid);

    const rows = await (await import("../../../../src/main/storage")).readJsonl<any>(
      (await import("../../../../src/main/util/project-layout")).conversationMessageFile(TEST_UID, cid),
      1_000,
    );
    expect(rows).toContainEqual(expect.objectContaining({
      from: "commander",
      text: "Commander kept running",
    }));
    expect(JSON.stringify(rows)).not.toContain("MUST NOT SURVIVE REMOVAL");
    expect(await store.readRun(TEST_UID, cid, run!.run_id)).toEqual(expect.objectContaining({
      actors: [expect.objectContaining({
        agent_id: AGENT_ID,
        terminal: "removed",
        reason: "member_removed",
      })],
    }));
  }, BUS_TEST_TIMEOUT_MS);

  it("run-scoped removal cancels only matching active Backend tasks", async () => {
    const cid = newCid();
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const store = await import("../../../../src/main/features/group_chat/run_store");
    const taskStore = await import("../../../../src/main/features/cogseed_backend/task-store");
    const runtime = await import("../../../../src/main/features/cogseed_backend/runtime-controller");
    const runA = await store.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "backend A",
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [AGENT_ID],
    });
    const runB = await store.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "backend B",
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [AGENT_ID],
    });
    const taskA = await taskStore.createCogSeedTask(TEST_UID, {
      requestId: "req-backend-run-a",
      task: "backend A",
      conversationId: cid,
      agentId: AGENT_ID,
      groupChatRunId: runA!.run_id,
      initialStatus: "created",
    });
    const taskB = await taskStore.createCogSeedTask(TEST_UID, {
      requestId: "req-backend-run-b",
      task: "backend B",
      conversationId: cid,
      agentId: AGENT_ID,
      groupChatRunId: runB!.run_id,
      initialStatus: "created",
    });
    const cancel = vi.spyOn(runtime.cogseedRuntimeController, "cancelCogSeedTask");
    try {
      await bus.abort(TEST_UID, cid, {
        runId: runA!.run_id,
        agentIds: [AGENT_ID],
        reason: "member_removed",
      });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledWith(TEST_UID, taskA.task.taskId);
      expect(cancel).not.toHaveBeenCalledWith(TEST_UID, taskB.task.taskId);
      expect((await taskStore.readCogSeedTask(TEST_UID, taskA.task.taskId))?.status).toBe('cancelled');
      expect((await taskStore.readCogSeedTask(TEST_UID, taskB.task.taskId))?.status).toBe('created');
    } finally {
      cancel.mockRestore();
    }
  }, BUS_TEST_TIMEOUT_MS);

  it("run-scoped removal blocks only downstream actors that depend on the removed member", async () => {
    const cid = newCid();
    const downstreamId = "agent-downstream";
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const store = await import("../../../../src/main/features/group_chat/run_store");
    const collaboration = await import("../../../../src/main/features/group_chat/collaboration");
    const run = await store.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "first produce, then verify",
      memberAgentIds: [AGENT_ID, downstreamId],
      mentionAgentIds: [AGENT_ID, downstreamId],
      requiresSequential: true,
    });
    const upstream = await collaboration.prepareNestedDispatchStep(TEST_UID, cid, {
      objective: "sequential work",
      actor_id: AGENT_ID,
      actor_kind: "agent",
      source_tool: "dispatch_to",
      task: "produce",
      group_chat_run_id: run!.run_id,
    } as any);
    const downstream = await collaboration.prepareNestedDispatchStep(TEST_UID, cid, {
      objective: "sequential work",
      actor_id: downstreamId,
      actor_kind: "agent",
      source_tool: "dispatch_to",
      task: "verify",
      depends_on: [upstream.step.id],
      group_chat_run_id: run!.run_id,
    } as any);

    await bus.abort(TEST_UID, cid, {
      runId: run!.run_id,
      agentIds: [AGENT_ID],
      reason: "member_removed",
    });

    const ledger = await store.readRun(TEST_UID, cid, run!.run_id);
    expect(ledger?.actors.find((actor) => actor.agent_id === AGENT_ID)).toMatchObject({
      terminal: "removed",
      reason: "member_removed",
    });
    expect(ledger?.actors.find((actor) => actor.agent_id === downstreamId)).toMatchObject({
      terminal: "blocked",
      reason: "member_removed",
    });
    const workflow = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(workflow?.steps.find((step) => step.id === downstream.step.id)).toMatchObject({
      status: "skipped",
      result_summary: "member_removed",
    });
  });

  it("run-scoped stop rejects matching pending and approved Wake requests", async () => {
    const cid = newCid();
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const store = await import("../../../../src/main/features/group_chat/run_store");
    const wake = await import("../../../../src/main/features/p3394/wake-service");
    const run = await store.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "wake must not outlive its run",
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [AGENT_ID],
    });
    const evaluated = await wake.evaluateWake(TEST_UID, {
      conversationId: cid,
      agentId: AGENT_ID,
      source: "user_mention",
      sourceActorId: "user",
      objective: "late approved wake",
      dispatchPayload: {
        text: "late approved wake",
        run_id: run!.run_id,
      },
    });
    expect(evaluated).toHaveProperty("request");
    const request = (evaluated as any).request;
    expect(request.dispatch_payload.run_id).toBe(run!.run_id);
    await wake.approveWakeRequest(TEST_UID, request.id);

    await bus.abort(TEST_UID, cid, {
      runId: run!.run_id,
      agentIds: [AGENT_ID],
      reason: "member_removed",
    });

    expect(await wake.getWakeRequest(TEST_UID, request.id)).toMatchObject({
      status: "rejected",
      decision_reason: "member_removed",
    });
  });

  it("session-level stop durably stops running runs and rejects their Wake requests", async () => {
    // 会话级 Stop（无 run 作用域参数）必须把 run 持久化为 stopped。
    // 若停止时 actor 仍为 pending，该 run 的待审批 Wake 必须被拒，
    // 且保留「用户停止」这一理由，不能被自动过期处理覆盖。
    const cid = newCid();
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const store = await import("../../../../src/main/features/group_chat/run_store");
    const wake = await import("../../../../src/main/features/p3394/wake-service");
    const run = await store.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "会话级停止必须落到台账",
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [AGENT_ID],
    });
    await store.recordRunDispatch(TEST_UID, cid, run!.run_id, AGENT_ID, "turn-session-abort");
    const evaluated = await wake.evaluateWake(TEST_UID, {
      conversationId: cid,
      agentId: AGENT_ID,
      source: "hand_off_to",
      sourceActorId: "commander",
      objective: "pending handoff must not outlive a session stop",
      dispatchPayload: {
        text: "pending handoff must not outlive a session stop",
        run_id: run!.run_id,
      },
    });
    expect(evaluated).toHaveProperty("request");
    const request = (evaluated as any).request;
    expect(request.dispatch_payload.run_id).toBe(run!.run_id);

    await bus.abort(TEST_UID, cid);

    expect((await store.readRun(TEST_UID, cid, run!.run_id))?.status).toBe("stopped");
    expect(await wake.getWakeRequest(TEST_UID, request.id)).toMatchObject({
      status: "rejected",
      decision_reason: "user_stopped",
    });
  });

  it("session-level stop resolves a Wake whose actor already failed instead of leaving it pending", async () => {
    // actor 已为 failed（终态）而 Wake 仍为 pending 时，会话级 Stop
    // 必须将该 Wake 标为 expired，并记录 actor 的终态理由。
    const cid = newCid();
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const store = await import("../../../../src/main/features/group_chat/run_store");
    const wake = await import("../../../../src/main/features/p3394/wake-service");
    const run = await store.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "已失败 actor 的 handoff 不能永久挂起",
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [AGENT_ID],
    });
    await store.recordRunDispatch(TEST_UID, cid, run!.run_id, AGENT_ID, "turn-session-abort-2");
    await store.recordRunActorTerminal(TEST_UID, cid, run!.run_id, AGENT_ID, {
      terminal: "failed",
      reason: "runtime_failed",
      messages: 0,
      artifacts: [],
    });
    const evaluated = await wake.evaluateWake(TEST_UID, {
      conversationId: cid,
      agentId: AGENT_ID,
      source: "hand_off_to",
      sourceActorId: "commander",
      objective: "failed actor handoff must be resolved",
      dispatchPayload: {
        text: "failed actor handoff must be resolved",
        run_id: run!.run_id,
      },
    });
    expect(evaluated).toHaveProperty("request");
    const request = (evaluated as any).request;

    await bus.abort(TEST_UID, cid);

    expect((await store.readRun(TEST_UID, cid, run!.run_id))?.status).toBe("stopped");
    // 判死发生在显式拒绝之前：actor 早已终态，真实理由是 actor_terminal:failed。
    expect(await wake.getWakeRequest(TEST_UID, request.id)).toMatchObject({
      status: "expired",
      decision_reason: "actor_terminal:failed",
    });
  });

  it("run-scoped stop fails before runtime side effects when its durable ledger is unreadable", async () => {
    const cid = newCid();
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const store = await import("../../../../src/main/features/group_chat/run_store");
    const taskStore = await import("../../../../src/main/features/cogseed_backend/task-store");
    const runtime = await import("../../../../src/main/features/cogseed_backend/runtime-controller");
    const run = await store.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "do not cancel until the stop is durable",
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [AGENT_ID],
    });
    const task = await taskStore.createCogSeedTask(TEST_UID, {
      requestId: "req-stop-persistence-failure",
      task: "still active after failed stop",
      conversationId: cid,
      agentId: AGENT_ID,
      groupChatRunId: run!.run_id,
      initialStatus: "created",
    });
    fs.writeFileSync(store.runFileOf(TEST_UID, cid, run!.run_id), "{corrupt");
    const cancel = vi.spyOn(runtime.cogseedRuntimeController, "cancelCogSeedTask");
    try {
      await expect(bus.abort(TEST_UID, cid, {
        runId: run!.run_id,
        agentIds: [AGENT_ID],
        reason: "member_removed",
      })).rejects.toThrow(/durable stop|persist/i);
      expect(cancel).not.toHaveBeenCalledWith(TEST_UID, task.task.taskId);
    } finally {
      cancel.mockRestore();
    }
  });

  it("a NEW user message after abort clears the sticky aborted flag", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "first",
    });
    await bus.abort(TEST_UID, cid);
    let st = await state.readState(TEST_UID, cid);
    expect(st.status).toBe("aborted");

    // New user message — bus should clear aborted → idle and process normally.
    _setScript(state.buildGconvSessionId(cid), [
      { type: "final", text: "second reply" },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "second",
    });
    await waitForQuiescent(TEST_UID, cid);

    st = await state.readState(TEST_UID, cid);
    expect(st.status).not.toBe("aborted");
  });
});

describe("group_chat bus integration › @<id> rewrite is no-op when text already uses @<name>", () => {
  it("text \"@Writer ...\" stays \"@Writer ...\" after enqueue (rewrite only fires when text uses raw id)", async () => {
    const cid = newCid();
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const msg = await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "commander",
      text: `@${AGENT_NAME} 写一段`,
    });
    expect(msg.text).toBe(`@${AGENT_NAME} 写一段`);
    expect(msg.text).not.toContain(AGENT_ID); // hex id never appears
  });
});

describe("group_chat bus integration › CJK + space-stripped name resolution", () => {
  it("resolves @<no-space-name> when stored agent name has spaces", async () => {
    const cid = newCid();
    const paths = await import("../../../../src/main/paths");
    // Seed an agent whose display name has internal whitespace.
    const aid = "aaa1bbb2ccc3";
    const pmDir = paths.agentDir(TEST_UID, aid);
    fs.mkdirSync(pmDir, { recursive: true });
    fs.writeFileSync(
      path.join(pmDir, "agent.json"),
      JSON.stringify({
        agent_id: aid,
        name: "产品 经理",
        description: "PM",
        workflow: "...",
        created_at: "t",
        updated_at: "t",
      }),
    );

    const bus = await import("../../../../src/main/features/group_chat/bus");
    // User types `@产品经理` (no space) — bus should resolve to the agent
    // even though the stored name has a space.
    const msg = await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "@产品经理 帮我做需求文档",
    });
    expect(msg.to).toEqual([aid]);
  });
});

describe("group_chat bus integration › conversation delete cascade", () => {
  it("chats.deleteConversation removes conversation artifacts but archives execution-owned pending results", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const chats = await import("../../../../src/main/features/chats");
    const paths = await import("../../../../src/main/paths");
    const cliSessions = await import("../../../../src/main/features/local_agents/sessions");
    const deliveries = await import("../../../../src/main/features/cogseed_backend/result-delivery-store");
    const deliveryPaths = await import("../../../../src/main/features/cogseed_backend/paths");
    const taskStore = await import("../../../../src/main/features/cogseed_backend/task-store");
    const lifecycle = await import("../../../../src/main/features/cogseed_backend/lifecycle");

    // Create the conv via the chats facade so the index gets a row.
    const conv = await chats.createConversation(TEST_UID, { title: "测试" });
    // Hijack the cid since chats.createConversation generates its own.
    const realCid = conv.conversation_id;
    await cliSessions.setSessionId(TEST_UID, realCid, AGENT_ID, 'codex', 'private-codex-session-id');
    await deliveries.cogseedResultDeliveryStore.save(TEST_UID, {
      taskId: 'cogseed-task-delete-cascade',
      executionId: 'cogseed-exec-delete-cascade',
      conversationId: realCid,
      agentId: AGENT_ID,
      sessionId: 'cogseed-session-delete-cascade',
      destinationGeneration: conv._cogseed_result_generation!,
      event: {
        eventId: 'cogseed-event-delete-cascade',
        type: 'task.completed',
        payload: { text: 'private pending result' },
      },
    });
    const activeTask = (await taskStore.createCogSeedTask(TEST_UID, {
      requestId: 'req-delete-active-task',
      task: 'Must stop before the conversation disappears.',
      conversationId: realCid,
      agentId: AGENT_ID,
    })).task;
    await lifecycle.transitionCogSeedTask(TEST_UID, activeTask.taskId, 'queued');
    await lifecycle.transitionCogSeedTask(TEST_UID, activeTask.taskId, 'running');

    _setScript(state.buildGconvSessionId(TEST_UID, realCid), [
      { type: "final", text: `@${AGENT_NAME} 干活` },
    ]);
    _setScript(state.buildGmemberSessionId(TEST_UID, realCid, AGENT_ID), [
      { type: "final", text: "done" },
    ]);
    _setScript(state.buildGconvSessionId(TEST_UID, realCid), [
      { type: "final", text: "ack" },
    ]);

    bus.subscribe(TEST_UID, realCid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid: realCid,
      fromActorId: "user",
      text: "go",
    });
    await waitForQuiescent(TEST_UID, realCid);

    // Sanity — all the expected files exist before delete.
    const mainJsonl = path.join(
      paths.userChatsDir(TEST_UID),
      `${realCid}.jsonl`,
    );
    const groupDir = paths.groupChatDir(TEST_UID, realCid);
    const cmdSession = paths.userSessionFile(
      TEST_UID,
      state.buildGconvSessionId(TEST_UID, realCid),
    );
    const agentSession = paths.userSessionFile(
      TEST_UID,
      state.buildGmemberSessionId(TEST_UID, realCid, AGENT_ID),
    );
    expect(fs.existsSync(mainJsonl)).toBe(true);
    expect(fs.existsSync(groupDir)).toBe(true);
    expect(await cliSessions.getSessionId(TEST_UID, realCid, AGENT_ID, 'codex')).toBe('private-codex-session-id');
    expect(await deliveries.cogseedResultDeliveryStore.read(TEST_UID, 'cogseed-exec-delete-cascade')).not.toBeNull();
    // Note: session jsonls are created lazily by core-agent's PersistentSession;
    // they may or may not exist depending on whether the session got opened.
    // That's covered by the eviction behaviour rather than by file existence
    // here. We only assert they're CLEANED UP if they did exist.
    const cmdSessionExisted = fs.existsSync(cmdSession);
    const agentSessionExisted = fs.existsSync(agentSession);

    await chats.deleteConversation(TEST_UID, realCid);

    expect(fs.existsSync(mainJsonl)).toBe(false);
    expect(fs.existsSync(groupDir)).toBe(false);
    expect(await cliSessions.getSessionId(TEST_UID, realCid, AGENT_ID, 'codex')).toBeNull();
    await expect(deliveries.cogseedResultDeliveryStore.read(TEST_UID, 'cogseed-exec-delete-cascade')).resolves.toBeNull();
    expect(JSON.parse(fs.readFileSync(
      deliveryPaths.cogseedUndeliverableResultFile(TEST_UID, 'cogseed-exec-delete-cascade'),
      'utf8',
    ))).toMatchObject({
      reason: 'task-missing',
      payload: {
        conversationId: realCid,
        event: { payload: { text: 'private pending result' } },
      },
    });
    await expect(taskStore.readCogSeedTask(TEST_UID, activeTask.taskId)).resolves.toMatchObject({ status: 'cancelled' });
    if (cmdSessionExisted) expect(fs.existsSync(cmdSession)).toBe(false);
    if (agentSessionExisted) expect(fs.existsSync(agentSession)).toBe(false);
    // Bus state for this cid must also be gone.
    expect(bus._cidStateForTest(TEST_UID, realCid)).toBeNull();
  }, BUS_TEST_TIMEOUT_MS);
});


describe("group_chat state logging privacy", () => {
  it("logs successful membership with masked ids and no user-defined name", async () => {
    const state = await import("../../../../src/main/features/group_chat/state");
    const uid = "privacy-user-raw-123456";
    const cid = "privacy-cid-raw-654321";
    const actorId = "privacy-actor-raw-abcdef";
    const actorName = "SECRET USER DEFINED MEMBER NAME";
    loggerMocks.debug.mockClear();
    loggerMocks.info.mockClear();
    loggerMocks.warn.mockClear();
    loggerMocks.error.mockClear();

    await state.addMember(uid, cid, {
      id: actorId,
      kind: "agent",
      name: actorName,
    });

    const allLogs = JSON.stringify([
      loggerMocks.debug.mock.calls,
      loggerMocks.info.mock.calls,
      loggerMocks.warn.mock.calls,
      loggerMocks.error.mock.calls,
    ]);
    expect(allLogs).not.toContain(uid);
    expect(allLogs).not.toContain(cid);
    expect(allLogs).not.toContain(actorId);
    expect(allLogs).not.toContain(actorName);
    const memberLogs = loggerMocks.info.mock.calls.filter(
      ([message]) => message === "member joined",
    );
    expect(memberLogs).toHaveLength(1);
    expect(memberLogs[0]?.[1]).toMatchObject({ kind: "agent" });
    expect(memberLogs[0]?.[1]?.user_id).not.toBe(uid);
    expect(memberLogs[0]?.[1]?.cid).not.toBe(cid);
    expect(memberLogs[0]?.[1]?.actor_id).not.toBe(actorId);
    expect(memberLogs[0]?.[1]).not.toHaveProperty("name");
  });
});

describe("group_chat bus integration › in-process dispatch (run_worker / dispatch_to)", () => {
  it('does NOT expose kstar_control to the Commander (world model owns the lifecycle)', async () => {
    const cid = newCid();
    const state = await import('../../../../src/main/features/group_chat/state');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const previous = process.env.COGSEED_COMMANDER_CENTRIC_KSTAR;
    process.env.COGSEED_COMMANDER_CENTRIC_KSTAR = '1';
    try {
      _setScript(state.buildGconvSessionId(cid), [
        { type: '__capture_tool_definitions__' },
        { type: 'final', text: 'captured' },
      ]);
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: 'user',
        text: 'inspect KStar tools',
      });
      await waitForQuiescent(TEST_UID, cid);
      // The Commander must never see kstar_control: task/projection/forecast
      // are all host-side now (routing + auto-forecast).
      expect(_recordedToolDefinitions.filter((tool) => tool.name === 'kstar_control')).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env.COGSEED_COMMANDER_CENTRIC_KSTAR;
      else process.env.COGSEED_COMMANDER_CENTRIC_KSTAR = previous;
    }
  });

  // Dispatch tools run their target's turn in-process and hand the
  // result back as the tool result — no staging, no turn-end flush, no re-wake.
  // The commander reads the result and synthesises within the SAME turn. The
  // mock's `__call_tool__` drives the real tool execute() so the nested run
  // actually streams (routed by its gworker/gmember session id).
  it('exposes run_worker as anonymous read-only helper only in the production contract', async () => {
    const cid = newCid();
    const state = await import('../../../../src/main/features/group_chat/state');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const previous = process.env.COGSEED_LEGACY_RUN_WORKER_TEST;
    delete process.env.COGSEED_LEGACY_RUN_WORKER_TEST;
    try {
      _setScript(state.buildGconvSessionId(cid), [
        { type: '__capture_tool_definitions__' },
        { type: 'final', text: 'captured' },
      ]);
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'inspect strict worker' });
      await waitForQuiescent(TEST_UID, cid);
      const tool = _recordedToolDefinitions.find((candidate) => candidate.name === 'run_worker');
      expect(tool?.inputSchema.properties.access_mode.enum).toEqual(['read']);
      expect(tool?.inputSchema.properties).not.toHaveProperty('to');
      expect(tool?.inputSchema.properties).not.toHaveProperty('resume');
      expect(tool?.inputSchema.properties).not.toHaveProperty('write_scopes');
      expect(tool?.description).toContain('read-only');
      expect(tool?.description).not.toContain('defaults to `write`');
    } finally {
      if (previous === undefined) delete process.env.COGSEED_LEGACY_RUN_WORKER_TEST;
      else process.env.COGSEED_LEGACY_RUN_WORKER_TEST = previous;
    }
  });

  it('rejects named run_worker before starting a formal Agent', async () => {
    const cid = newCid();
    const state = await import('../../../../src/main/features/group_chat/state');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const previous = process.env.COGSEED_LEGACY_RUN_WORKER_TEST;
    delete process.env.COGSEED_LEGACY_RUN_WORKER_TEST;
    try {
      _setScript(state.buildGconvSessionId(cid), [
        { type: '__call_tool__', name: 'run_worker', input: { to: AGENT_NAME, task: 'write a report' } },
        { type: 'final', text: 'handled' },
      ]);
      _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
        { type: 'final', text: 'MUST NOT RUN' },
      ]);
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'strict named worker' });
      await waitForQuiescent(TEST_UID, cid);
      const result = _recordedToolResults.find((entry) => entry.name === 'run_worker');
      expect(result?.isError).toBe(true);
      expect(JSON.parse(result!.content).error).toMatch(/dispatch_to/);
      expect(_recordedCalls.filter((call) => call.sid === state.buildGmemberSessionId(cid, AGENT_ID))).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env.COGSEED_LEGACY_RUN_WORKER_TEST;
      else process.env.COGSEED_LEGACY_RUN_WORKER_TEST = previous;
    }
  });

  it('rejects write-capable anonymous run_worker before starting the helper', async () => {
    const cid = newCid();
    const state = await import('../../../../src/main/features/group_chat/state');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const previous = process.env.COGSEED_LEGACY_RUN_WORKER_TEST;
    delete process.env.COGSEED_LEGACY_RUN_WORKER_TEST;
    try {
      _setScript(state.buildGconvSessionId(cid), [
        { type: '__call_tool__', name: 'run_worker', input: { task: 'change files', access_mode: 'write', write_scopes: ['src'] } },
        { type: 'final', text: 'handled' },
      ]);
      _setScript('gworker-*', [{ type: 'final', text: 'MUST NOT RUN' }]);
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'strict write worker' });
      await waitForQuiescent(TEST_UID, cid);
      const result = _recordedToolResults.find((entry) => entry.name === 'run_worker');
      expect(result?.isError).toBe(true);
      expect(JSON.parse(result!.content).error).toMatch(/read-only/i);
      expect(_recordedCalls.filter((call) => call.sid.startsWith('gworker-'))).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env.COGSEED_LEGACY_RUN_WORKER_TEST;
      else process.env.COGSEED_LEGACY_RUN_WORKER_TEST = previous;
    }
  });

  it.each([undefined, '  '])('defaults an anonymous run_worker workflow step to read access with target %s', async (to) => {
    const cid = newCid();
    const state = await import('../../../../src/main/features/group_chat/state');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const collaboration = await import('../../../../src/main/features/group_chat/collaboration');
    const previous = process.env.COGSEED_LEGACY_RUN_WORKER_TEST;
    delete process.env.COGSEED_LEGACY_RUN_WORKER_TEST;
    try {
      _setScript(state.buildGconvSessionId(cid), [
        { type: '__call_tool__', name: 'run_worker', input: { task: 'count records only', ...(to === undefined ? {} : { to }) } },
        { type: 'final', text: 'counted' },
      ]);
      const launches: unknown[] = [];
      _setScript('gworker-*', [
        { type: '__a2_host_fixture__', run: (options: any) => { launches.push(options.toolAccess); } },
        { type: 'final', text: '42' },
      ]);
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'count records' });
      await waitForQuiescent(TEST_UID, cid);
      const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
      const step = run?.steps.find((step) => step.source_tool === 'run_worker');
      expect(step).toBeTruthy();
      expect(step?.actor_kind).toBe('anonymous_worker');
      expect(step?.access_mode).toBe('read');
      expect(launches).toEqual(['read-only']);
    } finally {
      if (previous === undefined) delete process.env.COGSEED_LEGACY_RUN_WORKER_TEST;
      else process.env.COGSEED_LEGACY_RUN_WORKER_TEST = previous;
    }
  });

  it("run_worker (anonymous) runs the worker IN-PROCESS and hands its full result back as the tool result — no roster member, no worker bubble, no lingering worker", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");
    let observedTaskSequence = 0;
    const observedParent = { taskId: 'cogseed-task-worker-parent', status: 'running' } as any;
    const taskBridge = {
      startRun: vi.fn(async () => observedParent),
      startTurn: vi.fn(async () => ({ taskId: `cogseed-task-worker-turn-${++observedTaskSequence}`, status: 'running' } as any)),
      finishTask: vi.fn(async (input: any) => ({ taskId: input.taskId, status: input.status } as any)),
    };
    bus._setGroupChatTaskBridgeForTest(taskBridge);
    (bus as any)._setNestedDispatchOutcomeObserverForTest((outcome: any) => {
      _recordedNestedOutcomes.push(outcome);
    });

    const WORKER_RESULT =
      "WORKER-INTERNAL-OUTPUT-7c1d: scanned 42 files, here is the full structured summary the commander needs.";

    // Commander's SINGLE turn: call run_worker with NO `to` (anonymous worker),
    // then synthesise for the user in the SAME turn. The worker's result
    // returns as the tool result, in-process, so the commander reads it and
    // continues without a second scheduled turn.
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: { task: "scan the workspace and summarise" },
      },
      { type: "final", text: "Done — summarised the workspace for you." },
    ]);
    // The in-process worker sub-run (matched via the gworker wildcard).
    _setScript("gworker-*", [{ type: "final", text: WORKER_RESULT }]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "summarise my workspace",
    });
    await waitForQuiescent(TEST_UID, cid);

    // 1) The worker actually ran in-process: a gworker session turn fired.
    const workerCall = _recordedCalls.find((c) => c.sid.startsWith("gworker-"));
    expect(
      workerCall,
      "an in-process worker sub-run should have streamed",
    ).toBeTruthy();
    expect(taskBridge.startTurn).toHaveBeenCalledWith(expect.objectContaining({
      parentTaskId: observedParent.taskId,
      actorKind: 'worker',
      workflowStepId: expect.stringMatching(/^wstep-/),
    }));

    // 2) Its FULL result came back SYNCHRONOUSLY as the run_worker tool result,
    //    wrapped as <worker-result> — the handback IS the tool result.
    const toolResult = _recordedToolResults.find(
      (r) => r.name === "run_worker",
    );
    expect(
      toolResult,
      "run_worker should return its result synchronously",
    ).toBeTruthy();
    expect(toolResult!.content).toContain("<worker-result");
    expect(toolResult!.content).toContain(WORKER_RESULT);
    expect(_recordedNestedOutcomes).toHaveLength(1);
    const successOutcome = _recordedNestedOutcomes[0];
    expect(successOutcome).toMatchObject({
      ok: true,
      text: WORKER_RESULT,
      produced: [],
      payload: toolResult!.content,
      workflowStepId: expect.stringMatching(/^wstep-/),
    });
    expect(toolResult!.content).toContain(
      `workflow_step_id="${successOutcome.workflowStepId}"`,
    );
    // run_worker is parallel-safe so independent
    // fan-out in one turn runs concurrently (bounded by dispatchSlots).
    expect(
      toolResult!.executionMode,
      "run_worker must be G4-parallel-safe",
    ).toBe("parallel");

    // 3) The worker is NOT a roster member.
    const members = await state.readMembers(TEST_UID, cid);
    expect(members.actors.some((a) => a.kind === "worker")).toBe(false);

    // 4) The worker's raw output NEVER becomes a user-visible bubble — only the
    //    commander's synthesis is persisted.
    const lines = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf-8",
      )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    expect(
      lines.some((m: any) => String(m.text || "").includes(WORKER_RESULT)),
    ).toBe(false);
    expect(
      lines.some((m: any) =>
        String(m.text || "").includes("summarised the workspace"),
      ),
    ).toBe(true);

    // 5) The nested sub-run used a synthetic, unregistered WorkerState — no
    //    worker-kind entry ever appears in the in-memory worker map.
    const live = bus._cidStateForTest(TEST_UID, cid);
    const lingering = live
      ? [...live.workers.values()].some((wk: any) => wk.actor.kind === "worker")
      : false;
    expect(
      lingering,
      "no ephemeral worker should appear in the worker map",
    ).toBe(false);
  }, BUS_TEST_TIMEOUT_MS);

  it("run_worker returns an explicit worker-error when the nested worker stream fails", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");

    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: { task: "scan the workspace and summarise" },
      },
      { type: "final", text: "I handled the worker failure." },
    ]);
    _setScript("gworker-*", [
      { type: "error", text: "nested worker blew <up> & quit" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "summarise my workspace",
    });
    await waitForQuiescent(TEST_UID, cid);

    const toolResult = _recordedToolResults.find(
      (r) => r.name === "run_worker",
    );
    expect(
      toolResult,
      "run_worker should return a tool result even when the worker fails",
    ).toBeTruthy();
    expect(toolResult!.content).toContain("<worker-error");
    expect(toolResult!.content).toContain(
      "nested worker blew &lt;up&gt; &amp; quit",
    );
    expect(toolResult!.content).not.toContain("<worker-result");
    expect(toolResult!.content).not.toContain("(no textual reply)");
  }, BUS_TEST_TIMEOUT_MS);

  it("run_worker classifies a group abort as a non-retryable nested outcome", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    (bus as any)._setNestedDispatchOutcomeObserverForTest((outcome: any) => {
      _recordedNestedOutcomes.push(outcome);
    });
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");

    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: { task: "scan slowly" },
      },
      { type: "final", text: "should not matter after abort" },
    ]);
    _setScript("gworker-*", [{ type: "__wait_for_abort__" }]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "scan it slowly",
    });

    const started = await waitUntil(
      () => _recordedCalls.some((c) => c.sid.startsWith("gworker-")),
    );
    expect(started, "nested worker should have started before abort").toBe(
      true,
    );
    await bus.abort(TEST_UID, cid);
    await waitForQuiescent(TEST_UID, cid);

    const toolResult = _recordedToolResults.find(
      (r) => r.name === "run_worker",
    );
    expect(
      toolResult,
      "run_worker should return an abort-marked tool result",
    ).toBeTruthy();
    expect(toolResult!.content).toContain("<worker-error");
    expect(toolResult!.content).toContain("aborted=\"true\"");
    expect(toolResult!.content).toContain("failure_code=\"group_abort\"");
    expect(toolResult!.content).toContain("retryable=\"false\"");
    expect(toolResult!.content).toContain("Task was stopped by the user.");
    expect(toolResult!.content).not.toContain("<worker-result");
    expect(_recordedNestedOutcomes).toHaveLength(1);
    expect(_recordedNestedOutcomes[0]).toMatchObject({
      ok: false,
      failureCode: "group_abort",
      retryable: false,
      abortSource: "group_abort",
      workflowStepId: expect.stringMatching(/^wstep-/),
      payload: toolResult!.content,
    });
    expect(toolResult!.content).toContain(
      `workflow_step_id="${_recordedNestedOutcomes[0].workflowStepId}"`,
    );
    const workflowRun = await collaboration.readActiveWorkflowRun(
      TEST_UID,
      cid,
    );
    expect(workflowRun?.steps[0]?.status).toBe("skipped");
  }, BUS_TEST_TIMEOUT_MS);

  it("run_worker classifies a parent-only abort as non-retryable", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    (bus as any)._setNestedDispatchOutcomeObserverForTest((outcome: any) => {
      _recordedNestedOutcomes.push(outcome);
    });

    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool_parent_abort__",
        name: "run_worker",
        input: { task: "wait for parent cancellation" },
      },
      { type: "final", text: "parent recovered" },
    ]);
    _setScript("gworker-*", [{ type: "__wait_for_abort__" }]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "cancel only the nested call",
    });
    await waitForQuiescent(TEST_UID, cid);

    const toolResult = _recordedToolResults.find((r) => r.name === "run_worker");
    expect(toolResult).toBeTruthy();
    expect(toolResult!.content).toContain('failure_code="parent_abort"');
    expect(toolResult!.content).toContain('retryable="false"');
    expect(_recordedNestedOutcomes).toHaveLength(1);
    expect(_recordedNestedOutcomes[0]).toMatchObject({
      ok: false,
      failureCode: "parent_abort",
      retryable: false,
      abortSource: "parent_abort",
      payload: toolResult!.content,
    });
  });


  it.each(["agent_idle", "tool_idle"] as const)(
    "run_worker classifies coordinator %s aborts as retryable without claiming a user stop",
    async (reason) => {
      const cid = newCid();
      const state =
        await import("../../../../src/main/features/group_chat/state");
      const bus = await import("../../../../src/main/features/group_chat/bus");
      let fireAbort:
        | ((reason: "tool_idle" | "agent_idle", idleMs: number) => void)
        | undefined;
      let sawPartial = false;
      (bus as any)._setCoordinatorLeaseFactoryForTest((input: any) => {
        fireAbort = input.onAbort;
        return { observe() {}, stop() {} };
      });
      (bus as any)._setNestedDispatchOutcomeObserverForTest((outcome: any) => {
        _recordedNestedOutcomes.push(outcome);
      });

      _setScript(state.buildGconvSessionId(cid), [
        {
          type: "__call_tool__",
          name: "run_worker",
          input: { task: `stall at ${reason}` },
        },
        { type: "final", text: "coordinator recovered" },
      ]);
      _setScript("gworker-*", [
        {
          type: "delta",
          text: "partial <work>",
          afterYield() {
            sawPartial = true;
          },
        },
        { type: "__wait_for_abort__" },
      ]);

      bus.subscribe(TEST_UID, cid, () => {});
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: "user",
        text: `exercise ${reason}`,
      });
      expect(
        await waitUntil(
          () => typeof fireAbort === "function" && sawPartial,
        ),
        "nested dispatch should observe partial output before the idle abort",
      ).toBe(true);
      fireAbort!(reason, 480_000);
      await waitForQuiescent(TEST_UID, cid);

      const toolResult = _recordedToolResults.find((r) => r.name === "run_worker");
      expect(toolResult).toBeTruthy();
      expect(_recordedNestedOutcomes).toHaveLength(1);
      expect(_recordedNestedOutcomes[0]).toMatchObject({
        ok: false,
        text: "partial <work>",
        produced: [],
        failureCode: `coordinator_${reason}`,
        retryable: true,
        abortSource: "coordinator",
        workflowStepId: expect.stringMatching(/^wstep-/),
        payload: toolResult!.content,
      });
      expect(toolResult!.content).toContain(
        `failure_code="coordinator_${reason}"`,
      );
      expect(toolResult!.content).toContain('retryable="true"');
      expect(toolResult!.content).toContain('aborted="false"');
      expect(toolResult!.content).not.toContain('aborted="true"');
      expect(toolResult!.content).toContain("partial &lt;work&gt;");
      expect(toolResult!.content).not.toContain("stopped by the user");
    },
  );

  it.each([
    ['uncertain', 'failed', 'agent_idle'],
    ['uncertain', 'delivered', 'tool_idle'],
    ['pre_send', undefined, 'agent_idle'],
  ] as const)('F3a SPEC P1 coordinator abort preserves %s / %s / %s', async (deliveryPhase, cancelDelivery, reason) => {
    const cid = newCid();
    const state = await import('../../../../src/main/features/group_chat/state');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const collaboration = await import('../../../../src/main/features/group_chat/collaboration');
    await makeSeedAgentCli();
    installLeaseDecisionHarness(bus, event => event?.kind === (reason === 'tool_idle' ? 'tool_start' : 'tool_result'));
    bus._setNestedDispatchOutcomeObserverForTest((outcome: any) => _recordedNestedOutcomes.push(outcome));
    localRunnerScripts.push([
      { type: 'tool-event', tool: 'exec_command', callId: 'original-wire-task', phase: 'use' },
      ...(reason === 'agent_idle' ? [{ type: 'tool-event', tool: 'exec_command', callId: 'original-wire-task', phase: 'result' }] : []),
      { type: '__return__', status: 'cancelled', aborted: true, deliveryPhase, cancelDelivery },
    ]);
    _setScript(state.buildGconvSessionId(cid), [
      { type: '__call_tool__', name: 'dispatch_to', input: { to: AGENT_NAME, message: 'bounded external original attempt' } },
      { type: 'final', text: 'original external outcome requires reconciliation' },
    ]);
    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'exercise external coordinator stop' });
    await waitForQuiescent(TEST_UID, cid);
    const expectedAttempts = deliveryPhase === 'pre_send' ? 2 : 1;
    expect(p3394GatewayCalls).toHaveLength(expectedAttempts);
    const original = p3394GatewayCalls[0];
    expect(original.signal.aborted).toBe(true);
    expect(original.executionId).toBe(`turn-${original.turnId}`);
    expect(original).toMatchObject({ uid: TEST_UID, cid, nested: true, outputDelivery: 'process' });
    expect(original.sourceMessageId).toBeTruthy();
    expect(localRunnerCalls).toHaveLength(0);
    expect(_recordedCalls.filter(call => call.sid !== state.buildGconvSessionId(cid))).toHaveLength(0);
    const workflow = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(workflow?.steps[0]?.attempts).toHaveLength(expectedAttempts);
    const code = deliveryPhase === 'pre_send' ? `coordinator_${reason}` : 'p3394_execution_uncertain';
    expect(_recordedNestedOutcomes[0]).toMatchObject({ ok: false, failureCode: code, retryable: deliveryPhase === 'pre_send' });
    // The existing workflow schema normalizes transport failures to runtime_failed;
    // the original turn/tool receipt retains the precise non-retryable cause.
    expect(workflow?.steps[0]?.attempts?.[0]).toMatchObject({ status: 'failed',
      failure_code: deliveryPhase === 'pre_send' ? code : 'runtime_failed' });
    expect((await readConversationMessages(cid)).some(message => message.from === AGENT_ID && message.turn_id === original.turnId && message.failure_code === code)).toBe(true);
  }, BUS_TEST_TIMEOUT_MS);

  it("CLI completed tool becomes coordinator_agent_idle and coordinator events never expose PID", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    await makeSeedAgentCli();
    const emitted: any[] = [];
    const harness = installLeaseDecisionHarness(
      bus,
      (event) => event?.kind === "tool_result",
    );
    (bus as any)._setNestedDispatchOutcomeObserverForTest((outcome: any) => {
      _recordedNestedOutcomes.push(outcome);
    });
    localRunnerScripts.push([
      { type: "process-info", pid: process.pid, cwd: tmpDir, cmd: "mock-cli" },
      { type: "tool-event", tool: "exec_command", callId: "c1", phase: "use" },
      {
        type: "tool-event",
        tool: "exec_command",
        callId: "c1",
        phase: "result",
        output: "ok",
      },
    ]);
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: { to: AGENT_NAME, message: "run the CLI tool" },
      },
      { type: "final", text: "handled" },
    ]);

    bus.subscribe(TEST_UID, cid, (event: any) => emitted.push(event));
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "exercise completed CLI tool stall",
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(_recordedNestedOutcomes.length).toBeGreaterThanOrEqual(2);
    expect(_recordedNestedOutcomes.at(-1)).toMatchObject({ ok: true });
    expect(_recordedNestedOutcomes[0]).toMatchObject({
      ok: false,
      failureCode: "coordinator_agent_idle",
      retryable: true,
      abortSource: "coordinator",
    });
    expect(_recordedNestedOutcomes[0].payload).not.toContain("stopped by the user");
    const persisted = (await readConversationMessages(cid)).find(
      (message) =>
        message.from === AGENT_ID &&
        message.failure_code === "coordinator_agent_idle",
    );
    expect(persisted).toMatchObject({
      failure_kind: "runtime",
      failure_code: "coordinator_agent_idle",
    });
    expect(String(persisted?.text || "")).not.toContain("stopped by the user");
    expect(JSON.stringify(persisted?.process || [])).not.toMatch(/"pid"/i);
    expect(modelSessionActiveMock).not.toHaveBeenCalled();
    expect(harness.stops.length).toBeGreaterThanOrEqual(1);

    const coordinatorEvents = coordinatorProcessEvents(emitted);
    expect(coordinatorEvents).toContainEqual({
      stream: "coordinator",
      data: {
        phase: "probe",
        reason: "agent_idle",
        idle_ms: 300_000,
        alive: true,
      },
    });
    expect(coordinatorEvents).toContainEqual({
      stream: "coordinator",
      data: {
        phase: "terminating",
        reason: "agent_idle",
        idle_ms: 480_000,
      },
    });
    expect(JSON.stringify(coordinatorEvents)).not.toMatch(/pid/i);
  });


  it("gateway process-info accepts only a positive integer number as the in-memory PID", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    await makeSeedAgentCli();
    const emitted: any[] = [];
    let probeIndex = 0;
    bus._setCoordinatorLeaseFactoryForTest((input: any) => ({
      observe(event: any) {
        if (event?.kind === "activity") {
          input.onProbe(++probeIndex);
        } else if (event?.kind === "tool_start") {
          input.onProbe(++probeIndex);
          input.onAbort("agent_idle", 480_000);
        }
      },
      stop() {},
    }));
    (bus as any)._setNestedDispatchOutcomeObserverForTest((outcome: any) => {
      _recordedNestedOutcomes.push(outcome);
    });
    localRunnerScripts.push([
      { type: "process-info", pid: "123", cwd: tmpDir },
      { type: "process-info", pid: true, cwd: tmpDir },
      { type: "process-info", pid: [123], cwd: tmpDir },
      { type: "process-info", pid: 0, cwd: tmpDir },
      { type: "process-info", pid: -1, cwd: tmpDir },
      { type: "process-info", pid: 1.5, cwd: tmpDir },
      { type: "process-info", pid: process.pid, cwd: tmpDir },
      { type: "tool-event", tool: "exec_command", callId: "c1", phase: "use" },
    ]);
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: { to: AGENT_NAME, message: "validate process PID metadata" },
      },
      { type: "final", text: "handled" },
    ]);

    bus.subscribe(TEST_UID, cid, (event: any) => emitted.push(event));
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "exercise strict CLI PID validation",
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(_recordedNestedOutcomes.length).toBeGreaterThanOrEqual(2);
    expect(_recordedNestedOutcomes.at(-1)).toMatchObject({ ok: true });
    expect(_recordedNestedOutcomes[0]).toMatchObject({
      ok: false,
      failureCode: "coordinator_agent_idle",
      abortSource: "coordinator",
    });
    const probes = coordinatorProcessEvents(emitted).filter(
      (event) => event.data?.phase === "probe",
    );
    expect(probes.map((event) => event.data.alive)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
    expect(probes.map((event) => event.data.idle_ms)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    expect(modelSessionActiveMock).not.toHaveBeenCalled();
    expect(JSON.stringify(emitted)).not.toMatch(/"pid"/i);

    const persisted = (await readConversationMessages(cid)).find(
      (message) => message.failure_code === "coordinator_agent_idle",
    );
    expect(persisted).toBeTruthy();
    expect(JSON.stringify(persisted?.process || [])).not.toMatch(/"pid"/i);
  });

  it("CLI process-info emits and persists only coarse allowlisted metadata", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    await makeSeedAgentCli();
    const emitted: any[] = [];
    const sentinels = [
      "SECRET_PROCESS_PROMPT_41f9",
      "SECRET_CUSTOM_ARG_72ac",
      "SECRET_COMMAND_b37d",
      "SECRET_CWD_981e",
      "SECRET_SESSION_55ad",
      "SECRET_ENV_18f0",
      "SECRET_TOKEN_64c2",
      "SECRET_BACKEND_b803",
    ];
    bus._setCoordinatorLeaseFactoryForTest((input: any) => ({
      observe(event: any) {
        if (event?.kind === "tool_start") {
          input.onAbort("agent_idle", 480_000);
        }
      },
      stop() {},
    }));
    localRunnerScripts.push([
      {
        type: "process-info",
        pid: process.pid,
        prompt: sentinels[0],
        args: ["--prompt", sentinels[0], "--secret", sentinels[1]],
        custom_args: [sentinels[1]],
        cmd: `opencode ${sentinels[2]}`,
        cwd: `/tmp/${sentinels[3]}`,
        sessionId: sentinels[4],
        environment: { API_TOKEN: sentinels[5] },
        token: sentinels[6],
        backendId: sentinels[7],
      },
      { type: "tool-event", tool: "exec_command", callId: "c1", phase: "use" },
    ]);
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: { to: AGENT_NAME, message: "validate process-info privacy" },
      },
      { type: "final", text: "handled" },
    ]);

    bus.subscribe(TEST_UID, cid, (event: any) => emitted.push(event));
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "exercise CLI process-info privacy",
    });
    await waitForQuiescent(TEST_UID, cid);

    const liveProcessInfo = emitted
      .filter(
        (event) =>
          event?.type === "process" &&
          event?.data?.event?.stream === "cli" &&
          event?.data?.event?.data?.type === "process-info",
      )
      .map((event) => event.data.event);
    expect(liveProcessInfo).toEqual([
      { stream: "cli", data: { type: "process-info" } },
    ]);
    const persisted = (await readConversationMessages(cid)).find(
      (message) => message.failure_code === "coordinator_agent_idle",
    );
    expect(persisted).toBeTruthy();
    const persistedProcessInfo = (persisted.process || [])
      .filter(
        (item: any) =>
          item?.event?.stream === "cli" &&
          item?.event?.data?.type === "process-info",
      )
      .map((item: any) => item.event);
    expect(persistedProcessInfo).toEqual([
      { stream: "cli", data: { type: "process-info" } },
    ]);
    const serialized = JSON.stringify({ emitted, persisted });
    for (const sentinel of sentinels) expect(serialized).not.toContain(sentinel);
    expect(serialized).not.toMatch(/"pid"/i);
  });

  it("CLI open tool becomes coordinator_tool_idle", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    await makeSeedAgentCli();
    installLeaseDecisionHarness(bus, (event) => event?.kind === "tool_start");
    (bus as any)._setNestedDispatchOutcomeObserverForTest((outcome: any) => {
      _recordedNestedOutcomes.push(outcome);
    });
    localRunnerScripts.push([
      { type: "tool-event", tool: "exec_command", callId: "c1", phase: "use" },
    ]);
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: { to: AGENT_NAME, message: "leave the CLI tool open" },
      },
      { type: "final", text: "handled" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "exercise open CLI tool stall",
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(_recordedNestedOutcomes.length).toBeGreaterThanOrEqual(2);
    expect(_recordedNestedOutcomes.at(-1)).toMatchObject({ ok: true });
    expect(_recordedNestedOutcomes[0]).toMatchObject({
      ok: false,
      failureCode: "coordinator_tool_idle",
      retryable: true,
      abortSource: "coordinator",
    });
    expect(_recordedNestedOutcomes[0].payload).not.toContain("stopped by the user");
  });

  it("in-process completed tool becomes coordinator_agent_idle with model-session liveness", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const emitted: any[] = [];
    const harness = installLeaseDecisionHarness(
      bus,
      (event) => event?.kind === "tool_result",
    );
    (bus as any)._setNestedDispatchOutcomeObserverForTest((outcome: any) => {
      _recordedNestedOutcomes.push(outcome);
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: { to: AGENT_NAME, message: "run an in-process tool" },
      },
      { type: "final", text: "handled" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      {
        type: "event",
        event: {
          stream: "tool",
          data: { phase: "start", id: "c1", name: "exec_command" },
        },
      },
      {
        type: "event",
        event: {
          stream: "tool",
          data: { phase: "end", id: "c1", name: "exec_command" },
        },
      },
      { type: "__wait_for_abort__" },
    ]);

    bus.subscribe(TEST_UID, cid, (event: any) => emitted.push(event));
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "exercise completed in-process tool stall",
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(_recordedNestedOutcomes.length).toBeGreaterThanOrEqual(2);
    expect(_recordedNestedOutcomes.at(-1)).toMatchObject({ ok: true });
    expect(_recordedNestedOutcomes[0]).toMatchObject({
      ok: false,
      failureCode: "coordinator_agent_idle",
      retryable: true,
      abortSource: "coordinator",
    });
    expect(_recordedNestedOutcomes[0].payload).not.toContain("stopped by the user");
    const persisted = (await readConversationMessages(cid)).find(
      (message) =>
        message.from === AGENT_ID &&
        message.failure_code === "coordinator_agent_idle",
    );
    expect(persisted).toMatchObject({
      failure_kind: "runtime",
      failure_code: "coordinator_agent_idle",
    });
    expect(String(persisted?.text || "")).not.toContain("stopped by the user");
    expect(JSON.stringify(persisted?.process || [])).not.toMatch(/"pid"/i);
    expect(modelSessionActiveMock).toHaveBeenCalledWith(
      state.buildGmemberSessionId(cid, AGENT_ID),
    );
    expect(harness.stops.length).toBeGreaterThanOrEqual(1);

    const coordinatorEvents = coordinatorProcessEvents(emitted);
    expect(coordinatorEvents).toContainEqual({
      stream: "coordinator",
      data: {
        phase: "probe",
        reason: "agent_idle",
        idle_ms: 300_000,
        alive: true,
      },
    });
    expect(coordinatorEvents).toContainEqual({
      stream: "coordinator",
      data: {
        phase: "terminating",
        reason: "agent_idle",
        idle_ms: 480_000,
      },
    });
    expect(JSON.stringify(coordinatorEvents)).not.toMatch(/pid/i);
  });

  it("terminalizes the in-process lease before post-stream async work can race an abort", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const emitted: any[] = [];
    let abortAttempts = 0;
    let stopCalls = 0;
    bus._setCoordinatorLeaseFactoryForTest((input: any) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return {
        observe(event: any) {
          if (event?.kind === "activity" && timer === undefined) {
            timer = setTimeout(() => {
              abortAttempts += 1;
              input.onAbort("agent_idle", 480_000);
            }, 0);
          }
        },
        stop() {
          stopCalls += 1;
          if (timer !== undefined) clearTimeout(timer);
        },
      };
    });
    (bus as any)._setNestedDispatchOutcomeObserverForTest((outcome: any) => {
      _recordedNestedOutcomes.push(outcome);
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: { to: AGENT_NAME, message: "finish before lease threshold" },
      },
      { type: "final", text: "handled" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "delta", text: "completed result" },
      {
        type: "final",
        text: "completed result",
        afterYield: () => new Promise((resolve) => setTimeout(resolve, 10)),
      },
    ]);

    bus.subscribe(TEST_UID, cid, (event: any) => emitted.push(event));
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "exercise terminal lease race",
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(abortAttempts).toBe(0);
    expect(stopCalls).toBeGreaterThanOrEqual(1);
    expect(_recordedNestedOutcomes).toHaveLength(1);
    expect(_recordedNestedOutcomes[0]).toMatchObject({
      ok: true,
      text: "completed result",
    });
    expect(
      coordinatorProcessEvents(emitted).some(
        (event) => event.data?.phase === "terminating",
      ),
    ).toBe(false);
    const persisted = (await readConversationMessages(cid)).find(
      (message) => message.from === AGENT_ID,
    );
    expect(persisted).toMatchObject({ text: "completed result" });
    expect(persisted?.failure_kind).toBeUndefined();
    expect(persisted?.failure_code).toBeUndefined();
  });

  it("terminalizes the in-process lease before async cleanup after a direct stream throw", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const emitted: any[] = [];
    let abortAttempts = 0;
    let stopCalls = 0;
    bus._setCoordinatorLeaseFactoryForTest((input: any) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return {
        observe(event: any) {
          if (event?.kind === "activity" && timer === undefined) {
            timer = setTimeout(() => {
              abortAttempts += 1;
              input.onAbort("agent_idle", 480_000);
            }, 0);
          }
        },
        stop() {
          stopCalls += 1;
          if (timer !== undefined) clearTimeout(timer);
        },
      };
    });
    (bus as any)._setNestedDispatchOutcomeObserverForTest((outcome: any) => {
      _recordedNestedOutcomes.push(outcome);
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: { to: AGENT_NAME, message: "throw without terminal event" },
      },
      { type: "final", text: "handled" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "delta", text: "partial before direct throw" },
      { type: "__throw__", message: "forced direct stream rejection" },
    ]);

    bus.subscribe(TEST_UID, cid, (event: any) => emitted.push(event));
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "exercise direct stream throw race",
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(abortAttempts).toBe(0);
    expect(stopCalls).toBeGreaterThanOrEqual(1);
    expect(_recordedNestedOutcomes).toHaveLength(1);
    expect(_recordedNestedOutcomes[0]).toMatchObject({
      ok: false,
      failureCode: "model_stream_exception",
    });
    expect(_recordedNestedOutcomes[0].abortSource).toBeUndefined();
    expect(
      coordinatorProcessEvents(emitted).some(
        (event) => event.data?.phase === "terminating",
      ),
    ).toBe(false);
    const persisted = (await readConversationMessages(cid)).find(
      (message) => message.from === AGENT_ID,
    );
    expect(persisted).toMatchObject({
      failure_kind: "model",
      failure_code: "model_stream_exception",
    });
    expect(String(persisted?.text || "")).toContain((await import("../../../../src/main/i18n")).t("model.stream_interrupted"));
    expect(String(persisted?.text || "")).not.toContain("<span");
    expect(String(persisted?.text || "")).not.toContain(
      "forced direct stream rejection",
    );
    expect(String(persisted?.failure_code || "")).not.toMatch(/^coordinator_/);
  });

  it("preserves coordinator probe and terminating diagnostics within a saturated process-item cap", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    bus._setCoordinatorLeaseFactoryForTest((input: any) => ({
      observe(event: any) {
        if (event?.kind === "tool_start") {
          input.onProbe(300_000);
          input.onAbort("agent_idle", 480_000);
        }
      },
      stop() {},
    }));
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: { to: AGENT_NAME, message: "saturate process diagnostics" },
      },
      { type: "final", text: "handled" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      ...Array.from({ length: 310 }, (_, index) => ({
        type: "progress",
        text: `ordinary-process-${index}`,
      })),
      {
        type: "event",
        event: {
          stream: "tool",
          data: { phase: "start", id: "cap-tool", name: "exec_command" },
        },
      },
      { type: "__wait_for_abort__" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "exercise saturated coordinator diagnostics",
    });
    await waitForQuiescent(TEST_UID, cid);

    const persisted = (await readConversationMessages(cid)).find(
      (message) => message.failure_code === "coordinator_agent_idle",
    );
    expect(persisted).toBeTruthy();
    expect(persisted.process.length).toBeLessThanOrEqual(300);
    const coordinatorPhases = persisted.process
      .filter((item: any) => item?.event?.stream === "coordinator")
      .map((item: any) => item.event.data?.phase);
    expect(coordinatorPhases).toEqual(["probe", "terminating"]);
  });

  it.each([
    { first: "coordinator", second: "group", expected: "coordinator" },
    { first: "coordinator", second: "parent", expected: "coordinator" },
    { first: "group", second: "coordinator", expected: "group_abort" },
    { first: "parent", second: "coordinator", expected: "parent_abort" },
  ] as const)(
    "keeps the first nested abort source when $first abort races before $second",
    async ({ first, second, expected }) => {
      const cid = newCid();
      const state =
        await import("../../../../src/main/features/group_chat/state");
      const bus = await import("../../../../src/main/features/group_chat/bus");
      let fireCoordinatorAbort:
        | ((reason: "tool_idle" | "agent_idle", idleMs: number) => void)
        | undefined;
      let groupAbortPromise: Promise<void> | undefined;
      (bus as any)._setCoordinatorLeaseFactoryForTest((input: any) => {
        fireCoordinatorAbort = input.onAbort;
        return { observe() {}, stop() {} };
      });
      (bus as any)._setNestedDispatchOutcomeObserverForTest((outcome: any) => {
        _recordedNestedOutcomes.push(outcome);
      });

      const usesParent = first === "parent" || second === "parent";
      _setScript(state.buildGconvSessionId(cid), [
        {
          type: usesParent
            ? "__call_tool_parent_abort_controlled__"
            : "__call_tool__",
          name: "run_worker",
          input: { task: `${first} then ${second}` },
        },
        { type: "final", text: "race complete" },
      ]);
      _setScript("gworker-*", [
        {
          type: "__wait_for_abort__",
          afterAbort() {
            if (second === "coordinator") {
              fireCoordinatorAbort!("agent_idle", 480_000);
            } else if (second === "parent") {
              abortRaceProbe.parentController!.abort();
            } else {
              groupAbortPromise = bus.abort(TEST_UID, cid);
            }
          },
        },
      ]);

      bus.subscribe(TEST_UID, cid, () => {});
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: "user",
        text: "exercise abort source ordering",
      });
      expect(
        await waitUntil(
          () =>
            typeof fireCoordinatorAbort === "function" &&
            (!usesParent || abortRaceProbe.parentController !== null),
        ),
        "nested dispatch should expose both competing abort controls",
      ).toBe(true);

      if (first === "coordinator") {
        fireCoordinatorAbort!("agent_idle", 480_000);
      } else if (first === "parent") {
        abortRaceProbe.parentController!.abort();
      } else {
        groupAbortPromise = bus.abort(TEST_UID, cid);
      }

      await waitForQuiescent(TEST_UID, cid);
      await groupAbortPromise;

      expect(_recordedNestedOutcomes).toHaveLength(1);
      const outcome = _recordedNestedOutcomes[0];
      if (expected === "coordinator") {
        expect(outcome).toMatchObject({
          ok: false,
          failureCode: "coordinator_agent_idle",
          retryable: true,
          abortSource: "coordinator",
        });
        expect(outcome.payload).not.toContain("stopped by the user");
      } else {
        expect(outcome).toMatchObject({
          ok: false,
          failureCode: expected,
          retryable: false,
          abortSource: expected,
        });
      }
    },
  );

  it("retries the same named Agent once with canonical resume text and succeeds", async () => {
    const cid = newCid();
    const originalUserMessage = "please coordinate the requested work";
    const originalTask = "draft the architecture review";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    const emitted: any[] = [];
    installFirstAttemptCoordinatorAbort(bus);
    (bus as any)._setNestedDispatchOutcomeObserverForTest((outcome: any) => {
      _recordedNestedOutcomes.push(outcome);
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: { to: AGENT_NAME, task: originalTask },
      },
      { type: "final", text: "commander completed" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "__wait_for_abort__" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "recovered result" },
    ]);

    bus.subscribe(TEST_UID, cid, (event) => emitted.push(event));
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: originalUserMessage,
    });
    await waitForQuiescent(TEST_UID, cid);

    const agentCalls = _recordedCalls.filter(
      (call) => call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
    );
    expect(agentCalls).toHaveLength(2);
    expect(agentCalls[1].message).toContain('<task-retry mode="resume">');
    expect(agentCalls[1].message).toContain(originalTask);
    expect(agentCalls[1].message).not.toBe(originalUserMessage);
    expect(_recordedNestedOutcomes.map((outcome) => outcome.actor.id)).toEqual([
      AGENT_ID,
      AGENT_ID,
    ]);
    expect(_recordedNestedOutcomes[1]).toMatchObject({
      ok: true,
      text: "recovered result",
    });
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(run?.steps[0]?.attempts).toMatchObject([
      { attempt: 1, actor_id: AGENT_ID, status: "failed", failure_code: "coordinator_agent_idle" },
      { attempt: 2, actor_id: AGENT_ID, status: "completed" },
    ]);
    expect(coordinatorProcessEvents(emitted)).toContainEqual({
      stream: "coordinator",
      data: { phase: "retry", attempt: 2, actor_id: AGENT_ID },
    });
  });

  it("tells a same-Agent tool-idle retry to verify current state before repeating work", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    installFirstAttemptCoordinatorAbort(bus, "tool_idle");
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: { to: AGENT_NAME, message: "publish the reviewed release" },
      },
      { type: "final", text: "done" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "__wait_for_abort__" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "verified and completed" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "ship it" });
    await waitForQuiescent(TEST_UID, cid);

    const retryCall = _recordedCalls.filter(
      (call) => call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
    )[1];
    expect(retryCall?.message).toContain('<task-retry mode="resume">');
    expect(retryCall?.message).toContain("Verify its current state before deciding whether to run it again");
  });

  it("uses the highest-scoring idle member, then one anonymous worker, and returns coordinator_exhausted", async () => {
    const cid = newCid();
    const reviewerId = "c1c1c1c1c1c1";
    const reviewerName = "Reviewer";
    const lowId = "d2d2d2d2d2d2";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    await seedAgent({
      id: reviewerId,
      name: reviewerName,
      description: "architecture security review implementation",
      workflow: "review architecture security implementation",
    });
    await seedAgent({
      id: lowId,
      name: "Translator",
      description: "translate prose",
      workflow: "translate prose",
    });
    await addAgentMember(cid, reviewerId, reviewerName);
    await addAgentMember(cid, lowId, "Translator");
    installFirstAttemptCoordinatorAbort(bus);
    (bus as any)._setNestedDispatchOutcomeObserverForTest((outcome: any) => {
      _recordedNestedOutcomes.push(outcome);
    });
    const emitted: any[] = [];
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: { to: AGENT_NAME, task: "review architecture security implementation" },
      },
      { type: "final", text: "handled exhaustion" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "__wait_for_abort__" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "error", text: "original retry failed" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, reviewerId), [
      { type: "error", text: "fallback failed" },
    ]);
    _setScript("gworker-*", [
      { type: "delta", text: "safe partial output" },
      { type: "error", text: "anonymous failed <raw>" },
    ]);

    bus.subscribe(TEST_UID, cid, (event) => emitted.push(event));
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "coordinate review" });
    await waitForQuiescent(TEST_UID, cid);

    const attemptOutcomes = _recordedNestedOutcomes.filter(
      (outcome) => outcome.failureCode !== "coordinator_exhausted",
    );
    expect(attemptOutcomes.map((outcome) => outcome.actor.kind === "worker" ? null : outcome.actor.id)).toEqual([
      AGENT_ID,
      AGENT_ID,
      reviewerId,
      null,
    ]);
    const finalOutcome = _recordedNestedOutcomes.at(-1);
    expect(finalOutcome).toMatchObject({
      ok: false,
      failureCode: "coordinator_exhausted",
      retryable: false,
      text: "safe partial output",
    });
    expect(finalOutcome.payload).toContain('failure_code="coordinator_exhausted"');
    expect(finalOutcome.payload).toContain("safe partial output");
    expect(finalOutcome.payload).not.toContain("anonymous failed");
    expect(finalOutcome.payload).not.toContain("&lt;raw&gt;");
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(run?.steps[0]?.attempts).toHaveLength(4);
    expect(run?.steps[0]?.attempts?.map((attempt) => attempt.actor_id)).toEqual([
      AGENT_ID,
      AGENT_ID,
      reviewerId,
      null,
    ]);
    expect(run?.steps[0]?.attempts?.every((attempt) => attempt.status !== "running")).toBe(true);
    expect(coordinatorProcessEvents(emitted)).toEqual(expect.arrayContaining([
      { stream: "coordinator", data: { phase: "retry", attempt: 2, actor_id: AGENT_ID } },
      { stream: "coordinator", data: { phase: "fallback", attempt: 3, actor_id: reviewerId, actor_name: reviewerName } },
      { stream: "coordinator", data: { phase: "anonymous", attempt: 4 } },
      { stream: "coordinator", data: { phase: "returned", failure_code: "coordinator_exhausted" } },
    ]));
    const transitionLogs = loggerMocks.info.mock.calls
      .filter(([message]) => message === "coordinator transition")
      .map(([, data]) => data);
    expect(transitionLogs).toHaveLength(4);
    expect(JSON.stringify(transitionLogs)).not.toMatch(/review architecture|safe partial|anonymous failed|pid|write_scope|prompt|output/i);
  });

  it("runs one anonymous fallback when no named member is eligible", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    installFirstAttemptCoordinatorAbort(bus);
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: { to: AGENT_NAME, task: "perform isolated recovery" },
      },
      { type: "final", text: "done" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "__wait_for_abort__" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "error", text: "retry failed" },
    ]);
    _setScript("gworker-*", [{ type: "final", text: "anonymous recovered" }]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "recover" });
    await waitForQuiescent(TEST_UID, cid);

    expect(_recordedCalls.filter((call) => call.sid.startsWith("gworker-"))).toHaveLength(1);
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(run?.steps[0]?.attempts?.map((attempt) => attempt.actor_id)).toEqual([
      AGENT_ID,
      AGENT_ID,
      null,
    ]);
    expect(run?.steps[0]?.attempts?.at(-1)).toMatchObject({
      actor_kind: "anonymous_worker",
      status: "completed",
    });
  });


  it("returns to Commander when retry preparation fails before its run write", async () => {
    const cid = newCid();
    const secret = "synthetic-secret SECRET_RETRY_PREPARE_PREWRITE";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    let injected = false;
    (collaboration as any)._setRetryPreparationBoundaryHookForTest?.(
      async (boundary: string) => {
        if (!injected && boundary === "run") {
          injected = true;
          throw new Error(secret);
        }
      },
    );
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: { to: AGENT_NAME, task: "structured failure before retry" },
      },
      { type: "final", text: "returned to Commander" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "error", text: "structured first failure" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "exercise retry preparation failure",
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(injected).toBe(true);
    expect(
      _recordedCalls.filter(
        (call) => call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
      ),
    ).toHaveLength(1);
    expect(
      _recordedCalls.filter((call) => call.sid.startsWith("gworker-")),
    ).toHaveLength(0);
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(run?.steps[0]?.attempts).toHaveLength(1);
    expect(run?.steps[0]?.attempts?.[0].status).toBe("failed");
    expect(run?.steps[0]?.status).toBe("failed");
    const toolResult = _recordedToolResults.find(
      (result) => result.name === "run_worker",
    );
    expect(toolResult?.content).toContain("structured first failure");
    await expectNoLifecycleSecretLeak(cid, secret);
  });

  it.each([
    { source: "group", toolEvent: "__call_tool__" },
    { source: "parent", toolEvent: "__call_tool_parent_abort_controlled__" },
  ] as const)(
    "stops before retry preparation when a late $source abort follows a coordinator outcome",
    async ({ source, toolEvent }) => {
      const cid = newCid();
      const state = await import("../../../../src/main/features/group_chat/state");
      const bus = await import("../../../../src/main/features/group_chat/bus");
      const collaboration =
        await import("../../../../src/main/features/group_chat/collaboration");
      installFirstAttemptCoordinatorAbort(bus);
      let gateRan = false;
      let groupAbortPromise: Promise<void> | undefined;
      (bus as any)._setNestedDispatchAttemptHooksForTest({
        beforeRetry: async () => {
          gateRan = true;
          if (source === "group") {
            groupAbortPromise = bus.abort(TEST_UID, cid);
          } else {
            abortRaceProbe.parentController?.abort({ kind: "parent_abort" });
          }
        },
      });
      const emitted: any[] = [];
      _setScript(state.buildGconvSessionId(cid), [
        {
          type: toolEvent,
          name: "run_worker",
          input: { to: AGENT_NAME, task: "late abort race" },
        },
        { type: "final", text: "handled late abort" },
      ]);
      _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
        { type: "__wait_for_abort__" },
      ]);

      bus.subscribe(TEST_UID, cid, (event) => emitted.push(event));
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: "user",
        text: "exercise late abort",
      });
      await waitForQuiescent(TEST_UID, cid);
      await groupAbortPromise;

      expect(gateRan).toBe(true);
      expect(
        _recordedCalls.filter(
          (call) => call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
        ),
      ).toHaveLength(1);
      expect(
        _recordedCalls.filter((call) => call.sid.startsWith("gworker-")),
      ).toHaveLength(0);
      const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
      expect(run?.steps[0]?.attempts).toHaveLength(1);
      expect(run?.steps[0]?.attempts?.[0]).toMatchObject({
        status: "failed",
        failure_code: "coordinator_agent_idle",
      });
      expect(
        coordinatorProcessEvents(emitted).filter(
          (event) =>
            event.data?.phase === "retry" ||
            event.data?.phase === "fallback" ||
            event.data?.phase === "anonymous",
        ),
      ).toHaveLength(0);
    },
  );


  it.each([
    { source: "group", toolEvent: "__call_tool__" },
    { source: "parent", toolEvent: "__call_tool_parent_abort_controlled__" },
  ] as const)(
    "terminalizes the prepared step when $source abort arrives after retry preparation",
    async ({ source, toolEvent }) => {
      const cid = newCid();
      const state = await import("../../../../src/main/features/group_chat/state");
      const bus = await import("../../../../src/main/features/group_chat/bus");
      const collaboration =
        await import("../../../../src/main/features/group_chat/collaboration");
      installFirstAttemptCoordinatorAbort(bus);
      let hookRan = false;
      let groupAbortPromise: Promise<void> | undefined;
      (bus as any)._setNestedDispatchAttemptHooksForTest({
        afterRetryPreparation: async () => {
          hookRan = true;
          if (source === "group") {
            groupAbortPromise = bus.abort(TEST_UID, cid);
          } else {
            abortRaceProbe.parentController?.abort({ kind: "parent_abort" });
          }
        },
      });
      const emitted: any[] = [];
      _setScript(state.buildGconvSessionId(cid), [
        {
          type: toolEvent,
          name: "run_worker",
          input: { to: AGENT_NAME, task: "abort after retry preparation" },
        },
        { type: "final", text: "returned after late abort" },
      ]);
      _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
        { type: "__wait_for_abort__" },
      ]);
      _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
        { type: "final", text: "must not retry" },
      ]);

      bus.subscribe(TEST_UID, cid, (event) => emitted.push(event));
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: "user",
        text: "exercise post-preparation abort",
      });
      await waitForQuiescent(TEST_UID, cid);
      await groupAbortPromise;

      expect(hookRan).toBe(true);
      expect(
        _recordedCalls.filter(
          (call) => call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
        ),
      ).toHaveLength(1);
      expect(
        _recordedCalls.filter((call) => call.sid.startsWith("gworker-")),
      ).toHaveLength(0);
      const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
      const step = run?.steps[0];
      expect(step?.attempts).toHaveLength(1);
      expect(step?.attempts?.[0]).toMatchObject({
        status: "failed",
        failure_code: "coordinator_agent_idle",
      });
      expect(step?.status).toBe("skipped");
      expect(step?.completed_at).toBeTruthy();
      const events = await collaboration.readCollaborationEvents(
        TEST_UID,
        cid,
        0,
      );
      expect(
        events.filter(
          (event) =>
            event.type === "step_completed" && event.step_id === step?.id,
        ),
      ).toHaveLength(1);
      expect(
        events.filter(
          (event) =>
            event.type === "gate_recorded" && event.step_id === step?.id,
        ),
      ).toHaveLength(1);
      await expect(
        collaboration.prepareNestedDispatchStep(TEST_UID, cid, {
          objective: "resume must stay closed",
          actor_id: AGENT_ID,
          actor_name: AGENT_NAME,
          actor_kind: "agent",
          source_tool: "run_worker",
          task: "abort after retry preparation",
          resume_step_id: step?.id,
          resume_token: step?.resume_token,
        }),
      ).rejects.toThrow(/cannot be reused/);
      expect(
        coordinatorProcessEvents(emitted).filter(
          (event) =>
            event.data?.phase === "retry" ||
            event.data?.phase === "fallback" ||
            event.data?.phase === "anonymous",
        ),
      ).toHaveLength(0);
    },
  );

  it.each([
    { source: "group", toolEvent: "__call_tool__" },
    { source: "parent", toolEvent: "__call_tool_parent_abort_controlled__" },
  ] as const)("stops recovery immediately on $source abort without starting fallback", async ({ source, toolEvent }) => {
    const cid = newCid();
    const fallbackId = "e3e3e3e3e3e3";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    await seedAgent({
      id: fallbackId,
      name: "Fallback",
      description: "recover review architecture implementation",
      workflow: "recover review architecture implementation",
    });
    await addAgentMember(cid, fallbackId, "Fallback");
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: toolEvent,
        name: "run_worker",
        input: { to: AGENT_NAME, task: "recover review architecture implementation" },
      },
      { type: "final", text: "aborted" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "__wait_for_abort__" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    const enqueuePromise = bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "stop recovery" });
    expect(await waitUntil(() => _recordedCalls.some(
      (call) => call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
    ), 2000)).toBe(true);
    if (source === "group") await bus.abort(TEST_UID, cid);
    else abortRaceProbe.parentController!.abort();
    await enqueuePromise;
    await waitForQuiescent(TEST_UID, cid);

    expect(_recordedCalls.filter((call) => call.sid === state.buildGmemberSessionId(cid, fallbackId))).toHaveLength(0);
    expect(_recordedCalls.filter((call) => call.sid.startsWith("gworker-"))).toHaveLength(0);
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(run?.steps[0]?.attempts).toHaveLength(1);
    expect(run?.steps[0]?.attempts?.[0]).toMatchObject({ status: "cancelled" });
    expect(run?.steps[0]?.attempts?.[0]).not.toHaveProperty("failure_code");
  });

  it("treats an initial anonymous run_worker as the final tier and settles unexpected throws", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    _setScript(state.buildGconvSessionId(cid), [
      { type: "__call_tool__", name: "run_worker", input: { task: "anonymous final tier" } },
      { type: "final", text: "handled" },
    ]);
    _setScript("gworker-*", [
      { type: "__throw__", message: "unexpected anonymous throw" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "delegate once" });
    await waitForQuiescent(TEST_UID, cid);

    expect(_recordedCalls.filter((call) => call.sid.startsWith("gworker-"))).toHaveLength(1);
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(run?.steps[0]?.attempts).toHaveLength(1);
    expect(run?.steps[0]?.attempts?.[0]).toMatchObject({
      actor_id: null,
      actor_kind: "anonymous_worker",
      status: "failed",
      failure_code: "runtime_failed",
    });
    expect(run?.steps[0]?.attempts?.[0].status).not.toBe("running");
  });

  it.each(["named", "anonymous"] as const)(
    "reconciles a durable running $s attempt when begin audit append throws",
    async (pathKind) => {
      const cid = newCid();
      const secret = "synthetic-secret SECRET_BEGIN_AUDIT_FAILURE";
      const state = await import("../../../../src/main/features/group_chat/state");
      const bus = await import("../../../../src/main/features/group_chat/bus");
      const collaboration =
        await import("../../../../src/main/features/group_chat/collaboration");
      let failed = false;
      (collaboration as any)._setWorkflowAttemptAuditBeforeAppendForTest(
        async (type: string) => {
          if (!failed && type === "step_attempt_started") {
            failed = true;
            throw new Error(secret);
          }
        },
      );
      _setScript(state.buildGconvSessionId(cid), [
        {
          type: "__call_tool__",
          name: "run_worker",
          input:
            pathKind === "named"
              ? { to: AGENT_NAME, task: "begin lifecycle fault" }
              : { task: "begin lifecycle fault" },
        },
        { type: "final", text: "handled lifecycle failure" },
      ]);
      bus.subscribe(TEST_UID, cid, () => {});
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: "user",
        text: "exercise begin lifecycle failure",
      });
      await waitForQuiescent(TEST_UID, cid);

      expect(failed).toBe(true);
      expect(
        _recordedCalls.filter(
          (call) =>
            call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
        ),
      ).toHaveLength(0);
      expect(
        _recordedCalls.filter((call) => call.sid.startsWith("gworker-")),
      ).toHaveLength(0);
      const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
      const attempts = run?.steps[0]?.attempts || [];
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({
        actor_id: pathKind === "named" ? AGENT_ID : null,
        actor_kind: pathKind === "named" ? "agent" : "anonymous_worker",
        status: "failed",
        failure_code: "runtime_failed",
      });
      expect(attempts.every((attempt) => attempt.status !== "running")).toBe(
        true,
      );
      const auditEvents = await collaboration.readCollaborationEvents(
        TEST_UID,
        cid,
        0,
      );
      expect(
        auditEvents.filter((event) => event.type === "step_attempt_started"),
      ).toHaveLength(attempts.length);
      expect(
        auditEvents.filter((event) => event.type === "step_attempt_finished"),
      ).toHaveLength(attempts.length);
      const toolResult = _recordedToolResults.find(
        (result) => result.name === "run_worker",
      );
      expect(toolResult?.content).toContain('failure_code="runtime_failed"');
      await expectNoLifecycleSecretLeak(cid, secret);
    },
    BUS_TEST_TIMEOUT_MS,
  );

  it("does not invent an attempt when begin fails before durability", async () => {
    const cid = newCid();
    const secret = "synthetic-secret SECRET_BEGIN_BEFORE_DURABILITY";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    let injected = false;
    (bus as any)._setNestedDispatchAttemptHooksForTest({
      begin: async () => {
        injected = true;
        throw new Error(secret);
      },
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: { to: AGENT_NAME, task: "unrecoverable begin fault" },
      },
      { type: "final", text: "handled lifecycle failure" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "exercise unrecoverable begin failure",
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(injected).toBe(true);
    expect(
      _recordedCalls.filter(
        (call) => call.sid !== state.buildGconvSessionId(cid),
      ),
    ).toHaveLength(0);
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(run?.steps[0]?.attempts || []).toHaveLength(0);
    const auditEvents = await collaboration.readCollaborationEvents(
      TEST_UID,
      cid,
      0,
    );
    expect(
      auditEvents.filter(
        (event) =>
          event.type === "step_attempt_started" ||
          event.type === "step_attempt_finished",
      ),
    ).toHaveLength(0);
    const toolResult = _recordedToolResults.find(
      (result) => result.name === "run_worker",
    );
    expect(toolResult?.content).toContain('failure_code="runtime_failed"');
    expect(toolResult?.content).toContain("Nested dispatch lifecycle failed.");
    await expectNoLifecycleSecretLeak(cid, secret);
  });


  it.each([
    { pathKind: "named", source: "group" },
    { pathKind: "anonymous", source: "group" },
    { pathKind: "named", source: "parent" },
    { pathKind: "anonymous", source: "parent" },
  ] as const)(
    "cancels the durable $pathKind attempt when $source abort arrives during begin",
    async ({ pathKind, source }) => {
      const cid = newCid();
      const state = await import("../../../../src/main/features/group_chat/state");
      const bus = await import("../../../../src/main/features/group_chat/bus");
      const collaboration =
        await import("../../../../src/main/features/group_chat/collaboration");
      const emitted: any[] = [];
      let beginCompleted = false;
      let groupAbortPromise: Promise<void> | undefined;
      (bus as any)._setNestedDispatchAttemptHooksForTest({
        begin: async (
          ...args: Parameters<
            typeof collaboration.beginWorkflowStepAttempt
          >
        ) => {
          const row = await collaboration.beginWorkflowStepAttempt(...args);
          beginCompleted = true;
          if (source === "group") {
            groupAbortPromise = bus.abort(TEST_UID, cid);
          } else {
            abortRaceProbe.parentController?.abort({ kind: "parent_abort" });
          }
          return row;
        },
      });
      _setScript(state.buildGconvSessionId(cid), [
        {
          type:
            source === "parent"
              ? "__call_tool_parent_abort_controlled__"
              : "__call_tool__",
          name: "run_worker",
          input:
            pathKind === "named"
              ? { to: AGENT_NAME, task: "abort after durable begin" }
              : { task: "abort after durable begin" },
        },
        { type: "final", text: "handled post-begin abort" },
      ]);

      bus.subscribe(TEST_UID, cid, (event) => emitted.push(event));
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: "user",
        text: "exercise post-begin abort",
      });
      await waitForQuiescent(TEST_UID, cid);
      await groupAbortPromise;

      expect(beginCompleted).toBe(true);
      expect(
        _recordedCalls.filter(
          (call) =>
            call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
        ),
      ).toHaveLength(0);
      expect(
        _recordedCalls.filter((call) => call.sid.startsWith("gworker-")),
      ).toHaveLength(0);
      const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
      const step = run?.steps[0];
      expect(step?.attempts).toHaveLength(1);
      expect(step?.attempts?.[0]).toMatchObject({
        actor_id: pathKind === "named" ? AGENT_ID : null,
        actor_kind: pathKind === "named" ? "agent" : "anonymous_worker",
        status: "cancelled",
      });
      expect(step?.attempts?.[0]).not.toHaveProperty("failure_code");
      expect(step?.status).toBe("skipped");
      expect(step?.completed_at).toBeTruthy();
      const auditEvents = await collaboration.readCollaborationEvents(
        TEST_UID,
        cid,
        0,
      );
      expect(
        auditEvents.filter((event) => event.type === "step_attempt_started"),
      ).toHaveLength(1);
      expect(
        auditEvents.filter((event) => event.type === "step_attempt_finished"),
      ).toHaveLength(1);
      expect(
        auditEvents.filter(
          (event) =>
            event.type === "step_completed" && event.step_id === step?.id,
        ),
      ).toHaveLength(1);
      expect(
        auditEvents.filter(
          (event) =>
            event.type === "gate_recorded" && event.step_id === step?.id,
        ),
      ).toHaveLength(1);
      await expect(
        collaboration.prepareNestedDispatchStep(TEST_UID, cid, {
          objective: "resume must stay closed",
          actor_id: pathKind === "named" ? AGENT_ID : null,
          actor_name: pathKind === "named" ? AGENT_NAME : "Worker",
          actor_kind: pathKind === "named" ? "agent" : "anonymous_worker",
          source_tool: "run_worker",
          task: "abort after durable begin",
          resume_step_id: step?.id,
          resume_token: step?.resume_token,
        }),
      ).rejects.toThrow(/cannot be reused/);
      expect(
        coordinatorProcessEvents(emitted).filter(
          (event) =>
            event.data?.phase === "retry" ||
            event.data?.phase === "fallback" ||
            event.data?.phase === "anonymous",
        ),
      ).toHaveLength(0);
      const toolResult = _recordedToolResults.find(
        (result) => result.name === "run_worker",
      );
      expect(toolResult?.content).toContain(
        `failure_code="${source === "group" ? "group_abort" : "parent_abort"}"`,
      );
      expect(toolResult?.content).toContain('retryable="false"');
    },
  );

  it("redacts raw abort-settlement errors after durable begin", async () => {
    const cid = newCid();
    const secret =
      // Invented home path and token-shaped text exercise error redaction.
      "SECRET_POST_BEGIN_SETTLEMENT /Users/test/abort-token.json token=raw";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    (bus as any)._setNestedDispatchAttemptHooksForTest({
      begin: async (
        ...args: Parameters<typeof collaboration.beginWorkflowStepAttempt>
      ) => {
        const row = await collaboration.beginWorkflowStepAttempt(...args);
        abortRaceProbe.parentController?.abort({ kind: "parent_abort" });
        return row;
      },
      settleAbort: async () => {
        throw new Error(secret);
      },
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool_parent_abort_controlled__",
        name: "run_worker",
        input: { task: "force post-begin settlement failure" },
      },
      { type: "final", text: "handled settlement failure" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "exercise post-begin settlement privacy",
    });
    await waitForQuiescent(TEST_UID, cid);

    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    const stepId = run?.steps[0]?.id || "";
    const logs = JSON.stringify([
      loggerMocks.debug.mock.calls,
      loggerMocks.info.mock.calls,
      loggerMocks.warn.mock.calls,
      loggerMocks.error.mock.calls,
    ]);
    expect(logs).not.toContain(secret);
    expect(logs).not.toContain("SECRET_POST_BEGIN_SETTLEMENT");
    expect(logs).not.toContain("/Users/test/abort-token.json");
    expect(logs).not.toContain("token=raw");
    const warnings = loggerMocks.warn.mock.calls.filter(
      ([message]) => message === "nested abort settlement failed",
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.[1]).toMatchObject({
      phase: "after_durable_begin",
      failure_code: "abort_settlement_failed",
      error: expect.objectContaining({
        message: "Nested abort settlement failed.",
      }),
    });
    expect(warnings[0]?.[1]?.cid).not.toBe(cid);
    expect(warnings[0]?.[1]?.step_id).not.toBe(stepId);
  });

  it("redacts raw abort-settlement errors after retry preparation", async () => {
    const cid = newCid();
    const secret =
      "SECRET_POST_PREPARATION_SETTLEMENT /Users/test/retry-token.json token=raw";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    installFirstAttemptCoordinatorAbort(bus);
    (bus as any)._setNestedDispatchAttemptHooksForTest({
      afterRetryPreparation: async () => {
        abortRaceProbe.parentController?.abort({ kind: "parent_abort" });
      },
      settleAbort: async () => {
        throw new Error(secret);
      },
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool_parent_abort_controlled__",
        name: "run_worker",
        input: { to: AGENT_NAME, task: "force retry settlement failure" },
      },
      { type: "final", text: "handled retry settlement failure" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "__wait_for_abort__" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "exercise post-preparation settlement privacy",
    });
    await waitForQuiescent(TEST_UID, cid);

    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    const stepId = run?.steps[0]?.id || "";
    const logs = JSON.stringify([
      loggerMocks.debug.mock.calls,
      loggerMocks.info.mock.calls,
      loggerMocks.warn.mock.calls,
      loggerMocks.error.mock.calls,
    ]);
    expect(logs).not.toContain(secret);
    expect(logs).not.toContain("SECRET_POST_PREPARATION_SETTLEMENT");
    expect(logs).not.toContain("/Users/test/retry-token.json");
    expect(logs).not.toContain("token=raw");
    const warnings = loggerMocks.warn.mock.calls.filter(
      ([message]) => message === "nested abort settlement failed",
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.[1]).toMatchObject({
      phase: "after_retry_preparation",
      failure_code: "abort_settlement_failed",
      error: expect.objectContaining({
        message: "Nested abort settlement failed.",
      }),
    });
    expect(warnings[0]?.[1]?.cid).not.toBe(cid);
    expect(warnings[0]?.[1]?.step_id).not.toBe(stepId);
  });

  it("sanitizes named-member storage failure and stops before model dispatch", async () => {
    const cid = newCid();
    const secret =
      "SECRET_MEMBER_STORAGE /Users/test/member-token.json token=raw";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    const emitted: any[] = [];
    (bus as any)._setNestedDispatchAttemptHooksForTest({
      ensureMember: async () => {
        throw new Error(secret);
      },
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: { to: AGENT_NAME, task: "prepare named member" },
      },
      { type: "final", text: "handled member infrastructure failure" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "must not run" },
    ]);

    bus.subscribe(TEST_UID, cid, (event) => emitted.push(event));
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "exercise member storage failure",
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(
      _recordedCalls.filter(
        (call) => call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
      ),
    ).toHaveLength(0);
    expect(
      _recordedCalls.filter((call) => call.sid.startsWith("gworker-")),
    ).toHaveLength(0);
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(run?.steps[0]?.attempts).toHaveLength(1);
    expect(run?.steps[0]?.attempts?.[0]).toMatchObject({
      actor_id: AGENT_ID,
      actor_kind: "agent",
      status: "failed",
      failure_code: "runtime_failed",
    });
    const toolResult = _recordedToolResults.find(
      (result) => result.name === "run_worker",
    );
    expect(toolResult?.content).toContain(
      'failure_code="nested_member_storage_failed"',
    );
    expect(toolResult?.content).toContain(
      "Named Agent membership could not be prepared safely.",
    );
    expect(JSON.stringify(emitted)).not.toContain(secret);
    const memberFailureLogs = loggerMocks.warn.mock.calls.filter(
      ([message]) => message === "nested dispatch member preparation failed",
    );
    expect(memberFailureLogs).toHaveLength(1);
    expect(memberFailureLogs[0]?.[1]).toMatchObject({
      phase: "member_prepare",
      failure_code: "nested_member_storage_failed",
    });
    expect(memberFailureLogs[0]?.[1]?.cid).not.toBe(cid);
    expect(memberFailureLogs[0]?.[1]?.actor_id).not.toBe(AGENT_ID);
    await expectNoLifecycleSecretLeak(cid, secret);
  });

  it.each(["named", "anonymous"] as const)(
    "settles a $s attempt when runNestedDispatch throws after begin",
    async (pathKind) => {
      const cid = newCid();
      const secret = "synthetic-secret SECRET_EXECUTE_THROW";
      const state = await import("../../../../src/main/features/group_chat/state");
      const bus = await import("../../../../src/main/features/group_chat/bus");
      const collaboration =
        await import("../../../../src/main/features/group_chat/collaboration");
      let injected = false;
      (bus as any)._setNestedDispatchAttemptHooksForTest({
        execute: async () => {
          injected = true;
          throw new Error(secret);
        },
      });
      _setScript(state.buildGconvSessionId(cid), [
        {
          type: "__call_tool__",
          name: "run_worker",
          input:
            pathKind === "named"
              ? { to: AGENT_NAME, task: "execute lifecycle fault" }
              : { task: "execute lifecycle fault" },
        },
        { type: "final", text: "handled lifecycle failure" },
      ]);
      bus.subscribe(TEST_UID, cid, () => {});
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: "user",
        text: "exercise execute lifecycle failure",
      });
      await waitForQuiescent(TEST_UID, cid);

      expect(injected).toBe(true);
      expect(
        _recordedCalls.filter(
          (call) =>
            call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
        ),
      ).toHaveLength(0);
      expect(
        _recordedCalls.filter((call) => call.sid.startsWith("gworker-")),
      ).toHaveLength(0);
      const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
      const attempts = run?.steps[0]?.attempts || [];
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({
        actor_id: pathKind === "named" ? AGENT_ID : null,
        actor_kind: pathKind === "named" ? "agent" : "anonymous_worker",
        status: "failed",
        failure_code: "runtime_failed",
      });
      expect(attempts.every((attempt) => attempt.status !== "running")).toBe(
        true,
      );
      const auditEvents = await collaboration.readCollaborationEvents(
        TEST_UID,
        cid,
        0,
      );
      expect(
        auditEvents.filter((event) => event.type === "step_attempt_started"),
      ).toHaveLength(attempts.length);
      expect(
        auditEvents.filter((event) => event.type === "step_attempt_finished"),
      ).toHaveLength(attempts.length);
      const toolResult = _recordedToolResults.find(
        (result) => result.name === "run_worker",
      );
      expect(toolResult?.content).toContain('failure_code="runtime_failed"');
      await expectNoLifecycleSecretLeak(cid, secret);
    },
  );

  it.each([
    { pathKind: "named", terminal: "completed" },
    { pathKind: "anonymous", terminal: "completed" },
    { pathKind: "named", terminal: "failed" },
    { pathKind: "anonymous", terminal: "failed" },
  ] as const)(
    "does not duplicate or overwrite a durable $terminal $pathKind attempt when finish throws",
    async ({ pathKind, terminal }) => {
      const cid = newCid();
      const secret = `SECRET_FINISH_${terminal.toUpperCase()}_THROW`;
      const state = await import("../../../../src/main/features/group_chat/state");
      const bus = await import("../../../../src/main/features/group_chat/bus");
      const collaboration =
        await import("../../../../src/main/features/group_chat/collaboration");
      let injected = false;
      (bus as any)._setNestedDispatchAttemptHooksForTest({
        finish: async (
          ...args: Parameters<
            typeof collaboration.finishWorkflowStepAttempt
          >
        ) => {
          const row = await collaboration.finishWorkflowStepAttempt(...args);
          if (!injected) {
            injected = true;
            throw new Error(secret);
          }
          return row;
        },
      });
      _setScript(state.buildGconvSessionId(cid), [
        {
          type: "__call_tool__",
          name: "run_worker",
          input:
            pathKind === "named"
              ? { to: AGENT_NAME, task: "finish lifecycle fault" }
              : { task: "finish lifecycle fault" },
        },
        { type: "final", text: "handled lifecycle failure" },
      ]);
      const nestedEvents =
        terminal === "completed"
          ? [{ type: "final", text: "durable success" }]
          : [{ type: "error", text: "expected nested failure" }];
      if (pathKind === "named") {
        _setScript(
          state.buildGmemberSessionId(cid, AGENT_ID),
          nestedEvents,
        );
      } else {
        _setScript("gworker-*", nestedEvents);
      }

      bus.subscribe(TEST_UID, cid, () => {});
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: "user",
        text: "exercise finish lifecycle failure",
      });
      await waitForQuiescent(TEST_UID, cid);

      expect(injected).toBe(true);
      expect(
        _recordedCalls.filter(
          (call) =>
            call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
        ),
      ).toHaveLength(pathKind === "named" ? 1 : 0);
      expect(
        _recordedCalls.filter((call) => call.sid.startsWith("gworker-")),
      ).toHaveLength(pathKind === "anonymous" ? 1 : 0);
      const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
      const attempts = run?.steps[0]?.attempts || [];
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({
        attempt: 1,
        actor_id: pathKind === "named" ? AGENT_ID : null,
        actor_kind: pathKind === "named" ? "agent" : "anonymous_worker",
        status: terminal,
        ...(terminal === "failed"
          ? { failure_code: "runtime_failed" }
          : {}),
      });
      expect(attempts.every((attempt) => attempt.status !== "running")).toBe(
        true,
      );
      const auditEvents = await collaboration.readCollaborationEvents(
        TEST_UID,
        cid,
        0,
      );
      expect(
        auditEvents.filter((event) => event.type === "step_attempt_started"),
      ).toHaveLength(attempts.length);
      expect(
        auditEvents.filter((event) => event.type === "step_attempt_finished"),
      ).toHaveLength(attempts.length);
      const toolResult = _recordedToolResults.find(
        (result) => result.name === "run_worker",
      );
      if (terminal === "completed") {
        expect(toolResult?.content).toContain("durable success");
        expect(toolResult?.content).not.toContain(
          'failure_code="runtime_failed"',
        );
      } else {
        expect(toolResult?.content).toContain("expected nested failure");
        expect(toolResult?.content).toContain(
          `failure_code="${
            pathKind === "named"
              ? "model_stream_error"
              : "nested_worker_error"
          }"`,
        );
      }
      await expectNoLifecycleSecretLeak(cid, secret);
    },
  );


  it("sanitizes an unclassified nested exception and does not recover it", async () => {
    const cid = newCid();
    const secret =
      "SECRET_NESTED_THROW /Users/test/token.txt api_token=raw-secret";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    const emitted: any[] = [];
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: { to: AGENT_NAME, task: "throw before nested body" },
      },
      { type: "final", text: "handled sanitized failure" },
    ]);
    bus._setActorTurnPreBodyHookForTest(async (_runtime, actor) => {
      if (actor.id === AGENT_ID) throw new Error(secret);
    });

    try {
      bus.subscribe(TEST_UID, cid, (event) => emitted.push(event));
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: "user",
        text: "exercise nested exception privacy",
      });
      await waitForQuiescent(TEST_UID, cid);
    } finally {
      bus._setActorTurnPreBodyHookForTest(null);
    }

    expect(
      _recordedCalls.filter(
        (call) => call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
      ),
    ).toHaveLength(0);
    expect(
      _recordedCalls.filter((call) => call.sid.startsWith("gworker-")),
    ).toHaveLength(0);
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(run?.steps[0]?.attempts).toHaveLength(1);
    expect(run?.steps[0]?.attempts?.[0]).toMatchObject({
      status: "failed",
      failure_code: "runtime_failed",
    });
    const toolResult = _recordedToolResults.find(
      (result) => result.name === "run_worker",
    );
    expect(toolResult?.content).toContain(
      'failure_code="nested_dispatch_error"',
    );
    expect(toolResult?.content).toContain(
      "Nested dispatch failed unexpectedly.",
    );
    expect(JSON.stringify(emitted)).not.toContain(secret);
    await expectNoLifecycleSecretLeak(cid, secret);
  });

  it("routes an exact Commander tool target to its owner even if a second Agent has that display name", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const namesake = "dispatch-namesake";
    await seedAgent({ id: namesake, name: AGENT_ID });
    _setScript(state.buildGconvSessionId(cid), [
      { type: "__call_tool__", name: "dispatch_to", input: { to: AGENT_ID, message: "check the draft" } },
      { type: "final", text: "Reviewed." },
    ]);
    const expected = state.buildGmemberSessionId(cid, AGENT_ID);
    const wrong = state.buildGmemberSessionId(cid, namesake);
    _setScript(expected, [{ type: "final", text: "Checked." }]);
    _setScript(wrong, [{ type: "final", text: "Wrong." }]);
    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "review a draft" });
    await waitForQuiescent(TEST_UID, cid);
    expect(_recordedCalls.filter(call => call.sid === expected)).toHaveLength(1);
    expect(_recordedCalls.some(call => call.sid === wrong)).toBe(false);
  });

  it("dispatch_to (named) runs the agent IN-PROCESS, keeps the agent's visible bubble, and the commander synthesises — no re-wake", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");

    const AGENT_REPLY =
      "AGENT-DRAFT-9f2a: here is the full draft the user asked for.";

    // Commander's SINGLE turn: dispatch_to the named agent, then synthesise in
    // the SAME turn — the agent's result returns as the tool result (handback),
    // so there is no second scheduled commander turn.
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: { to: AGENT_NAME, message: "draft the thing" },
      },
      { type: "final", text: "Synthesised: the draft is ready." },
    ]);
    // The dispatched agent's in-process turn (its own persistent gmember session).
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: AGENT_REPLY },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "make me a draft",
    });
    await waitForQuiescent(TEST_UID, cid);

    // 1) The agent ran in-process (its gmember session turn fired).
    const agentSid = state.buildGmemberSessionId(cid, AGENT_ID);
    expect(
      _recordedCalls.some((c) => c.sid === agentSid),
      "the dispatched agent should run in-process",
    ).toBe(true);

    // 2) Its FULL result came back synchronously as the dispatch_to tool result.
    const toolResult = _recordedToolResults.find(
      (r) => r.name === "dispatch_to",
    );
    expect(
      toolResult,
      "dispatch_to should return its result synchronously",
    ).toBeTruthy();
    expect(toolResult!.content).toContain("<worker-result");
    expect(toolResult!.content).toContain(AGENT_REPLY);
    expect(
      toolResult!.executionMode,
      "dispatch_to must be G4-parallel-safe",
    ).toBe("parallel");

    // 3) The agent was auto-added to the roster (so its bubble has attribution).
    const members = await state.readMembers(TEST_UID, cid);
    expect(
      members.actors.some((a) => a.id === AGENT_ID && a.kind === "agent"),
    ).toBe(true);

    // 4) Both bubbles persist: the agent's own reply AND the
    //    commander's synthesis.
    const lines = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf-8",
      )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    expect(
      lines.some(
        (m: any) =>
          m.from === AGENT_ID && String(m.text || "").includes(AGENT_REPLY),
      ),
      "the agent should keep its own visible bubble",
    ).toBe(true);
    expect(
      lines.some((m: any) =>
        String(m.text || "").includes("the draft is ready"),
      ),
      "the commander should persist its synthesis",
    ).toBe(true);

    // 5) Exactly ONE commander turn — the handback was in-process, not a re-wake.
    const commanderTurns = _recordedCalls.filter(
      (c) => c.sid === state.buildGconvSessionId(cid),
    ).length;
    expect(
      commanderTurns,
      "commander should run exactly one turn (no re-wake)",
    ).toBe(1);
  }, BUS_TEST_TIMEOUT_MS);

  it("dispatch_to with kstar=required injects the Commander expectation into the Agent turn", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const AGENT_REPLY = "KSTAR-AGENT-DRAFT: 完成论文初稿并保存 draft.md";
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: {
          to: AGENT_NAME,
          message: "根据研究报告写论文初稿",
          kstar: "required",
          kstar_reason: "论文初稿是用户可审阅交付物",
          kstar_expectation: {
            situation: "已有 DeepResearcher 研究报告",
            task: "根据研究报告写论文初稿",
            action_hat: "生成论文初稿文件并说明结构",
            result_hat: "得到可审阅论文初稿",
          },
        },
      },
      { type: "final", text: "我会等你验收初稿。" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: AGENT_REPLY },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "写论文初稿",
    });
    await waitForQuiescent(TEST_UID, cid);

    const agentCall = _recordedCalls.find(
      (call) => call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
    );
    expect(agentCall?.message).toContain("<agent-task-introduction>");
    expect(agentCall?.message).toContain("根据研究报告写论文初稿");
    expect(agentCall?.message).toContain("得到可审阅论文初稿");
    expect(agentCall?.message).toContain("生成论文初稿文件并说明结构");
    expect(agentCall?.message).toContain("先用自然语言说明你理解的任务、预期结果和执行计划");


  }, BUS_TEST_TIMEOUT_MS);

  it("dispatch_to with kstar=skip keeps lightweight agent replies outside Review Gate", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const AGENT_REPLY = "LIGHTWEIGHT-EXPLAIN: 这是一个简单解释。";
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: {
          to: AGENT_NAME,
          message: "简单解释这个概念",
          kstar: "skip",
          kstar_reason: "轻量解释，无持久交付物",
        },
      },
      { type: "final", text: "解释完成。" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: AGENT_REPLY },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "解释一下",
    });
    await waitForQuiescent(TEST_UID, cid);

    const agentCall = _recordedCalls.find(
      (call) => call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
    );
    expect(agentCall?.message).not.toContain('<agent-task-introduction>');
    expect(agentCall?.message).not.toContain('预期结果');
  }, BUS_TEST_TIMEOUT_MS);

  it("dispatch_to can fan out to multiple named agents in one commander turn and keep both visible replies", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    const paths = await import("../../../../src/main/paths");
    const otherId = "a1a2a3a4a5a6";
    const otherName = "Reviewer";
    const otherDir = paths.agentDir(TEST_UID, otherId);
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(
      path.join(otherDir, "agent.json"),
      JSON.stringify({
        agent_id: otherId,
        name: otherName,
        description: "Reviews things",
        workflow: "review",
        created_at: "t",
        updated_at: "t",
      }),
    );

    const WRITER_REPLY = "WRITER-FANOUT-31a2: draft is ready.";
    const REVIEWER_REPLY = "REVIEWER-FANOUT-41b3: checklist is ready.";
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tools_parallel__",
        calls: [
          {
            name: "dispatch_to",
            input: { to: AGENT_NAME, message: "draft the copy", access_mode: "read" },
          },
          {
            name: "dispatch_to",
            input: { to: otherName, message: "review the copy", access_mode: "read" },
          },
        ],
      },
      {
        type: "final",
        text: "Both agents responded; here is the combined handoff.",
      },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: WRITER_REPLY },
    ]);
    _setScript(state.buildGmemberSessionId(cid, otherId), [
      { type: "final", text: REVIEWER_REPLY },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "prepare and review this draft",
    });
    await waitForQuiescent(TEST_UID, cid);

    const collaborationRun = await collaboration.readActiveWorkflowRun(
      TEST_UID,
      cid,
    );
    expect(collaborationRun?.steps).toHaveLength(2);
    expect(new Set(collaborationRun?.steps.map((step) => step.id)).size).toBe(
      2,
    );
    expect(
      new Set(collaborationRun?.steps.map((step) => step.run_id)).size,
    ).toBe(1);

    const dispatchResults = _recordedToolResults.filter(
      (r) => r.name === "dispatch_to",
    );
    expect(
      dispatchResults,
      "both dispatch_to calls should synchronously return worker results",
    ).toHaveLength(2);
    expect(dispatchResults.map((result) => result.content)).toEqual(
      expect.arrayContaining([
        expect.stringContaining(WRITER_REPLY),
        expect.stringContaining(REVIEWER_REPLY),
      ]),
    );
    expect(
      dispatchResults.every((r) => r.executionMode === "parallel"),
      "dispatch_to must stay parallel-safe",
    ).toBe(true);

    const members = await state.readMembers(TEST_UID, cid);
    expect(
      members.actors.some((a) => a.id === AGENT_ID && a.kind === "agent"),
    ).toBe(true);
    expect(
      members.actors.some((a) => a.id === otherId && a.kind === "agent"),
    ).toBe(true);

    const lines = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf-8",
      )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    expect(
      lines.some(
        (m: any) =>
          m.from === AGENT_ID && String(m.text || "").includes(WRITER_REPLY),
      ),
    ).toBe(true);
    expect(
      lines.some(
        (m: any) =>
          m.from === otherId && String(m.text || "").includes(REVIEWER_REPLY),
      ),
    ).toBe(true);
    expect(
      lines.some(
        (m: any) =>
          m.from === "commander" &&
          String(m.text || "").includes("combined handoff"),
      ),
    ).toBe(true);
  }, BUS_TEST_TIMEOUT_MS);

  // The user can talk to an agent directly — a user
  // message addressed to an agent runs that agent's top-level turn and the agent
  // delivers to the user, without the commander in the loop. This is runtime
  // routing (router default: user→commander, but an explicit @agent → that
  // agent), not a commander tool.
  it("user → agent direct (entry 2): a user @-addressed message runs the agent's top-level turn, the agent answers the user, and the commander never runs", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");

    const AGENT_REPLY =
      "DIRECT-AGENT-REPLY-3c8e: delivered straight to you, no commander involved.";
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: AGENT_REPLY },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    // User addresses the agent directly (entry 2).
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} handle this yourself`,
    });
    await waitForQuiescent(TEST_UID, cid);

    // 1) The agent ran a top-level turn (its persistent gmember session).
    const agentSid = state.buildGmemberSessionId(cid, AGENT_ID);
    expect(
      _recordedCalls.some((c) => c.sid === agentSid),
      "the agent should run a top-level turn",
    ).toBe(true);
    // 2) The agent answered the USER directly — its reply is a visible bubble.
    const lines = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf-8",
      )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    expect(
      lines.some(
        (m: any) =>
          m.from === AGENT_ID && String(m.text || "").includes(AGENT_REPLY),
      ),
      "the agent should post a visible reply to the user",
    ).toBe(true);

    // 3) The commander was NEVER involved — entry 2 bypasses it.
    const commanderSid = state.buildGconvSessionId(cid);
    expect(
      _recordedCalls.some((c) => c.sid === commanderSid),
      "the commander must not run for a direct user→agent message",
    ).toBe(false);

    // 4) The agent auto-joined the roster (so its bubble has attribution).
    const members = await state.readMembers(TEST_UID, cid);
    expect(
      members.actors.some((a) => a.id === AGENT_ID && a.kind === "agent"),
    ).toBe(true);
  }, BUS_TEST_TIMEOUT_MS);

  // Commander loop bubbles: a turn that dispatches a VISIBLE agent is split at
  // the dispatch boundary — pre-dispatch reasoning persists as its own `seg`
  // bubble, the agent's reply lands after it, and the post-handback synthesis is
  // a fresh `seg` bubble (so the loop reads correctly live AND on reload).
  it("commander loop bubbles: a visible dispatch splits the turn into seg bubbles ordered around the agent", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");

    const PRE = "Running the writer to draft this for you.";
    const SYN = "Based on the draft, here is my summary.";
    const AGENT_REPLY = "AGENT-SEG-7b1c: the full draft body.";

    _setScript(state.buildGconvSessionId(cid), [
      { type: "delta", text: PRE },
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: { to: AGENT_NAME, message: "draft it" },
      },
      { type: "delta", text: SYN },
      { type: "final", text: SYN },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: AGENT_REPLY },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "make me a draft",
    });
    await waitForQuiescent(TEST_UID, cid);

    const lines = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf-8",
      )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));

    const segs = lines
      .filter((m: any) => m.from === "commander" && m.seg !== undefined)
      .sort((a: any, b: any) => a.seg - b.seg);
    expect(
      segs.length,
      "commander turn should split into two seg bubbles",
    ).toBe(2);
    expect(segs[0].seg).toBe(0);
    expect(segs[0].text).toContain(PRE);
    expect(segs[1].seg).toBe(1);
    expect(segs[1].text).toContain(SYN);
    // The synthesis segment must NOT duplicate the pre-dispatch text on reload.
    expect(segs[1].text).not.toContain(PRE);

    // Persisted (= reload) order: pre-dispatch seg → agent bubble → synthesis seg.
    const agentMsg = lines.find(
      (m: any) =>
        m.from === AGENT_ID && String(m.text || "").includes(AGENT_REPLY),
    );
    expect(agentMsg, "agent bubble should persist").toBeTruthy();
    expect(lines.indexOf(segs[0])).toBeLessThan(lines.indexOf(agentMsg));
    expect(lines.indexOf(agentMsg)).toBeLessThan(lines.indexOf(segs[1]));
  }, BUS_TEST_TIMEOUT_MS);

  it.each(['overwrite', 'republish', 'lost snapshot', 'single turn'])(
    'archives the ordinary run anchor and declaration-time bytes through the real terminal (%s)', async mode => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const chats = await import('../../../../src/main/features/chats');
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const paths = await import('../../../../src/main/paths');
    const archive = await import('../../../../src/main/features/kb_task_auto_archive');
    const workspace = vi.spyOn(await import('../../../../src/main/features/user_workspace'), 'getWorkspacePath')
      .mockReturnValue(path.join(tmpDir, 'synthetic-workspace'));
    const index = vi.spyOn(await import('../../../../src/main/features/kb_indexer'), 'enqueue').mockImplementation(() => {});
    const cid = newCid();
    await chats.createConversation(TEST_UID, { conversationId: cid, title: '报销核对' });
    const text = '核对合成报销表';
    const run = await store.createRun({ uid: TEST_UID, cid, submittedText: text, memberAgentIds: [AGENT_ID],
      mentionAgentIds: mode === 'single turn' ? [] : [AGENT_ID], attachmentIds: ['claims.csv'] });
    if (!run) throw new Error('ordinary collaboration unavailable');
    const attachments = paths.chatAttachmentDir(TEST_UID, cid);
    fs.mkdirSync(attachments, { recursive: true });
    fs.writeFileSync(path.join(attachments, 'claims.csv'), '500');
    fs.writeFileSync(path.join(attachments, 'unused.csv'), 'other');
    const snapshots = await import('../../../../src/main/features/cogseed_backend/published-output-snapshots');
    const failure = mode === 'lost snapshot' ? vi.spyOn(snapshots, 'snapshotPublishedOutput').mockResolvedValueOnce(undefined) : undefined;
    const write = (name: string, body: string, declare: boolean) => ({
      type: '__a2_host_fixture__', run: async (owner: any) => {
        const file = path.join(owner.workingDir, name);
        fs.mkdirSync(owner.workingDir, { recursive: true });
        fs.writeFileSync(file, body);
        await owner.onFileWritten(file);
        if (!declare) return;
        if (failure && body === '500.00') {
          await expect(owner.onOutputsPublished([file])).rejects.toMatchObject({ code: 'E_OUTPUT_UNVERIFIED' });
        } else await owner.onOutputsPublished([file]);
      },
    });
    const single = mode === 'single turn';
    _setScript(state.buildGconvSessionId(cid), [
      write('first.csv', '500.00', true),
      write('first.csv', '512.00', false),
      ...(!single ? [
        { type: 'delta', text: '先交付清单。' },
        { type: '__call_tool__', name: 'dispatch_to', input: { to: AGENT_NAME, message: '复核合成金额', kstar: 'skip' } },
        write('first.csv', '568.00', mode === 'republish'),
        ...(mode === 'overwrite' ? [write('final.csv', 'final', true)] : []),
      ] : []),
      { type: 'final', text: '复核完成。' },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: 'final', text: '已复核。' }]);
    const receipts: any[] = [];
    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals(event => terminals.push(event));
    const stop = archive.startTaskAutoArchiveOrchestrator({
      archive: async input => {
        const receipt = await archive.archiveTaskConversationArtifacts(input);
        receipts.push({ input, receipt });
        return receipt;
      },
    });
    try {
      const anchor = await bus.enqueue({
        uid: TEST_UID, cid, fromActorId: 'user', text, runId: run.run_id,
        attachments: ['claims.csv'], forceTo: ['commander'], structuredUserSubmission: true,
        member_snapshot: { member_agent_ids: [AGENT_ID] },
      });
      await waitForQuiescent(TEST_UID, cid);
      await waitUntil(() => terminals.length > 0, 3000);
      expect(terminals.map(row => row.status)).toEqual(['completed']);
      expect(await waitUntil(() => receipts.length > 0, 3000)).toBe(true);
      expect(receipts).toHaveLength(1);
      const { input, receipt } = receipts[0];
      expect(input.runId).not.toBe(run.run_id);
      expect(input.anchorMessageId).toBe(anchor.id);
      const messages = await readConversationMessages(cid);
      const history = messages.filter(msg => msg.from === 'commander' && msg.produced?.length);
      expect(receipt?.failed).toEqual([]);
      const dir = path.join(paths.userContextsDir(TEST_UID), receipt.dir);
      if (failure) {
        expect(history).toEqual([]);
        expect(fs.readdirSync(dir)).toEqual(['claims.csv']);
        expect(index).toHaveBeenCalledTimes(1);
        return;
      }
      const early = history[0];
      expect(early).toMatchObject({ run_id: run.run_id, source_scope: { assistant_id: 'commander', workspace_id: null } });
      expect(early.produced.map((file: string) => path.basename(file))).toEqual(['first.csv']);
      expect(snapshots.isPublishedOutputSnapshot(TEST_UID, cid, early.produced[0])).toBe(true);
      expect(snapshots.isPublishedOutputSnapshot(TEST_UID, 'other-cid', early.produced[0])).toBe(false);
      expect(fs.readFileSync(early.produced[0], 'utf8')).toBe('500.00');
      expect(fs.readFileSync(path.join(dir, 'first.csv'), 'utf8')).toBe('500.00');
      const expected = ['claims.csv', 'first.csv'];
      if (mode === 'republish') {
        expected.push('first_v002.csv');
        expect(fs.readFileSync(history[1].produced[0], 'utf8')).toBe('568.00');
        expect(fs.readFileSync(path.join(dir, 'first_v002.csv'), 'utf8')).toBe('568.00');
      } else if (!single) expected.push('final.csv');
      expect(fs.readdirSync(dir).sort()).toEqual(expected.sort());
      expect(index).toHaveBeenCalledTimes(expected.length);
    } finally {
      failure?.mockRestore();
      stop();
      unsubscribe();
      index.mockRestore();
      workspace.mockRestore();
    }
  }, BUS_TEST_TIMEOUT_MS);

  it('commander loop bubbles: replays one full segment and preserves same-name files under their original actors', async () => {
    const cid = newCid();
    const state = await import('../../../../src/main/features/group_chat/state');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const prefix = '已查询'.repeat(400);
    const publish = (actor: string) => ({
      type: '__a2_host_fixture__', run: async (owner: any) => {
        const file = path.join(paths.userChatsDir(TEST_UID), cid, actor, 'report.md');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, actor);
        await owner.onFileWritten(file);
        await owner.onOutputsPublished([file, file]);
      },
    });
    _setScript(state.buildGconvSessionId(cid), [
      { type: 'delta', text: prefix },
      { type: '__call_tool__', name: 'dispatch_to', input: { to: AGENT_NAME, message: 'draft it' } },
      publish('commander'), { type: 'delta', text: prefix + '\n金额为1' },
      { type: 'final', text: prefix + '\n金额为120' },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      publish(AGENT_ID), { type: 'final', text: prefix + '到三笔记录' },
    ]);
    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: '核对' });
    await waitForQuiescent(TEST_UID, cid);
    const messages = await readConversationMessages(cid);
    const parts = messages.filter(m => m.seg !== undefined);
    expect(parts.map(m => m.text)).toEqual([prefix, '金额为120']);
    const tail = parts[1];
    const peer = messages.find(m => m.from === AGENT_ID && m.produced);
    expect(peer.text).toBe(prefix + '到三笔记录');
    for (const row of [tail, peer]) {
      expect(row.produced).toEqual([path.join(paths.userChatsDir(TEST_UID), cid, row.from, 'report.md')]);
    }
    const replay = { uid: TEST_UID, cid, fromActorId: tail.from, forceTo: tail.to, turn_id: tail.turn_id,
      messageId: tail.id, text: tail.text, seg: tail.seg, turn_end: tail.turn_end, produced: tail.produced };
    await bus.enqueue(replay);
    expect((await readConversationMessages(cid)).filter(m => m.id === tail.id)).toHaveLength(1);
    await expect(bus.enqueue({ ...replay, produced: peer.produced })).rejects.toThrow(/stable message id conflict/);
  }, BUS_TEST_TIMEOUT_MS);

  it('keeps only the post-dispatch business answer when adoption bookkeeping thinks and closes afterward', async () => {
    const cid = newCid();
    const state = await import('../../../../src/main/features/group_chat/state');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const pre = '先让写作助手形成草稿，这句话已经单独交付。';
    const answer = '根据草稿得到的完整最终建议。\n';
    const closing = '建议先落实第一项。';
    _setScript(state.buildGconvSessionId(cid), [
      { type: 'delta', text: pre },
      { type: '__call_tool__', name: 'dispatch_to', input: { to: AGENT_NAME, message: 'draft it' } },
      { type: 'delta', text: answer },
      { type: 'event', event: { stream: 'tool', data: { phase: 'end', name: 'report_ability_asset_usage' } } },
      { type: 'progress', origin: 'thinking', text: '仅做采用记账收尾。' },
      { type: 'delta', text: closing }, { type: 'final', text: closing },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: 'final', text: '助手的草稿正文。' }]);
    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: '请写草稿并给最终建议。' });
    await waitForQuiescent(TEST_UID, cid);
    const messages = await readConversationMessages(cid);
    const replies = messages.filter(message => message.from === 'commander');
    expect(replies).toHaveLength(2);
    expect(replies[0].text).toContain(pre);
    expect(replies[1].text).toBe(answer + closing);
    expect(replies[1].text).not.toContain(pre);
    expect(JSON.stringify(replies[1].process)).not.toContain(answer.trim());
  }, BUS_TEST_TIMEOUT_MS);

  // The inverse: an anonymous worker is the commander's invisible hands, so the
  // turn must NOT segment (no second bubble with nothing visible between).
  it("commander loop bubbles: an anonymous run_worker does NOT split the commander bubble", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");

    _setScript(state.buildGconvSessionId(cid), [
      { type: "delta", text: "Let me scan that." },
      {
        type: "__call_tool__",
        name: "run_worker",
        input: { task: "scan the workspace" },
      },
      { type: "delta", text: " Done — nothing notable." },
      { type: "final", text: "Let me scan that. Done — nothing notable." },
    ]);
    _setScript("gworker-*", [
      { type: "final", text: "worker scanned: empty." },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "scan it",
    });
    await waitForQuiescent(TEST_UID, cid);

    const lines = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf-8",
      )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));

    const commanderMsgs = lines.filter((m: any) => m.from === "commander" && !m.recall_projection_card);
    expect(
      commanderMsgs.length,
      "anonymous worker turn stays a single commander bubble",
    ).toBe(1);
    expect(
      commanderMsgs[0].seg,
      "no seg marker when nothing visible was dispatched",
    ).toBeUndefined();
  }, BUS_TEST_TIMEOUT_MS);

  // The user explicitly chooses the tutor. Interaction mode alone is insufficient.
  it("hand_off_to interactive agent: agent answers user, commander does not synthesize, floor moves to agent", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");

    // Seed an interactive tutor agent.
    const tutorId = "cafe12345678";
    const tutorName = "LearningTutor";
    const tutorDir = paths.agentDir(TEST_UID, tutorId);
    fs.mkdirSync(tutorDir, { recursive: true });
    fs.writeFileSync(
      path.join(tutorDir, "agent.json"),
      JSON.stringify({
        agent_id: tutorId,
        name: tutorName,
        description: "teaches",
        workflow: "teach",
        interactive: true,
        created_at: "t",
        updated_at: "t",
      }),
    );

    const TUTOR_REPLY =
      "TUTOR-7a2b: Lesson 1 — let us start with the core idea.";
    // Commander: narrate prep, then hand_off_to the tutor (terminal — NO synthesis script entry).
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "delta",
        text: "I prepared the material; handing you to the tutor.",
      },
      {
        type: "__call_tool__",
        name: "hand_off_to",
        input: { to: tutorName, message: "teach the user this paper" },
      },
      {
        type: "final",
        text: "I prepared the material; handing you to the tutor.",
      },
    ]);
    _setScript(state.buildGmemberSessionId(cid, tutorId), [
      { type: "final", text: TUTOR_REPLY },
    ]);

    const events: any[] = [];
    bus.subscribe(TEST_UID, cid, (ev) => events.push(ev));
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "Let LearningTutor take over this conversation",
    });
    await waitForQuiescent(TEST_UID, cid);

    const lines = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf-8",
      )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));

    // The tutor answered the user directly.
    expect(
      lines.some(
        (m: any) =>
          m.from === tutorId && String(m.text || "").includes(TUTOR_REPLY),
      ),
      "tutor should post a visible reply to the user",
    ).toBe(true);

    // The hand-off runs the tutor's turn
    // in-process (bypassing runTurn's start-of-turn state_changed), so without
    // surfacing it the renderer had nothing to paint between the commander's
    // narration and the tutor's first token. The nested dispatch must emit a
    // state_changed listing the tutor in `active_turns` — and the suspended
    // commander must be EXCLUDED from that same event (else the renderer seeds a
    // stray empty commander bubble above the tutor's reply).
    const tutorActive = events.filter(
      (e) =>
        e.type === "state_changed" &&
        Array.isArray(e.active_turns) &&
        e.active_turns.some((t: any) => t.actor === tutorId),
    );
    expect(
      tutorActive.length,
      "tutor must surface in active_turns for the thinking placeholder",
    ).toBeGreaterThan(0);
    expect(
      tutorActive.every((e: any) =>
        e.active_turns
          .filter((t: any) => t.actor === tutorId)
          .every(
            (t: any) => Number.isFinite(t.started_at_ms) && t.started_at_ms > 0,
          ),
      ),
      "nested active turns must expose a stable execution start for elapsed-time recovery",
    ).toBe(true);
    expect(
      tutorActive.every(
        (e: any) => !e.active_turns.some((t: any) => t.actor === "commander"),
      ),
      "the suspended commander must not co-appear in active_turns while the tutor runs",
    ).toBe(true);
    // Commander narrated its prep but did NOT synthesize on top (no "已完成"-style
    // second bubble). The only commander message is the pre-handoff narration —
    // and it must be NON-EMPTY: a trailing empty commander bubble (e.g. one that
    // only carried a produced-file chip) is the regression we are guarding.
    const commanderMsgs = lines.filter((m: any) => m.from === "commander" && !m.recall_projection_card);
    expect(
      commanderMsgs.length,
      "commander must not synthesize after hand-off",
    ).toBeLessThanOrEqual(1);
    expect(
      commanderMsgs.every((m: any) => String(m.text || "").trim().length > 0),
      "no empty trailing commander bubble after hand-off",
    ).toBe(true);
    // The floor moved to the tutor.
    const st = await state.readState(TEST_UID, cid);
    expect(st.active_recipient).toBe(tutorId);

    // A follow-up no-@ user message now routes to the tutor (not the commander).
    _setScript(state.buildGmemberSessionId(cid, tutorId), [
      { type: "final", text: "TUTOR-followup: good question about part 2." },
    ]);
    const commanderCallsBefore = _recordedCalls.filter(
      (c) => c.sid === state.buildGconvSessionId(cid),
    ).length;
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "I did not get part 2",
    });
    await waitForQuiescent(TEST_UID, cid);
    const tutorSid = state.buildGmemberSessionId(cid, tutorId);
    expect(
      _recordedCalls.some((c) => c.sid === tutorSid),
      "follow-up should run the tutor again",
    ).toBe(true);
    const commanderCallsAfter = _recordedCalls.filter(
      (c) => c.sid === state.buildGconvSessionId(cid),
    ).length;
    expect(
      commanderCallsAfter,
      "commander must NOT run for the no-@ follow-up while handed off",
    ).toBe(commanderCallsBefore);
  }, BUS_TEST_TIMEOUT_MS);

  it("hand_off_to after failed planning attempts leaves no empty commander tail", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");
    const specialistReply = "SPECIALIST-RESULT: review form is ready.";
    const toolEvent = (
      id: string,
      name: string,
      phase: "start" | "end",
      isError?: boolean,
    ) => ({
      type: "event",
      event: {
        stream: "tool",
        data: {
          id,
          name,
          phase,
          ...(isError === undefined ? {} : { isError }),
        },
      },
    });
    const contextProgress = (
      stream: "context" | "compaction",
      phase: string,
      text: string,
    ) => ({
      type: "progress",
      text,
      event: { stream, data: { phase } },
    });

    // Context compaction and failed planning calls must stay with the visible
    // pre-dispatch segment, without reviving an empty tail after hand_off_to.
    _setScript(state.buildGconvSessionId(cid), [
      contextProgress(
        "context",
        "active_process_compaction_start",
        "正在整理当前轮工具上下文...",
      ),
      contextProgress(
        "context",
        "active_process_compaction_done",
        "当前轮工具上下文整理完成",
      ),
      contextProgress("compaction", "done", "compacted 19480→2442 tokens"),
      toolEvent("plan-1", "manage_execution_plan", "start"),
      toolEvent("plan-1", "manage_execution_plan", "end", true),
      toolEvent("plan-2", "manage_execution_plan", "start"),
      toolEvent("plan-2", "manage_execution_plan", "end", true),
      {
        type: "delta",
        text: "资料搜集已基本完备，我来整合素材并交给 @Writer。",
      },
      toolEvent("plan-3", "manage_execution_plan", "start"),
      toolEvent("plan-3", "manage_execution_plan", "end", true),
      toolEvent("handoff-1", "hand_off_to", "start"),
      {
        type: "__call_tool__",
        name: "hand_off_to",
        input: { to: AGENT_NAME, message: "compose the video" },
      },
      toolEvent("handoff-1", "hand_off_to", "end", false),
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: specialistReply },
    ]);

    const events: any[] = [];
    bus.subscribe(TEST_UID, cid, (ev) => events.push(ev));
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "make the video",
    });
    await waitForQuiescent(TEST_UID, cid);

    const rows = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf8",
      )
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(
      rows.some(
        (row: any) => row.from === AGENT_ID && row.text === specialistReply,
      ),
    ).toBe(true);
    const commanderRows = rows.filter((row: any) => row.from === "commander" && !row.recall_projection_card);
    expect(
      commanderRows,
      "only the narrated pre-dispatch segment should persist",
    ).toHaveLength(1);
    expect(commanderRows[0].text).toContain("资料搜集已基本完备");
    expect(
      commanderRows[0].process.some(
        (item: any) => item.event?.stream === "compaction",
      ),
      "pre-dispatch compaction belongs to the pre-dispatch segment",
    ).toBe(true);
    expect(
      commanderRows[0].process.some(
        (item: any) => item.event?.data?.name === "manage_execution_plan",
      ),
      "pre-dispatch planning attempts belong to the pre-dispatch segment",
    ).toBe(true);
    expect(
      commanderRows.some((row: any) => !String(row.text || "").trim()),
      "terminal delivery must not persist an empty commander process/runtime record",
    ).toBe(false);
    expect(
      events.some(
        (ev) =>
          ev.type === "turn_silent" &&
          ev.actor === "commander" &&
          ev.reason === "terminal_handoff",
      ),
      "renderer must receive an explicit terminal-handoff cleanup signal",
    ).toBe(true);
  }, BUS_TEST_TIMEOUT_MS);

  it("terminal hand_off_to without narration is not resurrected by context compaction", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");

    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "progress",
        text: "compacted 19480→2442 tokens",
        event: {
          stream: "compaction",
          data: { tokensBefore: 19480, tokensAfter: 2442 },
        },
      },
      {
        type: "__call_tool__",
        name: "hand_off_to",
        input: { to: AGENT_NAME, message: "compose the video" },
      },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "SPECIALIST-RESULT: ready." },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "make the video",
    });
    await waitForQuiescent(TEST_UID, cid);

    const rows = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf8",
      )
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(rows.some((row: any) => row.from === AGENT_ID)).toBe(true);
    expect(
      rows.filter((row: any) => row.from === "commander" && !row.recall_projection_card),
      "compaction observability must not override an explicit terminal delivery",
    ).toEqual([]);
  }, BUS_TEST_TIMEOUT_MS);

  it("manual @ to another agent is one turn and preserves the selected responder", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");

    const tutorId = "a11122223333";
    const tutorName = "TutorA";
    const tutorDir = paths.agentDir(TEST_UID, tutorId);
    fs.mkdirSync(tutorDir, { recursive: true });
    fs.writeFileSync(
      path.join(tutorDir, "agent.json"),
      JSON.stringify({
        agent_id: tutorId,
        name: tutorName,
        description: "interactive tutor",
        workflow: "teach",
        interactive: true,
        created_at: "t",
        updated_at: "t",
      }),
    );

    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "hand_off_to",
        input: { to: tutorName, message: "teach this" },
      },
      { type: "final", text: "Over to TutorA." },
    ]);
    _setScript(state.buildGmemberSessionId(cid, tutorId), [
      { type: "final", text: "TutorA: ready." },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "接下来让TutorA接管对话",
    });
    await waitForQuiescent(TEST_UID, cid);
    expect((await state.readState(TEST_UID, cid)).active_recipient).toBe(
      tutorId,
    );

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "Writer: switching context." },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} quick aside`,
    });
    await waitForQuiescent(TEST_UID, cid);
    expect((await state.readState(TEST_UID, cid)).active_recipient).toBe(
      tutorId,
    );

    const tutorCallsBefore = _recordedCalls.filter(
      (c) => c.sid === state.buildGmemberSessionId(cid, tutorId),
    ).length;
    const writerCallsBefore = _recordedCalls.filter(
      (c) => c.sid === state.buildGmemberSessionId(cid, AGENT_ID),
    ).length;
    _setScript(state.buildGmemberSessionId(cid, tutorId), [
      { type: "final", text: "Tutor: still here." },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "continue with that",
    });
    await waitForQuiescent(TEST_UID, cid);

    const tutorCallsAfter = _recordedCalls.filter(
      (c) => c.sid === state.buildGmemberSessionId(cid, tutorId),
    ).length;
    const writerCallsAfter = _recordedCalls.filter(
      (c) => c.sid === state.buildGmemberSessionId(cid, AGENT_ID),
    ).length;
    expect(
      writerCallsAfter,
      "one-off agent must not get the next message",
    ).toBe(writerCallsBefore);
    expect(
      tutorCallsAfter,
      "the explicit responder gets the next message",
    ).toBe(tutorCallsBefore + 1);
  }, BUS_TEST_TIMEOUT_MS);

  // hand_off_to a NON-interactive agent: it answers the user (one-shot, saving the
  // commander's synthesis call), but the floor stays with the commander.
  it("hand_off_to non-interactive agent: one-shot answer, floor stays commander", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");

    const SPECIALIST_REPLY = "SPECIALIST-3c: here is the finished translation.";
    _setScript(state.buildGconvSessionId(cid), [
      { type: "delta", text: "Handing this to the specialist." },
      {
        type: "__call_tool__",
        name: "hand_off_to",
        input: { to: AGENT_NAME, message: "translate this" },
      },
      { type: "final", text: "Handing this to the specialist." },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: SPECIALIST_REPLY },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "translate this for me",
    });
    await waitForQuiescent(TEST_UID, cid);

    const lines = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf-8",
      )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    expect(
      lines.some(
        (m: any) =>
          m.from === AGENT_ID &&
          String(m.text || "").includes(SPECIALIST_REPLY),
      ),
      "specialist should answer the user directly",
    ).toBe(true);
    // Non-interactive → floor stays with the commander (absent).
    const st = await state.readState(TEST_UID, cid);
    expect(
      st.active_recipient,
      "non-interactive hand-off must not stick the floor",
    ).toBeUndefined();
  }, BUS_TEST_TIMEOUT_MS);

  // While an interactive agent holds the floor, emitting <handback /> returns the
  // floor to the commander and the marker is stripped from the visible reply.
  it("agent <handback /> while holding the floor returns control to the commander", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");

    const tutorId = "beef98765432";
    const tutorName = "CoachBot";
    const tutorDir = paths.agentDir(TEST_UID, tutorId);
    fs.mkdirSync(tutorDir, { recursive: true });
    fs.writeFileSync(
      path.join(tutorDir, "agent.json"),
      JSON.stringify({
        agent_id: tutorId,
        name: tutorName,
        description: "coaches",
        workflow: "coach",
        interactive: true,
        created_at: "t",
        updated_at: "t",
      }),
    );

    // 1) Commander hands off → floor = tutor.
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "hand_off_to",
        input: { to: tutorName, message: "coach the user" },
      },
      { type: "final", text: "Over to the coach." },
    ]);
    _setScript(state.buildGmemberSessionId(cid, tutorId), [
      { type: "final", text: "Welcome! What is your goal?" },
    ]);
    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "接下来由CoachBot和我沟通",
    });
    await waitForQuiescent(TEST_UID, cid);
    expect((await state.readState(TEST_UID, cid)).active_recipient).toBe(
      tutorId,
    );

    // 2) User follow-up (no @) routes to the tutor, which finishes + hands back.
    _setScript(state.buildGmemberSessionId(cid, tutorId), [
      {
        type: "final",
        text: "Great, you are all set. Good luck!\n<handback />",
      },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "thanks, that is all",
    });
    await waitForQuiescent(TEST_UID, cid);

    // Floor is back to the commander (absent).
    expect(
      (await state.readState(TEST_UID, cid)).active_recipient,
      "handback should return the floor to the commander",
    ).toBeUndefined();
    // The marker is stripped from the visible bubble.
    const lines = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf-8",
      )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const tutorMsgs = lines.filter((m: any) => m.from === tutorId);
    expect(
      tutorMsgs.some((m: any) => String(m.text || "").includes("<handback")),
      "the handback marker must not leak into the visible text",
    ).toBe(false);
  }, BUS_TEST_TIMEOUT_MS);

  it("interactive hand-off with resume wakes commander from a lightweight orchestration ledger", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");

    const coachId = "face55556666";
    const coachName = "ScenarioCoach";
    const coachDir = paths.agentDir(TEST_UID, coachId);
    fs.mkdirSync(coachDir, { recursive: true });
    fs.writeFileSync(
      path.join(coachDir, "agent.json"),
      JSON.stringify({
        agent_id: coachId,
        name: coachName,
        description: "elicits scenario details",
        workflow: "coach",
        interactive: true,
        created_at: "t",
        updated_at: "t",
      }),
    );

    const commanderSid = state.buildGconvSessionId(cid);
    _setScript(commanderSid, [
      { type: "delta", text: "I need the coach to gather the scenario first." },
      {
        type: "__call_tool__",
        name: "hand_off_to",
        input: {
          to: coachName,
          message: "Ask the user for the missing scenario details.",
          resume:
            "After ScenarioCoach hands back, synthesize the final multi-agent routing recommendation and mention any remaining risk.",
        },
      },
      { type: "final", text: "I need the coach to gather the scenario first." },
    ]);
    _setScript(state.buildGmemberSessionId(cid, coachId), [
      { type: "final", text: "What scenario should I optimize for?" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "接下来由ScenarioCoach和我沟通",
    });
    await waitForQuiescent(TEST_UID, cid);

    let st = await state.readState(TEST_UID, cid);
    expect(st.active_recipient).toBe(coachId);
    expect(st.orchestration_ledger?.owner_agent_id).toBe(coachId);
    expect(st.orchestration_ledger?.resume_instruction).toContain(
      "routing recommendation",
    );

    _setScript(state.buildGmemberSessionId(cid, coachId), [
      {
        type: "final",
        text: "The user wants normal chat prompts to trigger specialist routing when quality improves.\n<handback />",
      },
    ]);
    _setScript(commanderSid, [
      {
        type: "final",
        text: "RESUMED-COMMANDER: based on the scenario, keep routing quality-first and resume remaining synthesis.",
      },
    ]);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "场景是普通用户自然发消息，不会点名 agent",
    });
    await waitForQuiescent(TEST_UID, cid);

    st = await state.readState(TEST_UID, cid);
    expect(st.active_recipient).toBeUndefined();
    expect(st.orchestration_ledger).toBeUndefined();

    const resumeCall = _recordedCalls.find(
      (c) =>
        c.sid === commanderSid && c.message.includes("<orchestration-resume>"),
    );
    expect(resumeCall?.message).toContain(
      "normal chat prompts to trigger specialist routing",
    );
    expect(resumeCall?.message).toContain("routing recommendation");

    const lines = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf-8",
      )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    expect(
      lines.some(
        (m: any) =>
          m.dispatch === true &&
          m.to.includes("commander") &&
          String(m.model_text || "").includes("<orchestration-resume>"),
      ),
    ).toBe(true);
    expect(
      lines.some(
        (m: any) =>
          m.from === "commander" &&
          String(m.text || "").includes("RESUMED-COMMANDER"),
      ),
    ).toBe(true);
  }, BUS_TEST_TIMEOUT_MS);

  it("approved wake-gated interactive hand-off preserves resume and wakes commander on handback", async () => {
    process.env.COGSEED_P3394_WAKE_GATE = "1";
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");
    const wakeController =
      await import("../../../../src/main/features/p3394/wake-controller");
    const wakeService =
      await import("../../../../src/main/features/p3394/wake-service");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");

    const researcherId = "face90901111";
    const researcherName = "ResearchGateAgent";
    const researcherDir = paths.agentDir(TEST_UID, researcherId);
    fs.mkdirSync(researcherDir, { recursive: true });
    fs.writeFileSync(
      path.join(researcherDir, "agent.json"),
      JSON.stringify({
        agent_id: researcherId,
        name: researcherName,
        description: "collects research details",
        workflow: "research only",
        interactive: true,
        created_at: "t",
        updated_at: "t",
      }),
    );

    const commanderSid = state.buildGconvSessionId(cid);
    _setScript(commanderSid, [
      {
        type: "__call_tool__",
        name: "hand_off_to",
        input: {
          to: researcherName,
          message: "Collect the research inputs only, then hand back.",
          resume:
            "After ResearchGateAgent hands back, dispatch ContentWriter with the research summary.",
        },
      },
      { type: "final", text: "Waiting for wake approval." },
    ]);
    _setScript(state.buildGmemberSessionId(cid, researcherId), [
      {
        type: "final",
        text: "I have started collecting inputs; send the constraints.",
      },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "接下来由ResearchGateAgent和我沟通",
    });
    await waitForQuiescent(TEST_UID, cid);

    let st = await state.readState(TEST_UID, cid);
    expect(st.active_recipient).toBeUndefined();
    expect(st.orchestration_ledger).toBeUndefined();
    const [request] = await wakeService.listWakeRequests(TEST_UID, cid);
    expect(request?.status).toBe("pending");
    expect(request?.workflow_step_id).toMatch(/^wstep-/);
    expect(request?.source).toBe("hand_off_to");
    const pendingRun = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(
      pendingRun?.steps.find((step) => step.id === request?.workflow_step_id)
        ?.status,
    ).toBe("pending");
    expect(request?.behavior_scope).toEqual(
      expect.arrayContaining(["hand_off_to", "user_mention"]),
    );
    expect(request?.resume_instruction).toContain("dispatch ContentWriter");

    await wakeController.decideWakeRequest(TEST_UID, {
      requestId: request.id,
      decision: "approve",
    });
    await waitForQuiescent(TEST_UID, cid);

    const completedRun = await collaboration.readActiveWorkflowRun(
      TEST_UID,
      cid,
    );
    expect(
      completedRun?.steps.find((step) => step.id === request.workflow_step_id)
        ?.status,
    ).toBe("completed");
    st = await state.readState(TEST_UID, cid);
    expect(st.active_recipient).toBe(researcherId);
    expect(st.orchestration_ledger?.status).toBe("waiting_for_agent");
    expect(st.orchestration_ledger?.owner_agent_id).toBe(researcherId);
    expect(st.orchestration_ledger?.resume_instruction).toContain(
      "dispatch ContentWriter",
    );

    // The remainder of this legacy integration fixture intentionally drives
    // the historical in-process Agent test double so its scripted handback
    // assertions remain deterministic. Production cannot enable this bypass.
    process.env.COGSEED_P3394_WAKE_GATE = "0";
  process.env.COGSEED_LEGACY_RUN_WORKER_TEST = "0";

    _setScript(state.buildGmemberSessionId(cid, researcherId), [
      {
        type: "final",
        text: "Research summary: Raspberry Pi smart-home authentication and IDS evidence is ready.\n<handback />",
      },
    ]);
    _setScript(commanderSid, [
      {
        type: "final",
        text: "RESUMED-AFTER-WAKE: dispatching ContentWriter from the research summary.",
      },
    ]);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "constraints are confirmed",
    });
    await waitForQuiescent(TEST_UID, cid);

    st = await state.readState(TEST_UID, cid);
    expect(st.active_recipient).toBeUndefined();
    expect(st.orchestration_ledger).toBeUndefined();
    const resumeCall = _recordedCalls.find(
      (c) =>
        c.sid === commanderSid && c.message.includes("<orchestration-resume>"),
    );
    expect(resumeCall?.message).toContain(
      "Raspberry Pi smart-home authentication",
    );
    expect(resumeCall?.message).toContain("dispatch ContentWriter");
  }, BUS_TEST_TIMEOUT_MS);

  it("user explicitly returning to commander consumes an interrupted orchestration ledger", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");

    const coachId = "feed77778888";
    const coachName = "InterruptCoach";
    const coachDir = paths.agentDir(TEST_UID, coachId);
    fs.mkdirSync(coachDir, { recursive: true });
    fs.writeFileSync(
      path.join(coachDir, "agent.json"),
      JSON.stringify({
        agent_id: coachId,
        name: coachName,
        description: "interactive coach",
        workflow: "coach",
        interactive: true,
        created_at: "t",
        updated_at: "t",
      }),
    );

    const commanderSid = state.buildGconvSessionId(cid);
    _setScript(commanderSid, [
      {
        type: "__call_tool__",
        name: "hand_off_to",
        input: {
          to: coachName,
          message: "Gather the user scenario.",
          resume:
            "After InterruptCoach hands back, continue the commander synthesis.",
        },
      },
      { type: "final", text: "Over to the coach." },
    ]);
    _setScript(state.buildGmemberSessionId(cid, coachId), [
      { type: "final", text: "Tell me the scenario." },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "接下来由InterruptCoach和我沟通",
    });
    await waitForQuiescent(TEST_UID, cid);
    expect(
      (await state.readState(TEST_UID, cid)).orchestration_ledger?.status,
    ).toBe("waiting_for_agent");

    _setScript(commanderSid, [
      {
        type: "final",
        text: "INTERRUPTED-COMMANDER: paused the hand-off and handled your change.",
      },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "@commander 先暂停，直接说结论",
    });
    await waitForQuiescent(TEST_UID, cid);

    const st = await state.readState(TEST_UID, cid);
    expect(st.active_recipient).toBeUndefined();
    expect(st.orchestration_ledger).toBeUndefined();
  }, BUS_TEST_TIMEOUT_MS);

  it("non-interactive dispatch that blocks on an agent form resumes commander after submission", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const groupChat = await import("../../../../src/main/features/group_chat");
    const paths = await import("../../../../src/main/paths");

    const commanderSid = state.buildGconvSessionId(cid);
    const formPayload = {
      fields: [
        { id: "topic", label: "主题", type: "text", required: true },
        {
          id: "depth",
          label: "深度",
          type: "select",
          options: [
            { value: "q", label: "快速" },
            { value: "d", label: "深度" },
          ],
          default: "q",
        },
      ],
    };

    _setScript(commanderSid, [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: {
          to: AGENT_NAME,
          message: "Draft the report, asking for required inputs if missing.",
          resume:
            "After Writer completes the report from the submitted form, synthesize final recommendations.",
        },
      },
      { type: "final", text: "" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      {
        type: "final",
        text: `请确认参数。\n<agent-input-form>\n${JSON.stringify(formPayload)}\n</agent-input-form>`,
      },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "帮我写报告，缺参数就问",
    });
    await waitForQuiescent(TEST_UID, cid);

    let st = await state.readState(TEST_UID, cid);
    expect(st.orchestration_ledger?.status).toBe("waiting_for_form");
    expect(st.orchestration_ledger?.blocked_on).toBe("agent_form");
    expect(st.orchestration_ledger?.source_tool).toBe("dispatch_to");
    expect(st.orchestration_ledger?.resume_instruction).toContain(
      "synthesize final recommendations",
    );

    let lines = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf-8",
      )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const agentReply = lines.find((m: any) => m.from === AGENT_ID && m.form);
    expect(agentReply).toBeTruthy();
    expect(agentReply.form.form_id).toBe(st.orchestration_ledger?.form_id);

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      {
        type: "final",
        text: "FORM-COMPLETE: report drafted for topic=CogSeed, depth=deep.",
      },
    ]);
    _setScript(commanderSid, [
      {
        type: "final",
        text: "RESUMED-FORM-COMMANDER: final recommendations synthesized.",
      },
    ]);

    const submitRes = await groupChat.markFormSubmittedAndDispatch({
      userId: TEST_UID,
      cid,
      msgId: agentReply.id,
      formId: agentReply.form.form_id,
      values: { topic: "CogSeed", depth: "d" },
    });
    expect(submitRes.ok).toBe(true);
    const replay = await groupChat.send({
      userId: TEST_UID,
      cid,
      text: submitRes.submission!.text,
      recipient_agent_id: submitRes.submission!.agent_id,
      recipient_origin: "user_selection",
    });
    expect(replay.ok).toBe(true);
    await waitForQuiescent(TEST_UID, cid);

    st = await state.readState(TEST_UID, cid);
    expect(st.orchestration_ledger).toBeUndefined();
    const resumeCall = _recordedCalls.find(
      (c) =>
        c.sid === commanderSid && c.message.includes("<orchestration-resume>"),
    );
    expect(resumeCall?.message).toContain("FORM-COMPLETE");
    expect(resumeCall?.message).toContain("synthesize final recommendations");

    lines = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf-8",
      )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    expect(
      lines.some(
        (m: any) =>
          m.dispatch === true &&
          m.to.includes("commander") &&
          String(m.model_text || "").includes("<orchestration-resume>"),
      ),
    ).toBe(true);
    expect(
      lines.some(
        (m: any) =>
          m.from === "commander" &&
          String(m.text || "").includes("RESUMED-FORM-COMMANDER"),
      ),
    ).toBe(true);
  }, BUS_TEST_TIMEOUT_MS);
});



describe("group_chat bus integration › task terminal boundary", () => {
  it("emits one completed event only after the whole user-triggered run is quiescent", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) =>
      terminals.push(event),
    );

    _setScript(state.buildGconvSessionId(cid), [
      { type: "final", text: "done" },
    ]);
    const triggerMessage = await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "finish this task",
    });
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length === 1)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(terminals).toHaveLength(1);
    expect(terminals[0]).toMatchObject({
      user_id: TEST_UID,
      conversation_id: cid,
      status: "completed",
      anchor_message_id: triggerMessage.id,
      finished_message_id: expect.any(String),
    });
    expect(terminals[0].finished_message_id).not.toBe(triggerMessage.id);
    expect(terminals[0].finished_at_ms).toBeGreaterThanOrEqual(
      terminals[0].started_at_ms,
    );
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);

  it("freezes terminal provenance before releasing the active run", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) => terminals.push(event));

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "__wait_for_abort__" }]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: `@${AGENT_NAME} freeze this run` });
    expect(await waitUntil(() => !bus.isQuiescent(TEST_UID, cid))).toBe(true);
    const active = bus._cidStateForTest(TEST_UID, cid) as any;
    Object.assign(active.taskRun, {
      taskId: "task-frozen",
      requirementId: "requirement-frozen",
      projectionId: "projection-frozen",
      reuseTurnIds: ["receipt-turn-frozen"],
    });

    await bus.abort(TEST_UID, cid);
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length === 1)).toBe(true);

    expect(bus._cidStateForTest(TEST_UID, cid)?.taskRun).toBeUndefined();
    expect(terminals[0]).toMatchObject({
      task_id: "task-frozen",
      requirement_id: "requirement-frozen",
      projection_id: "projection-frozen",
      reuse_turn_ids: ["receipt-turn-frozen"],
    });
    expect(Object.isFrozen(terminals[0])).toBe(true);
    expect(Object.isFrozen(terminals[0].reuse_turn_ids)).toBe(true);
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);

  it("propagates reuse-turn truncation through a real aborted terminal cycle", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const KSTAR_MAX_REUSE_TURN_IDS = 200;
    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) =>
      terminals.push(event),
    );

    const retainedReuseTurnIds = Array.from(
      { length: KSTAR_MAX_REUSE_TURN_IDS },
      (_, index) => `turn-trunc-${String(index + 1).padStart(3, "0")}`,
    );

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "__wait_for_abort__" },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} run that truncates reuse turns`,
    });
    expect(await waitUntil(() => !bus.isQuiescent(TEST_UID, cid))).toBe(true);
    const active = bus._cidStateForTest(TEST_UID, cid) as any;
    Object.assign(active.taskRun, {
      reuseTurnIds: retainedReuseTurnIds,
      reuseTurnIdsTruncated: true,
    });

    await bus.abort(TEST_UID, cid);
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length === 1)).toBe(true);

    expect(terminals[0].reuse_turn_ids_truncated).toBe(true);
    expect(terminals[0].reuse_turn_ids).toEqual(retainedReuseTurnIds);
    expect(terminals[0].reuse_turn_ids.length).toBeLessThanOrEqual(
      KSTAR_MAX_REUSE_TURN_IDS,
    );
    expect(Object.isFrozen(terminals[0].reuse_turn_ids)).toBe(true);
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);

  it("classifies model errors as failed", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) =>
      terminals.push(event),
    );

    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "error",
        text: "provider unavailable",
        failureKind: "provider",
        failureCode: "upstream",
      },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "finish this task",
    });
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length === 1)).toBe(true);

    expect(terminals[0].status).toBe("failed");
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);

  it("classifies a persisted input form as waiting_input", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) =>
      terminals.push(event),
    );
    const formPayload = {
      fields: [{ id: "topic", label: "Topic", type: "text", required: true }],
    };

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "progress", origin: "thinking", text: "核对字段" },
      {
        type: "final",
        text: `Need one detail.\n<agent-input-form>\n${JSON.stringify(formPayload)}\n</agent-input-form>`,
      },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} start`,
    });
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length === 1)).toBe(true);

    expect(terminals[0].status).toBe("waiting_input");
    const reply = (await readConversationMessages(cid)).find(row => row.from === AGENT_ID && row.form);
    expect(reply).toMatchObject({ terminal_status: "waiting_input" });
    expect(reply.process.filter((entry: any) => entry.type === "turn")).toMatchObject([
      { turn: { status: "waiting_input" } },
    ]);
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);

  it("classifies an explicit commander input request as waiting_input", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) =>
      terminals.push(event),
    );

    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "final",
        text: '请选择论文类型和目标篇幅。\n<commander-result status="waiting_input" />',
      },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "帮我写一篇论文",
    });
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length === 1)).toBe(true);

    expect(terminals[0].status).toBe("waiting_input");
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);

  it("emits cancelled after a live run is stopped", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) =>
      terminals.push(event),
    );

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "__wait_for_abort__" },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} long task`,
    });
    expect(await waitUntil(() => !bus.isQuiescent(TEST_UID, cid))).toBe(true);
    await bus.abort(TEST_UID, cid);
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length === 1)).toBe(true);

    expect(terminals[0].status).toBe("cancelled");
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);

  it("restores persisted reuse turns when recovering a persisted user dispatch", async () => {
    const cid = newCid();
    const messageId = "msg-recovered-dispatch";
    const actionRequestId = "request-recovered-dispatch";
    const turnId = "recovered-dispatch-turn";
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const layout = await import("../../../../src/main/util/project-layout");
    const storage = await import("../../../../src/main/storage");
    const receipts = await import(
      "../../../../src/main/features/p3394/context-reuse-receipt"
    );
    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) =>
      terminals.push(event),
    );

    const persistedMessageTs = new Date().toISOString();
    const messageFile = layout.conversationMessageFile(TEST_UID, cid);
    fs.mkdirSync(path.dirname(messageFile), { recursive: true });
    await storage.appendJsonlAtomic(messageFile, {
      id: messageId,
      ts: persistedMessageTs,
      from: "user",
      to: [AGENT_ID],
      text: "resume the persisted task",
      action_request_id: actionRequestId,
    });
    expect(
      await waitUntil(() => Date.now() > Date.parse(persistedMessageTs)),
    ).toBe(true);
    const recoveredTargetSessionId = state.buildGmemberSessionId(cid, AGENT_ID);
    const receipt = await receipts.prepareReceipt(
      TEST_UID,
      {
        executionId: `turn-${turnId}`,
        targetSessionId: recoveredTargetSessionId,
        reusedRefs: ["asset:recovered@v1"],
        omittedRefs: [],
        permissionMode: "read-only",
        allowedScopes: ["cognition:projection"],
        boundary: "real",
      },
      { sessionId: recoveredTargetSessionId },
    );
    expect(Date.parse(receipt.createdAt)).toBeGreaterThan(
      Date.parse(persistedMessageTs),
    );
    expect(
      await waitUntil(() => Date.now() > Date.parse(receipt.createdAt)),
    ).toBe(true);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "recovered task completed" },
    ]);

    await expect(bus.recoverPersistedUserDispatch({
      uid: TEST_UID,
      cid,
      messageId,
      actionRequestId,
      recipientId: AGENT_ID,
      turnId,
    })).resolves.toMatchObject({ disposition: "redispatched" });
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length === 1)).toBe(true);

    expect(terminals[0].reuse_turn_ids).toEqual([turnId]);
    expect(terminals[0].started_at_ms).toBe(Date.parse(persistedMessageTs));
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);

  it("projects a recovered dispatch as a started+terminal pair with one run id", async () => {
    const cid = newCid();
    const messageId = "msg-recovered-analytics-pair";
    const actionRequestId = "request-recovered-analytics-pair";
    const turnId = "recovered-analytics-turn";
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const layout = await import("../../../../src/main/util/project-layout");
    const storage = await import("../../../../src/main/storage");
    const consent = await import(
      "../../../../src/main/features/product_analytics/consent"
    );
    const outbox = await import(
      "../../../../src/main/features/product_analytics/outbox"
    );
    const analyticsBoot = await import(
      "../../../../src/main/features/product_analytics/boot"
    );
    analyticsBoot.wireProductAnalyticsTerminals();
    consent.setAnalyticsConsentReader(async () => "granted");

    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) =>
      terminals.push(event),
    );

    const persistedMessageTs = new Date().toISOString();
    const messageFile = layout.conversationMessageFile(TEST_UID, cid);
    fs.mkdirSync(path.dirname(messageFile), { recursive: true });
    await storage.appendJsonlAtomic(messageFile, {
      id: messageId,
      ts: persistedMessageTs,
      from: "user",
      to: [AGENT_ID],
      text: "resume the persisted task",
      action_request_id: actionRequestId,
    });
    expect(
      await waitUntil(() => Date.now() > Date.parse(persistedMessageTs)),
    ).toBe(true);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "recovered task completed" },
    ]);

    await expect(bus.recoverPersistedUserDispatch({
      uid: TEST_UID,
      cid,
      messageId,
      actionRequestId,
      recipientId: AGENT_ID,
      turnId,
    })).resolves.toMatchObject({ disposition: "redispatched" });
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length === 1)).toBe(true);

    let events: any[] = [];
    const projected = await (async () => {
      const start = Date.now();
      while (Date.now() - start < 5_000) {
        events = (await outbox.listPending(TEST_UID)).map(
          (row) => row.event as any,
        );
        if (events.some((event) => event.event_kind === "root_run_terminal")) {
          return true;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return false;
    })();
    expect(projected).toBe(true);

    const started = events.filter(
      (event) => event.event_kind === "root_run_started",
    );
    const ended = events.filter(
      (event) => event.event_kind === "root_run_terminal",
    );
    expect(started).toHaveLength(1);
    expect(ended).toHaveLength(1);
    expect(started[0].root_run_id).toBe(terminals[0].run_id);
    expect(ended[0].root_run_id).toBe(terminals[0].run_id);
    // 补发的开始用持久化消息时间戳，与终态的 duration 口径一致。
    expect(started[0].occurred_at).toBe(
      new Date(terminals[0].started_at_ms).toISOString(),
    );

    consent.setAnalyticsConsentReader(null);
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);

  it("emits no analytics event for an external inbound run", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const consent = await import(
      "../../../../src/main/features/product_analytics/consent"
    );
    const outbox = await import(
      "../../../../src/main/features/product_analytics/outbox"
    );
    const analyticsBoot = await import(
      "../../../../src/main/features/product_analytics/boot"
    );
    analyticsBoot.wireProductAnalyticsTerminals();
    // 授权视为已开：本用例要证明的是「外部通道不发」，不是「没授权所以不发」。
    consent.setAnalyticsConsentReader(async () => "granted");

    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) =>
      terminals.push(event),
    );
    _setScript(state.buildGconvSessionId(cid), [
      { type: "final", text: "handled inbound message" },
    ]);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "a2a_cs_peer",
      text: "inbound from another agent",
      forceTo: ["commander"],
      externalInbound: true,
    });
    await waitForQuiescent(TEST_UID, cid);
    // 运行确实跑完了并产生终态，只是不产生任何 S6 事件。
    expect(await waitUntil(() => terminals.length === 1)).toBe(true);

    const events = (await outbox.listPending(TEST_UID)).map(
      (row) => row.event as any,
    );
    expect(events).toHaveLength(0);

    consent.setAnalyticsConsentReader(null);
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);

  it("emits an authoritative empty reuse turn list when a recovered dispatch has no receipt", async () => {
    const cid = newCid();
    const messageId = "msg-recovered-dispatch-no-receipt";
    const actionRequestId = "request-recovered-dispatch-no-receipt";
    const turnId = "recovered-dispatch-no-receipt-turn";
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const layout = await import("../../../../src/main/util/project-layout");
    const storage = await import("../../../../src/main/storage");
    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) =>
      terminals.push(event),
    );

    const messageFile = layout.conversationMessageFile(TEST_UID, cid);
    fs.mkdirSync(path.dirname(messageFile), { recursive: true });
    fs.writeFileSync(messageFile, '{bad\n' + '{"id":"later","from":"user"}\n'.repeat(100001) + '{bad\n');
    await storage.appendJsonlAtomic(messageFile, {
      id: messageId,
      ts: new Date().toISOString(),
      from: "user",
      to: [AGENT_ID],
      text: "resume the persisted task without any reuse receipt",
      action_request_id: actionRequestId,
    });
    // Deliberately no prepareReceipt for `turn-<turnId>`: recovery must then
    // resolve the reuse-turn list authoritatively to [] (receipt "not found")
    // instead of omitting the property from the terminal event.
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "recovered task completed" },
    ]);

    await expect(bus.recoverPersistedUserDispatch({
      uid: TEST_UID,
      cid,
      messageId,
      actionRequestId,
      recipientId: AGENT_ID,
      turnId,
    })).resolves.toMatchObject({ disposition: "redispatched" });
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length === 1)).toBe(true);

    expect(terminals[0]).toHaveProperty("reuse_turn_ids");
    expect(terminals[0].reuse_turn_ids).toEqual([]);
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);

  it("emits an authoritative empty reuse turn list when the recovered dispatch receipt targets a different session", async () => {
    const cid = newCid();
    const messageId = "msg-recovered-dispatch-mismatch";
    const actionRequestId = "request-recovered-dispatch-mismatch";
    const turnId = "recovered-dispatch-mismatch-turn";
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const layout = await import("../../../../src/main/util/project-layout");
    const storage = await import("../../../../src/main/storage");
    const receipts = await import(
      "../../../../src/main/features/p3394/context-reuse-receipt"
    );
    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) =>
      terminals.push(event),
    );

    const messageFile = layout.conversationMessageFile(TEST_UID, cid);
    fs.mkdirSync(path.dirname(messageFile), { recursive: true });
    await storage.appendJsonlAtomic(messageFile, {
      id: messageId,
      ts: new Date().toISOString(),
      from: "user",
      to: [AGENT_ID],
      text: "resume the persisted task with a mismatched receipt",
      action_request_id: actionRequestId,
    });
    // A receipt EXISTS for `turn-<turnId>` but targets the commander/gconv
    // session — NOT the recovered agent's member session. Such a receipt is
    // unusable for this run: recovery must treat it as authoritative-empty []
    // (never undefined → legacy taskRunId fallback with no marker).
    await receipts.prepareReceipt(
      TEST_UID,
      {
        executionId: `turn-${turnId}`,
        targetSessionId: `gconv-${cid}`,
        reusedRefs: ["asset:mismatched@v1"],
        omittedRefs: [],
        permissionMode: "read-only",
        allowedScopes: ["cognition:projection"],
        boundary: "real",
      },
      { sessionId: `gconv-${cid}` },
    );
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "recovered task completed despite mismatch" },
    ]);

    await expect(bus.recoverPersistedUserDispatch({
      uid: TEST_UID,
      cid,
      messageId,
      actionRequestId,
      recipientId: AGENT_ID,
      turnId,
    })).resolves.toMatchObject({ disposition: "redispatched" });
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length === 1)).toBe(true);

    expect(terminals[0]).toHaveProperty("reuse_turn_ids");
    expect(terminals[0].reuse_turn_ids).toEqual([]);
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);

  it("recovers each recipient of a persisted run retry with its stable turn and run configuration", async () => {
    const cid = newCid();
    const otherAgentId = "recover-second-agent";
    const messageId = "msg-recovered-run-retry";
    const actionRequestId = "request-recovered-run-retry";
    const firstTurnId = "turn-run-retry-first";
    const secondTurnId = "turn-run-retry-second";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const layout = await import("../../../../src/main/util/project-layout");
    const storage = await import("../../../../src/main/storage");
    const runStore = await import("../../../../src/main/features/group_chat/run_store");

    await seedAgent({ id: otherAgentId, name: "Recovery Reviewer" });
    const run = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "retry both unfinished members",
      memberAgentIds: [AGENT_ID, otherAgentId],
      mentionAgentIds: [AGENT_ID, otherAgentId],
      sourceConfigs: {
        internal: { model: "shared-retry-model" },
        [otherAgentId]: { model: "reviewer-retry-model", effort: "high" },
      },
    });
    expect(run).not.toBeNull();

    const messageFile = layout.conversationMessageFile(TEST_UID, cid);
    fs.mkdirSync(path.dirname(messageFile), { recursive: true });
    await storage.appendJsonlAtomic(messageFile, {
      id: messageId,
      ts: new Date().toISOString(),
      from: "user",
      to: [AGENT_ID, otherAgentId],
      text: "retry both unfinished members",
      model_text: "retry only the unfinished members",
      action_request_id: actionRequestId,
      run_id: run!.run_id,
      member_snapshot: {
        member_agent_ids: [AGENT_ID, otherAgentId],
        mention_agent_ids: [AGENT_ID, otherAgentId],
        external_agent_ids: [],
        execution_configs: run!.source_configs,
      },
    });
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "__wait_for_abort__" }]);
    _setScript(state.buildGmemberSessionId(cid, otherAgentId), [{ type: "__wait_for_abort__" }]);

    await expect(bus.recoverPersistedUserDispatch({
      uid: TEST_UID,
      cid,
      messageId,
      actionRequestId,
      recipientId: AGENT_ID,
      turnId: firstTurnId,
    })).resolves.toMatchObject({ disposition: "redispatched" });
    await expect(bus.recoverPersistedUserDispatch({
      uid: TEST_UID,
      cid,
      messageId,
      actionRequestId,
      recipientId: otherAgentId,
      turnId: secondTurnId,
    })).resolves.toMatchObject({ disposition: "redispatched" });

    expect(await waitUntil(() => {
      const runtime = (bus._cidStateForTest(TEST_UID, cid) as any)?.workers?.get("__runtime__");
      return runtime?.currentTurnId === firstTurnId && runtime?.queue?.length === 1;
    })).toBe(true);
    const live = bus._cidStateForTest(TEST_UID, cid) as any;
    const runtime = live.workers.get("__runtime__");
    expect(live.memberRunId).toBe(run!.run_id);
    expect(runtime.currentRunId).toBe(run!.run_id);
    expect(runtime.queue[0]).toMatchObject({
      turnId: secondTurnId,
      runId: run!.run_id,
      execConfig: { model: "reviewer-retry-model", effort: "high" },
    });
    const ledger = await runStore.readRun(TEST_UID, cid, run!.run_id);
    expect(ledger?.actors.find((actor) => actor.agent_id === AGENT_ID)?.dispatched)
      .toContain(firstTurnId);
    expect(ledger?.actors.find((actor) => actor.agent_id === otherAgentId)?.dispatched)
      .toContain(secondTurnId);
  }, BUS_TEST_TIMEOUT_MS);

  it("classifies and projects an external persisted recovery even without a run ledger", async () => {
    const cid = newCid();
    const externalId = "recovery-external-no-run";
    const messageId = "msg-recovery-external-no-run";
    const actionRequestId = "request-recovery-external-no-run";
    const turnId = "turn-recovery-external-no-run";
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const visibility = await import("../../../../src/main/features/group_chat/visibility");
    const layout = await import("../../../../src/main/util/project-layout");
    const storage = await import("../../../../src/main/storage");

    await seedAgent({
      id: externalId,
      name: "Recovery External Without Run",
      runtime: { kind: "p3394-gateway", cli: "codex" },
    });
    const msg: any = {
      id: messageId,
      ts: new Date().toISOString(),
      from: "user",
      to: [externalId],
      text: "recover only this visible task",
      model_text: "HOST-ONLY-NO-RUN-MODEL-TEXT",
      action_request_id: actionRequestId,
      attachments: ["/private/no-run/evidence.pdf"],
      references: [{
        source_cid: "private-cid",
        source_msg_id: "private-message",
        from_actor: "private-agent",
        from_name: "Private Agent",
        source_ts: new Date().toISOString(),
        text: "PRIVATE NO-RUN REFERENCE",
      }],
      use_selections: [{ kind: "skill", id: "private-no-run-skill" }],
      recall_citations: [{ asset_id: "private-no-run-memory" }],
      produced: ["/private/no-run/report.md"],
    };
    await storage.appendJsonlAtomic(layout.conversationMessageFile(TEST_UID, cid), msg);
    let recoveredItem: any = null;
    bus._setActorTurnPreBodyHookForTest(async (_runtime: any, actor: any, item: any) => {
      if (actor.id === externalId) recoveredItem = item;
    });
    localRunnerScripts.push([{ type: "__return__", status: "completed", output: "recovered" }]);

    await expect(bus.recoverPersistedUserDispatch({
      uid: TEST_UID,
      cid,
      messageId,
      actionRequestId,
      recipientId: externalId,
      turnId,
    })).resolves.toMatchObject({ disposition: "redispatched" });
    expect(await waitUntil(() => recoveredItem !== null)).toBe(true);

    const externalSlice = (await visibility.readSlice(TEST_UID, cid, externalId))
      .find((row: any) => row.id === messageId) as any;
    expect(externalSlice).toMatchObject({
      id: messageId,
      from: "user",
      to: [externalId],
      text: msg.text,
    });
    expect(recoveredItem).not.toHaveProperty("attachments");
    expect(recoveredItem).not.toHaveProperty("references");
    expect(recoveredItem).not.toHaveProperty("useSelections");
    for (const secret of [
      actionRequestId,
      "HOST-ONLY-NO-RUN-MODEL-TEXT",
      "/private/no-run",
      "PRIVATE NO-RUN REFERENCE",
      "private-no-run-skill",
      "private-no-run-memory",
    ]) {
      expect(JSON.stringify(externalSlice)).not.toContain(secret);
      expect(JSON.stringify(recoveredItem)).not.toContain(secret);
    }
    await waitForQuiescent(TEST_UID, cid);
  }, BUS_TEST_TIMEOUT_MS);

  it("tightens a run snapshot with live external classification for a dynamically admitted recovery actor", async () => {
    const cid = newCid();
    const externalId = "recovery-dynamic-external";
    const messageId = "msg-recovery-dynamic-external";
    const actionRequestId = "request-recovery-dynamic-external";
    const turnId = "turn-recovery-dynamic-external";
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const visibility = await import("../../../../src/main/features/group_chat/visibility");
    const layout = await import("../../../../src/main/util/project-layout");
    const storage = await import("../../../../src/main/storage");
    const runStore = await import("../../../../src/main/features/group_chat/run_store");

    await seedAgent({
      id: externalId,
      name: "Dynamically Admitted External",
      runtime: { kind: "p3394-gateway", cli: "codex" },
    });
    const run = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "initial internal run scope",
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [AGENT_ID],
      externalAgentIds: [],
      sourceConfigs: { internal: { model: "INTERNAL-FROZEN-MODEL-SENTINEL" } },
    });
    expect(run?.input_snapshot.external_agent_ids).toEqual([]);
    expect(run?.actors.find((actor) => actor.agent_id === externalId)).toBeUndefined();

    const msg: any = {
      id: messageId,
      ts: new Date().toISOString(),
      from: "user",
      to: [externalId],
      text: "recover the dynamically admitted fallback",
      model_text: "HOST-ONLY-DYNAMIC-MODEL-TEXT",
      run_id: run!.run_id,
      action_request_id: actionRequestId,
      attachments: ["/private/dynamic/evidence.pdf"],
      references: [{
        source_cid: "private-dynamic-cid",
        source_msg_id: "private-dynamic-message",
        from_actor: "private-peer",
        from_name: "Private Peer",
        source_ts: new Date().toISOString(),
        text: "PRIVATE DYNAMIC REFERENCE",
      }],
      use_selections: [{ kind: "skill", id: "private-dynamic-skill" }],
      recall_citations: [{ asset_id: "private-dynamic-memory" }],
    };
    await storage.appendJsonlAtomic(layout.conversationMessageFile(TEST_UID, cid), msg);
    let recoveredItem: any = null;
    bus._setActorTurnPreBodyHookForTest(async (_runtime: any, actor: any, item: any) => {
      if (actor.id === externalId) recoveredItem = item;
    });
    localRunnerScripts.push([{ type: "__return__", status: "completed", output: "recovered" }]);

    await expect(bus.recoverPersistedUserDispatch({
      uid: TEST_UID,
      cid,
      messageId,
      actionRequestId,
      recipientId: externalId,
      turnId,
    })).resolves.toMatchObject({ disposition: "redispatched" });
    expect(await waitUntil(() => recoveredItem !== null)).toBe(true);

    const externalSlice = (await visibility.readSlice(TEST_UID, cid, externalId))
      .find((row: any) => row.id === messageId) as any;
    expect(externalSlice).toMatchObject({
      id: messageId,
      from: "user",
      to: [externalId],
      text: msg.text,
      member_snapshot: { external_agent_ids: [externalId] },
    });
    expect(recoveredItem).not.toHaveProperty("execConfig");
    expect(recoveredItem).not.toHaveProperty("attachments");
    expect(recoveredItem).not.toHaveProperty("references");
    expect(recoveredItem).not.toHaveProperty("useSelections");
    for (const secret of [
      actionRequestId,
      "INTERNAL-FROZEN-MODEL-SENTINEL",
      "HOST-ONLY-DYNAMIC-MODEL-TEXT",
      "/private/dynamic",
      "PRIVATE DYNAMIC REFERENCE",
      "private-dynamic-skill",
      "private-dynamic-memory",
    ]) {
      expect(JSON.stringify(externalSlice)).not.toContain(secret);
      expect(JSON.stringify(recoveredItem)).not.toContain(secret);
    }
    const ledger = await runStore.readRun(TEST_UID, cid, run!.run_id);
    expect(ledger?.input_snapshot.external_agent_ids).toEqual([]);
    expect(ledger?.actors.find((actor) => actor.agent_id === externalId)?.dispatched)
      .toContain(turnId);
    await waitForQuiescent(TEST_UID, cid);
  }, BUS_TEST_TIMEOUT_MS);

  it("rebuilds a recovered external slice from authoritative run scope when the message has no snapshot", async () => {
    const cid = newCid();
    const externalId = "recovery-external-scope";
    const otherExternalId = "recovery-private-peer";
    const messageId = "msg-recovery-external-no-snapshot";
    const actionRequestId = "request-recovery-external-no-snapshot";
    const turnId = "turn-recovery-external-no-snapshot";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const visibility = await import("../../../../src/main/features/group_chat/visibility");
    const layout = await import("../../../../src/main/util/project-layout");
    const storage = await import("../../../../src/main/storage");
    const runStore = await import("../../../../src/main/features/group_chat/run_store");

    await seedAgent({
      id: externalId,
      name: "Recovery External",
      runtime: { kind: "p3394-gateway", cli: "codex", model_args: ["--model", "{model}"] },
    });
    const run = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "recover the external task",
      memberAgentIds: [],
      mentionAgentIds: [externalId],
      externalAgentIds: [externalId],
      sourceConfigs: { [externalId]: { model: "ledger-owned-model", effort: "high" } },
    });
    expect(run).not.toBeNull();

    const msg: any = {
      id: messageId,
      ts: new Date().toISOString(),
      from: "user",
      to: [externalId],
      text: "recover the external task",
      model_text: "HOST-ONLY-RECOVERY-MODEL-TEXT-SENTINEL",
      run_id: run!.run_id,
      action_request_id: actionRequestId,
      unknown_mentions: [otherExternalId],
      wake_requests: [{ id: "wake-private", agent_id: otherExternalId, source: "user_mention", objective: "private", status: "pending" }],
      p3394: { recipient_epochs: { [externalId]: 17, [otherExternalId]: 23, commander: 29 } },
      recall_citations: [{ asset_id: "private-memory", title: "private", type: "personal", version: "v1", scope: "personal", projection_id: "private-projection", match_method: "manual" }],
      space_asset_refs: [{ name: "private-space-asset", asset_type: "document" }],
      use_selections: [{ kind: "skill", id: "private-skill" }],
      produced: ["/private/host/path/report.md"],
      attachments: ["/private/host/path/evidence.pdf"],
      references: [{
        source_cid: "other-cid",
        source_msg_id: "other-message",
        from_actor: "other-agent",
        from_name: "Other Agent",
        source_ts: new Date().toISOString(),
        text: "private referenced text",
        attachments: [{ name: "other-cid-secret.pdf" }],
        produced: ["/private/host/path/other-report.md"],
      }],
      artifacts: [{ id: "private-artifact", title: "private", agent_id: "commander" }],
      // Intentionally no member_snapshot: recovery must use the run ledger.
    };
    await storage.appendJsonlAtomic(layout.conversationMessageFile(TEST_UID, cid), msg);
    let recoveredUseSelections: unknown = 'not-observed';
    bus._setActorTurnPreBodyHookForTest(async (_runtime: any, actor: any, item: any) => {
      if (actor.id === externalId) recoveredUseSelections = item.useSelections;
    });
    localRunnerScripts.push([{ type: "__return__", status: "completed", output: "recovered" }]);

    await expect(bus.recoverPersistedUserDispatch({
      uid: TEST_UID,
      cid,
      messageId,
      actionRequestId,
      recipientId: externalId,
      turnId,
    })).resolves.toMatchObject({ disposition: "redispatched" });

    const externalSlice = (await visibility.readSlice(TEST_UID, cid, externalId))
      .find((row: any) => row.id === messageId) as any;
    const commanderSlice = (await visibility.readSlice(TEST_UID, cid, state.COMMANDER_ID))
      .find((row: any) => row.id === messageId) as any;
    expect(externalSlice).toMatchObject({
      id: messageId,
      from: "user",
      to: [externalId],
      text: msg.text,
      p3394: { recipient_epochs: { [externalId]: 17 } },
      member_snapshot: {
        member_agent_ids: [externalId],
        external_agent_ids: [externalId],
        execution_configs: {
          [externalId]: { model: "ledger-owned-model", effort: "high" },
        },
      },
    });
    for (const secret of [
      run!.run_id,
      actionRequestId,
      otherExternalId,
      "private-memory",
      "private-space-asset",
      "private-skill",
      "/private/host/path",
      "private-artifact",
      "other-cid",
      "private referenced text",
      "other-cid-secret.pdf",
      "HOST-ONLY-RECOVERY-MODEL-TEXT-SENTINEL",
    ]) {
      expect(JSON.stringify(externalSlice)).not.toContain(secret);
    }
    expect(commanderSlice).toMatchObject({
      run_id: run!.run_id,
      action_request_id: actionRequestId,
      p3394: { recipient_epochs: msg.p3394.recipient_epochs },
      recall_citations: msg.recall_citations,
      space_asset_refs: msg.space_asset_refs,
      use_selections: msg.use_selections,
      produced: msg.produced,
      artifacts: msg.artifacts,
    });
    expect(await waitUntil(
      () => p3394GatewayCalls.some((call) => call.agent?.agent_id === externalId),
    )).toBe(true);
    expect(p3394GatewayCalls).toContainEqual(expect.objectContaining({
      agent: expect.objectContaining({ agent_id: externalId }),
      model: "ledger-owned-model",
      reasoningEffort: "high",
    }));
    const externalGatewayCall = p3394GatewayCalls.find(
      (call) => call.agent?.agent_id === externalId,
    );
    expect(recoveredUseSelections).toBeUndefined();
    expect(externalGatewayCall?.references).toBeUndefined();
    expect(JSON.stringify(externalGatewayCall?.prompt || '')).not.toContain('private-memory');
    expect(JSON.stringify(externalGatewayCall?.prompt || '')).not.toContain('/private/host/path');
    expect(JSON.stringify(externalGatewayCall?.prompt || '')).not.toContain('HOST-ONLY-RECOVERY-MODEL-TEXT-SENTINEL');
    await waitForQuiescent(TEST_UID, cid);
  }, BUS_TEST_TIMEOUT_MS);

  it("recovers an unmentioned run recipient through atomic dispatch admission", async () => {
    const cid = newCid();
    const messageId = "msg-recovery-unmentioned-member";
    const actionRequestId = "request-recovery-unmentioned-member";
    const turnId = "turn-recovery-unmentioned-member";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const layout = await import("../../../../src/main/util/project-layout");
    const storage = await import("../../../../src/main/storage");
    const runStore = await import("../../../../src/main/features/group_chat/run_store");
    const run = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "recover an accepted unmentioned member",
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [],
    });
    expect(run?.actors).toEqual([]);
    await storage.appendJsonlAtomic(layout.conversationMessageFile(TEST_UID, cid), {
      id: messageId,
      ts: new Date().toISOString(),
      from: "user",
      to: [AGENT_ID],
      text: "recover an accepted unmentioned member",
      action_request_id: actionRequestId,
      run_id: run!.run_id,
      member_snapshot: {
        member_agent_ids: [AGENT_ID],
        mention_agent_ids: [],
        external_agent_ids: [],
      },
    });
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "recovered unmentioned member completed" },
    ]);

    await expect(bus.recoverPersistedUserDispatch({
      uid: TEST_UID,
      cid,
      messageId,
      actionRequestId,
      recipientId: AGENT_ID,
      turnId,
    })).resolves.toMatchObject({ disposition: "redispatched" });
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => {
      const live = bus._cidStateForTest(TEST_UID, cid) as any;
      return live?.backgroundWrites?.size === 0;
    }, 2_000)).toBe(true);

    expect(await runStore.readRun(TEST_UID, cid, run!.run_id)).toMatchObject({
      status: "completed",
      actors: [expect.objectContaining({
        agent_id: AGENT_ID,
        terminal: "done",
        attempts: 1,
        dispatched: [turnId],
      })],
    });
    expect(await readConversationMessages(cid)).toContainEqual(
      expect.objectContaining({
        from: AGENT_ID,
        text: "recovered unmentioned member completed",
        turn_id: turnId,
        run_id: run!.run_id,
      }),
    );
  });

  it("does not dynamically admit a persisted recipient after its run stopped", async () => {
    const cid = newCid();
    const messageId = "msg-recovery-stopped-member";
    const actionRequestId = "request-recovery-stopped-member";
    const turnId = "turn-recovery-stopped-member";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const layout = await import("../../../../src/main/util/project-layout");
    const storage = await import("../../../../src/main/storage");
    const runStore = await import("../../../../src/main/features/group_chat/run_store");
    const run = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "do not recover a stopped member",
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [],
    });
    await runStore.stopRun(TEST_UID, cid, run!.run_id);
    await storage.appendJsonlAtomic(layout.conversationMessageFile(TEST_UID, cid), {
      id: messageId,
      ts: new Date().toISOString(),
      from: "user",
      to: [AGENT_ID],
      text: "do not recover a stopped member",
      action_request_id: actionRequestId,
      run_id: run!.run_id,
    });
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "MUST NOT RECOVER" },
    ]);

    await expect(bus.recoverPersistedUserDispatch({
      uid: TEST_UID,
      cid,
      messageId,
      actionRequestId,
      recipientId: AGENT_ID,
      turnId,
    })).resolves.toMatchObject({ disposition: "already-completed" });

    expect(_recordedCalls.filter((call) =>
      call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
    )).toHaveLength(0);
    expect(await runStore.readRun(TEST_UID, cid, run!.run_id)).toMatchObject({
      status: "stopped",
      actors: [],
    });
  });

  it("requires a selection for a duplicate roster mention without defaulting or partially routing", async () => {
    const cid = newCid();
    const { resolveEnqueueRecipients } = await import("../../../../src/main/features/group_chat/enqueue-recipients");
    const actors = ["aa", "bb"].map(id => ({ id, kind: "agent" as const, name: "复核", joined_at: "" }));
    const input = { cid, text: "@复核 @commander", fromActorId: "user" };
    for (const roster of [actors, [...actors].reverse()]) {
      const members = { actors: roster, version: 1 as const };
      await expect(resolveEnqueueRecipients(TEST_UID, input, members))
        .rejects.toMatchObject({ code: "E_AMBIGUOUS_RECIPIENT" });
      await expect(resolveEnqueueRecipients(TEST_UID, {
        ...input, userRoute: { origin: "user_selection", agentId: "aa" },
      }, members)).resolves.toMatchObject({ to: ["aa"] });
    }
  });

  it("does not redispatch a completed turn buried beyond 100,000 rows or a tombstoned source", async () => {
    const cid = newCid();
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const layout = await import("../../../../src/main/util/project-layout");
    const input = { uid: TEST_UID, cid, recipientId: AGENT_ID, turnId: "past-turn",
      messageId: "past-source", actionRequestId: "past-request" };
    const file = layout.conversationMessageFile(TEST_UID, cid);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const source = { id: input.messageId, from: "user", to: [AGENT_ID], action_request_id: input.actionRequestId };
    const end = { id: "past-answer", from: AGENT_ID, turn_id: input.turnId, turn_end: true };
    for (const damaged of ['{bad\n', '{"turn_end":true,\n', '{"id":"past-source",\n']) {
      fs.writeFileSync(file, JSON.stringify(source) + '\n' + damaged);
      await expect(bus.recoverPersistedUserDispatch(input)).rejects.toThrow("invalid JSONL record");
    }
    fs.writeFileSync(file, '{"turn_end":true,\n' + JSON.stringify(source) + '\n');
    await expect(bus.recoverPersistedUserDispatch(input)).rejects.toThrow("invalid JSONL record");
    fs.writeFileSync(file, [end, source].map(row => JSON.stringify(row)).join("\n") + "\n" +
      '{"id":"later","from":"user"}\n'.repeat(100001));
    await expect(bus.recoverPersistedUserDispatch(input)).resolves.toMatchObject({ disposition: "already-completed" });
    fs.appendFileSync(file, JSON.stringify({ ...source, deleted_at: "2026-01-01" }) + "\n");
    await expect(bus.recoverPersistedUserDispatch(input)).rejects.toThrow("dispatch claim");
  }, BUS_TEST_TIMEOUT_MS);

  it("recovers a persisted dispatch when the roster holds a member whose agent spec is gone", async () => {
    const cid = newCid();
    const staleAgentId = "recovery-stale-roster-member";
    const messageId = "msg-recovery-stale-roster";
    const actionRequestId = "request-recovery-stale-roster";
    const turnId = "turn-recovery-stale-roster";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const agents = await import("../../../../src/main/features/agents");
    const layout = await import("../../../../src/main/util/project-layout");
    const storage = await import("../../../../src/main/storage");

    // members.json is append-only: deleting an Agent leaves its roster entry
    // behind with no readable spec. Only the healthy recipient runs this
    // turn, so the stale name must not reject the whole recovery.
    await addAgentMember(cid, AGENT_ID, AGENT_NAME);
    await addAgentMember(cid, staleAgentId, "Deleted Member");
    expect(await agents.getAgentForChatDispatch(TEST_UID, staleAgentId)).toBeNull();

    const messageFile = layout.conversationMessageFile(TEST_UID, cid);
    fs.mkdirSync(path.dirname(messageFile), { recursive: true });
    await storage.appendJsonlAtomic(messageFile, {
      id: messageId,
      ts: new Date().toISOString(),
      from: "user",
      to: [AGENT_ID],
      text: "resume the persisted task with a stale roster member",
      action_request_id: actionRequestId,
    });
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "recovered despite the stale roster member" },
    ]);

    await expect(bus.recoverPersistedUserDispatch({
      uid: TEST_UID,
      cid,
      messageId,
      actionRequestId,
      recipientId: AGENT_ID,
      turnId,
    })).resolves.toMatchObject({ disposition: "redispatched" });
    await waitForQuiescent(TEST_UID, cid);

    expect(_recordedCalls.filter((call) =>
      call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
    )).toHaveLength(1);
    expect(await readConversationMessages(cid)).toContainEqual(
      expect.objectContaining({
        from: AGENT_ID,
        text: "recovered despite the stale roster member",
        turn_id: turnId,
      }),
    );
  }, BUS_TEST_TIMEOUT_MS);

  it("fails closed instead of queuing persisted recovery when the referenced run is unreadable", async () => {
    const cid = newCid();
    const messageId = "msg-recovery-corrupt-run";
    const actionRequestId = "request-recovery-corrupt-run";
    const turnId = "turn-recovery-corrupt-run";
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const layout = await import("../../../../src/main/util/project-layout");
    const storage = await import("../../../../src/main/storage");
    const runStore = await import("../../../../src/main/features/group_chat/run_store");
    const run = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "persisted work with a corrupt ledger",
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [AGENT_ID],
    });
    await storage.appendJsonlAtomic(layout.conversationMessageFile(TEST_UID, cid), {
      id: messageId,
      ts: new Date().toISOString(),
      from: "user",
      to: [AGENT_ID],
      text: "persisted work with a corrupt ledger",
      action_request_id: actionRequestId,
      run_id: run!.run_id,
    });
    fs.writeFileSync(runStore.runFileOf(TEST_UID, cid, run!.run_id), "{corrupt");

    await expect(bus.recoverPersistedUserDispatch({
      uid: TEST_UID,
      cid,
      messageId,
      actionRequestId,
      recipientId: AGENT_ID,
      turnId,
    })).rejects.toThrow(/run.*unavailable|ledger/i);

    const runtime = (bus._cidStateForTest(TEST_UID, cid) as any)?.workers?.get("__runtime__");
    expect(runtime?.currentTurnId).not.toBe(turnId);
    expect(runtime?.queue?.some((item: any) => item.turnId === turnId)).not.toBe(true);
  });

  it("reuses the same aggregate run id when the same persisted dispatch is recovered again", async () => {
    const cid = newCid();
    const messageId = "msg-stable-recovery";
    const actionRequestId = "request-stable-recovery";
    const turnId = "stable-recovery-turn";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const layout = await import("../../../../src/main/util/project-layout");
    const storage = await import("../../../../src/main/storage");
    const messageFile = layout.conversationMessageFile(TEST_UID, cid);
    fs.mkdirSync(path.dirname(messageFile), { recursive: true });
    const sourceMessage = {
      id: messageId,
      ts: "2026-09-10T00:00:00.000Z",
      from: "user",
      to: [AGENT_ID],
      text: "recover this exact dispatch",
      action_request_id: actionRequestId,
    };
    await storage.appendJsonlAtomic(messageFile, sourceMessage);

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "__wait_for_abort__" }]);
    await bus.recoverPersistedUserDispatch({ uid: TEST_UID, cid, messageId, actionRequestId, recipientId: AGENT_ID, turnId });
    expect(await waitUntil(() => !bus.isQuiescent(TEST_UID, cid))).toBe(true);
    const firstRunId = bus._cidStateForTest(TEST_UID, cid)?.taskRun?.runId;
    expect(firstRunId).toEqual(expect.any(String));

    await bus.dropConv(TEST_UID, cid);
    fs.writeFileSync(messageFile, `${JSON.stringify(sourceMessage)}\n`, "utf8");

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "__wait_for_abort__" }]);
    await bus.recoverPersistedUserDispatch({ uid: TEST_UID, cid, messageId, actionRequestId, recipientId: AGENT_ID, turnId });
    expect(await waitUntil(() => !bus.isQuiescent(TEST_UID, cid))).toBe(true);
    const secondRunId = bus._cidStateForTest(TEST_UID, cid)?.taskRun?.runId;

    expect(secondRunId).toBe(firstRunId);
  }, BUS_TEST_TIMEOUT_MS);

  it("does not assign a later run's receipt to a legacy unknown run by time-window scanning", async () => {
    const cid = newCid();
    const futureTurnId = "adjacent-future-turn";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const receipts = await import("../../../../src/main/features/p3394/context-reuse-receipt");
    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) => terminals.push(event));

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "__wait_for_abort__" }]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: `@${AGENT_NAME} legacy unknown run` });
    expect(await waitUntil(() => !bus.isQuiescent(TEST_UID, cid))).toBe(true);
    const first = bus._cidStateForTest(TEST_UID, cid) as any;
    first.taskRun.reuseTurnIds = undefined;
    await receipts.prepareReceipt(TEST_UID, {
      executionId: `turn-${futureTurnId}`,
      targetSessionId: `gconv-${cid}`,
      reusedRefs: ["asset:future@v1"],
      omittedRefs: [],
      permissionMode: "read-only",
      allowedScopes: ["cognition:projection"],
      boundary: "real",
    }, { sessionId: `gconv-${cid}` });

    await bus.abort(TEST_UID, cid);
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length === 1)).toBe(true);

    expect(terminals[0]).not.toHaveProperty("reuse_turn_ids");
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);

  it("keeps a released run's frozen terminal snapshot isolated from a later run's receipts", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const terminals: any[] = [];
    let releaseRun1Delivery: () => void = () => {};
    // The listener captures each terminal event synchronously, but keeps run
    // 1's delivery promise pending (the bus never awaits listener return
    // values) so run 2 can start and finish while run 1's delivery is still
    // held open. This is an explicit barrier, not a sleep. The race window
    // covered: run 2 records its receipts and emits its own terminal while run
    // 1's terminal delivery is still in the hands of a blocked listener. The
    // window NOT covered (deliberately excluded by the barrier): run 1's
    // dispatch itself happening after run 2 starts — we wait for run 1's
    // capture before starting run 2, and production dispatches synchronously
    // once the run is quiescent.
    const run1DeliveryHeld = new Promise<void>((resolve) => {
      releaseRun1Delivery = resolve;
    });
    const unsubscribe = bus.subscribeTaskTerminals((event) => {
      terminals.push(event);
      return terminals.length === 1 ? run1DeliveryHeld : undefined;
    });

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "__wait_for_abort__" },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} first isolated run`,
    });
    expect(await waitUntil(() => !bus.isQuiescent(TEST_UID, cid))).toBe(true);
    const run1 = bus._cidStateForTest(TEST_UID, cid) as any;
    expect(run1.taskRun).toBeTruthy();
    const run1Id = run1.taskRun.runId;
    Object.assign(run1.taskRun, { reuseTurnIds: ["turn-first-isolated-run"] });

    // Run 1 aborts and its terminal event is captured while its delivery stays
    // held open below; wait for the capture so run 2 cannot overtake run 1.
    await bus.abort(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length === 1, 10_000)).toBe(true);

    // Run 2 records its own receipt on a brand-new taskRun and aborts while
    // run 1's terminal delivery is still blocked.
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "__wait_for_abort__" },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} second isolated run`,
    });
    expect(await waitUntil(() => !bus.isQuiescent(TEST_UID, cid))).toBe(true);
    const run2 = bus._cidStateForTest(TEST_UID, cid) as any;
    expect(run2.taskRun).toBeTruthy();
    expect(run2.taskRun.runId).not.toBe(run1Id);
    Object.assign(run2.taskRun, { reuseTurnIds: ["turn-second-isolated-run"] });

    await bus.abort(TEST_UID, cid);
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length === 2, 10_000)).toBe(true);

    // Release run 1's delivery only after run 2 has fully aborted.
    releaseRun1Delivery();
    await run1DeliveryHeld;

    // The frozen snapshot handed to run 1's listener carries ONLY run 1's
    // receipt id; run 2's receipt id, recorded while that delivery was still
    // held open, must never leak into it.
    expect(terminals[0].reuse_turn_ids).toEqual(["turn-first-isolated-run"]);
    expect(terminals[0].reuse_turn_ids).not.toContain(
      "turn-second-isolated-run",
    );
    expect(terminals[1].reuse_turn_ids).toEqual(["turn-second-isolated-run"]);
    expect(terminals[1].reuse_turn_ids).not.toContain(
      "turn-first-isolated-run",
    );
    expect(terminals[1].run_id).not.toBe(terminals[0].run_id);
    expect(Object.isFrozen(terminals[0])).toBe(true);
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);

  it("preserves an explicitly empty reuse turn list on the terminal event", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) =>
      terminals.push(event),
    );

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "__wait_for_abort__" },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} wait without loading reusable context`,
    });
    expect(await waitUntil(() => !bus.isQuiescent(TEST_UID, cid))).toBe(true);
    const active = bus._cidStateForTest(TEST_UID, cid);
    expect(active?.taskRun).toBeTruthy();
    const { prepareReceipt } = await import(
      "../../../../src/main/features/p3394/context-reuse-receipt"
    );
    await prepareReceipt(
      TEST_UID,
      {
        executionId: "turn-legacy-recoverable",
        targetSessionId: `gconv-${cid}`,
        reusedRefs: ["asset:legacy@v1"],
        omittedRefs: [],
        permissionMode: "read-only",
        allowedScopes: ["cognition:projection"],
        boundary: "real",
      },
      { sessionId: `gconv-${cid}` },
    );

    await bus.abort(TEST_UID, cid);
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length === 1)).toBe(true);

    expect(terminals[0]).toHaveProperty("reuse_turn_ids");
    expect(terminals[0].reuse_turn_ids).toEqual([]);
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);
});

describe("group_chat bus integration › direct agent reply routing", () => {
  it("agent reply with explicit @user reaches subscribers and keeps the agent in-flight signal", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "@user 好的，我来帮你梳理需求。" },
    ]);

    const events: any[] = [];
    bus.subscribe(TEST_UID, cid, (ev) => events.push(ev));
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} 我想要开发一个软件`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const messageEvents = events.filter((e) => e.type === "message" && !e.msg?.recall_projection_card);
    expect(messageEvents).toHaveLength(2);
    const fromAgent = messageEvents.find((e) => e.msg.from === AGENT_ID);
    expect(fromAgent).toBeTruthy();
    expect(fromAgent.msg.to).toEqual(["user"]);
    expect(fromAgent.msg.text.startsWith("@user")).toBe(false);
    expect(fromAgent.msg.text).toContain("好的");

    const stateChanges = events.filter((e) => e.type === "state_changed");
    const sawAgentInFlight = stateChanges.some(
      (e) =>
        Array.isArray(e.state.in_flight) &&
        e.state.in_flight.includes(AGENT_ID),
    );
    expect(sawAgentInFlight).toBe(true);
  }, BUS_TEST_TIMEOUT_MS);

  it("agent reply \"@user 好的...\" persists as \"好的...\"", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "@user 好的，我来帮你梳理需求。😊" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} 开始`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const paths = await import("../../../../src/main/paths");
    const lines = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf-8",
      )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const agentMsg = lines.find((m) => m.from === AGENT_ID);
    expect(agentMsg).toBeTruthy();
    expect(agentMsg.to).toEqual(["user"]);
    expect(agentMsg.text).toBe("好的，我来帮你梳理需求。😊");
    expect(agentMsg.text.startsWith("@")).toBe(false);
  }, BUS_TEST_TIMEOUT_MS);

  it("mid-prose @user is stripped from agent replies because routing already lives in `to`", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "收到 @user，我会同步给 @user" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} 开始`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const paths = await import("../../../../src/main/paths");
    const lines = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf-8",
      )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const agentMsg = lines.find((m) => m.from === AGENT_ID);
    expect(agentMsg.text).not.toContain("@user");
    expect(agentMsg.text).toBe("收到，我会同步给");
  }, BUS_TEST_TIMEOUT_MS);

  it("agent reply with no @-mention routes to [user]", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "已完成。" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} 开始`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const paths = await import("../../../../src/main/paths");
    const lines = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf-8",
      )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const agentMsg = lines.find((m) => m.from === AGENT_ID);
    expect(agentMsg).toBeTruthy();
    expect(agentMsg.to).toEqual(["user"]);
  }, BUS_TEST_TIMEOUT_MS);

  it("agent reply with `@指挥官` routes to commander and wakes a commander turn", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "@指挥官 我这边卡住了，需要你协调。" },
    ]);
    _setScript(state.buildGconvSessionId(cid), [
      { type: "final", text: "收到。" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} 开始`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const paths = await import("../../../../src/main/paths");
    const lines = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf-8",
      )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const agentMsg = lines.find((m) => m.from === AGENT_ID);
    expect(agentMsg).toBeTruthy();
    expect(agentMsg.to).toEqual(["commander"]);
    expect(
      lines.some(
        (m) => m.from === "commander" && String(m.text || "").includes("收到"),
      ),
    ).toBe(true);
  }, BUS_TEST_TIMEOUT_MS);

  it("non-plan agent → user reply does NOT wake commander", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "已完成。" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} 开始`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const paths = await import("../../../../src/main/paths");
    const lines = fs
      .readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`),
        "utf-8",
      )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const nonRecallLines = lines.filter((line: any) => !line.recall_projection_card);
    expect(nonRecallLines).toHaveLength(2);
    expect(nonRecallLines[1]).toMatchObject({ from: AGENT_ID, to: ["user"] });
    expect(
      _recordedCalls.some((c) => c.sid === state.buildGconvSessionId(cid)),
    ).toBe(false);
    expect(lines.find((l: any) => l.text === "(no reply)")).toBeUndefined();
  }, BUS_TEST_TIMEOUT_MS);
});

describe("group_chat bus integration › nested workflow preparation", () => {
  it.each([
    ["dispatch_to", { to: AGENT_NAME, message: "Write the final strategy" }],
    ["hand_off_to", { to: AGENT_NAME, message: "Write the final strategy" }],
    ["run_worker named", { to: AGENT_NAME, task: "Write the final strategy" }],
    ["run_worker anonymous", { task: "Write the final strategy" }],
  ])(
    "%s blocks before nested inference when a dependency conflict is active",
    async (_name, input) => {
      const cid = newCid();
      const state =
        await import("../../../../src/main/features/group_chat/state");
      const collaboration =
        await import("../../../../src/main/features/group_chat/collaboration");
      const created = await collaboration.createWorkflowRun(TEST_UID, cid, {
        objective: "Write the final strategy",
        created_by: "commander",
      });
      await collaboration.applyContextPatch(TEST_UID, cid, created.context.id, {
        added_by: "reviewer",
        decisions_proposed: [
          { conflict_key: "market.entry_mode", text: "Use direct entry" },
        ],
      });
      await collaboration.applyContextPatch(TEST_UID, cid, created.context.id, {
        added_by: "writer",
        decisions_proposed: [
          { conflict_key: "market.entry_mode", text: "Use a local partner" },
        ],
      });

      _setScript(state.buildGconvSessionId(cid), [
        {
          type: "__call_tool__",
          name: input.to
            ? _name === "run_worker named"
              ? "run_worker"
              : _name
            : "run_worker",
          input: { ...input, context_dependencies: ["market.entry_mode"] },
        },
        { type: "final", text: "blocked dispatch acknowledged" },
      ]);
      await busOrEnqueue(TEST_UID, cid, "Write the final strategy");
      await waitForQuiescent(TEST_UID, cid);

      const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
      const step = run?.steps.find((candidate) =>
        candidate.context_dependencies?.includes("market.entry_mode"),
      );
      expect(step?.status).toBe("blocked");
      expect(step?.id).toMatch(/^wstep-/);
      expect(
        _recordedCalls.some(
          (call) =>
            call.sid.includes(AGENT_ID) || call.sid.startsWith("gworker-"),
        ),
      ).toBe(false);
      const toolName = input.to
        ? _name === "run_worker named"
          ? "run_worker"
          : _name
        : "run_worker";
      const toolResult = _recordedToolResults.find(
        (result) => result.name === toolName,
      );
      expect(toolResult?.content).toContain("dispatch_blocked_by_conflict");
      expect(toolResult?.content).toContain(step?.id);
    },
  );
});

describe("group_chat bus integration › run attribution", () => {
  it("durably admits an unmentioned member before queued execution", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const runStore =
      await import("../../../../src/main/features/group_chat/run_store");
    const run = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "dispatch an available but unmentioned member",
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [],
    });
    expect(run?.actors).toEqual([]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "member-only dispatch completed" },
    ]);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "run the available member",
      forceTo: [AGENT_ID],
      runId: run!.run_id,
    });
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => {
      const live = bus._cidStateForTest(TEST_UID, cid) as any;
      return live?.backgroundWrites?.size === 0;
    }, 2_000)).toBe(true);

    const stored = await runStore.readRun(TEST_UID, cid, run!.run_id);
    expect(stored?.actors).toEqual([
      expect.objectContaining({
        agent_id: AGENT_ID,
        terminal: "done",
        attempts: 1,
        dispatched: [expect.any(String)],
      }),
    ]);
    expect(await readConversationMessages(cid)).toContainEqual(
      expect.objectContaining({
        from: AGENT_ID,
        text: "member-only dispatch completed",
        run_id: run!.run_id,
      }),
    );
  });

  it("durably admits a dynamically selected fallback before nested execution", async () => {
    const cid = newCid();
    const fallbackId = "d6d6d6d6d6d6";
    const fallbackName = "DynamicFallback";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const runStore =
      await import("../../../../src/main/features/group_chat/run_store");
    await seedAgent({
      id: fallbackId,
      name: fallbackName,
      description: "recover dynamic fallback admission",
      workflow: "recover dynamic fallback admission",
    });
    await addAgentMember(cid, fallbackId, fallbackName);
    const run = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "recover with a dynamically selected fallback",
      memberAgentIds: [AGENT_ID, fallbackId],
      mentionAgentIds: [AGENT_ID],
    });
    expect(run?.actors.map((actor) => actor.agent_id)).toEqual([AGENT_ID]);
    installFirstAttemptCoordinatorAbort(bus);
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: {
          to: AGENT_NAME,
          message: "recover dynamic fallback admission",
        },
      },
      { type: "final", text: "fallback recovery complete" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "__wait_for_abort__" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "error", text: "retry failed" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, fallbackId), [
      { type: "final", text: "dynamic fallback executed" },
    ]);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "start dynamic recovery",
      forceTo: ["commander"],
      runId: run!.run_id,
    });
    await waitForQuiescent(TEST_UID, cid);

    const stored = await runStore.readRun(TEST_UID, cid, run!.run_id);
    expect(stored?.actors.find((actor) => actor.agent_id === fallbackId))
      .toMatchObject({ terminal: "done", attempts: 1 });
    expect(await readConversationMessages(cid)).toContainEqual(
      expect.objectContaining({
        from: fallbackId,
        text: "dynamic fallback executed",
        run_id: run!.run_id,
      }),
    );
  }, BUS_TEST_TIMEOUT_MS);

  it("does not add actors to stopped runs or revive removed actors", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const runStore =
      await import("../../../../src/main/features/group_chat/run_store");
    const stoppedRun = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "stopped dynamic admission",
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [],
    });
    await runStore.stopRun(TEST_UID, cid, stoppedRun!.run_id);
    const removedRun = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "removed dynamic admission",
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [],
    });
    await runStore.stopRun(TEST_UID, cid, removedRun!.run_id, {
      agentIds: [AGENT_ID],
      terminal: "removed",
      reason: "member_removed",
    });
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "MUST NOT EXECUTE" },
    ]);

    for (const runId of [stoppedRun!.run_id, removedRun!.run_id]) {
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: "user",
        text: "must remain stopped",
        forceTo: [AGENT_ID],
        runId,
      });
    }
    await waitForQuiescent(TEST_UID, cid);

    expect(_recordedCalls.filter((call) =>
      call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
    )).toHaveLength(0);
    expect((await runStore.readRun(TEST_UID, cid, stoppedRun!.run_id))?.actors)
      .toEqual([]);
    expect((await runStore.readRun(TEST_UID, cid, removedRun!.run_id))?.actors)
      .toEqual([
        expect.objectContaining({
          agent_id: AGENT_ID,
          terminal: "removed",
          attempts: 0,
          dispatched: [],
        }),
      ]);
  });

  it("rejects a run B dependency on run A's completed sequential prerequisite", async () => {
    const cid = newCid();
    const firstActorId = "e6e6e6e6e6e6";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    const runStore =
      await import("../../../../src/main/features/group_chat/run_store");
    const runA = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "run A prerequisite",
      memberAgentIds: [firstActorId],
      mentionAgentIds: [firstActorId],
    });
    const runB = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "run B must establish its own sequence",
      memberAgentIds: [firstActorId, AGENT_ID],
      mentionAgentIds: [firstActorId, AGENT_ID],
      requiresSequential: true,
    });
    const runAStep = await collaboration.prepareNestedDispatchStep(TEST_UID, cid, {
      objective: "isolate sequential dependency graphs",
      actor_id: firstActorId,
      source_tool: "dispatch_to",
      task: "complete run A prerequisite",
      group_chat_run_id: runA!.run_id,
    });
    await collaboration.startPreparedNestedDispatchStep(
      TEST_UID,
      cid,
      runAStep.step.id,
    );
    await collaboration.finishNestedDispatchStep(TEST_UID, cid, runAStep.step.id, {
      result: "run A prerequisite complete",
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: {
          to: AGENT_NAME,
          message: "run B second sequential step",
          depends_on: [runAStep.step.id],
        },
      },
      { type: "final", text: "run B cross-run dependency rejected" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "MUST NOT EXECUTE CROSS-RUN" },
    ]);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "attempt cross-run dependency reuse",
      forceTo: ["commander"],
      runId: runB!.run_id,
    });
    await waitForQuiescent(TEST_UID, cid);

    const toolResult = _recordedToolResults.find(
      (result) => result.name === "dispatch_to",
    );
    expect(JSON.parse(toolResult!.content)).toMatchObject({
      ok: false,
      status: "dispatch_blocked_by_dependencies",
      missing_dependencies: [runAStep.step.id],
    });
    expect(_recordedCalls.filter((call) =>
      call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
    )).toHaveLength(0);
    const workflow = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(workflow?.steps.find((step) =>
      step.group_chat_run_id === runB!.run_id,
    )).toMatchObject({ status: "pending" });
  });

  it("keeps an active Commander workflow on run A when run B arrives mid-turn", async () => {
    const cid = newCid();
    const fallbackId = "c6c6c6c6c6c6";
    const fallbackName = "Task6Fallback";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    const runStore =
      await import("../../../../src/main/features/group_chat/run_store");

    await seedAgent({
      id: fallbackId,
      name: fallbackName,
      description: "recover architecture review implementation",
      workflow: "recover architecture review implementation",
    });
    await addAgentMember(cid, fallbackId, fallbackName);

    const runA = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "run A architecture review",
      memberAgentIds: [AGENT_ID, fallbackId],
      mentionAgentIds: [AGENT_ID, fallbackId],
      requiresSequential: true,
    });
    const runB = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: "run B separate work",
      memberAgentIds: [AGENT_ID, fallbackId],
      mentionAgentIds: [fallbackId, AGENT_ID],
      requiresSequential: true,
    });
    expect(runA).not.toBeNull();
    expect(runB).not.toBeNull();

    let commanderPaused = false;
    let releaseCommander!: () => void;
    const commanderGate = new Promise<void>((resolve) => {
      releaseCommander = resolve;
    });
    installFirstAttemptCoordinatorAbort(bus);
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "delta",
        text: "Run A planning",
        async afterYield() {
          commanderPaused = true;
          await commanderGate;
        },
      },
      {
        type: "__drain_steer__",
        beforeDrain() {
          const runtime = (bus._cidStateForTest(TEST_UID, cid) as any)
            ?.workers?.get("__runtime__");
          runtime.currentRunId = runB!.run_id;
        },
      },
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: {
          to: AGENT_NAME,
          message: "recover architecture review implementation",
        },
      },
      { type: "final", text: "Run A complete" },
    ]);
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: {
          to: fallbackName,
          message: "run B independent work",
        },
      },
      { type: "final", text: "Run B complete" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "__wait_for_abort__" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "error", text: "Run A retry failed" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, fallbackId), [
      { type: "final", text: "Run A fallback completed" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, fallbackId), [
      { type: "final", text: "Run B executed independently" },
    ]);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "start run A",
      forceTo: ["commander"],
      runId: runA!.run_id,
    });
    expect(await waitUntil(() => commanderPaused, 2_000)).toBe(true);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "queue run B",
      forceTo: ["commander"],
      runId: runB!.run_id,
    });
    releaseCommander();
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => {
      const live = bus._cidStateForTest(TEST_UID, cid) as any;
      return live?.backgroundWrites?.size === 0;
    }, 2_000)).toBe(true);

    const workflow = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    const step = workflow?.steps.find(
      (candidate) => candidate.dispatch_intent === "recover architecture review implementation",
    );
    expect(step).toMatchObject({
      group_chat_run_id: runA!.run_id,
      status: "completed",
    });
    expect(step?.attempts?.map((attempt) => attempt.actor_id)).toEqual([
      AGENT_ID,
      AGENT_ID,
      fallbackId,
    ]);

    const storedRunA = await runStore.readRun(TEST_UID, cid, runA!.run_id);
    const storedRunB = await runStore.readRun(TEST_UID, cid, runB!.run_id);
    expect(storedRunA?.corrections).toBe(0);
    expect(storedRunA?.actors.find((actor) => actor.agent_id === AGENT_ID)?.dispatched)
      .toHaveLength(2);
    expect(storedRunA?.actors.find((actor) => actor.agent_id === fallbackId))
      .toMatchObject({ terminal: "done", attempts: 1 });
    expect(_recordedSteers).toEqual([[]]);
    expect(storedRunB).toMatchObject({
      status: "failed",
      corrections: 0,
      summary: {
        contributed: [expect.objectContaining({ agent_id: fallbackId })],
        missing: [expect.objectContaining({
          agent_id: AGENT_ID,
          reason: "no_terminal",
        })],
      },
    });
    expect(storedRunB?.actors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        agent_id: fallbackId,
        terminal: "done",
        attempts: 1,
        dispatched: [expect.any(String)],
      }),
      expect.objectContaining({
        agent_id: AGENT_ID,
        // 收口后不再残留 pending：从未派发的成员落成 blocked(no_terminal)，
        // 才会进入「只重试未完成」的覆盖范围（run_store.finalizeRun）。
        terminal: "blocked",
        reason: "no_terminal",
        attempts: 0,
        dispatched: [],
      }),
    ]));
    const rows = await readConversationMessages(cid);
    expect(rows).toContainEqual(expect.objectContaining({
      from: fallbackId,
      text: "Run B executed independently",
      run_id: runB!.run_id,
    }));
  }, BUS_TEST_TIMEOUT_MS);
});

async function busOrEnqueue(
  uid: string,
  cid: string,
  text: string,
): Promise<void> {
  const bus = await import("../../../../src/main/features/group_chat/bus");
  await bus.enqueue({ uid, cid, fromActorId: "user", text });
}

describe("group_chat bus integration › anonymous context patch", () => {
  it("applies an anonymous worker context patch without adding a roster member or exposing the patch wrapper", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    const members =
      await import("../../../../src/main/features/group_chat/state");
    const created = await collaboration.createWorkflowRun(TEST_UID, cid, {
      objective: "Collect research evidence",
      created_by: "commander",
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: { task: "Collect evidence" },
      },
      { type: "final", text: "Commander synthesis" },
    ]);
    _setScript("gworker-*", [
      {
        type: "final",
        text: "Evidence found.\n<context-patch>{\"facts_add\":[{\"text\":\"Anonymous worker found evidence\"}]}</context-patch>",
      },
    ]);
    await busOrEnqueue(TEST_UID, cid, "Collect research evidence");
    await waitForQuiescent(TEST_UID, cid);

    const context = await collaboration.readSharedTaskContext(
      TEST_UID,
      cid,
      created.context.id,
    );
    expect(context?.facts.map((item) => item.text)).toContain(
      "Anonymous worker found evidence",
    );
    const roster = await members.readMembers(TEST_UID, cid);
    expect(roster.actors.some((actor) => actor.kind === "worker")).toBe(false);
    const messages = await (
      await import("../../../../src/main/storage")
    ).readJsonl<any>(
      path.join(
        (await import("../../../../src/main/paths")).userChatsDir(TEST_UID),
        `${cid}.jsonl`,
      ),
    );
    expect(
      messages.some((message: any) =>
        String(message.text || "").includes("<context-patch>"),
      ),
    ).toBe(false);
  });
});

describe("group_chat bus integration › anonymous resume", () => {
  it("resumes the same anonymous workflow step through the real run_worker tool path", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const firstRun = await collaboration.createWorkflowRun(TEST_UID, cid, {
      objective: "Anonymous resume task",
      created_by: "commander",
    });
    await collaboration.applyContextPatch(TEST_UID, cid, firstRun.context.id, {
      added_by: "reviewer",
      decisions_proposed: [
        { conflict_key: "market.entry_mode", text: "Use direct entry" },
      ],
    });
    await collaboration.applyContextPatch(TEST_UID, cid, firstRun.context.id, {
      added_by: "writer",
      decisions_proposed: [
        { conflict_key: "market.entry_mode", text: "Use a local partner" },
      ],
    });

    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: {
          task: "Resume anonymous work",
          context_dependencies: ["market.entry_mode"],
        },
      },
      { type: "final", text: "blocked" },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "Anonymous resume task",
    });
    await waitForQuiescent(TEST_UID, cid);

    const blockedResult = _recordedToolResults.find(
      (result) => result.name === "run_worker",
    );
    const blockedPayload = JSON.parse(blockedResult!.content);
    const workflowStepId = blockedPayload.workflow_step_id as string;
    const resumeToken = blockedPayload.resume_token as string;
    expect(blockedPayload.status).toBe("dispatch_blocked_by_conflict");
    expect(resumeToken).toMatch(/^wcap-/);

    const current = await collaboration.readActiveSharedTaskContext(
      TEST_UID,
      cid,
    );
    const conflict = current!.conflicts[0];
    const selected = current!.proposals.find(
      (proposal) => proposal.text === "Use a local partner",
    )!;
    await collaboration.resolveContextConflictById(
      TEST_UID,
      cid,
      current!.id,
      conflict.id,
      {
        decision: "accept",
        selected_proposal_ids: [selected.id],
        text: selected.text,
        resolved_by: "commander",
      },
    );

    _recordedToolResults.length = 0;
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: {
          task: "Resume anonymous work",
          context_dependencies: ["market.entry_mode"],
          resume_step_id: workflowStepId,
          resume_token: resumeToken,
        },
      },
      { type: "final", text: "resumed" },
    ]);
    _setScript("gworker-*", [
      { type: "final", text: "anonymous resumed result" },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "Resume anonymous work now",
    });
    await waitForQuiescent(TEST_UID, cid);

    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(run?.steps).toHaveLength(1);
    expect(run?.steps[0]).toMatchObject({
      id: workflowStepId,
      status: "completed",
    });
    expect(_recordedCalls.some((call) => call.sid.startsWith("gworker-"))).toBe(
      true,
    );
  });
});

describe("group_chat bus integration › Commander KSTAR dispatch narration", () => {
  it("declares task, plan, and expected result only after wake authorization", async () => {
    process.env.COGSEED_P3394_WAKE_GATE = "1";
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");
    const wakeController = await import("../../../../src/main/features/p3394/wake-controller");
    const wakeService = await import("../../../../src/main/features/p3394/wake-service");
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: {
          to: AGENT_NAME,
          message: "调研 Codex Work Buddy 前端 UI 并写优化需求文档",
          kstar: "required",
          kstar_reason: "这是面向后续设计的正式调研交付物",
          kstar_expectation: {
            task: "调研 Codex Work Buddy 前端 UI 并写优化需求文档",
          },
        },
      },
      { type: "final", text: "等待 Agent 唤醒授权。" },
    ]);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "让 Hermes 调研 Codex Work Buddy 前端 UI。",
    });
    await waitForQuiescent(TEST_UID, cid);

    const readLines = () => fs
      .readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), "utf-8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(readLines().some((message: any) => message.kstar_dispatch_narration)).toBe(false);

    const [request] = await wakeService.listWakeRequests(TEST_UID, cid);
    expect(request).toMatchObject({ status: "pending", agent_id: AGENT_ID });
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "HERMES-RESULT" },
    ]);
    await expect(wakeController.decideWakeRequest(TEST_UID, { requestId: request!.id, decision: "approve" })).resolves.toMatchObject({ ok: true, dispatched: true });
    await waitForQuiescent(TEST_UID, cid);

    const lines = readLines();
    const narrationIndex = lines.findIndex((message: any) => message.kstar_dispatch_narration);
    const dispatchIndex = lines.findIndex((message: any) => message.from === "commander" && message.to?.includes(AGENT_ID) && String(message.text || "").includes("调研 Codex Work Buddy"));
    expect(narrationIndex).toBeGreaterThanOrEqual(0);
    expect(dispatchIndex).toBeGreaterThan(narrationIndex);
    const narration = lines[narrationIndex];
    expect(narration.from).toBe("commander");
    expect(narration.text).toContain("调研 Codex Work Buddy 前端 UI 并写优化需求文档");
    expect(narration.text).toContain("执行计划");
    expect(narration.text).toContain("预期结果");
    expect(narration.kstar_dispatch_narration).toMatchObject({ target_agent_id: AGENT_ID });
  }, BUS_TEST_TIMEOUT_MS);
});

describe("group_chat bus integration › wake-gated dispatch continuation", () => {
  it("emits KSTAR provenance on the terminal event for an approved dispatch_to Agent", async () => {
    process.env.COGSEED_P3394_WAKE_GATE = "1";
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const wakeController = await import("../../../../src/main/features/p3394/wake-controller");
    const wakeService = await import("../../../../src/main/features/p3394/wake-service");

    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: {
          to: AGENT_NAME,
          message: "Audit the paper",
          kstar: "required",
          kstar_reason: "The audit contributes evidence to the collaboration.",
          kstar_expectation: {
            task: "Audit the paper",
            action_hat: "Produce an audit result",
            result_hat: "Reviewable audit evidence",
          },
        },
      },
      { type: "final", text: "Waiting for Agent approval." },
    ]);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "Audit this paper, then have Codex review the result.",
    });
    await waitForQuiescent(TEST_UID, cid);

    const [request] = await wakeService.listWakeRequests(TEST_UID, cid);
    expect(request).toMatchObject({
      source: "dispatch_to",
      status: "pending",
      workflow_step_id: expect.stringMatching(/^wstep-/),
    });
    const confirmationSnapshot = {
      projection_id: "proj-wake-approved",
      wake_request_id: request!.id,
      projection_status: "confirmed" as const,
      confirmed_at: new Date().toISOString(),
      asset_ids: [],
      asset_versions: {},
      task_run_id: "task-wake-approved",
      conversation_id: cid,
    };
    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) => terminals.push(event));

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "HERMES-AUDIT-RESULT" },
    ]);
    _setScript(state.buildGconvSessionId(cid), [
      { type: "final", text: "CODEX-REVIEW-RESULT" },
    ]);

    const approved = await wakeController.decideWakeRequest(TEST_UID, {
      requestId: request!.id,
      decision: "approve",
      assetConfirmationSnapshot: confirmationSnapshot,
    });
    expect(approved).toMatchObject({ ok: true, dispatched: true });
    await waitForQuiescent(TEST_UID, cid);

    expect(await waitUntil(() => terminals.length === 1)).toBe(true);
    expect(terminals).toHaveLength(1);
    expect(terminals[0]).toMatchObject({
      status: "completed",
      projection_id: confirmationSnapshot.projection_id,
      wake_request_id: request!.id,
      logical_run_id: confirmationSnapshot.task_run_id,
      execution_id: request!.id,
    });
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);

  it("resumes Commander after an approved dispatch_to Agent completes without an explicit resume", async () => {
    process.env.COGSEED_P3394_WAKE_GATE = "1";
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");
    const wakeController = await import("../../../../src/main/features/p3394/wake-controller");
    const wakeService = await import("../../../../src/main/features/p3394/wake-service");
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: {
          to: AGENT_NAME,
          message: "Audit the paper",
          kstar: "required",
          kstar_reason: "The audit contributes evidence to the collaboration.",
          kstar_expectation: {
            task: "Audit the paper",
            action_hat: "Produce an audit result",
            result_hat: "Reviewable audit evidence",
          },
        },
      },
      { type: "final", text: "Waiting for Agent approval." },
    ]);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "Audit this paper, then have Codex review the result.",
    });
    await waitForQuiescent(TEST_UID, cid);

    const [request] = await wakeService.listWakeRequests(TEST_UID, cid);
    expect(request).toMatchObject({
      source: "dispatch_to",
      status: "pending",
      workflow_step_id: expect.stringMatching(/^wstep-/),
    });

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "HERMES-AUDIT-RESULT" },
    ]);
    _setScript(state.buildGconvSessionId(cid), [
      { type: "final", text: "CODEX-REVIEW-RESULT" },
    ]);

    const approved = await wakeController.decideWakeRequest(TEST_UID, {
      requestId: request!.id,
      decision: "approve",
    });
    expect(approved).toMatchObject({ ok: true, dispatched: true });
    await waitForQuiescent(TEST_UID, cid);

    const commanderResume = _recordedCalls.find(
      (call) => call.sid === state.buildGconvSessionId(cid) && call.message.includes("<orchestration-resume>"),
    );
    expect(commanderResume?.message).toContain("HERMES-AUDIT-RESULT");

    const lines = fs
      .readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), "utf-8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(lines.some((message: any) => String(message.text || "").includes("CODEX-REVIEW-RESULT"))).toBe(true);
  }, BUS_TEST_TIMEOUT_MS);
});

describe("group_chat bus integration › Wake rejection", () => {
  it("rejects a real wake-gated handoff only after cancelling its exact workflow step", async () => {
    process.env.COGSEED_P3394_WAKE_GATE = "1";
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");
    const wakeController =
      await import("../../../../src/main/features/p3394/wake-controller");
    const wakeService =
      await import("../../../../src/main/features/p3394/wake-service");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    const agentId = "rejectagent01";
    const agentName = "RejectAgent";
    const agentDir = paths.agentDir(TEST_UID, agentId);
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "agent.json"),
      JSON.stringify({
        agent_id: agentId,
        name: agentName,
        description: "reject test agent",
        workflow: "test",
        created_at: "t",
        updated_at: "t",
      }),
    );
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "hand_off_to",
        input: { to: agentName, message: "Do the gated work" },
      },
      { type: "final", text: "Waiting for decision" },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "Start gated work",
    });
    await waitForQuiescent(TEST_UID, cid);
    const [request] = await wakeService.listWakeRequests(TEST_UID, cid);
    expect(request?.workflow_step_id).toMatch(/^wstep-/);
    const rejected = await wakeController.decideWakeRequest(TEST_UID, {
      requestId: request!.id,
      decision: "reject",
      reason: "not now",
    });
    expect(rejected).toMatchObject({
      ok: true,
      dispatched: false,
      request: { status: "rejected" },
    });
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(
      run?.steps.find((step) => step.id === request!.workflow_step_id)?.status,
    ).toBe("skipped");
  });
});

describe("group_chat bus integration › wake-gated hand-off ends the commander turn", () => {
  // Regression: a wake-gated hand_off_to used to return the pending-wake result
  // WITHOUT endTurn, so the Commander's turn kept running, tripped the core
  // runner's premature-completion guard on unfinished plan steps, and did the
  // delegated work itself in parallel with the Agent's Wake execution.
  async function writeWakeAgent(agentId: string, agentName: string) {
    const paths = await import("../../../../src/main/paths");
    const agentDir = paths.agentDir(TEST_UID, agentId);
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "agent.json"),
      JSON.stringify({
        agent_id: agentId,
        name: agentName,
        description: "wake end-turn test agent",
        workflow: "test",
        created_at: "t",
        updated_at: "t",
      }),
    );
  }

  async function runWakeGatedTool(tool: "hand_off_to" | "dispatch_to") {
    process.env.COGSEED_P3394_WAKE_GATE = "1";
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const wakeService =
      await import("../../../../src/main/features/p3394/wake-service");
    const agentId = "wakeendturn01";
    const agentName = "WakeEndTurnAgent";
    await writeWakeAgent(agentId, agentName);
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: tool,
        input: { to: agentName, message: "Write the meeting minutes" },
      },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "Produce the meeting minutes",
    });
    await waitForQuiescent(TEST_UID, cid);
    const [request] = await wakeService.listWakeRequests(TEST_UID, cid);
    const result = _recordedToolResults.find((entry) => entry.name === tool);
    return { request, result };
  }

  it("hand_off_to through the wake gate returns endTurn with the pending-wake result", async () => {
    const { request, result } = await runWakeGatedTool("hand_off_to");
    expect(request?.source).toBe("hand_off_to");
    expect(request?.status).toBe("pending");
    expect(result?.endTurn).toBe(true);
    const payload = JSON.parse(result!.content);
    expect(payload).toMatchObject({
      status: "pending_wake_approval",
      request_id: request!.id,
    });
    expect(payload.instruction).toContain("Your turn has ended");
  }, BUS_TEST_TIMEOUT_MS);

  it("dispatch_to through the wake gate keeps the caller in the loop (no endTurn)", async () => {
    const { request, result } = await runWakeGatedTool("dispatch_to");
    expect(request?.source).toBe("dispatch_to");
    expect(request?.status).toBe("pending");
    expect(result?.endTurn).toBeUndefined();
    const payload = JSON.parse(result!.content);
    expect(payload.status).toBe("pending_wake_approval");
    expect(payload.instruction).not.toContain("Your turn has ended");
  }, BUS_TEST_TIMEOUT_MS);
});

describe("group_chat bus integration › Task 5 anonymous resume capability", () => {
  it("rejects a cross-swapped anonymous resume token and step pair", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const created = await collaboration.createWorkflowRun(TEST_UID, cid, {
      objective: "Cross swap",
      created_by: "commander",
    });
    await collaboration.applyContextPatch(TEST_UID, cid, created.context.id, {
      added_by: "one",
      decisions_proposed: [
        { conflict_key: "market.entry_mode", text: "Direct" },
      ],
    });
    await collaboration.applyContextPatch(TEST_UID, cid, created.context.id, {
      added_by: "two",
      decisions_proposed: [
        { conflict_key: "market.entry_mode", text: "Partner" },
      ],
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: {
          task: "Identical anonymous task",
          context_dependencies: ["market.entry_mode"],
        },
      },
      {
        type: "__call_tool__",
        name: "run_worker",
        input: {
          task: "Identical anonymous task",
          context_dependencies: ["market.entry_mode"],
        },
      },
      { type: "final", text: "both blocked" },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "Cross swap",
    });
    await waitForQuiescent(TEST_UID, cid);
    const blocked = _recordedToolResults
      .filter((result) => result.name === "run_worker")
      .map((result) => JSON.parse(result.content));
    expect(blocked).toHaveLength(2);
    expect(blocked[0].resume_token).toMatch(/^wcap-/);
    expect(blocked[1].resume_token).toMatch(/^wcap-/);
    expect(blocked[0].resume_token).not.toBe(blocked[1].resume_token);

    const context = await collaboration.readActiveSharedTaskContext(
      TEST_UID,
      cid,
    );
    const conflict = context!.conflicts[0];
    const selected = context!.proposals.find(
      (proposal) => proposal.text === "Partner",
    )!;
    await collaboration.resolveContextConflictById(
      TEST_UID,
      cid,
      context!.id,
      conflict.id,
      {
        decision: "accept",
        selected_proposal_ids: [selected.id],
        text: selected.text,
        resolved_by: "commander",
      },
    );
    _recordedToolResults.length = 0;
    const workerCallsBefore = _recordedCalls.filter((call) =>
      call.sid.startsWith("gworker-"),
    ).length;
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: {
          task: "Identical anonymous task",
          context_dependencies: ["market.entry_mode"],
          resume_step_id: blocked[0].workflow_step_id,
          resume_token: blocked[1].resume_token,
        },
      },
      { type: "final", text: "cross swap rejected" },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "Cross swap retry",
    });
    await waitForQuiescent(TEST_UID, cid);
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(
      run?.steps.find((step) => step.id === blocked[0].workflow_step_id)
        ?.status,
    ).toBe("pending");
    expect(
      _recordedCalls.filter((call) => call.sid.startsWith("gworker-")).length,
    ).toBe(workerCallsBefore);
  });
});

describe("group_chat bus integration › actor-turn settlement wrapper", () => {
  it("settles an unavailable nested agent exactly once", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const paths = await import("../../../../src/main/paths");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: { to: AGENT_NAME, message: "become unavailable" },
      },
      { type: "final", text: "handled unavailable agent" },
    ]);
    bus._setActorTurnPreBodyHookForTest(async (_runtime, actor) => {
      if (actor.id === AGENT_ID)
        fs.rmSync(path.join(paths.agentDir(TEST_UID, AGENT_ID), "agent.json"), {
          force: true,
        });
    });
    try {
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: "user",
        text: "test unavailable",
      });
      await waitForQuiescent(TEST_UID, cid);
    } finally {
      bus._setActorTurnPreBodyHookForTest(null);
    }
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(run?.steps[0]?.status).toBe("completed");
    expect(run?.steps[0]?.attempts).toMatchObject([
      {
        attempt: 1,
        actor_id: AGENT_ID,
        status: "failed",
        failure_code: "dependency_failed",
      },
      {
        attempt: 2,
        actor_id: null,
        actor_kind: "anonymous_worker",
        status: "completed",
      },
    ]);
    const events = await collaboration.readCollaborationEvents(
      TEST_UID,
      cid,
      0,
    );
    expect(
      events.filter(
        (event) =>
          event.type === "step_completed" &&
          event.step_id === run?.steps[0]?.id,
      ),
    ).toHaveLength(1);
  });

  it("settles a pre-stream failure exactly once", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: { task: "pre-stream failure" },
      },
      { type: "final", text: "handled pre-stream failure" },
    ]);
    bus._setActorTurnPreBodyHookForTest(async (_runtime, actor) => {
      if (actor.kind === "worker") throw new Error("forced pre-stream failure");
    });
    try {
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: "user",
        text: "test pre-stream failure",
      });
      await waitForQuiescent(TEST_UID, cid);
    } finally {
      bus._setActorTurnPreBodyHookForTest(null);
    }
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(run?.steps[0]?.status).toBe("failed");
  });

  it("settles a thrown model failure exactly once", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: { task: "throw model" },
      },
      { type: "final", text: "handled model throw" },
    ]);
    _setScript("gworker-*", [
      { type: "__throw__", message: "forced model throw" },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "test model throw",
    });
    await waitForQuiescent(TEST_UID, cid);
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(run?.steps[0]?.status).toBe("failed");
    const events = await collaboration.readCollaborationEvents(
      TEST_UID,
      cid,
      0,
    );
    expect(
      events.filter(
        (event) =>
          event.type === "step_completed" &&
          event.step_id === run?.steps[0]?.id,
      ),
    ).toHaveLength(1);
  });


  it("redacts nested settlement and final-settlement failures", async () => {
    const cid = newCid();
    const settlementSecret =
      "SECRET_SETTLEMENT /Users/test/workflow-token.json token=raw";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration =
      await import("../../../../src/main/features/group_chat/collaboration");
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: { task: "force settlement logging" },
      },
      { type: "final", text: "handled settlement failure" },
    ]);
    bus._setActorTurnPreBodyHookForTest(async (_runtime, actor) => {
      if (actor.kind === "worker") throw new Error("pre-body infrastructure");
    });
    bus._setFinishNestedDispatchStepForTest(async () => {
      throw new Error(settlementSecret);
    });

    try {
      bus.subscribe(TEST_UID, cid, () => {});
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: "user",
        text: "exercise settlement log privacy",
      });
      await waitForQuiescent(TEST_UID, cid);
    } finally {
      bus._setActorTurnPreBodyHookForTest(null);
      bus._setFinishNestedDispatchStepForTest(null);
    }

    const allLogs = JSON.stringify([
      loggerMocks.debug.mock.calls,
      loggerMocks.info.mock.calls,
      loggerMocks.warn.mock.calls,
      loggerMocks.error.mock.calls,
    ]);
    expect(allLogs).not.toContain(settlementSecret);
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    const stepId = run?.steps[0]?.id || "";
    const settlementLogs = loggerMocks.warn.mock.calls.filter(([message]) =>
      [
        "nested workflow step settlement failed",
        "nested workflow step final settlement failed",
      ].includes(String(message)),
    );
    expect(settlementLogs).toHaveLength(2);
    for (const [, data] of settlementLogs) {
      expect(data?.cid).not.toBe(cid);
      expect(data?.step_id).not.toBe(stepId);
      expect(data?.error).toBeTruthy();
      expect(JSON.stringify(data)).not.toContain(settlementSecret);
    }
  });

  it.each([1, 2])(
    "repairs the actor turn after %i forced finish persistence failure(s)",
    async (failures) => {
      const cid = newCid();
      const state =
        await import("../../../../src/main/features/group_chat/state");
      const bus = await import("../../../../src/main/features/group_chat/bus");
      const collaboration =
        await import("../../../../src/main/features/group_chat/collaboration");
      let attempts = 0;
      bus._setFinishNestedDispatchStepForTest(
        async (uid, conversationId, stepId, input) => {
          attempts += 1;
          if (attempts <= failures)
            throw new Error(`forced finish failure ${attempts}`);
          return collaboration.finishNestedDispatchStep(
            uid,
            conversationId,
            stepId,
            input,
          );
        },
      );
      _setScript(state.buildGconvSessionId(cid), [
        {
          type: "__call_tool__",
          name: "run_worker",
          input: { task: `finish retry ${failures}` },
        },
        { type: "final", text: "finish repaired" },
      ]);
      _setScript("gworker-*", [
        { type: "final", text: `finish result ${failures}` },
      ]);
      try {
        await bus.enqueue({
          uid: TEST_UID,
          cid,
          fromActorId: "user",
          text: `finish retry ${failures}`,
        });
        await waitForQuiescent(TEST_UID, cid);
      } finally {
        bus._setFinishNestedDispatchStepForTest(null);
      }
      expect(attempts).toBe(failures + 1);
      const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
      expect(run?.steps[0]?.status).toBe("completed");
      const events = await collaboration.readCollaborationEvents(
        TEST_UID,
        cid,
        0,
      );
      expect(
        events.filter(
          (event) =>
            event.type === "step_completed" &&
            event.step_id === run?.steps[0]?.id,
        ),
      ).toHaveLength(1);
    },
  );
});

describe("group_chat bus integration › coordinator access admission", () => {
  function installHeldWorker(
    state: typeof import("../../../../src/main/features/group_chat/state"),
    label: string,
    probe: {
      active: number;
      maxActive: number;
      starts: string[];
      releases: Array<() => void>;
    },
  ): void {
    _setScript("gworker-*", [
      {
        type: "delta",
        text: `${label}-started`,
        afterYield: () =>
          new Promise<void>((resolve) => {
            probe.active += 1;
            probe.maxActive = Math.max(probe.maxActive, probe.active);
            probe.starts.push(label);
            let released = false;
            probe.releases.push(() => {
              if (released) return;
              released = true;
              probe.active -= 1;
              resolve();
            });
          }),
      },
      { type: "final", text: `${label}-done` },
    ]);
  }

  it("exposes dependency, capability, and access fields on every dispatch schema", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    _setScript(state.buildGconvSessionId(cid), [
      { type: "__capture_tool_definitions__" },
      { type: "final", text: "captured" },
    ]);

    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "inspect tools" });
    await waitForQuiescent(TEST_UID, cid);
    for (const name of ["dispatch_to", "hand_off_to", "run_worker"]) {
      const tool = _recordedToolDefinitions.find((candidate) => candidate.name === name);
      expect(tool).toBeTruthy();
      if (name === "run_worker") {
        expect(tool?.inputSchema.properties).toMatchObject({
          depends_on: { type: "array", items: { type: "string" } },
          required_capabilities: { type: "array", items: { type: "string" } },
          access_mode: { type: "string", enum: ["read"] },
        });
        expect(tool?.description).toContain("access_mode: read");
        expect(tool?.description).toContain("workflow step ids returned");
        continue;
      }
      expect(tool?.inputSchema.properties).toMatchObject({
        depends_on: { type: "array", items: { type: "string" } },
        required_capabilities: { type: "array", items: { type: "string" } },
        access_mode: { type: "string", enum: ["read", "write"] },
        write_scopes: { type: "array", items: { type: "string" } },
      });
      expect(tool?.description).toContain("access_mode: read");
      expect(tool?.description).toContain("workspace-relative paths");
      expect(tool?.description).toContain("defaults to `write`");
      expect(tool?.description).toContain("workflow step ids returned");
    }
  });

  it("runs three explicit reads concurrently and makes a fourth wait for dispatchSlots", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const probe = { active: 0, maxActive: 0, starts: [] as string[], releases: [] as Array<() => void> };
    for (const label of ["read-1", "read-2", "read-3", "read-4"])
      installHeldWorker(state, label, probe);
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tools_parallel__",
        calls: ["read-1", "read-2", "read-3", "read-4"].map((task) => ({
          name: "run_worker",
          input: { task, access_mode: "read" },
        })),
      },
      { type: "final", text: "reads complete" },
    ]);

    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "read four things" });
    expect(await waitUntil(() => probe.starts.length >= 3, 3000)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const initialStarts = [...probe.starts];
    const initialMax = probe.maxActive;
    probe.releases.shift()?.();
    expect(await waitUntil(() => probe.starts.length === 4, 3000)).toBe(true);
    while (probe.releases.length) probe.releases.shift()?.();
    await waitForQuiescent(TEST_UID, cid);
    expect(initialMax).toBe(3);
    expect(initialStarts).toEqual(["read-1", "read-2", "read-3"]);
    expect(probe.maxActive).toBe(3);
  }, BUS_TEST_TIMEOUT_MS);

  it("serializes overlapping writes", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const probe = { active: 0, maxActive: 0, starts: [] as string[], releases: [] as Array<() => void> };
    installHeldWorker(state, "write-1", probe);
    installHeldWorker(state, "write-2", probe);
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tools_parallel__",
        calls: ["write-1", "write-2"].map((task) => ({
          name: "run_worker",
          input: { task, access_mode: "write", write_scopes: ["shared"] },
        })),
      },
      { type: "final", text: "writes complete" },
    ]);

    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "write shared state" });
    expect(await waitUntil(() => probe.starts.length >= 1, 3000)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const initialStarts = probe.starts.length;
    probe.releases.shift()?.();
    expect(await waitUntil(() => probe.starts.length === 2, 3000)).toBe(true);
    while (probe.releases.length) probe.releases.shift()?.();
    await waitForQuiescent(TEST_UID, cid);
    expect(initialStarts).toBe(1);
    expect(probe.maxActive).toBe(1);
  }, BUS_TEST_TIMEOUT_MS);

  it("allows disjoint writes to overlap", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const probe = { active: 0, maxActive: 0, starts: [] as string[], releases: [] as Array<() => void> };
    installHeldWorker(state, "left", probe);
    installHeldWorker(state, "right", probe);
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tools_parallel__",
        calls: [
          { name: "run_worker", input: { task: "left", access_mode: "write", write_scopes: ["left"] } },
          { name: "run_worker", input: { task: "right", access_mode: "write", write_scopes: ["right"] } },
        ],
      },
      { type: "final", text: "disjoint writes complete" },
    ]);

    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "write disjoint state" });
    expect(await waitUntil(() => probe.starts.length === 2, 3000)).toBe(true);
    expect(probe.maxActive).toBe(2);
    while (probe.releases.length) probe.releases.shift()?.();
    await waitForQuiescent(TEST_UID, cid);
  }, BUS_TEST_TIMEOUT_MS);

  it("serializes symlink aliases including prospective children", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const { getConversationWorkspacePath } = await import("../../../../src/main/features/group_chat/conv_workspace");
    const workingDir = await getConversationWorkspacePath(TEST_UID, cid);
    const target = path.join(workingDir, "scope-target");
    const alias = path.join(workingDir, "scope-alias");
    fs.mkdirSync(target, { recursive: true });
    try { fs.symlinkSync(target, alias, "dir"); }
    catch { return; }
    const probe = { active: 0, maxActive: 0, starts: [] as string[], releases: [] as Array<() => void> };
    installHeldWorker(state, "canonical-target", probe);
    installHeldWorker(state, "canonical-alias", probe);
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tools_parallel__",
        calls: [
          {
            name: "run_worker",
            input: {
              task: "canonical-target",
              access_mode: "write",
              write_scopes: ["scope-target/future"],
            },
          },
          {
            name: "run_worker",
            input: {
              task: "canonical-alias",
              access_mode: "write",
              write_scopes: ["scope-alias/future/child"],
            },
          },
        ],
      },
      { type: "final", text: "aliases complete" },
    ]);

    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "write aliases" });
      expect(await waitUntil(() => probe.starts.length >= 1, 3000)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const initialStarts = probe.starts.length;
      probe.releases.shift()?.();
      expect(await waitUntil(() => probe.starts.length === 2, 3000)).toBe(true);
      while (probe.releases.length) probe.releases.shift()?.();
      await waitForQuiescent(TEST_UID, cid);
      expect(initialStarts).toBe(1);
      expect(probe.maxActive).toBe(1);
    } finally {
      while (probe.releases.length) probe.releases.shift()?.();
      fs.rmSync(alias, { force: true });
      fs.rmSync(target, { recursive: true, force: true });
    }
  }, BUS_TEST_TIMEOUT_MS);

  it("keeps a queued group-aborted step pending until terminal cancellation", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration = await import("../../../../src/main/features/group_chat/collaboration");
    const { getConversationWorkspacePath } = await import("../../../../src/main/features/group_chat/conv_workspace");
    const workingDir = await getConversationWorkspacePath(TEST_UID, cid);
    const { canonicalizePath } = await import("../../../../src/main/util/path-sandbox");
    const admissionRoot = path.parse(canonicalizePath(workingDir)).root;
    bus.subscribe(TEST_UID, cid, () => {});
    const admission = (bus._cidStateForTest(TEST_UID, cid) as any).accessAdmission;
    const releaseActive = await admission.acquire({ mode: "write", scopes: [admissionRoot] });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: { task: "queued-only", access_mode: "write" },
      },
    ]);
    _setScript("gworker-*", [{ type: "final", text: "MUST NOT EXECUTE" }]);

    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "queue then abort" });
    expect(await waitUntil(() => admission.waiters.length === 1, 3000)).toBe(true);
    const queuedRun = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    const queuedStep = queuedRun?.steps.find((step) => step.dispatch_intent === "queued-only");
    const statusWhileQueued = queuedStep?.status;
    await bus.abort(TEST_UID, cid);
    releaseActive();
    await waitForQuiescent(TEST_UID, cid);

    const settledRun = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    const settled = settledRun?.steps.find((step) => step.id === queuedStep?.id);
    expect(statusWhileQueued).toBe("pending");
    expect(settled).toMatchObject({ status: "skipped" });
    expect(settled?.attempts || []).toHaveLength(0);
    expect(_recordedCalls.filter((call) => call.sid.startsWith("gworker-"))).toHaveLength(0);
    expect(loggerMocks.info.mock.calls.filter(([message]) => message === "coordinator transition")).toHaveLength(0);
    const stateFile = await state.readState(TEST_UID, cid);
    expect(stateFile.active_recipient).toBeUndefined();
    expect(stateFile.orchestration_ledger).toBeUndefined();
  }, BUS_TEST_TIMEOUT_MS);

  it("terminally settles an onVisible infrastructure throw after start", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration = await import("../../../../src/main/features/group_chat/collaboration");
    const sentinel = "RAW_VISIBLE_SENTINEL /private/path token=secret";
    (bus as any)._setBeforeVisibleDispatchForTest?.(() => {
      throw new Error(sentinel);
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: {
          to: AGENT_NAME,
          message: "visible-infrastructure-failure",
          access_mode: "read",
        },
      },
      { type: "final", text: "commander recovered" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "MUST NOT EXECUTE" },
    ]);

    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "visible failure" });
      await waitForQuiescent(TEST_UID, cid);
    } finally {
      (bus as any)._setBeforeVisibleDispatchForTest?.(null);
    }

    expect(_recordedToolErrors).toContainEqual({
      name: "dispatch_to",
      nameOfError: "Error",
      message: "nested dispatch infrastructure failed",
    });
    expect(JSON.stringify(_recordedToolErrors)).not.toContain(sentinel);
    expect(
      _recordedCalls.filter(
        (call) => call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
      ),
    ).toHaveLength(0);
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    const step = run?.steps.find(
      (candidate) =>
        candidate.dispatch_intent === "visible-infrastructure-failure",
    );
    expect(step).toMatchObject({
      status: "failed",
      result_summary: "Nested dispatch infrastructure failed.",
    });
    expect(step?.attempts || []).toHaveLength(0);
    const context = await collaboration.readActiveSharedTaskContext(TEST_UID, cid);
    expect(context?.gates.filter((gate) => gate.step_id === step?.id)).toHaveLength(1);
    const events = await collaboration.readCollaborationEvents(TEST_UID, cid, 0);
    for (const type of ["step_started", "step_completed", "gate_recorded"]) {
      expect(
        events.filter(
          (event) => event.type === type && event.step_id === step?.id,
        ),
      ).toHaveLength(1);
    }
    expect((bus._cidStateForTest(TEST_UID, cid) as any)?.accessAdmission?.active).toHaveLength(0);
    expect(loggerMocks.info.mock.calls.filter(([message]) => message === "coordinator transition")).toHaveLength(0);
    expect((await state.readState(TEST_UID, cid)).active_recipient).toBeUndefined();
  }, BUS_TEST_TIMEOUT_MS);

  it("propagates a stable invariant when post-start infrastructure settlement fails", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const sentinel = "RAW_POST_START_SETTLEMENT_SENTINEL /private/path";
    (bus as any)._setBeforeVisibleDispatchForTest?.(() => {
      throw new Error("RAW_VISIBLE_TRIGGER");
    });
    (bus as any)._setNestedDispatchAttemptHooksForTest({
      settleInfrastructure: async () => {
        throw new Error(sentinel);
      },
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: { to: AGENT_NAME, message: "persistent-post-start", access_mode: "read" },
      },
      { type: "final", text: "commander observed failure" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "MUST NOT EXECUTE" },
    ]);

    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "persistent post-start" });
      await waitForQuiescent(TEST_UID, cid);
    } finally {
      (bus as any)._setBeforeVisibleDispatchForTest?.(null);
      (bus as any)._setNestedDispatchAttemptHooksForTest(null);
    }

    expect(_recordedToolErrors).toContainEqual({
      name: "dispatch_to",
      nameOfError: "Error",
      message: "nested dispatch infrastructure settlement failed",
    });
    expect(JSON.stringify(_recordedToolErrors)).not.toContain(sentinel);
    expect(
      _recordedCalls.filter(
        (call) => call.sid === state.buildGmemberSessionId(cid, AGENT_ID),
      ),
    ).toHaveLength(0);
    const logs = JSON.stringify(loggerMocks.warn.mock.calls);
    expect(logs).toContain("nested dispatch infrastructure settlement invariant");
    expect(logs).not.toContain(sentinel);
  }, BUS_TEST_TIMEOUT_MS);

  it("propagates a stable failure when queued abort settlement cannot be established", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration = await import("../../../../src/main/features/group_chat/collaboration");
    const { getConversationWorkspacePath } = await import("../../../../src/main/features/group_chat/conv_workspace");
    const { canonicalizePath } = await import("../../../../src/main/util/path-sandbox");
    const workingDir = await getConversationWorkspacePath(TEST_UID, cid);
    const admissionRoot = path.parse(canonicalizePath(workingDir)).root;
    const sentinel = "RAW_CANCEL_SENTINEL /private/path token=secret";
    bus.subscribe(TEST_UID, cid, () => {});
    const admission = (bus._cidStateForTest(TEST_UID, cid) as any).accessAdmission;
    const releaseActive = await admission.acquire({ mode: "write", scopes: [admissionRoot] });
    (bus as any)._setNestedDispatchAttemptHooksForTest({
      settleAbort: async () => {
        throw new Error(sentinel);
      },
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: { task: "persistent-cancel-failure", access_mode: "write" },
      },
    ]);
    _setScript("gworker-*", [{ type: "final", text: "MUST NOT EXECUTE" }]);

    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "abort with failed settlement" });
      expect(await waitUntil(() => admission.waiters.length === 1, 3000)).toBe(true);
      await bus.abort(TEST_UID, cid);
      releaseActive();
      await waitForQuiescent(TEST_UID, cid);
    } finally {
      (bus as any)._setNestedDispatchAttemptHooksForTest(null);
    }

    expect(_recordedToolErrors).toContainEqual({
      name: "run_worker",
      nameOfError: "Error",
      message: "queued nested dispatch cancellation settlement failed",
    });
    expect(JSON.stringify(_recordedToolErrors)).not.toContain(sentinel);
    expect(_recordedCalls.filter((call) => call.sid.startsWith("gworker-"))).toHaveLength(0);
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    const step = run?.steps.find((candidate) => candidate.dispatch_intent === "persistent-cancel-failure");
    expect(step).toMatchObject({ status: "pending" });
    expect(step?.attempts || []).toHaveLength(0);
    const allLogs = JSON.stringify(loggerMocks.warn.mock.calls);
    expect(allLogs).toContain("queued nested dispatch cancellation settlement invariant");
    expect(allLogs).not.toContain(sentinel);
  }, BUS_TEST_TIMEOUT_MS);

  it("aborts a queued conflicting request without executing it", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tools_parallel__",
        calls: [
          { name: "run_worker", input: { task: "active write", access_mode: "write", write_scopes: ["shared"] } },
          { name: "run_worker", input: { task: "queued write", access_mode: "write", write_scopes: ["shared"] } },
        ],
      },
    ]);
    _setScript("gworker-*", [{ type: "__wait_for_abort__" }]);
    _setScript("gworker-*", [{ type: "final", text: "MUST NOT EXECUTE" }]);

    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "abort queued write" });
    expect(
      await waitUntil(
        () => _recordedCalls.some((call) => call.sid.startsWith("gworker-")),
      ),
    ).toBe(true);
    await bus.abort(TEST_UID, cid);
    await waitForQuiescent(TEST_UID, cid);
    expect(_recordedCalls.filter((call) => call.sid.startsWith("gworker-"))).toHaveLength(1);
    expect(JSON.stringify(_recordedCalls)).not.toContain("MUST NOT EXECUTE");
    expect((bus._cidStateForTest(TEST_UID, cid) as any)?.accessAdmission?.waiters).toHaveLength(0);
  }, BUS_TEST_TIMEOUT_MS);

  it("returns a privacy-safe blocked result for incomplete dependencies without executing", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: {
          task: "SECRET task text",
          depends_on: ["wstep-missing"],
          access_mode: "read",
        },
      },
      { type: "final", text: "blocked" },
    ]);

    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "dependency gate" });
    await waitForQuiescent(TEST_UID, cid);
    const result = JSON.parse(_recordedToolResults.find((entry) => entry.name === "run_worker")!.content);
    expect(result).toEqual({
      ok: false,
      status: "dispatch_blocked_by_dependencies",
      workflow_step_id: expect.stringMatching(/^wstep-/),
      resume_token: expect.stringMatching(/^wcap-/),
      missing_dependencies: ["wstep-missing"],
    });
    expect(JSON.stringify(result)).not.toContain("SECRET");
    expect(_recordedCalls.filter((call) => call.sid.startsWith("gworker-"))).toHaveLength(0);
  });

  it("rejects every malformed write scope declaration without admission or dispatch", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const malformed = [
      "src",
      "",
      "   ",
      1,
      true,
      {},
      null,
      [1],
      [true],
      [{}],
      [null],
      [""],
      ["   "],
      ["src", null],
    ];
    _setScript(state.buildGconvSessionId(cid), [
      ...malformed.map((writeScopes, index) => ({
        type: "__call_tool__",
        name: "run_worker",
        input: {
          task: `malformed-${index}`,
          access_mode: "write",
          write_scopes: writeScopes,
        },
      })),
      { type: "final", text: "rejected" },
    ]);

    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "invalid scopes" });
    await waitForQuiescent(TEST_UID, cid);
    const results = _recordedToolResults
      .filter((entry) => entry.name === "run_worker")
      .map((entry) => JSON.parse(entry.content));
    expect(results).toHaveLength(malformed.length);
    expect(results.map((result) => result.error)).toEqual(
      malformed.map(() => "write_scopes must be an array of non-empty strings"),
    );
    expect(_recordedCalls.filter((call) => call.sid.startsWith("gworker-"))).toHaveLength(0);
    const admission = (bus._cidStateForTest(TEST_UID, cid) as any)?.accessAdmission;
    expect(admission?.active).toHaveLength(0);
    expect(admission?.waiters).toHaveLength(0);
  });

  it("rejects an escaping scope without widening to the workspace", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: {
          task: "escape",
          access_mode: "write",
          write_scopes: ["../outside"],
        },
      },
      { type: "final", text: "rejected" },
    ]);

    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "escaping scope" });
    await waitForQuiescent(TEST_UID, cid);
    const result = JSON.parse(
      _recordedToolResults.find((entry) => entry.name === "run_worker")!.content,
    );
    expect(result.error).toBe(
      "write_scopes must stay inside the conversation workspace",
    );
    expect(_recordedCalls.filter((call) => call.sid.startsWith("gworker-"))).toHaveLength(0);
  });

  it("uses the locked start boundary when a dependency changes after prepare", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration = await import("../../../../src/main/features/group_chat/collaboration");
    const storage = await import("../../../../src/main/storage");
    const dependency = await collaboration.prepareNestedDispatchStep(TEST_UID, cid, {
      objective: "Dependency race",
      actor_id: "agent-dependency",
      source_tool: "dispatch_to",
      task: "Dependency",
    });
    await collaboration.startPreparedNestedDispatchStep(TEST_UID, cid, dependency.step.id);
    await collaboration.finishNestedDispatchStep(TEST_UID, cid, dependency.step.id, {
      result: "complete before prepare",
    });
    let raced = false;
    (bus as any)._setBeforeNestedDispatchStartForTest?.(async () => {
      if (raced) return;
      raced = true;
      const runFile = collaboration
        .collaborationPaths(TEST_UID, cid)
        .runFile(dependency.run.id);
      const run = await storage.readJson<any>(runFile);
      const storedDependency = run.steps.find(
        (step: any) => step.id === dependency.step.id,
      );
      storedDependency.status = "pending";
      delete storedDependency.completed_at;
      await storage.writeJson(runFile, run);
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: {
          task: "must be blocked by the actual start",
          depends_on: [dependency.step.id],
          access_mode: "read",
        },
      },
      { type: "final", text: "blocked" },
    ]);
    _setScript("gworker-*", [{ type: "final", text: "MUST NOT EXECUTE" }]);

    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "race dependency" });
    await waitForQuiescent(TEST_UID, cid);
    expect(raced).toBe(true);
    const result = JSON.parse(
      _recordedToolResults.find((entry) => entry.name === "run_worker")!.content,
    );
    expect(result).toMatchObject({
      ok: false,
      status: "dispatch_blocked_by_dependencies",
      missing_dependencies: [dependency.step.id],
    });
    expect(_recordedCalls.filter((call) => call.sid.startsWith("gworker-"))).toHaveLength(0);
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    const dependent = run?.steps.find((step) => step.id === result.workflow_step_id);
    expect(dependent).toMatchObject({ status: "pending" });
    expect(dependent?.attempts || []).toHaveLength(0);
  });

  it("does not move handoff floor or ledger before queued admission", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration = await import("../../../../src/main/features/group_chat/collaboration");
    const paths = await import("../../../../src/main/paths");
    const { getConversationWorkspacePath } = await import("../../../../src/main/features/group_chat/conv_workspace");
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), "agent.json");
    const agent = JSON.parse(fs.readFileSync(agentFile, "utf8"));
    fs.writeFileSync(agentFile, JSON.stringify({ ...agent, interactive: true }), "utf8");
    const workingDir = await getConversationWorkspacePath(TEST_UID, cid);
    const { canonicalizePath } = await import("../../../../src/main/util/path-sandbox");
    const admissionRoot = path.parse(canonicalizePath(workingDir)).root;
    bus.subscribe(TEST_UID, cid, () => {});
    const admission = (bus._cidStateForTest(TEST_UID, cid) as any).accessAdmission;
    const releaseActive = await admission.acquire({ mode: "write", scopes: [admissionRoot] });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "hand_off_to",
        input: {
          to: AGENT_NAME,
          message: "queued-handoff",
          resume: "continue after handoff",
          access_mode: "write",
        },
      },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "MUST NOT EXECUTE" },
    ]);

    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "queue handoff" });
    expect(await waitUntil(() => admission.waiters.length === 1, 3000)).toBe(true);
    const queuedState = await state.readState(TEST_UID, cid);
    const queuedRun = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    const queuedStep = queuedRun?.steps.find((step) => step.dispatch_intent === "queued-handoff");
    await bus.abort(TEST_UID, cid);
    releaseActive();
    await waitForQuiescent(TEST_UID, cid);

    const settledRun = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    const settled = settledRun?.steps.find((step) => step.id === queuedStep?.id);
    expect(queuedStep?.status).toBe("pending");
    expect(queuedState.active_recipient).toBeUndefined();
    expect(queuedState.orchestration_ledger).toBeUndefined();
    expect(settled).toMatchObject({ status: "skipped" });
    expect(settled?.attempts || []).toHaveLength(0);
    expect(_recordedCalls.filter((call) => call.sid === state.buildGmemberSessionId(cid, AGENT_ID))).toHaveLength(0);
  }, BUS_TEST_TIMEOUT_MS);

  it("dropConv terminally cancels a queued dispatch and a recreated cid admits normally", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const collaboration = await import("../../../../src/main/features/group_chat/collaboration");
    const { getConversationWorkspacePath } = await import("../../../../src/main/features/group_chat/conv_workspace");
    const workingDir = await getConversationWorkspacePath(TEST_UID, cid);
    const { canonicalizePath } = await import("../../../../src/main/util/path-sandbox");
    const admissionRoot = path.parse(canonicalizePath(workingDir)).root;
    bus.subscribe(TEST_UID, cid, () => {});
    const oldState = bus._cidStateForTest(TEST_UID, cid) as any;
    const admission = oldState.accessAdmission;
    const releaseActive = await admission.acquire({ mode: "write", scopes: [admissionRoot] });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "run_worker",
        input: { task: "drop-queued", access_mode: "write" },
      },
    ]);
    _setScript("gworker-*", [{ type: "final", text: "MUST NOT EXECUTE" }]);

    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "queue then drop" });
    expect(await waitUntil(() => admission.waiters.length === 1, 3000)).toBe(true);
    const queuedRun = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    const queuedStep = queuedRun?.steps.find((step) => step.dispatch_intent === "drop-queued");
    const statusWhileQueued = queuedStep?.status;
    await bus.dropConv(TEST_UID, cid);
    releaseActive();

    const settledRun = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    const settled = settledRun?.steps.find((step) => step.id === queuedStep?.id);
    expect(statusWhileQueued).toBe("pending");
    expect(settled).toMatchObject({ status: "skipped" });
    expect(settled?.attempts || []).toHaveLength(0);
    expect(_recordedCalls.filter((call) => call.sid.startsWith("gworker-"))).toHaveLength(0);
    expect(admission.waiters).toHaveLength(0);
    expect(bus._cidStateForTest(TEST_UID, cid)).toBeNull();

    bus.subscribe(TEST_UID, cid, () => {});
    const recreated = bus._cidStateForTest(TEST_UID, cid) as any;
    expect(recreated.accessAdmission).not.toBe(admission);
    const releaseRecreated = await recreated.accessAdmission.acquire({
      mode: "write",
      scopes: [workingDir],
    });
    releaseRecreated();
    expect(recreated.accessAdmission.active).toHaveLength(0);
  }, BUS_TEST_TIMEOUT_MS);
});

describe("group_chat bus integration › transactional handoff finalization", () => {
  async function setAgentInteractive(agentId: string, interactive: boolean): Promise<void> {
    const paths = await import("../../../../src/main/paths");
    const file = path.join(paths.agentDir(TEST_UID, agentId), "agent.json");
    const agent = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...agent, interactive }), "utf8");
  }

  async function installFallback(input: {
    cid: string;
    id: string;
    name: string;
    interactive?: boolean;
  }): Promise<void> {
    await seedAgent({
      id: input.id,
      name: input.name,
      description: "final delivery recovery specialist",
      workflow: "recover final delivery",
    });
    if (input.interactive) await setAgentInteractive(input.id, true);
    await addAgentMember(input.cid, input.id, input.name);
  }

  function handoffResult() {
    return _recordedToolResults.find((result) => result.name === "hand_off_to");
  }

  it("does not let a fallback inherit the originally requested responder role", async () => {
    const cid = newCid();
    const fallbackId = "a101a101a101";
    const fallbackName = "RecoveryGuide";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    await setAgentInteractive(AGENT_ID, true);
    await installFallback({ cid, id: fallbackId, name: fallbackName, interactive: true });
    installFirstAttemptCoordinatorAbort(bus);
    _setScript(state.buildGconvSessionId(cid), [{
      type: "__call_tool__",
      name: "hand_off_to",
      input: {
        to: AGENT_NAME,
        message: "recover final delivery",
        resume: "Continue the original goal after the guide hands back.",
        required_capabilities: ["recovery"],
      },
    }]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "__wait_for_abort__" }]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "error", text: "retry failed" }]);
    _setScript(state.buildGmemberSessionId(cid, fallbackId), [{ type: "final", text: "fallback delivered" }]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "接下来由Writer和我沟通" });
    await waitForQuiescent(TEST_UID, cid);

    const persisted = await state.readState(TEST_UID, cid);
    expect(persisted.active_recipient).toBeUndefined();
    expect(persisted.orchestration_ledger).toBeUndefined();
    expect((await readConversationMessages(cid)).some(row => row.from === fallbackId && row.text === "fallback delivered")).toBe(true);
    expect(handoffResult()?.endTurn).toBe(true);
    expect(handoffResult()?.isError).toBeUndefined();
  });

  it("leaves Commander with no waiting ledger or terminal delivery when recovery exhausts", async () => {
    const cid = newCid();
    const fallbackId = "a202a202a202";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    await setAgentInteractive(AGENT_ID, true);
    await installFallback({ cid, id: fallbackId, name: "FailedFallback", interactive: true });
    installFirstAttemptCoordinatorAbort(bus);
    let terminalCalls = 0;
    (bus as any)._setTerminalHandoffObserverForTest?.(() => { terminalCalls += 1; });
    _setScript(state.buildGconvSessionId(cid), [{
      type: "__call_tool__",
      name: "hand_off_to",
      input: { to: AGENT_NAME, message: "exhaust handoff", resume: "resume later" },
    }, { type: "final", text: "Commander retained control" }]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "__wait_for_abort__" }]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "error", text: "retry failed" }]);
    _setScript(state.buildGmemberSessionId(cid, fallbackId), [{ type: "error", text: "fallback failed" }]);
    _setScript("gworker-*", [{ type: "error", text: "anonymous failed" }]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "exhaust all attempts" });
    await waitForQuiescent(TEST_UID, cid);

    const persisted = await state.readState(TEST_UID, cid);
    expect(persisted.active_recipient).toBeUndefined();
    expect(persisted.orchestration_ledger).toBeUndefined();
    expect(terminalCalls).toBe(0);
    expect(handoffResult()?.endTurn).toBeUndefined();
    expect(handoffResult()?.isError).toBeUndefined();
    expect(handoffResult()?.content).toContain('failure_code="coordinator_exhausted"');
  });

  it("signals terminal handoff exactly once and only after final state is durable", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const { conversationLayout } = await import("../../../../src/main/util/project-layout");
    await setAgentInteractive(AGENT_ID, true);
    const committedSnapshots: any[] = [];
    (bus as any)._setTerminalHandoffObserverForTest?.(() => {
      committedSnapshots.push(JSON.parse(fs.readFileSync(conversationLayout(TEST_UID, cid).stateFile, "utf8")));
    });
    _setScript(state.buildGconvSessionId(cid), [{
      type: "__call_tool__",
      name: "hand_off_to",
      input: { to: AGENT_NAME, message: "durable terminal", resume: "resume after reply" },
    }]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "final", text: "durable reply" }]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "接下来由Writer和我沟通" });
    await waitForQuiescent(TEST_UID, cid);

    expect(committedSnapshots).toHaveLength(1);
    expect(committedSnapshots[0]).toMatchObject({
      active_recipient: AGENT_ID,
      orchestration_ledger: { owner_agent_id: AGENT_ID, status: "waiting_for_agent" },
    });
    expect(handoffResult()?.endTurn).toBe(true);
  });

  it("pauses on a recovered fallback form with the actual actor owning floor and form ledger", async () => {
    const cid = newCid();
    const fallbackId = "a303a303a303";
    const fallbackName = "FormRecovery";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    await setAgentInteractive(AGENT_ID, true);
    await installFallback({ cid, id: fallbackId, name: fallbackName });
    installFirstAttemptCoordinatorAbort(bus);
    let terminalCalls = 0;
    (bus as any)._setTerminalHandoffObserverForTest?.(() => { terminalCalls += 1; });
    const formPayload = {
      fields: [{ id: "topic", label: "Topic", type: "text", required: true }],
    };
    _setScript(state.buildGconvSessionId(cid), [{
      type: "__call_tool__",
      name: "hand_off_to",
      input: {
        to: AGENT_NAME,
        message: "recover and collect input",
        resume: "finish after form",
        required_capabilities: ["recovery"],
      },
    }, { type: "final", text: "paused for form" }]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "__wait_for_abort__" }]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "error", text: "retry failed" }]);
    _setScript(state.buildGmemberSessionId(cid, fallbackId), [{
      type: "final",
      text: `Need input.\n<agent-input-form>\n${JSON.stringify(formPayload)}\n</agent-input-form>`,
    }]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "recover to a form" });
    await waitForQuiescent(TEST_UID, cid);

    const persisted = await state.readState(TEST_UID, cid);
    expect(persisted.active_recipient).toBe(fallbackId);
    expect(persisted.orchestration_ledger).toMatchObject({
      status: "waiting_for_form",
      blocked_on: "agent_form",
      owner_agent_id: fallbackId,
      owner_agent_name: fallbackName,
    });
    expect(handoffResult()?.content).toContain(`<blocked-on-form form_id="${persisted.orchestration_ledger?.form_id}" agent_id="${fallbackId}" />`);
    expect(handoffResult()?.endTurn).toBeUndefined();
    expect(terminalCalls).toBe(0);
    expect(
      _recordedCalls.filter((call) => call.sid.startsWith("gworker-")),
    ).toHaveLength(0);
  });

  it.each([false, true])("finishes one-shot delivery without overriding a newer user selection (changed=%s)", async changed => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    await state.setActiveRecipient(TEST_UID, cid, AGENT_ID);
    if (changed) (bus as any)._setBeforeVisibleDispatchForTest(async () => {
      await state.setActiveRecipient(TEST_UID, cid, AGENT_ID);
    });
    _setScript(state.buildGconvSessionId(cid), [{
      type: "__call_tool__",
      name: "hand_off_to",
      input: { to: AGENT_NAME, message: "one-shot final" },
    }]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "final", text: "one-shot delivered" }]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "force commander final",
      forceTo: ["commander"],
    });
    await waitForQuiescent(TEST_UID, cid);

    expect((await state.readState(TEST_UID, cid)).active_recipient).toBe(changed ? AGENT_ID : undefined);
    expect(handoffResult()?.endTurn).toBe(true);
  });

  it("rejects a successful anonymous final outcome without assigning it the floor", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    installFirstAttemptCoordinatorAbort(bus);
    let terminalCalls = 0;
    (bus as any)._setTerminalHandoffObserverForTest?.(() => { terminalCalls += 1; });
    _setScript(state.buildGconvSessionId(cid), [{
      type: "__call_tool__",
      name: "hand_off_to",
      input: { to: AGENT_NAME, message: "anonymous cannot own final" },
    }, { type: "final", text: "Commander handles invalid final actor" }]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "__wait_for_abort__" }]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "error", text: "retry failed" }]);
    _setScript("gworker-*", [{ type: "final", text: "anonymous success" }]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "do not hand floor to anonymous" });
    await waitForQuiescent(TEST_UID, cid);

    expect((await state.readState(TEST_UID, cid)).active_recipient).toBeUndefined();
    expect(handoffResult()).toMatchObject({
      content: JSON.stringify({ ok: false, error: "Handoff final delivery requires a named Agent." }),
      isError: true,
    });
    expect(handoffResult()?.endTurn).toBeUndefined();
    expect(terminalCalls).toBe(0);
  });

  it("rolls back a failed post-reply state commit and logs restoration failures without private data", async () => {
    const cid = newCid();
    const secret = "synthetic-secret SECRET task /private/path RecoveryGuide raw error";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    await setAgentInteractive(AGENT_ID, true);
    let terminalCalls = 0;
    (bus as any)._setTerminalHandoffObserverForTest?.(() => { terminalCalls += 1; });
    (bus as any)._setHandoffStateHooksForTest?.({
      commitHandoffState: async (...args: Parameters<typeof state.commitHandoffState>) => {
        const committed = await state.commitHandoffState(...args);
        throw Object.assign(new Error(secret), {
          rollbackToken: committed.rollbackToken,
        });
      },
      rollbackHandoffState: async (...args: Parameters<typeof state.rollbackHandoffState>) => {
        await state.rollbackHandoffState(...args);
        throw new Error(secret);
      },
    });
    _setScript(state.buildGconvSessionId(cid), [{
      type: "__call_tool__",
      name: "hand_off_to",
      input: { to: AGENT_NAME, message: secret, resume: "private resume" },
    }, { type: "final", text: "Commander recovered state failure" }]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "final", text: "successful Agent reply" }]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "state transaction" });
    await waitForQuiescent(TEST_UID, cid);

    const persisted = await state.readState(TEST_UID, cid);
    expect(persisted.active_recipient).toBeUndefined();
    expect(persisted.orchestration_ledger).toBeUndefined();
    expect(handoffResult()).toMatchObject({
      content: JSON.stringify({ ok: false, error: "Handoff state could not be finalized safely." }),
      isError: true,
    });
    expect(handoffResult()?.endTurn).toBeUndefined();
    expect(terminalCalls).toBe(0);
    const handoffWarnings = loggerMocks.warn.mock.calls.filter(
      ([message]) => String(message).startsWith("handoff finalization"),
    );
    expect(handoffWarnings.map(([message]) => message)).toEqual([
      "handoff finalization state commit failed",
      "handoff finalization rollback failed",
    ]);
    expect(handoffWarnings[0]?.[1]).toMatchObject({
      cid: `${cid.slice(0, 4)}...${cid.slice(-4)}`,
      actor_id: `${AGENT_ID.slice(0, 4)}...${AGENT_ID.slice(-4)}`,
      error: {
        name: "Error",
        message: "Handoff durable finalization failed.",
      },
    });
    expect(handoffWarnings[1]?.[1]).toMatchObject({
      error: {
        name: "Error",
        message: "Handoff state rollback failed.",
      },
    });
    const warningText = JSON.stringify(handoffWarnings);
    expect(warningText).not.toContain(secret);
    expect(warningText).not.toContain("private resume");
    expect(warningText).not.toContain(AGENT_NAME);
    expect(warningText).not.toContain(AGENT_ID);
    expect(warningText).not.toContain(cid);
  });
});

describe("group_chat bus integration › handoff finalization races", () => {
  async function makeInteractive(): Promise<void> {
    const paths = await import("../../../../src/main/paths");
    const file = path.join(paths.agentDir(TEST_UID, AGENT_ID), "agent.json");
    const agent = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...agent, interactive: true }), "utf8");
  }

  function resultForHandoff() {
    return _recordedToolResults.find((result) => result.name === "hand_off_to");
  }

  async function expectFailedFinalization(cid: string) {
    const state = await import("../../../../src/main/features/group_chat/state");
    const collaboration = await import("../../../../src/main/features/group_chat/collaboration");
    const persisted = await state.readState(TEST_UID, cid);
    expect(persisted.active_recipient).toBeUndefined();
    expect(persisted.orchestration_ledger).toBeUndefined();
    const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    const handoff = run?.steps.find((step) => step.source_tool === "hand_off_to");
    expect(handoff).toMatchObject({
      status: "failed",
      result_summary: "Handoff finalization failed.",
      attempts: [expect.objectContaining({ status: "completed" })],
    });
    expect(resultForHandoff()?.endTurn).toBeUndefined();
  }

  it.each(["before_commit", "during_write", "after_commit"] as const)(
    "rolls back and fails workflow when parent abort arrives $s",
    async (phase) => {
      const cid = newCid();
      const state = await import("../../../../src/main/features/group_chat/state");
      const bus = await import("../../../../src/main/features/group_chat/bus");
      await makeInteractive();
      let hookRan = false;
      let terminalCalls = 0;
      (bus as any)._setTerminalHandoffObserverForTest?.(() => {
        terminalCalls += 1;
      });
      const abortParent = () => {
        hookRan = true;
        abortRaceProbe.parentController?.abort({ kind: "parent_abort" });
      };
      if (phase === "before_commit") {
        (bus as any)._setBeforeHandoffStateCommitForTest?.(abortParent);
      } else if (phase === "during_write") {
        (state as any)._setHandoffStateWriteBoundaryHookForTest?.(
          async (boundary: string) => {
            if (boundary === "after_write") abortParent();
          },
        );
      } else {
        (bus as any)._setAfterHandoffStateCommitForTest?.(abortParent);
      }
      _setScript(state.buildGconvSessionId(cid), [
        {
          type: "__call_tool_parent_abort_controlled__",
          name: "hand_off_to",
          input: {
            to: AGENT_NAME,
            message: "finish before abort",
            resume: "resume after final Agent",
          },
        },
        { type: "final", text: "Commander retained control" },
      ]);
      _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
        { type: "final", text: "successful Agent result" },
      ]);

      bus.subscribe(TEST_UID, cid, () => {});
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: "user",
        text: "race finalization",
      });
      await waitForQuiescent(TEST_UID, cid);

      expect(hookRan).toBe(true);
      expect(terminalCalls).toBe(0);
      await expectFailedFinalization(cid);
    },
  );

  it("rolls back after drop begins between commit and terminal callback", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    await makeInteractive();
    let hookRan = false;
    let terminalCalls = 0;
    let dropPromise: Promise<void> | undefined;
    (bus as any)._setTerminalHandoffObserverForTest?.(() => {
      terminalCalls += 1;
    });
    (bus as any)._setAfterHandoffStateCommitForTest?.(async () => {
      hookRan = true;
      dropPromise = bus.dropConv(TEST_UID, cid);
      expect(
        await waitUntil(
          () => (bus._cidStateForTest(TEST_UID, cid) as any)?.terminating === true,
        ),
      ).toBe(true);
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "hand_off_to",
        input: {
          to: AGENT_NAME,
          message: "finish before drop",
          resume: "resume after final Agent",
        },
      },
      { type: "final", text: "must not claim terminal delivery" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "successful Agent result" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "drop race",
    });
    expect(await waitUntil(() => hookRan, 5000)).toBe(true);
    await dropPromise;

    expect(hookRan).toBe(true);
    expect(terminalCalls).toBe(0);
    await expectFailedFinalization(cid);
  });

  it("keeps a form owner without inventing a Commander resume ledger when resume is omitted", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    let terminalCalls = 0;
    (bus as any)._setTerminalHandoffObserverForTest?.(() => {
      terminalCalls += 1;
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "hand_off_to",
        input: { to: AGENT_NAME, message: "collect direct form input" },
      },
      { type: "final", text: "paused" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      {
        type: "final",
        text: `Need input.\n<agent-input-form>\n${JSON.stringify({
          fields: [
            { id: "topic", label: "Topic", type: "text", required: true },
          ],
        })}\n</agent-input-form>`,
      },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "ask directly",
    });
    await waitForQuiescent(TEST_UID, cid);

    const persisted = await state.readState(TEST_UID, cid);
    expect(persisted.active_recipient).toBe(AGENT_ID);
    expect(persisted.orchestration_ledger).toBeUndefined();
    expect(resultForHandoff()?.content).toContain("<blocked-on-form");
    expect(resultForHandoff()?.endTurn).toBeUndefined();
    expect(terminalCalls).toBe(0);
  });

  it("never queues a Commander resume after parent cancellation at enqueue", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    let terminalCalls = 0;
    bus._setTerminalHandoffObserverForTest(() => { terminalCalls++; });
    bus._setBeforeHandoffResumeEnqueueForTest(() => {
      abortRaceProbe.parentController!.abort({ kind: "parent_abort" });
    });
    const sid = state.buildGconvSessionId(cid);
    _setScript(sid, [
      { type: "__call_tool_parent_abort_controlled__", name: "hand_off_to",
        input: { to: AGENT_NAME, message: "noninteractive final", resume: "continue after final" } },
      { type: "final", text: "Commander retained control" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "final", text: "successful Agent result" }]);
    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "cancel before resume" });
    await waitForQuiescent(TEST_UID, cid);
    expect(terminalCalls).toBe(0);
    expect((await readConversationMessages(cid)).filter(row => row.text?.startsWith("Orchestration resume from @"))).toEqual([]);
    await expectFailedFinalization(cid);
  });

  it.each(["请整理报告", "不要让 Writer 接管对话", "示例：接下来由Writer和我沟通", "接下来由其他助手和我沟通"])(
    "keeps interactive delivery one-shot without a matching takeover request: %s", async text => {
      const cid = newCid();
      await makeInteractive();
      const state = await import("../../../../src/main/features/group_chat/state");
      const bus = await import("../../../../src/main/features/group_chat/bus");
      const sid = state.buildGconvSessionId(cid);
      _setScript(sid, [{ type: "__call_tool__", name: "hand_off_to",
        input: { to: AGENT_NAME, message: "接下来由Writer和我沟通" } }]);
      _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "final", text: "已交付报告" }]);
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text });
      await waitForQuiescent(TEST_UID, cid);
      expect(resultForHandoff()?.endTurn).toBe(true);
      expect((await state.readState(TEST_UID, cid)).active_recipient).toBeUndefined();
      _setScript(sid, [{ type: "final", text: "项目进展正常" }]);
      const next = await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "查看项目进展" });
      await waitForQuiescent(TEST_UID, cid);
      expect(next.to).toEqual(["commander"]);
      expect((await readConversationMessages(cid)).filter(row => row.text === "已交付报告")).toHaveLength(1);
    });

  it("rolls back an atomic commit and fails workflow when resume enqueue fails", async () => {
    const cid = newCid();
    const secret = "synthetic-secret RAW_ENQUEUE_FAILURE /private/path token=secret";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    let terminalCalls = 0;
    (bus as any)._setTerminalHandoffObserverForTest?.(() => {
      terminalCalls += 1;
    });
    (bus as any)._setBeforeHandoffResumeEnqueueForTest?.(() => {
      throw new Error(secret);
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "hand_off_to",
        input: {
          to: AGENT_NAME,
          message: "noninteractive final",
          resume: "continue Commander work",
        },
      },
      { type: "final", text: "Commander reports finalization failure" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "successful Agent result" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "enqueue failure",
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(terminalCalls).toBe(0);
    await expectFailedFinalization(cid);
    expect(JSON.stringify(loggerMocks.warn.mock.calls)).not.toContain(secret);
  });

  it("settles workflow failure even when CAS rollback cleanup fails", async () => {
    const cid = newCid();
    const secret = "synthetic-secret RAW_ROLLBACK_FAILURE /private/path token=secret";
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    (bus as any)._setHandoffStateHooksForTest?.({
      commitHandoffState: state.commitHandoffState,
      rollbackHandoffState: async () => {
        throw new Error(secret);
      },
    });
    (bus as any)._setBeforeHandoffResumeEnqueueForTest?.(() => {
      throw new Error("stable enqueue failure");
    });
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "hand_off_to",
        input: {
          to: AGENT_NAME,
          message: "rollback cleanup",
          resume: "continue Commander work",
        },
      },
      { type: "final", text: "Commander reports cleanup failure" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "successful Agent result" },
    ]);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "rollback cleanup failure",
    });
    await waitForQuiescent(TEST_UID, cid);

    const run = await (
      await import("../../../../src/main/features/group_chat/collaboration")
    ).readActiveWorkflowRun(TEST_UID, cid);
    expect(
      run?.steps.find((step) => step.source_tool === "hand_off_to"),
    ).toMatchObject({ status: "failed" });
    const handoffLogs = loggerMocks.warn.mock.calls.filter(([message]) =>
      String(message).startsWith("handoff finalization"),
    );
    expect(handoffLogs.map(([message]) => message)).toContain(
      "handoff finalization rollback failed",
    );
    expect(JSON.stringify(handoffLogs)).not.toContain(secret);
  });
});

describe("group_chat bus › desktop message broadcaster", () => {
  it("notifies the registered broadcaster for every persisted message and survives listener errors", async () => {
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const state = await import("../../../../src/main/features/group_chat/state");
    const cid = newCid();
    const seen: Array<Record<string, unknown>> = [];
    let first = true;
    bus.setGroupChatMessageBroadcaster((info) => {
      seen.push(info);
      if (first) {
        first = false;
        throw new Error("listener explosion must not break the bus");
      }
    });
    try {
      bus.subscribe(TEST_UID, cid, () => {});
      const msg = await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: "user",
        text: "广播探针",
      });
      await waitForQuiescent(TEST_UID, cid);

      // The first call threw; the same enqueue must still have delivered its
      // broadcast (fire-and-forget per call) and the turn must complete.
      expect(seen.length).toBeGreaterThanOrEqual(1);
      const info = seen.find((row) => row.msgId === msg.id);
      expect(info).toMatchObject({
        uid: TEST_UID,
        cid,
        from: state.USER_ID,
      });
    } finally {
      bus.setGroupChatMessageBroadcaster(null);
    }
  });

  it("stays silent when no broadcaster is registered", async () => {
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const cid = newCid();
    bus.setGroupChatMessageBroadcaster(null);
    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "静默探针",
    });
    await waitForQuiescent(TEST_UID, cid);
    // Reaching here without a throw is the assertion: an unset broadcaster
    // is the pre-fix steady state for external inbound paths.
  });
});

describe("group_chat › current conversation space changes", () => {
  it.each(["。", "，"])("finishes the same turn's remaining task after %s in the new workspace", async (separator) => {
    const chats = await import("../../../../src/main/features/chats");
    const spaces = await import("../../../../src/main/features/spaces");
    const groupChat = await import("../../../../src/main/features/group_chat");
    const state = await import("../../../../src/main/features/group_chat/state");
    const { getConversationWorkspacePath } = await import("../../../../src/main/features/group_chat/conv_workspace");
    const from = await spaces.createSpace(TEST_UID, { name: "职场" });
    const to = await spaces.createSpace(TEST_UID, { name: "教育" });
    if (!from.ok || !to.ok) throw new Error("space fixture failed");
    const cid = newCid();
    await chats.createConversation(TEST_UID, {
      conversationId: cid, title: "接续任务测试", spaceId: from.space.space_id,
    });
    const originalDir = await getConversationWorkspacePath(TEST_UID, cid);
    _scripts.set(state.buildGconvSessionId(cid), [[{ type: "final", text: "这是讨论摘要。" }]]);
    const request = `把当前会话移到『教育』${separator}然后总结这段讨论。`;
    const submission = { userId: TEST_UID, cid, text: request, submit_request_id: "submit-space-and-summary" };
    expect(await groupChat.send(submission)).toMatchObject({ ok: true });
    await waitForQuiescent(TEST_UID, cid);
    expect(await groupChat.send(submission)).toMatchObject({ ok: true });
    expect(await chats.conversationSpaceId(TEST_UID, cid)).toBe(to.space.space_id);
    expect(_recordedCalls).toHaveLength(1);
    expect(_recordedCalls[0].message).toContain("然后总结这段讨论。");
    expect(_recordedCalls[0].message).not.toContain("把当前会话移到");
    expect(_recordedCalls[0].workingDir).toBe(await getConversationWorkspacePath(TEST_UID, cid));
    expect(_recordedCalls[0].workingDir).not.toBe(originalDir);
    const history = await chats.getMessages(TEST_UID, cid);
    expect(history.filter(row => row.from === "user").map(row => row.text)).toEqual([request]);
    expect(history.filter(row => row.from === "commander" && row.turn_end).map(row => row.text))
      .toEqual(["这是讨论摘要。"]);
  });

  it("moves the existing chat on the reported user request and broadcasts the settled binding", async () => {
    const chats = await import("../../../../src/main/features/chats");
    const spaces = await import("../../../../src/main/features/spaces");
    const groupChat = await import("../../../../src/main/features/group_chat");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const { getConversationWorkspacePath } = await import("../../../../src/main/features/group_chat/conv_workspace");
    const from = await spaces.createSpace(TEST_UID, { name: "职场" });
    const to = await spaces.createSpace(TEST_UID, { name: "教育" });
    if (!from.ok || !to.ok) throw new Error("space fixture failed");
    const cid = newCid();
    await chats.createConversation(TEST_UID, {
      conversationId: cid, title: "场景切换测试", spaceId: from.space.space_id,
    });
    const oldWorkspace = await getConversationWorkspacePath(TEST_UID, cid);
    fs.mkdirSync(oldWorkspace, { recursive: true });
    fs.writeFileSync(path.join(oldWorkspace, "notes.txt"), "carry this file");
    expect(await chats.conversationSpaceId(TEST_UID, cid)).toBe(from.space.space_id);

    const broadcasts: Array<import("../../../../src/main/features/group_chat/bus").GroupChatMessageBroadcast> = [];
    bus.setGroupChatMessageBroadcaster(event => broadcasts.push(event));
    try {
      const request = "现在不谈职场工作了，我想开始学习英语口语。请根据聊天内容识别学习场景，并自动把这个对话切换到已有的'教育'工作空间。不要创建新空间，不要编辑配置文件，也不要保存认知；如果不能切换，请如实说明。";
      const submission = { userId: TEST_UID, cid, text: request, submit_request_id: "submit-space-move" };
      expect(await groupChat.send(submission)).toMatchObject({ ok: true });
      await waitForQuiescent(TEST_UID, cid);
      expect(await groupChat.send(submission)).toMatchObject({ ok: true });

      expect(await chats.conversationSpaceId(TEST_UID, cid)).toBe(to.space.space_id);
      expect((await chats.listSpaceConversations(TEST_UID, from.space.space_id)).map(row => row.conversation_id)).not.toContain(cid);
      expect(await chats.listSpaceConversations(TEST_UID, to.space.space_id)).toEqual(
        expect.arrayContaining([expect.objectContaining({ conversation_id: cid })]),
      );
      const newWorkspace = await getConversationWorkspacePath(TEST_UID, cid);
      expect(newWorkspace).not.toBe(oldWorkspace);
      expect(fs.readFileSync(path.join(newWorkspace, "notes.txt"), "utf8")).toBe("carry this file");
      expect(await spaces.listReceptionSpacesReadOnly(TEST_UID)).toHaveLength(2);
      const history = await chats.getMessages(TEST_UID, cid);
      expect(history.filter(row => row.text === request)).toHaveLength(1);
      const result = history.find(row => row.from === "commander" && row.turn_end);
      expect(result).toMatchObject({ text: expect.stringContaining("教育") });
      expect(broadcasts.filter(event => event.spaceChanged)).toEqual([
        expect.objectContaining({ cid, msgId: result?.id, turnEnd: true }),
      ]);
      expect(_recordedCalls).toEqual([]);
    } finally {
      bus.setGroupChatMessageBroadcaster(null);
    }
  });

  it.each([
    { target: "另一个用户的空间", code: "not_found" },
    { target: "教育工作空间", code: "ambiguous" },
  ])("keeps the current binding when $target cannot be uniquely resolved", async ({ target, code }) => {
    const chats = await import("../../../../src/main/features/chats");
    const spaces = await import("../../../../src/main/features/spaces");
    const groupChat = await import("../../../../src/main/features/group_chat");
    const from = await spaces.createSpace(TEST_UID, { name: "职场" });
    if (!from.ok) throw new Error("space fixture failed");
    for (const name of ["教育", "教育工作空间"]) {
      expect(await spaces.createSpace(TEST_UID, { name })).toMatchObject({ ok: true });
    }
    expect(await spaces.createSpace("other-user", { name: "另一个用户的空间" })).toMatchObject({ ok: true });
    const cid = newCid();
    await chats.createConversation(TEST_UID, { conversationId: cid, title: "切换安全检查", spaceId: from.space.space_id });
    expect(await groupChat.send({ userId: TEST_UID, cid, text: "把当前会话移到" + target })).toMatchObject({ ok: true });
    await waitForQuiescent(TEST_UID, cid);
    expect(await chats.conversationSpaceId(TEST_UID, cid)).toBe(from.space.space_id);
    expect(await chats.getMessages(TEST_UID, cid)).toEqual(expect.arrayContaining([
      expect.objectContaining({ from: "commander", turn_end: true, failure_code: "conversation_space_move_" + code }),
    ]));
  });

  it("recovers a saved switch request that was interrupted before reaching the turn queue", async () => {
    const chats = await import("../../../../src/main/features/chats");
    const spaces = await import("../../../../src/main/features/spaces");
    const groupChat = await import("../../../../src/main/features/group_chat");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const to = await spaces.createSpace(TEST_UID, { name: "教育" });
    if (!to.ok) throw new Error("space fixture failed");
    const cid = newCid();
    await chats.createConversation(TEST_UID, { conversationId: cid, title: "切换恢复检查" });
    const submission = {
      userId: TEST_UID, cid, text: "请把当前会话移到「教育」", submit_request_id: "submit-space-recovery",
    };
    bus._setBeforeQueueDispatchForTest(() => {
      throw Object.assign(new Error("simulated interrupted dispatch"), { code: "TEST_CRASH_AFTER_MESSAGE_APPEND" });
    });
    try {
      expect(await groupChat.send(submission)).toMatchObject({ ok: false });
      expect(await chats.conversationSpaceId(TEST_UID, cid)).toBeUndefined();
    } finally {
      bus._setBeforeQueueDispatchForTest(null);
    }
    expect(await groupChat._readSubmitClaim(TEST_UID, cid, submission.submit_request_id)).toMatchObject({
      conversation_space_move: true,
    });
    expect(await groupChat.send(submission)).toMatchObject({ ok: true });
    await waitForQuiescent(TEST_UID, cid);
    const history = await chats.getMessages(TEST_UID, cid);
    expect({ sid: await chats.conversationSpaceId(TEST_UID, cid), replies: history.filter(row => row.from === "commander").map(row => row.text), modelCalls: _recordedCalls.length })
      .toEqual({ sid: to.space.space_id, replies: [expect.stringContaining("教育")], modelCalls: 0 });
    expect((await chats.getMessages(TEST_UID, cid)).filter(row => row.from === "user")).toHaveLength(1);
  });

  it.each([
    "请解释「已准备。把当前会话移动到教育工作空间。」的含义。",
    "请不要把这个对话切换到已有的「教育」工作空间。",
    "把这个对话切换到已有的「教育」工作空间。不要切换了。",
    "怎么把当前会话移动到教育工作空间？",
    "我们想开始学英语口语。",
  ])("treats %s as ordinary chat text", async (text) => {
    const { parseConversationSpaceMove } = await import("../../../../src/main/features/group_chat/conversation-space-change");
    expect(parseConversationSpaceMove(text)).toBeUndefined();
  });
});




describe('A1 exact parent invocation propagation', () => {
  it.each(['dispatch_to', 'hand_off_to'])('captures %s invocation + actual UI/observed parent before await and actual latest attempt after start', async toolName => {
    const cid = newCid();
    const state = await import('../../../../src/main/features/group_chat/state');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const collaboration = await import('../../../../src/main/features/group_chat/collaboration');
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const agent = JSON.parse(fs.readFileSync(agentFile, 'utf8')); agent.runtime = { kind: 'p3394-gateway', cli: 'hermes' }; fs.writeFileSync(agentFile, JSON.stringify(agent));
    const invocation = { toolUseId: 'parent-real-sdk-provider-call', toolName, sessionId: state.buildGconvSessionId(cid), turnId: 19 };
    let parentObserved: any;
    bus._setGroupChatTaskBridgeForTest({
      startRun: async () => ({ taskId: 'actual-root-task' }),
      startTurn: async (input: any) => { if (input.actorKind === 'commander') parentObserved = input; return { taskId: input.actorKind === 'commander' ? 'actual-parent-observed' : 'actual-child-observed' }; },
      finishTask: async () => {},
    } as any);
    // Mutate the caller-owned object at the first async access admission seam.
    // The immutable SDK normally prevents this; here it detects host late reads.
    bus._setBeforeVisibleDispatchForTest(async () => { invocation.toolUseId = 'changed-too-late'; });
    _setScript(invocation.sessionId, [{ type: '__call_tool__', name: toolName, invocation, input: { to: AGENT_NAME, message: 'exact A1 child task' } }, { type: 'final', text: 'done' }]);
    localRunnerScripts.push([{ type: '__return__', status: 'completed', output: 'child result' }]);
    bus.subscribe(TEST_UID, cid, () => {});
    const source = await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'actual parent UI source' });
    await waitForQuiescent(TEST_UID, cid);
    expect(_recordedToolErrors).toEqual([]); expect(p3394GatewayCalls).toHaveLength(1);
    const child = p3394GatewayCalls[0];
    expect(child.parentInvocation).toMatchObject({ toolUseId: 'parent-real-sdk-provider-call', toolName, sessionId: state.buildGconvSessionId(cid), turnId: 19,
      uiTurnId: parentObserved.turnId, sourceMessageId: source.id, actorId: 'commander', rootTaskId: 'actual-root-task', observedTaskId: 'actual-parent-observed' });
    expect(child.parentInvocation.uiTurnId).not.toBe(child.turnId); expect(child.sourceMessageId).not.toBe(source.id);
    expect(child.observedTaskId).toBe('actual-child-observed'); expect(child.executionId).toBe('turn-' + child.turnId);
    const workflow = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    const step = workflow!.steps.find(s => s.id === child.workflowStepId)!;
    expect(child.workflowRunId).toBe(step.run_id); expect(child.workflowAttempt).toBe(step.attempts!.at(-1)!.attempt);
    expect(child.parentInvocation.runId).toBe(child.runId);
  });
});


describe('A1 optional identity legacy compatibility', () => {
  it('keeps a legacy direct turn after retry preparation without treating an old terminal attempt as the new attempt', async () => {
    const cid = newCid();
    const state = await import('../../../../src/main/features/group_chat/state');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const collaboration = await import('../../../../src/main/features/group_chat/collaboration');
    const prepared = await collaboration.prepareNestedDispatchStep(TEST_UID, cid, { objective: 'legacy retry', task: 'legacy native task', actor_id: AGENT_ID, actor_kind: 'agent', source_tool: 'dispatch_to' });
    await collaboration.beginWorkflowStepAttempt(TEST_UID, cid, prepared.step.id, { actor_id: AGENT_ID, actor_kind: 'agent' });
    await collaboration.startPreparedNestedDispatchStep(TEST_UID, cid, prepared.step.id);
    await collaboration.finishWorkflowStepAttempt(TEST_UID, cid, prepared.step.id, { status: 'failed', failure_code: 'runtime_failed' });
    await collaboration.finishNestedDispatchStep(TEST_UID, cid, prepared.step.id, { error: 'old failed attempt' });
    await collaboration.prepareWorkflowStepForRetry(TEST_UID, cid, prepared.step.id);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: 'final', text: 'legacy direct turn still runs' }]);
    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'commander', forceTo: [AGENT_ID], text: 'legacy direct continuation', workflow_step_id: prepared.step.id });
    await waitForQuiescent(TEST_UID, cid);
    expect(_recordedCalls.some(call => call.sid === state.buildGmemberSessionId(cid, AGENT_ID))).toBe(true);
    const workflow = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
    expect(workflow!.steps.find(step => step.id === prepared.step.id)?.attempts).toHaveLength(1);
  });
});


describe('A2 native foreground normal settlement', () => {
  it('retains an actual native receipt and exact parent result on the existing real bus path', async () => {
    const state = await import('../../../../src/main/features/group_chat/state');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const personal = await import('../../../../src/main/features/personal_bot');
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const sessions = await import('../../../../src/main/model/core-agent/session-store');
    const cid = (await personal.openPersonalBotConversation(TEST_UID,{agentId:AGENT_ID})).conversation_id; cidsToDrop.add(cid);
    const run = await store.createRun({uid:TEST_UID,cid,personalBotOwnerId:AGENT_ID,submittedText:'native receipt original',memberAgentIds:[AGENT_ID],mentionAgentIds:[AGENT_ID]});
    const sid = state.buildGconvSessionId(cid);
    _setScript(sid,[{type:'__a2_host_fixture__',run:async (opts:any) => {
      const file = sessions.resolveSessionPath(TEST_UID,sid); fs.mkdirSync(path.dirname(file),{recursive:true});
      fs.writeFileSync(file,JSON.stringify({role:'assistant',turnId:1,content:[{type:'tool_use',id:'native-owned-call',name:'dispatch_to',input:{}}]})+'\n');
      const tool = opts.extraTools.find((t:any) => t.name === 'dispatch_to');
      const result = await tool.execute({to:AGENT_NAME,message:'native child work',kstar:'skip'}, {signal:opts.abortSignal,state:{},invocation:{toolUseId:'native-owned-call',toolName:'dispatch_to',sessionId:sid,turnId:1}});
      await opts.onCanonicalToolResult({invocation:{toolUseId:'native-owned-call',toolName:'dispatch_to',sessionId:sid,turnId:1},result:{content:result.content}});
    }},{type:'final',text:'parent processed native result'}]);
    _setScript(state.buildGmemberSessionId(cid,AGENT_ID),[{type:'final',text:'native durable child reply'}]);
    bus.subscribe(TEST_UID,cid,() => {});
    await bus.enqueue({uid:TEST_UID,cid,fromActorId:'user',text:'native receipt original',runId:run!.run_id,forceTo:['commander'],member_snapshot:{personal_bot_owner_id:AGENT_ID,member_agent_ids:[AGENT_ID],mention_agent_ids:[AGENT_ID]}});
    await waitForQuiescent(TEST_UID,cid);
    const actual = await store.readRun(TEST_UID,cid,run!.run_id);
    expect(actual?.execution_ledger?.executions).toHaveLength(1);
    expect(actual?.execution_ledger?.executions[0].settlement).toMatchObject({terminal:'done',taskStatus:'completed',workflowStatus:'completed'});
    expect(actual?.execution_ledger?.parentResults).toHaveLength(1);
    expect(actual?.actors.find(a => a.agent_id === AGENT_ID)?.produced?.messages).toBe(1);
    expect(_recordedCalls.filter(c => c.sid === state.buildGmemberSessionId(cid,AGENT_ID))).toHaveLength(1);
  });
});

describe("Main BOT dispatch and handback", () => {
  it("keeps group history separate and routes the next turn to its selected owner", async () => {
    const bot = await import("../../../../src/main/features/main_bot");
    const group = await import("../../../../src/main/features/group_chat");
    const state = await import("../../../../src/main/features/group_chat/state");
    const { conversation_id: cid } = await bot.createMainBotGroup(TEST_UID, "Writing", [AGENT_ID], "GROUP_PURPOSE", AGENT_ID);
    cidsToDrop.add(cid);
    expect(cid).not.toBe(bot.primaryMainBotConversationId());
    _setScript(state.buildGconvSessionId(cid), [{ type: "final", text: "GROUP_TITLE_FIXTURE" }]);
    expect((await group.send({ userId: TEST_UID, cid, recipient_agent_id: "commander", recipient_origin: "user_selection", text: "Pick a title." })).ok).toBe(true);
    await waitForQuiescent(TEST_UID, cid);
    const sid = state.buildGmemberSessionId(cid, AGENT_ID);
    _setScript(sid, [{ type: "final", text: "GROUP_DRAFT_FIXTURE" }]);
    const receipt = await group.send({ userId: TEST_UID, cid, text: "Use that title." });
    expect(receipt.ok, JSON.stringify(receipt)).toBe(true);
    await waitForQuiescent(TEST_UID, cid);
    const call = _recordedCalls.find(c => c.sid === sid);
    expect(call?.message).toContain("GROUP_TITLE_FIXTURE");
    expect(call?.message).toContain("GROUP_PURPOSE");
    await bot.setMainBotGroupArchived(TEST_UID, cid, true);
    expect((await group.send({ userId: TEST_UID, cid, text: "Try again" })).ok).toBe(false);
  });

  it("keeps a delegated group draft in the group without creating a private mirror", async () => {
    const bot = await import("../../../../src/main/features/main_bot");
    const group = await import("../../../../src/main/features/group_chat");
    const state = await import("../../../../src/main/features/group_chat/state");
    const { conversation_id: cid } = await bot.createMainBotGroup(TEST_UID, "Review", [AGENT_ID]);
    cidsToDrop.add(cid);
    _setScript(state.buildGconvSessionId(cid), [
      { type: "__call_tool__", name: "dispatch_to", input: { to: AGENT_ID, message: "要办成什么：写一篇作文。背景：群内写作。用户的要求：写作文。执行前确认：不用确认。", kstar: "skip" } },
      { type: "final", text: "GROUP_FINAL" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "final", text: "UNIQUE_GROUP_DRAFT" }]);
    expect((await group.send({ userId: TEST_UID, cid, recipient_agent_id: "commander", recipient_origin: "user_selection", text: "Ask the writer for a draft." })).ok).toBe(true);
    await waitForQuiescent(TEST_UID, cid);
    const { conversationMessageFile } = await import("../../../../src/main/util/project-layout");
    const rows = fs.readFileSync(conversationMessageFile(TEST_UID, cid), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(rows.some(r => r.from === AGENT_ID && r.text?.includes("UNIQUE_GROUP_DRAFT") && (r.delegation_result || r.to.includes("user")) && !r.dispatch)).toBe(true);
    expect(rows.some(r => r.text === "GROUP_FINAL")).toBe(true);
    const { readPersonalBotThreadPage } = await import("../../../../src/main/features/personal_bot_thread");
    const page = await readPersonalBotThreadPage(TEST_UID, { assistantId: AGENT_ID, filter: { kind: "all-readable-spaces" } });
    expect(JSON.stringify(page.items)).not.toContain("UNIQUE_GROUP_DRAFT");
  });

  it("dispatches a listed ID, records delegation status cards, mirrors the 4-section brief to the assistant timeline, and delivers final output", async () => {
    const paths = await import("../../../../src/main/paths");
    const privateSkill = path.join(paths.agentEvolvedSkillsDir(TEST_UID, AGENT_ID), 'draft-only');
    fs.mkdirSync(privateSkill, { recursive: true });
    fs.writeFileSync(path.join(privateSkill, 'SKILL.md'), '---\nname: draft-only\ndescription: Only for the delegated writer.\n---\nDraft.\n');
    const mainBot = await import("../../../../src/main/features/main_bot");
    const group = await import("../../../../src/main/features/group_chat");
    const state = await import("../../../../src/main/features/group_chat/state");
    const { readPersonalBotThreadPage } = await import("../../../../src/main/features/personal_bot_thread");
    const { conversation_id: cid } = await mainBot.ensurePrimaryMainBotConversation(TEST_UID, "");
    cidsToDrop.add(cid);
    const brief = [
      "要办成什么：写一篇爱国类记叙文《那面旗》，800字左右，完成后回传由我排成 Word。",
      "背景：走具体人物小事路线，少喊口号。",
      "用户的要求：题目由主BOT定，具体内容由助手写。",
      "执行前确认：不用确认，直接写。",
    ].join("\n\n");
    _setScript(state.buildGconvSessionId(cid), [
      { type: "__call_tool__", name: "dispatch_to", input: { to: AGENT_NAME, message: brief, kstar: "skip" } },
      { type: "__call_tool__", name: "dispatch_to", input: { to: AGENT_ID, message: brief, kstar: "skip" } },
      { type: "final", text: "MAIN_BOT_FINAL_FIXTURE" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "final", text: "MAIN_BOT_DRAFT_FIXTURE" }]);
    const receipt = await group.send({ userId: TEST_UID, cid, recipient_agent_id: "commander",
      recipient_origin: "user_selection", text: "Ask the writing assistant to make a draft and then finalize it." });
    expect(receipt.ok).toBe(true);
    await waitForQuiescent(TEST_UID, cid);
    const worker = _recordedCalls.find(c => c.sid === state.buildGmemberSessionId(cid, AGENT_ID));
    expect(worker?.actorId).toBe(AGENT_ID);
    expect(worker?.actorSkills).toContain('draft-only');
    expect(_recordedCalls.filter(c => c.sid === state.buildGconvSessionId(cid))
      .every(c => !c.actorSkills?.includes('draft-only'))).toBe(true);
    expect(_recordedToolResults[0]?.content).toContain("exact assistant ID");
    expect(_recordedToolResults[1]?.content).toContain("MAIN_BOT_DRAFT_FIXTURE");
    const { conversationMessageFile } = await import("../../../../src/main/util/project-layout");
    const mainHistory = fs.readFileSync(conversationMessageFile(TEST_UID, cid), "utf8");
    expect(mainHistory).toContain("MAIN_BOT_FINAL_FIXTURE");
    expect(mainHistory).toContain("\"delegation_card\"");
    expect(mainHistory).toContain("\"status\":\"running\"");
    expect(mainHistory).toContain("\"status\":\"done\"");

    // Verify the specialist's own personal timeline received the forwarded brief & its draft reply.
    const threadPage = await readPersonalBotThreadPage(TEST_UID, {
      assistantId: AGENT_ID,
      filter: { kind: "all-readable-spaces" },
    });
    const texts = threadPage.items.map(item => String(item.message?.text || ""));
    expect(texts.some(t => t.includes("要办成什么：写一篇爱国类记叙文《那面旗》"))).toBe(true);
    expect(texts.some(t => t.includes("MAIN_BOT_DRAFT_FIXTURE"))).toBe(true);
    for (const item of threadPage.items) {
      if (item.origin.conversationId.startsWith("pbot-dg-")) {
        cidsToDrop.add(item.origin.conversationId);
        await waitForQuiescent(TEST_UID, item.origin.conversationId);
      }
    }
  });

  it("forwards a personal assistant's completed handback with reason into the primary Main BOT conversation", async () => {
    const mainBot = await import("../../../../src/main/features/main_bot");
    const { createConversation } = await import("../../../../src/main/features/chats");
    const group = await import("../../../../src/main/features/group_chat");
    const state = await import("../../../../src/main/features/group_chat/state");
    const cid = newCid();
    await createConversation(TEST_UID, { conversationId: cid, agentId: AGENT_ID,
      personalBotAgentId: AGENT_ID, personalBotDefaultScope: true });
    await state.setActiveRecipient(TEST_UID, cid, AGENT_ID);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "HAND_BACK_DRAFT_FIXTURE\n<handback reason=\"用户明确要求作文由我写、Word生成与交付归主BOT\" />" },
    ]);
    const receipt = await group.send({ userId: TEST_UID, cid, text: "Write a draft and hand it back to Main BOT." });
    expect(receipt.ok).toBe(true);
    await waitForQuiescent(TEST_UID, cid);
    const sessions = await mainBot.listMainBotConversations(TEST_UID);
    expect(sessions.length).toBeGreaterThanOrEqual(1);
    const target = mainBot.primaryMainBotConversationId("");
    expect(sessions.some(s => s.cid === target)).toBe(true);
    cidsToDrop.add(target);
    await waitForQuiescent(TEST_UID, target);
    expect(_recordedCalls.some(call => call.sid === state.buildGconvSessionId(target)
      && call.message.includes("HAND_BACK_DRAFT_FIXTURE"))).toBe(true);
    const { conversationMessageFile } = await import("../../../../src/main/util/project-layout");
    const sourceHistory = fs.readFileSync(conversationMessageFile(TEST_UID, cid), "utf8");
    expect(sourceHistory).toContain("\"handback_note\"");
    expect(sourceHistory).toContain("Word生成与交付归主BOT");
    const history = fs.readFileSync(conversationMessageFile(TEST_UID, target), "utf8");
    expect(history).toContain("forwarded_from");
    expect(history).toContain("HAND_BACK_FINAL_FIXTURE");
  });
});
