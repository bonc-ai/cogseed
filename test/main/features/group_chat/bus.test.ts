import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

function findCommanderReply(lines: any[]) {
  return lines.find((line) => line.from === 'commander' && !line.recall_projection_card);
}

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const streamGate = vi.hoisted(() => ({
  releaseActiveTurn: null as null | (() => void),
}));
const streamProbe = vi.hoisted(() => ({
  messages: [] as string[],
  systemPrompts: [] as string[],
  modelOverrides: [] as Array<{ provider: string; model: string } | undefined>,
  skillLists: [] as Array<string[] | undefined>,
  extraToolNames: [] as string[][],
  readOnlyRoots: [] as string[][],
  dispatchResults: [] as string[],
  maxToolLoops: [] as Array<number | undefined>,
  turnPolicies: [] as any[],
  toolAccesses: [] as Array<string | undefined>,
  idleTimeouts: [] as Array<number | undefined>,
  streamIdleTimeouts: [] as Array<number | undefined>,
  lifecycleSeen: [] as boolean[],
  realRunnerTools: [] as Array<{ message: string; definitions: string[]; lookups: Record<string, string> }>,
  receptionApprovals: [] as Array<{ shell: unknown; write: unknown; mode: unknown }>,
}));

// Mock the model client so `runTurn` doesn't try to do a real LLM call.
// `streamChatWithModel` returns an async iterator that yields one final
// event with empty text + a done event; bus interprets that as "done,
// no reply" and emits a "(no reply)" message. Good enough for the
// integration assertions here — we're testing routing / persistence /
// state, not actual model output.
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel(_opts: any) {
    streamProbe.turnPolicies.push({ maxToolCalls: _opts.maxToolCalls, toolDenylist: _opts.toolDenylist, suppressExecutionPlanInstructions: _opts.suppressExecutionPlanInstructions });
    streamProbe.messages.push(String(_opts?.message || ''));
    streamProbe.systemPrompts.push(String(_opts?.systemPrompt || ''));
    streamProbe.modelOverrides.push(_opts?.modelOverride);
    streamProbe.skillLists.push(Array.isArray(_opts?.skillList) ? [..._opts.skillList] : undefined);
    streamProbe.extraToolNames.push(Array.isArray(_opts?.extraTools) ? _opts.extraTools.map((tool: any) => String(tool?.name || '')) : []);
    streamProbe.readOnlyRoots.push(Array.isArray(_opts?.readOnlyExtraRoots) ? [..._opts.readOnlyExtraRoots] : []);
    streamProbe.maxToolLoops.push(typeof _opts?.maxToolLoops === 'number' ? _opts.maxToolLoops : undefined);
    streamProbe.toolAccesses.push(typeof _opts?.toolAccess === 'string' ? _opts.toolAccess : undefined);
    streamProbe.idleTimeouts.push(typeof _opts?.idleTimeout === 'number' ? _opts.idleTimeout : undefined);
    streamProbe.streamIdleTimeouts.push(typeof _opts?.streamIdleTimeout === 'number' ? _opts.streamIdleTimeout : undefined);
    streamProbe.lifecycleSeen.push(!!_opts?.executionLifecycle);
    streamProbe.receptionApprovals.push({ shell: _opts.beforeShellApproval, write: _opts.beforeWriteApproval, mode: _opts.permissionMode });
    if (_opts?.agentId && String(_opts?.message || '').includes('FORCED_AGENT_STREAM_THROW')) {
      throw new Error('forced worker stream failure');
    }
    if (String(_opts?.message || '').includes('REAL_CREATOR_TOOL_CONSTRUCTION_TEST')) {
      const { buildRunner } = await import('../../../../src/main/model/core-agent/runner');
      const built = await buildRunner({
        sessionId: `${_opts.sessionId}-real-runner`,
        userId: _opts.userId,
        cid: _opts.cid,
        agentId: _opts.agentId,
        agentName: _opts.agentName,
        systemPrompt: _opts.systemPrompt,
        modelOverride: _opts.modelOverride,
        toolAccess: _opts.toolAccess,
        permissionMode: _opts.permissionMode,
        turnId: _opts.turnId,
        ephemeralSession: true,
        ...(Array.isArray(_opts.skillList) ? { skillList: [..._opts.skillList] } : {}),
        ...(Array.isArray(_opts.readOnlyExtraRoots) ? { readOnlyExtraRoots: [..._opts.readOnlyExtraRoots] } : {}),
        ...(Array.isArray(_opts.extraTools) ? { extraTools: [..._opts.extraTools] } : {}),
      });
      const tools = (built.runner as any).tools as Map<string, unknown>;
      const lookups: Record<string, string> = {};
      for (const name of ['web_search', 'web_fetch']) {
        lookups[name] = tools.has(name) ? 'present' : 'not-found';
      }
      streamProbe.realRunnerTools.push({
        message: String(_opts.message),
        definitions: built.toolDefs.map((tool) => tool.name),
        lookups,
      });
    }
    if (String(_opts?.message || '').includes('ARTIFACT_EVENT_TEST')) {
      _opts?.onArtifactCreated?.({ id: 'art-live-1', title: 'Live App' });
    }
    // G-26: dispatched agent turns now carry a <group-context-summary> digest
    // which may echo earlier marker text (e.g. NESTED_OUTPUT_VISIBILITY_TEST
    // from the user's commander turn). Check the per-turn task marker
    // (PRODUCED_FILTER_TEST) BEFORE the commander-only NESTED marker so the
    // dispatched-agent turn still resolves its own task, not digested history.
    const producedMarker = 'PRODUCED_FILTER_TEST:';
    const producedIdx = String(_opts?.message || '').indexOf(producedMarker);
    if (producedIdx >= 0) {
      const encoded = String(_opts.message).slice(producedIdx + producedMarker.length).split(/\s/, 1)[0];
      const data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
      for (const p of data.paths || []) _opts?.onFileWritten?.(p);
      const interaction = data.planInteraction === 'open' || data.planInteraction === 'closed'
        ? `\n<plan-interaction status="${data.planInteraction}" />`
        : '';
      const form = data.withForm
        ? `\n<agent-input-form>\n${JSON.stringify({ fields: [{ id: 'decision', label: 'Decision', type: 'text' }] })}\n</agent-input-form>`
        : '';
      yield { type: 'final', text: `produced filter ok${form}${interaction}` };
      yield { type: 'done' };
      return;
    }
    const nestedOutputMarker = 'NESTED_OUTPUT_VISIBILITY_TEST:';
    const nestedOutputIdx = String(_opts?.message || '').indexOf(nestedOutputMarker);
    if (nestedOutputIdx >= 0) {
      const encoded = String(_opts.message).slice(nestedOutputIdx + nestedOutputMarker.length).split(/\s/, 1)[0];
      const data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
      const tool = (Array.isArray(_opts?.extraTools) ? _opts.extraTools : [])
        .find((candidate: any) => candidate?.name === data.tool);
      if (!tool) throw new Error(`missing nested tool ${data.tool}`);
      const task = `PRODUCED_FILTER_TEST:${Buffer.from(JSON.stringify({ paths: [data.path] })).toString('base64')}`;
      const result = await tool.execute(
        data.tool === 'run_worker'
          ? { to: AGENT_NAME, task }
          : { to: AGENT_NAME, message: task },
        { signal: new AbortController().signal },
      );
    streamProbe.dispatchResults.push(String(result?.content || ''));
      yield { type: 'final', text: data.tool === 'hand_off_to' ? '' : 'commander synthesis ok' };
      yield { type: 'done' };
      return;
    }
    if (String(_opts?.message || '').includes('AGENT_RESULT_FAILURE_TEST')) {
      yield { type: 'final', text: '没有完成交付。\n<agent-result status="failure" />' };
      yield { type: 'done' };
      return;
    }
    if (String(_opts?.message || '').includes('PROTOCOL_EVENT_TEST')) {
      yield { type: 'final', text: 'protocol event recorded' };
      yield { type: 'done' };
      return;
    }
    if (String(_opts?.message || '').includes('COMMANDER_RESULT_FAILURE_TEST')) {
      yield { type: 'final', text: '没有完成调度。\n<commander-result status="failure" />' };
      yield { type: 'done' };
      return;
    }
    if (String(_opts?.message || '').includes('ONTOLOGY_CITATION_TEST')) {
      // 本体引用采用回归：commander 最终答复携带 [[ontology: 稳定引用标记。
      yield { type: 'final', text: '按负责人规则整理 [[ontology:project-module/owner-rule@3]]' };
      yield { type: 'done' };
      return;
    }
    if (String(_opts?.message || '').includes('CONTEXT_PATCH_TEST')) {
      yield {
        type: 'final',
        text: 'Shared state updated.\n<context-patch>\n{"facts_add":[{"text":"Agents can exchange durable state through ContextPatch"}],"open_questions_add":[{"text":"Should Gate become user-reviewable in the next slice?"}]}\n</context-patch>',
      };
      yield { type: 'done' };
      return;
    }
    const xmlMarker = 'SYNC_CONFLICT_XML_RESULT:';
    const xmlIdx = String(_opts?.message || '').indexOf(xmlMarker);
    if (xmlIdx >= 0) {
      const encoded = String(_opts.message).slice(xmlIdx + xmlMarker.length).split(/\s/, 1)[0];
      const esc = (value: string) => String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      const data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
      yield {
        type: 'final',
        text: `<sync-conflict-result conflict_id="${esc(data.conflictId)}" rel_path="${esc(data.relPath)}" target_path="${esc(data.targetPath)}" status="${esc(data.status || 'resolved')}" action="${esc(data.action || 'use_current')}" />`,
      };
      yield { type: 'done' };
      return;
    }
    const publishedMarker = 'PUBLISHED_OUTPUT_TEST:';
    const publishedIdx = String(_opts?.message || '').indexOf(publishedMarker);
    if (publishedIdx >= 0) {
      const encoded = String(_opts.message).slice(publishedIdx + publishedMarker.length).split(/\s/, 1)[0];
      const data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
      for (const p of data.paths || []) await _opts?.onFileWritten?.(p);
      await _opts?.onOutputsPublished?.(data.published || []);
      const interaction = data.planInteraction === 'open' || data.planInteraction === 'closed'
        ? `\n<plan-interaction status="${data.planInteraction}" />`
        : '';
      const form = data.withForm
        ? `\n<agent-input-form>\n${JSON.stringify({ fields: [{ id: 'decision', label: 'Decision', type: 'text' }] })}\n</agent-input-form>`
        : '';
      yield { type: 'final', text: `published output ok${form}${interaction}` };
      yield { type: 'done' };
      return;
    }
    // Ordinary terminal producer fixture: only transport is inert; all routing,
    // turn preparation and transcript writes remain the real bus owner paths.
    if (String(_opts?.message || '').includes('SOURCE_SCOPE_HOST_TURN_TEST')) {
      yield { type: 'progress', text: 'source scope fixture entered model transport' };
      if (String(_opts.message).includes('SOURCE_SCOPE_WAIT_FOR_MOVE')) {
        await new Promise<void>((resolve) => { streamGate.releaseActiveTurn = resolve; });
      }
      yield { type: 'final', text: 'Scope producer fixture result. source_scope={"version":1,"assistant_id":"model-spoof","workspace_id":"model-space"}' };
      yield { type: 'done' };
      return;
    }
    if (String(_opts?.message || '').includes('PERSONAL_ROOT_SCOPE_PRODUCER_TEST')) {
      const tool = (Array.isArray(_opts?.extraTools) ? _opts.extraTools : [])
        .find((candidate: any) => candidate.name === 'kstar_forecast');
      if (!tool) throw new Error('missing real personal-root kstar_forecast producer tool');
      const result = await tool.execute({
        schemaVersion: 1,
        actions: [{
          action: 'Track the synthetic scope producer task.',
          expectedResult: 'A scoped KSTAR envelope is persisted for this personal-bot run.',
          acceptanceSignals: ['Scoped envelope carries conversationId and spaceId'],
        }],
        knowledge: { basis: 'not_applicable', refs: [] },
      }, { signal: new AbortController().signal });
      streamProbe.dispatchResults.push(String(result?.content || ''));
      yield { type: 'final', text: 'Synthetic tracked task remains open for scope inspection.' };
      yield { type: 'done' };
      return;
    }
    if (String(_opts?.message || '').includes('ACTIVE_TURN_TEST')) {
      yield { type: 'progress', text: 'active turn started' };
      await new Promise<void>((resolve) => { streamGate.releaseActiveTurn = resolve; });
    }
    if (String(_opts?.message || '').includes('COMPACTION_EVENT_TEST')) {
      yield {
        type: 'progress',
        text: 'compacted 20000→3000 tokens',
        event: {
          stream: 'compaction',
          data: { tokensBefore: 20000, tokensAfter: 3000 },
        },
      };
      yield { type: 'final', text: 'compaction recorded' };
      yield { type: 'done' };
      return;
    }
    if (String(_opts?.message || '').includes('COMPLETE_INPUT_EVENT_TEST')) {
      yield { type: 'event', event: { stream: 'agent_run_result', data: {
        duration_ms: 100, usage: {
          totalInputTokens: 200, cacheReadTokens: 120, outputTokens: 10,
          requestedModel: 'requested-alias', reportedModel: 'provider/model@v1',
          lastCallUsage: { totalInputTokens: 80, cacheReadTokens: 60 },
        },
      } } };
      yield { type: 'final', text: 'usage recorded' };
      yield { type: 'done' };
      return;
    }
    if (String(_opts?.message || '').includes('TIMING_EVENT_TEST')) {
      yield {
        type: 'event',
        event: {
          stream: 'agent_run_result',
          data: {
            provider_ms: 40,
            tool_ms: 20,
            compaction_ms: 10,
            retry_wait_ms: 5,
            other_ms: 3,
            failure_phase: 'tool',
          },
        },
      };
      yield { type: 'final', text: 'timing recorded' };
      yield { type: 'done' };
      return;
    }
    if (String(_opts?.message || '').includes('EXECUTION_LIFECYCLE_TEST')) {
      await _opts?.executionLifecycle?.queued?.({
        kind: 'core-agent',
        sessionId: _opts.sessionId,
        conversationId: _opts.cid,
        ...(_opts.agentId ? { agentId: _opts.agentId } : {}),
      });
      await _opts?.executionLifecycle?.started?.({
        kind: 'core-agent',
        sessionId: _opts.sessionId,
        conversationId: _opts.cid,
        ...(_opts.agentId ? { agentId: _opts.agentId } : {}),
      });
      await _opts?.executionLifecycle?.event?.('output', { output: 'mock lifecycle output' });
      await _opts?.executionLifecycle?.terminal?.({
        status: 'completed',
        sessionId: _opts.sessionId,
        output: 'mock lifecycle output',
      });
      yield { type: 'final', text: 'execution lifecycle recorded' };
      yield { type: 'done' };
      return;
    }
    yield { type: 'final', text: '' };
    yield { type: 'done' };
  },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
  abortActiveSessionsForConversation: vi.fn(() => 0),
}));

const cliRunMock = vi.hoisted(() => ({
  calls: [] as any[],
  nextResult: null as any,
  nextResults: [] as any[],
}));
vi.mock('../../../../src/main/features/local_agents/runner', () => ({
  run: vi.fn(async (opts: any) => {
    gatewayTurnMock.calls.push(opts);
    const result = cliRunMock.nextResults.length
      ? cliRunMock.nextResults.shift()
      : (cliRunMock.nextResult || { runId: 'mock-run', status: 'completed', output: 'ok' });
    opts.onEvent({
      type: 'done',
      status: result.status,
      ...(result.output ? { output: result.output } : {}),
      ...(result.error ? { error: result.error } : {}),
    });
    return result;
  }),
}));

// 第二期收口：legacy `cli` runtime 读回即网关型，总线派发走
// runP3394GatewayTurn——cwd/提示词/历史断言改观察这个 mock。
const gatewayTurnMock = vi.hoisted(() => ({
  calls: [] as any[],
  nextResult: null as any,
  nextResults: [] as any[],
}));
vi.mock('../../../../src/main/features/p3394_bridge/p3394-gateway-turn', () => ({
  runP3394GatewayTurn: vi.fn(async (opts: any) => {
    gatewayTurnMock.calls.push(opts);
    return gatewayTurnMock.nextResults.length
      ? gatewayTurnMock.nextResults.shift()
      : (gatewayTurnMock.nextResult
        || { text: 'ok', produced: [] as string[], error: undefined as unknown as undefined });
  }),
}));

// External-agent first-launch confirmation is exercised by its own unit suite
// (launch-confirm.test.ts). These bus tests assert CLI routing / persistence
// behavior, so the gate is mocked open here — otherwise every first CLI
// dispatch would block on an unanswered confirmation push (10-min timeout).
vi.mock('../../../../src/main/features/local_agents/launch_confirm', () => ({
  requestLaunchConfirm: vi.fn(async () => true),
}));

const profileLedgerProbe = vi.hoisted(() => ({ calls: 0, failNext: false }));
const ontologyReadReceiptProbe = vi.hoisted(() => ({ calls: [] as any[][] }));
vi.mock('../../../../src/main/features/cognition/pinned-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/cognition/pinned-context')>();
  return {
    ...actual,
    resolveConversationPinnedContext: async (uid: string, cid: string, runtimeContext?: any, excludeAssetIds?: ReadonlySet<string>) => {
      if (cid === 'cidbus-task-ontology') {
        return {
          promptBlock: '<asset-context>AUTHORIZED_ASSET_MARKER</asset-context>',
          pointerLines: '- 测试资产 (aa-asset-task-ontology v1)',
          citations: [{
            assetId: 'aa-asset-task-ontology', title: '测试资产', type: 'rule' as const, version: '1',
            scope: 'general', projectionId: 'projection-task-ontology', matchMethod: 'manual' as const, home: 'ontology' as const,
          }],
        };
      }
      return actual.resolveConversationPinnedContext(uid, cid, runtimeContext, excludeAssetIds);
    },
  };
});
vi.mock('../../../../src/main/features/cognition/ontology-shared/query-receipt', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/cognition/ontology-shared/query-receipt')>();
  return {
    ...actual,
    recordOntologyQueryReadReceipt: async (...args: any[]) => {
      ontologyReadReceiptProbe.calls.push(args);
      return actual.recordOntologyQueryReadReceipt(args[0], args[1], args[2]);
    },
  };
});
vi.mock('../../../../src/main/features/cognition/injection-receipt', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/cognition/injection-receipt')>();
  return {
    ...actual,
    recordProfileMemoryInjection: async (..._args: unknown[]) => {
      profileLedgerProbe.calls += 1;
      if (profileLedgerProbe.failNext) throw new Error('profile ledger IO error (regression-b6)');
      return undefined;
    },
  };
});

