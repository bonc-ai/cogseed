import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { seedKstarFormation, UID } from '../../../helpers/kstar-formation-fixture';

const scan = vi.hoisted(() => ({ hook: undefined as undefined | (() => Promise<void | 'unknown' | 'blocked'>) }));
vi.mock('../../../../src/main/features/security/sentry-adapter', () => ({
  scanSkillDir: vi.fn(async () => { const hook = scan.hook; scan.hook = undefined; const outcome = await hook?.(); return { outcome: outcome || 'pass' }; }),
  scanVerdictBlocksInstall: (outcome: string) => !['pass', 'restricted'].includes(outcome),
}));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
let root: string, previous: string | undefined;
beforeEach(() => { vi.resetModules(); scan.hook = undefined; previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'task3-publication-')); process.env.COGSEED_WORKSPACE_ROOT = root; });
afterEach(() => { vi.restoreAllMocks(); if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true }); });
async function kstarDraft(options: { workspaceId?: string; projectId?: string } = {}) {
  const f = await seedKstarFormation({ ...options, formalGroupSource: true });
  (await import('../../../../src/main/features/users')).activateUser(UID);
  const provenance = await import('../../../../src/main/features/recall/kstar-formation-provenance');
  const captured = await provenance.captureKstarFormationSource(UID, { cardId: f.card.id, episodeId: f.episode.id, reviewId: f.review.id,
    target: 'skill', expectedAttempt: 1, expectedFingerprint: f.card.fingerprint });
  const service = await import('../../../../src/main/features/recall/candidate-service');
  const c = await service.saveRecallCandidate(UID, { rawStatement: true, proposalTarget: 'skill', judgment: 'Before delivering a report, check every claim and include verification.',
    value: 'Avoid omissions in later reports.', summary: 'Report verification method', contentCategory: 'method', suggestedType: 'skill_method',
    suggestedScope: 'general', suggestedAction: 'create', risk: 'low', sourceRefs: captured.sourceRefs, evidenceRefs: captured.sourceRefs,
    kstarProvenance: captured.provenance, captureKey: provenance.kstarFormationCaptureKey(captured.provenance),
    scopePolicy: captured.scopePolicy, ...(captured.workspaceId ? { spaceId: captured.workspaceId } : {}) });
  const writer = await import('../../../../src/main/features/cognition/skill-formation');
  return { ...f, c, service, writer, publish: (opts: any = { actor: 'user' }) => writer.writeSkillFromCandidate(UID, c, opts),
    skillFile: path.join(root, UID, 'cloud', 'skills', writer.skillIdForCandidate(c), 'SKILL.md') };
}
async function direct() {
  const f = await seedKstarFormation(); (await import('../../../../src/main/features/users')).activateUser(UID); // Only persisted temp conversation is used by direct creation.
  const { createCognition } = await import('../../../../src/main/features/cognition/create-service');
  const message = { id: 'msg-create', ts: new Date().toISOString(), from: 'user', to: ['commander'],
    text: 'Create a skill for reports. Check claims and include verification before delivering reports.' };
  await (await import('../../../../src/main/storage')).appendJsonlAtomic(f.layout.messageFile, message);
  const host = { cid: f.conversation.conversation_id, turnId: 'turn-direct', sourceMessageId: message.id,
    sourceMessageFromUser: true, taskText: message.text };
  const { cognitionMessageSourceRef } = await import('../../../../src/main/features/recall/source-locator');
  const input = { target: 'skill' as const, cognition: { title: 'Report method', statement: 'Check claims and include verification before delivering reports.',
    value: 'Avoid omissions in future reports.', contentCategory: 'method' as const, scope: 'general' }, reason: 'Explicit user instruction' };
  return { ...f, source: cognitionMessageSourceRef(host.cid, message), create: () => createCognition(UID, host, input) };
}

