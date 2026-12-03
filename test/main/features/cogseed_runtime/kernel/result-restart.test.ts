/** Offline A3 integration: real session/cap/runner/reader, fixed model events.
 * Every write is under a temporary root; no provider or source tool is called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as paths from '../../../../../src/main/paths';
import { createRuntimeSessionRunner } from '../../../../../src/main/features/cogseed_runtime/kernel/session-runner';
import { createRuntimeToolRunner } from '../../../../../src/main/features/cogseed_runtime/kernel/tools/runner';
import { createNativeRuntimeSession, appendNativeSessionRecord, readNativeRuntimeSession, type NativeRuntimeTurnRecord } from '../../../../../src/main/features/cogseed_runtime/kernel/session-store';
import { promptScopeHash } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint';
import { restorePromptEpoch } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-epoch';
import { authorizeRuntimeResultSource, authorizeRuntimeHistorySources } from '../../../../../src/main/features/cogseed_backend/result-source-authorization';
import { capToolResult } from '../../../../../src/main/util/tool-result-cap';
import { DEFAULT_RUNTIME_TOOL_POLICY } from '../../../../../src/main/features/cogseed_runtime/kernel/config';
import type { RuntimeKernelRequest, RuntimeKernelEvent } from '../../../../../src/main/features/cogseed_runtime/kernel/types';
vi.mock('../../../../../src/main/features/cogseed_runtime/kernel/metrics-store', () => ({ appendRuntimeRoundMetric: async () => {}, appendRuntimeToolMetric: async () => {} }));
vi.mock('../../../../../src/main/features/kstar/step-comparison', () => ({ appendStepComparison: async () => {} }));
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'a3-restart-')); vi.spyOn(paths, 'cogseedRuntimeRoot').mockReturnValue(root); vi.spyOn(paths, 'cogseedRuntimeSessionFile').mockReturnValue(path.join(root, 'session.jsonl')); vi.spyOn(paths, 'cogseedRuntimeSessionToolResultsDir').mockReturnValue(path.join(root, 'results')); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
async function collect(stream: AsyncIterable<RuntimeKernelEvent>) { const events: RuntimeKernelEvent[] = []; for await (const event of stream) events.push(event); return events; }
async function rawRows() { return (await readNativeRuntimeSession('fixture', 'mruntime-restart')).records.filter((r): r is NativeRuntimeTurnRecord => r.type === 'turn'); }
describe('durable result-read lifecycle', () => {
 it('reads, compacts, rereads and restores duplicate protection in a new owning runner', async () => {
  const request: RuntimeKernelRequest = { userId: 'fixture', requestId: 'req-first', runtimeSessionId: 'mruntime-restart', task: 'read fixture', context: [], attachments: [], readOnlyRoots: [root], writableRoots: [], toolPolicy: { ...DEFAULT_RUNTIME_TOOL_POLICY, fileRead: 'explicit_roots' }, capabilities: [], executionKind: 'cogseed-native', allowedSkillIds: [], skillVersionPins: [] };
  fs.writeFileSync(path.join(root, 'source.txt'), 'source');
  const original = capToolResult('read_file', { content: 'bounded fixture result '.repeat(5000) }, { state: {} } as never, { toolResultsDir: path.join(root, 'results'), maxInlineTokens: 100 });
  const ref = original.persistedOutput!.ref;
  await createNativeRuntimeSession('fixture', request.runtimeSessionId, 'fixed');
  await appendNativeSessionRecord('fixture', request.runtimeSessionId, { type: 'turn', request_id: 'req-origin', role: 'tool', content: original.content, tool: { name: 'read_file', input: { path: path.join(root, 'source.txt') }, result: original }, created_at: 'fixed', prompt_scope_hash: promptScopeHash(request) });
  function toolRunner(req: RuntimeKernelRequest) { return createRuntimeToolRunner({ userId: req.userId, requestId: req.requestId, runtimeSessionId: req.runtimeSessionId, allowedRoots: [root], toolPolicy: req.toolPolicy, authorizeResultSource: ref => authorizeRuntimeResultSource('fixture', req, ref), authorizeHistorySources: sources => authorizeRuntimeHistorySources('fixture', req, sources) }); }
  const actual = toolRunner(request); let round = 0;
  const first = createRuntimeSessionRunner({ maxToolRounds: 5, contextAssembler: () => ({ textSections: [], fileRefs: [], diagnostics: { inputContextCount: 0, inputAttachmentCount: 0, truncated: false } }), memoryProvider: () => '',
   toolHistoryBudget: { maxChars: 600, headChars: 100, tailChars: 100, keepRecent: 2 },
   toolRunner: { ...actual, run: (name, input, opts) => name === 'stat_file' ? Promise.resolve({ content: 'ok' }) : actual.run(name, input, opts) },
   modelAdapter: { async *stream(input) { expect(input.systemPrompt ?? '').not.toContain('projection_control'); const step = round++; if (step < 4) yield { type: 'tool_call', call: { id: String(step), name: step === 0 || step === 3 ? 'tool_result_read_chunk' : 'stat_file', arguments: step === 0 || step === 3 ? { ref, cursor: 0, maxTokens: 256 } : { path: path.join(root, 'source.txt') } } }; else yield { type: 'delta', text: 'done' }; yield { type: 'done' }; } },
  });
  const events = await collect(first.run(request));
  expect(events.filter(e => e.type === 'tool_result' && e.metadata?.name === 'tool_result_read_chunk').map(e => e.metadata?.isError)).toEqual([false, false]);
  const rows = await rawRows();
  // Legacy migration, then source and first chunk leave the recent set in separate rounds.
  expect(rows.flatMap(r => r.projection_control ? [r.projection_control.reason] : [])).toEqual(['legacy_projection', 'prune', 'prune']);
  expect(restorePromptEpoch(rows)).toMatchObject({ epoch: 3, invalid: false });
  const reads = rows.flatMap(row => row.tool?.result.retrieval ?? []);
  expect(reads.map(read => read.epoch)).toEqual([1, 3]);
  expect(reads[1].readKey).not.toBe(reads[0].readKey);
  const beforeRestart = fs.readFileSync(path.join(root, 'session.jsonl'), 'utf8');
  // Derived caches are disposable; losing one must not migrate the same legacy raw row again.
  fs.rmSync(path.join(root, 'prompt-projections'), { recursive: true, force: true });
  const next = { ...request, requestId: 'req-restart' }; let nextRound = 0;
  const restart = createRuntimeSessionRunner({ maxToolRounds: 2, toolRunner: toolRunner(next), contextAssembler: () => ({ textSections: [], fileRefs: [], diagnostics: { inputContextCount: 0, inputAttachmentCount: 0, truncated: false } }), memoryProvider: () => '',
   modelAdapter: { async *stream() { if (nextRound++ === 0) yield { type: 'tool_call', call: { id: 'again', name: 'tool_result_read_chunk', arguments: { ref, cursor: 0 } } }; else yield { type: 'delta', text: 'done' }; yield { type: 'done' }; } },
  });
  const resumed = await collect(restart.run(next));
  expect(resumed.find(e => e.type === 'tool_result')?.text).toContain('E_RESULT_CHUNK_ALREADY_READ');
  expect(restorePromptEpoch(await rawRows()).epoch).toBe(3);
  expect(fs.readFileSync(path.join(root, 'session.jsonl'), 'utf8').startsWith(beforeRestart)).toBe(true);
 });
});