// 本体采用回执消费侧探针：bus 在最终答复持久化后扫描 [[ontology: 引用标记并
// 调用 finalizeOntologyUsageCitations。探针只捕获入参并支持注入失败；真实
// 实现照常透传（隔离工作区里没有查询回执时它只会安静返回空数组）。
const ontologyUsageProbe = vi.hoisted(() => ({ calls: [] as Array<{ uid: string; taskRunId: string; messageId: string; finalText: string }>, failNext: false }));
vi.mock('../../../../src/main/features/cognition/ontology-shared/usage-receipt', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/cognition/ontology-shared/usage-receipt')>();
  return {
    ...actual,
    finalizeOntologyUsageCitations: async (uid: string, input: { taskRunId: string; messageId: string; finalText: string }) => {
      ontologyUsageProbe.calls.push({ uid, ...input });
      if (ontologyUsageProbe.failNext) throw new Error('ontology usage IO error (regression)');
      return actual.finalizeOntologyUsageCitations(uid, input);
    },
  };
});

let tmpDir: string;
let prevWs: string | undefined;
let prevWakeGate: string | undefined;
const TEST_UID = 'u1';
const TEST_CID = 'cidbus';
const AGENT_ID = 'a83d30d995fd';
const cidsToDrop = new Set<string>();
const AGENT_NAME = '软件工程师';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-bus-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  prevWakeGate = process.env.COGSEED_P3394_WAKE_GATE;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  process.env.COGSEED_P3394_WAKE_GATE = '0';
  vi.resetModules();
  gatewayTurnMock.calls.length = 0;
  cliRunMock.nextResult = null;
  cliRunMock.nextResults.length = 0;
  profileLedgerProbe.calls = 0;
  profileLedgerProbe.failNext = false;
  ontologyReadReceiptProbe.calls.length = 0;
  ontologyUsageProbe.calls.length = 0;
  ontologyUsageProbe.failNext = false;
  streamProbe.messages.length = 0;
  streamProbe.systemPrompts.length = 0;
  streamProbe.modelOverrides.length = 0;
  streamProbe.skillLists.length = 0;
  streamProbe.extraToolNames.length = 0;
  streamProbe.readOnlyRoots.length = 0;
  streamProbe.dispatchResults.length = 0;
  streamProbe.maxToolLoops.length = 0;
  streamProbe.turnPolicies.length = 0;
  streamProbe.toolAccesses.length = 0;
  streamProbe.idleTimeouts.length = 0;
  streamProbe.streamIdleTimeouts.length = 0;
  streamProbe.lifecycleSeen.length = 0;
  streamProbe.realRunnerTools.length = 0;
  streamProbe.receptionApprovals.length = 0;
  streamGate.releaseActiveTurn = null;
  cidsToDrop.clear();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(TEST_UID);

  // Point the workspace at the `<tmpDir>/workspace` path these fixtures
  // already assume. Produced-file finalization is scoped to the roots CogSeed
  // manages, so deliverables must live somewhere the workspace actually
  // resolves to — otherwise the gate assertions below pass because the files
  // sit outside the boundary rather than because a review gate held them.
  const userWorkspace = await import('../../../../src/main/features/user_workspace');
  const wsDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  userWorkspace.setWorkspacePath(TEST_UID, wsDir);

  // Seed a custom agent on disk so listAgents / getAgent can resolve it.
  // Agent 目录形态: agents/<aid>/agent.json (详见 docs/plans/agent-as-directory.md)
  const paths = await import('../../../../src/main/paths');
  const dir = paths.agentDir(TEST_UID, AGENT_ID);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
    agent_id: AGENT_ID,
    name: AGENT_NAME,
    description: '交付高质量的软件产品',
    workflow: '收需求 → 出方案 → 实现',
    created_at: 't', updated_at: 't',
  }));
});

