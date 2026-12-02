/**
 * 旧 recall ability-assets 退役 CLI（只操作显式 root；默认拒绝写真实运行目录）。
 *
 *   tsx scripts/retire-recall-ability-assets.ts --root <data-root> --uid <uid> --dry-run
 *   tsx scripts/retire-recall-ability-assets.ts --root <data-root> --uid <uid> --apply
 *   tsx scripts/retire-recall-ability-assets.ts --root <data-root> --uid <uid> --verify
 *   tsx scripts/retire-recall-ability-assets.ts --root <data-root> --uid <uid> --delete
 *   tsx scripts/retire-recall-ability-assets.ts --root <data-root> --uid <uid> --rollback <backupDir>
 *
 * 真实运行目录 apply/delete 需额外 --allow-real。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

interface Args {
  root?: string;
  uid?: string;
  dryRun: boolean;
  apply: boolean;
  verify: boolean;
  delete: boolean;
  rollback?: string;
  allowReal: boolean;
  report?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { dryRun: false, apply: false, verify: false, delete: false, allowReal: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = (): string => { index += 1; return argv[index] ?? ''; };
    if (arg === '--root') args.root = next();
    else if (arg === '--uid') args.uid = next();
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--apply') args.apply = true;
    else if (arg === '--verify') args.verify = true;
    else if (arg === '--delete') args.delete = true;
    else if (arg === '--rollback') args.rollback = next();
    else if (arg === '--allow-real') args.allowReal = true;
    else if (arg === '--report') args.report = next();
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: retire-recall-ability-assets --root <data-root> --uid <uid> (--dry-run|--apply|--verify|--delete|--rollback <dir>) [--allow-real] [--report <json>]');
      process.exit(0);
    } else throw new Error(`unknown argument: ${arg}`);
  }
  if (!args.root) throw new Error('missing --root');
  if (!args.uid) throw new Error('missing --uid');
  if ([args.dryRun, args.apply, args.verify, args.delete, Boolean(args.rollback)].filter(Boolean).length !== 1) {
    throw new Error('choose exactly one of --dry-run / --apply / --verify / --delete / --rollback');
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
  if ((args.apply || args.delete || args.rollback) && !args.allowReal && looksLikeRealRoot(root)) {
    throw new Error('refusing to write the real runtime root without --allow-real');
  }
  process.env.COGSEED_WORKSPACE_ROOT = root;

  const retirement = await import('../src/main/features/cognition/asset-retirement');
  const uid = args.uid as string;

  let output: unknown;
  let exitCode = 0;
  if (args.rollback) {
    output = await retirement.rollbackRecallAbilityAssetRetirement(uid, path.resolve(args.rollback));
    if (!(output as { ok: boolean }).ok) exitCode = 1;
  } else if (args.apply) {
    output = await retirement.retireRecallAbilityAssets(uid, { dryRun: false });
    if ((output as { errors: string[]; missing: string[] }).errors.length || (output as { missing: string[] }).missing.length) exitCode = 1;
  } else if (args.dryRun) {
    output = await retirement.retireRecallAbilityAssets(uid, { dryRun: true });
    if ((output as { errors: string[] }).errors.length) exitCode = 1;
  } else if (args.delete) {
    output = await retirement.deleteRetiredAbilityAssetFiles(uid);
    if (!(output as { ok: boolean }).ok) exitCode = 1;
  } else {
    output = await retirement.verifyRecallAbilityAssetRetirement(uid);
    if (!(output as { ok: boolean }).ok) exitCode = 1;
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
