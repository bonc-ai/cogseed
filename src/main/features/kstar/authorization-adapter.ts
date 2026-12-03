/**
 * Read-only view of the user's *current* authorization (P0).
 *
 * Nothing here edits settings, mints a grant, or widens a source. It reads the
 * owning service (`recall/capture-settings`) and normalizes what is recorded
 * now. A default value is never reported as an authorization, and an
 * unreadable record is a hold, not an implicit grant.
 *
 * Two sources stay distinct (D08 / FK-08 / FK-09):
 * - `existing_nightly`: the already-shipped nightly recall pipeline. Its own
 *   normalized settings keep applying.
 * - `kstar_formation`: the retired generic producer remains held until its
 *   source-proof consumer is wired. PR candidates have per-candidate admission;
 *   the independent draft intake supplies its own explicit source override and
 *   current user grant. Neither implies permanent/model authority here.
 */

import { createLogger } from '../../logger';

const log = createLogger('kstar.authorization');

export type AuthorizationOperation = 'automatic_background' | 'permanent_write';

export type AuthorizationSource = 'existing_nightly' | 'kstar_formation';

export type AuthorizationHoldCode =
  | 'settings_unreadable'
  | 'settings_not_recorded'
  | 'automatic_processing_disabled'
  | 'automatic_confirmation_disabled'
  | 'grant_epoch_missing'
  | 'source_not_admitted'
  | 'legacy_grant_not_inheritable'
  | 'authorization_changed';

export interface NormalizedCaptureAuthorization {
  stored: boolean;
  enabled: boolean;
  autoApproval: boolean;
  executionPolicy: 'smart' | 'nightly' | 'manual';
  grantEpoch?: string;
  grantedAt?: string;
  policyVersion?: number;
  updatedAt?: string;
}

export interface CurrentAuthorization {
  schemaVersion: 1;
  readAt: string;
  source: AuthorizationSource;
  capture: NormalizedCaptureAuthorization | null;
  /** D05: reading/projecting inside the current scope needs no extra prompt. */
  readOnlyProjection: true;
  automaticBackground: { allowed: boolean; reasons: AuthorizationHoldCode[] };
  permanentWrite: { allowed: boolean; reasons: AuthorizationHoldCode[] };
}

export interface AuthorizationAdapterDeps {
  readSettings?: (userId: string) => Promise<{
    enabled: boolean;
    autoApproval: boolean;
    executionPolicy: 'smart' | 'nightly' | 'manual';
    autoApprovalEpoch?: string;
    autoApprovalEnabledAt?: string;
    autoApprovalPolicyVersion?: number;
    updatedAt?: string;
  }>;
  readStoredSettings?: (userId: string) => Promise<Record<string, unknown> | null>;
  /** Explicit admission for the calling source; default generic producer is held. */
  kstarSourceAdmitted?: () => boolean;
  now?: () => string;
}

async function defaultReadSettings(userId: string): ReturnType<NonNullable<AuthorizationAdapterDeps['readSettings']>> {
  const { readRecallCaptureSettings } = await import('../recall/capture-settings');
  return readRecallCaptureSettings(userId);
}

