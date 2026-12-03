import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { KstarActionSnapshot } from '../../../../src/main/features/kstar/action-snapshot';
import type { KstarEpisodeRecord } from '../../../../src/main/features/kstar/types';
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
let root: string, previous: string | undefined;
const uid = 'c2-owner', cid = 'c2-cid', runId = 'c2-run';
const rejectModel = async () => { throw new Error('Task2C2 fixture rejects model inference'); };
const read = (version = '1') => ({ basis: 'read' as const, refs: [{ kind: 'ontology' as const, id: 'rule-a', version }] });
const empty = { basis: 'checked_empty' as const, refs: [], query: 'exact subject', returned: 0 };
const none = { basis: 'not_applicable' as const, refs: [] };
function snapshot(seq: number, declared: any = read(), requestId = `${cid}:${runId}:actor-a`): KstarActionSnapshot {
  return { schemaVersion: 1, id: `fc-c2-${seq}`, seq, instance: { runtimeSessionId: `grun-${runId}`, requestId },
    knowledgePin: { skillVersionPins: {}, declared, turnId: 'turn-a' } as any,
    aHat: { plan: [`action-${seq}`], expectedTools: [], expectedActors: [] }, rHat: { summary: 'done', acceptanceSignals: [] }, frozenAt: new Date(Date.now() + 1000).toISOString() };
}
function episode(overrides: Partial<KstarEpisodeRecord> = {}): KstarEpisodeRecord {
  return { schemaVersion: 1, ownerId: uid, id: `kse-${runId}`, sessionId: `gconv-${cid}`, sessionKind: 'group_chat', taskRunId: runId,
    runtimeSessionId: `grun-${runId}`, reuseTurnIds: ['turn-a'], k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] }, s: {},
    t: { userGoal: 'complete work', constraints: [] }, a: { toolCalls: [], agentActions: [] }, r: { status: 'completed', finalText: 'done', producedFiles: [] },
    evidenceRefs: [{ kind: 'execution', id: runId }], createdAt: new Date(Date.now() - 10000).toISOString(), updatedAt: new Date(Date.now() + 2000).toISOString(), ...overrides };
}
beforeEach(() => { previous = process.env.COGSEED_WORKSPACE_ROOT; root = fs.mkdtempSync(path.join(os.tmpdir(), 'task2c2-')); process.env.COGSEED_WORKSPACE_ROOT = root; vi.resetModules(); });
afterEach(() => { if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous; fs.rmSync(root, { recursive: true, force: true }); });
async function ownedGroup(persistEpisode = true) {
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  await runs.createRun({ uid, cid, runId, submittedText: 'work', memberAgentIds: ['actor-a'], mentionAgentIds: ['actor-a'] });
  await runs.recordRunDispatch(uid, cid, runId, 'actor-a', 'turn-a');
  const executions = await import('../../../../src/main/features/execution-records');
  await executions.create(uid, { executionId: 'turn-turn-a', kind: 'core-agent', sessionId: 'agent-worker-c2', conversationId: cid, agentId: 'actor-a', boundary: 'real', permissionMode: 'standard', bindResultMessage: true });
  await executions.complete(uid, 'turn-turn-a', { status: 'completed' });
  await executions.bindCompletedResultMessage(uid, 'turn-turn-a', cid, { id: 'message-a', refs: [{ kind: 'message', id: 'message-a', status: 'readable', contentHash: 'a'.repeat(64) }] });
  const ep = episode();
  const store = await import('../../../../src/main/features/kstar/episode-store'); if (persistEpisode) await store.writeKstarEpisode(uid, ep);
  return ep;
}
async function infer(ep: KstarEpisodeRecord, rows: KstarActionSnapshot[], runModel: any = null, seed = true) {
  const snapshots = await import('../../../../src/main/features/kstar/action-snapshot');
  const store = await import('../../../../src/main/storage');
  if (seed) for (const row of rows) await store.appendJsonlAtomic(snapshots.actionSnapshotPath(uid, row.instance.runtimeSessionId), row);
  const inference = await import('../../../../src/main/features/kstar/review-inference');
  return inference.inferKstarReview(uid, ep, { forecast: snapshots.forecastFromSnapshots(rows), runModel: runModel || rejectModel });
}
describe('Task2C2 lossless pipeline', () => {
  it('retains later and mixed declarations, including raw legacy none and missing knowledge', async () => {
    const { forecastFromSnapshots } = await import('../../../../src/main/features/kstar/action-snapshot');
    const rows = [snapshot(0), snapshot(1, empty), snapshot(2, none), snapshot(3, read('2')), snapshot(4, { refs: [], none: true }), snapshot(5)];
    delete rows[5].knowledgePin.declared;
    const forecast = forecastFromSnapshots([...rows].reverse()) as any;
    expect(forecast.aHat.plan).toEqual(rows.map(row => row.aHat.plan[0]));
    expect(forecast.knowledgeDeclarations?.map((row: any) => row.knowledgePin.declared)).toEqual(rows.map(row => row.knowledgePin.declared));
    expect(forecast.knowledge).toEqual(read());
  });
  it('audits each version/query independently and persists/reloads every declaration in deterministic and model branches', async () => {
    const ep = await ownedGroup();
    const receipts = await import('../../../../src/main/features/cognition/ontology/query-receipt');
    await receipts.recordOntologyQueryReadReceipt(uid, 'turn-a', [{ moduleId: 'mod-a', recordId: 'rule-a', recordVersion: 1, kind: 'rule', sourceKind: 'user' }]);
    await receipts.recordOntologyQueryEmptyResult(uid, 'turn-a', { query: empty.query });
    const rows = [snapshot(0), snapshot(1, read('2')), snapshot(2, empty), snapshot(3, { ...empty, query: 'other' }), snapshot(4, none)];
    for (const useModel of [false, true]) {
      const provider = vi.fn(async ({ message, systemPrompt }) => {
        const input = JSON.parse(message);
        expect(input.knowledgeAudits).toHaveLength(5);
        expect(input.forecast.knowledgeDeclarations).toHaveLength(5);
        expect(systemPrompt).toContain('per-snapshot');
        return JSON.stringify({ outcome: 'unclear', attribution: 'unclear', reason: 'bounded evidence', confidence: 0.5, needsConfirmation: false, lesson: 'Check versions before reuse.' });
      });
      // Both consumers read the same uniquely seeded durable declarations.
      const result = await infer(ep, rows, useModel ? provider : null, !useModel);
      const audits = (result.review as any).knowledgeAudits;
      expect(audits).toHaveLength(5);
      expect(audits.map((row: any) => row.audit.status)).toEqual(['complete', 'partial', 'complete', 'partial', 'none']);
      expect(audits[1].audit.ontologyMissing).toEqual([{ id: 'rule-a', version: '2' }]);
      expect(audits[2].audit.checkedEmptyVerified).toBe(true); expect(audits[3].audit.checkedEmptyVerified).toBe(false);
      expect(provider).toHaveBeenCalledTimes(useModel ? 1 : 0);
      const reviews = await import('../../../../src/main/features/kstar/review-service');
      await reviews.saveKstarReview(uid, ep, result.review);
      expect((await reviews.readKstarReview(uid, ep.id) as any).knowledgeAudits).toEqual(audits);
    }
  });
  it.each(['missing-turn', 'wrong-turn', 'wrong-task', 'missing-version', 'future-receipt', 'unknown-actor'])('keeps incompatible or unknown context unverified: %s', async (variant) => {
    const ep = await ownedGroup();
    const receipts = await import('../../../../src/main/features/cognition/ontology/query-receipt');
    await receipts.recordOntologyQueryReadReceipt(uid, 'turn-a', [{ moduleId: 'mod-a', recordId: 'rule-a', recordVersion: 1, kind: 'rule', sourceKind: 'user' }]);
    const row = snapshot(0);
    if (variant === 'missing-turn') delete (row.knowledgePin as any).turnId;
    if (variant === 'wrong-turn') (row.knowledgePin as any).turnId = 'neighbor-turn';
    if (variant === 'wrong-task') row.knowledgePin.taskRef = 'neighbor-task';
    if (variant === 'missing-version') row.knowledgePin.declared = { basis: 'read', refs: [{ kind: 'ontology', id: 'rule-a' }] };
    if (variant === 'future-receipt') row.frozenAt = new Date(Date.now() - 5000).toISOString();
    if (variant === 'unknown-actor') row.instance.requestId = `${cid}:${runId}:neighbor-actor`;
    const result = await infer(ep, [row]);
    expect((result.review as any).knowledgeAudits?.[0].audit.status).toBe('partial');
    expect((result.review as any).knowledgeAudits?.[0].audit.ontologyRead).toEqual([]);
  });
  it('retains legacy singular reviews without rewriting their bytes and rejects malformed extension rows', async () => {
    const ep = await ownedGroup(); const { auditKstarKnowledge } = await import('../../../../src/main/features/kstar/knowledge-audit');
    const audit = await auditKstarKnowledge(uid, [], none);
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    const legacy = { ...reviews.createInitialKstarReview(ep), knowledgeAudit: audit };
    await reviews.saveKstarReviewRecord(uid, legacy);
    const loaded = await reviews.readKstarReview(uid, ep.id);
    expect(loaded).toEqual(legacy); expect(loaded).not.toHaveProperty('knowledgeAudits');
    await expect(reviews.saveKstarReviewRecord(uid, { ...legacy, knowledgeAudits: [{ declaration: { snapshotId: 'fc-bad' }, contextVerified: true, audit }] } as any)).rejects.toThrow();
  });
});
describe('Task2C2 exact closure membership', () => {
  it('isolates consecutive native requests in a reused session through real closure', async () => {
    const snaps = await import('../../../../src/main/features/kstar/action-snapshot'); const storage = await import('../../../../src/main/storage');
    const closure = await import('../../../../src/main/features/kstar/task-closure');
    for (const [seq, req] of ['req-before', 'req-own', 'req-after'].entries()) {
      const row = snapshot(seq, seq === 1 ? empty : read(), req); row.instance.runtimeSessionId = 'mruntime-shared';
      await storage.appendJsonlAtomic(snaps.actionSnapshotPath(uid, 'mruntime-shared'), row);
    }
    let seen: any;
    await closure.captureRuntimeKstarClosure({ userId: uid, runId, request: { protocol_version: 1, type: 'run', request_id: 'req-own', runtime_session_id: 'mruntime-shared', user_id: uid, task: 'work', context: [], attachments: [] }, events: [{ type: 'result', request_id: 'req-own', runtime_session_id: 'mruntime-shared', status: 'completed', text: 'done' }],
      inferReview: async (_uid, ep, options) => { seen = options?.forecast; const { inferKstarReview } = await import('../../../../src/main/features/kstar/review-inference'); return inferKstarReview(uid, ep, { ...options, runModel: rejectModel }); } });
    expect(seen.aHat.plan).toEqual(['action-1']); expect(seen.knowledgeDeclarations).toHaveLength(1);
  });
  it('keeps legitimate group commander/actor requests but never borrows a foreign or unknown actor', async () => {
    await ownedGroup(false);
    const snaps = await import('../../../../src/main/features/kstar/action-snapshot'); const storage = await import('../../../../src/main/storage');
    for (const [seq, req] of [`${cid}:${runId}`, `${cid}:${runId}:actor-a`, `${cid}:${runId}:neighbor-actor`, `${cid}:neighbor-run:actor-a`].entries()) await storage.appendJsonlAtomic(snaps.actionSnapshotPath(uid, `grun-${runId}`), snapshot(seq, none, req));
    const closure = await import('../../../../src/main/features/kstar/task-closure'); let seen: any;
    await closure.captureDesktopConversationKstarClosure({ userId: uid, runId, conversationId: cid, status: 'completed', startedAtMs: Date.now() - 10000, finishedAtMs: Date.now(), messages: [], inferReview: async (_uid, ep, options) => { seen = options?.forecast; const { inferKstarReview } = await import('../../../../src/main/features/kstar/review-inference'); return inferKstarReview(uid, ep, { ...options, runModel: rejectModel }); } });
    expect(seen.aHat.plan).toEqual(['action-0', 'action-1']);
  });
});

