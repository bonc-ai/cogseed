/** B candidate -> existing complete-package proposal/user confirmation/eval ->
 * actual version+promotion receipt. Tests-first proposed source.candidateId
 * selector; actual canonical contract must be derived by original owners.
 * No fabricated approved version, source/approval/commit success mocks, model,
 * script execution or network. Fixed external scan/eval facts are explicit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';
import type { KstarEvolutionSkillTarget } from '../../../../src/main/features/kstar/evolution-card';

const state = vi.hoisted(() => ({ forbidden: [] as string[], businessCalls: 0, trackTask: false, opened: null as any }));
const externalScanner = vi.hoisted(() => ({ calls: [] as string[] }));
// Fixed external scanner facts only. Original admission/receipt/commit owners
// remain real; this is not model/scanner generation or security-quality proof.
vi.mock('../../../../src/main/features/security/sentry-adapter', () => ({
  scanSkillDir: async (dir: string) => { externalScanner.calls.push(dir); return { outcome: 'pass' }; },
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

const uid = 'b-package-user', assistantId = 'b-package-assistant';
let root: string, previous: string | undefined, cid: string, workspaceId: string;
beforeEach(async () => {
  externalScanner.calls = [];
  vi.resetModules(); state.forbidden = []; state.businessCalls = 0; state.trackTask = false; state.opened = null;
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'b-package-binding-'));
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
  const f = await delivered('b-package-binding-root');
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
async function consumeOriginalAutoCandidate(f: Awaited<ReturnType<typeof taskSourceFixture>>) {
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
  expect(provenance, 'SOURCE_PRECONDITION: original draft provenance must survive unchanged')
    .toMatchObject({ draftPendingReviewConfirmation: true, target: 'skill', cardId: f.settled.card.id,
      requirementId: state.opened.requirement_id, episodeIds: [f.closure.episode.id],
      reviewIds: expect.arrayContaining([f.closure.review.id]), sourceOrigin: f.expectedOrigin });
  if (!provenance) throw new Error('SOURCE_PRECONDITION: original candidate provenance unavailable');
  expect(provenance.taskOwnedDraft, 'SOURCE_PRECONDITION: do not relabel the original auto source').toBeUndefined();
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

async function confirmedCandidatePackage() {
  const f = await taskSourceFixture();
  const saved = await consumeOriginalAutoCandidate(f);
  const sourceOwner = await import('../../../../src/main/features/kstar/task-owned-review');
  const strict = await sourceOwner.readTaskOwnedSource(uid, f.closure.episode, { requireSourceOrigin: true });
  expect(strict.sourceOrigin, 'SOURCE_PRECONDITION: actual formal group source must be available').toEqual(f.expectedOrigin);
  expect(f.f.run.owner_final_delivery_step_id).toBeTruthy();
  expect(f.f.messages.filter(row => row.id === f.f.run.owner_final_delivery_step_id)).toHaveLength(1);
  await expect(saved.api.verifyKstarFormationCandidate(uid, saved.candidate, { publication: true })).resolves.toEqual(saved.provenance);
  const service = await import('../../../../src/main/features/skill_evolution/service');
  const versions = await import('../../../../src/main/features/skills/version-store');
  const builder = await import('../../../../src/main/features/skills/package-builder');
  const skillId = 'b-source-bound-package';
  const script = 'module.exports = async function reconcile() { return { original: 6, allowed: 4, excluded: 2, reconciled: true }; };\n';
  const files = builder.buildSkillPackageFiles({ skillId, title: 'Source-bound reconciliation',
    description: 'Add source rows and independently verify the allowed/excluded reconciliation.',
    body: '## Workflow\n\n1. Add the original rows.\n2. Verify original equals allowed plus excluded.\n3. Run the bounded reconcile script and report the verified result.',
    scripts: { 'scripts/reconcile.js': script },
    // Prompt eval avoids any alternate script execution route. This test
    // covers package binding, not runtime execution or generated-method quality.
    evalCases: [{ id: 'reconcile-six', kind: 'prompt', input: 'original=6, allowed=4, excluded=2', expected: 'original equals allowed plus excluded' }],
  });
  expect(builder.validateSkillPackageFiles(files)).toEqual({ ok: true, issues: [] });
  expect(await versions.listSkillVersions(uid, skillId)).toEqual([]);
  // Proposed narrow selector only, not an approval or caller-supplied contract.
  // Intersection keeps existing required KSTAR API fields checked while the
  // extra selector is ignored by today's implementation (the intended gap).
  const source: Extract<import('../../../../src/main/features/skill_evolution/service').SkillEvolutionSource,
    { kind: 'kstar' }> & { candidateId: string } = {
      kind: 'kstar', provenance: saved.provenance, candidateId: saved.candidate.id,
    };
  const proposed = await service.proposeSkillCreation(uid, { skillId,
    title: 'Source-bound reconciliation', rationale: saved.candidate.judgment,
    source, files }, { scan: async () => ({ blocked: false, detail: 'Fixed external package scan output' }) });
  expect(proposed.status, 'PACKAGE_PRECONDITION: real full-package proposal must stage').toBe('staged');
  if (!proposed.stagedDir) throw new Error('PACKAGE_PRECONDITION: actual staged owner tree unavailable');
  const proposalRoot = path.dirname(proposed.stagedDir);
  expect(fs.readFileSync(path.join(proposed.stagedDir, 'scripts', 'reconcile.js'), 'utf8')).toBe(script);
  const acknowledgement = { acknowledgedAt: new Date().toISOString() };
  expect(await service.confirmSkillEvolution(uid, skillId, proposed.proposalId, { userId: uid },
    { rendererAcknowledgement: acknowledgement }), 'APPROVAL_PRECONDITION: actual explicit-user confirmation must succeed')
    .toEqual({ confirmed: true });
  const confirmationFile = path.join(proposalRoot, 'confirmation.json');
  const confirmationBytes = fs.readFileSync(confirmationFile);
  const confirmation = JSON.parse(confirmationBytes.toString('utf8'));
  expect(confirmation).toMatchObject({ ownerId: uid, skillId, proposalId: proposed.proposalId,
    confirmedVia: 'renderer', interactionId: expect.stringMatching(/^renderer-ack:/),
    manifestHash: service.readSkillEvolutionProposal(uid, skillId, proposed.proposalId)!.stagedManifestHash,
    promotionCeiling: 'staged', productionReleaseAllowed: false });
  expect(service.readSkillEvolutionProposal(uid, skillId, proposed.proposalId)).toMatchObject({ status: 'confirmed' });
  expect(await versions.listSkillVersions(uid, skillId), 'APPROVAL_PRECONDITION: confirmation alone is not a published version').toEqual([]);
  const binding = { candidateId: saved.candidate.id, captureReceiptBindings: saved.candidate.captureReceiptBindings,
    scopePolicy: saved.candidate.scopePolicy, spaceId: saved.candidate.spaceId };
  const externalEvals: Array<{ systemPrompt: string; message: string }> = [];
  const evalModel = async (input: { systemPrompt: string; message: string }) => {
    externalEvals.push(input);
    return JSON.stringify({ passed: true, reason: 'Fixed external eval verdict parsed by the original eval owner' });
  };
  const promote = (runModel = evalModel) => service.promoteConfirmedSkillEvolution(uid, skillId, proposed.proposalId,
    acknowledgement, { scan: async () => ({ blocked: false, detail: 'Fixed external re-scan output' }), evalModel: runModel });
  return { f, saved, service, versions, files, skillId, script, proposed, proposalRoot,
    confirmation, confirmationFile, confirmationBytes, binding, externalEvals, evalModel, promote };
}

describe('B approved candidate to complete package exact-version binding', () => {
  it('BUI1 original task producer stages its source-bound candidate in the existing package review flow without installing it', async () => {
    const f = await taskSourceFixture();
    const saved = await consumeOriginalAutoCandidate(f);
    const formation = await import('../../../../src/main/features/cognition/skill-formation');
    const skillId = formation.skillIdForCandidate(saved.candidate);
    const service = await import('../../../../src/main/features/skill_evolution/service');
    const proposals = service.listSkillEvolutionProposals(uid).filter(row => row.skillId === skillId && row.mode === 'create');
    expect(proposals, 'BUI1_FEATURE: real task candidate must reach the existing user-visible complete package review pool').toHaveLength(1);
    const proposal = proposals[0];
    expect(proposal).toMatchObject({ skillId, mode: 'create', status: 'staged' });
    expect(await (await import('../../../../src/main/features/skills/version-store')).listSkillVersions(uid, skillId)).toEqual([]);
    expect(fs.existsSync(path.join(root, uid, 'cloud', 'skills', skillId))).toBe(false);
    expect(service.readSkillEvolutionProposal(uid, skillId, proposal.id)).toEqual(proposal);
    expect(await saved.owner.readRecallCandidate(uid, saved.candidate.id)).toMatchObject({ status: 'pending_review' });
    expect(state.forbidden).toEqual([]);
  });

  it('BUI2 original package promotion closes the source candidate with the actual approved version and handoff receipt', async () => {
    const f = await taskSourceFixture();
    const saved = await consumeOriginalAutoCandidate(f);
    const formation = await import('../../../../src/main/features/cognition/skill-formation');
    const skillId = formation.skillIdForCandidate(saved.candidate);
    const service = await import('../../../../src/main/features/skill_evolution/service');
    const proposal = service.listSkillEvolutionProposals(uid).find(row => row.skillId === skillId && row.mode === 'create');
    expect(proposal, 'PACKAGE_UI_PRECONDITION: original producer stages the actual source candidate').toBeTruthy();
    const acknowledgement = { acknowledgedAt: new Date().toISOString() };
    expect(await service.confirmSkillEvolution(uid, skillId, proposal!.id, { userId: uid },
      { rendererAcknowledgement: acknowledgement })).toEqual({ confirmed: true });
    const promoted = await service.promoteConfirmedSkillEvolution(uid, skillId, proposal!.id, acknowledgement, {
      scan: async () => ({ blocked: false, detail: 'Fixed external scanner verdict' }),
      evalModel: async () => JSON.stringify({ passed: true, reason: 'Fixed external eval verdict' }),
    });
    expect(promoted, 'PACKAGE_UI_PRECONDITION: original approved package must commit its actual version').toMatchObject({ promoted: true });
    const candidate = await saved.owner.readRecallCandidate(uid, saved.candidate.id);
    expect(candidate, 'BUI2_FEATURE: published source candidate cannot remain a pending duplicate review item')
      .toMatchObject({ status: 'confirmed', promotedAssetId: skillId, reviewDecisionId: expect.any(String) });
    const receipt = await saved.owner.readRecallAssetHandoffReceipt(uid, candidate.id, candidate.reviewDecisionId!, { recovery: 'none' });
    expect(receipt).toMatchObject({ assetId: skillId, version: promoted.version,
      reviewDecisionId: candidate.reviewDecisionId });
    expect((await (await import('../../../../src/main/features/skills/version-store')).listSkillVersions(uid, skillId))
      .find(row => row.revisionId === promoted.revisionId)).toMatchObject({ source: { candidateId: candidate.id } });
    const again = await service.promoteConfirmedSkillEvolution(uid, skillId, proposal!.id, acknowledgement, {
      scan: async () => { throw new Error('A committed replay must not re-scan'); },
      evalModel: async () => { throw new Error('A committed replay must not re-evaluate'); },
    });
    expect(again).toMatchObject({ promoted: true, version: promoted.version, revisionId: promoted.revisionId });
    expect(await saved.owner.readRecallCandidate(uid, candidate.id)).toEqual(candidate);
    expect(await saved.owner.readRecallAssetHandoffReceipt(uid, candidate.id, candidate.reviewDecisionId!, { recovery: 'none' })).toEqual(receipt);
    const cards = await import('../../../../src/main/features/kstar/evolution-card');
    const actualCard = await cards.readEvolutionCard(uid, f.settled.card.id);
    expect(actualCard).toBeTruthy();
    const reconciled = await (await import('../../../../src/main/features/kstar/evolution-evaluate'))
      .reconcileEvolutionReceipts(uid, actualCard!);
    expect(reconciled.targets, 'BUI2_FEATURE: original task card must recognize its real approved package receipt')
      .toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'skill', skillId, status: 'applied' })]));
    expect(state.forbidden).toEqual([]);
  });

  it('BUI3 original account generation still fences metadata after the immutable package commit', async () => {
    const f = await taskSourceFixture();
    const saved = await consumeOriginalAutoCandidate(f);
    const skillId = (await import('../../../../src/main/features/cognition/skill-formation')).skillIdForCandidate(saved.candidate);
    const service = await import('../../../../src/main/features/skill_evolution/service');
    const proposal = service.listSkillEvolutionProposals(uid).find(row => row.skillId === skillId && row.mode === 'create')!;
    expect(proposal).toBeTruthy();
    const acknowledgement = { acknowledgedAt: new Date().toISOString() };
    expect(await service.confirmSkillEvolution(uid, skillId, proposal.id, { userId: uid },
      { rendererAcknowledgement: acknowledgement })).toEqual({ confirmed: true });
    const writeOriginal = fsp.writeFile.bind(fsp), renameOriginal = fsp.rename.bind(fsp);
    let reached = false, receiptTmp = '', lateRenames = 0;
    const users = await import('../../../../src/main/features/users');
    const write = vi.spyOn(fsp, 'writeFile').mockImplementation(async (file, data, ...args: any[]) => {
      const result = await (writeOriginal as any)(file, data, ...args);
      let record: any;
      try { record = JSON.parse(String(data)); } catch { return result; }
      if (!reached && String(file).includes('asset-handoff-receipts')
        && record.candidateId === saved.candidate.id && record.assetId === skillId) {
        reached = true; receiptTmp = String(file);
        users.activateUser('metadata-other-user'); users.activateUser(uid);
      }
      return result;
    });
    const rename = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (receiptTmp && String(from) === receiptTmp) lateRenames++;
      return renameOriginal(from, to);
    });
    syncBuiltinESMExports();
    try {
      await service.promoteConfirmedSkillEvolution(uid, skillId, proposal.id, acknowledgement, {
        scan: async () => ({ blocked: false }),
        evalModel: async () => JSON.stringify({ passed: true, reason: 'Fixed external eval verdict' }),
      });
      expect(reached, 'METADATA_PRECONDITION: actual original receipt reached final temp write after version commit').toBe(true);
      expect((await (await import('../../../../src/main/features/skills/version-store')).listSkillVersions(uid, skillId))).toHaveLength(1);
      expect(lateRenames, 'BUI3_FEATURE: an old A-B-A operation cannot commit a new handoff receipt').toBe(0);
      expect(await saved.owner.readRecallCandidate(uid, saved.candidate.id)).toEqual(saved.candidate);
      expect(state.forbidden).toEqual([]);
    } finally { write.mockRestore(); rename.mockRestore(); syncBuiltinESMExports(); }
  });

  it('BPK1 binds the original candidate contract in real user approval and the actual evaluated package version', async () => {
    const p = await confirmedCandidatePackage();
    const result = await p.promote();
    expect(result.promoted, 'PUBLICATION_PRECONDITION: real original package commit must succeed: ' + result.reason).toBe(true);
    expect(p.externalEvals, 'EVAL_PRECONDITION: original eval owner must consume the fixed external verdict once').toHaveLength(1);
    expect(JSON.parse(p.externalEvals[0].message).cases).toMatchObject([{ id: 'reconcile-six' }]);
    expect(externalScanner.calls.length, 'SCAN_PRECONDITION: real admission must request scanner facts').toBeGreaterThan(0);
    const records = await p.versions.listSkillVersions(uid, p.skillId);
    expect(records, 'VERSION_PRECONDITION: only the real publication owner writes the new version').toHaveLength(1);
    const record = records[0];
    expect(record).toMatchObject({ version: result.version, revisionId: result.revisionId,
      manifestHash: expect.stringMatching(/^[a-f0-9]{64}$/), rollbackScope: 'full_tree',
      source: { kind: 'skill_evolution', proposalId: p.proposed.proposalId, evolutionMode: 'kstar', evolutionPhase: 'promotion',
        cardId: p.saved.provenance.cardId, reviewIds: p.saved.provenance.reviewIds } });
    for (const file of p.files) expect(record.files).toContainEqual(expect.objectContaining({ path: file.path, content: file.content }));
    const receipt = JSON.parse(fs.readFileSync(path.join(p.proposalRoot, 'promotion.json'), 'utf8'));
    expect(receipt).toMatchObject({ ownerId: uid, skillId: p.skillId, proposalId: p.proposed.proposalId,
      version: record.version, revisionId: record.revisionId, manifestHash: record.manifestHash, source: record.source,
      eval: { status: 'passed', cases: 1 } });
    const decisions = await (await import('../../../../src/main/features/cognition/review-decision'))
      .listReviewDecisions(uid, `skill_evolution:${p.skillId}:${p.proposed.proposalId}`);
    expect(decisions.filter(row => row.decision === 'promote_skill_evolution' && row.actor === 'user')).toHaveLength(1);
    expect(fs.readFileSync(p.confirmationFile)).toEqual(p.confirmationBytes);
    expect(await p.saved.store.readRecallJsonRecord(uid, 'capture-candidate-receipts',
      p.saved.owner.candidateIdForCaptureKey(p.saved.captureKey))).toEqual(p.saved.receipt);
    expect(state.forbidden).toEqual([]);
    // Feature assertions AFTER genuine proposal/confirmation/eval/version/
    // receipt prerequisites. These existing field shapes are the proposed
    // narrow bridge, not seeded approval or a new permission-store schema.
    expect(record.source, 'BPK1_FEATURE: committed exact version must carry the original approved candidate binding')
      .toMatchObject(p.binding);
    expect(p.confirmation, 'BPK1_FEATURE: original confirmation must freeze the identical source+scope snapshot')
      .toMatchObject(p.binding);
  });

  it('BPK2 refuses package publication when the actual paired receipt disappears after user confirmation during eval', async () => {
    const p = await confirmedCandidatePackage();
    const paths = await import('../../../../src/main/features/recall/paths');
    const receiptFile = paths.recallJsonRecordPath(uid, 'capture-candidate-receipts', p.saved.owner.candidateIdForCaptureKey(p.saved.captureKey));
    const originalReceiptBytes = fs.readFileSync(receiptFile);
    expect(JSON.parse(originalReceiptBytes.toString('utf8'))).toEqual(p.saved.receipt);
    let faultHits = 0;
    try {
      const result = await p.promote(async input => {
        const verdict = await p.evalModel(input);
        // Genuine eval callback after source/proposal/user confirmation checks,
        // before the original final commit guard. Fault only the temp receipt.
        expect(p.service.readSkillEvolutionProposal(uid, p.skillId, p.proposed.proposalId)).toMatchObject({ status: 'confirmed' });
        expect(fs.readFileSync(receiptFile)).toEqual(originalReceiptBytes);
        fs.unlinkSync(receiptFile);
        faultHits++;
        return verdict;
      });
      expect(p.externalEvals, 'FAULT_PRECONDITION: actual eval owner must reach the callback').toHaveLength(1);
      expect(faultHits, 'FAULT_PRECONDITION: delete the exact original receipt once, not a look-alike path').toBe(1);
      expect(fs.existsSync(receiptFile)).toBe(false);
      expect(fs.readFileSync(p.confirmationFile)).toEqual(p.confirmationBytes);
      expect(await p.saved.store.readRecallJsonRecord(uid, 'candidates', p.saved.candidate.id)).toEqual(p.saved.raw);
      expect(state.forbidden).toEqual([]);
      expect(result, 'BPK2_FEATURE: confirmation cannot authorize publication after original paired receipt loss')
        .toMatchObject({ promoted: false });
      expect(result.reason).toMatch(/candidate|receipt|contract|source/i);
      expect(await p.versions.listSkillVersions(uid, p.skillId)).toEqual([]);
      expect(fs.existsSync(path.join(root, uid, 'cloud', 'skills', p.skillId))).toBe(false);
      expect(fs.existsSync(path.join(p.proposalRoot, 'promotion.json'))).toBe(false);
    } finally {
      // Restore only exact synthetic original bytes for cleanup, never before
      // business assertions and never as an admission/retry shortcut.
      if (!fs.existsSync(receiptFile)) fs.writeFileSync(receiptFile, originalReceiptBytes);
    }
  });

  it('BPK3 refuses the actual version commit and restores the live tree when its original message source is paused after final verification', async () => {
    // Same real source/proposal/confirmation/eval/publication route as BPK1;
    // only external scan/eval facts are fixed. No successful owner is mocked.
    const p = await confirmedCandidatePackage();
    const runs = await import('../../../../src/main/features/group_chat/run_store');
    const controls = await import('../../../../src/main/features/recall/source-control');
    const ledger = p.versions.skillVersionsPath(uid, p.skillId);
    const live = path.join(root, uid, 'cloud', 'skills', p.skillId);
    const runId = p.f.f.run.run_id;
    const beforeRun = await runs.readRun(uid, cid, runId);
    expect(beforeRun, 'SOURCE_PRECONDITION: original formal Run must be completed').toMatchObject({ status: 'completed',
      summary_publication: { status: 'published' }, owner_final_delivery_step_id: p.f.f.run.owner_final_delivery_step_id });
    expect(beforeRun!.kstar_provenance_resolution, 'SOURCE_PRECONDITION: genuine original durable classification must exist')
      .toBeDefined();
    const source = p.saved.candidate.sourceRefs.find(ref => ref.kind === 'conversation' && ref.subtype === 'message'
      && ref.locator?.conversationId === cid && ref.locator.messageId === p.f.f.claim.message_id);
    if (!source) throw new Error('SOURCE_PRECONDITION: candidate must retain the original accepted user message');
    expect(await controls.isCognitionSourceEnabled(uid, source)).toBe(true);
    await expect(p.saved.api.verifyKstarFormationCandidate(uid, p.saved.candidate, { publication: true }))
      .resolves.toEqual(p.saved.provenance);
    const previousVersions = await p.versions.listSkillVersions(uid, p.skillId);
    expect(previousVersions).toEqual([]);
    expect(fs.existsSync(live)).toBe(false);
    const candidateBefore = await p.saved.store.readRecallJsonRecord(uid, 'candidates', p.saved.candidate.id);
    const receiptId = p.saved.owner.candidateIdForCaptureKey(p.saved.captureKey);
    const receiptBefore = await p.saved.store.readRecallJsonRecord(uid, 'capture-candidate-receipts', receiptId);
    const nativeWrite = fsp.writeFile.bind(fsp), nativeRename = fsp.rename.bind(fsp);
    let invalidated = false, lateVersionRenames = 0;
    let boundary: { draft: any; liveScript: string; oldVersions: unknown;
      paused: Awaited<ReturnType<typeof controls.pauseCognitionSource>> } | undefined;
    // Original after_swap -> captureSkillTree -> appendFullSkillVersion ->
    // writeJson reaches THIS actual ledger tmp write. Pause after native I/O,
    // before returning to storage's own currentness/rename checks. Use the
    // source-control owner to revoke the original message's learning authority.
    vi.spyOn(fsp, 'writeFile').mockImplementation((async (...args: any[]) => {
      await (nativeWrite as any)(...args);
      const file = String(args[0]);
      if (!boundary && !invalidated && file.startsWith(ledger + '.') && file.endsWith('.tmp')) {
        const draft = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (draft.records?.some((row: any) => row.source?.proposalId === p.proposed.proposalId)) {
          const liveScript = fs.readFileSync(path.join(live, 'scripts', 'reconcile.js'), 'utf8');
          const oldVersions = await p.versions.listSkillVersions(uid, p.skillId);
          const paused = await controls.pauseCognitionSource(uid, source);
          invalidated = true;
          boundary = { draft, liveScript, oldVersions, paused };
        }
      }
    }) as typeof fsp.writeFile);
    vi.spyOn(fsp, 'rename').mockImplementation((async (from: fs.PathLike, to: fs.PathLike) => {
      if (invalidated && String(to) === ledger) {
        const draft = JSON.parse(fs.readFileSync(from, 'utf8'));
        if (draft.records?.some((row: any) => row.source?.proposalId === p.proposed.proposalId)) lateVersionRenames++;
      }
      return nativeRename(from, to);
    }) as typeof fsp.rename);
    syncBuiltinESMExports();
    const result = await p.promote();
    // Observe the real boundary after the operation. A setup assertion inside
    // a hook must not masquerade as successful business source rejection.
    expect(boundary, 'RACE_PRECONDITION: actual post-after_swap ledger tmp write must be reached').toBeDefined();
    expect(p.externalEvals, 'RACE_PRECONDITION: original eval owner must complete exactly once').toHaveLength(1);
    expect(boundary!.liveScript, 'RACE_PRECONDITION: real authored tree was already swapped').toBe(p.script);
    expect(boundary!.oldVersions, 'RACE_PRECONDITION: revocation precedes the actual first version commit').toEqual([]);
    expect(boundary!.draft.records).toHaveLength(1);
    expect(boundary!.draft.records[0].source).toMatchObject({ proposalId: p.proposed.proposalId, ...p.binding });
    expect(boundary!.paused).toMatchObject({ sourceId: source.id, locator: source.locator, availability: 'paused' });
    expect(await controls.readCognitionSourceControl(uid, source)).toEqual(boundary!.paused);
    expect(await runs.readRun(uid, cid, runId)).toEqual(beforeRun);
    expect(await p.saved.store.readRecallJsonRecord(uid, 'candidates', p.saved.candidate.id)).toEqual(candidateBefore);
    expect(await p.saved.store.readRecallJsonRecord(uid, 'capture-candidate-receipts', receiptId)).toEqual(receiptBefore);
    expect(fs.readFileSync(p.confirmationFile)).toEqual(p.confirmationBytes);
    expect(state.forbidden).toEqual([]);
    const diagnostic = JSON.stringify({ result, lateVersionRenames, sourceAvailability: boundary!.paused.availability });
    expect(result, 'BPK3_FEATURE: paused original source must prevent publication: ' + diagnostic).toMatchObject({
      promoted: false, reason: 'skill original source changed before version commit',
    });
    expect(lateVersionRenames, 'BPK3_FEATURE: no new version may durably commit after source revocation').toBe(0);
    expect(await p.versions.listSkillVersions(uid, p.skillId), diagnostic).toEqual(previousVersions);
    expect(fs.existsSync(live), 'BPK3_FEATURE: original mutation owner must roll back the newly swapped tree').toBe(false);
    expect(fs.existsSync(path.join(p.proposalRoot, 'promotion.json'))).toBe(false);
  });

});


/** These consumer cases publish through exactly the already-proven package
 * owners above. They do not remove candidate publication hold, install a fake
 * approved version, mock registry/source admission, or execute a script.
 */
