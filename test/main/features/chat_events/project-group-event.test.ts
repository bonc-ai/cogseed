// ─── project-group-event 单元测试 ───────────────────────────────────────────
//
// 验证总线 GroupEvent → chat.* 投影：
// 1. process（data=StreamEvent）按 (actor,turn_id) 隔离投影；
// 2. message(turn_end) 补该回合终态且去重；
// 3. turn_id 缺失时的兜底（同 actor 最近活跃 Turn）；
// 4. 不相关事件（state_changed 等）不投影。

import { describe, expect, it } from 'vitest';

import { GroupEventChatProjector } from '../../../../src/main/features/chat_events/project-group-event';

function processEvent(actor: string, turnId: string | undefined, data: Record<string, unknown>): any {
  return { type: 'process', cid: 'c-1', actor, turn_id: turnId, data };
}

describe('GroupEventChatProjector', () => {
  it.each(['cancelled', 'failed', 'waiting_input', 'completed'] as const)(
    'preserves authoritative %s status and deduplicates the terminal event', (status) => {
      const projector = new GroupEventChatProjector();
      projector.project(processEvent('commander', 'T1', { type: 'delta', text: 'partial' }));
      projector.project(processEvent('agent-x', 'T2', { type: 'delta', text: 'other' }));
      const end: any = {
        type: 'message', cid: 'c-1', turn_end: true, turn_id: 'T1',
        msg: { from: 'commander', terminal_status: status,
          ...(status === 'cancelled' ? { failure_kind: 'runtime' } : {}) },
      };
      expect(projector.project(end)).toEqual([expect.objectContaining({
        type: 'chat.turn.completed', turnId: 'T1', status,
      })]);
      expect(projector.project(end)).toEqual([]);
      expect(projector.project({ ...end, turn_id: 'T2', msg: { from: 'agent-x' } }))
        .toEqual([expect.objectContaining({ turnId: 'T2', status: 'completed' })]);
    },
  );

  it('never lets an unknown terminal or stale progress close another named turn', () => {
    const projector = new GroupEventChatProjector();
    const send = (id: string) => projector.project(processEvent('agent', id, { type: 'delta', text: id }));
    const close = (id?: string) => projector.project({
      type: 'message', cid: 'c-1', turn_end: true, turn_id: id, msg: { from: 'agent' },
    } as never);
    send('old');
    close('old');
    send('current');
    expect(close('unseen')).toEqual([]);
    expect(send('unseen')).toEqual([]);
    expect(send('old')).toEqual([]);
    expect(close()).toMatchObject([{ turnId: 'current', status: 'completed' }]);
  });

  it('keeps one identity when an anonymous stream gains an id, then lets a new stream start', () => {
    const projector = new GroupEventChatProjector();
    const send = (id?: string) => projector.project(processEvent('agent', id, { type: 'delta', text: 'hello' }));
    const first = send()[0].turnId;
    expect(send('named')).toMatchObject([{ type: 'chat.item', turnId: first }]);
    expect(projector.project({
      type: 'message', cid: 'c-1', turn_end: true, msg: { from: 'agent', turn_id: 'named' },
    } as never)).toMatchObject([{ turnId: first, status: 'completed' }]);
    expect(send()[0].turnId).not.toBe(first);
  });

  it('keeps an explicit wait despite incidental failure metadata', () => {
    const projector = new GroupEventChatProjector();
    projector.project(processEvent('agent', 'T1', { type: 'delta', text: 'question' }));
    expect(projector.project({
      type: 'message', cid: 'c-1', turn_end: true, turn_id: 'T1',
      msg: { from: 'agent', terminal_status: 'waiting_input', failure_kind: 'runtime' },
    } as never)).toMatchObject([{ turnId: 'T1', status: 'waiting_input' }]);
  });

  it('process 投影 chat.* 且多 actor 互不串扰', () => {
    const projector = new GroupEventChatProjector();
    const a = projector.project(processEvent('commander', 'T1', { type: 'delta', text: '调度中' }));
    const b = projector.project(processEvent('agent-writer', 'T2', { type: 'delta', text: '写作中' }));

    expect(a.some((e) => e.type === 'chat.turn.started' && e.actorId === 'commander')).toBe(true);
    expect(b.some((e) => e.type === 'chat.item' && e.kind === 'text')).toBe(true);
    // 各自 turnId 独立。
    const aTurn = a.find((e) => e.type === 'chat.turn.started') as { turnId: string };
    const bText = b.find((e) => e.type === 'chat.item') as { turnId: string };
    expect(aTurn.turnId).not.toBe(bText.turnId);
  });

  it('message(turn_end) 补终态且去重', () => {
    const projector = new GroupEventChatProjector();
    projector.project(processEvent('commander', 'T1', { type: 'delta', text: 'hi' }));
    const endMsg: any = {
      type: 'message', cid: 'c-1', turn_end: true, turn_id: 'T1',
      msg: { from: 'commander', text: 'done' },
    };
    const first = projector.project(endMsg);
    expect(first.filter((e) => e.type === 'chat.turn.completed')).toHaveLength(1);

    const second = projector.project(endMsg);
    expect(second).toEqual([]);
  });

  it('process 无 turn_id 时落到同 actor 兜底 Turn，message 收尾能找到', () => {
    const projector = new GroupEventChatProjector();
    projector.project(processEvent('agent-x', undefined, { type: 'delta', text: 'a' }));
    // 同 actor 第二条也无 turn_id：应聚合到同一兜底 Turn。
    const second = projector.project(processEvent('agent-x', undefined, { type: 'delta', text: 'b' }));
    expect(second.some((e) => e.type === 'chat.turn.started')).toBe(false);

    const endMsg: any = {
      type: 'message', cid: 'c-1', turn_end: true, turn_id: 'T9',
      msg: { from: 'agent-x', text: 'ok' },
    };
    const out = projector.project(endMsg);
    expect(out.some((e) => e.type === 'chat.turn.completed')).toBe(true);
  });

  it('hint 有无混杂不裂 Turn：无 turn_id 事件路由到该 actor 最近已知 Turn', () => {
    const projector = new GroupEventChatProjector();
    const hinted = projector.project(processEvent('commander', 'turn-real', { type: 'progress', text: '第一步' }));
    expect(hinted.some((e) => e.type === 'chat.turn.started')).toBe(true);
    // 无 turn_id 的事件：复用同 actor 最近已知 Turn，不新开幻影回合。
    const hintless = projector.project(processEvent('commander', undefined, { type: 'progress', text: '第二步' }));
    expect(hintless.some((e) => e.type === 'chat.turn.started')).toBe(false);
    expect(hintless.every((e) => e.turnId === 'turn-real')).toBe(true);
  });

  it('state_changed / agent_run_result / 非 turn_end message 不投影', () => {
    const projector = new GroupEventChatProjector();
    expect(projector.project({ type: 'state_changed', cid: 'c-1', state: {} as never })).toEqual([]);
    expect(projector.project({ type: 'agent_run_result', cid: 'c-1', actor: 'a', actor_type: 'agent', data: {} })).toEqual([]);
    expect(projector.project({
      type: 'message', cid: 'c-1',
      msg: { from: 'a', text: 'mid-turn side effect' },
    } as never)).toEqual([]);
  });

  it('process.data 形状未知时不投影（宽容跳过）', () => {
    const projector = new GroupEventChatProjector();
    expect(projector.project(processEvent('a', 'T1', {}))).toEqual([]);
    expect(projector.project(processEvent('a', 'T1', { type: 42 }))).toEqual([]);
  });
});
