import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const UID = 'pa-recovery-a';
const OTHER = 'pa-recovery-b';
let root: string;
let previousRoot: string | undefined;

const loadCreation = () => import('../../../src/main/features/personal_bot_creation');
const loadShelf = () => import('../../../src/main/features/personal_bot_shelf');
const agentsDir = (userId = UID) => path.join(root, userId, 'cloud', 'agents');
const shelfFile = (userId = UID) => path.join(root, userId, 'cloud', 'personal_bot', 'assistant-shelf.json');

function agentIds(userId = UID): string[] {
  try {
    return fs.readdirSync(agentsDir(userId)).filter((name) => !name.startsWith('.'));
  } catch {
    return [];
  }
}

/** Leave a confirmed receipt pending after the assistant definition was written:
 * the shelf read fails, which is the same observable state as closing the window
 * after the create call but before the association write. */
async function interruptAfterWrite(requestId: string, name: string) {
  const file = shelfFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{not-json');
  const creation = await loadCreation();
  const input = { requestId, name, description: 'DESCRIPTION_SECRET', instructions: 'INSTRUCTION_SECRET' };
  await creation.createPersonalAssistantWithRequest(UID, input);
  await expect(creation.completePersonalAssistantCreation(UID, requestId)).rejects.toThrow();
  expect(agentIds()).toHaveLength(1);
  fs.rmSync(file, { force: true });
  return { creation, input, agentId: agentIds()[0], requestFile: creation.personalAssistantCreationRequestFile(UID, requestId) };
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-creation-recovery-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  (await import('../../../src/main/features/users')).activateUser(UID);
  (await import('../../../src/main/i18n')).setCurrentUiLang('en');
});

