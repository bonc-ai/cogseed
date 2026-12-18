import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { seedKstarFormation, UID } from '../../../helpers/kstar-formation-fixture';

const scanner = vi.hoisted(() => ({ hook: undefined as undefined | ((dir: string) => Promise<void> | void), calls: 0 }));
vi.mock('../../../../src/main/features/kb_embed', () => ({
  embedQuery: async () => { throw new Error('unexpected embedQuery in publication test'); },
  embedTexts: async () => { throw new Error('unexpected embedTexts in publication test'); },
  closeEmbedder: vi.fn(),
}));
vi.mock('../../../../src/main/features/security/sentry-adapter', () => ({
  scanSkillDir: vi.fn(async (dir: string) => { scanner.calls++; const hook = scanner.hook; scanner.hook = undefined; await hook?.(dir); return { outcome: 'pass' }; }),
  scanVerdictBlocksInstall: (outcome: string) => outcome !== 'pass',
}));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
let root: string, previous: string | undefined;
const skillId = 'actual-target';
const ack = { acknowledgedAt: '2026-11-15T00:00:00.000Z' };
const passedEvalModel = async () => JSON.stringify({ passed: true, reason: 'deterministic publication fixture' });
beforeEach(() => { vi.resetModules(); scanner.hook = undefined; scanner.calls = 0;
  previous = process.env.COGSEED_WORKSPACE_ROOT; root = fs.mkdtempSync(path.join(os.tmpdir(), 'task4a-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
});
afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous; fs.rmSync(root, { recursive: true, force: true }); });
async function fixture(kstar = false) {
  const source = kstar ? await seedKstarFormation({ formalGroupSource: true }) : undefined;
  (await import('../../../../src/main/features/users')).activateUser(UID);
  const dir = path.join(root, UID, 'cloud', 'skills', skillId); fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'evals')); const file = path.join(dir, 'SKILL.md');
  const original = '---\nname: "actual-target"\ndescription: "Verify claims"\n---\n\n# Verification\nOriginal text.\n';
  fs.writeFileSync(file, original); fs.writeFileSync(path.join(dir, 'references', 'notes.md'), '# Notes\n');
  fs.writeFileSync(path.join(dir, 'evals', 'evals.json'), JSON.stringify({ cases: [{ input: 'claim', expect: 'evidence' }] }));
  const service = await import('../../../../src/main/features/skill_evolution/service');
  const versions = await import('../../../../src/main/features/skills/version-store');
  let preparedId: string | undefined;
  if (source) {
    const provenance = await import('../../../../src/main/features/recall/kstar-formation-provenance');
    const captured = await provenance.captureKstarFormationSource(UID, { cardId: source.card.id, episodeId: source.episode.id,
      reviewId: source.review.id, target: 'skill', expectedAttempt: 1, expectedFingerprint: source.card.fingerprint });
    preparedId = (await service.prepareSkillEvolution(UID, skillId, { kind: 'kstar', provenance: captured.provenance })).id;
  }
  const proposal = await service.proposeSkillEvolution(UID, { skillId, preparedId, rationale: 'Require verification',
    patch: { file: 'SKILL.md', find: 'Original text.', replace: 'Original text.\nCheck the evidence.' } });
  expect(proposal.status).toBe('staged');
  const confirm = () => service.confirmSkillEvolution(UID, skillId, proposal.proposalId, { userId: UID }, { rendererAcknowledgement: ack });
  const evalModel = vi.fn(passedEvalModel);
  const promote = (runModel: typeof passedEvalModel = evalModel) => service.promoteConfirmedSkillEvolution(UID, skillId, proposal.proposalId, ack, { scan: async () => ({ blocked: false }), evalModel: runModel });
  const promoteKstar = (runModel: typeof passedEvalModel = evalModel) => service.promoteSkillEvolutionForKstar(UID, skillId, proposal.proposalId, {
    cardId: source!.card.id, reviewIds: [source!.review.id], acknowledgement: ack }, { scan: async () => ({ blocked: false }), evalModel: runModel });
  return { service, versions, dir, file, original, proposal, confirm, promote, source, promoteKstar, evalModel };
}
it('freezes actual initial manifest/revision before patch and refuses stage -> external edit -> manual promotion', async () => {
  const f = await fixture();
  const p = f.service.readSkillEvolutionProposal(UID, skillId, f.proposal.proposalId)!;
  const baseline = (await f.versions.listSkillVersions(UID, skillId)).find(row => row.revisionId === p.baseRevisionId)!;
  expect(baseline.files!.find(file => file.path === 'SKILL.md')!.content).toBe(f.original);
  expect(baseline.manifestHash).toBe(p.baseManifestHash);
  await f.confirm();
  fs.writeFileSync(f.file, f.original + 'Later user edit.\n');
  expect(await f.promote()).toMatchObject({ promoted: false });
  expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original + 'Later user edit.\n');
});
it('manual final owner rereads confirmed proposal after awaited scan', async () => {
  const f = await fixture(); await f.confirm();
  scanner.hook = () => { const p = path.join(f.proposal.stagedDir!, '..', 'proposal.json');
    const row = JSON.parse(fs.readFileSync(p, 'utf8')); fs.writeFileSync(p, JSON.stringify({ ...row, status: 'rejected' })); };
  expect(await f.promote()).toMatchObject({ promoted: false }); expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original);
});
it('KSTAR origin alone cannot publish an unconfirmed staged proposal', async () => {
  const f = await fixture();
  expect(await f.service.promoteSkillEvolutionForKstar(UID, skillId, f.proposal.proposalId, { cardId: 'kev-test', reviewIds: ['ksr-test'] }, { evalModel: passedEvalModel }))
    .toMatchObject({ promoted: false }); expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original);
});

