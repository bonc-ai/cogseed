/**
 * One-shot retirement of EduSeed's legacy manual connection settings.
 *
 * EduSeed now connects only through CogSeed account authorization (OAuth).
 * Older builds stored a manual API key, a user-editable platform URL and an
 * identity override in `<uid>/local/packages/.secrets/eduseed-course-client.json`.
 * Those fields are no longer read anywhere, and the secret must not linger on
 * disk. This migration removes only those legacy fields and any materialized
 * legacy runtime credential; the OAuth grant (`*.oauth.json`), the EduSeed BOT
 * config, chat history and workspace data are left untouched.
 *
 * Idempotent and stamped through runBootMigration: repeated boots are no-ops.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { userPackageSecretsDir } from '../paths';
import { createLogger } from '../logger';

const log = createLogger('migrate');

const EDUSEED_PACKAGE = 'eduseed-course-client';
const LEGACY_FIELDS = ['api_key', 'server_url', 'student_id', 'role', 'cohort', 'course_id'] as const;

export interface EduSeedLegacyConfigMigrationStats {
  /** Number of legacy fields removed from the main runtime config file. */
  removedFields: number;
  /** Number of files rewritten or deleted (0 or 1). */
  filesChanged: number;
  warnings: number;
}

function removeLegacySecretFile(file: string, removeWholeFile: boolean): { removedFields: number; filesChanged: number; warnings: number } {
  if (!fs.existsSync(file)) return { removedFields: 0, filesChanged: 0, warnings: 0 };
  try {
    if (removeWholeFile) {
      fs.rmSync(file, { force: true });
      return { removedFields: 0, filesChanged: 1, warnings: 0 };
    }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      log.warn('eduSeed legacy config migration skipped: config is not an object');
      return { removedFields: 0, filesChanged: 0, warnings: 1 };
    }
    const record = parsed as Record<string, unknown>;
    let removedFields = 0;
    for (const key of LEGACY_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(record, key)) {
        delete record[key];
        removedFields += 1;
      }
    }
    if (removedFields === 0) return { removedFields: 0, filesChanged: 0, warnings: 0 };
    if (Object.keys(record).length === 0) {
      fs.rmSync(file, { force: true });
    } else {
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
      try { fs.chmodSync(file, 0o600); } catch { /* best effort on win32 */ }
    }
    return { removedFields, filesChanged: 1, warnings: 0 };
  } catch (err) {
    log.warn('eduSeed legacy config migration failed', { file: path.basename(file), error: (err as Error)?.message || String(err) });
    return { removedFields: 0, filesChanged: 0, warnings: 1 };
  }
}

export function migrateEduSeedLegacyConfig(uid: string): EduSeedLegacyConfigMigrationStats {
  const stats: EduSeedLegacyConfigMigrationStats = { removedFields: 0, filesChanged: 0, warnings: 0 };
  const dir = userPackageSecretsDir(uid);
  const config = removeLegacySecretFile(path.join(dir, `${EDUSEED_PACKAGE}.json`), false);
  stats.removedFields += config.removedFields;
  stats.filesChanged += config.filesChanged;
  stats.warnings += config.warnings;
  // Materialized runtime credentials for EduSeed were only used by the old
  // manual-key path; OAuth injects the token directly into the child process.
  const runtime = removeLegacySecretFile(path.join(dir, `${EDUSEED_PACKAGE}.runtime.json`), true);
  stats.filesChanged += runtime.filesChanged;
  stats.warnings += runtime.warnings;
  log.info('eduSeed legacy config retired', {
    removed_fields: stats.removedFields,
    files_changed: stats.filesChanged,
    warnings: stats.warnings,
  });
  return stats;
}