// Interrupt the real direct-create path after durable user approval, before the
// first package write. All retries below run the original writer and validators.
async function draft() {
  const f = await direct();
  const writer = await import('../../../../src/main/features/cognition/skill-formation');
  const stop = vi.spyOn(writer, 'writeSkillFromCandidate').mockRejectedValueOnce(new Error('before package write'));
  await expect(f.create()).rejects.toThrow('before package write');
  const id = stop.mock.calls[0][1].id;
  stop.mockRestore();
  const service = await import('../../../../src/main/features/recall/candidate-service');
  const c = await service.readRecallCandidate(UID, id);
  expect(c).toMatchObject({ status: 'pending_review', origin: 'human_instruction' });
  return { ...f, c, service, writer, publish: (opts: any = { actor: 'user' }) => writer.writeSkillFromCandidate(UID, c, opts),
    skillFile: path.join(root, UID, 'cloud', 'skills', writer.skillIdForCandidate(c), 'SKILL.md') };
}
it('direct creation terminalizes candidate with decision, target, receipt and actual version without another confirmation', async () => {
  const f = await direct(), result = await f.create();
  const service = await import('../../../../src/main/features/recall/candidate-service');
  const c = await service.readRecallCandidate(UID, result.candidateId!);
  expect(c).toMatchObject({ status: 'confirmed', promotedAssetId: result.skillId, reviewDecisionId: result.decisionId });
  expect(result.decisionId).toBeTruthy(); expect(result.receiptId).toBeTruthy();
  const versions = await import('../../../../src/main/features/skills/version-store');
  expect((await versions.listSkillVersions(UID, result.skillId!))[0].version).toBe(result.version);
  const file = path.join(root, UID, 'cloud', 'skills', result.skillId!, 'SKILL.md'); fs.writeFileSync(file, 'User edited bytes\n');
  expect(await f.create()).toMatchObject({ skillId: result.skillId, version: result.version, receiptId: result.receiptId });
  expect(fs.readFileSync(file, 'utf8')).toBe('User edited bytes\n');
});
it('concurrent same confirmation commits once and replay ignores later candidate/body edits', async () => {
  const f = await draft(); const [a, b] = await Promise.all([f.publish(), f.publish()]);
  expect(a.skillId).toBe(b.skillId);
  fs.writeFileSync(f.skillFile, 'Later user edit\n');
  const store = await import('../../../../src/main/features/recall/store');
  await store.updateRecallJsonRecord(UID, 'candidates', f.c.id, c => ({ ...c!, judgment: 'Candidate edited after confirmation' }));
  const replay = await f.publish(); expect(replay.version).toBe(a.version);
  expect(fs.readFileSync(f.skillFile, 'utf8')).toBe('Later user edit\n');
  const versions = await import('../../../../src/main/features/skills/version-store'); expect(await versions.listSkillVersions(UID, a.skillId)).toHaveLength(1);
});
it.each(['reference', 'decision', 'candidate'] as const)('recovers committed write after %s failure without clobbering a later edit', async phase => {
  const f = await draft();
  if (phase === 'reference') { const mod = await import('../../../../src/main/features/cognition/skill-home'); vi.spyOn(mod, 'upsertSkillReference').mockRejectedValueOnce(new Error('injected reference')); }
  if (phase === 'decision') { const mod = await import('../../../../src/main/features/cognition/review-decision'); vi.spyOn(mod, 'recordReviewDecisionOutcome').mockRejectedValueOnce(new Error('injected decision')); }
  if (phase === 'candidate') { const mod = await import('../../../../src/main/features/recall/store'); const real = mod.updateRecallJsonRecord;
    let failed = false; vi.spyOn(mod, 'updateRecallJsonRecord').mockImplementation(async (...args) => { if (!failed && args[1] === 'candidates') { failed = true; throw new Error('injected candidate'); } return real(...args); }); }
  await expect(f.publish()).rejects.toThrow('injected');
  expect(fs.existsSync(f.skillFile)).toBe(true); fs.writeFileSync(f.skillFile, 'Edit after response loss\n');
  const result = await f.publish(); expect(result.version).toBeTruthy(); expect(fs.readFileSync(f.skillFile, 'utf8')).toBe('Edit after response loss\n');
  expect(await f.service.readRecallCandidate(UID, f.c.id)).toMatchObject({ status: 'confirmed', promotedAssetId: result.skillId });
});
it.each([undefined, 'system', 'ai'])('refuses actor %s before package writes', async actor => {
  const f = await draft(); await expect(f.publish({ actor })).rejects.toThrow(); expect(fs.existsSync(f.skillFile)).toBe(false);
});
it.each([{ status: 'rejected' }, { status: 'expired' }, { status: 'failed' }, { status: 'deferred' }, { expiresAt: '2020-01-01T00:00:00.000Z' },
  { risk: 'high' }, { spaceId: 'foreign-space' }, { scopePolicy: { projectIds: ['foreign-project'] } }, { scopePolicy: { workspaceIds: ['foreign-workspace'] } },
  { humanInstructionProvenance: undefined }])('refuses invalid candidate %j before package writes', async patch => {
  const f = await draft(); const store = await import('../../../../src/main/features/recall/store');
  await store.updateRecallJsonRecord(UID, 'candidates', f.c.id, c => ({ ...c!, ...patch }));
  await expect(f.publish()).rejects.toThrow(); expect(fs.existsSync(f.skillFile)).toBe(false);
});
it('preserves genuine source scope and refuses publication', async () => {
  const f = await kstarDraft({ projectId: 'source-project' }); await expect(f.publish()).rejects.toThrow(/scope/i);
  expect((await f.service.readRecallCandidate(UID, f.c.id)).scopePolicy).toEqual({ projectIds: ['source-project'], agentIds: ['assistant-evolution'] }); expect(fs.existsSync(f.skillFile)).toBe(false);
});
it('rejects a revoked KSTAR grant at publication even with a saved candidate', async () => {
  const f = await kstarDraft();
  const proof = await import('../../../../src/main/features/recall/kstar-formation-provenance');
  await expect(proof.verifyKstarFormationCandidate(UID, f.c, { publication: true })).resolves.toEqual(f.c.kstarProvenance);
  const settings = await import('../../../../src/main/features/recall/capture-settings');
  await settings.updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false });
  await expect(proof.verifyKstarFormationCandidate(UID, f.c, { publication: true })).rejects.toThrow(/grant/);
  expect(fs.existsSync(f.skillFile)).toBe(false);
});
it.each(['pause', 'source', 'candidate'] as const)('refuses %s during awaited scan', async change => {
  const f = await draft(); scan.hook = async () => {
    if (change === 'pause') {
      const control = await import('../../../../src/main/features/recall/source-control');
      await control.pauseCognitionSource(UID, f.source);
    } else if (change === 'source') { const rows = fs.readFileSync(f.layout.messageFile, 'utf8'); fs.writeFileSync(f.layout.messageFile, rows.replace('Create a skill', 'Changed source')); }
    else { const store = await import('../../../../src/main/features/recall/store'); await store.updateRecallJsonRecord(UID, 'candidates', f.c.id, c => ({ ...c!, judgment: 'Changed during scan' })); }
  };
  await expect(f.publish()).rejects.toThrow(); expect(fs.existsSync(f.skillFile)).toBe(false);
});
it('keeps explicit owning user through scan despite active user switch', async () => {
  const f = await draft(); scan.hook = async () => { (await import('../../../../src/main/features/users')).activateUser('other-user'); };
  const result = await f.publish(); expect(fs.existsSync(f.skillFile)).toBe(true);
  expect(fs.existsSync(path.join(root, 'other-user', 'cloud', 'skills', result.skillId))).toBe(false);
});
it('does not certify confirmed metadata when the committed tree is missing', async () => {
  const f = await draft(); await f.publish(); fs.rmSync(path.dirname(f.skillFile), { recursive: true });
  await expect(f.publish()).rejects.toThrow(); expect(fs.existsSync(f.skillFile)).toBe(false);
});

