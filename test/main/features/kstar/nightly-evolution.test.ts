import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { seedKstarFormation, UID } from '../../../helpers/kstar-formation-fixture';
import type { KstarEvolutionCardRecord } from '../../../../src/main/features/kstar/evolution-card';
import type { NightlyEvolutionOptions } from '../../../../src/main/features/kstar/nightly-evolution';
import type { NightlyExtractionResult } from '../../../../src/main/features/kstar/nightly-extraction';

type Evaluate = typeof import('../../../../src/main/features/kstar/evolution-evaluate').evaluateKstarEvolution;
type Extract = NonNullable<NightlyEvolutionOptions['runExtraction']>;

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../../../src/main/features/auth', () => ({ hasConfiguredModel: () => ({ configured: true }) }));
// Keep fingerprint/retry/recovery helpers real; only the evaluator's result boundary
// is mocked for orchestration tests. The boot scheduler and executor remain real.
const evaluatorMock = vi.hoisted(() => ({ run: vi.fn<Evaluate>() }));
vi.mock('../../../../src/main/features/kstar/evolution-evaluate', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/main/features/kstar/evolution-evaluate')>(),
  evaluateKstarEvolution: evaluatorMock.run,
  // Mock factories survive resetModules. Resolve the I/O helpers in the current
  // module generation so their path/cache owners follow this test's workspace.
  isEvolutionAwaitingReviewConfirmation: async (...args: Parameters<typeof import('../../../../src/main/features/kstar/evolution-evaluate').isEvolutionAwaitingReviewConfirmation>) =>
    (await vi.importActual<typeof import('../../../../src/main/features/kstar/evolution-evaluate')>('../../../../src/main/features/kstar/evolution-evaluate')).isEvolutionAwaitingReviewConfirmation(...args),
  reconcileEvolutionReceipts: async (...args: Parameters<typeof import('../../../../src/main/features/kstar/evolution-evaluate').reconcileEvolutionReceipts>) =>
    (await vi.importActual<typeof import('../../../../src/main/features/kstar/evolution-evaluate')>('../../../../src/main/features/kstar/evolution-evaluate')).reconcileEvolutionReceipts(...args),
}));
const extractionMock = vi.hoisted(() => ({ run: vi.fn<Extract>(), defaultRun: vi.fn(() => {
  throw new Error('DEFAULT EXTRACTION DISPATCH FORBIDDEN');
}) }));
vi.mock('../../../../src/main/features/kstar/nightly-extraction', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/main/features/kstar/nightly-extraction')>(),
  runNightlyExtractionStage: extractionMock.defaultRun,
}));
const provider = vi.hoisted(() => ({ build: vi.fn(() => { throw new Error('REAL MODEL DISPATCH FORBIDDEN'); }) }));
vi.mock('../../../../src/main/model/core-agent/runner', () => ({ buildRunner: provider.build }));
vi.mock('../../../../src/main/features/kb_embed', () => ({
  embedQuery: async (text: string) => {
    let h = 2166136261;
    for (let i = 0; i < text.length; i += 1) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
    return Array.from({ length: 512 }, (_, i) => Math.sin(h + i * 0.618) * 0.1);
  },
}));

let tmp: string;
let previous: string | undefined;
const model = vi.fn<NonNullable<NightlyEvolutionOptions['runModel']>>();
const authorizedOptions = (): NightlyEvolutionOptions => ({ runExtraction: extractionMock.run, runModel: model });

const emptyExtraction = (): NightlyExtractionResult => ({
  ran: true, items: [],
  counts: { conversations: 0, candidates: 0, inspected: 0, findings: 0, pendingBefore: 0, superseded: 0 },
  candidateIds: [], findingKeys: [],
});

async function evaluationResult(userId: string, requirementId: string,
  status: 'awaiting_confirmation' | 'no_change' = 'awaiting_confirmation', reasons = ['awaiting_confirmation']) {
  const cards = await import('../../../../src/main/features/kstar/evolution-card');
  const card = (await cards.readEvolutionCard(userId, cards.evolutionCardId(requirementId)))!;
  const targets: KstarEvolutionCardRecord['targets'] = status === 'awaiting_confirmation' ? [{
    kind: 'skill', mode: 'create', skillId: `skill-${requirementId}`, proposalId: `candidate-${requirementId}`,
    status: 'awaiting_confirmation',
  }] : [];
  return cards.replaceEvolutionCard(userId, { ...card, status, targets, evaluatedFingerprint: card.fingerprint,
    attempts: [...card.attempts, { attempt: card.attempts.length + 1, trigger: 'nightly_catchup',
      at: new Date().toISOString(), fingerprint: card.fingerprint!, reviewIds: [], episodeIds: [],
      outcome: status, reasons, targets }],
  });
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  extractionMock.run.mockReset().mockImplementation(async () => emptyExtraction());
  model.mockReset().mockResolvedValue('synthetic draft');
  evaluatorMock.run.mockReset().mockImplementation(async (userId, requirementId, options = {}) => {
    if (!options.runModel) throw new Error('test must explicitly inject model authorization');
    const { runEvolutionModel } = await import('../../../../src/main/features/kstar/evolution-evaluate');
    await runEvolutionModel(options.signal, () => options.runModel!({ systemPrompt: 'Synthetic evaluator', message: requirementId }));
    return evaluationResult(userId, requirementId);
  });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-nightly-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmp;
});

afterEach(async () => {
  await (await import('../../../../src/main/features/kstar/nightly-evolution')).stopKstarEvolution(UID);
  (await import('../../../../src/main/util/boot_init'))._resetForTests();
  const events = await import('../../../../src/main/features/recall/store-events');
  events.setCognitionChangeBroadcaster(null);
  events.resetCognitionChangeStateForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(tmp, { recursive: true, force: true });
  expect(provider.build).not.toHaveBeenCalled();
  expect(extractionMock.defaultRun).not.toHaveBeenCalled();
});

