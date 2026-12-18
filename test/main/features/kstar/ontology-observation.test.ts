import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const uid = 'ontology-observation-owner';
let root: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-ontology-observation-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  (await import('../../../../src/main/features/users')).activateUser(uid);
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

async function setupMdEvolution(options: {
  since?: string;
  until?: string;
  commandId?: string;
  actor?: 'system' | 'user';
  sourceRef?: string;
} = {}) {
  const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
  const { safeMdReadRefId, mdRecordFingerprintIn } = await import('../../../../src/main/features/cognition/ontology-md/ref-id');
  const { formatMdEvolutionCommandId } = await import('../../../../src/main/features/kstar/evolution-ontology-md');
  const { replaceEvolutionCard } = await import('../../../../src/main/features/kstar/evolution-card');

  await createOntologyMd(uid, { id: 'personal', title: '观察本体', scope: 'personal', access: 'task' });
  const v2 = await mutateOntologyMd(
    uid,
    'personal',
    {
      kind: 'upsertRule',
      title: '观察期规则',
      condition: '生成交付前',
      body: '交付前必须执行校验。',
    },
    {
      actor: options.actor ?? 'system',
      sourceRef: options.sourceRef ?? 'ksr-origin',
    },
  );
  const rule = v2.parsed.rules.find((r) => r.title === '观察期规则')!;
  const recordId = safeMdReadRefId('rule', 'personal', rule.title, rule.anchorId);
  const fingerprint = mdRecordFingerprintIn(v2.parsed, recordId)!;
  const since = options.since || '2026-11-12T00:00:00.000Z';
  const until = options.until || '2026-11-19T00:00:00.000Z';
  const commandId = options.commandId || formatMdEvolutionCommandId('kec-obs-1', 'personal', 1);

  const card = await replaceEvolutionCard(uid, {
    schemaVersion: 1,
    ownerId: uid,
    id: 'kec-obs-1',
    taskId: 'ktask-obs-origin',
    requirementId: 'kreq-obs-origin',
    conversationId: 'gconv-obs-origin',
    fingerprint: 'fp-obs-1',
    status: 'applied',
    riskClass: 'content',
    approvalMode: 'manual',
    reviewIds: ['ksr-origin'],
    evidence: { episodeIds: ['kse-origin'] },
    attempts: [],
    targets: [{
      kind: 'ontology',
      candidateId: 'csp-obs-1',
      commandId,
      baselineRevision: 1,
      appliedRevision: 2,
      recordIds: [recordId],
      box: 'content',
      autoApply: false,
      status: 'applied',
      observation: {
        status: 'watching',
        since,
        until,
        commandId,
        recordIds: [recordId],
        recordVersions: { [recordId]: 2 },
        recordFingerprints: { [recordId]: fingerprint },
        baselineRevision: 1,
        appliedRevision: 2,
      },
    }],
    createdAt: since,
    updatedAt: since,
  });

  return { card, recordId, fingerprint, since, until };
}

async function seedConfirmedUsage(
  suffix: string,
  recordId: string,
  recordVersion: number,
  outcome: 'worse_than_expected' | 'met_expected' | 'better_than_expected',
  createdAt = '2026-11-13T00:00:00.000Z',
) {
  const { writeKstarEpisode } = await import('../../../../src/main/features/kstar/episode-store');
  const { createInitialKstarReview, saveKstarReviewRecord } = await import('../../../../src/main/features/kstar/review-service');
  const { recordOntologyQueryReadReceipt } = await import('../../../../src/main/features/cognition/ontology-shared/query-receipt');
  const { finalizeOntologyUsageCitations } = await import('../../../../src/main/features/cognition/ontology-shared/usage-receipt');
  const { mdCitationMarker } = await import('../../../../src/main/features/cognition/ontology-md/ref-id');

  const taskRunId = `run-obs-${suffix}`;
  const episodeId = `kse-obs-${suffix}`;
  const episode = await writeKstarEpisode(uid, {
    schemaVersion: 1,
    ownerId: uid,
    id: episodeId,
    sessionId: `gconv-obs-${suffix}`,
    taskId: taskRunId,
    taskRunId,
    requirementId: `kreq-obs-${suffix}`,
    k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] },
    s: {},
    t: { userGoal: 'Use observed rule', constraints: [] },
    a: { toolCalls: [], agentActions: [] },
    r: { status: 'completed', producedFiles: [] },
    evidenceRefs: [],
    createdAt,
    updatedAt: createdAt,
  });
  await saveKstarReviewRecord(uid, {
    ...createInitialKstarReview(episode),
    outcome,
    attribution: outcome === 'worse_than_expected' ? 'rule_gap' : 'unclear',
    inferenceMethod: 'deterministic',
    confidence: 0.9,
    reviewState: 'confirmed',
    reviewStatus: 'confirmed',
    createdAt,
    updatedAt: createdAt,
  });

  await recordOntologyQueryReadReceipt(uid, taskRunId, [{
    kind: 'rule',
    moduleId: 'personal',
    recordId,
    recordVersion,
    sourceKind: 'user',
  }]);
  await finalizeOntologyUsageCitations(uid, {
    taskRunId,
    messageId: `msg-obs-${suffix}`,
    finalText: `参考 ${mdCitationMarker('personal', recordId, recordVersion)}`,
  });
}

