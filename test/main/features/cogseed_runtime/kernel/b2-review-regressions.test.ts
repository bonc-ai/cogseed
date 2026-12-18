/** Offline review regressions: real JSONL/authorizer/runner and local ability reads, scripted model only. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as paths from '../../../../../src/main/paths';
import { createRuntimeSessionRunner } from '../../../../../src/main/features/cogseed_runtime/kernel/session-runner';
import { appendNativeSessionRecord, createNativeRuntimeSession, readNativeRuntimeSession, type NativeRuntimeTurnRecord } from '../../../../../src/main/features/cogseed_runtime/kernel/session-store';
import { DEFAULT_RUNTIME_TOOL_POLICY } from '../../../../../src/main/features/cogseed_runtime/kernel/config';
import { getRuntimeToolCatalog } from '../../../../../src/main/features/cogseed_runtime/kernel/tools/catalog';
import { promptScopeHash } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint';
import { finalizePromptBlock, promptRecordDigest } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-transcript';
import { authorizeRuntimeHistorySources, authorizeRuntimeResultSource, authorizeRuntimeResultRecord } from '../../../../../src/main/features/cogseed_backend/result-source-authorization';
import type { RuntimeKernelRequest } from '../../../../../src/main/features/cogseed_runtime/kernel/types';
import type { RuntimeModelRequest } from '../../../../../src/main/features/cogseed_runtime/kernel/model-adapter';
const owner = vi.hoisted(() => ({ live: true, agentId: undefined as string | undefined, commander: true, workflow: false }));
vi.mock('../../../../../src/main/features/cogseed_backend/task-store', async importOriginal => ({
 ...await importOriginal<typeof import('../../../../../src/main/features/cogseed_backend/task-store')>(),
 readCogSeedTaskByRequestId: async () => owner.live ? { taskId: 'cogseed-task-review', task: 'fixture', sessionId: 'session', runtimeSessionId: 'mruntime-review', agentId: owner.agentId } : null,
}));
vi.mock('../../../../../src/main/features/cogseed_backend/session-store', async importOriginal => ({
 ...await importOriginal<typeof import('../../../../../src/main/features/cogseed_backend/session-store')>(),
 readCogSeedSession: async () => ({ ownerId: 'review', lifecycleState: 'active', runtimeSessionId: 'mruntime-review', activeTaskId: 'cogseed-task-review', sessionKind: owner.commander ? 'commander' : 'agent', actorRole: owner.commander ? 'commander' : 'agent', actorId: owner.commander ? 'commander' : 'agent' }),
}));
vi.mock('../../../../../src/main/features/cogseed_backend/coordinator', async importOriginal => ({
 ...await importOriginal<typeof import('../../../../../src/main/features/cogseed_backend/coordinator')>(),
 readCogSeedCoordination: async () => owner.workflow ? { workflowRunId: 'fixture' } : null,
}));
vi.mock('../../../../../src/main/features/cogseed_backend/runtime-tool-policy', async importOriginal => ({
 ...await importOriginal<typeof import('../../../../../src/main/features/cogseed_backend/runtime-tool-policy')>(),
 isA2AReceptionRequest: async () => false,
}));
vi.mock('../../../../../src/main/features/cogseed_runtime/kernel/metrics-store', () => ({ appendRuntimeRoundMetric: async () => {}, appendRuntimeToolMetric: async () => {} }));
vi.mock('../../../../../src/main/features/kstar/step-comparison', () => ({ appendStepComparison: async () => {} }));
vi.mock('../../../../../src/main/features/meeting_kb_precipitate', () => ({ precipitatePublishedOutputs: async (_uid: string, _cid: string, files: string[]) => files.map(absPath => ({ absPath, added: ['fixture-copy'], skipped: [], failed: [] })) }));
let root: string;
let req: RuntimeKernelRequest;
const uid = 'review', sid = 'mruntime-review';
async function collect(stream: AsyncIterable<any>) { const out = []; for await (const event of stream) out.push(event); return out; }
const contextAssembler = () => ({ textSections: [], fileRefs: [], diagnostics: { inputContextCount: 0, inputAttachmentCount: 0, truncated: false } });
beforeEach(async () => {
 owner.live = true; owner.agentId = undefined; owner.commander = true; owner.workflow = false;
 root = await fs.mkdtemp(path.join(os.tmpdir(), 'b2-review-'));
 vi.spyOn(paths, 'cogseedRuntimeRoot').mockReturnValue(root);
 vi.spyOn(paths, 'cogseedRuntimeSessionFile').mockReturnValue(path.join(root, 'raw.jsonl'));
 req = { userId: uid, runtimeSessionId: sid, requestId: 'req-review', task: 'Continue', context: [], attachments: [], readOnlyRoots: [root], writableRoots: [root], toolPolicy: { ...DEFAULT_RUNTIME_TOOL_POLICY, fileWrite: 'explicit_writable_roots' }, capabilities: [], allowedSkillIds: [], skillVersionPins: [], executionKind: 'cogseed-native' };
});
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); await fs.rm(paths.userOntologyDir(uid), { recursive: true, force: true }); });
async function seedOntologyTaskQueryReceipt(input: Record<string, unknown>): Promise<string> {
 const { createOntologyMd } = await import('../../../../../src/main/features/cognition/ontology-md/store');
 await createOntologyMd(uid, { id: 'review-fixture', title: 'ACCEPTED_ontology_task_query', description: 'fixture', scope: 'personal', access: 'task' });
 const { currentRuntimeOntologyMdResult, deriveRuntimeTaskScope } = await import('../../../../../src/main/features/cogseed_backend/cognition-query-host-adapter');
 const derived = await deriveRuntimeTaskScope({ userId: uid, requestId: req.requestId, runtimeSessionId: req.runtimeSessionId, readOnlyRoots: req.readOnlyRoots, writableRoots: req.writableRoots, workingDir: req.workingDir });
 if ('error' in derived) throw new Error('expected valid derived runtime task scope');
 const payload = await currentRuntimeOntologyMdResult(input, derived);
 if (!payload) throw new Error('expected ontology-md query payload');
 return JSON.stringify(payload);
}
async function seedAbilityRead() {
 const { createOntologyMd, mutateOntologyMd } = await import('../../../../../src/main/features/cognition/ontology-md/store');
 const { safeMdReadRefId } = await import('../../../../../src/main/features/cognition/ontology-md/ref-id');
 const id = 'review-ability';
 await createOntologyMd(uid, { id, title: 'Review fixture', scope: 'personal', access: 'task' });
 const doc = await mutateOntologyMd(uid, id, { kind: 'upsertEntity', name: 'Review policy', entityType: 'Policy', summary: 'ACCEPTED_search_ability_assets' });
 const [entity] = doc.parsed.entities;
 return { assetIds: [safeMdReadRefId('entity', id, entity.name, entity.anchorId)] };
}
function row(name: string, input: Record<string, unknown>, requestId = req.requestId, content = `ACCEPTED_${name}`): NativeRuntimeTurnRecord {
 return { type: 'turn', role: 'tool', request_id: requestId, created_at: 'fixed', prompt_scope_hash: promptScopeHash(req), content, tool: { name, input, result: { content } } };
}
async function script(name: string, input: Record<string, unknown>, revoke = false, content = `ACCEPTED_${name}`) {
 const payloads: RuntimeModelRequest[] = []; let effects = 0; const inputForCall = input;
 const events = await collect(createRuntimeSessionRunner({ maxToolRounds: 3, maxModelRetries: 1, contextAssembler, memoryProvider: () => '',
  toolRunner: { catalog: getRuntimeToolCatalog(), authorizeHistorySources: sources => authorizeRuntimeHistorySources(uid, req, sources), async run() {
   effects++;
   if (revoke) owner.live = false;
   if (name === 'search_ability_assets') {
    // Only the host may mint a page bound to the current scope and corpus.
    const { runCognitionQueryHostTool } = await import('../../../../../src/main/features/cogseed_backend/cognition-query-host-adapter');
    const result = await runCognitionQueryHostTool(name, input, req);
    if (result.isError) throw new Error(result.content);
    content = result.content;
   }
   return { content, persistedOutput: { ref: name + '.' + 'b'.repeat(64), path: '/ignored', size: 20 } };
  } },
  modelAdapter: { async *stream(input) { payloads.push(structuredClone(input)); if (payloads.length === 1) yield { type: 'tool_call', call: { id: 'effect', name, arguments: inputForCall } }; else yield { type: 'delta', text: 'done' }; yield { type: 'done' }; } },
 }).run(req));
 return { payloads, effects, events };
}
it.each(['publish_outputs', 'office_read', 'office_create', 'office_edit', 'office_render', 'browser_open', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_screenshot', 'ontology_task_query', 'ontology_graph_read', 'search_ability_assets', 'ontology_projection_apply', 'search_mate_kb', 'read_mate_kb', 'messaging_list_targets', 'messaging_send', 'p3394_send', 'cogseed_delegate', 'cogseed_join', 'cogseed_tasks', 'cogseed_cancel', 'cogseed_retry_step', 'cogseed_skip_step', 'cogseed_resume_workflow', 'cogseed_workflow'])('keeps an accepted %s receipt in the next actual payload without repeating the effect', async name => {
 owner.workflow = true;
 const reads = name === 'search_ability_assets'
  ? vi.spyOn(await import('../../../../../src/main/features/recall/agent-read-accounting'), 'recordAssetAgentReads') : undefined;
 const input = name === 'search_ability_assets' ? await seedAbilityRead() : name === 'publish_outputs' ? { paths: [] } : name.startsWith('office_') ? { path: path.join(root, 'out.docx') } : name === 'ontology_projection_apply' ? { record_path: path.join(root, 'meeting.json') } : name === 'browser_open' ? { url: 'https://example.com/' } : name === 'read_mate_kb' ? { source_id: 'fixture-source' } : name === 'ontology_task_query' ? { query: 'fixture' } : {};
 const content = name === 'ontology_task_query' ? await seedOntologyTaskQueryReceipt(input) : `ACCEPTED_${name}`;
 const result = await script(name, input, false, content);
 expect(result.events.at(-1)?.type).toBe('result');
 expect(result.payloads[1]?.messages?.map(m => m.content).join('\n')).toContain(`ACCEPTED_${name}`);
 expect(result.effects).toBe(1);
 if (reads) expect(reads).toHaveBeenCalledTimes(1);
 if (name !== 'office_read') expect(await authorizeRuntimeResultSource(uid, req, name + '.' + 'b'.repeat(64))).toBeNull();
});
it.each(['unknown_receipt', 'office_create'])('stops before another model call when current necessary %s cannot be proven', async name => {
 const result = await script(name, { path: '/outside/out.docx' }, name === 'office_create');
 expect(result.events.at(-1)).toMatchObject({ type: 'error', metadata: { code: 'runtime_current_receipt_authorization_required' } });
 expect(result.payloads).toHaveLength(1);
 expect(result.effects).toBe(1);
 const rows = (await readNativeRuntimeSession(uid, sid)).records;
 expect(rows.some(r => r.type === 'turn' && r.control?.kind === 'history_reset')).toBe(false);
});
it('admits fresh controlled originals only, never cross-request, retrieval descendants or ordinary refs', async () => {
 await createNativeRuntimeSession(uid, sid, 'fixture');
 const queryInput = { query: 'fixture' };
 const source = row('ontology_task_query', queryInput, req.requestId, await seedOntologyTaskQueryReceipt(queryInput));
 const ref = 'ontology_task_query.' + 'a'.repeat(64);
 source.tool!.result.persistedOutput = { ref, path: '/ignored', size: 20 };
 await appendNativeSessionRecord(uid, sid, source);
 const coordinates = [{ rawIndex: 0, sourceDigest: promptRecordDigest(source) }];
 expect((await authorizeRuntimeHistorySources(uid, req, coordinates))?.allowed).toEqual([0]);
 expect(await authorizeRuntimeResultSource(uid, req, ref)).toBeNull();
 const child = row('tool_result_read_chunk', { ref }); child.tool!.result.isError = true;
 await appendNativeSessionRecord(uid, sid, child);
 expect((await authorizeRuntimeHistorySources(uid, req, [{ rawIndex: 1, sourceDigest: promptRecordDigest(child) }]))?.allowed).toEqual([]);
 expect((await authorizeRuntimeHistorySources(uid, { ...req, requestId: 'req-next' }, coordinates))?.allowed).toEqual([]);
 owner.live = false;
 expect((await authorizeRuntimeHistorySources(uid, req, coordinates))?.allowed).toEqual([]);
});
it.each(['revoked', 'damaged', 'scope'] as const)('sanitizes raw user fallback after %s without rewriting raw bytes', async mode => {
 await createNativeRuntimeSession(uid, sid, 'fixture');
 const source = row('read_file', { path: path.join(root, 'private.txt') }, 'req-old');
 await appendNativeSessionRecord(uid, sid, source);
 const privatePaths = [String.raw`/Users/PRIVATE/person.txt`, String.raw`C:\PRIVATE\person.txt`, String.raw`\\PRIVATE\share\person.txt`, '/private/data/u/cloud/chats/private.jsonl'];
 const original = `Read these paths:\n${privatePaths.join('\n')}`;
 const user = finalizePromptBlock({ type: 'turn', role: 'user', request_id: 'req-old', created_at: 'fixed', prompt_scope_hash: promptScopeHash(req), content: original }, { role: 'user', content: 'FIRST_SAFE_ENVELOPE PRIVATE_CONTEXT' }, [0]);
 if (mode === 'damaged') user.prompt_block!.sourceDigest = '0'.repeat(64);
 await appendNativeSessionRecord(uid, sid, user);
 const rawFile = path.join(root, 'raw.jsonl'), before = await fs.readFile(rawFile, 'utf8');
 const { preparePriorTranscript, freezePriorTranscript } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-projection-store');
 const next = mode === 'scope' ? { ...req, readOnlyRoots: [] } : req;
 const prepared = await preparePriorTranscript(next, [source, user], async () => mode === 'revoked' ? { allowed: [], denied: [{ rawIndex: 0, reason: 'source_unavailable' }] } : { allowed: [0], denied: [] });
 const text = (await freezePriorTranscript(prepared)).messages.map(m => m.content).join('\n');
 expect(text).not.toContain('PRIVATE');
 expect(text).toContain('[redacted-absolute-path]');
 expect(text).not.toContain('private.jsonl');
 expect(await fs.readFile(rawFile, 'utf8')).toBe(before);
 const payloads: RuntimeModelRequest[] = [];
 const events = await collect(createRuntimeSessionRunner({ maxToolRounds: 1, contextAssembler, memoryProvider: () => '',
  toolRunner: { catalog: [], async run() { return { content: '' }; }, authorizeHistorySources: async () => mode === 'revoked' ? { allowed: [], denied: [{ rawIndex: 0, reason: 'source_unavailable' as const }] } : { allowed: [0], denied: [] } },
  modelAdapter: { async *stream(input) { payloads.push(structuredClone(input)); yield { type: 'delta', text: 'done' }; yield { type: 'done' }; } },
 }).run(next));
 expect(events.at(-1)?.type).toBe('result');
 for (const privatePath of privatePaths) expect(payloads[0].messages?.map(m => m.content).join('\n')).not.toContain(privatePath);
 expect((await fs.readFile(rawFile, 'utf8')).startsWith(before)).toBe(true);
});
it('discards an old derived cache containing an unsafe legacy user fallback', async () => {
 const { preparePriorTranscript, freezePriorTranscript, writePriorTranscriptCache } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-projection-store');
 const { PROMPT_RENDERER_VERSION, promptTextDigest, rawPromptSourceDigest } = await import('../../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint');
 const user: NativeRuntimeTurnRecord = { type: 'turn', role: 'user', request_id: 'req-old', created_at: 'fixed', content: '/Users/PRIVATE/file.txt' };
 await writePriorTranscriptCache(uid, sid, { rendererVersion: PROMPT_RENDERER_VERSION, scopeHash: promptScopeHash(req), rawCursor: 1, sourceDigest: rawPromptSourceDigest([user]), blocks: [{ index: 0, rawIndex: 0, digest: promptRecordDigest(user), text: user.content, textDigest: promptTextDigest(user.content) }] });
 const prepared = await preparePriorTranscript(req, [user]);
 expect((await freezePriorTranscript(prepared)).messages[0].content).not.toContain('PRIVATE');
});
it.each(['path', 'actor', 'capability', 'workflow', 'publication', 'screenshot', 'unknown'] as const)('does not admit a name alone when %s proof fails', async mode => {
 await createNativeRuntimeSession(uid, sid, 'fixture');
 const name = mode === 'capability' ? 'messaging_send' : mode === 'workflow' ? 'cogseed_workflow' : mode === 'publication' ? 'publish_outputs' : mode === 'screenshot' ? 'browser_screenshot' : mode === 'unknown' ? 'unknown_receipt' : 'office_create';
 const source = row(name, mode === 'publication' ? { paths: [path.join(root, 'not-written.txt')] } : { path: mode === 'path' ? '/outside/out.docx' : mode === 'screenshot' ? '/outside/out.png' : path.join(root, 'out.docx') });
 if (mode === 'actor') owner.agentId = 'other';
 if (mode === 'capability') owner.commander = false;
 await appendNativeSessionRecord(uid, sid, source);
 expect((await authorizeRuntimeHistorySources(uid, req, [{ rawIndex: 0, sourceDigest: promptRecordDigest(source) }]))?.allowed).toEqual([]);
});
it('replays a nonempty publication proven by prior writes without granting ordinary ref reads', async () => {
 await createNativeRuntimeSession(uid, sid, 'fixture');
 const file = path.join(root, 'out.docx');
 const written = row('office_create', { path: file });
 await appendNativeSessionRecord(uid, sid, written);
 const source = row('publish_outputs', { paths: [file] });
 const ref = 'publish_outputs.' + 'a'.repeat(64);
 source.tool!.result.persistedOutput = { ref, path: '/ignored', size: 20 };
 await appendNativeSessionRecord(uid, sid, source);
 expect((await authorizeRuntimeHistorySources(uid, req, [{ rawIndex: 1, sourceDigest: promptRecordDigest(source) }]))?.allowed).toEqual([1]);
 expect(await authorizeRuntimeResultSource(uid, req, ref)).toBeNull();
});

it('keeps the actual publication receipt after owning normalization of whitespace and mixed duplicate paths', async () => {
 const { runPublishRuntimeOutputs } = await import('../../../../../src/main/features/cogseed_backend/publish-runtime-outputs');
 req = { ...req, workingDir: root };
 const file = path.join(root, 'out.docx');
 await fs.writeFile(file, 'offline fixture');
 await createNativeRuntimeSession(uid, sid, 'fixture');
 await appendNativeSessionRecord(uid, sid, row('write_file', { path: file }, 'req-write'));
 // First 50 inputs normalize to one real path. The tail is ignored by owning
 // admission; raw inputs themselves are not the published source set.
 const input = { paths: [`  ${file}  `, 7, ' ', null, file, '  ./out.docx  ', ...Array(44).fill(file), '/outside/ignored.docx'] };
 const payloads: RuntimeModelRequest[] = []; let publication: { content: string; isError?: boolean } | undefined, calls = 0;
 const events = await collect(createRuntimeSessionRunner({ maxToolRounds: 3, contextAssembler, memoryProvider: () => '',
  toolRunner: { catalog: getRuntimeToolCatalog(), authorizeHistorySources: sources => authorizeRuntimeHistorySources(uid, req, sources), async run() {
   calls++;
   publication = await runPublishRuntimeOutputs({ userId: uid, requestId: req.requestId, runtimeSessionId: sid, workingDir: root, writableRoots: [root], input });
   return publication;
  } },
  modelAdapter: { async *stream(payload) { payloads.push(structuredClone(payload)); if (payloads.length === 1) yield { type: 'tool_call', call: { id: 'publication', name: 'publish_outputs', arguments: input } }; else yield { type: 'delta', text: 'done' }; yield { type: 'done' }; } },
 }).run(req));
 expect(publication?.isError).not.toBe(true);
 expect(JSON.parse(publication!.content)).toMatchObject({ published: 1, requested: 1, results: [{ path: file, status: 'added' }] });
 expect(events.at(-1)?.type).toBe('result');
 expect(payloads[1]?.messages?.map(m => m.content).join('\n')).toContain(publication!.content);
 expect(calls).toBe(1);
 const stored = (await readNativeRuntimeSession(uid, sid)).records.filter((r): r is NativeRuntimeTurnRecord => r.type === 'turn');
 const receipt = stored.find(r => r.tool?.name === 'publish_outputs')!;
 expect(await authorizeRuntimeResultRecord(uid, req, receipt, stored)).toBeNull();
});
