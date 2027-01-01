#!/usr/bin/env node
'use strict';

// Launch the unpacked application under an isolated profile and require the
// app's own main/preload/renderer IPC proof. This verifies the product, not
// just electron-builder's ability to emit an installer.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { listPackage } = require('@electron/asar');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_TIMEOUT_MS = 90_000;
const WINDOWS_CLEANUP_ERRORS = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY']);

const REQUIRED_RUNTIME_FILES = Object.freeze([
  'src/renderer-next/dist/index.html',
  ...['zh', 'en', 'ja', 'pt'].map(lang => 'src/renderer/locales/' + lang + '.json'),
  'src/shared/chat-creation-draft.ts',
  'src/shared/contact-phone.ts',
  'src/shared/eduseed-bot-contract.ts',
  'src/shared/group-work.ts',
  'src/shared/hub-content-status.js',
  'src/shared/mindmap-view.ts',
  'src/shared/personal-bot-actions-contract.ts',
  'src/shared/personal-bot-directory-contract.ts',
  'src/shared/personal-bot-shell-output-contract.ts',
  'src/shared/personal-bot-thread-contract.ts',
  'src/shared/task-review.ts',
  'src/shared/workspace-checkpoints-contract.ts',
  'src/shared/workspace-creation-contract.ts',
  ...['codex', 'claude', 'hermes', 'openclaw', 'opencode', 'workbuddy']
    .map(cli => 'src/resources/avatars/external-original/' + cli + '.webp'),
]);

// Check shared modules before Electron starts. A missing static import can
// prevent Main from reaching the IPC smoke marker altogether.
function inspectPackagedAsar(asarPath, listAsar = listPackage, required = REQUIRED_RUNTIME_FILES) {
  const errors = [];
  let entries = new Set();
  try {
    entries = new Set(listAsar(asarPath).map(entry => entry.replaceAll('\\', '/').replace(/^\/+/, '')));
  } catch (error) {
    errors.push(`cannot list app.asar: ${error.message || error}`);
  }
  for (const file of required) {
    if (!entries.has(file)) errors.push(`missing app.asar entry: ${file}`);
  }
  for (const file of entries) {
    // ASAR lists directories too. The main process reads locales directly.
    if (file.startsWith('src/renderer/') && file !== 'src/renderer/locales'
        && !/^src\/renderer\/locales\/[^/]+\.json$/.test(file)) {
      errors.push(`unexpected classic renderer entry in app.asar: ${file}`);
    }
    if (file.startsWith('src/renderer-next/')) {
      const relative = file.slice('src/renderer-next/'.length);
      const asset = /^dist\/assets\/[^/]+$/.test(relative) && !/\.html?$/i.test(relative);
      if (!asset && !['dist', 'dist/index.html', 'dist/assets'].includes(relative)) {
        errors.push(`unexpected unbundled renderer entry in app.asar: ${file}`);
      }
    }
    if (file.startsWith('src/resources/avatars/external/')) errors.push(`unexpected legacy avatar in app.asar: ${file}`);
  }
  return { entries, errors };
}

function verifySmokeMarker(marker) {
  const errors = [];
  if (marker?.status !== 'ready') errors.push('smoke marker must have status=ready');
  if (marker?.appIsPackaged !== true) errors.push('smoke marker must confirm appIsPackaged=true');
  if (marker?.appAsar !== true) errors.push('smoke marker must confirm appAsar=true');
  if (marker?.preloadLoaded !== true) errors.push('smoke marker must confirm preloadLoaded=true');
  if (marker?.rendererLoaded !== true) errors.push('smoke marker must confirm rendererLoaded=true');
  if (marker?.ipcPing !== 'pong') errors.push('smoke marker must confirm ipcPing=pong');
  if (marker?.rendererEntry !== 'react') errors.push('smoke marker must confirm rendererEntry=react');
  if (marker?.assistantDirectoryReady !== true && marker?.localOnboardingVerified !== true) {
    errors.push('smoke marker must confirm React local onboarding or an assistant directory read');
  }
  return errors;
}

