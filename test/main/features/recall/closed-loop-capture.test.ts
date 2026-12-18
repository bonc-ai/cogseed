import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { prepareNightlyCandidateInput } from '../../../helpers/nightly-formation-fixture';
import { captureSummaryModelResponse } from '../../../helpers/capture-summary-model';

const mocks = vi.hoisted(() => ({
  configured: true,
  oauthExpired: null as string | null,
  buildRunner: vi.fn(),
  runModel: vi.fn(), runSummary: vi.fn(),
  scheduleBootBackground: vi.fn(), prepareSkillDraft: vi.fn(),
}));

vi.mock('../../../../src/main/features/auth', () => ({
  listEntriesForUser: async () => ({ entries: [] }),
  hasConfiguredModelForUser: () => ({ configured: mocks.configured }),
  getConfiguredModelOAuthExpiredMessageForUser: () => mocks.oauthExpired,
  hasConfiguredModel: () => ({ configured: mocks.configured }),
  getConfiguredModelOAuthExpiredMessage: () => mocks.oauthExpired,
}));
vi.mock('../../../../src/main/model/core-agent/runner', () => ({
  buildRunner: mocks.buildRunner,
}));
vi.mock('../../../../src/main/features/recall/skill-draft-service', () => ({
  prepareRecallSkillDraft: mocks.prepareSkillDraft,
}));
vi.mock('../../../../src/main/util/boot_init', async original => ({
  ...await original<typeof import('../../../../src/main/util/boot_init')>(),
  scheduleBootBackground: mocks.scheduleBootBackground,
  registerDeferred: () => {},
}));

const USER_ID = 'closed-loop-user';
const CONVERSATION_ID = 'closed-loop-conversation';
const messages = [
  {
    id: 'message-user',
    ts: '2026-08-14T08:00:00.000Z',
    from: 'user',
    to: ['commander'],
    text: 'For every schema migration, always prepare and test a rollback plan before deployment.',
  },
  {
    id: 'message-assistant',
    ts: '2026-08-14T08:01:00.000Z',
    from: 'commander',
    to: ['user'],
    text: 'I will make the rollback plan a required release checklist item and verify it before deployment.',
  },
] as const;

let temporaryRoot: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(2026, 7, 15, 3));
  vi.clearAllMocks();
  temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cogseed-closed-loop-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = temporaryRoot;

  (await import('../../../../src/main/features/users')).activateUser(USER_ID);
  mocks.configured = true;
  mocks.oauthExpired = null;
  mocks.buildRunner.mockImplementation(async (options) => ({ runner: { run: options.sessionId.startsWith('memory-summary-') ? mocks.runSummary : mocks.runModel } }));
  mocks.runSummary.mockReset().mockImplementation(captureSummaryModelResponse);
  mocks.scheduleBootBackground.mockImplementation(() => ({
    cancel: vi.fn(),
    promise: Promise.resolve(),
  }));
});

