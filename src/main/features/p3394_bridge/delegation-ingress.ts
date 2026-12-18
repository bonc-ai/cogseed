/** Known one-way delegation traffic may never fall back to new conversation
 * execution. Dependencies are the existing cloud mapping, retained outbox and
 * kernel/consumer; outbox ownership is reconciliation evidence, not identity. */
import type { P3394Envelope } from './envelope';
import type { PersonalBotDelegation } from '../personal_bot_delegation';
import type { P3394OutboxRecord } from './outbound-outbox';
import type { P3394ChannelListenerResult } from './channel-adapter';

export async function consumeDelegationIngress(userId: string, envelope: P3394Envelope, deps: {
  find(userId: string, peer: string, task: string): Promise<PersonalBotDelegation | null>;
  /** Peer-independent lookup used only to reject a task claimed by another peer. */
  findByWire?(userId: string, task: string, sessionId: string): Promise<PersonalBotDelegation | null>;
  records(): P3394OutboxRecord[];
  admit(envelope: P3394Envelope): P3394ChannelListenerResult;
  consume(userId: string, envelope: P3394Envelope): Promise<boolean>;
  assertCurrent(): void;
}): Promise<P3394ChannelListenerResult | null> {
  const reject = (reason: string) => ({ ok: false, error: { message: reason } });
  deps.assertCurrent();
  if (!envelope.task_id) return null;
  let binding: PersonalBotDelegation | null;
  let owned: boolean;
  try {
    binding = await deps.find(userId, envelope.sender.agent_id, envelope.task_id);
    deps.assertCurrent();
    owned = deps.records().some(record => record.delegationBinding?.uid === userId && record.peer === envelope.sender.agent_id && record.envelope.task_id === envelope.task_id);
  } catch { deps.assertCurrent(); return reject('p3394_delegation_reconciliation_required'); }
  if (!binding && !owned) {
    if (deps.findByWire && envelope.reply_to) {
      try {
        const other = await deps.findByWire(userId, envelope.task_id, envelope.session_id);
        deps.assertCurrent();
        if (other && other.peerId !== envelope.sender.agent_id) return reject('p3394_delegation_peer_mismatch');
      } catch {
        deps.assertCurrent();
        return reject('p3394_delegation_reconciliation_required');
      }
    }
    return null;
  }
  if (!binding || !binding.protocolMessageId || envelope.session_id !== binding.protocolSessionId
    || envelope.reply_to !== binding.protocolMessageId || envelope.recipients.length !== 1
    || envelope.recipients[0].agent_id !== binding.protocolSenderId) return reject('p3394_delegation_wire_mismatch');
  deps.assertCurrent();
  const admitted = deps.admit(envelope);
  if (!admitted.ok) return admitted;
  deps.assertCurrent();
  const consumed = await deps.consume(userId, envelope);
  deps.assertCurrent();
  return consumed ? { ok: true } : reject('p3394_delegation_binding_changed');
}
