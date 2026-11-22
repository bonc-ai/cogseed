import { createNightlyCandidateFixture } from '../../../helpers/nightly-formation-fixture';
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
      if (request.source === "hand_off_to" && request.resume_instruction && context?.targetInteractive) {
        await state.setActiveRecipient(uid, request.conversation_id, request.agent_id);
      }
      if (request.source === "dispatch_to" || request.source === "run_worker" || (request.source === "hand_off_to" && request.resume_instruction && context?.targetInteractive)) {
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
        if (event?.type === "tool-event") {
          const phase = String((event as any).phase || "").toLowerCase();
          input.onCoordinatorActivity?.({
            kind: phase === "use" ? "tool_start" : phase === "result" ? "tool_result" : "activity",
            ...(event.callId ? { callId: event.callId } : {}),
            tool: event.tool || "tool",
          });
          input.onProcess?.({ type: "event", event: { stream: "cli", data: event } });
        } else if (event?.type === "process-info") {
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
      return { text };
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
  requestLaunchConfirm: vi.fn(async () => launchConfirmMock.result),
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
}));
// Records every model turn the bus drives, so tests can assert WHAT a given
// session actually received as its turn input (`opts.message`) — e.g. that a
// handback turn carried the worker's full reply, not a summary.
const _recordedCalls = vi.hoisted(
  () =>
    [] as Array<{
      sid: string;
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
    const events = queue.shift() || [{ type: "final", text: "" }];
    _scripts.set(scriptKey, queue);
    for (const ev of events) {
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
      // Tool-call execution: drives the REAL tool's execute() so the
      // staging → turn-end flush → spawn/dispatch paths actually run (the
      // plain text mock can't do this — hence the skipped @-chain tests).
      const toolCalls =
        ev?.type === "__call_tool__" ||
        ev?.type === "__call_tool_parent_abort__" ||
        ev?.type === "__call_tool_parent_abort_controlled__"
          ? [{ name: ev.name, input: ev.input || {} }]
          : ev?.type === "__call_tools_parallel__"
            ? (ev.calls || []).map((call: any) => ({
                name: call.name,
                input: call.input || {},
              }))
            : [];
      if (toolCalls.length) {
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
                state: {},
              });
              _recordedToolResults.push({
                name: call.name,
                content: String(res?.content || ""),
                executionMode: tool.executionMode,
                ...(res?.endTurn === true ? { endTurn: true } : {}),
                ...(res?.isError === true ? { isError: true } : {}),
              });
            } catch (error) {
              _recordedToolErrors.push({
                name: call.name,
                nameOfError: (error as Error)?.name || "Error",
                message: (error as Error)?.message || "",
              });
            }
          }),
        );
        continue;
      }
      if (ev?.type === "__throw__") {
        throw new Error(String(ev.message || "forced model throw"));
      }
      if (ev?.type === "__wait_for_abort__") {
        if (!opts.abortSignal?.aborted) {
          await new Promise<void>((resolve) => {
            opts.abortSignal?.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
        }
        if (typeof ev.afterAbort === "function") await ev.afterAbort();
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
let prevHostRouting: string | undefined;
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

type DelegatedAssetSurface = "dispatch_to" | "hand_off_to" | "run_worker_anonymous" | "run_worker_named";

async function createDelegatedAbilityAsset(
  label: string,
  scopePolicy?: { purposeTags?: string[] },
) {
  const candidates = await import("../../../../src/main/features/recall/candidate-service");
  const promoted = await createNightlyCandidateFixture(TEST_UID, {
    judgment: `Use the confirmed delegated asset for ${label}.`,
    summary: `Delegated asset ${label}`,
    suggestedType: "rule",
    suggestedScope: "review",
    sourceRefs: [{ kind: "execution", id: `exec-${label}` }],
  });
  const asset = (await candidates.promoteRecallCandidate(TEST_UID, promoted.id, {
    actor: "user",
    // 同模板夹具的语义相似度会触发防分裂闸门；这里显式模拟用户已确认新建。
    forceCreateSimilar: true,
    ...(scopePolicy ? { scopePolicy } : {}),
  })).asset;
  // Explicit grants are an active runtime path, so the fixture must be above
  // the existing maturity gate. This is not the Projection authorization under
  // test; it keeps the positive and rejection cases focused on that boundary.
  return (await (await import("../../../../src/main/features/recall/asset-service"))
    .setAbilityAssetMaturity(TEST_UID, asset.id, "transfer_validated"));
}

async function seedDelegatedProjection(
  cid: string,
  asset: Awaited<ReturnType<typeof createDelegatedAbilityAsset>>,
  status: "preview" | "confirmed" = "confirmed",
) {
  const store = await import("../../../../src/main/features/kstar/requirement-store");
  const projections = await import("../../../../src/main/features/recall/context-projection");
  const task = store.createKstarTaskRecord(TEST_UID, {
    conversationId: cid,
    title: "Delegated asset task",
  });
  const preview = await projections.previewContextProjection(TEST_UID, {
    taskRunId: task.id,
    purpose: "review",
  });
  if (!preview.assetIds.includes(asset.id)) {
    throw new Error("test fixture failed to place the asset in the Projection");
  }
  const projection = status === "confirmed"
    ? await projections.confirmContextProjection(TEST_UID, preview.id)
    : preview;
  const requirement = store.createKstarRequirementRecord(TEST_UID, {
    taskId: task.id,
    conversationId: cid,
    userMessageIds: ["msg-delegated-asset"],
    title: "Delegated asset requirement",
    goalText: "Review the delegated task",
  });
  requirement.projectionId = projection.id;
  requirement.projectionIds = [projection.id];
  task.requirementIds = [requirement.id];
  task.currentRequirementId = requirement.id;
  await store.replaceKstarTask(TEST_UID, task);
  await store.replaceKstarRequirement(TEST_UID, requirement);
  await store.writeConversationTaskState(TEST_UID, {
    ...store.createInitialConversationTaskState(TEST_UID, cid),
    currentTaskId: task.id,
    currentRequirementId: requirement.id,
    taskComplete: false,
  });
  return { asset, task, requirement, projection };
}

function delegatedToolInput(
  surface: DelegatedAssetSurface,
  assetIds: string[] | undefined,
  task = "review the delegated task",
): { name: string; input: Record<string, unknown>; targetSessionKey: string } {
  const grant = assetIds === undefined ? {} : { ability_assets: assetIds };
  if (surface === "dispatch_to") {
    return {
      name: "dispatch_to",
      input: { to: AGENT_NAME, message: task, ...grant },
      targetSessionKey: "agent",
    };
  }
  if (surface === "hand_off_to") {
    return {
      name: "hand_off_to",
      input: { to: AGENT_NAME, message: task, ...grant },
      targetSessionKey: "agent",
    };
  }
  if (surface === "run_worker_named") {
    return {
      name: "run_worker",
      input: { to: AGENT_NAME, task, ...grant },
      targetSessionKey: "agent",
    };
  }
  return {
    name: "run_worker",
    input: { task, ...grant },
    targetSessionKey: "anonymous",
  };
}

async function runDelegatedSurface(
  cid: string,
  surface: DelegatedAssetSurface,
  assetIds: string[] | undefined,
  task = "review the delegated task",
) {
  const state = await import("../../../../src/main/features/group_chat/state");
  const bus = await import("../../../../src/main/features/group_chat/bus");
  const tool = delegatedToolInput(surface, assetIds, task);
  _setScript(state.buildGconvSessionId(cid), [
    { type: "__call_tool__", name: tool.name, input: tool.input },
    { type: "final", text: "commander follow-up" },
  ]);
  if (tool.targetSessionKey === "agent") {
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "delegated agent result" },
    ]);
  } else {
    _setScript("gworker-*", [{ type: "final", text: "delegated worker result" }]);
  }
  await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: task });
  await waitForQuiescent(TEST_UID, cid);
  const results = _recordedToolResults.filter((result) => result.name === tool.name);
  return {
    result: results[results.length - 1],
    targetSessionId: tool.targetSessionKey === "agent"
      ? state.buildGmemberSessionId(cid, AGENT_ID)
      : undefined,
  };
}

