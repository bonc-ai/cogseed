import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
let root: string;
let previous: string | undefined;
beforeEach(() => {
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'task2c1-read-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});
afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

it('keeps standalone legacy callbacks readable without claiming final-delivery pins', async () => {
  const uid = 'skill-reader';
  const { activateUser } = await import('../../../../src/main/features/users');
  activateUser(uid);
  const { userSkillsDir } = await import('../../../../src/main/paths');
  const { createFileTools } = await import('../../../../src/main/model/core-agent/file-tools');
  const skillRoot = userSkillsDir(uid);
  const file = path.join(skillRoot, 'skill-a', 'SKILL.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const first = '---\nname: alpha\n---\nfirst body 中文';
  const second = '---\nname: beta\n---\nsecond body';
  fs.writeFileSync(file, first);
  const callback = vi.fn(() => { fs.writeFileSync(file, second); });
  const tools = createFileTools({ userId: uid, readOnlyExtraRoots: [skillRoot], onSkillInvoked: callback });
  const read = tools.find(t => t.name === 'read_file')!;
  const ctx = { workingDir: root } as any;
  const result = await read.execute({ path: file, charStart: 2, charEnd: 10 }, ctx);
  expect(result.isError).not.toBe(true);
  expect(callback).toHaveBeenNthCalledWith(1, 'skill-a', 'A.custom', 'read_file', undefined);
  await read.execute({ path: file }, ctx);
  expect(callback).toHaveBeenNthCalledWith(2, 'skill-a', 'A.custom', 'read_file', undefined);
  fs.rmSync(file);
  await read.execute({ path: file }, ctx);
  expect(callback).toHaveBeenCalledTimes(2);
});
