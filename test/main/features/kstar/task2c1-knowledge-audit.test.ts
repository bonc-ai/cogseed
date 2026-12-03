import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { KstarEpisodeRecord } from '../../../../src/main/features/kstar/types';

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
let root: string;
let previous: string | undefined;
const uid = 'audit-owner';
const cid = 'same-cid';
const hash = (digit: string) => `sha256:${digit.repeat(64)}`;
const read = (digit = 'a', start = 0, end = 10, totalChars = 10) => ({ sourceHash: hash(digit), range: { charStart: start, charEnd: end }, totalChars });
let since: string;
let until: string;

beforeEach(async () => {
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'task2c1-audit-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  since = new Date(Date.now() - 86_400_000).toISOString();
  until = new Date(Date.now() + 86_400_000).toISOString();
  vi.resetModules();
  const { activateUser } = await import('../../../../src/main/features/users');
  activateUser(uid);
});
afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function episode(overrides: Partial<KstarEpisodeRecord> = {}) {
  const value: KstarEpisodeRecord = {
    schemaVersion: 1, ownerId: uid, id: 'kse-own-run', sessionId: `gconv-${cid}`, sessionKind: 'group_chat', taskRunId: 'own-run', reuseTurnIds: ['actor-turn-a'],
    k: { memoryRefs: [], contextRefs: [], abilityAssetRefs: [] }, s: {}, t: { userGoal: 'own task', constraints: [] },
    a: { toolCalls: [], agentActions: [] }, r: { status: 'completed', producedFiles: [] },
    // These adjacent/time-selected refs must NEVER establish skill membership.
    evidenceRefs: [{ kind: 'message', id: 'neighbor-message' }], createdAt: since, updatedAt: new Date().toISOString(), ...overrides,
  };
  const { writeKstarEpisode } = await import('../../../../src/main/features/kstar/episode-store');
  await writeKstarEpisode(uid, value);
  return value;
}

async function execution(turnId = 'actor-turn-a', messageId = 'own-message', options: { cid?: string; actor?: string; pending?: boolean } = {}) {
  const store = await import('../../../../src/main/features/execution-records');
  await store.create(uid, { executionId: `turn-${turnId}`, kind: 'core-agent', sessionId: `agent-worker-${turnId}`,
    conversationId: options.cid || cid, agentId: options.actor || 'actor-a', boundary: 'real', permissionMode: 'standard', bindResultMessage: true });
  await store.complete(uid, `turn-${turnId}`, { status: 'completed' });
  if (!options.pending) await store.bindCompletedResultMessage(uid, `turn-${turnId}`, options.cid || cid, {
    id: messageId, refs: [{ kind: 'message', id: messageId, status: 'readable', contentHash: 'a'.repeat(64) }],
  });
}

async function signals(rows: Array<{ message?: string; actor?: string | null; reads?: ReturnType<typeof read>[]; skill?: string }>, corrupt = false) {
  const { signalsDailyFile } = await import('../../../../src/main/paths');
  const file = signalsDailyFile(uid);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row, i) => JSON.stringify({
    id: `sig-${i}`, ts: new Date().toISOString(), type: 'skill_invoked', source: 'event', cid,
    aid: row.actor === undefined ? 'actor-a' : row.actor, turn_id: row.message || 'own-message',
    context_ref: { msg_ids: [row.message || 'own-message'] }, extractor_version: 'test',
    delta: { skill_id: row.skill || 'skill-a', ...(row.reads ? { reads: row.reads } : {}) },
  })).join('\n') + (corrupt ? '\n{bad' : '') + '\n');
}

async function audit(version?: string, context: Record<string, unknown> = {}) {
  const { auditKstarKnowledge } = await import('../../../../src/main/features/kstar/knowledge-audit');
  return auditKstarKnowledge(uid, ['own-run', 'actor-turn-a'], { basis: 'read', refs: [{ kind: 'skill', id: 'skill-a', ...(version ? { version } : {}) }] },
    { conversationId: cid, since, until, episodeId: 'kse-own-run', ...context });
}