const delegatedAssetSurfaces: DelegatedAssetSurface[] = [
  "dispatch_to",
  "hand_off_to",
  "run_worker_anonymous",
  "run_worker_named",
];

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cogseed-int-"));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  prevWakeGate = process.env.COGSEED_P3394_WAKE_GATE;
  prevHostRouting = process.env.COGSEED_KSTAR_HOST_ROUTING;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  process.env.COGSEED_P3394_WAKE_GATE = "0";
  // Host routing off by default in bus tests: dispatch-mechanism tests are
  // not governance tests. The dedicated host-routing describe enables it.
  process.env.COGSEED_KSTAR_HOST_ROUTING = "0";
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
  modelAbortMock.mockClear();
  modelAbortMock.mockReturnValue(0);
  modelSessionActiveMock.mockClear();
  modelSessionActiveMock.mockReturnValue(true);
  cidsToDrop.clear();
  vi.resetModules();
  // Default host-routing judge: non-trivial messages are tasks; a new task
  // never continues an open one (each task-shaped message opens/closes
  // cleanly). Individual tests may override via _setHostRoutingJudgeForTest.
  const busModule = await import("../../../../src/main/features/group_chat/bus");
  busModule._setHostRoutingJudgeForTest(async (message) => ({
    isTask: true,
    continuation: false,
  }));
  // Default auto-forecast generator: two plausible candidates so host
  // routing + dispatch tests never hit the real model runner. Individual
  // tests may override via _setAutoForecastGeneratorForTest.
  const autoForecast = await import("../../../../src/main/features/kstar/auto-forecast");
  autoForecast._setAutoForecastGeneratorForTest(async () => JSON.stringify([
    { id: 'c1', plan: ['Inspect', 'Verify'], expectedTools: ['read_file'], expectedActors: ['commander'], predictedResult: { summary: 'done' } },
    { id: 'c2', plan: ['Draft', 'Deliver'], expectedTools: ['write_file'], expectedActors: ['commander'], predictedResult: { summary: 'done too' } },
  ]));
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
  if (prevHostRouting === undefined) delete process.env.COGSEED_KSTAR_HOST_ROUTING;
  else process.env.COGSEED_KSTAR_HOST_ROUTING = prevHostRouting;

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

