/** Host-only service admission. No sending, model/tool caller ids or new
 * dispatch path. Parent integration must use list/admit plus authorize at the
 * existing send choke point (including after dial and before durable writes). */
import { currentHubIdentity, isHubIdentityCurrent } from '../hub_account/transport';
import {
  getServicePeerPin, hasOutboundServiceGrant, listOutboundServiceExecutionGrantReferences, listServicePeerPins,
  localServiceSigningKey, readOutboundServiceExecutionGrant, SERVICE_EXECUTION_CAPABILITY,
} from '../contacts/service-authorizations';
import { publicServiceAgentId, signServiceEnvelope, signServiceChallenge, verifyServiceEnvelope, serviceDigest, SERVICE_PROOF_MAX_AGE_MS, type ServiceEnvelopeProof, type ServicePeerPin } from './service-identity';
import type { P3394Envelope } from './envelope';
import type { P3394HttpChannelOptions, P3394HttpDialConfig } from './http-channel';
import type { P3394ChannelAuthentication } from './channel-adapter';

export interface ServiceHostExecution {
  callerBotId: string;
  /** Host precomputes this from its real account/BOT/application, never model fields. */
  callerPublicAgentId: string;
  rootTaskId: string;
  /** Captured from the native task/account lifecycle, never from model input. */
  isCurrent(): boolean;
}
export function createServiceSendAdmission(userId: string, resolveHostExecution: () => Promise<ServiceHostExecution>) {
  async function host() {
    const scope = currentHubIdentity(userId);
    const execution = await resolveHostExecution();
    if (!scope || !isHubIdentityCurrent(userId, scope) || !execution?.callerBotId || !execution.rootTaskId || !execution.isCurrent()
      || execution.callerPublicAgentId !== publicServiceAgentId({ accountId: scope.accountId, botId: execution.callerBotId, applicationId: 'cogseed' })) throw new Error('service_host_execution_required');
    return { execution, scope };
  }
  return {
    async list(capability: string): Promise<ServicePeerPin[]> {
      const { execution, scope } = await host();
      const callerBotId = execution.callerBotId;
      const assertCurrent = () => {
        if (!isHubIdentityCurrent(userId, scope) || !execution.isCurrent()) throw new Error('service_host_execution_changed');
      };
      assertCurrent();
      const pins = await listServicePeerPins(userId);
      assertCurrent();
      if (capability === SERVICE_EXECUTION_CAPABILITY) {
        const refs = await listOutboundServiceExecutionGrantReferences(userId, callerBotId, capability, assertCurrent);
        assertCurrent();
        const eligiblePinIds = new Set(refs.map(ref => ref.pinId));
        return pins.filter(pin => eligiblePinIds.has(pin.id));
      }
      const eligible: ServicePeerPin[] = [];
      for (const pin of pins) if (await hasOutboundServiceGrant(userId, pin.id, callerBotId, capability)) eligible.push(pin);
      assertCurrent();
      return eligible;
    },
    async admit(input: { pinId: string; capability: string; envelope: P3394Envelope; bearerToken: string }): Promise<{
      callerBotId: string; callerPublicAgentId: string; targetPublicAgentId: string; rootTaskId: string; pin: ServicePeerPin;
      authorize(): Promise<void>;
      dial: P3394HttpDialConfig;
    }> {
      const { execution, scope } = await host();
      const pin = await getServicePeerPin(userId, input.pinId);
      if (!pin || !input.bearerToken) throw new Error('service_pin_unavailable');
      // Snapshot caller/root and wire bytes, not a mutable model-owned object.
      const callerBotId = execution.callerBotId;
      const callerPublicAgentId = execution.callerPublicAgentId;
      const targetPublicAgentId = publicServiceAgentId(pin);
      const rootTaskId = execution.rootTaskId;
      const digest = serviceDigest(input.envelope);
      const authorize = async () => {
        const live = await host();
        if (!execution.isCurrent() || !isHubIdentityCurrent(userId, scope) || live.execution.callerBotId !== callerBotId || live.execution.rootTaskId !== rootTaskId || live.execution.callerPublicAgentId !== callerPublicAgentId
          || input.envelope.sender.agent_id !== callerPublicAgentId || input.envelope.recipients.length !== 1 || input.envelope.recipients[0].agent_id !== targetPublicAgentId
          || input.envelope.extensions?.service_capability !== input.capability || serviceDigest(input.envelope) !== digest) throw new Error('service_host_execution_changed');
        const currentPin = await getServicePeerPin(userId, pin.id);
        const currentHost = () => {
          if (!isHubIdentityCurrent(userId, scope) || !execution.isCurrent() || !live.execution.isCurrent()) throw new Error('service_host_execution_changed');
        };
        const exactGrant = input.capability === SERVICE_EXECUTION_CAPABILITY
          ? await readOutboundServiceExecutionGrant(userId, {
            pinId: pin.id,
            grantId: typeof input.envelope.extensions?.service_grant_id === 'string' ? input.envelope.extensions.service_grant_id : '',
            scopeDigest: typeof input.envelope.extensions?.service_scope_digest === 'string' ? input.envelope.extensions.service_scope_digest : '',
          }, callerBotId, input.capability, currentHost)
          : await hasOutboundServiceGrant(userId, pin.id, callerBotId, input.capability);
        if (!currentPin || currentPin.publicKey !== pin.publicKey || currentPin.applicationId !== pin.applicationId
          || !exactGrant) throw new Error('service_not_authorized');
        if (!isHubIdentityCurrent(userId, scope) || !execution.isCurrent() || !live.execution.isCurrent()) throw new Error('service_host_execution_changed');
      };
      await authorize();
      return { callerBotId, callerPublicAgentId, targetPublicAgentId, rootTaskId, pin, authorize, dial: {
        endpoints: [pin.endpoint], bearerToken: input.bearerToken, expected_identity: pin.applicationId, expected_service_identity: pin,
        signServiceEnvelope: async (envelope, endpoint) => {
          await authorize();
          if (endpoint !== pin.endpoint || serviceDigest(envelope) !== digest) throw new Error('service_wire_changed');
          const key = await localServiceSigningKey(userId, callerBotId);
          if (!key) throw new Error('service_signing_key_unavailable');
          await authorize();
          return signServiceEnvelope(envelope, { accountId: scope.accountId, botId: callerBotId, applicationId: 'cogseed' }, pin, endpoint, key.privateKey);
        },
      } };
    },
  };
}