async function seedRequirement(cid: string, closedAt: string, { withEpisode = true } = {}) {
  const requirements = await import('../../../../src/main/features/kstar/requirement-store');
  const { createConversation } = await import('../../../../src/main/features/chats');
  const { conversationMessageFile } = await import('../../../../src/main/util/project-layout');
  const { appendJsonlAtomic } = await import('../../../../src/main/storage');
  const title = `Nightly ${cid}`;
  const source = { id: `msg-${cid}`, ts: closedAt, from: 'user', to: ['commander'], text: 'Complete the nightly task.' };
  await createConversation(UID, { conversationId: cid, title });
  const messages = conversationMessageFile(UID, cid);
  await appendJsonlAtomic(messages, source);
  const task = requirements.createKstarTaskRecord(UID, { conversationId: cid, title });
  const requirement = requirements.createKstarRequirementRecord(UID, {
    taskId: task.id, conversationId: cid, userMessageIds: [source.id],
    title: `Nightly requirement ${cid}`, goalText: source.text,
  });
  await requirements.replaceKstarTask(UID, {
    ...task, status: 'closed', requirementIds: [requirement.id], createdAt: closedAt, updatedAt: closedAt,
  });
  if (withEpisode) {
    const { writeKstarEpisode } = await import('../../../../src/main/features/kstar/episode-store');
    const { cognitionMessageSourceRef } = await import('../../../../src/main/features/recall/source-locator');
    const result = { id: `result-${cid}`, ts: closedAt, from: 'commander', to: ['user'], text: 'Delivered.', turn_end: true };
    await appendJsonlAtomic(messages, result);
    const episode = await writeKstarEpisode(UID, {
      schemaVersion: 1, ownerId: UID, id: `kse-${cid}`, sessionId: cid, taskId: task.id, requirementId: requirement.id,
      k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] }, s: {},
      t: { userGoal: source.text, constraints: [] }, a: { toolCalls: [], agentActions: [] },
      r: { status: 'completed', producedFiles: [], finalText: result.text },
      evidenceRefs: [cognitionMessageSourceRef(cid, source), cognitionMessageSourceRef(cid, result)],
      createdAt: closedAt, updatedAt: closedAt,
    });
    requirement.episodeIds.push(episode.id);
  }
  return requirements.replaceKstarRequirement(UID, {
    ...requirement, status: 'closed', closedAt, createdAt: closedAt, updatedAt: closedAt,
  });
}

