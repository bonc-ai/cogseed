/** W01-B: thread_search/tasks + list_bots/collaboration_availability contracts. */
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

const UID = 'w01b-contract-user';
const OTHER_UID = 'w01b-contract-other-user';
let root: string;
let previousRoot: string | undefined;
let invoke: (event: unknown, request: unknown) => Promise<unknown>;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-w01b-'));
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

async function createAssistant(name: string): Promise<string> {
  const agents = await import('../../../src/main/features/agents');
  const assistant = await agents.createPersonalAssistantForUser(UID, { name });
  if (!assistant) throw new Error('assistant fixture creation failed');
  return assistant.agent_id;
}

it('keeps an empty task projection and the existing filter error', async () => {
  const assistantId = await createAssistant('W01-B tasks');
  expect(await call('personal_bot.thread_tasks', {
    assistantId, filter: { kind: 'all-readable-spaces' },
  })).toMatchObject({ ok: true, items: [] });
  expect(await call('personal_bot.thread_tasks', {
    assistantId, filter: { kind: 'current-space' },
  })).toMatchObject({ ok: false, error: 'invalid personal thread task filter' });
  // The original feature treats null as "use the default", not as a bad limit.
  expect(await call('personal_bot.thread_tasks', {
    assistantId, filter: { kind: 'all-readable-spaces' }, limit: null,
  })).toMatchObject({ ok: true, items: [] });
  expect(await call('personal_bot.thread_tasks', {
    assistantId, filter: { kind: 'all-readable-spaces' }, limit: 0,
  })).toMatchObject({ ok: false, error: 'personal thread task limit must be 1..100' });
});

it('keeps the directory shape for empty, added and disabled assistants', async () => {
  const assistantId = await createAssistant('W01-B directory');
  expect(await call('personal_bot.list_bots', {})).toMatchObject({
    ok: true, bots: [], hidden_agent_ids: [],
  });
  await call('personal_bot.add_to_shelf', { agentId: assistantId });
  const added = await call('personal_bot.list_bots', {});
  expect(added).toMatchObject({ ok: true, bots: [{ agent_id: assistantId, enabled: true }] });
  expect((added as any).bots[0]).toMatchObject({
    agent_id: assistantId, name: expect.any(String), description: expect.any(String), enabled: true,
  });
  const enabled = await import('../../../src/main/features/component_enabled');
  enabled.setAgentEnabled(UID, assistantId, false);
  expect(await call('personal_bot.list_bots', {})).toMatchObject({
    ok: true, bots: [{ agent_id: assistantId, enabled: false }],
  });
});

it('keeps selectable and unavailable collaboration candidates distinct', async () => {
  const assistantId = await createAssistant('W01-B availability');
  const available = await call('personal_bot.collaboration_availability', {});
  expect(available).toMatchObject({
    ok: true,
    candidates: [expect.objectContaining({
      agentId: assistantId, kind: 'native', selectable: true, reasons: [],
      capability: { connection: 'not_required', permission: 'not_required' },
    })],
  });
  const enabled = await import('../../../src/main/features/component_enabled');
  enabled.setAgentEnabled(UID, assistantId, false);
  const unavailable = await call('personal_bot.collaboration_availability', {});
  expect(unavailable).toMatchObject({
    ok: true,
    candidates: [expect.objectContaining({
      agentId: assistantId, selectable: false, reasons: ['disabled'],
      primaryReason: 'disabled', action: 'manage_agent',
    })],
  });
});

it('keeps empty search results and passes omitted vs explicit-null spaceId through the contract', async () => {
  const assistantId = await createAssistant('W01-B search');
  expect(await call('personal_bot.thread_search', { assistantId, query: '' }))
    .toEqual({ ok: true, results: [], total: 0 });
  const { personalBotThreadSearchContract } = await import('../../../src/shared/personal-bot-thread-contract');
  const omitted = personalBotThreadSearchContract.request.parse({ assistantId, query: 'q' });
  const explicitNull = personalBotThreadSearchContract.request.parse({ assistantId, query: 'q', spaceId: null });
  expect(Object.prototype.hasOwnProperty.call(omitted, 'spaceId')).toBe(false);
  expect(explicitNull.spaceId).toBeNull();
});

