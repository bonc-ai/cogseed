import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import * as paths from '../../../../../src/main/paths';
import { createRuntimeToolRunner } from '../../../../../src/main/features/cogseed_runtime/kernel/tools/runner';
import { DEFAULT_RUNTIME_TOOL_POLICY } from '../../../../../src/main/features/cogseed_runtime/kernel/config';
import { esticogseedToolResultTokens } from '../../../../../src/main/util/tool-result-cap';
import { createTranscriptGate } from '../../../../../src/main/features/cogseed_runtime/kernel/transcript-gate';
import type { ResultReadAuthority } from '../../../../../src/main/util/tool-result-reader';
let root: string;
const ref = 'call_connector_tool.' + 'a'.repeat(64);
const body = 'authorized fixture 中文 '.repeat(4000);
const evidence = { ref, sourceVersion: createHash('sha256').update(body).digest('hex'), sourceStatus: 'unknown' as const, sourceIsError: true, sourceUnconfirmed: true };
let allowed: boolean;
function runner(authorizeResultSource: ((ref: string) => Promise<ResultReadAuthority | null>) | null = async () => allowed ? evidence : null, cap = 8000) {
  return createRuntimeToolRunner({ userId: 'fixture', runtimeSessionId: 'mruntime-fixture', requestId: 'req-fixture', allowedRoots: [], toolPolicy: { ...DEFAULT_RUNTIME_TOOL_POLICY, fileRead: 'none' }, maxInlineToolResultTokens: cap,
    ...(authorizeResultSource ? { authorizeResultSource } : {}) });
}
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'a3-results-')); vi.spyOn(paths, 'cogseedRuntimeSessionToolResultsDir').mockReturnValue(root); fs.writeFileSync(path.join(root, ref + '.txt'), body); allowed = true; });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
describe('Runtime scoped results', () => {
  it('requires an owned step ledger and exposes the same result catalog under fileRead none', async () => {
    const r = runner();
    expect(r.catalog.filter(e => e.kind === 'result').map(e => e.name)).toEqual(['tool_result_search', 'tool_result_read_chunk']);
    expect((await r.run('tool_result_read_chunk', { ref, cursor: 0 })).content).toContain('E_RESULT_CONTEXT_REQUIRED');
  });
  it('admits connector receipts, preserves unknown/error state, rejects guessed refs and extra keys', async () => {
    const r = runner(); r.beginModelStep!({ epoch: 0, evidence: [evidence], restoredReads: [] });
    const read = await r.run('tool_result_read_chunk', { ref, cursor: 0, maxTokens: 256 });
    expect(read.retrieval).toMatchObject({ sourceStatus: 'unknown', sourceIsError: true, sourceUnconfirmed: true, ref });
    expect(read.content).toContain('source_status="unknown"');
    expect((await r.run('tool_result_read_chunk', { ref: 'read_file.' + 'b'.repeat(64), cursor: 0 })).content).toContain('E_RESULT_REF_SCOPE');
    expect((await r.run('tool_result_read_chunk', { ref, cursor: 500, path: root })).content).toContain('E_BAD_INPUT');
  });
  it('replaces admission, and rechecks live authority even in the same scope', async () => {
    const r = runner(); r.beginModelStep!({ epoch: 0, evidence: [evidence], restoredReads: [] });
    await r.run('tool_result_read_chunk', { ref, cursor: 0 });
    allowed = false;
    expect((await r.run('tool_result_read_chunk', { ref, cursor: 500 })).content).toContain('E_RESULT_SOURCE_RECHECK_REQUIRED');
    r.beginModelStep!({ epoch: 0, evidence: [], restoredReads: [] });
    expect((await r.run('tool_result_read_chunk', { ref, cursor: 500 })).content).toContain('E_RESULT_REF_SCOPE');
  });
  it('resumes contiguous chunks after a budget pause and restart without skipping gaps', async () => {
    const r = runner();
    r.beginModelStep!({ epoch: 0, evidence: [evidence], restoredReads: [] });
    const read = (cursor: number) => r.run('tool_result_read_chunk', { ref, cursor, maxTokens: 2000 });
    const first = (await read(0)).retrieval!;
    const second = (await read(Number(first.nextCursor))).retrieval!;
    const paused = await read(Number(second.nextCursor));
    expect(paused.content).toContain('E_RESULT_READ_BUDGET');
    expect(paused.content).toContain(`next_cursor="${second.nextCursor}"`);
    expect(paused.retrieval).toBeUndefined();
    const fresh = runner();
    fresh.beginModelStep!({ epoch: 0, evidence: [evidence], restoredReads: [second, first] });
    const again = await fresh.run('tool_result_read_chunk', { ref, cursor: 0 });
    expect(again.content).toContain(`next_cursor="${second.nextCursor}"`);
    const third = await fresh.run('tool_result_read_chunk', { ref, cursor: second.nextCursor });
    expect(third.retrieval?.covered?.start).toBe(second.covered!.end);
    expect(third.content).toContain(body.slice(second.covered!.end, third.retrieval!.covered!.end));
    fresh.beginModelStep!({ epoch: 1, evidence: [evidence], restoredReads: [first, second] });
    expect((await fresh.run('tool_result_read_chunk', { ref, cursor: 0 })).retrieval?.cursor).toBe(0);
  });
  it('serializes direct concurrent budgets, deduplicates same epoch, resets budget each step and restores receipts', async () => {
    const r = runner(); r.beginModelStep!({ epoch: 0, evidence: [evidence], restoredReads: [] });
    const results = await Promise.all([0, 2000, 4000, 6000].map(cursor => r.run('tool_result_read_chunk', { ref, cursor, maxTokens: 2000 })));
    expect(results.filter(x => x.retrieval).reduce((n, x) => n + esticogseedToolResultTokens(x.content), 0)).toBeLessThanOrEqual(4000);
    r.beginModelStep!({ epoch: 0, evidence: [evidence], restoredReads: [] });
    expect((await r.run('tool_result_read_chunk', { ref, cursor: 0 })).content).toContain('E_RESULT_CHUNK_ALREADY_READ');
    expect((await r.run('tool_result_read_chunk', { ref, cursor: 9000 })).retrieval).toBeDefined();
    r.beginModelStep!({ epoch: 1, evidence: [evidence], restoredReads: [] });
    const reread = await r.run('tool_result_read_chunk', { ref, cursor: 0 }); expect(reread.retrieval?.epoch).toBe(1);
    const fresh = runner(); fresh.beginModelStep!({ epoch: 1, evidence: [evidence], restoredReads: [reread.retrieval!] });
    expect((await fresh.run('tool_result_read_chunk', { ref, cursor: 0 })).content).toContain('E_RESULT_CHUNK_ALREADY_READ');
  });
  it('fails closed without source bridge or on source mutation and retains lineage under a lower cap', async () => {
    const missing = runner(null); missing.beginModelStep!({ epoch: 0, evidence: [evidence], restoredReads: [] });
    expect((await missing.run('tool_result_read_chunk', { ref, cursor: 0 })).content).toContain('E_RESULT_SOURCE_RECHECK_REQUIRED');
    const r = runner(undefined, 100); r.beginModelStep!({ epoch: 0, evidence: [evidence], restoredReads: [] });
    const capped = await r.run('tool_result_read_chunk', { ref, cursor: 0 }); expect(capped.retrieval?.ref).toBe(ref);
    fs.writeFileSync(path.join(root, ref + '.txt'), 'changed');
    expect((await r.run('tool_result_read_chunk', { ref, cursor: 500 })).content).toContain('E_RESULT_SOURCE_CHANGED');
  });
  it('serializes live authority checks with the read instead of preauthorizing queued reads', async () => {
    let active = 0, peak = 0;
    const r = runner(async () => { active++; peak = Math.max(peak, active); await new Promise(resolve => setTimeout(resolve, 2)); active--; return evidence; });
    r.beginModelStep!({ epoch: 0, evidence: [evidence], restoredReads: [] });
    const reads = await Promise.all([0, 2000].map(cursor => r.run('tool_result_read_chunk', { ref, cursor, maxTokens: 256 })));
    expect(reads.every(r => r.retrieval)).toBe(true); expect(peak).toBe(1);
  });
  it('fails closed on a cancelled host bridge without delivering body text', async () => {
    const controller = new AbortController();
    const r = runner(async () => new Promise(() => {}));
    r.beginModelStep!({ epoch: 0, evidence: [evidence], restoredReads: [] });
    const pending = r.run('tool_result_read_chunk', { ref, cursor: 0 }, { signal: controller.signal });
    controller.abort();
    const result = await pending;
    expect(result.isError).toBe(true); expect(result.content).not.toContain('authorized fixture');
    expect(result.content).toContain('E_RESULT_SOURCE_RECHECK_REQUIRED');
  });
  it.each(['denied', 'exception', 'abort'] as const)('does not settle an undeliverable read after final host %s', async mode => {
    const controller = new AbortController();
    let calls = 0;
    const r = runner(async () => {
      if (++calls === 2) {
        if (mode === 'exception') throw new Error('fixture final authorization failure');
        if (mode === 'abort') controller.abort();
        return null;
      }
      return evidence;
    });
    r.beginModelStep!({ epoch: 0, evidence: [evidence], restoredReads: [] });
    const failed = await r.run('tool_result_read_chunk', { ref, cursor: 0, maxTokens: 2000 }, { signal: controller.signal });
    expect(failed.isError).toBe(true);
    expect(failed.retrieval).toBeUndefined();
    expect(failed.content).not.toContain('authorized fixture');
    // Same step and epoch: final failure must leave both key and 4K allowance intact.
    const retried = await r.run('tool_result_read_chunk', { ref, cursor: 0, maxTokens: 2000 });
    expect(retried.retrieval).toBeDefined();
    expect(retried.content).toContain('authorized fixture');
    const next = await r.run('tool_result_read_chunk', { ref, cursor: 6000, maxTokens: 2000 });
    expect(next.retrieval).toBeDefined();
    expect(esticogseedToolResultTokens(retried.content) + esticogseedToolResultTokens(next.content)).toBe(4000);
  });
  it('allows retrieval while transcript gate is closed without supplying correction evidence', () => {
    const gate = createTranscriptGate({ task: 'transcript', attachments: [{ path: '/tmp/transcript.txt' }], context: [{ type: 'text', label: 'Formal Agent execution context', content: 'transcript_glossary_apply' }] } as never);
    expect(gate.before('tool_result_read_chunk', { ref, cursor: 0 })).toBeUndefined();
    gate.after('tool_result_read_chunk', { ref }, { content: 'applied' });
    expect(gate.before('write_file', { path: '/tmp/minutes.md' })).toBeDefined();
  });
});