afterEach(async () => {
  try {
    await (await import('../../../src/main/quality/report')).drainReportWrites();
  } finally {
    if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
    else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('confirmed personal assistant creation recovery', () => {
  it('creates once, completes the shelf, and replays the same request on the same object', async () => {
    const creation = await loadCreation();
    const input = {
      requestId: 'req-create-once',
      name: 'Research helper',
      description: 'DESCRIPTION_MARKER',
      instructions: 'INSTRUCTION_MARKER',
      icon: 'squirrel-headset',
      color: 'mint',
    };
    const first = await creation.createPersonalAssistantWithRequest(UID, input);
    await expect(creation.completePersonalAssistantCreation(UID, input.requestId, 'wrong-id'))
      .rejects.toMatchObject({ code: 'E_PERSONAL_ASSISTANT_CREATION_CONFLICT' });
    expect(await (await loadShelf()).readPersonalBotShelfIds(UID)).toEqual([]);
    await creation.completePersonalAssistantCreation(UID, input.requestId, first!.agent_id);
    expect(first?.agent_id).toMatch(/^[a-f0-9]{12}$/);
    expect(agentIds()).toEqual([first!.agent_id]);
    expect(await (await loadShelf()).readPersonalBotShelfIds(UID)).toEqual([first!.agent_id]);

    const receiptFile = creation.personalAssistantCreationRequestFile(UID, input.requestId);
    const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    expect(receipt).toMatchObject({
      version: 1, kind: 'personal_assistant_creation', requestId: input.requestId,
      agentId: first!.agent_id, listed: true,
    });
    expect(JSON.stringify(receipt)).not.toContain('DESCRIPTION_MARKER');
    expect(JSON.stringify(receipt)).not.toContain('INSTRUCTION_MARKER');
    expect(JSON.stringify(receipt)).not.toContain(root);

    const replay = await creation.createPersonalAssistantWithRequest(UID, { ...input, name: '  Research helper  ' });
    expect(replay?.agent_id).toBe(first!.agent_id);
    expect(agentIds()).toHaveLength(1);

    await expect(creation.createPersonalAssistantWithRequest(UID, { ...input, instructions: 'changed' }))
      .rejects.toMatchObject({ code: 'E_PERSONAL_ASSISTANT_CREATION_CONFLICT' });
    await expect(creation.createPersonalAssistantWithRequest(UID, { ...input, requestId: 'req-create-second' }))
      .rejects.toMatchObject({ code: 'E_AGENT_NAME_TAKEN' });
    await expect(creation.createPersonalAssistantWithRequest(UID, { ...input, requestId: '../bad' }))
      .rejects.toThrow(/request id/);
    expect(agentIds()).toEqual([first!.agent_id]);
  });

  it('serializes a double-clicked request and repeated completion calls', async () => {
    const creation = await loadCreation();
    const input = { requestId: 'req-double', name: 'Double click helper', instructions: 'one' };
    const [a, b] = await Promise.all([
      creation.createPersonalAssistantWithRequest(UID, input),
      creation.createPersonalAssistantWithRequest(UID, input),
    ]);
    expect(a?.agent_id).toBeTruthy();
    expect(b?.agent_id).toBe(a?.agent_id);
    expect(agentIds()).toEqual([a!.agent_id]);
    await Promise.all([
      creation.completePersonalAssistantCreation(UID, input.requestId),
      creation.completePersonalAssistantCreation(UID, input.requestId),
    ]);
    await creation.recoverPendingPersonalAssistantCreations(UID);
    expect(await (await loadShelf()).readPersonalBotShelfIds(UID)).toEqual([a!.agent_id]);
  });

  it('keeps the old create path for a missing request id', async () => {
    const creation = await loadCreation();
    const legacy = await creation.createPersonalAssistantWithRequest(UID, { name: 'Legacy helper' });
    expect(legacy?.agent_id).toMatch(/^[a-f0-9]{12}$/);
    expect(agentIds()).toEqual([legacy!.agent_id]);
    expect(fs.existsSync(path.join(root, UID, 'local', 'personal_bot', 'creation-requests'))).toBe(false);
    await expect(creation.completePersonalAssistantCreation(UID, 'never-created'))
      .rejects.toMatchObject({ code: 'E_PERSONAL_ASSISTANT_CREATION_NOT_FOUND' });
  });

  it('recovers only an existing created object and leaves an empty reservation inert', async () => {
    const { creation, agentId, requestFile, input } = await interruptAfterWrite('req-after-write', 'Interrupted helper');
    const shelf = await loadShelf();
    expect(JSON.parse(fs.readFileSync(requestFile, 'utf8')).listed).toBe(false);
    await creation.recoverPendingPersonalAssistantCreations(UID);
    expect(await shelf.readPersonalBotShelfIds(UID)).toEqual([agentId]);
    expect(JSON.parse(fs.readFileSync(requestFile, 'utf8')).listed).toBe(true);

    const ghostId = 'req-before-write';
    const ghostFile = creation.personalAssistantCreationRequestFile(UID, ghostId);
    fs.writeFileSync(ghostFile, JSON.stringify({
      version: 1, kind: 'personal_assistant_creation', requestId: ghostId,
      fingerprint: '0'.repeat(64), agentId: '111111111111', listed: false,
    }));
    await creation.recoverPendingPersonalAssistantCreations(UID);
    expect(agentIds()).toEqual([agentId]);
    expect(await shelf.readPersonalBotShelfIds(UID)).toEqual([agentId]);
    await expect(creation.createPersonalAssistantWithRequest(UID, { ...input, requestId: ghostId, name: 'Ghost helper' }))
      .rejects.toMatchObject({ code: 'E_PERSONAL_ASSISTANT_CREATION_CONFLICT' });
    expect(agentIds()).toEqual([agentId]);
  });

  it('isolates a pending receipt by account and completes it only after switching back', async () => {
    const { creation, agentId, input } = await interruptAfterWrite('req-account', 'Account helper');
    const users = await import('../../../src/main/features/users');
    const shelf = await loadShelf();
    users.activateUser(OTHER);
    await creation.recoverPendingPersonalAssistantCreations(OTHER);
    await expect(creation.completePersonalAssistantCreation(OTHER, input.requestId))
      .rejects.toMatchObject({ code: 'E_PERSONAL_ASSISTANT_CREATION_NOT_FOUND' });
    await expect(creation.createPersonalAssistantWithRequest(UID, input)).rejects.toThrow('session account');
    await expect(creation.completePersonalAssistantCreation(UID, input.requestId)).rejects.toThrow('session account');
    expect(agentIds(OTHER)).toEqual([]);
    expect(await shelf.readPersonalBotShelfIds(OTHER)).toEqual([]);
    expect(await shelf.readPersonalBotShelfIds(UID)).toEqual([]);

    users.activateUser(UID);
    await creation.recoverPendingPersonalAssistantCreations(UID);
    expect(await shelf.readPersonalBotShelfIds(UID)).toEqual([agentId]);
  });

  it('does not re-add an assistant the user hid before recovery', async () => {
    const { creation, agentId, input, requestFile } = await interruptAfterWrite('req-hidden', 'Hidden helper');
    const personalBot = await import('../../../src/main/features/personal_bot');
    const shelf = await loadShelf();
    await personalBot.setPersonalBotShelfVisibility(UID, agentId, true);
    await creation.recoverPendingPersonalAssistantCreations(UID);
    expect(await shelf.readPersonalBotShelfIds(UID)).toEqual([]);
    expect(await shelf.readHiddenPersonalBotShelfIds(UID)).toContain(agentId);
    expect(JSON.parse(fs.readFileSync(requestFile, 'utf8')).listed).toBe(false);
    await creation.completePersonalAssistantCreation(UID, input.requestId);
    expect(await shelf.readPersonalBotShelfIds(UID)).toEqual([]);
    expect(await shelf.readHiddenPersonalBotShelfIds(UID)).toContain(agentId);
  });

  it('does not associate a revoked assistant until it is valid again', async () => {
    const { creation, agentId } = await interruptAfterWrite('req-revoked', 'Revoked helper');
    const { setAgentEnabled } = await import('../../../src/main/features/component_enabled');
    const shelf = await loadShelf();
    await setAgentEnabled(UID, agentId, false);
    await creation.recoverPendingPersonalAssistantCreations(UID);
    expect(await shelf.readPersonalBotShelfIds(UID)).toEqual([]);
    await setAgentEnabled(UID, agentId, true);
    await creation.recoverPendingPersonalAssistantCreations(UID);
    expect(await shelf.readPersonalBotShelfIds(UID)).toEqual([agentId]);
  });

  it('keeps a deleted assistant deleted on request replay and startup recovery', async () => {
    const creation = await loadCreation();
    const agents = await import('../../../src/main/features/agents');
    const input = { requestId: 'req-deleted', name: 'Deleted helper', instructions: 'one' };
    const created = await creation.createPersonalAssistantWithRequest(UID, input);
    expect(await agents.deleteCustomAgentForUser(UID, created!.agent_id)).toBe(true);
    expect(agentIds()).toEqual([]);

    await expect(creation.createPersonalAssistantWithRequest(UID, input))
      .rejects.toMatchObject({ code: 'E_PERSONAL_ASSISTANT_CREATION_UNAVAILABLE' });
    await creation.recoverPendingPersonalAssistantCreations(UID);
    expect(await creation.completePersonalAssistantCreation(UID, input.requestId)).toBeNull();
    expect(agentIds()).toEqual([]);
  });
});

it('lets a hide that lands during completion win over the automatic shelf add', async () => {
  const { creation, agentId, requestFile } = await interruptAfterWrite('req-hide-race', 'Hide race helper');
  const shelf = await import('../../../src/main/features/personal_bot_shelf');
  const add = shelf.addPersonalBotShelfId;
  const spy = vi.spyOn(shelf, 'addPersonalBotShelfId').mockImplementationOnce(async (userId, id, original) => {
    await shelf.setPersonalBotShelfVisibility(userId, id, true);
    return add(userId, id, original);
  });
  try {
    await creation.recoverPendingPersonalAssistantCreations(UID);
    expect(spy).toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
  expect(await shelf.readPersonalBotShelfIds(UID)).toEqual([]);
  expect(await shelf.readHiddenPersonalBotShelfIds(UID)).toContain(agentId);
  expect(JSON.parse(fs.readFileSync(requestFile, 'utf8')).listed).toBe(false);
});