it('resumes the actual chosen target and version 2 after committed append response loss', async () => {
  const f = await draft(); const versions = await import('../../../../src/main/features/skills/version-store');
  const target = 'chosen-formation-target';
  await versions.appendFullSkillVersion(UID, target, { operation: 'manual_edit', files: [{ path: 'SKILL.md', content: 'Prior historical version' }],
    source: { kind: 'manual_edit' }, security: { outcome: 'pass', findingCount: 0 } });
  const real = versions.appendFullSkillVersion; let lost = false;
  vi.spyOn(versions, 'appendFullSkillVersion').mockImplementation(async (...args) => {
    const result = await real(...args); if (!lost) { lost = true; throw new Error('committed append response lost'); } return result;
  });
  await expect(f.publish({ actor: 'user', skillId: target })).rejects.toThrow('response lost');
  const file = path.join(root, UID, 'cloud', 'skills', target, 'SKILL.md'); fs.writeFileSync(file, 'Edit after committed append\n');
  const recovered = await f.publish(); expect(recovered).toMatchObject({ skillId: target, version: '2' });
  expect(fs.readFileSync(file, 'utf8')).toBe('Edit after committed append\n');
  expect(await versions.listSkillVersions(UID, target)).toHaveLength(2);
  expect((await f.service.promoteRecallCandidate(UID, f.c.id, { actor: 'user' })).receipt).toMatchObject({ assetId: target, version: '2' });
});
it('refuses migrated promotion with no actor and with a source paused before confirmation', async () => {
  const f = await draft(); const kernel = await import('../../../../src/main/features/cognition_kernel/store');
  await kernel.editCognitionDocument(UID, doc => { doc.compatibility!.twoHomes = { version: 1, at: new Date().toISOString(), migratedAssetIds: [] }; });
  await expect(f.service.promoteRecallCandidate(UID, f.c.id)).rejects.toThrow(/confirmation/);
  const source = await import('../../../../src/main/features/recall/source-control'); await source.pauseCognitionSource(UID, f.source);
  await expect(f.service.promoteRecallCandidate(UID, f.c.id, { actor: 'user' })).rejects.toThrow();
  expect(fs.existsSync(f.skillFile)).toBe(false);
});
it('refuses a risk change after user approval even with acknowledgement and accepts the reviewed contract', async () => {
  const f = await draft(); const store = await import('../../../../src/main/features/recall/store');
  await store.updateRecallJsonRecord(UID, 'candidates', f.c.id, c => ({ ...c!, risk: 'high' }));
  const candidate = await f.service.readRecallCandidate(UID, f.c.id);
  const { t } = await import('../../../../src/main/i18n');
  for (const riskAcknowledged of [false, true]) {
    await expect(f.writer.writeSkillFromCandidate(UID, candidate, { actor: 'user', riskAcknowledged }))
      .rejects.toThrow(t('cognition.create.invalid_decision'));
    expect(fs.existsSync(f.skillFile)).toBe(false);
  }
  await store.updateRecallJsonRecord(UID, 'candidates', f.c.id, c => ({ ...c!, risk: f.c.risk }));
  expect((await f.publish()).candidate.status).toBe('confirmed');
  expect(fs.existsSync(f.skillFile)).toBe(true);
});
it('requires independent high-risk acknowledgement and still enforces source scope afterwards', async () => {
  const f = await kstarDraft();
  const candidate = { ...f.c, risk: 'high' as const };
  await expect(f.service.assertSkillCandidatePublication(UID, candidate, { actor: 'user' })).rejects.toThrow(/risk/);
  await expect(f.service.assertSkillCandidatePublication(UID, candidate, { actor: 'user', riskAcknowledged: true })).rejects.toThrow(/scope/);
  expect(fs.existsSync(f.skillFile)).toBe(false);
});
it('refuses a recreated live baseline during scan without deleting external bytes', async () => {
  const f = await draft(); scan.hook = async () => { fs.mkdirSync(path.dirname(f.skillFile), { recursive: true }); fs.writeFileSync(f.skillFile, 'External new skill\n'); };
  await expect(f.publish()).rejects.toThrow(/changed/); expect(fs.readFileSync(f.skillFile, 'utf8')).toBe('External new skill\n');
  expect((await f.service.readRecallCandidate(UID, f.c.id)).status).not.toBe('confirmed');
});
it('does not use a confirmed candidate to certify a rolled-back version record', async () => {
  const f = await draft(); const result = await f.publish(); const versions = await import('../../../../src/main/features/skills/version-store');
  await versions.writeSkillVersionEnvelope(UID, result.skillId, { schemaVersion: 2, skillId: result.skillId, records: [] });
  fs.writeFileSync(f.skillFile, 'Rolled back bytes\n');
  await expect(f.publish()).rejects.toThrow(/unavailable/); expect(fs.readFileSync(f.skillFile, 'utf8')).toBe('Rolled back bytes\n');
});
it('recovers SKILL through the existing candidate recovery entry without minting a new user actor', async () => {
  const f = await draft(); const home = await import('../../../../src/main/features/cognition/skill-home');
  vi.spyOn(home, 'upsertSkillReference').mockRejectedValueOnce(new Error('response lost before reference'));
  await expect(f.publish()).rejects.toThrow('response lost'); fs.writeFileSync(f.skillFile, 'Edit before generic recovery\n');
  const recovered = await f.service.recoverRecallCandidatePromotion(UID, f.c.id);
  expect(recovered?.candidate).toMatchObject({ status: 'confirmed', promotedAssetId: f.writer.skillIdForCandidate(f.c) });
  expect(recovered?.receipt.version).toBe('1'); expect(fs.readFileSync(f.skillFile, 'utf8')).toBe('Edit before generic recovery\n');
});
interface PostSwapObservation {
  userId: string; skillId: string; finalDir?: string; journalPhase?: string;
  body: string; receiptProduced?: boolean;
}
async function postSwapFixture(f: Awaited<ReturnType<typeof draft>>) {
  const mutation = await import('../../../../src/main/features/skills/version-mutation-service');
  const skillId = f.writer.skillIdForCandidate(f.c);
  const journalFile = mutation.skillMutationJournalFile(UID, skillId);
  const observations: PostSwapObservation[] = [];
  const observe = (userId: string, observedId: string, finalDir?: string, receiptProduced?: boolean) => {
    const journal = fs.existsSync(journalFile) ? JSON.parse(fs.readFileSync(journalFile, 'utf8')) : undefined;
    observations.push({ userId, skillId: observedId, finalDir, journalPhase: journal?.phase,
      body: fs.readFileSync(f.skillFile, 'utf8'), ...(receiptProduced !== undefined ? { receiptProduced } : {}) });
  };
  return { mutation, skillId, journalFile, observations, observe,
    assertHit(receiptProduced?: boolean) {
      expect(observations, 'fault must reach the actual target once after canonical swap').toHaveLength(1);
      expect(observations[0]).toMatchObject({ userId: UID, skillId, finalDir: path.dirname(f.skillFile),
        journalPhase: 'swapped', body: expect.stringContaining(f.c.judgment),
        ...(receiptProduced !== undefined ? { receiptProduced } : {}) });
    },
  };
}
async function injectAfterSwap(f: Awaited<ReturnType<typeof draft>>, boundary: Awaited<ReturnType<typeof postSwapFixture>>,
  inject: () => Promise<void>) {
  const real = boundary.mutation.applySkillTreeVersion;
  return vi.spyOn(boundary.mutation, 'applySkillTreeVersion').mockImplementation(input => real({ ...input,
    beforeMutation: async phase => {
      if (phase === 'after_swap' && input.userId === UID && input.skillId === boundary.skillId) {
        boundary.observe(input.userId, input.skillId, path.dirname(f.skillFile));
        await inject();
      }
      await input.beforeMutation?.(phase);
    },
  }));
}
it('refuses to certify changed authored bytes during post-swap admission and preserves recovery artifacts', async () => {
  const f = await draft(); const boundary = await postSwapFixture(f);
  const edited = 'User edit during admission\n';
  const injection = await injectAfterSwap(f, boundary, async () => { fs.writeFileSync(f.skillFile, edited); });
  const outcome = await f.publish().then(value => ({ kind: 'published' as const, value }), error => ({ kind: 'rejected' as const, error }));
  boundary.assertHit(); // Never count an unrelated setup rejection as fault evidence.
  injection.mockRestore();
  expect(outcome.kind).toBe('rejected');
  if (outcome.kind !== 'rejected') throw new Error('changed post-swap authored bytes were certified');
  expect(outcome.error).toMatchObject({ message: 'skill authored content changed during admission; recovery artifacts preserved' });
  expect((await f.service.readRecallCandidate(UID, f.c.id)).status).not.toBe('confirmed');
  expect(fs.readFileSync(f.skillFile, 'utf8')).toBe(edited);
  expect(fs.existsSync(boundary.journalFile)).toBe(true);
  await expect(f.publish()).rejects.toThrow(/edited/);
  expect(fs.readFileSync(f.skillFile, 'utf8')).toBe(edited);
});
it('refuses terminal recovery before writing a missing reference after a partial commit', async () => {
  const f = await draft(); const home = await import('../../../../src/main/features/cognition/skill-home');
  vi.spyOn(home, 'upsertSkillReference').mockRejectedValueOnce(new Error('reference interrupted'));
  await expect(f.publish()).rejects.toThrow('reference interrupted');
  const store = await import('../../../../src/main/features/recall/store');
  await store.updateRecallJsonRecord(UID, 'candidates', f.c.id, c => ({ ...c!, status: 'rejected' }));
  const body = fs.readFileSync(f.skillFile, 'utf8');
  await expect(f.publish()).rejects.toThrow(/terminal/);
  const kernel = await import('../../../../src/main/features/cognition_kernel/store');
  expect(kernel.loadCognitionStoreSync(UID).ontology?.records[home.skillReferenceId(f.writer.skillIdForCandidate(f.c))]).toBeUndefined();
  expect(fs.readFileSync(f.skillFile, 'utf8')).toBe(body);
});

