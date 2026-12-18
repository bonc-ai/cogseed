import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { useSdkEvolutionFixture } from './sdk-evolution-fixture';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { transpileModule, ScriptTarget } from 'typescript';

const USER = 'private-learning-user';
const AGENT = 'private-learning-agent';
let tmp: string;
let previous: Record<string, string | undefined>;
const envKeys = ['COGSEED_WORKSPACE_ROOT', 'ANTHROPIC_API_KEY', 'COGSEED_METACOGNITION'];

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-private-writes-'));
  previous = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  process.env.COGSEED_WORKSPACE_ROOT = tmp;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-placeholder';
  process.env.COGSEED_METACOGNITION = '1';
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(USER);
});

afterEach(async () => {
  vi.doUnmock('#core-agent');
  vi.restoreAllMocks();
  for (const key of envKeys) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function block(agentId = AGENT, state: 'deletion_pending' | 'deleted' = 'deletion_pending') {
  const gates = await import('../../../../src/main/features/assistant_lifecycle/store');
  await gates.writeAssistantLifecycleGate(USER, {
    schemaVersion: 1, ownerId: USER, agentId, state, revision: 'd'.repeat(64),
    operationId: 'private-write-stop', updatedAt: new Date().toISOString(),
    ...(state === 'deleted' ? { archiveBatchId: 'private-write-archive' } : {}),
  });
}

const seed = { id: 'learned-procedure', name: 'learned-procedure', description: 'Reusable steps', body: 'original steps' };

async function stores(maxSkills = 10, beforeAdmission?: () => Promise<void>) {
  const { SkillStore } = await import('../../../../src/core-agent/src/evolution/skill-store');
  const { withAssistantLifecycleAdmission } = await import('../../../../src/main/features/assistant_lifecycle/admission');
  const dir = path.join(tmp, 'skills');
  const config = { enabled: true, skillsDir: dir, maxSkills, maxSkillContentLength: 10000 };
  const plain = new SkillStore(dir, config);
  // The SDK receives only a generic host callback; it never imports Main.
  const guarded = new (SkillStore as any)(dir, config, async (write: () => Promise<unknown>) => {
    await beforeAdmission?.();
    return withAssistantLifecycleAdmission(USER, AGENT, write);
  }) as InstanceType<typeof SkillStore>;
  return { plain, guarded, file: path.join(dir, seed.id, 'SKILL.md'), dir };
}

describe('private learned skill final-write admission', () => {
  it.each(['create', 'patch', 'delete', 'touch'] as const)('refuses %s after deletion begins without changing bytes', async action => {
    const { plain, guarded, file, dir } = await stores();
    await plain.create(seed);
    const before = fs.readFileSync(file);
    await block();
    const write = action === 'create' ? () => guarded.create({ ...seed, id: 'new-procedure' })
      : action === 'patch' ? () => guarded.patch(seed.id, 'original', 'changed')
      : action === 'delete' ? () => guarded.delete(seed.id) : () => guarded.touch(seed.id);
    await expect(write()).rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_BLOCKED' });
    expect(fs.readFileSync(file)).toEqual(before);
    expect(fs.existsSync(path.join(dir, 'new-procedure'))).toBe(false);
  });

  it('rechecks admission after preparation and cannot evict an existing skill when denied', async () => {
    const { plain, guarded, file } = await stores(1, () => block());
    await plain.create(seed);
    const before = fs.readFileSync(file);
    await expect(guarded.create({ ...seed, id: 'replacement' }))
      .rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_BLOCKED' });
    expect(fs.readFileSync(file)).toEqual(before);
  });

  it('allows capacity eviction and create through one non-reentrant guard', async () => {
    const { SkillStore } = await import('../../../../src/core-agent/src/evolution/skill-store');
    const dir = path.join(tmp, 'eviction');
    let depth = 0;
    let calls = 0;
    const guard = async (write: () => Promise<unknown>) => {
      if (depth) throw new Error('recursive lifecycle acquisition');
      calls++; depth++;
      try { return await write(); } finally { depth--; }
    };
    const store = new (SkillStore as any)(dir, { maxSkills: 1, maxSkillContentLength: 10000 }, guard);
    await store.create(seed);
    await store.create({ ...seed, id: 'replacement' });
    expect(calls).toBe(2);
    expect(await store.read(seed.id)).toBeNull();
    expect((await store.read('replacement'))?.body).toBe(seed.body);
  });

  it('awaits touch before read returns and surfaces a denied touch', async () => {
    const { plain } = await stores();
    await plain.create(seed);
    const { createSkillManageTool } = await import('../../../../src/core-agent/src/evolution/skill-tools');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(plain, 'touch').mockImplementation(async () => { entered.resolve(); await release.promise; });
    let settled = false;
    const reading = createSkillManageTool(plain).execute({ action: 'read', id: seed.id }, { state: {} })
      .then(result => { settled = true; return result; });
    await entered.promise;
    // A single microtask lets the old fire-and-forget read settle deterministically.
    await Promise.resolve();
    const settledBeforeTouch = settled;
    release.resolve();
    await reading;
    expect(settledBeforeTouch).toBe(false);
    vi.mocked(plain.touch).mockRejectedValue(new Error('assistant lifecycle is deletion_pending'));
    expect(await createSkillManageTool(plain).execute({ action: 'read', id: seed.id }, { state: {} }))
      .toMatchObject({ isError: true, content: expect.stringContaining('deletion_pending') });
  });

  it('awaits the metadata owner only after the create guard releases', async () => {
    const { SkillStore } = await import('../../../../src/core-agent/src/evolution/skill-store');
    const { createSkillManageTool } = await import('../../../../src/core-agent/src/evolution/skill-tools');
    let held = false;
    const store = new (SkillStore as any)(path.join(tmp, 'metadata'), { maxSkills: 10, maxSkillContentLength: 10000 },
      async (write: () => Promise<unknown>) => { held = true; try { return await write(); } finally { held = false; } });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let metadataHeld: boolean | undefined;
    let settled = false;
    const creating = createSkillManageTool(store, async () => {
      metadataHeld = held; entered.resolve(); await release.promise;
    }).execute({ action: 'create', ...seed }, { state: {} }).then(result => { settled = true; return result; });
    await entered.promise;
    await Promise.resolve();
    const settledBeforeMetadata = settled;
    release.resolve();
    await creating;
    expect(metadataHeld).toBe(false);
    expect(settledBeforeMetadata).toBe(false);
  });
});

async function hostRunner(sdkEvolution = false) {
  const agents = await import('../../../../src/main/features/agents');
  const agent = await agents.createPersonalAssistantForUser(USER, { name: 'Private learning fixture' });
  expect(agent).not.toBeNull();
  if (sdkEvolution) {
    const paths = await import('../../../../src/main/paths');
    useSdkEvolutionFixture(paths.agentEvolvedSkillsDir(USER, agent!.agent_id));
  }
  const paths = await import('../../../../src/main/paths');
  const notes = [paths.agentCompetenceFile(USER, agent!.agent_id), paths.agentStrategiesFile(USER, agent!.agent_id)];
  fs.mkdirSync(path.dirname(notes[0]), { recursive: true });
  for (const file of notes) fs.writeFileSync(file, 'legacy note\r\n');
  const { buildRunner } = await import('../../../../src/main/model/core-agent/runner');
  const built = await buildRunner({ userId: USER, agentId: agent!.agent_id, sessionId: 'agent-private-write-fixture',
    ephemeralSession: true, skillList: [], toolAllowlist: ['metacognition', 'skill_manage'] });
  for (const file of notes) expect(fs.readFileSync(file, 'utf8')).toBe('legacy note\r\n');
  return { agentId: agent!.agent_id, runner: built.runner };
}

describe('host private-write injection', () => {
  it('does not expose standalone SDK skill management in desktop sessions even when allowlisted', async () => {
    const { runner } = await hostRunner();
    expect(runner.getSkillStore()).toBeNull();
    expect((runner as any).tools.has('skill_manage')).toBe(false);
    expect((runner as any).tools.has('metacognition')).toBe(false);
  });

  it('rechecks the account after skill_manage waits for the lifecycle lock', async () => {
    const { agentId, runner } = await hostRunner(true);
    const { withAssistantLifecycleGateLock } = await import('../../../../src/main/features/assistant_lifecycle/admission');
    const users = await import('../../../../src/main/features/users');
    const paths = await import('../../../../src/main/paths');
    const tool = (runner as any).tools.get('skill_manage');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holding = withAssistantLifecycleGateLock(USER, agentId, async () => {
      entered.resolve(); await release.promise;
    });
    await entered.promise;
    // Calling execute queues the guarded write before a global account switch.
    const writing = tool.execute({ action: 'create', ...seed }, { state: {} });
    users.activateUser('other-private-learning-user');
    release.resolve();
    await holding;
    const result = await writing;
    expect(result).toMatchObject({ isError: true, content: expect.stringMatching(/active user changed/i) });
    expect(await runner.getSkillStore()!.read(seed.id)).toBeNull();
    for (const uid of [USER, 'other-private-learning-user']) {
      expect(fs.existsSync(path.join(paths.agentEvolvedSkillsDir(uid, agentId), seed.id, 'SKILL.md'))).toBe(false);
    }
    expect(fs.readFileSync(paths.agentCompetenceFile(USER, agentId), 'utf8')).toBe('legacy note\r\n');
    expect(fs.existsSync(paths.agentCompetenceFile('other-private-learning-user', agentId))).toBe(false);
  });

  it('reports SDK partial success when deletion begins between skill creation and the metadata owner', async () => {
    const { agentId, runner } = await hostRunner(true);
    const paths = await import('../../../../src/main/paths');
    const agentFile = path.join(paths.agentDir(USER, agentId), 'agent.json');
    const before = fs.readFileSync(agentFile);
    const store = runner.getSkillStore()!;
    const create = store.create.bind(store);
    vi.spyOn(store, 'create').mockImplementation(async opts => {
      const skill = await create(opts);
      await block(agentId);
      return skill;
    });
    const tool = (runner as any).tools.get('skill_manage');
    const result = await tool.execute({ action: 'create', ...seed }, { state: {} });
    expect(result).toMatchObject({ isError: true, content: expect.stringContaining('Partial success') });
    expect(result.content).toContain('Skill file created: learned-procedure');
    expect(result.content).toContain('metadata update failed');
    expect(result.content).toContain('deletion_pending');
    // An invalid phase fixture must not masquerade as a legitimate denial.
    expect(JSON.parse(result.content)).toMatchObject({
      ok: false, status: 'partial_success',
      skill: { id: seed.id, saved: true },
      metadata: { ok: false, error: { code: 'E_ASSISTANT_LIFECYCLE_BLOCKED' } },
    });
    expect((await store.read(seed.id))?.body).toBe(seed.body);
    expect(fs.readFileSync(agentFile)).toEqual(before);
  });

  it('injects final admission into the actual SDK store, beyond tool preflight', async () => {
    const { agentId, runner } = await hostRunner(true);
    const store = runner.getSkillStore()!;
    expect(store).not.toBeNull();
    await block(agentId);
    await expect(store.create(seed)).rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_BLOCKED' });
    expect(await store.read(seed.id)).toBeNull();
  });
});

describe('agents.setEnabled IPC ownership', () => {
  it('awaits the final owning write without acquiring a duplicate lifecycle lock', async () => {
    // Compile the actual thin handler only; importing the whole IPC module starts Electron integrations.
    const source = fs.readFileSync(path.join(process.cwd(), 'src/main/ipc/index.ts'), 'utf8');
    const start = source.indexOf("  'agents.setEnabled': ") + "  'agents.setEnabled': ".length;
    const end = source.indexOf("\n\n  'agents.cliProjectDir.get':", start);
    expect(start).toBeGreaterThan(30);
    expect(end).toBeGreaterThan(start);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const owner = vi.fn(async () => { entered.resolve(); await release.promise; });
    const duplicate = vi.fn(async () => { throw new Error('duplicate lifecycle lock'); });
    const handlerSource = source.slice(start, end).trim().replace(/,$/, '');
    const compiled = transpileModule(`const handler = ${handlerSource}; handler;`, { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;
    const handler = vm.runInNewContext(compiled, {
      agents: { isValidAgentId: () => true, setAgentEnabledForUser: owner },
      assertAssistantLifecycleAvailable: async () => {}, withAssistantLifecycleAdmission: duplicate,
    });
    let settled = false;
    const toggling = handler({ agent_id: AGENT, enabled: true }, { userId: USER })
      .then((result: unknown) => { settled = true; return result; });
    // The old handler takes duplicate immediately, so do not await entered on its failing branch.
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    const called = owner.mock.calls.length;
    const wasSettled = settled;
    release.resolve();
    const result = await toggling.catch((error: Error) => ({ error: error.message }));
    expect(duplicate).not.toHaveBeenCalled();
    expect(called).toBe(1);
    expect(wasSettled).toBe(false);
    expect(result).toEqual({ ok: true, enabled: true });
    expect(owner).toHaveBeenCalledWith(USER, AGENT, true);
  });
});
