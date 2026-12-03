/**
 * Production draft-only intake. Main is the only writer. Settings, task state,
 * active instance and user intake are fenced through their owning locks until
 * the single atomic daily-record publication. A row IS its quota reservation
 * and receipt: there is no second counter/index write to lose after a crash.
 *
 * UTC calendar days are quota windows; historical receipts remain authoritative
 * across midnight. Recovery scans daily ledgers strictly (no skip-on-corruption).
 * No model, scheduler, permanent knowledge write or cognition-boundary bypass.
 * Local claims do not provide a cross-machine cloud transaction.
 */
import { executionMatchesHostRequest } from './execution-contract';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { writeJson } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { readRecallCaptureSettings, withRecallAutoApprovalLock } from '../recall/capture-settings';
import { readCogSeedTask } from '../cogseed_backend/task-store';
import { cogseedTaskFile } from '../cogseed_backend/paths';
import type { CogSeedTaskRecord } from '../cogseed_backend/types';
import { readCurrentAuthorization, type AuthorizationAdapterDeps } from './authorization-adapter';
import {
  loadFormationReference, type FormationAtomicEnqueueInput, type FormationAtomicEnqueueResult,
  type FormationDispatchRefusal, type FormationReferenceRecord,
  type FormationSubmitDeps,
} from './formation-adapter';
import { acquireFormationSubmissionLease, formationReferenceHash } from './formation-submission-store';
import { readKstarJsonRecord } from './episode-store';
import { activeInstanceRecordId, ACTIVE_INSTANCE_COLLECTION, readActiveExecutionInstance } from './execution-instance-store';
import { kstarRecordPath } from './paths';
import { executionRunIdForRequest } from './execution-instance-service';
import type { KstarJsonRecord } from './types';

