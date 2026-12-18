import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
const transport = vi.hoisted(() => ({ handler: null as any }));
vi.mock('node:http', async original => {
  const actual = await original<typeof import('node:http')>();
  return { ...actual, createServer: (handler: unknown) => {
    transport.handler = handler;
    const server = new EventEmitter() as any;
    server.listen = (_port: unknown, _host: unknown, ready: () => void) => ready();
    server.close = (done: () => void) => done();
    server.closeAllConnections = () => {};
    return server;
  } };
});
import { P3394HttpChannel } from '../../../../src/main/features/p3394_bridge/http-channel';
const envelope = { spec_version: 'p3394/1.0', message_id: 'm', session_id: 's', task_id: 't', kind: 'task', performative: 'request', sender: { agent_id: 'bot-a' }, recipients: [{ agent_id: 'bot-b' }], payload: { parts: [{ type: 'text', text: 'hello' }] }, idempotency_key: 'i' };
async function post(headers: object, address: string) {
  const request = new EventEmitter() as any;
  request.method = 'POST'; request.url = '/p3394/envelope'; request.headers = headers; request.socket = { remoteAddress: address };
  const response = new EventEmitter() as any;
  const ended = new Promise<{ status: number; body: any }>(resolve => {
    response.writeHead = (status: number) => { response.status = status; };
    response.end = (text: string) => { response.emit('finish'); resolve({ status: response.status, body: JSON.parse(text) }); };
  });
  transport.handler(request, response);
  request.emit('data', Buffer.from(JSON.stringify({ envelope })));
  request.emit('end');
  return ended;
}
it('only proof verification can produce service-bot context; legacy local/remote Bearers remain explicitly unverified BOTs', async () => {
  const auth = { kind: 'service-bot', pin: { id: 'pin' }, target: { botId: 'bot-b' } } as never;
  const verify = vi.fn(async () => auth);
  const channel = new P3394HttpChannel('listener', { listen: { port: 1 }, authToken: 'legacy', serviceIdentity: { verify, challenge: async () => null } });
  const contexts: any[] = [];
  channel.subscribe((_envelope, context) => { contexts.push(context); });
  await channel.listen(); // mocked server: no socket/port opened
  expect((await post({ authorization: 'Bearer legacy' }, '127.0.0.1')).status).toBe(200);
  expect(contexts.pop()).toEqual({ kind: 'local-bearer' });
  expect((await post({ authorization: 'Bearer legacy' }, '192.0.2.1')).status).toBe(200);
  expect(contexts.pop()).toEqual({ kind: 'legacy-bearer' });
  const header = Buffer.from(JSON.stringify({ signature: 'fixture' })).toString('base64');
  expect((await post({ authorization: 'Bearer legacy', 'x-p3394-bot-proof': header }, '192.0.2.1')).status).toBe(200);
  expect(contexts.pop()).toBe(auth);
  verify.mockResolvedValue(null as never);
  expect((await post({ authorization: 'Bearer legacy', 'x-p3394-bot-proof': header }, '127.0.0.1')).status).toBe(403);
  expect(contexts).toEqual([]); // invalid proof never falls back to legacy lane
  expect((await post({ authorization: 'Bearer wrong' }, '127.0.0.1')).status).toBe(401);
  await channel.close();
});
