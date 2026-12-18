import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildGrowthQueue, buildGrowthUpdatePayload, confirmSkillEvolutionProposal, directInboxActions,
  growthCandidateTitle, growthContentCategory, growthOntologyRecheckRequired, growthReadbackMatches,
  growthUpdateReadbackMatches, isGrowthAttentionCandidate, isGrowthDoneCandidate, isSkillEvolutionPending,
  promoteCognitionCandidate, promoteSkillEvolutionProposal, readCognitionGrowthCandidates,
  readCognitionGrowthEvidence, readCognitionInbox, readCognitionSourceMessage, readSkillEvolutionProposals,
  updateCognitionCandidate,
  type GrowthCandidate, type GrowthCandidateEdit, type SkillEvolutionProposal,
} from '../../src/renderer-next/src/api/cognitionWorkspace';

const sourceRef = {
  kind: 'conversation',
  id: 'conversation:message:msg-1',
  subtype: 'message',
  taxonomyVersion: 2,
};

function candidate(overrides: Partial<GrowthCandidate> = {}): GrowthCandidate {
  const capabilities = {
    canPromote: true, canConfirm: true, canDefer: true, canReject: true,
    needsUserAction: true, countsAsPending: true, isTerminal: false,
    eligibility: 'eligible', displayState: 'needs_review', ineligibleReasons: [],
  };
  return {
    id: 'candidate-1',
    status: 'pending_review',
    judgment: 'When the delivery report is due, check the receipt before closing.',
    value: 'Reduces missed delivery receipts.',
    summary: 'Check the delivery receipt',
    suggestedType: 'rule',
    suggestedScope: 'general',
    suggestedAction: 'create',
    risk: 'low',
    statementIssues: [],
    sourceRefs: [sourceRef],
    evidenceRefs: [sourceRef],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:01:00.000Z',
    capabilities,
    captureProvenance: {
      pipeline: 'nightly_conversation',
      captureId: 'capture-1',
      messageIds: ['msg-1'],
      extractionCompletedAt: '2026-12-01T00:02:00.000Z',
      valueJudgment: {
        eligible: true,
        reason: 'A reusable delivery practice was stated explicitly.',
        judgedAt: '2026-12-01T00:01:30.000Z',
        evidence: [{ messageId: 'msg-1', sourceId: sourceRef.id, quote: 'Always check the receipt.' }],
      },
    },
    ...overrides,
  };
}