async function confirmKstarWakeForTest(cid: string, requestId: string): Promise<void> {
  const store = await import('../../../../src/main/features/kstar/requirement-store');
  const state = await store.readConversationTaskState(TEST_UID, cid);
  if (!state?.currentRequirementId) throw new Error(`missing KSTAR requirement for ${cid}`);
  const requirement = await store.readKstarRequirement(TEST_UID, state.currentRequirementId);
  if (!requirement?.projectionId) throw new Error(`missing KSTAR projection for ${cid}`);
  const projection = await import('../../../../src/main/features/recall/context-projection');
  const result = await projection.confirmAndApproveWake(TEST_UID, {
    cid,
    projectionId: requirement.projectionId,
    wakeRequestId: requestId,
  });
  if (!result.ok) throw new Error(result.error);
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
      queueMicrotask(() => input.onAbort(reason, reason === "tool_idle" ? 120_000 : 480_000));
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
      const { listAssetUsageReceipts } = await import("../../../../src/main/features/recall/asset-usage-receipt");
      expect(await listAssetUsageReceipts(TEST_UID)).toEqual([]);
    },
  );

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
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "__wait_for_abort__" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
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
    expect(await waitUntil(() => {
      const live = bus._cidStateForTest(TEST_UID, cid);
      return Boolean([...((live as any)?.workers?.values?.() || [])]
        .find((worker: any) => worker.running && worker.currentRunId === runA!.run_id));
    })).toBe(true);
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

    const calls = _recordedCalls.filter((call) => (
      call.sid === state.buildGmemberSessionId(cid, AGENT_ID)
    ));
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
    const cancel = vi.spyOn(runtime.cogseedRuntimeController, "cancelCogSeedTask")
      .mockResolvedValue(undefined as any);
    try {
      await bus.abort(TEST_UID, cid, {
        runId: runA!.run_id,
        agentIds: [AGENT_ID],
        reason: "member_removed",
      });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledWith(TEST_UID, taskA.task.taskId);
      expect(cancel).not.toHaveBeenCalledWith(TEST_UID, taskB.task.taskId);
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
    const cancel = vi.spyOn(runtime.cogseedRuntimeController, "cancelCogSeedTask")
      .mockResolvedValue(undefined as any);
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
      expect(tool?.inputSchema.properties.to).toBeTruthy(); // backward-compat schema field
      expect(tool?.inputSchema.properties.access_mode.enum).toContain('read');
      expect(tool?.inputSchema.properties.access_mode.enum).toContain('write');
      // Runtime enforcement, not schema: named/write run_worker is rejected in strict mode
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

  it('defaults an anonymous run_worker workflow step to read access', async () => {
    const cid = newCid();
    const state = await import('../../../../src/main/features/group_chat/state');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const collaboration = await import('../../../../src/main/features/group_chat/collaboration');
    const previous = process.env.COGSEED_LEGACY_RUN_WORKER_TEST;
    delete process.env.COGSEED_LEGACY_RUN_WORKER_TEST;
    try {
      _setScript(state.buildGconvSessionId(cid), [
        { type: '__call_tool__', name: 'run_worker', input: { task: 'count records only' } },
        { type: 'final', text: 'counted' },
      ]);
      _setScript('gworker-*', [{ type: 'final', text: '42' }]);
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'count records' });
      await waitForQuiescent(TEST_UID, cid);
      const run = await collaboration.readActiveWorkflowRun(TEST_UID, cid);
      const step = run?.steps.find((step) => step.source_tool === 'run_worker');
      expect(step).toBeTruthy();
      expect(step?.actor_kind).toBe('anonymous_worker');
      expect(step?.access_mode).toBe('read');
      // write_scopes absent for anonymous without explicit scopes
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

  it.each([false, true])("grants and settles dispatched ability assets (worker=%s)", async worker => {
    const conversation = await (await import('../../../../src/main/features/chats')).createConversation(TEST_UID, { title: 'Synthetic dispatch adoption' });
    const cid = conversation.conversation_id;
    cidsToDrop.add(cid);
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const candidates = await import("../../../../src/main/features/recall/candidate-service");
    // This assertion covers both sides of the boundary: the Commander must
    // receive host-owned Recall context, while the delegated Agent receives
    // only the explicit dispatch grant. Pin the projection explicitly so this
    // dispatch-boundary test does not depend on semantic-ranking heuristics.

    const candidate = await createNightlyCandidateFixture(TEST_UID, {
      judgment: "Never leak asset context into delegated turns unless the Commander grants it.",
      summary: "Commander-gated asset grant rule",
      suggestedType: "cognition",
      contentCategory: "rule",
      suggestedScope: "review",
      sourceRefs: [{ kind: "execution", id: "exec-gate" }],
    });
    const asset = (await candidates.promoteRecallCandidate(TEST_UID, candidate.id, { actor: "user" })).asset;
    // 自动投影只接纳 Transfer Verified 及以上。本用例考的是
    // "资产只经 Commander 分发、不由宿主注入 Agent"的契约，不是成熟度闸门，
    // 所以先把资产抬到够格的档位。
    await (await import("../../../../src/main/features/recall/asset-service")).setAbilityAssetMaturity(TEST_UID, asset.id, "transfer_validated");
    const projections = await import("../../../../src/main/features/recall/context-projection");
    const projection = await projections.previewContextProjection(TEST_UID, {
      taskRunId: "task-dispatch-boundary",
      purpose: "review",
      authorization: "user_confirmed",
      explicitAssetIds: [asset.id],
      confirm: true,
    });
    expect(projection.assetIds).toContain(asset.id);

    const AGENT_REPLY = "AGENT-OK-58d2";
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: worker ? "run_worker" : "dispatch_to",
        input: worker ? { task: "audit the flow", ability_assets: [asset.id] } : { to: AGENT_NAME, message: "audit the flow", ability_assets: [asset.id] },
      },
      { type: "final", text: "Synthesised." },
    ]);
    const agentSid = state.buildGmemberSessionId(cid, AGENT_ID);
    _setScript(worker ? 'gworker-*' : agentSid, [
      { type: '__complete_execution__', text: AGENT_REPLY },
      { type: '__emit_asset_usage_claim__', claim: { assetId: asset.id, assetVersion: asset.version, outputExcerpt: AGENT_REPLY } },
      { type: 'final', text: AGENT_REPLY },
    ]);
    const routing = await import('../../../../src/main/features/recall/capture-model-routing');
    const resultCheck = vi.spyOn(routing, 'runRecallCaptureModel').mockResolvedValue({ result: { text: JSON.stringify({ checks: [
      { assetId: asset.id, version: asset.version, status: 'complied', outputEvidence: { quote: AGENT_REPLY } },
    ] }), meta: {} } } as any);

    bus.subscribe(TEST_UID, cid, () => {});
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "run the audit",
      committedProjectionId: projection.id,
    });
    await waitForQuiescent(TEST_UID, cid);

    // The agent's system prompt received the Commander-granted asset block...
    const agentCall = _recordedCalls.find((c) => worker ? c.sid.startsWith("gworker-") : c.sid === agentSid);
    expect(agentCall).toBeTruthy();
    expect(agentCall!.suppliedAbilityAssets).toContainEqual({ assetId: asset.id, assetVersion: asset.version });
    expect(agentCall!.systemPrompt).toContain("<commander-dispatched-assets>");
    expect(agentCall!.systemPrompt).toContain(asset.title);
    // ...and NEVER the host-side confirmed-assets block.
    expect(agentCall!.systemPrompt).not.toContain("<confirmed-ability-assets>");
    // The Commander itself still gets automatic Recall injection.
    const commanderCall = [..._recordedCalls].reverse().find((c) => c.sid === state.buildGconvSessionId(cid));
    expect(commanderCall).toBeTruthy();
    expect(commanderCall!.systemPrompt).toContain("<confirmed-ability-assets>");

    // The dispatched grant landed in the usage ledger with outcome 'dispatched'.
    const usage = await import("../../../../src/main/features/recall/usage-service");
    const dispatchedRecords = (await usage.listRecallUsage(TEST_UID, asset.id))
      .filter((record) => record.outcome === "dispatched");
    expect(dispatchedRecords.length).toBeGreaterThanOrEqual(1);
    expect(dispatchedRecords[0]).toMatchObject({
      assetId: asset.id,
      assetVersion: asset.version,
      boundary: "real",
    });
    const injections = await (await import('../../../../src/main/features/recall/injection-receipt')).listInjectionReceipts(TEST_UID);
    const dispatched = injections.find(row => row.assetId === asset.id && row.status === 'dispatched');
    expect(dispatched?.dispatchBinding).toMatchObject({ conversationId: cid });
    expect(injections.filter(row => row.taskRunId === dispatched!.taskRunId && row.assetId === asset.id
      && row.status === 'omitted' && row.channel === 'catalog_hint')).toEqual([]);
    const observations = await (await import('../../../../src/main/features/recall/asset-usage-receipt')).listAssetUsageReceipts(TEST_UID);
    expect(observations.filter(row => row.taskRunId === dispatched!.taskRunId)).toEqual([
      expect.objectContaining({ assetId: asset.id, status: 'applied', projectionId: 'dispatch-turn' }),
    ]);
    expect(resultCheck.mock.calls.some(([, input]) => String(input.message).includes(AGENT_REPLY))).toBe(true);
    resultCheck.mockRestore();
  }, BUS_TEST_TIMEOUT_MS);

  it("授予不存在的资产 id 仍被拒，且错误不回显 id", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");

    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: { to: AGENT_NAME, message: "audit the flow", ability_assets: ["aa-does-not-exist"] },
      },
      { type: "final", text: "handled" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "MUST NOT RUN" },
    ]);

    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "run the audit" });
    await waitForQuiescent(TEST_UID, cid);

    const toolResult = _recordedToolResults.find((r) => r.name === "dispatch_to");
    expect(toolResult?.isError).toBe(true);
    expect(JSON.parse(toolResult!.content).error).toBe(
      "Unknown ability asset or unauthorized ability asset.",
    );
    expect(toolResult!.content).not.toContain("aa-does-not-exist");
    // The agent never started.
    expect(_recordedCalls.filter((c) => c.sid === state.buildGmemberSessionId(cid, AGENT_ID))).toHaveLength(0);
  }, BUS_TEST_TIMEOUT_MS);

  it("没有投影也能授予目录内资产", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const candidates = await import("../../../../src/main/features/recall/candidate-service");
    const assetService = await import("../../../../src/main/features/recall/asset-service");

    const candidate = await createNightlyCandidateFixture(TEST_UID, {
      judgment: "Delegated turns can use any catalog asset the Commander picks.",
      summary: "catalog-wide dispatch grant",
      suggestedType: "rule",
      suggestedScope: "review",
      sourceRefs: [{ kind: "execution", id: "exec-catalog" }],
    });
    const asset = (await candidates.promoteRecallCandidate(TEST_UID, candidate.id, { actor: "user" })).asset;
    await assetService.setAbilityAssetMaturity(TEST_UID, asset.id, "transfer_validated");

    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "dispatch_to",
        input: { to: AGENT_NAME, message: "audit the flow", ability_assets: [asset.id] },
      },
      { type: "final", text: "Synthesised." },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [{ type: "final", text: "AGENT-OK-CAT" }]);

    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "run the audit" });
    await waitForQuiescent(TEST_UID, cid, 6000);

    // 会话里没有任何 confirmed 投影，派单仍成立：被派发者只看到显式授予块。
    const agentCall = _recordedCalls.find((c) => c.sid === state.buildGmemberSessionId(cid, AGENT_ID));
    expect(agentCall).toBeTruthy();
    expect(agentCall!.systemPrompt).toContain("<commander-dispatched-assets>");
    expect(agentCall!.systemPrompt).toContain(asset.title);
    expect(agentCall!.systemPrompt).not.toContain("<confirmed-ability-assets>");
    const usage = await import("../../../../src/main/features/recall/usage-service");
    const dispatched = (await usage.listRecallUsage(TEST_UID, asset.id))
      .filter((record) => record.outcome === "dispatched");
    expect(dispatched.length).toBeGreaterThanOrEqual(1);
  }, 10_000);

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


  // 该直连 PID 探活契约在网关模式下暂不启用；恢复条件见 skip-allowlist。
  it.skip("CLI process-info accepts only a positive integer number as the in-memory PID", async () => {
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
    expect(String(persisted?.text || "")).toContain(
      "Model stream failed unexpectedly.",
    );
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

  // hand_off_to an INTERACTIVE agent: the agent answers the user, the commander
  // does NOT synthesize (no second commander bubble), and the floor moves to the
  // agent so the user's next no-@ message routes to it.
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
      text: "teach me this paper",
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

  it("manual @ to another agent while handed off makes that agent the sticky floor", async () => {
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
      text: "teach me",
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
      AGENT_ID,
    );

    const tutorCallsBefore = _recordedCalls.filter(
      (c) => c.sid === state.buildGmemberSessionId(cid, tutorId),
    ).length;
    const writerCallsBefore = _recordedCalls.filter(
      (c) => c.sid === state.buildGmemberSessionId(cid, AGENT_ID),
    ).length;
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "Writer: still here." },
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
      "no-@ follow-up should stay with the manually selected agent",
    ).toBe(writerCallsBefore + 1);
    expect(
      tutorCallsAfter,
      "no-@ follow-up must not snap back to the previous hand-off agent",
    ).toBe(tutorCallsBefore);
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
      text: "coach me",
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
      text: "帮我优化这个多 agent 调度，但先确认场景",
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
      text: "Research then write this paper.",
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
      text: "先让 coach 了解一下背景，然后你继续",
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


describe("group_chat bus integration › Recall asset usage receipt", () => {
  it("attaches the injected assets as a read-only citation receipt on the commander reply and records usage", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const layout = await import("../../../../src/main/util/project-layout");
    const storage = await import("../../../../src/main/storage");
    const fs = await import("node:fs");
    const path = await import("node:path");
    const candidates = await import("../../../../src/main/features/recall/candidate-service");
    const projections = await import("../../../../src/main/features/recall/context-projection");

    const candidate = await createNightlyCandidateFixture(TEST_UID, {
      judgment: "Keep OAuth state checks before token exchange.",
      summary: "OAuth state check rule",
      suggestedType: "rule",
      suggestedScope: "review",
      sourceRefs: [{ kind: "execution", id: "exec-receipt" }],
    });
    const asset = (await candidates.promoteRecallCandidate(TEST_UID, candidate.id, { actor: "user" })).asset;
    const preview = await projections.previewContextProjection(TEST_UID, {
      taskRunId: "task-receipt",
      purpose: "review",
      authorization: "user_confirmed",
      explicitAssetIds: [asset.id],
      confirm: true,
    });
    expect(preview.assetIds).toContain(asset.id);
    const messageFile = layout.conversationMessageFile(TEST_UID, cid);
    fs.mkdirSync(path.dirname(messageFile), { recursive: true });
    await storage.appendJsonlAtomic(messageFile, {
      id: "msg-card", ts: new Date().toISOString(), from: "commander", to: ["user"], text: "confirmed",
      recall_projection_card: { projectionId: preview.id },
    });

    _setScript(state.buildGconvSessionId(cid), [
      { type: "final", text: "done with receipt" },
    ]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "run the approved task" });
    await waitForQuiescent(TEST_UID, cid);

    const messages = await readConversationMessages(cid);
    const reply = messages.find((message) => message.from === "commander" && message.text === "done with receipt");
    expect(reply).toBeTruthy();
    expect(reply!.recall_citations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ asset_id: asset.id, projection_id: preview.id }),
      ]),
    );
    const usage = await import("../../../../src/main/features/recall/usage-service");
    const records = await usage.listRecallUsage(TEST_UID, asset.id);
    expect(records.length).toBeGreaterThanOrEqual(1);
  }, BUS_TEST_TIMEOUT_MS);

  it("persists the confirmed-projection fallback on the commander reply", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const candidates = await import("../../../../src/main/features/recall/candidate-service");
    const projections = await import("../../../../src/main/features/recall/context-projection");
    const assets = await import("../../../../src/main/features/recall/asset-service");

    const candidate = await createNightlyCandidateFixture(TEST_UID, {
      judgment: "Keep the review checklist aligned with the current source.",
      summary: "Review checklist rule",
      suggestedType: "rule",
      suggestedScope: "review",
      sourceRefs: [{ kind: "execution", id: "exec-fallback" }],
    });
    const asset = (await candidates.promoteRecallCandidate(TEST_UID, candidate.id, { actor: "user" })).asset;
    await assets.setAbilityAssetMaturity(TEST_UID, asset.id, "transfer_validated");
    const projection = await projections.previewContextProjection(TEST_UID, {
      taskRunId: "task-fallback",
      purpose: "review",
      authorization: "user_confirmed",
      explicitAssetIds: [asset.id],
      confirm: true,
    });
    // 确认后改正文：冻结版本失效，committed 装配失败并回退自动投影。
    await assets.updateAbilityAsset(TEST_UID, asset.id, {
      statement: "Changed after confirmation: the review checklist v2.",
      actor: "user",
      reason: "test committed drift fallback",
    });

    _setScript(state.buildGconvSessionId(cid), [
      { type: "final", text: "done with fallback" },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: "run the approved review",
      committedProjectionId: projection.id,
    });
    await waitForQuiescent(TEST_UID, cid);

    const messages = await readConversationMessages(cid);
    const reply = messages.find((message) => message.from === "commander" && message.text === "done with fallback");
    expect(reply).toBeTruthy();
    expect(reply!.recall_fallback).toEqual({
      projectionId: projection.id,
      reason: "projection_asset_version_changed",
    });
  }, BUS_TEST_TIMEOUT_MS);
});

