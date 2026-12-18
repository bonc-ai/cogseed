import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// listSpaces 内部动态 import('./agents')/('./skills') 构造真实有效集合；
// 用可变 fixture 模拟「当前用户可见资源」，验证失效数非空集合假阳性。
const visibleSkillIds = vi.hoisted(() => new Set<string>());
const visibleAgentIds = vi.hoisted(() => new Set<string>());
const externalCliAgentIds = vi.hoisted(() => new Set<string>());
const visibleSkillIdsByUser = vi.hoisted(() => new Map<string, Set<string>>());
const visibleAgentIdsByUser = vi.hoisted(() => new Map<string, Set<string>>());

vi.mock('../../../src/main/features/skills', () => ({
  listSkillCatalog: async () => Array.from(visibleSkillIds).map((id) => ({ id, name: id })),
  listSkillCatalogForUser: async (uid: string) => Array.from(visibleSkillIdsByUser.get(uid) || visibleSkillIds).map((id) => ({ id, name: id })),
}));
vi.mock('../../../src/main/features/agents', () => ({
  listAgents: async () => Array.from(visibleAgentIds).map((agent_id) =>
    externalCliAgentIds.has(agent_id)
      ? { agent_id, name: agent_id, runtime: { kind: 'cli', cli: agent_id } }
      : { agent_id, name: agent_id }),
  listAgentsForUser: async (uid: string) => Array.from(visibleAgentIdsByUser.get(uid) || visibleAgentIds).map((agent_id) =>
    externalCliAgentIds.has(agent_id)
      ? { agent_id, name: agent_id, runtime: { kind: 'cli', cli: agent_id } }
      : { agent_id, name: agent_id }),
}));

// S5：createSpaceFromTemplate 动态引入 template_refs；用可变表模拟本机引用状态（未列出 = ready）。
const refStates = vi.hoisted(() => new Map<string, string>());
vi.mock('../../../src/main/features/template_refs', () => ({
  resolveTemplateRefs: (_uid: string, refs: Array<{ kind: string; id: string }>) =>
    refs.map((ref) => ({ ref, state: refStates.get(`${ref.kind}:${ref.id}`) ?? 'ready' })),
}));

// 纯函数直接静态导入（无 WS_ROOT 依赖）
import {
  resolveSpaceResources,
  type Space,
} from '../../../src/main/features/spaces';

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'uSpc';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-spaces-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
  visibleSkillIdsByUser.clear();
  visibleAgentIdsByUser.clear();
  refStates.clear();
});

afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadSpaces() {
  return import('../../../src/main/features/spaces');
}

function makeSpace(over: Partial<Space> = {}): Space {
  return {
    space_id: 'sp_test',
    name: '测试空间',
    extra_skills: [],
    extra_agents: [],
    secondary_template_ids: [],
    created_at: '2026-08-06T00:00:00',
    updated_at: '2026-08-06T00:00:00',
    ...over,
  };
}

const validAll = {
  skills: new Set(['sk-a', 'sk-b', 'sk-c']),
  agents: new Set(['ag-1', 'ag-2']),
};

