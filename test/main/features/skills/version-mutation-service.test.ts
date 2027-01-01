import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const USER = 'version-mutation-user';
let root = '';

beforeEach(() => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-version-mutation-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
});

afterEach(() => {
  delete process.env.COGSEED_WORKSPACE_ROOT;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Skill version mutation recovery', () => {
  it('preserves a legacy interrupted backup with missing ownership fields instead of guessing recovery', async () => {
    const snapshot = await import('../../../../src/main/features/skills/snapshot-service');
    const versions = await import('../../../../src/main/features/skills/version-store');
    const mutation = await import('../../../../src/main/features/skills/version-mutation-service');
    const finalDir = path.join(root, USER, 'cloud', 'skills', 'recoverable');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'old\n');
    const oldTree = await snapshot.captureSkillTree(finalDir);
    const oldVersion = await versions.appendFullSkillVersion(USER, 'recoverable', {
      operation: 'install',
      files: oldTree.files,
      source: { kind: 'manual_edit' },
      security: { outcome: 'pass', findingCount: 0 },
    });

    const parent = path.dirname(finalDir);
    const token = 'interrupted';
    const backupDir = path.join(parent, `.cogseed-backup-recoverable-${token}`);
    const stageDir = path.join(parent, `.cogseed-stage-recoverable-${token}`);
    fs.renameSync(finalDir, backupDir);
    fs.mkdirSync(stageDir, { recursive: true });
    fs.writeFileSync(path.join(stageDir, 'SKILL.md'), 'new\n');
    fs.mkdirSync(path.dirname(mutation.skillMutationJournalFile(USER, 'recoverable')), { recursive: true });
    fs.writeFileSync(mutation.skillMutationJournalFile(USER, 'recoverable'), JSON.stringify({
      schemaVersion: 1,
      userId: USER,
      skillId: 'recoverable',
      phase: 'backed_up',
      finalDir,
      stageDir,
      backupDir,
      hadOriginal: true,
      previousEnvelope: {
        schemaVersion: 2,
        skillId: 'recoverable',
        currentRevisionId: oldVersion.revisionId,
        records: [oldVersion],
      },
    }), 'utf8');

    const journalBytes = fs.readFileSync(mutation.skillMutationJournalFile(USER, 'recoverable'));
    await expect(mutation.recoverSkillVersionMutations(USER)).rejects.toThrow(/journal/);
    expect(fs.existsSync(finalDir)).toBe(false);
    expect(fs.readFileSync(path.join(backupDir, 'SKILL.md'), 'utf8')).toBe('old\n');
    expect(fs.readFileSync(path.join(stageDir, 'SKILL.md'), 'utf8')).toBe('new\n');
    expect(fs.readFileSync(mutation.skillMutationJournalFile(USER, 'recoverable'))).toEqual(journalBytes);
    await expect(versions.readSkillVersionEnvelope(USER, 'recoverable')).resolves.toMatchObject({ currentRevisionId: oldVersion.revisionId });
  });

  it('recovers a bot_envelope mutation journal cleanly on crash (both uncommitted restore and committed finalization)', async () => {
    const snapshot = await import('../../../../src/main/features/skills/snapshot-service');
    const versions = await import('../../../../src/main/features/skills/version-store');
    const mutation = await import('../../../../src/main/features/skills/version-mutation-service');
    const finalDir = path.join(root, USER, 'cloud', 'skills', 'bot-evo-skill');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), '---\nname: "bot-evo-skill"\n---\n\n# V1\n');
    const oldTree = await snapshot.captureSkillTree(finalDir);
    const oldOwnership = mutation.skillTreeOwnershipHash(finalDir);
    const oldVersion = await versions.appendFullSkillVersion(USER, 'bot-evo-skill', {
      operation: 'install',
      files: oldTree.files,
      source: { kind: 'manual_edit' },
      security: { outcome: 'pass', findingCount: 0 },
      treeOwnershipHash: oldOwnership,
    });

    const parent = path.dirname(finalDir);
    const token = 'botcrash01';
    const backupDir = path.join(parent, `.cogseed-backup-bot-evo-skill-${token}`);
    const stageDir = path.join(parent, `.cogseed-stage-bot-evo-skill-${token}`);
    fs.renameSync(finalDir, backupDir);
    fs.mkdirSync(stageDir, { recursive: true });
    fs.writeFileSync(path.join(stageDir, 'SKILL.md'), '---\nname: "bot-evo-skill"\n---\n\n# V2\n');
    const newTree = await snapshot.captureSkillTree(stageDir);
    const newOwnership = mutation.skillTreeOwnershipHash(stageDir);

    const botSource = {
      kind: 'skill_evolution' as const,
      proposalId: 'sev-bot-12345678',
      baseRevisionId: oldVersion.revisionId,
      acknowledgedAt: new Date().toISOString(),
      evolutionMode: 'bot_envelope' as const,
      evolutionPhase: 'promotion' as const,
      draftHash: newTree.manifestHash,
      runId: 'ack-test1234',
      envelopeId: 'env-bot-1',
    };

    const journalFile = mutation.skillMutationJournalFile(USER, 'bot-evo-skill');
    fs.mkdirSync(path.dirname(journalFile), { recursive: true });
    fs.writeFileSync(journalFile, JSON.stringify({
      schemaVersion: 1,
      userId: USER,
      skillId: 'bot-evo-skill',
      phase: 'backed_up',
      finalDir,
      stageDir,
      backupDir,
      hadOriginal: true,
      previousEnvelope: {
        schemaVersion: 2,
        skillId: 'bot-evo-skill',
        currentRevisionId: oldVersion.revisionId,
        records: [oldVersion],
      },
      preserveCommittedVersion: true,
      publicationSource: botSource,
      ownedTreeHash: newOwnership,
      originalTreeHash: oldOwnership,
      nextManifestHash: newTree.manifestHash,
    }), 'utf8');

    // Case 1: Uncommitted crash recovers cleanly by restoring V1 instead of throwing & bricking the skill.
    const restoredReport = await mutation.recoverSkillVersionMutations(USER, 'bot-evo-skill');
    expect(restoredReport).toEqual({ finalized: 0, restored: 1, removed: 0 });
    expect(fs.readFileSync(path.join(finalDir, 'SKILL.md'), 'utf8')).toContain('# V1');
    expect(fs.existsSync(journalFile)).toBe(false);

    // Case 2: Committed crash (version already appended, journal left in metadata_pending) finalizes cleanly.
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), '---\nname: "bot-evo-skill"\n---\n\n# V2\n');
    const committedOwnership = mutation.skillTreeOwnershipHash(finalDir);
    const committedTree = await snapshot.captureSkillTree(finalDir);
    const committedRecord = await versions.appendFullSkillVersion(USER, 'bot-evo-skill', {
      operation: 'evolution',
      files: committedTree.files,
      source: botSource,
      security: { outcome: 'pass', findingCount: 0 },
      expectedCurrentRevisionId: oldVersion.revisionId,
      treeOwnershipHash: committedOwnership,
    });
    fs.writeFileSync(journalFile, JSON.stringify({
      schemaVersion: 1,
      userId: USER,
      skillId: 'bot-evo-skill',
      phase: 'metadata_pending',
      finalDir,
      stageDir,
      backupDir,
      hadOriginal: true,
      previousEnvelope: {
        schemaVersion: 2,
        skillId: 'bot-evo-skill',
        currentRevisionId: oldVersion.revisionId,
        records: [oldVersion],
      },
      preserveCommittedVersion: true,
      publicationSource: botSource,
      ownedTreeHash: committedOwnership,
      originalTreeHash: oldOwnership,
      nextRevisionId: committedRecord.revisionId,
      nextManifestHash: committedRecord.manifestHash,
    }), 'utf8');

    const finalizedReport = await mutation.recoverSkillVersionMutations(USER, 'bot-evo-skill');
    expect(finalizedReport).toEqual({ finalized: 1, restored: 0, removed: 0 });
    expect(fs.existsSync(journalFile)).toBe(false);
    expect(fs.readFileSync(path.join(finalDir, 'SKILL.md'), 'utf8')).toContain('# V2');

    // Case 3: Malformed bot_envelope journal missing envelopeId is still rejected.
    fs.writeFileSync(journalFile, JSON.stringify({
      schemaVersion: 1,
      userId: USER,
      skillId: 'bot-evo-skill',
      phase: 'backed_up',
      finalDir,
      stageDir,
      backupDir,
      hadOriginal: true,
      previousEnvelope: {
        schemaVersion: 2,
        skillId: 'bot-evo-skill',
        currentRevisionId: oldVersion.revisionId,
        records: [oldVersion],
      },
      preserveCommittedVersion: true,
      publicationSource: { ...botSource, envelopeId: undefined },
      ownedTreeHash: committedOwnership,
      originalTreeHash: oldOwnership,
      nextManifestHash: committedTree.manifestHash,
    }), 'utf8');
    await expect(mutation.recoverSkillVersionMutations(USER, 'bot-evo-skill')).rejects.toThrow(/journal/);
  });

  it('invalidates target user skill catalog cache even when another user is active', async () => {
    const users = await import('../../../../src/main/features/users');
    const paths = await import('../../../../src/main/paths');
    const skills = await import('../../../../src/main/features/skills');
    const targetCache = paths.userSkillCatalogCacheFile(USER);
    const otherUser = 'other-active-user';
    users.activateUser(otherUser);
    fs.mkdirSync(path.dirname(targetCache), { recursive: true });
    fs.writeFileSync(targetCache, JSON.stringify({ cached: true }), 'utf8');

    skills.invalidateSkillCachesForEditForUser(USER);
    expect(fs.existsSync(targetCache)).toBe(false);
  });

  it('persists and recovers binary sidecar files byte-identically across version-store and crash recovery', async () => {
    const snapshot = await import('../../../../src/main/features/skills/snapshot-service');
    const versions = await import('../../../../src/main/features/skills/version-store');
    const mutation = await import('../../../../src/main/features/skills/version-mutation-service');
    const finalDir = path.join(root, USER, 'cloud', 'skills', 'binary-sidecar-skill');
    fs.mkdirSync(path.join(finalDir, 'assets'), { recursive: true });
    const iconBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const templateBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0xfe, 0x01]);
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), '---\nname: "binary-sidecar-skill"\n---\n\n# V1\n');
    fs.writeFileSync(path.join(finalDir, 'icon.png'), iconBytes);
    fs.writeFileSync(path.join(finalDir, 'assets', 'template.pptx'), templateBytes);

    const oldTree = await snapshot.captureSkillTree(finalDir);
    expect(oldTree.files.find((f) => f.path === 'icon.png')?.encoding).toBe('base64');
    expect(oldTree.files.find((f) => f.path === 'SKILL.md')).not.toHaveProperty('encoding');

    const oldOwnership = mutation.skillTreeOwnershipHash(finalDir);
    const oldVersion = await versions.appendFullSkillVersion(USER, 'binary-sidecar-skill', {
      operation: 'install',
      files: oldTree.files,
      source: { kind: 'manual_edit' },
      security: { outcome: 'pass', findingCount: 0 },
      treeOwnershipHash: oldOwnership,
    });

    // Reloading from disk preserves base64 encoding & manifest hash.
    const reloaded = await versions.readSkillVersionEnvelope(USER, 'binary-sidecar-skill');
    expect(reloaded.records[0].manifestHash).toBe(oldTree.manifestHash);
    expect(reloaded.records[0].files?.find((f) => f.path === 'icon.png')).toMatchObject({
      path: 'icon.png',
      encoding: 'base64',
      content: iconBytes.toString('base64'),
    });

    // Simulate interrupted swap crash and verify recovery restores byte-identical binary sidecars.
    const parent = path.dirname(finalDir);
    const token = 'bincrashtest1';
    const backupDir = path.join(parent, `.cogseed-backup-binary-sidecar-skill-${token}`);
    const stageDir = path.join(parent, `.cogseed-stage-binary-sidecar-skill-${token}`);
    fs.renameSync(finalDir, backupDir);
    await snapshot.materializeSkillTree(stageDir, oldTree.files.map((f) => (
      f.path === 'SKILL.md' ? { path: 'SKILL.md', content: '---\nname: "binary-sidecar-skill"\n---\n\n# V2\n' } : f
    )));
    const newTree = await snapshot.captureSkillTree(stageDir);
    const newOwnership = mutation.skillTreeOwnershipHash(stageDir);

    const journalFile = mutation.skillMutationJournalFile(USER, 'binary-sidecar-skill');
    fs.mkdirSync(path.dirname(journalFile), { recursive: true });
    fs.writeFileSync(journalFile, JSON.stringify({
      schemaVersion: 1,
      userId: USER,
      skillId: 'binary-sidecar-skill',
      phase: 'backed_up',
      finalDir,
      stageDir,
      backupDir,
      hadOriginal: true,
      previousEnvelope: {
        schemaVersion: 2,
        skillId: 'binary-sidecar-skill',
        currentRevisionId: oldVersion.revisionId,
        records: [oldVersion],
      },
      ownedTreeHash: newOwnership,
      originalTreeHash: oldOwnership,
      nextManifestHash: newTree.manifestHash,
    }), 'utf8');

    const report = await mutation.recoverSkillVersionMutations(USER, 'binary-sidecar-skill');
    expect(report).toEqual({ finalized: 0, restored: 1, removed: 0 });
    expect(fs.readFileSync(path.join(finalDir, 'icon.png'))).toEqual(iconBytes);
    expect(fs.readFileSync(path.join(finalDir, 'assets', 'template.pptx'))).toEqual(templateBytes);
  });
});
