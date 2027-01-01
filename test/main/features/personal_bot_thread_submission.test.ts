// T03 pins and strict receipts through the real chat and group-chat owners.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SubmitClaim, SubmitPayloadFingerprintInput } from '../../../src/main/features/group_chat';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

interface Barrier {
  hit: (() => void) | null;
  hold: Promise<void> | null;
  release: (() => void) | null;
}
let onResolutionEntered: (() => void) | null = null;
const claimBarrier: Barrier = { hit: null, hold: null, release: null };

const UID = 't03-submission-user';
const OTHER_UID = 't03-submission-other-user';
let root: string;
let previousRoot: string | undefined;
let adapter: typeof import('../../../src/main/features/personal_bot_thread_submission');

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-t03-submission-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser(UID);
  // Install call-through barriers on this case's module instances. A hoisted
  // async mock factory caches its captured imports across resetModules calls.
  const chats = await import('../../../src/main/features/chats');
  const withResolution = chats.withPersonalBotConversationResolution;
  vi.spyOn(chats, 'withPersonalBotConversationResolution').mockImplementation((...args) => {
    onResolutionEntered?.();
    return withResolution(...args);
  });
  const group = await import('../../../src/main/features/group_chat');
  const readClaim = group._readSubmitClaimStrict;
  vi.spyOn(group, '_readSubmitClaimStrict').mockImplementation(async (...args) => {
    claimBarrier.hit?.();
    if (claimBarrier.hold) await claimBarrier.hold;
    return readClaim(...args);
  });
  adapter = await import('../../../src/main/features/personal_bot_thread_submission');
});

