import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const UID = 'user-evolution-ontology-md';
const DEFAULT_ONTOLOGY_ID = 'personal';
let tmp: string;
let previous: string | undefined;
let seq = 0;

beforeEach(async () => {
  vi.resetModules();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kstar-ontology-md-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmp;
  (await import('../../../../src/main/features/users')).activateUser(UID);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await (await import('../../../helpers/drain-main-runtime')).drainMainRuntimeForTest(UID);
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function seedMdFormation(options: {
  workspaceId?: string;
  projectId?: string;
  grant?: boolean;
  seedOntology?: boolean;
  reviewOutcome?: 'worse_than_expected' | 'better_than_expected' | 'met_expected';
  inferenceMethod?: 'deterministic' | 'model' | 'user';
  reviewPending?: boolean;
} = {}) {
  const requirements = await import('../../../../src/main/features/kstar/requirement-store');
  const episodes = await import('../../../../src/main/features/kstar/episode-store');
  const reviews = await import('../../../../src/main/features/kstar/review-service');
  const store = await import('../../../../src/main/features/recall/store');
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  const { readJson, writeJson, appendJsonlAtomic } = await import('../../../../src/main/storage');
  const { cognitionMessageSourceRef } = await import('../../../../src/main/features/recall/source-locator');
  const { createOntologyMd, readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');

  seq += 1;
  const tag = String(seq);
  const assistantId = 'assistant-evolution';
  const runId = `run-evolution-formal-${tag}`;
  const cid = `gconv-evolution-${tag}`;
  const mid = `msg-evolution-${tag}`;
  const episodeId = `kse-evolution-${tag}`;
  const projectionId = `proj-evolution-${tag}`;
  const submitRequestId = `submit-evolution-formal-${tag}`;
  const now = '2026-11-12T00:00:00.000Z';

  const { userAgentsDir } = await import('../../../../src/main/paths');
  const agentDir = path.join(userAgentsDir(UID), assistantId);
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'agent.json'), JSON.stringify({
    agent_id: assistantId,
    name: 'Synthetic review assistant',
    workflow: 'Verify the report.',
    skill_list: [],
  }));
  if (options.workspaceId) {
    const spaces = await import('../../../../src/main/features/spaces');
    if (!(await spaces.spaceExists(UID, options.workspaceId))) {
      const created = await spaces.createSpace(UID, {
        space_id: options.workspaceId,
        name: 'Synthetic review space',
        extra_agents: [assistantId],
      });
      if (!created.ok || created.space.space_id !== options.workspaceId) throw new Error('fixture workspace unavailable');
    }
  }

  if (options.seedOntology !== false && !readOntologyMd(UID, DEFAULT_ONTOLOGY_ID)) {
    await createOntologyMd(UID, {
      id: DEFAULT_ONTOLOGY_ID,
      title: 'Personal Ontology',
      scope: 'personal',
      access: 'owner_only',
    });
    if (options.workspaceId) {
      await createOntologyMd(UID, {
        id: 'ont-workspace',
        title: 'Workspace Ontology',
        scope: 'workspace',
        scopeId: options.workspaceId,
        access: 'owner_only',
      });
    }
    if (options.projectId) {
      await createOntologyMd(UID, {
        id: 'ont-project',
        title: 'Project Ontology',
        scope: 'project',
        scopeId: options.projectId,
        access: 'owner_only',
      });
    }
  }

  const layout = conversationLayout(UID, cid, options.projectId || null);
  const conversation = {
    ownerId: UID,
    conversation_id: cid,
    title: 'Synthetic KSTAR source',
    kind: 'normal',
    agent_id: '',
    skill_id: '',
    session_id: `gconv-${cid}`,
    created_at: now,
    updated_at: now,
    personal_bot_agent_id: assistantId,
    ...(options.projectId ? { project_id: options.projectId } : {}),
    ...(options.workspaceId ? { space_id: options.workspaceId } : {}),
  };
  await writeJson(layout.metaFile, conversation);
  const existingIndex = await readJson<unknown[]>(layout.indexFile).catch(() => []);
  await writeJson(layout.indexFile, [...(Array.isArray(existingIndex) ? existingIndex : []), conversation]);
  const message = {
    id: mid,
    ts: now,
    from: 'user',
    to: ['commander'],
    text: 'Deliver a report including a verification section.',
    run_id: runId,
    action_request_id: submitRequestId,
  };
  await appendJsonlAtomic(layout.messageFile, message);
  const source = cognitionMessageSourceRef(cid, message);
  const terminal = {
    id: `msg-evolution-formal-${tag}`,
    ts: now,
    from: assistantId,
    to: ['user'],
    text: 'Synthetic report missed verification.',
    run_id: runId,
    turn_id: `turn-evolution-formal-${tag}`,
    turn_end: true,
    source_scope: {
      version: 1,
      assistant_id: assistantId,
      workspace_id: options.workspaceId ?? null,
      ...(options.projectId ? { project_id: options.projectId } : {}),
    },
  };
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const group = await import('../../../../src/main/features/group_chat');
  await (await import('../../../../src/main/features/group_chat/state')).ensureAgentMember(UID, cid, assistantId);
  const run = await runs.createRun({
    uid: UID,
    cid,
    runId,
    submittedText: message.text,
    memberAgentIds: [assistantId],
    mentionAgentIds: [assistantId],
    personalBotRoot: true,
    personalBotOwnerId: assistantId,
  });
  if (!run) throw new Error('fixture run unavailable');
  await group._writeSubmitClaim(UID, cid, submitRequestId, {
    version: 1,
    request_id: submitRequestId,
    payload_hash: 'a'.repeat(64),
    state: 'accepted',
    updated_at: now,
    run_id: runId,
    message_id: mid,
    recipient_ids: [assistantId],
    dispatch_turn_ids: { [assistantId]: terminal.turn_id },
  });
  const { task: rootTask } = await (await import('../../../../src/main/features/cogseed_backend/task-store'))
    .createCogSeedTask(UID, {
      requestId: `req-${submitRequestId}`,
      task: message.text,
      conversationId: cid,
      agentId: assistantId,
      executionKind: 'group-chat',
      groupChatRunId: runId,
    });
  const { transitionCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/lifecycle');
  for (const state of ['queued', 'running', 'completed'] as const) {
    await transitionCogSeedTask(UID, rootTask.taskId, state);
  }
  await runs.recordRunDispatch(UID, cid, runId, assistantId, terminal.turn_id);
  await appendJsonlAtomic(layout.messageFile, terminal);
  await runs.recordRunActorTerminal(UID, cid, runId, assistantId, { terminal: 'done', messages: 1 });
  await runs.recordPersonalBotFinalDelivery(UID, cid, runId, assistantId, terminal.id);
  await runs.updateRun(UID, cid, runId, (row) => ({ ...row, status: 'completed' }));

  const task = requirements.createKstarTaskRecord(UID, {
    conversationId: cid,
    title: 'Synthetic task',
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
  });
  let requirement = requirements.createKstarRequirementRecord(UID, {
    taskId: task.id,
    conversationId: cid,
    userMessageIds: [mid],
    title: 'Synthetic requirement',
    goalText: message.text,
  });
  requirement = {
    ...requirement,
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    status: 'closed',
    episodeIds: [episodeId],
    projectionId,
    projectionIds: [projectionId],
    closedAt: now,
  };
  await requirements.replaceKstarTask(UID, { ...task, status: 'closed', requirementIds: [requirement.id] });
  await requirements.replaceKstarRequirement(UID, requirement);
  await store.writeRecallJsonRecord(UID, 'projections', projectionId, {
    schemaVersion: 2,
    ownerId: UID,
    id: projectionId,
    taskRunId: task.id,
    conversationId: cid,
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    ...(options.projectId ? { projectId: options.projectId } : {}),
    purpose: 'report',
    authorization: 'not_required',
    assetIds: [],
    sourceRefs: [source],
    omittedRefs: [],
    status: 'confirmed',
    createdAt: now,
  });

  const episode = await episodes.writeKstarEpisode(UID, {
    schemaVersion: 1,
    ownerId: UID,
    id: episodeId,
    sessionId: cid,
    sessionKind: 'group_chat',
    taskRunId: runId,
    taskId: task.id,
    requirementId: requirement.id,
    projectionId,
    k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] },
    s: options.workspaceId ? { workspaceId: options.workspaceId } : {},
    t: { userGoal: requirement.goalText, constraints: [] },
    a: { toolCalls: [], agentActions: [] },
    r: { status: 'completed', finalText: terminal.text, producedFiles: [] },
    evidenceRefs: [source, cognitionMessageSourceRef(cid, terminal)],
    createdAt: now,
    updatedAt: now,
  });

  const review = await reviews.saveKstarReviewRecord(
    UID,
    {
      ...reviews.createInitialKstarReview(episode),
      outcome: options.reviewOutcome ?? 'worse_than_expected',
      attribution: 'rule_gap',
      inferenceMethod: options.inferenceMethod ?? 'deterministic',
      reason: 'Missing verification.',
      confidence: 0.9,
      reviewState: options.reviewPending ? 'inferred' : 'confirmed',
      reviewStatus: options.reviewPending ? 'pending' : 'confirmed',
      lesson: 'Always include the verification section before delivery.',
    } as Parameters<typeof reviews.saveKstarReviewRecord>[1],
    episode.evidenceRefs,
  );

  const cards = await import('../../../../src/main/features/kstar/evolution-card');
  const card = (await cards.notifyRequirementSettled(UID, requirement.id, 'requirement_closed'))!;
  const settings = await import('../../../../src/main/features/recall/capture-settings');
  await settings.updateRecallCaptureSettings(UID, {
    enabled: true,
    kstarDraftsEnabled: options.grant !== false,
  });
  return { card, requirement, task, episode, review, source, conversation, layout };
}

