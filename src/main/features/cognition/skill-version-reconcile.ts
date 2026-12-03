/**
 * Capture skill files changed outside the governed edit tool (for example by a
 * bash heredoc). The live tree wins; a manual_edit version is appended so the
 * ledger never silently drifts from what the model actually ran.
 */
import { createLogger } from '../../logger';
import { getCustomSkillForUser, listCognitionSkillsForUser } from '../skills';
import { captureSkillTree } from '../skills/snapshot-service';
import { applySkillTreeVersion } from '../skills/version-mutation-service';
import { appendFullSkillVersion, readCurrentSkillVersionForUser } from '../skills/version-store';

const log = createLogger('skills.reconcile');

export async function reconcileCognitionSkillVersions(userId: string): Promise<Array<{ skillId: string; version: string }>> {
  const skills = await listCognitionSkillsForUser(userId);
  const captured: Array<{ skillId: string; version: string }> = [];
  for (const skill of skills) {
    try {
      const current = await readCurrentSkillVersionForUser(userId, skill.id);
      if (!current.version || !current.manifestHash) continue;
      const installed = await getCustomSkillForUser(userId, skill.id);
      if (!installed?.dir) continue;
      const live = await captureSkillTree(installed.dir);
      if (live.manifestHash === current.manifestHash) continue;
      const result = await applySkillTreeVersion({
        userId,
        skillId: skill.id,
        files: live.files,
        operation: 'manual_edit',
        source: { kind: 'manual_edit' },
        ...(current.revisionId ? { expectedCurrentRevisionId: current.revisionId } : {}),
        note: 'Capture unversioned task-time skill edits',
      });
      captured.push({ skillId: skill.id, version: result.record.version });
      log.warn('captured unversioned skill edits', {
        userId, skillId: skill.id, version: result.record.version,
      });
    } catch (error) {
      log.warn('skill version reconciliation degraded', {
        userId, skillId: skill.id, error: (error as Error).message,
      });
    }
  }
  return captured;
}

/** 只给从未进过版本账本的认知技能补一条基线快照；不改技能正文，也不重复补。 */
export async function ensureCognitionSkillVersionBaselines(userId: string): Promise<Array<{ skillId: string; version: string }>> {
  const skills = await listCognitionSkillsForUser(userId);
  const created: Array<{ skillId: string; version: string }> = [];
  for (const skill of skills) {
    try {
      const current = await readCurrentSkillVersionForUser(userId, skill.id);
      if (current.version) continue;
      const installed = await getCustomSkillForUser(userId, skill.id);
      if (!installed?.dir) continue;
      const live = await captureSkillTree(installed.dir);
      const record = await appendFullSkillVersion(userId, skill.id, {
        operation: 'migration',
        files: live.files,
        note: 'Baseline snapshot (previously unversioned)',
        source: { kind: 'migration' },
        security: { outcome: 'unknown', findingCount: 0 },
        expectedCurrentRevisionId: null,
      });
      created.push({ skillId: skill.id, version: record.version });
      log.info('skill version baseline created', { userId, skillId: skill.id, version: record.version });
    } catch (error) {
      log.warn('skill version baseline skipped', { userId, skillId: skill.id, error: (error as Error).message });
    }
  }
  return created;
}
