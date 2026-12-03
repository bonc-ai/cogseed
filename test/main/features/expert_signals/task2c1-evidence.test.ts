import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
let root: string;
let previous: string | undefined;
const uid = 'signal-owner';
const since = '2026-11-12T00:00:00.000Z';
const until = '2026-11-14T00:00:00.000Z';
const filter = { since, until, cid: 'cid-a' };
const pin = (digit: string, start = 0, end = 10) => ({ sourceHash: `sha256:${digit.repeat(64)}`, range: { charStart: start, charEnd: end }, totalChars: 10 });

beforeEach(() => {
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'task2c1-signals-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});
afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

async function seed(owner: string, lines: unknown[]) {
  const { signalsDailyFile } = await import('../../../../src/main/paths');
  const file = signalsDailyFile(owner, new Date('2026-11-12T18:00:00.000Z'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n') + '\n');
  return file;
}
const signal = (id: string) => ({ id, ts: '2026-11-12T18:00:00.000Z', type: 'skill_invoked', source: 'event', cid: 'cid-a',
  aid: 'actor-a', turn_id: 'message-a', context_ref: { msg_ids: ['message-a'] }, extractor_version: 'test', delta: { skill_id: id } });

describe('Task2C1 owning signal query coverage', () => {
  it('captures the explicit owner across an async active-user switch; legacy wrapper stays an array', async () => {
    const users = await import('../../../../src/main/features/users');
    users.activateUser(uid);
    await seed(uid, [signal('owned')]);
    await seed('other-owner', [signal('foreign')]);
    const api = await import('../../../../src/main/features/expert_signals');
    expect(api.querySignalsForUser).toBeTypeOf('function');
    const pending = api.querySignalsForUser(uid, filter);
    users.activateUser('other-owner');
    expect(await pending).toMatchObject({ ownerId: uid, signals: [{ id: 'owned' }], coverage: { complete: true, truncated: false } });
    const legacy = await api.querySignals(filter);
    expect(Array.isArray(legacy)).toBe(true);
    expect(legacy.map(s => s.id)).toEqual(['foreign']);
  });

  it('reports corrupt JSON, invalid shapes and unreadable files instead of negative proof', async () => {
    const file = await seed(uid, [signal('valid'), '{bad', 'null', '{}']);
    const api = await import('../../../../src/main/features/expert_signals');
    expect(api.querySignalsForUser).toBeTypeOf('function');
    expect(await api.querySignalsForUser(uid, filter)).toMatchObject({ signals: [{ id: 'valid' }], coverage: { complete: false, invalidLines: 3 } });
    fs.rmSync(file);
    fs.mkdirSync(file); // readFile on a directory fails on the target macOS/Linux hosts.
    expect(await api.querySignalsForUser(uid, filter)).toMatchObject({ coverage: { complete: false, unreadableFiles: 1 } });
  });

  it('distinguishes an exact limit from truncated matches, and missing/invalid bounds from complete coverage', async () => {
    await seed(uid, [signal('one'), signal('two')]);
    const api = await import('../../../../src/main/features/expert_signals');
    expect(api.querySignalsForUser).toBeTypeOf('function');
    expect(await api.querySignalsForUser(uid, { ...filter, limit: 2 })).toMatchObject({ coverage: { complete: true, truncated: false } });
    expect(await api.querySignalsForUser(uid, { ...filter, limit: 1 })).toMatchObject({ signals: [{ id: 'one' }], coverage: { complete: false, truncated: true } });
    for (const bounds of [{}, { since: 'bad', until }, { since: until, until: since }]) {
      expect(await api.querySignalsForUser(uid, bounds)).toMatchObject({ coverage: { complete: false } });
    }
  });

  it('compares equivalent ISO offset bounds by time rather than lexical text', async () => {
    await seed(uid, [signal('owned')]);
    const { querySignalsForUser } = await import('../../../../src/main/features/expert_signals');
    const result = await querySignalsForUser(uid, { ...filter, since: '2026-11-12T19:00:00+02:00', until: '2026-11-12T21:00:00+02:00' });
    expect(result.signals.map(row => row.id)).toEqual(['owned']);
    expect(result.coverage.complete).toBe(true);
  });

  it('counts a malformed skill invocation as incomplete rather than silently proving no skill read', async () => {
    await seed(uid, [{ ...signal('bad-shape'), delta: {} }]);
    const { querySignalsForUser } = await import('../../../../src/main/features/expert_signals');
    expect(await querySignalsForUser(uid, filter)).toMatchObject({ signals: [], coverage: { complete: false, invalidLines: 1 } });
  });
});

describe('Task2C1 historical skill pins', () => {
  it('keeps shell observations separate from delivered body pins for the same skill, with task/version attribution', async () => {
    const versions = await import('../../../../src/main/features/skills/version-store');
    vi.spyOn(versions, 'readCurrentSkillVersionSync').mockReturnValue({ version: '7' });
    const { createSkillTurnBuffer } = await import('../../../../src/main/features/expert_signals/turn_hooks');
    const api = await import('../../../../src/main/features/expert_signals');
    const emitted: Array<{ owner: string; input: Parameters<typeof api.emitSignal>[1] }> = [];
    vi.spyOn(api, 'emitSignal').mockImplementation((owner, input) => { emitted.push({ owner, input }); });
    const buffer = createSkillTurnBuffer();
    // Shell observations on either side of a real body read must neither
    // supply pins to read_file nor inherit the body that read_file delivered.
    buffer.recordInvoked('skill-a', 'A.custom', 'bash_path', pin('b', 0, 3));
    buffer.recordInvoked('skill-a', 'A.custom', 'read_file', pin('a', 0, 4));
    buffer.recordInvoked('skill-a', 'A.custom', 'bash_path', pin('c', 7, 10));
    buffer.recordInvoked('skill-a', 'A.custom', 'read_file', pin('a', 4, 10));
    buffer.drainAndEmit({
      uid, cid: 'cid-a', aid: 'actor-a', turn_id: 'final-message',
      task_run_id: 'task-turn-a', msg_ids: ['final-message'],
    });

    expect(emitted).toHaveLength(2);
    for (const row of emitted) {
      expect(row).toMatchObject({
        owner: uid,
        input: {
          type: 'skill_invoked', cid: 'cid-a', aid: 'actor-a', turn_id: 'final-message',
          task_run_id: 'task-turn-a', context_ref: { msg_ids: ['final-message'] },
          delta: { system: 'A.custom', skill_id: 'skill-a', skill_version: '7' },
        },
      });
    }
    const shell = emitted.find(row => row.input.delta?.trigger === 'bash_path');
    const body = emitted.find(row => row.input.delta?.trigger === 'read_file');
    expect(shell).toBeDefined();
    expect(body).toBeDefined();
    expect(shell!.input.delta?.reads).toBeUndefined();
    expect(body!.input.delta?.reads).toEqual([pin('a', 0, 4), pin('a', 4, 10)]);
  });

  it('retains distinct digests and ranges in one turn, snapshots callback evidence, preserves legacy dedup', async () => {
    const { createSkillTurnBuffer } = await import('../../../../src/main/features/expert_signals/turn_hooks');
    const api = await import('../../../../src/main/features/expert_signals');
    const emitted: unknown[] = [];
    vi.spyOn(api, 'emitSignal').mockImplementation((owner, input) => { emitted.push({ owner, ...input }); });
    const buffer = createSkillTurnBuffer();
    const first = pin('a', 0, 4);
    buffer.recordInvoked('skill-a', 'A.custom', 'read_file', first);
    first.range.charEnd = 10;
    buffer.recordInvoked('skill-a', 'A.custom', 'read_file', pin('a', 4, 10));
    buffer.recordInvoked('skill-a', 'A.custom', 'read_file', pin('b'));
    buffer.recordInvoked('skill-a', 'A.custom', 'read_file', pin('b'));
    buffer.recordInvoked('legacy', 'B', 'read_file');
    buffer.recordInvoked('legacy', 'B', 'read_file');
    buffer.drainAndEmit({ uid, cid: 'cid-a', aid: 'actor-a', turn_id: 'final-message', msg_ids: ['final-message'] });
    expect(emitted).toHaveLength(2);
    expect(emitted[0]).toMatchObject({ owner: uid, turn_id: 'final-message', delta: { skill_id: 'skill-a', reads: [pin('a', 0, 4), pin('a', 4, 10), pin('b')] } });
    expect(emitted[1]).toMatchObject({ delta: { skill_id: 'legacy' } });
    expect((emitted[1] as any).delta.reads).toBeUndefined();
    buffer.drainAndEmit({ uid, cid: 'cid-a', aid: 'actor-a', turn_id: 'another-message', msg_ids: [] });
    expect(emitted).toHaveLength(2);
  });
});

describe('Task2C1 SPEC r1 invalid skill identity', () => {
  it.each([{ cid: '' }, { turn_id: '' }, { aid: '' }, { cid: '  ' }, { turn_id: '  ' }, { aid: '  ' }])(
    'marks unusable identity %j incomplete before applying IO filters', async badIdentity => {
      await seed(uid, [{ ...signal('skill-a'), ...badIdentity }]);
      const { querySignalsForUser } = await import('../../../../src/main/features/expert_signals');
      expect(await querySignalsForUser(uid, filter)).toMatchObject({ signals: [], coverage: { complete: false, invalidLines: 1 } });
    });

  it('keeps valid legacy invocation rows and commander null aid readable through array API', async () => {
    const users = await import('../../../../src/main/features/users'); users.activateUser(uid);
    await seed(uid, [signal('legacy'), { ...signal('commander'), aid: null }]);
    const api = await import('../../../../src/main/features/expert_signals');
    const owning = await api.querySignalsForUser(uid, filter);
    expect(owning.coverage).toMatchObject({ complete: true, invalidLines: 0 });
    expect((await api.querySignals(filter)).map(row => [row.id, row.aid, row.delta?.reads])).toEqual([
      ['legacy', 'actor-a', undefined], ['commander', null, undefined],
    ]);
  });
});

describe('Task2C1 SPEC r1 absent bucket versus dangling storage', () => {
  it('keeps genuinely missing buckets complete, with or without an existing signals directory', async () => {
    const { querySignalsForUser } = await import('../../../../src/main/features/expert_signals');
    const { userSignalsDir } = await import('../../../../src/main/paths');
    expect(await querySignalsForUser(uid, filter)).toMatchObject({ signals: [], coverage: { complete: true, unreadableFiles: 0 } });
    fs.mkdirSync(userSignalsDir(uid), { recursive: true });
    expect(await querySignalsForUser(uid, filter)).toMatchObject({ signals: [], coverage: { complete: true, unreadableFiles: 0 } });
  });

  it('marks a dangling daily-file link incomplete while preserving a surviving other-bucket positive', async () => {
    const file = await seed(uid, []);
    fs.rmSync(file); fs.symlinkSync(path.join(root, 'missing-daily-target'), file);
    const { signalsDailyFile } = await import('../../../../src/main/paths');
    const otherFile = signalsDailyFile(uid, new Date('2026-11-13T18:00:00.000Z'));
    fs.writeFileSync(otherFile, JSON.stringify({ ...signal('survivor'), ts: '2026-11-13T18:00:00.000Z' }) + '\n');
    const { querySignalsForUser } = await import('../../../../src/main/features/expert_signals');
    expect(await querySignalsForUser(uid, filter)).toMatchObject({ signals: [{ id: 'survivor' }], coverage: { complete: false, unreadableFiles: 1 } });
  });

  it('marks a dangling parent signals-directory link incomplete', async () => {
    const { userSignalsDir } = await import('../../../../src/main/paths');
    const dir = userSignalsDir(uid); fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.symlinkSync(path.join(root, 'missing-signals-target'), dir, 'dir');
    const { querySignalsForUser } = await import('../../../../src/main/features/expert_signals');
    const result = await querySignalsForUser(uid, filter);
    expect(result.coverage.complete).toBe(false);
    expect(result.coverage.unreadableFiles).toBeGreaterThan(0);
  });
});
