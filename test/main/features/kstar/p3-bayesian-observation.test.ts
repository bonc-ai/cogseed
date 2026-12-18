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
    const { formatMdEvolutionCommandId } = await import('../../../../src/main/features/kstar/evolution-ontology-md');
    const { replaceEvolutionCard, readEvolutionCard } = await import('../../../../src/main/features/kstar/evolution-card');
    const { writeKstarEpisode } = await import('../../../../src/main/features/kstar/episode-store');
    const { createInitialKstarReview, saveKstarReviewRecord } = await import('../../../../src/main/features/kstar/review-service');
    const { recordOntologyQueryReadReceipt } = await import('../../../../src/main/features/cognition/ontology-shared/query-receipt');
    const { finalizeOntologyUsageCitations } = await import('../../../../src/main/features/cognition/ontology-shared/usage-receipt');
    const { sweepOntologyObservations } = await import('../../../../src/main/features/kstar/evolution-ontology-observation');

    await createOntologyMd(UID, { id: 'personal', title: '观察期本体', scope: 'personal', access: 'task' });
    const v2 = await mutateOntologyMd(UID, 'personal', {
      kind: 'upsertRule',
      title: '自动演进观察规则',
      body: '观察期内持续跟踪结果。',
    }, { actor: 'system', sourceRef: 'ksr-origin' });
    const rule = v2.parsed.rules.find((r) => r.title === '自动演进观察规则')!;
    const recordId = safeMdReadRefId('rule', 'personal', rule.title, rule.anchorId);
    const fp = mdRecordFingerprintIn(v2.parsed, recordId)!;
    const commandId = formatMdEvolutionCommandId('kec-bayes-1', 'personal', 1);

    const nowMs = Date.now();
    const sinceIso = new Date(nowMs - 86_400_000).toISOString();
    const untilIso = new Date(nowMs + 6 * 86_400_000).toISOString();

    await replaceEvolutionCard(UID, {
      schemaVersion: 1,
      ownerId: UID,
      id: 'kec-bayes-1',
      taskId: 'ktask-origin',
      requirementId: 'kreq-origin',
      conversationId: 'gconv-origin',
      fingerprint: 'fp-bayes-1',
      status: 'applied',
      riskClass: 'content',
      approvalMode: 'auto',
      reviewIds: ['ksr-origin'],
      evidence: { episodeIds: ['kse-origin'] },
      attempts: [],
      targets: [{
        kind: 'ontology',
        candidateId: 'csp-bayes-1',
        commandId,
        appliedRevision: 2,
        status: 'applied',
        observation: {
          status: 'watching',
          since: sinceIso,
          until: untilIso,
          commandId,
          recordIds: [recordId],
          recordVersions: { [recordId]: 2 },
          recordFingerprints: { [recordId]: fp },
          baselineRevision: 1,
          appliedRevision: 2,
        },
      }],
      createdAt: sinceIso,
      updatedAt: sinceIso,
    });

    // Seed 1 better_than_expected + 4 worse_than_expected usage receipts after observation start
    const outcomes: Array<'better_than_expected' | 'worse_than_expected'> = [
      'better_than_expected',
      'worse_than_expected',
      'worse_than_expected',
      'worse_than_expected',
      'worse_than_expected',
    ];
    for (let i = 0; i < outcomes.length; i += 1) {
      const taskRunId = `run-bayes-${i}`;
      const epId = `kse-bayes-${i}`;
      const ts = new Date(nowMs - (outcomes.length - i) * 3_600_000).toISOString();
      const ep = await writeKstarEpisode(UID, {
        schemaVersion: 1,
        ownerId: UID,
        id: epId,
        sessionId: 'gconv-bayes',
        taskId: taskRunId,
        taskRunId,
        reuseTurnIds: [taskRunId],
        requirementId: `kreq-bayes-${i}`,
        projectionId: `proj-bayes-${i}`,
        k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] },
        s: {},
        t: { userGoal: `goal ${i}`, constraints: [] },
        a: { toolCalls: [], agentActions: [] },
        r: { status: 'completed', finalText: 'done', producedFiles: [] },
        evidenceRefs: [],
        createdAt: ts,
        updatedAt: ts,
      });
      await saveKstarReviewRecord(UID, {
        ...createInitialKstarReview(ep),
        outcome: outcomes[i],
        attribution: 'rule_gap',
        reason: outcomes[i] === 'worse_than_expected' ? '规则误导输出' : '本次表现较好',
        confidence: 0.9,
        reviewState: 'confirmed',
        reviewStatus: 'confirmed',
        evidenceRefs: [],
        createdAt: ts,
        updatedAt: ts,
      });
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

    // Wait: usage receipt timestamp uses new Date().toISOString(), so pass `now` > Date.now() + 1000,
    // and ensure `since` <= receipt createdAt? Wait: `since` is '2026-12-10T00:00:00.000Z' which is in the past relative to 2026-12-14/current system time!
    // Check current time: 2026-12-14 > 2026-12-10, so let's pass `now = Date.parse('2026-12-15T00:00:00.000Z')` and make `until` '2026-12-30T00:00:00.000Z' or check Date.now() vs until!
    // Better: pass `now = Date.now() + 10_000` and update `until` above? Wait: 2026-12-14 is today, so until='2026-12-17' is > Date.now()!

    // 1. Flag OFF: legacy `worse >= 2 && better === 0` blind spot keeps card watching!
    const offRes = await sweepOntologyObservations(UID, Date.now() + 1000, {
      p3Flags: { bayesianObservation: false },
    });
    expect(offRes.rolledBack).toBe(0);
    expect((await readEvolutionCard(UID, 'kec-bayes-1'))?.targets[0].observation?.status).toBe('watching');

    // 2. Flag ON: SPRT catches degradation despite better===1 and rolls back ONTOLOGY.md cleanly via immutable snapshot!
    const onRes = await sweepOntologyObservations(UID, Date.now() + 1000, {
      p3Flags: { bayesianObservation: true },
    });
    expect(onRes.rolledBack).toBe(1);
    const updatedCard = await readEvolutionCard(UID, 'kec-bayes-1');
    expect(updatedCard?.targets[0].status).toBe('rolled_back');
    expect(updatedCard?.targets[0].observation?.status).toBe('rolled_back');

    const rolledDoc = readOntologyMd(UID, 'personal')!;
    // Deterministic snapshot rollback creates v3 matching v1 (rule removed) while preserving history
    expect(rolledDoc.parsed.meta.version).toBe(3);
    expect(rolledDoc.parsed.rules.some((r) => r.title === '自动演进观察规则')).toBe(false);
    expect(rolledDoc.versions.some((v) => v.version === 2)).toBe(true);
  });
});
