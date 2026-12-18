import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

// T02b RED contract. Exercise the existing personal validation through its
// read-binding and pre-dispatch callers. Do not replace spaces/users/agents
// or the validator with mocks: an empty effective set must fail in real code.
// No model invocation, Runtime execution or client is needed by this suite.
vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const UID = 't02b-owner-user';
const OTHER_UID = 't02b-other-user';
const OWNER = 't02b-owner';
const OTHER = 't02b-other';
const SID = 'sp_t02b';
let root: string;
let previousRoot: string | undefined;

function write(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value), 'utf8');
}

async function writeAgent(userId: string, agentId: string, name = agentId): Promise<string> {
  const { agentDefinitionFile } = await import('../../../src/main/paths');
  const file = agentDefinitionFile(userId, agentId);
  write(file, {
    agent_id: agentId, name, workflow: '',
    description_en: 'Synthetic space admission assistant',
    description_zh: '合成空间准入助手',
    created_at: '2026-12-03T00:00:00.000Z',
    updated_at: '2026-12-03T00:00:00.000Z',
  });
  return file;
}

async function writeSkill(): Promise<string> {
  const { userSkillsDir } = await import('../../../src/main/paths');
  const dir = path.join(userSkillsDir(UID), 't02b-skill');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: Synthetic skill\ndescription: Scope fixture\n---\nSynthetic instructions.\n');
  write(path.join(dir, '_meta.json'), { description_en: 'Synthetic metadata' });
  return dir;
}

// Raw historical metadata is intentional: dangling references and damaged
// files must reach the owning reader, without a CRUD sanitizer hiding them.
async function writeSpace(overrides: Record<string, unknown> = {}, userId = UID): Promise<string> {
  const { spaceMetaFile } = await import('../../../src/main/paths');
  const file = spaceMetaFile(userId, SID);
  write(file, {
    space_id: SID, name: 'Synthetic restricted space',
    extra_agents: [OWNER], extra_skills: [], base_agents: [], secondary_template_ids: [],
    created_at: '2026-12-03T00:00:00.000Z',
    updated_at: '2026-12-03T00:00:00.000Z',
    ...overrides,
  });
  return file;
}

async function historicalConversation(spaceId: string | null = SID) {
  const chats = await import('../../../src/main/features/chats');
  return chats.createConversation(UID, {
    title: 'Original restricted history', agentId: OWNER, personalBotAgentId: OWNER,
    ...(spaceId ? { spaceId } : {}),
  });
}

