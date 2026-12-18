import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { buildP3394ChannelDescriptor, type P3394ChannelListener } from '../../../../src/main/features/p3394_bridge/channel-adapter';
import type { P3394Envelope } from '../../../../src/main/features/p3394_bridge/envelope';

it('dispatches native transport frames through the owned bridge without an HTTP listener', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p3394-app-transport-'));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', path.join(root, 'data'));
  vi.stubEnv('COGSEED_VARIANT_BASE_DIR', root);
  vi.stubEnv('COGSEED_RUNTIME_VARIANT', 'cogseed');
  vi.resetModules();
  const netListen = vi.spyOn(net.Server.prototype, 'listen');
  let close: (() => Promise<void>) | undefined;
  try {
    (await import('../../../../src/main/features/users')).activateUser('p3394-transport-fixture');
    const wiring = await import('../../../../src/main/features/p3394_bridge/app-wiring');
    let receive: P3394ChannelListener | undefined;
    const transportConnect = vi.fn(async () => {});
    const transportClose = vi.fn(async () => {});
    const bridge = await wiring.startP3394AppBridge(() => ({
      endpoint: 'p3394+fixture://local', port: 0, token: 'fixture-only',
      channel: {
        descriptor: buildP3394ChannelDescriptor({ id: 'fixture', schemes: ['p3394+fixture'], roles: ['dialer'], bindings: ['umf-json'],
          capabilities: { streaming: 'none', artifacts: 'none', ...wiring.P3394_REQUIRED_CHANNEL_CAPABILITIES } }),
        subscribe(listener) { receive = listener; return () => { receive = undefined; }; },
        close: transportClose,
      },
      connect: transportConnect,
    }), false);
    close = bridge?.handle.close;
    expect(transportConnect).toHaveBeenCalledOnce();
    expect(netListen).not.toHaveBeenCalled();
    expect(bridge?.handle.endpoint).toBe('p3394+fixture://local');
    const envelope: P3394Envelope = {
      spec_version: 'p3394/1.0', message_id: 'msg-transport-fixture', session_id: 'ses-transport-fixture',
      task_id: 'tsk-transport-fixture', kind: 'task', performative: 'request', role: 'requester',
      sender: { agent_id: 'fixture-peer' }, recipients: [{ agent_id: 'unknown-local-recipient' }],
      payload: { parts: [{ type: 'text', text: 'fixture probe' }] },
      idempotency_key: 'idem-transport-fixture',
    };
    expect(await receive!(envelope, { kind: 'unverified' })).toMatchObject({ ok: false, error: { message: 'p3394_service_identity_required' } });
    expect(bridge?.handle.registry.resolve('fixture-peer').ok).toBe(false);
    expect(await receive!(envelope, { kind: 'local-bearer' })).toMatchObject({ ok: false });
    expect(bridge?.handle.registry.resolve('fixture-peer').ok).toBe(true);
    expect(netListen).not.toHaveBeenCalled();
    await close?.();
    close = undefined;
    expect(transportClose).toHaveBeenCalledOnce();
    expect(receive).toBeUndefined();
  } finally {
    await close?.();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
