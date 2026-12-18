/** Synthetic predecessor records -> NEW automatic KSTAR final write.
 * Not a real Run journey: seedKstarFormation supplies explicitly synthetic old
 * task/requirement/review/source rows. Original source, grant, save and receipt
 * owners are real; no successful Run, actor, source scope or attempt is seeded.
 * Missing fields never prove historical approval. Generic/auto write authority
 * must derive actual original source, independently of caller taskOwnedDraft.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { UID, seedKstarFormation } from '../../../helpers/kstar-formation-fixture';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';
import type { SaveRecallCandidateInput } from '../../../../src/main/features/recall/candidate-service';

const state = vi.hoisted(() => ({ forbidden: [] as string[] }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock('../../../../src/main/features/kb_embed', () => ({ embedQuery: async () => { throw new Error('No fixture embedding'); }, closeEmbedder() {} }));
vi.mock('../../../../src/main/model/client', () => ({
  async chatWithModel() { state.forbidden.push('model'); throw new Error('Model forbidden'); },
  async *streamChatWithModel() { state.forbidden.push('model stream'); throw new Error('Model forbidden'); },
  abortActiveSessionsForConversation: () => 0, hasActiveSession: () => false,
}));
vi.mock('../../../../src/main/features/recall/capture-model-routing', () => ({
  runRecallCaptureModel: async () => { state.forbidden.push('capture model'); throw new Error('Capture model forbidden'); },
}));
vi.mock('../../../../src/main/model/core-agent/runner', () => ({ buildRunner: async () => {
  state.forbidden.push('runner'); throw new Error('Runner forbidden');
} }));

let root: string, previous: string | undefined;
beforeEach(async () => {
  vi.resetModules(); state.forbidden = [];
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'generic-kstar-source-boundary-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const block = (name: string) => (() => { state.forbidden.push(name); throw new Error('Forbidden ' + name); }) as any;
  vi.spyOn(childProcess, 'spawn').mockImplementation(block('spawn'));
  vi.spyOn(childProcess, 'execFile').mockImplementation(block('execFile'));
  vi.spyOn(http, 'request').mockImplementation(block('http'));
  vi.spyOn(https, 'request').mockImplementation(block('https'));
  vi.spyOn(globalThis, 'fetch').mockImplementation(block('fetch'));
  syncBuiltinESMExports();
  // Must be the helper's UID, not another currently active fixture account.
  (await import('../../../../src/main/features/users')).activateUser(UID);
});
afterEach(async () => {
  try {
    // Cleanup only. No stop or grant/attempt reset participates in capture.
    await (await import('../../../../src/main/features/kstar/nightly-evolution')).stopKstarEvolution(UID);
    await drainMainRuntimeForTest(UID);
    (await import('../../../../src/main/util/boot_init'))._resetForTests();
  } finally {
    vi.restoreAllMocks(); syncBuiltinESMExports();
    if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
    else process.env.COGSEED_WORKSPACE_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function originalPredecessorProof(auto: boolean) {
  const f = await seedKstarFormation(); // Original fixture grant API; never hand-edit its epoch.
  expect(f.episode.sessionKind, 'synthetic predecessor has no claimed group Run').toBeUndefined();
  expect(f.episode.taskRunId).toBeUndefined();
  const settings = await (await import('../../../../src/main/features/recall/capture-settings')).readRecallCaptureSettings(UID);
  expect(settings.kstarDraftsEnabled, 'SETUP: original predecessor draft grant unavailable').toBe(true);
  expect(settings.kstarDraftGrantEpoch).toBeTruthy();
  expect(settings.enabled, 'SETUP: original auto-mode grant unavailable').toBe(true);
  const evolution = await import('../../../../src/main/features/kstar/nightly-evolution');
  const cards = await import('../../../../src/main/features/kstar/evolution-card');
  // seedKstarFormation calls notify only; it never schedules evaluation. Wait
  // for original idle and re-read its actual card instead of assuming attempt1.
  const fresh = await vi.waitFor(async () => {
    const runtime = evolution.readKstarEvolutionRuntime(UID);
    const card = await cards.readEvolutionCard(UID, f.card.id);
    expect(runtime, 'SETUP: predecessor has unexpected active evolution').toMatchObject({ running: false, queued: 0 });
    expect(card, 'SETUP: actual original card missing').toMatchObject({ id: f.card.id,
      requirementId: f.requirement.id, taskId: f.task.id,
      reviewIds: expect.arrayContaining([f.review.id]), evidence: { episodeIds: expect.arrayContaining([f.episode.id]) } });
    expect(card!.checkpoint?.state, 'SETUP: original attempt is still started').not.toBe('started');
    return card!;
  }, { timeout: 5000, interval: 10 });
  const api = await import('../../../../src/main/features/recall/kstar-formation-provenance');
  const source = await api.captureKstarFormationSource(UID, { cardId: fresh.id,
    episodeId: f.episode.id, reviewId: f.review.id, target: 'skill',
    expectedAttempt: fresh.attempts.length + 1, expectedFingerprint: fresh.fingerprint }, auto ? { approvalMode: 'auto' } : {});
  expect(source.provenance.sourceOrigin).toBeUndefined();
  expect(source.provenance.taskOwnedDraft).toBeUndefined();
  expect(source.provenance.attempt).toBe(fresh.attempts.length + 1);
  expect(source.provenance.approvalMode).toBe(auto ? 'auto' : undefined);
  expect(source.provenance.sourceRevision).toMatch(/^[a-f0-9]{64}$/);
  expect(source.provenance.grantEpoch).toBeTruthy();
  expect(source.sourceRefs, 'SETUP: original source refs must include exact locator').toEqual(expect.arrayContaining([
    expect.objectContaining({ locator: { conversationId: f.conversation.conversation_id, messageId: f.source.locator!.messageId } }),
  ]));
  expect(await cards.readEvolutionCard(UID, fresh.id), 'SETUP: original capture must not advance attempt').toEqual(fresh);
  const input: SaveRecallCandidateInput = { rawStatement: true, proposalTarget: 'skill', suggestedType: 'skill_method',
    suggestedAction: 'create', suggestedScope: source.workspaceId ? `space:${source.workspaceId}` : 'report', risk: 'medium',
    judgment: f.review.lesson!, value: f.review.lesson!, summary: 'Verification discipline',
    sourceRefs: source.sourceRefs, evidenceRefs: source.sourceRefs,
    kstarProvenance: source.provenance, captureKey: api.kstarFormationCaptureKey(source.provenance),
    ...(source.scopePolicy ? { scopePolicy: source.scopePolicy } : {}),
    ...(source.workspaceId ? { spaceId: source.workspaceId } : {}),
  };
  // Original metadata/read membership validity, not new-write authorization.
  await expect(api.verifyKstarFormationCandidate(UID, input)).resolves.toEqual(source.provenance);
  return { f, input, source, fresh, cards, api };
}

describe('generic KSTAR new automatic source containment', () => {
  it.each(['missing-origin', 'caller-shaped-origin', 'auto-without-origin'] as const)(
    'holds predecessor NEW skill write: %s, without candidate/receipt writes', async mode => {
      const f = await originalPredecessorProof(mode === 'auto-without-origin');
      const input = structuredClone(f.input);
      if (mode === 'caller-shaped-origin') {
        // Deliberate adverse caller payload only. Valid union shape supplies
        // no real assistant, Run, dispatch, source_scope or formal-delivery proof.
        input.kstarProvenance!.sourceOrigin = { version: 1, kind: 'task',
          conversationId: f.f.conversation.conversation_id, assistantId: 'unproved-caller-assistant',
          workspaceId: f.f.requirement.workspaceId || null, taskId: f.f.task.id,
          requirementId: f.f.requirement.id, episodeIds: [f.f.episode.id] };
        expect((await import('../../../../src/main/features/recall/learning-source-origin'))
          .normalizeLearningSourceOrigin(input.kstarProvenance!.sourceOrigin)).toEqual(input.kstarProvenance!.sourceOrigin);
      }
      const candidates = await import('../../../../src/main/features/recall/candidate-service');
      const store = await import('../../../../src/main/features/recall/store');
      const ontologyMd = await import('../../../../src/main/features/cognition/ontology-md/store');
      const snapshotOntology = () => ontologyMd.listOntologiesMd(UID, { includeArchived: true }).map((item) => ({
        id: item.id,
        version: item.version,
        raw: ontologyMd.readOntologyMd(UID, item.id)?.raw ?? null,
      }));
      const beforeOntology = snapshotOntology();
      expect(await candidates.listRecallCandidates(UID)).toEqual([]);
      let saved: unknown, error: unknown;
      try { saved = await candidates.saveRecallCandidate(UID, input); } catch (caught) { error = caught; }
      const afterCandidates = await candidates.listRecallCandidates(UID);
      const afterReceipt = await store.readRecallJsonRecord(UID, 'capture-candidate-receipts',
        candidates.candidateIdForCaptureKey(input.captureKey!));
      const afterCard = await f.cards.readEvolutionCard(UID, f.fresh.id);
      const diagnostic = JSON.stringify({ mode, error: error instanceof Error ? error.message : error,
        saveReturned: saved !== undefined, candidateIds: afterCandidates.map(row => row.id),
        receiptPresent: afterReceipt !== undefined, actualAttempt: input.kstarProvenance!.attempt,
        cardBefore: f.fresh, cardAfter: afterCard });
      expect(error, diagnostic).toBeInstanceOf(Error);
      expect((error as Error).message, diagnostic).toMatch(/automatic.*source|source.*origin|source.*contract|source.*unverifiable/i);
      expect(afterCandidates, diagnostic).toEqual([]);
      expect(afterReceipt, diagnostic).toBeUndefined();
      expect(afterCard, 'final save must not alter the original attempt/card').toEqual(f.fresh);
      expect(snapshotOntology()).toEqual(beforeOntology);
      expect(state.forbidden).toEqual([]);
    });
});
