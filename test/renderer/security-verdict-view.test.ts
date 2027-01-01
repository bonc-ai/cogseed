import { describe, expect, it } from 'vitest';
import {
  formatDay, receiptCounts, receiptNeedsAttention, receiptVerdictKey, receiptVerdictLabelKey,
  skillSecurityCounts, skillVerdictKey, withheldHintKey,
} from '../../src/renderer-next/src/securityView';

describe('security page verdict presentation', () => {
  it('counts a waived refusal separately instead of as another block', () => {
    const counts = receiptCounts([
      { decision: 'blocked', verdict: { key: 'blocked' } },
      { decision: 'blocked', verdict: { key: 'blocked_overridden' } },
      { decision: 'risk', securityNotable: true, verdict: { key: 'risk' } },
      { decision: 'risk', securityNotable: false, verdict: { key: 'declaration' } },
      { decision: 'pass', verdict: { key: 'pass' } },
    ]);
    expect(counts).toEqual({ all: 5, blocked: 1, waived: 1, risk: 1, declaration: 1, pass: 1, unchecked: 0 });
  });

  it('keeps paused, unknown and never-scanned skills in the totals without treating them as passes', () => {
    const counts = receiptCounts([
      { decision: 'pass', verdict: { key: 'paused' } },
      { decision: 'future-state' },
      { decision: 'pass', verdict: { key: 'unchecked' } },
    ], 2);
    expect(counts).toEqual({ all: 5, blocked: 1, waived: 0, risk: 0, declaration: 0, pass: 0, unchecked: 4 });
  });

  it('keeps blocked, waived and risk receipts visible for action', () => {
    expect(receiptNeedsAttention({ decision: 'blocked', verdict: { key: 'blocked' } })).toBe(true);
    expect(receiptNeedsAttention({ decision: 'blocked', verdict: { key: 'blocked_overridden' } })).toBe(true);
    expect(receiptNeedsAttention({ decision: 'risk', securityNotable: true })).toBe(true);
    expect(receiptNeedsAttention({ decision: 'pass', verdict: { key: 'pass' } })).toBe(false);
    expect(receiptNeedsAttention({ decision: 'risk', securityNotable: false })).toBe(false);
  });

  it('uses the main-resolved verdict and falls back only for older receipts', () => {
    expect(receiptVerdictKey({
      decision: 'blocked', securityNotable: true, verdict: { key: 'blocked_overridden' },
    })).toBe('blocked_overridden');
    expect(receiptVerdictKey({ decision: 'blocked' })).toBe('blocked');
    expect(receiptVerdictKey({ decision: 'risk', securityNotable: false })).toBe('declaration');
    expect(receiptVerdictKey({ decision: 'future-state' })).toBe('unchecked');
    expect(receiptVerdictLabelKey({
      decision: 'blocked', verdict: { key: 'blocked' },
    })).toBe('settings.security.decision_blocked_local');
    expect(receiptVerdictLabelKey({
      decision: 'blocked', verdict: { key: 'blocked' }, verdictSource: 'deep',
    })).toBe('settings.security.decision_blocked_deep');
  });
});

describe('skills catalog security presentation', () => {
  it('maps skill security state to the main-resolved verdict', () => {
    expect(skillVerdictKey({ security: { status: 'withheld', verdict: { key: 'blocked_overridden' } } }))
      .toBe('blocked_overridden');
    expect(skillVerdictKey({ security: { status: 'withheld' } })).toBe('blocked');
    expect(skillVerdictKey({ security: { status: 'verified' } })).toBe('pass');
    expect(skillVerdictKey({})).toBe('unchecked');
  });

  it('counts verified, risky, waived, withheld and unchecked skills for the catalog banner', () => {
    expect(skillSecurityCounts([
      { security: { status: 'verified', verdict: { key: 'pass' } } },
      { security: { status: 'risk', verdict: { key: 'risk' } } },
      { security: { status: 'withheld', verdict: { key: 'blocked_overridden' } } },
      { security: { status: 'withheld', verdict: { key: 'blocked' } } },
      { security: { status: 'unchecked' } },
      {},
    ])).toEqual({ verified: 1, risk: 1, waived: 1, withheld: 1, unchecked: 1 });
  });

  it('splits withheld hints by cause and formats override deadlines', () => {
    expect(withheldHintKey('blocked_by_findings')).toBe('skills.security_withheld_scan_hint');
    expect(withheldHintKey('payload_changed')).toBe('skills.security_withheld_hint');
    expect(withheldHintKey('scanner_upgraded')).toBe('skills.security_withheld_stale_hint');
    expect(withheldHintKey('something_else')).toBe('skills.security_withheld_hint_generic');
    expect(formatDay(Date.UTC(2026, 11, 15, 12))).toMatch(/^2026-12-1[45]$/);
    expect(formatDay(undefined)).toBe('—');
  });
});
