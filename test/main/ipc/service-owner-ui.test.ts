import { beforeEach, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ calls: [] as any[], guard: vi.fn(), fail: false }));
vi.mock('../../../src/main/model/core-agent/session-store', () => ({ captureSessionAccountGuard: (uid: string) => {
  fixture.calls.push(['capture', uid]); return fixture.guard;
} }));
vi.mock('../../../src/main/features/p3394_bridge/service-execution-grants', () => ({
  previewServiceExecutionGrant: async (uid: string, selection: any, guard: any) => {
    guard(); fixture.calls.push(['preview', uid, selection]);
    if (fixture.fail) throw new Error('service_execution_preview_changed');
    return { ...selection, snapshot: 'exact-preview', workspaceRoot: '/synthetic', scopeDigest: 'scope' };
  },
  confirmServiceExecutionGrant: async (uid: string, selection: any, guard: any) => {
    guard(); fixture.calls.push(['confirm', uid, selection]); return { receipt: { grant: { id: 'grant-one', scopeDigest: 'scope', targetBotId: 'receiver', expiresAt: selection.expiresAt } } };
  },
}));
vi.mock('../../../src/main/features/a2a/service-approval', () => ({
  getServiceOwnerOptions: async (_uid: string, guard: any) => { guard(); return { agents: [], contacts: [], pins: [], workspaces: [], capabilities: ['workspace.summary.read.v1'] }; },
  previewServicePeerPairing: async (uid: string, input: any, guard: any) => { guard(); fixture.calls.push(['pair-preview', uid, input]); return { ...input, snapshot: 'pair-snapshot' }; },
  confirmServicePeerPairing: async (uid: string, input: any, guard: any) => { guard(); fixture.calls.push(['pair-confirm', uid, input]); return { nodeId: input.remoteNodeId, publicAgentId: 'verified', pin: { id: 'pin-one' } }; },
  importServiceOwnerReceipt: async (uid: string, input: any, guard: any) => { guard(); fixture.calls.push(['import', uid, input]); return { grantId: input.receipt.grant.id, scopeDigest: input.receipt.grant.scopeDigest }; },
}));
const selection = { pinId: 'pin-one', targetBotId: 'receiver', capability: 'workspace.summary.read.v1', workspace: '/synthetic', expiresAt: '2030-01-01T00:00:00.000Z' };
beforeEach(() => { fixture.calls = []; fixture.fail = false; fixture.guard.mockReset(); });
async function handler(channel: string, payload: any) {
  const { p3394ExternalHandlers } = await import('../../../src/main/ipc/p3394_external');
  const fn = (p3394ExternalHandlers as any)[channel]; expect(typeof fn).toBe('function');
  return fn(payload, { userId: 'host-user' });
}
it('takes the host uid and guard, preserves exact preview scope, and never confirms from preview', async () => {
  expect(await handler('p3394.remote.service.preview', { ...selection, userId: 'forged', confirmation: 'owner-confirmed' })).toMatchObject({ ok: true, preview: { snapshot: 'exact-preview' } });
  expect(fixture.calls).toContainEqual(['preview', 'host-user', selection]);
  expect(fixture.calls.some(c => c[0] === 'confirm')).toBe(false);
});
it('requires explicit confirmation and preserves snapshot without accepting renderer authority', async () => {
  expect(await handler('p3394.remote.service.confirm', selection)).toMatchObject({ ok: false });
  const input = { ...selection, expectedPreviewSnapshot: 'exact-preview', confirmation: 'owner-confirmed' };
  expect(await handler('p3394.remote.service.confirm', input)).toMatchObject({ ok: true });
  expect(fixture.calls).toContainEqual(['confirm', 'host-user', input]);
});
it('keeps preview stale errors explicit and pairing separate from a service grant', async () => {
  fixture.fail = true;
  expect(await handler('p3394.remote.service.preview', selection)).toMatchObject({ ok: false, error: 'service_execution_preview_changed' });
  const pair = { remoteNodeId: 'node', peerAccountId: 'peer', peerBotId: 'caller', applicationId: 'cogseed', publicKey: 'public-key' };
  expect(await handler('p3394.remote.service.pairPreview', pair)).toMatchObject({ ok: true });
  expect(fixture.calls.some(c => c[0] === 'confirm' || c[0] === 'pair-confirm')).toBe(false);
});
it('imports only the explicit signed receipt under host identity, returning opaque exact grant references', async () => {
  const receipt = { grant: { id: 'signed-one', scopeDigest: 'digest-one' }, signature: 'fixture' };
  expect(await handler('p3394.remote.service.importReceipt', { pinId: 'pin-one', receipt, userId: 'forged' }))
    .toEqual({ ok: true, grantId: 'signed-one', scopeDigest: 'digest-one' });
  expect(fixture.calls).toContainEqual(['import', 'host-user', { pinId: 'pin-one', receipt }]);
});
