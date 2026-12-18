import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { seedKstarFormation, UID } from '../../../helpers/kstar-formation-fixture';
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
const provider = vi.hoisted(() => ({ build: vi.fn(() => { throw new Error('REAL MODEL DISPATCH FORBIDDEN'); }) }));
vi.mock('../../../../src/main/model/core-agent/runner', () => ({ buildRunner: provider.build }));
vi.mock('../../../../src/main/features/auth', () => ({ hasConfiguredModel: () => ({ configured: true }) }));
let root: string, previous: string | undefined;
beforeEach(async () => { vi.resetModules(); provider.build.mockClear(); previous = process.env.COGSEED_WORKSPACE_ROOT;
 root = fs.mkdtempSync(path.join(os.tmpdir(), 'task4b-background-')); process.env.COGSEED_WORKSPACE_ROOT = root;
 (await import('../../../../src/main/features/users')).activateUser(UID);
});
afterEach(async () => { (await import('../../../../src/main/util/boot_init'))._resetForTests(); vi.restoreAllMocks();
 if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous;
 fs.rmSync(root, { recursive: true, force: true }); });

async function seedEvolution() {
 const source = await seedKstarFormation({ formalGroupSource: true });
 const store = await import('../../../../src/main/features/cognition/ontology-md/store');
 await store.createOntologyMd(UID, { id: 'reports', title: 'Reports', access: 'owner_only' });
 return source;
}

function ruleProposal(reviewId: string) {
 return { ontologyId: 'reports', summary: 'Include a verification section.', evidence: [`kstar-review:${reviewId}`],
  mutation: { kind: 'upsertRule', title: 'Verify report', body: 'Verify the report before delivery.' } };
}

it('configured model and factual draft quota do not authorize native default review or evolution fees', async () => {
 const f = await seedEvolution();
 const inference = await import('../../../../src/main/features/kstar/review-inference');
 const review = await inference.inferKstarReview(UID, f.episode);
 expect(review.inferenceMethod).toBe('unknown');
 expect(review.review.reason).toContain('background_model_allowance_missing');
 const e = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const card = await e.runKstarEvolutionForRequirement(UID, f.requirement.id);
 expect(card?.status).toBe('collecting');
 expect(card?.attempts).toHaveLength(0);
 expect(card?.evaluatedFingerprint).toBeUndefined(); expect(provider.build).not.toHaveBeenCalled();
});

it('disabled prevents supplied dispatch; retired catch-up stays off', async () => {
 const f = await seedEvolution(); const settings = await import('../../../../src/main/features/recall/capture-settings');
 await settings.updateRecallCaptureSettings(UID, { enabled: false });
 const model = vi.fn(async () => '{"skip":true}');
 const e = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const card = await e.runKstarEvolutionForRequirement(UID, f.requirement.id, { trigger: 'nightly_catchup', runModel: model });
 expect(model).not.toHaveBeenCalled(); expect(card?.evaluatedFingerprint).toBeUndefined();
 const r = await (await import('../../../../src/main/features/kstar/review-inference')).inferKstarReview(UID, f.episode, { runModel: model });
 expect(r.review.reason).toContain('background_learning_disabled'); expect(model).not.toHaveBeenCalled();
 await settings.updateRecallCaptureSettings(UID, { enabled: true });
 expect((await settings.readRecallCaptureSettings(UID)).catchUpMissed).toBe(false);
});

it('durable backlog older than 24h skips completed items before limit1 and advances consecutive runs', async () => {
 const f = await seedEvolution(); const requirements = await import('../../../../src/main/features/kstar/requirement-store');
 const cards = await import('../../../../src/main/features/kstar/evolution-card');
 const episodes = await import('../../../../src/main/features/kstar/episode-store');
 const reviews = await import('../../../../src/main/features/kstar/review-service');
 await cards.replaceEvolutionCard(UID, { ...f.card, status: 'no_change', evaluatedFingerprint: f.card.fingerprint } as any);
 for (const id of ['pending-a', 'pending-b']) {
  const episode = await episodes.writeKstarEpisode(UID, { ...f.episode, id: `kse-${id}`, requirementId: id });
  await reviews.saveKstarReviewRecord(UID, { ...reviews.createInitialKstarReview(episode), outcome: 'worse_than_expected',
   attribution: 'rule_gap', reason: 'Missing verification.', confidence: 0.9, reviewState: 'confirmed', reviewStatus: 'confirmed',
   lesson: 'Always include the verification section before delivery.' });
  await requirements.replaceKstarRequirement(UID, { ...f.requirement, id, episodeIds: [episode.id], closedAt: '2020-01-01T00:00:00.000Z' });
 }
 const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
 const model = vi.fn(async () => '{"skip":true}');
 await nightly.runNightlyEvolution(UID, 'nightly', { limit: 1, runModel: model } as any);
 await nightly.runNightlyEvolution(UID, 'nightly', { limit: 1, runModel: model } as any);
 expect((await cards.readEvolutionCard(UID, cards.evolutionCardId('pending-a')))?.attempts).toHaveLength(1);
 expect((await cards.readEvolutionCard(UID, cards.evolutionCardId('pending-b')))?.attempts).toHaveLength(1);
});

