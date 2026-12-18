import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import * as path from 'node:path';

import { COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, type RuntimeRunRequest } from '../../../../src/main/features/cogseed_runtime/protocol';

const children: ChildProcessWithoutNullStreams[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    if (!child.killed) child.kill();
  }
});

function startEchoWorker(host = false): { child: ChildProcessWithoutNullStreams; nextLine: () => Promise<any> } {
  const child = spawn(process.execPath, [path.join(process.cwd(), 'bin', 'cogseed-runtime-worker.cjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      COGSEED_PC_DIR: process.cwd(),
      COGSEED_COGSEED_RUNTIME_TEST_ECHO: '1',
      COGSEED_COGSEED_RUNTIME_TEST_HOST_ECHO: host ? '1' : '0',
    },
  });
  children.push(child);
  const rl = createInterface({ input: child.stdout });
  const queue: any[] = [];
  const waiters: Array<(value: any) => void> = [];
  rl.on('line', (line) => {
    const parsed = JSON.parse(line);
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else queue.push(parsed);
  });
  return {
    child,
    nextLine: () => {
      const existing = queue.shift();
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

describe('cogseed-runtime-worker.cjs', () => {
  it('speaks protocol JSONL on stdout and keeps task output correlated', async () => {
    const { child, nextLine } = startEchoWorker();
    child.stdin.write(`${JSON.stringify({ type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION })}\n`);
    expect(await nextLine()).toEqual({
      type: 'hello',
      protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION,
      capabilities: ['run', 'cancel', 'steer-v1', 'health', 'shutdown', 'cogseed-host-tools-v1', 'host-call-cancel-v1'],
    });

    const req: RuntimeRunRequest = {
      protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION,
      type: 'run',
      request_id: 'req-entry',
      runtime_session_id: 'mruntime-entry',
      user_id: 'runtime-entry-user',
      task: 'echo body',
      context: [],
      attachments: [],
    };
    child.stdin.write(`${JSON.stringify(req)}\n`);

    expect(await nextLine()).toEqual(expect.objectContaining({ type: 'event', request_id: 'req-entry', status: 'started' }));
    expect(await nextLine()).toEqual(expect.objectContaining({ type: 'result', request_id: 'req-entry', runtime_session_id: 'mruntime-entry', status: 'completed', text: 'echo body' }));
  });
});


it.each([false, true])('negotiates host cancellation honestly with host support=%s', async supported => {
  const { child, nextLine } = startEchoWorker(true);
  const send = (frame: unknown) => child.stdin.write(`${JSON.stringify(frame)}\n`);
  send({ type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION,
    ...(supported ? { capabilities: ['host-call-cancel-v1'] } : {}) });
  expect((await nextLine()).capabilities).toContain('host-call-cancel-v1');
  send({ type: 'run', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION,
    request_id: 'req-old-host', runtime_session_id: 'mruntime-old-host', user_id: 'fixture-user',
    task: JSON.stringify({ hostTools: [{ name: 'publish_outputs' }] }), context: [], attachments: [] });
  expect((await nextLine()).status).toBe('started');
  const call = await nextLine();
  expect(call.type).toBe('host_tool_call');
  send({ type: 'cancel', request_id: 'req-old-host' });
  if (supported) expect(await nextLine()).toMatchObject({ type: 'host_tool_cancel', call_id: call.call_id,
    request_id: call.request_id, runtime_session_id: call.runtime_session_id });
  expect(await nextLine()).toMatchObject({ type: 'error', status: 'cancelled' });
});

it('worker ignores remote host result/cancel frames with incomplete or foreign identity', async () => {
  const { child, nextLine } = startEchoWorker(true);
  const send = (frame: unknown) => child.stdin.write(`${JSON.stringify(frame)}\n`);
  send({ type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION });
  await nextLine();
  send({ type: 'run', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION,
    request_id: 'req-worker-matrix', runtime_session_id: 'mruntime-worker-matrix', user_id: 'fixture-user',
    task: JSON.stringify({ hostTools: [{ name: 'publish_outputs' }] }), context: [], attachments: [] });
  await nextLine();
  const call = await nextLine();
  for (const identity of [{ request_id: 'foreign', runtime_session_id: call.runtime_session_id },
    { request_id: call.request_id, runtime_session_id: 'foreign' }, {}]) {
    send({ type: 'host_tool_cancel', call_id: call.call_id, reason: 'run_end', ...identity });
    send({ type: 'host_tool_result', call_id: call.call_id, content: 'foreign', ...identity });
  }
  send({ type: 'host_tool_result', request_id: call.request_id, runtime_session_id: call.runtime_session_id,
    call_id: call.call_id, content: 'valid' });
  const result = await nextLine();
  expect(result).toMatchObject({ type: 'result', status: 'completed' });
  expect(JSON.parse(result.text)).toEqual([{ name: 'publish_outputs', content: 'valid' }]);
});
