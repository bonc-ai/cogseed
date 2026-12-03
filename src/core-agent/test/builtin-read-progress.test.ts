import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AgentRunner, READ_ONLY_STREAK_HARD } from '../src/agent/runner.js';
import { FileReadProgress } from '../src/agent/file-read-progress.js';
import { Session } from '../src/agent/session.js';
import type { AgentRunEvent } from '../src/agent/types.js';
import { createConfig } from '../src/config/loader.js';
import { ProviderRegistry } from '../src/providers/registry.js';
import type { CompletionParams, CompletionResult, LLMProvider } from '../src/providers/base.js';
import { readFileTool, writeFileTool } from '../src/tools/builtin.js';
import type { ToolResult } from '../src/tools/base.js';

// Real builtin tools and filesystem; only the provider is scripted/offline.
// No host reader, result capper, tools override, history-limit or guard change.
let root: string;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'builtin-read-progress-')));
  vi.stubEnv('CORE_AGENT_AUTH_DIR', path.join(root, 'auth'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

const hash = (body: string) => `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`;
const read = (input: Record<string, unknown>) => readFileTool.execute(input, { workingDir: root, state: {} });
const toolCall = (id: string, name: string, input: Record<string, unknown>): CompletionResult => ({
  model: 'offline', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  content: [{ type: 'tool_use', id, name, input }],
});

async function runBuiltin(next: (params: CompletionParams, round: number) => CompletionResult) {
  const requests: CompletionParams[] = [];
  const observed: Array<{ name: string; input: Record<string, unknown>; result: ToolResult }> = [];
  const complete = vi.fn(async (): Promise<CompletionResult> => {
    throw new Error('Auxiliary inference is forbidden in this offline regression');
  });
  const provider: LLMProvider = {
    id: 'offline', name: 'Offline builtin regression', complete, validateAuth: async () => true,
    async *stream(params) {
      const response = next(params, requests.length);
      requests.push(structuredClone(params));
      yield { type: 'message_start' };
      for (const block of response.content) {
        if (block.type === 'tool_use') {
          yield { type: 'tool_use_start', id: block.id, name: block.name };
          yield { type: 'tool_use_delta', id: block.id, input: JSON.stringify(block.input) };
          yield { type: 'tool_use_end', id: block.id };
        } else if (block.type === 'text') {
          yield { type: 'text_delta', text: block.text };
        }
      }
      yield { type: 'message_end', ...response };
    },
  };
  const providers = new ProviderRegistry();
  providers.registerFactory('offline', () => provider);
  const session = new Session();
  const runner = new AgentRunner({
    providers, session,
    config: createConfig({
      agent: { defaultProvider: 'offline', defaultModel: 'offline', maxRetries: 0, maxToolLoops: 40 },
      memory: { enabled: false }, evolution: { enabled: false },
    }),
    toolAllowlist: ['read_file', 'write_file'],
    afterToolExecute(tool, input, result) {
      expect(tool).toBe(tool.name === 'read_file' ? readFileTool : writeFileTool);
      observed.push({ name: tool.name, input: structuredClone(input), result: structuredClone(result) });
      return result; // Observation only: never supply or amend evidence.
    },
  });
  const events: AgentRunEvent[] = [];
  for await (const event of runner.runStream({ message: 'Read the requested files and write their computed summary.' })) {
    events.push(event);
  }
  const done = events.findLast(event => event.type === 'done');
  if (!done || done.type !== 'done') throw new Error('Missing done event');
  expect(complete).not.toHaveBeenCalled();
  return { result: done.result, events, observed, requests, session };
}

describe('standalone builtin read progress', () => {
  it.each([21, 26])('reads %i distinct real files then writes a summary computed from delivered bodies', async count => {
    const files = Array.from({ length: count }, (_, i) => path.join(root, `fresh-${i + 1}.txt`));
    const bodies = files.map((_, i) => `TOKEN:${i + 1}\n`);
    await Promise.all(files.map((file, i) => fs.writeFile(file, bodies[i], 'utf8')));
    const output = path.join(root, 'summary.json');
    const h = await runBuiltin((params, round) => {
      if (round < count) return toolCall(`read-${round}`, 'read_file', { path: files[round] });
      if (round === count) {
        // The write input is derived only from tool bodies delivered to this
        // provider request, never from fixtures, observer metadata or disk.
        const values = params.messages.flatMap(message => message.content.flatMap(block => {
          if (block.type !== 'tool_result' || block.isError) return [];
          const match = /^TOKEN:(\d+)\n$/.exec(block.content);
          return match ? [Number(match[1])] : [];
        }));
        return toolCall('write-summary', 'write_file', { path: output,
          content: JSON.stringify({ rows: values.length, total: values.reduce((a, b) => a + b, 0), values }) });
      }
      return { model: 'offline', stopReason: 'end_turn', usage: {}, content: [{ type: 'text', text: 'Summary written.' }] };
    });
    expect(h.result.meta.terminationReason).toBeUndefined();
    expect(h.result.meta.error).toBeUndefined();
    expect(h.observed.filter(item => item.name === 'read_file').map(item => item.result.content)).toEqual(bodies);
    expect(h.observed.map(item => item.name)).toEqual([...files.map(() => 'read_file'), 'write_file']);
    expect(JSON.parse(await fs.readFile(output, 'utf8'))).toEqual({
      rows: count, total: count * (count + 1) / 2, values: Array.from({ length: count }, (_, i) => i + 1),
    });
    expect(h.events.some(event => event.type === 'tool_end' && event.errorCode === 'E_READ_ONLY_STREAK_LIMIT')).toBe(false);
    expect(h.requests).toHaveLength(count + 2);
    expect(h.session.getMessages().flatMap(message => message.content.filter(block => block.type === 'tool_result')))
      .toHaveLength(count + 1);
  });

  it.each([undefined, 1])('still stops repeated same-file reads without new coverage (maxLines=%s)', async maxLines => {
    const file = path.join(root, 'repeat.txt');
    await fs.writeFile(file, 'visible prefix\nhidden tail\n');
    const h = await runBuiltin((_params, round) => toolCall(`repeat-${round}`, 'read_file', {
      // Distinct input strings avoid the identical-call breaker while all
      // reads resolve to the same canonical file and already-covered range.
      path: `${root}/${'./'.repeat(round + 1)}repeat.txt`,
      ...(maxLines === undefined ? {} : { maxLines }),
    }));
    expect(h.result.meta.terminationReason).toBe('read_only_limit');
    // First delivered range buys progress; the next 19 replays do not. The
    // following read is rejected before dispatch by the unchanged hard guard.
    expect(h.observed).toHaveLength(READ_ONLY_STREAK_HARD);
    expect(h.events).toContainEqual(expect.objectContaining({
      type: 'tool_end', id: `repeat-${READ_ONLY_STREAK_HARD}`, errorCode: 'E_READ_ONLY_STREAK_LIMIT',
    }));
    expect(h.observed.every(item => item.name === 'read_file' && !item.result.isError)).toBe(true);
  });

  it.each([
    { body: '中文😀\r\n尾行\r\n', maxLines: undefined, delivered: '中文😀\r\n尾行\r\n', end: 10 },
    { body: '中文😀\r\n尾行\r\n', maxLines: 1, delivered: '中文😀\r\n... (2 more lines)', end: 5 },
    { body: 'first\nsecond\nthird', maxLines: 2, delivered: 'first\nsecond\n... (1 more lines)', end: 12 },
    { body: 'first\n', maxLines: 1, delivered: 'first\n... (1 more lines)', end: 5 },
    { body: '\nsecret', maxLines: 1, delivered: '\n... (1 more lines)', end: 0 },
    { body: '', maxLines: undefined, delivered: '', end: 0 },
    { body: 'a\nb', maxLines: 0, delivered: 'a\nb', end: 3 },
    { body: 'a\nb', maxLines: -1, delivered: 'a\nb', end: 3 },
    { body: 'a\nb', maxLines: 2, delivered: 'a\nb', end: 3 },
    { body: 'literal\n... (3 more lines)', maxLines: undefined, delivered: 'literal\n... (3 more lines)', end: 26 },
  ])('reports only delivered UTF-16 coverage for %j', async ({ body, maxLines, delivered, end }) => {
    const file = path.join(root, 'boundary.txt');
    await fs.writeFile(file, body, 'utf8');
    const result = await read({ path: file, ...(maxLines === undefined ? {} : { maxLines }) });
    expect(result.isError).not.toBe(true);
    expect(result.content).toBe(delivered);
    expect(result.fileRead).toEqual({
      sourceId: await fs.realpath(file), sourceHash: hash(body), totalChars: body.length, charStart: 0, charEnd: end,
    });
    const progress = new FileReadProgress();
    expect(progress.observe(result)).toBe(end > 0);
    expect(progress.observe(result)).toBe(false);
    if (end < body.length) expect(result.fileRead!.charEnd).toBeLessThan(result.fileRead!.totalChars);
  });

  it('credits only prefix extensions, and retains full-snapshot hashes when a hidden tail changes', async () => {
    const file = path.join(root, 'prefix.txt');
    const body = 'first\nsecond\nthird';
    await fs.writeFile(file, body);
    const progress = new FileReadProgress();
    const first = await read({ path: file, maxLines: 1 });
    expect(first.fileRead?.sourceHash).toBe(hash(body));
    expect(progress.observe(first)).toBe(true);
    expect(progress.observe(await read({ path: file, maxLines: 1 }))).toBe(false);
    expect(progress.observe(await read({ path: file, maxLines: 2 }))).toBe(true);
    expect(progress.observe(await read({ path: file, maxLines: 1 }))).toBe(false);
    expect(progress.observe(await read({ path: file }))).toBe(true);
    expect(progress.observe(await read({ path: file }))).toBe(false);
    const changed = 'first\nsecond\nother';
    await fs.writeFile(file, changed);
    const revised = await read({ path: file, maxLines: 1 });
    expect(revised.content).toBe(first.content);
    expect(revised.fileRead?.sourceHash).toBe(hash(changed));
    expect(revised.fileRead?.sourceHash).not.toBe(first.fileRead?.sourceHash);
    await fs.writeFile(file, body);
    expect(progress.observe(await read({ path: file }))).toBe(false);
  });

  it('canonicalizes directory aliases so replay through a symlink earns no new progress', async () => {
    const sourceDir = path.join(root, 'source');
    const aliasDir = path.join(root, 'alias');
    await fs.mkdir(sourceDir);
    await fs.writeFile(path.join(sourceDir, 'body.txt'), 'same snapshot');
    await fs.symlink(sourceDir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir');
    const direct = await read({ path: 'source/body.txt' });
    const alias = await read({ path: 'alias/body.txt' });
    expect(direct.fileRead?.sourceId).toBe(await fs.realpath(path.join(sourceDir, 'body.txt')));
    expect(alias.fileRead).toEqual(direct.fileRead);
    const progress = new FileReadProgress();
    expect(progress.observe(direct)).toBe(true);
    expect(progress.observe(alias)).toBe(false);
  });

  it('hashes the same read snapshot that supplies the delivered body when disk changes after read', async () => {
    const file = path.join(root, 'changing.txt');
    const before = 'before😀\nsecret';
    const after = 'replacement on disk';
    await fs.writeFile(file, before);
    const originalRead = fs.readFile.bind(fs);
    // Mutate only after the real read completes. A second content read for the
    // hash would describe a different snapshot than the actual delivered body.
    const spy = vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      const snapshot = await originalRead(...args);
      await fs.writeFile(file, after);
      return snapshot;
    });
    const result = await read({ path: file, maxLines: 1 });
    expect(result.content).toBe('before😀\n... (1 more lines)');
    expect(result.fileRead).toEqual({
      sourceId: await fs.realpath(file), sourceHash: hash(before), totalChars: before.length, charStart: 0, charEnd: 8,
    });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    expect(await fs.readFile(file, 'utf8')).toBe(after);
  });

  it('does not attach coverage to a failed read', async () => {
    const result = await read({ path: 'missing.txt' });
    expect(result.isError).toBe(true);
    expect(result.fileRead).toBeUndefined();
    expect(new FileReadProgress().observe(result)).toBe(false);
  });
});