afterEach(async () => {
  vi.useRealTimers();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  await fs.rm(temporaryRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function modules() {
  const [capture, candidates, settings] = await Promise.all([
    import('../../../../src/main/features/recall/capture-service'),
    import('../../../../src/main/features/recall/candidate-service'),
    import('../../../../src/main/features/recall/capture-settings'),
  ]);
  return { capture, candidates, settings };
}

const positiveValue = { eligible: true, reason: 'A reusable migration release understanding',
  evidence: [{ messageId: 'message-user', quote: messages[0].text }] };

const nightlyEnvelope = (judgment: string) => JSON.stringify({
  proposalVersion: 2,
  proposals: [{
    id: 'rollback-rule',
    target: 'ontology',
    explanation: {
      description: judgment,
      value: 'A tested rollback plan makes future migration failures recoverable.',
      summary: 'Migration rollback checks',
      suggestedScope: 'general',
      risk: 'low',
      evidence: ['m1'],
    },
    ontologyChanges: {
      reason: 'Record the migration rollback rule.',
      evidence: ['m1'],
      actions: [{
        intent: 'create', recordId: 'migration-rollback-module', sourceLabel: 'm1',
        record: { kind: 'module', name: 'Migration rollback', description: '', scope: { kind: 'personal' } },
      }],
    },
  }],
});

// Use the original personal-bot Run, claim, terminal and source scope. The
// sweep must discover the missed terminal and queue its own verified capture.
async function missedTurn() {
  const source = await prepareNightlyCandidateInput(USER_ID, {
    judgment: messages[0].text, suggestedType: 'rule', suggestedScope: 'general', sourceRefs: [],
  }, { quote: messages[0].text, terminalText: messages[1].text });
  const proof = source.captureProvenance!;
  const paths = await import('../../../../src/main/features/recall/paths');
  await fs.unlink(paths.recallJsonRecordPath(USER_ID, 'captures', proof.captureId));
  return proof;
}

async function runNightlyProposal() {
  const { capture, candidates, settings } = await modules();
  await settings.updateRecallCaptureSettings(USER_ID, { reviewPolicy: 'manual' });
  const stop = capture.startRecallCaptureOrchestrator();
  try {
    const sweep = await capture.runNightlyCaptureSweep(USER_ID, new Date(2026, 7, 15, 3).toISOString(), await settings.readRecallCaptureSettings(USER_ID));
    expect(sweep, JSON.stringify(sweep)).toMatchObject({ ran: true, queued: 1 });
    if (!sweep.ran || !sweep.receipt?.captureIds.length) throw new Error('Turn capture was not queued');
    expect(sweep.receipt.captureIds).toEqual(sweep.receipt.items.map(item => item.captureId));
    const extracted = await capture.runRecallCapture(USER_ID, sweep.receipt.captureIds[0]);
    return { capture, candidates, extracted, sweep };
  } finally { stop(); }
}

// A single-valued migration policy already exists. A subsequent dated
// assertion create must become a change to this policy during preview.
async function seedMigrationPolicy() {
  const { editCognitionDocument } = await import('../../../../src/main/features/cognition_kernel/store');
  const moduleId = 'migration-rollback-module';
  const base = { version: 1, status: 'active', access: 'task', createdAt: null, updatedAt: null,
    source: { kind: 'user', label: 'Previous migration policy' } };
  const definition = { ...base, moduleId, kind: 'definition', description: '', subjectTypes: [], objectTypes: [],
    cardinality: 'one', cardinalityAnchor: 'subject' };
  const prior = { kind: 'assertion', moduleId, subjectId: 'migration', definitionId: 'policy',
    object: { kind: 'literal', valueType: 'text', value: 'Prepare a plan.' },
    validity: { from: '2026-01-01', until: null, precision: 'day', timezone: 'UTC' } };
  await editCognitionDocument(USER_ID, draft => {
    draft.ontology = { schemaVersion: 1, ownerId: USER_ID, revision: 1, history: [], receipts: {}, records: {
      [moduleId]: { ...base, kind: 'module', id: moduleId, name: 'Migration', description: '', scope: { kind: 'personal' } },
      process: { ...definition, id: 'process', name: 'Process', definitionKind: 'type', valueType: 'entity' },
      migration: { ...base, moduleId, kind: 'entity', id: 'migration', typeId: 'process', name: 'Migration',
        description: '', aliases: [], identityStatus: 'confirmed' },
      policy: { ...definition, id: 'policy', name: 'Policy', definitionKind: 'attribute', valueType: 'text' },
      prior: { ...base, ...prior, id: 'prior' },
    } };
  });
  return { ...prior, object: { ...prior.object, value: messages[0].text }, validity: { ...prior.validity, from: '2026-08-14' } };
}

describe('Recall nightly extraction closed loop', () => {
  it('turns a versioned nightly proposal into a pending ontology candidate', async () => {
    const proof = await missedTurn();
    mocks.runModel.mockResolvedValueOnce({ text: JSON.stringify({ ...positiveValue, evidence: [{ messageId: proof.messageIds[0], quote: messages[0].text }] }), meta: {} })
      .mockResolvedValueOnce({ text: nightlyEnvelope('Always prepare and test a rollback plan before deploying a schema migration.'), meta: {} });
    const { candidates, extracted } = await runNightlyProposal();
    expect(extracted, JSON.stringify({ reason: extracted.reasonCode, error: extracted.errorCode })).toMatchObject({ status: 'review_ready', candidateIds: [expect.any(String)] });
    const [candidate] = await candidates.listRecallCandidates(USER_ID);
    expect(candidate).toMatchObject({
      status: 'pending_review',
      proposalTarget: 'ontology',
      suggestedType: 'cognition',
      suggestedAction: 'create',
      judgment: 'Always prepare and test a rollback plan before deploying a schema migration.',
    });
    expect(candidate.ontologyFormation?.actions?.length).toBe(1);
    expect(candidate.captureProvenance).toMatchObject({ pipeline: 'conversation_turn', sourceOrigin: proof.sourceOrigin });
    expect(candidate.scopePolicy?.agentIds).toEqual([proof.sourceOrigin!.assistantId]);
    // Check the actual extraction request, not unrelated prompt text in the module.
    // Four extraction safeguards adapted from Mem0 abb81c8.
    const extraction = mocks.buildRunner.mock.calls.find(([options]) => options.sessionId.startsWith('memory-extract-'));
    expect(extraction).toBeDefined();
    const prompt = extraction![0].systemPrompt;
    expect(prompt, '通读整段防首题主导').toContain('Read the whole conversation including later corrections, conditions, negations and unresolved questions');
    expect(prompt).toContain('Cover every supported topic once');
    expect(prompt, '相对时间锚定消息时间戳').toContain('anchor it against the message timestamp and write the resolved absolute date into explanation.description');
    expect(prompt, '保留明确否定与变化').toContain('Preserve explicit negation and reversal');
    expect(prompt, '历史陈述不足以推断当前状态').toContain('A historical statement alone does not establish the current state');
    expect(prompt, '转变记新旧两态').toContain('record B as the current state and note the superseded prior state A');
    expect(mocks.prepareSkillDraft).not.toHaveBeenCalled();
  });


  it.each([
    ['selector', 'module'], ['opposite literal', 'module'],
    ['opposite literal', 'dated assertion'], ['opposite literal', 'correct'], ['selector', 'correct'], ['selector', 'change'],
  ])('checks and stores the same turn rule body, holding conflicts (%s with %s)', async (mode, companion) => {
    await (await import('../../../../src/main/features/cognition_migration')).ensureUnifiedCompatibilityForWrite(USER_ID);
    const proof = await missedTurn();
    const body = messages[0].text;
    const opposite = 'Never prepare or test a rollback plan before deployment.';
    const envelope = JSON.parse(nightlyEnvelope(body));
    if (companion !== 'module') {
      const next = await seedMigrationPolicy();
      envelope.proposals[0].ontologyChanges.actions[0] = companion === 'dated assertion'
        ? { intent: 'create', recordId: 'next', sourceLabel: 'm1', record: next }
        : { intent: companion, recordId: 'prior', sourceLabel: 'm1', expectedVersion: 1, object: next.object,
          ...(companion === 'change' ? { effectiveFrom: next.validity.from } : {}) };
    }
    const contract = { strength: 'required', condition: null, effect: { kind: 'note' }, exception: '' };
    envelope.proposals[0].ontologyChanges.actions.push({
      intent: 'create', recordId: 'rollback', sourceLabel: 'm1',
      record: { kind: 'rule', moduleId: 'migration-rollback-module', name: 'Rollback plan',
        ...contract, strength: 'default', access: 'owner_only',
        ...(mode === 'selector' ? { requirementSource: 'explanation.description' } : { requirement: opposite }) },
    });
    const evidence = [{ label: 'm1', quote: body }];
    let assessed;
    mocks.runModel.mockResolvedValueOnce({ text: JSON.stringify({ ...positiveValue,
      evidence: [{ messageId: proof.messageIds[0], quote: body }] }), meta: {} })
      .mockResolvedValueOnce({ text: JSON.stringify(envelope), meta: {} })
      .mockImplementationOnce(async ({ message }) => {
        assessed = JSON.parse(message).candidates[0];
        // Even a false positive from the evaluator must not certify conflicting bodies.
        return { text: JSON.stringify({ assessments: [{ index: assessed.index, uncertaintyDisposition: 'none',
          checks: { supported: true, noUnsupportedClaims: true, scopePreserved: true,
            finalDecisionPreserved: true, priorContentPreserved: true, evidence },
          sourceRuleConclusions: [{ recordId: 'rollback', status: 'resolved', expectedContract: contract,
            topicEvidence: evidence, fieldEvidence: { strength: evidence, condition: [], effect: [], exception: [] } }] }] }), meta: {} };
      });
    const { candidates, extracted } = await runNightlyProposal();
    expect(extracted, extracted.reasonCode).toMatchObject({ status: 'review_ready', candidateIds: [expect.any(String)] });
    const [candidate] = await candidates.listRecallCandidates(USER_ID);
    const prompt = mocks.buildRunner.mock.calls.find(([options]) => options.sessionId.startsWith('memory-extract-'))![0].systemPrompt;
    expect(prompt).toContain('"requirementSource":"explanation.description"');
    const requirement = mode === 'selector' ? body : opposite;
    expect(assessed.ruleSourceRequests).toMatchObject([{ recordId: 'rollback', requirement }]);
    expect(assessed.candidate.ontologyChanges.actions[1].record).toMatchObject({ requirement });
    expect(JSON.stringify(assessed)).not.toContain('requirementSource');
    expect(candidate.judgment).toBe(body);
    if (companion !== 'module') {
      expect(candidate.ontologyFormation?.actions[0]).toMatchObject({
        intent: companion === 'correct' ? 'correct' : 'change', recordId: 'prior', expectedVersion: 1,
      });
    }
    expect(candidate.ontologyFormation?.actions[1]).toMatchObject({ record: { ...contract, requirement } });
    expect(candidate.ontologyFormation?.previewChanges.find(row => row.recordId === 'rollback')?.after)
      .toMatchObject({ ...contract, requirement });
    const certificate = extracted.formationCheckpoint?.groups[0].ruleSourceAssessment;
    if (mode === 'selector') {
      expect(certificate?.resultingContracts).toEqual([{ recordId: 'rollback', ...contract }]);
      expect(candidate.uncertainty).toBeUndefined();
    } else {
      expect(certificate).toBeUndefined();
      const { t } = await import('../../../../src/main/i18n');
      expect(candidate.uncertainty).toBe(t('cognition.capture.rule_body_mismatch'));
      expect(candidate.ontologyFormation?.blockedReasons).toContain('turn_rule_body_mismatch');
      // Clearing a warning alone cannot reconcile opposite rule text.
      const edited = await candidates.updateRecallCandidate(USER_ID, candidate.id, { ...candidate, uncertainty: undefined });
      expect(edited.uncertainty).toBeUndefined();
      await expect(candidates.confirmRecallOntologyCandidate(USER_ID, candidate.id))
        .rejects.toMatchObject({ code: 'ontology_meaning_unresolved' });
    }
  });

  it('only resolves an explicit unambiguous new prose rule and keeps sibling facts and literal rules intact', async () => {
    const { capture } = await modules();
    const { readOntologyFormationDocument } = await import('../../../../src/main/features/recall/ontology-formation');
    const doc = readOntologyFormationDocument(USER_ID);
    const body = messages[0].text;
    const base = JSON.parse(nightlyEnvelope(body)).proposals[0];
    const create = (recordId, record) => ({ intent: 'create', recordId, sourceLabel: 'm1', record });
    const record = { kind: 'rule', moduleId: 'module', name: 'Migration', strength: 'required',
      condition: null, effect: { kind: 'note' }, exception: '' };
    const selector = { requirementSource: 'explanation.description' };
    const rule = create('rule', { ...record, ...selector });
    const assertion = create('fact', { kind: 'assertion', moduleId: 'module', subjectId: 'user', definitionId: 'fact-type',
      object: { kind: 'literal', valueType: 'text', value: body }, validity: { from: null, until: null, precision: 'day', timezone: 'UTC' } });
    const proposal = (id, actions, refs = []) => ({ ...base, id, ontologyChanges: { ...base.ontologyChanges, actions, refs } });
    const literal = create('literal', { ...record, requirement: body });
    const proposals = [
      proposal('both', [assertion, rule]), proposal('fact', [assertion]), proposal('literal', [literal]),
      proposal('conflict', [create('other', { ...rule.record, requirement: 'Never test rollback.' })]),
      proposal('ambiguous', [rule, literal]), proposal('linked', [rule], [{ moduleId: 'module', recordId: 'rule', versionPolicy: 'current' }]),
      proposal('update', [{ intent: 'update', recordId: 'rule', expectedVersion: 1, sourceLabel: 'm1', patch: selector }]),
      proposal('typed', [create('r', { ...rule.record, effect: { kind: 'required_section', name: 'Plan' } })]),
      proposal('condition', [create('r', { ...rule.record, condition: { kind: 'task', field: 'purpose', equals: 'release' } })]),
      proposal('foreign', [create('r', { ...rule.record, requirementSource: 'cognition_body' })]),
      proposal('nonrule', [create('fact', { ...assertion.record, ...selector })]),
    ];
    const parsed = capture.parseRecallCaptureResult(JSON.stringify({ proposalVersion: 2, proposals }), new Set(['m1']), true, doc);
    expect(parsed.candidates.map(candidate => candidate.formationProposalId)).toEqual(['both', 'fact', 'literal']);
    expect(parsed.candidates.map(candidate => candidate.ontologyChanges)).toEqual([
      { ...proposals[0].ontologyChanges, actions: [assertion, create('rule', { ...record, requirement: body })] },
      proposals[1].ontologyChanges, proposals[2].ontologyChanges,
    ]);
  });

  it('never extracts when the value judgment declines', async () => {
    await missedTurn();
    mocks.runModel.mockResolvedValueOnce({ text: JSON.stringify({ eligible: false, reason: 'ordinary operation receipt', evidence: [] }), meta: {} });
    const { candidates, extracted } = await runNightlyProposal();
    expect(extracted).toMatchObject({ status: 'no_candidate', visibility: 'internal', candidateIds: [] });
    expect(await candidates.listRecallCandidates(USER_ID)).toEqual([]);
    expect(mocks.runModel).toHaveBeenCalledTimes(1);
  });

  it('filters a task-local operation receipt even when extraction adds reusable wording', async () => {
    const proof = await missedTurn();
    mocks.runModel.mockResolvedValueOnce({ text: JSON.stringify({ ...positiveValue, evidence: [{ messageId: proof.messageIds[0], quote: messages[0].text }] }), meta: {} })
      .mockResolvedValueOnce({ text: nightlyEnvelope('成功使用模板完成任务。'), meta: {} });
    const { candidates, extracted } = await runNightlyProposal();
    expect(extracted).toMatchObject({ status: 'no_candidate', visibility: 'internal', candidateIds: [] });
    expect(await candidates.listRecallCandidates(USER_ID)).toEqual([]);
  });
});


async function seedUnverifiedTurn() {
  const store = await import('../../../../src/main/features/recall/store');
  const now = new Date().toISOString();
  return store.updateRecallJsonRecord(USER_ID, 'captures', 'capture-turn-nightly', () => ({
    schemaVersion: 1,
    taxonomyVersion: 2,
    ownerId: USER_ID,
    id: 'capture-turn-nightly',
    conversationId: CONVERSATION_ID,
    terminalRunId: 'run-turn-nightly',
    anchorMessageId: messages[0].id,
    messageIds: messages.map(message => message.id),
    status: 'failed',
    visibility: 'visible',
    screeningStatus: 'qualified',
    executionPolicy: 'turn',
    reviewDay: '2026-08-14',
    attempt: 1,
    candidateIds: [],
    createdAt: now,
    updatedAt: now,
  }));
}

async function runSweepForTurnDay() {
  const { capture, settings } = await modules();
  return capture.runNightlyCaptureSweep(
    USER_ID,
    new Date(2026, 7, 15, 3).toISOString(),
    await settings.readRecallCaptureSettings(USER_ID),
    undefined,
    {
      manual: true,
      reviewDay: {
        key: '2026-08-14',
        start: new Date(2026, 7, 14, 0, 0, 0),
        end: new Date(2026, 7, 15, 0, 0, 0),
      },
    },
  );
}

describe('Recall turn capture nightly reconciliation', () => {
  it('PR327 reconcile: does not re-admit messages settled by a historical turn capture', async () => {
    const proof = await missedTurn();
    const store = await import('../../../../src/main/features/recall/store');
    const origin = proof.sourceOrigin!;
    await store.writeRecallJsonRecord(USER_ID, 'captures', proof.captureId, {
      schemaVersion: 1, taxonomyVersion: 2, ownerId: USER_ID, id: proof.captureId,
      conversationId: origin.conversationId, terminalRunId: origin.runId, anchorMessageId: proof.messageIds[0],
      messageIds: proof.messageIds, sourceOrigin: origin, status: 'completed', visibility: 'visible',
      screeningStatus: 'qualified', executionPolicy: 'turn', reviewDay: '2026-08-14', attempt: 1,
      candidateIds: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const run = await runSweepForTurnDay();
    expect(run.ran).toBe(true);
    if (!run.ran) return;
    const paths = await import('../../../../src/main/features/recall/paths');
    const directory = path.dirname(paths.recallJsonRecordPath(USER_ID, 'captures', 'placeholder'));
    const captures = (await fs.readdir(directory)).filter(name => name.endsWith('.json'));
    expect(captures).toEqual([proof.captureId + '.json']);
    expect(run.receipt?.candidateIds).toEqual([]);
  });

  it('PR327 reconcile: holds an unapproved failed turn with no source identity instead of retrying owner-wide', async () => {
    await seedUnverifiedTurn();
    const run = await runSweepForTurnDay();
    expect(run.ran).toBe(true);
    if (!run.ran) return;
    expect(run.retried).toBe(0);
    const capture = await import('../../../../src/main/features/recall/capture-service');
    await expect(capture.readRecallCapture(USER_ID, 'capture-turn-nightly')).resolves.toMatchObject({
      status: 'failed',
    });
  });
});