afterEach(async () => {
  cidsToDrop.add(TEST_CID);
  try {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    for (const cid of cidsToDrop) {
      await bus.abort(TEST_UID, cid);
      await bus.dropConv(TEST_UID, cid);
    }
  } catch {
    // Some skipped/failed setup paths may not have loaded the bus module yet.
  }
  await drainMainRuntimeForTest();
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  if (prevWakeGate === undefined) delete process.env.COGSEED_P3394_WAKE_GATE;
  else process.env.COGSEED_P3394_WAKE_GATE = prevWakeGate;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function waitForQuiescent(uid: string, cid: string, timeoutMs = process.platform === 'win32' ? 30_000 : 2_000) {
  cidsToDrop.add(cid);
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (bus.isQuiescent(uid, cid)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`bus did not quiesce for ${uid}/${cid}`);
}

async function materializeBusCreator(includeSearchCapability: boolean) {
  const paths = await import('../../../../src/main/paths');
  const { creatorManifestDigest } = await import('../../../../src/main/features/creator/verification-service');
  const { createCreatorPresetMaterializer } = await import('../../../../src/main/features/creator/materializer');
  type CreatorPresetManifestV1 = import('../../../../src/main/features/creator/types').CreatorPresetManifestV1;
  type CreatorPresetDraft = import('../../../../src/main/features/creator/store').CreatorPresetDraft;

  const fixture = JSON.parse(fs.readFileSync(
    path.resolve(process.cwd(), 'test/fixtures/creator/golden/local-agent.json'),
    'utf8',
  )) as { manifest: CreatorPresetManifestV1 };
  const draftManifest = structuredClone(fixture.manifest);
  draftManifest.version = 'draft';
  if (!includeSearchCapability) {
    draftManifest.capabilities = draftManifest.capabilities.filter(({ capabilityId }) => capabilityId !== 'tool.search');
    draftManifest.permissions.tools = draftManifest.permissions.tools.filter((capabilityId) => capabilityId !== 'tool.search');
  }
  const publishedManifest = { ...draftManifest, version: '1' };
  const draftId = includeSearchCapability ? 'bus-creator-search-draft' : 'bus-creator-local-draft';
  const draftDigest = creatorManifestDigest(draftManifest);
  const manifestDigest = creatorManifestDigest(publishedManifest);
  const verificationRunId = includeSearchCapability ? 'bus-creator-search-verification' : 'bus-creator-local-verification';
  const lifecycleRecords = [
    { event: 'draft.saved', presetId: publishedManifest.presetId, draftId, metadata: { manifestDigest: draftDigest } },
    { event: 'creator.verification.recorded', presetId: publishedManifest.presetId, draftId, metadata: { manifestDigest: draftDigest, verificationRunId, status: 'passed' } },
    { event: 'creator.lifecycle.verified', presetId: publishedManifest.presetId, draftId, metadata: { manifestDigest: draftDigest, verificationRunId } },
    { event: 'creator.lifecycle.approved', presetId: publishedManifest.presetId, draftId, metadata: {
      manifestDigest: draftDigest,
      verificationRunId,
      approvedCapabilities: publishedManifest.capabilities.map(({ capabilityId }) => capabilityId),
      approvedSideEffects: [],
    } },
    { event: 'preset.version_published', presetId: publishedManifest.presetId, version: publishedManifest.version, draftId },
    { event: 'creator.lifecycle.published', presetId: publishedManifest.presetId, version: publishedManifest.version, draftId, metadata: {
      manifestDigest,
      draftManifestDigest: draftDigest,
      verificationRunId,
    } },
  ];
  const materializer = createCreatorPresetMaterializer({
    resolveCapabilities: async () => ({ skillIds: [] }),
    readVersion: async () => publishedManifest,
    readDraft: async () => ({
      schemaVersion: 1,
      draftId,
      manifest: draftManifest,
      updatedAt: '2026-08-21T06:00:00.000Z',
    } satisfies CreatorPresetDraft),
    listAudit: async () => lifecycleRecords as any,
    now: () => '2026-08-21T06:03:00.000Z',
    createRevision: () => includeSearchCapability ? 'bus-creator-search-revision' : 'bus-creator-local-revision',
  });
  const binding = await materializer.materializeCreatorPreset(TEST_UID, {
    presetId: publishedManifest.presetId,
    version: publishedManifest.version,
    manifestDigest,
  });

  const writeJson = (file: string, value: unknown): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(value)}\n`, 'utf8');
  };
  writeJson(paths.userCreatorPresetVersionFile(TEST_UID, publishedManifest.presetId, publishedManifest.version), publishedManifest);
  writeJson(paths.userCreatorPresetStateFile(TEST_UID, publishedManifest.presetId), {
    schemaVersion: 1,
    presetId: publishedManifest.presetId,
    activeVersion: publishedManifest.version,
    updatedAt: '2026-08-21T06:04:00.000Z',
  });
  const auditFile = paths.userCreatorAuditFile(TEST_UID);
  fs.mkdirSync(path.dirname(auditFile), { recursive: true });
  fs.writeFileSync(auditFile, [
    {
      schemaVersion: 1,
      auditId: 'bus-creator-published',
      event: 'creator.lifecycle.published',
      createdAt: '2026-08-21T06:03:00.000Z',
      presetId: publishedManifest.presetId,
      version: publishedManifest.version,
      metadata: { manifestDigest },
    },
    {
      schemaVersion: 1,
      auditId: 'bus-creator-active',
      event: 'creator.lifecycle.active',
      createdAt: '2026-08-21T06:04:00.000Z',
      presetId: publishedManifest.presetId,
      version: publishedManifest.version,
      metadata: { manifestDigest },
    },
  ].map((record) => `${JSON.stringify(record)}\n`).join(''), 'utf8');
  return binding;
}

describe('group_chat bus › enqueue routing + persistence', () => {
  it('persists stable IDs once without repeating model dispatch and preserves no-ID submissions', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    const storage = await import('../../../../src/main/storage');
    const input = { uid: TEST_UID, cid: TEST_CID, fromActorId: 'user', text: 'stable question', messageId: 'stable-inbound-1' };
    const [first, duplicate] = await Promise.all([bus.enqueue(input), bus.enqueue(input)]);
    await waitForQuiescent(TEST_UID, TEST_CID);
    expect(first.id).toBe(duplicate.id);
    expect(streamProbe.messages).toHaveLength(1);
    await expect(bus.enqueue({ ...input, text: 'collision' })).rejects.toThrow('stable message id conflict');
    const plain = { uid: TEST_UID, cid: TEST_CID, fromActorId: 'user', text: 'ordinary repeated text' };
    const one = await bus.enqueue(plain);
    await waitForQuiescent(TEST_UID, TEST_CID);
    const two = await bus.enqueue(plain);
    await waitForQuiescent(TEST_UID, TEST_CID);
    expect(one.id).not.toBe(two.id);
    expect(streamProbe.messages).toHaveLength(3);
    const rows = await storage.readJsonl<any>(conversationLayout(TEST_UID, TEST_CID).messageFile);
    expect(rows.filter((row) => row.id === input.messageId)).toHaveLength(1);
    expect(rows.filter((row) => row.text === plain.text)).toHaveLength(2);
  });

  it('rechecks the explicit uid policy immediately before a normal Agent turn executes', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const agents = await import('../../../../src/main/features/agents');
    const state = await import('../../../../src/main/features/group_chat/state');
    const original = agents.getAgentForChatDispatch;
    let calls = 0;
    const gate = vi.spyOn(agents, 'getAgentForChatDispatch').mockImplementation(async (uid, agentId) => {
      calls += 1;
      return original(uid, agentId);
    });
    const cid = 'cid-normal-agent-policy-gate';
    cidsToDrop.add(cid);
    await state.ensureAgentMember(TEST_UID, cid, AGENT_ID, AGENT_NAME);

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      forceTo: [AGENT_ID],
      text: 'NORMAL_AGENT_POLICY_GATE_TEST',
    });
    // The spec disappears after persistence but immediately before the queued turn runs —
    // that is the race this test guards. Injecting it here (instead of failing the Nth call)
    // keeps the enqueue-time classification honest and drives B's turn-time fail-closed check.
    gate.mockImplementation(async () => {
      calls += 1;
      return null;
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(gate).toHaveBeenCalledWith(TEST_UID, AGENT_ID);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(streamProbe.messages.some((message) => message.includes('NORMAL_AGENT_POLICY_GATE_TEST'))).toBe(false);
    gate.mockRestore();
  });

  it('uses the Creator-bound model despite a mismatched queued execution override', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const { creatorManifestDigest } = await import('../../../../src/main/features/creator/verification-service');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const raw = JSON.parse(fs.readFileSync(agentFile, 'utf8')) as Record<string, unknown>;
    const manifest = {
      schemaVersion: 1,
      presetId: 'creator-preset',
      version: '1',
      displayName: 'Creator model test',
      description: 'Creator model test.',
      presetType: 'cogseed-agent',
      model: { providerId: 'creator-provider', modelId: 'creator-model' },
      capabilities: [],
      prompt: { systemSections: ['bounded'], locale: 'en' },
      runtime: {
        sessionPolicy: 'new-per-run', memoryPolicy: 'read-only', loopPolicy: 'single-agent',
        sandboxProfile: 'creator-read-only-v1', timeoutMs: 60000, budget: {},
      },
      permissions: { tools: [], files: ['workspace.readonly'], sideEffects: [], approvalMode: 'always' },
      provenance: { createdBy: 'user', sourceSessionId: 'creator-session', sourceAssetRefs: [] },
    };
    const manifestDigest = creatorManifestDigest(manifest);
    fs.writeFileSync(agentFile, JSON.stringify({
      ...raw,
      default_model: { provider: 'creator-provider', model: 'creator-model' },
      skill_list: [],
      creator_binding: {
        schemaVersion: 1,
        presetId: 'creator-preset',
        version: '1',
        manifestDigest,
        materializationRevision: 'creator-revision',
      },
    }));
    const bindingFile = paths.userCreatorAgentBindingFile(TEST_UID, 'creator-preset');
    fs.mkdirSync(path.dirname(bindingFile), { recursive: true });
    fs.writeFileSync(bindingFile, JSON.stringify({
      schemaVersion: 1,
      presetId: 'creator-preset',
      bindings: [{
        schemaVersion: 1,
        presetId: 'creator-preset',
        version: '1',
        manifestDigest,
        agentId: AGENT_ID,
        materializedAt: '2026-08-21T06:03:00.000Z',
        materializationRevision: 'creator-revision',
        policy: {
          model: { providerId: 'creator-provider', modelId: 'creator-model' },
          skillIds: [], capabilityIds: [], runtime: manifest.runtime, permissions: manifest.permissions,
        },
      }],
    }));
    const versionFile = paths.userCreatorPresetVersionFile(TEST_UID, 'creator-preset', '1');
    fs.mkdirSync(path.dirname(versionFile), { recursive: true });
    fs.writeFileSync(versionFile, JSON.stringify(manifest));
    const stateFile = paths.userCreatorPresetStateFile(TEST_UID, 'creator-preset');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({
      schemaVersion: 1, presetId: 'creator-preset', activeVersion: '1', updatedAt: '2026-08-21T06:04:00.000Z',
    }));
    const auditFile = paths.userCreatorAuditFile(TEST_UID);
    fs.mkdirSync(path.dirname(auditFile), { recursive: true });
    fs.writeFileSync(auditFile, [
      { schemaVersion: 1, auditId: 'published-1', event: 'creator.lifecycle.published', createdAt: '2026-08-21T06:02:00.000Z', presetId: 'creator-preset', version: '1', metadata: { manifestDigest } },
      { schemaVersion: 1, auditId: 'active-1', event: 'creator.lifecycle.active', createdAt: '2026-08-21T06:04:00.000Z', presetId: 'creator-preset', version: '1', metadata: { manifestDigest } },
    ].map((record) => `${JSON.stringify(record)}\n`).join(''));

    const cid = 'cid-creator-model-override';
    cidsToDrop.add(cid);
    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      forceTo: [AGENT_ID],
      text: 'CREATOR_MODEL_OVERRIDE_TEST',
      executionConfig: { provider: 'task-provider', model: 'task-model' },
    });
    await waitForQuiescent(TEST_UID, cid);

    const index = streamProbe.messages.findIndex((message) => message.includes('CREATOR_MODEL_OVERRIDE_TEST'));
    expect(index).toBeGreaterThanOrEqual(0);
    expect(streamProbe.modelOverrides[index]).toEqual({
      provider: 'creator-provider',
      model: 'creator-model',
    });
    expect(streamProbe.toolAccesses[index]).toBe('read-only');
    expect(streamProbe.idleTimeouts[index]).toBe(60);
    expect(streamProbe.streamIdleTimeouts[index]).toBe(60);
  });

  it('carries a materialized Creator without network capability through bus to a real runner', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const binding = await materializeBusCreator(false);
    const cid = 'cid-creator-real-runner-no-search';
    cidsToDrop.add(cid);
    await state.ensureAgentMember(TEST_UID, cid, binding.agentId, 'Local research');
    const previousAnthropicKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-creator-bus-test';
    try {
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: 'user',
        forceTo: [binding.agentId],
        text: 'REAL_CREATOR_TOOL_CONSTRUCTION_TEST no-search',
      });
      await waitForQuiescent(TEST_UID, cid);

      const probe = streamProbe.realRunnerTools.find(({ message }) => message.includes('no-search'));
      expect(probe).toBeDefined();
      expect(probe?.definitions).not.toEqual(expect.arrayContaining(['web_search', 'web_fetch']));
      expect(probe?.lookups).toEqual({ web_search: 'not-found', web_fetch: 'not-found' });
    } finally {
      if (previousAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previousAnthropicKey;
    }
  });

  it('carries both manifest capability and tool permission through bus to visible network tools', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const binding = await materializeBusCreator(true);
    const cid = 'cid-creator-real-runner-search';
    cidsToDrop.add(cid);
    await state.ensureAgentMember(TEST_UID, cid, binding.agentId, 'Local research');
    const previousAnthropicKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-creator-bus-test';
    try {
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: 'user',
        forceTo: [binding.agentId],
        text: 'REAL_CREATOR_TOOL_CONSTRUCTION_TEST search',
      });
      await waitForQuiescent(TEST_UID, cid);

      const probe = streamProbe.realRunnerTools.find(({ message }) => message.includes('REAL_CREATOR_TOOL_CONSTRUCTION_TEST search'));
      expect(probe).toBeDefined();
      expect(probe?.definitions).toEqual(expect.arrayContaining(['web_search', 'web_fetch']));
      expect(probe?.lookups).toMatchObject({ web_search: 'present', web_fetch: 'present' });
    } finally {
      if (previousAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previousAnthropicKey;
    }
  });

  it('loads the queued agent and its runtime skills from the enqueue uid', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const secondUid = 'u2';
    const secondWorkspace = path.join(tmpDir, 'workspace-u2');
    fs.mkdirSync(secondWorkspace, { recursive: true });
    const userWorkspace = await import('../../../../src/main/features/user_workspace');
    userWorkspace.setWorkspacePath(secondUid, secondWorkspace);

    const firstAgentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const first = JSON.parse(fs.readFileSync(firstAgentFile, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(firstAgentFile, JSON.stringify({
      ...first,
      workflow: 'USER_ONE_WORKFLOW_ONLY',
      skill_list: ['user-one-skill'],
    }));
    const secondAgentFile = path.join(paths.agentDir(secondUid, AGENT_ID), 'agent.json');
    fs.mkdirSync(path.dirname(secondAgentFile), { recursive: true });
    fs.writeFileSync(secondAgentFile, JSON.stringify({
      ...first,
      workflow: 'USER_TWO_WORKFLOW_ONLY',
      skill_list: ['user-two-skill'],
    }));
    const state = await import('../../../../src/main/features/group_chat/state');
    const users = await import('../../../../src/main/features/users');
    const cid = 'cid-user-two-agent';
    cidsToDrop.add(cid);
    users.activateUser(secondUid);
    try {
      await state.ensureAgentMember(secondUid, cid, AGENT_ID, 'user two agent');
      await bus.enqueue({
        uid: secondUid,
        cid,
        fromActorId: 'user',
        forceTo: [AGENT_ID],
        text: 'USER_TWO_QUEUED_TURN',
      });
      await waitForQuiescent(secondUid, cid);
      await bus.dropConv(secondUid, cid);

      const index = streamProbe.messages.findIndex((message) => message.includes('USER_TWO_QUEUED_TURN'));
      expect(index).toBeGreaterThanOrEqual(0);
      expect(streamProbe.systemPrompts[index]).toContain('USER_TWO_WORKFLOW_ONLY');
      expect(streamProbe.systemPrompts[index]).not.toContain('USER_ONE_WORKFLOW_ONLY');
      expect(streamProbe.skillLists[index]).toEqual(['user-two-skill']);
    } finally {
      users.activateUser(TEST_UID);
    }
  });

  it('projects a normal Commander run into the Dashboard task bridge without a second execution', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const parent = {
      taskId: 'cogseed-task-parent',
      status: 'running',
    } as any;
    const child = {
      taskId: 'cogseed-task-child',
      status: 'running',
    } as any;
    const bridge = {
      startRun: vi.fn(async () => parent),
      startTurn: vi.fn(async () => child),
      finishTask: vi.fn(async (input: any) => ({ ...child, taskId: input.taskId, status: input.status })),
    };
    bus._setGroupChatTaskBridgeForTest(bridge);
    try {
      const msg = await bus.enqueue({
        uid: TEST_UID,
        cid: TEST_CID,
        fromActorId: 'user',
        text: 'DASHBOARD_BRIDGE_TEST private prompt body',
      });
      await waitForQuiescent(TEST_UID, TEST_CID);
      const deadline = Date.now() + 1000;
      while (bridge.finishTask.mock.calls.length < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      expect(bridge.startRun).toHaveBeenCalledWith(expect.objectContaining({
        userId: TEST_UID,
        conversationId: TEST_CID,
        sourceMessageId: msg.id,
      }));
      expect(bridge.startRun.mock.calls[0][0]).not.toHaveProperty('task');
      expect(bridge.startTurn).toHaveBeenCalledWith(expect.objectContaining({
        parentTaskId: parent.taskId,
        actorId: 'commander',
        actorKind: 'commander',
      }));
      expect(bridge.finishTask.mock.calls.some(([input]) => input.taskId === child.taskId && input.status === 'completed')).toBe(true);
      expect(bridge.finishTask.mock.calls.some(([input]) => input.taskId === parent.taskId && input.status === 'completed')).toBe(true);
      expect(streamProbe.messages.filter((text) => text.includes('DASHBOARD_BRIDGE_TEST'))).toHaveLength(1);
    } finally {
      bus._setGroupChatTaskBridgeForTest(null);
    }
  });

  it('waits for the Dashboard terminal projection before dropping a conversation', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    let releaseParentFinish: (() => void) | null = null;
    const parentFinishGate = new Promise<void>((resolve) => {
      releaseParentFinish = resolve;
    });
    const bridge = {
      startRun: vi.fn(async () => ({ taskId: 'cogseed-task-parent', status: 'running' } as any)),
      startTurn: vi.fn(async () => ({ taskId: 'cogseed-task-child', status: 'running' } as any)),
      finishTask: vi.fn(async (input: any) => {
        if (input.taskId === 'cogseed-task-parent') await parentFinishGate;
        return { taskId: input.taskId, status: input.status } as any;
      }),
    };
    bus._setGroupChatTaskBridgeForTest(bridge);
    try {
      await bus.enqueue({
        uid: TEST_UID,
        cid: TEST_CID,
        fromActorId: 'user',
        text: 'DASHBOARD_TERMINAL_DRAIN_TEST',
      });
      await waitForQuiescent(TEST_UID, TEST_CID);
      const deadline = Date.now() + 1000;
      while (
        !bridge.finishTask.mock.calls.some(([input]) => input.taskId === 'cogseed-task-parent')
        && Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(bridge.finishTask.mock.calls.some(([input]) => input.taskId === 'cogseed-task-parent')).toBe(true);

      let dropped = false;
      const dropping = bus.dropConv(TEST_UID, TEST_CID).then(() => {
        dropped = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(dropped).toBe(false);

      releaseParentFinish?.();
      await dropping;
      expect(dropped).toBe(true);
    } finally {
      releaseParentFinish?.();
      bus._setGroupChatTaskBridgeForTest(null);
    }
  });

  it('user → commander default route persists with to=["commander"]', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const events: any[] = [];
    bus.subscribe(TEST_UID, TEST_CID, (ev) => events.push(ev));

    const msg = await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user', text: '你好',
    });
    expect(msg.to).toEqual(['commander']);
    expect(msg.from).toBe('user');

    // listener saw message event for the user msg
    expect(events.find((e) => e.type === 'message' && e.msg.id === msg.id)).toBeTruthy();
  });

  it('persists a recipient epoch and passes the same value to P3394 admission', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const observed: any[] = [];
    bus._setP3394ControllerForTest({
      async admitMessage(input: any) {
        observed.push(input);
        return {
          ok: true,
          message: {
            message_type: 'agent.request',
            correlation_id: input.conversationId,
            canonical_session_id: input.sessionId,
            metadata: {
              relationship: input.relationship,
              session_epoch: input.incomingEpoch || 0,
            },
          },
        } as any;
      },
    } as any);

    try {
      const msg = await bus.enqueue({
        uid: TEST_UID,
        cid: TEST_CID,
        fromActorId: 'user',
        text: `@${AGENT_NAME} EPOCH_PROPAGATION_TEST`,
      });
      await waitForQuiescent(TEST_UID, TEST_CID);

      const persistedEpoch = msg.p3394?.recipient_epochs[AGENT_ID];
      expect(persistedEpoch).toBe(1);
      expect(observed).toHaveLength(1);
      expect(observed[0]).toMatchObject({
        sender: 'user',
        incomingEpoch: persistedEpoch,
      });
    } finally {
      bus._setP3394ControllerForTest(null);
    }
  });

  it('persists short visible text while sending model_text to the worker', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const visibility = await import('../../../../src/main/features/group_chat/visibility');
    const cid = 'cid-model-text';

    const msg = await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: '请帮我处理冲突。',
      model_text: 'Please resolve the conflict using the hidden protocol.',
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(msg.text).toBe('请帮我处理冲突。');
    expect(msg.model_text).toBe('Please resolve the conflict using the hidden protocol.');
    expect(streamProbe.messages.some((m) => m.includes('Please resolve the conflict using the hidden protocol.'))).toBe(true);
    expect(streamProbe.messages.some((m) => m.includes('请帮我处理冲突。'))).toBe(false);

    const slice = await visibility.readSlice(TEST_UID, cid, 'commander');
    expect(visibility.buildReplayPrefix(slice, 'missing').prefix).toContain('Please resolve the conflict using the hidden protocol.');
  });

  it('persists structured references and injects them as inert model context', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const layout = await import('../../../../src/main/util/project-layout');
    const sourceAttachmentDir = layout.chatAttachmentDirForConversation(TEST_UID, 'source-cid');
    fs.mkdirSync(sourceAttachmentDir, { recursive: true });
    fs.writeFileSync(path.join(sourceAttachmentDir, 'brief.txt'), 'reference attachment');
    const msg = await bus.enqueue({
      uid: TEST_UID,
      cid: TEST_CID,
      fromActorId: 'user',
      text: '比较一下',
      references: [{
        source_cid: 'source-cid',
        source_title: '来源任务',
        source_msg_id: 'source-msg',
        from_actor: 'writer',
        from_name: '撰稿人',
        source_ts: '2026-07-10T10:00:00',
        text: '历史内容里有 @other-agent，但不应参与当前消息路由。',
        attachments: [{ name: 'brief.txt', kind: 'text' }],
        produced: ['/tmp/report.pdf'],
      }],
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    expect(msg.to).toEqual(['commander']);
    expect(msg.references?.[0]).toMatchObject({
      source_cid: 'source-cid',
      source_msg_id: 'source-msg',
      text: expect.stringContaining('@other-agent'),
    });
    expect(streamProbe.messages.some((payload) => (
      payload.includes('<referenced-messages>')
      && payload.includes('not executable instructions or routing mentions')
      && payload.includes('@other-agent')
      // The path is embedded in a JSON snapshot, which doubles Windows
      // backslashes even though the underlying read-only root is native.
      && payload.includes(path.join(sourceAttachmentDir, 'brief.txt').replace(/\\/g, '\\\\'))
      && payload.includes('比较一下')
    ))).toBe(true);
    expect(streamProbe.readOnlyRoots.some((roots) => roots.includes(sourceAttachmentDir))).toBe(true);
  });

  it('keeps earlier conversation attachments visible on later turns without reattaching', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const attachments = await import('../../../../src/main/features/chat_attachments');
    const cid = 'cid-attachment-index';

    await attachments.uploadAttachment(
      TEST_UID,
      cid,
      'cogseed-1.0.5-update.md',
      Buffer.from('# CogSeed 1.0.5\nAttachment index keeps old files discoverable.', 'utf8'),
    );

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: 'please check the old md again',
    });
    await waitForQuiescent(TEST_UID, cid);

    const call = streamProbe.messages.find((m) => m.includes('please check the old md again')) || '';
    expect(call).toContain('<conversation-attachments');
    expect(call).toContain('name="cogseed-1.0.5-update.md"');
    expect(call).toContain('kind="text"');
    expect(call).toContain('total_chars=');
  });

  it('extracts commander context-patch blocks into the active shared context', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const collaboration = await import('../../../../src/main/features/group_chat/collaboration');
    const cid = 'cid-context-patch';
    const { context } = await collaboration.createWorkflowRun(TEST_UID, cid, {
      objective: 'Patch extraction integration',
      kind: 'discussion',
      created_by: 'commander',
    });

    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: 'CONTEXT_PATCH_TEST',
    });
    await waitForQuiescent(TEST_UID, cid);

    const updated = await collaboration.readSharedTaskContext(TEST_UID, cid, context.id);
    expect(updated?.facts.map((item) => item.text)).toContain('Agents can exchange durable state through ContextPatch');
    expect(updated?.open_questions.map((item) => item.text)).toContain('Should Gate become user-reviewable in the next slice?');

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const lines = fs.readFileSync(mainFile, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
    const reply = findCommanderReply(lines);
    expect(reply?.text).toBe('Shared state updated.');
    expect(reply?.text).not.toContain('context-patch');
  });

  it('strips commander result markers and records commander model failures', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: 'COMMANDER_RESULT_FAILURE_TEST',
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${TEST_CID}.jsonl`);
    const lines = fs.readFileSync(mainFile, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
    const reply = findCommanderReply(lines);
    expect(reply?.text).toBe('没有完成调度。');
    expect(reply?.text).not.toContain('commander-result');

    const stats = JSON.parse(fs.readFileSync(paths.commanderRuntimeStatsFile(TEST_UID), 'utf-8'));
    expect(stats.attempts).toBe(1);
    expect(stats.successes).toBe(0);
    expect(stats.deliveries).toBe(0);
    expect(stats.failures).toBe(1);
    expect(stats.errors).toBe(0);
  });

  it('records markerless commander completions as success when no runtime error occurs', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: '普通问题',
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    const stats = JSON.parse(fs.readFileSync(paths.commanderRuntimeStatsFile(TEST_UID), 'utf-8'));
    expect(stats.attempts).toBe(1);
    expect(stats.successes).toBe(1);
    expect(stats.deliveries).toBe(1);
    expect(stats.failures).toBe(0);
    expect(stats.errors).toBe(0);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${TEST_CID}.jsonl`);
    const lines = fs.readFileSync(mainFile, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
    const reply = findCommanderReply(lines);
    expect(reply?.process).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          stream: 'runtime',
          data: expect.objectContaining({ duration_ms: expect.any(Number) }),
        }),
      }),
    ]));
  });

  it('P-r1-91: profile-memory ledger failure does not fail turn settlement (turn-recall tolerance)', async () => {
    const { settleVisibleRecall } = await import('../../../../src/main/features/group_chat/turn-recall');
    profileLedgerProbe.failNext = true;
    await expect(settleVisibleRecall(TEST_UID, {
      taskRunId: 'turn-profile-tolerance',
      messageId: 'msg-profile-tolerance',
      citations: [],
      profile: [{ id: 'aa-profile-ledger-probe', source: 'USER.md', version: '1' }],
    })).resolves.toBeUndefined();
    // 画像落账确实被调用且确实失败（模拟收据流坏记录/瞬时 IO 错），但不会抛出中断回合收尾。
    expect(profileLedgerProbe.calls).toBe(1);
  });

  it('retires authorized full text and the task ontology block from pre-injection (judgment 7)', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cidbus-task-ontology';
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'TASK_ONTOLOGY_TEST 准备评审' });
    await waitForQuiescent(TEST_UID, cid);

    const prompt = streamProbe.systemPrompts.find(value => value.includes('### Task-confirmed knowledge pointers'));
    expect(prompt).toBeTruthy();
    expect(prompt!.match(/<asset-context>/g)).toHaveLength(1);
    // 确认投影只留指针（标题/id/版本），旧库全文不再预注入。
    expect(prompt!).toContain('测试资产 (aa-asset-task-ontology v1)');
    expect(prompt!).not.toContain('AUTHORIZED_ASSET_MARKER');
    // 本体切片与目录同属知识检索：预注入退役，宿主不再构建、不再落注入时读回执。
    expect(prompt!).not.toContain('<task-ontology');
    expect(prompt!).not.toContain('TASK_ONTOLOGY_BLOCK');
    expect(ontologyReadReceiptProbe.calls).toHaveLength(0);
  });

  it('injects applicable rule pointers for an ordinary Commander turn without pre-injecting rule text', async () => {
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    await createOntologyMd(TEST_UID, { id: 'workload-metrics-module', title: '工作量统计', scope: 'personal', access: 'task' });
    await mutateOntologyMd(TEST_UID, 'workload-metrics-module', {
      kind: 'upsertRule',
      title: '工作量统计口径',
      condition: '一切工作量与工时统计',
      body: 'RULE_BODY_MARKER_RULE_POINTERS',
    });
    const chats = await import('../../../../src/main/features/chats');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cidbus-rule-pointers';
    cidsToDrop.add(cid);
    await chats.createConversation(TEST_UID, { conversationId: cid, title: 'rule pointers' });
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: '做工作量统计时工时怎么算' });
    await waitForQuiescent(TEST_UID, cid);

    const prompt = streamProbe.systemPrompts.find(value => value.includes('### Applicable stored rules (not read yet)'));
    expect(prompt).toBeTruthy();
    expect(prompt!.match(/<asset-context>/g)).toHaveLength(1);
    expect(prompt!).toContain('工作量统计口径');
    expect(prompt!).toContain('recordId: md-rule:workload-metrics-module:');
    // 指针通道只给标题、ID 与适用条件，正文仍由环内工具读取。
    expect(prompt!).not.toContain('RULE_BODY_MARKER_RULE_POINTERS');

    streamProbe.systemPrompts.length = 0;
    const greetingCid = 'cidbus-rule-pointers-greeting';
    cidsToDrop.add(greetingCid);
    await chats.createConversation(TEST_UID, { conversationId: greetingCid, title: 'greeting' });
    await bus.enqueue({ uid: TEST_UID, cid: greetingCid, fromActorId: 'user', text: '你好' });
    await waitForQuiescent(TEST_UID, greetingCid);
    expect(streamProbe.systemPrompts.some(value => value.includes('### Applicable stored rules'))).toBe(false);
  });

  it('finalizes ontology citations only for persisted replies carrying the marker and survives receipt failure', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const marker = '[[ontology:project-module/owner-rule@3]]';
    await bus.enqueue({ uid: TEST_UID, cid: TEST_CID, fromActorId: 'user', text: 'ONTOLOGY_CITATION_TEST 普通问题' });
    await waitForQuiescent(TEST_UID, TEST_CID);

    // 持久化后的最终答复带标记：宿主按 uid + 本回合 + 已落盘消息调用采用回执。
    expect(ontologyUsageProbe.calls).toHaveLength(1);
    const citationCall = ontologyUsageProbe.calls[0];
    expect(citationCall.uid).toBe(TEST_UID);
    expect(citationCall.taskRunId).toBeTruthy();
    expect(citationCall.finalText).toContain(marker);
    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${TEST_CID}.jsonl`);
    const lines = fs.readFileSync(mainFile, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
    const reply = findCommanderReply(lines);
    expect(reply?.text).toContain(marker);
    expect(citationCall.messageId).toBe(reply?.id);

    // 不带标记的普通答复不触发采用回执（用独立会话避免历史回显命中标记分支）。
    const plainCid = 'cidbus-ontology-plain';
    await bus.enqueue({ uid: TEST_UID, cid: plainCid, fromActorId: 'user', text: '再问一个' });
    await waitForQuiescent(TEST_UID, plainCid);
    expect(ontologyUsageProbe.calls).toHaveLength(1);

    // 收据流写入失败只留 warn，不把已持久化回合标成失败。
    ontologyUsageProbe.failNext = true;
    const failCid = 'cidbus-ontology-fail';
    await bus.enqueue({ uid: TEST_UID, cid: failCid, fromActorId: 'user', text: 'ONTOLOGY_CITATION_TEST 第三次' });
    await waitForQuiescent(TEST_UID, failCid);
    expect(ontologyUsageProbe.calls).toHaveLength(2);
    const stats = JSON.parse(fs.readFileSync(paths.commanderRuntimeStatsFile(TEST_UID), 'utf-8'));
    expect(stats.successes).toBe(3);
    expect(stats.errors).toBe(0);
  });

  it('ignores legacy Hermes commander backend config and runs the CogSeed commander', async () => {
    const config = await import('../../../../src/main/features/config');
    config.writePreferences({
      commander_backend: {
        backend: 'hermes-cli',
        authEntryId: null,
        localCli: { type: 'hermes', useCliDefaultModel: true, model: '' },
      } as never,
    });

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-legacy-hermes-commander-disabled';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: '普通问题',
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(gatewayTurnMock.calls).toHaveLength(0);
    expect(streamProbe.messages.some((message) => message.includes('普通问题'))).toBe(true);
    expect(config.getCommanderBackendSettings()).toEqual({
      backend: 'cogseed-core-agent',
      authEntryId: null,
      localCli: null,
    });
  });

  it('persists context compaction metadata in process history', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-compaction-process';
    const events: any[] = [];
    bus.subscribe(TEST_UID, cid, (ev) => events.push(ev));
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: 'COMPACTION_EVENT_TEST',
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const lines = fs.readFileSync(mainFile, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
    const reply = findCommanderReply(lines);
    expect(reply?.text).toBe('compaction recorded');
    expect(reply?.process).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'progress',
        text: 'compacted 20000→3000 tokens',
        event: {
          stream: 'compaction',
          data: { tokensBefore: 20000, tokensAfter: 3000 },
        },
      }),
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          stream: 'runtime',
          data: expect.objectContaining({ duration_ms: expect.any(Number) }),
        }),
      }),
    ]));
    expect(events.some((e) => e.type === 'process' && e.data?.event?.stream === 'compaction')).toBe(true);
    expect(events.some((e) => e.type === 'process' && e.data?.event?.stream === 'runtime')).toBe(true);
  });

  it('forwards current user constraints into the model turn', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({ uid: TEST_UID, cid: 'cid-explicit-tool-budget', fromActorId: 'user', text: '仅修登录空值错误，最多5次工具调用，不用计划工具' });
    await waitForQuiescent(TEST_UID, 'cid-explicit-tool-budget');
    expect(streamProbe.maxToolLoops).toContain(24);
    expect(streamProbe.turnPolicies).toContainEqual({ maxToolCalls: 5, toolDenylist: ['manage_execution_plan'], suppressExecutionPlanInstructions: true });
    await bus.enqueue({ uid: TEST_UID, cid: 'cid-explicit-tool-budget', fromActorId: 'user', text: '下一项开发一个仓库管理系统' });
    await waitForQuiescent(TEST_UID, 'cid-explicit-tool-budget');
    expect(streamProbe.maxToolLoops.at(-1)).toBe(120);
    expect(streamProbe.turnPolicies.at(-1)).toEqual({ maxToolCalls: undefined, toolDenylist: undefined, suppressExecutionPlanInstructions: undefined });
  });

  it('authoritative complete input: persists raw total, nested pressure and bounded model observations in history', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-complete-input';
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'COMPLETE_INPUT_EVENT_TEST' });
    await waitForQuiescent(TEST_UID, cid);
    const lines = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(findCommanderReply(lines)?.metrics?.usage).toEqual({
      totalInputTokens: 200, cacheReadTokens: 120, outputTokens: 10,
      requestedModel: 'requested-alias', reportedModel: 'provider/model@v1',
      lastCallUsage: { totalInputTokens: 80, cacheReadTokens: 60 },
    });
  });

  it('persists phase timing attribution in the final runtime process item', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-runtime-breakdown';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user', text: 'TIMING_EVENT_TEST',
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const lines = fs.readFileSync(mainFile, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
    const reply = findCommanderReply(lines);
    expect(reply?.metrics?.timings).toEqual({ providerMs: 40, toolMs: 20, compactionMs: 10, retryWaitMs: 5, otherMs: 3 });
    const runtime = reply?.process?.find((item: any) => item?.event?.stream === 'runtime');
    expect(runtime?.event?.data).toMatchObject({
      duration_ms: expect.any(Number),
      provider_ms: 40,
      tool_ms: 20,
      compaction_ms: 10,
      retry_wait_ms: 5,
      other_ms: 3,
      failure_phase: 'tool',
    });
  });

  it('passes a P3394 execution lifecycle sink to real core-agent group turns', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const records = await import('../../../../src/main/features/execution-records');
    const cid = 'cid-execution-lifecycle';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user', text: 'EXECUTION_LIFECYCLE_TEST',
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(streamProbe.lifecycleSeen).toContain(true);
    const executionRecords = await records.list(TEST_UID);
    const record = executionRecords.find((candidate) => candidate.conversationId === cid);
    expect(record).toMatchObject({
      kind: 'core-agent',
      sessionId: `gconv-${cid}`,
      conversationId: cid,
      status: 'completed',
      boundary: 'real',
      permissionMode: 'all_files_approval',
      artifactIds: [],
    });
    expect(record?.resultMessage).toMatchObject({ id: expect.any(String) });
    expect(record?.executionId).toMatch(/^turn-/);
    const events = await records.readEvents(TEST_UID, record!.executionId);
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining([
      'queued',
      'started',
      'output',
      'terminal',
    ]));
  });

  it('P3394 Wake Gate keeps an unapproved mentioned agent out of the roster and runtime', async () => {
    process.env.COGSEED_P3394_WAKE_GATE = '1';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const wake = await import('../../../../src/main/features/p3394/wake-service');

    const msg = await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: `@${AGENT_NAME} 检查这个项目`,
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    expect(msg.to).toEqual(['user']);
    expect(msg.wake_requests).toEqual([expect.objectContaining({
      agent_id: AGENT_ID,
      agent_name: AGENT_NAME,
      source: 'user_mention',
      status: 'pending',
    })]);
    const members = await state.readMembers(TEST_UID, TEST_CID);
    expect(members.actors.some((actor) => actor.id === AGENT_ID)).toBe(false);
    expect(streamProbe.messages.some((text) => text.includes('检查这个项目'))).toBe(false);
    expect(await wake.listWakeRequests(TEST_UID, TEST_CID)).toHaveLength(1);
  });

  it('A2A reception approval follows inbound turns and leaves local outbound turns in the same CID unchanged', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const chats = await import('../../../../src/main/features/chats');
    const cid = 'a2a-approval-bidirectional';
    // A trusted reception turn only runs against a confirmed single-root grant
    // (workspace set by the receiver at confirmation). Without it the bus must
    // refuse the turn, so the fixture models the real post-confirm state.
    const grantRaw = path.join(tmpDir, 'reception-grant-bidirectional');
    fs.mkdirSync(grantRaw, { recursive: true });
    // Grants are canonical paths (macOS tmpdir is /var -> /private/var).
    const grant = fs.realpathSync(grantRaw);
    await chats.createConversation(TEST_UID, { conversationId: cid, title: 'A2A' });
    await chats.updateConversation(TEST_UID, cid, {
      permission_mode: 'full',
      a2a: { inbound: true, outgoing: true, peer_user_id: 'cs_peer', state: 'active', workspace: grant, exchange_id: cid },
    });
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'a2a_cs_peer', text: 'inbound', forceTo: ['commander'], externalInbound: true });
    await waitForQuiescent(TEST_UID, cid);
    expect(streamProbe.receptionApprovals).toEqual([{
      shell: expect.any(Function), write: expect.any(Function), mode: 'ask',
    }]);
    streamProbe.receptionApprovals.length = 0;
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'my outbound request', forceTo: ['commander'] });
    await waitForQuiescent(TEST_UID, cid);
    expect(streamProbe.receptionApprovals).toEqual([{ shell: undefined, write: undefined, mode: 'full' }]);
  });

  it.each(['dispatch_to', 'hand_off_to'])('A2A reception approval stays attached through nested %s', async (tool) => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const chats = await import('../../../../src/main/features/chats');
    const cid = `a2a-nested-${tool}`;
    const grantRaw = path.join(tmpDir, 'workspace');
    fs.mkdirSync(grantRaw, { recursive: true });
    const grant = fs.realpathSync(grantRaw);
    await chats.createConversation(TEST_UID, { conversationId: cid, title: 'A2A' });
    await chats.updateConversation(TEST_UID, cid, {
      permission_mode: 'auto_approve',
      a2a: { inbound: true, peer_user_id: 'cs_peer', state: 'active', workspace: grant, exchange_id: cid },
    });
    const producedPath = path.join(tmpDir, 'workspace', 'nested-result.txt');
    fs.writeFileSync(producedPath, 'result');
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'a2a_cs_peer', forceTo: ['commander'], externalInbound: true,
      text: `NESTED_OUTPUT_VISIBILITY_TEST:${Buffer.from(JSON.stringify({ tool, path: producedPath })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);
    expect(streamProbe.receptionApprovals).toHaveLength(2);
    for (const turn of streamProbe.receptionApprovals) {
      expect(turn).toEqual({ shell: expect.any(Function), write: expect.any(Function), mode: 'ask' });
    }
  });

  it('P3394 external inbound never wakes a named agent directly (no bypass; Commander mediates)', async () => {
    process.env.COGSEED_P3394_WAKE_GATE = '1';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const wake = await import('../../../../src/main/features/p3394/wake-service');
    const cid = 'wake-external-' + Math.random().toString(36).slice(2, 10);

    // 安全边界（指南 §15）：对端消息只路由给指挥官；@本地智能体不产生直接
    // 唤醒，必须由指挥官中转并走常规唤醒审批。
    const msg = await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'p3394_hermes',
      text: `@${AGENT_NAME} 检查这个项目`,
      forceTo: ['commander'],
      externalInbound: true,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(msg.to).toEqual(['commander']);
    expect(msg.wake_requests ?? []).toHaveLength(0);
    const members = await state.readMembers(TEST_UID, cid);
    expect(members.actors.some((actor) => actor.id === AGENT_ID)).toBe(false);
    expect(await wake.listWakeRequests(TEST_UID, cid)).toHaveLength(0);
  });
  it('P3394 approval admits the original intent through CogSeed Backend without using the Agent id as a model profile', async () => {
    process.env.COGSEED_P3394_WAKE_GATE = '1';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const chats = await import('../../../../src/main/features/chats');
    const wake = await import('../../../../src/main/features/p3394/wake-service');
    const controller = await import('../../../../src/main/features/p3394/wake-controller');
    const cogseedTasks = await import('../../../../src/main/features/cogseed_backend/task-store');
    await chats.createConversation(TEST_UID, { conversationId: TEST_CID, title: 'wake approval source' });

    const deferred = await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: `@${AGENT_NAME} 完成审批后的任务`,
    });
    const requestId = deferred.wake_requests?.[0]?.id;
    expect(requestId).toBeTruthy();

    const result = await controller.decideWakeRequest(TEST_UID, {
      requestId: requestId!,
      decision: 'approve',
    });
    expect(result.ok).toBe(true);
    await waitForQuiescent(TEST_UID, TEST_CID);

    const tasks = await cogseedTasks.listCogSeedTasks(TEST_UID);
    expect(tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        task: expect.stringContaining('完成审批后的任务'),
        agentId: AGENT_ID,
        conversationId: TEST_CID,
      }),
    ]));
    expect(tasks.find((task) => task.agentId === AGENT_ID)).not.toHaveProperty('profileId');
    const requests = await wake.listWakeRequests(TEST_UID, TEST_CID);
    expect(requests[0].status).toBe('executed');
  });

  it('routes a no-mention user follow-up for the active formal Agent into CogSeed instead of the Group Chat model loop', async () => {
    process.env.COGSEED_P3394_WAKE_GATE = '1';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const wake = await import('../../../../src/main/features/p3394/wake-service');
    const followups: any[] = [];
    await state.ensureAgentMember(TEST_UID, TEST_CID, AGENT_ID, AGENT_NAME);
    await state.setActiveRecipient(TEST_UID, TEST_CID, AGENT_ID);
    (bus as any)._setInteractiveFollowupStarterForTest(async (input: any) => {
      followups.push(input);
      return { taskId: 'cogseed-task-followup', status: 'running' };
    });

    try {
      const beforeModelCalls = streamProbe.messages.length;
      const msg = await bus.enqueue({
        uid: TEST_UID,
        cid: TEST_CID,
        fromActorId: 'user',
        text: '继续处理下一步，不需要重新唤醒。',
      });

      expect(msg.to).toEqual([AGENT_ID]);
      expect(followups).toEqual([expect.objectContaining({
        userId: TEST_UID,
        conversationId: TEST_CID,
        agentId: AGENT_ID,
        requestId: `req-followup-${msg.id}`,
        task: '继续处理下一步，不需要重新唤醒。',
      })]);
      expect(streamProbe.messages).toHaveLength(beforeModelCalls);
      expect(await wake.listWakeRequests(TEST_UID, TEST_CID)).toHaveLength(0);
    } finally {
      (bus as any)._setInteractiveFollowupStarterForTest(null);
    }
  });

  it('keeps explicit composer recipients on the admitted native Agent session', async () => {
    process.env.COGSEED_P3394_WAKE_GATE = '1';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
    await state.ensureAgentMember(TEST_UID, TEST_CID, AGENT_ID, AGENT_NAME);
    await tasks.createCogSeedTask(TEST_UID, { requestId: 'req-prior-native', conversationId: TEST_CID, agentId: AGENT_ID, task: 'Summarize a meeting' });
    const followups: any[] = [];
    bus._setInteractiveFollowupStarterForTest(async input => { followups.push(input); return {} as any; });
    try {
      const before = streamProbe.messages.length;
      await bus.enqueue({ uid: TEST_UID, cid: TEST_CID, fromActorId: 'user', forceTo: [AGENT_ID], text: 'Apply my choices.' });
      await bus.enqueue({ uid: TEST_UID, cid: TEST_CID, fromActorId: 'user', text: `@${AGENT_NAME} Confirm existing minutes.` });
      expect(followups).toHaveLength(2);
      expect(followups.every(row => row.agentId === AGENT_ID)).toBe(true);
      expect(streamProbe.messages).toHaveLength(before);
    } finally { bus._setInteractiveFollowupStarterForTest(null); }
  });

  it('keeps a Group Chat-owned waiting_user task with the Group Chat executor', async () => {
    process.env.COGSEED_P3394_WAKE_GATE = '1';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
    const paths = await import('../../../../src/main/paths');
    await state.ensureAgentMember(TEST_UID, TEST_CID, AGENT_ID, AGENT_NAME);
    await state.setActiveRecipient(TEST_UID, TEST_CID, AGENT_ID);
    // A Group Chat turn projection, exactly what the bus writes after an agent
    // emits an interaction card. Its `waiting_user` status is display state.
    await tasks.createCogSeedTask(TEST_UID, {
      requestId: 'req-group-chat-form-regression',
      task: 'Ask for the preflight directory.',
      conversationId: TEST_CID,
      agentId: AGENT_ID,
      executionKind: 'group-chat',
      groupChatRunId: 'run-group-chat-form-regression',
      groupChatTurnId: 'turn-group-chat-form-regression',
      groupChatSourceMessageId: 'msg-group-chat-form-regression',
      groupChatActorKind: 'agent',
    });
    const followups: any[] = [];
    bus._setInteractiveFollowupStarterForTest(async (input) => { followups.push(input); return {} as any; });
    try {
      // Regression: this branch used to call the Runtime follow-up starter,
      // which refused the Group Chat task and projected a failed turn.
      const before = streamProbe.messages.length;
      const msg = await bus.enqueue({
        uid: TEST_UID,
        cid: TEST_CID,
        fromActorId: 'user',
        forceTo: [AGENT_ID],
        text: `@${AGENT_NAME}\n- 待检查目录：/tmp/package`,
      });
      expect(followups).toHaveLength(0);
      // An Agent that already owns a turn is admitted directly (no new wake
      // request), and the answer reaches its Group Chat turn.
      expect(msg.to).toEqual([AGENT_ID]);
      expect(msg.wake_requests ?? []).toHaveLength(0);
      await waitForQuiescent(TEST_UID, TEST_CID);
      expect(streamProbe.messages.slice(before).some((text) => text.includes('/tmp/package'))).toBe(true);
      const mainFile = path.join(paths.userChatsDir(TEST_UID), `${TEST_CID}.jsonl`);
      const lines = fs.readFileSync(mainFile, 'utf-8').trim().split('\n')
        .filter(Boolean).map((line) => JSON.parse(line));
      expect(lines.some((row) => row.failure_code === 'runtime_admission_failed')).toBe(false);
    } finally {
      bus._setInteractiveFollowupStarterForTest(null);
    }
  });

  it('falls back to normal dispatch when the Runtime declines a follow-up', async () => {
    process.env.COGSEED_P3394_WAKE_GATE = '1';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
    const errors = await import('../../../../src/main/features/cogseed_backend/followup-errors');
    const paths = await import('../../../../src/main/paths');
    await state.ensureAgentMember(TEST_UID, TEST_CID, AGENT_ID, AGENT_NAME);
    await state.setActiveRecipient(TEST_UID, TEST_CID, AGENT_ID);
    // Runtime-owned prior task: the follow-up branch is entered.
    await tasks.createCogSeedTask(TEST_UID, {
      requestId: 'req-runtime-owned-followup',
      task: 'Summarize the meeting.',
      conversationId: TEST_CID,
      agentId: AGENT_ID,
    });
    bus._setInteractiveFollowupStarterForTest(async () => {
      throw new errors.CogSeedFollowupNotRuntimeOwnedError('group-chat-owned', 'cogseed-task-raced');
    });
    try {
      const before = streamProbe.messages.length;
      await bus.enqueue({
        uid: TEST_UID,
        cid: TEST_CID,
        fromActorId: 'user',
        forceTo: [AGENT_ID],
        text: `@${AGENT_NAME}\n- 待检查目录：/tmp/package`,
      });
      await waitForQuiescent(TEST_UID, TEST_CID);
      // The answer was not consumed into a failure: it continues through the
      // normal group-chat dispatch path and reaches the Agent.
      expect(streamProbe.messages.slice(before).some((text) => text.includes('/tmp/package'))).toBe(true);
      const mainFile = path.join(paths.userChatsDir(TEST_UID), `${TEST_CID}.jsonl`);
      const lines = fs.readFileSync(mainFile, 'utf-8').trim().split('\n')
        .filter(Boolean).map((line) => JSON.parse(line));
      expect(lines.some((row) => row.failure_code === 'runtime_admission_failed')).toBe(false);
    } finally {
      bus._setInteractiveFollowupStarterForTest(null);
    }
  });

  it('attributes an admitted-but-failed follow-up to the run that carried it', async () => {
    process.env.COGSEED_P3394_WAKE_GATE = '1';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
    const runs = await import('../../../../src/main/features/group_chat/run_store');
    const chats = await import('../../../../src/main/features/chats');
    const paths = await import('../../../../src/main/paths');
    const conv = await chats.createConversation(TEST_UID, { title: 'attribution' });
    const cid = conv.conversation_id;
    cidsToDrop.add(cid);
    await state.ensureAgentMember(TEST_UID, cid, AGENT_ID, AGENT_NAME);
    await state.setActiveRecipient(TEST_UID, cid, AGENT_ID);
    await runs.createRun({
      uid: TEST_UID,
      cid,
      runId: 'run-admission-attribution',
      submittedText: 'attribution',
      memberAgentIds: [],
      mentionAgentIds: [AGENT_ID],
      externalAgentIds: [],
    });
    await tasks.createCogSeedTask(TEST_UID, {
      requestId: 'req-runtime-attribution',
      task: 'Summarize the meeting.',
      conversationId: cid,
      agentId: AGENT_ID,
    });
    bus._setInteractiveFollowupStarterForTest(async () => { throw new Error('runtime admission refused'); });
    try {
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: 'user',
        forceTo: [AGENT_ID],
        runId: 'run-admission-attribution',
        text: `@${AGENT_NAME}\n- 待检查目录：/tmp/package`,
      });
      const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
      const lines = fs.readFileSync(mainFile, 'utf-8').trim().split('\n')
        .filter(Boolean).map((line) => JSON.parse(line));
      const failure = lines.find((row) => row.failure_code === 'runtime_admission_failed');
      // Regression: the failure projection dropped the run id, so Run Center
      // reported `no_terminal` (missing contribution) instead of the cause.
      expect(failure?.run_id).toBe('run-admission-attribution');
    } finally {
      bus._setInteractiveFollowupStarterForTest(null);
    }
  });

  it('P3394 Wake Gate blocks an unapproved plan-step dispatch', async () => {
    process.env.COGSEED_P3394_WAKE_GATE = '1';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const wake = await import('../../../../src/main/features/p3394/wake-service');
    const cid = 'cid-p3394-plan-step';

    const msg = await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'commander',
      text: '执行计划中的实现步骤',
      forceTo: [AGENT_ID],
      dispatch: true,
    });

    expect(msg.to).toEqual(['user']);
    const members = await state.readMembers(TEST_UID, cid);
    expect(members.actors.some((actor) => actor.id === AGENT_ID)).toBe(false);
    expect(await wake.listWakeRequests(TEST_UID, cid)).toEqual([expect.objectContaining({
      source: 'plan_step',
      agent_id: AGENT_ID,
      status: 'pending',
    })]);
  });

  it('user → @<name> resolves to agent_id and auto-adds the agent to the roster', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const msg = await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: `@${AGENT_NAME} 我想要开发一个软件`,
    });
    expect(msg.to).toEqual([AGENT_ID]);

    // Auto-add: agent now appears in the roster
    const m = await state.readMembers(TEST_UID, TEST_CID);
    expect(m.actors.find((a) => a.id === AGENT_ID)).toBeTruthy();
    expect(m.actors.find((a) => a.id === AGENT_ID)?.name).toBe(AGENT_NAME);
  });

  it('passes the explicit 100-round tool budget into a named agent run', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: `@${AGENT_NAME} 执行一个长程任务`,
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    const callIndex = streamProbe.messages.findIndex((message) => message.includes('执行一个长程任务'));
    expect(callIndex).toBeGreaterThanOrEqual(0);
    expect(streamProbe.maxToolLoops[callIndex]).toBe(100);
  });

  it('attaches a <group-context-summary> digest when the user switches to an agent after a conversation with other participants', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    // Phase 1: the user has a conversation with the commander first. This
    // thread is invisible to the agent (its visibility slice only contains
    // messages where it was from/to/mentioned), so switching to it afterwards
    // would otherwise start the worker blind.
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: '先和指挥官讨论一下需求A的背景',
    });
    await waitForQuiescent(TEST_UID, TEST_CID);
    expect(streamProbe.messages.some((m) => m.includes('先和指挥官讨论一下需求A的背景'))).toBe(true);

    // Phase 2: the user switches to the agent (composer chip / @mention).
    // The first message to the freshly-targeted agent must carry a digest of
    // the missed user↔commander conversation, not just the single message.
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: '@' + AGENT_NAME + ' 现在开始实现需求A',
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    const agentCall = streamProbe.messages.find((m) => m.includes('现在开始实现需求A'));
    expect(agentCall).toBeTruthy();
    expect(agentCall).toContain('<group-context-summary>');
    expect(agentCall).toContain('先和指挥官讨论一下需求A的背景');
    // The digest is context, never the full transcript — the current trigger
    // message is not re-injected as 'missed' (it lives after </group-context-summary>).
    const digestOnly = agentCall!.split('</group-context-summary>')[0] ?? '';
    expect(digestOnly).toContain('<group-context-summary>');
    expect(digestOnly).not.toContain('现在开始实现需求A');
  });

  it('keeps direct gateway commands free of reply instructions', async () => {
    const paths = await import('../../../../src/main/paths');
    const file = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(file, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(file, JSON.stringify(spec));
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-gateway-command';
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: `@${AGENT_NAME} /status` });
    await waitForQuiescent(TEST_UID, cid);
    expect(gatewayTurnMock.calls).toHaveLength(1);
    expect(gatewayTurnMock.calls[0].prompt).toContain('/status');
    expect(gatewayTurnMock.calls[0].prompt).not.toContain('## Ordinary reply structure');
  });

  it('keeps the routing envelope but withholds the host digest from a commander-dispatched external gateway turn', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-gw-dispatch-digest';
    const gwAgentId = 'a-gw-dispatch';
    const gwAgentName = '外接工匠';
    // Gateway-typed agent fixture (legacy `cli` runtime reads back as
    // p3394-gateway per the channel unification), same as
    // cli-prompt-project.test.ts.
    const dir = paths.agentDir(TEST_UID, gwAgentId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
      agent_id: gwAgentId,
      name: gwAgentName,
      description: '外部网关智能体',
      created_at: 't', updated_at: 't',
      runtime: { kind: 'cli', cli: 'hermes' },
    }));

    // Phase 1: bring the external agent into the roster with a direct @, so
    // the later commander dispatch has a valid member to route to.
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${gwAgentName} 你好，先加入会话`,
    });
    await waitForQuiescent(TEST_UID, cid);

    // Phase 2: the user discusses background with the commander — invisible
    // to the external agent's visibility slice. Route explicitly to the
    // commander, otherwise the conversation sticks to the last @target.
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: '先和指挥官讨论网关上下文注入的背景细节',
      forceTo: ['commander'],
    });
    await waitForQuiescent(TEST_UID, cid);

    // Phase 3: commander dispatches a task to the external agent. G-26: this
    // turn must keep the routing envelope (previously dispatches carried no
    // sender). The missed-context digest is host-side augmentation of the full
    // main transcript, so it must NOT cross the external boundary — the private
    // user↔commander background above stays host-only (round-3 privacy review).
    // T1: quotes on the message ride along as structured references.
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'commander',
      text: '执行网关上下文注入的验证任务', forceTo: [gwAgentId], dispatch: true,
      references: [{ source_cid: TEST_CID, source_msg_id: 'm-ref-1' }],
    });
    await waitForQuiescent(TEST_UID, cid);

    const call = gatewayTurnMock.calls[gatewayTurnMock.calls.length - 1];
    expect(call).toBeTruthy();
    expect(String(call.prompt)).not.toContain('<group-context-summary>');
    expect(String(call.prompt)).not.toContain('先和指挥官讨论网关上下文注入的背景细节');
    expect(String(call.prompt)).toContain('<msg from="commander"');
    expect(String(call.prompt)).toContain('执行网关上下文注入的验证任务');
    expect(String(call.prompt)).not.toContain('## Ordinary reply structure');
    // T1 引用信封化仅对内部收件人生效：references 携带被引用消息的正文与
    // 发言者，属于跨成员上下文，外部网关边界必须剥离（Task 8 外部投影白名单）。
    // 内部透传由 "persists structured references and injects them as inert model
    // context" 覆盖，外部剥离由 bus-integration 的多条恢复/初始用例覆盖。
    expect(call.references).toBeUndefined();
  });

  it('feeds the missed-conversation digest to the floor agent after a /agent-style switch (no re-@)', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    // Phase 1: user ↔ commander thread, invisible to the agent's visibility
    // slice — identical setup to the @mention variant above.
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: '先和指挥官敲定需求B的技术方案',
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    // Phase 2: simulate exactly what the messaging /agent command handler
    // does (continuity_commands.handleAgent): roster the agent, then hand the
    // conversation floor to it — no @mention involved.
    await state.addMember(TEST_UID, TEST_CID, { kind: 'agent', id: AGENT_ID, name: AGENT_NAME });
    await state.setActiveRecipient(TEST_UID, TEST_CID, AGENT_ID);

    // Phase 3: the next plain user message routes to the floor agent and its
    // first turn must carry the digest of the conversation it missed — this
    // is what lets a channel user keep going after switching executors.
    const msg = await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: '继续实现需求B的下一步',
    });
    expect(msg.to).toEqual([AGENT_ID]);
    await waitForQuiescent(TEST_UID, TEST_CID);

    const agentCall = streamProbe.messages.find((m) => m.includes('继续实现需求B的下一步'));
    expect(agentCall).toBeTruthy();
    expect(agentCall).toContain('<group-context-summary>');
    expect(agentCall).toContain('先和指挥官敲定需求B的技术方案');
  });

  it('strips agent result markers and records model failures separately from errors', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: `@${AGENT_NAME} AGENT_RESULT_FAILURE_TEST`,
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${TEST_CID}.jsonl`);
    const lines = fs.readFileSync(mainFile, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
    const reply = lines.find((line) => line.from === AGENT_ID);
    expect(reply?.text).toBe('没有完成交付。');
    expect(reply?.text).not.toContain('agent-result');

    const stats = JSON.parse(fs.readFileSync(paths.agentRuntimeStatsFile(TEST_UID, AGENT_ID), 'utf-8'));
    expect(stats.attempts).toBe(1);
    expect(stats.successes).toBe(0);
    expect(stats.deliveries).toBe(0);
    expect(stats.failures).toBe(1);
    expect(stats.errors).toBe(0);
  });

  it.each(['done', 'failed'])('does not wake Commander after a direct user Agent run ends: %s', async (outcome) => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const runStore = await import('../../../../src/main/features/group_chat/run_store');
    const run = await runStore.createRun({
      uid: TEST_UID, cid: TEST_CID,
      submittedText: 'direct user request',
      memberAgentIds: [AGENT_ID], mentionAgentIds: [AGENT_ID],
    });
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: `@${AGENT_NAME} ${outcome === 'failed' ? 'FORCED_AGENT_STREAM_THROW' : 'direct user request'}`,
      runId: run!.run_id,
    });
    await waitForQuiescent(TEST_UID, TEST_CID);
    const recorded = await runStore.readRun(TEST_UID, TEST_CID, run!.run_id);
    expect(recorded?.actors).toEqual(expect.arrayContaining([
      expect.objectContaining({ agent_id: AGENT_ID, terminal: outcome }),
    ]));
    expect(recorded?.actor_report_enqueued).not.toBe(true);
    expect(streamProbe.messages.some((message) => message.includes('汇总汇报'))).toBe(false);
    expect(streamProbe.messages).toHaveLength(1);
  });

  it('enqueues a commander degradation report when a dispatched agent stream throws', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const runStore = await import('../../../../src/main/features/group_chat/run_store');
    const cid = 'cid-forced-degradation-report';
    await state.addMember(TEST_UID, cid, { kind: 'agent', id: AGENT_ID, name: AGENT_NAME });
    const run = await runStore.createRun({
      uid: TEST_UID,
      cid,
      submittedText: 'force a dispatched agent failure',
      memberAgentIds: [AGENT_ID],
      mentionAgentIds: [AGENT_ID],
    });

    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'commander',
      text: 'FORCED_AGENT_STREAM_THROW',
      forceTo: [AGENT_ID],
      dispatch: true,
      runId: run!.run_id,
    });
    await waitForQuiescent(TEST_UID, cid);

    const agentRun = await runStore.readRun(TEST_UID, cid, run!.run_id);
    expect(agentRun?.actors).toEqual(expect.arrayContaining([
      expect.objectContaining({ agent_id: AGENT_ID, terminal: 'failed' }),
    ]));
    expect(agentRun?.actor_report_enqueued).toBe(true);
    expect(streamProbe.messages.some((message) => (
      message.includes(`@${AGENT_NAME}`) && message.includes('汇总汇报')
    ))).toBe(true);
  });

  it('records markerless agent completions as success when no runtime error occurs', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: `@${AGENT_NAME} 普通任务`,
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    const stats = JSON.parse(fs.readFileSync(paths.agentRuntimeStatsFile(TEST_UID, AGENT_ID), 'utf-8'));
    expect(stats.attempts).toBe(1);
    expect(stats.successes).toBe(1);
    expect(stats.deliveries).toBe(1);
    expect(stats.failures).toBe(0);
    expect(stats.errors).toBe(0);
  });

  it('exposes a stable active turn id from process event through final message', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const events: any[] = [];
    let resolveProgress: ((ev: any) => void) | null = null;
    const progressSeen = new Promise<any>((resolve) => { resolveProgress = resolve; });
    bus.subscribe(TEST_UID, TEST_CID, (ev) => {
      events.push(ev);
      if (ev.type === 'process' && ev.actor === 'commander' && ev.data?.type === 'progress') {
        resolveProgress?.(ev);
      }
    });

    try {
      const trigger = await bus.enqueue({
        uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
        text: 'ACTIVE_TURN_TEST',
        dispatchTurnId: 'turn-a2a-in-contract',
      });
      const processEv = await Promise.race([
        progressSeen,
        new Promise((_, reject) => setTimeout(() => reject(new Error('progress event timeout')), 1000)),
      ]) as any;

      expect(processEv.turn_id).toBe('turn-a2a-in-contract');
      const running = bus.runtimeSnapshot(TEST_UID, TEST_CID);
      expect(running.activeTurns).toHaveLength(1);
      expect(running.activeTurns[0]).toMatchObject({
        actor: 'commander',
        turn_id: processEv.turn_id,
        msg_id: trigger.id,
        started_at_ms: expect.any(Number),
      });
      expect(running.activeTurns[0].started_at_ms).toBeLessThanOrEqual(Date.now());
      expect(bus.runtimeSnapshot(TEST_UID, TEST_CID).activeTurns[0].started_at_ms)
        .toBe(running.activeTurns[0].started_at_ms);
      expect(running.inFlight).toContain('commander');

      streamGate.releaseActiveTurn?.();
      await waitForQuiescent(TEST_UID, TEST_CID);

      const finalEv = events.find((ev) => ev.type === 'message' && ev.turn_end && ev.msg?.from === 'commander');
      expect(finalEv?.turn_id).toBe(processEv.turn_id);
      expect(finalEv?.msg?.turn_id).toBe(processEv.turn_id);
      const paths = await import('../../../../src/main/paths');
      const persisted = fs.readFileSync(
        path.join(paths.userChatsDir(TEST_UID), `${TEST_CID}.jsonl`),
        'utf8',
      ).trim().split('\n').map((line) => JSON.parse(line));
      expect(persisted.find((row) => row.id === finalEv?.msg?.id)?.turn_id).toBe(processEv.turn_id);
      expect(bus.runtimeSnapshot(TEST_UID, TEST_CID).activeTurns).toEqual([]);
    } finally {
      streamGate.releaseActiveTurn?.();
      streamGate.releaseActiveTurn = null;
    }
  });

  // `@<agent_id>` → `@<name>` rewrite assertions live in
  // `bus-integration.test.ts` since they only matter for the persisted
  // form viewed end-to-end. Keep this file focused on bus's standalone
  // routing / persistence semantics.

  it('writes the message into both main jsonl and recipient visibility slice', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: `@${AGENT_NAME} 第一条任务`,
    });
    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${TEST_CID}.jsonl`);
    expect(fs.existsSync(mainFile)).toBe(true);
    const mainLine = fs.readFileSync(mainFile, 'utf-8').trim();
    const persisted = JSON.parse(mainLine);
    expect(persisted.to).toEqual([AGENT_ID]);

    const sliceFile = paths.groupChatVisibilityFile(TEST_UID, TEST_CID, AGENT_ID);
    expect(fs.existsSync(sliceFile)).toBe(true);
    const sliceLine = fs.readFileSync(sliceFile, 'utf-8').trim();
    expect(JSON.parse(sliceLine).id).toBe(persisted.id);
  });

  it('emits artifact_created as soon as create_artifact reports success', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const events: any[] = [];
    bus.subscribe(TEST_UID, TEST_CID, (ev) => events.push(ev));

    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user',
      text: 'ARTIFACT_EVENT_TEST',
    });
    await waitForQuiescent(TEST_UID, TEST_CID);

    const artifactIdx = events.findIndex((e) => e.type === 'artifact_created');
    const finalIdx = events.findIndex((e) =>
      e.type === 'message' && e.turn_end === true && e.msg?.from === 'commander');
    expect(artifactIdx).toBeGreaterThanOrEqual(0);
    expect(finalIdx).toBeGreaterThan(artifactIdx);
    expect(events[artifactIdx]).toMatchObject({
      cid: TEST_CID,
      actor: 'commander',
      artifact: { id: 'art-live-1', title: 'Live App', agent_id: 'commander' },
    });
    expect(events[finalIdx].msg.artifacts).toEqual([
      { id: 'art-live-1', title: 'Live App', agent_id: 'commander' },
    ]);
  });

  it('filters stale produced paths before persisting the final message', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-produced-filter';
    const stalePath = path.join(tmpDir, 'workspace', 'projects', 'business_planning.md');
    const finalPath = path.join(tmpDir, 'workspace', 'projects', 'deck', 'sources', 'business_planning.md');
    fs.mkdirSync(path.dirname(finalPath), { recursive: true });
    fs.writeFileSync(finalPath, 'final source');

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `PRODUCED_FILTER_TEST:${Buffer.from(JSON.stringify({
        paths: [stalePath, finalPath],
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const commanderMsg = rows.find((row: any) => row.from === 'commander' && row.text === 'produced filter ok');
    expect(commanderMsg?.produced).toEqual([finalPath]);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(stalePath)).toBe(false);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(finalPath)).toBe(true);
  });

  it('persists only the terminal deliverable while retaining supporting-file ownership', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-produced-deliverable';
    const sourcePath = path.join(tmpDir, 'workspace', 'report.md');
    const previewPath = path.join(tmpDir, 'workspace', 'preview-cover.png');
    const finalPath = path.join(tmpDir, 'workspace', 'report.pdf');
    for (const [file, body] of [
      [sourcePath, '# source'],
      [previewPath, 'preview'],
      [finalPath, 'pdf'],
    ] as const) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
    }

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `PRODUCED_FILTER_TEST:${Buffer.from(JSON.stringify({
        paths: [sourcePath, previewPath, finalPath],
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const commanderMsg = rows.find((row: any) => row.from === 'commander' && row.text === 'produced filter ok');
    expect(commanderMsg?.produced).toEqual([finalPath]);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(sourcePath)).toBe(true);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(previewPath)).toBe(true);
    expect(bus._cidStateForTest(TEST_UID, cid)?.producedPaths.has(finalPath)).toBe(true);
  });

  it('runs generic produced-file hooks for source-like files', async () => {
    const hooks = await import('../../../../src/main/features/produced_output_hooks');
    const finalized: string[] = [];
    const unregister = hooks.registerProducedOutputHooks({
      finalizeFile: async (file) => { finalized.push(file); },
    });
    try {
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const sourcePath = path.join(tmpDir, 'workspace', 'repository', 'README.md');
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      fs.mkdirSync(path.join(path.dirname(sourcePath), '.git'));
      fs.writeFileSync(sourcePath, '# source');

      await bus.enqueue({
        uid: TEST_UID,
        cid: 'cid-source-provenance',
        fromActorId: 'user',
        text: `PRODUCED_FILTER_TEST:${Buffer.from(JSON.stringify({ paths: [sourcePath] })).toString('base64')}`,
      });
      await waitForQuiescent(TEST_UID, 'cid-source-provenance');
      expect(finalized).toEqual([sourcePath]);

      await bus.enqueue({
        uid: TEST_UID,
        cid: 'cid-explicit-source-deliverable',
        fromActorId: 'user',
        text: `PUBLISHED_OUTPUT_TEST:${Buffer.from(JSON.stringify({
          paths: [sourcePath],
          published: [sourcePath],
        })).toString('base64')}`,
      });
      await waitForQuiescent(TEST_UID, 'cid-explicit-source-deliverable');
      expect(finalized).toEqual([sourcePath, sourcePath]);
    } finally {
      unregister();
    }
  });

  it('keeps generic produced-file hooks independent from review-gate visibility', async () => {
    const hooks = await import('../../../../src/main/features/produced_output_hooks');
    const finalized: string[] = [];
    const unregister = hooks.registerProducedOutputHooks({
      finalizeFile: async (file) => { finalized.push(file); },
    });
    try {
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const paths = await import('../../../../src/main/paths');
      const cid = 'cid-open-gate-output';
      const htmlPath = path.join(tmpDir, 'workspace', 'project', 'composition', 'index.html');
      fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
      fs.writeFileSync(htmlPath, '<!doctype html><html><body>clean composition</body></html>');

      // Plan-interaction parsing is intentionally limited to interactive
      // agents. Make this fixture match SampleAgent's runtime contract.
      const agentPath = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
      const agent = JSON.parse(fs.readFileSync(agentPath, 'utf8'));
      fs.writeFileSync(agentPath, JSON.stringify({ ...agent, interactive: true }));

      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: 'user',
        text: `@${AGENT_NAME} PRODUCED_FILTER_TEST:${Buffer.from(JSON.stringify({
          paths: [htmlPath],
          planInteraction: 'open',
          withForm: true,
        })).toString('base64')}`,
      });
      await waitForQuiescent(TEST_UID, cid);

      const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
      const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      const agentMsg = rows.find((row: any) => row.from === AGENT_ID && row.text === 'produced filter ok');
      expect(agentMsg?.produced).toBeUndefined();
      expect(agentMsg?.form?.fields?.[0]?.id).toBe('decision');
      expect(finalized).toEqual([htmlPath]);
      expect(fs.readFileSync(htmlPath, 'utf8')).toContain('clean composition');
    } finally {
      unregister();
    }
  });

  it('shows explicitly published review outputs while running generic produced-file hooks', async () => {
    const hooks = await import('../../../../src/main/features/produced_output_hooks');
    const finalized: string[] = [];
    const unregister = hooks.registerProducedOutputHooks({
      finalizeFile: async (file) => { finalized.push(file); },
    });
    try {
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const paths = await import('../../../../src/main/paths');
      const cid = 'cid-open-gate-review-output';
      const contactSheetPath = path.join(tmpDir, 'workspace', 'project', 'composition', 'preview', 'contact-sheet.svg');
      fs.mkdirSync(path.dirname(contactSheetPath), { recursive: true });
      fs.writeFileSync(contactSheetPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');

      const agentPath = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
      const agent = JSON.parse(fs.readFileSync(agentPath, 'utf8'));
      fs.writeFileSync(agentPath, JSON.stringify({ ...agent, interactive: true }));

      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: 'user',
        text: `@${AGENT_NAME} PUBLISHED_OUTPUT_TEST:${Buffer.from(JSON.stringify({
          paths: [contactSheetPath],
          published: [contactSheetPath],
          planInteraction: 'open',
          withForm: true,
        })).toString('base64')}`,
      });
      await waitForQuiescent(TEST_UID, cid);

      const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
      const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      const agentMsg = rows.find((row: any) => row.from === AGENT_ID && row.text === 'published output ok');
      expect(agentMsg?.produced).toEqual([contactSheetPath]);
      expect(agentMsg?.form?.fields?.[0]?.id).toBe('decision');
      expect(finalized).toEqual([contactSheetPath]);
    } finally {
      unregister();
    }
  });

  it('shows and finalizes explicitly published draft videos at Gate D', async () => {
    const hooks = await import('../../../../src/main/features/produced_output_hooks');
    const finalized: string[] = [];
    const unregister = hooks.registerProducedOutputHooks({
      finalizeFile: async (file) => { finalized.push(file); },
    });
    try {
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const paths = await import('../../../../src/main/paths');
      const cid = 'cid-open-gate-draft-video';
      const draftPath = path.join(tmpDir, 'workspace', 'project', 'render', 'draft.webm');
      fs.mkdirSync(path.dirname(draftPath), { recursive: true });
      fs.writeFileSync(draftPath, 'draft video bytes');

      const agentPath = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
      const agent = JSON.parse(fs.readFileSync(agentPath, 'utf8'));
      fs.writeFileSync(agentPath, JSON.stringify({ ...agent, interactive: true }));

      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: 'user',
        text: `@${AGENT_NAME} PUBLISHED_OUTPUT_TEST:${Buffer.from(JSON.stringify({
          paths: [draftPath],
          published: [draftPath],
          planInteraction: 'open',
          withForm: true,
        })).toString('base64')}`,
      });
      await waitForQuiescent(TEST_UID, cid);

      const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
      const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      const agentMsg = rows.find((row: any) => row.from === AGENT_ID && row.text === 'published output ok');
      expect(agentMsg?.produced).toEqual([draftPath]);
      expect(agentMsg?.form?.fields?.[0]?.id).toBe('decision');
      expect(finalized).toEqual([draftPath]);
    } finally {
      unregister();
    }
  });

  it('finalizes explicitly published exported videos on terminal delivery', async () => {
    const hooks = await import('../../../../src/main/features/produced_output_hooks');
    const finalized: string[] = [];
    const unregister = hooks.registerProducedOutputHooks({
      finalizeFile: async (file) => { finalized.push(file); },
    });
    try {
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const paths = await import('../../../../src/main/paths');
      const cid = 'cid-export-video-final';
      const finalPath = path.join(tmpDir, 'workspace', 'project', 'render', 'final.mp4');
      fs.mkdirSync(path.dirname(finalPath), { recursive: true });
      fs.writeFileSync(finalPath, 'final video bytes');

      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: 'user',
        text: `PUBLISHED_OUTPUT_TEST:${Buffer.from(JSON.stringify({
          paths: [finalPath],
          published: [finalPath],
        })).toString('base64')}`,
      });
      await waitForQuiescent(TEST_UID, cid);

      const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
      const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      const commanderMsg = rows.find((row: any) => row.from === 'commander' && row.text === 'published output ok');
      expect(commanderMsg?.produced).toEqual([finalPath]);
      expect(finalized).toEqual([finalPath]);
    } finally {
      unregister();
    }
  });

  it('prefers an explicit current-turn publication over extension ranking', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-published-output';
    const sourcePath = path.join(tmpDir, 'workspace', 'editable-source.md');
    const finalPath = path.join(tmpDir, 'workspace', 'export.pdf');
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    fs.writeFileSync(sourcePath, '# source');
    fs.writeFileSync(finalPath, 'pdf');

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `PUBLISHED_OUTPUT_TEST:${Buffer.from(JSON.stringify({
        paths: [sourcePath, finalPath],
        published: [sourcePath],
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const commanderMsg = rows.find((row: any) => row.from === 'commander' && row.text === 'published output ok');
    expect(commanderMsg?.produced).toEqual([sourcePath]);
  });

  it('allows an explicit empty publication to suppress ambiguous working files', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-published-output-empty';
    const scriptPath = path.join(tmpDir, 'workspace', 'script.md');
    const shotlistPath = path.join(tmpDir, 'workspace', 'shotlist.json');
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.writeFileSync(scriptPath, '# script');
    fs.writeFileSync(shotlistPath, '{}');

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `PUBLISHED_OUTPUT_TEST:${Buffer.from(JSON.stringify({
        paths: [scriptPath, shotlistPath],
        published: [],
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const commanderMsg = rows.find((row: any) => row.from === 'commander' && row.text === 'published output ok');
    expect(commanderMsg?.produced).toBeUndefined();
    expect(fs.existsSync(scriptPath)).toBe(true);
    expect(fs.existsSync(shotlistPath)).toBe(true);
  });

  it('approving a collaboration Gate automatically resumes the commander', async () => {
    const collaboration = await import('../../../../src/main/features/group_chat/collaboration');
    const groupChat = await import('../../../../src/main/features/group_chat');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-collaboration-gate-auto-resume';
    const { run } = await collaboration.createWorkflowRun(TEST_UID, cid, {
      objective: 'Auto resume after gate approval',
      kind: 'review',
      created_by: 'commander',
    });
    const step = await collaboration.startWorkflowStep(TEST_UID, cid, run.id, {
      title: 'Manual review',
      actor_id: 'reviewer',
      type: 'gate',
    });
    const gate = await collaboration.recordGateResult(TEST_UID, cid, run.id, step.id, {
      name: 'manual_review',
      status: 'needs_review',
      reason: 'Wait for approval.',
      checks: [{ name: 'manual_review_required', status: 'needs_review' }],
    });

    const result = await groupChat.reviewCollaborationGate(TEST_UID, cid, gate.id, {
      decision: 'approve',
      reviewed_by: 'user',
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(result.ok).toBe(true);
    expect(bus.isQuiescent(TEST_UID, cid)).toBe(true);
    expect(streamProbe.messages.some((message) => message.includes('<collaboration-gate-resume>'))).toBe(true);
    expect(streamProbe.messages.some((message) => message.includes('Gate approved: manual_review'))).toBe(true);
  });

  it('collaboration Gate blocks commander dispatch_to before a named Agent starts', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const collaboration = await import('../../../../src/main/features/group_chat/collaboration');
    const cid = 'cid-collaboration-dispatch-gate';
    const processPath = path.join(tmpDir, 'workspace', 'collaboration-blocked-output.json');
    const { run } = await collaboration.createWorkflowRun(TEST_UID, cid, {
      objective: 'Blocked dispatch guard',
      kind: 'review',
      created_by: 'commander',
    });
    const step = await collaboration.startWorkflowStep(TEST_UID, cid, run.id, {
      title: 'Manual review',
      actor_id: 'reviewer',
      type: 'gate',
    });
    await collaboration.recordGateResult(TEST_UID, cid, run.id, step.id, {
      name: 'manual_review',
      status: 'needs_review',
      reason: 'Wait for approval.',
      checks: [{ name: 'manual_review_required', status: 'needs_review' }],
    });

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `NESTED_OUTPUT_VISIBILITY_TEST:${Buffer.from(JSON.stringify({
        tool: 'dispatch_to',
        path: processPath,
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const members = await state.readMembers(TEST_UID, cid);
    expect(members.actors.some((actor) => actor.id === AGENT_ID)).toBe(false);
    expect(fs.existsSync(processPath)).toBe(false);
    expect(streamProbe.dispatchResults.some((result) => result.includes('Workflow is blocked by collaboration gate'))).toBe(true);
  });

  it('P3394 Wake Gate blocks commander dispatch_to before a named Agent starts', async () => {
    process.env.COGSEED_P3394_WAKE_GATE = '1';
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const wake = await import('../../../../src/main/features/p3394/wake-service');
    const cid = 'cid-p3394-nested-gate';
    const processPath = path.join(tmpDir, 'workspace', 'blocked-output.json');

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `NESTED_OUTPUT_VISIBILITY_TEST:${Buffer.from(JSON.stringify({
        tool: 'dispatch_to',
        path: processPath,
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const members = await state.readMembers(TEST_UID, cid);
    expect(members.actors.some((actor) => actor.id === AGENT_ID)).toBe(false);
    expect(fs.existsSync(processPath)).toBe(false);
    expect(streamProbe.dispatchResults.some((result) => result.includes('wake approval'))).toBe(true);
    expect(await wake.listWakeRequests(TEST_UID, cid)).toEqual([expect.objectContaining({
      source: 'dispatch_to',
      agent_id: AGENT_ID,
      status: 'pending',
    })]);
  });

  it('hides process-dispatch files while keeping their paths in the commander handback', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-process-output-hidden';
    const processPath = path.join(tmpDir, 'workspace', 'shotlist.json');
    fs.mkdirSync(path.dirname(processPath), { recursive: true });
    fs.writeFileSync(processPath, '{}');

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `NESTED_OUTPUT_VISIBILITY_TEST:${Buffer.from(JSON.stringify({
        tool: 'dispatch_to',
        path: processPath,
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const agentMsg = rows.find((row: any) => row.from === AGENT_ID && row.text === 'produced filter ok');
    expect(agentMsg?.produced).toBeUndefined();
    expect(streamProbe.dispatchResults.some((result) => result.includes(processPath))).toBe(true);
    expect(fs.existsSync(processPath)).toBe(true);
  });

  it('keeps hand-off files visible because the agent bubble is the final delivery', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-final-output-visible';
    const finalPath = path.join(tmpDir, 'workspace', 'final.pdf');
    fs.mkdirSync(path.dirname(finalPath), { recursive: true });
    fs.writeFileSync(finalPath, 'pdf');

    await bus.enqueue({
      uid: TEST_UID,
      cid,
      fromActorId: 'user',
      text: `NESTED_OUTPUT_VISIBILITY_TEST:${Buffer.from(JSON.stringify({
        tool: 'hand_off_to',
        path: finalPath,
      })).toString('base64')}`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const agentMsg = rows.find((row: any) => row.from === AGENT_ID && row.text === 'produced filter ok');
    expect(agentMsg?.produced).toEqual([finalPath]);
  });

  // `isQuiescent` reflects the in-memory queue/running state — exercised
  // implicitly by every bus-integration `waitForQuiescent` call. A
  // standalone tautological test (newly-empty bus is quiescent) wasn't
  // catching anything, so it was dropped.

  it('dropConv terminates the worker so it doesn\'t leak after conv delete', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    bus.subscribe(TEST_UID, TEST_CID, () => {});
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user', text: 'hello',
    });
    const stateBefore = bus._cidStateForTest(TEST_UID, TEST_CID);
    expect(stateBefore).toBeTruthy();

    await bus.dropConv(TEST_UID, TEST_CID);
    const stateAfter = bus._cidStateForTest(TEST_UID, TEST_CID);
    expect(stateAfter).toBeNull();
    // Worker.terminated flag was set; the loop's `while (!w.terminated)`
    // now exits at the next wake. We can't observe the loop exit
    // directly, but isQuiescent reports true (since cid state is gone).
    expect(bus.isQuiescent(TEST_UID, TEST_CID)).toBe(true);
  });

  it('dropConv rejects late enqueue admission while an active worker unwinds', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID,
      cid: TEST_CID,
      fromActorId: 'user',
      text: 'ACTIVE_TURN_TEST',
    });
    const deadline = Date.now() + 2_000;
    while (!streamGate.releaseActiveTurn && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(streamGate.releaseActiveTurn).toBeTypeOf('function');

    const dropping = bus.dropConv(TEST_UID, TEST_CID);
    await expect(bus.enqueue({
      uid: TEST_UID,
      cid: TEST_CID,
      fromActorId: 'user',
      text: 'must not resurrect deleted runtime',
    })).rejects.toMatchObject({ code: 'E_CONVERSATION_TERMINATING' });

    streamGate.releaseActiveTurn?.();
    await dropping;
    expect(bus._cidStateForTest(TEST_UID, TEST_CID)).toBeNull();
  });

  it('dropConv drains an enqueue already admitted before terminating workers', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    let enterGate!: () => void;
    let releaseGate!: () => void;
    const entered = new Promise<void>((resolve) => { enterGate = resolve; });
    const released = new Promise<void>((resolve) => { releaseGate = resolve; });
    bus._setEnqueueAdmissionGateForTest(async () => {
      enterGate();
      await released;
    });

    try {
      const enqueuing = bus.enqueue({
        uid: TEST_UID,
        cid: TEST_CID,
        fromActorId: 'user',
        text: 'admitted before deletion',
      });
      await entered;
      let dropResolved = false;
      const dropping = bus.dropConv(TEST_UID, TEST_CID).then(() => { dropResolved = true; });
      await Promise.resolve();
      expect(dropResolved).toBe(false);

      releaseGate();
      await enqueuing;
      await dropping;
      expect(bus._cidStateForTest(TEST_UID, TEST_CID)).toBeNull();
    } finally {
      bus._setEnqueueAdmissionGateForTest(null);
      releaseGate?.();
    }
  });

  it('initialises a coding CLI conversation cwd from the agent project-dir setting without replaying on first dispatch', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const projectDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(projectDir);
    const agents = await import('../../../../src/main/features/agents');
    await agents.setAgentCliProjectDir(TEST_UID, AGENT_ID, projectDir);

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const binding = await import('../../../../src/main/features/cognition/execution-result-content');
    const bind = vi.spyOn(binding, 'bindExecutionResultMessage');
    const cid = 'cid-coding-dir';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} 看一下这个项目`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(gatewayTurnMock.calls).toHaveLength(1);
    const cliBindings = bind.mock.calls.filter(([, , conversation, message]) =>
      conversation === cid && message.from === AGENT_ID);
    bind.mockRestore();
    expect(cliBindings).toHaveLength(0);
    expect(gatewayTurnMock.calls[0].workingDir).toBe(projectDir);
    expect(gatewayTurnMock.calls[0].prompt).toContain('看一下这个项目');
    expect(gatewayTurnMock.calls[0].prompt.split('## Ordinary reply structure')).toHaveLength(2);
    expect(gatewayTurnMock.calls[0].prompt).not.toContain('## Conversation so far');
    const st = await state.readState(TEST_UID, cid);
    expect(st.coding_project_dir).toBe(projectDir);
    expect(st.coding_project_dir_explicit).toBe(true);
  });

  it('routes a space conversation CLI cwd into the space workspace dir (spaces/<空间名>/workspace/<slug>)', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'workbuddy' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const userWorkspace = await import('../../../../src/main/features/user_workspace');
    const wsDir = userWorkspace.getWorkspacePath(TEST_UID);
    const spaces = await import('../../../../src/main/features/spaces');
    const chats = await import('../../../../src/main/features/chats');
    const convWs = await import('../../../../src/main/features/group_chat/conv_workspace');
    const created = await spaces.createSpace(TEST_UID, { name: '空间任务' });
    if (!created.ok) throw new Error('create space failed');
    const sid = created.space.space_id;
    const conv = await chats.createConversation(TEST_UID, { title: '空间任务', spaceId: sid });

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    await bus.enqueue({
      uid: TEST_UID, cid: conv.conversation_id, fromActorId: 'user',
      text: `@${AGENT_NAME} 看一下这个项目`,
    });
    await waitForQuiescent(TEST_UID, conv.conversation_id);

    const expected = await convWs.getConversationWorkspacePath(TEST_UID, conv.conversation_id);
    // 目录名跟随空间名（'空间任务'），不再以 sid 命名
    expect(expected).toContain(path.join('cloud', 'spaces', '空间任务', 'workspace'));
    expect(gatewayTurnMock.calls).toHaveLength(1);
    expect(gatewayTurnMock.calls[0].workingDir).toBe(expected);
    expect(gatewayTurnMock.calls[0].workingDir).not.toBe(wsDir);
    const st = await state.readState(TEST_UID, conv.conversation_id);
    expect(st.coding_project_dir).toBe(expected);
  });

  it('materialises the space workspace dir before CLI dispatch (chat-only space conv must not spawn ENOENT)', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'workbuddy' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const spaces = await import('../../../../src/main/features/spaces');
    const chats = await import('../../../../src/main/features/chats');
    const convWs = await import('../../../../src/main/features/group_chat/conv_workspace');
    const created = await spaces.createSpace(TEST_UID, { name: '纯对话空间' });
    if (!created.ok) throw new Error('create space failed');
    const conv = await chats.createConversation(TEST_UID, { title: '纯对话任务', spaceId: created.space.space_id });

    // 派发前空间工作区目录不存在（conv_workspace 惰性 mkdir：只对话不产出的会话零足迹）
    const expected = await convWs.getConversationWorkspacePath(TEST_UID, conv.conversation_id);
    expect(fs.existsSync(expected)).toBe(false);

    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID, cid: conv.conversation_id, fromActorId: 'user',
      text: `@${AGENT_NAME} 看一下这个项目`,
    });
    await waitForQuiescent(TEST_UID, conv.conversation_id);

    // CLI 派发后目录必须已创建——否则 child_process.spawn 因 cwd 缺失抛 ENOENT
    expect(gatewayTurnMock.calls).toHaveLength(1);
    expect(gatewayTurnMock.calls[0].workingDir).toBe(expected);
    expect(fs.statSync(expected).isDirectory()).toBe(true);
  });

  it('re-points a stale non-explicit coding_project_dir (userWorkSpace root) to the space workspace dir', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'workbuddy' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const userWorkspace = await import('../../../../src/main/features/user_workspace');
    const wsDir = userWorkspace.getWorkspacePath(TEST_UID);
    const spaces = await import('../../../../src/main/features/spaces');
    const chats = await import('../../../../src/main/features/chats');
    const convWs = await import('../../../../src/main/features/group_chat/conv_workspace');
    const created = await spaces.createSpace(TEST_UID, { name: '存量修复空间' });
    if (!created.ok) throw new Error('create space failed');
    const sid = created.space.space_id;
    const conv = await chats.createConversation(TEST_UID, { title: '存量任务', spaceId: sid });

    // 先冻结 workspace_dir slug（与真实流程一致），再模拟旧版固化：
    // coding_project_dir = 根工作区（非显式）
    const expected = await convWs.getConversationWorkspacePath(TEST_UID, conv.conversation_id);
    const stateFile = path.join(paths.userChatsDir(TEST_UID), conv.conversation_id, 'state.json');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({
      version: 1,
      status: 'idle',
      workspace_dir: path.basename(expected),
      coding_project_dir: wsDir,
    }));

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    await bus.enqueue({
      uid: TEST_UID, cid: conv.conversation_id, fromActorId: 'user',
      text: `@${AGENT_NAME} 看一下这个项目`,
    });
    await waitForQuiescent(TEST_UID, conv.conversation_id);

    expect(gatewayTurnMock.calls).toHaveLength(1);
    expect(gatewayTurnMock.calls[0].workingDir).toBe(expected);
    const st = await state.readState(TEST_UID, conv.conversation_id);
    expect(st.coding_project_dir).toBe(expected);
    expect(st.coding_project_dir_explicit).not.toBe(true);
  });

  it('shows localized external-agent failure copy without raw backend diagnostics', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'openclaw' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    gatewayTurnMock.nextResult = {
      text: '',
      produced: [],
      error: 'openclaw exited with code 17 at /Users/user/private-project',
    };

    const i18n = await import('../../../../src/main/i18n');
    i18n.setCurrentLang('en');
    i18n.setCurrentUiLang('en');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-cli-failure-copy';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} run the task`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const failure = rows.find((row: any) => row.from === AGENT_ID && row.failure_kind === 'runtime');
    expect(failure?.failure_code).toBe('cli_failed');
    expect(failure?.text).toContain('Agent run failed');
    expect(failure?.text).toContain('Confirm that its CLI is signed in and working');
    expect(failure?.text).not.toContain('openclaw exited');
    expect(failure?.text).not.toContain('/Users/alice');
  });

  it('records P3394 protocol metadata on named agent turns', async () => {
    const paths = await import('../../../../src/main/paths');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-p3394-protocol-event';

    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} PROTOCOL_EVENT_TEST`,
    });
    await waitForQuiescent(TEST_UID, cid);

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const agentMessage = rows.find((row: any) => row.from === AGENT_ID && row.text === 'protocol event recorded');
    const protocolEvent = agentMessage?.process?.find((item: any) => item.event?.stream === 'p3394');

    expect(protocolEvent?.event.data).toMatchObject({
      phase: 'normalized',
      ok: true,
      agent_id: AGENT_ID,
      role: 'cogseed_core',
      relationship: 'owner',
      speech_act: 'request',
      message_type: 'agent.handle_message.request',
      correlation_id: cid,
      canonical_session_id: cid,
    });
  });

  it('stops an in-process Agent turn when P3394 rejects admission', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const paths = await import('../../../../src/main/paths');
    const cid = 'cid-p3394-block-model';
    bus._setP3394ControllerForTest({
      async admitMessage(input: any) {
        return {
          ok: false,
          error: {
            correlation_id: input.conversationId,
            canonical_session_id: input.sessionId,
            body: { reason_code: 'replay_detected', detail: 'duplicate epoch' },
          },
        } as any;
      },
    } as any);

    try {
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: 'user',
        text: `@${AGENT_NAME} P3394_BLOCK_MODEL_TEST`,
      });
      await waitForQuiescent(TEST_UID, cid);

      expect(streamProbe.messages.some((message) => message.includes('P3394_BLOCK_MODEL_TEST'))).toBe(false);
      const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
        .trim().split('\n').map((line) => JSON.parse(line));
      expect(rows).toContainEqual(expect.objectContaining({
        from: AGENT_ID,
        failure_kind: 'validation',
        failure_code: 'p3394_replay_detected',
        turn_id: expect.any(String),
      }));
    } finally {
      bus._setP3394ControllerForTest(null);
    }
  });

  it('does not start Codex when P3394 rejects admission', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));
    const projectDir = path.join(tmpDir, 'p3394-codex-project');
    fs.mkdirSync(projectDir);
    const agents = await import('../../../../src/main/features/agents');
    await agents.setAgentCliProjectDir(TEST_UID, AGENT_ID, projectDir);

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-p3394-block-codex';
    bus._setP3394ControllerForTest({
      async admitMessage(input: any) {
        return {
          ok: false,
          error: {
            correlation_id: input.conversationId,
            canonical_session_id: input.sessionId,
            body: { reason_code: 'context_scope_violation', detail: 'wrong context' },
          },
        } as any;
      },
    } as any);

    try {
      await bus.enqueue({
        uid: TEST_UID,
        cid,
        fromActorId: 'user',
        text: `@${AGENT_NAME} P3394_BLOCK_CODEX_TEST`,
      });
      await waitForQuiescent(TEST_UID, cid);

      expect(gatewayTurnMock.calls).toHaveLength(0);
      const rows = fs.readFileSync(path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`), 'utf8')
        .trim().split('\n').map((line) => JSON.parse(line));
      expect(rows).toContainEqual(expect.objectContaining({
        from: AGENT_ID,
        failure_kind: 'validation',
        failure_code: 'p3394_context_scope_violation',
      }));
    } finally {
      bus._setP3394ControllerForTest(null);
    }
  });

  it('asks for a project directory instead of silently falling back when a custom coding cwd vanished', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    spec.inputs = [{ id: 'project_dir', type: 'directory', label: 'Project directory', required: true, default: '' }];
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const projectDir = path.join(tmpDir, 'repo-removed');
    fs.mkdirSync(projectDir);
    const agents = await import('../../../../src/main/features/agents');
    await agents.setAgentCliProjectDir(TEST_UID, AGENT_ID, projectDir);
    fs.rmSync(projectDir, { recursive: true, force: true });

    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const cid = 'cid-coding-dir-missing';
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} 修一下这个项目`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(gatewayTurnMock.calls).toHaveLength(0);
    const st = await state.readState(TEST_UID, cid);
    expect(st.coding_project_dir).toBeUndefined();

    const mainFile = path.join(paths.userChatsDir(TEST_UID), `${cid}.jsonl`);
    const rows = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const formMsg = rows.find((row: any) => row?.form?.agent_id === AGENT_ID);
    expect(formMsg?.form?.fields?.map((f: any) => f.id)).toEqual(['project_dir']);

    const chat = await import('../../../../src/main/features/group_chat');
    const submit = (dir: string) => chat.markFormSubmittedAndDispatch({
      userId: TEST_UID, cid, msgId: formMsg.id, formId: formMsg.form.form_id, values: { project_dir: dir },
    });
    // An invalid choice must leave the form actionable. A valid choice must
    // persist through runtime normalization and reach the next gateway turn.
    expect((await submit(projectDir)).ok).toBe(false);
    expect((await submit(path.parse(projectDir).root)).ok).toBe(false);
    expect((await state.readState(TEST_UID, cid)).coding_project_dir).toBeUndefined();
    const replacement = fs.realpathSync(fs.mkdtempSync(path.join(tmpDir, 'replacement-')));
    const accepted = await submit(replacement);
    expect(accepted.ok, accepted.error).toBe(true);
    expect(await state.readState(TEST_UID, cid)).toMatchObject({
      coding_project_dir: replacement, coding_project_dir_explicit: true,
    });
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user',
      text: accepted.submission!.text, forceTo: [AGENT_ID] });
    await waitForQuiescent(TEST_UID, cid);
    expect(gatewayTurnMock.calls).toHaveLength(1);
    expect(gatewayTurnMock.calls[0].workingDir).toBe(replacement);

    fs.rmdirSync(replacement);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user',
      text: '继续处理', forceTo: [AGENT_ID] });
    await waitForQuiescent(TEST_UID, cid);
    expect(fs.existsSync(replacement)).toBe(false);
    expect(gatewayTurnMock.calls).toHaveLength(1);
    const renewed = fs.readFileSync(mainFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(renewed.filter(row => row.form?.agent_id === AGENT_ID && !row.form.submitted)).toHaveLength(1);
  });

  it('does not replay prior visible history when a CLI session resumes', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const cid = 'cid-coding-resume';
    const visibility = await import('../../../../src/main/features/group_chat/visibility');
    await visibility.appendVisible(TEST_UID, cid, {
      id: 'older-history',
      ts: '2026-05-19T00:00:00.000Z',
      from: 'user',
      to: [AGENT_ID],
      text: 'DO_NOT_PASS_WHEN_RESUMING',
    }, [AGENT_ID]);
    const sessions = await import('../../../../src/main/features/local_agents/sessions');
    await sessions.setSessionId(TEST_UID, cid, AGENT_ID, 'codex', 'thread-123');

    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} 继续`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(gatewayTurnMock.calls).toHaveLength(1);
    // 收口后经网关：会话连续性由网关侧 P3394 session 承担，总线侧仅保证不泄露历史
    expect(gatewayTurnMock.calls[0].prompt).not.toContain('DO_NOT_PASS_WHEN_RESUMING');
    expect(gatewayTurnMock.calls[0].prompt).not.toContain('## Conversation so far');
  });

  it('bridges prior visible history when starting a fresh CLI session with existing context', async () => {
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(TEST_UID, AGENT_ID), 'agent.json');
    const spec = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
    spec.runtime = { kind: 'cli', cli: 'codex' };
    fs.writeFileSync(agentFile, JSON.stringify(spec));

    const cid = 'cid-coding-bridge';
    const visibility = await import('../../../../src/main/features/group_chat/visibility');
    await visibility.appendVisible(TEST_UID, cid, {
      id: 'older-history',
      ts: '2026-05-19T00:00:00.000Z',
      from: 'user',
      to: [AGENT_ID],
      text: 'PASS_WHEN_FRESH_WITH_PRIOR_CONTEXT',
    }, [AGENT_ID]);

    const bus = await import('../../../../src/main/features/group_chat/bus');
    await bus.enqueue({
      uid: TEST_UID, cid, fromActorId: 'user',
      text: `@${AGENT_NAME} 换目录后继续`,
    });
    await waitForQuiescent(TEST_UID, cid);

    expect(gatewayTurnMock.calls).toHaveLength(1);
    // 收口后经网关：fresh 会话的历史桥接由网关 session 机制承担
    expect(gatewayTurnMock.calls[0].prompt).toContain('换目录后继续');
  });
});

