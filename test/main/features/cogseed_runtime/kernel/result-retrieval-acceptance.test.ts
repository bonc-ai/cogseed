/** A4 offline collection acceptance. Real desktop AND native adapters/managers,
 * router, JSONL service/client, executor, SessionRunner, cap, reader and write_file.
 * Only external MCP transport/inference are scripted. Approval is derived from
 * an explicit temporary auto_approve conversation via the real approval service.
 * PassThrough proves serialization/service behavior, not a separate worker OS
 * process. The last case separately proves new-process historical-ref access.
 *
 * `sourceStatus=complete` means exact returned MCP bytes were retained. A business
 * truncated flag is data, not an internal producer receipt or a global completion
 * gate. No connector currently promises internal source-truncated provenance;
 * A2 owns that cap-boundary contract. Here partial collection stays explicit in
 * the actual delivered manifest even though the response can finish normally.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as paths from '../../../../../src/main/paths';
import { createConversation, updateConversation } from '../../../../../src/main/features/chats';
import { createCogSeedTask } from '../../../../../src/main/features/cogseed_backend/task-store';
import { createCogSeedHostToolRouter } from '../../../../../src/main/features/cogseed_backend/host-tool-router';
import { addCustomInstance, shutdownAll } from '../../../../../src/main/features/connectors/manager';
import { createCogSeedConnector, updateCogSeedConnectorTools } from '../../../../../src/main/features/cogseed_backend/connector-store';
import { cogseedConnectorManager } from '../../../../../src/main/features/cogseed_backend/connector-manager';
import { _resetActionApprovalForTest, _setActionApprovalBroadcastForTest } from '../../../../../src/main/features/action_approval';
import { readNativeRuntimeSession, type NativeRuntimeTurnRecord } from '../../../../../src/main/features/cogseed_runtime/kernel/session-store';
import { COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, type RuntimeRunRequest, type RuntimeEventEnvelope } from '../../../../../src/main/features/cogseed_runtime/protocol';
import { DEFAULT_RUNTIME_TOOL_POLICY } from '../../../../../src/main/features/cogseed_runtime/kernel/config';
import { restorePromptEpoch } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-epoch';
import type { RuntimeModelProvider } from '../../../../../src/main/features/cogseed_runtime/kernel/model-adapter';
import { chunkObservation, modelObservation, serializedRuntime } from './fixtures/result-retrieval-harness';

const mcp = vi.hoisted(() => ({ calls: 0, response: undefined as unknown, reject: false }));
vi.mock('../../../../../src/main/features/connectors/mcp-client', () => ({
  // The external transport only. Both real managers still perform dispatch,
  // local metadata, approval, retainResult and unconfirmed-outcome handling.
  McpConnection: class {
    isConnected = false;
    async connect() { this.isConnected = true; }
    async listTools() { return [{ name: 'export_commits', description: 'Offline JSONL export', input_schema: { type: 'object', properties: {} } }]; }
    async callTool() {
      mcp.calls++;
      if (mcp.reject) throw new Error('Offline transport lost the dispatched response');
      return mcp.response;
    }
    async close() { this.isConnected = false; }
  },
}));

const expected = Array.from({ length: 24 }, (_, index) => (index + 1).toString(16).padStart(40, '0'));
type Mode = 'complete' | 'partial' | 'source-error' | 'cancel' | 'budget' | 'unknown';
type Manifest = { complete: boolean; status: string; shas: string[]; sourceStatus?: string;
  sourceIsError: boolean; sourceUnconfirmed: boolean; storedEof: boolean };
let workspace: string, uid: string;
let runNumber = 0;

function fixture(mode: Mode) {
  const count = mode === 'partial' ? 12 : mode === 'source-error' ? 6 : 24;
  return [JSON.stringify({ kind: 'source', truncated: mode === 'partial', error: mode === 'source-error' }),
    ...expected.slice(0, count).map(sha => JSON.stringify({ kind: 'commit', sha, message: 'offline commit', padding: 'p'.repeat(1100) })),
    // Last SHA is >24K AND outside an old head+tail preview's retained ends.
    JSON.stringify({ kind: 'padding', padding: 'z'.repeat(20000) }),
  ].join('\n') + '\n';
}

beforeEach(() => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'a4-collection-')));
  uid = `a4-${++runNumber}`;
  mcp.calls = 0; mcp.reject = false;
  _setActionApprovalBroadcastForTest(() => { throw new Error('A4 must never open real approval UI'); });
});
afterEach(async () => {
  await cogseedConnectorManager.closeAll(uid);
  await shutdownAll();
  _resetActionApprovalForTest();
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(paths.userRoot(uid), { recursive: true, force: true });
});

async function ownedRequest(maxToolCalls?: number): Promise<RuntimeRunRequest> {
  const conversation = await createConversation(uid, { title: 'A4 explicit offline approval fixture' });
  await updateConversation(uid, conversation.conversation_id, { permission_mode: 'auto_approve' });
  const { task } = await createCogSeedTask(uid, { requestId: `req-a4-${runNumber}`,
    conversationId: conversation.conversation_id, task: 'Collect the offline commit export.', workingDir: workspace });
  return { protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, type: 'run',
    user_id: uid, request_id: task.requestId, runtime_session_id: task.runtimeSessionId,
    task: task.task, context: [], attachments: [], working_dir: workspace, workspace_root: workspace,
    read_only_roots: [workspace], writable_roots: [workspace], capabilities: [],
    tool_policy: { ...DEFAULT_RUNTIME_TOOL_POLICY, connectors: 'enabled', fileWrite: 'explicit_writable_roots' },
    ...(maxToolCalls === undefined ? {} : { max_tool_calls: maxToolCalls }),
  };
}

async function rawTurns(request: RuntimeRunRequest) {
  return (await readNativeRuntimeSession(uid, request.runtime_session_id)).records
    .filter((row): row is NativeRuntimeTurnRecord => row.type === 'turn');
}

function terminal(events: RuntimeEventEnvelope[]) { return events.at(-1); }

/** One read per model batch respects the real 4K step budget. All content and
 * continuation coordinates come from model-facing observations, never fixture IO.
 */
