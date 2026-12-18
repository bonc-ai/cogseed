import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { KstarEpisodeRecord } from '../../../../src/main/features/kstar/types';
import type { KstarActionSnapshot } from '../../../../src/main/features/kstar/action-snapshot';
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
let root: string, previous: string | undefined;
const uid = 'c2-repair-owner', cid = 'c2-repair-cid', runId = 'c2-repair-run';
const rejectModel = async () => { throw new Error('C2 repair fixture rejects model'); };
const at = (time: number) => new Date(time).toISOString();
const none = { basis: 'not_applicable' as const, refs: [] };
const actions = (actor: string, count = 1) => Array.from({ length: count }, (_, sequence) => ({ sequence, action: `${actor}-${sequence}`, expectedResult: 'done', expectedTools: [], expectedActors: [], acceptanceSignals: [] }));

beforeEach(() => {
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'task2c2-spec-fix-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});
afterEach(() => {
  vi.useRealTimers();
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});
async function startActors(actors = ['actor-a']) {
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const executions = await import('../../../../src/main/features/execution-records');
  await runs.createRun({ uid, cid, runId, submittedText: 'repair work', memberAgentIds: actors, mentionAgentIds: actors });
  for (const actor of actors) {
    await runs.recordRunDispatch(uid, cid, runId, actor, `turn-${actor}`);
    await executions.create(uid, { executionId: `turn-turn-${actor}`, kind: 'core-agent', sessionId: `agent-worker-${actor}`, conversationId: cid, agentId: actor, boundary: 'real', permissionMode: 'standard', bindResultMessage: true });
  }
  return executions;
}
async function finishActors(actors = ['actor-a'], createdAt = at(Date.now() - 10000)) {
  const executions = await import('../../../../src/main/features/execution-records');
  for (const actor of actors) {
    await executions.complete(uid, `turn-turn-${actor}`, { status: 'completed' });
    await executions.bindCompletedResultMessage(uid, `turn-turn-${actor}`, cid, { id: `message-${actor}`, refs: [{ kind: 'message', id: `message-${actor}`, status: 'readable', contentHash: 'a'.repeat(64) }] });
  }
  const ep: KstarEpisodeRecord = {
    schemaVersion: 1, ownerId: uid, id: `kse-${runId}`, sessionId: `gconv-${cid}`, sessionKind: 'group_chat', taskRunId: runId, runtimeSessionId: `grun-${runId}`,
    reuseTurnIds: actors.map(actor => `turn-${actor}`), k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] }, s: {}, t: { userGoal: 'repair work', constraints: [] },
    a: { toolCalls: [], agentActions: [] }, r: { status: 'completed', finalText: 'done', producedFiles: [] }, evidenceRefs: [{ kind: 'execution', id: runId }], createdAt, updatedAt: at(Date.now() + 1000),
  };
  const episodes = await import('../../../../src/main/features/kstar/episode-store');
  await episodes.writeKstarEpisode(uid, ep);
  return ep;
}
async function reviewAndReload(ep: KstarEpisodeRecord, rows: KstarActionSnapshot[]) {
  const { forecastFromSnapshots } = await import('../../../../src/main/features/kstar/action-snapshot');
  const inference = await import('../../../../src/main/features/kstar/review-inference');
  const reviews = await import('../../../../src/main/features/kstar/review-service');
  const result = await inference.inferKstarReview(uid, ep, { forecast: forecastFromSnapshots(rows), runModel: rejectModel });
  const saved = await reviews.saveKstarReview(uid, ep, result.review);
  const reloaded = await reviews.readKstarReview(uid, ep.id);
  expect(reloaded?.knowledgeAudits).toEqual(saved.knowledgeAudits);
  return reloaded!.knowledgeAudits!;
}

