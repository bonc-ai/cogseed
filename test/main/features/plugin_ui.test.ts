import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FILE_SYMLINKS_SUPPORTED } from '../../helpers/fs-capabilities';

// Plugin-provided UI contract tests: manifest `ui` resolution, served-path
// validation (traversal / extension / symlink guards), the bridge invoke
// surface (get-info masking), and the machine-private runtime config store.

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';

function pkgsDir(): string {
  return path.join(tmpDir, TEST_UID, 'local', 'packages');
}

function pkgDir(name: string): string {
  return path.join(pkgsDir(), name);
}

function writeRegistry(entries: unknown[]): void {
  fs.mkdirSync(pkgsDir(), { recursive: true });
  fs.writeFileSync(path.join(pkgsDir(), '_registry.json'), JSON.stringify({ version: 1, packages: entries }));
}

function installPkg(name: string, opts: { manifest?: unknown; ui?: Record<string, string>; skills?: string[] } = {}): void {
  const dir = pkgDir(name);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = opts.manifest ?? {
    manifest_version: '1.0',
    name: { zh: '测试插件', en: 'Test Plugin' },
    version: '0.1.0',
    audience_roles: ['student'],
    license: { model: 'per-class-paid', unit: 'student-seat' },
    ui: { entry: 'ui/index.html', commands: ['health', 'list-challenges'] },
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  for (const [rel, content] of Object.entries(opts.ui || {})) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  for (const skill of opts.skills || []) {
    fs.mkdirSync(path.join(dir, 'skills', skill), { recursive: true });
    fs.writeFileSync(path.join(dir, 'skills', skill, 'SKILL.md'), `---\nname: ${skill}\n---\n`);
  }
  writeRegistry([{ name, kind: 'skill', skill_roots: ['skills'], bin_entries: [], enabled: true }]);
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-plugin-ui-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
});

afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function loadPluginUi() {
  return import('../../../src/main/features/plugin_ui');
}

describe('plugin_ui › resolvePluginUiInfo', () => {
  it('returns null when the package has no ui entry or is not installed', async () => {
    const { resolvePluginUiInfo } = await loadPluginUi();
    installPkg('plain', { manifest: { version: '1.0' } });
    expect(resolvePluginUiInfo(TEST_UID, 'plain')).toBeNull();
    expect(resolvePluginUiInfo(TEST_UID, 'missing')).toBeNull();
    expect(resolvePluginUiInfo(TEST_UID, '../evil')).toBeNull();
  });

  it('reads the ui entry and whitelists commands', async () => {
    const { resolvePluginUiInfo } = await loadPluginUi();
    installPkg('withui');
    const info = resolvePluginUiInfo(TEST_UID, 'withui');
    expect(info).not.toBeNull();
    expect(info!.uiRoot).toBe('ui');
    expect(info!.entry).toBe('ui/index.html');
    expect(info!.commands).toEqual(['health', 'list-challenges']);
  });

  it('drops unsafe ui entries and unsafe command names', async () => {
    const { resolvePluginUiInfo } = await loadPluginUi();
    installPkg('badentry', {
      manifest: { ui: { entry: '../outside/index.html', commands: ['ok', 'bad cmd', '../../x'] } },
    });
    expect(resolvePluginUiInfo(TEST_UID, 'badentry')).toBeNull();
  });
});

