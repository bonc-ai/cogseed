/** Ordinary admission + provenance boundary only. Real temporary-user facade,
 * submit claim, Run/root/floor, source controls, capture/provenance stores.
 * Business model is fixed. Extraction fields are labelled fixed model-output
 * fixtures, never a real model/approval/skill reuse claim. No task/claim seeded.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const state = vi.hoisted(() => ({ forbidden: [] as string[], businessCalls: 0, trackTask: false, opened: null as any,
  taskToolResult: null as null | { content: unknown; isError: unknown }, modelError: undefined as string | undefined,
  modelStages: [] as string[], logs: [] as Array<{ module: string; level: string; message: string }> }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: (module: string) => {
  const capture = (level: string, args: unknown[]) => {
    state.logs.push({ module, level, message: args.map(value => {
      if (value instanceof Error) return `${value.name}: ${value.message}`;
      try { return typeof value === 'string' ? value : JSON.stringify(value); }
      catch { return '[unserializable diagnostic]'; }
    }).join(' ') });
  };
  return { debug() {}, info() {}, warn: (...args: unknown[]) => capture('warn', args),
    error: (...args: unknown[]) => capture('error', args) };
} }));
// Exercise the real staging path without dispatching the external scanner.
vi.mock('../../../../src/main/features/security/sentry-adapter', async original => ({
  ...await original<typeof import('../../../../src/main/features/security/sentry-adapter')>(),
  scanSkillDir: async (dir: string) => {
    expect(fs.existsSync(path.join(dir, 'SKILL.md'))).toBe(true);
    return { outcome: 'pass' };
  },
}));
vi.mock('../../../../src/main/features/kb_embed', () => ({ embedQuery: async () => { throw new Error('No fixture embedding'); }, closeEmbedder() {} }));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel(options: any) {
    state.businessCalls++; state.modelStages.push('entered');
    try {
      if (state.trackTask) {
        const tool = options.extraTools?.find((candidate: any) => candidate.name === 'kstar_task');
        if (!tool) throw new Error('Genuine root kstar_task capability is required');
        state.modelStages.push('kstar_open_started');
        const result = await tool.execute({ action: 'open',
          goal: 'Explain the reconciliation method and its independent cross-check.' });
        state.taskToolResult = { content: result.content, isError: result.isError };
        state.modelStages.push('kstar_open_returned');
        state.opened = JSON.parse(result.content);
        if (!state.opened?.ok) throw new Error('Original KSTAR task owner refused open: ' + JSON.stringify(state.opened));
      }
      state.modelStages.push('final_yield');
      yield { type: 'final', text: 'Reconciliation method: add the input rows; independently verify original equals allowed plus excluded. <agent-result status="success" />' };
      state.modelStages.push('done_yield');
      yield { type: 'done' };
    } catch (error) {
      state.modelError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      throw error;
    }
  },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
  abortActiveSessionsForConversation: () => 0, hasActiveSession: () => false,
}));
vi.mock('../../../../src/main/model/core-agent/runner', () => ({ buildRunner: async () => {
  state.forbidden.push('learning model'); throw new Error('Admission/provenance fixture never calls a learning model');
} }));
vi.mock('../../../../src/main/features/cogseed_runtime/worker-process', async original => {
  const actual = await original<typeof import('../../../../src/main/features/cogseed_runtime/worker-process')>();
  const blocked = { async *run() { state.forbidden.push('worker'); throw new Error('Worker forbidden'); }, async shutdown() {} };
  return { ...actual, createRuntimeWorkerService: () => blocked, defaultRuntimeWorkerService: blocked };
});

const uid = 'ordinary-boundary-user', assistantId = 'source-assistant';
let root: string, previous: string | undefined, cid: string, workspaceId: string;
beforeEach(async () => {
  vi.resetModules(); state.forbidden = []; state.businessCalls = 0; state.trackTask = false; state.opened = null;
  state.taskToolResult = null; state.modelError = undefined; state.modelStages = []; state.logs = [];
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ordinary-boundary-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const block = (name: string) => (() => { state.forbidden.push(name); throw new Error('Forbidden ' + name); }) as any;
  vi.spyOn(childProcess, 'spawn').mockImplementation(block('spawn'));
  vi.spyOn(childProcess, 'execFile').mockImplementation(block('execFile'));
  vi.spyOn(http, 'request').mockImplementation(block('http'));
  vi.spyOn(https, 'request').mockImplementation(block('https'));
  vi.spyOn(globalThis, 'fetch').mockImplementation(block('fetch'));
  syncBuiltinESMExports();
  (await import('../../../../src/main/features/users')).activateUser(uid);
  const dir = path.join(root, uid, 'cloud', 'agents', assistantId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ agent_id: assistantId,
    name: 'A display label, never source identity', workflow: 'Explain the bounded reconciliation method.', skill_list: [] }));
  const spaces = await import('../../../../src/main/features/spaces');
  const made = await spaces.createSpace(uid, { name: 'Synthetic source space', extra_agents: [assistantId] });
  workspaceId = made.space.space_id;
  cid = (await (await import('../../../../src/main/features/personal_bot')).openPersonalBotConversation(uid, { agentId: assistantId })).conversation_id;
  await (await import('../../../../src/main/features/chats')).updateConversation(uid, cid, {
    title: 'Synthetic ordinary explanation', title_manually_set: true, space_id: workspaceId,
  });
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

/** Passive physical-path diagnostics only: do not call conversationLayout with
 * hints here, since that would itself change the root-resolution cache. */
