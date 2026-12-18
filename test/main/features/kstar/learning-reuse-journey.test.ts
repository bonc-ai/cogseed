/** DS05 fixture: genuine submit/Run/task-tool/terminal/source owners, fixed model
 * transport and package scanner results. These regressions cover learning-decision replay, NOT the
 * still-open legacy direct-native deny/form prerequisite or A/B/C adoption.
 * No seeded task, Run, claim, candidate, publication or applied receipt.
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

const fixture = vi.hoisted(() => ({
  attribution: 'template_gap', modelCalls: 0, toolResults: [] as any[], forbidden: [] as string[],
}));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock('../../../../src/main/features/kb_embed', () => ({
  embedQuery: async () => { throw new Error('DS05 fixture has no embedder'); }, closeEmbedder() {},
}));
vi.mock('../../../../src/main/features/recall/capture-model-selection', () => ({
  resolveRecallCaptureModelCandidates: async () => [{ provider: 'fixture', model: 'fixed-task-review' }],
}));
vi.mock('../../../../src/main/features/security/sentry-adapter', async original => ({
  ...await original<typeof import('../../../../src/main/features/security/sentry-adapter')>(),
  scanSkillDir: async (dir: string) => {
    expect(fs.existsSync(path.join(dir, 'SKILL.md'))).toBe(true);
    return { outcome: 'pass' };
  },
}));
// Keep capture routing, budget, session/account fencing and source admission real.
vi.mock('../../../../src/main/model/core-agent/runner', () => ({
  buildRunner: async (options: any) => ({ runner: { run: async () => {
    if (!options.sessionId.startsWith('one-shot-task-review-'))
      throw new Error('Unexpected DS05 model stage: ' + options.sessionId);
    await options.onModelDispatch?.();
    fixture.modelCalls++;
    const response = fixture.modelCalls === 1 ? {
      outcome: 'met_expected', attribution: fixture.attribution,
      deltaR: 'unknown', deltaA: 'unknown', confidence: 0.9, needsConfirmation: false,
      reason: 'The synthetic report was delivered and its verification can be reused.',
      lesson: 'Before delivering a report, add each row and verify that the original equals allowed plus excluded amounts.',
      ...(fixture.attribution === 'template_gap' ? { skillTarget: { mode: 'new' } } : {}),
    } : { skip: true };
    return { text: JSON.stringify(response), meta: {} };
  } } }),
}));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel(options: any) {
    const tool = options.extraTools?.find((item: any) => item.name === 'kstar_task');
    if (!tool) throw new Error('Genuine personal-root task tool is required');
    fixture.toolResults.push(JSON.parse((await tool.execute({
      action: 'open', goal: 'Deliver a synthetic amount verification report',
    })).content));
    const report = 'Verification report: 10 + 20 = 30; original 30 = allowed 25 + excluded 5.';
    await fs.promises.mkdir(options.workingDir, { recursive: true });
    const output = path.join(options.workingDir, 'reconciliation-report.txt');
    await fs.promises.writeFile(output, report, { flag: 'wx' });
    await options.onFileWritten(output);
    expect(await options.onOutputsPublished([output])).toEqual([output]);
    yield { type: 'final', text: `${report} <agent-result status="success" />` };
    yield { type: 'done' };
  },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
  abortActiveSessionsForConversation: () => 0, hasActiveSession: () => false,
}));
vi.mock('../../../../src/main/features/cogseed_runtime/worker-process', async original => {
  const actual = await original<typeof import('../../../../src/main/features/cogseed_runtime/worker-process')>();
  const blocked = { async *run() { fixture.forbidden.push('worker'); throw new Error('DS05 worker tripwire'); }, async shutdown() {} };
  return { ...actual, createRuntimeWorkerService: () => blocked, defaultRuntimeWorkerService: blocked };
});

const uid = 'ds05-learning-journey', owner = 'learning-owner';
let root: string, previous: string | undefined, cid: string;
beforeEach(async () => {
  vi.resetModules();
  fixture.attribution = 'template_gap'; fixture.modelCalls = 0; fixture.toolResults = []; fixture.forbidden = [];
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ds05-learning-journey-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const blocked = (name: string) => (() => { fixture.forbidden.push(name); throw new Error('DS05 forbids ' + name); }) as any;
  vi.spyOn(childProcess, 'spawn').mockImplementation(blocked('spawn'));
  vi.spyOn(childProcess, 'execFile').mockImplementation(blocked('execFile'));
  vi.spyOn(http, 'request').mockImplementation(blocked('http'));
  vi.spyOn(https, 'request').mockImplementation(blocked('https'));
  vi.spyOn(globalThis, 'fetch').mockImplementation(blocked('fetch'));
  syncBuiltinESMExports();
  (await import('../../../../src/main/features/users')).activateUser(uid);
  const dir = path.join(root, uid, 'cloud', 'agents', owner);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
    agent_id: owner, name: 'Synthetic learning owner', workflow: 'Deliver the bounded synthetic report.', skill_list: [],
  }));
  await (await import('../../../../src/main/features/cognition_bridge')).replaceCognitionSources(uid, {
    mode: 'unified', revision: 1, records: { 'ability-assets': {}, candidates: {} },
    po: { groups: [], trash: [] }, pendingProjection: false, migratedAt: '2026-12-03T00:00:00.000Z',
  });
  cid = (await (await import('../../../../src/main/features/personal_bot')).openPersonalBotConversation(uid, { agentId: owner })).conversation_id;
  await (await import('../../../../src/main/features/chats')).updateConversation(uid, cid, {
    title: 'Synthetic DS05 learning decision', title_manually_set: true,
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

async function deliveredTask() {
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const api = await import('../../../../src/main/features/group_chat');
  const terminals: import('../../../../src/main/features/group_chat/bus').TaskTerminalEvent[] = [];
  const off = bus.subscribeTaskTerminals(event => { if (event.user_id === uid && event.conversation_id === cid) terminals.push(event); });
  try {
    const sent = await api.send({ userId: uid, cid,
      text: 'Deliver a synthetic amount verification report for rows 10 and 20, allowed 25 and excluded 5.',
      submit_request_id: 'ds05-task-a',
    });
    expect(sent.ok, sent.error).toBe(true);
    await vi.waitFor(() => {
      expect(bus.isQuiescent(uid, cid)).toBe(true);
      expect(terminals).toHaveLength(1);
    });
    const event = terminals[0];
    expect(fixture.toolResults).toContainEqual(expect.objectContaining({ ok: true, action: 'open' }));
    expect(event, JSON.stringify(await api.readMessages(uid, cid, 10))).toMatchObject({ status: 'completed', run_id: sent.msg!.run_id });
    expect(event.task_id).toBeTruthy(); expect(event.requirement_id).toBeTruthy(); expect(event.projection_id).toBeTruthy();
    const claim = await api._readSubmitClaimStrict(uid, cid, 'ds05-task-a');
    expect(claim).toMatchObject({ state: 'accepted', run_id: event.run_id, message_id: sent.msg!.id });
    const run = await (await import('../../../../src/main/features/group_chat/run_store')).readRun(uid, cid, event.run_id);
    expect(run?.status).toBe('completed');
    const messages = await api.readMessages(uid, cid, 500);
    const closure = await (await import('../../../../src/main/features/kstar/task-closure')).captureGroupKstarClosure({
      userId: uid, runId: event.run_id, conversationId: cid, status: event.status,
      startedAtMs: event.started_at_ms, finishedAtMs: event.finished_at_ms, messages,
      taskId: event.task_id, requirementId: event.requirement_id, projectionId: event.projection_id,
      ...(event.execution_id ? { executionId: event.execution_id } : {}),
      ...(event.logical_run_id ? { logicalRunId: event.logical_run_id } : {}),
      ...(event.reuse_turn_ids !== undefined ? { reuseTurnIds: event.reuse_turn_ids } : {}),
    });
    expect(closure.episode).toMatchObject({ taskRunId: event.run_id, taskId: event.task_id,
      r: { status: 'completed', producedFiles: ['reconciliation-report.txt'] } });
    expect(closure.review.inferenceMethod, closure.review.reason).toBe('model');
    expect(closure.review.lesson).toContain('add each row');
    return { api, run, event, closure };
  } finally { off(); }
}

async function assertDeliveredUnchanged(f: Awaited<ReturnType<typeof deliveredTask>>) {
  expect(await (await import('../../../../src/main/features/group_chat/run_store')).readRun(uid, cid, f.event.run_id)).toEqual(f.run);
  expect(await (await import('../../../../src/main/features/kstar/episode-store')).readKstarEpisode(uid, f.closure.episode.id)).toEqual(f.closure.episode);
  expect(fixture.forbidden).toEqual([]);
}

describe('DS05 genuine task learning decision replay', () => {
  it('keeps a human-rejected skill candidate terminal when the original task-owned draft is retried', async () => {
    const f = await deliveredTask();
    const candidates = await import('../../../../src/main/features/recall/candidate-service');
    const all = await candidates.listRecallCandidates(uid);
    expect(all).toHaveLength(1);
    const candidate = all[0];
    expect(candidate).toMatchObject({ proposalTarget: 'skill', status: 'pending_review', kstarProvenance: {
      taskOwnedDraft: true, episodeIds: [f.closure.episode.id], reviewIds: [f.closure.review.id],
    } });
    const rejected = await candidates.rejectRecallCandidate(uid, candidate.id, 'Do not adopt this synthetic method.');
    expect(rejected.status).toBe('rejected'); expect(rejected.reviewDecisionId).toBeTruthy();
    const learning = await import('../../../../src/main/features/kstar/task-owned-review');
    const dispatch = await learning.prepareTaskOwnedReview(uid, f.closure.episode);
    const retried = await learning.continueTaskOwnedDraft(uid, f.closure.episode, f.closure.review, dispatch);
    expect(retried).toMatchObject({ status: 'skipped', candidateId: candidate.id, reason: 'candidate_rejected' });
    expect(await candidates.readRecallCandidate(uid, candidate.id)).toEqual(rejected);
    expect(await candidates.listRecallCandidates(uid)).toHaveLength(1);
    expect(fixture.modelCalls).toBe(1);
    await assertDeliveredUnchanged(f);
  });

  it('reuses the persisted model_declined decision without another formation model call', async () => {
    fixture.attribution = 'rule_gap';
    const { createOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    await createOntologyMd(uid, { id: 'private-reuse', title: 'Private reuse', access: 'owner_only' });
    const f = await deliveredTask();
    const learning = await import('../../../../src/main/features/kstar/task-owned-review');
    const drafts = await import('../../../../src/main/features/kstar/episode-store');
    expect(await drafts.readKstarJsonRecord(uid, 'task-review-drafts', `draft-${f.closure.episode.id}`))
      .toMatchObject({ status: 'skipped', reason: 'model_declined', reviewId: f.closure.review.id });
    expect(fixture.modelCalls).toBe(2);
    const dispatch = await learning.prepareTaskOwnedReview(uid, f.closure.episode);
    expect(await learning.continueTaskOwnedDraft(uid, f.closure.episode, f.closure.review, dispatch))
      .toMatchObject({ status: 'skipped', reason: 'model_declined' });
    // An exact retry must consume the original decision receipt, not new model budget.
    expect(fixture.modelCalls).toBe(2);
    expect(await (await import('../../../../src/main/features/recall/candidate-service')).listRecallCandidates(uid)).toEqual([]);
    await assertDeliveredUnchanged(f);
  });
});