describe('plugin_ui › resolvePluginUiFile', () => {
  it('serves files inside the ui root (package-relative paths) and rejects escapes', async () => {
    const { resolvePluginUiFile } = await loadPluginUi();
    installPkg('withui', { ui: { 'ui/index.html': '<html></html>', 'ui/app.js': 'var a=1;' } });
    const good = resolvePluginUiFile(TEST_UID, 'withui', 'ui/index.html');
    expect(good.ok).toBe(true);
    expect(good.mime).toBe('text/html; charset=utf-8');
    expect(resolvePluginUiFile(TEST_UID, 'withui', '../package.json').ok).toBe(false);
    expect(resolvePluginUiFile(TEST_UID, 'withui', 'ui/app.js').ok).toBe(true);
    // A package-relative path that resolves outside the ui root is rejected.
    expect(resolvePluginUiFile(TEST_UID, 'withui', 'package.json').ok).toBe(false);
    expect(resolvePluginUiFile(TEST_UID, 'withui', 'ui/x.exe').ok).toBe(false);
    expect(resolvePluginUiFile(TEST_UID, 'withui', 'ui/missing.html').ok).toBe(false);
    expect(resolvePluginUiFile(TEST_UID, 'withui', '__cogseed/plugin-bridge.js').ok).toBe(false);
  });

  it.runIf(FILE_SYMLINKS_SUPPORTED)('rejects symlinks escaping the ui root', async () => {
    const { resolvePluginUiFile } = await loadPluginUi();
    installPkg('withui', { ui: { 'ui/index.html': '<html></html>' } });
    const outside = path.join(tmpDir, 'outside.txt');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(pkgDir('withui'), 'ui', 'leak.html'));
    expect(resolvePluginUiFile(TEST_UID, 'withui', 'ui/leak.html').ok).toBe(false);
  });

  it.runIf(FILE_SYMLINKS_SUPPORTED)('rejects a declared UI directory redirected outside the installed package', async () => {
    const { pluginUiInfo, resolvePluginUiFile } = await loadPluginUi();
    installPkg('withui');
    const outside = path.join(tmpDir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'index.html'), '<html>outside the package</html>');
    fs.symlinkSync(outside, path.join(pkgDir('withui'), 'ui'), 'dir');

    expect(resolvePluginUiFile(TEST_UID, 'withui', 'ui/index.html')).toMatchObject({ ok: false, code: 'bad_path' });
    expect((await pluginUiInfo(TEST_UID, 'withui')).info?.ui).toMatchObject({ entryAvailable: false });
  });
});

