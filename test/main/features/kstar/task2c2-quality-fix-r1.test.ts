import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { KstarEpisodeRecord } from '../../../../src/main/features/kstar/types';
import type { KstarActionSnapshot } from '../../../../src/main/features/kstar/action-snapshot';
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
// Confirmation has no requirement in these fixtures. Reject any accidental
// evolution/provider route while exercising real review/episode persistence.
vi.mock('../../../../src/main/features/kstar/evolution-evaluate', () => ({ scheduleKstarEvolution: () => { throw new Error('No evolution in C2 quality fixture'); } }));
let root: string, previous: string | undefined;
const uid = 'c2-quality-owner', cid = 'c2-quality-cid', runId = 'c2-quality-run';
const at = (time: number) => new Date(time).toISOString();
const none = { basis: 'not_applicable' as const, refs: [] };
const skill = { basis: 'read' as const, refs: [{ kind: 'skill' as const, id: 'skill-a' }] };
const read = (id = 'rule-a', version = '1') => ({ basis: 'read' as const, refs: [{ kind: 'ontology' as const, id, version }] });
const empty = (query = 'exact subject') => ({ basis: 'checked_empty' as const, refs: [], query, returned: 0 });
function episode(): KstarEpisodeRecord {
  return { schemaVersion: 1, ownerId: uid, id: `kse-${runId}`, sessionId: `gconv-${cid}`, sessionKind: 'group_chat', taskRunId: runId, runtimeSessionId: `grun-${runId}`, reuseTurnIds: ['turn-a'],
    k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] }, s: {}, t: { userGoal: 'quality fixture', constraints: [] }, a: { toolCalls: [], agentActions: [] }, r: { status: 'completed', finalText: 'done', producedFiles: [] },
    evidenceRefs: [{ kind: 'execution', id: runId }], createdAt: at(Date.now() - 10000), updatedAt: at(Date.now() + 2000) };
}
function snapshot(seq: number, declared: any, turn = 'turn-a', frozenAt = at(Date.now() + 1000)): KstarActionSnapshot {
  return { schemaVersion: 1, id: `fc-quality-${seq}`, seq, instance: { runtimeSessionId: `grun-${runId}`, requestId: `${cid}:${runId}:actor-${turn.slice(-1)}` }, knowledgePin: { skillVersionPins: {}, declared, turnId: turn }, aHat: { plan: ['work'], expectedTools: [], expectedActors: [] }, rHat: { summary: 'done', acceptanceSignals: [] }, frozenAt };
}
beforeEach(() => { previous = process.env.COGSEED_WORKSPACE_ROOT; root = fs.mkdtempSync(path.join(os.tmpdir(), 'task2c2-quality-')); process.env.COGSEED_WORKSPACE_ROOT = root; vi.resetModules(); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous; fs.rmSync(root, { recursive: true, force: true }); });
async function group() {
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const executions = await import('../../../../src/main/features/execution-records');
  await runs.createRun({ uid, cid, runId, submittedText: 'quality', memberAgentIds: ['actor-a', 'actor-b'], mentionAgentIds: ['actor-a', 'actor-b'] });
  for (const suffix of ['a', 'b']) {
    await runs.recordRunDispatch(uid, cid, runId, `actor-${suffix}`, `turn-${suffix}`);
    await executions.create(uid, { executionId: `turn-turn-${suffix}`, kind: 'core-agent', sessionId: 'agent-worker-quality', conversationId: cid, agentId: `actor-${suffix}`, boundary: 'real', permissionMode: 'standard', bindResultMessage: true });
    await executions.complete(uid, `turn-turn-${suffix}`, { status: 'completed' });
    await executions.bindCompletedResultMessage(uid, `turn-turn-${suffix}`, cid, { id: `message-${suffix}`, refs: [{ kind: 'message', id: `message-${suffix}`, status: 'readable', contentHash: 'a'.repeat(64) }] });
  }
  const ep = episode(); const episodes = await import('../../../../src/main/features/kstar/episode-store'); await episodes.writeKstarEpisode(uid, ep); return ep;
}
describe('Task2C2 QUALITY Q1 confirmation retention', () => {
  it.each(['met', 'partial', 'not_met', 'skip'] as const)('retains every audit and singular compatibility through real save/confirm/reload: %s', async verdict => {
    const ep = episode(); const episodes = await import('../../../../src/main/features/kstar/episode-store'); await episodes.writeKstarEpisode(uid, ep);
    const audits = await import('../../../../src/main/features/kstar/knowledge-audit');
    const rows = await Promise.all([none, skill, empty()].map(async (declared, index) => ({ declaration: (() => { const row = snapshot(index, declared); return { snapshotId: row.id, seq: row.seq, instance: row.instance, knowledgePin: row.knowledgePin, frozenAt: row.frozenAt }; })(), contextVerified: index === 0, audit: await audits.auditKstarKnowledge(uid, [], declared, { snapshotScope: { receiptTaskRunIds: [], turnIds: [], receiptsBefore: at(Date.now()) } }) })));
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    const current = await reviews.saveKstarReview(uid, ep, { ...reviews.createInitialKstarReview(ep), knowledgeAudits: rows, knowledgeAudit: rows[0].audit });
    const { confirmKstarReview } = await import('../../../../src/main/features/kstar/task-closure');
    const result = await confirmKstarReview(uid, ep.id, { verdict });
    // Await the real no-requirement background conclusion before temp cleanup.
    const outcomes = await import('../../../../src/main/features/kstar/improvement-outcome');
    await vi.waitFor(async () => expect(await outcomes.readKstarImprovementOutcome(uid, ep.id)).not.toBeNull());
    const loaded = await reviews.readKstarReview(uid, ep.id);
    expect(loaded?.knowledgeAudits).toEqual(current.knowledgeAudits);
    expect(loaded?.knowledgeAudit).toEqual(current.knowledgeAudit);
    expect(loaded).toMatchObject({ inferenceMethod: 'user', needsConfirmation: false, reviewState: verdict === 'skip' ? 'unknown' : 'confirmed', evidenceLayer: 'experience', reviewStatus: verdict === 'skip' ? 'skipped' : 'confirmed', outcome: verdict === 'met' ? 'met_expected' : verdict === 'skip' ? 'unclear' : 'worse_than_expected' });
    expect(result.candidates).toEqual([]);
  });
});
describe('Task2C2 QUALITY Q3 invocation reads', () => {
  it('reads each ontology stream once per invocation while retaining exact turn/version/start/cutoff/query constraints', async () => {
    const t0 = Date.now(); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(t0);
    const receipts = await import('../../../../src/main/features/cognition/ontology-shared/query-receipt');
    const ref = (recordId: string, recordVersion = 1) => [{ moduleId: 'mod-a', recordId, recordVersion, kind: 'rule' as const, sourceKind: 'user' as const }];
    await receipts.recordOntologyQueryReadReceipt(uid, 'turn-a', ref('before-start'));
    vi.setSystemTime(t0 + 1000); const ep = await group();
    vi.setSystemTime(t0 + 2000);
    await receipts.recordOntologyQueryReadReceipt(uid, 'turn-a', ref('rule-a'));
    await receipts.recordOntologyQueryReadReceipt(uid, 'turn-b', ref('rule-a', 2));
    await receipts.recordOntologyQueryEmptyResult(uid, 'turn-a', { query: 'exact subject' });
    await receipts.recordOntologyQueryEmptyResult(uid, 'turn-a', { query: 'excluded', scopeExcludedCount: 1 });
    const rows = [snapshot(0, read()), snapshot(1, read('rule-a', '2')), snapshot(2, read('rule-a', '2'), 'turn-b'), snapshot(3, read('before-start')), snapshot(4, read('after-cutoff')), snapshot(5, empty()), snapshot(6, empty('excluded')), snapshot(7, empty(), 'turn-b')];
    vi.setSystemTime(t0 + 4000); await receipts.recordOntologyQueryReadReceipt(uid, 'turn-a', ref('after-cutoff'));
    const snapshots = await import('../../../../src/main/features/kstar/action-snapshot'); const storage = await import('../../../../src/main/storage');
    for (const row of rows) await storage.appendJsonlAtomic(snapshots.actionSnapshotPath(uid, row.instance.runtimeSessionId), row);
    const store = await import('../../../../src/main/features/recall/store'); const reads = vi.spyOn(store, 'listRecallJsonlRecords');
    const { auditSnapshotDeclarations } = await import('../../../../src/main/features/kstar/snapshot-knowledge');
    const forecast = snapshots.forecastFromSnapshots(rows)!;
    const result = await auditSnapshotDeclarations(uid, ep, forecast.knowledgeDeclarations!, {});
    expect(result.map(row => row.audit?.status)).toEqual(['complete', 'partial', 'complete', 'partial', 'partial', 'complete', 'partial', 'partial']);
    const count = (bucket: string) => reads.mock.calls.filter(call => call[1] === bucket).length;
    expect(count('ontology-query-receipts')).toBe(1); expect(count('ontology-query-attempts')).toBe(1);
    // A new invocation sees newly appended evidence, with no persistent cache.
    vi.setSystemTime(t0 + 2500); await receipts.recordOntologyQueryReadReceipt(uid, 'turn-a', ref('rule-a', 2)); reads.mockClear();
    const second = await auditSnapshotDeclarations(uid, ep, forecast.knowledgeDeclarations!, {});
    expect(second[1].audit?.status).toBe('complete');
    expect(count('ontology-query-receipts')).toBe(1); expect(count('ontology-query-attempts')).toBe(1);
  });
  it('keeps execution and missing-version boundaries independent when reusing a receipt collection', async () => {
    const receipts = await import('../../../../src/main/features/cognition/ontology-shared/query-receipt');
    for (const [task, execution, version] of [['task-a', 'exec-old', 1], ['task-a', undefined, 2], ['task-a', 'exec-own', 3], ['task-b', 'exec-own', 4]] as const) {
      await receipts.recordOntologyQueryReadReceipt(uid, task, [{ moduleId: 'mod-a', recordId: 'rule-a', recordVersion: version, kind: 'rule', sourceKind: 'user' }], execution);
    }
    await receipts.recordOntologyQueryEmptyResult(uid, 'task-a', { query: 'exact subject' });
    const store = await import('../../../../src/main/features/recall/store'); const reads = vi.spyOn(store, 'listRecallJsonlRecords');
    const { auditKstarKnowledge } = await import('../../../../src/main/features/kstar/knowledge-audit');
    const context = { ontologyReceipts: receipts.createOntologyQueryReceiptReader(uid), snapshotScope: { receiptTaskRunIds: ['task-a'], turnIds: [], receiptsSince: at(Date.now() - 10000), receiptsBefore: at(Date.now() + 1000), executionId: 'exec-own' } };
    const statuses: string[] = [];
    for (const version of ['1', '2', '3', '4', undefined]) {
      const declared = read('rule-a', version); if (version === undefined) delete declared.refs[0].version;
      const audit = await auditKstarKnowledge(uid, ['task-a', 'task-b'], declared, context);
      statuses.push(audit!.status);
      expect(audit?.ontologyRead).toEqual(version === '3' ? ['rule-a'] : []);
    }
    expect(statuses).toEqual(['partial', 'partial', 'complete', 'partial', 'partial']);
    expect((await auditKstarKnowledge(uid, ['task-a'], read('rule-a', '3'), { ...context, snapshotScope: { ...context.snapshotScope, receiptTaskRunIds: [] } }))?.status).toBe('partial');
    // Empty receipts have no execution binding; collection reuse cannot add one.
    expect(await auditKstarKnowledge(uid, ['task-a'], empty(), context)).toMatchObject({ status: 'partial', checkedEmptyVerified: false });
    expect(reads.mock.calls.filter(call => call[1] === 'ontology-query-receipts')).toHaveLength(1);
    expect(reads.mock.calls.filter(call => call[1] === 'ontology-query-attempts')).toHaveLength(1);
  });
  it('skips ontology history for skill-only aggregate claims and skips unordered snapshot skill scans', async () => {
    const ep = await group();
    const episodes = await import('../../../../src/main/features/kstar/episode-store'); const executions = await import('../../../../src/main/features/execution-records'); const signals = await import('../../../../src/main/features/expert_signals');
    const store = await import('../../../../src/main/features/recall/store'); const reads = vi.spyOn(store, 'listRecallJsonlRecords');
    const { auditKstarKnowledge } = await import('../../../../src/main/features/kstar/knowledge-audit');
    const context = { episodeId: ep.id, conversationId: cid, since: ep.createdAt, until: ep.updatedAt };
    await auditKstarKnowledge(uid, [runId], skill, context);
    expect.soft(reads.mock.calls.filter(call => String(call[1]).startsWith('ontology-query'))).toHaveLength(0);
    const episodeRead = vi.spyOn(episodes, 'readKstarEpisode'); const executionRead = vi.spyOn(executions, 'read'); const signalRead = vi.spyOn(signals, 'querySignalsForUser');
    const result = await auditKstarKnowledge(uid, [runId], skill, { ...context, snapshotScope: { receiptTaskRunIds: [runId], turnIds: ['turn-a'], receiptsBefore: at(Date.now() + 1000) } });
    expect(result).toMatchObject({ status: 'partial', skillRead: [], skillsUnverified: ['skill-a'], skillCoverage: { membershipComplete: false, queryComplete: false } });
    expect(episodeRead).not.toHaveBeenCalled(); expect(executionRead).not.toHaveBeenCalled(); expect(signalRead).not.toHaveBeenCalled();
  });
});