/** One instance per listener. Replay reservation is atomic after the last await;
 * bounded nonce memory refuses overflow instead of forgetting unexpired proofs.
 * Kernel message idempotency still owns legitimate retries (fresh proof nonce). */
export function createServiceHttpIdentity(userId: string, audience: () => string, assertCurrent: () => void): NonNullable<P3394HttpChannelOptions['serviceIdentity']> {
  const nonces = new Map<string, number>();
  return {
    async challenge(accountId, botId, challenge) {
      assertCurrent();
      const key = await localServiceSigningKey(userId, botId);
      assertCurrent();
      if (!key || key.accountId !== accountId) return null;
      return signServiceChallenge({ accountId, botId, applicationId: 'cogseed' }, challenge, key.privateKey);
    },
    async verify(envelope, value) {
      assertCurrent();
      const proof = value as ServiceEnvelopeProof;
      const scope = currentHubIdentity(userId);
      if (!scope || !proof?.identity || !proof.target || proof.target.accountId !== scope.accountId || proof.target.applicationId !== 'cogseed') return null;
      const pins = await listServicePeerPins(userId);
      const matches = pins.filter(pin => pin.accountId === proof.identity.accountId && pin.botId === proof.identity.botId && pin.applicationId === proof.identity.applicationId);
      // Multiple endpoint pins for a single key are fine; differing keys are not.
      const pin = matches.find(p => verifyServiceEnvelope(envelope, proof, p, proof.target, audience()));
      if (!pin || !await localServiceSigningKey(userId, proof.target.botId)) return null;
      assertCurrent();
      if (!isHubIdentityCurrent(userId, scope)) return null;
      const now = Date.now();
      for (const [nonce, expiry] of nonces) if (expiry < now) nonces.delete(nonce);
      const nonce = serviceDigest([publicServiceAgentId(pin), proof.nonce]);
      if (nonces.has(nonce) || nonces.size >= 4096) return null;
      nonces.set(nonce, proof.issuedAt + SERVICE_PROOF_MAX_AGE_MS);
      return { kind: 'service-bot', pin, target: proof.target };
    },
  };
}

