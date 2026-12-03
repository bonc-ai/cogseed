import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { captureSummaryModelResponse } from '../../../helpers/capture-summary-model';

const mocks = vi.hoisted(() => ({
  configured: true,
  oauthExpired: null as string | null,
  getMessages: vi.fn(), getMessagesPage: vi.fn(), listConversations: vi.fn(),
  getConversation: vi.fn(),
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
vi.mock('../../../../src/main/features/chats', () => ({
  getMessages: mocks.getMessages, getMessagesPage: mocks.getMessagesPage,
  getConversation: mocks.getConversation,
  listConversations: mocks.listConversations,
}));
vi.mock('../../../../src/main/model/core-agent/runner', () => ({
  buildRunner: mocks.buildRunner,
}));
vi.mock('../../../../src/main/features/group_chat/bus', () => ({
  isQuiescent: () => true,
  subscribeTaskTerminals: () => () => {},
}));
vi.mock('../../../../src/main/features/recall/skill-draft-service', () => ({
  prepareRecallSkillDraft: mocks.prepareSkillDraft,
}));
vi.mock('../../../../src/main/util/boot_init', () => ({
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

  mocks.configured = true;
  mocks.oauthExpired = null;
  mocks.getMessages.mockResolvedValue(messages);
  mocks.getMessagesPage.mockResolvedValue({ history: messages, nextCursor: null });
  mocks.listConversations.mockResolvedValue([{ conversation_id: CONVERSATION_ID, title: 'Migration', updated_at: messages[1].ts }]);
  mocks.getConversation.mockResolvedValue({
    conversation_id: CONVERSATION_ID,
    title: 'Synthetic migration discussion',
    space_id: 'workspace-closed-loop',
  });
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

async function runNightlyProposal() {
  const { capture, candidates, settings } = await modules();
  await settings.updateRecallCaptureSettings(USER_ID, { reviewPolicy: 'manual' });
  const stop = capture.startRecallCaptureOrchestrator();
  try {
    const sweep = await capture.runNightlyCaptureSweep(USER_ID, new Date(2026, 7, 15, 3).toISOString(), await settings.readRecallCaptureSettings(USER_ID));
    const paths = await import('../../../../src/main/features/recall/paths');
    const directory = path.dirname(paths.recallJsonRecordPath(USER_ID, 'captures', 'placeholder'));
    const [name] = await fs.readdir(directory);
    const extracted = await capture.runRecallCapture(USER_ID, name.replace(/\.json$/, ''));
    return { capture, candidates, extracted, sweep };
  } finally { stop(); }
}

describe('Recall nightly extraction closed loop', () => {
  it('turns a versioned nightly proposal into a pending ontology candidate', async () => {
    mocks.getConversation.mockResolvedValue({ conversation_id: CONVERSATION_ID, title: 'Synthetic migration discussion' });
    mocks.runModel.mockResolvedValueOnce({ text: JSON.stringify(positiveValue), meta: {} })
      .mockResolvedValueOnce({ text: nightlyEnvelope('Always prepare and test a rollback plan before deploying a schema migration.'), meta: {} });
    const { candidates, extracted } = await runNightlyProposal();
    expect(extracted).toMatchObject({ status: 'review_ready', candidateIds: [expect.any(String)] });
    const [candidate] = await candidates.listRecallCandidates(USER_ID);
    expect(candidate).toMatchObject({
      status: 'pending_review',
      proposalTarget: 'ontology',
      suggestedType: 'cognition',
      suggestedAction: 'create',
      judgment: 'Always prepare and test a rollback plan before deploying a schema migration.',
    });
    expect(candidate.ontologyFormation?.actions?.length).toBe(1);
    expect(candidate.captureProvenance?.pipeline).toBe('nightly_conversation');
    expect(mocks.buildRunner.mock.calls.map(call => call[0].sessionId)).toContainEqual(expect.stringMatching(/^memory-extract-/));
    expect(mocks.prepareSkillDraft).not.toHaveBeenCalled();
  });


  it('never extracts when the value judgment declines', async () => {
    mocks.runModel.mockResolvedValueOnce({ text: JSON.stringify({ eligible: false, reason: 'ordinary operation receipt', evidence: [] }), meta: {} });
    const { candidates, extracted } = await runNightlyProposal();
    expect(extracted).toMatchObject({ status: 'no_candidate', visibility: 'internal', candidateIds: [] });
    expect(await candidates.listRecallCandidates(USER_ID)).toEqual([]);
    expect(mocks.runModel).toHaveBeenCalledTimes(1);
  });

  it('filters a task-local operation receipt even when extraction adds reusable wording', async () => {
    mocks.runModel.mockResolvedValueOnce({ text: JSON.stringify(positiveValue), meta: {} })
      .mockResolvedValueOnce({ text: nightlyEnvelope('成功使用模板完成任务。'), meta: {} });
    const { candidates, extracted } = await runNightlyProposal();
    expect(extracted).toMatchObject({ status: 'no_candidate', visibility: 'internal', candidateIds: [] });
    expect(await candidates.listRecallCandidates(USER_ID)).toEqual([]);
  });
});

async function seedTurnCapture(status: 'completed' | 'failed') {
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
    status,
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
  it('does not admit nightly work for messages already settled by a turn capture', async () => {
    await seedTurnCapture('completed');
    const run = await runSweepForTurnDay();
    expect(run.ran).toBe(true);
    if (!run.ran) return;
    const paths = await import('../../../../src/main/features/recall/paths');
    const directory = path.dirname(paths.recallJsonRecordPath(USER_ID, 'captures', 'placeholder'));
    const captures = (await fs.readdir(directory)).filter(name => name.endsWith('.json'));
    expect(captures).toEqual(['capture-turn-nightly.json']);
    expect(run.receipt?.candidateIds).toEqual([]);
  });

  it('retries a failed turn capture during the nightly sweep', async () => {
    await seedTurnCapture('failed');
    const run = await runSweepForTurnDay();
    expect(run.ran).toBe(true);
    if (!run.ran) return;
    expect(run.retried).toBeGreaterThan(0);
    const capture = await import('../../../../src/main/features/recall/capture-service');
    await expect(capture.readRecallCapture(USER_ID, 'capture-turn-nightly')).resolves.toMatchObject({
      status: 'queued',
    });
  });
});
