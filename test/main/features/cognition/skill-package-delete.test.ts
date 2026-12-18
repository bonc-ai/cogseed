import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const UID = 'user-skill-hard-delete';
let root: string;
let previous: string | undefined;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-skill-delete-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('cognition skill hard delete (对话内彻底删除)', () => {
  it('removes the skill package when the user explicitly asks to delete it', async () => {
    const skills = await import('../../../../src/main/features/skills');
    const home = await import('../../../../src/main/features/cognition/skill-home');
    const { editCognitionSkill } = await import('../../../../src/main/features/cognition/skill-edit-service');
    const { userSkillsDir } = await import('../../../../src/main/paths');
    await skills.createCustomSkillForUser(UID, 'del-skill', '待删除技能');
    await home.markSkillCognitionForUser(UID, 'del-skill', 'manual');

    const taskText = '把 del-skill 这个技能彻底删掉，以后别再用';
    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    await (await import('../../../../src/main/storage')).appendJsonlAtomic(conversationLayout(UID, 'cid').messageFile,
      { id: 'delete-request', from: 'user', to: ['commander'], text: taskText, ts: new Date().toISOString() });
    const result = await editCognitionSkill(UID, {
      userId: UID, sourceMessageFromUser: true, cid: 'cid', sourceMessageId: 'delete-request', taskText,
    }, { skillId: 'del-skill', delete: true, reason: '用户明确要求彻底删除技能包' });

    expect(result).toMatchObject({ status: 'applied', skillId: 'del-skill' });
    expect(fs.existsSync(path.join(userSkillsDir(UID), 'del-skill'))).toBe(false);
  });
});
