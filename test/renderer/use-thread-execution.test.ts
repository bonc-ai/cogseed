import zh from '../../src/renderer/locales/zh.json';
import { describe, expect, it } from 'vitest';
import { projectFrame, type RunActivity } from '../../src/renderer-next/src/components/useThreadExecution';

function project(frames: Record<string, unknown>[]): RunActivity {
  let runs = new Map<string, RunActivity>();
  for (const frame of frames) runs = projectFrame(runs, 'cid-1', frame, (key, _fallback, vars) =>
    zh[key as keyof typeof zh].replace(/\{(\w+)\}/g, (match, name) => String(vars?.[name] ?? match)));
  return runs.get(JSON.stringify(['cid-1', 'run-1']))!;
}

function process(turnId = 'turn-1', data: Record<string, unknown> = { type: 'progress', text: '处理中' }) {
  return {
    type: 'process', cid: 'cid-1', run_id: 'run-1', actor: 'assistant-1', turn_id: turnId, data,
  };
}

function endMessage(extra: Record<string, unknown> = {}) {
  return {
    type: 'message', cid: 'cid-1', run_id: 'run-1', turn_id: 'turn-1', turn_end: true,
    msg: { from: 'assistant-1', turn_id: 'turn-1', ...extra },
  };
}

describe('useThreadExecution run phase projection', () => {
  it('moves the run to failed when the terminal message carries model failure metadata', () => {
    const run = project([process(), endMessage({ failure_kind: 'model', failure_code: 'model_stream_error' })]);
    expect(run.phase).toBe('failed');
    expect(run.turns[0]).toMatchObject({ phase: 'failed', operation: undefined, tools: undefined });
  });

  it('moves the run to stopped when the terminal message is cancelled', () => {
    const run = project([process(), endMessage({ terminal_status: 'cancelled' })]);
    expect(run.phase).toBe('stopped');
    expect(run.turns[0].phase).toBe('stopped');
  });

  it('clears a failed silent turn instead of leaving the execution card running', () => {
    const run = project([process(), {
      type: 'turn_silent', cid: 'cid-1', run_id: 'run-1', actor: 'assistant-1', turn_id: 'turn-1',
      error: 'model stream interrupted',
    }]);
    expect(run.phase).toBe('failed');
    expect(run.turns[0]).toMatchObject({ phase: 'failed', text: '', operation: undefined });
  });

  it('keeps the whole run active while another turn is still running', () => {
    const run = project([
      process('turn-1'),
      endMessage({ failure_kind: 'model' }),
      { ...process('turn-2'), turn_id: 'turn-2' },
    ]);
    expect(run.phase).toBe('running');
    expect(run.turns.map(turn => turn.phase)).toEqual(['failed', 'running']);
  });

  it('closes overlapping tools by id and leaves the other activity visible', () => {
    const tool = (phase: 'start' | 'end', id: string, name = 'read_file') => process('turn-1', {
      type: 'event', event: { stream: 'tool', data: { phase, id, name, arguments: { query: '季度计划' } } },
    });
    const run = project([tool('start', 'a'), tool('start', 'b', 'web_search'), tool('end', 'a')]);
    expect(run.turns[0].tools).toEqual([{ id: 'b', name: '正在搜索 季度计划', operation: 'searching' }]);
    expect(run.turns[0].operation).toBe('searching');
  });

  it('closes only one compatible anonymous start when an ID first appears on end', () => {
    const tool = (phase: 'start' | 'end', name: string, id?: string) => process('turn-1', {
      type: 'event', event: { stream: 'tool', data: { phase, id, name } },
    });
    const starts = [tool('start', 'read_file'), tool('start', 'read_file'), tool('start', 'web_search')];
    const end = tool('end', 'read_file', 'late');
    const run = project([...starts, end, end]);
    expect(run.turns[0].tools?.map(item => item.legacyName)).toEqual(['read_file', 'web_search']);
    expect(project([...starts, end, tool('end', 'web_search'), tool('end', 'read_file', 'late-2')]).turns[0].tools).toBeUndefined();
  });

  it('gives exact IDs priority and never sweeps mixed calls sharing one operation', () => {
    const tool = (phase: 'start' | 'end', name: string, id?: string) => process('turn-1', {
      type: 'event', event: { stream: 'tool', data: { phase, id, name } },
    });
    const frames = [tool('start', 'read_file'), tool('start', 'read_file', 'tool:reading:0'),
      tool('start', 'read_file', 'identified'), tool('end', 'read_file', 'tool:reading:0'),
      tool('end', 'web_search', 'unrelated')];
    expect(project(frames).turns[0].tools?.map(item => item.id)).toEqual([undefined, 'identified']);
    expect(project([...frames, tool('end', 'read_file')]).turns[0].tools?.map(item => item.id)).toEqual(['identified']);
  });

  it('does not reopen a tool after its identified end was replayed', () => {
    const tool = (phase: 'start' | 'end', id: string) => process('turn-1', {
      type: 'event', event: { stream: 'tool', data: { phase, id, name: 'read_file', arguments: {} } },
    });
    const run = project([tool('start', 'a'), tool('end', 'a'), tool('start', 'a')]);
    expect(run.turns[0].tools).toBeUndefined();
    expect(run.turns[0].finishedTools).toEqual(['a']);
    expect(run.turns[0].operation).toBeUndefined();
  });
});
