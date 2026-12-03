import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { runRuntimeFileTool, type RuntimeToolCallContext } from '../../../../../src/main/features/cogseed_runtime/kernel/tools/file-tools';
import { createRuntimeToolRunner } from '../../../../../src/main/features/cogseed_runtime/kernel/tools/runner';
import { createReadReuseCache } from '../../../../../src/main/features/cogseed_runtime/kernel/read-reuse';
import { DEFAULT_RUNTIME_TOOL_POLICY } from '../../../../../src/main/features/cogseed_runtime/kernel/config';
import * as fileIndexer from '../../../../../src/main/features/file_indexer';

// Observe the default runner's real cache without a production test-only API.
vi.mock('../../../../../src/main/features/cogseed_runtime/kernel/read-reuse', async (original) => {
  const actual = await original<typeof import('../../../../../src/main/features/cogseed_runtime/kernel/read-reuse')>();
  return { ...actual, createReadReuseCache: vi.fn(actual.createReadReuseCache) };
});

let root: string;
let target: string;
let ctx: RuntimeToolCallContext;
let cache: ReturnType<typeof createReadReuseCache>;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-reuse-')));
  target = path.join(root, 'a.txt');
  cache = createReadReuseCache();
  ctx = {
    userId: 'u', runtimeSessionId: 's', allowedRoots: [root], writableRoots: [root], workspaceRoot: root,
    pcDir: process.cwd(), toolPolicy: { ...DEFAULT_RUNTIME_TOOL_POLICY, fileRead: 'explicit_roots', fileWrite: 'explicit_writable_roots' },
    readReuse: cache,
    beforeAction: async () => undefined,
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(createReadReuseCache).mockClear();
  fs.rmSync(root, { recursive: true, force: true });
});

async function read(input: Record<string, unknown> = {}, context = ctx): Promise<string> {
  const result = await runRuntimeFileTool('read_file', { path: target, ...input }, context, {
    userId: context.userId, runtimeSessionId: context.runtimeSessionId,
  });
  expect(result.isError, result.content).not.toBe(true);
  return result.content;
}

it('reuses formatting from real readRange sourceHash while still reading every time', async () => {
  fs.writeFileSync(target, 'one\ntwo');
  const reads = vi.spyOn(fileIndexer, 'readRange');
  const first = await read();
  expect(first).toContain('1\tone\n2\ttwo');
  expect(await read()).toBe(first);
  expect(reads).toHaveBeenCalledTimes(2);
  expect(cache.stats()).toMatchObject({ hits: 1, misses: 1, entries: 1 });
});

it('observes same-size external rewrites and path replacement with mtime preserved', async () => {
  const timestamp = new Date('2026-01-01T00:00:00Z');
  fs.writeFileSync(target, 'one');
  fs.utimesSync(target, timestamp, timestamp);
  const baseline = fs.statSync(target);
  await read();
  await read();
  const hits = cache.stats().hits;
  fs.writeFileSync(target, 'two');
  fs.utimesSync(target, timestamp, timestamp);
  expect(fs.statSync(target).size).toBe(baseline.size);
  expect(fs.statSync(target).mtimeMs).toBe(baseline.mtimeMs);
  expect(await read()).toContain('1\ttwo');
  expect(cache.stats().hits).toBe(hits);

  const replacement = path.join(root, 'replacement.txt');
  fs.writeFileSync(replacement, 'new');
  fs.utimesSync(replacement, timestamp, timestamp);
  fs.renameSync(replacement, target);
  expect(fs.statSync(target).size).toBe(baseline.size);
  expect(fs.statSync(target).mtimeMs).toBe(baseline.mtimeMs);
  expect(await read()).toContain('1\tnew');
  expect(cache.stats().hits).toBe(hits);
});

it('verify bypasses lookup and cannot contaminate a later ordinary wrapper', async () => {
  fs.writeFileSync(target, 'one');
  await read();
  const before = cache.stats();
  const lookup = vi.spyOn(cache, 'lookup');
  expect(await read({ freshness: 'verify' })).toContain('freshness="verified"');
  expect(lookup).not.toHaveBeenCalled();
  expect(cache.stats()).toMatchObject({ hits: before.hits, misses: before.misses });
  const ordinary = await read();
  expect(ordinary).toContain('freshness="snapshot_allowed"');
  expect(ordinary).not.toContain('freshness="verified"');
  expect(cache.stats().hits).toBe(before.hits + 1);
});

it('returns the whole-file hash from the verified read snapshot', async () => {
  const hash = (body: string) => 'sha256:' + createHash('sha256').update(body).digest('hex');
  fs.writeFileSync(target, 'one\nunchanged');
  const verified = { freshness: 'verify', charStart: 4 };
  expect(await read(verified)).toContain('file_hash="' + hash('one\nunchanged') + '"');
  fs.writeFileSync(target, 'two\nunchanged');
  expect(await read(verified)).toContain('file_hash="' + hash('two\nunchanged') + '"');
  expect(await read()).not.toContain('file_hash=');
});

