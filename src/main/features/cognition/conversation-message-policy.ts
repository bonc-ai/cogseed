import type { GroupMessage } from '../group_chat/visibility';

const INTERNAL_MESSAGE_SENDERS = new Set(['system', 'tool', 'process']);

export function isRecallAssistantMessage(message: Pick<GroupMessage, 'from'>): boolean {
  const sender = String(message.from || '').trim().toLocaleLowerCase();
  return Boolean(sender) && sender !== 'user' && !INTERNAL_MESSAGE_SENDERS.has(sender);
}

/** Older replies may omit terminal_status. Explicit negative evidence
 * always wins, including a form whose submitted flag changed later. */
export interface RecallMessageState {
  from?: string;
  deleted_at?: string;
  failure_kind?: string;
  failure_code?: string;
  terminal_status?: string;
  system_kind?: string;
  dispatch?: unknown;
  form?: unknown;
}

export function isInterruptedRecallReply(message: RecallMessageState): boolean {
  return Boolean(message.failure_kind || message.failure_code || message.system_kind === 'reply_interrupted'
    || message.terminal_status === 'cancelled' || message.terminal_status === 'failed');
}

export function isRecallResultMessage(message: RecallMessageState): boolean {
  return !message.deleted_at && !message.dispatch && !message.system_kind && !message.form
    && !isInterruptedRecallReply(message)
    && (message.terminal_status === undefined || message.terminal_status === 'completed')
    && isRecallAssistantMessage({ from: message.from || '' });
}

export function isRecallConversationMessage(message: GroupMessage): boolean {
  if (typeof message.text !== 'string' || !message.text.trim()) return false;
  if (message.from !== 'user') return isRecallResultMessage(message);
  return !message.deleted_at && !message.dispatch && !message.system_kind && !message.failure_kind;
}
