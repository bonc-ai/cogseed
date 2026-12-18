// DS-T03 attachment owner first-stage TEST-ONLY contracts. The planned owner
// APIs are createPersonalDraft and verifyPersonalDraftSelection; until they
// exist these tests are the expected RED handoff. No product source is written.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FILE_SYMLINKS_SUPPORTED } from '../../helpers/fs-capabilities';

const UID = 't03-attachment-user';
let root: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-t03-attachment-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser(UID);
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

async function attachments(): Promise<any> {
  return import('../../../src/main/features/chat_attachments');
}

function requireDraftApi(mod: any): void {
  expect(mod.createPersonalDraft, 'planned attachment owner createPersonalDraft is not implemented yet').toBeTypeOf('function');
  expect(mod.verifyPersonalDraftSelection, 'planned attachment owner verifyPersonalDraftSelection is not implemented yet').toBeTypeOf('function');
}

async function createAssistant(name: string): Promise<string> {
  const agents = await import('../../../src/main/features/agents');
  const agent = await agents.createPersonalAssistantForUser(UID, { name });
  expect(agent).not.toBeNull();
  return agent!.agent_id;
}

async function createSpace(name: string, assistantId: string): Promise<string> {
  const spaces = await import('../../../src/main/features/spaces');
  const created = await spaces.createSpace(UID, { name, extra_agents: [assistantId] });
  expect(created.ok).toBe(true);
  return (created as any).space.space_id;
}

async function createDraft(assistantId: string, spaceId: string | null): Promise<{ draftCid: string; bindingToken: string }> {
  const mod = await attachments();
  requireDraftApi(mod);
  return mod.createPersonalDraft(UID, { assistantId, spaceId });
}

async function upload(draftCid: string, name: string, bytes: string): Promise<{ name: string; attachmentId: string; revision: string }> {
  const mod = await attachments();
  const result = await mod.uploadAttachment(UID, draftCid, name, Buffer.from(bytes, 'utf8'));
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(result.info.attachmentId, 'owner must return a stable attachment identity').toBeTypeOf('string');
  expect(result.info.attachmentId.length).toBeGreaterThan(0);
  expect(result.info.revision, 'owner must return a byte version').toBeTypeOf('string');
  expect(result.info.revision.length).toBeGreaterThan(0);
  return { name: result.info.name, attachmentId: result.info.attachmentId, revision: result.info.revision };
}

async function selection(draft: { draftCid: string; bindingToken: string }, assistantId: string, spaceId: string | null, items: Array<{ name: string; attachmentId: string; revision: string }>) {
  const mod = await attachments();
  requireDraftApi(mod);
  return mod.verifyPersonalDraftSelection(UID, {
    draftCid: draft.draftCid,
    bindingToken: draft.bindingToken,
    assistantId,
    spaceId,
    selected: items.map(({ attachmentId, revision, name }) => ({ attachmentId, revision, name })),
  });
}

async function draftDir(cid: string): Promise<string> {
  const { chatAttachmentDraftDir } = await import('../../../src/main/paths');
  const dir = chatAttachmentDraftDir(UID, cid);
  const resolved = path.resolve(dir);
  if (!resolved.startsWith(path.resolve(root) + path.sep)) throw new Error('draft path escaped temporary root');
  return resolved;
}

