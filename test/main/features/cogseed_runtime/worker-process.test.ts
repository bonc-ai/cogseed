import { afterEach, describe, expect, it } from 'vitest';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

import {
  COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION,
  type RuntimeEventEnvelope,
  type RuntimeRunRequest,
} from '../../../../src/main/features/cogseed_runtime/protocol';
import { createRuntimeWorkerService, type RuntimeWorkerChild } from '../../../../src/main/features/cogseed_runtime/worker-process';

type FakeChild = RuntimeWorkerChild & {
  sent: unknown[];
  exitNow(code?: number): void;
};

const children: FakeChild[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) child.exitNow(0);
});

function makeChild(onMessage?: (msg: any, child: FakeChild) => void): FakeChild {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const handlers = new Map<string, Set<(...args: any[]) => void>>();
  const sent: unknown[] = [];
  const child: FakeChild = {
    stdin: stdin as any,
    stdout: stdout as any,
    stderr: stderr as any,
    killed: false,
    kill: () => { child.exitNow(0); return true; },
    on: (event: string, handler: (...args: any[]) => void) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)!.add(handler);
      return child as any;
    },
    once: (event: string, handler: (...args: any[]) => void) => {
      const wrapped = (...args: any[]) => {
        handlers.get(event)?.delete(wrapped);
        handler(...args);
      };
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)!.add(wrapped);
      return child as any;
    },
    off: (event: string, handler: (...args: any[]) => void) => {
      handlers.get(event)?.delete(handler);
      return child as any;
    },
    sent,
    exitNow: (code = 0) => {
      if (child.killed) return;
      child.killed = true;
      for (const handler of handlers.get('exit') || []) handler(code, null);
      stdout.end(); stderr.end(); stdin.end();
    },
  } as any;
  stdin.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line);
      sent.push(parsed);
      if (onMessage) onMessage(parsed, child);
    }
  });
  children.push(child);
  return child;
}

function write(child: FakeChild, msg: unknown): void {
  child.stdout.write(`${JSON.stringify(msg)}\n`);
}

function request(id = 'req-A'): RuntimeRunRequest {
  return {
    protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION,
    type: 'run',
    request_id: id,
    runtime_session_id: `mruntime-${id}`,
    user_id: 'runtime-worker-user',
    task: 'Echo this',
    context: [],
    attachments: [],
  };
}

async function collect(iterable: AsyncIterable<RuntimeEventEnvelope>): Promise<RuntimeEventEnvelope[]> {
  const out: RuntimeEventEnvelope[] = [];
  for await (const ev of iterable) out.push(ev);
  return out;
}

