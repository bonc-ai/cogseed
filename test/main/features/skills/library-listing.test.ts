import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const UID = 'user-library-list';
let root: string;
let previous: string | undefined;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-library-list-'));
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

function writeSkill(dir: string, name: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: desc\n---\n\n# body\n`, 'utf8');
}

describe('listSkillsForLibrary（技能库面板专用）', () => {
  it('补上系统自带技能（只读），自建技能照常', async () => {
    const p = await import('../../../../src/main/paths');
    writeSkill(path.join(p.userSkillsDir(UID), 'my-custom'), 'my-custom');
    writeSkill(path.join(p.userSystemSkillsDir(UID), 'sys-proto'), 'sys-proto');

    const { listSkillsForLibrary } = await import('../../../../src/main/features/skills');
    const list = await listSkillsForLibrary(UID);
    const byId = new Map(list.map((s) => [s.id, s]));
    expect(byId.get('my-custom')).toMatchObject({ source: 'custom' });
    expect(byId.get('sys-proto')).toMatchObject({ source: 'system', readOnly: true, enabled: true });
  });

  it('系统技能不进共享列表（listSkillsForUser），避免波及智能体 / 安全 / 搜索等消费方', async () => {
    const p = await import('../../../../src/main/paths');
    writeSkill(path.join(p.userSystemSkillsDir(UID), 'sys-proto'), 'sys-proto');

    const { listSkillsForUser, listSkillsForLibrary } = await import('../../../../src/main/features/skills');
    const shared = await listSkillsForUser(UID);
    expect(shared.some((s) => s.id === 'sys-proto')).toBe(false);
    const library = await listSkillsForLibrary(UID);
    expect(library.some((s) => s.id === 'sys-proto')).toBe(true);
  });

  it('同名以用户技能为准，系统技能让位', async () => {
    const p = await import('../../../../src/main/paths');
    writeSkill(path.join(p.userSkillsDir(UID), 'dup'), 'dup');
    writeSkill(path.join(p.userSystemSkillsDir(UID), 'dup'), 'dup');

    const { listSkillsForLibrary } = await import('../../../../src/main/features/skills');
    const list = await listSkillsForLibrary(UID);
    const dup = list.filter((s) => s.id === 'dup');
    expect(dup).toHaveLength(1);
    expect(dup[0].source).toBe('custom');
  });
});