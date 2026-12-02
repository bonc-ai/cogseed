/** Projection proof and raw cursor contracts; all storage uses the test workspace. */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import { DEFAULT_RUNTIME_TOOL_POLICY } from '../../../../../src/main/features/cogseed_runtime/kernel/config';
import { preparePriorTranscript, freezePriorTranscript, readPriorTranscriptCache, writePriorTranscriptCache } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-projection-store';
import { promptScopeHash } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint';
import { appendNativeSessionRecord, createNativeRuntimeSession, readNativeRuntimeSessionIncremental, type NativeRuntimeTurnRecord } from '../../../../../src/main/features/cogseed_runtime/kernel/session-store';
import { cogseedRuntimeRoot, cogseedRuntimeSessionFile } from '../../../../../src/main/paths';
import type { RuntimeKernelRequest } from '../../../../../src/main/features/cogseed_runtime/kernel/types';

const UID = 'prior-paging-user';
const SID = 'mruntime-prior-paging';
const request = (): RuntimeKernelRequest => ({ userId: UID, requestId: 'req-current', runtimeSessionId: SID,
  task: 'Continue.', context: [], attachments: [], readOnlyRoots: ['/fixture/old'], writableRoots: [],
  toolPolicy: { ...DEFAULT_RUNTIME_TOOL_POLICY }, capabilities: [], executionKind: 'cogseed-native',
  allowedSkillIds: [], skillVersionPins: [] });
const row = (role: NativeRuntimeTurnRecord['role'], content: string, extra = {}): NativeRuntimeTurnRecord => ({
  type: 'turn', request_id: 'req-old', role, content, created_at: '2026-11-11T00:00:00Z', ...extra });
const render = (value: NativeRuntimeTurnRecord, index: number, records: readonly NativeRuntimeTurnRecord[]) =>
  `[${value.role}] ${value.content.slice(0, index >= records.length - 6 ? 1600 : 300)}`;
const project = async (req: RuntimeKernelRequest, raw: NativeRuntimeTurnRecord[]) =>
  freezePriorTranscript(await preparePriorTranscript(req, raw), render);
afterEach(async () => { await fs.rm(cogseedRuntimeRoot(UID), { recursive: true, force: true }); });

