import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { UID, seedKstarFormation, ruleProposal } from '../../../helpers/kstar-formation-fixture';

const state = vi.hoisted(() => ({ generation: 0, routes: [{ provider: 'fixture', model: 'configured' }], calls: [] as any[], response: '', during: undefined as undefined | (() => Promise<void>), duringSelection: undefined as undefined | (() => Promise<void>), agentNames: {} as Record<string, string> }));
vi.mock('../../../../src/main/model/core-agent/session-store', () => ({ captureSessionAccountGuard: () => {
  const generation = state.generation;
  return () => { if (state.generation !== generation) throw new Error('session account generation changed'); };
} }));
vi.mock('../../../../src/main/features/recall/capture-model-selection', () => ({ resolveRecallCaptureModelCandidates: async () => { await state.duringSelection?.(); return state.routes; } }));
vi.mock('../../../../src/main/features/recall/capture-model-routing', () => ({ runRecallCaptureModel: async (_uid: string, options: any) => {
  if (!await options.shouldContinue()) throw new Error('source_changed');
  state.calls.push(options);
  const response = state.response;
  await state.during?.();
  return { result: { text: response, meta: {} } };
} }));
let tmp: string, previous: string | undefined;
beforeEach(async () => {
  vi.resetModules(); state.generation = 0; state.calls = []; state.routes = [{ provider: 'fixture', model: 'configured' }]; state.during = undefined; state.duringSelection = undefined; state.agentNames = {};
  state.response = JSON.stringify({ outcome: 'worse_than_expected', attribution: 'rule_gap', deltaR: 'unknown', deltaA: 'unknown', reason: 'Verification was missed in the report.', confidence: 0.9, needsConfirmation: false, lesson: 'Verify the report sections against the requested checklist before delivery.' });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kstar-task-owned-')); previous = process.env.COGSEED_WORKSPACE_ROOT; process.env.COGSEED_WORKSPACE_ROOT = tmp;
  const agents = await import('../../../../src/main/features/agents');
  const getRuntimeSpec = agents.getAgentRuntimeSpecForUser;
  vi.spyOn(agents, 'getAgentRuntimeSpecForUser').mockImplementation(async (uid, id) => state.agentNames[id]
    ? { ...await getRuntimeSpec(uid, id), agent_id: id, name: state.agentNames[id] } as Awaited<ReturnType<typeof getRuntimeSpec>>
    : getRuntimeSpec(uid, id));
  await (await import('../../../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(UID, { enabled: false });
});
afterEach(() => { vi.restoreAllMocks(); if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous; fs.rmSync(tmp, { recursive: true, force: true }); });

async function seedOwnerOntologyMd() {
  const { createOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
  await createOntologyMd(UID, {
    id: 'owner-personal',
    title: 'Owner Personal Ontology',
    scope: 'personal',
    access: 'owner_only',
  });
}

function mdDraftResponse(reviewId: string, episodeId: string, ontologyId = 'owner-personal') {
  return {
    ontologyId,
    summary: '补充交付前核对规则',
    evidence: [`kstar-review:${reviewId}`, `kstar-episode:${episodeId}`],
    mutation: {
      kind: 'upsertRule',
      title: 'Include verification',
      condition: '交付报告前',
      body: 'Always include the verification section before delivery.',
    },
  };
}

describe('task-owned review and draft continuation', () => {
  it('never turns an operational hold into AAR learning even with a nonzero delta', async () => {
    const f = await seedKstarFormation({ grant: false });
    const { closeKstarRequirement } = await import('../../../../src/main/features/kstar/requirement-closure');
    const result = await closeKstarRequirement(UID, { requirementId: f.requirement.id, settledReview: { ...f.review,
      reason: 'Model work held: background_learning_disabled. Deterministic forecast measurements retained.', lesson: undefined, deltaA: 0.5 } });
    expect(result.aar?.lesson).not.toContain('Model work held');
    expect(result.aar?.candidateSeed).toBeUndefined();
  });
  it('uses the existing configured API and budget owner while generic Recall stays disabled', async () => {
    const f = await seedKstarFormation({ grant: false });
    const api = await import('../../../../src/main/features/kstar/task-owned-review');
    const allowance = await api.prepareTaskOwnedReview(UID, f.episode);
    const { inferKstarReview } = await import('../../../../src/main/features/kstar/review-inference');
    const result = await inferKstarReview(UID, f.episode, { taskOwnedReview: allowance });
    expect(result.inferenceMethod).toBe('model'); expect(result.review.lesson).toContain('checklist');
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toMatchObject({ modelCandidates: state.routes, budget: { stage: 'evolution' } });
    expect(state.calls[0].jobContext).toBeUndefined(); expect(state.calls[0].cliContext).toBeUndefined();
    expect((await (await import('../../../../src/main/features/recall/capture-settings')).readRecallCaptureSettings(UID)).enabled).toBe(false);
  });
  it('holds without a configured route and never invokes CLI fallback', async () => {
    const f = await seedKstarFormation({ grant: false }); state.routes = [];
    const api = await import('../../../../src/main/features/kstar/task-owned-review');
    await expect(api.prepareTaskOwnedReview(UID, f.episode)).rejects.toThrow('task_review_model_not_configured');
    expect(state.calls).toHaveLength(0);
  });
  it.each(['cancelled', 'exhausted', 'source paused', 'source denied', 'historical task deny', 'missing source'])('does not send %s task evidence to any model', async kind => {
    const f = await seedKstarFormation({ grant: false });
    const store = await import('../../../../src/main/features/kstar/episode-store');
    if (kind === 'cancelled' || kind === 'exhausted') await store.replaceKstarJsonRecord(UID, 'episodes', { ...f.episode,
      r: { ...f.episode.r, ...(kind === 'cancelled' ? { status: 'cancelled' } : { failureCode: 'model_call_limit' }) } });
    if (kind === 'source paused') await (await import('../../../../src/main/features/recall/source-control')).pauseCognitionSource(UID, f.source);
    if (kind === 'source denied') {
      const rows = fs.readFileSync(f.layout.messageFile, 'utf8').trim().split('\n').map(x => JSON.parse(x));
      rows[0].task_learning_unresolved = true; fs.writeFileSync(f.layout.messageFile, rows.map(x => JSON.stringify(x)).join('\n') + '\n');
    }
    if (kind === 'historical task deny') {
      const controls = await import('../../../../src/main/features/recall/source-control');
      const record = await controls.pauseCognitionSource(UID, f.source);
      const store = await import('../../../../src/main/features/recall/store');
      await store.updateRecallJsonRecord(UID, 'source-controls', record.id, row => ({ ...row!, availability: 'active', task_scope_deny: {
        version: 1, conversationId: f.conversation.conversation_id, ownerRunId: 'historical-run', submitRequestId: 'historical-submit', rootMessageId: 'msg-evolution' } }));
    }
    if (kind === 'missing source') fs.writeFileSync(f.layout.messageFile, '');
    const api = await import('../../../../src/main/features/kstar/task-owned-review');
    const current = (await store.readKstarEpisode(UID, f.episode.id))!;
    await expect(api.prepareTaskOwnedReview(UID, current)).rejects.toThrow(); expect(state.calls).toHaveLength(0);
  });
  it.each(['account', 'source'])('discards late model output after %s changes', async kind => {
    const f = await seedKstarFormation({ grant: false });
    const api = await import('../../../../src/main/features/kstar/task-owned-review'); const allowance = await api.prepareTaskOwnedReview(UID, f.episode);
    state.during = async () => { if (kind === 'account') state.generation++; else await (await import('../../../../src/main/features/recall/source-control')).pauseCognitionSource(UID, f.source); };
    await expect(allowance.runModel({ systemPrompt: 'review', message: 'exact task only' })).rejects.toThrow();
  });
  it('forms a traceable draft through the existing ontology candidate owner without activating it', async () => {
    const f = await seedKstarFormation({ grant: false, formalGroupSource: true });
    await seedOwnerOntologyMd();
    const api = await import('../../../../src/main/features/kstar/task-owned-review'); const allowance = await api.prepareTaskOwnedReview(UID, f.episode);
    state.response = JSON.stringify(mdDraftResponse(f.review.id, f.episode.id));
    const result = await api.continueTaskOwnedDraft(UID, f.episode, f.review, allowance);
    expect(result.status).toBe('awaiting_confirmation'); expect(result.candidateId).toMatch(/^csp-/);
    const proposal = await (await import('../../../../src/main/features/cognition/scan/store')).readCognitionScanProposal(UID, result.candidateId!);
    expect(proposal).toMatchObject({ id: result.candidateId, status: 'pending_review', ontologyMdPatch: { ontologyId: 'owner-personal', expectedVersion: 1 } });
    const draft = await (await import('../../../../src/main/features/kstar/episode-store')).readKstarJsonRecord(UID, 'ontology-md-drafts', result.candidateId!);
    expect(draft?.proof).toMatchObject({ taskOwnedDraft: true, episodeIds: [f.episode.id] });
    const doc = (await import('../../../../src/main/features/cognition/ontology-md/store')).readOntologyMd(UID, 'owner-personal')!;
    expect(doc.parsed.meta.version).toBe(1);
    expect(doc.parsed.rules).toHaveLength(0);
  });
  it('retains a reusable method as a skill draft, with no skill activation', async () => {
    const f = await seedKstarFormation({ grant: false, formalGroupSource: true });
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    const review = await reviews.saveKstarReviewRecord(UID, {
      ...f.review, attribution: 'template_gap', skillTarget: { mode: 'new' },
      expectedResult: f.requirement.goalText, actualResult: f.episode.r.finalText,
    });
    const api = await import('../../../../src/main/features/kstar/task-owned-review'); const allowance = await api.prepareTaskOwnedReview(UID, f.episode);
    const result = await api.continueTaskOwnedDraft(UID, f.episode, review, allowance);
    expect(result.status).toBe('awaiting_confirmation');
    const candidate = await (await import('../../../../src/main/features/recall/candidate-service')).readRecallCandidate(UID, result.candidateId!);
    expect(candidate.proposalTarget).toBe('skill'); expect(candidate.status).toBe('pending_review'); expect(candidate.promotedAssetId).toBeUndefined();
    const trace = await (await import('../../../../src/main/features/kstar/trace')).readKstarTrace(UID, { taskId: f.task.id });
    expect(trace.nodes).toContainEqual(expect.objectContaining({ stage: 'candidate', primaryId: candidate.id, status: 'pending' }));
  });
});

it('wires the production group terminal closure to review and draft with no injected model function', async () => {
  const f = await seedKstarFormation({ grant: false, formalGroupSource: true });
  const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
  fs.unlinkSync(kstarRecordPath(UID, 'reviews', f.review.id));
  fs.unlinkSync(kstarRecordPath(UID, 'episodes', f.episode.id));
  const [original, terminal] = fs.readFileSync(f.layout.messageFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const response = state.response;
  const closure = await import('../../../../src/main/features/kstar/task-closure');
  // A reusable method takes the existing skill candidate route without a second
  // response fixture; this proves the complete default terminal wiring.
  state.response = JSON.stringify({ ...JSON.parse(response), attribution: 'template_gap', skillTarget: { mode: 'new' } });
  const result = await closure.captureGroupKstarClosure({ userId: UID, runId: original.run_id, conversationId: f.conversation.conversation_id,
    taskId: f.task.id, requirementId: f.requirement.id, projectionId: f.episode.projectionId, status: 'completed', messages: [original, terminal],
    startedAtMs: Date.parse(original.ts), finishedAtMs: Date.parse(terminal.ts) });
  expect(result.review.inferenceMethod).toBe('model'); expect(result.candidates).toHaveLength(1);
  expect(result.candidates[0].proposalTarget).toBe('skill'); expect(result.candidates[0].status).toBe('pending_review');
  expect(state.calls).toHaveLength(1);
});

it('does not short-circuit the learning review when task verification passed without a numeric forecast', async () => {
  const f = await seedKstarFormation({ grant: false });
  const episode = { ...f.episode, r: { ...f.episode.r, verification: { passed: true } } };
  await (await import('../../../../src/main/features/kstar/episode-store')).replaceKstarJsonRecord(UID, 'episodes', episode);
  const api = await import('../../../../src/main/features/kstar/task-owned-review'); const allowance = await api.prepareTaskOwnedReview(UID, episode);
  const result = await (await import('../../../../src/main/features/kstar/review-inference')).inferKstarReview(UID, episode, { taskOwnedReview: allowance });
  expect(result.inferenceMethod).toBe('model'); expect(result.review.deltaR).toBe('unknown'); expect(result.review.lesson).toContain('checklist');
});

it('never lets a forged draft-only marker request automatic permanent publication', async () => {
  const f = await seedKstarFormation({ grant: false });
  const proof = await import('../../../../src/main/features/recall/kstar-formation-provenance');
  await expect(proof.captureKstarFormationSource(UID, { cardId: f.card.id, episodeId: f.episode.id, reviewId: f.review.id,
    target: 'ontology', expectedAttempt: 1, expectedFingerprint: f.card.fingerprint }, { taskOwnedDraft: true, approvalMode: 'auto' })).rejects.toThrow();
});

it('retains unknown action coverage as uncertainty rather than declaring a failed result', async () => {
  const f = await seedKstarFormation({ grant: false });
  const result = await (await import('../../../../src/main/features/kstar/review-inference')).inferKstarReview(UID, f.episode, {
    forecast: { aHat: { plan: ['Carefully verify the report'], expectedTools: [], expectedActors: ['Named helper'] },
      rHat: { summary: f.episode.r.finalText, acceptanceSignals: [], predictedFiles: [] } } as any,
  });
  expect(result.review.deltaA).toBe('unknown'); expect(result.review.outcome).not.toBe('worse_than_expected');
  expect(result.review.confidence).toBeLessThanOrEqual(0.5);
});

it('resolves real raw message IDs from their exact run and repairs early-closed requirement membership', async () => {
  const f = await seedKstarFormation({ grant: false, formalGroupSource: true });
  const [root, terminal] = fs.readFileSync(f.layout.messageFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const reply = { ...terminal, from_name: 'Exact run helper' };
  fs.writeFileSync(f.layout.messageFile, [root, reply].map(x => JSON.stringify(x)).join('\n') + '\n');
  const requirements = await import('../../../../src/main/features/kstar/requirement-store');
  await requirements.replaceKstarRequirement(UID, { ...f.requirement, episodeIds: [] });
  const episode = { ...f.episode, sessionKind: 'group_chat' as const, taskRunId: root.run_id, evidenceRefs: [
    { kind: 'conversation', subtype: 'session', taxonomyVersion: 2, id: f.conversation.conversation_id },
    { kind: 'conversation', subtype: 'message', taxonomyVersion: 2, id: root.id, excerpt: 'not trusted authority' },
    { kind: 'conversation', subtype: 'message', taxonomyVersion: 2, id: reply.id },
    { kind: 'execution_evaluation', subtype: 'execution', taxonomyVersion: 2, id: f.episode.id },
  ] } as typeof f.episode;
  await (await import('../../../../src/main/features/kstar/episode-store')).replaceKstarJsonRecord(UID, 'episodes', episode);
  const reviews = await import('../../../../src/main/features/kstar/review-service');
  const review = await reviews.saveKstarReviewRecord(UID, {
    ...f.review, attribution: 'template_gap', skillTarget: { mode: 'new' },
    expectedResult: f.requirement.goalText, actualResult: episode.r.finalText,
  });
  const api = await import('../../../../src/main/features/kstar/task-owned-review');
  const allowance = await api.prepareTaskOwnedReview(UID, episode);
  expect(allowance.actorScope).toMatchObject({ taskId: f.task.id, source: 'task_snapshot', rootActorId: reply.from,
    actors: [{ id: reply.from, name: 'Exact run helper' }] });
  const result = await api.continueTaskOwnedDraft(UID, episode, review, allowance);
  expect(result.status).toBe('awaiting_confirmation');
  expect((await requirements.readKstarRequirement(UID, f.requirement.id))?.episodeIds).toContain(episode.id);
  const candidate = await (await import('../../../../src/main/features/recall/candidate-service')).readRecallCandidate(UID, result.candidateId!);
  expect(candidate.sourceRefs.some(ref => ref.locator?.messageId === reply.id)).toBe(true);
  expect(candidate.sourceRefs.some(ref => ref.subtype === 'message' && !ref.locator)).toBe(false);
});

it('refreshes a stored operational hold and stale PRM/AAR through the explicit one-episode API', async () => {
  const f = await seedKstarFormation({ grant: false, formalGroupSource: true });
  await seedOwnerOntologyMd();
  const reviews = await import('../../../../src/main/features/kstar/review-service');
  const held = await reviews.saveKstarReviewRecord(UID, { ...f.review, reason: 'Model work held: background_learning_disabled.', lesson: undefined, deltaA: 0.5 });
  const requirements = await import('../../../../src/main/features/kstar/requirement-store');
  const close = await import('../../../../src/main/features/kstar/requirement-closure');
  await close.closeKstarRequirement(UID, { requirementId: f.requirement.id, settledReview: held, taskOwnedDraft: true });
  await requirements.replaceKstarRequirement(UID, { ...(await requirements.readKstarRequirement(UID, f.requirement.id))!, episodeIds: [] });
  const reviewResponse = state.response;
  // Route two distinct stages through the same owning dispatcher.
  state.during = async () => { state.response = JSON.stringify(mdDraftResponse(f.review.id, f.episode.id)); };
  const result = await (await import('../../../../src/main/features/kstar/task-owned-review')).reviewTaskOwnedEpisode(UID, f.episode.id);
  expect(result.review.reason).toBe(JSON.parse(reviewResponse).reason); expect(result.draft.status).toBe('awaiting_confirmation');
  const requirement = (await requirements.readKstarRequirement(UID, f.requirement.id))!;
  expect(requirement.episodeIds).toContain(f.episode.id); expect(requirement.aar?.candidateSeed).toBe(result.review.lesson);
  expect(requirement.prmReview?.reason).not.toContain('Model work held');
  const extraction = await (await import('../../../../src/main/features/kstar/episode-store')).readKstarJsonRecord(UID, 'extraction-runs', `ksx-${f.episode.id}`);
  expect(extraction?.candidateIds).toEqual([result.draft.candidateId]);
  expect(extraction?.reviewId).toBe(result.review.id);
});

it('preserves explicit user feedback during stale-review recovery', async () => {
  const f = await seedKstarFormation({ grant: false });
  const reviews = await import('../../../../src/main/features/kstar/review-service');
  await reviews.saveKstarReviewRecord(UID, { ...f.review, lesson: undefined, reason: 'Model work held: background_learning_disabled.' });
  const close = await import('../../../../src/main/features/kstar/requirement-closure');
  const before = await close.closeKstarRequirement(UID, { requirementId: f.requirement.id, userFeedback: { verdict: 'not_met', text: 'User verdict must remain.' }, taskOwnedDraft: true });
  await expect((await import('../../../../src/main/features/kstar/task-owned-review')).reviewTaskOwnedEpisode(UID, f.episode.id)).rejects.toThrow('task_review_user_verdict_preserved');
  expect(state.calls).toHaveLength(0);
  expect((await (await import('../../../../src/main/features/kstar/requirement-store')).readKstarRequirement(UID, f.requirement.id))?.prmReview).toEqual(before.prmReview);
});

it.each(['account', 'source', 'prepare-account', 'prepare-source', 'prepare-empty-account', 'prepare-error-source'])('aborts actual closure learning after %s changes instead of saving a fallback review', async kind => {
  const f = await seedKstarFormation({ grant: false });
  const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
  fs.unlinkSync(kstarRecordPath(UID, 'reviews', f.review.id)); fs.unlinkSync(kstarRecordPath(UID, 'episodes', f.episode.id));
  const root = { ...JSON.parse(fs.readFileSync(f.layout.messageFile, 'utf8').trim()), run_id: 'evolution-1' };
  const terminal = { id: 'msg-terminal-fence', from: 'commander', text: 'Report finished.', ts: '2026-11-12T00:01:00.000Z', run_id: root.run_id };
  fs.writeFileSync(f.layout.messageFile, [root, terminal].map(x => JSON.stringify(x)).join('\n') + '\n');
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  await runs.createRun({ uid: UID, cid: f.conversation.conversation_id, runId: root.run_id, submittedText: root.text, memberAgentIds: [], mentionAgentIds: [] });
  await runs.updateRun(UID, f.conversation.conversation_id, root.run_id, r => ({ ...r, status: 'completed' }));
  const invalidate = async () => { if (kind.endsWith('account')) state.generation++; else await (await import('../../../../src/main/features/recall/source-control')).pauseCognitionSource(UID, f.source); };
  if (kind.startsWith('prepare-')) state.duringSelection = async () => { await invalidate(); if (kind.includes('empty')) state.routes = []; if (kind.includes('error')) throw new Error('selection unavailable'); }; else state.during = invalidate;
  await expect((await import('../../../../src/main/features/kstar/task-closure')).captureGroupKstarClosure({ userId: UID, runId: root.run_id,
    conversationId: f.conversation.conversation_id, taskId: f.task.id, requirementId: f.requirement.id, projectionId: f.episode.projectionId,
    status: 'completed', messages: [root, terminal], startedAtMs: Date.parse(root.ts), finishedAtMs: Date.parse(terminal.ts) })).rejects.toThrow();
  expect(await (await import('../../../../src/main/features/kstar/review-service')).readKstarReview(UID, f.episode.id)).toBeNull();
  expect(await (await import('../../../../src/main/features/recall/candidate-service')).listRecallCandidates(UID)).toEqual([]);
});

it.each(['human_skip', 'ordinary_no_lesson'])('does not reinterpret a %s as permission to re-review', async kind => {
  const f = await seedKstarFormation({ grant: false });
  const reviews = await import('../../../../src/main/features/kstar/review-service');
  await reviews.saveKstarReviewRecord(UID, { ...f.review, lesson: undefined, reviewStatus: kind === 'human_skip' ? 'skipped' : 'confirmed',
    inferenceMethod: kind === 'human_skip' ? 'user' : 'auto', reason: 'No reusable experience was selected for this routine task.' });
  try { await (await import('../../../../src/main/features/kstar/task-owned-review')).reviewTaskOwnedEpisode(UID, f.episode.id); } catch { /* a preserved verdict may be held */ }
  expect(state.calls).toHaveLength(0);
});

it('accepts prior user sources of the same requirement while keeping other-run assistant evidence out', async () => {
  const f = await seedKstarFormation({ grant: false });
  const first = { ...JSON.parse(fs.readFileSync(f.layout.messageFile, 'utf8').trim()), run_id: 'prior-run' };
  const current = { ...first, id: 'msg-current-root', run_id: 'current-run', ts: '2026-11-12T00:02:00.000Z', text: 'Continue the same report and verify it.' };
  fs.writeFileSync(f.layout.messageFile, [first, current].map(x => JSON.stringify(x)).join('\n') + '\n');
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  await runs.createRun({ uid: UID, cid: f.conversation.conversation_id, runId: current.run_id, submittedText: current.text, memberAgentIds: [], mentionAgentIds: [] });
  await runs.updateRun(UID, f.conversation.conversation_id, current.run_id, r => ({ ...r, status: 'completed' }));
  await (await import('../../../../src/main/features/kstar/requirement-store')).replaceKstarRequirement(UID, { ...f.requirement, userMessageIds: [first.id, current.id] });
  const episode = { ...f.episode, sessionKind: 'group_chat' as const, taskRunId: current.run_id,
    evidenceRefs: [first.id, current.id].map(id => ({ kind: 'conversation' as const, subtype: 'message' as const, taxonomyVersion: 2 as const, id })) };
  await (await import('../../../../src/main/features/kstar/episode-store')).replaceKstarJsonRecord(UID, 'episodes', episode);
  const api = await import('../../../../src/main/features/kstar/task-owned-review');
  await expect(api.prepareTaskOwnedReview(UID, episode)).resolves.toBeDefined();
});

it('rejects a stale caller lesson before submitting a skill draft from a newer persisted review', async () => {
  const f = await seedKstarFormation({ grant: false });
  const reviews = await import('../../../../src/main/features/kstar/review-service');
  const old = await reviews.saveKstarReviewRecord(UID, { ...f.review, attribution: 'template_gap', skillTarget: { mode: 'new' } });
  const api = await import('../../../../src/main/features/kstar/task-owned-review'); const allowance = await api.prepareTaskOwnedReview(UID, f.episode);
  await reviews.saveKstarReviewRecord(UID, { ...old, lesson: 'Persisted new method must be the sole draft input.' });
  await expect(api.continueTaskOwnedDraft(UID, f.episode, old, allowance)).rejects.toThrow(/persisted|source|review/i);
  expect(await (await import('../../../../src/main/features/recall/candidate-service')).listRecallCandidates(UID)).toEqual([]);
});

it('uses only the current task member roster for real messages without persisted display names', async () => {
  const f = await seedKstarFormation({ grant: false });
  const root = { ...JSON.parse(fs.readFileSync(f.layout.messageFile, 'utf8').trim()), run_id: 'run-current-roster' };
  fs.writeFileSync(f.layout.messageFile, JSON.stringify(root) + '\n');
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  await runs.createRun({ uid: UID, cid: f.conversation.conversation_id, runId: root.run_id, submittedText: root.text,
    memberAgentIds: ['owned-helper'], mentionAgentIds: ['owned-helper'] });
  await runs.updateRun(UID, f.conversation.conversation_id, root.run_id, r => ({ ...r, status: 'completed' }));
  const requirements = await import('../../../../src/main/features/kstar/requirement-store');
  await requirements.replaceConversationTaskState(UID, { ...requirements.createInitialConversationTaskState(UID, f.conversation.conversation_id),
    currentTaskId: f.task.id, currentRequirementId: f.requirement.id });
  const episode = { ...f.episode, sessionKind: 'group_chat' as const, taskRunId: root.run_id };
  await (await import('../../../../src/main/features/kstar/episode-store')).replaceKstarJsonRecord(UID, 'episodes', episode);
  state.agentNames = { 'owned-helper': 'Current helper', 'foreign-helper': 'Foreign helper' };
  const api = await import('../../../../src/main/features/kstar/task-owned-review');
  const dispatch = await api.prepareTaskOwnedReview(UID, episode);
  expect(dispatch.actorScope).toMatchObject({ source: 'current_roster', taskId: f.task.id, actors: [{ id: 'owned-helper', name: 'Current helper' }] });
  expect(dispatch.actorScope?.actors).toHaveLength(1);
  state.agentNames['owned-helper'] = 'Changed helper';
  await expect(dispatch.assertCurrent()).rejects.toThrow();
  await requirements.replaceConversationTaskState(UID, requirements.createInitialConversationTaskState(UID, f.conversation.conversation_id));
  const historical = await api.prepareTaskOwnedReview(UID, episode);
  expect(historical.actorScope?.actors).toEqual([{ id: 'owned-helper' }]);
  await requirements.replaceConversationTaskState(UID, { ...requirements.createInitialConversationTaskState(UID, f.conversation.conversation_id),
    routingDecisions: [{ at: root.ts, kind: 'model_tool_finish', isTask: true, reason: 'Finished current run', sourceMessageId: root.id }],
    controlReceipts: [{ idempotencyKey: 'current-finish', inputHash: 'a'.repeat(64), operation: 'finish', actor: 'commander',
      conversationId: f.conversation.conversation_id, taskId: f.task.id, requirementId: f.requirement.id, status: 'ok',
      result: { ok: true, status: 'finished', taskId: f.task.id, requirementId: f.requirement.id }, createdAt: root.ts }] });
  expect((await requirements.readConversationTaskState(UID, f.conversation.conversation_id))?.controlReceipts).toHaveLength(1);
  const latestClosed = await api.prepareTaskOwnedReview(UID, episode);
  expect(latestClosed.actorScope).toMatchObject({ source: 'current_roster', actors: [{ id: 'owned-helper', name: 'Changed helper' }] });
});

it('preserves a human verdict received while operational-hold repair is awaiting its model', async () => {
  const f = await seedKstarFormation({ grant: false });
  const reviews = await import('../../../../src/main/features/kstar/review-service');
  const held = await reviews.saveKstarReviewRecord(UID, { ...f.review, lesson: undefined, reason: 'Model work held: background_learning_disabled.' });
  let human: typeof held | undefined;
  state.during = async () => { state.during = undefined; human = await reviews.saveKstarReviewRecord(UID, { ...held, inferenceMethod: 'user', reviewStatus: 'skipped',
    reviewState: 'unknown', reason: 'The user skipped this review.' }); };
  try { await (await import('../../../../src/main/features/kstar/task-owned-review')).reviewTaskOwnedEpisode(UID, f.episode.id); } catch { /* compare-and-set rejects the obsolete model result */ }
  expect(await reviews.readKstarReview(UID, f.episode.id)).toEqual(human);
  expect(await (await import('../../../../src/main/features/recall/candidate-service')).listRecallCandidates(UID)).toEqual([]);
});

it('shows a completed draft decision instead of ongoing precipitation when the model declines a new asset', async () => {
  const f = await seedKstarFormation({ grant: false, formalGroupSource: true });
  await seedOwnerOntologyMd();
  const api = await import('../../../../src/main/features/kstar/task-owned-review');
  state.response = '{"skip":true}';
  const dispatch = await api.prepareTaskOwnedReview(UID, f.episode);
  const result = await api.continueTaskOwnedDraft(UID, f.episode, f.review, dispatch);
  expect(result).toMatchObject({ status: 'skipped', reason: 'model_declined' });
  const trace = await (await import('../../../../src/main/features/kstar/trace')).readKstarTrace(UID, { taskId: f.task.id });
  expect(trace.nodes).toContainEqual(expect.objectContaining({ stage: 'extraction', parentId: f.episode.id, status: 'ok' }));
  expect(trace.nodes).toContainEqual(expect.objectContaining({ stage: 'precipitation', parentId: f.episode.id, status: 'skipped' }));
});
