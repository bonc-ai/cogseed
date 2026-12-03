import { createHash } from 'node:crypto';

import { getMessages } from '../chats';
import { isRecallConversationMessage } from './conversation-message-policy';
import { readRecallCaptureSettings } from './capture-settings';
import {
  countRecallCapturesForDay,
  saveNewRecallCapture,
  scheduleAdmittedRecallCapture,
} from './capture-service';
import { screenRecallCaptureValue } from './capture-value-screening';

export interface AdmitConversationTurnCaptureInput {
  userId: string;
  conversationId: string;
  runId: string;
  terminalMessageId: string;
}

export type ConversationTurnCaptureAdmission =
  | { status: 'queued'; captureId: string }
  | { status: 'skipped'; reason:
      | 'disabled'
      | 'trivial_exchange'
      | 'already_saved'
      | 'budget_deferred'
      | 'source_unavailable'
      | 'not_completed' };

const TURN_CAPTURE_DAILY_LIMIT = 20;

export async function admitConversationTurnCapture(
  input: AdmitConversationTurnCaptureInput,
): Promise<ConversationTurnCaptureAdmission> {
  const settings = await readRecallCaptureSettings(input.userId);
  if (!settings.enabled) return { status: 'skipped', reason: 'disabled' };

  const raw = await getMessages(input.userId, input.conversationId, 500);
  const terminal = raw.find(message => message.id === input.terminalMessageId);
  if (!terminal || !isRecallConversationMessage(terminal)) {
    return { status: 'skipped', reason: 'source_unavailable' };
  }
  if (terminal.from === 'user'
    || (terminal.terminal_status && terminal.terminal_status !== 'completed')) {
    return { status: 'skipped', reason: 'not_completed' };
  }

  const messages = raw.filter(isRecallConversationMessage);
  const terminalIndex = messages.findIndex(message => message.id === input.terminalMessageId);
  if (terminalIndex < 0) return { status: 'skipped', reason: 'source_unavailable' };

  let start = -1;
  let screening: ReturnType<typeof screenRecallCaptureValue> | undefined;
  for (let index = terminalIndex; index >= 0; index -= 1) {
    const slice = messages.slice(index, terminalIndex + 1);
    const candidateScreening = screenRecallCaptureValue(slice.map(message => ({
      role: message.from === 'user' ? 'user' as const : 'assistant' as const,
      text: message.text,
    })));
    if (candidateScreening.eligible) {
      start = index;
      screening = candidateScreening;
      break;
    }
  }
  if (start < 0 || !screening) return { status: 'skipped', reason: 'trivial_exchange' };

  const selected = messages.slice(start, terminalIndex + 1);
  if (selected.some(message => (message.cognition_save_receipts?.length || 0) > 0)) {
    return { status: 'skipped', reason: 'already_saved' };
  }

  const day = new Date().toISOString().slice(0, 10);
  if (await countRecallCapturesForDay(input.userId, 'turn', day) >= TURN_CAPTURE_DAILY_LIMIT) {
    return { status: 'skipped', reason: 'budget_deferred' };
  }

  const id = `capture-turn-${createHash('sha256')
    .update(JSON.stringify([
      input.conversationId,
      input.runId,
      input.terminalMessageId,
      selected.map(message => message.id),
    ]))
    .digest('hex')
    .slice(0, 32)}`;
  const now = new Date().toISOString();
  const saved = await saveNewRecallCapture(input.userId, {
    schemaVersion: 1,
    taxonomyVersion: 2,
    ownerId: input.userId,
    id,
    conversationId: input.conversationId,
    terminalRunId: input.runId,
    anchorMessageId: selected[0].id,
    messageIds: selected.map(message => message.id),
    status: 'queued',
    visibility: 'internal',
    screeningStatus: 'pending',
    screeningSignals: screening.signals,
    executionPolicy: 'turn',
    reviewDay: day,
    attempt: 1,
    candidateIds: [],
    createdAt: now,
    updatedAt: now,
  });
  await scheduleAdmittedRecallCapture(input.userId, saved.id);
  return { status: 'queued', captureId: saved.id };
}