async function submitClaimPathDiagnostic(requestId: string, projectId?: string) {
  const paths = await import('../../../../src/main/paths');
  const roots = [paths.userChatsDir(uid), ...(projectId ? [paths.projectChatsDir(uid, projectId)] : [])];
  return roots.map(chatsDir => {
    const file = path.join(chatsDir, cid, 'submit-claims', `${requestId}.json`);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { file, exists: true, requestId: raw.request_id, state: raw.state,
        messageId: raw.message_id, runId: raw.run_id };
    } catch (error) {
      return { file, exists: fs.existsSync(file), error: (error as NodeJS.ErrnoException).code || (error as Error).name };
    }
  });
}

/** Failure-only observation: direct physical reads never resolve/cache a
 * conversation root, subscribe/reconcile, repair a receipt or settle a task. */
async function projectExecutionDiagnostic(runId: string, projectId: string,
  bus: typeof import('../../../../src/main/features/group_chat/bus')) {
  const paths = await import('../../../../src/main/paths');
  const kstarPaths = await import('../../../../src/main/features/kstar/paths');
  const rawRecord = (file: string) => {
    try { return { file, exists: true, raw: JSON.parse(fs.readFileSync(file, 'utf8')) }; }
    catch (error) { return { file, exists: fs.existsSync(file),
      error: (error as NodeJS.ErrnoException).code || (error as Error).message }; }
  };
  const runtime = bus._cidStateForTest(uid, cid);
  let hostTasks: unknown;
  try {
    hostTasks = (await (await import('../../../../src/main/features/cogseed_backend/task-store')).listCogSeedTasks(uid))
      .filter(task => task.conversationId === cid && task.groupChatRunId === runId)
      .map(task => ({ taskId: task.taskId, parentTaskId: task.parentTaskId, status: task.status,
        agentId: task.agentId, errorCode: task.errorCode, kstarTaskId: task.kstarTaskId,
        kstarRequirementId: task.kstarRequirementId, kstarProjectionId: task.kstarProjectionId }));
  } catch (error) { hostTasks = { error: (error as Error).message }; }
  return { businessCalls: state.businessCalls, modelStages: [...state.modelStages], modelError: state.modelError,
    taskToolResult: state.taskToolResult, opened: state.opened, logs: state.logs.slice(-30),
    physicalRuns: [paths.userChatsDir(uid), paths.projectChatsDir(uid, projectId)]
      .map(chatsDir => rawRecord(path.join(chatsDir, cid, 'runs', `${runId}.json`))),
    hostTasks, kstarState: rawRecord(kstarPaths.kstarConversationTaskStatePath(uid, cid)),
    ...(state.opened?.task_id ? { kstarTask: rawRecord(kstarPaths.kstarTaskPath(uid, state.opened.task_id)) } : {}),
    ...(state.opened?.requirement_id ? { kstarRequirement: rawRecord(kstarPaths.kstarRequirementPath(uid, state.opened.requirement_id)) } : {}),
    runtime: runtime ? { pendingEnqueues: runtime.pendingEnqueues, backendTurns: runtime.backendTurns.size,
      backgroundWrites: runtime.backgroundWrites.size, workers: [...runtime.workers.values()].map(worker => ({
        actorId: worker.actor.id, running: worker.running, queueLength: worker.queue.length,
        currentTurnId: worker.currentTurnId, currentRunId: worker.currentRunId, terminated: worker.terminated })) } : null };
}

