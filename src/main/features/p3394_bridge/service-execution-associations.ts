/** User-local original signed call ownership. Not a grant, outbox or scheduler.
 * Reserve host source/turn before prepare/enqueue; every uncertain attempted
 * native/wire dispatch remains parked across restart. Present bad bytes deny.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { userLocalRoot } from '../../paths';
import { genId12, readJson, writeJson, safeId } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { serviceDigest, publicServiceAgentId, type ServiceBotIdentity, type ServicePeerPin } from './service-identity';
import type { P3394Envelope } from './envelope';
import type { ServiceExecutionGrantReference } from './service-execution-grants';
import type { ServiceExecutionCallIdentity, ServiceExecutionTerminalProof, ServiceExecutionFailureProof } from '../a2a/service-execution-context';
export type ServiceCallState = 'reserved' | 'enqueue_unknown' | 'unknown' | 'waiting' | 'stopped' | 'failed' | 'completed' | 'response_unknown' | 'responded';
export interface ServiceCallAssociation {
  id: string; userId: string; call: ServiceExecutionCallIdentity;
  grantReference: ServiceExecutionGrantReference; pin: ServicePeerPin; target: ServiceBotIdentity;
  original: P3394Envelope; state: ServiceCallState;
  reference?: string; conversationId?: string; targetBotId?: string;
  outcome?: 'completed' | 'failed';
  proof?: ServiceExecutionTerminalProof | ServiceExecutionFailureProof; response?: P3394Envelope;
}
export interface ServiceAssociationLedger { version: 1; userId: string; calls: ServiceCallAssociation[] }
const callId = (wire: P3394Envelope) => serviceDigest([wire.sender.agent_id, wire.session_id, wire.task_id, wire.message_id, wire.idempotency_key]);
const assertUid = (uid: string) => { if (!uid || uid === '.' || uid === '..' || /[/\\\0]/.test(uid)) throw new Error('service_user_invalid'); };
export function serviceAssociationFile(uid: string): string { assertUid(uid); return path.join(userLocalRoot(uid), 'p3394', 'service-execution-associations.json'); }
function validate(uid: string, ledger: ServiceAssociationLedger): void {
  if (!ledger || ledger.version !== 1 || ledger.userId !== uid || !Array.isArray(ledger.calls)) throw new Error('service_association_invalid');
  const ids = new Set<string>();
  for (const row of ledger.calls) {
    if (!row || row.userId !== uid || !row.original || !row.original.task_id || !row.call || !row.pin || !row.target || !row.grantReference
      || row.id !== callId(row.original) || ids.has(row.id)
      || row.call.semanticDigest !== serviceDigest(row.original) || row.call.peerPublicAgentId !== row.original.sender.agent_id
      || row.call.localPublicAgentId !== row.original.recipients[0]?.agent_id || row.original.recipients.length !== 1
      || row.call.protocolSessionId !== row.original.session_id || row.call.protocolTaskId !== row.original.task_id
      || row.call.protocolMessageId !== row.original.message_id || row.call.idempotencyKey !== row.original.idempotency_key
      || row.call.peerPublicAgentId !== publicServiceAgentId(row.pin) || row.call.localPublicAgentId !== publicServiceAgentId(row.target)
      || !safeId(row.call.sourceMessageId) || !safeId(row.call.dispatchTurnId)
      || row.grantReference.pinId !== row.pin.id || row.grantReference.grantId !== row.original.extensions?.service_grant_id
      || row.grantReference.scopeDigest !== row.original.extensions?.service_scope_digest
      || !['reserved','enqueue_unknown','unknown','waiting','stopped','failed','completed','response_unknown','responded'].includes(row.state)
      || (row.reference !== undefined && (!row.reference || !row.conversationId || row.targetBotId !== row.target.botId))
      || (['completed','response_unknown','responded'].includes(row.state) && !row.proof)
      || (['response_unknown','responded'].includes(row.state) && !row.response)) throw new Error('service_association_invalid');
    ids.add(row.id);
    if (row.proof && (row.proof.reference !== row.reference || row.proof.targetBotId !== row.targetBotId
      || row.proof.conversationId !== row.conversationId || row.proof.sourceMessageId !== row.call.sourceMessageId
      || row.proof.dispatchTurnId !== row.call.dispatchTurnId || row.proof.requestId !== `req-groupchat-turn-${row.call.dispatchTurnId}`
      || row.proof.scopeDigest !== row.grantReference.scopeDigest || !row.proof.taskId || (row.outcome === 'failed'
        ? !('errorCode' in row.proof) || !row.proof.errorCode || !row.proof.terminalEventId
        : !row.proof.messageId || typeof row.proof.text !== 'string'))) throw new Error('service_association_proof_invalid');
    if (row.response && (row.response.reply_to !== row.original.message_id || row.response.session_id !== row.original.session_id
      || row.response.task_id !== row.original.task_id || row.response.sender.agent_id !== row.call.localPublicAgentId
      || row.response.recipients.length !== 1 || row.response.recipients[0].agent_id !== row.call.peerPublicAgentId
      || row.response.extensions?.service_result?.['grant_id'] !== row.grantReference.grantId
      || row.response.extensions?.service_result?.['scope_digest'] !== row.grantReference.scopeDigest)) throw new Error('service_association_response_invalid');
  }
}
export class P3394ServiceAssociationStore {
  private readonly fileFor: (uid: string) => string;
  private readonly assertCurrent: (uid: string) => void;
  constructor(deps: { fileFor?: (uid: string) => string; assertCurrent: (uid: string) => void }) {
    this.fileFor = deps.fileFor ?? serviceAssociationFile; this.assertCurrent = deps.assertCurrent;
  }
  private async load(uid: string, file: string): Promise<ServiceAssociationLedger> {
    try { await fs.stat(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, userId: uid, calls: [] }; throw error; }
    const ledger = await readJson<ServiceAssociationLedger>(file, { strict: true }); validate(uid, ledger); return ledger;
  }
  async read(uid: string): Promise<ServiceAssociationLedger> {
    assertUid(uid); this.assertCurrent(uid); const file = this.fileFor(uid);
    return fileEditLock(file).runExclusive(async () => { this.assertCurrent(uid); const ledger = await this.load(uid,file); this.assertCurrent(uid); return ledger; });
  }
  async update<T>(uid: string, change: (ledger: ServiceAssociationLedger) => T): Promise<T> {
    assertUid(uid); this.assertCurrent(uid); const file = this.fileFor(uid);
    return fileEditLock(file).runExclusive(async () => { this.assertCurrent(uid); const ledger = await this.load(uid,file); this.assertCurrent(uid);
      const result = change(ledger); validate(uid,ledger); await writeJson(file,ledger,() => { this.assertCurrent(uid); return true; }); return result; });
  }
  async reserve(uid: string, wire: P3394Envelope, pin: ServicePeerPin, target: ServiceBotIdentity, ref: ServiceExecutionGrantReference): Promise<{ row: ServiceCallAssociation; fresh: boolean }> {
    return this.update(uid, ledger => {
      const id = callId(wire), digest = serviceDigest(wire);
      const prior = ledger.calls.find(row => row.id === id || (row.call.peerPublicAgentId === wire.sender.agent_id
        && (row.call.protocolTaskId === wire.task_id || row.call.protocolMessageId === wire.message_id || row.call.idempotencyKey === wire.idempotency_key)));
      if (prior) {
        if (prior.id !== id || prior.call.semanticDigest !== digest || serviceDigest(prior.pin) !== serviceDigest(pin)
          || serviceDigest(prior.target) !== serviceDigest(target) || serviceDigest(prior.grantReference) !== serviceDigest(ref)) throw new Error('service_call_conflict');
        return { row: prior, fresh: false };
      }
      const row: ServiceCallAssociation = { id, userId: uid, original: structuredClone(wire), pin: structuredClone(pin), target: structuredClone(target), grantReference: { ...ref }, state: 'reserved',
        call: { peerPublicAgentId: wire.sender.agent_id, localPublicAgentId: wire.recipients[0].agent_id,
          protocolSessionId: wire.session_id, protocolTaskId: wire.task_id!, protocolMessageId: wire.message_id, idempotencyKey: wire.idempotency_key,
          semanticDigest: digest, sourceMessageId: genId12(), dispatchTurnId: genId12() } };
      ledger.calls.push(row); return { row, fresh: true };
    });
  }
}
