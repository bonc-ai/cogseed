import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../../../../src/main/features/cognition/management-confirmation', () => ({
  confirmCognitionManagement: vi.fn(async () => 'interaction-1'),
}));

let root: string;
let previous: string | undefined;
const uid = 'skill-evolution-user';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-skill-evolution-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});
afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

function seedSkill(withEvals = true): string {
  const dir = path.join(root, uid, 'cloud', 'skills', 'alpha-skill');
  fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: "alpha-skill"\ndescription: "alpha"\n---\n\n# Alpha\n\n原始正文。\n');
  fs.writeFileSync(path.join(dir, 'references', 'notes.md'), '# Notes\n');
  if (withEvals) {
    fs.mkdirSync(path.join(dir, 'evals'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'evals', 'evals.json'), JSON.stringify({ cases: [{ input: 'a', expect: 'b' }] }));
  }
  return dir;
}

const okScan = async () => ({ blocked: false, detail: 'pass' });

describe('skill_evolution — 自建技能可进化（E1 按归属）', () => {
  it('导入的技能带 _import 标记也放行', async () => {
    const dir = seedSkill();
    fs.writeFileSync(path.join(dir, '_meta.json'), JSON.stringify({ _import: { draft: true, source: 'dir', created_at: '2026-11-10T00:00:00Z' } }));
    const { proposeSkillEvolution } = await import('../../../../../src/main/features/skill_evolution/service');
    const result = await proposeSkillEvolution(uid, {
      skillId: 'alpha-skill', rationale: '改导入技能',
      patch: { file: 'SKILL.md', find: '原始正文。', replace: '替换。' },
    }, { scan: okScan });
    expect(result.status).toBe('staged');
  });

  it('从 Hub fork 的副本也算自建', async () => {
    const dir = seedSkill();
    fs.writeFileSync(path.join(dir, '_meta.json'), JSON.stringify({ forked_from: { content_id: 'c1', version: '1' } }));
    const { proposeSkillEvolution } = await import('../../../../../src/main/features/skill_evolution/service');
    const result = await proposeSkillEvolution(uid, {
      skillId: 'alpha-skill', rationale: '改 fork 副本',
      patch: { file: 'SKILL.md', find: '原始正文。', replace: '替换。' },
    }, { scan: okScan });
    expect(result.status).toBe('staged');
  });
});

