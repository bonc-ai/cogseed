import { expect, it, vi } from 'vitest';
import { publicServiceAgentId } from '../../../../src/main/features/p3394_bridge/service-identity';
import { consumeDelegationIngress } from '../../../../src/main/features/p3394_bridge/delegation-ingress';
const envelope = { sender: { agent_id: 'peer' }, task_id: 'task', session_id: 'session', reply_to: 'request', recipients: [{ agent_id: 'caller' }] } as never;
const binding = { protocolMessageId: 'request', protocolSessionId: 'session', protocolSenderId: 'caller' } as never;
function fixture() {
  const find = vi.fn(async () => binding);
  const findByWire = vi.fn(async () => null);
  const records = vi.fn(() => [] as any[]);
  const admit = vi.fn(() => ({ ok: true } as const));
  const consume = vi.fn(async () => true);
  const assertCurrent = vi.fn();
  return { find, findByWire, records, admit, consume, assertCurrent };
}
it('known peer/task with wrong or absent session/reply/recipient never falls through', async () => {
  for (const patch of [{ session_id: 'wrong' }, { reply_to: undefined }, { reply_to: 'wrong' }, { recipients: [{ agent_id: 'wrong' }] }]) {
    const deps = fixture();
    expect(await consumeDelegationIngress('uid', { ...envelope as object, ...patch } as never, deps)).toMatchObject({ ok: false });
    expect(deps.admit).not.toHaveBeenCalled(); expect(deps.consume).not.toHaveBeenCalled();
  }
});
it('retained outbox ownership plus absent/corrupt cloud mapping rejects pending reconciliation', async () => {
  const deps = fixture();
  deps.find.mockResolvedValue(null as never);
  deps.records.mockReturnValue([{ peer: 'peer', envelope: { task_id: 'task' }, delegationBinding: { uid: 'uid', parentTaskId: 'root' } }]);
  expect(await consumeDelegationIngress('uid', envelope, deps)).toMatchObject({ ok: false });
  expect(deps.admit).not.toHaveBeenCalled();
  deps.records.mockImplementation(() => { throw new Error('damaged ledger'); });
  expect(await consumeDelegationIngress('uid', envelope, deps)).toMatchObject({ ok: false });
});
it('only unknown traffic falls through; exact candidates are kernel-admitted before consumption with account guards', async () => {
  const deps = fixture();
  deps.find.mockResolvedValueOnce(null as never);
  expect(await consumeDelegationIngress('uid', envelope, deps)).toBeNull();
  expect(deps.admit).not.toHaveBeenCalled();
  expect(await consumeDelegationIngress('uid', envelope, deps)).toEqual({ ok: true });
  expect(deps.admit.mock.invocationCallOrder[0]).toBeLessThan(deps.consume.mock.invocationCallOrder[0]);
  expect(deps.assertCurrent.mock.calls.length).toBeGreaterThanOrEqual(4);
  deps.consume.mockResolvedValue(false);
  expect(await consumeDelegationIngress('uid', envelope, deps)).toMatchObject({ ok: false });
});

it('owned service receipts retain public sender/recipient ids without confusing identical local BOT names', async () => {
  const sender = publicServiceAgentId({ accountId: 'account-a', botId: 'reviewer', applicationId: 'cogseed' });
  const recipient = publicServiceAgentId({ accountId: 'account-b', botId: 'reviewer', applicationId: 'cogseed' });
  const incoming = { ...envelope as object, sender: { agent_id: sender }, recipients: [{ agent_id: recipient }] } as never;
  const deps = fixture();
  deps.find.mockResolvedValue({ ...binding as object, protocolSenderId: recipient } as never);
  expect(await consumeDelegationIngress('uid', incoming, deps)).toEqual({ ok: true });
  expect(deps.find).toHaveBeenCalledWith('uid', sender, 'task');
  expect(deps.consume).toHaveBeenCalledWith('uid', incoming);
  deps.consume.mockClear();
  expect(await consumeDelegationIngress('uid', { ...incoming as object, recipients: [{ agent_id: sender }] } as never, deps)).toMatchObject({ ok: false });
  expect(deps.consume).not.toHaveBeenCalled();
});


it('rejects a protocol task retained by another peer before admission', async () => {
  const deps = fixture();
  deps.find.mockResolvedValue(null as never);
  deps.findByWire.mockResolvedValue({ ...binding as object, peerId: 'other-peer' } as never);
  expect(await consumeDelegationIngress('uid', envelope, deps)).toMatchObject({
    ok: false, error: { message: 'p3394_delegation_peer_mismatch' },
  });
  expect(deps.admit).not.toHaveBeenCalled();
  expect(deps.consume).not.toHaveBeenCalled();
});