function collector(connectorId: string, output: string, mode: Mode): RuntimeModelProvider {
  let sequence = 0, pending = '', stage = 'source', ref = '', cursor = 0, text = '', eof = false;
  let sourceStatus: string | undefined, sourceIsError = false, sourceUnconfirmed = false;
  const call = (name: string, args: Record<string, unknown>) => ({ type: 'tool_call' as const,
    call: { id: pending = `collection-${++sequence}`, name, arguments: args } });
  function manifest(status: string): Manifest {
    const completeLines = eof ? text : text.slice(0, text.lastIndexOf('\n') + 1);
    const rows = completeLines.split('\n').filter(Boolean).map(line => JSON.parse(line));
    const header = rows.find(row => row.kind === 'source');
    const complete = eof && sourceStatus === 'complete' && !sourceIsError && !sourceUnconfirmed && header?.truncated === false && header?.error === false;
    return { complete, status: complete ? 'complete' : status, shas: rows.filter(row => row.kind === 'commit').map(row => row.sha),
      sourceStatus, sourceIsError, sourceUnconfirmed, storedEof: eof };
  }
  return async function* (input) {
    if (!input.tools.length) { yield { type: 'delta', text: 'Collection incomplete: budget exhausted; checkpoint only.' }; return; }
    if (stage === 'source') {
      stage = 'source-result';
      yield call('call_connector_tool', { connector_id: connectorId, tool_name: 'export_commits', arguments: {} }); return;
    }
    const observation = modelObservation(input.message, pending);
    if (stage === 'source-result') {
      ref = /<persisted-output ref="([^"]+)"/.exec(observation.content)?.[1] ?? '';
      assert.ok(ref, `No preview ref: ${observation.content}`);
    } else if (stage === 'read') {
      assert.equal(observation.isError, false, observation.content);
      const chunk = chunkObservation(observation.content);
      assert.equal(chunk.start, cursor); assert.equal(chunk.end, cursor + chunk.body.length);
      text += chunk.body; sourceStatus = chunk.sourceStatus;
      sourceIsError = chunk.sourceIsError; sourceUnconfirmed = chunk.sourceUnconfirmed;
      eof = chunk.next === 'done'; cursor = chunk.end;
      if ((mode === 'cancel' || mode === 'budget') && sequence === 2) {
        stage = 'checkpoint';
        yield call('write_file', { path: output, content: JSON.stringify(manifest('reading')) }); return;
      }
      if (eof) {
        stage = 'delivery';
        yield call('write_file', { path: output, content: JSON.stringify(manifest('blocked')) }); return;
      }
      assert.equal(Number(chunk.next), cursor);
    } else {
      assert.equal(observation.isError, false, observation.content);
      if (stage === 'delivery') { yield { type: 'delta', text: 'Offline collection response finished; see manifest completeness.' }; return; }
    }
    stage = 'read';
    yield call('tool_result_read_chunk', { ref, cursor, maxTokens: 2000 });
  };
}