describe('CogSeed Runtime worker process service', () => {
  it('retains only the matching browser wait, including when cancellation races terminal delivery', async () => {
    const settled = new Map<string, boolean>();
    const service = createRuntimeWorkerService({
      spawnWorker: () => makeChild((msg, child) => {
        if (msg.type === 'hello') write(child, { type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION });
        if (msg.type === 'run') write(child, {
          type: 'error', request_id: msg.request_id, runtime_session_id: msg.runtime_session_id,
          status: msg.request_id === 'cancelled' ? 'cancelled' : 'failed',
          error: 'Manual browser verification required.',
          metadata: { code: msg.request_id === 'other' ? 'transcript_confirmation_required' : 'browser_verification_required' },
        });
      }),
      onRunSettled: (req, retain) => { settled.set(req.request_id, !!retain); },
    });
    try {
      await Promise.all(['wait', 'cancelled', 'other', 'abort'].map(async id => {
        const control = new AbortController();
        for await (const event of service.run(request(id), { signal: control.signal })) {
          expect(event.request_id).toBe(id);
          if (id === 'abort') control.abort();
          break;
        }
      }));
      expect(Object.fromEntries(settled)).toEqual({ wait: true, cancelled: false, other: false, abort: false });
    } finally { await service.shutdown(); }
  });

  it('shares asynchronous worker startup between concurrent runs', async () => {
    const service = createRuntimeWorkerService({
      spawnWorker: async () => makeChild((msg, child) => {
        if (msg.type === 'hello') {
          write(child, { type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION });
        }
        if (msg.type === 'run') {
          write(child, { type: 'result', request_id: msg.request_id, runtime_session_id: msg.runtime_session_id, status: 'completed' });
        }
      }),
    });
    try {
      const results = await Promise.all([collect(service.run(request('one'))), collect(service.run(request('two')))]);
      expect(results.map((events) => events[0]?.request_id)).toEqual(['one', 'two']);
      expect(children).toHaveLength(1);
      expect(children[0].sent.filter((msg: any) => msg.type === 'hello')).toHaveLength(1);
    } finally {
      await service.shutdown();
    }
  });

  it('discards a child whose setup finishes after shutdown without affecting the next worker', async () => {
    let release!: () => void;
    let starting!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const spawned = new Promise<void>((resolve) => { starting = resolve; });
    let spawnCount = 0;
    const service = createRuntimeWorkerService({
      spawnWorker: async () => {
        if (++spawnCount === 1) {
          starting();
          await gate;
          return makeChild();
        }
        return makeChild((msg, child) => {
          if (msg.type === 'hello') write(child, { type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION });
          if (msg.type === 'run') {
            write(child, { type: 'result', request_id: msg.request_id, runtime_session_id: msg.runtime_session_id, status: 'completed' });
          }
        });
      },
    });
    const stopped = collect(service.run(request('stopped')));
    const rejected = expect(stopped).rejects.toThrow(/shutdown/);
    try {
      await spawned;
      await service.shutdown();
      await expect(collect(service.run(request('next')))).resolves.toMatchObject([{ status: 'completed' }]);
      release();
      await rejected;
      expect(children.at(-1)?.killed).toBe(true);
      await expect(collect(service.run(request('later')))).resolves.toMatchObject([{ status: 'completed' }]);
      expect(spawnCount).toBe(2);
    } finally {
      release();
      await service.shutdown();
    }
  });

  it('handshakes and correlates responses by request_id', async () => {
    const service = createRuntimeWorkerService({
      handshakeTimeoutMs: 500,
      spawnWorker: () => makeChild((msg, child) => {
        if (msg.type === 'hello') {
          write(child, { type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, capabilities: ['run', 'cancel'] });
        }
        if (msg.type === 'run') {
          write(child, { type: 'event', request_id: msg.request_id, runtime_session_id: msg.runtime_session_id, status: 'started', text: 'started' });
          write(child, { type: 'result', request_id: msg.request_id, runtime_session_id: msg.runtime_session_id, status: 'completed', text: 'done' });
        }
      }),
    });

    const events = await collect(service.run(request('req-A')));

    expect(events.map((e) => e.type)).toEqual(['event', 'result']);
    expect(events.every((e) => e.request_id === 'req-A')).toBe(true);
    expect(children[0].sent[0]).toEqual({ type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, capabilities: ['host-call-cancel-v1'] });
    await service.shutdown();
  });

  it('retains the original host source fence through hello handshake and refuses stale inline context before a run frame', async () => {
    // Transport seam contract only: source semantics are covered by BRT7.
    // Existing makeChild is the external JSONL peer, not a successful source
    // verifier. No process/model/network runs and no timing/sleep guesses.
    let sourceCurrent = true;
    let handshakeCompleted = false;
    const checks: Array<{ current: boolean; afterHello: boolean }> = [];
    const beforeDispatch = () => {
      checks.push({ current: sourceCurrent, afterHello: handshakeCompleted });
      if (!sourceCurrent) throw new Error('original inline source is stale');
    };
    // Capture/check the original host admission before async startup.
    expect(() => beforeDispatch()).not.toThrow();
    const baseline = createRuntimeWorkerService({
      spawnWorker: () => makeChild((msg, child) => {
        if (msg.type === 'hello') {
          handshakeCompleted = true;
          write(child, { type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION });
        }
        if (msg.type === 'run') write(child, { type: 'result', request_id: msg.request_id,
          runtime_session_id: msg.runtime_session_id, status: 'completed', text: 'original peer result' });
      }),
    });
    try {
      const events = await collect(baseline.run(request('req-source-current'), { beforeDispatch } as any));
      expect(events).toMatchObject([{ type: 'result', request_id: 'req-source-current',
        status: 'completed', text: 'original peer result' }]);
      const frame = children.at(-1)!.sent.find((msg: any) => msg.type === 'run') as Record<string, unknown>;
      expect(frame, 'BASELINE: original service actually wrote one valid request').toBeTruthy();
      expect(frame).not.toHaveProperty('beforeDispatch');
    } finally { await baseline.shutdown(); }

    handshakeCompleted = false;
    let receivedHello!: () => void;
    const helloReceived = new Promise<void>(resolve => { receivedHello = resolve; });
    let releaseHello!: () => void;
    let target: FakeChild | undefined;
    const service = createRuntimeWorkerService({
      spawnWorker: () => makeChild((msg, child) => {
        target = child;
        if (msg.type === 'hello') {
          releaseHello = () => {
            handshakeCompleted = true;
            write(child, { type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION });
          };
          receivedHello();
        }
        // Complete an erroneously sent request too: a failure must report the
        // real leaked run frame, not hang until handshake/test timeout.
        if (msg.type === 'run') write(child, { type: 'result', request_id: msg.request_id,
          runtime_session_id: msg.runtime_session_id, status: 'completed', text: 'stale context reached peer' });
      }),
    });
    beforeDispatch(); // Same original source is valid immediately before run().
    const requestWithInstructions = { ...request('req-source-stale'),
      context: [{ type: 'text' as const, label: 'Authorized skill instructions', content: 'Original approved procedure' }] };
    const outcome = collect(service.run(requestWithInstructions, { beforeDispatch } as any))
      .then(events => ({ events, error: undefined as unknown }), error => ({ events: [], error }));
    try {
      await helloReceived;
      expect(target!.sent.filter((msg: any) => msg.type === 'hello'), 'STAGE: exact original hello reached the peer').toHaveLength(1);
      expect(target!.sent.filter((msg: any) => msg.type === 'run'), 'STAGE: run is actually waiting on this handshake').toHaveLength(0);
      const checksBeforeRelease = checks.length;
      sourceCurrent = false;
      releaseHello();
      const settled = await outcome;
      expect({ rejected: settled.error instanceof Error && settled.error.message === 'original inline source is stale',
        runFrames: target!.sent.filter((msg: any) => msg.type === 'run').length,
        finalGuardObserved: checks.slice(checksBeforeRelease).some(check => check.afterHello && !check.current) },
      'TRANSPORT_FEATURE: recheck the retained original host fence AFTER handshake and reject BEFORE writing any stale context')
        .toEqual({ rejected: true, runFrames: 0, finalGuardObserved: true });
    } finally { releaseHello?.(); await outcome; await service.shutdown(); }
  });

  it('rejects protocol version mismatch before running a task', async () => {
    const service = createRuntimeWorkerService({
      handshakeTimeoutMs: 500,
      spawnWorker: () => makeChild((msg, child) => {
        if (msg.type === 'hello') write(child, { type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION + 1, capabilities: [] });
      }),
    });

    await expect(collect(service.run(request('req-version')))).rejects.toThrow(/protocol version/i);
    expect(children[0].sent.filter((m: any) => m.type === 'run')).toHaveLength(0);
    await service.shutdown().catch(() => {});
  });

  it('sends cancel for the in-flight request and yields cancellation', async () => {
    let sawCancel = false;
    const service = createRuntimeWorkerService({
      handshakeTimeoutMs: 500,
      spawnWorker: () => makeChild((msg, child) => {
        if (msg.type === 'hello') write(child, { type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, capabilities: ['run', 'cancel'] });
        if (msg.type === 'run') write(child, { type: 'event', request_id: msg.request_id, runtime_session_id: msg.runtime_session_id, status: 'running', text: 'running' });
        if (msg.type === 'cancel') {
          sawCancel = true;
          write(child, { type: 'error', request_id: msg.request_id, runtime_session_id: 'mruntime-req-cancel', status: 'cancelled', error: 'cancelled' });
        }
      }),
    });
    const controller = new AbortController();
    const events: RuntimeEventEnvelope[] = [];
    const consume = (async () => {
      for await (const ev of service.run(request('req-cancel'), { signal: controller.signal })) {
        events.push(ev);
        if (ev.status === 'running') controller.abort();
      }
    })();

    await consume;
    expect(sawCancel).toBe(true);
    expect(events.at(-1)).toEqual(expect.objectContaining({ type: 'error', request_id: 'req-cancel', status: 'cancelled' }));
    await service.shutdown();
  });

  it('restarts the worker after a crash', async () => {
    let spawnCount = 0;
    const service = createRuntimeWorkerService({
      handshakeTimeoutMs: 500,
      spawnWorker: () => {
        spawnCount += 1;
        return makeChild((msg, child) => {
          if (msg.type === 'hello') write(child, { type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, capabilities: ['run'] });
          if (msg.type === 'run' && spawnCount === 1) child.exitNow(1);
          if (msg.type === 'run' && spawnCount === 2) write(child, { type: 'result', request_id: msg.request_id, runtime_session_id: msg.runtime_session_id, status: 'completed', text: 'after restart' });
        });
      },
    });

    await expect(collect(service.run(request('req-crash')))).rejects.toThrow(/exited/);
    const events = await collect(service.run(request('req-after-crash')));

    expect(spawnCount).toBe(2);
    expect(events.at(-1)?.text).toBe('after restart');
    await service.shutdown();
  });

  it('fails pending work and restarts after repeated malformed JSONL protocol output', async () => {
    let spawnCount = 0;
    const service = createRuntimeWorkerService({
      handshakeTimeoutMs: 500,
      spawnWorker: () => {
        spawnCount += 1;
        return makeChild((msg, child) => {
          if (msg.type === 'hello') write(child, { type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, capabilities: ['run'] });
          if (msg.type === 'run' && spawnCount === 1) {
            child.stdout.write('{not-json\n');
            child.stdout.write('also-not-json\n');
            child.stdout.write('still-not-json\n');
          }
          if (msg.type === 'run' && spawnCount === 2) {
            write(child, { type: 'result', request_id: msg.request_id, runtime_session_id: msg.runtime_session_id, status: 'completed', text: 'after protocol restart' });
          }
        });
      },
    });

    await expect(collect(service.run(request('req-bad-json')))).rejects.toThrow(/invalid JSON protocol output/i);
    expect(children[0].killed).toBe(true);

    const events = await collect(service.run(request('req-after-bad-json')));
    expect(spawnCount).toBe(2);
    expect(events.at(-1)?.text).toBe('after protocol restart');
    await service.shutdown();
  });

  it('does not dispatch a run request when the signal is already aborted', async () => {
    const service = createRuntimeWorkerService({
      handshakeTimeoutMs: 500,
      spawnWorker: () => makeChild((msg, child) => {
        if (msg.type === 'hello') write(child, { type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, capabilities: ['run', 'cancel'] });
        if (msg.type === 'run') write(child, { type: 'result', request_id: msg.request_id, runtime_session_id: msg.runtime_session_id, status: 'completed', text: 'should not run' });
      }),
    });
    const controller = new AbortController();
    controller.abort();

    const events = await collect(service.run(request('req-pre-abort'), { signal: controller.signal }));

    expect(events).toEqual([expect.objectContaining({ type: 'error', request_id: 'req-pre-abort', status: 'cancelled' })]);
    expect(children[0].sent.filter((m: any) => m.type === 'run')).toHaveLength(0);
    await service.shutdown();
  });

});

