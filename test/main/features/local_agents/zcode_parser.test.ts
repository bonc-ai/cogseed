import { describe, it, expect } from 'vitest';
import {
  buildZcodeArgs,
  mapZcodeEvent,
  extractZcodeUsage,
  createZcodeMapperState,
} from '../../../../src/main/features/local_agents/backends/zcode';

/**
 * Fixtures mirror the REAL zcode 0.17.0 stream-json output captured from
 * `zcode -p "<prompt>" --output-format stream-json` (text-only turn and a
 * Bash-tool turn): envelope `{eventId, payload, seq, sessionId, ...,
 * type}` with ids shortened but shapes verbatim. Look-alikes cover the
 * rejection surface (wrong kinds, malformed payloads, foreign protocols).
 */

const ENVELOPE = {
  sessionId: 'sess_6ecf',
  traceId: 'tr_532e',
  turnId: 'turn_69eb',
};

function streamEvent(payload: Record<string, unknown>, seq = 1) {
  return { eventId: `ev_${seq}`, payload, seq, timestamp: 1793701375411, ...ENVELOPE, type: 'model.streaming' };
}

function toolEvent(payload: Record<string, unknown>, seq = 1) {
  return { eventId: `ev_${seq}`, payload, seq, timestamp: 1793701503251, ...ENVELOPE, type: 'tool.updated' };
}

const REAL_TEXT_TURN = [
  { type: 'session.titleUpdated', payload: { previousTitle: '', source: 'first_input', title: 'reply with exactly: ok' }, ...ENVELOPE },
  { type: 'turn.started', payload: { executionStartedAt: 1793701357512.468, turnNumber: 0, input: 'reply with exactly: ok', messageId: 'msg_a', modelSelection: { providerId: 'raymond-glm', modelId: 'glm-5.3' } }, ...ENVELOPE },
  { type: 'session.updated', payload: { messageCount: 7, providerId: 'raymond-glm', modelId: 'glm-5.3', toolCount: 37, iteration: 0 }, ...ENVELOPE },
  streamEvent({ assistantMessageId: 'msg_b', delta: '', done: false, kind: 'start' }),
  streamEvent({ assistantMessageId: 'msg_b', delta: '', done: false, kind: 'text_start' }),
  streamEvent({ assistantMessageId: 'msg_b', delta: 'ok', done: false, kind: 'text_delta' }),
  streamEvent({ assistantMessageId: 'msg_b', delta: '', done: false, kind: 'text_end' }),
  streamEvent({ assistantMessageId: 'msg_b', delta: '', done: true, kind: 'finish' }),
  {
    type: 'turn.completed',
    payload: {
      response: 'ok',
      tokenCount: 19164,
      usage: { source: 'provider', modelRequestCount: 1, inputTokens: 19162, outputTokens: 2, totalTokens: 19164, cacheReadTokens: 18944, cacheWriteTokens: 0, reasoningTokens: 0 },
      toolCallCount: 0,
      historyRoundCount: 1,
      duration: 2698,
      resultType: 'success',
    },
    ...ENVELOPE,
  },
  {
    type: 'result',
    sessionId: 'sess_6ecf',
    traceId: 'tr_532e',
    turnId: 'turn_69eb',
    response: 'ok',
    usage: { source: 'provider', modelRequestCount: 1, inputTokens: 19162, outputTokens: 2, totalTokens: 19164, cacheReadTokens: 18944, cacheWriteTokens: 0, reasoningTokens: 0 },
    eventCount: 11,
    projection: { status: 'idle', turnCount: 1, totalTokenCount: 19164, contextUsed: 19164, contextWindow: 200000 },
  },
];

