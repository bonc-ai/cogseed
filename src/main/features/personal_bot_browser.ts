import { execFile, spawn } from 'node:child_process';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { app, shell } from 'electron';

export async function openOutputInBrowser(file: string, assertCurrent: () => void): Promise<void> {
  if (!path.isAbsolute(file) || !/^\.html?$/i.test(path.extname(file))) throw new Error('invalid browser output');
  const url = pathToFileURL(file);
  if (url.host) throw new Error('browser output must be local');
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    assertCurrent();
    const error = await shell.openPath(file);
    if (error) throw new Error('cannot open HTML file');
    return;
  }
  const browser = await app.getApplicationInfoForProtocol('https://example.invalid/');
  if (!path.isAbsolute(browser.path)) throw new Error('no default browser');
  assertCurrent();
  if (process.platform === 'darwin') {
    await promisify(execFile)('/usr/bin/open', ['-a', browser.path, url.href]);
    return;
  }
  if (!/\.exe$/i.test(browser.path)) throw new Error('invalid default browser');
  await new Promise<void>((resolve, reject) => {
    const child = spawn(browser.path, [url.href], { detached: true, stdio: 'ignore', shell: false });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}
