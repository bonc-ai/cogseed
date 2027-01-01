import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { verifyPackagedDevBundle, verifySmokeMarker } = require('../../scripts/verify-packaged-dev.cjs');
const roots: string[] = [];
function fakeBundle(arch = process.arch) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-agent-dev-bundle-'));
  roots.push(root);
  const appPath = path.join(root, 'CogSeed Dev.app');
  const resources = path.join(appPath, 'Contents', 'Resources');
  fs.mkdirSync(path.join(resources, 'builtin'), { recursive: true });
  fs.mkdirSync(path.join(resources, 'runtime'), { recursive: true });
  fs.mkdirSync(path.join(resources, 'officecli'), { recursive: true });
  const eduSeed = path.join(resources, 'builtin-packages', 'eduseed-course-client');
  fs.mkdirSync(eduSeed, { recursive: true });
  fs.writeFileSync(path.join(eduSeed, 'manifest.json'), '{}');
  fs.writeFileSync(path.join(resources, 'app.asar'), 'fake');
  fs.writeFileSync(path.join(resources, 'builtin', '_manifest.json'), '{}');
  fs.writeFileSync(path.join(resources, 'runtime', 'manifest.json'), '{}');
  fs.writeFileSync(path.join(resources, 'officecli', `officecli-mac-${arch}`), '');
  return appPath;
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe('packaged-dev verifier', () => {
  it.each(['arm64', 'x64'] as const)('requires the %s OfficeCLI alongside the other bundle resources', (arch) => {
    const appPath = fakeBundle(arch);
    // PR209 M11：wasm 校验升级后，fake 需提供 unpacked 物理文件 + 真实
    // 可编译字节（不再只查 asar 头条目——自证循环修复）。
    const wasmEntry = 'node_modules/@jsquash/webp/codec/dec/webp_dec.wasm';
    const unpackedWasm = path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked', wasmEntry);
    fs.mkdirSync(path.dirname(unpackedWasm), { recursive: true });
    fs.writeFileSync(unpackedWasm, new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    const options = {
      listAsar: () => [
        '/package.json', '/bootstrap.cjs', '/src/main/install-data-root.cjs',
        '/.build/build-info.json',
        '/src/main/index.ts', '/src/renderer-next/dist/index.html', '/src/renderer/locales/zh.json',
        '/src/renderer/locales/en.json', '/src/renderer/locales/ja.json', '/src/renderer/locales/pt.json',
        '/src/main/util/image-transform.ts',
        '/src/shared/chat-creation-draft.ts',
        '/src/shared/contact-phone.ts',
        '/src/shared/group-work.ts',
        '/src/shared/hub-content-status.js',
        '/src/shared/mindmap-view.ts',
        '/src/shared/personal-bot-shell-output-contract.ts',
        '/src/shared/task-review.ts',
        ...['codex', 'claude', 'hermes', 'openclaw', 'opencode', 'workbuddy']
          .map(cli => '/src/resources/avatars/external-original/' + cli + '.webp'),
        '/src/shared/eduseed-bot-contract.ts',
        '/src/shared/personal-bot-actions-contract.ts',
        '/src/shared/personal-bot-directory-contract.ts',
        '/src/shared/personal-bot-thread-contract.ts',
        '/src/shared/workspace-checkpoints-contract.ts',
        '/src/shared/workspace-creation-contract.ts',
        `/${wasmEntry}`,
      ],
      readAsarFile: () => Buffer.from(JSON.stringify({ channel: 'packaged-dev', commit: 'abc123', dirty: false })),
      exists: (candidate: string) => candidate.endsWith('app.asar') || fs.existsSync(candidate),
    };
    const result = verifyPackagedDevBundle(appPath, { ...options, arch });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.identity).toMatchObject({ channel: 'packaged-dev', commit: 'abc123' });
    const other = arch === 'arm64' ? 'x64' : 'arm64';
    expect(verifyPackagedDevBundle(appPath, { ...options, arch: other }).errors)
      .toEqual([`missing packaged resource: officecli/officecli-mac-${other}`]);
  });

  it('reports all missing bundle contracts instead of failing at the first one', () => {
    const appPath = fakeBundle();
    fs.rmSync(path.join(appPath, 'Contents', 'Resources', 'runtime'), { recursive: true });
    fs.rmSync(path.join(appPath, 'Contents', 'Resources', 'builtin-packages'), { recursive: true });
    const result = verifyPackagedDevBundle(appPath, {
      listAsar: () => ['/package.json', '/src/renderer/index.html', '/src/resources/avatars/external/codex.png'],
      readAsarFile: () => Buffer.from('{}'),
      exists: (candidate: string) => candidate.endsWith('app.asar') || fs.existsSync(candidate),
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('runtime/manifest.json');
    expect(result.errors.join('\n')).toContain('.build/build-info.json');
    expect(result.errors.join('\n')).toContain('missing app.asar entry: src/renderer-next/dist/index.html');
    expect(result.errors.join('\n')).toContain('unexpected classic renderer entry');
    expect(result.errors).toContain('missing app.asar entry: src/shared/contact-phone.ts');
    expect(result.errors).toContain('missing app.asar entry: src/shared/chat-creation-draft.ts');
    expect(result.errors).toContain('missing app.asar entry: src/shared/group-work.ts');
    expect(result.errors).toContain('missing app.asar entry: src/shared/mindmap-view.ts');
    expect(result.errors).toContain('unexpected legacy avatar in app.asar: src/resources/avatars/external/codex.png');
    expect(result.errors.join('\n')).toContain('missing app.asar entry: src/shared/personal-bot-thread-contract.ts');
    expect(result.errors.join('\n')).toContain('missing app.asar entry: src/shared/workspace-checkpoints-contract.ts');
    expect(result.errors.join('\n')).toContain('missing app.asar entry: src/shared/workspace-creation-contract.ts');
    expect(result.errors.join('\n')).toContain('missing app.asar entry: src/shared/eduseed-bot-contract.ts');
    expect(result.errors.join('\n')).toContain('missing packaged resource: builtin-packages/eduseed-course-client/manifest.json');
    expect(result.errors.join('\n')).toContain('packaged-dev');
  });

  it('validates the packaged launch ready marker', () => {
    expect(verifySmokeMarker({
      status: 'ready', appIsPackaged: true, appAsar: true, preloadLoaded: true,
      rendererLoaded: true, ipcPing: 'pong', rendererEntry: 'react', assistantDirectoryReady: true,
    })).toEqual([]);
    expect(verifySmokeMarker({ status: 'failed', appIsPackaged: false }).join('\n')).toContain('status=ready');
  });
});
