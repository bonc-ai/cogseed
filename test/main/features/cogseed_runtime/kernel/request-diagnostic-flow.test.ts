import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as storage from '../../../../../src/main/storage';
import * as paths from '../../../../../src/main/paths';
import { createRuntimeSessionRunner } from '../../../../../src/main/features/cogseed_runtime/kernel/session-runner';
import { createRuntimeModelAdapter } from '../../../../../src/main/features/cogseed_runtime/kernel/model-adapter';
import { createCogSeedRuntimeProvider } from '../../../../../src/main/features/cogseed_backend/model-provider';
import { createDefaultNativeRuntimeExecutor, createNativeRuntimeExecutor } from '../../../../../src/main/features/cogseed_runtime/runtime-executor';
import { DEFAULT_RUNTIME_TOOL_POLICY } from '../../../../../src/main/features/cogseed_runtime/kernel/config';
import type { RuntimeKernelRequest } from '../../../../../src/main/features/cogseed_runtime/kernel/types';
import { createNativeRuntimeSession, appendNativeSessionRecord, readNativeRuntimeSession } from '../../../../../src/main/features/cogseed_runtime/kernel/session-store';
import { promptScopeHash } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint';
import { restorePromptEpoch, buildProjectionControl } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-epoch';
import { readPriorTranscriptCache, writePriorTranscriptCache } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-projection-store';
import type { NativeRuntimeTurnRecord } from '../../../../../src/main/features/cogseed_runtime/kernel/session-store';
import { PromptRequestDiagnosticStore } from '../../../../../src/main/util/prompt-request-diagnostic';

const UID = 'b4-diagnostic-fixture';
const request = (requestId = 'req-one'): RuntimeKernelRequest => ({ userId: UID, requestId, runtimeSessionId: 'mruntime-b4-diagnostic',
  task: 'PRIVATE_PROMPT_SENTINEL', context: [], attachments: [], readOnlyRoots: [], writableRoots: [], toolPolicy: DEFAULT_RUNTIME_TOOL_POLICY });
const profile = { profileId: 'fixture', provider: 'openai-compatible' as const, protocol: 'openai-completions' as const,
  model: 'fixture', baseUrl: 'https://fixture.invalid/v1', apiKey: 'SECRET_KEY_SENTINEL' };
