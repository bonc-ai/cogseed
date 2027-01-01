/** ASAR + the production tsx CJS/ESM hooks must load the real Electron APIs.
 * Unit mocks cannot catch Electron's null-source ESM loader failure. This tiny
 * app copies the two production modules unchanged; only their business/data
 * dependencies are stubs. It creates no window, uses a temporary profile, and
 * intercepts HTTPS in Chromium so no account or external network is involved.
 */
import { expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const require_ = createRequire(import.meta.url);
const hasDesktop = process.platform !== 'linux' || !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
// Match the React desktop fixtures. process.execPath may be the branded
// development bundle running the test driver with ELECTRON_RUN_AS_NODE.
const stock = path.join(path.dirname(require_.resolve('electron/package.json')), 'dist/Electron.app/Contents/MacOS/Electron');
const electron = process.platform === 'darwin' && fs.existsSync(stock) ? stock : require_('electron');

it.skipIf(!hasDesktop)('starts proxy routing and config refresh hooks from ASAR with real Electron', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-packaged-network-'));
  const source = path.join(temp, 'source');
  function write(relative: string, content: string) {
    const target = path.join(source, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  try {
    for (const relative of ['src/main/util/proxy-dispatcher.ts', 'src/main/util/log-redact.ts', 'src/main/features/client_config.ts']) {
      write(relative, fs.readFileSync(path.resolve(relative), 'utf8'));
    }
    write('package.json', JSON.stringify({ name: 'packaged-network-fixture', version: '1.0.0', main: 'bootstrap.cjs' }));
    const stubs: Record<string, string> = {
      'logger': 'exports.createLogger = () => ({ info(){}, debug(){}, warn(){}, error(){} });',
      'features/users': 'exports.hasActiveUser = () => false; exports.getActiveUserId = () => null;',
      'paths': 'exports.userRemoteConfigFile = () => { throw new Error("unexpected user file access"); };',
      'storage': 'exports.readJsonSync = () => { throw new Error("unexpected read"); }; exports.writeJsonSync = () => { throw new Error("unexpected write"); };',
      'util/retry': 'exports.fetchWithRetry = async () => new Response(null, { status: 304 });',
      'system_info': 'exports.desktopPlatform = () => process.platform;',
      'features/api_common': 'exports.withCommonHeaders = () => ({});',
      'features/api_base': 'exports.requireCogSeedApiBase = () => "https://config.example.test";',
      'model/public_model_catalog': 'exports.PUBLIC_PROVIDER_MODELS = {};',
    };
    for (const [relative, content] of Object.entries(stubs)) write(`src/main/${relative}.js`, content);
    write('bootstrap.cjs', `
      const assert = require('node:assert/strict');
      const stage = name => require('node:fs').writeSync(2, '[asar] ' + name + '\\n');
      stage('bootstrap');
      const path = require('node:path');
      const { app, session, powerMonitor } = require('electron');
      const dependencies = require('node:module').createRequire(${JSON.stringify(path.resolve('package.json'))});
      app.setPath('userData', path.join(${JSON.stringify(temp)}, 'profile'));
      const deadline = setTimeout(() => app.exit(2), 20000);
      dependencies('tsx/cjs');
      dependencies('tsx/esm/api').register();
      const proxy = require('./src/main/util/proxy-dispatcher.ts');
      const config = require('./src/main/features/client_config.ts');
      stage('modules-loaded');
      app.whenReady().then(async () => {
        stage('ready');
        const s = session.defaultSession;
        await s.setProxy({ mode: 'fixed_servers', proxyRules: 'http=127.0.0.1:9;https=127.0.0.1:9' });
        assert.deepEqual(await proxy.resolveProxyRouteForUrl('https://child.example.test'),
          { kind: 'proxy', url: 'http://127.0.0.1:9' });
        s.protocol.handle('https', () => new Response('electron-fixture'));
        globalThis.fetch = async () => new Response('node-direct');
        assert.equal(await proxy.installSystemProxyDispatcher(), true);
        assert.equal(await (await fetch('https://proxied.example.test')).text(), 'electron-fixture');
        stage('proxy-verified');
        await s.setProxy({ mode: 'direct' });
        assert.equal(await (await fetch('https://direct.example.test')).text(), 'node-direct');
        stage('direct-verified');
        const focus = app.listenerCount('browser-window-focus');
        const resume = powerMonitor.listenerCount('resume');
        config.start();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(app.listenerCount('browser-window-focus'), focus + 1);
        assert.equal(powerMonitor.listenerCount('resume'), resume + 1);
        const refreshed = await config.refresh('manual', { force: true });
        assert.equal(refreshed.notModified, true);
        config.stop();
        assert.equal(app.listenerCount('browser-window-focus'), focus);
        assert.equal(powerMonitor.listenerCount('resume'), resume);
        proxy._resetProxyRoutingForTests();
        s.protocol.unhandle('https');
        stage('hooks-verified');
        clearTimeout(deadline);
        require('node:fs').writeSync(1, 'PACKAGED_NETWORK_OK\\n');
        app.exit(0);
      }).catch(error => { process.stderr.write(String(error.stack) + '\\n'); app.exit(1); });
    `);
    const archive = path.join(temp, 'app.asar');
    await require_('@electron/asar').createPackage(source, archive);
    const env = { ...process.env };
    for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'COGSEED_NO_AUTO_PROXY',
      'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) delete env[key];
    const result = spawnSync(electron, [archive], { env, encoding: 'utf8', timeout: 25000 });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, `${result.stderr}\nsignal: ${result.signal}`).toBe(0);
    expect(result.stdout).toContain('PACKAGED_NETWORK_OK');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, 35000);
