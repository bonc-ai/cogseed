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

  it('bot_envelope 来源的技能补丁支持全链路溯源校验、版本落账与审批直通，拒绝禁学/未关闭/篡改信封', async () => {
    const live = seedSkill();
    const { openOrGetBotKstarEnvelope, updateBotKstarEnvelope } = await import('../../../../../src/main/features/kstar/envelope-store');
    const {
      proposeSkillEvolution,
      readSkillEvolutionProposal,
    } = await import('../../../../../src/main/features/skill_evolution/service');
    const { readSkillVersionEnvelope } = await import('../../../../../src/main/features/skills/version-store');
    const { assertSkillVersionUse } = await import('../../../../../src/main/features/skills/learning-source-admission');
    const { writeCognitionScanProposal } = await import('../../../../../src/main/features/cognition/scan/store');
    const { resolveCognitionScanProposal } = await import('../../../../../src/main/features/cognition/scan/proposals');

    // Open (unclosed) and denied envelopes must be rejected at prepare/propose time
    await openOrGetBotKstarEnvelope(uid, {
      id: 'env-open',
      botId: 'bot-a',
      engineTrack: 'group-chat',
      triggerKind: 'interactive',
      learningPolicy: 'allowed',
      title: '未关闭任务',
      goalText: '测试未关闭拦截',
    });
    await expect(proposeSkillEvolution(uid, {
      skillId: 'alpha-skill',
      rationale: '未关闭信封应被拒',
      patch: { file: 'SKILL.md', find: '原始正文。', replace: '原始正文。\n\n不应通过。' },
      source: { kind: 'bot_envelope', envelopeId: 'env-open' },
    }, { scan: okScan })).rejects.toThrow('bot_envelope_source_unavailable');

    await openOrGetBotKstarEnvelope(uid, {
      id: 'env-denied',
      botId: 'bot-a',
      engineTrack: 'group-chat',
      triggerKind: 'interactive',
      learningPolicy: 'denied',
      title: '免学习任务',
      goalText: '测试免学习拦截',
    });
    await updateBotKstarEnvelope(uid, 'env-denied', (env) => ({ ...env, phase: 'closed', closedAt: new Date().toISOString() }));
    await expect(proposeSkillEvolution(uid, {
      skillId: 'alpha-skill',
      rationale: '免学习信封应被拒',
      patch: { file: 'SKILL.md', find: '原始正文。', replace: '原始正文。\n\n不应通过。' },
      source: { kind: 'bot_envelope', envelopeId: 'env-denied' },
    }, { scan: okScan })).rejects.toThrow('bot_envelope_source_unavailable');

    // Valid closed allowed BOT envelope flows cleanly through scan proposal approval -> skill_evolution -> version store -> admission
    await openOrGetBotKstarEnvelope(uid, {
      id: 'env-valid-1',
      botId: 'bot-a',
      spaceId: 'sp-alpha',
      engineTrack: 'group-chat',
      triggerKind: 'interactive',
      learningPolicy: 'allowed',
      title: '沉淀技能经验',
      goalText: '完善 alpha-skill 步骤',
    });
    await updateBotKstarEnvelope(uid, 'env-valid-1', (env) => ({
      ...env,
      phase: 'closed',
      closedAt: new Date().toISOString(),
    }));

    const now = new Date().toISOString();
    await writeCognitionScanProposal(uid, {
      id: 'prop-bot-skill-1',
      workOrderId: 'wo-bot-env-valid-1',
      action: 'modify',
      target: { kind: 'skill', id: 'alpha-skill', title: 'alpha-skill' },
      skillPatch: { file: 'SKILL.md', find: '原始正文。', replace: '原始正文。\n\nBOT 信封溯源补充步骤。' },
      summary: '补充 BOT 复盘沉淀步骤',
      evidence: { conversationIds: [], reviewIds: ['env-valid-1'], usageReceiptIds: [], structuralIssueKeys: [] },
      evidenceDetails: [{ kind: 'review', id: 'env-valid-1', summary: '复盘结论' }],
      sourceBotId: 'bot-a',
      sourceSpaceId: 'sp-alpha',
      sourceEnvelopeId: 'env-valid-1',
      sourceTriggerKind: 'interactive',
      evidenceGrade: 'hard',
      status: 'pending_review',
      createdAt: now,
    });

    const applied = await resolveCognitionScanProposal(uid, 'prop-bot-skill-1', 'approve', { scan: okScan });
    expect(applied.status).toBe('applied');
    const evoProposalId = applied.resolution?.skillEvolutionProposalId;
    expect(evoProposalId).toBeTruthy();

    const evoProposal = readSkillEvolutionProposal(uid, 'alpha-skill', evoProposalId!);
    expect(evoProposal).toMatchObject({
      status: 'promoted',
      sourceEnvelopeId: 'env-valid-1',
      evidenceRefs: ['env-valid-1'],
      promotionMode: 'human',
    });
    expect(fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8')).toContain('BOT 信封溯源补充步骤。');

    const versionEnv = await readSkillVersionEnvelope(uid, 'alpha-skill');
    const currentRecord = versionEnv.records.find((r) => r.revisionId === versionEnv.currentRevisionId);
    expect(currentRecord?.source).toMatchObject({
      kind: 'skill_evolution',
      evolutionMode: 'bot_envelope',
      envelopeId: 'env-valid-1',
      proposalId: evoProposalId,
    });

    const admission = await assertSkillVersionUse(uid, 'alpha-skill', currentRecord!);
    expect(admission.kind).toBe('manual');

    // Tampered envelopeId on version record must be rejected by runtime admission
    await expect(assertSkillVersionUse(uid, 'alpha-skill', {
      ...currentRecord!,
      source: { ...currentRecord!.source, envelopeId: 'env-tampered' },
    })).rejects.toThrow('skill exact version/source conflict');
  });

  it('preserves literal $ sequences in resolvePatch and counts localized edits with line diff on >200-line files', async () => {
    const dir = seedSkill();
    const lines = [
      '---',
      'name: "alpha-skill"',
      'description: "alpha"',
      '---',
      '',
      '# Alpha',
      '',
      ...Array.from({ length: 220 }, (_, i) => `Line ${i + 1}: body content`),
      '',
    ];
    fs.writeFileSync(path.join(dir, 'SKILL.md'), lines.join('\n'), 'utf8');
    const { proposeSkillEvolution } = await import('../../../../../src/main/features/skill_evolution/service');

    // Insert 1 line near line 10 AND include $$, $&, $', $1 tokens that String.replace would corrupt.
    const literalSnippet = 'Line 10: body content\nPrice formula: $$100 $& $\' $1 literal';
    const result = await proposeSkillEvolution(uid, {
      skillId: 'alpha-skill',
      rationale: '在长文件前部插入一行含 $ 字面量的规则',
      patch: {
        file: 'SKILL.md',
        find: 'Line 10: body content',
        replace: literalSnippet,
      },
    }, { scan: okScan });

    expect(result.status).toBe('staged');
    const stagedMd = fs.readFileSync(path.join(result.stagedDir!, 'SKILL.md'), 'utf8');
    expect(stagedMd).toContain("Price formula: $$100 $& $' $1 literal");

    // Non-unique find text must be rejected rather than silently patching only the first match.
    fs.writeFileSync(path.join(dir, 'references', 'notes.md'), 'dup\ndup\n', 'utf8');
    await expect(proposeSkillEvolution(uid, {
      skillId: 'alpha-skill',
      rationale: 'ambiguous match',
      patch: { file: 'references/notes.md', find: 'dup', replace: 'unique' },
    }, { scan: okScan })).rejects.toThrow(/multiple locations/);
  });

  it('allows safety rollback of a committed bot_envelope evolution even after its conversation is paused and envelope pruned', async () => {
    const live = seedSkill();
    const originalBody = fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8');
    const { openOrGetBotKstarEnvelope, updateBotKstarEnvelope } = await import('../../../../../src/main/features/kstar/envelope-store');
    const { kstarEnvelopePath } = await import('../../../../../src/main/features/kstar/paths');
    const { pauseCognitionSource } = await import('../../../../../src/main/features/cognition/source-control');
    const {
      proposeSkillEvolution,
      confirmSkillEvolution,
      promoteConfirmedSkillEvolution,
      rollbackSkillEvolutionForKstar,
    } = await import('../../../../../src/main/features/skill_evolution/service');

    await openOrGetBotKstarEnvelope(uid, {
      id: 'env-hist-rollback',
      botId: 'bot-a',
      conversationId: 'conv-hist-paused',
      engineTrack: 'group-chat',
      triggerKind: 'interactive',
      learningPolicy: 'allowed',
      title: '历史信封',
      goalText: '测试暂停和清理后回滚',
    });
    await updateBotKstarEnvelope(uid, 'env-hist-rollback', (env) => ({
      ...env,
      phase: 'closed',
      closedAt: new Date().toISOString(),
    }));

    const staged = await proposeSkillEvolution(uid, {
      skillId: 'alpha-skill',
      rationale: '补一条步骤',
      patch: { file: 'SKILL.md', find: '原始正文。', replace: '原始正文。\n\n新步骤。' },
      source: { kind: 'bot_envelope', envelopeId: 'env-hist-rollback' },
    }, { scan: okScan });
    expect(staged.status).toBe('staged');

    const confirmed = await confirmSkillEvolution(uid, 'alpha-skill', staged.proposalId, { userId: uid }, {
      rendererAcknowledgement: { acknowledgedAt: new Date().toISOString() },
    });
    expect(confirmed.confirmed).toBe(true);

    const promoted = await promoteConfirmedSkillEvolution(uid, 'alpha-skill', staged.proposalId, {
      acknowledgedAt: new Date().toISOString(),
    }, { scan: okScan, evalModel: async () => JSON.stringify({ passed: true }) });
    expect(promoted.promoted).toBe(true);
    expect(fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8')).toContain('新步骤。');

    // Now pause the originating conversation AND prune the historical envelope file!
    await pauseCognitionSource(uid, { kind: 'conversation', id: 'conv-hist-paused' });
    fs.rmSync(kstarEnvelopePath(uid, 'env-hist-rollback'), { force: true });

    const rolledBack = await rollbackSkillEvolutionForKstar(
      uid, 'alpha-skill', staged.proposalId, 'auto safety rollback after regression',
    );
    expect(rolledBack.rolledBack).toBe(true);
    expect(fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8')).toBe(originalBody);
  });

  it('emits notifyCognitionWrite(userId, "skill-evolution", ...) across proposal lifecycle transitions', async () => {
    seedSkill();
    const {
      setCognitionChangeBroadcaster,
      resetCognitionChangeStateForTests,
    } = await import('../../../../../src/main/features/cognition/store-events');
    const {
      proposeSkillEvolution,
      confirmSkillEvolution,
      rejectSkillEvolution,
      promoteConfirmedSkillEvolution,
      rollbackSkillEvolutionForKstar,
    } = await import('../../../../../src/main/features/skill_evolution/service');

    const notices: Array<{ collection: string; generation: number; op?: string; recordId?: string }> = [];
    resetCognitionChangeStateForTests();
    setCognitionChangeBroadcaster((n) => notices.push(n));
    const flush = () => new Promise((r) => setTimeout(r, 80));

    try {
      const staged = await proposeSkillEvolution(uid, {
        skillId: 'alpha-skill',
        rationale: '测试广播 1',
        patch: { file: 'SKILL.md', find: '原始正文。', replace: '原始正文。\n\n广播 1。' },
      }, { scan: okScan });
      await flush();
      expect(notices.some((n) => n.collection === 'skill-evolution' && n.op === 'write' && n.recordId === staged.proposalId)).toBe(true);

      notices.length = 0;
      await confirmSkillEvolution(uid, 'alpha-skill', staged.proposalId, { userId: uid }, {
        rendererAcknowledgement: { acknowledgedAt: new Date().toISOString() },
      });
      await flush();
      expect(notices.some((n) => n.collection === 'skill-evolution' && n.op === 'update' && n.recordId === staged.proposalId)).toBe(true);

      notices.length = 0;
      await promoteConfirmedSkillEvolution(uid, 'alpha-skill', staged.proposalId, {
        acknowledgedAt: new Date().toISOString(),
      }, { scan: okScan });
      await flush();
      expect(notices.some((n) => n.collection === 'skill-evolution' && n.op === 'update' && n.recordId === staged.proposalId)).toBe(true);

      notices.length = 0;
      await rollbackSkillEvolutionForKstar(uid, 'alpha-skill', staged.proposalId, 'rollback notice');
      await flush();
      expect(notices.some((n) => n.collection === 'skill-evolution' && n.op === 'update' && n.recordId === staged.proposalId)).toBe(true);

      const staged2 = await proposeSkillEvolution(uid, {
        skillId: 'alpha-skill',
        rationale: '测试驳回广播',
        patch: { file: 'SKILL.md', find: '原始正文。', replace: '原始正文。\n\n广播 2。' },
      }, { scan: okScan });
      await flush();
      notices.length = 0;
      await rejectSkillEvolution(uid, 'alpha-skill', staged2.proposalId, { reason: 'not needed' });
      await flush();
      expect(notices.some((n) => n.collection === 'skill-evolution' && n.op === 'update' && n.recordId === staged2.proposalId)).toBe(true);
    } finally {
      setCognitionChangeBroadcaster(null);
      resetCognitionChangeStateForTests();
    }
  });
});