it('keys equivalent clamped ranges together and versions the entire observed source', async () => {
  fs.writeFileSync(target, 'aa\nbb\ncc');
  const first = await read({ charStart: 3.9, charEnd: 999 });
  expect(first).toContain('total_chars="8" covered="3-8" lines="2-3"');
  expect(first).toContain('2\tbb\n3\tcc');
  expect(await read({ charStart: 3, charEnd: 8 })).toBe(first);
  expect(cache.stats().hits).toBe(1);
  // The selected text stays identical but the full-source hash changes.
  fs.writeFileSync(target, 'zz\nbb\ncc');
  expect(await read({ charStart: 3, charEnd: 8 })).toBe(first);
  expect(cache.stats().hits).toBe(1);
  expect(cache.stats().misses).toBe(2);
});

it.each([
  { label: 'missing sourceHash', sourceHash: undefined, kind: 'text' as const },
  { label: 'invalid sourceHash', sourceHash: 'sha256:not-a-digest', kind: 'text' as const },
  { label: 'rich document even with a hash', sourceHash: `sha256:${'a'.repeat(64)}`, kind: 'pdf' as const },
])('does not lookup or store for $label', async ({ sourceHash, kind }) => {
  fs.writeFileSync(target, 'one');
  const actualRead = fileIndexer.readRange;
  const reads = vi.spyOn(fileIndexer, 'readRange').mockImplementation(async (...args) => {
    const slice = await actualRead(...args);
    return { ...slice, sourceHash, meta: { ...slice.meta, kind } };
  });
  const lookup = vi.spyOn(cache, 'lookup');
  const store = vi.spyOn(cache, 'store');
  expect(await read()).toContain('1\tone');
  expect(await read()).toContain('1\tone');
  expect(reads).toHaveBeenCalledTimes(2);
  expect(lookup).not.toHaveBeenCalled();
  expect(store).not.toHaveBeenCalled();
});

it('preserves rich-document stat-first errors without triggering extraction', async () => {
  const pdf = path.join(root, 'unextracted.pdf');
  fs.writeFileSync(pdf, 'not an extracted document');
  const result = await runRuntimeFileTool('read_file', { path: pdf }, ctx, { userId: 'u', runtimeSessionId: 's' });
  expect(result.isError).toBe(true);
  expect(result.content).toContain('call stat_file first:');
  expect(cache.stats()).toMatchObject({ hits: 0, misses: 0, entries: 0 });
});

it('checks tightened policy and roots before reading or looking up a warm entry', async () => {
  fs.writeFileSync(target, 'private');
  await read();
  const lookup = vi.spyOn(cache, 'lookup');
  const reads = vi.spyOn(fileIndexer, 'readRange');
  for (const deniedContext of [
    { ...ctx, toolPolicy: { ...ctx.toolPolicy, fileRead: 'none' as const } },
    { ...ctx, allowedRoots: [] },
  ]) {
    const result = await runRuntimeFileTool('read_file', { path: target }, deniedContext, { userId: 'u', runtimeSessionId: 's' });
    expect(result.isError).toBe(true);
    expect(result.content).not.toContain('private');
  }
  expect(lookup).not.toHaveBeenCalled();
  expect(reads).not.toHaveBeenCalled();
});

it('invalidates the path after a successful write even when bytes stay the same', async () => {
  fs.writeFileSync(target, 'one');
  await read();
  await read();
  const before = cache.stats();
  expect(before.entries).toBe(1);
  const written = await runRuntimeFileTool('write_file', { path: target, content: 'one' }, ctx, { userId: 'u', runtimeSessionId: 's' });
  expect(written.isError, written.content).not.toBe(true);
  expect(cache.stats().entries).toBe(0);
  expect(await read()).toContain('1\tone');
  expect(cache.stats().hits).toBe(before.hits);
  expect(cache.stats().misses).toBe(before.misses + 1);
});

it('isolates user and session scope even when a cache is shared accidentally', async () => {
  fs.writeFileSync(target, 'one');
  await read();
  await read({}, { ...ctx, userId: 'other-user' });
  await read({}, { ...ctx, runtimeSessionId: 'other-session' });
  expect(cache.stats()).toMatchObject({ hits: 0, misses: 3, entries: 3 });
  await read();
  expect(cache.stats().hits).toBe(1);
});

it('the default runner really hits its own cache and retains side-effect barriers', async () => {
  fs.writeFileSync(target, 'one');
  const options = { userId: 'u', runtimeSessionId: 's', allowedRoots: [root], toolPolicy: ctx.toolPolicy };
  const runner = createRuntimeToolRunner(options);
  const runnerCache = vi.mocked(createReadReuseCache).mock.results.at(-1)!.value;
  const first = await runner.run('read_file', { path: target });
  expect(first.isError, first.content).not.toBe(true);
  expect((await runner.run('read_file', { path: target })).content).toBe(first.content);
  expect(runnerCache.stats()).toMatchObject({ hits: 1, misses: 1, entries: 1 });
  for (const name of ['bash', 'run_skill', 'call_connector_tool']) {
    // Disabled tools still form barriers; do not dispatch real shell/skills/connectors.
    expect((await runner.run(name, {})).isError).toBe(true);
    expect(runnerCache.stats().entries).toBe(0);
    expect((await runner.run('read_file', { path: target })).isError).not.toBe(true);
  }
  const otherRunner = createRuntimeToolRunner(options);
  const otherCache = vi.mocked(createReadReuseCache).mock.results.at(-1)!.value;
  expect(otherCache).not.toBe(runnerCache);
  await otherRunner.run('read_file', { path: target });
  expect(otherCache.stats()).toMatchObject({ hits: 0, misses: 1, entries: 1 });
});