describe('cognition growth attention queue', () => {
  it('keeps a fully formed nightly suggestion in attention', () => {
    expect(isGrowthAttentionCandidate(candidate())).toBe(true);
  });

  it('admits the running BOT’s conversation-turn provenance only with its original source binding', () => {
    const prior = candidate().captureProvenance!;
    const fromTurn = { ...prior, pipeline: 'conversation_turn' };
    expect(isGrowthAttentionCandidate(candidate({ captureProvenance: fromTurn }))).toBe(false);
    expect(isGrowthAttentionCandidate(candidate({ captureProvenance: {
      ...fromTurn, sourceOrigin: { version: 1, kind: 'conversation_turn', assistantId: 'bot-a',
        workspaceId: null, conversationId: 'conversation-a', runId: 'run-a', turnId: 'turn-a', terminalMessageId: 'msg-1' },
    } }))).toBe(true);
  });

  it('rejects a suggestion whose evidence points at an unreadable source', () => {
    const broken = candidate({
      sourceRefs: [{ ...sourceRef, degraded: true, reason: 'source_removed' }],
    });
    expect(isGrowthAttentionCandidate(broken)).toBe(false);
  });

  it('rejects incomplete provenance instead of treating it as review-ready', () => {
    const noEvidence = candidate({
      captureProvenance: {
        ...candidate().captureProvenance,
        valueJudgment: {
          ...candidate().captureProvenance!.valueJudgment,
          evidence: [],
        },
      },
    });
    expect(isGrowthAttentionCandidate(noEvidence)).toBe(false);
  });

  it('does not admit manual, teaching or KSTAR candidates without the draft-approval capability', () => {
    expect(isGrowthAttentionCandidate(candidate({ origin: 'manual' }))).toBe(false);
    expect(isGrowthAttentionCandidate(candidate({ origin: 'teaching' }))).toBe(false);
    expect(isGrowthAttentionCandidate(candidate({ origin: 'kstar' }))).toBe(false);
    const draft = candidate({
      origin: 'kstar',
      proposalTarget: 'ontology',
      kstarProvenance: { draftPendingReviewConfirmation: true },
      capabilities: { ...candidate().capabilities, kstarDraftApproval: true },
    });
    expect(isGrowthAttentionCandidate(draft)).toBe(true);
  });

  it('does not admit an ineligible candidate through the queue', () => {
    const ineligible = candidate({
      capabilities: {
        ...candidate().capabilities,
        eligibility: 'ineligible',
        ineligibleReasons: ['type_conflicts_with_existing'],
      },
    });
    expect(isGrowthAttentionCandidate(ineligible)).toBe(false);
  });

  it('separates terminal records into done and keeps exclusions out of both views', () => {
    const integrated = candidate({
      id: 'candidate-done', status: 'integrated', proposalTarget: 'ontology',
      ontologyHandoff: { status: 'integrated' },
    });
    expect(isGrowthAttentionCandidate(integrated)).toBe(false);
    expect(isGrowthDoneCandidate(integrated)).toBe(true);
    expect(isGrowthDoneCandidate(candidate({ status: 'confirmed', activityExclusionReason: 'already_current' }))).toBe(false);
  });

  it('does not mirror a growth candidate as an inbox row, but keeps governance and scan rows', () => {
    const growth = candidate();
    const ineligible = candidate({
      id: 'candidate-2',
      capabilities: {
        ...candidate().capabilities,
        eligibility: 'ineligible',
        ineligibleReasons: ['type_conflicts_with_existing'],
      },
    });
    const queue = buildGrowthQueue([growth, ineligible], [
      { id: 'scan:1', kind: 'scan_adjustment', title: 'Review scan', actions: ['approve', 'reject'] },
      { id: 'conflict:candidate-1', kind: 'classification_conflict', title: 'Conflict', candidateId: 'candidate-1', actions: ['claim', 'reject'] },
      { id: 'ineligible:candidate-2', kind: 'candidate_ineligible', title: 'Ineligible', candidateId: 'candidate-2', actions: ['reject'] },
    ]);
    expect(queue.attention.map(item => item.id)).toEqual(['candidate-1']);
    expect(queue.inboxRows.map(item => item.id)).toEqual(['scan:1', 'ineligible:candidate-2']);
  });

  it('only claims success when the readback state matches the action', () => {
    expect(growthReadbackMatches(candidate({ status: 'integrated' }), 'promoted')).toBe(true);
    expect(growthReadbackMatches(candidate({ status: 'confirmed' }), 'promoted')).toBe(true);
    expect(growthReadbackMatches(candidate({ status: 'rejected' }), 'rejected')).toBe(true);
    expect(growthReadbackMatches(candidate({
      status: 'deferred',
      capabilities: { ...candidate().capabilities, isSnoozed: true },
    }), 'deferred')).toBe(true);
    expect(growthReadbackMatches(candidate({ status: 'pending_review' }), 'promoted')).toBe(false);
    expect(growthReadbackMatches(undefined, 'promoted')).toBe(false);
  });

  it('prefers the extracted summary for the queue title', () => {
    expect(growthCandidateTitle(candidate())).toBe('Check the delivery recei…');
    expect(growthCandidateTitle(candidate({ summary: '', judgment: '123456789012345' }))).toBe('123456789012…');
  });
});


