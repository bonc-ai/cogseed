/** B5 offline composition: production assembler + SessionRunner + append-only
 * native JSONL + actual four provider fetch bodies. No clock/id normalization,
 * model, app launch, live credentials or real user data. The shared A4 transport
 * remains serialized PassThrough; restart and worker lifecycle have true OS PIDs.
 * Legacy/corrupt cases APPEND historical fixture rows; no existing bytes change.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as paths from '../../../../../src/main/paths';
import { createConversation, updateConversation } from '../../../../../src/main/features/chats';
import { createCogSeedTask } from '../../../../../src/main/features/cogseed_backend/task-store';
import { createCogSeedHostToolRouter } from '../../../../../src/main/features/cogseed_backend/host-tool-router';
import { createCogSeedConnector, updateCogSeedConnectorTools } from '../../../../../src/main/features/cogseed_backend/connector-store';
import { cogseedConnectorManager } from '../../../../../src/main/features/cogseed_backend/connector-manager';
import { _resetActionApprovalForTest, _setActionApprovalBroadcastForTest } from '../../../../../src/main/features/action_approval';
import { readNativeRuntimeSession, appendNativeSessionRecord, type NativeRuntimeTurnRecord } from '../../../../../src/main/features/cogseed_runtime/kernel/session-store';
import { runtimeMetricsFile } from '../../../../../src/main/features/cogseed_runtime/kernel/metrics-store';
import { restorePromptEpoch } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-epoch';
import { runtimeKernelRequestFromProtocol } from '../../../../../src/main/features/cogseed_runtime/runtime-executor';
import { promptScopeHash } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint';
import { buildRuntimeSystemPrompt } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-assembler';
import { validPromptBlock, finalizePromptBlock } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-transcript';
import { DEFAULT_RUNTIME_TOOL_POLICY } from '../../../../../src/main/features/cogseed_runtime/kernel/config';
import { COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, type RuntimeRunRequest, type RuntimeEventEnvelope } from '../../../../../src/main/features/cogseed_runtime/protocol';
import { serializedRuntime, modelObservation, chunkObservation } from './fixtures/result-retrieval-harness';
import { PROTOCOLS, wireProvider, wireMessages, type Protocol, type Action, type WireCall } from './fixtures/prefix-wire-harness';

const external = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../../../../../src/main/features/connectors/mcp-client', () => ({ McpConnection: class {
  isConnected = false;
  async connect() { this.isConnected = true; }
  async listTools() { return [{ name: 'create', description: 'Offline unknown action', input_schema: { type: 'object' } }]; }
  async callTool() { external.calls++; throw new Error('Offline transport lost dispatched response'); }
  async close() { this.isConnected = false; }
} }));
let workspace: string, uid: string, sequence = 0;
const FINAL = 'B5 initial source observed; collection still bounded.';
const fixture = 'B5 exact source evidence α 中文 😀\n' + Array.from({ length: 80 }, (_, i) => `${i.toString().padStart(3, '0')} ${'x'.repeat(600)}\n`).join('');
beforeEach(() => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'b5-prefix-')));
  uid = `b5-${process.pid}-${++sequence}`;
  external.calls = 0;
  _setActionApprovalBroadcastForTest(() => { throw new Error('B5 must not show real approval UI'); });
});
afterEach(async () => {
  await cogseedConnectorManager.closeAll(uid);
  _resetActionApprovalForTest();
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(paths.userRoot(uid), { recursive: true, force: true });
});
async function ownedRequest(): Promise<RuntimeRunRequest> {
  const chat = await createConversation(uid, { title: 'B5 disposable offline acceptance' });
  await updateConversation(uid, chat.conversation_id, { permission_mode: 'auto_approve' });
  const { task } = await createCogSeedTask(uid, { requestId: `req-b5-${sequence}`, conversationId: chat.conversation_id,
    task: 'Read the explicitly supplied offline source once, then use its bounded result.', workingDir: workspace });
  return { protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, type: 'run', user_id: uid,
    request_id: task.requestId, runtime_session_id: task.runtimeSessionId, task: task.task, context: [], attachments: [],
    working_dir: workspace, workspace_root: workspace, read_only_roots: [workspace], writable_roots: [workspace], capabilities: [],
    tool_policy: { ...DEFAULT_RUNTIME_TOOL_POLICY, connectors: 'enabled', fileWrite: 'explicit_writable_roots' } };
}
const sessionFile = (r: RuntimeRunRequest) => paths.cogseedRuntimeSessionFile(uid, r.runtime_session_id);
const rawBytes = (r: RuntimeRunRequest) => fs.readFileSync(sessionFile(r), 'utf8');
async function turns(r: RuntimeRunRequest) { return (await readNativeRuntimeSession(uid, r.runtime_session_id)).records.filter((row): row is NativeRuntimeTurnRecord => row.type === 'turn'); }
const follow = (r: RuntimeRunRequest, tag: string): RuntimeRunRequest => ({ ...r, request_id: `${r.request_id}-${tag}`, task: `B5 ${tag}: continue using already recorded evidence.` });
const last = (events: RuntimeEventEnvelope[]) => events.at(-1);
const joined = (protocol: Protocol, wire: WireCall) => wireMessages(protocol, wire.body).map(m => m.content).join('\n\n');
const refIn = (text: string) => { const ref = /<persisted-output ref="([^"]+)"/.exec(text)?.[1]; expect(ref).toBeTruthy(); return ref!; };
const tool = (id: string, name: string, args: Record<string, unknown>): Action => ({ id, name, arguments: args });
function appendPrefix(protocol: Protocol, previous: WireCall, next: WireCall) {
  // JSON text itself is captured at fetch, then each block is checked against
  // those bytes; parsed/normalized messages alone are insufficient evidence.
  for (const call of [previous, next]) {
    expect(call.rawBody).toBe(JSON.stringify(call.body));
    for (const message of wireMessages(protocol, call.body)) {
      const wireMessage = protocol === 'gemini' ? { role: message.role === 'assistant' ? 'model' : 'user', parts: [{ text: message.content }] } : message;
      expect(call.rawBody).toContain(JSON.stringify(wireMessage));
    }
  }
  const before = wireMessages(protocol, previous.body), after = wireMessages(protocol, next.body);
  expect(after.slice(0, before.length)).toEqual(before);
  expect(Buffer.from(JSON.stringify(after.slice(0, before.length))).equals(Buffer.from(JSON.stringify(before)))).toBe(true);
}
function systemPart(protocol: Protocol, body: Record<string, any>) {
  return protocol === 'openai-completions' ? body.messages[0].content : protocol === 'anthropic' ? body.system : protocol === 'gemini' ? body.systemInstruction : body.instructions;
}
function internalEvidence(r: RuntimeRunRequest, calls: WireCall[], diagnostics: unknown[], events: RuntimeEventEnvelope[]) {
  const rounds = fs.readFileSync(runtimeMetricsFile(uid), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(row => row.kind === 'round' && row.runtime_session_id === r.runtime_session_id);
  expect(rounds).toHaveLength(calls.length);
  expect(rounds.map(row => row.request_diagnostic)).toEqual(diagnostics);
  expect(rounds.every(row => row.input_tokens === undefined && row.cache_read_tokens === undefined && row.output_tokens === undefined)).toBe(true);
  expect(JSON.stringify(events)).not.toMatch(/request_diagnostic|matchedMessages|matchedChars/);
  expect(JSON.stringify(diagnostics)).not.toMatch(/b5\.invalid|b5-not-a-key|exact source evidence/);
}
async function seed(protocol: Protocol) {
  const request = await ownedRequest();
  const source = path.join(workspace, 'explicit-source.txt'); fs.writeFileSync(source, fixture);
  const wire = wireProvider(protocol, (i, messages) => {
    if (i === 0) return tool('origin', 'read_file', { path: source, charEnd: 100000 });
    if (i === 1) return tool('first-chunk', 'tool_result_read_chunk', { ref: refIn(messages.map(m => m.content).join('\n')), cursor: 0, maxTokens: 256 });
    return { text: i === 2 ? FINAL : 'B5 follow-up uses recorded evidence.' };
  });
  const router = createCogSeedHostToolRouter(); let hostCalls = 0;
  const runtime = serializedRuntime({ productionAssembly: true, provider: wire.provider, maxInlineTokens: 1000,
    host: async (call, context) => { hostCalls++; return router.handle(call, context); } });
  const events = await runtime.run(request);
  expect(last(events)?.status).toBe('completed');
  expect(wire.calls).toHaveLength(3);
  const rows = await turns(request);
  const origin = rows.find(row => row.tool?.name === 'read_file')!;
  expect(origin.tool!.result.persistedOutput?.sourceStatus).toBe('complete');
  const stored = fs.readFileSync(origin.tool!.result.persistedOutput!.path, 'utf8');
  const fileBody = /^<runtime-file[^>]*>\n([\s\S]*)\n<\/runtime-file>$/.exec(stored);
  expect(fileBody).toBeTruthy();
  expect(fileBody![1].replace(/^\d+\t/gm, '')).toBe(fixture);
  const first = rows.find(row => row.role === 'user')!;
  expect(validPromptBlock(first, first.prompt_scope_hash!, rows.indexOf(first))).toBe(true);
  expect(wireMessages(protocol, wire.calls[0].body)[0]).toEqual(first.prompt_block!.message);
  expect(joined(protocol, wire.calls[2])).toContain('B5 exact source evidence');
  expect(rows.filter(row => row.tool?.name === 'read_file')).toHaveLength(1);
  const read = rows.find(row => row.tool?.result.retrieval)!.tool!.result.retrieval!;
  return { request, source, stored, wire, runtime, rows, first, ref: read.ref, cursor: chunkObservation(rows.find(row => row.tool?.result.retrieval)!.tool!.result.content).end, hostCalls, events };
}
function restart(protocol: Protocol, request: RuntimeRunRequest, ref: string, cursor: number, replyOnly = false, denied = false) {
  const config = path.join(workspace, `restart-${request.request_id}.json`), receipt = `${config}.receipt`;
  fs.writeFileSync(config, JSON.stringify({ protocol, request, ref, cursor, replyOnly }));
  expect(process.env.COGSEED_TEST_NODE).toBeTruthy();
  const child = spawnSync(process.env.COGSEED_TEST_NODE!, ['--import', 'tsx', fileURLToPath(new URL('./fixtures/prefix-restart.ts', import.meta.url)), config, receipt], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 20000,
    env: { ...process.env, COGSEED_WORKSPACE_ROOT: paths.WS_ROOT, COGSEED_LOG_CONSOLE_TARGET: 'stderr' },
  });
  expect(child.error, child.stderr).toBeUndefined(); expect(child.status, child.stderr || child.stdout).toBe(0);
  const result = JSON.parse(fs.readFileSync(receipt, 'utf8'));
  expect(result.pid).not.toBe(process.pid); expect(result.hostCalls).toBeGreaterThan(0);
  if (denied) {
    expect(last(result.events)).toMatchObject({ type: 'error', status: 'failed', metadata: { code: 'runtime_current_receipt_authorization_required' } });
    expect(result.events.some((event: RuntimeEventEnvelope) => event.type === 'result')).toBe(false);
  } else expect(last(result.events)?.status, JSON.stringify(result.events)).toBe('completed');
  expect(result.calls).toHaveLength((replyOnly || denied) ? 1 : 2); expect(result.diagnostics).toHaveLength((replyOnly || denied) ? 1 : 2);
  expect(result.diagnostics[0].reasons).toEqual(['initial']); // new process has no submitted baseline
  expect(JSON.stringify(result.events)).not.toContain('request_diagnostic');
  return result;
}
function clearCaches(request: RuntimeRunRequest) {
  const dir = path.join(paths.cogseedRuntimeRoot(uid), 'prompt-projections');
  const files = fs.readdirSync(dir).filter(file => file.startsWith(request.runtime_session_id) && file.endsWith('.json'));
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) fs.rmSync(path.join(dir, file));
  expect(fs.readdirSync(dir).some(file => file.startsWith(request.runtime_session_id))).toBe(false);
}

describe.each(PROTOCOLS)('B5 real SessionRunner / actual %s wire', protocol => {
  it('keeps first-send blocks across tools, first/stable follow-up and a cacheless new OS process', async () => {
    const s = await seed(protocol);
    try {
      expect(JSON.stringify(systemPart(protocol, s.wire.calls[0].body))).toContain(buildRuntimeSystemPrompt().split('\n')[0]);
      for (const tag of ['first-follow', 'stable-follow']) {
        const before = rawBytes(s.request);
        s.events.push(...await s.runtime.run(follow(s.request, tag)));
        expect(rawBytes(s.request).startsWith(before)).toBe(true);
      }
      expect(s.wire.calls).toHaveLength(5);
      for (let i = 1; i < s.wire.calls.length; i++) appendPrefix(protocol, s.wire.calls[i - 1], s.wire.calls[i]);
      expect(s.wire.diagnostics.map(d => d.reasons)).toEqual([['initial'], ['append'], ['append'], ['append'], ['append']]);
      expect(s.wire.diagnostics.slice(1).map(d => d.matchedMessages)).toEqual(s.wire.calls.slice(0, -1).map(c => wireMessages(protocol, c.body).length));
      for (const call of s.wire.calls.slice(1)) {
        expect(call.body.tools).toEqual(s.wire.calls[0].body.tools);
        expect(systemPart(protocol, call.body)).toEqual(systemPart(protocol, s.wire.calls[0].body));
      }
      internalEvidence(s.request, s.wire.calls, s.wire.diagnostics, s.events);
      const before = rawBytes(s.request); clearCaches(s.request);
      await s.runtime.shutdown();
      const child = restart(protocol, follow(s.request, 'cacheless-restart'), s.ref, s.cursor);
      const childFirst = wireMessages(protocol, child.calls[0].body);
      const previous = wireMessages(protocol, s.wire.calls.at(-1)!.body);
      expect(JSON.stringify(childFirst.slice(0, previous.length))).toBe(JSON.stringify(previous));
      expect(childFirst[0]).toEqual(s.first.prompt_block!.message);
      expect(JSON.stringify(childFirst)).toContain(FINAL);
      expect(systemPart(protocol, child.calls[0].body)).toEqual(systemPart(protocol, s.wire.calls.at(-1)!.body));
      expect(child.calls[0].body.tools).toEqual(s.wire.calls.at(-1)!.body.tools);
      appendPrefix(protocol, child.calls[0], child.calls[1]);
      const read = child.events.find((event: RuntimeEventEnvelope) => event.metadata?.kernel_event === 'tool_result');
      expect(read.metadata.isError).not.toBe(true);
      const chunk = chunkObservation(read.text); expect(chunk.start).toBe(s.cursor); expect(chunk.body).toBe(s.stored.slice(s.cursor, chunk.end));
      expect(rawBytes(s.request).startsWith(before)).toBe(true);
      expect((await turns(s.request)).filter(row => row.tool?.name === 'read_file')).toHaveLength(1);
    } finally { await s.runtime.shutdown(); s.wire.provider.dispose?.(); }
  });

  it.each(['legacy', 'corrupt', 'revoked'] as const)('explains %s historical invalidation in a new OS process without rerunning the source', async mode => {
    const s = await seed(protocol);
    try {
      const original = rawBytes(s.request);
      if (mode === 'legacy') {
        // Old explicit input and unproven generated prose have no snapshots.
        // Append synthetic historical rows without rewriting real source rows.
        await appendNativeSessionRecord(uid, s.request.runtime_session_id, { type: 'turn', request_id: `${s.request.request_id}-old`, role: 'user', content: 'Old explicit request without snapshot.', created_at: new Date().toISOString() });
        await appendNativeSessionRecord(uid, s.request.runtime_session_id, { type: 'turn', request_id: `${s.request.request_id}-old`, role: 'assistant', content: 'LEGACY_PRIVATE_SENTINEL', created_at: new Date().toISOString() });
      } else if (mode === 'corrupt') {
        const raw: NativeRuntimeTurnRecord = { type: 'turn', request_id: `${s.request.request_id}-bad`, role: 'user', content: 'Corrupt snapshot safe explicit fallback.', created_at: new Date().toISOString(), prompt_scope_hash: s.first.prompt_scope_hash };
        const damaged = finalizePromptBlock(raw, { role: 'user', content: 'INJECTED_SNAPSHOT_SENTINEL' });
        damaged.prompt_block!.textDigest = '0'.repeat(64);
        await appendNativeSessionRecord(uid, s.request.runtime_session_id, damaged);
      }
      expect(rawBytes(s.request).startsWith(original)).toBe(true);
      const before = rawBytes(s.request); clearCaches(s.request); await s.runtime.shutdown();
      const req = follow(s.request, mode);
      if (mode === 'revoked') req.tool_policy = { ...req.tool_policy!, fileRead: 'none' };
      const child = restart(protocol, req, s.ref, s.cursor, false, mode === 'revoked');
      const text = joined(protocol, child.calls[0]);
      const resumeRows = (await turns(s.request)).filter(row => row.request_id === req.request_id);
      const reasons = resumeRows.flatMap(row => row.projection_control ? [row.projection_control.reason] : []);
      if (mode === 'legacy') {
        expect(reasons).toContain('legacy_projection');
        expect(text).toContain('## History scope reset');
        expect(text).not.toContain('LEGACY_PRIVATE_SENTINEL');
        expect(text).toContain('Old explicit request without snapshot.');
      } else if (mode === 'corrupt') {
        expect(reasons).toContain('projection_changed');
        expect(text).not.toContain('INJECTED_SNAPSHOT_SENTINEL');
        expect(text).toContain('Corrupt snapshot safe explicit fallback.');
      } else {
        // With no prior epoch/cache, the invalid first user snapshot selects
        // projection_changed. Current scope + zero-retention loss prove why;
        // the actual read below supplies the explicit scope refusal.
        expect(reasons).toEqual(['projection_changed']);
        const control = resumeRows.find(row => row.projection_control)!.projection_control!;
        expect(control.scopeHash).toBe(promptScopeHash(runtimeKernelRequestFromProtocol(req)));
        expect(control.scopeHash).not.toBe(s.first.prompt_scope_hash);
        expect(control.losses).toContainEqual({ rawIndex: s.rows.findIndex(row => row.tool?.name === 'read_file'), retainedChars: 0 });
        expect(text).toContain('## History scope reset');
        expect(child.diagnostics[0]).toMatchObject({ checkpointEpoch: control.epoch, reasons: ['initial'] });
        expect(child.hostCallNames.length).toBe(child.hostCalls);
        expect(child.hostCallNames.every((name: string) => name === 'runtime_history_sources_authorize')).toBe(true);
        const rounds = fs.readFileSync(runtimeMetricsFile(uid), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.kind === 'round' && row.request_id === req.request_id);
        expect(rounds).toHaveLength(1);
        expect(rounds[0].request_diagnostic).toEqual(child.diagnostics[0]);
        expect(text).not.toContain(FINAL); expect(text).not.toContain('B5 exact source evidence');
        const read = child.events.find((e: RuntimeEventEnvelope) => e.metadata?.kernel_event === 'tool_result');
        expect(read.metadata.isError).toBe(true); expect(read.text).toContain('E_RESULT_REF_SCOPE');
        expect(read.text).not.toContain('<tool-result-chunk');
        expect(child.calls).toHaveLength(1); // current denial receipt cannot be authorized: no next fetch
        expect(JSON.stringify(child.events)).not.toContain('B5 exact source evidence');
        expect(JSON.stringify(child.events)).not.toContain(FINAL);
      }
      expect(rawBytes(s.request).startsWith(before)).toBe(true);
      const rows = await turns(s.request);
      expect(rows.filter(row => row.request_id === req.request_id && row.tool).map(row => row.tool!.name)).toEqual(['tool_result_read_chunk']);
      expect(rows.filter(row => row.tool?.name === 'read_file')).toHaveLength(1);
      expect(external.calls).toBe(0);
    } finally { await s.runtime.shutdown(); s.wire.provider.dispose?.(); }
  });

  it('continues after real prune with a new epoch, same-cursor read and stable subsequent append', async () => {
    const request = await ownedRequest(), source = path.join(workspace, 'pressure.txt'); fs.writeFileSync(source, fixture);
    let ref = '', firstBody = '';
    const wire = wireProvider(protocol, (i, messages) => {
      const text = messages.map(m => m.content).join('\n\n');
      if (i === 0) return tool('pressure-source', 'read_file', { path: source, charEnd: 100000 });
      if (i === 1) { ref = refIn(text); return tool('pressure-first', 'tool_result_read_chunk', { ref, cursor: 0, maxTokens: 256 }); }
      if (i === 2) firstBody = chunkObservation(modelObservation(text, 'pressure-first').content).body;
      if (i === 2 || i === 3) return tool(`pressure-stat-${i}`, 'stat_file', { path: source });
      if (i === 4) return tool('pressure-reread', 'tool_result_read_chunk', { ref, cursor: 0, maxTokens: 256 });
      if (i === 5) expect(chunkObservation(modelObservation(text, 'pressure-reread').content).body).toBe(firstBody);
      return { text: 'B5 pressure view continued.' };
    });
    const router = createCogSeedHostToolRouter();
    const runtime = serializedRuntime({ productionAssembly: true, provider: wire.provider, maxInlineTokens: 1000,
      toolHistoryBudget: { maxChars: 600, headChars: 350, tailChars: 350, keepRecent: 2 }, host: (call, context) => router.handle(call, context) });
    try {
      const events = await runtime.run(request); expect(last(events)?.status).toBe('completed');
      const before = rawBytes(request), rows = await turns(request);
      const reads = rows.flatMap(row => row.tool?.result.retrieval ?? []); expect(reads).toHaveLength(2);
      expect(rows.some(row => row.projection_control?.reason === 'prune')).toBe(true);
      expect(reads[1].epoch).toBeGreaterThan(reads[0].epoch); expect(reads[1].readKey).not.toBe(reads[0].readKey);
      expect(restorePromptEpoch(rows).invalid).toBe(false);
      expect(wire.diagnostics.some(d => d.reasons.includes('checkpoint_compacted'))).toBe(true);
      events.push(...await runtime.run(follow(request, 'pressure-follow')));
      events.push(...await runtime.run(follow(request, 'pressure-stable')));
      expect(wire.diagnostics.at(-1)!.reasons).toEqual(['append']);
      appendPrefix(protocol, wire.calls.at(-2)!, wire.calls.at(-1)!);
      expect(rawBytes(request).startsWith(before)).toBe(true);
      internalEvidence(request, wire.calls, wire.diagnostics, events);
      const restartBefore = rawBytes(request); clearCaches(request); await runtime.shutdown();
      const child = restart(protocol, follow(request, 'pressure-restart'), ref, 0);
      appendPrefix(protocol, wire.calls.at(-1)!, child.calls[0]);
      const attempt = child.events.find((e: RuntimeEventEnvelope) => e.metadata?.kernel_event === 'tool_result');
      expect(attempt.text).toContain('E_RESULT_CHUNK_ALREADY_READ');
      expect(rawBytes(request).startsWith(restartBefore)).toBe(true);
      expect((await turns(request)).filter(row => row.tool?.name === 'read_file')).toHaveLength(1);
    } finally { await runtime.shutdown(); wire.provider.dispose?.(); }
  });

  it('continues a full pressure_checkpoint after dropping old prose and rebuilding in a new OS process', async () => {
    const s = await seed(protocol);
    // Real provider text becomes a real assistant snapshot. Only the historical
    // prose is oversized; mandatory source receipts and current request fit.
    const oldProse = 'B5_OLD_PROSE_' + 'history-only '.repeat(7000);
    const router = createCogSeedHostToolRouter();
    const historyWire = wireProvider(protocol, i => ({ text: i === 0 ? oldProse : 'B5 checkpoint has retained source receipts.' }));
    const normal = serializedRuntime({ productionAssembly: true, provider: historyWire.provider,
      host: (call, context) => router.handle(call, context) });
    const pressured = serializedRuntime({ productionAssembly: true, provider: historyWire.provider,
      // Full production system and schema fit comfortably. The old 91K reply
      // exceeds this hard canonical budget; no short system is injected.
      maxPromptContextChars: 60000,
      toolHistoryBudget: { maxChars: 0, headChars: 350, tailChars: 350, keepRecent: 1 },
      host: (call, context) => router.handle(call, context) });
    try {
      await s.runtime.shutdown();
      expect(last(await normal.run(follow(s.request, 'old-prose')))?.status).toBe('completed');
      const before = rawBytes(s.request);
      expect(last(await pressured.run(follow(s.request, 'hard-pressure')))?.status).toBe('completed');
      const rows = await turns(s.request), state = restorePromptEpoch(rows);
      const control = rows.find(row => row.projection_control?.reason === 'pressure_checkpoint')!.projection_control!;
      expect(control).toBeTruthy(); expect(state.invalid).toBe(false);
      expect(state.epoch).toBeGreaterThan(s.rows.find(row => row.tool?.result.retrieval)!.tool!.result.retrieval!.epoch);
      const text = joined(protocol, historyWire.calls[1]);
      expect(text).toContain('## Runtime history checkpoint');
      expect(text).toContain('## Runtime checkpoint facts');
      expect(text).toContain(s.ref); expect(text).not.toContain('B5_OLD_PROSE_');
      expect(historyWire.diagnostics[1].reasons).toContain('checkpoint_compacted');
      expect(rawBytes(s.request).startsWith(before)).toBe(true);
      expect(last(await pressured.run(follow(s.request, 'hard-stable')))?.status).toBe('completed');
      expect(historyWire.diagnostics.at(-1)!.reasons).toEqual(['append']);
      appendPrefix(protocol, historyWire.calls[1], historyWire.calls[2]);
      const restartBefore = rawBytes(s.request); clearCaches(s.request);
      await pressured.shutdown(); await normal.shutdown();
      const child = restart(protocol, follow(s.request, 'hard-os-restart'), s.ref, s.cursor);
      appendPrefix(protocol, historyWire.calls.at(-1)!, child.calls[0]);
      expect(joined(protocol, child.calls[0])).not.toContain('B5_OLD_PROSE_');
      const read = child.events.find((e: RuntimeEventEnvelope) => e.metadata?.kernel_event === 'tool_result');
      expect(read.metadata.isError).not.toBe(true);
      const chunk = chunkObservation(read.text); expect(chunk.start).toBe(s.cursor);
      expect(chunk.body).toBe(s.stored.slice(s.cursor, chunk.end));
      expect(rawBytes(s.request).startsWith(restartBefore)).toBe(true);
      expect((await turns(s.request)).filter(row => row.tool?.name === 'read_file')).toHaveLength(1);
    } finally {
      await s.runtime.shutdown(); await normal.shutdown(); await pressured.shutdown();
      s.wire.provider.dispose?.(); historyWire.provider.dispose?.();
    }
  });

  it('records submitted cancellation diagnostics, resumes without source replay, and sends nothing for a pre-cancelled run', async () => {
    const request = await ownedRequest(), source = path.join(workspace, 'cancel.txt'); fs.writeFileSync(source, fixture);
    const abort = new AbortController();
    const wire = wireProvider(protocol, i => {
      if (i === 0) return tool('cancel-source', 'read_file', { path: source, charEnd: 100000 });
      if (i === 1) abort.abort();
      return { text: 'B5 cancellation resumed from recorded result.' };
    });
    const router = createCogSeedHostToolRouter();
    const runtime = serializedRuntime({ productionAssembly: true, provider: wire.provider, maxInlineTokens: 1000, host: (call, context) => router.handle(call, context) });
    try {
      const cancelled = await runtime.run(request, abort.signal); expect(last(cancelled)?.status).toBe('cancelled');
      expect(wire.calls).toHaveLength(2);
      const before = rawBytes(request), pre = new AbortController(); pre.abort();
      expect(last(await runtime.run(follow(request, 'pre-cancel'), pre.signal))?.status).toBe('cancelled');
      expect(wire.calls).toHaveLength(2); expect(rawBytes(request)).toBe(before);
      const resumed = await runtime.run(follow(request, 'after-cancel')); expect(last(resumed)?.status).toBe('completed');
      expect(wire.calls).toHaveLength(3); expect(wire.diagnostics.at(-1)!.reasons).toEqual(['append']);
      appendPrefix(protocol, wire.calls[1], wire.calls[2]);
      const metrics = fs.readFileSync(runtimeMetricsFile(uid), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.kind === 'round');
      expect(metrics).toHaveLength(3); expect(metrics.every(row => row.request_diagnostic)).toBe(true);
      expect(metrics[1].request_diagnostic.reasons).toEqual(['append']);
      expect(rawBytes(request).startsWith(before)).toBe(true);
      expect((await turns(request)).filter(row => row.tool?.name === 'read_file')).toHaveLength(1);
      expect(JSON.stringify([...cancelled, ...resumed])).not.toContain('request_diagnostic');
      const sourceRow = (await turns(request)).find(row => row.tool?.name === 'read_file')!;
      const restartBefore = rawBytes(request); clearCaches(request); await runtime.shutdown();
      const child = restart(protocol, follow(request, 'cancel-os-restart'), sourceRow.tool!.result.persistedOutput!.ref, 0);
      appendPrefix(protocol, wire.calls.at(-1)!, child.calls[0]);
      const read = child.events.find((e: RuntimeEventEnvelope) => e.metadata?.kernel_event === 'tool_result');
      expect(read.metadata.isError).not.toBe(true); expect(chunkObservation(read.text).start).toBe(0);
      expect(rawBytes(request).startsWith(restartBefore)).toBe(true);
      expect((await turns(request)).filter(row => row.tool?.name === 'read_file')).toHaveLength(1);
    } finally { await runtime.shutdown(); wire.provider.dispose?.(); }
  });

  it('uses one capped budget wrap-up and explains schema changes independently of stable messages', async () => {
    const request = { ...await ownedRequest(), max_tool_calls: 1 }, source = path.join(workspace, 'budget.txt'); fs.writeFileSync(source, fixture);
    const wire = wireProvider(protocol, i => i === 0 ? tool('budget-source', 'read_file', { path: source, charEnd: 100000 }) : { text: 'Budget limited; completion remains unverified.' });
    const router = createCogSeedHostToolRouter();
    const runtime = serializedRuntime({ productionAssembly: true, provider: wire.provider, maxInlineTokens: 1000, host: (call, context) => router.handle(call, context) });
    try {
      const events = await runtime.run(request);
      expect(last(events)).toMatchObject({ type: 'error', metadata: { code: 'tool_call_limit', incomplete: true } });
      expect(wire.calls).toHaveLength(2); expect(wire.calls[1].body.tools).toBeUndefined();
      const body = wire.calls[1].body;
      expect(protocol === 'gemini' ? body.generationConfig.maxOutputTokens : protocol === 'openai-responses' ? body.max_output_tokens : body.max_tokens).toBe(1200);
      expect(joined(protocol, wire.calls[1])).toContain('B5 exact source evidence');
      expect(wire.diagnostics[1].reasons).toContain('tool_schema_changed');
      appendPrefix(protocol, wire.calls[0], wire.calls[1]);
      internalEvidence(request, wire.calls, wire.diagnostics, events);
      const before = rawBytes(request);
      expect(last(await runtime.run(follow(request, 'budget-follow')))?.status).toBe('completed');
      expect(wire.diagnostics.at(-1)!.reasons).toContain('tool_schema_changed');
      expect(rawBytes(request).startsWith(before)).toBe(true);
      expect((await turns(request)).filter(row => row.tool?.name === 'read_file')).toHaveLength(1);
    } finally { await runtime.shutdown(); wire.provider.dispose?.(); }
  });

  it('keeps a dispatched unknown action authoritative on follow-up without retrying it', async () => {
    const request = await ownedRequest(), connectorId = 'cogseed-connector-b5-unknown';
    await createCogSeedConnector(uid, { id: connectorId, displayName: 'B5 offline unknown', transport: { kind: 'streamable-http', url: 'https://b5.invalid/mcp' } });
    await updateCogSeedConnectorTools(uid, connectorId, [{ name: 'create', description: 'Offline unknown action', input_schema: { type: 'object' } }], 'connected');
    const wire = wireProvider(protocol, i => i === 0 ? tool('unknown-action', 'call_connector_tool', { connector_id: connectorId, tool_name: 'create', arguments: {} }) : { text: 'The recorded action outcome is unknown; do not repeat.' });
    const router = createCogSeedHostToolRouter();
    const runtime = serializedRuntime({ productionAssembly: true, provider: wire.provider, host: (call, context) => router.handle(call, context) });
    try {
      const events = await runtime.run(request);
      expect(last(events)).toMatchObject({ type: 'error', metadata: { code: 'tool_execution_unconfirmed', incomplete: true } });
      expect(external.calls).toBe(1); expect(wire.calls).toHaveLength(1);
      const before = rawBytes(request);
      const resumed = await runtime.run(follow(request, 'unknown-follow'));
      expect(last(resumed)?.status).toBe('completed'); expect(external.calls).toBe(1); expect(wire.calls).toHaveLength(2);
      const unknown = (await turns(request)).find(row => row.tool?.name === 'call_connector_tool')!.tool!.result;
      expect(unknown).toMatchObject({ isError: true, execution: { outcome: 'unknown', reasonCode: 'connector_dispatch_unconfirmed' } });
      expect(modelObservation(joined(protocol, wire.calls[1]), 'unknown-action')).toEqual({ content: unknown.content, isError: true });
      expect((await turns(request)).filter(row => row.tool?.name === 'call_connector_tool')).toHaveLength(1);
      expect(rawBytes(request).startsWith(before)).toBe(true);
      internalEvidence(request, wire.calls, wire.diagnostics, [...events, ...resumed]);
      const restartBefore = rawBytes(request); clearCaches(request); await runtime.shutdown();
      const child = restart(protocol, follow(request, 'unknown-os-restart'), '', 0, true);
      appendPrefix(protocol, wire.calls.at(-1)!, child.calls[0]);
      expect(modelObservation(joined(protocol, child.calls[0]), 'unknown-action')).toEqual({ content: unknown.content, isError: true });
      expect(external.calls).toBe(1);
      expect(rawBytes(request).startsWith(restartBefore)).toBe(true);
      expect((await turns(request)).filter(row => row.tool?.name === 'call_connector_tool')).toHaveLength(1);
    } finally { await runtime.shutdown(); wire.provider.dispose?.(); }
  });
});

it.each(['shutdown', 'eof'] as const)('real worker %s aborts active native execution and forwards provider disposal', async mode => {
  const request = await ownedRequest(), receiptFile = path.join(workspace, `lifecycle-${mode}.json`);
  const child = spawn(process.env.COGSEED_TEST_NODE!, ['--import', 'tsx', fileURLToPath(new URL('./fixtures/prefix-worker-lifecycle.ts', import.meta.url)), receiptFile], {
    cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, COGSEED_WORKSPACE_ROOT: paths.WS_ROOT, COGSEED_LOG_CONSOLE_TARGET: 'stderr' },
  });
  let stdout = '', stderr = ''; child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
  const exited = new Promise<number | null>((resolve, reject) => { child.on('exit', resolve); child.on('error', reject); });
  try {
    child.stdin.write(`${JSON.stringify({ type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION })}\n${JSON.stringify(request)}\n`);
    await vi.waitFor(() => { expect(fs.existsSync(receiptFile)).toBe(true); expect(JSON.parse(fs.readFileSync(receiptFile, 'utf8')).entered).toBe(true); }, { timeout: 15000 });
    if (mode === 'shutdown') child.stdin.write(`${JSON.stringify({ type: 'shutdown' })}\n`);
    else child.stdin.end();
    // Shutdown must terminate independently of EOF; an open parent pipe cannot
    // rescue a worker that ignores the shutdown frame.
    expect(child.stdin.writableEnded).toBe(mode === 'eof');
    await vi.waitFor(() => { expect(child.exitCode, JSON.stringify({ stderr,
      stdout, receipt: JSON.parse(fs.readFileSync(receiptFile, 'utf8')),
      parentStdinEnded: child.stdin.writableEnded,
    })).toBe(0); }, { timeout: 15000 });
    expect(await exited, stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(receiptFile, 'utf8'))).toMatchObject({ entered: true, aborted: true, disposed: 1, workerReturned: true });
    expect(JSON.parse(fs.readFileSync(receiptFile, 'utf8')).pid).not.toBe(process.pid);
    const frames = stdout.trim().split('\n').map(line => JSON.parse(line));
    expect(frames.every(frame => ['hello', 'event', 'error', 'result'].includes(frame.type))).toBe(true);
    expect(frames.some(frame => frame.status === 'cancelled')).toBe(true);
    expect(stdout).not.toContain('must not surface');
  } finally { if (child.exitCode === null) child.kill(); }
});