function response(usage = true) {
  return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'done' } }], ...(usage ? { usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 0 } } } : {}) })}\n\ndata: [DONE]\n\n`);
}
async function collect<T>(events: AsyncIterable<T>) { const out: T[] = []; for await (const e of events) out.push(e); return out; }
function rounds() {
  return fs.readFileSync(path.join(paths.cogseedRuntimeRoot(UID), 'metrics.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.kind === 'round');
}
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(paths.userRoot(UID), { recursive: true, force: true }); });

describe('request diagnostics at the real adapter/loop/metrics boundary', () => {
  it('keeps failed submitted attempts, identical retry, unknown usage, and cross-turn append distinct', async () => {
    const bodies: string[] = [];
    const provider = createCogSeedRuntimeProvider({ resolveProfile: async () => profile, fetchImpl: async (_url, init) => {
      bodies.push(String(init?.body));
      if (bodies.length === 1) throw new Error('network fetch failed');
      return response();
    } });
    const runner = createRuntimeSessionRunner({ modelAdapter: createRuntimeModelAdapter({ provider }), maxModelRetries: 1,
      toolRunner: { catalog: [], async run() { return { content: 'unused' }; } } });
    const events = await collect(runner.run(request()));
    expect(events.at(-1)).toMatchObject({ type: 'result', text: 'done' });
    expect(events.some((e: any) => e.type === 'request_diagnostic')).toBe(false);
    expect(bodies[1]).toBe(bodies[0]);
    const metrics = rounds();
    expect(metrics[0]).toMatchObject({ attempt: 0, request_diagnostic: { reasons: ['initial'] } });
    expect(metrics[0]).not.toHaveProperty('input_tokens');
    expect(metrics[1]).toMatchObject({ attempt: 1, request_diagnostic: { reasons: ['append'] }, input_tokens: 10, cache_read_tokens: 0 });
    expect(metrics[1].request_diagnostic.checkpointEpoch).toBe(0);
    await collect(runner.run({ ...request('req-two'), task: 'next question' }));
    expect(rounds()[2].request_diagnostic.reasons).toEqual(['append']);
    expect(rounds()[2].request_diagnostic.matchedMessages).toBeGreaterThan(0);
    expect(JSON.stringify(rounds())).not.toContain('PRIVATE_PROMPT_SENTINEL');
    expect(JSON.stringify(rounds())).not.toContain('SECRET_KEY_SENTINEL');
  });
  it('retains the submitted diagnostic when fetch synchronously triggers cancellation', async () => {
    const controller = new AbortController();
    const provider = createCogSeedRuntimeProvider({ resolveProfile: async () => profile, fetchImpl: async () => {
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    } });
    const runner = createRuntimeSessionRunner({ modelAdapter: createRuntimeModelAdapter({ provider }),
      toolRunner: { catalog: [], async run() { return { content: 'unused' }; } } });
    const events = await collect(runner.run(request(), { signal: controller.signal }));
    expect(events.at(-1)).toMatchObject({ type: 'cancelled' });
    expect(rounds()[0].request_diagnostic.reasons).toEqual(['initial']);
    expect(rounds()[0]).not.toHaveProperty('input_tokens');
  });
  it('consumes a reset at submission before a later pressure epoch in the same run', async () => {
    const req = request();
    await createNativeRuntimeSession(UID, req.runtimeSessionId, '2026-11-19T00:00:00Z');
    await appendNativeSessionRecord(UID, req.runtimeSessionId, { type: 'turn', request_id: 'req-old', role: 'user',
      content: 'old explicit user text', created_at: new Date().toISOString(), prompt_scope_hash: promptScopeHash(req) });
    const projections: any[] = [];
    let calls = 0;
    const provider = createCogSeedRuntimeProvider({ resolveProfile: async () => profile, fetchImpl: async () => {
      calls++;
      if (calls > 1) return response();
      return new Response('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"r1","function":{"name":"read_file","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n');
    } });
    const adapter = createRuntimeModelAdapter({ provider });
    const runner = createRuntimeSessionRunner({ modelAdapter: { async *stream(input, options) {
      projections.push(input.promptProjection);
      yield* adapter.stream(input, options);
    } }, maxToolRounds: 4, maxPromptContextChars: 200000,
      toolHistoryBudget: { maxChars: 1, headChars: 4, tailChars: 4, keepRecent: 0 },
      toolRunner: { catalog: [{ name: 'read_file', summary: 'read', kind: 'file', parameters: { type: 'object' } }] as any,
        async run() { return { content: 'observation'.repeat(100) }; } } });
    expect((await collect(runner.run(req))).at(-1)).toMatchObject({ type: 'result', text: 'done' });
    expect(projections[0].resetReasons).toContain('legacy_projection');
    expect(projections[1].checkpointEpoch).toBeGreaterThan(projections[0].checkpointEpoch);
    expect(projections[1].resetReasons).toEqual(['checkpoint_compacted']);
    expect(rounds()[1].request_diagnostic.reasons).toContain('checkpoint_compacted');
    expect(rounds()[1].request_diagnostic.reasons).not.toContain('legacy_projection');
  });
  it.each([
    { reset: 'pressure', expected: 'checkpoint_compacted' },
    { reset: 'source', expected: 'source_changed' },
    { reset: 'permission', expected: 'scope_changed' },
  ])('B4 SPEC restores unsubmitted $reset reset across new runners with the same provider', async ({ reset, expected }) => {
    let cancelBeforeFetch = false, revoked = false, fetchCalls = 0;
    const controller = new AbortController();
    const provider = createCogSeedRuntimeProvider({ resolveProfile: async () => {
      if (cancelBeforeFetch) { cancelBeforeFetch = false; controller.abort(); }
      return profile;
    }, fetchImpl: async () => {
      fetchCalls++;
      if (fetchCalls > 1) return response();
      return new Response('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"r1","function":{"name":"read_file","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n');
    } });
    const freshRunner = (pressure = false) => createRuntimeSessionRunner({
      modelAdapter: createRuntimeModelAdapter({ provider }), maxToolRounds: 4, maxModelRetries: 0, maxPromptContextChars: 200000,
      toolHistoryBudget: { maxChars: pressure ? 1 : 100000, headChars: 4, tailChars: 4, keepRecent: 0 },
      toolRunner: { catalog: [{ name: 'read_file', summary: 'read', kind: 'file', parameters: { type: 'object' } }] as any,
        async run() { return { content: 'observation'.repeat(100) }; },
        async authorizeHistorySources(sources) { return revoked
          ? { allowed: [], denied: sources.map(s => ({ rawIndex: s.rawIndex, reason: 'source_unavailable' as const })) }
          : { allowed: sources.map(s => s.rawIndex), denied: [] }; },
      },
    });
    const raw = async () => (await readNativeRuntimeSession(UID, request().runtimeSessionId)).records.filter((r): r is NativeRuntimeTurnRecord => r.type === 'turn');
    await collect(freshRunner().run(request()));
    expect(fetchCalls).toBe(2);
    const baseline = rounds().at(-1).request_diagnostic.checkpointEpoch;
    if (reset === 'source') {
      const cache = (await readPriorTranscriptCache(UID, request().runtimeSessionId))!;
      await writePriorTranscriptCache(UID, request().runtimeSessionId, { ...cache, sourceDigest: '0'.repeat(64) });
    }
    if (reset === 'permission') revoked = true;
    cancelBeforeFetch = true;
    const cancelled = await collect(freshRunner(reset === 'pressure').run(request('req-cancelled'), { signal: controller.signal }));
    expect(cancelled.at(-1)).toMatchObject({ type: 'cancelled' });
    expect(fetchCalls).toBe(2); // durable reset happened, but no new actual submission
    const cancelledMetric = rounds().at(-1);
    expect(cancelledMetric).not.toHaveProperty('request_diagnostic');
    const pendingEpoch = restorePromptEpoch(await raw()).epoch;
    expect(pendingEpoch).toBeGreaterThan(baseline);
    await collect(freshRunner().run(request('req-restored')));
    const restored = rounds().at(-1).request_diagnostic;
    expect(restored.checkpointEpoch).toBe(pendingEpoch);
    expect(restored.reasons).toContain(expected);
    expect(fetchCalls).toBe(3);
    await collect(freshRunner().run(request('req-after-submission')));
    expect(rounds().at(-1).request_diagnostic.reasons).not.toContain(expected);
  });

  it.each([false, true])('B4 ANCESTRY recovers rewritten epoch 1 with pre-fetch cancellation=%s', async cancelRecovery => {
    const req = request();
    await createNativeRuntimeSession(UID, req.runtimeSessionId, '2026-11-19T00:00:00Z');
    await appendNativeSessionRecord(UID, req.runtimeSessionId, { type: 'turn', request_id: 'req-seed', role: 'user',
      content: 'original legacy fixture source', created_at: '2026-11-19T00:00:00Z', prompt_scope_hash: promptScopeHash(req) });
    const controller = new AbortController();
    let cancelBeforeFetch = false, fetchCalls = 0;
    const projections: any[] = [];
    const provider = createCogSeedRuntimeProvider({ resolveProfile: async () => {
      if (cancelBeforeFetch) { cancelBeforeFetch = false; controller.abort(); }
      return profile;
    }, fetchImpl: async () => { fetchCalls++; return response(); } });
    const freshRunner = () => {
      const adapter = createRuntimeModelAdapter({ provider });
      return createRuntimeSessionRunner({ modelAdapter: { async *stream(input, options) {
        projections.push(input.promptProjection); yield* adapter.stream(input, options);
      } }, toolRunner: { catalog: [], async run() { return { content: 'unused' }; } } });
    };
    const raw = async () => (await readNativeRuntimeSession(UID, req.runtimeSessionId)).records.filter((r): r is NativeRuntimeTurnRecord => r.type === 'turn');
    await collect(freshRunner().run(req));
    expect(rounds().at(-1).request_diagnostic.checkpointEpoch).toBe(1);
    const oldSource = (await raw()).find(r => r.projection_control)!.projection_control!.sourceDigest;
    const file = paths.cogseedRuntimeSessionFile(UID, req.runtimeSessionId);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    lines.find(r => r.request_id === 'req-seed').content = 'rewritten legacy fixture source';
    fs.writeFileSync(file, lines.map(row => JSON.stringify(row)).join('\n') + '\n');
    expect(restorePromptEpoch(await raw())).toMatchObject({ epoch: 0, invalid: true });
    if (cancelRecovery) {
      cancelBeforeFetch = true;
      const cancelled = await collect(freshRunner().run(request('req-cancel-recovery'), { signal: controller.signal }));
      expect(cancelled.at(-1)).toMatchObject({ type: 'cancelled' });
      expect(fetchCalls).toBe(1);
      expect(rounds().at(-1)).not.toHaveProperty('request_diagnostic');
    }
    await collect(freshRunner().run(request('req-recovery')));
    const recovered = rounds().at(-1).request_diagnostic;
    expect(recovered.checkpointEpoch).toBe(1); // deliberately equal to submitted baseline
    expect(recovered.reasons).toContain('source_changed');
    expect(recovered.reasons).not.toContain('legacy_projection');
    const validControl = (await raw()).filter(r => r.projection_control).at(-1)!.projection_control!;
    expect(validControl.sourceDigest).not.toBe(oldSource);
    expect(projections.at(-1).controlHeadDigest).not.toBe(projections[0].controlHeadDigest);
    await collect(freshRunner().run(request('req-after-recovery')));
    expect(rounds().at(-1).request_diagnostic.reasons).toEqual(['append']);
    const scoped = { ...request('req-new-scope'), readOnlyRoots: ['/fixture-b4-scope'] };
    await collect(freshRunner().run(scoped));
    const later = rounds().at(-1).request_diagnostic;
    expect(later.checkpointEpoch).toBe(2);
    expect(later.reasons).toContain('scope_changed');
    expect(later.reasons).not.toContain('source_changed');
    expect(later.reasons).not.toContain('legacy_projection');
    await collect(freshRunner().run({ ...scoped, requestId: 'req-after-scope' }));
    expect(rounds().at(-1).request_diagnostic.reasons).toEqual(['append']);
  });

  it('B4 SPEC rejects reset attribution from an unverified recovered control', async () => {
    const provider = createCogSeedRuntimeProvider({ resolveProfile: async () => profile, fetchImpl: async () => response() });
    const freshRunner = () => createRuntimeSessionRunner({ modelAdapter: createRuntimeModelAdapter({ provider }),
      toolRunner: { catalog: [], async run() { return { content: 'unused' }; } } });
    await collect(freshRunner().run(request()));
    const rows = (await readNativeRuntimeSession(UID, request().runtimeSessionId)).records.filter((r): r is NativeRuntimeTurnRecord => r.type === 'turn');
    const forged = buildProjectionControl(rows, restorePromptEpoch(rows), { reason: 'pressure_checkpoint', scopeHash: promptScopeHash(request()), losses: [] });
    forged.sourceDigest = '0'.repeat(64);
    await appendNativeSessionRecord(UID, request().runtimeSessionId, { type: 'turn', role: 'system', content: '',
      request_id: 'req-forged', created_at: '2026-11-19T00:00:00Z', projection_control: forged });
    await collect(freshRunner().run(request('req-after-forged')));
    expect(rounds().at(-1).request_diagnostic.reasons).toContain('source_changed');
    expect(rounds().at(-1).request_diagnostic.reasons).not.toContain('checkpoint_compacted');
  });
  it('sanitizes malicious runtime event extra fields again before persistent metrics', async () => {
    const runner = createRuntimeSessionRunner({ modelAdapter: { async *stream(input) {
      expect(input.promptProjection).toMatchObject({ checkpointEpoch: 0, rendererVersion: expect.any(Number), scopeDigest: expect.any(String) });
      yield { type: 'request_diagnostic', diagnostic: { version: 1, checkpointEpoch: 0, matchedMessages: 0, matchedChars: 0,
        reasons: ['initial', 'PRIVATE_PROMPT_SENTINEL'], body: 'PRIVATE_PROMPT_SENTINEL', key: 'SECRET_KEY_SENTINEL' } } as any;
      yield { type: 'delta', text: 'done' }; yield { type: 'done' };
    } }, toolRunner: { catalog: [], async run() { return { content: 'unused' }; } } });
    await collect(runner.run(request()));
    expect(rounds()[0].request_diagnostic).toEqual({ version: 1, checkpointEpoch: 0, matchedMessages: 0, matchedChars: 0, reasons: ['initial'] });
    expect(JSON.stringify(rounds())).not.toContain('PRIVATE_PROMPT_SENTINEL');
    expect(JSON.stringify(rounds())).not.toContain('SECRET_KEY_SENTINEL');
  });
  it('does not change task outcome when diagnostic computation or metric append fails', async () => {
    const store = new PromptRequestDiagnosticStore();
    vi.spyOn(store, 'submitted').mockImplementation(() => { throw new Error('diagnostic unavailable'); });
    const originalAppend = storage.appendJsonl;
    vi.spyOn(storage, 'appendJsonl').mockImplementation(async (file, value, current) => {
      if (file.endsWith('metrics.jsonl')) throw new Error('fixture metric append failure');
      return originalAppend(file, value, current);
    });
    const runner = createRuntimeSessionRunner({ modelAdapter: createRuntimeModelAdapter({ provider: createCogSeedRuntimeProvider({
      diagnosticStore: store, resolveProfile: async () => profile, fetchImpl: async () => response(),
    }) }), toolRunner: { catalog: [], async run() { return { content: 'unused' }; } } });
    expect((await collect(runner.run(request()))).at(-1)).toMatchObject({ type: 'result', text: 'done' });
  });
  it.each([{ name: 'default', factory: createDefaultNativeRuntimeExecutor }, { name: 'bare', factory: createNativeRuntimeExecutor }])('owns the adapter across tasks and forwards explicit release in $name', async ({ factory }) => {
    const provider = createCogSeedRuntimeProvider({ resolveProfile: async () => profile, fetchImpl: async () => response() });
    const reasons: string[][] = [];
    const executor = factory({ provider, kernelFactory: (deps: any) => ({
      async *run(req: any) {
        for await (const event of deps.modelAdapter.stream({ userId: req.userId, runtimeSessionId: req.runtimeSessionId,
          requestId: req.requestId, message: req.task, tools: [], readOnlyRoots: [] })) {
          if (event.type === 'request_diagnostic') reasons.push(event.diagnostic.reasons);
        }
        yield { type: 'result', requestId: req.requestId, runtimeSessionId: req.runtimeSessionId, text: 'done' };
      }, async cancel() {}, async getSession() { throw new Error('unused'); },
    }) });
    const run = { type: 'run' as const, protocol_version: 1, request_id: 'request', runtime_session_id: 'session', user_id: UID,
      task: 'fixture', read_only_roots: [], context: [], attachments: [] };
    await collect(executor(run)); await collect(executor(run));
    expect(reasons).toEqual([['initial'], ['append']]);
    executor.disposeSession?.(UID, 'session');
    await collect(executor(run));
    expect(reasons.at(-1)).toEqual(['initial']);
    executor.dispose?.();
    await collect(executor(run));
    expect(reasons.at(-1)).toEqual(['initial']);
  });
});