const COLLECTION = 'formation-intake';
type Receipt = Extract<FormationAtomicEnqueueResult, { status: 'accepted' }>['receipt'];
export interface ProductionFormationDraft {
  status: 'queued';
  writeLimit: 'draft_only';
  referenceId: string;
  instanceId: string;
  observationRefs: string[];
  /** Full observations remain in the immutable reference; this preview is bounded. */
  observationCount: number;
  evidenceRefs: string[];
  acceptedAt: string;
  receipt: Receipt;
}
interface IntakeLedger extends KstarJsonRecord {
  day: string;
  drafts: ProductionFormationDraft[];
}
const dayNow = () => new Date().toISOString().slice(0, 10);
function dayId(day: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day + 'T00:00:00Z'))
    || new Date(day + 'T00:00:00Z').toISOString().slice(0, 10) !== day) throw new Error('invalid formation quota day');
  return `day-${day}`;
}
function ledgerFile(userId: string, day: string): string { return kstarRecordPath(userId, COLLECTION, dayId(day)); }
function checkOwner(expected: string, actual: string): void {
  if (expected !== actual) throw new Error('formation receiver owner mismatch');
}
function validateLedger(raw: KstarJsonRecord, day: string): IntakeLedger {
  if (raw.day !== day || raw.id !== dayId(day) || !Array.isArray(raw.drafts) || raw.drafts.length > 1000) {
    throw new Error('malformed formation intake ledger');
  }
  const ids = new Set<string>();
  for (const draft of raw.drafts as ProductionFormationDraft[]) {
    const r = draft?.receipt;
    if (draft?.status !== 'queued' || draft.writeLimit !== 'draft_only'
      || typeof draft.referenceId !== 'string' || !draft.referenceId.startsWith('fref:')
      || typeof draft.instanceId !== 'string' || !draft.instanceId
      || !Array.isArray(draft.observationRefs) || draft.observationRefs.length > 64
      || !Number.isSafeInteger(draft.observationCount) || draft.observationCount < draft.observationRefs.length
      || draft.observationRefs.some(id => typeof id !== 'string' || !id)
      || !Array.isArray(draft.evidenceRefs) || draft.evidenceRefs.length > 64
      || draft.evidenceRefs.some(id => typeof id !== 'string' || !id)
      || typeof draft.acceptedAt !== 'string' || !Number.isFinite(Date.parse(draft.acceptedAt))
      || new Date(draft.acceptedAt).toISOString().slice(0, 10) !== day
      || !r || r.ownerId !== raw.ownerId || r.referenceId !== draft.referenceId || r.idempotencyKey !== draft.referenceId
      || !/^[a-f0-9]{64}$/.test(r.referenceHash) || typeof r.draftId !== 'string' || !r.draftId
      || typeof r.authorizationEpoch !== 'string' || !r.authorizationEpoch
      || typeof r.foregroundRevision !== 'string' || !r.foregroundRevision
      || typeof r.quotaRevision !== 'string' || !r.quotaRevision
      || typeof r.reservationRef !== 'string' || !r.reservationRef || ids.has(r.idempotencyKey)) {
      throw new Error('malformed formation intake receipt');
    }
    ids.add(r.idempotencyKey);
  }
  return raw as IntakeLedger;
}
async function readLedger(userId: string, day: string): Promise<IntakeLedger | null> {
  const raw = await readKstarJsonRecord(userId, COLLECTION, dayId(day));
  return raw ? validateLedger(raw, day) : null;
}
async function syncLedger(userId: string, day: string): Promise<void> {
  const file = ledgerFile(userId, day);
  // Windows rejects fsync on a read-only handle (EPERM), so open for write.
  const handle = await fs.open(file, 'r+');
  try { await handle.sync(); } finally { await handle.close(); }
  // Windows cannot open/sync directories with this API. POSIX also syncs the
  // parent of the new intake directory so first-publication mkdir is durable.
  if (process.platform !== 'win32') {
    for (const dir of [path.dirname(file), path.dirname(path.dirname(file))]) {
      const directory = await fs.open(dir, 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    }
  }
}
async function allLedgers(userId: string): Promise<IntakeLedger[]> {
  let names: string[];
  try { names = await fs.readdir(path.dirname(ledgerFile(userId, dayNow()))); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const ledgers: IntakeLedger[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    if (!/^day-\d{4}-\d{2}-\d{2}\.json$/.test(name)) throw new Error('unrecognized formation intake ledger');
    const row = await readLedger(userId, name.slice(4, -5));
    if (!row) throw new Error('formation intake ledger disappeared');
    ledgers.push(row);
  }
  return ledgers;
}
/** Authoritative queued candidates, not model-generated knowledge bodies. */
export async function readProductionFormationDrafts(userId: string, day?: string): Promise<ProductionFormationDraft[]> {
  const ledgers = day === undefined ? await allLedgers(userId) : [await readLedger(userId, day)];
  return ledgers.flatMap(row => row?.drafts ?? []);
}
async function findReceipt(userId: string, key: string): Promise<Receipt | null> {
  const found = (await readProductionFormationDrafts(userId)).filter(row => row.receipt.idempotencyKey === key);
  if (found.length > 1) throw new Error('duplicate formation intake receipt');
  // A previous process may have published then failed before sync/response.
  // Recovery must complete the same durability barrier before acknowledging.
  if (found[0]) await syncLedger(userId, new Date(found[0].acceptedAt).toISOString().slice(0, 10));
  return found[0]?.receipt ?? null;
}
function authorizationDeps(userId: string): AuthorizationAdapterDeps {
  return {
    kstarSourceAdmitted: () => true, // this separate draft source only
    readSettings: async uid => {
      checkOwner(userId, uid);
      const settings = await readRecallCaptureSettings(uid);
      return {
        enabled: settings.kstarDraftsEnabled === true,
        autoApproval: false, // no KSTAR permanent-write authority
        executionPolicy: settings.executionPolicy,
        autoApprovalEpoch: settings.kstarDraftGrantEpoch,
        autoApprovalEnabledAt: settings.kstarDraftGrantedAt,
        autoApprovalPolicyVersion: settings.kstarDraftPolicyVersion,
        updatedAt: settings.updatedAt,
      };
    },
  };
}
async function referenceFor(userId: string, referenceId: string): Promise<FormationReferenceRecord> {
  const loaded = await loadFormationReference(userId, referenceId);
  if (loaded.ok === false) throw new Error(loaded.reason);
  return loaded.value.reference;
}
function foreground(task: CogSeedTaskRecord, ref: FormationReferenceRecord): { cancelled: boolean; exhausted: boolean; revision: string; eligible: boolean } {
  return {
    cancelled: task.status === 'cancelled',
    exhausted: ['tool_call_limit', 'budget_exhausted', 'model_call_limit', 'token_limit'].includes(task.errorCode ?? ''),
    revision: formationReferenceHash(task),
    eligible: task.status === 'completed' && task.executionRoute === 'joint-v1'
      && ref.runId === executionRunIdForRequest(task.lastResumeRequestId ?? task.requestId)
      && executionMatchesHostRequest(ref, task, task.lastResumeRequestId ?? task.requestId),
  };
}
function quotaRevision(day: string, limit: number, ledger: IntakeLedger | null): string {
  return formationReferenceHash({ day, limit, drafts: ledger?.drafts ?? [] });
}
function refusal(input: FormationAtomicEnqueueInput, reason: FormationDispatchRefusal): FormationAtomicEnqueueResult {
  return { status: 'not_dispatched', reason, binding: { ownerId: input.ownerId, referenceId: input.referenceId,
    idempotencyKey: input.idempotencyKey, referenceHash: input.referenceHash } };
}

/** No injected publication callback: this is the real production receiver. */
async function enqueue(userId: string, input: FormationAtomicEnqueueInput): Promise<FormationAtomicEnqueueResult> {
  checkOwner(userId, input.ownerId);
  const ref = await referenceFor(userId, input.referenceId);
  if (input.idempotencyKey !== ref.referenceId || input.referenceHash !== formationReferenceHash(ref)
    || input.instanceId !== ref.instanceId || formationReferenceHash(input.observationRefs) !== formationReferenceHash(ref.observationRefs.map(r => r.observationId))
    || formationReferenceHash(input.evidenceRefs) !== formationReferenceHash(ref.evidenceRefs)) throw new Error('formation receiver binding conflict');
  return withRecallAutoApprovalLock(userId, () => fileEditLock(cogseedTaskFile(userId, ref.taskId)).runExclusive(() =>
    fileEditLock(kstarRecordPath(userId, ACTIVE_INSTANCE_COLLECTION, activeInstanceRecordId(ref.runId)) + '.cas').runExclusive(() =>
      fileEditLock(kstarRecordPath(userId, COLLECTION, 'intake-owner')).runExclusive(async () => {
        const lease = await acquireFormationSubmissionLease(userId, 'fref:production-intake-owner');
        if (!lease) throw new Error('formation receiver busy');
        try {
          const existing = await findReceipt(userId, input.idempotencyKey);
          if (existing) {
            if (existing.referenceHash !== input.referenceHash) throw new Error('formation receiver idempotency conflict');
            return { status: 'accepted', receipt: existing };
          }
          const auth = await readCurrentAuthorization(userId, { source: 'kstar_formation', ...authorizationDeps(userId) });
          const a = input.admission;
          if (!auth.automaticBackground.allowed || !auth.capture?.stored || !auth.capture.grantEpoch
            || a?.source !== 'kstar_formation' || a.operation !== 'automatic_background' || a.units !== 1
            || formationReferenceHash(auth.capture) !== formationReferenceHash(a.authorization)) return refusal(input, 'authorization_changed');
          const task = await readCogSeedTask(userId, ref.taskId);
          if (!task) return refusal(input, 'dispatch_state_changed');
          const f = foreground(task, ref);
          if (f.cancelled) return refusal(input, 'foreground_cancelled');
          if (f.exhausted) return refusal(input, 'foreground_exhausted');
          const active = await readActiveExecutionInstance(userId, ref.runId);
          if (!f.eligible || f.revision !== a.foregroundRevision || active?.instance.instanceId !== ref.instanceId) return refusal(input, 'dispatch_state_changed');
          const settings = await readRecallCaptureSettings(userId);
          const limit = settings.kstarDraftDailyLimit;
          if (limit === undefined) throw new Error('formation quota missing');
          const day = dayNow();
          const ledger = await readLedger(userId, day);
          const used = ledger?.drafts.length ?? 0;
          if (used >= limit) return refusal(input, 'background_quota_exhausted');
          if (a.limit !== limit || a.used !== used || a.quotaRevision !== quotaRevision(day, limit, ledger)) return refusal(input, 'dispatch_state_changed');
          const hash = formationReferenceHash(input.idempotencyKey);
          const receipt: Receipt = { ownerId: userId, referenceId: ref.referenceId, idempotencyKey: ref.referenceId,
            referenceHash: input.referenceHash, draftId: `kdraft-${hash}`, authorizationEpoch: auth.capture.grantEpoch,
            foregroundRevision: f.revision, quotaRevision: a.quotaRevision, reservationRef: `kres-${day}-${hash}` };
          const draft: ProductionFormationDraft = { status: 'queued', writeLimit: 'draft_only', referenceId: ref.referenceId,
            instanceId: ref.instanceId, observationRefs: input.observationRefs.slice(0, 64), observationCount: input.observationRefs.length,
            evidenceRefs: [...input.evidenceRefs],
            acceptedAt: new Date().toISOString(), receipt };
          const next: IntakeLedger = { schemaVersion: 1, ownerId: userId, id: dayId(day), day, drafts: [...(ledger?.drafts ?? []), draft] };
          validateLedger(next, day);
          await lease.assertOwned();
          await writeJson(ledgerFile(userId, day), next);
          await syncLedger(userId, day);
          return { status: 'accepted', receipt };
        } finally { await lease.release(); }
      }))));
}

export function createProductionFormationDeps(userId: string): FormationSubmitDeps {
  return {
    afterDraftAccepted: referenceId => import('./formation-consumer').then(m => m.reconcileFormationReference(userId, referenceId)),
    // Covers the fresh reads and publication, not a retry after a refused
    // stale snapshot. Different references see the preceding reservation.
    withDispatchAdmission: operation => fileEditLock(kstarRecordPath(userId, COLLECTION, 'admission')).runExclusive(operation),
    kstarSourceAdmitted: () => true,
    authorizationDeps: authorizationDeps(userId),
    enqueueDraftAtomically: input => enqueue(userId, input),
    findDraftByIdempotencyKey: key => findReceipt(userId, key),
    readDispatchState: async (uid, referenceId) => {
      checkOwner(userId, uid);
      const ref = await referenceFor(uid, referenceId);
      const task = await readCogSeedTask(uid, ref.taskId);
      if (!task) return null;
      const f = foreground(task, ref);
      const settings = await readRecallCaptureSettings(uid);
      const day = dayNow();
      const ledger = await readLedger(uid, day);
      return { limit: settings.kstarDraftDailyLimit, used: ledger?.drafts.length ?? 0,
        foregroundCancelled: f.cancelled, foregroundExhausted: f.exhausted,
        foregroundRevision: f.revision, quotaRevision: quotaRevision(day, settings.kstarDraftDailyLimit!, ledger) };
    },
  };
}
