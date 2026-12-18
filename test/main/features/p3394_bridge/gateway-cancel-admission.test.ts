/** Execute the gateway's actual admission/cancel/handler blocks in a VM.
 * No gateway process, socket, CLI, workspace or model is launched. */
import { describe, it, expect, vi } from 'vitest';
import * as vm from 'node:vm';
const { gatewayHarness, parseShimFrames, runW3a } = require('../fixtures/shim-cancel-driver.cjs');
const harness = () => gatewayHarness(vi);
describe('F3a gateway cancel admission', () => {
  it('cancels an already admitted queued task before runtime deliver', async () => {
    const h = harness(); h.admit();
    await h.cancel({ ...h.original, message_id: 'm1:cancel', kind: 'control', performative: 'cancel' });
    await h.run();
    expect(h.deliver).not.toHaveBeenCalled();
    expect(h.replies[0].text).toContain('取消');
  });
  it.each([
    [true, '[已取消]'],
    [false, '[取消已请求：未确认终止]'],
  ] as const)('waits for the last runtime to confirm cancellation (%s)', async (confirmed, receipt) => {
    const h = harness();
    h.admit();
    let confirm!: (value: boolean) => void;
    let finish!: (value: string) => void;
    const pending = new Promise<boolean>(resolve => { confirm = resolve; });
    h.deliver.mockImplementation(() => new Promise<string>(resolve => { finish = resolve; }));
    const running = h.run();
    await vi.waitFor(() => expect(h.deliver).toHaveBeenCalledOnce());
    const cancel = vi.fn(() => pending);
    h.context.sscliRuntime.cancel = cancel;
    const cancelling = h.cancel({ ...h.original, message_id: 'm1:cancel' });
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith('task1'));
    expect(h.replies).toEqual([]);
    confirm(confirmed);
    await cancelling;
    expect(h.replies).toEqual([expect.objectContaining({ text: receipt })]);
    finish('late result');
    await running;
    expect({
      replies: h.replies.map((r: { text: string }) => r.text),
      cached: h.remember.mock.calls,
    }).toEqual({ replies: [receipt], cached: [] });
  });
  it('records a confirmed cancel outcome for observability without treating an unconfirmed one as killed', async () => {
    for (const confirmed of [true, false]) {
      const h = harness(); h.admit();
      let finish!: (value: string) => void;
      h.deliver.mockImplementation(() => new Promise<string>(resolve => { finish = resolve; }));
      const running = h.run();
      await vi.waitFor(() => expect(h.deliver).toHaveBeenCalledOnce());
      h.context.sscliRuntime.cancel = async () => confirmed;
      await h.cancel({ ...h.original, message_id: 'm1:cancel' });
      expect(h.logs).toContain(`[p3394-gateway] cancel task task1 ${confirmed ? '(killed)' : '(nothing running)'}`);
      finish('late result'); await running;
    }
  });
  it('holds the same task id until the cancel adapter and original execution have both settled', async () => {
    const h = harness();
    h.admit();
    let fail!: (error: Error) => void;
    let release!: (value: boolean) => void;
    h.deliver.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    h.context.cancelTask = vi.fn(() => new Promise<boolean>(resolve => { release = resolve; }));
    const running = h.run();
    await vi.waitFor(() => expect(h.deliver).toHaveBeenCalledOnce());
    const control = { ...h.original, message_id: 'm1:cancel' };
    const cancelling = h.cancel(control);
    await h.cancel(control);
    expect(h.context.cancelTask).toHaveBeenCalledOnce();
    fail(new Error('aborted'));
    await running;
    expect(h.admit()).toBe(false);
    release(true);
    await cancelling;
    expect(h.replies.map((r: { text: string }) => r.text)).toEqual(['[已取消]']);
    const next = { ...h.original, message_id: 'm2', idempotency_key: 'i2' };
    expect(h.admit(next)).toBe(true);
    await h.run(next);
    await h.cancel(control);
    expect(h.replies.map((r: { text: string }) => r.text)).toEqual(['[已取消]', 'done', '[取消未命中：未确认终止]']);
    expect(h.remember.mock.calls).toEqual([['i2', 'done']]);
  });
  it.each([true, false])('drops a result cancelled during stream flush (background=%s)', async promoted => {
    const h = harness();
    h.admit();
    const finish = vi.fn();
    h.context.createBackgroundController = () => ({ promoted, finish });
    let flush!: () => void;
    const draining = vi.fn(() => new Promise<void>(resolve => { flush = resolve; }));
    h.context.createStreamEmitter = () => ({ stop() {}, finish: draining });
    const running = h.run();
    await vi.waitFor(() => expect(draining).toHaveBeenCalledOnce());
    await h.cancel({ ...h.original, message_id: 'm1:cancel' });
    flush();
    await running;
    expect(h.replies.map((r: { text: string }) => r.text)).toEqual(['[取消已请求：未确认终止]']);
    expect(h.remember).not.toHaveBeenCalled();
    if (promoted) {
      expect(finish).toHaveBeenCalledOnce();
      expect(finish).toHaveBeenCalledWith({ outcome: 'failed', error: expect.objectContaining({ code: 'p3394_background_cancelled' }) });
    } else expect(finish).not.toHaveBeenCalled();
  });
  it('retains the marker across async pre-admission setup and never delivers afterwards', async () => {
    const h = harness(); h.admit();
    const release = h.holdOpen(); const running = h.run();
    await vi.waitFor(() => expect(h.openSeen()).toBe(true));
    await h.cancel({ ...h.original, message_id: 'm1:cancel' });
    release(); await running;
    expect(h.deliver).not.toHaveBeenCalled();
  });
  it('rejects wrong sender/session/message and unknown future tasks without poisoning later admission', async () => {
    const h = harness(); h.admit();
    for (const bad of [{ session_id: 'wrong' }, { sender: { agent_id: 'wrong' } }, { payload: { parts: [{ type: 'control', data: { message_id: 'wrong' } }] } }, { task_id: 'future' }]) {
      await h.cancel({ ...h.original, message_id: 'm1:cancel', ...bad });
    }
    await h.run();
    expect(h.deliver).toHaveBeenCalledTimes(1);
    expect(h.replies.slice(0, 4).map((r: { text: string }) => r.text)).toEqual(Array(4).fill('[取消未命中：未确认终止]'));
    expect(vm.runInContext('admittedTasks.size', h.context)).toBe(0);
  });
});

describe('W3a WorkBuddy fatal auth', () => {
  it('real failed frame rejects SscliRuntime pending and actual admitted handler emits only an error without success memory', async () => {
    const capture = runW3a('auth');
    const parsed = parseShimFrames(capture.frames);
    await expect(parsed.completion).rejects.toThrow('p3394_workbuddy_auth_required');
    expect(parsed.runtime.pending.size).toBe(0);
    const h = harness();
    h.admit();
    h.deliver.mockImplementation(() => parseShimFrames(capture.frames).completion);
    await h.run();
    expect(h.deliver).toHaveBeenCalledTimes(1);
    expect(h.deliver.mock.calls[0][3].taskId).toBe('task1');
    expect(h.replies.map((r: { text: string }) => r.text)).toEqual(['[p3394_gateway_error] p3394_workbuddy_auth_required']);
    expect(h.remember).not.toHaveBeenCalled();
    expect(vm.runInContext('admittedTasks.size', h.context)).toBe(0);
  });
});
