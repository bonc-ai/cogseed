import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCogSeedHostToolRouter } from '../../../../src/main/features/cogseed_backend/host-tool-router';
import * as source from '../../../../src/main/features/cogseed_backend/result-source-authorization';
const request = { user_id: 'fixture', request_id: 'req-bridge', runtime_session_id: 'mruntime-bridge', task: '', context: [], attachments: [], read_only_roots: [], writable_roots: [] };
const call = { type: 'host_tool_call' as const, call_id: 'bridge', request_id: request.request_id, runtime_session_id: request.runtime_session_id, name: 'runtime_result_source_authorize' as const, input: { ref: 'read_file.' + 'a'.repeat(64) } };
afterEach(() => vi.restoreAllMocks());
describe('internal result source host bridge', () => {
 it('binds source lookup to the host envelope and returns only authority', async () => {
  const authorize = vi.spyOn(source, 'authorizeRuntimeResultSource').mockResolvedValue({ sourceStatus: 'unknown', sourceIsError: true, sourceUnconfirmed: false });
  const result = await createCogSeedHostToolRouter().handle(call, { request } as never);
  expect(result.isError).not.toBe(true);
  expect(authorize).toHaveBeenCalledWith('fixture', expect.objectContaining({ userId: 'fixture', requestId: 'req-bridge', runtimeSessionId: 'mruntime-bridge' }), call.input.ref);
  expect(JSON.parse(result.content)).toEqual({ sourceStatus: 'unknown', sourceIsError: true, sourceUnconfirmed: false });
 });
 it('rejects foreign envelopes, model-supplied paths and cancellation before source lookup', async () => {
  const authorize = vi.spyOn(source, 'authorizeRuntimeResultSource');
  const router = createCogSeedHostToolRouter();
  for (const bad of [{ ...call, request_id: 'req-foreign' }, { ...call, runtime_session_id: 'mruntime-foreign' }, { ...call, input: { ...call.input, path: '/forged' } }]) {
   expect((await router.handle(bad, { request } as never)).isError).toBe(true);
  }
  const controller = new AbortController(); controller.abort();
  expect((await router.handle(call, { request, signal: controller.signal } as never)).isError).toBe(true);
  expect(authorize).not.toHaveBeenCalled();
 });
 it('fails closed on helper failure or revocation', async () => {
  const authorize = vi.spyOn(source, 'authorizeRuntimeResultSource').mockRejectedValueOnce(new Error('fixture failure')).mockResolvedValue(null);
  const router = createCogSeedHostToolRouter();
  for (let i = 0; i < 2; i++) expect(await router.handle(call, { request } as never)).toMatchObject({ isError: true, content: expect.stringContaining('E_RESULT_SOURCE_RECHECK_REQUIRED') });
  expect(authorize).toHaveBeenCalledTimes(2);
 });
});

describe('internal history source host bridge', () => {
 const historyCall = { ...call, name: 'runtime_history_sources_authorize' as const, input: { sources: [{ rawIndex: 3, sourceDigest: 'b'.repeat(64) }] } };
 it('uses host identity and returns coordinates and fixed reasons without private text', async () => {
  const authorize = vi.spyOn(source, 'authorizeRuntimeHistorySources').mockResolvedValue({ allowed: [], denied: [{ rawIndex: 3, reason: 'source_unavailable' }] });
  const result = await createCogSeedHostToolRouter().handle(historyCall, { request } as never);
  expect(authorize).toHaveBeenCalledWith('fixture', expect.objectContaining({ userId: 'fixture', requestId: 'req-bridge', runtimeSessionId: 'mruntime-bridge' }), historyCall.input.sources);
  expect(result.isError).not.toBe(true);
  expect(JSON.parse(result.content)).toEqual({ allowed: [], denied: [{ rawIndex: 3, reason: 'source_unavailable' }] });
 });
 it('rejects foreign envelopes, injected origins, cancellation and unavailable authority', async () => {
  const authorize = vi.spyOn(source, 'authorizeRuntimeHistorySources');
  const router = createCogSeedHostToolRouter();
  for (const bad of [{ ...historyCall, request_id: 'req-foreign' }, { ...historyCall, runtime_session_id: 'mruntime-foreign' }, { ...historyCall, input: { ...historyCall.input, connector_id: 'forged' } }]) expect((await router.handle(bad, { request } as never)).isError).toBe(true);
  const controller = new AbortController(); controller.abort();
  expect((await router.handle(historyCall, { request, signal: controller.signal } as never)).isError).toBe(true);
  expect(authorize).not.toHaveBeenCalled();
  authorize.mockRejectedValueOnce(new Error('PRIVATE_ERROR')).mockResolvedValue(null);
  for (let i = 0; i < 2; i++) {
   const result = await router.handle(historyCall, { request } as never);
   expect(result).toMatchObject({ isError: true, content: expect.stringContaining('E_RUNTIME_HISTORY_AUTHORIZATION_REQUIRED') });
   expect(result.content).not.toContain('PRIVATE_ERROR');
  }
 });
});