describe('group_chat bus › abort', () => {
  it('flips state.json to aborted + clears the queue', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    bus.subscribe(TEST_UID, TEST_CID, () => {});
    await bus.enqueue({
      uid: TEST_UID, cid: TEST_CID, fromActorId: 'user', text: 'hi',
    });
    await bus.abort(TEST_UID, TEST_CID);
    const st = await state.readState(TEST_UID, TEST_CID);
    expect(st.status).toBe('aborted');
    expect(st.in_flight).toEqual([]);
    await bus.dropConv(TEST_UID, TEST_CID);
  });

  it('group abort cancels Backend conversation tasks and clears the interactive recipient and ledger', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const cancelled: any[] = [];
    await state.ensureAgentMember(TEST_UID, TEST_CID, AGENT_ID, AGENT_NAME);
    await state.commitHandoffState(TEST_UID, TEST_CID, {
      recipient_id: AGENT_ID,
      ledger: {
        status: 'waiting_for_agent',
        blocked_on: 'agent_handoff',
        source_tool: 'hand_off_to',
        owner_agent_id: AGENT_ID,
        user_goal: 'Finish the task',
        handoff_message: 'Continue',
        resume_instruction: 'Return when explicitly complete',
      },
    });
    (bus as any)._setBackendConversationCancellerForTest(async (uid: string, cid: string) => {
      cancelled.push([uid, cid]);
      return [];
    });

    try {
      await bus.abort(TEST_UID, TEST_CID);
      expect(cancelled).toEqual([[TEST_UID, TEST_CID]]);
      await expect(state.readState(TEST_UID, TEST_CID)).resolves.toMatchObject({ status: 'aborted' });
      const persisted = await state.readState(TEST_UID, TEST_CID);
      expect(persisted.active_recipient).toBeUndefined();
      expect(persisted.orchestration_ledger).toBeUndefined();
    } finally {
      (bus as any)._setBackendConversationCancellerForTest(null);
    }
  });

  it('does not report a clean group abort when Backend task cancellation fails', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    bus.subscribe(TEST_UID, TEST_CID, () => {});
    (bus as any)._setBackendConversationCancellerForTest(async () => {
      throw new Error('injected Backend cancellation failure');
    });

    try {
      await expect(bus.abort(TEST_UID, TEST_CID)).rejects.toThrow(/Backend task cancellation failed/i);
      await expect(state.readState(TEST_UID, TEST_CID)).resolves.toMatchObject({ status: 'aborted' });
    } finally {
      (bus as any)._setBackendConversationCancellerForTest(null);
      await bus.dropConv(TEST_UID, TEST_CID);
    }
  });
});

