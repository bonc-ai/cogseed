import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel() {
    yield { type: 'final', text: '' };
    yield { type: 'done' };
  },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
}));

const liveAssets = new Map<string, { id: string; version: string }>();

vi.mock('../../../../src/main/features/cognition/harness/context-block', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/main/features/cognition/harness/context-block')>(),
  async buildDispatchedAssetsPromptBlock(_userId: string, assetIds: string[]) {
    const granted = assetIds.map((id) => liveAssets.get(id)).filter(Boolean) as Array<{ id: string; version: string }>;
    return {
      promptBlock: granted.length ? `<personal-bot-rules>${granted.map((a) => `${a.id}@${a.version}`).join(',')}</personal-bot-rules>` : '',
      assetIds: granted.map((a) => a.id),
      assets: granted,
    };
  },
}));

type StubAgent = {
  agent_id: string; name: string; description_zh: string; description_en: string;
  source: 'custom' | 'marketplace'; enabled: boolean;
};
let stubAgents: StubAgent[] = [];

vi.mock('../../../../src/main/features/agents', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/main/features/agents')>(),
  async getAgentDispatchPolicy(_userId: string, agentId: string) {
    const agent = stubAgents.find((item) => item.agent_id === agentId);
    return agent ? { enabled: agent.enabled } : null;
  },
  async getAgentForChatDispatch(_userId: string, agentId: string) {
    return stubAgents.find((item) => item.agent_id === agentId) ?? null;
  },
  async listAgentsForUser() { return stubAgents; },
  isCliAgent: () => false,
  isP3394GatewayAgent: () => false,
}));

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-pb-inject-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  stubAgents = [{
    agent_id: 'dev-progress', name: '研发进度 Bot', description_zh: '', description_en: '',
    source: 'custom', enabled: true,
  }];
  liveAssets.clear();
  liveAssets.set('aa-release-rule', { id: 'aa-release-rule', version: 'v3' });
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(async () => {
  await drainMainRuntimeForTest();
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function setupRule() {
  const personalBot = await import('../../../../src/main/features/personal_bot');
  const rules = await import('../../../../src/main/features/personal_bot_rules');
  const opened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });
  const rule = await rules.confirmPersonalBotRule(TEST_UID, {
    agentId: 'dev-progress',
    assetId: 'aa-release-rule',
    assetVersion: 'v3',
    purpose: 'release audit',
    sourceTaskId: 'cogseed-task-1',
  });
  return { cid: opened.conversation_id, rule, rules };
}

async function loadAssembly() {
  return import('../../../../src/main/features/cogseed_backend/runtime-asset-context');
}

describe('personal bot rules in the runtime asset assembly', () => {
  it('injects a confirmed rule into the Bot conversation only', async () => {
    const { cid } = await setupRule();
    const { buildRuntimeAssetContextAssembly } = await loadAssembly();
    const chats = await import('../../../../src/main/features/chats');
    const plain = await chats.createConversation(TEST_UID, { agentId: 'dev-progress' });

    const bound = await buildRuntimeAssetContextAssembly(TEST_UID, cid);
    expect(bound.assetIds).toEqual(['aa-release-rule']);
    expect(bound.items).toHaveLength(1);
    expect(String(bound.items[0].content)).toContain('aa-release-rule@v3');

    // An ordinary conversation with the same Agent gets nothing: attribution is
    // the binding field, not who happens to be in the conversation.
    const unbound = await buildRuntimeAssetContextAssembly(TEST_UID, plain.conversation_id);
    expect(unbound).toEqual({ items: [], assetIds: [] });
  });

  it('stops injecting once the user revokes the rule', async () => {
    const { cid, rule, rules } = await setupRule();
    expect((await rules.revokePersonalBotRule(TEST_UID, 'dev-progress', rule.ruleId))).toBe(true);
    const { buildRuntimeAssetContextAssembly } = await loadAssembly();
    const assembly = await buildRuntimeAssetContextAssembly(TEST_UID, cid);
    expect(assembly).toEqual({ items: [], assetIds: [] });
  });

  it('stops injecting when the asset moved past the confirmed version', async () => {
    const { cid } = await setupRule();
    liveAssets.set('aa-release-rule', { id: 'aa-release-rule', version: 'v9' });
    const { buildRuntimeAssetContextAssembly } = await loadAssembly();
    const assembly = await buildRuntimeAssetContextAssembly(TEST_UID, cid);
    expect(assembly).toEqual({ items: [], assetIds: [] });
  });
});
