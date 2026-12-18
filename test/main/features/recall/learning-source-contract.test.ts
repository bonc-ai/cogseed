/** Source-contract first slice: genuine facade -> accepted submit/root ->
 * completed group Run/terminal/source_scope -> original KSTAR source -> save /
 * independent receipt. Fixed external business/review output only; no source,
 * candidate, receipt, approval or attempt owner is mocked successful.
 * This fixture opens a real task; it does not claim a full finish/adopt loop.
 * Formal-root limit: the shared turn reader does not validate
 * owner_final_delivery_step_id. The original final-delivery producer exists;
 * this fixture has not proved its pointer and never seeds it. Existing
 * Run/terminal proof here does not prove formal final delivery, and the
 * receipt shape adds no such authority. Formal-source P1 gates adoption.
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

const state = vi.hoisted(() => ({ forbidden: [] as string[], businessCalls: 0, trackTask: false, opened: null as any }));
vi.mock('../../../../src/main/features/security/sentry-adapter', () => ({
  scanSkillDir: async () => ({ outcome: 'pass' }),
  scanVerdictBlocksInstall: (outcome: string) => outcome !== 'pass',
}));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock('../../../../src/main/features/kb_embed', () => ({ embedQuery: async () => { throw new Error('No fixture embedding'); }, closeEmbedder() {} }));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel(options: any) {
    state.businessCalls++;
    if (state.trackTask) {
      const tool = options.extraTools?.find((candidate: any) => candidate.name === 'kstar_task');
      if (!tool) throw new Error('Genuine root kstar_task capability is required');
      state.opened = JSON.parse((await tool.execute({ action: 'open',
        goal: 'Explain the reconciliation method and its independent cross-check.' })).content);
      if (!state.opened?.ok) throw new Error('Original KSTAR task owner refused open: ' + JSON.stringify(state.opened));
    }
    yield { type: 'final', text: 'Reconciliation method: add the input rows; independently verify original equals allowed plus excluded. <agent-result status="success" />' };
    yield { type: 'done' };
  },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
  abortActiveSessionsForConversation: () => 0, hasActiveSession: () => false,
}));
vi.mock('../../../../src/main/model/core-agent/runner', () => ({ buildRunner: async () => {
  state.forbidden.push('learning model'); throw new Error('Admission/provenance fixture never calls a learning model');
} }));
vi.mock('../../../../src/main/features/cogseed_runtime/worker-process', async original => {
  const actual = await original<typeof import('../../../../src/main/features/cogseed_runtime/worker-process')>();
  const blocked = { async *run() { state.forbidden.push('worker'); throw new Error('Worker forbidden'); }, async shutdown() {} };
  return { ...actual, createRuntimeWorkerService: () => blocked, defaultRuntimeWorkerService: blocked };
});

const uid = 'source-contract-user', assistantId = 'source-assistant';
let root: string, previous: string | undefined, cid: string, workspaceId: string;
beforeEach(async () => {
  vi.resetModules(); state.forbidden = []; state.businessCalls = 0; state.trackTask = false; state.opened = null;
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-contract-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const block = (name: string) => (() => { state.forbidden.push(name); throw new Error('Forbidden ' + name); }) as any;
  vi.spyOn(childProcess, 'spawn').mockImplementation(block('spawn'));
  vi.spyOn(childProcess, 'execFile').mockImplementation(block('execFile'));
  vi.spyOn(http, 'request').mockImplementation(block('http'));
  vi.spyOn(https, 'request').mockImplementation(block('https'));
  vi.spyOn(globalThis, 'fetch').mockImplementation(block('fetch'));
  syncBuiltinESMExports();
  (await import('../../../../src/main/features/users')).activateUser(uid);
  const dir = path.join(root, uid, 'cloud', 'agents', assistantId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ agent_id: assistantId,
    name: 'A display label, never source identity', workflow: 'Explain the bounded reconciliation method.', skill_list: [] }));
  const spaces = await import('../../../../src/main/features/spaces');
  const made = await spaces.createSpace(uid, { name: 'Synthetic source space', extra_agents: [assistantId] });
  workspaceId = made.space.space_id;
  cid = (await (await import('../../../../src/main/features/personal_bot')).openPersonalBotConversation(uid, { agentId: assistantId })).conversation_id;
  await (await import('../../../../src/main/features/chats')).updateConversation(uid, cid, {
    title: 'Synthetic ordinary explanation', title_manually_set: true, space_id: workspaceId,
  });
});
afterEach(async () => {
  if (cid) await (await import('../../../../src/main/features/group_chat/bus')).dropConv(uid, cid);
  // Original cleanup only, after assertions; never used to admit a proof.
  await (await import('../../../../src/main/features/kstar/nightly-evolution')).stopKstarEvolution(uid);
  await drainMainRuntimeForTest(uid);
  (await import('../../../../src/main/util/boot_init'))._resetForTests();
  vi.restoreAllMocks(); syncBuiltinESMExports();
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function delivered(requestId: string) {
  const api = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const sent = await api.send({ userId: uid, cid,
    text: 'Explain a reusable reconciliation method with row addition and independent allowed/excluded cross-checks.',
    submit_request_id: requestId,
  });
  expect(sent.ok, sent.error).toBe(true);
  await vi.waitFor(() => expect(bus.isQuiescent(uid, cid)).toBe(true));
  const claim = await api._readSubmitClaimStrict(uid, cid, requestId);
  expect(claim, JSON.stringify({ stage: 'original strict submit owner', requestId }))
    .toMatchObject({ state: 'accepted', message_id: sent.msg!.id, run_id: sent.msg!.run_id });
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  // isQuiescent observes worker queues, not the asynchronous durable Run
  // finalization/publication. Wait for the exact original summary receipt and
  // its durable projected row before taking the complete no-write Run snapshot.
  const run = await vi.waitFor(async () => {
    const current = await runs.readRun(uid, cid, sent.msg!.run_id!);
    expect(current, JSON.stringify({ busQuiescent: bus.isQuiescent(uid, cid), runId: sent.msg!.run_id,
      status: current?.status, actors: current?.actors.map(actor => ({ agentId: actor.agent_id,
        terminal: actor.terminal, reason: actor.reason, dispatched: actor.dispatched })) }))
      .toMatchObject({ status: 'completed', input_snapshot: { personal_bot_root: true, personal_bot_owner_id: assistantId },
        summary_publication: { status: 'published' } });
    const publication = current!.summary_publication!;
    const rows = await api.readMessages(uid, cid, 500);
    expect(rows.filter(row => row.id === publication.message_id), 'original exact summary row must be durable').toHaveLength(1);
    expect(rows.find(row => row.id === publication.message_id)).toMatchObject({
      run_id: current!.run_id, run_summary: { run_id: current!.run_id, status: current!.status },
    });
    const settled = await runs.readRun(uid, cid, sent.msg!.run_id!);
    expect(settled, 'original complete Run must stay settled across the summary read').toEqual(current);
    return settled!;
  }, { timeout: 5000, interval: 10 });
  const messages = await api.readMessages(uid, cid, 500);
  const terminal = messages.find(row => row.from === assistantId && row.run_id === run!.run_id && row.turn_end);
  expect(terminal).toBeTruthy();
  expect(run?.actors.find(actor => actor.agent_id === assistantId)?.dispatched).toContain(terminal!.turn_id);
  expect(run?.actors.find(actor => actor.agent_id === assistantId)?.terminal).toBe('done');
  return { api, run: run!, claim: claim!, terminal: terminal!, messages,
    input: { userId: uid, conversationId: cid, runId: run!.run_id, terminalMessageId: terminal!.id } };
}

async function taskSourceFixture() {
  state.trackTask = true;
  const f = await delivered('source-contract-root');
  expect(state.opened).toMatchObject({ ok: true, action: 'open', task_id: expect.any(String),
    requirement_id: expect.any(String), projection_id: expect.any(String) });
  const requirements = await import('../../../../src/main/features/kstar/requirement-store');
  const task = await requirements.readKstarTask(uid, state.opened.task_id);
  const requirement = await requirements.readKstarRequirement(uid, state.opened.requirement_id);
  const projection = await (await import('../../../../src/main/features/recall/context-projection'))
    .readContextProjection(uid, state.opened.projection_id, { preserveSourceBindings: true });
  // Producer readiness is a distinct precondition, not a sourceOrigin policy
  // RED. Never fill these owned records from today's conversation to proceed.
  const producerDiagnostic = JSON.stringify({ stage: 'original KSTAR scope producers', task, requirement, projection });
  expect(task, producerDiagnostic).toMatchObject({ id: state.opened.task_id, conversationId: cid,
    workspaceId, requirementIds: expect.arrayContaining([state.opened.requirement_id]) });
  expect(requirement, producerDiagnostic).toMatchObject({ id: state.opened.requirement_id,
    taskId: task!.id, conversationId: cid, workspaceId,
    userMessageIds: expect.arrayContaining([f.claim.message_id]),
    projectionIds: expect.arrayContaining([projection.id]) });
  expect(projection, producerDiagnostic).toMatchObject({ taskRunId: task!.id, conversationId: cid,
    status: 'confirmed', workspaceId });
  expect(projection.projectId, producerDiagnostic).toBeUndefined();
  expect(f.terminal.source_scope, 'original terminal producer scope is required').toEqual({ version: 1,
    assistant_id: assistantId, workspace_id: workspaceId });
  const originalRoot = await (await import('../../../../src/main/features/recall/execution-result-content'))
    .readDispatchSourceMessage(uid, cid, f.run.run_id, f.claim.message_id);
  expect(originalRoot, 'original accepted-submit root is required').toMatchObject({ id: f.claim.message_id,
    from: 'user', run_id: f.run.run_id, text: f.run.input_snapshot.submitted_text });
  const closure = await (await import('../../../../src/main/features/kstar/task-closure')).captureGroupKstarClosure({
    userId: uid, runId: f.run.run_id, conversationId: cid, status: 'completed',
    taskId: state.opened.task_id, requirementId: state.opened.requirement_id, projectionId: state.opened.projection_id,
    startedAtMs: Date.parse(f.run.created_at), finishedAtMs: Date.now(), messages: f.messages,
    inferReview: async (_userId, episode) => ({
      review: { expectedResult: episode.t.userGoal, actualResult: episode.r.finalText || 'Reconciliation explanation delivered.',
        outcome: 'met_expected', attribution: 'template_gap', deltaR: 'unknown', deltaA: 0,
        confidence: 0.9, needsConfirmation: false, lesson: 'Add source rows, then independently cross-check original against allowed plus excluded.',
        reason: 'Fixed external review output about a synthetic reconciliation explanation.', evidenceRefs: episode.evidenceRefs },
      reviewState: 'inferred', inferenceMethod: 'model', needsConfirmation: false,
    }),
  });
  expect(closure.episode).toMatchObject({ taskId: state.opened.task_id, requirementId: state.opened.requirement_id,
    projectionId: state.opened.projection_id, taskRunId: f.run.run_id, r: { status: 'completed' } });
  const cards = await import('../../../../src/main/features/kstar/evolution-card');
  const card = await cards.notifyRequirementSettled(uid, state.opened.requirement_id, 'requirement_closed');
  expect(card).toBeTruthy();
  // The custom fixed review above closes the requirement and schedules the
  // original detached legacy evolution. notify does not join that owner. Wait
  // for THIS requirement/card's durable natural settlement before issuing a
  // task-owned proof; initial idle is not proof that admission has finished.
  const evolution = await import('../../../../src/main/features/kstar/nightly-evolution');
  let originalEvolutionRunId: string | undefined;
  const settled = await vi.waitFor(async () => {
    const runtime = evolution.readKstarEvolutionRuntime(uid);
    const last = await evolution.readKstarEvolutionRun(uid);
    const runIds = originalEvolutionRunId ? [originalEvolutionRunId] : [...new Set([
      evolution.activeNightlyRunId(uid), last?.runId,
    ].filter((id): id is string => typeof id === 'string'))];
    const runs = await Promise.all(runIds.map(id => evolution.readNightlyRun(uid, id)));
    const run = runs.find(row => row?.items.some(item => item.stage === 'evolution'
      && item.requirementId === state.opened.requirement_id && item.cardId === card!.id));
    if (run) originalEvolutionRunId = run.runId;
    const freshCard = await cards.readEvolutionCard(uid, card!.id);
    const diagnostic = JSON.stringify({ stage: 'original evolution natural settlement',
      requirementId: state.opened.requirement_id, cardId: card!.id, originalEvolutionRunId,
      runtime, last, runs, card: freshCard });
    expect(run, diagnostic).toBeTruthy();
    expect(run!.ownerId, diagnostic).toBe(uid);
    expect(['completed', 'held', 'failed'], diagnostic).toContain(run!.status);
    expect(Number.isFinite(Date.parse(run!.finishedAt || '')), diagnostic).toBe(true);
    expect(run!.aborted, diagnostic).not.toBe(true);
    expect(run!.interrupted, diagnostic).not.toBe(true);
    expect(runtime, diagnostic).toMatchObject({ running: false, queued: 0 });
    expect(freshCard, diagnostic).toMatchObject({ id: card!.id,
      requirementId: state.opened.requirement_id, taskId: state.opened.task_id,
      fingerprint: card!.fingerprint, reviewIds: expect.arrayContaining([closure.review.id]),
      evidence: { episodeIds: expect.arrayContaining([closure.episode.id]) } });
    expect(freshCard!.checkpoint?.state, diagnostic).not.toBe('started');
    return { run: run!, card: freshCard! };
  }, { timeout: 5000, interval: 10 });
  // Keep the actual original auto result and attempt history. The original
  // route can now produce a valid candidate; never submit a different manual
  // payload under its captureKey or erase that original result for a clean pool.
  // No stop, enqueue-as-join, record rewrite, grant reset or sleep.
  const api = await import('../../../../src/main/features/recall/kstar-formation-provenance');
  const source = await api.captureKstarFormationSource(uid, { cardId: settled.card.id, episodeId: closure.episode.id,
    reviewId: closure.review.id, target: 'skill', expectedAttempt: settled.card.attempts.length + 1,
    expectedFingerprint: settled.card.fingerprint }, { draftPendingReviewConfirmation: true });
  const expectedOrigin = { version: 1, kind: 'task', conversationId: cid, assistantId, workspaceId,
    taskId: state.opened.task_id,
    requirementId: state.opened.requirement_id, episodeIds: [closure.episode.id] };
  const owner = await import('../../../../src/main/features/recall/candidate-service');
  const captureKey = api.kstarFormationCaptureKey(source.provenance);
  const originalAuto = await owner.findCaptureCandidateReceipt(uid, captureKey);
  expect(originalAuto, 'SETUP: original naturally settled draft route must have delivered its candidate').toBeDefined();
  expect(originalAuto).toMatchObject({ proposalTarget: 'skill', status: 'pending_review',
    kstarProvenance: { draftPendingReviewConfirmation: true, sourceOrigin: expectedOrigin } });
  // Copy actual persisted content only. The fresh proof comes from the original
  // capture owner at its ACTUAL next attempt, never from editing the saved proof.
  // It is used for read-only validation / adverse final-save controls, not to
  // re-authorize metadata recovery with the original consumed attempt.
  const input: import('../../../../src/main/features/recall/candidate-service').SaveRecallCandidateInput = {
    rawStatement: true, proposalTarget: 'skill', suggestedType: originalAuto!.suggestedType,
    suggestedAction: originalAuto!.suggestedAction, suggestedScope: originalAuto!.suggestedScope,
    risk: originalAuto!.risk, judgment: originalAuto!.judgment, value: originalAuto!.value,
    summary: originalAuto!.summary, uncertainty: originalAuto!.uncertainty,
    evidenceSummary: originalAuto!.evidenceSummary, applicableWhen: originalAuto!.applicableWhen,
    forbiddenWhen: originalAuto!.forbiddenWhen, spaceId: originalAuto!.spaceId,
    scopePolicy: originalAuto!.scopePolicy, sourceRefs: originalAuto!.sourceRefs,
    evidenceRefs: originalAuto!.evidenceRefs, learningSignal: originalAuto!.learningSignal,
    learningProvenance: originalAuto!.learningProvenance,
    kstarProvenance: source.provenance, captureKey,
  };
  return { f, source, closure, expectedOrigin, input, api, originalAuto: originalAuto! };
}

/** The naturally completed original auto route already saved the candidate.
 * Recover its authoritative metadata/receipt; no duplicate draft submission.
 * Full existing candidate/receipt snapshots remain the no-write baseline.
 */
