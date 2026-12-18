const { openBotModule } = require('./bot-workbench-nav.cjs');
// Isolated React desktop KSTAR review flow. Uses the real KSTAR episode/review
// owners under a temporary workspace; no real account, service, or network.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = path.resolve(__dirname, '../../..');
const rendererEntry = path.resolve(process.argv[2]);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-react-kstar-'));
process.env.COGSEED_WORKSPACE_ROOT = path.join(temporary, 'data');
process.env.NODE_ENV = 'test';
app.setPath('userData', path.join(temporary, 'electron'));
require('tsx/cjs');
require('tsx/esm/api').register();
const load = file => require(path.join(root, 'src/main', file));
const uid = 'react-kstar-fixture';
const otherUid = 'react-kstar-other';
const evidenceSource = { kind: 'conversation', taxonomyVersion: 2, subtype: 'session', id: 'fixture-review-source' };
const evidenceQuote = 'Quoted from the original fixture conversation.';
const growthEvidenceQuote = 'Keep verifiable source checks for every recurring project review.';
const tables = Object.fromEntries(['zh', 'en'].map(lang => [lang,
  JSON.parse(fs.readFileSync(path.join(root, `src/renderer/locales/${lang}.json`), 'utf8'))]));
const calls = { confirm: [], reads: 0, list: 0, traces: [] };
const ids = { met: 'kse-review-met', notMet: 'kse-review-not-met', skip: 'kse-review-skip', stale: 'kse-review-stale', fail: 'kse-review-fail', legacy: 'kse-review-legacy', empty: 'kse-review-empty' };
let window;
let holdReviewPath = null;
let releaseReviewRead = null;
let failNextConfirm = false;
let failNextTrace = true;
let failNextOlderRunRead = true;
let pauseCandidates = false;
let releaseCandidates;
const nightlyRunId = 'run-fixture-current';
const olderNightlyRunId = 'run-fixture-older';
let taskId;
let inboxPending = true;
let growthCandidateId;
let formalProposalId;
let formalEpisodeId;
let skillGrowthCandidateId;
let skillConversation;
let evolutionProposalId;
let evolutionSkillFile;
let fixtureRuleId;
const evolutionSkillId = 'fixture-evolution-skill';
const legacyCustomSkillId = 'fixture-unowned-custom-skill';
const evolutionOriginal = 'Check the report before sending.';
const evolutionUpdated = 'Verify the total against the source before sending.';
const fixtureScan = async () => ({ blocked: false, detail: 'isolated fixture' });

