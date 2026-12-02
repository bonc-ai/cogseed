/** Controlled in-memory receiver. No production trigger is implemented here.
 * Authorization/cancel/quota changes and acceptance share one transaction lock.
 * The optional response transport runs AFTER reservation/publication commits.
 */
import { Mutex } from 'async-mutex';
import type { CurrentAuthorization } from '../../../../../src/main/features/kstar/authorization-adapter';
import type {
  FormationAtomicEnqueueInput, FormationAtomicEnqueueResult, FormationDraftEnqueueInput,
} from '../../../../../src/main/features/kstar/formation-adapter';

export function formationDispatchOwner(authorization: CurrentAuthorization, options: { limit?: number; draftId?: string } = {}) {
  const lock = new Mutex();
  const capture = { ...authorization.capture! };
  const state = { limit: options.limit ?? 5, used: 0, foregroundCancelled: false, foregroundExhausted: false,
    foregroundRevision: 'foreground-1', quotaRevision: 'quota-1' };
  const published = new Map<string, { ownerId: string; referenceHash: string; draftId: string }>();
  let beforeReceive: (() => Promise<void>) | undefined;
  const mutate = (fn: () => void) => lock.runExclusive(fn);
  return {
    published,
    setBeforeReceive(fn: () => Promise<void>) { beforeReceive = fn; },
    cancel: () => mutate(() => { state.foregroundCancelled = true; state.foregroundRevision += '-cancel'; }),
    exhaust: () => mutate(() => { state.foregroundExhausted = true; state.foregroundRevision += '-exhaust'; }),
    revoke: () => mutate(() => { capture.enabled = false; capture.grantEpoch += '-revoked'; }),
    spend: () => mutate(() => { state.used = state.limit; state.quotaRevision += '-spent'; }),
    readDispatchState: async () => ({ ...state }),
    authorizationDeps: {
      readSettings: async () => ({ enabled: capture.enabled, autoApproval: capture.autoApproval,
        executionPolicy: capture.executionPolicy, autoApprovalEpoch: capture.grantEpoch,
        autoApprovalEnabledAt: capture.grantedAt, autoApprovalPolicyVersion: capture.policyVersion }),
      readStoredSettings: async () => capture.stored ? { id: 'settings' } : null,
    },
    capability(response?: (input: FormationDraftEnqueueInput) => Promise<{ draftId: string }>) {
      return async (input: FormationAtomicEnqueueInput): Promise<FormationAtomicEnqueueResult> => {
        await beforeReceive?.();
        const accepted = await lock.runExclusive(() => {
          const expected = input.admission;
          const binding = { ownerId: input.ownerId, referenceId: input.referenceId, idempotencyKey: input.idempotencyKey, referenceHash: input.referenceHash };
          if (JSON.stringify(expected.authorization) !== JSON.stringify(capture) || !capture.enabled || !capture.stored) {
            return { status: 'not_dispatched' as const, binding, reason: 'authorization_changed' as const };
          }
          if (state.foregroundCancelled) return { status: 'not_dispatched' as const, binding, reason: 'foreground_cancelled' as const };
          if (state.foregroundExhausted) return { status: 'not_dispatched' as const, binding, reason: 'foreground_exhausted' as const };
          if (state.used >= state.limit) return { status: 'not_dispatched' as const, binding, reason: 'background_quota_exhausted' as const };
          if (expected.foregroundRevision !== state.foregroundRevision || expected.quotaRevision !== state.quotaRevision
            || expected.limit !== state.limit || expected.used !== state.used || expected.units !== 1) {
            return { status: 'not_dispatched' as const, binding, reason: 'dispatch_state_changed' as const };
          }
          if (published.has(input.idempotencyKey)) throw new Error('duplicate publication');
          // Synchronous transaction: validate, reserve and publish without a gap.
          state.used += 1;
          state.quotaRevision += '-reserved';
          const receipt = { ownerId: input.ownerId, referenceId: input.referenceId,
            idempotencyKey: input.idempotencyKey, referenceHash: input.referenceHash,
            draftId: options.draftId ?? 'owner-draft', authorizationEpoch: capture.grantEpoch!,
            foregroundRevision: expected.foregroundRevision, quotaRevision: expected.quotaRevision,
            reservationRef: `reservation:${input.idempotencyKey}` };
          published.set(input.idempotencyKey, receipt);
          return { status: 'accepted' as const, receipt };
        });
        if (accepted.status !== 'accepted' || !response) return accepted;
        // Legacy test callbacks simulate receiver replies/lost replies, never admission.
        const result = await response(input);
        const receipt = { ...accepted.receipt, draftId: result?.draftId };
        published.set(input.idempotencyKey, receipt);
        return { status: 'accepted', receipt };
      };
    },
  };
}
