/** Native source equivalent: actual kernel -> facade -> controller terminal,
 * original KSTAR control/projection/frozen execution instance -> factual closure.
 * Only external model text and conservative review inference are fixed. No
 * successful source validators or completed host/native/episode rows are mocked.
 * Parent owns all test/typecheck execution; no subprocess/network/live model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';
import type { KstarClosureResult, KstarReviewInfer } from '../../../../src/main/features/kstar/task-closure';
import type { RuntimeModelAdapter } from '../../../../src/main/features/cogseed_runtime/kernel/model-adapter';

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock('../../../../src/main/features/kb_embed', () => ({
  embedQuery: async () => { throw new Error('No real embedding in native origin fixture'); },
  embedTexts: async () => { throw new Error('No real embedding in native origin fixture'); }, closeEmbedder() {},
}));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel() { throw new Error('No business model outside the fixed native adapter'); },
  async chatWithModel() { throw new Error('No external model in native origin fixture'); },
  abortActiveSessionsForConversation: () => 0, hasActiveSession: () => false,
}));
vi.mock('../../../../src/main/model/core-agent/runner', () => ({ buildRunner: async () => {
  throw new Error('No review/learning model in native source fixture');
} }));
const uid = 'native-task-source-owner', assistantId = 'native-original-assistant';
const cid = 'native-original-source-chat', messageId = 'native-original-user-message';
const requestId = 'req-native-original-source';
const goal = 'Explain the independent reconciliation of original, allowed and excluded rows.';
const answer = 'Original total equals allowed plus excluded. Verify each row independently before reporting the reconciled totals.';
let root: string, previous: string | undefined;
let controllers: Array<{ shutdown(): Promise<void> }>;
let closures: Array<Promise<KstarClosureResult>>;
let requests: Array<{ userId: string; requestId: string; runtimeSessionId: string }>;
let forbidden: string[];
beforeEach(async () => {
  vi.resetModules(); controllers = []; closures = []; requests = []; forbidden = [];
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-task-origin-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const block = (name: string) => (() => { forbidden.push(name); throw new Error('Forbidden ' + name); }) as any;
  vi.spyOn(childProcess, 'spawn').mockImplementation(block('spawn'));
  vi.spyOn(childProcess, 'execFile').mockImplementation(block('execFile'));
  vi.spyOn(http, 'request').mockImplementation(block('http'));
  vi.spyOn(https, 'request').mockImplementation(block('https'));
  vi.spyOn(globalThis, 'fetch').mockImplementation(block('fetch')); syncBuiltinESMExports();
  (await import('../../../../src/main/features/users')).activateUser(uid);
  await (await import('../../../../src/main/features/cognition_bridge')).replaceCognitionSources(uid, {
    mode: 'unified', revision: 1, records: { 'ability-assets': {}, candidates: {} },
    po: { groups: [], trash: [] }, pendingProjection: false, migratedAt: new Date().toISOString(),
  });
  const agentDir = path.join(root, uid, 'cloud', 'agents', assistantId); fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'agent.json'), JSON.stringify({ agent_id: assistantId,
    name: 'Synthetic display label, never origin identity', workflow: 'Explain the bounded reconciliation.', skill_list: [] }));
});
afterEach(async () => {
  await Promise.allSettled(controllers.map(controller => controller.shutdown()));
  await Promise.allSettled(closures);
  await (await import('../../../../src/main/features/kstar/nightly-evolution')).stopKstarEvolution(uid);
  await drainMainRuntimeForTest(uid);
  (await import('../../../../src/main/util/boot_init'))._resetForTests();
  vi.restoreAllMocks(); syncBuiltinESMExports();
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});
// Conservative external inference output, not an approval or a source permit.
// The original closure saves/settles it; it cannot start draft extraction.
const conservativeReview: KstarReviewInfer = async (_owner, episode) => ({
  review: { expectedResult: episode.t.userGoal, actualResult: episode.r.finalText || '',
    deltaR: 'unknown', deltaA: 'unknown', outcome: 'unclear', attribution: 'unclear',
    reason: 'No reusable conclusion asserted by this source fixture.', confidence: 0, evidenceRefs: episode.evidenceRefs },
  reviewState: 'unknown', inferenceMethod: 'deterministic', needsConfirmation: false,
});

async function originalNativeFixture(hostAcceptanceFails = false) {
  // Actual persisted source with successful reads establishes explicit default
  // space. No arbitrary absent host field is treated as a default-space proof.
  const chats = await import('../../../../src/main/features/chats');
  await chats.createConversation(uid, { conversationId: cid, title: 'Synthetic original native source', kind: 'normal' });
  const source = await chats.getConversation(uid, cid);
  expect(source?.space_id).toBeUndefined(); expect(source?.project_id).toBeUndefined();
  const storage = await import('../../../../src/main/storage');
  const layout = await import('../../../../src/main/util/project-layout');
  await storage.appendJsonlAtomic(layout.conversationMessageFile(uid, cid),
    { id: messageId, ts: new Date().toISOString(), from: 'user', to: [assistantId], text: goal });
  const control = await import('../../../../src/main/features/kstar/control-service');
  const hostContext = { userId: uid, conversationId: cid, sourceMessageId: messageId,
    sourceMessageText: goal, allowedToolNames: new Set(['kstar_control']) };
  const opened = await control.executeKstarControl(hostContext, { operation: 'upsert_state', idempotencyKey: 'native-source:open',
    task: { operation: 'create', title: 'Original native reconciliation' },
    requirement: { operation: 'create', goalText: goal,
      expectedResult: { summary: 'An independent explanation is delivered.', acceptanceSignals: ['Answer delivered'], source: 'user_message', confidence: 0.9 } } });
  expect(opened, 'SETUP: original KSTAR control must create real task/requirement').toMatchObject({ ok: true, status: 'state_committed' });
  if (!opened.ok || opened.status !== 'state_committed') throw new Error('Original KSTAR task setup refused: ' + JSON.stringify(opened));
  const projected = await control.executeKstarControl(hostContext, { operation: 'request_projection', idempotencyKey: 'native-source:projection',
    projection: { requirementId: opened.requirementId, purpose: 'report', taskText: goal } });
  expect(projected, 'SETUP: original projection owner must confirm/bind source').toMatchObject({ ok: true, status: 'projection_confirmed' });
  if (!projected.ok || projected.status !== 'projection_confirmed') throw new Error('Original projection setup refused: ' + JSON.stringify(projected));

  const { createNativeRuntimeExecutor } = await import('../../../../src/main/features/cogseed_runtime/runtime-executor');
  const { createRuntimeToolRunner } = await import('../../../../src/main/features/cogseed_runtime/kernel/tools/runner');
  const modelAdapter: RuntimeModelAdapter = { async *stream(input) {
    requests.push({ userId: input.userId, requestId: input.requestId, runtimeSessionId: input.runtimeSessionId });
    yield { type: 'delta', text: answer }; yield { type: 'done' };
  } };
  // Original executor/kernel/session runner decide terminal status from the
  // fixed external text. This worker adapter never manufactures a result frame.
  const executor = createNativeRuntimeExecutor({ modelAdapter, maxToolRounds: 2,
    toolRunnerFactory: req => createRuntimeToolRunner({ userId: req.userId, requestId: req.requestId,
      runtimeSessionId: req.runtimeSessionId, agentId: req.agentId, allowedRoots: req.readOnlyRoots,
      writableRoots: req.writableRoots, toolPolicy: req.toolPolicy, allowedSkillIds: req.allowedSkillIds,
      skillVersionPins: req.skillVersionPins, ...(req.workingDir ? { workspaceRoot: req.workingDir } : {}) }) });
  const runtime = (await import('../../../../src/main/features/cogseed_runtime')).createCogSeedAgentRuntime({
    worker: { async *run(request, opts) { yield* executor(request, opts); }, async shutdown() { executor.dispose?.(); } },
    captureClosure: input => {
      const pending = import('../../../../src/main/features/kstar/task-closure').then(owner =>
        owner.captureRuntimeKstarClosure({ ...input, inferReview: conservativeReview }));
      closures.push(pending); return pending;
    },
  });
  const controller = (await import('../../../../src/main/features/cogseed_backend/runtime-controller'))
    .createCogSeedRuntimeController({ runtime, runtimeHealthWatchdog: false });
  controllers.push(controller);
  const accepted = await controller.startCogSeedTask(uid, { requestId, conversationId: cid, agentId: assistantId,
    groupChatSourceMessageId: messageId, executionKind: 'cogseed-native', executionRoute: 'joint-v1', task: goal,
    ...(hostAcceptanceFails ? { acceptance: [{ id: 'requires-actual-tool', source: 'tool_receipt', selector: 'run.tool.receipts',
      operator: 'equals', expected: { kind: 'exact', value: 1 } }] } : {}) });
  await controller.waitForTaskTurn(uid, accepted.taskId);
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const host = await tasks.readCogSeedTask(uid, accepted.taskId);
  expect(host, 'SETUP: original controller must settle the actual host').toMatchObject({
    ownerId: uid, agentId: assistantId, conversationId: cid, executionKind: 'cogseed-native', executionRoute: 'joint-v1',
    status: hostAcceptanceFails ? 'failed' : 'completed', kstarTaskId: opened.taskId,
    kstarRequirementId: opened.requirementId, kstarProjectionId: projected.projectionId });
  if (!host?.runtimeRunId) throw new Error('SETUP: original controller did not retain native runtime binding');
  const runtimeStore = await import('../../../../src/main/features/cogseed_runtime/store');
  await vi.waitFor(async () => expect(await runtimeStore.readRuntimeRunMeta(uid, host.runtimeRunId!)).toMatchObject({
    run_id: host.runtimeRunId, request_id: requestId, runtime_session_id: host.runtimeSessionId, status: 'completed' }));
  const events = await runtimeStore.readRuntimeRunEvents(uid, host.runtimeRunId);
  const terminal = events.filter(row => row.type === 'result' || row.type === 'error');
  expect(terminal, 'SETUP: original facade must persist one unique successful native terminal').toHaveLength(1);
  expect(terminal[0]).toMatchObject({ type: 'result', status: 'completed', text: answer,
    request_id: requestId, runtime_session_id: host.runtimeSessionId, metadata: { runtime_run_id: host.runtimeRunId } });
  expect(events.every(row => row.request_id === requestId && row.runtime_session_id === host.runtimeSessionId
    && row.metadata?.runtime_run_id === host.runtimeRunId)).toBe(true);
  expect(requests).toEqual([{ userId: uid, requestId, runtimeSessionId: host.runtimeSessionId }]);
  const instances = await import('../../../../src/main/features/kstar/execution-instance-store');
  const execution = await import('../../../../src/main/features/kstar/execution-instance-service');
  const active = await instances.readActiveExecutionInstance(uid, execution.executionRunIdForRequest(requestId));
  expect(active?.instance, 'SETUP: controller must freeze exact original source before execution').toMatchObject({
    taskId: host.taskId,
    kstarOrigin: { requestId, runtimeSessionId: host.runtimeSessionId, kstarTaskId: opened.taskId,
      requirementId: opened.requirementId, projectionId: projected.projectionId, sourceRevision: expect.stringMatching(/^[a-f0-9]{64}$/) } });
  const originOwner = await import('../../../../src/main/features/kstar/host-execution-origin');
  expect(await originOwner.validateHostExecutionOrigin(uid, host, active!.instance.kstarOrigin)).toBe(true);
  const native = await import('../../../../src/main/features/kstar/formation-consumer');
  const binding = { requestId, runtimeSessionId: host.runtimeSessionId, runtimeRunId: host.runtimeRunId };
  expect(await native.resolveNativeFormationOrigin(uid, binding)).toMatchObject({ status: 'bound', taskId: host.taskId,
    origin: active!.instance.kstarOrigin });
  await vi.waitFor(() => expect(closures).toHaveLength(1));
  await closures[0];
  const episodeOwner = await import('../../../../src/main/features/kstar/episode-store');
  const episode = await episodeOwner.readKstarEpisode(uid, `kse-${host.runtimeRunId}`);
  expect(episode, 'SETUP: original closure must bind native episode without repairing it in the fixture').toMatchObject({
    ownerId: uid, sessionKind: 'cogseed_runtime', taskRunId: host.runtimeRunId, requestId, runtimeSessionId: host.runtimeSessionId,
    taskId: opened.taskId, requirementId: opened.requirementId, projectionId: projected.projectionId,
    r: { status: 'completed', finalText: answer } });
  const kstar = await import('../../../../src/main/features/kstar/requirement-store');
  const requirement = await kstar.readKstarRequirement(uid, opened.requirementId);
  expect(requirement?.episodeIds).toContain(episode!.id);
  expect((await kstar.readKstarTask(uid, opened.taskId))?.cogseedTaskId).toBe(host.taskId);
  expect(forbidden).toEqual([]);
  return { host, episode: episode!, active: active!, originOwner, native, binding, tasks,
    opened, projected, instances, runtimeStore, layout, chats };
}

describe('native source equivalent', () => {
  it('derives the existing task origin from genuine successful named native host and frozen default scope', async () => {
    const f = await originalNativeFixture();
    const owner = await import('../../../../src/main/features/kstar/task-owned-review');
    // Historical read success establishes native membership/source baseline;
    // requiring new origin is the only intentional positive-gap assertion.
    const historical = await owner.readTaskOwnedSource(uid, f.episode);
    expect(historical.task.id).toBe(f.opened.taskId); expect(historical.requirement.id).toBe(f.opened.requirementId);
    expect(historical.episode.r.finalText).toBe(answer);
    expect(historical.sourceOrigin).toBeUndefined();
    const source = await owner.readTaskOwnedSource(uid, f.episode, { requireSourceOrigin: true });
    expect(source.sourceOrigin).toEqual({ version: 1, kind: 'task', conversationId: cid,
      assistantId, workspaceId: null, taskId: f.opened.taskId, requirementId: f.opened.requirementId,
      episodeIds: [f.episode.id] });
    expect(source.sourceOrigin!.taskId).not.toBe(f.host.taskId);
    expect(source.episode.r.finalText).toBe(answer); expect(forbidden).toEqual([]);
  });
  it('holds native learning when the actual original request claim is missing despite its completed orphan task', async () => {
    const f = await originalNativeFixture();
    const owner = await import('../../../../src/main/features/kstar/task-owned-review');
    const claimFile = (await import('../../../../src/main/features/cogseed_backend/paths'))
      .cogseedRequestClaimFile(uid, requestId);
    expect(JSON.parse(fs.readFileSync(claimFile, 'utf8'))).toMatchObject({ taskId: f.host.taskId });
    expect(await f.tasks.readCogSeedTaskByRequestIdStrict(uid, requestId)).toEqual(f.host);
    const admitted = await owner.readTaskOwnedSource(uid, f.episode, { requireSourceOrigin: true });
    expect(admitted.sourceOrigin).toEqual({ version: 1, kind: 'task', conversationId: cid,
      assistantId, workspaceId: null, taskId: f.opened.taskId, requirementId: f.opened.requirementId,
      episodeIds: [f.episode.id] });
    // Delete only the real original request receipt after genuine source
    // success. The completed task, frozen digest and native terminal remain;
    // scanning that orphan must not substitute for the missing owning claim.
    fs.unlinkSync(claimFile);
    expect(await f.tasks.readCogSeedTaskByRequestIdStrict(uid, requestId)).toBeNull();
    expect(await f.tasks.readCogSeedTask(uid, f.host.taskId)).toEqual(f.host);
    await expect(owner.readTaskOwnedSource(uid, f.episode, { requireSourceOrigin: true })).rejects.toThrow();
    expect(fs.existsSync(claimFile), 'A source read must not repair the original request claim').toBe(false);
    expect(forbidden).toEqual([]);
  });
  it('holds native learning when the actual original frozen instance loses its origin proof', async () => {
    const f = await originalNativeFixture();
    const instancePath = (await import('../../../../src/main/features/kstar/paths')).kstarRecordPath(uid,
      f.instances.INSTANCE_COLLECTION, f.active.instance.instanceId);
    const original = JSON.parse(fs.readFileSync(instancePath, 'utf8'));
    delete original.instance.kstarOrigin;
    // Negative corruption of an already genuine immutable record, never an
    // alternate successful origin or hand-seeded completed authority.
    fs.writeFileSync(instancePath, JSON.stringify(original));
    expect(await f.native.resolveNativeFormationOrigin(uid, f.binding)).toMatchObject({ status: 'held', reason: 'origin_missing' });
    await expect((await import('../../../../src/main/features/kstar/task-owned-review'))
      .readTaskOwnedSource(uid, f.episode, { requireSourceOrigin: true })).rejects.toThrow();
  });
  it('holds changed current scope rather than rebinding frozen native default scope from UI', async () => {
    const f = await originalNativeFixture();
    const space = (await (await import('../../../../src/main/features/spaces')).createSpace(uid,
      { name: 'Synthetic changed space', extra_agents: [assistantId] })).space.space_id;
    await f.chats.setConversationSpace(uid, cid, space);
    expect((await f.chats.getConversation(uid, cid))?.space_id).toBe(space);
    expect(await f.originOwner.validateHostExecutionOrigin(uid, f.host, f.active.instance.kstarOrigin)).toBe(false);
    expect(await f.native.resolveNativeFormationOrigin(uid, f.binding)).toMatchObject({ status: 'held', reason: 'origin_stale_or_foreign' });
    await expect((await import('../../../../src/main/features/kstar/task-owned-review'))
      .readTaskOwnedSource(uid, f.episode, { requireSourceOrigin: true })).rejects.toThrow();
  });
  it('refuses learning from completed native model output when original controller acceptance failed', async () => {
    const f = await originalNativeFixture(true);
    expect(f.host.status).toBe('failed'); expect(f.host.errorCode).toBe('kstar_acceptance_not_met');
    // Both native meta and episode may factually be completed. They cannot
    // override the real host acceptance result or grant a learning origin.
    expect((await f.runtimeStore.readRuntimeRunMeta(uid, f.host.runtimeRunId!))?.status).toBe('completed');
    await expect((await import('../../../../src/main/features/kstar/task-owned-review'))
      .readTaskOwnedSource(uid, f.episode, { requireSourceOrigin: true })).rejects.toThrow();
    expect(forbidden).toEqual([]);
  });
});
