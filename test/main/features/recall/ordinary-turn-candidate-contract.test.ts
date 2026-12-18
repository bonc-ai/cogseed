/** Real ordinary source -> fixed summary/value/extraction -> ORIGINAL final save.
 * Run/claim/formal F/source_scope/durable none/admission/source owners are real.
 * No KSTAR open, seeded successful candidate/approval, real model or pipeline.
 * Full proof retention/alias subset/adoption are separate owners and tests.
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

const state = vi.hoisted(() => ({ forbidden: [] as string[], businessCalls: 0, trackTask: false, opened: null as any }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock('../../../../src/main/features/kb_embed', () => ({ embedQuery: async () => { throw new Error('No fixture embedding'); }, closeEmbedder() {} }));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel(options: any) {
    state.businessCalls++;
    if (state.trackTask) {
      const tool = options.extraTools?.find((candidate: any) => candidate.name === 'kstar_task');
      if (!tool) throw new Error('Genuine root kstar_task capability is required');
      state.opened = JSON.parse((await tool.execute({ action: 'open',
        goal: 'Explain the reconciliation method and its independent cross-check.' })).content);
      if (!state.opened?.ok) throw new Error('Original KSTAR task owner refused open: ' + JSON.stringify(state.opened));
    }
    yield { type: 'final', text: 'Reconciliation method: add the input rows; independently verify original equals allowed plus excluded. <agent-result status="success" />' };
    yield { type: 'done' };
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

const uid = 'turn-final-save-user', assistantId = 'source-assistant';
let root: string, previous: string | undefined, cid: string, workspaceId: string;
beforeEach(async () => {
  vi.resetModules(); state.forbidden = []; state.businessCalls = 0; state.trackTask = false; state.opened = null; cid = '';
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-final-save-'));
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

async function genuineTurnInput() {
  const group = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const sent = await group.send({ userId: uid, cid, submit_request_id: 'turn-final-save-once',
    text: 'Explain a reusable reconciliation method with row addition and independent allowed/excluded cross-checks.' });
  expect(sent.ok, sent.error).toBe(true);
  const run = await vi.waitFor(async () => {
    expect(bus.isQuiescent(uid, cid)).toBe(true);
    const current = await runs.readRun(uid, cid, sent.msg!.run_id!);
    expect(current, 'SETUP: original none/formal producer must finish before candidate contract assertions').toMatchObject({
      status: 'completed', input_snapshot: { personal_bot_root: true, personal_bot_owner_id: assistantId },
      summary_publication: { status: 'published' },
      kstar_provenance_resolution: { version: 1, resolution: 'none', raw_state_read: 'succeeded',
        control_binding_attempted: false, run_id: sent.msg!.run_id, conversation_id: cid,
        source_message_id: sent.msg!.id, actor_id: assistantId },
    });
    expect(current!.owner_final_delivery_step_id).toBeTruthy();
    expect(current!.kstar_provenance_resolution!.owner_final_delivery_step_id).toBe(current!.owner_final_delivery_step_id);
    return current!;
  }, { timeout: 5000, interval: 10 });
  const claim = await group._readSubmitClaimStrict(uid, cid, 'turn-final-save-once');
  expect(claim).toMatchObject({ state: 'accepted', message_id: sent.msg!.id, run_id: run.run_id });
  const messages = await group.readMessages(uid, cid, 2000);
  const finals = messages.filter(row => row.id === run.owner_final_delivery_step_id);
  expect(finals).toHaveLength(1);
  const terminal = finals[0];
  expect(terminal).toMatchObject({ from: assistantId, to: expect.arrayContaining(['user']), run_id: run.run_id,
    turn_end: true, source_scope: { version: 1, assistant_id: assistantId, workspace_id: workspaceId } });
  expect(run.kstar_provenance_resolution!.turn_id).toBe(terminal.turn_id);
  const turn = await import('../../../../src/main/features/recall/turn-capture');
  const sourceInput = { userId: uid, conversationId: cid, runId: run.run_id, terminalMessageId: terminal.id };
  const actual = await turn.assertOrdinaryConversationTurnLearningSource(sourceInput);
  expect(actual.sourceOrigin).toEqual({ version: 1, kind: 'conversation_turn', conversationId: cid,
    runId: run.run_id, turnId: terminal.turn_id, terminalMessageId: terminal.id,
    assistantId, workspaceId });
  actual.assertCurrent();
  const admission = await turn.admitConversationTurnCapture(sourceInput);
  expect(admission.status, 'SETUP: original capture admission: ' + JSON.stringify(admission)).toBe('queued');
  if (admission.status !== 'queued') throw new Error('SETUP: original turn admission did not queue');
  const capture = await (await import('../../../../src/main/features/recall/capture-service')).readRecallCapture(uid, admission.captureId);
  expect(capture).toMatchObject({ executionPolicy: 'turn', sourceOrigin: actual.sourceOrigin, candidateIds: [] });
  const sources = actual.messages;
  expect(capture.messageIds).toEqual(sources.map(row => row.id));
  const summaries = await import('../../../../src/main/features/recall/capture-context-summary');
  const provenance = await import('../../../../src/main/features/recall/capture-provenance');
  const locator = await import('../../../../src/main/features/recall/source-locator');
  const quote = 'add the input rows; independently verify original equals allowed plus excluded.';
  expect(terminal.text).toContain(quote);
  const at = new Date().toISOString();
  // Labelled fixed external summary/value/extraction output. Only capture
  // preparation is persisted; original source/final-save authority is not mocked.
  const context = sources.map(row => ({ id: row.id, role: row.from === 'user' ? 'user' : 'assistant', text: row.text, discovery: true }));
  const summary = summaries.validateCaptureContextSummary({ sourceDigest: summaries.captureContextSourceDigest(context), completedAt: at,
    coverage: { messageCount: context.length, sourceChars: context.reduce((n, row) => n + row.text.length, 0),
      segmentCount: context.length, processedSegmentIds: context.map((_, index) => `m${index}:0`), maxInputChars: 10000 },
    topics: [{ title: 'Inferred reconciliation method', content: quote, attribution: 'assistant_proposal', conditions: [], unresolved: [],
      evidence: [{ messageId: terminal.id, role: 'assistant', start: terminal.text.indexOf(quote),
        end: terminal.text.indexOf(quote) + quote.length, quote }] }],
  }, context);
  const proof: import('../../../../src/main/features/recall/capture-provenance').RecallCaptureProvenance = {
    pipeline: 'conversation_turn', captureId: capture.id, messageIds: capture.messageIds,
    sourceOrigin: actual.sourceOrigin,
    valueJudgment: { eligible: true, reason: 'Inferred assistant explanation; not user preference or verified fact.',
      evidence: [{ messageId: terminal.id, sourceId: locator.cognitionMessageSourceRef(cid, terminal).id, quote, role: 'assistant' }],
      judgedAt: at, summaryDigest: provenance.captureSummaryDecisionDigest(summary) }, extractionCompletedAt: at,
  };
  const store = await import('../../../../src/main/features/recall/store');
  await store.updateRecallJsonRecord(uid, 'captures', capture.id, current => ({ ...current!,
    status: 'extracting', contextSummary: summary, valueJudgment: proof.valueJudgment, extractionCompletedAt: at }));
  const refs = actual.sourceRefs;
  await expect(provenance.verifyCaptureProvenanceForWrite(uid, proof, refs),
    'SETUP: original capture proof must validate before candidate-scope RED').resolves.toEqual(proof);
  const input: import('../../../../src/main/features/recall/candidate-service').SaveRecallCandidateInput = {
    rawStatement: true, proposalTarget: 'skill', suggestedType: 'skill_method', suggestedAction: 'create',
    suggestedScope: `space:${workspaceId}`, spaceId: workspaceId, scopePolicy: { agentIds: [assistantId], workspaceIds: [workspaceId] },
    judgment: 'Add source rows, then independently cross-check original against allowed plus excluded.',
    value: 'Keep this inferred reconciliation method as an unapproved draft for future review.',
    summary: 'Independent reconciliation cross-check', risk: 'medium',
    captureKey: `capture-${capture.id}-turn-final-scope`, captureProvenance: proof, sourceRefs: refs, evidenceRefs: refs,
  };
  const savedCapture = await store.readRecallJsonRecord(uid, 'captures', capture.id);
  const settledRun = await runs.readRun(uid, cid, run.run_id);
  expect(settledRun, 'SETUP: Run must already be fully settled').toEqual(run);
  expect(state.forbidden).toEqual([]);
  return { input, proof, actualOrigin: actual.sourceOrigin, store, capture: savedCapture!, run, runs };
}

describe('ordinary turn final candidate scope and source contract', () => {
  it('turn final contract: persists required actual-origin binding in candidate and paired receipt', async () => {
    const f = await genuineTurnInput();
    const owner = await import('../../../../src/main/features/recall/candidate-service');
    const saved = await owner.saveRecallCandidate(uid, f.input);
    expect(saved, 'baseline: original final save must deliver only a pending scoped draft').toMatchObject({
      ownerId: uid, status: 'pending_review', captureKey: f.input.captureKey, captureProvenance: f.proof,
      spaceId: workspaceId, scopePolicy: { agentIds: [assistantId], workspaceIds: [workspaceId] },
    });
    const raw = await f.store.readRecallJsonRecord(uid, 'candidates', saved.id);
    const receipt = await f.store.readRecallJsonRecord(uid, 'capture-candidate-receipts', owner.candidateIdForCaptureKey(f.input.captureKey!));
    const expectedContract = { version: 1, originRequired: true, sourceOrigin: f.actualOrigin };
    expect(receipt, 'original paired receipt must carry immutable source/payload and required actual scope').toMatchObject({
      ownerId: uid, candidateId: saved.id, captureKey: f.input.captureKey,
      sourceRevision: expect.stringMatching(/^[a-f0-9]{64}$/), payloadDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      sourceContract: expectedContract,
    });
    expect(raw).toMatchObject({ captureReceiptKeys: [f.input.captureKey], captureReceiptBindings: { [f.input.captureKey!]: {
      sourceRevision: receipt!.sourceRevision, payloadDigest: receipt!.payloadDigest, sourceContract: expectedContract,
    } } });
    expect((await owner.readRecallCandidate(uid, saved.id)).captureReceiptBindings).toEqual(raw!.captureReceiptBindings);
    expect(await f.runs.readRun(uid, cid, f.run.run_id)).toEqual(f.run);
    expect(await f.store.readRecallJsonRecord(uid, 'captures', f.proof.captureId)).toEqual(f.capture);
    expect(state.forbidden).toEqual([]);
  });

  it.each(['assistant-widened', 'workspace-omitted', 'project-invented'] as const)(
    'turn final scope: refuses %s with no candidate or receipt mutation', async change => {
      const f = await genuineTurnInput();
      const bad = structuredClone(f.input);
      if (change === 'assistant-widened') bad.scopePolicy!.agentIds = [assistantId, 'other-assistant'];
      if (change === 'workspace-omitted') delete bad.scopePolicy!.workspaceIds;
      if (change === 'project-invented') bad.scopePolicy!.projectIds = ['unproved-caller-project'];
      const owner = await import('../../../../src/main/features/recall/candidate-service');
      expect(await owner.listRecallCandidates(uid)).toEqual([]);
      let error: unknown, saved: unknown;
      try { saved = await owner.saveRecallCandidate(uid, bad); } catch (caught) { error = caught; }
      const candidates = await owner.listRecallCandidates(uid);
      const receipt = await f.store.readRecallJsonRecord(uid, 'capture-candidate-receipts', owner.candidateIdForCaptureKey(f.input.captureKey!));
      const diagnostic = JSON.stringify({ change, error: error instanceof Error ? error.message : error,
        saveReturned: saved !== undefined, candidateIds: candidates.map(row => row.id), receiptPresent: receipt !== undefined });
      expect(error, diagnostic).toBeInstanceOf(Error);
      expect((error as Error).message, diagnostic).toMatch(/scope|source.*contract|source.*origin/i);
      expect(candidates, diagnostic).toEqual([]);
      expect(receipt, diagnostic).toBeUndefined();
      expect(await f.store.readRecallJsonRecord(uid, 'captures', f.proof.captureId)).toEqual(f.capture);
      expect(await f.runs.readRun(uid, cid, f.run.run_id)).toEqual(f.run);
      expect(state.forbidden).toEqual([]);
    });
  it('turn submit retains the original operation account fence through the real candidate owner after A-B-A', async () => {
    const f = await genuineTurnInput();
    const sessions = await import('../../../../src/main/model/core-agent/session-store');
    const users = await import('../../../../src/main/features/users');
    const originalAccount = sessions.captureSessionAccountGuard(uid);
    originalAccount();
    users.activateUser('turn-final-other-account'); users.activateUser(uid);
    expect(() => originalAccount(), 'SETUP: actual original account generation must be revoked').toThrow();
    const owner = await import('../../../../src/main/features/recall/candidate-service');
    const submit = await import('../../../../src/main/features/cognition/candidate-submission');
    expect(await owner.listRecallCandidates(uid)).toEqual([]);
    const options = { isCurrent: () => { originalAccount(); return true; } };
    await expect(submit.submitCognitionCandidate(uid, f.input, options),
      'A newly captured save guard cannot replace the caller original operation fence').rejects.toThrow();
    expect(await owner.listRecallCandidates(uid)).toEqual([]);
    expect(await f.store.readRecallJsonRecord(uid, 'capture-candidate-receipts', owner.candidateIdForCaptureKey(f.input.captureKey!)))
      .toBeUndefined();
    expect(await f.store.readRecallJsonRecord(uid, 'captures', f.proof.captureId)).toEqual(f.capture);
  });

  it('keeps the frozen BOT scope on a rejected move and invalidates it on membership removal', async () => {
    const f = await genuineTurnInput();
    const spaces = await import('../../../../src/main/features/spaces');
    const next = await spaces.createSpace(uid, { name: 'Actual destination space', extra_agents: [assistantId] });
    const chats = await import('../../../../src/main/features/chats');
    const source = await (await import('../../../../src/main/features/recall/turn-capture'))
      .assertOrdinaryConversationTurnLearningSource({ userId: uid, conversationId: cid,
        runId: f.actualOrigin.runId, terminalMessageId: f.actualOrigin.terminalMessageId });
    expect(source.assertCurrent()).toBe(true);

    // Owned BOT threads cannot be rebound via the normal conversation move.
    expect(await chats.setConversationSpace(uid, cid, next.space.space_id)).toBeNull();
    expect((await chats.getConversation(uid, cid))?.space_id).toBe(workspaceId);
    expect(source.assertCurrent()).toBe(true);

    expect(await spaces.removeSpaceResource(uid, workspaceId, 'agent', assistantId)).toMatchObject({ ok: true });
    expect(() => source.assertCurrent()).toThrow();
    const submit = await import('../../../../src/main/features/cognition/candidate-submission');
    await expect(submit.submitCognitionCandidate(uid, f.input)).rejects.toThrow();

  });

});