describe('authoritative prior transcript projection', () => {
  it('reports reset diagnostics for omitted legacy history without exposing or deleting private evidence', async () => {
    const req = request();
    const raw = [row('system', 'SYSTEM'), row('user', 'CURRENT', { request_id: req.requestId }),
      row('user', 'continue'), row('assistant', 'PRIVATE_ASSISTANT'),
      row('tool', 'PRIVATE_CORRECTION', { tool: { name: 'transcript_glossary_scan',
        input: { text: 'PRIVATE_SOURCE' }, result: { content: 'PRIVATE_RECEIPT', correction: {
          state: 'needs_confirmation', docId: 'PRIVATE_DOC', sourceHash: 'PRIVATE_HASH',
        } } } }),
      row('tool', 'PRIVATE_WRITE', { tool: { name: 'write_file', input: { path: '/PRIVATE_PATH' },
        result: { content: 'PRIVATE_RESULT' } } })];
    await createNativeRuntimeSession(UID, SID, '2026-11-11T00:00:00Z');
    for (const value of raw) await appendNativeSessionRecord(UID, SID, value);
    const file = cogseedRuntimeSessionFile(UID, SID);
    const before = await fs.readFile(file, 'utf8');
    const prepared = await preparePriorTranscript(req, raw);
    const diagnostics = { resetReason: prepared.resetReason, resetReasons: prepared.resetReasons,
      omittedCount: prepared.omittedCount, omittedByReason: prepared.omittedByReason };
    expect(diagnostics).toEqual({ resetReason: 'legacy_scope_unproven', resetReasons: ['legacy_scope_unproven', 'legacy_projection'],
      omittedCount: 3, omittedByReason: { scope_changed: 0, legacy_scope_unproven: 3 } });
    expect(JSON.stringify(diagnostics)).not.toContain('PRIVATE');
    expect(prepared.records.map(value => value.content)).toEqual(['continue']);
    await freezePriorTranscript(prepared, render);
    expect(await fs.readFile(file, 'utf8')).toBe(before);
    expect((await preparePriorTranscript(req, raw)).resetReason).toBe('legacy_scope_unproven');
  });

  it('reports reset diagnostics for scope changes even after replacing the derived cache', async () => {
    const req = request();
    const raw = [row('user', 'continue'), row('assistant', 'PRIVATE', { prompt_scope_hash: promptScopeHash(req) })];
    await project(req, raw);
    const narrowed = { ...req, readOnlyRoots: [], toolPolicy: { ...req.toolPolicy, fileRead: 'none' as const } };
    const first = await preparePriorTranscript(narrowed, raw);
    expect(first).toMatchObject({ resetReason: 'scope_changed', resetReasons: ['scope_changed'], omittedCount: 1,
      omittedByReason: { scope_changed: 1, legacy_scope_unproven: 0 } });
    await freezePriorTranscript(first, render);
    expect(await preparePriorTranscript(narrowed, raw)).toMatchObject({ resetReason: 'scope_changed', omittedCount: 1 });
  });

  it('reports reset diagnostics separately for missing, corrupt, unproven, outdated and rewritten projections', async () => {
    const req = request();
    const raw = [row('user', 'authoritative')];
    expect(await preparePriorTranscript(req, raw)).toMatchObject({ resetReason: 'legacy_projection', resetReasons: ['legacy_projection'], omittedCount: 0 });
    await project(req, raw);
    expect(await preparePriorTranscript(req, raw)).toMatchObject({ resetReason: null, resetReasons: [], omittedCount: 0 });
    const valid = (await readPriorTranscriptCache(UID, SID))!;
    const corrupt = structuredClone(valid);
    corrupt.blocks[0].text = 'PRIVATE_CORRUPT';
    await writePriorTranscriptCache(UID, SID, corrupt);
    expect(await preparePriorTranscript(req, raw)).toMatchObject({ resetReason: 'cache_corrupt', omittedCount: 0, cache: null });
    await writePriorTranscriptCache(UID, SID, { rendererVersion: valid.rendererVersion,
      blocks: valid.blocks.map(({ index, digest, text }) => ({ index, digest, text })) } as typeof valid);
    expect(await preparePriorTranscript(req, raw)).toMatchObject({ resetReason: 'cache_unproven', omittedCount: 0, cache: null });
    await writePriorTranscriptCache(UID, SID, { ...valid, rendererVersion: valid.rendererVersion + 1 });
    expect(await preparePriorTranscript(req, raw)).toMatchObject({ resetReason: 'renderer_changed', omittedCount: 0, cache: null });
    await writePriorTranscriptCache(UID, SID, valid);
    expect(await preparePriorTranscript(req, [row('user', 'rewritten')])).toMatchObject({ resetReason: 'source_changed', omittedCount: 0, cache: null });
  });

  it('freezes the same-scope prefix even when a record leaves the recent window', async () => {
    const req = request();
    const raw = [row('user', 'LONG '.repeat(500))];
    const first = await project(req, raw);
    const next = await project(req, [...raw, ...Array.from({ length: 8 }, (_, i) => row('user', `next-${i}`))]);
    expect(next.renderedRecords.slice(0, 1)).toEqual(first.renderedRecords);
    expect(first.renderedRecords[0].length).toBeGreaterThan(300);
  });

  it('rejects edited text, missing proofs and changed authoritative raw prefixes', async () => {
    const req = request();
    const raw = [row('user', 'AUTHORITATIVE')];
    await project(req, raw);
    const cache = (await readPriorTranscriptCache(UID, SID))!;
    cache.blocks[0].text = 'CORRUPTED';
    await writePriorTranscriptCache(UID, SID, cache);
    expect((await project(req, raw)).renderedRecords.join('')).toContain('AUTHORITATIVE');
    expect((await project(req, raw)).renderedRecords.join('')).not.toContain('CORRUPTED');
    const valid = (await readPriorTranscriptCache(UID, SID))!;
    const { scopeHash: _scope, ...unproven } = valid;
    await writePriorTranscriptCache(UID, SID, unproven as typeof valid);
    expect(await readPriorTranscriptCache(UID, SID)).toBeNull();
    await project(req, raw);
    const changed = await project(req, [row('user', 'CHANGED')]);
    expect(changed.renderedRecords.join('')).toContain('CHANGED');
    expect(changed.renderedRecords.join('')).not.toContain('AUTHORITATIVE');
  });

  it('uses raw cursor rather than rendered block count across system/current/deduped rows', async () => {
    const req = request();
    const correction = { name: 'transcript_glossary_scan', input: {}, result: { content: 'receipt',
      correction: { docId: 'doc', sourceHash: 'hash', state: 'scanned' } } };
    const raw = [row('system', 'SYSTEM'), row('user', 'old'),
      row('tool', 'receipt', { tool: correction, prompt_scope_hash: promptScopeHash(req) }),
      row('tool', 'receipt', { tool: correction, prompt_scope_hash: promptScopeHash(req) }),
      row('user', 'current', { request_id: req.requestId })];
    const first = await project(req, raw);
    expect(first.renderedRecords).toHaveLength(3);
    const prepared = await preparePriorTranscript(req, raw);
    expect(prepared.records).toHaveLength(2); // business evidence alone deduplicates
    expect(prepared.replayRecords).toHaveLength(3); // both submitted receipts survive
    const cache = (await readPriorTranscriptCache(UID, SID))!;
    expect(cache.rawCursor).toBe(5);
    expect(cache.blocks.map(block => block.rawIndex)).toEqual([1, 2, 3]);
    const next = await project(req, [...raw, row('user', 'TAIL')]);
    expect(next.renderedRecords.slice(0, 3)).toEqual(first.renderedRecords);
    expect(next.renderedRecords.at(-1)).toContain('TAIL');
    expect(next.renderedRecords.join('')).not.toMatch(/SYSTEM|current/);
  });

  it('filters private tool content and derived assistant text after narrowing, including corrupt-cache recovery', async () => {
    const req = request();
    const raw = [row('user', 'read'), row('tool', 'TOOL_PRIVATE', {
      tool: { name: 'read_file', input: { path: '/fixture/old/private.txt' }, result: { content: 'TOOL_PRIVATE' } },
      prompt_scope_hash: promptScopeHash(req) }),
      row('assistant', 'ASSISTANT_PRIVATE', { prompt_scope_hash: promptScopeHash(req) })];
    expect((await project(req, raw)).renderedRecords.join('')).toContain('ASSISTANT_PRIVATE');
    const narrowed = { ...req, readOnlyRoots: ['/fixture/new'], toolPolicy: { ...req.toolPolicy, fileRead: 'none' as const } };
    const cache = (await readPriorTranscriptCache(UID, SID))!;
    cache.blocks[0].text = 'CORRUPTED';
    await writePriorTranscriptCache(UID, SID, cache);
    const prepared = await preparePriorTranscript(narrowed, raw);
    expect(prepared.records.map(value => value.role)).toEqual(['user']);
    expect((await freezePriorTranscript(prepared, render)).renderedRecords.join('')).not.toMatch(/PRIVATE|CORRUPTED/);
    // Even an absent cache must not authorize unscoped assistant paraphrases.
    expect((await preparePriorTranscript(narrowed, [row('assistant', 'LEGACY_PRIVATE')])).records).toEqual([]);
  });

  it('rechecks legacy file paths when only roots change, and never lets a prefix sibling through', async () => {
    const req = request();
    const tool = (value: string) => row('tool', value, { tool: { name: 'read_file', input: { path: value }, result: { content: value } } });
    const raw = [tool('/fixture/old/a'), tool('/fixture/old-other/a'), row('assistant', 'UNPROVEN')];
    expect((await preparePriorTranscript(req, raw)).records.map(value => value.content)).toEqual(['/fixture/old/a']);
    expect((await preparePriorTranscript({ ...req, readOnlyRoots: ['/fixture/new'] }, raw)).records).toEqual([]);
    expect(promptScopeHash({ ...req, readOnlyRoots: [...req.readOnlyRoots, '/extra'] })).not.toBe(promptScopeHash(req));
    expect(promptScopeHash({ ...req, capabilities: ['new'] })).not.toBe(promptScopeHash(req));
  });
});

