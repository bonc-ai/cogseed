import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import * as paths from '../../../../../src/main/paths';
import { readJsonl } from '../../../../../src/main/storage';
import { promptPrefixDigest } from '../../../../../src/main/util/prompt-prefix';
import { appendRuntimeRoundMetric, type RuntimeRoundMetric } from '../../../../../src/main/features/cogseed_runtime/kernel/metrics-store';
import { DEFAULT_RUNTIME_TOOL_POLICY } from '../../../../../src/main/features/cogseed_runtime/kernel/config';
import { promptScopeHash } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint';
import { createRuntimeSessionRunner } from '../../../../../src/main/features/cogseed_runtime/kernel/session-runner';
import { appendNativeSessionRecord, createNativeRuntimeSession, readNativeRuntimeSession, type NativeRuntimeTurnRecord } from '../../../../../src/main/features/cogseed_runtime/kernel/session-store';
import type { RuntimeModelAdapter, RuntimeModelEvent, RuntimeModelRequest } from '../../../../../src/main/features/cogseed_runtime/kernel/model-adapter';
import type { RuntimeToolResult } from '../../../../../src/main/features/cogseed_runtime/kernel/tools/file-tools';
import type { RuntimeKernelEvent, RuntimeKernelRequest } from '../../../../../src/main/features/cogseed_runtime/kernel/types';

const UID = 'runtime-loop-user';
const SESSION = 'mruntime-loop';

function request(overrides: Partial<RuntimeKernelRequest> = {}): RuntimeKernelRequest {
  return {
    userId: UID,
    requestId: 'req-loop',
    runtimeSessionId: SESSION,
    task: 'Use explicit inputs only.',
    context: [],
    attachments: [],
    readOnlyRoots: [],
    writableRoots: [],
    toolPolicy: DEFAULT_RUNTIME_TOOL_POLICY,
    ...overrides,
  };
}

async function collect(iterable: AsyncIterable<RuntimeKernelEvent>): Promise<RuntimeKernelEvent[]> {
  const out: RuntimeKernelEvent[] = [];
  for await (const event of iterable) out.push(event);
  return out;
}

function adapterFromRuns(runs: RuntimeModelEvent[][]): RuntimeModelAdapter & { seen: RuntimeModelRequest[] } {
  const seen: RuntimeModelRequest[] = [];
  return {
    seen,
    async *stream(input: RuntimeModelRequest) {
      seen.push(input);
      const next = runs.shift() ?? [{ type: 'done' }];
      for (const event of next) yield event;
    },
  };
}

afterEach(() => {
  fs.rmSync(paths.userRoot(UID), { recursive: true, force: true });
});