it.each(['source-pause', 'receipt-missing', 'receipt-exception', 'after-swap-exception'] as const)(
  'SPEC S1 preserves exact live edit when post-swap %s bypasses late body validation', async failure => {
  const f = await draft(); const boundary = await postSwapFixture(f);
  const edited = 'User edit while commit admission is checked\n';
  let paused = false;
  let injectedFailure: string | undefined;
  let restore: () => void;
  if (failure === 'source-pause' || failure === 'after-swap-exception') {
    const injection = await injectAfterSwap(f, boundary, async () => {
      fs.writeFileSync(f.skillFile, edited);
      if (failure === 'source-pause') {
        const control = await (await import('../../../../src/main/features/recall/source-control')).pauseCognitionSource(UID, f.source);
        paused = control.availability === 'paused';
        injectedFailure = 'source-pause';
      } else {
        injectedFailure = 'after-swap-exception';
        throw new Error('injected final source admission exception');
      }
    });
    restore = () => injection.mockRestore();
  } else {
    const admission = await import('../../../../src/main/features/security/custom-skill-admission');
    const real = admission.writeAdmissionReceipt;
    const injection = vi.spyOn(admission, 'writeAdmissionReceipt').mockImplementation((...args) => {
      const receipt = real(...args);
      if (args[0] !== UID || args[1] !== boundary.skillId || args[3] !== path.dirname(f.skillFile)) return receipt;
      boundary.observe(args[0], args[1], args[3], Boolean(receipt));
      fs.writeFileSync(f.skillFile, edited);
      injectedFailure = failure;
      if (failure === 'receipt-exception') throw new Error('injected final receipt exception');
      return null;
    });
    restore = () => injection.mockRestore();
  }
  const outcome = await f.publish().then(value => ({ kind: 'published' as const, value }), error => ({ kind: 'rejected' as const, error }));
  // These assertions precede ALL business assertions and establish the real
  // final-directory/phase/body checkpoint. No second scanner call is assumed.
  boundary.assertHit(failure.startsWith('receipt-') ? true : undefined);
  expect(injectedFailure).toBe(failure);
  if (failure === 'source-pause') expect(paused).toBe(true);
  restore();
  expect(outcome.kind).toBe('rejected');
  if (outcome.kind !== 'rejected') throw new Error('post-swap owner failure was silently certified');
  expect(outcome.error).toMatchObject({ message: 'skill edited or ownership unknown; recovery artifacts preserved' });
  expect(fs.readFileSync(f.skillFile, 'utf8')).toBe(edited);
  expect((await f.service.readRecallCandidate(UID, f.c.id)).status).not.toBe('confirmed');
  const versions = await import('../../../../src/main/features/skills/version-store');
  expect(await versions.listSkillVersions(UID, boundary.skillId)).toHaveLength(0);
  const journalBytes = fs.readFileSync(boundary.journalFile);
  await expect(boundary.mutation.recoverSkillVersionMutations(UID, boundary.skillId)).rejects.toThrow(/edited/);
  expect(fs.readFileSync(boundary.journalFile)).toEqual(journalBytes);
  expect(fs.readFileSync(f.skillFile, 'utf8')).toBe(edited);
});

