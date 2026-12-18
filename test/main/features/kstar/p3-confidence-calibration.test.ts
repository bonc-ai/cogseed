import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const UID = 'user-p3-confidence';
let root: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-p3-conf-'));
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

function buildOverconfidentSamples(count: number) {
  return Array.from({ length: count }, (_, i) => {
    const rawConfidence = 0.25 + (i / Math.max(1, count - 1)) * 0.72;
    // Actual accuracy lags badly behind rawConfidence (overconfident model)
    const correct = rawConfidence >= 0.85 ? (i % 2 === 0) : rawConfidence >= 0.60 ? (i % 3 === 0) : false;
    return { rawConfidence, correct };
  });
}

describe('P3-4 Confidence Calibration (PAV + Temperature), ECE, Error Clustering, and Gate Boundaries', () => {
  it('enforces PAV isotonic monotonicity, temperature scaling, MIN_CALIBRATION_SAMPLES=30 cold-start fallback, ECE reduction, and error clustering', async () => {
    const {
      MIN_CALIBRATION_SAMPLES,
      fitIsotonicCalibrator,
      applyIsotonicCalibrator,
      fitTemperatureCalibrator,
      applyTemperatureCalibrator,
      calibrateConfidence,
      computeExpectedCalibrationError,
      clusterErrorPatterns,
    } = await import('../../../../src/main/features/kstar/confidence-calibration');

    expect(MIN_CALIBRATION_SAMPLES).toBe(30);

    // Cold-start fallback when sampleCount < 30
    const cold = calibrateConfidence(0.92, buildOverconfidentSamples(MIN_CALIBRATION_SAMPLES - 1));
    expect(cold.coldStartFallback).toBe(true);
    expect(cold.method).toBe('fallback');
    expect(cold.calibrated).toBe(0.92);

    // PAV isotonic regression guarantees monotonically non-decreasing probabilities & lowers ECE
    const samples = buildOverconfidentSamples(40);
    const iso = fitIsotonicCalibrator(samples);
    const grid = [0.2, 0.35, 0.5, 0.65, 0.8, 0.9, 0.96];
    const isoVals = grid.map((x) => applyIsotonicCalibrator(iso, x));
    for (let i = 1; i < isoVals.length; i += 1) {
      expect(isoVals[i]).toBeGreaterThanOrEqual(isoVals[i - 1]);
    }

    const rawEce = computeExpectedCalibrationError(
      samples.map((s) => ({ confidence: s.rawConfidence, correct: s.correct })),
    );
    const calEce = computeExpectedCalibrationError(
      samples.map((s) => ({ confidence: applyIsotonicCalibrator(iso, s.rawConfidence), correct: s.correct })),
    );
    expect(calEce.ece).toBeLessThan(rawEce.ece);

    // Temperature scaling calibrates overconfident probs downward (T > 1)
    const temp = fitTemperatureCalibrator(samples);
    expect(temp.temperature).toBeGreaterThan(1);
    const tempOut = applyTemperatureCalibrator(temp, 0.95);
    expect(tempOut).toBeLessThan(0.95);

    // Error pattern clustering groups recurring failures cleanly
    const clusters = clusterErrorPatterns([
      { id: 'e1', attribution: 'rule_gap', errorCode: 'MISSING_CITATIONS', reason: '未引用本体规则标记', lesson: '生成报告前核对规则标记' },
      { id: 'e2', attribution: 'rule_gap', errorCode: 'MISSING_CITATIONS', reason: '交付漏掉规则引用标记', lesson: '报告输出前校验规则引用标记' },
      { id: 'e3', attribution: 'skill_gap', errorCode: 'CSV_ENCODING', reason: '导出 CSV 编码乱码', lesson: '导出 CSV 使用 UTF-8 BOM' },
    ]);
    expect(clusters.length).toBe(2);
    const topCluster = clusters.find((c) => c.memberIds.includes('e1'));
    expect(topCluster?.memberIds).toEqual(['e1', 'e2']);
    expect(topCluster?.count).toBe(2);
  });

  it('downgrades low-confidence hard_evidence to manual in evaluateEvolutionAutoApplyGate, NEVER promotes model_self_eval, and leaves evaluateTaskAcceptance 100% deterministic (§3.1 ①/③)', async () => {
    const { evaluateEvolutionAutoApplyGate } = await import('../../../../src/main/features/kstar/evolution-evidence-gate');
    const { replaceEvolutionCard } = await import('../../../../src/main/features/kstar/evolution-card');
    const { evaluateTaskAcceptance } = await import('../../../../src/main/features/kstar/forecast-evaluator');

    // Seed prior hard_evidence card with the same recurrenceKey so distinctTaskCount >= 2
    const lesson = '发布前必须核验回归测试报告。';
    const baseEpisode: any = {
      schemaVersion: 1,
      ownerId: UID,
      id: 'kse-conf-2',
      sessionId: 'gconv-conf',
      taskId: 'ktask-conf-2',
      requirementId: 'kreq-conf-2',
      projectionId: 'proj-conf-2',
      k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] },
      s: {},
      t: { userGoal: '发布版本', constraints: [] },
      a: { toolCalls: [{ name: 'bash', status: 'error', error: 'test failed' }], agentActions: [] },
      r: { status: 'completed', finalText: 'done', producedFiles: [] },
      evidenceRefs: [],
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
    };
    const hardReview: any = {
      schemaVersion: 1,
      ownerId: UID,
      id: 'ksr-kse-conf-2',
      episodeId: 'kse-conf-2',
      outcome: 'worse_than_expected',
      attribution: 'rule_gap',
      inferenceMethod: 'user',
      reason: '缺少回归报告',
      lesson,
      confidence: 0.88,
      reviewState: 'confirmed',
      reviewStatus: 'confirmed',
      deltaR: -0.5,
      deltaA: 0,
      evidenceRefs: [],
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
    };

    const previewGate = await evaluateEvolutionAutoApplyGate(UID, {
      card: {
        schemaVersion: 1,
        ownerId: UID,
        id: 'kec-conf-1',
        taskId: 'ktask-conf-1',
        requirementId: 'kreq-conf-1',
        conversationId: 'gconv-conf',
        fingerprint: 'fp-1',
        status: 'applied',
        riskClass: 'content',
        approvalMode: 'auto',
        reviewIds: ['ksr-1'],
        evidence: { episodeIds: ['kse-1'] },
        attempts: [],
        targets: [],
        createdAt: '2026-12-13T00:00:00.000Z',
        updatedAt: '2026-12-13T00:00:00.000Z',
      },
      target: 'ontology',
      review: hardReview,
      episode: baseEpisode,
      requestedApprovalMode: 'auto',
    });

    await replaceEvolutionCard(UID, {
      schemaVersion: 1,
      ownerId: UID,
      id: 'kec-conf-prior',
      taskId: 'ktask-conf-prior',
      requirementId: 'kreq-conf-prior',
      conversationId: 'gconv-conf',
      fingerprint: 'fp-prior',
      status: 'applied',
      riskClass: 'content',
      approvalMode: 'auto',
      reviewIds: ['ksr-prior'],
      evidence: { episodeIds: ['kse-prior'] },
      attempts: [],
      targets: [],
      evidenceGate: {
        tier: 'hard_evidence',
        signals: ['user_correction'],
        recurrenceKey: previewGate.recurrenceKey,
        distinctTaskCount: 1,
        autoApplyAllowed: false,
        effectiveApprovalMode: 'manual',
        reason: 'below_frequency_threshold',
      },
      createdAt: '2026-12-13T00:00:00.000Z',
      updatedAt: '2026-12-13T00:00:00.000Z',
    });

    const card2 = {
      schemaVersion: 1 as const,
      ownerId: UID,
      id: 'kec-conf-2',
      taskId: 'ktask-conf-2',
      requirementId: 'kreq-conf-2',
      conversationId: 'gconv-conf',
      fingerprint: 'fp-2',
      status: 'evaluating' as const,
      riskClass: 'content' as const,
      approvalMode: 'auto' as const,
      reviewIds: ['ksr-kse-conf-2'],
      evidence: { episodeIds: ['kse-conf-2'] },
      attempts: [],
      targets: [],
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
    };

    // 1. Decision 3: background auto-evolution is retired, so even with calibration off hard_evidence routes to manual
    const gateOff = await evaluateEvolutionAutoApplyGate(UID, {
      card: card2,
      target: 'ontology',
      review: hardReview,
      episode: baseEpisode,
      requestedApprovalMode: 'auto',
      p3Flags: { confidenceCalibration: false },
    });
    expect(gateOff.autoApplyAllowed).toBe(false);
    expect(gateOff.effectiveApprovalMode).toBe('manual');
    expect(gateOff.gateReason).toBe('auto_evolution_retired_manual_only');

    // 2. Flag ON with overconfident history (raw 0.88 calibrates well below 0.70) -> computes calibration stats while remaining manual
    const overconfidentCalSamples = buildOverconfidentSamples(40).map((s) => ({
      rawConfidence: s.rawConfidence,
      correct: s.rawConfidence > 0.98, // calibrates 0.88 down near ~0.10
    }));
    const gateDowngraded = await evaluateEvolutionAutoApplyGate(UID, {
      card: card2,
      target: 'ontology',
      review: hardReview,
      episode: baseEpisode,
      requestedApprovalMode: 'auto',
      p3Flags: { confidenceCalibration: true },
      calibrationSamples: overconfidentCalSamples,
      minAutoApplyConfidence: 0.7,
    });
    expect(gateDowngraded.tier).toBe('hard_evidence');
    expect(gateDowngraded.autoApplyAllowed).toBe(false);
    expect(gateDowngraded.effectiveApprovalMode).toBe('manual');
    expect(gateDowngraded.gateReason).toBe('auto_evolution_retired_manual_only');
    expect(gateDowngraded.calibration?.coldStartFallback).toBe(false);
    expect(gateDowngraded.calibration?.calibrated).toBeLessThan(0.7);

    // 3. Flag ON with model_self_eval & 1.00 calibration samples NEVER promotes model_self_eval!
    const selfEvalReview = { ...hardReview, inferenceMethod: 'model', confidence: 1.0 };
    const selfEvalEpisode = { ...baseEpisode, a: { toolCalls: [], agentActions: [] } };
    const gateSelfEval = await evaluateEvolutionAutoApplyGate(UID, {
      card: card2,
      target: 'ontology',
      review: selfEvalReview,
      episode: selfEvalEpisode,
      requestedApprovalMode: 'auto',
      p3Flags: { confidenceCalibration: true },
      calibrationSamples: Array.from({ length: 40 }, () => ({ rawConfidence: 0.99, correct: true })),
    });
    expect(gateSelfEval.tier).toBe('model_self_eval');
    expect(gateSelfEval.autoApplyAllowed).toBe(false);
    expect(gateSelfEval.effectiveApprovalMode).toBe('manual');
    expect(gateSelfEval.gateReason).toBe('auto_evolution_retired_manual_only');

    // 4. §3.1 ③: evaluateTaskAcceptance stays 100% deterministic (ignores model signals/non-host criteria)
    const deterministicMiss = evaluateTaskAcceptance({
      criteriaSource: 'host',
      acceptance: [{ id: 'a1', selector: 'report.md', operator: 'exists', source: 'artifact', expected: { kind: 'exact', value: true } }],
      evidence: new Map([['report.md', { present: false, source: 'artifact', authoritative: true }]]),
      acceptanceSignals: { confidence: 1.0, passed: true },
      resultHat: { ok: true },
    });
    expect(deterministicMiss.accepted).toBe(false);
    expect(deterministicMiss.reasonCodes).toContain('acceptance_assertion_missed');
    expect(deterministicMiss.ignoredModelFields).toContain('acceptanceSignals');
  });
});