async function delivered(requestId = 'ordinary-first', denied = false, diagnosticProjectId?: string) {
  const api = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const sent = await api.send({ userId: uid, cid,
    text: 'Explain a reusable reconciliation method with row addition and independent allowed/excluded cross-checks.',
    submit_request_id: requestId, ...(denied ? { exclude_from_learning: true } : {}),
  });
  expect(sent.ok, sent.error).toBe(true);
  const acceptedPaths = diagnosticProjectId ? await submitClaimPathDiagnostic(requestId, diagnosticProjectId) : undefined;
  await vi.waitFor(() => expect(bus.isQuiescent(uid, cid)).toBe(true));
  const claim = await api._readSubmitClaimStrict(uid, cid, requestId);
  const settledPaths = diagnosticProjectId ? await submitClaimPathDiagnostic(requestId, diagnosticProjectId) : undefined;
  expect(claim, JSON.stringify({ requestId, expectedProjectId: diagnosticProjectId, acceptedPaths, settledPaths }))
    .toMatchObject({ state: 'accepted', message_id: sent.msg!.id, run_id: sent.msg!.run_id });
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  // isQuiescent observes worker queues, not the asynchronous durable Run
  // finalization/publication. Wait for the exact original summary receipt and
  // its durable projected row before taking the complete no-write Run snapshot.
  const run = await vi.waitFor(async () => {
    const current = await runs.readRun(uid, cid, sent.msg!.run_id!);
    expect(current, JSON.stringify({ busQuiescent: bus.isQuiescent(uid, cid), runId: sent.msg!.run_id,
      status: current?.status, actors: current?.actors.map(actor => ({ agentId: actor.agent_id,
        terminal: actor.terminal, reason: actor.reason, dispatched: actor.dispatched })) }))
      .toMatchObject({ status: 'completed', input_snapshot: { personal_bot_root: true, personal_bot_owner_id: assistantId },
        summary_publication: { status: 'published' } });
    const publication = current!.summary_publication!;
    const rows = await api.readMessages(uid, cid, 500);
    expect(rows.filter(row => row.id === publication.message_id), 'original exact summary row must be durable').toHaveLength(1);
    expect(rows.find(row => row.id === publication.message_id)).toMatchObject({
      run_id: current!.run_id, run_summary: { run_id: current!.run_id, status: current!.status },
    });
    const settled = await runs.readRun(uid, cid, sent.msg!.run_id!);
    expect(settled, 'original complete Run must stay settled across the summary read').toEqual(current);
    return settled!;
  }, { timeout: 5000, interval: 10 }).catch(async error => {
    if (!diagnosticProjectId) throw error;
    // Keep the original assertion/timeout; collect once after failure, rather
    // than adding awaits or changing clocks inside the real actor execution.
    const diagnostic = await projectExecutionDiagnostic(sent.msg!.run_id!, diagnosticProjectId, bus);
    if (error instanceof Error) {
      error.message += '\nOriginal project execution diagnostic: ' + JSON.stringify(diagnostic);
      throw error;
    }
    throw new Error(String(error) + '\nOriginal project execution diagnostic: ' + JSON.stringify(diagnostic));
  });
  const messages = await api.readMessages(uid, cid, 500);
  const terminal = messages.find(row => row.from === assistantId && row.run_id === run!.run_id && row.turn_end);
  expect(terminal).toBeTruthy();
  expect(run?.actors.find(actor => actor.agent_id === assistantId)?.dispatched).toContain(terminal!.turn_id);
  expect(run?.actors.find(actor => actor.agent_id === assistantId)?.terminal).toBe('done');
  return { api, run: run!, claim: claim!, terminal: terminal!, messages,
    input: { userId: uid, conversationId: cid, runId: run!.run_id, terminalMessageId: terminal!.id } };
}
async function admit(f: Awaited<ReturnType<typeof delivered>>) {
  await (await import('../../../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(uid, { enabled: true });
  // Planned new API: if absent at parent RED, report entry_missing only;
  // that is not evidence that the security assertions below were exercised.
  const admission = await import('../../../../src/main/features/recall/turn-capture');
  return admission.admitConversationTurnCapture(f.input);
}
async function captureCount() {
  const file = (await import('../../../../src/main/features/recall/paths')).recallJsonRecordPath(uid, 'captures', 'unused');
  try { return fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.json')).length; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error; }
}

async function extractionFixture(f: Awaited<ReturnType<typeof delivered>>) {
  const result = await admit(f);
  expect(result.status, JSON.stringify(result)).toBe('queued');
  if (result.status !== 'queued') throw new Error('Genuine source admission did not queue');
  const captureService = await import('../../../../src/main/features/recall/capture-service');
  const capture = await captureService.readRecallCapture(uid, result.captureId);
  const origins = capture.sourceOrigin as any;
  expect(origins).toMatchObject({ version: 1, kind: 'conversation_turn', conversationId: cid, runId: f.run.run_id,
    assistantId, workspaceId, turnId: f.terminal.turn_id, terminalMessageId: f.terminal.id });
  const sources = f.messages.filter(row => capture.messageIds.includes(row.id));
  expect(sources.map(row => row.run_id)).toEqual(sources.map(() => f.run.run_id));
  const summaryService = await import('../../../../src/main/features/recall/capture-context-summary');
  const provenance = await import('../../../../src/main/features/recall/capture-provenance');
  const sourceLocator = await import('../../../../src/main/features/recall/source-locator');
  const quote = 'add the input rows; independently verify original equals allowed plus excluded.';
  expect(f.terminal.text).toContain(quote);
  const at = new Date().toISOString();
  // Fixed external extraction outputs, not final-owner success stubs.
  const context = sources.map(row => ({ id: row.id, role: row.from === 'user' ? 'user' : 'assistant', text: row.text, discovery: true }));
  const contextSummary = summaryService.validateCaptureContextSummary({ sourceDigest: summaryService.captureContextSourceDigest(context), completedAt: at,
    coverage: { messageCount: context.length, sourceChars: context.reduce((n, row) => n + row.text.length, 0),
      segmentCount: context.length, processedSegmentIds: context.map((_, index) => `m${index}:0`), maxInputChars: 10000 },
    topics: [{ title: 'Bounded explanation', content: quote, attribution: 'assistant_proposal', conditions: [], unresolved: [],
      evidence: [{ messageId: f.terminal.id, role: 'assistant', start: f.terminal.text.indexOf(quote),
        end: f.terminal.text.indexOf(quote) + quote.length, quote }] }],
  }, context);
  const valueJudgment = { eligible: true as const, reason: 'Inferred assistant explanation, not a user preference or verified fact.',
    evidence: [{ messageId: f.terminal.id, sourceId: sourceLocator.cognitionMessageSourceRef(cid, f.terminal).id, quote, role: 'assistant' }],
    judgedAt: at, summaryDigest: provenance.captureSummaryDecisionDigest(contextSummary) };
  const proof = { pipeline: 'conversation_turn', captureId: capture.id, messageIds: capture.messageIds,
    sourceOrigin: origins, valueJudgment, extractionCompletedAt: at };
  await (await import('../../../../src/main/features/recall/store')).updateRecallJsonRecord(uid, 'captures', capture.id,
    current => ({ ...current!, status: 'extracting', contextSummary, valueJudgment, extractionCompletedAt: at }));
  const refs = [{ kind: 'conversation' as const, subtype: 'session' as const, taxonomyVersion: 2 as const, id: cid },
    ...sources.map(row => sourceLocator.cognitionMessageSourceRef(cid, row))];
  return { capture, proof, refs, provenance };
}

describe('PR327 ordinary admission and provenance boundary', () => {
  it('ordinary boundary: holds historical source without an original producer scope snapshot', async () => {
    const f = await delivered();
    // Explicit negative fixture: simulate loss/old absence if the producer has
    // since gained the field. Never inject a positive source_scope ourselves.
    if ((f.terminal as any).source_scope !== undefined) {
      const layout = await import('../../../../src/main/util/project-layout');
      const file = layout.conversationLayout(uid, cid).messageFile;
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => {
        const row = JSON.parse(line); if (row.id === f.terminal.id) delete row.source_scope; return JSON.stringify(row);
      });
      fs.writeFileSync(file, lines.join('\n') + '\n');
    }
    expect(await admit(f)).toMatchObject({ status: 'held', reason: 'source_snapshot_missing' });
    expect(await captureCount()).toBe(0); expect(state.forbidden).toEqual([]);
  });

  it('ordinary boundary: queues from genuine source root/floor and freezes exact assistant plus workspace', async () => {
    const f = await delivered();
    const admission = await import('../../../../src/main/features/recall/turn-capture');
    // Diagnose the original source owner separately from later quota/store work.
    await expect(admission.readConversationTurnLearningSource(f.input)).resolves.toMatchObject({
      sourceOrigin: { assistantId, workspaceId, conversationId: cid, runId: f.run.run_id,
        terminalMessageId: f.terminal.id, turnId: f.terminal.turn_id },
    });
    const result = await admit(f);
    expect(result.status, JSON.stringify(result)).toBe('queued');
    if (result.status !== 'queued') throw new Error('Source capture missing');
    const capture = await (await import('../../../../src/main/features/recall/capture-service')).readRecallCapture(uid, result.captureId);
    expect(capture.sourceOrigin).toMatchObject({ assistantId, workspaceId, conversationId: cid,
      runId: f.run.run_id, terminalMessageId: f.terminal.id, turnId: f.terminal.turn_id });
    expect(state.forbidden).toEqual([]);
  });

  it('ordinary boundary: holds a genuine terminal paired with a different genuine Run in the same conversation', async () => {
    const first = await delivered(); const second = await delivered('ordinary-second');
    const result = await admit({ ...first, input: { ...first.input, terminalMessageId: second.terminal.id } });
    expect(result.status).toBe('held'); expect(await captureCount()).toBe(0);
    expect(state.forbidden).toEqual([]);
  });

  it('ordinary boundary: respects nonempty deny from the real original submit owner before capture or model work', async () => {
    const f = await delivered('ordinary-denied', true);
    expect(f.claim.task_learning_deny_refs).toHaveLength(1);
    expect(f.run.input_snapshot.task_learning_deny_refs).toEqual(f.claim.task_learning_deny_refs);
    expect(f.terminal.task_learning_deny_refs).toEqual(f.claim.task_learning_deny_refs);
    expect((await admit(f)).status).toBe('held');
    expect(await captureCount()).toBe(0); expect(state.forbidden).toEqual([]);
  });

  it('ordinary boundary: verifies literal assistant draft provenance against the admitted source without granting adoption', async () => {
    const f = await delivered(); const p = await extractionFixture(f);
    await expect(p.provenance.verifyCaptureProvenanceForWrite(uid, p.proof, p.refs)).resolves.toMatchObject({
      sourceOrigin: { assistantId, workspaceId }, valueJudgment: { evidence: [{ role: 'assistant' }] },
    });
    expect(await (await import('../../../../src/main/features/recall/candidate-service')).listRecallCandidates(uid)).toEqual([]);
    expect(state.forbidden).toEqual([]);
  });

  it.each(['assistant', 'workspace'] as const)('ordinary boundary: rejects provenance after the real source %s binding changes', async changed => {
    const f = await delivered(); const p = await extractionFixture(f);
    const chats = await import('../../../../src/main/features/chats');
    if (changed === 'assistant') await chats.updateConversation(uid, cid, { personal_bot_agent_id: 'different-assistant' });
    else {
      const next = await (await import('../../../../src/main/features/spaces')).createSpace(uid, { name: 'Different source space', extra_agents: [assistantId] });
      await chats.updateConversation(uid, cid, { space_id: next.space.space_id });
    }
    await expect(p.provenance.verifyCaptureProvenanceForWrite(uid, p.proof, p.refs)).rejects.toThrow();
    expect(state.forbidden).toEqual([]);
  });
});


/** Review inference below is a fixed external-output seam. Original task,
 * requirement, episode, source, model-budget admission and candidate verification
 * owners are not replaced with success callbacks. No task/Run/claim is seeded.
 */
async function taskSourceFixture(options: { project?: boolean } = {}) {
  let sourceProjectId: string | undefined;
  if (options.project) {
    // Labelled pre-existing legacy project metadata, following chats.test.ts.
    // The project creation product API was retired; this is not an execution,
    // learning grant, source-scope snapshot or original task-owner success stub.
    const storage = await import('../../../../src/main/storage');
    const paths = await import('../../../../src/main/paths');
    sourceProjectId = `p${storage.genId12()}`;
    const at = new Date().toISOString();
    await storage.writeJson(paths.projectMetaFile(uid, sourceProjectId), {
      project_id: sourceProjectId, name: 'Synthetic pre-existing legacy source project',
      owner_uid: uid, created_at: at, updated_at: at,
    });
    expect((await import('../../../../src/main/util/project-layout')).listProjectIds(uid)).toContain(sourceProjectId);
    const chats = await import('../../../../src/main/features/chats');
    const original = await chats.getConversation(uid, cid);
    expect(original, JSON.stringify({ stage: 'before project assignment', conversation: original })).toMatchObject({
      conversation_id: cid, personal_bot_agent_id: assistantId, space_id: workspaceId,
    });
    const updated = await chats.batchUpdateConversationProject(uid, [cid], sourceProjectId);
    expect(updated).toMatchObject({ ok: true, updated: 1 });
    // Resolve through the original hintless owner before submitting any work.
    const moved = await chats.getConversation(uid, cid);
    expect(moved, JSON.stringify({ stage: 'after project assignment, before submit', conversation: moved })).toMatchObject({
      conversation_id: cid, personal_bot_agent_id: assistantId, space_id: workspaceId, project_id: sourceProjectId,
    });
  }
  state.trackTask = true;
  const f = await delivered('task-source-once', false, sourceProjectId);
  expect(state.opened).toMatchObject({ ok: true, action: 'open', task_id: expect.any(String),
    requirement_id: expect.any(String), projection_id: expect.any(String) });
  const requirements = await import('../../../../src/main/features/kstar/requirement-store');
  const task = await requirements.readKstarTask(uid, state.opened.task_id);
  const requirement = await requirements.readKstarRequirement(uid, state.opened.requirement_id);
  const projection = await (await import('../../../../src/main/features/recall/context-projection'))
    .readContextProjection(uid, state.opened.projection_id, { preserveSourceBindings: true });
  // Producer readiness is a distinct precondition, not a sourceOrigin policy
  // RED. Never fill these owned records from today's conversation to proceed.
  const producerDiagnostic = JSON.stringify({ stage: 'original KSTAR scope producers', task, requirement, projection });
  expect(task, producerDiagnostic).toMatchObject({ id: state.opened.task_id, conversationId: cid,
    workspaceId, requirementIds: expect.arrayContaining([state.opened.requirement_id]) });
  expect(requirement, producerDiagnostic).toMatchObject({ id: state.opened.requirement_id,
    taskId: task!.id, conversationId: cid, workspaceId,
    userMessageIds: expect.arrayContaining([f.claim.message_id]),
    projectionIds: expect.arrayContaining([projection.id]) });
  expect(projection, producerDiagnostic).toMatchObject({ taskRunId: task!.id, conversationId: cid,
    status: 'confirmed', workspaceId });
  expect(projection.projectId, producerDiagnostic).toBe(sourceProjectId);
  expect(f.terminal.source_scope, 'original terminal producer scope is required').toEqual({ version: 1,
    assistant_id: assistantId, workspace_id: workspaceId, ...(sourceProjectId ? { project_id: sourceProjectId } : {}) });
  const originalRoot = await (await import('../../../../src/main/features/recall/execution-result-content'))
    .readDispatchSourceMessage(uid, cid, f.run.run_id, f.claim.message_id);
  expect(originalRoot, 'original accepted-submit root is required').toMatchObject({ id: f.claim.message_id,
    from: 'user', run_id: f.run.run_id, text: f.run.input_snapshot.submitted_text });
  const closure = await (await import('../../../../src/main/features/kstar/task-closure')).captureGroupKstarClosure({
    userId: uid, runId: f.run.run_id, conversationId: cid, status: 'completed',
    taskId: state.opened.task_id, requirementId: state.opened.requirement_id, projectionId: state.opened.projection_id,
    startedAtMs: Date.parse(f.run.created_at), finishedAtMs: Date.now(), messages: f.messages,
    inferReview: async (_userId, episode) => ({
      review: { expectedResult: episode.t.userGoal, actualResult: episode.r.finalText || 'Reconciliation explanation delivered.',
        outcome: 'met_expected', attribution: 'template_gap', deltaR: 'unknown', deltaA: 0,
        confidence: 0.9, needsConfirmation: false, lesson: 'Add source rows, then independently cross-check original against allowed plus excluded.',
        reason: 'Fixed external review output about a synthetic reconciliation explanation.', evidenceRefs: episode.evidenceRefs },
      reviewState: 'inferred', inferenceMethod: 'model', needsConfirmation: false,
    }),
  });
  expect(closure.episode).toMatchObject({ taskId: state.opened.task_id, requirementId: state.opened.requirement_id,
    projectionId: state.opened.projection_id, taskRunId: f.run.run_id, r: { status: 'completed' } });
  const cards = await import('../../../../src/main/features/kstar/evolution-card');
  const card = await cards.notifyRequirementSettled(uid, state.opened.requirement_id, 'requirement_closed');
  expect(card).toBeTruthy();
  // The custom fixed review above closes the requirement and schedules the
  // original detached legacy evolution. notify does not join that owner. Wait
  // for THIS requirement/card's durable natural settlement before issuing a
  // task-owned proof; initial idle is not proof that admission has finished.
  const evolution = await import('../../../../src/main/features/kstar/nightly-evolution');
  let originalEvolutionRunId: string | undefined;
  const settled = await vi.waitFor(async () => {
    const runtime = evolution.readKstarEvolutionRuntime(uid);
    const last = await evolution.readKstarEvolutionRun(uid);
    const runIds = originalEvolutionRunId ? [originalEvolutionRunId] : [...new Set([
      evolution.activeNightlyRunId(uid), last?.runId,
    ].filter((id): id is string => typeof id === 'string'))];
    const runs = await Promise.all(runIds.map(id => evolution.readNightlyRun(uid, id)));
    const run = runs.find(row => row?.items.some(item => item.stage === 'evolution'
      && item.requirementId === state.opened.requirement_id && item.cardId === card!.id));
    if (run) originalEvolutionRunId = run.runId;
    const freshCard = await cards.readEvolutionCard(uid, card!.id);
    const diagnostic = JSON.stringify({ stage: 'original evolution natural settlement',
      requirementId: state.opened.requirement_id, cardId: card!.id, originalEvolutionRunId,
      runtime, last, runs, card: freshCard });
    expect(run, diagnostic).toBeTruthy();
    expect(run!.ownerId, diagnostic).toBe(uid);
    expect(['completed', 'held', 'failed'], diagnostic).toContain(run!.status);
    expect(Number.isFinite(Date.parse(run!.finishedAt || '')), diagnostic).toBe(true);
    expect(run!.aborted, diagnostic).not.toBe(true);
    expect(run!.interrupted, diagnostic).not.toBe(true);
    expect(runtime, diagnostic).toMatchObject({ running: false, queued: 0 });
    expect(freshCard, diagnostic).toMatchObject({ id: card!.id,
      requirementId: state.opened.requirement_id, taskId: state.opened.task_id,
      fingerprint: card!.fingerprint, reviewIds: expect.arrayContaining([closure.review.id]),
      evidence: { episodeIds: expect.arrayContaining([closure.episode.id]) } });
    expect(freshCard!.checkpoint?.state, diagnostic).not.toBe('started');
    return { run: run!, card: freshCard! };
  }, { timeout: 5000, interval: 10 });
  // The actual automatic owner may now have produced a legitimate candidate.
  // Preserve it: only the source reads/verifiers below must not add or alter
  // candidates after the original evolution has naturally settled.
  const candidatesBefore = structuredClone(await (await import('../../../../src/main/features/recall/candidate-service'))
    .listRecallCandidates(uid));
  // Keep the actual original attempt history, including its legacy locator
  // failure. No stop, enqueue-as-join, record rewrite, grant reset or sleep.
  const api = await import('../../../../src/main/features/recall/kstar-formation-provenance');
  const source = await api.captureKstarFormationSource(uid, { cardId: settled.card.id, episodeId: closure.episode.id,
    reviewId: closure.review.id, target: 'skill', expectedAttempt: settled.card.attempts.length + 1,
    expectedFingerprint: settled.card.fingerprint }, { taskOwnedDraft: true });
  const expectedOrigin = { version: 1, kind: 'task', conversationId: cid, assistantId, workspaceId,
    ...(sourceProjectId ? { projectId: sourceProjectId } : {}), taskId: state.opened.task_id,
    requirementId: state.opened.requirement_id, episodeIds: [closure.episode.id] };
  const input: any = { rawStatement: true, proposalTarget: 'skill', suggestedType: 'skill_method',
    suggestedAction: 'create', suggestedScope: `space:${workspaceId}`, risk: 'medium', spaceId: workspaceId,
    judgment: closure.review.lesson!, value: 'A reusable method with original source boundaries.', summary: 'Reconciliation method',
    sourceRefs: source.sourceRefs, evidenceRefs: source.sourceRefs, kstarProvenance: source.provenance,
    captureKey: api.kstarFormationCaptureKey(source.provenance),
    scopePolicy: { agentIds: [assistantId], workspaceIds: [workspaceId], ...(sourceProjectId ? { projectIds: [sourceProjectId] } : {}) } };
  return { f, source, closure, expectedOrigin, input, api, candidatesBefore };
}

describe('PR327 real-owner source/scope next', () => {
  it('owner scope next: derives a task origin from the genuine KSTAR task instead of backend or ordinary coordinates', async () => {
    const f = await taskSourceFixture();
    expect(f.source.provenance).toMatchObject({ sourceOrigin: f.expectedOrigin });
    expect(f.source.scopePolicy).toMatchObject({ agentIds: [assistantId], workspaceIds: [workspaceId] });
    const origin = (f.source.provenance as any).sourceOrigin;
    for (const key of ['runId', 'turnId', 'terminalMessageId', 'rootTaskId']) expect(origin).not.toHaveProperty(key);
    expect(origin.taskId).toBe(f.closure.episode.taskId); // explicitly owning KSTAR domain
    expect(origin.assistantId).toBe(f.f.terminal.from);
    expect(origin.workspaceId).toBe(f.f.terminal.source_scope!.workspace_id);
    expect(await (await import('../../../../src/main/features/group_chat/run_store')).readRun(uid, cid, f.f.run.run_id)).toEqual(f.f.run);
    expect(await (await import('../../../../src/main/features/recall/candidate-service')).listRecallCandidates(uid)).toEqual(f.candidatesBefore);
    expect(state.forbidden).toEqual([]);
  });

  it('owner scope next: retains simultaneous source workspace and project restrictions from the real task owner', async () => {
    const f = await taskSourceFixture({ project: true });
    expect(f.source.provenance).toMatchObject({ sourceOrigin: f.expectedOrigin });
    expect(f.source.scopePolicy).toMatchObject({ agentIds: [assistantId], workspaceIds: [workspaceId], projectIds: [f.expectedOrigin.projectId] });
    expect(state.forbidden).toEqual([]);
  });

  it.each(['omit assistant', 'widen assistant', 'omit workspace', 'omit project', 'widen project'] as const)(
    'owner scope next: final KSTAR candidate source owner refuses %s without changing the original task', async mode => {
      const f = await taskSourceFixture({ project: mode === 'omit project' || mode === 'widen project' });
      // First prove the original owner's source/shape/baseline accepts the exact
      // legitimate request. The adverse assertion must not pass on bad setup.
      const cards = await import('../../../../src/main/features/kstar/evolution-card');
      const evolution = await import('../../../../src/main/features/kstar/nightly-evolution');
      const issuedAttempt = f.input.kstarProvenance.attempt;
      const beforeValid = await cards.readEvolutionCard(uid, f.input.kstarProvenance.cardId);
      await expect(f.api.verifyKstarFormationCandidate(uid, f.input, { newWrite: true }),
        JSON.stringify({ stage: 'valid source before altered policy', issuedAttempt,
          beforeValid, runtime: evolution.readKstarEvolutionRuntime(uid) })).resolves.toMatchObject({
        requirementId: f.closure.episode.requirementId,
      });
      const afterValid = await cards.readEvolutionCard(uid, f.input.kstarProvenance.cardId);
      const policy = { ...f.input.scopePolicy };
      if (mode === 'omit assistant') delete policy.agentIds;
      if (mode === 'widen assistant') policy.agentIds = [assistantId, 'other-assistant'];
      if (mode === 'omit workspace') delete policy.workspaceIds;
      if (mode === 'omit project') delete policy.projectIds;
      if (mode === 'widen project') policy.projectIds = [f.expectedOrigin.projectId!, 'other-project'];
      let policyError: unknown;
      try { await f.api.verifyKstarFormationCandidate(uid, { ...f.input, scopePolicy: policy }, { newWrite: true }); }
      catch (error) { policyError = error; }
      const afterAltered = await cards.readEvolutionCard(uid, f.input.kstarProvenance.cardId);
      const attemptDiagnostic = JSON.stringify({ mode, issuedAttempt, beforeValid, afterValid, afterAltered,
        runtime: evolution.readKstarEvolutionRuntime(uid) });
      expect(policyError, attemptDiagnostic).toBeInstanceOf(Error);
      expect((policyError as Error).message, attemptDiagnostic).toMatch(/scope|origin/i);
      expect(await (await import('../../../../src/main/features/group_chat/run_store')).readRun(uid, cid, f.f.run.run_id)).toEqual(f.f.run);
      expect(await (await import('../../../../src/main/features/recall/candidate-service')).listRecallCandidates(uid)).toEqual(f.candidatesBefore);
      expect(state.forbidden).toEqual([]);
    });

  it('owner scope next: an accepted local claim cannot reclassify a peer-authored root as personal ordinary learning', async () => {
    const f = await delivered('guest-source-negative');
    const layout = await import('../../../../src/main/util/project-layout');
    const file = layout.conversationLayout(uid, cid).messageFile;
    // Adverse source-classification fixture only. Keep original accepted claim,
    // Run and real producer scope; do not fabricate a guest grant or task.
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => {
      const row = JSON.parse(line);
      if (row.id === f.claim.message_id) { row.from = 'a2a_peer'; row.a2a = { visibility: 'cross', recipient_user: 'local-host' }; }
      return JSON.stringify(row);
    });
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const original = await (await import('../../../../src/main/features/recall/execution-result-content'))
      .readDispatchSourceMessage(uid, cid, f.run.run_id, f.claim.message_id);
    expect(original).toBeUndefined(); // concrete original from=user + accepted-submit gate
    expect((await admit(f)).status).toBe('held');
    expect(await captureCount()).toBe(0); expect(state.forbidden).toEqual([]);
  });
});
