/**
 * KSTAR learning admission (P3) — pure policy with typed decisions.
 *
 * This module answers one question only: may a KSTAR learning artifact be
 * produced or committed *now*, under the authorization the user actually has?
 * It is pure policy: no storage, no model call, no scheduler, no logger, and
 * no runtime import that performs IO at module load. The authorization view is
 * consumed type-only, so the same decision can be replayed in tests and reused
 * by foreground, background and host-side callers.
 *
 * THE THREE AUTHORITIES STAY SEPARATE (D05 / D06 / D08)
 * ----------------------------------------------------
 * 1. Current authorization (authorization-adapter). Read through the owning
 *    service; a default value is never a grant. Background processing needs
 *    `automaticBackground.allowed`, and the *new* KSTAR source needs its own
 *    `sourceAdmitted` flag. An existing nightly/non-KSTAR grant never becomes
 *    a new KSTAR permanent-write authority (`legacy_grant_not_inheritable`).
 * 2. Human confirmation (this module's binding helpers). A permanent knowledge
 *    write or a skill activation always needs a confirmation bound to the
 *    exact content hash, base version and evidence-policy version. Any change
 *    invalidates it; a stale confirmation is `denied`, never re-approved.
 * 3. The user's explicit task instruction ("修改知识"). That is a
 *    `task_action`, not learning: it runs synchronously along the existing
 *    authorization and may only report "已修改" after a real commit receipt.
 *    It never detours through the background/learning path.
 *
 * FAIL-CLOSED DECISIONS
 * ---------------------
 * - `held` / `unknown` / `denied` / `draft_only` are all NOT permission to do
 *   the requested write. Only `admitted` is.
 * - A missing background quota is `unknown` (never `0`, never "unlimited").
 * - A cancelled or exhausted foreground task is not continued in the
 *   background (D13). A future, independent learning request is judged by the
 *   authorization in force *then*, not by this decision.
 * - Reasons are stable codes (AuthorizationHoldCode and learning-specific
 *   codes below), so callers can surface a cause without free-form prose.
 */

import type { AuthorizationHoldCode, CurrentAuthorization } from './authorization-adapter';

// ── Artifact kinds and decisions ─────────────────────────────────────────

/** What a caller wants to produce/commit. Only `draft_candidate` may be
 * produced without a current human confirmation (D06). */
export type LearningArtifactKind = 'draft_candidate' | 'permanent_knowledge' | 'skill_activation';

export const LEARNING_ARTIFACT_KINDS: readonly LearningArtifactKind[] = Object.freeze([
  'draft_candidate',
  'permanent_knowledge',
  'skill_activation',
]);

export type LearningAdmissionStatus = 'admitted' | 'draft_only' | 'held' | 'denied' | 'unknown';

/**
 * Stable reason codes. Authorization hold codes are reused verbatim where they
 * apply; learning-specific codes cover D06 confirmation and D13 quota rules.
 * Positive codes (`draft_admitted`, `human_confirmation_current`, ...) exist so
 * an `admitted` decision is as explainable as a refusal.
 */
export type LearningReasonCode =
  | AuthorizationHoldCode
  | 'authorization_unknown'
  | 'draft_admitted'
  | 'human_confirmation_missing'
  | 'human_confirmation_current'
  | 'confirmation_binding_unverifiable'
  | 'confirmation_content_stale'
  | 'confirmation_base_version_stale'
  | 'confirmation_evidence_policy_stale'
  | 'background_quota_unknown'
  | 'background_quota_invalid'
  | 'background_quota_exhausted'
  | 'foreground_cancelled'
  | 'foreground_exhausted'
  | 'skill_activation_confirmed';

export interface LearningAdmissionDecision {
  admitted: boolean;
  status: LearningAdmissionStatus;
  reasons: LearningReasonCode[];
}

// ── Content identity and human confirmation binding ─────────────────────

/** The exact body identity a write would land on. Ids/paths/hashes only. */
export interface ContentIdentity {
  contentHash: string;
  baseVersion: string;
  evidencePolicyVersion: string;
}

