import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const fixture = vi.hoisted(() => ({
  installed: true,
  enabled: true,
  role: 'student',
  personId: 'student-1',
  generation: 1,
  run: vi.fn(),
  root: '',
  create: vi.fn(),
  shelf: vi.fn(),
  revoke: vi.fn(),
  recycle: vi.fn(),
}));

const agentFile = (owner: string, id: string) => join(fixture.root, owner, `${id}.json`);
vi.mock('../../../src/main/paths', () => ({
  userLocalConfigDir: (owner: string) => join(fixture.root, owner),
  agentDefinitionFile: (owner: string, id: string) => agentFile(owner, id),
  userPackageDir: (owner: string, name: string) => join(fixture.root, owner, 'packages', name),
  userEduWriteApprovalsDir: (owner: string) => join(fixture.root, owner, 'approvals'),
}));
vi.mock('../../../src/main/features/agents', () => ({
  createPersonalAssistantForUser: fixture.create,
  getAgentForUser: async (owner: string, id: string) => fs.existsSync(agentFile(owner, id))
    ? JSON.parse(fs.readFileSync(agentFile(owner, id), 'utf8')) : null,
  deleteCustomAgentForUser: async (owner: string, id: string) => { fs.unlinkSync(agentFile(owner, id)); return true; },
}));
vi.mock('../../../src/main/features/personal_bot', () => ({ addPersonalBotToShelf: fixture.shelf }));
vi.mock('../../../src/main/features/recycle_bin', () => ({ createAppRecycleBatchForAgent: fixture.recycle }));
vi.mock('../../../src/main/features/plugin_oauth_store', () => ({
  readPluginOAuth: () => ({ record: fixture.role ? { tokens: {} } : {} }),
}));

vi.mock('../../../src/main/model/core-agent/session-store', () => ({
  captureSessionAccountGuard: () => {
    const generation = fixture.generation;
    return () => { if (generation !== fixture.generation) throw new Error('account changed'); };
  },
}));
vi.mock('../../../src/main/features/packages', () => ({
  readPackagesRegistry: () => ({
    packages: fixture.installed ? [{ name: 'eduseed-course-client', enabled: fixture.enabled }] : [],
  }),
}));
vi.mock('../../../src/main/features/plugin_ui', () => ({
  readPluginRuntimeConfig: () => ({ course_id: 'synthetic-course' }),
  invokePluginRuntime: fixture.run,
}));
vi.mock('../../../src/main/features/plugin_oauth_flow', () => ({
  disconnectPluginAuthorization: fixture.revoke,
  getPluginAuthStatus: () => ({
    state: fixture.role ? 'C' : 'A', method: fixture.role ? 'oauth' : 'none', authorized: Boolean(fixture.role),
    role: fixture.role, personId: fixture.personId, serverUrl: 'https://edu.example.test/edu', hubSignedIn: true,
  }),
}));

import { readEduSeedBot, runEduSeedBot, prepareEduSeedWrite, confirmEduSeedWrite } from '../../../src/main/features/eduseed_bot';
import { createEduSeedBot, deleteManagedEduSeedBot, disconnectEduSeedBot } from '../../../src/main/features/eduseed_bot_lifecycle';

const uid = 'test-eduseed-account';
const submission = {
  action: 'submit-project', challengeId: 'challenge-1', githubRepoUrl: 'https://github.com/student/fixture',
  projectTitle: 'A verification project', aarText: 'Verified fixture files.', selfEvaluationText: 'Complete.',
} as const;

