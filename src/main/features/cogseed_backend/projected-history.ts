/**
 * Read-only compatibility for UI history pages, after the conversation read is
 * authorized. Never used by raw readers, model visibility, or transcript code.
 *
 * A legacy native trail needs a raw start AND one unambiguous server task with
 * the same owner, conversation, actor and exact projected execution/continuation
 * turn. Prefixes, timestamps and reply similarity are not provenance. Metadata
 * is fetched once for the page; no event logs or transcripts are scanned. Failed
 * linkage or malformed records leave the original DTO untouched.
 */
import { projectFormContinuation } from '../group_chat/form-continuation';
import { createLogger } from '../../logger';
import { listCogSeedTasks } from './task-store';
import { groupChatProcessDataForProjection } from './group-chat-projection';
import type { CogSeedTaskEventType, CogSeedTaskRecord } from './types';

const log = createLogger('cogseed-backend:projected-history');
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function legacyTrail(value: unknown): value is Record<string, unknown>[] {
  if (!Array.isArray(value) || !value.length) return false;
  return value.every(item => record(item)
    && (item.type === 'event' || item.type === 'progress')
    && (item.type !== 'progress' || typeof item.text === 'string')
    && (item.type !== 'event' || record(item.event))
    && (item.event === undefined || (record(item.event) && typeof item.event.stream === 'string'
      && (item.event.data === undefined || record(item.event.data)))))
    && value.some(item => item.type === 'event' && item.event?.stream === 'task.started');
}

function matchesTurn(task: CogSeedTaskRecord, turnId: string): boolean {
  const base = task.executionId || task.taskId;
  if (turnId === base) return true;
  return [...(task.resumeRequestIds || []), ...(task.lastResumeRequestId ? [task.lastResumeRequestId] : [])]
    .some(id => typeof id === 'string' && turnId === `${base}-${id}`);
}

export async function enrichProjectedHistory<T>(userId: string, conversationId: string, history: T[]): Promise<T[]> {
  history = await Promise.all(history.map(message => projectFormContinuation(userId, conversationId, message)));
  const candidates = history.filter(message => record(message)
    && typeof message.from === 'string' && typeof message.turn_id === 'string' && legacyTrail(message.process));
  if (!candidates.length) return history;
  let tasks: CogSeedTaskRecord[];
  try { tasks = await listCogSeedTasks(userId); }
  catch {
    log.warn('Native history linkage unavailable; preserving the original UI page');
    return history;
  }
  return history.map(message => {
    if (!record(message) || !candidates.includes(message) || !legacyTrail(message.process)) return message;
    const matches = tasks.filter(task => task.ownerId === userId && task.conversationId === conversationId
      && task.agentId === message.from && matchesTurn(task, String(message.turn_id)));
    if (matches.length !== 1) return message;
    const task = matches[0];
    if (task.executionKind !== 'cogseed-native' || task.localCli
      || (message.run_id !== undefined && message.run_id !== task.groupChatRunId)) return message;
    const process: Record<string, unknown>[] = [];
    let partial = '';
    const flushReply = () => {
      // Similarity is used only AFTER native provenance is established, to
      // avoid repeating delivered text. Undelivered partial replies survive
      // failure/cancellation as one segment instead of token-sized operations.
      if (partial && !(typeof message.text === 'string' && message.text.includes(partial))) {
        process.push({ type: 'progress', text: partial });
      }
      partial = '';
    };
    for (const item of message.process) {
      if (item.type === 'progress' && Object.keys(item).every(key => key === 'type' || key === 'text')) {
        partial += item.text;
        continue;
      }
      flushReply();
      const event = item.event;
      if (item.type === 'event' && record(event) && String(event.stream).startsWith('task.')) {
        process.push(groupChatProcessDataForProjection(event.stream as CogSeedTaskEventType,
          record(event.data) ? event.data : {}));
      } else process.push(item);
    }
    flushReply();
    return { ...message, process } as T;
  });
}
