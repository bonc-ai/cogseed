/** Direct original entry -> capture pipeline regression, NOT terminal-hook proof.
 * Real temporary-user submit/claim/Run/formal delivery, producer source_scope,
 * admission, summary/quality/provenance, candidate and receipt owners remain real.
 * Only business/extraction model responses are fixed external-output fixtures.
 * Prerequisite: require the actual producer's durable none resolution and
 * backend root. No resolution/formal/source/admission success is fabricated.
 * Scheduler/event hook and model/skill/adoption acceptance are outside this file.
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
  businessCalls: 0, crossMidnight: false, userMessageId: '', assistantEvidence: false,
  extraction: undefined as undefined | ((text: string, repair: boolean) => string),
  prompts: [] as string[],
  afterExtraction: undefined as undefined | (() => Promise<void>),
}));
const USER_TEXT = 'For every future reconciliation, always sum the input rows and independently verify that the original total equals the allowed total plus the excluded total.';
const REPLY_TEXT = 'A reusable reconciliation check sums the input rows, then independently verifies original total equals allowed total plus excluded total.';
const LATER_ONLY = 'LATER_RUN_UNRELATED_SENTINEL_ordinary_pipeline';
const uid = 'ordinary-pipeline-user', assistantId = 'pipeline-source-assistant';
let root: string, previousRoot: string | undefined, cid: string, workspaceId: string;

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
    const stage = /^memory-(summary|value|extract|formation)-(?:recall|repair)-/.exec(options.sessionId)?.[1];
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
      state.prompts.push(options.systemPrompt);
      text = state.extraction?.(text, options.sessionId.startsWith('memory-extract-repair-')) ?? text;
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
  state.extraction = undefined; state.prompts = [];
  state.forbidden = []; state.calls = []; state.businessCalls = 0; state.crossMidnight = false;
  state.userMessageId = ''; state.assistantEvidence = false; state.afterExtraction = undefined; cid = '';
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ordinary-turn-pipeline-'));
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

async function assertScopedDraft(f: Awaited<ReturnType<typeof admitted>>) {
  const ontologyMd = await import('../../../../src/main/features/cognition/ontology-md/store');
  const snapshotOntology = () => ontologyMd.listOntologiesMd(uid, { includeArchived: true }).map((item) => ({
    id: item.id,
    version: item.version,
    raw: ontologyMd.readOntologyMd(uid, item.id)?.raw ?? null,
  }));
  const before = snapshotOntology();
  // WINDOW19 already established the original nightly-only gate business RED.
  // Preserve the desired pipeline contract; no queued-policy rewrite or skip.
  const extracted = await f.capture.runRecallCapture(uid, f.queued.id);
  expect(extracted).toMatchObject({ status: 'review_ready', candidateIds: [expect.any(String)] });
  const candidates = await candidateState(); expect(candidates).toHaveLength(1);
  const candidate = candidates[0];
  expect(candidate).toMatchObject({ id: extracted.candidateIds[0], status: 'pending_review', proposalTarget: 'ontology',
    scopePolicy: { agentIds: [assistantId], workspaceIds: [workspaceId] }, spaceId: workspaceId,
    captureProvenance: { pipeline: 'conversation_turn', sourceOrigin: f.source.sourceOrigin, messageIds: f.queued.messageIds } });
  expect(candidate.scopePolicy?.projectIds).toBeUndefined();
  // Inspect the actual source-bound input frozen by the original pipeline,
  // not an intercepted save mock or a fabricated successful receipt.
  const input = extracted.formationCheckpoint?.groups.find(group => group.savedCandidateId === candidate.id)?.input;
  expect(input).toMatchObject({ scopePolicy: { agentIds: [assistantId], workspaceIds: [workspaceId] },
    captureProvenance: { pipeline: 'conversation_turn', sourceOrigin: f.source.sourceOrigin, messageIds: f.queued.messageIds } });
  const owner = await import('../../../../src/main/features/recall/candidate-service');
  expect(candidate.captureKey).toBeTruthy();
  expect((await owner.findCaptureCandidateReceipt(uid, candidate.captureKey!))?.id).toBe(candidate.id);
  const store = await import('../../../../src/main/features/recall/store');
  expect(await store.readRecallJsonRecord(uid, 'capture-candidate-receipts', owner.candidateIdForCaptureKey(candidate.captureKey!)))
    .toMatchObject({ ownerId: uid, captureKey: candidate.captureKey, candidateId: candidate.id });
  expect(snapshotOntology()).toEqual(before);
  const extractionInput = JSON.parse(state.calls.find(call => call.stage === 'extract')!.message);
  expect(extractionInput.sourceScope?.workspaceId).toBe(f.source.sourceOrigin.workspaceId);
  expect(candidate.ontologyFormation?.actions).toEqual(expect.arrayContaining([
    expect.objectContaining({ intent: 'create', record: expect.objectContaining({ kind: 'module',
      scope: { kind: 'workspace', id: f.source.sourceOrigin.workspaceId } }) }),
  ]));
  expect(candidate.ontologyFormation?.blockedReasons.filter(reason => reason.startsWith('ontology_scope_exceeds_cognition:'))).toEqual([]);
  expect(state.calls.map(call => call.stage)).toEqual(expect.arrayContaining(['summary', 'value', 'extract']));
  const settings = await (await import('../../../../src/main/features/recall/capture-settings')).readRecallCaptureSettings(uid);
  const budget = await import('../../../../src/main/features/recall/capture-model-budget');
  const accounting = await store.readRecallJsonRecord(uid, 'capture-model-budgets', 'night-' + budget.captureBudgetWindowKey(new Date(), settings.nightlyStart));
  expect(accounting).toMatchObject({ stages: { summary: { calls: expect.any(Number) }, value: { calls: expect.any(Number) }, extraction: { calls: expect.any(Number) } } });
  return extracted;
}

describe('PR327 turn pipeline genuine-none source', () => {
  it.each(['malformed', 'truncated', 'empty', 'mixed', 'cancelled'])('ontology extraction %s', async mode => {
    const f = await admitted();
    const controller = new AbortController();
    state.extraction = (text, repair) => {
      const response = JSON.parse(text);
      const bad = structuredClone(response.proposals[0]);
      delete bad.target;
      bad.id = 'private-invalid-id';
      if (mode === 'cancelled') controller.abort();
      if (mode === 'truncated') return text.slice(0, -4);
      response.proposals = mode === 'mixed' ? [bad, ...response.proposals] : mode === 'empty' ? [] : [bad];
      if (repair) bad.explanation.uncertainty = '';
      return JSON.stringify(response);
    };
    const result = await f.capture.runRecallCapture(uid, f.queued.id, controller.signal);
    if (mode === 'malformed' || mode === 'truncated') {
      expect(result).toMatchObject({ status: 'failed', errorCode: 'invalid_model_output', candidateIds: [] });
      expect(state.prompts).toHaveLength(2);
      expect(state.prompts[1]).toContain(state.prompts[0]);
      expect(state.prompts[1]).not.toMatch(/suggestedAction|private-invalid-id|cognition_body|\bjoint\b/);
      if (mode === 'malformed') expect(state.prompts[1]).toContain('target invalid_union_discriminator');
      const requests = state.calls.filter(call => call.stage === 'extract');
      expect(requests[0].message).toEqual(requests[1].message);
      vi.resetModules();
      (await import('../../../../src/main/features/users')).activateUser(uid);
      const restarted = await import('../../../../src/main/features/recall/capture-service');
      expect((await restarted.runRecallCapture(uid, f.queued.id)).status).toBe('failed');
      expect(state.prompts).toHaveLength(2);
    } else {
      expect(state.prompts).toHaveLength(1);
      if (mode === 'mixed') expect(result.candidateIds).toHaveLength(1);
      if (mode === 'empty') expect(result).toMatchObject({ status: 'no_candidate', filterReason: 'model_no_candidate' });
      if (mode === 'cancelled') expect(result.status).not.toBe('failed');
    }
    expect(await receiptFiles()).toHaveLength(mode === 'mixed' ? 1 : 0);
  });

  it('policy gate: real queued turn reaches original stages and one source-scoped draft receipt', async () => {
    const f = await admitted();
    await assertScopedDraft(f);
  });

  it('exact range: crosses midnight and ignores a later genuine Run in every model stage', async () => {
    vi.setSystemTime(new Date(2027, 0, 2, 23, 59, 57));
    const boot = await import('../../../../src/main/util/boot_init');
    boot.noteBootUserActivity(Date.now()); vi.setSystemTime(Date.now() + 2_001);
    state.crossMidnight = true;
    const f = await admitted();
    expect(new Date(f.sourceMessage.ts).getDate()).not.toBe(new Date(f.terminal.ts).getDate());
    await delivered('pipeline-later', LATER_ONLY + ': explain a completely separate topic.');
    // Original entry owner still identifies the first exact source after the
    // second real Run. No source timestamps, Run status or origin are patched.
    await expect((await import('../../../../src/main/features/recall/turn-capture'))
      .assertConversationTurnLearningSourceCurrent(uid, f.source.sourceOrigin, f.queued.messageIds)).resolves.toBeUndefined();
    const extracted = await assertScopedDraft(f);
    expect(extracted.messageIds).toEqual(f.source.messages.map(row => row.id));
    const summaryRequest = JSON.parse(state.calls.find(call => call.stage === 'summary')!.message);
    expect([...new Set(summaryRequest.segments.map((segment: any) => segment.messageId))]).toEqual(f.queued.messageIds);
    expect(state.calls.every(call => !call.message.includes(LATER_ONLY))).toBe(true);
    expect(state.calls.some(call => call.message.includes(USER_TEXT))).toBe(true);
  });

  it('assistant evidence role: real source quote stays assistant through model value and final provenance', async () => {
    state.assistantEvidence = true;
    const f = await admitted();
    expect(f.terminal.from).toBe(assistantId); expect(f.terminal.text).toContain(REPLY_TEXT);
    const extracted = await assertScopedDraft(f);
    const candidate = (await candidateState())[0];
    const proof = candidate.captureProvenance!;
    expect(proof.valueJudgment.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ messageId: f.sourceMessage.id, quote: USER_TEXT, role: 'user' }),
      expect.objectContaining({ messageId: f.terminal.id, quote: REPLY_TEXT, role: 'assistant' }),
    ]));
    const valueInput = JSON.parse(state.calls.find(call => call.stage === 'value')!.message);
    expect(valueInput.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: f.terminal.id, role: 'assistant', excerpts: expect.arrayContaining([REPLY_TEXT]) }),
    ]));
    expect(extracted.contextSummary?.topics).toEqual(expect.arrayContaining([
      expect.objectContaining({ attribution: 'assistant_proposal', evidence: expect.arrayContaining([
        expect.objectContaining({ messageId: f.terminal.id, quote: REPLY_TEXT, role: 'assistant' }),
      ]) }),
    ]));
    const provenance = await import('../../../../src/main/features/recall/capture-provenance');
    // Establish the actual saved proof is acceptable to this original owner
    // before the negative; a state/setup failure cannot pass as role rejection.
    await expect(provenance.verifyCaptureProvenanceForPromotion(uid, candidate)).resolves.toMatchObject({
      sourceOrigin: f.source.sourceOrigin, valueJudgment: { evidence: proof.valueJudgment.evidence },
    });
    const wrongRole = { ...candidate, captureProvenance: { ...proof, valueJudgment: {
      ...proof.valueJudgment, evidence: proof.valueJudgment.evidence.map(item => item.messageId === f.terminal.id
        ? { ...item, role: 'user' as const } : item),
    } } };
    await expect(provenance.verifyCaptureProvenanceForPromotion(uid, wrongRole)).rejects.toThrow();
    expect((await candidateState())[0].captureProvenance).toEqual(proof);
    expect((await receiptFiles())).toHaveLength(1);
  });

  it('source after model: revocation before extraction returns cannot save a late candidate or receipt', async () => {
    const f = await admitted(); let revoked = false;
    state.afterExtraction = async () => {
      revoked = true;
      await (await import('../../../../src/main/features/recall/source-control')).pauseCognitionSource(uid,
        { kind: 'conversation', subtype: 'session', taxonomyVersion: 2, id: cid });
    };
    const result = await f.capture.runRecallCapture(uid, f.queued.id);
    expect(revoked, 'The extraction model boundary must actually have been reached').toBe(true);
    expect(state.calls.map(call => call.stage)).toContain('extract');
    expect(result.candidateIds).toEqual([]); expect(await candidateState()).toEqual([]);
    expect(await receiptFiles()).toEqual([]);
    expect(result.status).not.toBe('review_ready');
    expect((await (await import('../../../../src/main/features/group_chat/run_store')).readRun(uid, cid, f.run.run_id))?.status).toBe('completed');
  });
});
