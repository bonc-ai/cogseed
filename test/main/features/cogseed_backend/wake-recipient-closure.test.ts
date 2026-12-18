import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const storageBoundary = vi.hoisted(() => ({ afterWrite: null as null | ((file: string, body: unknown) => void) }));
vi.mock('node:fs/promises', async importActual => {
  const real = await importActual<typeof import('node:fs/promises')>();
  return { ...real, writeFile: async (...args: Parameters<typeof real.writeFile>) => {
    const result = await real.writeFile(...args); storageBoundary.afterWrite?.(String(args[0]), args[1]); return result;
  } };
});

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../../../src/main/features/kb_embed', () => ({ embedQuery: async () => { throw new Error('no embedding in routing fixture'); }, closeEmbedder() {} }));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel() { throw new Error('unexpected model call in routing fixture'); },
  async chatWithModel() { throw new Error('unexpected model call in routing fixture'); },
  abortActiveSessionsForConversation: () => 0, hasActiveSession: () => false,
}));

const uid = 'wake-routing-user', cid = 'wake-routing-conv';
let root: string, previous: string | undefined;
let controller: { shutdown(): Promise<void> } | undefined;
beforeEach(async () => {
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-routing-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules(); controller = undefined;
  storageBoundary.afterWrite = null;
  (await import('../../../../src/main/features/users')).activateUser(uid);
  for (const id of ['old', 'replacement', 'newer']) {
    const dir = path.join(root, uid, 'cloud/agents', id); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ agent_id: id, name: id, description_en: 'Routing fixture', workflow: 'Return the fixed fixture result.' }));
  }
  await (await import('../../../../src/main/features/chats')).createConversation(uid, { conversationId: cid, title: 'Routing fixture' });
  await (await import('../../../../src/main/features/group_chat/state')).setActiveRecipient(uid, cid, 'old');
});
afterEach(async () => {
  vi.restoreAllMocks();
  storageBoundary.afterWrite = null;
  await controller?.shutdown();
  await drainMainRuntimeForTest(uid);
  process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function pending(messageId = 'message-one', target = 'replacement') {
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const run = await store.createRun({ uid, cid, submittedText: 'Bounded fixture task', memberAgentIds: [target], mentionAgentIds: [target] });
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const message = await bus.enqueue({ uid, cid, fromActorId: 'user', text: 'Bounded fixture task', forceTo: [target], messageId, runId: run!.run_id });
  const wake = await import('../../../../src/main/features/p3394/wake-service');
  const request = await wake.getWakeRequest(uid, message.wake_requests![0].id);
  return { store, run: run!, bus, message, request: request! };
}

async function fixedRuntime(text = 'Fixed routing result.') {
  const runtime = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
  const inputs: any[] = [];
  const real = runtime.createCogSeedRuntimeController({
    runtime: { async *run(_uid: string, input: any) {
      inputs.push(input);
      yield { type: 'result', request_id: input.request_id, runtime_session_id: input.runtime_session_id, status: 'completed', text };
    }, async shutdown() {} } as any,
    projectTaskEvent: async () => {},
  });
  controller = real;
  const start = vi.spyOn(runtime.cogseedRuntimeController, 'startCogSeedTask').mockImplementation((u, input) => real.startCogSeedTask(u, input));
  return { real, inputs, start };
}

describe('wake recipient closure', () => {
  it.each(['cancelled', 'corrupt'] as const)('isolates %s old admission from unrelated wake approval', async kind => {
    const p = await pending(); const runtime = await fixedRuntime('Confirm. <commander-result status="waiting_input" />');
    const state = await import('../../../../src/main/features/group_chat/state');
    vi.spyOn(state, 'commitWakeRecipientIntent').mockRejectedValueOnce(new Error('interrupted routing sync'));
    const { decideWakeRequest } = await import('../../../../src/main/features/p3394/wake-controller');
    expect(await decideWakeRequest(uid, { requestId: p.request.id, decision: 'approve' })).toMatchObject({ ok: false, error: 'interrupted routing sync' });
    const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
    const task = await tasks.readCogSeedTaskByRequestIdStrict(uid, `req-wake-${p.request.id}`);
    await runtime.real.waitForTaskTurn(uid, task!.taskId);
    if (kind === 'cancelled') {
      await runtime.real.cancelCogSeedTask(uid, task!.taskId);
      expect(await tasks.readCogSeedTask(uid, task!.taskId)).toMatchObject({ status: 'cancelled' });
    } else {
      const file = (await import('../../../../src/main/features/cogseed_backend/paths')).cogseedTaskFile(uid, task!.taskId);
      const changed = JSON.parse(fs.readFileSync(file, 'utf8')); changed.agentId = 'newer';
      fs.writeFileSync(file, JSON.stringify(changed));
    }
    const wake = await import('../../../../src/main/features/p3394/wake-service');
    await expect(wake.listWakeRequests(uid)).resolves.toBeInstanceOf(Array);
    const old = await wake.getWakeRequest(uid, p.request.id);
    expect(old?.status).toBe(kind === 'cancelled' ? 'expired' : 'approved');
    const otherCid = 'unrelated-routing-conv';
    await (await import('../../../../src/main/features/chats')).createConversation(uid, { conversationId: otherCid, title: 'Unrelated fixture' });
    const other = await wake.evaluateWake(uid, { conversationId: otherCid, agentId: 'newer', source: 'user_mention', sourceActorId: 'user', sourceMessageId: 'other-source', objective: 'other task', dispatchPayload: { text: 'other task' } });
    await expect(wake.approveWakeRequest(uid, other.request.id)).resolves.toMatchObject({ request: { status: 'approved' } });
    const routing = await import('../../../../src/main/features/group_chat/recipient-intent');
    await expect(routing.readAdmittedWakeTask(uid, p.request)).rejects.toThrow();
    expect(runtime.start).toHaveBeenCalledTimes(1);
    expect((await state.readState(uid, cid)).active_recipient).toBe('old');
  });

  it('keeps first append and intent recording inside the handback state owner', async () => {
    const state = await import('../../../../src/main/features/group_chat/state');
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    let writes = 0;
    const record = state.recordUserRecipientIntent(uid, cid, { messageId: 'append-owner', targetId: 'replacement' }, async () => {
      ++writes; entered(); await held; return null;
    });
    await started;
    const handback = state.setActiveRecipient(uid, cid, 'commander');
    release();
    const result = await record;
    await handback;
    expect(result).toMatchObject({ duplicate: null });
    expect(writes).toBe(1);
    expect((await state.readState(uid, cid)).latest_user_recipient_intent).toBeUndefined();
  });

  it('binds the actual persisted source and records intent without granting the pending floor', async () => {
    const p = await pending();
    expect(p.message.to).toEqual(['user']);
    expect(p.request.source_message_id).toBe(p.message.id);
    const state = await import('../../../../src/main/features/group_chat/state');
    expect(await state.readState(uid, cid)).toMatchObject({ active_recipient: 'old', latest_user_recipient_intent: { messageId: p.message.id, targetId: 'replacement' } });
  });

  it('reuses only the same source pending request, never a new message with the same text', async () => {
    const wake = await import('../../../../src/main/features/p3394/wake-service');
    const input = { conversationId: cid, agentId: 'replacement', source: 'user_mention' as const, sourceActorId: 'user', objective: 'same text', dispatchPayload: { text: 'same text' } };
    const a = await wake.evaluateWake(uid, { ...input, sourceMessageId: 'source-a' });
    const replay = await wake.evaluateWake(uid, { ...input, sourceMessageId: 'source-a' });
    const b = await wake.evaluateWake(uid, { ...input, sourceMessageId: 'source-b' });
    expect(replay.request.id).toBe(a.request.id);
    expect(b.request.id).not.toBe(a.request.id);
    expect(b.request.source_message_id).toBe('source-b');
  });

  it('updates the real floor only after exact durable Runtime admission and emits routing state', async () => {
    const p = await pending(); const runtime = await fixedRuntime();
    const { approveWakeRequest } = await import('../../../../src/main/features/p3394/wake-service');
    const { request } = await approveWakeRequest(uid, p.request.id);
    const events: any[] = []; const off = p.bus.subscribe(uid, cid, event => events.push(event));
    try {
      await (await import('../../../../src/main/features/cogseed_backend/p3394-wake-dispatcher')).cogseedWakeDispatcher.dispatch(uid, request, { targetInteractive: true });
      expect((await (await import('../../../../src/main/features/group_chat/state')).readState(uid, cid)).active_recipient).toBe('replacement');
      const task = await (await import('../../../../src/main/features/cogseed_backend/task-store')).readCogSeedTaskByRequestIdStrict(uid, `req-wake-${request.id}`);
      expect(task).toMatchObject({ conversationId: cid, agentId: 'replacement', groupChatRunId: p.run.run_id });
      expect((await (await import('../../../../src/main/features/cogseed_backend/event-store')).readCogSeedTaskEvents(uid, task!.taskId)).some(e => e.type === 'task.queued' || e.type === 'task.started')).toBe(true);
      expect(events.some(e => e.type === 'state_changed' && e.state.active_recipient === 'replacement')).toBe(true);
      expect(runtime.start).toHaveBeenCalledTimes(1);
    } finally { off(); }
  });

  it.each(['newer', 'commander', 'model', 'multi'] as const)('late approval cannot replace a later %s routing submission', async target => {
    const p = await pending();
    const state = await import('../../../../src/main/features/group_chat/state');
    await state.setActiveRecipient(uid, cid, 'newer');
    await state.recordUserRecipientIntent(uid, cid, { messageId: 'message-newer', ...(target === 'newer' ? { targetId: target } : {}) }, async () => null);
    await fixedRuntime();
    const { request } = await (await import('../../../../src/main/features/p3394/wake-service')).approveWakeRequest(uid, p.request.id);
    await (await import('../../../../src/main/features/cogseed_backend/p3394-wake-dispatcher')).cogseedWakeDispatcher.dispatch(uid, request, { targetInteractive: true });
    expect((await state.readState(uid, cid)).active_recipient).toBe('newer');
  });

  it.each(['handoff', 'handback', 'abort', 'history'] as const)('invalidates an old intent on %s under the state owner', async kind => {
    await pending(); const s = await import('../../../../src/main/features/group_chat/state');
    if (kind === 'handoff') await s.commitHandoffState(uid, cid, { recipient_id: 'newer' });
    if (kind === 'handback') await s.setActiveRecipient(uid, cid, 'commander');
    if (kind === 'abort') await s.abortConversationRoutingState(uid, cid);
    if (kind === 'history') await s.resetConversationRoutingState(uid, cid);
    expect((await s.readState(uid, cid)).latest_user_recipient_intent).toBeUndefined();
  });

  it('a duplicate persisted message cannot re-promote its old intent or floor', async () => {
    const p = await pending(); const s = await import('../../../../src/main/features/group_chat/state');
    await s.setActiveRecipient(uid, cid, 'newer');
    await s.recordUserRecipientIntent(uid, cid, { messageId: 'message-newer', targetId: 'newer' }, async () => null);
    await p.bus.enqueue({ uid, cid, fromActorId: 'user', text: 'Bounded fixture task', forceTo: ['replacement'], messageId: p.message.id, runId: p.run.run_id });
    expect(await s.readState(uid, cid)).toMatchObject({ active_recipient: 'newer', latest_user_recipient_intent: { messageId: 'message-newer', targetId: 'newer' } });
  });

  it('refuses an approved source that never persisted without starting Runtime', async () => {
    const wake = await import('../../../../src/main/features/p3394/wake-service');
    const result = await wake.evaluateWake(uid, { conversationId: cid, agentId: 'replacement', source: 'user_mention', sourceActorId: 'user', sourceMessageId: 'never-written', objective: 'work', dispatchPayload: { text: 'work' } });
    const { request } = await wake.approveWakeRequest(uid, result.request.id); const runtime = await fixedRuntime();
    await expect((await import('../../../../src/main/features/cogseed_backend/p3394-wake-dispatcher')).cogseedWakeDispatcher.dispatch(uid, request, { targetInteractive: true })).rejects.toThrow('source');
    expect(runtime.start).not.toHaveBeenCalled();
    expect((await (await import('../../../../src/main/features/group_chat/state')).readState(uid, cid)).active_recipient).toBe('old');
  });

  it('repairs admission-before-floor failure through decideWakeRequest after actor completion, without relaunch', async () => {
    const p = await pending(); const runtime = await fixedRuntime();
    const s = await import('../../../../src/main/features/group_chat/state');
    const fail = vi.spyOn(s, 'commitWakeRecipientIntent').mockRejectedValueOnce(new Error('synthetic interrupted floor write'));
    const { decideWakeRequest } = await import('../../../../src/main/features/p3394/wake-controller');
    expect(await decideWakeRequest(uid, { requestId: p.request.id, decision: 'approve' })).toMatchObject({ ok: false, error: 'synthetic interrupted floor write' });
    expect(runtime.start).toHaveBeenCalledTimes(1);
    const task = await (await import('../../../../src/main/features/cogseed_backend/task-store')).readCogSeedTaskByRequestIdStrict(uid, `req-wake-${p.request.id}`);
    await runtime.real.waitForTaskTurn(uid, task!.taskId);
    await p.store.recordRunActorTerminal(uid, cid, p.run.run_id, 'replacement', { terminal: 'done', messages: 1 });
    fail.mockRestore();
    await (await import('../../../../src/main/features/p3394/wake-service')).listWakeRequests(uid, cid);
    expect((await decideWakeRequest(uid, { requestId: p.request.id, decision: 'approve' })).ok).toBe(true);
    expect((await s.readState(uid, cid)).active_recipient).toBe('replacement');
    expect(runtime.start).toHaveBeenCalledTimes(1);
    expect(runtime.inputs).toHaveLength(1);
  });

  it('rechecks the host guard at the actual state final rename', async () => {
    await pending(); const s = await import('../../../../src/main/features/group_chat/state');
    let valid = true;
    storageBoundary.afterWrite = (file, body) => {
      if (file.includes('state.json') && String(body).includes('"active_recipient": "replacement"')) valid = false;
    };
    try { await expect(s.commitWakeRecipientIntent(uid, cid, { messageId: 'message-one', targetId: 'replacement' }, () => valid)).rejects.toThrow(); }
    finally { storageBoundary.afterWrite = null; }
    expect((await s.readState(uid, cid)).active_recipient).toBe('old');
  });

  it.each(['account', 'scope', 'source', 'cid', 'request'] as const)('refuses stale %s evidence at routing synchronization', async change => {
    const p = await pending(); const runtime = await fixedRuntime();
    const { request } = await (await import('../../../../src/main/features/p3394/wake-service')).approveWakeRequest(uid, p.request.id);
    const routing = await import('../../../../src/main/features/group_chat/recipient-intent');
    const proof = await routing.captureWakeRecipientAuthority(uid, request);
    if (change === 'account') {
      const users = await import('../../../../src/main/features/users'); users.activateUser('other-account');
      expect(() => proof()).toThrow();
      users.activateUser(uid);
      // activateUser's CJS best-effort cache flush uses a separate module in
      // Vitest; invoke that same lifecycle seam on this ESM test instance.
      (await import('../../../../src/main/model/core-agent/session-store'))._evictAll();
      expect(() => proof()).toThrow();
      expect(runtime.start).not.toHaveBeenCalled(); return;
    }
    if (change === 'scope') {
      const spaces = await import('../../../../src/main/features/spaces');
      const space = await spaces.createSpace(uid, { name: 'Restricted', extra_agents: ['newer'] });
      if (!space.ok) throw new Error('space fixture failed');
      await (await import('../../../../src/main/features/chats')).updateConversation(uid, cid, { space_id: space.space.space_id });
    }
    if (change === 'source') {
      const layout = (await import('../../../../src/main/util/project-layout')).conversationLayout(uid, cid);
      const text = fs.readFileSync(layout.messageFile, 'utf8');
      fs.writeFileSync(layout.messageFile, text.split('\n').filter(Boolean).map(line => { const row = JSON.parse(line); if (row.id === p.message.id) row.deleted_at = 'deleted'; return JSON.stringify(row); }).join('\n') + '\n');
    }
    const altered = change === 'cid' ? { ...request, conversation_id: 'other-conversation' }
      : change === 'request' ? { ...request, id: 'wrong-request' } : request;
    await expect((await import('../../../../src/main/features/cogseed_backend/p3394-wake-dispatcher')).cogseedWakeDispatcher.dispatch(uid, altered, { targetInteractive: true })).rejects.toThrow();
    expect(runtime.start).not.toHaveBeenCalled();
    expect((await (await import('../../../../src/main/features/group_chat/state')).readState(uid, cid)).active_recipient).toBe('old');
  });
});
