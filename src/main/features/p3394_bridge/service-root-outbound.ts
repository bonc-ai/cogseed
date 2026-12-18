/** Personal BOT root service tools. Native run/task/SDK proof owns the caller;
 * model input selects only an existing signed grant and message. The existing
 * hub/outbox owns transport. No new execution, grant, scheduler or settlement.
 * Same-call retained wires never authorize resending. Only a real retained
 * exact terminal may restore evidence; otherwise they park for reconciliation.
 */
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AgentTool, ToolContext, ToolResult } from '#core-agent';
import { userLocalRoot } from '../../paths';
import { fileEditLock } from '../../util/locks';
import { createReadInputProof } from '../../util/read-input-proof';
import { DEFAULT_INLINE_RESULT_TOKENS, wrapToolWithCap } from '../../util/tool-result-cap';
import { captureSessionAccountGuard, toolResultsDirForSession, verifyStoredToolInvocation } from '../../model/core-agent/session-store';
import { capturePersonalBotRootCognition } from '../personal_bot_collaboration';
import { buildGmemberSessionId } from '../group_chat/state';
import { readCogSeedTask, readCogSeedTaskByRequestIdStrict } from '../cogseed_backend/task-store';
import { cogseedRequestClaimFile, cogseedTaskFile } from '../cogseed_backend/paths';
import { currentHubIdentity, isHubIdentityCurrent } from '../hub_account/transport';
import { SERVICE_EXECUTION_CAPABILITY, getServicePeerPin, listOutboundServiceExecutionGrantReferences, readOutboundServiceExecutionGrant,
  type ServiceExecutionGrantReference } from '../contacts/service-authorizations';
import { createServiceSendAdmission } from './service-admission';
import { captureServiceRemoteConnection } from './remote-nodes';
import { sessionFor } from './session-store';
import { captureP3394WorkspaceScope } from './workspace-scope';
import { publicServiceAgentId, serviceDigest } from './service-identity';
import { outboxListRecords, foregroundReplyMatches, type P3394ServiceExecutionBinding } from './outbound-outbox';
import { getP3394OutboundHub } from './app-wiring';
import type { P3394Envelope } from './envelope';

export interface PersonalBotServiceHost {
  uid: string; cid: string; actorId: string; runId: string; turnId: string;
  sourceMessageId: string; observedTaskId: string; rootTaskId: string;
}
const sendName = 'p3394_service_send';
const present = (value: unknown, max = 512): value is string => typeof value === 'string' && value.length > 0
  && value.length <= max && value === value.trim() && !/[\x00-\x1f]/.test(value);
function result(status: string, data: Record<string, unknown> = {}, isError = true): ToolResult {
  return { isError, content: JSON.stringify({ status, ...data }) };
}
/** One strict classification for live and retained replies. Correlation is
 * rechecked here; signature authentication/retention belongs to the host hub. */
function terminalEvidence(reply: P3394Envelope, original: P3394Envelope, peer: string): ToolResult {
  const terminal = reply.extensions?.service_result as Record<string, unknown> | undefined;
  if (!terminal || terminal.grant_id !== original.extensions?.service_grant_id || terminal.scope_digest !== original.extensions?.service_scope_digest
    || !foregroundReplyMatches(reply.performative === 'error' ? { ...reply, performative: 'response' } : reply, original, peer)
    || (terminal.status !== 'completed' && terminal.status !== 'failed')
    || (terminal.status === 'failed') !== (reply.performative === 'error')) return result('unknown', { code: 'E_SERVICE_TERMINAL_UNPROVEN' });
  const text = reply.payload.parts.map(part => part.text).join('\n').trim();
  if (terminal.status === 'failed') return result('remote_failed', { remoteStatus: 'failed', rootMustReview: true, text, messageId: reply.message_id });
  return result('evidence', { remoteStatus: 'completed', rootMustReview: true, text, messageId: reply.message_id }, false);
}
function selection(input: Record<string, unknown>): ServiceExecutionGrantReference & { message: string } {
  if (Object.keys(input).some(key => !['pinId', 'grantId', 'scopeDigest', 'message', 'goal'].includes(key))
    || !present(input.pinId) || !present(input.grantId) || typeof input.scopeDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.scopeDigest)
    || typeof input.message !== 'string' || !input.message.trim() || input.message.length > 20_000
    || (input.goal !== undefined && (typeof input.goal !== 'string' || input.goal.length > 200))) throw new Error('service_selection_invalid');
  return { pinId: input.pinId, grantId: input.grantId, scopeDigest: input.scopeDigest, message: input.message };
}

