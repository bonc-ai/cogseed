/**
 * How a skill trust verdict should be read.
 *
 * WHY THIS IS A LEAF MODULE
 * `skill_trust.ts` owns the receipts and `skill_reverify.ts` owns the report that
 * produces their decision; importing one from the other closes a cycle. The
 * alternative — spelling the same judgement out at each call site — is not
 * hypothetical: two surfaces read the same 59 receipts and disagreed, because
 * only one of them knew that a `risk` decision can be driven entirely by
 * declaration hygiene. One predicate, one home.
 *
 * ZERO DEPENDENCIES on purpose (same shape as `skill_id.ts`): importable from
 * features, IPC and tests without pulling storage or the report pipeline in.
 */

/** The receipt fields these judgements read. Structural, so callers need not import the type. */
export interface VerdictFields {
  decision?: string;
  topRule?: string;
  topLevel?: string;
}

/**
 * Authoring-completeness rule families, which describe declaration quality rather
 * than safety.
 *
 * The shape rules require standard artifacts of every skill ("declare `use_when`",
 * "add an output contract", "declare a staged ceiling"). They fire at MEDIUM
 * across nearly the whole existing library — measured on a real profile, 59 of 60
 * receipts recorded `risk` and **every one** was driven by these families while
 * the deep scanner scored the same skills 100/100:
 *
 *   57 × `shape_staged_ceiling_missing`
 *    1 × `frontmatter_name_invalid`
 *    1 × `frontmatter_description_too_long`
 *    1 × a skill whose eight violations were `frontmatter_extension_field` ×3,
 *        `frontmatter_description_too_long`, `skill_meta_category_missing`,
 *        `skill_meta_routing_incomplete` and two shape rules
 *
 * Not one security finding among them. A missing contract is a real authoring gap
 * and the quality report lists it in full, but it is not a reason to tell the user
 * a skill is a security risk.
 *
 * Listed as completeness families rather than "everything that is not a security
 * rule" on purpose: a future security rule must never be swallowed into
 * "convention" by default. A new completeness family lands as a visible false
 * risk instead — noisy, but not silent.
 */
const COMPLETENESS_RULE_PREFIXES = ['shape_', 'frontmatter_', 'skill_meta_', 'agent_'];

/** Convention (`true`) vs substantive (`false`) rule, by rule id. */
export function isConventionRule(rule: string): boolean {
  const id = String(rule || '');
  return COMPLETENESS_RULE_PREFIXES.some((prefix) => id.startsWith(prefix));
}

/**
 * Whether a receipt's verdict is worth showing as a **security** risk.
 *
 * `decision: 'risk'` means "the scan recorded at least one violation of any
 * level", which includes the declaration nits above. `topLevel` is the height of
 * the finding that produced the verdict and `topRule` names it, so the pair is
 * enough to tell a security verdict from a bookkeeping one — and both are
 * persisted, so this needs no rescan.
 *
 * A receipt written before `topLevel` existed carries no level and is treated as
 * not notable rather than assumed severe; the next rescan fills it in. Consumers
 * must still show the raw decision somewhere: this predicate decides *emphasis*,
 * never whether the user may see the finding.
 */
export function securityNotableOf(receipt: VerdictFields): boolean {
  // `blocked` is what an overridden install records (the refusal is kept verbatim
  // — see `skill_trust._receiptDecisionOf`), and by construction it is never
  // bookkeeping: the scanner refused the content. It has to stay notable, or the
  // one skill the user knowingly accepted risk on is the one the security page
  // de-emphasises.
  if (receipt.decision === 'blocked') return true;
  if (receipt.decision !== 'risk') return false;
  if (isConventionRule(receipt.topRule || '')) return false;
  return receipt.topLevel === 'EXTREME' || receipt.topLevel === 'MEDIUM';
}

/**
 * What one receipt means for the user, as a single object every surface renders.
 *
 * The 安全与信任 page used to derive this itself from `decision` + `topRule` +
 * `userOverride`, while the skills library derived it again from
 * `partitionSkillsByTrust` and a fresh report derived it a third time. That is
 * how one skill could read "已拦截" in the table, "可以使用" in the drawer and
 * "未通过安检" on its card at the same time. Keys are rendered verbatim; no
 * surface re-derives them.
 */
