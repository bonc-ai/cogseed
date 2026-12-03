import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/features/security/sentry-adapter', () => ({
  scanSkillDir: async () => ({ outcome: 'pass' }),
  scanVerdictBlocksInstall: () => false,
}));

const uid = 'inbox-skill-evolution-user';
let root: string;
let previous: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-inbox-skill-evolution-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

function seedSkill(cognitionOwned = true): string {
  const dir = path.join(root, uid, 'cloud', 'skills', 'alpha-skill');
  fs.mkdirSync(path.join(dir, 'evals'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: "alpha-skill"\ndescription: "alpha"\n---\n\n# Alpha\n\n原始正文。\n');
  fs.writeFileSync(path.join(dir, 'evals', 'evals.json'), JSON.stringify({ cases: [{ input: 'a', expect: 'b' }] }));
  fs.writeFileSync(path.join(dir, '_meta.json'), JSON.stringify({ cognition_owned: cognitionOwned, cognition_source: 'manual' }));
  return dir;
}

const okScan = async () => ({ blocked: false, detail: 'pass' });

async function propose() {
  const { proposeSkillEvolution } = await import('../../../../src/main/features/skill_evolution/service');
  return proposeSkillEvolution(uid, {
    skillId: 'alpha-skill',
    rationale: '给交付门加一条越界检查。',
    patch: { file: 'SKILL.md', find: '原始正文。', replace: '原始正文。\n\n新增：交付前必须跑越界检查。' },
  }, { scan: okScan });
}

describe('inbox skill evolution proposals', () => {
  it('lists staged proposals as approvable items and promotes on approve', async () => {
    const live = seedSkill();
    const staged = await propose();
    expect(staged.status).toBe('staged');
    const { listCognitionInbox, resolveCognitionInboxItem } = await import('../../../../src/main/features/cognition/inbox-adapter');
    const items = await listCognitionInbox(uid);
    const item = items.find((entry) => entry.kind === 'skill_evolution');
    expect(item).toMatchObject({
      id: `evolution:alpha-skill:${staged.proposalId}`,
      kind: 'skill_evolution',
      urgency: 'confirm',
      title: 'Alpha',
      actions: ['approve', 'reject'],
    });
    expect(item?.evolution).toMatchObject({ skillId: 'alpha-skill', proposalId: staged.proposalId, status: 'staged' });
    const result = await resolveCognitionInboxItem(uid, { id: item!.id, action: 'approve' });
    expect(result).toMatchObject({ ok: true, target: 'skill_evolution_proposal', status: 'promoted' });
    expect(fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8')).toContain('交付前必须跑越界检查');
    const after = await listCognitionInbox(uid);
    expect(after.some((entry) => entry.kind === 'skill_evolution')).toBe(false);
  });

  it('rejects a staged proposal without touching the live body', async () => {
    const live = seedSkill();
    const before = fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8');
    const staged = await propose();
    const { listCognitionInbox, resolveCognitionInboxItem } = await import('../../../../src/main/features/cognition/inbox-adapter');
    const item = (await listCognitionInbox(uid)).find((entry) => entry.kind === 'skill_evolution');
    const result = await resolveCognitionInboxItem(uid, { id: item!.id, action: 'reject', note: '不需要这条' });
    expect(result).toMatchObject({ ok: true, target: 'skill_evolution_proposal', status: 'rejected' });
    expect(fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8')).toBe(before);
    const { readSkillEvolutionProposal } = await import('../../../../src/main/features/skill_evolution/service');
    expect(readSkillEvolutionProposal(uid, 'alpha-skill', staged.proposalId))
      .toMatchObject({ status: 'rejected', rejectionReason: '不需要这条' });
    const after = await listCognitionInbox(uid);
    expect(after.some((entry) => entry.kind === 'skill_evolution')).toBe(false);
  });

  it('does not surface proposals for skills outside cognition ownership', async () => {
    seedSkill(false);
    await propose();
    const { listCognitionInbox } = await import('../../../../src/main/features/cognition/inbox-adapter');
    const items = await listCognitionInbox(uid);
    expect(items.some((entry) => entry.kind === 'skill_evolution')).toBe(false);
  });

  it('marks legacy full-package proposals as inactive and only allows closing', async () => {
    seedSkill();
    const base = path.join(root, uid, 'local', 'skill-evolution', 'alpha-skill', 'seu-legacy');
    fs.mkdirSync(path.join(base, 'staged'), { recursive: true });
    fs.writeFileSync(path.join(base, 'proposal.json'), JSON.stringify({
      schemaVersion: 1, id: 'seu-legacy', skillId: 'alpha-skill', mode: 'patch', baseVersion: '1',
      rationale: '旧版整包演进提案', evidenceRefs: [], files: [{ path: 'SKILL.md', contentHash: 'legacy' }],
      status: 'staged', gates: [{ gate: 'structure', ok: true }],
      baseRevisionId: 'rev-legacy', baseManifestHash: 'hash-legacy',
      stagedDir: path.join(base, 'staged'),
      createdAt: '2026-11-13T02:37:23.699Z', updatedAt: '2026-11-13T02:37:23.699Z',
    }));
    const { listCognitionInbox, resolveCognitionInboxItem } = await import('../../../../src/main/features/cognition/inbox-adapter');
    const item = (await listCognitionInbox(uid)).find((entry) => entry.kind === 'skill_evolution');
    expect(item).toMatchObject({ actions: ['reject'] });
    expect(item?.evolution).toMatchObject({ actionable: false, inactiveReason: 'legacy_format' });
    await expect(resolveCognitionInboxItem(uid, { id: item!.id, action: 'approve' }))
      .rejects.toMatchObject({ code: 'evolution_inactive' });
    const result = await resolveCognitionInboxItem(uid, { id: item!.id, action: 'reject' });
    expect(result).toMatchObject({ ok: true, target: 'skill_evolution_proposal', status: 'rejected' });
  });

  it('refuses to resolve an item whose proposal is already gone', async () => {
    seedSkill();
    const { resolveCognitionInboxItem } = await import('../../../../src/main/features/cognition/inbox-adapter');
    await expect(resolveCognitionInboxItem(uid, { id: 'evolution:alpha-skill:seu-missing', action: 'approve' }))
      .rejects.toMatchObject({ code: 'unsupported_item_kind' });
  });
});