it('validates host call/cancel identity and executes duplicate calls only once', async () => {
  const req = request('req-host-matrix');
  let count = 0;
  let signal: AbortSignal | undefined;
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  let child!: FakeChild;
  const frame = { type: 'host_tool_call', request_id: req.request_id, runtime_session_id: req.runtime_session_id,
    call_id: 'call-matrix', name: 'publish_outputs', input: {} };
  const service = createRuntimeWorkerService({
    spawnWorker: () => (child = makeChild((msg, target) => {
      if (msg.type === 'hello') write(target, { type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, capabilities: ['run', 'host-call-cancel-v1'] });
      if (msg.type === 'run') {
        write(target, { ...frame, runtime_session_id: 'foreign' });
        write(target, frame); write(target, frame);
      }
    })),
    hostToolHandler: async (_call, ctx) => { count++; signal = ctx.signal; entered(); await gate; return { content: 'ok' }; },
  });
  const consume = collect(service.run(req));
  try {
    await started;
    for (const override of [{ request_id: 'foreign' }, { runtime_session_id: 'foreign' }, { call_id: 'foreign' }]) {
      write(child, { ...frame, type: 'host_tool_cancel', reason: 'user_cancel', ...override });
    }
    expect(signal!.aborted).toBe(false);
    write(child, { ...frame, type: 'host_tool_cancel', reason: 'user_cancel' });
    expect(signal!.aborted).toBe(true);
    release();
    // Wait for the authoritative response, then replay the already-completed call.
    await new Promise<void>(resolve => {
      const receive = (chunk: Buffer) => {
        if (!String(chunk).includes('host_tool_result')) return;
        child.stdin.off('data', receive); resolve();
      };
      child.stdin.on('data', receive);
    });
    write(child, frame);
    write(child, { type: 'result', request_id: req.request_id, runtime_session_id: req.runtime_session_id, status: 'completed' });
    await consume;
    expect(count).toBe(1);
  } finally { release(); await service.shutdown(); await consume.catch(() => undefined); }
});