describe('CogSeed Runtime native execution loop', () => {
  it('delivers shell output before a tool result is available and stops accepting chunks when the call ends', async () => {
    const model = adapterFromRuns([
      [{ type: 'tool_call', call: { id: 'shell-one', name: 'bash', arguments: { command: 'printf ready' } } }, { type: 'done' }],
      [{ type: 'delta', text: 'Done.' }, { type: 'done' }],
    ]);
    let output: ((stream: 'stdout' | 'stderr', text: string) => void) | undefined;
    let finished = false;
    const runner = createRuntimeSessionRunner({ modelAdapter: model, maxToolRounds: 2, toolRunner: {
      catalog: [], async run(_name, _args, options) {
        output = options?.onOutput;
        output?.('stdout', 'first\n');
        await new Promise(resolve => setTimeout(resolve, 35));
        output?.('stderr', 'second\n');
        finished = true;
        return { content: 'tool result' };
      },
    } });
    const received: string[] = [];
    for await (const event of runner.run(request())) {
      if (event.type === 'tool_output') {
        expect(event.metadata?.id).toBe('shell-one');
        if (!received.length) expect(finished).toBe(false);
        received.push(`${event.metadata?.stream}:${event.text}`);
      }
      if (event.type === 'tool_result') output?.('stdout', 'late');
    }
    expect(received).toEqual(['stdout:first\n', 'stderr:second\n']);
  });

  it('reports Shell preview truncation once when a tool produces more chunks than the preview can retain', async () => {
    const model = adapterFromRuns([
      [{ type: 'tool_call', call: { id: 'shell-many', name: 'bash', arguments: { command: 'printf ready' } } }, { type: 'done' }],
      [{ type: 'delta', text: 'Done.' }, { type: 'done' }],
    ]);
    const runner = createRuntimeSessionRunner({ modelAdapter: model, maxToolRounds: 2, toolRunner: {
      catalog: [], async run(_name, _args, options) {
        for (let i = 0; i < 60; i++) options?.onOutput?.('stdout', 'line\n');
        return { content: 'tool result' };
      },
    } });
    const frames = (await collect(runner.run(request()))).filter(event => event.type === 'tool_output');
    expect(frames).toHaveLength(49);
    expect(frames.filter(frame => frame.metadata?.truncated)).toMatchObject([{ text: '', metadata: { id: 'shell-many' } }]);
  });

  it('folds a terminal steer into a new round and reports consumption', async () => {
    const model = adapterFromRuns([
      [{ type: 'delta', text: 'First answer.' }, { type: 'done' }],
      [{ type: 'delta', text: 'Second answer after steering.' }, { type: 'done' }],
    ]);
    let drains = 0;
    const runner = createRuntimeSessionRunner({ modelAdapter: model, maxToolRounds: 4,
      toolRunner: { catalog: [], async run() { return { content: '' }; } } });
    const events = await collect(runner.run(request(), {
      drainSteer: () => {
        drains += 1;
        // Round 0's opening drain is empty; the terminal drain receives the
        // steer that arrived while the first final answer was being produced.
        return drains === 2 ? [{ id: 'steer_1', content: 'Also verify the source.' }] : [];
      },
    }));
    expect(events.filter(event => event.type === 'steer_consumed')).toEqual([{
      type: 'steer_consumed', requestId: 'req-loop', runtimeSessionId: SESSION,
      metadata: { steer_id: 'steer_1' },
    }]);
    expect(events.at(-1)).toMatchObject({ type: 'result', text: 'Second answer after steering.' });
    const session = await readNativeRuntimeSession(UID, SESSION);
    expect(session.records.some(record => record.type === 'turn' && record.role === 'user'
      && record.content === 'Also verify the source.')).toBe(true);
    expect(model.seen).toHaveLength(2);
  });

  it('executes tool calls the model wrote as text instead of showing the markup as its answer', async () => {
    const model = adapterFromRuns([
      [{ type: 'delta', text: '<tool_calls>\n<tool_call name="read_file">\n<parameter name="path">/w/minutes.md</parameter>\n</tool_call>\n</tool_calls>' }, { type: 'done' }],
      [{ type: 'delta', text: 'Archived.' }, { type: 'done' }],
    ]);
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const runner = createRuntimeSessionRunner({ modelAdapter: model, maxToolRounds: 4,
      toolRunner: { catalog: [{ name: 'read_file', summary: '', kind: 'file', parameters: { type: 'object', properties: {} } }] as any,
        async run(name, args) { calls.push({ name, args }); return { content: 'MINUTES' }; } } });
    const events = await collect(runner.run(request()));
    expect(calls).toEqual([{ name: 'read_file', args: { path: '/w/minutes.md' } }]);
    expect(events.at(-1)).toMatchObject({ type: 'result', text: 'Archived.' });
  });

  it('keeps reads and writes authoritative instead of replacing them with model memory', async () => {
    const write = { id: 'w', name: 'write_file', arguments: { path: '/w/m.md', content: '# minutes' } };
    const model = adapterFromRuns([
      [{ type: 'tool_call', call: write }, { type: 'done' }],
      [{ type: 'tool_call', call: { id: 'r', name: 'read_file', arguments: { path: '/w/m.md' } } },
        { type: 'tool_call', call: { ...write, id: 'w2' } },
        { type: 'tool_call', call: { id: 'r2', name: 'read_file', arguments: { path: '/w/m.md', charStart: 0, charEnd: 5 } } }, { type: 'done' }],
      [{ type: 'delta', text: 'Done.' }, { type: 'done' }],
    ]);
    const calls: string[] = [];
    const runner = createRuntimeSessionRunner({ modelAdapter: model, maxToolRounds: 4,
      toolRunner: { catalog: [], async run(name, args) { calls.push(`${name}:${JSON.stringify(args)}`); return { content: 'ok' }; } } });
    const events = await collect(runner.run(request()));
    expect(events.at(-1)).toMatchObject({ type: 'result', text: 'Done.' });
    expect(calls).toEqual([
      `write_file:${JSON.stringify(write.arguments)}`,
      'read_file:{"path":"/w/m.md"}',
      `write_file:${JSON.stringify(write.arguments)}`,
      'read_file:{"path":"/w/m.md","charStart":0,"charEnd":5}',
    ]);
    expect(model.seen[2].message).not.toContain('its content is exactly what you wrote');
  });

  it('retries once after an empty model response and recovers', async () => {
    const model = adapterFromRuns([[{ type: 'done' }], [{ type: 'delta', text: 'Here are the minutes.' }, { type: 'done' }]]);
    const runner = createRuntimeSessionRunner({ modelAdapter: model, toolRunner: { catalog: [], async run() { return { content: '' }; } }, maxToolRounds: 4 });
    const events = await collect(runner.run(request()));
    expect(events.at(-1)).toMatchObject({ type: 'result', text: 'Here are the minutes.' });
    expect(model.seen[1].message).toContain('Your previous response was empty');
  });

  it('fails visibly instead of completing with no reply when the model stays empty', async () => {
    const model = adapterFromRuns([[{ type: 'done' }], [{ type: 'done' }]]);
    const runner = createRuntimeSessionRunner({ modelAdapter: model, toolRunner: { catalog: [], async run() { return { content: '' }; } }, maxToolRounds: 4 });
    const events = await collect(runner.run(request()));
    expect(events.at(-1)).toMatchObject({ type: 'error', metadata: { code: 'empty_model_response' } });
    expect(events.some((event) => event.type === 'result')).toBe(false);
  });

  it('retains the transcript across later file lookups so the model can finish without fetching it again', async () => {
    const calls: string[] = [];
    let round = 0;
    const model: RuntimeModelAdapter = {
      async *stream(input) {
        round += 1;
        if (round === 1 || !input.message.includes('TRANSCRIPT: confirmed decision')) {
          yield { type: 'tool_call', call: { id: `transcript-${round}`, name: 'call_connector_tool', arguments: { record_file_id: 'meeting-1' } } };
        } else if (!input.message.includes('FILES: minutes.md')) {
          yield { type: 'tool_call', call: { id: 'files', name: 'search_files', arguments: {} } };
        } else {
          yield { type: 'delta', text: 'Minutes from confirmed decision.' };
        }
        yield { type: 'done' };
      },
    };
    const runner = createRuntimeSessionRunner({
      modelAdapter: model,
      toolRunner: { catalog: [], async run(name) {
        calls.push(name);
        return { content: name === 'call_connector_tool' ? 'TRANSCRIPT: confirmed decision' : 'FILES: minutes.md' };
      } },
      maxToolRounds: 4,
    });
    const events = await collect(runner.run(request()));
    expect(events.at(-1)).toMatchObject({ type: 'result', text: 'Minutes from confirmed decision.' });
    expect(calls).toEqual(['call_connector_tool', 'search_files']);
  });

  it('runs fake model → fake tool → fake model final and records session history', async () => {
    const model = adapterFromRuns([
      [
        { type: 'delta', text: 'Checking. ' },
        { type: 'tool_call', call: { id: 'call-1', name: 'lookup', arguments: { q: 'alpha' } } },
        { type: 'done' },
      ],
      [
        { type: 'delta', text: 'Answer after tool.' },
        { type: 'done' },
      ],
    ]);
    const toolCalls: Array<{ name: string; input: Record<string, unknown> }> = [];
    const runner = createRuntimeSessionRunner({
      modelAdapter: model,
      toolRunner: {
        catalog: [{
          name: 'read_file',
          summary: 'Read a visible file.',
          kind: 'file',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
            additionalProperties: false,
          },
        }],
        async run(name, input): Promise<RuntimeToolResult> {
          toolCalls.push({ name, input });
          return { content: 'TOOL: alpha=42' };
        },
      },
      maxToolRounds: 4,
    });

    const events = await collect(runner.run(request()));

    expect(events.map((event) => event.type)).toEqual([
      'started',
      'model_delta',
      'tool_call',
      'tool_result',
      'model_delta',
      'result',
    ]);
    expect(toolCalls).toEqual([{ name: 'lookup', input: { q: 'alpha' } }]);
    expect(events.find((event) => event.type === 'result')?.text).toBe('Answer after tool.');
    expect(model.seen[0].tools).toEqual([{
      name: 'read_file',
      description: 'Read a visible file.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
        additionalProperties: false,
      },
    }]);
    expect(model.seen[1].message).toContain('TOOL: alpha=42');
    expect(model.seen[1].message.startsWith(model.seen[0].message)).toBe(true);
    expect(model.seen[1].systemPrompt).toBe(model.seen[0].systemPrompt);
    expect(model.seen[1].tools).toEqual(model.seen[0].tools);
    // The model sees the call it made, not only the result.
    expect(model.seen[1].message).toContain('<runtime-tool-call id="call-1" name="lookup">{"q":"alpha"}</runtime-tool-call>');

    const sessionText = fs.readFileSync(paths.cogseedRuntimeSessionFile(UID, SESSION), 'utf8');
    expect(sessionText).toContain('Use explicit inputs only.');
    expect(sessionText).toContain('TOOL: alpha=42');
    expect(sessionText).toContain('Answer after tool.');
  });

  it('feeds a failed tool result back to the model instead of killing the turn', async () => {
    const model = adapterFromRuns([
      [
        { type: 'tool_call', call: { id: 'call-1', name: 'bad_tool', arguments: {} } },
        { type: 'done' },
      ],
      [
        { type: 'delta', text: 'Recovered from the tool error.' },
        { type: 'done' },
      ],
    ]);
    const runner = createRuntimeSessionRunner({
      modelAdapter: model,
      toolRunner: {
        catalog: [],
        async run(): Promise<RuntimeToolResult> {
          return { content: '[E_TOOL_FAILED] boom', isError: true };
        },
      },
      maxToolRounds: 4,
    });

    const events = await collect(runner.run(request()));

    // Observability is preserved: the failed tool result is still emitted.
    expect(events).toContainEqual({
      type: 'tool_result',
      requestId: 'req-loop',
      runtimeSessionId: SESSION,
      text: '[E_TOOL_FAILED] boom',
      metadata: { id: 'call-1', name: 'bad_tool', isError: true },
    });
    // The error is recoverable input, not a turn-fatal event.
    expect(events.find((event) => event.type === 'error')).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: 'result', text: 'Recovered from the tool error.' });
    expect(model.seen[1].message).toContain('[E_TOOL_FAILED] boom');
  });

  it('still bounds a turn whose every tool round fails', async () => {
    let round = 0;
    const model: RuntimeModelAdapter = {
      async *stream() {
        round += 1;
        yield { type: 'tool_call', call: { id: `call-${round}`, name: 'always_fails', arguments: {} } };
        yield { type: 'done' };
      },
    };
    const runner = createRuntimeSessionRunner({
      modelAdapter: model,
      toolRunner: {
        catalog: [],
        async run(): Promise<RuntimeToolResult> {
          return { content: '[E_TOOL_FAILED] boom', isError: true };
        },
      },
      maxToolRounds: 2,
    });

    const events = await collect(runner.run(request()));

    expect(events.filter((event) => event.type === 'tool_result')).toHaveLength(2);
    expect(events.at(-1)).toEqual({
      type: 'error',
      requestId: 'req-loop',
      runtimeSessionId: SESSION,
      error: 'runtime exceeded max tool rounds',
      metadata: { code: 'max_tool_rounds', maxToolRounds: 2 },
    });
  });

  it('stops with max-rounds error instead of looping forever', async () => {
    const model = adapterFromRuns([
      [{ type: 'tool_call', call: { id: 'call-1', name: 'again', arguments: {} } }, { type: 'done' }],
      [{ type: 'tool_call', call: { id: 'call-2', name: 'again', arguments: {} } }, { type: 'done' }],
    ]);
    const runner = createRuntimeSessionRunner({
      modelAdapter: model,
      toolRunner: { catalog: [], async run() { return { content: 'again' }; } },
      maxToolRounds: 1,
    });

    const events = await collect(runner.run(request()));

    expect(events.at(-1)).toEqual({
      type: 'error',
      requestId: 'req-loop',
      runtimeSessionId: SESSION,
      error: 'runtime exceeded max tool rounds',
      metadata: { code: 'max_tool_rounds', maxToolRounds: 1 },
    });
  });

  it('emits cancelled when aborted before execution without replaying the task', async () => {
    const controller = new AbortController();
    controller.abort();
    const model = adapterFromRuns([[{ type: 'delta', text: 'should not run' }, { type: 'done' }]]);
    const runner = createRuntimeSessionRunner({
      modelAdapter: model,
      toolRunner: { catalog: [], async run() { return { content: 'unused' }; } },
    });

    const events = await collect(runner.run(request(), { signal: controller.signal }));

    expect(events).toEqual([{
      type: 'cancelled',
      requestId: 'req-loop',
      runtimeSessionId: SESSION,
      metadata: { code: 'aborted' },
    }]);
    expect(model.seen).toHaveLength(0);
  });

  it('runs independent read-only calls in one bounded pool', async () => {
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const model = adapterFromRuns([
      [
        { type: 'tool_call', call: { id: 'read-a', name: 'read_file', arguments: { path: '/w/a.md' } } },
        { type: 'tool_call', call: { id: 'read-b', name: 'read_file', arguments: { path: '/w/b.md' } } },
        { type: 'tool_call', call: { id: 'search-c', name: 'search_files', arguments: {} } },
        { type: 'done' },
      ],
      [{ type: 'delta', text: 'done' }, { type: 'done' }],
    ]);
    const runner = createRuntimeSessionRunner({
      modelAdapter: model,
      maxToolRounds: 4,
      maxParallelToolCalls: 3,
      toolTimeoutMs: 5_000,
      toolRunner: {
        catalog: [],
        async run(name, input) {
          started.push(`${name}:${String(input.path ?? '')}`);
          await gate;
          return { content: 'ok' };
        },
      },
    });

    const pending = collect(runner.run(request()));
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Serial execution would show one started call here and finish the rest
    // only after `release`; a bounded pool has all three in flight.
    expect(started).toHaveLength(3);
    release();
    const events = await pending;
    expect(events.filter((event) => event.type === 'tool_result').map((event) => event.metadata?.id))
      .toEqual(['read-a', 'read-b', 'search-c']);
  });

  it('keeps model order for results even when parallel reads finish out of order', async () => {
    const model = adapterFromRuns([
      [
        { type: 'tool_call', call: { id: 'slow', name: 'read_file', arguments: { path: '/w/slow.md' } } },
        { type: 'tool_call', call: { id: 'fast', name: 'stat_file', arguments: { path: '/w/fast.md' } } },
        { type: 'done' },
      ],
      [{ type: 'delta', text: 'done' }, { type: 'done' }],
    ]);
    const runner = createRuntimeSessionRunner({
      modelAdapter: model,
      maxToolRounds: 4,
      maxParallelToolCalls: 2,
      toolTimeoutMs: 5_000,
      toolRunner: {
        catalog: [],
        async run(name) {
          if (name === 'read_file') await new Promise((resolve) => setTimeout(resolve, 40));
          return { content: `${name}-ok` };
        },
      },
    });

    const events = await collect(runner.run(request()));

    expect(events.filter((event) => event.type === 'tool_result').map((event) => event.metadata?.id))
      .toEqual(['slow', 'fast']);
    expect(model.seen[1].message.indexOf('read_file-ok')).toBeLessThan(model.seen[1].message.indexOf('stat_file-ok'));
  });

  it('treats a mutating call as a barrier between read pools', async () => {
    const log: string[] = [];
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const model = adapterFromRuns([
      [
        { type: 'tool_call', call: { id: 'read-1', name: 'read_file', arguments: { path: '/w/before.md' } } },
        { type: 'tool_call', call: { id: 'write-1', name: 'write_file', arguments: { path: '/w/before.md', content: 'x' } } },
        { type: 'tool_call', call: { id: 'read-2', name: 'read_file', arguments: { path: '/w/after.md' } } },
        { type: 'done' },
      ],
      [{ type: 'delta', text: 'done' }, { type: 'done' }],
    ]);
    const runner = createRuntimeSessionRunner({
      modelAdapter: model,
      maxToolRounds: 4,
      maxParallelToolCalls: 4,
      toolTimeoutMs: 5_000,
      toolRunner: {
        catalog: [],
        async run(name) {
          log.push(`start:${name}`);
          if (name === 'write_file') await writeGate;
          log.push(`end:${name}`);
          return { content: 'ok' };
        },
      },
    });

    const pending = collect(runner.run(request()));
    await new Promise((resolve) => setTimeout(resolve, 40));
    // The read after the write has not started while the write is still open.
    expect(log).toEqual(['start:read_file', 'end:read_file', 'start:write_file']);
    releaseWrite();
    await pending;
    expect(log).toEqual([
      'start:read_file', 'end:read_file',
      'start:write_file', 'end:write_file',
      'start:read_file', 'end:read_file',
    ]);
  });

  it('returns a timeout error to the model instead of letting one tool own the turn', async () => {
    const model = adapterFromRuns([
      [{ type: 'tool_call', call: { id: 'hang', name: 'read_file', arguments: { path: '/w/hang.md' } } }, { type: 'done' }],
      [{ type: 'delta', text: 'Recovered without the hung read.' }, { type: 'done' }],
    ]);
    const runner = createRuntimeSessionRunner({
      modelAdapter: model,
      maxToolRounds: 4,
      toolTimeoutMs: 25,
      toolRunner: { catalog: [], async run() { return new Promise<RuntimeToolResult>(() => {}); } },
    });

    const events = await collect(runner.run(request()));

    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_result',
      text: expect.stringContaining('E_RUNTIME_TOOL_TIMEOUT'),
      metadata: { id: 'hang', name: 'read_file', isError: true },
    }));
    expect(events.at(-1)).toMatchObject({ type: 'result', text: 'Recovered without the hung read.' });
    expect(model.seen[1].message).toContain('E_RUNTIME_TOOL_TIMEOUT');
  });

  it('prunes tool bodies under pressure without rewriting first snapshots or splitting call pairs', async () => {
    const body = 'x'.repeat(900);
    const calls = Array.from({ length: 4 }, (_, index) => ({
      id: `c${index}`,
      name: 'read_file',
      arguments: { path: `/w/${index}.md` },
    }));
    const model = adapterFromRuns([
      [...calls.map((call) => ({ type: 'tool_call' as const, call })), { type: 'done' }],
      [{ type: 'tool_call', call: { id: 'c4', name: 'read_file', arguments: { path: '/w/4.md' } } }, { type: 'done' }],
      [{ type: 'delta', text: 'done' }, { type: 'done' }],
    ]);
    const runner = createRuntimeSessionRunner({
      modelAdapter: model,
      maxToolRounds: 5,
      maxParallelToolCalls: 4,
      toolTimeoutMs: 5_000,
      toolHistoryBudget: { maxChars: 2_000, headChars: 100, tailChars: 50, keepRecent: 1 },
      toolRunner: { catalog: [], async run() { return { content: body }; } },
    });

    const events = await collect(runner.run(request()));

    const markers = (text: string) => text.match(/\[tool result middle omitted: \d+ chars\]/g) ?? [];
    const roundTwo = model.seen[1].message;
    const roundThree = model.seen[2].message;
    expect(markers(roundTwo)).toHaveLength(3);
    // Only the newest result still carries its full body.
    expect(roundTwo.split(body)).toHaveLength(2);
    // Already excerpted call/result pairs retain their exact canonical bytes.
    for (const call of calls.slice(0, 3)) {
      const block = model.seen[1].messages!.find(item => item.content.startsWith(`<runtime-tool-call id="${call.id}"`));
      expect(block?.content).toContain(`<runtime-tool-result id="${call.id}" name="read_file" status="ok">`);
      expect(model.seen[2].messages).toContainEqual(block);
    }
    expect(markers(roundThree)).toHaveLength(4);
    expect(roundThree.split(body)).toHaveLength(2);
    expect(model.seen.map(input => input.promptProjection?.checkpointEpoch)).toEqual([0, 1, 2]);
    const rows = (await readNativeRuntimeSession(UID, SESSION)).records
      .filter((row): row is NativeRuntimeTurnRecord => row.type === 'turn');
    expect(rows.flatMap(row => row.projection_control?.reason ?? [])).toEqual(['prune', 'prune']);
    const tools = rows.filter(row => row.tool);
    expect(tools).toHaveLength(5);
    for (const row of tools) {
      expect(row.tool!.result.content).toBe(body);
      expect(row.prompt_block?.message.content).toContain(body);
    }
    expect(events.at(-1)).toMatchObject({ type: 'result', text: 'done' });
  });

  it('records one bounded metric line per model round', async () => {
    const uid = 'runtime-loop-metrics';
    const model = adapterFromRuns([
      [
        { type: 'tool_call', call: { id: 'm1', name: 'read_file', arguments: { path: '/w/a.md' } } },
        { type: 'usage', usage: { inputTokens: 120, outputTokens: 8, totalTokens: 128, cacheReadTokens: 80, cacheWriteTokens: 0 } },
        { type: 'done' },
      ],
      [{ type: 'delta', text: 'done' }, { type: 'done' }],
    ]);
    const runner = createRuntimeSessionRunner({
      modelAdapter: model,
      maxToolRounds: 4,
      toolRunner: { catalog: [], async run() { return { content: 'ok' }; } },
    });

    await collect(runner.run({ ...request(), userId: uid, runtimeSessionId: 'mruntime-metrics', traceId: 'cogseed-task-trace' }));

    const file = path.join(paths.cogseedRuntimeRoot(uid), 'metrics.jsonl');
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const rounds = rows.filter((row) => row.kind === 'round');
    const tools = rows.filter((row) => row.kind === 'tool');
    expect(rounds).toHaveLength(2);
    expect(rounds[0]).toMatchObject({ round: 0, tool_calls: 1, input_tokens: 120, output_tokens: 8, cache_read_tokens: 80, cache_write_tokens: 0, usage_schema_version: 2 });
    expect(rounds[1]).not.toHaveProperty('cache_read_tokens');
    expect(rounds[1]).not.toHaveProperty('cache_write_tokens');
    expect(rounds[1]).toMatchObject({ round: 1, tool_calls: 0 });
    expect(rounds[0].prompt_chars).toBeGreaterThan(0);
    expect(rounds[0]).toMatchObject({ trace_id: 'cogseed-task-trace' });
    expect(tools[0]).toMatchObject({ trace_id: 'cogseed-task-trace' });
    expect(rounds[0]).not.toHaveProperty('message');
    // One tool span per executed call: name, duration, outcome.
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ round: 0, name: 'read_file', is_error: false });
    expect(typeof tools[0].tool_ms).toBe('number');
    fs.rmSync(paths.userRoot(uid), { recursive: true, force: true });
  });

  it('captures each attempt diagnostic from the actual request before stream-time catalog drift', async () => {
    const catalog = [{ name: 'read_file' as const, summary: 'PRIVATE_TOOL_DESCRIPTION', kind: 'file' as const,
      parameters: { type: 'object', properties: { path: { type: 'string', description: 'PRIVATE_SCHEMA_TEXT' } } } }];
    const seen: RuntimeModelRequest[] = [];
    const expectedDigests: string[] = [];
    const model: RuntimeModelAdapter = {
      stream(input) {
        seen.push(JSON.parse(JSON.stringify(input)));
        expectedDigests.push(promptPrefixDigest({ systemRules: input.systemPrompt!, toolCatalog: input.tools }));
        // This runs at stream() invocation, before its first async event. The
        // catalog (including shared nested schema) can change while in flight.
        catalog[0].summary += '-changed';
        catalog[0].parameters.properties.path.description += '-changed';
        const first = seen.length === 1;
        return (async function* (): AsyncGenerator<RuntimeModelEvent> {
          if (first) yield { type: 'error', code: 'provider_network', message: 'connection reset' };
          else yield { type: 'delta', text: 'Recovered.' };
          yield { type: 'done' };
        })();
      },
    };
    const runner = createRuntimeSessionRunner({ modelAdapter: model, maxToolRounds: 2, maxModelRetries: 1,
      toolRunner: { catalog, async run() { return { content: 'unused' }; } } });
    const events = await collect(runner.run(request({ task: 'PRIVATE_REQUEST_TEXT' })));
    expect(events.at(-1)).toMatchObject({ type: 'result', text: 'Recovered.' });
    expect(seen).toHaveLength(2);
    expect(seen[1].message).toBe(seen[0].message);
    expect(seen[1].systemPrompt).toBe(seen[0].systemPrompt);
    expect(expectedDigests[1]).not.toBe(expectedDigests[0]);
    const file = path.join(paths.cogseedRuntimeRoot(UID), 'metrics.jsonl');
    const rows = (await readJsonl<RuntimeRoundMetric>(file)).filter(row => row.kind === 'round');
    expect(rows.map(row => row.prompt_prefix_digest)).toEqual(expectedDigests);
    expect(rows.map(row => [row.attempt, row.prompt_prefix_digest_version, row.usage_schema_version]))
      .toEqual([[0, 2, 2], [1, 2, 2]]);
    const raw = fs.readFileSync(file, 'utf8');
    for (const text of ['PRIVATE_REQUEST_TEXT', 'PRIVATE_TOOL_DESCRIPTION', 'PRIVATE_SCHEMA_TEXT', seen[0].systemPrompt!]) {
      expect(raw).not.toContain(text);
    }
  });

  it('diagnoses the empty wrapup tools actually sent and keeps unversioned legacy metrics readable', async () => {
    const file = path.join(paths.cogseedRuntimeRoot(UID), 'metrics.jsonl');
    const legacy: RuntimeRoundMetric = { kind: 'round', request_id: 'legacy', runtime_session_id: SESSION,
      round: 0, prompt_chars: 10, tool_calls: 0, model_ms: 1, prompt_prefix_digest: 'legacy-digest', created_at: '2026-10-18T00:00:00Z' };
    await appendRuntimeRoundMetric(UID, legacy);
    const model = adapterFromRuns([
      [{ type: 'tool_call', call: { id: 'budget-read', name: 'read_file', arguments: { path: '/w/a.md' } } }, { type: 'done' }],
      [{ type: 'delta', text: 'Remaining work.' }, { type: 'done' }],
    ]);
    const runner = createRuntimeSessionRunner({ modelAdapter: model, maxToolRounds: 2,
      toolRunner: { catalog: [{ name: 'read_file', summary: 'Read a file.', kind: 'file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
        async run() { return { content: 'Authoritative result.' }; } } });
    const events = await collect(runner.run(request({ maxToolCalls: 1 })));
    const rows = (await readJsonl<RuntimeRoundMetric>(file)).filter(row => row.kind === 'round');
    expect(rows[0]).toEqual(legacy);
    expect(rows[0]).not.toHaveProperty('prompt_prefix_digest_version');
    expect(model.seen).toHaveLength(2);
    expect(model.seen[0].tools).toHaveLength(1);
    expect(model.seen[1].tools).toEqual([]);
    expect(model.seen[1].maxOutputTokens).toBe(1200);
    expect(model.seen[1].message).toContain('Authoritative result.');
    expect(events.at(-1)?.metadata).toMatchObject({ code: 'tool_call_limit', incomplete: true });
    expect(rows.slice(1).map(row => row.prompt_prefix_digest)).toEqual(model.seen.map(input =>
      promptPrefixDigest({ systemRules: input.systemPrompt!, toolCatalog: input.tools })));
    expect(rows.slice(1).map(row => [row.phase, row.prompt_prefix_digest_version]))
      .toEqual([['execution', 2], ['wrapup', 2]]);
    expect(rows[1].prompt_prefix_digest).not.toBe(rows[2].prompt_prefix_digest);
  });


  it('compacts legacy session tool bodies under explicit pressure while retaining receipts', async () => {
    const uid = 'runtime-loop-checkpoint';
    const sessionId = 'mruntime-checkpoint';
    const req = { ...request(), userId: uid, runtimeSessionId: sessionId, requestId: 'req-followup', readOnlyRoots: ['/w'], writableRoots: ['/w'] };
    const scope = promptScopeHash(req);
    await createNativeRuntimeSession(uid, sessionId, '2026-10-18T00:00:00');
    const oldBody = (tag: string) => `${tag}-HEAD ` + 'x'.repeat(5_000) + ` ${tag}-TAIL`;
    for (let index = 0; index < 10; index += 1) {
      await appendNativeSessionRecord(uid, sessionId, {
        type: 'turn', request_id: 'req-seed', role: 'tool',
        content: oldBody(`OLD-${index}`), prompt_scope_hash: scope, created_at: '2026-10-18T00:00:01',
        tool: { name: 'read_file', input: { path: `/w/old-${index}.md` }, result: { content: oldBody(`OLD-${index}`) } },
      });
    }
    await appendNativeSessionRecord(uid, sessionId, {
      type: 'turn', request_id: 'req-seed', role: 'tool',
      content: 'status: applied ... corrected_path: /w/corrected.md',
      prompt_scope_hash: scope, created_at: '2026-10-18T00:00:02',
      tool: {
        name: 'transcript_glossary_apply',
        input: { path: '/w/raw.md' },
        result: { content: 'status: applied ... corrected_path: /w/corrected.md', correction: { docId: 'doc', sourceHash: 'hash', state: 'applied' } },
      },
    });
    await appendNativeSessionRecord(uid, sessionId, {
      type: 'turn', request_id: 'req-seed', role: 'tool',
      content: 'wrote minutes', prompt_scope_hash: scope, created_at: '2026-10-18T00:00:03',
      tool: { name: 'write_file', input: { path: '/w/minutes.md', content: 'x' }, result: { content: 'ok' } },
    });
    for (let index = 0; index < 2; index += 1) {
      await appendNativeSessionRecord(uid, sessionId, {
        type: 'turn', request_id: 'req-seed', role: 'tool',
        content: `RECENT-${index}-FULL`, prompt_scope_hash: scope, created_at: '2026-10-18T00:00:04',
        tool: { name: 'read_file', input: { path: `/w/recent-${index}.md` }, result: { content: `RECENT-${index}-FULL` } },
      });
    }
    await appendNativeSessionRecord(uid, sessionId, {
      type: 'turn', request_id: 'req-seed', role: 'assistant', content: 'Correction applied; waiting for minutes confirmation.',
      prompt_scope_hash: scope, created_at: '2026-10-18T00:00:05',
    });

    const before = fs.readFileSync(paths.cogseedRuntimeSessionFile(uid, sessionId), 'utf8');
    const model = adapterFromRuns([[{ type: 'delta', text: 'done' }, { type: 'done' }]]);
    const runner = createRuntimeSessionRunner({
      modelAdapter: model,
      maxToolRounds: 2,
      // The seeded bodies fit the default 60K soft budget; compaction needs pressure.
      toolHistoryBudget: { maxChars: 20_000, headChars: 300, tailChars: 100, keepRecent: 2 },
      toolRunner: { catalog: [], async run() { return { content: 'unused' }; } },
    });
    const events = await collect(runner.run(req));

    const { message, messages } = model.seen[0];
    const factsBlock = messages!.find(item => item.content.startsWith('## Runtime checkpoint facts '));
    expect(factsBlock).toBeDefined();
    const facts = JSON.parse(factsBlock!.content.slice(factsBlock!.content.indexOf('\n') + 1));
    expect(facts).toEqual(expect.arrayContaining([
      expect.objectContaining({ tool: 'transcript_glossary_apply',
        correction: { docId: 'doc', sourceHash: 'hash', state: 'applied' },
        receipt: 'status: applied ... corrected_path: /w/corrected.md' }),
      expect.objectContaining({ tool: 'write_file', input: { path: '/w/minutes.md' }, receipt: 'ok', status: 'received' }),
    ]));
    expect(messages).toContainEqual({ role: 'assistant', content: 'Correction applied; waiting for minutes confirmation.' });
    expect(message).toContain('RECENT-0-FULL');
    expect(message).toContain('RECENT-1-FULL');
    // Both old and recent observations retain the complete call/result pair.
    expect(message).toContain('<runtime-tool-call id="legacy" name="read_file">{"path":"/w/recent-0.md"}</runtime-tool-call>');
    expect(message).toContain('<runtime-tool-call id="legacy" name="read_file">{"path":"/w/old-0.md"}</runtime-tool-call>');
    expect(message).toContain('OLD-0-HEAD');
    expect(message).toContain('OLD-0-TAIL');
    expect(message).not.toContain(oldBody('OLD-0'));
    expect(message.match(/\[tool result middle omitted: \d+ chars\]/g)).toHaveLength(10);
    expect(message.length).toBeLessThan(40_000);
    expect(fs.readFileSync(paths.cogseedRuntimeSessionFile(uid, sessionId), 'utf8').startsWith(before)).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'result', text: 'done' });
    fs.rmSync(paths.userRoot(uid), { recursive: true, force: true });
  });


  it('fails a model round that stops emitting events instead of hanging the turn', async () => {
    const neverEnding: RuntimeModelAdapter = {
      async *stream() { await new Promise<void>(() => {}); },
    };
    const runner = createRuntimeSessionRunner({
      modelAdapter: neverEnding,
      maxToolRounds: 2,
      streamIdleTimeoutMs: 25,
      maxModelRetries: 0,
      toolRunner: { catalog: [], async run() { return { content: 'unused' }; } },
    });

    const startedAt = Date.now();
    const events = await collect(runner.run(request()));

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      metadata: { code: 'model_stream_idle' },
    });
  });

  it('retries a model round that produced nothing before giving up', async () => {
    let calls = 0;
    const model: RuntimeModelAdapter = {
      async *stream() {
        calls += 1;
        if (calls === 1) {
          yield { type: 'usage', usage: { inputTokens: 100, cacheReadTokens: 80, cacheWriteTokens: 10 } };
          await new Promise<void>(() => {});
          return;
        }
        yield { type: 'delta', text: 'recovered' };
        yield { type: 'done' };
      },
    };
    const runner = createRuntimeSessionRunner({
      modelAdapter: model,
      maxToolRounds: 2,
      streamIdleTimeoutMs: 25,
      maxModelRetries: 1,
      toolRunner: { catalog: [], async run() { return { content: 'unused' }; } },
    });

    const events = await collect(runner.run(request()));

    expect(calls).toBe(2);
    expect(events.at(-1)).toMatchObject({ type: 'result', text: 'recovered' });
    expect(events.some((event) => event.type === 'error')).toBe(false);
    const rows = fs.readFileSync(path.join(paths.cogseedRuntimeRoot(UID), 'metrics.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    const metrics = rows.filter((row) => row.kind === 'round');
    expect(metrics).toHaveLength(2);
    expect(metrics[0]).toMatchObject({ usage_schema_version: 2, attempt: 0, input_tokens: 100, cache_read_tokens: 80, cache_write_tokens: 10 });
    expect(metrics[1]).toMatchObject({ usage_schema_version: 2, attempt: 1 });
    expect(metrics[1]).not.toHaveProperty('input_tokens');
    expect(metrics[1]).not.toHaveProperty('cache_read_tokens');
  });

  it('does not retry after partial output, so the user never sees duplicated text', async () => {
    const model: RuntimeModelAdapter = {
      async *stream() {
        yield { type: 'delta', text: 'partial' };
        await new Promise<void>(() => {});
      },
    };
    const runner = createRuntimeSessionRunner({
      modelAdapter: model,
      maxToolRounds: 2,
      streamIdleTimeoutMs: 25,
      maxModelRetries: 2,
      toolRunner: { catalog: [], async run() { return { content: 'unused' }; } },
    });

    const events = await collect(runner.run(request()));

    expect(events.filter((event) => event.type === 'model_delta').map((event) => (event as { text: string }).text).join('')).toBe('partial');
    expect(events.at(-1)).toMatchObject({ type: 'error', metadata: { code: 'model_stream_idle' } });
  });

});

