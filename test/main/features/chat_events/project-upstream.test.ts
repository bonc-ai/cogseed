// ─── project-upstream 单元测试 ──────────────────────────────────────────────
//
// 验证老协议 StreamEvent → chat.* 投影的关键行为：
// 1. 懒发 turn.started（首个产出事件自动带上，空流不发）；
// 2. 工具 start/progress/end 三相位投影为同一 itemId 的状态流转；
// 3. final 与 done 双到达时 turn.completed 只发一次；aborted → cancelled；
// 4. delta 聚合到同一 text item，final 时置 completed；
// 5. usage / compaction 投影；未知形状返回空数组。

import { describe, expect, it, vi } from 'vitest';

import type { StreamEvent } from '../../../../src/main/model/client';
import {
  createChatEventProjectorState,
  projectUpstreamEvent,
} from '../../../../src/main/features/chat_events/project-upstream';

function newState() {
  return createChatEventProjectorState({ turnId: 't-1', cid: 'c-1', actorId: 'agent-main' });
}

function toolEvent(phase: string, data: Record<string, unknown>): StreamEvent {
  return { type: 'event', event: { stream: 'tool', data: { phase, ...data } } };
}

describe('projectUpstreamEvent', () => {
  it('首个产出事件自动携带 turn.started，且只发一次', () => {
    const state = newState();
    const first = projectUpstreamEvent(state, { type: 'delta', text: '你' });
    expect(first[0].type).toBe('chat.turn.started');
    expect(first[1]).toMatchObject({ type: 'chat.item', kind: 'text', payload: { delta: '你' } });

    const second = projectUpstreamEvent(state, { type: 'delta', text: '好' });
    expect(second.some((e) => e.type === 'chat.turn.started')).toBe(false);
    // 同一 text item 聚合增量。
    const textSecond = second[0] as { itemId?: string };
    const textFirst = first[1] as { itemId?: string };
    expect(textSecond.itemId).toBe(textFirst.itemId);
  });

  it('空流（无产出事件）不发送任何事件', () => {
    const state = newState();
    // 未知形状 → 空数组，不发 started。
    expect(projectUpstreamEvent(state, { type: 'event', event: { stream: 'future' } })).toEqual([]);
    // done 兜底时 started 也未发过 → 不补（无 started 的 completed 是孤儿）。
    const out = projectUpstreamEvent(state, { type: 'done' });
    expect(out).toEqual([]);
  });

  it('text-segment 合成事件（持久化专用）：整段 completed 落盘，不占用 delta 的进行中 item', () => {
    const state = newState();
    const out = projectUpstreamEvent(state, { type: 'text-segment', text: '中间段正文' });
    expect(out[0].type).toBe('chat.turn.started');
    expect(out[1]).toMatchObject({
      type: 'chat.item', kind: 'text', status: 'completed',
      payload: { delta: '中间段正文' },
    });
    // 后续 delta 另开进行中 item（与段落条目互不覆盖）。
    const d = projectUpstreamEvent(state, { type: 'delta', text: '尾' });
    const segItem = out[1] as { itemId?: string };
    const deltaItem = d[0] as { itemId?: string };
    expect(deltaItem.itemId).not.toBe(segItem.itemId);
  });

  it('工具三相位投影为同一 itemId 的状态流转', () => {
    const state = newState();
    const start = projectUpstreamEvent(state, toolEvent('start', {
      id: 'tool-9', name: 'Bash', arguments: { command: 'npm test' },
    }));
    const progress = projectUpstreamEvent(state, toolEvent('progress', {
      id: 'tool-9', name: 'Bash', message: 'running…',
    }));
    const end = projectUpstreamEvent(state, toolEvent('end', {
      id: 'tool-9', name: 'Bash', isError: false, output: 'ok',
    }));

    const startItem = start.find((e) => e.type === 'chat.item') as { itemId: string; status: string };
    const progressItem = progress[0] as { itemId: string; status: string; payload: { output?: string } };
    const endItem = end[0] as { itemId: string; status: string; payload: { output?: string } };

    expect(startItem.itemId).toContain('tool-9');
    expect(startItem.status).toBe('inProgress');
    expect(progressItem.itemId).toBe(startItem.itemId);
    expect(progressItem.payload.output).toBe('running…');
    expect(endItem.itemId).toBe(startItem.itemId);
    expect(endItem.status).toBe('completed');
    expect(endItem.payload.output).toBe('ok');
  });

  it('工具失败投影为 failed 且携带错误码', () => {
    const state = newState();
    const out = projectUpstreamEvent(state, toolEvent('end', {
      id: 'tool-x', name: 'Write', isError: true, errorCode: 'E_DENIED', result_preview: 'denied',
    }));
    const item = out.find((e) => e.type === 'chat.item') as { status: string; payload: { error?: string } };
    expect(item.status).toBe('failed');
    expect(item.payload.error).toBe('E_DENIED');
  });

  it('final 与 done 双到达时 turn.completed 只发一次；aborted → cancelled', () => {
    const state = newState();
    projectUpstreamEvent(state, { type: 'delta', text: 'hi' });
    const finalOut = projectUpstreamEvent(state, { type: 'final', text: 'hi' });
    expect(finalOut.filter((e) => e.type === 'chat.turn.completed')).toHaveLength(1);

    const doneOut = projectUpstreamEvent(state, { type: 'done' });
    expect(doneOut).toEqual([]);

    // aborted 路径：无 final、直接 done(aborted)。
    const state2 = newState();
    projectUpstreamEvent(state2, { type: 'delta', text: 'x' });
    const abortedOut = projectUpstreamEvent(state2, { type: 'done', aborted: true });
    const completed = abortedOut.find((e) => e.type === 'chat.turn.completed') as { status: string };
    expect(completed.status).toBe('cancelled');
  });

  it('error 投影为 failed 且携带错误文本', () => {
    const state = newState();
    projectUpstreamEvent(state, { type: 'delta', text: 'x' });
    const out = projectUpstreamEvent(state, { type: 'error', text: 'provider 502' });
    const completed = out.find((e) => e.type === 'chat.turn.completed') as { status: string; error?: string };
    expect(completed.status).toBe('failed');
    expect(completed.error).toBe('provider 502');
  });

  it('progress 聚合为单条 reasoning 卡片（一次思考=一条，与一次工具调用等价）', () => {
    // 基数修正（2026-09-08）：连续 progress 聚合到同一思考段，被后续
    // 事件截断时整段落盘——不逐条铸卡（长思考洪泛曾挤掉工具记录）。
    // 实时流式（2026-09-09）：每段 progress 额外产出 inProgress 增量
    // （实时链路逐步可见）；持久化侧由收集器过滤，重放只消费 completed。
    const state = newState();
    const r1 = projectUpstreamEvent(state, { type: 'progress', text: '正在' });
    expect(r1[1]).toMatchObject({ kind: 'reasoning', status: 'inProgress', payload: { delta: '正在' } });
    const r2 = projectUpstreamEvent(state, { type: 'progress', text: '读取文件…' });
    // 续段不再重发 turn.started（仅首段 unshift），inProgress 就是 out[0]。
    expect(r2[0]).toMatchObject({ kind: 'reasoning', status: 'inProgress', payload: { delta: '读取文件…' } });
    const cut = projectUpstreamEvent(state, { type: 'delta', text: '正文开始' });
    const reason = cut.find((e) => (e as { kind?: string }).kind === 'reasoning');
    expect(reason).toMatchObject({ kind: 'reasoning', status: 'completed', payload: { text: '正在读取文件…' } });
  });

  it('context/compaction 状态 progress 不进入思考，真实思考保持独立', () => {
    // 2026-11-11 真机：历史压缩的状态文本被聚合进 reasoning，折叠后
    // 「思考」行首行显示「正在整理历史上下文」，模型真实思考被埋在后面。
    const state = newState();
    const status = projectUpstreamEvent(state, {
      type: 'progress',
      text: '正在整理历史上下文...',
      event: { stream: 'context', data: { phase: 'history_summary_start' } },
    });
    expect(status.some((e) => (e as { kind?: string }).kind === 'reasoning')).toBe(false);

    const done = projectUpstreamEvent(state, {
      type: 'progress',
      text: '历史上下文整理完成',
      event: { stream: 'context', data: { phase: 'history_summary_done' } },
    });
    expect(done.some((e) => (e as { kind?: string }).kind === 'reasoning')).toBe(false);

    const compacted = projectUpstreamEvent(state, {
      type: 'progress',
      text: 'compacted 13342→3475 tokens',
      event: { stream: 'compaction', data: { tokensBefore: 13342, tokensAfter: 3475 } },
    });
    expect(compacted.some((e) => (e as { kind?: string }).kind === 'reasoning')).toBe(false);

    const thinking = projectUpstreamEvent(state, {
      type: 'progress', text: 'User asks: ...', origin: 'thinking',
    });
    const live = thinking.find((e) => (e as { kind?: string }).kind === 'reasoning') as {
      payload: { delta: string };
    };
    expect(live.payload.delta).toBe('User asks: ...');

    const cut = projectUpstreamEvent(state, { type: 'delta', text: 'answer' });
    const completed = cut.find((e) => (e as { kind?: string }).kind === 'reasoning') as {
      payload: { text: string };
    };
    expect(completed.payload.text).toBe('User asks: ...');
  });

  it('usage 事件宽松取键并投影 usage 卡片', () => {
    const state = newState();
    const snake = projectUpstreamEvent(state, {
      type: 'event', event: { stream: 'usage', data: { input_tokens: 100, output_tokens: 40 } },
    });
    expect(snake[1]).toMatchObject({ kind: 'usage', payload: { inputTokens: 100, outputTokens: 40 } });

    const camel = projectUpstreamEvent(newState(), {
      type: 'event', event: { stream: 'usage', data: { inputTokens: 7, outputTokens: 3 } },
    });
    expect(camel[1]).toMatchObject({ kind: 'usage', payload: { inputTokens: 7, outputTokens: 3 } });
  });

  it('超长工具参数与输出被截断', () => {
    const state = newState();
    const long = 'a'.repeat(300);
    const start = projectUpstreamEvent(state, toolEvent('start', { id: 't', name: 'Bash', arguments: { command: long } }));
    const item = start.find((e) => e.type === 'chat.item') as { payload: { argsSummary?: string } };
    expect(item.payload.argsSummary!.length).toBeLessThanOrEqual(121);

    const end = projectUpstreamEvent(state, toolEvent('end', { id: 't', name: 'Bash', output: 'x'.repeat(5000) }));
    const endItem = end[0] as { payload: { output?: string } };
    expect(endItem.payload.output!.length).toBeLessThanOrEqual(4000);
  });

  // 早启动（tool_delta 只解析出部分 path）+ 完整入参的更正事件会各发一条
  // start：同一个 itemId 复用同一张卡，耗时起点仍锚在第一次。
  it('入参更正复用同一工具卡，且不重新锚定耗时起点', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const state = newState();
      const early: any[] = projectUpstreamEvent(state, toolEvent('start', {
        id: 'tool-write', name: 'write_file', arguments: { path: '/' },
      }));
      vi.setSystemTime(6_000);
      const correction: any[] = projectUpstreamEvent(state, toolEvent('start', {
        id: 'tool-write', name: 'write_file', arguments: { path: '/work/ux-walkthrough.md' },
      }));

      const earlyItem = early.find(e => e.type === 'chat.item');
      const fixedItem = correction.find(e => e.type === 'chat.item');
      expect(fixedItem.itemId).toBe(earlyItem.itemId);
      expect(fixedItem.payload.timing.startedAtMs).toBe(earlyItem.payload.timing.startedAtMs);
      expect(fixedItem.payload.argsSummary).toContain('ux-walkthrough.md');
    } finally {
      vi.useRealTimers();
    }
  });
});


describe('machine-only metadata streaming', () => {
  it.each([1, 3, 17, 200])('never exposes patch JSON across chunks of %i characters', size => {
    const state = newState();
    const text = 'Visible<context-patch>{"base_context_revision":2,"facts_add":[{"text":"private metadata"}]}</context-patch><agent-result status="waiting_input" /><commander-result status="success"></commander-result>Tail';
    const out: any[] = [];
    for (let i = 0; i < text.length; i += size) out.push(...projectUpstreamEvent(state, { type: 'delta', text: text.slice(i, i + size) }));
    expect(out.filter(e => e.kind === 'text').map(e => e.payload.delta).join('')).toBe('VisibleTail');
  });
  it('hides unfinished metadata while retaining look-alike tags', () => {
    const out: any[] = projectUpstreamEvent(newState(), { type: 'text-segment', text: 'Visible<context-patch>{"facts_add":' });
    expect(out.find(e => e.kind === 'text').payload.delta).toBe('Visible');
    const look: any[] = projectUpstreamEvent(newState(), { type: 'delta', text: '<context-patches>sample</context-patches>' });
    expect(look.find(e => e.kind === 'text').payload.delta).toBe('<context-patches>sample</context-patches>');
  });
});
