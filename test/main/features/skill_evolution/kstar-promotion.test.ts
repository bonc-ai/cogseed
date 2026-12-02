import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { seedKstarFormation, UID } from '../../../helpers/kstar-formation-fixture';

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

let root: string;
let previous: string | undefined;
const acknowledgement = { acknowledgedAt: '2026-11-15T00:00:00.000Z' };
const passingEval = async () => JSON.stringify({ passed: true, reason: 'ok' });
vi.mock('../../../../src/main/features/security/sentry-adapter', () => ({
  scanSkillDir: vi.fn(async () => ({ outcome: 'pass' })),
  scanVerdictBlocksInstall: (outcome: string) => outcome !== 'pass',
}));

beforeEach(() => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-skill-promotion-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

function seedSkill(): string {
  const dir = path.join(root, UID, 'cloud', 'skills', 'alpha-skill');
  fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'evals'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: "alpha-skill"\ndescription: "alpha"\n---\n\n# Alpha\n\n原始正文。\n');
  fs.writeFileSync(path.join(dir, 'references', 'notes.md'), '# Notes\n');
  fs.writeFileSync(path.join(dir, 'evals', 'evals.json'), JSON.stringify({ cases: [{ input: 'a', expect: 'b' }] }));
  return dir;
}

const okScan = async () => ({ blocked: false, detail: 'pass' });

describe('KSTAR SKILL evolution promotion', () => {
  it('keeps a staged pre-image and refuses KSTAR origin without human publication acknowledgement', async () => {
    const live = seedSkill(); const original = fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8');
    (await import('../../../../src/main/features/users')).activateUser(UID);
    const service = await import('../../../../src/main/features/skill_evolution/service');
    const staged = await service.proposeSkillEvolution(UID, { skillId: 'alpha-skill', rationale: 'Missing rollback step',
      patch: { file: 'SKILL.md', find: '原始正文。', replace: '原始正文。\nCheck rollback.' } }, { scan: okScan });
    expect(staged.status).toBe('staged');
    expect(await service.promoteSkillEvolutionForKstar(UID, 'alpha-skill', staged.proposalId, {
      cardId: 'kev-test', reviewIds: ['ksr-test'],
    }, { scan: okScan })).toMatchObject({ promoted: false, reason: 'explicit user acknowledgement is required' });
    expect(fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8')).toBe(original);
    const versions = await import('../../../../src/main/features/skills/version-store');
    const records = await versions.listSkillVersions(UID, 'alpha-skill');
    expect(records).toHaveLength(1); expect(records[0].operation).toBe('manual_edit');
    expect(await service.rollbackSkillEvolutionForKstar(UID, 'alpha-skill', staged.proposalId, 'regression')).toMatchObject({ rolledBack: false });
  });
});

async function trustedPatch() {
  const source = await seedKstarFormation();
  const live = seedSkill();
  (await import('../../../../src/main/features/users')).activateUser(UID);
  const service = await import('../../../../src/main/features/skill_evolution/service');
  const provenance = await import('../../../../src/main/features/recall/kstar-formation-provenance');
  const captured = await provenance.captureKstarFormationSource(UID, { cardId: source.card.id, episodeId: source.episode.id,
    reviewId: source.review.id, target: 'skill', expectedAttempt: 1, expectedFingerprint: source.card.fingerprint });
  const prepared = await service.prepareSkillEvolution(UID, 'alpha-skill', { kind: 'kstar', provenance: captured.provenance });
  const staged = await service.proposeSkillEvolution(UID, { skillId: 'alpha-skill', preparedId: prepared.id,
    rationale: 'Add the missing verification step', patch: { file: 'SKILL.md', find: '原始正文。', replace: '原始正文。\nVerify before delivery.' } }, { scan: okScan });
  const input = { cardId: source.card.id, reviewIds: [source.review.id], acknowledgement };
  return { service, live, staged, input };
}

describe('merged skill publication contracts', () => {
  it('requires confirmation as well as acknowledgement before evaluating a KSTAR draft', async () => {
    const f = await trustedPatch();
    const evalModel = vi.fn(passingEval);
    expect(await f.service.promoteSkillEvolutionForKstar(UID, 'alpha-skill', f.staged.proposalId, f.input,
      { scan: okScan, evalModel })).toMatchObject({ promoted: false, reason: 'proposal is not confirmed' });
    expect(evalModel).not.toHaveBeenCalled();
  });

  it('retains upstream passed evals and actual version receipts after acknowledged KSTAR publication and rollback', async () => {
    const f = await trustedPatch();
    const original = fs.readFileSync(path.join(f.live, 'SKILL.md'), 'utf8');
    expect(await f.service.confirmSkillEvolution(UID, 'alpha-skill', f.staged.proposalId, { userId: UID },
      { rendererAcknowledgement: acknowledgement })).toEqual({ confirmed: true });
    const promoted = await f.service.promoteSkillEvolutionForKstar(UID, 'alpha-skill', f.staged.proposalId, f.input,
      { scan: okScan, evalModel: passingEval });
    expect(promoted.promoted, promoted.reason).toBe(true);
    expect(fs.readFileSync(path.join(f.live, 'SKILL.md'), 'utf8')).toContain('Verify before delivery.');
    expect(f.service.readSkillEvolutionProposal(UID, 'alpha-skill', f.staged.proposalId)).toMatchObject({
      status: 'promoted', promotionMode: 'kstar', eval: { status: 'passed' } });
    const versions = await import('../../../../src/main/features/skills/version-store');
    const records = await versions.listSkillVersions(UID, 'alpha-skill');
    expect(records.some(record => record.operation === 'manual_edit')).toBe(true);
    expect(records.some(record => record.operation === 'evolution'
      && record.revisionId === promoted.revisionId && record.source.evolutionMode === 'kstar')).toBe(true);
    expect(await f.service.rollbackSkillEvolutionForKstar(UID, 'alpha-skill', f.staged.proposalId, 'regression'))
      .toMatchObject({ rolledBack: true });
    expect(fs.readFileSync(path.join(f.live, 'SKILL.md'), 'utf8')).toBe(original);
    expect(f.service.readSkillEvolutionProposal(UID, 'alpha-skill', f.staged.proposalId)).toMatchObject({ status: 'rolled_back' });
  });

  it('keeps a confirmed KSTAR draft unpublished when its executable eval fails', async () => {
    const f = await trustedPatch();
    const original = fs.readFileSync(path.join(f.live, 'SKILL.md'), 'utf8');
    await f.service.confirmSkillEvolution(UID, 'alpha-skill', f.staged.proposalId, { userId: UID }, { rendererAcknowledgement: acknowledgement });
    expect(await f.service.promoteSkillEvolutionForKstar(UID, 'alpha-skill', f.staged.proposalId, f.input,
      { scan: okScan, evalModel: async () => JSON.stringify({ passed: false }) }))
      .toMatchObject({ promoted: false, reason: 'eval_not_passed:failed' });
    expect(fs.readFileSync(path.join(f.live, 'SKILL.md'), 'utf8')).toBe(original);
  });

  it('freezes a complete-tree baseline before an awaited draft scan can edit the live skill', async () => {
    const live = seedSkill();
    (await import('../../../../src/main/features/users')).activateUser(UID);
    const service = await import('../../../../src/main/features/skill_evolution/service');
    const builder = await import('../../../../src/main/features/skills/package-builder');
    const files = builder.buildSkillPackageFiles({ skillId: 'alpha-skill', title: 'Alpha', description: 'Verify before delivery',
      body: '## Workflow\n\nCheck the evidence before delivery.', evalCases: [{ id: 'verify', kind: 'prompt', input: 'Deliver', expected: 'Verified output' }] });
    const laterEdit = 'Later user edit during drafting.\n';
    const staged = await service.proposeSkillTreeUpdate(UID, { skillId: 'alpha-skill', rationale: 'Complete package update', files },
      { scan: async () => { fs.appendFileSync(path.join(live, 'SKILL.md'), laterEdit); return { blocked: false }; } });
    expect(staged.status).toBe('staged');
    await service.confirmSkillEvolution(UID, 'alpha-skill', staged.proposalId, { userId: UID }, { rendererAcknowledgement: acknowledgement });
    expect(await service.promoteConfirmedSkillEvolution(UID, 'alpha-skill', staged.proposalId, acknowledgement,
      { scan: okScan, evalModel: passingEval })).toMatchObject({ promoted: false });
    expect(fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8')).toContain(laterEdit);
  });

  it('refuses automatic confirmation for a nightly KSTAR proposal', async () => {
    const f = await trustedPatch();
    expect(await f.service.confirmSkillEvolutionForKstarAuto(UID, 'alpha-skill', f.staged.proposalId))
      .toMatchObject({ confirmed: false, reason: 'automatic confirmation requires task-time auto provenance' });
  });

  it('auto-confirms and promotes a task-time KSTAR proposal with a system audit', async () => {
    const source = await seedKstarFormation();
    const live = seedSkill();
    (await import('../../../../src/main/features/users')).activateUser(UID);
    const service = await import('../../../../src/main/features/skill_evolution/service');
    const provenance = await import('../../../../src/main/features/recall/kstar-formation-provenance');
    const captured = await provenance.captureKstarFormationSource(UID, { cardId: source.card.id, episodeId: source.episode.id,
      reviewId: source.review.id, target: 'skill', expectedAttempt: 1, expectedFingerprint: source.card.fingerprint },
    { approvalMode: 'auto' });
    const prepared = await service.prepareSkillEvolution(UID, 'alpha-skill', { kind: 'kstar', provenance: captured.provenance });
    const staged = await service.proposeSkillEvolution(UID, { skillId: 'alpha-skill', preparedId: prepared.id,
      rationale: 'Add the missing verification step', patch: { file: 'SKILL.md', find: '原始正文。', replace: '原始正文。\nVerify before delivery.' } },
    { scan: okScan });
    expect(await service.confirmSkillEvolutionForKstarAuto(UID, 'alpha-skill', staged.proposalId)).toEqual({ confirmed: true });
    const promoted = await service.promoteSkillEvolutionForKstar(UID, 'alpha-skill', staged.proposalId,
      { cardId: source.card.id, reviewIds: [source.review.id], acknowledgement }, { scan: okScan, evalModel: passingEval });
    expect(promoted.promoted, promoted.reason).toBe(true);
    expect(fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8')).toContain('Verify before delivery.');
    const decisions = await (await import('../../../../src/main/features/cognition/review-decision'))
      .listReviewDecisions(UID, `skill_evolution:alpha-skill:${staged.proposalId}`);
    expect(decisions.find(row => row.decision === 'promote_skill_evolution')?.actor).toBe('system');
  });

  it.each(['unchanged', 'edited'] as const)('retires only an unchanged created package (%s)', async state => {
    (await import('../../../../src/main/features/users')).activateUser(UID);
    const service = await import('../../../../src/main/features/skill_evolution/service');
    const builder = await import('../../../../src/main/features/skills/package-builder');
    const files = builder.buildSkillPackageFiles({ skillId: 'created-skill', title: 'Created', description: 'Verify before delivery',
      body: '## Workflow\n\nCheck before delivery.', evalCases: [{ id: 'verify', kind: 'prompt', input: 'Deliver', expected: 'Verified output' }] });
    const staged = await service.proposeSkillCreation(UID, { skillId: 'created-skill', rationale: 'Reusable workflow', files }, { scan: okScan });
    expect(staged.status).toBe('staged');
    await service.confirmSkillEvolution(UID, 'created-skill', staged.proposalId, { userId: UID }, { rendererAcknowledgement: acknowledgement });
    const promoted = await service.promoteConfirmedSkillEvolution(UID, 'created-skill', staged.proposalId, acknowledgement,
      { scan: okScan, evalModel: passingEval });
    expect(promoted.promoted, promoted.reason).toBe(true);
    const live = path.join(root, UID, 'cloud', 'skills', 'created-skill');
    const userNotes = path.join(live, 'notes.txt');
    if (state === 'edited') fs.writeFileSync(userNotes, 'Preserve subsequent user edits.');
    const result = await service.rollbackSkillEvolutionForKstar(UID, 'created-skill', staged.proposalId, 'regression');
    expect(result.rolledBack).toBe(state === 'unchanged');
    if (state === 'edited') expect(fs.readFileSync(userNotes, 'utf8')).toBe('Preserve subsequent user edits.');
    else {
      expect(fs.existsSync(live)).toBe(false);
      expect(fs.existsSync(path.join(root, UID, 'local', 'skills', 'retired-evolutions', 'created-skill', staged.proposalId, 'SKILL.md'))).toBe(true);
      const versions = await import('../../../../src/main/features/skills/version-store');
      expect((await versions.readSkillVersionEnvelope(UID, 'created-skill')).retirement).toMatchObject({ proposalId: staged.proposalId, revisionId: promoted.revisionId });
      expect(await service.rollbackSkillEvolutionForKstar(UID, 'created-skill', staged.proposalId, 'retry')).toMatchObject({ rolledBack: true });
    }
  });
});