describe("group_chat bus integration › deterministic host routing (task turn)", () => {
  it("opens a governed KStar task + confirmed projection for a task-shaped user message before the model turn", async () => {
    process.env.COGSEED_KSTAR_HOST_ROUTING = "1";
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");

    // The host asks the Commander for a routing judgement first; the script
    // answers is_task:true (a governed task should open), then the real turn.
    _setScript(state.buildGconvSessionId(cid), [
      { type: "final", text: '<kstar-judge>{"is_task":true,"continuation":false}</kstar-judge>' },
      { type: "final", text: "I will review it." },
    ]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "审查一下 bus.ts 的守卫实现" });
    await waitForQuiescent(TEST_UID, cid);

    const store = await import("../../../../src/main/features/kstar/requirement-store");
    const taskState = await store.readConversationTaskState(TEST_UID, cid);
    expect(taskState?.currentTaskId).toBeTruthy();
    const requirement = await store.readKstarRequirement(TEST_UID, taskState!.currentRequirementId!);
    expect(requirement?.projectionId).toBeTruthy();
    const projections = await import("../../../../src/main/features/recall/context-projection");
    const projection = await projections.readContextProjection(TEST_UID, requirement!.projectionId!);
    expect(projection.status).toBe("confirmed");
  }, BUS_TEST_TIMEOUT_MS);

  it("continues an open task without a routing model call", async () => {
    process.env.COGSEED_KSTAR_HOST_ROUTING = "1";
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const store = await import("../../../../src/main/features/kstar/requirement-store");
    _setScript(state.buildGconvSessionId(cid), [{ type: "final", text: "I will review it." }]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "审查一下 bus.ts 的守卫实现" });
    await waitForQuiescent(TEST_UID, cid);
    const opened = await store.readConversationTaskState(TEST_UID, cid);
    const judge = vi.fn(async () => ({ isTask: true, continuation: false }));
    bus._setHostRoutingJudgeForTest(judge);
    _setScript(state.buildGconvSessionId(cid), [{ type: "final", text: "Continuing." }]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "继续处理这个任务" });
    await waitForQuiescent(TEST_UID, cid);
    const after = await store.readConversationTaskState(TEST_UID, cid);
    expect(judge).not.toHaveBeenCalled();
    expect(after?.currentTaskId).toBe(opened?.currentTaskId);
    expect(after?.routingDecisions?.some(d => d.kind === 'explicit_continuation')).toBe(true);
    _setScript(state.buildGconvSessionId(cid), [{ type: "final", text: "New task." }]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "继续开发另一个系统" });
    await waitForQuiescent(TEST_UID, cid);
    expect(judge).toHaveBeenCalledOnce();
  }, BUS_TEST_TIMEOUT_MS);

  it("leaves greetings untouched — the trivial gate opens nothing and writes no task state", async () => {
    process.env.COGSEED_KSTAR_HOST_ROUTING = "1";
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");

    _setScript(state.buildGconvSessionId(cid), [
      { type: "final", text: "hi" },
    ]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "你好" });
    await waitForQuiescent(TEST_UID, cid);

    const store = await import("../../../../src/main/features/kstar/requirement-store");
    const taskState = await store.readConversationTaskState(TEST_UID, cid);
    expect(taskState?.currentTaskId).toBeFalsy();
    // The gate now records its decision, but only once the conversation has
    // state: a greeting must never be what brings KStar state into existence.
    const paths = await import("../../../../src/main/features/kstar/paths");
    expect(fs.existsSync(paths.kstarConversationTaskStatePath(TEST_UID, cid))).toBe(false);
  }, BUS_TEST_TIMEOUT_MS);

  it("records an obviously trivial mid-task message without disturbing the open task", async () => {
    process.env.COGSEED_KSTAR_HOST_ROUTING = "1";
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const store = await import("../../../../src/main/features/kstar/requirement-store");

    // Open a governed task first; the beforeEach stub judges it a task.
    _setScript(state.buildGconvSessionId(cid), [{ type: "final", text: "I will review it." }]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "审查一下 bus.ts 的守卫实现" });
    await waitForQuiescent(TEST_UID, cid);
    const opened = await store.readConversationTaskState(TEST_UID, cid);
    expect(opened?.currentTaskId).toBeTruthy();

    // A greeting mid-task. This gate used to short-circuit with no record and
    // no log, so its hit count could not be measured at all.
    _setScript(state.buildGconvSessionId(cid), [{ type: "final", text: "不客气。" }]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "谢谢" });
    await waitForQuiescent(TEST_UID, cid);

    const after = await store.readConversationTaskState(TEST_UID, cid);
    const kinds = (after?.routingDecisions ?? []).map((decision) => decision.kind);
    expect(kinds).toContain("obviously_trivial");
    // Recording the gate must not change what the gate does: nothing opens and
    // the tracked task stays exactly as it was.
    expect(after?.currentTaskId).toBe(opened?.currentTaskId);
  }, BUS_TEST_TIMEOUT_MS);

  it("still governs a task-shaped request that merely mentions progress", async () => {
    process.env.COGSEED_KSTAR_HOST_ROUTING = "1";
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");

    // The status pattern is unanchored, so "进度" matched anywhere in the
    // message and this request was filtered as obvious trivia: no model call,
    // no governed task, no requirement. It carries a goal verb, so it has to
    // reach the judge.
    _setScript(state.buildGconvSessionId(cid), [{ type: "final", text: "I will compile it." }]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "整理一下这个季度的进度报告" });
    await waitForQuiescent(TEST_UID, cid);

    const store = await import("../../../../src/main/features/kstar/requirement-store");
    const taskState = await store.readConversationTaskState(TEST_UID, cid);
    expect(taskState?.currentTaskId).toBeTruthy();
    const kinds = (taskState?.routingDecisions ?? []).map((decision) => decision.kind);
    expect(kinds).not.toContain("obviously_trivial");
  }, BUS_TEST_TIMEOUT_MS);

  it("records an unavailable judge mid-task instead of leaving the skipped turn invisible", async () => {
    const prevKey = process.env.ANTHROPIC_API_KEY;
    // `hasConfiguredModel()` also counts an ambient key, so the test pins the
    // "no model configured" state instead of inheriting the developer's shell.
    delete process.env.ANTHROPIC_API_KEY;
    try {
      process.env.COGSEED_KSTAR_HOST_ROUTING = "1";
      const cid = newCid();
      const state = await import("../../../../src/main/features/group_chat/state");
      const bus = await import("../../../../src/main/features/group_chat/bus");
      const store = await import("../../../../src/main/features/kstar/requirement-store");

      _setScript(state.buildGconvSessionId(cid), [{ type: "final", text: "I will review it." }]);
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "审查一下 bus.ts 的守卫实现" });
      await waitForQuiescent(TEST_UID, cid);
      const opened = await store.readConversationTaskState(TEST_UID, cid);
      expect(opened?.currentTaskId).toBeTruthy();

      // The judge cannot answer: no configured model. That is a normal
      // configuration state, not a failure — but the skipped turn has to be
      // visible, otherwise it looks identical in the trace to a judged one.
      bus._setHostRoutingJudgeForTest(null);
      _setScript(state.buildGconvSessionId(cid), [{ type: "final", text: "Still here." }]);
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "再检查一下 recall 的投影实现" });
      await waitForQuiescent(TEST_UID, cid, 6000);

      const after = await store.readConversationTaskState(TEST_UID, cid);
      const unavailable = (after?.routingDecisions ?? []).filter((decision) => decision.kind === "routing_unavailable");
      expect(unavailable).toHaveLength(1);
      expect(unavailable[0].reason).toContain("no configured model");
      // The safe default is preserved: an unjudged turn opens nothing and
      // leaves the tracked task alone.
      expect(after?.currentTaskId).toBe(opened?.currentTaskId);
    } finally {
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
    }
  }, BUS_TEST_TIMEOUT_MS);


  it("records a judge failure instead of dropping the turn's governance silently", async () => {
    process.env.COGSEED_KSTAR_HOST_ROUTING = "1";
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");

    // The judge never answers (runner error / timeout). This used to return
    // `openedTask:false` with nothing recorded, so a task-shaped message lost
    // its governance with no trace anywhere.
    bus._setHostRoutingJudgeForTest(async () => null);

    _setScript(state.buildGconvSessionId(cid), [
      { type: "final", text: "Answered anyway." },
    ]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "审查一下 bus.ts 的守卫实现" });
    await waitForQuiescent(TEST_UID, cid, 6000);

    const store = await import("../../../../src/main/features/kstar/requirement-store");
    const taskState = await store.readConversationTaskState(TEST_UID, cid);

    // No task is opened — guessing "task" could strand a task the user never
    // asked for — but the gap is now visible to the trace.
    expect(taskState?.currentTaskId).toBeFalsy();
    const failed = (taskState?.routingDecisions ?? []).filter((decision) => decision.kind === "routing_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].reason).toContain("routing judge unavailable");
  }, BUS_TEST_TIMEOUT_MS);
});