describe('Task2C2 boundary controls', () => {
  it('retains snapshot declarations when closure already has a persisted world-model forecast', async () => {
    const blockedModel = vi.fn(rejectModel);
    process.stderr.write('C2 override: starting temporary run setup\n');
    await ownedGroup(false);
    process.stderr.write('C2 override: run ready\n');
    const snapshots = await import('../../../../src/main/features/kstar/action-snapshot');
    const storage = await import('../../../../src/main/storage');
    const rows = [snapshot(0, read()), snapshot(1, empty)];
    for (const row of rows) await storage.appendJsonlAtomic(snapshots.actionSnapshotPath(uid, row.instance.runtimeSessionId), row);
    const recalls = await import('../../../../src/main/features/recall/store');
    const modelForecast = { aHat: { plan: ['world-model plan'], expectedTools: [], expectedActors: [] }, rHat: { summary: 'world-model result', acceptanceSignals: [], predictedFiles: [] }, predictedRisks: [] };
    await recalls.writeRecallJsonRecord(uid, 'world-model-forecasts', 'wm-c2', { schemaVersion: 1, ownerId: uid, id: 'wm-c2', forecast: modelForecast });
    process.stderr.write('C2 override: persisted forecast ready\n');
    const closure = await import('../../../../src/main/features/kstar/task-closure'); let seen: any;
    process.stderr.write('C2 override: closure module ready\n');
    await closure.captureDesktopConversationKstarClosure({ userId: uid, runId, conversationId: cid, status: 'completed', forecastId: 'wm-c2', startedAtMs: Date.now() - 10000, finishedAtMs: Date.now(), messages: [], inferReview: async (_uid, ep, options) => {
      seen = options?.forecast;
      process.stderr.write('C2 override: infer seam reached\n');
      const inference = await import('../../../../src/main/features/kstar/review-inference');
      return inference.inferKstarReview(uid, ep, { ...options, runModel: blockedModel });
    } });
    expect(blockedModel).toHaveBeenCalledTimes(1);
    expect(seen.aHat.plan).toEqual(['world-model plan']);
    expect(seen.knowledgeDeclarations?.map((row: any) => row.knowledgePin.declared)).toEqual([read(), empty]);
  });
  it('does not infer aggregate/member ownership from session reuse, candidate membership, or reuseTurnIds', async () => {
    const { ownedActionSnapshots } = await import('../../../../src/main/features/kstar/snapshot-knowledge');
    const native = episode({ sessionKind: 'cogseed_runtime', runtimeSessionId: 'mruntime-legacy', requestId: undefined });
    const nativeRow = snapshot(0); nativeRow.instance.runtimeSessionId = 'mruntime-legacy';
    expect(await ownedActionSnapshots(uid, native, [nativeRow])).toEqual([]);
    const ep = episode();
    expect(await ownedActionSnapshots(uid, ep, [snapshot(0)])).toEqual([]);
    const runs = await import('../../../../src/main/features/group_chat/run_store');
    await runs.createRun({ uid, cid, runId, submittedText: 'work', memberAgentIds: ['actor-a'], mentionAgentIds: ['actor-a'] });
    expect(await ownedActionSnapshots(uid, ep, [snapshot(0)])).toEqual([]);
  });
  it('preserves missing and legacy declarations through the real review store without inventing checked-empty', async () => {
    const ep = await ownedGroup(); const rows = [snapshot(0), snapshot(1, { none: true, refs: [] }), snapshot(2, { none: false, refs: read().refs })];
    delete rows[0].knowledgePin.declared;
    const result = await infer(ep, rows); const audits = result.review.knowledgeAudits!;
    expect(audits).toHaveLength(3); expect(audits[0].audit).toBeUndefined();
    expect(audits[1].audit).toMatchObject({ basis: 'not_applicable', status: 'none' });
    expect(audits[1].audit).not.toHaveProperty('checkedEmptyVerified');
    const reviews = await import('../../../../src/main/features/kstar/review-service');
    await reviews.saveKstarReview(uid, ep, result.review);
    expect((await reviews.readKstarReview(uid, ep.id))?.knowledgeAudits).toEqual(audits);
  });
  it('writes exact group request naming and host turn through the existing forecast tool', async () => {
    const { buildKstarForecastTool } = await import('../../../../src/main/features/group_chat/kstar-forecast-tool');
    const { listActionSnapshots } = await import('../../../../src/main/features/kstar/action-snapshot');
    for (const actorId of [undefined, 'actor-a']) {
      const tool = buildKstarForecastTool({ uid, cid, runId, actorId, turnId: actorId ? 'turn-a' : 'commander-turn' });
      await tool.execute({ actions: [{ action: 'work', expectedResult: 'done' }], knowledge: none });
    }
    const rows = await listActionSnapshots(uid, `grun-${runId}`);
    expect(rows.map(row => row.instance.requestId)).toEqual([`${cid}:${runId}`, `${cid}:${runId}:actor-a`]);
    expect(rows.map(row => row.knowledgePin.turnId)).toEqual(['commander-turn', 'turn-a']);
  });
});
