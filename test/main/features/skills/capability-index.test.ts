import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const UID = 'user-cap-index';
let root: string;
let previous: string | undefined;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-cap-index-'));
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

describe('listSkillCapabilityIndexForUser', () => {
  it('covers custom, system and agent-private skills with source labels, name+description only', async () => {
    const p = await import('../../../../src/main/paths');
    const { writeJson } = await import('../../../../src/main/storage');
    writeSkill(path.join(p.userSkillsDir(UID), 'my-custom'), 'my-custom');
    await writeJson(path.join(p.userSkillsDir(UID), 'my-custom', '_meta.json'), { cognition_owned: true, cognition_source: 'manual' });
    writeSkill(path.join(p.userSystemSkillsDir(UID), 'sys-proto'), 'sys-proto');
    writeSkill(path.join(p.agentEvolvedSkillsDir(UID, 'agent-x'), 'agent-helper'), 'agent-helper');

    const { listSkillCapabilityIndexForUser } = await import('../../../../src/main/features/skills');
    const index = await listSkillCapabilityIndexForUser(UID);
    const byId = new Map(index.map((entry) => [entry.id, entry]));
    expect(byId.get('my-custom')).toMatchObject({ source: 'custom', cognitionOwned: true });
    expect(byId.get('sys-proto')).toMatchObject({ source: 'system' });
    expect(byId.get('agent-helper')).toMatchObject({ source: 'agent' });
    for (const entry of index) {
      expect(entry).not.toHaveProperty('bodyText');
      expect(typeof entry.name).toBe('string');
      expect(typeof entry.description_zh).toBe('string');
    }
  });
});