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

const uid = 'b-source-use-user', assistantId = 'b-source-use-assistant';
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

async function confirmedCandidatePackage() {
  const f = await taskSourceFixture();
  const saved = await consumeOriginalTaskCandidate(f);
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

describe('B original published source admission', () => {
  it('BSU1 allows the genuine approved source context after an original candidate edit and rejects unknown or different actor/space', async () => {
    const p = await publishedCandidatePackage();
    const api = await import('../../../../src/main/features/skills/learning-source-admission');
    const context = await api.captureSkillUseContext(uid, cid, assistantId);
    expect(context).toMatchObject({ agentId: assistantId, resolvedWorkspaceId: workspaceId });
    const initial = await api.assertSkillVersionUse(uid, p.skillId, p.record, context);
    expect(initial.kind, 'USE_PRECONDITION: genuine original frozen approval/source must be usable').toBe('scoped');
    expect(() => initial.assertCurrent()).not.toThrow();
    // Publication now terminalizes the candidate. The authoring API must
    // refuse edits. Simulate later storage drift independently to prove the
    // approved package still reads its original immutable source snapshot.
    const summary = 'Changed label after package approval';
    await expect(p.saved.owner.updateRecallCandidate(uid, p.saved.candidate.id, { ...p.saved.candidate, summary }))
      .rejects.toThrow('recall candidate is terminal');
    await p.saved.store.updateRecallJsonRecord(uid, 'candidates', p.saved.candidate.id, current => ({ ...current!, summary }));
    expect((await p.saved.owner.readRecallCandidate(uid, p.saved.candidate.id)).summary).toBe(summary);
    expect(await p.versions.listSkillVersions(uid, p.skillId)).toEqual([p.record]);
    const freshContext = await api.captureSkillUseContext(uid, cid, assistantId);
    const current = await api.assertSkillVersionUse(uid, p.skillId, p.record, freshContext);
    expect(current.kind, 'BSU1_FEATURE: current whole-candidate hash is not the frozen skill approval').toBe('scoped');
    expect(() => current.assertCurrent()).not.toThrow();
    const registry = await import('../../../../src/main/model/core-agent/skill-registry');
    try {
      const prompt = await registry.getSystemPromptBlock({ userId: uid, agentId: assistantId,
        allowlist: [p.skillId], skillUseContext: freshContext });
      expect(prompt, 'BSU1_FEATURE: correct source context must reach the actual registry prompt').toContain(p.skillId);
    } finally { await registry.drainTrustRefreshForTest(); }
    for (const deniedContext of [{}, { ...freshContext, agentId: 'another-source-assistant' },
      { ...freshContext, resolvedWorkspaceId: null, workspaceId: undefined }]) {
      await expect(api.assertSkillVersionUse(uid, p.skillId, p.record, deniedContext)).rejects.toThrow(/scope|actor|space|source/i);
    }
    expect(state.forbidden).toEqual([]);
  });

  it('BSU2 rejects changed original receipt sourcePayload while all digest/proof fields and frozen approval remain intact', async () => {
    const p = await publishedCandidatePackage();
    const api = await import('../../../../src/main/features/skills/learning-source-admission');
    const context = await api.captureSkillUseContext(uid, cid, assistantId);
    const baseline = await api.assertSkillVersionUse(uid, p.skillId, p.record, context);
    expect(baseline.kind, 'USE_PRECONDITION: actual published source must pass before fault injection').toBe('scoped');
    baseline.assertCurrent();
    const receiptId = p.saved.owner.candidateIdForCaptureKey(p.saved.captureKey);
    const before = await p.saved.store.readRecallJsonRecord(uid, 'capture-candidate-receipts', receiptId);
    expect(before?.sourcePayload, 'PAYLOAD_PRECONDITION: independent actual save must retain its original hash inputs')
      .toMatchObject({ proposalTarget: 'skill', summary: expect.any(String) });
    const sourcePayload = before!.sourcePayload as Record<string, unknown>;
    const changed = await p.saved.store.updateRecallJsonRecord(uid, 'capture-candidate-receipts', receiptId, current => {
      if (!current) throw new Error('PAYLOAD_PRECONDITION: original receipt disappeared');
      return { ...current, sourcePayload: { ...sourcePayload, summary: 'Changed original payload without changing its recorded digest' } };
    });
    expect(changed.payloadDigest).toBe(before!.payloadDigest);
    expect(changed.kstarProvenance).toEqual(before!.kstarProvenance);
    expect(changed.sourceContract).toEqual(before!.sourceContract);
    expect(changed.sourcePayload).not.toEqual(before!.sourcePayload);
    expect(await p.versions.listSkillVersions(uid, p.skillId)).toEqual([p.record]);
    expect(fs.readFileSync(p.confirmationFile)).toEqual(p.confirmationBytes);
    expect(() => baseline.assertCurrent(), 'BSU2_FEATURE: original receipt fault invalidates the outstanding sync fence').toThrow();
    await expect(api.assertSkillVersionUse(uid, p.skillId, p.record,
      await api.captureSkillUseContext(uid, cid, assistantId)))
      .rejects.toThrow(/payload|digest|source|receipt/i);
    expect(state.forbidden).toEqual([]);
  });
});