it('preserves host-owned unknown execution evidence in the actual JSONL response', async () => {
  const req = request('req-b3a-wire');
  const execution = { outcome: 'unknown', reasonCode: 'connector_dispatch_unconfirmed' };
  const persistedOutput = { path: '/host/session/result.txt', size: 99, ref: 'result', sourceVersion: 'a'.repeat(64), sourceStatus: 'unknown' };
  let response: any;
  const service = createRuntimeWorkerService({
    spawnWorker: () => makeChild((msg, child) => {
      if (msg.type === 'hello') write(child, { type: 'hello', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, capabilities: ['run'] });
      if (msg.type === 'run') write(child, { type: 'host_tool_call', request_id: req.request_id, runtime_session_id: req.runtime_session_id,
        call_id: 'b3a-call', name: 'desktop_connector_call_tool', input: {} });
      if (msg.type === 'host_tool_result') {
        response = msg;
        write(child, { type: 'error', request_id: req.request_id, runtime_session_id: req.runtime_session_id, status: 'failed' });
      }
    }),
    hostToolHandler: async () => ({ content: 'unconfirmed', isError: true, execution, persistedOutput } as any),
  });
  try { await collect(service.run(req)); expect(response).toMatchObject({ execution, is_error: true, persistedOutput }); }
  finally { await service.shutdown(); }
});
