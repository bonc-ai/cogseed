import { randomUUID } from 'node:crypto';
import type { PersonalBotShellOutputInput, PersonalBotShellOutputResult } from '../../../shared/personal-bot-shell-output-contract';
import { hubSessionGeneration } from '../hub_account/tokens';
import { getActiveUserGeneration, getActiveUserId, hasActiveUser } from '../users';

const TTL_MS = 10 * 60 * 1000;
const MAX_BUFFERS = 32;
const MAX_FRAMES = 96;
const MAX_CHARACTERS = 32768;

type Frame = PersonalBotShellOutputResult['frames'][number];
type Buffer = {
  id: string;
  nextSequence: number;
  characters: number;
  expiresAt: number;
  truncated: boolean;
  frames: Frame[];
};

export interface ShellOutputAccount {
  localGeneration: number;
  hubGeneration: number;
}

export interface ShellOutputSource {
  runId: string;
  sourceMessageId: string;
}

export interface ShellOutputProducer extends ShellOutputSource {
  account: ShellOutputAccount;
  truncated: boolean;
}

// Keep raw output in Main memory. Access and timestamps belong to an exact
// execution source and an account lifecycle, never to a reused conversation.
const buffers = new Map<string, Buffer>();

export function captureShellOutputAccount(userId: string): ShellOutputAccount {
  return { localGeneration: getActiveUserGeneration(), hubGeneration: hubSessionGeneration(userId) };
}

export function isShellOutputAccountCurrent(userId: string, account: ShellOutputAccount): boolean {
  return hasActiveUser() && getActiveUserId() === userId
    && getActiveUserGeneration() === account.localGeneration
    && hubSessionGeneration(userId) === account.hubGeneration;
}

function keyFor(userId: string, cid: string, producer: Omit<ShellOutputProducer, 'truncated'>): string {
  return JSON.stringify([userId, cid, producer.runId, producer.sourceMessageId,
    producer.account.localGeneration, producer.account.hubGeneration]);
}

function removeExpired(now: number): void {
  for (const [key, buffer] of buffers) {
    if (buffer.expiresAt <= now) buffers.delete(key);
  }
}

export function recordShellOutput(userId: string, cid: string, producer: ShellOutputProducer, frame: Omit<Frame, 'sequence'>): void {
  if (!isShellOutputAccountCurrent(userId, producer.account) || (!frame.text && !producer.truncated)) return;
  const now = Date.now();
  removeExpired(now);
  const key = keyFor(userId, cid, producer);
  const buffer = buffers.get(key) ?? {
    id: randomUUID(), nextSequence: 1, characters: 0, expiresAt: 0, truncated: false, frames: [],
  };
  buffer.expiresAt = now + TTL_MS;
  buffer.truncated ||= producer.truncated;
  if (frame.text) {
    buffer.frames.push({ ...frame, sequence: buffer.nextSequence++ });
    buffer.characters += frame.text.length;
  }
  while (buffer.frames.length > MAX_FRAMES || buffer.characters > MAX_CHARACTERS) {
    buffer.characters -= buffer.frames.shift()!.text.length;
  }
  buffers.delete(key);
  buffers.set(key, buffer);
  if (buffers.size > MAX_BUFFERS) buffers.delete(buffers.keys().next().value!);
}

export async function readPersonalBotShellOutput(userId: string, input: PersonalBotShellOutputInput): Promise<PersonalBotShellOutputResult> {
  const account = captureShellOutputAccount(userId);
  const { readPersonalBotThreadSubmission } = await import('../personal_bot_thread_submission');
  const { readRun } = await import('../group_chat/run_store');
  let state: PersonalBotShellOutputResult['state'] = 'pending';
  const receipt = await readPersonalBotThreadSubmission(userId, input.requestId, async (submission, projectId) => {
    if (submission.cid !== input.cid || submission.target.assistantId !== input.assistantId
      || submission.target.spaceId !== input.spaceId) throw new Error('Shell output scope differs from the original submission');
    if (submission.claim?.state !== 'accepted') return;
    const run = await readRun(userId, input.cid, submission.claim.runId, projectId);
    if (run?.input_snapshot.personal_bot_owner_id && run.input_snapshot.personal_bot_owner_id !== input.assistantId) {
      throw new Error('Shell output run owner differs from the original submission');
    }
    if (run) state = run.status === 'running' ? 'running' : 'finished';
  });
  if (!isShellOutputAccountCurrent(userId, account)) throw new Error('Shell output account changed');
  removeExpired(Date.now());
  const claim = receipt?.claim;
  const buffer = claim?.state === 'accepted' ? buffers.get(keyFor(userId, input.cid, {
    account, runId: claim.runId, sourceMessageId: claim.messageId,
  })) : undefined;
  if (!buffer) return { state, cursor: null, frames: [], gap: Boolean(input.cursor), truncated: false };

  const last = buffer.nextSequence - 1;
  const requested = input.cursor;
  const reset = requested && (requested.bufferId !== buffer.id || requested.sequence > last);
  const after = reset ? 0 : requested?.sequence ?? 0;
  const gap = Boolean(reset) || after < (buffer.frames[0]?.sequence ?? 1) - 1;
  return {
    state, cursor: { bufferId: buffer.id, sequence: last }, gap, truncated: buffer.truncated,
    frames: buffer.frames.filter(frame => frame.sequence > after),
  };
}
