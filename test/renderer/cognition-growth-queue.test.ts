import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  confirmSkillEvolutionProposal,
  directInboxActions,
  isSkillEvolutionPending,
  promoteSkillEvolutionProposal,
  readCognitionInbox,
  readCognitionInboxBundle,
  readSkillEvolutionProposals,
  rejectSkillEvolutionProposal,
  resolveInboxItem,
  updateInboxProposal,
  type SkillEvolutionProposal,
} from '../../src/renderer-next/src/api/cognitionWorkspace';
import {
  confirmBotKstarEnvelope,
  listBotKstarEnvelopes,
  listPendingBotKstarEnvelopes,
  readBotKstarEnvelope,
  type BotKstarEnvelope,
} from '../../src/renderer-next/src/api/kstar';

describe('cognition inbox single-rail contract', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('parses pending and resolved scan proposals from cognition.inbox.list', async () => {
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
        resolved: [{
          id: 'scan:proposal-0',
          kind: 'scan_adjustment',
          title: 'Archived rule',
          status: 'applied',
          resolvedAt: '2026-12-23T00:00:00.000Z',
          actions: [],
        }],
      };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    const bundle = await readCognitionInboxBundle();
    expect(bundle.items).toHaveLength(1);
    expect(bundle.resolved).toHaveLength(1);
    expect(bundle.items[0].scan?.action).toBe('modify');
    expect(bundle.items[0].scan?.target?.title).toBe('Delivery rule');
    expect(bundle.items[0].scan?.target?.version).toBe(2);
    expect(bundle.items[0].scan?.patch?.[1]).toMatchObject({ key: 'condition', structured: true });
    expect(bundle.items[0].scan?.evidenceCounts?.usage).toBe(2);
    expect(directInboxActions(bundle.items[0])).toEqual(['approve', 'reject']);

    const listOnly = await readCognitionInbox();
    expect(listOnly).toHaveLength(1);
  });

  it('resolves and updates proposals through cognition.inbox.resolve and cognition.inbox.update', async () => {
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      if (channel === 'cognition.inbox.update') {
        expect(payload).toEqual({ id: 'scan:proposal-1', summary: 'Refined summary', body: 'Updated body' });
        return { ok: true, proposal: { id: 'proposal-1', summary: 'Refined summary' } };
      }
      expect(channel).toBe('cognition.inbox.resolve');
      expect(payload).toEqual({ id: 'scan:proposal-1', action: 'approve' });
      return { ok: true, status: 'applied', target: 'cognition_scan_proposal' };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    const updated = await updateInboxProposal('scan:proposal-1', { summary: 'Refined summary', body: 'Updated body' });
    expect(updated.ok).toBe(true);
    const resolved = await resolveInboxItem('scan:proposal-1', 'approve');
    expect(resolved).toEqual({ ok: true, status: 'applied', target: 'cognition_scan_proposal' });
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

  it('confirms, promotes, and rejects through the skill evolution contract', async () => {
    const invoke = vi.fn(async (channel: string, payload: any) => {
      if (channel === 'skills.evolution.confirm') {
        expect(payload.skillId).toBe('skill-1');
        expect(payload.proposalId).toBe('proposal-1');
        expect(Number.isFinite(Date.parse(payload.acknowledgedAt))).toBe(true);
        return { result: { confirmed: true } };
      }
      if (channel === 'skills.evolution.promote') {
        expect(payload).toMatchObject({ skillId: 'skill-1', proposalId: 'proposal-1' });
        expect(Number.isFinite(Date.parse(payload.acknowledgedAt))).toBe(true);
        return { result: { promoted: true, version: '4' } };
      }
      expect(channel).toBe('skills.evolution.reject');
      return { ok: true, proposal: proposal({ status: 'rejected' }) };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    await expect(confirmSkillEvolutionProposal('skill-1', 'proposal-1')).resolves.toEqual({ confirmed: true });
    await expect(promoteSkillEvolutionProposal('skill-1', 'proposal-1')).resolves.toMatchObject({ promoted: true, version: '4' });
    await expect(rejectSkillEvolutionProposal('skill-1', 'proposal-1', 'duplicate')).resolves.toMatchObject({ status: 'rejected' });
  });
});

describe('BOT KSTAR envelope single-rail contract', () => {
  afterEach(() => vi.unstubAllGlobals());

  const makeEnvelope = (overrides: Partial<BotKstarEnvelope> = {}): BotKstarEnvelope => ({
    id: 'env-1',
    engineTrack: 'cogseed-native',
    triggerKind: 'routine',
    learningPolicy: 'allowed',
    phase: 'closed',
    title: '检查构建产物',
    goalText: '检查构建产物',
    knowledge: { ontologyDocIds: [], l1RuleIds: [], l2ReadRefs: [], skillCatalogIds: [], invokedSkills: [], directWrites: [] },
    evidence: { toolCalls: [], producedFiles: [], writeReceipts: [], milestoneResults: [], userCorrections: [] },
    createdAt: '2026-12-23T02:01:00.000Z',
    updatedAt: '2026-12-23T02:02:00.000Z',
    ...overrides,
  });

  it('filters pending confirmation envelopes cleanly without legacy episode dependencies', () => {
    const envelopes = [
      makeEnvelope({ id: 'env-pending', userConfirmation: { status: 'pending' } }),
      makeEnvelope({ id: 'env-met', userConfirmation: { status: 'met' } }),
      makeEnvelope({ id: 'env-none' }),
    ];
    expect(listPendingBotKstarEnvelopes(envelopes).map(e => e.id)).toEqual(['env-pending']);
  });

  it('reads, lists, and confirms envelopes including expected/actual review fields', async () => {
    const env = makeEnvelope({
      review: {
        status: 'completed',
        outcome: 'met_expected',
        expectedResult: 'Build passes with 0 errors',
        actualResult: 'Build succeeded',
        lesson: 'Verify artifacts after build',
        updatedAt: '2026-12-23T02:03:00.000Z',
      },
      userConfirmation: { status: 'met' },
    });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'kstar.envelope.list') return { ok: true, envelopes: [env] };
      if (channel === 'kstar.envelope.read') return { ok: true, envelope: env };
      if (channel === 'kstar.envelope.confirm') return { ok: true, envelope: env };
      throw new Error(`unexpected channel: ${channel}`);
    });
    vi.stubGlobal('window', { cogseed: { invoke } });

    const list = await listBotKstarEnvelopes({ limit: 20 });
    expect(list[0].review?.expectedResult).toBe('Build passes with 0 errors');
    const single = await readBotKstarEnvelope({ envelopeId: 'env-1' });
    expect(single?.review?.actualResult).toBe('Build succeeded');
    const confirmed = await confirmBotKstarEnvelope({ envelopeId: 'env-1', verdict: 'met' });
    expect(confirmed.userConfirmation?.status).toBe('met');
  });
});
