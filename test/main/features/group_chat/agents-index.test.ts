// Pin the `agents_index` block format used by `buildCommanderSystemPrompt`.
//
// Format (one entry per agent, ordered by insertion):
//   `\`read_file(<ROOT>/<id>/agent.json)\` — ROOT by Source:`
//   `- builtin: <abs path>`
//   `- platform: <abs path>`
//   `- custom:  <abs path>`
//   `Use these ROOT values verbatim. \`id:\` is tool-call input only — prose mentions agents as @<name>.`
//   ``
//   `- @<name> (Source: builtin|platform|custom, id: <agent_id>) — desc`
//   `  inputs: read agent.json before dispatch`   ← optional, only when inputs[] non-empty
//   `  interactive: true`                         ← optional, only when interactive=true
//
// Why these fixtures matter (added 2026-05): the prior format hid agent_id
// (to discourage hex-id leak in user prose) and put paths in a separate
// `## Resource locations` section, forcing commander to do a 2-step
// search_files + read_file dance to load any existing agent's spec. The
// new format inlines `id:` per entry + ROOT values right next to the
// entries, so commander goes 1 round-trip. Shipping this regression once
// would mean either (a) ROOT values gone → LLM falls back on training-prior
// `/data/custom/agents/<id>/` paths and trips E_PATH_OUT_OF_SCOPE, or
// (b) `id:` gone → commander can't find agent.json without the dance.
// The "@<name> in prose" hint relies on the existing `@<id>→@<name>`
// rewrite chain in router.ts; both layers together keep hex IDs out of
// user-visible bubbles.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u-agents-idx';

function customAgentsDir(): string {
  return path.join(tmpDir, TEST_UID, 'cloud', 'agents');
}
function builtinAgentsDir(): string {
  return path.join(tmpDir, TEST_UID, 'local', 'marketplace', 'agents');
}

function writeAgent(root: string, agent_id: string, body: Record<string, unknown>, installMeta?: Record<string, unknown>) {
  const dir = path.join(root, agent_id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'agent.json'),
    JSON.stringify({ agent_id, created_at: '2026-01-01', updated_at: '2026-01-01', ...body }),
  );
  if (installMeta) {
    fs.writeFileSync(path.join(dir, '_install.json'), JSON.stringify(installMeta));
  }
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-agentsidx-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  // Force fresh module loads so per-uid roots (resolved at paths.ts import time
  // for module-level constants) align with the test COGSEED_WORKSPACE_ROOT.
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function buildBlock(uid: string): Promise<string> {
  const bus = await import('../../../../src/main/features/group_chat/bus');
  return bus._buildAgentsIndexBlockForTest(uid);
}

