/** One native stream. Cancellation closes business callbacks immediately,
 * but the client can still yield its execution receipt before iterator exit. */
import { createLogger } from '../../logger';
import type { StreamEvent } from '../../model/client';
import { maskId } from '../../util/log-redact';
import type { ProcessCollector } from '../chat_events/process-persist';
import type { GroupListener } from './bus';
import type { TurnLeaseMonitor } from './coordinator_runtime';
import { touchActivity, type Actor } from './state';
import { observeNativeActivity, recordNativeProcess, type ProcessItem } from './turn-process';
import type { TurnReply } from './turn-reply';
import type { startReplay } from './turn-replay';
import type { GroupMessageFailureKind } from './visibility';

const log = createLogger('group_chat.turn-stream');

export function createNativeStream(uid: string, input: {
  cid: string;
  actor: Actor;
  turnId: string;
  runId?: string;
  observedTaskId?: string;
  signal: AbortSignal;
  lease: TurnLeaseMonitor | null;
  processItems: ProcessItem[];
  chatCollector: ProcessCollector;
  reply: TurnReply;
  cursor: () => ReturnType<typeof startReplay>;
  handoffCompleted: () => boolean;
  isLive: () => boolean;
  emit: GroupListener;
  markTurnFailure: (kind: GroupMessageFailureKind, code: string) => void;
}) {
  const { cid, actor, turnId, signal, lease, reply, runId, observedTaskId } = input;
  const visible = actor.kind !== 'worker';
  let open = true;
  let terminal = false;
  let aborted = false;
  let errText: string | null = null;
  let activityEvents = 0;
  let agentRunTimingData: Record<string, unknown> | undefined;
  let agentRunResultAt: number | undefined;

  function stopLease() {
    if (terminal) return;
    terminal = true;
    lease?.observe({ kind: 'terminal' });
    lease?.stop();
  }

  function recordTiming(data: unknown) {
    agentRunTimingData = data && typeof data === 'object' ? data as Record<string, unknown> : undefined;
    agentRunResultAt = agentRunTimingData ? Date.now() : undefined;
    if (visible) input.emit({
      type: 'agent_run_result', cid, actor: actor.id, turn_id: turnId,
      actor_type: actor.kind === 'commander' ? 'commander' : 'agent',
      data: agentRunTimingData ?? {},
    });
  }

  async function recordError(ev: StreamEvent) {
    if (!ev.aborted && input.handoffCompleted() && ev.failureCode === 'empty_response' && runId && observedTaskId) {
      const { captureOriginalSilentDelivery } = await import('./execution-receipts');
      const fence = await captureOriginalSilentDelivery(uid, cid, runId, observedTaskId);
      fence();
      return;
    }
    errText = ev.text || 'unknown error';
    aborted = !!ev.aborted;
    if (!aborted) input.markTurnFailure(ev.failureKind || 'model', ev.failureCode || 'model_stream_error');
    log.warn('model stream error', { cid: maskId(cid), actor: maskId(actor.id), aborted });
  }

  function recordActivity(ev: StreamEvent, readDeadline: Parameters<typeof observeNativeActivity>[2]) {
    activityEvents++;
    void touchActivity(uid, cid);
    let data: StreamEvent | undefined;
    if (ev.type === 'delta') {
      lease?.observe({ kind: 'activity' });
      data = reply.delta(ev);
    } else {
      observeNativeActivity(lease, ev, readDeadline);
      recordNativeProcess(ev, input.processItems, input.chatCollector, reply);
      data = ev;
    }
    if (visible && data) input.emit({
      type: 'process', cid, actor: actor.id, turn_id: turnId,
      data: data as unknown as Record<string, unknown>,
    });
  }

  const acceptsCallback = () => open && !aborted && !signal.aborted && input.isLive();
  async function consume(events: AsyncIterable<StreamEvent>, readDeadline: Parameters<typeof observeNativeActivity>[2]) {
    for await (const ev of events) {
      if (signal.aborted || !input.isLive()) {
        aborted = true;
        break;
      }
      if (ev.type === 'event' && ev.event?.stream === 'agent_run_result') {
        recordTiming(ev.event.data);
        continue;
      }
      if (aborted || !open) continue;
      if (ev.type === 'final' || ev.type === 'error' || ev.type === 'done') stopLease();
      switch (ev.type) {
        case 'done': open = false; break;
        case 'final': reply.finish(input.cursor(), ev.text || ''); break;
        case 'error': await recordError(ev); break;
        default: recordActivity(ev, readDeadline);
      }
    }
  }
  function close() {
    open = false;
    stopLease();
    return { aborted: aborted || signal.aborted, errText, activityEvents, agentRunTimingData, agentRunResultAt };
  }
  return { acceptsCallback, consume, close };
}
