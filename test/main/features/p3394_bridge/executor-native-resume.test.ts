import { describe, expect, it, vi } from 'vitest';
import { P3394BridgeKernel } from '../../../../src/main/features/p3394_bridge/bridge';
import { P3394BridgeExecutor } from '../../../../src/main/features/p3394_bridge/executor';
import { P3394InMemoryRuntimeAdapter } from '../../../../src/main/features/p3394_bridge/runtime-adapter';

function fixture() {
  const runtime = new P3394InMemoryRuntimeAdapter();
  const executor = new P3394BridgeExecutor({ bridge: new P3394BridgeKernel(), runtime });
  executor.sessions.open({ session_id: 'session', goal: 'goal', agent_id: 'local' });
  executor.tasks.submit({ task_id: 'task', session_id: 'session', message_id: 'message' });
  executor.tasks.markRecoverable('task');
  return { executor, runtime };
}

describe('executor native resume barrier', () => {
  it('awaits native resume before consuming the original task stream cursor', async () => {
    const { executor, runtime } = fixture();
    let release!: () => void;
    const order: string[] = [];
    runtime.resume = vi.fn(async sessionId => { order.push('resume:' + sessionId); await new Promise<void>(r => { release = r; }); order.push('ready'); });
    runtime.stream = vi.fn(async function* (taskId, afterSequence) { order.push('stream:' + taskId + ':' + afterSequence); });
    const pending = executor.resumeForward('task', 'session', 2);
    try { expect(order).toEqual(['resume:session']); expect(runtime.stream).not.toHaveBeenCalled(); }
    finally { release?.(); await pending; }
    expect(order).toEqual(['resume:session', 'ready', 'stream:task:2']);
  });
  it('does not stream or promote a task when native recovery fails', async () => {
    const { executor, runtime } = fixture();
    runtime.resume = vi.fn(async () => { throw new Error('native proof unreadable'); });
    runtime.stream = vi.fn(async function* () {});
    await expect(executor.resumeForward('task', 'session', 4)).rejects.toThrow('native proof unreadable');
    expect(runtime.stream).not.toHaveBeenCalled();
    expect(executor.tasks.require('task').state).toBe('recoverable');
  });
  it('retains input-required from recovery as a waiting task/session', async () => {
    const { executor, runtime } = fixture();
    runtime.resume = async () => {};
    runtime.stream = async function* () { yield { task_id: 'task', sequence: 2, kind: 'input_required', data: { state: 'unknown' } }; };
    await executor.resumeForward('task', 'session', 1);
    expect(executor.tasks.require('task').state).toBe('input-required');
    expect(executor.sessions.require('session').state).toBe('waiting');
  });
  it('keeps an acknowledged waiting state when the cursor has no new events', async () => {
    const { executor, runtime } = fixture();
    executor.tasks.start('task'); executor.tasks.awaitInput('task');
    executor.sessions.activate('session'); executor.sessions.toWaiting('session');
    runtime.resume = async () => {};
    runtime.stream = async function* () {};
    await executor.resumeForward('task', 'session', 2);
    expect(executor.tasks.require('task').state).toBe('input-required');
    expect(executor.sessions.require('session').state).toBe('waiting');
  });

});