describe('cognition growth IPC contract', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads the real activity-queue envelope and keeps host capabilities', async () => {
    const invoke = vi.fn(async (channel: string) => {
      expect(channel).toBe('recall.candidates.list');
      return { ok: true, candidates: [{ ...candidate(), hostOnlyField: 'ignored' }] };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    const items = await readCognitionGrowthCandidates();
    expect(items).toHaveLength(1);
    expect(items[0].id).toBe('candidate-1');
    expect(items[0].capabilities.canPromote).toBe(true);
    expect(items[0].hostOnlyField).toBe('ignored');
  });

  it('sends riskAcknowledged only after an explicit high-risk confirmation', async () => {
    const invoke = vi.fn(async (_channel: string, _payload: unknown) => ({
      ok: true,
      candidate: candidate({ status: 'integrated', proposalTarget: 'ontology', ontologyHandoff: { status: 'integrated' } }),
    }));
    vi.stubGlobal('window', { cogseed: { invoke } });
    await promoteCognitionCandidate('candidate-1');
    expect(invoke.mock.calls[0][1]).toEqual({ candidateId: 'candidate-1' });
    await promoteCognitionCandidate('candidate-1', { riskAcknowledged: true });
    expect(invoke.mock.calls[1][1]).toEqual({ candidateId: 'candidate-1', riskAcknowledged: true });
  });

  it('reads source evidence for the selected candidate only', async () => {
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      expect(channel).toBe('recall.reviewEvidence.read');
      expect(payload).toEqual({ candidateId: 'candidate-1' });
      return {
        ok: true,
        items: [{
          ref: sourceRef,
          state: 'available',
          title: 'Delivery conversation',
          excerpt: 'Always check the receipt.',
          excerptKind: 'recorded',
        }],
      };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    const items = await readCognitionGrowthEvidence('candidate-1');
    expect(items).toHaveLength(1);
    expect(items[0].state).toBe('available');
    expect(items[0].excerpt).toBe('Always check the receipt.');
  });
});


describe('cognition inbox contract', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the host-advertised conflict claim action', async () => {
    const invoke = vi.fn(async (channel: string) => {
      expect(channel).toBe('cognition.inbox.list');
      return {
        ok: true,
        items: [{
          id: 'conflict:candidate-1',
          kind: 'classification_conflict',
          title: 'Conflicting classification',
          candidateId: 'candidate-1',
          actions: ['claim', 'reject'],
        }],
      };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    const items = await readCognitionInbox();
    expect(items[0].candidateId).toBe('candidate-1');
    expect(directInboxActions(items[0])).toEqual(['claim', 'reject']);
  });
});


