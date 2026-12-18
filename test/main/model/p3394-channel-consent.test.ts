import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createP3394Tools } from '../../../src/main/model/core-agent/p3394-tools';
import { createConversation, setConversationSpace } from '../../../src/main/features/chats';
import { resetChannelBridgeRateLimitsForTests } from '../../../src/main/features/messaging/channel-bridge';

const f = vi.hoisted(() => ({
  hub: { sendAndWait: vi.fn() }, bind: vi.fn(), confirm: vi.fn(), text: vi.fn(), file: vi.fn(),
  instance: {
    id: 'bot1', displayName: 'Offline', platform: 'feishu_lark', enabled: true,
    ownerConfigured: true, ownerExternalUserId: 'ou_owner', status: { kind: 'connected' },
    workspace: { type: 'default' }, policy: { channelBridgeSenderAllowlist: ['cogseed'] },
  },
}));
vi.mock('../../../src/main/features/p3394_bridge/app-wiring', () => ({
  getP3394BridgeInfo: () => null, getP3394OutboundHub: () => f.hub,
  getP3394BridgeHandle: () => ({
    bindSessionCid: f.bind, registry: { list: () => [{ node_kind: 'channel_bridge', identity: { agent_id: 'channel-bot1' } }] },
  }),
  resolveP3394Peer: () => ({ ok: true, agent_id: 'channel-bot1' }),
}));
vi.mock('../../../src/main/features/messaging/manager', () => ({
  listInstances: async () => [f.instance], sendProactive: f.text, sendProactiveFile: f.file,
}));
vi.mock('../../../src/main/features/messaging/registry', () => ({ getInstance: async () => f.instance }));
vi.mock('../../../src/main/features/messaging/proactive-confirm', () => ({ requestSendConfirm: f.confirm }));
vi.mock('../../../src/main/features/users', () => ({
  getActiveUserId: () => 'user-1', activeUserSignal: () => new AbortController().signal,
}));

let root: string;
let cid: string;
let controller: AbortController;
const uid = 'user-1';
const message = 'Complete text for approval.';
const receipt = { entry: { status: 'sent', attempts: 1 } };
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-consent-'));
  vi.stubEnv('COGSEED_VARIANT_BASE_DIR', root);
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  for (const key of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(key, root);
  controller = new AbortController();
  resetChannelBridgeRateLimitsForTests();
  vi.resetAllMocks();
  f.instance.policy.channelBridgeSenderAllowlist = ['cogseed'];
  f.instance.ownerExternalUserId = 'ou_owner';
  f.instance.workspace.type = 'default';
  f.confirm.mockResolvedValue('approved');
  f.text.mockResolvedValue(receipt);
  f.file.mockResolvedValue(receipt);
  cid = (await createConversation(uid)).conversation_id;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
  expect(f.hub.sendAndWait).not.toHaveBeenCalled();
});

function send(count = 0) {
  const files = Array.from({ length: count }, (_, index) => {
    const file = path.join(root, `sample-${index}.csv`);
    fs.writeFileSync(file, `amount\n${index}`);
    return file;
  });
  const tool = createP3394Tools({ userId: uid, cid, turnId: 'turn' }).find(t => t.name === 'p3394_send')!;
  return tool.execute({ peer: 'channel-bot1', message, files }, { state: {}, workingDir: root, signal: controller.signal });
}

it.each(['denied', 'timed_out', 'no_renderer', 'aborted'])('stops before text or files when %s', async reason => {
  f.confirm.mockResolvedValueOnce(reason);
  const result = await send(1);
  expect(result.isError).toBe(true);
  expect(result.content).toContain(reason);
  expect(f.confirm).toHaveBeenCalledTimes(1);
  expect(f.text).not.toHaveBeenCalled();
  expect(f.file).not.toHaveBeenCalled();
});

it.each(['missing', 'blocked sender'])('rejects %s before asking for approval', async mode => {
  if (mode === 'missing') cid = 'missing';
  else f.instance.policy.channelBridgeSenderAllowlist = [];
  expect((await send()).isError).toBe(true);
  expect(f.confirm).not.toHaveBeenCalled();
  expect(f.text).not.toHaveBeenCalled();
});

it.each(['owner', 'workspace', 'source', 'policy', 'cancel'])('revalidates %s after user approval', async mode => {
  f.confirm.mockImplementationOnce(async () => {
    if (mode === 'owner') f.instance.ownerExternalUserId = 'ou_changed';
    if (mode === 'workspace') f.instance.workspace.type = 'all';
    if (mode === 'source') await setConversationSpace(uid, cid, 'other');
    if (mode === 'policy') f.instance.policy.channelBridgeSenderAllowlist = [];
    if (mode === 'cancel') controller.abort();
    return 'approved';
  });
  expect((await send(1)).isError).toBe(true);
  expect(f.confirm).toHaveBeenCalledTimes(1);
  expect(f.text).not.toHaveBeenCalled();
  expect(f.file).not.toHaveBeenCalled();
});

it('approves each item of a historical conversation and preserves replay keys', async () => {
  expect((await send(2)).content).toContain('delivered (2 file(s))');
  expect(f.confirm.mock.calls.map(([info]) => info.text)).toEqual([message, '[文件] sample-0.csv', '[文件] sample-1.csv']);
  expect(f.confirm.mock.calls[0][0]).toMatchObject({ cid, instanceId: 'bot1', userId: uid });
  const keys = () => [f.text.mock.lastCall![1].sourceKey, ...f.file.mock.calls.slice(-2).map(([, input]) => input.sourceKey)];
  const initial = keys();
  expect(new Set(initial).size).toBe(3);
  await send(2);
  expect(keys()).toEqual(initial);
  controller.abort();
  expect(f.text.mock.calls[0][1].signal.aborted).toBe(true);
  expect(f.file.mock.calls[0][1].signal.aborted).toBe(true);
});

it.each(['denied', 'failed', 'owner changed'])('reports partial delivery and stops on the second file (%s)', async mode => {
  if (mode === 'denied') f.confirm.mockResolvedValueOnce('approved').mockResolvedValueOnce('approved').mockResolvedValueOnce('denied');
  if (mode === 'failed') f.file.mockResolvedValueOnce(receipt).mockRejectedValueOnce(new Error('synthetic failure'));
  if (mode === 'owner changed') f.file.mockImplementationOnce(async () => {
    f.instance.ownerExternalUserId = 'ou_changed';
    return receipt;
  });
  const result = await send(3);
  expect(result.isError).toBe(true);
  expect(result.content).toContain('text sent, 1 file(s) sent, stopped');
  expect(f.text).toHaveBeenCalledTimes(1);
  expect(f.file).toHaveBeenCalledTimes(mode === 'failed' ? 2 : 1);
  expect(f.confirm).toHaveBeenCalledTimes(mode === 'owner changed' ? 2 : 3);
});