it.each(['no_review', 'error', 'cancelled'] as const)('caps every %s attempt without claiming unavailable input evaluated', async mode => {
 const f = await seedEvolution(); const cards = await import('../../../../src/main/features/kstar/evolution-card');
 if (mode === 'no_review') fs.rmSync((await import('../../../../src/main/features/kstar/paths')).kstarReviewPath(UID, f.review.id));
 const e = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const model = vi.fn(async () => { if (mode === 'cancelled') throw new DOMException('cancelled', 'AbortError'); throw new Error('fake unavailable'); });
 for (let n = 0; n < 5; n++) await e.runKstarEvolutionForRequirement(UID, f.requirement.id, { runModel: model });
 const card = await cards.readEvolutionCard(UID, f.card.id);
 expect(card?.attempts).toHaveLength(3); expect(model.mock.calls.length).toBeLessThanOrEqual(3);
 expect(card?.evaluatedFingerprint).toBeUndefined(); expect(card?.checkpoint?.state).toBe('retry_exhausted');
});

it('missing model authorization never consumes an attempt', async () => {
 const f = await seedEvolution();
 const e = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const cards = await import('../../../../src/main/features/kstar/evolution-card');
 for (let n = 0; n < 5; n++) await e.runKstarEvolutionForRequirement(UID, f.requirement.id);
 const card = await cards.readEvolutionCard(UID, f.card.id);
 expect(card?.status).toBe('collecting');
 expect(card?.attempts).toHaveLength(0);
 expect(card?.evaluatedFingerprint).toBeUndefined();
});

it('writes STARTED before costly work, cancels the same executor, restarts durable unfinished input', async () => {
 const f = await seedEvolution(); const cards = await import('../../../../src/main/features/kstar/evolution-card');
 const e = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
 let entered!: () => void; const started = new Promise<void>(r => entered = r);
 const model = vi.fn(async () => { const card = await cards.readEvolutionCard(UID, f.card.id);
  entered(); expect(card?.checkpoint).toMatchObject({ state: 'started', fingerprint: card?.fingerprint, inputFingerprint: card?.currentInputFingerprint });
  expect(card?.currentInputFingerprint).toMatch(/^[a-f0-9]{64}$/);
  return await new Promise<string>(() => {}); });
 const running = e.runKstarEvolutionForRequirement(UID, f.requirement.id, { runModel: model });
 await Promise.race([started, running.then(() => { throw new Error('executor returned before model checkpoint'); })]); await nightly.stopKstarEvolution(UID); await running;
 let card = await cards.readEvolutionCard(UID, f.card.id);
 expect(card?.checkpoint?.state).toBe('cancelled'); expect(card?.evaluatedFingerprint).toBeUndefined();
 vi.resetModules();
 (await import('../../../../src/main/features/users')).activateUser(UID);
 const restarted = await import('../../../../src/main/features/kstar/evolution-evaluate');
 card = await restarted.runKstarEvolutionForRequirement(UID, f.requirement.id, { runModel: async () => '{"skip":true}' });
 expect(card?.status).toBe('no_change'); expect(card?.attempts).toHaveLength(2);
});

it('dual taskclose/nightly triggers share one actual candidate receipt and no second model charge after response loss', async () => {
 const f = await seedEvolution();
 const submit = await import('../../../../src/main/features/cognition/scan/store');
 const actual = submit.writeCognitionScanProposal;
 vi.spyOn(submit, 'writeCognitionScanProposal').mockImplementationOnce(async (...args) => { await actual(...args); throw new Error('lost response after commit'); });
 const model = vi.fn(async () => JSON.stringify(ruleProposal(f.review.id)));
 const e = await import('../../../../src/main/features/kstar/evolution-evaluate');
 await e.runKstarEvolutionForRequirement(UID, f.requirement.id, { runModel: model });
 const [a] = await Promise.all([
  e.runKstarEvolutionForRequirement(UID, f.requirement.id, { trigger: 'requirement_closed', runModel: model }),
  (await import('../../../../src/main/features/kstar/nightly-evolution')).runNightlyEvolution(UID, 'nightly', { runModel: model }),
 ]);
 const b = await (await import('../../../../src/main/features/kstar/evolution-card')).readEvolutionCard(UID, f.card.id);
 expect(model).toHaveBeenCalledTimes(1); expect(a?.status).toBe('awaiting_confirmation'); expect(b?.status).toBe('awaiting_confirmation');
 expect(a?.targets).toEqual(b?.targets); expect(a?.targets).toHaveLength(1);
});

