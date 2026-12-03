import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { formationDispatchOwner } from './fixtures/formation-dispatch-owner';
import type { FormationDraftEnqueueInput } from '../../../../src/main/features/kstar/formation-adapter';

let tmpDir: string;
let previousWorkspaceRoot: string | undefined;

beforeEach(() => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-formation-'));
  previousWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
});

afterEach(() => {
  if (previousWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWorkspaceRoot;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const USER = 'formation-user-a';

async function modules() {
  const [formation, contract, admission] = await Promise.all([
    import('../../../../src/main/features/kstar/formation-adapter'),
    import('../../../../src/main/features/kstar/execution-contract'),
    import('../../../../src/main/features/kstar/learning-admission'),
  ]);
  return { formation, contract, admission };
}

function instance(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    traceId: 'trace-1',
    taskId: 'task-1',
    runId: 'run-1',
    instanceId: 'inst-1',
    taskRevision: 'rev-1',
    binding: { kind: 'ordinary' },
    knowledgeRefs: [],
    situationRef: 'situation-1',
    taskSpecRef: 'task-spec-1',
    policyVersion: 'policy-1',
    budgetRef: 'budget-1',
    acceptance: [{
      id: 'accept-1',
      source: 'artifact',
      selector: 'artifact.path',
      operator: 'exists',
      expected: { kind: 'exact', value: true },
    }],
    plan: { version: 'plan-1', actionsRef: 'actions-1' },
    forecast: {
      id: 'forecast-1',
      assertions: [],
      horizon: { kind: 'action', ref: 'ordinal:0' },
      frozenAtSequence: 0,
    },
    ...overrides,
  };
}

function observations() {
  return [
    {
      schemaVersion: 1 as const,
      observationId: 'obs:inst-1:action-1:1',
      traceId: 'trace-1',
      taskId: 'task-1',
      runId: 'run-1',
      instanceId: 'inst-1',
      actionRef: 'action-1',
      kind: 'intent' as const,
      sequence: 1,
      at: '2026-11-10T08:00:00.000Z',
    },
    {
      schemaVersion: 1 as const,
      observationId: 'obs:inst-1:action-1:2',
      traceId: 'trace-1',
      taskId: 'task-1',
      runId: 'run-1',
      instanceId: 'inst-1',
      actionRef: 'action-1',
      kind: 'settled' as const,
      sequence: 2,
      at: '2026-11-10T08:00:01.000Z',
      outcome: 'ok' as const,
      receiptRef: 'tool-call-9',
    },
  ];
}

function authorization(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    readAt: '2026-11-10T08:00:00.000Z',
    source: 'kstar_formation',
    capture: {
      stored: true,
      enabled: true,
      autoApproval: true,
      executionPolicy: 'nightly',
      grantEpoch: '11111111-1111-4111-8111-111111111111',
      grantedAt: '2026-11-01T00:00:00.000Z',
      policyVersion: 2,
    },
    readOnlyProjection: true,
    automaticBackground: { allowed: true, reasons: [] },
    permanentWrite: { allowed: true, reasons: [] },
    ...overrides,
  };
}

function dispatchDeps(enqueueDraft?: (input: FormationDraftEnqueueInput) => Promise<{ draftId: string }>) {
  const owner = formationDispatchOwner(authorization() as never);
  return {
    kstarSourceAdmitted: () => true,
    backgroundBudget: { limit: 5, used: 0 },
    authorizationDeps: owner.authorizationDeps,
    readDispatchState: owner.readDispatchState,
    enqueueDraftAtomically: owner.capability(enqueueDraft),
  };
}

async function buildReference(extra: Record<string, unknown> = {}) {
  const { formation } = await modules();
  return formation.buildFormationReference(USER, {
    instance: instance(),
    observations: observations(),
    evidenceRefs: ['artifact:inventory.csv'],
    recordedAt: '2026-11-10T08:00:02.000Z',
    ...extra,
  });
}

describe('formation reference', () => {
  it('freezes a deterministic, recoverable reference under the instance identity', async () => {
    const { formation } = await modules();
    const record = await buildReference();
    expect(record.id).toBe(formation.formationRecordIdForInstance('inst-1'));
    expect(record.referenceId).toBe('fref:inst-1');
    expect(record.writeLimit).toBe('draft_only');
    expect(record.observationRefs.map(ref => ref.observationId)).toEqual([
      'obs:inst-1:action-1:1',
      'obs:inst-1:action-1:2',
    ]);
    expect(record.evidenceRefs).toContain('artifact:inventory.csv');
    // The reference holds ids/receipts, never the user-visible final answer.
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain('finalText');
  });

  it('replays the same input idempotently and rejects a different body for the same instance', async () => {
    await buildReference();
    await expect(buildReference()).resolves.toMatchObject({ referenceId: 'fref:inst-1' });
    await expect(buildReference({ evidenceRefs: ['artifact:other.csv'] })).rejects.toThrow(/conflict/i);
  });

  it('refuses observations that belong to another instance or run', async () => {
    const { formation } = await modules();
    const foreign = observations().map(item => ({ ...item, instanceId: 'inst-2', observationId: `obs:inst-2:${item.actionRef}:${item.sequence}` }));
    await expect(formation.buildFormationReference(USER, {
      instance: instance(),
      observations: foreign,
      recordedAt: '2026-11-10T08:00:02.000Z',
    })).rejects.toThrow(/another instance/i);

    await expect(formation.buildFormationReference(USER, {
      instance: instance(),
      observations: observations().map(item => ({ ...item, runId: 'run-2' })),
      recordedAt: '2026-11-10T08:00:02.000Z',
    })).rejects.toThrow(/another run/i);
  });

  it('rejects an invalid execution instance instead of persisting it', async () => {
    const { formation } = await modules();
    await expect(formation.buildFormationReference(USER, {
      instance: instance({ binding: { kind: 'ordinary', pin: { skillId: 'x' } } }) as never,
      observations: observations(),
      recordedAt: '2026-11-10T08:00:02.000Z',
    })).rejects.toThrow(/valid execution instance/i);
  });
});

describe('formation draft submission', () => {
  it('holds without enqueueing when the current authorization does not cover the source', async () => {
    await buildReference();
    const { formation } = await modules();
    const enqueueDraft = vi.fn(async () => ({ draftId: 'draft-1' }));
    const result = await formation.submitFormationDraft(USER, {
      referenceId: 'fref:inst-1',
      authorization: authorization({ capture: null }) as never,
    }, { enqueueDraft, kstarSourceAdmitted: () => true, backgroundBudget: { limit: 5, used: 0 } });
    expect(result.status).toBe('held');
    expect(enqueueDraft).not.toHaveBeenCalled();
  });

  it('holds when the KSTAR source itself is not admitted', async () => {
    await buildReference();
    const { formation } = await modules();
    const enqueueDraft = vi.fn(async () => ({ draftId: 'draft-1' }));
    const result = await formation.submitFormationDraft(USER, {
      referenceId: 'fref:inst-1',
      authorization: authorization() as never,
    }, { enqueueDraft, kstarSourceAdmitted: () => false, backgroundBudget: { limit: 5, used: 0 } });
    expect(result.status).toBe('held');
    expect(result.reasons).toContain('source_not_admitted');
    expect(enqueueDraft).not.toHaveBeenCalled();
  });

  it('stays pending without a reported background quota', async () => {
    await buildReference();
    const { formation } = await modules();
    const enqueueDraft = vi.fn(async () => ({ draftId: 'draft-1' }));
    const result = await formation.submitFormationDraft(USER, {
      referenceId: 'fref:inst-1',
      authorization: authorization() as never,
    }, { enqueueDraft, kstarSourceAdmitted: () => true });
    expect(result.status).toBe('pending');
    expect(enqueueDraft).not.toHaveBeenCalled();
  });

  it('enqueues once through the injected trigger and replays idempotently', async () => {
    await buildReference();
    const { formation } = await modules();
    const enqueueDraft = vi.fn(async () => ({ draftId: 'draft-1' }));
    const deps = {
      ...dispatchDeps(enqueueDraft),
      enqueueDraft,
      kstarSourceAdmitted: () => true,
      backgroundBudget: { limit: 5, used: 0 },
    };
    const first = await formation.submitFormationDraft(USER, {
      referenceId: 'fref:inst-1', authorization: authorization() as never,
    }, deps);
    expect(first).toMatchObject({ status: 'draft', draftId: 'draft-1' });
    expect(enqueueDraft).toHaveBeenCalledTimes(1);

    const second = await formation.submitFormationDraft(USER, {
      referenceId: 'fref:inst-1', authorization: authorization() as never,
    }, deps);
    expect(second).toMatchObject({ status: 'draft', draftId: 'draft-1', reasons: ['existing'] });
    expect(enqueueDraft).toHaveBeenCalledTimes(1);
  });

  it('fails for an unknown reference instead of opening a new job', async () => {
    const { formation } = await modules();
    const result = await formation.submitFormationDraft(USER, {
      referenceId: 'fref:missing', authorization: authorization() as never,
    }, { enqueueDraft: async () => ({ draftId: 'x' }) });
    expect(result.status).toBe('failed');
  });

  it('never claims a draft the trigger did not confirm', async () => {
    await buildReference();
    const { formation } = await modules();
    const result = await formation.submitFormationDraft(USER, {
      referenceId: 'fref:inst-1', authorization: authorization() as never,
    }, {
      ...dispatchDeps(async () => ({ draftId: '' })),
      enqueueDraft: async () => ({ draftId: '' }),
      kstarSourceAdmitted: () => true,
      backgroundBudget: { limit: 5, used: 0 },
    });
    expect(result.status).toBe('pending');
    expect(result.reasons).toContain('enqueue_receipt_missing');
  });
});

describe('human-confirmed knowledge commit', () => {
  const current = { contentHash: 'hash-1', baseVersion: 'base-1', evidencePolicyVersion: 'evidence-1' };

  async function confirmationFrom(modulesRef: Awaited<ReturnType<typeof modules>>) {
    return {
      confirmationId: 'confirm-1',
      binding: modulesRef.admission.confirmationBinding('hash-1', 'base-1', 'evidence-1'),
    };
  }

  it('rejects a stale or missing confirmation instead of re-confirming silently', async () => {
    await buildReference();
    const loaded = await modules();
    const { formation } = loaded;
    expect(await formation.commitKnowledgeDraft(USER, {
      referenceId: 'fref:inst-1', target: 'ontology', current,
    }, { commit: async () => ({ receiptRef: 'write-1' }) })).toMatchObject({
      status: 'rejected', reasons: ['human_confirmation_missing'],
    });

    const confirmation = await confirmationFrom(loaded);
    expect(await formation.commitKnowledgeDraft(USER, {
      referenceId: 'fref:inst-1',
      target: 'ontology',
      current: { ...current, contentHash: 'hash-2' },
      confirmation,
    }, { commit: async () => ({ receiptRef: 'write-1' }) })).toMatchObject({
      status: 'rejected',
      reasons: ['confirmation_content_stale'],
    });
  });

  it('commits only with a matching confirmation and a real receipt', async () => {
    await buildReference();
    const loaded = await modules();
    const confirmation = await confirmationFrom(loaded);
    const commit = vi.fn(async () => ({ receiptRef: 'write-9' }));
    const committed = await loaded.formation.commitKnowledgeDraft(USER, {
      referenceId: 'fref:inst-1', target: 'skill', current, confirmation,
    }, { commit });
    expect(committed).toMatchObject({ status: 'committed', receiptRef: 'write-9' });
    expect(commit).toHaveBeenCalledTimes(1);

    const noReceipt = await loaded.formation.commitKnowledgeDraft(USER, {
      referenceId: 'fref:inst-1', target: 'skill', current, confirmation,
    }, { commit: async () => ({}) });
    expect(noReceipt.status).toBe('failed');
    expect(noReceipt.reasons).toContain('commit_receipt_missing');
  });

  it('reports pending when no owning writer is wired, and conflict when it reports one', async () => {
    await buildReference();
    const loaded = await modules();
    const confirmation = await confirmationFrom(loaded);
    expect(await loaded.formation.commitKnowledgeDraft(USER, {
      referenceId: 'fref:inst-1', target: 'ontology', current, confirmation,
    })).toMatchObject({ status: 'pending', reasons: ['commit_trigger_unavailable'] });

    expect(await loaded.formation.commitKnowledgeDraft(USER, {
      referenceId: 'fref:inst-1', target: 'ontology', current, confirmation,
    }, { commit: async () => { throw new Error('CAS conflict on base version'); } })).toMatchObject({
      status: 'conflict', reasons: ['commit_conflict'],
    });
  });
});


describe('durable formation submission root contracts', () => {
  it('persists prepared with stable key and reference binding before invoking the trigger', async () => {
    const reference = await buildReference();
    const { formation } = await modules();
    const enqueueDraft = vi.fn(async (input) => {
      const store = await import('../../../../src/main/features/kstar/formation-submission-store');
      const state = await store.readFormationSubmission(USER, reference.referenceId);
      expect(state).toMatchObject({ phase: 'prepared', idempotencyKey: reference.referenceId, referenceHash: input.referenceHash });
      expect(input.idempotencyKey).toBe(reference.referenceId);
      return { draftId: 'durable-draft' };
    });
    expect(await formation.submitFormationDraft(USER, { referenceId: reference.referenceId, authorization: authorization() as never }, { ...dispatchDeps(enqueueDraft), enqueueDraft })).toMatchObject({ status: 'draft' });
    expect(enqueueDraft).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: 'missing reader', readDispatchState: undefined, status: 'pending' },
    { name: 'missing cancel fact', readDispatchState: async () => ({ limit: 5, used: 0, foregroundExhausted: false }), status: 'pending' },
    { name: 'missing exhausted fact', readDispatchState: async () => ({ limit: 5, used: 0, foregroundCancelled: false }), status: 'pending' },
    { name: 'missing quota', readDispatchState: async () => ({ foregroundCancelled: false, foregroundExhausted: false }), status: 'pending' },
    { name: 'unreadable ledger', readDispatchState: async () => { throw new Error('ledger unavailable'); }, status: 'pending' },
    { name: 'cancelled task', readDispatchState: async () => ({ limit: 5, used: 0, foregroundCancelled: true, foregroundExhausted: false }), status: 'held' },
    { name: 'exhausted task', readDispatchState: async () => ({ limit: 5, used: 0, foregroundCancelled: false, foregroundExhausted: true }), status: 'held' },
    { name: 'exhausted quota', readDispatchState: async () => ({ limit: 5, used: 5, foregroundCancelled: false, foregroundExhausted: false }), status: 'held' },
  ])('does not spend an old static budget: $name', async ({ readDispatchState, status }) => {
    const reference = await buildReference();
    const { formation } = await modules();
    const enqueueDraft = vi.fn(async () => ({ draftId: 'must-not-exist' }));
    const result = await formation.submitFormationDraft(USER, { referenceId: reference.referenceId, authorization: authorization() as never },
      { ...dispatchDeps(enqueueDraft), backgroundBudget: { limit: 99, used: 0 }, readDispatchState, enqueueDraft });
    expect(result.status).toBe(status);
    expect(enqueueDraft).not.toHaveBeenCalled();
  });

  it('rechecks owning authorization after preparing and rejects late revocation', async () => {
    const reference = await buildReference();
    const { formation } = await modules();
    const readers = dispatchDeps();
    let reads = 0;
    const enqueueDraft = vi.fn(async () => ({ draftId: 'must-not-exist' }));
    readers.authorizationDeps.readStoredSettings = async () => (++reads === 1 ? { id: 'settings' } : null) as never;
    const result = await formation.submitFormationDraft(USER, { referenceId: reference.referenceId, authorization: authorization() as never }, { ...readers, enqueueDraft });
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(result).toMatchObject({ status: 'held', reasons: ['authorization_changed'] });
    expect(enqueueDraft).not.toHaveBeenCalled();
  });

  it('does not reenqueue after a lost success response; recovers only a bound authoritative receipt', async () => {
    const reference = await buildReference();
    const { formation } = await modules();
    let binding: any;
    const enqueueDraft = vi.fn(async input => { binding = input; throw new Error('accepted remotely, response lost'); });
    const deps = { ...dispatchDeps(enqueueDraft), enqueueDraft };
    const submit = (extra = {}) => formation.submitFormationDraft(USER, { referenceId: reference.referenceId, authorization: authorization() as never }, { ...deps, ...extra });
    expect(await submit()).toMatchObject({ status: 'pending' });
    expect(await submit()).toMatchObject({ status: 'pending' });
    const findDraftByIdempotencyKey = vi.fn(async () => ({ ...binding, ownerId: USER, draftId: 'recovered-draft' }));
    expect(await submit({ findDraftByIdempotencyKey })).toMatchObject({ status: 'draft', draftId: 'recovered-draft' });
    expect(findDraftByIdempotencyKey).toHaveBeenCalledWith(reference.referenceId);
    expect(enqueueDraft).toHaveBeenCalledTimes(1);
  });

  it.each(['not_found', 'query_failed', 'wrong_user', 'wrong_key', 'wrong_reference', 'wrong_hash', 'missing_binding'])('keeps unknown pending for receipt lookup: %s', async mode => {
    const reference = await buildReference();
    const { formation } = await modules();
    let binding: any;
    const enqueueDraft = vi.fn(async input => { binding = input; throw new Error('response lost'); });
    const submit = (extra = {}) => formation.submitFormationDraft(USER, { referenceId: reference.referenceId, authorization: authorization() as never }, { ...dispatchDeps(enqueueDraft), enqueueDraft, ...extra });
    await submit();
    const receipt = { ...binding, ownerId: USER, draftId: 'draft-bound' };
    if (mode === 'wrong_user') receipt.ownerId = 'other-user';
    if (mode === 'wrong_key') receipt.idempotencyKey = 'other-key';
    if (mode === 'wrong_reference') receipt.referenceId = 'fref:other';
    if (mode === 'wrong_hash') receipt.referenceHash = 'other-hash';
    const findDraftByIdempotencyKey = async () => {
      if (mode === 'query_failed') throw new Error('lookup unavailable');
      return mode === 'not_found' ? null : mode === 'missing_binding' ? { draftId: 'unbound' } : receipt;
    };
    expect(await submit({ findDraftByIdempotencyKey })).toMatchObject({ status: 'pending' });
    expect(enqueueDraft).toHaveBeenCalledTimes(1);
  });

  it('retains prepared if acceptance cannot be persisted and never submits again', async () => {
    const reference = await buildReference();
    const { formation } = await modules();
    const store = await import('../../../../src/main/features/kstar/formation-submission-store');
    const persist = store.writeFormationSubmission;
    const failure = vi.spyOn(store, 'writeFormationSubmission').mockImplementation(async (userId, state) => {
      if (state.phase === 'accepted') throw new Error('disk full');
      return persist(userId, state);
    });
    let binding: any;
    const enqueueDraft = vi.fn(async input => { binding = input; return { draftId: 'remote-draft' }; });
    const submit = (extra = {}) => formation.submitFormationDraft(USER, { referenceId: reference.referenceId, authorization: authorization() as never }, { ...dispatchDeps(enqueueDraft), enqueueDraft, ...extra });
    try { expect(await submit()).toMatchObject({ status: 'pending' }); } finally { failure.mockRestore(); }
    expect(await submit()).toMatchObject({ status: 'pending' });
    expect(await submit({ findDraftByIdempotencyKey: async () => ({ ...binding, ownerId: USER, draftId: 'remote-draft' }) })).toMatchObject({ status: 'draft', draftId: 'remote-draft' });
    expect(enqueueDraft).toHaveBeenCalledTimes(1);
  });
});