/** A confirmation is valid only for one exact content identity. */
export interface ConfirmationBinding extends ContentIdentity {
  schemaVersion: 1;
}

export type ConfirmationMismatchCode = 'binding_missing' | 'content_hash' | 'base_version' | 'evidence_policy';

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`confirmation binding requires a non-empty ${field}`);
  }
  return value.trim();
}

/**
 * Build the exact binding a human confirmation is issued against. Deterministic
 * and side-effect free; empty values are rejected rather than normalized into a
 * "wildcard" that would match any body.
 */
export function confirmationBinding(
  contentHash: string,
  baseVersion: string,
  evidencePolicyVersion: string,
): ConfirmationBinding {
  return {
    schemaVersion: 1,
    contentHash: requiredString(contentHash, 'contentHash'),
    baseVersion: requiredString(baseVersion, 'baseVersion'),
    evidencePolicyVersion: requiredString(evidencePolicyVersion, 'evidencePolicyVersion'),
  };
}

/**
 * Every way a confirmation binding can fail to describe the current content.
 * An empty list means "valid for exactly this body". A missing side is
 * `binding_missing`: absence is never treated as a match.
 */
export function confirmationMismatch(
  binding: ConfirmationBinding | null | undefined,
  current: ContentIdentity | null | undefined,
): ConfirmationMismatchCode[] {
  if (!binding || !current) return ['binding_missing'];
  const mismatch: ConfirmationMismatchCode[] = [];
  if (typeof binding.contentHash !== 'string' || !binding.contentHash
    || binding.contentHash !== current.contentHash) {
    mismatch.push('content_hash');
  }
  if (typeof binding.baseVersion !== 'string' || !binding.baseVersion
    || binding.baseVersion !== current.baseVersion) {
    mismatch.push('base_version');
  }
  if (typeof binding.evidencePolicyVersion !== 'string' || !binding.evidencePolicyVersion
    || binding.evidencePolicyVersion !== current.evidencePolicyVersion) {
    mismatch.push('evidence_policy');
  }
  return mismatch;
}

/**
 * A confirmation is valid only for the exact content hash, base version and
 * evidence policy it was issued against. Any change — or a missing side —
 * invalidates it.
 */
export function confirmationMatches(
  binding: ConfirmationBinding | null | undefined,
  current: ContentIdentity | null | undefined,
): boolean {
  return confirmationMismatch(binding, current).length === 0;
}

const MISMATCH_REASON: Record<ConfirmationMismatchCode, LearningReasonCode> = {
  binding_missing: 'confirmation_binding_unverifiable',
  content_hash: 'confirmation_content_stale',
  base_version: 'confirmation_base_version_stale',
  evidence_policy: 'confirmation_evidence_policy_stale',
};

/** Map a mismatch list onto the stable learning reason codes. */
export function confirmationMismatchReasons(
  binding: ConfirmationBinding | null | undefined,
  current: ContentIdentity | null | undefined,
): LearningReasonCode[] {
  return [...new Set(confirmationMismatch(binding, current).map(code => MISMATCH_REASON[code]))];
}

// ── Learning write admission ─────────────────────────────────────────────

export interface LearningConfirmationReceipt {
  confirmationId: string;
  binding: ConfirmationBinding;
  confirmedAt?: string;
}

export interface BackgroundBudget {
  limit?: number;
  used?: number;
}

export interface LearningAdmissionInput {
  /** The current authorization view (D08 owning-service read). */
  authorization: CurrentAuthorization;
  artifactKind: LearningArtifactKind;
  /** The new KSTAR source is admitted for model/formation work. */
  sourceAdmitted: boolean;
  /**
   * The background ledger. Required for draft candidacy: an absent quota is
   * `unknown`, never "unlimited". Ignored for human-confirmed permanent writes.
   */
  backgroundBudget?: BackgroundBudget;
  /** The body the caller is about to write/commit (used to verify binding). */
  currentContent?: ContentIdentity;
  /** A human confirmation of the exact body, when one exists. */
  confirmation?: LearningConfirmationReceipt | null;
  /** Foreground ledger state. A stopped task is never continued in background. */
  foreground?: { cancelled?: boolean; exhausted?: boolean };
}