// The legacy single-file writer must never widen a task-owned source.
async function expectContainmentRefusal(f: Awaited<ReturnType<typeof draft>> | Awaited<ReturnType<typeof kstarDraft>>,
  next: typeof f.c) {
  const store = await import('../../../../src/main/features/recall/store');
  await store.updateRecallJsonRecord(UID, 'candidates', f.c.id, current => ({ ...current!, ...next }));
  const persisted = await f.service.readRecallCandidate(UID, f.c.id);
  // Verify actual formation/source/learning owners separately. A setup failure
  // here is an error, never accepted as the intended scope refusal below.
  const provenance = await import('../../../../src/main/features/recall/kstar-formation-provenance');
  if (persisted.kstarProvenance) await expect(provenance.verifyKstarFormationCandidate(UID, persisted, { publication: true })).resolves.toBeDefined();
  const learning = await import('../../../../src/main/features/recall/task-learning-boundary');
  const sourceGuard = await learning.prepareCandidateLearningGuard(UID, persisted);
  await expect(sourceGuard.assertCurrent()).resolves.toBeUndefined();
  const scanner = await import('../../../../src/main/features/security/sentry-adapter');
  const beforeScans = vi.mocked(scanner.scanSkillDir).mock.calls.length;
  const outcome = await f.writer.writeSkillFromCandidate(UID, persisted, { actor: 'user' })
    .then(value => ({ kind: 'published' as const, value }), error => ({ kind: 'rejected' as const, error }));
  // Successful publication is a semantic RED, not a missing file/fixture error.
  expect(outcome.kind).toBe('rejected');
  if (outcome.kind !== 'rejected') throw new Error('source-bound automatic experience was published globally');
  expect(outcome.error).toMatchObject({ message: 'SKILL scope is not enforced by runtime; publication refused' });
  expect(vi.mocked(scanner.scanSkillDir).mock.calls.length).toBe(beforeScans);
  expect(fs.existsSync(f.skillFile)).toBe(false);
  const versions = await import('../../../../src/main/features/skills/version-store');
  expect(await versions.listSkillVersions(UID, f.writer.skillIdForCandidate(persisted))).toHaveLength(0);
  expect((await f.service.readRecallCandidate(UID, f.c.id)).status).toBe('pending_review');
}

