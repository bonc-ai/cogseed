import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { UID, seedKstarFormation as seedFormation, formationInput } from '../../../helpers/kstar-formation-fixture';
const seedKstarFormation = (options?: Parameters<typeof seedFormation>[0]) => seedFormation({ ...options, formalGroupSource: true });
let root: string;
beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'formation-consumer-'));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  (await import('../../../../src/main/features/users')).initActiveUser({ defaultLocalId: UID });
});
afterEach(async () => { await (await import('../../../helpers/drain-main-runtime')).drainMainRuntimeForTest(UID); vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
const sourceApi = () => import('../../../../src/main/features/recall/kstar-formation-provenance');
const consumer = () => import('../../../../src/main/features/kstar/formation-consumer');
const submission = () => import('../../../../src/main/features/kstar/formation-submission-store');
const candidateApi = () => import('../../../../src/main/features/recall/candidate-service');
const submit = async (input: any) => (await import('../../../../src/main/features/cognition/candidate-submission')).submitCognitionCandidate(UID, input);
const request = (f: Awaited<ReturnType<typeof seedKstarFormation>>) => ({ cardId: f.card.id, episodeId: f.episode.id, reviewId: f.review.id, target: 'ontology' as const });

it('reads an exact merged receipt independently of primary proof, edited body, lost card response and revoked write grant', async () => {
  const f = await seedKstarFormation(); const input = await formationInput(f); const first = await submit(input);
  const reqs = await import('../../../../src/main/features/kstar/requirement-store');
  await reqs.replaceKstarRequirement(UID, { ...f.requirement, title: 'Second contributing source' });
  const secondInput = await formationInput(f); const merged = await submit(secondInput);
  expect(merged.id).toBe(first.id); expect(secondInput.captureKey).not.toBe(input.captureKey);
  const cards = await import('../../../../src/main/features/kstar/evolution-card');
  await cards.replaceEvolutionCard(UID, { ...f.card, attempts: [{ attempt: 1, trigger: 'manual', at: f.card.createdAt,
    fingerprint: f.card.fingerprint!, reviewIds: [f.review.id], episodeIds: [f.episode.id], outcome: 'awaiting_confirmation', reasons: [], targets: [] }], targets: [] });
  const service = await candidateApi();
  await service.updateRecallCandidate(UID, first.id, { ...input, suggestedType: 'cognition', judgment: 'User edited body.', sourceRefs: first.sourceRefs, evidenceRefs: first.evidenceRefs });
  const { recallJsonRecordPath } = await import('../../../../src/main/features/recall/paths');
  fs.unlinkSync(recallJsonRecordPath(UID, 'capture-candidate-receipts', service.candidateIdForCaptureKey(secondInput.captureKey!)));
  await (await import('../../../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false });
  const api = await sourceApi();
  expect(await api.readKstarFormationReceipt(UID, request(f))).toMatchObject({ status: 'linked', reason: 'candidate_receipt_verified', candidateId: first.id,
    captureKey: secondInput.captureKey, sourceRevision: secondInput.kstarProvenance!.sourceRevision, draftAuthorized: false });
  await expect(api.captureKstarFormationSource(UID, { ...request(f), expectedAttempt: 2, expectedFingerprint: f.card.fingerprint })).rejects.toThrow(/grant/);
});

it.each(['edited source', 'deleted source', 'foreign episode', 'scope mismatch'])('holds %s even when a real receipt exists', async kind => {
  const f = await seedKstarFormation(); const input = await formationInput(f); await submit(input);
  if (kind === 'edited source') fs.writeFileSync(f.layout.messageFile, fs.readFileSync(f.layout.messageFile, 'utf8').replace('Deliver a report', 'Different report'));
  if (kind === 'deleted source') fs.writeFileSync(f.layout.messageFile, '');
  if (kind === 'foreign episode') {
    const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths'); const file = kstarRecordPath(UID, 'episodes', f.episode.id);
    const row = JSON.parse(fs.readFileSync(file, 'utf8')); row.requirementId = 'foreign'; fs.writeFileSync(file, JSON.stringify(row));
  }
  if (kind === 'scope mismatch') {
    const store = await import('../../../../src/main/features/recall/store'); const saved = await (await candidateApi()).findCaptureCandidateReceipt(UID, input.captureKey!);
    await store.updateRecallJsonRecord(UID, 'candidates', saved!.id, row => ({ ...row!, spaceId: 'foreign', scopePolicy: { workspaceIds: ['foreign'] } }));
  }
  const result = await (await sourceApi()).readKstarFormationReceipt(UID, { ...request(f), expectedCaptureKey: input.captureKey });
  expect(result.status).toBe('held'); expect(result).not.toHaveProperty('candidateId');
});

async function hostFixture(options: { grant?: boolean; native?: boolean } = {}) {
  const f = await seedKstarFormation({ grant: options.grant });
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const created = await tasks.createCogSeedTask(UID, { requestId: 'req-consumer', conversationId: f.conversation.conversation_id, task: 'Synthetic report', executionRoute: 'joint-v1', executionKind: 'cogseed-native', agentId: f.conversation.personal_bot_agent_id });
  const host = await tasks.updateCogSeedTask(UID, created.task.taskId, row => ({ ...row, kstarTaskId: f.task.id, kstarRequirementId: f.requirement.id, kstarProjectionId: f.episode.projectionId }));
  const execution = await import('../../../../src/main/features/kstar/execution-instance-service');
  const instance = await execution.startOrdinaryInstance(UID, { taskId: host.taskId, requestId: host.requestId, runtimeSessionId: host.runtimeSessionId, route: 'joint-v1',
    kstarOrigin: await (await import('../../../../src/main/features/kstar/host-execution-origin')).resolveHostExecutionOrigin(UID, host) });
  expect(instance.kstarOrigin).toBeDefined();
  const runId = 'run_native_consumer';
  const req = { request_id: host.requestId, runtime_session_id: host.runtimeSessionId, task: 'Synthetic report', context: [] } as any;
  const terminal = { type: 'result', request_id: host.requestId, runtime_session_id: host.runtimeSessionId, status: 'completed', text: 'Synthetic result', metadata: { runtime_run_id: runId } } as any;
  if (options.native !== false) {
    await tasks.updateCogSeedTask(UID, host.taskId, row => ({ ...row, status: 'completed', runtimeRunId: runId }));
    const store = await import('../../../../src/main/features/cogseed_runtime/store');
    await store.writeRuntimeRunMeta(UID, runId, { run_id: runId, request_id: host.requestId, runtime_session_id: host.runtimeSessionId, status: 'completed', created_at: f.card.createdAt });
    await store.appendRuntimeRunEvent(UID, runId, terminal);
  } else await tasks.updateCogSeedTask(UID, host.taskId, row => ({ ...row, status: 'completed' }));
  const formation = await import('../../../../src/main/features/kstar/formation-adapter');
  const ref = await formation.buildFormationReference(UID, { instance, observations: [], now: () => f.card.createdAt });
  return { ...f, tasks, host, instance, runId, req, terminal, formation, ref };
}

it('reconciles intake before episode, review, card and actual receipt, without another reservation after restart/midnight', async () => {
  const f = await hostFixture();
  f.req.context = [{ type: 'text', label: 'Formal Agent execution context', content: 'Review project results.' }];
  const deps = (await import('../../../../src/main/features/kstar/formation-receiver')).createProductionFormationDeps(UID);
  const auth = await (await import('../../../../src/main/features/kstar/authorization-adapter')).readCurrentAuthorization(UID, { ...deps.authorizationDeps, source: 'kstar_formation', kstarSourceAdmitted: () => true });
  expect((await f.formation.submitFormationDraft(UID, { referenceId: f.ref.referenceId, authorization: auth }, deps)).status).toBe('draft');
  const c = await consumer();
  expect(await c.reconcileFormationReference(UID, f.ref.referenceId)).toMatchObject({ status: 'pending', reason: 'episode_pending', runtimeRunId: f.runId });
  // An already captured contributing source must not satisfy this native run.
  const priorInput = await formationInput(f);
  const prior = await submit(priorInput);
  expect(await c.reconcileFormationReference(UID, f.ref.referenceId)).toMatchObject({ status: 'pending', reason: 'episode_pending' });
  const closure = await import('../../../../src/main/features/kstar/task-closure');
  const closed = await closure.captureRuntimeKstarClosure({ userId: UID, runId: f.runId, request: f.req, events: [f.terminal], inferReview: async () => { throw new Error('no model'); } });
  expect(closed.episode.k.contextRefs).toEqual(['context-0']);
  expect(closed.episode).toMatchObject({ taskId: f.task.id, requirementId: f.requirement.id, projectionId: f.episode.projectionId, taskRunId: f.runId });
  expect((await f.tasks.readCogSeedTask(UID, f.host.taskId))?.runtimeRunId).toBe(f.runId);
  const reqs = await import('../../../../src/main/features/kstar/requirement-store');
  expect((await reqs.readKstarRequirement(UID, f.requirement.id))!.episodeIds).toContain(closed.episode.id);
  expect(await c.reconcileFormationReference(UID, f.ref.referenceId)).toMatchObject({ status: 'held', reason: 'review_unusable' });
  const reviews = await import('../../../../src/main/features/kstar/review-service');
  const review = await reviews.saveKstarReviewRecord(UID, { ...f.review, id: `ksr-${closed.episode.id}`, episodeId: closed.episode.id, evidenceRefs: closed.episode.evidenceRefs });
  const cards = await import('../../../../src/main/features/kstar/evolution-card');
  const card = (await cards.notifyRequirementSettled(UID, f.requirement.id, 'review_confirmed'))!;
  const pending = await c.reconcileFormationReference(UID, f.ref.referenceId);
  expect(pending).toMatchObject({ status: 'pending', reason: 'candidate_receipt_pending' });
  const currentReq = (await reqs.readKstarRequirement(UID, f.requirement.id))!;
  const input = await formationInput({ ...f, requirement: currentReq, card, episode: closed.episode, review });
  for (const refs of [input.sourceRefs, input.evidenceRefs]) {
    expect(refs).not.toContainEqual(expect.objectContaining({ id: 'context-0' }));
  }
  const saved = await submit(input);
  expect(input.captureKey).not.toBe(priorInput.captureKey);
  expect(saved.id).toBe(prior.id);
  expect(saved.kstarProvenance?.episodeIds).toEqual([f.episode.id]);
  // Candidate owning seam reconciles existing accepted references; no manual resolver required.
  expect((await (await submission()).readFormationSubmission(UID, f.ref.referenceId))?.consumer).toMatchObject({ status: 'linked', candidateId: saved.id });
  const receiver = await import('../../../../src/main/features/kstar/formation-receiver');
  const before = JSON.stringify(await receiver.readProductionFormationDrafts(UID));
  const hash = (await submission()).formationReferenceHash(f.ref);
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-14T00:01:00Z'));
  try {
    vi.resetModules();
    (await import('../../../../src/main/features/users')).initActiveUser({ defaultLocalId: UID });
    expect(await (await consumer()).reconcileFormationReference(UID, f.ref.referenceId)).toMatchObject({ status: 'linked', candidateId: saved.id }); }
  finally { vi.useRealTimers(); }
  expect(JSON.stringify(await receiver.readProductionFormationDrafts(UID))).toBe(before);
  expect((await submission()).formationReferenceHash((await f.formation.loadFormationReference(UID, f.ref.referenceId) as any).value.reference)).toBe(hash);
});

it('refuses a native context slot outside the verified episode or carrying extra source metadata', async () => {
  const f = await acceptedConsumerFixture();
  const { episode } = await (await import('../../../../src/main/features/kstar/task-closure')).captureRuntimeKstarClosure({
    userId: UID, runId: f.runId, request: { ...f.req, context: [{ type: 'text', content: 'Review results.' }] },
    events: [f.terminal], inferReview: async () => { throw new Error('no model'); },
  });
  const reviews = await import('../../../../src/main/features/kstar/review-service');
  const review = await reviews.saveKstarReviewRecord(UID, { ...f.review, id: `ksr-${episode.id}`, episodeId: episode.id, evidenceRefs: [f.source] });
  const card = (await (await import('../../../../src/main/features/kstar/evolution-card')).notifyRequirementSettled(UID, f.requirement.id, 'review_confirmed'))!;
  const api = await sourceApi();
  const capture = () => api.captureKstarFormationSource(UID, { cardId: card.id, episodeId: episode.id, reviewId: review.id,
    target: 'ontology', expectedAttempt: 1, expectedFingerprint: card.fingerprint });
  await expect(capture()).resolves.toHaveProperty('provenance.sourceOrigin');
  const episodes = await import('../../../../src/main/features/kstar/episode-store');
  const slot = episode.evidenceRefs.find(ref => ref.kind === 'context')!;
  for (const changed of [{ ...slot, id: 'context-1' }, { ...slot, sourceVersion: 'stale' }]) {
    await episodes.replaceKstarJsonRecord(UID, 'episodes', { ...episode, evidenceRefs: episode.evidenceRefs.map(ref => ref === slot ? changed : ref) });
    await expect(capture()).rejects.toThrow(/source evidence unavailable/);
  }
  await episodes.replaceKstarJsonRecord(UID, 'episodes', episode);
  for (const evidenceRefs of [
    [slot],
    [...episode.evidenceRefs, f.source],
    [...episode.evidenceRefs].reverse(),
    episode.evidenceRefs.map(ref => ref === slot ? { ...ref, excerpt: 'Edited after the run' } : ref),
  ]) {
    await reviews.saveKstarReviewRecord(UID, { ...review, evidenceRefs });
    await expect(capture()).rejects.toThrow(/source evidence unavailable/);
  }
  await reviews.saveKstarReviewRecord(UID, review);
  const store = await import('../../../../src/main/features/recall/store');
  // The native host froze the projection in its original source revision.
  await store.updateRecallJsonRecord(UID, 'projections', episode.projectionId!, row => ({ ...row!, sourceRefs: episode.evidenceRefs }));
  await expect(capture()).rejects.toThrow('task_review_native_origin_scope_mismatch');
});

it.each(['missing native', 'foreign meta', 'foreign event', 'stale origin', 'continuation'])('keeps %s held/pending without borrowing local identity', async kind => {
  const f = await hostFixture({ native: kind !== 'missing native' });
  const native = await import('../../../../src/main/features/cogseed_runtime/store');
  if (kind === 'foreign meta') await native.writeRuntimeRunMeta(UID, f.runId, { run_id: f.runId, request_id: 'foreign', runtime_session_id: f.host.runtimeSessionId, status: 'completed', created_at: f.card.createdAt });
  if (kind === 'foreign event') fs.writeFileSync(native.runtimeRunEventsFile(UID, f.runId), JSON.stringify({ ...f.terminal, request_id: 'foreign' }) + '\n');
  if (kind === 'stale origin') fs.writeFileSync(f.layout.messageFile, fs.readFileSync(f.layout.messageFile, 'utf8').replace('Deliver a report', 'Changed source'));
  if (kind === 'continuation') {
    await f.tasks.updateCogSeedTask(UID, f.host.taskId, row => ({ ...row, lastResumeRequestId: 'req-resumed', lastResumeRequestFingerprint: 'a'.repeat(64) }));
  }
  const result = await (await consumer()).resolveNativeFormationOrigin(UID, { requestId: f.host.requestId, runtimeSessionId: f.host.runtimeSessionId, runtimeRunId: f.runId });
  expect(result).toMatchObject({ status: kind === 'missing native' ? 'pending' : 'held', reason: ({ 'missing native': 'runtime_evidence_pending', 'foreign meta': 'runtime_binding_invalid', 'foreign event': 'runtime_binding_invalid', 'stale origin': 'origin_stale_or_foreign', continuation: 'continuation_origin_unsettled' } as any)[kind] });
  expect(result).not.toHaveProperty('origin');
});

it('keeps legacy submission bytes free of consumer defaults and rejects malformed consumer fields', async () => {
  const s = await submission(); const referenceId = 'fref:legacy';
  const legacy = { referenceId, idempotencyKey: referenceId, referenceHash: 'a'.repeat(64), phase: 'accepted' as const, draftId: 'kdraft-legacy' };
  await s.writeFormationSubmission(UID, legacy);
  expect(await s.readFormationSubmission(UID, referenceId)).not.toHaveProperty('consumer');
  const file = s.formationSubmissionPath(UID, referenceId), original = fs.readFileSync(file, 'utf8');
  for (const consumer of [null, {}, { status: 'linked', reason: 'candidate_receipt_verified', candidateId: 'fabricated' }, { status: 'pending', reason: 'made_up', draftAuthorized: false }]) {
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(original), consumer }));
    await expect(s.readFormationSubmission(UID, referenceId)).rejects.toThrow(/consumer/);
  }
});

it('links the actual suppressed tombstone receipt without reviving its candidate or requiring the tombstone primary target', async () => {
  const f = await seedKstarFormation(); const input = await formationInput(f); const first = await submit(input);
  const store = await import('../../../../src/main/features/recall/store');
  const assets = await import('../../../../src/main/features/recall/asset-service');
  const { seedStoredAbilityAsset } = await import('../../../helpers/stored-ability-asset');
  const assetId = 'asset-consumer-suppressed', now = f.card.createdAt;
  await seedStoredAbilityAsset(UID, { schemaVersion: 2, ownerId: UID, id: assetId, candidateId: first.id, sourceCandidateIds: [first.id], type: 'rule',
    title: 'Synthetic verification rule', statement: first.judgment, evidenceRefs: first.evidenceRefs, scope: 'report', status: 'active',
    lifecycleStatus: 'user_confirmed_unverified', maturity: 'seed', version: '1', createdAt: now, updatedAt: now });
  await store.updateRecallJsonRecord(UID, 'candidates', first.id, row => ({ ...row!, proposalTarget: undefined, ontologyFormation: undefined,
    kstarProvenance: undefined, status: 'confirmed', promotedAssetId: assetId }));
  await assets.purgeAbilityAsset(UID, assetId, { actor: 'user', reason: 'Synthetic purge' });
  await (await import('../../../../src/main/features/kstar/requirement-store')).replaceKstarRequirement(UID, { ...f.requirement, title: 'New source after purge' });
  const next = await formationInput(f); const suppressed = await submit(next);
  expect(suppressed.id).toBe(first.id); expect(suppressed.contentPurgedAt).toBeDefined();
  const before = JSON.stringify(await (await candidateApi()).readRecallCandidate(UID, first.id));
  const receipt = await (await sourceApi()).readKstarFormationReceipt(UID, request(f));
  expect(receipt).toMatchObject({ status: 'linked', reason: 'candidate_receipt_suppressed', candidateId: first.id, captureKey: next.captureKey });
  expect(JSON.stringify(await (await candidateApi()).readRecallCandidate(UID, first.id))).toBe(before);
});

it('binds two backend runs sharing a requirement independently of the latest reverse host pointer', async () => {
  const f = await hostFixture();
  const created = await f.tasks.createCogSeedTask(UID, { requestId: 'req-consumer-second', conversationId: f.conversation.conversation_id, task: 'Synthetic second report', executionRoute: 'joint-v1', executionKind: 'cogseed-native', agentId: f.conversation.personal_bot_agent_id });
  let second = await f.tasks.updateCogSeedTask(UID, created.task.taskId, row => ({ ...row, kstarTaskId: f.task.id,
    kstarRequirementId: f.requirement.id, kstarProjectionId: f.episode.projectionId }));
  const origin = await (await import('../../../../src/main/features/kstar/host-execution-origin')).resolveHostExecutionOrigin(UID, second);
  await (await import('../../../../src/main/features/kstar/execution-instance-service')).startOrdinaryInstance(UID, { taskId: second.taskId, requestId: second.requestId,
    runtimeSessionId: second.runtimeSessionId, kstarOrigin: origin, route: 'joint-v1' });
  second = await f.tasks.updateCogSeedTask(UID, second.taskId, row => ({ ...row, status: 'completed', runtimeRunId: 'run_native_second' }));
  await (await import('../../../../src/main/features/kstar/requirement-store')).replaceKstarTask(UID, { ...f.task, status: 'closed', requirementIds: [f.requirement.id], cogseedTaskId: second.taskId });
  const native = await import('../../../../src/main/features/cogseed_runtime/store');
  const event = { ...f.terminal, request_id: second.requestId, runtime_session_id: second.runtimeSessionId, metadata: { runtime_run_id: 'run_native_second' } };
  await native.writeRuntimeRunMeta(UID, 'run_native_second', { run_id: 'run_native_second', request_id: second.requestId,
    runtime_session_id: second.runtimeSessionId, status: 'completed', created_at: f.card.createdAt });
  await native.appendRuntimeRunEvent(UID, 'run_native_second', event);
  const c = await consumer();
  expect(await c.resolveNativeFormationOrigin(UID, { requestId: f.host.requestId, runtimeSessionId: f.host.runtimeSessionId, runtimeRunId: f.runId })).toMatchObject({ status: 'bound', taskId: f.host.taskId });
  expect(await c.resolveNativeFormationOrigin(UID, { requestId: second.requestId, runtimeSessionId: second.runtimeSessionId, runtimeRunId: 'run_native_second' })).toMatchObject({ status: 'bound', taskId: second.taskId });
  expect(await c.resolveNativeFormationOrigin(UID, { requestId: f.host.requestId, runtimeSessionId: f.host.runtimeSessionId, runtimeRunId: 'run_native_second' })).toMatchObject({ status: 'held', reason: 'runtime_binding_changed' });
});

it('repairs factual closure when durable native evidence arrives later, appends once and keeps no-origin legacy absence', async () => {
  const f = await hostFixture({ native: false });
  const deps = (await import('../../../../src/main/features/kstar/formation-receiver')).createProductionFormationDeps(UID);
  const auth = await (await import('../../../../src/main/features/kstar/authorization-adapter')).readCurrentAuthorization(UID, { ...deps.authorizationDeps, source: 'kstar_formation', kstarSourceAdmitted: () => true });
  await f.formation.submitFormationDraft(UID, { referenceId: f.ref.referenceId, authorization: auth }, deps);
  const closure = await import('../../../../src/main/features/kstar/task-closure');
  const result = await closure.captureRuntimeKstarClosure({ userId: UID, runId: f.runId, request: f.req, events: [f.terminal], inferReview: async () => { throw new Error('no model'); } });
  expect(result.episode).not.toHaveProperty('requirementId');
  const c = await consumer();
  expect(await c.reconcileFormationReference(UID, f.ref.referenceId)).toMatchObject({ status: 'pending', reason: 'runtime_evidence_pending' });
  const native = await import('../../../../src/main/features/cogseed_runtime/store');
  await f.tasks.updateCogSeedTask(UID, f.host.taskId, row => ({ ...row, runtimeRunId: f.runId }));
  await native.writeRuntimeRunMeta(UID, f.runId, { run_id: f.runId, request_id: f.host.requestId, runtime_session_id: f.host.runtimeSessionId, status: 'completed', created_at: f.card.createdAt });
  await native.appendRuntimeRunEvent(UID, f.runId, f.terminal);
  expect(await c.reconcileFormationReference(UID, f.ref.referenceId)).toMatchObject({ status: 'held', reason: 'review_unusable' });
  const store = await import('../../../../src/main/features/kstar/requirement-store');
  const before = JSON.stringify(await store.readKstarRequirement(UID, f.requirement.id));
  await c.reconcileFormationReference(UID, f.ref.referenceId);
  expect(JSON.stringify(await store.readKstarRequirement(UID, f.requirement.id))).toBe(before);
  expect((await store.readKstarRequirement(UID, f.requirement.id))!.episodeIds.filter(id => id === result.episode.id)).toHaveLength(1);
  const execution = await import('../../../../src/main/features/kstar/execution-instance-service');
  const legacyTask = (await f.tasks.createCogSeedTask(UID, { requestId: 'req-legacy-origin', task: 'Synthetic legacy', executionRoute: 'joint-v1' })).task;
  const legacy = await execution.startOrdinaryInstance(UID, { taskId: legacyTask.taskId, requestId: legacyTask.requestId, runtimeSessionId: legacyTask.runtimeSessionId, route: 'joint-v1' });
  expect(legacy).not.toHaveProperty('kstarOrigin');
  expect(await c.resolveNativeFormationOrigin(UID, { requestId: legacyTask.requestId, runtimeSessionId: legacyTask.runtimeSessionId, runtimeRunId: f.runId })).toMatchObject({ status: 'held', reason: 'origin_missing' });
});

it('returns precise pending SKILL dependency without inventing a candidate from intake or grant', async () => {
  const f = await seedKstarFormation();
  expect(await (await sourceApi()).readKstarFormationReceipt(UID, { ...request(f), target: 'skill' })).toMatchObject({ status: 'pending', reason: 'skill_receipt_dependency' });
  expect(await (await candidateApi()).listRecallCandidates(UID)).toEqual([]);
});

it('native closure never borrows a same-session model snapshot as its host forecast binding', async () => {
  const f = await hostFixture();
  const snapshots = await import('../../../../src/main/features/kstar/action-snapshot');
  await snapshots.appendActionSnapshots(UID, { runtimeSessionId: f.host.runtimeSessionId, requestId: 'foreign-request', traceId: f.host.taskId }, {
    knowledge: { status: 'none', reason: 'synthetic' }, actions: [{ action: 'Foreign plan', expectedTools: [], expectedActors: [],
      expectedResult: { summary: 'Foreign result', acceptanceSignals: [] } }],
  } as any);
  const result = await (await import('../../../../src/main/features/kstar/task-closure')).captureRuntimeKstarClosure({ userId: UID,
    runId: f.runId, request: f.req, events: [f.terminal], inferReview: async () => { throw new Error('no model'); } });
  expect(result.episode.requirementId).toBe(f.requirement.id);
  expect(result.episode).not.toHaveProperty('forecastId');
});

// SPEC P2 + parent concurrency repair: real stores, injected write-boundary
// failure and deterministic competing writers; no production fault hooks.
async function acceptedConsumerFixture(native = true) {
  const f = await hostFixture({ native });
  const receiver = await import('../../../../src/main/features/kstar/formation-receiver');
  const deps = receiver.createProductionFormationDeps(UID);
  const auth = await (await import('../../../../src/main/features/kstar/authorization-adapter')).readCurrentAuthorization(UID,
    { ...deps.authorizationDeps, source: 'kstar_formation', kstarSourceAdmitted: () => true });
  expect((await f.formation.submitFormationDraft(UID, { referenceId: f.ref.referenceId, authorization: auth }, deps)).status).toBe('draft');
  const quota = JSON.stringify(await receiver.readProductionFormationDrafts(UID));
  const hash = (await submission()).formationReferenceHash(f.ref);
  const unchanged = async () => {
    expect(JSON.stringify(await receiver.readProductionFormationDrafts(UID))).toBe(quota);
    const loaded = await f.formation.loadFormationReference(UID, f.ref.referenceId);
    expect(loaded.ok && (await submission()).formationReferenceHash(loaded.value.reference)).toBe(hash);
    const stored = await (await submission()).readFormationSubmission(UID, f.ref.referenceId);
    expect(stored).toMatchObject({ phase: 'accepted', referenceHash: hash, draftId: JSON.parse(quota)[0].receipt.draftId });
  };
  return { ...f, quota, hash, unchanged };
}
async function publishNativeEvidence(f: Awaited<ReturnType<typeof hostFixture>>) {
  const native = await import('../../../../src/main/features/cogseed_runtime/store');
  await f.tasks.updateCogSeedTask(UID, f.host.taskId, row => ({ ...row, runtimeRunId: f.runId }));
  await native.writeRuntimeRunMeta(UID, f.runId, { run_id: f.runId, request_id: f.host.requestId,
    runtime_session_id: f.host.runtimeSessionId, status: 'completed', created_at: f.card.createdAt });
  await native.appendRuntimeRunEvent(UID, f.runId, f.terminal);
}

it.each(['repair', 'closure'] as const)('SPEC-r1 retries owning membership after %s episode persisted then append crashed', async mode => {
  const f = await acceptedConsumerFixture(mode === 'closure');
  const closure = await import('../../../../src/main/features/kstar/task-closure');
  const input = { userId: UID, runId: f.runId, request: f.req, events: [f.terminal], createdAt: f.card.createdAt,
    inferReview: async () => { throw new Error('no model'); } };
  if (mode === 'repair') { await closure.captureRuntimeKstarClosure(input); await publishNativeEvidence(f); }
  const episodes = await import('../../../../src/main/features/kstar/episode-store');
  const requirements = await import('../../../../src/main/features/kstar/requirement-store');
  if (mode === 'closure') {
    vi.spyOn(requirements, 'appendKstarEpisodeMembership').mockRejectedValueOnce(new Error('injected early membership write failure'));
  }
  const originalAppend = requirements.appendNativeKstarEpisodeMembership;
  let injected = false;
  const fault = vi.spyOn(requirements, 'appendNativeKstarEpisodeMembership').mockImplementationOnce(async (_uid, id) => {
    expect(await episodes.readKstarEpisode(UID, id)).toMatchObject({ taskId: f.task.id, requirementId: f.requirement.id,
      projectionId: f.episode.projectionId, taskRunId: f.runId });
    expect((await requirements.readKstarRequirement(UID, f.requirement.id))!.episodeIds).not.toContain(id);
    injected = true;
    throw new Error('injected crash after episode persist before membership');
  });
  const c = await consumer();
  await expect(mode === 'closure' ? closure.captureRuntimeKstarClosure(input) : c.reconcileFormationReference(UID, f.ref.referenceId))
    .rejects.toThrow('injected crash after episode persist before membership');
  expect(injected).toBe(true);
  await f.unchanged();
  const associated = JSON.stringify(await episodes.readKstarEpisode(UID, `kse-${f.runId}`));
  fault.mockImplementation(originalAppend);
  expect(await c.reconcileFormationReference(UID, f.ref.referenceId)).toMatchObject({ status: 'held', reason: 'review_unusable' });
  expect((await requirements.readKstarRequirement(UID, f.requirement.id))!.episodeIds.filter(id => id === `kse-${f.runId}`)).toHaveLength(1);
  const requirement = JSON.stringify(await requirements.readKstarRequirement(UID, f.requirement.id));
  await c.reconcileFormationReference(UID, f.ref.referenceId);
  expect(JSON.stringify(await episodes.readKstarEpisode(UID, `kse-${f.runId}`))).toBe(associated);
  expect(JSON.stringify(await requirements.readKstarRequirement(UID, f.requirement.id))).toBe(requirement);
  await f.unchanged();
});

it.each(['newer facts', 'foreign partial association'] as const)('SPEC-r1 preserves %s from an actual writer racing asynchronous native association', async kind => {
  const f = await acceptedConsumerFixture(false);
  await (await import('../../../../src/main/features/kstar/task-closure')).captureRuntimeKstarClosure({ userId: UID,
    runId: f.runId, request: f.req, events: [f.terminal], createdAt: f.card.createdAt, inferReview: async () => { throw new Error('no model'); } });
  await publishNativeEvidence(f);
  const episodes = await import('../../../../src/main/features/kstar/episode-store');
  const projection = await import('../../../../src/main/features/recall/context-projection');
  const readEpisode = episodes.readKstarEpisode, readProjection = projection.readContextProjection;
  let read = false, paused = false;
  let release!: () => void, arrive!: () => void;
  const barrier = new Promise<void>(resolve => { arrive = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(episodes, 'readKstarEpisode').mockImplementation(async (uid, id) => {
    const row = await readEpisode(uid, id);
    if (id === `kse-${f.runId}`) read = true;
    return row;
  });
  vi.spyOn(projection, 'readContextProjection').mockImplementation(async (...args) => {
    const row = await readProjection(...args);
    if (read && !paused) { paused = true; arrive(); await released; }
    return row;
  });
  const pending = (await consumer()).reconcileFormationReference(UID, f.ref.referenceId);
  await barrier;
  const current = (await readEpisode(UID, `kse-${f.runId}`))!;
  const newer = { ...current, ...(kind === 'foreign partial association' ? { projectionId: 'proj-foreign-partial' } : {}),
    r: { ...current.r, finalText: 'Newer persisted source facts from concurrent writer.' }, updatedAt: '2026-11-13T01:00:00.000Z' };
  try { await episodes.replaceKstarJsonRecord(UID, 'episodes', newer); } finally { release(); }
  const result = await pending;
  const saved = (await readEpisode(UID, current.id))!;
  expect(saved.r).toEqual(newer.r);
  expect(saved.updatedAt).toBe(newer.updatedAt);
  if (kind === 'foreign partial association') {
    expect(saved).toEqual(newer);
    expect(result).toMatchObject({ status: 'held', reason: 'episode_binding_invalid' });
    expect((await (await import('../../../../src/main/features/kstar/requirement-store')).readKstarRequirement(UID, f.requirement.id))!.episodeIds).not.toContain(current.id);
  } else {
    expect(['pending', 'held']).toContain(result.status);
    // Either preserve the new facts while associating, or refuse the stale
    // compare. A later exact retry can bind those facts, never the old body.
    expect(await (await consumer()).reconcileFormationReference(UID, f.ref.referenceId)).toMatchObject({ status: 'held', reason: 'review_unusable' });
    expect((await readEpisode(UID, current.id))!.r).toEqual(newer.r);
  }
  await f.unchanged();
});

// QUALITY-r1: instrument owning read APIs, not elapsed time. Routine callbacks
// must not read unrelated ledgers/references; only explicit recovery scans them.
async function secondAcceptedRun(f: Awaited<ReturnType<typeof acceptedConsumerFixture>>) {
  const created = await f.tasks.createCogSeedTask(UID, { requestId: 'req-quality-second', conversationId: f.conversation.conversation_id,
    task: 'Synthetic second report', executionRoute: 'joint-v1', executionKind: 'cogseed-native', agentId: f.conversation.personal_bot_agent_id });
  const host = await f.tasks.updateCogSeedTask(UID, created.task.taskId, row => ({ ...row, kstarTaskId: f.task.id,
    kstarRequirementId: f.requirement.id, kstarProjectionId: f.episode.projectionId }));
  const instance = await (await import('../../../../src/main/features/kstar/execution-instance-service')).startOrdinaryInstance(UID, {
    taskId: host.taskId, requestId: host.requestId, runtimeSessionId: host.runtimeSessionId, route: 'joint-v1',
    kstarOrigin: await (await import('../../../../src/main/features/kstar/host-execution-origin')).resolveHostExecutionOrigin(UID, host) });
  const runId = 'run_quality_second';
  const terminal = { ...f.terminal, request_id: host.requestId, runtime_session_id: host.runtimeSessionId, metadata: { runtime_run_id: runId } };
  const req = { ...f.req, request_id: host.requestId, runtime_session_id: host.runtimeSessionId };
  const ref = await f.formation.buildFormationReference(UID, { instance, observations: [], now: () => f.card.createdAt });
  const g = { ...f, host, instance, runId, terminal, req, ref };
  await f.tasks.updateCogSeedTask(UID, host.taskId, row => ({ ...row, status: 'completed' }));
  await publishNativeEvidence(g);
  const deps = (await import('../../../../src/main/features/kstar/formation-receiver')).createProductionFormationDeps(UID);
  const auth = await (await import('../../../../src/main/features/kstar/authorization-adapter')).readCurrentAuthorization(UID,
    { ...deps.authorizationDeps, source: 'kstar_formation', kstarSourceAdmitted: () => true });
  expect((await f.formation.submitFormationDraft(UID, { referenceId: ref.referenceId, authorization: auth }, deps)).status).toBe('draft');
  await f.tasks.updateCogSeedTask(UID, host.taskId, row => ({ ...row,
    formationCapture: { requestId: host.requestId, status: 'built', reasons: [], referenceId: ref.referenceId } }));
  const reqs = await import('../../../../src/main/features/kstar/requirement-store');
  await reqs.replaceKstarTask(UID, { ...f.task, status: 'closed', requirementIds: [f.requirement.id], cogseedTaskId: host.taskId });
  return g;
}
async function closeConsumerRun(f: Awaited<ReturnType<typeof hostFixture>>, review = true) {
  const closed = await (await import('../../../../src/main/features/kstar/task-closure')).captureRuntimeKstarClosure({ userId: UID,
    runId: f.runId, request: f.req, events: [f.terminal], createdAt: f.card.createdAt, inferReview: async () => { throw new Error('no model'); } });
  const confirmed = review ? await (await import('../../../../src/main/features/kstar/review-service')).saveKstarReviewRecord(UID,
    { ...f.review, id: `ksr-${closed.episode.id}`, episodeId: closed.episode.id, evidenceRefs: [f.source] }) : undefined;
  return { episode: closed.episode, review: confirmed! };
}
async function unrelatedHistory(corruptLedger: boolean) {
  const receiver = await import('../../../../src/main/features/kstar/formation-receiver');
  const draft = (await receiver.readProductionFormationDrafts(UID))[0];
  const adapter = await import('../../../../src/main/features/kstar/formation-adapter');
  const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
  const referenceId = 'fref:unrelated-quality-old', instanceId = 'unrelated-quality-old', day = '2026-01-01';
  const oldDraft = { ...draft, referenceId, instanceId, acceptedAt: `${day}T00:00:00.000Z`, receipt: { ...draft.receipt,
    referenceId, idempotencyKey: referenceId, draftId: 'kdraft-unrelated-quality-old' } };
  const ledgerFile = kstarRecordPath(UID, 'formation-intake', `day-${day}`);
  const ledger = JSON.stringify({ schemaVersion: 1, ownerId: UID, id: `day-${day}`, day, drafts: [oldDraft] });
  fs.writeFileSync(ledgerFile, corruptLedger ? '{corrupt old ledger' : ledger);
  const referenceFile = kstarRecordPath(UID, adapter.FORMATION_REF_COLLECTION, adapter.formationRecordIdForReference(referenceId));
  fs.writeFileSync(referenceFile, '{corrupt unrelated reference');
  const records = await import('../../../../src/main/features/kstar/episode-store');
  return { referenceId, ledgerFile, ledger, ledgerReads: vi.spyOn(receiver, 'readProductionFormationDrafts'),
    referenceReads: vi.spyOn(adapter, 'loadFormationReference'), recordReads: vi.spyOn(records, 'readKstarJsonRecord') };
}
function expectNoHistoryReads(reads: Awaited<ReturnType<typeof unrelatedHistory>>) {
  expect(reads.ledgerReads).not.toHaveBeenCalled();
  expect(reads.recordReads.mock.calls.filter(([, collection]) => collection === 'formation-intake')).toEqual([]);
  expect(reads.referenceReads.mock.calls.map(([, id]) => id)).not.toContain(reads.referenceId);
}

it('QUALITY-r1 card notification targets both owning runs without reading unrelated corrupt history', async () => {
  const f = await acceptedConsumerFixture(), g = await secondAcceptedRun(f);
  await closeConsumerRun(f); await closeConsumerRun(g);
  // Original run has no completion marker yet; second has the durable built
  // marker. Both exact instances are readable, despite the newer reverse host.
  expect((await f.tasks.readCogSeedTask(UID, f.host.taskId))!.formationCapture).toBeUndefined();
  const reads = await unrelatedHistory(true);
  const cards = await import('../../../../src/main/features/kstar/evolution-card');
  const card = await cards.notifyRequirementSettled(UID, f.requirement.id, 'review_confirmed');
  expect(card).not.toBeNull(); expectNoHistoryReads(reads);
  expect([...new Set(reads.referenceReads.mock.calls.map(([, id]) => id))].sort()).toEqual([f.ref.referenceId, g.ref.referenceId].sort());
  const s = await submission();
  expect((await s.readFormationSubmission(UID, f.ref.referenceId))!.consumer).toMatchObject({ runtimeRunId: f.runId, reason: 'candidate_receipt_pending' });
  expect((await s.readFormationSubmission(UID, g.ref.referenceId))!.consumer).toMatchObject({ runtimeRunId: g.runId, reason: 'candidate_receipt_pending' });
  reads.referenceReads.mockClear();
  // The unchanged-card early return is still targeted and can repair late receipts.
  expect((await cards.notifyRequirementSettled(UID, f.requirement.id, 'review_confirmed'))!.fingerprint).toBe(card!.fingerprint);
  expectNoHistoryReads(reads);
});

it('QUALITY-r1 candidate callback recovers the requested older run merged receipt before card targets without unrelated reads', async () => {
  const f = await acceptedConsumerFixture(), g = await secondAcceptedRun(f);
  const closed = await closeConsumerRun(f); await closeConsumerRun(g);
  const reqs = await import('../../../../src/main/features/kstar/requirement-store');
  const cards = await import('../../../../src/main/features/kstar/evolution-card');
  const card = (await cards.notifyRequirementSettled(UID, f.requirement.id, 'review_confirmed'))!;
  const prior = await submit(await formationInput({ ...f, card }));
  const input = await formationInput({ ...f, ...closed, card, requirement: (await reqs.readKstarRequirement(UID, f.requirement.id))! });
  const c = await consumer();
  // Actual candidate commit succeeds but its consumer callback loses response.
  const fault = vi.spyOn(c, 'reconcileAcceptedFormationReferences').mockRejectedValueOnce(new Error('injected callback response loss'));
  const merged = await submit(input); fault.mockRestore();
  expect(merged.id).toBe(prior.id); expect(merged.kstarProvenance!.episodeIds).toEqual([f.episode.id]);
  expect((await (await submission()).readFormationSubmission(UID, f.ref.referenceId))!.consumer!.status).toBe('pending');
  expect((await cards.readEvolutionCard(UID, card.id))!.targets).toEqual([]);
  const secondBefore = JSON.stringify(await (await submission()).readFormationSubmission(UID, g.ref.referenceId));
  const quotaBefore = JSON.stringify(await (await import('../../../../src/main/features/kstar/formation-receiver')).readProductionFormationDrafts(UID));
  const reads = await unrelatedHistory(true);
  // Retrying the real write returns its existing merged receipt. Routing must
  // use THIS input proof, not the merged candidate's primary source proof.
  expect((await submit(input)).id).toBe(prior.id);
  expectNoHistoryReads(reads);
  expect([...new Set(reads.referenceReads.mock.calls.map(([, id]) => id))]).toEqual([f.ref.referenceId]);
  expect((await (await submission()).readFormationSubmission(UID, f.ref.referenceId))!.consumer).toMatchObject({ status: 'linked',
    candidateId: prior.id, runtimeRunId: f.runId, captureKey: input.captureKey });
  expect(JSON.stringify(await (await submission()).readFormationSubmission(UID, g.ref.referenceId))).toBe(secondBefore);
  fs.unlinkSync(reads.ledgerFile);
  reads.ledgerReads.mockRestore();
  expect(JSON.stringify(await (await import('../../../../src/main/features/kstar/formation-receiver')).readProductionFormationDrafts(UID))).toBe(quotaBefore);
});

it('QUALITY-r1 native closure reconciles only its exact run even with a same-requirement sibling and corrupt history', async () => {
  const f = await acceptedConsumerFixture(), g = await secondAcceptedRun(f);
  const before = JSON.stringify(await (await submission()).readFormationSubmission(UID, g.ref.referenceId));
  const reads = await unrelatedHistory(true);
  await closeConsumerRun(f, false);
  expectNoHistoryReads(reads);
  expect([...new Set(reads.referenceReads.mock.calls.map(([, id]) => id))]).toEqual([f.ref.referenceId]);
  expect(JSON.stringify(await (await submission()).readFormationSubmission(UID, g.ref.referenceId))).toBe(before);
});

it('QUALITY-r1 explicit history recovery still discovers accepted references before episode membership and isolates corrupt references', async () => {
  const f = await acceptedConsumerFixture(false);
  await closeConsumerRun(f, false); await publishNativeEvidence(f);
  const reads = await unrelatedHistory(false);
  const c = await consumer();
  await c.reconcileAcceptedFormationReferences(UID);
  expect(reads.ledgerReads).toHaveBeenCalledTimes(1);
  expect(reads.recordReads.mock.calls.some(([, collection]) => collection === 'formation-intake')).toBe(true);
  expect(reads.referenceReads.mock.calls.map(([, id]) => id)).toContain(reads.referenceId);
  expect((await (await submission()).readFormationSubmission(UID, f.ref.referenceId))!.consumer).toMatchObject({ runtimeRunId: f.runId,
    reason: 'review_unusable' });
  expect((await (await import('../../../../src/main/features/kstar/requirement-store')).readKstarRequirement(UID, f.requirement.id))!.episodeIds).toContain(`kse-${f.runId}`);
});

it('keeps one readable task→episode→review→reference→draft→candidate chain across duplicate closure events', async () => {
  const f = await hostFixture();
  const receiver = await import('../../../../src/main/features/kstar/formation-receiver');
  const deps = receiver.createProductionFormationDeps(UID);
  const auth = await (await import('../../../../src/main/features/kstar/authorization-adapter')).readCurrentAuthorization(UID,
    { ...deps.authorizationDeps, source: 'kstar_formation', kstarSourceAdmitted: () => true });
  expect((await f.formation.submitFormationDraft(UID, { referenceId: f.ref.referenceId, authorization: auth }, deps)).status).toBe('draft');
  const closed = await closeConsumerRun(f);
  const cards = await import('../../../../src/main/features/kstar/evolution-card');
  const card = (await cards.notifyRequirementSettled(UID, f.requirement.id, 'review_confirmed'))!;
  const requirements = await import('../../../../src/main/features/kstar/requirement-store');
  const requirement = (await requirements.readKstarRequirement(UID, f.requirement.id))!;
  const input = await formationInput({ ...f, requirement, card, episode: closed.episode, review: closed.review });
  const candidate = await submit(input);
  const draftRows = await receiver.readProductionFormationDrafts(UID);
  const state = (await (await submission()).readFormationSubmission(UID, f.ref.referenceId))!;
  expect(draftRows).toHaveLength(1);
  expect(draftRows[0]).toMatchObject({
    referenceId: f.ref.referenceId,
    instanceId: f.instance.instanceId,
    receipt: { referenceId: f.ref.referenceId, draftId: expect.any(String) },
  });
  expect(state).toMatchObject({
    phase: 'accepted',
    draftId: draftRows[0].receipt.draftId,
    consumer: {
      status: 'linked', reason: 'candidate_receipt_verified',
      runtimeRunId: f.runId, episodeId: closed.episode.id,
      cardId: card.id, reviewId: closed.review.id, candidateId: candidate.id,
    },
  });
  expect(closed.episode).toMatchObject({
    id: `kse-${f.runId}`, taskId: f.task.id,
    requirementId: f.requirement.id, taskRunId: f.runId,
  });
  expect(closed.review).toMatchObject({ id: `ksr-${closed.episode.id}`, episodeId: closed.episode.id });
  expect(requirement.episodeIds).toContain(closed.episode.id);

  const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
  const episodeFile = kstarRecordPath(UID, 'episodes', closed.episode.id);
  const reviewFile = kstarRecordPath(UID, 'reviews', closed.review.id);
  const episodeBefore = fs.readFileSync(episodeFile);
  const reviewBefore = fs.readFileSync(reviewFile);
  const draftBefore = JSON.stringify(draftRows);
  const closure = await import('../../../../src/main/features/kstar/task-closure');
  const run = { userId: UID, runId: f.runId, request: f.req, events: [f.terminal],
    createdAt: f.card.createdAt, inferReview: async () => { throw new Error('no model'); } };
  await closure.captureRuntimeKstarClosure(run);
  await closure.captureRuntimeKstarClosure(run);
  expect(fs.readFileSync(episodeFile)).toEqual(episodeBefore);
  expect(fs.readFileSync(reviewFile)).toEqual(reviewBefore);
  expect(JSON.stringify(await receiver.readProductionFormationDrafts(UID))).toBe(draftBefore);
  const after = (await (await submission()).readFormationSubmission(UID, f.ref.referenceId))!;
  expect(after.consumer).toMatchObject({ status: 'linked', candidateId: candidate.id, episodeId: closed.episode.id });
});
