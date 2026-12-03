import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { seedKstarFormation, UID } from '../../../helpers/kstar-formation-fixture';
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../../../src/main/features/security/sentry-adapter', () => ({ scanSkillDir: async () => ({ outcome: 'pass' }), scanVerdictBlocksInstall: () => false }));
let root: string, previous: string | undefined;
beforeEach(() => { vi.resetModules(); previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'task4a-signal-')); process.env.COGSEED_WORKSPACE_ROOT = root; });
afterEach(async () => { await (await import('../../../../src/main/features/kstar/nightly-evolution')).stopKstarEvolution(UID);
  (await import('../../../../src/main/util/boot_init'))._resetForTests(); vi.restoreAllMocks(); if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true }); });

async function fixture(skillIds = ['alpha-skill']) {
 const f = await seedKstarFormation(); (await import('../../../../src/main/features/users')).activateUser(UID);
 const episodes = await import('../../../../src/main/features/kstar/episode-store');
 const episode = { ...f.episode, sessionId: `gconv-${f.requirement.conversationId}`, sessionKind: 'group_chat' as const,
  taskRunId: 'own-run', reuseTurnIds: ['own-turn'], updatedAt: new Date(Date.now() + 1000).toISOString() };
 await episodes.replaceKstarJsonRecord(UID, 'episodes', episode);
 const reviews = await import('../../../../src/main/features/kstar/review-service');
 const review = await reviews.saveKstarReviewRecord(UID, { ...f.review, attribution: 'skill_gap' });
 const executions = await import('../../../../src/main/features/execution-records');
 await executions.create(UID, { executionId: 'turn-own-turn', kind: 'core-agent', sessionId: 'agent-worker-own-turn',
  conversationId: f.requirement.conversationId, agentId: 'actor-a', boundary: 'real', permissionMode: 'standard', bindResultMessage: true });
 await executions.complete(UID, 'turn-own-turn', { status: 'completed' });
 await executions.bindCompletedResultMessage(UID, 'turn-own-turn', f.requirement.conversationId,
  { id: 'own-final', refs: [{ kind: 'message', id: 'own-final', status: 'readable', contentHash: 'a'.repeat(64) }] });
 const signalPath = (await import('../../../../src/main/paths')).signalsDailyFile(UID);
 fs.mkdirSync(path.dirname(signalPath), { recursive: true });
 fs.writeFileSync(signalPath, skillIds.map((skillId, index) => JSON.stringify({ id: `signal-${index}`, ts: new Date().toISOString(),
  type: 'skill_invoked', source: 'event', cid: f.requirement.conversationId, aid: 'actor-a', turn_id: 'own-final',
  context_ref: { msg_ids: ['own-final'] }, extractor_version: 'test', delta: { skill_id: skillId, skill_version: '1' } })).join('\n') + '\n');
 const original = (skillId: string) => `---\nname: "${skillId}"\ndescription: "Verify claims"\n---\n\n# Verification\nOriginal text.\n`;
 const dir = (skillId: string) => path.join(root, UID, 'cloud', 'skills', skillId);
 for (const skillId of [...new Set([...skillIds, 'alpha-skill', 'beta-skill'])]) {
  fs.mkdirSync(path.join(dir(skillId), 'evals'), { recursive: true });
  fs.writeFileSync(path.join(dir(skillId), 'SKILL.md'), original(skillId));
  fs.writeFileSync(path.join(dir(skillId), 'evals', 'evals.json'), JSON.stringify({ cases: [{ input: 'x', expect: 'y' }] }));
 }
 const cards = await import('../../../../src/main/features/kstar/evolution-card');
 const card = (await cards.notifyRequirementSettled(UID, f.requirement.id, 'manual'))!;
 return { ...f, episode, review, card, dir, original };
}
const patch = async () => JSON.stringify({ file: 'SKILL.md', find: 'Original text.', replace: 'Original text.\nCheck evidence.', rationale: 'Verify claims' });
function usage(skillId: string, version = '1') {
 return { skillId, version, system: 'A.custom' as const, invokedTurns: 1,
  lastInvokedAt: new Date().toISOString(), source: 'signal' as const };
}

