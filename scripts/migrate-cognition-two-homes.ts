/**
 * 两家存储迁移 CLI（只操作显式 root；默认拒绝写真实运行目录）。
 *
 *   tsx scripts/migrate-cognition-two-homes.ts --root <data-root> --uid <uid> --dry-run
 *   tsx scripts/migrate-cognition-two-homes.ts --root <data-root> --uid <uid> --apply
 *   tsx scripts/migrate-cognition-two-homes.ts --root <data-root> --uid <uid> --verify
 *   tsx scripts/migrate-cognition-two-homes.ts --root <data-root> --uid <uid> --rollback <backupDir>
 *
 * 真实运行目录 apply 需额外 --allow-real（早上复核后由用户执行）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

interface Args {
  root?: string;
  uid?: string;
  dryRun: boolean;
  apply: boolean;
  verify: boolean;
  rollback?: string;
  allowReal: boolean;
  report?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { dryRun: false, apply: false, verify: false, allowReal: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = (): string => { index += 1; return argv[index] ?? ''; };
    if (arg === '--root') args.root = next();
    else if (arg === '--uid') args.uid = next();
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--apply') args.apply = true;
    else if (arg === '--verify') args.verify = true;
    else if (arg === '--rollback') args.rollback = next();
    else if (arg === '--allow-real') args.allowReal = true;
    else if (arg === '--report') args.report = next();
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: migrate-cognition-two-homes --root <data-root> --uid <uid> (--dry-run|--apply|--verify|--rollback <dir>) [--allow-real] [--report <json>]');
      process.exit(0);
    } else throw new Error(`unknown argument: ${arg}`);
  }
  if (!args.root) throw new Error('missing --root');
  if (!args.uid) throw new Error('missing --uid');
  if ([args.dryRun, args.apply, args.verify, Boolean(args.rollback)].filter(Boolean).length !== 1) {
    throw new Error('choose exactly one of --dry-run / --apply / --verify / --rollback');
  }
  return args;
}

function looksLikeRealRoot(root: string): boolean {
  return /[\\/]runtime-variants[\\/]/.test(path.resolve(root)) || path.resolve(root) === path.join(process.env.HOME ?? '', '.cogseed', 'data');
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const root = path.resolve(args.root as string);
  if (!fs.existsSync(root)) throw new Error(`root not found: ${root}`);
  if ((args.apply || args.rollback) && !args.allowReal && looksLikeRealRoot(root)) {
    throw new Error('refusing to write the real runtime root without --allow-real');
  }
  process.env.COGSEED_WORKSPACE_ROOT = root;

  const migration = await import('../src/main/features/cognition/two-homes-migration');
  const shadow = await import('../src/main/features/cognition/two-homes-shadow');
  const uid = args.uid as string;

  let output: unknown;
  let exitCode = 0;
  if (args.rollback) {
    output = await migration.rollbackCognitionTwoHomes(uid, path.resolve(args.rollback));
    if (!(output as { ok: boolean }).ok) exitCode = 1;
  } else if (args.apply) {
    // 两库形态且缺 compatibility 的库此前死锁：two-homes 迁移要求 unified，
    // 而主档建立没有任何入口。apply 前先惰性建立统一主档（幂等）。
    const { ensureUnifiedCompatibilityForWrite } = await import('../src/main/features/cognition_migration');
    await ensureUnifiedCompatibilityForWrite(uid);
    output = await migration.migrateCognitionTwoHomes(uid, { dryRun: false });
    if ((output as { errors: string[] }).errors.length) exitCode = 1;
  } else if (args.dryRun) {
    const { cognitionCompatibility } = await import('../src/main/features/cognition_bridge');
    if (!cognitionCompatibility(uid)) {
      output = { errors: ['missing cognition compatibility state; run --apply to bootstrap the unified main file first (dry-run never writes)'] };
      exitCode = 1;
    } else {
      output = await migration.migrateCognitionTwoHomes(uid, { dryRun: true });
      if ((output as { errors: string[] }).errors.length) exitCode = 1;
    }
  } else {
    const baselineFile = shadow.findLatestTwoHomesBaseline(uid);
    if (!baselineFile) throw new Error('no migration baseline found; run --apply first');
    const baseline = shadow.readTwoHomesBaseline(baselineFile);
    if (!baseline) throw new Error(`baseline unreadable: ${baselineFile}`);
    const report = shadow.shadowCompareTwoHomes(uid, baseline);
    output = { ...report, baselineFile };
    if (!report.zeroDiff) exitCode = 1;
  }

  const text = JSON.stringify(output, null, 2);
  if (args.report) {
    fs.mkdirSync(path.dirname(path.resolve(args.report)), { recursive: true });
    fs.writeFileSync(path.resolve(args.report), text + '\n', 'utf8');
  }
  console.log(text);
  process.exit(exitCode);
}

main().catch((error) => {
  console.error(String((error as Error)?.stack || error));
  process.exit(1);
});