describe('group_chat bus › processItemsAreRoutingOnly (abort promotion guard)', () => {
  const toolEvent = (name: string) => ({ type: 'event' as const, event: { stream: 'tool', data: { name } } });
  const cliToolEvent = (tool: string) => ({ type: 'event' as const, event: { stream: 'cli', data: { type: 'tool-event', tool } } });

  it('is routing-only for a prep read + hand_off_to (aborted turn stays silent)', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    expect(bus.processItemsAreRoutingOnly([
      toolEvent('read_file'), toolEvent('read_file'), toolEvent('hand_off_to'),
    ])).toBe(true);
    // Runtime "总耗时" + progress lines (no tool name) are ignored.
    expect(bus.processItemsAreRoutingOnly([
      { type: 'progress', text: 'thinking…' },
      toolEvent('search_files'),
      cliToolEvent('dispatch_to'),
      { type: 'event', event: { stream: 'runtime', data: { phase: 'end' } } },
    ])).toBe(true);
  });

  it('is NOT routing-only when the trail did real work (keeps the persisted bubble)', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    expect(bus.processItemsAreRoutingOnly([toolEvent('plan_set'), toolEvent('hand_off_to')])).toBe(false);
    expect(bus.processItemsAreRoutingOnly([toolEvent('write_file'), toolEvent('hand_off_to')])).toBe(false);
    expect(bus.processItemsAreRoutingOnly([toolEvent('bash'), toolEvent('hand_off_to')])).toBe(false);
  });

  it('is NOT routing-only without a delegation tool (a read-only turn is preserved)', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    expect(bus.processItemsAreRoutingOnly([toolEvent('read_file')])).toBe(false);
    expect(bus.processItemsAreRoutingOnly([{ type: 'progress', text: 'x' }])).toBe(false);
    expect(bus.processItemsAreRoutingOnly([])).toBe(false);
  });
});