describe('local_agents/backends/zcode › buildZcodeArgs', () => {
  it('builds the headless stream-json argv with the prompt as one argv value', () => {
    expect(buildZcodeArgs({ prompt: 'do the thing' })).toEqual([
      '-p', 'do the thing', '--output-format', 'stream-json',
    ]);
  });

  it('appends --resume before customArgs', () => {
    expect(buildZcodeArgs({ prompt: 'p', resumeSessionId: 'sess_x', customArgs: ['--mode', 'plan'] })).toEqual([
      '-p', 'p', '--output-format', 'stream-json',
      '--resume', 'sess_x',
      '--mode', 'plan',
    ]);
  });

  it('omits resume and customArgs when unset', () => {
    expect(buildZcodeArgs({ prompt: 'p' })).toHaveLength(4);
  });
});

describe('local_agents/backends/zcode › mapZcodeEvent', () => {
  it('maps text deltas from model.streaming text_delta', () => {
    const r = mapZcodeEvent(streamEvent({ delta: 'hello', done: false, kind: 'text_delta', assistantMessageId: 'm1' }));
    expect(r?.event).toEqual({ type: 'text-delta', text: 'hello' });
  });

  it('maps reasoning deltas to thinking events', () => {
    const r = mapZcodeEvent(streamEvent({ delta: 'The', done: false, kind: 'reasoning_delta', assistantMessageId: 'm1' }));
    expect(r?.event).toEqual({ type: 'thinking', text: 'The' });
  });

  it('drops envelope markers and empty deltas', () => {
    for (const kind of ['start', 'text_start', 'text_end', 'reasoning_start', 'reasoning_end', 'finish']) {
      expect(mapZcodeEvent(streamEvent({ delta: '', done: false, kind }))).toBeUndefined();
    }
  });

  it('drops model.streaming tool_call (tool.updated/scheduled is the single source of truth for use rows)', () => {
    const r = mapZcodeEvent(streamEvent({
      assistantMessageId: 'm1', delta: '', done: false,
      input: { command: 'echo x' }, kind: 'tool_call', toolCallId: 'c1', toolName: 'Bash',
    }));
    expect(r).toBeUndefined();
  });

  it('drops tool input streaming fragments', () => {
    const r = mapZcodeEvent(streamEvent({
      assistantMessageId: 'm1', delta: '{"command": "echo x"}', done: false,
      kind: 'tool_input_delta', toolCallId: 'c1',
    }));
    expect(r).toBeUndefined();
  });

  it('emits tool-event(use) from tool.updated/scheduled with the full input', () => {
    const r = mapZcodeEvent(toolEvent({
      toolCallId: 'call_63bf',
      assistantMessageId: 'msg_9',
      toolName: 'Bash',
      input: { command: 'echo zcode-tool-test-7788', description: 'Echo test string' },
      dependencies: [],
      parallelGroupIndex: 0,
      canRunParallel: false,
      schedule: { parallelGroups: [['call_63bf']], executionOrder: ['call_63bf'] },
      kind: 'scheduled',
    }));
    expect(r?.event).toEqual({
      type: 'tool-event',
      tool: 'Bash',
      callId: 'call_63bf',
      phase: 'use',
      input: { command: 'echo zcode-tool-test-7788', description: 'Echo test string' },
    });
  });

  it('resolves the tool name on result from the scheduled call (result events carry no toolName)', () => {
    const state = createZcodeMapperState();
    mapZcodeEvent(toolEvent({
      toolCallId: 'call_63bf', assistantMessageId: 'msg_9', toolName: 'Bash',
      input: { command: 'echo x' }, kind: 'scheduled',
    }), state);
    const r = mapZcodeEvent(toolEvent({
      toolCallId: 'call_63bf',
      result: {
        success: true,
        content: 'zcode-tool-test-7788',
        perf: { totalMs: 45 },
        truncated: false,
        originalBytes: 20,
        returnedBytes: 20,
        budgetStrategy: 'artifact',
      },
      duration: 42,
      kind: 'result',
    }), state);
    expect(r?.event).toEqual({
      type: 'tool-event',
      tool: 'Bash',
      callId: 'call_63bf',
      phase: 'result',
      output: 'zcode-tool-test-7788',
    });
  });

  it('marks failed tool results with isError', () => {
    const r = mapZcodeEvent(toolEvent({
      toolCallId: 'call_1',
      result: { success: false, content: 'boom' },
      duration: 5,
      kind: 'result',
    }));
    expect(r?.event).toMatchObject({ type: 'tool-event', phase: 'result', output: 'boom', isError: true });
  });

  it('falls back to a generic tool name when the scheduled event never arrived', () => {
    const r = mapZcodeEvent(toolEvent({
      toolCallId: 'call_unknown',
      result: { success: true, content: 'ok' },
      duration: 1,
      kind: 'result',
    }));
    expect(r?.event).toMatchObject({ tool: 'tool_result', callId: 'call_unknown', phase: 'result' });
  });

  it('drops started/batch bookkeeping events', () => {
    expect(mapZcodeEvent(toolEvent({ toolCallId: 'c', toolName: 'Bash', startedAt: 1, readOnly: true, sideEffectScope: 'none', kind: 'started' }))).toBeUndefined();
    expect(mapZcodeEvent(toolEvent({ toolCallIds: ['c'], successCount: 1, errorCount: 0, kind: 'batch' }))).toBeUndefined();
  });

  it('emits status:running on turn.started', () => {
    const r = mapZcodeEvent({ type: 'turn.started', payload: { input: 'x' }, ...ENVELOPE });
    expect(r?.event).toEqual({ type: 'status', status: 'running' });
  });

  it('emits a result status pulse with usage and remembers resultType on turn.completed', () => {
    const state = createZcodeMapperState();
    const r = mapZcodeEvent(REAL_TEXT_TURN[8] as any, state);
    expect(r?.event).toMatchObject({ type: 'status', status: 'result' });
    expect((r?.event as any).usage).toEqual({ input: 19162, output: 2, cacheRead: 18944, cacheCreate: 0, reasoning: 0 });
    expect(state.resultType).toBe('success');
  });

  it('maps the terminal result event to completed with text and usage', () => {
    const state = createZcodeMapperState();
    state.resultType = 'success';
    const r = mapZcodeEvent(REAL_TEXT_TURN[9] as any, state);
    expect(r?.terminal).toEqual({
      status: 'completed',
      text: 'ok',
      usage: { input: 19162, output: 2, cacheRead: 18944, cacheCreate: 0, reasoning: 0 },
    });
  });

  it('treats a non-success resultType as a failed terminal', () => {
    const state = createZcodeMapperState();
    state.resultType = 'error';
    const r = mapZcodeEvent({ type: 'result', response: 'model refused', sessionId: 's', usage: {} }, state);
    expect(r?.terminal).toMatchObject({ status: 'failed', text: 'model refused' });
  });

  it('reports the resultType when the CLI gives no error text', () => {
    const state = createZcodeMapperState();
    state.resultType = 'aborted';
    const r = mapZcodeEvent({ type: 'result', response: '', sessionId: 's' }, state);
    expect(r?.terminal).toMatchObject({ status: 'failed', error: 'zcode turn ended with resultType aborted' });
  });

  it('drops session bookkeeping noise', () => {
    expect(mapZcodeEvent(REAL_TEXT_TURN[0] as any)).toBeUndefined();
    expect(mapZcodeEvent(REAL_TEXT_TURN[2] as any)).toBeUndefined();
    expect(mapZcodeEvent({ type: 'streamRecovery.updated', payload: { anchorId: 'a', kind: 'tool_result' }, ...ENVELOPE })).toBeUndefined();
  });

  it('surfaces unknown event types as info logs (version drift stays visible)', () => {
    const r = mapZcodeEvent({ type: 'assistant.streaming', payload: { delta: 'x' }, ...ENVELOPE });
    expect(r?.event).toMatchObject({ type: 'log', level: 'info', source: 'zcode' });
    expect((r?.event as any).message).toContain('assistant.streaming');
  });

  it('ignores non-object envelopes and missing payloads', () => {
    expect(mapZcodeEvent(null)).toBeUndefined();
    expect(mapZcodeEvent('line')).toBeUndefined();
    expect(mapZcodeEvent({ type: 'model.streaming' })).toBeUndefined();
    expect(mapZcodeEvent({ type: 'tool.updated', payload: 'not-an-object' })).toBeUndefined();
  });
});