it('parks a browser challenge before the next write or model round, ignoring lookalikes from other tools', async () => {
  for (const name of ['browser_snapshot', 'read_file']) {
    const model = adapterFromRuns([[
      { type: 'tool_call', call: { id: 'probe', name, arguments: {} } },
      { type: 'tool_call', call: { id: 'later', name: 'write_file', arguments: { path: 'report.txt', content: 'test' } } },
      { type: 'done' },
    ], [{ type: 'delta', text: 'Finished.' }, { type: 'done' }]]);
    const calls: string[] = [];
    const runner = createRuntimeSessionRunner({ modelAdapter: model, maxToolRounds: 2, toolRunner: {
      catalog: [], async run(tool) {
        calls.push(tool);
        return { content: '[E_BROWSER_WAF_USER_ACTION_REQUIRED] wait', isError: true };
      },
    } });
    const events = await collect(runner.run(request({ requestId: 'req-' + name, runtimeSessionId: 'mruntime-' + name })));
    if (name === 'browser_snapshot') {
      expect(events.at(-1)).toMatchObject({ type: 'error', metadata: { code: 'browser_verification_required' } });
      expect(calls).toEqual([name]);
      expect(model.seen).toHaveLength(1);
    } else expect(calls).toContain('write_file');
  }
});
