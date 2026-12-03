import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { createToolResultReader } from '../../../src/main/util/tool-result-reader';
import type { AgentTool, ToolContext, ToolResult } from '#core-agent';
import {
  capToolResult,
  trustHostToolResult,
  toolResultRefForPath,
  DEFAULT_INLINE_RESULT_TOKENS,
  DEFAULT_LOCAL_TOOL_RESULTS_MAX_BYTES,
  PERSIST_THRESHOLD,
  TOOL_RESULT_REF_HASH_HEX,
  TOOL_RESULT_INLINE_LEDGER_STATE_KEY,
  buildPersistedOutputMarker,
  esticogseedToolResultTokens,
  maybeSpillToolResult,
  persistToolResult,
  sweepToolResults,
  wrapToolWithCap,
} from '../../../src/main/util/tool-result-cap';

function stubTool(name: string, result: ToolResult): AgentTool {
  return {
    name,
    description: `stub ${name}`,
    inputSchema: { type: 'object', properties: {} },
    async execute() { return result; },
  };
}

const ctx: ToolContext = { state: {} };
const makeTmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-tool-cap-'));
const cleanup = (dir: string) => fs.rmSync(dir, { recursive: true, force: true });

describe('tool-result-cap configuration', () => {
  it('keeps governed current-source reads out of generic spills, including shared-ledger overflow', () => {
    const dir = makeTmpDir();
    try {
      for (const name of ['cognition_ontology_query']) {
        const oversized = capToolResult(name, { content: 'private'.repeat(2_000) }, { state: {} }, { maxInlineTokens: 100, toolResultsDir: dir });
        expect(oversized.isError).toBe(true); expect(JSON.parse(oversized.content)).toMatchObject({ contentDelivered: false, retrySameCursor: true });
        const ledger = capToolResult(name, { content: 'short private body' }, { state: { [TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: { initialTokens: 20, remainingTokens: 0 } } }, { maxInlineTokens: 100, toolResultsDir: dir });
        expect(ledger.content).toContain('E_SOURCE_READ_OUTPUT_BUDGET'); expect(ledger.persistedOutput).toBeUndefined();
      }
      expect(fs.readdirSync(dir)).toEqual([]);
    } finally { cleanup(dir); }
  });
  it('honors governedReserveTokens so bulky ordinary reads spill instead of starving cognition_ontology_query', () => {
    const dir = makeTmpDir();
    try {
      const ctx = {
        state: {
          [TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: {
            initialTokens: 1_000,
            remainingTokens: 1_000,
            governedReserveTokens: 300,
          },
        },
      };
      // Ordinary read_file taking 800 tokens exceeds non-governed allowance (700)
      // so it spills cleanly to disk, preserving the 300-token governed reserve.
      const bulkyRead = capToolResult('read_file', { content: 'a'.repeat(3_200) }, ctx, { maxInlineTokens: 1_000, toolResultsDir: dir });
      expect(bulkyRead.persistedOutput).toBeDefined();
      expect(ctx.state[TOOL_RESULT_INLINE_LEDGER_STATE_KEY].remainingTokens).toBe(1_000);
      // Governed query fits inside the preserved budget and delivers inline.
      const ontology = capToolResult('cognition_ontology_query', { content: 'a'.repeat(800) }, ctx, { maxInlineTokens: 1_000, toolResultsDir: dir });
      expect(ontology.isError).toBeUndefined();
      expect(ontology.content).toBe('a'.repeat(800));
      expect(ctx.state[TOOL_RESULT_INLINE_LEDGER_STATE_KEY].remainingTokens).toBe(800);
      expect(ctx.state[TOOL_RESULT_INLINE_LEDGER_STATE_KEY].governedReserveTokens).toBe(100);
    } finally { cleanup(dir); }
  });
  it('uses one 8K token-aware inline budget', () => {
    expect(DEFAULT_INLINE_RESULT_TOKENS).toBe(8_000);
    expect(PERSIST_THRESHOLD).toBe(32_000);
    expect(TOOL_RESULT_REF_HASH_HEX).toBe(64);
    expect(DEFAULT_LOCAL_TOOL_RESULTS_MAX_BYTES).toBe(1024 ** 3);
  });

  it('counts CJK more aggressively than ASCII', () => {
    expect(esticogseedToolResultTokens('汉'.repeat(1_000))).toBe(1_500);
    expect(esticogseedToolResultTokens('a'.repeat(1_000))).toBe(250);
  });
});

describe('wrapToolWithCap', () => {
  let dir: string;
  beforeEach(() => { dir = makeTmpDir(); });
  afterEach(() => cleanup(dir));

  it.each(['per-result', 'round', 'failure'] as const)('marks %s previews as incomplete delivery despite producer whole-file headers', mode => {
    const content = '<file covered="0-10000" eof="true" complete="true">\n' + 'x'.repeat(10_000) + '\n</file>';
    const original: ToolResult = { content, fileRead: {
      sourceId: '/source', sourceHash: `sha256:${'a'.repeat(64)}`, totalChars: 10000, charStart: 0, charEnd: 10000,
    } };
    const toolResultsDir = mode === 'failure' ? path.join(dir, 'blocked') : dir;
    if (mode === 'failure') fs.writeFileSync(toolResultsDir, 'not a directory');
    const state = mode === 'round' ? { [TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: { initialTokens: 1, remainingTokens: 0 } } : {};
    const capped = capToolResult('read_file', original, { state }, { maxInlineTokens: mode === 'round' ? 8000 : 1000, toolResultsDir });
    expect(capped.fileRead).toBeUndefined();
    expect(capped.content).toContain('Preview only: embedded ranges, EOF and completeness describe the producer output, not delivered coverage.');
    if (mode !== 'failure') {
      expect(capped.content).toContain('delivery="preview" complete="false"');
      expect(fs.readFileSync(capped.persistedOutput!.path, 'utf8')).toBe(content);
    }
    expect(original.fileRead).toBeDefined();
  });

  it('passes through a result within budget', async () => {
    const tool = wrapToolWithCap(stubTool('bash', { content: 'short output' }), {
      maxInlineTokens: 100,
      toolResultsDir: dir,
    });
    expect((await tool.execute({}, ctx)).content).toBe('short output');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('persists every over-budget result instead of using a truncation tier', async () => {
    const original = 'x'.repeat(10_000);
    const tool = wrapToolWithCap(stubTool('web_fetch', { content: original }), {
      maxInlineTokens: 1_000,
      toolResultsDir: dir,
    });
    const result = await tool.execute({}, ctx);
    expect(result.content).toMatch(/^<persisted-output ref="web_fetch\.[0-9a-f]{64}"/);
    expect(result.content).toContain('tool_result_search');
    expect(result.content).toContain('tool_result_read_chunk');
    expect(result.content).not.toContain('Use read_file(path)');
    expect(result.content).not.toContain(' path="');
    expect(result.persistedOutput).toMatchObject({
      size: original.length,
      ref: expect.stringMatching(/^web_fetch\.[0-9a-f]{64}$/),
    });
    const files = fs.readdirSync(dir);
    expect(files).toEqual([expect.stringMatching(/^web_fetch\.[0-9a-f]{64}\.txt$/)]);
    expect(fs.readFileSync(path.join(dir, files[0]), 'utf8')).toBe(original);
  });

  it('marks persistence failure as an error without leaking the backing path', async () => {
    const blockedDir = path.join(dir, 'not-a-directory');
    fs.writeFileSync(blockedDir, 'block mkdir');
    const result = capToolResult('bash', { content: 'x'.repeat(10_000) }, ctx, {
      maxInlineTokens: 1_000,
      toolResultsDir: blockedDir,
    });

    expect(result.isError).toBe(true);
    expect(result.persistedOutput).toBeUndefined();
    expect(result.content).toContain('oversized output persistence failed');
    expect(result.content).toContain('full output was not preserved');
    expect(result.content).not.toContain(blockedDir);
  });

  it('uses the token estimate for CJK spill decisions', async () => {
    const original = '界'.repeat(800);
    const tool = wrapToolWithCap(stubTool('read_file', { content: original }), {
      maxInlineTokens: 1_000,
      toolResultsDir: dir,
    });
    expect((await tool.execute({}, ctx)).content).toContain('<persisted-output');
  });

  it('persists oversized error output and preserves the error flag', async () => {
    const original = 'error\n'.repeat(2_000);
    const tool = wrapToolWithCap(stubTool('bash', { content: original, isError: true }), {
      maxInlineTokens: 200,
      toolResultsDir: dir,
    });
    const result = await tool.execute({}, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('status="error"');
    expect(fs.readdirSync(dir)).toHaveLength(1);
  });

  it('preserves images and execution mode', async () => {
    const image = { data: 'Zm9v', mediaType: 'image/jpeg' };
    const base = stubTool('web_fetch', { content: 'x'.repeat(5_000), images: [image] });
    base.executionMode = 'parallel';
    const tool = wrapToolWithCap(base, { maxInlineTokens: 100, toolResultsDir: dir });
    expect(tool.executionMode).toBe('parallel');
    expect((await tool.execute({}, ctx)).images).toEqual([image]);
  });

  it('adopts a streamed temp file without reloading its full content into the result', () => {
    const original = 'streamed\n'.repeat(10_000);
    const source = path.join(dir, '.bash.test.spool');
    fs.writeFileSync(source, original, { mode: 0o600 });

    const result = capToolResult('bash', {
      content: 'streamed preview',
      streamedOutput: { path: source, size: Buffer.byteLength(original) },
    }, ctx, { maxInlineTokens: 8_000, toolResultsDir: dir });

    expect(result.streamedOutput).toBeUndefined();
    expect(result.persistedOutput?.ref).toMatch(/^bash\.[0-9a-f]{64}$/);
    expect(result.content).toContain('source_truncated="false"');
    expect(result.content).not.toContain(source);
    expect(fs.existsSync(source)).toBe(false);
    expect(fs.readFileSync(result.persistedOutput!.path, 'utf8')).toBe(original);
  });

  it('preserves an explicit incomplete-source warning after adopting a hard-capped stream', () => {
    const source = path.join(dir, '.bash.capped.spool');
    fs.writeFileSync(source, 'prefix only', { mode: 0o600 });

    const result = capToolResult('bash', {
      content: 'prefix preview',
      isError: true,
      streamedOutput: { path: source, size: 11, sourceTruncated: true },
    }, ctx, { maxInlineTokens: 8_000, toolResultsDir: dir });

    expect(result.isError).toBe(true);
    expect(result.content).toContain('source_truncated="true"');
    expect(result.content).toContain('stored file is an incomplete prefix');
    expect(fs.readFileSync(result.persistedOutput!.path, 'utf8')).toBe('prefix only');
  });

  it('refuses to adopt a streamed path outside the active Result Store', () => {
    const outsideDir = makeTmpDir();
    const source = path.join(outsideDir, '.outside.spool');
    fs.writeFileSync(source, 'outside');
    try {
      const result = capToolResult('bash', {
        content: 'safe preview',
        streamedOutput: { path: source, size: 7 },
      }, ctx, { maxInlineTokens: 8_000, toolResultsDir: dir });

      expect(result.isError).toBe(true);
      expect(result.streamedOutput).toBeUndefined();
      expect(result.persistedOutput).toBeUndefined();
      expect(result.content).toContain('streamed output adoption failed');
      expect(result.content).not.toContain(source);
      expect(fs.readFileSync(source, 'utf8')).toBe('outside');
    } finally {
      cleanup(outsideDir);
    }
  });

  it('returns the original tool for an infinite budget', () => {
    const base = stubTool('custom', { content: 'x' });
    expect(wrapToolWithCap(base, { maxInlineTokens: Infinity, toolResultsDir: dir })).toBe(base);
  });

  it('shares a 16K-style inline ledger across results in one model step', () => {
    const ledgerCtx: ToolContext = {
      state: {
        [TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: {
          initialTokens: 16_000,
          remainingTokens: 16_000,
        },
      },
    };
    const opts = { maxInlineTokens: 8_000, toolResultsDir: dir };
    const first = capToolResult('first', { content: 'a'.repeat(24_000) }, ledgerCtx, opts);
    const second = capToolResult('second', { content: 'b'.repeat(24_000) }, ledgerCtx, opts);
    const third = capToolResult('third', { content: 'c'.repeat(20_000) }, ledgerCtx, opts);

    expect(first.persistedOutput).toBeUndefined();
    expect(second.persistedOutput).toBeUndefined();
    expect(third.persistedOutput?.ref).toMatch(/^third\.[0-9a-f]{64}$/);
    expect(third.content).toContain('<persisted-output');
    expect(
      (ledgerCtx.state[TOOL_RESULT_INLINE_LEDGER_STATE_KEY] as { remainingTokens: number })
        .remainingTokens,
    ).toBe(4_000);
    expect(fs.readFileSync(third.persistedOutput!.path, 'utf8')).toBe('c'.repeat(20_000));
  });

  it('does not spend the round ledger on a result already above the 8K limit', () => {
    const ledgerCtx: ToolContext = {
      state: {
        [TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: {
          initialTokens: 16_000,
          remainingTokens: 16_000,
        },
      },
    };
    const result = capToolResult(
      'large',
      { content: 'x'.repeat(40_000) },
      ledgerCtx,
      { maxInlineTokens: 8_000, toolResultsDir: dir },
    );
    expect(result.persistedOutput).toBeTruthy();
    expect(
      (ledgerCtx.state[TOOL_RESULT_INLINE_LEDGER_STATE_KEY] as { remainingTokens: number })
        .remainingTokens,
    ).toBe(16_000);
  });

  it('keeps concurrently completed results within the shared round budget', async () => {
    const ledgerCtx: ToolContext = {
      state: {
        [TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: {
          initialTokens: 16_000,
          remainingTokens: 16_000,
        },
      },
    };
    const delayed = (name: string, char: string, delayMs: number): AgentTool => ({
      name,
      description: name,
      inputSchema: { type: 'object', properties: {} },
      executionMode: 'parallel',
      async execute() {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return { content: char.repeat(28_000) }; // 7K estimated tokens
      },
    });
    const tools = [
      delayed('parallel_a', 'a', 3),
      delayed('parallel_b', 'b', 1),
      delayed('parallel_c', 'c', 2),
    ].map((tool) => wrapToolWithCap(tool, {
      maxInlineTokens: 8_000,
      toolResultsDir: dir,
    }));

    const results = await Promise.all(tools.map((tool) => tool.execute({}, ledgerCtx)));
    expect(results.filter((result) => result.persistedOutput)).toHaveLength(1);
    expect(results.filter((result) => !result.persistedOutput)).toHaveLength(2);
    expect(
      (ledgerCtx.state[TOOL_RESULT_INLINE_LEDGER_STATE_KEY] as { remainingTokens: number })
        .remainingTokens,
    ).toBe(2_000);
  });
});

describe('persisted result helpers', () => {
  let dir: string;
  beforeEach(() => { dir = makeTmpDir(); });
  afterEach(() => cleanup(dir));

  it('uses a content-addressed name and deduplicates identical output', () => {
    const first = persistToolResult(dir, 'bash', 'same content');
    const second = persistToolResult(dir, 'bash', 'same content');
    expect(second).toBe(first);
    expect(path.basename(first)).toMatch(/^bash\.[0-9a-f]{64}\.txt$/);
    expect(fs.readdirSync(dir)).toHaveLength(1);
  });

  it('keeps distinct content separate and creates nested directories lazily', () => {
    const nested = path.join(dir, 'deep', 'results');
    const first = persistToolResult(nested, 'bash', 'A');
    const second = persistToolResult(nested, 'bash', 'B');
    expect(first).not.toBe(second);
    expect(fs.readFileSync(first, 'utf8')).toBe('A');
    expect(fs.readFileSync(second, 'utf8')).toBe('B');
  });

  it('builds a bounded preview with a stable ref', () => {
    const marker = buildPersistedOutputMarker(
      '/tmp/web_fetch.0123456789abcdef.txt',
      'web_fetch',
      `head-${'x'.repeat(20_000)}-tail`,
    );
    expect(marker).toContain('ref="web_fetch.0123456789abcdef"');
    expect(marker).toContain('chars omitted; full result is stored');
    expect(esticogseedToolResultTokens(marker)).toBeLessThan(1_000);
  });
});

describe('maybeSpillToolResult', () => {
  let dir: string;
  beforeEach(() => { dir = makeTmpDir(); });
  afterEach(() => cleanup(dir));

  it('passes through output within the budget', () => {
    const result = maybeSpillToolResult({
      toolResultsDir: dir,
      toolName: 'bash',
      callId: 'c1',
      output: 'small',
    });
    expect(result).toEqual({ output: 'small' });
  });

  it('spills output above the budget and returns its durable path', () => {
    const original = 'X'.repeat(PERSIST_THRESHOLD + 100);
    const result = maybeSpillToolResult({
      toolResultsDir: dir,
      toolName: 'bash',
      callId: 'c1',
      output: original,
    });
    expect(result.outputPath).toBeTruthy();
    expect(fs.readFileSync(result.outputPath!, 'utf8')).toBe(original);
    expect(result.output).toContain('<persisted-output');
  });
});

describe('sweepToolResults', () => {
  let dir: string;
  beforeEach(() => { dir = makeTmpDir(); });
  afterEach(() => cleanup(dir));

  it('removes stale entries and retains recent entries', () => {
    const old = path.join(dir, 'old.txt');
    const recent = path.join(dir, 'recent.txt');
    fs.writeFileSync(old, 'old');
    fs.writeFileSync(recent, 'recent');
    const tenDaysAgo = (Date.now() - 10 * 24 * 60 * 60 * 1_000) / 1_000;
    fs.utimesSync(old, tenDaysAgo, tenDaysAgo);
    const stats = sweepToolResults(dir, 7);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(recent)).toBe(true);
    expect(stats.removedStale).toBe(1);
  });

  it('does not throw for a missing directory', () => {
    expect(sweepToolResults(path.join(dir, 'missing'), 7)).toEqual({
      removedStale: 0,
      removedForQuota: 0,
      retainedBytes: 0,
    });
  });

  it('evicts the oldest recent session entries when the local quota is exceeded', () => {
    const now = Date.now() / 1_000;
    const makeEntry = (name: string, ageMinutes: number) => {
      const entry = path.join(dir, name);
      fs.mkdirSync(entry);
      fs.writeFileSync(path.join(entry, 'result.txt'), name.repeat(4)); // 12 bytes
      const time = now - ageMinutes * 60;
      fs.utimesSync(entry, time, time);
      return entry;
    };
    const oldest = makeEntry('old', 3);
    const middle = makeEntry('mid', 2);
    const newest = makeEntry('new', 1);

    const stats = sweepToolResults(dir, 7, 24);

    expect(fs.existsSync(oldest)).toBe(false);
    expect(fs.existsSync(middle)).toBe(true);
    expect(fs.existsSync(newest)).toBe(true);
    expect(stats).toMatchObject({ removedStale: 0, removedForQuota: 1, retainedBytes: 24 });
  });
});


describe('source integrity receipts', () => {
  let dir: string;
  beforeEach(() => { dir = makeTmpDir(); });
  afterEach(() => cleanup(dir));
  const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
  it('hashes stored UTF-8 bytes independently of the salted ref and preserves unknown execution/error', () => {
    const content = '完整😀 failure\n'.repeat(3000);
    const execution = { outcome: 'unknown', reasonCode: 'runtime_tool_timeout' } as const;
    const result = capToolResult('tool', { content, isError: true, execution }, ctx, { maxInlineTokens: 10, toolResultsDir: dir });
    expect(result.persistedOutput).toMatchObject({ sourceVersion: hash(content), sourceStatus: 'complete' });
    expect(result.persistedOutput!.ref).not.toContain(hash(content));
    expect(result.execution).toEqual(execution);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('source_status="complete"');
    expect(result.content).toContain('status="unknown"');
  });
  it.each([
    [{ sourceTruncated: true, sourceStatus: 'complete' }, 'incomplete'],
    [{}, 'unknown'],
    [{ sourceTruncated: false }, 'unknown'],
    [{ sourceStatus: 'complete' }, 'complete'],
  ] as const)('records stream proof conservatively: %j', (proof, status) => {
    const content = 'stream😀\n'.repeat(100);
    const source = path.join(dir, '.source.spool'); fs.writeFileSync(source, content);
    const result = capToolResult('stream', { content: 'preview', streamedOutput: { path: source, size: Buffer.byteLength(content), ...proof } }, ctx, { maxInlineTokens: 10, toolResultsDir: dir });
    expect(result.persistedOutput).toMatchObject({ sourceVersion: hash(content), sourceStatus: status });
    expect(result.content).toContain(`source_status="${status}"`);
    expect(result.content).toContain(`source_truncated="${status === 'incomplete'}"`);
  });
  it('reuses its trusted same-session receipt even under a smaller inline budget', () => {
    const opts = { maxInlineTokens: 10, toolResultsDir: dir };
    const first = capToolResult('tool', { content: 'source body '.repeat(1000), isError: true }, ctx, opts);
    const second = capToolResult('tool', first, ctx, { ...opts, maxInlineTokens: 1 });
    expect(second.persistedOutput).toEqual(first.persistedOutput);
    expect(fs.readdirSync(dir)).toHaveLength(1);
    expect(second.isError).toBe(true);
  });
  it('strips untrusted receipts, including a copied genuine receipt and external paths', () => {
    const genuine = capToolResult('tool', { content: 'real '.repeat(1000) }, ctx, { maxInlineTokens: 10, toolResultsDir: dir });
    for (const persistedOutput of [genuine.persistedOutput, { path: '/untrusted/outside', ref: 'fake', size: 1, sourceStatus: 'complete' }]) {
      const result = capToolResult('tool', { content: 'provider text', persistedOutput } as any, ctx, { maxInlineTokens: 100, toolResultsDir: dir });
      expect(result.persistedOutput).toBeUndefined();
    }
  });
  it('does not bless a changed stored source or reuse a receipt in another session', () => {
    const first = capToolResult('tool', { content: 'real '.repeat(1000) }, ctx, { maxInlineTokens: 10, toolResultsDir: dir });
    fs.writeFileSync(first.persistedOutput!.path, 'changed');
    const result = capToolResult('tool', first, ctx, { maxInlineTokens: 10000, toolResultsDir: dir });
    expect(result.persistedOutput).toBeUndefined();
    expect(result.isError).toBe(true); expect(result.content).toContain('E_RESULT_SOURCE_UNAVAILABLE');
    expect(fs.readdirSync(dir)).toHaveLength(1);
    const other = capToolResult('tool', first, ctx, { maxInlineTokens: 10000, toolResultsDir: path.join(dir, 'other-session') });
    expect(other.persistedOutput).toBeUndefined();
  });
  it('does not return a successful receipt when persistence fails', () => {
    const blocked = path.join(dir, 'file'); fs.writeFileSync(blocked, 'blocking directory');
    const result = capToolResult('tool', { content: 'body '.repeat(10000), execution: { outcome: 'unknown', reasonCode: 'runtime_tool_timeout' } }, ctx, { maxInlineTokens: 10, toolResultsDir: blocked });
    expect(result.persistedOutput).toBeUndefined(); expect(result.isError).toBe(true);
    expect(result.execution?.outcome).toBe('unknown'); expect(result.content).toContain('persistence failed');
  });
});


it.each([0, 10, 300, 999])('receipt reuse obeys inline budget %s and an exhausted round ledger', budget => {
  const dir = makeTmpDir();
  try {
    const original = capToolResult('tool', { content: 'source '.repeat(10000) }, ctx, { maxInlineTokens: 10, toolResultsDir: dir });
    const result = capToolResult('tool', original, ctx, { maxInlineTokens: budget, toolResultsDir: dir });
    expect(result.persistedOutput).toEqual(original.persistedOutput);
    expect(esticogseedToolResultTokens(result.content)).toBeLessThanOrEqual(budget);
    const ledger = { initialTokens: 1000, remainingTokens: 0 };
    const exhausted = capToolResult('tool', original, { state: { [TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: ledger } }, { maxInlineTokens: 1000, toolResultsDir: dir });
    expect(esticogseedToolResultTokens(exhausted.content)).toBe(0);
    expect(exhausted.persistedOutput).toEqual(original.persistedOutput);
    expect(fs.readdirSync(dir)).toHaveLength(1);
  } finally { cleanup(dir); }
});

it('fails a deleted trusted source without persisting the old marker under a new ref', () => {
  const dir = makeTmpDir();
  try {
    const result = capToolResult('tool', { content: 'body '.repeat(10000) }, ctx, { maxInlineTokens: 10, toolResultsDir: dir });
    fs.unlinkSync(result.persistedOutput!.path);
    const invalid = capToolResult('tool', result, ctx, { maxInlineTokens: 10, toolResultsDir: dir });
    expect(invalid.isError).toBe(true); expect(invalid.content).toContain('E_RESULT_SOURCE_UNAVAILABLE');
    expect(invalid.persistedOutput).toBeUndefined(); expect(fs.readdirSync(dir)).toHaveLength(0);
  } finally { cleanup(dir); }
});


it('charges reused previews to the remaining round allowance', () => {
  const dir = makeTmpDir();
  try {
    const original = capToolResult('tool', { content: 'body '.repeat(10000) }, ctx, { maxInlineTokens: 10, toolResultsDir: dir });
    const ledger = { initialTokens: 300, remainingTokens: 300 };
    const result = capToolResult('tool', original, { state: { [TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: ledger } }, { maxInlineTokens: 500, toolResultsDir: dir });
    expect(result.persistedOutput).toEqual(original.persistedOutput);
    expect(result.content).toContain(original.persistedOutput!.ref);
    expect(ledger.remainingTokens).toBe(300 - esticogseedToolResultTokens(result.content));
    expect(ledger.remainingTokens).toBeLessThan(300);
  } finally { cleanup(dir); }
});


it('keeps original source restrictions when a successful bounded reader reaches stored EOF', async () => {
  const dir = makeTmpDir();
  try {
    const body = 'incomplete error prefix'; const source = path.join(dir, '.source'); fs.writeFileSync(source, body);
    const original = capToolResult('tool', { content: body, isError: true,
      execution: { outcome: 'unknown', reasonCode: 'runtime_tool_timeout' },
      streamedOutput: { path: source, size: Buffer.byteLength(body), sourceTruncated: true } }, ctx, { maxInlineTokens: 10, toolResultsDir: dir });
    const receipt = original.persistedOutput!;
    // Fixture-only admission: A3 owns the real session authorization lifecycle.
    const reader = createToolResultReader({ toolResultsDir: dir,
      ledger: { epoch: 1, remainingTokens: 4000, readKeys: new Set() },
      authorize: ref => ref === receipt.ref ? { sourceVersion: receipt.sourceVersion,
        sourceStatus: receipt.sourceStatus!, sourceIsError: original.isError === true,
        sourceUnconfirmed: original.execution?.outcome === 'unknown' } : null });
    const result = await reader.readChunk({ ref: receipt.ref, cursor: 0 });
    expect(result.isError).toBeFalsy();
    expect(result.retrieval).toMatchObject({ nextCursor: 'done', sourceStatus: 'incomplete', sourceIsError: true, sourceUnconfirmed: true });
    expect(original.isError).toBe(true); expect(original.execution?.outcome).toBe('unknown');
  } finally { cleanup(dir); }
});


describe('governed cognition receipt gate', () => {
  let dir: string;
  beforeEach(() => { dir = makeTmpDir(); });
  afterEach(() => cleanup(dir));
  const ledgerContext = () => ({ state: { [TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: { initialTokens: 1000, remainingTokens: 1000 } } });
  function expectDeferred(result: ToolResult, context: ReturnType<typeof ledgerContext>) {
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content)).toMatchObject({ code: 'E_SOURCE_READ_OUTPUT_BUDGET', contentDelivered: false, retrySameCursor: true });
    expect(result.persistedOutput).toBeUndefined();
    expect(result.content).not.toContain('WITHDRAWN_PRIVATE_BODY');
    expect(context.state[TOOL_RESULT_INLINE_LEDGER_STATE_KEY].remainingTokens).toBe(1000);
  }
  function hostReceipt(ref: string): ToolResult {
    const file = path.join(dir, `${ref}.txt`);
    return trustHostToolResult({ content: 'WITHDRAWN_PRIVATE_BODY', persistedOutput: {
      path: file, ref, size: fs.readFileSync(file, 'utf8').length,
      sourceVersion: createHash('sha256').update(fs.readFileSync(file)).digest('hex'), sourceStatus: 'complete',
    } });
  }
  it('rejects an ordinary trusted receipt reused as a governed current tool before any budget claim', () => {
    const original = capToolResult('ordinary', { content: 'WITHDRAWN_PRIVATE_BODY'.repeat(1000) }, ctx, { maxInlineTokens: 10, toolResultsDir: dir });
    const files = fs.readdirSync(dir); const context = ledgerContext();
    expectDeferred(capToolResult('cognition_ontology_query', original, context, { maxInlineTokens: 1000, toolResultsDir: dir }), context);
    expect(fs.readdirSync(dir)).toEqual(files);
    expect(original.persistedOutput?.sourceStatus).toBe('complete');
  });
  it.each([16, 64])('rejects governed refs and chunk/search descendants with %s-hex source refs', length => {
    const governed = `cognition_ontology_query.${'a'.repeat(length)}`;
    fs.writeFileSync(path.join(dir, `${governed}.txt`), 'WITHDRAWN_PRIVATE_BODY');
    const chunk = toolResultRefForPath(persistToolResult(dir, 'tool_result_read_chunk', `<tool-result-chunk ref="${governed}">\nWITHDRAWN_PRIVATE_BODY\n</tool-result-chunk>`));
    const search = toolResultRefForPath(persistToolResult(dir, 'tool_result_search', `<tool-result-search ref="${chunk}">\nWITHDRAWN_PRIVATE_BODY\n</tool-result-search>`));
    const files = fs.readdirSync(dir);
    for (const ref of [governed, chunk, search]) {
      for (const name of ['ordinary', 'tool_result_read_chunk', 'tool_result_search']) {
        const context = ledgerContext();
        expectDeferred(capToolResult(name, hostReceipt(ref), context, { maxInlineTokens: 1000, toolResultsDir: dir }), context);
      }
    }
    expect(fs.readdirSync(dir)).toEqual(files);
  });
  it('preserves fresh small governed inline results and ordinary receipt descendants', () => {
    const context = ledgerContext(); const opts = { maxInlineTokens: 1000, toolResultsDir: dir };
    const fresh = { content: 'fresh current-source small body' };
    expect(capToolResult('cognition_ontology_query', fresh, context, opts)).toBe(fresh);
    expect(fs.readdirSync(dir)).toEqual([]);
    const parent = toolResultRefForPath(persistToolResult(dir, 'ordinary', 'ordinary source'));
    const child = toolResultRefForPath(persistToolResult(dir, 'tool_result_read_chunk', `<tool-result-chunk ref="${parent}">\nordinary source\n</tool-result-chunk>`));
    const original = hostReceipt(child);
    const reused = capToolResult('tool_result_read_chunk', original, context, opts);
    expect(reused.persistedOutput).toEqual(original.persistedOutput);
    expect(reused.isError).toBeFalsy();
    expect(fs.readdirSync(dir)).toHaveLength(2);
  });
});