it.each(['manual', 'kstar'] as const)('%s final owner refuses a live edit during its own scan', async mode => {
  const f = await fixture(mode === 'kstar'); await f.confirm(); scanner.hook = () => { fs.writeFileSync(f.file, f.original + 'Concurrent edit.\n'); };
  const result = await (mode === 'kstar' ? f.promoteKstar() : f.promote());
  expect(result).toMatchObject({ promoted: false }); expect(result.reason).toMatch(/changed|edited/);
  expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original + 'Concurrent edit.\n');
});
it.each(['revoke', 'pause', 'source', 'ownership'] as const)('KSTAR final owner refuses %s during scan without touching initial bytes', async change => {
  const f = await fixture(true); await f.confirm(); scanner.hook = async () => {
    if (change === 'revoke') {
      const settings = await import('../../../../src/main/features/recall/capture-settings');
      const file = (await import('../../../../src/main/features/recall/paths')).recallJsonRecordPath(UID, 'capture-settings', 'settings');
      fs.writeFileSync(file, JSON.stringify({ ...await settings.readRecallCaptureSettings(UID), kstarDraftsEnabled: false }));
    } else if (change === 'pause') {
      await (await import('../../../../src/main/features/recall/source-control')).pauseCognitionSource(UID, f.source!.source);
    } else if (change === 'source') {
      const file = f.source!.layout.messageFile; fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('Deliver a report', 'Edited request'));
    } else fs.writeFileSync(path.join(f.dir, '_meta.json'), JSON.stringify({ _import: { source: 'third-party' } }));
  };
  expect(await f.promoteKstar()).toMatchObject({ promoted: false }); expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original);
  expect((await f.versions.listSkillVersions(UID, skillId)).filter(row => row.operation === 'evolution')).toHaveLength(0);
});
it('manual and KSTAR retain distinct immutable sources and both commit through the version owner', async () => {
  const f = await fixture(); await f.confirm(); const result = await f.promote(); expect(result.promoted, result.reason).toBe(true);
  const record = (await f.versions.listSkillVersions(UID, skillId))[0];
  expect(record).toMatchObject({ version: result.version, revisionId: result.revisionId, operation: 'evolution',
    source: { kind: 'skill_evolution', evolutionMode: 'human', evolutionPhase: 'promotion' } });
  expect(record.source.cardId).toBeUndefined(); expect(record.source.runId).toMatch(/^ack-/); expect(record.treeOwnershipHash).toMatch(/^[a-f0-9]{64}$/);
});
it('KSTAR confirmed acknowledgement commits the actual version and a later tree edit refuses automatic rollback', async () => {
  const f = await fixture(true); await f.confirm(); const result = await f.promoteKstar(); expect(result.promoted, result.reason).toBe(true);
  expect((await f.versions.listSkillVersions(UID, skillId))[0].source).toMatchObject({ cardId: f.source!.card.id, evolutionMode: 'kstar' });
  fs.writeFileSync(f.file, f.original + 'Later edit after promotion.\n');
  const rollback = await f.service.rollbackSkillEvolutionForKstar(UID, skillId, f.proposal.proposalId, 'regression');
  expect(rollback.rolledBack).toBe(false); expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original + 'Later edit after promotion.\n');
});
it.each(['append_response', 'proposal_metadata'] as const)('replays actual version 2 after %s loss without scanning or overwriting later edits', async loss => {
  const f = await fixture(); await f.confirm();
  if (loss === 'append_response') {
    const real = f.versions.appendFullSkillVersion; vi.spyOn(f.versions, 'appendFullSkillVersion').mockImplementation(async (...args) => {
      const result = await real(...args); if (args[2].operation === 'evolution') throw new Error('lost append response'); return result;
    });
  } else {
    const bindings = await import('../../../../src/main/features/recall/skill-binding-service');
    vi.spyOn(bindings, 'refreshBindingsForSkill').mockRejectedValueOnce(new Error('lost metadata response'));
  }
  expect(await f.promote()).toMatchObject({ promoted: false });
  const committed = (await f.versions.listSkillVersions(UID, skillId))[0]; expect(committed.version).toBe('2');
  fs.writeFileSync(f.file, f.original + 'Later edited bytes.\n'); const calls = scanner.calls, evalCalls = f.evalModel.mock.calls.length;
  const replay = await f.promote(); expect(replay).toMatchObject({ promoted: true, version: '2', revisionId: committed.revisionId });
  expect(scanner.calls).toBe(calls); expect(f.evalModel).toHaveBeenCalledTimes(evalCalls);
  expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original + 'Later edited bytes.\n');
  expect(await f.versions.listSkillVersions(UID, skillId)).toHaveLength(2);
  const receipt = JSON.parse(fs.readFileSync(path.join(f.proposal.stagedDir!, '..', 'promotion.json'), 'utf8'));
  expect(receipt).toMatchObject({ skillId, revisionId: committed.revisionId, version: '2', manifestHash: committed.manifestHash });
});
it('rollback reconciles a committed response loss, preserves a subsequent edit, and never creates a duplicate version', async () => {
  const f = await fixture(true); await f.confirm(); expect((await f.promoteKstar()).promoted).toBe(true);
  const real = f.versions.appendFullSkillVersion; vi.spyOn(f.versions, 'appendFullSkillVersion').mockImplementation(async (...args) => {
    const result = await real(...args); if (args[2].operation === 'rollback') throw new Error('lost rollback response'); return result;
  });
  expect((await f.service.rollbackSkillEvolutionForKstar(UID, skillId, f.proposal.proposalId, 'regression')).rolledBack).toBe(false);
  expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original);
  const actual = (await f.versions.listSkillVersions(UID, skillId))[0]; expect(actual.operation).toBe('rollback');
  fs.writeFileSync(f.file, f.original + 'Edited after rollback.\n');
  expect(await f.service.rollbackSkillEvolutionForKstar(UID, skillId, f.proposal.proposalId, 'retry')).toMatchObject({ rolledBack: true, version: actual.version });
  expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original + 'Edited after rollback.\n'); expect(await f.versions.listSkillVersions(UID, skillId)).toHaveLength(3);
});
it('unsupported old mutation journal remains blocked with artifacts intact', async () => {
  const f = await fixture(); await f.confirm(); const mutation = await import('../../../../src/main/features/skills/version-mutation-service');
  const file = mutation.skillMutationJournalFile(UID, skillId); fs.mkdirSync(path.dirname(file), { recursive: true });
  const bytes = '{"schemaVersion":1,"phase":"swapped"}'; fs.writeFileSync(file, bytes);
  expect(await f.promote()).toMatchObject({ promoted: false }); expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original);
});