export type SecurityVerdictKey =
  /** Refused, and the refusal is in force: the load gate holds this skill back. */
  | 'blocked'
  /** Refused, but a dated user waiver keeps it loadable. The refusal is not erased. */
  | 'blocked_overridden'
  /** Substantive finding below the refusal line. */
  | 'risk'
  /** Bookkeeping only (missing `_meta.json` category, frontmatter shape, …). */
  | 'declaration'
  | 'pass'
  /** No receipt on record: nothing was checked yet. */
  | 'unchecked'
  /**
   * Held back for a reason that is not a finding — the bytes moved after install,
   * or the rules that produced the receipt are gone. Not loadable, and not the
   * same sentence as "a scan refused this".
   */
  | 'paused';

export interface SecurityVerdict {
  key: SecurityVerdictKey;
  /** Rule behind a blocked/risk verdict, when the receipt recorded one. */
  rule?: string;
  level?: 'EXTREME' | 'MEDIUM' | 'LOW';
  /**
   * Epoch ms until which a manual waiver keeps a refused skill loadable.
   *
   * Present only while the waiver is in force; an expired one is not carried
   * forward, because "waived" must stop being true the moment it lapses.
   */
  overrideUntil?: number;
  /** Epoch ms when the waiver was granted, for the audit line. */
  overrideAt?: number;
  /** The user's stated reason, shown next to the waiver. */
  overrideReason?: string;
  /** Whether the load gate would admit this skill right now. */
  loadable: boolean;
}

/** Receipt fields this module reads. Structural, so callers need no import. */
export interface VerdictOverrideFields {
  userOverride?: {
    outcome?: string;
    at?: number;
    expiresAt?: number;
    reason?: string;
  } | null;
}

export interface VerdictInputFields extends VerdictFields, VerdictOverrideFields {}

function activeOverride(
  override: VerdictOverrideFields['userOverride'],
  now: number,
): { until?: number; at?: number; reason?: string } | null {
  if (!override) return null;
  // No expiry means an install-time consent, which does not lapse.
  if (typeof override.expiresAt === 'number' && now >= override.expiresAt) return null;
  return {
    ...(typeof override.expiresAt === 'number' ? { until: override.expiresAt } : {}),
    ...(typeof override.at === 'number' && override.at > 0 ? { at: override.at } : {}),
    ...(typeof override.reason === 'string' && override.reason.trim()
      ? { reason: override.reason.trim() } : {}),
  };
}

/**
 * Narrow a persisted level to the three values the UI knows.
 *
 * `VerdictFields.topLevel` is a loose string because it comes off disk; an
 * unknown value stays unlabeled rather than reaching a renderer that switches
 * on it.
 */
function knownLevel(value: unknown): 'EXTREME' | 'MEDIUM' | 'LOW' | undefined {
  return value === 'EXTREME' || value === 'MEDIUM' || value === 'LOW' ? value : undefined;
}

/**
 * Resolve one receipt into the verdict a surface should render.
 *
 * `unchecked` is returned for a missing receipt — including receipts written
 * before `topLevel` existed, which are still verdicts, so they pass through the
 * normal branch.
 */
export function securityVerdictOf(
  receipt: VerdictInputFields | null | undefined,
  now = Date.now(),
): SecurityVerdict {
  if (!receipt) return { key: 'unchecked', loadable: true };
  const override = activeOverride(receipt.userOverride, now);
  const level = knownLevel(receipt.topLevel);
  const ruleBits: Pick<SecurityVerdict, 'rule' | 'level'> = {
    ...(receipt.topRule ? { rule: receipt.topRule } : {}),
    ...(level ? { level } : {}),
  };
  if (receipt.decision === 'blocked') {
    if (override) {
      return {
        key: 'blocked_overridden',
        ...ruleBits,
        ...(override.until ? { overrideUntil: override.until } : {}),
        ...(override.at ? { overrideAt: override.at } : {}),
        ...(override.reason ? { overrideReason: override.reason } : {}),
        loadable: true,
      };
    }
    return { key: 'blocked', ...ruleBits, loadable: false };
  }
  if (receipt.decision === 'risk') {
    return securityNotableOf(receipt)
      ? { key: 'risk', ...ruleBits, loadable: true }
      : { key: 'declaration', ...ruleBits, loadable: true };
  }
  if (receipt.decision === 'pass') return { key: 'pass', loadable: true };
  // An unexpected decision is not a pass. Reading it as one is how a future
  // state silently becomes "fine" in every surface at once.
  return { key: 'unchecked', loadable: true };
}