function mdRuleDraft(reviewId: string, episodeId: string, ontologyId = DEFAULT_ONTOLOGY_ID) {
  return {
    ontologyId,
    summary: '补充交付前核对段规则',
    evidence: [`kstar-review:${reviewId}`, `kstar-episode:${episodeId}`],
    mutation: {
      kind: 'upsertRule',
      title: 'Include verification',
      condition: '交付报告前',
      body: 'Always include the verification section before delivery.',
    },
  };
}

const evolve = async (
  f: Awaited<ReturnType<typeof seedMdFormation>>,
  runModel?: (input: { systemPrompt: string; message: string }) => Promise<string>,
  options: {
    signal?: AbortSignal;
    approvalMode?: 'auto' | 'manual';
    draftPendingReviewConfirmation?: true;
  } = {},
) => {
  const { evolveOntologyFromReview } = await import('../../../../src/main/features/kstar/evolution-ontology');
  return evolveOntologyFromReview(
    UID,
    {
      card: f.card,
      attempt: 1,
      episode: f.episode,
      review: f.review,
      ...(options.draftPendingReviewConfirmation ? { draftPendingReviewConfirmation: true as const } : {}),
    },
    {
      runModel,
      signal: options.signal,
      approvalMode: options.approvalMode,
    },
  );
};

