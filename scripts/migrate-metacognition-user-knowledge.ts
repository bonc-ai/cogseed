/**
 * 清理元认知文件里已由本体承载的重复用户知识（只操作显式 root）。
 *
 *   tsx scripts/migrate-metacognition-user-knowledge.ts --root <data-root> --uid <uid> --dry-run
 *   tsx scripts/migrate-metacognition-user-knowledge.ts --root <data-root> --uid <uid> --apply
 *   tsx scripts/migrate-metacognition-user-knowledge.ts --root <data-root> --uid <uid> --verify
 *
 * 只删 PPT 偏好、bottom-up 偏好、开发者角色/两套存储表述三条有本体对应物的
 * 重复项；其余自我模型和学习策略保留。apply 前先备份原文件。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

interface Args {
  root?: string;
  uid?: string;
  dryRun: boolean;
  apply: boolean;
  verify: boolean;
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
    else if (arg === '--allow-real') args.allowReal = true;
    else if (arg === '--report') args.report = next();
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: migrate-metacognition-user-knowledge --root <data-root> --uid <uid> (--dry-run|--apply|--verify) [--allow-real] [--report <json>]');
      process.exit(0);
    } else throw new Error(`unknown argument: ${arg}`);
  }
  if (!args.root) throw new Error('missing --root');
  if (!args.uid) throw new Error('missing --uid');
  if ([args.dryRun, args.apply, args.verify].filter(Boolean).length !== 1) {
    throw new Error('choose exactly one of --dry-run / --apply / --verify');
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
  if (args.apply && !args.allowReal && looksLikeRealRoot(root)) {
    throw new Error('refusing to write the real runtime root without --allow-real');
  }
  process.env.COGSEED_WORKSPACE_ROOT = root;

  const migration = await import('../src/main/features/cognition/metacognition-user-knowledge-migration');
  const uid = args.uid as string;

  let output: unknown;
  let exitCode = 0;
  if (args.apply) {
    output = await migration.migrateMetacognitionUserKnowledge(uid, { dryRun: false });
    if ((output as { errors: string[] }).errors.length) exitCode = 1;
  } else if (args.dryRun) {
    output = await migration.migrateMetacognitionUserKnowledge(uid, { dryRun: true });
    if ((output as { errors: string[] }).errors.length) exitCode = 1;
  } else {
    output = migration.verifyMetacognitionUserKnowledgeMigration(uid);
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
