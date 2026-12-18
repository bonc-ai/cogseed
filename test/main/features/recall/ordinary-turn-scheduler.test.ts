/** Existing scheduler entry -> actual admitted turn -> real boot model lane.
 * Reuses the source/model fixture from ordinary-turn-model-pipeline, without
 * moving its owner or editing it. Real temporary-user submit/Run/formal/none,
 * source, store, model-routing budgets, capture, candidate and receipt owners.
 * Only external model responses are fixed; boot scheduling is observed with
 * call-through spies. Scheduler integration is tested via existing entries;
 * main/index boot registration and terminal subscriber dispatch remain a
 * separate owner seam, not a success inferred from these entry contracts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { captureSummaryModelResponseWithEvidence } from '../../../helpers/capture-summary-model';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const state = vi.hoisted(() => ({
  forbidden: [] as string[], calls: [] as Array<{ stage: string; message: string; sessionId: string }>,
  businessCalls: 0, crossMidnight: false, userMessageId: '', assistantEvidence: false, invalidValue: false,
  afterExtraction: undefined as undefined | (() => Promise<void>),
}));
const USER_TEXT = 'For every future reconciliation, always sum the input rows and independently verify that the original total equals the allowed total plus the excluded total.';
const REPLY_TEXT = 'A reusable reconciliation check sums the input rows, then independently verifies original total equals allowed total plus excluded total.';
const LATER_ONLY = 'LATER_RUN_UNRELATED_SENTINEL_ordinary_pipeline';
const uid = 'ordinary-scheduler-user', assistantId = 'scheduler-source-assistant';
let root: string, previousRoot: string | undefined, cid: string, workspaceId: string;
const stoppers: Array<() => void> = [];

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock('../../../../src/main/features/auth', async original => ({
  ...await original<typeof import('../../../../src/main/features/auth')>(),
  listEntriesForUser: async () => ({ entries: [{ provider: 'fixture', model: 'fixed-output', modelAvailable: true }] }),
  hasConfiguredModelForUser: () => ({ configured: true }), hasConfiguredModel: () => ({ configured: true }),
  getConfiguredModelOAuthExpiredMessageForUser: () => null, getConfiguredModelOAuthExpiredMessage: () => null,
}));
vi.mock('../../../../src/main/features/recall/prompt-injection', async original => ({
  ...await original<typeof import('../../../../src/main/features/recall/prompt-injection')>(),
  buildRecallTurnPromptContext: async () => ({ promptBlock: '', citations: [] }),
}));
vi.mock('../../../../src/main/features/kb_embed', () => ({
  embedQuery: async () => { throw new Error('No fixture embedding'); }, closeEmbedder() {},
}));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel() {
    state.businessCalls++;
    if (state.crossMidnight) { state.crossMidnight = false; vi.setSystemTime(Date.now() + 3_000); }
    yield { type: 'final', text: REPLY_TEXT + ' <agent-result status="success" />' };
    yield { type: 'done' };
  },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
  abortActiveSessionsForConversation: () => 0, hasActiveSession: () => false,
}));
vi.mock('../../../../src/main/model/core-agent/runner', () => ({
  buildRunner: async (options: any) => ({ runner: { run: async (input: { message: string }) => {
    // Exercise the original routing owner's real physical-dispatch accounting
    // callback. Never replace runRecallCaptureModel, budget or canContinue.
    await options.onModelDispatch?.();
    const stage = /^memory-(summary|value|extract|formation)-recall-/.exec(options.sessionId)?.[1];
    if (!stage) { state.forbidden.push('unexpected model stage'); throw new Error('Unexpected fixed model stage: ' + options.sessionId); }
    state.calls.push({ stage, message: input.message, sessionId: options.sessionId });
    let text: string;
    if (stage === 'summary') {
      text = captureSummaryModelResponseWithEvidence(input, state.assistantEvidence ? [USER_TEXT, REPLY_TEXT] : [USER_TEXT]).text;
    } else if (stage === 'value') {
      const payload = JSON.parse(input.message);
      const user = payload.messages.find((message: any) => message.id === state.userMessageId
        && message.role === 'user' && message.excerpts?.includes(USER_TEXT));
      expect(user, 'Original value input must contain the actual user source quote').toBeDefined();
      const evidence = [{ messageId: user.id, quote: USER_TEXT }];
      if (state.assistantEvidence) {
        const assistant = payload.messages.find((message: any) => message.role === 'assistant'
          && message.excerpts?.includes(REPLY_TEXT));
        expect(assistant, 'Assistant evidence must come from the actual value-input source').toBeDefined();
        // The external response supplies identity/quote only. The host must
        // derive the role from its original source, not trust model-authored role.
        evidence.push({ messageId: assistant.id, quote: REPLY_TEXT });
      }
      text = JSON.stringify({ eligible: true,
        reason: state.assistantEvidence ? 'A user-requested check with an inferred assistant explanation, not independent user adoption.'
          : 'The original user supplies a bounded check for future reconciliations.', evidence });
      if (state.invalidValue) text = JSON.stringify({ eligible: 'malformed fixed external verdict', reason: 'Contract failure fixture', evidence: [] });
    } else if (stage === 'extract') {
      // Canonical v2 external model response. No grounded=true, bypassed
      // assessment, injected candidate, scope authority or final-owner mock.
      const payload = JSON.parse(input.message);
      const hostWorkspaceId = payload.sourceScope?.workspaceId;
      expect(typeof hostWorkspaceId, 'Canonical extraction input must supply original host workspace').toBe('string');
      expect(hostWorkspaceId.length).toBeGreaterThan(0);
      const sourceLabels = payload.messages.filter((message: any) =>
        message.role === 'user' && message.id === state.userMessageId && message.text?.includes(USER_TEXT)
        || state.assistantEvidence && message.role === 'assistant' && message.text?.includes(REPLY_TEXT))
        .map((message: any) => message.label);
      expect(sourceLabels).toHaveLength(state.assistantEvidence ? 2 : 1);
      text = JSON.stringify({ proposalVersion: 2, proposals: [{ id: 'reconciliation-check', target: 'ontology',
        explanation: { description: state.assistantEvidence ? REPLY_TEXT : USER_TEXT,
          value: 'The independent total check makes later reconciliation discrepancies detectable.',
          summary: 'Reconciliation cross-check', suggestedScope: 'general', risk: 'low', evidence: sourceLabels },
        ontologyChanges: { reason: 'Retain the original source topic for manual review.', evidence: sourceLabels,
          actions: [{ intent: 'create', recordId: 'pipeline-reconciliation-module', sourceLabel: sourceLabels[0],
            // Scope comes ONLY from the actual original model-input envelope;
            // do not fix production by converting personal output to workspace.
            record: { kind: 'module', name: 'Reconciliation checks', description: '',
              scope: { kind: 'workspace', id: hostWorkspaceId } } }] },
      }] });
      await state.afterExtraction?.();
    } else {
      const payload = JSON.parse(input.message);
      // A fixed external assessment of the literal original quote. Real host
      // grounding/comparison/rule validators still decide whether it is usable.
      text = JSON.stringify({ assessments: payload.candidates.map((item: any) => ({ index: item.index,
        checks: { supported: true, noUnsupportedClaims: true, scopePreserved: true,
          finalDecisionPreserved: true, priorContentPreserved: true,
          evidence: item.sources.flatMap((source: any) => (source.approvedQuotes || []).map((quote: string) => ({ label: source.label, quote }))) },
        uncertaintyDisposition: 'none', comparison: { relation: 'new', reason: 'The original temporary scope has no existing matching record.' },
      })) });
    }
    return { text, content: [], meta: { aborted: false, usage: { totalTokens: 7 } } };
  } } }),
}));
vi.mock('../../../../src/main/features/cogseed_runtime/worker-process', async original => {
  const actual = await original<typeof import('../../../../src/main/features/cogseed_runtime/worker-process')>();
  const blocked = { async *run() { state.forbidden.push('worker'); throw new Error('Worker forbidden'); }, async shutdown() {} };
  return { ...actual, createRuntimeWorkerService: () => blocked, defaultRuntimeWorkerService: blocked };
});

beforeEach(async () => {
  vi.resetModules();
  state.forbidden = []; state.calls = []; state.businessCalls = 0; state.crossMidnight = false;
  state.userMessageId = ''; state.assistantEvidence = false; state.afterExtraction = undefined; cid = ''; state.invalidValue = false; stoppers.length = 0;
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ordinary-turn-scheduler-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  // Date only: real bus/boot/cleanup timers keep running. Noon also proves that
  // an admitted turn cannot accidentally rely on the nightly 02:00–06:00 gate.
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(2027, 0, 2, 12));
  const block = (name: string) => (() => { state.forbidden.push(name); throw new Error('Forbidden ' + name); }) as any;
  vi.spyOn(childProcess, 'spawn').mockImplementation(block('spawn'));
  vi.spyOn(childProcess, 'execFile').mockImplementation(block('execFile'));
  vi.spyOn(http, 'request').mockImplementation(block('http'));
  vi.spyOn(https, 'request').mockImplementation(block('https'));
  vi.spyOn(globalThis, 'fetch').mockImplementation(block('fetch')); syncBuiltinESMExports();
  (await import('../../../../src/main/features/users')).activateUser(uid);
  const physicalWorkspace = path.join(root, 'original-source-workspace'); fs.mkdirSync(physicalWorkspace);
  (await import('../../../../src/main/features/user_workspace')).setWorkspacePath(uid, physicalWorkspace);
  const agentDir = path.join(root, uid, 'cloud', 'agents', assistantId);
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'agent.json'), JSON.stringify({ agent_id: assistantId,
    name: 'Source identity is the id', workflow: 'Explain the bounded reconciliation check.', skill_list: [] }));
  workspaceId = (await (await import('../../../../src/main/features/spaces')).createSpace(uid,
    { name: 'Temporary original source space', extra_agents: [assistantId] })).space.space_id;
  cid = (await (await import('../../../../src/main/features/personal_bot')).openPersonalBotConversation(uid,
    { agentId: assistantId })).conversation_id;
  await (await import('../../../../src/main/features/chats')).updateConversation(uid, cid,
    { title: 'Original reconciliation source', title_manually_set: true, space_id: workspaceId });
  await (await import('../../../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(uid,
    { enabled: true, executionPolicy: 'nightly', reviewPolicy: 'manual' });
  const boot = await import('../../../../src/main/util/boot_init');
  boot._resetForTests(); boot.noteBootUserActivity(Date.now()); vi.setSystemTime(Date.now() + 2_001);
});
afterEach(async () => {
  try {
    for (const stop of stoppers) stop();
    if (cid) await (await import('../../../../src/main/features/group_chat/bus')).dropConv(uid, cid);
    await drainMainRuntimeForTest(uid);
    (await import('../../../../src/main/util/boot_init'))._resetForTests();
    expect(state.forbidden).toEqual([]);
  } finally {
    vi.restoreAllMocks(); syncBuiltinESMExports(); vi.useRealTimers();
    if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
    else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function delivered(requestId: string, text = USER_TEXT) {
  const api = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const sent = await api.send({ userId: uid, cid, text, submit_request_id: requestId });
  expect(sent.ok, sent.error).toBe(true);
  await vi.waitFor(() => expect(bus.isQuiescent(uid, cid)).toBe(true));
  const claim = await api._readSubmitClaimStrict(uid, cid, requestId);
  expect(claim).toMatchObject({ state: 'accepted', message_id: sent.msg!.id, run_id: sent.msg!.run_id });
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const run = await vi.waitFor(async () => {
    const current = await runs.readRun(uid, cid, sent.msg!.run_id!);
    expect(current).toMatchObject({ status: 'completed', input_snapshot: {
      personal_bot_root: true, personal_bot_owner_id: assistantId } });
    expect(current?.owner_final_delivery_step_id).toBeTruthy();
    // Scheduler tests start from a genuinely settled source. The separate
    // pending->published authority race belongs to the original source suite;
    // never repair it here by patching the Run or advancing source timestamps.
    expect(current?.summary_publication?.status).toBe('published');
    return current!;
  }, { timeout: 5000, interval: 10 });
  const messages = await api.readMessages(uid, cid, 500);
  const matches = messages.filter(row => row.id === run.owner_final_delivery_step_id);
  expect(matches).toHaveLength(1);
  const terminal = matches[0];
  expect(terminal).toMatchObject({ from: assistantId, run_id: run.run_id, turn_end: true });
  const actor = run.actors.find(row => row.agent_id === assistantId);
  expect(actor?.terminal).toBe('done'); expect(actor?.dispatched).toContain(terminal.turn_id);
  expect(run.kstar_provenance_resolution, 'Genuine none producer prerequisite').toMatchObject({ version: 1,
    resolution: 'none', raw_state_read: 'succeeded', control_binding_attempted: false,
    run_id: run.run_id, conversation_id: cid, source_message_id: sent.msg!.id,
    actor_id: assistantId, turn_id: terminal.turn_id, owner_final_delivery_step_id: terminal.id });
  const backendRoots = (await (await import('../../../../src/main/features/cogseed_backend/task-store')).listCogSeedTasks(uid))
    .filter(task => task.groupChatRunId === run.run_id && task.executionKind === 'group-chat' && !task.parentTaskId);
  expect(backendRoots).toHaveLength(1);
  return { run, terminal, sourceMessage: sent.msg!, input: {
    userId: uid, conversationId: cid, runId: run.run_id, terminalMessageId: terminal.id } };
}
async function admitted() {
  const f = await delivered('pipeline-first'); state.userMessageId = f.sourceMessage.id;
  const admission = await import('../../../../src/main/features/recall/turn-capture');
  const source = await admission.readConversationTurnLearningSource(f.input);
  expect(source.sourceOrigin).toMatchObject({ assistantId, workspaceId, runId: f.run.run_id, terminalMessageId: f.terminal.id });
  const result = await admission.admitConversationTurnCapture(f.input);
  let sourceGap: Record<string, unknown> | undefined;
  if (result.status !== 'queued') {
    // Observe only AFTER the original admission failed. Do not retry it, wait
    // for a different source, modify clock/state or turn the failure into pass.
    const runs = await import('../../../../src/main/features/group_chat/run_store');
    const observed = await runs.readRun(uid, cid, f.run.run_id);
    const fact = observed?.kstar_provenance_resolution;
    sourceGap = {
      observation: 'after_failed_admission_not_internal_failure_snapshot',
      stagesCalled: state.calls.map(call => call.stage),
      originalTuple: source.sourceOrigin,
      originalRootId: source.root.id,
      runChangedFields: [...new Set([...Object.keys(source.run), ...Object.keys(observed || {})])]
        .filter(key => !isDeepStrictEqual((source.run as unknown as Record<string, unknown>)[key],
          (observed as unknown as Record<string, unknown> | null)?.[key])),
      initialSummaryPublication: source.run.summary_publication,
      observedSummaryPublication: observed?.summary_publication,
      initialUpdatedAt: source.run.updated_at, observedUpdatedAt: observed?.updated_at,
      observedState: { status: observed?.status, personalRoot: observed?.input_snapshot.personal_bot_root,
        interruptionReason: observed?.interruption_reason, executionUncertain: runs.hasRunExecutionUncertainty(observed),
        actors: observed?.actors.map(actor => ({ id: actor.agent_id, terminal: actor.terminal, reason: actor.reason,
          dispatched: actor.dispatched })),
        owedContinuations: observed?.execution_ledger?.continuations.filter(claim => claim.state === 'owed').map(claim => claim.id),
        unsettledExecutions: observed?.execution_ledger?.executions.filter(execution => execution.nativeForm
          ? !execution.nativeForm.receipt : !execution.settlement).length },
      observedFact: fact,
      factTupleMatches: Boolean(fact && fact.resolution === 'none' && fact.raw_state_read === 'succeeded'
        && fact.control_binding_attempted === false && fact.run_id === f.input.runId
        && fact.conversation_id === cid && fact.source_message_id === source.root.id
        && fact.actor_id === source.sourceOrigin.assistantId && fact.turn_id === source.sourceOrigin.turnId
        && fact.owner_final_delivery_step_id === f.input.terminalMessageId),
      originalFormalTerminal: { id: source.terminal.id, runId: source.terminal.run_id,
        turnId: source.terminal.turn_id, to: source.terminal.to, turnEnd: source.terminal.turn_end,
        form: source.terminal.form, failureKind: source.terminal.failure_kind,
        failureCode: source.terminal.failure_code, deletedAt: source.terminal.deleted_at },
    };
  }
  // Both original producer none and real source admission must succeed before
  // any policy-gate failure can be counted as pipeline business RED.
  expect(result.status, 'GENUINE_NONE_SOURCE_GAP: ' + JSON.stringify({ result, sourceGap })).toBe('queued');
  if (result.status !== 'queued') throw new Error('GENUINE_NONE_SOURCE_GAP');
  const capture = await import('../../../../src/main/features/recall/capture-service');
  const queued = await capture.readRecallCapture(uid, result.captureId);
  expect(queued).toMatchObject({ status: 'queued', executionPolicy: 'turn', candidateIds: [], sourceOrigin: source.sourceOrigin });
  expect(queued.messageIds).toEqual(source.messages.map(row => row.id));
  expect(state.calls).toEqual([]);
  return { ...f, source, capture, queued };
}
async function candidateState() {
  return (await import('../../../../src/main/features/recall/candidate-service')).listRecallCandidates(uid);
}
async function receiptFiles() {
  const paths = await import('../../../../src/main/features/recall/paths');
  const dir = path.dirname(paths.recallJsonRecordPath(uid, 'capture-candidate-receipts', 'unused'));
  try { return fs.readdirSync(dir).filter(file => file.endsWith('.json')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

type Fixture = Awaited<ReturnType<typeof admitted>>;

async function captureRows() {
  const paths = await import('../../../../src/main/features/recall/paths');
  const capture = await import('../../../../src/main/features/recall/capture-service');
  const directory = path.dirname(paths.recallJsonRecordPath(uid, 'captures', 'unused'));
  return Promise.all(fs.readdirSync(directory).filter(name => name.endsWith('.json'))
    .map(name => capture.readRecallCapture(uid, name.slice(0, -5))));
}
function startScheduler(f: Pick<Fixture, 'capture'>) {
  const stop = f.capture.startRecallCaptureOrchestrator();
  stoppers.push(stop);
  return stop;
}
async function idleAfterAdmission() {
  const boot = await import('../../../../src/main/util/boot_init');
  // Admission has ALREADY established real none/formal/source proof. Only then
  // exercise the existing host recent-input idle condition with Date-only
  // fake time; real scheduler timers/resource queues continue normally.
  boot.noteBootUserActivity(Date.now()); vi.setSystemTime(Date.now() + 2_001);
  return boot;
}
async function waitForDraft(f: Fixture) {
  await vi.waitFor(async () => {
    expect(await f.capture.readRecallCapture(uid, f.queued.id)).toMatchObject({
      status: 'review_ready', candidateIds: [expect.any(String)], sourceOrigin: f.source.sourceOrigin,
    });
  }, { timeout: 5_000, interval: 10 });
  const candidates = await candidateState();
  expect(candidates).toHaveLength(1);
  expect(candidates[0]).toMatchObject({ scopePolicy: { agentIds: [assistantId], workspaceIds: [workspaceId] },
    captureProvenance: { pipeline: 'conversation_turn', sourceOrigin: f.source.sourceOrigin } });
  const candidate = candidates[0];
  const receipts = await import('../../../../src/main/features/recall/candidate-service');
  expect(await receipts.findCaptureCandidateReceipt(uid, candidate.captureKey!)).toMatchObject({ id: candidate.id });
  expect(await receiptFiles()).toHaveLength(1);
  expect((await captureRows()).map(row => row.id)).toEqual([f.queued.id]);
  return candidate;
}
async function nightlyAt(f: Pick<Fixture, 'capture'>, day: number) {
  // Exercise the original automatic nightly window; no manual authorization,
  // catch-up override, parent-held fake lane or new scheduler is supplied.
  vi.setSystemTime(new Date(2027, 0, day, 3));
  const settings = await (await import('../../../../src/main/features/recall/capture-settings')).readRecallCaptureSettings(uid);
  return f.capture.runNightlyCaptureSweep(uid, new Date().toISOString(), settings, undefined, { skipInspection: true });
}

describe('PR327 ordinary turn original scheduler', () => {
  it('daytime original entry uses the existing model lane and deduplicates concurrent/replayed scheduling', async () => {
    const f = await admitted(); startScheduler(f);
    const boot = await idleAfterAdmission();
    let entered = false, release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const blocker = boot.scheduleBootBackground('fixture:ordinary-model-lane', async () => {
      entered = true; await hold;
    }, 0, { resourceClass: 'model', preferIdle: false });
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      const schedule = vi.spyOn(boot, 'scheduleBootBackground'); // original implementation, no mock success
      await Promise.all([Promise.resolve().then(() => f.capture.scheduleRecallCapture(uid, f.queued.id)),
        Promise.resolve().then(() => f.capture.scheduleRecallCapture(uid, f.queued.id))]);
      await vi.waitFor(() => expect(schedule.mock.calls.filter(call => call[0] === `recall:capture:${f.queued.id}`)).toHaveLength(1));
      const taskIndex = schedule.mock.calls.findIndex(call => call[0] === `recall:capture:${f.queued.id}`);
      expect(schedule.mock.calls[taskIndex][3]).toMatchObject({ resourceClass: 'model' });
      expect(state.calls).toEqual([]); // the real occupied model lane still owns admission
      expect(await f.capture.readRecallCapture(uid, f.queued.id)).toMatchObject({ status: 'queued' });
      release(); await blocker.promise;
      const candidate = await waitForDraft(f);
      await schedule.mock.results[taskIndex].value.promise;
      const modelCalls = state.calls.length;
      await f.capture.scheduleRecallCapture(uid, f.queued.id);
      const replay = await (await import('../../../../src/main/features/recall/turn-capture')).admitConversationTurnCapture(f.input);
      expect(replay).toEqual({ status: 'queued', captureId: f.queued.id });
      await f.capture.recoverRecallCaptures(uid);
      expect(state.calls).toHaveLength(modelCalls);
      expect(schedule.mock.calls.filter(call => call[0] === `recall:capture:${f.queued.id}`)).toHaveLength(1);
      expect((await candidateState()).map(row => row.id)).toEqual([candidate.id]);
      expect(await receiptFiles()).toHaveLength(1);
    } finally { release(); blocker.cancel(); await blocker.promise; }
  });

  it('original recovery replays a durable queued turn once after stop/start without allocating another capture', async () => {
    const f = await admitted(); const stop = startScheduler(f); stop();
    expect(await f.capture.readRecallCapture(uid, f.queued.id)).toMatchObject({ status: 'queued', attempt: 1 });
    expect(state.calls).toEqual([]);
    startScheduler(f); await idleAfterAdmission();
    const recovered = await f.capture.recoverRecallCaptures(uid);
    expect(recovered, 'Existing recovery must schedule the actually persisted queued turn').toBeGreaterThan(0);
    const candidate = await waitForDraft(f);
    const modelCalls = state.calls.length;
    await f.capture.recoverRecallCaptures(uid);
    expect(state.calls).toHaveLength(modelCalls);
    expect((await captureRows()).map(row => row.id)).toEqual([f.queued.id]);
    expect((await candidateState()).map(row => row.id)).toEqual([candidate.id]);
    expect(await receiptFiles()).toHaveLength(1);
  });

  it('original nightly coverage excludes exact message IDs already owned by a completed ordinary turn capture', async () => {
    const f = await admitted(); startScheduler(f);
    // The base runner is already tested GREEN. Here it establishes a genuine
    // durable turn receipt before the unchanged nightly discovery entry runs.
    expect(await f.capture.runRecallCapture(uid, f.queued.id)).toMatchObject({ status: 'review_ready' });
    const candidate = await waitForDraft(f), modelCalls = state.calls.length;
    const sweep = await nightlyAt(f, 3);
    expect(sweep).toMatchObject({ ran: true });
    expect((await captureRows()).map(row => row.id)).toEqual([f.queued.id]);
    expect((await f.capture.readRecallCapture(uid, f.queued.id)).messageIds).toEqual(f.source.messages.map(row => row.id));
    expect(state.calls).toHaveLength(modelCalls);
    expect((await candidateState()).map(row => row.id)).toEqual([candidate.id]);
    expect(await receiptFiles()).toHaveLength(1);
  });

  it('recovers a settled BOT turn from its original owner without re-running legacy daily captures', async () => {
    const source = await delivered('nightly-missed-terminal-notification');
    state.userMessageId = source.sourceMessage.id;
    const capture = await import('../../../../src/main/features/recall/capture-service');
    const f = { capture };
    startScheduler(f);

    const store = await import('../../../../src/main/features/recall/store');
    const legacyCaptures = ['queued', 'failed'].map(status => ({
      ownerId: uid, schemaVersion: 1, taxonomyVersion: 2, id: `capture-legacy-${status}`,
      conversationId: cid, terminalRunId: 'nightly-sweep-2027-01-01T190000000Z',
      executionPolicy: 'nightly', status, visibility: 'internal', screeningStatus: 'pending',
      anchorMessageId: source.sourceMessage.id, messageIds: [source.sourceMessage.id, source.terminal.id],
      reviewDay: '2027-01-01', attempt: 1, candidateIds: [],
      createdAt: '2027-01-02T00:00:00.000Z', updatedAt: '2027-01-02T00:00:00.000Z',
    }));
    for (const legacy of legacyCaptures) await store.writeRecallJsonRecord(uid, 'captures', legacy.id, legacy);

    expect(await candidateState()).toEqual([]);
    expect(await nightlyAt(f, 3)).toMatchObject({ ran: true });
    const rows = await captureRows();
    const turnRows = rows.filter(row => row.executionPolicy === 'turn');
    expect(turnRows).toEqual([expect.objectContaining({
      executionPolicy: 'turn', terminalRunId: source.run.run_id, status: 'review_ready',
      sourceOrigin: { kind: 'conversation_turn', version: 1, assistantId, workspaceId, conversationId: cid,
        runId: source.run.run_id, terminalMessageId: source.terminal.id, turnId: source.terminal.turn_id },
    })]);
    for (const legacy of legacyCaptures) expect(await store.readRecallJsonRecord(uid, 'captures', legacy.id)).toEqual(legacy);
    expect(new Set(state.calls.map(call => call.sessionId.replace(/^memory-[^-]+-recall-/, '')))).toEqual(new Set([turnRows[0].id]));
    const candidates = await candidateState();
    expect(candidates).toEqual([expect.objectContaining({
      scopePolicy: { agentIds: [assistantId], workspaceIds: [workspaceId] },
      captureProvenance: expect.objectContaining({ pipeline: 'conversation_turn', sourceOrigin: turnRows[0].sourceOrigin }),
    })]);
    const modelCalls = state.calls.length;
    expect(await nightlyAt(f, 3)).toMatchObject({ ran: true });
    expect(state.calls).toHaveLength(modelCalls);
    expect((await candidateState()).map(row => row.id)).toEqual([candidates[0].id]);
    expect(await receiptFiles()).toHaveLength(1);
  });

  it('does not learn a settled BOT turn whose historical source scope is missing', async () => {
    const source = await delivered('nightly-missing-frozen-scope');
    state.userMessageId = source.sourceMessage.id;
    const { conversationMessageReadFile } = await import('../../../../src/main/util/project-layout');
    const transcript = conversationMessageReadFile(uid, cid);
    const rows = fs.readFileSync(transcript, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    const terminal = rows.find(row => row.id === source.terminal.id);
    expect(terminal?.source_scope).toBeDefined();
    delete terminal.source_scope;
    fs.writeFileSync(transcript, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const capture = await import('../../../../src/main/features/recall/capture-service');
    startScheduler({ capture });

    expect(await nightlyAt({ capture }, 3)).toMatchObject({ ran: true, receipt: { candidateIds: [], captureIds: [] } });
    expect(await candidateState()).toEqual([]);
    expect(await receiptFiles()).toHaveLength(0);
    expect(state.calls).toHaveLength(0);
  });

  it('original nightly retry keeps the same failed turn, one attempt per review day and the existing automatic limit of three', async () => {
    const f = await admitted(); startScheduler(f); state.invalidValue = true;
    expect(await f.capture.runRecallCapture(uid, f.queued.id)).toMatchObject({ status: 'failed', errorCode: 'value_judgment_failed', attempt: 1 });
    expect(state.calls.some(call => call.stage === 'value')).toBe(true);
    expect(await candidateState()).toEqual([]); expect(await receiptFiles()).toEqual([]);
    // Jan 4 reviews Jan 3, strictly later than the source's Jan 2 reviewDay.
    // Each retry comes from the original nightly owner and real invalid model
    // response. No source, status, attempt, grant or receipt is forged/seeded.
    for (const [day, attempt] of [[4, 2], [5, 3]] as const) {
      expect(await nightlyAt(f, day)).toMatchObject({ ran: true });
      expect(await f.capture.readRecallCapture(uid, f.queued.id)).toMatchObject({ status: 'failed', attempt,
        lastAttemptReviewDay: `2027-01-0${day - 1}`, sourceOrigin: f.source.sourceOrigin });
      const modelCalls = state.calls.length;
      expect(await nightlyAt(f, day)).toMatchObject({ ran: true });
      expect((await f.capture.readRecallCapture(uid, f.queued.id)).attempt).toBe(attempt);
      expect(state.calls).toHaveLength(modelCalls);
    }
    const modelCalls = state.calls.length;
    expect(await nightlyAt(f, 6)).toMatchObject({ ran: true });
    expect(await f.capture.readRecallCapture(uid, f.queued.id)).toMatchObject({ status: 'failed', attempt: 3 });
    expect(state.calls).toHaveLength(modelCalls);
    expect((await captureRows()).map(row => row.id)).toEqual([f.queued.id]);
    expect(await candidateState()).toEqual([]); expect(await receiptFiles()).toEqual([]);
  });
  it('parent-held model lane never waits for an existing queued turn behind that same lane', async () => {
    const f = await admitted(); startScheduler(f);
    const boot = await idleAfterAdmission();
    vi.setSystemTime(new Date(2027, 0, 3, 3));
    const settings = await (await import('../../../../src/main/features/recall/capture-settings')).readRecallCaptureSettings(uid);
    const schedule = vi.spyOn(boot, 'scheduleBootBackground'); // observe the original lane, never replace it
    let entered = false, reachedDiscovery = false, releaseSweep!: () => void;
    const beginSweep = new Promise<void>(resolve => { releaseSweep = resolve; });
    type SweepResult = Awaited<ReturnType<Fixture['capture']['runNightlyCaptureSweep']>>;
    let sweepExecution: Promise<SweepResult> | undefined, sweepResult: SweepResult | undefined;
    let callsAtSweepReturn: number | undefined;
    let queuedTask: { cancel(): void; promise: Promise<void> } | undefined;
    const parent = boot.scheduleBootBackground('fixture:nightly-parent-model-lane', async signal => {
      entered = true;
      await beginSweep;
      if (signal?.aborted) return;
      // The caller really owns the original model lane. This is the same
      // existing parentHoldsModelLane contract used by the nightly owner.
      sweepExecution = f.capture.runNightlyCaptureSweep(uid, new Date().toISOString(), settings, signal, {
        parentHoldsModelLane: true, skipInspection: true,
        onProgress(progress) { if (progress.phase === 'discovery') reachedDiscovery = true; },
      });
      sweepResult = await sweepExecution;
      callsAtSweepReturn = state.calls.length;
    }, 0, { resourceClass: 'model', preferIdle: false });
    try {
      await vi.waitFor(() => expect(entered, 'The actual parent must own the boot model lane').toBe(true));
      await f.capture.scheduleRecallCapture(uid, f.queued.id);
      const taskIndex = schedule.mock.calls.findIndex(call => call[0] === `recall:capture:${f.queued.id}`);
      expect(taskIndex, 'The original turn entry must register a real boot task').toBeGreaterThanOrEqual(0);
      expect(schedule.mock.calls[taskIndex][3]).toMatchObject({ resourceClass: 'model' });
      expect(schedule.mock.results[taskIndex].type).toBe('return');
      queuedTask = schedule.mock.results[taskIndex].value;
      expect(await f.capture.readRecallCapture(uid, f.queued.id)).toMatchObject({ status: 'queued' });
      expect(state.calls).toEqual([]);
      releaseSweep();
      await vi.waitFor(() => expect(reachedDiscovery, 'The real sweep/control must reach discovery').toBe(true),
        { timeout: 3_000, interval: 10 });
      // A bounded assertion observes the ORIGINAL sweep promise. This adds no
      // production deadline and does not fake timeout, task state or completion.
      // The old owner adoption waits on a task whose lane is held by this
      // parent; finally cancels that real cycle so a genuine RED cannot hang.
      await vi.waitFor(() => expect(sweepResult,
        'MODEL_LANE_CYCLE: parent-held sweep must settle before its queued turn can acquire the same lane')
        .toMatchObject({ ran: true }), { timeout: 1_500, interval: 10 });
      expect(callsAtSweepReturn, 'Do not escape the cycle by running the turn outside its original model lane').toBe(0);
      await parent.promise;
      await queuedTask!.promise;
      await waitForDraft(f);
      expect(schedule.mock.calls.filter(call => call[0] === `recall:capture:${f.queued.id}`)).toHaveLength(1);
    } finally {
      releaseSweep();
      // Original cancellation owns cleanup. Boot handle cancellation can settle
      // early, so await the actual sweep as well before removing test data.
      parent.cancel(); queuedTask?.cancel();
      await parent.promise;
      if (sweepExecution) await sweepExecution.catch(() => undefined);
      if (queuedTask) await queuedTask.promise;
    }
  }, 10_000);

});