describe('spaces › resolveSpaceResources（纯函数）', () => {
  it('模板 bundle ∪ 空间 extra 并集、去重、保序', () => {
    const space = makeSpace({
      template_id: 'student', // student bundle: 5 cogseed skills + 3 cogseed agents
      extra_skills: ['sk-a', 'sk-b'],
      extra_agents: ['ag-1'],
    });
    // 注入 valid 使 student bundle 的 id 全有效
    const valid = {
      skills: new Set(['0e847fc8685e', '3def7f0eb34a', '4a8054f512e9', '4bb1813c8335', 'aef5bf07573f', 'sk-a', 'sk-b']),
      agents: new Set(['3bf780cd23be', '54f102b6c1ee', '5a5fe1598ed0', 'ag-1']),
    };
    const r = resolveSpaceResources(space, valid);
    expect(r.template?.templateId).toBe('student');
    expect(r.effective_skills).toEqual(['0e847fc8685e', '3def7f0eb34a', '4a8054f512e9', '4bb1813c8335', 'aef5bf07573f', 'sk-a', 'sk-b']);
    expect(r.effective_agents).toEqual(['3bf780cd23be', '54f102b6c1ee', '5a5fe1598ed0', 'ag-1']);
    expect(r.invalid_refs.skills).toEqual([]);
    expect(r.invalid_refs.agents).toEqual([]);
  });

  it('失效引用被过滤并归入 invalid_refs，不进 effective', () => {
    const space = makeSpace({
      template_id: 'student',
      extra_skills: ['sk-a', '__gone__'],
      extra_agents: ['__gone_agent__'],
    });
    const valid = {
      skills: new Set(['0e847fc8685e', '3def7f0eb34a', '4a8054f512e9', '4bb1813c8335', 'aef5bf07573f', 'sk-a']),
      agents: new Set(['3bf780cd23be', '54f102b6c1ee', '5a5fe1598ed0']),
    };
    const r = resolveSpaceResources(space, valid);
    expect(r.effective_skills).toEqual(['0e847fc8685e', '3def7f0eb34a', '4a8054f512e9', '4bb1813c8335', 'aef5bf07573f', 'sk-a']);
    expect(r.effective_agents).toEqual(['3bf780cd23be', '54f102b6c1ee', '5a5fe1598ed0']);
    expect(r.invalid_refs.skills).toEqual(['__gone__']);
    expect(r.invalid_refs.agents).toEqual(['__gone_agent__']);
  });

  it('无模板（template_id 缺省）→ template null，effective = extra 过滤后', () => {
    const space = makeSpace({ template_id: undefined, extra_skills: ['sk-a', '__gone__'] });
    const r = resolveSpaceResources(space, validAll);
    expect(r.template).toBeNull();
    expect(r.effective_skills).toEqual(['sk-a']);
    expect(r.invalid_refs.skills).toEqual(['__gone__']);
  });

  it('模板存在但无 bundle（旧模板兼容）→ 仅 extra', () => {
    // template_id 指向 fde（v1.1.0 有 bundle），这里直接构造无 bundle 的 space 用未知模板 id
    const space = makeSpace({ template_id: '__no_bundle_tpl__', extra_skills: ['sk-a'] });
    const r = resolveSpaceResources(space, validAll);
    expect(r.template).toBeNull();
    expect(r.effective_skills).toEqual(['sk-a']);
    expect(r.effective_agents).toEqual([]);
  });

  it('空配置（无模板无 extra）→ 全空数组（调用方据此判定全局可见）', () => {
    const r = resolveSpaceResources(makeSpace(), validAll);
    expect(r.effective_skills).toEqual([]);
    expect(r.effective_agents).toEqual([]);
    expect(r.invalid_refs.skills).toEqual([]);
  });

  it('base_agent 映射的成员进 effective_agents（基础 Agent 与指挥官同层，必须可派发）', () => {
    const r = resolveSpaceResources(makeSpace(), validAll, { baseAgentAgentIds: ['ag-2'] });
    expect(r.effective_agents).toEqual(['ag-2']);
  });

  it('base_agent 映射成员与 extra 重复 → 去重不重复计数', () => {
    const r = resolveSpaceResources(
      makeSpace({ extra_agents: ['ag-2'] }),
      validAll,
      { baseAgentAgentIds: ['ag-2'] },
    );
    expect(r.effective_agents).toEqual(['ag-2']);
  });

  it('base_agent 映射的成员不在有效集 → 归 invalid_refs（与 extra 同语义）', () => {
    const r = resolveSpaceResources(makeSpace(), validAll, { baseAgentAgentIds: ['__gone_base__'] });
    expect(r.effective_agents).toEqual([]);
    expect(r.invalid_refs.agents).toEqual(['__gone_base__']);
  });

  it('base_agent 映射兼容网关外接 CLI——源码契约', () => {
    // 网关外接 CLI 的 runtime.kind 是 'p3394-gateway'，不是 'cli'。
    // baseAgentToAgentId 若只认 'cli'，空间 base_agents 选了外接 CLI
    // 也映射不到成员 → effective_agents 缺它 → 空间会话 @ tab 看不到
    // （回归：2026-08-17 实机）。此处做源码级契约保护。
    const source = fs.readFileSync(path.join(__dirname, '../../../src/main/features/spaces.ts'), 'utf8');
    const start = source.indexOf('function baseAgentToAgentId');
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, start + 1200);
    expect(body).toContain("a.runtime.kind === 'cli' || a.runtime.kind === 'p3394-gateway'");
  });

  it('extra 与 bundle 重复的 id 去重（保留模板优先序）', () => {
    const space = makeSpace({
      template_id: 'student',
      extra_skills: ['0e847fc8685e', 'sk-b'], // 0e847fc8685e 与 bundle 重复
    });
    const valid = {
      skills: new Set(['0e847fc8685e', '3def7f0eb34a', '4a8054f512e9', '4bb1813c8335', 'aef5bf07573f', 'sk-b']),
      agents: new Set(['3bf780cd23be', '54f102b6c1ee', '5a5fe1598ed0']),
    };
    const r = resolveSpaceResources(space, valid);
    const seen = new Set<string>();
    for (const s of r.effective_skills) {
      expect(seen.has(s)).toBe(false); // 无重复
      seen.add(s);
    }
    expect(r.effective_skills.filter((s) => s === '0e847fc8685e').length).toBe(1);
  });

  it('多模板（主+副）：主+副 bundle ∪ extra 并集去重', () => {
    // 主模板 student (5 skills, 3 agents) + 副模板 scholar (5 skills, 3 agents)
    const space = makeSpace({
      primary_template_id: 'student',
      secondary_template_ids: ['scholar'],
      extra_skills: ['sk-extra'],
    });
    const valid = {
      skills: new Set([
        '0e847fc8685e','3def7f0eb34a','4a8054f512e9','4bb1813c8335','aef5bf07573f', // student
        '17b2d5e85d87','2b7f7c8621d5','4ff31e1cab6f','6c5609e76cf0','86cea925e282', // scholar
        'sk-extra',
      ]),
      agents: new Set([
        '3bf780cd23be','54f102b6c1ee','5a5fe1598ed0', // student
        '37054bcc1740','57f6f828af9f','a37e8dbcc57e', // scholar
      ]),
    };
    const r = resolveSpaceResources(space, valid);
    expect(r.template?.templateId).toBe('student');
    expect(r.secondary_templates.length).toBe(1);
    expect(r.secondary_templates[0].templateId).toBe('scholar');
    // 两模板 skill 并集 (5+5+1=11) 全部有效
    expect(r.effective_skills.length).toBe(11);
    // 两模板 agent 并集 (3+3=6) 全部有效
    expect(r.effective_agents.length).toBe(6);
  });

  it('多模板：副模板与主模板同 id → 去重跳过', () => {
    const space = makeSpace({
      primary_template_id: 'student',
      secondary_template_ids: ['student', 'scholar'],
    });
    const valid = {
      skills: new Set([
        '0e847fc8685e','3def7f0eb34a','4a8054f512e9','4bb1813c8335','aef5bf07573f',
        '17b2d5e85d87','2b7f7c8621d5','4ff31e1cab6f','6c5609e76cf0','86cea925e282',
      ]),
      agents: new Set([
        '3bf780cd23be','54f102b6c1ee','5a5fe1598ed0',
        '37054bcc1740','57f6f828af9f','a37e8dbcc57e',
      ]),
    };
    const r = resolveSpaceResources(space, valid);
    // secondary_templates 不含同 id 的主模板
    expect(r.secondary_templates.length).toBe(1);
    expect(r.secondary_templates[0].templateId).toBe('scholar');
    // 不重复计数
    expect(r.effective_skills.length).toBe(10);
  });

  it('兼容旧 template_id 字段 = primary_template_id', () => {
    // 旧数据只有 template_id，无 primary
    const space = makeSpace({ template_id: 'student', extra_skills: ['sk-a'] });
    const valid = {
      skills: new Set(['0e847fc8685e','3def7f0eb34a','4a8054f512e9','4bb1813c8335','aef5bf07573f','sk-a']),
      agents: new Set(['3bf780cd23be','54f102b6c1ee','5a5fe1598ed0']),
    };
    const r = resolveSpaceResources(space, valid);
    expect(r.template?.templateId).toBe('student');
    expect(r.secondary_templates).toEqual([]);
    expect(r.effective_skills.length).toBe(6);
  });
});

