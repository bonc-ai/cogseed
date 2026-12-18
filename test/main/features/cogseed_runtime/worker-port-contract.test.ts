import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { on } from 'node:events';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import { expect, it } from 'vitest';

import { COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, type RuntimeRunRequest } from '../../../../src/main/features/cogseed_runtime/protocol';
import { runRuntimeWorker, selectRuntimeExecutor } from '../../../../src/main/features/cogseed_runtime/worker';

async function* readPort(port: MessagePort) {
  for await (const [message] of on(port, 'message', { close: ['close'] })) yield message;
}

it('serves the existing Runtime handshake and correlated execution over a MessagePort', async () => {
  const { port1: host, port2: worker } = new MessageChannel();
  const replies = readPort(host);
  const running = runRuntimeWorker(selectRuntimeExecutor({ env: { COGSEED_COGSEED_RUNTIME_TEST_ECHO: '1' } }), {
    messages: readPort(worker),
    postMessage: value => worker.postMessage(value),
    close: () => worker.close(),
  });

  const request: RuntimeRunRequest = {
    type: 'run', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION,
    request_id: 'req-message-port', runtime_session_id: 'mruntime-message-port', user_id: 'fixture-user',
    task: 'fixture task', context: [], attachments: [],
  };

  try {
    const hello = replies.next();
    host.postMessage({ type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION });
    expect((await hello).value).toMatchObject({
      type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION,
    });
    host.postMessage(request);
    expect((await replies.next()).value).toMatchObject({
      type: 'event', status: 'started', request_id: request.request_id,
    });
    expect((await replies.next()).value).toMatchObject({
      type: 'result', status: 'completed', request_id: request.request_id,
      runtime_session_id: request.runtime_session_id, text: request.task,
    });
    host.postMessage({ type: 'shutdown' });
    await running;
    expect((await replies.next()).done).toBe(true);
  } finally {
    worker.close();
    host.close();
    await replies.return(undefined);
  }
}, 3000);


it('delivers a host steer frame to the running executor drain', async () => {
  const { port1: host, port2: worker } = new MessageChannel();
  const replies = readPort(host);
  const seen: string[] = [];
  const executor = async function* (request: RuntimeRunRequest, opts?: { signal?: AbortSignal | null; drainSteer?: () => Array<{ id: string; content: string }> }) {
    const base = { request_id: request.request_id, runtime_session_id: request.runtime_session_id };
    yield { type: 'event' as const, ...base, status: 'started' as const };
    for (let tick = 0; tick < 200; tick += 1) {
      for (const message of opts?.drainSteer?.() ?? []) {
        seen.push(message.content);
        yield {
          type: 'event' as const, ...base, status: 'running' as const,
          metadata: { kernel_event: 'steer_consumed', steer_id: message.id },
        };
      }
      if (seen.length) {
        yield { type: 'result' as const, ...base, status: 'completed' as const, text: 'completed' };
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    yield { type: 'error' as const, ...base, status: 'failed' as const, error: 'steer not drained' };
  };
  const running = runRuntimeWorker(executor as never, {
    messages: readPort(worker),
    postMessage: value => worker.postMessage(value),
    close: () => worker.close(),
  });
  const request: RuntimeRunRequest = {
    type: 'run', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION,
    request_id: 'req-steer-port', runtime_session_id: 'mruntime-steer-port', user_id: 'fixture-user',
    task: 'fixture task', context: [], attachments: [],
  };
  try {
    const hello = replies.next();
    host.postMessage({ type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION });
    expect((await hello).value).toMatchObject({ type: 'hello' });
    host.postMessage(request);
    expect((await replies.next()).value).toMatchObject({ type: 'event', status: 'started', request_id: request.request_id });
    host.postMessage({
      type: 'steer', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION,
      request_id: request.request_id, runtime_session_id: request.runtime_session_id,
      message_id: 'steer_port_1', content: 'Check the source before finishing.',
    });
    expect((await replies.next()).value).toMatchObject({
      type: 'event', status: 'running', request_id: request.request_id,
      metadata: { kernel_event: 'steer_consumed', steer_id: 'steer_port_1' },
    });
    expect(seen).toEqual(['Check the source before finishing.']);
    expect((await replies.next()).value).toMatchObject({ type: 'result', status: 'completed' });
    host.postMessage({ type: 'shutdown' });
    await running;
    expect((await replies.next()).done).toBe(true);
  } finally {
    worker.close();
    host.close();
    await replies.return(undefined);
  }
}, 3000);

it.each(['echo', 'host-tools'] as const)('runs %s through the real Electron Utility Process port', scenario => {
  const requireFromTest = createRequire(import.meta.url);
  const stock = join(dirname(requireFromTest.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireFromTest('electron');
  const profile = mkdtempSync(join(tmpdir(), 'cogseed-runtime-port-profile-'));
  const env = { ...process.env, COGSEED_WORKSPACE_ROOT: profile };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  try {
    const result = spawnSync(electron, [
      join(__dirname, 'fixtures/message-port-host.cjs'),
      process.cwd(), String(COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION), scenario, '--user-data-dir=' + profile,
    ], { env, timeout: 15_000, encoding: 'utf8', killSignal: 'SIGKILL' });
    expect(result.status, result.error?.message || result.stderr).toBe(0);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}, 17_000);

it.each(['jsonl', 'message-port'] as const)('runs the original controller and host service over %s', mode => {
  const requireFromTest = createRequire(import.meta.url);
  const stock = join(dirname(requireFromTest.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
  const electron = process.platform === 'darwin' && existsSync(stock) ? stock : requireFromTest('electron');
  const profile = mkdtempSync(join(tmpdir(), 'cogseed-runtime-host-profile-'));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  try {
    const result = spawnSync(electron, [
      join(__dirname, 'fixtures/runtime-worker-host.cjs'), process.cwd(), profile, mode,
    ], { env, timeout: 25_000, encoding: 'utf8', killSignal: 'SIGKILL' });
    expect(result.status, result.error?.message || result.stderr).toBe(0);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}, 28_000);
