import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import * as paths from '../../../../src/main/paths';
import { createRuntimeToolRunner } from '../../../../src/main/features/cogseed_runtime/kernel/tools/runner';
import { authorizeRuntimeResultSource } from '../../../../src/main/features/cogseed_backend/result-source-authorization';
import * as sessions from '../../../../src/main/features/cogseed_runtime/kernel/session-store';
import { promptScopeHash } from '../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint';
import type { RuntimeKernelRequest } from '../../../../src/main/features/cogseed_runtime/kernel/types';
import type { NativeRuntimeTurnRecord } from '../../../../src/main/features/cogseed_runtime/kernel/session-store';
const state = vi.hoisted(() => ({ visible: true, desktop: true, native: true }));
vi.mock('../../../../src/main/features/connectors/tools-adapter', () => ({ resolveVisibleConnectors: async () => state.visible ? [{ instance: { id: 'fixture-connector' }, tools: [{ name: 'lookup' }] }] : [] }));
vi.mock('../../../../src/main/features/connectors/manager', () => ({ listInstances: () => state.desktop ? [{ id: 'fixture-connector' }] : [] }));
vi.mock('../../../../src/main/features/connectors/catalog', () => ({ findCatalogEntry: () => undefined }));
vi.mock('../../../../src/main/features/cogseed_backend/connector-store', () => ({ readCogSeedConnectorSourceMetadata: async () => ({ status: state.native ? 'connected' : 'disconnected', enabledSubtools: ['lookup'], toolsCache: [{ name: 'lookup' }] }) }));
const ref = 'call_connector_tool.' + 'a'.repeat(64);
const request: RuntimeKernelRequest = { userId: 'fixture', requestId: 'req-fixture', runtimeSessionId: 'mruntime-fixture', task: '', context: [], attachments: [], readOnlyRoots: ['/tmp/allowed'], writableRoots: [], toolPolicy: { fileRead: 'explicit_roots', fileWrite: 'none', shell: 'none', skillRun: 'none', network: 'none', connectors: 'enabled' }, capabilities: [], executionKind: 'cogseed-native', allowedSkillIds: [], skillVersionPins: [] };
function origin(name = 'call_connector_tool', input: Record<string, unknown> = { connector_id: 'fixture-connector', tool_name: 'lookup', arguments: {} }): NativeRuntimeTurnRecord {
 return { type: 'turn', role: 'tool', request_id: 'req-earlier', content: 'not authority', created_at: 'now', prompt_scope_hash: promptScopeHash(request), tool: { name, input, result: { content: '', persistedOutput: { ref, path: '/ignored', size: 1, sourceVersion: 'b'.repeat(64), sourceStatus: 'complete' } } } };
}
let rows: NativeRuntimeTurnRecord[];
beforeEach(() => { vi.restoreAllMocks(); state.visible = state.desktop = state.native = true; rows = [origin()]; vi.spyOn(sessions, 'readNativeRuntimeSession').mockImplementation(async () => ({ header: {} as never, records: rows })); });
describe('host authoritative result source', () => {
 it('uses bound identity and original structured receipts, never prose or provider path', async () => {
  expect(await authorizeRuntimeResultSource('other', request, ref)).toBeNull();
  expect(await authorizeRuntimeResultSource('fixture', request, ref)).toMatchObject({ sourceStatus: 'complete' });
  rows = [{ ...origin(), tool: undefined, content: ref }];
  expect(await authorizeRuntimeResultSource('fixture', request, ref)).toBeNull();
 });
 it('rechecks desktop visibility every read at the same scope and prevents native fallback', async () => {
  expect(await authorizeRuntimeResultSource('fixture', request, ref)).not.toBeNull();
  state.visible = false;
  expect(await authorizeRuntimeResultSource('fixture', request, ref)).toBeNull();
  state.desktop = false;
  expect(await authorizeRuntimeResultSource('fixture', { ...request, agentId: 'worker' }, ref)).toBeNull();
  expect(await authorizeRuntimeResultSource('fixture', request, ref)).not.toBeNull();
  state.native = false;
  expect(await authorizeRuntimeResultSource('fixture', request, ref)).toBeNull();
 });
 it('enforces the owning native capability scope without accepting it from model fields', async () => {
  state.visible = state.desktop = false;
  const scope = { userId: 'fixture', allowedConnectorIds: ['fixture-connector'], allowedConnectorTools: { 'fixture-connector': ['lookup'] } };
  expect(await authorizeRuntimeResultSource('fixture', request, ref, scope)).not.toBeNull();
  for (const denied of [{ ...scope, userId: 'other' }, { ...scope, allowedConnectorIds: [] }, { ...scope, allowedConnectorTools: { 'fixture-connector': [] } }]) {
   expect(await authorizeRuntimeResultSource('fixture', request, ref, denied)).toBeNull();
  }
 });
 it('conservatively combines all same-ref flags and permissions', async () => {
  const unknown = origin(); unknown.tool!.result.persistedOutput!.sourceStatus = 'unknown'; unknown.tool!.result.isError = true;
  const incomplete = origin(); incomplete.tool!.result.persistedOutput!.sourceStatus = 'incomplete'; incomplete.tool!.result.execution = { outcome: 'unknown', reasonCode: 'runtime_tool_timeout' };
  rows.push(unknown, incomplete);
  expect(await authorizeRuntimeResultSource('fixture', request, ref)).toMatchObject({ sourceStatus: 'incomplete', sourceIsError: true, sourceUnconfirmed: true });
  rows.push(origin('unrecognized_host_tool'));
  expect(await authorizeRuntimeResultSource('fixture', request, ref)).toBeNull();
 });
 it('checks exact current file roots and refuses unproven shell/skill scopes', async () => {
  rows = [origin('read_file', { path: '/tmp/allowed/source.txt' })];
  expect(await authorizeRuntimeResultSource('fixture', request, ref)).not.toBeNull();
  expect(await authorizeRuntimeResultSource('fixture', { ...request, readOnlyRoots: [] }, ref)).toBeNull();
  for (const name of ['bash', 'run_skill']) { rows = [origin(name)]; expect(await authorizeRuntimeResultSource('fixture', request, ref)).toBeNull(); }
 });
 it('continues an all-policy ordinary file result outside roots while rejecting protected sources', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'a3-all-source-'));
  try {
   const allowedRoot = path.join(root, 'allowed');
   const outside = path.join(root, 'outside.txt');
   const store = path.join(root, 'results');
   fs.mkdirSync(store); fs.writeFileSync(outside, 'ordinary source');
   const body = 'outside authorized result';
   fs.writeFileSync(path.join(store, ref + '.txt'), body);
   vi.spyOn(paths, 'cogseedRuntimeSessionToolResultsDir').mockReturnValue(store);
   vi.spyOn(paths, 'userCognitionDir').mockReturnValue(path.join(root, 'cognition'));
   vi.spyOn(paths, 'userMemoryDir').mockReturnValue(path.join(root, 'memory'));
   vi.spyOn(paths, 'userCloudConfigDir').mockReturnValue(path.join(root, 'config'));
   vi.spyOn(paths, 'userCloudRoot').mockReturnValue(path.join(root, 'cloud'));
   const current = { ...request, readOnlyRoots: [allowedRoot], toolPolicy: { ...request.toolPolicy, fileRead: 'all' as const } };
   rows = [origin('read_file', { path: outside })];
   rows[0].tool!.result.persistedOutput!.sourceVersion = createHash('sha256').update(body).digest('hex');
   const authority = await authorizeRuntimeResultSource('fixture', current, ref);
   expect(authority).not.toBeNull();
   const runner = createRuntimeToolRunner({ userId: 'fixture', requestId: current.requestId, runtimeSessionId: current.runtimeSessionId,
    allowedRoots: current.readOnlyRoots, toolPolicy: current.toolPolicy,
    authorizeResultSource: ref => authorizeRuntimeResultSource('fixture', current, ref) });
   runner.beginModelStep!({ epoch: 0, evidence: [{ ref, ...authority! }], restoredReads: [] });
   expect((await runner.run('tool_result_read_chunk', { ref, cursor: 0 })).content).toContain(body);
   expect(await authorizeRuntimeResultSource('fixture', { ...current, toolPolicy: { ...current.toolPolicy, fileRead: 'explicit_roots' } }, ref)).toBeNull();
   const protectedPaths = ['cognition/secret.txt', 'memory/secret.txt', 'config/secret.json', 'cloud/recall/secret.txt', 'local/cogseed_runtime/sessions/private.jsonl'];
   for (const target of protectedPaths) {
    rows[0].tool!.input.path = path.join(root, target);
    expect(await authorizeRuntimeResultSource('fixture', current, ref)).toBeNull();
   }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
 });
 it('recursively traces retrieval descendants and denies governed cognition and cycles', async () => {
  const childRef = 'tool_result_read_chunk.' + 'c'.repeat(64);
  const child = origin('tool_result_read_chunk', { ref, cursor: 0 }); child.tool!.result.persistedOutput!.ref = childRef;
  child.tool!.result.retrieval = { ref, sourceVersion: 'b'.repeat(64), epoch: 0, readKey: 'opaque', kind: 'chunk', sourceStatus: 'complete', sourceIsError: false, sourceUnconfirmed: false };
  rows.push(child);
  expect(await authorizeRuntimeResultSource('fixture', request, childRef)).not.toBeNull();
  for (const name of ['cognition_ontology_query', 'ontology_task_query', 'search_ability_assets', 'ontology_graph_read']) { rows[0] = origin(name); expect(await authorizeRuntimeResultSource('fixture', request, childRef)).toBeNull(); }
  child.tool!.result.retrieval!.ref = childRef; rows = [child];
  expect(await authorizeRuntimeResultSource('fixture', request, childRef)).toBeNull();
 });
});
