import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-qa-sessions-'));
vi.mock('../../../src/main/paths', () => ({
  userCloudRoot: (userId: string) => path.join(root, userId, 'cloud'),
}));

import { appendKbQaExchange, clearKbQaSessionMessages, createKbQaSession, deleteKbQaSession,
  getKbQaSession, listKbQaSessions, renameKbQaSession } from '../../../src/main/features/kb_qa_sessions';

const personal = { kind: 'personal', spaceId: null, dir: 'notes' };
const workspace = { kind: 'workspace', spaceId: 'space-a', dir: null };

beforeEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('KB QA session store', () => {
  it('creates, reads and filters sessions by exact scope', async () => {
    const personalSession = await createKbQaSession('u1', { scope: personal, title: 'Personal' });
    const workspaceSession = await createKbQaSession('u1', { scope: workspace });
    expect(listKbQaSessions('u1', personal).map(item => item.id)).toEqual([personalSession.id]);
    expect(listKbQaSessions('u1', workspace).map(item => item.id)).toEqual([workspaceSession.id]);
    expect(getKbQaSession('u1', personalSession.id, personal)?.title).toBe('Personal');
    expect(fs.existsSync(path.join(root, 'u1', 'cloud', 'kb_qa_sessions', personalSession.id + '.json'))).toBe(true);
    expect(listKbQaSessions('u2', personal)).toEqual([]);
  });

  it('rejects get and every mutation when stored scope differs', async () => {
    const session = await createKbQaSession('u1', { scope: workspace });
    expect(getKbQaSession('u1', session.id, personal)).toBeNull();
    expect(await renameKbQaSession('u1', session.id, 'Escalated', personal)).toBeNull();
    expect(await clearKbQaSessionMessages('u1', session.id, personal)).toBeNull();
    expect(await appendKbQaExchange('u1', session.id, { question: 'q', answer: 'private leak' }, personal)).toBeNull();
    const beforeDelete = getKbQaSession('u1', session.id, workspace);
    expect(beforeDelete?.title).not.toBe('Escalated');
    expect(beforeDelete?.messages).toEqual([]);
    expect(await deleteKbQaSession('u1', session.id, personal)).toBe(false);
    const unchanged = getKbQaSession('u1', session.id, workspace);
    expect(unchanged?.id).toBe(session.id);
    expect(unchanged?.title).not.toBe('Escalated');
    expect(unchanged?.messages).toEqual([]);
    expect((await renameKbQaSession('u1', session.id, 'Allowed', workspace))?.title).toBe('Allowed');
  });

  it('rejects unsafe identities and directories', async () => {
    expect(() => getKbQaSession('u1', '../escape')).toThrow('invalid session id');
    expect(() => listKbQaSessions('u1', { kind: 'personal', spaceId: null, dir: '../escape' })).toThrow('invalid directory');
    await expect(createKbQaSession('u1', { scope: { kind: 'workspace', spaceId: null } })).rejects.toThrow('workspace scope requires space id');
  });

  it('renames, appends, clears and deletes atomically-written transcripts', async () => {
    const session = await createKbQaSession('u1', { scope: personal });
    await renameKbQaSession('u1', session.id, 'Renamed', personal);
    const first = await appendKbQaExchange('u1', session.id, {
      question: 'question', answer: 'verified',
      questionAttachments: [{ name: 'a.pdf', size: 12 }, { name: 'b.md' }, { name: 'c.md' }, { name: 'd.md' }, { name: 'e.md' }, { name: 'f.md' }],
      citations: [{ source: 'kb', path: 'notes/a.md' }],
    }, personal);
    expect(first?.title).toBe('Renamed');
    expect(first?.messages).toHaveLength(2);
    expect(first?.messages[0].attachments).toHaveLength(5);
    expect(fs.readdirSync(path.join(root, 'u1', 'cloud', 'kb_qa_sessions')).every(name => !name.includes('.tmp'))).toBe(true);
    const cleared = await clearKbQaSessionMessages('u1', session.id, personal);
    expect(cleared?.messages).toEqual([]);
    expect(await deleteKbQaSession('u1', session.id, personal)).toBe(true);
    expect(getKbQaSession('u1', session.id, personal)).toBeNull();
    expect(await deleteKbQaSession('u1', session.id, personal)).toBe(false);
  });

  it('ignores malformed records instead of poisoning the history list', () => {
    const dir = path.join(root, 'u1', 'cloud', 'kb_qa_sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'broken.json'), '{');
    expect(listKbQaSessions('u1', personal)).toEqual([]);
  });
});