beforeEach(() => {
  fixture.root = fs.mkdtempSync(join(tmpdir(), 'eduseed-lifecycle-'));
  // 0.7.11 写门：已安装包的 manifest.command_policy 是宿主造批准文件的依据。
  const pkgDir = join(fixture.root, uid, 'packages', 'eduseed-course-client');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(join(pkgDir, 'manifest.json'), JSON.stringify({
    manifest_version: '1.0', version: '0.7.11',
    command_policy: {
      version: 1, confirm: 'required',
      write_commands: [
        { name: 'submit-project', when: 'always', role: 'student' },
        { name: 'publish-challenge', when: 'always', role: 'teacher' },
        { name: 'submit-review', when: 'always', role: 'both' },
      ],
    },
  }));
  fixture.installed = true;
  fixture.enabled = true;
  fixture.role = 'student';
  fixture.personId = 'student-1';
  fixture.generation++;
  fixture.run.mockReset().mockResolvedValue({ ok: true, result: { ok: true, submissionId: 'submission-1' } });
  fixture.create.mockReset().mockImplementation(async (owner, options, id) => {
    const agent = { agent_id: id, name: options.name };
    fs.writeFileSync(agentFile(owner, id), JSON.stringify(agent));
    return agent;
  });
  fixture.shelf.mockReset().mockResolvedValue(undefined);
  fixture.revoke.mockReset().mockImplementation(async () => {
    fixture.role = '';
    return { ok: true, revoked: 0, serverRevoked: false };
  });
  fixture.recycle.mockReset().mockResolvedValue({ id: 'recycle-batch' });
});
afterEach(() => fs.rmSync(fixture.root, { recursive: true, force: true }));

const creation = (name = 'Education BOT') => ({
  name, connectionId: readEduSeedBot(uid).connectionId!, replace: false,
});
const create = async () => (await createEduSeedBot(uid, creation())).bot!.id;