export function buildPersonalBotServiceTools(host: Readonly<PersonalBotServiceHost>): AgentTool[] {
  const owner = Object.freeze({ ...host });
  // Keep the original generation, including away/back to the same uid. Never
  // obtain a fresh lease on behalf of an already-exposed old tool instance.
  const account = captureSessionAccountGuard(owner.uid);
  const scope = currentHubIdentity(owner.uid);
  const sessionId = buildGmemberSessionId(owner.cid, owner.actorId);

  async function capture(ctx: ToolContext, toolName: string) {
    account();
    if (!scope || !isHubIdentityCurrent(owner.uid, scope)) throw new Error('service_account_changed');
    if (!Object.values(owner).every(value => present(value))) throw new Error('service_root_unavailable');
    const raw = ctx.invocation;
    if (!raw || raw.toolName !== toolName || raw.sessionId !== sessionId || !present(raw.toolUseId, 256)
      || !Number.isSafeInteger(raw.turnId) || raw.turnId! <= 0) throw new Error('service_invocation_required');
    const invocation = Object.freeze({ sessionId: raw.sessionId, turnId: raw.turnId!, toolUseId: raw.toolUseId, toolName });
    verifyStoredToolInvocation(owner.uid, invocation);
    const root = await capturePersonalBotRootCognition(owner.uid, owner.cid, {
      actorId: owner.actorId, runId: owner.runId, turnId: owner.turnId, sessionId: invocation.sessionId,
    });
    account(); root();
    const requestId = `req-groupchat-turn-${owner.turnId}`;
    const proof = createReadInputProof();
    proof.file(cogseedRequestClaimFile(owner.uid, requestId));
    proof.file(cogseedTaskFile(owner.uid, owner.observedTaskId));
    proof.file(cogseedTaskFile(owner.uid, owner.rootTaskId));
    const task = await readCogSeedTaskByRequestIdStrict(owner.uid, requestId);
    if (!task || task.taskId !== owner.observedTaskId || task.ownerId !== owner.uid || task.requestId !== requestId
      || task.status !== 'running' || task.archivedAt || task.executionKind !== 'group-chat'
      || task.conversationId !== owner.cid || task.groupChatRunId !== owner.runId || task.groupChatTurnId !== owner.turnId
      || task.groupChatSourceMessageId !== owner.sourceMessageId || task.groupChatActorKind !== 'agent'
      || task.agentId !== owner.actorId || task.parentTaskId !== owner.rootTaskId) throw new Error('service_native_task_unavailable');
    const nativeRoot = await readCogSeedTask(owner.uid, owner.rootTaskId);
    if (!nativeRoot || nativeRoot.ownerId !== owner.uid || nativeRoot.parentTaskId || nativeRoot.archivedAt || nativeRoot.status !== 'running'
      || nativeRoot.executionKind !== 'group-chat' || nativeRoot.conversationId !== owner.cid || nativeRoot.groupChatRunId !== owner.runId) throw new Error('service_native_root_unavailable');
    proof.file(cogseedRequestClaimFile(owner.uid, nativeRoot.requestId));
    if (!isDeepStrictEqual(nativeRoot, await readCogSeedTaskByRequestIdStrict(owner.uid, nativeRoot.requestId))) throw new Error('service_native_root_unavailable');
    const assertCurrent = () => {
      account(); root(); proof.assertCurrent(); verifyStoredToolInvocation(owner.uid, invocation);
      if (ctx.signal?.aborted) throw new Error('service_call_aborted');
      if (!isHubIdentityCurrent(owner.uid, scope)) throw new Error('service_account_changed');
    };
    assertCurrent();
    const callerPublicAgentId = publicServiceAgentId({ accountId: scope.accountId, botId: owner.actorId, applicationId: 'cogseed' });
    // Canonical tuple retains the actual SDK session/turn/toolUseId without
    // claiming that any of them is a native Runtime executionId.
    const callId = JSON.stringify([invocation.sessionId, invocation.turnId, invocation.toolUseId]);
    if (!present(callId)) throw new Error('service_invocation_required');
    return { assertCurrent, requestId, callerPublicAgentId, callId };
  }

  const discover: AgentTool = {
    name: 'p3394_services',
    description: 'List existing owner-signed service execution grant references available to this root assistant. Select the exact pinId, grantId and scopeDigest; discovery creates no permission.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async execute(input, ctx) {
      try {
        if (Object.keys(input).length) throw new Error('service_selection_invalid');
        const proof = await capture(ctx, 'p3394_services');
        const refs = await listOutboundServiceExecutionGrantReferences(owner.uid, owner.actorId, SERVICE_EXECUTION_CAPABILITY, proof.assertCurrent);
        const services = [];
        for (const ref of refs) {
          const receipt = await readOutboundServiceExecutionGrant(owner.uid, ref, owner.actorId, SERVICE_EXECUTION_CAPABILITY, proof.assertCurrent);
          const pin = await getServicePeerPin(owner.uid, ref.pinId); proof.assertCurrent();
          if (!receipt || !pin) continue;
          services.push({ ...ref, serviceId: publicServiceAgentId(pin), botId: pin.botId, accountId: pin.accountId, applicationId: pin.applicationId,
            capability: receipt.grant.capability, expiresAt: receipt.grant.expiresAt });
        }
        proof.assertCurrent();
        return result('available', { services }, false);
      } catch { return result('unavailable', { code: 'E_SERVICE_ROOT_UNAVAILABLE' }); }
    },
  };
  const send: AgentTool = {
    name: sendName,
    description: 'Request evidence from one existing owner-signed service grant. Supply exact pinId, grantId, scopeDigest and message. Review returned evidence yourself; a remote reply never completes your root task. Unknown calls must not be resent.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['pinId', 'grantId', 'scopeDigest', 'message'], properties: {
      pinId: { type: 'string' }, grantId: { type: 'string' }, scopeDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      message: { type: 'string', minLength: 1, maxLength: 20_000 },
    } },
    async execute(input, ctx) {
      let dispatched = false;
      let handedToHub = false;
      try {
        const selected = selection(input), proof = await capture(ctx, sendName);
        const lockKey = path.join(userLocalRoot(owner.uid), 'p3394-service-calls', serviceDigest([proof.requestId, proof.callId]));
        return await fileEditLock(lockKey).runExclusive(async () => {
          proof.assertCurrent();
          const receipt = await readOutboundServiceExecutionGrant(owner.uid, selected, owner.actorId, SERVICE_EXECUTION_CAPABILITY, proof.assertCurrent);
          if (!receipt) throw new Error('service_exact_grant_unavailable');
          const pin = await getServicePeerPin(owner.uid, selected.pinId); proof.assertCurrent();
          if (!pin || receipt.grant.issuerAccountId !== pin.accountId || receipt.grant.targetBotId !== pin.botId) throw new Error('service_pin_unavailable');
          const connection = captureServiceRemoteConnection(owner.uid, pin, proof.assertCurrent);
          const peer = publicServiceAgentId(pin);
          const binding: P3394ServiceExecutionBinding = { version: 1, uid: owner.uid, cid: owner.cid, actorId: owner.actorId,
            nativeTaskId: owner.observedTaskId, rootTaskId: owner.rootTaskId, requestId: proof.requestId, sourceMessageId: owner.sourceMessageId,
            turnId: owner.turnId, callId: proof.callId, grantId: selected.grantId, scopeDigest: selected.scopeDigest, direction: 'request' };
          const wireKey = serviceDigest([owner.uid, owner.cid, owner.actorId, proof.requestId, proof.callId]);
          // Retained wire always precedes session allocation. A broken/changed
          // session map must not rebind or repair an unknown original call.
          let records: ReturnType<typeof outboxListRecords>;
          try { records = outboxListRecords(); }
          catch {
            // The owning strict reader may reject invalid/foreign terminal
            // bytes before classification. Preserve that uncertainty; never
            // treat a read barrier as absence permitting a replacement send.
            proof.assertCurrent(); connection.assertCurrent();
            return result('unknown', { code: 'E_SERVICE_RECONCILIATION_REQUIRED' });
          }
          const prior = records.filter(row => row.message_id === 'msg-svc-' + wireKey
            || row.serviceBinding?.uid === owner.uid && row.serviceBinding.requestId === proof.requestId && row.serviceBinding.callId === proof.callId);
          proof.assertCurrent(); connection.assertCurrent();
          const workspace = await captureP3394WorkspaceScope(owner.uid, owner.cid);
          proof.assertCurrent(); connection.assertCurrent(); workspace?.assertCurrent();
          const legacyGoal = prior[0]?.envelope.extensions?.goal;
          const envelope: P3394Envelope = { spec_version: 'p3394/1.0',
            session_id: prior.length ? prior[0].envelope.session_id : sessionFor(
              JSON.stringify(['service', owner.uid, workspace?.key ?? owner.cid, proof.callerPublicAgentId, selected.grantId, selected.scopeDigest]), peer),
            message_id: 'msg-svc-' + wireKey, task_id: 'tsk-svc-' + wireKey, idempotency_key: 'svc-' + wireKey,
            kind: 'task', performative: 'request', role: 'requester', sender: { agent_id: proof.callerPublicAgentId }, recipients: [{ agent_id: peer }],
            payload: { parts: [{ type: 'text', text: selected.message }] }, extensions: { service_capability: SERVICE_EXECUTION_CAPABILITY,
              service_grant_id: selected.grantId, service_scope_digest: selected.scopeDigest, ...(typeof legacyGoal === 'string' ? { goal: legacyGoal } : {}) } };
          // Inspect all original call associations before admission or sending.
          // A newer scope/message cannot replace an uncertain original wire.
          if (prior.some(row => row.peer !== peer || !isDeepStrictEqual(row.serviceBinding, binding) || !isDeepStrictEqual(row.envelope, envelope))) {
            return result('conflict', { code: 'E_SERVICE_ORIGINAL_CALL_CONFLICT' });
          }
          if (prior.length) {
            const retained = prior[0].serviceTerminal;
            // Pin/connection reads awaited after the first receipt snapshot.
            // Restoring evidence must retain the SAME still-live exact grant.
            const currentReceipt = await readOutboundServiceExecutionGrant(owner.uid, selected, owner.actorId, SERVICE_EXECUTION_CAPABILITY, proof.assertCurrent);
            proof.assertCurrent(); connection.assertCurrent();
            if (!isDeepStrictEqual(currentReceipt, receipt)) return result('unavailable', { code: 'E_SERVICE_EXACT_GRANT_CHANGED' });
            if (retained?.version === 1 && typeof retained.text === 'string'
              && retained.text === retained.envelope.payload.parts.map(part => part.text).join('\n').trim()) {
              return terminalEvidence(retained.envelope, envelope, peer);
            }
            return result('unknown', { code: 'E_SERVICE_RECONCILIATION_REQUIRED', messageId: envelope.message_id });
          }
          const admission = createServiceSendAdmission(owner.uid, async () => {
            proof.assertCurrent(); connection.assertCurrent();
            return { callerBotId: owner.actorId, callerPublicAgentId: proof.callerPublicAgentId, rootTaskId: owner.rootTaskId,
              isCurrent: () => { proof.assertCurrent(); connection.assertCurrent(); return true; } };
          });
          const admitted = await admission.admit({ pinId: selected.pinId, capability: SERVICE_EXECUTION_CAPABILITY, envelope, bearerToken: connection.bearerToken });
          const hub = getP3394OutboundHub(); if (!hub) throw new Error('service_hub_unavailable');
          const assertCurrent = () => { proof.assertCurrent(); connection.assertCurrent(); workspace?.assertCurrent(); };
          const authorize = async () => { assertCurrent(); await admitted.authorize(); assertCurrent(); };
          await authorize();
          const options = { signal: ctx.signal, serviceDelivery: {
            uid: owner.uid, pin: admitted.pin, serviceBinding: binding, dial: admitted.dial, authorize,
          }, onDispatched: () => { dispatched = true; ctx.onDispatched?.(); } };
          handedToHub = true;
          const reply = await hub.sendAndWait(peer, envelope, undefined, options);
          await authorize();
          if (reply.kind === 'background' || reply.background) return result('unknown', { code: 'E_SERVICE_TERMINAL_UNPROVEN' });
          return terminalEvidence(reply.envelope, envelope, peer);
        });
      } catch (error) {
        // No private transport/config/grant bytes or error messages reach the
        // model. Any dispatched/uncertain attempt is evidence to reconcile.
        const phase = (error as { deliveryPhase?: unknown })?.deliveryPhase;
        const unknown = phase === 'uncertain' || phase !== 'pre_send' && (dispatched || handedToHub);
        return result(unknown ? 'unknown' : 'unavailable', { code: unknown ? 'E_SERVICE_OUTCOME_UNKNOWN' : 'E_SERVICE_SEND_UNAVAILABLE' });
      }
    },
  };
  return [discover, send].map(tool => wrapToolWithCap(tool, { maxInlineTokens: DEFAULT_INLINE_RESULT_TOKENS,
    toolResultsDir: toolResultsDirForSession(owner.uid, sessionId) }));
}
