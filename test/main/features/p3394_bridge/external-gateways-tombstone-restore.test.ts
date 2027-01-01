/**
 * 回归：用户显式「接入」某 CLI 后，版本迁移 tombstone 的同 CLI 旧 agent 必须
 * 恢复启用，否则它虽被 team-projection 复用、网关也已在线，却因
 * `component-enabled.json` 的 false 被 canAssociateWorkspaceAgent 拒绝，
 * 「协作助手 → 已接入的外部智能体」始终显示「暂无可添加的助手」。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCRATCH_BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-p3394-restore-'));
let previousVariant: string | undefined;
let previousBaseDir: string | undefined;
let previousWs: string | undefined;
const uid = 'u-restore-' + Math.random().toString(36).slice(2, 10);

beforeAll(async () => {
  previousVariant = process.env.COGSEED_RUNTIME_VARIANT;
  previousBaseDir = process.env.COGSEED_VARIANT_BASE_DIR;
  previousWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_VARIANT_BASE_DIR = SCRATCH_BASE;
  process.env.COGSEED_RUNTIME_VARIANT = 'cogseed';
  process.env.COGSEED_WORKSPACE_ROOT = path.join(SCRATCH_BASE, 'workspace');
  delete process.env.COGSEED_P3394_PORT;
  delete process.env.COGSEED_P3394_TOKEN;
  process.env.COGSEED_P3394_CONVERSATION = '0';
  const { activateUser } = await import('../../../../src/main/features/users');
  activateUser(uid);
});

afterAll(async () => {
  const { stopExternalGateway } = await import('../../../../src/main/features/p3394_bridge/external-gateways');
  await stopExternalGateway('hermes').catch(() => {});
  const wiring = await import('../../../../src/main/features/p3394_bridge/app-wiring');
  await wiring.stopP3394Bridge();
  if (previousVariant === undefined) delete process.env.COGSEED_RUNTIME_VARIANT;
  else process.env.COGSEED_RUNTIME_VARIANT = previousVariant;
  if (previousWs === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWs;
  if (previousBaseDir === undefined) delete process.env.COGSEED_VARIANT_BASE_DIR;
  else process.env.COGSEED_VARIANT_BASE_DIR = previousBaseDir;
  delete process.env.COGSEED_P3394_CONVERSATION;
  try { fs.rmSync(SCRATCH_BASE, { recursive: true, force: true }); } catch { /* best effort */ }
});

describe('P3394 explicit external connect restores migration tombstone agent', () => {
  it('re-enables only the connected CLI tombstone so workspace association becomes possible', async () => {
    const wiring = await import('../../../../src/main/features/p3394_bridge/app-wiring');
    const agents = await import('../../../../src/main/features/agents');
    const { userAgentsDir } = await import('../../../../src/main/paths');
    const { canAssociateWorkspaceAgent } = await import('../../../../src/main/features/personal_bot_workspace');
    const { p3394ExternalHandlers: ipc } = await import('../../../../src/main/ipc/p3394_external');
    expect(await wiring.maybeStartP3394Bridge()).toBeNull();

    const hermes = await agents.createCustomAgentForUser(uid, {
      name: 'LegacyHermes', description: 'migration fixture',
      runtime: { kind: 'p3394-gateway', cli: 'hermes' },
    });
    const codex = await agents.createCustomAgentForUser(uid, {
      name: 'LegacyCodex', description: 'migration fixture',
      runtime: { kind: 'p3394-gateway', cli: 'codex' },
    });
    if (!hermes || !codex) throw new Error('Expected fixture agents');
    for (const [agent, cli] of [[hermes, 'hermes'], [codex, 'codex']] as const) {
      const file = path.join(userAgentsDir(uid), agent.agent_id, 'agent.json');
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({
        ...raw,
        disabled_at: '2026-11-13T06:00:17.753Z',
        disabled_reason: 'cli-runtime-retired',
        disabled_runtime_kind: 'p3394-gateway',
        disabled_runtime_cli: cli,
      }, null, 2));
      await agents.setAgentEnabledForUser(uid, agent.agent_id, false);
    }

    const before = (await agents.listAgentAvailabilitySpecsForUser(uid))
      .find(row => row.agent.agent_id === hermes.agent_id)!;
    expect(before.agent.enabled).toBe(false);
    expect(canAssociateWorkspaceAgent(before)).toBe(false);

    const started = await ipc['p3394.external.start']({ cli: 'hermes', binPath: '/bin/echo' });
    expect(started).toMatchObject({ ok: true });

    const after = await agents.listAgentAvailabilitySpecsForUser(uid);
    const hermesAfter = after.find(row => row.agent.agent_id === hermes.agent_id)!;
    const codexAfter = after.find(row => row.agent.agent_id === codex.agent_id)!;
    expect(hermesAfter.agent.enabled).toBe(true);
    expect(canAssociateWorkspaceAgent(hermesAfter)).toBe(true);
    // 未重新接入的 CLI 保持退役停用，不被顺带激活。
    expect(codexAfter.agent.enabled).toBe(false);
  });
});