describe('Task2C1 persisted owner/actor/message membership', () => {
  it('does not borrow a same-cid/time neighbor, actor turn id, or aggregate runtime run id as final message membership', async () => {
    await episode();
    await execution();
    await execution('neighbor-turn', 'neighbor-message');
    await signals([{ message: 'neighbor-message', reads: [read()] }, { message: 'actor-turn-a', reads: [read()] }, { message: 'own-run', reads: [read()] }]);
    expect(await audit(hash('a'))).toMatchObject({ status: 'partial', skillRead: [], skillsMissing: [], skillsUnverified: ['skill-a'] });
  });

  it('requires the exact actor as well as the exact final message binding', async () => {
    await episode(); await execution();
    await signals([{ actor: 'neighbor-actor', reads: [read()] }]);
    expect(await audit()).toMatchObject({ skillRead: [], skillsMissing: [], skillsUnverified: ['skill-a'] });
    await signals([{ reads: [read()] }]);
    expect(await audit(hash('a'))).toMatchObject({ status: 'partial', skillRead: ['skill-a'], skillsMissing: [], skillsUnverified: [] });
  });

  it('maps persisted commander execution actor to null signal aid', async () => {
    await episode(); await execution('actor-turn-a', 'own-message', { actor: 'commander' });
    await signals([{ actor: null, reads: [read()] }]);
    expect(await audit()).toMatchObject({ status: 'partial', skillRead: ['skill-a'] });
  });

  it.each(['truncated', 'missing-members', 'unresolved-turn', 'pending-result', 'wrong-cid', 'missing-episode', 'wrong-episode-owner', 'wrong-run'] as const)(
    '%s remains unverified, with no execution repair or history rewrite', async (mode) => {
      if (mode !== 'missing-episode') await episode({
        ...(mode === 'truncated' ? { reuseTurnIdsTruncated: true } : {}),
        ...(mode === 'missing-members' ? { reuseTurnIds: undefined } : {}),
        ...(mode === 'wrong-run' ? { taskRunId: 'different-run' } : {}),
      });
      if (mode !== 'unresolved-turn') await execution('actor-turn-a', 'own-message', { pending: mode === 'pending-result', ...(mode === 'wrong-cid' ? { cid: 'other-cid' } : {}) });
      if (mode === 'wrong-episode-owner') {
        const { kstarEpisodePath } = await import('../../../../src/main/features/kstar/paths');
        const file = kstarEpisodePath(uid, 'kse-own-run');
        const value = JSON.parse(fs.readFileSync(file, 'utf8')); value.ownerId = 'other-owner'; fs.writeFileSync(file, JSON.stringify(value));
      }
      await signals([{ reads: [read()] }]);
      const store = await import('../../../../src/main/features/execution-records');
      const file = store.executionRecordPath(uid, 'turn-actor-turn-a');
      const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
      expect(await audit(hash('a'))).toMatchObject({ status: 'partial', skillsMissing: [],
        skillRead: mode === 'truncated' ? ['skill-a'] : [], skillsUnverified: mode === 'truncated' ? [] : ['skill-a'] });
      expect(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined).toBe(before);
    });

  it('does not use time-selected first-100 evidence refs when owning actor membership is missing', async () => {
    await episode({ reuseTurnIds: undefined }); await execution('neighbor-turn', 'neighbor-message');
    await signals([{ message: 'neighbor-message', reads: [read()] }]);
    expect(await audit()).toMatchObject({ status: 'partial', skillRead: [], skillsUnverified: ['skill-a'] });
  });
});