it('freezes the real input before drafting and requires explicit publication confirmation against that baseline', async () => {
 const f = await fixture(), skillId = 'alpha-skill', file = path.join(f.dir(skillId), 'SKILL.md'), original = f.original(skillId);
 const evolution = await import('../../../../src/main/features/kstar/evolution-skill');
 const result = await evolution.evolveSkillsFromReview(UID, f, { invokedSkillIds: [skillId], runModel: async input => {
  expect(JSON.parse(input.message).skillBody).toBe(original);
  fs.writeFileSync(file, original + 'User edit during drafting.\n');
  return patch();
 } });
 expect(result.targets).toHaveLength(1); expect(result.targets[0]).toMatchObject({ skillId, status: 'awaiting_confirmation' });
 const target = result.targets[0], service = await import('../../../../src/main/features/skill_evolution/service');
 const proposal = service.readSkillEvolutionProposal(UID, skillId, target.proposalId)!;
 const versions = await import('../../../../src/main/features/skills/version-store');
 expect((await versions.listSkillVersions(UID, skillId))[0].files!.find(row => row.path === 'SKILL.md')!.content).toBe(original);
 const initial = JSON.parse(fs.readFileSync(path.join(proposal.stagedDir!, '..', '..', proposal.preparedId!, 'initial.json'), 'utf8'));
 expect(initial.source.kind).toBe('kstar'); expect(initial.baseRevisionId).toBe(proposal.baseRevisionId);
 const acknowledgement = { acknowledgedAt: new Date().toISOString() };
 await service.confirmSkillEvolution(UID, skillId, target.proposalId, { userId: UID }, { rendererAcknowledgement: acknowledgement });
 expect(await service.promoteSkillEvolutionForKstar(UID, skillId, target.proposalId,
  { cardId: f.card.id, reviewIds: [f.review.id], acknowledgement })).toMatchObject({ promoted: false });
 expect(fs.readFileSync(file, 'utf8')).toBe(original + 'User edit during drafting.\n');
});

it('waits for outcome confirmation and preserves skill attribution, version pins, usage and target on not_met', async () => {
 const f = await fixture(), reviews = await import('../../../../src/main/features/kstar/review-service');
 await reviews.saveKstarReviewRecord(UID, { ...f.review, needsConfirmation: true, reviewState: 'needs_confirmation', reviewStatus: 'pending',
  skillVersionPins: { 'alpha-skill': '1' }, skillUsage: { 'alpha-skill': usage('alpha-skill') },
  skillTarget: { mode: 'existing', skillId: 'alpha-skill', version: '1' } });
 const model = vi.fn(patch), evaluate = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const waiting = await evaluate.runKstarEvolutionForRequirement(UID, f.requirement.id, { runModel: model });
 expect(waiting?.status).toBe('collecting'); expect(waiting?.attempts).toHaveLength(0); expect(model).not.toHaveBeenCalled();
 await (await import('../../../../src/main/features/kstar/task-closure')).confirmKstarReview(UID, f.episode.id,
  { verdict: 'not_met', reason: 'The skill omitted verification.' });
 expect(await reviews.readKstarReview(UID, f.episode.id)).toMatchObject({ reviewState: 'confirmed', outcome: 'worse_than_expected',
  attribution: 'skill_gap', skillVersionPins: { 'alpha-skill': '1' }, skillUsage: { 'alpha-skill': { version: '1', source: 'signal' } },
  skillTarget: { mode: 'existing', skillId: 'alpha-skill', version: '1' }, lesson: f.review.lesson });
});

it('drafts a new reusable skill in the canonical candidate pool with quota/source admission and no live install', async () => {
 const f = await fixture([]), reviews = await import('../../../../src/main/features/kstar/review-service');
 await reviews.saveKstarReviewRecord(UID, { ...f.review, outcome: 'met_expected', attribution: 'template_gap',
  skillTarget: { mode: 'new', suggestedSkillId: 'verify-delivery', reason: 'Verification procedure' } });
 const evaluate = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const first = await evaluate.runKstarEvolutionForRequirement(UID, f.requirement.id);
 expect(first?.status).toBe('awaiting_confirmation');
 expect(first?.targets[0]).toMatchObject({ kind: 'skill', mode: 'create', status: 'awaiting_confirmation' });
 const target = first!.targets[0]; if (target.kind !== 'skill') throw new Error('skill target expected');
 const candidates = await import('../../../../src/main/features/recall/candidate-service');
 const candidate = await candidates.readRecallCandidate(UID, target.proposalId);
 expect(candidate).toMatchObject({ proposalTarget: 'skill', kstarProvenance: { cardId: f.card.id, target: 'skill' } });
 expect(candidate.captureKey).toBeTruthy(); expect(candidate.status).not.toBe('confirmed');
 expect(fs.existsSync(f.dir(target.skillId))).toBe(false);
 const second = await evaluate.runKstarEvolutionForRequirement(UID, f.requirement.id);
 expect(second?.targets).toEqual(first?.targets);
 expect((await candidates.listRecallCandidates(UID)).filter(row => row.kstarProvenance?.cardId === f.card.id)).toHaveLength(1);
 expect((await import('../../../../src/main/features/skill_evolution/service')).listSkillEvolutionProposals(UID)).toHaveLength(0);
});

