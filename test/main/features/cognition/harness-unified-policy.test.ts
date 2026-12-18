import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpRoot: string;
let prevWorkspaceRoot: string | undefined;
const uid = 'u-harness-policy-test';

beforeEach(() => {
  vi.resetModules();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-harness-policy-'));
  prevWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpRoot;
});

afterEach(() => {
  if (prevWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = prevWorkspaceRoot;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function seedSkillMd(baseDir: string, skillId: string, description = 'desc'): void {
  const dir = path.join(baseDir, skillId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${skillId}\ndescription: ${description}\n---\n\n# ${skillId}\n`,
    'utf8',
  );
}

describe('CognitionHarness 4-way skill policy & unified 5-hook lifecycle', () => {
  it('classifies self-built, capability (marketplace/system), system protocol, and external/private skills into 4 policies', async () => {
    const { classifySkillEvolutionPolicy } = await import('../../../../src/main/features/cognition/harness/skill-policy');
    seedSkillMd(path.join(tmpRoot, uid, 'cloud', 'skills'), 'my-custom-skill');
    seedSkillMd(path.join(tmpRoot, uid, 'local', 'marketplace', 'skills'), 'hub-report-skill');
    seedSkillMd(path.join(tmpRoot, uid, 'local', 'system', 'skills'), 'coding');
    seedSkillMd(path.join(tmpRoot, uid, 'local', 'system', 'skills'), 'skill-creator');
    seedSkillMd(path.join(tmpRoot, uid, 'cloud', 'agents', 'writer-agent', 'private_skills'), 'agent-secret');

    expect(classifySkillEvolutionPolicy(uid, 'my-custom-skill')).toMatchObject({
      sourceClass: 'self_built',
      action: 'evolve_direct',
      allowAutoPatch: true,
      allowForkToCognition: false,
    });
    expect(classifySkillEvolutionPolicy(uid, 'hub-report-skill')).toMatchObject({
      sourceClass: 'platform_or_system_capability',
      action: 'fork_then_evolve',
      allowAutoPatch: false,
      allowForkToCognition: true,
    });
    expect(classifySkillEvolutionPolicy(uid, 'coding')).toMatchObject({
      sourceClass: 'platform_or_system_capability',
      action: 'fork_then_evolve',
      allowAutoPatch: false,
      allowForkToCognition: true,
    });
    expect(classifySkillEvolutionPolicy(uid, 'skill-creator')).toMatchObject({
      sourceClass: 'system_protocol',
      action: 'advise_only',
      allowAutoPatch: false,
      allowForkToCognition: false,
    });
    expect(classifySkillEvolutionPolicy(uid, 'claude:my-ext')).toMatchObject({
      sourceClass: 'external_or_private',
      action: 'use_only',
      allowAutoPatch: false,
      allowForkToCognition: false,
    });
    expect(classifySkillEvolutionPolicy(uid, 'agent-secret', { agentId: 'writer-agent' })).toMatchObject({
      sourceClass: 'external_or_private',
      action: 'use_only',
      allowAutoPatch: false,
      allowForkToCognition: false,
    });
  });

  it('runs the unified 5-hook session lifecycle with SKILL.md read_file detection and policy reporting', async () => {
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { createCognitionHarnessSession } = await import('../../../../src/main/features/cognition/harness/cognition-harness');
    const { extractInvokedSkillIdFromToolCall, wrapCognitionTools } = await import('../../../../src/main/features/cognition/harness/tool-wrapper');

    await createOntologyMd(uid, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', { kind: 'upsertRule', title: '先核查再动笔', body: '核查事实后再写。' });
    seedSkillMd(path.join(tmpRoot, uid, 'cloud', 'skills'), 'custom-brief', '整理简报');
    seedSkillMd(path.join(tmpRoot, uid, 'local', 'marketplace', 'skills'), 'hub-chart', '画图能力');

    const beforeToolCalls: string[] = [];
    const session = createCognitionHarnessSession({
      userId: uid,
      cid: 'cid-unified-1',
      turnId: 'turn-unified-1',
      isCommander: false,
      onBeforeTool: ({ toolName }) => {
        beforeToolCalls.push(toolName);
      },
    });

    const before = await session.beforeTurn({
      fromUser: true,
      turnText: '用技能整理一份简报并画图',
      skillCatalogChars: 120,
    });
    expect(before.budget.skillCatalogChars).toBe(120);
    expect(before.budget.totalChars).toBeGreaterThanOrEqual(120);

    expect(extractInvokedSkillIdFromToolCall('read_file', { path: `/tmp/${uid}/cloud/skills/custom-brief/SKILL.md` })).toBe('custom-brief');
    expect(extractInvokedSkillIdFromToolCall('read_file', { path: '/tmp/notes/readme.md' })).toBeUndefined();

    const wrapped = wrapCognitionTools([
      { name: 'read_file', execute: async () => ({ content: 'skill body' }) },
      { name: 'run_skill', execute: async () => ({ content: 'ran skill' }) },
    ], {
      userId: uid,
      cid: 'cid-unified-1',
      turnId: 'turn-unified-1',
      isCommander: false,
      onBeforeTool: async (call) => session.beforeTool(call),
      onObservation: (obs) => session.afterTool(obs),
      onSkillInvoked: (skillId, toolName) => {
        session.afterTool({ toolName, home: 'skill', action: 'execute', targetId: skillId, ok: true, durationMs: 0 });
      },
    });

    await wrapped[0].execute({ path: `/tmp/${uid}/cloud/skills/custom-brief/SKILL.md` });
    await wrapped[1].execute({ skill_id: 'hub-chart' });

    expect(beforeToolCalls).toEqual(['read_file', 'run_skill']);
    expect(session.getInvokedSkillIds()).toEqual(['custom-brief', 'hub-chart']);
    expect(await session.checkTerminal({ executedToolCalls: 2, finalText: 'done' })).toEqual({ accepted: true, reason: 'default_pass' });

    const after = await session.afterTurn({ turnSuccess: true });
    expect(after.invokedSkillCitationIds).toEqual(['custom-brief', 'hub-chart']);
    expect(after.invokedSkillPolicies).toEqual([
      expect.objectContaining({ skillId: 'custom-brief', sourceClass: 'self_built', action: 'evolve_direct' }),
      expect.objectContaining({ skillId: 'hub-chart', sourceClass: 'platform_or_system_capability', action: 'fork_then_evolve' }),
    ]);
  });
});