it('passes old optional task fields through the result contract', async () => {
  const { personalBotThreadTasksContract } = await import('../../../src/shared/personal-bot-thread-contract');
  const parsed = personalBotThreadTasksContract.result.parse({
    items: [{
      id: 'old-task', title: 'Legacy task', status: 'unknown', presentedState: 'unknown',
      cid: 'old-cid', spaceId: null, updatedAt: '2026-12-01T00:00:00.000Z',
      resultDeliveryState: 'unknown', legacy_field: 'keep-me',
    }],
  });
  const item = parsed.items[0] as any;
  expect(item.runId).toBeUndefined();
  expect(item.projectId).toBeUndefined();
  expect(item.waitingFor).toBeUndefined();
  expect(item.legacy_field).toBe('keep-me');
});

it('preserves optional directory/availability fields and rejects a malformed candidate', async () => {
  const { personalBotListBotsContract, personalBotCollaborationAvailabilityContract } = await import('../../../src/shared/personal-bot-directory-contract');
  const bots = personalBotListBotsContract.result.parse({ bots: [], hidden_agent_ids: [] });
  expect(bots).toEqual({ bots: [], hidden_agent_ids: [] });
  const availability = personalBotCollaborationAvailabilityContract.result.parse({
    candidates: [{
      agentId: 'a', name: 'A', kind: 'native', selectable: true, reasons: [],
      capability: { connection: 'not_required', permission: 'not_required' }, legacy_candidate: 'keep',
    }],
  });
  expect(availability.ownerAgentId).toBeUndefined();
  expect(availability.spaceId).toBeUndefined();
  expect((availability.candidates[0] as any).legacy_candidate).toBe('keep');
  expect(() => personalBotCollaborationAvailabilityContract.result.parse({
    candidates: [{ agentId: 'a', name: 'A', kind: 'native', selectable: 'yes', reasons: [], capability: {} }],
  })).toThrow();
});

it('keeps invalid continuation receipts as unavailable results', async () => {
  expect(await call('personal_bot.thread_continue', {})).toMatchObject({
    ok: true, action: 'unavailable', reason: 'invalid_request',
  });
  expect(await call('personal_bot.thread_continuation_status', {})).toMatchObject({
    ok: true, action: 'unavailable', reason: 'invalid_request',
  });
});

it('preserves continuation accepted/unavailable optional ids and null scopes', async () => {
  const { personalBotThreadContinuationContract } = await import('../../../src/shared/personal-bot-thread-contract');
  const accepted = personalBotThreadContinuationContract.result.parse({
    requestId: 'req', taskId: 'task', action: 'native-resume', accepted: true, replayed: false,
    cid: 'cid', assistantId: 'agent', spaceId: null, projectId: null, legacy_receipt: 'keep',
  }) as any;
  expect(accepted.spaceId).toBeNull();
  expect(accepted.projectId).toBeNull();
  expect(accepted.runId).toBeUndefined();
  expect(accepted.legacy_receipt).toBe('keep');
  const unavailable = personalBotThreadContinuationContract.result.parse({
    action: 'unavailable', reason: 'receipt_unavailable',
  }) as any;
  expect(unavailable.requestId).toBeUndefined();
  expect(unavailable.taskId).toBeUndefined();
});


it('whitelists the availability request in both accepted and rejected envelopes', async () => {
  const availability = await import('../../../src/main/features/assistant-availability');
  const spy = vi.spyOn(availability, 'listAssistantCollaborationAvailability').mockResolvedValue({ candidates: [] });
  const accepted = await call('personal_bot.collaboration_availability', {
    conversationId: 'cid-ok', legacy_extra: 'must-not-reach-feature',
  });
  expect(accepted).toMatchObject({ ok: true, candidates: [] });
  expect(spy.mock.calls[0][1]).toEqual({ conversationId: 'cid-ok' });
  const rejected = await call('personal_bot.collaboration_availability', {
    conversationId: 7, legacy_extra: 'must-not-reach-feature',
  });
  expect(rejected).toMatchObject({ ok: true, candidates: [] });
  expect(spy.mock.calls[1][1]).toEqual({ conversationId: 7 });
});

it('rejects list_bots results after the account generation changes', async () => {
  const personalBot = await import('../../../src/main/features/personal_bot');
  let resolve!: (value: unknown[]) => void;
  const pending = new Promise<unknown[]>(done => { resolve = done; });
  vi.spyOn(personalBot, 'listPersonalBotBots').mockReturnValueOnce(pending as any);
  const request = call('personal_bot.list_bots', {});
  await Promise.resolve();
  const users = await import('../../../src/main/features/users');
  users.activateUser(OTHER_UID);
  resolve([]);
  expect(await request).toMatchObject({ ok: false });
  users.activateUser(UID);
});