async function readBinding(cid: string, userId = UID) {
  const { createReadInputProof } = await import('../../../src/main/util/read-input-proof');
  const personal = await import('../../../src/main/features/personal_bot');
  const proof = createReadInputProof();
  const binding = await personal.getPersonalBotBinding(userId, cid, proof);
  proof.assertCurrent();
  return binding;
}

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-t02b-admission-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const users = await import('../../../src/main/features/users');
  users.activateUser(UID);
  await writeAgent(UID, OWNER);
  await writeAgent(UID, OTHER);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await drainMainRuntimeForTest(UID, OTHER_UID);
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('T02b: personal bot strict space resource admission', () => {
  it('admits the exact original owner present in the effective scoped resource set', async () => {
    await writeSpace();
    const conversation = await historicalConversation();
    const personal = await import('../../../src/main/features/personal_bot');
    expect(await readBinding(conversation.conversation_id)).toMatchObject({
      agentId: OWNER, spaceId: SID, availability: { canSend: true },
    });
    await expect(personal.resolvePersonalBotSendRoute(UID, conversation.conversation_id))
      .resolves.toEqual({ agentId: OWNER });
  });

  it.each([
    ['empty configured resources', { extra_agents: [] }],
    ['all referenced agents deleted', { extra_agents: ['t02b-deleted'] }],
    ['all referenced skills deleted', { extra_agents: [], extra_skills: ['t02b-deleted-skill'] }],
    ['missing template bundle', { extra_agents: [], primary_template_id: 't02b-deleted-template' }],
    ['unresolved base agent', { extra_agents: [], base_agents: ['t02b-uninstalled-cli'] }],
  ] as const)('denies %s for both historical binding and pre-dispatch', async (_name, resources) => {
    await writeSpace(resources);
    const conversation = await historicalConversation();
    const personal = await import('../../../src/main/features/personal_bot');
    const { conversationLayout } = await import('../../../src/main/util/project-layout');
    const meta = conversationLayout(UID, conversation.conversation_id).metaFile;
    const before = fs.readFileSync(meta, 'utf8');
    expect(await readBinding(conversation.conversation_id)).toMatchObject({
      agentId: OWNER, spaceId: SID,
      availability: { canSend: false, reason: 'agent_outside_space' },
    });
    await expect(personal.resolvePersonalBotSendRoute(UID, conversation.conversation_id))
      .rejects.toMatchObject({ code: 'agent_outside_space' });
    expect(fs.readFileSync(meta, 'utf8')).toBe(before);
  });

  it('does not substitute a same-name agent for the original owner', async () => {
    await writeAgent(UID, OTHER, OWNER);
    await writeSpace({ extra_agents: [OTHER] });
    const conversation = await historicalConversation();
    const personal = await import('../../../src/main/features/personal_bot');
    expect(await readBinding(conversation.conversation_id)).toMatchObject({
      agentId: OWNER, availability: { canSend: false, reason: 'agent_outside_space' },
    });
    await expect(personal.resolvePersonalBotSendRoute(UID, conversation.conversation_id))
      .rejects.toMatchObject({ code: 'agent_outside_space' });
  });

  it.each(['missing', 'corrupt-json', 'wrong-identity'] as const)(
    'denies a %s space without rebinding existing history to the default scope', async fault => {
      const file = await writeSpace();
      const conversation = await historicalConversation();
      if (fault === 'missing') fs.unlinkSync(file);
      if (fault === 'corrupt-json') fs.writeFileSync(file, '{broken', 'utf8');
      if (fault === 'wrong-identity') await writeSpace({ space_id: 'sp_different' });
      const personal = await import('../../../src/main/features/personal_bot');
      expect(await readBinding(conversation.conversation_id)).toMatchObject({
        agentId: OWNER, spaceId: SID,
        availability: { canSend: false, reason: 'space_unavailable' },
      });
      await expect(personal.resolvePersonalBotSendRoute(UID, conversation.conversation_id))
        .rejects.toMatchObject({ code: 'space_unavailable' });
      const { getConversation } = await import('../../../src/main/features/chats');
      expect(await getConversation(UID, conversation.conversation_id)).toMatchObject({
        personal_bot_agent_id: OWNER, space_id: SID,
      });
    },
  );

  it.each(['missing', 'corrupt-json'] as const)(
    'denies a %s agent catalog instead of trusting its configured space reference', async fault => {
      await writeSpace();
      const conversation = await historicalConversation();
      const { agentDefinitionFile } = await import('../../../src/main/paths');
      const file = agentDefinitionFile(UID, OWNER);
      if (fault === 'missing') fs.unlinkSync(file);
      else fs.writeFileSync(file, '{broken', 'utf8');
      expect(await readBinding(conversation.conversation_id)).toMatchObject({
        agentId: OWNER, spaceId: SID, availability: { canSend: false },
      });
      const personal = await import('../../../src/main/features/personal_bot');
      await expect(personal.resolvePersonalBotSendRoute(UID, conversation.conversation_id)).rejects.toThrow();
    },
  );

  it.each(['missing', 'corrupt', 'unreadable'] as const)(
    'denies a %s skill catalog even when the scoped owner agent is still valid', async fault => {
      await writeSpace({ extra_skills: ['t02b-skill'] });
      await writeSkill();
      const conversation = await historicalConversation();
      const metadata = await import('../../../src/main/model/core-agent/skill-registry');
      const error = fault === 'corrupt'
        ? new SyntaxError('Synthetic corrupt skill catalog')
        : Object.assign(new Error('Synthetic unavailable skill catalog'), {
          code: fault === 'missing' ? 'ENOENT' : 'EACCES',
        });
      // Strict inspection uses this existing fresh, no-write catalog owner.
      // Fault injection follows that boundary, not the caching UI catalog.
      // Real damaged/missing metadata is separately exercised below.
      const catalog = vi.spyOn(metadata, 'listSkillSpecsForAgentMetadata').mockRejectedValue(error);
      expect(await readBinding(conversation.conversation_id)).toMatchObject({
        agentId: OWNER, spaceId: SID, availability: { canSend: false },
      });
      const personal = await import('../../../src/main/features/personal_bot');
      await expect(personal.resolvePersonalBotSendRoute(UID, conversation.conversation_id)).rejects.toThrow();
      expect(catalog).toHaveBeenCalled();
    },
  );

  it.each(['missing-definition', 'corrupt-sidecar', 'definition-is-directory'] as const)(
    'freshly denies actual %s metadata after a prior valid admission', async fault => {
      await writeSpace({ extra_skills: ['t02b-skill'] });
      const dir = await writeSkill();
      const conversation = await historicalConversation();
      expect(await readBinding(conversation.conversation_id)).toMatchObject({ availability: { canSend: true } });
      const definition = path.join(dir, 'SKILL.md');
      if (fault === 'corrupt-sidecar') fs.writeFileSync(path.join(dir, '_meta.json'), '{broken', 'utf8');
      else {
        fs.unlinkSync(definition);
        if (fault === 'definition-is-directory') fs.mkdirSync(definition);
      }
      const before = fault === 'corrupt-sidecar' ? fs.readFileSync(path.join(dir, '_meta.json'), 'utf8') : null;
      expect(await readBinding(conversation.conversation_id)).toMatchObject({
        agentId: OWNER, spaceId: SID, availability: { canSend: false, reason: 'space_unavailable' },
      });
      const personal = await import('../../../src/main/features/personal_bot');
      await expect(personal.resolvePersonalBotSendRoute(UID, conversation.conversation_id))
        .rejects.toMatchObject({ code: 'space_unavailable' });
      if (before !== null) expect(fs.readFileSync(path.join(dir, '_meta.json'), 'utf8')).toBe(before);
    },
  );

  it('does not require a skill catalog when the space has no configured skills', async () => {
    await writeSpace();
    const conversation = await historicalConversation();
    const metadata = await import('../../../src/main/model/core-agent/skill-registry');
    const catalog = vi.spyOn(metadata, 'listSkillSpecsForAgentMetadata').mockRejectedValue(new Error('Unused catalog'));
    expect(await readBinding(conversation.conversation_id)).toMatchObject({ availability: { canSend: true } });
    expect(catalog).not.toHaveBeenCalled();
  });

  it('ignores a corrupt unrelated agent definition while retaining exact owner admission', async () => {
    await writeSpace();
    const conversation = await historicalConversation();
    const { agentDefinitionFile } = await import('../../../src/main/paths');
    fs.writeFileSync(agentDefinitionFile(UID, OTHER), '{broken', 'utf8');
    expect(await readBinding(conversation.conversation_id)).toMatchObject({
      agentId: OWNER, availability: { canSend: true },
    });
  });

  it('does not derive canSend from an aliased directory claiming the missing original owner', async () => {
    await writeSpace();
    const { agentDefinitionFile } = await import('../../../src/main/paths');
    const ownerFile = agentDefinitionFile(UID, OWNER);
    fs.renameSync(path.dirname(ownerFile), path.join(path.dirname(path.dirname(ownerFile)), 't02b-alias'));
    const { createReadInputProof } = await import('../../../src/main/util/read-input-proof');
    const { inspectSpaceScope } = await import('../../../src/main/features/spaces');
    const proof = createReadInputProof();
    // Isolate space admission: a separate missing-owner dispatch guard must not
    // hide membership derived from the alias's unverified directory identity.
    const scope = await inspectSpaceScope(UID, SID, { strict: true, proof, operation: 'execute' });
    proof.assertCurrent();
    const canSend = scope.state === 'restricted' && scope.agents.has(OWNER);
    expect(canSend).toBe(false);
  });

  it('keeps execution denied when the required disabled-owner install metadata becomes corrupt', async () => {
    await writeSpace();
    const { agentDefinitionFile, userMarketplaceAgentsDir } = await import('../../../src/main/paths');
    const ownerFile = agentDefinitionFile(UID, OWNER);
    const installedDir = path.join(userMarketplaceAgentsDir(UID), OWNER);
    fs.mkdirSync(path.dirname(installedDir), { recursive: true });
    fs.renameSync(path.dirname(ownerFile), installedDir);
    const installFile = path.join(installedDir, '_install.json');
    write(installFile, { status: 'disabled' });
    const personal = await import('../../../src/main/features/personal_bot');
    await expect(personal.validatePersonalBotSpace(UID, SID, OWNER, undefined, 'execute'))
      .rejects.toMatchObject({ code: 'agent_outside_space' });
    fs.writeFileSync(installFile, '{broken', 'utf8');
    await expect(personal.validatePersonalBotSpace(UID, SID, OWNER, undefined, 'execute'))
      .rejects.toMatchObject({ code: 'space_unavailable' });
  });

  it('preserves owner availability when an unrelated stored agent has numeric created_at', async () => {
    await writeSpace();
    const conversation = await historicalConversation();
    expect(await readBinding(conversation.conversation_id)).toMatchObject({ availability: { canSend: true } });
    const { agentDefinitionFile } = await import('../../../src/main/paths');
    const unrelatedFile = agentDefinitionFile(UID, OTHER);
    const unrelated = JSON.parse(fs.readFileSync(unrelatedFile, 'utf8'));
    write(unrelatedFile, { ...unrelated, created_at: 123 });
    expect(await readBinding(conversation.conversation_id)).toMatchObject({
      agentId: OWNER, spaceId: SID, availability: { canSend: true },
    });
  });

  it('retains disabled original membership for history-read while blocking execution', async () => {
    await writeSpace();
    const { setAgentEnabled } = await import('../../../src/main/features/component_enabled');
    await setAgentEnabled(UID, OWNER, false);
    const personal = await import('../../../src/main/features/personal_bot');
    await expect(personal.validatePersonalBotSpace(UID, SID, OWNER, undefined, 'read')).resolves.toEqual(new Set());
    await expect(personal.validatePersonalBotSpace(UID, SID, OWNER))
      .rejects.toMatchObject({ code: 'agent_outside_space' });
    await expect(personal.validatePersonalBotSpace(UID, SID, OTHER, undefined, 'read'))
      .rejects.toMatchObject({ code: 'agent_outside_space' });
  });

  it('rejects first admission into an empty explicit space before creating any personal conversation', async () => {
    await writeSpace({ extra_agents: [] });
    const personal = await import('../../../src/main/features/personal_bot');
    await expect(personal.openPersonalBotConversation(UID, { agentId: OWNER, spaceId: SID }))
      .rejects.toMatchObject({ code: 'agent_outside_space' });
    const chats = await import('../../../src/main/features/chats');
    expect(await chats.listPersonalBotConversations(UID, OWNER, 0)).toEqual([]);
  });

  it('records space resources in the read proof so removal invalidates a prior positive result', async () => {
    const file = await writeSpace();
    const conversation = await historicalConversation();
    const { createReadInputProof } = await import('../../../src/main/util/read-input-proof');
    const personal = await import('../../../src/main/features/personal_bot');
    const proof = createReadInputProof();
    expect(await personal.getPersonalBotBinding(UID, conversation.conversation_id, proof))
      .toMatchObject({ availability: { canSend: true } });
    proof.assertCurrent();
    fs.unlinkSync(file);
    expect(() => proof.assertCurrent()).toThrow('read proof input changed');
    expect(await readBinding(conversation.conversation_id)).toMatchObject({ availability: { canSend: false } });
  });

  it('uses the source account catalog even when another account has the same space and agent IDs', async () => {
    await writeSpace({ extra_agents: [] });
    const conversation = await historicalConversation();
    const users = await import('../../../src/main/features/users');
    users.activateUser(OTHER_UID);
    await writeAgent(OTHER_UID, OWNER);
    await writeSpace({}, OTHER_UID);
    expect(await readBinding(conversation.conversation_id, OTHER_UID)).toBeNull();
    users.activateUser(UID);
    expect(await readBinding(conversation.conversation_id)).toMatchObject({
      agentId: OWNER, spaceId: SID, availability: { canSend: false },
    });
  });

  it('preserves ordinary/group S1: no space and empty effective resources still resolve to null', async () => {
    await writeSpace({ extra_agents: ['t02b-deleted'], extra_skills: ['t02b-deleted-skill'] });
    const spaces = await import('../../../src/main/features/spaces');
    expect(await spaces.resolveSpaceScope(UID, undefined)).toBeNull();
    expect(await spaces.resolveSpaceScope(UID, null)).toBeNull();
    expect(await spaces.resolveSpaceScope(UID, SID)).toBeNull();
    expect(await spaces.resolveSpaceScope(UID, 'sp_missing')).toBeNull();
  });

  it('keeps the existing authorized default workspace without granting a different explicit space', async () => {
    const defaultRoot = path.join(root, 'authorized-default');
    fs.mkdirSync(defaultRoot, { recursive: true });
    const workspaces = await import('../../../src/main/features/user_workspace');
    expect(workspaces.setWorkspacePath(UID, defaultRoot).ok).toBe(true);
    const conversation = await historicalConversation(null);
    expect(await readBinding(conversation.conversation_id)).toMatchObject({
      agentId: OWNER, spaceId: null, availability: { canSend: true },
    });
    expect(fs.realpathSync(workspaces.getWorkspacePath(UID))).toBe(fs.realpathSync(defaultRoot));
    await writeSpace({ extra_agents: [] });
    const personal = await import('../../../src/main/features/personal_bot');
    await expect(personal.openPersonalBotConversation(UID, { agentId: OWNER, spaceId: SID }))
      .rejects.toMatchObject({ code: 'agent_outside_space' });
  });
});
