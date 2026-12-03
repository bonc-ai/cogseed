/**
 * 归档旧 recall 集合：移动而不是删除，保留逐文件哈希与恢复路径。
 *
 *   tsx scripts/archive-old-recall-collections.ts --root <data-root> --uid <uid> --dry-run
 *   tsx scripts/archive-old-recall-collections.ts --root <data-root> --uid <uid> --apply --allow-real
 *   tsx scripts/archive-old-recall-collections.ts --root <data-root> --uid <uid> --verify
 *
 * 归档到 cloud/recall/archived-<id>/<collection>/；source 目录会变空。
 * 恢复：按 archive-manifest.json 将文件移回原路径。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

interface Args {
  root?: string;
  uid?: string;
  archiveId: string;
  dryRun: boolean;
  apply: boolean;
  verify: boolean;
  allowReal: boolean;
  report?: string;
}

const COLLECTIONS = ['records/candidates', 'records/views', 'records/stock-organization', 'backups'];

function parseArgs(argv: string[]): Args {
  const args: Args = { archiveId: '20261111', dryRun: false, apply: false, verify: false, allowReal: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = (): string => { index += 1; return argv[index] ?? ''; };
    if (arg === '--root') args.root = next();
    else if (arg === '--uid') args.uid = next();
    else if (arg === '--archive-id') args.archiveId = next();
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--apply') args.apply = true;
    else if (arg === '--verify') args.verify = true;
    else if (arg === '--allow-real') args.allowReal = true;
    else if (arg === '--report') args.report = next();
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: archive-old-recall-collections --root <data-root> --uid <uid> [--archive-id <id>] (--dry-run|--apply|--verify) [--allow-real] [--report <json>]');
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

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file, out);
    else if (entry.isFile()) out.push(file);
    else throw new Error(`unsupported archive entry: ${file}`);
  }
  return out;
}

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

interface ManifestEntry {
  source: string;
  target: string;
  sha256: string;
  bytes: number;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const root = path.resolve(args.root as string);
  const uid = args.uid as string;
  if (!fs.existsSync(root)) throw new Error(`root not found: ${root}`);
  if (args.apply && !args.allowReal && looksLikeRealRoot(root)) {
    throw new Error('refusing to write the real runtime root without --allow-real');
  }
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const { safeId } = await import('../src/main/storage');
  if (!safeId(uid)) throw new Error('invalid uid');
  if (!safeId(args.archiveId)) throw new Error('invalid archive id');

  const recallRoot = path.join(root, uid, 'cloud', 'recall');
  const archiveRoot = path.join(recallRoot, `archived-${args.archiveId}`);
  const manifestPath = path.join(archiveRoot, 'archive-manifest.json');

  if (args.verify) {
    if (!fs.existsSync(manifestPath)) throw new Error('archive manifest missing');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { schemaVersion: number; uid: string; archiveId: string; entries: ManifestEntry[] };
    if (manifest.schemaVersion !== 1 || manifest.uid !== uid || manifest.archiveId !== args.archiveId || !Array.isArray(manifest.entries))
      throw new Error('unsupported archive manifest');
    const seen = new Set<string>();
    for (const entry of manifest.entries) {
      const prefix = `${uid}/cloud/recall/`;
      if (!entry || typeof entry.source !== 'string' || typeof entry.target !== 'string'
        || !entry.source.startsWith(prefix) || !entry.target.startsWith(`${prefix}archived-${args.archiveId}/`)
        || entry.source.split('/').includes('..') || entry.target.split('/').includes('..')
        || !COLLECTIONS.some(collection => entry.source.startsWith(`${prefix}${collection}/`))
        || entry.target !== `${prefix}archived-${args.archiveId}/${entry.source.slice(prefix.length)}`
        || !/^[a-f0-9]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0
        || seen.has(entry.source) || seen.has(entry.target)) throw new Error('malformed archive inventory');
      seen.add(entry.source); seen.add(entry.target);
    }
    if (fs.lstatSync(archiveRoot).isSymbolicLink()) throw new Error('unsupported archive root symlink');
    const archivedFiles = walk(archiveRoot).filter(file => file !== manifestPath).sort();
    const expectedFiles = manifest.entries.map(entry => path.join(root, entry.target)).sort();
    if (JSON.stringify(archivedFiles) !== JSON.stringify(expectedFiles)) throw new Error('archive manifest inventory incomplete');
    const errors: string[] = [];
    for (const entry of manifest.entries) {
      const source = path.join(root, entry.source);
      const target = path.join(root, entry.target);
      if (fs.existsSync(source)) errors.push(`source still exists: ${entry.source}`);
      if (!fs.existsSync(target)) { errors.push(`archive missing: ${entry.target}`); continue; }
      if (fs.lstatSync(target).isSymbolicLink() || fs.statSync(target).size !== entry.bytes || sha256(target) !== entry.sha256) errors.push(`hash mismatch: ${entry.target}`);
    }
    console.log(JSON.stringify({ ok: errors.length === 0, checked: manifest.entries.length, errors }, null, 2));
    process.exit(errors.length ? 1 : 0);
  }

  // Same ID is an immutable recovery inventory, including interrupted applies.
  // Refuse rather than rescan/replace it with an empty or newer source set.
  if (args.apply) {
    try { fs.lstatSync(archiveRoot); throw new Error('archive id already exists; original manifest preserved; verify or recover it'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const entries: ManifestEntry[] = [];
  const collisions: string[] = [];
  for (const collection of COLLECTIONS) {
    const dir = path.join(recallRoot, collection);
    if (!fs.existsSync(dir)) continue;
    for (const source of walk(dir).sort()) {
      const relative = path.relative(dir, source);
      const target = path.join(archiveRoot, collection, relative);
      if (fs.existsSync(target)) collisions.push(target);
      const stat = fs.statSync(source);
      entries.push({
        source: path.relative(root, source).split(path.sep).join('/'),
        target: path.relative(root, target).split(path.sep).join('/'),
        sha256: sha256(source),
        bytes: stat.size,
      });
    }
  }
  const output = {
    archiveId: args.archiveId,
    archiveRoot: path.relative(root, archiveRoot).split(path.sep).join('/'),
    files: entries.length,
    bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
    collisions,
  };
  if (args.dryRun) {
    console.log(JSON.stringify({ ...output, entries }, null, 2));
    process.exit(collisions.length ? 1 : 0);
  }
  if (collisions.length) throw new Error(`archive target already exists: ${collisions[0]}`);
  fs.mkdirSync(path.dirname(archiveRoot), { recursive: true });
  fs.mkdirSync(archiveRoot); // exclusive archive-id claim; never replace its inventory
  const manifestFd = fs.openSync(manifestPath, 'wx');
  try {
    fs.writeFileSync(manifestFd, JSON.stringify({
      schemaVersion: 1, at: new Date().toISOString(), archiveId: args.archiveId, uid, entries,
    }, null, 2) + '\n', 'utf8');
    fs.fsyncSync(manifestFd);
  } finally { fs.closeSync(manifestFd); }
  // Manifest is durable before the first move, so partial failure is recoverable.
  for (const entry of entries) {
    const source = path.join(root, entry.source);
    const target = path.join(root, entry.target);
    if (fs.statSync(source).size !== entry.bytes || sha256(source) !== entry.sha256) throw new Error(`source changed: ${entry.source}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (fs.existsSync(target)) throw new Error(`archive target appeared: ${entry.target}`);
    fs.renameSync(source, target);
  }
  for (const collection of COLLECTIONS) {
    const dir = path.join(recallRoot, collection);
    try { if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch { /* keep non-empty */ }
  }
  const text = JSON.stringify({ ...output, manifest: path.relative(root, manifestPath).split(path.sep).join('/') }, null, 2);
  if (args.report) {
    fs.mkdirSync(path.dirname(path.resolve(args.report)), { recursive: true });
    fs.writeFileSync(path.resolve(args.report), text + '\n', 'utf8');
  }
  console.log(text);
}

main().catch((error) => {
  console.error(String((error as Error)?.stack || error));
  process.exit(1);
});
