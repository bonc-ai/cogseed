/** Original main boot seam: startKstarClosureOrchestrators ->
 * startGroupKstarClosure -> real subscribeTaskTerminals. Electron is not started.
 * The existing subscribe injection only observes/delays/replays genuine frozen
 * notifications; capture, admission, typed resolution, Run, source and stores
 * remain real. No event/none/formal/task success record is hand-authored.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import type { TaskTerminalEvent, TaskTerminalListener } from '../../../../src/main/features/group_chat/bus';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const state = vi.hoisted(() => ({ open: false, businessCalls: 0, toolResults: [] as any[], forbidden: [] as string[] }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock('../../../../src/main/features/recall/prompt-injection', async original => ({
  ...await original<typeof import('../../../../src/main/features/recall/prompt-injection')>(),
  // No unrelated retrieval in a terminal/classification fixture. This supplies
  // no source/classification/grant and does not replace admission or review.
  buildRecallTurnPromptContext: async () => ({ promptBlock: '', citations: [] }),
}));
vi.mock('../../../../src/main/features/kb_embed', () => ({
  embedQuery: async () => { throw new Error('No consumer fixture embedding'); }, closeEmbedder() {},
}));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel(options: any) {
    state.businessCalls++;
    if (state.open) {
      const tool = options.extraTools?.find((entry: any) => entry.name === 'kstar_task');
      if (!tool) throw new Error('Original personal-root kstar_task must be mounted');
      state.toolResults.push(await tool.execute({ action: 'open', goal: 'Track the bounded reconciliation check.' },
        { signal: new AbortController().signal }));
    }
    yield { type: 'final', text: 'For future reconciliation, add the original rows and independently check original equals allowed plus excluded. <agent-result status="success" />' };
    yield { type: 'done' };
  },
  async chatWithModel() { state.forbidden.push('secondary model'); throw new Error('Consumer fixture has no secondary model'); },
  abortActiveSessionsForConversation: () => 0, hasActiveSession: () => false,
}));
vi.mock('../../../../src/main/model/core-agent/runner', () => ({ buildRunner: async () => {
  state.forbidden.push('learning model'); throw new Error('Queue consumer must not run a learning model');
} }));
vi.mock('../../../../src/main/features/cogseed_runtime/worker-process', async original => {
  const actual = await original<typeof import('../../../../src/main/features/cogseed_runtime/worker-process')>();
  const blocked = { async *run() { state.forbidden.push('worker'); throw new Error('Consumer fixture has no worker'); }, async shutdown() {} };
  return { ...actual, createRuntimeWorkerService: () => blocked, defaultRuntimeWorkerService: blocked };
});

const uid = 'ordinary-consumer-user', assistantId = 'ordinary-consumer-assistant';
const SOURCE_TEXT = 'Track the bounded reconciliation report. For every future reconciliation, always add the original rows and independently check that the original total equals allowed total plus excluded total.';
let root: string, prior: string | undefined, cid: string;
const stoppers: Array<() => void> = [];
beforeEach(async () => {
  prior = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ordinary-terminal-consumer-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules(); cid = '';
  Object.assign(state, { open: false, businessCalls: 0, toolResults: [], forbidden: [] });
  const block = (name: string) => (() => { state.forbidden.push(name); throw new Error('Forbidden ' + name); }) as any;
  vi.spyOn(childProcess, 'spawn').mockImplementation(block('spawn'));
  vi.spyOn(childProcess, 'execFile').mockImplementation(block('execFile'));
  vi.spyOn(http, 'request').mockImplementation(block('http'));
  vi.spyOn(https, 'request').mockImplementation(block('https'));
  vi.spyOn(globalThis, 'fetch').mockImplementation(block('fetch')); syncBuiltinESMExports();
  (await import('../../../../src/main/features/users')).activateUser(uid);
  const paths = await import('../../../../src/main/paths');
  const workspace = path.join(root, 'original-workspace'); fs.mkdirSync(workspace);
  (await import('../../../../src/main/features/user_workspace')).setWorkspacePath(uid, workspace);
  fs.mkdirSync(paths.agentDir(uid, assistantId), { recursive: true });
  fs.writeFileSync(paths.agentDefinitionFile(uid, assistantId), JSON.stringify({ agent_id: assistantId,
    name: 'Original source owner', workflow: 'Explain one bounded reconciliation check.', skill_list: [] }));
  cid = (await (await import('../../../../src/main/features/personal_bot')).openPersonalBotConversation(uid,
    { mode: 'new', agentId: assistantId })).conversation_id;
  await (await import('../../../../src/main/features/chats')).updateConversation(uid, cid,
    { title: 'Original consumer source', title_manually_set: true });
  await (await import('../../../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(uid,
    { enabled: true, reviewPolicy: 'manual' });
});
afterEach(async () => {
  try {
    for (const stop of stoppers.splice(0)) stop();
    if (cid) {
      await (await import('../../../../src/main/features/group_chat/bus')).dropConv(uid, cid);
      await (await import('../../../../src/main/features/kstar/task-closure')).cancelAutoClose(uid, cid);
    }
    await drainMainRuntimeForTest(uid);
    (await import('../../../../src/main/util/boot_init'))._resetForTests();
    expect(state.forbidden).toEqual([]);
  } finally {
    vi.restoreAllMocks(); syncBuiltinESMExports();
    if (prior === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = prior;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function originalDelivery(requestId: string, text = SOURCE_TEXT) {
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const events: Array<{ event: TaskTerminalEvent; durableAtEmission: any }> = [];
  const off = bus.subscribeTaskTerminals(event => {
    if (event.user_id !== uid || event.conversation_id !== cid) return;
    events.push({ event, durableAtEmission: JSON.parse(fs.readFileSync(runs.runFileOf(uid, cid, event.run_id), 'utf8')) });
  });
  stoppers.push(off);
  const api = await import('../../../../src/main/features/group_chat');
  const sent = await api.send({ userId: uid, cid, text, submit_request_id: requestId });
  expect(sent.ok, JSON.stringify(sent)).toBe(true);
  await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 10000 }); off();
  const event = events[0].event;
  expect(bus.isQuiescent(uid, cid)).toBe(true);
  const run = await runs.readRun(uid, cid, sent.msg!.run_id!);
  expect(run).toMatchObject({ status: 'completed', cid, run_id: event.run_id,
    input_snapshot: { personal_bot_root: true, personal_bot_owner_id: assistantId } });
  if (!run?.owner_final_delivery_step_id) throw new Error('Original formal-delivery receipt missing');
  expect(runs.hasRunExecutionUncertainty(run)).toBe(false);
  const messages = await api.readMessages(uid, cid, 500);
  const rows = messages.filter(message => message.id === run.owner_final_delivery_step_id);
  expect(rows).toHaveLength(1);
  const terminal = rows[0], resolution = run.kstar_provenance_resolution;
  expect(terminal).toMatchObject({ run_id: run.run_id, from: assistantId, to: ['user'], turn_end: true,
    source_scope: { version: 1, assistant_id: assistantId, workspace_id: null } });
  expect(terminal.deleted_at || terminal.form || terminal.failure_kind || terminal.failure_code).toBeFalsy();
  expect(run.actors.find(actor => actor.agent_id === assistantId)).toMatchObject({ terminal: 'done' });
  expect(run.actors.find(actor => actor.agent_id === assistantId)?.dispatched).toContain(terminal.turn_id);
  expect(resolution, 'Producer prerequisite: actual durable typed resolution').toMatchObject({ version: 1,
    run_id: run.run_id, conversation_id: cid, source_message_id: sent.msg!.id, actor_id: assistantId,
    turn_id: terminal.turn_id, owner_final_delivery_step_id: terminal.id });
  expect(events[0].durableAtEmission.kstar_provenance_resolution).toEqual(resolution);
  expect(event.kstar_provenance_resolution).toEqual(resolution);
  expect(Object.isFrozen(event)).toBe(true); expect(Object.isFrozen(event.kstar_provenance_resolution)).toBe(true);
  expect(await api._readSubmitClaimStrict(uid, cid, requestId)).toMatchObject({ state: 'accepted', message_id: sent.msg!.id, run_id: run.run_id });
  const backend = (await (await import('../../../../src/main/features/cogseed_backend/task-store')).listCogSeedTasks(uid))
    .filter(task => task.groupChatRunId === run.run_id && task.executionKind === 'group-chat' && !task.parentTaskId);
  expect(backend).toHaveLength(1);
  return { run, event, terminal, resolution, backend: backend[0], sourceMessage: sent.msg!, input: {
    userId: uid, conversationId: cid, runId: run.run_id, terminalMessageId: terminal.id } };
}

async function installOriginalConsumer(delayed = false) {
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const closure = await import('../../../../src/main/features/kstar/task-closure');
  const notifications: TaskTerminalEvent[] = [];
  let listener!: TaskTerminalListener;
  // main/index.ts:258 dynamically invokes this same subscriber, installed at
  // its existing boot seam. Only transport of genuine notifications is exposed.
  const stop = closure.startGroupKstarClosure({ subscribe(next) {
    listener = next;
    return bus.subscribeTaskTerminals(event => {
      if (event.user_id === uid && event.conversation_id === cid) {
        notifications.push(event);
        if (!delayed) next(event);
      }
    });
  } });
  stoppers.push(stop);
  return { notifications, deliver(event: TaskTerminalEvent) {
    expect(notifications.includes(event), 'Replay only an actual original notification').toBe(true);
    listener(event);
  } };
}
async function captures() {
  const paths = await import('../../../../src/main/features/recall/paths');
  const store = await import('../../../../src/main/features/recall/store');
  const dir = path.dirname(paths.recallJsonRecordPath(uid, 'captures', 'unused'));
  let files: string[];
  try { files = fs.readdirSync(dir).filter(file => file.endsWith('.json')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  return (await Promise.all(files.map(file => store.readRecallJsonRecord(uid, 'captures', file.slice(0, -5)))))
    .filter((record): record is NonNullable<typeof record> => record !== null);
}
async function queuedFrom(f: Awaited<ReturnType<typeof originalDelivery>>) {
  expect(f.resolution).toMatchObject({ resolution: 'none', raw_state_read: 'succeeded', control_binding_attempted: false });
  const source = await (await import('../../../../src/main/features/recall/turn-capture')).readConversationTurnLearningSource(f.input);
  await vi.waitFor(async () => expect(await captures()).toHaveLength(1), { timeout: 5000 });
  const [capture] = await captures();
  expect(capture).toMatchObject({ ownerId: uid, status: 'queued', executionPolicy: 'turn', terminalRunId: f.run.run_id,
    candidateIds: [], sourceOrigin: source.sourceOrigin });
  expect(capture.messageIds).toEqual(source.messages.map(message => message.id));
  expect(capture.sourceOrigin).toMatchObject({ assistantId, workspaceId: null, terminalMessageId: f.terminal.id });
  return capture;
}
const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

describe('PR327 original closure subscriber ordinary consumer', () => {
  it('queues a genuine none Run once through the original subscriber and exact-event replay', async () => {
    const consumer = await installOriginalConsumer();
    const f = await originalDelivery('consumer-none');
    const capture = await queuedFrom(f);
    consumer.deliver(f.event); consumer.deliver(f.event); await nextTurn(); await nextTurn();
    expect(await captures()).toEqual([capture]);
  });

  it('late genuine none notification resolves its original formal source instead of the later Run', async () => {
    const consumer = await installOriginalConsumer(true);
    const first = await originalDelivery('consumer-first');
    const later = await originalDelivery('consumer-later', 'LATER_CONSUMER_ONLY: explain a separate reusable reporting method.');
    expect(first.resolution).toMatchObject({ resolution: 'none' }); expect(later.resolution).toMatchObject({ resolution: 'none' });
    expect(later.terminal.id).not.toBe(first.terminal.id);
    expect(await captures()).toEqual([]);
    consumer.deliver(first.event);
    const capture = await queuedFrom(first);
    expect((capture.messageIds as string[])).not.toContain(later.sourceMessage.id);
    expect((capture.messageIds as string[])).not.toContain(later.terminal.id);
    consumer.deliver(first.event); await nextTurn(); await nextTurn();
    expect(await captures()).toEqual([capture]);
  });

  it('keeps a genuine bound Run on the original KSTAR closure path with ordinary settings off', async () => {
    state.open = true;
    await (await import('../../../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(uid, { enabled: false });
    const admission = await import('../../../../src/main/features/recall/turn-capture');
    const direct = vi.spyOn(admission, 'admitConversationTurnCapture'); // observe real function; no success replacement
    await installOriginalConsumer();
    const f = await originalDelivery('consumer-bound-off');
    expect(f.resolution).toMatchObject({ resolution: 'bound', control_binding_attempted: true });
    const opened = JSON.parse(state.toolResults[0].content);
    expect(opened).toMatchObject({ ok: true });
    expect(f.resolution).toMatchObject({ task_id: opened.task_id, requirement_id: opened.requirement_id });
    expect(f.backend.taskId).not.toBe(opened.task_id);
    // Common source proof remains valid for bound task-origin consumers.
    await expect(admission.readConversationTurnLearningSource(f.input)).resolves.toMatchObject({
      sourceOrigin: { runId: f.run.run_id, assistantId } });
    const episodes = await import('../../../../src/main/features/kstar/episode-store');
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    await vi.waitFor(async () => {
      expect(await episodes.readKstarEpisode(uid, 'kse-' + f.event.run_id)).toMatchObject({ r: { status: 'completed' } });
      expect(await reviews.readKstarReview(uid, 'kse-' + f.event.run_id)).not.toBeNull();
    }, { timeout: 5000 });
    expect(direct).not.toHaveBeenCalled(); expect(await captures()).toEqual([]);
  });

  it('direct ordinary admission holds a genuine bound Run while its shared original source reader stays readable', async () => {
    state.open = true;
    // No closure hook is installed: this isolates the ordinary final admission
    // owner against direct calls rather than relying on a subscriber if-none.
    const f = await originalDelivery('consumer-direct-bound');
    expect(f.resolution).toMatchObject({ resolution: 'bound', raw_state_read: 'succeeded', control_binding_attempted: true });
    const admission = await import('../../../../src/main/features/recall/turn-capture');
    const source = await admission.readConversationTurnLearningSource(f.input);
    const screening = (await import('../../../../src/main/features/recall/capture-value-screening')).screenRecallCaptureValue(
      source.messages.map(message => ({ role: message.from === 'user' ? 'user' as const : 'assistant' as const, text: message.text })));
    expect(screening.eligible).toBe(true);
    const result = await admission.admitConversationTurnCapture(f.input);
    expect(result.status).toBe('held'); expect(await captures()).toEqual([]);
    await expect(admission.readConversationTurnLearningSource(f.input)).resolves.toMatchObject({ sourceOrigin: source.sourceOrigin });
  });
});
