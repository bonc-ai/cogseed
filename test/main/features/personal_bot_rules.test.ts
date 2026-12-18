import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('../../../src/main/model/client', () => ({
  async *streamChatWithModel() {
    yield { type: 'final', text: '' };
    yield { type: 'done' };
  },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
}));

/**
 * The rule store never reads asset bodies: it asks the existing Recall dispatch
 * path "is this asset injectable right now, and at which version". These stubs
 * answer exactly that question so the tests pin the personal-bot contract
 * (confirmed version, revoke, version drift) rather than Recall internals.
 */
const liveAssets = new Map<string, { id: string; version: string }>();

vi.mock('../../../src/main/features/recall/prompt-injection', () => ({
  async buildDispatchedAssetsPromptBlock(_userId: string, assetIds: string[]) {
    const granted = assetIds
      .map((id) => liveAssets.get(id))
      .filter((asset): asset is { id: string; version: string } => !!asset);
    return {
      promptBlock: granted.length ? `<asset-context>${granted.map((a) => `${a.id}@${a.version}`).join(',')}</asset-context>` : '',
      assetIds: granted.map((a) => a.id),
      assets: granted,
    };
  },
  async buildConfirmedProjectionPromptContext() {
    return { promptBlock: '', citations: [] };
  },
}));

type StubAgent = {
  agent_id: string;
  name: string;
  description_zh: string;
  description_en: string;
  source: 'custom' | 'marketplace';
  enabled: boolean;
};
let stubAgents: StubAgent[] = [];
let stubDispatchable = true;

vi.mock('../../../src/main/features/agents', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/main/features/agents')>(),
  async getAgentDispatchPolicy(_userId: string, agentId: string) {
    return { enabled: stubDispatchable && !!stubAgents.find(agent => agent.agent_id === agentId)?.enabled };
  },
  async getAgentForChatDispatch(_userId: string, agentId: string) {
    const agent = stubAgents.find((item) => item.agent_id === agentId);
    if (!agent || !stubDispatchable || agent.enabled === false) return null;
    return agent;
  },
  async listAgentsForUser() { return stubAgents; },
  isCliAgent: () => false,
  isP3394GatewayAgent: () => false,
}));

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';