describe('local_agents/backends/zcode › real-turn replay', () => {
  it('replays the captured text-only turn: one terminal, deltas in order', () => {
    const state = createZcodeMapperState();
    const events: any[] = [];
    let terminal: any = null;
    for (const obj of REAL_TEXT_TURN) {
      const r = mapZcodeEvent(obj, state);
      if (r?.event) events.push(r.event);
      if (r?.terminal) terminal = r.terminal;
    }
    expect(events.map(e => e.type)).toEqual(['status', 'text-delta', 'status']);
    expect(events[1]).toEqual({ type: 'text-delta', text: 'ok' });
    expect(terminal).toMatchObject({ status: 'completed', text: 'ok' });
  });

  it('replays the captured tool turn: use before result, reasoning delta present', () => {
    const state = createZcodeMapperState();
    const seq: Array<[string, Record<string, unknown> | undefined]> = [
      [{ type: 'turn.started', payload: {} }],
      [streamEvent({ delta: 'The', done: false, kind: 'reasoning_delta', assistantMessageId: 'm' })],
      [toolEvent({ toolCallId: 'c1', toolName: 'Bash', input: { command: 'echo zcode-tool-test-7788' }, kind: 'scheduled' })],
      [toolEvent({ toolCallId: 'c1', toolName: 'Bash', startedAt: 1, kind: 'started' })],
      [toolEvent({ toolCallId: 'c1', result: { success: true, content: 'zcode-tool-test-7788' }, duration: 42, kind: 'result' })],
      [toolEvent({ toolCallIds: ['c1'], successCount: 1, errorCount: 0, kind: 'batch' })],
      [streamEvent({ delta: 'The command ran and printed ', done: false, kind: 'text_delta', assistantMessageId: 'm' })],
      [{ type: 'turn.completed', payload: { response: 'zcode-tool-test-7788', resultType: 'success', usage: { inputTokens: 100, outputTokens: 5 } } }],
      [{ type: 'result', response: 'zcode-tool-test-7788', usage: { inputTokens: 100, outputTokens: 5 } }],
    ];
    const events: any[] = [];
    for (const [obj] of seq) {
      const r = mapZcodeEvent(obj as any, state);
      if (r?.event) events.push(r.event);
    }
    expect(events.map(e => `${e.type}:${e.phase ?? ''}`)).toEqual([
      'status:', 'thinking:', 'tool-event:use', 'tool-event:result', 'text-delta:', 'status:',
    ]);
    expect(events[2]).toMatchObject({ tool: 'Bash', callId: 'c1', input: { command: 'echo zcode-tool-test-7788' } });
    expect(events[3]).toMatchObject({ tool: 'Bash', callId: 'c1', output: 'zcode-tool-test-7788' });
  });
});

describe('local_agents/backends/zcode › extractZcodeUsage', () => {
  it('normalizes the real usage block', () => {
    expect(extractZcodeUsage(REAL_TEXT_TURN[9])).toEqual({
      input: 19162,
      output: 2,
      cacheRead: 18944,
      cacheCreate: 0,
      reasoning: 0,
    });
  });

  it('reads usage nested under a usage key (turn.completed payload)', () => {
    expect(extractZcodeUsage({ usage: { inputTokens: 10, outputTokens: 4 } })).toEqual({ input: 10, output: 4 });
  });

  it('returns undefined for unrecognized shapes', () => {
    expect(extractZcodeUsage(undefined)).toBeUndefined();
    expect(extractZcodeUsage({})).toBeUndefined();
    expect(extractZcodeUsage({ totalTokens: '12' })).toBeUndefined();
  });
});
