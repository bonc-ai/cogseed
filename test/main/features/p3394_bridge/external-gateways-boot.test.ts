/**
 * P1-1 回归：应用启动时 Managed Gateway 恢复必须显式拿到真 Bridge 信息。
 *
 * 真实走 app-wiring 的 maybeStartP3394Bridge 启动链：state 文件里遗留的
 * 托管网关应在本桥启动期间被 respawn，且 respawn 必须拿到本桥自己的
 * endpoint/token——而不是回退 getP3394BridgeInfo()。
 *
 * 修复前 buildBridge 调用 respawnManagedGateways() 时 activeHandle 仍未赋值
 * （要等 maybeStartP3394Bridge 拿到 handle 之后才注册），getP3394BridgeInfo()
 * 返回 null → doStartExternalGateway 以 p3394_bridge_unavailable 拒绝 → 重启
 * 后所有「外接」agent 离线。本测试在修复前必然失败（hermes 起不来）、修复后
 * 通过（真实 spawn + hello 注册）。
 *
 * 独立文件：external-gateways.test.ts 由并行会话维护，避免编辑冲突（同
 * external-gateways-watchdog.test.ts 的约定）。
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { inspectExternalGatewayModels, managedGatewayStateFile, listExternalGateways, stopExternalGateway } from '../../../../src/main/features/p3394_bridge/external-gateways';
import { p3394StateFile } from '../../../../src/main/features/p3394_bridge/runtime-paths';

const SCRATCH_BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-p3394-boot-'));
let previousVariant: string | undefined;
let previousBaseDir: string | undefined;
let previousWs: string | undefined;
const uid = 'u-boot-' + Math.random().toString(36).slice(2, 10);

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => { const p = (srv.address() as { port: number }).port; srv.close(() => resolve(p)); });
  });
}

beforeAll(async () => {
  previousVariant = process.env.COGSEED_RUNTIME_VARIANT;
  previousBaseDir = process.env.COGSEED_VARIANT_BASE_DIR;
  previousWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_VARIANT_BASE_DIR = SCRATCH_BASE;
  process.env.COGSEED_RUNTIME_VARIANT = 'cogseed';
  // paths.ts 要求：index.ts 启动时设置；测试环境需显式给出隔离工作区。
  process.env.COGSEED_WORKSPACE_ROOT = path.join(SCRATCH_BASE, 'workspace');
  delete process.env.COGSEED_P3394_PORT;
  delete process.env.COGSEED_P3394_TOKEN;
  // 非 conversation 模式：走 cogseed-task runtime（测试确定性）。
  process.env.COGSEED_P3394_CONVERSATION = '0';

  const { activateUser } = await import('../../../../src/main/features/users');
  activateUser(uid);
});

afterAll(async () => {
  await stopExternalGateway('hermes').catch(() => {});
  const wiring = await import('../../../../src/main/features/p3394_bridge/app-wiring');
  await wiring.stopP3394Bridge();
  if (previousVariant === undefined) delete process.env.COGSEED_RUNTIME_VARIANT;
  else process.env.COGSEED_RUNTIME_VARIANT = previousVariant;
  if (previousWs === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWs;
  if (previousBaseDir === undefined) delete process.env.COGSEED_VARIANT_BASE_DIR;
  else process.env.COGSEED_VARIANT_BASE_DIR = previousBaseDir;
  delete process.env.COGSEED_P3394_PORT;
  delete process.env.COGSEED_P3394_TOKEN;
  delete process.env.COGSEED_P3394_CONVERSATION;
  try { fs.rmSync(SCRATCH_BASE, { recursive: true, force: true }); } catch { /* best effort */ }
});

