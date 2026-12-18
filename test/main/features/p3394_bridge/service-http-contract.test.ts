import { EventEmitter } from 'node:events';
import * as crypto from 'node:crypto';
import { expect, it, vi, afterEach } from 'vitest';
import { P3394HttpChannel } from '../../../../src/main/features/p3394_bridge/http-channel';
import { buildP3394BridgeManifest } from '../../../../src/main/features/p3394_bridge/manifest';
import { signServiceChallenge, signServiceEnvelope } from '../../../../src/main/features/p3394_bridge/service-identity';
const key = crypto.generateKeyPairSync('ed25519');
const privateKey = key.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const pin = { id: 'pin', ownerAccountId: 'cs_a', accountId: 'cs_b', botId: 'bot-b', applicationId: 'cogseed', endpoint: 'https://b.example', publicKey: key.publicKey.export({ type: 'spki', format: 'pem' }).toString(), contactGeneration: 1, confirmedAt: 'now' };
function manifest() { const m = buildP3394BridgeManifest({ agent_id: 'cogseed', name: 'App', description_zh: '', description_en: '', workflow: '', category: 'general' } as never); if (!m.ok) throw new Error('fixture'); return m.manifest; }
function dialer() {
  const c = new P3394HttpChannel('test', { dial: { endpoints: [pin.endpoint], bearerToken: 'existing', expected_identity: 'cogseed', expected_service_identity: pin } });
  const writes: string[] = [];
  const request = vi.spyOn(c as any, 'requestFor').mockImplementation((_url, _method, _path, config) => {
    const req = new EventEmitter() as any;
    req.setTimeout = () => {}; req.destroy = () => {};
    req.end = (body?: string) => {
      if (body) writes.push(body);
      const res = new EventEmitter() as any; res.statusCode = 200;
      queueMicrotask(() => { req.emit('response', res); res.emit('data', Buffer.from(JSON.stringify({ ok: true, manifest: manifest(), identity_proof: config.serviceChallenge ? signServiceChallenge(pin, config.serviceChallenge, privateKey) : undefined }))); res.emit('end'); });
    };
    return req;
  });
  return { c, writes, request };
}
afterEach(() => vi.restoreAllMocks());
it('HTTP negotiate requires a signed BOT challenge, then send requires envelope proof', async () => {
  const { c, writes } = dialer();
  expect((await c.negotiate()).ok).toBe(true);
  const env = { spec_version: 'p3394/1.0', message_id: 'm', session_id: 's', task_id: 't', kind: 'task', performative: 'request', sender: { agent_id: 'bot-a' }, recipients: [{ agent_id: 'bot-b' }], payload: { parts: [{ type: 'text', text: 'hello' }] }, idempotency_key: 'i' } as never;
  await expect(c.send(env)).rejects.toThrow('service_proof_required');
  expect(writes).toEqual([]);
  await c.close();
});
it('failed renegotiation clears an earlier identity; no stale proof cache fallback', async () => {
  const { c } = dialer();
  expect((await c.negotiate()).ok).toBe(true);
  vi.spyOn(c as any, 'fetchManifest').mockRejectedValue(new Error('connection lost'));
  expect((await c.negotiate()).ok).toBe(false);
  await expect(c.send({} as never)).rejects.toThrow('identity_not_negotiated');
});
it('app-only identity never satisfies an expected BOT pin', async () => {
  const { c } = dialer();
  vi.spyOn(c as any, 'fetchManifest').mockResolvedValue({ manifest: manifest() });
  expect((await c.negotiate()).ok).toBe(false);
  await c.close();
});