async function readOriginalAutoReceipt(f: Awaited<ReturnType<typeof taskSourceFixture>>) {
  expect(f.source.provenance.sourceOrigin, 'genuine group origin prerequisite').toEqual(f.expectedOrigin);
  await expect(f.api.verifyKstarFormationCandidate(uid, f.input, { newWrite: true }))
    .resolves.toEqual(f.source.provenance);
  const owner = await import('../../../../src/main/features/recall/candidate-service');
  const store = await import('../../../../src/main/features/recall/store');
  const captureKey = f.input.captureKey!;
  const candidate = await owner.findCaptureCandidateReceipt(uid, captureKey);
  expect(candidate, 'SETUP: original receipt metadata must resolve its existing auto candidate').toEqual(f.originalAuto);
  const raw = await store.readRecallJsonRecord(uid, 'candidates', candidate!.id);
  const receipt = await store.readRecallJsonRecord(uid, 'capture-candidate-receipts', owner.candidateIdForCaptureKey(captureKey));
  const payloadDigest = f.api.kstarFormationPayloadDigest(f.input);
  const binding = { sourceRevision: f.source.provenance.sourceRevision, payloadDigest };
  expect(candidate, 'original draft save must deliver an unapproved scoped draft').toMatchObject({
    ownerId: uid, status: 'pending_review', proposalTarget: 'skill',
    kstarProvenance: { draftPendingReviewConfirmation: true, sourceOrigin: f.expectedOrigin,
      sourceRevision: f.source.provenance.sourceRevision }, spaceId: workspaceId,
    scopePolicy: { agentIds: [assistantId], workspaceIds: [workspaceId] },
    crystallizationGate: { level: 'confirm' },
  });
  expect(raw, 'actual original candidate binding must match the original payload').toMatchObject({
    id: candidate!.id, captureReceiptKeys: expect.arrayContaining([captureKey]),
    captureReceiptBindings: { [captureKey]: binding },
  });
  expect(receipt, 'actual independent receipt must match the same original binding').toMatchObject({
    ownerId: uid, captureKey, candidateId: candidate!.id, ...binding,
  });
  await expect(f.api.verifyKstarFormationCandidate(uid, candidate!)).resolves.toEqual(candidate!.kstarProvenance);
  expect(await (await import('../../../../src/main/features/group_chat/run_store')).readRun(uid, cid, f.f.run.run_id))
    .toEqual(f.f.run);
  expect(state.forbidden).toEqual([]);
  return { candidate: candidate!, raw: raw!, receipt: receipt!, captureKey, owner, store };
}