describe('skill_evolution — bounded patch + 三道门 + staged 封顶', () => {
  it('只改 staged 副本，live 正文不变；三道门记录完整', async () => {
    const live = seedSkill();
    const before = fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8');
    const { proposeSkillEvolution, readSkillEvolutionProposal } = await import('../../../../../src/main/features/skill_evolution/service');
    const result = await proposeSkillEvolution(uid, {
      skillId: 'alpha-skill', rationale: '补一句使用条件', baseVersion: 'current',
      patch: { file: 'SKILL.md', find: '原始正文。', replace: '原始正文。\n\n新增：仅在材料齐全时使用。' },
    }, { scan: okScan });
    expect(result.status).toBe('staged');
    expect(fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8')).toBe(before);
    expect(fs.readFileSync(path.join(result.stagedDir!, 'SKILL.md'), 'utf8')).toContain('仅在材料齐全时使用');
    const proposal = readSkillEvolutionProposal(uid, 'alpha-skill', result.proposalId);
    expect(proposal?.status).toBe('staged');
    expect(proposal?.gates.map((gate) => gate.gate)).toEqual(['eval_cases', 'security_scan', 'staged_ceiling']);
    expect(proposal?.gates.every((gate) => gate.ok)).toBe(true);
  });

  it('拒绝越界文件路径、超长补丁与缺少 eval 用例的技能', async () => {
    seedSkill();
    const { proposeSkillEvolution } = await import('../../../../../src/main/features/skill_evolution/service');
    await expect(proposeSkillEvolution(uid, {
      skillId: 'alpha-skill', rationale: 'x', patch: { file: '../evil.md', content: 'x' },
    }, { scan: okScan })).rejects.toThrow('SKILL.md or references');

    await expect(proposeSkillEvolution(uid, {
      skillId: 'alpha-skill', rationale: 'x', patch: { file: 'references/notes.md', content: 'x'.repeat(9_000) },
    }, { scan: okScan })).rejects.toThrow('size cap');

    fs.rmSync(path.join(root, uid, 'cloud', 'skills', 'alpha-skill', 'evals'), { recursive: true, force: true });
    const result = await proposeSkillEvolution(uid, {
      skillId: 'alpha-skill', rationale: 'x', patch: { file: 'SKILL.md', find: '原始正文。', replace: '新正文。' },
    }, { scan: okScan });
    expect(result.status).toBe('rejected');
    expect(result.reasons.join()).toContain('eval-cases');
  });

  it('人工确认后仍只落 staged，不覆盖 live', async () => {
    const live = seedSkill();
    const before = fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8');
    const { proposeSkillEvolution, confirmSkillEvolution } = await import('../../../../../src/main/features/skill_evolution/service');
    const result = await proposeSkillEvolution(uid, {
      skillId: 'alpha-skill', rationale: '补条件', patch: { file: 'SKILL.md', find: '原始正文。', replace: '原始正文。\n\n补充条件。' },
    }, { scan: okScan });
    const confirmed = await confirmSkillEvolution(uid, 'alpha-skill', result.proposalId, {
      userId: uid, cid: 'c1', turnId: 't1', signal: new AbortController().signal,
    } as never, { confirm: async () => 'interaction-1' });
    expect(confirmed.confirmed).toBe(true);
    expect(fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8')).toBe(before);
    const confirmation = JSON.parse(fs.readFileSync(path.join(result.stagedDir!, '..', 'confirmation.json'), 'utf8'));
    expect(confirmation).toMatchObject({ promotionCeiling: 'staged', productionReleaseAllowed: false });
  });
});

describe('skill_evolution — 显式晋升（确认后经用户再次确认才落 live）', () => {
  it('confirmed 补丁晋升只覆盖声明文件并 invalidate 生效缓存', async () => {
    const live = seedSkill();
    const { proposeSkillEvolution, confirmSkillEvolution, promoteConfirmedSkillEvolution, readSkillEvolutionProposal } = await import('../../../../../src/main/features/skill_evolution/service');
    const result = await proposeSkillEvolution(uid, {
      skillId: 'alpha-skill', rationale: '补充条件',
      patch: { file: 'SKILL.md', find: '原始正文。', replace: '原始正文。\n\n晋升后的正文。' },
    }, { scan: okScan });
    await confirmSkillEvolution(uid, 'alpha-skill', result.proposalId, {
      userId: uid, cid: 'c1', turnId: 't1', signal: new AbortController().signal,
    } as never, { confirm: async () => 'interaction-1' });

    const promoted = await promoteConfirmedSkillEvolution(uid, 'alpha-skill', result.proposalId, {
      acknowledgedAt: new Date().toISOString(),
    }, { scan: okScan });

    expect(promoted.promoted).toBe(true);
    expect(fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8')).toContain('晋升后的正文。');
    expect(readSkillEvolutionProposal(uid, 'alpha-skill', result.proposalId)?.status).toBe('promoted');
    const promotion = JSON.parse(fs.readFileSync(path.join(result.stagedDir!, '..', 'promotion.json'), 'utf8'));
    expect(promotion).toMatchObject({ file: 'SKILL.md' });
    expect(String(promotion.proposalId)).toBe(result.proposalId);
  });

  it('未确认的提案不能晋升', async () => {
    seedSkill();
    const { proposeSkillEvolution, promoteConfirmedSkillEvolution } = await import('../../../../../src/main/features/skill_evolution/service');
    const result = await proposeSkillEvolution(uid, {
      skillId: 'alpha-skill', rationale: '补充条件',
      patch: { file: 'SKILL.md', find: '原始正文。', replace: '原始正文。\n\n未确认。' },
    }, { scan: okScan });
    const promoted = await promoteConfirmedSkillEvolution(uid, 'alpha-skill', result.proposalId, {
      acknowledgedAt: new Date().toISOString(),
    }, { scan: okScan });
    expect(promoted).toMatchObject({ promoted: false, reason: 'proposal is not confirmed' });
  });

  it('缺少用户确认时间戳的晋升请求被拒', async () => {
    const { promoteConfirmedSkillEvolution } = await import('../../../../../src/main/features/skill_evolution/service');
    const promoted = await promoteConfirmedSkillEvolution(uid, 'alpha-skill', 'sev-x', { acknowledgedAt: '' }, { scan: okScan });
    expect(promoted).toMatchObject({ promoted: false, reason: 'explicit user acknowledgement is required' });
  });
});