describe('KSTAR nightly evolution chain', () => {
  it('drains durable settled backlog, skips evaluated cards, and writes reviewable drafts', async () => {
    const now = new Date().toISOString();
    const applied = await seedRequirement('gconv-nightly-applied', now);
    await seedRequirement('gconv-nightly-pending', now);
    await seedRequirement('gconv-nightly-old', '2026-01-01T00:00:00.000Z');

    const cards = await import('../../../../src/main/features/kstar/evolution-card');
    const card = await cards.notifyRequirementSettled(UID, applied.id, 'manual');
    await cards.replaceEvolutionCard(UID, { ...card!, status: 'applied', evaluatedFingerprint: card!.fingerprint, updatedAt: now });

    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    const episodes = await import('../../../../src/main/features/kstar/episode-store');
    await nightly.runNightlyEvolution(UID, 'nightly', authorizedOptions());

    const run = await episodes.readKstarJsonRecord(UID, 'evolution-nightly', 'last-run');
    expect(run).toMatchObject({ scanned: 3, evaluated: 2, awaiting: 2, skipped: 1, failed: 0, trigger: 'nightly', blocked: 0, declined: 0 });
    expect(evaluatorMock.run).toHaveBeenCalledTimes(2);
    const pendingCards = (await cards.listEvolutionCards(UID)).filter(row => row.requirementId !== applied.id);
    expect(pendingCards).toHaveLength(2);
    expect(pendingCards.every(row => row.status === 'awaiting_confirmation'
      && row.targets.every(target => target.status === 'awaiting_confirmation'))).toBe(true);
  });

  it('runs the cognition scan inside the same nightly/manual pass', async () => {
    const now = new Date().toISOString();
    await seedRequirement('gconv-nightly-scan', now);
    const scan = vi.fn(async () => ({ ok: true }));
    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    await nightly.runNightlyEvolution(UID, 'manual', { ...authorizedOptions(), runCognitionScan: scan });
    expect(scan).toHaveBeenCalledWith(expect.objectContaining({
      trigger: 'manual', signal: expect.any(AbortSignal),
    }));
    expect(extractionMock.run).toHaveBeenCalledWith(UID, expect.objectContaining({
      skipInspection: true,
    }));
  });

  it('reports the scan phase in the runtime while the scan stage runs', async () => {
    const now = new Date().toISOString();
    await seedRequirement('gconv-nightly-scanphase', now);
    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    let observed: unknown = null;
    const scan = vi.fn(async () => {
      observed = (await nightly.readNightlyStatus(UID)).runtime;
      return { ok: true };
    });
    await nightly.runNightlyEvolution(UID, 'manual', { ...authorizedOptions(), runCognitionScan: scan });
    expect(scan).toHaveBeenCalled();
    // 扫描阶段可能长达数分钟；此前 runtime 相位无人写，总控台会显示上一轮
    // 旧相位或「正在收尾」。扫描进行中必须报 scan 相位。
    expect(observed).toMatchObject({ running: true, phase: 'scan' });
  });

  it('skips legacy ontology card evaluation when the scan owns it', async () => {
    await seedKstarFormation();
    const scan = vi.fn(async () => ({ ok: true }));
    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    await nightly.runNightlyEvolution(UID, 'manual', { ...authorizedOptions(), runCognitionScan: scan });
    expect(scan).toHaveBeenCalled();
    expect(evaluatorMock.run).not.toHaveBeenCalled();
  });

  it('keeps legacy evaluation for a new-skill card even when the scan succeeded', async () => {
    const f = await seedKstarFormation();
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    await reviews.saveKstarReviewRecord(UID, {
      ...f.review,
      attribution: 'skill_gap',
      skillTarget: { mode: 'new', reason: '需要新技能。' },
    } as Parameters<typeof reviews.saveKstarReviewRecord>[1], f.episode.evidenceRefs);
    const scan = vi.fn(async () => ({ ok: true }));
    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    await nightly.runNightlyEvolution(UID, 'manual', { ...authorizedOptions(), runCognitionScan: scan });
    expect(evaluatorMock.run).toHaveBeenCalled();
  });

  it('merges conversation and inspection receipts into staged items and counts', async () => {
    const now = new Date().toISOString();
    await seedRequirement('gconv-nightly-extract', now);
    extractionMock.run.mockResolvedValueOnce({
      ran: true,
      reviewDay: '2026-11-12',
      items: [
        { stage: 'conversation', title: '会议讨论', outcome: 'awaiting_confirmation', reasons: [], at: now,
          conversationId: 'conv-a', captureId: 'capture-a', candidateIds: ['cand-a', 'cand-b'] },
        { stage: 'conversation', title: '日常闲聊', outcome: 'no_change', reasons: [], at: now,
          conversationId: 'conv-b', captureId: 'capture-b' },
        { stage: 'inspection', title: '两份规则重复', outcome: 'awaiting_confirmation', reasons: [], at: now,
          findingKey: 'duplicate:a+b', findingCategory: 'duplicate', assetIds: ['a', 'b'] },
      ],
      counts: { conversations: 2, candidates: 2, inspected: 5, findings: 1, pendingBefore: 3, superseded: 1 },
      candidateIds: ['cand-a', 'cand-b'],
      findingKeys: ['duplicate:a+b'],
    });

    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    const episodes = await import('../../../../src/main/features/kstar/episode-store');
    const summary = await nightly.runNightlyEvolution(UID, 'manual', authorizedOptions());

    const lastRun = await episodes.readKstarJsonRecord(UID, 'evolution-nightly', 'last-run');
    expect(lastRun).toMatchObject({
      scanned: 4, awaiting: 3, candidates: 3, conversations: 2, pending: 5,
      findings: 1, inspected: 5, pendingBefore: 3, superseded: 1,
      evaluated: 1, skipped: 0, failed: 0,
    });
    const receipt = await episodes.readKstarJsonRecord(UID, 'evolution-nightly', summary.runId);
    expect(receipt.items.map((item: { stage?: string }) => item.stage)).toEqual([
      'conversation', 'conversation', 'inspection', 'evolution',
    ]);
    expect(receipt.sweep).toMatchObject({ ran: true, reviewDay: '2026-11-12' });
  });

  it('persists live extraction progress and replaces it with final staged results', async () => {
    const now = new Date().toISOString();
    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    let entered!: () => void;
    let release!: () => void;
    const progressPublished = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const result: NightlyExtractionResult = {
      ...emptyExtraction(),
      items: [
        { stage: 'conversation', title: 'Reviewed conversation', outcome: 'awaiting_confirmation', reasons: [], at: now,
          conversationId: 'conv-progress', captureId: 'capture-progress', candidateIds: ['cand-progress'] },
        { stage: 'inspection', title: 'Finished inspection', outcome: 'no_change', reasons: [], at: now },
      ],
      candidateIds: ['cand-progress'],
      counts: { conversations: 1, candidates: 1, inspected: 2, findings: 0, pendingBefore: 3, superseded: 0 },
    };
    extractionMock.run.mockImplementationOnce(async (_userId, options) => {
      options.onProgress!({ phase: 'inspection', remainingTasks: 1, pendingBefore: 3,
        receipt: { runId: 'sweep-progress', captureIds: ['capture-progress'], candidateIds: ['cand-progress'], findingKeys: [],
          items: [{ captureId: 'capture-progress', conversationId: 'conv-progress', title: 'Reviewed conversation',
            status: 'completed', candidateIds: ['cand-progress'] }] },
        inspection: { coverage: { total: 2, evaluated: 1, remaining: 1 }, scanned: 1, findings: 0,
          duplicate: 0, outdated: 0, conflict: 0, skippedClaimed: 0 },
      });
      entered();
      await gate;
      return result;
    });
    const started = await nightly.startNightlyEvolution(UID, 'manual', authorizedOptions());
    await Promise.race([progressPublished, started.pass!.then(() => { throw new Error('extraction did not start'); })]);
    try {
      await vi.waitFor(async () => {
        const run = await nightly.readNightlyRun(UID, started.runId!);
        expect(run?.items).toMatchObject([
          { stage: 'conversation', outcome: 'awaiting_confirmation', captureId: 'capture-progress' },
        ]);
        expect((await nightly.readNightlyStatus(UID)).runtime).toMatchObject({
          running: true, runId: started.runId, phase: 'inspection', total: 2, done: 1,
        });
      });
      expect(extractionMock.run).toHaveBeenCalledWith(UID, expect.objectContaining({
        trigger: 'manual', signal: expect.any(AbortSignal), onProgress: expect.any(Function),
      }));
    } finally { release(); await started.pass; }
    const final = await nightly.readNightlyRun(UID, started.runId!);
    expect(final).toMatchObject({ status: 'completed', counts: {
      scanned: 2, conversations: 1, candidates: 1, inspected: 2, pending: 1, awaiting: 1,
    } });
    expect(final?.items).toHaveLength(2);
    expect(final?.items[1]).toMatchObject({ title: 'Finished inspection', outcome: 'no_change' });
    expect(evaluatorMock.run).not.toHaveBeenCalled();
  });

  it('draft quota and model configuration never authorize default extraction or evaluator fees', async () => {
    const f = await seedKstarFormation();
    const settings = await import('../../../../src/main/features/recall/capture-settings');
    await settings.updateRecallCaptureSettings(UID, { enabled: true, kstarDraftsEnabled: true, kstarDraftDailyLimit: 20 });
    // Exercise the real fee gate on persisted episode/review sources for this case.
    const actual = await vi.importActual<typeof import('../../../../src/main/features/kstar/evolution-evaluate')>(
      '../../../../src/main/features/kstar/evolution-evaluate');
    evaluatorMock.run.mockImplementationOnce(actual.evaluateKstarEvolution);
    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    const summary = await nightly.runNightlyEvolution(UID, 'manual');
    expect(summary).toMatchObject({ status: 'held', reason: 'background_model_allowance_missing',
      counts: { scanned: 1, evaluated: 0, blocked: 0, skipped: 1 } });
    expect(summary.lastRunAt).toBeUndefined();
    expect(summary.windowKey).toBeUndefined();
    expect(extractionMock.run).not.toHaveBeenCalled();
    expect(model).not.toHaveBeenCalled();
    expect((await (await import('../../../../src/main/features/kstar/evolution-card')).readEvolutionCard(UID, f.card.id))
      ?.evaluatedFingerprint).toBeUndefined();
    expect((await nightly.readNightlyStatus(UID)).window.state).toBe('paused');
  });

  it('keeps confirmation-only waiters durable without starving the actionable batch', async () => {
    // The second pass reads unapproved skill receipts through the active owner.
    vi.stubEnv('CORE_AGENT_AUTH_DIR', process.env.CORE_AGENT_AUTH_DIR);
    (await import('../../../../src/main/features/users')).activateUser(UID);
    const f = await seedKstarFormation();
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    await reviews.saveKstarReviewRecord(UID, { ...f.review, needsConfirmation: true,
      reviewState: 'needs_confirmation', reviewStatus: 'pending', updatedAt: new Date().toISOString() });
    expect(await reviews.readKstarReview(UID, f.episode.id)).toMatchObject({ needsConfirmation: true, reviewState: 'needs_confirmation' });
    const waitingCard = f.card;
    expect(await (await import('../../../../src/main/features/kstar/evolution-evaluate')).isEvolutionAwaitingReviewConfirmation(UID, waitingCard), JSON.stringify({ waitingCard, review: await reviews.readKstarReview(UID, f.episode.id) })).toBe(true);
    const ready = await seedRequirement('gconv-ready-after-waiter', new Date().toISOString());
    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    for (let pass = 0; pass < 2; pass += 1) {
      const summary = await nightly.runNightlyEvolution(UID, 'manual', { ...authorizedOptions(), limit: 1 });
      const receipt = await nightly.readNightlyRun(UID, summary.runId);
      expect(summary).toMatchObject({ status: 'completed', processed: pass === 0 ? 1 : 0 });
      expect(receipt?.items).toEqual(expect.arrayContaining([expect.objectContaining({
        requirementId: f.requirement.id, outcome: 'skipped', reasons: ['review_not_draftable'],
      })]));
      expect(summary.lastRunAt).toBeUndefined();
      expect(summary.windowKey).toBeUndefined();
    }
    expect(evaluatorMock.run).toHaveBeenCalledTimes(1);
    expect(evaluatorMock.run).toHaveBeenCalledWith(UID, ready.id, expect.any(Object));
    const cards = await import('../../../../src/main/features/kstar/evolution-card');
    expect((await cards.readEvolutionCard(UID, f.card.id))?.attempts).toEqual([]);
  });

  it.each(['not_run', 'missing_reason', 'throw'] as const)('holds an unsuccessful explicit extraction adapter (%s)', async mode => {
    const now = new Date().toISOString();
    const partial: NightlyExtractionResult = { ...emptyExtraction(), ran: false,
      ...(mode === 'not_run' ? { reason: 'extraction_budget_held' } : {}),
      items: [{ stage: 'conversation', conversationId: 'partial-conversation', captureId: 'partial-capture',
        title: 'Partial draft', outcome: 'awaiting_confirmation', reasons: [], at: now, candidateIds: ['partial-candidate'] }],
      counts: { ...emptyExtraction().counts, conversations: 1, candidates: 1 },
    };
    extractionMock.run.mockImplementationOnce(async (_userId, options) => {
      if (mode !== 'throw') return partial;
      options.onProgress!({ phase: 'inspection', remainingTasks: 1,
        receipt: { runId: 'partial-sweep', captureIds: ['partial-capture'], candidateIds: ['partial-candidate'], findingKeys: [],
          items: [{ conversationId: 'partial-conversation', captureId: 'partial-capture',
            title: 'Partial draft', status: 'completed', candidateIds: ['partial-candidate'] }] },
      });
      throw new Error('synthetic adapter failure');
    });
    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    const summary = await nightly.runNightlyEvolution(UID, 'manual', authorizedOptions());
    const reason = mode === 'throw' ? 'extraction_failed' : mode === 'missing_reason' ? 'extraction_not_run' : 'extraction_budget_held';
    expect(summary).toMatchObject({ status: 'held', reason });
    expect(summary.windowKey).toBeUndefined();
    expect(summary.lastRunAt).toBeUndefined();
    const receipt = await nightly.readNightlyRun(UID, summary.runId);
    expect(receipt).toMatchObject({ status: 'held', reason, sweep: { ran: false },
      counts: { scanned: 1, conversations: 1, candidates: 1, awaiting: 1, pending: 1 },
      items: [{ conversationId: 'partial-conversation', candidateIds: ['partial-candidate'] }],
    });
    expect((await nightly.readNightlyStatus(UID)).window.state).toBe('paused');
  });

  it('stops retrying a blocked card after the attempt ceiling and reports it', async () => {
    const now = new Date().toISOString();
    const requirement = await seedRequirement('gconv-nightly-blocked', now);
    const cards = await import('../../../../src/main/features/kstar/evolution-card');
    const card = await cards.notifyRequirementSettled(UID, requirement.id, 'manual');
    const attempts = [1, 2, 3].map((attempt) => ({
      attempt, trigger: 'nightly_catchup' as const, at: now, fingerprint: card!.fingerprint || '',
      reviewIds: [], episodeIds: [], outcome: 'blocked' as const,
      reasons: ['invalid_ontology_proposal'], targets: [],
    }));
    await cards.replaceEvolutionCard(UID, { ...card!, status: 'blocked', attempts, updatedAt: now });

    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    const runEvaluate = evaluatorMock.run;
    runEvaluate.mockClear();
    const episodes = await import('../../../../src/main/features/kstar/episode-store');
    await nightly.runNightlyEvolution(UID, 'nightly', authorizedOptions());

    const run = await episodes.readKstarJsonRecord(UID, 'evolution-nightly', 'last-run');
    expect(run).toMatchObject({ scanned: 1, evaluated: 0, skipped: 1, blocked: 1, declined: 0 });
    expect(runEvaluate).not.toHaveBeenCalled();
    expect(run.status).toBe('held');
    expect(run.lastRunAt).toBeUndefined();
    expect(run.windowKey).toBeUndefined();
  });

  it('records declined model outcomes separately from skipped cards', async () => {
    const now = new Date().toISOString();
    await seedRequirement('gconv-nightly-declined', now);
    evaluatorMock.run.mockImplementationOnce((userId, requirementId) =>
      evaluationResult(userId, requirementId, 'no_change', ['model_declined']));

    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    const episodes = await import('../../../../src/main/features/kstar/episode-store');
    await nightly.runNightlyEvolution(UID, 'nightly', authorizedOptions());
    const run = await episodes.readKstarJsonRecord(UID, 'evolution-nightly', 'last-run');
    expect(run).toMatchObject({ scanned: 1, evaluated: 0, skipped: 1, blocked: 0, declined: 1 });
  });

  it('labels a manual run and cancels the running evaluator before the next requirement', async () => {
    const now = new Date().toISOString();
    await seedRequirement('gconv-nightly-stop-1', now);
    await seedRequirement('gconv-nightly-stop-2', now);

    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    model.mockImplementationOnce(async () => { entered(); return new Promise<string>(() => {}); });
    const runPromise = nightly.runNightlyEvolution(UID, 'manual', authorizedOptions());
    await Promise.race([started, runPromise.then(() => { throw new Error('evaluator did not start'); })]);
    const runId = nightly.activeNightlyRunId(UID);
    expect((await nightly.readNightlyStatus(UID)).runtime).toMatchObject({ running: true, runId, total: 2, done: 0 });
    expect(nightly.stopKstarNightlyEvolution(UID)).toBe(true);
    const summary = await runPromise;
    const run = await nightly.readNightlyRun(UID, summary.runId);
    expect(run).toMatchObject({ trigger: 'manual', status: 'cancelled', aborted: true,
      counts: { scanned: 1, evaluated: 0, failed: 1 }, items: [{ outcome: 'failed', reasons: ['cancelled'] }] });
    expect(run?.lastRunAt).toBeUndefined();
    expect(run?.windowKey).toBeUndefined();
    expect(evaluatorMock.run).toHaveBeenCalledTimes(1);
    expect(model).toHaveBeenCalledTimes(1);
    expect((await nightly.readNightlyStatus(UID)).runtime.running).toBe(false);
  });

  it('writes a live runtime and a per-item receipt that the console can read', async () => {
    const now = new Date().toISOString();
    await seedRequirement('gconv-nightly-receipt', now);
    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    const episodes = await import('../../../../src/main/features/kstar/episode-store');
    const summary = await nightly.runNightlyEvolution(UID, 'manual', authorizedOptions());
    const runtime = await episodes.readKstarJsonRecord(UID, 'evolution-nightly', 'runtime');
    expect(runtime).toMatchObject({ running: false, done: 1, total: 1 });
    const receipt = await episodes.readKstarJsonRecord(UID, 'evolution-nightly', summary.runId);
    expect(receipt.items).toHaveLength(1);
    expect(receipt.items[0]).toMatchObject({ outcome: 'awaiting_confirmation',
      targets: [{ kind: 'skill', status: 'awaiting_confirmation', proposalId: expect.any(String), candidateId: expect.any(String) }] });
    expect(receipt).toMatchObject({ status: 'completed', processed: 1 });
    expect(receipt.lastRunAt).toBeUndefined();
    expect(receipt.windowKey).toBeUndefined();
    const status = await nightly.readNightlyStatus(UID);
    expect(status.lastRun?.items).toHaveLength(1);
    expect(status.recentRuns.length).toBeGreaterThan(0);
    expect(status.window.state).toBe('completed');
  });

  it('rejects a second concurrent run (single flight)', async () => {
    const now = new Date().toISOString();
    await seedRequirement('gconv-nightly-single', now);
    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    let entered!: () => void;
    let release!: () => void;
    const enteredModel = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    model.mockImplementationOnce(async () => { entered(); await gate; return 'synthetic draft'; });
    const first = await nightly.startNightlyEvolution(UID, 'manual', authorizedOptions());
    expect(first.accepted).toBe(true);
    await Promise.race([enteredModel, first.pass!.then(() => { throw new Error('evaluator did not start'); })]);
    try {
      const second = await nightly.startNightlyEvolution(UID, 'manual', authorizedOptions());
      expect(second.accepted).toBe(false);
      expect(second.reason).toBe('already_running');
      expect(second.runId).toBe(first.runId);
      expect(evaluatorMock.run).toHaveBeenCalledTimes(1);
    } finally { release(); await first.pass; }
  });

  it('recovers an interrupted run left by a restart', async () => {
    const now = new Date().toISOString();
    await seedRequirement('gconv-nightly-interrupt', now);
    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    const episodes = await import('../../../../src/main/features/kstar/episode-store');
    const runId = 'run-interrupted-test';
    await episodes.replaceKstarJsonRecord(UID, 'evolution-nightly', {
      schemaVersion: 1, ownerId: UID, id: runId, runId, trigger: 'nightly', windowKey: 'k', startedAt: now,
      items: [], counts: { scanned: 0, evaluated: 0, awaiting: 0, skipped: 0, blocked: 0, failed: 0, declined: 0 },
    });
    await episodes.replaceKstarJsonRecord(UID, 'evolution-nightly', {
      schemaVersion: 1, ownerId: UID, id: 'runtime', running: true, runId, trigger: 'nightly',
      startedAt: now, total: 1, done: 0, stopRequested: false, updatedAt: now,
    });
    const recovered = await nightly.recoverInterruptedNightlyRun(UID);
    expect(recovered).toBe(true);
    const receipt = await episodes.readKstarJsonRecord(UID, 'evolution-nightly', runId);
    expect(receipt).toMatchObject({ interrupted: true, status: 'failed' });
    expect(receipt.windowKey).toBeUndefined();
    expect(receipt.lastRunAt).toBeUndefined();
    const runtime = await episodes.readKstarJsonRecord(UID, 'evolution-nightly', 'runtime');
    expect(runtime.running).toBe(false);
  });

  it('recomputes interrupted-run counts from staged items instead of the partial sweep', async () => {
    const now = new Date().toISOString();
    const runId = 'run-interrupted-counts';
    const episodes = await import('../../../../src/main/features/kstar/episode-store');
    await episodes.replaceKstarJsonRecord(UID, 'evolution-nightly', {
      schemaVersion: 1, ownerId: UID, id: runId, runId, trigger: 'manual', windowKey: 'k', startedAt: now,
      items: [
        { stage: 'conversation', conversationId: 'c1', title: '会话一', outcome: 'skipped', reasons: ['candidate_unparsable'], targets: [], at: now },
        { stage: 'conversation', conversationId: 'c2', title: '会话二', outcome: 'skipped', reasons: ['candidate_unparsable'], targets: [], at: now },
        { stage: 'conversation', conversationId: 'c3', title: '会话三', outcome: 'failed', reasons: ['summary_budget_exhausted'], targets: [], at: now },
        { stage: 'inspection', title: '整理已有内容（2 条建议）', outcome: 'awaiting_confirmation', reasons: [], targets: [], at: now,
          candidateIds: ['cand-a', 'cand-b'] },
      ],
      counts: { scanned: 4, evaluated: 0, awaiting: 1, skipped: 2, blocked: 0, failed: 1, declined: 0,
        conversations: 1, candidates: 0, inspected: 0, findings: 0, pending: 0, pendingBefore: 4, superseded: 0 },
      sweep: { ran: true, conversations: 1, pendingBefore: 4 },
    });
    await episodes.replaceKstarJsonRecord(UID, 'evolution-nightly', {
      schemaVersion: 1, ownerId: UID, id: 'runtime', running: true, runId, trigger: 'manual',
      startedAt: now, total: 147, done: 4, stopRequested: false, updatedAt: now,
    });
    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    expect(await nightly.recoverInterruptedNightlyRun(UID)).toBe(true);
    const receipt = await episodes.readKstarJsonRecord(UID, 'evolution-nightly', runId);
    expect(receipt.counts).toMatchObject({
      scanned: 4, conversations: 3, candidates: 2, findings: 0, pending: 2,
      awaiting: 1, skipped: 2, failed: 1,
    });
  });

  it('broadcasts cognition changes for the nightly collection', async () => {
    const now = new Date().toISOString();
    await seedRequirement('gconv-nightly-broadcast', now);
    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    const events = await import('../../../../src/main/features/recall/store-events');
    const seen: Array<{ collection: string }> = [];
    let notified!: () => void;
    const broadcast = new Promise<void>(resolve => { notified = resolve; });
    events.setCognitionChangeBroadcaster((notice) => {
      seen.push(notice);
      if (notice.collection === 'evolution-nightly') notified();
    });
    await nightly.runNightlyEvolution(UID, 'manual', authorizedOptions());
    await broadcast;
    events.setCognitionChangeBroadcaster(null);
    expect(seen.some((notice) => notice.collection === 'evolution-nightly')).toBe(true);
  });

  it('reads a legacy last-run without items and does not double count declined', async () => {
    const episodes = await import('../../../../src/main/features/kstar/episode-store');
    await episodes.replaceKstarJsonRecord(UID, 'evolution-nightly', {
      schemaVersion: 1, ownerId: UID, id: 'last-run', lastRunAt: '2026-11-13T01:39:14.183Z',
      windowKey: '2026-11-13:night', trigger: 'manual',
      scanned: 15, evaluated: 0, skipped: 15, failed: 0, blocked: 6, declined: 1,
    });
    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    const status = await nightly.readNightlyStatus(UID);
    expect(status.lastRun?.items).toEqual([]);
    expect(status.lastRun?.counts).toMatchObject({ scanned: 15, skipped: 15, blocked: 6, declined: 0 });
  });

  it('drafts an unconfirmed review even when the legacy native draft switch is off', async () => {
    const f = await seedKstarFormation();
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    await reviews.saveKstarReviewRecord(UID, {
      ...f.review, reviewState: 'inferred', reviewStatus: 'pending', needsConfirmation: false,
      confirmedAt: undefined,
    } as Parameters<typeof reviews.saveKstarReviewRecord>[1], f.episode.evidenceRefs);
    const settings = await import('../../../../src/main/features/recall/capture-settings');
    await settings.updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false });

    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    const summary = await nightly.runNightlyEvolution(UID, 'manual', authorizedOptions());
    const receipt = await nightly.readNightlyRun(UID, summary.runId);
    const item = receipt?.items.find(row => row.requirementId === f.requirement.id);
    expect(item).toMatchObject({ stage: 'evolution', outcome: 'awaiting_confirmation' });
    expect(evaluatorMock.run).toHaveBeenCalledWith(UID, f.requirement.id, expect.any(Object));
  });

  it('records an automatic window attempt with remaining backlog and leaves manual runs unpinned', async () => {
    const now = new Date().toISOString();
    const episodes = await import('../../../../src/main/features/kstar/episode-store');
    await seedRequirement('gconv-window-a', now);
    await seedRequirement('gconv-window-b', now);
    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    await nightly.runNightlyEvolution(UID, 'nightly', { ...authorizedOptions(), limit: 1 });
    const lastRun = await episodes.readKstarJsonRecord(UID, 'evolution-nightly', 'last-run');
    expect(lastRun).toMatchObject({ attemptedWindowKey: expect.any(String), pendingRemaining: 1 });
    expect(lastRun?.windowKey).toBeUndefined();

    await nightly.runNightlyEvolution(UID, 'manual', authorizedOptions());
    const afterManual = await episodes.readKstarJsonRecord(UID, 'evolution-nightly', 'last-run');
    expect(afterManual?.attemptedWindowKey).toBeUndefined();
  });

  it('does not run the scheduled tick when automatic runs are disabled', async () => {
    const now = new Date().toISOString();
    await seedRequirement('gconv-nightly-disabled', now);
    const settingsModule = await import('../../../../src/main/features/recall/capture-settings');
    await settingsModule.updateRecallCaptureSettings(UID, { enabled: false });
    const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
    const boot = await import('../../../../src/main/util/boot_init');
    const scheduled = vi.spyOn(boot, 'scheduleBootBackground');
    boot.noteBootUserActivity(0);
    const handle = nightly.startKstarNightlyEvolutionLoop(UID);
    try { await scheduled.mock.results[0].value.promise; }
    finally { handle.stop(); await nightly.stopKstarEvolution(UID); }
    const episodes = await import('../../../../src/main/features/kstar/episode-store');
    expect(await episodes.readKstarJsonRecord(UID, 'evolution-nightly', 'runtime')).toBeNull();
    expect(await episodes.readKstarJsonRecord(UID, 'evolution-nightly', 'last-run')).toBeNull();
    expect(evaluatorMock.run).not.toHaveBeenCalled();
    expect(extractionMock.run).not.toHaveBeenCalled();
  });
});