describe('Task2C2 SPEC r1 S1 snapshot read ordering', () => {
  it.each(['whole-after-snapshot', 'ranges-across-snapshot'])('keeps both early and late claims unknown without per-read ordering: %s', async (shape) => {
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(t0);
    const executions = await startActors();
    const started = await executions.read(uid, 'turn-turn-actor-a');
    const snapshots = await import('../../../../src/main/features/kstar/action-snapshot');
    const bodyFile = path.join(root, 'skill-body.md'); fs.writeFileSync(bodyFile, 'abcdefghij');
    const body = fs.readFileSync(bodyFile, 'utf8');
    const digest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
    const knowledge = { basis: 'read' as const, refs: [{ kind: 'skill' as const, id: 'skill-a', version: digest }] };
    const request = { runtimeSessionId: `grun-${runId}`, requestId: `${cid}:${runId}:actor-a`, turnId: 'turn-actor-a' };
    const pins: Array<{ sourceHash: string; totalChars: number; range: { charStart: number; charEnd: number } }> = [];
    // Real temporary reads happen in this order. Their final stored pin shape
    // deliberately has no per-read timestamp or snapshot binding, as in C1.
    const consume = (start: number, end: number) => {
      expect(fs.readFileSync(bodyFile, 'utf8').slice(start, end)).toBe(body.slice(start, end));
      pins.push({ sourceHash: digest, totalChars: body.length, range: { charStart: start, charEnd: end } });
    };
    vi.setSystemTime(t0 + 1000);
    if (shape === 'ranges-across-snapshot') consume(0, 5);
    vi.setSystemTime(t0 + 2000);
    const early = await snapshots.appendActionSnapshots(uid, request, { schemaVersion: 1, knowledge, actions: actions('early') });
    expect(Date.parse(started.startedAt)).toBeLessThan(Date.parse(early[0].frozenAt));
    vi.setSystemTime(t0 + 3000); consume(shape === 'ranges-across-snapshot' ? 5 : 0, 10);
    vi.setSystemTime(t0 + 4000);
    const late = await snapshots.appendActionSnapshots(uid, request, { schemaVersion: 1, knowledge, actions: actions('late') });
    vi.setSystemTime(t0 + 5000);
    const ep = await finishActors(['actor-a'], at(t0));
    const { signalsDailyFile } = await import('../../../../src/main/paths'); const file = signalsDailyFile(uid);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ id: 'sig-read', ts: at(t0 + 5000), type: 'skill_invoked', source: 'event', cid, aid: 'actor-a', turn_id: 'message-actor-a', context_ref: { msg_ids: ['message-actor-a'] }, extractor_version: 'test', delta: { skill_id: 'skill-a', reads: pins } }) + '\n');
    const { auditKstarKnowledge } = await import('../../../../src/main/features/kstar/knowledge-audit');
    const aggregate = await auditKstarKnowledge(uid, [runId, 'turn-actor-a'], knowledge, { episodeId: ep.id, conversationId: cid, since: at(t0 - 1000), until: at(t0 + 7000) });
    expect(aggregate).toMatchObject({ skillRead: ['skill-a'], status: 'partial', skillCoverage: { membershipComplete: false } });
    const audits = await reviewAndReload(ep, [...early, ...late]);
    expect(audits.map(row => row.contextVerified)).toEqual([true, true]);
    expect(audits.map(row => row.audit?.skillRead)).toEqual([[], []]);
    expect(audits.map(row => row.audit?.skillsUnverified)).toEqual([['skill-a'], ['skill-a']]);
    expect(audits.every(row => row.audit?.status === 'partial')).toBe(true);
  });
});