it('freezes a stable KSTAR source/proposal/target before drafting, independent of capture timestamp', async () => {
  const f = await fixture(true);
  const provenance = await import('../../../../src/main/features/recall/kstar-formation-provenance');
  const captured = await provenance.captureKstarFormationSource(UID, { cardId: f.source!.card.id, episodeId: f.source!.episode.id,
    reviewId: f.source!.review.id, target: 'skill', expectedAttempt: 1, expectedFingerprint: f.source!.card.fingerprint });
  const repeated = await f.service.prepareSkillEvolution(UID, skillId, { kind: 'kstar', provenance: { ...captured.provenance, createdAt: '2030-01-01T00:00:00.000Z' } });
  expect(repeated.id).toBe(f.service.readSkillEvolutionProposal(UID, skillId, f.proposal.proposalId)!.preparedId);
  expect(repeated.baseline.files.find(file => file.path === 'SKILL.md')!.content).toBe(f.original);
});
// The authored admission scan now runs outside every owner, before the swap.
// A racing external edit or a racing source revoke therefore refuses the commit
// before any journal/backup exists, and the live bytes stay untouched. Post-swap
// recovery artifacts remain covered by the journal/response-loss cases below.
it('refuses an external live edit racing the authored admission scan and preserves the live bytes', async () => {
  const f = await fixture(true); await f.confirm();
  scanner.hook = () => { fs.writeFileSync(f.file, f.original + 'Edit during admission.\n'); };
  expect(await f.promoteKstar()).toMatchObject({ promoted: false });
  expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original + 'Edit during admission.\n');
  const mutation = await import('../../../../src/main/features/skills/version-mutation-service');
  expect(fs.existsSync(mutation.skillMutationJournalFile(UID, skillId)), 'no swap means no recovery artifacts').toBe(false);
  expect((await f.versions.listSkillVersions(UID, skillId)).length, 'only the frozen baseline version').toBe(1);
  expect(fs.readdirSync(path.join(root, UID, 'cloud', 'skills')).filter(name => name.startsWith('.cogseed-'))).toEqual([]);
});
it('refuses a source revoke landing inside the authored admission scan', async () => {
  const f = await fixture(true); await f.confirm();
  scanner.hook = async () => {
    await (await import('../../../../src/main/features/recall/source-control')).pauseCognitionSource(UID, f.source!.source);
  };
  expect(await f.promoteKstar()).toMatchObject({ promoted: false });
  expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original);
  const mutation = await import('../../../../src/main/features/skills/version-mutation-service');
  expect(fs.existsSync(mutation.skillMutationJournalFile(UID, skillId))).toBe(false);
  expect((await f.versions.listSkillVersions(UID, skillId)).length).toBe(1);
});
it('refuses rollback when a later revision has identical content or ignored metadata was edited', async () => {
  const f = await fixture(true); await f.confirm(); expect((await f.promoteKstar()).promoted).toBe(true);
  fs.writeFileSync(path.join(f.dir, '_meta.json'), JSON.stringify({ userNote: 'keep this' }));
  expect((await f.service.rollbackSkillEvolutionForKstar(UID, skillId, f.proposal.proposalId, 'regression')).rolledBack).toBe(false);
  const current = (await f.versions.listSkillVersions(UID, skillId))[0];
  await f.versions.appendFullSkillVersion(UID, skillId, { operation: 'manual_edit', source: { kind: 'manual_edit' },
    files: current.files!, security: { outcome: 'unknown', findingCount: 0 } });
  expect((await f.service.rollbackSkillEvolutionForKstar(UID, skillId, f.proposal.proposalId, 'regression')).rolledBack).toBe(false);
  expect(fs.readFileSync(f.file, 'utf8')).toContain('Check the evidence.');
});
it('records actual rollback receipt before failed proposal metadata and replays it', async () => {
  const f = await fixture(true); await f.confirm(); expect((await f.promoteKstar()).promoted).toBe(true);
  const bindings = await import('../../../../src/main/features/recall/skill-binding-service');
  vi.spyOn(bindings, 'refreshBindingsForSkill').mockRejectedValueOnce(new Error('binding response lost'));
  expect((await f.service.rollbackSkillEvolutionForKstar(UID, skillId, f.proposal.proposalId, 'regression')).rolledBack).toBe(false);
  const receipt = JSON.parse(fs.readFileSync(path.join(f.proposal.stagedDir!, '..', 'rollback.json'), 'utf8'));
  expect(f.service.readSkillEvolutionProposal(UID, skillId, f.proposal.proposalId)?.status).toBe('promoted');
  expect(await f.service.rollbackSkillEvolutionForKstar(UID, skillId, f.proposal.proposalId, 'retry')).toMatchObject({ rolledBack: true, version: receipt.version });
  expect(await f.versions.listSkillVersions(UID, skillId)).toHaveLength(3);
});

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
function clearFixtureProposal(f: Awaited<ReturnType<typeof fixture>>) {
  fs.rmSync(path.join(f.proposal.stagedDir!, '..', 'proposal.json'));
  fs.rmSync(f.proposal.stagedDir!, { recursive: true });
}
async function proposalInput(f: Awaited<ReturnType<typeof fixture>>, label: string) {
  const prepared = await f.service.prepareSkillEvolution(UID, skillId);
  return { skillId, preparedId: prepared.id, rationale: `Review ${label}`, evidenceRefs: [`fixture:${label}`],
    patch: { file: 'SKILL.md', find: 'Original text.', replace: `Original text.\nPatch ${label}.` } };
}
it('SPEC P1 separates different patch identities across an awaited scan and preserves the other confirmation', async () => {
  const f = await fixture(), inputA = await proposalInput(f, 'A'), inputB = await proposalInput(f, 'B');
  const initialFile = path.join(root, UID, 'local', 'skill-evolution', skillId, inputA.preparedId, 'initial.json');
  const initialBytes = fs.readFileSync(initialFile); clearFixtureProposal(f);
  const entered = barrier(), release = barrier();
  const pendingA = f.service.proposeSkillEvolution(UID, inputA, { scan: async () => { entered.release(); await release.promise; return { blocked: false }; } });
  let resultA: Awaited<typeof pendingA>, resultB: Awaited<typeof pendingA>;
  try {
    await Promise.race([entered.promise, pendingA.then(() => { throw new Error('A did not reach scanner'); })]);
    resultB = await f.service.proposeSkillEvolution(UID, inputB, { scan: async () => ({ blocked: false }) });
    expect(await f.service.confirmSkillEvolution(UID, skillId, resultB.proposalId, { userId: UID }, { rendererAcknowledgement: ack })).toMatchObject({ confirmed: true });
    const confirmed = fs.readFileSync(path.join(resultB.stagedDir!, '..', 'confirmed', 'SKILL.md'));
    const confirmation = fs.readFileSync(path.join(resultB.stagedDir!, '..', 'confirmation.json'));
    release.release(); resultA = await pendingA;
    expect(resultA.proposalId).not.toBe(resultB.proposalId);
    expect(fs.readFileSync(path.join(resultA.stagedDir!, 'SKILL.md'), 'utf8')).toContain('Patch A.');
    expect(fs.readFileSync(path.join(resultB.stagedDir!, 'SKILL.md'), 'utf8')).toContain('Patch B.');
    expect(fs.readFileSync(path.join(resultB.stagedDir!, '..', 'confirmed', 'SKILL.md'))).toEqual(confirmed);
    expect(fs.readFileSync(path.join(resultB.stagedDir!, '..', 'confirmation.json'))).toEqual(confirmation);
    expect(f.service.readSkillEvolutionProposal(UID, skillId, resultB.proposalId)?.status).toBe('confirmed');
    expect(fs.readFileSync(initialFile)).toEqual(initialBytes);
  } finally { release.release(); await pendingA.catch(() => {}); }
});
it('SPEC P1 concurrent identical payload stages once and replay cannot rewrite a confirmation', async () => {
  const f = await fixture(), input = await proposalInput(f, 'same'); clearFixtureProposal(f);
  const [preparedA, preparedB] = await Promise.all([f.service.prepareSkillEvolution(UID, skillId), f.service.prepareSkillEvolution(UID, skillId)]);
  expect(preparedA).toEqual(preparedB); expect(preparedA.id).toBe(input.preparedId);
  expect(await f.versions.listSkillVersions(UID, skillId)).toHaveLength(1);
  const initialFile = path.join(root, UID, 'local', 'skill-evolution', skillId, preparedA.id, 'initial.json');
  const initialBytes = fs.readFileSync(initialFile);
  const entered = barrier(), release = barrier(); let scans = 0;
  const scan = async () => { scans++; entered.release(); await release.promise; return { blocked: false }; };
  const first = f.service.proposeSkillEvolution(UID, input, { scan });
  try {
    await Promise.race([entered.promise, first.then(() => { throw new Error('proposal did not reach scanner'); })]);
    const twin = f.service.proposeSkillEvolution(UID, { ...input, patch: { ...input.patch } }, { scan });
    release.release(); const [a, b] = await Promise.all([first, twin]);
    expect(a.proposalId).toBe(b.proposalId); expect(scans).toBe(1);
    await f.service.confirmSkillEvolution(UID, skillId, a.proposalId, { userId: UID }, { rendererAcknowledgement: ack });
    const paths = ['proposal.json', 'confirmation.json', 'confirmed/SKILL.md', 'staged/SKILL.md'].map(file => path.join(a.stagedDir!, '..', file));
    const before = paths.map(file => fs.readFileSync(file));
    expect(await f.service.proposeSkillEvolution(UID, input, { scan })).toMatchObject({ proposalId: a.proposalId });
    expect(paths.map(file => fs.readFileSync(file))).toEqual(before); expect(scans).toBe(1);
    expect(fs.readFileSync(initialFile)).toEqual(initialBytes);
  } finally { release.release(); await first.catch(() => {}); }
});
it('SPEC P1 a rejected patch does not reserve the unchanged baseline against a corrected payload', async () => {
  const f = await fixture(), bad = await proposalInput(f, 'bad'); clearFixtureProposal(f);
  const rejected = await f.service.proposeSkillEvolution(UID, bad, { scan: async () => ({ blocked: true }) });
  expect(rejected.status).toBe('rejected');
  const good = await f.service.proposeSkillEvolution(UID, await proposalInput(f, 'corrected'), { scan: async () => ({ blocked: false }) });
  expect(good.status).toBe('staged'); expect(good.proposalId).not.toBe(rejected.proposalId);
});

