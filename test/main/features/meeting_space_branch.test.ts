/** Real space writes with synthetic users. Observe the index queue only. */
import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const index = vi.fn();
vi.mock('../../../src/main/features/project_library_indexer', () => ({
  enqueue: (...args: unknown[]) => index(...args),
}));

const uid = 'space-branch-u1';
const original = process.env.COGSEED_WORKSPACE_ROOT;
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-meeting-space-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  index.mockReset();
  vi.resetModules();
});

afterEach(async () => {
  vi.restoreAllMocks();
  (await import('../../../src/main/features/meeting_kb_precipitate')).clearPrecipitationFailures();
  await drainMainRuntimeForTest();
  if (original === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = original;
  fs.rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  (await import('../../../src/main/features/users')).activateUser(uid);
  const chats = await import('../../../src/main/features/chats');
  const spaces = await import('../../../src/main/features/spaces');
  const paths = await import('../../../src/main/paths');
  const mod = await import('../../../src/main/features/meeting_kb_precipitate');
  const { createSegmentOutputs } = await import('../../../src/main/features/group_chat/segment-outputs');
  async function createSpace(name: string) {
    const result = await spaces.createSpace(uid, { name });
    if (!result.ok) throw new Error('test space creation failed');
    return result.space.space_id;
  }
  const sid = await createSpace('费用复核');
  const { conversation_id: cid } = await chats.createConversation(uid, { title: '评审', spaceId: sid });
  const file = path.join(root, '评审_会议纪要.md');
  const publish = async (amount: string, expectedSpace?: string | null) => {
    fs.writeFileSync(file, amount);
    const publication = await createSegmentOutputs(uid, cid, [root]).capture([file]);
    if (!publication?.sourceVersions) throw new Error('missing snapshot');
    return (await mod.precipitatePublishedOutputs(uid, cid, [file], publication.sourceVersions, expectedSpace))[0];
  };
  const dir = (space: string) => path.join(paths.spaceFilesDir(uid, space), 'meetings', '评审');
  const personal = path.join(paths.userContextsDir(uid), 'meetings', '评审');
  return { sid, cid, chats, mod, createSpace, publish, dir, personal };
}

it('preserves same-name revisions, reuses the matching copy and indexes each addition once', async () => {
  const { sid, publish, dir, personal } = await fixture();
  const first = await publish('500.00');
  const next = await publish('568.00');
  const repeat = await publish('568.00');
  expect(first.added).toEqual(['meetings/评审/会议纪要.md']);
  expect(next.added).toEqual(['meetings/评审/会议纪要_v002.md']);
  expect(repeat.skipped).toEqual([{ rel: next.added[0], reason: 'exists' }]);
  expect(fs.readFileSync(path.join(dir(sid), '会议纪要.md'), 'utf8')).toBe('500.00');
  expect(fs.readFileSync(path.join(dir(sid), '会议纪要_v002.md'), 'utf8')).toBe('568.00');
  expect(index).toHaveBeenCalledTimes(2);
  expect(index).toHaveBeenCalledWith(uid, sid, next.added[0], 'upsert');
  expect(fs.existsSync(personal)).toBe(false);
});

it('serializes competing inline revisions without losing distinct bytes or doubling the version suffix', async () => {
  const { sid, cid, mod, dir } = await fixture();
  const write = (sourceText: string) => mod.precipitateMeetingArtifact(uid, {
    uid, conversationId: cid, docKey: '评审', stage: 'transcript_applied', artifactKind: 'corrected_transcript',
    confirmed: true, version: 'v001', at: 'T1', sourceText,
  }, 'stage_event');
  const outcomes = await Promise.all([write('a'), write('b'), write('b')]);
  expect(outcomes.flatMap(o => o.added).sort()).toEqual(['meetings/评审/转写-纠错_v001.md', 'meetings/评审/转写-纠错_v002.md']);
  expect(outcomes.flatMap(o => o.skipped).map(s => s.reason)).toEqual(['exists']);
  expect(['001', '002'].map(n => fs.readFileSync(path.join(dir(sid), '转写-纠错_v' + n + '.md'), 'utf8')).sort()).toEqual(['a', 'b']);
});

it('retains the original space on failed publication and terminal retries across a move', async () => {
  const { sid, cid, mod, chats, createSpace, publish, dir, personal } = await fixture();
  const other = await createSpace('另一空间');
  fs.mkdirSync(path.dirname(dir(sid)), { recursive: true });
  fs.writeFileSync(dir(sid), 'blocked');
  expect((await publish('630.00')).failed).toHaveLength(1);
  fs.unlinkSync(dir(sid));
  expect((await chats.setConversationSpace(uid, cid, other))?.space_id).toBe(other);
  let fire: (event: { user_id: string; conversation_id: string; status: string }) => void;
  const stop = mod.startMeetingTerminalSweep({
    subscribeTerminals(listener) { fire = listener; return () => {}; },
  });
  try {
    fire!({ user_id: uid, conversation_id: cid, status: 'completed' });
    await vi.waitFor(() => expect(mod.pendingPrecipitationFailures()).toBe(1));
    expect((await publish('640.00', sid)).failed).toHaveLength(1);
    expect((await publish('650.00', null)).failed).toHaveLength(1);
    for (const target of [dir(sid), dir(other), personal]) expect(fs.existsSync(target)).toBe(false);
    expect(index).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it('refuses an unreadable conversation without guessing a personal target or binding on a later retry', async () => {
  const { chats, mod, publish, dir, personal, sid } = await fixture();
  vi.spyOn(chats, 'readConversationSourceSync').mockImplementation(() => { throw new Error('unavailable'); });
  expect((await publish('500.00')).failed[0]?.error).toBe('publication_scope_unavailable');
  expect(mod.pendingPrecipitationFailures()).toBe(0);
  expect((await publish('568.00', sid)).failed).toHaveLength(1);
  expect(fs.existsSync(dir(sid))).toBe(false);
  expect(fs.existsSync(personal)).toBe(false);
  expect(index).not.toHaveBeenCalled();
});
