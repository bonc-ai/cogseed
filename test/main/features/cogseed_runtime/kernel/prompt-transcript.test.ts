/** B2 offline contracts: real append/reload, scripted model, temporary storage. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as paths from '../../../../../src/main/paths';
import { createRuntimeSessionRunner } from '../../../../../src/main/features/cogseed_runtime/kernel/session-runner';
import { readNativeRuntimeSession, type NativeRuntimeTurnRecord } from '../../../../../src/main/features/cogseed_runtime/kernel/session-store';
import { DEFAULT_RUNTIME_TOOL_POLICY } from '../../../../../src/main/features/cogseed_runtime/kernel/config';
import { getRuntimeToolCatalog } from '../../../../../src/main/features/cogseed_runtime/kernel/tools/catalog';
import type { RuntimeKernelEvent, RuntimeKernelRequest } from '../../../../../src/main/features/cogseed_runtime/kernel/types';
import type { RuntimeModelRequest } from '../../../../../src/main/features/cogseed_runtime/kernel/model-adapter';
const liveConnector = vi.hoisted(() => ({ enabled: true }));
vi.mock('../../../../../src/main/features/connectors/tools-adapter', () => ({ resolveVisibleConnectors: async () => liveConnector.enabled ? [{ instance: { id: 'desktop' }, tools: [{ name: 'lookup' }] }] : [] }));
vi.mock('../../../../../src/main/features/connectors/manager', () => ({ listInstances: () => [{ id: 'desktop' }] }));
vi.mock('../../../../../src/main/features/connectors/catalog', () => ({ findCatalogEntry: () => undefined }));
vi.mock('../../../../../src/main/features/cogseed_runtime/kernel/metrics-store', () => ({ appendRuntimeRoundMetric: async () => {}, appendRuntimeToolMetric: async () => {} }));
vi.mock('../../../../../src/main/features/kstar/step-comparison', () => ({ appendStepComparison: async () => {} }));
let root: string;
const uid = 'b2-fixture', sid = 'mruntime-b2';
const request = (id: string): RuntimeKernelRequest => ({ userId: uid, runtimeSessionId: sid, requestId: `req-${id}`, task: `Continue ${id}`, context: [], attachments: [], readOnlyRoots: [], writableRoots: [], toolPolicy: DEFAULT_RUNTIME_TOOL_POLICY, capabilities: [], allowedSkillIds: [], skillVersionPins: [], executionKind: 'cogseed-native' });
const contextAssembler = () => ({ textSections: [{ id: 'explicit', text: 'ACTUAL_SAFE_CONTEXT' }], fileRefs: [], diagnostics: { inputContextCount: 1, inputAttachmentCount: 0, truncated: false } });
async function collect(stream: AsyncIterable<RuntimeKernelEvent>) { const out = []; for await (const e of stream) out.push(e); return out; }
async function rows() { return (await readNativeRuntimeSession(uid, sid)).records.filter((r): r is NativeRuntimeTurnRecord => r.type === 'turn'); }
beforeEach(async () => { liveConnector.enabled = true; root = await fs.mkdtemp(path.join(os.tmpdir(), 'b2-prompt-')); vi.spyOn(paths, 'cogseedRuntimeRoot').mockReturnValue(root); vi.spyOn(paths, 'cogseedRuntimeSessionFile').mockReturnValue(path.join(root, 'raw.jsonl')); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

describe('first canonical prompt snapshots', () => {
 it('preserves actual sent messages across tools and a fresh session runner without rewriting raw history', async () => {
  const payloads: RuntimeModelRequest[] = []; let step = 0;
  const deps = { maxToolRounds: 3, contextAssembler, memoryProvider: () => '', toolRunner: { catalog: getRuntimeToolCatalog(), async run() { return { content: 'CAP_RESULT', correction: { docId: 'd', sourceHash: 'h', state: 'scanned' as const } }; } },
   modelAdapter: { async *stream(input: RuntimeModelRequest) { payloads.push(structuredClone(input)); if (step++ < 2) yield { type: 'tool_call' as const, call: { id: `actual-${step}`, name: 'stat_file', arguments: { path: '/fixture' } } }; else yield { type: 'delta' as const, text: 'accepted reply' }; yield { type: 'done' as const }; } } };
  expect((await collect(createRuntimeSessionRunner(deps).run(request('one')))).at(-1)?.type).toBe('result');
  expect(payloads[0].messages).toEqual(expect.any(Array));
  expect(payloads[0].messages![0].content).toContain('ACTUAL_SAFE_CONTEXT');
  expect(payloads[1].messages?.slice(0, payloads[0].messages!.length)).toEqual(payloads[0].messages);
  const firstMessages = payloads.at(-1)!.messages!;
  const raw = await rows();
  expect(raw.find(r => r.role === 'user')?.prompt_block?.message).toEqual(payloads[0].messages![0]);
  expect(raw.filter(r => r.role === 'tool').every(r => r.prompt_block?.message.content.includes('actual-'))).toBe(true);
  const originalFile = path.join(root, 'raw.jsonl'), originalBeforeReplay = await fs.readFile(originalFile, 'utf8');
  // A read-only replay itself must not backfill old rows.
  const { preparePriorTranscript, freezePriorTranscript } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-projection-store');
  const prepared = await preparePriorTranscript(request('two'), raw);
  const replay = await freezePriorTranscript(prepared);
  expect(replay.messages).toEqual([...firstMessages, { role: 'assistant', content: 'accepted reply' }]);
  expect(await fs.readFile(originalFile, 'utf8')).toBe(originalBeforeReplay);
  await collect(createRuntimeSessionRunner(deps).run(request('two')));
  const nextMessages = payloads.at(-1)!.messages!;
  expect(nextMessages.slice(0, firstMessages.length)).toEqual(firstMessages);
  expect(nextMessages.at(-1)?.content).toContain('Continue two');
  expect(JSON.stringify(nextMessages)).not.toContain('Previous execution');
 });
 it('persists empty response retry controls and replays them after restart', async () => {
  const payloads: RuntimeModelRequest[] = []; let step = 0;
  const deps = { maxToolRounds: 3, contextAssembler, memoryProvider: () => '', toolRunner: { catalog: [], async run() { return { content: '' }; } }, modelAdapter: { async *stream(input: RuntimeModelRequest) { payloads.push(structuredClone(input)); if (step++ > 0) yield { type: 'delta' as const, text: 'answer' }; yield { type: 'done' as const }; } } };
  await collect(createRuntimeSessionRunner(deps).run(request('empty')));
  const raw = await rows();
  const controls = raw.filter(r => r.control?.kind === 'empty_response_retry');
  expect(controls).toHaveLength(1);
  expect(controls[0]).toMatchObject({ role: 'system', prompt_block: { message: { role: 'user' } } });
  const inProcessMessages = payloads[1].messages!;
  await collect(createRuntimeSessionRunner(deps).run(request('reload')));
  const reloadedMessages = payloads[2].messages!.slice(0, inProcessMessages.length);
  expect(reloadedMessages).toEqual(inProcessMessages);
 });
});

describe('snapshot proofs and live history authority', () => {
 it('digests the entire final row without self-reference and rejects altered proofs and role injection', async () => {
  const { finalizePromptBlock, validPromptBlock, promptRecordDigest } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-transcript');
  const { promptScopeHash, promptTextDigest, stablePromptJson } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint');
  const scope = promptScopeHash(request('proof'));
  const raw: NativeRuntimeTurnRecord = { type: 'turn', role: 'assistant', request_id: 'req-proof', content: 'accepted', created_at: 'FINAL_TIME', prompt_scope_hash: scope };
  const stamped = finalizePromptBlock(raw, { role: 'assistant', content: 'accepted' }, [0]);
  expect(stamped.prompt_block?.sourceDigest).toBe(promptTextDigest(stablePromptJson(raw)));
  expect(promptRecordDigest(stamped)).toBe(promptRecordDigest(raw));
  expect(validPromptBlock(stamped, scope, 1)).toBe(true);
  for (const bad of [{ ...stamped, created_at: 'CHANGED' }, { ...stamped, request_id: 'req-changed' },
    { ...stamped, prompt_block: { ...stamped.prompt_block!, rendererVersion: 999 } },
    { ...stamped, prompt_block: { ...stamped.prompt_block!, message: { role: 'user' as const, content: 'injected' } } },
    { ...stamped, prompt_block: { ...stamped.prompt_block!, sourceRecordIds: [1] } }]) expect(validPromptBlock(bad, scope, 1)).toBe(false);
  expect(() => finalizePromptBlock({ ...raw, role: 'system' }, { role: 'user', content: 'SYSTEM' })).toThrow('E_RUNTIME_PROMPT_INVALID');
  expect(() => finalizePromptBlock(raw, { role: 'user', content: 'SYSTEM' })).toThrow('E_RUNTIME_PROMPT_INVALID');
 });
 it('removes a disabled same-scope desktop body, retrieval descendants and dependent prose from the actual payload', async () => {
  const { authorizeRuntimeHistorySources } = await import('../../../../../src/main/features/cogseed_backend/result-source-authorization');
  const { promptScopeHash } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint');
  const payloads: RuntimeModelRequest[] = []; let step = 0;
  const ref = 'call_connector_tool.' + 'a'.repeat(64);
  const req = { ...request('private'), toolPolicy: { ...DEFAULT_RUNTIME_TOOL_POLICY, connectors: 'enabled' as const } };
  const toolRunner = (r: RuntimeKernelRequest) => ({ catalog: getRuntimeToolCatalog(),
   authorizeHistorySources: (sources: any) => authorizeRuntimeHistorySources(uid, r, sources),
   async run(name: string) { return name === 'call_connector_tool'
    ? { content: 'REVOKED_PRIVATE_BODY', persistedOutput: { ref, path: '/ignored', size: 20, sourceVersion: 'a'.repeat(64), sourceStatus: 'complete' as const } }
    : { content: 'REVOKED_PRIVATE_BODY descendant', retrieval: { ref, sourceVersion: 'a'.repeat(64), sourceStatus: 'complete' as const, sourceIsError: false, sourceUnconfirmed: false, epoch: 0, kind: 'chunk' as const, cursor: 0, readKey: 'fixture', returnedTokens: 10, nextCursor: null, truncated: false } }; },
  });
  const modelAdapter = { async *stream(input: RuntimeModelRequest) { payloads.push(structuredClone(input)); const n = step++;
    if (n === 0) yield { type: 'tool_call' as const, call: { id: 'origin', name: 'call_connector_tool', arguments: { connector_id: 'desktop', tool_name: 'lookup', arguments: {} } } };
    else if (n === 1) yield { type: 'tool_call' as const, call: { id: 'child', name: 'tool_result_read_chunk', arguments: { ref, cursor: 0 } } };
    else yield { type: 'delta' as const, text: n === 2 ? 'REVOKED_PRIVATE_BODY derived reply' : 'fresh answer' }; yield { type: 'done' as const };
  } };
  const deps = { maxToolRounds: 4, contextAssembler, memoryProvider: () => '', modelAdapter };
  await collect(createRuntimeSessionRunner({ ...deps, toolRunner: toolRunner(req) }).run(req));
  const raw = await rows(), before = await fs.readFile(path.join(root, 'raw.jsonl'), 'utf8');
  const { promptRecordDigest } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-transcript');
  const origin = raw.findIndex(r => r.tool?.name === 'call_connector_tool');
  const forged = await authorizeRuntimeHistorySources(uid, req, [{ rawIndex: origin, sourceDigest: '0'.repeat(64) }]);
  expect(forged).toEqual({ allowed: [], denied: [{ rawIndex: origin, reason: 'record_changed' }] });
  const next = { ...req, requestId: 'req-narrowed' };
  expect(promptScopeHash(next)).toBe(promptScopeHash(req));
  liveConnector.enabled = false;
  const events = await collect(createRuntimeSessionRunner({ ...deps, toolRunner: toolRunner(next) }).run(next));
  const narrowedMessages = payloads.at(-1)!.messages!;
  expect(JSON.stringify(narrowedMessages)).not.toContain('REVOKED_PRIVATE_BODY');
  expect(events.find(e => e.type === 'started')?.metadata).toMatchObject({ reason: 'scope_changed' });
  expect((await fs.readFile(path.join(root, 'raw.jsonl'), 'utf8')).startsWith(before)).toBe(true);
  const { restorePromptEpoch } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-epoch');
  const deniedEpoch = restorePromptEpoch(await rows()).epoch;
  await fs.rm(path.join(root, 'prompt-projections'), { recursive: true, force: true });
  const ordinary = { ...next, requestId: 'req-still-narrowed' };
  await collect(createRuntimeSessionRunner({ ...deps, toolRunner: toolRunner(ordinary) }).run(ordinary));
  expect(restorePromptEpoch(await rows()).epoch).toBe(deniedEpoch);
  liveConnector.enabled = true;
  await fs.rm(path.join(root, 'prompt-projections'), { recursive: true, force: true });
  const reenabled = { ...next, requestId: 'req-reenabled' };
  await collect(createRuntimeSessionRunner({ ...deps, toolRunner: toolRunner(reenabled) }).run(reenabled));
  expect(restorePromptEpoch(await rows()).epoch).toBe(deniedEpoch + 1);

 });
});


it('rechecks live sources before a network retry and invalidates a user envelope carrying old private context', async () => {
  const { appendNativeSessionRecord, createNativeRuntimeSession } = await import('../../../../../src/main/features/cogseed_runtime/kernel/session-store');
  const { finalizePromptBlock } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-transcript');
  const { promptScopeHash } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint');
  const { authorizeRuntimeHistorySources } = await import('../../../../../src/main/features/cogseed_backend/result-source-authorization');
  const req = { ...request('retry'), toolPolicy: { ...DEFAULT_RUNTIME_TOOL_POLICY, connectors: 'enabled' as const } };
  await createNativeRuntimeSession(uid, sid, 'header');
  await appendNativeSessionRecord(uid, sid, finalizePromptBlock({ type: 'turn', request_id: 'req-source', role: 'tool', content: 'REVOKED_PRIVATE_BODY', created_at: 'fixed', prompt_scope_hash: promptScopeHash(req), tool: { name: 'call_connector_tool', input: { connector_id: 'desktop', tool_name: 'lookup', arguments: {} }, result: { content: 'REVOKED_PRIVATE_BODY' } } }, { role: 'user', content: '<runtime-tool-call id="legacy" name="call_connector_tool">{"connector_id":"desktop","tool_name":"lookup","arguments":{}}</runtime-tool-call>\n<runtime-tool-result id="legacy" name="call_connector_tool" status="ok">\nREVOKED_PRIVATE_BODY\n</runtime-tool-result>' }));
  const payloads: RuntimeModelRequest[] = []; let attempt = 0;
  const events = await collect(createRuntimeSessionRunner({ maxToolRounds: 2, maxModelRetries: 1, memoryProvider: () => '',
    contextAssembler: () => ({ ...contextAssembler(), textSections: [{ id: 'private', text: 'REVOKED_PRIVATE_BODY in old envelope' }] }),
    toolRunner: { catalog: [], async run() { return { content: '' }; }, authorizeHistorySources: sources => authorizeRuntimeHistorySources(uid, req, sources) },
    modelAdapter: { async *stream(input) { payloads.push(structuredClone(input)); if (attempt++ === 0) { liveConnector.enabled = false; yield { type: 'error', code: 'provider_network', message: 'fixture retry' }; } else yield { type: 'delta', text: 'fresh' }; yield { type: 'done' }; } },
  }).run(req));
  expect(events.at(-1)?.type).toBe('result');
  expect(JSON.stringify(payloads[0].messages)).toContain('REVOKED_PRIVATE_BODY');
  expect(JSON.stringify(payloads[1].messages)).not.toContain('REVOKED_PRIVATE_BODY');
  expect(JSON.stringify(payloads[1].messages)).toContain(req.task);
});

it('stops without another model dispatch when the history bridge is unavailable', async () => {
  const { appendNativeSessionRecord, createNativeRuntimeSession } = await import('../../../../../src/main/features/cogseed_runtime/kernel/session-store');
  const { promptScopeHash } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint');
  const req = request('unavailable');
  await createNativeRuntimeSession(uid, sid, 'header');
  await appendNativeSessionRecord(uid, sid, { type: 'turn', request_id: 'req-source', role: 'tool', content: 'REVOKED_PRIVATE_BODY', created_at: 'fixed', prompt_scope_hash: promptScopeHash(req), tool: { name: 'read_file', input: { path: '/fixture' }, result: { content: 'REVOKED_PRIVATE_BODY' } } });
  let calls = 0;
  const events = await collect(createRuntimeSessionRunner({ maxToolRounds: 2, toolTimeoutMs: 10, contextAssembler, memoryProvider: () => '', toolRunner: { catalog: [], async run() { return { content: '' }; }, async authorizeHistorySources() { return new Promise(() => {}); } }, modelAdapter: { async *stream() { calls++; yield { type: 'done' }; } } }).run(req));
  expect(events.at(-1)).toMatchObject({ type: 'error', metadata: { code: 'runtime_history_authorization_required' } });
  expect(calls).toBe(0);
});

it.each(['cancel', 'error'] as const)('%s: snapshots already accepted prose with hidden metadata removed', async mode => {
 const controller = new AbortController();
 const events = await collect(createRuntimeSessionRunner({ maxToolRounds: 2, contextAssembler, memoryProvider: () => '', toolRunner: { catalog: [], async run() { return { content: '' }; } },
  modelAdapter: { async *stream() { yield { type: 'delta', text: '<context-patch>PRIVATE_HIDDEN</context-patch>accepted partial reply<agent-result status="completed"/>' }; if (mode === 'cancel') controller.abort(); else yield { type: 'error', code: 'provider_server_error', message: 'fixture failure' }; yield { type: 'done' }; } },
 }).run(request('partial'), { signal: controller.signal }));
 expect(events.at(-1)?.type).toBe(mode === 'cancel' ? 'cancelled' : 'error');
 const saved = (await rows()).find(r => r.role === 'assistant');
 expect(saved?.prompt_block?.message).toEqual({ role: 'assistant', content: 'accepted partial reply' });
});

it('does not widen result-read admission when history accepts a scoped summary receipt', async () => {
 const { appendNativeSessionRecord, createNativeRuntimeSession } = await import('../../../../../src/main/features/cogseed_runtime/kernel/session-store');
 const { authorizeRuntimeHistorySources, authorizeRuntimeResultSource } = await import('../../../../../src/main/features/cogseed_backend/result-source-authorization');
 const { promptRecordDigest } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-transcript');
 const { promptScopeHash } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint');
 const req = { ...request('summary'), writableRoots: [root], toolPolicy: { ...DEFAULT_RUNTIME_TOOL_POLICY, fileWrite: 'explicit_writable_roots' as const } };
 const ref = 'write_file.' + 'a'.repeat(64);
 const source: NativeRuntimeTurnRecord = { type: 'turn', role: 'tool', content: 'written receipt', request_id: 'req-write', created_at: 'fixed', prompt_scope_hash: promptScopeHash(req), tool: { name: 'write_file', input: { path: path.join(root, 'written.txt'), content: 'explicit user data' }, result: { content: 'written receipt', persistedOutput: { ref, path: '/ignored', size: 20 } } } };
 await createNativeRuntimeSession(uid, sid, 'header');
 await appendNativeSessionRecord(uid, sid, source);
 expect(await authorizeRuntimeHistorySources(uid, req, [{ rawIndex: 0, sourceDigest: promptRecordDigest(source) }])).toEqual({ allowed: [0], denied: [] });
 expect(await authorizeRuntimeResultSource(uid, req, ref)).toBeNull();
});

it('stops if a current connector receipt is revoked before a retry, without re-executing the tool', async () => {
 const { authorizeRuntimeHistorySources } = await import('../../../../../src/main/features/cogseed_backend/result-source-authorization');
 const req = { ...request('current-retry'), toolPolicy: { ...DEFAULT_RUNTIME_TOOL_POLICY, connectors: 'enabled' as const } };
 let calls = 0, effects = 0;
 const events = await collect(createRuntimeSessionRunner({ maxToolRounds: 3, maxModelRetries: 1, contextAssembler, memoryProvider: () => '',
  toolRunner: { catalog: getRuntimeToolCatalog(), authorizeHistorySources: sources => authorizeRuntimeHistorySources(uid, req, sources), async run() { effects++; return { content: 'REVOKED_PRIVATE_BODY' }; } },
  modelAdapter: { async *stream() { calls++; if (calls === 1) yield { type: 'tool_call', call: { id: 'once', name: 'call_connector_tool', arguments: { connector_id: 'desktop', tool_name: 'lookup', arguments: {} } } }; else { liveConnector.enabled = false; yield { type: 'error', code: 'provider_network', message: 'retry' }; } yield { type: 'done' }; } },
 }).run(req));
 expect(events.at(-1)).toMatchObject({ type: 'error', metadata: { code: 'runtime_current_receipt_authorization_required' } });
 expect(calls).toBe(2);
 expect(effects).toBe(1);
 expect((await rows()).some(r => r.control?.kind === 'history_reset')).toBe(false);
});