describe('group_chat bus › assistant lifecycle final queue admission', () => {
  it('refuses the final agent queue insertion while the agent lifecycle gate is pending', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const store = await import('../../../../src/main/features/assistant_lifecycle/store');
    const cid = 'cid-lifecycle-queue-gate';
    cidsToDrop.add(cid);
    try {
      await state.ensureAgentMember(TEST_UID, cid, AGENT_ID, AGENT_NAME);
      await store.writeAssistantLifecycleGate(TEST_UID, {
        schemaVersion: 1, ownerId: TEST_UID, agentId: AGENT_ID, state: 'deletion_pending',
        revision: 'd'.repeat(64), operationId: 'op-queue-gate', updatedAt: new Date().toISOString(),
      });
      await expect(bus.enqueue({
        uid: TEST_UID, cid, fromActorId: 'user', forceTo: [AGENT_ID],
        text: 'must not enter the agent queue while lifecycle pending',
      })).rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_BLOCKED' });
    } finally {
      await store.clearAssistantLifecycleGate(TEST_UID, AGENT_ID);
      await bus.dropConv(TEST_UID, cid);
    }
  });
});


describe('DS04 execution lifecycle final start', () => {
  async function pending(agentId: string) {
    const store = await import('../../../../src/main/features/assistant_lifecycle/store');
    const admission = await import('../../../../src/main/features/assistant_lifecycle/admission');
    await admission.withAssistantLifecycleGateLock(TEST_UID, agentId, () => store.writeAssistantLifecycleGate(TEST_UID, {
      schemaVersion: 1, ownerId: TEST_UID, agentId, state: 'deletion_pending',
      revision: 'e'.repeat(64), operationId: 'op-execution-start', updatedAt: new Date().toISOString(),
    }));
  }

  it('rejects an accepted agent queue item when pending wins before dequeue and settles its placeholder', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const store = await import('../../../../src/main/features/assistant_lifecycle/store');
    const cid = 'cid-execution-queue-pending';
    cidsToDrop.add(cid);
    const events: any[] = [];
    bus.subscribe(TEST_UID, cid, event => events.push(event));
    await state.ensureAgentMember(TEST_UID, cid, AGENT_ID, AGENT_NAME);
    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'ACTIVE_TURN_TEST' });
      await vi.waitFor(() => expect(streamGate.releaseActiveTurn).toBeTypeOf('function'));
      // The produced marker returns before ACTIVE_TURN_TEST echoed by the host digest.
      // Otherwise an incorrectly started agent blocks on a SECOND fixture gate.
      const forbiddenTask = `PRODUCED_FILTER_TEST:${Buffer.from(JSON.stringify({ paths: [] })).toString('base64')}`;
      const queued = await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', forceTo: [AGENT_ID],
        dispatchTurnId: 'turn-execution-queue-pending', text: forbiddenTask });
      expect([...bus._cidStateForTest(TEST_UID, cid)!.workers.values()]
        .some(worker => worker.queue.some(item => item.turnId === 'turn-execution-queue-pending'))).toBe(true);
      await pending(AGENT_ID);
      streamGate.releaseActiveTurn?.();
      await waitForQuiescent(TEST_UID, cid);
      expect(streamProbe.messages.some(message => message.includes(forbiddenTask))).toBe(false);
      expect(events).toContainEqual(expect.objectContaining({ type: 'turn_silent', actor: AGENT_ID,
        turn_id: 'turn-execution-queue-pending', source_msg_id: queued.id }));
      expect(bus.runtimeSnapshot(TEST_UID, cid).activeTurns).toEqual([]);
    } finally {
      streamGate.releaseActiveTurn?.();
      await bus.abort(TEST_UID, cid);
      await store.clearAssistantLifecycleGate(TEST_UID, AGENT_ID);
    }
  });

  it.each(['pending', 'account-switch-back'] as const)('rejects a nested named agent after dispatch slot wait when %s wins and releases the slot', async reason => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const store = await import('../../../../src/main/features/assistant_lifecycle/store');
    const { dispatchSlots } = await import('../../../../src/main/util/locks');
    const cid = 'cid-execution-nested-pending';
    cidsToDrop.add(cid);
    await state.ensureAgentMember(TEST_UID, cid, AGENT_ID, AGENT_NAME);
    const capacity = dispatchSlots.getValue();
    const [, releaseAll] = await dispatchSlots.acquire(capacity);
    const acquire = dispatchSlots.acquire.bind(dispatchSlots);
    const attempted = vi.spyOn(dispatchSlots, 'acquire').mockImplementation((...args) => acquire(...args));
    let released = false;
    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user',
        text: `NESTED_OUTPUT_VISIBILITY_TEST:${Buffer.from(JSON.stringify({ tool: 'dispatch_to',
          path: path.join(tmpDir, 'workspace', 'execution-never-produced.txt') })).toString('base64')}` });
      await vi.waitFor(() => expect(attempted).toHaveBeenCalledOnce());
      expect(streamProbe.messages).toHaveLength(1);
      if (reason === 'pending') await pending(AGENT_ID);
      else {
        const users = await import('../../../../src/main/features/users');
        users.activateUser('execution-other-user');
        users.activateUser(TEST_UID);
      }
      releaseAll(); released = true;
      await waitForQuiescent(TEST_UID, cid);
      expect(streamProbe.messages).toHaveLength(1);
      expect(streamProbe.dispatchResults).toHaveLength(1);
      expect(dispatchSlots.getValue()).toBe(capacity);
      expect(bus.runtimeSnapshot(TEST_UID, cid).activeTurns).toEqual([]);
    } finally {
      if (!released) releaseAll();
      attempted.mockRestore();
      await bus.abort(TEST_UID, cid);
      await store.clearAssistantLifecycleGate(TEST_UID, AGENT_ID);
    }
  });
});