async function realBinding(f: Awaited<ReturnType<typeof fixture>>) {
  const bindings = await import('../../../../src/main/features/recall/skill-binding-service');
  const current = (await f.versions.listSkillVersions(UID, skillId))[0];
  await bindings.createSkillBinding(UID, { assetId: 'actual-binding', skillId, installedAssetVersion: 'fixture-v1',
    currentSkillVersion: current.version, currentRevisionId: current.revisionId, currentManifestHash: current.manifestHash!,
    createdAt: '2026-11-15T00:00:00.000Z', updatedAt: '2026-11-15T00:00:00.000Z', decisions: [] });
  return bindings;
}
async function laterMutation(f: Awaited<ReturnType<typeof fixture>>, bindings: Awaited<ReturnType<typeof realBinding>>,
  afterCommit?: () => Promise<void>) {
  const { captureSkillTree } = await import('../../../../src/main/features/skills/snapshot-service');
  const mutation = await import('../../../../src/main/features/skills/version-mutation-service');
  const current = await f.versions.readSkillVersionEnvelope(UID, skillId), live = await captureSkillTree(f.dir);
  return mutation.applySkillTreeVersion({ userId: UID, skillId, operation: 'manual_edit', source: { kind: 'manual_edit' },
    expectedCurrentRevisionId: current.currentRevisionId, expectedManifestHash: live.manifestHash,
    files: live.files.map(file => file.path === 'SKILL.md' ? { path: file.path, content: f.original + '\nLatest authorized edit.\n' } : file),
    onVersionCommitted: async record => { await bindings.refreshBindingsForSkill(UID, skillId, record.version, record.revisionId, record.manifestHash!); await afterCommit?.(); } });
}
it('SPEC P2 historical promotion response loss replay waits for the latest version owner without regressing a real binding', async () => {
  const f = await fixture(), bindings = await realBinding(f); await f.confirm();
  vi.spyOn(bindings, 'refreshBindingsForSkill').mockRejectedValueOnce(new Error('lost initial metadata response'));
  expect((await f.promote()).promoted).toBe(false);
  const historical = (await f.versions.listSkillVersions(UID, skillId))[0];
  const entered = barrier(), release = barrier();
  const next = laterMutation(f, bindings, async () => { entered.release(); await release.promise; });
  try {
    await entered.promise; const before = await bindings.readSkillBinding(UID, 'actual-binding');
    const replay = f.promote(); release.release(); const latest = await next;
    expect(await replay).toMatchObject({ promoted: true, version: historical.version, revisionId: historical.revisionId });
    expect(await bindings.readSkillBinding(UID, 'actual-binding')).toEqual(before);
    expect((await f.versions.readSkillVersionEnvelope(UID, skillId)).currentRevisionId).toBe(latest.record.revisionId);
    expect((await f.versions.listSkillVersions(UID, skillId))[0].security).toEqual(latest.record.security);
    expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original + '\nLatest authorized edit.\n');
  } finally { release.release(); await next.catch(() => {}); }
});
it('SPEC P2 old promotion receipt after its rollback stays historical and cannot undo rollback status or current binding', async () => {
  const f = await fixture(), bindings = await realBinding(f); await f.confirm(); const promoted = await f.promote(); expect(promoted.promoted).toBe(true);
  expect((await f.service.rollbackSkillEvolutionForKstar(UID, skillId, f.proposal.proposalId, 'regression')).rolledBack).toBe(true);
  const before = await bindings.readSkillBinding(UID, 'actual-binding');
  const proposalBefore = f.service.readSkillEvolutionProposal(UID, skillId, f.proposal.proposalId);
  const envelopeBefore = await f.versions.readSkillVersionEnvelope(UID, skillId);
  expect(await f.promote()).toMatchObject({ promoted: true, revisionId: promoted.revisionId, version: promoted.version });
  expect(await bindings.readSkillBinding(UID, 'actual-binding')).toEqual(before);
  expect(f.service.readSkillEvolutionProposal(UID, skillId, f.proposal.proposalId)).toEqual(proposalBefore);
  expect(await f.versions.readSkillVersionEnvelope(UID, skillId)).toEqual(envelopeBefore);
  expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original);
});
it('SPEC P2 historical rollback response loss replay cannot regress a later committed binding or security receipt', async () => {
  const f = await fixture(), bindings = await realBinding(f); await f.confirm(); expect((await f.promote()).promoted).toBe(true);
  vi.spyOn(bindings, 'refreshBindingsForSkill').mockRejectedValueOnce(new Error('lost rollback metadata response'));
  expect((await f.service.rollbackSkillEvolutionForKstar(UID, skillId, f.proposal.proposalId, 'regression')).rolledBack).toBe(false);
  const historical = (await f.versions.listSkillVersions(UID, skillId))[0];
  const latest = await laterMutation(f, bindings); const before = await bindings.readSkillBinding(UID, 'actual-binding');
  expect(await f.service.rollbackSkillEvolutionForKstar(UID, skillId, f.proposal.proposalId, 'retry')).toMatchObject({ rolledBack: true, version: historical.version });
  expect(await bindings.readSkillBinding(UID, 'actual-binding')).toEqual(before);
  expect((await f.versions.readSkillVersionEnvelope(UID, skillId)).currentRevisionId).toBe(latest.record.revisionId);
  expect((await f.versions.listSkillVersions(UID, skillId))[0].security).toEqual(latest.record.security);
  expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original + '\nLatest authorized edit.\n');
});

