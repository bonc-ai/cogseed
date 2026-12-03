import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';

import * as paths from '../../../../../src/main/paths';
import { DEFAULT_RUNTIME_TOOL_POLICY } from '../../../../../src/main/features/cogseed_runtime/kernel/config';
import { createRuntimeSessionRunner } from '../../../../../src/main/features/cogseed_runtime/kernel/session-runner';
import type { RuntimeModelAdapter, RuntimeModelEvent, RuntimeModelRequest } from '../../../../../src/main/features/cogseed_runtime/kernel/model-adapter';
import type { RuntimeKernelEvent, RuntimeKernelRequest } from '../../../../../src/main/features/cogseed_runtime/kernel/types';

const UID = 'runtime-forecast-user';
const SESSION = 'mruntime-forecast';

function request(): RuntimeKernelRequest {
  return {
    userId: UID,
    requestId: 'req-forecast',
    runtimeSessionId: SESSION,
    task: 'Write the weekly report.',
    context: [],
    attachments: [],
    readOnlyRoots: [],
    writableRoots: [],
    toolPolicy: DEFAULT_RUNTIME_TOOL_POLICY,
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

describe('runtime loop / kstar_forecast', () => {
  it('拦截专用预测工具：不执行、不向用户暴露 tool_call，只冻结快照并继续', async () => {
    const model = adapterFromRuns([
      [{ type: 'tool_call', call: { id: 'f1', name: 'kstar_forecast', arguments: {
        actions: [{ action: '写周报', expectedTools: ['write_file'], expectedResult: '周报文件', acceptanceSignals: ['文件存在'] }],
        knowledge: { basis: 'read', refs: [{ kind: 'ontology', id: 'rule-weekly-report' }] },
      } } }, { type: 'done' }],
      [{ type: 'delta', text: '周报已生成。' }, { type: 'done' }],
    ]);
    const frozen: string[] = [];
    const runnerCalls: string[] = [];
    const runner = createRuntimeSessionRunner({
      modelAdapter: model,
      maxToolRounds: 4,
      forecastSink: async ({ envelope }) => { frozen.push(envelope.actions[0].action); },
      toolRunner: { catalog: [], async run(name) { runnerCalls.push(name); return { content: 'should not run' }; } },
    });
    const events = await collect(runner.run(request()));
    expect(frozen).toEqual(['写周报']);
    expect(runnerCalls).toEqual([]);
    expect(events.some((event) => event.type === 'tool_call' && event.metadata?.name === 'kstar_forecast')).toBe(false);
    expect(events.some((event) => event.type === 'kstar_forecast' && event.metadata?.actionCount === 1)).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'result', text: '周报已生成。' });
    expect(model.seen[1].message).toContain('Forecast recorded');
  });

  it('非法封套只回灌可自纠错误，不写入快照', async () => {
    const model = adapterFromRuns([
      [{ type: 'tool_call', call: { id: 'f1', name: 'kstar_forecast', arguments: { actions: [] } } }, { type: 'done' }],
      [{ type: 'delta', text: '继续。' }, { type: 'done' }],
    ]);
    const frozen: string[] = [];
    const runner = createRuntimeSessionRunner({
      modelAdapter: model,
      maxToolRounds: 4,
      forecastSink: async ({ envelope }) => { frozen.push(envelope.actions[0].action); },
      toolRunner: { catalog: [], async run() { return { content: 'ok' }; } },
    });
    const events = await collect(runner.run(request()));
    expect(frozen).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: 'result', text: '继续。' });
    expect(model.seen[1].message).toContain('E_KSTAR_FORECAST_INVALID');
  });
  it('continues after progress plus forecast and returns only the later terminal answer', async () => {
    const model = adapterFromRuns([
      [{ type: 'delta', text: 'I will now write the report.' }, { type: 'tool_call', call: {
        id: 'f1', name: 'kstar_forecast', arguments: { knowledge: { basis: 'not_applicable', refs: [] }, actions: [{ action: 'write report',
          expectedTools: ['write_file'], expectedResult: 'report', acceptanceSignals: ['exists'] }] },
      } }, { type: 'done' }],
      [{ type: 'delta', text: 'ACTUAL FINAL' }, { type: 'done' }],
    ]);
    const events = await collect(createRuntimeSessionRunner({
      modelAdapter: model, maxToolRounds: 2,
      toolRunner: { catalog: [], async run() { throw new Error('forecast must not execute as a tool'); } },
    }).run(request()));
    expect(model.seen).toHaveLength(2);
    expect(model.seen[1].message).toContain('Forecast recorded');
    expect(events.filter(event => event.type === 'result')).toEqual([
      expect.objectContaining({ text: 'ACTUAL FINAL' }),
    ]);
  });

  it('ends forecast-only rounds at the configured limit with an explicit error', async () => {
    const model = adapterFromRuns(Array.from({ length: 4 }, (_, index) => [
      { type: 'tool_call' as const, call: { id: `f${index}`, name: 'kstar_forecast', arguments: { actions: [] } } },
      { type: 'done' as const },
    ]));
    const events = await collect(createRuntimeSessionRunner({
      modelAdapter: model, maxToolRounds: 1,
      toolRunner: { catalog: [], async run() { throw new Error('forecast must not execute as a tool'); } },
    }).run(request()));
    expect(model.seen).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({ type: 'error', metadata: { code: 'max_tool_rounds' } });
    expect(events.some(event => event.type === 'result')).toBe(false);
  });

});