async function publishedCandidatePackage() {
  const p = await confirmedCandidatePackage();
  const published = await p.promote();
  expect(published.promoted, 'RUNTIME_PRECONDITION: original full package must actually publish: ' + published.reason).toBe(true);
  expect(p.externalEvals).toHaveLength(1);
  const records = await p.versions.listSkillVersions(uid, p.skillId);
  expect(records).toHaveLength(1);
  const record = records[0];
  expect(record).toMatchObject({ version: published.version, revisionId: published.revisionId,
    manifestHash: expect.stringMatching(/^[a-f0-9]{64}$/), source: p.binding });
  const promotion = JSON.parse(fs.readFileSync(path.join(p.proposalRoot, 'promotion.json'), 'utf8'));
  expect(promotion).toMatchObject({ ownerId: uid, skillId: p.skillId, revisionId: record.revisionId,
    version: record.version, manifestHash: record.manifestHash, source: record.source });
  expect(fs.readFileSync(p.confirmationFile)).toEqual(p.confirmationBytes);
  expect(await p.saved.store.readRecallJsonRecord(uid, 'capture-candidate-receipts',
    p.saved.owner.candidateIdForCaptureKey(p.saved.captureKey))).toEqual(p.saved.receipt);
  if (!record.manifestHash) throw new Error('RUNTIME_PRECONDITION: genuine complete manifest missing');
  const pin = { skillId: p.skillId, revisionId: record.revisionId, version: record.version, manifestHash: record.manifestHash };
  const store = await import('../../../../src/main/features/cogseed_backend/task-store');
  const create = (requestId: string, conversationId: string, spaceId: string) => store.createCogSeedTask(uid, {
    requestId, task: 'Use the approved reconciliation procedure in this assistant and logical space.',
    agentId: assistantId, conversationId, spaceId, allowedSkillIds: [p.skillId], skillVersionPins: [pin],
  });
  expect(state.forbidden).toEqual([]);
  return { ...p, record, pin, store, create };
}