it.each(['body', 'ignored_metadata', 'unknown_metadata', 'clean'] as const)(
  'QUALITY P2 journal-present append response loss recovery preserves %s live/binding/security state and historical receipt', async edit => {
    const f = await fixture(), bindings = await realBinding(f); await f.confirm();
    const realAppend = f.versions.appendFullSkillVersion; let lost = false;
    vi.spyOn(f.versions, 'appendFullSkillVersion').mockImplementation(async (...args) => {
      const record = await realAppend(...args);
      if (!lost && args[2].operation === 'evolution') { lost = true; throw new Error('committed append response lost'); }
      return record;
    });
    expect(await f.promote()).toMatchObject({ promoted: false, reason: 'committed append response lost' });
    const committed = (await f.versions.listSkillVersions(UID, skillId))[0]; expect(committed.version).toBe('2');
    const mutation = await import('../../../../src/main/features/skills/version-mutation-service');
    const journalFile = mutation.skillMutationJournalFile(UID, skillId); expect(fs.existsSync(journalFile)).toBe(true);
    const metaFile = path.join(f.dir, '_meta.json');
    if (edit === 'body') fs.writeFileSync(f.file, f.original + 'User edit before journal recovery.\n');
    if (edit === 'ignored_metadata') fs.writeFileSync(metaFile, JSON.stringify({ userNote: 'Preserve this metadata edit.' }));
    if (edit === 'unknown_metadata') {
      const external = path.join(root, 'user-owned-metadata.json'); fs.writeFileSync(external, JSON.stringify({ userNote: 'Unknown ownership.' }));
      fs.rmSync(metaFile, { force: true }); fs.symlinkSync(external, metaFile);
    }
    const beforeLive = fs.readFileSync(f.file), beforeMeta = fs.existsSync(metaFile) ? fs.readFileSync(metaFile) : undefined;
    const versionFile = f.versions.skillVersionsPath(UID, skillId), versionBytes = fs.readFileSync(versionFile);
    const securityFile = path.join(root, UID, 'local', 'skill_trust', `${skillId}.json`), securityBytes = fs.readFileSync(securityFile);
    const bindingFile = (await import('../../../../src/main/features/recall/paths')).recallJsonRecordPath(UID, 'skill-bindings', 'actual-binding');
    const bindingBytes = fs.readFileSync(bindingFile), beforeBinding = await bindings.readSkillBinding(UID, 'actual-binding');
    const scans = scanner.calls;
    // Call the actual shared recovery seam before the service wrapper can run.
    expect(await mutation.recoverSkillVersionMutations(UID, skillId)).toMatchObject({ finalized: 1, restored: 0 });
    if (edit === 'clean') {
      expect(await bindings.readSkillBinding(UID, 'actual-binding')).toMatchObject({ currentSkillVersion: committed.version,
        currentRevisionId: committed.revisionId, currentManifestHash: committed.manifestHash, installedAssetVersion: beforeBinding!.installedAssetVersion });
    } else expect(fs.readFileSync(bindingFile)).toEqual(bindingBytes);
    const afterRecoveryBinding = fs.readFileSync(bindingFile);
    expect(await f.promote()).toMatchObject({ promoted: true, version: '2', revisionId: committed.revisionId });
    if (edit !== 'clean') expect(fs.readFileSync(bindingFile)).toEqual(afterRecoveryBinding);
    expect(fs.readFileSync(f.file)).toEqual(beforeLive);
    expect(fs.existsSync(metaFile) ? fs.readFileSync(metaFile) : undefined).toEqual(beforeMeta);
    if (edit === 'unknown_metadata') expect(fs.lstatSync(metaFile).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(versionFile)).toEqual(versionBytes); expect(fs.readFileSync(securityFile)).toEqual(securityBytes);
    expect(scanner.calls).toBe(scans); expect(await f.versions.listSkillVersions(UID, skillId)).toHaveLength(2);
    expect(fs.existsSync(journalFile)).toBe(false);
    const receipt = JSON.parse(fs.readFileSync(path.join(f.proposal.stagedDir!, '..', 'promotion.json'), 'utf8'));
    expect(receipt).toMatchObject({ revisionId: committed.revisionId, version: '2', manifestHash: committed.manifestHash });
  });