async function defaultReadStoredSettings(userId: string): Promise<Record<string, unknown> | null> {
  const { readRecallJsonRecord } = await import('../recall/store');
  for (const collection of ['capture-settings']) {
    try {
      const record = await readRecallJsonRecord(userId, collection, 'settings');
      if (record) return record as Record<string, unknown>;
    } catch (error) {
      log.warn('stored capture settings read failed', { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }
  return null;
}

function defaultKstarSourceAdmitted(): boolean {
  // Task2B must prove the generic producer's source before admitting it. This
  // is independent of PR per-candidate admission and the draft-only receiver.
  return false;
}

function dedupe(codes: readonly AuthorizationHoldCode[]): AuthorizationHoldCode[] {
  return [...new Set(codes)];
}

/**
 * Read the current authorization. Never throws for a missing/blocked grant —
 * the caller gets a view with explicit hold reasons so it can pause visibly.
 * A storage failure is reported as `settings_unreadable` (and logged) rather
 * than being converted into "allowed".
 */
export async function readCurrentAuthorization(
  userId: string,
  options: { source: AuthorizationSource } & AuthorizationAdapterDeps = { source: 'existing_nightly' },
): Promise<CurrentAuthorization> {
  const now = options.now?.() ?? new Date().toISOString();
  const deps = options;
  let capture: NormalizedCaptureAuthorization | null = null;
  let unreadable = false;
  try {
    const settings = await (deps.readSettings ?? defaultReadSettings)(userId);
    const stored = deps.readStoredSettings ?? defaultReadStoredSettings;
    const raw = await stored(userId);
    capture = {
      stored: raw !== null && raw !== undefined,
      enabled: settings.enabled === true,
      autoApproval: settings.autoApproval === true,
      executionPolicy: settings.executionPolicy,
      ...(settings.autoApprovalEpoch ? { grantEpoch: settings.autoApprovalEpoch } : {}),
      ...(settings.autoApprovalEnabledAt ? { grantedAt: settings.autoApprovalEnabledAt } : {}),
      ...(settings.autoApprovalPolicyVersion !== undefined
        ? { policyVersion: settings.autoApprovalPolicyVersion } : {}),
      ...(settings.updatedAt ? { updatedAt: settings.updatedAt } : {}),
    };
  } catch {
    unreadable = true;
  }

  const admission = deps.kstarSourceAdmitted
    ? deps.kstarSourceAdmitted()
    : defaultKstarSourceAdmitted();

  const backgroundReasons: AuthorizationHoldCode[] = [];
  const permanentReasons: AuthorizationHoldCode[] = [];
  if (unreadable || !capture) {
    backgroundReasons.push('settings_unreadable');
    permanentReasons.push('settings_unreadable');
  } else {
    if (!capture.stored) {
      backgroundReasons.push('settings_not_recorded');
      permanentReasons.push('settings_not_recorded');
    }
    if (!capture.enabled || capture.executionPolicy === 'manual') {
      // `manual` is an explicit opt-out of automatic processing; the owning
      // reader normalizes it to `enabled: false` too, but a manual policy on
      // its own still must not authorize a background call.
      backgroundReasons.push('automatic_processing_disabled');
    }
    if (!capture.autoApproval) permanentReasons.push('automatic_confirmation_disabled');
    else if (!capture.grantEpoch || !capture.grantedAt) permanentReasons.push('grant_epoch_missing');
    if (options.source === 'kstar_formation') {
      // The new source needs its own explicit admission. Inheriting the old
      // nightly grant here is exactly the migration D08 forbids.
      if (!admission) {
        backgroundReasons.push('source_not_admitted');
        permanentReasons.push('source_not_admitted', 'legacy_grant_not_inheritable');
      }
    }
  }
  return {
    schemaVersion: 1,
    readAt: now,
    source: options.source,
    capture,
    readOnlyProjection: true,
    automaticBackground: { allowed: backgroundReasons.length === 0, reasons: dedupe(backgroundReasons) },
    permanentWrite: { allowed: permanentReasons.length === 0, reasons: dedupe(permanentReasons) },
  };
}

export interface AuthorizationChangedFailure {
  ok: false;
  code: 'authorization_changed' | 'authorization_snapshot_missing';
  detail: string;
}

/**
 * Re-read immediately before a queued call actually spends a model/tool budget.
 * A revoked grant, a re-recorded epoch, or any change to the policy version
 * between queueing and dispatch invalidates the queued authorization.
 */
export async function assertAuthorizationCurrent(
  userId: string,
  snapshot: CurrentAuthorization,
  options: AuthorizationAdapterDeps & { operation?: AuthorizationOperation } = {},
): Promise<{ ok: true } | AuthorizationChangedFailure> {
  if (!snapshot || snapshot.schemaVersion !== 1
    || !['existing_nightly', 'kstar_formation'].includes(snapshot.source)) {
    return { ok: false, code: 'authorization_snapshot_missing', detail: 'authorization snapshot missing' };
  }
  const current = await readCurrentAuthorization(userId, { ...options, source: snapshot.source });
  const before = snapshot.capture;
  const after = current.capture;
  if (!before || !after) {
    return { ok: false, code: 'authorization_changed', detail: 'capture settings became unreadable' };
  }
  const operation = options.operation ?? 'automatic_background';
  if (operation !== 'automatic_background' && operation !== 'permanent_write') {
    return { ok: false, code: 'authorization_changed', detail: 'unknown authorization operation' };
  }
  const verdict = operation === 'permanent_write' ? 'permanentWrite' : 'automaticBackground';
  // Equality of two denied snapshots is never a grant. The original queued
  // snapshot and the owning service's current view must both allow this action.
  if (before.stored !== true || after.stored !== true
    || snapshot[verdict]?.allowed !== true || current[verdict]?.allowed !== true
    || snapshot[verdict]?.reasons?.length !== 0 || current[verdict]?.reasons?.length !== 0) {
    return { ok: false, code: 'authorization_changed', detail: `${verdict} not authorized` };
  }
  const changed: string[] = [];
  // `stored` covers "the persisted grant record disappeared while the owning
  // reader still synthesizes identical defaults" — that is a revocation, not a
  // no-op.
  if (before.stored !== after.stored) changed.push('stored');
  if (before.enabled !== after.enabled) changed.push('enabled');
  if (before.autoApproval !== after.autoApproval) changed.push('autoApproval');
  if (before.executionPolicy !== after.executionPolicy) changed.push('executionPolicy');
  if (before.grantEpoch !== after.grantEpoch) changed.push('grantEpoch');
  if (before.grantedAt !== after.grantedAt) changed.push('grantedAt');
  if (before.policyVersion !== after.policyVersion) changed.push('policyVersion');
  // Compare the effective verdicts in BOTH directions. A narrowed verdict
  // (allowed→denied, admission revoked) must invalidate a queued snapshot just
  // like a widened one.
  const sameVerdict = (
    left: { allowed: boolean; reasons: readonly string[] },
    right: { allowed: boolean; reasons: readonly string[] },
  ): boolean => left.allowed === right.allowed
    && JSON.stringify([...left.reasons].sort()) === JSON.stringify([...right.reasons].sort());
  if (!sameVerdict(snapshot.automaticBackground, current.automaticBackground)) {
    changed.push('automaticBackground');
  }
  if (!sameVerdict(snapshot.permanentWrite, current.permanentWrite)) changed.push('permanentWrite');
  if (changed.length) {
    return { ok: false, code: 'authorization_changed', detail: changed.join(',') };
  }
  return { ok: true };
}

export type BackgroundBudgetState = 'available' | 'exhausted' | 'unauthorized' | 'unknown';

/**
 * D13: foreground and background have separate ledgers. A missing limit is
 * `unknown`, never `0` (which would read as "no budget left" or as unlimited
 * depending on the caller). Background work never continues a cancelled or
 * exhausted foreground task.
 */
export function describeBackgroundBudget(input: {
  authorization: CurrentAuthorization;
  limit?: number;
  used?: number;
  foregroundCancelled?: boolean;
  foregroundExhausted?: boolean;
}): { state: BackgroundBudgetState; reasons: string[] } {
  const reasons: string[] = [];
  if (input.foregroundCancelled) reasons.push('foreground_cancelled');
  if (input.foregroundExhausted) reasons.push('foreground_exhausted');
  if (reasons.length) return { state: 'unauthorized', reasons };
  if (!input.authorization.automaticBackground.allowed) {
    return { state: 'unauthorized', reasons: [...input.authorization.automaticBackground.reasons] };
  }
  if (input.limit === undefined || input.used === undefined) {
    return { state: 'unknown', reasons: ['background_quota_not_reported'] };
  }
  if (!Number.isInteger(input.limit) || input.limit < 0 || !Number.isInteger(input.used) || input.used < 0) {
    return { state: 'unknown', reasons: ['background_quota_invalid'] };
  }
  if (input.used >= input.limit) return { state: 'exhausted', reasons: ['background_quota_exhausted'] };
  return { state: 'available', reasons: [] };
}
