import { describe, expect, it } from 'vitest';
import { renderCognition } from './helpers/cognition-renderer';

const baseSettings = {
  enabled: true, nightlyStart: '02:00', nightlyEnd: '06:00', modelCandidates: [],
  autoApproval: false, kstarDraftsEnabled: false, kstarDraftDailyLimit: 20,
};

const baseCounts = {
  scanned: 0, evaluated: 0, awaiting: 0, skipped: 0, blocked: 0, failed: 0, declined: 0,
};

function nightlyWith(lastRun: Record<string, unknown> | null) {
  return {
    now: '2026-12-02T01:00:00.000Z',
    settings: baseSettings,
    capabilities: { autoApproval: false },
    window: { withinWindow: false, state: 'scheduled', nextRunAt: '2026-12-02T02:00:00.000Z' },
    runtime: { running: false, total: 0, done: 0, stopRequested: false },
    lastRun,
    recentRuns: lastRun ? [lastRun] : [],
    modelSelection: { configured: [] },
    model: { configured: false },
  };
}

const heldRun = {
  runId: 'nr-held', trigger: 'nightly',
  startedAt: '2026-12-02T02:00:00.000Z', finishedAt: '2026-12-02T02:00:05.000Z',
  reason: 'model_failure_held', status: 'completed',
  counts: baseCounts, scanned: 0, evaluated: 0, skipped: 0, failed: 0,
  items: [],
};

const loadedBlocks = Object.fromEntries(
  ['nightly', 'ontology', 'summarySkills', 'candidates', 'captures', 'sources', 'inbox', 'assets']
    .map(name => [name, { loaded: true, loading: false }]),
);

function nightlyState(lastRun: Record<string, unknown> | null) {
  return {
    nightly: nightlyWith(lastRun),
    blockStatus: loadedBlocks,
  };
}

describe('nightly run reason line', () => {
  it('shows the not-run reason and retry hint for a held run', () => {
    const html = renderCognition({ name: 'settings' }, nightlyState(heldRun));
    expect(html).toContain('本轮说明');
    expect(html).toContain('模型连续失败');
    expect(html).toContain('解除连续失败暂停');
  });

  it('shows no run reason line for a completed run without reasons', () => {
    const html = renderCognition({ name: 'settings' }, nightlyState({ ...heldRun, runId: 'nr-ok', reason: undefined }));
    expect(html).not.toContain('本轮说明');
    expect(html).not.toContain('解除连续失败暂停');
  });
});