function seedEpisode(episodeId, goal) {
  return {
    schemaVersion: 1, ownerId: uid, id: episodeId, sessionId: episodeId === ids.met ? 'runtime-kstar-fixture' : `gconv-${episodeId}`,
    ...(episodeId === ids.met ? { taskId } : {}),
    taskRunId: 'fixture-kstar-run',
    k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] },
    s: { conversationSummary: `Synthetic summary for ${episodeId}` },
    t: { userGoal: goal, constraints: [] },
    a: { toolCalls: [], agentActions: [] },
    r: { status: 'completed', finalText: `Synthetic conclusion for ${goal}`, producedFiles: [] },
    evidenceRefs: [{ kind: 'execution', id: 'fixture-kstar-execution' }],
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:01:00.000Z',
  };
}
async function seedReview(episodeId, goal, reviewState, extra = {}) {
  const episodes = load('features/kstar/episode-store.ts');
  const reviews = load('features/kstar/review-service.ts');
  const episode = await episodes.writeKstarEpisode(uid, seedEpisode(episodeId, goal));
  if (reviewState === 'none') return episode;
  const initial = reviews.createInitialKstarReview(episode);
  const review = {
    ...initial,
    expectedResult: `Expected for ${goal}`,
    actualResult: `Actual for ${goal}`,
    lesson: `Lesson for ${goal}`,
    reviewState,
    needsConfirmation: reviewState === 'needs_confirmation',
    reviewStatus: reviewState === 'confirmed' ? 'confirmed' : reviewState === 'unknown' ? 'skipped' : 'pending',
    ...extra,
  };
  await reviews.saveKstarReviewRecord(uid, review);
  return episode;
}
async function seed() {
  const formation = require('../../helpers/kstar-formation-fixture.ts');
  const source = await formation.seedKstarFormation({ userId: uid, grant: false, formalGroupSource: true });
  formalEpisodeId = source.episode.id;
  const tasks = load('features/kstar/requirement-store.ts');
  const task = tasks.createKstarTaskRecord(uid, { conversationId: 'cid-kstar-fixture', title: 'Original KSTAR task' });
  await tasks.replaceKstarTask(uid, task);
  taskId = task.id;
  await seedReview(ids.met, 'Met episode', 'needs_confirmation', { outcome: 'met_expected', attribution: 'execution_gap' });
  await seedReview(ids.notMet, 'Not met episode', 'needs_confirmation');
  await seedReview(ids.skip, 'Skip episode', 'needs_confirmation');
  await seedReview(ids.stale, 'Stale episode', 'needs_confirmation');
  await seedReview(ids.fail, 'Failure episode', 'needs_confirmation');
  await seedReview(ids.legacy, 'Legacy episode', undefined);
  const ontologyMd = load('features/cognition/ontology-md/store.ts');
  await ontologyMd.createOntologyMd(uid, {
    id: 'fixture-asset-module', title: 'Fixture review knowledge', scope: 'personal', access: 'task',
  });
  await ontologyMd.createOntologyMd(uid, {
    id: 'fixture-private-ontology', title: 'Private review knowledge', scope: 'personal', access: 'owner_only',
  });
  const fixtureDoc = await ontologyMd.mutateOntologyMd(uid, 'fixture-asset-module', {
    kind: 'upsertRule',
    title: 'Delivery review rule',
    body: 'Check the final delivery receipt before closing.',
  });
  const fixtureRule = fixtureDoc.parsed.rules.find(rule => rule.title === 'Delivery review rule');
  fixtureRuleId = load('features/cognition/ontology-md/ref-id.ts')
    .safeMdReadRefId('rule', 'fixture-asset-module', fixtureRule.title, fixtureRule.anchorId);
  await load('features/chats.ts').createConversation(uid, { conversationId: evidenceSource.id, title: 'Original evidence', kind: 'normal' });
  const at = new Date().toISOString();
  await load('features/recall/store.ts').writeRecallJsonRecord(uid, 'ability-assets', 'aa-fixture-source', {
    schemaVersion: 1, ownerId: uid, id: 'aa-fixture-source', title: 'Migrated asset with original evidence',
    statement: 'Verify the source.', scope: 'general', status: 'active', version: '1', type: 'rule',
    candidateId: 'candidate-historical', evidenceRefs: [{ ...evidenceSource, excerpt: evidenceQuote }],
    createdAt: at, updatedAt: at,
  });
  await load('features/skills.ts').createCustomSkillForUser(uid, 'fixture-skill', 'Delivery skill');
  await load('features/skills/version-store.ts').appendSkillVersion(uid, 'fixture-skill', {
    version: '1', note: 'Original skill version from its owner', content: '# Delivery skill',
  });
  const evolutionDir = path.join(load('paths.ts').userSkillsDir(uid), evolutionSkillId);
  fs.mkdirSync(path.join(evolutionDir, 'evals'), { recursive: true });
  evolutionSkillFile = path.join(evolutionDir, 'SKILL.md');
  fs.writeFileSync(evolutionSkillFile, `---\nname: ${evolutionSkillId}\ndescription: Checks synthetic reports.\n---\n\n# Verify reports\n\n${evolutionOriginal}\n`);
  fs.writeFileSync(path.join(evolutionDir, 'evals', 'evals.json'), JSON.stringify({ cases: [{ input: 'Review a total', expect: 'Verify the source' }] }));
  const staged = await load('features/skill_evolution/service.ts').proposeSkillEvolution(uid, {
    skillId: evolutionSkillId, rationale: 'Cross-check the report total.',
    patch: { file: 'SKILL.md', find: evolutionOriginal, replace: evolutionUpdated },
  }, { scan: fixtureScan });
  if (staged.status !== 'staged') throw new Error(`expected staged skill evolution, got ${staged.status}`);
  evolutionProposalId = staged.proposalId;
  const customSkillDir = path.join(load('paths.ts').userSkillsDir(uid), legacyCustomSkillId);
  fs.mkdirSync(customSkillDir, { recursive: true });
  fs.writeFileSync(path.join(customSkillDir, 'SKILL.md'),
    '---\nname: Legacy Custom Skill\ndescription: A fixture skill that has no cognition marker.\n---\n\n# Legacy Custom Skill\n');
  load('features/skills.ts').setSkillCognitionMetaForUser(uid, legacyCustomSkillId, { cognitionOwned: false });

  const proposedRule = { kind: 'rule', moduleId: 'fixture-asset-module', name: 'Review original evidence',
    requirement: 'Keep original evidence for any recurring review.', strength: 'suggestion', condition: null,
    effect: { kind: 'note' }, exception: '' };
  growthCandidateId = 'fixture-growth-candidate';
  const formationDoc = {
    schemaVersion: 1, ownerId: uid, revision: 1, history: [], receipts: {},
    records: {
      'fixture-asset-module': {
        id: 'fixture-asset-module', kind: 'module', version: 1, status: 'active', access: 'task',
        name: 'Fixture review knowledge', description: '', scope: { kind: 'personal' },
        createdAt: at, updatedAt: at, source: { kind: 'user', label: 'Isolated fixture' },
      },
    },
  };
  const plan = load('features/recall/ontology-formation.ts').parseOntologyFormationProposal(
    formationDoc, growthCandidateId, {
      reason: 'Keep verifiable evidence for repeated project reviews.', evidence: ['m1'],
      actions: [{ intent: 'create', recordId: 'fixture-growth-rule', sourceLabel: 'Synthetic user evidence', record: proposedRule }],
    }, 'Use verifiable evidence for subsequent reviews.', undefined, 'ontology');
  const legacy = require('../../helpers/nightly-formation-fixture.ts');
  const prepared = await legacy.prepareNightlyCandidateInput(uid, {
    proposalTarget: 'ontology', formationProposalId: 'fixture-growth-rule',
    judgment: 'Use verifiable evidence for subsequent reviews.', summary: 'Evidence for recurring reviews',
    value: 'A consistent way to verify later project reviews.', suggestedType: 'cognition', suggestedScope: 'general',
    suggestedAction: 'create', risk: 'low', sourceRefs: [], ontologyFormation: plan,
  }, { quote: growthEvidenceQuote });
  // Nightly-origin records remain readable, but the current writer requires
  // a verified conversation-turn origin for new candidates.
  const growthCandidate = await load('features/recall/store.ts').writeRecallJsonRecord(uid, 'candidates', growthCandidateId, {
    ...prepared, id: growthCandidateId, ownerId: uid, schemaVersion: 2, contentFormatVersion: 1, taxonomyVersion: 2,
    status: 'pending_review', origin: 'capture', createdAt: at, updatedAt: at,
  });
  await legacy.markFixtureCaptureReady(uid, growthCandidate);
  const preparedSkill = await legacy.prepareNightlyCandidateInput(uid, {
    proposalTarget: 'skill',
    judgment: 'Before sending the weekly report, verify every cited number against its source.',
    value: 'Prevents wrong numbers from reaching later reports.',
    summary: 'Verify report numbers',
    contentCategory: 'method',
    suggestedType: 'skill_method',
    suggestedScope: 'general',
    suggestedAction: 'create',
    risk: 'low',
    sourceRefs: [],
    evidenceRefs: [],
  });
  skillGrowthCandidateId = 'fixture-skill-growth-candidate';
  // Give the synthetic message ref a real locator so source evidence can be
  // opened and checked in the isolated Electron fixture.
  const skillSessionRef = preparedSkill.sourceRefs.find(ref => ref.kind === 'conversation' && ref.subtype === 'session');
  skillConversation = skillSessionRef;
  const skillMessageId = preparedSkill.captureProvenance?.messageIds?.[0];
  const withLocator = ref => ref.kind === 'conversation' && ref.subtype === 'message' && skillSessionRef && skillMessageId
    ? { ...ref, locator: { conversationId: skillSessionRef.id, messageId: skillMessageId } } : ref;
  const skillSourceRefs = preparedSkill.sourceRefs.map(withLocator);
  const skillEvidenceRefs = (preparedSkill.evidenceRefs || preparedSkill.sourceRefs).map(withLocator);
  const skillCandidate = await load('features/recall/store.ts').writeRecallJsonRecord(uid, 'candidates', skillGrowthCandidateId, {
    ...preparedSkill, id: skillGrowthCandidateId, ownerId: uid, schemaVersion: 2, contentFormatVersion: 1, taxonomyVersion: 2,
    sourceRefs: skillSourceRefs, evidenceRefs: skillEvidenceRefs,
    status: 'pending_review', origin: 'capture', createdAt: at, updatedAt: at,
  });
  await legacy.markFixtureCaptureReady(uid, skillCandidate);
  await seedReview(ids.empty, 'Empty episode', 'none');
  const reviews = load('features/kstar/review-service.ts');
  await reviews.saveKstarReviewRecord(uid, {
    ...source.review, reviewState: 'inferred', reviewStatus: 'pending', confirmedAt: undefined,
  }, source.episode.evidenceRefs);
  const evaluator = load('features/kstar/evolution-evaluate.ts');
  const card = await evaluator.evaluateKstarEvolution(uid, source.requirement.id, { trigger: 'manual',
    runModel: async () => JSON.stringify({
      ontologyId: 'fixture-private-ontology',
      summary: 'Keep a verification section.',
      evidence: [`kstar-review:${source.review.id}`],
      mutation: {
        kind: 'upsertRule',
        title: 'Include verification',
        body: 'Always include the verification section before delivery.',
      },
    }),
  });
  const formalTarget = card?.targets?.find(target => target.kind === 'ontology');
  formalProposalId = formalTarget?.candidateId;
  const formalDraft = formalProposalId
    ? await load('features/cognition/scan/store.ts').readCognitionScanProposal(uid, formalProposalId)
    : null;
  if (!formalProposalId || !formalDraft) {
    throw new Error(`expected a real ontology-md draft from the formal review source: ${JSON.stringify(card)}`);
  }
  const runAt = '2026-12-01T00:00:00.000Z';
  const writeNightlyRecord = (id, fields) => load('features/kstar/episode-store.ts').replaceKstarJsonRecord(uid, 'evolution-nightly', {
    id, schemaVersion: 1, ownerId: uid, updatedAt: runAt, ...fields,
  });
  const current = {
    runId: nightlyRunId, trigger: 'manual', startedAt: runAt, scanned: 4, evaluated: 4, skipped: 0, failed: 1,
    counts: { scanned: 4, evaluated: 4, awaiting: 3, skipped: 0, blocked: 0, failed: 1, declined: 0 },
  };
  const older = { ...current, runId: olderNightlyRunId, startedAt: '2026-11-30T00:00:00.000Z' };
  await writeNightlyRecord(olderNightlyRunId, { ...older, items: [] });
  await writeNightlyRecord(nightlyRunId, { ...current, items: [
    { at: runAt, title: 'Fixture awaiting suggestion', stage: 'conversation', outcome: 'awaiting_confirmation',
      reasons: [], targets: [], candidateIds: [growthCandidateId] },
    { at: runAt, title: 'Expired suggestion', stage: 'evolution', outcome: 'awaiting_confirmation',
      reasons: [], targets: [{kind:'ontology',status:'awaiting_confirmation',candidateId:'no-longer-visible'}] },
    { at: runAt, title: 'Formal ontology suggestion', stage: 'evolution', outcome: 'awaiting_confirmation',
      reasons: [], targets: [formalTarget] },
    { at: runAt, title: 'Fixture failed result', stage: 'evolution', outcome: 'failed',
      reasons: ['model_timeout'], targets: [] },
  ] });
  await writeNightlyRecord('last-run', { ...current, recent: [current, older] });

}
ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
ipcMain.handle('cogseed.invoke', async (event, { channel, payload }) => {
  if (event.sender !== window?.webContents) throw new Error('unexpected sender');
  if (channel === 'personal_bot.list_bots') return { ok: true, bots: [{ agent_id: 'fixture-assistant', name: 'Fixture assistant', description: '', enabled: true }], hidden_agent_ids: [] };
  if (channel === 'spaces.list') return { ok: true, spaces: [] };
  if (channel === 'kstar.nightly.status') {
    return { ok: true, ...await load('features/kstar/nightly-evolution.ts').readNightlyStatus(uid) };
  }
  if (channel === 'kstar.nightly.run.read') {
    if (payload.runId === olderNightlyRunId && failNextOlderRunRead) {
      failNextOlderRunRead = false;
      return { ok: false, error: 'synthetic nightly history read failure' };
    }
    const run = await load('features/kstar/nightly-evolution.ts').readNightlyRun(uid, payload.runId);
    return run ? { ok: true, run } : { ok: false, error: 'nightly run not found' };
  }
  if (channel === 'kstar.nightly.settings.update') {
    calls.nightlySettings = (calls.nightlySettings || 0) + 1;
    const settings = await load('features/recall/capture-settings.ts').updateRecallCaptureSettings(uid, payload);
    return { ok: true, settings };
  }
  if (channel === 'cognition.inbox.list') {
    const openScan = await load('features/cognition/scan/proposals.ts').listOpenCognitionScanProposals(uid);
    const { projectCognitionScanProposal } = load('features/cognition/scan/proposal-view.ts');
    const { describeScanProposal } = load('features/cognition/scan/inbox-view.ts');
    const realItems = openScan.map(proposal => ({
      id: `scan:${proposal.id}`,
      kind: 'scan_adjustment',
      urgency: 'confirm',
      title: proposal.summary,
      ...(proposal.target ? { assetId: proposal.target.id } : {}),
      assetIds: [...new Set([
        ...(proposal.target ? [proposal.target.id] : []),
        ...(proposal.mergeInto ? [proposal.mergeInto.id] : []),
      ])],
      detail: proposal.summary,
      actions: ['approve', 'reject'],
      scan: projectCognitionScanProposal(proposal, proposal.ontologyMdPatch ? describeScanProposal(uid, proposal) : undefined),
      at: proposal.createdAt,
    }));
    const synthetic = inboxPending ? [{
      id: 'scan:fixture-proposal', kind: 'scan_adjustment', urgency: 'confirm',
      title: 'Synthetic ontology proposal', detail: 'Review the fixture only', actions: ['approve', 'reject'],
      scan: {
        action: 'modify',
        target: { kind: 'ontology', title: 'Fixture review knowledge', version: 1 },
        patch: [{ key: 'requirement', value: 'Check the fixture source.', structured: false }],
        evidenceCounts: { conversations: 1, reviews: 0, usage: 0, structural: 1 },
        evidenceLabels: ['Synthetic scan evidence.'],
      },
    }] : [];
    return { ok: true, items: [...realItems, ...synthetic] };
  }
  if (channel === 'cognition.inbox.resolve' && payload.id === `scan:${formalProposalId}`
    && (payload.action === 'approve' || payload.action === 'reject')) {
    if (payload.action === 'approve') calls.formalPromotion = (calls.formalPromotion || 0) + 1;
    try {
      const saved = await load('features/cognition/scan/proposals.ts').resolveCognitionScanProposal(uid, formalProposalId, payload.action);
      return { ok: true, status: saved.status, target: 'cognition_scan_proposal' };
    } catch (error) {
      calls.formalPromotionError = error.message || String(error);
      return { ok: false, error: error.message || String(error), ...(error.code ? { code: error.code } : {}) };
    }
  }
  if (channel === 'cognition.inbox.resolve' && payload.id === 'scan:fixture-proposal' && payload.action === 'reject') {
    calls.inboxResolve = (calls.inboxResolve || 0) + 1;
    inboxPending = false;
    return { ok: true, status: 'rejected', target: 'cognition_scan_proposal' };
  }
  if (channel === 'recall.candidates.list' && payload.view === 'activity-queue') {
    if (pauseCandidates) {
      pauseCandidates = false;
      await new Promise(resolve => { releaseCandidates = resolve; });
    }
    const owners = load('features/recall/candidate-service.ts');
    const capabilities = load('features/recall/candidate-capabilities.ts');
    const { projectActivityCandidates } = load('features/recall/activity-projection.ts');
    const rows = await owners.listRecallCandidates(uid);
    const conflicts = owners.recallCandidateConflictingTypes(rows);
    const details = await Promise.all(rows.map(row => owners.withRecallCandidateProcessingDetails(uid, row)));
    const projected = details.map(row => capabilities.withRecallCandidateCapabilities(row, conflicts.get(row.id)));
    const assets = await load('features/cognition/knowledge-service.ts').listKnowledgeRecords(uid);
    return { ok: true, candidates: capabilities.projectReviewQueueCandidates(projectActivityCandidates(projected, assets), true) };
  }
  if (channel === 'recall.candidates.read') {
    const owner = load('features/recall/candidate-service.ts');
    const candidate = await owner.withRecallCandidateProcessingDetails(uid, await owner.readRecallCandidate(uid, payload.candidateId));
    return { ok: true, candidate: load('features/recall/candidate-capabilities.ts').withRecallCandidateCapabilities(candidate) };
  }
  if (channel === 'recall.candidates.promote') {
    calls.formalPromotion = (calls.formalPromotion || 0) + 1;
    try {
      const owner = load('features/recall/candidate-service.ts');
      const candidate = await owner.readRecallCandidate(uid, payload.candidateId);
      load('features/recall/production-target.ts').assertProductionCandidateTarget(uid, candidate.proposalTarget);
      const result = await load('features/recall/capture-service.ts').promoteRecallCaptureCandidate(uid, payload.candidateId, {
        riskAcknowledged: payload.riskAcknowledged === true,
      });
      return { ok: true, ...result, candidate: load('features/recall/candidate-capabilities.ts').withRecallCandidateCapabilities(result.candidate) };
    } catch (error) {
      calls.formalPromotionError = error.message || String(error);
      return { ok: false, error: error.message || String(error), ...(error.code ? { code: error.code } : {}) };
    }
  }
  if (channel === 'recall.candidates.update') {
    calls.growthUpdate = (calls.growthUpdate || 0) + 1;
    try {
      const owners = load('features/recall/candidate-service.ts');
      const updated = await owners.updateRecallCandidate(uid, payload.candidateId, payload);
      const conflicts = owners.recallCandidateConflictingTypes(await owners.listRecallCandidates(uid));
      return { ok: true, candidate: load('features/recall/candidate-capabilities.ts')
        .withRecallCandidateCapabilities(updated, conflicts.get(updated.id)) };
    } catch (error) {
      return { ok: false, error: error.message || String(error), ...(error.code ? { code: error.code } : {}) };
    }
  }
  if (channel === 'recall.candidates.reject') {
    calls.growthReject = (calls.growthReject || 0) + 1;
    const owners = load('features/recall/candidate-service.ts');
    const candidate = await owners.rejectRecallCandidate(uid, payload.candidateId);
    return { ok: true, candidate: load('features/recall/candidate-capabilities.ts').withRecallCandidateCapabilities(candidate) };
  }
  if (channel === 'skills.list') {
    return { skills: await load('features/skills.ts').listSkillsForLibrary(uid) };
  }
  if (channel === 'cognition.skills.mark' && payload.skillId === legacyCustomSkillId && payload.source === 'manual') {
    calls.markSkill = (calls.markSkill || 0) + 1;
    if (calls.markSkill === 1) return { ok: true };
    const ok = await load('features/cognition/skill-home.ts').markSkillCognitionForUser(uid, payload.skillId, payload.source);
    return { ok };
  }
  if (channel === 'cognition.twoHomes.read' && payload.home === 'skill') {
    const home = await load('features/cognition/two-homes.ts').readTwoHomes(uid, { home: 'skill' });
    const marked = home.items.filter(item => item.id === legacyCustomSkillId);
    return { ok: true, result: { items: [
      ...marked,
      { id: 'fixture-skill', title: 'Delivery skill', description: 'Fixture skill body remains in the skill library.',
        version: '1', status: 'active', source: 'manual',
        reference: { id: fixtureRuleId, versionPolicy: 'pinned', targetVersion: 2 } },
      { id: evolutionSkillId, title: 'Verify reports', description: '', version: '', status: 'active', source: 'formed' },
    ] } };
  }
  if (channel === 'conversations.history') {
    const chats = load('features/chats.ts');
    const conversation = await chats.getConversation(uid, payload.cid);
    if (!conversation) return { ok: false, error: 'conversation not found' };
    const page = await chats.getMessagesPage(uid, payload.cid, Math.min(Number(payload.limit) || 500, 500), undefined,
      conversation.project_id || null);
    return { conversation, history: page.history, next_cursor: page.nextCursor };
  }
  if (channel === 'skills.evolution.list') {
    return { ok: true, proposals: load('features/skill_evolution/service.ts').listSkillEvolutionProposals(uid, { limit: payload.limit, skillId: payload.skillId }) };
  }
  if (channel === 'skills.evolution.confirm') {
    const result = await load('features/skill_evolution/service.ts').confirmSkillEvolution(uid, payload.skillId, payload.proposalId,
      { userId: uid }, { rendererAcknowledgement: { acknowledgedAt: payload.acknowledgedAt } });
    return { ok: true, result };
  }
  if (channel === 'skills.evolution.promote') {
    const result = await load('features/skill_evolution/service.ts').promoteConfirmedSkillEvolution(uid, payload.skillId, payload.proposalId,
      { acknowledgedAt: payload.acknowledgedAt }, { scan: fixtureScan });
    return { ok: true, result };
  }
  if (channel === 'skills.versions.summary') return {
    ok: true, summary: await load('features/cognition/skill-summary.ts').getSkillCognitionSummary(uid, payload.skillId),
  };
  if (channel === 'kstar.episodes.list') {
    calls.list += 1;
    const episodes = await load('features/kstar/episode-store.ts').listKstarEpisodes(uid);
    return { ok: true, total: episodes.length, episodes: episodes.slice(0, Number(payload?.limit) || 50).map(episode => ({
      id: episode.id, createdAt: episode.createdAt, status: episode.r.status,
      goal: episode.t.userGoal.slice(0, 200), summary: episode.s.conversationSummary?.slice(0, 200),
    })) };
  }
  if (['recall.kstar.episode.read', 'kstar.review.read', 'kstar.trace.read', 'kstar.review.confirm'].includes(channel)) {
    const handlers = load('ipc/cognition.ts').invokeHandlers;
    const ctx = { userId: load('features/users.ts').getActiveUserId() };
    if (channel === 'kstar.review.confirm') {
      calls.confirm.push({ ...payload });
      if (failNextConfirm) {
        failNextConfirm = false;
        return { ok: false, error: 'synthetic review write failure' };
      }
    }
    if (channel === 'kstar.trace.read') {
      calls.traces.push(payload);
      if (failNextTrace && payload.taskId === taskId) {
        failNextTrace = false;
        return { ok: false, error: 'synthetic trace read failure' };
      }
    }
    const result = await handlers[channel](payload, ctx);
    if (channel === 'kstar.review.read') {
      calls.reads += 1;
      if (holdReviewPath === payload.episodeId) await new Promise(resolve => { releaseReviewRead = resolve; });
    }
    return result;
  }
  if (channel.startsWith('cognition.ontologyMd.') || channel === 'cognition.knowledge.resolve') {
    if (channel === 'cognition.ontologyMd.lifecycle' && payload.intent === 'archive') calls.archive = (calls.archive || 0) + 1;
    const handler = load('ipc/cognition.ts').invokeHandlers[channel];
    if (!handler) throw new Error(`unsupported ontology handler: ${channel}`);
    try {
      return { ok: true, ...await handler(payload, { userId: uid }) };
    } catch (error) {
      return { ok: false, error: error.message || String(error), code: error.code };
    }
  }
  if (channel === 'cognition.observability.summary') {
    const handler = load('ipc/cognition.ts').invokeHandlers[channel];
    return { ok: true, ...await handler(payload, { userId: uid }) };
  }
  if (channel.startsWith('cognition.assets.')) {
    const knowledge = load('features/cognition/knowledge-service.ts');
    if (channel === 'cognition.assets.list') return { ok: true, assets: await knowledge.listKnowledgeRecords(uid, { includeOwnerOnly: true }) };
    if (channel === 'cognition.assets.read') return { ok: true, asset: await knowledge.readKnowledgeRecord(uid, payload.assetId) };
    if (channel === 'cognition.assets.versions.list') return { ok: true, versions: await knowledge.listKnowledgeVersions(uid, payload.assetId) };
    if (channel === 'cognition.assets.usage.list') return { ok: true, items: await load('features/recall/asset-usage-receipt.ts').listAssetUsageReceiptViews(uid, payload.assetId) };
  }
  if (channel === 'recall.cognitionChain.read') {
    return { ok: true, chain: await load('features/recall/cognition-chain.ts').traceCognitionChainByAsset(uid, payload.assetId) };
  }
  if (channel === 'recall.reviewEvidence.read') {
    const items = await load('features/recall/review-evidence.ts').readReviewEvidence(uid, payload);
    return { ok: true, items: items.map(item => item.state === 'unavailable'
      ? { ...item, excerpt: 'STALE-SOURCE-EXCERPT' } : item) };
  }
  if (channel === 'config.getUiLanguage') return { ok: true, uiLanguage: 'zh' };
  if (channel === 'prefs.getOnboarding') return { ok: true, completed: true };
  if (channel === 'log.record') return { ok: true };
  return { ok: false, error: `unsupported isolated channel: ${channel}` };
});
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }));
  load('features/users.ts').activateUser(uid);
  await seed();
  window = new BrowserWindow({ show: false, width: 1280, height: 800, webPreferences: {
    sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(root, 'src/main/preload.js'),
  } });
  const run = code => window.webContents.executeJavaScript(code, true);
  const waitFor = async (label, condition, timeout = 7000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(`${label} did not settle`);
  };
  const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const click = selector => run(`${query(selector)}.click()`);
  const setInput = async (selector, value) => run(`(() => {
    const input = ${query(selector)};
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const report = { failed: [], passes: [], calls };
  const pass = (label, condition) => { if (condition) report.passes.push(label); else report.failed.push({ label }); };
  try {
    await window.loadFile(rendererEntry);
    await waitFor('rail', () => run(`Boolean(${query('#bot-account-menu-trigger')})`));
    await openBotModule(run, 'recall');
    await waitFor('cognition tree default', () => run(`Boolean(${query('[data-cognition-tree-stage="sprout"]:not(.is-loading)')})`));
    if (process.env.COGSEED_VERIFY_KSTAR_REFRESH_ONLY === '1') {
      await click('[data-cognition-tab="settings"]');
      await waitFor('control center reviews subtab', () => run(`Boolean(${query('[data-cognition-control-tab="reviews"]')})`));
      await click('[data-cognition-control-tab="reviews"]');
      const refresh = '[data-kstar-refresh]';
      await waitFor('KSTAR review refresh is enabled', () => run(`${query(refresh)}?.disabled === false`));
      pass('review refresh has a contextual accessible label and tooltip', await run(`
        ${query(refresh)}.getAttribute('aria-label') === '刷新 KSTAR 复盘' && ${query(refresh)}.title === '刷新 KSTAR 复盘'`));
      const reads = calls.list;
      await click(refresh);
      await waitFor('refresh reads the review owner', () => calls.list > reads);
      pass('KSTAR review refresh reads the review owner', true);
      window.destroy();
      console.log(JSON.stringify(report));
      process.exit(report.failed.length ? 1 : 0);
      return;
    }
    pass('cognition tree loads without reading KSTAR reviews', calls.reads === 0);
    pass('classic cognition tabs share one desktop navigation',
      await run(`[...document.querySelectorAll('[data-cognition-tab]')].map(tab => tab.dataset.cognitionTab).join(',') === 'tree,activity,ontology,skill,settings' &&
        ${query('[data-cognition-tab="tree"]')}.getAttribute('aria-selected') === 'true' &&
        ${query('[data-cognition-tab="tree"]')}.closest('[role="tablist"]').getAttribute('aria-orientation') === 'horizontal'`));
    await click('[data-cognition-tree-portal="settings"]');
    await waitFor('classic cognition nightly settings', () => run(`Boolean(${query('[data-cognition-nightly-window]')})`));
    await setInput('[data-cognition-window-start]', '04:47');
    await click('[data-cognition-window-save]');
    await waitFor('persisted nightly window', () => calls.nightlySettings === 1 && run(`${query('[data-cognition-nightly-window]')}?.dataset.cognitionNightlyWindow === '04:47' && ${query('[data-cognition-window-save]')}?.disabled`));
    pass('nightly schedule is persisted by its owner', (await load('features/kstar/nightly-evolution.ts').readNightlyStatus(uid)).settings.nightlyStart === '04:47');
    await waitFor('latest nightly run is open', () => run(`Boolean(${query('[data-cognition-nightly-item="awaiting_confirmation"]')}) &&
      ${query('[data-cognition-nightly-item="failed"]')}?.textContent.includes('模型超时')`));
    const nightlyFilter = '[data-cognition-nightly-run-filter]';
    await run(`${query(nightlyFilter)}.value = 'failed'; ${query(nightlyFilter)}.dispatchEvent(new Event('change', { bubbles: true }));`);
    await waitFor('nightly filter shows only failed outcomes', () => run(
      `${query(nightlyFilter)}.value === 'failed' && !${query('[data-cognition-nightly-item="awaiting_confirmation"]')}`));
    await click(`[data-cognition-nightly-run="${olderNightlyRunId}"]`);
    await waitFor('history failure exposes retry', () => run(`Boolean(${query('[data-cognition-nightly-run-retry]')})`));
    await click('[data-cognition-nightly-run-retry]');
    await waitFor('legacy summary distinguishes absent item details', () => run(`Boolean(${query('[data-cognition-nightly-run-empty]')})`));
    await click(`[data-cognition-nightly-run="${nightlyRunId}"]`);
    await waitFor('latest success restores item links', () => run(`Boolean(${query(`[data-cognition-nightly-candidate="${growthCandidateId}"]`)})`));
    pauseCandidates = true;
    await click(`[data-cognition-nightly-candidate="${growthCandidateId}"]`);
    await waitFor('another approvable row arrives before the requested record', () =>
      releaseCandidates && run(`Boolean(${query('[data-cognition-inbox-id]')})`));
    pass('a delayed candidate never previews another approval', await run(
      `!${query('.cognition-growth-item.is-selected')} && !${query('[data-cognition-inbox-action]')}`));
    releaseCandidates();
    await waitFor('nightly result opens the real candidate detail', () => run(
      `Boolean(${query(`[data-cognition-growth-detail-id="${growthCandidateId}"]`)})`));
    pass('nightly result filters and retries read the selected real run and open its approval', true);
    await click('[data-cognition-tab="settings"]');

    const missingLink = '[data-cognition-nightly-candidate="no-longer-visible"]';
    await waitFor('historical link to unavailable candidate', () => run(`Boolean(${query(missingLink)})`));
    await click(missingLink);
    await waitFor('explicit missing target', () => run(`Boolean(${query('[data-missing-candidate]')} && ${query('[data-cognition-inbox-id]')})`));
    pass('unavailable approval never substitutes a different record', await run(
      `!${query('.cognition-growth-item.is-selected')} && !${query('[data-cognition-inbox-action]')} && !${query('[data-cognition-growth-detail-id]')}`));
    await click('[data-cognition-tab="settings"]');
    const formalLink = `[data-cognition-nightly-candidate="${formalProposalId}"]`;
    await waitFor('formal proposal link', () => run(`Boolean(${query(formalLink)})`));
    await click(formalLink);
    const formalInboxSelector = `[data-cognition-inbox-id="scan:${formalProposalId}"]`;
    await waitFor('formal KSTAR proposal in attention', () => run(`Boolean(${query(formalInboxSelector)})`));
    await waitFor('formal link selects exact scan proposal', () => run(
      `${query(formalInboxSelector + ' button')}.getAttribute('aria-pressed') === 'true'`));
    await click(`${formalInboxSelector} button`);
    const formalApproveButton = '[data-cognition-inbox-action="approve"]';
    await waitFor('formal approve action in workbench', () => run(`Boolean(${query(formalApproveButton)})`));
    const formalOntologyMd = load('features/cognition/ontology-md/store.ts');
    pass('pending formal proposal has not written an ontology rule',
      formalOntologyMd.readOntologyMd(uid, 'fixture-private-ontology')?.parsed.rules.length === 0);
    await click(formalApproveButton);
    await waitFor('formal confirmation dialog', () => run(`Boolean(${query('[data-cognition-inbox-confirm]')})`));
    await run(`(() => { const button = ${query('[data-cognition-inbox-confirm]')}; button.click(); button.click(); })()`);
    await waitFor('formal publication read back', () => run(`Boolean(${query('[data-cognition-growth-receipt]')}) && !${query(formalInboxSelector)}`));
    const formalSaved = await load('features/cognition/scan/store.ts').readCognitionScanProposal(uid, formalProposalId);
    const formalDoc = formalOntologyMd.readOntologyMd(uid, 'fixture-private-ontology');
    const formalVersion2 = formalOntologyMd.readOntologyMdVersion(uid, 'fixture-private-ontology', 2);
    const formalReview = await load('features/kstar/review-service.ts').readKstarReview(uid, formalEpisodeId);
    pass('confirmation writes one formal ontology rule and version and accepts its source review',
      calls.formalPromotion === 1 && formalSaved?.status === 'applied'
      && formalDoc?.parsed.meta.version === 2
      && Boolean(formalDoc?.parsed.rules.some(rule => rule.body.includes('Always include the verification section before delivery.')))
      && Boolean(formalVersion2?.includes('Always include the verification section before delivery.'))
      && formalReview?.reviewStatus === 'confirmed');
    const evolutionItem = `[data-cognition-evolution-id="${evolutionProposalId}"] button`;
    await waitFor('staged evolution loaded', () => run(`Boolean(${query(evolutionItem)})`));
    await click(evolutionItem);
    const evolutionButton = action => `[data-cognition-evolution-action="${action}"]`;
    await waitFor('staged evolution action', () => run(`Boolean(${query(evolutionButton('confirm'))})`));
    await click(evolutionButton('confirm'));
    await click('[data-cognition-evolution-confirm]');
    await waitFor('confirmed evolution read back', () => run(`Boolean(${query(evolutionButton('promote'))})`));
    pass('skill confirmation keeps the current text until a separate promotion', fs.readFileSync(evolutionSkillFile, 'utf8').includes(evolutionOriginal));
    await click(evolutionButton('promote'));
    await click('[data-cognition-evolution-confirm]');
    await waitFor('promoted evolution receipt shown', () => run(`${query('[data-cognition-growth-receipt]')}?.textContent.includes('已晋升')`));
    const evolved = load('features/skill_evolution/service.ts').readSkillEvolutionProposal(uid, evolutionSkillId, evolutionProposalId);
    pass('skill promotion writes the new text and version through the owner', evolved?.status === 'promoted'
      && Boolean(evolved.promotedVersion) && fs.readFileSync(evolutionSkillFile, 'utf8').includes(evolutionUpdated));
    await waitFor('inbox item', () => run(`Boolean(${query('[data-cognition-inbox-id="scan:fixture-proposal"]')})`));
    await click('[data-cognition-inbox-id="scan:fixture-proposal"] button');
    await waitFor('inline diff shows the safe projection before approval', () => run(`${query('[data-cognition-scan-diff]')}?.textContent.includes('Check the fixture source.')`));
    pass('scan detail shows the safe projection before approval', true);
    await click('[data-cognition-inbox-action="reject"]');
    await waitFor('inbox confirmation', () => run(`Boolean(${query('[data-cognition-inbox-confirm]')})`));
    await run(`(() => { const button = ${query('[data-cognition-inbox-confirm]')}; button.click(); button.click(); })()`);
    await waitFor('inbox readback', () => run(`!${query('[data-cognition-inbox-id="scan:fixture-proposal"]')}`));
    pass('approval uses the host action once then refreshes the list', calls.inboxResolve === 1);
    const skillGrowthRow = `[data-cognition-growth-candidate-id="${skillGrowthCandidateId}"] button`;
    await waitFor('editable skill candidate in attention', () => run(`Boolean(${query(skillGrowthRow)})`));
    await click(skillGrowthRow);
    await waitFor('editable skill candidate detail', () => run(`Boolean(${query('[data-cognition-growth-action="edit"]')})`));
    const beforeEdit = await load('features/recall/candidate-service.ts').readRecallCandidate(uid, skillGrowthCandidateId);
    const refsBeforeEdit = beforeEdit.sourceRefs.map(ref => ref.id).sort();
    await click('[data-cognition-growth-action="edit"]');
    await waitFor('candidate edit form', () => run(`Boolean(${query('[data-cognition-growth-field="judgment"]')})`));
    const editedSummary = 'Verify report numbers before sending';
    const editedJudgment = 'Before sending the weekly report, verify every cited number against its source and record the check.';
    const editedValue = 'Prevents wrong numbers from reaching later reports.';
    await setInput('[data-cognition-growth-field="summary"]', editedSummary);
    await setInput('[data-cognition-growth-field="judgment"]', editedJudgment);
    await setInput('[data-cognition-growth-field="value"]', editedValue);
    await setInput('[data-cognition-growth-field="scope"]', 'general');
    await setInput('[data-cognition-growth-field="applicable"]', 'Sending the weekly report');
    await setInput('[data-cognition-growth-field="forbidden"]', 'No report context');
    await click('[data-cognition-growth-action="save-edit"]');
    await waitFor('candidate edit saved and read back', () => run(`Boolean(${query('[data-cognition-growth-receipt]')}) && !${query('[data-cognition-growth-editor]')}`));
    const savedEdit = await load('features/recall/candidate-service.ts').readRecallCandidate(uid, skillGrowthCandidateId);
    const refsAfterEdit = savedEdit.sourceRefs.map(ref => ref.id).sort();
    pass('candidate edit uses the original update owner and preserves refs',
      calls.growthUpdate === 1 && savedEdit.judgment === editedJudgment && savedEdit.summary === editedSummary
        && savedEdit.value === editedValue && JSON.stringify(refsBeforeEdit) === JSON.stringify(refsAfterEdit));
    await waitFor('edited candidate content is the page readback', () => run(`document.body.textContent.includes(${JSON.stringify(editedJudgment)})`));
    pass('edited candidate object is read back on the page', true);
    await waitFor('source open action', () => run(`Boolean(${query('[data-cognition-source-open]')})`));
    await click('[data-cognition-source-open]');
    await waitFor('source original readback', () => run(`${query('[data-cognition-source-dialog]')}?.textContent.includes('Synthetic test user evidence')`));
    pass('source original is read from the conversation owner', true);
    const sourceControl = load('features/recall/source-control.ts');
    const events = load('features/recall/store-events.ts');
    events.setCognitionChangeBroadcaster(notice => {
      if (notice.collection === 'source-controls') window.webContents.send('cognition:changed', notice);
    });
    await sourceControl.pauseCognitionSource(uid, skillConversation);
    await waitFor('pausing a source drops the open original and its previous evidence', () => run(`
      !${query('[data-cognition-source-dialog]')} && !${query('[data-cognition-source-open]')} &&
      Boolean(${query('[data-cognition-growth-evidence] li')}) &&
      !${query('[data-cognition-growth-evidence]')}.textContent.includes('Synthetic test user evidence')`));
    pass('unavailable sources cannot display stale excerpts', await run(`!document.body.textContent.includes('STALE-SOURCE-EXCERPT')`));
    await sourceControl.resumeCognitionSource(uid, skillConversation);
    await waitFor('source action restored after resuming', () => run(`Boolean(${query('[data-cognition-source-open]')})`));
    await click('[data-cognition-source-open]');
    await waitFor('original re-read after resume', () => run(`${query('[data-cognition-source-dialog]')}?.textContent.includes('Synthetic test user evidence')`));
    await click('[data-cognition-source-close]');
    events.setCognitionChangeBroadcaster(null);
    const growthRow = `[data-cognition-growth-candidate-id="${growthCandidateId}"] button`;
    await waitFor('nightly suggestion in attention', () => run(`Boolean(${query(growthRow)})`));
    await click(growthRow);
    await waitFor('nightly suggestion evidence', () => run(`${query('[data-cognition-growth-evidence]')}?.textContent.includes(${JSON.stringify(growthEvidenceQuote)})`));
    await click('[data-cognition-growth-action="reject"]');
    await waitFor('growth rejection confirmation', () => run(`Boolean(${query('[data-cognition-growth-confirm]')})`));
    await run(`(() => { const button = ${query('[data-cognition-growth-confirm]')}; button.click(); button.click(); })()`);
    await waitFor('growth rejection readback', () => run(`Boolean(${query('[data-cognition-growth-receipt]')}) && !${query(growthRow)}`));
    await click('[data-cognition-growth-tab="done"]');
    await waitFor('rejected suggestion in processed', () => run(`Boolean(${query(growthRow)})`));
    pass('nightly growth moves to processed after one real rejection',
      calls.growthReject === 1 && (await load('features/recall/candidate-service.ts').readRecallCandidate(uid, growthCandidateId)).status === 'rejected');
    await click('[data-cognition-tab="skill"]');
    await waitFor('skill home list', () => run(`${query('[data-cognition-skill-id="fixture-skill"]')}?.textContent.includes('Delivery skill')`));
    const markSkillButton = `[data-cognition-skill-mark="${legacyCustomSkillId}"]`;
    const markedSkill = `[data-cognition-skill-id="${legacyCustomSkillId}"]`;
    const markReceipt = `[data-cognition-skill-mark-receipt="${legacyCustomSkillId}"]`;
    await waitFor('only the eligible unowned fixture offers the inclusion action', () => run(`Boolean(${query(markSkillButton)})`));
    await click(markSkillButton);
    await waitFor('write acknowledgement alone does not report inclusion', () => run(`Boolean(${query('[data-cognition-skill-mark-error]')})
      && !${query(markReceipt)} && !${query(markedSkill)} && !${query(markSkillButton)}?.disabled`));
    await click(markSkillButton);
    await waitFor('host readback moves the skill into the home', () => run(`Boolean(${query(markReceipt)} && ${query(markedSkill)})
      && !${query(markSkillButton)}`));
    const owned = await load('features/cognition/two-homes.ts').readTwoHomes(uid, { home: 'skill' });
    pass('inclusion confirms the real custom skill and its original ontology pointer',
      calls.markSkill === 2 && owned.items.some(item => item.id === legacyCustomSkillId
        && item.source === 'manual' && item.reference?.versionPolicy === 'current'));

    await click('[data-cognition-skill-id="fixture-skill"]');
    await waitFor('fixture skill selected', () => run(`Boolean(${query(`[data-cognition-skill-ontology="${fixtureRuleId}"]`)})`));
    pass('skill home displays its pinned ontology reference', await run(
      `${query(`[data-cognition-skill-ontology="${fixtureRuleId}"]`)}.textContent.includes('固定引用 v2')`));
    await waitFor('skill detail action', () => run(`Boolean(${query('[data-cognition-skill-detail="fixture-skill"]')})`));
    await click('[data-cognition-skill-detail="fixture-skill"]');
    await waitFor('skill history read from its owner', () => run(`${query('[data-cognition-skill-version="1"]')}?.textContent.includes('Original skill version from its owner')`));
    pass('skill details show the original version in two-pane workspace', true);
    await click(`[data-cognition-skill-id="${evolutionSkillId}"]`);
    await waitFor('evolution skill selected', () => run(`Boolean(${query(`[data-cognition-skill-detail="${evolutionSkillId}"]`)})`));
    await click(`[data-cognition-skill-detail="${evolutionSkillId}"]`);
    await waitFor('skill detail shows its own promoted evolution proposal', () => run(
      `${query(`[data-cognition-skill-evolution-id="${evolutionProposalId}"]`)}?.textContent.includes('Cross-check the report total.')`));

    await click('[data-cognition-skill-id="fixture-skill"]');
    await waitFor('fixture skill ontology reference', () => run(`Boolean(${query(`[data-cognition-skill-ontology="${fixtureRuleId}"]`)})`));
    await click(`[data-cognition-skill-ontology="${fixtureRuleId}"]`);
    await waitFor('skill registration opens its referenced object', () => run(`${query('#cognition-panel-ontology [data-ontology-md-paper] h3')}?.textContent === 'Fixture review knowledge'`));
    pass('ontology includes structural records and skill cross-links', await run(`${query('#cognition-panel-ontology')}.textContent.includes('Delivery review rule')`));
    await click('[data-cognition-tab="settings"]');
    await waitFor('control center reviews subtab', () => run(`Boolean(${query('[data-cognition-control-tab="reviews"]')})`));
    await click('[data-cognition-control-tab="reviews"]');
    await waitFor('KSTAR page', () => run(`Boolean(${query('[data-kstar-detail]')})`));
    pass('review refresh has a contextual accessible label and tooltip', await run(`
      ${query('[data-kstar-refresh]')}?.getAttribute('aria-label') === '刷新 KSTAR 复盘'
        && ${query('[data-kstar-refresh]')}?.title === '刷新 KSTAR 复盘'`));
    await click('[data-cognition-tab="ontology"]');
    await waitFor('native ontology listed', () => run(`Boolean(${query('[data-ontology-md-id="fixture-asset-module"]')})`));
    await click('[data-ontology-md-id="fixture-asset-module"]');
    await waitFor('archiveable ontology', () => run(`Boolean(${query('[data-ontology-md-archive]')})`));
    const originalEvidence = await load('features/recall/review-evidence.ts').readReviewEvidence(uid, { assetId: 'aa-fixture-source' });
    if (originalEvidence[0]?.state !== 'available') {
      const record = await load('features/recall/store.ts').readRecallJsonRecord(uid, 'ability-assets', 'aa-fixture-source');
      const native = load('features/cognition/ontology-md/store.ts').readOntologyMd(uid, 'fixture-asset-module')?.parsed.meta;
      throw new Error(`Historical asset source: ${JSON.stringify({ returned: originalEvidence.map(item => item.state), stored: record.evidenceRefs?.map(item => item.kind), native })}`);
    }
    const prompt = load('features/recall/prompt-injection.ts');
    const before = await prompt.buildDispatchedAssetsPromptBlock(uid, [fixtureRuleId]);
    await click('[data-ontology-md-archive]');
    await waitFor('native archive preview', () => run(`Boolean(${query('[data-ontology-md-confirm-action]')})`));
    await run(`(() => { const button = ${query('[data-ontology-md-confirm-action]')}; button.click(); button.click(); })()`);
    await waitFor('archived state from the native reader', () => run(`Boolean(${query('[data-ontology-md-archived]')})`));
    const after = await prompt.buildDispatchedAssetsPromptBlock(uid, [fixtureRuleId]);
    pass('the next task prompt admits the active version and excludes it after archival',
      before.assets.some(row => row.id === fixtureRuleId && row.version === '2')
      && before.promptBlock.includes('Check the final delivery receipt')
      && !after.assetIds.includes(fixtureRuleId) && calls.archive === 1);
    await click('[data-cognition-tab="settings"]');
    await waitFor('control center reviews subtab back', () => run(`Boolean(${query('[data-cognition-control-tab="reviews"]')})`));
    await click('[data-cognition-control-tab="reviews"]');
    await waitFor('episode list', () => run(`Boolean(${query(`[data-kstar-episode-id="${ids.met}"]`)} && ${query(`[data-kstar-episode-id="${ids.legacy}"]`)})`));
    pass('KSTAR list reads the real episode owner', true);
    await click(`[data-kstar-episode-id="${ids.met}"]`);
    await waitFor('writable review', () => run(`${query('[data-kstar-review-state]')}?.textContent === '待确认' && Boolean(${query('[data-kstar-verdict="met"]')})`));
    pass('only a host-requested review exposes decisions', await run(`Boolean(${query('[data-kstar-verdict="met"]')}) && Boolean(${query('[data-kstar-trace]')})`));
    await waitFor('failed trace is retryable while review remains usable', () => run(
      `Boolean(${query('[data-kstar-trace-retry]')} && ${query('[data-kstar-verdict="met"]')})`));
    const reviewReadsBeforeTraceRetry = calls.reads;
    await click('[data-kstar-trace-retry]');
    await waitFor('original task in trace', () => run(`${query('[data-kstar-trace-stage="task"]')}?.textContent.includes('Original KSTAR task')`));
    pass('trace retry resolves the original task and preserves the review',
      calls.traces.filter(ref => ref.taskId === taskId).length === 2 && calls.reads === reviewReadsBeforeTraceRetry);
    pass('review wording localizes host outcome and attribution', await run(
      `${query('[data-kstar-detail]')}.textContent.includes('执行环节没做到位') && !${query('[data-kstar-detail]')}.textContent.includes('execution_gap')`));
    pass('original expected and actual results are visible', await run(`document.body.textContent.includes('Expected for Met episode') && document.body.textContent.includes('Actual for Met episode')`));

    // Held review read followed by selecting another object must not overwrite
    // the new selection.
    holdReviewPath = ids.met;
    await click(`[data-kstar-episode-id="${ids.notMet}"]`);
    await waitFor('second review loaded', () => run(`${query('[data-kstar-review-state]')}?.textContent === '待确认'`));
    await click(`[data-kstar-episode-id="${ids.met}"]`);
    await waitFor('held review read', () => run(`${query('[data-kstar-review-state]')}?.textContent === '正在读取审阅状态…'`));
    await click(`[data-kstar-episode-id="${ids.notMet}"]`);
    await waitFor('latest object selection', () => run(`${query('[data-kstar-review-state]')}?.textContent === '待确认'`));
    holdReviewPath = null;
    releaseReviewRead?.();
    releaseReviewRead = null;
    await waitFor('late review settled', () => run(`${query('[data-kstar-detail]')}?.textContent.includes('Not met episode')`));
    await new Promise(resolve => setTimeout(resolve, 80));
    pass('late review does not overwrite the selected episode', await run(`${query('[data-kstar-detail]')}?.textContent.includes('Not met episode') && ${query('[data-kstar-review-state]')}?.textContent === '待确认'`));

    // Confirm met: one write, then read the original review back through the owner.
    await click(`[data-kstar-episode-id="${ids.met}"]`);
    await waitFor('met review selection', () => run(`Boolean(${query('[data-kstar-verdict="met"]')})`));
    await click('[data-kstar-verdict="met"]');
    await waitFor('met decision dialog', () => run(`Boolean(${query('[data-kstar-decision-dialog]')})`));
    await run(`(() => { const button = ${query('[data-kstar-decision-confirm]')}; button.click(); button.click(); })()`);
    await waitFor('met receipt', () => run(`Boolean(${query('[data-kstar-review-receipt]')})`));
    const metReview = await load('features/kstar/review-service.ts').readKstarReview(uid, ids.met);
    pass('met decision writes once and reads back confirmed', calls.confirm.filter(call => call.episodeId === ids.met).length === 1 && metReview?.reviewState === 'confirmed' && metReview?.reviewStatus === 'confirmed');
    pass('met receipt is tied to the original review state', await run(`${query('[data-kstar-review-receipt]')}?.textContent.includes('已确认')`));
    pass('accepted review becomes read-only', await run(`!${query('[data-kstar-verdict="met"]')} && Boolean(${query('[data-kstar-review-readonly="terminal"]')})`));

    // A different review with a reason preserves its own record and verdict.
    await click(`[data-kstar-episode-id="${ids.notMet}"]`);
    await waitFor('not-met review selection', () => run(`Boolean(${query('[data-kstar-verdict="not_met"]')})`));
    await click('[data-kstar-verdict="not_met"]');
    await waitFor('not-met reason dialog', () => run(`Boolean(${query('[data-kstar-decision-reason]')})`));
    await setInput('[data-kstar-decision-reason]', 'The actual output was incomplete.');
    await click('[data-kstar-decision-confirm]');
    await waitFor('not-met receipt', () => run(`Boolean(${query('[data-kstar-review-receipt]')})`));
    const notMetReview = await load('features/kstar/review-service.ts').readKstarReview(uid, ids.notMet);
    const metAfterNotMet = await load('features/kstar/review-service.ts').readKstarReview(uid, ids.met);
    pass('not-met writes its own reason and preserves another episode', notMetReview?.reviewState === 'confirmed' && notMetReview?.reason.includes('incomplete') && metAfterNotMet?.reviewState === 'confirmed');

    // Skip is a distinct host disposition: no success as confirmed.
    await click(`[data-kstar-episode-id="${ids.skip}"]`);
    await waitFor('skip review selection', () => run(`Boolean(${query('[data-kstar-verdict="skip"]')})`));
    await click('[data-kstar-verdict="skip"]');
    await waitFor('skip decision dialog', () => run(`Boolean(${query('[data-kstar-decision-dialog]')})`));
    await click('[data-kstar-decision-confirm]');
    await waitFor('skip receipt', () => run(`Boolean(${query('[data-kstar-review-receipt]')})`));
    const skipReview = await load('features/kstar/review-service.ts').readKstarReview(uid, ids.skip);
    pass('skip preserves the skipped disposition', skipReview?.reviewState === 'unknown' && skipReview?.reviewStatus === 'skipped');

    // The host rejects a stale revision even when the review is still pending.
    await click(`[data-kstar-episode-id="${ids.stale}"]`);
    await waitFor('stale review selection', () => run(`Boolean(${query('[data-kstar-verdict="met"]')})`));
    const staleEpisode = await load('features/kstar/episode-store.ts').readKstarEpisode(uid, ids.stale);
    const staleBefore = await load('features/kstar/review-service.ts').readKstarReview(uid, ids.stale);
    await load('features/kstar/review-service.ts').saveKstarReviewRecord(uid, {
      ...staleBefore, actualResult: 'Revised evidence from original store',
    }, staleEpisode.evidenceRefs);
    const confirmBeforeStale = calls.confirm.length;
    await click('[data-kstar-verdict="met"]');
    await waitFor('stale decision dialog', () => run(`Boolean(${query('[data-kstar-decision-dialog]')})`));
    await click('[data-kstar-decision-confirm]');
    await waitFor('stale decision rejected', () => run(`Boolean(${query('[data-kstar-review-error]')})`));
    const staleAfter = await load('features/kstar/review-service.ts').readKstarReview(uid, ids.stale);
    pass('host rejects stale evidence and keeps pending review', calls.confirm.length === confirmBeforeStale + 1
      && staleAfter.reviewState === 'needs_confirmation' && staleAfter.actualResult === 'Revised evidence from original store');
    await waitFor('refreshed review evidence', () => run(`!${query('[data-kstar-decision-dialog]')} && document.body.textContent.includes('Revised evidence from original store')`));

    // A failed original write is followed by a fresh read, not a local success.
    await click(`[data-kstar-episode-id="${ids.fail}"]`);
    await waitFor('failure review selection', () => run(`Boolean(${query('[data-kstar-verdict="met"]')})`));
    failNextConfirm = true;
    await click('[data-kstar-verdict="met"]');
    await waitFor('failure decision dialog', () => run(`Boolean(${query('[data-kstar-decision-dialog]')})`));
    await click('[data-kstar-decision-confirm]');
    await waitFor('failed write and review refresh are settled', () => run(`
      !${query('[data-kstar-review-receipt]')} && Boolean(${query('[data-kstar-review-error]')})
      && ${query(`[data-kstar-episode-id="${ids.empty}"]`)}?.disabled === false
    `));
    const failedReview = await load('features/kstar/review-service.ts').readKstarReview(uid, ids.fail);
    pass('failed write keeps the original pending review and reports failure', failedReview?.reviewState === 'needs_confirmation');

    // Missing review and legacy record are readable but not writable.
    await click(`[data-kstar-episode-id="${ids.empty}"]`);
    await waitFor('missing review selected', () => run(`${query('[data-kstar-review-state]')}?.textContent === '无审阅记录'`));
    pass('missing review exposes no write action', await run(`!${query('[data-kstar-verdict]')}`));
    await click(`[data-kstar-episode-id="${ids.legacy}"]`);
    await waitFor('legacy review selected', () => run(`${query('[data-kstar-review-state]')}?.textContent === '已记录'`));
    pass('legacy review without state exposes no write action', await run(`!${query('[data-kstar-verdict]')}`));

    async function capture(label) {
      const evidence = process.env.COGSEED_KSTAR_EVIDENCE_DIR;
      if (!evidence) return;
      fs.mkdirSync(evidence, { recursive: true });
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const image = await window.webContents.capturePage();
      fs.writeFileSync(path.join(evidence, label + '.png'), image.toPNG());
    }
    await click(`[data-kstar-episode-id="${ids.met}"]`);
    await waitFor('desktop trace', () => run(`Boolean(${query('[data-kstar-trace-stage="task"]')})`));
    await capture('kstar-review-desktop');
    window.setContentSize(760, 720);
    await waitFor('narrow layout', () => run('matchMedia("(max-width: 800px)").matches'));
    await waitFor('horizontal cognition tabs', () => run(`${query('[data-cognition-tab="activity"]')}?.closest('[role="tablist"]').getAttribute('aria-orientation') === 'horizontal'`));
    pass('cognition navigation becomes horizontal on a compact desktop window', true);
    await click('[data-kstar-back]');
    await click(`[data-kstar-episode-id="${ids.fail}"]`);
    await waitFor('narrow review detail', () => run(`Boolean(${query('[data-kstar-review-panel]')})`));
    pass('narrow detail keeps the list out of the flow and focuses Back', await run(`getComputedStyle(${query('.recall-kstar-list')}).display === 'none' && document.activeElement === ${query('[data-kstar-back]')}`));
    await waitFor('narrow review action', () => run(`Boolean(${query('[data-kstar-verdict="met"]')})`));
    await click('[data-kstar-verdict="met"]');
    await waitFor('narrow decision dialog', () => run(`Boolean(${query('[data-kstar-decision-dialog]')})`));
    await capture('kstar-review-narrow');
    await click('[data-kstar-decision-cancel]');
    await click('[data-kstar-back]');
    await waitFor('focus returned to narrow list', () => run(`document.activeElement === ${query(`[data-kstar-episode-id="${ids.fail}"]`)}`));

    // Account generation: a held state read cannot appear in the next account.
    holdReviewPath = ids.fail;
    await click(`[data-kstar-episode-id="${ids.fail}"]`);
    await waitFor('account review hold', () => run(`${query('[data-kstar-review-state]')}?.textContent === '正在读取审阅状态…'`));
    load('features/users.ts').activateUser(otherUid);
    window.webContents.send('hub-account:login-result', { result: 'success' });
    await waitFor('account reset', () => run(`!${query('[data-kstar]')}`));
    holdReviewPath = null;
    releaseReviewRead?.();
    releaseReviewRead = null;
    await new Promise(resolve => setTimeout(resolve, 100));
    pass('account switch drops the old review view', await run(`!${query('[data-kstar]')}`));
    window.destroy();
    console.log(JSON.stringify(report));
    process.exit(report.failed.length ? 1 : 0);
  } catch (error) {
    report.failed.push({ label: 'fixture exception', detail: String(error?.stack || error) });
    console.log(JSON.stringify(report));
    window?.destroy();
    process.exit(1);
  }
}).catch(error => { console.error(error); process.exit(1); });