afterEach(async () => {
  onResolutionEntered = null;
  claimBarrier.release?.();
  claimBarrier.hit = null;
  claimBarrier.hold = null;
  claimBarrier.release = null;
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

function requireAdapter(): any {
  expect(adapter, 'personal_bot_thread_submission adapter is not implemented yet').not.toBeNull();
  expect(adapter.pinPersonalBotThreadSubmission).toBeTypeOf('function');
  expect(adapter.readPersonalBotThreadSubmission).toBeTypeOf('function');
  return adapter;
}

async function createAssistant(name: string): Promise<string> {
  const agents = await import('../../../src/main/features/agents');
  const agent = await agents.createPersonalAssistantForUser(UID, { name });
  expect(agent).not.toBeNull();
  return agent!.agent_id;
}

async function createPersonalConversation(agentId: string, spaceId?: string | null) {
  const chats = await import('../../../src/main/features/chats');
  return chats.createConversation(UID, {
    agentId,
    personalBotAgentId: agentId,
    ...(spaceId ? { spaceId } : {}),
  });
}

async function createMarkedDefault(agentId: string) {
  const chats = await import('../../../src/main/features/chats');
  return chats.ensurePersonalBotConversation(UID, agentId, null, {});
}

function submissionClaim(
  requestId: string,
  state: 'preparing' | 'message_persisted' | 'accepted' = 'accepted',
  payloadHash = 'a'.repeat(64),
): SubmitClaim {
  return {
    version: 1,
    request_id: requestId,
    payload_hash: payloadHash,
    state,
    updated_at: new Date().toISOString(),
    run_id: `run-${requestId}`,
    message_id: `msg-${requestId}`,
    recipient_ids: [],
    dispatch_turn_ids: {},
  };
}

async function writeStrictClaim(
  cid: string,
  requestId: string,
  state: 'preparing' | 'message_persisted' | 'accepted',
  payloadHash?: string,
): Promise<void> {
  const group = await import('../../../src/main/features/group_chat');
  await group._writeSubmitClaim(UID, cid, requestId, submissionClaim(requestId, state, payloadHash));
}

async function originalSubmitHash(
  cid: string,
  text: string,
  overrides: Partial<SubmitPayloadFingerprintInput> = {},
): Promise<string> {
  // Same module generation and the same exported business helper as the
  // original send and the pin adapter.
  const { submitPayloadFingerprint } = await import('../../../src/main/features/group_chat');
  return submitPayloadFingerprint({ cid, text, ...overrides });
}

async function pinPath(requestId: string): Promise<string> {
  // paths.ts captures WS_ROOT at module load. Import it only after this test's
  // beforeEach env/resetModules so the service and the test share one module
  // generation, then prove the path is inside this case's temporary root.
  const { userPersonalBotThreadSubmissionFile } = await import('../../../src/main/paths');
  const file = userPersonalBotThreadSubmissionFile(UID, requestId);
  const resolvedRoot = path.resolve(root) + path.sep;
  if (!path.resolve(file).startsWith(resolvedRoot)) {
    throw new Error('pin path escaped the temporary test root');
  }
  return file;
}

async function readPinJson(requestId: string): Promise<any> {
  return JSON.parse(fs.readFileSync(await pinPath(requestId), 'utf8'));
}

async function writePinJson(requestId: string, value: unknown): Promise<void> {
  fs.writeFileSync(await pinPath(requestId), JSON.stringify(value), 'utf8');
}

async function warmConversationListAndGet(cid: string, owner: string, spaceId: string | null = null) {
  const chats = await import('../../../src/main/features/chats');
  // The real list cache is populated by listConversations, not by getConversation.
  await chats.listConversations(UID);
  const cached = await chats.getConversation(UID, cid);
  expect(cached?.personal_bot_agent_id).toBe(owner);
  expect(cached?.space_id || null).toBe(spaceId);
  return { chats, cached };
}

async function mutateStoredConversation(cid: string, patch: Record<string, unknown>): Promise<void> {
  const { conversationLayout } = await import('../../../src/main/util/project-layout');
  const layout = conversationLayout(UID, cid);
  for (const file of [layout.indexFile, layout.metaFile]) {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(raw)) {
      const row = raw.find((entry: any) => entry && entry.conversation_id === cid);
      if (!row) throw new Error('conversation index row missing in test fixture');
      Object.assign(row, patch);
    } else if (raw && typeof raw === 'object') {
      Object.assign(raw, patch);
    } else {
      throw new Error('unexpected conversation store shape in test fixture');
    }
    fs.writeFileSync(file, JSON.stringify(raw), 'utf8');
  }
}

async function createSpaceWithAgent(agentId: string): Promise<string> {
  const spaces = await import('../../../src/main/features/spaces');
  const created = await spaces.createSpace(UID, { name: `T03 space ${agentId}`, extra_agents: [agentId] });
  expect(created.ok).toBe(true);
  return (created as any).space.space_id;
}

describe('T03 original strict submission receipt (green base)', () => {
  it('reads the exact original claim and never invents one for an absent request', async () => {
    const agentId = await createAssistant('回执 助手');
    const conversation = await createPersonalConversation(agentId);
    const group = await import('../../../src/main/features/group_chat');
    const requestId = 'req-strict-base';
    await expect(group._readSubmitClaimStrict(UID, conversation.conversation_id, requestId)).resolves.toBeNull();
    await writeStrictClaim(conversation.conversation_id, requestId, 'accepted');
    await expect(group._readSubmitClaimStrict(UID, conversation.conversation_id, requestId))
      .resolves.toMatchObject({ request_id: requestId, state: 'accepted', message_id: `msg-${requestId}` });
  });

  it('fails closed on a corrupt or foreign claim instead of producing an empty receipt', async () => {
    const agentId = await createAssistant('坏回执 助手');
    const conversation = await createPersonalConversation(agentId);
    const { conversationLayout } = await import('../../../src/main/util/project-layout');
    const file = path.join(conversationLayout(UID, conversation.conversation_id).groupDir, 'submit-claims', 'req-corrupt.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ request_id: 'different-request', version: 1 }), 'utf8');
    const group = await import('../../../src/main/features/group_chat');
    await expect(group._readSubmitClaimStrict(UID, conversation.conversation_id, 'req-corrupt'))
      .rejects.toThrow(/invalid durable submit claim/);
  });
});

describe('T03 request pin, lifecycle admission and full-payload conflict', () => {
  it('replays only the pinned Shell task across a disconnect and expires its account generation', async () => {
    const assistantId = await createAssistant('Shell 恢复助手');
    const spaceId = await createSpaceWithAgent(assistantId);
    const requestId = 'req-shell-replay';
    const content = 'Read a synthetic report';
    const { cid } = await adapter.pinPersonalBotThreadSubmission(UID, {
      requestId, target: { kind: 'new-work', assistantId, spaceId }, content,
    });
    const args = { requestId, cid, assistantId, spaceId };
    const { invokeHandlers } = await import('../../../src/main/ipc/personal-bot');
    const read = invokeHandlers['personal_bot.shell_output.read'];
    expect(read).toBeTypeOf('function');
    await expect(read(args, { userId: UID })).resolves.toMatchObject({ state: 'pending', frames: [] });
    const claim = submissionClaim(requestId, 'accepted', await originalSubmitHash(cid, content));
    await (await import('../../../src/main/features/group_chat'))._writeSubmitClaim(UID, cid, requestId, claim);
    const runs = await import('../../../src/main/features/group_chat/run_store');
    await expect(runs.createRun({ uid: UID, cid, runId: claim.run_id, submittedText: content,
      memberAgentIds: [assistantId], mentionAgentIds: [assistantId], personalBotOwnerId: assistantId, personalBotRoot: true }))
      .resolves.toMatchObject({ status: 'running' });
    const bus = await import('../../../src/main/features/group_chat/bus');
    const { captureShellOutputAccount } = await import('../../../src/main/features/cogseed_backend/shell-output-replay');
    const account = captureShellOutputAccount(UID);
    await bus.appendProjectedProcessEvent({ uid: UID, cid, agentId: assistantId, turnId: 'shell-turn', kind: 'task.started', data: {} });
    const emit = (value: string, sourceMessageId = claim.message_id, truncated = false) => bus.emitBackendToolOutput(UID, {
      cid, type: 'tool.output', actor: assistantId, turn_id: 'shell-turn', id: 'shell-call', stream: 'stdout', text: value,
    }, { account, runId: claim.run_id, sourceMessageId, truncated });
    emit('unrelated same-conversation output', 'msg-unrelated');
    emit('first');
    const first = await read(args, { userId: UID }) as { cursor: { bufferId: string; sequence: number }; frames: unknown[] };
    expect(first.frames).toMatchObject([{ text: 'first', sequence: 1 }]);
    emit('second', claim.message_id, true);
    await expect(read({ ...args, cursor: first.cursor }, { userId: UID })).resolves.toMatchObject({
      state: 'running', frames: [{ text: 'second', sequence: 2 }], truncated: true, gap: false,
    });
    await expect(read({ ...args, spaceId: null }, { userId: UID })).rejects.toThrow(/scope/i);
    for (let i = 0; i < 6; i++) emit('x'.repeat(8192));
    await expect(read({ ...args, cursor: first.cursor }, { userId: UID })).resolves.toMatchObject({ gap: true, truncated: true });
    (await import('../../../src/main/features/hub_account/tokens')).invalidateHubSessionGeneration(UID);
    emit('old generation output');
    await expect(read({ ...args, cursor: first.cursor }, { userId: UID })).resolves.toMatchObject({ frames: [], gap: true });
  });

  it('pins and copies only selected draft bytes, and preserves the actual file mapping on retry', async () => {
    const { createPersonalDraft, uploadAttachment } = await import('../../../src/main/features/chat_attachments');
    const { chatAttachmentDirForConversation } = await import('../../../src/main/util/project-layout');
    const owner = await createAssistant('选定 附件助手');
    const target = { kind: 'new-work', assistantId: owner, spaceId: null };
    const draft = await createPersonalDraft(UID, target);
    const handle = { ...draft, assistantId: owner, spaceId: null };
    const chosen = await uploadAttachment(UID, draft.draftCid, 'same.txt', Buffer.from('selected'), handle);
    const other = await uploadAttachment(UID, draft.draftCid, 'unselected.txt', Buffer.from('unselected'), handle);
    if (!chosen.ok || !other.ok) throw new Error('fixture upload failed');
    const { name, revision, attachmentId } = chosen.info;
    const request = {
      requestId: 'selected-attachment-pin', target, content: ' use selected attachment ',
      draftAttachments: { ...draft, selected: [{ name, revision, attachmentId }] },
    };
    const mod = requireAdapter();
    const marked = await createMarkedDefault(owner);
    const directory = chatAttachmentDirForConversation(UID, marked.conversation.conversation_id, null);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, name), 'older same-name file');
    const pinned = await mod.pinPersonalBotThreadSubmission(UID, request);
    expect(pinned.cid).toBe(marked.conversation.conversation_id);
    expect(pinned.attachments).toHaveLength(1);
    const [assigned] = pinned.attachments;
    expect(assigned).not.toBe(name);
    expect(fs.readFileSync(path.join(directory, name), 'utf8')).toBe('older same-name file');
    expect(fs.readFileSync(path.join(directory, assigned), 'utf8')).toBe('selected');
    expect(fs.readdirSync(directory).sort()).toEqual([name, assigned].sort());
    await expect(mod.pinPersonalBotThreadSubmission(UID, request)).resolves.toMatchObject({
      cid: pinned.cid, attachments: [assigned], created: false, attachmentState: 'ready',
    });
    await expect(mod.readPersonalBotThreadSubmission(UID, request.requestId)).resolves.toMatchObject({
      cid: pinned.cid, attachments: [assigned], attachmentState: 'ready',
    });
    const wire = { cid: pinned.cid, text: 'use selected attachment', attachments: [assigned] };
    const guard = await mod.capturePersonalBotThreadDispatch(UID, request.requestId, wire);
    expect(guard()).toBe(true);
    fs.writeFileSync(path.join(directory, assigned), 'modified');
    expect(() => guard()).toThrow(/attachment.*changed/i);
    await expect(mod.capturePersonalBotThreadDispatch(UID, request.requestId, wire)).rejects.toThrow(/attachment.*changed/i);
  });

  it('adopts the selected folder under its real native reference and refuses changed snapshot bytes', async () => {
    const { createPersonalDraft, importFolderAttachment, listAttachments } = await import('../../../src/main/features/chat_attachments');
    const { chatAttachmentDirForConversation } = await import('../../../src/main/util/project-layout');
    const assistantId = await createAssistant('目录 附件助手');
    const target = { kind: 'new-work', assistantId, spaceId: null };
    const draft = await createPersonalDraft(UID, target);
    const source = path.join(root, 'receipt-folder');
    fs.mkdirSync(path.join(source, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(source, 'nested', 'receipt.txt'), 'invoice bytes');
    const imported = await importFolderAttachment(UID, draft.draftCid, source, { ...draft, assistantId, spaceId: null });
    if (!imported.ok) throw new Error('fixture folder import failed');
    const { name, attachmentId, revision } = imported.info;
    const request = {
      requestId: 'selected-folder-pin', target, content: 'work with the folder',
      draftAttachments: { ...draft, selected: [{ name, attachmentId, revision }] },
    };
    const mod = requireAdapter();
    const pin = await mod.pinPersonalBotThreadSubmission(UID, request);
    const [assigned] = pin.attachments;
    expect(assigned).toMatch(/^folder:/);
    expect(assigned).not.toBe(name);
    expect(listAttachments(UID, pin.cid)).toMatchObject([{ name: assigned, kind: 'folder', fileCount: 1 }]);
    const directory = chatAttachmentDirForConversation(UID, pin.cid, null);
    const copied = path.join(directory, 'folders', assigned.split(':')[1], 'nested', 'receipt.txt');
    expect(fs.readFileSync(copied, 'utf8')).toBe('invoice bytes');
    await expect(mod.pinPersonalBotThreadSubmission(UID, request)).resolves.toMatchObject({ attachments: [assigned], created: false });
    fs.writeFileSync(copied, 'changed bytes');
    await expect(mod.capturePersonalBotThreadDispatch(UID, request.requestId, {
      cid: pin.cid, text: request.content, attachments: [assigned],
    })).rejects.toThrow(/attachment.*changed/i);
  });

  it('pins the current main conversation over older imported history and refuses a stale destination before pinning or replay', async () => {
    const mod = requireAdapter();
    const agentId = await createAssistant('独立会话');
    const spaceId = await createSpaceWithAgent(agentId);
    const previous = await createPersonalConversation(agentId, spaceId);
    const { openPersonalBotConversation } = await import('../../../src/main/features/personal_bot');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2000 });
    const current = await createPersonalConversation(agentId, spaceId).finally(() => vi.useRealTimers());
    const opened = await openPersonalBotConversation(UID, { agentId, mode: 'new', spaceId });
    expect(opened.conversation_id).toBe(current.conversation_id);
    const oldCid = previous.conversation_id;
    expect(opened.conversation_id).not.toBe(oldCid);
    const request = { requestId: 'req-open-new', target: { kind: 'new-work' as const, assistantId: agentId, spaceId }, content: 'first message' };
    const stale = { ...request, expectedCid: oldCid };
    await expect(mod.pinPersonalBotThreadSubmission(UID, stale)).rejects.toMatchObject({ code: 'E_PERSONAL_BOT_THREAD_CHANGED' });
    const pinned = await mod.pinPersonalBotThreadSubmission(UID, { ...request, expectedCid: opened.conversation_id });
    expect(pinned.cid).toBe(opened.conversation_id);
    await expect(mod.pinPersonalBotThreadSubmission(UID, stale)).rejects.toMatchObject({ code: 'E_PERSONAL_BOT_THREAD_CHANGED' });
  });

  it('resumes the selected session without redirecting to newer work, including on replay and dispatch', async () => {
    const mod = requireAdapter();
    const assistantId = await createAssistant('原会话');
    const { listPersonalBotSessions } = await import('../../../src/main/features/personal_bot');
    const spaceId = await createSpaceWithAgent(assistantId);
    const cid = (await createPersonalConversation(assistantId, spaceId)).conversation_id;
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3000 });
    const latest = await createPersonalConversation(assistantId, spaceId).finally(() => vi.useRealTimers());
    const target = { kind: 'resume-session', assistantId, spaceId, cid };
    const request = { requestId: 'resume-original', target, content: '接着上次聊' };
    expect((await listPersonalBotSessions(UID, assistantId))[0].conversation_id).toBe(latest.conversation_id);
    const receipt = await mod.pinPersonalBotThreadSubmission(UID, request);
    expect(receipt).toMatchObject({ cid, target, created: false });
    await expect(mod.pinPersonalBotThreadSubmission(UID, request)).resolves.toEqual(receipt);
    await expect(mod.readPersonalBotThreadSubmission(UID, request.requestId)).resolves.toMatchObject({ cid, target });
    await expect(mod.pinPersonalBotThreadSubmission(UID, { ...request, target: { ...target, cid: latest.conversation_id } }))
      .rejects.toMatchObject({ code: 'E_PERSONAL_BOT_THREAD_CONFLICT' });
    const payload = { cid, text: request.content };
    const verify = await mod.capturePersonalBotThreadDispatch(UID, request.requestId, payload);
    expect(verify()).toBe(true);
    await expect(mod.capturePersonalBotThreadDispatch(UID, request.requestId, { ...payload, cid: latest.conversation_id }))
      .rejects.toMatchObject({ code: 'E_PERSONAL_BOT_THREAD_CONFLICT' });
    await mutateStoredConversation(cid, { deleted_at: new Date().toISOString() });
    expect(() => verify()).toThrow();
    await expect(mod.pinPersonalBotThreadSubmission(UID, request)).rejects.toMatchObject({ code: 'E_PERSONAL_BOT_THREAD_SOURCE_INVALID' });
  });

  it('never creates or retargets a session for a missing, unscoped, foreign or invalid resume request', async () => {
    const mod = requireAdapter();
    const assistantId = await createAssistant('历史归属');
    const { listPersonalBotSessions } = await import('../../../src/main/features/personal_bot');
    const legacy = await createPersonalConversation(assistantId);
    const foreign = await createMarkedDefault(await createAssistant('其他助手'));
    const scoped = await createPersonalConversation(assistantId, await createSpaceWithAgent(assistantId));
    const before = await listPersonalBotSessions(UID, assistantId);
    expect(before.find(row => row.conversation_id === legacy.conversation_id)?.resumable).toBeUndefined();
    expect(before.find(row => row.conversation_id === scoped.conversation_id)?.resumable).toBe(true);
    for (const cid of ['missing-session', legacy.conversation_id, foreign.conversation.conversation_id, scoped.conversation_id, '../bad']) {
      const request = { requestId: 'invalid-resume', target: { kind: 'resume-session', assistantId, spaceId: null, cid }, content: 'should fail' };
      await expect(mod.pinPersonalBotThreadSubmission(UID, request)).rejects.toMatchObject({
        code: cid === '../bad' ? 'E_PERSONAL_BOT_THREAD_INVALID_TARGET' : 'E_PERSONAL_BOT_THREAD_SOURCE_INVALID',
      });
    }
    expect(await mod.readPersonalBotThreadSubmission(UID, 'invalid-resume')).toBeNull();
    expect(await listPersonalBotSessions(UID, assistantId)).toEqual(before);
  });

  it('rejects attempts to choose another same-space history before pinning and on replay', async () => {
    const agentId = await createAssistant('同空间助手');
    const spaceId = await createSpaceWithAgent(agentId);
    const { openPersonalBotConversation } = await import('../../../src/main/features/personal_bot');
    const target = { kind: 'new-work' as const, assistantId: agentId, spaceId };
    const request = { requestId: 'req-same-space', target, content: 'a scoped message' };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const a = await createPersonalConversation(agentId, spaceId);
      const b = await createPersonalConversation(agentId, spaceId);
      const [main, other] = [a.conversation_id, b.conversation_id].sort();
      const stale = { ...request, expectedCid: other };
      await expect(adapter.pinPersonalBotThreadSubmission(UID, stale)).rejects.toMatchObject({ code: 'E_PERSONAL_BOT_THREAD_CHANGED' });
      const opened = await openPersonalBotConversation(UID, { agentId, mode: 'new', spaceId });
      expect(opened.conversation_id).toBe(main);
      const outside = await openPersonalBotConversation(UID, { agentId, spaceId: null });
      await expect(adapter.pinPersonalBotThreadSubmission(UID, { ...request, expectedCid: outside.conversation_id }))
        .rejects.toMatchObject({ code: 'E_PERSONAL_BOT_THREAD_CHANGED' });
      const pinned = await adapter.pinPersonalBotThreadSubmission(UID, { ...request, expectedCid: main });
      expect(pinned.cid).toBe(main);
      await expect(adapter.pinPersonalBotThreadSubmission(UID, stale)).rejects.toMatchObject({ code: 'E_PERSONAL_BOT_THREAD_CHANGED' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares one durable destination between concurrent first sends and a legacy open', async () => {
    const assistantId = await createAssistant('双窗口');
    const spaceId = await createSpaceWithAgent(assistantId);
    const { openPersonalBotConversation } = await import('../../../src/main/features/personal_bot');
    const target = { kind: 'new-work' as const, assistantId, spaceId };
    const send = (requestId: string) => adapter.pinPersonalBotThreadSubmission(UID, { requestId, target, content: requestId });
    const [one, two, opened] = await Promise.all([
      send('first-window'), send('other-window'), openPersonalBotConversation(UID, { agentId: assistantId, spaceId, mode: 'new' }),
    ]);
    expect([one.cid, two.cid]).toEqual([opened.conversation_id, opened.conversation_id]);
    expect([one.created, two.created, opened.created].filter(Boolean)).toHaveLength(1);
    expect((await send('first-window')).created).toBe(false);
    const chats = await import('../../../src/main/features/chats');
    await chats.createConversation(UID, { agentId: assistantId, personalBotAgentId: assistantId, spaceId, originAutoTaskId: 'routine' });
    expect((await send('after-routine')).cid).toBe(one.cid);
  });

  it('reuses the first marked default cid and ignores a later strict-eligible segment', async () => {
    const mod = requireAdapter();
    const agentId = await createAssistant('路由 助手');
    const marked = await createMarkedDefault(agentId);
    expect(marked.created).toBe(true);
    expect(marked.conversation.personal_bot_default_scope).toBe(true);
    const request = {
      requestId: 'req-pin-1',
      target: { kind: 'new-work', assistantId: agentId, spaceId: null },
      content: 'first exact intent',
      attachments: [] as string[],
      references: [] as Array<{ source_cid: string; source_msg_id: string }>,
      useSelections: [] as Array<{ kind: 'skill' | 'connector'; id: string }>,
      memberAgentIds: [] as string[],
      mentionAgentIds: [] as string[],
      executionConfigs: {} as Record<string, { provider?: string; model?: string }>,
    };
    const first = await mod.pinPersonalBotThreadSubmission(UID, request);
    expect(first).toMatchObject({ requestId: 'req-pin-1', cid: marked.conversation.conversation_id, created: false });
    expect(first.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    const chats = await import('../../../src/main/features/chats');
    // Another explicitly marked default segment appears after the pin. It is
    // strict-eligible, but the pinned request must still use the original cid.
    const newer = await chats.createConversation(UID, {
      agentId, personalBotAgentId: agentId, personalBotDefaultScope: true,
    });
    expect(newer.conversation_id).not.toBe(marked.conversation.conversation_id);
    const replay = await mod.pinPersonalBotThreadSubmission(UID, request);
    expect(replay).toMatchObject({ cid: marked.conversation.conversation_id, created: false });
    expect(replay.fingerprint).toBe(first.fingerprint);
    expect((await mod.pinPersonalBotThreadSubmission(UID, { ...request, requestId: 'req-pin-2' })).cid).toBe(first.cid);
  });

  it('conflicts on the same request key for target, text, attachments, references, selections, recipient, members, mentions and execution config', async () => {
    const mod = requireAdapter();
    const assistantA = await createAssistant('冲突 助手甲');
    const assistantB = await createAssistant('冲突 助手乙');
    await createMarkedDefault(assistantA);
    const base = {
      requestId: 'req-conflict-1',
      target: { kind: 'new-work', assistantId: assistantA, spaceId: null },
      content: 'same key body',
      attachments: [] as string[],
      references: [] as Array<{ source_cid: string; source_msg_id: string }>,
      useSelections: [] as Array<{ kind: 'skill' | 'connector'; id: string }>,
      memberAgentIds: [] as string[],
      mentionAgentIds: [] as string[],
      executionConfigs: {} as Record<string, { provider?: string; model?: string }>,
    };
    const first = await mod.pinPersonalBotThreadSubmission(UID, base);
    const variants = [
      { ...base, content: 'changed body' },
      { ...base, target: { kind: 'new-work', assistantId: assistantB, spaceId: null } },
      { ...base, attachments: ['/tmp/other-attachment.txt'] },
      { ...base, references: [{ source_cid: 'other', source_msg_id: 'message' }] },
      { ...base, useSelections: [{ kind: 'skill', id: 'skill-x' }] },
      { ...base, recipientAgentId: assistantB },
      { ...base, memberAgentIds: [assistantB] },
      { ...base, mentionAgentIds: [assistantB] },
      { ...base, executionConfig: { provider: 'fixture', model: 'other' } },
      { ...base, executionConfigs: { internal: { provider: 'fixture', model: 'other' } } },
    ];
    for (const variant of variants) {
      await expect(mod.pinPersonalBotThreadSubmission(UID, variant)).rejects.toThrow(/conflict|payload/i);
    }
    await expect(mod.readPersonalBotThreadSubmission(UID, 'req-conflict-1')).resolves.toMatchObject({
      cid: first.cid, requestId: 'req-conflict-1',
    });
    const chats = await import('../../../src/main/features/chats');
    expect(await chats.listPersonalBotConversations(UID, assistantB, 0)).toHaveLength(0);
  });

  it('serializes concurrent same-key pins into exactly one durable cid', async () => {
    const mod = requireAdapter();
    const agentId = await createAssistant('并发 助手');
    const request = {
      requestId: 'req-concurrent-1',
      target: { kind: 'new-work', assistantId: agentId, spaceId: null },
      content: 'one concurrent intent',
    };
    const results = await Promise.all([
      mod.pinPersonalBotThreadSubmission(UID, request),
      mod.pinPersonalBotThreadSubmission(UID, request),
      mod.pinPersonalBotThreadSubmission(UID, request),
    ]);
    expect(new Set(results.map((result: any) => result.cid)).size).toBe(1);
    expect(results.filter((result: any) => result.created)).toHaveLength(1);
    const chats = await import('../../../src/main/features/chats');
    expect(await chats.listPersonalBotConversations(UID, agentId, 0, null)).toHaveLength(1);
  });

  it('does not adopt an old unmarked orphan for a new default-work request', async () => {
    const mod = requireAdapter();
    const agentId = await createAssistant('孤儿 助手');
    const legacy = await createPersonalConversation(agentId);
    const chats = await import('../../../src/main/features/chats');
    const before = await chats.getConversation(UID, legacy.conversation_id);
    const pinned = await mod.pinPersonalBotThreadSubmission(UID, {
      requestId: 'req-orphan-1',
      target: { kind: 'new-work', assistantId: agentId, spaceId: null },
      content: 'new default work',
    });
    expect(pinned.cid).not.toBe(legacy.conversation_id);
    expect(await chats.getConversation(UID, legacy.conversation_id)).toEqual(before);
  });

  it('exposes the pinned original cid and strict claim state, including accepted-with-unreadable-message', async () => {
    const mod = requireAdapter();
    const agentId = await createAssistant('回执 路由助手');
    const pinned = await mod.pinPersonalBotThreadSubmission(UID, {
      requestId: 'req-receipt-1',
      target: { kind: 'new-work', assistantId: agentId, spaceId: null },
      content: 'receipt body',
    });
    await expect(mod.readPersonalBotThreadSubmission(UID, 'req-receipt-1')).resolves.toMatchObject({
      cid: pinned.cid, requestId: 'req-receipt-1',
    });
    await writeStrictClaim(pinned.cid, 'req-receipt-1', 'accepted', await originalSubmitHash(pinned.cid, 'receipt body'));
    // No message row is written: an accepted claim must still be surfaced as
    // accepted rather than re-authorizing a second execution.
    await expect(mod.readPersonalBotThreadSubmission(UID, 'req-receipt-1')).resolves.toMatchObject({
      cid: pinned.cid,
      claim: { state: 'accepted' },
    });
    // A claim with any other payload hash is not this pinned intent.
    await writeStrictClaim(pinned.cid, 'req-receipt-1', 'accepted', 'a'.repeat(64));
    await expect(mod.readPersonalBotThreadSubmission(UID, 'req-receipt-1'))
      .rejects.toThrow(/receipt|mismatch|hash/i);
  });

  it('associates a non-default strict claim using the actual supported fields', async () => {
    const mod = requireAdapter();
    const assistant = await createAssistant('非默认 助手');
    const references = [{ source_cid: 'source-cid', source_msg_id: 'source-message' }];
    const useSelections = [{ kind: 'skill' as const, id: 'skill-x' }];
    const request = {
      requestId: 'req-nondefault-receipt',
      target: { kind: 'new-work', assistantId: assistant, spaceId: null },
      content: 'non-default receipt body',
      excludeFromLearning: true,
      references,
      useSelections,
      memberAgentIds: [assistant],
      mentionAgentIds: [assistant],
      executionConfig: { provider: 'fixture', model: 'one' },
      executionConfigs: { internal: { provider: 'fixture', model: 'two' } },
    };
    const pinned = await mod.pinPersonalBotThreadSubmission(UID, request);
    const hash = await originalSubmitHash(pinned.cid, request.content, {
      exclude_from_learning: true,
      references,
      use_selections: useSelections,
      member_agent_ids: [assistant],
      mention_agent_ids: [assistant],
      execution_config: { provider: 'fixture', model: 'one' },
      execution_configs: { internal: { provider: 'fixture', model: 'two' } },
    });
    await writeStrictClaim(pinned.cid, request.requestId, 'accepted', hash);
    await expect(mod.readPersonalBotThreadSubmission(UID, request.requestId)).resolves.toMatchObject({
      cid: pinned.cid, claim: { state: 'accepted' },
    });
  });

  it('rejects when the original account generation changes while the pin is waiting on the original lifecycle lock', async () => {
    const mod = requireAdapter();
    const agentId = await createAssistant('账号 助手');
    const chats = await import('../../../src/main/features/chats');
    const users = await import('../../../src/main/features/users');
    const { withAssistantLifecycleGateLock } = await import('../../../src/main/features/assistant_lifecycle/admission');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = withAssistantLifecycleGateLock(UID, agentId, async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const hit = Promise.withResolvers<void>();
    onResolutionEntered = hit.resolve;
    const pin = mod.pinPersonalBotThreadSubmission(UID, {
      requestId: 'req-guard-await-1',
      target: { kind: 'new-work', assistantId: agentId, spaceId: null },
      content: 'guard flips during the ensure wait',
    });
    void pin.catch(() => undefined);
    try {
      await Promise.race([hit.promise, pin]);
      users.activateUser(OTHER_UID);
      users.activateUser(UID);
      release.resolve();
      await expect(pin).rejects.toThrow();
    } finally {
      release.resolve();
      await held;
      await pin.catch(() => undefined);
    }
    await expect(mod.readPersonalBotThreadSubmission(UID, 'req-guard-await-1')).resolves.toBeNull();
    expect(await chats.listPersonalBotConversations(UID, agentId, 0, null)).toHaveLength(0);
  });

  it('keeps a disabled assistant readable through the pin while its execute replay is refused', async () => {
    const mod = requireAdapter();
    const assistant = await createAssistant('停用 助手');
    const request = {
      requestId: 'req-disabled-read',
      target: { kind: 'new-work', assistantId: assistant, spaceId: null },
      content: 'disabled history remains readable',
    };
    await mod.pinPersonalBotThreadSubmission(UID, request);
    const agents = await import('../../../src/main/features/agents');
    agents.setAgentEnabledForUser(UID, assistant, false);
    await expect(mod.readPersonalBotThreadSubmission(UID, 'req-disabled-read')).resolves.toMatchObject({
      requestId: 'req-disabled-read', cid: expect.any(String),
    });
    await expect(mod.pinPersonalBotThreadSubmission(UID, request)).rejects.toThrow(/disabled|unavailable|dispatch|source|authority/i);
  });

  it('rejects a first submission with attachments explicitly, without a pin or conversation', async () => {
    const mod = requireAdapter();
    const agentId = await createAssistant('附件 助手');
    await expect(mod.pinPersonalBotThreadSubmission(UID, {
      requestId: 'req-attachment-first',
      target: { kind: 'new-work', assistantId: agentId, spaceId: null },
      content: 'name-only attachment has no stable identity yet',
      attachments: ['synthetic-name-only.txt'],
    })).rejects.toThrow(/attachment.*unsupported|unsupported.*attachment/i);
    await expect(mod.readPersonalBotThreadSubmission(UID, 'req-attachment-first')).resolves.toBeNull();
    const chats = await import('../../../src/main/features/chats');
    expect(await chats.listPersonalBotConversations(UID, agentId, 0, null)).toHaveLength(0);
  });

  it('rejects when owner/space changes in the real index/meta behind a warm getConversation cache', async () => {
    const mod = requireAdapter();
    const assistantA = await createAssistant('缓存 助手甲');
    const assistantB = await createAssistant('缓存 助手乙');
    const chats = await import('../../../src/main/features/chats');
    const first = await createMarkedDefault(assistantA);
    const ownerRequest = {
      requestId: 'req-cache-owner',
      target: { kind: 'new-work', assistantId: assistantA, spaceId: null },
      content: 'owner changed behind cache',
    };
    await mod.pinPersonalBotThreadSubmission(UID, ownerRequest);
    await warmConversationListAndGet(first.conversation.conversation_id, assistantA);
    await mutateStoredConversation(first.conversation.conversation_id, { personal_bot_agent_id: assistantB });
    // The warmed cache must still expose the old DTO; this is the premise under
    // test, not a claim that the service already re-read the changed store.
    expect((await chats.getConversation(UID, first.conversation.conversation_id))?.personal_bot_agent_id).toBe(assistantA);
    await expect(mod.pinPersonalBotThreadSubmission(UID, ownerRequest)).rejects.toThrow(/source|cid|assistant|conflict|corrupt/i);
    await expect(mod.readPersonalBotThreadSubmission(UID, 'req-cache-owner')).rejects.toThrow(/source|cid|assistant|conflict|corrupt/i);

    const second = await chats.createConversation(UID, {
      agentId: assistantA, personalBotAgentId: assistantA, personalBotDefaultScope: true,
    });
    const spaceRequest = {
      requestId: 'req-cache-space',
      target: { kind: 'new-work', assistantId: assistantA, spaceId: null },
      content: 'space changed behind cache',
    };
    const pinnedSpace = await mod.pinPersonalBotThreadSubmission(UID, spaceRequest);
    expect(pinnedSpace.cid).toBe(second.conversation_id);
    await warmConversationListAndGet(pinnedSpace.cid, assistantA, null);
    await mutateStoredConversation(pinnedSpace.cid, { space_id: 'sp_behind_cache' });
    expect((await chats.getConversation(UID, pinnedSpace.cid))?.space_id || null).toBeNull();
    await expect(mod.pinPersonalBotThreadSubmission(UID, spaceRequest)).rejects.toThrow(/source|space|cid|conflict|corrupt/i);
    await expect(mod.readPersonalBotThreadSubmission(UID, 'req-cache-space')).rejects.toThrow(/source|space|cid|conflict|corrupt/i);
  });

  it('rejects when the real source changes during the original strict-claim async read', async () => {
    const mod = requireAdapter();
    const assistantA = await createAssistant('读中 来源甲');
    const assistantB = await createAssistant('读中 来源乙');
    const chats = await import('../../../src/main/features/chats');
    const marked = await createMarkedDefault(assistantA);
    const request = {
      requestId: 'req-source-during-read',
      target: { kind: 'new-work', assistantId: assistantA, spaceId: null },
      content: 'source changes during strict read',
    };
    await mod.pinPersonalBotThreadSubmission(UID, request);
    await warmConversationListAndGet(marked.conversation.conversation_id, assistantA);
    const hit = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    claimBarrier.hit = () => hit.resolve();
    claimBarrier.hold = hold.promise;
    claimBarrier.release = () => hold.resolve();
    const read = mod.readPersonalBotThreadSubmission(UID, 'req-source-during-read');
    void read.catch(() => undefined);
    try {
      await Promise.race([hit.promise, read]);
      await mutateStoredConversation(marked.conversation.conversation_id, { personal_bot_agent_id: assistantB });
      // The original strict reader is operating on this warmed old DTO.
      expect((await chats.getConversation(UID, marked.conversation.conversation_id))?.personal_bot_agent_id).toBe(assistantA);
      hold.resolve();
      await expect(read).rejects.toThrow(/source|cid|assistant|conflict|authority/i);
    } finally {
      hold.resolve();
      await read.catch(() => undefined);
      claimBarrier.hit = null;
      claimBarrier.hold = null;
      claimBarrier.release = null;
    }
  });

  it('rejects when the stored pin is replaced while read is awaiting the strict claim', async () => {
    const mod = requireAdapter();
    const assistantA = await createAssistant('替换 助手甲');
    const assistantB = await createAssistant('替换 助手乙');
    const chats = await import('../../../src/main/features/chats');
    await createMarkedDefault(assistantA);
    const b = await createMarkedDefault(assistantB);
    const request = {
      requestId: 'req-pin-replaced-read',
      target: { kind: 'new-work', assistantId: assistantA, spaceId: null },
      content: 'pin replaced during read',
    };
    const pinned = await mod.pinPersonalBotThreadSubmission(UID, request);
    const originalRecord = await readPinJson('req-pin-replaced-read');
    const hit = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    claimBarrier.hit = () => hit.resolve();
    claimBarrier.hold = hold.promise;
    claimBarrier.release = () => hold.resolve();
    const read = mod.readPersonalBotThreadSubmission(UID, 'req-pin-replaced-read');
    void read.catch(() => undefined);
    try {
      await Promise.race([hit.promise, read]);
      await writePinJson('req-pin-replaced-read', { ...originalRecord, cid: b.conversation.conversation_id });
      hold.resolve();
      await expect(read).rejects.toThrow(/pin|cid|source|conflict|corrupt/i);
      await expect(mod.readPersonalBotThreadSubmission(UID, 'req-pin-replaced-read')).rejects.toThrow(/pin|cid|source|conflict|corrupt/i);
    } finally {
      hold.resolve();
      await read.catch(() => undefined);
      claimBarrier.hit = null;
      claimBarrier.hold = null;
      claimBarrier.release = null;
    }
    expect(pinned.cid).toBe(originalRecord.cid);
  });

  it('does not overwrite an original pin that becomes visible while the first write is waiting to rename', async () => {
    const mod = requireAdapter();
    const assistant = await createAssistant('并发 写入助手');
    const request = {
      requestId: 'req-pin-arrives-during-write',
      target: { kind: 'new-work', assistantId: assistant, spaceId: null },
      content: 'preserve the original pin',
    };
    const first = await mod.pinPersonalBotThreadSubmission(UID, request);
    const file = await pinPath(request.requestId);
    const originalBytes = fs.readFileSync(file, 'utf8') + '\n';
    fs.unlinkSync(file);
    const { default: fsp } = await import('node:fs/promises');
    const write = fsp.writeFile;
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const writeBarrier = vi.spyOn(fsp, 'writeFile').mockImplementation(async (...args) => {
      await write(...args);
      if (typeof args[0] === 'string' && args[0].startsWith(`${file}.`) && args[0].endsWith('.tmp')) {
        reached.resolve();
        await release.promise;
      }
    });
    syncBuiltinESMExports();
    const submit = mod.pinPersonalBotThreadSubmission(UID, request);
    try {
      await Promise.race([reached.promise, submit]);
      expect(fs.existsSync(file)).toBe(false);
      fs.writeFileSync(file, originalBytes, 'utf8');
      release.resolve();
      await expect(submit).rejects.toThrow(/pin|authority|conflict/i);
      expect(fs.readFileSync(file, 'utf8')).toBe(originalBytes);
      await expect(mod.readPersonalBotThreadSubmission(UID, request.requestId)).resolves.toMatchObject({ cid: first.cid });
    } finally {
      release.resolve();
      await submit.catch(() => undefined);
      writeBarrier.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('takes the real lifecycle lock before the request pin lock', async () => {
    const mod = requireAdapter();
    const assistant = await createAssistant('提交 锁序助手');
    const request = {
      requestId: 'request-lock-order',
      target: { kind: 'new-work', assistantId: assistant, spaceId: null },
      content: 'lifecycle first',
    };
    const { fileEditLock } = await import('../../../src/main/util/locks');
    const pinLock = fileEditLock(`${await pinPath(request.requestId)}.lock`);
    const { withAssistantLifecycleGateLock } = await import('../../../src/main/features/assistant_lifecycle/admission');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = withAssistantLifecycleGateLock(UID, assistant, async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const submission = mod.pinPersonalBotThreadSubmission(UID, request);
    void submission.catch(() => undefined);
    try {
      expect(pinLock.isLocked()).toBe(false);
      await pinLock.runExclusive(async () => { expect(fs.existsSync(await pinPath(request.requestId))).toBe(false); });
      release.resolve();
      await expect(submission).resolves.toMatchObject({ requestId: request.requestId, created: true });
    } finally {
      release.resolve();
      await held;
      await submission.catch(() => undefined);
    }
  });

  it('refuses execute replay for a pending assistant and retains the readable original pin', async () => {
    const mod = requireAdapter();
    const assistant = await createAssistant('删除 待办助手');
    const request = {
      requestId: 'request-replay-lifecycle',
      target: { kind: 'new-work', assistantId: assistant, spaceId: null },
      content: 'same pinned intent',
    };
    const initial = await mod.pinPersonalBotThreadSubmission(UID, request);
    const file = await pinPath(request.requestId);
    const originalBytes = fs.readFileSync(file);
    const { writeAssistantLifecycleGate } = await import('../../../src/main/features/assistant_lifecycle/store');
    await writeAssistantLifecycleGate(UID, {
      schemaVersion: 1, ownerId: UID, agentId: assistant, state: 'deletion_pending',
      revision: 'a'.repeat(64), operationId: 'operation-pending', updatedAt: new Date().toISOString(),
    });
    await expect(mod.readPersonalBotThreadSubmission(UID, request.requestId))
      .resolves.toMatchObject({ cid: initial.cid });
    await expect(mod.pinPersonalBotThreadSubmission(UID, request))
      .rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_BLOCKED' });
    expect(fs.readFileSync(file)).toEqual(originalBytes);
  });

  it('returns unavailable for an unknown continuation without creating a conversation or a placeholder pin', async () => {
    const mod = requireAdapter();
    expect(adapter.pinPersonalBotThreadContinuation).toBeTypeOf('function');
    const chats = await import('../../../src/main/features/chats');
    const before = await chats.listPersonalBotConversations(UID, 'missing-assistant', 0);
    const outcome = await mod.pinPersonalBotThreadContinuation(UID, {
      requestId: 'req-continuation-1',
      taskId: 'missing-task',
      content: 'continue unknown',
    }).catch((error: any) => ({ error }));
    if (outcome && outcome.error) expect(String(outcome.error.message || outcome.error)).toMatch(/unavailable|unsupported|not found/i);
    else expect(outcome).toMatchObject({ action: 'unavailable' });
    expect(await chats.listPersonalBotConversations(UID, 'missing-assistant', 0)).toEqual(before);
    // A rejected unknown source leaves no accepted routing pin behind.
    await expect(mod.readPersonalBotThreadSubmission(UID, 'req-continuation-1')).resolves.toBeNull();
  });

  it('rejects a tampered pin cid or submitHash instead of replaying the tampered source', async () => {
    const mod = requireAdapter();
    const assistantA = await createAssistant('篡改 助手甲');
    const assistantB = await createAssistant('篡改 助手乙');
    await createMarkedDefault(assistantA);
    const b = await createMarkedDefault(assistantB);
    const request = {
      requestId: 'req-tamper-cid',
      target: { kind: 'new-work', assistantId: assistantA, spaceId: null },
      content: 'tamper target cid',
    };
    const pinned = await mod.pinPersonalBotThreadSubmission(UID, request);
    const record = await readPinJson('req-tamper-cid');
    await writePinJson('req-tamper-cid', { ...record, cid: b.conversation.conversation_id });
    await expect(mod.pinPersonalBotThreadSubmission(UID, request)).rejects.toThrow(/corrupt|source|cid|receipt|conflict/i);
    await expect(mod.readPersonalBotThreadSubmission(UID, 'req-tamper-cid')).rejects.toThrow(/corrupt|source|cid|receipt|conflict/i);
    // Restore the authentic cid but tamper only the strict-receipt association.
    await writePinJson('req-tamper-cid', { ...record, submitHash: 'b'.repeat(64) });
    await expect(mod.pinPersonalBotThreadSubmission(UID, request)).rejects.toThrow(/corrupt|source|cid|receipt|conflict|hash/i);
    await expect(mod.readPersonalBotThreadSubmission(UID, 'req-tamper-cid')).rejects.toThrow(/corrupt|source|cid|receipt|conflict|hash/i);
    expect(pinned.cid).toBe(record.cid);
  });

  it('rejects replay/read after the target space membership is revoked', async () => {
    const mod = requireAdapter();
    const assistant = await createAssistant('撤权 空间助手');
    const spaceId = await createSpaceWithAgent(assistant);
    const request = {
      requestId: 'req-space-revoked',
      target: { kind: 'new-work', assistantId: assistant, spaceId },
      content: 'space member then revoked',
    };
    const pinned = await mod.pinPersonalBotThreadSubmission(UID, request);
    const spaces = await import('../../../src/main/features/spaces');
    const removed = await spaces.removeSpaceResource(UID, spaceId, 'agent', assistant);
    expect(removed.ok).toBe(true);
    await expect(mod.pinPersonalBotThreadSubmission(UID, request)).rejects.toThrow(/space|scope|unavailable|conflict|authority/i);
    await expect(mod.readPersonalBotThreadSubmission(UID, 'req-space-revoked')).rejects.toThrow(/space|scope|unavailable|conflict|authority/i);
    const chats = await import('../../../src/main/features/chats');
    const conversations = await chats.listPersonalBotConversations(UID, assistant, 0);
    expect(conversations.some((conversation: any) => conversation.conversation_id === pinned.cid)).toBe(true);
  });

  it('fails closed on a literal JSON null pin instead of treating it as missing and overwriting it', async () => {
    const mod = requireAdapter();
    const assistant = await createAssistant('空值 助手');
    await createMarkedDefault(assistant);
    const request = {
      requestId: 'req-null-pin',
      target: { kind: 'new-work', assistantId: assistant, spaceId: null },
      content: 'null pin is corruption',
    };
    const nullPinFile = await pinPath('req-null-pin');
    fs.mkdirSync(path.dirname(nullPinFile), { recursive: true });
    fs.writeFileSync(nullPinFile, 'null', 'utf8');
    const bytes = fs.readFileSync(nullPinFile);
    await expect(mod.readPersonalBotThreadSubmission(UID, 'req-null-pin')).rejects.toThrow(/corrupt|null|pin/i);
    await expect(mod.pinPersonalBotThreadSubmission(UID, request)).rejects.toThrow(/corrupt|null|pin/i);
    expect(fs.readFileSync(nullPinFile)).toEqual(bytes);
  });

  it('keeps an existing pin when the preliminary existence probe reports false', async () => {
    const mod = requireAdapter();
    const assistant = await createAssistant('持久 回执助手');
    const request = {
      requestId: 'req-existing-pin-probe',
      target: { kind: 'new-work', assistantId: assistant, spaceId: null },
      content: 'read real pin bytes',
    };
    const first = await mod.pinPersonalBotThreadSubmission(UID, request);
    const file = await pinPath(request.requestId);
    const originalBytes = fs.readFileSync(file);
    const exists = fs.existsSync;
    const existsProbe = vi.spyOn(fs, 'existsSync').mockImplementation(value => value === file ? false : exists(value));
    syncBuiltinESMExports();
    try {
      await expect(mod.readPersonalBotThreadSubmission(UID, request.requestId)).resolves.toMatchObject({ cid: first.cid });
      await expect(mod.pinPersonalBotThreadSubmission(UID, request)).resolves.toMatchObject({ cid: first.cid, created: false });
      expect(fs.readFileSync(file)).toEqual(originalBytes);
    } finally {
      existsProbe.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('rejects request IDs containing dot or colon before any pin/cid side effect', async () => {
    const mod = requireAdapter();
    const assistant = await createAssistant('键 助手');
    const chats = await import('../../../src/main/features/chats');
    for (const requestId of ['req.with.dot', 'req:with:colon']) {
      await expect(mod.pinPersonalBotThreadSubmission(UID, {
        requestId,
        target: { kind: 'new-work', assistantId: assistant, spaceId: null },
        content: 'invalid original submit key',
      })).rejects.toThrow(/invalid|request|id/i);
      expect(fs.existsSync(await pinPath(requestId))).toBe(false);
    }
    expect(await chats.listPersonalBotConversations(UID, assistant, 0, null)).toHaveLength(0);
  });

  it('does not create a cid/pin when a real space member is revoked while the pin is waiting on the original lifecycle lock', async () => {
    const mod = requireAdapter();
    const assistant = await createAssistant('中途 撤权助手');
    const spaceId = await createSpaceWithAgent(assistant);
    const hit = Promise.withResolvers<void>();
    onResolutionEntered = hit.resolve;
    const { withAssistantLifecycleGateLock } = await import('../../../src/main/features/assistant_lifecycle/admission');
    const releaseLifecycle = Promise.withResolvers<void>();
    const lifecycleHeld = Promise.withResolvers<void>();
    const held = withAssistantLifecycleGateLock(UID, assistant, async () => {
      lifecycleHeld.resolve();
      await releaseLifecycle.promise;
    });
    await lifecycleHeld.promise;
    const pin = mod.pinPersonalBotThreadSubmission(UID, {
      requestId: 'req-space-mid-ensure',
      target: { kind: 'new-work', assistantId: assistant, spaceId },
      content: 'space removed during ensure wait',
    });
    void pin.catch(() => undefined);
    try {
      await Promise.race([hit.promise, pin]);
      const spaces = await import('../../../src/main/features/spaces');
      const removed = await spaces.removeSpaceResource(UID, spaceId, 'agent', assistant);
      expect(removed.ok).toBe(true);
      releaseLifecycle.resolve();
      await expect(pin).rejects.toThrow(/space|scope|unavailable|authority|conflict/i);
      await expect(mod.readPersonalBotThreadSubmission(UID, 'req-space-mid-ensure')).resolves.toBeNull();
      const chats = await import('../../../src/main/features/chats');
      expect(await chats.listPersonalBotConversations(UID, assistant, 0)).toHaveLength(0);
    } finally {
      releaseLifecycle.resolve();
      await held.catch(() => undefined);
      await pin.catch(() => undefined);
      onResolutionEntered = null;
    }
  });
});

it('refuses to pin a skill outside the selected workspace before creating a conversation', async () => {
  const assistantId = await createAssistant('Scoped-skill-assistant');
  const { createSpace } = await import('../../../src/main/features/spaces');
  const created = await createSpace(UID, { name: 'Scoped skill fixture', extra_agents: [assistantId] });
  if (!created.ok) throw new Error('Could not create fixture space');
  await expect(adapter.pinPersonalBotThreadSubmission(UID, {
    requestId: 'req-workspace-skill-unbound',
    target: { kind: 'new-work', assistantId, spaceId: created.space.space_id },
    content: 'Use the selected skill.',
    useSelections: [{ kind: 'skill', id: 'out-of-scope-skill' }],
  })).rejects.toMatchObject({ code: 'E_PERSONAL_BOT_THREAD_SKILL_OUTSIDE_SPACE' });
  const { listSpaceConversations } = await import('../../../src/main/features/chats');
  expect(await listSpaceConversations(UID, created.space.space_id)).toEqual([]);
});

it('rejects dispatch if a selected workspace skill was removed after pinning', async () => {
  const assistantId = await createAssistant('Changed-skill-assistant');
  const skills = await import('../../../src/main/features/skills');
  const spaces = await import('../../../src/main/features/spaces');
  const skill = await skills.createCustomSkillForUser(UID, 'bound-fixture-skill', 'A synthetic bound skill.');
  expect(skill).not.toBeNull();
  const created = await spaces.createSpace(UID, {
    name: 'Changed skill fixture', extra_agents: [assistantId], extra_skills: [skill!.id],
  });
  if (!created.ok) throw new Error('Could not create fixture space');
  const spaceId = created.space.space_id;
  const requestId = 'req-workspace-skill-removed';
  const useSelections = [{ kind: 'skill' as const, id: skill!.id }];
  const content = 'Use the selected workspace skill.';
  const pinned = await adapter.pinPersonalBotThreadSubmission(UID, {
    requestId, target: { kind: 'new-work', assistantId, spaceId }, content, useSelections,
  });
  const payload = { cid: pinned.cid, text: content, use_selections: useSelections };
  const assertCurrent = await adapter.capturePersonalBotThreadDispatch(UID, requestId, payload);
  expect(assertCurrent()).toBe(true);
  const removal = await spaces.removeSpaceResource(UID, spaceId, 'skill', skill!.id);
  expect(removal.ok).toBe(true);
  expect(() => assertCurrent()).toThrow();
  await expect(adapter.capturePersonalBotThreadDispatch(UID, requestId, payload))
    .rejects.toMatchObject({ code: 'E_PERSONAL_BOT_THREAD_SKILL_OUTSIDE_SPACE' });
});

describe('composer batch', () => {
  async function setup(count = 1) {
    const assistantId = await createAssistant('引用助手');
    const spaceId = await createSpaceWithAgent(assistantId);
    const store = await import('../../../src/main/features/cognition/ontology-md/store');
    await store.createOntologyMd(UID, { id: 'manual', title: 'Policy', scope: 'workspace', scopeId: spaceId, access: 'task' });
    const composerReferences: import('../../../src/shared/personal-bot-thread-contract').ComposerReference[] = [];
    for (let n = 0; n < count; n++) {
      const doc = await store.mutateOntologyMd(UID, 'manual', { kind: 'upsertRule', title: 'Policy ' + n, body: 'Check budget ' + n });
      composerReferences.push({ kind: 'asset' as const, source: 'md-rule:manual:' + doc.parsed.rules[n].anchorId });
    }
    return { requestId: 'req-batch', target: { kind: 'new-work' as const, assistantId, spaceId }, content: '核对预算', composerReferences };
  }

  let activeCid: string | undefined;
  function listPinFiles(dir: string): string[] {
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.endsWith('.json') && !name.startsWith('.')) : [];
  }

  async function dispatch(request: Awaited<ReturnType<typeof setup>>) {
    const group = await import('../../../src/main/features/group_chat');
    const pinned = await import('../../../src/main/features/cognition/pinned-context');
    const { cid } = await adapter.pinPersonalBotThreadSubmission(UID, request);
    activeCid = cid;
    const wire = { cid, text: request.content, submit_request_id: request.requestId, composer_references: request.composerReferences };
    const isCurrent = await adapter.capturePersonalBotThreadDispatch(UID, request.requestId, wire);
    return { cid, group, pinned, send: () => group.send({ userId: UID, ...wire, isCurrent }) };
  }

  it('binds all references to the request before dispatch and rejects duplicates and overflow', async () => {
    const request = await setup();
    const { cid } = await dispatch(request);
    await expect(adapter.capturePersonalBotThreadDispatch(UID, request.requestId, { cid, text: request.content })).rejects.toThrow(/conflict/);
    await expect(adapter.pinPersonalBotThreadSubmission(UID, { ...request, composerReferences: [{ kind: 'asset', source: 'another' }] })).rejects.toThrow(/conflict/);
    for (const refs of [[...request.composerReferences, ...request.composerReferences],
      Array.from({ length: 21 }, (_, i) => ({ kind: 'asset' as const, source: 'item' + i }))]) {
      await expect(adapter.pinPersonalBotThreadSubmission(UID, { ...request, requestId: 'bad-batch', composerReferences: refs })).rejects.toThrow(/REFERENCE/);
    }
  });

  it('rejects a missing last asset without leaving a claim or a partial projection', async () => {
    const request = await setup(2);
    request.composerReferences.push({ kind: 'asset', source: 'missing' });
    const { send, group, pinned, cid } = await dispatch(request);
    expect(await send()).toMatchObject({ ok: false, error: 'E_COMPOSER_REFERENCE_INVALID' });
    expect(await group._readSubmitClaimStrict(UID, cid, request.requestId)).toBeNull();
    expect(await pinned.listConversationPinnedAssets(UID, cid)).toEqual([]);
    expect(listPinFiles(pinned.pinnedContextDir(UID))).toEqual([]);
  });

  it('rejects an existing attachment in another space without publishing the valid asset', async () => {
    const request = await setup();
    const spaces = await import('../../../src/main/features/spaces');
    const created = await spaces.createSpace(UID, { name: '其他工作室', extra_agents: [request.target.assistantId] });
    if (!created.ok) throw new Error('other space unavailable');
    const other = created.space.space_id;
    const source = await createPersonalConversation(request.target.assistantId, other);
    const { chatAttachmentDir } = await import('../../../src/main/paths');
    const { conversationMessageFile } = await import('../../../src/main/util/project-layout');
    const from = source.conversation_id;
    const dir = chatAttachmentDir(UID, from);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'budget.xlsx'), 'private');
    const file = conversationMessageFile(UID, from);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ id: 'msg-old', from: 'user', to: [request.target.assistantId],
      ts: new Date().toISOString(), text: 'budget', attachments: ['budget.xlsx'] }) + '\n');
    request.composerReferences.push({ kind: 'artifact', source: from, name: 'budget.xlsx' });
    const { send, pinned, cid } = await dispatch(request);
    expect(await send()).toMatchObject({ ok: false, error: 'E_COMPOSER_REFERENCE_INVALID' });
    expect(await pinned.listConversationPinnedAssets(UID, cid)).toEqual([]);
    expect(listPinFiles(pinned.pinnedContextDir(UID))).toEqual([]);
  });

  it('keeps a staged batch invisible when append fails and reconciles only its original message', async () => {
    const request = await setup(2);
    const { cid, pinned, send } = await dispatch(request);
    const { conversationMessageFile } = await import('../../../src/main/util/project-layout');
    const file = conversationMessageFile(UID, cid);
    const append = fs.promises.appendFile;
    let interrupted = false;
    const fault = vi.spyOn(fs.promises, 'appendFile').mockImplementation(async (target, data, opts) => {
      if (target === file && !interrupted) {
        interrupted = true;
        throw new Error('simulated append failure');
      }
      return append(target, data, opts);
    });
    syncBuiltinESMExports();
    try {
      expect(await send()).toMatchObject({ ok: false, error: 'simulated append failure' });
      expect(await pinned.listConversationPinnedAssets(UID, cid)).toEqual([]);
    } finally { fault.mockRestore(); syncBuiltinESMExports(); }
    expect(await send()).toMatchObject({ ok: true });
    const listed = await pinned.listConversationPinnedAssets(UID, cid);
    expect(listed).toHaveLength(2);
    const pinId = listed[0].projectionId;
    expect(await pinned.readPinnedContext(UID, pinId)).toMatchObject({ status: 'confirmed' });
    const context = await pinned.resolveConversationPinnedContext(UID, cid, {
      agentId: request.target.assistantId, workspaceId: request.target.spaceId,
    });
    expect(context.citations.map(c => c.assetId)).toEqual(request.composerReferences.map(r => r.source));
    expect(context.promptBlock).toContain('Check budget 0');
    expect(context.promptBlock).toContain('Check budget 1');
  });

  afterEach(async () => {
    const bus = await import('../../../src/main/features/group_chat/bus');
    const cid = activeCid;
    activeCid = undefined;
    if (!cid) return;
    // Other cases intentionally leave a synthetic Shell turn open. Only
    // drain this submission and its durable writes before dropping its root.
    await vi.waitFor(() => {
      expect(bus.isQuiescent(UID, cid)).toBe(true);
      expect(bus._cidStateForTest(UID, cid)?.backgroundWrites.size ?? 0).toBe(0);
    }, { timeout: process.platform === 'win32' ? 30_000 : 5000 });
  });

  it('publishes all 20 selections once, including on lost acknowledgement and concurrent replay', async () => {
    const request = await setup(20);
    const { send, group, pinned, cid } = await dispatch(request);
    group._setSubmitPersistenceHooksForTest({ afterMessageAppend: async () => { throw new Error('receipt lost'); } });
    try {
      const results = await Promise.all([send(), send()]);
      expect(results).toMatchObject([{ ok: true }, { ok: true }]);
      const receipt = await adapter.readPersonalBotThreadSubmission(UID, request.requestId);
      expect(receipt?.claim?.state).toBe('accepted');
      const listed = await pinned.listConversationPinnedAssets(UID, cid);
      expect(listed).toHaveLength(20);
      const pinId = listed[0].projectionId;
      const pinRecord = await pinned.readPinnedContext(UID, pinId);
      expect(pinRecord).toMatchObject({
        status: 'confirmed',
        taskRunId: receipt!.claim!.runId,
      });
      expect(pinRecord?.items.map(i => i.assetId)).toEqual(request.composerReferences.map(r => r.source));
      await pinned.revokePinnedContext(UID, pinId);
      expect(await send()).toMatchObject({ ok: true });
      expect(await pinned.listConversationPinnedAssets(UID, cid)).toEqual([]);
    } finally { group._setSubmitPersistenceHooksForTest(null); }
  });
});
