/** AC-H04: request, session and call identity must all match before settling or aborting. */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import { createRuntimeWorkerService, type RuntimeWorkerChild } from '../../../../src/main/features/cogseed_runtime/worker-process';
import { COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, type RuntimeHostToolResult, type RuntimeRunRequest } from '../../../../src/main/features/cogseed_runtime/protocol';
import { createRuntimeHostToolClient } from '../../../../src/main/features/cogseed_runtime/kernel/tools/host-tools';

it('AC-H04: a host result with a mismatched session cannot settle a matching call id', async () => {
  const frames: Array<Record<string, unknown>> = [];
  const client = createRuntimeHostToolClient(message => frames.push(message as unknown as Record<string, unknown>));
  const pending = client.call({ requestId: 'req-secondary-host', runtimeSessionId: 'mruntime-owner', name: 'publish_outputs', input: {} });
  const result = { type: 'host_tool_result', request_id: 'req-secondary-host', runtime_session_id: 'mruntime-other',
    call_id: frames[0].call_id, content: 'foreign result' } as RuntimeHostToolResult;
  const acceptedWrongSession = client.resolve(result);
  // Always settle the real waiter, even if the implementation incorrectly consumed it.
  client.resolve({ ...result, runtime_session_id: 'mruntime-owner', content: 'correct result' });
  await pending;
  expect(acceptedWrongSession).toBe(false);
});

it('AC-H04: a cancellation with a mismatched session cannot abort an active host call', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const events = new EventEmitter();
  const child = Object.assign(events, { stdin, stdout, stderr, killed: false,
    kill() { this.killed = true; events.emit('exit', 0, null); return true; } });
  const write = (message: unknown) => stdout.write(`${JSON.stringify(message)}\n`);
  const request: RuntimeRunRequest = { protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, type: 'run',
    request_id: 'req-secondary-host', runtime_session_id: 'mruntime-owner', user_id: 'secondary-user',
    task: 'Fixture only.', context: [], attachments: [] };
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let signal: AbortSignal | undefined;
  stdin.on('data', chunk => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const message = JSON.parse(line);
      if (message.type === 'hello') write({ type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, capabilities: ['run', 'cancel', 'host-call-cancel-v1'] });
      if (message.type === 'run') write({ type: 'host_tool_call', request_id: request.request_id,
        runtime_session_id: request.runtime_session_id, call_id: 'call-owner', name: 'publish_outputs', input: {} });
      if (message.type === 'host_tool_result') write({ type: 'result', request_id: request.request_id,
        runtime_session_id: request.runtime_session_id, status: 'completed', text: 'done' });
      if (message.type === 'shutdown') child.kill();
    }
  });
  const service = createRuntimeWorkerService({ spawnWorker: () => child as unknown as RuntimeWorkerChild,
    hostToolHandler: async (_call, context) => { signal = context.signal; started(); await gate; return { content: 'ok' }; } });
  const consume = (async () => { for await (const _event of service.run(request)) { /* drain */ } })();
  try {
    await entered;
    write({ type: 'host_tool_cancel', request_id: request.request_id, runtime_session_id: 'mruntime-other', call_id: 'call-owner', reason: 'user_cancel' });
    await Promise.resolve();
    const incorrectlyAborted = signal?.aborted;
    release();
    await consume;
    expect(incorrectlyAborted, 'A matching request id alone does not authorize another session to cancel').toBe(false);
  } finally {
    release();
    await service.shutdown();
  }
});
