/**
 * Regression suite for Nightly Cross-Task Script Repair Drafting in cognition scan:
 *   1. Cross-task recurring failure (>= 2 closed envelopes) aggregates cross-task context into
 *      draftScriptRepairProposal, passes all 5 deterministic gates (real Node sandbox execution),
 *      emits 1 CognitionProposal with both envelope IDs in evidence.reviewIds, and links existing workOrder.
 *   2. Real-time review catch-up: 1 failing envelope with review.status === 'skipped' is picked up,
 *      while 1 failing envelope with review.status === 'completed' is NOT re-drafted.
 *   3. Deduplication & 7-day cooldown: existing pending_review script proposal OR rejected proposal
 *      within 7 days skips drafting with 0 extra LLM calls.
 *   4. Learning policy isolation & 14-day recency window: learningPolicy === 'denied' and stale
 *      envelopes older than 14 days are completely ignored.
 *   5. Official/system skill fork source: produces a proposal with skillForkSource intact, appends a
 *      concise workOrder, leaves original system mirror untouched, and forks cleanly on approval.
 *   6. Priority & per-run budget cap (`maxScriptRepairs`): Priority 1 (cross-task) ranks ahead of
 *      Priority 2 (catch-up) and respects the tight nightly repair limit.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const UID = 'user-scan-script-repair';
let root: string;
let previousWs: string | undefined;

const okScan = async () => ({
  blocked: false,
  detail: 'pass',
  attackSurface: { egressPoints: 0, dynamicExecPoints: 0, persistencePoints: 0, hasBinaries: false },
});

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-scan-script-repair-'));
  previousWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const users = await import('../../../../src/main/features/users');
  users.initActiveUser({ defaultLocalId: UID });
});

afterEach(async () => {
  await (await import('../../../helpers/drain-main-runtime')).drainMainRuntimeForTest(UID).catch(() => undefined);
  if (previousWs === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWs;
  fs.rmSync(root, { recursive: true, force: true });
});

async function seedScriptedCustomSkill(
  skillId: string,
  scriptBody: string,
  options: { cognitionOwned?: boolean; scriptName?: string; withBaseEval?: boolean } = {},
): Promise<string> {
  const { userSkillsDir } = await import('../../../../src/main/paths');
  const { writeJson } = await import('../../../../src/main/storage');
  const dir = path.join(userSkillsDir(UID), skillId);
  const scriptName = options.scriptName || 'calc.js';
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    [
      '---',
      `name: "${skillId}"`,
      'description: "Scripted calculator skill for nightly repair verification."',
      '---',
      '',
      `# ${skillId}`,
      '',
      `Run \`scripts/${scriptName}\` with a numeric argument.`,
      '',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'scripts', scriptName), scriptBody, 'utf8');
  await writeJson(path.join(dir, '_meta.json'), {
    cognition_owned: options.cognitionOwned ?? false,
    ...(options.cognitionOwned ? { cognition_source: 'formed' } : {}),
  });
  if (options.withBaseEval) {
    fs.mkdirSync(path.join(dir, 'evals'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'evals', 'evals.json'),
      JSON.stringify({
        schema_version: 2,
        cases: [
          { id: 'base-pos', kind: 'script', script: path.basename(scriptName, path.extname(scriptName)), args: ['5'], expectExit: 0, expectJson: { value: 10 } },
        ],
      }, null, 2),
      'utf8',
    );
  }
  return dir;
}

async function seedFailingEnvelope(input: {
  id: string;
  skillId: string;
  script?: string;
  argsSummary?: string;
  exitCode?: number;
  stderrExcerpt?: string;
  status?: 'error' | 'timed_out';
  title?: string;
  goalText?: string;
  closedAt: string;
  learningPolicy?: 'allowed' | 'denied';
  reviewStatus?: 'pending' | 'completed' | 'held' | 'skipped';
  botId?: string;
  spaceId?: string;
}): Promise<void> {
  const { openOrGetBotKstarEnvelope, updateBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
  const script = input.script || 'calc';
  await openOrGetBotKstarEnvelope(UID, {
    id: input.id,
    botId: input.botId || 'bot-nightly-dev',
    ...(input.spaceId ? { spaceId: input.spaceId } : {}),
    engineTrack: 'cogseed-native',
    triggerKind: 'routine',
    learningPolicy: input.learningPolicy ?? 'allowed',
    title: input.title || `任务 ${input.id}`,
    goalText: input.goalText || `使用 ${input.skillId} 执行 ${script}`,
    knowledge: {
      invokedSkills: [{ skillId: input.skillId, status: 'error', at: input.closedAt }],
    },
  });
  await updateBotKstarEnvelope(UID, input.id, (env) => ({
    ...env,
    phase: 'closed',
    closedAt: input.closedAt,
    evidence: {
      ...env.evidence,
      finalStatus: 'failed',
      failureCode: 'script_error',
      scriptExecutions: [{
        skillId: input.skillId,
        script,
        ...(input.argsSummary !== undefined ? { argsSummary: input.argsSummary } : {}),
        status: input.status || 'error',
        exitCode: input.exitCode ?? 1,
        stderrExcerpt: input.stderrExcerpt || 'RangeError: non-positive input not supported',
        at: input.closedAt,
      }],
    },
    ...(input.reviewStatus ? {
      review: {
        status: input.reviewStatus,
        outcome: 'worse_than_expected',
        attribution: 'skill_gap',
        reason: input.reviewStatus === 'skipped' ? 'real-time model skipped' : 'completed real-time review',
        confidence: 0.85,
        updatedAt: input.closedAt,
      },
    } : {}),
  }));
}

function makeCalcRepairJson(skillId: string): string {
  return JSON.stringify({
    summary: `修复 ${skillId} 脚本对非正数输入的异常崩溃并补齐跨任务回归测试`,
    plainExplanation: '多个任务传入 0 或负数时脚本抛出 RangeError；本次修复统一兼容所有有限数字，并补充隔离沙箱回归用例全部通过。',
    patches: [
      {
        file: 'scripts/calc.js',
        find: '  if (n <= 0) throw new RangeError("non-positive input not supported");',
        replace: '  if (!Number.isFinite(n)) throw new RangeError("invalid number");',
      },
      {
        file: 'evals/evals.json',
        content: JSON.stringify({
          schema_version: 2,
          cases: [
            { id: 'base-pos', kind: 'script', script: 'calc', args: ['5'], expectExit: 0, expectJson: { value: 10 } },
            { id: 'reg-zero', kind: 'script', script: 'calc', args: ['0'], expectExit: 0, expectJson: { value: 0 } },
            { id: 'reg-neg', kind: 'script', script: 'calc', args: ['-3'], expectExit: 0, expectJson: { value: -6 } },
          ],
        }, null, 2) + '\n',
      },
    ],
  });
}

const BUGGY_CALC_SCRIPT = [
  'module.exports = async ({ args }) => {',
  '  const n = Number(args[0]);',
  '  if (n <= 0) throw new RangeError("non-positive input not supported");',
  '  return { value: n * 2 };',
  '};',
  '',
].join('\n');

describe('nightly cognition scan cross-task script repair drafting', () => {
  it('aggregates >= 2 failing envelopes into cross-task prompt context, verifies all 5 gates in sandbox, and updates existing skill workOrder', async () => {
    const now = new Date();
    const t1 = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
    const t2 = new Date(now.getTime() - 1 * 60 * 60 * 1000).toISOString();

    const liveDir = await seedScriptedCustomSkill('nightly-cross-calc', BUGGY_CALC_SCRIPT, {
      cognitionOwned: true,
      withBaseEval: true,
    });

    await seedFailingEnvelope({
      id: 'env-cross-1',
      skillId: 'nightly-cross-calc',
      argsSummary: '0',
      stderrExcerpt: 'RangeError: non-positive input not supported (token=sk-secret123456789012)',
      title: '零元对账任务',
      goalText: '计算 0 元折扣值',
      closedAt: t1,
      reviewStatus: 'completed',
    });
    await seedFailingEnvelope({
      id: 'env-cross-2',
      skillId: 'nightly-cross-calc',
      argsSummary: '-3',
      stderrExcerpt: 'RangeError: non-positive input not supported',
      title: '退款冲正任务',
      goalText: '计算 -3 元退款金额',
      closedAt: t2,
      reviewStatus: 'completed',
    });

    const receivedPayloads: Array<Record<string, unknown>> = [];
    const runModel = vi.fn(async ({ message }: { systemPrompt: string; message: string }) => {
      const payload = JSON.parse(message) as Record<string, unknown>;
      receivedPayloads.push(payload);
      return makeCalcRepairJson('nightly-cross-calc');
    });

    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    const receipt = await runCognitionScan(UID, 'nightly', {
      now,
      maxSemanticAssets: 0,
      maxSemanticCreates: 0,
      scriptScan: okScan,
      runModel,
    });

    expect(receipt.status).toBe('completed');
    expect(runModel).toHaveBeenCalledTimes(1);

    // Cross-task prompt context carries both failing envelopes and redacts secrets.
    const crossTask = receivedPayloads[0].crossTaskFailures as {
      distinctFailingTasks: number;
      samples: Array<{ envelopeId: string; argsSummary?: string; stderrExcerpt?: string }>;
    };
    expect(crossTask).toBeDefined();
    expect(crossTask.distinctFailingTasks).toBe(2);
    expect(crossTask.samples.map((s) => s.envelopeId)).toEqual(['env-cross-2', 'env-cross-1']);
    expect(crossTask.samples.find((s) => s.envelopeId === 'env-cross-1')?.stderrExcerpt).not.toContain('sk-secret123456789012');

    // One verified CognitionProposal emitted with both envelope IDs in reviewIds & evidenceDetails.
    expect(receipt.proposals).toHaveLength(1);
    const prop = receipt.proposals[0];
    expect(prop).toMatchObject({
      action: 'modify',
      status: 'pending_review',
      target: { kind: 'skill', id: 'nightly-cross-calc' },
      sourceEnvelopeId: 'env-cross-2',
      evidenceGrade: 'hard',
    });
    expect(prop.skillPatches).toHaveLength(2);
    expect(prop.skillVerification?.allPassed).toBe(true);
    expect(prop.skillVerification?.evalSummary?.passed).toBe(3);
    expect(prop.skillVerification?.evalSummary?.baselineReproduced).toBe(true);
    expect(prop.evidence.reviewIds).toEqual(['env-cross-2', 'env-cross-1']);
    expect(prop.evidenceDetails?.map((d) => d.id)).toEqual(['env-cross-2', 'env-cross-1']);
    expect(prop.evidenceDetails?.find((d) => d.id === 'env-cross-1')?.text).not.toContain('sk-secret123456789012');

    // Existing skill workOrder updated in-place rather than duplicated.
    const skillOrders = receipt.workOrders.filter((o) => o.asset?.kind === 'skill' && o.asset.id === 'nightly-cross-calc');
    expect(skillOrders).toHaveLength(1);
    expect(skillOrders[0]).toMatchObject({
      id: prop.workOrderId,
      conclusion: 'modify',
      proposalId: prop.id,
    });

    // Human approval promotes the verified repair cleanly to live.
    const applied = await resolveCognitionScanProposal(UID, prop.id, 'approve', { scan: okScan });
    expect(applied.status).toBe('applied');
    expect(fs.readFileSync(path.join(liveDir, 'scripts', 'calc.js'), 'utf8')).toContain('!Number.isFinite(n)');
  });

  it('catches up single failing envelope when real-time review was skipped, and skips single already-completed review', async () => {
    const now = new Date();
    const recent = new Date(now.getTime() - 30 * 60 * 1000).toISOString();

    await seedScriptedCustomSkill('catchup-skipped-skill', BUGGY_CALC_SCRIPT, { withBaseEval: true });
    await seedScriptedCustomSkill('already-reviewed-skill', BUGGY_CALC_SCRIPT, { withBaseEval: true });

    await seedFailingEnvelope({
      id: 'env-catchup-1',
      skillId: 'catchup-skipped-skill',
      argsSummary: '0',
      closedAt: recent,
      reviewStatus: 'skipped',
    });
    await seedFailingEnvelope({
      id: 'env-reviewed-1',
      skillId: 'already-reviewed-skill',
      argsSummary: '0',
      closedAt: recent,
      reviewStatus: 'completed',
    });

    const calledSkills: string[] = [];
    const runModel = vi.fn(async ({ message }: { systemPrompt: string; message: string }) => {
      const payload = JSON.parse(message) as { skillId: string; crossTaskFailures?: unknown };
      calledSkills.push(payload.skillId);
      expect(payload.crossTaskFailures).toBeUndefined();
      return makeCalcRepairJson(payload.skillId);
    });

    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const receipt = await runCognitionScan(UID, 'nightly', {
      now,
      maxSemanticAssets: 0,
      maxSemanticCreates: 0,
      scriptScan: okScan,
      runModel,
    });

    expect(calledSkills).toEqual(['catchup-skipped-skill']);
    expect(receipt.proposals).toHaveLength(1);
    expect(receipt.proposals[0].target?.id).toBe('catchup-skipped-skill');
    expect(receipt.proposals[0].evidence.reviewIds).toEqual(['env-catchup-1']);
  });

  it('deduplicates against pending_review proposals and honors 7-day reject cooldown with 0 extra LLM calls', async () => {
    const now = new Date();
    const t1 = new Date(now.getTime() - 90 * 60 * 1000).toISOString();
    const t2 = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    const t3 = new Date(now.getTime() - 10 * 60 * 1000).toISOString();

    await seedScriptedCustomSkill('dedup-cooldown-skill', BUGGY_CALC_SCRIPT, { withBaseEval: true });
    await seedFailingEnvelope({
      id: 'env-dedup-1',
      skillId: 'dedup-cooldown-skill',
      argsSummary: '0',
      stderrExcerpt: 'RangeError: non-positive input not supported',
      closedAt: t1,
      reviewStatus: 'completed',
    });
    await seedFailingEnvelope({
      id: 'env-dedup-2',
      skillId: 'dedup-cooldown-skill',
      argsSummary: '-1',
      stderrExcerpt: 'RangeError: non-positive input not supported',
      closedAt: t2,
      reviewStatus: 'completed',
    });

    const runModel = vi.fn(async () => makeCalcRepairJson('dedup-cooldown-skill'));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');

    // Run 1: drafts 1 proposal.
    const first = await runCognitionScan(UID, 'nightly', {
      now,
      maxSemanticAssets: 0,
      maxSemanticCreates: 0,
      scriptScan: okScan,
      runModel,
    });
    expect(runModel).toHaveBeenCalledTimes(1);
    expect(first.proposals).toHaveLength(1);

    // Run 2 while pending_review: 0 extra LLM calls, 0 duplicate proposals.
    const second = await runCognitionScan(UID, 'nightly', {
      now: new Date(now.getTime() + 60_000),
      maxSemanticAssets: 0,
      maxSemanticCreates: 0,
      scriptScan: okScan,
      runModel,
    });
    expect(runModel).toHaveBeenCalledTimes(1);
    expect(second.proposals).toHaveLength(0);

    // Reject the proposal -> records 7-day cooldown for the errorFingerprint.
    const rejected = await resolveCognitionScanProposal(UID, first.proposals[0].id, 'reject');
    expect(rejected.status).toBe('rejected');

    // Even after a third failing envelope with the same error fingerprint arrives within 7 days -> 0 extra LLM calls.
    await seedFailingEnvelope({
      id: 'env-dedup-3',
      skillId: 'dedup-cooldown-skill',
      argsSummary: '-9',
      stderrExcerpt: 'RangeError: non-positive input not supported',
      closedAt: t3,
      reviewStatus: 'skipped',
    });

    const third = await runCognitionScan(UID, 'nightly', {
      now: new Date(now.getTime() + 2 * 60_000),
      maxSemanticAssets: 0,
      maxSemanticCreates: 0,
      scriptScan: okScan,
      runModel,
    });
    expect(runModel).toHaveBeenCalledTimes(1);
    expect(third.proposals).toHaveLength(0);
  });

  it('ignores envelopes with learningPolicy=denied and envelopes older than 14 days', async () => {
    const now = new Date();
    const recent = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    const stale = new Date(now.getTime() - 20 * 24 * 60 * 60 * 1000).toISOString();

    await seedScriptedCustomSkill('denied-policy-skill', BUGGY_CALC_SCRIPT, { withBaseEval: true });
    await seedScriptedCustomSkill('stale-window-skill', BUGGY_CALC_SCRIPT, { withBaseEval: true });

    await seedFailingEnvelope({
      id: 'env-denied-1',
      skillId: 'denied-policy-skill',
      closedAt: recent,
      learningPolicy: 'denied',
      reviewStatus: 'skipped',
    });
    await seedFailingEnvelope({
      id: 'env-denied-2',
      skillId: 'denied-policy-skill',
      closedAt: recent,
      learningPolicy: 'denied',
      reviewStatus: 'skipped',
    });
    await seedFailingEnvelope({
      id: 'env-stale-1',
      skillId: 'stale-window-skill',
      closedAt: stale,
      learningPolicy: 'allowed',
      reviewStatus: 'skipped',
    });
    await seedFailingEnvelope({
      id: 'env-stale-2',
      skillId: 'stale-window-skill',
      closedAt: stale,
      learningPolicy: 'allowed',
      reviewStatus: 'skipped',
    });

    const runModel = vi.fn(async () => makeCalcRepairJson('denied-policy-skill'));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const receipt = await runCognitionScan(UID, 'nightly', {
      now,
      maxSemanticAssets: 0,
      maxSemanticCreates: 0,
      scriptScan: okScan,
      runModel,
    });

    expect(runModel).not.toHaveBeenCalled();
    expect(receipt.proposals).toHaveLength(0);
  });

  it('emits skillForkSource for failing official system skill without mutating original mirror, and forks on approval', async () => {
    const now = new Date();
    const t1 = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
    const t2 = new Date(now.getTime() - 1 * 60 * 60 * 1000).toISOString();

    const { userSystemSkillDir, userSystemSkillsManifestFile, userSkillsDir } = await import('../../../../src/main/paths');
    const sysDir = userSystemSkillDir(UID, 'sys-nightly-calc');
    fs.mkdirSync(path.join(sysDir, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(sysDir, 'SKILL.md'),
      '---\nname: "sys-nightly-calc"\ndescription: "Official system calculator"\n---\n\n# sys-nightly-calc\n',
      'utf8',
    );
    fs.writeFileSync(path.join(sysDir, 'scripts', 'calc.js'), BUGGY_CALC_SCRIPT, 'utf8');
    const manifestFile = userSystemSkillsManifestFile(UID);
    fs.mkdirSync(path.dirname(manifestFile), { recursive: true });
    fs.writeFileSync(manifestFile, JSON.stringify([{ id: 'sys-nightly-calc', update_at: '2026-12-01T00:00:00Z' }]), 'utf8');

    await seedFailingEnvelope({
      id: 'env-sys-1',
      skillId: 'sys-nightly-calc',
      argsSummary: '0',
      closedAt: t1,
      reviewStatus: 'completed',
    });
    await seedFailingEnvelope({
      id: 'env-sys-2',
      skillId: 'sys-nightly-calc',
      argsSummary: '-4',
      closedAt: t2,
      reviewStatus: 'completed',
    });

    const runModel = vi.fn(async () => makeCalcRepairJson('sys-nightly-calc'));
    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');

    const receipt = await runCognitionScan(UID, 'nightly', {
      now,
      maxSemanticAssets: 0,
      maxSemanticCreates: 0,
      scriptScan: okScan,
      runModel,
    });

    expect(runModel).toHaveBeenCalledTimes(1);
    expect(receipt.proposals).toHaveLength(1);
    const prop = receipt.proposals[0];
    expect(prop.skillForkSource).toEqual({
      sourceKind: 'system',
      sourceSkillId: 'sys-nightly-calc',
      sourceTitle: 'sys-nightly-calc',
      sourceVersion: '2026-12-01T00:00:00Z',
    });
    expect(prop.skillVerification?.allPassed).toBe(true);
    expect(prop.evidence.reviewIds).toEqual(['env-sys-2', 'env-sys-1']);

    // Concise workOrder appended for the non-custom system skill.
    const linkedWo = receipt.workOrders.find((o) => o.id === prop.workOrderId);
    expect(linkedWo).toMatchObject({
      asset: { kind: 'skill', id: 'sys-nightly-calc', title: 'sys-nightly-calc' },
      conclusion: 'modify',
      proposalId: prop.id,
    });

    // Original system skill mirror remains untouched before and after approval.
    expect(fs.readFileSync(path.join(sysDir, 'scripts', 'calc.js'), 'utf8')).toBe(BUGGY_CALC_SCRIPT);
    const applied = await resolveCognitionScanProposal(UID, prop.id, 'approve', { scan: okScan });
    expect(applied.status).toBe('applied');
    expect(applied.resolution?.reason).toContain('skill_forked_and_script_promoted:sys-nightly-calc-my-version');
    expect(fs.readFileSync(path.join(sysDir, 'scripts', 'calc.js'), 'utf8')).toBe(BUGGY_CALC_SCRIPT);
    expect(
      fs.readFileSync(path.join(userSkillsDir(UID), 'sys-nightly-calc-my-version', 'scripts', 'calc.js'), 'utf8'),
    ).toContain('!Number.isFinite(n)');
  });

  it('ranks Priority 1 recurring failures ahead of Priority 2 catch-ups and honors maxScriptRepairs cap', async () => {
    const now = new Date();
    const recent = (minsAgo: number) => new Date(now.getTime() - minsAgo * 60 * 1000).toISOString();

    await seedScriptedCustomSkill('rank-p1-three', BUGGY_CALC_SCRIPT, { withBaseEval: true });
    await seedScriptedCustomSkill('rank-p1-two', BUGGY_CALC_SCRIPT, { withBaseEval: true });
    await seedScriptedCustomSkill('rank-p2-catchup', BUGGY_CALC_SCRIPT, { withBaseEval: true });

    // Skill A: 3 failing envelopes (Priority 1, count=3)
    await seedFailingEnvelope({ id: 'env-a-1', skillId: 'rank-p1-three', closedAt: recent(50), reviewStatus: 'completed' });
    await seedFailingEnvelope({ id: 'env-a-2', skillId: 'rank-p1-three', closedAt: recent(40), reviewStatus: 'completed' });
    await seedFailingEnvelope({ id: 'env-a-3', skillId: 'rank-p1-three', closedAt: recent(30), reviewStatus: 'completed' });

    // Skill B: 2 failing envelopes (Priority 1, count=2)
    await seedFailingEnvelope({ id: 'env-b-1', skillId: 'rank-p1-two', closedAt: recent(25), reviewStatus: 'completed' });
    await seedFailingEnvelope({ id: 'env-b-2', skillId: 'rank-p1-two', closedAt: recent(20), reviewStatus: 'completed' });

    // Skill C: 1 failing envelope with held review (Priority 2, even though most recent!)
    await seedFailingEnvelope({ id: 'env-c-1', skillId: 'rank-p2-catchup', closedAt: recent(5), reviewStatus: 'held' });

    const draftedOrder: string[] = [];
    const runModel = vi.fn(async ({ message }: { systemPrompt: string; message: string }) => {
      const payload = JSON.parse(message) as { skillId: string };
      draftedOrder.push(payload.skillId);
      return makeCalcRepairJson(payload.skillId);
    });

    const { runCognitionScan } = await import('../../../../src/main/features/cognition/scan/service');
    const receipt = await runCognitionScan(UID, 'nightly', {
      now,
      maxSemanticAssets: 0,
      maxSemanticCreates: 0,
      maxScriptRepairs: 2,
      scriptScan: okScan,
      runModel,
    });

    expect(draftedOrder).toEqual(['rank-p1-three', 'rank-p1-two']);
    expect(receipt.proposals).toHaveLength(2);
    expect(receipt.proposals.map((p) => p.target?.id)).toEqual(['rank-p1-three', 'rank-p1-two']);
  });
});