describe('spaces › CRUD', () => {
  it('create → list → get → update → delete 全链路', async () => {
    const spaces = await loadSpaces();
    const created = await spaces.createSpace(TEST_UID, { name: '毕业论文' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const sid = created.space.space_id;
    expect(sid).toMatch(/^sp_[0-9a-f]{12}$/);
    expect(created.space.name).toBe('毕业论文');
    expect(created.space.system_name_key).toBeUndefined();

    const list = await spaces.listSpaces(TEST_UID);
    expect(list.length).toBe(1);
    expect(list[0].space_id).toBe(sid);
    expect(list[0].template_name).toBeUndefined();
    expect(list[0].skill_count).toBe(0);

    const got = await spaces.getSpace(TEST_UID, sid);
    expect(got?.space_id).toBe(sid);

    const renamed = await spaces.updateSpace(TEST_UID, sid, { name: '论文 v2' });
    expect(renamed.ok).toBe(true);
    if (!renamed.ok) return;
    expect(renamed.space.name).toBe('论文 v2');
    expect(renamed.space.system_name_key).toBeUndefined();
    expect(renamed.space.updated_at >= created.space.created_at).toBe(true);

    const del = await spaces.deleteSpace(TEST_UID, sid);
    expect(del.ok).toBe(true);
    expect((await spaces.listSpaces(TEST_UID)).length).toBe(0);
  });

  it('system default name key persists until a user rename clears it', async () => {
    const spaces = await loadSpaces();
    const created = await spaces.createSpace(TEST_UID, {
      name: '临时空间',
      system_name_key: 'onboarding.temporary_space',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.space.system_name_key).toBe('onboarding.temporary_space');

    const updated = await spaces.updateSpace(TEST_UID, created.space.space_id, { name: '我的空间' });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.space.name).toBe('我的空间');
    expect(updated.space.system_name_key).toBeUndefined();
  });

  it('updates project and resource selections atomically while preserving unrelated additions', async () => {
    const spaces = await loadSpaces();
    const created = await spaces.createSpace(TEST_UID, { name: 'Project settings', extra_skills: ['old-skill'] });
    if (!created.ok) throw new Error('workspace fixture could not be created');
    const sid = created.space.space_id;
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-space-project-edit-'));
    try {
      await spaces.addSpaceResource(TEST_UID, sid, 'skill', 'concurrent-skill');
      const edits = { name: 'Edited project', skillChanges: { add: ['new-skill'], remove: ['old-skill'] } };
      await expect(spaces.updateSpace(TEST_UID, sid, { ...edits, projectDir: path.join(project, 'missing') }))
        .resolves.toEqual({ ok: false, error: 'project_dir_not_found' });
      expect(await spaces.getSpace(TEST_UID, sid)).toMatchObject({
        name: 'Project settings', extra_skills: ['old-skill', 'concurrent-skill'],
      });
      await expect(spaces.updateSpace(TEST_UID, sid, { ...edits, projectDir: project })).resolves.toMatchObject({ ok: true });
      expect(await spaces.getSpace(TEST_UID, sid)).toMatchObject({
        name: 'Edited project', extra_skills: ['concurrent-skill', 'new-skill'], project_dir: fs.realpathSync(project),
      });
      await expect(spaces.updateSpace(TEST_UID, sid, { projectDir: null })).resolves.toMatchObject({ ok: true });
      expect((await spaces.getSpace(TEST_UID, sid))?.project_dir).toBeUndefined();
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  it('rejects arbitrary system name keys instead of persisting them', async () => {
    const spaces = await loadSpaces();
    const created = await spaces.createSpace(TEST_UID, {
      name: '普通空间',
      system_name_key: 'user.content.name',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.space.system_name_key).toBeUndefined();
  });

  it('persists system name keys only for a matching built-in default name', async () => {
    const spaces = await loadSpaces();
    const mismatched = await spaces.createSpace(TEST_UID, {
      name: '客户项目',
      system_name_key: 'ws.scenario.workplace.name',
    });
    expect(mismatched.ok).toBe(true);
    if (!mismatched.ok) return;
    expect(mismatched.space.system_name_key).toBeUndefined();

    const unknown = await spaces.createSpace(TEST_UID, {
      name: '普通空间',
      system_name_key: 'ws.scenario.not_a_real_scenario.name',
    });
    expect(unknown.ok).toBe(true);
    if (!unknown.ok) return;
    expect(unknown.space.system_name_key).toBeUndefined();
  });

  it('does not create duplicate Space names across localized system defaults', async () => {
    const spaces = await loadSpaces();
    const chinese = await spaces.createSpace(TEST_UID, {
      name: '职场',
      system_name_key: 'ws.scenario.workplace.name',
    });
    expect(chinese.ok).toBe(true);
    if (!chinese.ok) return;

    const english = await spaces.createSpace(TEST_UID, {
      name: 'Workplace',
      system_name_key: 'ws.scenario.workplace.name',
    });
    expect(english.ok).toBe(false);
    if (!english.ok) expect(english.error).toBe('name_dup');

    const userAlias = await spaces.createSpace(TEST_UID, { name: 'Workplace' });
    expect(userAlias.ok).toBe(false);
    if (!userAlias.ok) expect(userAlias.error).toBe('name_dup');
  });

  it('create 拒绝空名 / 重名', async () => {
    const spaces = await loadSpaces();
    const r1 = await spaces.createSpace(TEST_UID, { name: '  ' });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error).toBe('name_empty');

    const ok = await spaces.createSpace(TEST_UID, { name: 'Alpha' });
    expect(ok.ok).toBe(true);
    const dup = await spaces.createSpace(TEST_UID, { name: 'alpha' });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error).toBe('name_dup');
  });

  it('create 可带 primary_template_id + secondary_template_ids；兼容旧字段归一化', async () => {
    const spaces = await loadSpaces();
    const created = await spaces.createSpace(TEST_UID, {
      name: '多角色空间',
      primary_template_id: 'student',
      secondary_template_ids: ['scholar', 'fde'],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.space.primary_template_id).toBe('student');
    expect(created.space.template_id).toBe('student'); // 同步兼容字段
    expect(created.space.secondary_template_ids).toEqual(['scholar', 'fde']);

    // 旧 template_id 兼容 create
    const oldStyle = await spaces.createSpace(TEST_UID, { name: '旧款空间', template_id: 'scholar' });
    expect(oldStyle.ok).toBe(true);
    if (!oldStyle.ok) return;
    expect(oldStyle.space.primary_template_id).toBe('scholar');
    expect(oldStyle.space.template_id).toBe('scholar');
    expect(oldStyle.space.secondary_template_ids).toEqual([]);

    // update 换主+副模板
    const swapped = await spaces.updateSpace(TEST_UID, created.space.space_id, {
      primary_template_id: 'product_manager',
      secondary_template_ids: [],
    });
    expect(swapped.ok).toBe(true);
    if (!swapped.ok) return;
    expect(swapped.space.primary_template_id).toBe('product_manager');
    expect(swapped.space.secondary_template_ids).toEqual([]);
  });

  it('create 可带 template_id + icon；update 可换模板且保留 extra', async () => {
    const spaces = await loadSpaces();
    const created = await spaces.createSpace(TEST_UID, { name: '学生空间', template_id: 'student', icon: '📘' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.space.template_id).toBe('student');
    expect(created.space.icon).toBe('📘');

    await spaces.addSpaceResource(TEST_UID, created.space.space_id, 'skill', 'sk-a');
    const swapped = await spaces.updateSpace(TEST_UID, created.space.space_id, { template_id: 'scholar' });
    expect(swapped.ok).toBe(true);
    if (!swapped.ok) return;
    expect(swapped.space.template_id).toBe('scholar');
    expect(swapped.space.extra_skills).toEqual(['sk-a']); // 换模板保留 extra
  });

  it('资源增删：去重追加 / 移除', async () => {
    const spaces = await loadSpaces();
    const created = await spaces.createSpace(TEST_UID, { name: 'R' });
    if (!created.ok) throw new Error('create failed');
    const sid = created.space.space_id;

    const a1 = await spaces.addSpaceResource(TEST_UID, sid, 'skill', 'sk-a');
    expect(a1.ok).toBe(true);
    const a2 = await spaces.addSpaceResource(TEST_UID, sid, 'skill', 'sk-a'); // 去重
    if (!a2.ok) throw new Error('add failed');
    expect(a2.resources.extra_skills).toEqual(['sk-a']);

    const r = await spaces.removeSpaceResource(TEST_UID, sid, 'skill', 'sk-a');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.resources.extra_skills).toEqual([]);
  });

  it('deleteSpace 删除带 main_skill_ref 引用的空间（引用不阻碍删除）', async () => {
    const spaces = await loadSpaces();
    const space = await spaces.createSpace(TEST_UID, {
      name: 'S',
      main_skill_ref: { asset_id: 'asset-a', version: '1.0.0' },
    });
    if (!space.ok) throw new Error('create failed');
    expect(space.space.main_skill_ref?.asset_id).toBe('asset-a');

    const del = await spaces.deleteSpace(TEST_UID, space.space.space_id);
    expect(del.ok).toBe(true);
    if (!del.ok) return;
    expect(await spaces.getSpace(TEST_UID, space.space.space_id)).toBeNull();
    expect((await spaces.listSpaces(TEST_UID)).some((s) => s.space_id === space.space.space_id)).toBe(false);
  });

  it('deleteSpace 清空该空间会话的 space_id（会话落到最近任务，不残留）', async () => {
    const spaces = await loadSpaces();
    const chats = await import('../../../src/main/features/chats');
    const created = await spaces.createSpace(TEST_UID, { name: '待删空间' });
    if (!created.ok) throw new Error('create failed');
    const sid = created.space.space_id;
    // 两条会话绑定到该空间
    const c1 = await chats.createConversation(TEST_UID, { title: 'a', spaceId: sid });
    const c2 = await chats.createConversation(TEST_UID, { title: 'b', spaceId: sid });
    expect((await chats.listSpaceConversations(TEST_UID, sid)).length).toBe(2);

    const del = await spaces.deleteSpace(TEST_UID, sid);
    expect(del.ok).toBe(true);

    // 会话 space_id 已清空（落到最近任务），不再归属已删空间
    const back1 = await chats.getConversation(TEST_UID, c1.conversation_id);
    const back2 = await chats.getConversation(TEST_UID, c2.conversation_id);
    expect(back1?.space_id).toBeUndefined();
    expect(back2?.space_id).toBeUndefined();
    expect((await chats.listSpaceConversations(TEST_UID, sid)).length).toBe(0);
  });

  it('pruneInvalidSpaceResources 清理失效引用', async () => {
    const spaces = await loadSpaces();
    const created = await spaces.createSpace(TEST_UID, { name: 'P' });
    if (!created.ok) throw new Error('create failed');
    await spaces.addSpaceResource(TEST_UID, created.space.space_id, 'skill', '__gone__');
    await spaces.addSpaceResource(TEST_UID, created.space.space_id, 'skill', 'sk-a');

    const pruned = await spaces.pruneInvalidSpaceResources(TEST_UID, created.space.space_id, validAll);
    expect(pruned.ok).toBe(true);
    if (!pruned.ok) return;
    expect(pruned.removed).toEqual(['__gone__']);
    const got = await spaces.getSpace(TEST_UID, created.space.space_id);
    expect(got?.extra_skills).toEqual(['sk-a']);
  });

  it('空间文件损坏 → getSpace 返回 null（降级不抛错）', async () => {
    const spaces = await loadSpaces();
    const created = await spaces.createSpace(TEST_UID, { name: 'X' });
    if (!created.ok) throw new Error('create failed');
    const meta = path.join(tmpDir, TEST_UID, 'cloud', 'spaces', `${created.space.space_id}.json`);
    fs.writeFileSync(meta, '{ broken json', 'utf-8');
    const got = await spaces.getSpace(TEST_UID, created.space.space_id);
    expect(got).toBeNull();
    // listSpaces 跳过坏文件
    const list = await spaces.listSpaces(TEST_UID);
    expect(list.length).toBe(0);
  });
});

describe('spaces › resolveSpaceScope（会话作用域，T4.1）', () => {
  it('spaceId 空 → null（全局可见）', async () => {
    const spaces = await loadSpaces();
    expect(await spaces.resolveSpaceScope(TEST_UID, null)).toBeNull();
    expect(await spaces.resolveSpaceScope(TEST_UID, '')).toBeNull();
    expect(await spaces.resolveSpaceScope(TEST_UID, undefined)).toBeNull();
  });

  it('空间不存在 → null（降级全局可见）', async () => {
    const spaces = await loadSpaces();
    expect(await spaces.resolveSpaceScope(TEST_UID, 'sp_nonexistent')).toBeNull();
  });

  it('空配置（无模板无 extra）→ null（裁决 S1：全局可见）', async () => {
    visibleSkillIds.clear();
    visibleAgentIds.clear();
    const spaces = await loadSpaces();
    const created = await spaces.createSpace(TEST_UID, { name: '空空间' });
    if (!created.ok) throw new Error('create failed');
    expect(await spaces.resolveSpaceScope(TEST_UID, created.space.space_id)).toBeNull();
  });

  it('有有效 extra 技能/智能体 → 严格作用域 {skills, agents}', async () => {
    visibleSkillIds.clear();
    visibleAgentIds.clear();
    visibleSkillIds.add('sk-a');
    visibleAgentIds.add('ag-1');
    const spaces = await loadSpaces();
    const created = await spaces.createSpace(TEST_UID, { name: '作用域空间' });
    if (!created.ok) throw new Error('create failed');
    await spaces.addSpaceResource(TEST_UID, created.space.space_id, 'skill', 'sk-a');
    await spaces.addSpaceResource(TEST_UID, created.space.space_id, 'agent', 'ag-1');
    const scope = await spaces.resolveSpaceScope(TEST_UID, created.space.space_id);
    expect(scope).toEqual({ skills: ['sk-a'], agents: ['ag-1'] });
  });

  it('全部引用失效 → null（派生集全空 → 全局可见，S1）', async () => {
    visibleSkillIds.clear();
    visibleAgentIds.clear();
    const spaces = await loadSpaces();
    const created = await spaces.createSpace(TEST_UID, { name: '失效空间' });
    if (!created.ok) throw new Error('create failed');
    await spaces.addSpaceResource(TEST_UID, created.space.space_id, 'skill', '__gone__');
    expect(await spaces.resolveSpaceScope(TEST_UID, created.space.space_id)).toBeNull();
  });
});

describe('spaces › listSpaces 失效数（真实有效集合，假阳性回归）', () => {
  it('deduplicates role display names in primary-first order without changing role ids', async () => {
    const catalog = await import('../../../src/main/features/personal_ontology_contract');
    const lookup = vi.spyOn(catalog, 'getRoleTemplateCatalogEntry').mockImplementation((id) => ({
      templateId: id, name: id === 'secondary' ? 'Researcher' : 'Product manager',
      description: '', bundle: { skillIds: [], agentIds: [] },
    }) as any);
    try {
      const spaces = await loadSpaces();
      const created = await spaces.createSpace(TEST_UID, {
        name: 'Role ordering', primary_template_id: 'primary',
        secondary_template_ids: ['same-name', 'secondary'],
      });
      expect(created.ok).toBe(true);
      const [listed] = await spaces.listSpaces(TEST_UID);
      expect(listed.template_names).toBe('Product manager Researcher');
      expect(listed.template_name).toBe('Product manager');
      expect(listed.primary_template_id).toBe('primary');
      expect(listed.secondary_template_ids).toEqual(['same-name', 'secondary']);
    } finally {
      lookup.mockRestore();
    }
  });

  // student bundle: 5 cogseed skills + 3 cogseed agents
  const BUNDLE_SKILLS = ['0e847fc8685e', '3def7f0eb34a', '4a8054f512e9', '4bb1813c8335', 'aef5bf07573f'];
  const BUNDLE_AGENTS = ['3bf780cd23be', '54f102b6c1ee', '5a5fe1598ed0'];

  beforeEach(() => {
    visibleSkillIds.clear();
    visibleAgentIds.clear();
  });

  it('引用全部有效 → invalid_count = 0（空集合假阳性回归）', async () => {
    BUNDLE_SKILLS.forEach((id) => visibleSkillIds.add(id));
    BUNDLE_AGENTS.forEach((id) => visibleAgentIds.add(id));
    visibleSkillIds.add('sk-a');
    visibleAgentIds.add('ag-1');

    const spaces = await loadSpaces();
    const created = await spaces.createSpace(TEST_UID, { name: '有效空间', template_id: 'student' });
    if (!created.ok) throw new Error('create failed');
    await spaces.addSpaceResource(TEST_UID, created.space.space_id, 'skill', 'sk-a');
    await spaces.addSpaceResource(TEST_UID, created.space.space_id, 'agent', 'ag-1');

    const list = await spaces.listSpaces(TEST_UID);
    const me = list.find((s) => s.space_id === created.space.space_id);
    expect(me).toBeDefined();
    expect(me?.skill_count).toBe(6); // bundle 5 + extra 1
    // 空间可用智能体：清单只含 CogSeed + 外接智能体；模板引用的内置 Agent 不计入
    expect(me?.agent_count).toBe(1);
    expect(me?.usable_agents).toEqual(['commander']);
    expect(me?.invalid_count).toBe(0); // 全有效 → 不误报失效
  });

  it('空间可用智能体：可用清单 = CogSeed + 外接智能体（模板内置 Agent 不计入）', async () => {
    BUNDLE_AGENTS.forEach((id) => visibleAgentIds.add(id)); // 内置 Agent 可见（模板引用）
    visibleAgentIds.add('ag-1');
    const extId = 'agent-claude-code';
    visibleAgentIds.add(extId);
    externalCliAgentIds.add(extId); // 外接 CLI：runtime.kind=cli

    const spaces = await loadSpaces();
    const created = await spaces.createSpace(TEST_UID, { name: '外接空间', template_id: 'student', base_agents: [extId] });
    if (!created.ok) throw new Error('create failed');

    const list = await spaces.listSpaces(TEST_UID);
    const me = list.find((s) => s.space_id === created.space.space_id);
    expect(me).toBeDefined();
    // 外接智能体 + CogSeed；模板 bundle 3 个内置 Agent 不进清单
    expect(me?.usable_agents).toEqual(['commander', extId]);
    expect(me?.agent_count).toBe(2);
  });

  it('失效引用计入 invalid_count，有效引用不误报', async () => {
    BUNDLE_SKILLS.forEach((id) => visibleSkillIds.add(id));
    BUNDLE_AGENTS.forEach((id) => visibleAgentIds.add(id));
    // sk-a 有效、__gone__ 无效
    visibleSkillIds.add('sk-a');

    const spaces = await loadSpaces();
    const created = await spaces.createSpace(TEST_UID, { name: '混合空间', template_id: 'student' });
    if (!created.ok) throw new Error('create failed');
    await spaces.addSpaceResource(TEST_UID, created.space.space_id, 'skill', 'sk-a');
    await spaces.addSpaceResource(TEST_UID, created.space.space_id, 'skill', '__gone__');
    await spaces.addSpaceResource(TEST_UID, created.space.space_id, 'agent', '__gone_agent__');

    const list = await spaces.listSpaces(TEST_UID);
    const me = list.find((s) => s.space_id === created.space.space_id);
    expect(me).toBeDefined();
    expect(me?.skill_count).toBe(7); // bundle 5 + extra 2（含失效）
    expect(me?.agent_count).toBe(1); // 空间可用智能体：清单= CogSeed + 外接（此处无外接 → 1）
    expect(me?.usable_agents).toEqual(['commander']);
    expect(me?.invalid_count).toBe(2); // 仅 2 个真失效
  });
});

describe('spaces › explicit user resource resolution', () => {
  it('uses requested user catalogs when the active user is different', async () => {
    const users = await import('../../../src/main/features/users');
    const requested = 'u-requested';
    visibleSkillIdsByUser.set(requested, new Set(['requested-skill']));
    visibleAgentIdsByUser.set(requested, new Set(['requested-agent']));
    visibleSkillIdsByUser.set('u-active', new Set(['active-skill']));
    visibleAgentIdsByUser.set('u-active', new Set(['active-agent']));
    const spaces = await loadSpaces();
    const created = await spaces.createSpace(requested, { name: '按用户列出' });
    if (!created.ok) throw new Error('create failed');
    await spaces.addSpaceResource(requested, created.space.space_id, 'skill', 'requested-skill');
    await spaces.addSpaceResource(requested, created.space.space_id, 'agent', 'requested-agent');
    users.activateUser('u-active');

    const listed = await spaces.listSpaces(requested);
    const row = listed.find((item) => item.space_id === created.space.space_id)!;
    expect(row.invalid_count).toBe(0);
  });

  it('uses requested user catalogs for draft creation and resource resolution', async () => {
    const users = await import('../../../src/main/features/users');
    const requested = 'u-requested';
    visibleSkillIdsByUser.set(requested, new Set(['requested-skill']));
    visibleAgentIdsByUser.set(requested, new Set(['requested-agent']));
    visibleSkillIdsByUser.set('u-active', new Set(['active-skill']));
    visibleAgentIdsByUser.set('u-active', new Set(['active-agent']));
    const spaces = await loadSpaces();
    users.activateUser('u-active');

    const draft = await spaces.createSpaceFromDraft(requested, {
      name: '草稿按用户',
      main_skill_ref: { asset_id: 'requested-skill', version: '1.0.0' },
      extra_skill_ids: ['requested-skill'],
      extra_agent_ids: ['requested-agent'],
    });
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    expect(draft.space.main_skill_ref?.asset_id).toBe('requested-skill');
    const loaded = await spaces.getSpace(requested, draft.space.space_id);
    expect(loaded?.extra_skills).toContain('requested-skill');
    expect(loaded?.extra_agents).toContain('requested-agent');

    const resolved = await spaces.resolveSpaceResourcesForUser(requested, loaded!);
    expect(resolved.invalid_refs).toEqual({ skills: [], agents: [] });
  });
});

describe('spaces › listSpaces 最近活跃会话（last_conversation_*）', () => {
  beforeEach(() => {
    visibleSkillIds.clear();
    visibleAgentIds.clear();
  });

  it('有会话 → 取最近活跃会话标题/时间；无会话 → 字段缺省', async () => {
    const spaces = await loadSpaces();
    const empty = await spaces.createSpace(TEST_UID, { name: '空会话空间' });
    if (!empty.ok) throw new Error('create failed');
    const busy = await spaces.createSpace(TEST_UID, { name: '有会话空间' });
    if (!busy.ok) throw new Error('create failed');

    const chats = await import('../../../src/main/features/chats');
    await chats.createConversation(TEST_UID, { spaceId: busy.space.space_id, title: '第一条旧任务' });
    const c2 = await chats.createConversation(TEST_UID, { spaceId: busy.space.space_id, title: '最近任务' });
    // nowIso 秒级精度：用 bump 把 c2 活动时间往后拨 1 秒，保证最近活跃序稳定
    const later = new Date(Date.now() + 1000);
    const pad2 = (n: number) => String(n).padStart(2, '0');
    const laterTs = `${later.getFullYear()}-${pad2(later.getMonth() + 1)}-${pad2(later.getDate())}T${pad2(later.getHours())}:${pad2(later.getMinutes())}:${pad2(later.getSeconds())}`;
    await chats.bumpConversationActivity(TEST_UID, c2.conversation_id, laterTs);

    const list = await spaces.listSpaces(TEST_UID);
    const meEmpty = list.find((s) => s.space_id === empty.space.space_id);
    const meBusy = list.find((s) => s.space_id === busy.space.space_id);
    expect(meEmpty?.last_conversation_title).toBeUndefined();
    expect(meEmpty?.last_conversation_at).toBeUndefined();
    expect(meBusy?.last_conversation_title).toBe('最近任务');
    expect(meBusy?.last_conversation_at).toBeTruthy();
  });
  it('updates share permission fields (shared/join_mode/member_permission)', async () => {
    const spaces = await loadSpaces();
    const created = await spaces.createSpace(TEST_UID, { name: '权限测试空间' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const sid = created.space.space_id;

    const upd = await spaces.updateSpace(TEST_UID, sid, {
      shared: false,
      join_mode: 'apply',
      member_permission: 'view_only',
    });
    expect(upd.ok).toBe(true);
    if (!upd.ok) return;
    expect(upd.space.shared).toBe(false);
    expect(upd.space.join_mode).toBe('apply');
    expect(upd.space.member_permission).toBe('view_only');

    // 再切回公开+直接加入
    const upd2 = await spaces.updateSpace(TEST_UID, sid, {
      shared: true,
      join_mode: 'direct',
      member_permission: 'view_export',
    });
    expect(upd2.ok).toBe(true);
    if (!upd2.ok) return;
    expect(upd2.space.shared).toBe(true);
    expect(upd2.space.join_mode).toBe('direct');
    expect(upd2.space.member_permission).toBe('view_export');
  });

  it('rejects invalid join_mode / member_permission', async () => {
    const spaces = await loadSpaces();
    const created = await spaces.createSpace(TEST_UID, { name: '权限测试空间2' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const badJoin = await spaces.updateSpace(TEST_UID, created.space.space_id, { join_mode: 'weird' as never });
    expect(badJoin.ok).toBe(false);
    const badPerm = await spaces.updateSpace(TEST_UID, created.space.space_id, { member_permission: 'weird' as never });
    expect(badPerm.ok).toBe(false);
  });
});
;

describe('spaces › createSpaceFromTemplate（S5 Hub 空间模板）', () => {
  const role = { source: 'builtin' as const, kind: 'role_template' as const, id: 'student' };
  const hubSkill = { source: 'hub' as const, kind: 'skill' as const, id: 'aaaaaaaaaaa1' };
  const hubAgent = { source: 'hub' as const, kind: 'agent' as const, id: 'bbbbbbbbbbb1' };

  function input(over: Record<string, unknown> = {}) {
    return {
      request_id: 'req_0001',
      template: { template_id: 'ws-tpl-a', name: '竞品研究空间', version: '1.0.0', project_dir: 'none' as const },
      name: '竞品研究',
      goal: '持续掌握竞品动态',
      instructions: '每周输出一份对比结论。',
      role_templates: [role],
      extra_agents: [hubAgent],
      extra_skills: [hubSkill],
      app_version: '1.4.0',
      ...over,
    };
  }

  it('creates the space, writes resources and the origin sidecar in one call', async () => {
    const s = await loadSpaces();
    const res = await s.createSpaceFromTemplate(TEST_UID, input());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.space).toMatchObject({
      name: '竞品研究',
      primary_template_id: 'student',
      sustained_outcome: '持续掌握竞品动态',
      instructions: '每周输出一份对比结论。',
      extra_agents: ['bbbbbbbbbbb1'],
      extra_skills: ['aaaaaaaaaaa1'],
    });
    const stored = await s.getSpace(TEST_UID, res.space.space_id);
    expect(stored?.extra_skills).toEqual(['aaaaaaaaaaa1']);
    const origin = await s.readSpaceOrigin(TEST_UID, res.space.space_id);
    expect(origin).toMatchObject({ template_id: 'ws-tpl-a', template_name: '竞品研究空间', version: '1.0.0', request_id: 'req_0001' });
    expect(typeof origin?.created_at).toBe('string');
  });

  it('rejects when any ref is not ready and returns the details; nothing is written', async () => {
    refStates.set('skill:aaaaaaaaaaa1', 'needs_fetch');
    const s = await loadSpaces();
    const res = await s.createSpaceFromTemplate(TEST_UID, input());
    expect(res).toMatchObject({ ok: false, code: 'refs_not_ready' });
    if (res.ok) return;
    expect(res.items?.map((i) => [i.ref.id, i.state])).toEqual([['aaaaaaaaaaa1', 'needs_fetch']]);
    expect(await s.listSpaces(TEST_UID)).toEqual([]);
  });

  it('treats the local project dir as optional even for legacy required templates, and rejects dangerous roots when provided', async () => {
    const s = await loadSpaces();
    const required = { template_id: 'ws-tpl-a', name: 'x', version: '1', project_dir: 'required' as const };
    const withoutFolder = await s.createSpaceFromTemplate(TEST_UID, input({ template: required }));
    expect(withoutFolder.ok).toBe(true);
    if (withoutFolder.ok) expect(withoutFolder.space.project_dir).toBeUndefined();
    const bad = await s.createSpaceFromTemplate(TEST_UID, input({ template: required, project_dir: os.homedir(), request_id: 'req_0002' }));
    expect(bad.ok).toBe(false);
    // 用户自己的项目目录在数据根之外（数据根内的目录会被当成危险根拒绝）。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-tpl-proj-'));
    try {
      const good = await s.createSpaceFromTemplate(TEST_UID, input({
        template: required,
        name: '竞品研究-绑定目录',
        project_dir: dir,
        request_id: 'req_0003',
      }));
      expect(good.ok).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is idempotent on request_id', async () => {
    const s = await loadSpaces();
    const first = await s.createSpaceFromTemplate(TEST_UID, input());
    const again = await s.createSpaceFromTemplate(TEST_UID, input({ name: '另一个名字' }));
    expect(first.ok && again.ok).toBe(true);
    if (!first.ok || !again.ok) return;
    expect(again.space.space_id).toBe(first.space.space_id);
    expect((await s.listSpaces(TEST_UID)).length).toBe(1);
  });

  it('creates exactly one space when the same request_id arrives concurrently', async () => {
    const s = await loadSpaces();
    const [a, b] = await Promise.all([
      s.createSpaceFromTemplate(TEST_UID, input()),
      s.createSpaceFromTemplate(TEST_UID, input()),
    ]);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.space.space_id).toBe(b.space.space_id);
    expect((await s.listSpaces(TEST_UID)).map((x) => x.space_id)).toEqual([a.space.space_id]);
    const { userSpacesDir } = await import('../../../src/main/paths');
    const sidecars = fs.readdirSync(userSpacesDir(TEST_UID)).filter((f) => f.endsWith('.origin.json'));
    expect(sidecars).toEqual([`${a.space.space_id}.origin.json`]);
  });

  it('leaves no origin sidecar behind when the space itself cannot be created', async () => {
    const s = await loadSpaces();
    expect((await s.createSpace(TEST_UID, { name: '竞品研究' })).ok).toBe(true);
    const res = await s.createSpaceFromTemplate(TEST_UID, input());
    expect(res).toMatchObject({ ok: false, code: 'name_dup' });
    const { userSpacesDir } = await import('../../../src/main/paths');
    expect(fs.readdirSync(userSpacesDir(TEST_UID)).filter((f) => f.endsWith('.origin.json'))).toEqual([]);
  });

  it('a second use of the same template with a new request is a separate space', async () => {
    const s = await loadSpaces();
    await s.createSpaceFromTemplate(TEST_UID, input());
    await s.createSpaceFromTemplate(TEST_UID, input({ request_id: 'req_0003', name: '竞品研究 2' }));
    expect((await s.listSpaces(TEST_UID)).length).toBe(2);
  });

  it('rejects a malformed request_id', async () => {
    const s = await loadSpaces();
    expect(await s.createSpaceFromTemplate(TEST_UID, input({ request_id: '../x' }))).toMatchObject({ ok: false, code: 'invalid_request' });
  });

  it('the origin sidecar is skipped by the list scan and has no space_id (old clients read it as null)', async () => {
    const s = await loadSpaces();
    const res = await s.createSpaceFromTemplate(TEST_UID, input());
    if (!res.ok) throw new Error('unreachable');
    const { userSpacesDir } = await import('../../../src/main/paths');
    const sidecar = path.join(userSpacesDir(TEST_UID), `${res.space.space_id}.origin.json`);
    const raw = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
    expect(raw).not.toHaveProperty('space_id');
    // 旧客户端的扫描把它当成一个 id 为 `<sid>.origin` 的空间去读：读出来没有 space_id，必须被丢弃。
    expect(await s.getSpace(TEST_UID, `${res.space.space_id}.origin`)).toBeNull();
    expect((await s.listSpaces(TEST_UID)).map((x) => x.space_id)).toEqual([res.space.space_id]);
  });

  it('origin survives an ordinary space update', async () => {
    const s = await loadSpaces();
    const res = await s.createSpaceFromTemplate(TEST_UID, input());
    if (!res.ok) throw new Error('unreachable');
    await s.updateSpace(TEST_UID, res.space.space_id, { name: '改名后' } as never);
    expect(await s.readSpaceOrigin(TEST_UID, res.space.space_id)).toMatchObject({ template_id: 'ws-tpl-a' });
  });

  it('deleting the space removes the origin sidecar', async () => {
    const s = await loadSpaces();
    const res = await s.createSpaceFromTemplate(TEST_UID, input());
    if (!res.ok) throw new Error('unreachable');
    await s.deleteSpace(TEST_UID, res.space.space_id);
    const { userSpacesDir } = await import('../../../src/main/paths');
    expect(fs.existsSync(path.join(userSpacesDir(TEST_UID), `${res.space.space_id}.origin.json`))).toBe(false);
    expect(await s.readSpaceOrigin(TEST_UID, res.space.space_id)).toBeNull();
  });

  it('spaces created without a template have no origin', async () => {
    const s = await loadSpaces();
    const res = await s.createSpace(TEST_UID, { name: '手建空间' });
    if (!res.ok) throw new Error('unreachable');
    expect(await s.readSpaceOrigin(TEST_UID, res.space.space_id)).toBeNull();
  });
});
