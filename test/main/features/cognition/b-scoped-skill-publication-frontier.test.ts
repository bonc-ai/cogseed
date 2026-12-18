/** Group submit, terminal, task review and paired candidate receipt use the
 * original owners. A source-scoped draft must stay out of the unscoped writer.
 * Complete-package publication is covered by b-published-source-admission.
 * Model outputs and external scan results are fixtures.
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
import type { KstarEvolutionSkillTarget } from '../../../../src/main/features/kstar/evolution-card';

const state = vi.hoisted(() => ({ forbidden: [] as string[], businessCalls: 0, trackTask: false, opened: null as any }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
// Exercise the real staging path without dispatching the external scanner.
vi.mock('../../../../src/main/features/security/sentry-adapter', async original => ({
  ...await original<typeof import('../../../../src/main/features/security/sentry-adapter')>(),
  scanSkillDir: async (dir: string) => {
    expect(fs.existsSync(path.join(dir, 'SKILL.md'))).toBe(true);
    return { outcome: 'pass' };
  },
}));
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

const uid = 'b-frontier-user', assistantId = 'b-frontier-assistant';
let root: string, previous: string | undefined, cid: string, workspaceId: string;
beforeEach(async () => {
  vi.resetModules(); state.forbidden = []; state.businessCalls = 0; state.trackTask = false; state.opened = null;
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'b-skill-frontier-'));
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
  const f = await delivered('b-skill-frontier-root');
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
  // The fixed external review closes the requirement and schedules the
  // original auto evolution. Wait for THIS requirement/card's natural durable
  // settlement and consume its actual candidate; do not capture/save a second
  // taskOwnedDraft with a different payload under the same capture key.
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
  // Preserve every actual attempt and the original auto-produced candidate.
  // No re-capture, second save, stop-as-join, record rewrite or grant reset.
  const expectedOrigin = { version: 1, kind: 'task', conversationId: cid, assistantId, workspaceId,
    taskId: state.opened.task_id,
    requirementId: state.opened.requirement_id, episodeIds: [closure.episode.id] };
  return { f, closure, expectedOrigin, settled };
}

/** Consume the original auto route's actual candidate and independent receipt.
 * No new proposal payload is constructed or submitted. A missing producer row
 * is a source/setup failure, never a fallback to a synthetic second draft.
 */
async function consumeOriginalTaskCandidate(f: Awaited<ReturnType<typeof taskSourceFixture>>) {
  const targets = f.settled.card.targets.filter((target): target is KstarEvolutionSkillTarget =>
    target.kind === 'skill' && target.mode === 'create');
  expect(targets, 'SOURCE_PRECONDITION: original auto route must publish one create-target receipt').toHaveLength(1);
  const target = targets[0];
  if (!target) throw new Error('SOURCE_PRECONDITION: original auto create target unavailable');
  const owner = await import('../../../../src/main/features/recall/candidate-service');
  const store = await import('../../../../src/main/features/recall/store');
  const api = await import('../../../../src/main/features/recall/kstar-formation-provenance');
  const candidate = await owner.readRecallCandidate(uid, target.proposalId);
  const provenance = candidate.kstarProvenance;
  expect(candidate, 'SOURCE_PRECONDITION: read actual auto candidate, not a replacement task-owned payload')
    .toMatchObject({ id: target.proposalId, ownerId: uid, status: 'pending_review', proposalTarget: 'skill',
      spaceId: workspaceId, scopePolicy: { agentIds: [assistantId], workspaceIds: [workspaceId] } });
  expect(provenance, 'SOURCE_PRECONDITION: original task provenance must survive unchanged')
    .toMatchObject({ draftPendingReviewConfirmation: true, target: 'skill', cardId: f.settled.card.id,
      requirementId: state.opened.requirement_id, episodeIds: [f.closure.episode.id],
      reviewIds: expect.arrayContaining([f.closure.review.id]), sourceOrigin: f.expectedOrigin });
  if (!provenance) throw new Error('SOURCE_PRECONDITION: original candidate provenance unavailable');
  expect(provenance.approvalMode, 'SOURCE_PRECONDITION: pending review is not automatic approval').toBeUndefined();
  const captureKey = candidate.captureKey;
  if (!captureKey) throw new Error('SOURCE_PRECONDITION: original candidate capture key unavailable');
  expect(captureKey, 'SOURCE_PRECONDITION: actual saved key must match actual saved provenance')
    .toBe(api.kstarFormationCaptureKey(provenance));
  const raw = await store.readRecallJsonRecord(uid, 'candidates', candidate.id);
  // Read the independent receipt directly before any fallback-capable lookup.
  const receipt = await store.readRecallJsonRecord(uid, 'capture-candidate-receipts', owner.candidateIdForCaptureKey(captureKey));
  const binding = candidate.captureReceiptBindings?.[captureKey];
  if (!raw || !receipt || !binding) throw new Error('SOURCE_PRECONDITION: original candidate/paired receipt binding unavailable');
  expect(binding.sourceRevision, 'SOURCE_PRECONDITION: original binding must match original source revision').toBe(provenance.sourceRevision);
  expect(binding.payloadDigest, 'SOURCE_PRECONDITION: preserve original payload digest, never manufacture another input').toMatch(/^[a-f0-9]{64}$/);
  const canonical = await import('../../../../src/main/features/recall/learning-source-origin');
  const contract = canonical.normalizeAutomaticLearningSourceContract(binding.sourceContract);
  expect(contract, 'SOURCE_PRECONDITION: actual auto binding must retain the full canonical contract')
    .toEqual({ version: 1, originRequired: true, sourceOrigin: f.expectedOrigin });
  expect(raw, 'SOURCE_PRECONDITION: raw original candidate must retain the exact binding')
    .toMatchObject({ id: candidate.id, ownerId: uid, captureReceiptKeys: expect.arrayContaining([captureKey]),
      captureReceiptBindings: { [captureKey]: binding } });
  expect(receipt, 'SOURCE_PRECONDITION: independent original receipt must match key, candidate, revision, payload and contract')
    .toMatchObject({ ownerId: uid, captureKey, candidateId: candidate.id,
      sourceRevision: binding.sourceRevision, payloadDigest: binding.payloadDigest, sourceContract: contract });
  expect(canonical.normalizeAutomaticLearningSourceContract(receipt.sourceContract)).toEqual(contract);
  expect(await owner.findCaptureCandidateReceipt(uid, captureKey)).toMatchObject({ id: candidate.id });
  expect(await (await import('../../../../src/main/features/group_chat/run_store')).readRun(uid, cid, f.f.run.run_id))
    .toEqual(f.f.run);
  expect(state.forbidden).toEqual([]);
  return { candidate, raw, receipt, captureKey, owner, store, api, provenance };
}