describe('Task2C2 SPEC r1 S2 duplicate declarations', () => {
  it.each([1, 3])('allocates concurrent real actor envelopes with %i actions without collisions', async (count) => {
    const { buildKstarForecastTool } = await import('../../../../src/main/features/group_chat/kstar-forecast-tool');
    const { listActionSnapshots } = await import('../../../../src/main/features/kstar/action-snapshot');
    const tools = ['actor-a', 'actor-b'].map(actorId => buildKstarForecastTool({ uid, cid, runId, actorId, turnId: `turn-${actorId}` }));
    const result = await Promise.all(tools.map((tool, i) => tool.execute({ actions: actions(`actor-${i}`, count), knowledge: none })));
    expect(result.every(row => String(row.content).startsWith('Forecast recorded'))).toBe(true);
    const rows = await listActionSnapshots(uid, `grun-${runId}`);
    expect(rows).toHaveLength(count * 2);
    expect(new Set(rows.map(row => row.id)).size).toBe(count * 2);
    expect(rows.map(row => row.seq)).toEqual(Array.from({ length: count * 2 }, (_, index) => index));
    for (const actorId of ['actor-a', 'actor-b']) {
      const owned = rows.filter(row => row.instance.requestId === `${cid}:${runId}:${actorId}`);
      expect(owned).toHaveLength(count);
      expect(owned.map(row => row.envelopeSequence)).toEqual(Array.from({ length: count }, (_, index) => index));
      expect(owned.map(row => row.seq)).toEqual(Array.from({ length: count }, (_, index) => owned[0].seq + index));
    }
  });
  it.each([false, true])('persists every legacy colliding declaration and only binds distinguishable context (identical=%s)', async (identical) => {
    const actors = ['actor-a', 'actor-b']; await startActors(actors);
    const receipts = await import('../../../../src/main/features/cognition/ontology-shared/query-receipt');
    for (const [index, actor] of actors.entries()) await receipts.recordOntologyQueryReadReceipt(uid, `turn-${actor}`, [{ moduleId: 'mod-a', recordId: 'rule-a', recordVersion: index + 1, kind: 'rule', sourceKind: 'user' }]);
    const snapshots = await import('../../../../src/main/features/kstar/action-snapshot');
    const frozenAt = at(Date.now() + 1000);
    const rows: KstarActionSnapshot[] = actors.map((actor, index) => ({ schemaVersion: 1, id: 'fc-legacy-collision', seq: 99, envelopeSequence: 0, instance: { runtimeSessionId: `grun-${runId}`, requestId: `${cid}:${runId}:${actor}` }, knowledgePin: { skillVersionPins: {}, turnId: `turn-${actor}`, declared: { basis: 'read', refs: [{ kind: 'ontology', id: 'rule-a', version: String(index + 1) }] } }, aHat: { plan: [`legacy-${actor}`], expectedTools: [], expectedActors: [] }, rHat: { summary: 'done', acceptanceSignals: [] }, frozenAt }));
    if (identical) rows.splice(1, 0, structuredClone(rows[0]));
    const { appendJsonlAtomic } = await import('../../../../src/main/storage'); const file = snapshots.actionSnapshotPath(uid, `grun-${runId}`);
    for (const row of rows) await appendJsonlAtomic(file, row);
    const originalBytes = fs.readFileSync(file);
    const ep = await finishActors(actors);
    const audits = await reviewAndReload(ep, rows);
    expect(audits).toHaveLength(rows.length);
    expect(audits.map(row => row.declaration.knowledgePin.declared)).toEqual(rows.map(row => row.knowledgePin.declared));
    expect(audits.map(row => row.contextVerified)).toEqual(identical ? [false, false, true] : [true, true]);
    expect(audits.map(row => row.audit?.status)).toEqual(identical ? ['partial', 'partial', 'complete'] : ['complete', 'complete']);
    expect(fs.readFileSync(file)).toEqual(originalBytes);
    // Future allocation must also avoid a legacy high seq; append preserves
    // immutable prefix bytes, rather than repairing/re-writing old rows.
    const later = await snapshots.appendActionSnapshots(uid, { runtimeSessionId: `grun-${runId}`, requestId: `${cid}:${runId}:actor-b` }, { schemaVersion: 1, actions: actions('later', 2), knowledge: none });
    expect(later.map(row => row.seq)).toEqual([100, 101]);
    expect(fs.readFileSync(file).subarray(0, originalBytes.length)).toEqual(originalBytes);
  });
});