it.each(['kstar', 'manual'] as const)('B containment refuses default-space sourceOrigin null despite %s label and later user confirmation', async origin => {
  const f = await kstarDraft();
  expect(f.c.kstarProvenance?.sourceOrigin).toMatchObject({ assistantId: 'assistant-evolution', workspaceId: null });
  expect(f.c.spaceId).toBeUndefined();
  expect(f.c.scopePolicy?.workspaceIds).toBeUndefined();
  await expectContainmentRefusal(f, { ...f.c, origin });
});

it('B containment refuses an assistant-only scope even if the original source is missing', async () => {
  const f = await kstarDraft();
  const scoped = { ...f.c, kstarProvenance: undefined };
  expect(scoped.scopePolicy).toEqual({ agentIds: ['assistant-evolution'] });
  await expectContainmentRefusal(f, scoped);
});

it('B containment keeps manual labels without real formation proof unable to mint new publication authority', async () => {
  const f = await draft();
  const manual = { ...f.c, origin: 'manual' as const, humanInstructionProvenance: undefined, captureKey: undefined };
  // The old owner still requires genuine formation; the containment must not
  // introduce an origin/manual bypass while preserving original scope behavior.
  await expect(f.service.assertSkillCandidatePublication(UID, manual, { actor: 'user' }))
    .rejects.toMatchObject({ message: 'nightly capture formation evidence is required' });
  expect(fs.existsSync(f.skillFile)).toBe(false);
});

