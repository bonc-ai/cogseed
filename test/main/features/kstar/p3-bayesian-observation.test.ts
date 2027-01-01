import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const UID = 'user-p3-bayesian-obs';
let root: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-p3-bayes-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('P3-3 Bayesian Beta-Binomial Observation, SPRT, and Incremental Attribution', () => {
  it('triggers rollback even when 1 lucky success precedes failures (fixing worse>=2 && better===0 blind spot) and converges healthy on sustained clean uses', async () => {
    const { evaluateBayesianObservation } = await import('../../../../src/main/features/kstar/bayesian-observation');

    // Legacy blind spot: 1 better followed by 4 worse still triggers SPRT rollback!
    const luckyThenDegraded = evaluateBayesianObservation({ worse: 4, better: 1, uses: 5 });
    expect(luckyThenDegraded.decision).toBe('rollback');
    expect(luckyThenDegraded.llr).toBeGreaterThanOrEqual(luckyThenDegraded.upperBound);
    expect(luckyThenDegraded.posteriorMean).toBeGreaterThan(0.5);

    // Sustained clean uses converge early to healthy
    const healthyClean = evaluateBayesianObservation({ worse: 0, better: 8, uses: 15 });
    expect(healthyClean.decision).toBe('healthy');
    expect(healthyClean.llr).toBeLessThanOrEqual(healthyClean.lowerBound);

    // Too few samples stays watching
    const inconclusive = evaluateBayesianObservation({ worse: 1, better: 0, uses: 1 });
    expect(inconclusive.decision).toBe('watching');
  });

  it('isolates external tool failures and confounding high-failure skills in multi-asset incremental attribution', async () => {
    const { computeIncrementalAssetAttribution } = await import('../../../../src/main/features/kstar/bayesian-observation');

    const attr = computeIncrementalAssetAttribution(['rule-target'], [
      // Baseline tasks without target: buggy-skill fails 100% (2/2)
      { taskRunId: 'b1', outcome: 'worse', readRefIds: ['rule-other'], usedSkillIds: ['buggy-skill'] },
      { taskRunId: 'b2', outcome: 'worse', readRefIds: ['rule-other'], usedSkillIds: ['buggy-skill'] },
      { taskRunId: 'b3', outcome: 'better', readRefIds: ['rule-other'], usedSkillIds: ['clean-skill'] },
      { taskRunId: 'b4', outcome: 'better', readRefIds: ['rule-other'], usedSkillIds: ['clean-skill'] },
      // Treatment tasks using rule-target:
      // t1: external network timeout -> isolated!
      { taskRunId: 't1', outcome: 'worse', usedRefIds: ['rule-target'], externalToolFailure: true },
      // t2: co-occurred with buggy-skill (100% baseline failure rate) -> confounded!
      { taskRunId: 't2', outcome: 'worse', usedRefIds: ['rule-target'], usedSkillIds: ['buggy-skill'] },
      // t3..t5: clean executions using rule-target -> better
      { taskRunId: 't3', outcome: 'better', usedRefIds: ['rule-target'], usedSkillIds: ['clean-skill'] },
      { taskRunId: 't4', outcome: 'better', usedRefIds: ['rule-target'], usedSkillIds: ['clean-skill'] },
      { taskRunId: 't5', outcome: 'better', usedRefIds: ['rule-target'], usedSkillIds: ['clean-skill'] },
    ]);

    expect(attr.rawCounts.worse).toBe(2);
    expect(attr.isolatedExternalFailures).toBe(1);
    expect(attr.confoundingSkills.map((s) => s.id)).toContain('buggy-skill');
    expect(attr.effectiveCounts.worse).toBe(0);
    expect(attr.effectiveCounts.better).toBe(3);
  });

  it('integrates with sweepOntologyObservations + deterministic rollbackOntologyMd snapshots (§3.1 ③), preserving baseline when flag is off', async () => {
    const { createOntologyMd, mutateOntologyMd, readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { safeMdReadRefId, mdRecordFingerprintIn } = await import('../../../../src/main/features/cognition/ontology-md/ref-id');
    const { openOrGetBotKstarEnvelope, updateBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    const { recordOntologyQueryReadReceipt } = await import('../../../../src/main/features/cognition/ontology-shared/query-receipt');
    const { finalizeOntologyUsageCitations } = await import('../../../../src/main/features/cognition/ontology-shared/usage-receipt');
    const {
      saveOntologyObservation,
      readOntologyObservation,
      sweepOntologyObservations,
    } = await import('../../../../src/main/features/kstar/evolution-ontology-observation');

    await createOntologyMd(UID, { id: 'personal', title: '观察期本体', scope: 'personal', access: 'task' });
    const v2 = await mutateOntologyMd(UID, 'personal', {
      kind: 'upsertRule',
      title: '自动演进观察规则',
      body: '观察期内持续跟踪结果。',
    }, { actor: 'system', sourceRef: 'ksr-origin' });
    const rule = v2.parsed.rules.find((r) => r.title === '自动演进观察规则')!;
    const recordId = safeMdReadRefId('rule', 'personal', rule.title, rule.anchorId);
    const fp = mdRecordFingerprintIn(v2.parsed, recordId)!;

    const nowMs = Date.now();
    const sinceIso = new Date(nowMs - 86_400_000).toISOString();
    const untilIso = new Date(nowMs + 6 * 86_400_000).toISOString();

    await saveOntologyObservation(UID, {
      schemaVersion: 1,
      ownerId: UID,
      id: 'obs-bayes-1',
      ontologyId: 'personal',
      sourceRef: 'ksr-origin',
      baselineRevision: 1,
      appliedRevision: 2,
      recordIds: [recordId],
      recordVersions: { [recordId]: 2 },
      recordFingerprints: { [recordId]: fp },
      status: 'watching',
      since: sinceIso,
      until: untilIso,
      createdAt: sinceIso,
      updatedAt: sinceIso,
    });

    // Seed 1 met + 4 missed BOT envelopes + usage receipts after observation start
    const outcomes: Array<'better_than_expected' | 'worse_than_expected'> = [
      'better_than_expected',
      'worse_than_expected',
      'worse_than_expected',
      'worse_than_expected',
      'worse_than_expected',
    ];
    for (let i = 0; i < outcomes.length; i += 1) {
      const taskRunId = `run-bayes-${i}`;
      const ts = new Date(nowMs - (outcomes.length - i) * 3_600_000).toISOString();
      await openOrGetBotKstarEnvelope(UID, {
        id: taskRunId,
        cogseedTaskId: taskRunId,
        rootRunId: taskRunId,
        botId: 'bot-ops',
        engineTrack: 'cogseed-native',
        triggerKind: 'interactive',
        learningPolicy: 'allowed',
        openSource: 'before_turn_auto',
        title: `goal ${i}`,
        goalText: `goal ${i}`,
        knowledge: { ontologyDocIds: ['personal'], l1RuleIds: [recordId], skillCatalogIds: [] },
      });
      await updateBotKstarEnvelope(UID, taskRunId, (cur) => ({
        ...cur,
        phase: 'closed',
        createdAt: ts,
        closedAt: ts,
        userConfirmation: { status: outcomes[i] === 'worse_than_expected' ? 'missed' : 'met', decidedAt: ts },
        review: {
          status: 'completed',
          outcome: outcomes[i],
          attribution: 'rule_gap',
          reason: outcomes[i] === 'worse_than_expected' ? '规则误导输出' : '本次表现较好',
          confidence: 0.9,
          updatedAt: ts,
        },
      }));
      await recordOntologyQueryReadReceipt(UID, taskRunId, [{
        moduleId: 'personal',
        recordId,
        recordVersion: 2,
        kind: 'rule',
        sourceKind: 'user',
      }]);
      await finalizeOntologyUsageCitations(UID, {
        taskRunId,
        messageId: `msg-bayes-${i}`,
        finalText: `引用 [[ontology:personal/${recordId}@2]]`,
      });
    }

    // 1. Flag OFF: legacy `worse >= 2 && better === 0` blind spot keeps observation watching!
    const offRes = await sweepOntologyObservations(UID, Date.now() + 1000, {
      p3Flags: { bayesianObservation: false },
    });
    expect(offRes.rolledBack).toBe(0);
    expect((await readOntologyObservation(UID, 'obs-bayes-1'))?.status).toBe('watching');

    // 2. Flag ON: SPRT catches degradation despite better===1 and rolls back ONTOLOGY.md cleanly via immutable snapshot!
    const onRes = await sweepOntologyObservations(UID, Date.now() + 1000, {
      p3Flags: { bayesianObservation: true },
    });
    expect(onRes.rolledBack).toBe(1);
    const updatedObs = await readOntologyObservation(UID, 'obs-bayes-1');
    expect(updatedObs?.status).toBe('rolled_back');

    const rolledDoc = readOntologyMd(UID, 'personal')!;
    // Deterministic snapshot rollback creates v3 matching v1 (rule removed) while preserving history
    expect(rolledDoc.parsed.meta.version).toBe(3);
    expect(rolledDoc.parsed.rules.some((r) => r.title === '自动演进观察规则')).toBe(false);
    expect(rolledDoc.versions.some((v) => v.version === 2)).toBe(true);
  });

  it('rolls back a degraded ONTOLOGY.md version driven purely by confirmed BotTaskKstarEnvelope outcomes (no legacy episodes)', async () => {
    const { createOntologyMd, mutateOntologyMd, readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { mdRecordFingerprintIn, safeMdReadRefId } = await import('../../../../src/main/features/cognition/ontology-md/ref-id');
    const { openOrGetBotKstarEnvelope, updateBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    const { saveOntologyObservation, sweepOntologyObservations } = await import('../../../../src/main/features/kstar/evolution-ontology-observation');

    await createOntologyMd(UID, {
      id: 'personal',
      title: 'BOT 信封观察测试本体',
      scope: 'personal',
      access: 'task',
      markdown: '---\nid: personal\ntitle: BOT 信封观察测试本体\nscope: personal\naccess: task\nstatus: active\nversion: 1\n---\n\n## 规则\n### 基线规则\n保持原有行为。\n',
    });

    const mutated = await mutateOntologyMd(UID, 'personal', {
      kind: 'upsertRule',
      title: 'BOT 观察退化规则',
      body: '强制输出冗长附录。',
    }, {
      expectedVersion: 1,
      actor: 'system',
      summary: 'KSTAR 演进规则',
      sourceRef: 'ksr-env-seed',
    });
    const rule = mutated.parsed.rules.find((r) => r.title === 'BOT 观察退化规则')!;
    const recordId = safeMdReadRefId('rule', 'personal', rule.title, rule.anchorId);
    const fp = mdRecordFingerprintIn(mutated.parsed, recordId)!;

    const nowMs = Date.now();
    const sinceIso = new Date(nowMs - 24 * 3_600_000).toISOString();
    const untilIso = new Date(nowMs + 6 * 24 * 3_600_000).toISOString();
    await saveOntologyObservation(UID, {
      schemaVersion: 1,
      ownerId: UID,
      id: 'obs-env-obs-1',
      ontologyId: 'personal',
      sourceRef: 'ksr-env-seed',
      baselineRevision: 1,
      appliedRevision: 2,
      recordIds: [recordId],
      recordVersions: { [recordId]: 2 },
      recordFingerprints: { [recordId]: fp },
      status: 'watching',
      since: sinceIso,
      until: untilIso,
      createdAt: sinceIso,
      updatedAt: sinceIso,
    });

    // Pure BOT envelopes (no legacy Episode/Review): 1 met + 4 missed -> Bayesian SPRT triggers rollback
    const verdicts: Array<'met' | 'missed'> = ['met', 'missed', 'missed', 'missed', 'missed'];
    for (let i = 0; i < verdicts.length; i += 1) {
      const envId = `task-env-obs-${i}`;
      const ts = new Date(nowMs - (verdicts.length - i) * 3_600_000).toISOString();
      await openOrGetBotKstarEnvelope(UID, {
        id: envId,
        cogseedTaskId: envId,
        rootRunId: `run-env-obs-${i}`,
        botId: 'bot-ops',
        engineTrack: 'cogseed-native',
        triggerKind: 'routine',
        learningPolicy: 'allowed',
        openSource: 'before_turn_auto',
        title: `BOT 任务 ${i}`,
        goalText: `BOT 任务 ${i}`,
        knowledge: {
          ontologyDocIds: ['personal'],
          l1RuleIds: [recordId],
          skillCatalogIds: [],
        },
      });
      await updateBotKstarEnvelope(UID, envId, (cur) => ({
        ...cur,
        phase: 'closed',
        closedAt: ts,
        userConfirmation: { status: verdicts[i], decidedAt: ts },
        review: {
          status: 'completed',
          outcome: verdicts[i] === 'missed' ? 'worse_than_expected' : 'met_expected',
          updatedAt: ts,
        },
      }));
    }

    const res = await sweepOntologyObservations(UID, nowMs + 1_000);
    expect(res.rolledBack).toBe(1);
    const rolledDoc = readOntologyMd(UID, 'personal')!;
    expect(rolledDoc.parsed.meta.version).toBe(3);
    expect(rolledDoc.parsed.rules.some((r) => r.title === 'BOT 观察退化规则')).toBe(false);
  });

  it('drives sweepSkillObservations with BotTaskKstarEnvelope invokedSkills and Bayesian SPRT rollback', async () => {
    const { openOrGetBotKstarEnvelope, updateBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    const skillEvo = await import('../../../../src/main/features/skill_evolution/service');
    const { sweepSkillObservations } = await import('../../../../src/main/features/kstar/evolution-skill-observation');

    const nowMs = Date.now();
    const promotedAt = new Date(nowMs - 24 * 3_600_000).toISOString();
    const watchUntil = new Date(nowMs + 6 * 24 * 3_600_000).toISOString();

    const listSpy = vi.spyOn(skillEvo, 'listSkillEvolutionProposals').mockReturnValue([{
      schemaVersion: 1,
      id: 'sep-bot-watch-1',
      skillId: 'ops-report',
      status: 'promoted',
      promotionMode: 'kstar',
      promotedVersion: 'v2',
      promotedAt,
      updatedAt: promotedAt,
      watchUntil,
      regression: 'watching',
    } as never]);
    const rollbackSpy = vi.spyOn(skillEvo, 'rollbackSkillEvolutionForKstar').mockResolvedValue({
      rolledBack: true,
      version: 'v3',
    } as never);
    const healthySpy = vi.spyOn(skillEvo, 'markSkillObservationHealthy').mockResolvedValue(true);

    try {
      // Seed 1 met + 4 missed on promoted version v2, plus 2 noise envelopes (wrong version v1 & denied policy)
      const cases: Array<{ id: string; version: string; verdict: 'met' | 'missed'; denied?: boolean }> = [
        { id: 'env-sk-0', version: 'v2', verdict: 'met' },
        { id: 'env-sk-1', version: 'v2', verdict: 'missed' },
        { id: 'env-sk-2', version: 'v2', verdict: 'missed' },
        { id: 'env-sk-3', version: 'v2', verdict: 'missed' },
        { id: 'env-sk-4', version: 'v2', verdict: 'missed' },
        { id: 'env-sk-wrong-ver', version: 'v1', verdict: 'met' },
        { id: 'env-sk-denied', version: 'v2', verdict: 'met', denied: true },
      ];
      for (let i = 0; i < cases.length; i += 1) {
        const c = cases[i];
        const ts = new Date(nowMs - (cases.length - i) * 3_600_000).toISOString();
        await openOrGetBotKstarEnvelope(UID, {
          id: c.id,
          cogseedTaskId: c.id,
          engineTrack: 'cogseed-native',
          triggerKind: 'routine',
          learningPolicy: c.denied ? 'denied' : 'allowed',
          title: c.id,
          goalText: c.id,
        });
        await updateBotKstarEnvelope(UID, c.id, (cur) => ({
          ...cur,
          phase: 'closed',
          closedAt: ts,
          knowledge: {
            ...cur.knowledge,
            invokedSkills: [{ skillId: 'ops-report', version: c.version, status: 'ok', at: ts }],
          },
          userConfirmation: { status: c.verdict, decidedAt: ts },
        }));
      }

      // Flag OFF: legacy worse>=2 && better===0 blind spot fails to trigger rollback
      const offRes = await sweepSkillObservations(UID, nowMs + 1_000, { p3Flags: { bayesianObservation: false } });
      expect(offRes.rolledBack).toBe(0);
      expect(rollbackSpy).not.toHaveBeenCalled();

      // Default (bayesianObservation=true): SPRT catches 1 met + 4 missed and rolls back the skill
      const onRes = await sweepSkillObservations(UID, nowMs + 1_000);
      expect(onRes.rolledBack).toBe(1);
      expect(rollbackSpy).toHaveBeenCalledWith(UID, 'ops-report', 'sep-bot-watch-1', 'observation regression');
      expect(healthySpy).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
      rollbackSpy.mockRestore();
      healthySpy.mockRestore();
    }
  });

  it('ignores pre-promotion envelopes created before since even when confirmed missed after since', async () => {
    const { createOntologyMd, mutateOntologyMd, readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { safeMdReadRefId } = await import('../../../../src/main/features/cognition/ontology-md/ref-id');
    const { openOrGetBotKstarEnvelope, updateBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    const { saveOntologyObservation, sweepOntologyObservations } = await import('../../../../src/main/features/kstar/evolution-ontology-observation');
    const skillEvo = await import('../../../../src/main/features/skill_evolution/service');
    const { sweepSkillObservations } = await import('../../../../src/main/features/kstar/evolution-skill-observation');

    await createOntologyMd(UID, {
      id: 'personal',
      title: '个人通用',
      scope: 'personal',
      access: 'task',
      markdown: `---
id: personal
title: 个人通用
scope: personal
access: task
status: active
version: 1
---

## 规则
### 已有规则
基础规范。
`,
    });
    const mutated = await mutateOntologyMd(UID, 'personal', {
      kind: 'upsertRule',
      title: '新版待观察规则',
      body: '新版规则内容。',
    }, { expectedVersion: 1, actor: 'system', summary: 'KSTAR 规则更新', sourceRef: 'ksr-pre-promo' });
    const rule = mutated.parsed.rules.find((r) => r.title === '新版待观察规则')!;
    const recordId = safeMdReadRefId('rule', 'personal', rule.title, rule.anchorId);

    // Envelopes start at T0 (now), BEFORE promotion timestamp `since = T0 + 5s`,
    // then get confirmed as `missed` at `T0 + 10s` (after `since`).
    const t0 = Date.now();
    const sinceIso = new Date(t0 + 5_000).toISOString();
    const decidedIso = new Date(t0 + 10_000).toISOString();
    const untilIso = new Date(t0 + 7 * 24 * 3_600_000).toISOString();

    for (let i = 0; i < 5; i += 1) {
      const envId = `task-pre-promo-${i}`;
      await openOrGetBotKstarEnvelope(UID, {
        id: envId,
        cogseedTaskId: envId,
        rootRunId: `run-pre-promo-${i}`,
        botId: 'bot-ops',
        engineTrack: 'cogseed-native',
        triggerKind: 'routine',
        learningPolicy: 'allowed',
        openSource: 'before_turn_auto',
        title: `旧版本任务 ${i}`,
        goalText: `旧版本任务 ${i}`,
        knowledge: {
          ontologyDocIds: ['personal'],
          l1RuleIds: [recordId],
          skillCatalogIds: ['ops-report'],
        },
      });
      await updateBotKstarEnvelope(UID, envId, (cur) => ({
        ...cur,
        phase: 'closed',
        closedAt: decidedIso,
        knowledge: {
          ...cur.knowledge,
          invokedSkills: [{ skillId: 'ops-report', version: 'v2', status: 'ok', at: decidedIso }],
        },
        userConfirmation: { status: 'missed', decidedAt: decidedIso },
        review: { status: 'completed', outcome: 'worse_than_expected', updatedAt: decidedIso },
      }));
    }

    await saveOntologyObservation(UID, {
      schemaVersion: 1,
      ownerId: UID,
      id: 'obs-pre-promo-guard',
      ontologyId: 'personal',
      sourceRef: 'ksr-pre-promo',
      baselineRevision: 1,
      appliedRevision: 2,
      recordIds: [recordId],
      recordVersions: { [recordId]: 2 },
      status: 'watching',
      since: sinceIso,
      until: untilIso,
      createdAt: sinceIso,
      updatedAt: sinceIso,
    });

    const ontRes = await sweepOntologyObservations(UID, t0 + 15_000);
    expect(ontRes.rolledBack).toBe(0);
    expect(readOntologyMd(UID, 'personal')!.parsed.meta.version).toBe(2);

    const listSpy = vi.spyOn(skillEvo, 'listSkillEvolutionProposals').mockReturnValue([{
      schemaVersion: 1,
      id: 'sep-pre-promo-guard',
      skillId: 'ops-report',
      status: 'promoted',
      promotionMode: 'kstar',
      promotedVersion: 'v2',
      promotedAt: sinceIso,
      updatedAt: sinceIso,
      watchUntil: untilIso,
      regression: 'watching',
    } as never]);
    const rollbackSpy = vi.spyOn(skillEvo, 'rollbackSkillEvolutionForKstar').mockResolvedValue({
      rolledBack: true,
      version: 'v3',
    } as never);
    try {
      const skillRes = await sweepSkillObservations(UID, t0 + 15_000);
      expect(skillRes.rolledBack).toBe(0);
      expect(rollbackSpy).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
      rollbackSpy.mockRestore();
    }
  });

  it('auto-populates invokedSkills version via BotKstarHarness from skills version-store for sweepSkillObservations', async () => {
    const { writeSkillVersionEnvelope } = await import('../../../../src/main/features/skills/version-store');
    const { createBotKstarHarness } = await import('../../../../src/main/features/kstar/bot-kstar-harness');
    const { updateBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    const skillEvo = await import('../../../../src/main/features/skill_evolution/service');
    const { sweepSkillObservations } = await import('../../../../src/main/features/kstar/evolution-skill-observation');

    const nowMs = Date.now();
    const promotedAt = new Date(nowMs - 3_600_000).toISOString();
    const watchUntil = new Date(nowMs + 6 * 24 * 3_600_000).toISOString();

    await writeSkillVersionEnvelope(UID, 'auto-ver-skill', {
      schemaVersion: 1,
      ownerId: UID,
      skillId: 'auto-ver-skill',
      currentRevisionId: 'rev-2',
      records: [{
        revisionId: 'rev-2',
        version: 'v2',
        createdAt: promotedAt,
        source: 'kstar',
      } as never],
    });

    for (let i = 0; i < 4; i += 1) {
      const envId = `env-harness-ver-${i}`;
      const harness = createBotKstarHarness({
        userId: UID,
        envelopeId: envId,
        cogseedTaskId: envId,
        rootRunId: `run-harness-ver-${i}`,
        turnId: `turn-harness-ver-${i}`,
        botId: 'bot-ops',
        engineTrack: 'cogseed-native',
        triggerKind: 'routine',
        learningPolicy: 'allowed',
        goalText: `自动解析技能版本 ${i}`,
      });
      await harness.beforeTurn();
      harness.afterTool({
        id: `tc-${i}`,
        name: 'run_skill',
        status: 'ok',
        skillId: 'auto-ver-skill',
      });
      const closed = await harness.afterTurn({
        finalStatus: 'completed',
        skipAsyncReview: true,
      });
      expect(closed?.envelope.turnIds).toEqual([`turn-harness-ver-${i}`]);
      expect(closed?.envelope.knowledge.invokedSkills[0]).toMatchObject({
        skillId: 'auto-ver-skill',
        version: 'v2',
        revisionId: 'rev-2',
      });
      await updateBotKstarEnvelope(UID, envId, (cur) => ({
        ...cur,
        userConfirmation: { status: 'missed', decidedAt: new Date(nowMs + 1_000).toISOString() },
      }));
    }

    const listSpy = vi.spyOn(skillEvo, 'listSkillEvolutionProposals').mockReturnValue([{
      schemaVersion: 1,
      id: 'sep-auto-ver-1',
      skillId: 'auto-ver-skill',
      status: 'promoted',
      promotionMode: 'kstar',
      promotedVersion: 'v2',
      promotedAt,
      updatedAt: promotedAt,
      watchUntil,
      regression: 'watching',
    } as never]);
    const rollbackSpy = vi.spyOn(skillEvo, 'rollbackSkillEvolutionForKstar').mockResolvedValue({
      rolledBack: true,
      version: 'v3',
    } as never);
    try {
      const res = await sweepSkillObservations(UID, nowMs + 2_000);
      expect(res.rolledBack).toBe(1);
      expect(rollbackSpy).toHaveBeenCalledWith(UID, 'auto-ver-skill', 'sep-auto-ver-1', 'observation regression');
    } finally {
      listSpy.mockRestore();
      rollbackSpy.mockRestore();
    }
  });

  it('evaluates single-rail BotTaskKstarEnvelope degradation cleanly without legacy episode baseline contamination', async () => {
    const { createOntologyMd, mutateOntologyMd, readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { safeMdReadRefId, mdRecordFingerprintIn } = await import('../../../../src/main/features/cognition/ontology-md/ref-id');
    const { openOrGetBotKstarEnvelope, updateBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    const { saveOntologyObservation, sweepOntologyObservations } = await import('../../../../src/main/features/kstar/evolution-ontology-observation');

    await createOntologyMd(UID, {
      id: 'personal',
      title: '个人通用',
      scope: 'personal',
      access: 'task',
      markdown: '---\nid: personal\ntitle: 个人通用\nscope: personal\naccess: task\nstatus: active\nversion: 1\n---\n\n## 规则\n### 基础规则\n内容。\n',
    });
    const v2 = await mutateOntologyMd(UID, 'personal', {
      kind: 'upsertRule',
      title: '观察规则X',
      body: '版本2退化内容。',
    }, { expectedVersion: 1, actor: 'system', summary: 'v2', sourceRef: 'ksr-baseline-iso' });
    const rule = v2.parsed.rules.find((r) => r.title === '观察规则X')!;
    const recordId = safeMdReadRefId('rule', 'personal', rule.title, rule.anchorId);
    const v2Fp = mdRecordFingerprintIn(v2.parsed, recordId)!;

    const t0 = Date.now();
    const sinceIso = new Date(t0 - 3_600_000).toISOString();
    const untilIso = new Date(t0 + 6 * 24 * 3_600_000).toISOString();
    await saveOntologyObservation(UID, {
      schemaVersion: 1,
      ownerId: UID,
      id: 'obs-baseline-iso',
      ontologyId: 'personal',
      sourceRef: 'ksr-baseline-iso',
      baselineRevision: 1,
      appliedRevision: 2,
      recordIds: [recordId],
      recordVersions: { [recordId]: 2 },
      recordFingerprints: { [recordId]: v2Fp },
      status: 'watching',
      since: sinceIso,
      until: untilIso,
      createdAt: sinceIso,
      updatedAt: sinceIso,
    });

    const decidedIso = new Date(t0 + 1_000).toISOString();
    for (let i = 0; i < 4; i += 1) {
      const taskId = `task-single-iso-${i}`;
      await openOrGetBotKstarEnvelope(UID, {
        id: taskId,
        cogseedTaskId: taskId,
        rootRunId: `run-root-iso-${i}`,
        turnId: `turn-single-iso-${i}`,
        botId: 'bot-ops',
        engineTrack: 'group-chat',
        triggerKind: 'interactive',
        learningPolicy: 'allowed',
        title: `单轨观察任务 ${i}`,
        goalText: `单轨观察任务 ${i}`,
        knowledge: { ontologyDocIds: ['personal'], l1RuleIds: [recordId] },
      });
      await updateBotKstarEnvelope(UID, taskId, (cur) => ({
        ...cur,
        phase: 'closed',
        closedAt: decidedIso,
        userConfirmation: { status: 'missed', decidedAt: decidedIso },
        review: { status: 'completed', outcome: 'worse_than_expected', updatedAt: decidedIso },
      }));
    }

    const res = await sweepOntologyObservations(UID, t0 + 5_000);
    expect(res.rolledBack).toBe(1);
    expect(readOntologyMd(UID, 'personal')!.parsed.meta.version).toBe(3);
  });
});
