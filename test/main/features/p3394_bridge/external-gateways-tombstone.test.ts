/**
 * 回归：版本迁移 tombstone 的旧 CLI agent 不得封死「外接智能体」的「接入」入口。
 *
 * 1.5.0→2.1.0 的 version_migration.ts 把旧 cli / p3394-gateway agent 写
 * `disabled_reason: 'cli-runtime-retired'` 并在 component-enabled.json 置 false，
 * 本意只是让旧 agent 不再被调度（见 gateway-dispatch-gate.ts）。但
 * app-wiring.ts::reconcileBridge 把所有 disabled 的 gateway agent 的 cli 都加进
 * blockedClis，导致点「接入」直接返回 p3394_bridge_unavailable，任何 CLI 都起不来。
 *
 * 本测试用 `COGSEED_PC_DIR=<scratch>` 让网关脚本缺失：若桥放行了请求，会走到
 * p3394_gateway_script_missing；若仍被 blockedClis 挡住，则是 p3394_bridge_unavailable。
 * 同时验证「用户主动停用」（无 tombstone 标记）仍保留封禁语义。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const SCRATCH_BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-p3394-tombstone-'));
let previousVariant: string | undefined;
let previousBaseDir: string | undefined;
let previousWs: string | undefined;
const uid = 'u-tombstone-' + Math.random().toString(36).slice(2, 10);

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

describe('P3394 external start vs. migration tombstones', () => {
  it('lets a tombstoned legacy CLI agent be re-connected, while still blocking a user-disabled agent', async () => {
    const wiring = await import('../../../../src/main/features/p3394_bridge/app-wiring');
    const agents = await import('../../../../src/main/features/agents');
    const { userAgentsDir } = await import('../../../../src/main/paths');
    const { p3394ExternalHandlers: ipc } = await import('../../../../src/main/ipc/p3394_external');
    // 真实应用启动时 index.ts 会调用它写入 watching=true；否则所有 start 请求直接 unavailable。
    expect(await wiring.maybeStartP3394Bridge()).toBeNull();

    const tombstoned = await agents.createCustomAgentForUser(uid, {
      name: 'LegacyHermes', description: 'migration fixture',
      runtime: { kind: 'p3394-gateway', cli: 'hermes' },
    });
    const userDisabled = await agents.createCustomAgentForUser(uid, {
      name: 'LegacyCodex', description: 'user-disabled fixture',
      runtime: { kind: 'p3394-gateway', cli: 'codex' },
    });
    if (!tombstoned || !userDisabled) throw new Error('Expected fixture agents');

    const tombstoneFile = path.join(userAgentsDir(uid), tombstoned.agent_id, 'agent.json');
    const raw = JSON.parse(fs.readFileSync(tombstoneFile, 'utf8'));
    fs.writeFileSync(tombstoneFile, JSON.stringify({
      ...raw,
      disabled_at: '2026-11-13T06:00:17.753Z',
      disabled_reason: 'cli-runtime-retired',
      disabled_runtime_kind: 'p3394-gateway',
      disabled_runtime_cli: 'hermes',
    }, null, 2));
    await agents.setAgentEnabledForUser(uid, tombstoned.agent_id, false);
    await agents.setAgentEnabledForUser(uid, userDisabled.agent_id, false);

    vi.stubEnv('COGSEED_PC_DIR', SCRATCH_BASE);
    try {
      // 迁移 tombstone 不再进入 blockedClis → 桥放行，走到网关脚本检查。
      expect(await ipc['p3394.external.start']({ cli: 'hermes' }))
        .toMatchObject({ ok: false, error: 'p3394_gateway_script_missing' });
      // 用户主动停用的 agent 仍然封禁对应 CLI。
      expect(await ipc['p3394.external.start']({ cli: 'codex' }))
        .toMatchObject({ ok: false, error: 'p3394_bridge_unavailable' });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
