import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { seedKstarFormation, UID } from '../../../helpers/kstar-formation-fixture';
import type { SkillEvalRunModel } from '../../../../src/main/features/skill_evolution/eval-runner';
// Real runSkillEvals reads the confirmed staged body and cases, parses this
// deterministic verdict, and persists its receipt before actual publication.
const passedEvalModel = vi.fn<SkillEvalRunModel>(async input => {
 expect(input.systemPrompt).toContain('Check evidence.');
 expect(JSON.parse(input.message).cases).toMatchObject([{ input: 'x', expected: 'y' }]);
 return JSON.stringify({ passed: true, reason: 'deterministic publication fixture' });
});
const provider = vi.hoisted(() => ({ build: vi.fn(() => { throw new Error('REAL MODEL DISPATCH FORBIDDEN'); }) }));
vi.mock('../../../../src/main/model/core-agent/runner', () => ({ buildRunner: provider.build }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../../../src/main/features/security/sentry-adapter', () => ({ scanSkillDir: async () => ({ outcome: 'pass' }), scanVerdictBlocksInstall: () => false }));
let root: string, previous: string | undefined;
beforeEach(() => { vi.resetModules(); passedEvalModel.mockClear(); provider.build.mockClear(); previous = process.env.COGSEED_WORKSPACE_ROOT;
 root = fs.mkdtempSync(path.join(os.tmpdir(), 'task4b-skills-')); process.env.COGSEED_WORKSPACE_ROOT = root; });
afterEach(() => { vi.restoreAllMocks(); if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous;
 fs.rmSync(root, { recursive: true, force: true }); expect(provider.build).not.toHaveBeenCalled(); });
async function fixture() {
 const f = await seedKstarFormation({ formalGroupSource: true });
 const episodes = await import('../../../../src/main/features/kstar/episode-store');
 const now = new Date(Date.now() + 1000).toISOString();
 const episode = { ...f.episode, sessionId: `gconv-${f.requirement.conversationId}`, sessionKind: 'group_chat' as const, reuseTurnIds: ['own-turn'], updatedAt: now };
 await episodes.replaceKstarJsonRecord(UID, 'episodes', episode);
 const review = { ...f.review, attribution: 'skill_gap' as const };
 await (await import('../../../../src/main/features/kstar/review-service')).saveKstarReviewRecord(UID, review);
 const cards = await import('../../../../src/main/features/kstar/evolution-card');
 const card = (await cards.notifyRequirementSettled(UID, f.requirement.id, 'manual'))!;
 const executions = await import('../../../../src/main/features/execution-records');
 for (const [turn, mid] of [['own-turn', 'own-final'], ['neighbor-turn', 'neighbor-final']]) {
  await executions.create(UID, { executionId: `turn-${turn}`, kind: 'core-agent', sessionId: `agent-worker-${turn}`, conversationId: f.requirement.conversationId,
   agentId: 'actor-a', boundary: 'real', permissionMode: 'standard', bindResultMessage: true });
  await executions.complete(UID, `turn-${turn}`, { status: 'completed' });
  await executions.bindCompletedResultMessage(UID, `turn-${turn}`, f.requirement.conversationId, { id: mid, refs: [{ kind: 'message', id: mid, status: 'readable', contentHash: 'a'.repeat(64) }] });
 }
 const signalPath = (await import('../../../../src/main/paths')).signalsDailyFile(UID);
 fs.mkdirSync(path.dirname(signalPath), { recursive: true });
 fs.writeFileSync(signalPath, [['alpha', 'own-final', 'actor-a'], ['beta', 'own-final', 'actor-a'], ['neighbor', 'neighbor-final', 'actor-a'], ['wrong-actor', 'own-final', 'actor-b'], ['turn-only', 'own-turn', 'actor-a']].map(([skill, mid, actor], i) => JSON.stringify({
  id: `sig-${i}`, ts: new Date().toISOString(), type: 'skill_invoked', source: 'event', cid: f.requirement.conversationId, aid: actor, turn_id: mid,
  context_ref: { msg_ids: [mid] }, extractor_version: 'test', delta: { skill_id: skill },
 })).join('\n')+'\n');
 for (const skill of ['alpha', 'beta', 'neighbor', 'injected', 'wrong-actor', 'turn-only']) {
  const dir = path.join(root, UID, 'cloud', 'skills', skill); fs.mkdirSync(path.join(dir, 'evals'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: "${skill}"\ndescription: "Verify claims"\n---\n\n# Verification\nOriginal text.\n`);
  fs.writeFileSync(path.join(dir, 'evals', 'evals.json'), JSON.stringify({ cases: [{ input: 'x', expect: 'y' }] }));
 }
 (await import('../../../../src/main/features/users')).activateUser(UID);
 return { ...f, episode, review, card };
}
it('only explicit uid exact episode/turn/actor/final-message positives select targets; injected IDs cannot widen', async () => {
 const f = await fixture();
 const signal = await import('../../../../src/main/features/kstar/skill-evolution-signal');
 const model = vi.fn(async () => '{"skip":true}');
 await signal.proposeSkillEvolutionFromRetrospective(UID, f.requirement, { runModel: model, invokedSkillIds: ['neighbor', 'injected', 'wrong-actor', 'turn-only'] });
 expect(model).not.toHaveBeenCalled();
 await signal.proposeSkillEvolutionFromRetrospective(UID, f.requirement, { runModel: model });
 expect(model.mock.calls.map(c => JSON.parse(c[0].message).skillId).sort()).toEqual(['alpha', 'beta']);
});
it('one target awaiting confirmation and one failed never become all done; retry reuses first real proposal without redrafting', async () => {
 const f = await fixture(); const signal = await import('../../../../src/main/features/kstar/skill-evolution-signal');
 const service = await import('../../../../src/main/features/skill_evolution/service');
 const draft = vi.fn(async input => JSON.parse(input.message).skillId === 'beta' ? 'invalid' : JSON.stringify({ file: 'SKILL.md', find: 'Original text.', replace: 'Check evidence.', rationale: 'Verify' }));
 const evolution = await import('../../../../src/main/features/kstar/evolution-skill');
 const a = await evolution.evolveSkillsFromReview(UID, f, { runModel: draft });
 expect(a.status).toBe('failed'); expect(a.targets).toEqual(expect.arrayContaining([
  expect.objectContaining({ skillId: 'alpha', status: 'awaiting_confirmation' }), expect.objectContaining({ skillId: 'beta', status: 'failed' }),
 ]));
 const b = await evolution.evolveSkillsFromReview(UID, f, { runModel: draft });
 expect(b.status).toBe('failed'); expect(draft.mock.calls.filter(c => JSON.parse(c[0].message).skillId === 'alpha')).toHaveLength(1);
 expect(service.listSkillEvolutionProposals(UID, { skillId: 'alpha' })).toHaveLength(1);
});
it('recovers a staged proposal response loss before a second model call', async () => {
 const f = await fixture(); const service = await import('../../../../src/main/features/skill_evolution/service');
 const actual = service.proposeSkillEvolution;
 vi.spyOn(service, 'proposeSkillEvolution').mockImplementationOnce(async (...args) => { await actual(...args); throw new Error('lost staged receipt'); });
 const draft = vi.fn(async () => JSON.stringify({ file: 'SKILL.md', find: 'Original text.', replace: 'Check evidence.', rationale: 'Verify' }));
 const signal = await import('../../../../src/main/features/kstar/skill-evolution-signal');
 await signal.proposeSkillEvolutionFromRetrospective(UID, f.requirement, { invokedSkillIds: ['alpha'], runModel: draft });
 const retry = await signal.proposeSkillEvolutionFromRetrospective(UID, f.requirement, { invokedSkillIds: ['alpha'], runModel: draft });
 expect(retry.staged).toHaveLength(1); expect(draft).toHaveBeenCalledTimes(1);
});

it('awaiting card reconciles actual committed publication after append response loss, with no redraft', async () => {
 const f = await fixture(); const evolution = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const draft = vi.fn(async () => JSON.stringify({ file: 'SKILL.md', find: 'Original text.', replace: 'Check evidence.', rationale: 'Verify' }));
 const card = (await evolution.runKstarEvolutionForRequirement(UID, f.requirement.id, { runModel: draft, invokedSkillIds: ['alpha'] }))!;
 expect(card.status).toBe('awaiting_confirmation');
 const target = card.targets[0]; if (target.kind !== 'skill') throw new Error('skill target required');
 const service = await import('../../../../src/main/features/skill_evolution/service');
 const ack = { acknowledgedAt: new Date().toISOString() };
 await service.confirmSkillEvolution(UID, 'alpha', target.proposalId, { userId: UID }, { rendererAcknowledgement: ack });
 const versions = await import('../../../../src/main/features/skills/version-store');
 const actualAppend = versions.appendFullSkillVersion;
 const append = vi.spyOn(versions, 'appendFullSkillVersion').mockImplementationOnce(async (...args) => { await actualAppend(...args); throw new Error('lost actual commit'); });
 expect((await service.promoteSkillEvolutionForKstar(UID, 'alpha', target.proposalId, { cardId: f.card.id, reviewIds: [f.review.id], acknowledgement: ack }, { evalModel: passedEvalModel })).promoted).toBe(false);
 const recovered = await evolution.runKstarEvolutionForRequirement(UID, f.requirement.id, { runModel: draft, invokedSkillIds: ['alpha'] });
 expect(recovered?.status).toBe('applied'); expect(recovered?.targets[0]).toMatchObject({ kind: 'skill', skillId: 'alpha', status: 'applied', promotedRevisionId: expect.any(String) });
 expect(append).toHaveBeenCalledTimes(1); expect(passedEvalModel).toHaveBeenCalledTimes(1);
 expect(draft).toHaveBeenCalledTimes(1); expect(await versions.listSkillVersions(UID, 'alpha')).toHaveLength(2);
});

it('no-budget SKILL evolution stays held in both durable card and owning status without dispatch', async () => {
 const f = await fixture(); const e = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const card = await e.runKstarEvolutionForRequirement(UID, f.requirement.id);
 expect(card).toMatchObject({ status: 'blocked' }); expect(card?.evaluatedFingerprint).toBeUndefined();
 const status = await (await import('../../../../src/main/features/kstar/nightly-evolution')).readKstarEvolutionStatus(UID);
 expect(status.sweep).toMatchObject({ status: 'held', reason: 'background_model_allowance_missing' });
 expect(status.window.state).toBe('failure_held');
});

it.each([true, false])('SPEC P1 final-attempt response loss: committed=%s recovers only an existing exact proposal before both caps', async committed => {
 const f = await fixture();
 const service = await import('../../../../src/main/features/skill_evolution/service');
 const actual = service.proposeSkillEvolution;
 const propose = vi.fn(async (...args: Parameters<typeof actual>) => {
  if (committed) await actual(...args);
  throw new Error(committed ? 'lost final staged response' : 'failed before proposal commit');
 });
 const model = vi.fn()
  .mockRejectedValueOnce(new Error('first draft unavailable'))
  .mockRejectedValueOnce(new Error('second draft unavailable'))
  .mockResolvedValueOnce(JSON.stringify({ file: 'SKILL.md', find: 'Original text.', replace: 'Check evidence.', rationale: 'Verify' }));
 const signal = await import('../../../../src/main/features/kstar/skill-evolution-signal');
 for (let n = 0; n < 3; n++) await signal.proposeSkillEvolutionFromRetrospective(UID, f.requirement, { invokedSkillIds: ['alpha'], runModel: model, propose });
 expect(model).toHaveBeenCalledTimes(3); expect(propose).toHaveBeenCalledTimes(1);
 const store = await import('../../../../src/main/features/kstar/episode-store');
 const receipt = (await store.listKstarJsonRecords(UID, 'evolution-skill-inputs')).find(row => row.skillId === 'alpha')!;
 expect(receipt).toMatchObject({ attempts: 3, preparedId: expect.any(String), draft: { preparedId: receipt.preparedId } });
 expect(receipt.proposalId).toBeUndefined();
 const proposals = service.listSkillEvolutionProposals(UID, { skillId: 'alpha' });
 expect(proposals).toHaveLength(committed ? 1 : 0);
 const versions = await import('../../../../src/main/features/skills/version-store');
 const beforeVersions = await versions.listSkillVersions(UID, 'alpha');
 const cards = await import('../../../../src/main/features/kstar/evolution-card');
 const attempts = Array.from({ length: 3 }, (_, index) => ({ attempt: index + 1, trigger: 'manual' as const,
  at: new Date().toISOString(), fingerprint: f.card.fingerprint!, reviewIds: [f.review.id], episodeIds: [f.episode.id],
  outcome: 'failed' as const, reasons: ['response_unavailable'], targets: [] }));
 await cards.replaceEvolutionCard(UID, { ...f.card, status: 'failed', attempts,
  checkpoint: { state: 'retry_exhausted', fingerprint: f.card.fingerprint!, attempt: 3, at: new Date().toISOString() } });
 // Simulate a process restart. Recovery receives no model dispatch and no new-work allowance.
 vi.resetModules();
 const restartedService = await import('../../../../src/main/features/skill_evolution/service');
 const unexpectedPropose = vi.spyOn(restartedService, 'proposeSkillEvolution');
 const result = await (await import('../../../../src/main/features/kstar/evolution-evaluate')).runKstarEvolutionForRequirement(UID, f.requirement.id, { invokedSkillIds: ['alpha'] });
 expect(result?.status).toBe(committed ? 'awaiting_confirmation' : 'failed');
 expect(result?.attempts).toEqual(attempts);
 const afterReceipt = await (await import('../../../../src/main/features/kstar/episode-store')).readKstarJsonRecord(UID, 'evolution-skill-inputs', receipt.id);
 expect(afterReceipt?.attempts).toBe(3); expect(afterReceipt?.draft).toEqual(receipt.draft);
 if (committed) {
  expect(result?.targets).toEqual([expect.objectContaining({ skillId: 'alpha', proposalId: proposals[0].id, status: 'awaiting_confirmation' })]);
  expect(afterReceipt?.proposalId).toBe(proposals[0].id);
 } else {
  expect(afterReceipt).toEqual(receipt); expect(result?.targets).toEqual([]);
 }
 expect(unexpectedPropose).not.toHaveBeenCalled(); expect(model).toHaveBeenCalledTimes(3);
 expect(restartedService.listSkillEvolutionProposals(UID, { skillId: 'alpha' })).toEqual(proposals);
 expect(await (await import('../../../../src/main/features/skills/version-store')).listSkillVersions(UID, 'alpha')).toEqual(beforeVersions);
});

async function regressionSource(f: Awaited<ReturnType<typeof fixture>>, suffix: string, attemptCount = 0) {
 const requirements = await import('../../../../src/main/features/kstar/requirement-store');
 const episodes = await import('../../../../src/main/features/kstar/episode-store');
 const reviews = await import('../../../../src/main/features/kstar/review-service');
 const recallStore = await import('../../../../src/main/features/recall/store');
 const regTask = { ...f.task, id: `kst-regression-${suffix}`, requirementIds: [`ksr-regression-${suffix}`] };
 await requirements.replaceKstarTask(UID, regTask);
 const projId = `proj-regression-${suffix}`;
 const origProj = await recallStore.readRecallJsonRecord(UID, 'projections', f.episode.projectionId!);
 await recallStore.writeRecallJsonRecord(UID, 'projections', projId, { ...origProj!, id: projId, taskRunId: regTask.id });
 const requirement = { ...f.requirement, id: `ksr-regression-${suffix}`, taskId: regTask.id,
  projectionId: projId, projectionIds: [projId], episodeIds: [`kse-regression-${suffix}`] };
 await requirements.replaceKstarRequirement(UID, requirement);
 const episode = { ...f.episode, id: requirement.episodeIds[0], taskId: regTask.id, requirementId: requirement.id, projectionId: projId };
 await episodes.replaceKstarJsonRecord(UID, 'episodes', episode);
 // This negative execution actually used the published versions. Membership
 // alone does not establish which promotion is eligible for a fresh rollback.
 const service = await import('../../../../src/main/features/skill_evolution/service');
 const skillUsage = Object.fromEntries(service.listSkillEvolutionProposals(UID)
  .filter(proposal => proposal.status === 'promoted' && proposal.promotedVersion)
  .map(proposal => [proposal.skillId, { skillId: proposal.skillId, version: proposal.promotedVersion!, system: 'A.custom' as const,
   invokedTurns: 1, lastInvokedAt: episode.updatedAt, source: 'signal' as const }]));
 const review = await reviews.saveKstarReviewRecord(UID, { ...f.review, id: `ksr-${episode.id}`, episodeId: episode.id, skillUsage });
 const cards = await import('../../../../src/main/features/kstar/evolution-card');
 let card = (await cards.notifyRequirementSettled(UID, requirement.id, 'manual'))!;
 const attempts = Array.from({ length: attemptCount }, (_, i) => ({ attempt: i + 1, trigger: 'manual' as const,
  at: new Date().toISOString(), fingerprint: card.fingerprint!, reviewIds: [review.id], episodeIds: [episode.id],
  outcome: 'failed' as const, reasons: ['previous_failure'], targets: [] }));
 if (attemptCount) card = await cards.replaceEvolutionCard(UID, { ...card, status: 'failed', attempts,
  checkpoint: { state: 'retryable', fingerprint: card.fingerprint!, attempt: attemptCount, at: new Date().toISOString() } });
 return { requirement, episode, review, card };
}
async function promotedSkills(f: Awaited<ReturnType<typeof fixture>>, skillIds = ['alpha']) {
 const e = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const model = vi.fn(async () => JSON.stringify({ file: 'SKILL.md', find: 'Original text.', replace: 'Check evidence.', rationale: 'Verify' }));
 const staged = (await e.runKstarEvolutionForRequirement(UID, f.requirement.id, { runModel: model, invokedSkillIds: skillIds }))!;
 expect(staged.status).toBe('awaiting_confirmation');
 const service = await import('../../../../src/main/features/skill_evolution/service');
 for (const target of staged.targets) {
  if (target.kind !== 'skill') throw new Error('expected skill');
  const acknowledgement = { acknowledgedAt: new Date().toISOString() };
  await service.confirmSkillEvolution(UID, target.skillId, target.proposalId, { userId: UID }, { rendererAcknowledgement: acknowledgement });
  expect(await service.promoteSkillEvolutionForKstar(UID, target.skillId, target.proposalId,
   { cardId: f.card.id, reviewIds: [f.review.id], acknowledgement }, { evalModel: passedEvalModel })).toMatchObject({ promoted: true });
  expect(service.readSkillEvolutionProposal(UID, target.skillId, target.proposalId)?.eval).toMatchObject({ status: 'passed', cases: 1 });
 }
 expect(passedEvalModel).toHaveBeenCalledTimes(staged.targets.length);
 // Reflect the actual promotion before introducing regression sources.
 await e.runKstarEvolutionForRequirement(UID, f.requirement.id, { invokedSkillIds: skillIds });
 return { service, model, targets: staged.targets };
}
it.each(['missing', 'different', 'ambiguous'] as const)('fresh rollback requires the exact actually used version (%s)', async kind => {
 const f = await fixture(); const { service } = await promotedSkills(f);
 const q = await regressionSource(f, `version-${kind}`);
 const reviews = await import('../../../../src/main/features/kstar/review-service');
 const usage = q.review.skillUsage!.alpha;
 await reviews.saveKstarReviewRecord(UID, { ...q.review, skillUsage: kind === 'missing' ? undefined : {
  alpha: { ...usage, version: kind === 'different' ? `older-${usage.version}` : `${usage.version},older` },
 } });
 const versions = await import('../../../../src/main/features/skills/version-store');
 const before = await versions.listSkillVersions(UID, 'alpha');
 const rollback = vi.spyOn(service, 'rollbackSkillEvolutionForKstar');
 const model = vi.fn(async () => '{"skip":true}');
 await (await import('../../../../src/main/features/kstar/evolution-evaluate')).runKstarEvolutionForRequirement(UID,
  q.requirement.id, { invokedSkillIds: ['alpha'], runModel: model });
 expect(rollback).not.toHaveBeenCalled();
 expect(await versions.listSkillVersions(UID, 'alpha')).toEqual(before);
 const card = await (await import('../../../../src/main/features/kstar/evolution-card')).readEvolutionCard(UID, q.card.id);
 const receipts = (await (await import('../../../../src/main/features/kstar/episode-store')).listKstarJsonRecords(UID, 'evolution-skill-inputs'))
  .filter(row => row.fingerprint === card?.fingerprint);
 expect(receipts.every(receipt => receipt.rollback === undefined)).toBe(true);
 expect(model.mock.calls.length, JSON.stringify(card)).toBe(kind === 'ambiguous' ? 0 : 1);
});

it('SPEC r2 F1 exhausted and limit1 prechecks cannot start new rollbacks; selected work has STARTED', async () => {
 const f = await fixture(); const { service } = await promotedSkills(f, ['alpha', 'beta']);
 const exhausted = await regressionSource(f, 'exhausted', 3);
 const e = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const actual = service.rollbackSkillEvolutionForKstar;
 const rollback = vi.spyOn(service, 'rollbackSkillEvolutionForKstar');
 await e.runKstarEvolutionForRequirement(UID, exhausted.requirement.id);
 expect(rollback).not.toHaveBeenCalled();
 const a = await regressionSource(f, 'batch-a', 1), b = await regressionSource(f, 'batch-b', 1);
 const cards = await import('../../../../src/main/features/kstar/evolution-card');
 rollback.mockRestore();
 const observations: string[] = [];
 const spy = vi.spyOn(service, 'rollbackSkillEvolutionForKstar').mockImplementation(async (...args) => {
  const source = args[3].includes(a.review.id) ? a : b;
  const card = await cards.readEvolutionCard(UID, source.card.id);
  expect(card?.checkpoint).toMatchObject({ state: 'started', fingerprint: source.card.fingerprint, attempt: 2 });
  observations.push(source.requirement.id);
  return actual(...args);
 });
 const run = await (await import('../../../../src/main/features/kstar/nightly-evolution')).runNightlyEvolution(UID, 'nightly', { limit: 1, invokedSkillIds: ['alpha', 'beta'] });
 const receipt = await (await import('../../../../src/main/features/kstar/nightly-evolution')).readNightlyRun(UID, run.runId);
 expect(run.processed, JSON.stringify(receipt)).toBe(1); expect(spy).toHaveBeenCalledTimes(2);
 expect(new Set(observations).size).toBe(1);
 const untouched = observations[0] === a.requirement.id ? b : a;
 expect((await cards.readEvolutionCard(UID, untouched.card.id))?.attempts).toHaveLength(1);
});

it.each(['actual-commit', 'metadata-complete'])('SPEC r2 F2 rollback %s response loss recovers exact binding before cap without work', async loss => {
 const f = await fixture(); const { service, model, targets } = await promotedSkills(f);
 const q = await regressionSource(f, 'loss', 2);
 const versions = await import('../../../../src/main/features/skills/version-store');
 if (loss === 'actual-commit') {
  const append = versions.appendFullSkillVersion;
  vi.spyOn(versions, 'appendFullSkillVersion').mockImplementationOnce(async (...args) => { await append(...args); throw new Error('lost rollback commit response'); });
 } else {
  const rollback = service.rollbackSkillEvolutionForKstar;
  vi.spyOn(service, 'rollbackSkillEvolutionForKstar').mockImplementationOnce(async (...args) => { expect(await rollback(...args)).toMatchObject({ rolledBack: true }); throw new Error('lost outer rollback response'); });
 }
 const e = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const failed = (await e.runKstarEvolutionForRequirement(UID, q.requirement.id, { invokedSkillIds: ['alpha'] }))!;
 expect(failed.status).toBe('failed'); expect(failed.attempts).toHaveLength(3);
 const store = await import('../../../../src/main/features/kstar/episode-store');
 const binding = (await store.listKstarJsonRecords(UID, 'evolution-skill-inputs')).find(r => r.fingerprint === q.card.fingerprint && r.skillId === 'alpha');
 expect(binding).toMatchObject({ rollback: { proposalId: targets[0].proposalId, cardId: q.card.id, reviewId: q.review.id,
  episodeId: q.episode.id, fingerprint: q.card.fingerprint }, attempts: 1 });
 const beforeVersions = await versions.listSkillVersions(UID, 'alpha');
 expect(beforeVersions).toHaveLength(3);
 vi.restoreAllMocks(); vi.resetModules();
 const restarted = await import('../../../../src/main/features/skill_evolution/service');
 const writer = vi.spyOn(restarted, 'rollbackSkillEvolutionForKstar'), propose = vi.spyOn(restarted, 'proposeSkillEvolution');
 const recovered = (await (await import('../../../../src/main/features/kstar/evolution-evaluate')).runKstarEvolutionForRequirement(UID, q.requirement.id, { invokedSkillIds: ['alpha'] }))!;
 expect(recovered.status).toBe('applied'); expect(recovered.attempts).toEqual(failed.attempts);
 expect(recovered.targets).toEqual([expect.objectContaining({ skillId: 'alpha', proposalId: targets[0].proposalId, status: 'rolled_back' })]);
 expect((await (await import('../../../../src/main/features/kstar/episode-store')).readKstarJsonRecord(UID, 'evolution-skill-inputs', binding!.id))?.attempts).toBe(1);
 expect(await (await import('../../../../src/main/features/skills/version-store')).listSkillVersions(UID, 'alpha')).toEqual(beforeVersions);
 expect(writer).not.toHaveBeenCalled(); expect(propose).not.toHaveBeenCalled(); expect(model).toHaveBeenCalledTimes(1);
});

it('SPEC r2 F3 selected high-confidence stored episode stays identical through draft attempt and reconciliation', async () => {
 const f = await fixture();
 const episodes = await import('../../../../src/main/features/kstar/episode-store');
 const reviews = await import('../../../../src/main/features/kstar/review-service');
 await reviews.saveKstarReviewRecord(UID, { ...f.review, confidence: 0.8 });
 const b = { ...f.episode, id: 'kse-higher-confidence' };
 await episodes.replaceKstarJsonRecord(UID, 'episodes', b);
 const reviewB = await reviews.saveKstarReviewRecord(UID, { ...f.review, id: `ksr-${b.id}`, episodeId: b.id, confidence: 0.9, reason: 'Selected B verification.' });
 await (await import('../../../../src/main/features/kstar/requirement-store')).replaceKstarRequirement(UID, { ...f.requirement, episodeIds: [f.episode.id, b.id] });
 const model = vi.fn(async () => JSON.stringify({ file: 'SKILL.md', find: 'Original text.', replace: 'Check evidence.', rationale: 'Verify' }));
 const e = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const card = (await e.runKstarEvolutionForRequirement(UID, f.requirement.id, { invokedSkillIds: ['alpha'], runModel: model }))!;
 expect(card.status).toBe('awaiting_confirmation');
 expect(card.attempts.at(-1)).toMatchObject({ episodeIds: [b.id], reviewIds: [reviewB.id] });
 const before = card.attempts;
 const recovered = await e.runKstarEvolutionForRequirement(UID, f.requirement.id, { invokedSkillIds: ['alpha'] });
 expect(recovered?.status).toBe('awaiting_confirmation'); expect(recovered?.attempts).toEqual(before);
 expect(model).toHaveBeenCalledTimes(1);
 expect(JSON.parse(model.mock.calls[0][0].message).lessons).toContain('Selected B verification.');
});

it('SPEC r3 P2 declined target cannot block same-source recovery of another actual published target', async () => {
 const f = await fixture();
 const e = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const service = await import('../../../../src/main/features/skill_evolution/service');
 const model = vi.fn(async input => JSON.parse(input.message).skillId === 'alpha' ? '{"skip":true}'
  : JSON.stringify({ file: 'SKILL.md', find: 'Original text.', replace: 'Check evidence.', rationale: 'Verify' }));
 const card = (await e.runKstarEvolutionForRequirement(UID, f.requirement.id, { runModel: model }))!;
 expect(card.status).toBe('awaiting_confirmation');
 expect(card.targets).toEqual([
  expect.objectContaining({ skillId: 'alpha', status: 'skipped', failureCode: 'model_declined:alpha' }),
  expect.objectContaining({ skillId: 'beta', status: 'awaiting_confirmation' }),
 ]);
 const b = card.targets[1]; if (b.kind !== 'skill') throw new Error('skill target required');
 const acknowledgement = { acknowledgedAt: new Date().toISOString() };
 await service.confirmSkillEvolution(UID, 'beta', b.proposalId, { userId: UID }, { rendererAcknowledgement: acknowledgement });
 expect(await service.promoteSkillEvolutionForKstar(UID, 'beta', b.proposalId,
  { cardId: card.id, reviewIds: [f.review.id], acknowledgement }, { evalModel: passedEvalModel })).toMatchObject({ promoted: true });
 expect(passedEvalModel).toHaveBeenCalledTimes(1);
 expect(service.readSkillEvolutionProposal(UID, 'beta', b.proposalId)?.eval).toMatchObject({ status: 'passed', cases: 1 });
 const store = await import('../../../../src/main/features/kstar/episode-store');
 const receipts = await store.listKstarJsonRecords(UID, 'evolution-skill-inputs');
 expect(receipts.find(r => r.skillId === 'alpha')).toMatchObject({ state: 'declined', attempts: 1, fingerprint: card.fingerprint });
 const versions = await import('../../../../src/main/features/skills/version-store');
 const beforeVersions = await Promise.all(['alpha', 'beta'].map(id => versions.listSkillVersions(UID, id)));
 const proposalIds = service.listSkillEvolutionProposals(UID).map(p => p.id);
 const prepare = vi.spyOn(service, 'prepareSkillEvolution'), propose = vi.spyOn(service, 'proposeSkillEvolution');
 const publish = vi.spyOn(service, 'promoteSkillEvolutionForKstar'), rollback = vi.spyOn(service, 'rollbackSkillEvolutionForKstar');
 const writer = vi.spyOn(await import('../../../../src/main/features/skills/version-mutation-service'), 'applySkillTreeVersion');
 // No model callback: only actual existing per-target receipts may complete this unchanged source.
 const recovered = (await e.runKstarEvolutionForRequirement(UID, f.requirement.id))!;
 expect(recovered.status).toBe('applied');
 expect(recovered.fingerprint).toBe(card.fingerprint); expect(recovered.evaluatedFingerprint).toBe(card.fingerprint);
 expect(recovered.targets).toEqual([
  expect.objectContaining({ skillId: 'alpha', status: 'skipped', failureCode: 'model_declined:alpha' }),
  expect.objectContaining({ skillId: 'beta', proposalId: b.proposalId, status: 'applied', promotedRevisionId: expect.any(String) }),
 ]);
 expect(recovered.attempts).toEqual(card.attempts);
 expect(await store.listKstarJsonRecords(UID, 'evolution-skill-inputs')).toEqual(receipts);
 expect(await Promise.all(['alpha', 'beta'].map(id => versions.listSkillVersions(UID, id)))).toEqual(beforeVersions);
 expect(service.listSkillEvolutionProposals(UID).map(p => p.id)).toEqual(proposalIds);
 expect(model).toHaveBeenCalledTimes(2);
 for (const spy of [prepare, propose, publish, rollback, writer]) expect(spy).not.toHaveBeenCalled();
});

it('SPEC r4 P2 exhausted failed target cannot discard another target actual publication receipt', async () => {
 const f = await fixture();
 const e = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const service = await import('../../../../src/main/features/skill_evolution/service');
 const model = vi.fn(async input => JSON.parse(input.message).skillId === 'alpha'
  ? '{"file":"../outside","find":"Original text.","replace":"bad"}'
  : JSON.stringify({ file: 'SKILL.md', find: 'Original text.', replace: 'Check evidence.', rationale: 'Verify' }));
 let card = f.card;
 for (let i = 0; i < 3; i++) {
  card = (await e.runKstarEvolutionForRequirement(UID, f.requirement.id, { runModel: model }))!;
  expect(card.status).toBe('failed'); expect(card.attempts).toHaveLength(i + 1);
 }
 expect(card.checkpoint?.state).toBe('retry_exhausted'); expect(card.evaluatedFingerprint).not.toBe(card.fingerprint);
 const a = card.targets.find(t => t.kind === 'skill' && t.skillId === 'alpha')!;
 const b = card.targets.find(t => t.kind === 'skill' && t.skillId === 'beta')!;
 expect(a).toMatchObject({ status: 'failed', failureCode: 'patch_draft_invalid:alpha' });
 expect(b).toMatchObject({ status: 'awaiting_confirmation' });
 if (b.kind !== 'skill') throw new Error('skill target required');
 const acknowledgement = { acknowledgedAt: new Date().toISOString() };
 await service.confirmSkillEvolution(UID, 'beta', b.proposalId, { userId: UID }, { rendererAcknowledgement: acknowledgement });
 expect(await service.promoteSkillEvolutionForKstar(UID, 'beta', b.proposalId,
  { cardId: card.id, reviewIds: [f.review.id], acknowledgement }, { evalModel: passedEvalModel })).toMatchObject({ promoted: true });
 expect(passedEvalModel).toHaveBeenCalledTimes(1);
 expect(service.readSkillEvolutionProposal(UID, 'beta', b.proposalId)?.eval).toMatchObject({ status: 'passed', cases: 1 });
 const store = await import('../../../../src/main/features/kstar/episode-store');
 const receipts = await store.listKstarJsonRecords(UID, 'evolution-skill-inputs');
 expect(receipts.find(r => r.skillId === 'alpha')).toMatchObject({ attempts: 3, state: 'failed' });
 expect(receipts.find(r => r.skillId === 'beta')).toMatchObject({ attempts: 1, proposalId: b.proposalId });
 const versions = await import('../../../../src/main/features/skills/version-store');
 const beforeVersions = await Promise.all(['alpha', 'beta'].map(id => versions.listSkillVersions(UID, id)));
 const proposalIds = service.listSkillEvolutionProposals(UID).map(p => p.id);
 const prepare = vi.spyOn(service, 'prepareSkillEvolution'), propose = vi.spyOn(service, 'proposeSkillEvolution');
 const publish = vi.spyOn(service, 'promoteSkillEvolutionForKstar'), rollback = vi.spyOn(service, 'rollbackSkillEvolutionForKstar');
 const writer = vi.spyOn(await import('../../../../src/main/features/skills/version-mutation-service'), 'applySkillTreeVersion');
 const recovered = (await e.runKstarEvolutionForRequirement(UID, f.requirement.id))!;
 expect(recovered.targets.find(t => t.kind === 'skill' && t.skillId === 'beta')).toMatchObject({
  proposalId: b.proposalId, status: 'applied', promotedRevisionId: expect.any(String),
 });
 expect(recovered.targets.find(t => t.kind === 'skill' && t.skillId === 'alpha')).toEqual(a);
 expect(recovered.status).toBe('failed'); expect(recovered.evaluatedFingerprint).not.toBe(recovered.fingerprint);
 expect(recovered.checkpoint).toEqual(card.checkpoint);
 expect(recovered.fingerprint).toBe(card.fingerprint); expect(recovered.currentInputFingerprint).toBe(card.currentInputFingerprint);
 expect(recovered.attempts).toEqual(card.attempts);
 expect(await store.listKstarJsonRecords(UID, 'evolution-skill-inputs')).toEqual(receipts);
 expect(await Promise.all(['alpha', 'beta'].map(id => versions.listSkillVersions(UID, id)))).toEqual(beforeVersions);
 expect(service.listSkillEvolutionProposals(UID).map(p => p.id)).toEqual(proposalIds);
 expect(model).toHaveBeenCalledTimes(4);
 for (const spy of [prepare, propose, publish, rollback, writer]) expect(spy).not.toHaveBeenCalled();
});

it('QUALITY Q1 partial target fee hold cannot pause another existing proposal explicit publication', async () => {
 const f = await fixture();
 const e = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const service = await import('../../../../src/main/features/skill_evolution/service');
 const model = vi.fn(async input => JSON.parse(input.message).skillId === 'beta' ? 'invalid draft'
  : JSON.stringify({ file: 'SKILL.md', find: 'Original text.', replace: 'Check evidence.', rationale: 'Verify' }));
 const initial = (await e.runKstarEvolutionForRequirement(UID, f.requirement.id, { runModel: model }))!;
 expect(initial.status).toBe('failed'); expect(initial.attempts).toHaveLength(1);
 const a = initial.targets.find(t => t.kind === 'skill' && t.skillId === 'alpha')!;
 expect(a.status).toBe('awaiting_confirmation');
 if (a.kind !== 'skill') throw new Error('skill target required');
 expect(initial.targets.find(t => t.kind === 'skill' && t.skillId === 'beta')).toMatchObject({ status: 'failed', failureCode: 'patch_draft_invalid:beta' });
 const versions = await import('../../../../src/main/features/skills/version-store');
 const beforeVersions = await Promise.all(['alpha', 'beta'].map(id => versions.listSkillVersions(UID, id)));
 const proposalIds = service.listSkillEvolutionProposals(UID).map(p => p.id);
 const prepare = vi.spyOn(service, 'prepareSkillEvolution'), propose = vi.spyOn(service, 'proposeSkillEvolution');
 const rollback = vi.spyOn(service, 'rollbackSkillEvolutionForKstar');
 const writer = vi.spyOn(await import('../../../../src/main/features/skills/version-mutation-service'), 'applySkillTreeVersion');
 const retry = (await e.runKstarEvolutionForRequirement(UID, f.requirement.id))!;
 const status = await (await import('../../../../src/main/features/kstar/nightly-evolution')).readKstarEvolutionStatus(UID);
 const retryVersions = await Promise.all(['alpha', 'beta'].map(id => versions.listSkillVersions(UID, id)));
 const writesBeforeUserPublication = writer.mock.calls.length;
 const acknowledgement = { acknowledgedAt: new Date().toISOString() };
 await service.confirmSkillEvolution(UID, 'alpha', a.proposalId, { userId: UID }, { rendererAcknowledgement: acknowledgement });
 const published = await service.promoteSkillEvolutionForKstar(UID, 'alpha', a.proposalId,
  { cardId: initial.id, reviewIds: [f.review.id], acknowledgement }, { evalModel: passedEvalModel });
 expect(published).toMatchObject({ promoted: true });
 expect(passedEvalModel).toHaveBeenCalledTimes(1);
 expect(service.readSkillEvolutionProposal(UID, 'alpha', a.proposalId)?.eval).toMatchObject({ status: 'passed', cases: 1 });
 expect(retry.status).toBe('failed'); expect(retry.attempts).toHaveLength(2);
 expect(retry.targets.find(t => t.kind === 'skill' && t.skillId === 'alpha')).toMatchObject({ proposalId: a.proposalId, status: 'awaiting_confirmation' });
 expect(retry.targets.find(t => t.kind === 'skill' && t.skillId === 'beta')).toMatchObject({ status: 'failed', failureCode: 'background_model_allowance_missing' });
 expect(retry.evaluatedFingerprint).not.toBe(retry.fingerprint); expect(retry.checkpoint?.state).toBe('retryable');
 expect(retry.fingerprint).toBe(initial.fingerprint); expect(retry.currentInputFingerprint).toBe(initial.currentInputFingerprint);
 expect(status.sweep).toMatchObject({ status: 'held', reason: 'background_model_allowance_missing', evaluated: 0 });
 expect(status.window).toMatchObject({ state: 'failure_held', reason: 'background_model_allowance_missing' });
 const saved = (await (await import('../../../../src/main/features/kstar/evolution-card')).readEvolutionCard(UID, initial.id))!;
 expect(saved.status).toBe('failed'); expect(saved.attempts).toEqual(retry.attempts);
 expect(saved.evaluatedFingerprint).not.toBe(saved.fingerprint);
 expect(service.readSkillEvolutionProposal(UID, 'alpha', a.proposalId)).toMatchObject({ status: 'promoted', cardId: initial.id, reviewIds: [f.review.id] });
 expect(retryVersions).toEqual(beforeVersions); expect(writesBeforeUserPublication).toBe(0); expect(writer).toHaveBeenCalledTimes(1);
 expect(await versions.listSkillVersions(UID, 'alpha')).toHaveLength(beforeVersions[0].length + 1);
 expect(await versions.listSkillVersions(UID, 'beta')).toEqual(beforeVersions[1]);
 expect(service.listSkillEvolutionProposals(UID).map(p => p.id)).toEqual(proposalIds);
 expect(model.mock.calls.map(c => JSON.parse(c[0].message).skillId).sort()).toEqual(['alpha', 'beta']);
 for (const spy of [prepare, propose, rollback]) expect(spy).not.toHaveBeenCalled();
});
