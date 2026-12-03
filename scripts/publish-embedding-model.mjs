#!/usr/bin/env node
/**
 * Publish the pinned embedding model files as release assets so installation no
 * longer depends on the upstream Qdrant GCS bucket (it stopped allowing
 * anonymous reads) or on huggingface.co being reachable.
 *
 * The contract in `bin/packaged-resource-gate.cjs` already pins every file's
 * size and sha256, and `scripts/fetch-embedding-model.mjs` tries
 * `fileMirrors` before the upstream file source. This script only moves the
 * verified local payload to the mirror location named by that contract; it
 * never changes what the bytes must be.
 *
 * Default is a dry run that prints the exact `gh` commands. Pass `--apply` to
 * run them (requires an authenticated `gh` with release write access).
 *
 *   node scripts/publish-embedding-model.mjs
 *   node scripts/publish-embedding-model.mjs --apply
 *   node scripts/publish-embedding-model.mjs --base-url https://artifacts.example/cogseed/embedding-model-v1
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const pcRoot = path.resolve(here, '..');
const {
  EMBEDDING_MODEL_CONTRACT,
  verifyEmbeddingModelRoot,
} = require('../bin/packaged-resource-gate.cjs');

const MODEL = EMBEDDING_MODEL_CONTRACT.id;
const destDir = path.join(pcRoot, 'resources', 'embedding-model');
const modelDir = path.join(destDir, MODEL);
const contractMirror = (EMBEDDING_MODEL_CONTRACT.fileMirrors || [])[0] || '';

function fail(message) {
  console.error(`[publish-embedding-model] ${message}`);
  process.exit(1);
}

function arg(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const apply = process.argv.includes('--apply');
const baseUrl = arg('--base-url') || contractMirror;

if (!verifyEmbeddingModelRoot(destDir)) fail(`no verified model at ${modelDir}`);
const files = EMBEDDING_MODEL_CONTRACT.files.map((f) => path.join(modelDir, f.name));
if (files.some((file) => !fs.existsSync(file))) fail('the verified model directory is incomplete');

const release = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)$/.exec(baseUrl);
if (!release) {
  console.log(`[publish-embedding-model] publish these ${files.length} files under: ${baseUrl}`);
  for (const file of files) console.log(`  ${path.basename(file)}  ${fs.statSync(file).size} bytes`);
  console.log('[publish-embedding-model] non-GitHub base URL selected, no upload is performed.');
  console.log('[publish-embedding-model] keep it first in EMBEDDING_MODEL_CONTRACT.fileMirrors.');
  process.exit(0);
}

const [, repo, tag] = release;
const upload = ['release', 'upload', tag, '--repo', repo, '--clobber', ...files];
const create = ['release', 'create', tag, '--repo', repo,
  '--title', `Embedding model ${MODEL} (pinned)`,
  '--notes', `Pinned files for ${MODEL}. Sizes and sha256 are enforced by bin/packaged-resource-gate.cjs.`];

console.log(`[publish-embedding-model] local payload verified: ${files.length} files, ${files.reduce((n, f) => n + fs.statSync(f).size, 0)} bytes`);
for (const file of files) console.log(`  ${path.basename(file)}  ${fs.statSync(file).size} bytes`);

if (!apply) {
  console.log('\n[publish-embedding-model] dry run. Run these with release write access:\n');
  console.log(`  gh ${create.join(' ')}    # only if the release does not exist yet`);
  console.log(`  gh ${upload.map((part) => (part.includes(' ') ? JSON.stringify(part) : part)).join(' ')}`);
  console.log(`\n[publish-embedding-model] contract mirror base: ${baseUrl}`);
  console.log('[publish-embedding-model] re-run with --apply to publish.');
  process.exit(0);
}

const version = spawnSync('gh', ['--version'], { encoding: 'utf8' });
if (version.status !== 0) fail('`gh` is not installed; install it or publish the files manually.');

const existing = spawnSync('gh', ['release', 'view', tag, '--repo', repo], { encoding: 'utf8' });
if (existing.status !== 0) {
  const created = spawnSync('gh', create, { stdio: 'inherit' });
  if (created.status !== 0) fail(`could not create release ${tag} in ${repo}`);
}
const uploaded = spawnSync('gh', upload, { stdio: 'inherit' });
if (uploaded.status !== 0) fail(`upload failed for ${tag}`);

console.log(`[publish-embedding-model] published ${files.length} assets to ${repo}/${tag}`);
console.log(`[publish-embedding-model] mirror base: ${baseUrl}`);
