import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const uid = 'skill-reconcile-owner';
let root: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-skill-reconcile-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const users = await import('../../../../src/main/features/users');
  users.activateUser(uid);
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('reconcileCognitionSkillVersions', () => {
  it('captures a bash-style unversioned edit as a new manual_edit version', async () => {
    const dir = path.join(root, uid, 'cloud', 'skills', 'reconcile-skill');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: "reconcile-skill"\ndescription: "x"\n---\n\n旧正文\n');
    const skills = await import('../../../../src/main/features/skills');
    skills.setSkillCognitionMetaForUser(uid, 'reconcile-skill', { cognitionOwned: true, cognitionSource: 'formed' });
    const { captureSkillTree } = await import('../../../../src/main/features/skills/snapshot-service');
    const { appendFullSkillVersion, readCurrentSkillVersionForUser } = await import('../../../../src/main/features/skills/version-store');
    const first = await captureSkillTree(dir);
    await appendFullSkillVersion(uid, 'reconcile-skill', {
      operation: 'install', files: first.files, source: { kind: 'manual_edit' },
      security: { outcome: 'pass', findingCount: 0 },
    });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: "reconcile-skill"\ndescription: "x"\n---\n\n新正文\n');
    const { reconcileCognitionSkillVersions } = await import('../../../../src/main/features/cognition/skill-version-reconcile');
    const captured = await reconcileCognitionSkillVersions(uid);
    expect(captured).toEqual([{ skillId: 'reconcile-skill', version: '2' }]);
    const live = await captureSkillTree(dir);
    const current = await readCurrentSkillVersionForUser(uid, 'reconcile-skill');
    expect(current.version).toBe('2');
    expect(current.manifestHash).toBe(live.manifestHash);
  });
});