it('rejects collaboration_availability results after the account generation changes', async () => {
  const availability = await import('../../../src/main/features/assistant-availability');
  let resolve!: (value: unknown) => void;
  const pending = new Promise(done => { resolve = done; });
  vi.spyOn(availability, 'listAssistantCollaborationAvailability').mockReturnValueOnce(pending as any);
  const request = call('personal_bot.collaboration_availability', {});
  await Promise.resolve();
  const users = await import('../../../src/main/features/users');
  users.activateUser(OTHER_UID);
  resolve({ candidates: [] });
  expect(await request).toMatchObject({ ok: false });
  users.activateUser(UID);
});

it('keeps draft create/upload wire shape and original draft errors', async () => {
  const assistantId = await createAssistant('W01-D draft');
  const draft = await call('personal_bot.thread_draft_create', { assistantId, spaceId: null });
  expect(draft).toMatchObject({ ok: true, draftCid: expect.any(String), bindingToken: expect.any(String) });
  const handle = draft as { draftCid: string; bindingToken: string };
  const uploaded = await call('personal_bot.thread_draft_upload', {
    ...handle, assistantId, spaceId: null, name: 'note.txt', data: Buffer.from('hello').toString('base64'),
  });
  expect(uploaded).toMatchObject({
    ok: true, info: { name: 'note.txt', bytes: 5, kind: 'text' },
  });
  expect(await call('personal_bot.thread_draft_create', { assistantId: 42, spaceId: null }))
    .toMatchObject({ ok: false, error: 'invalid personal draft scope' });
  expect(await call('personal_bot.thread_draft_upload', {
    ...handle, assistantId, spaceId: null, name: 'note.txt', data: 42,
  })).toMatchObject({ ok: false, error: 'invalid personal draft upload' });
});

it('keeps draft pick/import contracts request/result shapes', async () => {
  const { personalBotDraftImportContract, personalBotDraftPickContract } = await import('../../../src/shared/personal-bot-thread-contract');
  const handle = { draftCid: 'personal-draft.x', bindingToken: 'token', assistantId: 'agent', spaceId: null };
  expect(personalBotDraftPickContract.request.parse({ ...handle, kind: 'file', extra: 'keep' })).toMatchObject({ kind: 'file', extra: 'keep' });
  expect(() => personalBotDraftPickContract.request.parse({ ...handle, kind: 'bad' })).toThrow();
  expect(personalBotDraftImportContract.result.parse({ items: [], errors: [], extra: 'keep' }))
    .toMatchObject({ items: [], errors: [], extra: 'keep' });
});

it('keeps send/abort/approval request shapes and approval error semantics', async () => {
  const { actionApprovalRespondContract, groupChatAbortContract, groupChatSendContract } = await import('../../../src/shared/personal-bot-actions-contract');
  expect(groupChatSendContract.request.parse({ cid: 'c', content: 'text', legacy: 'keep' })).toMatchObject({
    cid: 'c', content: 'text', legacy: 'keep',
  });
  expect(groupChatAbortContract.request.parse({ cid: 'c', reason: 'user_stopped' })).toMatchObject({ cid: 'c', reason: 'user_stopped' });
  expect(actionApprovalRespondContract.request.parse({ request_id: 'approval-1', decision: 'approve' })).toMatchObject({ decision: 'approve' });
  expect(await call('actionApproval.respond', { request_id: 'approval-missing', decision: 'approve' }))
    .toMatchObject({ ok: true, handled: false });
  expect(await call('actionApproval.respond', { request_id: 'approval-missing', decision: 'maybe' }))
    .toMatchObject({ ok: false, error: 'invalid approval decision' });
  expect(await call('groupChat.abort', { cid: 'bad.cid' }))
    .toMatchObject({ ok: false, error: 'invalid cid' });
  for (const scope of [
    { run_id: 'run-a', agent_ids: 'member' },
    { run_id: 'run-a', agent_ids: [], reason: 'member_removed' },
    { reason: 'member_removed' },
  ]) {
    expect(await call('groupChat.abort', { cid: 'c', ...scope }))
      .toMatchObject({ ok: false, error: 'invalid run abort actors' });
  }
  expect(await call('groupChat.abort', { cid: 'c', agent_ids: ['member'] }))
    .toMatchObject({ ok: false, error: 'invalid run id' });
});