/** Receiver-local exact reference extraction. The principal is transport-owned;
 * signed ids/digest select one stored grant but never create scope authority. */
export function serviceRequestGrantReference(envelope: P3394Envelope, authentication: P3394ChannelAuthentication): import('./service-execution-grants').ServiceExecutionGrantReference {
  if (authentication.kind !== 'service-bot' || envelope.reply_to || envelope.extensions?.forward_to
    || envelope.kind !== 'task' || envelope.performative !== 'request' || !envelope.task_id
    || envelope.sender.agent_id !== publicServiceAgentId(authentication.pin) || envelope.recipients.length !== 1
    || envelope.recipients[0].agent_id !== publicServiceAgentId(authentication.target)
    || envelope.extensions?.service_capability !== 'workspace.summary.read.v1') throw new Error('p3394_service_not_authorized');
  const grantId = envelope.extensions?.service_grant_id, scopeDigest = envelope.extensions?.service_scope_digest;
  if (typeof grantId !== 'string' || !grantId.trim() || typeof scopeDigest !== 'string' || !/^[a-f0-9]{64}$/.test(scopeDigest)) throw new Error('p3394_service_exact_scope_required');
  return { pinId: authentication.pin.id, grantId, scopeDigest };
}
export async function captureServiceInboundRequest(uid: string, envelope: P3394Envelope,
  authentication: P3394ChannelAuthentication, hostGuard: () => void) {
  hostGuard();
  const reference = serviceRequestGrantReference(envelope, authentication);
  if (authentication.kind !== 'service-bot') throw new Error('p3394_service_not_authorized');
  const { captureServiceExecutionGrant } = await import('./service-execution-grants');
  const capture = await captureServiceExecutionGrant(uid, reference, hostGuard);
  hostGuard();
  if (!capture) throw new Error('p3394_service_not_authorized');
  const { grant } = capture;
  if (serviceDigest(grant.pin) !== serviceDigest(authentication.pin) || grant.execution.targetBotId !== authentication.target.botId
    || grant.receipt.grant.issuerAccountId !== authentication.target.accountId
    || grant.receipt.grant.callerAccountId !== authentication.pin.accountId || grant.receipt.grant.callerBotId !== authentication.pin.botId
    || grant.receipt.grant.id !== reference.grantId || grant.receipt.grant.scopeDigest !== reference.scopeDigest
    || grant.execution.scopeDigest !== reference.scopeDigest || authentication.target.applicationId !== 'cogseed') throw new Error('p3394_service_exact_scope_mismatch');
  capture.assertCurrent(); hostGuard();
  return { ...capture, reference };
}
/** Requests require the exact owner-confirmed local scope, never any matching
 * caller/capability grant. Legacy callers without a host guard fail closed. */
export async function authorizeServiceRequest(uid: string, envelope: P3394Envelope,
  authentication: P3394ChannelAuthentication, hostGuard?: () => void): Promise<boolean> {
  if (!hostGuard) return false;
  try { await captureServiceInboundRequest(uid,envelope,authentication,hostGuard); return true; } catch { return false; }
}