it('actual changed source invalidates done state and keeps evaluated fingerprint distinct', async () => {
 const f = await seedEvolution(); const e = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const first = await e.runKstarEvolutionForRequirement(UID, f.requirement.id, { runModel: async () => '{"skip":true}' });
 expect(first?.evaluatedFingerprint).toBe(first?.fingerprint);
 await (await import('../../../../src/main/features/kstar/review-service')).saveKstarReviewRecord(UID, { ...f.review, lesson: 'Changed actual input without relying on a new clock.' });
 const next = await (await import('../../../../src/main/features/kstar/evolution-card')).notifyRequirementSettled(UID, f.requirement.id, 'manual');
 expect(next?.fingerprint).not.toBe(first?.fingerprint); expect(next?.status).toBe('collecting');
 expect(next?.evaluatedFingerprint).toBe(first?.evaluatedFingerprint);
});

it('reconciles a real candidate receipt before an exhausted retry cap without new model work', async () => {
 const f = await seedEvolution(); const e = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const model = vi.fn(async () => JSON.stringify(ruleProposal(f.review.id)));
 const actual = (await e.runKstarEvolutionForRequirement(UID, f.requirement.id, { runModel: model }))!;
 const cards = await import('../../../../src/main/features/kstar/evolution-card');
 await cards.replaceEvolutionCard(UID, { ...actual, status: 'failed', evaluatedFingerprint: undefined, targets: [],
  attempts: Array.from({ length: 3 }, (_, n) => ({ ...actual.attempts[0], attempt: n + 1, outcome: 'failed' as const })),
  checkpoint: { state: 'retry_exhausted', attempt: 3, fingerprint: actual.fingerprint!, at: new Date().toISOString() } });
 const recovered = await e.runKstarEvolutionForRequirement(UID, f.requirement.id, { runModel: model });
 expect(recovered?.status).toBe('awaiting_confirmation'); expect(recovered?.targets).toEqual(actual.targets);
 expect(model).toHaveBeenCalledTimes(1); expect(recovered?.attempts).toHaveLength(3);
});

it('native finishClosure default retains terminal facts and conservative review with zero fee dispatch', async () => {
 const closure = await import('../../../../src/main/features/kstar/task-closure');
 const result = await closure.captureRuntimeKstarClosure({ userId: UID, runId: 'native-no-budget',
  request: { protocol_version: 1, type: 'run', request_id: 'native-request', runtime_session_id: 'mruntime-no-budget', user_id: UID,
   task: 'Produce a report', context: [], attachments: [] },
  events: [{ type: 'result', request_id: 'native-request', runtime_session_id: 'mruntime-no-budget', status: 'completed', text: 'A report was produced.' }],
  createdAt: new Date().toISOString() });
 expect(result.episode.r.finalText).toBe('A report was produced.');
 expect(result.review.inferenceMethod).toBe('auto'); expect(result.review.reviewStatus).toBe('skipped');
 expect(result.review.reason).toContain('task_review_terminal_source_unavailable');
 expect(provider.build).not.toHaveBeenCalled(); expect(result.candidates).toEqual([]);
});

it('retry-exhausted unavailable backlog never consumes the nightly done window', async () => {
 const f = await seedEvolution();
 fs.rmSync((await import('../../../../src/main/features/kstar/paths')).kstarReviewPath(UID, f.review.id));
 const e = await import('../../../../src/main/features/kstar/evolution-evaluate');
 for (let n = 0; n < 3; n++) await e.runKstarEvolutionForRequirement(UID, f.requirement.id);
 const owner = await import('../../../../src/main/features/kstar/nightly-evolution');
 const run = await owner.runNightlyEvolution(UID);
 expect(run).toMatchObject({ status: 'held', evaluated: 0, processed: 0, reason: 'no_review' });
 expect(run.windowKey).toBeUndefined(); expect(run.lastRunAt).toBeUndefined();
});