describe('Markdown-first KSTAR ontology evolution', () => {
  it('skips with no_visible_ontology without calling runModel or creating legacy 6-table records when zero ontologies exist', async () => {
    const f = await seedMdFormation({ seedOntology: false });
    const runModel = vi.fn(async () => JSON.stringify(mdRuleDraft(f.review.id, f.episode.id)));
    const result = await evolve(f, runModel);

    expect(result).toEqual({ status: 'skipped', reason: 'no_visible_ontology' });
    expect(runModel).not.toHaveBeenCalled();

    const { listOntologiesMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    expect(listOntologiesMd(UID, { includeArchived: true })).toEqual([]);
    const { userCognitionDir } = await import('../../../../src/main/paths');
    expect(fs.existsSync(path.join(userCognitionDir(UID), 'cognition-store.json'))).toBe(false);
  });

  it('skips with no_visible_ontology when only task-access or archived ONTOLOGY.md docs exist for an assistant-bound source', async () => {
    const f = await seedMdFormation({ seedOntology: false });
    const { createOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    await createOntologyMd(UID, { id: 'task-only', title: 'Task Only', scope: 'personal', access: 'task' });
    await createOntologyMd(UID, { id: 'archived-only', title: 'Archived', scope: 'personal', access: 'owner_only', status: 'archived' });

    const runModel = vi.fn(async () => JSON.stringify(mdRuleDraft(f.review.id, f.episode.id, 'task-only')));
    const result = await evolve(f, runModel);

    expect(result).toEqual({ status: 'skipped', reason: 'no_visible_ontology' });
    expect(runModel).not.toHaveBeenCalled();
  });

  it('forces manual csp-* staging when draftPendingReviewConfirmation is true even under auto approval and hard evidence', async () => {
    const f = await seedMdFormation({ reviewPending: true, inferenceMethod: 'deterministic', reviewOutcome: 'worse_than_expected' });
    const settings = await import('../../../../src/main/features/recall/capture-settings');
    await settings.updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false });

    const runModel = vi.fn(async () => JSON.stringify(mdRuleDraft(f.review.id, f.episode.id)));
    const result = await evolve(f, runModel, {
      approvalMode: 'auto',
      draftPendingReviewConfirmation: true,
    });

    expect(result.status).toBe('awaiting_confirmation');
    expect(result.candidateId).toMatch(/^csp-/);
    const { readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    expect(readOntologyMd(UID, DEFAULT_ONTOLOGY_ID)!.parsed.rules).toHaveLength(0);

    const { listCognitionScanProposals } = await import('../../../../src/main/features/cognition/scan/store');
    const proposals = await listCognitionScanProposals(UID);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({
      id: result.candidateId,
      status: 'pending_review',
      ontologyMdPatch: { ontologyId: DEFAULT_ONTOLOGY_ID, expectedVersion: 1 },
    });

    const reviews = await import('../../../../src/main/features/kstar/review-service');
    expect(await reviews.readKstarReview(UID, f.episode.id)).toMatchObject({
      reviewStatus: 'pending',
      reviewState: 'inferred',
    });
  });

  it('enforces Decision 3 manual confirmation even for confirmed hard-evidence reviews under auto approvalMode', async () => {
    const f = await seedMdFormation({ reviewPending: false, inferenceMethod: 'deterministic', reviewOutcome: 'worse_than_expected' });
    const evaluator = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const model = vi.fn(async () => JSON.stringify(mdRuleDraft(f.review.id, f.episode.id)));

    const card = await evaluator.evaluateKstarEvolution(UID, f.requirement.id, {
      runModel: model,
      trigger: 'task_closed',
      approvalMode: 'auto',
    });

    expect(card?.status).toBe('awaiting_confirmation');
    expect(card?.approvalMode).toBe('manual');
    expect(card?.evidenceGate).toMatchObject({
      tier: 'hard_evidence',
      gateReason: 'auto_evolution_retired_manual_only',
    });
    expect(card?.targets[0]).toMatchObject({
      kind: 'ontology',
      status: 'awaiting_confirmation',
      autoApply: false,
    });
    const { readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    expect(readOntologyMd(UID, DEFAULT_ONTOLOGY_ID)!.parsed.meta.version).toBe(1);
    expect(readOntologyMd(UID, DEFAULT_ONTOLOGY_ID)!.parsed.rules).toHaveLength(0);
  });

  it('retires the pending review and card when a csp-* draft proposal is rejected', async () => {
    const f = await seedMdFormation({ reviewPending: true });
    const settings = await import('../../../../src/main/features/recall/capture-settings');
    await settings.updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false });

    const evaluator = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const model = vi.fn(async () => JSON.stringify(mdRuleDraft(f.review.id, f.episode.id)));
    const stagedCard = await evaluator.evaluateKstarEvolution(UID, f.requirement.id, { runModel: model, trigger: 'manual' });
    expect(stagedCard?.status).toBe('awaiting_confirmation');
    const proposalId = stagedCard!.targets[0].kind === 'ontology' ? stagedCard!.targets[0].candidateId : '';

    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    await resolveCognitionScanProposal(UID, proposalId, 'reject', { actor: 'user' });

    const reviews = await import('../../../../src/main/features/kstar/review-service');
    expect(await reviews.readKstarReview(UID, f.episode.id)).toMatchObject({
      reviewStatus: 'skipped',
      reviewState: 'unknown',
    });
    const { readEvolutionCard } = await import('../../../../src/main/features/kstar/evolution-card');
    const settled = await readEvolutionCard(UID, f.card.id);
    expect(settled?.status).toBe('no_change');
    expect(settled?.evaluatedFingerprint).toBe(settled?.fingerprint);

    await evaluator.evaluateKstarEvolution(UID, f.requirement.id, { runModel: model, trigger: 'manual' });
    expect(model).toHaveBeenCalledTimes(1);
  });

  it('reconciles csp-* proposals into applied observation (watching) and rejected/superseded into no_change', async () => {
    const f = await seedMdFormation({ reviewPending: true });
    const settings = await import('../../../../src/main/features/recall/capture-settings');
    await settings.updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false });

    const evaluator = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const model = vi.fn(async () => JSON.stringify(mdRuleDraft(f.review.id, f.episode.id)));
    const stagedCard = await evaluator.evaluateKstarEvolution(UID, f.requirement.id, { runModel: model, trigger: 'manual' });
    expect(stagedCard?.status).toBe('awaiting_confirmation');
    const proposalId = stagedCard!.targets[0].kind === 'ontology' ? stagedCard!.targets[0].candidateId : '';
    expect(proposalId).toMatch(/^csp-/);

    // Re-evaluating while still pending_review does not re-dispatch the model.
    await evaluator.evaluateKstarEvolution(UID, f.requirement.id, { runModel: model, trigger: 'manual' });
    expect(model).toHaveBeenCalledTimes(1);

    // Approving the csp-* proposal + reconciling initializes 7-day watching observation.
    const { resolveCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/proposals');
    await resolveCognitionScanProposal(UID, proposalId, 'approve', { actor: 'user' });
    const reconciled = await evaluator.reconcileEvolutionReceipts(UID, stagedCard!);
    expect(reconciled.status).toBe('applied');
    expect(reconciled.evaluatedFingerprint).toBe(reconciled.fingerprint);
    const target = reconciled.targets[0];
    expect(target.kind).toBe('ontology');
    if (target.kind === 'ontology') {
      expect(target.status).toBe('applied');
      expect(target.appliedRevision).toBe(2);
      expect(target.observation).toMatchObject({
        status: 'watching',
        baselineRevision: 1,
        appliedRevision: 2,
      });
      expect(target.observation!.recordIds).toHaveLength(1);
      expect(target.observation!.recordIds[0]).toMatch(/^md-rule:personal:/);
      const spanDays = (Date.parse(target.observation!.until) - Date.parse(target.observation!.since)) / (24 * 60 * 60 * 1000);
      expect(spanDays).toBeCloseTo(7, 2);
    }
  });

  it.each(['rejected', 'superseded'] as const)('converges awaiting card to no_change when csp-* proposal is %s', async (terminal) => {
    const f2 = await seedMdFormation();
    const evaluator = await import('../../../../src/main/features/kstar/evolution-evaluate');
    const { writeCognitionScanProposal, readCognitionScanProposal } = await import('../../../../src/main/features/cognition/scan/store');
    const baseCard = {
      ...f2.card,
      status: 'awaiting_confirmation' as const,
      targets: [{
        kind: 'ontology' as const,
        candidateId: `csp-test-${terminal}`,
        commandId: 'md-evo:card:personal:v1',
        baselineRevision: 1,
        recordIds: ['md-rule:personal:Include verification'],
        box: 'content' as const,
        autoApply: false,
        status: 'awaiting_confirmation' as const,
      }],
    };
    await writeCognitionScanProposal(UID, {
      id: `csp-test-${terminal}`,
      workOrderId: 'kstar-test',
      action: 'create',
      target: { kind: 'ontology', id: 'md-rule:personal:Include verification', title: 'Include verification', moduleId: 'personal', version: 1 },
      summary: 'test',
      evidence: { conversationIds: [], reviewIds: [f2.review.id], usageReceiptIds: [], structuralIssueKeys: [] },
      status: terminal,
      createdAt: '2026-11-12T00:00:00.000Z',
    });
    expect((await readCognitionScanProposal(UID, `csp-test-${terminal}`))?.status).toBe(terminal);
    const done = await evaluator.reconcileEvolutionReceipts(UID, baseCard);
    expect(done.status).toBe('no_change');
    expect(done.targets[0]).toMatchObject({
      kind: 'ontology',
      status: terminal === 'rejected' ? 'rejected' : 'skipped',
      failureCode: `proposal_${terminal}`,
    });
  });

  it.each(['missing grant', 'rejected review', 'fabricated card', 'fabricated review', 'no model authorization'])('holds before model with %s', async (kind) => {
    const f = await seedMdFormation({ grant: kind !== 'missing grant' });
    if (kind === 'rejected review') {
      const reviews = await import('../../../../src/main/features/kstar/review-service');
      await reviews.saveKstarReviewRecord(UID, { ...f.review, reviewStatus: 'rejected' }, f.episode.evidenceRefs);
    }
    if (kind === 'fabricated card') f.card = { ...f.card, requirementId: 'forged', fingerprint: 'a'.repeat(64) };
    if (kind === 'fabricated review') f.review = { ...f.review, lesson: 'Forged lesson without persisted review change.' };
    const runModel = vi.fn(async () => JSON.stringify(mdRuleDraft(f.review.id, f.episode.id)));
    const result = await evolve(f, kind === 'no model authorization' ? undefined : runModel);
    expect(result.status).toBe('blocked');
    expect(runModel).not.toHaveBeenCalled();
  });

  it.each(['grant', 'review', 'source'])('rechecks %s after externally authorized model work', async (kind) => {
    const f = await seedMdFormation();
    const result = await evolve(f, async () => {
      if (kind === 'grant') await (await import('../../../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false });
      if (kind === 'review') await (await import('../../../../src/main/features/kstar/review-service')).saveKstarReviewRecord(UID, { ...f.review, lesson: 'Edited during model work.' }, f.episode.evidenceRefs);
      if (kind === 'source') await (await import('../../../../src/main/features/recall/source-control')).pauseCognitionSource(UID, f.source);
      return JSON.stringify(mdRuleDraft(f.review.id, f.episode.id));
    });
    expect(result.status).toBe('blocked');
    const { listCognitionScanProposals } = await import('../../../../src/main/features/cognition/scan/store');
    expect(await listCognitionScanProposals(UID)).toEqual([]);
  });

  it.each(['direct', 'executor'] as const)('cancels after awaited source recapture before proposal admission (%s)', async (caller) => {
    const f = await seedMdFormation();
    const controller = new AbortController();
    const provenance = await import('../../../../src/main/features/recall/kstar-formation-provenance');
    const assertSource = provenance.assertKstarOntologyEvolutionSourceCurrent;
    vi.spyOn(provenance, 'assertKstarOntologyEvolutionSourceCurrent').mockImplementationOnce(async (...args) => {
      const snapshot = await assertSource(...args);
      controller.abort(new DOMException('cancelled', 'AbortError'));
      return snapshot;
    });
    const scanStore = await import('../../../../src/main/features/cognition/scan/store');
    const writeSpy = vi.spyOn(scanStore, 'writeCognitionScanProposal');
    const model = vi.fn(async () => JSON.stringify(mdRuleDraft(f.review.id, f.episode.id)));

    if (caller === 'direct') {
      expect(await evolve(f, model, { signal: controller.signal })).toMatchObject({ reason: 'cancelled' });
    } else {
      const result = await (await import('../../../../src/main/features/kstar/evolution-evaluate')).runKstarEvolutionForRequirement(
        UID,
        f.requirement.id,
        { runModel: model, signal: controller.signal },
      );
      expect(result).toMatchObject({ status: 'failed', checkpoint: { state: 'cancelled' } });
      expect(result?.attempts.at(-1)).toMatchObject({ outcome: 'cancelled', reasons: ['cancelled'] });
      expect(result?.evaluatedFingerprint).toBeUndefined();
    }
    expect(model).toHaveBeenCalledTimes(1);
    expect(writeSpy).not.toHaveBeenCalled();
    expect(await scanStore.listCognitionScanProposals(UID)).toEqual([]);
  });

  it('confines workspace-scoped evolution strictly to the source workspace ontology and blocks personal or foreign targets', async () => {
    const f = await seedMdFormation({ workspaceId: 'space-evolution' });
    const { createOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    await createOntologyMd(UID, {
      id: 'ont-foreign-space',
      title: 'Foreign Workspace',
      scope: 'workspace',
      scopeId: 'space-other',
      access: 'owner_only',
    });

    const result = await evolve(f, async (input) => {
      const payload = JSON.parse(input.message) as { ontologies: Array<{ id: string }> };
      const ids = payload.ontologies.map((o) => o.id);
      expect(ids).toEqual(['ont-workspace']);
      return JSON.stringify(mdRuleDraft(f.review.id, f.episode.id, 'ont-workspace'));
    });
    expect(result.status).toBe('awaiting_confirmation');

    // Broadening to personal or targeting a foreign workspace ontology is blocked.
    const fPersonal = await seedMdFormation({ workspaceId: 'space-evolution' });
    const broadBlocked = await evolve(fPersonal, async () => JSON.stringify(mdRuleDraft(fPersonal.review.id, fPersonal.episode.id, DEFAULT_ONTOLOGY_ID)));
    expect(broadBlocked).toEqual({ status: 'blocked', reason: 'invalid_ontology_md_proposal' });
    const fForeign = await seedMdFormation({ workspaceId: 'space-evolution' });
    const foreignBlocked = await evolve(fForeign, async () => JSON.stringify(mdRuleDraft(fForeign.review.id, fForeign.episode.id, 'ont-foreign-space')));
    expect(foreignBlocked).toEqual({ status: 'blocked', reason: 'invalid_ontology_md_proposal' });
  });

  it('confines project-scoped evolution strictly to the source project ontology', async () => {
    const f = await seedMdFormation({ projectId: 'project-evolution' });
    const { createOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    await createOntologyMd(UID, {
      id: 'ont-foreign-project',
      title: 'Foreign Project',
      scope: 'project',
      scopeId: 'project-other',
      access: 'owner_only',
    });

    const result = await evolve(f, async (input) => {
      const payload = JSON.parse(input.message) as { ontologies: Array<{ id: string }> };
      const ids = payload.ontologies.map((o) => o.id);
      expect(ids).toEqual(['ont-project']);
      return JSON.stringify(mdRuleDraft(f.review.id, f.episode.id, 'ont-project'));
    });
    expect(result.status).toBe('awaiting_confirmation');

    const fPersonal = await seedMdFormation({ projectId: 'project-evolution' });
    const broadBlocked = await evolve(fPersonal, async () => JSON.stringify(mdRuleDraft(fPersonal.review.id, fPersonal.episode.id, DEFAULT_ONTOLOGY_ID)));
    expect(broadBlocked).toEqual({ status: 'blocked', reason: 'invalid_ontology_md_proposal' });
  });

  it('holds unrepresentable project/workspace source intersections before model dispatch', async () => {
    const f = await seedMdFormation({ workspaceId: 'space-evolution', projectId: 'project-evolution' });
    const model = vi.fn(async () => JSON.stringify({ skip: true }));
    const result = await evolve(f, model);
    expect(['blocked', 'skipped']).toContain(result.status);
    expect(model).not.toHaveBeenCalled();
  });

  it('writes nothing when the fake model declines', async () => {
    const f = await seedMdFormation();
    const res = await evolve(f, async () => JSON.stringify({ skip: true }));
    expect(res).toEqual({ status: 'skipped', reason: 'model_declined' });
    const { listCognitionScanProposals } = await import('../../../../src/main/features/cognition/scan/store');
    expect(await listCognitionScanProposals(UID)).toEqual([]);
  });
});