describe('plugin_ui › runtime config store', () => {
  it('round-trips config, rejects bad role, and masks the api key in get-info', async () => {
    const { savePluginRuntimeConfig, readPluginRuntimeConfig, pluginUiInfo } = await loadPluginUi();
    installPkg('withui');
    const bad = await savePluginRuntimeConfig(TEST_UID, 'withui', { role: 'admin', api_key: 'k1' });
    expect(bad.ok).toBe(false);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ ok: true, agent_id: 'teacher-companion-S-100', role: 'teacher', person_id: 'S-100' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
    try {
      const ok = await savePluginRuntimeConfig(TEST_UID, 'withui', {
        server_url: 'http://localhost:3000',
        api_key: 'secret-key',
        student_id: 'S-100',
        role: 'teacher',
      });
      expect(ok.ok).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
    const stored = readPluginRuntimeConfig(TEST_UID, 'withui');
    expect(stored.api_key).toBe('secret-key');
    expect(stored.role).toBe('teacher');

    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(
      JSON.stringify({ ok: true, latest_version: 'v0.9.0', min_version: '0.8.0' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
    let info;
    try {
      info = await pluginUiInfo(TEST_UID, 'withui');
      // 公告只读缓存：首帧没有它，绝不为它等待（这是详情页"先短后长"的根因）。
      expect(info.info!.latest_version).toBeUndefined();
      expect(info.info!.min_version).toBeUndefined();
      // 后台刷新落地后，下一次调用才带上公告。
      await vi.waitFor(async () => {
        const next = await pluginUiInfo(TEST_UID, 'withui');
        expect(next.info!.latest_version).toBe('0.9.0');
        expect(next.info!.min_version).toBe('0.8.0');
      });
    } finally { vi.unstubAllGlobals(); }
    expect(info.ok).toBe(true);
    expect(info.info!.config.configured).toBe(true);
    expect(info.info!.config.role).toBe('teacher');
    expect(JSON.stringify(info.info)).not.toContain('secret-key');
    expect(info.info!.ui!.commands).toEqual(['health', 'list-challenges']);
    expect(info.info!.skills).toEqual([]);
  });

  it('returns get-info without waiting for the version announcement', async () => {
    const { savePluginRuntimeConfig, pluginUiInfo } = await loadPluginUi();
    installPkg('withui');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ ok: true, agent_id: 'student-companion-S-1', role: 'student', person_id: 'S-1' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
    try {
      await savePluginRuntimeConfig(TEST_UID, 'withui', {
        server_url: 'http://localhost:3000', api_key: 'secret-key', student_id: 'S-1', role: 'student',
      });
    } finally { vi.unstubAllGlobals(); }

    // 平台 200ms 才回话；get-info 必须**立刻**返回，而不是陪它等。
    let announcementAnswered = false;
    vi.stubGlobal('fetch', vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      announcementAnswered = true;
      return new Response(JSON.stringify({ ok: true, latest_version: 'v0.9.0' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }));
    try {
      const info = await pluginUiInfo(TEST_UID, 'withui');
      expect(info.ok).toBe(true);
      expect(info.info!.config.configured).toBe(true);
      expect(announcementAnswered).toBe(false);
      expect(info.info!.latest_version).toBeUndefined();
      await vi.waitFor(() => expect(announcementAnswered).toBe(true));
    } finally { vi.unstubAllGlobals(); }
  });

  it('keeps the api key on save when the input omits it', async () => {
    const { savePluginRuntimeConfig, readPluginRuntimeConfig } = await loadPluginUi();
    installPkg('withui');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ ok: true, agent_id: 'student-companion-S-1', role: 'student', person_id: 'S-1' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
    try {
      await savePluginRuntimeConfig(TEST_UID, 'withui', { api_key: 'k1', student_id: 'S-1', role: 'student' });
    } finally {
      vi.unstubAllGlobals();
    }
    await savePluginRuntimeConfig(TEST_UID, 'withui', { student_id: 'S-2' });
    expect(readPluginRuntimeConfig(TEST_UID, 'withui').api_key).toBe('k1');
    expect(readPluginRuntimeConfig(TEST_UID, 'withui').student_id).toBe('S-2');
  });

  it('auto-resolves role + person id from the platform when omitted (zero-config)', async () => {
    const { savePluginRuntimeConfig, readPluginRuntimeConfig } = await loadPluginUi();
    installPkg('withui');
    const fetchMock = vi.fn(async (url: string) => {
      expect(String(url)).toContain('/api/agent/whoami');
      return new Response(JSON.stringify({ ok: true, agent_id: 'student-companion-S-9', role: 'student', person_id: 'S-9' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const res = await savePluginRuntimeConfig(TEST_UID, 'withui', {
        server_url: 'http://localhost:3000',
        api_key: 'k2',
      });
      expect(res.ok).toBe(true);
      expect(res.identity).toEqual({ resolved: true, role: 'student', person_id: 'S-9' });
      const stored = readPluginRuntimeConfig(TEST_UID, 'withui');
      expect(stored.role).toBe('student');
      expect(stored.student_id).toBe('S-9');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preserves the platform subpath (/edu) in the whoami URL (2026-09-15 fix)', async () => {
    const { savePluginRuntimeConfig } = await loadPluginUi();
    installPkg('withui');
    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ ok: true, role: 'student', person_id: 'S-7' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const res = await savePluginRuntimeConfig(TEST_UID, 'withui', {
        server_url: 'https://hub.example.com/edu',
        api_key: 'k-edu',
      });
      expect(res.ok).toBe(true);
      expect(urls[0]).toBe('https://hub.example.com/edu/api/agent/whoami');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('parses the v2 key prefix and auto-fills server_url (key carries its server)', async () => {
    const { savePluginRuntimeConfig, readPluginRuntimeConfig } = await loadPluginUi();
    installPkg('withui');
    const origin = 'https://edu.example.com';
    const b64 = Buffer.from(origin, 'utf8').toString('base64url');
    const v2key = `eduseed1.${b64}.course-abcdefghijklmnop-qrstuvwxyz123456-ABCDEFGHIJKLMNOP`;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ ok: true, agent_id: 'student-companion-S-3', role: 'student', person_id: 'S-3' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
    try {
      const res = await savePluginRuntimeConfig(TEST_UID, 'withui', { api_key: v2key });
      expect(res.ok).toBe(true);
      const stored = readPluginRuntimeConfig(TEST_UID, 'withui');
      expect(stored.server_url).toBe(origin);
      expect(stored.api_key).toBe(v2key); // 整串保存（平台对整串做哈希）
      expect(stored.role).toBe('student');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('overwrites a previously stored server_url with the new key embedded address (key is authoritative)', async () => {
    const { savePluginRuntimeConfig, readPluginRuntimeConfig } = await loadPluginUi();
    installPkg('withui');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ ok: true, agent_id: 'student-companion-S-3', role: 'student', person_id: 'S-3' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
    try {
      // 存量用户：先存一份"旧服务器"配置
      await savePluginRuntimeConfig(TEST_UID, 'withui', {
        server_url: 'http://old-server.example.com',
        api_key: 'k-old',
        student_id: 'S-3',
        role: 'student',
      });
      // 只粘贴新 v2 密钥（表单未提交 server_url）→ 旧地址必须被密钥内嵌地址覆盖
      const origin = 'https://edu.example.com';
      const b64 = Buffer.from(origin, 'utf8').toString('base64url');
      const v2key = `eduseed1.${b64}.course-abcdefghijklmnop-qrstuvwxyz123456-ABCDEFGHIJKLMNOP`;
      const res = await savePluginRuntimeConfig(TEST_UID, 'withui', { api_key: v2key });
      expect(res.ok).toBe(true);
      const stored = readPluginRuntimeConfig(TEST_UID, 'withui');
      expect(stored.server_url).toBe(origin);
      expect(stored.api_key).toBe(v2key);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects the save when identity resolution fails and no role/id was given', async () => {
    const { savePluginRuntimeConfig } = await loadPluginUi();
    installPkg('withui');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not found', { status: 404 })));
    try {
      const res = await savePluginRuntimeConfig(TEST_UID, 'withui', {
        server_url: 'http://localhost:3000',
        api_key: 'k3',
      });
      expect(res.ok).toBe(false);
      expect(res.error).toContain('无法识别身份');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('re-resolves identity whenever a NEW key is provided (identity follows the key)', async () => {
    const { savePluginRuntimeConfig, readPluginRuntimeConfig } = await loadPluginUi();
    installPkg('withui');
    // 先存一套旧身份（teacher）。
    await savePluginRuntimeConfig(TEST_UID, 'withui', {
      server_url: 'http://localhost:3000',
      api_key: 'old-key',
      student_id: 'T-1',
      role: 'teacher',
    });
    // 换新 key：即使表单还带着旧角色/ID（预填），也必须按新 key 重新识别。
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ ok: true, agent_id: 'student-companion-S-7', role: 'student', person_id: 'S-7' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
    try {
      const res = await savePluginRuntimeConfig(TEST_UID, 'withui', {
        server_url: 'http://localhost:3000',
        api_key: 'new-key',
        student_id: 'T-1',   // 表单预填的旧值，应被覆盖
        role: 'teacher',     // 同上
      });
      expect(res.ok).toBe(true);
      const stored = readPluginRuntimeConfig(TEST_UID, 'withui');
      expect(stored.api_key).toBe('new-key');
      expect(stored.role).toBe('student');
      expect(stored.student_id).toBe('S-7');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('packages › validatePackageInstallInput', () => {
  it('accepts existing local dirs and http(s) URLs, rejects flags and bad names', async () => {
    const { validatePackageInstallInput } = await import('../../../src/main/features/packages');
    const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-plugin-src-'));
    try {
      expect(validatePackageInstallInput({ source: localDir, name: 'my-pkg' }).ok).toBe(true);
      expect(validatePackageInstallInput({ source: 'https://github.com/a/b.git', name: 'my-pkg' }).ok).toBe(true);
      expect(validatePackageInstallInput({ source: '/no/such/dir', name: 'my-pkg' }).ok).toBe(false);
      expect(validatePackageInstallInput({ source: '--flag', name: 'my-pkg' }).ok).toBe(false);
      expect(validatePackageInstallInput({ source: 'file:///etc', name: 'my-pkg' }).ok).toBe(false);
      expect(validatePackageInstallInput({ source: localDir, name: '../evil' }).ok).toBe(false);
      expect(validatePackageInstallInput({ source: localDir, name: 'bad name' }).ok).toBe(false);
    } finally {
      fs.rmSync(localDir, { recursive: true, force: true });
    }
  });
});

describe('plugin_ui › disabled package boundary', () => {
  it('rejects runtime invoke after the package is disabled, before credentials/process', async () => {
    installPkg('off', { skills: ['health'] });
    writeRegistry([{ name: 'off', kind: 'skill', skill_roots: ['skills'], bin_entries: [], enabled: false }]);
    const { invokePluginRuntime } = await loadPluginUi();
    await expect(invokePluginRuntime(TEST_UID, 'off', 'runtime', {
      skill: 'health', command: 'health',
    })).resolves.toEqual({ ok: false, error: 'package not installed or disabled' });
  });

  it('rejects save-config while the package is disabled', async () => {
    installPkg('off', { skills: ['health'] });
    writeRegistry([{ name: 'off', kind: 'skill', skill_roots: ['skills'], bin_entries: [], enabled: false }]);
    const { savePluginRuntimeConfig } = await loadPluginUi();
    await expect(savePluginRuntimeConfig(TEST_UID, 'off', { api_key: 'k1', role: 'student', student_id: 'S-1' }))
      .resolves.toEqual({ ok: false, error: 'package disabled' });
  });

  it('rechecks the installed package after asynchronous identity lookup', async () => {
    installPkg('withui');
    const { savePluginRuntimeConfig, readPluginRuntimeConfig } = await loadPluginUi();
    vi.stubGlobal('fetch', vi.fn(async () => {
      writeRegistry([{ name: 'withui', kind: 'skill', skill_roots: ['skills'], bin_entries: [], enabled: false }]);
      return new Response(JSON.stringify({ ok: true, role: 'student', person_id: 'S-7' }), { status: 200 });
    }));
    try {
      await expect(savePluginRuntimeConfig(TEST_UID, 'withui', { api_key: 'fixture-key-for-plugin' }))
        .resolves.toEqual({ ok: false, error: 'package disabled' });
      expect(readPluginRuntimeConfig(TEST_UID, 'withui')).toEqual({});
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rechecks the installed package before starting a command after credential resolution', async () => {
    installPkg('withui', { skills: ['health'] });
    const oauth = await import('../../../src/main/features/plugin_oauth_flow');
    const packages = await import('../../../src/main/features/packages');
    const resolve = vi.spyOn(oauth, 'resolvePluginCredential').mockImplementation(async () => {
      writeRegistry([{ name: 'withui', kind: 'skill', skill_roots: ['skills'], bin_entries: [], enabled: false }]);
      return { ok: true, apiKey: 'fixture-key-for-plugin', serverUrl: 'https://fixture.invalid', method: 'oauth', refreshed: false };
    });
    const run = vi.spyOn(packages, 'runPackageProcessForTest').mockResolvedValue({ code: 0, stdout: '{}', stderr: '' });
    try {
      const { invokePluginRuntime } = await loadPluginUi();
      await expect(invokePluginRuntime(TEST_UID, 'withui', 'runtime', { skill: 'health', command: 'health' }))
        .resolves.toEqual({ ok: false, error: 'package not installed or disabled' });
      expect(run).not.toHaveBeenCalled();
    } finally {
      run.mockRestore();
      resolve.mockRestore();
    }
  });
});

it('masks the synthetic credential in both plugin output and structured data', async () => {
  installPkg('withui', { skills: ['health'] });
  const oauth = await import('../../../src/main/features/plugin_oauth_flow');
  const packages = await import('../../../src/main/features/packages');
  const fixtureKey = 'fixture-key-with-"quotation"';
  const resolve = vi.spyOn(oauth, 'resolvePluginCredential').mockResolvedValue({
    ok: true, apiKey: fixtureKey, serverUrl: 'https://fixture.invalid', method: 'oauth', refreshed: false,
  });
  const run = vi.spyOn(packages, 'runPackageProcessForTest').mockResolvedValue({
    code: 0, stdout: JSON.stringify({ label: 'healthy', nested: [{ detail: fixtureKey }] }), stderr: '',
  });
  try {
    const { invokePluginRuntime } = await loadPluginUi();
    const result = await invokePluginRuntime(TEST_UID, 'withui', 'runtime', { skill: 'health', command: 'health' });
    expect(result).toMatchObject({ ok: true, result: { label: 'healthy', nested: [{ detail: '***REDACTED***' }] } });
    expect(JSON.parse(result.stdout!)).toEqual(result.result);
    expect(run).toHaveBeenCalledOnce();
  } finally {
    run.mockRestore();
    resolve.mockRestore();
  }
});


describe('plugin_ui › EduSeed model read flag', () => {
  it('allows unlisted EduSeed read commands only with the flag and refuses writes', async () => {
    installPkg('eduseed-course-client', {
      skills: ['eduseed-student-submit'],
      manifest: {
        manifest_version: '1.0', name: { zh: 'EduSeed', en: 'EduSeed' }, version: '0.7.11',
        audience_roles: ['student'], license: { spdx: 'UNLICENSED' }, skill_roots: ['skills'],
        ui: { entry: 'ui/index.html', commands: ['health'] },
        command_policy: {
          version: 1, confirm: 'required',
          write_commands: [{ name: 'submit-project', when: 'always', role: 'student' }],
        },
      },
    });
    const oauth = await import('../../../src/main/features/plugin_oauth_flow');
    const packages = await import('../../../src/main/features/packages');
    const resolve = vi.spyOn(oauth, 'resolvePluginCredential').mockResolvedValue({
      ok: true, apiKey: 'fixture-key-for-plugin', serverUrl: 'https://fixture.invalid', method: 'oauth', refreshed: false,
    });
    const run = vi.spyOn(packages, 'runPackageProcessForTest').mockResolvedValue({
      code: 0, stdout: JSON.stringify({ ok: true, challenges: [] }), stderr: '',
    });
    try {
      const { invokePluginRuntime } = await loadPluginUi();
      const assertAuthority = () => {};
      const denied = await invokePluginRuntime(TEST_UID, 'eduseed-course-client', 'runtime',
        { skill: 'eduseed-student-submit', command: 'list-challenges', args: {} }, { assertAuthority });
      expect(denied).toMatchObject({ ok: false, error: 'command not allowed: list-challenges' });

      const allowed = await invokePluginRuntime(TEST_UID, 'eduseed-course-client', 'runtime',
        { skill: 'eduseed-student-submit', command: 'list-challenges', args: {} },
        { assertAuthority, allowUnlistedReadCommands: true });
      expect(allowed.ok).toBe(true);
      expect(run).toHaveBeenCalledTimes(1);

      const write = await invokePluginRuntime(TEST_UID, 'eduseed-course-client', 'runtime',
        { skill: 'eduseed-student-submit', command: 'submit-project', args: {} },
        { assertAuthority, allowUnlistedReadCommands: true });
      expect(write).toMatchObject({ ok: false, error: expect.stringContaining('write approval required') });
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      run.mockRestore();
      resolve.mockRestore();
    }
  });
});

describe('plugin_ui › EduSeed legacy config retirement', () => {
  const eduManifest = {
    manifest_version: '1.0', name: { zh: 'EduSeed', en: 'EduSeed' }, version: '0.7.12',
    audience_roles: ['student'], license: { spdx: 'UNLICENSED' }, skill_roots: ['skills'],
    ui: { entry: 'ui/index.html', commands: ['health'] },
  };

  it('rejects manual writes and does not expose legacy key fields in get-info', async () => {
    installPkg('eduseed-course-client', { skills: ['eduseed-student-submit'], manifest: eduManifest });
    const secrets = path.join(pkgsDir(), '.secrets', 'eduseed-course-client.json');
    fs.mkdirSync(path.dirname(secrets), { recursive: true });
    fs.writeFileSync(secrets, JSON.stringify({
      api_key: 'legacy-key', server_url: 'https://old.example.test/edu',
      student_id: 'S-1', role: 'student',
    }));
    const { savePluginRuntimeConfig, pluginUiInfo } = await loadPluginUi();
    await expect(savePluginRuntimeConfig(TEST_UID, 'eduseed-course-client', { api_key: 'new-key' }))
      .resolves.toMatchObject({ ok: false });
    const result = await pluginUiInfo(TEST_UID, 'eduseed-course-client');
    expect(result.ok).toBe(true);
    const info = result.info!;
    expect(info.config.configured).toBe(false);
    expect(info.config.has_manual_key).toBeUndefined();
    expect(info.config.manual_key_ignored).toBeUndefined();
    expect(info.config.key_format).toBeUndefined();
    expect(info.config.server_url).toBeUndefined();
    expect(info.auth.method).not.toBe('legacy');
    expect(info.auth.state).toBe('A');
  });

  it('does not inject legacy server/identity overrides for the EduSeed runtime', async () => {
    installPkg('eduseed-course-client', { skills: ['eduseed-student-submit'], manifest: eduManifest });
    const secrets = path.join(pkgsDir(), '.secrets', 'eduseed-course-client.json');
    fs.mkdirSync(path.dirname(secrets), { recursive: true });
    fs.writeFileSync(secrets, JSON.stringify({
      api_key: 'legacy-key', server_url: 'https://old.example.test/edu',
      student_id: 'legacy-student', role: 'teacher', cohort: 'legacy-cohort', course_id: 'legacy-course',
    }));
    const oauth = await import('../../../src/main/features/plugin_oauth_flow');
    const packages = await import('../../../src/main/features/packages');
    const resolve = vi.spyOn(oauth, 'resolvePluginCredential').mockResolvedValue({
      ok: true, apiKey: 'oauth-token', serverUrl: 'https://cogseed-open.bonc.com.cn/edu',
      method: 'oauth', refreshed: false,
    });
    const run = vi.spyOn(packages, 'runPackageProcessForTest').mockResolvedValue({
      code: 0, stdout: JSON.stringify({ ok: true, challenges: [] }), stderr: '',
    });
    try {
      const { invokePluginRuntime } = await loadPluginUi();
      const result = await invokePluginRuntime(TEST_UID, 'eduseed-course-client', 'runtime',
        { skill: 'eduseed-student-submit', command: 'list-challenges', args: {} },
        { allowUnlistedReadCommands: true, assertAuthority: () => {} });
      expect(result.ok).toBe(true);
      const env = run.mock.calls[0]?.[2]?.env as Record<string, string | undefined>;
      expect(env.EDUSEED_SERVER_URL).toBe('https://cogseed-open.bonc.com.cn/edu');
      expect(env.EDUSEED_API_KEY).toBe('oauth-token');
      expect(env.EDUSEED_STUDENT_ID).toBeUndefined();
      expect(env.EDUSEED_ROLE).toBeUndefined();
      expect(env.EDUSEED_COHORT).toBeUndefined();
      expect(env.EDUSEED_COURSE_ID).toBeUndefined();
    } finally {
      run.mockRestore();
      resolve.mockRestore();
    }
  });
});
