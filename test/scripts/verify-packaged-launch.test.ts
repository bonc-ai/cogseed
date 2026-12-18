import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const fs = require('node:fs') as typeof import('node:fs');
const verifier = require('../../scripts/verify-packaged-launch.cjs') as {
  REQUIRED_RUNTIME_FILES: string[];
  inspectPackagedAsar: (path: string, list: () => string[]) => { errors: string[] };
  executableForMacBundle: (appPath: string) => string;
  resolvePackagedExecutable: (options: Record<string, unknown>) => string;
  launchPackagedSmoke: (executable: string, options: {
    platform: string; listAsar: (file: string) => string[];
    env?: Record<string, string>;
    spawn?: (executable: string, args: string[], options: { cwd: string; env: Record<string, string> }) => unknown;
  }) => Promise<unknown>;
  verifySmokeMarker: (marker: unknown) => string[];
  waitForMarker: (markerPath: string, child: EventEmitter & { exitCode: number | null }, timeoutMs?: number) => Promise<unknown>;
  terminateChild: (child: EventEmitter & { exitCode: number | null; signalCode: string | null; kill: ReturnType<typeof vi.fn> }, graceMs?: number) => Promise<void>;
  cleanupTemporaryRoot: (tempRoot: string) => boolean;
};

describe('packaged launch smoke', () => {
  const inspect = (entries: string[]) => verifier.inspectPackagedAsar('app.asar', () => entries).errors;

  it('accepts the built React tree and shared locales including ASAR directory entries', () => {
    expect(inspect([...verifier.REQUIRED_RUNTIME_FILES, '/src/renderer', '/src/renderer/locales',
      '/src/renderer/locales/en.json', '/src/renderer-next', '/src/renderer-next/dist',
      '/src/renderer-next/dist/assets/main.js'])).toEqual([]);
  });

  it.each(['src/renderer-next/dist/index.html', 'src/renderer/locales/zh.json',
    'src/renderer/locales/en.json', 'src/renderer/locales/ja.json', 'src/renderer/locales/pt.json'])(
    'blocks packages missing %s before launch', file => {
      expect(inspect(verifier.REQUIRED_RUNTIME_FILES.filter(entry => entry !== file)))
        .toContain(`missing app.asar entry: ${file}`);
    },
  );

  it.each([
    'src/renderer/index.html', 'src/renderer/modules/boot.js', 'src/renderer/component-gallery.html',
    'src/renderer/style.css', 'src/renderer/locales/test.js', 'src/renderer/locales/sub/en.json',
    'src/renderer-next/dist/second.html', 'src/renderer-next/dist/assets/old.HTML',
    'src/renderer-next/dist/modules/boot.js', 'src/renderer-next/dist/classic/index.html',
    'src/renderer-next/src/main.tsx', 'src/renderer-next/dist-old/index.html',
  ])('rejects unbundled renderer content on both platforms: %s', file => {
    for (const entry of ['/' + file, path.win32.join('/', file)]) {
      expect(inspect([...verifier.REQUIRED_RUNTIME_FILES, entry])).toEqual([expect.stringContaining(file)]);
    }
  });

  it('resolves native unpacked executables for Windows and both macOS output directories', () => {
    const root = process.platform === 'win32' ? 'C:\\repo' : '/repo';
    expect(verifier.executableForMacBundle('/repo/dist/mac/CogSeed.app')).toBe(
      path.join('/repo/dist/mac/CogSeed.app', 'Contents', 'MacOS', 'CogSeed'),
    );
    expect(verifier.resolvePackagedExecutable({
      root, platform: 'win32', exists: (candidate: string) => candidate.endsWith('CogSeed.exe'),
    })).toBe(path.join(root, 'dist', 'win-unpacked', 'CogSeed.exe'));
    expect(verifier.resolvePackagedExecutable({
      root, platform: 'darwin', arch: 'arm64', exists: (candidate: string) => candidate.includes('mac-arm64'),
    })).toBe(path.join(root, 'dist', 'mac-arm64', 'CogSeed.app', 'Contents', 'MacOS', 'CogSeed'));
  });

  it.each([
    ['win32', 'win-unpacked/CogSeed.exe', 'win-unpacked/resources/app.asar'],
    ['darwin', 'CogSeed.app/Contents/MacOS/CogSeed', 'CogSeed.app/Contents/Resources/app.asar'],
  ])('blocks %s launches before spawn when shared modules are missing from ASAR', async (platform, executable, archive) => {
    const listAsar = vi.fn(() => [
      '\\src\\resources\\avatars\\external\\workbuddy.svg',
      '/src/resources/avatars/external-original/codex.webp',
    ]);
    const pending = verifier.launchPackagedSmoke(path.resolve(executable), { platform, listAsar });
    await expect(pending).rejects.toThrow('missing app.asar entry: src/shared/contact-phone.ts');
    await expect(pending).rejects.toThrow('missing app.asar entry: src/shared/task-review.ts');
    await expect(pending).rejects.toThrow('unexpected legacy avatar in app.asar: src/resources/avatars/external/workbuddy.svg');
    await expect(pending).rejects.toThrow('missing app.asar entry: src/resources/avatars/external-original/hermes.webp');
    expect(listAsar).toHaveBeenCalledWith(path.resolve(archive));
  });

  it('pins the Windows data container inside the temporary profile before spawn and cleans up on failure', async () => {
    let root = '';
    await expect(verifier.launchPackagedSmoke(path.resolve('win-unpacked/CogSeed.exe'), {
      platform: 'win32', listAsar: () => verifier.REQUIRED_RUNTIME_FILES,
      env: { LocalAppData: 'inherited', COGSEED_RUNTIME_CONTAINER: 'inherited', cogseed_workspace_root: 'inherited' },
      spawn: (_exe, _args, { cwd, env }) => {
        root = cwd;
        expect(env.LocalAppData).toBeUndefined();
        expect(env.COGSEED_RUNTIME_CONTAINER).toBeUndefined();
        expect(env.cogseed_workspace_root).toBeUndefined();
        expect(env.LOCALAPPDATA).toBe(path.join(root, 'local-app-data'));
        const pin = JSON.parse(fs.readFileSync(path.join(env.LOCALAPPDATA, 'CogSeed', 'install-pin.json'), 'utf8'));
        expect(pin.container).toBe(path.join(root, '.cogseed'));
        expect(fs.statSync(pin.container).isDirectory()).toBe(true);
        expect(Number.isFinite(Date.parse(pin.chosenAt))).toBe(true);
        throw new Error('simulated spawn failure');
      },
    })).rejects.toThrow('simulated spawn failure');
    expect(fs.existsSync(root)).toBe(false);
  });

  it('never launches Windows with a failed install pin', async () => {
    const spawn = vi.fn();
    const write = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => { throw new Error('pin write denied'); });
    try {
      await expect(verifier.launchPackagedSmoke(path.resolve('win-unpacked/CogSeed.exe'), {
        platform: 'win32', listAsar: () => verifier.REQUIRED_RUNTIME_FILES, spawn,
      })).rejects.toThrow('pin write denied');
      expect(spawn).not.toHaveBeenCalled();
      const pin = String(write.mock.calls[0][0]);
      expect(path.basename(pin)).toBe('install-pin.json');
      expect(fs.existsSync(path.resolve(pin, '../../..'))).toBe(false);
    } finally {
      write.mockRestore();
    }
  });

  it('accepts only the app-provided main/preload/renderer/IPC proof', () => {
    expect(verifier.verifySmokeMarker({ status: 'ready', appIsPackaged: false }).join('\n')).toContain('appIsPackaged');
    const classic = { status: 'ready', appIsPackaged: true, appAsar: true, preloadLoaded: true,
      rendererLoaded: true, ipcPing: 'pong', rendererEntry: 'classic' };
    expect(verifier.verifySmokeMarker(classic)).toHaveLength(2);
    expect(verifier.verifySmokeMarker({ ...classic, rendererEntry: 'react', assistantDirectoryReady: true })).toEqual([]);
    expect(verifier.verifySmokeMarker({ ...classic, rendererEntry: 'react', localOnboardingVerified: true })).toEqual([]);
    expect(verifier.verifySmokeMarker({ ...classic, rendererEntry: 'react', localOnboardingVerified: false })).toHaveLength(1);
  });

  it('cleans up timers after a child launch failure', async () => {
    vi.useFakeTimers();
    try {
      const child = Object.assign(new EventEmitter(), { exitCode: null as number | null });
      const pending = verifier.waitForMarker(path.resolve('missing-launch-marker.json'), child, 90_000);
      child.emit('error', new Error('spawn EACCES'));
      await expect(pending).rejects.toThrow(/spawn EACCES/);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for application termination before its isolated profile can be removed', async () => {
    vi.useFakeTimers();
    try {
      const child = Object.assign(new EventEmitter(), {
        exitCode: null as number | null,
        signalCode: null as string | null,
        kill: vi.fn(() => true),
      });
      const pending = verifier.terminateChild(child, 1_000);
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      child.signalCode = 'SIGTERM';
      child.emit('close', null, 'SIGTERM');
      await expect(pending).resolves.toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('removes a disposable profile after the packaged smoke', () => {
    const tempRoot = path.join(process.cwd(), '.tmp-packaged-launch-test');
    fs.mkdirSync(tempRoot, { recursive: true });
    expect(verifier.cleanupTemporaryRoot(tempRoot)).toBe(true);
    expect(fs.existsSync(tempRoot)).toBe(false);
  });
});