it('auto-promotes a task-time skill patch and confirms the review as automatic', async () => {
 const f = await fixture(), skillId = 'alpha-skill';
 const reviews = await import('../../../../src/main/features/kstar/review-service');
 const pending = await reviews.saveKstarReviewRecord(UID, {
  ...f.review, reviewState: 'inferred', reviewStatus: 'pending', confirmedAt: undefined,
 } as Parameters<typeof reviews.saveKstarReviewRecord>[1], f.episode.evidenceRefs);
 const persisted = (await reviews.readKstarReview(UID, f.episode.id))!;
 const evolution = await import('../../../../src/main/features/kstar/evolution-skill');
 const result = await evolution.evolveSkillsFromReview(UID, { card: f.card, episode: f.episode, review: persisted }, {
  invokedSkillIds: [skillId], runModel: patch, approvalMode: 'auto',
  evalModel: async () => JSON.stringify({ passed: true }),
 });
 expect(result.status).toBe('applied');
 expect(result.targets).toMatchObject([{ skillId, status: 'applied' }]);
 expect(fs.readFileSync(path.join(f.dir(skillId), 'SKILL.md'), 'utf8')).toContain('Check evidence.');
 expect(await reviews.readKstarReview(UID, f.episode.id)).toMatchObject({
  reviewStatus: 'confirmed', reviewState: 'confirmed', inferenceMethod: 'auto',
 });
 const target = result.targets[0];
 if (target.kind !== 'skill') throw new Error('skill target expected');
 const proposal = (await import('../../../../src/main/features/skill_evolution/service'))
  .readSkillEvolutionProposal(UID, skillId, target.proposalId)!;
 expect(proposal).toMatchObject({ promotionMode: 'kstar', regression: 'watching' });
 expect(proposal.watchUntil).toEqual(expect.any(String));
});

it('auto-creates a task-time new skill and confirms the review as automatic', async () => {
 const f = await fixture([]);
 const reviews = await import('../../../../src/main/features/kstar/review-service');
 await reviews.saveKstarReviewRecord(UID, {
  ...f.review, outcome: 'met_expected', attribution: 'template_gap',
  skillTarget: { mode: 'new', suggestedSkillId: 'verify-delivery', reason: 'Verification procedure' },
  reviewState: 'inferred', reviewStatus: 'pending', confirmedAt: undefined,
 } as Parameters<typeof reviews.saveKstarReviewRecord>[1], f.episode.evidenceRefs);
 const evaluate = await import('../../../../src/main/features/kstar/evolution-evaluate');
 const card = await evaluate.evaluateKstarEvolution(UID, f.requirement.id, {
  runModel: patch, trigger: 'requirement_closed',
 });
 expect(card?.status).toBe('applied');
 expect(card?.targets).toMatchObject([{ kind: 'skill', mode: 'create', status: 'applied' }]);
 const target = card!.targets[0]; if (target.kind !== 'skill') throw new Error('skill target expected');
 expect(fs.readFileSync(path.join(f.dir(target.skillId), 'SKILL.md'), 'utf8')).toContain('Always include the verification section');
 expect(await reviews.readKstarReview(UID, f.episode.id)).toMatchObject({
  reviewStatus: 'confirmed', reviewState: 'confirmed', inferenceMethod: 'auto',
 });
});

it('uses review usage only to narrow independently verified task membership and leaves other skills unchanged', async () => {
 const f = await fixture(['alpha-skill', 'beta-skill']);
 const reviews = await import('../../../../src/main/features/kstar/review-service');
 const review = await reviews.saveKstarReviewRecord(UID, { ...f.review, skillUsage: { 'alpha-skill': usage('alpha-skill') } });
 const cards = await import('../../../../src/main/features/kstar/evolution-card');
 const card = (await cards.notifyRequirementSettled(UID, f.requirement.id, 'manual'))!;
 const result = await (await import('../../../../src/main/features/kstar/evolution-skill')).evolveSkillsFromReview(UID, { ...f, review, card }, { runModel: patch });
 expect(result.targets).toEqual([expect.objectContaining({ skillId: 'alpha-skill', status: 'awaiting_confirmation' })]);
 const service = await import('../../../../src/main/features/skill_evolution/service');
 expect(service.listSkillEvolutionProposals(UID, { skillId: 'beta-skill' })).toHaveLength(0);
 for (const id of ['alpha-skill', 'beta-skill']) expect(fs.readFileSync(path.join(f.dir(id), 'SKILL.md'), 'utf8')).toBe(f.original(id));
});

