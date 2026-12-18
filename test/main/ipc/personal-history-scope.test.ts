/** Real registered history IPC and current source/space owners. No model or client. */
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

const UID = 'u-personal-history-scope';
const OTHER = 'u-personal-history-other';
const TITLE = 'Synthetic private title';
const BODY = 'SYNTHETIC_REVOKED_ORIGINAL_HISTORY';
let root: string;
let previous: string | undefined;
let invoke: (event: unknown, request: unknown) => Promise<unknown>;
let stream: (event: unknown, request: unknown) => Promise<void>;

beforeEach(async () => {
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-history-scope-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  vi.clearAllMocks();
  (await import('../../../src/main/features/users')).activateUser(UID);
  (await import('../../../src/main/ipc/index')).register();
  const { ipcMain } = await import('electron');
  const matching = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === 'cogseed.invoke');
  if (!matching) throw new Error('Original cogseed.invoke handler not registered');
  invoke = matching[1] as typeof invoke;
  const streamHandler = vi.mocked(ipcMain.on).mock.calls.find(([channel]) => channel === 'cogseed.streamStart');
  if (!streamHandler) throw new Error('Original stream handler not registered');
  stream = streamHandler[1] as typeof stream;
});

afterEach(async () => {
  try {
    await drainMainRuntimeForTest(UID, OTHER);
    (await import('../../../src/main/util/boot_init'))._resetForTests();
  } finally {
    vi.restoreAllMocks();
    if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
    else process.env.COGSEED_WORKSPACE_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function call(channel: string, payload: Record<string, unknown>) {
  return invoke({ sender: trustedIpcSender() }, { channel, payload });
}

function history(cid: string, payload: Record<string, unknown> = {}) {
  return call('conversations.history', { cid, ...payload });
}

async function createHistory(personal: boolean) {
  const chats = await import('../../../src/main/features/chats');
  const { createPersonalAssistantForUser } = await import('../../../src/main/features/agents');
  const spaces = await import('../../../src/main/features/spaces');
  const agent = await createPersonalAssistantForUser(UID, {
    name: 'Synthetic history assistant',
    description: 'Assistant for the original history contract.',
  });
  if (!agent) throw new Error('Original assistant fixture not created');
  const created = await spaces.createSpace(UID, { name: 'Synthetic original history space', extra_agents: [agent.agent_id] });
  if (!created.ok) throw new Error('Original space fixture not created');
  const spaceId = created.space.space_id;
  const { conversation_id: cid } = await chats.createConversation(UID, {
    title: personal ? TITLE : 'Ordinary title', spaceId,
    ...(personal ? { personalBotAgentId: agent.agent_id } : {}),
  });
  const { appendJsonlAtomic } = await import('../../../src/main/storage');
  const { conversationMessageFile } = await import('../../../src/main/util/project-layout');
  await appendJsonlAtomic(conversationMessageFile(UID, cid), {
    id: 'original-message', from: 'user', to: [agent.agent_id],
    text: personal ? BODY : 'Ordinary history in the same space', ts: '2026-12-04T00:00:00.000Z',
  });
  return { cid, spaceId, assistantId: agent.agent_id, spaces, chats };
}

it('withholds a revoked personal source at the original history IPC while ordinary history still works', async () => {
  const { cid, assistantId, spaceId, spaces, chats } = await createHistory(true);
  expect(await history(cid, { around_index: 0 })).toMatchObject({
    conversation: { title: TITLE, personal_bot_agent_id: assistantId, space_id: spaceId },
    history: [{ id: 'original-message', text: BODY }],
  });
  const { conversation_id: ordinary } = await chats.createConversation(UID, { title: 'Ordinary title', spaceId });
  expect(await call('conversations.get', { cid })).toMatchObject({ conversation: { title: TITLE } });
  expect(await call('conversations.titles', { cids: [cid, ordinary] })).toMatchObject({
    titles: [{ cid, title: TITLE }, { cid: ordinary, title: 'Ordinary title' }],
  });
  expect((await spaces.removeSpaceResource(UID, spaceId, 'agent', assistantId)).ok).toBe(true);
  const denied = await history(cid, { around_index: 0 });
  expect.soft(denied).toMatchObject({ ok: false });
  expect.soft(JSON.stringify(denied)).not.toContain(TITLE);
  expect.soft(JSON.stringify(denied)).not.toContain(BODY);
  const metadata = await call('conversations.get', { cid });
  expect.soft(metadata).toMatchObject({ ok: false });
  expect.soft(JSON.stringify(metadata)).not.toContain(TITLE);
  expect.soft(await call('conversations.titles', { cids: [cid, ordinary] })).toEqual({
    ok: true, titles: [{ cid: ordinary, title: 'Ordinary title' }],
  });
  expect(await history(ordinary)).toMatchObject({ conversation: { title: 'Ordinary title' }, history: [] });
});

it('withholds a previously admitted personal page after account A-to-B-to-A during original projection', async () => {
  const { cid } = await createHistory(true);
  const projection = await import('../../../src/main/features/cogseed_backend/projected-history');
  const original = projection.enrichProjectedHistory;
  let entered!: () => void;
  let release!: () => void;
  const projecting = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(projection, 'enrichProjectedHistory').mockImplementationOnce(async (...args) => {
    const projected = await original(...args);
    entered();
    await resume;
    return projected;
  });

  const pending = history(cid);
  try {
    await Promise.race([projecting, pending.then(() => { throw new Error('Original history projection never entered'); })]);
    const users = await import('../../../src/main/features/users');
    users.activateUser(OTHER);
    users.activateUser(UID);
  } finally { release(); }
  const denied = await pending;
  expect.soft(denied).toMatchObject({ ok: false });
  expect.soft(JSON.stringify(denied)).not.toContain(BODY);
});

it('exposes the original personal thread and rejects changed intent at the real send stream', async () => {
  const { assistantId, spaceId, cid } = await createHistory(true);
  const page = await call('personal_bot.thread_page', { assistantId, filter: { kind: 'current-space', spaceId } });
  expect(page).toMatchObject({ items: [{ origin: { conversationId: cid, messageId: 'original-message' } }] });
  const target = { kind: 'new-work', assistantId, spaceId };
  const pin = await call('personal_bot.thread_pin', { requestId: 'ipc-pinned-work', target, content: 'fixed original intent' });
  expect(pin).toMatchObject({ cid, requestId: 'ipc-pinned-work', attachments: [] });
  expect(await call('personal_bot.thread_status', { requestId: 'ipc-pinned-work' })).toMatchObject({ cid, claim: null });
  const sent: unknown[] = [];
  const sender = trustedIpcSender({ isDestroyed: () => false, send: (_channel: string, item: unknown) => sent.push(item) });
  await stream({ sender }, {
    requestId: 'transport-key', channel: 'conversations.sendStream',
    payload: { cid, content: 'different intent', submit_request_id: 'ipc-pinned-work', personal_bot_thread_request_id: 'ipc-pinned-work' },
  });
  expect(sent).toEqual([
    { type: 'error', text: expect.stringMatching(/payload or source conflict/) }, { type: 'done' },
  ]);
  expect(await call('personal_bot.thread_status', { requestId: 'ipc-pinned-work' })).toMatchObject({ cid, claim: null });
});
