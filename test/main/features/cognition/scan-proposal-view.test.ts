import { describe, expect, it } from 'vitest';
import { projectCognitionScanProposal } from '../../../../src/main/features/cognition/scan/proposal-view';
import type { CognitionProposal } from '../../../../src/main/features/cognition/scan/types';

const base: CognitionProposal = {
  id: 'csp-secret-proposal',
  workOrderId: 'wo-secret',
  action: 'modify',
  target: { kind: 'ontology', id: 'secret-target-id', title: 'Delivery rule', version: 2 },
  targetVersion: 2,
  patch: {
    requirement: 'Check the delivery receipt against the source.',
    moduleId: 'secret-module-id',
    condition: { kind: 'task', field: 'purpose', equals: 'secret-condition-id' },
  },
  summary: 'Tighten the delivery rule.',
  evidence: {
    conversationIds: ['secret-conversation-id'],
    reviewIds: ['secret-review-id'],
    usageReceiptIds: ['secret-usage-id-1', 'secret-usage-id-2'],
    structuralIssueKeys: ['secret-structural-id'],
  },
  evidenceLabels: ['The receipt was missing.'],
  status: 'pending_review',
  createdAt: '2026-12-10T00:00:00.000Z',
};

describe('cognition scan proposal inbox projection', () => {
  it('only exposes authored patch text and evidence counts', () => {
    const view = projectCognitionScanProposal(base);
    expect(view.action).toBe('modify');
    expect(view.target).toEqual({ kind: 'ontology', title: 'Delivery rule', version: 2 });
    expect(view.patch).toEqual([
      { key: 'requirement', value: 'Check the delivery receipt against the source.', structured: false },
      { key: 'moduleId', value: '', structured: true },
      { key: 'condition', value: '', structured: true },
    ]);
    expect(view.evidenceCounts).toEqual({ conversations: 1, reviews: 1, usage: 2, structural: 1 });
    const serialized = JSON.stringify(view);
    for (const secret of ['secret-proposal', 'secret-target-id', 'secret-module-id', 'secret-condition-id',
      'secret-conversation-id', 'secret-review-id', 'secret-usage-id', 'secret-structural-id', 'secret-structural']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('exposes merge/skill diff titles and text without ids or paths', () => {
    const view = projectCognitionScanProposal({
      ...base,
      action: 'merge',
      target: { kind: 'skill', id: 'secret-source-skill', title: 'Source skill', version: 3 },
      targetVersion: undefined,
      mergeInto: { kind: 'skill', id: 'secret-keeper-skill', title: 'Keeper skill', version: 4 },
      mergeIntoVersion: 5,
      patch: undefined,
      skillPatch: {
        file: 'SKILL.md',
        find: 'Old instruction from the source.',
        replace: 'Merged instruction in the keeper.',
      },
    });
    expect(view.action).toBe('merge');
    expect(view.target).toEqual({ kind: 'skill', title: 'Source skill', version: 3 });
    expect(view.mergeInto).toEqual({ kind: 'skill', title: 'Keeper skill', version: 5 });
    expect(view.skillPatch).toEqual({
      file: 'SKILL.md',
      find: 'Old instruction from the source.',
      replace: 'Merged instruction in the keeper.',
      content: '',
    });
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain('secret-source-skill');
    expect(serialized).not.toContain('secret-keeper-skill');
  });

  it('preserves multiline createRecord.body for skill-creation proposals via codeText', () => {
    const body = '## Steps\n\n  1. Collect inputs\n  2. Run checks\n';
    const view = projectCognitionScanProposal({
      ...base,
      action: 'create',
      target: null,
      patch: undefined,
      createRecord: {
        kind: 'skill',
        skillId: 'release-checklist',
        name: 'Release Checklist',
        description: 'Run pre-release checks',
        body,
      },
    });
    expect(view.createRecord).toEqual({
      kind: 'skill',
      name: 'Release Checklist',
      description: 'Run pre-release checks',
      body,
      requirement: '',
      value: '',
    });

    const withoutBody = projectCognitionScanProposal({
      ...base,
      action: 'create',
      target: null,
      patch: undefined,
      createRecord: {
        kind: 'skill',
        name: 'No Body Skill',
        description: 'Desc only',
      },
    });
    expect(withoutBody.createRecord?.body).toBeUndefined();
  });
});
