import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { captureSummaryModelResponse } from '../../../helpers/capture-summary-model';

const mocks = vi.hoisted(() => ({
  configured: true,
  oauthExpired: null as string | null,
  getMessages: vi.fn(),
  getMessagesPage: vi.fn(),
  getConversation: vi.fn(),
  listConversations: vi.fn(),
  buildRunner: vi.fn(),
  runModel: vi.fn(),
  runSummary: vi.fn(),
  scheduleBootBackground: vi.fn(),
  prepareSkillDraft: vi.fn(),
}));

vi.mock('../../../../src/main/features/auth', () => ({
  listEntriesForUser: async () => ({ entries: [] }),
  hasConfiguredModelForUser: () => ({ configured: mocks.configured }),
  getConfiguredModelOAuthExpiredMessageForUser: () => mocks.oauthExpired,
  hasConfiguredModel: () => ({ configured: mocks.configured }),
  getConfiguredModelOAuthExpiredMessage: () => mocks.oauthExpired,
}));
vi.mock('../../../../src/main/features/chats', () => ({
  getMessages: mocks.getMessages,
  getMessagesPage: mocks.getMessagesPage,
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
vi.mock('../../../../src/main/features/recall/asset-title-suggestion', () => ({
  suggestAbilityAssetTitle: async () => ({ title: 'DFT 与 DTFT 区分' }),
}));
vi.mock('../../../../src/main/features/kb_embed', () => ({
  embedQuery: async (text: string) => {
    let hash = 2166136261;
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return Array.from({ length: 512 }, (_, index) => Math.sin(hash + index * 0.618) * 0.1);
  },
}));

const USER_ID = 'ordinary-chat-user';
const CONVERSATION_ID = 'ordinary-chat-conversation';
const messages = [
  {
    id: 'message-user',
    ts: '2026-12-02T01:00:00.000Z',
    from: 'user',
    to: ['commander'],
    text: 'DFT 和 DTFT 的区别是什么？',
  },
  {
    id: 'message-assistant',
    ts: '2026-12-02T01:00:01.000Z',
    from: 'commander',
    to: ['user'],
    text: 'DFT 是离散傅里叶变换，DTFT 是离散时间傅里叶变换；前者频域连续、时域离散，后者频域周期、时域离散。',
  },
] as const;

const positiveValue = {
  eligible: true,
  reason: 'A reusable distinction between DFT and DTFT',
  evidence: [{ messageId: 'message-user', quote: messages[0].text }],
};

const proposalEnvelope = JSON.stringify({
  proposalVersion: 2,
  proposals: [{
    id: 'dft-dtft-rule',
    target: 'ontology',
    explanation: {
      description: 'DFT 与 DTFT 的时频域区别。',
      value: '解释离散变换概念时能直接复用。',
      summary: 'DFT 与 DTFT 区分',
      suggestedScope: 'general',
      risk: 'low',
      evidence: ['m1'],
    },
    ontologyChanges: {
      reason: '把这次解释沉淀成可复用概念。',
      evidence: ['m1'],
      actions: [{
        intent: 'create',
        recordId: 'dft-dtft-module',
        sourceLabel: 'm1',
        record: { kind: 'module', name: '信号与变换', description: '', scope: { kind: 'personal' } },
      }],
    },
  }],
});

let temporaryRoot: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cogseed-ordinary-chat-candidate-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = temporaryRoot;

  mocks.configured = true;
  mocks.oauthExpired = null;
  mocks.getMessages.mockResolvedValue(messages);
  mocks.getMessagesPage.mockResolvedValue({ history: messages, nextCursor: null });
  mocks.getConversation.mockResolvedValue({ conversation_id: CONVERSATION_ID, title: 'DFT 与 DTFT' });
  mocks.listConversations.mockResolvedValue([{
    conversation_id: CONVERSATION_ID,
    title: 'DFT 与 DTFT',
    updated_at: messages[1].ts,
  }]);
  mocks.buildRunner.mockImplementation(async (options) => ({
    runner: { run: options.sessionId.startsWith('memory-summary-') ? mocks.runSummary : mocks.runModel },
  }));
  mocks.runSummary.mockReset().mockImplementation(captureSummaryModelResponse);
  mocks.scheduleBootBackground.mockImplementation(() => ({
    cancel: vi.fn(),
    promise: Promise.resolve(),
  }));
  mocks.prepareSkillDraft.mockReset();
});

afterEach(async () => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  await fs.rm(temporaryRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('普通聊天回合候选闭环', () => {
  it('captures a completed ordinary chat and writes ontology only after approval', async () => {
    mocks.runModel
      .mockResolvedValueOnce({ text: JSON.stringify(positiveValue), meta: {} })
      .mockResolvedValueOnce({ text: proposalEnvelope, meta: {} });

    const layout = await import('../../../../src/main/util/project-layout');
    const messageFile = layout.conversationMessageReadFile(USER_ID, CONVERSATION_ID);
    await fs.mkdir(path.dirname(messageFile), { recursive: true });
    await fs.writeFile(messageFile, messages.map(message => JSON.stringify(message)).join('\n') + '\n');

    const closure = await import('../../../../src/main/features/kstar/task-closure');
    const inference = async (_userId: string, episode: any) => ({
      review: {
        expectedResult: episode.t.userGoal,
        actualResult: '解释已给出。',
        deltaR: 'unknown' as const,
        deltaA: 'unknown' as const,
        outcome: 'unclear' as const,
        attribution: 'unclear' as const,
        reason: '普通问答，没有任务预期差。',
        confidence: 0,
        evidenceRefs: episode.evidenceRefs,
      },
      reviewState: 'unknown' as const,
      inferenceMethod: 'deterministic' as const,
      needsConfirmation: false,
    });
    await closure.captureDesktopConversationKstarClosure({
      userId: USER_ID,
      runId: 'run-ordinary-e2e',
      conversationId: CONVERSATION_ID,
      status: 'completed',
      startedAtMs: Date.now() - 1_000,
      finishedAtMs: Date.now(),
      messages: messages.map(message => ({ ...message })),
      inferReview: inference,
    });

    const paths = await import('../../../../src/main/features/recall/paths');
    const captureDir = path.dirname(paths.recallJsonRecordPath(USER_ID, 'captures', 'placeholder'));
    const [captureFile] = (await fs.readdir(captureDir)).filter(name => name.endsWith('.json'));
    expect(captureFile).toBeTruthy();
    const captureId = captureFile!.replace(/\.json$/, '');

    const captureService = await import('../../../../src/main/features/recall/capture-service');
    await expect(captureService.readRecallCapture(USER_ID, captureId)).resolves.toMatchObject({
      executionPolicy: 'turn',
      status: 'queued',
    });

    const extracted = await captureService.runRecallCapture(USER_ID, captureId);
    expect(extracted).toMatchObject({
      status: 'review_ready',
      candidateIds: [expect.any(String)],
    });

    const candidates = await import('../../../../src/main/features/recall/candidate-service');
    const [candidate] = await candidates.listRecallCandidates(USER_ID);
    expect(candidate).toMatchObject({
      status: 'pending_review',
      proposalTarget: 'ontology',
      captureProvenance: { pipeline: 'conversation_turn' },
    });

    const ontology = await import('../../../../src/main/features/cognition/ontology/service');
    const beforeApproval = ontology.readOntologyDocument(USER_ID).revision;
    expect(beforeApproval).toBe(0);

    await captureService.promoteRecallCaptureCandidate(USER_ID, candidate.id);
    const approved = ontology.readOntologyDocument(USER_ID);
    expect(approved.revision).toBeGreaterThan(beforeApproval);
    expect(Object.values(approved.records).some(record => record.kind === 'module' && record.name === '信号与变换')).toBe(true);
  });
});