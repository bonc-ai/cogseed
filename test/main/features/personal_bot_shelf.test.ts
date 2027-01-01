import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const UID = 'u1';
const UID2 = 'u2';
let root: string;
let previousWorkspace: string | undefined;

function writeAgent(userId: string, agentId: string, overrides: Record<string, unknown> = {}): void {
  const dir = path.join(root, userId, 'cloud', 'agents', agentId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
    agent_id: agentId,
    name: `Shelf ${agentId}`,
    description_zh: '测试助手',
    description_en: 'Shelf test assistant',
    source: 'custom',
    runtime: { kind: 'in_process' },
    ...overrides,
  }, null, 2) + '\n');
}

function shelfFile(userId = UID): string {
  return path.join(root, userId, 'cloud', 'personal_bot', 'assistant-shelf.json');
}
function visibilityFile(userId = UID): string {
  return path.join(root, userId, 'cloud', 'personal_bot', 'assistant-shelf-visibility.json');
}
function sha(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function load() {
  const shelf = await import('../../../src/main/features/personal_bot_shelf');
  const personalBot = await import('../../../src/main/features/personal_bot');
  return { shelf, personalBot };
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ds02-shelf-'));
  previousWorkspace = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  writeAgent(UID, 'shelf-a');
  writeAgent(UID, 'shelf-b');
  writeAgent(UID, 'shelf-cli', { runtime: { kind: 'cli', cli: 'codex' } });
  writeAgent(UID, 'shelf-off');
  vi.resetModules();
  (await import('../../../src/main/features/users')).activateUser(UID);
});

afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = previousWorkspace;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('DS-02 常用导航（隐藏/重新加入）', () => {
  it('hides only the navigation projection and keeps the definition and old shelf bytes', async () => {
    const { shelf, personalBot } = await load();
    await personalBot.addPersonalBotToShelf(UID, 'shelf-a');
    const agentFile = path.join(root, UID, 'cloud', 'agents', 'shelf-a', 'agent.json');
    const beforeShelf = sha(shelfFile());
    const beforeAgent = sha(agentFile);
    expect((await personalBot.listPersonalBotBots(UID)).map((bot) => bot.agent_id)).toContain('shelf-a');

    await personalBot.setPersonalBotShelfVisibility(UID, 'shelf-a', true);
    expect(await shelf.readHiddenPersonalBotShelfIds(UID)).toEqual(['shelf-a']);
    expect((await personalBot.listPersonalBotBots(UID)).map((bot) => bot.agent_id)).not.toContain('shelf-a');
    expect((await personalBot.listPersonalBotBots(UID, { includeHidden: true })).map(bot => bot.agent_id)).toContain('shelf-a');
    // Hiding never rewrites the old shelf membership, the agent definition or
    // the enable state; it only adds the visibility file.
    expect(sha(shelfFile())).toBe(beforeShelf);
    expect(sha(agentFile)).toBe(beforeAgent);
    expect(JSON.parse(fs.readFileSync(visibilityFile(), 'utf8'))).toEqual({ version: 1, hiddenAgentIds: ['shelf-a'] });
    const chatsDir = path.join(root, UID, 'cloud', 'chats');
    const chatFiles = fs.existsSync(chatsDir) ? fs.readdirSync(chatsDir, { recursive: true }) : [];
    expect(chatFiles.filter((name) => String(name).endsWith('.json'))).toEqual([]);
  });

  it('clears the hidden flag on explicit add even when the id is already explicit', async () => {
    const { shelf, personalBot } = await load();
    await personalBot.addPersonalBotToShelf(UID, 'shelf-a');
    await personalBot.setPersonalBotShelfVisibility(UID, 'shelf-a', true);
    expect(await shelf.readHiddenPersonalBotShelfIds(UID)).toEqual(['shelf-a']);
    // Already explicit: the old writer returned early; explicit use must still
    // clear the hidden projection.
    await personalBot.addPersonalBotToShelf(UID, 'shelf-a');
    expect(await shelf.readHiddenPersonalBotShelfIds(UID)).toEqual([]);
    expect((await personalBot.listPersonalBotBots(UID)).map((bot) => bot.agent_id)).toContain('shelf-a');
  });

  it('isolates two accounts and never leaks one account hidden ids to the other', async () => {
    const { shelf, personalBot } = await load();
    writeAgent(UID2, 'shelf-a2');
    await personalBot.addPersonalBotToShelf(UID, 'shelf-a');
    await personalBot.setPersonalBotShelfVisibility(UID, 'shelf-a', true);
    (await import('../../../src/main/features/users')).activateUser(UID2);
    await personalBot.addPersonalBotToShelf(UID2, 'shelf-a2');
    expect(await shelf.readHiddenPersonalBotShelfIds(UID2)).toEqual([]);
    expect((await personalBot.listPersonalBotBots(UID2)).map((bot) => bot.agent_id)).toContain('shelf-a2');
    expect(await shelf.readHiddenPersonalBotShelfIds(UID)).toEqual(['shelf-a']);
  });

  it('raises an explicit error for a corrupt visibility file instead of treating it as empty', async () => {
    const { shelf } = await load();
    fs.mkdirSync(path.dirname(visibilityFile()), { recursive: true });
    fs.writeFileSync(visibilityFile(), '{not json');
    await expect(shelf.readHiddenPersonalBotShelfIds(UID)).rejects.toThrow();
    fs.writeFileSync(visibilityFile(), JSON.stringify({ version: 2, hiddenAgentIds: [] }));
    await expect(shelf.readHiddenPersonalBotShelfIds(UID)).rejects.toThrow();
  });

  it('serializes concurrent visibility writes under the shelf lock', async () => {
    const { shelf } = await load();
    const calls = [];
    for (let index = 0; index < 12; index += 1) {
      calls.push(shelf.setPersonalBotShelfVisibility(UID, index % 2 ? 'shelf-a' : 'shelf-b', index % 3 !== 0));
    }
    await Promise.all(calls);
    const parsed = JSON.parse(fs.readFileSync(visibilityFile(), 'utf8'));
    expect(parsed.version).toBe(1);
    expect(Array.isArray(parsed.hiddenAgentIds)).toBe(true);
    expect(new Set(parsed.hiddenAgentIds).size).toBe(parsed.hiddenAgentIds.length);
    for (const id of parsed.hiddenAgentIds) expect(['shelf-a', 'shelf-b']).toContain(id);
    // A final serialized write is readable and consistent.
    await shelf.setPersonalBotShelfVisibility(UID, 'shelf-a', true);
    expect(await shelf.readHiddenPersonalBotShelfIds(UID)).toContain('shelf-a');
  });

  it('rejects the default commander and non-native definitions but re-adds a disabled one without enabling it', async () => {
    const { shelf, personalBot } = await load();
    await expect(personalBot.setPersonalBotShelfVisibility(UID, 'commander', true)).rejects.toThrow();
    await expect(personalBot.setPersonalBotShelfVisibility(UID, 'shelf-cli', true)).rejects.toThrow();
    await expect(personalBot.setPersonalBotShelfVisibility(UID, 'shelf-a', 'yes')).rejects.toThrow();
    // Disabled is a valid membership target; adding must not enable it.
    const { setAgentEnabled } = await import('../../../src/main/features/component_enabled');
    setAgentEnabled(UID, 'shelf-off', false);
    const before = sha(path.join(root, UID, 'cloud', 'agents', 'shelf-off', 'agent.json'));
    const bot = await personalBot.addPersonalBotToShelf(UID, 'shelf-off');
    expect(bot.agent_id).toBe('shelf-off');
    expect(bot.enabled).toBe(false);
    expect(sha(path.join(root, UID, 'cloud', 'agents', 'shelf-off', 'agent.json'))).toBe(before);
    await personalBot.setPersonalBotShelfVisibility(UID, 'shelf-off', true);
    expect(await shelf.readHiddenPersonalBotShelfIds(UID)).toContain('shelf-off');
  });

  it('keeps explicit and hidden state separate from the used-ids projection', async () => {
    const { shelf, personalBot } = await load();
    await shelf.addPersonalBotShelfId(UID, 'shelf-a');
    await personalBot.setPersonalBotShelfVisibility(UID, 'shelf-a', true);
    // Hidden id is still explicit on disk (recoverable), but not offered.
    expect(JSON.parse(fs.readFileSync(shelfFile(), 'utf8')).agentIds).toEqual(['shelf-a']);
    expect((await personalBot.listPersonalBotBots(UID)).map((bot) => bot.agent_id)).not.toContain('shelf-a');
    // Showing it again returns to the common list without rewriting the shelf.
    const before = sha(shelfFile());
    await personalBot.setPersonalBotShelfVisibility(UID, 'shelf-a', false);
    expect(sha(shelfFile())).toBe(before);
    expect((await personalBot.listPersonalBotBots(UID)).map((bot) => bot.agent_id)).toContain('shelf-a');
  });

  it('rejects real corrupt visibility shapes and keeps the old shelf bytes untouched', async () => {
    const { shelf, personalBot } = await load();
    await personalBot.addPersonalBotToShelf(UID, 'shelf-a');
    const beforeShelf = sha(shelfFile());
    const shapes = ['{}', '[]', 'null', '{"version":1,"hiddenAgentIds":[123]}',
      '{"version":1,"hiddenAgentIds":["bad id"]}', '{"version":1,"hiddenAgentIds":"shelf-a"}',
      '{"version":2,"hiddenAgentIds":[]}'];
    fs.mkdirSync(path.dirname(visibilityFile()), { recursive: true });
    for (const shape of shapes) {
      fs.writeFileSync(visibilityFile(), shape);
      await expect(shelf.readHiddenPersonalBotShelfIds(UID)).rejects.toThrow();
      await expect(personalBot.setPersonalBotShelfVisibility(UID, 'shelf-b', true)).rejects.toThrow();
      // Explicit add validates both states first: the old shelf must stay byte-identical.
      await expect(personalBot.addPersonalBotToShelf(UID, 'shelf-b')).rejects.toThrow();
      expect(sha(shelfFile()), shape).toBe(beforeShelf);
      expect(JSON.parse(fs.readFileSync(shelfFile(), 'utf8')).agentIds).toEqual(['shelf-a']);
    }
  });

  it('de-duplicates legal hidden ids without dropping the valid entries', async () => {
    const { shelf } = await load();
    fs.mkdirSync(path.dirname(visibilityFile()), { recursive: true });
    fs.writeFileSync(visibilityFile(), JSON.stringify({ version: 1, hiddenAgentIds: ['shelf-a', 'shelf-a', 'shelf-b'] }));
    expect(await shelf.readHiddenPersonalBotShelfIds(UID)).toEqual(['shelf-a', 'shelf-b']);
  });

  it('queues hide and explicit add behind the original shelf lock: zero writes before release, deterministic order after', async () => {
    const { shelf, personalBot } = await load();
    const { fileEditLock } = await import('../../../src/main/util/locks');
    const paths = await import('../../../src/main/paths');
    const lock = fileEditLock(paths.userPersonalBotShelfFile(UID));
    let releaseHold: () => void = () => {};
    let enteredHold: () => void = () => {};
    const holdGate = new Promise<void>((resolve) => { releaseHold = resolve; });
    const entered = new Promise<void>((resolve) => { enteredHold = resolve; });
    // Hold the exact lock the owning shelf uses.
    const holdDone = lock.runExclusive(async () => { enteredHold(); await holdGate; });
    await entered;
    const beforeShelf = fs.existsSync(shelfFile()) ? sha(shelfFile()) : null;
    const beforeVisibility = fs.existsSync(visibilityFile()) ? sha(visibilityFile()) : null;
    // Queue in call order: hide first, then explicit add.
    // Both operations enter the owning lock synchronously here, so the mutex
    // queue order equals this call order (no preamble that could reorder them).
    const hide = shelf.setPersonalBotShelfVisibility(UID, 'shelf-a', true);
    const add = shelf.addPersonalBotShelfId(UID, 'shelf-a');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fs.existsSync(shelfFile()) ? sha(shelfFile()) : null).toBe(beforeShelf);
    expect(fs.existsSync(visibilityFile()) ? sha(visibilityFile()) : null).toBe(beforeVisibility);
    releaseHold();
    await holdDone;
    await Promise.all([hide, add]);
    // FIFO: hide then add, so the explicit add clears the hidden flag last.
    expect(await shelf.readHiddenPersonalBotShelfIds(UID)).not.toContain('shelf-a');
    expect((await personalBot.listPersonalBotBots(UID)).some((bot) => bot.agent_id === 'shelf-a')).toBe(true);
    // Reverse queue on the same lock: add then hide ends hidden.
    let release2: () => void = () => {};
    let entered2: () => void = () => {};
    const gate2 = new Promise<void>((resolve) => { release2 = resolve; });
    const enteredSecond = new Promise<void>((resolve) => { entered2 = resolve; });
    const holdDone2 = lock.runExclusive(async () => { entered2(); await gate2; });
    await enteredSecond;
    const add2 = shelf.addPersonalBotShelfId(UID, 'shelf-a');
    const hide2 = shelf.setPersonalBotShelfVisibility(UID, 'shelf-a', true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    release2();
    await holdDone2;
    await Promise.all([add2, hide2]);
    expect(await shelf.readHiddenPersonalBotShelfIds(UID)).toContain('shelf-a');
    expect((await personalBot.listPersonalBotBots(UID)).some((bot) => bot.agent_id === 'shelf-a')).toBe(false);
  });
});