describe("group_chat bus integration › KStar privileged dispatch approval", () => {
  async function seedKstarControlledConversation(cid: string, options: { projectionStatus: "preview" | "confirmed"; forecastId?: string }) {
    const store = await import("../../../../src/main/features/kstar/requirement-store");
    const projections = await import("../../../../src/main/features/recall/context-projection");
    const task = store.createKstarTaskRecord(TEST_UID, {
      conversationId: cid,
      title: "Approved task",
    });
    const requirement = store.createKstarRequirementRecord(TEST_UID, {
      taskId: task.id,
      conversationId: cid,
      userMessageIds: ["msg-a"],
      title: "Approved task",
      goalText: "Change files",
    });
    const preview = await projections.previewContextProjection(TEST_UID, {
      taskRunId: task.id,
      purpose: "Use frozen OAuth review knowledge",
      taskText: "Change files",
    });
    const projection = options.projectionStatus === "confirmed"
      ? await projections.confirmContextProjection(TEST_UID, preview.id)
      : preview;
    requirement.projectionId = projection.id;
    requirement.projectionIds = [projection.id];
    if (options.forecastId) requirement.forecastId = options.forecastId;
    await store.replaceKstarTask(TEST_UID, {
      ...task,
      requirementIds: [requirement.id],
      currentRequirementId: requirement.id,
    });
    await store.replaceKstarRequirement(TEST_UID, requirement);
    await store.writeConversationTaskState(TEST_UID, {
      ...store.createInitialConversationTaskState(TEST_UID, cid),
      currentTaskId: task.id,
      currentRequirementId: requirement.id,
      taskComplete: false,
    });
    return { task, requirement, projection };
  }

  it("blocks privileged dispatch but preserves an ordinary reply while approval is pending", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const seeded = await seedKstarControlledConversation(cid, { projectionStatus: "preview" });

    _setScript(state.buildGconvSessionId(cid), [
      { type: "__call_tool__", name: "dispatch_to", input: { to: AGENT_NAME, message: "change files" } },
      { type: "final", text: "I need your approval before execution." },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "MUST NOT RUN" },
    ]);

    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "run the approved task" });
    await waitForQuiescent(TEST_UID, cid);

    const result = _recordedToolResults.find((entry) => entry.name === "dispatch_to");
    expect(JSON.parse(result!.content)).toMatchObject({
      ok: false,
      error_code: "kstar_projection_not_confirmed",
    });
    expect(_recordedCalls.filter((call) => call.sid === state.buildGmemberSessionId(cid, AGENT_ID))).toHaveLength(0);
    const messages = await readConversationMessages(cid);
    expect(messages).toContainEqual(expect.objectContaining({
      from: "commander",
      text: "I need your approval before execution.",
    }));
    expect(seeded.requirement.id).toBeTruthy();
  });

  it("stamps verified Projection and Forecast provenance after approval", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const seeded = await seedKstarControlledConversation(cid, { projectionStatus: "confirmed", forecastId: "wmf-a" });
    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) => terminals.push(event));

    _setScript(state.buildGconvSessionId(cid), [
      { type: "__call_tool__", name: "dispatch_to", input: { to: AGENT_NAME, message: "perform approved work" } },
      { type: "final", text: "approved work done" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "agent work complete" },
    ]);

    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "execute approved task" });
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length >= 1)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(terminals[0]).toMatchObject({
      logical_run_id: seeded.task.id,
      projection_id: seeded.projection.id,
      forecast_id: "wmf-a",
    });
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);

  it("proceeds with a hand_off_to when no forecast exists (world model owns prediction; missing forecast is advisory, not a gate)", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    // Pre-existing task with confirmed projection but NO forecast: the world
    // model generates forecasts automatically; when it could not (no model /
    // no candidates), execution proceeds rather than demanding a kstar_control
    // call the Commander no longer has.
    await seedKstarControlledConversation(cid, { projectionStatus: "confirmed" });

    _setScript(state.buildGconvSessionId(cid), [
      { type: "__call_tool__", name: "hand_off_to", input: { to: AGENT_NAME, message: "deliver the report" } },
      { type: "final", text: "handed off" },
    ]);
    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "final", text: "delivered" },
    ]);

    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "deliver the report" });
    await waitForQuiescent(TEST_UID, cid);

    const toolResult = _recordedToolResults.find((r) => r.name === "hand_off_to");
    expect(toolResult?.isError).toBeFalsy();
    // The agent DID run.
    expect(_recordedCalls.filter((c) => c.sid === state.buildGmemberSessionId(cid, AGENT_ID)).length).toBeGreaterThan(0);
  }, BUS_TEST_TIMEOUT_MS);
});