function bot(): StubAgent {
  return {
    agent_id: 'dev-progress',
    name: '研发进度 Bot',
    description_zh: '',
    description_en: '',
    source: 'custom',
    enabled: true,
  };
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-pb-rules-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  stubAgents = [bot()];
  stubDispatchable = true;
  liveAssets.clear();
  liveAssets.set('aa-release-rule', { id: 'aa-release-rule', version: 'v3' });
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(async () => {
  await drainMainRuntimeForTest();
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadRules() {
  return import('../../../src/main/features/personal_bot_rules');
}

const input = {
  agentId: 'dev-progress',
  assetId: 'aa-release-rule',
  assetVersion: 'v3',
  purpose: 'release audit',
  sourceTaskId: 'cogseed-task-1',
};

describe('personal bot rules — confirmation', () => {
  it('stores the reference the user actually confirmed', async () => {
    const rules = await loadRules();
    const rule = await rules.confirmPersonalBotRule(TEST_UID, input);
    expect(rule).toMatchObject({ assetId: 'aa-release-rule', assetVersion: 'v3', purpose: 'release audit' });
    expect(rule.ruleId).toBe(rules.personalBotRuleId('cogseed-task-1', 'aa-release-rule'));
    expect(await rules.listPersonalBotRules(TEST_UID, 'dev-progress')).toHaveLength(1);
  });

  it('flags drift on ordinary Recall references without changing confirmed versions', async () => {
    const rules = await loadRules();
    await rules.confirmPersonalBotRule(TEST_UID, input);
    await rules.confirmPersonalBotRule(TEST_UID, { ...input, sourceTaskId: 'other-task' });
    const cognition = await import('../../../src/main/features/cognition/cognition-asset-read');
    const read = vi.spyOn(cognition, 'readCognitionAssetRecord').mockResolvedValue({
      id: input.assetId, ownerId: TEST_UID, version: 'v5', activeVersion: 'v4',
    } as never);
    try {
      const rows = await rules.listPersonalBotRules(TEST_UID, input.agentId);
      expect(rows.map(row => [row.assetVersion, row.versionChanged])).toEqual([['v3', true], ['v3', true]]);
      expect(read).toHaveBeenCalledTimes(1);
    } finally { read.mockRestore(); }
  });

  it('refuses to record a version the user did not see', async () => {
    const rules = await loadRules();
    await expect(rules.confirmPersonalBotRule(TEST_UID, { ...input, assetVersion: 'v2' }))
      .rejects.toMatchObject({ code: 'rule_version_changed' });
    expect(await rules.listPersonalBotRules(TEST_UID, 'dev-progress')).toHaveLength(0);
  });

  it('refuses an asset Recall will not inject', async () => {
    const rules = await loadRules();
    await expect(rules.confirmPersonalBotRule(TEST_UID, { ...input, assetId: 'aa-missing' }))
      .rejects.toMatchObject({ code: 'rule_asset_unavailable' });
  });

  it('keeps one reference per (task, asset) and updates it in place', async () => {
    const rules = await loadRules();
    await rules.confirmPersonalBotRule(TEST_UID, input);
    liveAssets.set('aa-release-rule', { id: 'aa-release-rule', version: 'v4' });
    await rules.confirmPersonalBotRule(TEST_UID, { ...input, assetVersion: 'v4', purpose: 'release audit v2' });

    const stored = await rules.listPersonalBotRules(TEST_UID, 'dev-progress');
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ assetVersion: 'v4', purpose: 'release audit v2' });
  });

  it('stops at the reference cap instead of silently dropping old rules', async () => {
    const rules = await loadRules();
    for (let i = 0; i < rules.MAX_PERSONAL_BOT_RULES; i += 1) {
      const assetId = `aa-rule-${i}`;
      liveAssets.set(assetId, { id: assetId, version: 'v1' });
      await rules.confirmPersonalBotRule(TEST_UID, { ...input, assetId, assetVersion: 'v1', sourceTaskId: `t-${i}` });
    }
    liveAssets.set('aa-one-more', { id: 'aa-one-more', version: 'v1' });
    await expect(rules.confirmPersonalBotRule(TEST_UID, {
      ...input, assetId: 'aa-one-more', assetVersion: 'v1', sourceTaskId: 't-more',
    })).rejects.toMatchObject({ code: 'rule_limit_reached' });
    expect(await rules.listPersonalBotRules(TEST_UID, 'dev-progress')).toHaveLength(rules.MAX_PERSONAL_BOT_RULES);
  });
});

describe('personal bot rules — revocation and assembly', () => {
  it('keeps the tombstone but stops injecting a revoked rule', async () => {
    const rules = await loadRules();
    const rule = await rules.confirmPersonalBotRule(TEST_UID, input);
    expect(await rules.revokePersonalBotRule(TEST_UID, 'dev-progress', rule.ruleId)).toBe(true);
    expect(await rules.revokePersonalBotRule(TEST_UID, 'dev-progress', rule.ruleId)).toBe(false);

    const stored = await rules.listPersonalBotRules(TEST_UID, 'dev-progress');
    expect(stored[0].revokedAt).toBeTruthy();

    const resolution = await rules.resolvePersonalBotRulesForRun(TEST_UID, 'dev-progress', 'release audit');
    expect(resolution.promptBlock).toBe('');
    expect(resolution.assets).toHaveLength(0);
    expect(resolution.dropped).toEqual([{ ruleId: rule.ruleId, assetId: 'aa-release-rule', reason: 'revoked' }]);
  });

  it('assembles a matching rule and reports why others are excluded', async () => {
    const rules = await loadRules();
    liveAssets.set('aa-stale', { id: 'aa-stale', version: 'v1' });
    liveAssets.set('aa-gone', { id: 'aa-gone', version: 'v1' });
    await rules.confirmPersonalBotRule(TEST_UID, input);
    await rules.confirmPersonalBotRule(TEST_UID, {
      ...input, assetId: 'aa-stale', assetVersion: 'v1', sourceTaskId: 'task-2',
    });
    await rules.confirmPersonalBotRule(TEST_UID, {
      ...input, assetId: 'aa-gone', assetVersion: 'v1', sourceTaskId: 'task-3',
    });
    // Drift the two extras: one upgraded, one no longer injectable.
    liveAssets.set('aa-stale', { id: 'aa-stale', version: 'v2' });
    liveAssets.delete('aa-gone');

    const resolution = await rules.resolvePersonalBotRulesForRun(TEST_UID, 'dev-progress', 'release audit');
    expect(resolution.assets).toEqual([{ id: 'aa-release-rule', version: 'v3' }]);
    expect(resolution.promptBlock).toContain('aa-release-rule@v3');
    expect(resolution.promptBlock).not.toContain('aa-stale');
    expect(resolution.dropped.map((item) => item.reason).sort()).toEqual(['unavailable', 'version_changed']);
  });

  it('returns nothing for a Bot with no confirmed rules', async () => {
    const rules = await loadRules();
    const resolution = await rules.resolvePersonalBotRulesForRun(TEST_UID, 'dev-progress');
    expect(resolution).toEqual({ promptBlock: '', assets: [], dropped: [] });
  });
});

describe('personal bot rules — conversation ownership', () => {
  it('resolves the bound Bot for a conversation and nothing for a plain one', async () => {
    const rules = await loadRules();
    const personalBot = await import('../../../src/main/features/personal_bot');
    const chats = await import('../../../src/main/features/chats');
    const opened = await personalBot.openPersonalBotConversation(TEST_UID, { agentId: 'dev-progress' });
    const plain = await chats.createConversation(TEST_UID, { agentId: 'dev-progress' });

    expect(await rules.personalBotAgentIdForConversation(TEST_UID, opened.conversation_id)).toBe('dev-progress');
    expect(await rules.personalBotAgentIdForConversation(TEST_UID, plain.conversation_id)).toBe('');
  });
});

describe('personal bot rules — mixed documents', () => {
  async function seed(raw: string) {
    const { userPersonalBotRulesFile } = await import('../../../src/main/paths');
    const file = userPersonalBotRulesFile(TEST_UID, input.agentId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, raw);
    return file;
  }

  it('keeps unknown fields, unknown rows, old IDs and tombstones across edits and reload', async () => {
    const rules = await loadRules();
    const { agentId, ...ref } = input;
    const legacy = { ...ref, confirmedAt: '2026-01-01', ruleId: 'legacy-id', future: [42] };
    const md = { ...legacy, ruleId: 'md-id', assetId: 'md-rule:manual:anchor' };
    const revoked = { ...legacy, ruleId: 'removed', assetId: 'aa-old', revokedAt: '2026-01-02' };
    const unknown = [null, 0, { ruleId: 'future', assetId: 'v2:unknown', extra: true }];
    const doc = { agentId, version: 1, extra: { keep: true }, rules: [legacy, md, revoked, ...unknown] };
    const file = await seed(JSON.stringify(doc));
    expect(await rules.listPersonalBotRules(TEST_UID, agentId)).toHaveLength(3);
    const replacement = await rules.confirmPersonalBotRule(TEST_UID, { ...input, purpose: 'audit' });
    expect(replacement.ruleId).toBe(legacy.ruleId);
    const other = await rules.confirmPersonalBotRule(TEST_UID, { ...input, sourceTaskId: 'other' });
    expect(await rules.revokePersonalBotRule(TEST_UID, agentId, legacy.ruleId)).toBe(true);
    vi.resetModules();
    const reloaded = await (await loadRules()).listPersonalBotRules(TEST_UID, agentId);
    const revokedAt = reloaded.find(item => item.ruleId === legacy.ruleId)?.revokedAt;
    expect(revokedAt).toBeTruthy();
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      ...doc, rules: [{ ...legacy, ...replacement, revokedAt }, md, revoked, ...unknown, other],
    });
  });

  it.each(['{invalid', '{}', 'null', '{"version":2,"agentId":"dev-progress","rules":[]}',
    '{"version":1,"agentId":"other","rules":[]}', '{"version":1,"agentId":"dev-progress","rules":{}}'])(
    'refuses to replace an unreadable document %s', async raw => {
      const file = await seed(raw);
      const rules = await loadRules();
      await expect(rules.confirmPersonalBotRule(TEST_UID, input)).rejects.toMatchObject({ code: 'invalid_rule' });
      await expect(rules.revokePersonalBotRule(TEST_UID, input.agentId, 'legacy')).rejects.toMatchObject({ code: 'invalid_rule' });
      expect(fs.readFileSync(file, 'utf8')).toBe(raw);
    });

  it('does not truncate long Markdown references or collapse duplicate confirmations', async () => {
    const rules = await loadRules();
    const prefix = 'a'.repeat(150);
    const ids = ['x', 'y'].map(suffix => 'md-rule:manual:' + prefix + suffix);
    const legacy = { ...input, confirmedAt: '2026-01-01' };
    await seed(JSON.stringify({ version: 1, agentId: input.agentId,
      rules: ids.map((assetId, i) => ({ ...legacy, assetId, ruleId: 'long-' + i })) }));
    expect(rules.personalBotRuleId('task', ids[0])).not.toBe(rules.personalBotRuleId('task', ids[1]));
    await Promise.all(['a', 'b', 'a'].map(sourceTaskId => rules.confirmPersonalBotRule(TEST_UID, { ...input, sourceTaskId })));
    const stored = await rules.listPersonalBotRules(TEST_UID, input.agentId);
    expect(stored).toHaveLength(4);
    expect(stored.map(row => row.assetId)).toEqual(expect.arrayContaining(ids));
    for (const assetId of [input.assetId + ' ', 'x'.repeat(161), ids[0] + 'z'.repeat(10),
      'md:manual', 'md-entity:manual:x', 'md-concept:manual:y', 'md-rule:manual:']) {
      await expect(rules.confirmPersonalBotRule(TEST_UID, { ...input, assetId })).rejects.toMatchObject({ code: 'invalid_asset_id' });
    }
    for (const field of [{ purpose: 'x'.repeat(201) }, { sourceTaskId: 'x'.repeat(161) }, { assetVersion: 'x'.repeat(61) }]) {
      await expect(rules.confirmPersonalBotRule(TEST_UID, { ...input, ...field })).rejects.toMatchObject({ code: 'invalid_rule' });
    }
  });
});