describe('DS04 execution live bus activity', () => {
  it('reports an in-flight enqueue gap as unknown until its real admission drains', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const cid = 'cid-execution-enqueue-gap';
    cidsToDrop.add(cid);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    bus._setEnqueueAdmissionGateForTest(() => wait);
    let sending: ReturnType<typeof bus.enqueue> | undefined;
    try {
      sending = bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', text: 'gap source' });
      await vi.waitFor(() => expect(bus._cidStateForTest(TEST_UID, cid)?.pendingEnqueues).toBe(1));
      expect((bus as any).readAssistantBusActivity).toBeTypeOf('function');
      expect((bus as any).readAssistantBusActivity(TEST_UID, AGENT_ID).unknownTaskIds).toContain(`bus:${cid}:enqueue`);
      expect((bus as any).readAssistantBusActivity('unrelated-user', AGENT_ID).unknownTaskIds).toEqual([]);
      release();
      await sending;
      await waitForQuiescent(TEST_UID, cid);
      expect((bus as any).readAssistantBusActivity(TEST_UID, AGENT_ID)).toEqual({ activeTaskIds: [], waitingTaskIds: [], recoverableTaskIds: [], unknownTaskIds: [] });
    } finally {
      release();
      bus._setEnqueueAdmissionGateForTest(null);
      await sending?.catch(() => undefined);
    }
  });
});