describe("group_chat bus integration › delegated ability asset Projection subset", () => {
  function genericAuthorizationError(result: { content: string; isError?: boolean } | undefined, forbiddenValues: string[]) {
    expect(result?.isError).toBe(true);
    const payload = JSON.parse(result!.content) as { ok: boolean; error: string };
    expect(payload.ok).toBe(false);
    expect(payload.error).toBeTruthy();
    for (const value of forbiddenValues) expect(payload.error).not.toContain(value);
    return payload.error;
  }

  it.each(delegatedAssetSurfaces)(
    "%s allows a grant for an asset in the current confirmed Projection",
    async (surface) => {
      const cid = newCid();
      const seeded = await seedDelegatedProjection(
        cid,
        await createDelegatedAbilityAsset(`member-${surface}`),
      );
      const run = await runDelegatedSurface(cid, surface, [seeded.asset.id]);

      expect(run.result?.isError).not.toBe(true);
      if (run.targetSessionId) {
        const targetCall = _recordedCalls.find((call) => call.sid === run.targetSessionId);
        expect(targetCall?.systemPrompt).toContain("<commander-dispatched-assets>");
        expect(targetCall?.systemPrompt).toContain(seeded.asset.title);
      } else {
        const workerCall = _recordedCalls.find((call) => call.sid.startsWith("gworker-"));
        expect(workerCall?.systemPrompt).toContain("<commander-dispatched-assets>");
        expect(workerCall?.systemPrompt).toContain(seeded.asset.title);
      }
    },
  );

  /** 授予不要求"投影子集"——目录里（存在、可读、过闸）
   *  的资产都能派。保住的不变量是"授予精确"：被派发者只看到被授予的那几条，
   *  看不到投影里的其他资产与投影 id。 */
  function delegatedTargetPrompt(run: { targetSessionId?: string }): string | undefined {
    return run.targetSessionId
      ? _recordedCalls.find((call) => call.sid === run.targetSessionId)?.systemPrompt
      : _recordedCalls.find((call) => call.sid.startsWith("gworker-"))?.systemPrompt;
  }

  it.each(delegatedAssetSurfaces)(
    "%s allows an active asset outside the current confirmed Projection, and grants it precisely",
    async (surface) => {
      const cid = newCid();
      const seeded = await seedDelegatedProjection(
        cid,
        await createDelegatedAbilityAsset(`member-external-${surface}`),
      );
      const external = await createDelegatedAbilityAsset(`external-${surface}`);
      const run = await runDelegatedSurface(cid, surface, [external.id]);

      expect(run.result?.isError).not.toBe(true);
      const prompt = delegatedTargetPrompt(run);
      expect(prompt).toContain("<commander-dispatched-assets>");
      expect(prompt).toContain(external.title);
      // 精确授予：投影里那条不出现（该看不到的就看不到）；投影 id 也不泄露。
      expect(prompt).not.toContain(seeded.asset.title);
      expect(prompt).not.toContain(seeded.projection.id);
    },
  );

  it.each(delegatedAssetSurfaces)(
    "%s still stops at the host approval gate when the current Projection is not confirmed",
    async (surface) => {
      const cid = newCid();
      const seeded = await seedDelegatedProjection(
        cid,
        await createDelegatedAbilityAsset(`preview-${surface}`),
        "preview",
      );
      const run = await runDelegatedSurface(cid, surface, [seeded.asset.id]);

      // 目录资产可授予不等于宿主审批已通过：KStar 投影未确认时仍暂停特权派单。
      expect(run.result?.isError).toBe(true);
      const payload = JSON.parse(run.result!.content) as { error_code?: string; error?: string };
      expect(payload.error_code).toBe("kstar_projection_not_confirmed");
      expect(run.result!.content).not.toContain(seeded.asset.id);
      expect(run.targetSessionId
        ? _recordedCalls.some((call) => call.sid === run.targetSessionId)
        : _recordedCalls.some((call) => call.sid.startsWith("gworker-"))).toBe(false);
    },
  );

  it.each(delegatedAssetSurfaces)(
    "%s allows an explicit grant when the Projection version has drifted — the receipt pins the version read at dispatch time",
    async (surface) => {
      const cid = newCid();
      const seeded = await seedDelegatedProjection(
        cid,
        await createDelegatedAbilityAsset(`drift-${surface}`),
      );
      const assetService = await import("../../../../src/main/features/recall/asset-service");
      const drifted = await assetService.updateAbilityAsset(TEST_UID, seeded.asset.id, {
        statement: `${seeded.asset.statement} changed after confirmation`,
        reason: "test version drift",
        actor: "user",
      });
      const run = await runDelegatedSurface(cid, surface, [seeded.asset.id]);

      expect(run.result?.isError).not.toBe(true);
      expect(delegatedTargetPrompt(run)).toContain(drifted.title);
      // 版本按派单/读取时刻的在用版记录（不再是投影冻结版本）。
      const usage = await import("../../../../src/main/features/recall/usage-service");
      const dispatched = (await usage.listRecallUsage(TEST_UID, drifted.id))
        .filter((record) => record.outcome === "dispatched");
      expect(dispatched.length).toBeGreaterThanOrEqual(1);
      expect(dispatched[0].assetVersion).toBe(drifted.version);
    },
  );

  it.each(delegatedAssetSurfaces)(
    "%s allows an explicit grant when no current Requirement exists",
    async (surface) => {
      const cid = newCid();
      const asset = await createDelegatedAbilityAsset(`without-requirement-${surface}`);
      const run = await runDelegatedSurface(cid, surface, [asset.id]);

      expect(run.result?.isError).not.toBe(true);
      expect(delegatedTargetPrompt(run)).toContain(asset.title);
    },
  );

  it.each(delegatedAssetSurfaces.flatMap((surface) => [
    [surface, undefined] as const,
    [surface, []] as const,
  ]))(
    "%s permits a delegated call when ability_assets is %s",
    async (surface, grant) => {
      const cid = newCid();
      const run = await runDelegatedSurface(cid, surface, grant);

      expect(run.result?.isError).not.toBe(true);
      expect(run.targetSessionId
        ? _recordedCalls.some((call) => call.sid === run.targetSessionId)
        : _recordedCalls.some((call) => call.sid.startsWith("gworker-"))).toBe(true);
    },
  );

  it.each(delegatedAssetSurfaces)(
    "%s keeps the existing runtime scope gate after Projection authorization",
    async (surface) => {
      const cid = newCid();
      const seeded = await seedDelegatedProjection(
        cid,
        await createDelegatedAbilityAsset(`scope-${surface}`, { purposeTags: ["review"] }),
      );
      const run = await runDelegatedSurface(cid, surface, [seeded.asset.id], "migration task");

      genericAuthorizationError(run.result, [
        seeded.asset.id,
        seeded.asset.title,
        seeded.projection.id,
        "purposeTags",
      ]);
      expect(run.targetSessionId
        ? _recordedCalls.some((call) => call.sid === run.targetSessionId)
        : _recordedCalls.some((call) => call.sid.startsWith("gworker-"))).toBe(false);
    },
  );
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

  it("keeps the first resolved KSTAR run identity across later user messages (passive capture only fills absent fields)", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const store = await import("../../../../src/main/features/kstar/requirement-store");
    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) =>
      terminals.push(event),
    );

    // Task A + requirement A are the conversation lifecycle when the aggregate
    // run opens; the first user message's passive capture resolves A.
    const taskA = store.createKstarTaskRecord(TEST_UID, { conversationId: cid, title: "First task" });
    const reqA = store.createKstarRequirementRecord(TEST_UID, {
      taskId: taskA.id,
      conversationId: cid,
      userMessageIds: ["msg-fix1-a"],
      title: "First requirement",
      goalText: "Produce A",
    });
    await store.replaceKstarTask(TEST_UID, { ...taskA, requirementIds: [reqA.id], currentRequirementId: reqA.id });
    await store.replaceKstarRequirement(TEST_UID, reqA);
    await store.writeConversationTaskState(TEST_UID, {
      ...store.createInitialConversationTaskState(TEST_UID, cid),
      currentTaskId: taskA.id,
      currentRequirementId: reqA.id,
      taskComplete: false,
    });

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "__wait_for_abort__" },
      { type: "__wait_for_abort__" },
    ]);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} first message of the run`,
    });
    let active = bus._cidStateForTest(TEST_UID, cid) as any;
    expect(active.taskRun).toBeTruthy();
    expect(active.taskRun.taskId).toBe(taskA.id);
    expect(active.taskRun.requirementId).toBe(reqA.id);

    // Before the SECOND user message of the same aggregate run, the
    // conversation moves to task B + requirement B. Passive per-message
    // provenance capture must NOT overwrite the identity already resolved for
    // this run (authoritative task decisions are the only overwrite source).
    const taskB = store.createKstarTaskRecord(TEST_UID, { conversationId: cid, title: "Second task" });
    const reqB = store.createKstarRequirementRecord(TEST_UID, {
      taskId: taskB.id,
      conversationId: cid,
      userMessageIds: ["msg-fix1-b"],
      title: "Second requirement",
      goalText: "Produce B",
    });
    await store.replaceKstarTask(TEST_UID, { ...taskB, requirementIds: [reqB.id], currentRequirementId: reqB.id });
    await store.replaceKstarRequirement(TEST_UID, reqB);
    const movedState = await store.readConversationTaskState(TEST_UID, cid);
    await store.replaceConversationTaskState(TEST_UID, {
      ...movedState!,
      currentTaskId: taskB.id,
      currentRequirementId: reqB.id,
      taskComplete: false,
    });

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} second message of the run`,
    });
    active = bus._cidStateForTest(TEST_UID, cid) as any;
    expect(active.taskRun.runId).toBeTruthy();
    expect(active.taskRun.taskId).toBe(taskA.id);
    expect(active.taskRun.requirementId).toBe(reqA.id);

    await bus.abort(TEST_UID, cid);
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length >= 1)).toBe(true);

    expect(terminals[0]).toMatchObject({
      task_id: taskA.id,
      requirement_id: reqA.id,
    });
    expect(terminals[0].task_id).not.toBe(taskB.id);
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);

  it("never pairs an authoritatively frozen task with a later requirement from a moved lifecycle (passive fill skips cross-task provenance)", async () => {
    const cid = newCid();
    const state =
      await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const store = await import("../../../../src/main/features/kstar/requirement-store");
    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) =>
      terminals.push(event),
    );

    // Task A + requirement A records exist (the frozen run's task), but the
    // conversation lifecycle ALREADY resolves to a different task B +
    // requirement B when the aggregate run opens.
    const taskA = store.createKstarTaskRecord(TEST_UID, { conversationId: cid, title: "Frozen task" });
    const reqA = store.createKstarRequirementRecord(TEST_UID, {
      taskId: taskA.id,
      conversationId: cid,
      userMessageIds: ["msg-frozen-a"],
      title: "Frozen requirement",
      goalText: "Produce A",
    });
    await store.replaceKstarTask(TEST_UID, { ...taskA, requirementIds: [reqA.id], currentRequirementId: reqA.id });
    await store.replaceKstarRequirement(TEST_UID, reqA);
    const taskB = store.createKstarTaskRecord(TEST_UID, { conversationId: cid, title: "Moved lifecycle task" });
    const reqB = store.createKstarRequirementRecord(TEST_UID, {
      taskId: taskB.id,
      conversationId: cid,
      userMessageIds: ["msg-moved-b"],
      title: "Moved requirement",
      goalText: "Produce B",
    });
    await store.replaceKstarTask(TEST_UID, { ...taskB, requirementIds: [reqB.id], currentRequirementId: reqB.id });
    await store.replaceKstarRequirement(TEST_UID, reqB);
    await store.writeConversationTaskState(TEST_UID, {
      ...store.createInitialConversationTaskState(TEST_UID, cid),
      currentTaskId: taskB.id,
      currentRequirementId: reqB.id,
      taskComplete: false,
    });

    _setScript(state.buildGmemberSessionId(cid, AGENT_ID), [
      { type: "__wait_for_abort__" },
      { type: "__wait_for_abort__" },
    ]);
    // The run opens behind an AUTHORITATIVE task decision for task A while
    // requirementId is not yet known (enqueue seed before the requirement is
    // resolved). The passive per-message capture on the same enqueue sees the
    // moved lifecycle (B/requirement B) and must not pair frozen task A with
    // requirement B.
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} first message of the run`,
      kstarTerminalProvenance: { taskId: taskA.id },
    });
    let active = bus._cidStateForTest(TEST_UID, cid) as any;
    expect(active.taskRun).toBeTruthy();
    expect(active.taskRun.taskId).toBe(taskA.id);

    // The SECOND user message of the same aggregate run runs the passive fill
    // capture again while the lifecycle still resolves to task B. The frozen
    // task A must not gain requirement B (or any requirement from another
    // task's lifecycle).
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: "user",
      text: `@${AGENT_NAME} second message of the run`,
    });
    active = bus._cidStateForTest(TEST_UID, cid) as any;
    expect(active.taskRun.runId).toBeTruthy();
    expect(active.taskRun.taskId).toBe(taskA.id);
    expect(active.taskRun.requirementId).toBeUndefined();

    await bus.abort(TEST_UID, cid);
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length >= 1)).toBe(true);

    expect(terminals[0]).toMatchObject({ task_id: taskA.id });
    expect(terminals[0].task_id).not.toBe(taskB.id);
    expect(terminals[0].requirement_id).toBeUndefined();
    expect(terminals[0].requirement_id).not.toBe(reqB.id);
    unsubscribe();
  }, BUS_TEST_TIMEOUT_MS);

  it("propagates reuse-turn truncation through a real aborted terminal cycle", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const {
      KSTAR_MAX_REUSE_TURN_IDS,
      retainKstarReuseTurnIds,
    } = await import("../../../../src/main/features/kstar/reuse-turn-ids");
    const terminals: any[] = [];
    const unsubscribe = bus.subscribeTaskTerminals((event) =>
      terminals.push(event),
    );

    // A run that records more than KSTAR_MAX_REUSE_TURN_IDS distinct receipts
    // leaves the taskRun in exactly this shape: the newest
    // KSTAR_MAX_REUSE_TURN_IDS ids retained by retainKstarReuseTurnIds plus
    // the truncated marker. Re-derive that state with the production helper so
    // the seeded list is the canonical post-recording suffix (the terminal
    // emitter mirrors the taskRun list as-is; real recording never stores more
    // than KSTAR_MAX_REUSE_TURN_IDS entries).
    const overLimitTurns = Array.from(
      { length: KSTAR_MAX_REUSE_TURN_IDS + 1 },
      (_, index) => `turn-trunc-${String(index).padStart(3, "0")}`,
    );
    const retained = retainKstarReuseTurnIds(overLimitTurns);
    expect(retained.truncated).toBe(true);
    expect(retained.reuseTurnIds).toHaveLength(KSTAR_MAX_REUSE_TURN_IDS);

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
      reuseTurnIds: retained.reuseTurnIds,
      reuseTurnIdsTruncated: true,
    });

    await bus.abort(TEST_UID, cid);
    await waitForQuiescent(TEST_UID, cid);
    expect(await waitUntil(() => terminals.length === 1)).toBe(true);

    expect(terminals[0].reuse_turn_ids_truncated).toBe(true);
    expect(terminals[0].reuse_turn_ids).toEqual(retained.reuseTurnIds);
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
    await confirmKstarWakeForTest(cid, request!.id);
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
    const lifecycle = await import("../../../../src/main/features/kstar/lifecycle-adapter");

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
    await confirmKstarWakeForTest(cid, request!.id);
    const lifecycleSnapshot = await lifecycle.readKstarTaskLifecycle(TEST_UID, cid);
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
    });
    expect(approved).toMatchObject({ ok: true, dispatched: true });
    await waitForQuiescent(TEST_UID, cid);

    expect(await waitUntil(() => terminals.length === 1)).toBe(true);
    expect(terminals).toHaveLength(1);
    expect(terminals[0]).toMatchObject({
      status: "completed",
      projection_id: lifecycleSnapshot.projection?.id,
      wake_request_id: request!.id,
      logical_run_id: lifecycleSnapshot.task?.id,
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
    await confirmKstarWakeForTest(cid, request!.id);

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

  it("commits the recovered interactive fallback as the floor and waiting-ledger owner", async () => {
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
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "deliver with recovery" });
    await waitForQuiescent(TEST_UID, cid);

    const persisted = await state.readState(TEST_UID, cid);
    expect(persisted.active_recipient).toBe(fallbackId);
    expect(persisted.orchestration_ledger).toMatchObject({
      status: "waiting_for_agent",
      owner_agent_id: fallbackId,
      owner_agent_name: fallbackName,
      handoff_message: "recover final delivery",
      resume_instruction: "Continue the original goal after the guide hands back.",
    });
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
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "commit before terminal" });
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

  it("restores Commander after successful final delivery by a noninteractive named Agent", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    (bus as any)._setBeforeVisibleDispatchForTest(async () => {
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

    expect((await state.readState(TEST_UID, cid)).active_recipient).toBeUndefined();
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

describe("group_chat bus integration › model-selected asset attachment", () => {
  async function seedCatalogAsset(tag: string) {
    const candidates = await import("../../../../src/main/features/recall/candidate-service");
    const assetService = await import("../../../../src/main/features/recall/asset-service");
    const candidate = await createNightlyCandidateFixture(TEST_UID, {
      judgment: `Catalog asset for ${tag}: keep the attached set small and justified.`,
      summary: `catalog-${tag}`,
      suggestedType: "rule",
      suggestedScope: "review",
      sourceRefs: [{ kind: "execution", id: `exec-attach-${tag}` }],
    });
    const asset = (await candidates.promoteRecallCandidate(TEST_UID, candidate.id, { actor: "user" })).asset;
    await assetService.setAbilityAssetMaturity(TEST_UID, asset.id, "transfer_validated");
    return asset;
  }

  it("attaches catalog assets to the task: one model-selected projection + a revocable card; re-attach reuses it", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const asset = await seedCatalogAsset("attach1");

    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "attach_assets_to_task",
        input: { assetIds: [asset.id], reason: "this task needs the attached rule" },
      },
      { type: "final", text: "Attached." },
    ]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "run the audit" });
    await waitForQuiescent(TEST_UID, cid, 6000);

    const toolResult = _recordedToolResults.find((r) => r.name === "attach_assets_to_task");
    expect(toolResult?.isError).not.toBe(true);
    expect(JSON.parse(toolResult!.content)).toMatchObject({ ok: true, attached: 1 });

    const projection = await import("../../../../src/main/features/recall/context-projection");
    const created = (await projection.listContextProjections(TEST_UID, { status: "confirmed" }))
      .filter((item) => item.authorization === "model_selected");
    expect(created).toHaveLength(1);
    expect(created[0].assetIds).toContain(asset.id);

    // 会话里投了卡（sidecar 字段）——卡片既是给用户看的，也是后续回合注入的查找依据。
    const cardMessages = (await readConversationMessages(cid))
      .filter((message) => message?.recall_projection_card?.projectionId === created[0].id);
    expect(cardMessages).toHaveLength(1);
    expect(cardMessages[0]?.recall_projection_card).toMatchObject({
      projectionId: created[0].id,
      authorization: 'model_selected',
      presentation: 'sidecar',
    });
    const firstFinal = (await readConversationMessages(cid))
      .find((message) => message?.turn_end === true && message?.text === 'Attached.');
    expect(firstFinal?.projection_receipt).toMatchObject({
      projectionId: created[0].id,
      authorization: 'model_selected',
    });

    // 再挂一次：复用同一条投影（追加），不产生第二张卡。
    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "attach_assets_to_task",
        input: { assetIds: [asset.id], reason: "again" },
      },
      { type: "final", text: "Still attached." },
    ]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "继续" });
    await waitForQuiescent(TEST_UID, cid, 6000);
    const after = (await projection.listContextProjections(TEST_UID, { status: "confirmed" }))
      .filter((item) => item.authorization === "model_selected");
    expect(after).toHaveLength(1);
    const messagesAfterRepeat = await readConversationMessages(cid);
    expect(messagesAfterRepeat
      .filter((message) => message?.recall_projection_card?.projectionId === created[0].id)).toHaveLength(1);
    const repeatFinal = messagesAfterRepeat
      .find((message) => message?.turn_end === true && message?.text === 'Still attached.');
    expect(repeatFinal?.projection_receipt).toMatchObject({
      projectionId: created[0].id,
      authorization: 'model_selected',
    });
  }, 20_000);

  it("revokes a model-selected projection (confirmed → revoked) and refuses other authorizations", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    const asset = await seedCatalogAsset("revoke1");

    _setScript(state.buildGconvSessionId(cid), [
      {
        type: "__call_tool__",
        name: "attach_assets_to_task",
        input: { assetIds: [asset.id], reason: "attach then revoke" },
      },
      { type: "final", text: "Attached." },
    ]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "run the audit" });
    await waitForQuiescent(TEST_UID, cid, 6000);

    const projection = await import("../../../../src/main/features/recall/context-projection");
    const created = (await projection.listContextProjections(TEST_UID, { status: "confirmed" }))
      .find((item) => item.authorization === "model_selected");
    expect(created).toBeTruthy();

    const revoked = await projection.revokeModelSelectedProjection(TEST_UID, created!.id);
    expect(revoked.status).toBe("revoked");
    // 撤销后不再参与注入：confirmed 列表里查不到它。
    expect((await projection.listContextProjections(TEST_UID, { status: "confirmed" }))
      .some((item) => item.id === created!.id)).toBe(false);

    // 用户自己确认过的投影（user_confirmed）不在这条撤销线上：避免一键撤销掉
    // 用户明确的决定。
    const userOwned = await projection.previewContextProjection(TEST_UID, {
      taskRunId: "turn-userowned01",
      purpose: "conversation_reply",
      authorization: "user_confirmed",
      confirm: true,
    });
    await expect(projection.revokeModelSelectedProjection(TEST_UID, userOwned.id))
      .rejects.toThrow("not model-selected");
  }, 20_000);
});

describe("group_chat bus integration › experience catalog hint ", () => {
  it("并列注入资产与经验两段目录，且互不污染：资产块零经验条目、经验块零资产条目、正文不硬注入", async () => {
    const cid = newCid();
    const state = await import("../../../../src/main/features/group_chat/state");
    const bus = await import("../../../../src/main/features/group_chat/bus");
    // 一条在用资产（资产目录可见）+ 一条同类型经验（"报告"命中消息文本的任务类型）。
    const candidates = await import("../../../../src/main/features/recall/candidate-service");
    const candidate = await createNightlyCandidateFixture(TEST_UID, {
      judgment: "Report asset: lead with the conclusion, then evidence.",
      summary: "report-first rule",
      suggestedType: "rule",
      suggestedScope: "review",
      sourceRefs: [{ kind: "execution", id: "exec-exp-catalog" }],
    });
    await candidates.promoteRecallCandidate(TEST_UID, candidate.id, { actor: "user" });
    const experienceService = await import("../../../../src/main/features/recall/experience-service");
    const now = new Date().toISOString();
    await experienceService.createExperience(TEST_UID, {
      id: "exp-bus-catalog1",
      source: {
        episodeId: "kse-exp-bus-catalog1",
        taskGoal: "写竞品调研报告",
        taskType: "report",
        taskStatus: "confirmed",
      },
      experienceType: "lesson",
      title: "报告先给结论再给依据",
      body: "报告类经验正文：经验正文只应经 read_task_experience 自取，不得硬注入提示词。",
      scope: "report",
      verification: { state: "confirmed", outcome: "better_than_expected", deltaR: 0.3, confidence: 0.8 },
      evidenceRefs: [{ kind: "conversation", id: "conv-exp-bus-1" }],
      learningProvenance: {
        projectionId: "prj-exp-bus-1",
        episodeId: "kse-exp-bus-catalog1",
        ruleRefs: [],
        attribution: "execution_gap",
      },
      status: "active",
      createdAt: now,
      updatedAt: now,
    });

    _setScript(state.buildGconvSessionId(cid), [{ type: "final", text: "done" }]);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: "user", text: "写一份竞品调研报告" });
    await waitForQuiescent(TEST_UID, cid, 6000);

    const commanderCall = [..._recordedCalls].reverse().find((c) => c.sid === state.buildGconvSessionId(cid));
    expect(commanderCall).toBeTruthy();
    const prompt = String(commanderCall!.systemPrompt || "");
    // 两段目录都在、并列追加（资产块在前，经验块在后）。
    const assetIdx = prompt.indexOf("Asset catalog");
    const expIdx = prompt.indexOf("Experience catalog");
    expect(assetIdx).toBeGreaterThan(-1);
    expect(expIdx).toBeGreaterThan(assetIdx);
    // 互不污染：资产块里零经验条目、经验块里零资产条目（各自只含自家引用前缀）。
    const assetBlock = prompt.slice(assetIdx, expIdx);
    const expBlock = prompt.slice(expIdx);
    expect(assetBlock).not.toContain("[exp:");
    expect(expBlock).not.toContain("[asset:");
    // 模型能看见经验清单（单行条目），但正文仍需自取。
    expect(expBlock).toContain("[exp:exp-bus-catalog1]");
    expect(expBlock).toContain("read_task_experience");
    expect(prompt).not.toContain("报告类经验正文：经验正文只应经");
    // 资产那条仍在资产块里（资产目录不受经验接入影响）。
    expect(assetBlock).toContain("[asset:");
  }, BUS_TEST_TIMEOUT_MS);
});
