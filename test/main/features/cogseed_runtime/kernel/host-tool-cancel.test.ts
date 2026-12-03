/** WP2: host-side single-call cancellation is a frame, not just a dropped waiter. */
import { describe, expect, it, vi } from 'vitest';

import { createRuntimeHostToolClient } from '../../../../../src/main/features/cogseed_runtime/kernel/tools/host-tools';

describe('host tool single-call cancel', () => {
  it('sends host_tool_cancel when the local wait is aborted', async () => {
    const frames: unknown[] = [];
    const client = createRuntimeHostToolClient((message) => { frames.push(message); });
    const controller = new AbortController();
    const pending = client.call({
      requestId: 'req-1', runtimeSessionId: 'sess-1', name: 'write_file',
      input: { path: '/tmp/x' }, signal: controller.signal,
    });
    const callFrame = frames[0] as { call_id: string };
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
    expect(frames[1]).toMatchObject({
      type: 'host_tool_cancel',
      request_id: 'req-1',
      runtime_session_id: 'sess-1',
      call_id: callFrame.call_id,
      reason: 'user_cancel',
    });
    // A late host result is ignored, not delivered to an already-released call.
    expect(client.resolve({ call_id: callFrame.call_id, content: 'late' } as never)).toBe(false);
  });

  it('cancel() rejects one waiter and leaves other calls pending', async () => {
    const frames: unknown[] = [];
    const client = createRuntimeHostToolClient((message) => { frames.push(message); });
    const first = client.call({ requestId: 'req-2', runtimeSessionId: 'sess-2', name: 'read_file', input: {} });
    const second = client.call({ requestId: 'req-2', runtimeSessionId: 'sess-2', name: 'read_file', input: {} });
    const firstId = (frames[0] as { call_id: string }).call_id;
    expect(client.cancel(firstId, 'run_end')).toBe(true);
    await expect(first).rejects.toThrow(/cancelled/);
    expect(client.resolve({ type: 'host_tool_result', request_id: 'req-2', runtime_session_id: 'sess-2', call_id: (frames[1] as { call_id: string }).call_id, content: 'ok' })).toBe(true);
    await expect(second).resolves.toMatchObject({ content: 'ok' });
    expect(frames.some((frame) => (frame as { type?: string }).type === 'host_tool_cancel')).toBe(true);
  });

  it('reports false when the call is already settled', () => {
    const client = createRuntimeHostToolClient(() => undefined);
    expect(client.cancel('missing')).toBe(false);
    expect(client.rejectAll).toBeTypeOf('function');
  });
});
