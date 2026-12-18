import { expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import * as identity from '../../../../src/main/features/p3394_bridge/service-identity';

const a = { accountId: 'cs_a', botId: 'reviewer', applicationId: 'cogseed' };
const b = { accountId: 'cs_b', botId: 'reviewer', applicationId: 'cogseed' };
function publicId(value: identity.ServiceBotIdentity) {
  expect(identity.publicServiceAgentId, 'a public account/BOT/app namespace must exist').toBeTypeOf('function');
  return identity.publicServiceAgentId(value);
}
it('same local BOT under different verified accounts/applications has a stable distinct public identity', () => {
  const expected = 'svc-' + crypto.createHash('sha256').update('p3394-service-agent-v1\n["cs_a","reviewer","cogseed"]').digest('hex');
  expect(publicId(a)).toBe(expected);
  expect(publicId({ applicationId: 'cogseed', botId: 'reviewer', accountId: 'cs_a' })).toBe(expected);
  expect(publicId({ ...a, uid: 'local-device-user', endpoint: 'https://changed.example', display_name: 'Another name' } as never)).toBe(expected);
  expect(publicId(a)).not.toBe(publicId(b));
  expect(publicId(a)).not.toBe(publicId({ ...a, applicationId: 'other-app' }));
  expect(publicId(a)).not.toBe(publicId({ ...a, botId: 'another-bot' }));
  for (const invalid of [{ ...a, accountId: '' }, { ...a, accountId: '../cs_a' }, { ...a, botId: ' reviewer' }, { ...a, applicationId: '' }]) {
    expect(() => publicId(invalid)).toThrow('service_invalid_identity');
  }
});
it('proof keeps real BOT ids, while wire participants must match the verified triples exactly', () => {
  const pair = crypto.generateKeyPairSync('ed25519');
  const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pin: identity.ServicePeerPin = { ...a, id: 'pin', ownerAccountId: b.accountId, endpoint: 'https://a.example', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(), contactGeneration: 1, confirmedAt: 'now' };
  const envelope = { sender: { agent_id: publicId(a), alias: 'reviewer' }, recipients: [{ agent_id: publicId(b) }], session_id: 'unchanged-session', task_id: 'unchanged-task', payload: { parts: [{ type: 'text', text: 'hello' }] } } as never;
  const proof = identity.signServiceEnvelope(envelope, a, b, 'https://b.example', privateKey, 1000);
  expect(proof.identity.botId).toBe('reviewer'); expect(proof.target.botId).toBe('reviewer');
  expect(identity.verifyServiceEnvelope(envelope, proof, pin, b, 'https://b.example', 1000)).toBe(true);
  for (const participants of [
    { sender: { agent_id: 'reviewer' } }, { sender: { agent_id: publicId(b) } },
    { recipients: [{ agent_id: 'reviewer' }] }, { recipients: [{ agent_id: publicId(a) }] },
  ]) {
    const changed = { ...envelope as object, ...participants } as never;
    // Even a valid signature on the incorrect wire cannot authorize it.
    const signedWrongWire = identity.signServiceEnvelope(changed, a, b, 'https://b.example', privateKey, 1000);
    expect(identity.verifyServiceEnvelope(changed, signedWrongWire, pin, b, 'https://b.example', 1000)).toBe(false);
  }
  const wrongAccount = { ...proof, identity: b };
  expect(identity.verifyServiceEnvelope(envelope, wrongAccount, pin, b, 'https://b.example', 1000)).toBe(false);
});
