import { expect, it, vi } from 'vitest';
import * as crypto from 'node:crypto';
import { publicServiceAgentId, serviceCanonical, signServiceEnvelope, verifyServiceEnvelope, signServiceChallenge, verifyServiceChallenge, type ServicePeerPin } from '../../../../src/main/features/p3394_bridge/service-identity';
const pair = crypto.generateKeyPairSync('ed25519');
const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const pin: ServicePeerPin = { id: 'pin', accountId: 'cs_a', botId: 'bot-a', applicationId: 'cogseed', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(), endpoint: 'https://a.example', ownerAccountId: 'cs_b', contactGeneration: 1, confirmedAt: 'now' };
const target = { accountId: 'cs_b', botId: 'bot-b', applicationId: 'cogseed' };
const envelope = { spec_version: 'p3394/1.0', message_id: 'm', session_id: 's', task_id: 't', kind: 'task', performative: 'request', sender: { agent_id: publicServiceAgentId(pin) }, recipients: [{ agent_id: publicServiceAgentId(target) }], payload: { parts: [{ type: 'text', text: 'request' }] }, idempotency_key: 'i', extensions: { service_capability: 'summarize' } } as never;
it('proof binds exact envelope/account/BOT/target/endpoint, independently of self-described names', () => {
  const proof = signServiceEnvelope(envelope, pin, target, 'https://b.example', privateKey, 1000);
  expect(verifyServiceEnvelope(envelope, proof, pin, target, 'https://b.example', 1000)).toBe(true);
  for (const changed of [
    { ...proof, identity: { ...pin, accountId: 'other' } },
    { ...proof, identity: { ...pin, botId: 'bot-pretender' } },
    { ...proof, target: { ...target, botId: 'other' } },
    { ...proof, envelopeDigest: '0'.repeat(64) },
  ]) expect(verifyServiceEnvelope(envelope, changed, pin, target, 'https://b.example', 1000)).toBe(false);
  expect(verifyServiceEnvelope({ ...envelope as object, sender: { agent_id: 'bot-pretender', alias: 'bot-a' } } as never, proof, pin, target, 'https://b.example', 1000)).toBe(false);
  expect(verifyServiceEnvelope(envelope, proof, pin, target, 'https://other.example', 1000)).toBe(false);
  expect(verifyServiceEnvelope(envelope, proof, pin, target, 'https://b.example', 100_000)).toBe(false);
});
it('challenge rejects app-only manifests, another BOT key and previously signed nonce', () => {
  const challenge = 'a'.repeat(48);
  const proof = signServiceChallenge(pin, challenge, privateKey);
  expect(verifyServiceChallenge(proof, pin, challenge)).toBe(true);
  expect(verifyServiceChallenge(proof, pin, 'b'.repeat(48))).toBe(false);
  expect(verifyServiceChallenge({ ...proof, identity: { ...pin, botId: 'other' } }, pin, challenge)).toBe(false);
  const other = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
  expect(verifyServiceChallenge(proof, { ...pin, publicKey: other }, challenge)).toBe(false);
});

it('canonical bytes are independent of locale and object insertion order', () => {
  const expected = '{"A":1,"Z":2,"a":3,"z":4,"ä":5,"中":6}';
  const left = { '中': 6, 'ä': 5, z: 4, a: 3, Z: 2, A: 1 };
  const right = { A: 1, Z: 2, a: 3, z: 4, 'ä': 5, '中': 6 };
  // Simulate different host collation implementations. Neither may be used.
  const locale = vi.spyOn(String.prototype, 'localeCompare');
  try {
    for (const comparator of [() => 1, () => -1, () => { throw new Error('locale-dependent'); }]) {
      locale.mockImplementation(comparator);
      expect(serviceCanonical(left)).toBe(expected);
      expect(serviceCanonical(right)).toBe(expected);
    }
  } finally { locale.mockRestore(); }
});