function decision(status: LearningAdmissionStatus, reasons: LearningReasonCode[]): LearningAdmissionDecision {
  return { admitted: status === 'admitted', status, reasons: [...new Set(reasons)] };
}

const PERMANENT_KINDS: readonly LearningArtifactKind[] = Object.freeze(['permanent_knowledge', 'skill_activation']);

type BudgetState = 'available' | 'exhausted' | 'invalid' | 'missing';

/**
 * Mirrors `describeBackgroundBudget` without importing the adapter (this module
 * stays IO-free): a missing/invalid quota is `unknown`, an exhausted quota is a
 * hold, and only `available` allows a background draft.
 */
function budgetState(budget: BackgroundBudget | undefined): BudgetState {
  if (!budget || typeof budget !== 'object') return 'missing';
  const { limit, used } = budget;
  if (typeof limit !== 'number' || typeof used !== 'number'
    || !Number.isInteger(limit) || !Number.isInteger(used) || limit < 0 || used < 0) {
    return 'invalid';
  }
  return used >= limit ? 'exhausted' : 'available';
}

/**
 * Decide whether a KSTAR learning artifact may be produced/committed.
 *
 * Order matters: unreadable authorization and the D08 legacy-grant rule are
 * checked before any model-capable path; a stopped foreground task is checked
 * before background quota; a human-confirmed permanent write ignores the
 * automatic-approval/background gates because the confirmation itself is the
 * authority D06 requires.
 */
export function admitLearningWrite(input: LearningAdmissionInput): LearningAdmissionDecision {
  const authorization = input && input.authorization;
  if (!authorization || authorization.schemaVersion !== 1) {
    return decision('unknown', ['authorization_unknown']);
  }
  if (!authorization.capture) {
    // Unreadable settings are a hold, never an implicit grant.
    return decision('held', ['settings_unreadable']);
  }
  if (!LEARNING_ARTIFACT_KINDS.includes(input.artifactKind)) {
    return decision('denied', ['authorization_unknown']);
  }

  const permanent = PERMANENT_KINDS.includes(input.artifactKind);

  // D08: the old nightly/manual permanent grant is not inheritable by the new
  // KSTAR source, regardless of any automatic approval recorded there.
  if (permanent && authorization.source !== 'kstar_formation') {
    return decision('denied', [
      'legacy_grant_not_inheritable',
      ...(input.sourceAdmitted === true ? [] : ['source_not_admitted' as const]),
    ]);
  }

  // An unadmitted source never reaches a model or a write.
  if (input.sourceAdmitted !== true) {
    return decision('held', ['source_not_admitted']);
  }

  if (!permanent) {
    // D13: no background continuation of a cancelled/exhausted foreground task.
    if (input.foreground && input.foreground.cancelled === true) {
      return decision('denied', ['foreground_cancelled']);
    }
    if (input.foreground && input.foreground.exhausted === true) {
      return decision('denied', ['foreground_exhausted']);
    }
    if (!authorization.automaticBackground || authorization.automaticBackground.allowed !== true) {
      const reasons = authorization.automaticBackground ? authorization.automaticBackground.reasons : [];
      return decision('held', reasons.length ? [...reasons] : ['automatic_processing_disabled']);
    }
    switch (budgetState(input.backgroundBudget)) {
      case 'missing':
        return decision('unknown', ['background_quota_unknown']);
      case 'invalid':
        return decision('unknown', ['background_quota_invalid']);
      case 'exhausted':
        return decision('held', ['background_quota_exhausted']);
      case 'available':
        return decision('admitted', ['draft_admitted']);
      default:
        return decision('unknown', ['background_quota_unknown']);
    }
  }

  // D06: permanent knowledge writes and skill activations need a current human
  // confirmation bound to this exact body. Without one, learning may still
  // produce the draft candidate — nothing more.
  const confirmation = input.confirmation;
  if (!confirmation || typeof confirmation.confirmationId !== 'string'
    || confirmation.confirmationId.trim().length === 0 || !confirmation.binding) {
    return decision('draft_only', ['human_confirmation_missing']);
  }
  const mismatch = confirmationMismatch(confirmation.binding, input.currentContent);
  if (mismatch.includes('binding_missing')) {
    // The caller cannot show the current body identity: fail closed as unknown
    // rather than assuming the confirmation is current.
    return decision('unknown', ['confirmation_binding_unverifiable']);
  }
  if (mismatch.length) {
    return decision('denied', confirmationMismatchReasons(confirmation.binding, input.currentContent));
  }
  return decision('admitted', input.artifactKind === 'skill_activation'
    ? ['human_confirmation_current', 'skill_activation_confirmed']
    : ['human_confirmation_current']);
}

