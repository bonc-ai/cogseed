/**
 * Read-only OfficeCLI render helpers for preview surfaces. The engine module
 * remains the only spawn point; callers must close the resident file.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { closeOfficeFile, officeCliAvailable, runOfficeCli } from './office_engine';

export async function renderOfficePagePng(input: {
  absPath: string;
  page: number;
  outDir: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ path: string; bytes: number } | { error: string }> {
  if (!officeCliAvailable()) return { error: 'engine_missing' };
  const dir = input.outDir;
  const out = path.join(dir, `page-${input.page}.png`);
  const cwd = path.dirname(input.absPath);
  try {
    const result = await runOfficeCli(
      ['view', input.absPath, 'screenshot', '-o', out, '--page', String(input.page)],
      { cwd, timeoutMs: input.timeoutMs || 20_000, ...(input.signal ? { signal: input.signal } : {}) },
    );
    if (result.code !== 0 || !fs.existsSync(out)) {
      return { error: result.code === 0 ? 'render_empty' : `render_${result.code}` };
    }
    return { path: out, bytes: fs.statSync(out).size };
  } catch (error) {
    return { error: (error as Error).message || 'render_failed' };
  } finally {
    await closeOfficeFile(input.absPath, cwd).catch(() => undefined);
  }
}

export async function renderOfficeToPdf(input: {
  absPath: string;
  outPath: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ path: string } | { error: string }> {
  // The officecli `view pdf` verb needs an exporter plugin the bundled build
  // doesn't ship on every platform; LibreOffice headless is the fallback (the
  // same converter in-task shells reach for). Each soffice run gets a private
  // user profile so concurrent conversions don't fight over the default
  // profile's instance lock.
  const sofficeFallback = async (): Promise<{ path: string } | { error: string }> => {
    const bin = findSofficeBinary();
    if (!bin) return { error: 'engine_missing' };
    const outDir = path.dirname(input.outPath);
    fs.mkdirSync(outDir, { recursive: true });
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-soffice-'));
    try {
      const produced = path.join(outDir, `${path.basename(input.absPath, path.extname(input.absPath))}.pdf`);
      if (fs.existsSync(produced)) fs.rmSync(produced, { force: true });
      const code = await new Promise<number>((resolve) => {
        const child = spawn(bin, [
          `-env:UserInstallation=file://${profile}`,
          '--headless', '--convert-to', 'pdf', '--outdir', outDir, input.absPath,
        ], { stdio: ['ignore', 'ignore', 'pipe'] });
        const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(-1); }, input.timeoutMs || 120_000);
        if (input.signal) {
          input.signal.addEventListener('abort', () => { child.kill('SIGKILL'); }, { once: true });
        }
        child.on('error', () => { clearTimeout(timer); resolve(-1); });
        child.on('close', (exitCode) => { clearTimeout(timer); resolve(exitCode ?? -1); });
      });
      if (code !== 0 || !fs.existsSync(produced)) return { error: `soffice_${code}` };
      if (produced !== input.outPath) fs.renameSync(produced, input.outPath);
      return { path: input.outPath };
    } finally {
      fs.rmSync(profile, { recursive: true, force: true });
    }
  };

  if (officeCliAvailable()) {
    const cwd = path.dirname(input.absPath);
    try {
      fs.mkdirSync(path.dirname(input.outPath), { recursive: true });
      const result = await runOfficeCli(
        ['view', input.absPath, 'pdf', '-o', input.outPath],
        { cwd, timeoutMs: input.timeoutMs || 60_000, ...(input.signal ? { signal: input.signal } : {}) },
      );
      if (result.code === 0 && fs.existsSync(input.outPath)) return { path: input.outPath };
    } catch {
      // fall through to soffice
    } finally {
      await closeOfficeFile(input.absPath, cwd).catch(() => undefined);
    }
  }
  return sofficeFallback();
}

const SOFFICE_FIXED_CANDIDATES = [
  '/Applications/LibreOffice.app/Contents/MacOS/soffice',
  '/opt/homebrew/bin/soffice',
  '/usr/local/bin/soffice',
  '/usr/bin/soffice',
];

function findSofficeBinary(): string | null {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'soffice');
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* next */ }
  }
  for (const candidate of SOFFICE_FIXED_CANDIDATES) {
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* next */ }
  }
  return null;
}
