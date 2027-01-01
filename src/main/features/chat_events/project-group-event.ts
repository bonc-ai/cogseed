// ─── GroupEvent（group_chat 总线）→ chat.* 结构化事件投影 ──────────────────
//
// 主会话链路：worker 运行时经总线广播 GroupEvent（process/message/…），
// ipc/index.ts 的 conversations.sendStream 转发层订阅后下发。本投影器在
// 转发处把 GroupEvent 叠加翻译成 chat_events 契约事件：
// - process.data 即模型层 StreamEvent（delta/progress/event），复用
//   project-upstream 的逐事件投影；
// - message(turn_end=true) 是该 actor 回合的官方收尾，据此补终态；
// - state_changed / agent_run_result / artifact_created 不投影（渲染层
//   各有既有处理，chat.* 只覆盖「一条消息的生命周期」语义）。
//
// 一次用户发送可能触发多 actor/多 turn（commander 派发），按
// (actor, turn_id) 维护独立投影器状态。

import type { GroupEvent } from '../group_chat/bus';
import { resolveTurnOutcome } from '../group_chat/turn-terminal';
import type { ChatStreamEvent } from './types';
import {
  completeChatTurn,
  createChatEventProjectorState,
  projectUpstreamEvent,
  type ChatEventProjectorState,
} from './project-upstream';

/** 调用方持有（一次 sendStream 一个实例）。 */
export class GroupEventChatProjector {
  readonly #states = new Map<string, ChatEventProjectorState>();
  readonly #latest = new Map<string, { id?: string; state: ChatEventProjectorState }>();
  readonly #endedWithoutProcess = new Set<string>();
  #anonymous = 0;

  // One projector belongs to a single conversation stream. Only legacy
  // frames without a turn id may fall back to the latest named turn.
  #stateFor(actor: string, id: string | undefined, cid: string) {
    const latest = this.#latest.get(actor);
    const key = id && `${actor}:${id}`;
    if (key && this.#endedWithoutProcess.has(key)) return;
    let state = key ? this.#states.get(key) : latest?.state;
    if (state?.completedSent) {
      if (id) return;
      state = undefined;
    }
    // A legacy stream can acquire its first explicit id after it starts.
    // Preserve the already-emitted turn identity for its entire lifetime.
    if (!state && latest && !latest.id && !latest.state.completedSent) state = latest.state;
    state ??= createChatEventProjectorState({
      turnId: id || `turn-${actor}-${++this.#anonymous}`, cid, actorId: actor,
    });
    if (key) this.#states.set(key, state);
    if (id || state !== latest?.state) this.#latest.set(actor, { id, state });
    return state;
  }

  project(ev: GroupEvent): ChatStreamEvent[] {
    if (ev.type === 'process') {
      const streamEvent = ev.data as { type?: unknown } | undefined;
      if (!streamEvent || typeof streamEvent.type !== 'string') return [];
      const state = this.#stateFor(ev.actor, ev.turn_id, ev.cid);
      return state ? projectUpstreamEvent(state, streamEvent as never) : [];
    }
    if (ev.type !== 'message' || !ev.turn_end) return [];
    const actor = ev.msg.from;
    const id = ev.turn_id || ev.msg.turn_id;
    const latest = this.#latest.get(actor);
    const key = id && `${actor}:${id}`;
    let state = key ? this.#states.get(key) : latest?.state;
    if (key && !state) {
      if (this.#endedWithoutProcess.has(key)) return [];
      if (!latest || latest.id || latest.state.completedSent) {
        this.#endedWithoutProcess.add(key);
        return [];
      }
      state = latest.state;
      this.#states.set(key, state);
    }
    if (!state) return [];
    const status = resolveTurnOutcome({
      terminalStatus: ev.msg.terminal_status ?? (ev.msg.form ? 'waiting_input' : undefined),
      failureKind: ev.msg.failure_kind || ev.msg.failure_code,
    });
    return completeChatTurn(state, status);
  }
}