// ── Explicit user task-action write ("修改知识") ──────────────────────────

export type KnowledgeHome = 'ontology' | 'skill';

export type TaskActionReasonCode =
  | AuthorizationHoldCode
  | 'authorization_unknown'
  | 'task_action_not_instructed'
  | 'task_action_target_invalid'
  | 'base_version_conflict'
  | 'commit_receipt_missing'
  | 'commit_receipt_invalid'
  | 'task_action_committed';

export type TaskActionWriteStatus = 'committed' | 'pending' | 'rejected' | 'conflict';

export interface TaskActionWriteInput {
  authorization?: CurrentAuthorization | null;
  /** The explicit user instruction that authorizes this immediate write. */
  instruction?: { source: 'user'; instructionRef: string } | null;
  targetHome?: KnowledgeHome;
  /** Base version the user's instruction was written against, when known. */
  expectedBaseVersion?: string;
  /** Base version the target home reports now, when known. */
  currentBaseVersion?: string;
  /** A real commit receipt from the target writer. Absent => not committed. */
  receipt?: { receiptRef: string } | null;
}

export interface TaskActionWriteDecision {
  committed: boolean;
  status: TaskActionWriteStatus;
  reasons: TaskActionReasonCode[];
}

function taskDecision(
  status: TaskActionWriteStatus,
  reasons: TaskActionReasonCode[],
): TaskActionWriteDecision {
  return { committed: status === 'committed', status, reasons: [...new Set(reasons)] };
}

/**
 * Decide the state of the explicit user-instruction write path.
 *
 * This path is allowed along the existing authorization and is synchronous: it
 * never consults the background budget and is never routed through a learning
 * draft. D06's confirmation rule deliberately does not re-approve a user's own
 * explicit knowledge edit. What it does require is a real commit receipt — a
 * caller may only report "已修改" once `committed` is true.
 */
export function admitTaskActionWrite(input: TaskActionWriteInput): TaskActionWriteDecision {
  const instruction = input && input.instruction;
  if (!instruction || instruction.source !== 'user'
    || typeof instruction.instructionRef !== 'string' || instruction.instructionRef.trim().length === 0) {
    return taskDecision('rejected', ['task_action_not_instructed']);
  }
  if (!input.authorization || input.authorization.schemaVersion !== 1) {
    return taskDecision('rejected', ['authorization_unknown']);
  }
  if (!input.authorization.capture) {
    // Settings became unreadable: fail closed instead of assuming a grant.
    return taskDecision('rejected', ['settings_unreadable']);
  }
  if (input.targetHome !== 'ontology' && input.targetHome !== 'skill') {
    return taskDecision('rejected', ['task_action_target_invalid']);
  }
  if (typeof input.expectedBaseVersion === 'string' && typeof input.currentBaseVersion === 'string'
    && input.expectedBaseVersion !== input.currentBaseVersion) {
    return taskDecision('conflict', ['base_version_conflict']);
  }
  if (!input.receipt) {
    return taskDecision('pending', ['commit_receipt_missing']);
  }
  if (typeof input.receipt.receiptRef !== 'string' || input.receipt.receiptRef.trim().length === 0) {
    // An empty receipt ref is not a receipt; the write still is not committed.
    return taskDecision('pending', ['commit_receipt_invalid']);
  }
  return taskDecision('committed', ['task_action_committed']);
}
