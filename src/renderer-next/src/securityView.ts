/** Presentation-only reductions of the main-resolved security verdicts. */

export type SecurityVerdictKey =
  | 'blocked'
  | 'blocked_overridden'
  | 'risk'
  | 'declaration'
  | 'pass'
  | 'unchecked'
  | 'paused';

export interface SecurityReceiptView {
  decision: string;
  securityNotable?: boolean;
  verdict?: {
    key: SecurityVerdictKey;
    rule?: string;
    level?: string;
    overrideUntil?: number;
    overrideAt?: number;
    overrideReason?: string;
    loadable?: boolean;
  };
  verdictSource?: string;
}

const VERDICT_KEYS: readonly SecurityVerdictKey[] = [
  'blocked', 'blocked_overridden', 'risk', 'declaration', 'pass', 'unchecked', 'paused',
];

export function receiptVerdictKey(receipt: SecurityReceiptView): SecurityVerdictKey {
  const resolved = receipt.verdict?.key;
  if (resolved && VERDICT_KEYS.includes(resolved)) return resolved;
  // Older payloads may not carry `verdict`. Keep the fallback conservative:
  // an unknown decision is never presented as a pass.
  if (receipt.decision === 'blocked') return 'blocked';
  if (receipt.decision === 'risk') return receipt.securityNotable === false ? 'declaration' : 'risk';
  if (receipt.decision === 'pass') return 'pass';
  return 'unchecked';
}

export function receiptVerdictLabelKey(receipt: SecurityReceiptView): string {
  const key = receiptVerdictKey(receipt);
  if (key === 'blocked') {
    return receipt.verdictSource === 'deep'
      ? 'settings.security.decision_blocked_deep'
      : 'settings.security.decision_blocked_local';
  }
  return `settings.security.decision_${key}`;
}

export function receiptNeedsAttention(receipt: SecurityReceiptView): boolean {
  const key = receiptVerdictKey(receipt);
  return key === 'blocked' || key === 'blocked_overridden' || key === 'risk' || key === 'paused';
}

/** Keep the security summary and its filters on the same main-resolved verdict. */
export function receiptBucket(receipt: SecurityReceiptView) {
  const key = receiptVerdictKey(receipt);
  if (key === 'paused') return 'blocked';
  if (key === 'blocked_overridden') return 'waived';
  return key;
}

export function receiptCounts(receipts: readonly SecurityReceiptView[], withoutReceipt = 0) {
  // The trust list can include external skills absent from the local catalog.
  const counts = {
    all: receipts.length + withoutReceipt, blocked: 0, waived: 0, risk: 0,
    declaration: 0, pass: 0, unchecked: withoutReceipt,
  };
  for (const receipt of receipts) counts[receiptBucket(receipt)] += 1;
  return counts;
}

export interface SkillSecurityView {
  status?: string;
  verdict?: {
    key: SecurityVerdictKey;
    rule?: string;
    level?: string;
    overrideUntil?: number;
    overrideAt?: number;
    overrideReason?: string;
  };
  reason?: string;
  scannedAt?: string;
  securityScore?: number;
  findingCount?: number;
  rulesDegraded?: boolean;
  isolated?: boolean;
  scanner?: string;
  rulesetVersion?: string;
  validatorVersion?: string;
  verdictSource?: string;
}

/** Milliseconds → yyyy-MM-dd, or '—' when the value cannot be a date. */
export function formatDay(ms: number | undefined | null): string {
  const date = new Date(Number(ms));
  if (!Number.isFinite(date.getTime()) || ms == null) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Why a withheld skill is inert, as a locale key. Mirrors the classic cards. */
export function withheldHintKey(reason: string | undefined): string {
  switch (String(reason || '')) {
    case 'blocked_by_findings':
      return 'skills.security_withheld_scan_hint';
    case 'payload_changed':
    case 'payload_unreadable':
      return 'skills.security_withheld_hint';
    case 'validator_upgraded':
    case 'ruleset_changed':
    case 'scanner_ruleset_changed':
    case 'scanner_upgraded':
    case 'blocked_source_missing':
      return 'skills.security_withheld_stale_hint';
    default:
      return 'skills.security_withheld_hint_generic';
  }
}

export function skillVerdictKey(skill: { security?: SkillSecurityView | undefined }): SecurityVerdictKey {
  const key = skill.security?.verdict?.key;
  if (key && VERDICT_KEYS.includes(key)) return key;
  if (skill.security?.status === 'withheld') return 'blocked';
  if (skill.security?.status === 'risk') return 'risk';
  if (skill.security?.status === 'verified') return 'pass';
  return 'unchecked';
}

/** Counts for the skills-catalog security banner. */
export function skillSecurityCounts(skills: readonly { security?: SkillSecurityView | undefined }[]) {
  const counts = { verified: 0, risk: 0, waived: 0, withheld: 0, unchecked: 0 };
  for (const skill of skills) {
    if (!skill.security?.status) continue;
    const key = skillVerdictKey(skill);
    if (key === 'blocked_overridden') counts.waived += 1;
    else if (key === 'blocked' || key === 'paused') counts.withheld += 1;
    else if (key === 'risk' || key === 'declaration') counts.risk += 1;
    else if (key === 'pass') counts.verified += 1;
    else counts.unchecked += 1;
  }
  return counts;
}
