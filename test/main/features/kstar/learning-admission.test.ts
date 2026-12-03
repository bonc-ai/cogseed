import { describe, expect, it } from 'vitest';
import {
  admitLearningWrite,
  admitTaskActionWrite,
  confirmationBinding,
  confirmationMatches,
  confirmationMismatch,
  type ContentIdentity,
} from '../../../../src/main/features/kstar/learning-admission';
import type { CurrentAuthorization } from '../../../../src/main/features/kstar/authorization-adapter';

function authorization(overrides: Partial<CurrentAuthorization> = {}): CurrentAuthorization {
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

const content: ContentIdentity = {
  contentHash: 'hash-1',
  baseVersion: 'base-1',
  evidencePolicyVersion: 'evidence-1',
};

const confirmation = {
  confirmationId: 'confirm-1',
  binding: confirmationBinding('hash-1', 'base-1', 'evidence-1'),
};

describe('learning write admission (D06/D08/D13)', () => {
  it('denies a new KSTAR permanent write under an old non-KSTAR grant', () => {
    const legacy = authorization({ source: 'existing_nightly' });
    const decision = admitLearningWrite({
      authorization: legacy,
      artifactKind: 'permanent_knowledge',
      sourceAdmitted: true,
      confirmation,
      currentContent: content,
    });
    expect(decision.admitted).toBe(false);
    expect(decision.status).toBe('denied');
    expect(decision.reasons).toContain('legacy_grant_not_inheritable');
  });

  it('holds a draft when the KSTAR source is not admitted, without calling a model', () => {
    const decision = admitLearningWrite({
      authorization: authorization(),
      artifactKind: 'draft_candidate',
      sourceAdmitted: false,
      backgroundBudget: { limit: 5, used: 0 },
    });
    expect(decision.status).toBe('held');
    expect(decision.reasons).toContain('source_not_admitted');
  });

  it('admits a draft only inside the current background authorization and quota', () => {
    expect(admitLearningWrite({
      authorization: authorization(),
      artifactKind: 'draft_candidate',
      sourceAdmitted: true,
      backgroundBudget: { limit: 5, used: 1 },
    })).toEqual({ admitted: true, status: 'admitted', reasons: ['draft_admitted'] });

    const exhausted = admitLearningWrite({
      authorization: authorization(),
      artifactKind: 'draft_candidate',
      sourceAdmitted: true,
      backgroundBudget: { limit: 5, used: 5 },
    });
    expect(exhausted.status).toBe('held');
    expect(exhausted.reasons).toContain('background_quota_exhausted');

    // A missing/invalid quota is unknown, never unlimited.
    expect(admitLearningWrite({
      authorization: authorization(), artifactKind: 'draft_candidate', sourceAdmitted: true,
    }).status).toBe('unknown');
    expect(admitLearningWrite({
      authorization: authorization(), artifactKind: 'draft_candidate', sourceAdmitted: true,
      backgroundBudget: { limit: -1, used: 0 },
    }).status).toBe('unknown');
  });

  it('does not continue a cancelled or exhausted foreground task in the background', () => {
    for (const foreground of [{ cancelled: true }, { exhausted: true }] as const) {
      const decision = admitLearningWrite({
        authorization: authorization(),
        artifactKind: 'draft_candidate',
        sourceAdmitted: true,
        backgroundBudget: { limit: 5, used: 0 },
        foreground,
      });
      expect(decision.status).toBe('denied');
    }
  });

  it('stops at a draft until a human confirms the exact body (D06)', () => {
    const withoutConfirmation = admitLearningWrite({
      authorization: authorization(),
      artifactKind: 'permanent_knowledge',
      sourceAdmitted: true,
      currentContent: content,
    });
    expect(withoutConfirmation.status).toBe('draft_only');
    expect(withoutConfirmation.reasons).toContain('human_confirmation_missing');

    const admitted = admitLearningWrite({
      authorization: authorization(),
      artifactKind: 'permanent_knowledge',
      sourceAdmitted: true,
      confirmation,
      currentContent: content,
    });
    expect(admitted.status).toBe('admitted');

    const activation = admitLearningWrite({
      authorization: authorization(),
      artifactKind: 'skill_activation',
      sourceAdmitted: true,
      confirmation,
      currentContent: content,
    });
    expect(activation.status).toBe('admitted');
    expect(activation.reasons).toContain('skill_activation_confirmed');
  });

  it('invalidates a confirmation when the body, base version or evidence policy changed', () => {
    const changed = [
      { ...content, contentHash: 'hash-2' },
      { ...content, baseVersion: 'base-2' },
      { ...content, evidencePolicyVersion: 'evidence-2' },
    ];
    for (const currentContent of changed) {
      const decision = admitLearningWrite({
        authorization: authorization(),
        artifactKind: 'permanent_knowledge',
        sourceAdmitted: true,
        confirmation,
        currentContent,
      });
      expect(decision.status).toBe('denied');
      expect(decision.admitted).toBe(false);
    }
    // A caller that cannot show the current body fails closed as unknown.
    expect(admitLearningWrite({
      authorization: authorization(),
      artifactKind: 'permanent_knowledge',
      sourceAdmitted: true,
      confirmation,
    }).status).toBe('unknown');
  });

  it('treats unreadable settings as a hold, never a grant', () => {
    expect(admitLearningWrite({
      authorization: authorization({ capture: null }),
      artifactKind: 'draft_candidate',
      sourceAdmitted: true,
      backgroundBudget: { limit: 5, used: 0 },
    }).status).toBe('held');
    expect(admitLearningWrite({
      authorization: null as never,
      artifactKind: 'draft_candidate',
      sourceAdmitted: true,
    }).status).toBe('unknown');
  });
});

describe('explicit user task-action writes', () => {
  const instruction = { source: 'user' as const, instructionRef: 'msg-1' };

  it('requires an explicit user instruction and a real target', () => {
    expect(admitTaskActionWrite({ authorization: authorization(), targetHome: 'ontology' }).status)
      .toBe('rejected');
    expect(admitTaskActionWrite({
      authorization: authorization(), instruction, targetHome: 'nope' as never,
    }).status).toBe('rejected');
    expect(admitTaskActionWrite({
      authorization: authorization({ capture: null }), instruction, targetHome: 'ontology',
    }).status).toBe('rejected');
  });

  it('never reports "committed" without a real receipt', () => {
    expect(admitTaskActionWrite({
      authorization: authorization(), instruction, targetHome: 'ontology',
    })).toEqual({ committed: false, status: 'pending', reasons: ['commit_receipt_missing'] });

    expect(admitTaskActionWrite({
      authorization: authorization(), instruction, targetHome: 'ontology', receipt: { receiptRef: '   ' },
    }).status).toBe('pending');

    expect(admitTaskActionWrite({
      authorization: authorization(), instruction, targetHome: 'ontology', receipt: { receiptRef: 'write-9' },
    })).toEqual({ committed: true, status: 'committed', reasons: ['task_action_committed'] });
  });

  it('surfaces a base-version conflict instead of overwriting', () => {
    const decision = admitTaskActionWrite({
      authorization: authorization(),
      instruction,
      targetHome: 'ontology',
      expectedBaseVersion: 'v1',
      currentBaseVersion: 'v2',
      receipt: { receiptRef: 'write-9' },
    });
    expect(decision.status).toBe('conflict');
    expect(decision.committed).toBe(false);
  });
});

describe('confirmation binding', () => {
  it('matches only the exact content identity', () => {
    const binding = confirmationBinding('hash-1', 'base-1', 'evidence-1');
    expect(confirmationMatches(binding, content)).toBe(true);
    expect(confirmationMatches(binding, { ...content, contentHash: 'x' })).toBe(false);
    expect(confirmationMismatch(binding, { ...content, baseVersion: 'x' })).toEqual(['base_version']);
    expect(confirmationMismatch(null, content)).toEqual(['binding_missing']);
  });

  it('refuses to mint a wildcard binding from empty values', () => {
    expect(() => confirmationBinding('', 'base-1', 'evidence-1')).toThrow();
    expect(() => confirmationBinding('hash-1', '   ', 'evidence-1')).toThrow();
    expect(() => confirmationBinding('hash-1', 'base-1', '')).toThrow();
  });
});