describe('Task2C1 historical revision and body coverage', () => {
  beforeEach(async () => { await episode(); await execution(); });

  it('verifies exact observed digest but cannot exclude other or missing historical revisions from a subset', async () => {
    await signals([{ reads: [read()] }]);
    expect(await audit(hash('a'))).toMatchObject({ status: 'partial', skillRead: ['skill-a'] });
    expect(await audit(hash('b'))).toMatchObject({ status: 'partial', skillRead: [], skillsMissing: [], skillsUnverified: ['skill-a'],
      skillsVersionMismatch: [] });
    expect(await audit('1.2.3')).toMatchObject({ status: 'partial', skillRead: [], skillsUnverified: ['skill-a'] });
    await signals([{}]);
    expect(await audit(hash('a'))).toMatchObject({ status: 'partial', skillsMissing: [], skillsUnverified: ['skill-a'] });
  });

  it('partial reads stay unknown; ranges combine only for the same digest and total', async () => {
    await signals([{ reads: [read('a', 0, 4), read('b', 4, 10)] }]);
    expect(await audit(hash('a'))).toMatchObject({ status: 'partial', skillRead: [], skillsUnverified: ['skill-a'] });
    expect(await audit()).toMatchObject({ status: 'partial', skillRead: [], skillsUnverified: ['skill-a'] });
    await signals([{ reads: [read('a', 0, 4), read('a', 4, 10)] }]);
    expect(await audit(hash('a'))).toMatchObject({ status: 'partial', skillRead: ['skill-a'] });
    await signals([{ reads: [read('a', 0, 4), read('a', 4, 10, 12)] }]);
    expect(await audit(hash('a'))).toMatchObject({ status: 'partial', skillsUnverified: ['skill-a'] });
  });

  it('retains multiple versions within one turn and evaluates every declaration of the same skill', async () => {
    await signals([{ reads: [read('a'), read('b')] }]);
    expect(await audit(hash('a'))).toMatchObject({ status: 'partial', skillRead: ['skill-a'] });
    expect(await audit(hash('b'))).toMatchObject({ status: 'partial', skillRead: ['skill-a'] });
    const { auditKstarKnowledge } = await import('../../../../src/main/features/kstar/knowledge-audit');
    const result = await auditKstarKnowledge(uid, ['own-run'], { basis: 'read', refs: [
      { kind: 'skill', id: 'skill-a', version: hash('a') }, { kind: 'skill', id: 'skill-a', version: hash('c') },
    ] }, { conversationId: cid, since, until, episodeId: 'kse-own-run' });
    expect(result).toMatchObject({ status: 'partial', skillRead: ['skill-a'], skillsVersionMismatch: [], skillsUnverified: ['skill-a'] });
  });

  it('corrupt/truncated query coverage cannot yield absence proof or complete even with a positive signal', async () => {
    await signals([], true);
    expect(await audit()).toMatchObject({ status: 'partial', skillsMissing: [], skillsUnverified: ['skill-a'] });
    await signals([{ reads: [read()] }], true);
    expect(await audit()).toMatchObject({ status: 'partial', skillRead: ['skill-a'] });
    await signals(Array.from({ length: 2001 }, () => ({ skill: 'different-skill', reads: [read()] })));
    expect(await audit()).toMatchObject({ status: 'partial', skillsMissing: [], skillsUnverified: ['skill-a'] });
  });

  it('missing query conditions cannot yield complete, and explicit owner survives active-user switch', async () => {
    await signals([{ reads: [read()] }]);
    expect(await audit(undefined, { since: undefined })).toMatchObject({ status: 'partial', skillsUnverified: ['skill-a'] });
    const users = await import('../../../../src/main/features/users');
    users.activateUser('unrelated-active-owner');
    expect(await audit(hash('a'))).toMatchObject({ status: 'partial', skillRead: ['skill-a'] });
  });
});

describe('Task2C1 SPEC r1 cognition subset is not aggregate skill coverage', () => {
  async function receiptTurnAndSkillOnlyTurn() {
    await execution('actor-turn-a', 'own-message');
    await execution('actor-turn-b', 'skill-only-message', { actor: 'actor-b' });
    const receipts = await import('../../../../src/main/features/p3394/context-reuse-receipt');
    const prepared = await receipts.prepareReceipt(uid, {
      executionId: 'turn-actor-turn-a', targetSessionId: `gconv-${cid}`, reusedRefs: ['asset-a'], omittedRefs: [],
      permissionMode: 'read-only', allowedScopes: ['cognition:projection'], boundary: 'real',
    }, { sessionId: `gconv-${cid}` });
    // Mirror the bus's receipt-gated registrar: A has cognition, B is a real
    // executed skill-only turn and therefore never enters reuseTurnIds.
    await episode({ reuseTurnIds: prepared ? ['actor-turn-a'] : [] });
    expect(await receipts.readReceipt(uid, 'turn-actor-turn-a')).toMatchObject({ status: 'prepared' });
    await expect(receipts.readReceipt(uid, 'turn-actor-turn-b')).rejects.toThrow('not found');
  }

  it('does not call B missing when only receipt-bearing A is listed', async () => {
    await receiptTurnAndSkillOnlyTurn();
    await signals([{ skill: 'skill-x', reads: [read('a')] }, { message: 'skill-only-message', actor: 'actor-b', reads: [read('b')] }]);
    expect(await audit(hash('b'))).toMatchObject({ status: 'partial', skillsMissing: [], skillsVersionMismatch: [], skillsUnverified: ['skill-a'],
      skillCoverage: { membershipComplete: false, queryComplete: true } });
  });

  it('does not exclude Y after A read X while skill-only B read declared Y', async () => {
    await receiptTurnAndSkillOnlyTurn();
    await signals([{ reads: [read('a')] }, { message: 'skill-only-message', actor: 'actor-b', reads: [read('b')] }]);
    expect(await audit(hash('b'))).toMatchObject({ status: 'partial', skillsMissing: [], skillsVersionMismatch: [], skillsUnverified: ['skill-a'],
      skillCoverage: { membershipComplete: false, queryComplete: true } });
  });

  it('keeps exact A positive without blessing aggregate coverage', async () => {
    await receiptTurnAndSkillOnlyTurn();
    await signals([{ reads: [read('a')] }, { message: 'skill-only-message', actor: 'actor-b', reads: [read('b')] }]);
    expect(await audit(hash('a'))).toMatchObject({ status: 'partial', skillRead: ['skill-a'], skillsMissing: [], skillsVersionMismatch: [],
      skillCoverage: { membershipComplete: false, queryComplete: true } });
  });

  it.each(['truncated', 'unresolved-other-member'] as const)('keeps exact positive with %s membership', async mode => {
    await episode({ ...(mode === 'truncated' ? { reuseTurnIdsTruncated: true } : { reuseTurnIds: ['actor-turn-a', 'unresolved-turn'] }) });
    await execution(); await signals([{ reads: [read()] }]);
    expect(await audit(hash('a'))).toMatchObject({ status: 'partial', skillRead: ['skill-a'], skillsMissing: [],
      skillCoverage: { membershipComplete: false } });
  });
});

