import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as remote from '../../../../src/main/features/p3394_bridge/remote-nodes';
const scope = { accountId: 'cs_owner', sessionId: 'fixture', generation: 1 };
vi.mock('../../../../src/main/features/hub_account/transport', () => ({ currentHubIdentity: () => scope, isHubIdentityCurrent: () => true }));
let root: string;
let previous: string | undefined;
beforeEach(() => { previous = process.env.COGSEED_VARIANT_BASE_DIR; root = fs.mkdtempSync(path.join(os.tmpdir(), 'service-connection-')); process.env.COGSEED_VARIANT_BASE_DIR = root; });
afterEach(() => { if (previous === undefined) delete process.env.COGSEED_VARIANT_BASE_DIR; else process.env.COGSEED_VARIANT_BASE_DIR = previous; fs.rmSync(root, { recursive: true, force: true }); });
const pin = { id: 'pin', ownerAccountId: 'cs_owner', accountId: 'cs_peer', botId: 'peer-bot', applicationId: 'cogseed',
  endpoint: 'https://peer.example', publicKey: 'not-used-as-authority', contactGeneration: 1, confirmedAt: 'now' };
it('captures only an existing exact enabled service route and never returns credentials in the renderer view', () => {
  const absent = () => remote.captureServiceRemoteConnection('owner', pin, () => {});
  expect(absent).toThrow('service_connection_unavailable');
  const added = remote.addRemoteNode({ endpoint: pin.endpoint, token: 'fixture-secret', expected_identity: 'cogseed' });
  expect(added.ok).toBe(true); if (!added.ok) return;
  const connection = remote.captureServiceRemoteConnection('owner', pin, () => {});
  expect(connection.bearerToken).toBe('fixture-secret'); connection.assertCurrent();
  expect(JSON.stringify(remote.listRemoteNodes())).not.toContain('fixture-secret');
  remote.updateRemoteNode(added.node.id, { token: 'rotated-fixture-secret' });
  expect(connection.assertCurrent).toThrow('service_connection_changed');
});
it('rechecks disable, removal, expected app and original host generation rather than refreshing an old proof', () => {
  const added = remote.addRemoteNode({ endpoint: pin.endpoint, token: 'fixture-secret', expected_identity: 'cogseed' });
  if (!added.ok) throw new Error('fixture');
  let current = true;
  const host = () => { if (!current) throw new Error('original_generation_changed'); };
  const connection = remote.captureServiceRemoteConnection('owner', pin, host);
  current = false; expect(connection.assertCurrent).toThrow('original_generation_changed'); current = true;
  remote.updateRemoteNode(added.node.id, { enabled: false });
  expect(connection.assertCurrent).toThrow('service_connection_changed');
  expect(() => remote.captureServiceRemoteConnection('owner', pin, host)).toThrow('service_connection_unavailable');
  remote.updateRemoteNode(added.node.id, { enabled: true, expected_identity: 'other-app' });
  expect(() => remote.captureServiceRemoteConnection('owner', pin, host)).toThrow('service_connection_unavailable');
  remote.removeRemoteNode(added.node.id);
  expect(connection.assertCurrent).toThrow('service_connection_changed');
});
