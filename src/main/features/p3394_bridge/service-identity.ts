/** BOT possession proofs. Identity fields are claims until verified against an
 * independently owner-confirmed pin. Bearer authentication remains mandatory.
 * No discovery/manifest/hello field can enroll a key or grant service access. */
import * as crypto from 'node:crypto';
import type { P3394Envelope } from './envelope';
import { isValidP3394AgentId } from './identity';

export interface ServiceBotIdentity { accountId: string; botId: string; applicationId: string }
/** Public wire namespace, independent of local uid, display name, endpoint
 * and key rotation. This derives an identifier, NOT proof of the input claims.
 * Only a host account/caller or a verified peer pin supplies those claims. */
export function publicServiceAgentId(identity: ServiceBotIdentity): string {
  if (!identity || typeof identity.accountId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(identity.accountId)
    || !isValidP3394AgentId(identity.botId) || !isValidP3394AgentId(identity.applicationId)) throw new Error('service_invalid_identity');
  return 'svc-' + crypto.createHash('sha256').update('p3394-service-agent-v1\n'
    + JSON.stringify([identity.accountId, identity.botId, identity.applicationId])).digest('hex');
}
export function isPublicServiceAgentId(value: unknown): value is string {
  return typeof value === 'string' && /^svc-[a-f0-9]{64}$/.test(value);
}
export interface ServicePeerPin extends ServiceBotIdentity {
  id: string;
  ownerAccountId: string;
  endpoint: string;
  publicKey: string;
  contactGeneration: number;
  confirmedAt: string;
}
export interface ServiceEnvelopeProof {
  identity: ServiceBotIdentity;
  target: ServiceBotIdentity;
  audience: string;
  issuedAt: number;
  nonce: string;
  envelopeDigest: string;
  signature: string;
}
export interface ServiceChallengeProof {
  identity: ServiceBotIdentity;
  challenge: string;
  signature: string;
}
export interface ServiceGrant {
  id: string;
  issuerAccountId: string;
  targetBotId: string;
  callerAccountId: string;
  callerBotId: string;
  callerKeyFingerprint: string;
  capability: string;
  expiresAt: string;
}
export interface ServiceGrantReceipt { grant: ServiceGrant; signature: string }
export const SERVICE_PROOF_MAX_AGE_MS = 60_000;

/** Sort object keys recursively: JSON round trips preserve the signed bytes. */
export function serviceCanonical(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(normalize);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v)
      .filter(([, x]) => x !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, x]) => [k, normalize(x)]));
    return v;
  };
  return JSON.stringify(normalize(value));
}
export function serviceDigest(value: unknown): string {
  return crypto.createHash('sha256').update(serviceCanonical(value)).digest('hex');
}
export function serviceKeyFingerprint(publicKey: string): string {
  const key = crypto.createPublicKey(publicKey);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('service_invalid_key');
  return crypto.createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
}
export function signServiceValue(domain: string, value: unknown, privateKey: string): string {
  return crypto.sign(null, Buffer.from(domain + '\n' + serviceCanonical(value)), privateKey).toString('base64');
}
export function verifyServiceValue(domain: string, value: unknown, signature: unknown, publicKey: string): boolean {
  try {
    if (typeof signature !== 'string' || signature.length > 256) return false;
    serviceKeyFingerprint(publicKey);
    return crypto.verify(null, Buffer.from(domain + '\n' + serviceCanonical(value)), publicKey, Buffer.from(signature, 'base64'));
  } catch { return false; }
}
export function sameServiceIdentity(a: ServiceBotIdentity, b: ServiceBotIdentity): boolean {
  return a?.accountId === b?.accountId && a?.botId === b?.botId && a?.applicationId === b?.applicationId;
}
export function signServiceEnvelope(envelope: P3394Envelope, identity: ServiceBotIdentity, target: ServiceBotIdentity, audience: string, privateKey: string, now = Date.now()): ServiceEnvelopeProof {
  const claim = { identity, target, audience, issuedAt: now, nonce: crypto.randomBytes(24).toString('hex'), envelopeDigest: serviceDigest(envelope) };
  return { ...claim, signature: signServiceValue('p3394-service-envelope-v1', claim, privateKey) };
}
export function verifyServiceEnvelope(envelope: P3394Envelope, proof: ServiceEnvelopeProof, pin: ServicePeerPin, target: ServiceBotIdentity, audience: string, now = Date.now()): boolean {
  let senderId: string; let recipientId: string;
  try { senderId = publicServiceAgentId(pin); recipientId = publicServiceAgentId(target); } catch { return false; }
  if (!proof || !sameServiceIdentity(proof.identity, pin) || !sameServiceIdentity(proof.target, target)
    || proof.audience !== audience || !Number.isFinite(proof.issuedAt) || Math.abs(now - proof.issuedAt) > SERVICE_PROOF_MAX_AGE_MS
    || !/^[a-f0-9]{48}$/.test(proof.nonce) || proof.envelopeDigest !== serviceDigest(envelope)
    || envelope.sender.agent_id !== senderId || envelope.recipients.length !== 1 || envelope.recipients[0].agent_id !== recipientId) return false;
  const { signature, ...claim } = proof;
  return verifyServiceValue('p3394-service-envelope-v1', claim, signature, pin.publicKey);
}
export function signServiceChallenge(identity: ServiceBotIdentity, challenge: string, privateKey: string): ServiceChallengeProof {
  if (!/^[a-f0-9]{48}$/.test(challenge)) throw new Error('service_invalid_challenge');
  const claim = { identity, challenge };
  return { ...claim, signature: signServiceValue('p3394-service-challenge-v1', claim, privateKey) };
}
export function verifyServiceChallenge(proof: ServiceChallengeProof, pin: ServicePeerPin, challenge: string): boolean {
  return !!proof && proof.challenge === challenge && sameServiceIdentity(proof.identity, pin)
    && verifyServiceValue('p3394-service-challenge-v1', { identity: proof.identity, challenge: proof.challenge }, proof.signature, pin.publicKey);
}
