/**
 * Shared contribution state machine for Skill and Agent submissions.
 *
 * Both types share the same session, declaration, preview-confirmation,
 * idempotent delivery and cancellation semantics. Only the package producer
 * (how a preview becomes a package plus manifest) and a couple of admission
 * details differ, and those stay in `skill-contribution.ts` /
 * `agent-contribution.ts` as hooks.
 */
import type { IdentityGateResult } from './identity';
import { missingDeclarations, termsStale, type DeclarationKind } from './declarations';
import { buildPreview, type PreviewManifest } from './preview';
import type { PackageSnapshot } from './package';
import { endSession, type ContributionSession } from './session';
import type { TermsState } from './terms';
import type { checkPackageLimits } from './agent-package-rules';

export type PackageLimitViolations = ReturnType<typeof checkPackageLimits>;

/** Union covers both types: Agent-only reasons simply never come from Skill. */
export type ConfirmResult =
  | { confirmed: true }
  | { confirmed: false; reason: 'declarations_missing'; missing: DeclarationKind[] }
  | { confirmed: false; reason: 'terms_stale'; terms_state: TermsState }
  | { confirmed: false; reason: 'digest_mismatch'; preview: PreviewManifest }
  | { confirmed: false; reason: 'package_limits'; violations: PackageLimitViolations }
  | { confirmed: false; reason: 'hints_unacknowledged'; count: number };

export type SubmitResult =
  | { ok: true; delivery: 'arrived'; result: unknown }
  | { ok: false; reason: string; [extra: string]: unknown }
  | { ok: false; apiError: unknown };

export type PreviewAccept =
  | { ok: true; snapshot: PackageSnapshot; idempotencyKey: string }
  | ConfirmResult;

export interface ConfirmHooks {
  /** Type-specific gate after declarations and before terms (e.g. Agent hints). */
  precheck?: (session: ContributionSession) => ConfirmResult | null;
  /** Build the immutable bytes and idempotency key bound to the confirmed digest. */
  accept: (session: ContributionSession, preview: PreviewManifest) => PreviewAccept;
}

/**
 * The one confirm sequence: declaration gate → optional type gate → terms
 * freshness → exact digest match → capture immutable package + idempotency key.
 */
export async function confirmContributionPreview(
  session: ContributionSession, admission: { outcome: string } | null | undefined,
  digest: string, fetchTerms: () => Promise<TermsState>, hooks: ConfirmHooks,
): Promise<ConfirmResult> {
  if (admission?.outcome !== 'pass') throw new Error('admission not passed');

  const missing = missingDeclarations(session.declarations);
  if (missing.length) return { confirmed: false, reason: 'declarations_missing', missing };

  const blocked = hooks.precheck?.(session) ?? null;
  if (blocked) return blocked;

  const termsState = await fetchTerms();
  const currentTerms = termsState.status === 'open' ? termsState.terms : null;
  if (termsStale(session.declarations.terms, currentTerms)) {
    session.declarations.terms = null;
    return { confirmed: false, reason: 'terms_stale', terms_state: termsState };
  }

  const current = buildPreview(session.staging);
  if (!digest || digest !== current.digest) return { confirmed: false, reason: 'digest_mismatch', preview: current };

  const accepted = hooks.accept(session, current);
  if ('confirmed' in accepted) return accepted;
  session.confirmedPreview = current;
  session.confirmedPackage = accepted.snapshot;
  session.idempotencyKey = accepted.idempotencyKey;
  return { confirmed: true };
}

export interface SubmitHooks {
  /** Type-specific validation + manifest build after identity and snapshot checks. */
  prepare: (identity: IdentityGateResult & { accountId: string }) =>
    Promise<{ ok: true; manifest: Record<string, unknown> } | { ok: false; reason: string; [extra: string]: unknown }>
    | { ok: true; manifest: Record<string, unknown> }
    | { ok: false; reason: string; [extra: string]: unknown };
}

export interface SubmitTransportDeps {
  gateIdentity: (uid: string) => Promise<IdentityGateResult>;
  createSubmission: (uid: string, args: {
    idempotencyKey: string;
    manifest: Record<string, unknown>;
    packageBytes: Buffer;
    signal?: AbortSignal;
  }) => Promise<unknown>;
}

/**
 * The one delivery tail: confirmed bytes exist → still the same snapshot →
 * identity ready → type-specific payload checks → send the exact captured bytes
 * → end the session on arrival. Cancellation keeps the confirmed bytes and key
 * for a same-key retry.
 */
export async function submitConfirmedContribution(args: {
  uid: string;
  token: string;
  session: ContributionSession;
  deps: SubmitTransportDeps;
  prepare: SubmitHooks['prepare'];
}): Promise<SubmitResult> {
  const { uid, token, session, deps } = args;
  if (!session.confirmedPreview || !session.confirmedPackage || !session.idempotencyKey) {
    throw new Error('preview_not_confirmed');
  }
  const now = buildPreview(session.staging);
  if (now.digest !== session.confirmedPreview.digest) return { ok: false, reason: 'snapshot_drift' };

  const identity = await deps.gateIdentity(uid);
  if (identity.outcome !== 'ready' || !identity.accountId) {
    return { ok: false, reason: identity.reason ?? 'identity_unavailable' };
  }

  const prepared = await args.prepare(identity as IdentityGateResult & { accountId: string });
  if (prepared.ok === false) return prepared;

  const controller = new AbortController();
  session.uploadController = controller;
  try {
    const result = await deps.createSubmission(uid, {
      idempotencyKey: session.idempotencyKey,
      manifest: prepared.manifest,
      packageBytes: session.confirmedPackage.bytes,
      signal: controller.signal,
    });
    session.uploadController = null;
    await endSession(uid, token);
    return { ok: true, delivery: 'arrived', result };
  } catch (err) {
    const cancelled = session.uploadController?.signal.aborted === true;
    session.uploadController = null;
    if (cancelled) return { ok: false, reason: 'upload_cancelled', retryable: true, delivery: 'not_confirmed' };
    return { ok: false, apiError: err };
  }
}
