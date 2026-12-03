import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { AgentTool, ToolContext, ToolResult } from '#core-agent';

vi.mock('electron', () => ({ app: { isPackaged: false }, BrowserWindow: vi.fn(), dialog: {}, shell: {} }));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
const uid = 'skill-delivery-owner';
let root: string;
let previous: string | undefined;
let skillRoot: string;
let buildRunner: typeof import('../../../../src/main/model/core-agent/runner').buildRunner;
let resultDir: typeof import('../../../../src/main/model/core-agent/session-store').toolResultsDirForSession;
let session = 0;
const network = vi.fn(() => { throw new Error('No network permitted'); });
const digest = (body: string) => `sha256:${createHash('sha256').update(body).digest('hex')}`;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'task2c1-delivery-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.stubGlobal('fetch', network);
  const { activateUser } = await import('../../../../src/main/features/users');
  activateUser(uid);
  const auth = await import('../../../../src/main/features/auth');
  vi.spyOn(auth, 'pickChatEntryGroupForUser').mockResolvedValue([
    { entryId: 'fixture-entry', profileId: 'fixture-profile', provider: 'openai', model: 'gpt-4o', apiKey: 'synthetic-key' },
  ]);
  skillRoot = (await import('../../../../src/main/paths')).userSkillsDir(uid);
  ({ buildRunner } = await import('../../../../src/main/model/core-agent/runner'));
  resultDir = (await import('../../../../src/main/model/core-agent/session-store')).toolResultsDirForSession;
});
afterAll(() => {
  expect(network).not.toHaveBeenCalled();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const callback = vi.fn();
  const sessionId = `gworker-skill-delivery-${++session}`;
  const built = await buildRunner({ userId: uid, sessionId, systemPrompt: 'Read the supplied file.', skillList: [],
    ephemeralSession: true, toolAllowlist: ['read_file'], readOnlyExtraRoots: [skillRoot], onSkillInvoked: callback });
  // Exercise the actual final transformer installed by production buildRunner,
  // with its real cap, not a duplicated test transformer or provider/model call.
  const runner = built.runner as unknown as {
    tools: Map<string, AgentTool>;
    transformToolResult: (name: string, result: ToolResult, ctx: ToolContext) => ToolResult;
  };
  const ctx = { workingDir: root, state: {} } as ToolContext;
  const put = (id: string, body: string) => {
    const file = path.join(skillRoot, id, 'SKILL.md');
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); return file;
  };
  return { callback, ctx, put, dir: resultDir(uid, sessionId),
    read: (input: Record<string, unknown>) => runner.tools.get('read_file')!.execute(input, ctx),
    deliver: (result: ToolResult) => runner.transformToolResult('read_file', result, ctx) };
}

describe('Task2C1 QUALITY r1 final skill delivery', () => {
  it('defers the historical pin until the actual final transformer delivers inline bytes', async () => {
    const f = await fixture(); const body = '---\nname: example\n---\n完整 body'; const file = f.put('inline', body);
    const raw = await f.read({ path: file });
    expect(f.callback).not.toHaveBeenCalled();
    fs.writeFileSync(file, 'new current content must not replace the observed snapshot');
    expect(f.deliver(raw)).toBe(raw);
    expect(f.callback).toHaveBeenCalledExactlyOnceWith('inline', 'A.custom', 'read_file', {
      sourceHash: digest(body), range: { charStart: 0, charEnd: body.length }, totalChars: body.length,
    });
    f.deliver(raw); // Consumed observations cannot be replayed.
    expect(f.callback).toHaveBeenCalledTimes(1);
  });

  it.each(['per-result', 'round', 'persist-error'] as const)('%s preview never carries whole-body usage pins', async mode => {
    const f = await fixture(); const body = mode === 'round' ? 'small body' : 'x'.repeat(40_000);
    if (mode === 'round') f.ctx.state.toolResultInlineLedger = { initialTokens: 16_000, remainingTokens: 0 };
    if (mode === 'persist-error') { fs.mkdirSync(path.dirname(f.dir), { recursive: true }); fs.writeFileSync(f.dir, 'not a directory'); }
    const raw = await f.read({ path: f.put(mode, body) });
    const final = f.deliver(raw);
    expect(final).not.toBe(raw);
    expect(final.content.length).toBeLessThan(raw.content.length + (mode === 'round' ? 1000 : 0));
    if (mode === 'persist-error') expect(final.isError).toBe(true);
    else expect(final.persistedOutput).toBeDefined();
    expect(f.callback).toHaveBeenCalledExactlyOnceWith(mode, 'A.custom', 'read_file', undefined);
  });

  it('keeps same-digest contiguous ranges tied to their own results under reverse delivery', async () => {
    const f = await fixture(); const body = 'abcdefghij'; const file = f.put('ranges', body);
    const [first, second] = await Promise.all([f.read({ path: file, charEnd: 4 }), f.read({ path: file, charStart: 4 })]);
    f.deliver(second); f.deliver(first);
    expect(f.callback.mock.calls).toEqual([
      ['ranges', 'A.custom', 'read_file', { sourceHash: digest(body), range: { charStart: 4, charEnd: 10 }, totalChars: 10 }],
      ['ranges', 'A.custom', 'read_file', { sourceHash: digest(body), range: { charStart: 0, charEnd: 4 }, totalChars: 10 }],
    ]);
  });

  it('does not lend concurrent spilled reads the inline sibling pin', async () => {
    const f = await fixture(); const small = 'small';
    const [spilled, inline] = await Promise.all([
      f.read({ path: f.put('concurrent-large', 'z'.repeat(40_000)) }), f.read({ path: f.put('concurrent-small', small) }),
    ]);
    f.deliver(inline); f.deliver(spilled);
    expect(f.callback.mock.calls).toEqual([
      ['concurrent-small', 'A.custom', 'read_file', { sourceHash: digest(small), range: { charStart: 0, charEnd: 5 }, totalChars: 5 }],
      ['concurrent-large', 'A.custom', 'read_file', undefined],
    ]);
  });

  it('retains two actual versions of one skill before either result is delivered', async () => {
    const f = await fixture(); const first = 'first body'; const second = 'second body'; const file = f.put('versions', first);
    const oldResult = await f.read({ path: file }); fs.writeFileSync(file, second); const newResult = await f.read({ path: file });
    f.deliver(newResult); f.deliver(oldResult);
    expect(f.callback.mock.calls.map(call => call[3]?.sourceHash)).toEqual([digest(second), digest(first)]);
  });

  it('cannot consume another runner observation', async () => {
    const a = await fixture(); const b = await fixture(); const body = 'isolated';
    const raw = await a.read({ path: a.put('isolated', body) }); b.deliver(raw);
    expect(a.callback).not.toHaveBeenCalled(); expect(b.callback).not.toHaveBeenCalled();
    a.deliver(raw); expect(a.callback.mock.calls[0]?.[3]?.sourceHash).toBe(digest(body));
  });
});