describe('agents_index block — header + per-entry shape', () => {
  it('never expands an empty or bounded roster into a full dispatch scan', async () => {
    const agents = await import('../../../../src/main/features/agents');
    const prompts = await import('../../../../src/main/features/group_chat/bus-prompts');
    const list = vi.spyOn(agents, 'listChatDispatchableAgentsForUser');
    const get = vi.spyOn(agents, 'getAgentForChatDispatch');
    writeAgent(customAgentsDir(), 'visible', { name: 'Writer', description_en: 'Draft an article.' });
    writeAgent(customAgentsDir(), 'absent', { name: 'Hidden' });
    const empty = await prompts.buildAgentsIndexBlock(TEST_UID, []);
    expect(empty).toContain('read_file(<ROOT>/<id>/agent.json)');
    expect(empty.endsWith('(no agents)')).toBe(true);
    const personal = await prompts.buildPersonalBotCollaboratorsBlock(TEST_UID, []);
    expect(personal).toContain('No other local collaborators');
    expect(personal).toContain('list_collaboration_candidates');
    expect(personal).toContain('Never scan');
    expect(get).not.toHaveBeenCalled();
    const subset = await prompts.buildAgentsIndexBlock(TEST_UID, ['visible', 'visible', 'missing']);
    expect(subset).toContain('@Writer (Source: custom, id: visible)');
    expect(subset).not.toContain('Hidden');
    const invited = await prompts.buildPersonalBotCollaboratorsBlock(TEST_UID, ['visible']);
    expect(invited).toContain('Draft an article.');
    expect(invited).toContain('"id":"visible"');
    for (const block of [invited, personal]) {
      expect(block).not.toMatch(/Hidden|read_file|\(no agents\)|agent\.json/);
      expect(block).not.toContain(customAgentsDir());
      expect(block).not.toContain(builtinAgentsDir());
    }
    expect(get.mock.calls.map(call => call[1])).toEqual(['visible', 'visible']);
    expect(list).not.toHaveBeenCalled();
    get.mockRestore();
    list.mockRestore();
  });

  it('filters the stable catalog before dispatch, preserving order and one gateway per CLI', async () => {
    const agents = await import('../../../../src/main/features/agents');
    const prompts = await import('../../../../src/main/features/group_chat/bus-prompts');
    const runtime = { kind: 'p3394-gateway', cli: 'codex' };
    writeAgent(customAgentsDir(), 'gateway-old', { name: 'First', runtime });
    writeAgent(customAgentsDir(), 'gateway-new', { name: 'Second', runtime, created_at: '2026-02-01' });
    writeAgent(customAgentsDir(), 'helper', { name: 'Helper' });
    writeAgent(customAgentsDir(), 'private', { name: 'Private' });
    const expected = (await agents.listAgentDispatchSpecsForUser(TEST_UID))
      .map(a => a.agent_id).filter(id => id !== 'private');
    expect([...expected].sort()).toEqual(['gateway-old', 'helper']);
    const get = vi.spyOn(agents, 'getAgentForChatDispatch');
    const block = await prompts.buildAgentsIndexBlock(TEST_UID, [...expected].reverse().concat('gateway-new'));
    expect(get.mock.calls.map(call => call[1])).toEqual(expected);
    expect(block).not.toMatch(/Second|Private/);
    expect(block.indexOf('id: ' + expected[0])).toBeGreaterThan(0);
    expect(block.indexOf('id: ' + expected[0])).toBeLessThan(block.indexOf('id: ' + expected[1]));
    get.mockRestore();
  });

  it('keeps Creator prompts within their tool scope and suppresses candidate ids in display fields', async () => {
    const root = await import('../../../../src/main/features/personal_bot_collaboration');
    const prompts = await import('../../../../src/main/features/group_chat/bus-prompts');
    writeAgent(customAgentsDir(), 'private-key', { name: 'private-key', description_en: 'See private-key' });
    const block = await prompts.buildPersonalBotCollaboratorsBlock(TEST_UID, ['private-key'], false);
    expect(block + root.personalBotRootInstructions(false)).not.toMatch(/list_collaboration_candidates|marketplace/i);
    expect(block.match(/private-key/g)).toHaveLength(1); // Only the structured tool id.
    expect(block).toContain('"id":"private-key"');
  });

  it('grants installed assistant directory reads only to Commander in the bus', async () => {
    const { roleReadRoots } = await import('../../../../src/main/features/group_chat/turn-role-tools');
    for (const kind of ['agent', 'worker', 'commander'] as const) {
      const roots = roleReadRoots(TEST_UID, { id: kind, kind, joined_at: new Date().toISOString() });
      for (const dir of [customAgentsDir(), builtinAgentsDir()]) expect(roots.includes(dir)).toBe(kind === 'commander');
    }
  });

  it('uses the requested uid when the active user is different', async () => {
    writeAgent(customAgentsDir(), 'requested-agent', { name: 'RequestedAgent', description_en: 'Requested' });
    const otherUid = 'u-agents-active';
    const otherRoot = path.join(tmpDir, otherUid, 'cloud', 'agents');
    writeAgent(otherRoot, 'active-agent', { name: 'ActiveAgent', description_en: 'Active' });
    const users = await import('../../../../src/main/features/users');
    users.activateUser(otherUid);

    const text = await buildBlock(TEST_UID);

    expect(text).toContain('RequestedAgent');
    expect(text).not.toContain('ActiveAgent');
  });

  it('header carries Read pattern, resolved ROOT values, and anti-prior warning', async () => {
    writeAgent(customAgentsDir(), 'a1b2c3d4', { name: 'Alpha', description_zh: 'A', description_en: 'A' });
    writeAgent(builtinAgentsDir(), 'e5f6a7b8', { name: 'Beta', description_zh: 'B', description_en: 'B' });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain('`read_file(<ROOT>/<id>/agent.json)`');
    expect(text).toContain(`- builtin: ${path.resolve(builtinAgentsDir())}`);
    expect(text).toContain(`- platform: ${path.resolve(builtinAgentsDir())}`);
    expect(text).toContain(`- custom:  ${path.resolve(customAgentsDir())}`);
    expect(text).toContain('Use these ROOT values verbatim');
    expect(text).toContain('@<name>');
  });

  it('labels marketplace and packaged-seed agents distinctly', async () => {
    writeAgent(builtinAgentsDir(), 'platform-agent', { name: 'PlatformAgent', description_zh: 'P', description_en: 'P' });
    writeAgent(builtinAgentsDir(), 'builtin-agent', { name: 'BuiltinAgent', description_zh: 'B', description_en: 'B' }, { seed_source: 'builtin' });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain('@PlatformAgent (Source: platform, id: platform-agent) — P');
    expect(text).toContain('@BuiltinAgent (Source: builtin, id: builtin-agent) — B');
  });

  it('entry includes id: <agent_id> next to Source — commander needs it for read_file + <agent_id> sub-tag', async () => {
    writeAgent(customAgentsDir(), 'a1b2c3d4e5f6', { name: 'Reviewer', description_zh: 'R', description_en: 'R' });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain('@Reviewer (Source: custom, id: a1b2c3d4e5f6)');
  });

  it('marks agents with inputs so commander reads agent.json before dispatch', async () => {
    writeAgent(customAgentsDir(), 'agent-with-inputs', {
      name: 'WithInputs',
      description_zh: 'I',
      description_en: 'I',
      inputs: [{
        id: 'topic',
        type: 'text',
        required: true,
        default: '',
        label: 'Topic',
        description: 'should be stripped',
        options: [{ value: 'a', label: 'A' }],
        min: 1,
        max: 3,
      }],
    });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain('@WithInputs (Source: custom, id: agent-with-inputs) — I');
    expect(text).toContain('inputs: read agent.json before dispatch');
    expect(text).not.toContain('inputs_schema:');
    expect(text).not.toContain('"topic"');
    expect(text).not.toContain('"should be stripped"');
    expect(text).not.toContain('"Topic"');
    expect(text).not.toContain('"options"');
    expect(text).not.toContain('"default"');
    expect(text).not.toContain('"min"');
    expect(text).not.toContain('"max"');
  });

  it('does not mark agents without inputs, so commander can dispatch directly', async () => {
    writeAgent(customAgentsDir(), 'agent-no-inputs', {
      name: 'NoInputs',
      description_zh: 'N',
      description_en: 'N',
      inputs: [],
    });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain('@NoInputs (Source: custom, id: agent-no-inputs) — N');
    expect(text).not.toContain('inputs: read agent.json before dispatch');
  });

  it('marks interactive agents so commander can plan human-in-loop steps', async () => {
    writeAgent(customAgentsDir(), 'interactive-agent', {
      name: 'InteractiveTutor',
      description_zh: 'I',
      description_en: 'I',
      interactive: true,
    });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain('@InteractiveTutor (Source: custom, id: interactive-agent) — I');
    expect(text).toContain('interactive: true');
  });

  it('renders no marker lines for a plain agent (no inputs, non-interactive)', async () => {
    writeAgent(customAgentsDir(), 'plain-agent', {
      name: 'PlainAgent',
      description_zh: 'P',
      description_en: 'P',
    });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain('@PlainAgent (Source: custom, id: plain-agent) — P');
    expect(text).not.toContain('interactive:');
    expect(text).not.toContain('inputs: read agent.json');
  });

  it('renders compact agent descriptions in the index', async () => {
    writeAgent(customAgentsDir(), 'long-desc', {
      name: 'LongDesc',
      description_zh: '整理市场资料并输出摘要；适合竞品分析；触发词：市场、竞品',
      description_en: '',
    });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain('@LongDesc (Source: custom, id: long-desc) — 整理市场资料并输出摘要');
    expect(text).not.toContain('竞品分析');
    expect(text).not.toContain('触发词');
  });

  it('renders compact English agent descriptions in the index', async () => {
    writeAgent(customAgentsDir(), 'english-desc', {
      name: 'EnglishDesc',
      description_zh: '',
      description_en: 'Review pull requests. Suitable for static analysis and regression checks. Triggers: PR, review.',
    });
    const text = await buildBlock(TEST_UID);
    expect(text).toContain('@EnglishDesc (Source: custom, id: english-desc) — Review pull requests.');
    expect(text).not.toContain('Suitable for static analysis');
    expect(text).not.toContain('Triggers: PR');
  });

  it('returns header + (no agents) when no agents are present', async () => {
    const text = await buildBlock(TEST_UID);
    expect(text).toContain('`read_file(<ROOT>/<id>/agent.json)`');
    expect(text).toContain('(no agents)');
  });
});
