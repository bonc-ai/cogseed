import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const uid = 'skill-edit-owner';
let root: string;
let previousRoot: string | undefined;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-skill-edit-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  const users = await import('../../../../src/main/features/users');
  users.activateUser(uid);
  const i18n = await import('../../../../src/main/i18n');
  i18n.setCurrentUiLang('en');
});

afterEach(async () => {
  try {
    const reports = await import('../../../../src/main/quality/report');
    await reports.drainReportWrites();
  } finally {
    if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
    else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function writeSkill(skillId: string, body: string): string {
  const dir = path.join(root, uid, 'cloud', 'skills', skillId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'),
    `---\nname: "${skillId}"\ndescription: "test skill"\n---\n\n# ${skillId}\n\n${body}\n`);
  return dir;
}

async function markCognitionOwned(skillId: string, owned: boolean): Promise<void> {
  const skills = await import('../../../../src/main/features/skills');
  skills.setSkillCognitionMetaForUser(uid, skillId, { cognitionOwned: owned, cognitionSource: 'formed' });
}

async function loadService() {
  return import('../../../../src/main/features/cognition/skill-edit-service');
}

let nextMessage = 0;
async function host(taskText: string) {
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  const { appendJsonlAtomic } = await import('../../../../src/main/storage');
  const sourceMessageId = 'msg-' + nextMessage++;
  await appendJsonlAtomic(conversationLayout(uid, 'cid').messageFile,
    { id: sourceMessageId, from: 'user', to: ['commander'], text: taskText, ts: new Date().toISOString() });
  return {
    userId: uid, cid: 'cid', turnId: 'turn', sourceMessageId,
    sourceMessageFromUser: true, taskText,
  };
}

describe('editCognitionSkill', () => {
  it('edits a cognition-owned skill on an explicit user instruction', async () => {
    writeSkill('cog-skill', '旧片段');
    await markCognitionOwned('cog-skill', true);
    const { editCognitionSkill } = await loadService();
    const result = await editCognitionSkill(uid, await host('把 cog-skill 的正文里的旧片段改成新片段'), {
      skillId: 'cog-skill', find: '旧片段', replace: '新片段', reason: '用户要求修改',
    });
    expect(result.status).toBe('applied');
    expect(fs.readFileSync(path.join(root, uid, 'cloud', 'skills', 'cog-skill', 'SKILL.md'), 'utf8')).toContain('新片段');
  });

  it('rejects a plain self-built skill that is not cognition-owned', async () => {
    writeSkill('plain-skill', '旧片段');
    await markCognitionOwned('plain-skill', false);
    const { editCognitionSkill } = await loadService();
    const result = await editCognitionSkill(uid, await host('把 plain-skill 的旧片段改成新片段'), {
      skillId: 'plain-skill', find: '旧片段', replace: '新片段', reason: '用户要求修改',
    });
    expect(result.status).toBe('blocked');
    expect(result.reason).toContain('尚未纳入认知');
  });

  it('rejects a skill that is not a custom skill, such as a system skill id', async () => {
    const { editCognitionSkill } = await loadService();
    const result = await editCognitionSkill(uid, await host('把 system-skill 的旧片段改成新片段'), {
      skillId: 'system-skill', find: '旧片段', replace: '新片段', reason: '用户要求修改',
    });
    expect(result.status).toBe('blocked');
    expect(result.reason).toContain('系统自带技能只读');
  });

  it('requires the user to name the skill', async () => {
    writeSkill('cog-skill', '旧片段');
    await markCognitionOwned('cog-skill', true);
    const { editCognitionSkill } = await loadService();
    const result = await editCognitionSkill(uid, await host('帮我把这个技能的正文改一下'), {
      skillId: 'cog-skill', find: '旧片段', replace: '新片段', reason: '用户要求修改',
    });
    expect(result.status).toBe('blocked');
    expect(result.reason).toContain('没有点名');
  });

  it('honours an explicit refusal to edit the skill', async () => {
    writeSkill('cog-skill', '旧片段');
    await markCognitionOwned('cog-skill', true);
    const { editCognitionSkill } = await loadService();
    const result = await editCognitionSkill(uid, await host('不要改 cog-skill 的正文'), {
      skillId: 'cog-skill', find: '旧片段', replace: '新片段', reason: '用户要求修改',
    });
    expect(result.status).toBe('blocked');
  });

  it('previews without writing in propose mode', async () => {
    writeSkill('cog-skill', '旧片段');
    await markCognitionOwned('cog-skill', true);
    const { editCognitionSkill } = await loadService();
    const result = await editCognitionSkill(uid, await host('cog-skill 的旧片段改成新片段，先预览'), {
      skillId: 'cog-skill', find: '旧片段', replace: '新片段', mode: 'propose', reason: '用户要求预览',
    });
    expect(result.status).toBe('preview');
    expect(result.preview).toContain('新片段');
    expect(fs.readFileSync(path.join(root, uid, 'cloud', 'skills', 'cog-skill', 'SKILL.md'), 'utf8')).toContain('旧片段');
  });

  it('rejects a non-unique find fragment', async () => {
    writeSkill('cog-skill', '旧片段\n\n再来一个旧片段');
    await markCognitionOwned('cog-skill', true);
    const { editCognitionSkill } = await loadService();
    const result = await editCognitionSkill(uid, await host('cog-skill 的旧片段改成新片段'), {
      skillId: 'cog-skill', find: '旧片段', replace: '新片段', reason: '用户要求修改',
    });
    expect(result.status).toBe('blocked');
    expect(result.reason).toContain('不唯一');
  });

  it('rejects path escapes and mixing content with a patch', async () => {
    writeSkill('cog-skill', '旧片段');
    await markCognitionOwned('cog-skill', true);
    const { editCognitionSkill } = await loadService();
    const escaped = await editCognitionSkill(uid, await host('cog-skill 的旧片段改成新片段'), {
      skillId: 'cog-skill', file: '../escape.md', find: '旧片段', replace: '新片段', reason: '用户要求修改',
    });
    expect(escaped.status).toBe('blocked');
    const mixed = await editCognitionSkill(uid, await host('cog-skill 的旧片段改成新片段'), {
      skillId: 'cog-skill', find: '旧片段', replace: '新片段', content: '整篇', reason: '用户要求修改',
    });
    expect(mixed.status).toBe('blocked');
    expect(mixed.reason).toContain('二选一');
  });

  it('rejects a version baseline that does not match', async () => {
    writeSkill('cog-skill', '旧片段');
    await markCognitionOwned('cog-skill', true);
    const { editCognitionSkill } = await loadService();
    const result = await editCognitionSkill(uid, await host('cog-skill 的旧片段改成新片段'), {
      skillId: 'cog-skill', expectedVersion: '99', find: '旧片段', replace: '新片段', reason: '用户要求修改',
    });
    expect(result.status).toBe('blocked');
    expect(result.reason).toContain('版本不匹配');
  });

  it('resolves “这个SKILL链路” when exactly one cognition skill has a version', async () => {
    const dir = writeSkill('versioned-skill', '旧片段');
    await markCognitionOwned('versioned-skill', true);
    const { captureSkillTree } = await import('../../../../src/main/features/skills/snapshot-service');
    const { appendFullSkillVersion } = await import('../../../../src/main/features/skills/version-store');
    const snapshot = await captureSkillTree(dir);
    await appendFullSkillVersion(uid, 'versioned-skill', {
      operation: 'install', files: snapshot.files, source: { kind: 'manual_edit' },
      security: { outcome: 'pass', findingCount: 0 },
    });
    const { editCognitionSkill } = await loadService();
    const result = await editCognitionSkill(uid, await host('把这个SKILL链路的旧片段改成新片段'), {
      skillId: 'versioned-skill', find: '旧片段', replace: '新片段', reason: '用户要求修改',
    });
    expect(result.status).toBe('applied');
  });

  it('blocks a deictic target when more than one cognition skill has a version', async () => {
    const first = writeSkill('versioned-a', '旧片段');
    const second = writeSkill('versioned-b', '旧片段');
    await markCognitionOwned('versioned-a', true);
    await markCognitionOwned('versioned-b', true);
    const { captureSkillTree } = await import('../../../../src/main/features/skills/snapshot-service');
    const { appendFullSkillVersion } = await import('../../../../src/main/features/skills/version-store');
    for (const [skillId, dir] of [['versioned-a', first], ['versioned-b', second]] as const) {
      const snapshot = await captureSkillTree(dir);
      await appendFullSkillVersion(uid, skillId, {
        operation: 'install', files: snapshot.files, source: { kind: 'manual_edit' },
        security: { outcome: 'pass', findingCount: 0 },
      });
    }
    const { editCognitionSkill } = await loadService();
    const result = await editCognitionSkill(uid, await host('把这个SKILL链路的旧片段改成新片段'), {
      skillId: 'versioned-a', find: '旧片段', replace: '新片段', reason: '用户要求修改',
    });
    expect(result.status).toBe('blocked');
  });
});
