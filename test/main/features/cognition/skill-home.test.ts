import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpDir: string;
let previous: string | undefined;
const uid = 'skill-home-user';

beforeEach(() => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-skill-home-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function seedSkill(skillId: string, description: string): string {
  const dir = path.join(tmpDir, uid, 'cloud', 'skills', skillId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: "${skillId}"\ndescription: "${description}"\n---\n\n# ${skillId}\n`);
  return dir;
}

describe('skill-home — 本体侧指针带「何时用一句」', () => {
  it('creates a reference with the frontmatter description and keeps it idempotent', async () => {
    seedSkill('alpha-skill', '在材料齐全时整理出可追溯的清单');
    const home = await import('../../../../src/main/features/cognition/skill-home');

    const first = await home.upsertSkillReference(uid, { skillId: 'alpha-skill' });
    const second = await home.upsertSkillReference(uid, { skillId: 'alpha-skill' });

    expect(first).toBe('created');
    expect(second).toBe('unchanged');
    const refs = home.readSkillReferences(uid);
    expect(refs).toHaveLength(1);
    expect(refs[0].record).toMatchObject({
      kind: 'reference',
      description: '在材料齐全时整理出可追溯的清单',
      versionPolicy: 'current',
      targetRecordId: 'alpha-skill',
    });
  });

  it('updates the description when the skill package changes', async () => {
    seedSkill('alpha-skill', '旧的一句话');
    const home = await import('../../../../src/main/features/cognition/skill-home');
    await home.upsertSkillReference(uid, { skillId: 'alpha-skill' });

    seedSkill('alpha-skill', '新的一句话');
    const outcome = await home.upsertSkillReference(uid, { skillId: 'alpha-skill' });

    expect(outcome).toBe('updated');
    expect(home.readSkillReferences(uid)[0].record).toMatchObject({ description: '新的一句话' });
  });

  it('reconciles all custom skills as cognition on boot', async () => {
    const alphaDir = seedSkill('alpha-skill', '甲');
    seedSkill('beta-skill', '乙');
    fs.writeFileSync(path.join(alphaDir, '_meta.json'), JSON.stringify({
      cognition_owned: true,
      cognition_source: 'manual',
    }));
    const home = await import('../../../../src/main/features/cognition/skill-home');

    const changed = await home.reconcileSkillReferencesForUser(uid);
    const again = await home.reconcileSkillReferencesForUser(uid);

    expect(changed).toBeGreaterThan(0);
    expect(again).toBe(0);
    expect(home.readSkillReferences(uid).map((entry) => entry.skillId).sort()).toEqual(['alpha-skill', 'beta-skill']);
    const betaMeta = JSON.parse(fs.readFileSync(path.join(tmpDir, uid, 'cloud', 'skills', 'beta-skill', '_meta.json'), 'utf8'));
    expect(betaMeta.cognition_owned).toBe(true);
  });

  it('boot migration derives legacy/formed ownership and keeps utility skills cognition', async () => {
    seedSkill('legacy-template', '迁移模板');
    seedSkill('rmb-utility', '工具');
    const home = await import('../../../../src/main/features/cognition/skill-home');
    await home.upsertSkillReference(uid, { skillId: 'legacy-template', assetId: 'aa-legacy-template', assetVersion: 8 });
    await home.upsertSkillReference(uid, { skillId: 'rmb-utility' });

    await home.reconcileSkillReferencesForUser(uid);

    const legacyMeta = JSON.parse(fs.readFileSync(path.join(tmpDir, uid, 'cloud', 'skills', 'legacy-template', '_meta.json'), 'utf8'));
    const utilityMeta = JSON.parse(fs.readFileSync(path.join(tmpDir, uid, 'cloud', 'skills', 'rmb-utility', '_meta.json'), 'utf8'));
    expect(legacyMeta).toMatchObject({ cognition_owned: true, cognition_source: 'migrated' });
    expect(utilityMeta).toMatchObject({ cognition_owned: true, cognition_source: 'manual' });
    expect(home.readSkillReferences(uid).map((entry) => entry.skillId).sort()).toEqual(['legacy-template', 'rmb-utility']);
    const store = JSON.parse(fs.readFileSync(path.join(tmpDir, uid, 'cloud', 'cognition', 'cognition-store.json'), 'utf8'));
    expect(store.ontology.records['ref-skill-rmb-utility'].status).toBe('active');
  });

  it('mark/unmark only change marker and pointer, never delete the package', async () => {
    const dir = seedSkill('alpha-skill', '甲');
    const home = await import('../../../../src/main/features/cognition/skill-home');

    expect(await home.markSkillCognitionForUser(uid, 'alpha-skill', 'manual')).toBe(true);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, '_meta.json'), 'utf8'));
    expect(meta).toMatchObject({ cognition_owned: true, cognition_source: 'manual' });
    expect(home.readSkillReferences(uid).map((entry) => entry.skillId)).toEqual(['alpha-skill']);

    expect(await home.unmarkSkillCognitionForUser(uid, 'alpha-skill')).toBe(true);
    const metaAfter = JSON.parse(fs.readFileSync(path.join(dir, '_meta.json'), 'utf8'));
    expect(metaAfter.cognition_owned).toBe(false);
    expect(home.readSkillReferences(uid)).toEqual([]);
    const store = JSON.parse(fs.readFileSync(path.join(tmpDir, uid, 'cloud', 'cognition', 'cognition-store.json'), 'utf8'));
    expect(store.ontology.records['ref-skill-alpha-skill'].status).toBe('archived');
    expect(fs.existsSync(path.join(dir, 'SKILL.md'))).toBe(true);
  });

  it('disabling a cognition skill pauses its pointer', async () => {
    seedSkill('alpha-skill', '甲');
    const home = await import('../../../../src/main/features/cognition/skill-home');
    await home.markSkillCognitionForUser(uid, 'alpha-skill', 'manual');

    expect(await home.syncSkillReferenceStatusForUser(uid, 'alpha-skill', false)).toBe(true);

    const store = JSON.parse(fs.readFileSync(path.join(tmpDir, uid, 'cloud', 'cognition', 'cognition-store.json'), 'utf8'));
    expect(store.ontology.records['ref-skill-alpha-skill'].status).toBe('paused');
    expect(home.readSkillReferences(uid)).toEqual([]);
  });

  it('boot reconcile keeps the migrated asset pointer and pinned version', async () => {
    seedSkill('alpha-skill', '在材料齐全时整理出可追溯的清单');
    const home = await import('../../../../src/main/features/cognition/skill-home');
    await home.upsertSkillReference(uid, { skillId: 'alpha-skill', assetId: 'aa-legacy-template', assetVersion: 8 });

    const outcome = await home.upsertSkillReference(uid, { skillId: 'alpha-skill' });

    expect(outcome).toBe('unchanged');
    expect(home.readSkillReferences(uid)[0].record).toMatchObject({
      versionPolicy: 'pinned',
      targetVersion: 8,
      source: { refs: [{ kind: 'asset', id: 'aa-legacy-template' }] },
    });
  });
});