it('B containment preserves a real human_instruction creation and its original general scope', async () => {
  const f = await direct();
  const result = await f.create();
  const service = await import('../../../../src/main/features/recall/candidate-service');
  const saved = await service.readRecallCandidate(UID, result.candidateId!);
  expect(saved).toMatchObject({ origin: 'human_instruction', suggestedScope: 'general', status: 'confirmed',
    humanInstructionProvenance: { pipeline: 'human_instruction', ownerId: UID }, promotedAssetId: result.skillId });
  expect(saved.kstarProvenance).toBeUndefined();
  expect(saved.captureProvenance).toBeUndefined();
  expect(fs.existsSync(path.join(root, UID, 'cloud', 'skills', result.skillId!, 'SKILL.md'))).toBe(true);
});

it('rejects new KSTAR writes with a legacy source lacking a verifiable task owner', async () => {
  const f = await seedKstarFormation();
  (await import('../../../../src/main/features/users')).activateUser(UID);
  const proof = await import('../../../../src/main/features/recall/kstar-formation-provenance');
  const captured = await proof.captureKstarFormationSource(UID, { cardId: f.card.id, episodeId: f.episode.id, reviewId: f.review.id,
    target: 'skill', expectedAttempt: 1, expectedFingerprint: f.card.fingerprint });
  expect(captured.provenance.sourceOrigin).toBeUndefined();
  await expect(proof.verifyKstarFormationCandidate(UID, { proposalTarget: 'skill', suggestedType: 'skill_method',
    kstarProvenance: captured.provenance, captureKey: proof.kstarFormationCaptureKey(captured.provenance),
    judgment: 'Verify the report', sourceRefs: captured.sourceRefs, suggestedScope: 'general' }, { newWrite: true }))
    .rejects.toThrow('task_review_source_origin_unavailable');
});