describe('ontology observation rollback', () => {
  it('rolls back a system-applied ONTOLOGY.md evolution non-destructively after two worse confirmed uses with none better', async () => {
    const { card, recordId } = await setupMdEvolution();
    await seedConfirmedUsage('w1', recordId, 2, 'worse_than_expected');
    await seedConfirmedUsage('w2', recordId, 2, 'worse_than_expected');

    const { sweepOntologyObservations } = await import('../../../../src/main/features/kstar/evolution-ontology-observation');
    const summary = await sweepOntologyObservations(uid, Date.parse('2026-11-14T00:00:00.000Z'));
    expect(summary).toEqual({ rolledBack: 1, healthy: 0, blocked: 0 });

    const { readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const doc = readOntologyMd(uid, 'personal')!;
    expect(doc.parsed.meta.version).toBe(3);
    expect(doc.parsed.rules.some((r) => r.title === '观察期规则')).toBe(false);

    const { readEvolutionCard } = await import('../../../../src/main/features/kstar/evolution-card');
    const updatedCard = (await readEvolutionCard(uid, card.id))!;
    expect(updatedCard.targets[0]).toMatchObject({
      kind: 'ontology',
      status: 'rolled_back',
      observation: { status: 'rolled_back' },
    });
  });

  it('retains fingerprint-pinned observation across later unrelated ONTOLOGY.md edits when closing healthy', async () => {
    const { card, recordId } = await setupMdEvolution();
    const { mutateOntologyMd, readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '无关规则',
      body: '记录变更日志。',
    });
    expect(readOntologyMd(uid, 'personal')!.parsed.meta.version).toBe(3);

    // Usage receipts recorded at v3 still match v2's pinned recordFingerprint for this rule.
    await seedConfirmedUsage('p1', recordId, 3, 'met_expected');
    await seedConfirmedUsage('p2', recordId, 3, 'better_than_expected');
    await seedConfirmedUsage('p3', recordId, 3, 'met_expected');

    const { sweepOntologyObservations } = await import('../../../../src/main/features/kstar/evolution-ontology-observation');
    const summary = await sweepOntologyObservations(uid, Date.parse('2026-11-14T00:00:00.000Z'));
    expect(summary).toEqual({ rolledBack: 0, healthy: 1, blocked: 0 });

    const { readEvolutionCard } = await import('../../../../src/main/features/kstar/evolution-card');
    expect((await readEvolutionCard(uid, card.id))!.targets[0]).toMatchObject({
      kind: 'ontology',
      status: 'applied',
      observation: { status: 'healthy' },
    });
  });

  it('blocks rollback with baseline_changed when a later edit advanced ONTOLOGY.md or commit was user-authored', async () => {
    const { card, recordId } = await setupMdEvolution();
    const { mutateOntologyMd, readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '无关规则',
      body: '记录变更日志。',
    });
    expect(readOntologyMd(uid, 'personal')!.parsed.meta.version).toBe(3);

    // Fingerprint matches v3 receipts so rollback triggers, and the baseline guard blocks overwriting v3.
    await seedConfirmedUsage('b-late-1', recordId, 3, 'worse_than_expected');
    await seedConfirmedUsage('b-late-2', recordId, 3, 'worse_than_expected');

    const { sweepOntologyObservations } = await import('../../../../src/main/features/kstar/evolution-ontology-observation');
    const summary = await sweepOntologyObservations(uid, Date.parse('2026-11-14T00:00:00.000Z'));
    expect(summary).toEqual({ rolledBack: 0, healthy: 0, blocked: 1 });
    expect(readOntologyMd(uid, 'personal')!.parsed.meta.version).toBe(3);

    const { readEvolutionCard } = await import('../../../../src/main/features/kstar/evolution-card');
    expect((await readEvolutionCard(uid, card.id))!.targets[0]).toMatchObject({
      kind: 'ontology',
      status: 'failed',
      failureCode: 'rollback_blocked:baseline_changed',
      observation: { status: 'rollback_blocked', failureCode: 'baseline_changed' },
    });
  });

  it('blocks rollback cleanly when snapshot is missing or commandId is a retired legacy command', async () => {
    const { card, recordId } = await setupMdEvolution({ commandId: 'legacy-cmd-id' });
    await seedConfirmedUsage('b1', recordId, 2, 'worse_than_expected');
    await seedConfirmedUsage('b2', recordId, 2, 'worse_than_expected');

    const { sweepOntologyObservations } = await import('../../../../src/main/features/kstar/evolution-ontology-observation');
    const summary = await sweepOntologyObservations(uid, Date.parse('2026-11-14T00:00:00.000Z'));
    expect(summary).toEqual({ rolledBack: 0, healthy: 0, blocked: 1 });

    const { readEvolutionCard } = await import('../../../../src/main/features/kstar/evolution-card');
    const updatedCard = (await readEvolutionCard(uid, card.id))!;
    expect(updatedCard.targets[0]).toMatchObject({
      kind: 'ontology',
      status: 'failed',
      failureCode: 'rollback_blocked:legacy_ontology_retired',
      observation: { status: 'rollback_blocked', failureCode: 'legacy_ontology_retired' },
    });
  });

  it('closes observation as healthy after 3 clean confirmed uses', async () => {
    const { card, recordId } = await setupMdEvolution();
    await seedConfirmedUsage('h1', recordId, 2, 'met_expected');
    await seedConfirmedUsage('h2', recordId, 2, 'better_than_expected');
    await seedConfirmedUsage('h3', recordId, 2, 'met_expected');

    const { sweepOntologyObservations } = await import('../../../../src/main/features/kstar/evolution-ontology-observation');
    const early = await sweepOntologyObservations(uid, Date.parse('2026-11-14T00:00:00.000Z'));
    expect(early).toEqual({ rolledBack: 0, healthy: 1, blocked: 0 });

    const { readEvolutionCard } = await import('../../../../src/main/features/kstar/evolution-card');
    expect((await readEvolutionCard(uid, card.id))!.targets[0]).toMatchObject({
      kind: 'ontology',
      status: 'applied',
      observation: { status: 'healthy' },
    });
  });

  it('closes observation as healthy after the 7-day window elapses', async () => {
    const { card } = await setupMdEvolution({ since: '2026-11-01T00:00:00.000Z', until: '2026-11-08T00:00:00.000Z' });
    const { sweepOntologyObservations } = await import('../../../../src/main/features/kstar/evolution-ontology-observation');
    const expired = await sweepOntologyObservations(uid, Date.parse('2026-11-09T00:00:00.000Z'));
    expect(expired).toEqual({ rolledBack: 0, healthy: 1, blocked: 0 });

    const { readEvolutionCard } = await import('../../../../src/main/features/kstar/evolution-card');
    expect((await readEvolutionCard(uid, card.id))!.targets[0]).toMatchObject({
      kind: 'ontology',
      status: 'applied',
      observation: { status: 'healthy' },
    });
  });

  it('rolls back only on two worse confirmed outcomes with none better', async () => {
    const { shouldRollbackObservation } = await import('../../../../src/main/features/kstar/evolution-ontology-observation');
    expect(shouldRollbackObservation({ worse: 2, better: 0 })).toBe(true);
    expect(shouldRollbackObservation({ worse: 1, better: 0 })).toBe(false);
    expect(shouldRollbackObservation({ worse: 2, better: 1 })).toBe(false);
  });

  it('closes an observation early only after enough clean uses', async () => {
    const { shouldCloseObservationHealthy } = await import('../../../../src/main/features/kstar/evolution-ontology-observation');
    expect(shouldCloseObservationHealthy({ worse: 0, uses: 3 })).toBe(true);
    expect(shouldCloseObservationHealthy({ worse: 0, uses: 2 })).toBe(false);
    expect(shouldCloseObservationHealthy({ worse: 1, uses: 5 })).toBe(false);
  });
});
