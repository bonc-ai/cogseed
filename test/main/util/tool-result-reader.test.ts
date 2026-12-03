import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { persistToolResult, toolResultRefForPath, esticogseedToolResultTokens as tokens } from '../../../src/main/util/tool-result-cap';
import {
  createToolResultReader, resolveToolResultRef,
  type ResultReadAuthority, type ResultReadLedger, type ResultReadResponse, type ToolResultReader,
} from '../../../src/main/util/tool-result-reader';
import { createToolResultTools } from '../../../src/main/model/core-agent/tool-result-tools';
import type { ToolContext } from '#core-agent';

function payload(result: ResultReadResponse): string {
  expect(result.isError).toBeFalsy();
  const match = /^<tool-result-chunk[^>]*>\n([\s\S]*)\n<\/tool-result-chunk>$/.exec(result.content);
  expect(match).not.toBeNull();
  return match![1];
}
const unknown: ResultReadAuthority = { sourceStatus: 'unknown', sourceIsError: false, sourceUnconfirmed: false };

describe('shared bounded tool-result reader', () => {
  let dir: string;
  let ref: string;
  let shortRef: string;
  let ledger: ResultReadLedger;
  let reader: ToolResultReader;
  let deniedReader: ToolResultReader;
  let incompleteReader: ToolResultReader;
  let admitted: Map<string, ResultReadAuthority>;
  let body: string;
  const save = (text: string, tool = 'bash') => toolResultRefForPath(persistToolResult(dir, tool, text));
  const admit = (text: string, authority = unknown, tool = 'bash') => {
    const saved = save(text, tool);
    admitted.set(saved, authority);
    return saved;
  };
  const makeReader = () => createToolResultReader({ toolResultsDir: dir, ledger, authorize: (key) => admitted.get(key) ?? null });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-result-reader-'));
    admitted = new Map();
    body = `PRIVATE_BODY\nneedle observation\n${'a'.repeat(16_000)}\nomega`;
    ref = admit(body);
    shortRef = admit('short result', { sourceStatus: 'incomplete', sourceIsError: true, sourceUnconfirmed: true });
    ledger = { epoch: 7, remainingTokens: 4_000, readKeys: new Set() };
    reader = makeReader();
    incompleteReader = makeReader();
    deniedReader = createToolResultReader({ toolResultsDir: dir, ledger, authorize: () => null });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not return content for a ref outside the admitted set', async () => {
    const open = vi.spyOn(fs.promises, 'open');
    const result = await deniedReader.readChunk({ ref, cursor: 0 });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_RESULT_REF_SCOPE');
    expect(result.content).not.toContain('PRIVATE_BODY');
    expect(open).not.toHaveBeenCalled();
    fs.rmSync(dir, { recursive: true });
    expect((await deniedReader.search({ ref, query: 'PRIVATE' })).content).toContain('E_RESULT_REF_SCOPE');
    expect(ledger.remainingTokens).toBe(4_000);
    expect(ledger.readKeys.size).toBe(0);
  });

  it.each(['denied', 'exception', 'abort'] as const)('keeps ledger unchanged until async final authorization succeeds after %s', async mode => {
    const controller = new AbortController();
    const keys = ledger.readKeys;
    let rejectFinal = true;
    const guarded = createToolResultReader({ toolResultsDir: dir, ledger,
      authorize: key => admitted.get(key) ?? null,
      beforeCommit: async () => {
        // The actual source was scanned, but settlement must still be pending.
        expect(ledger.readKeys.size).toBe(0);
        expect(ledger.remainingTokens).toBe(4000);
        await Promise.resolve();
        if (!rejectFinal) return true;
        if (mode === 'exception') throw new Error('fixture final authorization failure');
        if (mode === 'abort') controller.abort();
        return false;
      },
    });
    const failed = await guarded.readChunk({ ref, cursor: 0, maxTokens: 2000 }, controller.signal);
    expect(failed.isError).toBe(true);
    expect(failed.retrieval).toBeUndefined();
    expect(failed.content).not.toContain('PRIVATE_BODY');
    expect(ledger.readKeys).toBe(keys);
    expect(ledger.readKeys.size).toBe(0);
    expect(ledger.remainingTokens).toBe(4000);
    rejectFinal = false;
    expect((await guarded.readChunk({ ref, cursor: 0, maxTokens: 2000 })).retrieval).toBeDefined();
    expect(ledger.readKeys.size).toBe(1);
    expect(ledger.remainingTokens).toBe(2000);
  });
  it('marks EOF as stored-file coverage, not source completeness', async () => {
    const result = await incompleteReader.readChunk({ ref: shortRef, cursor: 0 });
    expect(payload(result)).toBe('short result');
    expect(result.retrieval).toMatchObject({
      ref: shortRef, sourceVersion: createHash('sha256').update('short result').digest('hex'),
      epoch: 7, kind: 'chunk', nextCursor: 'done', covered: { start: 0, end: 12 },
      sourceStatus: 'incomplete', sourceIsError: true, sourceUnconfirmed: true,
    });
    expect(result.retrieval!.readKey).toContain(result.retrieval!.sourceVersion);
    expect(ledger.readKeys.has(result.retrieval!.readKey)).toBe(true);
    expect(ledger.remainingTokens).toBe(4_000 - tokens(result.content));
  });

  it('does not spend the ledger twice for a duplicate request', async () => {
    await reader.readChunk({ ref, cursor: 0, maxTokens: 256 });
    const remaining = ledger.remainingTokens;
    const again = await reader.readChunk({ ref, cursor: 0, maxTokens: 256 });
    expect(again.content).toContain('E_RESULT_CHUNK_ALREADY_READ');
    expect(ledger.remainingTokens).toBe(remaining);
  });

  it('keeps legacy 16-hex and current 64-hex refs readable', async () => {
    const legacy = 'bash.1111111111111111';
    fs.writeFileSync(path.join(dir, `${legacy}.txt`), 'legacy body');
    admitted.set(legacy, unknown);
    expect(ref).toMatch(/\.[a-f0-9]{64}$/);
    expect(resolveToolResultRef(dir, legacy)).toMatchObject({ ok: true });
    expect(payload(await reader.readChunk({ ref: legacy, cursor: 0 }))).toBe('legacy body');
    expect(payload(await reader.readChunk({ ref: shortRef, cursor: 0 }))).toBe('short result');
  });

  it('blocks governed cognition results and nested search/chunk descendants', async () => {
    const governed = admit('WITHDRAWN_PRIVATE_BODY', unknown, 'cognition_ontology_query');
    const child = admit(`<tool-result-chunk ref="${governed}">\nWITHDRAWN_PRIVATE_BODY\n</tool-result-chunk>`, unknown, 'tool_result_read_chunk');
    const nested = admit(`<tool-result-search ref="${child}">\nWITHDRAWN_PRIVATE_BODY\n</tool-result-search>`, unknown, 'tool_result_search');
    for (const key of [governed, child, nested]) {
      for (const result of [await reader.readChunk({ ref: key, cursor: 0 }), await reader.search({ ref: key, query: 'PRIVATE' })]) {
        expect(result.isError).toBe(true);
        expect(result.content).toContain('E_RESULT_SOURCE_RECHECK_REQUIRED');
        expect(result.content).not.toContain('WITHDRAWN_PRIVATE_BODY');
      }
    }
    expect(ledger.remainingTokens).toBe(4_000);
  });

  it('rejects symlink escapes without reading or charging their body', async () => {
    const nested = path.join(dir, 'store');
    fs.mkdirSync(nested);
    fs.symlinkSync(path.join(dir, `${ref}.txt`), path.join(nested, `${ref}.txt`));
    const scoped = createToolResultReader({ toolResultsDir: nested, ledger, authorize: () => unknown });
    for (const result of [await scoped.readChunk({ ref, cursor: 0 }), await scoped.search({ ref, query: 'PRIVATE' })]) {
      expect(result.content).toContain('E_RESULT_REF_SCOPE');
      expect(result.content).not.toContain('PRIVATE_BODY');
    }
    expect(ledger.remainingTokens).toBe(4_000);
  });

  it('searches and chunks across the 64KB Chinese UTF-8 boundary', async () => {
    const text = `${'a'.repeat(65_535)}界needle-after-boundary\nomega`;
    const key = admit(text);
    const search = await reader.search({ ref: key, query: '界needle' });
    expect(search.content).toContain('界needle-after-boundary');
    expect(search.content).toContain(`total_chars="${text.length}"`);
    expect(search.retrieval).toMatchObject({ ref: key, kind: 'search', sourceStatus: 'unknown' });
    expect(search.retrieval!.sourceVersion).toBe(createHash('sha256').update(text).digest('hex'));
    expect(payload(await reader.readChunk({ ref: key, cursor: 65_534, maxTokens: 256 }))).toBe(text.slice(65_534));
  });

  it('rejects a cursor inside an emoji surrogate pair without charging', async () => {
    const key = admit(`${'a'.repeat(65_535)}😀tail`);
    const result = await reader.readChunk({ ref: key, cursor: 65_536 });
    expect(result.content).toContain('E_RESULT_CURSOR_RANGE');
    expect(ledger.remainingTokens).toBe(4_000);
    expect(ledger.readKeys.size).toBe(0);
    expect(payload(await reader.readChunk({ ref: key, cursor: 65_535 }))).toBe('😀tail');
  });

  it('concatenates exact emoji payloads with complete output character boundaries', async () => {
    const text = `${'abc😀界'.repeat(420)}\n${'😀'.repeat(500)}end`;
    const key = admit(text);
    let cursor: number | 'done' = 0;
    let rebuilt = '';
    while (cursor !== 'done') {
      const result = await reader.readChunk({ ref: key, cursor, maxTokens: 256 });
      const piece = payload(result);
      expect(piece).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
      expect(tokens(result.content)).toBeLessThanOrEqual(256);
      expect(result.retrieval!.covered).toEqual({ start: cursor, end: cursor + piece.length });
      expect(piece.length).toBeGreaterThan(0);
      rebuilt += piece;
      cursor = result.retrieval!.nextCursor!;
      // Simulate the next model step when this deliberately long read exhausts it.
      ledger.remainingTokens = 4_000;
    }
    expect(rebuilt).toBe(text);
  });

  it.each([-1, 0.5, NaN, Infinity, -Infinity])('rejects invalid cursor/maxTokens %s', async (bad) => {
    expect((await reader.readChunk({ ref, cursor: bad })).content).toContain('E_BAD_INPUT');
    expect((await reader.readChunk({ ref, cursor: 0, maxTokens: bad })).content).toContain('E_BAD_INPUT');
    expect(ledger.remainingTokens).toBe(4_000);
  });

  it('handles deleted sources without exposing content or spending budget', async () => {
    fs.unlinkSync(path.join(dir, `${ref}.txt`));
    for (const result of [await reader.readChunk({ ref, cursor: 0 }), await reader.search({ ref, query: 'PRIVATE' })]) {
      expect(result.content).toContain('E_RESULT_REF_MISSING');
      expect(result.content).not.toContain('PRIVATE_BODY');
    }
    expect(ledger.remainingTokens).toBe(4_000);
    expect(ledger.readKeys.size).toBe(0);
  });

  it('verifies a supplied version and refuses changed source bytes', async () => {
    const version = createHash('sha256').update(body).digest('hex');
    admitted.set(ref, { ...unknown, sourceVersion: version });
    const valid = await reader.readChunk({ ref, cursor: 0, maxTokens: 256 });
    expect(payload(valid)).toBe(body.slice(0, valid.retrieval!.covered!.end));
    expect(valid.retrieval!.sourceVersion).toBe(version);
    const remaining = ledger.remainingTokens;
    fs.writeFileSync(path.join(dir, `${ref}.txt`), 'REPLACEMENT_PRIVATE');
    const stale = await reader.search({ ref, query: 'REPLACEMENT' });
    expect(stale.isError).toBe(true);
    expect(stale.content).toContain('E_RESULT_SOURCE_VERSION');
    expect(stale.content).not.toContain('REPLACEMENT_PRIVATE');
    expect(ledger.remainingTokens).toBe(remaining);
  });

  it('versions recoverable read keys with actual bytes for an unversioned authority', async () => {
    const first = await reader.readChunk({ ref: shortRef, cursor: 0 });
    const remaining = ledger.remainingTokens;
    fs.writeFileSync(path.join(dir, `${shortRef}.txt`), 'new stored bytes');
    const changed = await reader.readChunk({ ref: shortRef, cursor: 0 });
    expect(payload(changed)).toBe('new stored bytes');
    expect(changed.retrieval!.sourceVersion).toBe(createHash('sha256').update('new stored bytes').digest('hex'));
    expect(changed.retrieval!.readKey).toContain(changed.retrieval!.sourceVersion);
    expect(changed.retrieval!.readKey).not.toBe(first.retrieval!.readKey);
    expect(ledger.remainingTokens).toBe(remaining - tokens(changed.content));
    expect(ledger.readKeys.size).toBe(2);
    const restoredLedger = { ...ledger, readKeys: new Set(ledger.readKeys) };
    const restored = createToolResultReader({ toolResultsDir: dir, ledger: restoredLedger, authorize: (key) => admitted.get(key) ?? null });
    const duplicate = await restored.readChunk({ ref: shortRef, cursor: 0 });
    expect(duplicate.content).toContain('E_RESULT_CHUNK_ALREADY_READ');
    expect(restoredLedger.remainingTokens).toBe(ledger.remainingTokens);
  });

  it('does not require a full round reservation to return a small chunk or search', async () => {
    ledger.remainingTokens = 100;
    const chunk = await reader.readChunk({ ref: shortRef, cursor: 0 });
    expect(payload(chunk)).toBe('short result');
    expect(ledger.remainingTokens).toBe(100 - tokens(chunk.content));
    ledger.remainingTokens = 100;
    const search = await reader.search({ ref: shortRef, query: 'short' });
    expect(search.isError).toBeFalsy();
    expect(search.content).toContain('short result');
    expect(ledger.remainingTokens).toBe(100 - tokens(search.content));
  });

  it('serializes shared-ledger readers so concurrent requests never overspend', async () => {
    const keys = ledger.readKeys;
    ledger.remainingTokens = 500;
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => makeReader().readChunk({ ref, cursor: i * 1_000, maxTokens: 256 })));
    const delivered = results.filter((r) => !r.isError);
    expect(delivered.length).toBeGreaterThan(0);
    for (const r of delivered) {
      const range = r.retrieval!.covered!;
      expect(payload(r)).toBe(body.slice(range.start, range.end));
    }
    const spent = delivered.reduce((sum, r) => sum + tokens(r.content), 0);
    expect(spent).toBeLessThanOrEqual(500);
    expect(ledger.remainingTokens).toBe(500 - spent);
    expect(ledger.readKeys).toBe(keys);
    expect(keys.size).toBe(delivered.length);
  });

  it('cancels before scanning without spending or recording a read', async () => {
    const abort = new AbortController();
    abort.abort();
    for (const result of [await reader.readChunk({ ref, cursor: 0 }, abort.signal), await reader.search({ ref, query: 'needle' }, abort.signal)]) {
      expect(result.isError).toBe(true);
      expect(result.content).toContain('E_RESULT_READ_ABORTED');
      expect(result.content).not.toContain('PRIVATE_BODY');
    }
    expect(ledger.remainingTokens).toBe(4_000);
    expect(ledger.readKeys.size).toBe(0);
    expect(payload(await reader.readChunk({ ref: shortRef, cursor: 0 }))).toBe('short result');
  });

  it('cancels during asynchronous scanning and while waiting for the ledger', async () => {
    const key = admit('needle😀'.repeat(40_000));
    const abort = new AbortController();
    const waitingAbort = new AbortController();
    const open = fs.promises.open.bind(fs.promises);
    let bytesScanned = 0;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      const read = handle.read.bind(handle);
      vi.spyOn(handle, 'read').mockImplementation(async (buffer, offset, length, position) => {
        const result = await read(buffer, offset, length, position);
        bytesScanned += result.bytesRead;
        // Real IO, deterministic cancellation at the first 64KB block.
        abort.abort();
        waitingAbort.abort();
        return result;
      });
      return handle;
    });
    const active = reader.search({ ref: key, query: 'needle' }, abort.signal);
    const waiting = makeReader().readChunk({ ref, cursor: 0 }, waitingAbort.signal);
    const results = await Promise.all([active, waiting]);
    expect(bytesScanned).toBe(64 * 1024);
    for (const result of results) expect(result.content).toContain('E_RESULT_READ_ABORTED');
    vi.restoreAllMocks();
    expect(ledger.remainingTokens).toBe(4_000);
    expect(ledger.readKeys.size).toBe(0);
    expect(payload(await reader.readChunk({ ref: shortRef, cursor: 0 }))).toBe('short result');
  });

  it('commits only one concurrent duplicate and allows a new epoch read', async () => {
    const results = await Promise.all([
      reader.readChunk({ ref, cursor: 0, maxTokens: 256 }),
      makeReader().readChunk({ ref, cursor: 0, maxTokens: 256 }),
    ]);
    expect(results.filter((result) => !result.isError)).toHaveLength(1);
    expect(results[1].content).toContain('E_RESULT_CHUNK_ALREADY_READ');
    expect(ledger.remainingTokens).toBe(4_000 - tokens(results[0].content));
    ledger.epoch++;
    const next = await reader.readChunk({ ref, cursor: 0, maxTokens: 256 });
    expect(payload(next)).toBe(payload(results[0]));
    expect(next.retrieval!.epoch).toBe(8);
    expect(ledger.readKeys.size).toBe(2);
  });

  it('forwards SDK cancellation without charging the caller ledger', async () => {
    const tools = createToolResultTools({ toolResultsDir: dir });
    const abort = new AbortController();
    abort.abort();
    const ctx = { state: { toolResultReadLedger: ledger }, signal: abort.signal } as unknown as ToolContext;
    for (const tool of tools) {
      const result = await tool.execute({ ref, cursor: 0, query: 'PRIVATE' }, ctx);
      expect(result.content).toContain('E_RESULT_READ_ABORTED');
      expect(result.content).not.toContain('PRIVATE_BODY');
    }
    expect(ledger.remainingTokens).toBe(4_000);
    expect(ledger.readKeys.size).toBe(0);
  });

  it('preserves SDK no-ledger direct calls, unknown provenance, schema and shared ledger identity', async () => {
    const tools = createToolResultTools({ toolResultsDir: dir });
    expect(tools.map((t) => t.name)).toEqual(['tool_result_search', 'tool_result_read_chunk']);
    expect(tools[1].inputSchema.required).toEqual(['ref', 'cursor']);
    const context = { state: {} } as ToolContext;
    const first = await tools[1].execute({ ref: shortRef, cursor: 0 }, context);
    const second = await tools[1].execute({ ref: shortRef, cursor: 0 }, context);
    expect(payload(first)).toBe('short result');
    expect(second.content).toBe(first.content);
    expect((first as ResultReadResponse).retrieval!.sourceStatus).toBe('unknown');
    const shared = { state: { toolResultReadLedger: ledger } } as unknown as ToolContext;
    const keys = ledger.readKeys;
    const results = await Promise.all(Array.from({ length: 4 }, (_, i) => tools[1].execute({ ref, cursor: i * 2_000, maxTokens: 2_000 }, shared)));
    const spent = results.filter((r) => !r.isError).reduce((sum, r) => sum + tokens(r.content), 0);
    expect(spent).toBeLessThanOrEqual(4_000);
    expect(ledger.remainingTokens).toBe(4_000 - spent);
    expect(ledger.readKeys).toBe(keys);
  });
});
