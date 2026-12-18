/** Task-origin formal-delivery contract, tests-only.
 * Real personal send -> accepted submit -> Run/host final pointer F -> KSTAR
 * task/projection -> original closure. Only external business/review outputs are
 * fixed. No seeded successful Run, terminal, source_scope or sourceOrigin, and
 * no direct recordPersonalBotFinalDelivery call to repair a failed producer.
 * Parent runs RED separately; this file does not establish live/model adoption.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import childProcess from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';
import type { KstarEpisodeRecord } from '../../../../src/main/features/kstar/types';
import type { CognitionSourceRef } from '../../../../src/main/features/recall/source-service';

const state = vi.hoisted(() => ({ forbidden: [] as string[], opened: null as any }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock('../../../../src/main/features/kb_embed', () => ({
  embedQuery: async () => { throw new Error('No fixture embedding'); }, closeEmbedder() {},
}));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel(options: any) {
    const tool = options.extraTools?.find((candidate: any) => candidate.name === 'kstar_task');
    if (!tool) throw new Error('PRODUCER_PRECONDITION: genuine root kstar_task capability missing');
    state.opened = JSON.parse((await tool.execute({ action: 'open',
      goal: 'Explain a bounded reconciliation method and its independent cross-check.' })).content);
    if (!state.opened?.ok) throw new Error('PRODUCER_PRECONDITION: original KSTAR open refused: ' + JSON.stringify(state.opened));
    yield { type: 'final', text: 'Add the input rows, then independently verify original equals allowed plus excluded. <agent-result status="success" />' };
    yield { type: 'done' };
  },
  async chatWithModel() { state.forbidden.push('learning chat'); throw new Error('Learning model forbidden'); },
  abortActiveSessionsForConversation: () => 0, hasActiveSession: () => false,
}));
vi.mock('../../../../src/main/model/core-agent/runner', () => ({ buildRunner: async () => {
  state.forbidden.push('learning runner'); throw new Error('Learning runner forbidden');
} }));
vi.mock('../../../../src/main/features/cogseed_runtime/worker-process', async original => {
  const actual = await original<typeof import('../../../../src/main/features/cogseed_runtime/worker-process')>();
  const blocked = { async *run() { state.forbidden.push('worker'); throw new Error('Worker forbidden'); }, async shutdown() {} };
  return { ...actual, createRuntimeWorkerService: () => blocked, defaultRuntimeWorkerService: blocked };
});

const uid = 'task-formal-source-user', assistantId = 'task-formal-source-assistant';
let root: string, previous: string | undefined, cid: string, workspaceId: string;
beforeEach(async () => {
  vi.resetModules(); state.forbidden = []; state.opened = null; cid = '';
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-origin-formal-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const block = (name: string) => (() => { state.forbidden.push(name); throw new Error('Forbidden ' + name); }) as any;
  vi.spyOn(childProcess, 'spawn').mockImplementation(block('spawn'));
  vi.spyOn(childProcess, 'execFile').mockImplementation(block('execFile'));
  vi.spyOn(http, 'request').mockImplementation(block('http'));
  vi.spyOn(https, 'request').mockImplementation(block('https'));
  vi.spyOn(globalThis, 'fetch').mockImplementation(block('fetch'));
  syncBuiltinESMExports();
  (await import('../../../../src/main/features/users')).activateUser(uid);
  const agentDir = path.join(root, uid, 'cloud', 'agents', assistantId);
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'agent.json'), JSON.stringify({ agent_id: assistantId,
    name: 'Synthetic original assistant', workflow: 'Explain the bounded reconciliation method.', skill_list: [] }));
  const made = await (await import('../../../../src/main/features/spaces')).createSpace(uid, {
    name: 'Synthetic original source space', extra_agents: [assistantId],
  });
  workspaceId = made.space.space_id;
  cid = (await (await import('../../../../src/main/features/personal_bot')).openPersonalBotConversation(uid, {
    agentId: assistantId,
  })).conversation_id;
  await (await import('../../../../src/main/features/chats')).updateConversation(uid, cid, { space_id: workspaceId });
  // Task-owned source/review admission must not become generic Recall admission.
  await (await import('../../../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(uid, { enabled: false });
});
afterEach(async () => {
  try {
    if (cid) await (await import('../../../../src/main/features/group_chat/bus')).dropConv(uid, cid);
    await drainMainRuntimeForTest(uid);
    (await import('../../../../src/main/util/boot_init'))._resetForTests();
  } finally {
    vi.restoreAllMocks(); syncBuiltinESMExports();
    if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
    else process.env.COGSEED_WORKSPACE_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** Exact user tree including directory entries, bytes and mtimes; excludes atime
 * because merely reading a source can update it. No reader/writer is mocked. */
