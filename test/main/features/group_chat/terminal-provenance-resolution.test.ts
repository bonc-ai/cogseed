/** Real personal-root submit -> formal final delivery -> same Run/event facts.
 * Only transport/Recall selection are inert; no hand-built Run/claim/message,
 * no success-mocked enqueue/control, no live model/worker/network. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const probe = vi.hoisted(() => ({
  open: false, obstructOpen: false, calls: [] as any[], toolResults: [] as any[],
  forbidden: [] as string[], logs: [] as unknown[], rawReads: [] as Array<{ file: string; outcome: string }>,
  failedTaskIO: [] as Array<{ file: string; code: string }>, taskCollection: '',
}));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({
  debug() {}, info() {}, warn: (...args: unknown[]) => probe.logs.push(args), error: (...args: unknown[]) => probe.logs.push(args),
}) }));
vi.mock('../../../../src/main/features/recall/prompt-injection', async original => ({
  ...await original<typeof import('../../../../src/main/features/recall/prompt-injection')>(),
  buildRecallTurnPromptContext: async () => ({ promptBlock: '', citations: [] }),
}));
vi.mock('../../../../src/main/features/kb_embed', () => ({
  embedQuery: async () => { throw new Error('No provenance fixture embedding'); }, closeEmbedder() {},
}));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel(options: any) {
    probe.calls.push(options);
    if (probe.open) {
      const tool = options.extraTools?.find((entry: any) => entry.name === 'kstar_task');
      if (!tool) throw new Error('Real personal-root kstar_task was not mounted');
      if (probe.obstructOpen) {
        // Real filesystem fault before the original control's first task write.
        // This is not a task/binding record and cannot supply source authority.
        fs.mkdirSync(path.dirname(probe.taskCollection), { recursive: true });
        if (fs.existsSync(probe.taskCollection)) fs.rmdirSync(probe.taskCollection); // only an empty synthetic directory
        fs.writeFileSync(probe.taskCollection, 'Synthetic task-directory obstruction');
      }
      probe.toolResults.push(await tool.execute({ action: 'open', goal: 'Track the bounded synthetic provenance report.' },
        { signal: new AbortController().signal }));
    }
    yield { type: 'final', text: 'Synthetic provenance final delivery. <agent-result status="success" />' };
    yield { type: 'done' };
  },
  async chatWithModel() { probe.forbidden.push('non-stream model'); throw new Error('No provenance fixture secondary model'); },
  abortActiveSessionsForConversation: () => 0, hasActiveSession: () => false,
}));
vi.mock('../../../../src/main/model/core-agent/runner', () => ({ buildRunner: async () => {
  probe.forbidden.push('model runner'); throw new Error('No provenance fixture runner');
} }));
vi.mock('../../../../src/main/features/cogseed_runtime/worker-process', async original => {
  const actual = await original<typeof import('../../../../src/main/features/cogseed_runtime/worker-process')>();
  const blocked = { async *run() { probe.forbidden.push('worker'); throw new Error('No provenance fixture worker'); }, async shutdown() {} };
  return { ...actual, createRuntimeWorkerService: () => blocked, defaultRuntimeWorkerService: blocked };
});

const uid = 'terminal-provenance-user', actorId = 'terminal-provenance-owner';
let root: string, cid: string, prior: string | undefined, stateFile: string;
const subscriptions: Array<() => void> = [];
let observeSuccessfulNativeRead: ((file: string, contents: string) => void) | undefined;
beforeEach(async () => {
  prior = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-provenance-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules(); cid = ''; stateFile = ''; observeSuccessfulNativeRead = undefined;
  Object.assign(probe, { open: false, obstructOpen: false, calls: [], toolResults: [], forbidden: [], logs: [], rawReads: [], failedTaskIO: [], taskCollection: '' });
  const block = (name: string) => (() => { probe.forbidden.push(name); throw new Error('Forbidden ' + name); }) as any;
  vi.spyOn(childProcess, 'spawn').mockImplementation(block('spawn'));
  vi.spyOn(childProcess, 'execFile').mockImplementation(block('execFile'));
  vi.spyOn(http, 'request').mockImplementation(block('http'));
  vi.spyOn(https, 'request').mockImplementation(block('https'));
  vi.spyOn(globalThis, 'fetch').mockImplementation(block('fetch'));
  // Observe real disk reads, including ENOENT as a successful absence lookup.
  // syncBuiltinESMExports makes named ESM importers see the same native spies.
  const readFile = fsp.readFile.bind(fsp), mkdir = fsp.mkdir.bind(fsp);
  vi.spyOn(fsp, 'readFile').mockImplementation((async (...args: any[]) => {
    const file = String(args[0]);
    const observed = file === stateFile ? { file, outcome: 'pending' } : undefined;
    if (observed) probe.rawReads.push(observed);
    try {
      const result = await (readFile as any)(...args);
      if (observed) observed.outcome = String(result).trim() === 'null' ? 'read-null' : 'read';
      observeSuccessfulNativeRead?.(file, String(result));
      return result;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code || 'unknown';
      if (observed) observed.outcome = code === 'ENOENT' ? 'absent' : code;
      if (probe.taskCollection && file.startsWith(probe.taskCollection + path.sep)) probe.failedTaskIO.push({ file, code });
      throw error;
    }
  }) as any);
  vi.spyOn(fsp, 'mkdir').mockImplementation((async (...args: any[]) => {
    try { return await (mkdir as any)(...args); }
    catch (error) {
      const file = String(args[0]);
      if (probe.taskCollection && (file === probe.taskCollection || file.startsWith(probe.taskCollection + path.sep)))
        probe.failedTaskIO.push({ file, code: (error as NodeJS.ErrnoException).code || 'unknown' });
      throw error;
    }
  }) as any);
  syncBuiltinESMExports();
  (await import('../../../../src/main/features/users')).activateUser(uid);
  const paths = await import('../../../../src/main/paths');
  const workspace = path.join(root, 'synthetic-workspace'); fs.mkdirSync(workspace);
  (await import('../../../../src/main/features/user_workspace')).setWorkspacePath(uid, workspace);
  fs.mkdirSync(paths.agentDir(uid, actorId), { recursive: true });
  fs.writeFileSync(paths.agentDefinitionFile(uid, actorId), JSON.stringify({
    agent_id: actorId, name: 'Synthetic provenance owner', workflow: 'Return one bounded synthetic reply.', skill_list: [],
  }));
  cid = (await (await import('../../../../src/main/features/personal_bot')).openPersonalBotConversation(uid, { mode: 'new', agentId: actorId })).conversation_id;
  await (await import('../../../../src/main/features/chats')).updateConversation(uid, cid, { title: 'Synthetic terminal provenance', title_manually_set: true });
  const kstarPaths = await import('../../../../src/main/features/kstar/paths');
  stateFile = kstarPaths.kstarConversationTaskStatePath(uid, cid);
  probe.taskCollection = path.dirname(kstarPaths.kstarTaskPath(uid, 'synthetic-placeholder'));
});
afterEach(async () => {
  for (const off of subscriptions.splice(0)) off();
  if (cid) await (await import('../../../../src/main/features/group_chat/bus')).dropConv(uid, cid);
  await drainMainRuntimeForTest(uid);
  (await import('../../../../src/main/util/boot_init'))._resetForTests();
  vi.restoreAllMocks(); syncBuiltinESMExports();
  if (prior === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = prior;
  fs.rmSync(root, { recursive: true, force: true });
});

async function beginOriginalFormalDelivery(requestId: string) {
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const events: Array<{ event: any; durableAtEmission: any }> = [];
  const off = bus.subscribeTaskTerminals(event => {
    if (event.user_id !== uid || event.conversation_id !== cid) return;
    // Observe the original Run at notification time: a later write cannot make
    // an event that preceded durable settlement look correctly ordered.
    events.push({ event, durableAtEmission: JSON.parse(fs.readFileSync(store.runFileOf(uid, cid, event.run_id), 'utf8')) });
  });
  subscriptions.push(off);
  const callsBefore = probe.calls.length;
  const facade = await import('../../../../src/main/features/group_chat');
  const sent = await facade.send({ userId: uid, cid, text: 'Track the bounded synthetic provenance report.', submit_request_id: requestId });
  expect(sent.ok, JSON.stringify(sent)).toBe(true);
  expect(sent.msg).toMatchObject({ from: 'user', to: [actorId], action_request_id: requestId,
    member_snapshot: { personal_bot_root: true, personal_bot_owner_id: actorId } });
  return { bus, store, events, off, callsBefore, facade, sent };
}

async function originalFormalDelivery(requestId: string) {
  const { bus, store, events, off, callsBefore, facade, sent } = await beginOriginalFormalDelivery(requestId);
  await vi.waitFor(() => expect(events.length, JSON.stringify({ calls: probe.calls.length, logs: probe.logs })).toBe(1), { timeout: 10000 });
  expect(bus.isQuiescent(uid, cid)).toBe(true);
  expect(probe.calls).toHaveLength(callsBefore + 1);
  const call = probe.calls[callsBefore];
  expect(call).toMatchObject({ agentId: actorId, cid, sessionId: `gmember-${cid}-${actorId}` });
  const run = JSON.parse(fs.readFileSync(store.runFileOf(uid, cid, sent.msg!.run_id!), 'utf8'));
  const canonicalRun: any = await store.readRun(uid, cid, sent.msg!.run_id!);
  expect(canonicalRun).toMatchObject({ run_id: run.run_id, cid, status: 'completed' });
  expect(run).toMatchObject({ run_id: sent.msg!.run_id, cid, status: 'completed',
    input_snapshot: { personal_bot_root: true, personal_bot_owner_id: actorId } });
  expect(store.hasRunExecutionUncertainty(run)).toBe(false);
  expect(run.actors.length).toBeGreaterThan(0);
  expect(run.actors.every((actor: any) => actor.terminal === 'done')).toBe(true);
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  const messages = fs.readFileSync(conversationLayout(uid, cid).messageFile, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  expect(messages.filter(row => row.id === sent.msg!.id)).toHaveLength(1);
  expect(messages.find(row => row.id === sent.msg!.id)).toMatchObject({ from: 'user', run_id: run.run_id, action_request_id: requestId });
  // Formal final delivery comes from the established original owner receipt,
  // never from aggregate finished_message_id or the newest assistant bubble.
  expect(run.owner_final_delivery_step_id).toEqual(expect.any(String));
  const finalRows = messages.filter(row => row.id === run.owner_final_delivery_step_id);
  expect(finalRows).toHaveLength(1);
  const terminal = finalRows[0];
  expect(terminal).toMatchObject({ from: actorId, to: ['user'], run_id: run.run_id, turn_end: true, turn_id: call.turnId });
  expect(terminal.text).toContain('Synthetic provenance final delivery.');
  expect(terminal.deleted_at || terminal.form || terminal.failure_kind || terminal.failure_code).toBeFalsy();
  expect(run.actors.find((actor: any) => actor.agent_id === actorId).dispatched).toContain(terminal.turn_id);
  expect(terminal.source_scope).toMatchObject({ version: 1, assistant_id: actorId, workspace_id: null });
  const claim = await facade._readSubmitClaimStrict(uid, cid, requestId);
  expect(claim).toMatchObject({ state: 'accepted', message_id: sent.msg!.id, run_id: run.run_id });
  const event = events[0].event;
  expect(event).toMatchObject({ user_id: uid, conversation_id: cid, run_id: run.run_id, anchor_message_id: sent.msg!.id, status: 'completed' });
  expect(probe.forbidden).toEqual([]);
  off();
  return { sent, run, canonicalRun, terminal, event, durableAtEmission: events[0].durableAtEmission };
}

function expectFrozenResolution(f: Awaited<ReturnType<typeof originalFormalDelivery>>, expected: Record<string, unknown>) {
  // Exact proposed public field: same scalar readonly facts on Run and event.
  // Never make a missing API AssertionError count as a disk rejection.
  const fact = f.run.kstar_provenance_resolution;
  expect(fact, 'original durable Run must retain its own provenance resolution').toBeDefined();
  expect(fact).toMatchObject({ version: 1, conversation_id: cid, run_id: f.run.run_id,
    source_message_id: f.sent.msg!.id, actor_id: actorId, turn_id: f.terminal.turn_id,
    owner_final_delivery_step_id: f.run.owner_final_delivery_step_id, ...expected });
  expect(f.canonicalRun.kstar_provenance_resolution).toEqual(fact);
  expect(f.durableAtEmission.kstar_provenance_resolution).toEqual(fact);
  expect(f.event.kstar_provenance_resolution).toEqual(fact);
  expect(Object.isFrozen(f.event)).toBe(true);
  expect(Object.isFrozen(f.event.kstar_provenance_resolution)).toBe(true);
  expect(Reflect.set(f.event.kstar_provenance_resolution, 'resolution', 'spoofed')).toBe(false);
  return fact;
}

describe('personal-root terminal provenance resolution producer', () => {
  it('M2 does not emit adopted known provenance after original abort at the actual finalizer await', async () => {
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const collaboration = await import('../../../../src/main/features/group_chat/collaboration');
    // Create real owner-managed context so reconciliation's native active-file
    // read succeeds. No Run, final pointer or provenance value is seeded.
    const workflow = await collaboration.createWorkflowRun(uid, cid, {
      objective: 'Synthetic terminal race observation only', created_by: actorId,
    });
    const activeFile = collaboration.collaborationPaths(uid, cid).activeFile;
    expect(JSON.parse(fs.readFileSync(activeFile, 'utf8'))).toMatchObject({
      run_id: workflow.run.id, context_id: workflow.context.id,
    });
    const activeReads: Array<{ file: string; contents: string }> = [];
    observeSuccessfulNativeRead = (file, contents) => {
      if (file === activeFile) activeReads.push({ file, contents });
    };
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let pauseHits = 0, resumed = 0;
    let paused: { runId: string; durable: any; adopted: unknown; readsDuringActualOwner: number } | undefined;
    const actualReconcile = collaboration.reconcileCompletedRootWorkflow;
    const reconcileSpy = vi.spyOn(collaboration, 'reconcileCompletedRootWorkflow').mockImplementation(async (...args) => {
      const readsBefore = activeReads.length;
      // Call the real owner first. Its original conversation lock is released
      // when this resolves; pause only its return to the awaiting bus finalizer.
      // Never substitute a successful reconciliation or suspend its held lock.
      await actualReconcile(...args);
      const [userId, conversationId, runId] = args;
      if (pauseHits || userId !== uid || conversationId !== cid || !runId) return;
      const runtime = bus._cidStateForTest(uid, cid);
      const adopted = runtime?.taskRun?.kstarProvenanceResolution;
      if (!runtime?.finalizingMemberRuns.has(runId) || runtime.taskRun?.runId !== runId
        || !adopted || !['none', 'bound'].includes(adopted.resolution)) return;
      const durable = JSON.parse(fs.readFileSync(store.runFileOf(uid, cid, runId), 'utf8'));
      if (durable.status !== 'completed' || !durable.owner_final_delivery_step_id) return;
      pauseHits++;
      paused = { runId, durable, adopted: { ...adopted }, readsDuringActualOwner: activeReads.length - readsBefore };
      await gate;
      resumed++;
    });
    let submission: Awaited<ReturnType<typeof beginOriginalFormalDelivery>> | undefined;
    try {
      submission = await beginOriginalFormalDelivery('provenance-finalizer-abort-race');
      await vi.waitFor(() => expect(paused, 'PAUSE_PRECONDITION: actual post-adoption reconcile return was not intercepted').toBeDefined(), { timeout: 10000 });
      const checkpoint = paused;
      if (!checkpoint) throw new Error('PAUSE_PRECONDITION: no exact finalizer checkpoint');
      expect(pauseHits, 'PAUSE_PRECONDITION: intercept exactly one owned phase').toBe(1);
      expect(resumed).toBe(0);
      expect(checkpoint.runId).toBe(submission.sent.msg!.run_id);
      expect(checkpoint.readsDuringActualOwner, 'PAUSE_PRECONDITION: actual reconciler must successfully read its active file').toBeGreaterThan(0);
      expect(activeReads.some(read => {
        const active = JSON.parse(read.contents);
        return active.run_id === workflow.run.id && active.context_id === workflow.context.id;
      })).toBe(true);
      expect(checkpoint.adopted, 'PAUSE_PRECONDITION: adopted fact must equal the actual durable source receipt')
        .toEqual(checkpoint.durable.kstar_provenance_resolution);
      expect(checkpoint.durable.kstar_provenance_resolution).toMatchObject({ resolution: 'none', raw_state_read: 'succeeded',
        control_binding_attempted: false, run_id: checkpoint.runId, conversation_id: cid,
        actor_id: actorId, source_message_id: submission.sent.msg!.id,
        owner_final_delivery_step_id: checkpoint.durable.owner_final_delivery_step_id });
      expect((await store.readRun(uid, cid, checkpoint.runId))?.kstar_provenance_resolution).toEqual(checkpoint.adopted);
      expect(bus._cidStateForTest(uid, cid)?.finalizingMemberRuns.has(checkpoint.runId)).toBe(true);
      expect(submission.events, 'PAUSE_PRECONDITION: no terminal is emitted before original stop').toEqual([]);
      const { conversationLayout } = await import('../../../../src/main/util/project-layout');
      const messages = fs.readFileSync(conversationLayout(uid, cid).messageFile, 'utf8')
        .split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
      const deliveries = messages.filter(row => row.id === checkpoint.durable.owner_final_delivery_step_id);
      expect(deliveries, 'PAUSE_PRECONDITION: actual unique formal delivery required').toHaveLength(1);
      expect(deliveries[0]).toMatchObject({ run_id: checkpoint.runId, from: actorId, to: ['user'], turn_end: true,
        turn_id: checkpoint.durable.kstar_provenance_resolution.turn_id });
      expect(await submission.facade._readSubmitClaimStrict(uid, cid, 'provenance-finalizer-abort-race'))
        .toMatchObject({ state: 'accepted', run_id: checkpoint.runId, message_id: submission.sent.msg!.id });

      // Genuine run-scoped stop, while the original finalizer is still awaiting
      // its actual reconciler return. No mocked stop, event or successful source.
      await bus.abort(uid, cid, { runId: checkpoint.runId });
      const stopped = await store.readRun(uid, cid, checkpoint.runId);
      expect(stopped, 'STOP_PRECONDITION: original durable stop must finish before release').toMatchObject({ status: 'stopped' });
      expect(stopped).not.toHaveProperty('owner_final_delivery_step_id');
      expect(stopped).not.toHaveProperty('kstar_provenance_resolution');
      expect(resumed, 'STOP_PRECONDITION: paused finalizer must not have resumed').toBe(0);
      release();
      await vi.waitFor(() => {
        expect(resumed).toBe(1);
        expect(bus._cidStateForTest(uid, cid)?.finalizingMemberRuns.has(checkpoint.runId) || false).toBe(false);
        expect(submission!.events).toHaveLength(1);
      }, { timeout: 10000 });
      expect(pauseHits).toBe(1);
      expect(probe.forbidden).toEqual([]);
      const observed = submission.events[0];
      expect(observed.durableAtEmission, 'STOP_PRECONDITION: observe original stopped Run synchronously inside subscriber')
        .toMatchObject({ run_id: checkpoint.runId, status: 'stopped' });
      expect(observed.durableAtEmission).not.toHaveProperty('kstar_provenance_resolution');
      // Semantic RED belongs here, after stage/read/stop/event prerequisites.
      expect(['none', 'bound'], 'M2: event must not reuse a verified fact removed from the durable stopped Run')
        .not.toContain(observed.event.kstar_provenance_resolution?.resolution);
    } finally {
      // Release even on fixture assertion failure. Cleanup does not establish
      // admission, restore a source or manufacture a successful stop/result.
      release();
      if (pauseHits) await vi.waitFor(() => expect(resumed).toBe(1), { timeout: 10000 });
      observeSuccessfulNativeRead = undefined;
      reconcileSpy.mockRestore();
      submission?.off();
    }
  });

  it('M1 keeps an actually read JSON null state unverifiable instead of ordinary none', async () => {
    // Fault only the synthetic raw source file, never seed a Run/resolution.
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, 'null\n');
    expect(fs.statSync(stateFile).isFile()).toBe(true);
    const readsBefore = probe.rawReads.length;
    const f = await originalFormalDelivery('provenance-null-source');
    // Native observer calls through the real fsp readFile and is synchronized
    // into named ESM importers by the existing beforeEach owner. Prove bytes
    // were consumed before evaluating the business outcome.
    expect(probe.rawReads.slice(readsBefore).filter(read => read.file === stateFile && read.outcome === 'read-null').length,
      'FAULT_PRECONDITION: actual native raw read must observe existing JSON null').toBeGreaterThan(0);
    expect(fs.readFileSync(stateFile, 'utf8')).toBe('null\n');
    expect(probe.toolResults).toEqual([]);
    expectFrozenResolution(f, { resolution: 'unverifiable' });
  });

  it('freezes genuine ordinary none after a successful raw read despite a real backend execution task', async () => {
    const f = await originalFormalDelivery('provenance-none');
    expect(probe.rawReads.some(read => read.outcome === 'absent')).toBe(true);
    expect(probe.toolResults).toEqual([]);
    const state = await (await import('../../../../src/main/features/kstar/requirement-store')).readConversationTaskState(uid, cid);
    expect(state?.currentTaskId).toBeUndefined(); expect(state?.currentRequirementId).toBeUndefined();
    const tasks = await (await import('../../../../src/main/features/cogseed_backend/task-store')).listCogSeedTasks(uid);
    const roots = tasks.filter(task => task.groupChatRunId === f.run.run_id && task.executionKind === 'group-chat' && !task.parentTaskId);
    expect(roots).toHaveLength(1);
    const fact = expectFrozenResolution(f, { resolution: 'none', raw_state_read: 'succeeded', control_binding_attempted: false });
    expect(fact.task_id).toBeUndefined(); expect(fact.requirement_id).toBeUndefined();
    expect(roots[0].taskId).not.toBe(fact.task_id);
  });

  it('keeps a missing referent under an original raw task pointer unverifiable instead of ordinary none', async () => {
    probe.open = true;
    await originalFormalDelivery('provenance-partial-original-open');
    const opened = JSON.parse(probe.toolResults[0].content);
    expect(opened).toMatchObject({ ok: true, action: 'open' });
    const paths = await import('../../../../src/main/features/kstar/paths');
    const originalState = fs.readFileSync(stateFile);
    expect(JSON.parse(originalState.toString())).toMatchObject({ currentTaskId: opened.task_id, currentRequirementId: opened.requirement_id });
    expect(fs.existsSync(paths.kstarRequirementPath(uid, opened.requirement_id))).toBe(true);
    // Fault only the real control-produced synthetic referent; never seed IDs.
    fs.unlinkSync(paths.kstarTaskPath(uid, opened.task_id));
    probe.open = false;
    const f = await originalFormalDelivery('provenance-partial-loss');
    expect(probe.toolResults).toHaveLength(1);
    expect(fs.readFileSync(stateFile)).toEqual(originalState);
    const lifecycle = await (await import('../../../../src/main/features/kstar/lifecycle-adapter')).readKstarTaskLifecycle(uid, cid);
    expect(lifecycle.status).toBe('none'); expect(lifecycle.task).toBeUndefined();
    expect(lifecycle.state).toMatchObject({ currentTaskId: opened.task_id, currentRequirementId: opened.requirement_id });
    expectFrozenResolution(f, { resolution: 'unverifiable', reason: 'partial_binding', raw_state_read: 'succeeded',
      control_binding_attempted: false, raw_task_id: opened.task_id, raw_requirement_id: opened.requirement_id });
  });

  it('retains a failed original open attempt even though no successful task binding callback can run', async () => {
    probe.open = true; probe.obstructOpen = true;
    const f = await originalFormalDelivery('provenance-control-failed');
    expect(probe.toolResults).toHaveLength(1);
    const result = probe.toolResults[0];
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content)).toMatchObject({ ok: false, action: 'open', control_error: 'kstar_persistence_failed' });
    expect(probe.failedTaskIO.some(read => ['ENOTDIR', 'EEXIST'].includes(read.code))).toBe(true);
    expect(fs.statSync(probe.taskCollection).isFile()).toBe(true);
    const state = await (await import('../../../../src/main/features/kstar/requirement-store')).readConversationTaskState(uid, cid);
    expect(state?.routingDecisions).toContainEqual(expect.objectContaining({ kind: 'model_tool_open', sourceMessageId: f.sent.msg!.id }));
    expect(state?.currentTaskId).toBeUndefined(); expect(state?.currentRequirementId).toBeUndefined();
    expectFrozenResolution(f, { resolution: 'unverifiable', reason: 'control_failed', raw_state_read: 'succeeded', control_binding_attempted: true });
  });

  it('freezes bound task and requirement from the original mounted open rather than the backend task id', async () => {
    probe.open = true;
    const f = await originalFormalDelivery('provenance-bound');
    expect(probe.toolResults).toHaveLength(1);
    const opened = JSON.parse(probe.toolResults[0].content);
    expect(opened).toMatchObject({ ok: true, action: 'open' });
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    expect(await store.readKstarTask(uid, opened.task_id)).toMatchObject({ id: opened.task_id, conversationId: cid });
    expect(await store.readKstarRequirement(uid, opened.requirement_id)).toMatchObject({ id: opened.requirement_id,
      taskId: opened.task_id, conversationId: cid, userMessageIds: [f.sent.msg!.id] });
    const fact = expectFrozenResolution(f, { resolution: 'bound', raw_state_read: 'succeeded', control_binding_attempted: true,
      task_id: opened.task_id, requirement_id: opened.requirement_id });
    expect(f.event).toMatchObject({ task_id: opened.task_id, requirement_id: opened.requirement_id });
    const tasks = await (await import('../../../../src/main/features/cogseed_backend/task-store')).listCogSeedTasks(uid);
    const backend = tasks.filter(task => task.groupChatRunId === f.run.run_id);
    expect(backend.length).toBeGreaterThan(0);
    expect(backend.every(task => task.taskId !== fact.task_id)).toBe(true);
  });
});