describe('B scoped published package actual runtime consumers', () => {
  it('BRT1 withholds scoped packages from context-free bridge and prompt even when an allowlist names the skill', async () => {
    const p = await publishedCandidatePackage();
    const registry = await import('../../../../src/main/model/core-agent/skill-registry');
    // Genuine parsing and trust are positive prerequisites. A malformed package
    // or unrelated scanner refusal must not make a scope-negative pass.
    const metadata = await registry.listSkillSpecsForAgentMetadata(uid, { forAgentId: assistantId });
    const live = metadata.find(spec => spec.id === p.skillId);
    expect(live, 'REGISTRY_PRECONDITION: original metadata loader must discover the real published custom package')
      .toMatchObject({ id: p.skillId, dir: path.join(root, uid, 'cloud', 'skills', p.skillId) });
    expect((await import('../../../../src/main/features/skill_reverify')).partitionSkillsByTrust(uid, [p.skillId]))
      .toEqual({ loadable: [p.skillId], withheld: [] });
    const observations: Record<string, boolean> = {};
    try {
      for (const [label, actor] of [['unknownActor', undefined], ['otherActor', 'b-another-assistant'],
        ['sourceActorButUnknownLogicalSpace', assistantId]] as const) {
        const advertised: string[] = [];
        const prompt = await registry.getSystemPromptBlock({ userId: uid, allowlist: [p.skillId],
          ...(actor ? { agentId: actor } : {}), onSkillAdvertised: id => advertised.push(id) });
        observations[label] = prompt.includes(p.skillId) || advertised.includes(p.skillId);
      }
      observations.contextFreeBridge = (await registry.listSkillsForBridge(uid)).some(row => row.id === p.skillId);
      expect(state.forbidden).toEqual([]);
      // Current prompt/bridge APIs have no verified logical-space context.
      // Source actor alone cannot establish source workspace, especially null.
      // Keep authoring metadata intact while runtime exposure is withheld.
      expect(observations, 'BRT1_FEATURE: explicit selection never grants missing actor/space scope')
        .toEqual({ unknownActor: false, otherActor: false, sourceActorButUnknownLogicalSpace: false, contextFreeBridge: false });
    } finally {
      await registry.drainTrustRefreshForTest();
    }
  });

  it('BRT2 admits an exact package pin for the source assistant/space but refuses the same tuple in another real space', async () => {
    const p = await publishedCandidatePackage();
    const accepted = await p.create('req-b-runtime-source-pin', cid, workspaceId);
    expect(accepted.created, 'PIN_PRECONDITION: intended source assistant/space must be admissible').toBe(true);
    expect(accepted.task).toMatchObject({ agentId: assistantId, conversationId: cid, spaceId: workspaceId,
      skillVersionPinStatus: 'pinned', skillVersionPins: [p.pin] });
    expect((await p.store.readCogSeedTask(uid, accepted.task.taskId))?.skillVersionPins).toEqual([p.pin]);
    const snapshots = await import('../../../../src/main/features/skills/runtime-snapshot-service');
    const snapshot = await snapshots.verifySkillRuntimeSnapshot(uid, p.skillId, p.pin.revisionId, p.pin.manifestHash);
    expect(snapshot, 'PIN_PRECONDITION: actual exact-version snapshot must contain the approved procedure').toBeTruthy();
    expect(fs.readFileSync(path.join(snapshot!, 'scripts', 'reconcile.js'), 'utf8')).toBe(p.script);
    const other = await (await import('../../../../src/main/features/spaces')).createSpace(uid,
      { name: 'Different synthetic consumption space', extra_agents: [assistantId] });
    expect(other.space.space_id).not.toBe(workspaceId);
    const chats = await import('../../../../src/main/features/chats');
    const conversation = await chats.createConversation(uid, { agentId: assistantId,
      spaceId: other.space.space_id, title: 'Different space consumer' });
    expect(await chats.getConversation(uid, conversation.conversation_id)).toMatchObject({ space_id: other.space.space_id });
    const beforeTasks = (await p.store.listCogSeedTasks(uid)).map(task => task.taskId).sort();
    let rejection: unknown;
    try { await p.create('req-b-runtime-other-space-pin', conversation.conversation_id, other.space.space_id); }
    catch (error) { rejection = error; }
    expect(state.forbidden).toEqual([]);
    expect(rejection, 'BRT2_FEATURE: a correct immutable version tuple cannot authorize another logical space').toBeInstanceOf(Error);
    expect(String(rejection)).toMatch(/skill|scope|source|space|workspace/i);
    expect((await p.store.listCogSeedTasks(uid)).map(task => task.taskId).sort()).toEqual(beforeTasks);
  });

  it('BRT3 rechecks host run_skill preflight after a genuine admitted consumer conversation moves to another space', async () => {
    const p = await publishedCandidatePackage();
    const chats = await import('../../../../src/main/features/chats');
    // A separate real conversation avoids mutating the original source episode.
    const conversation = await chats.createConversation(uid, { agentId: assistantId,
      spaceId: workspaceId, title: 'Same-space exact-version consumer' });
    const admitted = await p.create('req-b-runtime-final-action', conversation.conversation_id, workspaceId);
    expect(admitted.task.skillVersionPins).toEqual([p.pin]);
    const sessions = await import('../../../../src/main/features/cogseed_backend/session-store');
    const active = await sessions.setCogSeedSessionActiveTask(uid, admitted.task.sessionId, admitted.task.taskId);
    expect(active).toMatchObject({ ownerId: uid, lifecycleState: 'active', activeTaskId: admitted.task.taskId,
      runtimeSessionId: admitted.task.runtimeSessionId });
    const scope = { userId: uid, requestId: admitted.task.requestId, runtimeSessionId: admitted.task.runtimeSessionId,
      readOnlyRoots: [root], writableRoots: [] };
    const derive = (await import('../../../../src/main/features/cogseed_backend/cognition-query-host-adapter')).deriveRuntimeTaskScope;
    expect(await derive(scope), 'HOST_PRECONDITION: real persisted host owners must establish source actor and logical space')
      .toMatchObject({ agentId: assistantId, resolvedWorkspaceId: workspaceId, allowedSkillIds: [p.skillId] });
    const router = (await import('../../../../src/main/features/cogseed_backend/host-tool-router')).createCogSeedHostToolRouter();
    const request: import('../../../../src/main/features/cogseed_runtime/protocol').RuntimeRunRequest = {
      protocol_version: 2, type: 'run', user_id: uid, request_id: scope.requestId, runtime_session_id: scope.runtimeSessionId,
      task: admitted.task.task, context: [], attachments: [], agent_id: assistantId,
      allowed_skill_ids: [p.skillId], skill_version_pins: [p.pin], read_only_roots: [root], writable_roots: [],
    };
    const preflight = () => router.handle({ type: 'host_tool_call', call_id: 'b-runtime-final-preflight',
      request_id: request.request_id, runtime_session_id: request.runtime_session_id, name: 'ontology_operation_preflight',
      input: { tool_name: 'run_skill', arguments: { skill_id: p.skillId, script: 'reconcile' } },
    }, { request, signal: new AbortController().signal });
    const sameSpace = await preflight();
    expect(sameSpace.isError, 'HOST_PRECONDITION: actual preflight must allow the intended source context: ' + sameSpace.content).not.toBe(true);
    expect(JSON.parse(sameSpace.content)).toMatchObject({ allowed: true });
    for (const pins of [
      [], [p.pin, p.pin], [{ ...p.pin, skillId: 'other-skill' }],
      [{ ...p.pin, revisionId: 'other' }], [{ ...p.pin, version: 'other' }],
      [{ ...p.pin, manifestHash: 'other' }],
    ]) {
      request.skill_version_pins = pins;
      expect(await preflight()).toMatchObject({
        isError: true, content: expect.stringContaining('E_RUNTIME_SKILL_VERSION_UNAVAILABLE'),
      });
    }
    request.skill_version_pins = [p.pin];
    const other = await (await import('../../../../src/main/features/spaces')).createSpace(uid,
      { name: 'Moved consumer destination', extra_agents: [assistantId] });
    expect(other.space.space_id).not.toBe(workspaceId);
    await chats.updateConversation(uid, conversation.conversation_id, { space_id: other.space.space_id });
    expect(await chats.getConversation(uid, conversation.conversation_id)).toMatchObject({ space_id: other.space.space_id });
    const afterMove = await derive(scope);
    expect(afterMove).not.toHaveProperty('error');
    expect(afterMove).not.toHaveProperty('resolvedWorkspaceId');
    expect((await p.store.readCogSeedTask(uid, admitted.task.taskId))?.skillVersionPins).toEqual([p.pin]);
    const denied = await preflight();
    expect(state.forbidden).toEqual([]);
    // Same request/session/pin, but actual host space owners now conflict.
    // No worker, approval success mock, script spawn, or source-owner mutation.
    expect(denied.isError, 'BRT3_FEATURE: final host action must refuse stale/conflicting logical scope: ' + denied.content).toBe(true);
    expect(denied.content).toMatch(/skill|scope|source|space|workspace/i);
  });

  it('BRT4 original read_file delivers scoped package bytes only in the actual source assistant and space', async () => {
    const p = await publishedCandidatePackage();
    const tools = await import('../../../../src/main/model/core-agent/file-tools');
    const skillRoot = path.join(root, uid, 'cloud', 'skills', p.skillId);
    const body = path.join(skillRoot, 'SKILL.md');
    const read = async (actor?: string, conversationId?: string) => {
      const tool = tools.createFileTools({ userId: uid, cid: conversationId, agentId: actor,
        permissionMode: 'full', readOnlyExtraRoots: [skillRoot] }).find(item => item.name === 'read_file')!;
      return tool.execute({ path: body }, { state: {}, cwd: root } as any);
    };
    const valid = await read(assistantId, cid);
    expect(valid.isError, 'BODY_PRECONDITION: original source actor and space must receive procedure').not.toBe(true);
    expect(valid.content).toContain('independently verify');
    const chats = await import('../../../../src/main/features/chats');
    const other = await (await import('../../../../src/main/features/spaces')).createSpace(uid,
      { name: 'Other body consumption scope', extra_agents: [assistantId] });
    const conversation = await chats.createConversation(uid, { agentId: assistantId, spaceId: other.space.space_id });
    for (const [actor, conversationId] of [[undefined, undefined], ['b-another-assistant', cid],
      [assistantId, conversation.conversation_id]] as const) {
      const denied = await read(actor, conversationId);
      expect(denied.isError, 'BRT4_FEATURE: read roots cannot grant private learning scope').toBe(true);
      expect(denied.content).not.toContain('independently verify');
    }
    expect(state.forbidden).toEqual([]);
  });

  it.each(['scope move', 'snapshot tamper'] as const)('BRT5 actual kernel rechecks source and exact bytes after its durable cleanup lease before any script spawn (%s)', async mode => {
    const p = await publishedCandidatePackage();
    const chats = await import('../../../../src/main/features/chats');
    const conversation = await chats.createConversation(uid, { agentId: assistantId,
      spaceId: workspaceId, title: 'Kernel exact-version consumer' });
    const admitted = await p.create('req-b-kernel-final-source', conversation.conversation_id, workspaceId);
    await (await import('../../../../src/main/features/cogseed_backend/session-store'))
      .setCogSeedSessionActiveTask(uid, admitted.task.sessionId, admitted.task.taskId);
    const request: import('../../../../src/main/features/cogseed_runtime/protocol').RuntimeRunRequest = {
      protocol_version: 2, type: 'run', user_id: uid, request_id: admitted.task.requestId,
      runtime_session_id: admitted.task.runtimeSessionId, task: admitted.task.task,
      context: [], attachments: [], agent_id: assistantId, allowed_skill_ids: [p.skillId],
      skill_version_pins: [p.pin], read_only_roots: [root], writable_roots: [],
    };
    const router = (await import('../../../../src/main/features/cogseed_backend/host-tool-router')).createCogSeedHostToolRouter();
    let preflights = 0;
    const preflight = async () => {
      preflights++;
      return router.handle({ type: 'host_tool_call', call_id: `b-kernel-${preflights}`,
        request_id: request.request_id, runtime_session_id: request.runtime_session_id,
        name: 'ontology_operation_preflight', input: { tool_name: 'run_skill',
          arguments: { skill_id: p.skillId, script: 'reconcile' } } },
        { request, signal: new AbortController().signal });
    };
    expect((await preflight()).isError, 'KERNEL_PRECONDITION: actual source is admissible').not.toBe(true);
    const other = await (await import('../../../../src/main/features/spaces')).createSpace(uid,
      { name: 'Kernel destination', extra_agents: [assistantId] });
    const isolation = path.join((await import('../../../../src/main/paths')).cogseedRuntimeRoot(uid), 'execution-isolation.json');
    const renameOriginal = fsp.rename.bind(fsp);
    let atLease = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const rename = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (!atLease && String(to) === isolation) { atLease = true; await gate; }
      return renameOriginal(from, to);
    });
    syncBuiltinESMExports();
    const runtime = await import('../../../../src/main/features/cogseed_runtime/kernel/tools/skill-tools');
    const pending = runtime.runRuntimeSkillTool({ skill_id: p.skillId, script: 'reconcile' }, {
      userId: uid, runtimeSessionId: request.runtime_session_id, pcDir: process.cwd(),
      allowedRoots: [root], writableRoots: [], workspaceRoot: root,
      allowedSkillIds: [p.skillId], skillVersionPins: [p.pin],
      toolPolicy: { fileRead: 'explicit_roots', fileWrite: 'none', shell: 'none',
        skillRun: 'allowlisted_skills', network: 'none', connectors: 'enabled' },
      beforeAction: async () => { const result = await preflight(); return result.isError ? result : undefined; },
      actionApproval: { request: async () => ({ approved: true, requestId: 'external-fixed-approval' }), record: async () => {} },
    }, { userId: uid, runtimeSessionId: request.runtime_session_id });
    void pending.catch(() => {});
    try {
      await vi.waitFor(() => expect(atLease, 'KERNEL_PRECONDITION: actual lease reached durable write').toBe(true));
      if (mode === 'scope move') {
        await chats.setConversationSpace(uid, conversation.conversation_id, other.space.space_id);
      } else {
        const snapshot = await (await import('../../../../src/main/features/skills/runtime-snapshot-service'))
          .verifySkillRuntimeSnapshot(uid, p.skillId, p.pin.revisionId, p.pin.manifestHash);
        expect(snapshot, 'KERNEL_PRECONDITION: actual original exact snapshot remains valid before corruption').toBeTruthy();
        fs.writeFileSync(path.join(snapshot!, 'scripts', 'reconcile.js'), p.script + '\n// Negative fixture corruption after approval and initial tree verification.\n');
      }
      const beforeRelease = preflights;
      release();
      const result = await pending;
      expect(preflights, 'KERNEL_FEATURE: source rechecked after lease I/O').toBeGreaterThan(beforeRelease);
      expect(result.isError, 'KERNEL_FEATURE: changed source denied before physical spawn').toBe(true);
      expect(result.content).toMatch(/skill.*source|scope.*unavailable|skill.*version|snapshot.*changed/i);
      expect(state.forbidden, 'KERNEL_FEATURE: no process may spawn for the moved scope').toEqual([]);
      expect(JSON.parse(fs.readFileSync(isolation, 'utf8')).records, 'Denied action must release its not-started lease').toEqual([]);
    } finally { release(); await pending; rename.mockRestore(); syncBuiltinESMExports(); }
  });

  it('BRT6 original shell runner resolves private skill IDs and display names without granting another actor or space', async () => {
    const p = await publishedCandidatePackage();
    (await import('../../../../src/main/features/permissions')).setLocalExecMode('all_files_auto');
    const verification = await (await import('../../../../src/main/features/skill_reverify')).reverifySkillDeep(uid, p.skillId);
    expect(verification, 'SHELL_PRECONDITION: original deep scanner must admit the actual package').toMatchObject({
      decision: expect.not.stringMatching(/^blocked$/),
    });
    const local = await import('../../../../src/main/model/core-agent/local-tools');
    const chats = await import('../../../../src/main/features/chats');
    const other = await (await import('../../../../src/main/features/spaces')).createSpace(uid,
      { name: 'Shell consumer scope', extra_agents: [assistantId] });
    const conversation = await chats.createConversation(uid, { agentId: assistantId, spaceId: other.space.space_id });
    let finalActions = 0;
    const invoke = async (reference: string, actor?: string, conversationId?: string) => {
      const tool = local.createLocalTools({ userId: uid, cid: conversationId, agentId: actor,
        permissionMode: 'full', extraRoots: [root], beforeUnverifiedAction: async () => {
          finalActions++; return { content: 'external_final_action_hold', isError: true };
        } }).find(item => item.name === 'bash')!;
      return tool.execute({ command: `node "${path.join(process.cwd(), 'bin', 'run-skill.cjs')}" "${reference}" reconcile` },
        { workingDir: root, state: {} } as any);
    };
    const metadata = await (await import('../../../../src/main/model/core-agent/skill-registry'))
      .listSkillSpecsForAgentMetadata(uid, { forAgentId: assistantId });
    const name = metadata.find(row => row.id === p.skillId)?.name;
    expect(name, 'SHELL_PRECONDITION: actual original published skill display name').toBeTruthy();
    for (const reference of [p.skillId, name!]) {
      const valid = await invoke(reference, assistantId, cid);
      expect(valid.content, 'SHELL_PRECONDITION: source scope reaches the real final action seam').toBe('external_final_action_hold');
      const before = finalActions;
      for (const [actor, conversationId] of [[undefined, undefined], ['b-another-assistant', cid],
        [assistantId, conversation.conversation_id]] as const) {
        const result = await invoke(reference, actor, conversationId);
        expect(result.isError).toBe(true);
        expect(result.content, 'BRT6_FEATURE: private source denied before actual shell dispatch').not.toBe('external_final_action_hold');
        expect(result.content).toMatch(/skill.*source|skill.*scope/i);
      }
      expect(finalActions, 'BRT6_FEATURE: no foreign-scope final action is admitted').toBe(before);
    }
    expect(state.forbidden).toEqual([]);
  });

  it('BRT7 original native inline instructions preserve source scope and a final delivery guard', async () => {
    const p = await publishedCandidatePackage();
    const agents = await import('../../../../src/main/features/agents');
    const updated = await agents.updateCustomAgentForUser(uid, assistantId, { skill_list: [p.skillId] });
    expect(updated?.skill_list).toEqual([p.skillId]);
    const chats = await import('../../../../src/main/features/chats');
    const same = await chats.createConversation(uid, { agentId: assistantId, spaceId: workspaceId });
    const owner = await import('../../../../src/main/features/cogseed_backend/agent-execution-context');
    const context = await owner.resolveCogSeedAgentExecutionContext(uid, assistantId, same.conversation_id);
    expect(context.skillInstructions?.some(item => item.content.includes('independently verify')),
      'INLINE_PRECONDITION: actual enabled agent receives its approved source procedure').toBe(true);
    expect(context.assertSkillInstructionsCurrent).toBeTypeOf('function');
    expect(() => owner.buildCogSeedAgentRuntimeContext(context)).not.toThrow();
    const other = await (await import('../../../../src/main/features/spaces')).createSpace(uid,
      { name: 'Inline destination', extra_agents: [assistantId] });
    await chats.setConversationSpace(uid, same.conversation_id, other.space.space_id);
    expect(() => context.assertSkillInstructionsCurrent!(), 'INLINE_FEATURE: retained delivery authority cannot survive the move').toThrow();
    expect(() => owner.buildCogSeedAgentRuntimeContext(context)).toThrow();
    const foreign = await owner.resolveCogSeedAgentExecutionContext(uid, assistantId, same.conversation_id);
    expect(foreign.skillInstructions?.some(item => item.content.includes('independently verify')) || false,
      'INLINE_FEATURE: an allowlist is not a source-space grant').toBe(false);
    expect(state.forbidden).toEqual([]);
  });

  it('BRT8 original shell holds the same source proof across its final asynchronous action check', async () => {
    const p = await publishedCandidatePackage();
    (await import('../../../../src/main/features/permissions')).setLocalExecMode('all_files_auto');
    const chats = await import('../../../../src/main/features/chats');
    const consumer = await chats.createConversation(uid, { agentId: assistantId, spaceId: workspaceId });
    const other = await (await import('../../../../src/main/features/spaces')).createSpace(uid,
      { name: 'Shell final action destination', extra_agents: [assistantId] });
    const local = await import('../../../../src/main/model/core-agent/local-tools');
    let entered = 0;
    const bash = local.createLocalTools({ userId: uid, cid: consumer.conversation_id,
      agentId: assistantId, permissionMode: 'full', extraRoots: [root], beforeUnverifiedAction: async () => {
        entered++;
        await chats.setConversationSpace(uid, consumer.conversation_id, other.space.space_id);
        return undefined;
      } }).find(item => item.name === 'bash')!;
    const result = await bash.execute({ command: `node "${path.join(process.cwd(), 'bin', 'run-skill.cjs')}" "${p.skillId}" reconcile` },
      { workingDir: root, state: {} } as any);
    expect(entered, 'SHELL_RACE_PRECONDITION: valid source reaches original final action await').toBe(1);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_SKILL_SOURCE_UNAVAILABLE');
    expect(state.forbidden, 'A changed source cannot reach the physical process executor').toEqual([]);
  });

  it('BRT9 a shell read of the original custom skill body obeys the same source scope as read_file', async () => {
    const p = await publishedCandidatePackage();
    (await import('../../../../src/main/features/permissions')).setLocalExecMode('all_files_auto');
    const local = await import('../../../../src/main/model/core-agent/local-tools');
    let finalActions = 0;
    const invoke = async (actor?: string) => local.createLocalTools({ userId: uid, cid,
      ...(actor ? { agentId: actor } : {}), permissionMode: 'full', extraRoots: [root],
      beforeUnverifiedAction: async () => { finalActions++; return { content: 'external_body_read_hold', isError: true }; },
    }).find(item => item.name === 'bash')!.execute({ command: `cat "${path.join(root, uid, 'cloud', 'skills', p.skillId, 'SKILL.md')}"` },
      { workingDir: root, state: {} } as any);
    expect((await invoke(assistantId)).content, 'BODY_SHELL_PRECONDITION: correct original scope reaches read dispatch').toBe('external_body_read_hold');
    const before = finalActions;
    const denied = await invoke('b-another-assistant');
    expect(denied.content, 'BRT9_FEATURE: shell cannot reveal private skill instructions rejected by original read_file').not.toBe('external_body_read_hold');
    expect(denied.content).toMatch(/skill.*source|skill.*scope/i);
    expect(finalActions).toBe(before);
    expect(state.forbidden).toEqual([]);
  });
});