describe('Task2C1 SPEC r1 damaged storage cannot prove negative', () => {
  beforeEach(async () => { await episode(); await execution(); });

  it.each([{ cid: '' }, { turn_id: '' }, { aid: '' }])('keeps malformed identity %j scan and audit unverified', async badIdentity => {
    await signals([{}]);
    const { signalsDailyFile } = await import('../../../../src/main/paths');
    const file = signalsDailyFile(uid);
    const value = JSON.parse(fs.readFileSync(file, 'utf8')); fs.writeFileSync(file, JSON.stringify({ ...value, ...badIdentity }) + '\n');
    const api = await import('../../../../src/main/features/expert_signals');
    expect(await api.querySignalsForUser(uid, { since, until, cid, types: ['skill_invoked'] })).toMatchObject({ coverage: { complete: false, invalidLines: 1 } });
    expect(await audit()).toMatchObject({ status: 'partial', skillsMissing: [], skillsVersionMismatch: [], skillsUnverified: ['skill-a'],
      skillCoverage: { membershipComplete: false, queryComplete: false } });
  });

  it.each(['daily-file', 'parent-directory'] as const)('keeps dangling %s scan and audit unverified', async kind => {
    const { signalsDailyFile, userSignalsDir } = await import('../../../../src/main/paths');
    const dir = userSignalsDir(uid);
    fs.mkdirSync(dir, { recursive: true });
    const link = kind === 'daily-file' ? signalsDailyFile(uid) : dir;
    if (kind === 'parent-directory') fs.rmdirSync(dir);
    fs.symlinkSync(path.join(root, 'missing-signal-target'), link, kind === 'daily-file' ? 'file' : 'dir');
    const api = await import('../../../../src/main/features/expert_signals');
    const query = await api.querySignalsForUser(uid, { since, until, cid });
    expect(query.coverage.complete).toBe(false); expect(query.coverage.unreadableFiles).toBeGreaterThan(0);
    expect(await audit()).toMatchObject({ status: 'partial', skillsMissing: [], skillsVersionMismatch: [], skillsUnverified: ['skill-a'],
      skillCoverage: { membershipComplete: false, queryComplete: false } });
  });
});

describe('Task2C1 QUALITY r1 persisted read shapes', () => {
  const malformed = [
    ['array digest', { ...read(), sourceHash: [hash('a')] }],
    ['object digest with null coercion', { ...read(), sourceHash: { toString: null } }],
    ['record digest', { ...read(), sourceHash: {} }],
    ['array row', []],
    ['array range', { ...read(), range: [] }],
    ['null range', { ...read(), range: null }],
  ] as const;
  it.each(malformed)('skips persisted %s without inventing a whole-body positive', async (_name, pin) => {
    await episode(); await execution();
    await signals([{ reads: [pin] as any }]);
    expect(await audit()).toMatchObject({ status: 'partial', skillRead: [], skillsUnverified: ['skill-a'] });
  });
  it.each(malformed)('preserves a genuine persisted pin beside %s', async (_name, pin) => {
    await episode(); await execution();
    await signals([{ reads: [pin, read()] as any }]);
    expect(await audit(hash('a'))).toMatchObject({ status: 'partial', skillRead: ['skill-a'], skillsUnverified: [] });
  });
});