describe('EduSeed BOT command boundary', () => {
  it('requires OAuth authorization for course reads', async () => {
    fixture.role = '';
    expect(readEduSeedBot(uid)).toMatchObject({ state: 'A', role: null });
    await expect(runEduSeedBot(uid, { action: 'list-challenges' }, 'missing')).rejects.toThrow();
    expect(fixture.run).not.toHaveBeenCalled();
  });

  it('rejects course reads when a student is authorized but has not created a BOT', async () => {
    await expect(runEduSeedBot(uid, { action: 'list-challenges' }, 'missing')).rejects.toMatchObject({ code: 'E_EDUSEED_BOT_REQUIRED' });
    expect(fixture.run).not.toHaveBeenCalled();
  });

  it('routes a student challenge read only to the bundled client and strips unrelated output fields', async () => {
    const bot = await create();
    fixture.run.mockResolvedValue({ ok: true, result: {
      ok: true, unrelated: 'remove', challenges: [{ challenge_id: 'challenge-1', title: 'Proof exercise', private_field: 'remove' }],
    } });
    expect(await runEduSeedBot(uid, { action: 'list-challenges' }, bot)).toEqual({
      action: 'list-challenges', challenges: [{ challenge_id: 'challenge-1', title: 'Proof exercise' }],
    });
    expect(fixture.run).toHaveBeenCalledWith(uid, 'eduseed-course-client', 'runtime', {
      skill: 'eduseed-student-submit', command: 'list-challenges', args: {},
    }, expect.anything());
    await expect(runEduSeedBot(uid, { action: 'list-challenges', name: 'other-package' }, bot)).rejects.toThrow();
  });

  it('binds the student write to the exact preview and consumes confirmation once', async () => {
    const bot = await create();
    const prepared = prepareEduSeedWrite(uid, submission, bot);
    expect(prepared).toMatchObject({ action: 'submit-project', input: { challengeId: 'challenge-1', isPublic: false } });
    expect(fixture.run).not.toHaveBeenCalled();
    await expect(confirmEduSeedWrite('different-user', prepared.token, bot)).rejects.toThrow();
    expect(await confirmEduSeedWrite(uid, prepared.token, bot)).toEqual({ action: 'submit-project', submissionId: 'submission-1' });
    await expect(confirmEduSeedWrite(uid, prepared.token, bot)).rejects.toThrow();
    expect(fixture.run).toHaveBeenCalledTimes(1);
  });

  it('rejects teacher-only actions for a student and invalidates pending writes on role or account changes', async () => {
    const bot = await create();
    await expect(runEduSeedBot(uid, { action: 'get-dashboard' }, bot)).rejects.toThrow();
    const first = prepareEduSeedWrite(uid, submission, bot);
    fixture.role = 'teacher';
    await expect(confirmEduSeedWrite(uid, first.token, bot)).rejects.toThrow();
    fixture.role = 'student';
    const second = prepareEduSeedWrite(uid, submission, bot);
    fixture.generation++;
    await expect(confirmEduSeedWrite(uid, second.token, bot)).rejects.toThrow();
    expect(fixture.run).not.toHaveBeenCalled();
  });

  it('resumes a partial create and serializes repeated clicks against one BOT id', async () => {
    fixture.shelf.mockRejectedValueOnce(new Error('temporary shelf write failure'));
    await expect(create()).rejects.toThrow('temporary shelf write failure');
    const [first, second] = await Promise.all([create(), create()]);
    expect(first).toBe(second);
    expect(fixture.create).toHaveBeenCalledTimes(1);
  });

  it('disconnects without deleting and invalidates receipts even after the same person reconnects', async () => {
    const bot = await create();
    const preview = prepareEduSeedWrite(uid, submission, bot);
    expect(await disconnectEduSeedBot(uid)).toMatchObject({ serverRevoked: false });
    expect(readEduSeedBot(uid).bot).toMatchObject({ id: bot, state: 'unbound' });
    expect(fs.existsSync(agentFile(uid, bot))).toBe(true);
    fixture.role = 'student';
    expect(readEduSeedBot(uid).bot).toMatchObject({ id: bot, state: 'ready' });
    await expect(confirmEduSeedWrite(uid, preview.token, bot)).rejects.toMatchObject({ code: 'E_EDUSEED_AUTH_CHANGED' });
    expect(fixture.run).not.toHaveBeenCalled();
  });

  it('protects unrelated assistants and recycles the education BOT after local disconnection', async () => {
    const bot = await create();
    expect(await deleteManagedEduSeedBot(uid, 'other-assistant')).toBeUndefined();
    await expect(deleteManagedEduSeedBot(uid, bot)).rejects.toMatchObject({ code: 'E_EDUSEED_DELETE_CONFIRM_REQUIRED' });
    expect(fixture.revoke).not.toHaveBeenCalled();
    const saved = fs.readFileSync(agentFile(uid, bot), 'utf8');
    const removed = await deleteManagedEduSeedBot(uid, bot, true);
    expect(removed).toMatchObject({ deleted: true, status: { bot: { id: bot, state: 'recycled' }, serverRevoked: false } });
    expect(fixture.revoke.mock.invocationCallOrder[0]).toBeLessThan(fixture.recycle.mock.invocationCallOrder[0]);
    fs.writeFileSync(agentFile(uid, bot), saved);
    expect(readEduSeedBot(uid).bot).toMatchObject({ id: bot, state: 'unbound' });
    fixture.role = 'student';
    expect(await create()).toBe(bot);
    expect(fixture.create).toHaveBeenCalledTimes(1);
  });

  it('requires explicit confirmation to switch course identity and keeps the previous BOT', async () => {
    const previous = await create();
    fixture.personId = 'student-2';
    expect(readEduSeedBot(uid).bot).toMatchObject({ id: previous, state: 'identity_changed' });
    await expect(create()).rejects.toMatchObject({ code: 'E_EDUSEED_IDENTITY_CHANGED' });
    const next = await createEduSeedBot(uid, { ...creation('New course BOT'), replace: true });
    expect(next.bot?.id).not.toBe(previous);
    expect(fs.existsSync(agentFile(uid, previous))).toBe(true);
    await expect(runEduSeedBot(uid, { action: 'list-challenges' }, previous)).rejects.toMatchObject({ code: 'E_EDUSEED_BOT_REQUIRED' });
    expect(fixture.revoke).not.toHaveBeenCalled();
  });
});

describe('EduSeed BOT admin identity', () => {
  it('accepts admins for read-only actions and denies teacher/student-only actions (aligned with desktop runtime)', async () => {
    fixture.role = 'admin';
    const status = readEduSeedBot(uid);
    expect(status.role).toBe('admin');
    const bot = await create();
    fixture.run.mockResolvedValue({ ok: true, result: { ok: true, challenges: [] } });
    expect(await runEduSeedBot(uid, { action: 'list-challenges' }, bot)).toMatchObject({ action: 'list-challenges' });
    await expect(runEduSeedBot(uid, { action: 'get-dashboard' }, bot)).rejects.toMatchObject({ code: 'E_EDUSEED_ROLE_DENIED' });
    expect(() => prepareEduSeedWrite(uid, submission, bot)).toThrow(expect.objectContaining({ code: 'E_EDUSEED_ROLE_DENIED' }));
  });
});