describe('formation recovery boundaries', () => {
  it.each(['cancelled', 'foreground_exhausted', 'quota_exhausted', 'missing'] as const)('rechecks dispatch state after prepared: %s', async mode => {
    const reference = await buildReference();
    const { formation } = await modules();
    let reads = 0;
    const enqueueDraft = vi.fn(async () => ({ draftId: 'must-not-exist' }));
    const readDispatchState = vi.fn(async (userId, referenceId) => {
      expect([userId, referenceId]).toEqual([USER, reference.referenceId]);
      const state = { limit: 5, used: 0, foregroundCancelled: false, foregroundExhausted: false, foregroundRevision: 'foreground-1', quotaRevision: 'quota-1' };
      if (++reads === 1) return state;
      if (mode === 'missing') return null;
      return { ...state, foregroundCancelled: mode === 'cancelled', foregroundExhausted: mode === 'foreground_exhausted', used: mode === 'quota_exhausted' ? 5 : 0 };
    });
    const result = await formation.submitFormationDraft(USER, { referenceId: reference.referenceId, authorization: authorization() as never }, { ...dispatchDeps(enqueueDraft), readDispatchState, enqueueDraft });
    expect(result.status).toBe(mode === 'missing' ? 'pending' : 'held');
    expect(reads).toBe(2);
    expect(enqueueDraft).not.toHaveBeenCalled();
  });

  it('keeps the production source isolated even with an allowed caller snapshot', async () => {
    const reference = await buildReference();
    const { formation } = await modules();
    const enqueueDraft = vi.fn(async () => ({ draftId: 'must-not-exist' }));
    expect(await formation.submitFormationDraft(USER, { referenceId: reference.referenceId, authorization: authorization() as never },
      { ...dispatchDeps(enqueueDraft), kstarSourceAdmitted: undefined, enqueueDraft })).toMatchObject({ status: 'held', reasons: ['source_not_admitted'] });
    expect(enqueueDraft).not.toHaveBeenCalled();
  });

  it('does not treat a permitted caller snapshot as the owning authorization read', async () => {
    const reference = await buildReference();
    const { formation } = await modules();
    const enqueueDraft = vi.fn(async () => ({ draftId: 'must-not-exist' }));
    expect(await formation.submitFormationDraft(USER, { referenceId: reference.referenceId, authorization: authorization() as never },
      { ...dispatchDeps(enqueueDraft), authorizationDeps: { readSettings: async () => { throw new Error('owner unreadable'); }, readStoredSettings: async () => null }, enqueueDraft }))
      .toMatchObject({ status: 'held', reasons: ['authorization_changed'] });
    expect(enqueueDraft).not.toHaveBeenCalled();
  });

  it('never resubmits a prepared crash with no authoritative receipt', async () => {
    const reference = await buildReference();
    const { formation } = await modules();
    const store = await import('../../../../src/main/features/kstar/formation-submission-store');
    await store.writeFormationSubmission(USER, { referenceId: reference.referenceId, idempotencyKey: reference.referenceId,
      referenceHash: store.formationReferenceHash(reference), phase: 'prepared' });
    const enqueueDraft = vi.fn(async () => ({ draftId: 'duplicate' }));
    const findDraftByIdempotencyKey = vi.fn(async () => null);
    expect(await formation.submitFormationDraft(USER, { referenceId: reference.referenceId, authorization: authorization() as never },
      { ...dispatchDeps(enqueueDraft), enqueueDraft, findDraftByIdempotencyKey })).toMatchObject({ status: 'pending', reasons: ['submission_unknown'] });
    expect(findDraftByIdempotencyKey).toHaveBeenCalledTimes(1);
    expect(enqueueDraft).not.toHaveBeenCalled();
  });

  it('rejects changed reference bytes rather than overwriting the original prepared binding', async () => {
    const reference = await buildReference();
    const { formation } = await modules();
    const store = await import('../../../../src/main/features/kstar/formation-submission-store');
    await store.writeFormationSubmission(USER, { referenceId: reference.referenceId, idempotencyKey: reference.referenceId,
      referenceHash: store.formationReferenceHash(reference), phase: 'prepared' });
    const paths = await import('../../../../src/main/features/kstar/paths');
    const referencePath = paths.kstarRecordPath(USER, formation.FORMATION_REF_COLLECTION, reference.id);
    fs.writeFileSync(referencePath, JSON.stringify({ ...reference, evidenceRefs: ['changed-evidence'] }));
    const enqueueDraft = vi.fn(async () => ({ draftId: 'duplicate' }));
    expect(await formation.submitFormationDraft(USER, { referenceId: reference.referenceId, authorization: authorization() as never },
      { ...dispatchDeps(enqueueDraft), enqueueDraft })).toMatchObject({ status: 'failed', reasons: ['submission_binding_conflict'] });
    expect(enqueueDraft).not.toHaveBeenCalled();
  });

  it('replays a legitimate legacy draft without requiring a new trigger or authorization', async () => {
    const reference = await buildReference();
    const { formation } = await modules();
    const records = await import('../../../../src/main/features/kstar/episode-store');
    await records.writeKstarJsonRecord(USER, formation.FORMATION_DRAFT_COLLECTION, {
      id: formation.formationDraftRecordIdForReference(reference.referenceId), ownerId: USER, schemaVersion: 1,
      referenceId: reference.referenceId, draftId: 'legacy-draft', status: 'draft', createdAt: reference.recordedAt,
    });
    expect(await formation.submitFormationDraft(USER, { referenceId: reference.referenceId, authorization: authorization({ capture: null }) as never }))
      .toMatchObject({ status: 'draft', draftId: 'legacy-draft', reasons: ['existing'] });
  });

  it('repairs the draft mirror from accepted intent without requiring remote lookup or enqueue', async () => {
    const reference = await buildReference();
    const { formation } = await modules();
    const records = await import('../../../../src/main/features/kstar/episode-store');
    const write = records.writeKstarJsonRecord;
    const failure = vi.spyOn(records, 'writeKstarJsonRecord').mockImplementation(async (userId, collection, record) => {
      if (collection === formation.FORMATION_DRAFT_COLLECTION) throw new Error('mirror disk full');
      return write(userId, collection, record);
    });
    const enqueueDraft = vi.fn(async () => ({ draftId: 'accepted-draft' }));
    const submit = () => formation.submitFormationDraft(USER, { referenceId: reference.referenceId, authorization: authorization() as never }, { ...dispatchDeps(enqueueDraft), enqueueDraft });
    try { expect(await submit()).toMatchObject({ status: 'pending', draftId: 'accepted-draft' }); } finally { failure.mockRestore(); }
    expect(await submit()).toMatchObject({ status: 'draft', draftId: 'accepted-draft' });
    expect(enqueueDraft).toHaveBeenCalledTimes(1);
  });
});
