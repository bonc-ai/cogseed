/** New automatic writes must not acquire historical scope by omitting origin.
 * Synthetic predecessor capture bytes use the existing fixture helper; save,
 * provenance and receipt owners are real. No model/approval success is mocked.
 * These are final-owner containment contracts, not a user-journey acceptance. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareNightlyCandidateInput } from '../../../helpers/nightly-formation-fixture';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock('../../../../src/main/features/recall/capture-model-routing', () => ({
  runRecallCaptureModel: async () => { throw new Error('Containment fixture forbids model dispatch'); },
}));
const uid = 'new-automatic-source-owner';
let previous: string | undefined, root: string;
beforeEach(async () => {
  vi.resetModules(); previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'new-auto-source-boundary-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  (await import('../../../../src/main/features/users')).activateUser(uid);
});
afterEach(async () => {
  await drainMainRuntimeForTest(uid);
  (await import('../../../../src/main/util/boot_init'))._resetForTests();
  vi.restoreAllMocks();
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('new automatic source containment', () => {
  it.each(['absent', 'caller-shaped'] as const)(
    'holds a new nightly write with %s unproved source origin without candidate or receipt writes', async mode => {
      const input = await prepareNightlyCandidateInput(uid, { rawStatement: true, captureKey: 'new-nightly-source-' + mode,
        judgment: 'Keep the independent subtotal cross-check before delivery.',
        value: 'Verify original total equals allowed subtotal plus excluded subtotal.', summary: 'Independent subtotal check',
        suggestedType: 'rule', suggestedAction: 'create', suggestedScope: 'general', risk: 'low', sourceRefs: [] },
        { legacyNightly: true });
      const proof = input.captureProvenance!;
      const store = await import('../../../../src/main/features/recall/store');
      const capture = await store.readRecallJsonRecord(uid, 'captures', proof.captureId);
      expect(capture).toMatchObject({ ownerId: uid, status: 'extracting', executionPolicy: 'nightly',
        candidateIds: [], messageIds: proof.messageIds, valueJudgment: proof.valueJudgment,
        extractionCompletedAt: proof.extractionCompletedAt });
      expect(proof.pipeline).toBe('nightly_conversation');
      expect(proof.sourceOrigin).toBeUndefined();
      if (mode === 'caller-shaped') {
        // Deliberate adverse payload: syntactically valid identity is not a
        // proved terminal/Run/actor. The original capture has no such binding.
        input.captureProvenance = { ...proof, sourceOrigin: { version: 1, kind: 'conversation_turn',
          conversationId: String(capture!.conversationId), runId: String(capture!.terminalRunId),
          turnId: 'unproved-caller-turn', terminalMessageId: proof.messageIds[0],
          assistantId: 'unproved-caller-assistant', workspaceId: null } };
      }
      const candidates = await import('../../../../src/main/features/recall/candidate-service');
      expect(await candidates.listRecallCandidates(uid)).toEqual([]);
      await expect(candidates.saveRecallCandidate(uid, input)).rejects.toThrow(/automatic.*source|source.*origin|source.*contract|task_scope_source_unverifiable/i);
      expect(await candidates.listRecallCandidates(uid)).toEqual([]);
      expect(await store.readRecallJsonRecord(uid, 'capture-candidate-receipts',
        candidates.candidateIdForCaptureKey(input.captureKey!))).toBeUndefined();
      expect(await store.readRecallJsonRecord(uid, 'captures', proof.captureId)).toEqual(capture);
    });
});
