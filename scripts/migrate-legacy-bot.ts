import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import log from 'electron-log/main';
import type { AccountMigrationScope } from '../src/main/features/cogseed_backend/account-migration-types';

const usage = 'npm run migrate:legacy-bot -- --source <old-data-copy> --target <empty-directory> --uid <account-id> [--apply] [--increment] [--rollback <empty-directory>] [--rebuild-kb]';
const journalDir = '.cogseed-migration';
const lockName = '.cogseed-legacy-bot.lock';
const targetError = 'The target must be empty or contain only this migration.';

function contains(root: string, other: string): boolean {
  const relative = path.relative(root, other);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

async function directory(input: string): Promise<string> {
  const resolved = path.resolve(input);
  if (!(await lstat(resolved)).isDirectory()) throw new Error(`Expected a directory: ${resolved}`);
  return realpath(resolved);
}

function rebuildKbIndexes(targetRoot: string, uid: string): unknown {
  const result = spawnSync(process.execPath, [
    'node_modules/tsx/dist/cli.mjs', 'scripts/rebuild-migrated-kb-indexes.ts',
    '--root', targetRoot, '--uid', uid,
  ], {
    encoding: 'utf8', timeout: 120_000,
    env: { ...process.env, COGSEED_WORKSPACE_ROOT: targetRoot },
  });
  if (result.status !== 0) {
    throw new Error(`KB index rebuild failed: ${(result.stderr || result.stdout || '').trim() || `exit ${result.status}`}`);
  }
  return JSON.parse(result.stdout);
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      source: { type: 'string' },
      target: { type: 'string' },
      uid: { type: 'string' },
      apply: { type: 'boolean' },
      increment: { type: 'boolean' },
      rollback: { type: 'string' },
      'rebuild-kb': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(usage + '\n');
    return 0;
  }
  const { source, target, uid, apply, increment, rollback } = values;
  const rebuildKb = values['rebuild-kb'] === true;
  if (!source || !target || !uid) throw new Error(usage);
  if (/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(uid) || [journalDir, lockName, 'users.json'].includes(uid.toLowerCase())) {
    throw new Error('Expected the existing account ID as one directory name.');
  }

  const [sourceRoot, targetRoot] = await Promise.all([directory(source), directory(target)]);
  if (contains(sourceRoot, targetRoot) || contains(targetRoot, sourceRoot)) {
    throw new Error('Source and target must be separate directories.');
  }
  const allowedDirectories = new Set([journalDir, uid, lockName]);
  const checkTarget = async () => {
    const dirs = await readdir(targetRoot, { withFileTypes: true });
    if (dirs.some(entry => !entry.isDirectory() || !allowedDirectories.has(entry.name))) throw new Error(targetError);
    return new Set(dirs.map(entry => entry.name));
  };
  await checkTarget();
  const lock = path.join(targetRoot, lockName);
  try {
    await mkdir(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new Error('This destination is locked by a migration. If the previous run stopped unexpectedly, check that it has exited before removing the empty lock directory.');
  }
  let scratch: string | undefined;
  try {
    const dirs = await checkTarget();
    if (apply && !dirs.has(journalDir)) throw new Error('Run the preview first with the same source, target and account ID.');
    const sourceGeneration = 'legacy-bot-file-batch-v1';
    const fingerprint = createHash('sha256').update(JSON.stringify([sourceGeneration, sourceRoot, uid])).digest('hex');
    const scope: AccountMigrationScope = {
      userId: uid, migrationId: `legacy-bot-${fingerprint}`, sourceGeneration,
      targetSchemaVersion: 1, sourceRoot, targetRoot,
    };
    // Importing application paths creates its normal workspace skeleton.
    // Keep it outside the source and output and reserve stdout for the report.
    scratch = await mkdtemp(path.join(os.tmpdir(), 'cogseed-migration-cli-'));
    process.env.COGSEED_WORKSPACE_ROOT = path.join(scratch, 'data');
    log.transports.console.level = false;
    log.transports.file.level = false;
    const options = { scope, authorizedSourceRoot: sourceRoot, authorizedTargetRoot: targetRoot };
    let stateDb = false;
    try { stateDb = (await lstat(path.join(sourceRoot, uid, 'cloud', 'state.db'))).isFile(); }
    catch { stateDb = false; }
    if (stateDb) {
      if (!apply && !increment && !rollback && dirs.has(uid)) throw new Error(targetError);
      if (apply && !increment && !dirs.has(journalDir)) throw new Error('Run the preview first with the same source, target and account ID.');
      const sqlite = await import('../src/main/features/cogseed_backend/account-migration-sqlite');
      if (rollback) {
        const result = await sqlite.rollbackLegacySqliteMigration({ ...options, rollbackRoot: rollback });
        process.stdout.write(JSON.stringify({ phase: 'rollback', rollback: result }, null, 2) + '\n');
        return 0;
      }
      if (increment) {
        const result = await sqlite.incrementLegacySqliteMigration(options);
        const kb = rebuildKb ? rebuildKbIndexes(targetRoot, uid) : undefined;
        process.stdout.write(JSON.stringify({
          phase: 'increment', mode: 'increment', sqlite: result.receipt,
          changes: result.changes, conflicts: result.conflicts, sourceDeletions: result.sourceDeletions,
          ...(kb ? { kb } : {}),
        }, null, 2) + '\n');
        const unsupportedRows = result.receipt.unsupportedTables.reduce((sum, table) => sum + table.rows, 0);
        return result.conflicts > 0 || result.sourceDeletions > 0 || result.receipt.pendingCount > 0
          || unsupportedRows > 0 || !(result.receipt.incrementComplete === true || result.receipt.journalComplete) ? 2 : 0;
      }
      const result = apply
        ? await sqlite.importLegacySqliteMigration(options)
        : await sqlite.previewLegacySqliteMigration(options);
      const journal = result.journal;
      const kb = apply && rebuildKb ? rebuildKbIndexes(targetRoot, uid) : undefined;
      const counts = { pending: 0, written: 0, skipped: 0, conflict: 0, failed: 0 };
      for (const entry of journal.entries) counts[entry.status]++;
      const problems = journal.entries
        .filter(entry => entry.status === 'conflict' || entry.status === 'failed')
        .map(({ sourceRelPath, status, reason }) => ({ sourceRelPath, status, reason }));
      const unsupportedRows = result.receipt.unsupportedTables.reduce((sum, table) => sum + table.rows, 0);
      process.stdout.write(JSON.stringify({
        phase: journal.phase, batchComplete: journal.complete, counts, problems,
        pendingDomains: journal.pendingDomains, warnings: journal.warnings,
        journalPath: result.journalPath, receiptPath: result.receiptPath,
        evidencePath: result.evidencePath, sqlite: result.receipt,
        ...(kb ? { kb } : {}),
      }, null, 2) + '\n');
      return apply && (!journal.complete || journal.pendingDomains.length > 0
        || result.receipt.pendingCount > 0 || unsupportedRows > 0) ? 2 : 0;
    }
    const {
      accountMigrationJournalPath, readAccountMigrationJournal, previewAccountMigrationFiles,
      importAccountMigrationFiles, retryAccountMigrationFiles, rollbackAccountMigrationFiles,
    } = await import('../src/main/features/cogseed_backend/account-migration-files');
    if (rollback) {
      const result = await rollbackAccountMigrationFiles({ ...options, rollbackRoot: rollback });
      process.stdout.write(JSON.stringify({ phase: 'rollback', rollback: result }, null, 2) + '\n');
      return 0;
    }
    const existing = await readAccountMigrationJournal(scope, sourceRoot, targetRoot);
    if ((!existing && dirs.has(journalDir)) || ((!existing || existing.phase === 'preview') && dirs.has(uid))) {
      throw new Error(targetError);
    }
    if (apply && !existing) throw new Error('Run the preview first with the same source, target and account ID.');
    if (apply && existing?.phase === 'write') await retryAccountMigrationFiles(options);
    const journal = apply
      ? await importAccountMigrationFiles(options)
      : existing ?? await previewAccountMigrationFiles(options);
    const counts = { pending: 0, written: 0, skipped: 0, conflict: 0, failed: 0 };
    for (const entry of journal.entries) counts[entry.status]++;
    const problems = journal.entries
      .filter(entry => entry.status === 'conflict' || entry.status === 'failed')
      .map(({ sourceRelPath, status, reason }) => ({ sourceRelPath, status, reason }));
    process.stdout.write(JSON.stringify({
      phase: journal.phase, batchComplete: journal.complete, counts, problems,
      pendingDomains: journal.pendingDomains, warnings: journal.warnings,
      journalPath: accountMigrationJournalPath(scope),
    }, null, 2) + '\n');
    return apply && (!journal.complete || journal.pendingDomains.length > 0) ? 2 : 0;
  } finally {
    try {
      if (scratch) await rm(scratch, { recursive: true, force: true });
    } finally {
      await rmdir(lock);
    }
  }
}

main().then(code => {
  process.exitCode = code;
}).catch((error: Error & { code?: string }) => {
  process.stderr.write(`${error.code ? `${error.code}: ` : ''}${error.message}\n`);
  process.exitCode = 1;
});
