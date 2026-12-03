/**
 * Durable formation intent, not a dispatcher. Cloud stores the immutable
 * reference binding and submission outcome; the local lease fences hosts on
 * this machine only. A dead host is NOT evidence that enqueue never happened.
 * Prepared/unknown can only recover via the receiver's bound receipt. Only
 * prepared_not_dispatched proves no publication, and may re-enter admission.
 *
 * Lease publication uses a fully written hard link, so readers never see a
 * partially initialized owner. Dead-owner eviction has an exclusive per-token
 * fence: two stale readers cannot unlink a newer claimant. Recovery fences
 * use the same ownership protocol, so a dead reaper is itself recoverable;
 * elapsed time alone never permits stealing a live or malformed lease.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { userLocalRoot } from '../../paths';
import { safeId, writeJson } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { readKstarJsonRecord } from './episode-store';
import { kstarRecordPath } from './paths';

export interface FormationSubmissionBinding {
  referenceId: string;
  idempotencyKey: string;
  referenceHash: string;
}
export interface FormationConsumerState {
  status: 'pending' | 'held' | 'linked';
  reason: 'intake_pending' | 'origin_missing' | 'continuation_origin_unsettled' | 'host_binding_invalid'
    | 'origin_stale_or_foreign' | 'runtime_evidence_pending' | 'runtime_binding_invalid' | 'runtime_binding_changed'
    | 'episode_pending' | 'episode_binding_invalid' | 'review_confirmation_pending' | 'review_unusable'
    | 'evolution_card_pending' | 'candidate_receipt_pending' | 'candidate_receipt_verified' | 'candidate_receipt_suppressed' | 'skill_receipt_dependency'
    | 'source_revision_changed' | 'source_unavailable_or_changed' | 'candidate_receipt_binding_invalid' | 'candidate_scope_mismatch';
  draftAuthorized: boolean;
  runtimeRunId?: string;
  episodeId?: string;
  cardId?: string;
  reviewId?: string;
  captureKey?: string;
  sourceRevision?: string;
  candidateId?: string;
  payloadDigest?: string;
}
const pendingReasons = ['intake_pending', 'runtime_evidence_pending', 'episode_pending', 'review_confirmation_pending',
  'evolution_card_pending', 'candidate_receipt_pending', 'skill_receipt_dependency'];
const heldReasons = ['origin_missing', 'continuation_origin_unsettled', 'host_binding_invalid', 'origin_stale_or_foreign',
  'runtime_binding_invalid', 'runtime_binding_changed', 'episode_binding_invalid', 'review_unusable', 'source_revision_changed',
  'source_unavailable_or_changed', 'candidate_receipt_binding_invalid', 'candidate_scope_mismatch'];
function validateConsumer(value: unknown): asserts value is FormationConsumerState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('malformed formation consumer');
  const c = value as FormationConsumerState;
  const keys = ['status', 'reason', 'draftAuthorized', 'runtimeRunId', 'episodeId', 'cardId', 'reviewId', 'captureKey', 'sourceRevision', 'candidateId', 'payloadDigest'];
  if (Object.keys(c).some(key => !keys.includes(key)) || typeof c.draftAuthorized !== 'boolean'
    || !(c.status === 'pending' ? pendingReasons : c.status === 'held' ? heldReasons : c.status === 'linked' ? ['candidate_receipt_verified', 'candidate_receipt_suppressed'] : []).includes(c.reason))
    throw new Error('malformed formation consumer');
  for (const field of ['runtimeRunId', 'episodeId', 'cardId', 'reviewId', 'captureKey', 'candidateId'] as const)
    if (field in c && (typeof c[field] !== 'string' || !safeId(c[field]))) throw new Error('malformed formation consumer identity');
  for (const field of ['sourceRevision', 'payloadDigest'] as const)
    if (field in c && (typeof c[field] !== 'string' || !/^[a-f0-9]{64}$/.test(c[field]!))) throw new Error('malformed formation consumer digest');
  if (c.runtimeRunId !== undefined && c.episodeId !== `kse-${c.runtimeRunId}`
    || c.episodeId !== undefined && c.runtimeRunId === undefined
    || (c.captureKey === undefined) !== (c.sourceRevision === undefined)
    || c.captureKey !== undefined && (!c.cardId || !c.reviewId)
    || c.status === 'linked' && (!c.runtimeRunId || !c.cardId || !c.reviewId || !c.captureKey || !c.sourceRevision || !c.candidateId || !c.payloadDigest)
    || c.status !== 'linked' && (c.candidateId !== undefined || c.payloadDigest !== undefined)) throw new Error('malformed formation consumer binding');
}
export type FormationSubmissionState = FormationSubmissionBinding & { consumer?: FormationConsumerState } & (
  | { phase: 'prepared' }
  | { phase: 'prepared_not_dispatched' }
  | { phase: 'accepted'; draftId: string }
  | { phase: 'unknown'; reason: string }
);
export interface FormationSubmissionLease {
  assertOwned(): Promise<void>;
  release(): Promise<void>;
}
const COLLECTION = 'formation-submissions';
// A release proof requires the real live lease of this user/reference, not a
// caller-supplied boolean or an unrelated lease with an assertOwned method.
const leasePaths = new WeakMap<FormationSubmissionLease, string>();
function recordId(referenceId: string): string {
  if (typeof referenceId !== 'string' || !referenceId.startsWith('fref:') || !referenceId.slice(5).trim()) {
    throw new Error('invalid formation submission reference');
  }
  return `fsub-${createHash('sha256').update(referenceId).digest('hex')}`;
}
export function formationSubmissionPath(userId: string, referenceId: string): string {
  return kstarRecordPath(userId, COLLECTION, recordId(referenceId));
}
export function formationSubmissionLeasePath(userId: string, referenceId: string): string {
  if (!safeId(userId)) throw new Error('invalid formation submission user');
  return path.join(userLocalRoot(userId), 'kstar', 'formation-leases', `${recordId(referenceId)}.lease`);
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}
export function formationReferenceHash(reference: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(reference))).digest('hex');
}
function validate(value: unknown): asserts value is FormationSubmissionState {
  if (!value || typeof value !== 'object') throw new Error('malformed formation submission');
  const state = value as FormationSubmissionState;
  recordId(state.referenceId);
  if ('consumer' in state) {
    validateConsumer(state.consumer);
    if (state.phase !== 'accepted') throw new Error('formation consumer requires accepted intake');
  }
  if (state.idempotencyKey !== state.referenceId || !/^[a-f0-9]{64}$/.test(state.referenceHash)
    || !['prepared', 'prepared_not_dispatched', 'accepted', 'unknown'].includes(state.phase)
    || (state.phase === 'accepted' && (typeof state.draftId !== 'string' || !state.draftId.trim()))
    || (state.phase === 'unknown' && (typeof state.reason !== 'string' || !state.reason))) {
    throw new Error('malformed formation submission');
  }
}
export async function readFormationSubmission(userId: string, referenceId: string): Promise<FormationSubmissionState | null> {
  const raw = await readKstarJsonRecord(userId, COLLECTION, recordId(referenceId));
  if (!raw) return null;
  validate(raw);
  if (raw.referenceId !== referenceId) throw new Error('formation submission binding conflict');
  return raw;
}
/** Caller holds the per-reference host lease for the entire submit operation. */
export async function writeFormationSubmission(
  userId: string, state: FormationSubmissionState, lease?: FormationSubmissionLease,
): Promise<void> {
  validate(state);
  const file = formationSubmissionPath(userId, state.referenceId);
  await fileEditLock(file).runExclusive(async () => {
    const existing = await readFormationSubmission(userId, state.referenceId);
    if (existing && (existing.idempotencyKey !== state.idempotencyKey || existing.referenceHash !== state.referenceHash
      || (existing.phase === 'accepted' && (state.phase !== 'accepted' || state.draftId !== existing.draftId))
      || (existing.phase === 'unknown' && state.phase !== 'unknown' && state.phase !== 'accepted'))) {
      throw new Error('formation submission binding/receipt conflict');
    }
    if (state.phase === 'prepared_not_dispatched') {
      if (existing?.phase !== 'prepared' || !lease
        || leasePaths.get(lease) !== formationSubmissionLeasePath(userId, state.referenceId)) {
        throw new Error('formation submission release proof conflict');
      }
      await lease.assertOwned();
    }
    if (existing?.consumer && state.consumer) {
      for (const field of ['runtimeRunId', 'episodeId', 'captureKey', 'sourceRevision'] as const) {
        if (existing.consumer[field] !== undefined && existing.consumer[field] !== state.consumer[field])
          throw new Error('formation consumer immutable binding conflict');
      }
    }
    await writeJson(file, { ...state, ...(existing?.consumer && !state.consumer ? { consumer: existing.consumer } : {}), schemaVersion: 1, ownerId: userId, id: recordId(state.referenceId) });
    // writeJson provides atomic replacement. Sync intent bytes before any
    // enqueue, and sync its directory on POSIX so rename survives host failure.
    // Windows rejects fsync on a read-only handle (EPERM), so open for write;
    // the directory sync below is POSIX-only for the same platform reason.
    const handle = await fs.open(file, 'r+');
    try { await handle.sync(); } finally { await handle.close(); }
    if (process.platform !== 'win32') {
      const directory = await fs.open(path.dirname(file), 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    }
  });
}
interface Owner { token: string; pid: number }
function isCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException)?.code === code;
}
async function readOwner(file: string): Promise<Owner | null> {
  try {
    const owner = JSON.parse(await fs.readFile(file, 'utf8')) as Owner;
    if (!/^[a-f0-9]{32}$/.test(owner.token) || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) {
      throw new Error('malformed formation lease');
    }
    return owner;
  } catch (error) {
    if (isCode(error, 'ENOENT')) return null;
    throw error;
  }
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    // Unknown OS errors cannot prove death.
    return !isCode(error, 'ESRCH');
  }
}
async function acquireLocalLease(file: string): Promise<FormationSubmissionLease | null> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const owner: Owner = { token: randomBytes(16).toString('hex'), pid: process.pid };
  const candidate = `${file}.${owner.token}`;
  const handle = await fs.open(candidate, 'wx', 0o600);
  try {
    try { await handle.writeFile(JSON.stringify(owner)); await handle.sync(); } finally { await handle.close(); }
    for (let attempt = 0; attempt < 2; attempt++) {
      try { await fs.link(candidate, file); break; } catch (error) {
        if (!isCode(error, 'EEXIST')) throw error;
        const current = await readOwner(file);
        if (!current) { if (attempt === 0) continue; return null; }
        if (alive(current.pid) || attempt > 0) return null;
        // Serialize deletion of this exact dead token. Delayed stale readers
        // must re-read under this fence before unlinking the canonical name.
        // The fence is itself a lease, so a reaper that crashes can be safely
        // recovered by the same protocol without deleting any live claimant.
        const reaper = await acquireLocalLease(`${file}.reaped-${current.token}`);
        if (!reaper) return null;
        try {
          await reaper.assertOwned();
          if ((await readOwner(file))?.token === current.token) await fs.unlink(file);
        } finally { await reaper.release(); }
      }
    }
  } finally { await fs.unlink(candidate); }
  let released = false;
  const assertOwned = async () => {
    if (released || (await readOwner(file))?.token !== owner.token) throw new Error('formation submission lease lost');
  };
  await assertOwned();
  return {
    assertOwned,
    async release() {
      if (released) return;
      await assertOwned();
      released = true;
      await fs.unlink(file);
    },
  };
}


/** Non-waiting local claim. Busy/live, corrupt or unreadable state never grants work. */
export async function acquireFormationSubmissionLease(userId: string, referenceId: string): Promise<FormationSubmissionLease | null> {
  const file = formationSubmissionLeasePath(userId, referenceId);
  const lease = await acquireLocalLease(file);
  if (lease) leasePaths.set(lease, file);
  return lease;
}