function executableForMacBundle(appPath) {
  const product = path.basename(appPath, '.app');
  return path.join(appPath, 'Contents', 'MacOS', product);
}

function resolvePackagedExecutable(options = {}) {
  const root = path.resolve(options.root || ROOT);
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const exists = options.exists || fs.existsSync;
  const requested = options.appPath || process.argv[2];

  if (requested) {
    const candidate = path.resolve(root, requested);
    if (platform === 'darwin' && candidate.endsWith('.app')) return executableForMacBundle(candidate);
    return candidate;
  }

  const candidates = platform === 'win32'
    ? [path.join(root, 'dist', 'win-unpacked', 'CogSeed.exe')]
    : [
      ...(arch === 'arm64' ? [path.join(root, 'dist', 'mac-arm64', 'CogSeed.app')] : []),
      path.join(root, 'dist', 'mac', 'CogSeed.app'),
      ...(arch !== 'arm64' ? [path.join(root, 'dist', 'mac-arm64', 'CogSeed.app')] : []),
    ].map(executableForMacBundle);

  const executable = candidates.find(exists);
  if (!executable) {
    throw new Error(`cannot find packaged executable; checked: ${candidates.join(', ')}`);
  }
  return executable;
}

function waitForMarker(markerPath, child, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer;
    let timeoutTimer;
    const cleanup = () => {
      if (pollTimer) clearInterval(pollTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      child.off('error', onError);
      child.off('close', onClose);
    };
    const settle = (callback, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback(value);
    };
    const readMarker = () => {
      if (!fs.existsSync(markerPath)) return false;
      try { settle(resolve, JSON.parse(fs.readFileSync(markerPath, 'utf8'))); }
      catch (error) { settle(reject, new Error(`invalid packaged launch marker: ${error.message || error}`)); }
      return true;
    };
    const onError = (error) => settle(reject, new Error(`packaged app process error: ${error?.message || error}`));
    const onClose = (code) => {
      if (!readMarker()) settle(reject, new Error(`packaged app exited before writing the launch marker (status ${code})`));
    };
    const check = () => {
      if (readMarker()) return;
      if (child.exitCode != null) {
        settle(reject, new Error(`packaged app exited before writing the launch marker (status ${child.exitCode})`));
      }
    };

    child.once('error', onError);
    child.once('close', onClose);
    pollTimer = setInterval(check, 200);
    timeoutTimer = setTimeout(() => {
      settle(reject, new Error(`timed out after ${timeoutMs}ms waiting for packaged launch smoke`));
    }, timeoutMs);
  });
}

function terminateChild(child, graceMs = 5_000) {
  if (!child || child.exitCode != null || child.signalCode != null) return Promise.resolve();
  return new Promise((resolve) => {
    let forceTimer;
    const onClose = () => {
      if (forceTimer) clearTimeout(forceTimer);
      child.off('close', onClose);
      resolve();
    };
    child.once('close', onClose);
    forceTimer = setTimeout(() => {
      if (child.exitCode == null && child.signalCode == null) {
        try { child.kill('SIGKILL'); } catch (_) {}
      }
    }, graceMs);
    try { child.kill('SIGTERM'); } catch (_) {}
  });
}

/**
 * Windows may keep an Electron profile file locked briefly after the child
 * process has closed. The profile is disposable test state, so a cleanup
 * failure must not turn a successful packaged-launch proof into a failed job.
 */
function cleanupTemporaryRoot(tempRoot) {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    return true;
  } catch (error) {
    const code = error?.code;
    if (process.platform === 'win32' && WINDOWS_CLEANUP_ERRORS.has(String(code))) {
      process.stderr.write(`[verify-packaged-launch] warning: leaving disposable Windows temp tree after cleanup retries (${code}): ${tempRoot}\n`);
      return false;
    }
    throw error;
  }
}