describe('learning source contract: original auto save and receipt metadata', () => {
  it('source contract baseline: original auto receipt metadata replay preserves the pending draft and original binding', async () => {
    const f = await taskSourceFixture();
    const saved = await readOriginalAutoReceipt(f);
    expect(await saved.owner.findCaptureCandidateReceipt(uid, saved.captureKey)).toEqual(saved.candidate);
    expect(await saved.store.readRecallJsonRecord(uid, 'candidates', saved.candidate.id)).toEqual(saved.raw);
    expect(await saved.store.readRecallJsonRecord(uid, 'capture-candidate-receipts',
      saved.owner.candidateIdForCaptureKey(saved.captureKey))).toEqual(saved.receipt);
    expect(state.forbidden).toEqual([]);
  });

  it('source contract required: original new-auto save persists the same required owner-derived contract in both receipt bindings', async () => {
    const f = await taskSourceFixture();
    const saved = await readOriginalAutoReceipt(f);
    // Expected schema only. The original auto owner already produced these
    // rows; the test never seeds a contract or retries a different payload.
    const expected = { version: 1, originRequired: true, sourceOrigin: f.expectedOrigin };
    expect(saved.raw, 'new automatic candidate must not look legacy merely because its contract is absent').toMatchObject({
      captureReceiptBindings: { [saved.captureKey]: { sourceContract: expected } },
    });
    expect(saved.receipt, 'independent original receipt must bind required presence and full origin').toMatchObject({ sourceContract: expected });
    expect(await saved.owner.readRecallCandidate(uid, saved.candidate.id)).toMatchObject({
      captureReceiptBindings: { [saved.captureKey]: { sourceContract: expected } },
    });
    expect(state.forbidden).toEqual([]);
  });

  it.each(['stripped', 'mismatched'] as const)(
    'source contract control: original final save rejects %s task origin without changing the existing auto candidate or receipt', async change => {
      const f = await taskSourceFixture();
      const saved = await readOriginalAutoReceipt(f);
      const beforeCandidates = await saved.owner.listRecallCandidates(uid);
      expect(beforeCandidates).toEqual([saved.candidate]);
      const bad = structuredClone(f.input);
      if (change === 'stripped') delete bad.kstarProvenance!.sourceOrigin;
      else bad.kstarProvenance!.sourceOrigin!.assistantId = 'different-source-assistant';
      // Adverse caller origin only. The original auto candidate stays present;
      // compare all its fields/receipt and the original card/Run after rejection.
      // A payload-conflict error alone is not an origin rejection for this test.
      await expect(saved.owner.saveRecallCandidate(uid, bad)).rejects.toThrow(/origin|scope/i);
      expect(await saved.owner.listRecallCandidates(uid)).toEqual(beforeCandidates);
      expect(await saved.store.readRecallJsonRecord(uid, 'candidates', saved.candidate.id)).toEqual(saved.raw);
      expect(await saved.store.readRecallJsonRecord(uid, 'capture-candidate-receipts',
        saved.owner.candidateIdForCaptureKey(saved.captureKey))).toEqual(saved.receipt);
      expect(await (await import('../../../../src/main/features/kstar/evolution-card'))
        .readEvolutionCard(uid, f.source.card.id)).toEqual(f.source.card);
      expect(await (await import('../../../../src/main/features/group_chat/run_store')).readRun(uid, cid, f.f.run.run_id))
        .toEqual(f.f.run);
      expect(state.forbidden).toEqual([]);
    });
});
