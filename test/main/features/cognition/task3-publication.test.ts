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
async function draft(options: { workspaceId?: string; projectId?: string } = {}) {
  const f = await seedKstarFormation(options);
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
  const host = { cid: f.conversation.conversation_id, turnId: 'turn-direct', sourceMessageId: 'msg-evolution', sourceMessageFromUser: true,
    taskText: 'Deliver a report including a verification section.' };
  const input = { target: 'skill' as const, cognition: { title: 'Report method', statement: 'Check claims and include verification before delivering reports.',
    value: 'Avoid omissions in future reports.', contentCategory: 'method' as const, scope: 'general' }, reason: 'Explicit user instruction' };
  return { create: () => createCognition(UID, host, input) };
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
  { kstarProvenance: undefined }])('refuses invalid candidate %j before package writes', async patch => {
  const f = await draft(); const store = await import('../../../../src/main/features/recall/store');
  await store.updateRecallJsonRecord(UID, 'candidates', f.c.id, c => ({ ...c!, ...patch }));
  await expect(f.publish()).rejects.toThrow(); expect(fs.existsSync(f.skillFile)).toBe(false);
});
it('preserves genuine source scope and refuses publication', async () => {
  const f = await draft({ projectId: 'source-project' }); await expect(f.publish()).rejects.toThrow(/scope/i);
  expect((await f.service.readRecallCandidate(UID, f.c.id)).scopePolicy).toEqual({ projectIds: ['source-project'] }); expect(fs.existsSync(f.skillFile)).toBe(false);
});
it.each(['revoke', 'pause', 'source', 'candidate'] as const)('refuses %s during awaited scan', async change => {
  const f = await draft(); scan.hook = async () => {
    if (change === 'revoke') {
      const settings = await import('../../../../src/main/features/recall/capture-settings');
      const file = (await import('../../../../src/main/features/recall/paths')).recallJsonRecordPath(UID, 'capture-settings', 'settings');
      // Separate-process durable change: in-process revoke must wait for the held grant owner.
      const before = await settings.readRecallCaptureSettings(UID); fs.writeFileSync(file, JSON.stringify({ ...before, kstarDraftsEnabled: false }));
    } else if (change === 'pause') {
      const control = await import('../../../../src/main/features/recall/source-control');
      await control.pauseCognitionSource(UID, f.source);
    } else if (change === 'source') { const rows = fs.readFileSync(f.layout.messageFile, 'utf8'); fs.writeFileSync(f.layout.messageFile, rows.replace('Deliver a report', 'Changed source')); }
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
it('requires independent high-risk acknowledgement but accepts a current user confirmation with it', async () => {
  const f = await draft(); const store = await import('../../../../src/main/features/recall/store');
  await store.updateRecallJsonRecord(UID, 'candidates', f.c.id, c => ({ ...c!, risk: 'high' }));
  const candidate = await f.service.readRecallCandidate(UID, f.c.id);
  await expect(f.writer.writeSkillFromCandidate(UID, candidate, { actor: 'user' })).rejects.toThrow(/risk/);
  const result = await f.writer.writeSkillFromCandidate(UID, candidate, { actor: 'user', riskAcknowledged: true });
  expect(result.candidate.status).toBe('confirmed');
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
it('refuses to certify changed authored bytes during post-swap admission and preserves recovery artifacts', async () => {
  const f = await draft(); scan.hook = async () => { scan.hook = async () => fs.writeFileSync(f.skillFile, 'User edit during admission\n'); };
  await expect(f.publish()).rejects.toThrow(/changed|edited/);
  expect((await f.service.readRecallCandidate(UID, f.c.id)).status).not.toBe('confirmed');
  expect(fs.readFileSync(f.skillFile, 'utf8')).toBe('User edit during admission\n');
  const mutation = await import('../../../../src/main/features/skills/version-mutation-service');
  expect(fs.existsSync(mutation.skillMutationJournalFile(UID, f.writer.skillIdForCandidate(f.c)))).toBe(true);
  await expect(f.publish()).rejects.toThrow(/edited/); expect(fs.readFileSync(f.skillFile, 'utf8')).toBe('User edit during admission\n');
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

it.each(['pause', 'unknown', 'blocked', 'exception'] as const)('SPEC S1 preserves exact live edit when post-swap admission %s bypasses late body validation', async failure => {
  const f = await draft(); const edited = 'User edit while admission is awaited\n';
  scan.hook = async () => { scan.hook = async () => {
    fs.writeFileSync(f.skillFile, edited);
    if (failure === 'pause') await (await import('../../../../src/main/features/recall/source-control')).pauseCognitionSource(UID, f.source);
    if (failure === 'exception') throw new Error('admission scan exception');
    if (failure === 'unknown' || failure === 'blocked') return failure;
  }; };
  await expect(f.publish()).rejects.toThrow();
  expect(fs.readFileSync(f.skillFile, 'utf8')).toBe(edited);
  expect((await f.service.readRecallCandidate(UID, f.c.id)).status).not.toBe('confirmed');
  const versions = await import('../../../../src/main/features/skills/version-store');
  expect(await versions.listSkillVersions(UID, f.writer.skillIdForCandidate(f.c))).toHaveLength(0);
  const mutation = await import('../../../../src/main/features/skills/version-mutation-service');
  const journal = mutation.skillMutationJournalFile(UID, f.writer.skillIdForCandidate(f.c));
  const journalBytes = fs.readFileSync(journal);
  await expect(mutation.recoverSkillVersionMutations(UID, f.writer.skillIdForCandidate(f.c))).rejects.toThrow();
  expect(fs.readFileSync(journal)).toEqual(journalBytes); expect(fs.readFileSync(f.skillFile, 'utf8')).toBe(edited);
});
