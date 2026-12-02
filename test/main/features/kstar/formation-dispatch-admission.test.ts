/** Regression counterexamples for release proof and the actual receiving boundary. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { formationDispatchOwner } from './fixtures/formation-dispatch-owner';
let formation: typeof import('../../../../src/main/features/kstar/formation-adapter');
let store: typeof import('../../../../src/main/features/kstar/formation-submission-store');
let readCurrentAuthorization: typeof import('../../../../src/main/features/kstar/authorization-adapter')['readCurrentAuthorization'];
let root: string;
beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'formation-admission-'));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  formation = await import('../../../../src/main/features/kstar/formation-adapter');
  store = await import('../../../../src/main/features/kstar/formation-submission-store');
  ({ readCurrentAuthorization } = await import('../../../../src/main/features/kstar/authorization-adapter'));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
const uid = 'admission-user';
async function setup(instanceId = 'instance-1') {
  const authorization = await readCurrentAuthorization(uid, { source: 'kstar_formation', kstarSourceAdmitted: () => true,
    readSettings: async () => ({ enabled: true, autoApproval: true, executionPolicy: 'nightly', autoApprovalEpoch: 'epoch-1',
      autoApprovalEnabledAt: '2026-11-11T00:00:00Z', autoApprovalPolicyVersion: 1 }), readStoredSettings: async () => ({ id: 'settings' }) });
  const reference = await formation.buildFormationReference(uid, { instance: {
    schemaVersion: 1, traceId: 'trace', taskId: 'task', runId: 'run', instanceId, taskRevision: 'rev',
    binding: { kind: 'ordinary' }, knowledgeRefs: [], situationRef: 'situation', taskSpecRef: 'spec', policyVersion: 'policy',
    budgetRef: 'budget', acceptance: [], plan: { version: '1', actionsRef: 'actions' },
    forecast: { id: 'forecast', assertions: [], horizon: { kind: 'task', ref: 'task' }, frozenAtSequence: 0 },
  }, observations: [], recordedAt: '2026-11-11T00:00:00Z' });
  const owner = formationDispatchOwner(authorization);
  const enqueueDraft = vi.fn(async () => ({ draftId: 'legacy-must-not-run' }));
  const enqueueDraftAtomically = vi.fn(owner.capability());
  const deps = { authorizationDeps: owner.authorizationDeps, readDispatchState: owner.readDispatchState,
    kstarSourceAdmitted: () => true, enqueueDraft, enqueueDraftAtomically };
  const input = { referenceId: reference.referenceId, authorization };
  const binding = { referenceId: reference.referenceId, idempotencyKey: reference.referenceId, referenceHash: store.formationReferenceHash(reference) };
  return { owner, deps, input, binding };
}

it('requires a real atomic receiving capability and never calls the legacy trigger', async () => {
  const { deps, input } = await setup();
  const result = await formation.submitFormationDraft(uid, input, { ...deps, enqueueDraftAtomically: undefined });
  expect(result).toMatchObject({ status: 'pending', reasons: ['atomic_dispatch_unavailable'] });
  expect(deps.enqueueDraft).not.toHaveBeenCalled();
  expect(await store.readFormationSubmission(uid, input.referenceId)).toBeNull();
});

it('persists proof of a second-gate refusal and re-audits it before a later submission', async () => {
  const { deps, input } = await setup();
  let reads = 0;
  const readDispatchState = vi.fn(async () => ++reads === 2 ? { ...await deps.readDispatchState(), foregroundCancelled: true } : deps.readDispatchState());
  expect(await formation.submitFormationDraft(uid, input, { ...deps, readDispatchState })).toMatchObject({ status: 'held' });
  expect(await store.readFormationSubmission(uid, input.referenceId)).toMatchObject({ phase: 'prepared_not_dispatched' });
  expect(deps.enqueueDraftAtomically).not.toHaveBeenCalled();
  // Admission/authorization are re-read, rather than treating the proof as a grant.
  expect(await formation.submitFormationDraft(uid, input, { ...deps, kstarSourceAdmitted: () => false })).toMatchObject({ status: 'held' });
  expect(deps.enqueueDraftAtomically).not.toHaveBeenCalled();
  expect(await formation.submitFormationDraft(uid, input, deps)).toMatchObject({ status: 'draft', draftId: 'owner-draft' });
  expect(deps.enqueueDraftAtomically).toHaveBeenCalledTimes(1);
});

it.each(['cancel', 'exhaust', 'revoke', 'spend'] as const)('owner rejects %s after the last local read without publication or quota reservation', async action => {
  const { deps, input, owner } = await setup();
  owner.setBeforeReceive(owner[action]);
  const result = await formation.submitFormationDraft(uid, input, deps);
  expect(result.status).toBe('held');
  expect(deps.enqueueDraftAtomically).toHaveBeenCalledTimes(1);
  expect(deps.enqueueDraft).not.toHaveBeenCalled();
  expect(owner.published.size).toBe(0);
  expect((await owner.readDispatchState()).used).toBe(action === 'spend' ? 5 : 0);
  expect(await store.readFormationSubmission(uid, input.referenceId)).toMatchObject({ phase: 'prepared_not_dispatched' });
});

it('serializes quota reservation across different reference claims', async () => {
  const first = await setup('first');
  const second = await setup('second');
  // A single owning ledger admits one unit; the adapter leases are per reference.
  const owner = formationDispatchOwner(first.input.authorization, { limit: 1 });
  const enqueueDraftAtomically = vi.fn(owner.capability());
  const deps = { ...first.deps, authorizationDeps: owner.authorizationDeps, readDispatchState: owner.readDispatchState, enqueueDraftAtomically };
  const results = await Promise.all([formation.submitFormationDraft(uid, first.input, deps), formation.submitFormationDraft(uid, second.input, deps)]);
  expect(results.filter(result => result.status === 'draft')).toHaveLength(1);
  expect(owner.published.size).toBe(1);
  expect((await owner.readDispatchState()).used).toBe(1);
});

it.each(['unknown', 'accepted'] as const)('never releases %s or reverts it to prepared', async phase => {
  const { binding, input, deps } = await setup();
  await store.writeFormationSubmission(uid, { ...binding, phase: 'prepared' });
  await store.writeFormationSubmission(uid, phase === 'accepted' ? { ...binding, phase, draftId: 'receipt' } : { ...binding, phase, reason: 'lost' });
  const lease = await store.acquireFormationSubmissionLease(uid, input.referenceId);
  try {
    await expect(store.writeFormationSubmission(uid, { ...binding, phase: 'prepared_not_dispatched' }, lease!)).rejects.toThrow();
    await expect(store.writeFormationSubmission(uid, { ...binding, phase: 'prepared' })).rejects.toThrow(/conflict/);
  } finally { await lease!.release(); }
  await formation.submitFormationDraft(uid, input, { ...deps, findDraftByIdempotencyKey: async () => null });
  expect(deps.enqueueDraftAtomically).not.toHaveBeenCalled();
});

it('requires the live lease of this reference before recording not-dispatched proof', async () => {
  const { binding, input } = await setup();
  await store.writeFormationSubmission(uid, { ...binding, phase: 'prepared' });
  const state = { ...binding, phase: 'prepared_not_dispatched' as const };
  await expect(store.writeFormationSubmission(uid, state)).rejects.toThrow();
  const wrong = await store.acquireFormationSubmissionLease(uid, 'fref:other');
  try { await expect(store.writeFormationSubmission(uid, state, wrong!)).rejects.toThrow(); } finally { await wrong!.release(); }
  const lease = await store.acquireFormationSubmissionLease(uid, input.referenceId);
  await lease!.release();
  await expect(store.writeFormationSubmission(uid, state, lease!)).rejects.toThrow();
  const valid = await store.acquireFormationSubmissionLease(uid, input.referenceId);
  try { await store.writeFormationSubmission(uid, state, valid!); } finally { await valid!.release(); }
  expect(await store.readFormationSubmission(uid, input.referenceId)).toMatchObject({ phase: 'prepared_not_dispatched' });
});

it('keeps prepared ambiguous if writing not-dispatched proof fails', async () => {
  const { deps, input } = await setup();
  const persist = store.writeFormationSubmission;
  vi.spyOn(store, 'writeFormationSubmission').mockImplementation(async (userId, state, lease) => {
    if (state.phase === 'prepared_not_dispatched') throw new Error('disk full');
    return persist(userId, state, lease);
  });
  let reads = 0;
  await formation.submitFormationDraft(uid, input, { ...deps, readDispatchState: async () => ++reads === 2 ? null : deps.readDispatchState() });
  expect(await store.readFormationSubmission(uid, input.referenceId)).toMatchObject({ phase: 'prepared' });
  vi.restoreAllMocks();
  expect(await formation.submitFormationDraft(uid, input, deps)).toMatchObject({ status: 'pending', reasons: ['submission_unknown'] });
  expect(deps.enqueueDraftAtomically).not.toHaveBeenCalled();
});

it('does not release unknown after owner acceptance followed by a lost response', async () => {
  const { deps, input, owner } = await setup();
  const enqueueDraftAtomically = vi.fn(owner.capability(async () => { throw new Error('lost reply after acceptance'); }));
  const submit = () => formation.submitFormationDraft(uid, input, { ...deps, enqueueDraftAtomically });
  expect(await submit()).toMatchObject({ status: 'pending', reasons: ['enqueue_failed', 'submission_unknown'] });
  expect(await store.readFormationSubmission(uid, input.referenceId)).toMatchObject({ phase: 'unknown' });
  expect(await submit()).toMatchObject({ status: 'pending' });
  expect(enqueueDraftAtomically).toHaveBeenCalledTimes(1);
  expect(owner.published.size).toBe(1);
});

it.each(['foregroundRevision', 'quotaRevision'] as const)('does not invent missing %s or invoke the receiver', async field => {
  const { deps, input } = await setup();
  const state = await deps.readDispatchState();
  delete (state as Partial<typeof state>)[field];
  expect(await formation.submitFormationDraft(uid, input, { ...deps, readDispatchState: async () => state })).toMatchObject({ status: 'pending', reasons: ['dispatch_state_unknown'] });
  expect(deps.enqueueDraftAtomically).not.toHaveBeenCalled();
  expect(deps.enqueueDraft).not.toHaveBeenCalled();
});

it.each(['ownerId', 'referenceHash', 'authorizationEpoch', 'foregroundRevision', 'quotaRevision', 'reservationRef'] as const)('preserves unknown when an accepted receipt has invalid %s', async field => {
  const { deps, input, owner } = await setup();
  const receive = owner.capability();
  const enqueueDraftAtomically = vi.fn(async request => {
    const result = await receive(request);
    return result.status === 'accepted' ? { ...result, receipt: { ...result.receipt, [field]: field === 'reservationRef' ? '' : 'wrong' } } : result;
  });
  const submit = () => formation.submitFormationDraft(uid, input, { ...deps, enqueueDraftAtomically });
  expect(await submit()).toMatchObject({ status: 'pending', reasons: ['enqueue_receipt_invalid', 'submission_unknown'] });
  expect(await store.readFormationSubmission(uid, input.referenceId)).toMatchObject({ phase: 'unknown' });
  await submit();
  expect(enqueueDraftAtomically).toHaveBeenCalledTimes(1);
});

it('does not treat a boolean as an atomic receiving capability', async () => {
  const { deps, input } = await setup();
  expect(await formation.submitFormationDraft(uid, input, { ...deps, enqueueDraftAtomically: true as never })).toMatchObject({ status: 'pending', reasons: ['atomic_dispatch_unavailable'] });
  expect(deps.enqueueDraft).not.toHaveBeenCalled();
});

it.each(['ownerId', 'referenceId', 'idempotencyKey', 'referenceHash'] as const)('cannot release a prepared submission using an unrelated not-dispatched %s', async field => {
  const { deps, input, owner, binding } = await setup();
  const enqueueDraftAtomically = vi.fn(async () => ({ status: 'not_dispatched' as const,
    reason: 'foreground_cancelled' as const, binding: { ...binding, ownerId: uid, [field]: 'another-submission' } }));
  const submit = () => formation.submitFormationDraft(uid, input, { ...deps, enqueueDraftAtomically });
  expect(await submit()).toMatchObject({ status: 'pending', reasons: ['enqueue_receipt_invalid', 'submission_unknown'] });
  expect(await store.readFormationSubmission(uid, input.referenceId)).toMatchObject({ phase: 'unknown' });
  await submit();
  expect(enqueueDraftAtomically).toHaveBeenCalledTimes(1);
  expect(owner.published.size).toBe(0);
});