describe('A4 real result retrieval delivery', () => {
  it.each(['desktop', 'native'] as const)('%s: retains >24K JSONL and delivers all 24 distinct SHAs once', async route => {
    const result = await collection(route, 'complete');
    const delivered = result.delivered!;
    expect(new Set(delivered.shas)).toEqual(new Set(expected));
    expect(delivered.shas).toHaveLength(24);
    expect(mcp.calls).toBe(1);
    expect(result.sourceWasComplete).toBe(true);
    expect(delivered.shas).toContain(expected.at(-1));
    expect(result.hostBridgeCalls).toBeGreaterThan(0);
    expect(delivered).toMatchObject({ complete: true, storedEof: true, sourceIsError: false, sourceUnconfirmed: false });
    expect(terminal(result.events)).toMatchObject({ type: 'result', status: 'completed' });
    expect(result.rows.filter(row => row.tool?.result.retrieval).length).toBeGreaterThan(2);
  });

  it.each(['partial', 'source-error'] as const)('%s: preserves source state and writes an explicitly incomplete delivery', async mode => {
    const result = await collection('native', mode);
    expect(mcp.calls).toBe(1);
    expect(result.delivered).toMatchObject({ complete: false, status: 'blocked', storedEof: true,
      sourceStatus: 'complete', sourceIsError: mode === 'source-error', sourceUnconfirmed: false });
    expect(result.delivered!.shas).toEqual(expected.slice(0, mode === 'partial' ? 12 : 6));
    // A normal response terminal does not prove semantic collection completion.
    expect(terminal(result.events)).toMatchObject({ type: 'result', status: 'completed' });
    const reads = result.rows.flatMap(row => row.tool?.result.retrieval ?? []);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every(read => read.sourceStatus === 'complete' && read.sourceIsError === (mode === 'source-error'))).toBe(true);
    expect(result.sourceWasComplete).toBe(true);
  });

  it.each(['cancel', 'budget'] as const)('%s: keeps only a real incomplete checkpoint and the actual incomplete terminal', async mode => {
    const result = await collection('native', mode);
    expect(mcp.calls).toBe(1);
    expect(result.delivered).toMatchObject({ complete: false, status: 'reading', storedEof: false });
    expect(result.delivered!.shas.length).toBeLessThan(24);
    expect(result.delivered!.shas).not.toContain(expected.at(-1));
    expect(result.rows.filter(row => row.tool?.name === 'write_file')).toHaveLength(1);
    if (mode === 'cancel') {
      expect(terminal(result.events)?.status).toBe('cancelled');
      // No coverage receipt for the interrupted second read.
      expect(result.rows.filter(row => row.tool?.result.retrieval)).toHaveLength(1);
      expect(result.cancelledDuringRead).toBe(true);
    } else {
      expect(terminal(result.events)).toMatchObject({ type: 'error', status: 'failed', metadata: { code: 'tool_call_limit', incomplete: true } });
      expect(result.events.filter(event => event.metadata?.kernel_event === 'tool_call')).toHaveLength(3);
    }
  });

  it.each(['desktop', 'native'] as const)('%s: preserves dispatched unknown outcome through the host and stops without a delivery', async route => {
    const result = await collection(route, 'unknown');
    expect(mcp.calls).toBe(1);
    expect(result.delivered).toBeUndefined();
    expect(terminal(result.events)).toMatchObject({ type: 'error', status: 'failed', metadata: { code: 'tool_execution_unconfirmed', incomplete: true } });
    expect(result.rows.find(row => row.tool?.name === 'call_connector_tool')?.tool?.result)
      .toMatchObject({ isError: true, execution: { outcome: 'unknown', reasonCode: 'connector_dispatch_unconfirmed' } });
    expect(result.rows.some(row => row.tool?.name === 'write_file')).toBe(false);
    expect(result.hostBridgeCalls).toBeGreaterThan(0);
  });

  it('new Node process restores epoch readKey deduplication after real prune and same-cursor reread', async () => {
    const request = await ownedRequest();
    const source = path.join(workspace, 'epoch-source.txt');
    fs.writeFileSync(source, fixture('complete'));
    const router = createCogSeedHostToolRouter();
    let round = 0, ref = '', firstBody = '';
    const runtime = serializedRuntime({ host: (call, context) => router.handle(call, context), maxInlineTokens: 1000,
      // Real stat results stay below the prune threshold. The older chunk
      // loses its middle; the final reread stays in the recent protected pair.
      toolHistoryBudget: { maxChars: 600, headChars: 350, tailChars: 350, keepRecent: 2 },
      provider: async function* (input) {
        const step = round++;
        if (step === 0) yield { type: 'tool_call', call: { id: 'epoch-origin', name: 'read_file',
          arguments: { path: source, charEnd: 100000 } } };
        else if (step === 1) {
          ref = /<persisted-output ref="([^"]+)"/.exec(modelObservation(input.message, 'epoch-origin').content)?.[1] ?? '';
          assert.ok(ref);
          yield { type: 'tool_call', call: { id: 'epoch-first', name: 'tool_result_read_chunk',
            arguments: { ref, cursor: 0, maxTokens: 256 } } };
        } else if (step === 2 || step === 3) {
          const observation = modelObservation(input.message, step === 2 ? 'epoch-first' : 'epoch-stat-2');
          assert.equal(observation.isError, false, observation.content);
          if (step === 2) firstBody = chunkObservation(observation.content).body;
          yield { type: 'tool_call', call: { id: `epoch-stat-${step}`, name: 'stat_file', arguments: { path: source } } };
        } else if (step === 4) {
          assert.equal(modelObservation(input.message, 'epoch-stat-3').isError, false);
          const rows = await rawTurns(request);
          const first = rows.find(row => row.tool?.name === 'tool_result_read_chunk')!.tool!.result.retrieval!;
          const state = restorePromptEpoch(rows);
          assert.equal(state.invalid, false);
          assert.ok(state.epoch > first.epoch, 'Real prune must advance the first read epoch before reread');
          assert.ok(rows.some(row => row.projection_control?.reason === 'prune'
            && row.projection_control.losses.some(loss => loss.rawIndex === rows.findIndex(row => row.tool?.result.retrieval === first))));
          yield { type: 'tool_call', call: { id: 'epoch-reread', name: 'tool_result_read_chunk',
            arguments: { ref, cursor: 0, maxTokens: 256 } } };
        } else {
          const observation = modelObservation(input.message, 'epoch-reread');
          assert.equal(observation.isError, false, observation.content);
          assert.equal(chunkObservation(observation.content).body, firstBody);
          yield { type: 'delta', text: 'Same cursor reread after real pruning; ready for explicit restart.' };
        }
      },
    });
    try { expect(terminal(await runtime.run(request))?.status).toBe('completed'); }
    finally { await runtime.shutdown(); }
    const before = await rawTurns(request);
    const reads = before.flatMap(row => row.tool?.result.retrieval ?? []);
    expect(reads).toHaveLength(2);
    expect(reads[1]).toMatchObject({ ref: reads[0].ref, sourceVersion: reads[0].sourceVersion, cursor: 0 });
    expect(reads[1].epoch).toBeGreaterThan(reads[0].epoch);
    expect(reads[1].readKey).not.toBe(reads[0].readKey);
    const epoch = restorePromptEpoch(before);
    expect(epoch).toMatchObject({ epoch: reads[1].epoch, invalid: false });
    const configFile = path.join(workspace, 'epoch-child.json'), receiptFile = path.join(workspace, 'epoch-receipt.json');
    const resumed = { ...request, request_id: `${request.request_id}-epoch-restart` };
    fs.writeFileSync(configFile, JSON.stringify({ request: resumed, ref, cursor: 0 }));
    const node = process.env.COGSEED_TEST_NODE;
    expect(node).toBeTruthy();
    const child = spawnSync(node!, ['--import', 'tsx', fileURLToPath(new URL('./fixtures/result-retrieval-restart.ts', import.meta.url)), configFile, receiptFile], {
      cwd: fileURLToPath(new URL('../../../../../', import.meta.url)), encoding: 'utf8', timeout: 15000,
      env: { ...process.env, COGSEED_WORKSPACE_ROOT: paths.WS_ROOT, COGSEED_LOG_CONSOLE_TARGET: 'stderr' },
    });
    expect(child.error, child.stderr).toBeUndefined();
    expect(child.status, child.stderr || child.stdout).toBe(0);
    const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    expect(receipt.pid).not.toBe(process.pid);
    expect(receipt.hostCalls).toBeGreaterThan(0);
    expect(terminal(receipt.events)?.status).toBe('completed'); // response finished, read was rejected
    const after = await rawTurns(request);
    const attempt = after.filter(row => row.request_id === resumed.request_id && row.tool);
    expect(attempt).toHaveLength(1);
    expect(attempt[0].tool).toMatchObject({ name: 'tool_result_read_chunk', input: { ref, cursor: 0 },
      result: { isError: true, content: expect.stringContaining('E_RESULT_CHUNK_ALREADY_READ') } });
    expect(attempt[0].tool!.result.retrieval).toBeUndefined();
    expect(after.flatMap(row => row.tool?.result.retrieval ?? [])).toEqual(reads);
    expect(restorePromptEpoch(after)).toEqual(epoch);
    expect(after.filter(row => row.tool?.name === 'read_file')).toHaveLength(1);
    expect(mcp.calls).toBe(0);
  });

  it('new Node processes continue an authorized historical file ref and reject it after current read permission is revoked', async () => {
    const request = await ownedRequest();
    const source = path.join(workspace, 'restart-source.txt');
    fs.writeFileSync(source, fixture('complete'));
    const router = createCogSeedHostToolRouter();
    let round = 0, ref = '', cursor = 0;
    const runtime = serializedRuntime({ host: (call, context) => router.handle(call, context), maxInlineTokens: 1000,
      provider: async function* (input) {
        if (round === 0) yield { type: 'tool_call', call: { id: 'file-origin', name: 'read_file', arguments: { path: source, charEnd: 100000 } } };
        else if (round === 1) {
          ref = /<persisted-output ref="([^"]+)"/.exec(modelObservation(input.message, 'file-origin').content)?.[1] ?? '';
          assert.ok(ref);
          yield { type: 'tool_call', call: { id: 'first-read', name: 'tool_result_read_chunk', arguments: { ref, cursor: 0, maxTokens: 256 } } };
        } else {
          cursor = chunkObservation(modelObservation(input.message, 'first-read').content).end;
          yield { type: 'delta', text: 'Stopped after one bounded read for explicit restart.' };
        }
        round++;
      },
    });
    try { expect(terminal(await runtime.run(request))?.status).toBe('completed'); }
    finally { await runtime.shutdown(); }
    const originRows = await rawTurns(request);
    expect(originRows.filter(row => row.tool?.name === 'read_file')).toHaveLength(1);
    expect(cursor).toBeGreaterThan(0);
    const originalResult = originRows.find(row => row.tool?.name === 'read_file')!.tool!.result;
    const stored = fs.readFileSync(originalResult.persistedOutput!.path, 'utf8');
    for (const allowed of [true, false]) {
      const configFile = path.join(workspace, `child-${allowed}.json`), receiptFile = path.join(workspace, `receipt-${allowed}.json`);
      const resumedRequest = { ...request, request_id: `${request.request_id}-${allowed ? 'allowed' : 'revoked'}`,
        tool_policy: { ...request.tool_policy!, fileRead: allowed ? 'explicit_roots' : 'none' } };
      fs.writeFileSync(configFile, JSON.stringify({ request: resumedRequest, ref, cursor }));
      const node = process.env.COGSEED_TEST_NODE;
      expect(node).toBeTruthy();
      const child = spawnSync(node!, ['--import', 'tsx', fileURLToPath(new URL('./fixtures/result-retrieval-restart.ts', import.meta.url)), configFile, receiptFile], {
        cwd: fileURLToPath(new URL('../../../../../', import.meta.url)), encoding: 'utf8', timeout: 15000,
        env: { ...process.env, COGSEED_WORKSPACE_ROOT: paths.WS_ROOT, COGSEED_LOG_CONSOLE_TARGET: 'stderr' },
      });
      expect(child.error, child.stderr).toBeUndefined();
      expect(child.status, child.stderr || child.stdout).toBe(0);
      const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
      expect(receipt.pid).not.toBe(process.pid);
      expect(receipt.hostCallNames.length).toBe(receipt.hostCalls);
      expect(receipt.hostCallNames.every((name: string) => ['runtime_history_sources_authorize', 'runtime_result_source_authorize'].includes(name))).toBe(true);
      const events: RuntimeEventEnvelope[] = receipt.events;
      if (allowed) {
        expect(terminal(events)?.status).toBe('completed'); // response-finished only
        expect(receipt.modelCalls).toBe(2);
      } else {
        // B2: a denied current receipt cannot be omitted and followed by a
        // model round. Keep fail-closed completion semantics after revocation.
        expect(terminal(events)).toMatchObject({ type: 'error', status: 'failed',
          metadata: { code: 'runtime_current_receipt_authorization_required' } });
        expect(receipt.modelCalls).toBe(1);
        expect(events.some(event => event.type === 'result')).toBe(false);
        expect(JSON.stringify(events)).not.toContain('offline commit');
      }
      const observed = events.find(event => event.metadata?.kernel_event === 'tool_result')!;
      if (allowed) {
        expect(receipt.hostCalls).toBeGreaterThan(0);
        const chunk = chunkObservation(observed.text!);
        expect(chunk.start).toBe(cursor);
        expect(chunk.body).toBe(stored.slice(cursor, chunk.end));
        expect(chunk.sourceStatus).toBe('complete');
      } else {
        // B2 checks history through the host. Admission still fails before
        // any source-byte recheck; count the two host surfaces separately.
        expect(receipt.hostCallNames).toContain('runtime_history_sources_authorize');
        expect(receipt.hostCallNames).not.toContain('runtime_result_source_authorize');
        expect(observed.metadata?.isError).toBe(true);
        expect(observed.text).toContain('E_RESULT_REF_SCOPE');
        expect(observed.text).not.toContain('<tool-result-chunk');
      }
      expect(events.filter(event => event.metadata?.kernel_event === 'tool_call').map(event => event.metadata?.name))
        .toEqual(['tool_result_read_chunk']);
    }
    expect((await rawTurns(request)).filter(row => row.tool?.name === 'read_file')).toHaveLength(1);
    expect(mcp.calls).toBe(0);
  });
});

