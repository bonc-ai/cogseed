import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const UID = 'u1';
let root: string;
let previousWorkspace: string | undefined;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ds02-edit-name-'));
  previousWorkspace = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  (await import('../../../src/main/features/users')).activateUser(UID);
});

afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = previousWorkspace;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('DS-02 个人助手编辑名称规则', () => {
  it('keeps the same stable id and accepts the same legal display name as creation', async () => {
    const agents = await import('../../../src/main/features/agents');
    const created = await agents.createPersonalAssistantForUser(UID, {
      name: '研发 助手', description: '整理研发进度', icon: 'bot', color: 'blue',
      instructions: '整理研发进度',
    });
    const agentId = created.agent_id;
    expect(created.name).toBe('研发 助手');
    const updated = await agents.updateAgentSpecForUser(UID, agentId, {
      name: '研发 助手 v2', description_zh: '整理研发进度（新）',
    });
    expect(updated?.agent_id).toBe(agentId);
    expect(updated?.name).toBe('研发 助手 v2');
    const onDisk = JSON.parse(fs.readFileSync(path.join(root, UID, 'cloud', 'agents', agentId, 'agent.json'), 'utf8'));
    expect(onDisk.agent_id).toBe(agentId);
    expect(onDisk.name).toBe('研发 助手 v2');
  });

  it('does not widen the historical token rule for non-personal custom agents', async () => {
    const agents = await import('../../../src/main/features/agents');
    const dir = path.join(root, UID, 'cloud', 'agents', 'cli-agent');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
      agent_id: 'cli-agent', name: 'cli-agent', description_zh: 'CLI agent',
      source: 'custom', runtime: { kind: 'cli', cli: 'codex' }, workflow: '', skill_list: [],
    }, null, 2) + '\n');
    await expect(agents.updateAgentSpecForUser(UID, 'cli-agent', { name: 'cli agent' }))
      .rejects.toThrow(/unsupported characters|spaces are not allowed/);
  });
});
