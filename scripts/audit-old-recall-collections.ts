/**
 * 只读审计旧 recall 集合，为归档/恢复留基线。
 *
 *   tsx scripts/audit-old-recall-collections.ts --root <data-root> --uid <uid> [--report <json>] [--write-manifest]
 *
 * 不移动、不删除任何旧数据；--write-manifest 只写 local/migrations 下的清单。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

interface Args {
  root?: string;
  uid?: string;
  report?: string;
  writeManifest: boolean;
}

const COLLECTIONS = [
  'records/candidates',
  'records/views',
  'records/stock-organization',
  'backups',
];

function parseArgs(argv: string[]): Args {
  const args: Args = { writeManifest: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = (): string => { index += 1; return argv[index] ?? ''; };
    if (arg === '--root') args.root = next();
    else if (arg === '--uid') args.uid = next();
    else if (arg === '--report') args.report = next();
    else if (arg === '--write-manifest') args.writeManifest = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: audit-old-recall-collections --root <data-root> --uid <uid> [--report <json>] [--write-manifest]');
      process.exit(0);
    } else throw new Error(`unknown argument: ${arg}`);
  }
  if (!args.root) throw new Error('missing --root');
  if (!args.uid) throw new Error('missing --uid');
  return args;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file, out);
    else if (entry.isFile()) out.push(file);
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const root = path.resolve(args.root as string);
  const uid = args.uid as string;
  if (!fs.existsSync(root)) throw new Error(`root not found: ${root}`);
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const { safeId } = await import('../src/main/storage');
  if (!safeId(uid)) throw new Error('invalid uid');

  const at = new Date().toISOString();
  const recallRoot = path.join(root, uid, 'cloud', 'recall');
  const collections: Record<string, unknown> = {};
  let totalFiles = 0;
  let totalBytes = 0;
  for (const relative of COLLECTIONS) {
    const dir = path.join(recallRoot, relative);
    const files = fs.existsSync(dir) ? walk(dir).sort() : [];
    const hashes: Record<string, string> = {};
    let bytes = 0;
    for (const file of files) {
      const stat = fs.statSync(file);
      bytes += stat.size;
      hashes[path.relative(dir, file).split(path.sep).join('/')] = createHash('sha256')
        .update(fs.readFileSync(file)).digest('hex');
    }
    totalFiles += files.length;
    totalBytes += bytes;
    collections[relative] = { path: path.join('cloud', 'recall', relative), files: files.length, bytes, hashes };
  }

  const output = { at, uid, collections, total: { files: totalFiles, bytes: totalBytes } };
  const text = JSON.stringify(output, null, 2);
  const report = args.report
    ? path.resolve(args.report)
    : args.writeManifest
      ? path.join(root, uid, 'local', 'migrations', `old-recall-collections-${at.replace(/[:.]/g, '-')}.json`)
      : undefined;
  if (report) {
    fs.mkdirSync(path.dirname(report), { recursive: true });
    fs.writeFileSync(report, text + '\n', 'utf8');
    console.log(JSON.stringify({ ...output, report }, null, 2));
  } else {
    console.log(text);
  }
}

main().catch((error) => {
  console.error(String((error as Error)?.stack || error));
  process.exit(1);
});