async function collection(route: 'desktop' | 'native', mode: Mode) {
  const request = await ownedRequest(mode === 'budget' ? 3 : undefined);
  const body = fixture(mode);
  expect(body.length).toBeGreaterThan(24000);
  if (mode !== 'partial' && mode !== 'source-error') {
    const lastPosition = body.indexOf(expected.at(-1)!);
    expect(lastPosition).toBeGreaterThan(24000);
    expect(lastPosition).toBeLessThan(body.length - 6000);
    const legacyHeadTail = body.slice(0, 18000) + body.slice(-6000);
    expect(legacyHeadTail).not.toContain(expected.at(-1));
  }
  mcp.response = { content: [{ type: 'text', text: body }], ...(mode === 'source-error' ? { isError: true } : {}) };
  mcp.reject = mode === 'unknown';
  const transport = { kind: 'streamable-http' as const, url: 'https://offline.invalid/mcp' };
  let connectorId: string;
  if (route === 'desktop') {
    connectorId = (await addCustomInstance(uid, { display_name: 'A4 offline desktop', transport })).id;
  } else {
    connectorId = 'cogseed-connector-a4-native';
    await createCogSeedConnector(uid, { id: connectorId, displayName: 'A4 offline native', transport });
    await updateCogSeedConnectorTools(uid, connectorId,
      [{ name: 'export_commits', description: 'Offline JSONL export', input_schema: { type: 'object', properties: {} } }], 'connected');
  }
  const output = path.join(workspace, 'delivered.json');
  const abort = new AbortController();
  let hostBridgeCalls = 0, authorizationCalls = 0, cancelledDuringRead = false;
  const router = createCogSeedHostToolRouter();
  const runtime = serializedRuntime({ provider: collector(connectorId, output, mode),
    host: async (call, context) => {
      hostBridgeCalls++;
      const result = await router.handle(call, context);
      if (call.name === 'runtime_result_source_authorize' && ++authorizationCalls === 3 && mode === 'cancel') {
        // First read had two real authority checks. Interrupt the next read
        // after its real host lookup, before bytes or coverage can be delivered.
        cancelledDuringRead = true; abort.abort();
      }
      return result;
    },
  });
  let events: RuntimeEventEnvelope[];
  try { events = await runtime.run(request, abort.signal); }
  finally { await runtime.shutdown(); }
  const rows = await rawTurns(request);
  const sourceResult = rows.find(row => row.tool?.name === 'call_connector_tool')!.tool!.result;
  let sourceWasComplete = false;
  if (mode !== 'unknown') {
    expect(sourceResult.persistedOutput?.sourceStatus).toBe('complete');
    expect(sourceResult.persistedOutput?.path).toContain(paths.cogseedRuntimeSessionToolResultsDir(uid, request.runtime_session_id));
    const retained = fs.readFileSync(sourceResult.persistedOutput!.path, 'utf8');
    expect(retained).toBe(body);
    sourceWasComplete = retained === body;
    if (mode === 'complete') {
      expect(sourceResult.content).not.toContain(expected.at(-1));
      const recovered = rows.filter(row => row.tool?.result.retrieval)
        .map(row => chunkObservation(row.tool!.result.content).body).join('');
      expect(recovered).toBe(body);
      expect(recovered).toContain(expected.at(-1));
    }
  }
  const delivered: Manifest | undefined = fs.existsSync(output) ? JSON.parse(fs.readFileSync(output, 'utf8')) : undefined;
  if (delivered) {
    const writes = rows.filter(row => row.tool?.name === 'write_file');
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.at(-1)!.tool!.result.isError).not.toBe(true);
    expect(writes.at(-1)!.tool!.input).toMatchObject({ path: output, content: JSON.stringify(delivered) });
  }
  expect(rows.filter(row => row.tool?.name === 'call_connector_tool')).toHaveLength(1);
  return { delivered, sourceWasComplete, hostBridgeCalls, cancelledDuringRead, events: events!, rows };
}