describe('P3394 on-demand listener', () => {
  it('keeps unconfigured startup and invalid input inert, then releases a failed first CLI start', async () => {
    const wiring = await import('../../../../src/main/features/p3394_bridge/app-wiring');
    const { p3394ExternalHandlers: ipc } = await import('../../../../src/main/ipc/p3394_external');
    const legacyPath = p3394StateFile('p3394-external-gateways.json');
    const legacy = JSON.stringify({ schema_version: 1, gateways: [
      { cli: 'hermes', agent_id: 'hermes', alias: 'Unowned', bin: '/bin/echo', port: 1, pid: 0, started_at: new Date().toISOString() },
    ] });
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    fs.writeFileSync(legacyPath, legacy);
    const listen = vi.spyOn(http.Server.prototype, 'listen');
    try {
      expect(await wiring.maybeStartP3394Bridge()).toBeNull();
      expect(await ipc['p3394.remote.add']({})).toMatchObject({ ok: false });
      expect(await ipc['p3394.external.start']({ cli: 'unsupported' })).toMatchObject({ ok: false });
      expect(listen).not.toHaveBeenCalled();
      expect(fs.existsSync(p3394StateFile('p3394-bridge.json'))).toBe(false);
      expect(fs.readFileSync(legacyPath, 'utf8')).toBe(legacy);
      expect(fs.existsSync(managedGatewayStateFile())).toBe(false);
      vi.stubEnv('COGSEED_PC_DIR', SCRATCH_BASE);
      expect(await ipc['p3394.external.start']({ cli: 'hermes' }))
        .toMatchObject({ ok: false, error: 'p3394_gateway_script_missing' });
      expect(listen).toHaveBeenCalled();
      expect(wiring.getP3394BridgeHandle()).toBeNull();
      expect(wiring.getP3394OutboundHub()).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      listen.mockRestore();
      await wiring.stopP3394Bridge();
    }
  });

  it('shares one loopback listener across enabled remotes and assistants, including after restart', async () => {
    const wiring = await import('../../../../src/main/features/p3394_bridge/app-wiring');
    const { p3394ExternalHandlers: ipc } = await import('../../../../src/main/ipc/p3394_external');
    const agents = await import('../../../../src/main/features/agents');
    vi.stubEnv('COGSEED_P3394_HOST', '0.0.0.0');
    try {
      expect(await wiring.maybeStartP3394Bridge()).toBeNull();
      const added = await ipc['p3394.remote.add']({ endpoint: 'http://127.0.0.1:12345', token: 'test-only' });
      if (!added.ok) throw new Error('Expected valid node');
      const id = added.node.id;
      const first = wiring.getP3394BridgeHandle();
      expect(first?.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const concurrent = await Promise.all([wiring.maybeStartP3394Bridge(), wiring.maybeStartP3394Bridge()]);
      for (const handle of concurrent) expect(handle).toBe(first);
      const agent = await agents.createCustomAgentForUser(uid, {
        name: 'ExternalFixture', description: 'Local fixture only', runtime: { kind: 'p3394-gateway', cli: 'codex' },
      });
      if (!agent) throw new Error('Expected external assistant');
      await ipc['p3394.remote.update']({ id, enabled: false });
      expect(wiring.getP3394BridgeHandle()).toBe(first);
      await agents.setAgentEnabledForUser(uid, agent.agent_id, false);
      expect(wiring.getP3394BridgeHandle()).toBeNull();
      await wiring.stopP3394Bridge();
      expect(await wiring.maybeStartP3394Bridge()).toBeNull();
      await agents.setAgentEnabledForUser(uid, agent.agent_id, true);
      expect(wiring.getP3394BridgeHandle()).not.toBeNull();
      await wiring.stopP3394Bridge();
      expect(await wiring.maybeStartP3394Bridge()).not.toBeNull();
      const recycle = await import('../../../../src/main/features/recycle_bin');
      const batch = await recycle.createAppRecycleBatchForAgent(uid, agent.agent_id);
      if (!batch) throw new Error('Expected an assistant backup');
      await agents.deleteCustomAgentForUser(uid, agent.agent_id);
      expect(wiring.getP3394BridgeHandle()).toBeNull();
      await recycle.restoreRecycleBatch(uid, batch.id);
      expect(wiring.getP3394BridgeHandle()).not.toBeNull();
      await agents.deleteCustomAgentForUser(uid, agent.agent_id);
      expect(wiring.getP3394BridgeHandle()).toBeNull();
      await ipc['p3394.remote.update']({ id, enabled: true });
      expect(wiring.getP3394BridgeHandle()).not.toBeNull();
      await ipc['p3394.remote.remove']({ id });
      expect(wiring.getP3394BridgeHandle()).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      await wiring.stopP3394Bridge();
    }
  });

  it('keeps a disabled last peer offline across restart and permits explicit re-enable without a listener', async () => {
    const wiring = await import('../../../../src/main/features/p3394_bridge/app-wiring');
    const { buildP3394BridgeManifest } = await import('../../../../src/main/features/p3394_bridge/manifest');
    const { p3394ExternalHandlers: ipc } = await import('../../../../src/main/ipc/p3394_external');
    const agentId = 'remote-fixture';
    try {
      expect(await wiring.maybeStartP3394Bridge()).toBeNull();
      const result = await ipc['p3394.remote.add']({ endpoint: 'http://127.0.0.1:12346', token: 'fixture-only', expected_identity: agentId });
      if (!result.ok) throw new Error('Expected a remote fixture');
      const manifest = buildP3394BridgeManifest({ agent_id: agentId, name: agentId, description_zh: '', description_en: '', workflow: '', category: 'general' } as never);
      if (!manifest.ok) throw new Error('Expected a valid manifest');
      expect(wiring.getP3394PeerRegistry()?.register({ identity: { agent_id: agentId, display_name: agentId }, manifest: manifest.manifest }).ok).toBe(true);
      expect(await ipc['p3394.peers.toggle']({ agentId, disabled: true })).toMatchObject({ ok: true });
      expect(wiring.getP3394BridgeHandle()).toBeNull();
      await wiring.stopP3394Bridge();
      expect(await wiring.maybeStartP3394Bridge()).toBeNull();
      expect(wiring.listP3394Peers()).toEqual([]);
      expect(wiring.listP3394Peers(true)).toContainEqual(expect.objectContaining({ agent_id: agentId, online: false, disabled: true }));
      expect(await ipc['p3394.peers.toggle']({ agentId, disabled: false })).toMatchObject({ ok: true });
      expect(wiring.getP3394PeerRegistry()?.resolve(agentId).ok).toBe(true);
      await ipc['p3394.remote.remove']({ id: result.node.id });
      expect(wiring.getP3394BridgeHandle()).toBeNull();
    } finally { await wiring.stopP3394Bridge(); }
  });

  it('discards a first CLI request after switching away and back to the same account', async () => {
    const wiring = await import('../../../../src/main/features/p3394_bridge/app-wiring');
    const { activateUser } = await import('../../../../src/main/features/users');
    const listen = vi.spyOn(http.Server.prototype, 'listen');
    try {
      expect(await wiring.maybeStartP3394Bridge()).toBeNull();
      vi.stubEnv('COGSEED_PC_DIR', SCRATCH_BASE);
      const pending = wiring.startRequestedGateway({ cli: 'hermes' });
      activateUser('another-boot-fixture');
      activateUser(uid);
      expect(await pending).toEqual({ ok: false, error: 'p3394_bridge_unavailable' });
      expect(await wiring.maybeStartP3394Bridge()).toBeNull();
      expect(listen).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      listen.mockRestore();
      await wiring.stopP3394Bridge();
    }
  });

  it('does not publish a queued start after quit', async () => {
    const wiring = await import('../../../../src/main/features/p3394_bridge/app-wiring');
    vi.stubEnv('COGSEED_P3394_PORT', String(await freePort()));
    try {
      const pending = wiring.maybeStartP3394Bridge();
      await wiring.stopP3394Bridge();
      expect(await pending).toBeNull();
      expect(wiring.getP3394BridgeHandle()).toBeNull();
    } finally { vi.unstubAllEnvs(); }
  });
});

describe('P3394 managed-gateway boot recovery (real bridge, P1-1)', () => {
  it('keeps the outbound service unavailable when the configured listener cannot bind', async () => {
    const server = http.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = process.env.COGSEED_P3394_PORT;
    process.env.COGSEED_P3394_PORT = String((server.address() as { port: number }).port);
    const wiring = await import('../../../../src/main/features/p3394_bridge/app-wiring');
    try {
      expect(await wiring.maybeStartP3394Bridge()).toBeNull();
      expect(wiring.getP3394BridgeInfo()).toBeNull();
      expect(wiring.getP3394OutboundHub()).toBeNull();
    } finally {
      await wiring.stopP3394Bridge();
      await new Promise<void>(resolve => server.close(() => resolve()));
      if (port === undefined) delete process.env.COGSEED_P3394_PORT;
      else process.env.COGSEED_P3394_PORT = port;
    }
  });

  it('retires the old account’s live process and recovers only the owner’s gateway on return', async () => {
    const wiring = await import('../../../../src/main/features/p3394_bridge/app-wiring');
    const { activateUser } = await import('../../../../src/main/features/users');
    const ownerFile = managedGatewayStateFile();
    try {
      expect(await wiring.maybeStartP3394Bridge()).toBeNull();
      const first = await wiring.startRequestedGateway({ cli: 'hermes', alias: 'Owner', binPath: '/bin/echo' });
      if (!first.ok) throw new Error(first.error);
      const saved = fs.readFileSync(ownerFile, 'utf8');
      const response = () => Response.json({ status: 'ready', models: [{ id: 'owner-only' }] });
      let deliver!: (value: Response) => void;
      const fetchModels = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(response())
        .mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
      try {
        expect((await inspectExternalGatewayModels('hermes')).status).toBe('ready');
        const pending = inspectExternalGatewayModels('hermes', { refresh: true });
        activateUser('another-boot-fixture');
        expect(wiring.getP3394BridgeHandle()).toBeNull();
        expect(wiring.getP3394OutboundHub()).toBeNull();
        const incoming = inspectExternalGatewayModels('hermes');
        deliver(response());
        expect(await pending).toMatchObject({ reason: 'account_changed', models: [] });
        expect(await incoming).toMatchObject({ reason: 'gateway_not_running', models: [] });
        expect((await inspectExternalGatewayModels('hermes')).models).toEqual([]);
      } finally { fetchModels.mockRestore(); }
      expect(wiring.getP3394BridgeHandle()).toBeNull();
      expect(wiring.getP3394OutboundHub()).toBeNull();
      expect(await wiring.maybeStartP3394Bridge()).toBeNull();
      expect(managedGatewayStateFile()).not.toBe(ownerFile);
      expect(listExternalGateways()).toEqual([]);
      expect(() => process.kill(first.value.pid, 0)).toThrow(/ESRCH/);
      expect(wiring.listP3394Peers(true)).toContainEqual(expect.objectContaining({
        agent_id: 'hermes', online: false, endpoints: [],
      }));
      const second = await wiring.startRequestedGateway({ cli: 'hermes', alias: 'Next', binPath: '/bin/echo' });
      if (!second.ok) throw new Error(second.error);
      expect(second.value.pid).not.toBe(first.value.pid);
      expect(second.value.alias).toBe('Next');
      expect(fs.readFileSync(ownerFile, 'utf8')).toBe(saved);
      activateUser(uid);
      expect(await wiring.maybeStartP3394Bridge()).not.toBeNull();
      expect(() => process.kill(second.value.pid, 0)).toThrow(/ESRCH/);
      expect(listExternalGateways()).toEqual([expect.objectContaining({ alias: 'Owner', running: true })]);
    } finally {
      await stopExternalGateway('hermes');
      await wiring.stopP3394Bridge();
      activateUser(uid);
    }
  }, 30_000);

  it('respawns a recorded gateway during bridge boot — bridgeInfo passed explicitly, not via the global handle', async () => {
    const { maybeStartP3394Bridge } = await import('../../../../src/main/features/p3394_bridge/app-wiring');
    // 预置"上次运行遗留"的托管网关记录（cli=hermes，真实可执行 CLI），模拟
    // 应用重启后 state 文件仍在、网关进程已被清掉的场景。
    const gatewayStateFile = managedGatewayStateFile();
    fs.mkdirSync(path.dirname(gatewayStateFile), { recursive: true });
    fs.writeFileSync(gatewayStateFile, JSON.stringify({
      schema_version: 1,
      gateways: [{ cli: 'hermes', agent_id: 'hermes', alias: 'BootHermes', bin: '/bin/echo', port: 1, pid: 0, started_at: new Date().toISOString() }],
    }));
    process.env.COGSEED_P3394_PORT = String(await freePort());
    process.env.COGSEED_P3394_TOKEN = 'boot-recover-token';
    const bridgeHandle = await maybeStartP3394Bridge();
    expect(bridgeHandle, 'bridge failed to start').not.toBeNull();
    if (!bridgeHandle) return;

    // respawn 在 buildBridge 内 await 完成，因此桥返回时 hermes 要么已注册、
    // 要么立即可见；这里再轮询一次兜底（防御性，注册是异步 hello）。
    const deadline = Date.now() + 15_000;
    let running = false;
    while (Date.now() < deadline && !running) {
      running = listExternalGateways().some((g) => g.cli === 'hermes' && g.running);
      if (!running) await new Promise((r) => setTimeout(r, 400));
    }
    expect(running, 'managed gateway was NOT recovered at boot (bridgeInfo lost?)').toBe(true);
    const listed = listExternalGateways().find((g) => g.cli === 'hermes');
    expect(listed?.alias).toBe('BootHermes');
  }, 60_000);
});
