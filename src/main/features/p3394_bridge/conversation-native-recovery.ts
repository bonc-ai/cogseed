/**
 * Read-only production proof for the ordinary inbound conversation adapter.
 * The strict request claim is the authority linking dispatch -> native task;
 * the original JSONL proves both the source message and root terminal output.
 * Never scan orphan tasks, repair claims, synthesize source ids or enqueue.
 * Any missing, torn, conflicting or changing evidence leaves the request parked.
 */
import * as fs from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { withJsonlLineLock } from '../../storage';
import { conversationMessageFile } from '../../util/project-layout';
import { readCogSeedTaskByRequestIdStrict } from '../cogseed_backend/task-store';
import { COMMANDER_ID } from '../group_chat/state';
import type { GroupMessage } from '../group_chat/visibility';
import type { P3394ConversationRuntimeDeps } from './conversation-runtime';

/** Direct constructor seam: { recoverRequest: recoverP3394ConversationRequest }.
 * User/association arguments and account guards are host-owned, never wire input.
 * The adapter checks its captured host generation after this asynchronous read. */
export const recoverP3394ConversationRequest: NonNullable<P3394ConversationRuntimeDeps['recoverRequest']> = async (uid, association) => {
  try {
    if (association.userId !== uid || !association.messageId || !association.dispatchTurnId || !association.expectedActorId) return { state: 'unknown' };
    const requestId = `req-groupchat-turn-${association.dispatchTurnId}`;
    const task = await readCogSeedTaskByRequestIdStrict(uid, requestId);
    if (!task || task.ownerId !== uid || task.requestId !== requestId || task.executionKind !== 'group-chat'
      || task.conversationId !== association.cid || task.groupChatTurnId !== association.dispatchTurnId
      || !task.groupChatSourceMessageId || task.groupChatSourceMessageId !== association.messageId) return { state: 'unknown' };
    // Commander turn tasks historically omit agentId, but carry the explicit
    // native actor kind. Never fall back to the association for a missing actor.
    const actorId = task.groupChatActorKind === 'commander'
      ? (!task.agentId || task.agentId === COMMANDER_ID ? COMMANDER_ID : undefined)
      : task.groupChatActorKind === 'agent' || task.groupChatActorKind === 'worker' ? task.agentId : undefined;
    if (!actorId || actorId !== association.expectedActorId) return { state: 'unknown' };
    const file = conversationMessageFile(uid, task.conversationId);
    const rows = await withJsonlLineLock(file, async () => {
      const text = await fs.readFile(file, 'utf8');
      return text.split('\n').filter(line => line.trim()).map(line => {
        const row = JSON.parse(line);
        if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('invalid native conversation row');
        return row as GroupMessage;
      });
    });
    // Re-read the strict claim after JSONL IO. A concurrently superseded task
    // does not authorize replay from the earlier snapshot.
    if (!isDeepStrictEqual(task, await readCogSeedTaskByRequestIdStrict(uid, requestId))) return { state: 'unknown' };
    const sources = rows.filter(row => row.id === task.groupChatSourceMessageId);
    if (sources.length !== 1 || sources[0].deleted_at || typeof sources[0].from !== 'string'
      || !Array.isArray(sources[0].to) || !sources[0].to.includes(actorId)) return { state: 'unknown' };
    if (task.status === 'cancelled') return { state: 'stopped' };
    if (task.status === 'waiting_user') return { state: 'waiting' };
    if (task.status !== 'completed' && task.status !== 'failed') return { state: 'unknown' };
    const waitingReceipt = (row: GroupMessage) => row.terminal_status === 'waiting_input' || row.form != null || row.native_form_owner != null;
    const replies = rows.filter(row => row.turn_id === task.groupChatTurnId && row.from === actorId && row.turn_end === true
      && row.id && !row.deleted_at && !row.dispatch && (!task.groupChatRunId || row.run_id === task.groupChatRunId));
    // Waiting outputs may remain as real historical JSONL rows for this turn.
    // They are not competing terminal receipts; a later unique true terminal
    // still needs the native task's exact message/turn/source/actor evidence.
    const terminals = replies.filter(row => !waitingReceipt(row) && (row.terminal_status === undefined
      || ['completed', 'failed', 'cancelled'].includes(row.terminal_status)));
    if (terminals.length === 0) return { state: replies.some(waitingReceipt) ? 'waiting' : 'unknown' };
    if (terminals.length !== 1) return { state: 'unknown' };
    const reply = terminals[0];
    if (task.groupChatMessageId && task.groupChatMessageId !== reply.id) return { state: 'unknown' };
    const failed = !!reply.failure_kind || reply.terminal_status === 'failed';
    if (reply.terminal_status === 'cancelled' || (task.status === 'completed' && failed)
      || (task.status === 'failed' && !failed) || (!failed && (typeof reply.text !== 'string' || !reply.text.trim()))) return { state: 'unknown' };
    return { state: 'completed', event: {
      type: 'message', cid: task.conversationId, turn_id: task.groupChatTurnId,
      // This value comes ONLY from the twice-verified native task, not from
      // filling in a source missing on the stored JSONL reply.
      source_msg_id: task.groupChatSourceMessageId, turn_end: reply.turn_end, msg: reply,
    } };
  } catch {
    // Failure is uncertainty, never absence that authorizes a new identity.
    return { state: 'unknown' };
  }
};