// A timeout here only bounds a failing lock regression; the production owner
// keeps its established lock semantics. Always release the fake eval in finally.
async function beforeEvalRelease<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('owning API blocked behind eval')), 2_000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

it.each(['revoke', 'pause'] as const)('REVIEW P2 normal %s API completes during KSTAR eval and prevents publication', async change => {
  const f = await fixture(true); await f.confirm();
  const entered = barrier(), release = barrier();
  const pending = f.promoteKstar(vi.fn(async () => { entered.release(); await release.promise; return passedEvalModel(); }));
  let control: Promise<unknown> | undefined;
  try {
    await Promise.race([entered.promise, pending.then(() => { throw new Error('publication did not reach eval'); })]);
    // This context is outside the eval callback and cannot inherit its ownership.
    control = change === 'revoke'
      ? (await import('../../../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false })
      : (await import('../../../../src/main/features/recall/source-control')).pauseCognitionSource(UID, f.source!.source);
    await beforeEvalRelease(control);
    release.release();
    expect(await pending).toMatchObject({ promoted: false });
    expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original);
    expect(await f.versions.listSkillVersions(UID, skillId)).toHaveLength(1);
  } finally { release.release(); await pending.catch(() => {}); await control?.catch(() => {}); }
});

it('REVIEW P2 manual eval releases the user cognition transition owner', async () => {
  const f = await fixture(); await f.confirm();
  const entered = barrier(), release = barrier();
  const pending = f.promote(vi.fn(async () => { entered.release(); await release.promise; return passedEvalModel(); }));
  let transition: Promise<unknown> | undefined;
  try {
    await Promise.race([entered.promise, pending.then(() => { throw new Error('publication did not reach eval'); })]);
    const { withCognitionTransition } = await import('../../../../src/main/features/cognition_bridge');
    transition = withCognitionTransition(UID, async () => 'transition completed');
    expect(await beforeEvalRelease(transition)).toBe('transition completed');
    release.release();
    expect(await pending).toMatchObject({ promoted: true });
    expect(fs.readFileSync(f.file, 'utf8')).toContain('Check the evidence.');
  } finally { release.release(); await pending.catch(() => {}); await transition?.catch(() => {}); }
});

it.each(['live', 'proposal', 'confirmation', 'confirmed'] as const)('REVIEW P2 revalidates %s after unlocked eval before writing live', async changed => {
  const f = await fixture(); await f.confirm();
  const result = await f.promote(vi.fn(async () => {
    if (changed === 'live') fs.writeFileSync(f.file, f.original + 'User edit during eval.\n');
    else if (changed === 'proposal') {
      const proposal = path.join(f.proposal.stagedDir!, '..', 'proposal.json');
      const row = JSON.parse(fs.readFileSync(proposal, 'utf8'));
      fs.writeFileSync(proposal, JSON.stringify({ ...row, status: 'rejected' }));
    }
    else if (changed === 'confirmed') fs.appendFileSync(path.join(f.proposal.stagedDir!, '..', 'confirmed', 'SKILL.md'), 'Changed after eval input.\n');
    else {
      const confirmation = path.join(f.proposal.stagedDir!, '..', 'confirmation.json');
      const row = JSON.parse(fs.readFileSync(confirmation, 'utf8'));
      fs.writeFileSync(confirmation, JSON.stringify({ ...row, interactionId: 'changed-after-eval-input' }));
    }
    return passedEvalModel();
  }));
  expect(result).toMatchObject({ promoted: false });
  expect(fs.readFileSync(f.file, 'utf8')).toBe(changed === 'live' ? f.original + 'User edit during eval.\n' : f.original);
  expect(await f.versions.listSkillVersions(UID, skillId)).toHaveLength(1);
});

it.each(['create', 'update'] as const)('REVIEW P2 %s package retries ignore only source capture time and preserve confirmation', async mode => {
  const f = await fixture(true);
  const { captureKstarFormationSource, kstarFormationCaptureKey } = await import('../../../../src/main/features/recall/kstar-formation-provenance');
  const captured = await captureKstarFormationSource(UID, { cardId: f.source!.card.id, episodeId: f.source!.episode.id,
    reviewId: f.source!.review.id, target: 'skill', expectedAttempt: 1, expectedFingerprint: f.source!.card.fingerprint });
  if (mode === 'create') {
    const candidates = await import('../../../../src/main/features/recall/candidate-service');
    await candidates.saveRecallCandidate(UID, {
      rawStatement: true, proposalTarget: 'skill', judgment: f.source!.review.lesson!, value: f.source!.review.lesson!,
      summary: 'Complete reusable verification workflow', contentCategory: 'method', suggestedType: 'skill_method',
      suggestedAction: 'create', suggestedScope: 'report', risk: 'low', sourceRefs: captured.sourceRefs,
      evidenceRefs: captured.sourceRefs, kstarProvenance: captured.provenance,
      captureKey: kstarFormationCaptureKey(captured.provenance), scopePolicy: captured.scopePolicy,
      learningProvenance: { episodeId: f.source!.episode.id, projectionId: f.source!.episode.projectionId!, ruleRefs: [], attribution: f.source!.review.attribution },
    });
  }
  const builder = await import('../../../../src/main/features/skills/package-builder');
  const targetSkillId = mode === 'create' ? 'new-package' : skillId;
  const input = { skillId: targetSkillId, rationale: 'Complete reusable verification workflow',
    files: builder.buildSkillPackageFiles({ skillId: targetSkillId, title: 'Verification', description: 'Verify before delivery',
      body: '## Workflow\n\nCheck evidence before delivery.', evalCases: [{ id: 'verify', kind: 'prompt', input: 'Deliver', expected: 'Verified output' }] }),
    source: { kind: 'kstar' as const, provenance: captured.provenance } };
  const propose = mode === 'create' ? f.service.proposeSkillCreation : f.service.proposeSkillTreeUpdate;
  const staged = await propose(UID, input, { scan: async () => ({ blocked: false }) });
  expect(staged.status).toBe('staged');
  const proposal = f.service.readSkillEvolutionProposal(UID, targetSkillId, staged.proposalId)!;
  expect(await f.service.confirmSkillEvolution(UID, targetSkillId, staged.proposalId, { userId: UID }, { rendererAcknowledgement: ack }))
    .toMatchObject({ confirmed: true });
  const files = ['proposal.json', 'confirmation.json', 'confirmed/SKILL.md', 'staged/SKILL.md'].map(file => path.join(staged.stagedDir!, '..', file));
  const initial = path.join(root, UID, 'local', 'skill-evolution', targetSkillId, proposal.preparedId!, 'initial.json');
  files.push(initial); const before = files.map(file => fs.readFileSync(file));
  const retry = { ...input, source: { ...input.source, provenance: { ...captured.provenance, createdAt: '2030-01-01T00:00:00.000Z' } } };
  const scan = vi.fn(async () => ({ blocked: false }));
  expect(await propose(UID, retry, { scan })).toMatchObject({ proposalId: staged.proposalId });
  expect(await propose(UID, { ...retry, preparedId: proposal.preparedId }, { scan })).toMatchObject({ proposalId: staged.proposalId });
  expect(scan).not.toHaveBeenCalled(); expect(files.map(file => fs.readFileSync(file))).toEqual(before);
  const changedSources = [
    { ...retry.source, provenance: { ...retry.source.provenance, sourceRevision: captured.provenance.sourceRevision === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64) } },
    { ...retry.source, provenance: { ...retry.source.provenance, grantEpoch: '00000000-0000-0000-0000-000000000000' } },
    { ...retry.source, provenance: { ...retry.source.provenance, attempt: captured.provenance.attempt + 1 } },
  ];
  for (const source of changedSources) await expect(propose(UID, { ...input, preparedId: proposal.preparedId, source }, { scan }))
    .rejects.toThrow(/package source mismatch|KSTAR source revision changed|KSTAR draft grant changed or revoked|skill original candidate receipt unavailable or mismatched|skill original candidate full source contract unavailable/);
  expect(scan).not.toHaveBeenCalled(); expect(files.map(file => fs.readFileSync(file))).toEqual(before);
});