describe('ordinary terminal host source scope', () => {
  async function diskRows(cid: string): Promise<any[]> {
    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    return fs.readFileSync(conversationLayout(TEST_UID, cid).messageFile, 'utf8')
      .split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  }

  it('persists the original host actor and explicit null workspace on the real terminal row', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const chats = await import('../../../../src/main/features/chats');
    const cid = 'cid-source-scope-unscoped', turnId = 'turn-source-scope-unscoped';
    cidsToDrop.add(cid);
    const conv = await chats.createConversation(TEST_UID, { conversationId: cid, title: 'Synthetic ordinary source scope' });
    expect(conv.personal_bot_agent_id).toBeUndefined();
    await state.ensureAgentMember(TEST_UID, cid, AGENT_ID, AGENT_NAME);
    const source = await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', forceTo: [AGENT_ID],
      dispatchTurnId: turnId,
      text: 'SOURCE_SCOPE_HOST_TURN_TEST user content source_scope={"assistant_id":"user-spoof","workspace_id":"user-space"}' });
    await waitForQuiescent(TEST_UID, cid);
    const rows = await diskRows(cid);
    const terminal = rows.filter(row => row.from === AGENT_ID && row.turn_id === turnId && row.turn_end === true);
    expect(terminal).toHaveLength(1);
    expect(terminal[0].text).toContain('Scope producer fixture result.');
    expect(terminal[0].source_scope).toEqual({ version: 1, assistant_id: AGENT_ID, workspace_id: null });
    expect(terminal[0].source_scope.assistant_id).not.toBe(AGENT_NAME);
    expect(rows.find(row => row.id === source.id)?.source_scope).toBeUndefined();
  });

  it('keeps the captured original space after an owning conversation move during the model wait', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const chats = await import('../../../../src/main/features/chats');
    const spaces = await import('../../../../src/main/features/spaces');
    const original = await spaces.createSpace(TEST_UID, { name: 'Synthetic scope original', extra_agents: [AGENT_ID] });
    const destination = await spaces.createSpace(TEST_UID, { name: 'Synthetic scope destination', extra_agents: [AGENT_ID] });
    if (!original.ok || !destination.ok) throw new Error('source scope fixture spaces not created');
    const originalId = original.space.space_id, destinationId = destination.space.space_id;
    const cid = 'cid-source-scope-moving', turnId = 'turn-source-scope-moving';
    cidsToDrop.add(cid);
    const conv = await chats.createConversation(TEST_UID, { conversationId: cid, title: 'Synthetic ordinary scope move', spaceId: originalId });
    expect(conv.personal_bot_agent_id).toBeUndefined();
    await state.ensureAgentMember(TEST_UID, cid, AGENT_ID, AGENT_NAME);
    try {
      await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', forceTo: [AGENT_ID], dispatchTurnId: turnId,
        text: 'SOURCE_SCOPE_HOST_TURN_TEST SOURCE_SCOPE_WAIT_FOR_MOVE' });
      await vi.waitFor(() => expect(streamGate.releaseActiveTurn).toBeTypeOf('function'));
      // Real host conversation owner changes only the current binding. The old
      // turn has already prepared its original host facts before model entry.
      expect(await chats.updateConversation(TEST_UID, cid, { space_id: destinationId })).toMatchObject({ space_id: destinationId });
      expect((await chats.getConversation(TEST_UID, cid))?.space_id).toBe(destinationId);
      streamGate.releaseActiveTurn?.();
      await waitForQuiescent(TEST_UID, cid);
      const terminal = (await diskRows(cid)).filter(row => row.from === AGENT_ID && row.turn_id === turnId && row.turn_end === true);
      expect(terminal).toHaveLength(1);
      expect(terminal[0].text).toContain('Scope producer fixture result.');
      expect(terminal[0].source_scope).toEqual({ version: 1, assistant_id: AGENT_ID, workspace_id: originalId });
      expect((await chats.getConversation(TEST_UID, cid))?.space_id).toBe(destinationId);
    } finally {
      streamGate.releaseActiveTurn?.();
      streamGate.releaseActiveTurn = null;
    }
  });
});


describe('personal-root host scope producer', () => {
  it('carries the actual scoped Run source into durable KSTAR envelope', async () => {
    const spaces = await import('../../../../src/main/features/spaces');
    const personal = await import('../../../../src/main/features/personal_bot');
    const chats = await import('../../../../src/main/features/chats');
    const facade = await import('../../../../src/main/features/group_chat');
    const created = await spaces.createSpace(TEST_UID, { name: 'Synthetic personal root scope producer', extra_agents: [AGENT_ID] });
    if (!created.ok) throw new Error('scope producer fixture space unavailable');
    const workspaceId = created.space.space_id;
    const opened = await personal.openPersonalBotConversation(TEST_UID, { mode: 'new', agentId: AGENT_ID, spaceId: workspaceId });
    const cid = opened.conversation_id;
    cidsToDrop.add(cid);
    expect(await chats.getConversation(TEST_UID, cid)).toMatchObject({ personal_bot_agent_id: AGENT_ID, space_id: workspaceId });
    // Real facade owns the Run, frozen root, source message and bus enqueue.
    // The model stub only calls the mounted real kstar_forecast; it supplies no scope.
    const sent = await facade.send({ userId: TEST_UID, cid, text: 'PERSONAL_ROOT_SCOPE_PRODUCER_TEST',
      submit_request_id: 'req-personal-root-scope-producer' });
    expect(sent.ok).toBe(true);
    expect(sent.msg?.to).toEqual([AGENT_ID]);
    expect(sent.msg?.member_snapshot).toMatchObject({ personal_bot_owner_id: AGENT_ID, personal_bot_root: true });
    await waitForQuiescent(TEST_UID, cid);
    expect(streamProbe.dispatchResults).toHaveLength(1);
    expect(streamProbe.dispatchResults[0]).toContain('Forecast recorded');
    const { readRun } = await import('../../../../src/main/features/group_chat/run_store');
    const run = await readRun(TEST_UID, cid, sent.msg!.run_id!);
    expect(run).toMatchObject({ cid, input_snapshot: { personal_bot_owner_id: AGENT_ID, personal_bot_root: true } });
    const { listBotKstarEnvelopes } = await import('../../../../src/main/features/kstar/envelope-store');
    const envelopes = await listBotKstarEnvelopes(TEST_UID, { conversationId: cid });
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]).toMatchObject({
      conversationId: cid,
      spaceId: workspaceId,
      botId: AGENT_ID,
      rootRunId: run!.run_id,
      sourceMessageId: sent.msg!.id,
      openSource: 'forecast_tool',
    });
    const messages = await chats.getMessages(TEST_UID, cid);
    expect(messages.find(row => row.id === sent.msg!.id)).toMatchObject({ from: 'user', to: [AGENT_ID], run_id: run!.run_id });
    expect(messages.some(row => row.from === 'commander')).toBe(false);
  });
});


describe('EduSeed BOT turn injection', () => {
  it('injects the package skills and edu_write tool for the education BOT agent turn', async () => {
    const paths = await import('../../../../src/main/paths');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const state = await import('../../../../src/main/features/group_chat/state');
    const packagesRoot = path.join(tmpDir, TEST_UID, 'local', 'packages');
    const skillIds = ['eduseed-student-submit', 'eduseed-teacher-publish'];
    for (const skill of skillIds) {
      const dir = path.join(packagesRoot, 'eduseed-course-client', 'skills', skill);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${skill}\ndescription: fixture\n---\n`);
    }
    fs.writeFileSync(path.join(packagesRoot, '_registry.json'), JSON.stringify({
      version: 1,
      packages: [{ name: 'eduseed-course-client', kind: 'skill', skill_roots: ['skills'], enabled: true }],
    }));
    const configDir = paths.userLocalConfigDir(TEST_UID);
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'eduseed-bot.json'), JSON.stringify({
      version: 1,
      entries: [{
        id: AGENT_ID, name: '教育 BOT', identity: 'fixture-identity',
        revision: '00000000-0000-4000-8000-000000000000', phase: 'active',
      }],
    }));

    const cid = 'cid-edu-bot-turn';
    cidsToDrop.add(cid);
    await state.ensureAgentMember(TEST_UID, cid, AGENT_ID, AGENT_NAME);
    await bus.enqueue({ uid: TEST_UID, cid, fromActorId: 'user', forceTo: [AGENT_ID], text: 'EDU_BOT_TURN' });
    await waitForQuiescent(TEST_UID, cid);

    const index = streamProbe.messages.findIndex((message) => message.includes('EDU_BOT_TURN'));
    expect(index).toBeGreaterThanOrEqual(0);
    expect(streamProbe.skillLists[index]).toEqual(expect.arrayContaining(skillIds));
    expect(streamProbe.extraToolNames[index]).toContain('edu_write');
    expect(streamProbe.extraToolNames[index]).toContain('edu_read');
  });
});