async function pr314ScheduledTick(nightly: typeof import('../../../../src/main/features/kstar/nightly-evolution'), optionsProvider: () => Promise<NightlyEvolutionOptions>) {
  const boot = await import('../../../../src/main/util/boot_init');
  const scheduled = vi.spyOn(boot, 'scheduleBootBackground');
  boot.noteBootUserActivity(Date.now());
  // Age the actual owner's last activity beyond its unchanged 2s admission
  // window. Real setTimeout still schedules/runs the actual tick.
  vi.setSystemTime(Date.now() + 2_001);
  const handle = nightly.startKstarNightlyEvolutionLoop(UID, optionsProvider);
  try { await scheduled.mock.results[0].value.promise; }
  finally { handle.stop(); await nightly.stopKstarEvolution(UID); scheduled.mockRestore(); }
}

async function pr314NightlyWindow() {
  // Only Date is fixed; the existing boot queue and its timers remain real.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 3, 3, 0));
  const settings = await import('../../../../src/main/features/recall/capture-settings');
  await settings.updateRecallCaptureSettings(UID, { enabled: true, nightlyStart: '02:00', nightlyEnd: '06:00' });
  const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
  const boot = await import('../../../../src/main/util/boot_init');
  // Module initialization may have captured the pre-freeze wall clock. Reset
  // this empty test owner's queue under the fixture clock before admitting work.
  boot._resetForTests();
  boot.noteBootUserActivity(Date.now());
  vi.setSystemTime(Date.now() + 2_001);
  return nightly;
}