describe('cognition growth candidate edit', () => {
  afterEach(() => vi.unstubAllGlobals());

  const edit = (overrides: Partial<GrowthCandidateEdit> = {}): GrowthCandidateEdit => ({
    summary: 'Edited delivery check',
    judgment: 'Before closing, verify the delivery receipt against the source.',
    value: 'Keeps later delivery reviews accurate.',
    suggestedScope: 'general',
    applicableWhen: ['Closing a delivery'],
    forbiddenWhen: ['No delivery context'],
    uncertainty: '',
    contentCategory: 'rule',
    ...overrides,
  });

  it('builds an update payload that preserves refs and specs', () => {
    const before = candidate({
      id: 'candidate-edit',
      sourceRefs: [sourceRef],
      evidenceRefs: undefined,
      scopePolicy: { agentIds: ['agent-a'] },
      targetAssetId: 'asset-1',
      expiresAt: '2027-12-01T00:00:00.000Z',
      taskRunId: 'task-run-1',
    });
    const payload = buildGrowthUpdatePayload(before, edit());
    expect(payload.sourceRefs).toEqual(before.sourceRefs);
    expect(payload).not.toHaveProperty('evidenceRefs');
    expect(payload.scopePolicy).toEqual({ agentIds: ['agent-a'] });
    expect(payload.targetAssetId).toBe('asset-1');
    expect(payload.expiresAt).toBe('2027-12-01T00:00:00.000Z');
    expect(payload.taskRunId).toBe('task-run-1');
    expect(payload.suggestedType).toBe('rule');
    expect(payload.suggestedAction).toBe('create');
    expect(payload.risk).toBe('low');
    expect(payload.judgment).toBe(edit().judgment);
  });

  it('only accepts a readback with matching content and retained evidence refs', () => {
    const before = candidate();
    const value = edit();
    const after = candidate({
      judgment: value.judgment,
      summary: value.summary,
      value: value.value,
      suggestedScope: value.suggestedScope,
      applicableWhen: value.applicableWhen,
      forbiddenWhen: value.forbiddenWhen,
      uncertainty: undefined,
      contentCategory: 'rule',
    });
    expect(growthUpdateReadbackMatches(before, after, value)).toBe(true);
    expect(growthUpdateReadbackMatches(before, candidate({ ...after, evidenceRefs: [] }), value)).toBe(false);
    expect(growthUpdateReadbackMatches(before, candidate({ ...after, judgment: 'Stale content' }), value)).toBe(false);
  });

  it('maps legacy categories to a write-accepted category', () => {
    expect(growthContentCategory(candidate({ contentCategory: 'understanding', suggestedType: 'rule' }))).toBe('rule');
    expect(growthContentCategory(candidate({ contentCategory: 'method' }))).toBe('method');
    expect(growthContentCategory(candidate({ contentCategory: undefined, suggestedType: 'personal' }))).toBe('preference');
  });

  it('keeps confirmation closed while a linked ontology plan needs recheck', () => {
    expect(growthOntologyRecheckRequired(candidate({ ontologyFormation: { blockedReasons: ['candidate_edited_requires_ontology_review'] } }))).toBe(true);
    expect(growthOntologyRecheckRequired(candidate({ ontologyFormation: { blockedReasons: [] } }))).toBe(false);
  });

  it('sends the original update envelope and parses the readback candidate', async () => {
    const before = candidate({ id: 'candidate-edit' });
    const payload = buildGrowthUpdatePayload(before, edit());
    const invoke = vi.fn(async (channel: string, body: unknown) => {
      expect(channel).toBe('recall.candidates.update');
      expect(body).toEqual(payload);
      return { ok: true, candidate: candidate({ ...before, judgment: payload.judgment, summary: payload.summary, value: payload.value }) };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    const updated = await updateCognitionCandidate(payload);
    expect(updated.id).toBe('candidate-edit');
    expect(updated.judgment).toBe(payload.judgment);
  });
});


describe('cognition skill evolution contract', () => {
  afterEach(() => vi.unstubAllGlobals());

  const proposal = (overrides: Partial<SkillEvolutionProposal> = {}): SkillEvolutionProposal => ({
    id: 'proposal-1',
    skillId: 'skill-1',
    title: 'Delivery verification',
    status: 'staged',
    baseVersion: '3',
    rationale: 'The retrospective found a missing verification step.',
    evidenceRefs: ['evidence-1'],
    gates: [
      { gate: 'structure', ok: true },
      { gate: 'security_scan', ok: true },
    ],
    createdAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  });

  it('reads evolution proposals from the existing owner envelope', async () => {
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      expect(channel).toBe('skills.evolution.list');
      expect(payload).toEqual({ limit: 200 });
      return { proposals: [proposal()] };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    const proposals = await readSkillEvolutionProposals();
    expect(proposals).toHaveLength(1);
    expect(isSkillEvolutionPending(proposals[0])).toBe(true);
    expect(isSkillEvolutionPending(proposal({ status: 'promoted' }))).toBe(false);
  });

  it('confirms with an explicit renderer acknowledgement and reads the result', async () => {
    const invoke = vi.fn(async (channel: string, payload: any) => {
      expect(channel).toBe('skills.evolution.confirm');
      expect(payload.skillId).toBe('skill-1');
      expect(payload.proposalId).toBe('proposal-1');
      expect(Number.isFinite(Date.parse(payload.acknowledgedAt))).toBe(true);
      return { result: { confirmed: true } };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    await expect(confirmSkillEvolutionProposal('skill-1', 'proposal-1')).resolves.toEqual({ confirmed: true });
  });

  it('promotes only through the confirmed proposal owner contract', async () => {
    const invoke = vi.fn(async (channel: string, payload: any) => {
      expect(channel).toBe('skills.evolution.promote');
      expect(payload).toMatchObject({ skillId: 'skill-1', proposalId: 'proposal-1' });
      expect(Number.isFinite(Date.parse(payload.acknowledgedAt))).toBe(true);
      return { result: { promoted: true, version: '4' } };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    await expect(promoteSkillEvolutionProposal('skill-1', 'proposal-1'))
      .resolves.toMatchObject({ promoted: true, version: '4' });
  });
});


describe('cognition scan detail contract', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('parses the additive renderer-safe scan projection', async () => {
    const invoke = vi.fn(async (channel: string) => {
      expect(channel).toBe('cognition.inbox.list');
      return {
        ok: true,
        items: [{
          id: 'scan:proposal-1',
          kind: 'scan_adjustment',
          title: 'Update the delivery rule',
          detail: '修改：Delivery rule（字段：requirement、condition）',
          actions: ['approve', 'reject'],
          scan: {
            action: 'modify',
            target: { kind: 'ontology', title: 'Delivery rule', version: 2 },
            patch: [
              { key: 'requirement', value: 'Check the source before closing.', structured: false },
              { key: 'condition', value: '', structured: true },
            ],
            evidenceCounts: { conversations: 1, reviews: 0, usage: 2, structural: 1 },
            evidenceLabels: ['The receipt was missing.'],
          },
        }],
      };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    const items = await readCognitionInbox();
    expect(items[0].scan?.action).toBe('modify');
    expect(items[0].scan?.target?.title).toBe('Delivery rule');
    expect(items[0].scan?.target?.version).toBe(2);
    expect(items[0].scan?.patch?.[1]).toMatchObject({ key: 'condition', structured: true });
    expect(items[0].scan?.evidenceCounts?.usage).toBe(2);
    expect(directInboxActions(items[0])).toEqual(['approve', 'reject']);
  });
});


describe('cognition source message lookup', () => {
  afterEach(() => vi.unstubAllGlobals());

  const history = (overrides: Record<string, unknown> = {}) => ([{
    id: 'message-1',
    from: 'user',
    text: 'Always check the delivery receipt.',
    ts: '2026-12-10T00:00:00.000Z',
    ...overrides,
  }]);

  it('reads the exact source message from the existing conversation-history owner', async () => {
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      expect(channel).toBe('conversations.history');
      expect(payload).toEqual({ cid: 'conversation-1', limit: 500 });
      return {
        conversation: { conversation_id: 'conversation-1', title: 'Delivery review' },
        history: history(),
      };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    const message = await readCognitionSourceMessage('conversation-1', 'message-1');
    expect(message).toMatchObject({
      found: true,
      conversationTitle: 'Delivery review',
      from: 'user',
      text: 'Always check the delivery receipt.',
    });
  });

  it('reports a bounded-window miss and deletion as such', async () => {
    const invoke = vi.fn(async () => ({
      conversation: { conversation_id: 'conversation-1' },
      history: history({ id: 'message-2', deleted_at: '2026-12-10T01:00:00.000Z', text: '' }),
    }));
    vi.stubGlobal('window', { cogseed: { invoke } });
    await expect(readCognitionSourceMessage('conversation-1', 'message-1')).resolves.toMatchObject({ found: false });
    await expect(readCognitionSourceMessage('conversation-1', 'message-2')).resolves.toMatchObject({ found: true, deleted: true });
  });
});