it('B containment keeps committed recovery metadata-only despite newly scoped candidate metadata', async () => {
  const f = await draft();
  const first = await f.publish();
  const versions = await import('../../../../src/main/features/skills/version-store');
  const beforeVersions = await versions.listSkillVersions(UID, first.skillId);
  const beforeBody = fs.readFileSync(f.skillFile);
  const store = await import('../../../../src/main/features/recall/store');
  await store.updateRecallJsonRecord(UID, 'candidates', f.c.id, current => ({ ...current!,
    scopePolicy: { agentIds: ['source-assistant'] },
  }));
  const updated = await f.service.readRecallCandidate(UID, f.c.id);
  expect(updated.scopePolicy).toEqual({ agentIds: ['source-assistant'] });
  const scanner = await import('../../../../src/main/features/security/sentry-adapter');
  const beforeScans = vi.mocked(scanner.scanSkillDir).mock.calls.length;
  const recovered = await f.writer.writeSkillFromCandidate(UID, updated, { actor: 'user' });
  expect(recovered.revisionId).toBe(first.revisionId);
  expect(recovered.version).toBe(first.version);
  expect(vi.mocked(scanner.scanSkillDir).mock.calls.length).toBe(beforeScans);
  expect(await versions.listSkillVersions(UID, first.skillId)).toEqual(beforeVersions);
  expect(fs.readFileSync(f.skillFile)).toEqual(beforeBody);
});