describe('PR314 nightly', () => {
  it('keeps a completed automatic window deduplicated after a later manual run at the actual scheduler tick', async () => {
    try {
      const nightly = await pr314NightlyWindow();
      const automatic = await nightly.runNightlyEvolution(UID, 'nightly', authorizedOptions());
      expect(automatic.status).toBe('completed');
      await nightly.runNightlyEvolution(UID, 'manual', authorizedOptions());
      const optionsProvider = vi.fn(async () => authorizedOptions());
      await pr314ScheduledTick(nightly, optionsProvider);
      expect(optionsProvider).not.toHaveBeenCalled();
      const episodes = await import('../../../../src/main/features/kstar/episode-store');
      expect(await episodes.readKstarJsonRecord(UID, 'evolution-nightly', 'last-window-attempt'))
        .toMatchObject({ runId: automatic.runId, attemptedWindowKey: '2026-12-03', completeWindow: true });
    } finally { vi.useRealTimers(); }
  });

  it('does not erase a held automatic attempt or retry the same window merely because a manual run followed', async () => {
    try {
      const nightly = await pr314NightlyWindow();
      const automatic = await nightly.runNightlyEvolution(UID, 'nightly', {});
      expect(automatic.status).toBe('held');
      await nightly.runNightlyEvolution(UID, 'manual', authorizedOptions());
      const optionsProvider = vi.fn(async () => authorizedOptions());
      await pr314ScheduledTick(nightly, optionsProvider);
      expect(optionsProvider).not.toHaveBeenCalled();
      const episodes = await import('../../../../src/main/features/kstar/episode-store');
      expect(await episodes.readKstarJsonRecord(UID, 'evolution-nightly', 'last-window-attempt'))
        .toMatchObject({ runId: automatic.runId, attemptedWindowKey: '2026-12-03', status: 'held', completeWindow: false });
    } finally { vi.useRealTimers(); }
  });

  it('retains explicit automatic backlog pacing across manual runs rather than suppressing every attempted window', async () => {
    try {
      const nightly = await pr314NightlyWindow();
      const episodes = await import('../../../../src/main/features/kstar/episode-store');
      await seedRequirement('cid-pr314-backlog-a', new Date().toISOString());
      await seedRequirement('cid-pr314-backlog-b', new Date().toISOString());
      const automatic = await nightly.runNightlyEvolution(UID, 'nightly', { ...authorizedOptions(), limit: 1 });
      await nightly.runNightlyEvolution(UID, 'manual', authorizedOptions());
      expect(await episodes.readKstarJsonRecord(UID, 'evolution-nightly', 'last-window-attempt'))
        .toMatchObject({ runId: automatic.runId, pendingRemaining: 1, completeWindow: false });
      const optionsProvider = vi.fn(async () => authorizedOptions());
      await pr314ScheduledTick(nightly, optionsProvider);
      expect(optionsProvider).toHaveBeenCalledTimes(1);
      // The automatic attempt owner, not the later UI/manual summary, retains
      // the pacing facts that made another scheduled pass legitimately due.
      const attempt = await episodes.readKstarJsonRecord(UID, 'evolution-nightly', 'last-window-attempt');
      expect(attempt).not.toBeNull();
      // Stopping the queued continuation may leave its own cancelled receipt;
      // in either case it must not attribute the attempt to the manual run.
      expect(attempt?.trigger).not.toBe('manual');
      expect(automatic.runId).toMatch(/^run-/);
    } finally { vi.useRealTimers(); }
  });

  it('treats legacy last-window-attempt records missing pendingRemaining as zero backlog and dispatches the next window', async () => {
    try {
      const nightly = await pr314NightlyWindow();
      const episodes = await import('../../../../src/main/features/kstar/episode-store');
      await episodes.replaceKstarJsonRecord(UID, 'evolution-nightly', {
        id: 'last-window-attempt',
        schemaVersion: 1,
        ownerId: UID,
        runId: 'run-legacy-window',
        attemptedWindowKey: '2026-12-03',
        windowKey: '2026-12-03',
        lastRunAt: '2026-12-02T18:11:57.739Z',
        status: 'completed',
        trigger: 'nightly',
        startedAt: '2026-12-02T18:11:57.365Z',
        finishedAt: '2026-12-02T18:11:57.739Z',
        completeWindow: true,
        updatedAt: '2026-12-02T18:11:57.739Z',
      });
      const optionsProvider = vi.fn(async () => authorizedOptions());
      await pr314ScheduledTick(nightly, optionsProvider);
      expect(optionsProvider).not.toHaveBeenCalled();

      vi.setSystemTime(new Date(2026, 11, 4, 3, 0));
      const boot = await import('../../../../src/main/util/boot_init');
      boot._resetForTests();
      await pr314ScheduledTick(nightly, optionsProvider);
      expect(optionsProvider).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('still refuses to dispatch when last-window-attempt carries a corrupted pendingRemaining value', async () => {
    try {
      const nightly = await pr314NightlyWindow();
      const episodes = await import('../../../../src/main/features/kstar/episode-store');
      await episodes.replaceKstarJsonRecord(UID, 'evolution-nightly', {
        id: 'last-window-attempt',
        schemaVersion: 1,
        ownerId: UID,
        runId: 'run-corrupt-window',
        attemptedWindowKey: '2026-12-02',
        status: 'completed',
        trigger: 'nightly',
        completeWindow: true,
        pendingRemaining: -1,
        updatedAt: '2026-12-02T18:11:57.739Z',
      });
      const optionsProvider = vi.fn(async () => authorizedOptions());
      await pr314ScheduledTick(nightly, optionsProvider);
      expect(optionsProvider).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});


it('PR314 noinput: nightly never sends a zero-episode requirement into the evaluator', async () => {
  await seedRequirement('cid-pr314-empty-nightly', new Date().toISOString(), { withEpisode: false });
  const nightly = await import('../../../../src/main/features/kstar/nightly-evolution');
  await nightly.runNightlyEvolution(UID, 'manual', authorizedOptions());
  expect(evaluatorMock.run).not.toHaveBeenCalled();
  const cards = await import('../../../../src/main/features/kstar/evolution-card');
  expect(await cards.listEvolutionCards(UID)).toEqual([]);
});
