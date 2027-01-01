#!/usr/bin/env node
/**
 * Ensure the sherpa-onnx streaming Zipformer (zh-14M) ASR model is present at
 * `resources/sherpa-onnx/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23/`.
 * Verify the pinned archive before extracting in private staging. Idempotent:
 * reuse existing files only if their packaged digests match.
 *
 * The binary is gitignored (~55MB, too big for git); this script is wired
 * into `ensure-dev-dependencies.cjs` so clone → `npm install` → dev-ready.
 */
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import * as https from 'node:https';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const pcRoot = path.resolve(here, '..');

const { SHERPA_ONNX_CONTRACT: model } = createRequire(import.meta.url)('../bin/packaged-resource-gate.cjs');
const MODEL_ID = model.id;
const destDir = path.join(pcRoot, 'resources', 'sherpa-onnx');
const modelDir = path.join(destDir, MODEL_ID);
// k2-fsa/sherpa-onnx asr-models asset 143510536. Also check the unpacked
// payload against the independently pinned files in the packaging contract.
const ARCHIVE_SHA256 = '2cbd71b640d9c37d3784f29367333a4577b0398b62e9deeed418170b081cba8b';
const DOWNLOAD_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);

async function sha256(file) {
  const digest = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

async function verifiedModel(dir) {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
  for (const { name, bytes, sha256: expected } of model.files) {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size !== bytes || await sha256(file) !== expected) return false;
  }
  return true;
}

async function download(url, outPath, redirects = 5) {
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.username || target.password || target.port
      || !DOWNLOAD_HOSTS.has(target.hostname)) throw new Error('Untrusted Sherpa download target');
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'cogseed-postinstall' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (!redirects) return reject(new Error('Too many Sherpa redirects'));
        let next;
        try { next = new URL(res.headers.location, url); }
        catch { return reject(new Error('Invalid Sherpa redirect')); }
        download(next.href, outPath, redirects - 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} fetching Sherpa archive`));
        return;
      }
      const total = Number(res.headers['content-length'] || 0);
      let done = 0;
      let lastPct = -1;
      res.on('data', (chunk) => {
        done += chunk.length;
        if (done > 74_004_050) {
          res.destroy(new Error('Sherpa archive exceeds pinned size'));
          return;
        }
        if (total) {
          const pct = Math.floor((done / total) * 100);
          if (pct !== lastPct && pct % 10 === 0) {
            process.stdout.write(`\r  ${MODEL_ID}: ${pct}% (${(done / 1024 / 1024).toFixed(1)}MB)`);
            lastPct = pct;
          }
        }
      });
      // Wait for close, not just finish: synchronous tar must not run while
      // Windows still holds the archive writer. pipeline also propagates a
      // response abort and closes both streams before partial-file cleanup.
      pipeline(res, fs.createWriteStream(outPath, { flags: 'wx' })).then(() => {
        process.stdout.write('\n');
        resolve();
      }, (err) => {
        fs.rmSync(outPath, { force: true });
        reject(err);
      });
    });
    req.on('error', reject);
    req.setTimeout(120_000, () => { req.destroy(new Error('timeout')); });
  });
}

function runExtraction(command, args, cwd, label) {
  const r = spawnSync(command, args, {
    cwd,
    stdio: ['ignore', 'inherit', 'inherit'],
    timeout: 120_000,
  });
  if (r.error) throw new Error(`${label} extraction failed (${r.error.code || r.error.message})`);
  if (r.status !== 0) throw new Error(`${label} extraction failed (exit ${r.status}, signal ${r.signal || 'none'})`);
}

function extract(tarball, dstDir) {
  console.log(`[sherpa-onnx] extracting ${path.basename(tarball)}`);
  if (process.platform !== 'win32') {
    runExtraction('tar', ['-xf', path.basename(tarball), '-C', dstDir], path.dirname(tarball), 'tar');
    return;
  }

  // Windows bsdtar's external bzip2 pipe can stall even after the archive is
  // closed. Reuse the existing 7zip-bin build dependency to decompress first;
  // native tar then reads an ordinary local tar file without a filter process.
  const staging = fs.mkdtempSync(path.join(dstDir, '.sherpa-extract-'));
  try {
    const { path7za } = createRequire(import.meta.url)('7zip-bin');
    runExtraction(path7za, ['e', path.basename(tarball), `-o${staging}`, '-y', '-bd'], path.dirname(tarball), '7zip');
    const plainTar = path.basename(tarball, '.bz2');
    if (!fs.existsSync(path.join(staging, plainTar))) throw new Error('7zip extraction did not produce the tar archive');
    const tar = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    runExtraction(tar, ['-xf', plainTar, '-C', dstDir], staging, 'tar');
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

async function main() {
  fs.mkdirSync(destDir, { recursive: true });

  if (await verifiedModel(modelDir)) {
    console.log(`[sherpa-onnx] already verified at ${modelDir}, skipping`);
    return;
  }

  const stage = fs.mkdtempSync(path.join(destDir, '.sherpa-download-'));
  const archive = path.join(stage, `${MODEL_ID}.tar.bz2`);
  const stagedModel = path.join(stage, MODEL_ID);
  const backup = path.join(stage, 'previous');
  try {
    console.log(`[sherpa-onnx] fetching ${model.source}`);
    await download(model.source, archive);
    if (await sha256(archive) !== ARCHIVE_SHA256) throw new Error('Sherpa archive SHA-256 mismatch');
    extract(archive, stage);
    if (!await verifiedModel(stagedModel)) throw new Error('Sherpa model file verification failed');
    if (fs.lstatSync(modelDir, { throwIfNoEntry: false })) fs.renameSync(modelDir, backup);
    try { fs.renameSync(stagedModel, modelDir); }
    catch (error) {
      if (fs.lstatSync(backup, { throwIfNoEntry: false })) fs.renameSync(backup, modelDir);
      throw error;
    }
    fs.rmSync(backup, { recursive: true, force: true });
  } finally {
    // Preserve an old model if even rollback failed.
    if (!fs.lstatSync(backup, { throwIfNoEntry: false })) fs.rmSync(stage, { recursive: true, force: true });
  }
  console.log(`[sherpa-onnx] ready at ${modelDir}`);
}

main().catch((err) => {
  console.error(`[sherpa-onnx] ERROR: ${err.message}`);
  process.exit(1);
});
