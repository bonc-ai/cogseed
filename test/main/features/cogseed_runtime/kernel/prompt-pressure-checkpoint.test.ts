/** B3: actual canonical payloads, append-only storage, no provider/network. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as paths from '../../../../../src/main/paths';
import { createRuntimeSessionRunner } from '../../../../../src/main/features/cogseed_runtime/kernel/session-runner';
import { appendNativeSessionRecord, createNativeRuntimeSession, readNativeRuntimeSession, type NativeRuntimeTurnRecord } from '../../../../../src/main/features/cogseed_runtime/kernel/session-store';
import { finalizePromptBlock, renderRuntimePromptRecord } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-transcript';
import { PROMPT_RENDERER_VERSION, promptScopeHash } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint';
import { restorePromptEpoch } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-epoch';
import { preparePriorTranscript, freezePriorTranscript, readPriorTranscriptCache } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-projection-store';
import { DEFAULT_RUNTIME_TOOL_POLICY } from '../../../../../src/main/features/cogseed_runtime/kernel/config';
import type { RuntimeExecutionLoopDeps } from '../../../../../src/main/features/cogseed_runtime/kernel/execution-loop';
import type { RuntimeKernelEvent, RuntimeKernelRequest } from '../../../../../src/main/features/cogseed_runtime/kernel/types';
import type { RuntimeModelRequest } from '../../../../../src/main/features/cogseed_runtime/kernel/model-adapter';
vi.mock('../../../../../src/main/features/cogseed_runtime/kernel/metrics-store', () => ({ appendRuntimeRoundMetric: async () => {}, appendRuntimeToolMetric: async () => {} }));
let root: string;
const uid = 'b3-fixture', sid = 'mruntime-b3';
const req = (id = 'next'): RuntimeKernelRequest => ({ userId: uid, runtimeSessionId: sid, requestId: `req-${id}`, task: 'Continue safely.', context: [], attachments: [], readOnlyRoots: ['/fixture'], writableRoots: [], toolPolicy: { ...DEFAULT_RUNTIME_TOOL_POLICY }, capabilities: [], allowedSkillIds: [], skillVersionPins: [], executionKind: 'cogseed-native' });
const row = (role: NativeRuntimeTurnRecord['role'], content: string, extra: Partial<NativeRuntimeTurnRecord> = {}): NativeRuntimeTurnRecord => {
 const raw: NativeRuntimeTurnRecord = { type: 'turn', role, content, created_at: 'fixed', request_id: 'req-old', prompt_scope_hash: promptScopeHash(req()), ...extra };
 const message = renderRuntimePromptRecord(raw);
 return message ? finalizePromptBlock(raw, message) : raw;
};
const tool = (id: string, content: string, extra: Partial<NonNullable<NativeRuntimeTurnRecord['tool']>> = {}) => row('tool', content, { tool: { call_id: id, name: 'read_file', input: { path: '/fixture/source.txt' }, result: { content }, ...extra } });
async function rows() { return (await readNativeRuntimeSession(uid, sid)).records.filter((r): r is NativeRuntimeTurnRecord => r.type === 'turn'); }
async function seed(raw: NativeRuntimeTurnRecord[]) { await createNativeRuntimeSession(uid, sid, 'header'); for (const r of raw) await appendNativeSessionRecord(uid, sid, r); }
async function collect(stream: AsyncIterable<RuntimeKernelEvent>) { const events = []; for await (const e of stream) events.push(e); return events; }
const historyBudget = { maxChars: 4500, headChars: 240, tailChars: 120, keepRecent: 1 };
const globalBudget = 18000;
function deps(payloads: RuntimeModelRequest[], extra: Partial<RuntimeExecutionLoopDeps> = {}): RuntimeExecutionLoopDeps {
 return { maxToolRounds: 2, toolHistoryBudget: historyBudget, maxPromptContextChars: globalBudget,
 contextAssembler: () => ({ textSections: [], fileRefs: [], diagnostics: { inputContextCount: 0, inputAttachmentCount: 0, truncated: false } }), memoryProvider: () => '',
 toolRunner: { catalog: [], async run() { return { content: '' }; }, async authorizeHistorySources(sources) { return { allowed: sources.map(s => s.rawIndex), denied: [] }; } },
 modelAdapter: { async *stream(input) { payloads.push(structuredClone(input)); yield { type: 'delta', text: 'ok' }; yield { type: 'done' }; } }, ...extra };
}
const cost = (p: RuntimeModelRequest) => p.systemPrompt!.length + JSON.stringify(p.tools).length + JSON.stringify(p.messages).length;
async function view(request = req('replay')) { const frozen = await freezePriorTranscript(await preparePriorTranscript(request, await rows(), async sources => ({ allowed: sources.map(s => s.rawIndex), denied: [] }))); return { epoch: restorePromptEpoch(await rows()).epoch, messages: frozen.messages }; }
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'b3-prompt-')); vi.spyOn(paths, 'cogseedRuntimeRoot').mockReturnValue(root); vi.spyOn(paths, 'cogseedRuntimeSessionFile').mockReturnValue(path.join(root, 'raw.jsonl')); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

it('keeps bytes and epoch zero below pressure, including a new request', async () => {
 await seed([row('system', 'hidden'), row('user', 'old goal'), tool('small', 'small body')]);
 const initial = await view(); const rawBefore = await fs.readFile(path.join(root, 'raw.jsonl'), 'utf8');
 const payloads: RuntimeModelRequest[] = [];
 await collect(createRuntimeSessionRunner(deps(payloads)).run(req()));
 expect(restorePromptEpoch(await rows()).epoch).toBe(0);
 expect(payloads[0].messages!.slice(0, initial.messages.length)).toEqual(initial.messages);
 expect((await fs.readFile(path.join(root, 'raw.jsonl'), 'utf8')).startsWith(rawBefore)).toBe(true);
});

it('persists one pressure epoch with raw coverage, no covered tail duplicate, and recovers identical messages without cache', async () => {
 const duplicate = tool('dup', 'receipt', { name: 'transcript_glossary_scan', result: { content: 'receipt', correction: { state: 'scanned', docId: 'd', sourceHash: 'h' } } });
 await seed([row('system', 'hidden'), row('user', 'old goal'), tool('old', 'HEAD'.repeat(500) + 'UNIQUE_MIDDLE_SECRET' + 'TAIL'.repeat(10000)), duplicate, duplicate, tool('recent', 'recent body')]);
 const initial = await view(); const before = await fs.readFile(path.join(root, 'raw.jsonl'), 'utf8');
 const payloads: RuntimeModelRequest[] = [];
 await collect(createRuntimeSessionRunner(deps(payloads)).run(req()));
 const raw = await rows(); const control = raw.find(r => r.projection_control)?.projection_control;
 expect(control?.epoch).toBe(1); expect(control?.replacement.coverage.throughRawRecord).toBeGreaterThanOrEqual(6);
 expect(control?.replacement.coverage.rendererVersion).toBe(PROMPT_RENDERER_VERSION);
 expect(cost(payloads[0])).toBeLessThanOrEqual(globalBudget);
 console.info('B3_CANONICAL_MESSAGES', JSON.stringify({ before: initial.messages, after: payloads[0].messages, outboundChars: cost(payloads[0]), maxChars: globalBudget }));
 expect(payloads[0].messages).not.toEqual(initial.messages);
 expect(JSON.stringify(payloads[0].messages)).not.toContain('UNIQUE_MIDDLE_SECRET');
 const compacted = await view();
 expect(compacted.epoch).toBe(1);
 expect(compacted.messages).toEqual([...payloads[0].messages!, { role: 'assistant', content: 'ok' }]);
 const cache = (await readPriorTranscriptCache(uid, sid))!;
 expect(cache.replacement).toEqual(control!.replacement);
 expect(cache.blocks.every(b => b.rawIndex >= cache.coverage!.throughRawRecord)).toBe(true);
 expect(JSON.stringify(cache).length).toBeLessThan(before.length / 2);
 await fs.rm(path.join(root, 'prompt-projections'), { recursive: true, force: true });
 const reloaded = await view();
 expect(reloaded.epoch).toBe(1); expect(reloaded.messages).toEqual(compacted.messages);
 const nextPayload: RuntimeModelRequest[] = [];
 await collect(createRuntimeSessionRunner(deps(nextPayload)).run(req('another')));
 expect(restorePromptEpoch(await rows()).epoch).toBe(1);
 expect((await fs.readFile(path.join(root, 'raw.jsonl'), 'utf8')).startsWith(before)).toBe(true);
 // Compression evidence is the actual outbound array, not only control fields.
 expect(nextPayload[0].messages!.slice(0, compacted.messages.length)).toEqual(compacted.messages);
});

it('moves the checkpoint for ordinary stable prose only at global pressure and counts tool definitions', async () => {
 await seed(Array.from({ length: 25 }, (_, i) => row(i % 2 ? 'assistant' : 'user', `old-${i}:` + 'OLD_PROSE'.repeat(500))));
 const payloads: RuntimeModelRequest[] = [];
 const base = deps(payloads); base.toolRunner.catalog = [{ name: 'stat_file', summary: 'definition'.repeat(200), kind: 'file', parameters: { type: 'object', properties: {} } }];
 await collect(createRuntimeSessionRunner(base).run(req()));
 expect(payloads).toHaveLength(1); expect(cost(payloads[0])).toBeLessThanOrEqual(globalBudget);
 expect(restorePromptEpoch(await rows()).epoch).toBe(1);
 expect(payloads[0].messages!.at(-1)?.content).toContain('Continue safely.');
 expect(JSON.stringify(payloads[0].messages)).not.toContain('old-0:');
});

it('bounds old assistant prose before the hard cap and keeps the projection after reload', async () => {
 const oldReply = 'Old reply starts. ' + 'OLD_ASSISTANT_MIDDLE '.repeat(425) + 'Old reply ends.';
 const olderRequest = row('user', 'Original requirement (retain every word).', { request_id: 'req-original' });
 const olderReply = row('assistant', oldReply, { request_id: 'req-original' });
 const recent = ['Use the exact ID ALPHA-49.', 'Keep the draft and wait for confirmation.'];
 await seed([olderRequest, olderReply,
  ...recent.flatMap((text, i) => [row('user', `Recent request ${i}`, { request_id: `req-recent-${i}` }),
   row('assistant', text, { request_id: `req-recent-${i}` })])]);
 const file = path.join(root, 'raw.jsonl');
 const rawBefore = await fs.readFile(file, 'utf8');
 const payloads: RuntimeModelRequest[] = [];
 const limits = { softPromptContextChars: 10000 };

 await collect(createRuntimeSessionRunner(deps(payloads, limits)).run(req()));

 const first = payloads[0].messages!;
 const text = first.map(message => message.content).join('\n');
 expect(text).not.toContain('OLD_ASSISTANT_MIDDLE '.repeat(100));
 for (const value of ['Original requirement (retain every word).', 'Old reply starts.', 'Old reply ends.', ...recent]) expect(text).toContain(value);
 expect(first.at(-1)?.content).toContain('Continue safely.');
 expect(restorePromptEpoch(await rows()).epoch).toBe(1);
 expect((await fs.readFile(file, 'utf8')).startsWith(rawBefore)).toBe(true);

 await fs.rm(path.join(root, 'prompt-projections'), { recursive: true, force: true });
 await collect(createRuntimeSessionRunner(deps(payloads, limits)).run(req('reloaded')));
 expect(payloads[1].messages!.slice(0, first.length)).toEqual(first);
 expect(restorePromptEpoch(await rows()).epoch).toBe(1);
});

it('does not shorten large user input merely to reach the soft budget', async () => {
 const oldRequest = 'Older explicit user constraint: ' + 'ORIGINAL_USER_TEXT '.repeat(425);
 await seed([row('user', oldRequest, { request_id: 'req-original' }), row('assistant', 'Acknowledged.', { request_id: 'req-original' })]);
 const payloads: RuntimeModelRequest[] = [];
 await collect(createRuntimeSessionRunner(deps(payloads, { softPromptContextChars: 10000 })).run(req()));
 expect(payloads[0].messages!.some(message => message.content === oldRequest)).toBe(true);
 expect(restorePromptEpoch(await rows()).epoch).toBe(0);
});

it.each(['tool', 'confirmation'] as const)('keeps the existing epoch for soft pressure with a %s receipt', async kind => {
 const oldReply = 'FULL_OLDER_ASSISTANT_TEXT '.repeat(380);
 const receipt = kind === 'tool'
  ? tool('unknown', 'Unknown external action', { name: 'call_connector_tool', result: { content: 'Unknown external action', execution: { outcome: 'unknown', reasonCode: 'runtime_tool_timeout' } } })
  : row('system', 'Pending user confirmation', { control: { kind: 'confirmation', version: 1 } });
 await seed([row('user', 'Old request', { request_id: 'req-original' }), row('assistant', oldReply, { request_id: 'req-original' }),
  receipt, row('user', 'Recent request one', { request_id: 'req-recent-one' }), row('user', 'Recent request two', { request_id: 'req-recent-two' })]);
 const payloads: RuntimeModelRequest[] = [];
 await collect(createRuntimeSessionRunner(deps(payloads, { softPromptContextChars: 10000 })).run(req()));
 expect(payloads[0].messages!.some(message => message.content === oldReply)).toBe(true);
 expect(restorePromptEpoch(await rows()).epoch).toBe(0);
});

it('keeps hard-checkpoint omissions when a later tool result is pruned under the cap', async () => {
 await seed([row('user', 'OMITTED_USER_MARKER ' + 'x'.repeat(4500)), row('assistant', 'OMITTED_ASSISTANT_MARKER ' + 'y'.repeat(5000))]);
 const payloads: RuntimeModelRequest[] = [];
 await collect(createRuntimeSessionRunner(deps(payloads, { maxPromptContextChars: 6000 })).run(req('hard')));
 expect(payloads[0].messages!.some(message => message.content.includes('OMITTED_'))).toBe(false);
 await appendNativeSessionRecord(uid, sid, tool('later-large', 'HEAD ' + 'EARLIER_TOOL_BODY '.repeat(400) + 'TAIL'));
 await appendNativeSessionRecord(uid, sid, tool('later-recent', 'KEEP_RECENT_TOOL_BODY'));

 await collect(createRuntimeSessionRunner(deps(payloads, { maxPromptContextChars: 25000 })).run(req('prune-after-hard')));

 const next = payloads[1].messages!;
 expect(next.some(message => message.content.includes('OMITTED_'))).toBe(false);
 expect(next.some(message => message.content.startsWith('## Runtime history checkpoint'))).toBe(true);
 expect(next.some(message => message.content.includes('[tool result middle omitted:'))).toBe(true);
 expect(next.some(message => message.content.includes('KEEP_RECENT_TOOL_BODY'))).toBe(true);
 expect(next.at(-1)?.content).toContain('Continue safely.');
});

it('retains whole tool pairs and structured unknown, confirmation and real write references', async () => {
 const unknown = tool('unknown', 'UNKNOWN receipt', { name: 'call_connector_tool', input: { confirmation_token: 'TOKEN' }, result: { content: 'UNKNOWN receipt', execution: { outcome: 'unknown', reasonCode: 'runtime_tool_timeout' } } });
 const write = tool('write', 'written /fixture/deliverable.md', { name: 'write_file', input: { path: '/fixture/deliverable.md', content: 'DATA' }, result: { content: 'written /fixture/deliverable.md', persistedOutput: { ref: 'write_file.' + 'a'.repeat(64), path: '/fixture/receipt', size: 20, sourceStatus: 'complete' } } });
 const pending = tool('confirmation', 'needs_user_confirmation token EXACT_TOKEN', { name: 'transcript_glossary_scan', result: { content: 'needs_user_confirmation token EXACT_TOKEN', correction: { state: 'needs_confirmation', docId: 'doc', sourceHash: 'source', source: '/fixture/transcript', confirmationItems: [{ wrong: 'a', correct: 'b', count: 1, context: 'exact' }] } } });
 await seed([row('user', 'goal'), unknown, write, pending, tool('big', 'x'.repeat(40000)), tool('recent', 'tail')]);
 const payloads: RuntimeModelRequest[] = []; await collect(createRuntimeSessionRunner(deps(payloads)).run(req()));
 expect(cost(payloads[0])).toBeLessThanOrEqual(globalBudget);
 const text = payloads[0].messages!.map(m => m.content).join('\n');
 const facts = JSON.parse(payloads[0].messages!.find(m => m.content.startsWith('## Runtime checkpoint facts'))!.content.split('\n').slice(1).join('\n'));
 const unresolvedAction = facts.find((f: { callId: string }) => f.callId === 'unknown');
 expect(unresolvedAction.status).toBe('unknown');
 for (const exact of ['unknown', 'TOKEN', 'EXACT_TOKEN', '/fixture/deliverable.md', 'needs_confirmation', 'write_file.' + 'a'.repeat(64)]) expect(text).toContain(exact);
 for (const message of payloads[0].messages!) {
  expect((message.content.match(/<runtime-tool-call /g) ?? []).length).toBe((message.content.match(/<\/runtime-tool-call>/g) ?? []).length);
  expect((message.content.match(/<runtime-tool-result /g) ?? []).length).toBe((message.content.match(/<\/runtime-tool-result>/g) ?? []).length);
 }
 expect((await rows()).find(r => r.tool?.call_id === 'unknown')?.tool?.result.execution?.outcome).toBe('unknown');
});

it('fails incomplete before model dispatch when mandatory facts or system and tools cannot fit', async () => {
 await seed([tool('pending', 'PENDING_TOKEN'.repeat(5000), { name: 'call_connector_tool', result: { content: 'PENDING_TOKEN'.repeat(5000), execution: { outcome: 'unknown', reasonCode: 'runtime_tool_timeout' } } }), tool('recent', 'tail')]);
 const payloads: RuntimeModelRequest[] = []; const before = await fs.readFile(path.join(root, 'raw.jsonl'), 'utf8');
 const events = await collect(createRuntimeSessionRunner(deps(payloads)).run(req()));
 expect(events.at(-1)).toMatchObject({ type: 'error', metadata: { code: 'E_RUNTIME_PROMPT_BUDGET', incomplete: true } });
 expect(payloads).toHaveLength(0); expect((await fs.readFile(path.join(root, 'raw.jsonl'), 'utf8')).startsWith(before)).toBe(true);
 const tinyEvents = await collect(createRuntimeSessionRunner(deps(payloads, { maxPromptContextChars: 50 })).run(req('tiny')));
 expect(tinyEvents.at(-1)).toMatchObject({ type: 'error', metadata: { code: 'E_RUNTIME_PROMPT_BUDGET', incomplete: true } });
 expect(payloads).toHaveLength(0);
});

it('keeps same-scope revocation stable across cache deletion and advances on re-enable, checking every covered source', async () => {
 await seed([tool('private', 'REVOKED_PRIVATE_BODY'.repeat(2500)), tool('allowed', 'PUBLIC_BODY'.repeat(4000)), tool('recent', 'tail')]);
 const payloads: RuntimeModelRequest[] = []; await collect(createRuntimeSessionRunner(deps(payloads)).run(req()));
 let enabled = false;
 const base = deps(payloads); base.toolRunner.authorizeHistorySources = async sources => ({ allowed: sources.filter(s => enabled || s.rawIndex !== 0).map(s => s.rawIndex), denied: [] });
 await collect(createRuntimeSessionRunner(base).run(req('denied')));
 const deniedState = restorePromptEpoch(await rows());
 expect(deniedState.replacement?.coverage.throughRawRecord).toBeGreaterThan(2);
 expect(deniedState.projection?.omittedRawIndices).toContain(0);
 expect(deniedState.replacement?.sourceRecordIds).not.toContain(0);
 const deniedEpoch = deniedState.epoch;
 expect(JSON.stringify(payloads.at(-1)?.messages)).not.toContain('REVOKED_PRIVATE_BODY');
 await fs.rm(path.join(root, 'prompt-projections'), { recursive: true, force: true });
 await collect(createRuntimeSessionRunner(base).run(req('still-denied')));
 expect(restorePromptEpoch(await rows()).epoch).toBe(deniedEpoch);
 enabled = true; await fs.rm(path.join(root, 'prompt-projections'), { recursive: true, force: true });
 await collect(createRuntimeSessionRunner(base).run(req('enabled')));
 expect(restorePromptEpoch(await rows()).epoch).toBeGreaterThan(deniedEpoch);
});

it('refilters a changed scope and never restores the covered secret after a prefix rewrite', async () => {
 await seed([tool('private', 'SECRET_PREFIX'.repeat(4000)), tool('recent', 'tail')]);
 const payloads: RuntimeModelRequest[] = []; await collect(createRuntimeSessionRunner(deps(payloads)).run(req()));
 const compactedRaw = await rows();
 const narrow = { ...req('narrow'), readOnlyRoots: [], toolPolicy: { ...req().toolPolicy, fileRead: 'none' as const } };
 await collect(createRuntimeSessionRunner(deps(payloads)).run(narrow));
 expect(JSON.stringify(payloads.at(-1)?.messages)).not.toContain('SECRET_PREFIX');
 expect(restorePromptEpoch(await rows()).epoch).toBeGreaterThan(1);
 // Restore the original fixture generation, then edit the authoritative covered prefix.
 compactedRaw[0] = { ...compactedRaw[0], created_at: 'rewritten' };
 await fs.writeFile(path.join(root, 'raw.jsonl'), JSON.stringify({ type: 'session_header', version: 1, kernel: 'cogseed-agent-native', runtime_session_id: sid, created_at: 'header' }) + '\n' + compactedRaw.map(r => JSON.stringify(r)).join('\n') + '\n');
 await fs.rm(path.join(root, 'prompt-projections'), { recursive: true, force: true });
 const events = await collect(createRuntimeSessionRunner(deps(payloads)).run(req('rewrite')));
 expect(events.find(e => e.type === 'started')?.metadata?.reasons).toContain('source_changed');
 expect(JSON.stringify(payloads.at(-1)?.messages)).not.toContain('SECRET_PREFIX');
 await fs.rm(path.join(root, 'prompt-projections'), { recursive: true, force: true });
 await collect(createRuntimeSessionRunner(deps(payloads)).run(req('rewrite-reload')));
 expect(JSON.stringify(payloads.at(-1)?.messages)).not.toContain('SECRET_PREFIX');
});


it('checks each replacement message digest and renderer after cache deletion, without replaying a damaged view', async () => {
 await seed([tool('private', 'HIDDEN_OLD_BODY'.repeat(3000)), tool('recent', 'tail')]);
 const payloads: RuntimeModelRequest[] = []; await collect(createRuntimeSessionRunner(deps(payloads)).run(req()));
 const original = await rows();
 for (const kind of ['text', 'renderer', 'dependency'] as const) {
  const changed = structuredClone(original);
  const control = changed.find(r => r.projection_control)!.projection_control!;
  const replacement = control.replacement!;
  if (kind === 'text') (replacement.messages[0] as { content: string }).content = 'FORGED_REPLACEMENT';
  else if (kind === 'renderer') replacement.coverage.rendererVersion++;
  else (replacement.sourceRecordIds as number[]).push(replacement.coverage.throughRawRecord);
  await fs.writeFile(path.join(root, 'raw.jsonl'), JSON.stringify({ type: 'session_header', version: 1, kernel: 'cogseed-agent-native', runtime_session_id: sid, created_at: 'header' }) + '\n' + changed.map(r => JSON.stringify(r)).join('\n') + '\n');
  await fs.rm(path.join(root, 'prompt-projections'), { recursive: true, force: true });
  const prepared = await preparePriorTranscript(req('tampered'), await rows());
  expect(prepared.replacement).toBeUndefined();
  const replay = await freezePriorTranscript(prepared);
  expect(JSON.stringify(replay.messages)).not.toContain('FORGED_REPLACEMENT');
  if (kind !== 'renderer') expect(JSON.stringify(replay.messages)).not.toContain('HIDDEN_OLD_BODY');
  else expect(prepared.resetReasons).toContain('renderer_changed');
 }
});

it('keeps required current receipts on live revoke and counts tool schema as a hard-cap cost', async () => {
 const payloads: RuntimeModelRequest[] = []; let step = 0;
 const base = deps(payloads); base.toolRunner.catalog = [{ name: 'stat_file', summary: 'offline', kind: 'file', parameters: { type: 'object', properties: {} } }];
 base.toolRunner.run = async () => ({ content: 'CURRENT_RECEIPT' });
 base.toolRunner.authorizeHistorySources = async sources => ({ allowed: step < 1 ? sources.map(s => s.rawIndex) : [], denied: [] });
 base.modelAdapter = { async *stream(input) { payloads.push(structuredClone(input)); step++; yield { type: 'tool_call', call: { id: 'effect', name: 'stat_file', arguments: { path: '/fixture/a' } } }; yield { type: 'done' }; } };
 const events = await collect(createRuntimeSessionRunner(base).run(req()));
 expect(events.at(-1)).toMatchObject({ type: 'error', metadata: { code: 'runtime_current_receipt_authorization_required' } });
 expect(payloads).toHaveLength(1);
 const schemaPayloads: RuntimeModelRequest[] = [];
 const large = deps(schemaPayloads); large.toolRunner.catalog = [{ name: 'stat_file', summary: 'definition'.repeat(globalBudget), kind: 'file', parameters: { type: 'object' } }];
 const noFit = await collect(createRuntimeSessionRunner(large).run(req('schema')));
 expect(noFit.at(-1)).toMatchObject({ type: 'error', metadata: { code: 'E_RUNTIME_PROMPT_BUDGET', incomplete: true } });
 expect(schemaPayloads).toHaveLength(0);
});

it('uses safe canonical user fallback through cache repair and pressure instead of raw Goal summaries', async () => {
 const { safeText } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-assembler');
 const { writePriorTranscriptCache } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-projection-store');
 const { promptTextDigest } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint');
 const text = 'Review /Users/private/transcripts/secret.txt and C:\\private\\transcript.txt';
 const user = { ...row('user', text), prompt_block: undefined };
 await seed([user, tool('long', 'BODY'.repeat(10000)), tool('recent', 'tail')]);
 const first = await view();
 expect(first.messages[0].content).toBe(safeText(text));
 const cache = (await readPriorTranscriptCache(uid, sid))!;
 cache.blocks[0].text = text; cache.blocks[0].textDigest = promptTextDigest(text);
 await writePriorTranscriptCache(uid, sid, cache);
 const repaired = await view();
 expect(repaired.messages[0].content).toBe(safeText(text));
 const payloads: RuntimeModelRequest[] = [];
 await collect(createRuntimeSessionRunner(deps(payloads)).run(req()));
 const out = JSON.stringify(payloads[0].messages);
 expect(out).not.toContain('/Users/private/transcripts/secret.txt');
 expect(out).not.toContain('C:\\\\private');
 expect(out).not.toContain('Goal:');
 await fs.rm(path.join(root, 'prompt-projections'), { recursive: true, force: true });
 expect(JSON.stringify((await view()).messages)).not.toContain('/Users/private/transcripts/secret.txt');
});


it('treats tool history as a soft pressure trigger, protects recent pairs, and restores a prune read epoch', async () => {
 const payloads: RuntimeModelRequest[] = [];
 let step = 0, currentEpoch = 0;
 const base = deps(payloads, { toolHistoryBudget: { maxChars: 600, headChars: 350, tailChars: 350, keepRecent: 2 } });
 base.toolRunner.catalog = [{ name: 'read_file', summary: 'offline', kind: 'file', parameters: { type: 'object' } }, { name: 'stat_file', summary: 'offline', kind: 'file', parameters: { type: 'object' } }];
 base.toolRunner.beginModelStep = state => { currentEpoch = state.epoch; };
 base.toolRunner.run = async name => ({ content: name === 'read_file' ? 'HEAD'.repeat(500) + 'UNIQUE_LOST_MIDDLE' + 'TAIL'.repeat(1000) : 'small stat',
  ...(name === 'read_file' ? { retrieval: { ref: 'read_file.' + 'a'.repeat(64), sourceVersion: 'a'.repeat(64), sourceStatus: 'complete' as const, sourceIsError: false, sourceUnconfirmed: false, epoch: currentEpoch, kind: 'chunk' as const, cursor: 0, readKey: 'first-key', returnedTokens: 256, nextCursor: 256, truncated: true } } : {}) });
 base.modelAdapter = { async *stream(input) {
  payloads.push(structuredClone(input));
  if (step === 0) yield { type: 'tool_call', call: { id: 'first-read', name: 'read_file', arguments: { path: '/fixture/source.txt' } } };
  else if (step <= 2) {
   // This exceeds the soft threshold but is still the recent working set.
   expect(JSON.stringify(input.messages)).toContain('UNIQUE_LOST_MIDDLE');
   yield { type: 'tool_call', call: { id: `stat-${step}`, name: 'stat_file', arguments: { path: '/fixture/source.txt' } } };
  } else {
   expect(JSON.stringify(input.messages)).not.toContain('UNIQUE_LOST_MIDDLE');
   expect(restorePromptEpoch(await rows()).epoch).toBe(1);
   yield { type: 'delta', text: 'done' };
  }
  step++; yield { type: 'done' };
 } };
 base.maxToolRounds = 4;
 expect((await collect(createRuntimeSessionRunner(base).run(req()))).at(-1)?.type).toBe('result');
 const state = restorePromptEpoch(await rows());
 expect((await rows()).find(r => r.projection_control)?.projection_control?.reason).toBe('prune');
 expect(state.epoch).toBe(1); expect(state.invalid).toBe(false);
 expect(payloads.every(p => cost(p) <= globalBudget)).toBe(true);
 await fs.rm(path.join(root, 'prompt-projections'), { recursive: true, force: true });
 const restored = await view();
 expect(restored.epoch).toBe(1);
 expect(restored.messages).toEqual([...payloads.at(-1)!.messages!, { role: 'assistant', content: 'done' }]);
 expect((await rows()).filter(r => r.tool?.name === 'read_file')).toHaveLength(1);
});

it('never sends a persistent control as ordinary tail text, even when its role is damaged', async () => {
 const { buildProjectionControl } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-epoch');
 const first = row('user', 'safe explicit input');
 const control = buildProjectionControl([first], { epoch: 0, losses: [] }, { reason: 'legacy_projection', scopeHash: promptScopeHash(req()), losses: [] });
 const damaged = row('user', 'DO_NOT_SEND_CONTROL');
 damaged.projection_control = control;
 const prepared = await preparePriorTranscript(req(), [first, damaged]);
 const frozen = await freezePriorTranscript(prepared);
 expect(frozen.messages).toEqual([{ role: 'user', content: 'safe explicit input' }]);
 expect(prepared.resetReasons).toContain('source_changed');
});

it('keeps the durable omission receipt and sent retry view on one authorization snapshot', async () => {
 await seed([tool('private', 'PRIVATE_RETRY_BODY')]);
 const payloads: RuntimeModelRequest[] = []; let visible = true, attempt = 0;
 const base = deps(payloads, { maxModelRetries: 1 });
 base.toolRunner.authorizeHistorySources = async sources => {
  const allowed = visible ? sources.map(s => s.rawIndex) : [];
  // Toggle again after this snapshot; a later check must not silently change
  // the just-persisted epoch's omission contract before the model dispatch.
  if (!visible) visible = true;
  return { allowed, denied: [] };
 };
 base.modelAdapter = { async *stream(input) {
  payloads.push(structuredClone(input));
  if (attempt++ === 0) { visible = false; yield { type: 'error', code: 'provider_network', message: 'offline retry' }; }
  else {
   const state = restorePromptEpoch(await rows());
   const omitted = state.projection!.omittedRawIndices.includes(0);
   expect(JSON.stringify(input.messages).includes('PRIVATE_RETRY_BODY')).toBe(!omitted);
   yield { type: 'delta', text: 'fresh reply' };
  }
  yield { type: 'done' };
 } };
 expect((await collect(createRuntimeSessionRunner(base).run(req()))).at(-1)?.type).toBe('result');
 expect(payloads).toHaveLength(2);
});


it('preserves source failure and unconfirmed provenance separately from successful retrieval execution', async () => {
 const retrieval = { ref: 'call_connector_tool.' + 'a'.repeat(64), sourceVersion: 'a'.repeat(64), sourceStatus: 'incomplete' as const, sourceIsError: true, sourceUnconfirmed: true, epoch: 0, kind: 'chunk' as const, cursor: 0, readKey: 'descendant', returnedTokens: 20, nextCursor: 20, truncated: true };
 await seed([tool('origin', 'failed original', { name: 'call_connector_tool', result: { content: 'failed original', isError: true, persistedOutput: { ref: retrieval.ref, path: '/fixture/stored', size: 20, sourceStatus: 'incomplete' }, execution: { outcome: 'unknown', reasonCode: 'connector_dispatch_unconfirmed' } } }),
  tool('child', 'successful chunk of failed source', { name: 'tool_result_read_chunk', result: { content: 'successful chunk of failed source', isError: false, retrieval } }), tool('huge', 'BODY'.repeat(10000)), tool('recent', 'tail')]);
 const payloads: RuntimeModelRequest[] = []; await collect(createRuntimeSessionRunner(deps(payloads)).run(req()));
 const facts = JSON.parse(payloads[0].messages!.find(m => m.content.startsWith('## Runtime checkpoint facts'))!.content.split('\n').slice(1).join('\n'));
 expect(facts.find((f: { callId: string }) => f.callId === 'origin')).toMatchObject({ status: 'unknown', isError: true, sourceStatus: 'incomplete', sourceIsError: true, sourceUnconfirmed: true });
 expect(facts.find((f: { callId: string }) => f.callId === 'child')).toMatchObject({ status: 'received', isError: false, sourceStatus: 'incomplete', sourceIsError: true, sourceUnconfirmed: true, retrieval });
 expect(cost(payloads[0])).toBeLessThanOrEqual(globalBudget);
 await fs.rm(path.join(root, 'prompt-projections'), { recursive: true, force: true });
 expect((await view()).messages).toEqual([...payloads[0].messages!, { role: 'assistant', content: 'ok' }]);
});

it('quality P1 quarantines unproven generated tail after a no-tool prefix rewrite and cache-deleted restarts', async () => {
 await seed([row('assistant', 'OLD_PROSE'.repeat(5000))]);
 const payloads: RuntimeModelRequest[] = [];
 const secret = 'PRIVATE_ENVELOPE_WITHOUT_TOOL';
 const first = deps(payloads, {
  contextAssembler: () => ({ textSections: [{ id: 'private', text: secret }], fileRefs: [], diagnostics: { inputContextCount: 1, inputAttachmentCount: 0, truncated: false } }),
  modelAdapter: { async *stream(input) { payloads.push(structuredClone(input)); yield { type: 'delta', text: `Assistant repeats ${secret}` }; yield { type: 'done' }; } },
 });
 expect((await collect(createRuntimeSessionRunner(first).run(req('private-envelope')))).at(-1)?.type).toBe('result');
 const original = await rows();
 const coverage = restorePromptEpoch(original).replacement!.coverage;
 const tailIndex = original.findIndex(r => r.role === 'assistant' && r.request_id === req('private-envelope').requestId);
 expect(tailIndex).toBeGreaterThanOrEqual(coverage.throughRawRecord);
 expect(original[tailIndex].prompt_block!.sourceRecordIds).toEqual([]);
 expect(original.some(r => r.tool)).toBe(false);
 expect(JSON.stringify(payloads[0].messages)).toContain(secret);
 const file = path.join(root, 'raw.jsonl');
 const lines = (await fs.readFile(file, 'utf8')).trimEnd().split('\n');
 const changed = JSON.parse(lines[1]); changed.created_at = 'rewritten-prefix'; lines[1] = JSON.stringify(changed);
 await fs.writeFile(file, lines.join('\n') + '\n');
 const rewritten = await fs.readFile(file, 'utf8');
 const recovered: RuntimeModelRequest[] = [];
 await fs.rm(path.join(root, 'prompt-projections'), { recursive: true, force: true });
 expect((await collect(createRuntimeSessionRunner(deps(recovered)).run(req('repair')))).at(-1)?.type).toBe('result');
 expect(JSON.stringify(recovered[0].messages)).not.toContain(secret);
 const repaired = restorePromptEpoch(await rows());
 expect(repaired.invalid).toBe(false);
 expect(repaired.projection!.invalidatedRawIndices).toContain(tailIndex);
 expect(recovered[0].messages!.some(m => m.content === req('private-envelope').task)).toBe(true);
 const epoch = repaired.epoch;
 await fs.rm(path.join(root, 'prompt-projections'), { recursive: true, force: true });
 expect((await collect(createRuntimeSessionRunner(deps(recovered)).run(req('repair-reload')))).at(-1)?.type).toBe('result');
 expect(JSON.stringify(recovered[1].messages)).not.toContain(secret);
 expect(restorePromptEpoch(await rows()).epoch).toBe(epoch);
 expect((await fs.readFile(file, 'utf8')).startsWith(rewritten)).toBe(true);
 expect((await rows())[tailIndex].content).toContain(secret); // raw evidence remains
});

it('quality P2 keeps identical observations at different raw coordinates stable through real retries and reader dedup', async () => {
 const { createHash } = await import('node:crypto');
 const { createRuntimeResultTools } = await import('../../../../../src/main/features/cogseed_runtime/kernel/tools/result-tools');
 const body = 'HEAD'.repeat(400) + 'IDENTICAL_MIDDLE' + 'TAIL'.repeat(600);
 const ref = 'read_file.' + 'b'.repeat(64);
 const sourceVersion = createHash('sha256').update(body).digest('hex');
 const authority = { sourceVersion, sourceStatus: 'complete' as const, sourceIsError: false, sourceUnconfirmed: false };
 await fs.writeFile(path.join(root, ref + '.txt'), body);
 const reader = createRuntimeResultTools({ toolResultsDir: root, authorize: async () => authority });
 const duplicate = tool('same-call', body, { result: { content: body, persistedOutput: { ref, sourceVersion, sourceStatus: 'complete', path: path.join(root, ref + '.txt'), size: body.length } } });
 await seed([duplicate, structuredClone(duplicate)]);
 const payloads: RuntimeModelRequest[] = [], epochs: number[] = [];
 const reads: Awaited<ReturnType<typeof reader.run>>[] = [];
 const base = deps(payloads, { maxModelRetries: 2, toolHistoryBudget: { maxChars: 600, headChars: 64, tailChars: 32, keepRecent: 1 } });
 base.modelAdapter = { async *stream(input) {
  payloads.push(structuredClone(input));
  const state = restorePromptEpoch(await rows()); epochs.push(state.epoch);
  reader.beginModelStep({ epoch: state.epoch, evidence: [{ ref, ...authority }], restoredReads: [] });
  reads.push(await reader.run('tool_result_read_chunk', { ref, cursor: 0, maxTokens: 256 }));
  if (payloads.length < 3) yield { type: 'error', code: 'provider_network', message: 'offline retry without history append' };
  else yield { type: 'delta', text: 'done' };
  yield { type: 'done' };
 } };
 expect((await collect(createRuntimeSessionRunner(base).run(req('identical-retry')))).at(-1)?.type).toBe('result');
 expect(payloads).toHaveLength(3);
 expect(payloads[1].messages).toEqual(payloads[0].messages);
 expect(payloads[2].messages).toEqual(payloads[0].messages);
 expect(epochs).toEqual([1, 1, 1]);
 expect(reads[0].retrieval?.epoch).toBe(1);
 for (const read of reads.slice(1)) {
  expect(read.isError).toBe(true); expect(read.content).toContain('E_RESULT_CHUNK_ALREADY_READ'); expect(read.retrieval).toBeUndefined();
 }
 const raw = await rows();
 expect(raw.filter(r => r.projection_control)).toHaveLength(1);
 expect(restorePromptEpoch(raw).losses.some(loss => loss.rawIndex === 0)).toBe(true);
 expect(restorePromptEpoch(raw).losses.some(loss => loss.rawIndex === 1)).toBe(false);
 expect(raw.filter(r => r.tool).map(r => r.tool)).toEqual([duplicate.tool, duplicate.tool]);
});

it('quality P2 current representation survives withdraw enable and new observation across cache-deleted restarts', async () => {
 const bodyB = 'B_HEAD'.repeat(200) + 'B_FULL_MIDDLE' + 'B_TAIL'.repeat(200);
 const bodyA = 'A_HEAD'.repeat(200) + 'A_FULL_MIDDLE' + 'A_TAIL'.repeat(200);
 const bodyC = 'C_HEAD'.repeat(200) + 'C_FULL_MIDDLE' + 'C_TAIL'.repeat(200);
 await seed([tool('B', bodyB), tool('A', bodyA)]);
 const payloads: RuntimeModelRequest[] = [];
 let enabled = true;
 const options = (): RuntimeExecutionLoopDeps => {
  const base = deps(payloads, { toolHistoryBudget: { maxChars: 600, headChars: 64, tailChars: 32, keepRecent: 1 } });
  base.toolRunner.authorizeHistorySources = async sources => ({ allowed: sources.filter(s => enabled || s.rawIndex !== 1).map(s => s.rawIndex), denied: [] });
  return base;
 };
 const deleteCache = () => fs.rm(path.join(root, 'prompt-projections'), { recursive: true, force: true });
 await collect(createRuntimeSessionRunner(options()).run(req('state-initial')));
 expect(JSON.stringify(payloads.at(-1)!.messages)).not.toContain('B_FULL_MIDDLE');
 expect(JSON.stringify(payloads.at(-1)!.messages)).toContain('A_FULL_MIDDLE');
 const firstEpoch = restorePromptEpoch(await rows()).epoch;
 enabled = false; await deleteCache();
 await collect(createRuntimeSessionRunner(options()).run(req('state-withdraw')));
 expect(JSON.stringify(payloads.at(-1)!.messages)).not.toContain('A_FULL_MIDDLE');
 expect(restorePromptEpoch(await rows()).losses).toContainEqual({ rawIndex: 1, retainedChars: 0 });
 enabled = true; await deleteCache();
 await collect(createRuntimeSessionRunner(options()).run(req('state-enable')));
 const enabledState = restorePromptEpoch(await rows());
 expect(enabledState.epoch).toBeGreaterThan(firstEpoch);
 expect(enabledState.losses).toContainEqual({ rawIndex: 1, retainedChars: 0 });
 const enabledA = enabledState.replacement!.recordMessages!.find(r => r.rawIndex === 1)!;
 expect(enabledState.replacement!.messages[enabledA.messageIndex].content).toContain('A_FULL_MIDDLE');
 expect(JSON.stringify(payloads.at(-1)!.messages)).toContain('A_FULL_MIDDLE');
 expect(JSON.stringify(payloads.at(-1)!.messages)).not.toContain('B_FULL_MIDDLE');
 const beforeAppend = await fs.readFile(path.join(root, 'raw.jsonl'), 'utf8');
 await deleteCache();
 const withC = options(); let step = 0;
 withC.toolRunner.catalog = [{ name: 'read_file', summary: 'offline fixture', kind: 'file', parameters: { type: 'object' } }];
 withC.toolRunner.run = async () => ({ content: bodyC });
 withC.modelAdapter = { async *stream(input) {
  payloads.push(structuredClone(input));
  if (step++ === 0) yield { type: 'tool_call', call: { id: 'C', name: 'read_file', arguments: { path: '/fixture/source.txt' } } };
  else yield { type: 'delta', text: 'C accepted' };
  yield { type: 'done' };
 } };
 const events = await collect(createRuntimeSessionRunner(withC).run(req('state-new-observation')));
 expect(events.at(-1)?.type).toBe('result');
 const afterC = payloads.at(-1)!;
 expect(cost(afterC)).toBeLessThan(globalBudget); // hard cap is not what forced the excerpt
 expect(JSON.stringify(afterC.messages)).not.toContain('A_FULL_MIDDLE');
 expect(JSON.stringify(afterC.messages)).toContain('C_FULL_MIDDLE');
 const compacted = restorePromptEpoch(await rows());
 expect(compacted.epoch).toBe(enabledState.epoch + 1);
 const current = compacted.replacement!;
 const a = current.recordMessages!.find(r => r.rawIndex === 1)!;
 expect(current.messages[a.messageIndex].content).not.toContain('A_FULL_MIDDLE');
 await deleteCache();
 const beforeRestart = await view();
 await collect(createRuntimeSessionRunner(options()).run(req('state-final-restart')));
 expect(restorePromptEpoch(await rows()).epoch).toBe(compacted.epoch);
 expect(payloads.at(-1)!.messages!.slice(0, beforeRestart.messages.length)).toEqual(beforeRestart.messages);
 expect(JSON.stringify(payloads.at(-1)!.messages)).not.toContain('A_FULL_MIDDLE');
 expect((await fs.readFile(path.join(root, 'raw.jsonl'), 'utf8')).startsWith(beforeAppend)).toBe(true);
 // Old controls lack the optional map. Recover their view without migrating
 // an epoch, then prove the final identical-candidate guard still applies.
 const legacyRows = await rows();
 const latestControl = legacyRows.map(r => !!r.projection_control).lastIndexOf(true);
 delete legacyRows[latestControl].projection_control!.replacement!.recordMessages;
 const file = path.join(root, 'raw.jsonl');
 const lines = (await fs.readFile(file, 'utf8')).trimEnd().split('\n');
 lines[latestControl + 1] = JSON.stringify(legacyRows[latestControl]);
 await fs.writeFile(file, lines.join('\n') + '\n');
 await deleteCache();
 const legacy = await preparePriorTranscript(req('legacy-map'), await rows());
 expect(legacy.replacement!.recordMessages).toBeUndefined();
 expect(legacy.checkpointEpoch).toBe(compacted.epoch);
 const legacyView = await freezePriorTranscript(legacy);
 const { buildPressureCheckpoint } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint');
 expect(buildPressureCheckpoint({ rawRecords: await rows(), records: legacy.replayRecords, rawIndices: legacy.replayRawIndices,
  messages: legacyView.messages, previousReplacement: legacy.replacement, scopeHash: legacy.scopeHash,
  requestId: req('legacy-map').requestId, system: afterC.systemPrompt!, tools: afterC.tools, maxChars: globalBudget,
  historyBudget: { maxChars: 600, headChars: 64, tailChars: 32, keepRecent: 1 } })).toBeNull();
});