function diskSnapshot() {
  const rows: Array<{ name: string; kind: string; mtime: number; size?: number; sha256?: string }> = [];
  const base = path.join(root, uid);
  function visit(file: string) {
    const stat = fs.lstatSync(file), name = path.relative(base, file);
    if (stat.isDirectory()) {
      rows.push({ name, kind: 'directory', mtime: stat.mtimeMs });
      for (const entry of fs.readdirSync(file).sort()) visit(path.join(file, entry));
    } else if (stat.isFile()) {
      rows.push({ name, kind: 'file', mtime: stat.mtimeMs, size: stat.size,
        sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') });
    } else throw new Error('Unexpected fixture filesystem entry: ' + name);
  }
  visit(base);
  return rows;
}
async function observeRead<T>(stage: string, work: () => Promise<T>) {
  const before = diskSnapshot();
  let value: T | undefined, error: unknown;
  try { value = await work(); } catch (caught) { error = caught; }
  expect(diskSnapshot(), stage + ': reader changed user files/directories/mtime').toEqual(before);
  expect(state.forbidden, stage + ': reader attempted model/worker/CLI/network').toEqual([]);
  return { value, error };
}
async function successfulRead<T>(stage: string, work: () => Promise<T>): Promise<T> {
  const observed = await observeRead(stage, work);
  expect(observed.error, stage + ': valid source rejected').toBeUndefined();
  expect(observed.value, stage + ': no source returned').toBeDefined();
  return observed.value!;
}
async function rejectedRead(stage: string, episode: KstarEpisodeRecord) {
  const api = await import('../../../../src/main/features/kstar/task-owned-review');
  const observed = await observeRead(stage, () => api.readTaskOwnedSource(uid, episode, { requireSourceOrigin: true }));
  // These assertions run AFTER the no-write assertions, also on the RED path.
  expect(observed.error, stage + ': strict task source accepted without exact formal delivery; returned ' +
    JSON.stringify(observed.value?.sourceOrigin)).toBeInstanceOf(Error);
  expect((observed.error as Error).message, stage + ': rejection must identify source/formal evidence').toMatch(/source|formal|delivery|terminal/i);
}

function isMessageRef(ref: CognitionSourceRef, mid: string, canonicalId: string) {
  return ref.kind === 'conversation' && ref.subtype === 'message'
    && (ref.locator?.messageId === mid || ref.id === mid || ref.id === canonicalId);
}

async function sourceFixture() {
  const group = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const sent = await group.send({ userId: uid, cid, submit_request_id: 'formal-source-once',
    text: 'Explain a reusable reconciliation method with row addition and an independent allowed/excluded cross-check.' });
  expect(sent.ok, sent.error).toBe(true);
  const runId = sent.msg!.run_id!;
  // Wait on original durable finalization, never set status/pointer for success.
  const run = await vi.waitFor(async () => {
    expect(bus.isQuiescent(uid, cid), 'PRODUCER_PRECONDITION: bus still active').toBe(true);
    expect(bus._cidStateForTest(uid, cid)?.backgroundWrites.size || 0).toBe(0);
    const current = await runs.readRun(uid, cid, runId);
    if (current?.status === 'failed') {
      throw new Error(`PRODUCER_PRECONDITION: Run failed (${JSON.stringify({
        actors: current.actors.map(actor => ({ terminal: actor.terminal, reason: actor.reason })),
        kstarOpened: state.opened?.ok, forbidden: state.forbidden,
      })})`);
    }
    expect(current, 'PRODUCER_PRECONDITION: original Run not completed').toMatchObject({
      cid, run_id: runId, status: 'completed',
      input_snapshot: { personal_bot_root: true, personal_bot_owner_id: assistantId },
    });
    return current!;
  }, { timeout: 5000, interval: 10 });
  // A missing pointer is a failed producer precondition, not our policy RED.
  // In particular do NOT call recordPersonalBotFinalDelivery to fill it in.
  expect(run.owner_final_delivery_step_id, 'PRODUCER_PRECONDITION: host did not write formal F; do not manufacture it').toBeTruthy();
  const formalId = run.owner_final_delivery_step_id!;
  const messages = await group.readMessages(uid, cid, 2000); // Same window as the original common reader.
  const formalRows = messages.filter(message => message.id === formalId);
  expect(formalRows, 'PRODUCER_PRECONDITION: formal pointer must uniquely resolve').toHaveLength(1);
  const terminal = formalRows[0];
  expect(terminal).toMatchObject({ from: assistantId, run_id: runId, turn_end: true,
    to: expect.arrayContaining(['user']), source_scope: { version: 1, assistant_id: assistantId, workspace_id: workspaceId } });
  expect(terminal.turn_id).toBeTruthy();
  expect(terminal.deleted_at).toBeUndefined(); expect(terminal.form).toBeUndefined();
  expect(terminal.failure_kind).toBeUndefined(); expect(terminal.failure_code).toBeUndefined();
  expect(terminal.terminal_status === undefined || terminal.terminal_status === 'completed').toBe(true);
  expect(run.actors.find(actor => actor.agent_id === assistantId)).toMatchObject({
    terminal: 'done', dispatched: expect.arrayContaining([terminal.turn_id]),
  });
  const claim = await group._readSubmitClaimStrict(uid, cid, 'formal-source-once');
  expect(claim).toMatchObject({ state: 'accepted', message_id: sent.msg!.id, run_id: runId });
  const originalRoot = await (await import('../../../../src/main/features/recall/execution-result-content'))
    .readDispatchSourceMessage(uid, cid, runId, claim!.message_id);
  expect(originalRoot).toMatchObject({ id: claim!.message_id, from: 'user', run_id: runId, text: run.input_snapshot.submitted_text });
  expect(state.opened).toMatchObject({ ok: true, action: 'open', task_id: expect.any(String),
    requirement_id: expect.any(String), projection_id: expect.any(String) });
  const requirements = await import('../../../../src/main/features/kstar/requirement-store');
  const task = await requirements.readKstarTask(uid, state.opened.task_id);
  const requirement = await requirements.readKstarRequirement(uid, state.opened.requirement_id);
  const projection = await (await import('../../../../src/main/features/recall/context-projection'))
    .readContextProjection(uid, state.opened.projection_id, { preserveSourceBindings: true });
  expect(task).toMatchObject({ conversationId: cid, workspaceId, requirementIds: expect.arrayContaining([requirement!.id]) });
  expect(requirement).toMatchObject({ taskId: task!.id, conversationId: cid, workspaceId,
    userMessageIds: expect.arrayContaining([claim!.message_id]), projectionIds: expect.arrayContaining([projection.id]) });
  expect(projection).toMatchObject({ taskRunId: task!.id, conversationId: cid, status: 'confirmed', workspaceId });
  const closure = await (await import('../../../../src/main/features/kstar/task-closure')).captureGroupKstarClosure({
    userId: uid, conversationId: cid, runId, status: 'completed', messages,
    taskId: task!.id, requirementId: requirement!.id, projectionId: projection.id,
    startedAtMs: Date.parse(run.created_at), finishedAtMs: Date.now(),
    // Fixed external review output only. Pending/no lesson avoids detached
    // requirement-close/evolution work while exercising the real episode owner.
    inferReview: async (_userId, episode) => ({ review: {
      expectedResult: episode.t.userGoal, actualResult: episode.r.finalText,
      outcome: 'unclear', attribution: 'unclear', deltaR: 'unknown', deltaA: 'unknown', confidence: 0,
      needsConfirmation: true, reason: 'Fixed review output; this fixture tests source identity, not learning quality.',
      evidenceRefs: episode.evidenceRefs,
    }, reviewState: 'needs_confirmation', inferenceMethod: 'model', needsConfirmation: true }),
  });
  const store = await import('../../../../src/main/features/kstar/episode-store');
  const episode = (await store.readKstarEpisode(uid, closure.episode.id))!;
  expect(episode).toMatchObject({ taskId: task!.id, requirementId: requirement!.id,
    projectionId: projection.id, taskRunId: runId, r: { status: 'completed' } });
  const locator = await import('../../../../src/main/features/recall/source-locator');
  const formalRefId = locator.cognitionMessageSourceRef(cid, terminal).id;
  expect(episode.evidenceRefs.some(ref => isMessageRef(ref, formalId, formalRefId)),
    'PRODUCER_PRECONDITION: original episode must include formal F').toBe(true);
  const api = await import('../../../../src/main/features/kstar/task-owned-review');
  await drainMainRuntimeForTest(uid);
  const source = await successfulRead('baseline strict source', () => api.readTaskOwnedSource(uid, episode, { requireSourceOrigin: true }));
  expect(source.sourceOrigin).toEqual({ version: 1, kind: 'task', conversationId: cid,
    assistantId, workspaceId, taskId: task!.id, requirementId: requirement!.id, episodeIds: [episode.id] });
  expect(source.sourceRefs.some(ref => isMessageRef(ref, formalId, formalRefId))).toBe(true);
  expect((await runs.readRun(uid, cid, runId))?.owner_final_delivery_step_id).toBe(formalId);
  return { api, runs, store, run, runId, episode, formalId, formalRefId, messages, rootId: claim!.message_id };
}

describe('PR327 task-origin formal delivery', () => {
  it('keeps real formal F and default review source readable with generic Recall disabled', async () => {
    const f = await sourceFixture(); // Independently asserts real F, scope and strict read-only admission.
    expect((await (await import('../../../../src/main/features/recall/capture-settings')).readRecallCaptureSettings(uid)).enabled).toBe(false);
    const reviewSource = await successfulRead('default review remains independent of ordinary Recall',
      () => f.api.readTaskOwnedSource(uid, f.episode));
    expect(reviewSource.episode).toEqual(f.episode);
    expect(reviewSource.sourceOrigin).toBeUndefined();
  });

  it.each(['missing', 'conflicting'] as const)('refuses a %s Run formal pointer after the real source baseline, without writes', async mode => {
    const f = await sourceFixture();
    // Fault injection only: keep the real terminal, scope, Run status, actors,
    // dispatches and episode. Conflict names a real persisted USER root, not a
    // malformed ID or a fabricated successful assistant terminal.
    const injected = await f.runs.updateRun(uid, cid, f.runId, current => {
      // The optional resolution itself binds the original pointer. Remove the
      // resolution to exercise the source reader on a schema-valid Run.
      delete current.kstar_provenance_resolution;
      if (mode === 'missing') delete current.owner_final_delivery_step_id;
      else current.owner_final_delivery_step_id = f.rootId;
      return current;
    });
    expect(injected, 'INJECTION_PRECONDITION: Run update must be persisted').not.toBeNull();
    const changed = await f.runs.readRun(uid, cid, f.runId);
    expect(changed, 'INJECTION_PRECONDITION: changed Run must remain schema-valid').toMatchObject({
      run_id: f.runId, cid, status: 'completed', actors: f.run.actors, input_snapshot: f.run.input_snapshot,
    });
    expect(changed!.owner_final_delivery_step_id).toBe(mode === 'missing' ? undefined : f.rootId);
    expect(f.messages.filter(row => row.id === f.formalId)).toHaveLength(1);
    await rejectedRead(mode + ' formal delivery pointer', f.episode);
  });

  it('holds frozen episode prefix without F instead of filling it from the 2k transcript, without writes', async () => {
    const f = await sourceFixture();
    const formalIndex = f.messages.findIndex(row => row.id === f.formalId);
    expect(formalIndex).toBeGreaterThan(0);
    const locator = await import('../../../../src/main/features/recall/source-locator');
    const prefixIds = new Set(f.messages.slice(0, formalIndex).flatMap(row => [row.id, locator.cognitionMessageSourceRef(cid, row).id]));
    const prefix = { ...f.episode, evidenceRefs: f.episode.evidenceRefs.filter(ref =>
      ref.kind !== 'conversation' || ref.subtype !== 'message' || prefixIds.has(ref.locator?.messageId || ref.id)) };
    expect(prefix.evidenceRefs.some(ref => isMessageRef(ref, f.formalId, f.formalRefId))).toBe(false);
    expect(prefix.evidenceRefs.some(ref => isMessageRef(ref, f.rootId,
      locator.cognitionMessageSourceRef(cid, f.messages.find(row => row.id === f.rootId)!).id))).toBe(true);
    // Negative frozen-membership loss, not a caller-only stale expected episode.
    await f.store.replaceKstarJsonRecord(uid, 'episodes', prefix, { expectedRecord: f.episode });
    const persisted = (await f.store.readKstarEpisode(uid, prefix.id))!;
    expect(persisted, 'INJECTION_PRECONDITION: episode must remain valid').toEqual(prefix);
    expect((await f.runs.readRun(uid, cid, f.runId))?.owner_final_delivery_step_id).toBe(f.formalId);
    const transcript = await (await import('../../../../src/main/features/group_chat')).readMessages(uid, cid, 2000);
    expect(transcript.filter(row => row.id === f.formalId)).toHaveLength(1);
    // This minimal control does not claim a real >100-message/multiple-root
    // reproduction. Missing frozen evidence must hold even if disk still has F.
    await rejectedRead('frozen prefix excludes formal F', persisted);
  });
});