// M1 acceptance repairs: preserve real owners/storage; replace only scanner/model.
it.each(['metadata', 'mode', 'skeleton', 'hidden'] as const)('M1 refuses %s drift during authored admission', async drift => {
  if (drift === 'mode' && process.platform === 'win32') return; // Windows chmod cannot change read permissions
  const f = await fixture();
  const mutation = await import('../../../../src/main/features/skills/version-mutation-service');
  scanner.hook = dir => {
    if (drift === 'metadata') fs.writeFileSync(path.join(dir, '_meta.json'), JSON.stringify({ userNote: 'changed during scan' }));
    if (drift === 'mode') fs.chmodSync(path.join(dir, 'SKILL.md'), 0o777);
    if (drift === 'skeleton') { fs.mkdirSync(path.join(dir, 'references'), { recursive: true }); fs.writeFileSync(path.join(dir, 'references/input-contract.md'), '# Not generated by the skeleton\n'); }
    if (drift === 'hidden') fs.writeFileSync(path.join(dir, '.unscanned'), 'extra unscanned bytes');
  };
  await expect((async () => {
    const prepared = await mutation.prepareSkillTreeVersion({ userId: UID, skillId: 'admission-target', files: [{ path: 'SKILL.md', content: f.original }], metadataJson: '{}' });
    await prepared.dispose();
  })()).rejects.toThrow(/changed|ownership|authored/);
  expect(fs.readFileSync(f.file, 'utf8')).toBe(f.original);
});
it('M1 generic mutation releases its skill and outer owners during the authored scan', async () => {
  const f = await fixture();
  const mutation = await import('../../../../src/main/features/skills/version-mutation-service');
  const locks = await import('../../../../src/main/util/locks');
  const bridge = await import('../../../../src/main/features/cognition_bridge');
  const paths = await import('../../../../src/main/paths');
  const scans = scanner.calls;
  scanner.hook = () => {
    expect(locks.fileEditLock(path.join(f.dir, '.cogseed-version-lock')).isLocked()).toBe(false);
    expect(locks.fileEditLock(path.join(paths.userCognitionDir(UID), 'cognition-transition')).isLocked()).toBe(false);
  };
  const applied = await mutation.applySkillTreeVersion({ userId: UID, skillId, files: [{ path: 'SKILL.md', content: f.original + 'Manual change.\n' }], operation: 'manual_edit', source: { kind: 'manual_edit' }, withCommitOwner: work => bridge.withCognitionTransition(UID, work) });
  expect(applied.record.operation).toBe('manual_edit');
  expect(scanner.calls).toBe(scans + 1);
});
it.each(['pause', 'revoke', 'missing_requirement'] as const)('M1 recovers committed promotion after %s without scanning or a new version', async change => {
  const f = await fixture(true); await f.confirm();
  const bindings = await import('../../../../src/main/features/recall/skill-binding-service');
  vi.spyOn(bindings, 'refreshBindingsForSkill').mockRejectedValueOnce(new Error('M1 lost metadata response'));
  expect(await f.promoteKstar()).toMatchObject({ promoted: false });
  const committed = (await f.versions.listSkillVersions(UID, skillId))[0];
  const scans = scanner.calls, evals = f.evalModel.mock.calls.length;
  if (change === 'pause') await (await import('../../../../src/main/features/recall/source-control')).pauseCognitionSource(UID, f.source!.source);
  else if (change === 'revoke') await (await import('../../../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false });
  else fs.rmSync((await import('../../../../src/main/features/kstar/paths')).kstarRecordPath(UID, 'requirements', f.source!.requirement.id));
  expect(await f.promoteKstar()).toMatchObject({ promoted: true, revisionId: committed.revisionId });
  expect(scanner.calls).toBe(scans); expect(f.evalModel).toHaveBeenCalledTimes(evals);
  expect(await f.versions.listSkillVersions(UID, skillId)).toHaveLength(2);
});
it('M1 refuses a new rollback after grant revocation during its authored scan', async () => {
  const f = await fixture(true); await f.confirm(); expect((await f.promoteKstar()).promoted).toBe(true);
  const before = fs.readFileSync(f.file);
  scanner.hook = async () => { await (await import('../../../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false }); };
  expect(await f.service.rollbackSkillEvolutionForKstar(UID, skillId, f.proposal.proposalId, 'regression')).toMatchObject({ rolledBack: false });
  expect(fs.readFileSync(f.file)).toEqual(before); expect(await f.versions.listSkillVersions(UID, skillId)).toHaveLength(2);
});

it('M1 rejects caller-constructed preparation without a real scan identity', async () => {
  const f = await fixture();
  const mutation = await import('../../../../src/main/features/skills/version-mutation-service');
  const tree = await mutation.prepareSkillTreeVersion({ userId: UID, skillId: 'forged-preparation', files: [{ path: 'SKILL.md', content: f.original }] });
  try {
    await expect(mutation.applySkillTreeVersion({ userId: UID, skillId: 'forged-preparation', files: [{ path: 'SKILL.md', content: f.original }], operation: 'install', source: { kind: 'manual_edit' }, prepared: { ...tree } })).rejects.toThrow(/prepared/);
    // Public JSON facts are not the private scan result. Changing their outcome
    // cannot affect the admission facts used by the original commit engine.
    tree.admission.outcome = 'blocked';
    const result = await mutation.applySkillTreeVersion({ userId: UID, skillId: 'forged-preparation', files: [{ path: 'SKILL.md', content: f.original }], operation: 'install', source: { kind: 'manual_edit' }, prepared: tree });
    expect(result.record.security?.outcome).toBe('pass');
  } finally { await tree.dispose(); }
});
it('M1 preserves an externally edited swapped tree and its recovery artifacts before version append', async () => {
  const f = await fixture(true); await f.confirm();
  const realRename = fs.promises.rename; let hit = 0;
  vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    await realRename(from, to);
    if (String(from).includes('.cogseed-stage-') && String(to) === f.dir) {
      hit++; fs.writeFileSync(f.file, f.original + 'External edit after swap.\n');
      await (await import('../../../../src/main/features/recall/source-control')).pauseCognitionSource(UID, f.source!.source);
    }
  });
  syncBuiltinESMExports();
  expect(await f.promoteKstar()).toMatchObject({ promoted: false }); expect(hit).toBe(1);
  const mutation = await import('../../../../src/main/features/skills/version-mutation-service');
  const file = mutation.skillMutationJournalFile(UID, skillId), journal = JSON.parse(fs.readFileSync(file, 'utf8'));
  expect(fs.existsSync(journal.backupDir)).toBe(true);
  await expect(mutation.recoverSkillVersionMutations(UID, skillId)).rejects.toThrow(/edited|ownership/);
  expect(fs.existsSync(file)).toBe(true); expect(fs.readFileSync(f.file, 'utf8')).toContain('External edit after swap.');
  expect(await f.versions.listSkillVersions(UID, skillId)).toHaveLength(1);
});

it.each([
  ['promotion','pause'], ['promotion','revoke'], ['promotion','missing_requirement'],
  ['rollback','pause'], ['rollback','revoke'], ['rollback','missing_requirement'],
] as const)('M1 %s reconciliation restores actual receipts after %s without source admission', async (phase,change) => {
    const f = await fixture(true); await f.confirm();
    const bindings = await import('../../../../src/main/features/recall/skill-binding-service');
    if (phase === 'promotion') {
      vi.spyOn(bindings, 'refreshBindingsForSkill').mockRejectedValueOnce(new Error('lost reconciliation metadata'));
      expect(await f.promoteKstar()).toMatchObject({ promoted: false });
    } else {
      expect((await f.promoteKstar()).promoted).toBe(true);
      vi.spyOn(bindings, 'refreshBindingsForSkill').mockRejectedValueOnce(new Error('lost rollback metadata'));
      expect(await f.service.rollbackSkillEvolutionForKstar(UID, skillId, f.proposal.proposalId, 'regression')).toMatchObject({ rolledBack: false });
    }
    const records = await f.versions.listSkillVersions(UID, skillId), latest = records[0];
    const promotion = records.find(row => row.operation === 'evolution')!;
    const scans = scanner.calls;
    if (change === 'pause') await (await import('../../../../src/main/features/recall/source-control')).pauseCognitionSource(UID, f.source!.source);
    else if (change === 'revoke') await (await import('../../../../src/main/features/recall/capture-settings')).updateRecallCaptureSettings(UID, { kstarDraftsEnabled: false });
    else fs.rmSync((await import('../../../../src/main/features/kstar/paths')).kstarRecordPath(UID, 'requirements', f.source!.requirement.id));
    if (phase === 'promotion') expect(await f.service.reconcileSkillEvolutionForKstar(UID, skillId, f.proposal.proposalId,
      { cardId: f.source!.card.id, reviewIds: [f.source!.review.id] })).toMatchObject({ promoted: true, revisionId: latest.revisionId });
    else expect(await f.service.reconcileSkillEvolutionRollbackForKstar(UID, skillId, f.proposal.proposalId,
      { promotedRevisionId: promotion.revisionId, reason: 'recover' })).toMatchObject({ rolledBack: true, version: latest.version });
    expect(scanner.calls).toBe(scans); expect(await f.versions.listSkillVersions(UID, skillId)).toHaveLength(records.length);
});
