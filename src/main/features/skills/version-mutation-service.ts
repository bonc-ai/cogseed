import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as syncFs from 'node:fs';
import * as path from 'node:path';

import { userLocalRoot, userSkillsDir, userMarketplaceSkillsDir } from '../../paths';
import { safeId, writeJson } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { createLogger } from '../../logger';
import {
  prepareCustomSkillAdmission,
  writeAdmissionReceipt,
  type CustomSkillAdmissionFacts,
  type CustomAdmissionResult,
} from '../security/custom-skill-admission';
import { listMissingSkillArtifacts } from '../skill_skeleton';
import { skillPayloadHash } from '../skill_trust';
import * as skills from '../skills';
import { captureSkillTree, materializeSkillTree, snapshotSkillFiles, type SkillSnapshotFile, type SkillSnapshotFileInput } from './snapshot-service';
import {
  appendFullSkillVersion,
  readSkillVersionEnvelope,
  markSkillVersionRetired,
  skillVersionsPath,
  type SkillVersionEnvelope,
  type SkillVersionRecord,
  type SkillVersionSecurity,
  type SkillVersionSource,
  normalizeSkillCandidateSourceSnapshot,
} from './version-store';

const log = createLogger('skills.version-mutation');

interface SkillMutationJournal {
  schemaVersion: 1;
  userId: string;
  skillId: string;
  phase: 'staging' | 'staged' | 'backed_up' | 'swapped' | 'version_committed' | 'metadata_pending' | 'metadata_committed';
  finalDir: string;
  stageDir: string;
  backupDir: string;
  hadOriginal: boolean;
  previousEnvelope: SkillVersionEnvelope;
  preserveCommittedVersion?: boolean;
  publicationSource?: SkillVersionSource;
  /** Complete byte/type/mode ownership, including files excluded by version snapshots. */
  ownedTreeHash?: string;
  originalTreeHash?: string;
  nextRevisionId?: string;
  nextManifestHash?: string;
}

function mutationJournalDir(userId: string): string {
  return path.join(userLocalRoot(userId), 'skills', 'version-journals');
}

function mutationJournalPath(userId: string, skillId: string): string {
  if (!safeId(userId) || !safeId(skillId)) throw new Error('invalid skill mutation owner');
  return path.join(mutationJournalDir(userId), `${skillId}.json`);
}

export function skillMutationJournalFile(userId: string, skillId: string): string {
  return mutationJournalPath(userId, skillId);
}

async function writeMutationJournal(journal: SkillMutationJournal): Promise<void> {
  await fs.mkdir(path.dirname(mutationJournalPath(journal.userId, journal.skillId)), { recursive: true });
  await writeJson(mutationJournalPath(journal.userId, journal.skillId), journal);
}

async function removeMutationJournal(userId: string, skillId: string): Promise<void> {
  await fs.rm(mutationJournalPath(userId, skillId), { force: true });
}

export interface ApplySkillTreeInput {
  userId: string;
  skillId: string;
  files: ReadonlyArray<SkillSnapshotFileInput>;
  operation: 'install' | 'upgrade' | 'manual_edit' | 'rollback' | 'evolution';
  source: SkillVersionSource;
  /** Original source/approval proof checked by the final version rename. */
  isCurrent?: () => boolean;
  note?: string;
  expectedManifestHash?: string;
  expectedCurrentRevisionId?: string | null;
  expectedTreeOwnershipHash?: string;
  /** Revalidate authority under this owner; after_swap already owns the custom target. */
  beforeMutation?: (phase: 'before_swap' | 'after_swap') => Promise<void>;
  requireAbsent?: boolean;
  /** Formation metadata is recoverable from the immutable version, not atomic with it. */
  preserveCommittedVersion?: boolean;
  /** Merge into the installed `_meta.json`; ignored by the tree snapshot. */
  extraMetadata?: Record<string, unknown>;
  onVersionCommitted?: (record: SkillVersionRecord) => Promise<void>;
  /** Lock-free authored preparation from `prepareSkillTreeVersion`. When present
   *  the commit copies that exact tree instead of staging and scanning here. */
  prepared?: PreparedSkillTree;
  /** Establish the caller's outer owner (cognition -> grant/source ->
   *  candidate/proposal) before this skill owner is taken. It wraps lock and
   *  revalidation only; it is never a grant or a permission mode. */
  withCommitOwner?: <T>(work: () => Promise<T>) => Promise<T>;
}

/** One exclusive, disposable authored candidate produced outside every owner.
 *  It is not a journal, a recovery store or a commit receipt. */
export interface PreparedSkillTree {
  readonly userId: string;
  readonly skillId: string;
  readonly dir: string;
  readonly files: ReadonlyArray<SkillSnapshotFile>;
  readonly manifestHash: string;
  /** Complete byte/type/mode ownership of the frozen tree. */
  readonly ownershipHash: string;
  readonly admission: CustomSkillAdmissionFacts;
  dispose(): Promise<void>;
}

// The exported shape is not a scan permit: only objects returned by this
// module's real preparation have a private, immutable admission identity.
const preparedTreeProofs = new WeakMap<PreparedSkillTree, { tree: PreparedSkillTree; authoredManifestHash: string }>();

export interface PrepareSkillTreeInput {
  userId: string;
  skillId: string;
  files: ReadonlyArray<SkillSnapshotFileInput>;
  /** Frozen live `_meta.json` bytes read under the short baseline; absent for a
   *  creation that has no pre-image. */
  metadataJson?: string;
  extraMetadata?: Record<string, unknown>;
  escalateSkillShape?: boolean;
}

