/** Real project move -> original accepted send -> durable host records/claim.
 * This tests claim ownership, not completed execution or learning authorization.
 * No hand-built Run/message/claim, layout/cache replacement or live model. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';
const probe = vi.hoisted(() => ({ calls: 0, forbidden: [] as string[] }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock('../../../../src/main/features/kb_embed', () => ({
  embedQuery: async () => { throw new Error('No project-claim fixture embedding'); }, closeEmbedder() {},
}));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel() {
    probe.calls += 1;
    yield { type: 'final', text: 'Synthetic project-claim original reply. <agent-result status="success" />' };
    yield { type: 'done' };
  },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
  abortActiveSessionsForConversation: () => 0, hasActiveSession: () => false,
}));
vi.mock('../../../../src/main/model/core-agent/runner', () => ({ buildRunner: async () => {
  probe.forbidden.push('model runner'); throw new Error('No project-claim fixture model runner');
} }));
vi.mock('../../../../src/main/features/cogseed_runtime/worker-process', async original => {
  const actual = await original<typeof import('../../../../src/main/features/cogseed_runtime/worker-process')>();
  const blocked = { async *run() { probe.forbidden.push('worker'); throw new Error('Worker forbidden'); }, async shutdown() {} };
  return { ...actual, createRuntimeWorkerService: () => blocked, defaultRuntimeWorkerService: blocked };
});
const uid = 'project-claim-user', agentId = 'project-claim-assistant', projectId = 'project-claim-original';
let root: string, previous: string | undefined, cid: string;
beforeEach(async () => {
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-submit-claim-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules(); probe.calls = 0; probe.forbidden = []; cid = '';
  const block = (name: string) => (() => { probe.forbidden.push(name); throw new Error('Forbidden ' + name); }) as any;
  vi.spyOn(childProcess, 'spawn').mockImplementation(block('spawn'));
  vi.spyOn(childProcess, 'execFile').mockImplementation(block('execFile'));
  vi.spyOn(http, 'request').mockImplementation(block('http'));
  vi.spyOn(https, 'request').mockImplementation(block('https'));
  vi.spyOn(globalThis, 'fetch').mockImplementation(block('fetch'));
  syncBuiltinESMExports();
  (await import('../../../../src/main/features/users')).activateUser(uid);
  const paths = await import('../../../../src/main/paths');
  fs.mkdirSync(paths.agentDir(uid, agentId), { recursive: true });
  fs.writeFileSync(paths.agentDefinitionFile(uid, agentId), JSON.stringify({
    agent_id: agentId, name: 'Synthetic project claim assistant', workflow: 'Give a bounded synthetic reply.', skill_list: [],
  }));
  // Project creation UI/API is retired. Seed only labelled pre-existing legacy
  // project metadata; conversation move and every execution artifact use owners.
  const at = new Date().toISOString();
  await (await import('../../../../src/main/storage')).writeJson(paths.projectMetaFile(uid, projectId), {
    project_id: projectId, name: 'Synthetic pre-existing legacy project', owner_uid: uid, created_at: at, updated_at: at,
  });
  cid = (await (await import('../../../../src/main/features/personal_bot')).openPersonalBotConversation(uid, { agentId })).conversation_id;
  const chats = await import('../../../../src/main/features/chats');
  expect(await chats.batchUpdateConversationProject(uid, [cid], projectId)).toMatchObject({ ok: true, updated: 1 });
  expect(await chats.getConversation(uid, cid)).toMatchObject({ conversation_id: cid, personal_bot_agent_id: agentId, project_id: projectId });
});
afterEach(async () => {
  if (cid) await (await import('../../../../src/main/features/group_chat/bus')).dropConv(uid, cid);
  await drainMainRuntimeForTest(uid);
  (await import('../../../../src/main/util/boot_init'))._resetForTests();
  vi.restoreAllMocks(); syncBuiltinESMExports();
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});
async function originalProjectSend() {
  const api = await import('../../../../src/main/features/group_chat');
  const requestId = 'req-project-claim-source';
  const sent = await api.send({ userId: uid, cid, text: 'Give one synthetic project reply.', submit_request_id: requestId });
  expect(sent.ok, sent.error).toBe(true);
  expect(sent.msg).toMatchObject({ from: 'user', to: [agentId], member_snapshot: { personal_bot_root: true, personal_bot_owner_id: agentId } });
  const bus = await import('../../../../src/main/features/group_chat/bus');
  await vi.waitFor(() => expect(bus.isQuiescent(uid, cid)).toBe(true));
  const callsAfterSend = probe.calls;
  const paths = await import('../../../../src/main/paths');
  // Acceptance is durable before execution. Prove the original host artifacts,
  // without requiring a model turn or priming the layout hint for the reader.
  expect(sent.msg!.run_id).toEqual(expect.any(String));
  expect(sent.msg!.run_id).not.toBe('');
  const projectChats = paths.projectChatsDir(uid, projectId);
  const messageFile = path.join(projectChats, cid + '.jsonl');
  expect(fs.existsSync(messageFile), 'original send must persist its project message').toBe(true);
  const rows = fs.readFileSync(messageFile, 'utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
  const messages = rows.filter(row => row.id === sent.msg!.id);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({
    id: sent.msg!.id, from: 'user', to: [agentId],
    action_request_id: requestId, run_id: sent.msg!.run_id,
    member_snapshot: { personal_bot_root: true, personal_bot_owner_id: agentId },
  });
  const runFile = path.join(projectChats, cid, 'runs', sent.msg!.run_id! + '.json');
  expect(fs.existsSync(runFile), 'original send must persist its project Run').toBe(true);
  const run = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  expect(run).toMatchObject({ version: 1, cid, run_id: sent.msg!.run_id,
    input_snapshot: { personal_bot_root: true, personal_bot_owner_id: agentId,
      submitted_text: 'Give one synthetic project reply.' } });
  expect(run.input_snapshot.member_agent_ids).toContain(agentId);
  // Passive physical paths do not mutate conversationLayout's hint cache.
  const file = path.join(paths.projectChatsDir(uid, projectId), cid, 'submit-claims', requestId + '.json');
  const globalFile = path.join(paths.userChatsDir(uid), cid, 'submit-claims', requestId + '.json');
  expect(fs.existsSync(file)).toBe(true); expect(fs.existsSync(globalFile)).toBe(false);
  const claim = JSON.parse(fs.readFileSync(file, 'utf8'));
  expect(claim).toMatchObject({ version: 1, state: 'accepted', request_id: requestId,
    message_id: messages[0].id, run_id: run.run_id, recipient_ids: [agentId] });
  expect(probe.forbidden).toEqual([]);
  return { api, requestId, sent, file, globalFile, claim, callsAfterSend };
}
describe('project submit claim original owner', () => {
  it('finds the actual project accepted claim hintlessly after an unrelated global-scope probe', async () => {
    const f = await originalProjectSend();
    const bytes = fs.readFileSync(f.file);
    // Reproduce a real public legacy global-path probe, not a private-cache
    // write or a UI workspace guess. It must not relocate the claim owner.
    const layout = await import('../../../../src/main/util/project-layout');
    expect(layout.conversationLayout(uid, cid, null).projectId).toBeNull();
    expect(await f.api._readSubmitClaimStrict(uid, cid, f.requestId)).toMatchObject({
      state: 'accepted', request_id: f.requestId, message_id: f.sent.msg!.id, run_id: f.sent.msg!.run_id,
    });
    expect(fs.readFileSync(f.file)).toEqual(bytes);
    expect(fs.existsSync(f.globalFile)).toBe(false);
    expect(probe.calls).toBe(f.callsAfterSend); expect(probe.forbidden).toEqual([]);
  });
  it('rejects an invalid actual project claim instead of hiding it as missing at the global root', async () => {
    const f = await originalProjectSend();
    const invalid = JSON.stringify({ ...f.claim, request_id: 'different-request-cannot-authorize-source' });
    fs.writeFileSync(f.file, invalid);
    const layout = await import('../../../../src/main/util/project-layout');
    expect(layout.conversationLayout(uid, cid, null).projectId).toBeNull();
    await expect(f.api._readSubmitClaimStrict(uid, cid, f.requestId)).rejects.toThrow('invalid durable submit claim');
    expect(fs.readFileSync(f.file, 'utf8')).toBe(invalid);
    expect(fs.existsSync(f.globalFile)).toBe(false);
    expect(probe.calls).toBe(f.callsAfterSend); expect(probe.forbidden).toEqual([]);
  });
});
