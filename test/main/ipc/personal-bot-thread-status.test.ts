/** W01-A: the real personal_bot.thread_status IPC boundary and its shared contract. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { trustedIpcSender } from '../../helpers/trusted-ipc-sender';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => os.tmpdir() },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  shell: {},
  systemPreferences: { getMediaAccessStatus: () => 'granted', askForMediaAccess: async () => true },
}));
vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  logFromRenderer: vi.fn(),
}));
vi.mock('../../../src/main/ipc/local_agents', () => ({ invokeHandlers: {} }));
vi.mock('../../../src/main/features/contacts/presence', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/main/features/contacts/presence')>(),
  startPresenceHeartbeat: () => () => {},
}));
vi.mock('../../../src/main/features/a2a/relay-pump', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/main/features/a2a/relay-pump')>(),
  startRelayPump: () => () => {},
}));

const UID = 'w01-thread-status-user';
const OTHER_UID = 'w01-thread-status-other-user';

let root: string;
let previousRoot: string | undefined;
let invoke: (event: unknown, request: unknown) => Promise<unknown>;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-thread-status-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  vi.clearAllMocks();
  (await import('../../../src/main/features/users')).activateUser(UID);
  (await import('../../../src/main/ipc/index')).register();
  const { ipcMain } = await import('electron');
  const matching = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === 'cogseed.invoke');
  if (!matching) throw new Error('Original cogseed.invoke handler not registered');
  invoke = matching[1] as typeof invoke;
});

afterEach(async () => {
  try {
    await drainMainRuntimeForTest(UID, OTHER_UID);
    (await import('../../../src/main/util/boot_init'))._resetForTests();
  } finally {
    vi.restoreAllMocks();
    if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
    else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function call(channel: string, payload: Record<string, unknown>) {
  return invoke({ sender: trustedIpcSender() }, { channel, payload });
}

async function createPin(requestId: string): Promise<{ assistantId: string; cid: string }> {
  const agents = await import('../../../src/main/features/agents');
  const assistant = await agents.createPersonalAssistantForUser(UID, { name: `Status ${requestId}` });
  if (!assistant) throw new Error('assistant fixture creation failed');
  const pin = await call('personal_bot.thread_pin', {
    requestId,
    target: { kind: 'new-work', assistantId: assistant.agent_id, spaceId: null },
    content: 'status body',
  });
  expect(pin).toMatchObject({ ok: true, requestId, cid: expect.any(String) });
  return { assistantId: assistant.agent_id, cid: (pin as { cid: string }).cid };
}

it('returns the legacy empty success envelope for an unknown pin without inventing a receipt', async () => {
  expect(await call('personal_bot.thread_status', { requestId: 'missing-status' })).toEqual({ ok: true });
});

it('returns the pinned receipt with the original wire fields and no invented attachment state', async () => {
  const { assistantId, cid } = await createPin('status-pinned');
  const status = await call('personal_bot.thread_status', { requestId: 'status-pinned' });
  expect(status).toEqual({
    ok: true,
    requestId: 'status-pinned',
    cid,
    fingerprint: expect.any(String),
    target: { kind: 'new-work', assistantId, spaceId: null },
    created: false,
    attachments: [],
    claim: null,
  });
});

it('keeps accepted claim fields and accepts a legacy extra request field', async () => {
  const { cid } = await createPin('status-claim-pin');
  const group = await import('../../../src/main/features/group_chat');
  const payloadHash = group.submitPayloadFingerprint({ cid, text: 'status body' });
  await group._writeSubmitClaim(UID, cid, 'status-claim-pin', {
    version: 1,
    request_id: 'status-claim-pin',
    payload_hash: payloadHash,
    state: 'accepted',
    updated_at: new Date().toISOString(),
    run_id: 'run-status',
    message_id: 'msg-status',
    recipient_ids: ['status-agent'],
    dispatch_turn_ids: { 'status-agent': 'turn-status' },
  });

  const status = await call('personal_bot.thread_status', {
    requestId: 'status-claim-pin',
    legacy_request_field: 'keep-me',
  });
  expect(status).toMatchObject({
    ok: true,
    requestId: 'status-claim-pin',
    cid,
    claim: {
      state: 'accepted',
      runId: 'run-status',
      messageId: 'msg-status',
      recipientIds: ['status-agent'],
      dispatchTurnIds: { 'status-agent': 'turn-status' },
    },
  });
});

it('recovers only the Runtime outcome attached to the exact accepted message and run', async () => {
  const requestId = 'status-native-run';
  const { assistantId, cid } = await createPin(requestId);
  const group = await import('../../../src/main/features/group_chat');
  const runs = await import('../../../src/main/features/group_chat/run_store');
  const tasks = await import('../../../src/main/features/cogseed_backend/task-store');
  const run = await runs.createRun({ uid: UID, cid, submittedText: 'status body',
    memberAgentIds: [], mentionAgentIds: [], externalAgentIds: [] });
  if (!run) throw new Error('missing fixture run');
  await runs.finalizeRun(UID, cid, run.run_id);
  const messageId = 'msg-exact-status';
  await group._writeSubmitClaim(UID, cid, requestId, {
    version: 1, request_id: requestId, state: 'accepted', updated_at: new Date().toISOString(),
    payload_hash: group.submitPayloadFingerprint({ cid, text: 'status body' }),
    run_id: run.run_id, message_id: messageId, recipient_ids: [assistantId], dispatch_turn_ids: {},
  });
  const nativeTask = async (sourceMessageId: string, status: 'completed' | 'failed') => {
    const { task } = await tasks.createCogSeedTask(UID, {
      requestId: `req-followup-${sourceMessageId}`, task: 'synthetic work',
      conversationId: cid, agentId: assistantId, groupChatRunId: run.run_id, groupChatSourceMessageId: sourceMessageId,
      executionKind: 'cogseed-native',
    });
    await tasks.updateCogSeedTask(UID, task.taskId, current => ({ ...current, status }));
  };
  await nativeTask('msg-nearby-status', 'completed');
  expect(await call('personal_bot.thread_status', { requestId })).not.toHaveProperty('runStatus');
  await nativeTask(messageId, 'failed');
  expect(await call('personal_bot.thread_status', { requestId })).toMatchObject({
    ok: true, cid, requestId, runStatus: 'failed', claim: { runId: run.run_id, messageId },
  });
});

it('preserves optional and legacy extra fields in the shared result contract', async () => {
  const { personalBotThreadStatusContract } = await import('../../../src/shared/personal-bot-thread-contract');
  const parsed = personalBotThreadStatusContract.result.parse({
    requestId: 'r',
    cid: 'c',
    fingerprint: 'f',
    target: { kind: 'new-work', assistantId: 'a', spaceId: null, legacy_target: 'keep-target' },
    created: true,
    attachments: [],
    attachmentState: 'pending',
    claim: {
      state: 'accepted', runId: 'run', messageId: 'msg', recipientIds: ['a'],
      dispatchTurnIds: { a: 'turn' }, legacy_claim: 'keep-claim',
    },
    legacy_receipt: 'keep-receipt',
  });
  expect(parsed).not.toBeNull();
  const row = parsed as any;
  expect(row.attachmentState).toBe('pending');
  expect(row.legacy_receipt).toBe('keep-receipt');
  expect(row.target.legacy_target).toBe('keep-target');
  expect(row.claim.legacy_claim).toBe('keep-claim');
  expect(personalBotThreadStatusContract.result.parse(null)).toBeNull();
  expect(() => personalBotThreadStatusContract.result.parse({
    requestId: 'r', cid: 'c', fingerprint: 'f', created: true, attachments: [],
    target: { kind: 'new-work', assistantId: 'a', spaceId: null },
    claim: { state: 'unknown', runId: 'run', messageId: 'msg', recipientIds: [], dispatchTurnIds: {} },
  })).toThrow();
});

it('preserves the existing generic and business request-id errors', async () => {
  expect(await call('personal_bot.thread_status', { requestId: 42 }))
    .toMatchObject({ ok: false, error: 'invalid request id' });
  expect(await call('personal_bot.thread_status', { requestId: '' }))
    .toMatchObject({ ok: false, code: 'E_PERSONAL_BOT_THREAD_INVALID_ID' });
  expect(await call('personal_bot.thread_status', { requestId: 'bad.id' }))
    .toMatchObject({ ok: false, code: 'E_PERSONAL_BOT_THREAD_INVALID_ID' });
});

it('does not expose account A receipt after activation moves to account B', async () => {
  const { cid } = await createPin('status-account-pin');
  const users = await import('../../../src/main/features/users');
  users.activateUser(OTHER_UID);
  expect(await call('personal_bot.thread_status', { requestId: 'status-account-pin' })).toEqual({ ok: true });
  users.activateUser(UID);
  expect(await call('personal_bot.thread_status', { requestId: 'status-account-pin' }))
    .toMatchObject({ ok: true, cid });
});
