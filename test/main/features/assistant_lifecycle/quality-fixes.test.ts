import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { useSdkEvolutionFixture } from './sdk-evolution-fixture';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const UID = 'quality-fixes-user';
const OTHER = 'quality-fixes-other';
const SKILL = { id: 'quality-lesson', name: 'Quality lesson', description: 'Reusable fixture', body: 'preserve these steps' };
const keys = ['COGSEED_WORKSPACE_ROOT', 'ANTHROPIC_API_KEY', 'COGSEED_METACOGNITION', 'CORE_AGENT_AUTH_DIR'];
let tmp: string;
let previous: Record<string, string | undefined>;
beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-quality-fixes-'));
  previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.COGSEED_WORKSPACE_ROOT = tmp;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-placeholder';
  process.env.COGSEED_METACOGNITION = '1';
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
});
afterEach(() => {
  vi.doUnmock('#core-agent');
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const key of keys) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});
function put(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}
function tree(dir = tmp): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    result[path.relative(tmp, file)] = entry.isDirectory() ? 'directory' : fs.readFileSync(file).toString('base64');
    if (entry.isDirectory()) Object.assign(result, tree(file));
  }
  return result;
}
async function host(sdkEvolution = true) {
  const agents = await import('../../../../src/main/features/agents');
  const agent = await agents.createPersonalAssistantForUser(UID, { name: 'Quality fixture' });
  expect(agent).not.toBeNull();
  const id = agent!.agent_id;
  const paths = await import('../../../../src/main/paths');
  const file = path.join(paths.agentDir(UID, id), 'agent.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  put(file, { ...raw, skill_list: [] });
  if (sdkEvolution) useSdkEvolutionFixture(paths.agentEvolvedSkillsDir(UID, id));
  const { buildRunner } = await import('../../../../src/main/model/core-agent/runner');
  const { runner } = await buildRunner({ userId: UID, agentId: id, sessionId: 'agent-quality-fixture',
    ephemeralSession: true, skillList: [], toolAllowlist: ['metacognition', 'skill_manage'] });
  return { id, file, runner, store: runner.getSkillStore()!, tool: (runner as any).tools.get('skill_manage') };
}
async function switchBack() {
  const users = await import('../../../../src/main/features/users');
  users.activateUser(OTHER);
  users.activateUser(UID);
}
function partial(result: { content: string; isError?: boolean }) {
  expect(result.isError).toBe(true);
  expect(JSON.parse(result.content)).toMatchObject({ ok: false, status: 'partial_success',
    skill: { id: SKILL.id, saved: true }, metadata: { ok: false } });
}

describe('quality fixes: captured account generation at final private writes', () => {
  it('invalidates a captured guard through real activation transitions without cache eviction', async () => {
    const sessions = await import('../../../../src/main/model/core-agent/session-store');
    // Cache invalidation is best-effort. Account authority must remain correct
    // when this hook is unavailable to the activation owner's module loader.
    vi.spyOn(sessions, '_evictAll').mockImplementation(() => {});
    const guard = sessions.captureSessionAccountGuard(UID);
    await switchBack();
    expect(() => guard()).toThrow(/account generation changed/);
    expect(() => sessions.captureSessionAccountGuard(UID)()).not.toThrow();
  });
  it('does not revive skill_manage after A to B to A while admission waits', async () => {
    const h = await host();
    const { withAssistantLifecycleGateLock } = await import('../../../../src/main/features/assistant_lifecycle/admission');
    const paths = await import('../../../../src/main/paths');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holding = withAssistantLifecycleGateLock(UID, h.id, async () => { entered.resolve(); await release.promise; });
    await entered.promise;
    const writing = h.tool.execute({ action: 'create', ...SKILL }, { state: {} });
    await switchBack();
    release.resolve();
    await holding;
    const result = await writing;
    expect(result).toMatchObject({ isError: true, content: expect.stringMatching(/account|active user/i) });
    expect(await h.store.read(SKILL.id)).toBeNull();
    for (const uid of [UID, OTHER]) {
      expect(fs.existsSync(path.join(paths.agentEvolvedSkillsDir(uid, h.id), SKILL.id, 'SKILL.md'))).toBe(false);
    }
    expect(fs.existsSync(paths.agentCompetenceFile(UID, h.id))).toBe(false);
    expect(fs.existsSync(paths.agentCompetenceFile(OTHER, h.id))).toBe(false);
  });

  it.each(['lifecycle', 'catalog'] as const)('rejects stale metadata after waiting for the %s owner lock and retains the skill file', async lock => {
    const h = await host();
    const before = fs.readFileSync(h.file);
    const admission = await import('../../../../src/main/features/assistant_lifecycle/admission');
    const { fileEditLock } = await import('../../../../src/main/util/locks');
    const paths = await import('../../../../src/main/paths');
    const agents = await import('../../../../src/main/features/agents');
    const metadataEntered = Promise.withResolvers<void>();
    const append = agents.appendAgentSkill;
    vi.spyOn(agents, 'appendAgentSkill').mockImplementation((...args) => {
      const result = append(...args);
      metadataEntered.resolve();
      return result;
    });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let holding: Promise<unknown>;
    const create = h.store.create.bind(h.store);
    vi.spyOn(h.store, 'create').mockImplementation(async opts => {
      const skill = await create(opts);
      const hold = async () => { entered.resolve(); await release.promise; };
      holding = lock === 'lifecycle' ? admission.withAssistantLifecycleGateLock(UID, h.id, hold)
        : fileEditLock(paths.userAgentsDir(UID)).runExclusive(hold);
      await entered.promise;
      return skill;
    });
    const writing = h.tool.execute({ action: 'create', ...SKILL }, { state: {} });
    await entered.promise;
    // The real append call has entered after the callback's entry check,
    // with its owning transaction prevented from reaching the write.
    await metadataEntered.promise;
    await switchBack();
    release.resolve();
    await holding!;
    partial(await writing);
    expect(fs.readFileSync(h.file)).toEqual(before);
    expect((await h.store.read(SKILL.id))?.body).toBe(SKILL.body);
  });

  it('checks captured generation again before atomic agent metadata rename', async () => {
    const h = await host();
    const before = fs.readFileSync(h.file);
    const writeFile = fsp.writeFile.bind(fsp);
    let switched = false;
    const write = vi.spyOn(fsp, 'writeFile').mockImplementation(async (...args: Parameters<typeof fsp.writeFile>) => {
      const result = await writeFile(...args);
      if (!switched && String(args[0]).startsWith(h.file + '.')) {
        switched = true;
        await switchBack();
      }
      return result;
    });
    // Storage imports the native ESM namespace; synchronize the patched
    // default export so the real atomic-temp write reaches this checkpoint.
    syncBuiltinESMExports();
    try {
      const result = await h.tool.execute({ action: 'create', ...SKILL }, { state: {} });
      expect(switched, 'account switch must run after the actual metadata temp write').toBe(true);
      expect(write.mock.calls.filter(([file]) => String(file).startsWith(h.file + '.'))).toHaveLength(1);
      partial(result);
      expect(fs.readFileSync(h.file)).toEqual(before);
      expect((await h.store.read(SKILL.id))?.body).toBe(SKILL.body);
    } finally {
      write.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('checks the host generation after SDK mkdir yields and before writing SKILL.md', async () => {
    const h = await host();
    const mkdir = fsp.mkdir.bind(fsp);
    let switched = false;
    vi.spyOn(fsp, 'mkdir').mockImplementation(async (...args: Parameters<typeof fsp.mkdir>) => {
      const result = await mkdir(...args);
      if (!switched && String(args[0]).endsWith(path.sep + SKILL.id)) {
        switched = true;
        await switchBack();
      }
      return result;
    });
    const result = await h.tool.execute({ action: 'create', ...SKILL }, { state: {} });
    expect(switched).toBe(true);
    expect(result).toMatchObject({ isError: true });
    expect(await h.store.read(SKILL.id)).toBeNull();
    expect(JSON.parse(fs.readFileSync(h.file, 'utf8')).skill_list).toEqual([]);
  });
});

describe('quality fixes: strict physical space conversation references', () => {
  async function spaceFixture() {
    const paths = await import('../../../../src/main/paths');
    const root = paths.userSpacesDir(UID);
    const old = path.join(root, 'sp_legacy', 'chats');
    const named = path.join(root, 'Named space', 'chats');
    fs.mkdirSync(named, { recursive: true });
    fs.writeFileSync(path.join(root, 'Named space', '.space-id'), 'sp_named');
    put(path.join(old, '_index.json'), [{ conversation_id: 'space-bound', kind: 'normal', personal_bot_agent_id: 'target-agent' }]);
    put(path.join(named, '_index.json'), [{ conversation_id: 'space-roster', kind: 'group' }]);
    put(path.join(named, 'space-roster', 'members.json'), { version: 1, actors: [{ kind: 'agent', id: 'target-agent' }] });
    // Any accidental body scan is an EISDIR error; only compact ownership files are valid inputs.
    fs.mkdirSync(path.join(named, 'space-roster.jsonl'));
    const chats = await import('../../../../src/main/features/chats');
    return { old, named, read: () => chats.listAssistantConversationReferencesStrict(UID, 'target-agent') };
  }
  it('includes legacy and display-name space roots without provisioning or reading bodies', async () => {
    const fixture = await spaceFixture();
    const before = tree();
    expect(await fixture.read()).toEqual(['space-bound', 'space-roster']);
    expect(tree()).toEqual(before);
  });
  it.each(['index', 'roster'] as const)('rejects malformed space %s rather than silently omitting references', async kind => {
    const fixture = await spaceFixture();
    if (kind === 'index') fs.writeFileSync(path.join(fixture.old, '_index.json'), '[{"conversation_id":');
    else put(path.join(fixture.named, 'space-roster', 'members.json'), { version: 1, actors: 'broken' });
    const before = tree();
    await expect(fixture.read()).rejects.toThrow();
    expect(tree()).toEqual(before);
  });
});

describe('quality fixes: learned skill metadata reports real partial success', () => {
  it.each(['missing', 'corrupt', 'unreadable', 'invalid-provenance', 'invalid-list'] as const)('retains saved skill and reports %s metadata failure', async damage => {
    const h = await host();
    const create = h.store.create.bind(h.store);
    vi.spyOn(h.store, 'create').mockImplementation(async opts => {
      const skill = await create(opts);
      const raw = JSON.parse(fs.readFileSync(h.file, 'utf8'));
      if (damage === 'missing') fs.rmSync(h.file);
      else if (damage === 'corrupt') fs.writeFileSync(h.file, '{broken');
      else if (damage === 'unreadable') { fs.rmSync(h.file); fs.mkdirSync(h.file); }
      else if (damage === 'invalid-provenance') put(h.file, { ...raw, creator_binding: { presetId: 'missing' } });
      else put(h.file, { ...raw, skill_list: {} });
      return skill;
    });
    partial(await h.tool.execute({ action: 'create', ...SKILL }, { state: {} }));
    expect((await h.store.read(SKILL.id))?.body).toBe(SKILL.body);
  });
  it.each(['no-explicit-list', 'already-listed'] as const)('treats valid %s metadata as a successful no-op without rewriting it', async kind => {
    const h = await host();
    const raw = JSON.parse(fs.readFileSync(h.file, 'utf8'));
    if (kind === 'no-explicit-list') delete raw.skill_list;
    else raw.skill_list = [SKILL.id];
    put(h.file, raw);
    const before = fs.readFileSync(h.file);
    const result = await h.tool.execute({ action: 'create', ...SKILL }, { state: {} });
    expect(result.isError).not.toBe(true);
    expect(fs.readFileSync(h.file)).toEqual(before);
    expect((await h.store.read(SKILL.id))?.body).toBe(SKILL.body);
  });
});

describe('quality fixes: version migration observes component write failure', () => {
  it('does not count or stamp a failed disable and retries the preserved agent on next migration', async () => {
    const paths = await import('../../../../src/main/paths');
    const file = path.join(paths.userAgentsDir(UID), 'retired-agent', 'agent.json');
    put(file, { agent_id: 'retired-agent', name: 'Retired fixture', runtime: { kind: 'cli', cli: 'synthetic' }, custom_note: 'preserve me' });
    const versionFile = path.join(tmp, 'app-version.json');
    put(versionFile, { version: '0.0.0-quality-old', installedAt: 1 });
    const before = fs.readFileSync(versionFile);
    const components = await import('../../../../src/main/features/component_enabled');
    const disable = components.setAgentEnabled;
    // Attach a rejection observer so the old ignored Promise fails on business assertions,
    // not Vitest's unhandled-rejection hook. The original rejected Promise is still returned.
    vi.spyOn(components, 'setAgentEnabled').mockImplementation((...args) => {
      const result = disable(...args);
      void result.catch(() => {});
      return result;
    });
    const rename = fs.renameSync.bind(fs);
    let injected = 0;
    const failure = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === paths.userComponentEnabledFile(UID)) {
        injected++;
        throw Object.assign(new Error('synthetic component disk full'), { code: 'ENOSPC' });
      }
      return rename(from, to);
    });
    // Component storage uses the native ESM namespace, unlike this default
    // export spy. A missing injected fault is fixture failure, not product RED.
    syncBuiltinESMExports();
    const migration = await import('../../../../src/main/features/version_migration');
    try {
      const failed = await migration.runVersionMigration();
      expect(injected, 'ENOSPC must reach the actual component config rename').toBe(1);
      expect(failure.mock.calls.filter(([, to]) => String(to) === paths.userComponentEnabledFile(UID))).toHaveLength(1);
      expect(failed.clearedAgents).toBe(0);
      expect(failed.reason).toContain('retry required');
      expect(fs.readFileSync(versionFile)).toEqual(before);
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).custom_note).toBe('preserve me');
    } finally {
      failure.mockRestore();
      syncBuiltinESMExports();
    }
    const retried = await migration.runVersionMigration();
    expect(retried.clearedAgents).toBe(1);
    expect(components.isAgentEnabled(UID, 'retired-agent')).toBe(false);
    expect(fs.readFileSync(versionFile)).not.toEqual(before);
  });
});