it('does not select an arbitrary skill from ambiguous review usage', async () => {
 const f = await fixture(['alpha-skill', 'beta-skill']);
 const review = await (await import('../../../../src/main/features/kstar/review-service')).saveKstarReviewRecord(UID,
  { ...f.review, skillUsage: { 'alpha-skill': usage('alpha-skill'), 'beta-skill': usage('beta-skill') } });
 const card = (await (await import('../../../../src/main/features/kstar/evolution-card')).notifyRequirementSettled(UID, f.requirement.id, 'manual'))!;
 const model = vi.fn(patch);
 const result = await (await import('../../../../src/main/features/kstar/evolution-skill')).evolveSkillsFromReview(UID, { ...f, review, card }, { runModel: model });
 expect(result).toMatchObject({ status: 'no_change', reasons: ['ambiguous_skill'], targets: [] }); expect(model).not.toHaveBeenCalled();
});

it('forecast pins and injected IDs cannot confer actual skill usage membership', async () => {
 const f = await fixture([]);
 const review = await (await import('../../../../src/main/features/kstar/review-service')).saveKstarReviewRecord(UID,
  { ...f.review, skillVersionPins: { 'alpha-skill': '1' } });
 const card = (await (await import('../../../../src/main/features/kstar/evolution-card')).notifyRequirementSettled(UID, f.requirement.id, 'manual'))!;
 const model = vi.fn(patch);
 const result = await (await import('../../../../src/main/features/kstar/evolution-skill')).evolveSkillsFromReview(UID, { ...f, review, card },
  { runModel: model, invokedSkillIds: ['alpha-skill'] });
 expect(result).toMatchObject({ status: 'no_change', targets: [] }); expect(model).not.toHaveBeenCalled();
});

async function seedEffectReceipt(skillId: string) {
 const key = JSON.stringify(['own-turn', 'proj-effect', skillId, '1']);
 await (await import('../../../../src/main/features/recall/store')).appendRecallJsonlRecord(UID, 'asset-usage-receipts', 'events', {
  schemaVersion: 1, ownerId: UID, id: `aur-${createHash('sha256').update(key).digest('hex').slice(0, 24)}`,
  taskRunId: 'own-turn', projectionId: 'proj-effect', assetId: skillId, assetVersion: '1',
  injectionReceiptId: 'inj-effect', status: 'applied',
  evidenceRefs: [{ kind: 'memory', id: 'memory-effect' }], evidenceKind: 'final_output', boundary: 'real',
  createdAt: new Date().toISOString(),
 } as never);
}

async function seedSkillReviewWithUsage(f: Awaited<ReturnType<typeof fixture>>, skillId: string) {
 await (await import('../../../../src/main/features/kstar/review-service')).saveKstarReviewRecord(UID, {
  ...f.review, attribution: 'skill_gap',
  skillVersionPins: { [skillId]: '1' }, skillUsage: { [skillId]: usage(skillId) },
  skillTarget: { mode: 'existing', skillId, version: '1' },
 });
}

it('records asset effect evidence in an evaluated attempt', async () => {
 const f = await fixture(), skillId = 'alpha-skill';
 await seedSkillReviewWithUsage(f, skillId);
 await seedEffectReceipt(skillId);
 const card = await (await import('../../../../src/main/features/kstar/evolution-evaluate'))
  .evaluateKstarEvolution(UID, f.requirement.id, { runModel: patch, trigger: 'requirement_closed' });
 const reasons = card?.attempts.at(-1)?.reasons || [];
 expect(reasons.some(reason => reason.startsWith('asset_effect:'))).toBe(true);
 expect(reasons.find(reason => reason.startsWith('asset_effect:'))).toContain(`${skillId}@1 used=1`);
});

it('does not record effect evidence when the model allowance is held', async () => {
 const f = await fixture(), skillId = 'alpha-skill';
 await seedSkillReviewWithUsage(f, skillId);
 await seedEffectReceipt(skillId);
 const card = await (await import('../../../../src/main/features/kstar/evolution-evaluate'))
  .evaluateKstarEvolution(UID, f.requirement.id, { trigger: 'requirement_closed' });
 const reasons = card?.attempts.at(-1)?.reasons || [];
 expect(reasons.some(reason => reason.startsWith('asset_effect:'))).toBe(false);
});