export interface ApplySkillTreeResult {
  ok: true;
  skillId: string;
  record: SkillVersionRecord;
  previousManifestHash?: string;
}

function finalSkillDir(userId: string, skillId: string): string {
  return path.join(userSkillsDir(userId), skillId);
}

function securityFromAdmission(
  admission: CustomAdmissionResult,
  payloadHash: string,
): SkillVersionSecurity {
  return {
    outcome: admission.outcome === 'restricted' ? 'restricted' : 'pass',
    payloadHash,
    ...(admission.scan?.scannerVersion ? { scannerVersion: admission.scan.scannerVersion } : {}),
    ...(admission.scan?.rulesetVersion ? { rulesetVersion: admission.scan.rulesetVersion } : {}),
    findingCount: admission.report?.violations?.length || 0,
    scannedAt: new Date().toISOString(),
  };
}

/** Deleting a tree requires ownership of ALL bytes, not just versioned files.
 * Unknown entries/read failures/symlinks are not evidence that deletion is safe.
 * This is synchronous so admission's synchronous skeleton/receipt writes can be
 * observed without adding an awaited gap or changing which content is scanned. */
export function skillTreeOwnershipHash(dir: string): string {
  const hash = createHash('sha256');
  let count = 0, bytes = 0;
  const walk = (file: string, relative: string): void => {
    const stat = syncFs.lstatSync(file);
    if (++count > 4096 || stat.isSymbolicLink()) throw new Error('skill tree ownership is unknown');
    if (stat.isDirectory()) {
      hash.update(JSON.stringify([relative, 'directory', stat.mode & 0o777]));
      for (const name of syncFs.readdirSync(file).sort()) walk(path.join(file, name), relative ? `${relative}/${name}` : name);
    } else if (stat.isFile()) {
      bytes += stat.size;
      if (bytes > 16 * 1024 * 1024) throw new Error('skill tree ownership is unknown');
      hash.update(JSON.stringify([relative, 'file', stat.mode & 0o777, stat.size]));
      hash.update(syncFs.readFileSync(file));
    } else throw new Error('skill tree ownership is unknown');
  };
  walk(dir, '');
  return hash.digest('hex');
}
function treeExists(dir: string): boolean {
  try {
    const stat = syncFs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('skill mutation path is not an owned directory');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
function assertOwnedTree(dir: string, expected: string | undefined): void {
  if (!expected || skillTreeOwnershipHash(dir) !== expected) throw new Error('skill edited or ownership unknown; recovery artifacts preserved');
}

function assertOwnedEnvelope(current: SkillVersionEnvelope, previous: SkillVersionEnvelope, nextRevisionId?: string): void {
  const previousIds = new Set(previous.records.map(record => record.revisionId));
  if (current.currentRevisionId !== previous.currentRevisionId && current.currentRevisionId !== nextRevisionId
    || current.records.some(record => !previousIds.has(record.revisionId) && record.revisionId !== nextRevisionId)
    || previous.records.some(record => !current.records.some(actual => JSON.stringify(actual) === JSON.stringify(record)))
    || JSON.stringify(current.retirement) !== JSON.stringify(previous.retirement)
      && !(nextRevisionId && current.currentRevisionId === nextRevisionId && current.retirement === undefined))
    throw new Error('skill version history changed; recovery artifacts preserved');
}

async function restoreTree(finalDir: string, backupDir: string, hadOriginal: boolean): Promise<void> {
  await fs.rm(finalDir, { recursive: true, force: true });
  if (hadOriginal) await fs.rename(backupDir, finalDir);
}

function assertCreationMarketplaceNamespace(input: ApplySkillTreeInput): void {
  if (input.requireAbsent && syncFs.existsSync(path.join(userMarketplaceSkillsDir(input.userId), input.skillId)))
    throw new Error('skill changed; marketplace target already exists');
}

/**
 * Prepare the authored candidate for one version mutation with NO cognition,
 * source, candidate, proposal or skill owner held. The real authored scan, the
 * original skeleton completion and the post-skeleton re-validation all happen
 * here, in an exclusive disposable copy, so no slow scanner/model work can run
 * inside those owners. The result only becomes authoritative when the original
 * owner re-reads it and copies it into the canonical journal stage.
 */
export async function prepareSkillTreeVersion(input: PrepareSkillTreeInput): Promise<PreparedSkillTree> {
  if (!safeId(input.userId) || !safeId(input.skillId)) throw new Error('invalid skill mutation owner');
  const target = snapshotSkillFiles(input.files);
  const dir = path.join(userSkillsDir(input.userId), `.cogseed-prepared-${input.skillId}-${randomUUID()}`);
  let disposed = false;
  let prepared: PreparedSkillTree | undefined;
  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    if (prepared) preparedTreeProofs.delete(prepared);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  };
  try {
    await fs.mkdir(dir, { recursive: true });
    await materializeSkillTree(dir, target.files);
    if (input.metadataJson !== undefined) {
      let metadata: unknown;
      try { metadata = JSON.parse(input.metadataJson); } catch { metadata = null; }
      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('invalid skill metadata');
      await fs.writeFile(path.join(dir, '_meta.json'), input.metadataJson, 'utf8');
    } else {
      await fs.rm(path.join(dir, '_meta.json'), { force: true });
    }
    if (input.extraMetadata && Object.keys(input.extraMetadata).length) {
      const metaFile = path.join(dir, '_meta.json');
      let currentMeta: Record<string, unknown> = {};
      try {
        const value = JSON.parse(await fs.readFile(metaFile, 'utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid skill metadata');
        currentMeta = value;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      await fs.writeFile(metaFile, JSON.stringify({ ...currentMeta, ...input.extraMetadata }, null, 2) + '\n', 'utf8');
    }
    // Exactly the bytes the authored scan will judge, plus the artifacts the
    // original skeleton completion is allowed to add.
    const authored = await captureSkillTree(dir);
    const authoredOwnership = skillTreeOwnershipHash(dir);
    let admittedOwnership: string | undefined;
    const allowedAdditions = new Set(listMissingSkillArtifacts(dir));
    const admission = await prepareCustomSkillAdmission(input.userId, input.skillId, dir, {
      escalateSkillShape: input.escalateSkillShape,
      localMutationObserver: {
        // Runs after the awaited scan and before any skeleton writes. This
        // includes ignored metadata, hidden entries, types and modes; a list
        // of allowed template paths alone cannot prove who authored them.
        before: () => assertOwnedTree(dir, authoredOwnership),
        after: () => { admittedOwnership = skillTreeOwnershipHash(dir); },
      },
    });
    if (admission.outcome === 'blocked' || admission.outcome === 'unknown' || !admission.payloadHash) {
      throw new Error(admission.outcome === 'unknown'
        ? 'skill security scan unavailable'
        : 'skill security scan rejected the version');
    }
    const frozen = await captureSkillTree(dir);
    // Nothing but the documented skeleton completion may differ between the
    // scanned authored tree and the frozen tree.
    const authoredHashes = new Map(authored.files.map(file => [file.path, file.contentHash]));
    for (const file of frozen.files) {
      const prior = authoredHashes.get(file.path);
      if (prior === undefined) {
        if (!allowedAdditions.has(file.path)) throw new Error('prepared skill tree gained unexpected content');
        continue;
      }
      if (prior !== file.contentHash) throw new Error('prepared skill tree changed during the authored scan');
    }
    for (const file of authored.files) {
      if (!frozen.files.some(actual => actual.path === file.path && actual.contentHash === file.contentHash))
        throw new Error('prepared skill tree lost authored content during admission');
    }
    // The caller's authored intent must still be the frozen content.
    for (const file of target.files) {
      if (!frozen.files.some(actual => actual.path === file.path && actual.contentHash === file.contentHash))
        throw new Error('prepared skill tree no longer matches the authored content');
    }
    for (const path of allowedAdditions) {
      if (!frozen.files.some(actual => actual.path === path)) throw new Error('prepared skill tree is missing a required artifact');
    }
    assertOwnedTree(dir, admittedOwnership);
    const ownershipHash = admittedOwnership!;
    if (skillPayloadHash(dir) !== admission.payloadHash) throw new Error('prepared skill admission payload changed');
    prepared = Object.freeze({ userId: input.userId, skillId: input.skillId, dir, files: frozen.files, manifestHash: frozen.manifestHash,
      ownershipHash, admission, dispose });
    preparedTreeProofs.set(prepared, { authoredManifestHash: target.manifestHash,
      tree: { ...prepared, files: structuredClone(frozen.files), admission: structuredClone(admission) } });
    return prepared;
  } catch (error) {
    await dispose();
    throw error;
  }
}

/**
 * Install or replace a custom Skill tree as one versioned transaction. The
 * directory swap is deliberately kept here instead of in Renderer/IPC so
 * every caller gets the same hash check, security gate, rollback, and cache
 * invalidation behavior.
 */
export async function applySkillTreeVersion(input: ApplySkillTreeInput): Promise<ApplySkillTreeResult> {
  if (!safeId(input.userId) || !safeId(input.skillId)) throw new Error('invalid skill mutation owner');
  const finalDir = finalSkillDir(input.userId, input.skillId);
  const lockKey = path.join(finalDir, '.cogseed-version-lock');
  const withOwners = <T>(work: () => Promise<T>): Promise<T> => {
    const locked = () => fileEditLock(lockKey).runExclusive(work);
    return input.withCommitOwner ? input.withCommitOwner(locked) : locked();
  };
  const commit = (candidate: ApplySkillTreeInput, initialGuardChecked = false): Promise<ApplySkillTreeResult> => {
    const proof = candidate.prepared && preparedTreeProofs.get(candidate.prepared);
    if (!proof || proof.tree.userId !== candidate.userId || proof.tree.skillId !== candidate.skillId
      || proof.authoredManifestHash !== snapshotSkillFiles(candidate.files).manifestHash)
      throw new Error('invalid prepared skill tree owner or authored identity');
    return withOwners(() => applySkillTreeVersionLocked({ ...candidate, prepared: proof.tree }, finalDir, initialGuardChecked));
  };
  if (!input.prepared) {
    // Preserve the generic input API, but never hold even the skill owner
    // across a scanner. Freeze the full live pre-image in a short read, then
    // let the original engine revalidate it under the same owner order.
    const baseline = await withOwners(async () => {
      if (await readMutationJournal(mutationJournalPath(input.userId, input.skillId), input.userId, input.skillId))
        throw new Error('skill mutation recovery required');
      await input.beforeMutation?.('before_swap');
      assertCreationMarketplaceNamespace(input);
      const skill = await skills.getCustomSkillForUser(input.userId, input.skillId);
      const exists = treeExists(finalDir);
      if (exists && (input.requireAbsent || !skill)) throw new Error('skill changed; target already exists or is incomplete');
      const snapshot = skill?.dir ? await captureSkillTree(skill.dir) : undefined;
      const ownership = snapshot ? skillTreeOwnershipHash(finalDir) : undefined;
      const envelope = await readSkillVersionEnvelope(input.userId, input.skillId);
      if (input.expectedManifestHash !== undefined && snapshot?.manifestHash !== input.expectedManifestHash)
        throw new Error('skill changed; generate the draft again');
      if (input.expectedTreeOwnershipHash !== undefined && ownership !== input.expectedTreeOwnershipHash)
        throw new Error('skill edited or ownership unknown; recovery artifacts preserved');
      if (input.expectedCurrentRevisionId !== undefined && (envelope.currentRevisionId ?? null) !== input.expectedCurrentRevisionId)
        throw new Error('skill version changed; refresh the history');
      const metaFile = path.join(finalDir, '_meta.json');
      const metadataJson = exists && syncFs.existsSync(metaFile) ? syncFs.readFileSync(metaFile, 'utf8') : undefined;
      return { exists, snapshot, ownership, revision: envelope.currentRevisionId ?? null, metadataJson };
    });
    const prepared = await prepareSkillTreeVersion({ userId: input.userId, skillId: input.skillId, files: input.files,
      ...(baseline.metadataJson === undefined ? {} : { metadataJson: baseline.metadataJson }), extraMetadata: input.extraMetadata });
    try {
      return await commit({ ...input, prepared,
        ...(baseline.snapshot ? { expectedManifestHash: input.expectedManifestHash ?? baseline.snapshot.manifestHash,
          expectedTreeOwnershipHash: input.expectedTreeOwnershipHash ?? baseline.ownership } : {}),
        expectedCurrentRevisionId: input.expectedCurrentRevisionId ?? baseline.revision,
        beforeMutation: async phase => {
          await input.beforeMutation?.(phase);
          if (phase === 'before_swap' && treeExists(finalDir) !== baseline.exists) throw new Error('skill changed during scan; generate the draft again');
        } }, true);
    } finally { await prepared.dispose(); }
  }
  return commit(input);
}

async function applySkillTreeVersionLocked(input: ApplySkillTreeInput & { prepared: PreparedSkillTree }, finalDir: string, initialGuardChecked = false): Promise<ApplySkillTreeResult> {
  if (await readMutationJournal(mutationJournalPath(input.userId, input.skillId), input.userId, input.skillId)) {
    throw new Error('skill mutation recovery required');
  }
  if (!initialGuardChecked) await input.beforeMutation?.('before_swap');
  assertCreationMarketplaceNamespace(input);
  const target = snapshotSkillFiles(input.files);
  const existingSkill = await skills.getCustomSkillForUser(input.userId, input.skillId);
  const directoryExists = await fs.lstat(finalDir).then(() => true, error => {
    if (error.code === 'ENOENT') return false; throw error;
  });
  if (directoryExists && (input.requireAbsent || !existingSkill)) {
    throw new Error('skill changed; target already exists or is incomplete');
  }
  const current = existingSkill?.dir ? await captureSkillTree(existingSkill.dir) : undefined;
  if (input.expectedManifestHash !== undefined
    && current?.manifestHash !== input.expectedManifestHash) {
    throw new Error('skill changed; generate the draft again');
  }
  if (input.expectedManifestHash !== undefined && !current) {
    throw new Error('skill changed; generate the draft again');
  }
  if (input.expectedTreeOwnershipHash !== undefined) assertOwnedTree(finalDir, input.expectedTreeOwnershipHash);
  const previousEnvelope = await readSkillVersionEnvelope(input.userId, input.skillId);
  if (input.expectedCurrentRevisionId !== undefined
    && (previousEnvelope.currentRevisionId ?? null) !== input.expectedCurrentRevisionId) {
    throw new Error('skill version changed; refresh the history');
  }

  const parent = path.dirname(finalDir);
  const token = randomUUID();
  const stageDir = path.join(parent, `.cogseed-stage-${input.skillId}-${token}`);
  const backupDir = path.join(parent, `.cogseed-backup-${input.skillId}-${token}`);
  const hadOriginal = Boolean(existingSkill?.dir);
  // The prepared tree is the real frozen target; the caller's authored files
  // are its pre-skeleton content.
  const committedManifestHash = input.prepared.manifestHash;
  const journal: SkillMutationJournal = {
    schemaVersion: 1,
    userId: input.userId,
    skillId: input.skillId,
    phase: 'staging',
    finalDir,
    stageDir,
    backupDir,
    hadOriginal,
    previousEnvelope,
    nextManifestHash: committedManifestHash,
    ...(hadOriginal ? { originalTreeHash: skillTreeOwnershipHash(finalDir) } : {}),
    ...(input.preserveCommittedVersion ? { preserveCommittedVersion: true, publicationSource: input.source } : {}),
  };
  await writeMutationJournal(journal);
  let swapped = false;
  let backedUp = false;
  let preserveEditedTree = false;
  let committedRecord: SkillVersionRecord | undefined;
  try {
    await fs.rm(stageDir, { recursive: true, force: true });
    await fs.mkdir(stageDir, { recursive: true });
    const prepared = input.prepared;
    if (prepared) {
      // The prepared tree was authored and scanned outside every owner. Verify
      // it is still that exact tree, then copy it into the canonical stage so
      // the disposable copy never becomes the authoritative journal artifact.
      assertOwnedTree(prepared.dir, prepared.ownershipHash);
      const stillPrepared = await captureSkillTree(prepared.dir);
      if (stillPrepared.manifestHash !== prepared.manifestHash) throw new Error('prepared skill tree changed before commit');
      await fs.cp(prepared.dir, stageDir, { recursive: true, force: true });
      const staged = await captureSkillTree(stageDir);
      if (staged.manifestHash !== prepared.manifestHash || skillTreeOwnershipHash(stageDir) !== prepared.ownershipHash)
        throw new Error('staged skill tree does not match the prepared tree');
      // The caller's authored intent must still be the committed content.
      for (const file of target.files) {
        if (!staged.files.some(actual => actual.path === file.path && actual.contentHash === file.contentHash))
          throw new Error('prepared skill tree no longer matches the authored content');
      }
      journal.ownedTreeHash = prepared.ownershipHash;
    }
    journal.phase = 'staged';
    await writeMutationJournal(journal);

    await input.beforeMutation?.('before_swap');
    assertCreationMarketplaceNamespace(input);
    // An external editor need not participate in the process-local mutex.
    const live = await skills.getCustomSkillForUser(input.userId, input.skillId);
    const actual = live?.dir ? await captureSkillTree(live.dir) : undefined;
    const envelope = await readSkillVersionEnvelope(input.userId, input.skillId);
    const existsNow = await fs.lstat(finalDir).then(() => true, error => {
      if (error.code === 'ENOENT') return false; throw error;
    });
    if (actual?.manifestHash !== current?.manifestHash || existsNow !== directoryExists
      || envelope.currentRevisionId !== previousEnvelope.currentRevisionId) {
      throw new Error('skill changed during scan; generate the draft again');
    }
    if (hadOriginal) {
      assertOwnedTree(finalDir, journal.originalTreeHash);
    }
    assertOwnedTree(stageDir, journal.ownedTreeHash);
    // Persist the rollback identity before either rename can take effect.
    await writeMutationJournal(journal);
    if (hadOriginal) {
      await fs.rename(finalDir, backupDir);
      backedUp = true;
    }
    journal.phase = 'backed_up';
    await writeMutationJournal(journal);
    await fs.rename(stageDir, finalDir);
    swapped = true;
    journal.phase = 'swapped';
    journal.nextManifestHash = committedManifestHash;
    await writeMutationJournal(journal);

    // Model-free receipt over exactly the same privately registered scan tree.
    assertOwnedTree(finalDir, journal.ownedTreeHash);
    if (skillPayloadHash(finalDir) !== prepared.admission.payloadHash)
      throw new Error('swapped skill tree does not match the scanned authored content');
    const admission: CustomAdmissionResult = { ...prepared.admission,
      receipt: writeAdmissionReceipt(input.userId, input.skillId, prepared.admission, finalDir) };
    await writeMutationJournal(journal);
    if (admission.outcome === 'blocked' || admission.outcome === 'unknown' || !admission.receipt) {
      throw new Error(admission.outcome === 'unknown'
        ? 'skill security receipt unavailable'
        : 'skill security admission rejected the version');
    }
    await input.beforeMutation?.('after_swap');
    assertCreationMarketplaceNamespace(input);
    const finalSnapshot = await captureSkillTree(finalDir);
    if (input.preserveCommittedVersion && target.files.some(file =>
      !finalSnapshot.files.some(actual => actual.path === file.path && actual.contentHash === file.contentHash))) {
      preserveEditedTree = true;
      throw new Error('skill authored content changed during admission; recovery artifacts preserved');
    }
    assertCreationMarketplaceNamespace(input);
    assertOwnedTree(finalDir, journal.ownedTreeHash);
    const record = await appendFullSkillVersion(input.userId, input.skillId, {
      operation: input.operation,
      files: finalSnapshot.files,
      note: input.note,
      source: input.source,
      isCurrent: input.isCurrent,
      security: securityFromAdmission(admission, finalSnapshot.manifestHash),
      expectedCurrentRevisionId: input.expectedCurrentRevisionId,
      treeOwnershipHash: journal.ownedTreeHash,
    });
    committedRecord = record;
    journal.phase = 'version_committed';
    journal.nextRevisionId = record.revisionId;
    journal.nextManifestHash = record.manifestHash;
    await writeMutationJournal(journal);
    journal.phase = 'metadata_pending';
    await writeMutationJournal(journal);
    await input.onVersionCommitted?.(record);
    journal.phase = 'metadata_committed';
    await writeMutationJournal(journal);
    await fs.rm(backupDir, { recursive: true, force: true });
    skills.invalidateSkillCachesForEditForUser(input.userId);
    await removeMutationJournal(input.userId, input.skillId);
    log.info(`skill.version.${input.operation}`, {
      skill_id: input.skillId,
      version: record.version,
      file_count: record.files?.length || 0,
      result: 'success',
    });
    return {
      ok: true,
      skillId: input.skillId,
      record,
      ...(current ? { previousManifestHash: current.manifestHash } : {}),
    };
  } catch (error) {
    if (preserveEditedTree) throw error;
    if (input.preserveCommittedVersion && !committedRecord && swapped) {
      // An append can commit and lose its response. Resolve the durable
      // source binding rather than interpreting that exception as rollback.
      const envelope = await readSkillVersionEnvelope(input.userId, input.skillId);
      committedRecord = envelope.records.find(record => !previousEnvelope.records.some(prior => prior.revisionId === record.revisionId)
        && JSON.stringify(record.source) === JSON.stringify(input.source));
    }
    if (committedRecord && input.preserveCommittedVersion) {
      journal.nextRevisionId = committedRecord.revisionId;
      journal.nextManifestHash = committedRecord.manifestHash;
      journal.phase = 'version_committed';
      await writeMutationJournal(journal).catch(() => {});
      // Do not roll back durable bytes because a later metadata/response write
      // failed. Retry resolves this exact version before touching candidate text.
      skills.invalidateSkillCachesForEditForUser(input.userId);
      throw error;
    }
    // Every rollback path checks ownership, including authority/scan errors
    // that happened before the success-path authored-content comparison.
    if (swapped || backedUp) {
      assertOwnedEnvelope(await readSkillVersionEnvelope(input.userId, input.skillId), previousEnvelope, committedRecord?.revisionId);
      if (treeExists(finalDir)) assertOwnedTree(finalDir, journal.ownedTreeHash);
      if (hadOriginal) {
        if (!treeExists(backupDir)) throw new Error('skill original backup unavailable; recovery artifacts preserved');
        assertOwnedTree(backupDir, journal.originalTreeHash);
      }
    }
    let restored = true;
    if (swapped || backedUp) {
      try { await restoreTree(finalDir, backupDir, hadOriginal); }
      catch { restored = false; }
    }
    if (restored) {
      if (swapped) await writeJson(skillVersionsPath(input.userId, input.skillId), previousEnvelope);
      await fs.rm(stageDir, { recursive: true, force: true });
      await fs.rm(backupDir, { recursive: true, force: true });
      await removeMutationJournal(input.userId, input.skillId);
    }
    // A failed restore retains its backup, stage and journal for recovery.
    log.warn('skill version mutation failed', {
      skill_id: input.skillId,
      operation: input.operation,
      result: 'failed',
      error: error instanceof Error ? error.message : 'unknown',
    });
    throw error;
  }
}

/** A created package has no pre-image. Retire by moving the exact published
 * tree into local recovery storage, preserving user chats and all package bytes.
 * The deterministic archive is the durable actual-action receipt after a crash;
 * replay never deletes or rewrites a subsequently installed/edited live tree. */
export async function retireCreatedSkillTreeVersion(input: {
  userId: string; skillId: string; proposalId: string; promoted: SkillVersionRecord; reason: string; receiptsOnly?: boolean;
}): Promise<boolean> {
  const { userId, skillId, proposalId, promoted } = input;
  if (!safeId(userId) || !safeId(skillId) || !safeId(proposalId)
    || promoted.operation !== 'install' || promoted.source.kind !== 'skill_evolution' || promoted.source.proposalId !== proposalId
    || promoted.source.evolutionPhase !== 'promotion' || !/^[a-f0-9]{64}$/.test(promoted.treeOwnershipHash || '')) throw new Error('invalid skill creation retirement');
  const finalDir = finalSkillDir(userId, skillId);
  const archiveDir = path.join(userLocalRoot(userId), 'skills', 'retired-evolutions', skillId, proposalId);
  return fileEditLock(path.join(finalDir, '.cogseed-version-lock')).runExclusive(async () => {
    if (await readMutationJournal(mutationJournalPath(userId, skillId), userId, skillId)) throw new Error('skill mutation recovery required');
    const envelope = await readSkillVersionEnvelope(userId, skillId);
    const actual = envelope.records.find(record => record.revisionId === promoted.revisionId);
    if (!actual || JSON.stringify(actual) !== JSON.stringify(promoted)) throw new Error('actual creation receipt changed');
    if (treeExists(archiveDir)) {
      assertOwnedTree(archiveDir, promoted.treeOwnershipHash);
    } else {
      if (input.receiptsOnly) return false;
      if (envelope.currentRevisionId !== promoted.revisionId) throw new Error('skill changed since creation');
      if (!treeExists(finalDir)) throw new Error('created skill tree unavailable');
      // No awaited gap between ownership validation and the rename.
      syncFs.mkdirSync(path.dirname(archiveDir), { recursive: true });
      assertOwnedTree(finalDir, promoted.treeOwnershipHash);
      syncFs.renameSync(finalDir, archiveDir);
      skills.invalidateSkillCachesForEditForUser(userId);
    }
    await markSkillVersionRetired(userId, skillId, { at: new Date().toISOString(), reason: input.reason.slice(0, 2_000),
      proposalId, revisionId: promoted.revisionId, treeOwnershipHash: promoted.treeOwnershipHash });
    skills.invalidateSkillCachesForEditForUser(userId);
    return true;
  });
}

const mutationPhases = new Set(['staging', 'staged', 'backed_up', 'swapped', 'version_committed', 'metadata_pending', 'metadata_committed']);
const manifestHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function validEnvelope(value: unknown, skillId: string): value is SkillVersionEnvelope {
  if (!value || typeof value !== 'object') return false;
  const envelope = value as SkillVersionEnvelope;
  if (envelope.schemaVersion !== 2 || envelope.skillId !== skillId || !Array.isArray(envelope.records)
    || envelope.currentRevisionId !== undefined && typeof envelope.currentRevisionId !== 'string'
    || envelope.legacy !== undefined && typeof envelope.legacy !== 'boolean') return false;
  const revisions = new Set<string>();
  for (const record of envelope.records) {
    if (!record || typeof record.revisionId !== 'string' || !record.revisionId || revisions.has(record.revisionId)
      || typeof record.version !== 'string' || !record.version || !Number.isFinite(Date.parse(record.at))
      || !record.source || typeof record.source !== 'object' || !record.security || typeof record.security !== 'object') return false;
    revisions.add(record.revisionId);
    if (record.files !== undefined) {
      try { if (snapshotSkillFiles(record.files).manifestHash !== record.manifestHash) return false; }
      catch { return false; }
    } else if (record.manifestHash !== undefined) return false;
  }
  return envelope.currentRevisionId === undefined || revisions.has(envelope.currentRevisionId);
}
function validateMutationJournal(value: unknown, userId: string, skillId: string): SkillMutationJournal {
  const bad = (): never => { throw new Error('invalid or unsupported skill mutation journal; recovery artifacts preserved'); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return bad();
  const journal = value as SkillMutationJournal;
  if (journal.schemaVersion !== 1 || journal.userId !== userId || journal.skillId !== skillId
    || !safeId(userId) || !safeId(skillId) || !mutationPhases.has(journal.phase) || typeof journal.hadOriginal !== 'boolean'
    || journal.preserveCommittedVersion !== undefined && typeof journal.preserveCommittedVersion !== 'boolean'
    || !validEnvelope(journal.previousEnvelope, skillId)) return bad();
  const finalDir = finalSkillDir(userId, skillId), parent = path.dirname(finalDir);
  if (journal.finalDir !== finalDir || typeof journal.stageDir !== 'string' || typeof journal.backupDir !== 'string') return bad();
  const stageToken = path.basename(journal.stageDir).slice(`.cogseed-stage-${skillId}-`.length);
  if (!safeId(stageToken) || journal.stageDir !== path.join(parent, `.cogseed-stage-${skillId}-${stageToken}`)
    || journal.backupDir !== path.join(parent, `.cogseed-backup-${skillId}-${stageToken}`)) return bad();
  for (const hash of [journal.ownedTreeHash, journal.originalTreeHash, journal.nextManifestHash]) {
    if (hash !== undefined && !manifestHash(hash)) return bad();
  }
  if (journal.hadOriginal ? !manifestHash(journal.originalTreeHash) : journal.originalTreeHash !== undefined) return bad();
  if (!manifestHash(journal.nextManifestHash) || journal.phase !== 'staging' && !manifestHash(journal.ownedTreeHash)) return bad();
  if (journal.nextRevisionId !== undefined && (typeof journal.nextRevisionId !== 'string' || !journal.nextRevisionId)) return bad();
  if (['swapped', 'version_committed', 'metadata_pending', 'metadata_committed'].includes(journal.phase) && !manifestHash(journal.nextManifestHash)) return bad();
  const committedPhase = ['version_committed', 'metadata_pending', 'metadata_committed'].includes(journal.phase);
  if (committedPhase ? !journal.nextRevisionId : journal.nextRevisionId !== undefined) return bad();
  if (journal.preserveCommittedVersion) {
    const source = journal.publicationSource;
    try { if (source) normalizeSkillCandidateSourceSnapshot(source); } catch { return bad(); }
    const formation = source && source.evolutionMode === undefined && source.evolutionPhase === undefined
      && source.kind === 'skill_evolution' && /^rd_[A-Za-z0-9_-]{8,64}$/.test(source.runId || '');
    const evolution = source && ['human', 'kstar', 'bot_envelope'].includes(source.evolutionMode || '')
      && ['promotion', 'rollback'].includes(source.evolutionPhase || '')
      && (source.evolutionMode !== 'bot_envelope' || safeId(source.envelopeId))
      && (safeId(source.baseRevisionId) || source.evolutionPhase === 'promotion' && source.baseRevisionId === undefined && !journal.hadOriginal)
      && (source.evolutionPhase === 'promotion' ? source.kind === 'skill_evolution' : source.kind === 'rollback');
    if (!source || !safeId(source.proposalId) || !manifestHash(source.draftHash)
      || !(formation || evolution) || !manifestHash(journal.nextManifestHash)) return bad();
  } else if (journal.publicationSource !== undefined) return bad();
  return journal;
}
async function readMutationJournal(file: string, userId: string, skillId: string): Promise<SkillMutationJournal | undefined> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('invalid skill mutation journal file; recovery artifacts preserved');
  // Once present, ANY read failure (even a disappearing file) is unresolved.
  const bytes = await fs.readFile(file, 'utf8');
  return validateMutationJournal(JSON.parse(bytes), userId, skillId);
}

/** Recover only journals and staging directories created by this mutation
 * service. Recovery is idempotent: a committed tree is finalized; anything
 * else is restored from its validated backup and prior version envelope. */
export async function recoverSkillVersionMutations(userId: string, skillId?: string): Promise<{ finalized: number; restored: number; removed: number }> {
  if (!safeId(userId) || skillId !== undefined && !safeId(skillId)) throw new Error('invalid skill mutation owner');
  const dir = mutationJournalDir(userId);
  let names: string[];
  try { names = await fs.readdir(dir); }
  catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return { finalized: 0, restored: 0, removed: 0 };
    throw error;
  }
  let finalized = 0;
  let restored = 0;
  let removed = 0;
  for (const name of names.filter((item) => item.endsWith('.json') && (skillId === undefined || item === `${skillId}.json`))) {
    const file = path.join(dir, name);
    const journalSkillId = name.slice(0, -5);
    if (!safeId(journalSkillId)) throw new Error('invalid skill mutation journal namespace; recovery artifacts preserved');
    const finalDir = finalSkillDir(userId, journalSkillId);
    await fileEditLock(path.join(finalDir, '.cogseed-version-lock')).runExclusive(async () => {
      // Read fresh under the same owner as new mutation admission.
      const journal = await readMutationJournal(file, userId, journalSkillId);
      if (!journal) return;
      for (const dir of [finalDir, journal.stageDir, journal.backupDir]) treeExists(dir);
      if (!journal.hadOriginal && treeExists(journal.backupDir)) {
        throw new Error('skill mutation journal original selector contradicts backup; recovery artifacts preserved');
      }
      // A syntactically valid revision/hash/source tuple must also describe the
      // same immutable version before it can select finalization or rollback.
      const recordedVersions = await readSkillVersionEnvelope(userId, journal.skillId);
      if (journal.nextRevisionId) {
        const recorded = recordedVersions.records.find(record => record.revisionId === journal.nextRevisionId);
        if (!recorded || recorded.manifestHash !== journal.nextManifestHash
          || journal.preserveCommittedVersion && JSON.stringify(recorded.source) !== JSON.stringify(journal.publicationSource)) {
          throw new Error('skill mutation journal committed binding is invalid; recovery artifacts preserved');
        }
      }
      let committed = false;
      if (journal.preserveCommittedVersion && journal.publicationSource) {
        const envelope = await readSkillVersionEnvelope(userId, journal.skillId);
        const record = envelope.records.find(row => JSON.stringify(row.source) === JSON.stringify(journal.publicationSource));
        if (record) { journal.nextRevisionId = record.revisionId; journal.nextManifestHash = record.manifestHash; }
      }
      if (journal.nextManifestHash && journal.nextRevisionId) {
        try {
          const current = await captureSkillTree(finalDir);
          const envelope = await readSkillVersionEnvelope(userId, journal.skillId);
          committed = journal.preserveCommittedVersion
            ? envelope.records.some(record => record.revisionId === journal.nextRevisionId && record.manifestHash === journal.nextManifestHash)
            : current.manifestHash === journal.nextManifestHash && envelope.currentRevisionId === journal.nextRevisionId;
        } catch { committed = false; }
      }
      if (committed) {
        await fs.rm(journal.stageDir, { recursive: true, force: true }).catch(() => {});
        await fs.rm(journal.backupDir, { recursive: true, force: true }).catch(() => {});
        await fs.rm(file, { force: true });
        try {
          const bindings = await import('../cognition/skill-binding-service');
          const envelope = await readSkillVersionEnvelope(userId, journal.skillId);
          if (journal.publicationSource?.evolutionMode !== undefined) {
            // A historical evolution commit reconciles its receipt, not current
            // bindings. This actual refresh still runs under the mutation owner.
            const committed = recordedVersions.records.find(row => row.revisionId === journal.nextRevisionId);
            const current = envelope.records.find(row => row.revisionId === envelope.currentRevisionId);
            if (current && committed && current.revisionId === journal.nextRevisionId
              && current.version === committed.version && current.manifestHash === journal.nextManifestHash
              && JSON.stringify(current.source) === JSON.stringify(journal.publicationSource)
              && current.treeOwnershipHash === journal.ownedTreeHash
              && skillTreeOwnershipHash(finalDir) === current.treeOwnershipHash) {
              await bindings.refreshBindingsForSkill(userId, journal.skillId, current.version, current.revisionId, current.manifestHash!);
            }
          } else {
            // Preserve existing formation/generic recovery semantics.
            const record = envelope.records[0];
            if (record?.manifestHash) await bindings.refreshBindingsForSkill(userId, journal.skillId, record.version, record.revisionId, record.manifestHash);
          }
        } catch { /* binding repair is best effort; next asset read can retry */ }
        finalized += 1;
        return;
      }
      if (journal.preserveCommittedVersion) {
        const envelope = await readSkillVersionEnvelope(userId, journal.skillId);
        if (journal.nextRevisionId && envelope.records.some(record => record.revisionId === journal.nextRevisionId)) {
          throw new Error('committed skill tree is unavailable; recovery cannot rewrite it');
        }
      }
      const liveExists = treeExists(finalDir), backupExists = treeExists(journal.backupDir);
      const afterSwap = ['swapped', 'version_committed', 'metadata_pending', 'metadata_committed'].includes(journal.phase);
      if (liveExists) {
        if (afterSwap || backupExists || !journal.hadOriginal) assertOwnedTree(finalDir, journal.ownedTreeHash);
        else assertOwnedTree(finalDir, journal.originalTreeHash);
      }
      if (backupExists && journal.originalTreeHash) assertOwnedTree(journal.backupDir, journal.originalTreeHash);
      if (journal.hadOriginal && (afterSwap || backupExists) && !backupExists) {
        throw new Error('skill original backup unavailable; recovery artifacts preserved');
      }
      assertOwnedEnvelope(await readSkillVersionEnvelope(userId, journal.skillId), journal.previousEnvelope, journal.nextRevisionId);
      // Only an explicitly validated phase/ownership record may restore a tree.
      // Hash-less legacy journals are preserved by validation, without migration.
      if (backupExists) {
        if (liveExists) await fs.rm(finalDir, { recursive: true, force: true });
        await fs.rename(journal.backupDir, finalDir);
      } else if (!journal.hadOriginal && liveExists) {
        await fs.rm(finalDir, { recursive: true, force: true });
      }
      await writeJson(skillVersionsPath(userId, journal.skillId), journal.previousEnvelope);
      await fs.rm(journal.stageDir, { recursive: true, force: true });
      await fs.rm(journal.backupDir, { recursive: true, force: true });
      await fs.rm(file, { force: true });
      restored += 1;
    });
  }
  return { finalized, restored, removed };
}