// Without a live pin, install-data-root.cjs searches fixed drives for existing
// user data even if LOCALAPPDATA is empty. Never spawn if this setup fails.
function pinWindowsSmokeContainer(tempRoot, localAppData) {
  const container = path.join(tempRoot, '.cogseed');
  const pinPath = path.join(localAppData, 'CogSeed', 'install-pin.json');
  fs.mkdirSync(container);
  fs.mkdirSync(path.dirname(pinPath), { recursive: true });
  fs.writeFileSync(pinPath, JSON.stringify({ container, chosenAt: new Date().toISOString() }), { flag: 'wx' });
  const pin = JSON.parse(fs.readFileSync(pinPath, 'utf8'));
  if (pin?.container !== container || !fs.existsSync(path.parse(container).root)) {
    throw new Error('invalid Windows smoke install-pin.json');
  }
}

async function launchPackagedSmoke(executable, options = {}) {
  const platform = options.platform || process.platform;
  const resources = platform === 'darwin'
    ? path.join(path.dirname(executable), '..', 'Resources')
    : path.join(path.dirname(executable), 'resources');
  const { errors } = inspectPackagedAsar(path.join(resources, 'app.asar'), options.listAsar);
  if (errors.length) throw new Error(errors.join('\n'));

  const tempRoot = fs.mkdtempSync(path.resolve(os.tmpdir(), 'cogseed-packaged-launch-'));
  const markerPath = path.join(tempRoot, 'ready.json');
  let child;
  let stdout = '';
  let stderr = '';
  try {
    const launchEnv = { ...process.env, ...(options.env || {}) };
    // Windows environment keys are case-insensitive. Drop aliases before
    // assigning the isolated values so spawn cannot pick an inherited path.
    const reset = new Set([
      'COGSEED_WORKSPACE_ROOT', 'COGSEED_RUNTIME_CONTAINER', 'NODE_PATH', 'TSX_TSCONFIG_PATH',
      'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'COGSEED_PACKAGED_LAUNCH_SMOKE_FILE',
    ]);
    for (const key of Object.keys(launchEnv)) {
      if (reset.has(key.toUpperCase())) delete launchEnv[key];
    }
    const localAppData = path.join(tempRoot, 'local-app-data');
    if (platform === 'win32') pinWindowsSmokeContainer(tempRoot, localAppData);
    child = (options.spawn || spawn)(executable, [], {
      cwd: tempRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...launchEnv,
        HOME: tempRoot,
        USERPROFILE: tempRoot,
        LOCALAPPDATA: localAppData,
        APPDATA: path.join(tempRoot, 'app-data'),
        COGSEED_PACKAGED_LAUNCH_SMOKE_FILE: markerPath,
      },
    });
    child.stdout.on('data', (chunk) => { stdout = `${stdout}${chunk}`.slice(-12_000); });
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-12_000); });
    const marker = await waitForMarker(markerPath, child, options.timeoutMs || DEFAULT_TIMEOUT_MS);
    const errors = verifySmokeMarker(marker);
    if (errors.length) throw new Error(errors.join('; '));
    return marker;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const details = [
      message,
      stdout.trim() ? `--- app stdout (tail) ---\n${stdout.trim()}` : '',
      stderr.trim() ? `--- app stderr (tail) ---\n${stderr.trim()}` : '',
    ].filter(Boolean).join('\n');
    throw new Error(details);
  } finally {
    await terminateChild(child);
    cleanupTemporaryRoot(tempRoot);
  }
}

async function main() {
  const executable = resolvePackagedExecutable();
  if (!fs.existsSync(executable)) throw new Error(`missing packaged executable: ${executable}`);
  const marker = await launchPackagedSmoke(executable);
  process.stdout.write(`${JSON.stringify({ ok: true, executable, smoke: marker }, null, 2)}\n`);
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  REQUIRED_RUNTIME_FILES,
  inspectPackagedAsar,
  executableForMacBundle,
  resolvePackagedExecutable,
  verifySmokeMarker,
  waitForMarker,
  terminateChild,
  cleanupTemporaryRoot,
  launchPackagedSmoke,
};

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`[verify-packaged-launch] ${error.message || error}\n`);
    process.exitCode = 1;
  });
}