describe('B scoped Skill publication frontier from a genuine group task', () => {
  it('holds the source-bound candidate at the unscoped publication gate', async () => {
    const f = await taskSourceFixture();
    const saved = await consumeOriginalTaskCandidate(f);

    // Independently prove the REAL formal producer and strict source. No test
    // fills a pointer, Run status, episode membership or approval metadata.
    const formalId = f.f.run.owner_final_delivery_step_id;
    expect(formalId, 'SOURCE_PRECONDITION: original formal F pointer is required').toBeTruthy();
    const formalRows = f.f.messages.filter(row => row.id === formalId);
    expect(formalRows, 'SOURCE_PRECONDITION: original formal F must resolve uniquely').toHaveLength(1);
    expect(formalRows[0]).toMatchObject({ from: assistantId, run_id: f.f.run.run_id, turn_end: true,
      source_scope: { version: 1, assistant_id: assistantId, workspace_id: workspaceId } });
    const sourceOwner = await import('../../../../src/main/features/kstar/task-owned-review');
    const strict = await sourceOwner.readTaskOwnedSource(uid, f.closure.episode, { requireSourceOrigin: true });
    expect(strict.sourceOrigin, 'SOURCE_PRECONDITION: strict original source must resolve before B feature gate')
      .toEqual(f.expectedOrigin);
    const locator = await import('../../../../src/main/features/recall/source-locator');
    const formalRef = locator.cognitionMessageSourceRef(cid, formalRows[0]);
    expect(strict.sourceRefs.some(ref => ref.id === formalRef.id),
      'SOURCE_PRECONDITION: strict source must retain original formal F').toBe(true);

    const canonical = await import('../../../../src/main/features/recall/learning-source-origin');
    const expectedContract = canonical.normalizeAutomaticLearningSourceContract({ version: 1,
      originRequired: true, sourceOrigin: strict.sourceOrigin });
    expect(saved.raw, 'SOURCE_PRECONDITION: actual candidate must contain owner-derived canonical contract')
      .toMatchObject({ captureReceiptBindings: { [saved.captureKey]: { sourceContract: expectedContract } } });
    expect(saved.receipt.sourceContract,
      'SOURCE_PRECONDITION: independent original receipt must contain the same canonical contract').toEqual(expectedContract);
    // Verify the original source independently before testing the scope gate.
    await expect(saved.api.verifyKstarFormationCandidate(uid, saved.candidate, { publication: true }))
      .resolves.toEqual(saved.provenance);

    const formation = await import('../../../../src/main/features/cognition/skill-formation');
    const versions = await import('../../../../src/main/features/skills/version-store');
    const decisions = await import('../../../../src/main/features/cognition/review-decision');
    const skillId = formation.skillIdForCandidate(saved.candidate);
    expect(await versions.listSkillVersions(uid, skillId)).toEqual([]);
    const beforeDecisions = await decisions.listReviewDecisions(uid, `recall_candidate:${saved.candidate.id}`);
    const { withCognitionTransition } = await import('../../../../src/main/features/cognition_bridge');
    const observed = await withCognitionTransition(uid, async () => {
      try {
        // Original exact-user branch, no mock successful admission. This is the
        // real first feature gate, not a completed confirmation/publication.
        await saved.owner.assertSkillCandidatePublication(uid, saved.candidate, { actor: 'user' });
        return { allowed: true };
      } catch (error) {
        return { allowed: false, reason: error instanceof Error ? error.message : String(error) };
      }
    });
    expect(await saved.store.readRecallJsonRecord(uid, 'candidates', saved.candidate.id)).toEqual(saved.raw);
    expect(await saved.store.readRecallJsonRecord(uid, 'capture-candidate-receipts',
      saved.owner.candidateIdForCaptureKey(saved.captureKey))).toEqual(saved.receipt);
    expect(await versions.listSkillVersions(uid, skillId)).toEqual([]);
    expect(await decisions.listReviewDecisions(uid, `recall_candidate:${saved.candidate.id}`)).toEqual(beforeDecisions);
    expect(state.forbidden).toEqual([]);
    expect(observed, 'B_FEATURE_FRONTIER: real scoped source is ready; original publication gate result=' + JSON.stringify(observed))
      .toEqual({ allowed: false, reason: 'SKILL scope is not enforced by runtime; publication refused' });
  });
});