it('proves the raw prefix independently of filtered blocks and validates skipped malformed JSON', async () => {
  await createNativeRuntimeSession(UID, SID, '2026-11-11T00:00:00Z');
  for (const value of [row('system', 'system'), row('user', 'old'), row('assistant', 'tail')])
    await appendNativeSessionRecord(UID, SID, value);
  const all = await readNativeRuntimeSessionIncremental(UID, SID, 0);
  const tail = await readNativeRuntimeSessionIncremental(UID, SID, 2);
  expect(tail.rawCursor).toBe(3);
  expect(tail.records.map(value => value.content)).toEqual(['tail']);
  expect(tail.sourceDigest).toBe(all.sourceDigest);
  expect(tail.prefixDigest).not.toBe(all.prefixDigest);
  const file = cogseedRuntimeSessionFile(UID, SID);
  const lines = (await fs.readFile(file, 'utf8')).trim().split('\n');
  lines[1] = '{corrupt';
  await fs.writeFile(file, lines.join('\n') + '\n');
  await expect(readNativeRuntimeSessionIncremental(UID, SID, 2)).rejects.toThrow(/invalid native runtime session record/);
});


it('rebuilds a damaged snapshot once without rewriting authoritative raw JSONL', async () => {
  const { finalizePromptBlock } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-transcript');
  const req = request();
  const stamped = finalizePromptBlock(row('assistant', 'accepted original', { prompt_scope_hash: promptScopeHash(req) }), { role: 'assistant', content: 'accepted original' });
  stamped.prompt_block!.sourceDigest = '0'.repeat(64);
  const raw = [stamped];
  await createNativeRuntimeSession(UID, SID, 'fixed');
  await appendNativeSessionRecord(UID, SID, stamped);
  const original = await fs.readFile(cogseedRuntimeSessionFile(UID, SID), 'utf8');
  const first = await preparePriorTranscript(req, raw);
  expect(first.resetReasons).toContain('projection_changed');
  const rebuilt = await freezePriorTranscript(first);
  expect(rebuilt.messages).toEqual([{ role: 'assistant', content: 'accepted original' }]);
  expect((await preparePriorTranscript(req, raw)).resetReasons).not.toContain('projection_changed');
  expect(await fs.readFile(cogseedRuntimeSessionFile(UID, SID), 'utf8')).toBe(original);
});