describe('T03 attachment draft scope and byte identity (RED until attachment owner adds draft APIs)', () => {
  it('isolates same-name bytes in A/X and B/Y local draft roots and rejects cross-scope selection', async () => {
    const mod = await attachments();
    requireDraftApi(mod);
    const assistantA = await createAssistant('附件 助手甲');
    const assistantB = await createAssistant('附件 助手乙');
    const spaceX = await createSpace('附件 空间X', assistantA);
    const spaceY = await createSpace('附件 空间Y', assistantB);
    const a = await createDraft(assistantA, spaceX);
    const b = await createDraft(assistantB, spaceY);
    const aItem = await upload(a.draftCid, 'same-name.txt', 'A/X bytes');
    const bItem = await upload(b.draftCid, 'same-name.txt', 'B/Y bytes');
    expect(fs.readFileSync(path.join(await draftDir(a.draftCid), aItem.name), 'utf8')).toBe('A/X bytes');
    expect(fs.readFileSync(path.join(await draftDir(b.draftCid), bItem.name), 'utf8')).toBe('B/Y bytes');
    expect(await draftDir(a.draftCid)).not.toBe(await draftDir(b.draftCid));

    await expect(selection(a, assistantA, spaceX, [aItem])).resolves.toMatchObject({
      ok: true, draftCid: a.draftCid,
    });
    await expect(selection(a, assistantB, spaceY, [aItem])).rejects.toThrow(/scope|binding|assistant|space|draft/i);
    await expect(selection(b, assistantA, spaceX, [bItem])).rejects.toThrow(/scope|binding|assistant|space|draft/i);
    expect(fs.readFileSync(path.join(await draftDir(a.draftCid), aItem.name), 'utf8')).toBe('A/X bytes');
    expect(fs.readFileSync(path.join(await draftDir(b.draftCid), bItem.name), 'utf8')).toBe('B/Y bytes');
    expect(fs.existsSync(path.join(root, UID, 'cloud', 'chat_attachments', a.draftCid))).toBe(false);
  });

  it('keeps legacy main_chat uploads readable and never auto-selects them for a personal draft', async () => {
    const mod = await attachments();
    requireDraftApi(mod);
    const assistant = await createAssistant('兼容 助手');
    const legacy = await mod.uploadAttachment(UID, 'main_chat', 'legacy.txt', Buffer.from('legacy bytes', 'utf8'));
    expect(legacy.ok).toBe(true);
    const draft = await createDraft(assistant, null);
    const item = await upload(draft.draftCid, 'personal.txt', 'personal bytes');
    const selected = await selection(draft, assistant, null, [item]);
    expect(selected).toMatchObject({ ok: true, draftCid: draft.draftCid });
    expect(JSON.stringify(selected)).not.toContain('legacy.txt');
    expect((await mod.listAttachments(UID, 'main_chat')).some((row: any) => row.name === 'legacy.txt')).toBe(true);
    expect(fs.readFileSync(path.join(await draftDir('main_chat'), 'legacy.txt'), 'utf8')).toBe('legacy bytes');
  });

  it('rejects an old revision after same name/size/mtime byte replacement and accepts the owner-issued current revision', async () => {
    const mod = await attachments();
    requireDraftApi(mod);
    const assistant = await createAssistant('版本 助手');
    const draft = await createDraft(assistant, null);
    const first = await upload(draft.draftCid, 'replace.txt', 'AAAA');
    const file = path.join(await draftDir(draft.draftCid), first.name);
    const before = fs.statSync(file);
    fs.writeFileSync(file, 'BBBB', 'utf8');
    fs.utimesSync(file, before.atime, before.mtime);
    const after = fs.statSync(file);
    expect(after.size).toBe(before.size);
    expect(Math.floor(after.mtimeMs / 1000)).toBe(Math.floor(before.mtimeMs / 1000));
    await expect(selection(draft, assistant, null, [first])).rejects.toThrow(/revision|version|stale|identity|mismatch|draft/i);
    // A real owner upload establishes the current revision/identity.
    const current = await upload(draft.draftCid, 'replace.txt', 'CCCC');
    await expect(selection(draft, assistant, null, [current])).resolves.toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(await draftDir(draft.draftCid), current.name), 'utf8')).toBe('CCCC');
  });

  it('rejects bad binding and invalid explicit space without falling back to the user default', async () => {
    const mod = await attachments();
    requireDraftApi(mod);
    const assistant = await createAssistant('绑定 助手');
    const draft = await createDraft(assistant, null);
    const item = await upload(draft.draftCid, 'bound.txt', 'bound bytes');
    const file = path.join(await draftDir(draft.draftCid), item.name);
    const bytes = fs.readFileSync(file);

    await expect(selection({ ...draft, bindingToken: 'not-a-binding' }, assistant, null, [item]))
      .rejects.toThrow(/binding|token|draft|scope|invalid|unavailable/i);
    expect(fs.readFileSync(file)).toEqual(bytes);
    await expect(selection(draft, assistant, 'sp_missing', [item]))
      .rejects.toThrow(/space|scope|binding|unavailable|invalid/i);
    expect(fs.readFileSync(file)).toEqual(bytes);

    await expect(mod.createPersonalDraft(UID, { assistantId: assistant, spaceId: 'sp_missing' }))
      .rejects.toThrow(/space|scope|binding|invalid|unavailable/i);
    await expect(mod.createPersonalDraft(UID, { assistantId: assistant }))
      .rejects.toThrow(/space|scope|binding|invalid|required/i);
    expect(fs.readFileSync(file)).toEqual(bytes);
  });

  it('rejects a stale upload to the original draft after the real space removes the assistant', async () => {
    const mod = await attachments();
    const assistant = await createAssistant('撤权 附件助手');
    const spaceId = await createSpace('附件 撤权空间', assistant);
    const draft = await createDraft(assistant, spaceId);
    const original = await upload(draft.draftCid, 'existing.txt', 'existing bytes');
    const dir = await draftDir(draft.draftCid);
    const files = fs.readdirSync(dir).sort();
    const { removeSpaceResource } = await import('../../../src/main/features/spaces');
    expect(await removeSpaceResource(UID, spaceId, 'agent', assistant)).toMatchObject({ ok: true });

    const stale = await mod.uploadAttachment(UID, draft.draftCid, 'late.txt', Buffer.from('late bytes', 'utf8'));
    expect(stale).toMatchObject({ ok: false });
    expect(fs.readdirSync(dir).sort()).toEqual(files);
    expect(fs.readFileSync(path.join(dir, original.name), 'utf8')).toBe('existing bytes');
  });

  it.runIf(FILE_SYMLINKS_SUPPORTED)('refuses matching bytes reached through an out-of-draft symlink', async () => {
    const assistant = await createAssistant('符号链接 附件助手');
    const draft = await createDraft(assistant, null);
    const item = await upload(draft.draftCid, 'original.txt', 'same bytes');
    const local = path.join(await draftDir(draft.draftCid), item.name);
    const outside = path.join(root, 'outside-draft.txt');
    fs.writeFileSync(outside, 'same bytes');
    fs.unlinkSync(local);
    fs.symlinkSync(outside, local, 'file');

    await expect(selection(draft, assistant, null, [item]))
      .rejects.toThrow(/path|draft|bytes|unavailable|identity|revision/i);
    expect(fs.readFileSync(outside, 'utf8')).toBe('same bytes');
  });

  it('retains both owner-issued selections from concurrent uploads into one personal draft', async () => {
    const assistant = await createAssistant('并行 附件助手');
    const draft = await createDraft(assistant, null);
    const items = await Promise.all([
      upload(draft.draftCid, 'left.txt', 'left bytes'),
      upload(draft.draftCid, 'right.txt', 'right bytes'),
    ]);
    expect(new Set(items.map(item => item.attachmentId)).size).toBe(2);
    await expect(selection(draft, assistant, null, items)).resolves.toMatchObject({ ok: true, draftCid: draft.draftCid });
    const dir = await draftDir(draft.draftCid);
    expect(fs.readFileSync(path.join(dir, 'left.txt'), 'utf8')).toBe('left bytes');
    expect(fs.readFileSync(path.join(dir, 'right.txt'), 'utf8')).toBe('right bytes');
  });
});
